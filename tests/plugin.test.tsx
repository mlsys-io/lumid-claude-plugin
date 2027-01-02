import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

const BAND = {
  plugin: 'lumid', component: 'AbovePrompt', requestId: 'above-prompt', surface: 'terminal',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const
const ID = '00000000-0000-4000-8000-000000000001'
const REF = 'experiment:workspace/a'
const TOKEN = 'not-a-real-token'

/** The world beneath the plugin: one session, one Lumid, and nothing else on the machine. */
function world(on: On, answer: (path: string, body: unknown) => { status: number; body: unknown }, store: Record<string, unknown> = {}) {
  const calls: { method: string; path: string; auth: string; body: unknown }[] = []
  const w = { calls, state: 'idle' as 'idle' | 'busy', loads: [] as unknown[] }
  const clock = mock.clock(on, { now: 1_800_000_000_000 })
  mock.store(on, store)
  mock.env(on, { HOME: '/home/t' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: ID }))
  on('session.root', () => ({ value: '/proj' }))
  on('session.info', () => ({ value: { transcriptPath: '/c/x.jsonl', state: { status: w.state } } }))
  on('session.load', (_, e) => { w.loads.push(e); return { skip: 'test' } })
  on('fs.read', () => ({ value: '{"version":"9.9.9"}' }))
  on('process.run', (_, e) => {
    const stdout = e.argv[0] === 'uname' ? 'box\n' : e.argv.includes('agents') ? '[]' : ''
    return { value: { exitCode: stdout === '' ? 1 : 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.log', () => ({ value: undefined }))
  on('http.fetch', (_, e) => {
    const path = e.url.replace('https://lum.id/api/v1', '')
    const body: unknown = typeof e.init?.body === 'string' ? JSON.parse(e.init.body) : null
    calls.push({ method: e.init?.method ?? 'GET', path, auth: e.init?.headers?.authorization ?? '', body })
    const a = answer(path, body)
    return { value: { status: a.status, ok: a.status < 300, headers: {}, text: JSON.stringify(a.body) } }
  })
  return { ...w, w, clock }
}
const start = async ($: Engine) => { await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true }) }

test('without a token nothing is sent and nothing is drawn', async ($, on) => {
  const { calls, clock } = world(on, () => ({ status: 200, body: {} }))
  await start($)
  await clock.advance(120_000)
  expect(calls).toHaveLength(0)
  expect((await $.command.run({ command: 'lumid:sessions', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })).text).toContain('Type /lumid:login')
})

test('the heartbeat has the shape of the contract and follows next_poll_sec', { options: { token: TOKEN } }, async ($, on) => {
  const { calls, clock } = world(on, () => ({ status: 200, body: { next_poll_sec: 3, request: null } }))
  await start($)
  await clock.advance(10_000)
  const beats = calls.filter(c => c.path === '/me/terminals/heartbeat')
  expect(beats).toHaveLength(4)
  expect(beats[0]?.auth).toBe(`Bearer ${TOKEN}`)
  expect(beats[0]?.body).toEqual({
    terminal_id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'proj', machine: 'box', project_dir: '', claude_session_id: ID,
    ref: '', state: 'idle', plugin_version: '9.9.9', work: null,
  })
})

test('the folder path is sent only from a terminal tied to a Lumid session', { options: { token: TOKEN } }, async ($, on) => {
  const binding = { ref: REF, app: 'workspace', experiment: 'a', workflow: '', cloneUrl: 'https://xp.io/me/workspace.git' }
  const { calls, clock } = world(on, () => ({ status: 200, body: { next_poll_sec: 3, request: null } }), { [`bind:${ID}`]: binding })
  await start($)
  await clock.advance(2_000)
  expect(calls.find(c => c.path === '/me/terminals/heartbeat')?.body).toMatchObject({ ref: REF, project_dir: '/proj' })
})

test('it backs off quietly while Lumid is down', { options: { token: TOKEN } }, async ($, on) => {
  const { calls, clock } = world(on, () => ({ status: 503, body: {} }))
  await start($)
  await clock.advance(600_000)
  expect(calls.length).toBeLessThan(8)
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Text', text: /Lumid/ })).toBeUndefined()
})

test('a request waits for the turn, shows a notice, and Cancel answers it once more when it comes again', { options: { token: TOKEN } }, async ($, on) => {
  const request = { id: '11111111-0000-4000-8000-000000000000', ref: REF }
  const world_ = world(on, path => path.startsWith('/me/refs/resolve')
    ? { status: 200, body: { ref: REF, app: 'workspace', is_owner: true, clone_url: 'https://xp.io/me/workspace.git', checkout: { kind: 'branch', value: 'cc/a' }, session_id: '00000000-0000-4000-8000-000000000002', machine: 'box', project_dir: '/proj' } }
    : { status: 200, body: { next_poll_sec: 3, request } })
  const { calls, clock, w } = world_
  w.state = 'busy'
  await start($)
  await clock.advance(2_000)
  const ui = await $.ui.mount(BAND)
  expect((await ui.find({ type: 'Text', text: /Opening/ }))?.text).toBe('Lumid: Opening a when this turn ends')
  await ui.press({ key: 'cancel' })
  await clock.advance(10_000)
  const answers = calls.filter(c => c.path.includes('/requests/'))
  expect(answers.length).toBeGreaterThan(1)
  for (const a of answers) expect(a.body).toMatchObject({ status: 'cancelled' })
  expect(calls.filter(c => c.path.startsWith('/me/refs/resolve?ref=experiment'))).toHaveLength(1)
  expect(w.loads).toHaveLength(0)
  expect(await ui.find({ key: 'cancel' })).toBeUndefined()
})
