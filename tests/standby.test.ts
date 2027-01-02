import { expect, test } from 'claude-code/testing'
import { ApiError } from '../hooks/lib/api'
import type { Cloud, CloudDeps, Sent } from '../hooks/lib/cloud'
import type { Found } from '../hooks/lib/cloud_code'
import { codeWords } from '../hooks/lib/cloud_code'
import { fit } from '../hooks/lib/question'
import { Standby, standbyWords } from '../hooks/lib/standby'

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const MIN = 60_000
const code = `lc1.me.${'a'.repeat(32)}`
const binding = { ref: 'experiment:workspace/fix', app: 'workspace', experiment: 'fix', workflow: '', cloneUrl: '' }
const repo = (more: Partial<Found> = {}): Found => ({ top: '/w/a', common: '', branch: 'fix/x', head: 'h1', sent: 's1', tree: 't1', loose: 0, risky: ['.env'], ...more })

/** A computer with one conversation, whose sandboxes and Lumid only write down what they are asked. */
async function place(answer: (body: { new_code?: boolean }) => object = () => ({}), there: object | null = null) {
  const store = new Map<string, unknown>()
  const did: string[] = [], puts: Record<string, unknown>[] = [], logs: string[] = [], asked: string[] = []
  const hold: Record<'before' | 'creating' | 'during' | 'asking' | 'put', () => Promise<unknown>> = { before: async () => {}, creating: async () => {}, during: async () => {}, asking: async () => {}, put: async () => {} }
  const at = { now: 1_000 * MIN, size: 10, repos: [repo()], choice: '' }
  const host = {
    log: (t: string, to?: string) => { if (to === undefined) logs.push(t) },
    clock: { now: async () => at.now }, session: { id: async () => A },
    store: { get: async (k: string) => store.get(k), set: async (k: string, v: unknown) => { store.set(k, v) }, delete: async (k: string) => { store.delete(k) }, keys: async () => [...store.keys()],
      held: async (k: string) => ({ value: store.get(k), version: 1 }), claim: async (k: string, v: unknown) => { store.set(k, v); return true } },
  }
  const api = { call: async (method: string, path: string, body: Record<string, unknown>) => {
    if (method === 'PUT') { puts.push(body); await hold.put(); return answer(body) }
    did.push(`${method} ${path}`)
    return {}
  } }
  const boxes = { state: async () => 'paused', write: async (_: string, path: string, text: string, o: { mode: string }) => { did.push(`write ${path.split('/').at(-1)} ${text === code} ${o.mode}`) }, start: async (_: string, c: string) => { did.push(c.split(' ').at(-1) ?? '') }, setTimeout: async () => {}, kill: async () => { did.push('kill') } }
  const sent = () => ({ sandbox: 'box', conversation: A, root: '/w', size: at.size, sha: 'x', repos: at.repos }) as unknown as Sent
  const cloud = {
    isSending: false, sent: async () => null, isHeld: async () => false, there: async () => there, beating: (_: unknown, work: () => unknown) => work(),
    gather: async () => (await hold.before(), { root: '/w', file: '/f', size: at.size, folders: {}, repos: at.repos, workspace: { files: new Map(), kept: 0 }, memoryDir: '/m', notes: new Map(), kept: 0 }),
    copyOut: async (_: unknown, __: string, isStopped: () => boolean, made: (id: string) => void) => {
      did.push('create'); await hold.creating(); made('box')
      if (isStopped()) throw new Error('stopped')
      await hold.during()
      if (isStopped()) throw new Error('stopped')
      did.push('all'); return sent()
    },
    copyBin: async () => { did.push('bin') },
    copyChanges: async (_: unknown, __: string, last: unknown) => { did.push(last === null ? 'all again' : 'changes'); return sent() },
    awaken: async () => {}, putRunner: async () => {}, forgetBox: async () => { did.push('forget') }, empty: async () => { did.push('empty') }, bringNow: () => { did.push('bring') }, find: async () => sent(),
  }
  const standby = new Standby({ host, api: () => api, boxes, machine: () => 'm', ask: async (q: string) => { asked.push(q); return at.choice } } as unknown as CloudDeps, cloud as unknown as Cloud)
  await standby.agree({ conversation: A, binding, model: '', mode: 'manual', repos: at.repos } as never)
  return { standby, at, did, puts, logs, asked, store, hold }
}
const first = (body: { new_code?: boolean }) => (body.new_code ? { code } : {})

test('the first copy: Lumid hears the yes once, the code goes into the copy, and nothing is copied while nothing changed', async () => {
  const { standby, at, did, puts } = await place(first)
  await standby.look(A, 'idle', 0, false)
  expect(did).toEqual(['create', 'all', 'bin', 'write code true 0600', 'standby'])
  expect(puts).toEqual([{ agreed: true, sandbox_id: 'box', name: 'fix', ref: binding.ref, machine: 'm', state: 'idle', synced: true, new_code: true }])
  at.now += 11 * MIN
  await standby.look(A, 'idle', 0, false)
  expect(did.length).toBe(5)
})

test('later ones: after two quiet minutes or ten others, and only what changed', async () => {
  const { standby, at, did, puts } = await place(first)
  await standby.look(A, 'idle', 0, false)
  at.size = 20
  at.now += MIN
  await standby.look(A, 'idle', at.now - MIN, true)
  await standby.look(A, 'working', 0, true)
  expect(did.length).toBe(5)
  at.now += MIN
  await standby.look(A, 'idle', at.now - 2 * MIN, true)
  expect(did.slice(5)).toEqual(['changes', 'standby'])
  expect(puts.slice(1).map(p => [p.agreed, p.synced, p.new_code])).toEqual([[false, false, false], [false, true, false]])
  at.size = 30
  at.now += 10 * MIN
  await standby.look(A, 'working', 0, false)
  expect(did.length).toBe(9)
})

test('a new file that looks like a secret stops it before anything leaves, and it is said once', async () => {
  const { standby, at, did, puts, logs } = await place(first)
  await standby.look(A, 'idle', 0, false)
  const before = [did.length, puts.length]
  at.repos = [repo({ sent: 's2', tree: 't2', risky: ['.env', 'prod.pem'] })]
  for (const _ of [1, 2]) { at.now += 11 * MIN; await standby.look(A, 'idle', 0, false) }
  expect([did.length, puts.length]).toEqual(before)
  expect(logs.filter(l => l.includes('/w/a/prod.pem may hold a secret')).length).toBe(1)
  expect((await standby.lines())[0]).toContain('NOT copied any more')
})

test('Claude works in the cloud: nothing is copied over it, and the person is asked', async () => {
  let isThere = false
  const { standby, at, did, asked } = await place(b => { if (isThere) throw new ApiError(409, ''); return first(b) }, { id: B, claude_session_id: A, sandbox_id: 'box', state: 'busy', needs: '' })
  await standby.look(A, 'idle', 0, false)
  isThere = true
  at.size = 20
  at.now += 11 * MIN
  at.choice = 'The one in the cloud'
  await standby.look(A, 'idle', 0, false)
  for (let i = 0; i < 20; i++) await Promise.resolve()
  expect(did.slice(5)).toEqual([`POST /me/cloud-standby/${A}/seen`, 'bring'])
  expect(asked.length).toBe(1)
})

test('what Claude does is told when it changes, and not at every heartbeat when that is not taken', async () => {
  let isDown = false
  const { standby, at, puts } = await place(b => { if (isDown) throw new ApiError(503, ''); return first(b) })
  await standby.look(A, 'idle', 0, false)
  await standby.tell(A, 'idle')
  await standby.tell(A, 'working')
  await standby.tell(A, 'idle')
  expect(puts.slice(1).map(p => p.state)).toEqual(['working', 'idle'])
  isDown = true
  for (let i = 0; i < 10; i++) { at.now += 3_000; await standby.tell(A, 'working').catch(() => {}) }
  expect(puts.length).toBe(4)
})

test('stopped at Lumid: it ends here too, and is not agreed to again', async () => {
  let isGone = false
  const { standby, at, did, puts, logs } = await place(b => { if (isGone) throw new ApiError(404, ''); return first(b) })
  await standby.look(A, 'idle', 0, false)
  isGone = true
  at.size = 20
  at.now += 11 * MIN
  await standby.look(A, 'idle', 0, false)
  expect(did.slice(5)).toEqual(['empty'])
  expect(puts.at(-1)?.agreed).toBe(false)
  expect(await standby.of(A)).toBe(null)
  expect(logs.at(-1)).toContain('stopped at Lumid')
})

test('stopped while the first copy is made, at any moment: Lumid hears of no copy after that, and the sandbox goes', async () => {
  for (const [moment, did] of Object.entries({ before: ['empty'], creating: ['create', 'empty', 'forget'], during: ['create', 'kill', 'empty', 'forget'], asking: ['create', 'all', 'bin', 'kill', 'empty', 'forget'] })) {
    const p = await place(first)
    p.hold[moment as 'before'] = () => p.standby.end(A)
    p.standby.isOver = async () => { await p.hold.asking(); return false }
    await p.standby.look(A, 'idle', 0, false)
    expect([moment, p.puts, p.did, await p.standby.of(A)]).toEqual([moment, [], did, null])
  }
})

test('stopped while Lumid is told of the copy: it hears of the end after that', async () => {
  const { standby, did, puts, hold } = await place(first)
  hold.put = () => standby.end(A)
  await standby.look(A, 'idle', 0, false)
  expect([puts.length, did.at(-1), await standby.of(A)]).toEqual([1, 'forget', null])
  expect(did).not.toContain('standby')
})

test('stopped in another terminal, or the session is finished: not registered either', async () => {
  const { standby, did, puts, hold, store } = await place(first)
  hold.during = async () => store.delete(`standby:${A}`)
  await standby.look(A, 'idle', 0, false)
  expect([puts, did]).toEqual([[], ['create', 'all', 'forget']])
  const q = await place(first)
  q.standby.isOver = async () => true
  await q.standby.look(A, 'idle', 0, false)
  expect([q.puts, q.did, await q.standby.of(A)]).toEqual([[], ['create', 'all', 'bin', 'kill', 'empty', 'forget'], null])
})

test('stopped while changes are copied: the sandbox goes, and nobody is told that Lumid stopped it', async () => {
  const { standby, at, did, puts, hold, logs } = await place(first)
  await standby.look(A, 'idle', 0, false)
  at.size = 20
  at.now += 11 * MIN
  hold.put = () => standby.end(A)
  await standby.look(A, 'idle', 0, false)
  expect([puts.length, did.at(-1), await standby.of(A), logs.filter(l => l.includes('stopped at Lumid'))]).toEqual([2, 'forget', null, []])
})

test('an answer that is no code is written nowhere', async () => {
  const { standby, did } = await place(() => ({ code: 'lc1.$(id)' }))
  await standby.look(A, 'idle', 0, false)
  expect(did).toEqual(['create', 'all', 'bin', 'forget'])
})

test('the question fits, whatever goes, and keeps what matters', () => {
  const worst = Array.from({ length: 12 }, (_, i) => repo({ top: `/home/somebody/${'deep/'.repeat(25)}${i}-${'x'.repeat(60)}`, branch: 'b'.repeat(80), loose: 400, risky: Array.from({ length: 30 }, (_, n) => `secret-${n}.env`) }))
  const what = codeWords(worst, '/home/somebody/work', { dirs: [], spare: [], missing: [] }, { files: new Map(), kept: 0 })
  const { text } = fit(standbyWords('n'.repeat(63), what, ['Who answers there: DeepSeek, not Claude.', 'It uses your Lumid credit.']))
  expect(text.length).toBeLessThan(1_900)
  for (const part of ['Nothing moves now', 'again each time something changed', '12 repositories', '360 files look like holding a secret', 'What Claude reads from now on', 'three times without you', 'not Claude', '/lumid:done', 'Stop going on by itself']) expect(text).toContain(part)
})
