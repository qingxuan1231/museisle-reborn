/**
 * In-app updater for MuseIsle (Windows installer):
 *  - `check()`    queries the latest GitHub Release of our project repository; when the GitHub API
 *                 is unreachable it falls back to probing the latest installer through domestic
 *                 (mainland China) mirrors.
 *  - `download()` streams the installer asset into `<userData>/updates/` with progress events.
 *                 Candidates are tried in order: domestic mirrors first, GitHub official as fallback
 *                 (or the line explicitly picked by the user).
 *  - `install()`  launches the downloaded installer via the injected `openPath` (shell.openPath).
 *
 * Pure Node logic (fetch + fs injected) so it can be unit-tested without Electron.
 */

import { promises as fs } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import {
  APP_DOWNLOAD_MIRRORS,
  APP_DOWNLOAD_URL,
  APP_SETUP_ASSET_NAME,
  buildDownloadCandidates,
  isAllowedGitHubAssetUrl,
  type DownloadCandidate
} from '@shared/appMeta'
import type {
  UpdateCheckResult,
  UpdateDownloadProgress,
  UpdateInstallResult
} from '@shared/ipc'

const DEFAULT_REPO_API_URL = 'https://api.github.com/repos/qingxuan1231/museisle-reborn'

export interface UpdateFetchResponse {
  status: number
  ok: boolean
  headers: { get(name: string): string | null }
  json(): Promise<unknown>
  text?(): Promise<string>
  body: AsyncIterable<Uint8Array> | null
}

export type UpdateFetchFn = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<UpdateFetchResponse>

export interface AppUpdateServiceDeps {
  /** Current running version, e.g. `0.1.0-fix.1`. */
  currentVersion: string
  /** Directory where downloaded installers are stored (`<userData>/updates`). */
  updatesDir: string
  fetchFn: UpdateFetchFn
  /** Electron `shell.openPath` compatible opener; resolves to an empty string on success. */
  openPath: (filePath: string) => Promise<string>
  emitProgress: (progress: UpdateDownloadProgress) => void
  repoApiUrl?: string
}

interface GitHubAsset {
  name?: unknown
  size?: unknown
  browser_download_url?: unknown
}

interface GitHubRelease {
  tag_name?: unknown
  name?: unknown
  body?: unknown
  html_url?: unknown
  published_at?: unknown
  assets?: unknown
}

/**
 * True when the URL is either our repository's own GitHub release asset URL or the same URL
 * prefixed with one of the known domestic mirror prefixes.
 */
export function isAllowedUpdateDownloadUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0) return false
  if (isAllowedGitHubAssetUrl(url)) return true
  for (const mirror of APP_DOWNLOAD_MIRRORS) {
    if (url.startsWith(mirror.prefix)) {
      const target = url.slice(mirror.prefix.length)
      if (isAllowedGitHubAssetUrl(target)) return true
    }
  }
  return false
}

export function normalizeVersionTag(value: string | undefined | null): string {
  return String(value ?? '')
    .trim()
    .replace(/^v/i, '')
    .toLowerCase()
}

/**
 * Compare two release version strings (`v0.2.2`, `0.1.0-fix.2`, ...).
 * This project's `-fix.N` suffix is a post-release hotfix, so `0.1.0-fix.1` is NEWER than
 * `0.1.0` (standard semver would treat a hyphen suffix as a prerelease and order it lower).
 * Returns >0 when a is newer than b, <0 when older, 0 when equal.
 */
export function compareVersionTags(a: string | undefined | null, b: string | undefined | null): number {
  const left = normalizeVersionTag(a)
  const right = normalizeVersionTag(b)
  if (!left && !right) return 0
  if (!left) return -1
  if (!right) return 1
  if (left === right) return 0

  const parse = (value: string): { core: number[]; suffix: string } | null => {
    const match = /^(\d+(?:\.\d+)*)(?:-([0-9a-z.-]+))?(?:\+.*)?$/i.exec(value)
    if (!match) return null
    return {
      core: match[1]!.split('.').map((part) => Number(part)),
      suffix: (match[2] ?? '').toLowerCase()
    }
  }

  const pa = parse(left)
  const pb = parse(right)
  if (!pa || !pb) return left.localeCompare(right)

  const coreLen = Math.max(pa.core.length, pb.core.length)
  for (let i = 0; i < coreLen; i += 1) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  if (pa.suffix === pb.suffix) return 0

  const fixA = /^fix(?:\.(\d+))?$/.exec(pa.suffix)
  const fixB = /^fix(?:\.(\d+))?$/.exec(pb.suffix)
  const rank = (suffix: string, fix: RegExpExecArray | null): number => {
    if (!suffix) return 1 // plain release
    if (fix) return 2 // project post-release hotfix
    return 0 // other prerelease tags sort below the plain release
  }
  const rankA = rank(pa.suffix, fixA)
  const rankB = rank(pb.suffix, fixB)
  if (rankA !== rankB) return rankA > rankB ? 1 : -1
  if (fixA && fixB) {
    const numA = fixA[1] ? Number(fixA[1]) : 1
    const numB = fixB[1] ? Number(fixB[1]) : 1
    if (numA !== numB) return numA > numB ? 1 : -1
  }
  return pa.suffix > pb.suffix ? 1 : -1
}

function sanitizeAssetName(name: string): string {
  const base = basename(name).replace(/[^\w.\-+]/g, '_')
  return /\.exe$/i.test(base) ? base : ''
}

/** Extract the newest release tag from a GitHub `releases.atom` feed. */
export function parseLatestTagFromAtom(xml: string): string | null {
  if (typeof xml !== 'string' || xml.length === 0) return null
  const entry = xml.match(/<entry\b[\s\S]*?<\/entry>/i)
  if (!entry) return null
  const link = entry[0].match(/<link\b[^>]*href="([^"]+)"/i)
  if (!link) return null
  const href = link[1].replace(/&amp;/g, '&')
  const tag = href.match(/\/releases\/tag\/([^/?#"]+)/i)
  if (!tag) return null
  try {
    return decodeURIComponent(tag[1])
  } catch {
    return tag[1]
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function timeoutSignal(ms: number): AbortSignal | undefined {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms)
  }
  return undefined
}

export class AppUpdateService {
  private readonly deps: AppUpdateServiceDeps
  private readonly repoApiUrl: string
  private abortController: AbortController | null = null
  private downloading = false

  constructor(deps: AppUpdateServiceDeps) {
    this.deps = deps
    this.repoApiUrl = deps.repoApiUrl ?? DEFAULT_REPO_API_URL
  }

  async check(): Promise<UpdateCheckResult> {
    const currentVersion = this.deps.currentVersion
    let apiMessage = ''
    try {
      const res = await this.deps.fetchFn(`${this.repoApiUrl}/releases/latest`, {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'MuseIsle-Updater'
        },
        signal: timeoutSignal(12000)
      })
      if (res.status === 404) {
        return {
          status: 'no_release',
          currentVersion,
          message: '项目仓库尚未发布任何 Release，暂时没有可下载的安装包。'
        }
      }
      if (!res.ok) {
        apiMessage = `GitHub API 返回 HTTP ${res.status}`
      } else {
        const data = (await res.json()) as GitHubRelease
        const assets = Array.isArray(data.assets) ? (data.assets as GitHubAsset[]) : []
        const exeAssets = assets.filter(
          (asset): asset is GitHubAsset & { name: string; browser_download_url: string } =>
            typeof asset.name === 'string' &&
            typeof asset.browser_download_url === 'string' &&
            /\.exe$/i.test(asset.name)
        )
        const asset =
          exeAssets.find((item) => /^museisle(-reborn)?-setup-.*\.exe$/i.test(item.name)) ??
          exeAssets.find((item) => /setup.*\.exe$/i.test(item.name)) ??
          exeAssets[0]

        const tagName = typeof data.tag_name === 'string' ? data.tag_name : undefined
        const latestVersion = normalizeVersionTag(tagName) || undefined
        if (!asset || !isAllowedUpdateDownloadUrl(asset.browser_download_url)) {
          return {
            status: 'error',
            currentVersion,
            latestVersion,
            tagName,
            message: '最新 Release 中没有找到可下载的 Windows 安装包（MuseIsle-Reborn-Setup-*.exe）。'
          }
        }

        const upToDate =
          latestVersion !== undefined &&
          compareVersionTags(latestVersion, currentVersion) <= 0
        const localNewer =
          latestVersion !== undefined &&
          compareVersionTags(latestVersion, currentVersion) < 0
        return {
          status: upToDate ? 'up_to_date' : 'update_available',
          currentVersion,
          latestVersion,
          localNewer,
          tagName,
          releaseName: typeof data.name === 'string' ? data.name : undefined,
          releaseNotes: typeof data.body === 'string' ? data.body.slice(0, 4000) : undefined,
          assetName: asset.name,
          assetSize: typeof asset.size === 'number' ? asset.size : undefined,
          downloadUrl: asset.browser_download_url,
          htmlUrl: typeof data.html_url === 'string' ? data.html_url : undefined,
          publishedAt: typeof data.published_at === 'string' ? data.published_at : undefined,
          message: localNewer ? '当前为最新版本' : undefined
        }
      }
    } catch (err) {
      apiMessage = errorMessage(err)
    }
    // GitHub API unreachable (blocked / timeout / rate-limited): probe latest installer via mirrors.
    return this.checkViaMirrors(apiMessage)
  }

  private get repoWebBase(): string {
    return this.repoApiUrl
      .replace(/^https:\/\/api\.github\.com\/repos\//i, 'https://github.com/')
      .replace(/\/+$/, '')
  }

  /** Read the newest release tag from the repository's public Atom feed (no GitHub API needed). */
  private async fetchLatestTagFromAtom(): Promise<string | null> {
    try {
      const res = await this.deps.fetchFn(`${this.repoWebBase}/releases.atom`, {
        headers: {
          Accept: 'application/atom+xml',
          'User-Agent': 'MuseIsle-Updater'
        },
        signal: timeoutSignal(10000)
      })
      if (!res.ok || typeof res.text !== 'function') return null
      return parseLatestTagFromAtom(await res.text())
    } catch {
      return null
    }
  }

  private async probeMirror(candidate: DownloadCandidate): Promise<{
    ok: boolean
    status?: number
    error?: string
    size?: number
  }> {
    try {
      const res = await this.deps.fetchFn(candidate.url, {
        headers: { 'User-Agent': 'MuseIsle-Updater' },
        signal: timeoutSignal(15000)
      })
      if (res.ok) {
        const headerLength = Number(res.headers.get('content-length'))
        return {
          ok: true,
          status: res.status,
          size: Number.isFinite(headerLength) && headerLength > 0 ? headerLength : undefined
        }
      }
      return { ok: false, status: res.status }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  }

  private async checkViaMirrors(apiMessage: string): Promise<UpdateCheckResult> {
    const currentVersion = this.deps.currentVersion
    const errors: string[] = []
    let anyReachable = false
    let sawNotFound = false

    // 1) Discover the latest tag dynamically from releases.atom, then probe that tag's installer via mirrors.
    const latestTag = await this.fetchLatestTagFromAtom()
    if (latestTag) {
      const normalized = normalizeVersionTag(latestTag)
      const assetNames = Array.from(
        new Set([
          `MuseIsle-Reborn-Setup-${normalized}-x64.exe`,
          `MuseIsle-Reborn-Setup-${latestTag}-x64.exe`,
          `MuseIsle-Setup-${normalized}-x64.exe`,
          `MuseIsle-Setup-${latestTag}-x64.exe`,
          APP_SETUP_ASSET_NAME
        ])
      ).filter((name) => /^[\w.\-+]+\.exe$/i.test(name))
      for (const assetName of assetNames) {
        const githubAssetUrl = `${this.repoWebBase}/releases/download/${encodeURIComponent(latestTag)}/${assetName}`
        const candidates = buildDownloadCandidates(githubAssetUrl, 'auto').filter(
          (candidate) => candidate.lineId !== 'github'
        )
        for (const candidate of candidates) {
          const probe = await this.probeMirror(candidate)
          if (probe.status !== undefined) anyReachable = true
          if (probe.ok) {
            const cmp = normalized.length > 0 ? compareVersionTags(normalized, currentVersion) : 1
            const upToDate = normalized.length > 0 && cmp <= 0
            const localNewer = normalized.length > 0 && cmp < 0
            return {
              status: upToDate ? 'up_to_date' : 'update_available',
              currentVersion,
              latestVersion: normalized || undefined,
              localNewer,
              tagName: latestTag,
              releaseName: '最新 Release（经国内镜像探测）',
              assetName,
              assetSize: probe.size,
              downloadUrl: githubAssetUrl,
              message: localNewer
                ? '当前为最新版本'
                : `GitHub API 不可达（${apiMessage}），已从最新 Release ${latestTag} 获取安装包地址并经 ${candidate.lineLabel} 探测可用。`
            }
          }
          if (probe.status === 404) sawNotFound = true
        }
      }
    }

    // 2) Fallback: probe the latest-release permalink of the bundled asset name via mirrors.
    const mirrorCandidates = buildDownloadCandidates(APP_DOWNLOAD_URL, 'auto').filter(
      (candidate) => candidate.lineId !== 'github'
    )
    for (const candidate of mirrorCandidates) {
      const probe = await this.probeMirror(candidate)
      if (probe.status !== undefined) anyReachable = true
      if (probe.ok) {
        return {
          status: 'update_available',
          currentVersion,
          releaseName: '最新 Release（经国内镜像探测）',
          assetName: APP_SETUP_ASSET_NAME,
          assetSize: probe.size,
          downloadUrl: APP_DOWNLOAD_URL,
          message: `GitHub API 不可达（${apiMessage}），已通过 ${candidate.lineLabel} 探测到最新安装包。`
        }
      }
      if (probe.status === 404) {
        sawNotFound = true
        errors.push(`${candidate.lineLabel}: HTTP 404`)
      } else if (probe.error) {
        errors.push(`${candidate.lineLabel}: ${probe.error}`)
      } else {
        errors.push(`${candidate.lineLabel}: HTTP ${probe.status}`)
      }
    }

    if (anyReachable && sawNotFound && errors.every((item) => item.endsWith('HTTP 404'))) {
      return {
        status: 'no_release',
        currentVersion,
        message: '未找到可下载的最新安装包（项目仓库可能尚未发布 Release）。'
      }
    }
    return {
      status: 'error',
      currentVersion,
      message: `检查更新失败：GitHub API 与国内镜像均不可用（${apiMessage}；${errors.join('；')}）`
    }
  }

  async download(
    downloadUrl: string,
    assetName: string,
    expectedSize?: number,
    preferredLineId: string = 'auto'
  ): Promise<UpdateDownloadProgress> {
    const cancelledProgress = (): UpdateDownloadProgress => {
      const progress: UpdateDownloadProgress = { phase: 'cancelled', message: '已取消下载。' }
      this.deps.emitProgress(progress)
      return progress
    }
    const fail = (message: string): UpdateDownloadProgress => {
      const progress: UpdateDownloadProgress = { phase: 'error', message }
      this.deps.emitProgress(progress)
      return progress
    }

    if (!isAllowedUpdateDownloadUrl(downloadUrl)) {
      return fail('下载地址不在允许的白名单内，已拒绝下载。')
    }
    if (this.downloading) {
      return fail('已有下载任务正在进行中。')
    }
    const safeName = sanitizeAssetName(assetName)
    if (!safeName) {
      return fail('安装包文件名无效。')
    }
    const candidates = buildDownloadCandidates(downloadUrl, preferredLineId)
    if (candidates.length === 0) {
      return fail('下载地址不在允许的白名单内，已拒绝下载。')
    }

    const updatesDir = resolve(this.deps.updatesDir)
    const finalPath = join(updatesDir, safeName)
    const partPath = `${finalPath}.part`
    const controller = new AbortController()
    this.abortController = controller
    this.downloading = true

    const failures: string[] = []
    try {
      await fs.mkdir(updatesDir, { recursive: true })
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index]
        if (controller.signal.aborted) {
          return cancelledProgress()
        }
        try {
          const ready = await this.downloadFromCandidate(candidate, {
            attempt: index + 1,
            totalAttempts: candidates.length,
            partPath,
            finalPath,
            safeName,
            expectedSize,
            signal: controller.signal
          })
          return ready
        } catch (err) {
          await fs.rm(partPath, { force: true }).catch(() => undefined)
          if (controller.signal.aborted) {
            return cancelledProgress()
          }
          failures.push(`${candidate.lineLabel}（${errorMessage(err)}）`)
        }
      }
      return fail(`所有下载线路均失败：${failures.join('；')}`)
    } finally {
      this.downloading = false
      if (this.abortController === controller) {
        this.abortController = null
      }
    }
  }

  private async downloadFromCandidate(
    candidate: DownloadCandidate,
    opts: {
      attempt: number
      totalAttempts: number
      partPath: string
      finalPath: string
      safeName: string
      expectedSize?: number
      signal: AbortSignal
    }
  ): Promise<UpdateDownloadProgress> {
    const baseProgress = {
      line: candidate.lineLabel,
      attempt: opts.attempt,
      totalAttempts: opts.totalAttempts
    }
    this.deps.emitProgress({
      phase: 'downloading',
      receivedBytes: 0,
      totalBytes: opts.expectedSize,
      percent: 0,
      ...baseProgress
    })
    await fs.rm(opts.partPath, { force: true })
    const res = await this.deps.fetchFn(candidate.url, {
      headers: { 'User-Agent': 'MuseIsle-Updater' },
      signal: opts.signal
    })
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status}`)
    }
    const headerLength = Number(res.headers.get('content-length'))
    const totalBytes =
      Number.isFinite(headerLength) && headerLength > 0 ? headerLength : opts.expectedSize ?? 0

    const handle = await fs.open(opts.partPath, 'w')
    let receivedBytes = 0
    let lastEmitAt = 0
    try {
      for await (const chunk of res.body) {
        if (opts.signal.aborted) {
          throw new Error('cancelled')
        }
        const buf = Buffer.from(chunk)
        await handle.write(buf)
        receivedBytes += buf.byteLength
        const now = Date.now()
        if (now - lastEmitAt >= 150) {
          lastEmitAt = now
          this.deps.emitProgress({
            phase: 'downloading',
            receivedBytes,
            totalBytes: totalBytes || undefined,
            percent:
              totalBytes > 0 ? Math.min(99, Math.round((receivedBytes / totalBytes) * 100)) : undefined,
            ...baseProgress
          })
        }
      }
    } finally {
      await handle.close().catch(() => undefined)
    }

    if (opts.signal.aborted) {
      throw new Error('cancelled')
    }
    if (opts.expectedSize && opts.expectedSize > 0 && receivedBytes !== opts.expectedSize) {
      throw new Error(`文件大小校验失败（应为 ${opts.expectedSize} 字节，实际 ${receivedBytes} 字节）`)
    }
    await fs.rm(opts.finalPath, { force: true })
    await fs.rename(opts.partPath, opts.finalPath)
    const ready: UpdateDownloadProgress = {
      phase: 'ready',
      receivedBytes,
      totalBytes: totalBytes || receivedBytes,
      percent: 100,
      filePath: opts.finalPath,
      message: opts.safeName,
      ...baseProgress
    }
    this.deps.emitProgress(ready)
    return ready
  }

  cancel(): void {
    this.abortController?.abort()
  }

  async install(filePath: string): Promise<UpdateInstallResult> {
    const updatesDir = resolve(this.deps.updatesDir)
    const resolved = resolve(filePath)
    if (!resolved.startsWith(`${updatesDir}${sep}`) || !/\.exe$/i.test(resolved)) {
      return { started: false, error: '安装包路径无效。' }
    }
    const stat = await fs.stat(resolved).catch(() => null)
    if (!stat || !stat.isFile()) {
      return { started: false, error: '安装包文件不存在，请重新下载。' }
    }
    this.deps.emitProgress({ phase: 'installing', filePath: resolved, message: '正在启动安装程序…' })
    try {
      const openError = await this.deps.openPath(resolved)
      if (openError) {
        this.deps.emitProgress({ phase: 'error', message: `无法启动安装程序：${openError}` })
        return { started: false, error: openError }
      }
      return { started: true }
    } catch (err) {
      const message = errorMessage(err)
      this.deps.emitProgress({ phase: 'error', message: `无法启动安装程序：${message}` })
      return { started: false, error: message }
    }
  }
}