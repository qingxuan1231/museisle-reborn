/**
 * Single source of truth for the release naming / About info shown in the renderer and
 * the "获取更新" links (this fork's own GitHub repository).
 */
export const APP_NAME = 'MuseIsle Reborn'
/** Semantic base version kept in sync with package.json. */
export const APP_VERSION = '0.2.1'
/** Semantic package version of this fixed build. */
export const APP_BUILD_VERSION = '0.2.1'
/** Human-facing release name shown on the About page. */
export const APP_VERSION_LABEL = '0.2.1'

/** Our project repository (source of updates). */
export const APP_REPO_URL = 'https://github.com/qingxuan1231/museisle-reborn'
export const APP_RELEASES_URL = `${APP_REPO_URL}/releases`
export const APP_REPO_LABEL = 'qingxuan1231/museisle-reborn'
/** Windows installer asset published in GitHub Releases for this build.
 * The updater also recognises the pre-rename MuseIsle-Setup-* names so
 * 0.1.0-fix.x installs can upgrade in place. */
export const APP_SETUP_ASSET_NAME = 'MuseIsle-Reborn-Setup-0.2.1-x64.exe'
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
    title: '离开窗口延迟闲置',
    detail:
      '离开客户端窗口不再立刻把未置顶账号切进闲置：可在「隔离与调度」中手填离开多少分钟后再进入闲置（0 = 立即），回到窗口立即恢复；置顶常驻账号不受影响。'
  },
  {
    title: '侧边账号拖动排序',
    detail:
      '按住账号卡片约 200ms 后拖动即可调整位置：卡片放大悬浮、其余账号弹簧让位、虚线滑动指示器标出落点，松手保存顺序并在重启后保持；协作与独立两组分别排序，手动顺序优先于置顶。'
  },
  {
    title: '正式更名 MuseIsle Reborn',
    detail:
      '显示名统一为 MuseIsle Reborn，补齐 MIT LICENSE 与上游出处说明；账号、代理与登录数据目录保持不变，升级不会丢数据，旧版 0.1.0-fix.2 仍保留在 Releases 中可下载回退。'
  },
  {
    title: '页面刷新与状态恢复',
    detail:
      '刷新按钮改为显式重新导航，不再被错误页或站点 beforeunload 拦截吞掉；断网、端口中断或本地桥崩溃后按退避间隔自动重试并重载，恢复后状态自动回到「空闲」，无需再手动点「熔断隔离」。'
  },
  {
    title: '出口状态实时探测',
    detail:
      '「防泄漏体检 / 刷新状态」改为经账号代理实时重测出口 IP、国家与延迟，并写回账号与代理槽位；失败时如实标红并给出原因，恢复后自动清除，侧栏/顶栏徽标同步刷新。'
  },
  {
    title: '右键菜单与提示不再被遮挡',
    detail:
      '账号右键菜单改为 body 浮层并按视口自动上翻、左右夹紧、过高内部滚动，不再被侧栏裁切；Toast 提示移到侧栏底部 DOM 区域，不再被原生 Muse 视图盖住。'
  },
  {
    title: '左右分屏语义修正',
    detail:
      '开启分屏时把当前页固定在右侧锚点，左侧随侧栏切换其他账号；点击右侧固定账号或在菜单选择「设为双屏右侧视图」时正确关闭 / 左右互换。'
  },
  {
    title: '后台恢复不再盖住当前页',
    detail:
      '切到协调者、群聊、记忆、设置等页面或打开弹窗后，后台自动恢复、重载与探测不会再重新挂出 Muse 原生视图覆盖当前页面。'
  },
  {
    title: '置顶常驻热保活修复',
    detail:
      '置顶账号在启动时按错峰延迟后台预热并关闭 Chromium 后台节流，切走或隐藏后页面仍保持活跃；切换代理/指纹/可见性或重启后自动恢复常驻，不再一置顶就掉活。'
  },
  {
    title: '更新检查联网修复',
    detail:
      '反关联开关 host-resolver-rules 会让 Chromium 把所有外部域名解析为 NOTFOUND，导致更新检查与国内镜像全部报 ERR_NAME_NOT_RESOLVED；更新检查与下载改用 Node 原生网络栈，失败时回退 Chromium 网络栈（可走系统代理）。'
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