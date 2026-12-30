import { describe, expect, it } from 'vitest'
import {
  APP_DOWNLOAD_LINE_OPTIONS,
  APP_DOWNLOAD_MIRRORS,
  APP_DOWNLOAD_URL,
  APP_RELEASES_URL,
  APP_REPO_URL,
  APP_SETUP_ASSET_NAME,
  APP_UPSTREAM_URL,
  APP_VERSION_LABEL,
  buildDownloadCandidates,
  getMirrorDownloadLinks,
  isAllowedExternalUrl
} from '@shared/appMeta'

describe('appMeta About info', () => {
  it('names this build 0.1.0 修复版 2 and points the update link at our project path', () => {
    expect(APP_VERSION_LABEL).toBe('0.1.0 修复版 2')
    expect(APP_REPO_URL).toBe('https://github.com/qingxuan1231/museisle-reborn')
    expect(APP_RELEASES_URL).toBe('https://github.com/qingxuan1231/museisle-reborn/releases')
    expect(APP_UPSTREAM_URL).toBe('https://github.com/Yu-jq/museisle')
  })

  it('exposes a direct download link for the latest release installer asset', () => {
    expect(APP_SETUP_ASSET_NAME).toBe('MuseIsle-Setup-0.1.0-fix.2-x64.exe')
    expect(APP_DOWNLOAD_URL).toBe(
      'https://github.com/qingxuan1231/museisle-reborn/releases/latest/download/MuseIsle-Setup-0.1.0-fix.2-x64.exe'
    )
    expect(isAllowedExternalUrl(APP_DOWNLOAD_URL)).toBe(true)
  })

  it('provides domestic mirror links and orders download candidates mirror-first by default', () => {
    expect(APP_DOWNLOAD_MIRRORS.map((m) => m.prefix)).toEqual([
      'https://gh-proxy.com/',
      'https://ghproxy.net/',
      'https://gh.ddlc.top/'
    ])
    expect(getMirrorDownloadLinks().map((item) => item.url)).toEqual([
      `https://gh-proxy.com/${APP_DOWNLOAD_URL}`,
      `https://ghproxy.net/${APP_DOWNLOAD_URL}`,
      `https://gh.ddlc.top/${APP_DOWNLOAD_URL}`
    ])

    const auto = buildDownloadCandidates(APP_DOWNLOAD_URL)
    expect(auto.map((item) => item.lineId)).toEqual(['gh-proxy', 'ghproxy-net', 'gh-ddlc', 'github'])
    expect(auto[3].url).toBe(APP_DOWNLOAD_URL)

    const githubFirst = buildDownloadCandidates(APP_DOWNLOAD_URL, 'github')
    expect(githubFirst[0].lineId).toBe('github')

    const manual = buildDownloadCandidates(APP_DOWNLOAD_URL, 'ghproxy-net')
    expect(manual.map((item) => item.lineId)).toEqual(['ghproxy-net', 'github', 'gh-proxy', 'gh-ddlc'])

    expect(APP_DOWNLOAD_LINE_OPTIONS[0].id).toBe('auto')
    // Non-project URLs never produce candidates.
    expect(buildDownloadCandidates('https://evil.example.com/setup.exe')).toEqual([])
    expect(getMirrorDownloadLinks('https://evil.example.com/setup.exe')).toEqual([])
  })

  it('only allows project-owned links to be opened in the system browser', () => {
    expect(isAllowedExternalUrl(APP_REPO_URL)).toBe(true)
    expect(isAllowedExternalUrl(APP_RELEASES_URL)).toBe(true)
    expect(isAllowedExternalUrl(`${APP_REPO_URL}#readme`)).toBe(true)
    expect(isAllowedExternalUrl(`${APP_REPO_URL}?tab=readme`)).toBe(true)
    expect(isAllowedExternalUrl(APP_UPSTREAM_URL)).toBe(true)
    expect(isAllowedExternalUrl(`${APP_UPSTREAM_URL}/releases`)).toBe(true)

    expect(isAllowedExternalUrl('https://github.com/qingxuan1231/museisle-reborn-evil')).toBe(false)
    expect(isAllowedExternalUrl('https://evil.example.com/https://github.com/qingxuan1231/museisle-reborn')).toBe(false)
    expect(isAllowedExternalUrl('https://github.com/qingxuan1231')).toBe(false)
    expect(isAllowedExternalUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedExternalUrl('file:///C:/Windows')).toBe(false)
    expect(isAllowedExternalUrl('')).toBe(false)
  })
})