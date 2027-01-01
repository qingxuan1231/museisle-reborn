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
import { session as electronSession, nativeTheme, WebContentsView } from 'electron'
import type { AccountDownloadProgress, AccountDownloadState, IsolationAlertEvent } from '@shared/ipc'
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
import {
  applyFingerprintViaCdp,
  detachFingerprintDebugger,
  setFocusEmulationViaCdp,
  dispatchWindowFocusEventViaCdp
} from './fingerprintProfile'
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
  DownloadItemLike,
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
  /** Live progress for files downloaded from inside an account's Muse view. */
  onDownloadProgress?: (progress: AccountDownloadProgress) => void
  /** Read-only notification fired when any account view navigates (including SPA in-page routes). */
  onViewNavigated?: (accountId: string, webContents: WebContentsLike, url: string) => void
  onViewDestroyed?: (accountId: string, webContentsId?: number) => void
}

interface TrackedNetworkDownload {
  id: string
  accountId: string
  requestId: string
  url: string
  fileName: string
  mimeType: string
  receivedBytes: number
  totalBytes: number
  startedAt: number
  lastSampleAt: number
  lastSampleBytes: number
  bytesPerSecond: number
  lastEmitAt: number
  finished: boolean
  /** Wait for this many bytes before showing UI (avoids flashing on tiny unknown-length API calls). */
  announceAfterBytes: number
  announced: boolean
}

interface ProvisionalDomDownload {
  id: string
  fileName: string
  startedAt: number
  lastSeenAt: number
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
  focusEmulationActive?: boolean
  /** CDP-observed page-driven file transfers keyed by network requestId. */
  networkDownloads?: Map<string, TrackedNetworkDownload>
  networkDownloadWired?: boolean
  /** Instant placeholder driven by Muse's visible "下载中……" button until a real transfer appears. */
  domDownload?: ProvisionalDomDownload
}

interface PrepareAccountOptions {
  /** Navigate to the Muse entry URL even when the view had already loaded it before. */
  forceReload?: boolean
  /** Bypass the warm-view fast path (used by explicit reload / recovery retries). */
  skipFastPath?: boolean
}

const RECOVERY_RETRY_BASE_MS = 3_000
const RECOVERY_RETRY_MAX_MS = 30_000
// Periodically re-fetch each bound port's real exit IP/country/latency so long-running accounts
// don't stay on stale cached exit IPs (and recover automatically after upstream port/IP changes).
const EGRESS_REFRESH_INTERVAL_MS = 120_000

// Muse's React error boundary ("發生錯誤") can stay stuck after the network recovers because it
// renders no retry control. Watch attached idle views for the exact boundary title and reload
// that view automatically once the proxy is healthy again (with cooldown backoff).
const PAGE_ERROR_WATCH_INTERVAL_MS = 3_000
const PAGE_ERROR_RELOAD_COOLDOWN_MS = 25_000
const PAGE_ERROR_MAX_RELOAD_COOLDOWN_MS = 120_000
const PAGE_ERROR_BOUNDARY_SCRIPT = `(function () {
  try {
    var targets = ['發生錯誤', '发生错误', 'An error occurred', 'Something went wrong'];
    function isVisible(el) {
      if (!el) return false;
      var r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      var s = window.getComputedStyle(el);
      return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
    }
    function scanRoot(root) {
      if (!root) return false;
      // 1) Exact visible text nodes (covers leaves next to icons / nested wrappers).
      try {
        var ownerDoc = root.nodeType === 9 ? root : (root.ownerDocument || document);
        var walker = ownerDoc.createTreeWalker(root, 4, null);
        var node;
        while ((node = walker.nextNode())) {
          var txt = String(node.nodeValue || '').replace(/\\s+/g, ' ').trim();
          if (!txt || targets.indexOf(txt) === -1) continue;
          if (isVisible(node.parentElement)) return true;
        }
      } catch (e) {}
      if (!root.querySelectorAll) return false;
      // 2) Leaf elements whose trimmed textContent matches.
      var els = root.querySelectorAll('div,span,p,h1,h2,h3,h4,h5,h6,strong,button');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (el.children && el.children.length > 0) continue;
        var t = String(el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (t && targets.indexOf(t) !== -1 && isVisible(el)) return true;
      }
      // 3) Recurse into open shadow roots and same-origin iframes.
      var all = root.querySelectorAll('*');
      for (var j = 0; j < all.length; j++) {
        var child = all[j];
        if (child.shadowRoot && scanRoot(child.shadowRoot)) return true;
        if (child.tagName === 'IFRAME') {
          try {
            var doc = child.contentDocument;
            if (doc && doc.documentElement && scanRoot(doc)) return true;
          } catch (e2) {}
        }
      }
      return false;
    }
    if (!document.documentElement) return false;
    return scanRoot(document.documentElement);
  } catch (err) {
    return false;
  }
})()`

const PAGE_BLANK_SCRIPT = `(function () {
  try {
    if (!document.body) return true;
    var text = String(document.body.innerText || '').replace(/\\s+/g, '');
    if (text.length > 0) return false;
    var media = document.body.querySelectorAll('img,video,canvas');
    for (var i = 0; i < media.length; i++) {
      var el = media[i];
      var r = el.getBoundingClientRect();
      if (r.width >= 24 && r.height >= 24) return false;
    }
    return true;
  } catch (err) {
    return false;
  }
})()`

// Muse previews fetch the file into memory first, flipping their button to "下载中……", and
// only hand a Blob to Electron's download pipeline at the very end. Poll the visible download
// button read-only so the app's progress strip appears the moment the user clicks, not when the
// save dialog opens. This never injects or persists any script inside the page.
const PAGE_DOWNLOAD_WATCH_INTERVAL_MS = 650
const PAGE_DOWNLOAD_LINGER_MS = 1_800
const PREPARE_TIMEOUT_MS = 45_000
const CONNECTING_WATCHDOG_MS = 35_000
const PAGE_DOWNLOAD_WATCH_SCRIPT = `(function () {
  try {
    function isVisible(el) {
      if (!el) return false;
      var r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) return false;
      var s = window.getComputedStyle(el);
      return s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) !== 0;
    }
    function normalize(value) {
      return String(value || '').replace(/\\s+/g, ' ').trim();
    }
    function findFileName(el) {
      var node = el;
      for (var depth = 0; node && depth < 9; depth++, node = node.parentElement) {
        var attr = node.getAttribute
          ? (node.getAttribute('title') || node.getAttribute('download') || node.getAttribute('aria-label') || '')
          : '';
        var txt = normalize(attr + ' ' + (node.innerText || node.textContent || ''));
        var m = txt.match(/[^\\s/\\\\<>:"|?*]+\\.(?:zip|rar|7z|tar|gz|tgz|pdf|csv|xlsx?|docx?|pptx?|txt|json|mp4|mov|png|jpe?g|webp)/i);
        if (m && m[0]) return m[0];
      }
      return '';
    }
    function scanRoot(root) {
      if (!root || !root.querySelectorAll) return null;
      var els = root.querySelectorAll('button,[role="button"],a');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (!isVisible(el)) continue;
        var t = normalize(el.innerText || el.textContent);
        if (!t || t.length > 28) continue;
        if (/^(下载中|正在下载|Downloading)/i.test(t)) {
          return { active: true, fileName: findFileName(el) };
        }
      }
      var all = root.querySelectorAll('*');
      for (var j = 0; j < all.length; j++) {
        var child = all[j];
        if (child.shadowRoot) {
          var shadowHit = scanRoot(child.shadowRoot);
          if (shadowHit) return shadowHit;
        }
        if (child.tagName === 'IFRAME') {
          try {
            var doc = child.contentDocument;
            if (doc && doc.documentElement) {
              var frameHit = scanRoot(doc);
              if (frameHit) return frameHit;
            }
          } catch (e2) {}
        }
      }
      return null;
    }
    if (!document.documentElement) return { active: false, fileName: '' };
    return scanRoot(document.documentElement) || { active: false, fileName: '' };
  } catch (err) {
    return { active: false, fileName: '' };
  }
})()`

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
  private readonly onDownloadProgress?: (progress: AccountDownloadProgress) => void

  private hostWindow: BrowserWindowLike | null = null
  private readonly downloadWiredSessions = new WeakSet<object>()
  private downloadSeq = 0
  private readonly activeDownloadItems = new Map<
    string,
    { accountId: string; item: DownloadItemLike }
  >()
  private readonly activeNetworkDownloads = new Map<
    string,
    { accountId: string; requestId: string; url: string }
  >()
  /** accountId + filename -> completion timestamp; used to merge the final blob/lib download with its network transfer. */
  private readonly recentNetworkDownloadCompletions = new Map<string, number>()
  private readonly views = new Map<string, ManagedAccountView>()
  private readonly states = new Map<string, AccountRuntimeState>()
  private readonly preparing = new Map<string, Promise<AccountRuntimeSnapshot>>()
  private readonly recoveryRetries = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly recoveryAttempts = new Map<string, number>()
  private readonly connectingWatchdogs = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly prewarmTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly refreshInFlight = new Map<string, Promise<NetworkAuditSnapshot>>()
  private disposed = false
  private hostWindowAway = false
  private windowAwayIdleActive = false
  private awayIdleTimer: ReturnType<typeof setTimeout> | null = null
  private pageErrorWatchTimer: ReturnType<typeof setInterval> | null = null
  private pageDownloadWatchTimer: ReturnType<typeof setInterval> | null = null
  private egressRefreshTimer: ReturnType<typeof setInterval> | null = null
  private egressRefreshInFlight = false
  private pageDownloadScanInFlight = false
  private readonly pageErrorSeen = new Map<string, number>()
  private readonly pageBlankSeen = new Map<string, number>()
  private readonly pageErrorRecoveryAttempts = new Map<string, number>()
  private readonly pageErrorCooldownUntil = new Map<string, number>()
  private readonly domReadyWaiters = new Map<string, Set<(ready: boolean) => void>>()

  private splitLayout: SplitViewLayout = {
    enabled: false,
    primaryAccountId: null,
    secondaryAccountId: null
  }
  private currentBounds: { primary?: ViewBounds; secondary?: ViewBounds } = {}
  private attachedViews = new Set<string>()
  /** Accounts whose native view is currently attached AND visible (not hidden for an overlay). */
  private shownViews = new Set<string>()
  /** Timestamp of the last hideAll call; guards ensureVisible against racing an overlay open. */
  private lastHideAllAt = 0
  private visibilityHealTimer: NodeJS.Timeout | undefined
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
    this.onDownloadProgress = options.onDownloadProgress
    // Main-process safety net: periodically re-assert native view visibility/bounds for the
    // active pane(s) while the Muse workspace is on screen, independent of renderer state.
    this.visibilityHealTimer = setInterval(() => this.healVisibleViews(), 1500)
    this.visibilityHealTimer.unref?.()
  }

  private healVisibleViews(): void {
    if (this.disposed || this.viewsHidden) return
    const win = this.hostWindow
    if (!win || win.isDestroyed()) return
    if (
      this.hostWindowAway ||
      win.isMinimized?.() === true ||
      win.isVisible?.() === false
    ) {
      return
    }
    const primaryId = this.splitLayout.primaryAccountId
    const secondaryId = this.splitLayout.enabled ? this.splitLayout.secondaryAccountId : null
    const hasRenderableDesired = [primaryId, secondaryId].some((id) => {
      if (!id) return false
      const managed = this.views.get(id)
      if (!managed || managed.view.webContents.isDestroyed() || managed.view.webContents.isCrashed?.() === true) {
        return false
      }
      return this.states.get(id)?.liveState !== 'error'
    })
    if (!hasRenderableDesired) return
    this.syncAttachedViews()
  }

  attachWindow(window: BrowserWindowLike | null): void {
    if (this.hostWindow && this.hostWindow !== window) {
      this.detachAllFromWindow()
    }
    this.hostWindow = window
    if (window) {
      this.startPageErrorWatch()
      this.startPageDownloadWatch()
      this.startEgressRefreshWatch()
    } else {
      this.stopPageErrorWatch()
      this.stopPageDownloadWatch()
      this.stopEgressRefreshWatch()
    }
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

  /**
   * Lightweight visibility self-heal used by the renderer while a pane is idle on screen.
   * Re-shows the attached view, re-applies bounds and recovers a missing/destroyed view
   * without re-running proxy verification or resetting a healthy page.
   */
  async ensureAccountVisible(
    accountId: string,
    bounds: ViewBounds,
    slot: 'primary' | 'secondary' = 'primary'
  ): Promise<void> {
    if (this.disposed) return
    // An overlay just opened; do not race it with a periodic ensure call from the renderer.
    if (this.viewsHidden && Date.now() - this.lastHideAllAt < 300) return
    const account = this.store.getAccount(accountId)
    if (!account) return
    this.viewsHidden = false
    const targetBounds = slot === 'secondary' ? this.currentBounds.secondary : this.currentBounds.primary
    const layoutMatches =
      slot === 'secondary'
        ? this.splitLayout.enabled && this.splitLayout.secondaryAccountId === accountId
        : this.splitLayout.primaryAccountId === accountId
    const existing = this.views.get(accountId)
    let actualBounds: ViewBounds | undefined
    try {
      actualBounds = existing?.view.getBounds?.()
    } catch {
      actualBounds = undefined
    }
    const actualMatches = actualBounds
      ? actualBounds.x === bounds.x &&
        actualBounds.y === bounds.y &&
        actualBounds.width === bounds.width &&
        actualBounds.height === bounds.height
      : Boolean(targetBounds) &&
        targetBounds!.x === bounds.x &&
        targetBounds!.y === bounds.y &&
        targetBounds!.width === bounds.width &&
        targetBounds!.height === bounds.height
    if (
      layoutMatches &&
      actualMatches &&
      existing &&
      !existing.view.webContents.isDestroyed() &&
      existing.view.webContents.isCrashed?.() !== true &&
      this.attachedViews.has(accountId) &&
      this.shownViews.has(accountId)
    ) {
      // Even if our bookkeeping says the view is shown, re-assert native visibility and repaint
      // so an OS/occlusion-hidden or zero-sized child surface is restored instead of staying stuck
      // behind the renderer's loading placeholder.
      existing.view.setVisible?.(true)
      existing.view.webContents.invalidate?.()
      return
    }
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
    const managed = this.views.get(accountId)
    if (
      !managed ||
      managed.view.webContents.isDestroyed() ||
      managed.view.webContents.isCrashed?.() === true
    ) {
      await this.prepareAccountView(account, true, { skipFastPath: !managed })
    }
    this.syncAttachedViews()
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
    this.lastHideAllAt = Date.now()
    // Keep native views attached and running (hiding only their visibility) so an overlay/modal
    // never stalls or interferes with an in-flight load/reload. They resume instantly on close.
    this.hideAllAttachedViews()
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

  async reloadAccount(accountId: string, opts?: { skipBlankProbe?: boolean }): Promise<void> {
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
      managed.view.webContents.isCrashed?.() === true ||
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

    // A blank renderer may ignore navigation; rebuild the native view on manual refresh.
    if (!opts?.skipBlankProbe) {
      const pageProbe = await this.evaluateInViewWithTimeout(
        managed.view.webContents,
        PAGE_BLANK_SCRIPT,
        1_500
      )
      if (pageProbe === true) {
        await this.recreateAccountView(accountId)
        this.syncAttachedViews()
        this.emitRuntimeUpdated()
        return
      }
    }

    // Healthy warm view: explicitly navigate instead of relying on webContents.reload(),
    // which is silently dropped on Chromium error pages or when the site's beforeunload
    // handler vetoes the reload.
    state.liveState = 'connecting'
    state.lastError = undefined
    this.armConnectingWatchdog(accountId)
    // Keep the native view attached during navigation (detaching stalls Chromium navigation);
    // the header shows the animated loading indicator.
    this.syncAttachedViews()
    this.emitRuntimeUpdated()

    managed.lastActiveAt = Date.now()
    const targetUrl = this.resolveReloadUrl(state.url, managed)
    const nav = await this.loadNavigationWithDomReady(
      accountId,
      managed.view.webContents,
      targetUrl
    )
    if (nav.ok) {
      if (!managed.view.webContents.isDestroyed()) {
        state.url = managed.view.webContents.getURL() || targetUrl
      }
      this.markAccountLoadSucceeded(accountId)
    } else if (nav.timedOut) {
      if (state.liveState === 'connecting') {
        state.lastError = '页面加载超时，正在自动重试'
        state.liveState = 'error'
        managed.loadedEntryUrl = false
        this.scheduleRecoveryRetry(accountId)
      }
    } else if (nav.error !== undefined) {
      const err = nav.error
      const errCode = (err as { errno?: number } | null)?.errno
      const errMessage = err instanceof Error ? err.message : String(err)
      if (errCode !== -3 && !errMessage.includes('ERR_ABORTED')) {
        state.lastError = errMessage
        state.liveState = 'error'
        managed.loadedEntryUrl = false
        this.scheduleRecoveryRetry(accountId)
      }
    }
    this.syncAttachedViews()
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
    opts?: { reloadIfBroken?: boolean; tolerateFailureOnHealthyView?: boolean }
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
    opts?: { reloadIfBroken?: boolean; tolerateFailureOnHealthyView?: boolean }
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
      const managed = this.views.get(account.id)
      if (!managed && state.liveState === 'error') {
        // No page is mounted; a successful live probe means the previous failure is stale.
        state.liveState = 'offline'
      }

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
      const managed = this.views.get(account.id)
      const hasHealthyLoadedView = Boolean(
        managed &&
          !managed.view.webContents.isDestroyed() &&
          managed.proxyReady &&
          managed.loadedEntryUrl &&
          state.liveState === 'idle'
      )
      // Periodic background probes must not tear down a healthy idle page on a transient probe
      // failure: keep the existing view/state intact and let the next probe try again.
      if (opts?.tolerateFailureOnHealthyView && hasHealthyLoadedView) {
        state.checkedAt = Date.now()
        return this.getNetworkAudit(account.id)
      }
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
    this.cancelActiveDownloadsForAccount(accountId, managed)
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
   * Scan visible attached views for Muse's stuck error-boundary UI. When an idle view shows the
   * boundary twice in a row while its proxy is healthy, reload that view to remount the errored
   * component. Busy/streaming views are never interrupted; repeated failures back off up to 2min.
   */
  async scanPageErrorsNow(): Promise<void> {
    if (this.disposed) return
    // While the app window is in the background/minimized, Chromium may not paint attached
    // WebContentsViews; capturePage then returns blank white and must NOT trigger reload loops.
    const host = this.hostWindow
    if (
      this.hostWindowAway ||
      host?.isMinimized?.() === true ||
      host?.isVisible?.() === false ||
      host?.isFocused?.() === false
    ) {
      return
    }
    for (const accountId of Array.from(this.attachedViews)) {
      const managed = this.views.get(accountId)
      if (!managed || managed.view.webContents.isDestroyed()) continue
      const account = this.store.getAccount(accountId)
      const state = this.states.get(accountId)
      if (!account || !state) continue
      if (account.health === 'quarantined' || account.health === 'banned') continue
      if (state.proxyStatus === 'error' || state.proxyStatus === 'blocked_fail_closed') continue
      if (state.activeTaskId || state.queuedCount > 0) continue
      if (
        state.liveState === 'streaming' ||
        state.liveState === 'waiting_approval' ||
        state.liveState === 'connecting'
      ) {
        continue
      }

      // Detect only Muse's explicit stuck error-boundary UI. Do NOT auto-recreate idle views
      // based on blank DOM/paint probes: on Windows capturePage can return white for a healthy
      // idle view, which caused spontaneous reload loops while the user was not interacting.
      let unhealthyKind: 'error' | null = null
      if (managed.view.webContents.isCrashed?.() !== true) {
        const boundaryResult = await this.evaluateInViewWithTimeout(
          managed.view.webContents,
          PAGE_ERROR_BOUNDARY_SCRIPT,
          2_500
        )
        if (this.disposed) return
        if (boundaryResult === true) {
          unhealthyKind = 'error'
        }
      }

      if (!unhealthyKind) {
        this.pageErrorSeen.delete(accountId)
        this.pageBlankSeen.delete(accountId)
        this.pageErrorRecoveryAttempts.delete(accountId)
        this.pageErrorCooldownUntil.delete(accountId)
        continue
      }

      const seen = (this.pageErrorSeen.get(accountId) ?? 0) + 1
      this.pageErrorSeen.set(accountId, seen)
      if (seen < 2) continue

      const now = Date.now()
      if (now < (this.pageErrorCooldownUntil.get(accountId) ?? 0)) continue
      const attempts = this.pageErrorRecoveryAttempts.get(accountId) ?? 0
      this.pageErrorSeen.set(accountId, 0)
      this.pageBlankSeen.delete(accountId)
      this.pageErrorRecoveryAttempts.set(accountId, attempts + 1)
      const cooldown = Math.min(
        PAGE_ERROR_RELOAD_COOLDOWN_MS * (attempts + 1),
        PAGE_ERROR_MAX_RELOAD_COOLDOWN_MS
      )
      this.pageErrorCooldownUntil.set(accountId, now + cooldown)
      void this.reloadAccount(accountId, { skipBlankProbe: true }).catch(() => undefined)
    }
  }

  private async recreateAccountView(
    accountId: string,
    opts?: { clearCache?: boolean }
  ): Promise<void> {
    const account = this.store.getAccount(accountId)
    if (!account || account.health === 'quarantined' || account.health === 'banned') return
    if (opts?.clearCache) {
      const ses =
        this.views.get(accountId)?.session ??
        this.deps.fromPartition(getAccountPartition(accountId))
      await ses?.clearCache?.().catch(() => undefined)
    }
    await this.destroyAccountView(accountId).catch(() => undefined)
    const fresh = this.store.getAccount(accountId)
    if (!fresh) return
    await this.prepareAccountView(fresh, true, { forceReload: true, skipFastPath: true })
  }

  /**
   * Read-only DOM watch for Muse's visible "下载中……" state. Used only to raise an immediate
   * placeholder progress row on click; real network / will-download events replace it.
   */
  async scanPageDownloadsNow(): Promise<void> {
    if (this.disposed || this.pageDownloadScanInFlight) return
    this.pageDownloadScanInFlight = true
    try {
      for (const accountId of Array.from(this.attachedViews)) {
        if (this.disposed) return
        const managed = this.views.get(accountId)
        if (!managed || !managed.loadedEntryUrl || managed.view.webContents.isDestroyed()) continue
        const account = this.store.getAccount(accountId)
        if (!account || account.health === 'quarantined' || account.health === 'banned') continue
        const result = await this.evaluateInViewWithTimeout(
          managed.view.webContents,
          PAGE_DOWNLOAD_WATCH_SCRIPT,
          1_200
        )
        if (!result || typeof result !== 'object') continue
        const record = result as { active?: unknown; fileName?: unknown }
        const active = Boolean(record.active)
        const rawName = typeof record.fileName === 'string' ? record.fileName.trim() : ''
        this.applyDomDownloadSignal(
          accountId,
          managed,
          active,
          rawName ? rawName.slice(0, 160) : ''
        )
      }
    } finally {
      this.pageDownloadScanInFlight = false
    }
  }

  private applyDomDownloadSignal(
    accountId: string,
    managed: ManagedAccountView,
    active: boolean,
    fileName: string
  ): void {
    const now = Date.now()
    const existing = managed.domDownload
    if (active) {
      if (!existing) {
        const created: ProvisionalDomDownload = {
          id: `dom:${accountId}:${now}:${++this.downloadSeq}`,
          fileName: fileName || 'Muse 文件下载',
          startedAt: now,
          lastSeenAt: now
        }
        managed.domDownload = created
        this.emitProvisionalDomState(accountId, created, 'progressing', now)
        return
      }
      existing.lastSeenAt = now
      if (fileName && fileName !== existing.fileName) {
        existing.fileName = fileName
        this.emitProvisionalDomState(accountId, existing, 'progressing', now)
      }
      return
    }
    if (!existing) return
    if (now - existing.lastSeenAt < PAGE_DOWNLOAD_LINGER_MS) return
    managed.domDownload = undefined
    this.emitProvisionalDomState(accountId, existing, 'completed', now)
  }

  private emitProvisionalDomState(
    accountId: string,
    download: ProvisionalDomDownload,
    state: AccountDownloadState,
    updatedAt: number
  ): void {
    this.onDownloadProgress?.({
      id: download.id,
      accountId,
      fileName: download.fileName,
      receivedBytes: 0,
      totalBytes: 0,
      state,
      updatedAt
    })
  }

  private clearProvisionalDownload(accountId: string): void {
    const managed = this.views.get(accountId)
    if (managed?.domDownload) managed.domDownload = undefined
  }

  /** Resolve the effective app theme background used behind native Muse views while loading. */
  private getNativeViewBackgroundColor(): string {
    const mode = this.store.getSettings().theme
    let isDark = mode === 'dark'
    if (mode === 'system') {
      try {
        isDark = Boolean(nativeTheme && nativeTheme.shouldUseDarkColors)
      } catch {
        isDark = false
      }
    }
    return isDark ? '#1e1e20' : '#ffffff'
  }

  /** Re-apply the themed background color to every mounted native view (initial + theme switches). */
  handleAppThemeChanged(): void {
    const color = this.getNativeViewBackgroundColor()
    for (const managed of this.views.values()) {
      if (!managed.view.webContents.isDestroyed()) {
        managed.view.setBackgroundColor?.(color)
      }
    }
  }

  /**
   * 客户端窗口离开/回到前台时触发的延迟闲置机制：
   * 离开窗口后未置顶的暖视图先保持活跃 `windowAwayIdleMinutes` 分钟（0 立即闲置），
   * 到点后释放焦点模拟并派发 blur 让 Muse 进入闲置状态；始终保持网络与定时器不节流，
   * 避免 WebSocket 心跳被挂起导致账号被判离线。回到窗口立即恢复，置顶常驻账号永不受影响。
   */
  handleHostWindowFocusChanged(focused: boolean): void {
    if (this.disposed) return
    if (focused) {
      this.hostWindowAway = false
      this.cancelAwayIdleTimer()
      this.windowAwayIdleActive = false
      this.applyAllViewThrottlePolicies()
      // Wake the compositor immediately after returning from background/minimize.
      for (const accountId of this.attachedViews) {
        this.views.get(accountId)?.view.webContents.invalidate?.()
      }
      this.syncAttachedViews()
      return
    }

    this.hostWindowAway = true
    this.cancelAwayIdleTimer()
    const delayMs = this.getWindowAwayIdleDelayMs()
    if (delayMs <= 0) {
      this.windowAwayIdleActive = true
      this.applyAllViewThrottlePolicies()
      return
    }

    // Grace period: keep everything awake, wait for the user-configured delay.
    this.windowAwayIdleActive = false
    this.applyAllViewThrottlePolicies()
    this.awayIdleTimer = setTimeout(() => {
      this.awayIdleTimer = null
      if (this.disposed || !this.hostWindowAway) return
      this.windowAwayIdleActive = true
      this.applyAllViewThrottlePolicies()
      this.emitRuntimeUpdated()
    }, delayMs)
    this.awayIdleTimer.unref?.()
  }

  /**
   * 置顶常驻热保活：
   * - pin 上时立即在后台预热该账号视图，并关闭 Chromium 后台节流，保证切走/隐藏后页面仍保持活跃；
   * - 取消 pin 时恢复默认节流策略，并允许下一次池溢出按 LRU 回收。
   */
  async handleAccountPinnedChanged(accountId: string, pinned: boolean): Promise<void> {
    this.applyViewThrottlePolicy(accountId)
    if (pinned) {
      await this.warmPinnedAccount(accountId)
    } else {
      this.applyViewThrottlePolicy(accountId)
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
      isAttached: !this.viewsHidden && this.attachedViews.has(accountId) && this.shownViews.has(accountId),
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

  /**
   * Ensure an account has a live Muse WebContents so explicit actions such as “刷新同步头像”
   * can work even when the account is not currently selected or its warm view was evicted.
   */
  async ensureAccountViewForAvatarSync(accountId: string): Promise<WebContentsLike | undefined> {
    const account = this.store.getAccount(accountId)
    if (!account || account.health === 'quarantined' || account.health === 'banned') return undefined
    let managed = this.views.get(accountId)
    if (managed && !managed.view.webContents.isDestroyed()) {
      const currentUrl = managed.view.webContents.getURL()
      if (isWebUrl(currentUrl) && !currentUrl.startsWith('chrome-error')) {
        return managed.view.webContents
      }
      await this.reloadAccount(accountId).catch(() => undefined)
      managed = this.views.get(accountId)
      if (managed && !managed.view.webContents.isDestroyed()) return managed.view.webContents
    }
    await this.prepareAccountView(account, true).catch(() => undefined)
    managed = this.views.get(accountId)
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
    if (this.visibilityHealTimer) {
      clearInterval(this.visibilityHealTimer)
      this.visibilityHealTimer = undefined
    }
    this.cancelAwayIdleTimer()
    this.stopPageErrorWatch()
    this.stopPageDownloadWatch()
    this.stopEgressRefreshWatch()
    this.pageErrorSeen.clear()
    this.pageBlankSeen.clear()
    this.pageErrorRecoveryAttempts.clear()
    this.pageErrorCooldownUntil.clear()
    for (const timer of this.prewarmTimers) {
      clearTimeout(timer)
    }
    this.prewarmTimers.clear()
    this.detachAllFromWindow()
    this.shownViews.clear()
    for (const timer of this.recoveryRetries.values()) {
      clearTimeout(timer)
    }
    this.recoveryRetries.clear()
    this.recoveryAttempts.clear()
    for (const timer of this.connectingWatchdogs.values()) {
      clearTimeout(timer)
    }
    this.connectingWatchdogs.clear()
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

    const raw = this.doPrepareAccountView(account, loadMuse, opts)
    let run!: Promise<AccountRuntimeSnapshot>
    run = new Promise<AccountRuntimeSnapshot>((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        if (this.preparing.get(account.id) === run) {
          this.preparing.delete(account.id)
        }
        this.handlePrepareFailure(account.id, new Error('页面准备超时，正在自动重试'))
        resolve(this.getAccountRuntimeSnapshot(account.id))
      }, PREPARE_TIMEOUT_MS)
      timer.unref?.()
      raw.then(
        (result) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(result)
        },
        (err) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (this.preparing.get(account.id) === run) {
            this.preparing.delete(account.id)
          }
          this.handlePrepareFailure(account.id, err)
          resolve(this.getAccountRuntimeSnapshot(account.id))
        }
      )
    })
    this.preparing.set(account.id, run)
    void run.finally(() => {
      if (this.preparing.get(account.id) === run) {
        this.preparing.delete(account.id)
      }
    })
    return run
  }

  /** Turn an unexpected preparation error or timeout into a visible error state + retry. */
  private handlePrepareFailure(accountId: string, err: unknown): void {
    const state = this.getOrCreateState(accountId)
    if (state.liveState === 'blocked') return
    const message = err instanceof Error ? err.message : String(err)
    state.lastError = message.startsWith('页面') ? message : `页面准备失败：${message}`
    state.liveState = 'error'
    const managed = this.views.get(accountId)
    if (managed) managed.loadedEntryUrl = false
    this.clearConnectingWatchdog(accountId)
    this.scheduleRecoveryRetry(accountId)
    this.syncAttachedViews()
    this.emitRuntimeUpdated()
  }

  private clearConnectingWatchdog(accountId: string): void {
    const timer = this.connectingWatchdogs.get(accountId)
    if (timer) {
      clearTimeout(timer)
      this.connectingWatchdogs.delete(accountId)
    }
  }

  private armConnectingWatchdog(accountId: string): void {
    this.clearConnectingWatchdog(accountId)
    const timer = setTimeout(() => {
      if (this.connectingWatchdogs.get(accountId) !== timer) return
      this.connectingWatchdogs.delete(accountId)
      const state = this.states.get(accountId)
      if (!state || state.liveState !== 'connecting') return
      state.lastError = '页面加载超时，正在自动重试'
      state.liveState = 'error'
      const managed = this.views.get(accountId)
      if (managed) managed.loadedEntryUrl = false
      this.scheduleRecoveryRetry(accountId)
      this.syncAttachedViews()
      this.emitRuntimeUpdated()
    }, CONNECTING_WATCHDOG_MS)
    timer.unref?.()
    this.connectingWatchdogs.set(accountId, timer)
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
    this.wireSessionDownloadEvents(account.id, ses)

    // Recreate view if missing, destroyed/crashed, or if preload injection policy changed (team <-> standalone).
    let managed = this.views.get(account.id)
    if (
      managed &&
      (managed.view.webContents.isDestroyed() ||
        managed.view.webContents.isCrashed?.() === true ||
        managed.bridgeInjected !== wantBridge)
    ) {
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
      this.applyViewThrottlePolicy(account.id)
      const shouldNavigate = loadMuse && (opts?.forceReload || !managed.loadedEntryUrl)
      if (shouldNavigate) {
        // Keep the native view attached while navigating (Chromium stalls navigation on a
        // detached WebContentsView); the header loading indicator shows progress.
        state.liveState = 'connecting'
        state.lastError = undefined
        this.armConnectingWatchdog(account.id)
      }
      this.syncAttachedViews()
      this.emitRuntimeUpdated()
      if (shouldNavigate && !managed.view.webContents.isDestroyed()) {
        const targetUrl = opts?.forceReload ? this.resolveReloadUrl(state.url, managed) : MUSE_ENTRY_URL
        const nav = await this.loadNavigationWithDomReady(
          account.id,
          managed.view.webContents,
          targetUrl
        )
        if (nav.ok) {
          managed.loadedEntryUrl = true
          if (!managed.view.webContents.isDestroyed()) {
            state.url = managed.view.webContents.getURL() || targetUrl
          }
          this.markAccountLoadSucceeded(account.id)
        } else if (nav.timedOut) {
          if (state.liveState === 'connecting') {
            state.lastError = '页面加载超时，正在自动重试'
            state.liveState = 'error'
            managed.loadedEntryUrl = false
            this.scheduleRecoveryRetry(account.id)
          }
        } else if (nav.error !== undefined) {
          const err = nav.error
          const errCode = (err as { errno?: number } | null)?.errno
          const errMessage = err instanceof Error ? err.message : String(err)
          if (errCode !== -3 && !errMessage.includes('ERR_ABORTED')) {
            state.lastError = errMessage
            state.liveState = 'error'
            managed.loadedEntryUrl = false
            this.scheduleRecoveryRetry(account.id)
          }
        }
        this.syncAttachedViews()
        this.emitRuntimeUpdated()
      } else if (state.liveState === 'connecting') {
        state.liveState = 'idle'
        this.syncAttachedViews()
        this.emitRuntimeUpdated()
      }
      return this.getAccountRuntimeSnapshot(account.id)
    }

    // Step 1: Lock partition into BLOCKING_PROXY_RULE until proxy + egress verification succeed.
    state.liveState = 'connecting'
    state.checkedAt = Date.now()
    this.armConnectingWatchdog(account.id)
    this.syncAttachedViews()
    this.emitRuntimeUpdated()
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
        openExternal: this.deps.openExternal,
        downloadUrl: (url) => {
          try {
            ses.downloadURL?.(url)
          } catch {
            // Download URL routing is best-effort; default popup policy still applies.
          }
        }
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
      this.wireViewNetworkDownloads(managed)
    } else {
      managed.proxyReady = true
      managed.proxyConfigKey = proxyConfigKey
      managed.lastActiveAt = Date.now()
    }

    managed.view.setBackgroundColor?.(this.getNativeViewBackgroundColor())

    // Pinned accounts stay awake; non-pinned views only idle after the configured away delay.
    this.applyViewThrottlePolicy(account.id)

    // Attach the view before awaiting `loadURL(MUSE_ENTRY_URL)`: Chromium needs the view attached
    // to actually progress the navigation (a detached WebContentsView never finishes loading).
    this.syncAttachedViews()
    this.emitRuntimeUpdated()

    // Step 6: Load https://muse.ai ONLY after proxyReady + verification pass.
    const shouldLoad = loadMuse && (opts?.forceReload || !managed.loadedEntryUrl)
    if (shouldLoad && !managed.view.webContents.isDestroyed()) {
      const targetUrl = opts?.forceReload ? this.resolveReloadUrl(state.url, managed) : MUSE_ENTRY_URL
      const nav = await this.loadNavigationWithDomReady(
        account.id,
        managed.view.webContents,
        targetUrl
      )
      if (nav.ok) {
        managed.loadedEntryUrl = true
        if (!managed.view.webContents.isDestroyed()) {
          state.url = managed.view.webContents.getURL() || targetUrl
        }
        this.markAccountLoadSucceeded(account.id)
      } else if (nav.timedOut) {
        if (state.liveState === 'connecting') {
          state.lastError = '页面加载超时，正在自动重试'
          state.liveState = 'error'
          managed.loadedEntryUrl = false
          this.scheduleRecoveryRetry(account.id)
        }
      } else if (nav.error !== undefined) {
        // Ignore benign ERR_ABORTED (-3) caused by normal site redirects (e.g. muse.ai -> auth.muse.ai).
        const err = nav.error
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
    this.syncAttachedViews()
    this.emitRuntimeUpdated()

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

    // A crashed renderer leaves a blank white native view; rebuild it and retry automatically.
    webContents.on('render-process-gone', (_event: unknown, details: unknown) => {
      const current = this.views.get(accountId)
      if (!current || current.view.webContents !== webContents) return
      const reason =
        details && typeof details === 'object' && 'reason' in details
          ? String((details as { reason?: unknown }).reason ?? 'unknown')
          : 'unknown'
      const state = this.getOrCreateState(accountId)
      if (state.liveState === 'blocked') return
      this.clearConnectingWatchdog(accountId)
      const message = `页面进程异常退出（${reason}），正在自动恢复`
      void this.destroyAccountView(accountId)
        .catch(() => undefined)
        .then(() => {
          const next = this.getOrCreateState(accountId)
          if (next.liveState === 'blocked') return
          next.lastError = message
          next.liveState = 'error'
          this.scheduleRecoveryRetry(accountId)
          this.emitRuntimeUpdated()
        })
    })

    // Some pages never fire `did-finish-load` promptly (long-lived requests), so clear the
    // connecting state once the real document is parsed. Crucially this must inspect the live
    // document URL: `webContents.getURL()` can already report the *pending* URL while the initial
    // `about:blank` document fires its own `dom-ready`, which would mark loading complete while
    // the view is still blank.
    webContents.on('dom-ready', () => {
      if (webContents.isDestroyed()) return
      const state = this.getOrCreateState(accountId)
      if (state.liveState !== 'connecting') return
      if (typeof webContents.executeJavaScript !== 'function') return
      void webContents
        .executeJavaScript<string>('String(window.location && window.location.href || "")', true)
        .then((href) => {
          if (webContents.isDestroyed()) return
          if (!isWebUrl(href) || href.startsWith('chrome-error')) return
          const current = this.getOrCreateState(accountId)
          if (current.liveState !== 'connecting') return
          current.url = href
          current.lastError = undefined
          this.markAccountLoadSucceeded(accountId)
          this.syncAttachedViews()
          this.emitRuntimeUpdated()
          this.notifyDomReady(accountId)
        })
        .catch(() => undefined)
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
      this.syncAttachedViews()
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
        this.clearConnectingWatchdog(accountId)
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
        this.clearConnectingWatchdog(accountId)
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
        this.syncAttachedViews()
        this.emitRuntimeUpdated()
      }
    )
  }

  // ---------------------------------------------------------------------------
  // Reload targeting, load-success reconciliation, and automatic recovery retries
  // ---------------------------------------------------------------------------

  /** Wait until the page fires `dom-ready` (or timeout), used to avoid UI stuck on `connecting`. */
  private waitForDomReady(accountId: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let set = this.domReadyWaiters.get(accountId)
      if (!set) {
        set = new Set()
        this.domReadyWaiters.set(accountId, set)
      }
      const bucket = set
      let timer: ReturnType<typeof setTimeout>
      const done = (ready: boolean): void => {
        clearTimeout(timer)
        bucket.delete(done)
        if (bucket.size === 0) this.domReadyWaiters.delete(accountId)
        resolve(ready)
      }
      timer = setTimeout(() => done(false), timeoutMs)
      timer.unref?.()
      bucket.add(done)
    })
  }

  private notifyDomReady(accountId: string): void {
    const set = this.domReadyWaiters.get(accountId)
    if (!set) return
    for (const resolve of Array.from(set)) resolve(true)
  }

  /**
   * Start a navigation and resolve as soon as either loadURL settles or the DOM is ready.
   * Muse keeps long-lived subresources open so Electron's loadURL promise can stay pending long
   * after the page is visible; waiting on DOM ready keeps the loading UI and IPC from sticking.
   */
  private async loadNavigationWithDomReady(
    accountId: string,
    webContents: WebContentsLike,
    targetUrl: string,
    timeoutMs = 20_000
  ): Promise<{ ok: boolean; timedOut?: boolean; error?: unknown }> {
    const domReady = this.waitForDomReady(accountId, timeoutMs).then((ready) => ({
      ok: ready,
      timedOut: !ready
    }))
    const load: Promise<{ ok: boolean; timedOut?: boolean; error?: unknown }> = webContents
      .loadURL(targetUrl)
      .then(() => ({ ok: true as const }))
      .catch((error: unknown) => {
        const code = (error as { errno?: number } | null)?.errno
        const message = error instanceof Error ? error.message : String(error)
        // Redirects can reject the original loadURL with ERR_ABORTED while the DOM still commits;
        // wait for dom-ready/timeout instead of leaving state stuck in connecting or reporting error.
        if (code === -3 || message.includes('ERR_ABORTED')) {
          return domReady.then((ready) => ({ ok: ready.ok, ...(ready.timedOut ? { timedOut: true } : {}) }))
        }
        return { ok: false as const, error }
      })
    return await Promise.race([load, domReady])
  }

  /** Pick the URL to re-open on reload: current page, last known web URL, or the Muse entry URL. */
  private resolveReloadUrl(lastKnownUrl: string | undefined, managed: ManagedAccountView): string {
    const current = managed.view.webContents.getURL()
    if (isWebUrl(current) && !current.startsWith('chrome-error')) return current
    if (isWebUrl(lastKnownUrl) && !lastKnownUrl.startsWith('chrome-error')) return lastKnownUrl
    return MUSE_ENTRY_URL
  }

  private markAccountLoadSucceeded(accountId: string): void {
    this.clearConnectingWatchdog(accountId)
    const managed = this.views.get(accountId)
    if (managed) {
      managed.loadedEntryUrl = true
      // A committed navigation may reset CDP focus emulation; re-apply the keep-awake policy.
      managed.focusEmulationActive = undefined
      this.applyViewThrottlePolicy(accountId)
    }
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

  /**
   * Observe downloads started inside an account's Muse view and forward throttled
   * progress to the renderer. Read-only: never injects scripts or DOM into standalone views,
   * and leaves Electron's default save path untouched.
   */
  private wireSessionDownloadEvents(accountId: string, ses: SessionLike): void {
    if (!ses.on || this.downloadWiredSessions.has(ses as object)) return
    this.downloadWiredSessions.add(ses as object)

    ses.on('will-download', (_event, item: DownloadItemLike) => {
      if (!item || typeof item.on !== 'function' || typeof item.once !== 'function') return
      this.clearProvisionalDownload(accountId)
      const safeText = (getter: () => string): string => {
        try {
          return getter() || ''
        } catch {
          return ''
        }
      }
      const initialFileName = safeText(() => item.getFilename()) || '未命名文件'
      const initialUrl = safeText(() => item.getURL?.() || '')
      const initialMime = safeText(() => item.getMimeType?.() || '')
      const initialTotalBytes = this.safeDownloadBytes(item, 'total')
      if (this.isPageAssetDownload(initialFileName, initialUrl, initialMime, initialTotalBytes)) {
        // Muse occasionally lets its browser pipeline "download" tiny page assets (icons,
        // stickers, fonts, styles, scripts) while rendering. Those are page resources, not
        // user downloads: cancel them so they neither appear in the download tray nor get saved.
        try {
          item.cancel?.()
        } catch {
          // Ignore cancel errors on already-aborted items.
        }
        return
      }
      // Muse often downloads the file into memory first (tracked via CDP below) and only then
      // hands a Blob to the browser download pipeline. Skip the duplicate completed entry.
      if (this.consumeRecentNetworkDownload(accountId, initialFileName)) return

      const downloadId = `dl:${accountId}:${Date.now()}:${++this.downloadSeq}`
      const startedAt = Date.now()
      let lastEmitAt = 0
      let lastSampleAt = startedAt
      let lastBytes = this.safeDownloadBytes(item, 'received')
      let bytesPerSecond = 0
      let finished = false
      this.activeDownloadItems.set(downloadId, { accountId, item })

      const emit = (state: AccountDownloadState, force = false): void => {
        if (finished && !force) return
        const now = Date.now()
        if (!force && now - lastEmitAt < 150) return
        const receivedBytes = this.safeDownloadBytes(item, 'received')
        const totalBytes = this.safeDownloadBytes(item, 'total')
        const sampleDeltaMs = now - lastSampleAt
        if (sampleDeltaMs >= 300) {
          const deltaBytes = receivedBytes - lastBytes
          if (deltaBytes > 0) {
            const instant = (deltaBytes / sampleDeltaMs) * 1000
            bytesPerSecond =
              bytesPerSecond > 0 ? bytesPerSecond * 0.35 + instant * 0.65 : instant
          } else if (state !== 'progressing') {
            bytesPerSecond = 0
          }
          lastBytes = receivedBytes
          lastSampleAt = now
        }
        lastEmitAt = now
        const percent =
          totalBytes > 0
            ? Math.max(0, Math.min(100, Math.round((receivedBytes / totalBytes) * 100)))
            : undefined
        const progress: AccountDownloadProgress = {
          id: downloadId,
          accountId,
          fileName: safeText(() => item.getFilename()) || '未命名文件',
          receivedBytes,
          totalBytes,
          percent,
          bytesPerSecond: state === 'progressing' && bytesPerSecond > 0 ? Math.round(bytesPerSecond) : undefined,
          state,
          savePath: safeText(() => item.getSavePath()) || undefined,
          updatedAt: now
        }
        this.onDownloadProgress?.(progress)
      }

      item.on('updated', (_event: unknown, state: unknown) => {
        emit(state === 'interrupted' ? 'interrupted' : 'progressing')
      })
      item.once('done', (_event: unknown, state: unknown) => {
        finished = true
        this.activeDownloadItems.delete(downloadId)
        const finalState: AccountDownloadState =
          state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted'
        emit(finalState, true)
      })
      // Emit immediately so the filename and size appear before the first chunk lands.
      emit('progressing', true)
    })
  }

  /**
   * Page resources (images/icons/stickers/fonts/css/js) must not surface as user downloads.
   * Blob/data downloads are explicit in-page save actions and are never filtered here.
   */
  private isPageAssetDownload(
    fileName: string,
    url: string,
    mimeType: string,
    totalBytes: number
  ): boolean {
    if (/^(blob:|data:)/i.test(url)) return false
    const lowerName = fileName.toLowerCase()
    const urlPath = url.split(/[?#]/)[0]?.toLowerCase() ?? ''
    const alwaysPageAsset = /\.(woff2?|ttf|otf|eot|css|m?js|map)$/i
    const imageAsset = /\.(webp|png|jpe?g|gif|svg|ico|bmp|avif)$/i
    if (alwaysPageAsset.test(lowerName) || alwaysPageAsset.test(urlPath)) return true
    if (!imageAsset.test(lowerName) && !imageAsset.test(urlPath)) return false
    const imageMime = /^image\//i.test(mimeType)
    const staticMarker =
      /(?:^|[/._-])(static|assets?|cdn|icons?|emoji|stickers?|media)(?:[/._-]|$)/i.test(urlPath)
    if (staticMarker) return true
    if (imageMime && totalBytes > 0 && totalBytes <= 64 * 1024) return true
    return false
  }

  private safeDownloadBytes(item: DownloadItemLike, kind: 'received' | 'total'): number {
    try {
      const value = kind === 'received' ? item.getReceivedBytes() : item.getTotalBytes()
      return Number.isFinite(value) && value > 0 ? Math.round(value) : 0
    } catch {
      return 0
    }
  }

  private consumeRecentNetworkDownload(accountId: string, fileName: string): boolean {
    const now = Date.now()
    const key = `${accountId}::${fileName.toLowerCase()}`
    const exact = this.recentNetworkDownloadCompletions.get(key)
    if (exact !== undefined && now - exact < 60_000) {
      this.recentNetworkDownloadCompletions.delete(key)
      return true
    }
    // Fallback when the Blob save uses a different display name than the fetched URL/header.
    for (const [entryKey, ts] of this.recentNetworkDownloadCompletions) {
      if (entryKey.startsWith(`${accountId}::`) && now - ts < 20_000) {
        this.recentNetworkDownloadCompletions.delete(entryKey)
        return true
      }
    }
    return false
  }

  private recordNetworkDownloadCompletion(tracker: TrackedNetworkDownload): void {
    const now = Date.now()
    this.recentNetworkDownloadCompletions.set(
      `${tracker.accountId}::${tracker.fileName.toLowerCase()}`,
      now
    )
    for (const [key, ts] of this.recentNetworkDownloadCompletions) {
      if (now - ts > 120_000) this.recentNetworkDownloadCompletions.delete(key)
    }
  }

  /**
   * Observe page-driven file transfers (fetch/XHR into memory, then Blob save) via the CDP
   * Network domain. Muse's own preview "下载中……" uses such a fetch, so Electron's
   * `will-download` only fires at the very end; this lets the app bar show real progress,
   * size and speed while bytes are actually flowing, without injecting scripts into the page.
   */
  private wireViewNetworkDownloads(managed: ManagedAccountView): void {
    if (managed.networkDownloadWired) return
    const dbg = managed.view.webContents.debugger
    if (!dbg || typeof dbg.on !== 'function') return
    managed.networkDownloadWired = true
    managed.networkDownloads = managed.networkDownloads ?? new Map()
    dbg.on('message', (_event, method, params) => {
      if (typeof method !== 'string' || !params || typeof params !== 'object') return
      try {
        this.handleNetworkDownloadCdpEvent(managed, method, params)
      } catch {
        // Network observation must never break page loading.
      }
    })
    void dbg.sendCommand('Network.enable', {}).catch(() => undefined)
  }

  private handleNetworkDownloadCdpEvent(
    managed: ManagedAccountView,
    method: string,
    params: Record<string, unknown>
  ): void {
    const map = managed.networkDownloads
    if (!map) return
    const requestId = typeof params.requestId === 'string' ? params.requestId : ''
    if (!requestId) return

    if (method === 'Network.responseReceived') {
      if (map.has(requestId)) return
      const response =
        params.response && typeof params.response === 'object'
          ? (params.response as Record<string, unknown>)
          : undefined
      if (!response) return
      const status = Number(response.status ?? 0)
      if (Number.isFinite(status) && status >= 400) return
      const url = String(response.url ?? '')
      if (!url || url.startsWith('blob:') || url.startsWith('data:')) return
      const mimeType = String(response.mimeType ?? '').toLowerCase()
      const headers =
        response.headers && typeof response.headers === 'object'
          ? (response.headers as Record<string, unknown>)
          : {}
      const getHeader = (name: string): string => {
        const target = name.toLowerCase()
        for (const key of Object.keys(headers)) {
          if (key.toLowerCase() === target) return String(headers[key] ?? '')
        }
        return ''
      }
      const disposition = getHeader('content-disposition')
      const contentLength = this.parsePositiveInt(getHeader('content-length'))
      const resourceType = String(params.type ?? '')
      if (
        !this.isLikelyPageDownload(url, mimeType, disposition, contentLength, resourceType)
      ) {
        return
      }
      const now = Date.now()
      const tracker: TrackedNetworkDownload = {
        id: `net:${managed.accountId}:${now}:${++this.downloadSeq}`,
        accountId: managed.accountId,
        requestId,
        url,
        fileName: this.deriveNetworkDownloadFileName(url, disposition),
        mimeType,
        receivedBytes: 0,
        totalBytes: contentLength,
        startedAt: now,
        lastSampleAt: now,
        lastSampleBytes: 0,
        bytesPerSecond: 0,
        lastEmitAt: 0,
        finished: false,
        announceAfterBytes: this.shouldDeferNetworkDownloadAnnouncement(
          url,
          mimeType,
          disposition,
          contentLength
        )
          ? 128 * 1024
          : 0,
        announced: false
      }
      map.set(requestId, tracker)
      this.activeNetworkDownloads.set(tracker.id, {
        accountId: tracker.accountId,
        requestId,
        url
      })
      if (tracker.announceAfterBytes === 0) {
        this.clearProvisionalDownload(tracker.accountId)
        this.emitNetworkDownload(tracker, 'progressing', true)
      }
      return
    }

    const tracker = map.get(requestId)
    if (!tracker) return

    if (method === 'Network.dataReceived') {
      const chunk = Number(params.dataLength ?? params.encodedDataLength ?? 0)
      if (Number.isFinite(chunk) && chunk > 0) {
        tracker.receivedBytes += Math.round(chunk)
      }
      if (!tracker.announced) {
        if (tracker.receivedBytes < tracker.announceAfterBytes) return
        tracker.announced = true
        this.clearProvisionalDownload(tracker.accountId)
        this.emitNetworkDownload(tracker, 'progressing', true)
        return
      }
      this.emitNetworkDownload(tracker, 'progressing', false)
      return
    }

    if (method === 'Network.loadingFinished') {
      const finalLength = Number(params.encodedDataLength ?? 0)
      if (Number.isFinite(finalLength) && finalLength > tracker.receivedBytes) {
        tracker.receivedBytes = Math.round(finalLength)
      }
      if (tracker.totalBytes <= 0 && tracker.receivedBytes > 0) {
        tracker.totalBytes = tracker.receivedBytes
      }
      tracker.finished = true
      if (!tracker.announced && tracker.receivedBytes < tracker.announceAfterBytes) {
        // Small unknown-length API response: not a real file download.
        this.activeNetworkDownloads.delete(tracker.id)
        map.delete(requestId)
        return
      }
      tracker.announced = true
      this.clearProvisionalDownload(tracker.accountId)
      this.recordNetworkDownloadCompletion(tracker)
      this.emitNetworkDownload(tracker, 'completed', true)
      this.activeNetworkDownloads.delete(tracker.id)
      map.delete(requestId)
      return
    }

    if (method === 'Network.loadingFailed') {
      tracker.finished = true
      if (tracker.announced || tracker.receivedBytes >= tracker.announceAfterBytes) {
        tracker.announced = true
        this.emitNetworkDownload(tracker, Boolean(params.canceled) ? 'cancelled' : 'interrupted', true)
      }
      this.activeNetworkDownloads.delete(tracker.id)
      map.delete(requestId)
    }
  }

  private shouldDeferNetworkDownloadAnnouncement(
    url: string,
    mimeType: string,
    disposition: string,
    contentLength: number
  ): boolean {
    if (contentLength > 0) return false
    if (disposition && /attachment/i.test(disposition)) return false
    if (/(zip|rar|7z|tar|gzip|octet-stream|compressed|x-binary|binary|x-download)/i.test(mimeType)) {
      return false
    }
    return /(?:^|[/?&_.-])(download|export|attachment|archive)(?:[/?&=._-]|$)/i.test(url)
  }

  private cancelActiveDownloadsForAccount(
    accountId: string,
    managed?: ManagedAccountView
  ): void {
    if (managed?.domDownload) {
      const provisional = managed.domDownload
      managed.domDownload = undefined
      this.emitProvisionalDomState(accountId, provisional, 'cancelled', Date.now())
    }
    for (const [id, entry] of Array.from(this.activeDownloadItems)) {
      if (entry.accountId !== accountId) continue
      this.activeDownloadItems.delete(id)
      try {
        entry.item.cancel?.()
      } catch {
        // ignore
      }
    }
    if (managed?.networkDownloads) {
      for (const tracker of managed.networkDownloads.values()) {
        if (tracker.finished) continue
        tracker.finished = true
        this.emitNetworkDownload(tracker, 'cancelled', true)
      }
      managed.networkDownloads.clear()
    }
    for (const [id, entry] of Array.from(this.activeNetworkDownloads)) {
      if (entry.accountId === accountId) this.activeNetworkDownloads.delete(id)
    }
  }

  private isLikelyPageDownload(
    url: string,
    mimeType: string,
    disposition: string,
    contentLength: number,
    resourceType: string
  ): boolean {
    if (disposition && /attachment/i.test(disposition)) return true
    if (/\.(mp4|webm|mov|mkv|mp3|wav|flac|ogg|m4a|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|css|m?js)(?:$|[?#])/i.test(url)) {
      return false
    }
    const binaryMime =
      /(zip|rar|7z|tar|gzip|octet-stream|compressed|x-binary|binary|x-download)/i.test(mimeType)
    const textualMime = /(json|text\/|javascript|ecmascript|html|x-www-form-urlencoded)/i.test(
      mimeType
    )
    const downloadishUrl =
      /(?:^|[/?&_.-])(download|export|attachment|archive)(?:[/?&=._-]|$)/i.test(url) ||
      /\.(zip|rar|7z|tar|gz|tgz|pdf|csv|xlsx?|docx?|pptx?)(?:$|[?#])/i.test(url)
    const xhrLike =
      resourceType === '' || resourceType === 'XHR' || resourceType === 'Fetch' || resourceType === 'Other'
    if (!xhrLike) return false
    if (binaryMime) {
      return contentLength === 0 || contentLength >= 128 * 1024
    }
    if (textualMime) return false
    // Unknown-length chunked transfers are allowed here and stay hidden until >= 128 KiB arrives.
    return downloadishUrl && (contentLength === 0 || contentLength >= 128 * 1024)
  }

  private parsePositiveInt(raw: string): number {
    const value = Number.parseInt(raw.trim(), 10)
    return Number.isFinite(value) && value > 0 ? value : 0
  }

  private deriveNetworkDownloadFileName(url: string, disposition: string): string {
    const decode = (value: string): string => {
      const cleaned = value.trim().replace(/^"|"$/g, '')
      try {
        return decodeURIComponent(cleaned)
      } catch {
        return cleaned
      }
    }
    const utf8Match = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i.exec(disposition)
    if (utf8Match?.[1]) {
      const name = decode(utf8Match[1])
      if (name) return name
    }
    const plainMatch = /filename\s*=\s*"?([^";]+)"?/i.exec(disposition)
    if (plainMatch?.[1]) {
      const name = decode(plainMatch[1])
      if (name) return name
    }
    try {
      const parsed = new URL(url)
      const segment = parsed.pathname.split('/').filter(Boolean).pop()
      if (segment) {
        const name = decode(segment)
        if (name) return name
      }
    } catch {
      // ignore malformed URL
    }
    return 'Muse 下载文件'
  }

  private emitNetworkDownload(
    tracker: TrackedNetworkDownload,
    state: AccountDownloadState,
    force: boolean
  ): void {
    if (tracker.finished && !force) return
    const now = Date.now()
    if (!force && now - tracker.lastEmitAt < 160) return
    const sampleDeltaMs = now - tracker.lastSampleAt
    if (sampleDeltaMs >= 300) {
      const delta = tracker.receivedBytes - tracker.lastSampleBytes
      if (delta > 0) {
        const instant = (delta / sampleDeltaMs) * 1000
        tracker.bytesPerSecond =
          tracker.bytesPerSecond > 0
            ? tracker.bytesPerSecond * 0.35 + instant * 0.65
            : instant
      } else if (state !== 'progressing') {
        tracker.bytesPerSecond = 0
      }
      tracker.lastSampleBytes = tracker.receivedBytes
      tracker.lastSampleAt = now
    }
    tracker.lastEmitAt = now
    const totalBytes = tracker.totalBytes
    const percent =
      totalBytes > 0
        ? Math.max(0, Math.min(100, Math.round((tracker.receivedBytes / totalBytes) * 100)))
        : undefined
    this.onDownloadProgress?.({
      id: tracker.id,
      accountId: tracker.accountId,
      fileName: tracker.fileName,
      receivedBytes: tracker.receivedBytes,
      totalBytes,
      percent,
      bytesPerSecond:
        state === 'progressing' && tracker.bytesPerSecond > 0
          ? Math.round(tracker.bytesPerSecond)
          : undefined,
      state,
      updatedAt: now
    })
  }

  /** Cancel an Electron download item or an in-flight page fetch tracked via CDP. */
  async cancelDownload(accountId: string, downloadId: string): Promise<boolean> {
    const activeItem = this.activeDownloadItems.get(downloadId)
    if (activeItem && activeItem.accountId === accountId) {
      try {
        activeItem.item.cancel?.()
      } catch {
        // ignore cancel failures on already-finished items
      }
      return true
    }
    const managedForProvisional = this.views.get(accountId)
    if (managedForProvisional?.domDownload?.id === downloadId) {
      const provisional = managedForProvisional.domDownload
      managedForProvisional.domDownload = undefined
      this.emitProvisionalDomState(accountId, provisional, 'cancelled', Date.now())
      // The page is still assembling the file in memory; reload to abort its fetch and reset
      // the stuck "下载中……" button state.
      await this.reloadAccount(accountId).catch(() => undefined)
      return true
    }
    const activeNet = this.activeNetworkDownloads.get(downloadId)
    if (activeNet && activeNet.accountId === accountId) {
      const managed = this.views.get(accountId)
      const tracker = managed?.networkDownloads?.get(activeNet.requestId)
      if (tracker) {
        tracker.finished = true
        managed?.networkDownloads?.delete(activeNet.requestId)
        this.emitNetworkDownload(tracker, 'cancelled', true)
      }
      this.activeNetworkDownloads.delete(downloadId)
      // Muse keeps the in-memory fetch running until the page is torn down; reloading stops
      // the transfer through the port and resets its stuck "下载中……" button state.
      await this.reloadAccount(accountId)
      return true
    }
    return false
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

  private startEgressRefreshWatch(): void {
    if (this.egressRefreshTimer || this.disposed) return
    this.egressRefreshTimer = setInterval(() => {
      void this.scanAccountEgressNow().catch(() => undefined)
    }, EGRESS_REFRESH_INTERVAL_MS)
    this.egressRefreshTimer.unref?.()
  }

  private stopEgressRefreshWatch(): void {
    if (this.egressRefreshTimer) {
      clearInterval(this.egressRefreshTimer)
      this.egressRefreshTimer = null
    }
  }

  /**
   * Periodically re-probe every proxy-bound account's live exit IP/country/latency.
   * Probes run per proxy slot in parallel, serialized within a shared slot, and busy accounts are
   * skipped so background refreshes never interrupt an in-flight Muse task.
   */
  async scanAccountEgressNow(): Promise<void> {
    if (this.disposed || this.egressRefreshInFlight) return
    // While the user is away and views are in delayed idle, do not touch their network/state;
    // resume background refreshes immediately when the window returns.
    if (this.windowAwayIdleActive) return
    this.egressRefreshInFlight = true
    try {
      const accounts = this.store.listAccounts().filter((account) => {
        if (account.health === 'quarantined' || account.health === 'banned') return false
        if (!account.proxySlotId) return false
        const state = this.states.get(account.id)
        if (!state) return true
        if (state.activeTaskId || state.queuedCount > 0) return false
        return state.liveState !== 'streaming' && state.liveState !== 'waiting_approval'
      })
      const chains = new Map<string, Promise<void>>()
      for (const account of accounts) {
        const key = account.proxySlotId ?? account.id
        const previous = chains.get(key) ?? Promise.resolve()
        chains.set(
          key,
          previous
            .then(async () => {
              if (this.disposed) return
              await this.refreshAccountStatus(account.id, {
                tolerateFailureOnHealthyView: true
              }).catch(() => undefined)
            })
            .catch(() => undefined)
        )
      }
      await Promise.all(chains.values())
    } finally {
      this.egressRefreshInFlight = false
    }
  }

  private startPageErrorWatch(): void {
    if (this.pageErrorWatchTimer || this.disposed) return
    this.pageErrorWatchTimer = setInterval(() => {
      void this.scanPageErrorsNow().catch(() => undefined)
    }, PAGE_ERROR_WATCH_INTERVAL_MS)
    this.pageErrorWatchTimer.unref?.()
  }

  private stopPageErrorWatch(): void {
    if (this.pageErrorWatchTimer) {
      clearInterval(this.pageErrorWatchTimer)
      this.pageErrorWatchTimer = null
    }
  }

  private startPageDownloadWatch(): void {
    if (this.pageDownloadWatchTimer || this.disposed) return
    this.pageDownloadWatchTimer = setInterval(() => {
      void this.scanPageDownloadsNow().catch(() => undefined)
    }, PAGE_DOWNLOAD_WATCH_INTERVAL_MS)
    this.pageDownloadWatchTimer.unref?.()
  }

  private stopPageDownloadWatch(): void {
    if (this.pageDownloadWatchTimer) {
      clearInterval(this.pageDownloadWatchTimer)
      this.pageDownloadWatchTimer = null
    }
  }

  private evaluateInViewWithTimeout(
    webContents: WebContentsLike,
    script: string,
    timeoutMs: number
  ): Promise<unknown> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (value: unknown): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      }
      const timer = setTimeout(() => finish(undefined), timeoutMs)
      timer.unref?.()
      try {
        webContents.executeJavaScript(script, false).then(
          (value) => finish(value),
          () => finish(undefined)
        )
      } catch {
        finish(undefined)
      }
    })
  }

  private cancelAwayIdleTimer(): void {
    if (this.awayIdleTimer) {
      clearTimeout(this.awayIdleTimer)
      this.awayIdleTimer = null
    }
  }

  private getWindowAwayIdleDelayMs(): number {
    const minutes = this.store.getSettings().isolation.windowAwayIdleMinutes
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return 0
    return Math.round(Math.max(0, Math.min(1440, minutes)) * 60_000)
  }

  /** Whether the view should emulate focus (pinned always; unpinned until away idle starts). */
  private shouldKeepViewFocused(accountId: string): boolean {
    const account = this.store.getAccount(accountId)
    if (!account) return !this.windowAwayIdleActive
    if (account.pinned) return true
    return !this.windowAwayIdleActive
  }

  private applyViewThrottlePolicy(accountId: string): void {
    const managed = this.views.get(accountId)
    if (!managed || managed.view.webContents.isDestroyed()) return
    // Do not apply CDP focus emulation before the first real page load: on a fresh
    // WebContentsView (about:blank) focus CDP state before navigation can break the initial
    // network request (ERR_CONNECTION_CLOSED). Apply the policy once a page has committed.
    if (!managed.loadedEntryUrl) {
      managed.view.webContents.setBackgroundThrottling?.(false)
      managed.focusEmulationActive = undefined
      return
    }
    // Never enable Chromium backgroundThrottling on Muse views: throttling suspends page timers
    // and the WebSocket heartbeat, so Muse marks the account offline instead of idle. Keep the
    // page unthrottled and only release focus emulation + dispatch blur to enter idle presence.
    managed.view.webContents.setBackgroundThrottling?.(false)
    const wantFocusEmulation = this.shouldKeepViewFocused(accountId)
    if (managed.focusEmulationActive === wantFocusEmulation) return
    managed.focusEmulationActive = wantFocusEmulation
    const host = {
      debugger: managed.view.webContents.debugger,
      isDestroyed: () => managed.view.webContents.isDestroyed()
    }
    void setFocusEmulationViaCdp(host, wantFocusEmulation)
      .then((ok) => {
        if (!ok) {
          if (managed.focusEmulationActive === wantFocusEmulation) {
            managed.focusEmulationActive = undefined
          }
          return
        }
        if (managed.view.webContents.isDestroyed()) return
        void dispatchWindowFocusEventViaCdp(host, wantFocusEmulation).catch(() => undefined)
      })
      .catch(() => {
        if (managed.focusEmulationActive === wantFocusEmulation) {
          managed.focusEmulationActive = undefined
        }
      })
  }

  private applyAllViewThrottlePolicies(): void {
    for (const accountId of this.views.keys()) {
      this.applyViewThrottlePolicy(accountId)
    }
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
      this.applyViewThrottlePolicy(accountId)
      existing.lastActiveAt = Date.now()
      return
    }
    try {
      await this.prepareAccountView(account, true)
    } catch {
      return
    }
    this.applyViewThrottlePolicy(accountId)
    this.syncAttachedViews()
    await this.evictWarmPoolIfNeeded()
  }

  private async evictWarmPoolIfNeeded(): Promise<void> {
    // Pinned accounts are permanent keep-alive residents and never consume the warm-pool
    // capacity; the configured limit applies to non-pinned warm views only.
    const maxUnpinnedWarm = Math.max(1, this.store.getSettings().isolation.warmPoolSize)

    const candidates: ManagedAccountView[] = []
    let unpinnedWarmCount = 0
    for (const managed of this.views.values()) {
      const account = this.store.getAccount(managed.accountId)
      if (account?.pinned) continue
      unpinnedWarmCount += 1
      if (this.attachedViews.has(managed.accountId)) continue
      const state = this.states.get(managed.accountId)
      if (state?.activeTaskId || state?.liveState === 'streaming') continue
      candidates.push(managed)
    }

    let excess = unpinnedWarmCount - maxUnpinnedWarm
    if (excess <= 0) return
    candidates.sort((a, b) => a.lastActiveAt - b.lastActiveAt)
    for (const victim of candidates) {
      if (excess <= 0) break
      await this.destroyAccountView(victim.accountId)
      excess -= 1
    }
  }

  private hideAllAttachedViews(): void {
    for (const accountId of this.attachedViews) {
      this.views.get(accountId)?.view.setVisible?.(false)
      this.shownViews.delete(accountId)
    }
  }

  private syncAttachedViews(): void {
    const win = this.hostWindow
    if (!win || win.isDestroyed()) return

    // Renderer hid all native views (other route / modal open): hide only (keep attached/running)
    // so background loading/reload is not paused; never show them while suppressed.
    if (this.viewsHidden) {
      this.hideAllAttachedViews()
      return
    }

    const desired = new Set<string>()
    const isRenderable = (accountId: string): boolean => {
      const liveState = this.states.get(accountId)?.liveState
      // The native view must stay attached while `connecting`: Chromium will not start/finish a
      // navigation on a detached WebContentsView. Only a failed load is hidden so the renderer's
      // error/retry placeholder is visible instead of Chromium's blank error page.
      return liveState !== 'error'
    }
    if (
      this.splitLayout.primaryAccountId &&
      this.views.has(this.splitLayout.primaryAccountId) &&
      isRenderable(this.splitLayout.primaryAccountId)
    ) {
      desired.add(this.splitLayout.primaryAccountId)
    }
    if (
      this.splitLayout.enabled &&
      this.splitLayout.secondaryAccountId &&
      this.views.has(this.splitLayout.secondaryAccountId) &&
      isRenderable(this.splitLayout.secondaryAccountId)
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
          this.attachedViews.add(targetId)
        } catch {
          // Ignore addChildView errors if host window is closing.
        }
      }
      managed.view.setVisible?.(true)
      this.shownViews.add(targetId)
      managed.view.webContents.invalidate?.()
    }

    this.applyCurrentBounds()
  }

  private applyCurrentBounds(): void {
    const primaryId = this.splitLayout.primaryAccountId
    const secondaryId = this.splitLayout.enabled ? this.splitLayout.secondaryAccountId : null

    if (primaryId && this.attachedViews.has(primaryId) && this.currentBounds.primary) {
      const primary = this.views.get(primaryId)
      primary?.view.setBounds(this.currentBounds.primary)
      primary?.view.webContents.invalidate?.()
    }
    if (secondaryId && this.attachedViews.has(secondaryId) && this.currentBounds.secondary) {
      const secondary = this.views.get(secondaryId)
      secondary?.view.setBounds(this.currentBounds.secondary)
      secondary?.view.webContents.invalidate?.()
    }
  }

  private detachViewFromWindow(accountId: string, view: WebContentsViewLike): void {
    if (!this.attachedViews.has(accountId)) return
    this.attachedViews.delete(accountId)
    this.shownViews.delete(accountId)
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
