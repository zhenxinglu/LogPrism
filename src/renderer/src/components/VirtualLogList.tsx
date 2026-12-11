import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react'
import { PushpinFilled, PushpinOutlined } from '@ant-design/icons'
import { message } from 'antd'
import type { LogLevel } from './LogTimeline'
import { detectPayload } from '../utils/payloadDetector'
import {
  LogicalPoint,
  LogSelection,
  SelectionSummary,
  LineInterval,
  compareLogicalPoints,
  normalizeTextSelection,
  isTextSelectionCollapsed,
  isLineInIntervals,
  toggleLineInIntervals,
  mergeLineIntervals,
  getSelectionSummary,
  extractSelectionText,
  clampTextSelectionToMountedRange,
  getWordBoundsAt,
  preserveSelectionAcrossLineUpdates,
  copyTextToClipboard
} from '../utils/logSelection'

export const INLINE_PAYLOAD_HEIGHT = 280

export interface LogLineData {
  text: string
  originalIndex: number
  timestamp: string | null
  level?: LogLevel
  isContext?: boolean
  contextTargetIndex?: number
}

export interface BookmarkData {
  originalIndex: number
  text: string
  timestamp: string | null
  name?: string
}

export interface VirtualLogListHandle {
  getSelectedText: (options?: { withLineNumbers?: boolean }) => {
    text: string
    lineCount: number
    hasSelection: boolean
  }
  selectAll: () => void
  clearSelection: () => void
  hasSelection: () => boolean
  isDraggingSelection: () => boolean
}

interface VirtualLogListProps {
  lines: LogLineData[]
  sessionId?: string
  fontSize: number
  wordWrap: boolean
  showLineNumbers: boolean
  maxLineDigits: number
  highlightWord: string
  onHighlightWordChange?: (word: string) => void
  searchKeyword: string
  currentMatchIndex: number
  markedLines: Record<number, string>
  bookmarkedLines: Record<number, BookmarkData>
  targetFlashLine: number | null
  onToggleBookmark: (originalIndex: number, text: string, timestamp: string | null) => void
  onContextMenu: (
    e: React.MouseEvent<HTMLDivElement>,
    originalIndex: number,
    timestamp: string | null,
    text: string
  ) => void
  onScroll: (e: React.UIEvent<HTMLDivElement>) => void
  containerRef: React.RefObject<HTMLDivElement | null>
  selectionHandleRef?: React.RefObject<VirtualLogListHandle | null>
  onSelectionChange?: (summary: SelectionSummary) => void
  isDark: boolean
  expandedPayloadLines?: Record<number, boolean>
  onToggleExpandPayload?: (originalIndex: number) => void
  onOpenPayloadDrawer?: (originalIndex: number, text: string) => void
  onHoverLine?: (originalIndex: number, text: string) => void
}

const escapeHtml = (text: string): string => {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

let sharedCanvasCtx: CanvasRenderingContext2D | null = null

function getCanvasContext(fontSize: number): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null
  if (!sharedCanvasCtx) {
    const canvas = document.createElement('canvas')
    sharedCanvasCtx = canvas.getContext('2d')
  }
  if (sharedCanvasCtx) {
    sharedCanvasCtx.font = `${fontSize}px "Fira Code", "JetBrains Mono", ui-monospace, monospace`
  }
  return sharedCanvasCtx
}

function getCaretNodeAndOffsetFromPoint(
  clientX: number,
  clientY: number
): { node: Node; offset: number } | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
    caretRangeFromPoint?: (x: number, y: number) => Range | null
  }
  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(clientX, clientY)
    if (pos && pos.offsetNode) {
      return { node: pos.offsetNode, offset: pos.offset }
    }
  }
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(clientX, clientY)
    if (range && range.startContainer) {
      return { node: range.startContainer, offset: range.startOffset }
    }
  }
  return null
}

function getCharOffsetInElement(container: Node, targetNode: Node, targetOffset: number): number {
  if (!container.contains(targetNode) && container !== targetNode) {
    if (targetNode.compareDocumentPosition(container) & Node.DOCUMENT_POSITION_FOLLOWING) {
      return 0
    }
    return container.textContent?.length || 0
  }

  try {
    const preRange = document.createRange()
    preRange.setStart(container, 0)
    preRange.setEnd(targetNode, targetOffset)
    return preRange.toString().length
  } catch {
    return 0
  }
}

function getNodeAndOffsetAtChar(
  container: Node,
  targetCharOffset: number
): { node: Node; offset: number } {
  const treeWalker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null)
  let currentNode = treeWalker.nextNode()
  let charCount = 0
  let lastNode: Node | null = null
  let lastLength = 0

  while (currentNode) {
    const textLen = currentNode.textContent?.length || 0
    if (charCount + textLen >= targetCharOffset) {
      return {
        node: currentNode,
        offset: Math.min(Math.max(0, targetCharOffset - charCount), textLen)
      }
    }
    charCount += textLen
    lastNode = currentNode
    lastLength = textLen
    currentNode = treeWalker.nextNode()
  }

  if (lastNode) {
    return { node: lastNode, offset: lastLength }
  }
  // Empty line (no text nodes): offset 0 on the container span is a valid Range endpoint
  return { node: container, offset: 0 }
}

interface DragState {
  active: boolean
  mode: 'text' | 'gutter'
  granularity: 'char' | 'word' | 'line'
  anchor: LogicalPoint
  wordAnchorStart: number
  wordAnchorEnd: number
  anchorLine: number
  baseIntervals: LineInterval[]
  hasMoved: boolean
  startX: number
  startY: number
}

const CONTAINER_PADDING_Y = 8

export const VirtualLogList: React.FC<VirtualLogListProps> = ({
  lines,
  sessionId,
  fontSize,
  wordWrap,
  showLineNumbers,
  maxLineDigits,
  highlightWord,
  onHighlightWordChange,
  searchKeyword,
  currentMatchIndex,
  markedLines,
  bookmarkedLines,
  targetFlashLine,
  onToggleBookmark,
  onContextMenu,
  onScroll,
  containerRef,
  selectionHandleRef,
  onSelectionChange,
  isDark,
  expandedPayloadLines,
  onToggleExpandPayload,
  onOpenPayloadDrawer,
  onHoverLine
}) => {
  const [scrollTop, setScrollTop] = useState(0)
  const [containerHeight, setContainerHeight] = useState(600)
  const [containerWidth, setContainerWidth] = useState(800)

  // Logical selection state (survives virtual scrolling, unmounting, and live log appends)
  const [selection, setSelection] = useState<LogSelection>(null)
  const selectionRef = useRef<LogSelection>(null)
  const lastAnchorPointRef = useRef<LogicalPoint | null>(null)
  const lastLineAnchorRef = useRef<number | null>(null)

  const linesRef = useRef(lines)
  const prevLinesRef = useRef(lines)
  const highlightWordRef = useRef(highlightWord)
  const onHighlightWordChangeRef = useRef(onHighlightWordChange)
  const onSelectionChangeRef = useRef(onSelectionChange)

  const dragStateRef = useRef<DragState | null>(null)
  const lastPointerRef = useRef<{ clientX: number; clientY: number }>({ clientX: 0, clientY: 0 })
  const autoScrollRafRef = useRef<number | null>(null)

  const lineCount = lines.length
  // Line height estimation based on font size (lineHeight = 1.5)
  const lineHeight = Math.max(18, Math.round(fontSize * 1.5))
  const overscan = 24 // Buffer lines above and below viewport

  // Measure container height and width on resize
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const updateDimensions = (): void => {
      setContainerHeight(el.clientHeight || 600)
      setContainerWidth(el.clientWidth || 800)
    }
    updateDimensions()

    const observer = new ResizeObserver(updateDimensions)
    observer.observe(el)
    return () => observer.disconnect()
  }, [containerRef])

  // Keep scrollTop synced if container scroll position changes programmatically
  useEffect(() => {
    if (containerRef.current) {
      setScrollTop(containerRef.current.scrollTop)
    }
  }, [lines, containerRef])

  // Calculate layout (heights, offsets, and max width for horizontal scrolling)
  const { itemHeights, itemOffsets, totalHeight, maxLineWidth, isUniform } = useMemo(() => {
    const lineNumWidth = showLineNumbers ? maxLineDigits * fontSize * 0.65 + 30 : 30
    const bookmarkWidth = 28
    const containerPaddingAndScrollbar = 54
    const baseAvailableTextWidth = Math.max(
      100,
      containerWidth - lineNumWidth - bookmarkWidth - containerPaddingAndScrollbar
    )

    const hasExpandedPayload = Object.values(expandedPayloadLines || {}).some(Boolean)

    // Fast path: When word wrap is off and no payloads are expanded, all row heights are identical
    if (!wordWrap && !hasExpandedPayload) {
      let maxTextLength = 0
      const scanLimit = Math.min(lineCount, 500000)
      for (let i = 0; i < scanLimit; i++) {
        const len = lines[i]?.text?.length || 0
        if (len > maxTextLength) maxTextLength = len
      }
      const charWidth = fontSize * 0.62
      const estimatedMaxLineWidth = maxTextLength * charWidth + lineNumWidth + bookmarkWidth + 140

      return {
        itemHeights: null,
        itemOffsets: null,
        totalHeight: lineCount * lineHeight,
        maxLineWidth: estimatedMaxLineWidth,
        isUniform: true
      }
    }

    // Dynamic path for word-wrap mode or when payloads are expanded inline
    const heights = new Float64Array(lineCount)
    const offsets = new Float64Array(lineCount + 1)
    offsets[0] = 0

    let charWidth = fontSize * 0.6
    const ctx = getCanvasContext(fontSize)
    if (ctx) {
      charWidth = ctx.measureText('M').width || fontSize * 0.6
    }

    const isAsciiOnly = (value: string): boolean => {
      for (let j = 0; j < value.length; j++) {
        if (value.charCodeAt(j) > 127) return false
      }
      return true
    }
    let maxTextWidth = 0

    for (let i = 0; i < lineCount; i++) {
      const line = lines[i]
      const text = line.text || ''
      let textWidth = 0
      if (isAsciiOnly(text)) {
        textWidth = text.length * charWidth
      } else if (ctx) {
        textWidth = ctx.measureText(text).width
      } else {
        textWidth = text.length * charWidth
      }

      if (textWidth > maxTextWidth) {
        maxTextWidth = textWidth
      }

      let badgeOverhead = 0
      if (line.level && line.level !== 'OTHER') {
        badgeOverhead += Math.round(fontSize * 4.2)
      }
      if (line.isContext) {
        badgeOverhead += Math.round(fontSize * 4.5)
      }
      if (text.includes('{') || text.includes('<')) {
        badgeOverhead += Math.round(fontSize * 5.2)
      }
      const lineAvailableWidth = Math.max(80, (baseAvailableTextWidth - badgeOverhead) * 0.96)

      let wraps = 1
      if (wordWrap && lineAvailableWidth > 0) {
        wraps = Math.max(1, Math.ceil(textWidth / lineAvailableWidth))
      }

      let h = wraps * lineHeight
      if (expandedPayloadLines && expandedPayloadLines[line.originalIndex]) {
        h += INLINE_PAYLOAD_HEIGHT
      }
      heights[i] = h
      offsets[i + 1] = offsets[i] + h
    }

    const maxTotalLineWidth = maxTextWidth + lineNumWidth + bookmarkWidth + 140

    return {
      itemHeights: heights,
      itemOffsets: offsets,
      totalHeight: offsets[lineCount] || 0,
      maxLineWidth: maxTotalLineWidth,
      isUniform: false
    }
  }, [
    lineCount,
    lines,
    wordWrap,
    fontSize,
    showLineNumbers,
    maxLineDigits,
    containerWidth,
    lineHeight,
    expandedPayloadLines
  ])

  const layoutRef = useRef({
    isUniform,
    itemOffsets,
    itemHeights,
    totalHeight,
    lineHeight,
    wordWrap
  })

  // Binary search or direct math to find visible line indices
  const startIndex = useMemo(() => {
    const target = Math.max(0, scrollTop - overscan * lineHeight)
    if (isUniform || !itemOffsets) {
      return Math.max(0, Math.floor(target / lineHeight))
    }
    let low = 0
    let high = itemOffsets.length - 2
    let ans = 0
    while (low <= high) {
      const mid = (low + high) >> 1
      if (itemOffsets[mid] <= target) {
        ans = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return ans
  }, [isUniform, itemOffsets, scrollTop, lineHeight, overscan])

  const endIndex = useMemo(() => {
    const target = scrollTop + containerHeight + overscan * lineHeight
    if (isUniform || !itemOffsets) {
      return Math.min(lineCount, Math.ceil(target / lineHeight))
    }
    let low = startIndex
    let high = itemOffsets.length - 2
    let ans = lineCount
    while (low <= high) {
      const mid = (low + high) >> 1
      if (itemOffsets[mid] >= target) {
        ans = mid
        high = mid - 1
      } else {
        low = mid + 1
      }
    }
    return Math.min(lineCount, ans + 1)
  }, [
    isUniform,
    itemOffsets,
    startIndex,
    scrollTop,
    containerHeight,
    lineHeight,
    lineCount,
    overscan
  ])

  const startIndexRef = useRef(startIndex)
  const endIndexRef = useRef(endIndex)

  // Keep refs synchronized with the latest render values without mutating refs during render
  useLayoutEffect(() => {
    linesRef.current = lines
    highlightWordRef.current = highlightWord
    onHighlightWordChangeRef.current = onHighlightWordChange
    onSelectionChangeRef.current = onSelectionChange
    startIndexRef.current = startIndex
    endIndexRef.current = endIndex
    layoutRef.current = {
      isUniform,
      itemOffsets,
      itemHeights,
      totalHeight,
      lineHeight,
      wordWrap
    }
  }, [
    lines,
    highlightWord,
    onHighlightWordChange,
    onSelectionChange,
    startIndex,
    endIndex,
    isUniform,
    itemOffsets,
    itemHeights,
    totalHeight,
    lineHeight,
    wordWrap
  ])

  const visibleLines = useMemo(() => {
    return lines.slice(startIndex, endIndex)
  }, [lines, startIndex, endIndex])

  const sliceTopOffset = useMemo(() => {
    if (startIndex <= 0) return 0
    return isUniform || !itemOffsets ? startIndex * lineHeight : itemOffsets[startIndex] || 0
  }, [startIndex, isUniform, itemOffsets, lineHeight])

  // Notify parent whenever selection summary changes
  const lastSummaryKeyRef = useRef<string>('')
  const emitSelectionSummary = useCallback((sel: LogSelection) => {
    const summary = getSelectionSummary(sel, linesRef.current.length)
    const key = `${summary.hasSelection}|${summary.lineCount}|${summary.isWholeLineMode}|${summary.isMultiLine}`
    if (key !== lastSummaryKeyRef.current) {
      lastSummaryKeyRef.current = key
      onSelectionChangeRef.current?.(summary)
    }
  }, [])

  // Synchronize logical text selection onto the currently mounted DOM range (clamped to viewport slice)
  const applyDomSelection = useCallback(
    (sel: LogSelection, force = false) => {
      const container = containerRef.current
      if (!container) return

      if (!force) {
        const activeEl = document.activeElement as HTMLElement | null
        if (
          activeEl &&
          (activeEl.tagName === 'INPUT' ||
            activeEl.tagName === 'TEXTAREA' ||
            activeEl.isContentEditable)
        ) {
          return
        }
      }

      const domSel = window.getSelection()
      if (!domSel) return

      const anchorInsideContainer = domSel.anchorNode
        ? container.contains(domSel.anchorNode)
        : false
      const anchorEl =
        domSel.anchorNode?.nodeType === Node.ELEMENT_NODE
          ? (domSel.anchorNode as Element)
          : domSel.anchorNode?.parentElement
      const anchorInsidePayload = Boolean(anchorEl?.closest('.inline-payload-box'))

      if (!force && !domSel.isCollapsed && domSel.rangeCount > 0) {
        if (!anchorInsideContainer || anchorInsidePayload) {
          return
        }
      }

      if (!sel || sel.kind !== 'text' || isTextSelectionCollapsed(sel)) {
        if (domSel.rangeCount > 0 && (force || (anchorInsideContainer && !anchorInsidePayload))) {
          domSel.removeAllRanges()
        }
        return
      }

      const clamped = clampTextSelectionToMountedRange(
        sel,
        startIndexRef.current,
        endIndexRef.current,
        linesRef.current
      )

      if (!clamped) {
        if (domSel.rangeCount > 0 && (force || (anchorInsideContainer && !anchorInsidePayload))) {
          domSel.removeAllRanges()
        }
        return
      }

      const startTextEl = container.querySelector(
        `[data-line-index="${clamped.start.lineIndex}"] .log-text-content`
      )
      const endTextEl = container.querySelector(
        `[data-line-index="${clamped.end.lineIndex}"] .log-text-content`
      )
      if (!startTextEl || !endTextEl) return

      const startPoint = getNodeAndOffsetAtChar(startTextEl, clamped.start.charOffset)
      const endPoint = getNodeAndOffsetAtChar(endTextEl, clamped.end.charOffset)

      try {
        const range = document.createRange()
        range.setStart(startPoint.node, startPoint.offset)
        range.setEnd(endPoint.node, endPoint.offset)
        domSel.removeAllRanges()
        domSel.addRange(range)
      } catch {
        // Ignore transient range errors during rapid DOM updates
      }
    },
    [containerRef]
  )

  const commitSelection = useCallback(
    (nextSel: LogSelection, options?: { forceDomSync?: boolean; syncReactState?: boolean }) => {
      const prevSel = selectionRef.current
      selectionRef.current = nextSel
      emitSelectionSummary(nextSel)

      const shouldSyncReact =
        options?.syncReactState !== undefined
          ? options.syncReactState
          : prevSel?.kind !== nextSel?.kind ||
            nextSel?.kind === 'lines' ||
            (prevSel?.kind === 'text' &&
              nextSel?.kind === 'text' &&
              (prevSel.anchor.lineIndex !== nextSel.anchor.lineIndex ||
                prevSel.focus.lineIndex !== nextSel.focus.lineIndex ||
                isTextSelectionCollapsed(prevSel) !== isTextSelectionCollapsed(nextSel))) ||
            !nextSel

      if (shouldSyncReact) {
        setSelection(nextSel)
      }
      applyDomSelection(nextSel, Boolean(options?.forceDomSync))
    },
    [applyDomSelection, emitSelectionSummary]
  )

  // Clear selection when switching tabs
  useEffect(() => {
    lastAnchorPointRef.current = null
    lastLineAnchorRef.current = null
    commitSelection(null, { syncReactState: true })
  }, [sessionId, commitSelection])

  // Preserve selection across live log appends; clear when filters/content invalidate selected lines
  useEffect(() => {
    const prevLines = prevLinesRef.current
    prevLinesRef.current = lines
    if (prevLines === lines) return

    const currentSel = selectionRef.current
    if (!currentSel) return

    const preserved = preserveSelectionAcrossLineUpdates(currentSel, prevLines, lines)
    if (preserved !== currentSel) {
      commitSelection(preserved, { syncReactState: true })
    }
  }, [lines, commitSelection])

  // Expose imperative selection handle to parent viewer
  useEffect(() => {
    if (!selectionHandleRef) return
    selectionHandleRef.current = {
      getSelectedText: (options) =>
        extractSelectionText(linesRef.current, selectionRef.current, options),
      selectAll: () => {
        const count = linesRef.current.length
        if (count === 0) return
        lastLineAnchorRef.current = 0
        lastAnchorPointRef.current = { lineIndex: 0, charOffset: 0 }
        commitSelection(
          {
            kind: 'lines',
            anchorLine: 0,
            focusLine: count - 1,
            intervals: [{ start: 0, end: count - 1 }]
          },
          { forceDomSync: true, syncReactState: true }
        )
      },
      clearSelection: () => {
        commitSelection(null, { forceDomSync: false, syncReactState: true })
      },
      hasSelection: () =>
        getSelectionSummary(selectionRef.current, linesRef.current.length).hasSelection,
      isDraggingSelection: () => Boolean(dragStateRef.current?.active)
    }
    return () => {
      if (selectionHandleRef) {
        selectionHandleRef.current = null
      }
    }
  }, [selectionHandleRef, commitSelection])

  // Synchronously restore / clamp DOM text selection after scrolling or re-rendering highlights
  useLayoutEffect(() => {
    if (selectionRef.current?.kind === 'text') {
      applyDomSelection(selectionRef.current, false)
    }
  }, [
    selection,
    startIndex,
    endIndex,
    highlightWord,
    searchKeyword,
    currentMatchIndex,
    lines,
    applyDomSelection
  ])

  const getLineIndexAtScrollY = useCallback((scrollY: number): number => {
    const currentLines = linesRef.current
    if (currentLines.length === 0) return 0
    const { isUniform: uniform, itemOffsets: offsets, lineHeight: lh } = layoutRef.current
    const clampedY = Math.max(0, scrollY)
    if (uniform || !offsets) {
      return Math.min(currentLines.length - 1, Math.floor(clampedY / lh))
    }
    let low = 0
    let high = currentLines.length - 1
    let ans = 0
    while (low <= high) {
      const mid = (low + high) >> 1
      if (offsets[mid] <= clampedY) {
        ans = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    return Math.min(currentLines.length - 1, Math.max(0, ans))
  }, [])

  const getLineIndexFromClientY = useCallback(
    (clientY: number): number => {
      const container = containerRef.current
      const currentLines = linesRef.current
      if (!container || currentLines.length === 0) return 0

      const rect = container.getBoundingClientRect()
      if (clientY >= rect.top && clientY <= rect.bottom) {
        const probeX = rect.left + Math.min(48, Math.max(12, rect.width * 0.25))
        const probeY = Math.max(rect.top + 1, Math.min(rect.bottom - 2, clientY))
        const el = document.elementFromPoint(probeX, probeY)
        const lineDiv = el?.closest('[data-line-index]')
        if (lineDiv && container.contains(lineDiv)) {
          const parsed = parseInt(lineDiv.getAttribute('data-line-index') || '-1', 10)
          if (parsed >= 0 && parsed < currentLines.length) {
            return parsed
          }
        }
      }

      const contentY = container.scrollTop + (clientY - rect.top) - CONTAINER_PADDING_Y
      if (contentY <= 0) return 0
      if (contentY >= layoutRef.current.totalHeight) return currentLines.length - 1
      return getLineIndexAtScrollY(contentY)
    },
    [containerRef, getLineIndexAtScrollY]
  )

  const getLogicalPointFromMouse = useCallback(
    (clientX: number, clientY: number): LogicalPoint | null => {
      const container = containerRef.current
      const currentLines = linesRef.current
      if (!container || currentLines.length === 0) return null

      const rect = container.getBoundingClientRect()
      const { totalHeight: totalH, wordWrap: wrap } = layoutRef.current

      // Above viewport: map to column 0 of the corresponding off-screen line
      if (clientY < rect.top) {
        const contentY = container.scrollTop + (clientY - rect.top) - CONTAINER_PADDING_Y
        const lineIndex = contentY <= 0 ? 0 : getLineIndexAtScrollY(contentY)
        return { lineIndex, charOffset: 0 }
      }

      // Below viewport: map to end of the corresponding off-screen line
      if (clientY > rect.bottom) {
        const contentY = container.scrollTop + (clientY - rect.top) - CONTAINER_PADDING_Y
        const lineIndex =
          contentY >= totalH ? currentLines.length - 1 : getLineIndexAtScrollY(contentY)
        return { lineIndex, charOffset: currentLines[lineIndex]?.text.length ?? 0 }
      }

      const probeX = Math.max(rect.left + 1, Math.min(rect.right - 2, clientX))
      const probeY = Math.max(rect.top + 1, Math.min(rect.bottom - 2, clientY))

      let lineDiv = document.elementFromPoint(probeX, probeY)?.closest('[data-line-index]') || null
      if (lineDiv && !container.contains(lineDiv)) {
        lineDiv = null
      }

      let lineIndex = -1
      if (lineDiv) {
        lineIndex = parseInt(lineDiv.getAttribute('data-line-index') || '-1', 10)
      }

      if (lineIndex < 0 || lineIndex >= currentLines.length) {
        const contentY = container.scrollTop + (clientY - rect.top) - CONTAINER_PADDING_Y
        if (contentY < 0) {
          return { lineIndex: 0, charOffset: 0 }
        }
        if (contentY >= totalH) {
          const lastIdx = currentLines.length - 1
          return { lineIndex: lastIdx, charOffset: currentLines[lastIdx]?.text.length ?? 0 }
        }
        lineIndex = getLineIndexAtScrollY(contentY)
        lineDiv = container.querySelector(`[data-line-index="${lineIndex}"]`)
      }

      const lineText = currentLines[lineIndex]?.text ?? ''
      if (!lineDiv || lineText.length === 0) {
        return {
          lineIndex,
          charOffset: clientX <= rect.left + 60 ? 0 : lineText.length
        }
      }

      const textEl = lineDiv.querySelector('.log-text-content') as HTMLElement | null
      if (!textEl) {
        return { lineIndex, charOffset: 0 }
      }

      const textRect = textEl.getBoundingClientRect()
      if (clientY > textRect.bottom) {
        return { lineIndex, charOffset: lineText.length }
      }

      const clampedTextY = Math.max(textRect.top + 2, Math.min(textRect.bottom - 2, clientY))

      if (clientX <= textRect.left) {
        if (!wrap) return { lineIndex, charOffset: 0 }
        const caret = getCaretNodeAndOffsetFromPoint(textRect.left + 1, clampedTextY)
        if (caret && (textEl.contains(caret.node) || caret.node === textEl)) {
          return {
            lineIndex,
            charOffset: Math.min(
              lineText.length,
              getCharOffsetInElement(textEl, caret.node, caret.offset)
            )
          }
        }
        return { lineIndex, charOffset: 0 }
      }

      if (clientX >= textRect.right) {
        if (!wrap) return { lineIndex, charOffset: lineText.length }
        const caret = getCaretNodeAndOffsetFromPoint(textRect.right - 2, clampedTextY)
        if (caret && (textEl.contains(caret.node) || caret.node === textEl)) {
          return {
            lineIndex,
            charOffset: Math.min(
              lineText.length,
              getCharOffsetInElement(textEl, caret.node, caret.offset)
            )
          }
        }
        return { lineIndex, charOffset: lineText.length }
      }

      const caret = getCaretNodeAndOffsetFromPoint(clientX, clampedTextY)
      if (caret && (textEl.contains(caret.node) || caret.node === textEl)) {
        return {
          lineIndex,
          charOffset: Math.min(
            lineText.length,
            getCharOffsetInElement(textEl, caret.node, caret.offset)
          )
        }
      }

      // Fallback when hovering over empty gap inside the row
      return {
        lineIndex,
        charOffset: clientX < textRect.left + textRect.width / 2 ? 0 : lineText.length
      }
    },
    [containerRef, getLineIndexAtScrollY]
  )

  // Update active drag selection from the latest pointer viewport coordinates
  const updateDragSelectionFromPointer = useCallback(
    (clientX: number, clientY: number) => {
      const drag = dragStateRef.current
      if (!drag || !drag.active) return

      const currentLines = linesRef.current
      if (currentLines.length === 0) return

      if (drag.mode === 'gutter') {
        const focusLine = getLineIndexFromClientY(clientY)
        const minLine = Math.min(drag.anchorLine, focusLine)
        const maxLine = Math.max(drag.anchorLine, focusLine)
        const intervals =
          drag.baseIntervals.length > 0
            ? mergeLineIntervals([...drag.baseIntervals, { start: minLine, end: maxLine }])
            : [{ start: minLine, end: maxLine }]

        commitSelection(
          {
            kind: 'lines',
            anchorLine: drag.anchorLine,
            focusLine,
            intervals
          },
          { forceDomSync: true, syncReactState: true }
        )
        return
      }

      const pt = getLogicalPointFromMouse(clientX, clientY)
      if (!pt) return

      if (drag.granularity === 'word') {
        const lineText = currentLines[pt.lineIndex]?.text ?? ''
        const word = getWordBoundsAt(lineText, pt.charOffset)
        const anchorStartPt: LogicalPoint = {
          lineIndex: drag.anchorLine,
          charOffset: drag.wordAnchorStart
        }
        const anchorEndPt: LogicalPoint = {
          lineIndex: drag.anchorLine,
          charOffset: drag.wordAnchorEnd
        }

        let nextAnchor: LogicalPoint
        let nextFocus: LogicalPoint
        if (compareLogicalPoints(pt, anchorStartPt) < 0) {
          nextAnchor = anchorEndPt
          nextFocus = { lineIndex: pt.lineIndex, charOffset: word.start }
        } else {
          nextAnchor = anchorStartPt
          nextFocus = {
            lineIndex: pt.lineIndex,
            charOffset:
              pt.lineIndex === drag.anchorLine ? Math.max(drag.wordAnchorEnd, word.end) : word.end
          }
        }

        commitSelection(
          { kind: 'text', anchor: nextAnchor, focus: nextFocus },
          { forceDomSync: true }
        )
        return
      }

      if (drag.granularity === 'line') {
        let nextAnchor: LogicalPoint
        let nextFocus: LogicalPoint
        if (pt.lineIndex < drag.anchorLine) {
          nextAnchor = {
            lineIndex: drag.anchorLine,
            charOffset: currentLines[drag.anchorLine]?.text.length ?? 0
          }
          nextFocus = { lineIndex: pt.lineIndex, charOffset: 0 }
        } else {
          nextAnchor = { lineIndex: drag.anchorLine, charOffset: 0 }
          nextFocus = {
            lineIndex: pt.lineIndex,
            charOffset: currentLines[pt.lineIndex]?.text.length ?? 0
          }
        }

        commitSelection(
          { kind: 'text', anchor: nextAnchor, focus: nextFocus },
          { forceDomSync: true }
        )
        return
      }

      commitSelection({ kind: 'text', anchor: drag.anchor, focus: pt }, { forceDomSync: true })
    },
    [commitSelection, getLineIndexFromClientY, getLogicalPointFromMouse]
  )

  const stopAutoScroll = useCallback(() => {
    if (autoScrollRafRef.current !== null) {
      cancelAnimationFrame(autoScrollRafRef.current)
      autoScrollRafRef.current = null
    }
  }, [])

  const startAutoScrollIfNeeded = useCallback(() => {
    if (autoScrollRafRef.current !== null) return

    const step = (): void => {
      const drag = dragStateRef.current
      const container = containerRef.current
      if (!drag || !drag.active || !container) {
        autoScrollRafRef.current = null
        return
      }

      const rect = container.getBoundingClientRect()
      const { clientX, clientY } = lastPointerRef.current
      const edgeZone = 28

      let deltaY = 0
      if (clientY < rect.top + edgeZone) {
        const dist = rect.top + edgeZone - clientY
        deltaY = -Math.min(42, Math.max(5, Math.round(dist * 0.45)))
      } else if (clientY > rect.bottom - edgeZone) {
        const dist = clientY - (rect.bottom - edgeZone)
        deltaY = Math.min(42, Math.max(5, Math.round(dist * 0.45)))
      }

      let deltaX = 0
      if (!layoutRef.current.wordWrap && drag.mode === 'text') {
        if (clientX < rect.left + edgeZone) {
          const dist = rect.left + edgeZone - clientX
          deltaX = -Math.min(36, Math.max(6, Math.round(dist * 0.45)))
        } else if (clientX > rect.right - edgeZone) {
          const dist = clientX - (rect.right - edgeZone)
          deltaX = Math.min(36, Math.max(6, Math.round(dist * 0.45)))
        }
      }

      if (deltaY !== 0 || deltaX !== 0) {
        const prevTop = container.scrollTop
        const prevLeft = container.scrollLeft
        if (deltaY !== 0) {
          container.scrollTop = Math.max(
            0,
            Math.min(container.scrollHeight - container.clientHeight, prevTop + deltaY)
          )
        }
        if (deltaX !== 0) {
          container.scrollLeft = Math.max(
            0,
            Math.min(container.scrollWidth - container.clientWidth, prevLeft + deltaX)
          )
        }
        if (container.scrollTop !== prevTop) {
          setScrollTop(container.scrollTop)
        }
        updateDragSelectionFromPointer(clientX, clientY)
        autoScrollRafRef.current = requestAnimationFrame(step)
      } else {
        autoScrollRafRef.current = null
      }
    }

    autoScrollRafRef.current = requestAnimationFrame(step)
  }, [containerRef, updateDragSelectionFromPointer])

  const finishDrag = useCallback(() => {
    const drag = dragStateRef.current
    if (!drag || !drag.active) return

    dragStateRef.current = null
    stopAutoScroll()

    const currentSel = selectionRef.current
    if (currentSel?.kind === 'text') {
      if (isTextSelectionCollapsed(currentSel)) {
        lastAnchorPointRef.current = currentSel.anchor
        lastLineAnchorRef.current = currentSel.anchor.lineIndex
        commitSelection(null, { forceDomSync: true, syncReactState: true })
        if (highlightWordRef.current && onHighlightWordChangeRef.current) {
          onHighlightWordChangeRef.current('')
        }
      } else {
        const { start, end } = normalizeTextSelection(currentSel.anchor, currentSel.focus)
        lastAnchorPointRef.current = currentSel.anchor
        lastLineAnchorRef.current = currentSel.anchor.lineIndex
        commitSelection(currentSel, { forceDomSync: true, syncReactState: true })

        // Single-line short selection (char drag or double-click word) highlights matching words
        if (
          drag.granularity !== 'line' &&
          start.lineIndex === end.lineIndex &&
          onHighlightWordChangeRef.current
        ) {
          const { text } = extractSelectionText(linesRef.current, currentSel)
          const trimmed = text.trim()
          if (trimmed && !trimmed.includes('\n') && trimmed.length <= 200) {
            if (trimmed !== highlightWordRef.current) {
              onHighlightWordChangeRef.current(trimmed)
            }
          }
        }
      }
    } else if (currentSel?.kind === 'lines') {
      lastLineAnchorRef.current = currentSel.anchorLine
      lastAnchorPointRef.current = { lineIndex: currentSel.anchorLine, charOffset: 0 }
      commitSelection(currentSel, { forceDomSync: false, syncReactState: true })
    }
  }, [commitSelection, stopAutoScroll])

  // Global mousemove / mouseup / blur listeners while dragging
  useEffect(() => {
    const handleWindowMouseMove = (e: MouseEvent): void => {
      const drag = dragStateRef.current
      if (!drag || !drag.active) return

      // Safety check: if mouse button was released outside window
      if ((e.buttons & 1) === 0) {
        finishDrag()
        return
      }

      lastPointerRef.current = { clientX: e.clientX, clientY: e.clientY }

      if (!drag.hasMoved) {
        const dx = Math.abs(e.clientX - drag.startX)
        const dy = Math.abs(e.clientY - drag.startY)
        if (dx < 3 && dy < 3) return
        drag.hasMoved = true
      }

      updateDragSelectionFromPointer(e.clientX, e.clientY)
      startAutoScrollIfNeeded()
    }

    const handleWindowMouseUp = (): void => {
      if (dragStateRef.current?.active) {
        finishDrag()
      }
    }

    const handleWindowBlur = (): void => {
      if (dragStateRef.current?.active) {
        finishDrag()
      }
    }

    window.addEventListener('mousemove', handleWindowMouseMove)
    window.addEventListener('mouseup', handleWindowMouseUp)
    window.addEventListener('blur', handleWindowBlur)
    return () => {
      window.removeEventListener('mousemove', handleWindowMouseMove)
      window.removeEventListener('mouseup', handleWindowMouseUp)
      window.removeEventListener('blur', handleWindowBlur)
      stopAutoScroll()
    }
  }, [finishDrag, startAutoScrollIfNeeded, stopAutoScroll, updateDragSelectionFromPointer])

  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      setScrollTop(e.currentTarget.scrollTop)
      onScroll(e)
      // Support spinning mouse wheel while holding left button to drag-select across pages
      if (dragStateRef.current?.active) {
        const { clientX, clientY } = lastPointerRef.current
        requestAnimationFrame(() => {
          if (dragStateRef.current?.active) {
            updateDragSelectionFromPointer(clientX, clientY)
          }
        })
      }
    },
    [onScroll, updateDragSelectionFromPointer]
  )

  const handleMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      const container = containerRef.current
      if (!container || linesRef.current.length === 0) return

      // Never intercept clicks on native vertical or horizontal scrollbars
      const rect = container.getBoundingClientRect()
      if (
        e.clientX >= rect.left + container.clientWidth ||
        e.clientY >= rect.top + container.clientHeight
      ) {
        return
      }

      const target = e.target as HTMLElement | null
      if (!target) return

      // Allow native text selection inside expanded inline JSON/XML payload boxes
      if (target.closest('.inline-payload-box')) {
        if (selectionRef.current) {
          commitSelection(null, { forceDomSync: false, syncReactState: true })
        }
        return
      }

      // Never interfere with bookmark pins, payload badges, or interactive controls
      if (
        target.closest('.log-bookmark-btn') ||
        target.closest('.log-payload-badge') ||
        target.closest('button, a, input, textarea')
      ) {
        return
      }

      e.preventDefault()
      try {
        container.focus({ preventScroll: true })
      } catch {
        // Ignore focus errors
      }

      lastPointerRef.current = { clientX: e.clientX, clientY: e.clientY }

      // Mode 1: Clicking/dragging the line-number gutter selects whole log lines
      const lineNumEl = target.closest('.log-line-num')
      if (lineNumEl) {
        const lineDiv = lineNumEl.closest('[data-line-index]')
        const clickedLine = lineDiv
          ? parseInt(lineDiv.getAttribute('data-line-index') || '-1', 10)
          : getLineIndexFromClientY(e.clientY)
        if (clickedLine < 0 || clickedLine >= linesRef.current.length) return

        const isCtrlOrCmd = e.ctrlKey || e.metaKey
        const existingSel = selectionRef.current

        if (highlightWordRef.current && onHighlightWordChangeRef.current) {
          onHighlightWordChangeRef.current('')
        }

        if (e.shiftKey && lastLineAnchorRef.current !== null) {
          const anchorLine = Math.max(
            0,
            Math.min(linesRef.current.length - 1, lastLineAnchorRef.current)
          )
          const minLine = Math.min(anchorLine, clickedLine)
          const maxLine = Math.max(anchorLine, clickedLine)
          const baseIntervals =
            isCtrlOrCmd && existingSel?.kind === 'lines' ? existingSel.intervals : []
          const intervals =
            baseIntervals.length > 0
              ? mergeLineIntervals([...baseIntervals, { start: minLine, end: maxLine }])
              : [{ start: minLine, end: maxLine }]

          commitSelection(
            { kind: 'lines', anchorLine, focusLine: clickedLine, intervals },
            { forceDomSync: true, syncReactState: true }
          )
          dragStateRef.current = {
            active: true,
            mode: 'gutter',
            granularity: 'line',
            anchor: { lineIndex: anchorLine, charOffset: 0 },
            wordAnchorStart: 0,
            wordAnchorEnd: 0,
            anchorLine,
            baseIntervals,
            hasMoved: true,
            startX: e.clientX,
            startY: e.clientY
          }
          return
        }

        if (isCtrlOrCmd) {
          const currentIntervals = existingSel?.kind === 'lines' ? existingSel.intervals : []
          const nextIntervals = toggleLineInIntervals(currentIntervals, clickedLine)
          lastLineAnchorRef.current = clickedLine
          lastAnchorPointRef.current = { lineIndex: clickedLine, charOffset: 0 }
          if (nextIntervals.length === 0) {
            commitSelection(null, { forceDomSync: true, syncReactState: true })
          } else {
            commitSelection(
              {
                kind: 'lines',
                anchorLine: clickedLine,
                focusLine: clickedLine,
                intervals: nextIntervals
              },
              { forceDomSync: true, syncReactState: true }
            )
          }
          return
        }

        lastLineAnchorRef.current = clickedLine
        lastAnchorPointRef.current = { lineIndex: clickedLine, charOffset: 0 }
        commitSelection(
          {
            kind: 'lines',
            anchorLine: clickedLine,
            focusLine: clickedLine,
            intervals: [{ start: clickedLine, end: clickedLine }]
          },
          { forceDomSync: true, syncReactState: true }
        )
        dragStateRef.current = {
          active: true,
          mode: 'gutter',
          granularity: 'line',
          anchor: { lineIndex: clickedLine, charOffset: 0 },
          wordAnchorStart: 0,
          wordAnchorEnd: 0,
          anchorLine: clickedLine,
          baseIntervals: [],
          hasMoved: false,
          startX: e.clientX,
          startY: e.clientY
        }
        return
      }

      // Mode 2: Free-form text range selection (single-click, double-click word, triple-click line, Shift+Click)
      const clickedPoint = getLogicalPointFromMouse(e.clientX, e.clientY)
      if (!clickedPoint) return

      if (e.shiftKey && lastAnchorPointRef.current) {
        const clampedAnchor: LogicalPoint = {
          lineIndex: Math.max(
            0,
            Math.min(linesRef.current.length - 1, lastAnchorPointRef.current.lineIndex)
          ),
          charOffset: Math.max(
            0,
            Math.min(
              linesRef.current[
                Math.max(
                  0,
                  Math.min(linesRef.current.length - 1, lastAnchorPointRef.current.lineIndex)
                )
              ]?.text.length ?? 0,
              lastAnchorPointRef.current.charOffset
            )
          )
        }
        commitSelection(
          { kind: 'text', anchor: clampedAnchor, focus: clickedPoint },
          { forceDomSync: true, syncReactState: true }
        )
        dragStateRef.current = {
          active: true,
          mode: 'text',
          granularity: 'char',
          anchor: clampedAnchor,
          wordAnchorStart: 0,
          wordAnchorEnd: 0,
          anchorLine: clampedAnchor.lineIndex,
          baseIntervals: [],
          hasMoved: true,
          startX: e.clientX,
          startY: e.clientY
        }
        return
      }

      if (e.detail >= 3) {
        const lineText = linesRef.current[clickedPoint.lineIndex]?.text ?? ''
        const anchor: LogicalPoint = { lineIndex: clickedPoint.lineIndex, charOffset: 0 }
        const focus: LogicalPoint = {
          lineIndex: clickedPoint.lineIndex,
          charOffset: lineText.length
        }
        lastAnchorPointRef.current = anchor
        lastLineAnchorRef.current = clickedPoint.lineIndex
        commitSelection(
          { kind: 'text', anchor, focus },
          { forceDomSync: true, syncReactState: true }
        )
        dragStateRef.current = {
          active: true,
          mode: 'text',
          granularity: 'line',
          anchor,
          wordAnchorStart: 0,
          wordAnchorEnd: lineText.length,
          anchorLine: clickedPoint.lineIndex,
          baseIntervals: [],
          hasMoved: true,
          startX: e.clientX,
          startY: e.clientY
        }
        return
      }

      if (e.detail === 2) {
        const lineText = linesRef.current[clickedPoint.lineIndex]?.text ?? ''
        const bounds = getWordBoundsAt(lineText, clickedPoint.charOffset)
        const anchor: LogicalPoint = {
          lineIndex: clickedPoint.lineIndex,
          charOffset: bounds.start
        }
        const focus: LogicalPoint = {
          lineIndex: clickedPoint.lineIndex,
          charOffset: bounds.end
        }
        lastAnchorPointRef.current = anchor
        lastLineAnchorRef.current = clickedPoint.lineIndex
        commitSelection(
          { kind: 'text', anchor, focus },
          { forceDomSync: true, syncReactState: true }
        )
        dragStateRef.current = {
          active: true,
          mode: 'text',
          granularity: 'word',
          anchor,
          wordAnchorStart: bounds.start,
          wordAnchorEnd: bounds.end,
          anchorLine: clickedPoint.lineIndex,
          baseIntervals: [],
          hasMoved: true,
          startX: e.clientX,
          startY: e.clientY
        }
        return
      }

      lastAnchorPointRef.current = clickedPoint
      lastLineAnchorRef.current = clickedPoint.lineIndex
      commitSelection(
        { kind: 'text', anchor: clickedPoint, focus: clickedPoint },
        { forceDomSync: true, syncReactState: true }
      )
      dragStateRef.current = {
        active: true,
        mode: 'text',
        granularity: 'char',
        anchor: clickedPoint,
        wordAnchorStart: 0,
        wordAnchorEnd: 0,
        anchorLine: clickedPoint.lineIndex,
        baseIntervals: [],
        hasMoved: false,
        startX: e.clientX,
        startY: e.clientY
      }
    },
    [containerRef, commitSelection, getLineIndexFromClientY, getLogicalPointFromMouse]
  )

  // Keyboard Shift+ArrowUp / Shift+ArrowDown whole-line range extension when log container is focused
  const handleContainerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!e.shiftKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return
      const currentLines = linesRef.current
      if (currentLines.length === 0) return

      const container = containerRef.current
      if (!container) return

      e.preventDefault()

      const currentSel = selectionRef.current
      let anchorLine: number
      let focusLine: number

      if (currentSel?.kind === 'lines') {
        anchorLine = currentSel.anchorLine
        focusLine = currentSel.focusLine
      } else if (currentSel?.kind === 'text') {
        anchorLine = currentSel.anchor.lineIndex
        focusLine = currentSel.focus.lineIndex
      } else if (lastLineAnchorRef.current !== null) {
        anchorLine = lastLineAnchorRef.current
        focusLine = lastLineAnchorRef.current
      } else {
        anchorLine = startIndexRef.current
        focusLine = startIndexRef.current
      }

      const delta = e.key === 'ArrowDown' ? 1 : -1
      const nextFocus = Math.max(0, Math.min(currentLines.length - 1, focusLine + delta))
      const minLine = Math.min(anchorLine, nextFocus)
      const maxLine = Math.max(anchorLine, nextFocus)

      lastLineAnchorRef.current = anchorLine
      commitSelection(
        {
          kind: 'lines',
          anchorLine,
          focusLine: nextFocus,
          intervals: [{ start: minLine, end: maxLine }]
        },
        { forceDomSync: true, syncReactState: true }
      )

      // Ensure the newly focused line is scrolled into view
      const {
        isUniform: uniform,
        itemOffsets: offsets,
        itemHeights: heights,
        lineHeight: lh
      } = layoutRef.current
      const lineTop = uniform || !offsets ? nextFocus * lh : offsets[nextFocus]
      const lineH = uniform || !heights ? lh : heights[nextFocus] || lh
      const viewTop = container.scrollTop
      const viewBottom = viewTop + container.clientHeight - CONTAINER_PADDING_Y * 2

      if (lineTop < viewTop) {
        container.scrollTop = Math.max(0, lineTop)
        setScrollTop(container.scrollTop)
      } else if (lineTop + lineH > viewBottom) {
        container.scrollTop = Math.max(
          0,
          lineTop + lineH - container.clientHeight + CONTAINER_PADDING_Y * 2
        )
        setScrollTop(container.scrollTop)
      }
    },
    [commitSelection, containerRef]
  )

  // Calculate start match index for each line and location of all matches across all lines
  const { lineMatchStartIndices, searchMatchLocations } = useMemo(() => {
    if (!searchKeyword || !lines || lines.length === 0) {
      return { lineMatchStartIndices: [], searchMatchLocations: [] }
    }
    const escapedWord = searchKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const regex = new RegExp(escapedWord, 'gi')
    const startIndices = new Array<number>(lines.length)
    const locations: { lineIndex: number; matchInLineIndex: number; globalIndex: number }[] = []
    let cumulative = 0
    const MAX_SEARCH_LOCATIONS = 5000

    for (let i = 0; i < lines.length; i++) {
      startIndices[i] = cumulative
      const text = lines[i].text || ''
      regex.lastIndex = 0
      let m: RegExpExecArray | null
      let matchInLineIndex = 0
      while ((m = regex.exec(text)) !== null) {
        if (locations.length < MAX_SEARCH_LOCATIONS) {
          locations.push({
            lineIndex: i,
            matchInLineIndex,
            globalIndex: cumulative + matchInLineIndex
          })
        }
        matchInLineIndex++
        if (m.index === regex.lastIndex) {
          regex.lastIndex++
        }
      }
      cumulative += matchInLineIndex
    }
    return { lineMatchStartIndices: startIndices, searchMatchLocations: locations }
  }, [lines, searchKeyword])

  const renderHighlightedText = useCallback(
    (text: string, lineIndex: number) => {
      const highlightInText = (plainText: string, word: string, className: string): string => {
        if (!word) return escapeHtml(plainText)
        const escapedWord = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const regex = new RegExp(`(${escapedWord})`, 'gi')
        const parts = plainText.split(regex)
        return parts
          .map((part, index) => {
            if (index % 2 === 1) {
              return `<mark class="${className}">${escapeHtml(part)}</mark>`
            }
            return escapeHtml(part)
          })
          .join('')
      }

      if (!searchKeyword && !highlightWord) {
        return escapeHtml(text)
      }

      if (!searchKeyword && highlightWord) {
        return highlightInText(text, highlightWord, 'log-highlight')
      }

      if (searchKeyword && !highlightWord) {
        const escapedWord = searchKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const regex = new RegExp(`(${escapedWord})`, 'gi')
        const parts = text.split(regex)
        let matchIdx = lineMatchStartIndices[lineIndex] ?? 0
        return parts
          .map((part, index) => {
            if (index % 2 === 1) {
              const isCurrent = matchIdx === currentMatchIndex
              const className = isCurrent ? 'search-match search-match-active' : 'search-match'
              const rendered = `<mark class="${className}" data-match-index="${matchIdx}">${escapeHtml(part)}</mark>`
              matchIdx++
              return rendered
            }
            return escapeHtml(part)
          })
          .join('')
      }

      const escapedSearch = searchKeyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const searchRegex = new RegExp(`(${escapedSearch})`, 'gi')
      const parts = text.split(searchRegex)
      let matchIdx = lineMatchStartIndices[lineIndex] ?? 0

      return parts
        .map((part, index) => {
          if (index % 2 === 1) {
            const isCurrent = matchIdx === currentMatchIndex
            const className = isCurrent ? 'search-match search-match-active' : 'search-match'
            const rendered = `<mark class="${className}" data-match-index="${matchIdx}">${escapeHtml(part)}</mark>`
            matchIdx++
            return rendered
          } else {
            return highlightInText(part, highlightWord, 'log-highlight')
          }
        })
        .join('')
    },
    [searchKeyword, lineMatchStartIndices, currentMatchIndex, highlightWord]
  )

  // Scroll to target line when currentMatchIndex changes
  useEffect(() => {
    if (
      currentMatchIndex >= 0 &&
      currentMatchIndex < searchMatchLocations.length &&
      (isUniform || (itemOffsets && itemOffsets.length > 0))
    ) {
      const target = searchMatchLocations[currentMatchIndex]
      const targetLineIdx = target.lineIndex
      const lineTop =
        isUniform || !itemOffsets ? targetLineIdx * lineHeight : itemOffsets[targetLineIdx]
      const lineH =
        isUniform || !itemHeights ? lineHeight : itemHeights[targetLineIdx] || lineHeight

      const container = containerRef.current
      if (!container) return

      const cHeight = container.clientHeight || containerHeight
      const currentScrollTop = container.scrollTop

      const isVisible =
        lineTop >= currentScrollTop + 10 && lineTop + lineH <= currentScrollTop + cHeight - 10

      if (!isVisible) {
        const targetScrollTop = Math.max(
          0,
          lineTop - Math.floor(cHeight / 2) + Math.floor(lineH / 2)
        )
        container.scrollTop = targetScrollTop
        setScrollTop(targetScrollTop)
      }

      const scrollActiveMatch = (): void => {
        const activeElement = container.querySelector(`[data-match-index="${currentMatchIndex}"]`)
        if (activeElement) {
          activeElement.scrollIntoView({
            behavior: 'smooth',
            block: 'nearest'
          })
        }
      }

      requestAnimationFrame(scrollActiveMatch)
    }
  }, [
    currentMatchIndex,
    searchMatchLocations,
    isUniform,
    itemOffsets,
    itemHeights,
    containerRef,
    containerHeight,
    lineHeight
  ])

  // Scroll to target line when targetFlashLine changes
  useEffect(() => {
    if (targetFlashLine !== null && lines.length > 0) {
      const idx = lines.findIndex((l) => l.originalIndex === targetFlashLine)
      if (idx !== -1) {
        const lineTop = isUniform || !itemOffsets ? idx * lineHeight : itemOffsets[idx]
        const lineH = isUniform || !itemHeights ? lineHeight : itemHeights[idx] || lineHeight
        const container = containerRef.current
        if (container) {
          const cHeight = container.clientHeight || containerHeight
          const targetScrollTop = Math.max(
            0,
            lineTop - Math.floor(cHeight / 2) + Math.floor(lineH / 2)
          )
          container.scrollTop = targetScrollTop
          setScrollTop(targetScrollTop)
        }
      }
    }
  }, [
    targetFlashLine,
    lines,
    isUniform,
    itemOffsets,
    itemHeights,
    containerRef,
    containerHeight,
    lineHeight
  ])

  const renderLevelBadge = (level?: LogLevel): React.JSX.Element | null => {
    if (!level || level === 'OTHER') return null
    let bgColor = 'rgba(100, 116, 139, 0.15)'
    let textColor = '#64748b'
    let borderColor = 'rgba(100, 116, 139, 0.3)'

    if (level === 'ERROR') {
      bgColor = isDark ? 'rgba(244, 63, 94, 0.25)' : '#ffe4e6'
      textColor = isDark ? '#fb7185' : '#e11d48'
      borderColor = isDark ? 'rgba(244, 63, 94, 0.45)' : '#fda4af'
    } else if (level === 'WARN') {
      bgColor = isDark ? 'rgba(234, 179, 8, 0.25)' : '#fef9c3'
      textColor = isDark ? '#facc15' : '#ca8a04'
      borderColor = isDark ? 'rgba(234, 179, 8, 0.45)' : '#fef08a'
    } else if (level === 'INFO') {
      bgColor = isDark ? 'rgba(59, 130, 246, 0.2)' : '#eff6ff'
      textColor = isDark ? '#60a5fa' : '#2563eb'
      borderColor = isDark ? 'rgba(59, 130, 246, 0.4)' : '#bfdbfe'
    } else if (level === 'DEBUG') {
      bgColor = isDark ? 'rgba(16, 185, 129, 0.2)' : '#f0fdf4'
      textColor = isDark ? '#34d399' : '#16a34a'
      borderColor = isDark ? 'rgba(16, 185, 129, 0.4)' : '#bbf7d0'
    }

    return (
      <span
        style={{
          display: 'inline-block',
          padding: '0 5px',
          marginRight: '6px',
          borderRadius: '3px',
          fontSize: '0.78em',
          fontWeight: 700,
          lineHeight: '1.4',
          backgroundColor: bgColor,
          color: textColor,
          border: `1px solid ${borderColor}`,
          userSelect: 'none',
          WebkitUserSelect: 'none',
          verticalAlign: 'middle',
          flexShrink: 0
        }}
      >
        {level}
      </span>
    )
  }

  // Precompute normalized range bounds for O(1) per-row highlight checks
  const textRangeBounds = useMemo(() => {
    if (!selection || selection.kind !== 'text' || isTextSelectionCollapsed(selection)) {
      return null
    }
    const { start, end } = normalizeTextSelection(selection.anchor, selection.focus)
    const effectiveEnd =
      end.lineIndex > start.lineIndex && end.charOffset === 0 ? end.lineIndex - 1 : end.lineIndex
    return { startLine: start.lineIndex, endLine: effectiveEnd }
  }, [selection])

  const contentWidth = wordWrap ? '100%' : `${Math.max(containerWidth, maxLineWidth)}px`

  return (
    <div
      ref={containerRef as React.RefObject<HTMLDivElement>}
      className="virtual-log-container"
      tabIndex={0}
      onScroll={handleScroll}
      onMouseDown={handleMouseDown}
      onKeyDown={handleContainerKeyDown}
      style={{
        background: isDark ? '#09090b' : '#ffffff',
        color: isDark ? '#e4e4e7' : '#1e293b',
        fontFamily: 'Fira Code, JetBrains Mono, ui-monospace, monospace',
        fontSize: `${fontSize}px`,
        lineHeight: '1.5',
        flex: 1,
        overflow: 'auto',
        borderRadius: 8,
        padding: `${CONTAINER_PADDING_Y}px 4px`,
        border: isDark ? '1px solid rgba(255, 255, 255, 0.06)' : '1px solid rgba(0, 0, 0, 0.08)',
        minHeight: 0,
        position: 'relative',
        outline: 'none'
      }}
    >
      {lineCount === 0 ? (
        <div style={{ padding: '20px', color: isDark ? '#71717a' : '#94a3b8' }}>
          No matching log entries...
        </div>
      ) : (
        <div
          style={{
            height: `${totalHeight}px`,
            position: 'relative',
            width: contentWidth,
            minWidth: '100%'
          }}
        >
          {/* Normal-flow slice container avoids Chromium absolute-positioning selection glitches */}
          <div
            className="virtual-log-slice"
            style={{
              position: 'absolute',
              top: `${sliceTopOffset}px`,
              left: 0,
              width: contentWidth,
              minWidth: '100%'
            }}
          >
            {visibleLines.map((item, idx) => {
              const actualIndex = startIndex + idx
              const height = isUniform || !itemHeights ? lineHeight : itemHeights[actualIndex]
              const originalIndex = item.originalIndex
              const markColor = (markedLines || {})[originalIndex]
              const isBookmarked = !!(bookmarkedLines || {})[originalIndex]
              const bookmarkData = (bookmarkedLines || {})[originalIndex]
              const isFlashing = targetFlashLine === originalIndex

              const isWholeLineSelected =
                selection?.kind === 'lines' && isLineInIntervals(selection.intervals, actualIndex)
              const isInTextRange =
                textRangeBounds !== null &&
                actualIndex >= textRangeBounds.startLine &&
                actualIndex <= textRangeBounds.endLine

              const bookmarkTitle = isBookmarked
                ? bookmarkData?.name
                  ? `Bookmark: ${bookmarkData.name}`
                  : 'Remove Bookmark (Pin)'
                : 'Bookmark Line (Pin)'

              const isPayloadExpanded = !!(
                expandedPayloadLines && expandedPayloadLines[originalIndex]
              )
              const detectedPayload =
                isPayloadExpanded || item.text.includes('{') || item.text.includes('<')
                  ? detectPayload(item.text)
                  : null

              let className = 'log-line'
              if (markColor) className += ` marked-${markColor}`
              if (isBookmarked) className += ' is-bookmarked'
              if (isFlashing) className += ' flash-highlight'
              if (item.isContext) className += ' is-context-line'
              if (isPayloadExpanded) className += ' has-expanded-payload'
              if (isWholeLineSelected) className += ' is-line-selected'
              if (isInTextRange) className += ' is-range-selected'

              const lineStyle: React.CSSProperties = {
                position: 'relative',
                width: '100%',
                height: `${height}px`,
                boxSizing: 'border-box',
                overflow: 'hidden',
                display: 'flex',
                flexDirection: 'column',
                borderLeft: '4px solid transparent'
              }

              if (markColor) {
                const colorMap: Record<string, { bg: string; text: string; border: string }> = {
                  blue: { bg: '#3b82f6', text: '#ffffff', border: '#1d4ed8' },
                  red: { bg: '#ef4444', text: '#ffffff', border: '#b91c1c' },
                  green: { bg: '#10b981', text: '#ffffff', border: '#047857' },
                  orange: { bg: '#f97316', text: '#ffffff', border: '#c2410c' },
                  purple: { bg: '#8b5cf6', text: '#ffffff', border: '#6d28d9' }
                }
                const config = colorMap[markColor]
                if (config) {
                  lineStyle.backgroundColor = config.bg
                  lineStyle.color = config.text
                  lineStyle.borderLeft = `4px solid ${config.border}`
                }
              } else if (item.isContext) {
                lineStyle.backgroundColor = isDark
                  ? 'rgba(168, 85, 247, 0.12)'
                  : 'rgba(168, 85, 247, 0.06)'
                lineStyle.borderLeft = isDark ? '4px dashed #a855f7' : '4px dashed #9333ea'
                lineStyle.opacity = 0.9
              } else if (item.level === 'ERROR') {
                lineStyle.backgroundColor = isDark ? 'rgba(244, 63, 94, 0.32)' : '#ffe4e6'
                lineStyle.borderLeft = isDark ? '4px solid #f43f5e' : '4px solid #e11d48'
              } else if (item.level === 'WARN') {
                lineStyle.backgroundColor = isDark ? 'rgba(234, 179, 8, 0.24)' : '#fef9c3'
                lineStyle.borderLeft = isDark ? '4px solid #eab308' : '4px solid #ca8a04'
              }

              return (
                <div
                  key={`${originalIndex}-${actualIndex}`}
                  className={className}
                  data-original-index={originalIndex}
                  data-line-index={actualIndex}
                  data-timestamp={item.timestamp || ''}
                  data-level={item.level || 'OTHER'}
                  onContextMenu={(e) => onContextMenu(e, originalIndex, item.timestamp, item.text)}
                  onMouseEnter={() => onHoverLine?.(originalIndex, item.text)}
                  style={lineStyle}
                >
                  {/* Main Log Line Content Row */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      width: '100%',
                      lineHeight: `${lineHeight}px`,
                      whiteSpace: wordWrap ? 'pre-wrap' : 'pre',
                      wordBreak: wordWrap ? 'break-all' : 'normal'
                    }}
                  >
                    {showLineNumbers && (
                      <span
                        className="log-line-num"
                        title="Click to select line, drag or Shift+Click for range, Ctrl+Click to toggle"
                        style={{
                          userSelect: 'none',
                          WebkitUserSelect: 'none',
                          display: 'inline-block',
                          minWidth: `${maxLineDigits}ch`,
                          textAlign: 'right',
                          marginRight: '8px',
                          paddingLeft: '4px',
                          paddingRight: '4px',
                          opacity: isWholeLineSelected || isInTextRange ? 1 : 0.45,
                          fontSize: '0.9em',
                          color: 'inherit',
                          alignSelf: 'stretch',
                          cursor: 'pointer',
                          flexShrink: 0
                        }}
                      >
                        {originalIndex + 1}
                      </span>
                    )}
                    {item.isContext && (
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '0 5px',
                          marginRight: '6px',
                          borderRadius: '3px',
                          fontSize: '0.75em',
                          fontWeight: 600,
                          lineHeight: '1.4',
                          backgroundColor: isDark
                            ? 'rgba(168, 85, 247, 0.25)'
                            : 'rgba(147, 51, 234, 0.15)',
                          color: isDark ? '#c084fc' : '#7e22ce',
                          border: isDark
                            ? '1px solid rgba(168, 85, 247, 0.4)'
                            : '1px solid rgba(147, 51, 234, 0.3)',
                          userSelect: 'none',
                          WebkitUserSelect: 'none',
                          flexShrink: 0
                        }}
                      >
                        Context
                      </span>
                    )}
                    <span
                      className={`log-bookmark-btn${isBookmarked ? ' active' : ''}`}
                      title={bookmarkTitle}
                      data-bookmark-index={originalIndex}
                      onClick={(e) => {
                        e.stopPropagation()
                        onToggleBookmark(originalIndex, item.text, item.timestamp)
                      }}
                      style={{
                        cursor: 'pointer',
                        userSelect: 'none',
                        WebkitUserSelect: 'none',
                        marginRight: '8px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: '20px',
                        height: '20px',
                        borderRadius: '4px',
                        backgroundColor: isBookmarked ? '#faad14' : 'transparent',
                        color: isBookmarked
                          ? '#141414'
                          : isDark
                            ? 'rgba(255, 255, 255, 0.3)'
                            : 'rgba(0, 0, 0, 0.3)',
                        boxShadow: isBookmarked ? '0 0 8px rgba(250, 173, 20, 0.65)' : 'none',
                        flexShrink: 0,
                        marginTop: '2px'
                      }}
                    >
                      {isBookmarked ? (
                        <PushpinFilled style={{ fontSize: '12px' }} />
                      ) : (
                        <PushpinOutlined style={{ fontSize: '12px' }} />
                      )}
                    </span>
                    {isBookmarked && bookmarkData?.name && (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          backgroundColor: 'rgba(250, 173, 20, 0.15)',
                          color: isDark ? '#fadb14' : '#d48806',
                          border: '1px solid rgba(250, 173, 20, 0.4)',
                          borderRadius: '3px',
                          fontSize: '11px',
                          padding: '0 5px',
                          marginRight: '6px',
                          lineHeight: '18px',
                          height: '18px',
                          fontWeight: 500,
                          userSelect: 'none',
                          WebkitUserSelect: 'none',
                          flexShrink: 0
                        }}
                        title={`Bookmark Label: ${bookmarkData.name}`}
                      >
                        🏷️ {bookmarkData.name}
                      </span>
                    )}
                    {renderLevelBadge(item.level)}
                    {/* Inline Payload Badge */}
                    {detectedPayload && (
                      <span
                        className="log-payload-badge"
                        onClick={(e) => {
                          e.stopPropagation()
                          onToggleExpandPayload?.(originalIndex)
                        }}
                        title={`Click to ${isPayloadExpanded ? 'collapse' : 'expand'} formatted ${detectedPayload.type.toUpperCase()}`}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          padding: '0 5px',
                          marginRight: '6px',
                          borderRadius: '3px',
                          fontSize: '0.74em',
                          fontWeight: 700,
                          lineHeight: '1.4',
                          cursor: 'pointer',
                          backgroundColor:
                            detectedPayload.type === 'json'
                              ? isDark
                                ? 'rgba(59, 130, 246, 0.22)'
                                : '#eff6ff'
                              : isDark
                                ? 'rgba(249, 115, 22, 0.22)'
                                : '#fff7ed',
                          color:
                            detectedPayload.type === 'json'
                              ? isDark
                                ? '#60a5fa'
                                : '#2563eb'
                              : isDark
                                ? '#fb923c'
                                : '#ea580c',
                          border: `1px solid ${
                            detectedPayload.type === 'json'
                              ? isDark
                                ? 'rgba(59, 130, 246, 0.45)'
                                : '#bfdbfe'
                              : isDark
                                ? 'rgba(249, 115, 22, 0.45)'
                                : '#fed7aa'
                          }`,
                          userSelect: 'none',
                          WebkitUserSelect: 'none',
                          flexShrink: 0,
                          verticalAlign: 'middle',
                          marginTop: 2
                        }}
                      >
                        {detectedPayload.type === 'json' ? '{ } JSON' : '< > XML'}
                      </span>
                    )}
                    <span
                      className="log-text-content"
                      dangerouslySetInnerHTML={{
                        __html: renderHighlightedText(item.text, actualIndex)
                      }}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        wordBreak: wordWrap ? 'break-all' : 'normal',
                        cursor: 'text'
                      }}
                    />
                  </div>

                  {/* Inline Formatted Payload Box */}
                  {isPayloadExpanded && detectedPayload && (
                    <div
                      className="inline-payload-box"
                      onClick={(e) => e.stopPropagation()}
                      onContextMenu={(e) => e.stopPropagation()}
                      style={{
                        margin: '4px 8px 6px 36px',
                        borderRadius: '6px',
                        border: `1px solid ${isDark ? '#30363d' : '#d0d7de'}`,
                        backgroundColor: isDark ? '#161b22' : '#f6f8fa',
                        boxShadow: isDark
                          ? '0 4px 12px rgba(0, 0, 0, 0.5)'
                          : '0 2px 8px rgba(0, 0, 0, 0.08)',
                        display: 'flex',
                        flexDirection: 'column',
                        height: `${INLINE_PAYLOAD_HEIGHT - 12}px`,
                        overflow: 'hidden',
                        lineHeight: '1.4'
                      }}
                    >
                      {/* Inline Header Toolbar */}
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '4px 10px',
                          backgroundColor: isDark ? '#1f242c' : '#f1f5f9',
                          borderBottom: `1px solid ${isDark ? '#30363d' : '#e2e8f0'}`,
                          fontSize: '11px',
                          userSelect: 'none',
                          WebkitUserSelect: 'none'
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span
                            style={{
                              fontWeight: 700,
                              color: detectedPayload.type === 'json' ? '#3b82f6' : '#f97316'
                            }}
                          >
                            {detectedPayload.type.toUpperCase()} Payload
                          </span>
                          <span style={{ color: isDark ? '#8b949e' : '#64748b' }}>
                            {detectedPayload.summary}
                          </span>
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <button
                            type="button"
                            onClick={async () => {
                              const ok = await copyTextToClipboard(detectedPayload.formatted)
                              if (ok) {
                                message.success('Formatted payload copied to clipboard')
                              }
                            }}
                            style={{
                              background: 'transparent',
                              border: 'none',
                              cursor: 'pointer',
                              fontSize: '11px',
                              color: isDark ? '#93c5fd' : '#2563eb',
                              padding: '2px 6px',
                              borderRadius: 3
                            }}
                            title="Copy formatted text"
                          >
                            Copy
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              onOpenPayloadDrawer?.(originalIndex, item.text)
                            }}
                            style={{
                              background: isDark ? '#238636' : '#10b981',
                              color: '#fff',
                              border: 'none',
                              cursor: 'pointer',
                              fontSize: '11px',
                              padding: '2px 8px',
                              borderRadius: 3,
                              fontWeight: 500
                            }}
                            title="Open in full-featured Side Drawer"
                          >
                            Open Drawer ↗
                          </button>
                          <button
                            type="button"
                            onClick={() => onToggleExpandPayload?.(originalIndex)}
                            style={{
                              background: 'transparent',
                              border: 'none',
                              cursor: 'pointer',
                              fontSize: '13px',
                              color: isDark ? '#8b949e' : '#64748b',
                              padding: '0 4px'
                            }}
                            title="Collapse"
                          >
                            ×
                          </button>
                        </div>
                      </div>

                      {/* Inline Preformatted Code Area */}
                      <div
                        style={{
                          flex: 1,
                          overflow: 'auto',
                          padding: '8px 12px',
                          fontFamily: '"Fira Code", "JetBrains Mono", monospace',
                          fontSize: '11.5px',
                          color: isDark ? '#c9d1d9' : '#24292f'
                        }}
                      >
                        <pre style={{ margin: 0, whiteSpace: 'pre' }}>
                          {detectedPayload.formatted}
                        </pre>
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
