import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppStore } from '../../src/main/store/appStore'

const dirs: string[] = []

function makeStore(): AppStore {
  const dir = mkdtempSync(join(tmpdir(), 'museisle-reorder-'))
  dirs.push(dir)
  return new AppStore(dir)
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('account drag-to-reorder persistence', () => {
  it('persists a manual order per visibility group', async () => {
    const store = makeStore()
    const a = await store.createAccount({ name: 'A', pinned: true })
    const b = await store.createAccount({ name: 'B' })
    const c = await store.createAccount({ name: 'C' })
    const solo = await store.createAccount({ name: 'Solo', visibility: 'standalone' })

    const next = await store.reorderAccounts('team', [c.id, a.id, b.id])
    const byId = new Map(next.map((account) => [account.id, account]))
    expect(byId.get(c.id)?.sortOrder).toBe(0)
    expect(byId.get(a.id)?.sortOrder).toBe(1)
    expect(byId.get(b.id)?.sortOrder).toBe(2)
    // The standalone group is untouched by a team reorder.
    expect(byId.get(solo.id)?.sortOrder).toBe(0)
    expect(store.listAccounts().find((account) => account.id === c.id)?.sortOrder).toBe(0)
  })

  it('rejects orders that cross the team/standalone boundary or drop accounts', async () => {
    const store = makeStore()
    const a = await store.createAccount({ name: 'A' })
    const b = await store.createAccount({ name: 'B' })
    const solo = await store.createAccount({ name: 'Solo', visibility: 'standalone' })

    await expect(store.reorderAccounts('team', [a.id, solo.id])).rejects.toThrow()
    await expect(store.reorderAccounts('team', [a.id])).rejects.toThrow()
    await expect(store.reorderAccounts('team', [a.id, a.id])).rejects.toThrow()
    await expect(store.reorderAccounts('standalone', [solo.id, b.id])).rejects.toThrow()
  })

  it('appends new and visibility-switched accounts to the end of their group', async () => {
    const store = makeStore()
    const a = await store.createAccount({ name: 'A' })
    const b = await store.createAccount({ name: 'B' })
    await store.reorderAccounts('team', [b.id, a.id])

    const c = await store.createAccount({ name: 'C' })
    expect(c.sortOrder).toBe(2)

    const moved = await store.updateAccount(c.id, { visibility: 'standalone' })
    expect(moved.sortOrder).toBe(0)
    const solo2 = await store.createAccount({ name: 'Solo2', visibility: 'standalone' })
    expect(solo2.sortOrder).toBe(1)
  })
})
