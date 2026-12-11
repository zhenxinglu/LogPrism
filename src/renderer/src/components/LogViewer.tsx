import React, { useState, useEffect, useRef, useCallback } from 'react'
import { ConfigProvider, theme, message, Modal, Progress, Button, Spin } from 'antd'
import enUS from 'antd/locale/en_US'
import zhCN from 'antd/locale/zh_CN'
import dayjs from 'dayjs'
import { useTranslation } from 'react-i18next'

import { TabBar, SplitMode } from './TabBar'
import { LogSingleViewer, LogTabSession } from './LogSingleViewer'
import { RemoteLogModal, SshConfig } from './RemoteLogModal'
import { getSavedLanguage, setSavedLanguage } from '../i18n'

const defaultStart = dayjs('00:00:00', 'HH:mm:ss')
const defaultEnd = dayjs('23:59:59.999', 'HH:mm:ss.SSS')
export interface PersistedFilterState {
  includeKeywords?: string
  excludeKeywords?: string
  isIncludeCaseSensitive?: boolean
  isExcludeCaseSensitive?: boolean
  selectedLogLevels?: Record<string, boolean>
  startTime?: string | null
  endTime?: string | null
}

const generateTabId = (): string =>
  `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

const createInitialTabSession = (
  id: string,
  title: string,
  filePath?: string,
  defaultShowTimeline: boolean = true,
  filterDefaults?: PersistedFilterState
): LogTabSession => ({
  id,
  title,
  type: 'local',
  filePath,
  content: '',
  totalLines: 0,
  fileSize: 0,
  updateTime: null,
  lastUpdateTimestamp: null,
  includeKeywords: filterDefaults?.includeKeywords ?? '',
  excludeKeywords: filterDefaults?.excludeKeywords ?? '',
  isIncludeCaseSensitive: filterDefaults?.isIncludeCaseSensitive ?? false,
  isExcludeCaseSensitive: filterDefaults?.isExcludeCaseSensitive ?? false,
  startTime: filterDefaults?.startTime !== undefined
    ? (filterDefaults.startTime ? dayjs(filterDefaults.startTime, 'HH:mm:ss.SSS') : null)
    : defaultStart,
  endTime: filterDefaults?.endTime !== undefined
    ? (filterDefaults.endTime ? dayjs(filterDefaults.endTime, 'HH:mm:ss.SSS') : null)
    : defaultEnd,
  selectedLogLevels: filterDefaults?.selectedLogLevels ?? { ERROR: true, WARN: true, INFO: true, DEBUG: true, OTHER: true },
  selectedFormatId: 'auto',
  markedLines: {},
  bookmarkedLines: {},
  highlightWord: '',
  tailMode: true,
  wordWrap: true,
  fontSize: 13,
  showLineNumbers: true,
  showTimeline: defaultShowTimeline
})

export default function LogViewer(): React.JSX.Element {
  const { t } = useTranslation()
  const [currentLang, setCurrentLang] = useState<'en' | 'zh'>(() => getSavedLanguage())
  const [themeMode, setThemeMode] = useState<'dark' | 'light'>(() => {
    return (localStorage.getItem('themeMode') as 'dark' | 'light') || 'dark'
  })
  const [showTimeline, setShowTimeline] = useState<boolean>(true)

  const [tabs, setTabs] = useState<LogTabSession[]>([
    createInitialTabSession('tab-1', 'Untitled Log')
  ])
  const [activeTabId, setActiveTabId] = useState<string>('tab-1')

  // Split View States
  const [splitMode, setSplitMode] = useState<SplitMode>('none')
  const [activeTabIdPaneA, setActiveTabIdPaneA] = useState<string | null>('tab-1')
  const [activeTabIdPaneB, setActiveTabIdPaneB] = useState<string | null>(null)
  const [activePane, setActivePane] = useState<'paneA' | 'paneB'>('paneA')
  const [scrollSync, setScrollSync] = useState<boolean>(false)
  const [scrollTopPercentageA, setScrollTopPercentageA] = useState<number | null>(null)
  const [scrollTopPercentageB, setScrollTopPercentageB] = useState<number | null>(null)

  const [recentFiles, setRecentFiles] = useState<string[]>([])
  const [appVersion, setAppVersion] = useState<string>('')
  const [isInitialized, setIsInitialized] = useState<boolean>(false)
  const [savedFilterState, setSavedFilterState] = useState<PersistedFilterState | undefined>(undefined)

  const activeTab = tabs.find((t) => t.id === activeTabId) || tabs[0]

  // Active sessions for Pane A and Pane B
  const sessionPaneA = tabs.find((t) => t.id === (activeTabIdPaneA || activeTabId)) || tabs[0]
  const sessionPaneB =
    tabs.find((t) => t.id === activeTabIdPaneB) ||
    tabs.find((t) => t.id !== sessionPaneA.id) ||
    sessionPaneA

  const activeSession =
    splitMode === 'none'
      ? activeTab
      : activePane === 'paneA'
        ? sessionPaneA
        : sessionPaneB

  // SSH Modal & Updater States
  const [remoteModalOpen, setRemoteModalOpen] = useState<boolean>(false)
  const [updateModalVisible, setUpdateModalVisible] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<
    'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
  >('idle')
  const [updateInfo, setUpdateInfo] = useState<{ version: string; releaseNotes?: string } | null>(
    null
  )
  const [downloadPercent, setDownloadPercent] = useState<number>(0)
  const [updateErrorMsg, setUpdateErrorMsg] = useState<string>('')
  const [isLoadingFile, setIsLoadingFile] = useState<boolean>(false)

  const isDarkMode = themeMode === 'dark'
  const antdLocale = currentLang === 'zh' ? zhCN : enUS

  const handleLanguageChange = (lang: 'en' | 'zh') => {
    setSavedLanguage(lang)
    setCurrentLang(lang)
    window.api.saveSettings({ language: lang })
  }

  const handleCheckForUpdates = async () => {
    setUpdateModalVisible(true)
    setUpdateStatus('checking')
    setUpdateErrorMsg('')

    const timeoutId = setTimeout(() => {
      setUpdateStatus((prev) => {
        if (prev === 'checking') {
          setUpdateErrorMsg(
            t('updater.timeoutMsg', {
              defaultValue: 'Update check timed out. Please check your network connection.'
            })
          )
          return 'error'
        }
        return prev
      })
    }, 15000)

    try {
      const res = await window.api.checkForUpdates()
      clearTimeout(timeoutId)
      if (res && res.error) {
        setUpdateStatus('error')
        setUpdateErrorMsg(res.message || t('updater.errorTitle'))
      } else if (res && res.isDev) {
        setUpdateStatus('not-available')
      }
    } catch (err: any) {
      clearTimeout(timeoutId)
      setUpdateStatus('error')
      setUpdateErrorMsg(err?.message || t('updater.errorTitle'))
    }
  }

  // Hook up updater events
  useEffect(() => {
    const unsubChecking = window.api.onUpdaterEvent('updater:checking', () => {
      setUpdateStatus('checking')
      setUpdateModalVisible(true)
    })
    const unsubAvailable = window.api.onUpdaterEvent('updater:available', (info) => {
      setUpdateInfo(info)
      setUpdateStatus('available')
      setUpdateModalVisible(true)
    })
    const unsubNotAvailable = window.api.onUpdaterEvent('updater:not-available', () => {
      setUpdateStatus('not-available')
      setUpdateModalVisible(true)
    })
    const unsubProgress = window.api.onUpdaterEvent('updater:progress', (progressObj) => {
      setUpdateStatus('downloading')
      setDownloadPercent(Math.round(progressObj.percent || 0))
    })
    const unsubDownloaded = window.api.onUpdaterEvent('updater:downloaded', (info) => {
      setUpdateInfo(info)
      setUpdateStatus('downloaded')
    })
    const unsubError = window.api.onUpdaterEvent('updater:error', (errorText) => {
      setUpdateErrorMsg(errorText || t('updater.errorTitle'))
      setUpdateStatus('error')
      setUpdateModalVisible(true)
    })

    return () => {
      unsubChecking()
      unsubAvailable()
      unsubNotAvailable()
      unsubProgress()
      unsubDownloaded()
      unsubError()
    }
  }, [t])

  // Load app startup data & last opened file
  useEffect(() => {
    const initialize = async () => {
      setIsLoadingFile(true)
      try {
        const ver = await window.api.getAppVersion()
        setAppVersion(ver)
      } catch {}

      try {
        const settings = await window.api.getSettings()
        let initialShowTimeline = true
        let initialFilterState: PersistedFilterState | undefined = undefined

        if (settings) {
          if (settings.themeMode) setThemeMode(settings.themeMode)
          if (settings.splitMode) setSplitMode(settings.splitMode)
          if (settings.scrollSync !== undefined) setScrollSync(settings.scrollSync)
          if (typeof settings.showTimeline === 'boolean') {
            initialShowTimeline = settings.showTimeline
            setShowTimeline(settings.showTimeline)
          }
          if (settings.language === 'en' || settings.language === 'zh') {
            setCurrentLang(settings.language)
            setSavedLanguage(settings.language)
          }
          if (settings.filterState) {
            initialFilterState = settings.filterState
            setSavedFilterState(settings.filterState)
          }
        }

        const lastFileRes = await window.api.getLastFile()
        if (lastFileRes) {
          if (lastFileRes.recentFiles) setRecentFiles(lastFileRes.recentFiles)

          if (lastFileRes.filePath) {
            const fileName = lastFileRes.filePath.split(/[/\\]/).pop() || lastFileRes.filePath
            let fileContent = lastFileRes.content
            if (fileContent === null && lastFileRes.totalLines) {
              const lineRes = await window.api.readLogLines(
                lastFileRes.filePath,
                0,
                lastFileRes.totalLines
              )
              fileContent = lineRes && lineRes.lines ? lineRes.lines.join('\n') : ''
            }

            const initialTab: LogTabSession = {
              ...createInitialTabSession('tab-1', fileName, lastFileRes.filePath, initialShowTimeline, initialFilterState),
              content: fileContent || '',
              totalLines: lastFileRes.totalLines || 0,
              fileSize: lastFileRes.fileSize || 0
            }
            setTabs([initialTab])
            setActiveTabId('tab-1')
            setActiveTabIdPaneA('tab-1')
          } else {
            setTabs((prev) =>
              prev.map((t) => ({
                ...t,
                showTimeline: initialShowTimeline,
                ...(initialFilterState ? {
                  includeKeywords: initialFilterState.includeKeywords ?? t.includeKeywords,
                  excludeKeywords: initialFilterState.excludeKeywords ?? t.excludeKeywords,
                  isIncludeCaseSensitive: initialFilterState.isIncludeCaseSensitive ?? t.isIncludeCaseSensitive,
                  isExcludeCaseSensitive: initialFilterState.isExcludeCaseSensitive ?? t.isExcludeCaseSensitive,
                  selectedLogLevels: initialFilterState.selectedLogLevels ?? t.selectedLogLevels,
                  startTime: initialFilterState.startTime !== undefined
                    ? (initialFilterState.startTime ? dayjs(initialFilterState.startTime, 'HH:mm:ss.SSS') : null)
                    : t.startTime,
                  endTime: initialFilterState.endTime !== undefined
                    ? (initialFilterState.endTime ? dayjs(initialFilterState.endTime, 'HH:mm:ss.SSS') : null)
                    : t.endTime
                } : {})
              }))
            )
          }
        } else {
          setTabs((prev) =>
            prev.map((t) => ({
              ...t,
              showTimeline: initialShowTimeline,
              ...(initialFilterState ? {
                includeKeywords: initialFilterState.includeKeywords ?? t.includeKeywords,
                excludeKeywords: initialFilterState.excludeKeywords ?? t.excludeKeywords,
                isIncludeCaseSensitive: initialFilterState.isIncludeCaseSensitive ?? t.isIncludeCaseSensitive,
                isExcludeCaseSensitive: initialFilterState.isExcludeCaseSensitive ?? t.isExcludeCaseSensitive,
                selectedLogLevels: initialFilterState.selectedLogLevels ?? t.selectedLogLevels,
                startTime: initialFilterState.startTime !== undefined
                  ? (initialFilterState.startTime ? dayjs(initialFilterState.startTime, 'HH:mm:ss.SSS') : null)
                  : t.startTime,
                endTime: initialFilterState.endTime !== undefined
                  ? (initialFilterState.endTime ? dayjs(initialFilterState.endTime, 'HH:mm:ss.SSS') : null)
                  : t.endTime
              } : {})
            }))
          )
        }
      } catch (err) {
        console.error('Initialization error:', err)
      } finally {
        setIsInitialized(true)
        setIsLoadingFile(false)
      }
    }
    initialize()
  }, [])

  const activeWindowTitle =
    activeSession?.type === 'remote' && activeSession.remoteConfig
      ? `LogPrism - ssh://${activeSession.remoteConfig.username}@${activeSession.remoteConfig.host}:${activeSession.remoteConfig.port || 22}${activeSession.remoteConfig.remotePath}`
      : activeSession?.filePath
        ? `LogPrism - ${activeSession.filePath}`
        : 'LogPrism'

  // Keep window title in sync with the currently selected tab
  useEffect(() => {
    document.title = activeWindowTitle
    window.api.setWindowTitle(activeWindowTitle)
  }, [activeWindowTitle])

  // Auto-save settings on change
  useEffect(() => {
    if (!isInitialized) return

    const activeFilterState: PersistedFilterState | undefined = activeTab
      ? {
          includeKeywords: activeTab.includeKeywords,
          excludeKeywords: activeTab.excludeKeywords,
          isIncludeCaseSensitive: activeTab.isIncludeCaseSensitive,
          isExcludeCaseSensitive: activeTab.isExcludeCaseSensitive,
          selectedLogLevels: activeTab.selectedLogLevels,
          startTime: activeTab.startTime ? activeTab.startTime.format('HH:mm:ss.SSS') : null,
          endTime: activeTab.endTime ? activeTab.endTime.format('HH:mm:ss.SSS') : null
        }
      : undefined

    if (activeFilterState) {
      setSavedFilterState(activeFilterState)
    }

    const timer = setTimeout(() => {
      window.api.saveSettings({
        themeMode,
        splitMode,
        scrollSync,
        showTimeline,
        language: currentLang,
        filterState: activeFilterState
      })
      localStorage.setItem('themeMode', themeMode)
    }, 500)
    return () => clearTimeout(timer)
  }, [
    isInitialized,
    themeMode,
    splitMode,
    scrollSync,
    showTimeline,
    currentLang,
    activeTab?.includeKeywords,
    activeTab?.excludeKeywords,
    activeTab?.isIncludeCaseSensitive,
    activeTab?.isExcludeCaseSensitive,
    activeTab?.selectedLogLevels,
    activeTab?.startTime,
    activeTab?.endTime
  ])

  // Listen to file watcher updates across all tabs
  useEffect(() => {
    const unsubscribe = window.api.onLogFileChanged(async (data: any) => {
      if (typeof data === 'object' && data.filePath) {
        const filePath = data.filePath
        const now = dayjs()

        let fileContent = data.content
        if (fileContent === null && data.totalLines) {
          const lineRes = await window.api.readLogLines(filePath, 0, data.totalLines)
          if (lineRes && lineRes.lines) {
            fileContent = lineRes.lines.join('\n')
          }
        }

        setTabs((prevTabs) =>
          prevTabs.map((t) => {
            const tPath = (t.filePath || '').replace(/\\/g, '/').toLowerCase()
            const dPath = (filePath || '').replace(/\\/g, '/').toLowerCase()
            if (tPath === dPath || t.filePath === filePath) {
              const updatedContent = fileContent !== null ? fileContent : t.content
              const updatedLinesCount = updatedContent ? updatedContent.split(/\r?\n/).length : 0
              return {
                ...t,
                content: updatedContent,
                totalLines: updatedLinesCount || data.totalLines || t.totalLines,
                fileSize: data.fileSize || t.fileSize,
                updateTime: now.format('HH:mm:ss'),
                lastUpdateTimestamp: now.valueOf()
              }
            }
            return t
          })
        )
      }
    })
    return () => unsubscribe()
  }, [])

  // Listen to remote SSH data across all tabs with per-tab chunk buffering
  const remoteBufferRef = useRef<Record<string, string>>({})

  useEffect(() => {
    let flushTimer: NodeJS.Timeout | null = null

    const flushBuffer = () => {
      const pendingChunks = remoteBufferRef.current
      if (Object.keys(pendingChunks).length === 0) return
      remoteBufferRef.current = {}
      const now = dayjs()

      setTabs((prevTabs) => {
        let hasChanges = false
        const nextTabs = prevTabs.map((t) => {
          const incomingChunk = pendingChunks[t.id]
          if (t.type === 'remote' && incomingChunk) {
            hasChanges = true
            const rawCombined = (t.content || '') + incomingChunk
            const lineCount = rawCombined ? rawCombined.split(/\r?\n/).length : 0
            return {
              ...t,
              content: rawCombined,
              totalLines: lineCount,
              updateTime: now.format('HH:mm:ss'),
              lastUpdateTimestamp: now.valueOf()
            }
          }
          return t
        })
        return hasChanges ? nextTabs : prevTabs
      })
    }

    const unsubData = window.api.onRemoteLogData(({ tabId, data }) => {
      if (!tabId || !data) return
      remoteBufferRef.current[tabId] = (remoteBufferRef.current[tabId] || '') + data
      if (!flushTimer) {
        flushTimer = setTimeout(() => {
          flushTimer = null
          flushBuffer()
        }, 100)
      }
    })

    const unsubStatus = window.api.onRemoteLogStatus(
      ({ tabId, status, message: statusMsg, host, remotePath }) => {
        if (!tabId) return

        setTabs((prevTabs) => {
          let hasChanges = false
          const nextTabs = prevTabs.map((t) => {
            if (t.id === tabId && t.type === 'remote') {
              hasChanges = true
              return {
                ...t,
                remoteStatus: status,
                remoteStatusMessage: statusMsg
              }
            }
            return t
          })
          return hasChanges ? nextTabs : prevTabs
        })

        if (status === 'error' && statusMsg) {
          const targetLabel =
            host && remotePath ? `${host}:${remotePath}` : host || remotePath || tabId
          message.error(`SSH (${targetLabel}): ${statusMsg}`)
        }
      }
    )

    return () => {
      unsubData()
      unsubStatus()
      if (flushTimer) clearTimeout(flushTimer)
    }
  }, [])

  // Update a single tab session
  const updateTabSession = useCallback((tabId: string, updated: Partial<LogTabSession>) => {
    if (typeof updated.showTimeline === 'boolean') {
      setShowTimeline(updated.showTimeline)
    }
    setTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, ...updated } : t)))
  }, [])

  const handleUpdateActiveSession = useCallback(
    (updated: Partial<LogTabSession>) => updateTabSession(activeSession.id, updated),
    [activeSession.id, updateTabSession]
  )

  const handleUpdatePaneASession = useCallback(
    (updated: Partial<LogTabSession>) => updateTabSession(sessionPaneA.id, updated),
    [sessionPaneA.id, updateTabSession]
  )

  const handleUpdatePaneBSession = useCallback(
    (updated: Partial<LogTabSession>) => updateTabSession(sessionPaneB.id, updated),
    [sessionPaneB.id, updateTabSession]
  )

  // Open local file in new tab
  const handleOpenLocalFile = async () => {
    setIsLoadingFile(true)
    try {
      const res = await window.api.openLogFile()
      if (res && res.filePath) {
        const fileName = res.filePath.split(/[/\\]/).pop() || res.filePath
        let fileContent = res.content
        if (fileContent === null && res.totalLines) {
          const lineRes = await window.api.readLogLines(res.filePath, 0, res.totalLines)
          fileContent = lineRes && lineRes.lines ? lineRes.lines.join('\n') : ''
        }

        if (res.recentFiles) setRecentFiles(res.recentFiles)

        const newTabId = `tab-${Date.now()}`
        const newTab: LogTabSession = {
          ...createInitialTabSession(newTabId, fileName, res.filePath, showTimeline, savedFilterState),
          content: fileContent || '',
          totalLines: res.totalLines || 0,
          fileSize: res.fileSize || 0
        }

        setTabs((prev) => [...prev, newTab])
        setActiveTabId(newTabId)

        if (activePane === 'paneA' || !activeTabIdPaneA) {
          setActiveTabIdPaneA(newTabId)
        } else {
          setActiveTabIdPaneB(newTabId)
        }
      }
    } finally {
      setIsLoadingFile(false)
    }
  }

  // Select recent file in new or active tab
  const handleSelectRecentFile = async (filePath: string) => {
    setIsLoadingFile(true)
    try {
      const res = await window.api.openFileByPath(filePath)
      if (res.success && res.filePath) {
        const fileName = res.filePath.split(/[/\\]/).pop() || res.filePath
        let fileContent = res.content
        if ((fileContent === null || fileContent === undefined) && res.totalLines) {
          const lineRes = await window.api.readLogLines(res.filePath, 0, res.totalLines)
          fileContent = lineRes && lineRes.lines ? lineRes.lines.join('\n') : ''
        }
        if (res.recentFiles) setRecentFiles(res.recentFiles)

        const currentTab = activeSession
        if (
          currentTab &&
          currentTab.type === 'local' &&
          !currentTab.filePath &&
          !currentTab.content
        ) {
          updateTabSession(currentTab.id, {
            title: fileName,
            filePath: res.filePath,
            content: fileContent || '',
            totalLines: res.totalLines || 0,
            fileSize: res.fileSize || 0
          })
        } else {
          const newTabId = `tab-${Date.now()}`
          const newTab: LogTabSession = {
            ...createInitialTabSession(newTabId, fileName, res.filePath, showTimeline, savedFilterState),
            content: fileContent || '',
            totalLines: res.totalLines || 0,
            fileSize: res.fileSize || 0
          }
          setTabs((prev) => [...prev, newTab])
          setActiveTabId(newTabId)
          if (activePane === 'paneA') setActiveTabIdPaneA(newTabId)
          else setActiveTabIdPaneB(newTabId)
        }
      } else {
        message.error(res.error || 'Failed to open file.')
      }
    } finally {
      setIsLoadingFile(false)
    }
  }

  // Connect SSH remote log in an independent tab
  const handleConnectRemoteSsh = async (config: SshConfig) => {
    const fileName = config.remotePath.split('/').filter(Boolean).pop() || config.remotePath
    const serverLabel = config.name?.trim() || config.host
    const title = `${fileName} (${serverLabel})`

    const currentTab = activeSession

    const targetTabId = generateTabId()

    if (currentTab && currentTab.type === 'local' && !currentTab.filePath && !currentTab.content) {
      const replacedId = currentTab.id
      setTabs((prev) =>
        prev.map((t) =>
          t.id === replacedId
            ? {
                ...t,
                id: targetTabId,
                title,
                type: 'remote',
                filePath: undefined,
                remoteConfig: config,
                remoteStatus: 'connecting',
                remoteStatusMessage: undefined,
                content: '',
                totalLines: 0,
                fileSize: 0,
                updateTime: null,
                lastUpdateTimestamp: null
              }
            : t
        )
      )
      setActiveTabId(targetTabId)
      if (activeTabIdPaneA === replacedId || !activeTabIdPaneA) setActiveTabIdPaneA(targetTabId)
      if (activeTabIdPaneB === replacedId) setActiveTabIdPaneB(targetTabId)
    } else {
      const newTab: LogTabSession = {
        ...createInitialTabSession(targetTabId, title, undefined, showTimeline, savedFilterState),
        type: 'remote',
        remoteConfig: config,
        remoteStatus: 'connecting',
        remoteStatusMessage: undefined
      }

      setTabs((prev) => [...prev, newTab])
      setActiveTabId(targetTabId)
      if (activePane === 'paneA' || !activeTabIdPaneA) setActiveTabIdPaneA(targetTabId)
      else setActiveTabIdPaneB(targetTabId)
    }

    delete remoteBufferRef.current[targetTabId]
    await window.api.connectRemoteLog(targetTabId, config)
  }

  const handleDisconnectRemoteTab = async (tabId: string) => {
    delete remoteBufferRef.current[tabId]
    await window.api.disconnectRemoteLog(tabId)
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId && t.type === 'remote'
          ? {
              ...t,
              remoteStatus: 'disconnected',
              remoteStatusMessage: 'Disconnected by user'
            }
          : t
      )
    )
  }

  const handleReconnectRemoteTab = async (tabId: string) => {
    const targetTab = tabs.find((t) => t.id === tabId)
    if (!targetTab || targetTab.type !== 'remote' || !targetTab.remoteConfig) return

    delete remoteBufferRef.current[tabId]
    setTabs((prev) =>
      prev.map((t) =>
        t.id === tabId
          ? {
              ...t,
              content: '',
              totalLines: 0,
              updateTime: null,
              lastUpdateTimestamp: null,
              remoteStatus: 'connecting',
              remoteStatusMessage: undefined
            }
          : t
      )
    )
    await window.api.connectRemoteLog(tabId, targetTab.remoteConfig)
  }

  // Tab closing handlers
  const handleCloseTab = (tabId: string) => {
    const targetTab = tabs.find((t) => t.id === tabId)
    if (targetTab?.filePath) {
      const otherSameFileTabs = tabs.filter(
        (t) => t.id !== tabId && t.filePath === targetTab.filePath
      )
      if (otherSameFileTabs.length === 0) {
        window.api.unwatchLogFile(targetTab.filePath)
      }
    }
    if (targetTab?.type === 'remote') {
      delete remoteBufferRef.current[tabId]
      window.api.disconnectRemoteLog(tabId)
    }

    const newTabs = tabs.filter((t) => t.id !== tabId)
    if (newTabs.length === 0) {
      const fallbackId = generateTabId()
      const fallbackTab = createInitialTabSession(fallbackId, t('tabs.untitled'), undefined, showTimeline)
      setTabs([fallbackTab])
      setActiveTabId(fallbackId)
      setActiveTabIdPaneA(fallbackId)
      setActiveTabIdPaneB(null)
      return
    }

    setTabs(newTabs)
    const fallbackNextTabId = newTabs[newTabs.length - 1].id
    if (activeTabId === tabId) {
      setActiveTabId(fallbackNextTabId)
    }
    if (activeTabIdPaneA === tabId) {
      setActiveTabIdPaneA(splitMode === 'none' ? fallbackNextTabId : newTabs[0].id)
    }
    if (activeTabIdPaneB === tabId) {
      setActiveTabIdPaneB(newTabs.length > 1 ? newTabs[1].id : newTabs[0].id)
    }
  }

  const handleCloseOtherTabs = (tabId: string) => {
    const keptTab = tabs.find((t) => t.id === tabId)
    tabs.forEach((t) => {
      if (t.id !== tabId) {
        if (t.filePath && t.filePath !== keptTab?.filePath) {
          window.api.unwatchLogFile(t.filePath)
        }
        if (t.type === 'remote') {
          delete remoteBufferRef.current[t.id]
          window.api.disconnectRemoteLog(t.id)
        }
      }
    })
    const remaining = tabs.filter((t) => t.id === tabId)
    setTabs(remaining)
    setActiveTabId(tabId)
    setActiveTabIdPaneA(tabId)
    setActiveTabIdPaneB(null)
  }

  const handleCloseAllTabs = () => {
    const hasRemoteTabs = tabs.some((t) => t.type === 'remote')
    tabs.forEach((t) => {
      if (t.filePath) window.api.unwatchLogFile(t.filePath)
    })
    remoteBufferRef.current = {}
    if (hasRemoteTabs) {
      window.api.disconnectRemoteLog()
    }
    const fallbackId = generateTabId()
    const fallbackTab = createInitialTabSession(fallbackId, t('tabs.untitled'), undefined, showTimeline)
    setTabs([fallbackTab])
    setActiveTabId(fallbackId)
    setActiveTabIdPaneA(fallbackId)
    setActiveTabIdPaneB(null)
  }

  return (
    <ConfigProvider
      locale={antdLocale}
      theme={{
        algorithm: isDarkMode ? theme.darkAlgorithm : theme.defaultAlgorithm
      }}
    >
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          height: '100vh',
          width: '100vw',
          overflow: 'hidden',
          backgroundColor: isDarkMode ? '#0f0f11' : '#f5f5f7'
        }}
      >
        {/* Top Tab Bar */}
        <TabBar
          tabs={tabs}
          activeTabId={activeTabId}
          activeTabIdPaneA={activeTabIdPaneA}
          activeTabIdPaneB={activeTabIdPaneB}
          splitMode={splitMode}
          activePane={activePane}
          scrollSync={scrollSync}
          isDarkMode={isDarkMode}
          onSelectTab={(tabId) => {
            setActiveTabId(tabId)
            if (activePane === 'paneA') setActiveTabIdPaneA(tabId)
            else setActiveTabIdPaneB(tabId)
          }}
          onCloseTab={handleCloseTab}
          onCloseOtherTabs={handleCloseOtherTabs}
          onCloseAllTabs={handleCloseAllTabs}
          onOpenLocalFile={handleOpenLocalFile}
          onOpenRemoteSsh={() => setRemoteModalOpen(true)}
          onDisconnectRemote={handleDisconnectRemoteTab}
          onReconnectRemote={handleReconnectRemoteTab}
          onChangeSplitMode={(mode) => {
            setSplitMode(mode)
            if (mode === 'none') {
              setActiveTabId(activeSession.id)
            } else if (!activeTabIdPaneB && tabs.length > 1) {
              setActiveTabIdPaneB(tabs[1].id)
            }
          }}
          onToggleScrollSync={() => setScrollSync(!scrollSync)}
        />

        {/* Log View Area (Single View or Split View Grid) */}
        <div style={{ flex: 1, position: 'relative', overflow: 'hidden', display: 'flex' }}>
          {isLoadingFile && (
            <div
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                zIndex: 1000,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: isDarkMode ? 'rgba(0, 0, 0, 0.45)' : 'rgba(255, 255, 255, 0.65)',
                backdropFilter: 'blur(3px)'
              }}
            >
              <Spin size="large" />
              <span
                style={{
                  marginTop: 12,
                  fontSize: 14,
                  fontWeight: 500,
                  color: isDarkMode ? '#e6edf3' : '#1f2328'
                }}
              >
                {t('common.loading', { defaultValue: 'Loading log file...' })}
              </span>
            </div>
          )}
          {splitMode === 'none' ? (
            <div style={{ width: '100%', height: '100%' }}>
              <LogSingleViewer
                session={activeSession}
                isActivePane={true}
                isDarkMode={isDarkMode}
                currentLang={currentLang}
                onChangeLang={handleLanguageChange}
                onUpdateSession={handleUpdateActiveSession}
                onOpenLogFile={handleOpenLocalFile}
                onOpenRemoteSsh={() => setRemoteModalOpen(true)}
                onDisconnectRemote={() => handleDisconnectRemoteTab(activeSession.id)}
                onReconnectRemote={() => handleReconnectRemoteTab(activeSession.id)}
                onSelectRecentFile={handleSelectRecentFile}
                recentFiles={recentFiles}
                onClearRecentFiles={async () => {
                  await window.api.clearRecentFiles()
                  setRecentFiles([])
                }}
                appVersion={appVersion}
                onCheckForUpdates={handleCheckForUpdates}
                onToggleTheme={() => setThemeMode(isDarkMode ? 'light' : 'dark')}
              />
            </div>
          ) : (
            <div
              style={{
                display: 'flex',
                flexDirection: splitMode === 'horizontal' ? 'row' : 'column',
                width: '100%',
                height: '100%',
                gap: 4
              }}
            >
              {/* Pane A */}
              <div
                onMouseDownCapture={() => {
                  setActivePane('paneA')
                  setActiveTabId(sessionPaneA.id)
                }}
                onClick={() => {
                  setActivePane('paneA')
                  setActiveTabId(sessionPaneA.id)
                }}
                style={{
                  flex: 1,
                  height: '100%',
                  outline: activePane === 'paneA' ? '2px solid #1677ff' : 'none',
                  borderRadius: 4,
                  overflow: 'hidden'
                }}
              >
                <LogSingleViewer
                  session={sessionPaneA}
                  isActivePane={activePane === 'paneA'}
                  isDarkMode={isDarkMode}
                  currentLang={currentLang}
                  onChangeLang={handleLanguageChange}
                  paneLabel="Pane A"
                  allTabs={tabs}
                  onSelectTabForPane={(tabId) => {
                    setActivePane('paneA')
                    setActiveTabId(tabId)
                    setActiveTabIdPaneA(tabId)
                  }}
                  onUpdateSession={handleUpdatePaneASession}
                  onOpenLogFile={handleOpenLocalFile}
                  onOpenRemoteSsh={() => setRemoteModalOpen(true)}
                  onDisconnectRemote={() => handleDisconnectRemoteTab(sessionPaneA.id)}
                  onReconnectRemote={() => handleReconnectRemoteTab(sessionPaneA.id)}
                  onSelectRecentFile={handleSelectRecentFile}
                  recentFiles={recentFiles}
                  onClearRecentFiles={async () => {
                    await window.api.clearRecentFiles()
                    setRecentFiles([])
                  }}
                  appVersion={appVersion}
                  onCheckForUpdates={handleCheckForUpdates}
                  onToggleTheme={() => setThemeMode(isDarkMode ? 'light' : 'dark')}
                  onScrollSync={(percentage) => {
                    if (scrollSync) setScrollTopPercentageB(percentage)
                  }}
                  scrollTopPercentage={scrollSync ? scrollTopPercentageA : null}
                />
              </div>

              {/* Pane B */}
              <div
                onMouseDownCapture={() => {
                  setActivePane('paneB')
                  setActiveTabId(sessionPaneB.id)
                }}
                onClick={() => {
                  setActivePane('paneB')
                  setActiveTabId(sessionPaneB.id)
                }}
                style={{
                  flex: 1,
                  height: '100%',
                  outline: activePane === 'paneB' ? '2px solid #722ed1' : 'none',
                  borderRadius: 4,
                  overflow: 'hidden'
                }}
              >
                <LogSingleViewer
                  session={sessionPaneB}
                  isActivePane={activePane === 'paneB'}
                  isDarkMode={isDarkMode}
                  currentLang={currentLang}
                  onChangeLang={handleLanguageChange}
                  paneLabel="Pane B"
                  allTabs={tabs}
                  onSelectTabForPane={(tabId) => {
                    setActivePane('paneB')
                    setActiveTabId(tabId)
                    setActiveTabIdPaneB(tabId)
                  }}
                  onUpdateSession={handleUpdatePaneBSession}
                  onOpenLogFile={handleOpenLocalFile}
                  onOpenRemoteSsh={() => setRemoteModalOpen(true)}
                  onDisconnectRemote={() => handleDisconnectRemoteTab(sessionPaneB.id)}
                  onReconnectRemote={() => handleReconnectRemoteTab(sessionPaneB.id)}
                  onSelectRecentFile={handleSelectRecentFile}
                  recentFiles={recentFiles}
                  onClearRecentFiles={async () => {
                    await window.api.clearRecentFiles()
                    setRecentFiles([])
                  }}
                  appVersion={appVersion}
                  onCheckForUpdates={handleCheckForUpdates}
                  onToggleTheme={() => setThemeMode(isDarkMode ? 'light' : 'dark')}
                  onScrollSync={(percentage) => {
                    if (scrollSync) setScrollTopPercentageA(percentage)
                  }}
                  scrollTopPercentage={scrollSync ? scrollTopPercentageB : null}
                />
              </div>
            </div>
          )}
        </div>

        {/* Remote SSH Setup Modal */}
        <RemoteLogModal
          open={remoteModalOpen}
          onClose={() => setRemoteModalOpen(false)}
          onConnect={handleConnectRemoteSsh}
        />

        {/* Software Updater Modal */}
        <Modal
          title={t('updater.title')}
          open={updateModalVisible}
          onCancel={() => setUpdateModalVisible(false)}
          footer={[
            updateStatus === 'downloaded' ? (
              <Button
                key="install"
                type="primary"
                onClick={() => window.api.quitAndInstall()}
              >
                {t('updater.restartAndInstall')}
              </Button>
            ) : updateStatus === 'available' ? (
              <Button
                key="download"
                type="primary"
                onClick={() => window.api.downloadUpdate()}
              >
                {t('updater.downloadNow')}
              </Button>
            ) : updateStatus === 'error' ? (
              <React.Fragment key="error-footer">
                <Button key="retry" type="primary" onClick={handleCheckForUpdates}>
                  {t('updater.checking').replace('...', '')}
                </Button>
                <Button key="close" onClick={() => setUpdateModalVisible(false)}>
                  {t('updater.close')}
                </Button>
              </React.Fragment>
            ) : (
              <Button key="close" onClick={() => setUpdateModalVisible(false)}>
                {t('updater.close')}
              </Button>
            )
          ]}
        >
          {(updateStatus === 'idle' || updateStatus === 'checking') && (
            <div style={{ textAlign: 'center', padding: '20px 0' }}>
              <Spin style={{ marginRight: 8 }} />
              <span>{t('updater.checking')}</span>
            </div>
          )}
          {updateStatus === 'not-available' && <p>{t('updater.notAvailable')}</p>}
          {updateStatus === 'available' && (
            <div>
              <p>{t('updater.available')}</p>
              {updateInfo && (
                <p>
                  <strong>{t('updater.newVersion', { version: updateInfo.version })}</strong>
                </p>
              )}
            </div>
          )}
          {updateStatus === 'downloading' && (
            <div>
              <p>{t('updater.downloading')}</p>
              <Progress percent={downloadPercent} />
            </div>
          )}
          {updateStatus === 'downloaded' && <p>{t('updater.downloadedMsg')}</p>}
          {updateStatus === 'error' && (
            <p style={{ color: '#ff4d4f', wordBreak: 'break-word' }}>
              {updateErrorMsg || t('updater.errorTitle')}
            </p>
          )}
        </Modal>
      </div>
    </ConfigProvider>
  )
}
