/**
 * Electron isolated runtime (`ElectronIsolatedRuntime`) implementing `AccountRuntimeProvider`.
 *
 * Enforces every anti-chain-ban and 5-layer airgap invariant:
 * - Per-account `session.fromPartition('persist:muse-' + account.id)` + WebRTC non-proxied UDP disabled.
 * - Strict Fail-Closed proxy gate (`BLOCKING_PROXY_RULE` = `http://127.0.0.1:9`) whenever proxy is
 *   missing, quarantined, unreadable, failing health probe, leaking direct IP, colliding with another
 *   account's exit IP, or when its loopback bridge crashes.
 * - Hard `VisibilityGuard` (`canInjectMuseBridge`): attaches `museTeamPreload` ONLY to `team` accounts;
 *   `standalone` accounts ALWAYS get `preload: undefined` (zero injection). Switching visibility tears
 *   down and recreates the view so preload state is guaranteed accurate.
 * - Warm keep-alive pool (`settings.isolation.warmPoolSize`, default 4) with `pinned` / active-slot /
 *   busy-task protection and dual split-view layout support.
 */

import { join } from 'node:path'
import { session as electronSession, WebContentsView } from 'electron'
import type { IsolationAlertEvent } from '@shared/ipc'
import {
  BLOCKING_PROXY_RULE,
  buildProxyUrl,
  normalizeProxyUrl,
  resolveChainedRelayUrl,
  sanitizeProxyEndpoint
} from '@shared/proxyUrl'
import type {
  AccountLiveState,
  AccountRuntimeSnapshot,
  ExitIpCollisionCheck,
  IsolationSettings,
  MuseAccount,
  NetworkAuditSnapshot,
  ProxySlot,
  RuntimeStatusSnapshot,
  SplitViewLayout,
  ViewBounds
} from '@shared/types'
import { canInjectMuseBridge } from '../security/visibilityGuard'
import type { AppStore } from '../store/appStore'
import type { SecretStore } from '../store/secretStore'
import { applyFingerprintViaCdp, detachFingerprintDebugger } from './fingerprintProfile'
import { LocalProxyBridgeManager } from './localProxyBridge'
import { attachOAuthPopupGuard, installSessionHeaderGuard } from './oauthGuard'
import {
  verifyAccountEgress,
  type AccountEgressVerification,
  type VerifyAccountEgressParams
} from './proxyHealthCheck'
import { resolveConfiguredRelayProxy } from './systemProxy'
import type {
  AccountRuntimeProvider,
  BrowserWindowLike,
  SessionLike,
  WebContentsLike,
  WebContentsViewLike
} from './runtimeProvider'

export const MUSE_ENTRY_URL = 'https://muse.ai'

export function getAccountPartition(accountId: string): string {
  return `persist:muse-${accountId}`
}

export interface CreateViewParams {
  account: MuseAccount
  partition: string
  preloadPath: string | undefined
}

export interface ElectronRuntimeDependencies {
  fromPartition: (partition: string) => SessionLike
  createView: (params: CreateViewParams) => WebContentsViewLike
  openExternal?: (url: string) => void | Promise<void>
}

export interface ElectronIsolatedRuntimeOptions {
  store: AppStore
  secretStore?: SecretStore
  /** Absolute path to compiled `museTeamPreload.js` (attached ONLY when `canInjectMuseBridge` is true). */
  teamPreloadPath?: string
  bridgeManager?: LocalProxyBridgeManager
  /** Optional override for proxy URL resolution (useful in tests). */
  resolveProxyUrl?: (account: MuseAccount, slot: ProxySlot | undefined) => Promise<string | undefined>
  /** Optional override for pre-launch egress verification (useful in tests). */
  verifyEgress?: (params: VerifyAccountEgressParams) => Promise<AccountEgressVerification>
  /** Injectable Electron primitives for unit tests. */
  electronDeps?: ElectronRuntimeDependencies
  onRuntimeUpdated?: (snapshot: RuntimeStatusSnapshot) => void
  onAccountUpdated?: (account: MuseAccount) => void
  onIsolationAlert?: (alert: IsolationAlertEvent) => void
  onTeamViewLoaded?: (accountId: string, webContents: WebContentsLike) => void
  /** Read-only notification fired when any account view (`team` or `standalone`) finishes loading. */
  onViewLoaded?: (accountId: string, webContents: WebContentsLike) => void
  /** Read-only notification fired when any account view navigates (including SPA in-page routes). */
  onViewNavigated?: (accountId: string, webContents: WebContentsLike, url: string) => void
  onViewDestroyed?: (accountId: string, webContentsId?: number) => void
}

interface ManagedAccountView {
  accountId: string
  partition: string
  view: WebContentsViewLike
  session: SessionLike
  bridgeInjected: boolean
  cdpFingerprintApplied: boolean
  proxyReady: boolean
  proxyConfigKey: string
  loadedEntryUrl: boolean
  lastActiveAt: number
}

interface PrepareAccountOptions {
  /** Navigate to the Muse entry URL even when the view had already loaded it before. */
  forceReload?: boolean
  /** Bypass the warm-view fast path (used by explicit reload / recovery retries). */
  skipFastPath?: boolean
}

const RECOVERY_RETRY_BASE_MS = 3_000
const RECOVERY_RETRY_MAX_MS = 30_000

/** Only http(s) URLs represent a real loaded page (ignore about:blank / chrome-error://). */
function isWebUrl(url: string | undefined): url is string {
  return Boolean(url && /^https?:\/\//i.test(url))
}

function buildManagedProxyKey(
  account: MuseAccount,
  slot?: ProxySlot,
  isolation?: Pick<IsolationSettings, 'relayProxyEnabled' | 'relayProxyUrl'>
): string {
  const slotSig = slot
    ? `${slot.status}:${slot.scheme}:${slot.host}:${slot.port}:${slot.username ?? ''}`
    : ''
  const relaySig = isolation?.relayProxyEnabled
    ? `1:${isolation.relayProxyUrl?.trim() ?? ''}`
    : '0'
  return `${account.proxySlotId ?? ''}|${account.strictProxyOnly ? '1' : '0'}|${slotSig}|${relaySig}`
}

interface AccountRuntimeState {
  liveState: AccountLiveState
  url?: string
  sessionTitle?: string
  adapterHealthy: boolean
  adapterWarning?: string
  activeTaskId?: string
  queuedCount: number
  proxyStatus: NetworkAuditSnapshot['proxyStatus']
  localBridgeUrl?: string
  relayActive?: boolean
  relayEndpoint?: string
  verifiedExitIp?: string
  verifiedCountry?: string
  latencyMs?: number
  cdpFingerprintApplied: boolean
  bridgeInjected: boolean
  lastError?: string
  checkedAt: number
}

function defaultElectronDeps(): ElectronRuntimeDependencies {
  return {
    fromPartition: (partition: string) =>
      electronSession.fromPartition(partition) as unknown as SessionLike,
    createView: ({ partition, preloadPath }: CreateViewParams) => {
      const view = new WebContentsView({
        webPreferences: {
          partition,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          preload: preloadPath
        }
      })
      return view as unknown as WebContentsViewLike
    }
  }
}

function createInitialAccountState(account?: MuseAccount): AccountRuntimeState {
  const isQuarantined = account?.health === 'quarantined' || account?.health === 'banned'
  return {
    liveState: isQuarantined ? 'blocked' : 'offline',
    adapterHealthy: true,
    queuedCount: 0,
    proxyStatus: isQuarantined
      ? 'blocked_fail_closed'
      : account?.strictProxyOnly === false
        ? 'direct'
        : 'standby',
    verifiedExitIp: account?.lastVerifiedExitIp,
    verifiedCountry: account?.lastVerifiedCountry,
    latencyMs: account?.lastLatencyMs,
    cdpFingerprintApplied: false,
    bridgeInjected: false,
    checkedAt: account?.lastVerifiedAt ?? 0
  }
}

/**
 * Pick the freshest exit-IP / country / latency between the live runtime state and the
 * persisted account record (e.g. after a probe from the proxy pool updates the account).
 */
function pickFreshEgress(
  account: MuseAccount | undefined,
  state: AccountRuntimeState
): { verifiedExitIp?: string; verifiedCountry?: string; latencyMs?: number } {
  const accountFresh = (account?.lastVerifiedAt ?? 0) > state.checkedAt
  if (accountFresh) {
    return {
      verifiedExitIp: account?.lastVerifiedExitIp ?? state.verifiedExitIp,
      verifiedCountry: account?.lastVerifiedCountry ?? state.verifiedCountry,
      latencyMs: account?.lastLatencyMs ?? state.latencyMs
    }
  }
  return {
    verifiedExitIp: state.verifiedExitIp ?? account?.lastVerifiedExitIp,
    verifiedCountry: state.verifiedCountry ?? account?.lastVerifiedCountry,
    latencyMs: state.latencyMs ?? account?.lastLatencyMs
  }
}

export class ElectronIsolatedRuntime implements AccountRuntimeProvider {
  readonly kind = 'electron-isolated' as const

  private readonly store: AppStore
  private readonly secretStore?: SecretStore
  private readonly teamPreloadPath: string
  private readonly bridgeManager: LocalProxyBridgeManager
  private readonly deps: ElectronRuntimeDependencies
  private readonly verifyEgressFn: (params: VerifyAccountEgressParams) => Promise<AccountEgressVerification>
  private readonly customResolveProxyUrl?: ElectronIsolatedRuntimeOptions['resolveProxyUrl']
  private readonly onRuntimeUpdated?: (snapshot: RuntimeStatusSnapshot) => void
  private readonly onAccountUpdated?: (account: MuseAccount) => void
  private readonly onIsolationAlert?: (alert: IsolationAlertEvent) => void
  private readonly onTeamViewLoaded?: (accountId: string, webContents: WebContentsLike) => void
  private readonly onViewLoaded?: (accountId: string, webContents: WebContentsLike) => void
  private readonly onViewNavigated?: (
    accountId: string,
    webContents: WebContentsLike,
    url: string
  ) => void
  private readonly onViewDestroyed?: (accountId: string, webContentsId?: number) => void

  private hostWindow: BrowserWindowLike | null = null
  private readonly views = new Map<string, ManagedAccountView>()
  private readonly states = new Map<string, AccountRuntimeState>()
  private readonly preparing = new Map<string, Promise<AccountRuntimeSnapshot>>()
  private readonly recoveryRetries = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly recoveryAttempts = new Map<string, number>()
  private readonly prewarmTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly refreshInFlight = new Map<string, Promise<NetworkAuditSnapshot>>()
  private disposed = false

  private splitLayout: SplitViewLayout = {
    enabled: false,
    primaryAccountId: null,
    secondaryAccountId: null
  }
  private currentBounds: { primary?: ViewBounds; secondary?: ViewBounds } = {}
  private attachedViews = new Set<string>()
  /** True while the renderer wants all native views hidden (non-Muse route or overlay open). */
  private viewsHidden = false
  private lastDirectExitIp?: string

  constructor(options: ElectronIsolatedRuntimeOptions) {
    this.store = options.store
    this.secretStore = options.secretStore
    this.teamPreloadPath = options.teamPreloadPath ?? join(__dirname, '../preload/museTeamPreload.js')
    this.bridgeManager = options.bridgeManager ?? new LocalProxyBridgeManager()
    this.deps = options.electronDeps ?? defaultElectronDeps()
    this.verifyEgressFn = options.verifyEgress ?? verifyAccountEgress
    this.customResolveProxyUrl = options.resolveProxyUrl
    this.onRuntimeUpdated = options.onRuntimeUpdated
    this.onAccountUpdated = options.onAccountUpdated
    this.onIsolationAlert = options.onIsolationAlert
    this.onTeamViewLoaded = options.onTeamViewLoaded
    this.onViewLoaded = options.onViewLoaded
    this.onViewNavigated = options.onViewNavigated
    this.onViewDestroyed = options.onViewDestroyed
  }

  attachWindow(window: BrowserWindowLike | null): void {
    if (this.hostWindow && this.hostWindow !== window) {
      this.detachAllFromWindow()
    }
    this.hostWindow = window
    this.syncAttachedViews()
  }

  async activateAccount(
    accountId: string,
    bounds: ViewBounds,
    slot: 'primary' | 'secondary' = 'primary'
  ): Promise<AccountRuntimeSnapshot> {
    const account = this.store.getAccount(accountId)
    if (!account) {
      throw new Error(`Account not found: ${accountId}`)
    }

    // Renderer is actively showing the Muse workspace again (route switched back / modal closed).
    this.viewsHidden = false

    if (slot === 'secondary') {
      this.splitLayout = {
        enabled: true,
        primaryAccountId:
          this.splitLayout.primaryAccountId === accountId ? null : this.splitLayout.primaryAccountId,
        secondaryAccountId: accountId
      }
      this.currentBounds = { ...this.currentBounds, secondary: bounds }
    } else {
      this.splitLayout = {
        ...this.splitLayout,
        primaryAccountId: accountId,
        secondaryAccountId:
          this.splitLayout.secondaryAccountId === accountId ? null : this.splitLayout.secondaryAccountId
      }
      this.currentBounds = { ...this.currentBounds, primary: bounds }
    }

    const snapshot = await this.prepareAccountView(account, true)
    this.syncAttachedViews()
    await this.evictWarmPoolIfNeeded()
    this.emitRuntimeUpdated()
    return snapshot
  }

  setBounds(bounds: { primary?: ViewBounds; secondary?: ViewBounds }): void {
    this.currentBounds = {
      primary: bounds.primary ?? this.currentBounds.primary,
      secondary: bounds.secondary ?? this.currentBounds.secondary
    }
    this.applyCurrentBounds()
  }

  /**
   * Renderer requested hiding all native views (switched to another route, or an overlay/modal is
   * open). Keep them detached until the renderer explicitly activates a view again — background
   * work such as auto-recovery retries, reloads or egress probes must never re-attach a native
   * WebContentsView on top of the current page.
   */
  async hideAll(): Promise<void> {
    this.viewsHidden = true
    this.detachAllFromWindow()
    this.emitRuntimeUpdated()
  }

  async setSplitLayout(layout: SplitViewLayout): Promise<SplitViewLayout> {
    this.splitLayout = {
      enabled: Boolean(layout.enabled),
      primaryAccountId: layout.primaryAccountId ?? null,
      secondaryAccountId: layout.enabled ? layout.secondaryAccountId ?? null : null
    }

    if (
      this.splitLayout.primaryAccountId &&
      this.splitLayout.secondaryAccountId === this.splitLayout.primaryAccountId
    ) {
      this.splitLayout.secondaryAccountId = null
    }

    const targets = [
      this.splitLayout.primaryAccountId,
      this.splitLayout.enabled ? this.splitLayout.secondaryAccountId : null
    ].filter((id): id is string => Boolean(id))

    for (const id of targets) {
      const account = this.store.getAccount(id)
      if (account && !this.views.has(id)) {
        await this.prepareAccountView(account, true)
      }
    }

    this.syncAttachedViews()
    await this.evictWarmPoolIfNeeded()
    this.emitRuntimeUpdated()
    return { ...this.splitLayout }
  }

  async reloadAccount(accountId: string): Promise<void> {
    const account = this.store.getAccount(accountId)
    if (!account) throw new Error(`Account not found: ${accountId}`)

    this.cancelRecoveryTimer(accountId)

    const state = this.getOrCreateState(accountId, account)
    const managed = this.views.get(accountId)

    const isQuarantined = account.health === 'quarantined' || account.health === 'banned'
    const needsReprepare =
      isQuarantined ||
      !managed ||
      managed.view.webContents.isDestroyed() ||
      !managed.proxyReady ||
      state.proxyStatus === 'blocked_fail_closed' ||
      state.proxyStatus === 'error' ||
      state.liveState === 'blocked'

    if (needsReprepare) {
      // Re-run the full Fail-Closed preparation (proxy probe + loopback bridge + session proxy)
      // and force a fresh navigation even if the entry URL had been requested before.
      await this.prepareAccountView(account, true, { forceReload: true, skipFastPath: true })
      this.syncAttachedViews()
      this.emitRuntimeUpdated()
      return
    }

    // Healthy warm view: explicitly navigate instead of relying on webContents.reload(),
    // which is silently dropped on Chromium error pages or when the site's beforeunload
    // handler vetoes the reload.
    state.liveState = 'connecting'
    state.lastError = undefined
    this.emitRuntimeUpdated()

    managed.lastActiveAt = Date.now()
    const targetUrl = this.resolveReloadUrl(state.url, managed)
    try {
      await managed.view.webContents.loadURL(targetUrl)
      if (!managed.view.webContents.isDestroyed()) {
        state.url = managed.view.webContents.getURL() || targetUrl
      }
      this.markAccountLoadSucceeded(accountId)
    } catch (err) {
      const errCode = (err as { errno?: number } | null)?.errno
      const errMessage = err instanceof Error ? err.message : String(err)
      if (errCode !== -3 && !errMessage.includes('ERR_ABORTED')) {
        state.lastError = errMessage
        state.liveState = 'error'
        managed.loadedEntryUrl = false
        this.scheduleRecoveryRetry(accountId)
      }
    }
    this.emitRuntimeUpdated()

    // Also refresh exit IP / latency / proxy health in the background so status badges are live.
    // (Do NOT let that probe re-trigger reloadAccount, otherwise failures would ping-pong forever.)
    void this.refreshAccountStatus(accountId, { reloadIfBroken: false }).catch(() => undefined)
  }

  /**
   * Live proxy health refresh ("防泄漏体检" / "刷新状态"):
   * Probes exit IP + latency through the account's assigned proxy (and relay), persists fresh
   * values onto the account + proxy slot, clears stale error/blocked state when recovered,
   * or marks `proxyStatus: 'error'` with the real failure reason when the egress is down.
   */
  async refreshAccountStatus(
    accountId: string,
    opts?: { reloadIfBroken?: boolean }
  ): Promise<NetworkAuditSnapshot> {
    const account = this.store.getAccount(accountId)
    if (!account) throw new Error(`Account not found: ${accountId}`)
    const inflight = this.refreshInFlight.get(accountId)
    if (inflight) return await inflight
    const run = this.doRefreshAccountStatus(account, opts).finally(() => {
      this.refreshInFlight.delete(accountId)
    })
    this.refreshInFlight.set(accountId, run)
    return await run
  }

  private async doRefreshAccountStatus(
    account: MuseAccount,
    opts?: { reloadIfBroken?: boolean }
  ): Promise<NetworkAuditSnapshot> {
    const state = this.getOrCreateState(account.id, account)
    if (account.health === 'quarantined' || account.health === 'banned') {
      return this.getNetworkAudit(account.id)
    }

    const settings = this.store.getSettings()
    let proxyUrl: string | undefined
    let relayProxyUrl: string | undefined
    try {
      proxyUrl = await this.resolveAccountProxyUrl(account)
      if (account.strictProxyOnly && !proxyUrl) {
        throw new Error(
          'Strict proxy mode enabled: assign a healthy proxy slot before loading muse.ai'
        )
      }
      if (proxyUrl) relayProxyUrl = resolveConfiguredRelayProxy(settings.isolation)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      state.lastError = message
      state.proxyStatus = 'error'
      state.checkedAt = Date.now()
      if (state.liveState !== 'blocked') state.liveState = 'error'
      this.emitRuntimeUpdated()
      return this.getNetworkAudit(account.id)
    }

    const verification = await this.verifyEgressFn({
      account,
      proxyUrl,
      relayProxyUrl,
      otherAccounts: this.store.listAccounts(),
      enforceExitIpCheck: settings.isolation.enforceExitIpCheck,
      maxAccountsPerProxy: settings.isolation.maxAccountsPerProxy
    })
    if (verification.directExitIp) {
      this.lastDirectExitIp = verification.directExitIp
    }

    if (verification.ok && verification.probe) {
      const probe = verification.probe
      state.verifiedExitIp = probe.exitIp
      state.verifiedCountry = probe.country
      state.latencyMs = probe.latencyMs
      state.checkedAt = probe.checkedAt
      state.lastError = undefined
      state.proxyStatus = proxyUrl ? 'connected' : 'direct'
      if (state.liveState === 'blocked') state.liveState = 'offline'

      const prevFp = account.fingerprint
      const updatedAccount = await this.store
        .updateAccount(account.id, {
          lastVerifiedExitIp: probe.exitIp,
          lastVerifiedCountry: probe.country,
          lastLatencyMs: probe.latencyMs,
          lastVerifiedAt: probe.checkedAt
        })
        .catch(() => undefined)
      if (account.proxySlotId) {
        await this.store
          .updateProxySlot(account.proxySlotId, {
            lastExitIp: probe.exitIp,
            lastCountry: probe.country,
            lastLatencyMs: probe.latencyMs,
            lastCheckedAt: probe.checkedAt,
            lastError: undefined
          })
          .catch(() => undefined)
      }
      if (updatedAccount) {
        const geoChanged =
          prevFp.timezone !== updatedAccount.fingerprint.timezone ||
          prevFp.locale !== updatedAccount.fingerprint.locale ||
          prevFp.acceptLanguage !== updatedAccount.fingerprint.acceptLanguage
        if (geoChanged) {
          installSessionHeaderGuard(this.deps.fromPartition(getAccountPartition(account.id)), updatedAccount.fingerprint)
          await this.destroyAccountView(account.id).catch(() => undefined)
        }
        this.onAccountUpdated?.(updatedAccount)
      }
      this.emitRuntimeUpdated()

      const managed = this.views.get(account.id)
      if (
        opts?.reloadIfBroken !== false &&
        managed &&
        !managed.view.webContents.isDestroyed() &&
        managed.proxyReady &&
        (!managed.loadedEntryUrl || state.liveState === 'error')
      ) {
        void this.reloadAccount(account.id).catch(() => undefined)
      }
    } else {
      const message =
        verification.error ||
        verification.collision?.message ||
        'Proxy egress probe failed'
      state.lastError = message
      state.checkedAt = Date.now()
      state.proxyStatus = 'error'
      if (state.liveState !== 'blocked') state.liveState = 'error'
      this.emitRuntimeUpdated()
      if (verification.collision?.reason === 'probe_failed' || !verification.collision?.reason) {
        this.scheduleRecoveryRetry(account.id)
      }
    }

    return this.getNetworkAudit(account.id)
  }

  async navigateAccount(accountId: string, url: string): Promise<void> {
    const account = this.store.getAccount(accountId)
    if (!account) throw new Error(`Account not found: ${accountId}`)

    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error(`Invalid URL: ${url}`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error(`Unsupported URL protocol: ${parsed.protocol}`)
    }

    let managed = this.views.get(accountId)
    if (!managed) {
      await this.prepareAccountView(account, false)
      managed = this.views.get(accountId)
    }
    if (!managed || !managed.proxyReady) {
      throw new Error('Navigation blocked: account egress proxy is not verified (Fail-Closed)')
    }
    if (!managed.view.webContents.isDestroyed()) {
      managed.lastActiveAt = Date.now()
      await managed.view.webContents.loadURL(parsed.toString())
    }
  }

  async openDevTools(accountId: string): Promise<void> {
    const managed = this.views.get(accountId)
    if (managed && !managed.view.webContents.isDestroyed()) {
      managed.view.webContents.openDevTools({ mode: 'detach' })
    }
  }

  async destroyAccountView(accountId: string): Promise<void> {
    this.resetRecoveryState(accountId)
    const managed = this.views.get(accountId)
    this.views.delete(accountId)

    if (managed) {
      this.detachViewFromWindow(accountId, managed.view)
      const wcId = managed.view.webContents.id
      detachFingerprintDebugger(managed.view.webContents)
      try {
        if (!managed.view.webContents.isDestroyed()) {
          managed.view.webContents.close()
        }
      } catch {
        // Ignore teardown close errors.
      }
      this.onViewDestroyed?.(accountId, wcId)
    }

    await this.bridgeManager.stop(accountId).catch(() => undefined)

    const state = this.getOrCreateState(accountId)
    state.liveState = state.liveState === 'blocked' ? 'blocked' : 'offline'
    state.localBridgeUrl = undefined
    state.relayActive = undefined
    state.relayEndpoint = undefined
    state.bridgeInjected = false
    state.cdpFingerprintApplied = false
    this.emitRuntimeUpdated()
  }

  /**
   * Tear down all warm views and reset non-quarantined blocked states when global relay
   * proxy settings change so subsequent navigations rebuild loopback bridges with the new relay.
   */
  async handleProxySettingsChanged(): Promise<void> {
    const attachedIds = Array.from(this.attachedViews)
    for (const accountId of Array.from(this.views.keys())) {
      await this.destroyAccountView(accountId)
    }
    const pinnedIds: string[] = []
    for (const account of this.store.listAccounts()) {
      this.clearBlockedState(account.id)
      if (account.pinned && this.shouldKeepPinnedWarm(account)) {
        pinnedIds.push(account.id)
      }
    }
    const rebuildIds = new Set<string>([...attachedIds, ...pinnedIds])
    for (const accountId of rebuildIds) {
      const account = this.store.getAccount(accountId)
      if (account && account.health !== 'quarantined' && account.health !== 'banned') {
        await this.prepareAccountView(account, true)
      }
    }
    this.syncAttachedViews()
    this.emitRuntimeUpdated()
  }

  /**
   * Hard airgap transition: whenever an account switches between `team` and `standalone`,
   * tear down its WebContentsView cleanly so preload injection state is guaranteed accurate.
   * If it is currently active in the UI, recreate it immediately with the new preload policy.
   */
  async handleVisibilityChanged(accountId: string): Promise<void> {
    const wasPrimary = this.splitLayout.primaryAccountId === accountId
    const wasSecondary = this.splitLayout.enabled && this.splitLayout.secondaryAccountId === accountId
    const wasAttached = this.attachedViews.has(accountId)

    await this.destroyAccountView(accountId)

    const account = this.store.getAccount(accountId)
    if (!account) return

    if (wasAttached && (wasPrimary || wasSecondary)) {
      await this.prepareAccountView(account, true)
      this.syncAttachedViews()
    } else if (account.pinned) {
      await this.warmPinnedAccount(account.id)
    }
    this.emitRuntimeUpdated()
  }

  async ensureTeamAccountReady(accountId: string): Promise<AccountRuntimeSnapshot> {
    const account = this.store.getAccount(accountId)
    if (!account || !canInjectMuseBridge(account)) {
      throw new Error('Account not found')
    }

    const existing = this.views.get(accountId)
    if (
      existing &&
      existing.bridgeInjected &&
      existing.proxyReady &&
      existing.loadedEntryUrl &&
      !existing.view.webContents.isDestroyed() &&
      account.health === 'active'
    ) {
      existing.lastActiveAt = Date.now()
      return this.getAccountRuntimeSnapshot(accountId)
    }

    const snapshot = await this.prepareAccountView(account, true)
    await this.evictWarmPoolIfNeeded()
    this.emitRuntimeUpdated()
    return snapshot
  }

  /**
   * 置顶常驻热保活：
   * - pin 上时立即在后台预热该账号视图，并关闭 Chromium 后台节流，保证切走/隐藏后页面仍保持活跃；
   * - 取消 pin 时恢复默认节流策略，并允许下一次池溢出按 LRU 回收。
   */
  async handleAccountPinnedChanged(accountId: string, pinned: boolean): Promise<void> {
    const managed = this.views.get(accountId)
    if (managed && !managed.view.webContents.isDestroyed()) {
      managed.view.webContents.setBackgroundThrottling?.(!pinned)
    }
    if (pinned) {
      await this.warmPinnedAccount(accountId)
    } else {
      await this.evictWarmPoolIfNeeded()
    }
    this.emitRuntimeUpdated()
  }

  /**
   * 启动时按错峰延迟预热所有已置顶账号，避免重启后常驻热保活失效。
   * 预热不会把视图挂到窗口上（只驻留内存），不会遮挡当前页面。
   */
  async prewarmPinnedAccounts(): Promise<void> {
    if (this.disposed) return
    const pinnedAccounts = this.store
      .listAccounts()
      .filter(
        (account) =>
          account.pinned && this.shouldKeepPinnedWarm(account) && !this.views.has(account.id)
      )
    if (pinnedAccounts.length === 0) return
    const { staggerMinMs, staggerMaxMs } = this.store.getSettings().isolation
    const minDelay = Math.max(0, staggerMinMs ?? 0)
    const maxDelay = Math.max(minDelay, staggerMaxMs ?? minDelay)
    let index = 0
    for (const account of pinnedAccounts) {
      const delay = index === 0 ? 0 : Math.round(minDelay + Math.random() * (maxDelay - minDelay))
      index += 1
      if (delay <= 0) {
        await this.warmPinnedAccount(account.id)
        continue
      }
      const timer = setTimeout(() => {
        this.prewarmTimers.delete(timer)
        void this.warmPinnedAccount(account.id).catch(() => undefined)
      }, delay)
      this.prewarmTimers.add(timer)
    }
  }

  async quarantineAccountProxy(
    accountId: string,
    reason = 'Account flagged or proxy compromised'
  ): Promise<{ account: MuseAccount; proxySlot?: ProxySlot; affectedAccountIds: string[] }> {
    const partition = getAccountPartition(accountId)
    const ses = this.views.get(accountId)?.session ?? this.deps.fromPartition(partition)
    this.resetRecoveryState(accountId)

    // 1. Immediately Fail-Closed the session and kill active connections + loopback bridge.
    await this.applyFailClosedProxy(ses, accountId, reason)
    await this.bridgeManager.stop(accountId).catch(() => undefined)

    const managed = this.views.get(accountId)
    if (managed) {
      managed.proxyReady = false
    }

    // 2. Persist quarantine state in AppStore (quarantines proxy slot + detaches all bound accounts).
    const result = await this.store.quarantineAccount(accountId, reason)

    // 3. Immediately Fail-Closed any sibling accounts that were sharing the quarantined proxy slot.
    const peerReason = `Shared proxy slot was quarantined due to account ${result.account.name}: ${reason}`
    for (const peerId of result.affectedAccountIds) {
      const peerPartition = getAccountPartition(peerId)
      const peerSes = this.views.get(peerId)?.session ?? this.deps.fromPartition(peerPartition)
      this.resetRecoveryState(peerId)
      await this.applyFailClosedProxy(peerSes, peerId, peerReason)
      await this.bridgeManager.stop(peerId).catch(() => undefined)
      const peerManaged = this.views.get(peerId)
      if (peerManaged) {
        peerManaged.proxyReady = false
      }
      const updatedPeer = this.store.getAccount(peerId)
      if (updatedPeer) {
        this.onAccountUpdated?.(updatedPeer)
      }
      this.emitIsolationAlert({
        severity: 'warning',
        accountId: peerId,
        code: 'shared_proxy_quarantined',
        message: peerReason,
        detail: {
          sourceAccountId: accountId,
          proxySlotId: result.proxySlot?.id
        },
        timestamp: Date.now()
      })
    }

    // 4. Emit critical alert & updated runtime status.
    this.emitIsolationAlert({
      severity: 'critical',
      accountId,
      code: 'account_quarantined',
      message: `Account quarantined and isolated (Fail-Closed): ${reason}`,
      detail: {
        proxySlotId: result.proxySlot?.id,
        affectedAccountIds: result.affectedAccountIds
      },
      timestamp: Date.now()
    })
    this.emitRuntimeUpdated()
    return result
  }

  async purgeAccountPartition(accountId: string): Promise<void> {
    const partition = getAccountPartition(accountId)
    const ses = this.views.get(accountId)?.session ?? this.deps.fromPartition(partition)

    if (this.splitLayout.primaryAccountId === accountId) {
      this.splitLayout.primaryAccountId = null
    }
    if (this.splitLayout.secondaryAccountId === accountId) {
      this.splitLayout.secondaryAccountId = null
    }

    await this.destroyAccountView(accountId)

    try {
      await ses.closeAllConnections()
    } catch {
      // Ignore connection teardown errors.
    }
    try {
      await ses.clearStorageData?.()
    } catch {
      // Ignore storage clear errors.
    }
    try {
      await ses.clearCache?.()
    } catch {
      // Ignore cache clear errors.
    }

    this.states.delete(accountId)
    this.emitRuntimeUpdated()
  }

  async getNetworkAudit(accountId: string): Promise<NetworkAuditSnapshot> {
    const account = this.store.getAccount(accountId)
    if (!account) throw new Error(`Account not found: ${accountId}`)
    const state = this.getOrCreateState(accountId, account)
    const picked = pickFreshEgress(account, state)
    return {
      accountId,
      partition: getAccountPartition(accountId),
      proxySlotId: account.proxySlotId,
      proxyStatus: state.proxyStatus,
      localBridgeUrl: state.localBridgeUrl,
      relayActive: state.relayActive,
      relayEndpoint: state.relayEndpoint,
      verifiedExitIp: picked.verifiedExitIp,
      verifiedCountry: picked.verifiedCountry,
      latencyMs: picked.latencyMs,
      webrtcPolicy: 'disable_non_proxied_udp',
      quicDisabled: true,
      remoteDnsEnforced: true,
      cdpFingerprintApplied: state.cdpFingerprintApplied,
      bridgeInjected: state.bridgeInjected,
      lastError: state.lastError,
      checkedAt: state.checkedAt
    }
  }

  clearBlockedState(accountId: string): void {
    const account = this.store.getAccount(accountId)
    if (!account || account.health === 'quarantined' || account.health === 'banned') return
    const state = this.getOrCreateState(accountId, account)
    if (
      state.liveState === 'blocked' ||
      state.liveState === 'error' ||
      state.proxyStatus === 'blocked_fail_closed' ||
      state.proxyStatus === 'error'
    ) {
      state.liveState = 'offline'
      state.proxyStatus = account.strictProxyOnly === false ? 'direct' : 'standby'
      state.lastError = undefined
      this.resetRecoveryState(accountId)
      // The previous page may be a Fail-Closed error page; force a fresh navigation on next activation.
      const managed = this.views.get(accountId)
      if (managed) managed.loadedEntryUrl = false
      this.emitRuntimeUpdated()
    }
  }

  async checkAccountCollision(accountId: string): Promise<ExitIpCollisionCheck> {
    const account = this.store.getAccount(accountId)
    if (!account) throw new Error(`Account not found: ${accountId}`)
    const settings = this.store.getSettings()
    const proxyUrl = await this.resolveAccountProxyUrl(account)
    let relayProxyUrl: string | undefined
    if (proxyUrl) {
      try {
        relayProxyUrl = resolveConfiguredRelayProxy(settings.isolation)
      } catch (err) {
        return {
          ok: false,
          reason: 'probe_failed',
          message: err instanceof Error ? err.message : String(err)
        }
      }
    }
    const verification = await this.verifyEgressFn({
      account,
      proxyUrl,
      relayProxyUrl,
      otherAccounts: this.store.listAccounts(),
      enforceExitIpCheck: settings.isolation.enforceExitIpCheck,
      maxAccountsPerProxy: settings.isolation.maxAccountsPerProxy
    })
    if (verification.directExitIp) {
      this.lastDirectExitIp = verification.directExitIp
    }
    if (verification.ok && account.health !== 'quarantined' && account.health !== 'banned') {
      const state = this.getOrCreateState(accountId, account)
      if (verification.probe) {
        state.verifiedExitIp = verification.probe.exitIp
        state.verifiedCountry = verification.probe.country
        state.latencyMs = verification.probe.latencyMs
        state.checkedAt = verification.probe.checkedAt
        const prevFp = account.fingerprint
        const updatedAccount = await this.store
          .updateAccount(account.id, {
            lastVerifiedExitIp: verification.probe.exitIp,
            lastVerifiedCountry: verification.probe.country,
            lastLatencyMs: verification.probe.latencyMs,
            lastVerifiedAt: verification.probe.checkedAt
          })
          .catch(() => undefined)
        if (updatedAccount) {
          const geoChanged =
            prevFp.timezone !== updatedAccount.fingerprint.timezone ||
            prevFp.locale !== updatedAccount.fingerprint.locale ||
            prevFp.acceptLanguage !== updatedAccount.fingerprint.acceptLanguage
          if (geoChanged) {
            const ses = this.deps.fromPartition(getAccountPartition(account.id))
            installSessionHeaderGuard(ses, updatedAccount.fingerprint)
            await this.destroyAccountView(account.id).catch(() => undefined)
          }
          this.onAccountUpdated?.(updatedAccount)
        }
      }
      if (
        state.liveState === 'blocked' ||
        state.liveState === 'error' ||
        state.proxyStatus === 'blocked_fail_closed' ||
        state.proxyStatus === 'error'
      ) {
        state.liveState = 'offline'
        state.proxyStatus = account.strictProxyOnly === false ? 'direct' : 'standby'
        state.lastError = undefined
        this.resetRecoveryState(accountId)
        // Previous page failed while blocked/fail-closed: make the next activation navigate fresh.
        const managed = this.views.get(accountId)
        if (managed) managed.loadedEntryUrl = false
      }
      this.emitRuntimeUpdated()
    }
    return verification.collision
  }

  getAccountRuntimeSnapshot(accountId: string): AccountRuntimeSnapshot {
    const account = this.store.getAccount(accountId)
    const state = this.getOrCreateState(accountId, account)
    const managed = this.views.get(accountId)
    const picked = pickFreshEgress(account, state)
    return {
      accountId,
      liveState: state.liveState,
      isAttached: this.attachedViews.has(accountId),
      isWarm: Boolean(managed && !managed.view.webContents.isDestroyed()),
      url: state.url,
      sessionTitle: state.sessionTitle,
      adapterHealthy: state.adapterHealthy,
      adapterWarning: state.adapterWarning,
      activeTaskId: state.activeTaskId,
      queuedCount: state.queuedCount,
      network: {
        accountId,
        partition: getAccountPartition(accountId),
        proxySlotId: account?.proxySlotId ?? null,
        proxyStatus: state.proxyStatus,
        localBridgeUrl: state.localBridgeUrl,
        relayActive: state.relayActive,
        relayEndpoint: state.relayEndpoint,
        verifiedExitIp: picked.verifiedExitIp,
        verifiedCountry: picked.verifiedCountry,
        latencyMs: picked.latencyMs,
        webrtcPolicy: 'disable_non_proxied_udp',
        quicDisabled: true,
        remoteDnsEnforced: true,
        cdpFingerprintApplied: state.cdpFingerprintApplied,
        bridgeInjected: state.bridgeInjected,
        lastError: state.lastError,
        checkedAt: state.checkedAt
      }
    }
  }

  getRuntimeStatus(): RuntimeStatusSnapshot {
    const accounts = this.store.listAccounts()
    const proxies = this.store.listProxySlots()
    const settings = this.store.getSettings()

    const accountSnapshots: Record<string, AccountRuntimeSnapshot> = {}
    let teamAccounts = 0
    let standaloneAccounts = 0
    for (const account of accounts) {
      if (account.visibility === 'team') teamAccounts += 1
      else standaloneAccounts += 1
      accountSnapshots[account.id] = this.getAccountRuntimeSnapshot(account.id)
    }

    const proxiesQuarantined = proxies.filter((p) => p.status === 'quarantined').length
    const proxiesHealthy = proxies.filter(
      (p) => p.status === 'available' || p.status === 'assigned'
    ).length

    return {
      totalAccounts: accounts.length,
      teamAccounts,
      standaloneAccounts,
      activeViews: this.views.size,
      warmPoolSize: settings.isolation.warmPoolSize,
      proxiesTotal: proxies.length,
      proxiesHealthy,
      proxiesQuarantined,
      mcpRunning: false,
      mcpPort: settings.mcp.port,
      mcpPendingApprovals: 0,
      directExitIp: this.lastDirectExitIp,
      accounts: accountSnapshots
    }
  }

  getAccountWebContents(accountId: string): WebContentsLike | undefined {
    const managed = this.views.get(accountId)
    if (!managed || managed.view.webContents.isDestroyed()) return undefined
    return managed.view.webContents
  }

  updateLiveState(
    accountId: string,
    patch: {
      liveState?: AccountLiveState
      sessionTitle?: string
      url?: string
      adapterHealthy?: boolean
      adapterWarning?: string
      activeTaskId?: string | undefined
      queuedCount?: number
    }
  ): void {
    const state = this.getOrCreateState(accountId)
    if (patch.liveState !== undefined) state.liveState = patch.liveState
    if (patch.sessionTitle !== undefined) state.sessionTitle = patch.sessionTitle
    if (patch.url !== undefined) state.url = patch.url
    if (patch.adapterHealthy !== undefined) {
      state.adapterHealthy = patch.adapterHealthy
      if (patch.adapterHealthy && patch.adapterWarning === undefined) {
        state.adapterWarning = undefined
      }
    }
    if ('adapterWarning' in patch) state.adapterWarning = patch.adapterWarning
    if ('activeTaskId' in patch) state.activeTaskId = patch.activeTaskId
    if (patch.queuedCount !== undefined) state.queuedCount = patch.queuedCount
    this.emitRuntimeUpdated()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const timer of this.prewarmTimers) {
      clearTimeout(timer)
    }
    this.prewarmTimers.clear()
    this.detachAllFromWindow()
    for (const timer of this.recoveryRetries.values()) {
      clearTimeout(timer)
    }
    this.recoveryRetries.clear()
    this.recoveryAttempts.clear()
    const ids = Array.from(this.views.keys())
    for (const id of ids) {
      await this.destroyAccountView(id)
    }
    await this.bridgeManager.closeAll()
  }

  // ---------------------------------------------------------------------------
  // Internal preparation, Fail-Closed proxy enforcement, and warm-pool LRU
  // ---------------------------------------------------------------------------

  private async prepareAccountView(
    account: MuseAccount,
    loadMuse: boolean,
    opts?: PrepareAccountOptions
  ): Promise<AccountRuntimeSnapshot> {
    const inflight = this.preparing.get(account.id)
    if (inflight) return inflight

    const run = this.doPrepareAccountView(account, loadMuse, opts).finally(() => {
      this.preparing.delete(account.id)
    })
    this.preparing.set(account.id, run)
    return run
  }

  private async doPrepareAccountView(
    account: MuseAccount,
    loadMuse: boolean,
    opts?: PrepareAccountOptions
  ): Promise<AccountRuntimeSnapshot> {
    const partition = getAccountPartition(account.id)
    const ses = this.deps.fromPartition(partition)
    const state = this.getOrCreateState(account.id, account)
    const wantBridge = canInjectMuseBridge(account)

    // Ensure session header guard is installed (single unified onBeforeSendHeaders listener).
    installSessionHeaderGuard(ses, account.fingerprint)

    // Recreate view if missing, destroyed, or if preload injection policy changed (team <-> standalone).
    let managed = this.views.get(account.id)
    if (managed && (managed.view.webContents.isDestroyed() || managed.bridgeInjected !== wantBridge)) {
      await this.destroyAccountView(account.id)
      managed = undefined
    }

    // Check quarantine / banned health BEFORE allowing any network traffic.
    if (account.health === 'quarantined' || account.health === 'banned') {
      const reason = account.quarantinedReason ?? `Account status is ${account.health}`
      await this.applyFailClosedProxy(ses, account.id, reason)
      this.emitIsolationAlert({
        severity: 'critical',
        accountId: account.id,
        code: 'account_quarantined',
        message: reason,
        timestamp: Date.now()
      })
      return this.getAccountRuntimeSnapshot(account.id)
    }

    const settings = this.store.getSettings()
    const assignedSlot = account.proxySlotId
      ? this.store.getProxySlot(account.proxySlotId)
      : undefined
    const proxyConfigKey = buildManagedProxyKey(account, assignedSlot, settings.isolation)
    const assignedSlotHealthy =
      !account.proxySlotId ||
      (assignedSlot !== undefined &&
        assignedSlot.status !== 'quarantined' &&
        assignedSlot.status !== 'error')

    // Fast-path: reuse already-verified warm view without resetting proxy,
    // dropping active connections, or re-probing egress on every UI re-activation.
    if (
      !opts?.skipFastPath &&
      managed &&
      !managed.view.webContents.isDestroyed() &&
      managed.bridgeInjected === wantBridge &&
      managed.proxyReady &&
      managed.proxyConfigKey === proxyConfigKey &&
      assignedSlotHealthy &&
      state.proxyStatus !== 'blocked_fail_closed' &&
      state.proxyStatus !== 'error' &&
      state.liveState !== 'blocked'
    ) {
      managed.lastActiveAt = Date.now()
      managed.view.webContents.setBackgroundThrottling?.(!account.pinned)
      this.syncAttachedViews()
      const shouldNavigate = loadMuse && (opts?.forceReload || !managed.loadedEntryUrl)
      if (shouldNavigate && !managed.view.webContents.isDestroyed()) {
        managed.loadedEntryUrl = true
        const targetUrl = opts?.forceReload ? this.resolveReloadUrl(state.url, managed) : MUSE_ENTRY_URL
        try {
          await managed.view.webContents.loadURL(targetUrl)
          if (!managed.view.webContents.isDestroyed()) {
            state.url = managed.view.webContents.getURL() || targetUrl
          }
          this.markAccountLoadSucceeded(account.id)
        } catch (err) {
          const errCode = (err as { errno?: number } | null)?.errno
          const errMessage = err instanceof Error ? err.message : String(err)
          if (errCode !== -3 && !errMessage.includes('ERR_ABORTED')) {
            state.lastError = errMessage
            state.liveState = 'error'
            managed.loadedEntryUrl = false
            this.scheduleRecoveryRetry(account.id)
          }
        }
      } else if (state.liveState === 'connecting') {
        state.liveState = 'idle'
      }
      return this.getAccountRuntimeSnapshot(account.id)
    }

    // Step 1: Lock partition into BLOCKING_PROXY_RULE until proxy + egress verification succeed.
    state.liveState = 'connecting'
    state.checkedAt = Date.now()
    if (account.strictProxyOnly) {
      await ses.setProxy({
        mode: 'fixed_servers',
        proxyRules: BLOCKING_PROXY_RULE,
        proxyBypassRules: ''
      })
      await ses.closeAllConnections().catch(() => undefined)
    }

    // Step 2: Resolve assigned proxy slot & credentials.
    let proxyUrl: string | undefined
    try {
      proxyUrl = await this.resolveAccountProxyUrl(account)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      await this.applyFailClosedProxy(ses, account.id, message)
      this.emitIsolationAlert({
        severity: 'critical',
        accountId: account.id,
        code: 'proxy_fail_closed',
        message,
        timestamp: Date.now()
      })
      return this.getAccountRuntimeSnapshot(account.id)
    }

    if (account.strictProxyOnly && !proxyUrl) {
      const message = 'Strict proxy mode enabled: assign a healthy proxy slot before loading muse.ai'
      await this.applyFailClosedProxy(ses, account.id, message)
      this.emitIsolationAlert({
        severity: 'critical',
        accountId: account.id,
        code: 'proxy_fail_closed',
        message,
        timestamp: Date.now()
      })
      return this.getAccountRuntimeSnapshot(account.id)
    }

    // Step 2b: Resolve Mainland China upstream relay proxy if enabled (Fail-Closed on invalid config).
    let relayProxyUrl: string | undefined
    if (proxyUrl) {
      try {
        relayProxyUrl = resolveConfiguredRelayProxy(settings.isolation)
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        await this.applyFailClosedProxy(ses, account.id, message)
        this.emitIsolationAlert({
          severity: 'critical',
          accountId: account.id,
          code: 'proxy_fail_closed',
          message,
          timestamp: Date.now()
        })
        return this.getAccountRuntimeSnapshot(account.id)
      }
    }

    // Step 3: Pre-launch egress & exit-IP collision verification.
    if (proxyUrl && (settings.isolation.preLaunchProxyCheck || settings.isolation.enforceExitIpCheck)) {
      const verification = await this.verifyEgressFn({
        account,
        proxyUrl,
        relayProxyUrl,
        otherAccounts: this.store.listAccounts(),
        enforceExitIpCheck: settings.isolation.enforceExitIpCheck,
        maxAccountsPerProxy: settings.isolation.maxAccountsPerProxy
      })
      if (verification.directExitIp) {
        this.lastDirectExitIp = verification.directExitIp
      }
      if (!verification.ok) {
        const reason = verification.error ?? 'Pre-launch proxy egress check failed'
        await this.applyFailClosedProxy(ses, account.id, reason)
        const alertCode: IsolationAlertEvent['code'] =
          verification.collision.reason === 'matches_direct_ip'
            ? 'direct_ip_leak_blocked'
            : verification.collision.reason === 'collides_with_account'
              ? 'exit_ip_collision'
              : 'proxy_fail_closed'
        this.emitIsolationAlert({
          severity: 'critical',
          accountId: account.id,
          code: alertCode,
          message: reason,
          detail: {
            exitIp: verification.collision.exitIp,
            directExitIp: verification.collision.directExitIp,
            collidingAccountId: verification.collision.collidingAccountId
          },
          timestamp: Date.now()
        })
        // Transient egress/probe failures (network down, proxy port closed, timeout) recover
        // automatically with exponential backoff; IP collisions/leaks need user action.
        if (verification.collision.reason === 'probe_failed') {
          this.scheduleRecoveryRetry(account.id)
        }
        return this.getAccountRuntimeSnapshot(account.id)
      }

      if (verification.probe) {
        state.verifiedExitIp = verification.probe.exitIp
        state.verifiedCountry = verification.probe.country
        state.latencyMs = verification.probe.latencyMs
        state.checkedAt = verification.probe.checkedAt
        const prevFp = account.fingerprint
        const updatedAccount = await this.store
          .updateAccount(account.id, {
            lastVerifiedExitIp: verification.probe.exitIp,
            lastVerifiedCountry: verification.probe.country,
            lastLatencyMs: verification.probe.latencyMs,
            lastVerifiedAt: verification.probe.checkedAt
          })
          .catch(() => undefined)
        if (account.proxySlotId) {
          await this.store
            .updateProxySlot(account.proxySlotId, {
              lastExitIp: verification.probe.exitIp,
              lastCountry: verification.probe.country,
              lastLatencyMs: verification.probe.latencyMs,
              lastCheckedAt: verification.probe.checkedAt,
              lastError: undefined
            })
            .catch(() => undefined)
        }
        if (updatedAccount) {
          account = updatedAccount
          const geoChanged =
            prevFp.timezone !== account.fingerprint.timezone ||
            prevFp.locale !== account.fingerprint.locale ||
            prevFp.acceptLanguage !== account.fingerprint.acceptLanguage
          if (geoChanged) {
            installSessionHeaderGuard(ses, account.fingerprint)
            if (managed) {
              await this.destroyAccountView(account.id).catch(() => undefined)
              managed = undefined
            }
          }
          this.onAccountUpdated?.(updatedAccount)
        }
      }
    }

    // Step 4: Start per-account loopback proxy bridge (or set direct mode if explicitly allowed).
    if (proxyUrl) {
      try {
        const localBridgeUrl = await this.bridgeManager.start(account.id, proxyUrl, {
          relayProxyUrl,
          onBridgeError: (failedAccountId, err) => {
            void this.handleBridgeCrash(failedAccountId, err)
          }
        })
        await ses.setProxy({
          mode: 'fixed_servers',
          proxyRules: localBridgeUrl,
          proxyBypassRules: ''
        })
        const effectiveRelay = resolveChainedRelayUrl(proxyUrl, relayProxyUrl)
        state.proxyStatus = 'connected'
        state.localBridgeUrl = localBridgeUrl
        state.relayActive = Boolean(effectiveRelay)
        state.relayEndpoint = effectiveRelay ? sanitizeProxyEndpoint(effectiveRelay) : undefined
        state.lastError = undefined
      } catch (err) {
        const message = `Failed to start local proxy bridge: ${err instanceof Error ? err.message : String(err)}`
        await this.applyFailClosedProxy(ses, account.id, message)
        this.emitIsolationAlert({
          severity: 'critical',
          accountId: account.id,
          code: 'proxy_fail_closed',
          message,
          timestamp: Date.now()
        })
        this.scheduleRecoveryRetry(account.id)
        return this.getAccountRuntimeSnapshot(account.id)
      }
    } else {
      // Only reachable when strictProxyOnly === false.
      await this.bridgeManager.stop(account.id).catch(() => undefined)
      await ses.setProxy({ mode: 'direct' })
      state.proxyStatus = 'direct'
      state.localBridgeUrl = undefined
      state.relayActive = false
      state.relayEndpoint = undefined
      state.lastError = undefined
    }

    // Step 5: Create WebContentsView with strict VisibilityGuard preload gating.
    if (!managed) {
      const preloadPath = wantBridge ? this.teamPreloadPath : undefined
      const view = this.deps.createView({
        account,
        partition,
        preloadPath
      })

      // Disable non-proxied WebRTC UDP to prevent local LAN/WAN IP leaks.
      view.webContents.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp')

      // Confine Muse & OAuth popups strictly to this account's partition & UA.
      attachOAuthPopupGuard(view.webContents, {
        partition,
        fingerprint: account.fingerprint,
        openExternal: this.deps.openExternal
      })

      // Electron 35 WebContentsView has no committed renderer frame until an initial document loads.
      // Bootstrapping local `about:blank` (zero network traffic) before CDP attach prevents
      // `debugger.sendCommand('Page.enable')` from hanging indefinitely.
      if (!view.webContents.isDestroyed()) {
        await view.webContents.loadURL('about:blank').catch(() => undefined)
      }

      // Apply frozen CDP fingerprint (timezone, locale, UA + Client Hints, deterministic micro-noise).
      const fpRes = await applyFingerprintViaCdp(view.webContents, account.fingerprint)

      managed = {
        accountId: account.id,
        partition,
        view,
        session: ses,
        bridgeInjected: wantBridge,
        cdpFingerprintApplied: fpRes.applied,
        proxyReady: true,
        proxyConfigKey,
        loadedEntryUrl: false,
        lastActiveAt: Date.now()
      }
      this.views.set(account.id, managed)
      state.bridgeInjected = wantBridge
      state.cdpFingerprintApplied = fpRes.applied

      this.wireWebContentsEvents(account.id, view.webContents, wantBridge)
    } else {
      managed.proxyReady = true
      managed.proxyConfigKey = proxyConfigKey
      managed.lastActiveAt = Date.now()
    }

    // Keep pinned accounts unthrottled in the background; unpinned warm views use Chromium defaults.
    managed.view.webContents.setBackgroundThrottling?.(!account.pinned)

    // Attach the view immediately before awaiting `loadURL(MUSE_ENTRY_URL)` so Chromium
    // renders progressively instead of keeping the user stuck on a static placeholder.
    this.syncAttachedViews()
    this.emitRuntimeUpdated()

    // Step 6: Load https://muse.ai ONLY after proxyReady + verification pass.
    const shouldLoad = loadMuse && (opts?.forceReload || !managed.loadedEntryUrl)
    if (shouldLoad && !managed.view.webContents.isDestroyed()) {
      managed.loadedEntryUrl = true
      const targetUrl = opts?.forceReload ? this.resolveReloadUrl(state.url, managed) : MUSE_ENTRY_URL
      try {
        await managed.view.webContents.loadURL(targetUrl)
        if (!managed.view.webContents.isDestroyed()) {
          state.url = managed.view.webContents.getURL() || targetUrl
        }
        this.markAccountLoadSucceeded(account.id)
      } catch (err) {
        // Ignore benign ERR_ABORTED (-3) caused by normal site redirects (e.g. muse.ai -> auth.muse.ai).
        const errCode = (err as { errno?: number } | null)?.errno
        const errMessage = err instanceof Error ? err.message : String(err)
        if (errCode !== -3 && !errMessage.includes('ERR_ABORTED')) {
          state.lastError = errMessage
          state.liveState = 'error'
          managed.loadedEntryUrl = false
          this.scheduleRecoveryRetry(account.id)
        }
      }
    } else if (!opts?.forceReload && state.liveState === 'connecting') {
      state.liveState = 'idle'
    }

    return this.getAccountRuntimeSnapshot(account.id)
  }

  private wireWebContentsEvents(
    accountId: string,
    webContents: WebContentsLike,
    isTeam: boolean
  ): void {
    // A site `beforeunload` handler must never silently veto user-triggered reloads/navigation
    // (otherwise the refresh button appears to do nothing forever).
    webContents.on('will-prevent-unload', (event: unknown) => {
      const evt = event as { preventDefault?: () => void } | null | undefined
      evt?.preventDefault?.()
    })

    // `did-finish-load` also fires after a failed main-frame navigation (Chromium error page),
    // so success state is only finalized by `did-navigate` (which never fires for error pages).
    webContents.on('did-finish-load', () => {
      if (webContents.isDestroyed()) return
      const state = this.getOrCreateState(accountId)
      if (isWebUrl(webContents.getURL())) {
        state.url = webContents.getURL()
      }
      const title = webContents.getTitle()
      if (title) state.sessionTitle = title
      if (isTeam) {
        this.onTeamViewLoaded?.(accountId, webContents)
      }
      this.onViewLoaded?.(accountId, webContents)
      this.emitRuntimeUpdated()
    })

    const handleNavigation = (_event: unknown, nextUrl: unknown): void => {
      if (webContents.isDestroyed()) return
      const resolvedUrl =
        typeof nextUrl === 'string' && nextUrl ? nextUrl : webContents.getURL() || ''
      if (!resolvedUrl) return
      const state = this.getOrCreateState(accountId)
      if (isWebUrl(resolvedUrl)) {
        // A real page committed: clear previous load errors and recover to `idle`.
        state.url = resolvedUrl
        state.lastError = undefined
        if (state.liveState === 'connecting' || state.liveState === 'error') {
          state.liveState = 'idle'
        }
        this.markAccountLoadSucceeded(accountId)
        this.emitRuntimeUpdated()
      }
      this.onViewNavigated?.(accountId, webContents, resolvedUrl)
    }

    webContents.on('did-navigate', handleNavigation)
    webContents.on('did-navigate-in-page', handleNavigation)

    webContents.on('page-title-updated', (_event: unknown, title: unknown) => {
      if (typeof title === 'string' && title.trim()) {
        const state = this.getOrCreateState(accountId)
        state.sessionTitle = title.trim()
        this.emitRuntimeUpdated()
      }
    })

    webContents.on(
      'did-fail-load',
      (
        _event: unknown,
        errorCode: unknown,
        errorDescription: unknown,
        _validatedURL: unknown,
        isMainFrame: unknown
      ) => {
        // Ignore benign aborted navigations (-3) and non-main-frame resource/iframe errors.
        if (errorCode === -3 || isMainFrame === false) return
        const state = this.getOrCreateState(accountId)
        state.lastError =
          typeof errorDescription === 'string' && errorDescription
            ? errorDescription
            : `Failed to load page (${String(errorCode)})`
        if (state.liveState !== 'blocked') {
          state.liveState = 'error'
        }
        const managed = this.views.get(accountId)
        if (managed) {
          managed.loadedEntryUrl = false
        }
        this.scheduleRecoveryRetry(accountId)
        this.emitRuntimeUpdated()
      }
    )
  }

  // ---------------------------------------------------------------------------
  // Reload targeting, load-success reconciliation, and automatic recovery retries
  // ---------------------------------------------------------------------------

  /** Pick the URL to re-open on reload: current page, last known web URL, or the Muse entry URL. */
  private resolveReloadUrl(lastKnownUrl: string | undefined, managed: ManagedAccountView): string {
    const current = managed.view.webContents.getURL()
    if (isWebUrl(current) && !current.startsWith('chrome-error')) return current
    if (isWebUrl(lastKnownUrl) && !lastKnownUrl.startsWith('chrome-error')) return lastKnownUrl
    return MUSE_ENTRY_URL
  }

  private markAccountLoadSucceeded(accountId: string): void {
    const managed = this.views.get(accountId)
    if (managed) managed.loadedEntryUrl = true
    const state = this.states.get(accountId)
    if (state) {
      state.lastError = undefined
      if (
        state.liveState === 'connecting' ||
        state.liveState === 'error' ||
        state.liveState === 'offline'
      ) {
        state.liveState = 'idle'
      }
    }
    this.resetRecoveryState(accountId)
  }

  private cancelRecoveryTimer(accountId: string): void {
    const timer = this.recoveryRetries.get(accountId)
    if (timer) {
      clearTimeout(timer)
      this.recoveryRetries.delete(accountId)
    }
  }

  private resetRecoveryState(accountId: string): void {
    this.cancelRecoveryTimer(accountId)
    this.recoveryAttempts.delete(accountId)
  }

  /**
   * Schedule an automatic reload/verification retry with exponential backoff (3s → 30s, +jitter).
   * The retry stops as soon as a page load succeeds, the view is destroyed, or the account is quarantined.
   */
  private scheduleRecoveryRetry(accountId: string): void {
    const account = this.store.getAccount(accountId)
    if (!account || account.health === 'quarantined' || account.health === 'banned') return
    if (this.recoveryRetries.has(accountId)) return

    const attempt = (this.recoveryAttempts.get(accountId) ?? 0) + 1
    this.recoveryAttempts.set(accountId, attempt)
    const backoff = Math.min(
      RECOVERY_RETRY_MAX_MS,
      RECOVERY_RETRY_BASE_MS * 2 ** Math.min(attempt - 1, 4)
    )
    const delay = backoff + Math.floor(Math.random() * Math.min(600, backoff))
    const timer = setTimeout(() => {
      if (this.recoveryRetries.get(accountId) !== timer) return
      this.recoveryRetries.delete(accountId)
      void this.runRecoveryAttempt(accountId)
    }, delay)
    timer.unref?.()
    this.recoveryRetries.set(accountId, timer)
  }

  private async runRecoveryAttempt(accountId: string): Promise<void> {
    const account = this.store.getAccount(accountId)
    if (!account || account.health === 'quarantined' || account.health === 'banned') {
      this.resetRecoveryState(accountId)
      return
    }
    try {
      await this.reloadAccount(accountId)
    } catch {
      // Unexpected error: keep backing off instead of giving up silently.
    }
    const state = this.states.get(accountId)
    const busyStates: AccountLiveState[] = ['idle', 'streaming', 'waiting_approval', 'connecting']
    if (
      state &&
      !busyStates.includes(state.liveState) &&
      !this.recoveryRetries.has(accountId) &&
      !this.preparing.has(accountId)
    ) {
      this.scheduleRecoveryRetry(accountId)
    }
  }

  private async handleBridgeCrash(accountId: string, err: Error): Promise<void> {
    const partition = getAccountPartition(accountId)
    const ses = this.views.get(accountId)?.session ?? this.deps.fromPartition(partition)
    const reason = `Local proxy bridge crashed (Fail-Closed activated): ${err.message}`
    const managed = this.views.get(accountId)
    if (managed) {
      managed.proxyReady = false
    }
    await this.applyFailClosedProxy(ses, accountId, reason)
    this.emitIsolationAlert({
      severity: 'critical',
      accountId,
      code: 'proxy_fail_closed',
      message: reason,
      timestamp: Date.now()
    })
    // Auto-rebuild the bridge + session proxy in the background (bounded backoff).
    this.scheduleRecoveryRetry(accountId)
    this.emitRuntimeUpdated()
  }

  private async applyFailClosedProxy(
    ses: SessionLike,
    accountId: string,
    reason: string
  ): Promise<void> {
    try {
      await ses.setProxy({
        mode: 'fixed_servers',
        proxyRules: BLOCKING_PROXY_RULE,
        proxyBypassRules: ''
      })
    } catch {
      // Ignore proxy update errors on torn-down sessions.
    }
    try {
      await ses.closeAllConnections()
    } catch {
      // Ignore closeAllConnections errors.
    }

    const state = this.getOrCreateState(accountId)
    state.proxyStatus = 'blocked_fail_closed'
    state.localBridgeUrl = undefined
    state.relayActive = undefined
    state.relayEndpoint = undefined
    state.liveState = 'blocked'
    state.lastError = reason
    state.checkedAt = Date.now()
    // A blocked session points at the blackhole proxy; force the next activation/recovery
    // through the full prepare path so the session proxy is rebuilt before any navigation.
    const managed = this.views.get(accountId)
    if (managed) {
      managed.proxyReady = false
    }
  }

  private async resolveAccountProxyUrl(account: MuseAccount): Promise<string | undefined> {
    const slot = account.proxySlotId ? this.store.getProxySlot(account.proxySlotId) : undefined
    if (this.customResolveProxyUrl) {
      return this.customResolveProxyUrl(account, slot)
    }

    if (!account.proxySlotId) {
      return undefined
    }
    if (!slot) {
      throw new Error(`Assigned proxy slot not found: ${account.proxySlotId}`)
    }
    if (slot.status === 'quarantined') {
      throw new Error(`Assigned proxy slot ${slot.id} is quarantined and blocked from use`)
    }
    if (slot.status === 'error') {
      throw new Error(`Assigned proxy slot ${slot.id} is in error state`)
    }

    let password: string | undefined
    if (slot.hasPassword) {
      if (!slot.secretRef || !this.secretStore) {
        throw new Error(`Encrypted proxy password unavailable for slot ${slot.id}`)
      }
      const rawSecret = await this.secretStore.getSecret(slot.secretRef)
      if (rawSecret === null) {
        throw new Error(`Missing encrypted proxy credential for slot ${slot.id}`)
      }
      const trimmed = rawSecret.trim()
      if (trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed) as { password?: string; url?: string }
          if (parsed.url) {
            const normalized = normalizeProxyUrl(parsed.url)
            if (!normalized) throw new Error(`Invalid stored proxy URL for slot ${slot.id}`)
            return normalized
          }
          password = parsed.password
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Invalid stored proxy URL')) throw err
          password = rawSecret
        }
      } else {
        password = rawSecret
      }
    }

    const built = buildProxyUrl({
      scheme: slot.scheme,
      host: slot.host,
      port: slot.port,
      username: slot.username,
      password
    })
    const normalized = normalizeProxyUrl(built)
    if (!normalized) {
      throw new Error(`Assigned proxy slot ${slot.id} produced an invalid proxy URL`)
    }
    return normalized
  }

  private shouldKeepPinnedWarm(account: MuseAccount): boolean {
    if (!account.pinned) return false
    if (account.health !== 'active') return false
    if (!account.strictProxyOnly) return true
    if (!account.proxySlotId) return false
    const slot = this.store.getProxySlot(account.proxySlotId)
    return Boolean(slot && slot.status !== 'quarantined' && slot.status !== 'error')
  }

  private async warmPinnedAccount(accountId: string): Promise<void> {
    if (this.disposed) return
    const account = this.store.getAccount(accountId)
    if (!account || !this.shouldKeepPinnedWarm(account)) return
    const existing = this.views.get(accountId)
    if (existing && !existing.view.webContents.isDestroyed()) {
      existing.view.webContents.setBackgroundThrottling?.(false)
      existing.lastActiveAt = Date.now()
      return
    }
    try {
      await this.prepareAccountView(account, true)
    } catch {
      return
    }
    const managed = this.views.get(accountId)
    if (managed && !managed.view.webContents.isDestroyed()) {
      managed.view.webContents.setBackgroundThrottling?.(false)
    }
    this.syncAttachedViews()
    await this.evictWarmPoolIfNeeded()
  }

  private async evictWarmPoolIfNeeded(): Promise<void> {
    const maxWarm = Math.max(1, this.store.getSettings().isolation.warmPoolSize)
    if (this.views.size <= maxWarm) return

    const candidates: ManagedAccountView[] = []
    for (const managed of this.views.values()) {
      if (this.attachedViews.has(managed.accountId)) continue
      const account = this.store.getAccount(managed.accountId)
      if (account?.pinned) continue
      const state = this.states.get(managed.accountId)
      if (state?.activeTaskId || state?.liveState === 'streaming') continue
      candidates.push(managed)
    }

    candidates.sort((a, b) => a.lastActiveAt - b.lastActiveAt)

    let excess = this.views.size - maxWarm
    for (const victim of candidates) {
      if (excess <= 0) break
      await this.destroyAccountView(victim.accountId)
      excess -= 1
    }
  }

  private syncAttachedViews(): void {
    const win = this.hostWindow
    if (!win || win.isDestroyed()) return

    // Renderer hid all native views (other route / modal open): never re-attach in the background.
    if (this.viewsHidden) {
      this.detachAllFromWindow()
      return
    }

    const desired = new Set<string>()
    if (this.splitLayout.primaryAccountId && this.views.has(this.splitLayout.primaryAccountId)) {
      desired.add(this.splitLayout.primaryAccountId)
    }
    if (
      this.splitLayout.enabled &&
      this.splitLayout.secondaryAccountId &&
      this.views.has(this.splitLayout.secondaryAccountId)
    ) {
      desired.add(this.splitLayout.secondaryAccountId)
    }

    for (const attachedId of Array.from(this.attachedViews)) {
      if (!desired.has(attachedId)) {
        const managed = this.views.get(attachedId)
        if (managed) {
          this.detachViewFromWindow(attachedId, managed.view)
        } else {
          this.attachedViews.delete(attachedId)
        }
      }
    }

    for (const targetId of desired) {
      const managed = this.views.get(targetId)
      if (!managed) continue
      if (!this.attachedViews.has(targetId)) {
        try {
          win.contentView.addChildView(managed.view)
          managed.view.setVisible?.(true)
          this.attachedViews.add(targetId)
        } catch {
          // Ignore addChildView errors if host window is closing.
        }
      }
    }

    this.applyCurrentBounds()
  }

  private applyCurrentBounds(): void {
    const primaryId = this.splitLayout.primaryAccountId
    const secondaryId = this.splitLayout.enabled ? this.splitLayout.secondaryAccountId : null

    if (primaryId && this.attachedViews.has(primaryId) && this.currentBounds.primary) {
      const primary = this.views.get(primaryId)
      primary?.view.setBounds(this.currentBounds.primary)
    }
    if (secondaryId && this.attachedViews.has(secondaryId) && this.currentBounds.secondary) {
      const secondary = this.views.get(secondaryId)
      secondary?.view.setBounds(this.currentBounds.secondary)
    }
  }

  private detachViewFromWindow(accountId: string, view: WebContentsViewLike): void {
    if (!this.attachedViews.has(accountId)) return
    this.attachedViews.delete(accountId)
    const win = this.hostWindow
    if (!win || win.isDestroyed()) return
    try {
      view.setVisible?.(false)
      win.contentView.removeChildView(view)
    } catch {
      // Ignore removeChildView errors.
    }
  }

  private detachAllFromWindow(): void {
    for (const accountId of Array.from(this.attachedViews)) {
      const managed = this.views.get(accountId)
      if (managed) {
        this.detachViewFromWindow(accountId, managed.view)
      } else {
        this.attachedViews.delete(accountId)
      }
    }
  }

  private getOrCreateState(accountId: string, account?: MuseAccount): AccountRuntimeState {
    let state = this.states.get(accountId)
    if (!state) {
      state = createInitialAccountState(account ?? this.store.getAccount(accountId))
      this.states.set(accountId, state)
    }
    return state
  }

  private emitRuntimeUpdated(): void {
    this.onRuntimeUpdated?.(this.getRuntimeStatus())
  }

  private emitIsolationAlert(alert: IsolationAlertEvent): void {
    this.onIsolationAlert?.(alert)
  }
}
