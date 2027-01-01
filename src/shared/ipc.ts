import type {
  AccountRuntimeSnapshot,
  AppSettings,
  CreateAccountInput,
  DiaryEntrySummary,
  ExitIpCollisionCheck,
  McpApprovalDecision,
  McpApprovalRequest,
  McpSettings,
  MemorySearchHit,
  MemorySettings,
  MuseAccount,
  NetworkAuditSnapshot,
  OrchestratorConfig,
  OrchestratorConfigUpdateInput,
  OrchestratorMessage,
  OrchestratorTestResult,
  ProxyCredentials,
  ProxyProbeResult,
  ProxyScheme,
  ProxySlot,
  Room,
  RoomMessage,
  RoomMode,
  RuntimeStatusSnapshot,
  SplitViewLayout,
  SystemProxyDetectionResult,
  TaskRecord,
  TranslationConfigUpdateInput,
  TranslationConfigView,
  TranslationTestResult,
  UpdateAccountInput,
  ViewBounds
} from './types'

export const IPC_CHANNELS = {
  accounts: {
    list: 'museisle:accounts:list',
    create: 'museisle:accounts:create',
    update: 'museisle:accounts:update',
    delete: 'museisle:accounts:delete',
    quarantine: 'museisle:accounts:quarantine',
    restore: 'museisle:accounts:restore',
    networkAudit: 'museisle:accounts:network-audit',
    checkCollision: 'museisle:accounts:check-collision',
    syncAvatar: 'museisle:accounts:sync-avatar',
    clearAvatar: 'museisle:accounts:clear-avatar',
    reorder: 'museisle:accounts:reorder'
  },
  proxies: {
    list: 'museisle:proxies:list',
    import: 'museisle:proxies:import',
    add: 'museisle:proxies:add',
    remove: 'museisle:proxies:remove',
    quarantine: 'museisle:proxies:quarantine',
    unquarantine: 'museisle:proxies:unquarantine',
    assign: 'museisle:proxies:assign',
    release: 'museisle:proxies:release',
    autoAssign: 'museisle:proxies:auto-assign',
    probe: 'museisle:proxies:probe',
    probeAll: 'museisle:proxies:probe-all',
    detectSystem: 'museisle:proxies:detect-system'
  },
  views: {
    activate: 'museisle:views:activate',
    setBounds: 'museisle:views:set-bounds',
    hideAll: 'museisle:views:hide-all',
    setSplitLayout: 'museisle:views:set-split-layout',
    reload: 'museisle:views:reload',
    cancelDownload: 'museisle:views:cancel-download',
    openDevTools: 'museisle:views:open-devtools',
    navigate: 'museisle:views:navigate',
    destroy: 'museisle:views:destroy',
    getRuntimeStatus: 'museisle:views:runtime-status',
    setTranslation: 'museisle:views:set-translation',
    getTranslationStates: 'museisle:views:get-translation-states',
    ensureVisible: 'museisle:views:ensure-visible'
  },
  translation: {
    getConfig: 'museisle:translation:get-config',
    updateConfig: 'museisle:translation:update-config',
    test: 'museisle:translation:test'
  },
  orchestrator: {
    getConfig: 'museisle:orchestrator:get-config',
    updateConfig: 'museisle:orchestrator:update-config',
    testConnection: 'museisle:orchestrator:test-connection',
    listModels: 'museisle:orchestrator:list-models',
    sendMessage: 'museisle:orchestrator:send-message',
    getHistory: 'museisle:orchestrator:get-history',
    clearHistory: 'museisle:orchestrator:clear-history',
    cancelRun: 'museisle:orchestrator:cancel-run',
    listTasks: 'museisle:orchestrator:list-tasks',
    cancelTask: 'museisle:orchestrator:cancel-task'
  },
  rooms: {
    list: 'museisle:rooms:list',
    create: 'museisle:rooms:create',
    update: 'museisle:rooms:update',
    delete: 'museisle:rooms:delete',
    getMessages: 'museisle:rooms:get-messages',
    sendMessage: 'museisle:rooms:send-message'
  },
  memory: {
    getSettings: 'museisle:memory:get-settings',
    updateSettings: 'museisle:memory:update-settings',
    readCoreMemory: 'museisle:memory:read-core',
    writeCoreMemory: 'museisle:memory:write-core',
    readMuseArchive: 'museisle:memory:read-muse',
    listDiaries: 'museisle:memory:list-diaries',
    readDiary: 'museisle:memory:read-diary',
    writeDiary: 'museisle:memory:write-diary',
    summarizeDiary: 'museisle:memory:summarize-diary',
    search: 'museisle:memory:search',
    eraseAccountHistory: 'museisle:memory:erase-account'
  },
  mcp: {
    getSettings: 'museisle:mcp:get-settings',
    updateSettings: 'museisle:mcp:update-settings',
    start: 'museisle:mcp:start',
    stop: 'museisle:mcp:stop',
    getStatus: 'museisle:mcp:get-status',
    rotateToken: 'museisle:mcp:rotate-token',
    getClientSnippets: 'museisle:mcp:client-snippets',
    listApprovals: 'museisle:mcp:list-approvals',
    resolveApproval: 'museisle:mcp:resolve-approval'
  },
  settings: {
    get: 'museisle:settings:get',
    update: 'museisle:settings:update'
  },
  app: {
    openExternal: 'museisle:app:open-external',
    updateCheck: 'museisle:app:update-check',
    updateDownload: 'museisle:app:update-download',
    updateInstall: 'museisle:app:update-install',
    updateCancel: 'museisle:app:update-cancel'
  },
  ui: {
    tooltipShow: 'museisle:ui:tooltip-show',
    tooltipHide: 'museisle:ui:tooltip-hide'
  },
  events: {
    runtimeUpdated: 'museisle:event:runtime-updated',
    accountUpdated: 'museisle:event:account-updated',
    taskUpdated: 'museisle:event:task-updated',
    orchestratorStream: 'museisle:event:orchestrator-stream',
    roomMessage: 'museisle:event:room-message',
    mcpApprovalRequested: 'museisle:event:mcp-approval-requested',
    mcpStatusChanged: 'museisle:event:mcp-status-changed',
    isolationAlert: 'museisle:event:isolation-alert',
    updateProgress: 'museisle:event:update-progress',
    accountDownloadProgress: 'museisle:event:account-download-progress',
    systemThemeChanged: 'museisle:event:system-theme-changed'
  }
} as const

/** Internal IPC channels used exclusively by `museTeamPreload.ts` (never attached to `standalone`). */
export { MUSE_TEAM_BRIDGE_CHANNELS } from './teamBridgeChannels'

export interface OrchestratorStreamEvent {
  sessionId: string
  messageId: string
  kind: 'delta' | 'tool_call' | 'tool_result' | 'done' | 'error'
  delta?: string
  toolName?: string
  toolArgs?: Record<string, unknown>
  toolResult?: string
  error?: string
  message?: OrchestratorMessage
}

export interface IsolationAlertEvent {
  severity: 'warning' | 'critical'
  accountId: string
  code:
    | 'exit_ip_collision'
    | 'direct_ip_leak_blocked'
    | 'proxy_fail_closed'
    | 'account_quarantined'
    | 'shared_proxy_quarantined'
    | 'adapter_degraded'
  message: string
  detail?: Record<string, unknown>
  timestamp: number
}

export interface McpServerStatus {
  running: boolean
  host: '127.0.0.1'
  port: number
  endpointUrl: string
  routingPolicy: McpSettings['routingPolicy']
  approvalMode: McpSettings['approvalMode']
  hasToken: boolean
  tokenPreview?: string
  pendingApprovals: number
  lastError?: string
}

export interface McpClientSnippets {
  claudeCode: string
  codex: string
  httpEndpoint: string
  token: string
}

export type UpdateCheckStatus = 'update_available' | 'up_to_date' | 'no_release' | 'error'

export interface UpdateCheckResult {
  status: UpdateCheckStatus
  currentVersion: string
  latestVersion?: string
  /** True when the local build is newer than the latest GitHub Release (no downgrade offered). */
  localNewer?: boolean
  tagName?: string
  releaseName?: string
  releaseNotes?: string
  assetName?: string
  assetSize?: number
  downloadUrl?: string
  htmlUrl?: string
  publishedAt?: string
  message?: string
}

export type UpdateDownloadPhase =
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'cancelled'
  | 'error'

export interface UpdateDownloadProgress {
  phase: UpdateDownloadPhase
  receivedBytes?: number
  totalBytes?: number
  percent?: number
  filePath?: string
  message?: string
  /** Label of the download line currently used (e.g. `gh-proxy.com 国内镜像`). */
  line?: string
  /** 1-based attempt index and total attempts when falling back between lines. */
  attempt?: number
  totalAttempts?: number
}

export interface UpdateInstallResult {
  started: boolean
  error?: string
}

export type AccountDownloadState = 'progressing' | 'completed' | 'cancelled' | 'interrupted'

/** Live progress for a file downloaded from inside an account's Muse view. */
export interface AccountDownloadProgress {
  id: string
  accountId: string
  fileName: string
  receivedBytes: number
  totalBytes: number
  percent?: number
  bytesPerSecond?: number
  state: AccountDownloadState
  savePath?: string
  updatedAt: number
}

export interface TooltipPayload {
  text: string
  anchor: {
    left: number
    top: number
    width: number
    height: number
  }
  colors: {
    background: string
    border: string
    color: string
  }
}

export interface MuseIsleApi {
  platform: string
  versions: {
    electron: string
    chrome: string
    node: string
  }
  /** App-level helpers (About page: open links, in-app update download & install). */
  app: {
    openExternal: (url: string) => Promise<boolean>
    updateCheck: () => Promise<UpdateCheckResult>
    updateDownload: (
      downloadUrl: string,
      assetName: string,
      expectedSize?: number,
      preferredLineId?: string
    ) => Promise<UpdateDownloadProgress>
    updateInstall: (filePath: string) => Promise<UpdateInstallResult>
    updateCancel: () => Promise<void>
  }
  /** Styled hover tooltip rendered in an always-on-top transparent window. */
  ui: {
    tooltipShow: (payload: TooltipPayload) => void
    tooltipHide: () => void
  }
  accounts: {
    list: () => Promise<MuseAccount[]>
    create: (input: CreateAccountInput) => Promise<MuseAccount>
    update: (accountId: string, patch: UpdateAccountInput) => Promise<MuseAccount>
    delete: (accountId: string, opts?: { clearPartition?: boolean }) => Promise<void>
    quarantine: (accountId: string, reason?: string) => Promise<{
      account: MuseAccount
      proxySlot?: ProxySlot
      affectedAccountIds?: string[]
    }>
    restore: (accountId: string) => Promise<MuseAccount>
    networkAudit: (accountId: string) => Promise<NetworkAuditSnapshot>
    checkCollision: (accountId: string) => Promise<ExitIpCollisionCheck>
    syncAvatar: (accountId: string) => Promise<{
      updated: boolean
      found: boolean
      account?: MuseAccount
      reason?: string
    }>
    clearAvatar: (accountId: string) => Promise<MuseAccount>
    /** Persist a manual sidebar order for one visibility group; returns all accounts. */
    reorder: (visibility: 'team' | 'standalone', orderedIds: string[]) => Promise<MuseAccount[]>
  }
  proxies: {
    list: () => Promise<ProxySlot[]>
    import: (rawText: string, defaultScheme?: ProxyScheme) => Promise<{ added: number; total: number; items: ProxySlot[] }>
    add: (input: ProxyCredentials & { label?: string }) => Promise<ProxySlot>
    remove: (slotId: string) => Promise<ProxySlot[]>
    quarantine: (slotId: string, reason?: string) => Promise<ProxySlot>
    unquarantine: (slotId: string) => Promise<ProxySlot>
    assign: (accountId: string, slotId: string) => Promise<{ account: MuseAccount; slot: ProxySlot }>
    release: (accountId: string) => Promise<MuseAccount>
    autoAssign: () => Promise<{ assignedCount: number; items: ProxySlot[] }>
    probe: (slotId: string) => Promise<ProxyProbeResult>
    probeAll: (slotIds?: string[]) => Promise<Record<string, ProxyProbeResult>>
    detectSystem: () => Promise<SystemProxyDetectionResult>
  }
  views: {
    activate: (accountId: string, bounds: ViewBounds, slot?: 'primary' | 'secondary') => Promise<AccountRuntimeSnapshot>
    setBounds: (bounds: { primary?: ViewBounds; secondary?: ViewBounds }) => void
    hideAll: () => Promise<void>
    setSplitLayout: (layout: SplitViewLayout) => Promise<SplitViewLayout>
    reload: (accountId: string) => Promise<void>
    cancelDownload: (accountId: string, downloadId: string) => Promise<boolean>
    openDevTools: (accountId: string) => Promise<void>
    navigate: (accountId: string, url: string) => Promise<void>
    destroy: (accountId: string) => Promise<void>
    getRuntimeStatus: () => Promise<RuntimeStatusSnapshot>
    setTranslation: (accountId: string, enabled: boolean) => Promise<boolean>
    getTranslationStates: () => Promise<Record<string, boolean>>
    ensureVisible: (accountId: string, bounds: ViewBounds, slot?: 'primary' | 'secondary') => Promise<void>
  }
  translation: {
    getConfig: () => Promise<TranslationConfigView>
    updateConfig: (patch: TranslationConfigUpdateInput) => Promise<TranslationConfigView>
    test: () => Promise<TranslationTestResult>
  }
  orchestrator: {
    getConfig: () => Promise<OrchestratorConfig>
    updateConfig: (patch: OrchestratorConfigUpdateInput) => Promise<OrchestratorConfig>
    testConnection: (draft?: OrchestratorConfigUpdateInput) => Promise<OrchestratorTestResult>
    listModels: (draft?: OrchestratorConfigUpdateInput) => Promise<string[]>
    sendMessage: (sessionId: string, prompt: string) => Promise<OrchestratorMessage>
    getHistory: (sessionId?: string) => Promise<OrchestratorMessage[]>
    clearHistory: (sessionId?: string) => Promise<void>
    cancelRun: (sessionId: string) => Promise<void>
    listTasks: (filter?: { accountId?: string; status?: TaskRecord['status'] }) => Promise<TaskRecord[]>
    cancelTask: (taskId: string) => Promise<TaskRecord | null>
  }
  rooms: {
    list: () => Promise<Room[]>
    create: (input: {
      name: string
      description?: string
      mode?: RoomMode
      memberAccountIds: string[]
      orchestratorEnabled?: boolean
    }) => Promise<Room>
    update: (
      roomId: string,
      patch: Partial<Pick<Room, 'name' | 'description' | 'mode' | 'memberAccountIds' | 'orchestratorEnabled'>>
    ) => Promise<Room>
    delete: (roomId: string) => Promise<void>
    getMessages: (roomId: string) => Promise<RoomMessage[]>
    sendMessage: (roomId: string, content: string) => Promise<RoomMessage>
  }
  memory: {
    getSettings: () => Promise<MemorySettings>
    updateSettings: (patch: Partial<MemorySettings>) => Promise<MemorySettings>
    readCoreMemory: () => Promise<string>
    writeCoreMemory: (markdown: string) => Promise<void>
    readMuseArchive: (accountId: string) => Promise<string>
    listDiaries: () => Promise<DiaryEntrySummary[]>
    readDiary: (date: string) => Promise<string>
    writeDiary: (date: string, markdown: string) => Promise<void>
    summarizeDiary: (date: string) => Promise<{ date: string; summary: string }>
    search: (query: string, opts?: { limit?: number; dateFrom?: string; dateTo?: string }) => Promise<MemorySearchHit[]>
    eraseAccountHistory: (accountId: string) => Promise<{ removedEntries: number }>
  }
  mcp: {
    getSettings: () => Promise<McpSettings>
    updateSettings: (patch: Partial<Omit<McpSettings, 'bearerTokenRef'>>) => Promise<McpSettings>
    start: () => Promise<McpServerStatus>
    stop: () => Promise<McpServerStatus>
    getStatus: () => Promise<McpServerStatus>
    rotateToken: () => Promise<{ tokenPreview: string }>
    getClientSnippets: () => Promise<McpClientSnippets>
    listApprovals: () => Promise<McpApprovalRequest[]>
    resolveApproval: (
      approvalId: string,
      decision: Extract<McpApprovalDecision, 'approved' | 'denied'>
    ) => Promise<McpApprovalRequest | null>
  }
  settings: {
    get: () => Promise<AppSettings>
    update: (patch: Partial<AppSettings>) => Promise<AppSettings>
  }
  events: {
    onRuntimeUpdated: (listener: (snapshot: RuntimeStatusSnapshot) => void) => () => void
    onAccountUpdated: (listener: (account: MuseAccount) => void) => () => void
    onTaskUpdated: (listener: (task: TaskRecord) => void) => () => void
    onOrchestratorStream: (listener: (event: OrchestratorStreamEvent) => void) => () => void
    onRoomMessage: (listener: (message: RoomMessage) => void) => () => void
    onMcpApprovalRequested: (listener: (request: McpApprovalRequest) => void) => () => void
    onMcpStatusChanged: (listener: (status: McpServerStatus) => void) => () => void
    onIsolationAlert: (listener: (alert: IsolationAlertEvent) => void) => () => void
    onUpdateProgress: (listener: (progress: UpdateDownloadProgress) => void) => () => void
    onAccountDownloadProgress: (listener: (progress: AccountDownloadProgress) => void) => () => void
    onSystemThemeChanged: (listener: (resolved: 'dark' | 'light') => void) => () => void
  }
}

declare global {
  interface Window {
    museisle: MuseIsleApi
  }
}
