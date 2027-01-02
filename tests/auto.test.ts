import { expect, test } from 'claude-code/testing'

import { Auto } from '../hooks/lib/auto'
import type { Base } from '../hooks/lib/auto'
import type { Host } from '../hooks/lib/host'

const KEY = ['gh', 'p_', 'FaKe1234567890abcdefGHIJKLmnop'].join('')
const BASE = {
  app: { ref: '', app: 'workspace', experiment: '', workflow: '', cloneUrl: 'u' }, main: 'm', ws: {},
  areas: [{ id: 'mcp', name: 'MCP' }, { id: 'ui', name: 'UI' }], sessions: [{ id: 'old-work', title: 'Old work', area: 'ui', isActive: true }, { id: 'ended', title: 'Ended', area: 'ui', isActive: false }],
} as unknown as Base

function world(o: { answers?: string[]; reply?: object | null; store?: Record<string, unknown> } = {}) {
  const w = {
    store: { 'auto:/w': 'yes', ...o.store } as Record<string, unknown>, answers: o.answers ?? [], reply: (o.reply === undefined ? { work: true, title: 'Show the cost', area: 'ui', continues: '' } : o.reply) as object | null,
    now: 1_000, asked: [] as string[], prompts: [] as string[], created: [] as string[], taken: [] as string[], undone: [] as string[], said: [] as string[],
    isDown: false, bound: false, isUndoOk: true, sessionId: 's1', hold: null as Promise<void> | null,
  }
  const host = {
    store: { get: async (k: string) => w.store[k], set: async (k: string, v: unknown) => { w.store[k] = v } },
    session: { redact: async (t: string) => t },
    clock: { now: async () => w.now, sleep: () => new Promise(() => {}) },
    complete: async (r: { prompt: string }) => { w.prompts.push(r.prompt); await w.hold; return w.reply === null ? { isAnswered: false } : { isAnswered: true, text: JSON.stringify(w.reply) } },
    ask: async (q: string) => { w.asked.push(q); return w.answers.shift() ?? '' },
    log: (t: string) => { w.said.push(t) },
  } as unknown as Host
  const auto = new Auto({
    host,
    here: () => ({ sessionId: w.sessionId, folder: '/w/sub', isBound: w.bound, isReady: true }),
    base: async () => { if (w.isDown) throw new Error('down'); return BASE },
    create: async (_, title, area) => { w.created.push(`${title}/${area}`); return { ref: `experiment:workspace/${title}`, app: 'workspace', experiment: title, workflow: area, cloneUrl: 'u' } },
    take: async (id, b) => { w.taken.push(`${id}:${b.experiment}`); w.bound = true },
    undo: async (_, b) => { if (!w.isUndoOk) return null; w.undone.push(b.experiment); w.bound = false; return 'gone' },
    draw: async () => {},
  })
  return { w, auto }
}
const rest = async () => { for (let i = 0; i < 60; i++) await Promise.resolve() }

test('work makes a session, with Undo until the next request', async () => {
  const { w, auto } = world()
  auto.hear('please show what a sandbox costs')
  expect(w.prompts).toHaveLength(0) // the prompt is not held up
  await rest()
  expect(w.created).toEqual(['Show the cost/ui'])
  expect(w.taken).toEqual(['s1:Show the cost'])
  expect(auto.choice?.buttons.map(b => b.key)).toEqual(['undo'])
  auto.hear('and make it green please')
  await rest()
  expect(auto.choice).toBe(null)
  expect(w.created).toHaveLength(1)
})

test('questions, short words and folders with a no make nothing', async () => {
  const q = world({ reply: { work: false, title: '', area: '', continues: '' } })
  q.auto.hear('hi'), q.auto.hear('what does the broker do?')
  await rest()
  expect(q.w.prompts).toHaveLength(1)
  expect(q.w.created).toEqual([])
  q.w.reply = { work: true, title: 'Fix it', area: 'nowhere', continues: 'ended' }
  q.auto.hear('good, then fix that')
  await rest()
  expect(q.w.prompts[1]).toContain('what does the broker do?')
  expect(q.w.created).toEqual(['Fix it/mcp']) // an area that is not there becomes the first, and ended work is not continued
  const no = world({ store: { 'auto:/w/sub': 'no' } })
  no.auto.hear('please show what a sandbox costs')
  await rest()
  expect(no.w.prompts).toHaveLength(0)
})

test('a folder is asked about once, and only for work', async () => {
  const { w, auto } = world({ store: { 'auto:/w': undefined }, answers: ['No'] })
  w.reply = { work: false, title: '', area: '', continues: '' }
  auto.hear('what does the broker do?')
  await rest()
  expect(w.asked).toHaveLength(0)
  w.reply = { work: true, title: 'Fix it', area: 'ui', continues: '' }
  auto.hear('please fix it now')
  await rest()
  auto.hear('please fix it now, really')
  await rest()
  expect(w.asked).toHaveLength(1)
  expect(w.created).toEqual([])
  expect(w.store['auto:/w/sub']).toBe('no')
  const yes = world({ store: { 'auto:/w': undefined }, answers: ['Yes, in this folder'] })
  yes.auto.hear('please fix it now')
  await rest()
  expect(yes.w.created).toHaveLength(1)
})

test('Undo takes it back, and this conversation makes no other', async () => {
  const { w, auto } = world()
  auto.hear('please show what a sandbox costs')
  await rest()
  w.isUndoOk = false
  await auto.press('undo')
  expect(auto.choice?.buttons[0]?.key).toBe('undo') // Lumid was down: it can be pressed again
  w.isUndoOk = true
  await auto.press('undo')
  expect(w.undone).toEqual(['Show the cost'])
  auto.hear('please show what a sandbox costs')
  await auto.settle(1_000)
  expect(w.created).toHaveLength(1)
  expect(w.store['auto-off:s1']).toBe(true)
})

test('open work is offered, not made again', async () => {
  for (const [key, created, taken] of [['continue', [], ['s1:old-work']], ['new', ['Show the cost/ui'], ['s1:Show the cost']]] as const) {
    const { w, auto } = world({ reply: { work: true, title: 'Show the cost', area: 'ui', continues: 'old-work' } })
    auto.hear('go on with the old work please')
    await rest()
    expect(w.created).toEqual([])
    expect(auto.choice?.buttons).toHaveLength(2)
    await auto.press(key)
    expect(w.created).toEqual([...created])
    expect(w.taken).toEqual([...taken])
  }
})

test('Lumid down: nothing now, a session later', async () => {
  const { w, auto } = world()
  w.isDown = true
  auto.hear('please show what a sandbox costs')
  await rest()
  auto.again(w.now + 1_000)
  await rest()
  expect(w.prompts).toHaveLength(0)
  w.isDown = false
  auto.again(w.now + 31_000)
  await rest()
  expect(w.created).toHaveLength(1)
})

test('a key in the request reaches neither the model nor the title, and another conversation is left alone', async () => {
  const { w, auto } = world()
  w.reply = { work: true, title: `Use ${KEY}`, area: 'ui', continues: '' }
  auto.hear(`please use ${KEY} for the sandbox`)
  await rest()
  expect(w.prompts[0]).not.toContain(KEY)
  expect(w.created).toEqual([])
  w.reply = { work: true, title: 'Use [removed] there', area: 'ui', continues: '' }
  let go = () => {}
  w.hold = new Promise<void>(r => { go = r })
  auto.hear('please do that now')
  await rest()
  w.sessionId = 's2'
  go()
  await rest()
  expect(w.created).toEqual([])
})

test('Claude starts to work in a repository: a session is made even when the request did not look like work', async () => {
  const { w, auto } = world({ reply: { work: false, title: 'Look at the cost', area: 'ui', continues: '' } })
  auto.hear('what about the sandbox costs')
  await auto.settle(1_000)
  expect(w.created).toEqual(['Look at the cost/ui'])
})
