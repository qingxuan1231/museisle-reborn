/**
 * Single source of truth for the release naming / About info shown in the renderer and
 * the "获取更新" links (this fork's own GitHub repository).
 */
export const APP_NAME = 'MuseIsle Reborn'
/** Semantic base version kept in sync with package.json. */
export const APP_VERSION = '0.2.2'
/** Semantic package version of this fixed build. */
export const APP_BUILD_VERSION = '0.2.2'
/** Human-facing release name shown on the About page. */
export const APP_VERSION_LABEL = '0.2.2'

/** Our project repository (source of updates). */
export const APP_REPO_URL = 'https://github.com/qingxuan1231/museisle-reborn'
export const APP_RELEASES_URL = `${APP_REPO_URL}/releases`
export const APP_REPO_LABEL = 'qingxuan1231/museisle-reborn'
/** Windows installer asset published in GitHub Releases for this build.
 * The updater also recognises the pre-rename MuseIsle-Setup-* names so
 * 0.1.0-fix.x installs can upgrade in place. */
export const APP_SETUP_ASSET_NAME = 'MuseIsle-Reborn-Setup-0.2.2-x64.exe'
/** Direct download of the newest release's installer (GitHub "latest release asset" permalink). */
export const APP_DOWNLOAD_URL = `${APP_REPO_URL}/releases/latest/download/${APP_SETUP_ASSET_NAME}`
/** Upstream project this fork is based on. */
export const APP_UPSTREAM_URL = 'https://github.com/Yu-jq/museisle'
export const APP_UPSTREAM_LABEL = 'Yu-jq/museisle'

/** Hosts the About page is allowed to open in the system browser. */
export const ALLOWED_EXTERNAL_URL_PREFIXES = [APP_REPO_URL, APP_UPSTREAM_URL] as const

export const APP_ABOUT_DESCRIPTION =
  'MuseIsle Reborn 是面向 Muse 的多账号隔离桌面工作站：每个账号使用独立会话分区、独立指纹与独立强制代理出口，避免账号关联连坐。本项目是基于上游 MuseIsle（Yu-jq/museisle）的社区 fork，在上游 0.1.0 基础上持续修复与优化，与 Meta、Muse 官方及上游作者无隶属或背书关系。'

export interface ReleaseHighlight {
  title: string
  detail: string
}

/** What this build changes compared with upstream 0.1.0 / 0.1.0-fix.2. */
export const APP_RELEASE_HIGHLIGHTS: ReleaseHighlight[] = [
  {
    title: '功能更新',
    detail:
      '端口出口 IP 每 120 秒经各账号代理端口自动刷新，探测前强制新建连接并同步写回账号与代理槽位；连接器 OAuth 授权直接解包中转链接直达授权页并自动重试；Muse 页面下载立即显示进度条、文件大小与速度并支持取消；页面出现「發生錯誤」、断网或端口中断后自动重载恢复；支持双屏分栏、置顶账号常驻保活、切换账号保留原页面不重载，离开窗口后未置顶账号按设定延迟进入闲置并保留界面；内嵌网页支持按界面语言翻译（谷歌 / 必应 / 自定义 API），可从顶栏按钮一键开关并自动翻译新消息。'
  },
  {
    title: '界面优化',
    detail: '对用户体验进行了一些优化。'
  }
]

export const APP_LICENSE_NOTE = `MIT License（见仓库 LICENSE）· 基于上游 ${APP_UPSTREAM_LABEL} 的 fork · 项目仓库 ${APP_REPO_LABEL}`

/** GitHub release download hosts allowed for the official direct link. */
export const GITHUB_DOWNLOAD_HOSTS = [
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com'
] as const

export interface DownloadMirror {
  id: string
  label: string
  /** Prefix a full GitHub URL with this string to download through the mirror (gh-proxy style). */
  prefix: string
}

/**
 * Domestic (mainland China) GitHub release mirrors, probed 2026-12-30 from a domestic network.
 * They proxy `https://github.com/<owner>/<repo>/releases/download/...` asset URLs.
 */
export const APP_DOWNLOAD_MIRRORS: DownloadMirror[] = [
  { id: 'gh-proxy', label: 'gh-proxy.com 国内镜像', prefix: 'https://gh-proxy.com/' },
  { id: 'ghproxy-net', label: 'ghproxy.net 国内镜像', prefix: 'https://ghproxy.net/' },
  { id: 'gh-ddlc', label: 'gh.ddlc.top 国内镜像', prefix: 'https://gh.ddlc.top/' }
]

export interface DownloadLineOption {
  id: string
  label: string
}

/** Download line choices shown in the in-app download dialog. */
export const APP_DOWNLOAD_LINE_OPTIONS: DownloadLineOption[] = [
  { id: 'auto', label: '自动（国内镜像优先，GitHub 官方兜底）' },
  ...APP_DOWNLOAD_MIRRORS.map((mirror) => ({ id: mirror.id, label: mirror.label })),
  { id: 'github', label: 'GitHub 官方直连' }
]

export interface DownloadCandidate {
  lineId: string
  lineLabel: string
  url: string
}

function repoPathLower(): string {
  return new URL(APP_REPO_URL).pathname.replace(/\/$/, '').toLowerCase()
}

/** True only for our repository's own HTTPS GitHub release asset URLs. */
export function isAllowedGitHubAssetUrl(url: string): boolean {
  if (typeof url !== 'string') return false
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    if (!(GITHUB_DOWNLOAD_HOSTS as readonly string[]).includes(host)) return false
    if (host === 'github.com') {
      return parsed.pathname.toLowerCase().startsWith(`${repoPathLower()}/releases/`)
    }
    return true
  } catch {
    return false
  }
}

/**
 * Build the ordered list of download candidates for a GitHub asset URL.
 *  - `auto` (default): domestic mirrors first, then GitHub official direct.
 *  - `<mirror id>`: that mirror first, then GitHub official direct.
 *  - `github`: GitHub official direct first, then mirrors as fallback.
 */
export function buildDownloadCandidates(
  githubUrl: string,
  preferredLineId: string = 'auto'
): DownloadCandidate[] {
  if (!isAllowedGitHubAssetUrl(githubUrl)) return []
  const github: DownloadCandidate = { lineId: 'github', lineLabel: 'GitHub 官方直连', url: githubUrl }
  const mirrors: DownloadCandidate[] = APP_DOWNLOAD_MIRRORS.map((mirror) => ({
    lineId: mirror.id,
    lineLabel: mirror.label,
    url: `${mirror.prefix}${githubUrl}`
  }))

  if (preferredLineId === 'github') return [github, ...mirrors]
  const preferred = mirrors.find((item) => item.lineId === preferredLineId)
  if (preferred) return [preferred, github, ...mirrors.filter((item) => item.lineId !== preferred.lineId)]
  return [...mirrors, github]
}

/** Mirror links for the latest installer (for display / copy in the About page). */
export function getMirrorDownloadLinks(githubUrl: string = APP_DOWNLOAD_URL): DownloadCandidate[] {
  if (!isAllowedGitHubAssetUrl(githubUrl)) return []
  return APP_DOWNLOAD_MIRRORS.map((mirror) => ({
    lineId: mirror.id,
    lineLabel: mirror.label,
    url: `${mirror.prefix}${githubUrl}`
  }))
}

/** True when the URL is one of the project's own links that the About page may open externally. */
export function isAllowedExternalUrl(url: string): boolean {
  if (typeof url !== 'string') return false
  return ALLOWED_EXTERNAL_URL_PREFIXES.some(
    (prefix) => url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}#`) || url.startsWith(`${prefix}?`)
  )
}