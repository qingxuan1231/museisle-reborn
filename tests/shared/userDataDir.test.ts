import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveUserDataDir } from '../../src/main/store/userDataDir'

describe('resolveUserDataDir', () => {
  const appData = join('/appdata')
  const freshDefault = join(appData, 'MuseIsle Reborn')

  it('keeps the legacy MuseIsle directory when it holds account data', () => {
    const exists = (p: string) => p === join(appData, 'MuseIsle', 'accounts.json')
    expect(resolveUserDataDir(appData, freshDefault, exists)).toBe(join(appData, 'MuseIsle'))
  })

  it('keeps the legacy museisle package-name directory when that is where data lives', () => {
    const exists = (p: string) => p === join(appData, 'museisle', 'settings.json')
    expect(resolveUserDataDir(appData, freshDefault, exists)).toBe(join(appData, 'museisle'))
  })

  it('uses the current default for fresh installs', () => {
    expect(resolveUserDataDir(appData, freshDefault, () => false)).toBe(freshDefault)
  })
})
