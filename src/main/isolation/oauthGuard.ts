/**
 * OAuth User-Agent / Client-Hints guard and strict popup confinement.
 *
 * Adapted from BotArk's `googleOAuthUaGuard.ts` with unified per-partition
 * `onBeforeSendHeaders` rewriting (avoiding Electron's single-listener overwrite pitfall)
 * and strict popup confinement keeping `muse.ai` & OAuth flows inside the account's
 * exact isolated partition, proxy bridge, and User-Agent.
 */

import { shell } from 'electron'
import type { FingerprintProfile, UserAgentBrand } from '@shared/types'
import { applyFingerprintViaCdp, type DebuggerHost } from './fingerprintProfile'

const DEFAULT_CHROME_VERSION = '135.0.7049.85'
const DEFAULT_CHROME_MAJOR = '135'

const GOOGLE_AUTH_EXACT_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'oauth2.googleapis.com'
])

const OAUTH_AND_MUSE_DOMAIN_SUFFIXES = [
  'muse.ai',
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'meta.com',
  'facebook.com',
  'fbcdn.net',
  'appleid.apple.com',
  'github.com',
  'login.microsoftonline.com'
] as const

const OAUTH_SUBDOMAIN_PREFIXES = ['auth.', 'login.', 'oauth.', 'sso.', 'id.', 'accounts.'] as const

export interface SessionHeaderGuardTarget {
  webRequest: {
    onBeforeSendHeaders(
      listener:
        | ((
            details: { url: string; requestHeaders: Record<string, string> },
            callback: (response: { requestHeaders?: Record<string, string> }) => void
          ) => void)
        | null
    ): void
    onBeforeRequest?(
      listener:
        | ((
            details: { url: string; resourceType?: string },
            callback: (response: { redirectURL?: string }) => void
          ) => void)
        | null
    ): void
  }
  setUserAgent?(userAgent: string, acceptLanguages?: string): void
}

export interface WindowOpenHandlerResult {
  action: 'allow' | 'deny'
  overrideBrowserWindowOptions?: Record<string, unknown>
}

export interface PopupGuardWebContentsLike extends DebuggerHost {
  setWindowOpenHandler(
    handler: (details: { url: string; frameName?: string; disposition?: string }) => WindowOpenHandlerResult
  ): void
  on(event: string, listener: (...args: unknown[]) => void): void
  setUserAgent?(userAgent: string): void
  loadURL?(url: string): Promise<void> | void
}

/**
 * Meta's OAuth handoff links are wrapped as `https://l.meta.ai/?u=<encoded target>&h=...`.
 * The wrapper page is an HTML refresh page behind Meta's edge; unwrap it so OAuth popups go
 * straight to the actual identity provider without loading an extra shim page.
 */
export function unwrapMetaLinkRedirectUrl(rawUrl: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
  if (parsed.hostname.toLowerCase() !== 'l.meta.ai') return null
  const encodedTarget = parsed.searchParams.get('u')
  if (!encodedTarget) return null
  try {
    const target = new URL(encodedTarget.trim())
    if (target.protocol !== 'https:' && target.protocol !== 'http:') return null
    return target.toString()
  } catch {
    return null
  }
}

export interface OAuthPopupGuardOptions {
  partition: string
  fingerprint: FingerprintProfile
  /** Injectable external opener (defaults to Electron `shell.openExternal`). */
  openExternal?: (url: string) => void | Promise<void>
  /**
   * Route file-download links opened via `window.open` / `target=_blank` into the account
   * session's own download pipeline (so the app can show size/progress and keep the proxy).
   */
  downloadUrl?: (url: string) => void
}

export function normalizeChromeUserAgent(userAgent: string): string {
  const cleaned = userAgent
    .replace(/\s+Electron\/[\d.]+/gi, '')
    .replace(/\s+MuseIsle\/[\d.]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (cleaned) return cleaned
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${DEFAULT_CHROME_VERSION} Safari/537.36`
}

export function formatBrandListHeader(brands: readonly UserAgentBrand[]): string {
  return brands.map((b) => `"${b.brand}";v="${b.version}"`).join(', ')
}

export function isGoogleAuthUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    if (GOOGLE_AUTH_EXACT_HOSTS.has(host)) return true
    if (host === 'google.com' || host.endsWith('.google.com')) {
      const path = parsed.pathname.toLowerCase()
      return path.startsWith('/signin') || path.startsWith('/o/oauth') || path.startsWith('/accounts')
    }
    return false
  } catch {
    return false
  }
}

/**
 * Determine whether a popup URL belongs to Muse or an OAuth identity provider
 * that MUST stay confined inside the account's isolated partition & proxy bridge.
 */
export function isConfinedAuthOrMuseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed === 'about:blank') return true

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false
  }

  const host = parsed.hostname.toLowerCase()
  if (GOOGLE_AUTH_EXACT_HOSTS.has(host)) return true

  for (const suffix of OAUTH_AND_MUSE_DOMAIN_SUFFIXES) {
    if (host === suffix || host.endsWith(`.${suffix}`)) {
      return true
    }
  }

  for (const prefix of OAUTH_SUBDOMAIN_PREFIXES) {
    if (host.startsWith(prefix)) {
      return true
    }
  }

  return false
}

export function isSafeExternalHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string,
  value: string
): void {
  const targetLower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower && key !== name) {
      delete headers[key]
    }
  }
  headers[name] = value
}

/**
 * Install a single unified `onBeforeSendHeaders` listener on the account's partition session.
 *
 * Ensures:
 * - Zero `Electron` brand leakage in `User-Agent` or `Sec-CH-UA*` headers (including Google OAuth).
 * - Consistent `Accept-Language` and Client Hints aligned with the frozen `FingerprintProfile`.
 */
export function installSessionHeaderGuard(
  ses: SessionHeaderGuardTarget,
  fingerprint: FingerprintProfile
): void {
  const ua = normalizeChromeUserAgent(fingerprint.userAgent)
  const meta = fingerprint.userAgentMetadata
  const brandsHeader =
    meta.brands.length > 0
      ? formatBrandListHeader(meta.brands)
      : `"Chromium";v="${DEFAULT_CHROME_MAJOR}", "Google Chrome";v="${DEFAULT_CHROME_MAJOR}", "Not:A-Brand";v="24"`
  const notABrandFullVersion = ['24', '0', '0', '0'].join('.')
  const fullVersionHeader =
    meta.fullVersionList && meta.fullVersionList.length > 0
      ? formatBrandListHeader(meta.fullVersionList)
      : `"Chromium";v="${DEFAULT_CHROME_VERSION}", "Google Chrome";v="${DEFAULT_CHROME_VERSION}", "Not:A-Brand";v="${notABrandFullVersion}"`

  ses.setUserAgent?.(ua, fingerprint.acceptLanguage)

  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers: Record<string, string> = { ...details.requestHeaders }

    setHeaderCaseInsensitive(headers, 'User-Agent', ua)
    setHeaderCaseInsensitive(headers, 'Accept-Language', fingerprint.acceptLanguage)
    setHeaderCaseInsensitive(headers, 'Sec-CH-UA', brandsHeader)
    setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Mobile', meta.mobile ? '?1' : '?0')
    setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Platform', `"${meta.platform}"`)

    // Send high-entropy Client Hints when requested or during Google OAuth handshakes.
    if (
      isGoogleAuthUrl(details.url) ||
      Object.keys(headers).some((k) => k.toLowerCase() === 'sec-ch-ua-full-version-list')
    ) {
      setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Full-Version-List', fullVersionHeader)
      setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Arch', `"${meta.architecture}"`)
      setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Bitness', `"${meta.bitness ?? '64'}"`)
      setHeaderCaseInsensitive(headers, 'Sec-CH-UA-Platform-Version', `"${meta.platformVersion}"`)
    }

    callback({ requestHeaders: headers })
  })

  // Unwrap Meta's `l.meta.ai/?u=...` OAuth handoff shim before it hits the network,
  // so GitHub / Google auth pages open directly in the confined popup.
  ses.webRequest.onBeforeRequest?.((details, callback) => {
    const target =
      !details.resourceType || details.resourceType === 'mainFrame'
        ? unwrapMetaLinkRedirectUrl(details.url)
        : null
    if (target) {
      callback({ redirectURL: target })
      return
    }
    callback({})
  })
}

const DOWNLOAD_FILE_EXTENSIONS = new Set([
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  'pdf',
  'csv',
  'xlsx',
  'xls',
  'docx',
  'doc',
  'pptx',
  'ppt',
  'txt',
  'md',
  'json',
  'xml',
  'yaml',
  'yml',
  'log',
  'mp3',
  'wav',
  'flac',
  'm4a',
  'ogg',
  'mp4',
  'mov',
  'mkv',
  'webm',
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'psd',
  'exe',
  'msi'
])

/** Heuristic: link that should become an in-app download instead of a new window/external browser. */
export function looksLikeFileDownloadUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false
  let pathname = parsed.pathname
  try {
    pathname = decodeURIComponent(pathname)
  } catch {
    // keep raw path
  }
  const extMatch = /\.([a-z0-9]{1,8})$/i.exec(pathname)
  if (extMatch && DOWNLOAD_FILE_EXTENSIONS.has(extMatch[1]!.toLowerCase())) return true
  return /(?:^|[?&])(download|disposition|filename|response-content-disposition)=/i.test(
    parsed.search
  )
}

/**
 * Evaluate a `setWindowOpenHandler` decision for an isolated Muse account view.
 * Exported as a pure-ish helper for direct unit testing.
 */
export function evaluatePopupOpenRequest(
  url: string,
  options: OAuthPopupGuardOptions
): WindowOpenHandlerResult {
  const policyUrl = unwrapMetaLinkRedirectUrl(url) ?? url

  // File-download links opened as popups must stay inside the account's session and proxy,
  // and be handled by Electron's download pipeline so progress/size can be displayed.
  if (options.downloadUrl && looksLikeFileDownloadUrl(policyUrl)) {
    try {
      options.downloadUrl(policyUrl)
      return { action: 'deny' }
    } catch {
      // fall through to normal policy
    }
  }

  if (isConfinedAuthOrMuseUrl(policyUrl)) {
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 540,
        height: 700,
        autoHideMenuBar: true,
        webPreferences: {
          partition: options.partition,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          // NEVER attach museTeamPreload to OAuth popups (neither team nor standalone).
          preload: undefined
        }
      }
    }
  }

  if (isSafeExternalHttpUrl(policyUrl)) {
    const opener = options.openExternal ?? ((targetUrl: string) => shell.openExternal(targetUrl))
    try {
      const maybePromise = opener(policyUrl)
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === 'function') {
        ;(maybePromise as Promise<void>).catch(() => undefined)
      }
    } catch {
      // Ignore shell.openExternal errors on restricted hosts.
    }
  }

  return { action: 'deny' }
}

/**
 * Attach strict OAuth popup confinement and recursive UA/fingerprint inheritance to a WebContents.
 */
export function attachOAuthPopupGuard(
  webContents: PopupGuardWebContentsLike,
  options: OAuthPopupGuardOptions
): void {
  const ua = normalizeChromeUserAgent(options.fingerprint.userAgent)
  webContents.setUserAgent?.(ua)

  webContents.setWindowOpenHandler((details) => evaluatePopupOpenRequest(details.url, options))

  webContents.on('did-create-window', (childWindow: unknown) => {
    const win = childWindow as { webContents?: PopupGuardWebContentsLike } | null
    const childContents = win?.webContents
    if (!childContents) return

    childContents.setUserAgent?.(ua)
    attachOAuthPopupGuard(childContents, options)
    void applyFingerprintViaCdp(childContents, options.fingerprint)

    // OAuth popups can hit transient proxy/network failures; retry the main-frame navigation
    // a couple of times instead of leaving the user with a permanently blank window.
    let popupRetryCount = 0
    childContents.on('did-fail-load', (...args: unknown[]) => {
      const errorCode = typeof args[1] === 'number' ? args[1] : 0
      const failedUrl = typeof args[3] === 'string' ? args[3] : ''
      const isMainFrame = args[4]
      if (isMainFrame === false) return
      if (!isRetryablePopupLoadError(errorCode) || !failedUrl || popupRetryCount >= 2) return
      popupRetryCount += 1
      setTimeout(() => {
        try {
          if (childContents.isDestroyed?.()) return
          void Promise.resolve(childContents.loadURL?.(failedUrl)).catch(() => undefined)
        } catch {
          // Ignore retry errors on destroyed popups.
        }
      }, 700 * popupRetryCount)
    })
  })
}

const RETRYABLE_POPUP_LOAD_ERRORS = new Set([
  -7, // ERR_TIMED_OUT
  -100, // ERR_CONNECTION_CLOSED
  -101, // ERR_CONNECTION_RESET
  -102, // ERR_CONNECTION_REFUSED
  -104, // ERR_CONNECTION_FAILED
  -105, // ERR_NAME_NOT_RESOLVED
  -106, // ERR_INTERNET_DISCONNECTED
  -118, // ERR_CONNECTION_TIMED_OUT
  -324, // ERR_EMPTY_RESPONSE
  -337, // ERR_HTTP2_PROTOCOL_ERROR
  -379 // ERR_HTTP2_PROTOCOL_ERROR (newer Chromium alias)
])

function isRetryablePopupLoadError(errorCode: number): boolean {
  return RETRYABLE_POPUP_LOAD_ERRORS.has(errorCode)
}
