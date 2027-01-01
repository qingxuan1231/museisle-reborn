import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import * as net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccountDownloadProgress, IsolationAlertEvent } from '@shared/ipc'
import { BLOCKING_PROXY_RULE } from '@shared/proxyUrl'
import {
  applyFingerprintViaCdp,
  buildFingerprintInitScript,
  type CdpDebuggerLike
} from '../../src/main/isolation/fingerprintProfile'
import { LocalProxyBridgeManager } from '../../src/main/isolation/localProxyBridge'
import {
  attachOAuthPopupGuard,
  evaluatePopupOpenRequest,
  installSessionHeaderGuard,
  looksLikeFileDownloadUrl,
  unwrapMetaLinkRedirectUrl
} from '../../src/main/isolation/oauthGuard'
import {
  clearDirectExitIpCache,
  isLoopbackProxyUrl,
  parseCloudflareTrace,
  suggestGeoProfileForCountry,
  verifyAccountEgress
} from '../../src/main/isolation/proxyHealthCheck'
import {
  detectSystemProxy,
  parsePacProxyString,
  resolveConfiguredRelayProxy
} from '../../src/main/isolation/systemProxy'
import type {
  BrowserWindowLike,
  DownloadItemLike,
  SessionLike,
  WebContentsLike,
  WebContentsViewLike
} from '../../src/main/isolation/runtimeProvider'
import {
  ElectronIsolatedRuntime,
  MUSE_ENTRY_URL,
  getAccountPartition,
  type CreateViewParams
} from '../../src/main/isolation/viewManager'
import { AppStore } from '../../src/main/store/appStore'

// -----------------------------------------------------------------------------
// Mock Electron harness (session, WebContentsView, BrowserWindow, CDP debugger)
// -----------------------------------------------------------------------------

interface MockSession extends SessionLike {
  proxyCalls: Array<{ mode?: string; proxyRules?: string; proxyBypassRules?: string }>
  closeAllCalls: number
  clearedStorage: boolean
  clearedCache: boolean
  headerHandler?: (
    details: { url: string; requestHeaders: Record<string, string> },
    callback: (response: { requestHeaders?: Record<string, string> }) => void
  ) => void
  requestHandler?: (
    details: { url: string; resourceType?: string },
    callback: (response: { redirectURL?: string }) => void
  ) => void
  downloadHandler?: (event: unknown, item: DownloadItemLike, webContents: unknown) => void
}

function createMockSession(): MockSession {
  const ses: MockSession = {
    proxyCalls: [],
    closeAllCalls: 0,
    clearedStorage: false,
    clearedCache: false,
    webRequest: {
      onBeforeSendHeaders(listener) {
        ses.headerHandler = listener ?? undefined
      },
      onBeforeRequest(listener) {
        ses.requestHandler = listener ?? undefined
      }
    },
    async setProxy(config) {
      ses.proxyCalls.push(config)
    },
    async closeAllConnections() {
      ses.closeAllCalls += 1
    },
    async clearStorageData() {
      ses.clearedStorage = true
    },
    async clearCache() {
      ses.clearedCache = true
    },
    on(event, listener) {
      if (event === 'will-download') {
        ses.downloadHandler = listener
      }
    }
  }
  return ses
}

interface MockCdpDebugger extends CdpDebuggerLike {
  commands: Array<{ method: string; params?: Record<string, unknown> }>
  emitCdpMessage(method: string, params: Record<string, unknown>): void
}

function createMockDebugger(): MockCdpDebugger {
  let attached = false
  const messageListeners: Array<
    (event: unknown, method: string, params: Record<string, unknown>, sessionId?: string) => void
  > = []
  const dbg: MockCdpDebugger = {
    commands: [],
    isAttached: () => attached,
    attach: () => {
      attached = true
    },
    detach: () => {
      attached = false
    },
    async sendCommand(method, params) {
      dbg.commands.push({ method, params })
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return { identifier: 'fp-script-1' }
      }
      return {}
    },
    on(event, listener) {
      if (event === 'message') messageListeners.push(listener)
    },
    removeListener(event, listener) {
      if (event !== 'message') return
      const idx = messageListeners.indexOf(listener)
      if (idx !== -1) messageListeners.splice(idx, 1)
    },
    emitCdpMessage(method, params) {
      for (const listener of [...messageListeners]) {
        listener(null, method, params)
      }
    }
  }
  return dbg
}

interface CreatedViewRecord {
  params: CreateViewParams
  view: WebContentsViewLike
  loadedUrls: string[]
  webrtcPolicies: string[]
  backgroundThrottling: boolean[]
  backgroundColors: string[]
  closed: boolean
  cdp: MockCdpDebugger
  emit: (event: string, ...args: unknown[]) => void
}

function createMockHarness() {
  const sessions = new Map<string, MockSession>()
  const createdViews: CreatedViewRecord[] = []
  let nextWcId = 100

  const getSession = (partition: string): MockSession => {
    let ses = sessions.get(partition)
    if (!ses) {
      ses = createMockSession()
      sessions.set(partition, ses)
    }
    return ses
  }

  const createView = (params: CreateViewParams): WebContentsViewLike => {
    const id = nextWcId++
    const loadedUrls: string[] = []
    const webrtcPolicies: string[] = []
    const backgroundThrottling: boolean[] = []
    const backgroundColors: string[] = []
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const cdp = createMockDebugger()
    let destroyed = false
    let currentUrl = ''

    const emit = (event: string, ...args: unknown[]): void => {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args)
      }
    }

    const wc: WebContentsLike = {
      id,
      debugger: cdp,
      isDestroyed: () => destroyed,
      async loadURL(url: string) {
        currentUrl = url
        loadedUrls.push(url)
        emit('did-finish-load')
      },
      reload() {
        loadedUrls.push(`reload:${currentUrl}`)
      },
      getURL: () => currentUrl,
      getTitle: () => 'Muse',
      setUserAgent: () => undefined,
      setWebRTCIPHandlingPolicy(policy: string) {
        webrtcPolicies.push(policy)
      },
      setBackgroundThrottling(allowed: boolean) {
        backgroundThrottling.push(allowed)
      },
      openDevTools: () => undefined,
      close() {
        destroyed = true
        record.closed = true
      },
      async executeJavaScript<T = unknown>() {
        return undefined as T
      },
      send: () => undefined,
      setWindowOpenHandler: () => undefined,
      on(event, listener) {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
      }
    }

    const view: WebContentsViewLike = {
      webContents: wc,
      setBounds: () => undefined,
      setVisible: () => undefined,
      setBackgroundColor: (color: string) => {
        backgroundColors.push(color)
      }
    }

    const record: CreatedViewRecord = {
      params,
      view,
      loadedUrls,
      webrtcPolicies,
      backgroundThrottling,
      backgroundColors,
      closed: false,
      cdp,
      emit
    }
    createdViews.push(record)
    return view
  }

  const attachedViews = new Set<WebContentsViewLike>()
  const window: BrowserWindowLike = {
    isDestroyed: () => false,
    contentView: {
      addChildView: (v) => {
        attachedViews.add(v)
      },
      removeChildView: (v) => {
        attachedViews.delete(v)
      }
    }
  }

  return {
    sessions,
    createdViews,
    attachedViews,
    window,
    deps: {
      fromPartition: getSession,
      createView
    }
  }
}

const tempDirs: string[] = []
function makeStore(): AppStore {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-iso-test-'))
  tempDirs.push(dir)
  return new AppStore(dir)
}

afterEach(() => {
  clearDirectExitIpCache()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('proxyHealthCheck & pre-launch anti-chain-ban egress verification', () => {
  it('parses Cloudflare trace and maps country to timezone/locale', () => {
    const parsed = parseCloudflareTrace('fl=123\nip=203.0.113.42\nloc=JP\ncolo=NRT\n')
    expect(parsed).toEqual({ exitIp: '203.0.113.42', country: 'JP' })

    const geo = suggestGeoProfileForCountry('JP')
    expect(geo).toEqual({
      timezone: 'Asia/Tokyo',
      locale: 'ja-JP',
      acceptLanguage: 'ja-JP,ja;q=0.9,en-US;q=0.7,en;q=0.6'
    })
  })

  it('blocks strictProxyOnly accounts when no proxy is assigned', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'Muse A', strictProxyOnly: true })

    const res = await verifyAccountEgress({
      account: acc,
      proxyUrl: undefined,
      otherAccounts: [acc],
      enforceExitIpCheck: true
    })

    expect(res.ok).toBe(false)
    expect(res.collision.reason).toBe('probe_failed')
  })

  it('blocks launch when remote proxy exit IP matches host direct IP (leak prevention)', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'Muse Leak', strictProxyOnly: true })

    const res = await verifyAccountEgress({
      account: acc,
      proxyUrl: 'http://proxy.example.net:8080',
      otherAccounts: [acc],
      enforceExitIpCheck: true,
      directExitIp: '198.51.100.77',
      probeOptions: {
        fetchImpl: async () => new Response('ip=198.51.100.77\nloc=US\n', { status: 200 })
      }
    })

    expect(res.ok).toBe(false)
    expect(res.collision.reason).toBe('matches_direct_ip')
  })

  it('allows loopback proxy (Clash/TUN) even if exit IP matches host TUN IP, while still enforcing cross-account collision and fail-closed reachability', async () => {
    expect(isLoopbackProxyUrl('http://127.0.0.1:7890')).toBe(true)
    expect(isLoopbackProxyUrl('socks5://localhost:7891')).toBe(true)
    expect(isLoopbackProxyUrl('http://[::1]:7890')).toBe(true)
    expect(isLoopbackProxyUrl('http://proxy.example.net:8080')).toBe(false)
    expect(isLoopbackProxyUrl(undefined)).toBe(false)

    const store = makeStore()
    const acc1 = await store.createAccount({ name: 'Muse Clash 1', strictProxyOnly: true })
    const acc2 = await store.createAccount({ name: 'Muse Clash 2', strictProxyOnly: true })

    const directProbeCalls: Array<string | undefined> = []
    const okRes = await verifyAccountEgress({
      account: acc1,
      proxyUrl: 'http://127.0.0.1:7890',
      otherAccounts: [acc1],
      enforceExitIpCheck: true,
      directExitIp: '203.0.113.55',
      probeOptions: {
        fetchImpl: async (proxyUrl) => {
          directProbeCalls.push(proxyUrl)
          return new Response('ip=203.0.113.55\nloc=JP\n', { status: 200 })
        }
      }
    })
    expect(okRes.ok).toBe(true)
    expect(okRes.probe?.exitIp).toBe('203.0.113.55')
    // Must not issue a redundant direct-IP probe for loopback proxies.
    expect(directProbeCalls).toEqual(['http://127.0.0.1:7890'])

    // Cross-account exit-IP collision MUST still block a second account on the same exit IP.
    const updated1 = await store.updateAccount(acc1.id, { lastVerifiedExitIp: '203.0.113.55' })
    const collisionRes = await verifyAccountEgress({
      account: acc2,
      proxyUrl: 'socks5://localhost:7891',
      otherAccounts: [updated1, acc2],
      enforceExitIpCheck: true,
      directExitIp: '203.0.113.55',
      probeOptions: {
        fetchImpl: async () => new Response('ip=203.0.113.55\nloc=JP\n', { status: 200 })
      }
    })
    expect(collisionRes.ok).toBe(false)
    expect(collisionRes.collision.reason).toBe('collides_with_account')
    expect(collisionRes.collision.collidingAccountId).toBe(acc1.id)

    // Unreachable loopback proxy MUST still fail closed.
    const failedRes = await verifyAccountEgress({
      account: acc2,
      proxyUrl: 'http://[::1]:7890',
      otherAccounts: [updated1, acc2],
      enforceExitIpCheck: true,
      probeOptions: {
        fetchImpl: async () => {
          throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), {
            code: 'ECONNREFUSED'
          })
        }
      }
    })
    expect(failedRes.ok).toBe(false)
    expect(failedRes.collision.reason).toBe('probe_failed')
  })

  it('blocks launch when exit IP collides with another active account', async () => {
    const store = makeStore()
    const acc1 = await store.createAccount({ name: 'Muse One', strictProxyOnly: true })
    const updated1 = await store.updateAccount(acc1.id, { lastVerifiedExitIp: '203.0.113.99' })
    const acc2 = await store.createAccount({ name: 'Muse Two', strictProxyOnly: true })

    const res = await verifyAccountEgress({
      account: acc2,
      proxyUrl: 'http://127.0.0.1:8081',
      otherAccounts: [updated1, acc2],
      enforceExitIpCheck: true,
      directExitIp: '198.51.100.1',
      probeOptions: {
        fetchImpl: async () => new Response('ip=203.0.113.99\nloc=SG\n', { status: 200 })
      }
    })

    expect(res.ok).toBe(false)
    expect(res.collision.reason).toBe('collides_with_account')
    expect(res.collision.collidingAccountId).toBe(acc1.id)
  })

  it('passes when exit IP is unique and distinct from direct IP', async () => {
    const store = makeStore()
    const acc1 = await store.createAccount({ name: 'Muse One', strictProxyOnly: true })
    const updated1 = await store.updateAccount(acc1.id, { lastVerifiedExitIp: '203.0.113.99' })
    const acc2 = await store.createAccount({ name: 'Muse Two', strictProxyOnly: true })

    const res = await verifyAccountEgress({
      account: acc2,
      proxyUrl: 'http://127.0.0.1:8082',
      otherAccounts: [updated1, acc2],
      enforceExitIpCheck: true,
      directExitIp: '198.51.100.1',
      probeOptions: {
        fetchImpl: async () => new Response('ip=203.0.113.100\nloc=JP\n', { status: 200 })
      }
    })

    expect(res.ok).toBe(true)
    expect(res.probe?.exitIp).toBe('203.0.113.100')
    expect(res.suggestedTimezone).toBe('Asia/Tokyo')
    expect(res.suggestedLocale).toBe('ja-JP')
  })
})

describe('fingerprintProfile & oauthGuard', () => {
  it('applies frozen CDP fingerprint overrides without injecting __museIsleTeamBridge', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'FP Test', visibility: 'standalone' })
    const dbg = createMockDebugger()

    const result = await applyFingerprintViaCdp({ debugger: dbg }, acc.fingerprint)
    expect(result.applied).toBe(true)

    const methods = dbg.commands.map((c) => c.method)
    expect(methods).toContain('Emulation.setTimezoneOverride')
    expect(methods).toContain('Emulation.setLocaleOverride')
    expect(methods).toContain('Network.setUserAgentOverride')
    expect(methods).toContain('Page.addScriptToEvaluateOnNewDocument')

    const script = buildFingerprintInitScript(acc.fingerprint)
    expect(script).not.toContain('__museIsleTeamBridge')
    expect(script).toContain(String(acc.fingerprint.noiseSeed >>> 0))
  })

  it('confines OAuth & muse.ai popups to same partition with zero preload and opens external URLs safely', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'OAuth Test', visibility: 'team' })
    const partition = getAccountPartition(acc.id)
    const openedExternal: string[] = []

    const googleRes = evaluatePopupOpenRequest('https://accounts.google.com/o/oauth2/v2/auth', {
      partition,
      fingerprint: acc.fingerprint,
      openExternal: (u) => {
        openedExternal.push(u)
      }
    })
    expect(googleRes.action).toBe('allow')
    expect(googleRes.overrideBrowserWindowOptions?.webPreferences).toMatchObject({
      partition,
      preload: undefined,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    })

    const externalRes = evaluatePopupOpenRequest('https://docs.example.com/guide', {
      partition,
      fingerprint: acc.fingerprint,
      openExternal: (u) => {
        openedExternal.push(u)
      }
    })
    expect(externalRes.action).toBe('deny')
    expect(openedExternal).toEqual(['https://docs.example.com/guide'])

    // File-download popups stay inside the account session instead of opening externally.
    const routedDownloads: string[] = []
    const zipUrl = 'https://files.muse.ai/export/cold-03-suyuan-momo.zip?sig=abc'
    const zipRes = evaluatePopupOpenRequest(zipUrl, {
      partition,
      fingerprint: acc.fingerprint,
      openExternal: (u) => {
        openedExternal.push(u)
      },
      downloadUrl: (u) => routedDownloads.push(u)
    })
    expect(zipRes.action).toBe('deny')
    expect(routedDownloads).toEqual([zipUrl])
    expect(openedExternal).not.toContain(zipUrl)
    expect(looksLikeFileDownloadUrl('https://docs.example.com/guide')).toBe(false)
    expect(looksLikeFileDownloadUrl('https://files.example.com/archive.zip')).toBe(true)
    expect(
      looksLikeFileDownloadUrl('https://files.example.com/export?filename=cold-03.zip')
    ).toBe(true)

    // Unified header guard strips Electron UA leaks and injects consistent Client Hints.
    const ses = createMockSession()
    installSessionHeaderGuard(ses, acc.fingerprint)
    let rewritten: Record<string, string> | undefined
    ses.headerHandler?.(
      {
        url: 'https://accounts.google.com/signin',
        requestHeaders: { 'user-agent': 'Electron/35.0.0' }
      },
      (resp) => {
        rewritten = resp.requestHeaders
      }
    )
    expect(rewritten?.['User-Agent']).not.toContain('Electron/')
    expect(rewritten?.['Sec-CH-UA']).toContain('Google Chrome')
    expect(rewritten?.['Sec-CH-UA-Full-Version-List']).toBeDefined()
  })

  it('unwraps l.meta.ai OAuth handoff links and retries transient popup load failures', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'Meta Handoff Test', visibility: 'team' })
    const partition = getAccountPartition(acc.id)
    const githubAuth =
      'https://github.com/login/oauth/authorize?response_type=code&client_id=abc&redirect_uri=https%3A%2F%2Fagent.meta.ai%2Fapi%2Fhatch%2Foauth%2Fcallback'
    const wrappedUrl = `https://l.meta.ai/?u=${encodeURIComponent(githubAuth)}&h=sig`

    expect(unwrapMetaLinkRedirectUrl(wrappedUrl)).toBe(githubAuth)
    expect(unwrapMetaLinkRedirectUrl('https://muse.ai/thread/1')).toBeNull()

    const openedExternal: string[] = []
    const wrappedPopup = evaluatePopupOpenRequest(wrappedUrl, {
      partition,
      fingerprint: acc.fingerprint,
      openExternal: (u) => {
        openedExternal.push(u)
      }
    })
    expect(wrappedPopup.action).toBe('allow')
    expect(wrappedPopup.overrideBrowserWindowOptions?.webPreferences).toMatchObject({ partition })
    expect(openedExternal).toEqual([])

    const wrappedExternal = `https://l.meta.ai/?u=${encodeURIComponent('https://example.com/outside')}`
    const externalPopup = evaluatePopupOpenRequest(wrappedExternal, {
      partition,
      fingerprint: acc.fingerprint,
      openExternal: (u) => {
        openedExternal.push(u)
      }
    })
    expect(externalPopup.action).toBe('deny')
    expect(openedExternal).toEqual(['https://example.com/outside'])

    const ses = createMockSession()
    installSessionHeaderGuard(ses, acc.fingerprint)
    let redirected: string | undefined
    ses.requestHandler?.({ url: wrappedUrl, resourceType: 'mainFrame' }, (resp) => {
      redirected = resp.redirectURL
    })
    expect(redirected).toBe(githubAuth)
    let untouched: { redirectURL?: string } | undefined
    ses.requestHandler?.({ url: wrappedUrl, resourceType: 'subFrame' }, (resp) => {
      untouched = resp
    })
    expect(untouched?.redirectURL).toBeUndefined()

    // Popup child retries transient main-frame failures at most twice, ignoring ERR_ABORTED.
    const parentListeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const childListeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const childLoaded: string[] = []
    let destroyed = false
    const parent = {
      debugger: createMockDebugger(),
      setWindowOpenHandler: () => undefined,
      setUserAgent: () => undefined,
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = parentListeners.get(event) ?? []
        list.push(listener)
        parentListeners.set(event, list)
      }
    }
    const child = {
      debugger: createMockDebugger(),
      isDestroyed: () => destroyed,
      setWindowOpenHandler: () => undefined,
      setUserAgent: () => undefined,
      loadURL: (url: string) => {
        childLoaded.push(url)
      },
      on: (event: string, listener: (...args: unknown[]) => void) => {
        const list = childListeners.get(event) ?? []
        list.push(listener)
        childListeners.set(event, list)
      }
    }
    const emitChild = (event: string, ...args: unknown[]): void => {
      for (const fn of childListeners.get(event) ?? []) fn({}, ...args)
    }

    vi.useFakeTimers()
    try {
      attachOAuthPopupGuard(parent, { partition, fingerprint: acc.fingerprint })
      for (const fn of parentListeners.get('did-create-window') ?? []) fn({ webContents: child })
      emitChild('did-fail-load', -3, 'ERR_ABORTED', githubAuth, true)
      await vi.advanceTimersByTimeAsync(800)
      expect(childLoaded).toEqual([])

      emitChild('did-fail-load', -7, 'ERR_TIMED_OUT', githubAuth, true)
      await vi.advanceTimersByTimeAsync(800)
      expect(childLoaded).toEqual([githubAuth])

      emitChild('did-fail-load', -118, 'ERR_CONNECTION_TIMED_OUT', githubAuth, true)
      await vi.advanceTimersByTimeAsync(1500)
      expect(childLoaded).toEqual([githubAuth, githubAuth])

      emitChild('did-fail-load', -7, 'ERR_TIMED_OUT', githubAuth, true)
      await vi.advanceTimersByTimeAsync(3000)
      expect(childLoaded).toEqual([githubAuth, githubAuth])

      destroyed = true
      emitChild('did-fail-load', -7, 'ERR_TIMED_OUT', githubAuth, true)
      await vi.advanceTimersByTimeAsync(3000)
      expect(childLoaded).toEqual([githubAuth, githubAuth])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('ElectronIsolatedRuntime: Fail-Closed, collision rejection, standalone zero-preload & warm pool', () => {
  it('forwards live progress for files downloaded from inside an account view', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45558')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()
    const acc = await store.createAccount({ name: 'Download Muse', strictProxyOnly: false })
    const progress: AccountDownloadProgress[] = []

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => undefined,
      onDownloadProgress: (item) => progress.push(item)
    })
    runtime.attachWindow(harness.window)
    await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })

    const ses = harness.sessions.get(getAccountPartition(acc.id))!
    expect(ses.downloadHandler).toBeDefined()

    const itemListeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const itemEmit = (event: string, ...args: unknown[]): void => {
      for (const fn of itemListeners.get(event) ?? []) fn(...args)
    }
    let received = 0
    let total = 1000
    let savePath = ''
    const item: DownloadItemLike = {
      getFilename: () => 'cold-06-supplement.zip',
      getTotalBytes: () => total,
      getReceivedBytes: () => received,
      getState: () => 'progressing',
      getSavePath: () => savePath,
      on: (event, listener) => {
        const list = itemListeners.get(event) ?? []
        list.push(listener)
        itemListeners.set(event, list)
      },
      once: (event, listener) => {
        const list = itemListeners.get(event) ?? []
        list.push(listener)
        itemListeners.set(event, list)
      }
    }

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    try {
      ses.downloadHandler!(null, item, null)
      expect(progress[0]).toMatchObject({
        accountId: acc.id,
        fileName: 'cold-06-supplement.zip',
        receivedBytes: 0,
        totalBytes: 1000,
        percent: 0,
        state: 'progressing'
      })

      nowSpy.mockReturnValue(1_600)
      received = 500
      itemEmit('updated', null, 'progressing')
      expect(progress.at(-1)).toMatchObject({ receivedBytes: 500, percent: 50, state: 'progressing' })
      expect(progress.at(-1)!.bytesPerSecond).toBeGreaterThan(0)

      nowSpy.mockReturnValue(2_400)
      received = 1000
      savePath = 'C:\\Users\\demo\\Downloads\\cold-06-supplement.zip'
      itemEmit('done', null, 'completed')
      expect(progress.at(-1)).toMatchObject({
        receivedBytes: 1000,
        totalBytes: 1000,
        percent: 100,
        state: 'completed',
        savePath: 'C:\\Users\\demo\\Downloads\\cold-06-supplement.zip'
      })
      expect(progress.at(-1)!.bytesPerSecond).toBeUndefined()
    } finally {
      nowSpy.mockRestore()
    }

    await runtime.dispose()
  })

  it('shows live progress for page-driven fetch downloads via CDP network events', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45559')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()
    const acc = await store.createAccount({ name: 'XHR Download Muse', strictProxyOnly: false })
    const progress: AccountDownloadProgress[] = []

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => undefined,
      onDownloadProgress: (item) => progress.push(item)
    })
    runtime.attachWindow(harness.window)
    await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })
    const record = harness.createdViews[0]!

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(5_000)
    try {
      record.cdp.emitCdpMessage('Network.responseReceived', {
        requestId: 'req-1',
        type: 'Fetch',
        response: {
          url: 'https://files.muse.ai/export/cold-03-suyuan-momo.zip?sig=abc',
          status: 200,
          mimeType: 'application/zip',
          headers: { 'Content-Length': '1000000' }
        }
      })
      expect(progress[0]).toMatchObject({
        accountId: acc.id,
        fileName: 'cold-03-suyuan-momo.zip',
        receivedBytes: 0,
        totalBytes: 1_000_000,
        percent: 0,
        state: 'progressing'
      })

      nowSpy.mockReturnValue(5_600)
      record.cdp.emitCdpMessage('Network.dataReceived', {
        requestId: 'req-1',
        dataLength: 400_000,
        encodedDataLength: 400_000
      })
      expect(progress.at(-1)).toMatchObject({
        receivedBytes: 400_000,
        totalBytes: 1_000_000,
        percent: 40,
        state: 'progressing'
      })
      expect(progress.at(-1)!.bytesPerSecond).toBeGreaterThan(0)

      nowSpy.mockReturnValue(6_400)
      record.cdp.emitCdpMessage('Network.loadingFinished', {
        requestId: 'req-1',
        encodedDataLength: 1_000_000
      })
      expect(progress.at(-1)).toMatchObject({
        receivedBytes: 1_000_000,
        totalBytes: 1_000_000,
        percent: 100,
        state: 'completed'
      })
    } finally {
      nowSpy.mockRestore()
    }

    await runtime.dispose()
  })

  it('shows an immediate placeholder row when the Muse page download button enters 下载中 state', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45559')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()
    const acc = await store.createAccount({ name: 'DOM Download Muse', strictProxyOnly: false })
    const progress: AccountDownloadProgress[] = []

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => undefined,
      onDownloadProgress: (item) => progress.push(item)
    })
    runtime.attachWindow(harness.window)
    await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })
    const record = harness.createdViews[0]!

    let domState: { active: boolean; fileName: string } = {
      active: true,
      fileName: 'cold-01-core-records.zip'
    }
    record.view.webContents.executeJavaScript = (async () => domState) as never

    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(10_000)
    try {
      await runtime.scanPageDownloadsNow()
      expect(progress).toHaveLength(1)
      expect(progress[0]).toMatchObject({
        accountId: acc.id,
        fileName: 'cold-01-core-records.zip',
        receivedBytes: 0,
        totalBytes: 0,
        state: 'progressing'
      })
      expect(progress[0]!.id.startsWith('dom:')).toBe(true)

      // If the page ends on its own without a real transfer, the placeholder completes after linger.
      domState = { active: false, fileName: '' }
      nowSpy.mockReturnValue(12_500)
      await runtime.scanPageDownloadsNow()
      expect(progress.at(-1)).toMatchObject({ state: 'completed' })
      expect(progress.at(-1)!.id.startsWith('dom:')).toBe(true)

      // A new click raises a new placeholder immediately, then the real transfer replaces it.
      domState = { active: true, fileName: 'cold-02-other.zip' }
      nowSpy.mockReturnValue(13_000)
      await runtime.scanPageDownloadsNow()
      expect(progress.at(-1)).toMatchObject({
        fileName: 'cold-02-other.zip',
        state: 'progressing'
      })
      expect(progress.at(-1)!.id.startsWith('dom:')).toBe(true)

      record.cdp.emitCdpMessage('Network.responseReceived', {
        requestId: 'req-dom-1',
        type: 'Fetch',
        response: {
          url: 'https://files.muse.ai/export/cold-01-core-records.zip',
          status: 200,
          mimeType: 'application/zip',
          headers: { 'Content-Length': '2500000' }
        }
      })
      expect(progress.at(-1)!.id.startsWith('net:')).toBe(true)
    } finally {
      nowSpy.mockRestore()
    }

    await runtime.dispose()
  })

  it('enforces Fail-Closed (BLOCKING_PROXY_RULE) and never loads muse.ai when proxy is missing', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const alerts: IsolationAlertEvent[] = []
    const acc = await store.createAccount({ name: 'Strict NoProxy', strictProxyOnly: true })

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      electronDeps: harness.deps,
      onIsolationAlert: (a) => alerts.push(a)
    })
    runtime.attachWindow(harness.window)

    const snapshot = await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })

    expect(snapshot.liveState).toBe('blocked')
    expect(snapshot.network.proxyStatus).toBe('blocked_fail_closed')
    expect(harness.createdViews.length).toBe(0)
    const ses = harness.sessions.get(getAccountPartition(acc.id))!
    expect(ses.proxyCalls.some((p) => p.proxyRules === BLOCKING_PROXY_RULE)).toBe(true)
    expect(alerts.some((a) => a.code === 'proxy_fail_closed')).toBe(true)
    await runtime.dispose()
  })

  it('blocks activation and applies BLOCKING_PROXY_RULE on exit-IP collision', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const alerts: IsolationAlertEvent[] = []

    const acc1 = await store.createAccount({ name: 'Existing Muse', strictProxyOnly: true })
    await store.updateAccount(acc1.id, { lastVerifiedExitIp: '203.0.113.55' })
    const acc2 = await store.createAccount({ name: 'Colliding Muse', strictProxyOnly: true })

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      electronDeps: harness.deps,
      resolveProxyUrl: async () => 'http://127.0.0.1:9999',
      verifyEgress: async (params) =>
        verifyAccountEgress({
          ...params,
          directExitIp: '198.51.100.1',
          probeOptions: {
            fetchImpl: async () => new Response('ip=203.0.113.55\nloc=US\n', { status: 200 })
          }
        }),
      onIsolationAlert: (a) => alerts.push(a)
    })

    const snap = await runtime.activateAccount(acc2.id, { x: 0, y: 0, width: 800, height: 600 })
    expect(snap.liveState).toBe('blocked')
    expect(snap.network.proxyStatus).toBe('blocked_fail_closed')
    expect(harness.createdViews.length).toBe(0)
    expect(alerts.some((a) => a.code === 'exit_ip_collision')).toBe(true)
    await runtime.dispose()
  })

  it('attaches museTeamPreload ONLY to team accounts, NEVER to standalone, and recreates view on visibility switch', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45555')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const teamAcc = await store.createAccount({
      name: 'Team Muse',
      visibility: 'team',
      strictProxyOnly: true
    })
    const standaloneAcc = await store.createAccount({
      name: 'Private Muse',
      visibility: 'standalone',
      strictProxyOnly: true
    })

    const ipByAccount: Record<string, string> = {
      [teamAcc.id]: '203.0.113.10',
      [standaloneAcc.id]: '203.0.113.11'
    }

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => 'http://127.0.0.1:8888',
      verifyEgress: async (params) => ({
        ok: true,
        probe: {
          ok: true,
          exitIp: ipByAccount[params.account.id]!,
          country: 'US',
          latencyMs: 35,
          checkedAt: Date.now()
        },
        collision: { ok: true, exitIp: ipByAccount[params.account.id]! }
      })
    })
    runtime.attachWindow(harness.window)

    const teamSnap = await runtime.activateAccount(teamAcc.id, { x: 0, y: 0, width: 800, height: 600 })
    expect(teamSnap.network.bridgeInjected).toBe(true)
    expect(harness.createdViews[0]!.params.preloadPath).toBe('/mock/museTeamPreload.js')
    expect(harness.createdViews[0]!.webrtcPolicies).toEqual(['disable_non_proxied_udp'])
    expect(harness.createdViews[0]!.loadedUrls).toEqual(['about:blank', MUSE_ENTRY_URL])

    const standaloneSnap = await runtime.activateAccount(standaloneAcc.id, {
      x: 0,
      y: 0,
      width: 800,
      height: 600
    })
    expect(standaloneSnap.network.bridgeInjected).toBe(false)
    expect(harness.createdViews[1]!.params.preloadPath).toBeUndefined()
    expect(harness.createdViews[1]!.webrtcPolicies).toEqual(['disable_non_proxied_udp'])

    // Flip team -> standalone: view MUST be destroyed and recreated with preload: undefined.
    await runtime.activateAccount(teamAcc.id, { x: 0, y: 0, width: 800, height: 600 })
    await store.updateAccount(teamAcc.id, { visibility: 'standalone' })
    await runtime.handleVisibilityChanged(teamAcc.id)

    expect(harness.createdViews[0]!.closed).toBe(true)
    const recreated = harness.createdViews[2]!
    expect(recreated.params.account.id).toBe(teamAcc.id)
    expect(recreated.params.preloadPath).toBeUndefined()
    expect(runtime.getAccountRuntimeSnapshot(teamAcc.id).network.bridgeInjected).toBe(false)

    await runtime.dispose()
  })

  it('respects warmPoolSize, protects pinned accounts, quarantines & purges cleanly', async () => {
    const store = makeStore()
    await store.updateSettings({ isolation: { warmPoolSize: 1 } as never })
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45556')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const { added } = await store.addProxySlots([
      { creds: { scheme: 'http', host: '10.0.0.1', port: 8080 } }
    ])

    const a1 = await store.createAccount({
      name: 'Pinned',
      pinned: true,
      proxySlotId: added[0]!.id,
      strictProxyOnly: false
    })
    const a2 = await store.createAccount({ name: 'Evictable', strictProxyOnly: false })
    const a3 = await store.createAccount({ name: 'Newest', strictProxyOnly: false })

    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => undefined
    })
    runtime.attachWindow(harness.window)

    await runtime.activateAccount(a1.id, { x: 0, y: 0, width: 800, height: 600 })
    await runtime.activateAccount(a2.id, { x: 0, y: 0, width: 800, height: 600 })
    await runtime.activateAccount(a3.id, { x: 0, y: 0, width: 800, height: 600 })

    // Unpinned capacity is 1: pinned `a1` is exempt + active `a3` stays; inactive unpinned `a2` is evicted.
    expect(runtime.getAccountRuntimeSnapshot(a1.id).isWarm).toBe(true)
    expect(runtime.getAccountRuntimeSnapshot(a2.id).isWarm).toBe(false)
    expect(runtime.getAccountRuntimeSnapshot(a3.id).isWarm).toBe(true)

    // Quarantine `a1`: Fail-Closed proxy rule + proxy slot permanently quarantined.
    const qRes = await runtime.quarantineAccountProxy(a1.id, 'Checkpoint detected')
    expect(qRes.account.health).toBe('quarantined')
    expect(qRes.proxySlot?.status).toBe('quarantined')
    expect(runtime.getAccountRuntimeSnapshot(a1.id).network.proxyStatus).toBe('blocked_fail_closed')

    // Purge partition `a3`: clears storage & cache and destroys view.
    await runtime.purgeAccountPartition(a3.id)
    const ses3 = harness.sessions.get(getAccountPartition(a3.id))!
    expect(ses3.clearedStorage).toBe(true)
    expect(ses3.clearedCache).toBe(true)
    expect(runtime.getAccountRuntimeSnapshot(a3.id).isWarm).toBe(false)

    await runtime.dispose()
  })

  it('does not evict recently opened unpinned accounts when pinned accounts are present', async () => {
    const store = makeStore()
    await store.updateSettings({ isolation: { warmPoolSize: 4 } as never })
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45559')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const pinnedA = await store.createAccount({ name: 'Pinned A', pinned: true, strictProxyOnly: false })
    const pinnedB = await store.createAccount({ name: 'Pinned B', pinned: true, strictProxyOnly: false })
    const u1 = await store.createAccount({ name: 'U1', strictProxyOnly: false })
    const u2 = await store.createAccount({ name: 'U2', strictProxyOnly: false })
    const u3 = await store.createAccount({ name: 'U3', strictProxyOnly: false })
    const u4 = await store.createAccount({ name: 'U4', strictProxyOnly: false })

    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => undefined
    })
    runtime.attachWindow(harness.window)
    await runtime.handleAccountPinnedChanged(pinnedA.id, true)
    await runtime.handleAccountPinnedChanged(pinnedB.id, true)
    for (const acc of [u1, u2, u3, u4]) {
      await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })
    }

    // 2 pinned + 4 unpinned views: pinned do not consume the unpinned capacity of 4.
    for (const acc of [pinnedA, pinnedB, u1, u2, u3, u4]) {
      expect(runtime.getAccountRuntimeSnapshot(acc.id).isWarm).toBe(true)
    }
    const createdBefore = harness.createdViews.length
    const u1View = harness.createdViews.find(
      (v) => v.params.account.id === u1.id
    )!
    const u1Loads = u1View.loadedUrls.length

    // Switching back to U1 reuses its existing view without re-creating or re-navigating.
    await runtime.activateAccount(u1.id, { x: 0, y: 0, width: 800, height: 600 })
    expect(harness.createdViews.length).toBe(createdBefore)
    expect(u1View.loadedUrls.length).toBe(u1Loads)

    await runtime.dispose()
  })

  it('prewarms pinned accounts on startup, disables background throttling, and re-evicts after unpin', async () => {
    const store = makeStore()
    await store.updateSettings({ isolation: { warmPoolSize: 1 } as never })
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45557')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const pinnedAcc = await store.createAccount({
      name: 'Pinned Keepalive',
      pinned: true,
      strictProxyOnly: false
    })
    const otherAcc = await store.createAccount({
      name: 'Other',
      strictProxyOnly: false
    })

    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => undefined
    })
    runtime.attachWindow(harness.window)

    // Startup prewarm: pinned view is resident in memory, detached, and unthrottled.
    await runtime.prewarmPinnedAccounts()
    expect(runtime.getAccountRuntimeSnapshot(pinnedAcc.id).isWarm).toBe(true)
    expect(runtime.getAccountRuntimeSnapshot(pinnedAcc.id).isAttached).toBe(false)
    expect(harness.createdViews[0]!.loadedUrls).toContain(MUSE_ENTRY_URL)
    expect(harness.createdViews[0]!.backgroundThrottling.at(-1)).toBe(false)

    // Activating another account must not evict the pinned warm view even at pool size 1.
    await runtime.activateAccount(otherAcc.id, { x: 0, y: 0, width: 800, height: 600 })
    expect(runtime.getAccountRuntimeSnapshot(pinnedAcc.id).isWarm).toBe(true)

    // Unpinning restores throttling and lets the LRU evict it on the next pool trim.
    await store.updateAccount(pinnedAcc.id, { pinned: false })
    await runtime.handleAccountPinnedChanged(pinnedAcc.id, false)
    expect(runtime.getAccountRuntimeSnapshot(pinnedAcc.id).isWarm).toBe(false)

    // Pinning an existing account re-warps it in the background and disables throttling.
    await store.updateAccount(otherAcc.id, { pinned: true })
    await runtime.handleAccountPinnedChanged(otherAcc.id, true)
    expect(runtime.getAccountRuntimeSnapshot(otherAcc.id).isWarm).toBe(true)
    expect(harness.createdViews[1]!.backgroundThrottling.at(-1)).toBe(false)

    await runtime.dispose()
  })

  it('delays window-away idle for unpinned views by the configured minutes while pinned views stay awake', async () => {
    const store = makeStore()
    await store.updateSettings({ isolation: { windowAwayIdleMinutes: 0 } as never })
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45559')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const unpinned = await store.createAccount({
      name: 'Unpinned',
      strictProxyOnly: false
    })
    await store.createAccount({
      name: 'Pinned',
      pinned: true,
      strictProxyOnly: false
    })

    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => undefined
    })
    runtime.attachWindow(harness.window)
    await runtime.activateAccount(unpinned.id, { x: 0, y: 0, width: 800, height: 600 })
    await runtime.prewarmPinnedAccounts()
    const unpinnedView = harness.createdViews[0]!
    const pinnedView = harness.createdViews[1]!
    const lastFocusEmulation = (view: CreatedViewRecord): unknown =>
      view.cdp.commands
        .filter((c) => c.method === 'Emulation.setFocusEmulationEnabled')
        .at(-1)?.params?.enabled
    const focusEvents = (view: CreatedViewRecord): string[] =>
      view.cdp.commands
        .filter((c) => c.method === 'Runtime.evaluate')
        .map((c) => String(c.params?.expression ?? ''))
        .map((expr) => (/dispatchEvent\(new Event\("focus"\)\)/.test(expr) ? 'focus' : /dispatchEvent\(new Event\("blur"\)\)/.test(expr) ? 'blur' : ''))
        .filter(Boolean)
    const flushCdp = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve()
    }
    expect(unpinnedView.backgroundThrottling.at(-1)).toBe(false)
    expect(pinnedView.backgroundThrottling.at(-1)).toBe(false)
    expect(lastFocusEmulation(unpinnedView)).toBe(true)
    expect(lastFocusEmulation(pinnedView)).toBe(true)
    await flushCdp()

    // Delay = 0: leaving the window idles unpinned views immediately; pinned stays awake.
    // Network/timers must never be background-throttled, otherwise Muse drops WebSocket heartbeats
    // and marks the account offline instead of idle.
    runtime.handleHostWindowFocusChanged(false)
    await flushCdp()
    expect(unpinnedView.backgroundThrottling.at(-1)).toBe(false)
    expect(pinnedView.backgroundThrottling.at(-1)).toBe(false)
    expect(lastFocusEmulation(unpinnedView)).toBe(false)
    expect(lastFocusEmulation(pinnedView)).toBe(true)
    expect(focusEvents(unpinnedView).at(-1)).toBe('blur')

    // Returning restores unpinned views immediately.
    runtime.handleHostWindowFocusChanged(true)
    await flushCdp()
    expect(unpinnedView.backgroundThrottling.at(-1)).toBe(false)
    expect(lastFocusEmulation(unpinnedView)).toBe(true)
    expect(focusEvents(unpinnedView).at(-1)).toBe('focus')

    // User-configured delay: stay awake through the grace period, then enter idle.
    await store.updateSettings({ isolation: { windowAwayIdleMinutes: 1 } as never })
    vi.useFakeTimers()
    try {
      runtime.handleHostWindowFocusChanged(false)
      expect(unpinnedView.backgroundThrottling.at(-1)).toBe(false)
      expect(lastFocusEmulation(unpinnedView)).toBe(true)
      vi.advanceTimersByTime(59_000)
      expect(unpinnedView.backgroundThrottling.at(-1)).toBe(false)
      expect(lastFocusEmulation(unpinnedView)).toBe(true)
      vi.advanceTimersByTime(1_000)
      await flushCdp()
      expect(unpinnedView.backgroundThrottling.at(-1)).toBe(false)
      expect(lastFocusEmulation(unpinnedView)).toBe(false)
      expect(focusEvents(unpinnedView).at(-1)).toBe('blur')
      expect(
        unpinnedView.cdp.commands.some(
          (c) =>
            c.method === 'Runtime.evaluate' &&
            String(c.params?.expression ?? '').includes('visibilitychange')
        )
      ).toBe(false)
      expect(runtime.getAccountRuntimeSnapshot(unpinned.id).liveState).toBe('idle')
      expect(pinnedView.backgroundThrottling.at(-1)).toBe(false)
      expect(lastFocusEmulation(pinnedView)).toBe(true)

      // Focusing before the delay elapses cancels the pending idle timer.
      runtime.handleHostWindowFocusChanged(true)
      await flushCdp()
      expect(focusEvents(unpinnedView).at(-1)).toBe('focus')
      runtime.handleHostWindowFocusChanged(false)
      vi.advanceTimersByTime(30_000)
      runtime.handleHostWindowFocusChanged(true)
      await flushCdp()
      expect(unpinnedView.backgroundThrottling.at(-1)).toBe(false)
      expect(lastFocusEmulation(unpinnedView)).toBe(true)
    } finally {
      vi.useRealTimers()
    }

    await runtime.dispose()
  })

  it('auto-reloads an idle view stuck on the Muse error boundary once healthy, but never interrupts streaming', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45560')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const acc = await store.createAccount({ name: 'Error Boundary', strictProxyOnly: false })
    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => undefined,
      verifyEgress: async () => ({
        ok: true,
        probe: {
          ok: true,
          exitIp: '203.0.113.90',
          country: 'JP',
          latencyMs: 12,
          checkedAt: Date.now()
        },
        collision: { ok: true, exitIp: '203.0.113.90' }
      })
    })
    runtime.attachWindow(harness.window)
    await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })

    const record = harness.createdViews[0]!
    let errorVisible = true
    record.view.webContents.executeJavaScript = (async <T = unknown>() =>
      errorVisible as unknown as T) as typeof record.view.webContents.executeJavaScript
    const loadsBefore = record.loadedUrls.length

    // One detection only arms the watcher; the second consecutive hit reloads the stuck view.
    await runtime.scanPageErrorsNow()
    expect(record.loadedUrls.length).toBe(loadsBefore)
    await runtime.scanPageErrorsNow()
    await vi.waitFor(() => {
      expect(record.loadedUrls.length).toBe(loadsBefore + 1)
    })

    // Streaming accounts must never be reloaded by the error-boundary watcher.
    runtime.updateLiveState(acc.id, { liveState: 'streaming' })
    const loadsWhileStreaming = record.loadedUrls.length
    await runtime.scanPageErrorsNow()
    await runtime.scanPageErrorsNow()
    expect(record.loadedUrls.length).toBe(loadsWhileStreaming)

    // Once the error disappears, recovery attempt state is cleared.
    runtime.updateLiveState(acc.id, { liveState: 'idle' })
    errorVisible = false
    await runtime.scanPageErrorsNow()

    await runtime.dispose()
  })

  it('initializes unlaunched strict-proxy accounts in standby, bootstraps about:blank before CDP, ignores subframe load errors, and clears blocked state after checkAccountCollision', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45558')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const acc = await store.createAccount({
      name: 'Cold Start Muse',
      visibility: 'team',
      strictProxyOnly: true
    })

    const timeline: string[] = []
    const teamLoadedEvents: string[] = []
    const origCreateView = harness.deps.createView
    const wrappedDeps = {
      ...harness.deps,
      createView: (params: CreateViewParams) => {
        const view = origCreateView(params)
        const origLoad = view.webContents.loadURL.bind(view.webContents)
        view.webContents.loadURL = async (url: string) => {
          timeline.push(`load:${url}`)
          return origLoad(url)
        }
        const origAttach = view.webContents.debugger.attach.bind(view.webContents.debugger)
        view.webContents.debugger.attach = (version?: string) => {
          timeline.push('cdp:attach')
          return origAttach(version)
        }
        return view
      }
    }

    let allowEgress = false
    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      bridgeManager,
      electronDeps: wrappedDeps,
      resolveProxyUrl: async () => 'http://127.0.0.1:8888',
      verifyEgress: async () =>
        allowEgress
          ? {
              ok: true,
              probe: {
                ok: true,
                exitIp: '203.0.113.77',
                country: 'JP',
                latencyMs: 42,
                checkedAt: Date.now()
              },
              collision: { ok: true, exitIp: '203.0.113.77' }
            }
          : {
              ok: false,
              error: 'Temporary probe timeout',
              collision: { ok: false, reason: 'probe_failed', message: 'Temporary probe timeout' }
            },
      onTeamViewLoaded: (accountId) => {
        teamLoadedEvents.push(accountId)
      }
    })
    runtime.attachWindow(harness.window)

    // Cold-start snapshot MUST be standby/offline (never blocked_fail_closed before launch).
    const initialSnap = runtime.getAccountRuntimeSnapshot(acc.id)
    expect(initialSnap.liveState).toBe('offline')
    expect(initialSnap.network.proxyStatus).toBe('standby')

    // Failing verification transitions to blocked_fail_closed.
    const blockedSnap = await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })
    expect(blockedSnap.liveState).toBe('blocked')
    expect(blockedSnap.network.proxyStatus).toBe('blocked_fail_closed')

    // Re-verifying after proxy recovers clears stale blocked state so UI can re-activate.
    allowEgress = true
    const check = await runtime.checkAccountCollision(acc.id)
    expect(check.ok).toBe(true)
    const recoveredSnap = runtime.getAccountRuntimeSnapshot(acc.id)
    expect(recoveredSnap.liveState).toBe('offline')
    expect(recoveredSnap.network.proxyStatus).toBe('standby')

    // Activation bootstraps about:blank BEFORE CDP attach, then loads MUSE_ENTRY_URL.
    const activeSnap = await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })
    expect(activeSnap.liveState).toBe('idle')
    expect(activeSnap.network.proxyStatus).toBe('connected')
    expect(timeline.indexOf('load:about:blank')).toBeGreaterThanOrEqual(0)
    expect(timeline.indexOf('cdp:attach')).toBeGreaterThan(timeline.indexOf('load:about:blank'))
    expect(timeline.indexOf(`load:${MUSE_ENTRY_URL}`)).toBeGreaterThan(timeline.indexOf('cdp:attach'))
    // `about:blank` must NOT fire `onTeamViewLoaded`; only `MUSE_ENTRY_URL` does.
    expect(teamLoadedEvents).toEqual([acc.id])

    // Subframe did-fail-load MUST NOT mark account as error.
    harness.createdViews[0]!.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://ad.test', false)
    expect(runtime.getAccountRuntimeSnapshot(acc.id).liveState).toBe('idle')

    await runtime.dispose()
  })

  it('reuses already-warm healthy views on repeated activateAccount without re-probing proxy, closing connections, or looping onAccountUpdated', async () => {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45559')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const { added } = await store.addProxySlots([
      { creds: { scheme: 'http', host: '127.0.0.1', port: 7890 } },
      { creds: { scheme: 'http', host: '127.0.0.1', port: 7891 } }
    ])
    const acc = await store.createAccount({
      name: 'Warm Reuse Muse',
      visibility: 'standalone',
      proxySlotId: added[0]!.id,
      strictProxyOnly: true
    })

    let verifyCount = 0
    let accountUpdatedCount = 0
    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async (_account, slot) =>
        slot ? `http://${slot.host}:${slot.port}` : undefined,
      verifyEgress: async () => {
        verifyCount += 1
        return {
          ok: true,
          probe: {
            ok: true,
            exitIp: `203.0.113.${10 + verifyCount}`,
            country: 'JP',
            latencyMs: 200 + verifyCount * 37,
            checkedAt: Date.now()
          },
          collision: { ok: true, exitIp: `203.0.113.${10 + verifyCount}` }
        }
      },
      onAccountUpdated: () => {
        accountUpdatedCount += 1
      }
    })
    runtime.attachWindow(harness.window)

    const bounds = { x: 0, y: 0, width: 800, height: 600 }
    const first = await runtime.activateAccount(acc.id, bounds)
    expect(first.liveState).toBe('idle')
    expect(first.network.latencyMs).toBe(237)
    expect(verifyCount).toBe(1)
    expect(accountUpdatedCount).toBe(1)

    const ses = harness.sessions.get(getAccountPartition(acc.id))!
    const proxyCallsAfterFirst = ses.proxyCalls.length
    const closeAllAfterFirst = ses.closeAllCalls

    // Repeated activations (e.g. layout sync / hideAll + re-show) MUST reuse the warm view.
    await runtime.hideAll()
    const second = await runtime.activateAccount(acc.id, bounds)
    const third = await runtime.activateAccount(acc.id, bounds)

    expect(second.network.latencyMs).toBe(237)
    expect(third.network.latencyMs).toBe(237)
    expect(verifyCount).toBe(1)
    expect(accountUpdatedCount).toBe(1)
    expect(ses.proxyCalls.length).toBe(proxyCallsAfterFirst)
    expect(ses.closeAllCalls).toBe(closeAllAfterFirst)
    expect(harness.createdViews.length).toBe(1)

    // Changing the assigned proxy slot MUST invalidate the fast-path and re-verify egress.
    await store.updateAccount(acc.id, { proxySlotId: added[1]!.id })
    const afterProxyChange = await runtime.activateAccount(acc.id, bounds)
    expect(verifyCount).toBe(2)
    expect(afterProxyChange.network.latencyMs).toBe(274)

    await runtime.dispose()
  })

  it('times out hung CDP commands gracefully instead of deadlocking view preparation', async () => {
    const store = makeStore()
    const acc = await store.createAccount({ name: 'Hung CDP', visibility: 'standalone' })
    const hungDebugger: CdpDebuggerLike = {
      isAttached: () => false,
      attach: () => undefined,
      detach: () => undefined,
      sendCommand: () => new Promise(() => undefined)
    }

    const res = await applyFingerprintViaCdp({ debugger: hungDebugger }, acc.fingerprint, {
      commandTimeoutMs: 30
    })
    expect(res.applied).toBe(false)
    expect(res.error).toContain('CDP command timed out')
  })

  it('LocalProxyBridgeManager forwards HTTP requests and triggers Fail-Closed callback on unexpected close', async () => {
    // Tiny mock upstream HTTP proxy server on loopback
    let upstreamServer: Server | undefined
    const upstreamPort = await new Promise<number>((resolve) => {
      upstreamServer = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`proxied:${req.url}`)
      })
      upstreamServer.listen(0, '127.0.0.1', () => {
        const addr = upstreamServer!.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })

    const manager = new LocalProxyBridgeManager()
    const bridgeErrors: Array<{ accountId: string; err: Error }> = []
    try {
      const localUrl = await manager.start('acc-bridge-1', `http://127.0.0.1:${upstreamPort}`, {
        onBridgeError: (accountId, err) => bridgeErrors.push({ accountId, err })
      })
      expect(localUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)

      const port = Number(new URL(localUrl).port)
      const body = await new Promise<string>((resolve, reject) => {
        const req = createServer
        void req
        import('node:http').then(({ request }) => {
          const clientReq = request(
            {
              host: '127.0.0.1',
              port,
              method: 'GET',
              path: 'http://example.test/hello'
            },
            (res) => {
              let data = ''
              res.on('data', (chunk) => {
                data += String(chunk)
              })
              res.on('end', () => resolve(data))
            }
          )
          clientReq.on('error', reject)
          clientReq.end()
        })
      })
      expect(body).toBe('proxied:http://example.test/hello')
      expect(bridgeErrors).toHaveLength(0)

      await manager.stop('acc-bridge-1')
      expect(manager.getBridgeUrl('acc-bridge-1')).toBeUndefined()
      // Intentional stop MUST NOT fire unexpected bridge crash callback.
      expect(bridgeErrors).toHaveLength(0)
    } finally {
      await manager.closeAll()
      await new Promise<void>((resolve) => upstreamServer?.close(() => resolve()))
    }
  })

  it('parses system PAC proxies, falls back to env vars, and enforces Fail-Closed relay resolution', async () => {
    expect(parsePacProxyString('PROXY 127.0.0.1:7890; DIRECT')).toBe('http://127.0.0.1:7890')
    expect(parsePacProxyString('SOCKS5 127.0.0.1:10808')).toBe('socks5h://127.0.0.1:10808')
    expect(parsePacProxyString('DIRECT')).toBeUndefined()

    const fromElectron = await detectSystemProxy({
      resolveElectronProxy: async () => 'PROXY 127.0.0.1:7897; DIRECT',
      env: {}
    })
    expect(fromElectron.detected).toBe(true)
    expect(fromElectron.source).toBe('electron')
    expect(fromElectron.proxyUrl).toBe('http://127.0.0.1:7897')

    const fromEnv = await detectSystemProxy({
      resolveElectronProxy: async () => 'DIRECT',
      env: { HTTPS_PROXY: 'http://127.0.0.1:10809' }
    })
    expect(fromEnv.detected).toBe(true)
    expect(fromEnv.source).toBe('env')
    expect(fromEnv.proxyUrl).toBe('http://127.0.0.1:10809')

    const none = await detectSystemProxy({
      resolveElectronProxy: async () => 'DIRECT',
      env: {}
    })
    expect(none.detected).toBe(false)
    expect(none.source).toBe('none')

    expect(
      resolveConfiguredRelayProxy({ relayProxyEnabled: false, relayProxyUrl: '' })
    ).toBeUndefined()
    expect(
      resolveConfiguredRelayProxy({ relayProxyEnabled: true, relayProxyUrl: '127.0.0.1:7890' })
    ).toBe('http://127.0.0.1:7890')
    expect(() =>
      resolveConfiguredRelayProxy({ relayProxyEnabled: true, relayProxyUrl: '' })
    ).toThrow(/未填写中转代理地址/)
    expect(() =>
      resolveConfiguredRelayProxy({ relayProxyEnabled: true, relayProxyUrl: 'not-valid' })
    ).toThrow(/格式无效/)
  })

  it('allows up to 3 accounts sharing the same proxy slot in verifyAccountEgress and Fail-Closes peer accounts on quarantine', async () => {
    const store = makeStore()
    const { added } = await store.addProxySlots([
      { label: 'JP-Shared', creds: { scheme: 'http', host: 'jp-shared.test', port: 8080 } }
    ])
    const slot = added[0]!
    const slotUrl = `http://${slot.host}:${slot.port}`
    const acc1 = await store.createAccount({ name: 'Shared-1', proxySlotId: slot.id })
    const acc2 = await store.createAccount({ name: 'Shared-2', proxySlotId: slot.id })
    const acc3 = await store.createAccount({ name: 'Shared-3', proxySlotId: slot.id })

    const fetchStub = vi.fn(async (proxyUrl: string | undefined) => {
      if (!proxyUrl) return new Response('ip=203.0.113.10\nloc=CN\n', { status: 200 })
      return new Response('ip=198.51.100.77\nloc=JP\n', { status: 200 })
    })

    const v1 = await verifyAccountEgress({
      account: acc1,
      proxyUrl: slotUrl,
      otherAccounts: [acc1, acc2, acc3],
      enforceExitIpCheck: true,
      maxAccountsPerProxy: 3,
      probeOptions: { probeUrls: ['https://example.test/cdn-cgi/trace'], fetchImpl: fetchStub }
    })
    expect(v1.ok).toBe(true)

    await store.updateAccount(acc1.id, { lastVerifiedExitIp: '198.51.100.77' })
    await store.updateAccount(acc2.id, { lastVerifiedExitIp: '198.51.100.77' })
    const refreshed = store.listAccounts()

    const v3 = await verifyAccountEgress({
      account: refreshed.find((a) => a.id === acc3.id)!,
      proxyUrl: slotUrl,
      otherAccounts: refreshed,
      enforceExitIpCheck: true,
      maxAccountsPerProxy: 3,
      probeOptions: { probeUrls: ['https://example.test/cdn-cgi/trace'], fetchImpl: fetchStub }
    })
    expect(v3.ok).toBe(true)

    // Runtime cascading quarantine: quarantining acc1 immediately Fail-Closes acc2 & acc3
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:49011')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()
    const alerts: IsolationAlertEvent[] = []
    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async (_account, s) => (s ? `http://${s.host}:${s.port}` : undefined),
      onIsolationAlert: (ev) => alerts.push(ev),
      verifyEgress: async () => ({
        ok: true,
        probe: {
          ok: true,
          latencyMs: 120,
          exitIp: '198.51.100.77',
          country: 'JP',
          checkedAt: Date.now()
        },
        collision: { ok: true, exitIp: '198.51.100.77' }
      })
    })
    runtime.attachWindow(harness.window)

    await runtime.activateAccount(acc1.id, { x: 0, y: 0, width: 800, height: 600 })
    await runtime.activateAccount(acc2.id, { x: 0, y: 0, width: 800, height: 600 })

    const q = await runtime.quarantineAccountProxy(acc1.id, 'Shared IP flagged')
    expect(q.affectedAccountIds).toContain(acc2.id)
    expect(q.affectedAccountIds).toContain(acc3.id)

    const ses2 = harness.sessions.get(getAccountPartition(acc2.id))!
    expect(ses2.proxyCalls.at(-1)?.proxyRules).toBe(BLOCKING_PROXY_RULE)
    expect(
      alerts.some((a) => a.accountId === acc2.id && a.code === 'shared_proxy_quarantined')
    ).toBe(true)
    expect(
      alerts.some((a) => a.accountId === acc1.id && a.code === 'account_quarantined')
    ).toBe(true)

    await runtime.dispose()
  })

  it('blocks launch Fail-Closed when Mainland relay proxy is enabled with invalid URL and reports relay metadata when configured', async () => {
    const store = makeStore()
    const { added } = await store.addProxySlots([
      { label: 'US-Exit', creds: { scheme: 'http', host: 'us-exit.test', port: 8080 } }
    ])
    const slot = added[0]!
    const acc = await store.createAccount({ name: 'Mainland User', proxySlotId: slot.id })
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        relayProxyEnabled: true,
        relayProxyUrl: ''
      }
    })

    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    let seenRelayInBridge: string | undefined
    vi.spyOn(bridgeManager, 'start').mockImplementation(async (_accountId, _upstreamUrl, opts) => {
      seenRelayInBridge = opts?.relayProxyUrl
      return 'http://127.0.0.1:49200'
    })
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const runtime = new ElectronIsolatedRuntime({
      store,
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async (_account, s) => (s ? `http://${s.host}:${s.port}` : undefined),
      verifyEgress: async () => ({
        ok: true,
        probe: {
          ok: true,
          latencyMs: 180,
          exitIp: '198.51.100.88',
          country: 'US',
          checkedAt: Date.now()
        },
        collision: { ok: true, exitIp: '198.51.100.88' }
      })
    })
    runtime.attachWindow(harness.window)

    // 1. Missing relay URL while enabled MUST Fail-Closed
    const blocked = await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })
    expect(blocked.liveState).toBe('blocked')
    expect(blocked.network.proxyStatus).toBe('blocked_fail_closed')
    expect(blocked.network.lastError).toMatch(/前置中转代理/)

    // 2. Valid relay URL succeeds and passes relayProxyUrl into the loopback bridge
    await store.updateSettings({
      isolation: {
        ...store.getSettings().isolation,
        relayProxyEnabled: true,
        relayProxyUrl: 'http://127.0.0.1:7890'
      }
    })
    const active = await runtime.activateAccount(acc.id, { x: 0, y: 0, width: 800, height: 600 })
    expect(active.liveState).toBe('idle')
    expect(active.network.relayActive).toBe(true)
    expect(active.network.relayEndpoint).toBe('http://127.0.0.1:7890')
    expect(seenRelayInBridge).toBe('http://127.0.0.1:7890')

    await runtime.dispose()
  })

  it('LocalProxyBridgeManager chains CONNECT tunnels through an upstream Mainland relay proxy', async () => {
    // 1. Mock target TCP echo server
    let targetServer: net.Server | undefined
    const targetPort = await new Promise<number>((resolve) => {
      targetServer = net.createServer((sock) => {
        sock.once('data', (chunk) => {
          sock.end(`TARGET_OK:${chunk.toString('utf8')}`)
        })
      })
      targetServer.listen(0, '127.0.0.1', () => {
        const addr = targetServer!.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })

    // 2. Mock overseas static HTTP CONNECT proxy (hop 2)
    let overseasConnects = 0
    let overseasProxy: Server | undefined
    const overseasPort = await new Promise<number>((resolve) => {
      overseasProxy = createServer()
      overseasProxy.on('connect', (req, clientSock, head) => {
        overseasConnects += 1
        const [host, portStr] = (req.url ?? '').split(':')
        const upstream = net.connect(Number(portStr), host || '127.0.0.1', () => {
          clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length > 0) upstream.write(head)
          upstream.pipe(clientSock)
          clientSock.pipe(upstream)
        })
        upstream.on('error', () => clientSock.destroy())
      })
      overseasProxy.listen(0, '127.0.0.1', () => {
        const addr = overseasProxy!.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })

    // 3. Mock Mainland local relay HTTP CONNECT proxy (hop 1 -> forwards to overseas proxy)
    let relayConnects = 0
    let relayProxy: Server | undefined
    const relayPort = await new Promise<number>((resolve) => {
      relayProxy = createServer()
      relayProxy.on('connect', (req, clientSock, head) => {
        relayConnects += 1
        const [, portStr] = (req.url ?? '').split(':')
        // Reroute synthetic non-loopback hostname (`overseas.mock`) to local overseasProxy
        const upstream = net.connect(Number(portStr), '127.0.0.1', () => {
          clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          if (head.length > 0) upstream.write(head)
          upstream.pipe(clientSock)
          clientSock.pipe(upstream)
        })
        upstream.on('error', () => clientSock.destroy())
      })
      relayProxy.listen(0, '127.0.0.1', () => {
        const addr = relayProxy!.address()
        resolve(typeof addr === 'object' && addr ? addr.port : 0)
      })
    })

    const manager = new LocalProxyBridgeManager()
    try {
      const localUrl = await manager.start('acc-chain-1', `http://overseas.mock:${overseasPort}`, {
        relayProxyUrl: `http://127.0.0.1:${relayPort}`
      })
      const bridgePort = Number(new URL(localUrl).port)

      const responseText = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(bridgePort, '127.0.0.1', () => {
          sock.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`)
        })
        let headerDone = false
        let buf = ''
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          if (!headerDone && buf.includes('\r\n\r\n')) {
            headerDone = true
            const idx = buf.indexOf('\r\n\r\n')
            expect(buf.slice(0, idx)).toContain('200')
            buf = buf.slice(idx + 4)
            sock.write('HELLO_CHAIN')
          }
        })
        sock.on('end', () => resolve(buf))
        sock.on('error', reject)
      })

      expect(responseText).toBe('TARGET_OK:HELLO_CHAIN')
      expect(relayConnects).toBe(1)
      expect(overseasConnects).toBe(1)
    } finally {
      await manager.closeAll()
      await new Promise<void>((resolve) => relayProxy?.close(() => resolve()))
      await new Promise<void>((resolve) => overseasProxy?.close(() => resolve()))
      await new Promise<void>((resolve) => targetServer?.close(() => resolve()))
    }
  })
})

describe('ElectronIsolatedRuntime: reload after failure, live status refresh & automatic recovery', () => {
  const bounds = { x: 0, y: 0, width: 800, height: 600 }

  async function createRecoveryHarness() {
    const store = makeStore()
    const harness = createMockHarness()
    const bridgeManager = new LocalProxyBridgeManager()
    vi.spyOn(bridgeManager, 'start').mockResolvedValue('http://127.0.0.1:45570')
    vi.spyOn(bridgeManager, 'stop').mockResolvedValue()

    const { added } = await store.addProxySlots([
      { creds: { scheme: 'socks5h', host: '127.0.0.1', port: 17891 } }
    ])
    const account = await store.createAccount({
      name: 'Reload Muse',
      visibility: 'standalone',
      proxySlotId: added[0]!.id,
      strictProxyOnly: true
    })

    const egress = {
      ok: true,
      exitIp: '203.0.113.9',
      country: 'JP',
      latencyMs: 111,
      verifyCount: 0
    }

    const runtime = new ElectronIsolatedRuntime({
      store,
      teamPreloadPath: '/mock/museTeamPreload.js',
      bridgeManager,
      electronDeps: harness.deps,
      resolveProxyUrl: async () => 'socks5h://127.0.0.1:17891',
      verifyEgress: async () => {
        egress.verifyCount += 1
        if (!egress.ok) {
          return {
            ok: false,
            error: 'Proxy refused connection',
            collision: { ok: false as const, reason: 'probe_failed' as const, message: 'Proxy refused connection' }
          }
        }
        return {
          ok: true,
          probe: {
            ok: true,
            exitIp: egress.exitIp,
            country: egress.country,
            latencyMs: egress.latencyMs,
            checkedAt: Date.now()
          },
          collision: { ok: true, exitIp: egress.exitIp }
        }
      }
    })
    runtime.attachWindow(harness.window)
    const slotId = added[0]!.id
    return { store, harness, runtime, account, egress, slotId }
  }

  it('explicitly re-navigates on reload, never treats the Chromium error page as loaded, and clears error state once a real page commits', async () => {
    const { harness, runtime, account } = await createRecoveryHarness()
    await runtime.activateAccount(account.id, bounds)
    const view = harness.createdViews[0]!
    expect(view.loadedUrls).toEqual(['about:blank', MUSE_ENTRY_URL])

    // Main-frame tunnel failure → error state (errorCode -111).
    view.emit('did-fail-load', {}, -111, 'ERR_TUNNEL_CONNECTION_FAILED', MUSE_ENTRY_URL, true)
    expect(runtime.getAccountRuntimeSnapshot(account.id).liveState).toBe('error')

    // Chromium fires did-finish-load for the error page as well — it must NOT flip back to idle.
    view.emit('did-finish-load')
    const afterErrorPage = runtime.getAccountRuntimeSnapshot(account.id)
    expect(afterErrorPage.liveState).toBe('error')
    expect(afterErrorPage.network.lastError).toBe('ERR_TUNNEL_CONNECTION_FAILED')

    // Refresh button explicitly calls loadURL (not webContents.reload(), which is unreliable on error pages).
    await runtime.reloadAccount(account.id)
    expect(view.loadedUrls.some((u) => u.startsWith('reload:'))).toBe(false)
    expect(view.loadedUrls.filter((u) => u === MUSE_ENTRY_URL).length).toBe(2)

    // A committed navigation (did-navigate) clears the stale error and returns to idle.
    view.emit('did-navigate', {}, MUSE_ENTRY_URL)
    view.emit('did-finish-load')
    const recovered = runtime.getAccountRuntimeSnapshot(account.id)
    expect(recovered.liveState).toBe('idle')
    expect(recovered.network.lastError).toBeUndefined()

    await runtime.dispose()
  })

  it('re-prepares the session proxy and forces a fresh navigation when reloading after a Fail-Closed bridge crash', async () => {
    const { harness, runtime, account, egress } = await createRecoveryHarness()
    await runtime.activateAccount(account.id, bounds)
    const view = harness.createdViews[0]!
    expect(view.loadedUrls.filter((u) => u === MUSE_ENTRY_URL).length).toBe(1)

    // Simulate a proxy outage: bridge crashes → Fail-Closed blackhole proxy is applied.
    egress.ok = false
    await (
      runtime as unknown as { handleBridgeCrash(id: string, err: Error): Promise<void> }
    ).handleBridgeCrash(account.id, new Error('simulated bridge crash'))
    const blocked = runtime.getAccountRuntimeSnapshot(account.id)
    expect(blocked.liveState).toBe('blocked')
    expect(blocked.network.proxyStatus).toBe('blocked_fail_closed')

    // Reload while the proxy is still down → stays Fail-Closed.
    await runtime.reloadAccount(account.id)
    expect(runtime.getAccountRuntimeSnapshot(account.id).network.proxyStatus).toBe('blocked_fail_closed')

    // Proxy recovers → reload must rebuild the session proxy AND navigate again even though
    // the view had previously loaded the entry URL.
    egress.ok = true
    await runtime.reloadAccount(account.id)
    const recovered = runtime.getAccountRuntimeSnapshot(account.id)
    expect(recovered.liveState).toBe('idle')
    expect(recovered.network.proxyStatus).toBe('connected')
    expect(view.loadedUrls.filter((u) => u === MUSE_ENTRY_URL).length).toBe(2)
    const ses = harness.sessions.get(getAccountPartition(account.id))!
    expect(ses.proxyCalls[ses.proxyCalls.length - 1]?.proxyRules).toBe('http://127.0.0.1:45570')

    await runtime.dispose()
  })

  it('refreshAccountStatus probes live egress, persists fresh exit IP / latency, and reports real failures', async () => {
    const { store, runtime, account, egress, slotId } = await createRecoveryHarness()
    await runtime.activateAccount(account.id, bounds)
    expect(runtime.getAccountRuntimeSnapshot(account.id).network.latencyMs).toBe(111)

    // Live probe returns a fresh exit IP / latency and updates runtime + account + proxy slot.
    egress.exitIp = '203.0.113.77'
    egress.latencyMs = 222
    const refreshed = await runtime.refreshAccountStatus(account.id)
    expect(refreshed.proxyStatus).toBe('connected')
    expect(refreshed.verifiedExitIp).toBe('203.0.113.77')
    expect(refreshed.verifiedCountry).toBe('JP')
    expect(refreshed.latencyMs).toBe(222)
    expect(store.getAccount(account.id)?.lastVerifiedExitIp).toBe('203.0.113.77')
    expect(store.getAccount(account.id)?.lastLatencyMs).toBe(222)
    expect(store.getProxySlot(slotId)?.lastLatencyMs).toBe(222)

    // Proxy down: probe failure surfaces as `proxyStatus: 'error'` with the real reason (no stale "healthy").
    egress.ok = false
    const failed = await runtime.refreshAccountStatus(account.id)
    expect(failed.proxyStatus).toBe('error')
    expect(failed.lastError).toContain('Proxy refused connection')
    expect(runtime.getAccountRuntimeSnapshot(account.id).liveState).toBe('error')

    // Proxy back: a live refresh recovers status and heals the broken view automatically.
    egress.ok = true
    const healed = await runtime.refreshAccountStatus(account.id)
    expect(healed.proxyStatus).toBe('connected')
    expect(healed.lastError).toBeUndefined()
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (runtime.getAccountRuntimeSnapshot(account.id).liveState === 'idle') break
    }
    const finalSnap = runtime.getAccountRuntimeSnapshot(account.id)
    expect(finalSnap.liveState).toBe('idle')

    await runtime.dispose()
  })

  it('periodically re-fetches the port exit IP and heals a long-lived error without manual refresh', async () => {
    const { store, runtime, account, egress, slotId, harness } = await createRecoveryHarness()
    await runtime.activateAccount(account.id, bounds)
    const view = harness.createdViews[0]!
    const initialVerifyCount = egress.verifyCount
    expect(store.getAccount(account.id)?.lastVerifiedExitIp).toBe('203.0.113.9')

    // Upstream port now exits from a different IP; background scan must pick it up automatically.
    egress.exitIp = '203.0.113.88'
    egress.latencyMs = 188
    await runtime.scanAccountEgressNow()
    expect(egress.verifyCount).toBeGreaterThan(initialVerifyCount)
    expect(store.getAccount(account.id)?.lastVerifiedExitIp).toBe('203.0.113.88')
    expect(store.getProxySlot(slotId)?.lastExitIp).toBe('203.0.113.88')
    expect(store.getProxySlot(slotId)?.lastLatencyMs).toBe(188)

    // Simulate a long-lived error state, then let the periodic scan re-probe and recover it.
    egress.ok = false
    await runtime.refreshAccountStatus(account.id)
    expect(runtime.getAccountRuntimeSnapshot(account.id).liveState).toBe('error')
    expect(runtime.getAccountRuntimeSnapshot(account.id).network.proxyStatus).toBe('error')

    egress.ok = true
    egress.exitIp = '203.0.113.99'
    egress.latencyMs = 199
    await runtime.scanAccountEgressNow()
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (runtime.getAccountRuntimeSnapshot(account.id).liveState === 'idle') break
    }
    const healed = runtime.getAccountRuntimeSnapshot(account.id)
    expect(healed.network.proxyStatus).toBe('connected')
    expect(healed.network.lastError).toBeUndefined()
    expect(healed.network.verifiedExitIp).toBe('203.0.113.99')
    expect(store.getAccount(account.id)?.lastVerifiedExitIp).toBe('203.0.113.99')
    expect(store.getProxySlot(slotId)?.lastExitIp).toBe('203.0.113.99')
    expect(healed.liveState).toBe('idle')

    // A transient failed periodic probe must not kill/reload a healthy idle page.
    const urlCountBefore = view.loadedUrls.length
    egress.ok = false
    await runtime.scanAccountEgressNow()
    const stable = runtime.getAccountRuntimeSnapshot(account.id)
    expect(stable.liveState).toBe('idle')
    expect(stable.network.proxyStatus).toBe('connected')
    expect(view.loadedUrls.length).toBe(urlCountBefore)

    await runtime.dispose()
  })

  it('keeps the native loading background in sync with the app theme', async () => {
    const { harness, runtime, account, store } = await createRecoveryHarness()
    await store.updateSettings({ theme: 'light' })
    await runtime.activateAccount(account.id, bounds)
    const view = harness.createdViews[0]!
    expect(view.backgroundColors.at(-1)).toBe('#ffffff')

    await store.updateSettings({ theme: 'dark' })
    runtime.handleAppThemeChanged()
    expect(view.backgroundColors.at(-1)).toBe('#1e1e20')

    await runtime.dispose()
  })

  it('keeps native views attached but hidden after hideAll so background reloads stay uninterrupted', async () => {
    const { harness, runtime, account, egress } = await createRecoveryHarness()
    await runtime.activateAccount(account.id, bounds)
    expect(harness.attachedViews.size).toBe(1)

    // User switches to another route / opens an overlay → renderer hides all native views.
    // The views stay attached (hidden only) so loading/reload is not paused.
    await runtime.hideAll()
    expect(harness.attachedViews.size).toBe(1)

    // Background recovery (bridge crash → retry → re-prepare + reload) must never re-show the
    // native Muse view on top of the page the user is currently looking at, while keeping it live.
    await (
      runtime as unknown as { handleBridgeCrash(id: string, err: Error): Promise<void> }
    ).handleBridgeCrash(account.id, new Error('background bridge crash'))
    expect(harness.attachedViews.size).toBe(1)
    egress.ok = true
    await runtime.reloadAccount(account.id)
    expect(runtime.getAccountRuntimeSnapshot(account.id).liveState).toBe('idle')
    expect(harness.attachedViews.size).toBe(1)

    // Returning to the Muse route explicitly activates and re-shows the same attached view.
    await runtime.activateAccount(account.id, bounds)
    expect(harness.attachedViews.size).toBe(1)

    await runtime.dispose()
  })

  it('auto-retries load failures with backoff and reloads the page once the proxy is reachable again', async () => {
    vi.useFakeTimers()
    try {
      const { harness, runtime, account } = await createRecoveryHarness()
      await runtime.activateAccount(account.id, bounds)
      const view = harness.createdViews[0]!
      expect(view.loadedUrls.filter((u) => u === MUSE_ENTRY_URL).length).toBe(1)

      // Network drop detected via main-frame load failure → retry scheduled with 3s base backoff.
      view.emit('did-fail-load', {}, -111, 'ERR_TUNNEL_CONNECTION_FAILED', MUSE_ENTRY_URL, true)
      expect(runtime.getAccountRuntimeSnapshot(account.id).liveState).toBe('error')
      expect(view.loadedUrls.filter((u) => u === MUSE_ENTRY_URL).length).toBe(1)

      await vi.advanceTimersByTimeAsync(2_000)
      expect(view.loadedUrls.filter((u) => u === MUSE_ENTRY_URL).length).toBe(1)

      await vi.advanceTimersByTimeAsync(2_500)
      expect(view.loadedUrls.filter((u) => u === MUSE_ENTRY_URL).length).toBe(2)
      expect(runtime.getAccountRuntimeSnapshot(account.id).liveState).toBe('idle')

      await runtime.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
