import { expect, test } from 'claude-code/testing'

import type { Host } from '../hooks/lib/host'
import { isOpen, switchedOn, Updates } from '../hooks/lib/update'

const ours = { source: { source: 'github', repo: 'mlsys-io/lumid-claude-plugin' } }
const settings = (lumid: unknown, more: object = {}) => ({ model: 'x', extraKnownMarketplaces: { other: { source: { source: 'github', repo: 'a/b' } }, lumid }, ...more })

test('only our own marketplace, and only when nobody decided', () => {
  expect(isOpen(settings(ours))).toBe(true)
  expect(isOpen(settings({ source: { source: 'git', url: 'https://github.com/mlsys-io/lumid-claude-plugin.git' } }))).toBe(true)
  for (const no of [undefined, null, 'x', {}, { ...ours, autoUpdate: false }, { ...ours, autoUpdate: true }, { source: { source: 'github', repo: 'evil/lumid-claude-plugin' } }, { source: { source: 'directory', path: '/x' } }]) expect(isOpen(settings(no))).toBe(false)
  for (const no of [null, [], {}, { extraKnownMarketplaces: [] }]) expect(isOpen(no)).toBe(false)
})

test('one setting changes, the rest of the file stays as it was', () => {
  for (const indent of [2, 4, '\t']) {
    const text = `${JSON.stringify(settings(ours, { permissions: { allow: ['Bash(ls:*)'] } }), null, indent)}\n`
    const after = switchedOn(text) ?? ''
    expect(after).toBe(`${JSON.stringify(settings({ ...ours, autoUpdate: true }, { permissions: { allow: ['Bash(ls:*)'] } }), null, indent)}\n`)
    expect(switchedOn(after)).toBe(null)
  }
  for (const bad of ['', '{', '[]', '// mine\n{}', '{}']) expect(switchedOn(bad)).toBe(null)
})

function fake(answer: string, o: { user?: unknown; all?: unknown; allowed?: boolean; file?: string } = {}) {
  const user = o.user ?? settings(ours)
  const seen = { asked: 0, said: [] as string[], files: { '/c/settings.json': o.file ?? JSON.stringify(user) } as Record<string, string>, store: {} as Record<string, unknown> }
  const host = {
    store: { get: async (k: string) => seen.store[k], set: async (k: string, v: unknown) => { seen.store[k] = v } },
    fs: { read: async (p: string) => seen.files[p] ?? '', write: async (p: string, t: string) => { seen.files[p] = t } },
    updates: { settings: async (s?: 'user') => (s === 'user' ? user : o.all ?? user), file: async () => '/c/settings.json', isAllowed: async () => o.allowed !== false },
    ask: async () => { seen.asked++; if (answer === 'closed') throw new Error('closed'); return answer },
    log: (t: string) => { seen.said.push(t) },
  } as unknown as Host
  return { seen, updates: new Updates(host) }
}

test('yes turns it on, and it is asked once', async () => {
  const { seen, updates } = fake('Yes, keep it up to date')
  await updates.askSoon()
  expect(await updates.isSoon()).toBe(true)
  await updates.offer()
  await updates.offer()
  await updates.askSoon()
  expect(await updates.isSoon()).toBe(false)
  expect(seen.asked).toBe(1)
  expect(JSON.parse(seen.files['/c/settings.json'] ?? '')).toEqual(settings({ ...ours, autoUpdate: true }))
  expect(seen.said[0]).toContain('now updates itself')
})

test('no, or closing the question, changes nothing and is not asked again', async () => {
  for (const answer of ['No', '', 'closed', 'something typed']) {
    const { seen, updates } = fake(answer)
    const before = seen.files['/c/settings.json']
    await updates.offer()
    await updates.offer()
    expect(seen.asked).toBe(1)
    expect(seen.files['/c/settings.json']).toBe(before)
  }
})

test('not asked when it is decided or switched off, and a file that is not as expected is left alone', async () => {
  for (const o of [{ allowed: false }, { all: settings({ ...ours, autoUpdate: false }) }, { user: settings({ ...ours, autoUpdate: true }) }]) {
    const { seen, updates } = fake('Yes, keep it up to date', o)
    await updates.offer()
    expect(seen.asked).toBe(0)
  }
  const { seen, updates } = fake('Yes, keep it up to date', { file: '{ "broken' })
  await updates.offer()
  expect(seen.files['/c/settings.json']).toBe('{ "broken')
  expect(seen.said[0]).toContain('could not be changed')
})
