import { expect, test } from 'claude-code/testing'

import type { GiveDeps, Taken } from '../hooks/lib/move'
import { Giver, take } from '../hooks/lib/move'

const SID = '00000000-0000-4000-8000-000000000001'

/** One store and one clock, shared by two terminals. The other terminal looks every two seconds, as in real life. */
function world() {
  const data = new Map<string, { value: unknown; version: number }>()
  let version = 0
  const w = { t: 0, state: 'idle' as 'idle' | 'busy' | 'waiting', bound: SID, log: [] as string[], onTick: () => {}, isThere: true }
  const store = {
    get: async (k: string) => data.get(k)?.value,
    held: async (k: string) => data.get(k) ?? { value: undefined, version: 0 },
    set: async (k: string, value: unknown) => { data.set(k, { value: JSON.parse(JSON.stringify(value)) as unknown, version: ++version }) },
    delete: async (k: string) => { data.delete(k) },
    take: async (k: string, v: number) => data.get(k)?.version === v && data.delete(k),
  }
  let looked = 0
  const clock = {
    now: async () => w.t,
    sleep: async (ms: number) => {
      w.t += ms
      if (w.t > 3_600_000) throw new Error('endless')
      w.onTick()
      if (w.isThere && w.t - looked >= 2_000) { looked = w.t; void giver.look(SID) }
      for (let i = 0; i < 20; i++) await Promise.resolve()
    },
  }
  const deps: GiveDeps = {
    store, clock: { now: clock.now, sleep: async ms => { const until = w.t + ms; for (let i = 0; w.t < until && i < 100_000; i++) await Promise.resolve() } },
    here: async () => ({ sessionId: w.bound, state: w.state }),
    save: async () => { w.log.push('save') },
    clear: async () => { w.log.push('clear'); w.bound = 'new'; return { id: 'new' } },
    notice: async t => { w.log.push(`notice ${t}`) },
    gone: async from => { w.log.push(`gone ${from}`) },
  }
  const giver = new Giver(deps)
  return { w, data, store, clock, deps, giver }
}
type W = ReturnType<typeof world>
const ask = (x: W, isStopped = () => false): Promise<Taken> => take(x.store, x.clock, SID, '/here', isStopped)
const steps = (x: W) => x.w.log.filter(l => !l.startsWith('notice'))

test('idle: saves, then lets go, and leaves nothing in the store', async () => {
  const x = world()
  expect(await ask(x)).toBe('free')
  expect(steps(x)).toEqual(['save', 'clear', 'gone /here'])
  expect(x.w.log.at(-1)).toBe('notice null')
  expect(x.data.size).toBe(0)
})

test('mid-turn: nothing is cleared before the turn ends', async () => {
  const x = world()
  x.w.state = 'busy'
  x.w.onTick = () => { if (x.w.t < 60_000) { if (x.w.log.includes('clear')) throw new Error('too early') } else x.w.state = 'idle' }
  expect(await ask(x)).toBe('free')
  expect(x.w.log).toContain('notice Moving this conversation to another terminal when this turn ends')
})

test('nobody answers: it is withdrawn, so that it does not happen later', async () => {
  const x = world()
  x.w.isThere = false
  expect(await ask(x)).toBe('silent')
  expect(x.w.t).toBeLessThan(12_000)
  expect(x.data.size).toBe(0)
  await x.giver.look(SID)
  expect(x.w.log).not.toContain('clear')
})

test('stopped where it was asked: the other terminal keeps its conversation', async () => {
  const x = world()
  x.w.state = 'busy'
  expect(await ask(x, () => x.w.t > 5_000)).toBe('stopped')
  x.w.state = 'idle'
  for (let i = 0; i < 10; i++) await x.clock.sleep(1_000)
  expect(x.w.log).not.toContain('clear')
})

test('Cancel in the terminal that has it', async () => {
  const x = world()
  x.w.state = 'busy'
  x.w.onTick = () => { if (x.w.t > 6_000) x.giver.cancel() }
  expect(await ask(x)).toBe('kept')
  expect(x.w.log).not.toContain('clear')
  expect(x.data.size).toBe(0)
})

test('ten minutes busy is the end', async () => {
  const x = world()
  x.w.state = 'waiting'
  expect(await ask(x)).toBe('busy')
  expect(x.w.log).not.toContain('clear')
})

test('a turn that begins in between is waited for, a refusal is not', async () => {
  const x = world()
  const clear = x.deps.clear
  let n = 0
  x.deps.clear = async () => { if (++n === 1) throw new Error('a turn is running'); return clear() }
  expect(await ask(x)).toBe('free')
  expect(n).toBe(2)
  const y = world()
  y.deps.clear = async () => ({ skip: 'on hold' })
  expect(await ask(y)).toBe('kept')
})

test('an old request, or a broken one, does nothing', async () => {
  for (const v of [{ by: SID, from: '', until: -1 }, { by: 'x', until: 9e15 }, 'x', null]) {
    const x = world()
    await x.store.set(`move:${SID}`, v)
    await x.giver.look(SID)
    expect(steps(x)).toEqual([])
  }
})
