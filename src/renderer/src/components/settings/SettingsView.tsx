import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import {
  Activity,
  Check,
  ChevronDown,
  Compass,
  Copy,
  Download,
  ExternalLink,
  Info,
  KeyRound,
  Loader2,
  Moon,
  Network,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  Zap
} from 'lucide-react'
import {
  APP_ABOUT_DESCRIPTION,
  APP_BUILD_VERSION,
  APP_LICENSE_NOTE,
  APP_RELEASES_URL,
  APP_RELEASE_HIGHLIGHTS,
  APP_REPO_LABEL,
  APP_REPO_URL,
  APP_UPSTREAM_LABEL,
  APP_UPSTREAM_URL,
  APP_VERSION_LABEL,
  getMirrorDownloadLinks
} from '@shared/appMeta'
import type { McpClientSnippets, UpdateCheckResult } from '@shared/ipc'
import { clampMaxAccountsPerProxy, getSlotAssignedAccountIds } from '@shared/proxyPool'
import type {
  LocaleCode,
  ManualObserverMode,
  McpApprovalMode,
  McpRoutingPolicy,
  OrchestratorProxyMode,
  OrchestratorTestResult,
  OrchestratorToolCallMode,
  ProxyScheme,
  ThemeMode,
  TranslationConfigView,
  TranslationProvider,
  TranslationTestResult
} from '@shared/types'
import { cn } from '@/lib/cn'
import { getMuseIsleApi } from '@/lib/ipcClient'
import { LOCALE_OPTIONS, translate, type MessageKey } from '@/lib/i18n'
import { translateSettingsRoot } from '@/lib/settingsPhrases'
import { type SettingsTab, useAppStore } from '@/store/useAppStore'
import { UpdateModal } from './UpdateModal'

interface HeaderPair {
  key: string
  value: string
}

function recordToPairs(headers: Record<string, string>): HeaderPair[] {
  const entries = Object.entries(headers)
  return entries.length > 0 ? entries.map(([key, value]) => ({ key, value })) : []
}

function pairsToRecord(pairs: HeaderPair[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const pair of pairs) {
    const k = pair.key.trim()
    if (k) result[k] = pair.value
  }
  return result
}

export function SettingsView() {
  const settingsTab = useAppStore((s) => s.settingsTab)
  const openSettings = useAppStore((s) => s.openSettings)
  const settings = useAppStore((s) => s.settings)
  const accounts = useAppStore((s) => s.accounts)
  const proxies = useAppStore((s) => s.proxies)
  const mcpStatus = useAppStore((s) => s.mcpStatus)
  const updateOrchestratorConfig = useAppStore((s) => s.updateOrchestratorConfig)
  const updateAppSettings = useAppStore((s) => s.updateAppSettings)
  const setTheme = useAppStore((s) => s.setTheme)
  const importProxies = useAppStore((s) => s.importProxies)
  const removeProxy = useAppStore((s) => s.removeProxy)
  const quarantineProxy = useAppStore((s) => s.quarantineProxy)
  const unquarantineProxy = useAppStore((s) => s.unquarantineProxy)
  const autoAssignProxies = useAppStore((s) => s.autoAssignProxies)
  const probeProxy = useAppStore((s) => s.probeProxy)
  const probeAllProxies = useAppStore((s) => s.probeAllProxies)
  const toggleMcpServer = useAppStore((s) => s.toggleMcpServer)
  const refreshMcpStatus = useAppStore((s) => s.refreshMcpStatus)
  const pushToast = useAppStore((s) => s.pushToast)
  const tr = (key: MessageKey): string => translate(settings.locale, key)

  const saveTranslationDraft = async (): Promise<boolean> => {
    const api = getMuseIsleApi()
    if (!api) return false
    setTranslationSaving(true)
    try {
      const cfg = await api.translation.updateConfig({
        provider: translationProvider,
        customApiUrl: translationCustomUrl,
        ...(translationApiKeyInput.trim() ? { customApiKey: translationApiKeyInput.trim() } : {})
      })
      setTranslationConfig(cfg)
      setTranslationProvider(cfg.provider)
      setTranslationCustomUrl(cfg.customApiUrl)
      setTranslationApiKeyInput('')
      return true
    } catch (err) {
      pushToast({
        tone: 'error',
        title: tr('translationSaveFailed'),
        detail: err instanceof Error ? err.message : String(err)
      })
      return false
    } finally {
      setTranslationSaving(false)
    }
  }

  const handleSaveTranslation = async () => {
    if (await saveTranslationDraft()) {
      pushToast({ tone: 'success', title: tr('translationSaved') })
    }
  }

  const handleTestTranslation = async () => {
    if (!(await saveTranslationDraft())) return
    const api = getMuseIsleApi()
    if (!api) return
    setTranslationTesting(true)
    setTranslationTestResult(null)
    try {
      const result = await api.translation.test()
      setTranslationTestResult(result)
      pushToast({
        tone: result.ok ? 'success' : 'error',
        title: result.ok ? tr('translationTestOk') : tr('translationTestFail'),
        detail: result.sample || result.message
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setTranslationTestResult({ ok: false, message })
    } finally {
      setTranslationTesting(false)
    }
  }

  const handleClearTranslationKey = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setTranslationSaving(true)
    try {
      const cfg = await api.translation.updateConfig({ clearCustomApiKey: true })
      setTranslationConfig(cfg)
      setTranslationApiKeyInput('')
      pushToast({ tone: 'success', title: tr('translationKeyCleared') })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: tr('translationSaveFailed'),
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setTranslationSaving(false)
    }
  }

  // --- Tab 1: Orchestrator ---
  const [baseUrl, setBaseUrl] = useState(settings.orchestrator.baseUrl)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [translationConfig, setTranslationConfig] = useState<TranslationConfigView | null>(null)
  const [translationProvider, setTranslationProvider] = useState<TranslationProvider>('google')
  const [translationCustomUrl, setTranslationCustomUrl] = useState('')
  const [translationApiKeyInput, setTranslationApiKeyInput] = useState('')
  const [translationSaving, setTranslationSaving] = useState(false)
  const [translationTesting, setTranslationTesting] = useState(false)
  const [translationTestResult, setTranslationTestResult] = useState<TranslationTestResult | null>(
    null
  )
  useEffect(() => {
    let active = true
    const api = getMuseIsleApi()
    if (!api) return
    void api.translation
      .getConfig()
      .then((cfg) => {
        if (!active) return
        setTranslationConfig(cfg)
        setTranslationProvider(cfg.provider)
        setTranslationCustomUrl(cfg.customApiUrl)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])
  const [model, setModel] = useState(settings.orchestrator.model)
  const [availableModels, setAvailableModels] = useState<string[]>([])
  const [fetchingModels, setFetchingModels] = useState(false)
  const [temperature, setTemperature] = useState(settings.orchestrator.temperature)
  const [maxTokens, setMaxTokens] = useState(settings.orchestrator.maxTokens)
  const [toolCallMode, setToolCallMode] = useState<OrchestratorToolCallMode>(
    settings.orchestrator.toolCallMode
  )
  const [customUserAgent, setCustomUserAgent] = useState(settings.orchestrator.customUserAgent)
  const [headerPairs, setHeaderPairs] = useState<HeaderPair[]>(() =>
    recordToPairs(settings.orchestrator.customHeaders)
  )
  const [orchProxyMode, setOrchProxyMode] = useState<OrchestratorProxyMode>(
    settings.orchestrator.proxyMode
  )
  const [orchCustomProxy, setOrchCustomProxy] = useState(
    settings.orchestrator.customProxyUrl ?? ''
  )
  const [savingOrch, setSavingOrch] = useState(false)
  const [testingOrch, setTestingOrch] = useState(false)
  const [testResult, setTestResult] = useState<OrchestratorTestResult | null>(null)

  // --- Tab 2: Proxies & Isolation ---
  const [proxyImportText, setProxyImportText] = useState('')
  const [defaultScheme, setDefaultScheme] = useState<ProxyScheme>('socks5h')
  const [importingProxies, setImportingProxies] = useState(false)
  const [probingAll, setProbingAll] = useState(false)
  const [probingSlotId, setProbingSlotId] = useState<string | null>(null)
  const [warmPoolSize, setWarmPoolSize] = useState(settings.isolation.warmPoolSize)
  const [staggerMinMs, setStaggerMinMs] = useState(settings.isolation.staggerMinMs)
  const [staggerMaxMs, setStaggerMaxMs] = useState(settings.isolation.staggerMaxMs)
  const [windowAwayIdleMinutes, setWindowAwayIdleMinutes] = useState(
    settings.isolation.windowAwayIdleMinutes
  )
  const [enforceExitIpCheck, setEnforceExitIpCheck] = useState(
    settings.isolation.enforceExitIpCheck
  )
  const [preLaunchProxyCheck, setPreLaunchProxyCheck] = useState(
    settings.isolation.preLaunchProxyCheck
  )
  const [maxAccountsPerProxy, setMaxAccountsPerProxy] = useState(
    clampMaxAccountsPerProxy(settings.isolation.maxAccountsPerProxy)
  )
  const [relayProxyEnabled, setRelayProxyEnabled] = useState(
    Boolean(settings.isolation.relayProxyEnabled)
  )
  const [relayProxyUrl, setRelayProxyUrl] = useState(settings.isolation.relayProxyUrl ?? '')
  const [detectingSystemProxy, setDetectingSystemProxy] = useState(false)
  const [systemProxyHint, setSystemProxyHint] = useState<string | null>(null)
  const [savingRelay, setSavingRelay] = useState(false)

  // --- Tab 3: Local MCP ---
  const [mcpPort, setMcpPort] = useState(settings.mcp.port)
  const [routingPolicy, setRoutingPolicy] = useState<McpRoutingPolicy>(settings.mcp.routingPolicy)
  const [approvalMode, setApprovalMode] = useState<McpApprovalMode>(settings.mcp.approvalMode)
  const [cooldownSec, setCooldownSec] = useState(settings.mcp.cooldownSec)
  const [maxTasksPerHour, setMaxTasksPerHour] = useState(settings.mcp.maxTasksPerHour)
  const [snippets, setSnippets] = useState<McpClientSnippets | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [mcpBusy, setMcpBusy] = useState(false)
  const [updateModalOpen, setUpdateModalOpen] = useState(false)
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false)
  const [aboutCheck, setAboutCheck] = useState<UpdateCheckResult | null>(null)
  const [aboutChecking, setAboutChecking] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const settingsContentRef = useRef<HTMLDivElement>(null)
  const scrollDragRef = useRef<{
    startY: number
    startScrollTop: number
    maxScroll: number
    maxTop: number
  } | null>(null)
  const [overlayScroll, setOverlayScroll] = useState({
    visible: false,
    top: 0,
    height: 0
  })

  // --- Tab 4: Memory & Appearance ---
  const [manualObserverMode, setManualObserverMode] = useState<ManualObserverMode>(
    settings.memory.manualObserverMode
  )
  const [autoDailySummary, setAutoDailySummary] = useState(settings.memory.autoDailySummary)

  useEffect(() => {
    setBaseUrl(settings.orchestrator.baseUrl)
    setModel(settings.orchestrator.model)
    setTemperature(settings.orchestrator.temperature)
    setMaxTokens(settings.orchestrator.maxTokens)
    setToolCallMode(settings.orchestrator.toolCallMode)
    setCustomUserAgent(settings.orchestrator.customUserAgent)
    setHeaderPairs(recordToPairs(settings.orchestrator.customHeaders))
    setOrchProxyMode(settings.orchestrator.proxyMode)
    setOrchCustomProxy(settings.orchestrator.customProxyUrl ?? '')
    setWarmPoolSize(settings.isolation.warmPoolSize)
    setStaggerMinMs(settings.isolation.staggerMinMs)
    setStaggerMaxMs(settings.isolation.staggerMaxMs)
    setWindowAwayIdleMinutes(settings.isolation.windowAwayIdleMinutes)
    setEnforceExitIpCheck(settings.isolation.enforceExitIpCheck)
    setPreLaunchProxyCheck(settings.isolation.preLaunchProxyCheck)
    setMaxAccountsPerProxy(clampMaxAccountsPerProxy(settings.isolation.maxAccountsPerProxy))
    setRelayProxyEnabled(Boolean(settings.isolation.relayProxyEnabled))
    setRelayProxyUrl(settings.isolation.relayProxyUrl ?? '')
    setMcpPort(settings.mcp.port)
    setRoutingPolicy(settings.mcp.routingPolicy)
    setApprovalMode(settings.mcp.approvalMode)
    setCooldownSec(settings.mcp.cooldownSec)
    setMaxTasksPerHour(settings.mcp.maxTasksPerHour)
    setManualObserverMode(settings.memory.manualObserverMode)
    setAutoDailySummary(settings.memory.autoDailySummary)
  }, [settings])

  useEffect(() => {
    if (settingsTab !== 'mcp') return
    const api = getMuseIsleApi()
    if (!api) return
    void api.mcp
      .getClientSnippets()
      .then((res) => setSnippets(res))
      .catch(() => undefined)
  }, [settingsTab, mcpStatus.port, mcpStatus.tokenPreview, mcpStatus.running])

  const accountNameById = new Map(accounts.map((a) => [a.id, a.name]))

  const buildOrchDraft = () => ({
    baseUrl: baseUrl.trim(),
    model: model.trim(),
    temperature: Number(temperature),
    maxTokens: Number(maxTokens),
    toolCallMode,
    customUserAgent: customUserAgent.trim(),
    customHeaders: pairsToRecord(headerPairs),
    proxyMode: orchProxyMode,
    customProxyUrl: orchProxyMode === 'custom' ? orchCustomProxy.trim() || undefined : undefined,
    apiKey: apiKeyInput.trim() || undefined
  })

  const handleSaveOrch = async () => {
    setSavingOrch(true)
    try {
      await updateOrchestratorConfig(buildOrchDraft())
      setApiKeyInput('')
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存协调者配置失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSavingOrch(false)
    }
  }

  const handleTestOrch = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setTestingOrch(true)
    setTestResult(null)
    try {
      const result = await api.orchestrator.testConnection(buildOrchDraft())
      setTestResult(result)
    } catch (err) {
      setTestResult({
        ok: false,
        endpoint: baseUrl,
        sentUserAgent: customUserAgent,
        latencyMs: 0,
        error: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setTestingOrch(false)
    }
  }

  const handleFetchModels = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setFetchingModels(true)
    try {
      const list = await api.orchestrator.listModels(buildOrchDraft())
      setAvailableModels(list)
      pushToast({
        tone: 'success',
        title: `已拉取 ${list.length} 个可用模型`
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '拉取模型列表失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setFetchingModels(false)
    }
  }

  const handleImportProxies = async () => {
    if (!proxyImportText.trim()) return
    setImportingProxies(true)
    try {
      await importProxies(proxyImportText, defaultScheme)
      setProxyImportText('')
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '导入代理失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setImportingProxies(false)
    }
  }

  const buildIsolationDraft = () => {
    const safeMin = Math.max(500, Math.min(staggerMinMs, staggerMaxMs))
    const safeMax = Math.max(safeMin, staggerMaxMs)
    const safeAwayIdleMinutes = Number.isFinite(windowAwayIdleMinutes)
      ? Math.max(0, Math.min(1440, Math.round(windowAwayIdleMinutes)))
      : 10
    return {
      warmPoolSize: Math.max(1, Math.min(8, Math.round(warmPoolSize))),
      staggerMinMs: safeMin,
      staggerMaxMs: safeMax,
      windowAwayIdleMinutes: safeAwayIdleMinutes,
      enforceExitIpCheck,
      preLaunchProxyCheck,
      maxAccountsPerProxy: clampMaxAccountsPerProxy(maxAccountsPerProxy),
      relayProxyEnabled,
      relayProxyUrl: relayProxyUrl.trim()
    }
  }

  const validateRelayDraft = (): boolean => {
    if (!relayProxyEnabled) return true
    const trimmed = relayProxyUrl.trim()
    if (!trimmed) {
      pushToast({
        tone: 'error',
        title: '请填写前置中转代理地址',
        detail: '已启用前置中转代理，可点击「自动检测系统代理」或手动输入如 http://127.0.0.1:7890'
      })
      return false
    }
    if (!/^(https?|socks5h?):\/\/[^/\s]+:\d+/i.test(trimmed)) {
      pushToast({
        tone: 'error',
        title: '前置中转代理格式无效',
        detail: '请使用 http://host:port、https://host:port、socks5://host:port 或 socks5h://host:port 格式'
      })
      return false
    }
    return true
  }

  const handleDetectSystemProxy = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setDetectingSystemProxy(true)
    setSystemProxyHint(null)
    try {
      const res = await api.proxies.detectSystem()
      if (res.detected && res.proxyUrl) {
        setRelayProxyUrl(res.proxyUrl)
        setRelayProxyEnabled(true)
        const sourceLabel =
          res.source === 'electron'
            ? '系统代理'
            : res.source === 'env'
              ? '环境变量'
              : '系统配置'
        setSystemProxyHint(`已从${sourceLabel}检测到：${res.proxyUrl}（请点击下方「保存策略」生效）`)
        pushToast({
          tone: 'success',
          title: `已检测到本地代理 ${res.proxyUrl}`,
          detail: '已自动填入并勾选启用，点击保存后立即生效'
        })
      } else {
        setSystemProxyHint(
          res.message ||
            '未检测到系统代理。若使用 Clash / v2rayN 等工具，请先开启系统代理或手动填写本地混合端口（如 http://127.0.0.1:7890）。'
        )
        pushToast({
          tone: 'warning',
          title: '未检测到系统代理',
          detail: '可手动填写本地代理端口，如 http://127.0.0.1:7890'
        })
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '系统代理检测失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setDetectingSystemProxy(false)
    }
  }

  const handleSaveRelayAndCapacity = async () => {
    if (!validateRelayDraft()) return
    setSavingRelay(true)
    try {
      const draft = buildIsolationDraft()
      await updateAppSettings({ isolation: draft })
      setSystemProxyHint(null)
      pushToast({
        tone: 'success',
        title: '前置中转与代理复用策略已保存',
        detail: draft.relayProxyEnabled
          ? `中转已启用 (${draft.relayProxyUrl}) · 单代理上限 ${draft.maxAccountsPerProxy} 账号`
          : `中转已关闭 · 单代理上限 ${draft.maxAccountsPerProxy} 账号`
      })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存代理策略失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setSavingRelay(false)
    }
  }

  const handleSaveIsolation = async () => {
    if (!validateRelayDraft()) return
    await updateAppSettings({
      isolation: buildIsolationDraft()
    })
    setSystemProxyHint(null)
    pushToast({ tone: 'success', title: '防连坐与保活池设置已保存' })
  }

  const handleSaveMcpSettings = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setMcpBusy(true)
    try {
      const updated = await api.mcp.updateSettings({
        port: Number(mcpPort),
        routingPolicy,
        approvalMode,
        cooldownSec: Number(cooldownSec),
        maxTasksPerHour: Number(maxTasksPerHour)
      })
      await updateAppSettings({ mcp: updated })
      await refreshMcpStatus()
      const freshSnippets = await api.mcp.getClientSnippets().catch(() => null)
      if (freshSnippets) setSnippets(freshSnippets)
      pushToast({ tone: 'success', title: '本地 MCP 策略已更新' })
    } catch (err) {
      pushToast({
        tone: 'error',
        title: '保存 MCP 配置失败',
        detail: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setMcpBusy(false)
    }
  }

  const handleRotateToken = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setMcpBusy(true)
    try {
      await api.mcp.rotateToken()
      await refreshMcpStatus()
      const freshSnippets = await api.mcp.getClientSnippets().catch(() => null)
      if (freshSnippets) setSnippets(freshSnippets)
      pushToast({ tone: 'success', title: 'Bearer Token 已轮换，请同步更新外部客户端配置' })
    } finally {
      setMcpBusy(false)
    }
  }

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      setTimeout(() => setCopiedKey(null), 1800)
    } catch {
      pushToast({ tone: 'error', title: '复制失败，请手动选中复制' })
    }
  }

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof Compass }> = [
    { id: 'orchestrator', label: tr('tabOrchestrator'), icon: Compass },
    { id: 'proxies', label: tr('tabProxies'), icon: Network },
    { id: 'mcp', label: tr('tabMcp'), icon: Server },
    { id: 'memory', label: tr('tabMemory'), icon: Palette },
    { id: 'about', label: tr('tabAbout'), icon: Info }
  ]

  const aboutEnvironment = getMuseIsleApi()?.versions

  const openAboutLink = async (url: string, title: string) => {
    const api = getMuseIsleApi()
    if (!api) return
    try {
      const opened = await api.app.openExternal(url)
      if (!opened) {
        pushToast({ tone: 'error', title, detail: `无法打开链接，请手动复制：${url}` })
      }
    } catch {
      pushToast({ tone: 'error', title, detail: `无法打开链接，请手动复制：${url}` })
    }
  }

  // 关于页：进入时自动检查最新 Release，直链与国内镜像链接都来自这次检查结果（动态获取，不写死）。
  const runAboutCheck = async () => {
    const api = getMuseIsleApi()
    if (!api) return
    setAboutChecking(true)
    try {
      const result = await api.app.updateCheck()
      setAboutCheck(result)
    } catch (err) {
      setAboutCheck({
        status: 'error',
        currentVersion: APP_BUILD_VERSION,
        message: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setAboutChecking(false)
    }
  }

  useEffect(() => {
    if (settingsTab === 'about') {
      setReleaseNotesOpen(false)
      void runAboutCheck()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settingsTab])

  // Localize the rich content of the Orchestrator / Proxies / MCP settings tabs.
  useEffect(() => {
    const root = settingsContentRef.current
    if (!root) return
    if (settingsTab !== 'orchestrator' && settingsTab !== 'proxies' && settingsTab !== 'mcp') {
      return
    }
    const apply = (): void => translateSettingsRoot(root, settings.locale)
    apply()
    const observer = new MutationObserver(() => apply())
    observer.observe(root, { subtree: true, childList: true, characterData: true })
    return () => observer.disconnect()
  }, [settingsTab, settings.locale])

  // About/settings panel: overlay scrollbar that sits over the right padding instead of
  // reserving a native scrollbar gutter and shrinking the main content width.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const update = () => {
      const viewportHeight = el.clientHeight
      const trackHeight = Math.max(0, viewportHeight - 12)
      const maxScroll = el.scrollHeight - viewportHeight
      if (maxScroll <= 1 || trackHeight <= 0) {
        setOverlayScroll((prev) => (prev.visible ? { ...prev, visible: false } : prev))
        return
      }
      const thumbHeight = Math.max(
        28,
        Math.round((viewportHeight / Math.max(el.scrollHeight, 1)) * trackHeight)
      )
      const maxTop = Math.max(0, trackHeight - thumbHeight)
      const top = Math.round((el.scrollTop / maxScroll) * maxTop)
      setOverlayScroll((prev) =>
        prev.visible && prev.top === top && prev.height === thumbHeight
          ? prev
          : { visible: true, top, height: thumbHeight }
      )
    }
    const frame = requestAnimationFrame(update)
    const observer = new ResizeObserver(update)
    observer.observe(el)
    const content = el.firstElementChild
    if (content) observer.observe(content)
    el.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      el.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [settingsTab])

  const handleScrollbarPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current
    if (!el) return
    const trackHeight = Math.max(0, el.clientHeight - 12)
    const maxTop = Math.max(0, trackHeight - overlayScroll.height)
    const maxScroll = el.scrollHeight - el.clientHeight
    if (maxTop <= 0 || maxScroll <= 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    scrollDragRef.current = {
      startY: event.clientY,
      startScrollTop: el.scrollTop,
      maxScroll,
      maxTop
    }
  }

  const handleScrollbarPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current
    const drag = scrollDragRef.current
    if (!el || !drag) return
    el.scrollTop =
      drag.startScrollTop + ((event.clientY - drag.startY) * drag.maxScroll) / drag.maxTop
  }

  const handleScrollbarPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!scrollDragRef.current) return
    scrollDragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const aboutDownloadUrl =
    aboutCheck &&
    aboutCheck.status === 'update_available' &&
    aboutCheck.downloadUrl
      ? aboutCheck.downloadUrl
      : null
  const aboutMirrorLinks = aboutDownloadUrl ? getMirrorDownloadLinks(aboutDownloadUrl) : []
  const formatAboutSize = (bytes?: number) => {
    if (!bytes || bytes <= 0) return '大小未知'
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  }

  return (
    <div className="flex h-full min-w-0 flex-1 bg-main">
      {/* Left Settings Navigation */}
      <div className="flex w-[216px] shrink-0 flex-col border-r border-line bg-canvas p-3">
        <h1 className="px-2.5 pb-3 text-[14.5px] font-semibold text-ink">{tr('settingsTitle')}</h1>
        <nav className="space-y-1">
          {tabs.map((tab) => {
            const Icon = tab.icon
            const active = settingsTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => openSettings(tab.id)}
                className={cn(
                  'press flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium transition-colors',
                  active
                    ? 'bg-active text-accent-700 shadow-soft'
                    : 'text-ink-secondary hover:bg-hover hover:text-ink'
                )}
              >
                <Icon className={cn('size-4', active ? 'text-accent-500' : 'text-ink-muted')} />
                <span>{tab.label}</span>
              </button>
            )
          })}
        </nav>
      </div>

      {/* Right Settings Panel */}
      <div className="relative min-w-0 flex-1">
        <div ref={scrollRef} className="scrollbar-hidden h-full overflow-y-auto px-7 py-6">
          <div ref={settingsContentRef} className="mx-auto max-w-3xl space-y-6">
          {/* TAB 1: ORCHESTRATOR */}
          {settingsTab === 'orchestrator' && (
            <>
              <div>
                <h2 className="text-[16px] font-semibold text-ink">{tr('orchestratorTitle')}</h2>
                <p className="mt-1 text-[12.5px] text-ink-muted">{tr('orchestratorSubtitle')}</p>
              </div>

              <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      Base URL（自动拼接 `/chat/completions`）
                    </label>
                    <input
                      value={baseUrl}
                      onChange={(e) => setBaseUrl(e.target.value)}
                      placeholder="https://api.openai.com/v1"
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <div className="mb-1 flex items-center justify-between">
                      <label className="text-[12.5px] font-medium text-ink">API Key</label>
                      <span className="text-[11px] text-ink-muted">
                        {settings.orchestrator.hasApiKey
                          ? '已安全加密存储（留空保持不变）'
                          : '尚未配置密钥'}
                      </span>
                    </div>
                    <input
                      type="password"
                      value={apiKeyInput}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                      placeholder={
                        settings.orchestrator.hasApiKey
                          ? '••••••••••••••••（输入新密钥可覆盖）'
                          : 'sk-...'
                      }
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <div className="mb-1 flex items-center justify-between">
                      <label className="text-[12.5px] font-medium text-ink">Model ID</label>
                      <button
                        type="button"
                        disabled={fetchingModels}
                        onClick={() => void handleFetchModels()}
                        className="text-[11.5px] font-medium text-accent-500 hover:underline disabled:opacity-50"
                      >
                        {fetchingModels ? '拉取中…' : '拉取 /models 列表'}
                      </button>
                    </div>
                    <input
                      list="orchestrator-models-list"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder="例如：gpt-4.1 / deepseek-chat"
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
                    />
                    {availableModels.length > 0 && (
                      <datalist id="orchestrator-models-list">
                        {availableModels.map((m) => (
                          <option key={m} value={m} />
                        ))}
                      </datalist>
                    )}
                  </div>

                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      Temperature ({temperature})
                    </label>
                    <input
                      type="number"
                      step={0.1}
                      min={0}
                      max={2}
                      value={temperature}
                      onChange={(e) => setTemperature(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      Max Tokens
                    </label>
                    <input
                      type="number"
                      step={256}
                      min={256}
                      max={65536}
                      value={maxTokens}
                      onChange={(e) => setMaxTokens(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
                      Tool Calling 模式
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setToolCallMode('native_tools')}
                        className={cn(
                          'press rounded-xl border p-2.5 text-left',
                          toolCallMode === 'native_tools'
                            ? 'border-accent-500 bg-accent-50/70'
                            : 'border-line bg-main'
                        )}
                      >
                        <div className="text-[12.5px] font-semibold text-ink">
                          原生 OpenAI tools（推荐）
                        </div>
                        <div className="text-[11px] text-ink-muted">
                          标准 Function Calling，调度准确率最高
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => setToolCallMode('json_fallback')}
                        className={cn(
                          'press rounded-xl border p-2.5 text-left',
                          toolCallMode === 'json_fallback'
                            ? 'border-accent-500 bg-accent-50/70'
                            : 'border-line bg-main'
                        )}
                      >
                        <div className="text-[12.5px] font-semibold text-ink">
                          JSON 协议降级兼容
                        </div>
                        <div className="text-[11px] text-ink-muted">
                          适配不支持原生 tools 参数的中转网关
                        </div>
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Advanced: Custom UA, Headers, Independent Egress */}
              <div className="space-y-4 rounded-2xl border border-accent-500/25 bg-surface p-5 shadow-card">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-[14px] font-semibold text-ink">
                      高级设置 · 自定义 User-Agent 与独立出口
                    </h3>
                    <p className="mt-0.5 text-[11.5px] text-ink-muted">
                      精确覆盖 HTTP User-Agent 与请求头，防止默认 Node/Undici UA 被上游或中转网关拦截。
                    </p>
                  </div>
                </div>

                <div>
                  <label className="mb-1 block text-[12.5px] font-medium text-ink">
                    自定义 User-Agent
                  </label>
                  <input
                    value={customUserAgent}
                    onChange={(e) => setCustomUserAgent(e.target.value)}
                    placeholder="例如：Mozilla/5.0 ... 或自定义网关白名单 UA"
                    className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink focus:border-accent-500"
                  />
                </div>

                {/* Custom Headers KV editor */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between">
                    <label className="text-[12.5px] font-medium text-ink">
                      自定义附加 HTTP Headers (KV)
                    </label>
                    <button
                      type="button"
                      onClick={() => setHeaderPairs((prev) => [...prev, { key: '', value: '' }])}
                      className="press inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium text-accent-500 hover:bg-accent-50"
                    >
                      <Plus className="size-3" />
                      添加 Header
                    </button>
                  </div>
                  {headerPairs.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-line px-3 py-2.5 text-[11.5px] text-ink-faint">
                      暂无附加 Headers（可选，如 HTTP-Referer / X-Title / 自定义路由头）
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {headerPairs.map((pair, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <input
                            value={pair.key}
                            onChange={(e) =>
                              setHeaderPairs((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, key: e.target.value } : item
                                )
                              )
                            }
                            placeholder="Header Name"
                            className="w-44 rounded-lg border border-line-strong bg-main px-2.5 py-1.5 font-mono text-[12px] text-ink"
                          />
                          <input
                            value={pair.value}
                            onChange={(e) =>
                              setHeaderPairs((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, value: e.target.value } : item
                                )
                              )
                            }
                            placeholder="Header Value"
                            className="min-w-0 flex-1 rounded-lg border border-line-strong bg-main px-2.5 py-1.5 font-mono text-[12px] text-ink"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setHeaderPairs((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="press-icon rounded-lg p-1.5 text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
                          >
                            <Trash2 className="size-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Independent Egress (forbids Muse proxies) */}
                <div>
                  <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
                    独立网络出口（物理禁止复用任何 Muse 账号代理）
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        { id: 'system', label: '跟随系统网络' },
                        { id: 'direct', label: '本机直连' },
                        { id: 'custom', label: '独立自定义代理' }
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setOrchProxyMode(opt.id)}
                        className={cn(
                          'press rounded-xl border px-3 py-2 text-[12px] font-medium',
                          orchProxyMode === opt.id
                            ? 'border-accent-500 bg-accent-50/70 text-ink'
                            : 'border-line bg-main text-ink-secondary hover:text-ink'
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  {orchProxyMode === 'custom' && (
                    <input
                      value={orchCustomProxy}
                      onChange={(e) => setOrchCustomProxy(e.target.value)}
                      placeholder="http://127.0.0.1:7890 或 socks5h://..."
                      className="mt-2 w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink"
                    />
                  )}
                </div>

                {/* Actions + Test Connection Output */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    disabled={testingOrch}
                    onClick={() => void handleTestOrch()}
                    className="press inline-flex items-center gap-1.5 rounded-xl border border-line-strong bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                  >
                    <Zap className="size-3.5 text-accent-500" />
                    {testingOrch ? '正在探测连接…' : '测试连接（回显实发 UA）'}
                  </button>

                  <button
                    type="button"
                    disabled={savingOrch}
                    onClick={() => void handleSaveOrch()}
                    className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-2 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-50"
                  >
                    <Save className="size-3.5" />
                    {savingOrch ? '保存中…' : '保存协调者配置'}
                  </button>
                </div>

                {testResult && (
                  <div
                    className={cn(
                      'rounded-xl border p-3 font-mono text-[11.5px]',
                      testResult.ok
                        ? 'border-status-online/30 bg-status-online/10 text-status-online-ink'
                        : 'border-status-error/30 bg-status-error/10 text-status-error-ink'
                    )}
                  >
                    <div className="font-sans text-[12.5px] font-semibold">
                      {testResult.ok ? '连接成功' : '连接失败'} · HTTP {testResult.statusCode ?? '--'} ·{' '}
                      {testResult.latencyMs}ms
                    </div>
                    <div className="mt-1">Endpoint: {testResult.endpoint}</div>
                    <div>Sent User-Agent: {testResult.sentUserAgent || '(empty)'}</div>
                    {testResult.modelReply && (
                      <div className="mt-1 text-ink">Model Reply: {testResult.modelReply}</div>
                    )}
                    {testResult.error && <div className="mt-1">Error: {testResult.error}</div>}
                  </div>
                )}
              </div>
            </>
          )}

          {/* TAB 2: PROXIES & ISOLATION */}
          {settingsTab === 'proxies' && (() => {
            const savedMaxPerProxy = clampMaxAccountsPerProxy(settings.isolation.maxAccountsPerProxy)
            const freeSlotCount = proxies.filter(
              (p) => p.status !== 'quarantined' && p.status !== 'error' && getSlotAssignedAccountIds(p).length === 0
            ).length
            const sharedSlotCount = proxies.filter((p) => {
              const count = getSlotAssignedAccountIds(p).length
              return p.status !== 'quarantined' && p.status !== 'error' && count > 0 && count < savedMaxPerProxy
            }).length
            const fullSlotCount = proxies.filter((p) => {
              const count = getSlotAssignedAccountIds(p).length
              return p.status !== 'quarantined' && p.status !== 'error' && count >= savedMaxPerProxy
            }).length
            const quarantinedSlotCount = proxies.filter((p) => p.status === 'quarantined').length

            return (
            <>
              <div>
                <h2 className="text-[16px] font-semibold text-ink">{tr('proxiesTitle')}</h2>
                <p className="mt-1 text-[12.5px] text-ink-muted">{tr('proxiesSubtitle')}</p>
              </div>

              {/* Mainland Relay Proxy & Per-Proxy Capacity */}
              <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <div>
                  <h3 className="text-[13.5px] font-semibold text-ink">
                    代理复用上限与大陆前置中转链路
                  </h3>
                  <p className="mt-0.5 text-[11.5px] text-ink-muted">
                    所有账号始终保持独立的会话分区与浏览器指纹；如需在大陆网络环境下连接海外静态代理，可启用本地前置中转（如 Clash / v2rayN）。
                  </p>
                </div>

                {/* Max Accounts Per Proxy (1-3) */}
                <div>
                  <label className="mb-1.5 block text-[12.5px] font-medium text-ink">
                    单个静态代理最大绑定账号数
                  </label>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {(
                      [
                        {
                          value: 1,
                          title: '1 个 · 严格 1:1 独占',
                          desc: '最高隔离级别，每条静态代理仅绑定 1 个账号'
                        },
                        {
                          value: 2,
                          title: '2 个 · 轻度共享',
                          desc: '每条代理最多 2 个账号，平衡成本与风险'
                        },
                        {
                          value: 3,
                          title: '3 个 · 最多 3 号共享（默认）',
                          desc: '代理数量有限时推荐；自动分配优先分散到空闲代理'
                        }
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => setMaxAccountsPerProxy(opt.value)}
                        className={cn(
                          'press rounded-xl border p-2.5 text-left transition-colors',
                          maxAccountsPerProxy === opt.value
                            ? 'border-accent-500 bg-accent-50/70'
                            : 'border-line bg-main hover:border-line-strong'
                        )}
                      >
                        <div className="text-[12px] font-semibold text-ink">{opt.title}</div>
                        <div className="mt-0.5 text-[11px] leading-4 text-ink-muted">{opt.desc}</div>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Mainland Upstream Relay Proxy */}
                <div className="space-y-2.5 rounded-xl border border-line bg-main p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex cursor-pointer items-center gap-2 text-[12.5px] font-medium text-ink">
                      <input
                        type="checkbox"
                        checked={relayProxyEnabled}
                        onChange={(e) => setRelayProxyEnabled(e.target.checked)}
                        className="accent-accent-600"
                      />
                      启用大陆前置中转代理（链式连接海外静态代理）
                    </label>
                    <button
                      type="button"
                      disabled={detectingSystemProxy}
                      onClick={() => void handleDetectSystemProxy()}
                      className="press inline-flex items-center gap-1.5 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                    >
                      <Zap className="size-3 text-accent-500" />
                      {detectingSystemProxy ? '检测中…' : '自动检测系统代理'}
                    </button>
                  </div>

                  <input
                    value={relayProxyUrl}
                    onChange={(e) => setRelayProxyUrl(e.target.value)}
                    disabled={!relayProxyEnabled}
                    placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:7891"
                    className="w-full rounded-xl border border-line-strong bg-surface px-3 py-2 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500 disabled:opacity-55"
                  />

                  <p className="text-[11px] leading-4 text-ink-muted">
                    流量路径：Muse 隔离容器 → 本机回环桥接 → 前置中转代理 → 账号专属海外静态代理 → muse.ai。
                    启用后若地址不可用，将严格触发 Fail-Closed 断网保护，绝不静默直连。
                  </p>

                  {systemProxyHint && (
                    <div className="rounded-lg border border-accent-500/25 bg-accent-50/60 px-2.5 py-1.5 text-[11.5px] text-ink-secondary">
                      {systemProxyHint}
                    </div>
                  )}
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={savingRelay}
                    onClick={() => void handleSaveRelayAndCapacity()}
                    className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-50"
                  >
                    <Save className="size-3.5" />
                    {savingRelay ? '保存中…' : '保存中转与复用策略'}
                  </button>
                </div>
              </div>

              {/* Batch Import */}
              <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <div className="flex items-center justify-between">
                  <h3 className="text-[13.5px] font-semibold text-ink">批量导入静态代理</h3>
                  <select
                    value={defaultScheme}
                    onChange={(e) => setDefaultScheme(e.target.value as ProxyScheme)}
                    className="rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[12px] text-ink"
                  >
                    <option value="socks5h">默认协议: socks5h (远端 DNS 推荐)</option>
                    <option value="socks5">默认协议: socks5</option>
                    <option value="http">默认协议: http</option>
                    <option value="https">默认协议: https</option>
                  </select>
                </div>

                <textarea
                  rows={4}
                  value={proxyImportText}
                  onChange={(e) => setProxyImportText(e.target.value)}
                  placeholder={`每行一条，支持：\nsocks5h://user:pass@1.2.3.4:1080\nhttp://user:pass@5.6.7.8:8080\n1.2.3.4:1080:user:pass`}
                  className="w-full resize-none rounded-xl border border-line-strong bg-main p-3 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:border-accent-500"
                />

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={probingAll || proxies.length === 0}
                      onClick={async () => {
                        setProbingAll(true)
                        try {
                          await probeAllProxies()
                        } finally {
                          setProbingAll(false)
                        }
                      }}
                      className="press inline-flex items-center gap-1.5 rounded-xl border border-line-strong bg-main px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                    >
                      <Activity className={cn('size-3.5', probingAll && 'animate-pulse')} />
                      {probingAll ? '批量探活中…' : '批量探活测速'}
                    </button>

                    <button
                      type="button"
                      disabled={proxies.length === 0}
                      onClick={() => void autoAssignProxies()}
                      title={`按当前上限（每条代理最多 ${savedMaxPerProxy} 个账号）优先分散绑定未分配账号`}
                      className="press inline-flex items-center gap-1.5 rounded-xl border border-line-strong bg-main px-3 py-1.5 text-[12px] font-medium text-ink hover:bg-hover disabled:opacity-50"
                    >
                      <ShieldCheck className="size-3.5 text-status-online-ink" />
                      自动分配未绑定账号（上限 {savedMaxPerProxy}/代理）
                    </button>
                  </div>

                  <button
                    type="button"
                    disabled={importingProxies || !proxyImportText.trim()}
                    onClick={() => void handleImportProxies()}
                    className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-45"
                  >
                    <Plus className="size-3.5" />
                    {importingProxies ? '导入中…' : '导入至代理池'}
                  </button>
                </div>
              </div>

              {/* Proxy Pool Table */}
              <div className="overflow-hidden rounded-2xl border border-line bg-surface shadow-card">
                <div className="flex items-center justify-between border-b border-line px-4 py-3">
                  <span className="text-[13px] font-semibold text-ink">
                    代理槽位列表 ({proxies.length})
                  </span>
                  <span className="text-[11.5px] text-ink-muted">
                    空闲 {freeSlotCount}
                    {savedMaxPerProxy > 1 ? ` · 可复用 ${sharedSlotCount}` : ''} · 已满{' '}
                    {fullSlotCount} · 已熔断隔离 {quarantinedSlotCount}
                  </span>
                </div>

                {proxies.length === 0 ? (
                  <div className="py-10 text-center text-[12.5px] text-ink-faint">
                    代理池为空，请先在上方批量导入静态住宅或 ISP 代理
                  </div>
                ) : (
                  <div className="divide-y divide-line">
                    {proxies.map((slot) => {
                      const assignedIds = getSlotAssignedAccountIds(slot)
                      const assignedNames = assignedIds.map(
                        (id) => accountNameById.get(id) ?? id.slice(0, 8)
                      )
                      const isFull = assignedIds.length >= savedMaxPerProxy
                      const countryCode = slot.lastCountry?.trim().toUpperCase()
                      const statusBadge =
                        slot.status === 'quarantined'
                          ? { label: '已熔断隔离', cls: 'bg-status-error/14 text-status-error-ink' }
                          : slot.status === 'error'
                            ? { label: '异常', cls: 'bg-status-attention/15 text-status-attention-ink' }
                            : assignedIds.length === 0
                              ? { label: '空闲', cls: 'bg-status-online/12 text-status-online-ink' }
                              : isFull
                                ? {
                                    label: `已满 ${assignedIds.length}/${savedMaxPerProxy}`,
                                    cls: 'bg-accent-50 text-accent-700'
                                  }
                                : {
                                    label: `共享 ${assignedIds.length}/${savedMaxPerProxy}`,
                                    cls: 'bg-status-online/12 text-status-online-ink'
                                  }

                      return (
                        <div
                          key={slot.id}
                          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[12px]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span
                                className={cn(
                                  'shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium',
                                  statusBadge.cls
                                )}
                              >
                                {statusBadge.label}
                              </span>
                              <span className="truncate font-mono text-ink">
                                {slot.scheme}://{slot.host}:{slot.port}
                              </span>
                              {slot.hasPassword && (
                                <span className="rounded bg-sunken px-1 py-0.5 text-[10px] font-medium text-ink-muted">
                                  AUTH
                                </span>
                              )}
                            </div>

                            {slot.status === 'quarantined' && slot.quarantinedReason && (
                              <div className="mt-1.5 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-status-error/25 bg-status-error/8 px-2 py-0.5 text-[11px] text-status-error-ink">
                                <ShieldAlert className="size-3 shrink-0" />
                                <span className="truncate">隔离原因：{slot.quarantinedReason}</span>
                              </div>
                            )}

                            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
                              {slot.lastExitIp && (
                                <span className="inline-flex items-center gap-1.5 font-mono">
                                  {countryCode && (
                                    <span className="rounded border border-line bg-sunken px-1.5 py-0.2 text-[10px] font-semibold tracking-wide text-ink-secondary">
                                      {countryCode}
                                    </span>
                                  )}
                                  <span>{slot.lastExitIp}</span>
                                </span>
                              )}
                              {typeof slot.lastLatencyMs === 'number' && (
                                <span className="tabular-nums">{Math.round(slot.lastLatencyMs)}ms</span>
                              )}
                              {assignedNames.length > 0 && (
                                <span className="text-ink-secondary">
                                  绑定账号 ({assignedNames.length}/{savedMaxPerProxy}):{' '}
                                  {assignedNames.join('、')}
                                </span>
                              )}
                              {slot.lastError && (
                                <span className="text-status-error-ink">{slot.lastError}</span>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={probingSlotId === slot.id}
                              onClick={async () => {
                                setProbingSlotId(slot.id)
                                try {
                                  await probeProxy(slot.id)
                                } finally {
                                  setProbingSlotId(null)
                                }
                              }}
                              title="探测出口 IP 与延迟"
                              className="press-icon rounded-lg p-1.5 text-ink-muted hover:bg-hover hover:text-ink"
                            >
                              <RefreshCw
                                className={cn(
                                  'size-3.5',
                                  probingSlotId === slot.id && 'animate-spin'
                                )}
                              />
                            </button>

                            {slot.status === 'quarantined' ? (
                              <button
                                type="button"
                                onClick={() => void unquarantineProxy(slot.id)}
                                title="解除该代理槽位的熔断隔离状态"
                                className="press inline-flex items-center gap-1 rounded-full border border-status-online/35 bg-status-online/10 px-2.5 py-1 text-[11px] font-medium text-status-online-ink transition-colors hover:bg-status-online/18"
                              >
                                <RotateCcw className="size-3" />
                                <span>解封</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => void quarantineProxy(slot.id, '手动熔断隔离')}
                                title="手动熔断隔离该代理槽位，同步解绑并断网保护所有同槽账号"
                                className="press inline-flex items-center gap-1 rounded-full border border-status-attention/35 bg-status-attention/10 px-2.5 py-1 text-[11px] font-medium text-status-attention-ink transition-colors hover:bg-status-attention/18"
                              >
                                <ShieldAlert className="size-3" />
                                <span>熔断</span>
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => void removeProxy(slot.id)}
                              title="删除代理槽位"
                              className="press-icon rounded-lg p-1.5 text-ink-muted hover:bg-status-error/10 hover:text-status-error-ink"
                            >
                              <Trash2 className="size-3.5" />
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* Warm Pool & Anti-Correlation Stagger Settings */}
              <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <h3 className="text-[13.5px] font-semibold text-ink">
                  热保活池容量与跨号防关联错峰调度
                </h3>
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-ink">
                      未置顶热保活视图池容量 (1~8)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={8}
                      value={warmPoolSize}
                      onChange={(e) => setWarmPoolSize(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-ink">
                      错峰最小延迟 (ms)
                    </label>
                    <input
                      type="number"
                      step={500}
                      min={500}
                      value={staggerMinMs}
                      onChange={(e) => setStaggerMinMs(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-ink">
                      错峰最大延迟 (ms)
                    </label>
                    <input
                      type="number"
                      step={500}
                      min={1000}
                      value={staggerMaxMs}
                      onChange={(e) => setStaggerMaxMs(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-ink">
                      离开窗口后闲置延迟 (分钟)
                    </label>
                    <input
                      type="number"
                      step={1}
                      min={0}
                      max={1440}
                      value={windowAwayIdleMinutes}
                      onChange={(e) => setWindowAwayIdleMinutes(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>
                </div>
                <p className="text-[11.5px] leading-4 text-ink-muted">
                  离开客户端窗口后，未置顶账号会继续保活所填分钟数再进入后台闲置（0 = 立即闲置）；回到窗口立即恢复，置顶常驻账号不受影响。
                </p>

                <div className="space-y-2 pt-1 text-[12.5px]">
                  <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
                    <input
                      type="checkbox"
                      checked={enforceExitIpCheck}
                      onChange={(e) => setEnforceExitIpCheck(e.target.checked)}
                      className="accent-accent-600"
                    />
                    启动前强制出口 IP 查重（拦截本机直连 IP、跨槽撞车或超出单代理复用上限）
                  </label>
                  <label className="flex cursor-pointer items-center gap-2 text-ink-secondary">
                    <input
                      type="checkbox"
                      checked={preLaunchProxyCheck}
                      onChange={(e) => setPreLaunchProxyCheck(e.target.checked)}
                      className="accent-accent-600"
                    />
                    首次激活账号视图前自动运行代理健康探测
                  </label>
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => void handleSaveIsolation()}
                    className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700"
                  >
                    <Save className="size-3.5" />
                    保存隔离与调度参数
                  </button>
                </div>
              </div>
            </>
            )
          })()}

          {/* TAB 3: LOCAL MCP SERVER */}
          {settingsTab === 'mcp' && (
            <>
              <div className="flex items-start justify-between gap-4">
                <div>
                  <h2 className="text-[16px] font-semibold text-ink">{tr('mcpTitle')}</h2>
                  <p className="mt-1 text-[12.5px] text-ink-muted">{tr('mcpSubtitle')}</p>
                </div>

                <button
                  type="button"
                  disabled={mcpBusy}
                  onClick={() => void toggleMcpServer(!mcpStatus.running)}
                  className={cn(
                    'press shrink-0 rounded-xl px-4 py-2 text-[12.5px] font-semibold text-white',
                    mcpStatus.running
                      ? 'bg-status-error hover:opacity-90'
                      : 'bg-status-online hover:opacity-90'
                  )}
                >
                  {mcpStatus.running ? '停止 MCP 服务' : '启动 MCP 服务'}
                </button>
              </div>

              <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                {/* Routing Policy 3-tier selector */}
                <div>
                  <label className="mb-1.5 block text-[12.5px] font-semibold text-ink">
                    MCP 路由策略（三档可配）
                  </label>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {(
                      [
                        {
                          id: 'both',
                          title: '双模式（推荐默认）',
                          desc: '同时暴露 delegate_task 与 send_to_muse，由调用方按需自选'
                        },
                        {
                          id: 'orchestrator_only',
                          title: '仅经协调者',
                          desc: '仅暴露 delegate_task，统一经内置协调者统筹审核'
                        },
                        {
                          id: 'direct_only',
                          title: '仅直连 Muse',
                          desc: '仅暴露 send_to_muse，零协调模型额外开销'
                        }
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setRoutingPolicy(opt.id)}
                        className={cn(
                          'press rounded-xl border p-3 text-left transition-colors',
                          routingPolicy === opt.id
                            ? 'border-accent-500 bg-accent-50/70'
                            : 'border-line bg-main hover:border-line-strong'
                        )}
                      >
                        <div className="text-[12.5px] font-semibold text-ink">{opt.title}</div>
                        <div className="mt-1 text-[11px] leading-4 text-ink-muted">{opt.desc}</div>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Approval Mode & Port & Rate Limits */}
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      桌面审批模式
                    </label>
                    <select
                      value={approvalMode}
                      onChange={(e) => setApprovalMode(e.target.value as McpApprovalMode)}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    >
                      <option value="prompt_every_write">每次写入派发均弹窗审批（安全默认）</option>
                      <option value="allow_authorized">允许持有效 Token 客户端免批执行</option>
                      <option value="read_only">仅只读模式（禁用外部派发）</option>
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      本机监听端口 (127.0.0.1)
                    </label>
                    <input
                      type="number"
                      min={1024}
                      max={65535}
                      value={mcpPort}
                      onChange={(e) => setMcpPort(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 font-mono text-[12.5px] text-ink"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      单账号最小派发冷却 (秒)
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={cooldownSec}
                      onChange={(e) => setCooldownSec(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[12.5px] font-medium text-ink">
                      单账号每小时最高派发次数
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={maxTasksPerHour}
                      onChange={(e) => setMaxTasksPerHour(Number(e.target.value))}
                      className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink"
                    />
                  </div>
                </div>

                {/* Bearer Token Management */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-main px-3.5 py-2.5">
                  <div className="flex items-center gap-2 text-[12.5px]">
                    <KeyRound className="size-4 text-accent-500" />
                    <span className="font-medium text-ink">Bearer Token:</span>
                    <code className="font-mono text-[12px] text-ink-secondary">
                      {mcpStatus.tokenPreview || '已加密保存'}
                    </code>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {snippets?.token && (
                      <button
                        type="button"
                        onClick={() => void copyText('token', snippets.token)}
                        className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
                      >
                        {copiedKey === 'token' ? (
                          <Check className="size-3 text-status-online-ink" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                        复制 Token
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={mcpBusy}
                      onClick={() => void handleRotateToken()}
                      className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-surface px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
                    >
                      <RotateCcw className="size-3" />
                      轮换 Token
                    </button>
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={mcpBusy}
                    onClick={() => void handleSaveMcpSettings()}
                    className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700"
                  >
                    <Save className="size-3.5" />
                    保存 MCP 策略
                  </button>
                </div>
              </div>

              {/* Client Config Snippets: Claude Code & Codex */}
              {snippets && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <div className="rounded-2xl border border-line bg-surface p-4 shadow-card">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-[13px] font-semibold text-ink">Claude Code 配置片段</span>
                      <button
                        type="button"
                        onClick={() => void copyText('claude', snippets.claudeCode)}
                        className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
                      >
                        {copiedKey === 'claude' ? (
                          <Check className="size-3 text-status-online-ink" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                        一键复制
                      </button>
                    </div>
                    <pre className="max-h-48 overflow-auto rounded-xl bg-main p-3 font-mono text-[11px] leading-5 text-ink-secondary">
                      {snippets.claudeCode}
                    </pre>
                  </div>

                  <div className="rounded-2xl border border-line bg-surface p-4 shadow-card">
                    <div className="mb-2 flex items-center justify-between">
                      <span className="text-[13px] font-semibold text-ink">Codex 配置片段</span>
                      <button
                        type="button"
                        onClick={() => void copyText('codex', snippets.codex)}
                        className="press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-main px-2.5 py-1 text-[11.5px] text-ink hover:bg-hover"
                      >
                        {copiedKey === 'codex' ? (
                          <Check className="size-3 text-status-online-ink" />
                        ) : (
                          <Copy className="size-3" />
                        )}
                        一键复制
                      </button>
                    </div>
                    <pre className="max-h-48 overflow-auto rounded-xl bg-main p-3 font-mono text-[11px] leading-5 text-ink-secondary">
                      {snippets.codex}
                    </pre>
                  </div>
                </div>
              )}
            </>
          )}

          {/* TAB 4: MEMORY & APPEARANCE */}
          {settingsTab === 'memory' && (
            <>
              <div>
                <h2 className="text-[16px] font-semibold text-ink">{tr('memoryTitle')}</h2>
                <p className="mt-1 text-[12.5px] text-ink-muted">{tr('memorySubtitle')}</p>
              </div>

              <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <div>
                  <label className="mb-1.5 block text-[13px] font-semibold text-ink">
                    {tr('observerTitle')}
                  </label>
                  <div className="space-y-2">
                    {(
                      [
                        {
                          id: 'off',
                          title: tr('observerOffTitle'),
                          desc: tr('observerOffDesc')
                        },
                        {
                          id: 'title_only',
                          title: tr('observerTitleOnly'),
                          desc: tr('observerTitleOnlyDesc')
                        },
                        {
                          id: 'summary',
                          title: tr('observerSummary'),
                          desc: tr('observerSummaryDesc')
                        }
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setManualObserverMode(opt.id)}
                        className={cn(
                          'press flex w-full flex-col rounded-xl border p-3 text-left transition-colors',
                          manualObserverMode === opt.id
                            ? 'border-accent-500 bg-accent-50/70'
                            : 'border-line bg-main hover:border-line-strong'
                        )}
                      >
                        <span className="text-[12.5px] font-semibold text-ink">{opt.title}</span>
                        <span className="mt-0.5 text-[11.5px] text-ink-muted">{opt.desc}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <label className="flex cursor-pointer items-center gap-2 text-[12.5px] text-ink-secondary">
                  <input
                    type="checkbox"
                    checked={autoDailySummary}
                    onChange={(e) => setAutoDailySummary(e.target.checked)}
                    className="accent-accent-600"
                  />
                  {tr('autoDailySummary')}
                </label>

                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={async () => {
                      await updateAppSettings({
                        memory: {
                          ...settings.memory,
                          manualObserverMode,
                          autoDailySummary
                        }
                      })
                      pushToast({ tone: 'success', title: tr('memorySaved') })
                    }}
                    className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-4 py-1.5 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700"
                  >
                    <Save className="size-3.5" />
                    {tr('saveMemory')}
                  </button>
                </div>
              </div>

              {/* Theme Switcher */}
              <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <h3 className="text-[13.5px] font-semibold text-ink">{tr('themeTitle')}</h3>
                <div className="grid grid-cols-3 gap-2.5">
                  {(
                    [
                      { id: 'light', label: tr('themeLight'), icon: Sun },
                      { id: 'dark', label: tr('themeDark'), icon: Moon },
                      { id: 'system', label: tr('themeSystem'), icon: Palette }
                    ] as Array<{ id: ThemeMode; label: string; icon: typeof Moon }>
                  ).map((item) => {
                    const Icon = item.icon
                    const active = settings.theme === item.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => void setTheme(item.id)}
                        className={cn(
                          'press flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-[12.5px] font-medium transition-colors',
                          active
                            ? 'border-accent-500 bg-accent-50 text-accent-700 shadow-soft'
                            : 'border-line bg-main text-ink-secondary hover:border-line-strong hover:text-ink'
                        )}
                      >
                        <Icon className={cn('size-4', active ? 'text-accent-500' : 'text-ink-muted')} />
                        <span>{item.label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Language Switcher */}
              <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <h3 className="text-[13.5px] font-semibold text-ink">{tr('languageTitle')}</h3>
                <div className="grid grid-cols-4 gap-2.5">
                  {LOCALE_OPTIONS.map((option) => {
                    const active = settings.locale === option.id
                    return (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => void updateAppSettings({ locale: option.id as LocaleCode })}
                        className={cn(
                          'press flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-[12.5px] font-medium transition-colors',
                          active
                            ? 'border-accent-500 bg-accent-50 text-accent-700 shadow-soft'
                            : 'border-line bg-main text-ink-secondary hover:border-line-strong hover:text-ink'
                        )}
                      >
                        {tr(option.labelKey)}
                      </button>
                    )
                  })}
                </div>
              </div>

              {/* Embedded page translation */}
              <div className="space-y-4 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <div>
                  <h3 className="text-[13.5px] font-semibold text-ink">
                    {tr('translationTitle')}
                  </h3>
                  <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
                    {tr('translationHint')}
                  </p>
                </div>

                <div className="grid grid-cols-3 gap-2.5">
                  {(
                    [
                      { id: 'google', label: tr('translationGoogle') },
                      { id: 'bing', label: tr('translationBing') },
                      { id: 'custom', label: tr('translationCustom') }
                    ] as Array<{ id: TranslationProvider; label: string }>
                  ).map((item) => {
                    const active = translationProvider === item.id
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setTranslationProvider(item.id)}
                        className={cn(
                          'press flex items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-[12.5px] font-medium transition-colors',
                          active
                            ? 'border-accent-500 bg-accent-50 text-accent-700 shadow-soft'
                            : 'border-line bg-main text-ink-secondary hover:border-line-strong hover:text-ink'
                        )}
                      >
                        {item.label}
                      </button>
                    )
                  })}
                </div>

                {translationProvider === 'custom' && (
                  <div className="space-y-3 rounded-xl border border-line bg-main/60 p-3.5">
                    <label className="block space-y-1.5">
                      <span className="text-[12px] font-medium text-ink-secondary">
                        {tr('translationCustomUrl')}
                      </span>
                      <input
                        value={translationCustomUrl}
                        onChange={(e) => setTranslationCustomUrl(e.target.value)}
                        placeholder="https://example.com/translate"
                        className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink shadow-hairline placeholder:text-ink-faint"
                      />
                    </label>
                    <p className="text-[11.5px] leading-relaxed text-ink-muted">
                      {tr('translationCustomHint')}
                    </p>
                    <label className="block space-y-1.5">
                      <span className="text-[12px] font-medium text-ink-secondary">
                        {tr('translationCustomKey')}
                      </span>
                      <input
                        type="password"
                        value={translationApiKeyInput}
                        onChange={(e) => setTranslationApiKeyInput(e.target.value)}
                        placeholder={
                          translationConfig?.hasCustomApiKey
                            ? tr('translationKeySavedPlaceholder')
                            : tr('translationKeyPlaceholder')
                        }
                        className="w-full rounded-xl border border-line-strong bg-main px-3 py-2 text-[12.5px] text-ink shadow-hairline placeholder:text-ink-faint"
                      />
                    </label>
                    {translationConfig?.hasCustomApiKey && (
                      <button
                        type="button"
                        disabled={translationSaving}
                        onClick={() => void handleClearTranslationKey()}
                        className="press text-[11.5px] font-medium text-ink-muted hover:text-status-error-ink disabled:opacity-60"
                      >
                        {tr('translationClearKey')}
                      </button>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    disabled={translationSaving || translationTesting}
                    onClick={() => void handleSaveTranslation()}
                    className="press inline-flex h-9 items-center gap-1.5 rounded-xl bg-accent-600 px-4 text-[12.5px] font-medium text-accent-fg hover:bg-accent-700 disabled:opacity-60"
                  >
                    <Save className="size-3.5" />
                    {translationSaving ? tr('translationSaving') : tr('translationSave')}
                  </button>
                  <button
                    type="button"
                    disabled={translationSaving || translationTesting}
                    onClick={() => void handleTestTranslation()}
                    className="press inline-flex h-9 items-center gap-1.5 rounded-xl border border-line-strong bg-surface px-4 text-[12.5px] font-medium text-ink shadow-soft hover:border-accent-300 hover:bg-hover disabled:opacity-60"
                  >
                    {translationTesting ? (
                      <Loader2 className="loading-spin size-3.5" />
                    ) : (
                      <RefreshCw className="size-3.5" />
                    )}
                    {translationTesting ? tr('translationTesting') : tr('translationTest')}
                  </button>
                  {translationTestResult && (
                    <span
                      className={cn(
                        'text-[12px]',
                        translationTestResult.ok
                          ? 'text-status-online-ink'
                          : 'text-status-error-ink'
                      )}
                    >
                      {translationTestResult.ok
                        ? `${tr('translationTestOk')}${translationTestResult.sample ? ` · ${translationTestResult.sample}` : ''}`
                        : translationTestResult.message}
                    </span>
                  )}
                </div>
              </div>
            </>
          )}

          {/* TAB 5: ABOUT */}
          {settingsTab === 'about' && (
            <>
              <div>
                <h2 className="text-[16px] font-semibold text-ink">{tr('aboutTitle')}</h2>
                <p className="mt-1 text-[12.5px] text-ink-muted">{tr('aboutSubtitle')}</p>
              </div>

              <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <div className="flex flex-wrap items-center gap-2.5">
                  <Info className="size-5 text-accent-500" />
                  <span className="text-[15px] font-semibold text-ink">MuseIsle Reborn</span>
                  <span className="rounded-full border border-accent-500/30 bg-accent-50 px-2.5 py-0.5 text-[11.5px] font-semibold text-accent-700">
                    {APP_VERSION_LABEL}
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText('about-version', APP_VERSION_LABEL)}
                    className="press inline-flex items-center gap-1 rounded-lg border border-line px-2 py-1 text-[11.5px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
                  >
                    {copiedKey === 'about-version' ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {copiedKey === 'about-version' ? '已复制' : '复制版本号'}
                  </button>
                </div>
                <p className="text-[12.5px] leading-relaxed text-ink-secondary">{APP_ABOUT_DESCRIPTION}</p>
                <p className="text-[11.5px] text-ink-muted">
                  构建标识 {APP_BUILD_VERSION}
                  {aboutEnvironment
                    ? ` · Electron ${aboutEnvironment.electron} · Chrome ${aboutEnvironment.chrome} · Node ${aboutEnvironment.node}`
                    : ''}
                </p>
              </div>

              <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <button
                  type="button"
                  onClick={() => setReleaseNotesOpen((open) => !open)}
                  aria-expanded={releaseNotesOpen}
                  className="press flex w-full items-center justify-between gap-3 text-left"
                >
                  <span className="text-[13.5px] font-semibold text-ink">{APP_VERSION_LABEL} · 更新说明</span>
                  <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-muted">
                    {releaseNotesOpen ? '收起' : '展开'}
                    <ChevronDown
                      className={cn('size-4 transition-transform', releaseNotesOpen && 'rotate-180')}
                    />
                  </span>
                </button>
                {releaseNotesOpen && (
                  <ul className="space-y-2.5">
                    {APP_RELEASE_HIGHLIGHTS.map((item, index) => (
                      <li key={item.title} className="flex gap-2.5 text-[12.5px] leading-relaxed">
                        <span className="mt-[2px] grid size-[18px] shrink-0 place-items-center rounded-full bg-accent-50 text-[10.5px] font-semibold text-accent-700 tabular-nums">
                          {index + 1}
                        </span>
                        <div>
                          <span className="font-medium text-ink">{item.title}：</span>
                          <span className="text-ink-secondary">{item.detail}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="space-y-3 rounded-2xl border border-line bg-surface p-5 shadow-card">
                <h3 className="text-[13.5px] font-semibold text-ink">获取更新</h3>
                <p className="text-[12.5px] leading-relaxed text-ink-secondary">
                  本项目仓库为 <span className="font-medium text-ink">{APP_REPO_LABEL}</span>。进入本页会自动检查项目仓库的最新 Release。
                </p>
                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => void runAboutCheck()}
                    disabled={aboutChecking}
                    title="检查项目仓库最新 Release"
                    className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-3.5 py-2 text-[12.5px] font-medium text-accent-fg shadow-soft transition-colors hover:bg-accent-700 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <RefreshCw className={cn('size-4', aboutChecking && 'animate-spin')} />
                    {aboutChecking ? '检查中…' : '检查更新'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void openAboutLink(APP_REPO_URL, '无法打开项目页')}
                    className="press inline-flex items-center gap-1.5 rounded-xl border border-line bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
                  >
                    <ExternalLink className="size-4" />
                    打开项目页
                  </button>
                  <button
                    type="button"
                    onClick={() => void openAboutLink(APP_RELEASES_URL, '无法打开 Releases 页面')}
                    className="press inline-flex items-center gap-1.5 rounded-xl border border-line bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
                  >
                    <ExternalLink className="size-4" />
                    查看 Releases
                  </button>
                  {aboutCheck?.status === 'update_available' && (
                    <button
                      type="button"
                      onClick={() => aboutDownloadUrl && void copyText('about-download', aboutDownloadUrl)}
                      disabled={!aboutDownloadUrl}
                      className="press inline-flex items-center gap-1.5 rounded-xl border border-line bg-main px-3.5 py-2 text-[12.5px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {copiedKey === 'about-download' ? <Check className="size-4" /> : <Copy className="size-4" />}
                      {copiedKey === 'about-download' ? '已复制' : '复制下载链接'}
                    </button>
                  )}
                </div>
                <p className="text-[11.5px] text-ink-muted">
                  检查到新版本后，可在下方「最新版本检查」中下载安装包。
                </p>
                <div className="space-y-1.5 rounded-xl border border-line bg-main px-3.5 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-[12px] font-medium text-ink">最新版本检查</p>
                    {aboutCheck?.latestVersion && !aboutCheck.localNewer && !aboutChecking ? (
                      <span className="text-[11px] text-ink-muted">最新版本 {aboutCheck.latestVersion}</span>
                    ) : null}
                  </div>
                  {aboutChecking ? (
                    <p className="flex items-center gap-1.5 text-[11.5px] text-ink-muted">
                      <Loader2 className="size-3.5 animate-spin" />
                      正在检查项目仓库最新 Release 并获取下载链接…
                    </p>
                  ) : aboutCheck?.status === 'update_available' || aboutCheck?.status === 'up_to_date' ? (
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-0.5 text-[11.5px] text-ink-secondary">
                        <p>
                          {aboutCheck.status === 'update_available'
                            ? `发现新版本 ${aboutCheck.latestVersion ?? aboutCheck.tagName ?? ''}`
                            : '当前为最新版本'}
                        </p>
                        {aboutCheck.status === 'update_available' && (
                          <p className="break-all text-ink-muted">
                            安装包：{aboutCheck.assetName ?? '未知'} · {formatAboutSize(aboutCheck.assetSize)}
                          </p>
                        )}
                        {aboutCheck.status === 'update_available' && aboutCheck.message ? (
                          <p className="text-ink-muted">{aboutCheck.message}</p>
                        ) : null}
                      </div>
                      {aboutCheck.status === 'update_available' && (
                        <button
                          type="button"
                          onClick={() => setUpdateModalOpen(true)}
                          className="press inline-flex items-center gap-1.5 rounded-xl bg-accent-600 px-3.5 py-2 text-[12.5px] font-medium text-accent-fg shadow-soft transition-colors hover:bg-accent-700"
                        >
                          <Download className="size-4" />
                          下载最新安装包
                        </button>
                      )}
                    </div>
                  ) : aboutCheck?.status === 'no_release' ? (
                    <p className="text-[11.5px] text-ink-muted">
                      {aboutCheck.message ?? '项目仓库尚未发布 Release，暂无可用下载链接。'}
                    </p>
                  ) : aboutCheck?.status === 'error' ? (
                    <p className="break-all text-[11.5px] text-red-600">{aboutCheck.message ?? '检查更新失败。'}</p>
                  ) : (
                    <p className="text-[11.5px] text-ink-muted">尚未检查。</p>
                  )}
                </div>
                {aboutCheck?.status === 'update_available' && aboutDownloadUrl && (
                  <div className="space-y-1.5 rounded-xl border border-line bg-main px-3.5 py-3">
                    <p className="text-[12px] font-medium text-ink">国内镜像下载链接</p>
                    {aboutMirrorLinks.length > 0 ? (
                      aboutMirrorLinks.map((item) => (
                        <div key={item.lineId} className="flex items-center justify-between gap-2 text-[11.5px] text-ink-muted">
                          <span className="shrink-0 font-medium text-ink-secondary">{item.lineLabel}</span>
                          <span className="min-w-0 flex-1 truncate" title={item.url}>{item.url}</span>
                          <button
                            type="button"
                            onClick={() => void copyText(`mirror-${item.lineId}`, item.url)}
                            className="press shrink-0 rounded-lg border border-line px-2 py-0.5 text-[11px] font-medium text-ink-secondary transition-colors hover:border-line-strong hover:text-ink"
                          >
                            {copiedKey === `mirror-${item.lineId}` ? '已复制' : '复制'}
                          </button>
                        </div>
                      ))
                    ) : (
                      <p className="text-[11.5px] text-ink-muted">等待检查结果…</p>
                    )}
                  </div>
                )}
                <div className="space-y-1 text-[11.5px] text-ink-muted">
                  <p className="break-all">项目地址：{APP_REPO_URL}</p>
                  {aboutCheck?.status === 'update_available' && (
                    <p className="break-all">
                      最新安装包直链（GitHub 官方）：
                      {aboutDownloadUrl ?? '未获取到（检查失败或尚未发布 Release）'}
                    </p>
                  )}
                  <p className="break-all">更新发布页：{APP_RELEASES_URL}</p>
                  <p>
                    上游项目：
                    <button
                      type="button"
                      onClick={() => void openAboutLink(APP_UPSTREAM_URL, '无法打开上游项目页')}
                      className="underline decoration-dotted underline-offset-2 transition-colors hover:text-ink"
                    >
                      {APP_UPSTREAM_LABEL}
                    </button>
                  </p>
                </div>
                <p className="border-t border-line pt-3 text-[11.5px] text-ink-muted">{APP_LICENSE_NOTE}</p>
              </div>
            </>
          )}
        </div>
        </div>
        {overlayScroll.visible && (
          <div className="pointer-events-none absolute inset-y-1.5 right-1.5 z-10 w-1.5">
            <div
              aria-hidden="true"
              onPointerDown={handleScrollbarPointerDown}
              onPointerMove={handleScrollbarPointerMove}
              onPointerUp={handleScrollbarPointerEnd}
              onPointerCancel={handleScrollbarPointerEnd}
              className="pointer-events-auto absolute left-0 w-full cursor-grab rounded-full bg-line-strong/85 transition-colors hover:bg-ink-muted/60 active:cursor-grabbing"
              style={{ top: overlayScroll.top, height: overlayScroll.height }}
            />
          </div>
        )}
      </div>
      <UpdateModal open={updateModalOpen} onClose={() => setUpdateModalOpen(false)} />
    </div>
  )
}
