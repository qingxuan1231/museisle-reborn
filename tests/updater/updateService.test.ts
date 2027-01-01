import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { UpdateDownloadProgress } from '@shared/ipc'
import { APP_DOWNLOAD_URL, APP_SETUP_ASSET_NAME } from '@shared/appMeta'
import {
  AppUpdateService,
  compareVersionTags,
  isAllowedUpdateDownloadUrl,
  normalizeVersionTag,
  parseLatestTagFromAtom,
  type UpdateFetchFn,
  type UpdateFetchResponse
} from '../../src/main/updater/updateService'

const REPO = 'https://github.com/qingxuan1231/museisle-reborn'
const ASSET_URL = `${REPO}/releases/download/v0.1.0-fix.1/MuseIsle-Setup-0.1.0-fix.1-x64.exe`

function jsonResponse(status: number, payload: unknown): UpdateFetchResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    json: async () => payload,
    body: null
  }
}

function bytesResponse(
  bytes: Buffer,
  opts: { status?: number; contentLength?: string | null } = {}
): UpdateFetchResponse {
  const status = opts.status ?? 200
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) =>
        name.toLowerCase() === 'content-length'
          ? opts.contentLength === undefined
            ? String(bytes.byteLength)
            : opts.contentLength
          : null
    },
    json: async () => ({}),
    body: Readable.from([bytes])
  }
}

const RELEASE = {
  tag_name: 'v0.1.0-fix.1',
  name: '0.1.0 修复版',
  body: '修复刷新与状态恢复',
  html_url: `${REPO}/releases/tag/v0.1.0-fix.1`,
  published_at: '2026-12-30T02:00:00Z',
  assets: [
    {
      name: 'MuseIsle-Portable-0.1.0-fix.1-x64.exe',
      size: 100,
      browser_download_url: `${REPO}/releases/download/v0.1.0-fix.1/MuseIsle-Portable-0.1.0-fix.1-x64.exe`
    },
    {
      name: 'MuseIsle-Setup-0.1.0-fix.1-x64.exe',
      size: 2048,
      browser_download_url: ASSET_URL
    }
  ]
}

describe('updateService', () => {
  let dir = ''

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'museisle-update-test-'))
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  function create(fetchImpl: UpdateFetchFn, overrides: { currentVersion?: string; openPath?: (p: string) => Promise<string> } = {}) {
    const events: UpdateDownloadProgress[] = []
    const opened: string[] = []
    const service = new AppUpdateService({
      currentVersion: overrides.currentVersion ?? '0.1.0-fix.1',
      updatesDir: dir,
      fetchFn: fetchImpl,
      openPath:
        overrides.openPath ??
        (async (filePath) => {
          opened.push(filePath)
          return ''
        }),
      emitProgress: (progress) => events.push(progress)
    })
    return { service, events, opened }
  }

  it('allows only GitHub release asset URLs of our repository hosts (official or via known domestic mirrors)', () => {
    expect(isAllowedUpdateDownloadUrl(ASSET_URL)).toBe(true)
    expect(isAllowedUpdateDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/1')).toBe(true)
    expect(isAllowedUpdateDownloadUrl('https://release-assets.githubusercontent.com/x')).toBe(true)
    expect(isAllowedUpdateDownloadUrl(`https://gh-proxy.com/${ASSET_URL}`)).toBe(true)
    expect(isAllowedUpdateDownloadUrl(`https://ghproxy.net/${ASSET_URL}`)).toBe(true)
    expect(isAllowedUpdateDownloadUrl(`https://gh.ddlc.top/${ASSET_URL}`)).toBe(true)

    expect(isAllowedUpdateDownloadUrl('https://evil.example.com/MuseIsle-Setup.exe')).toBe(false)
    expect(isAllowedUpdateDownloadUrl(`https://evil.example.com/${ASSET_URL}`)).toBe(false)
    expect(isAllowedUpdateDownloadUrl('https://gh-proxy.com/https://evil.example.com/setup.exe')).toBe(false)
    expect(isAllowedUpdateDownloadUrl('https://gh-proxy.com/https://github.com/someone-else/repo/releases/download/v1/x.exe')).toBe(false)
    expect(isAllowedUpdateDownloadUrl('http://github.com/qingxuan1231/museisle-reborn/releases/download/v1/x.exe')).toBe(false)
    expect(isAllowedUpdateDownloadUrl('https://github.com/someone-else/repo/releases/download/v1/x.exe')).toBe(false)
    expect(isAllowedUpdateDownloadUrl('https://github.com/qingxuan1231/museisle-reborn-evil/releases/x.exe')).toBe(false)
    expect(isAllowedUpdateDownloadUrl('file:///C:/Windows/System32/cmd.exe')).toBe(false)
    expect(isAllowedUpdateDownloadUrl('')).toBe(false)
    expect(normalizeVersionTag('v0.1.0-FIX.1')).toBe('0.1.0-fix.1')
    expect(compareVersionTags('0.2.2', '0.2.1')).toBe(1)
    expect(compareVersionTags('v0.2.1', '0.2.2')).toBe(-1)
    expect(compareVersionTags('v0.2.2', '0.2.2')).toBe(0)
    expect(compareVersionTags('0.1.0-fix.1', '0.1.0')).toBe(1)
    expect(compareVersionTags('0.1.0-fix.2', '0.1.0-fix.1')).toBe(1)
    expect(compareVersionTags('0.1.0-fix.10', '0.1.0-fix.2')).toBe(1)
    expect(compareVersionTags('0.1.0-fix.2', '0.2.0')).toBe(-1)
    expect(
      parseLatestTagFromAtom(
        '<feed><entry><link rel="alternate" href="https://github.com/qingxuan1231/museisle-reborn/releases/tag/v0.2.0"/></entry></feed>'
      )
    ).toBe('v0.2.0')
    expect(parseLatestTagFromAtom('<feed></feed>')).toBeNull()
  })

  it('reports no_release when the repository has no published Release yet (HTTP 404)', async () => {
    const { service } = create(async () => jsonResponse(404, { message: 'Not Found' }))
    const result = await service.check()
    expect(result.status).toBe('no_release')
    expect(result.currentVersion).toBe('0.1.0-fix.1')
    expect(result.message).toContain('尚未发布')
  })

  it('picks the Setup installer asset and reports update_available / up_to_date', async () => {
    const fetcher: UpdateFetchFn = async (url) => {
      expect(url).toBe('https://api.github.com/repos/qingxuan1231/museisle-reborn/releases/latest')
      return jsonResponse(200, RELEASE)
    }
    const available = await create(fetcher, { currentVersion: '0.1.0' }).service.check()
    expect(available.status).toBe('update_available')
    expect(available.assetName).toBe('MuseIsle-Setup-0.1.0-fix.1-x64.exe')
    expect(available.assetSize).toBe(2048)
    expect(available.downloadUrl).toBe(ASSET_URL)
    expect(available.latestVersion).toBe('0.1.0-fix.1')
    expect(available.releaseNotes).toBe('修复刷新与状态恢复')

    const upToDate = await create(fetcher, { currentVersion: '0.1.0-fix.1' }).service.check()
    expect(upToDate.status).toBe('up_to_date')
    expect(upToDate.localNewer).toBe(false)
    expect(upToDate.assetName).toBe('MuseIsle-Setup-0.1.0-fix.1-x64.exe')

    const localNewer = await create(fetcher, { currentVersion: '0.2.2' }).service.check()
    expect(localNewer.status).toBe('up_to_date')
    expect(localNewer.localNewer).toBe(true)
    expect(localNewer.latestVersion).toBe('0.1.0-fix.1')
    expect(localNewer.message).toBe('当前为最新版本')
  })

  it('picks the renamed MuseIsle-Reborn-Setup installer asset', async () => {
    const fetcher: UpdateFetchFn = async () =>
      jsonResponse(200, {
        ...RELEASE,
        tag_name: 'v0.2.0',
        assets: [
          {
            name: 'MuseIsle-Reborn-Portable-0.2.0-x64.exe',
            size: 100,
            browser_download_url: `${REPO}/releases/download/v0.2.0/MuseIsle-Reborn-Portable-0.2.0-x64.exe`
          },
          {
            name: 'MuseIsle-Reborn-Setup-0.2.0-x64.exe',
            size: 4096,
            browser_download_url: `${REPO}/releases/download/v0.2.0/MuseIsle-Reborn-Setup-0.2.0-x64.exe`
          }
        ]
      })
    const result = await create(fetcher, { currentVersion: '0.1.0-fix.2' }).service.check()
    expect(result.status).toBe('update_available')
    expect(result.assetName).toBe('MuseIsle-Reborn-Setup-0.2.0-x64.exe')
  })

  it('rejects releases whose installer URL is not on an allowed host', async () => {
    const fetcher: UpdateFetchFn = async () =>
      jsonResponse(200, {
        ...RELEASE,
        assets: [{ name: 'MuseIsle-Setup-0.1.0-fix.1-x64.exe', size: 10, browser_download_url: 'https://evil.example.com/setup.exe' }]
      })
    const result = await create(fetcher).service.check()
    expect(result.status).toBe('error')
    expect(result.message).toContain('没有找到可下载的 Windows 安装包')
  })

  it('downloads through the domestic mirror first by default and reports the line used', async () => {
    const payload = Buffer.from('MZ-fake-installer-payload')
    const calledUrls: string[] = []
    const fetcher: UpdateFetchFn = async (url, init) => {
      calledUrls.push(url)
      expect(init?.headers?.['User-Agent']).toBe('MuseIsle-Updater')
      return bytesResponse(payload)
    }
    const { service, events } = create(fetcher)
    const result = await service.download(ASSET_URL, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe', payload.byteLength)
    expect(result.phase).toBe('ready')
    expect(result.line).toBe('gh-proxy.com 国内镜像')
    expect(result.attempt).toBe(1)
    expect(result.totalAttempts).toBe(4)
    expect(calledUrls).toEqual([`https://gh-proxy.com/${ASSET_URL}`])
    expect(result.filePath).toBe(join(dir, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe'))
    expect(await readFile(result.filePath!)).toEqual(payload)

    const phases = events.map((item) => item.phase)
    expect(phases[0]).toBe('downloading')
    expect(events[0].line).toBe('gh-proxy.com 国内镜像')
    expect(phases[phases.length - 1]).toBe('ready')
    const downloading = events.filter((item) => item.phase === 'downloading')
    expect(downloading.some((item) => (item.receivedBytes ?? 0) === payload.byteLength)).toBe(true)
    expect(events[events.length - 1].percent).toBe(100)
  })

  it('falls back to the next line when a mirror fails, and to GitHub official when requested', async () => {
    const payload = Buffer.from('MZ-from-second-line')
    const fetcher: UpdateFetchFn = async (url) => {
      if (url.startsWith('https://gh-proxy.com/')) return bytesResponse(payload, { status: 502 })
      if (url.startsWith('https://ghproxy.net/')) return bytesResponse(payload)
      throw new Error(`unexpected ${url}`)
    }
    const viaFallback = await create(fetcher).service.download(ASSET_URL, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe', payload.byteLength)
    expect(viaFallback.phase).toBe('ready')
    expect(viaFallback.line).toBe('ghproxy.net 国内镜像')
    expect(viaFallback.attempt).toBe(2)

    const directUrls: string[] = []
    const direct = await create(async (url) => {
      directUrls.push(url)
      return bytesResponse(payload)
    }).service.download(ASSET_URL, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe', payload.byteLength, 'github')
    expect(direct.phase).toBe('ready')
    expect(direct.line).toBe('GitHub 官方直连')
    expect(directUrls).toEqual([ASSET_URL])
  })

  it('reports every failed line when all download candidates fail', async () => {
    const fetcher: UpdateFetchFn = async (url) => {
      if (url.startsWith('https://github.com/')) throw new Error('ECONNRESET')
      return bytesResponse(Buffer.from('x'), { status: 503 })
    }
    const { service } = create(fetcher)
    const result = await service.download(ASSET_URL, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe', 10)
    expect(result.phase).toBe('error')
    expect(result.message).toContain('所有下载线路均失败')
    expect(result.message).toContain('gh-proxy.com 国内镜像')
    expect(result.message).toContain('ghproxy.net 国内镜像')
    expect(result.message).toContain('gh.ddlc.top 国内镜像')
    expect(result.message).toContain('GitHub 官方直连')
  })

  it('falls back to probing domestic mirrors when GitHub API is unreachable', async () => {
    const urls: string[] = []
    const fetcher: UpdateFetchFn = async (url) => {
      urls.push(url)
      if (url.includes('api.github.com')) throw new Error('getaddrinfo ENOTFOUND api.github.com')
      if (url.startsWith('https://gh-proxy.com/')) {
        return bytesResponse(Buffer.from('x'), { contentLength: '94000000' })
      }
      return bytesResponse(Buffer.from('not found'), { status: 404 })
    }
    const result = await create(fetcher).service.check()
    expect(result.status).toBe('update_available')
    expect(result.assetName).toBe(APP_SETUP_ASSET_NAME)
    expect(result.assetSize).toBe(94000000)
    expect(result.downloadUrl).toBe(APP_DOWNLOAD_URL)
    expect(result.message).toContain('国内镜像')
    expect(urls[0]).toContain('api.github.com')
    expect(urls[1]).toBe(`${REPO}/releases.atom`)
    expect(urls[2]).toBe(`https://gh-proxy.com/${APP_DOWNLOAD_URL}`)
  })

  it('discovers the latest release tag dynamically from the Atom feed and probes that tag asset via mirrors when the API is unreachable', async () => {
    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <entry>
          <title>0.2.0 修复版</title>
          <link rel="alternate" type="text/html" href="https://github.com/qingxuan1231/museisle-reborn/releases/tag/v0.2.0"/>
        </entry>
      </feed>`
    const called: string[] = []
    const fetcher: UpdateFetchFn = async (url) => {
      called.push(url)
      if (url.includes('api.github.com')) throw new Error('timeout')
      if (url.endsWith('/releases.atom')) {
        return {
          status: 200,
          ok: true,
          headers: { get: () => null },
          json: async () => ({}),
          text: async () => atomXml,
          body: null
        }
      }
      if (url === `https://gh-proxy.com/${REPO}/releases/download/v0.2.0/MuseIsle-Setup-0.2.0-x64.exe`) {
        return bytesResponse(Buffer.from('x'), { contentLength: '51200000' })
      }
      return bytesResponse(Buffer.from('not found'), { status: 404 })
    }
    const result = await create(fetcher, { currentVersion: '0.1.0-fix.1' }).service.check()
    expect(result.status).toBe('update_available')
    expect(result.latestVersion).toBe('0.2.0')
    expect(result.tagName).toBe('v0.2.0')
    expect(result.assetName).toBe('MuseIsle-Setup-0.2.0-x64.exe')
    expect(result.assetSize).toBe(51200000)
    expect(result.downloadUrl).toBe(`${REPO}/releases/download/v0.2.0/MuseIsle-Setup-0.2.0-x64.exe`)
    expect(result.message).toContain('v0.2.0')
    expect(called).not.toContain(`https://gh-proxy.com/${APP_DOWNLOAD_URL}`)
  })

  it('reports no_release when the API is unreachable and every mirror answers 404', async () => {
    const fetcher: UpdateFetchFn = async (url) => {
      if (url.includes('api.github.com')) throw new Error('timeout')
      return bytesResponse(Buffer.from('not found'), { status: 404 })
    }
    const result = await create(fetcher).service.check()
    expect(result.status).toBe('no_release')
  })

  it('reports a combined error when the API and all mirrors are unavailable', async () => {
    const fetcher: UpdateFetchFn = async () => {
      throw new Error('network down')
    }
    const result = await create(fetcher).service.check()
    expect(result.status).toBe('error')
    expect(result.message).toContain('GitHub API 与国内镜像均不可用')
  })

  it('refuses downloads from URLs outside the whitelist', async () => {
    let called = false
    const { service, events } = create(async () => {
      called = true
      return bytesResponse(Buffer.from('x'))
    })
    const result = await service.download('https://evil.example.com/MuseIsle-Setup.exe', 'MuseIsle-Setup.exe', 1)
    expect(result.phase).toBe('error')
    expect(result.message).toContain('白名单')
    expect(called).toBe(false)
    expect(events[events.length - 1].phase).toBe('error')
  })

  it('fails when the downloaded size does not match the release asset size and cleans up the partial file', async () => {
    const fetcher: UpdateFetchFn = async () => bytesResponse(Buffer.from('short'), { contentLength: '5' })
    const { service } = create(fetcher)
    const result = await service.download(ASSET_URL, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe', 9999)
    expect(result.phase).toBe('error')
    expect(result.message).toContain('文件大小校验失败')
    await expect(readFile(join(dir, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe'))).rejects.toThrow()
    await expect(readFile(join(dir, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe.part'))).rejects.toThrow()
  })

  it('cancels an in-flight download', async () => {
    let releaseSecondChunk: (() => void) | null = null
    const secondChunkGate = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve
    })
    const fetcher: UpdateFetchFn = async (_url, init) => {
      const body = (async function* () {
        yield Buffer.from('first-chunk-')
        await secondChunkGate
        expect(init?.signal?.aborted).toBe(true)
        yield Buffer.from('second-chunk')
      })()
      return {
        status: 200,
        ok: true,
        headers: { get: (name) => (name.toLowerCase() === 'content-length' ? '24' : null) },
        json: async () => ({}),
        body
      }
    }
    const events: UpdateDownloadProgress[] = []
    const service = new AppUpdateService({
      currentVersion: '0.1.0-fix.1',
      updatesDir: dir,
      fetchFn: fetcher,
      openPath: async () => '',
      emitProgress: (progress) => {
        events.push(progress)
        if (progress.phase === 'downloading' && (progress.receivedBytes ?? 0) > 0) {
          service.cancel()
          releaseSecondChunk?.()
        }
      }
    })
    const result = await service.download(ASSET_URL, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe', 24)
    expect(result.phase).toBe('cancelled')
    expect(events[events.length - 1].phase).toBe('cancelled')
    await expect(readFile(join(dir, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe'))).rejects.toThrow()
  })

  it('launches the installer only from the updates dir', async () => {
    const { service, opened, events } = create(async () => jsonResponse(500, {}))
    const installerPath = join(dir, 'MuseIsle-Setup-0.1.0-fix.1-x64.exe')

    // Missing file
    const missing = await service.install(installerPath)
    expect(missing.started).toBe(false)
    expect(missing.error).toContain('不存在')

    await writeFile(installerPath, 'MZ')

    // Path traversal / foreign file rejected
    const outsideDir = await mkdtemp(join(tmpdir(), 'museisle-outside-'))
    const outside = join(outsideDir, 'evil.exe')
    await writeFile(outside, 'MZ')
    const rejected = await service.install(outside)
    expect(rejected.started).toBe(false)
    expect(rejected.error).toContain('路径无效')
    await rm(outsideDir, { recursive: true, force: true })

    const nonExe = join(dir, 'notes.txt')
    await writeFile(nonExe, 'hi')
    expect((await service.install(nonExe)).started).toBe(false)

    const ok = await service.install(installerPath)
    expect(ok.started).toBe(true)
    expect(opened).toEqual([installerPath])
    expect(events.some((item) => item.phase === 'installing')).toBe(true)

    // openPath shell error propagates
    const failing = create(async () => jsonResponse(500, {}), {
      openPath: async () => 'Access is denied'
    })
    const failed = await failing.service.install(installerPath)
    expect(failed.started).toBe(false)
    expect(failed.error).toBe('Access is denied')
    expect(failing.events[failing.events.length - 1].phase).toBe('error')
  })
})