export interface LogicalPoint {
  lineIndex: number
  charOffset: number
}

export interface LineInterval {
  /** Inclusive start index in the currently displayed lines array */
  start: number
  /** Inclusive end index in the currently displayed lines array */
  end: number
}

export interface TextLogSelection {
  kind: 'text'
  anchor: LogicalPoint
  focus: LogicalPoint
}

export interface LinesLogSelection {
  kind: 'lines'
  anchorLine: number
  focusLine: number
  /** Sorted, merged, non-overlapping inclusive intervals */
  intervals: LineInterval[]
}

export type LogSelection = TextLogSelection | LinesLogSelection | null

export interface SelectionSummary {
  hasSelection: boolean
  lineCount: number
  isWholeLineMode: boolean
  isMultiLine: boolean
}

export interface SelectableLogLine {
  text: string
  originalIndex: number
}

export function compareLogicalPoints(a: LogicalPoint, b: LogicalPoint): number {
  if (a.lineIndex !== b.lineIndex) {
    return a.lineIndex < b.lineIndex ? -1 : 1
  }
  if (a.charOffset !== b.charOffset) {
    return a.charOffset < b.charOffset ? -1 : 1
  }
  return 0
}

export function normalizeTextSelection(
  anchor: LogicalPoint,
  focus: LogicalPoint
): { start: LogicalPoint; end: LogicalPoint } {
  if (compareLogicalPoints(anchor, focus) <= 0) {
    return { start: anchor, end: focus }
  }
  return { start: focus, end: anchor }
}

export function isTextSelectionCollapsed(selection: TextLogSelection): boolean {
  return (
    selection.anchor.lineIndex === selection.focus.lineIndex &&
    selection.anchor.charOffset === selection.focus.charOffset
  )
}

export function mergeLineIntervals(intervals: LineInterval[]): LineInterval[] {
  if (intervals.length <= 1) {
    return intervals.map((item) => ({
      start: Math.min(item.start, item.end),
      end: Math.max(item.start, item.end)
    }))
  }

  const normalized = intervals
    .map((item) => ({
      start: Math.min(item.start, item.end),
      end: Math.max(item.start, item.end)
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end)

  const merged: LineInterval[] = [normalized[0]]
  for (let i = 1; i < normalized.length; i++) {
    const current = normalized[i]
    const last = merged[merged.length - 1]
    if (current.start <= last.end + 1) {
      if (current.end > last.end) {
        last.end = current.end
      }
    } else {
      merged.push({ ...current })
    }
  }
  return merged
}

export function isLineInIntervals(intervals: LineInterval[], lineIndex: number): boolean {
  let low = 0
  let high = intervals.length - 1
  while (low <= high) {
    const mid = (low + high) >> 1
    const interval = intervals[mid]
    if (lineIndex < interval.start) {
      high = mid - 1
    } else if (lineIndex > interval.end) {
      low = mid + 1
    } else {
      return true
    }
  }
  return false
}

export function toggleLineInIntervals(
  intervals: LineInterval[],
  lineIndex: number
): LineInterval[] {
  if (!isLineInIntervals(intervals, lineIndex)) {
    return mergeLineIntervals([...intervals, { start: lineIndex, end: lineIndex }])
  }

  const next: LineInterval[] = []
  for (const interval of intervals) {
    if (lineIndex < interval.start || lineIndex > interval.end) {
      next.push(interval)
      continue
    }
    if (interval.start === interval.end) {
      continue
    }
    if (lineIndex === interval.start) {
      next.push({ start: interval.start + 1, end: interval.end })
    } else if (lineIndex === interval.end) {
      next.push({ start: interval.start, end: interval.end - 1 })
    } else {
      next.push({ start: interval.start, end: lineIndex - 1 })
      next.push({ start: lineIndex + 1, end: interval.end })
    }
  }
  return next
}

export function getIntervalsLineCount(intervals: LineInterval[]): number {
  let total = 0
  for (const interval of intervals) {
    if (interval.end >= interval.start) {
      total += interval.end - interval.start + 1
    }
  }
  return total
}

export function isLineSelectedInRange(selection: LogSelection, lineIndex: number): boolean {
  if (!selection) return false
  if (selection.kind === 'lines') {
    return isLineInIntervals(selection.intervals, lineIndex)
  }
  if (isTextSelectionCollapsed(selection)) return false
  const { start, end } = normalizeTextSelection(selection.anchor, selection.focus)
  return lineIndex >= start.lineIndex && lineIndex <= end.lineIndex
}

export function getSelectionSummary(selection: LogSelection, totalLines: number): SelectionSummary {
  if (!selection || totalLines <= 0) {
    return {
      hasSelection: false,
      lineCount: 0,
      isWholeLineMode: false,
      isMultiLine: false
    }
  }

  if (selection.kind === 'lines') {
    const clampedIntervals = selection.intervals
      .map((item) => ({
        start: Math.max(0, Math.min(totalLines - 1, item.start)),
        end: Math.max(0, Math.min(totalLines - 1, item.end))
      }))
      .filter((item) => item.start <= item.end)

    const lineCount = getIntervalsLineCount(clampedIntervals)
    return {
      hasSelection: lineCount > 0,
      lineCount,
      isWholeLineMode: lineCount > 0,
      isMultiLine: lineCount > 1
    }
  }

  if (isTextSelectionCollapsed(selection)) {
    return {
      hasSelection: false,
      lineCount: 0,
      isWholeLineMode: false,
      isMultiLine: false
    }
  }

  const { start, end } = normalizeTextSelection(selection.anchor, selection.focus)
  const clampedStartLine = Math.max(0, Math.min(totalLines - 1, start.lineIndex))
  const clampedEndLine = Math.max(0, Math.min(totalLines - 1, end.lineIndex))

  // If the selection ends at column 0 of a subsequent line, exclude that trailing empty slice
  // from the reported line count so dragging to the start of the next line counts accurately.
  const effectiveEndLine =
    clampedEndLine > clampedStartLine && end.charOffset === 0 ? clampedEndLine - 1 : clampedEndLine

  const lineCount = Math.max(1, effectiveEndLine - clampedStartLine + 1)

  return {
    hasSelection: true,
    lineCount,
    isWholeLineMode: false,
    isMultiLine: lineCount > 1
  }
}

export function extractSelectionText(
  lines: SelectableLogLine[],
  selection: LogSelection,
  options?: { withLineNumbers?: boolean }
): { text: string; lineCount: number; hasSelection: boolean } {
  if (!selection || lines.length === 0) {
    return { text: '', lineCount: 0, hasSelection: false }
  }

  const withLineNumbers = Boolean(options?.withLineNumbers)
  const formatLine = (line: SelectableLogLine, content: string): string =>
    withLineNumbers ? `${line.originalIndex + 1}: ${content}` : content

  if (selection.kind === 'lines') {
    const chunks: string[] = []
    for (const interval of selection.intervals) {
      const start = Math.max(0, interval.start)
      const end = Math.min(lines.length - 1, interval.end)
      for (let i = start; i <= end; i++) {
        const line = lines[i]
        chunks.push(formatLine(line, line.text))
      }
    }
    return {
      text: chunks.join('\n'),
      lineCount: chunks.length,
      hasSelection: chunks.length > 0
    }
  }

  if (isTextSelectionCollapsed(selection)) {
    return { text: '', lineCount: 0, hasSelection: false }
  }

  const { start, end } = normalizeTextSelection(selection.anchor, selection.focus)
  const startLineIdx = Math.max(0, Math.min(lines.length - 1, start.lineIndex))
  const endLineIdx = Math.max(0, Math.min(lines.length - 1, end.lineIndex))

  if (startLineIdx === endLineIdx) {
    const line = lines[startLineIdx]
    const safeStart = Math.max(0, Math.min(line.text.length, start.charOffset))
    const safeEnd = Math.max(safeStart, Math.min(line.text.length, end.charOffset))
    const slice = line.text.slice(safeStart, safeEnd)
    return {
      text: slice ? formatLine(line, slice) : '',
      lineCount: slice ? 1 : 0,
      hasSelection: slice.length > 0
    }
  }

  const chunks: string[] = []
  for (let i = startLineIdx; i <= endLineIdx; i++) {
    const line = lines[i]
    if (i === startLineIdx) {
      const safeStart = Math.max(0, Math.min(line.text.length, start.charOffset))
      chunks.push(formatLine(line, line.text.slice(safeStart)))
    } else if (i === endLineIdx) {
      const safeEnd = Math.max(0, Math.min(line.text.length, end.charOffset))
      // When dragging down to column 0 of the next line, omit an empty trailing line unless
      // the user explicitly selected characters on it.
      if (safeEnd === 0 && i > startLineIdx) {
        continue
      }
      chunks.push(formatLine(line, line.text.slice(0, safeEnd)))
    } else {
      chunks.push(formatLine(line, line.text))
    }
  }

  const resultText = chunks.join('\n')
  const hasContent = chunks.length > 1 || resultText.length > 0

  return {
    text: resultText,
    lineCount: hasContent ? chunks.length : 0,
    hasSelection: hasContent
  }
}

export function clampTextSelectionToMountedRange(
  selection: TextLogSelection,
  startIndex: number,
  endIndex: number,
  lines: SelectableLogLine[]
): { start: LogicalPoint; end: LogicalPoint } | null {
  if (isTextSelectionCollapsed(selection) || lines.length === 0 || endIndex <= startIndex) {
    return null
  }

  const { start, end } = normalizeTextSelection(selection.anchor, selection.focus)
  const mountedLastIndex = Math.min(lines.length - 1, endIndex - 1)
  if (mountedLastIndex < startIndex) return null

  // Disjoint from mounted viewport slice
  if (end.lineIndex < startIndex || start.lineIndex > mountedLastIndex) {
    return null
  }

  const clampedStart: LogicalPoint =
    start.lineIndex < startIndex
      ? { lineIndex: startIndex, charOffset: 0 }
      : {
          lineIndex: start.lineIndex,
          charOffset: Math.max(
            0,
            Math.min(lines[start.lineIndex]?.text.length ?? 0, start.charOffset)
          )
        }

  const clampedEnd: LogicalPoint =
    end.lineIndex > mountedLastIndex
      ? {
          lineIndex: mountedLastIndex,
          charOffset: lines[mountedLastIndex]?.text.length ?? 0
        }
      : {
          lineIndex: end.lineIndex,
          charOffset: Math.max(0, Math.min(lines[end.lineIndex]?.text.length ?? 0, end.charOffset))
        }

  if (compareLogicalPoints(clampedStart, clampedEnd) >= 0) {
    return null
  }

  return { start: clampedStart, end: clampedEnd }
}

const WORD_CHAR_REGEX = /[\p{L}\p{N}_]/u
const WHITESPACE_REGEX = /\s/

export function getWordBoundsAt(text: string, offset: number): { start: number; end: number } {
  if (!text) return { start: 0, end: 0 }
  const clamped = Math.max(0, Math.min(text.length, offset))
  // Prefer the character at `clamped`; if at the end of line or boundary, look one char left.
  let probeIdx = clamped
  if (probeIdx >= text.length) {
    probeIdx = text.length - 1
  } else if (
    probeIdx > 0 &&
    !WORD_CHAR_REGEX.test(text[probeIdx]) &&
    WORD_CHAR_REGEX.test(text[probeIdx - 1])
  ) {
    probeIdx = probeIdx - 1
  }

  const ch = text[probeIdx]
  if (WORD_CHAR_REGEX.test(ch)) {
    let start = probeIdx
    let end = probeIdx + 1
    while (start > 0 && WORD_CHAR_REGEX.test(text[start - 1])) start--
    while (end < text.length && WORD_CHAR_REGEX.test(text[end])) end++
    return { start, end }
  }

  if (WHITESPACE_REGEX.test(ch)) {
    let start = probeIdx
    let end = probeIdx + 1
    while (start > 0 && WHITESPACE_REGEX.test(text[start - 1])) start--
    while (end < text.length && WHITESPACE_REGEX.test(text[end])) end++
    return { start, end }
  }

  return { start: probeIdx, end: probeIdx + 1 }
}

export function preserveSelectionAcrossLineUpdates(
  selection: LogSelection,
  prevLines: SelectableLogLine[],
  nextLines: SelectableLogLine[]
): LogSelection {
  if (!selection || nextLines.length === 0) return null
  if (prevLines === nextLines) return selection

  const lineMatches = (index: number): boolean => {
    const prev = prevLines[index]
    const next = nextLines[index]
    return Boolean(
      prev && next && prev.originalIndex === next.originalIndex && prev.text === next.text
    )
  }

  const intervalMatches = (start: number, end: number): boolean => {
    if (!lineMatches(start) || !lineMatches(end)) return false
    if (end - start > 1) {
      const mid = (start + end) >> 1
      if (!lineMatches(mid)) return false
    }
    return true
  }

  if (selection.kind === 'text') {
    const { start, end } = normalizeTextSelection(selection.anchor, selection.focus)
    return intervalMatches(start.lineIndex, end.lineIndex) ? selection : null
  }

  if (selection.intervals.length === 0) return null
  const allBoundariesMatch = selection.intervals.every((interval) =>
    intervalMatches(interval.start, interval.end)
  )
  return allBoundariesMatch ? selection : null
}

function legacyCopyText(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false
  const previousFocus = document.activeElement as HTMLElement | null
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.cssText =
    'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;'
  document.body.appendChild(textarea)
  textarea.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    textarea.remove()
    try {
      previousFocus?.focus({ preventScroll: true })
    } catch {
      // Ignore focus restoration errors
    }
  }
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to synchronous textarea fallback
  }
  return legacyCopyText(text)
}
