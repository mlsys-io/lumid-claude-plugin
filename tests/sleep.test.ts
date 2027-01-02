import { expect, test } from 'claude-code/testing'

import { Cloner } from '../hooks/lib/clone'
import type { Workspace } from '../hooks/lib/git'
import type { Host } from '../hooks/lib/host'
import { emptyNotes, renderNotes } from '../hooks/lib/notes'
import type { RepoRow } from '../hooks/lib/notes'
import type { SleepDeps } from '../hooks/lib/sleep'
import { Sleeper } from '../hooks/lib/sleep'
import { isAsleep, readSpecs, readTail, renderSummary, sleepDays, summaryBody, withStatus } from '../hooks/lib/summary'

const ID = '00000000-0000-4000-8000-000000000001'
const NOW = Date.parse('2027-01-02T12:00:00Z')
const line = (type: string, text: string, timestamp: string, more: object = {}) => JSON.stringify({ isSidechain: false, type, message: { role: type, content: text }, timestamp, ...more })
const SUMMARY = 'This session is being continued from a previous conversation that ran out of context. The summary below covers it.\n\n<system-reminder>\nx\n</system-reminder>\nSummary:\n1. Paint it.\n\nIf you need specific details from before compaction (like code), read the full transcript at: /x.jsonl\nContinue the conversation from where it left off.'
const old = [line('user', 'hello', '2026-12-01T10:00:00.000Z'), line('assistant', 'hi', '2026-12-01T10:00:05.000Z')]
const summed = line('user', SUMMARY, '2026-12-01T11:00:00.000Z', { isCompactSummary: true })
const redact = async (t: string) => t

test('a summary is current until somebody says something after it', () => {
  const aside = [line('user', '<command-name>/compact</command-name>', '2026-12-01T12:00:00.000Z'), line('user', 'note', '2026-12-01T12:00:00.000Z', { isMeta: true }), line('assistant', 'sub', '2026-12-01T12:00:00.000Z', { isSidechain: true }), '{"cut'  ]
  expect(readTail([...old, summed, ...aside].join('\n'))).toMatchObject({ lastAt: '2026-12-01T10:00:05.000Z', summary: { at: '2026-12-01T11:00:00.000Z' } })
  expect(readTail([...old, summed, line('user', 'go on', '2026-12-01T13:00:00.000Z')].join('\n'))).toEqual({ lastAt: '2026-12-01T13:00:00.000Z', summary: null })
  // The last messages can be kept behind the summary, with the time they had.
  expect(readTail([summed, ...old].join('\n')).summary).not.toBeNull()
  expect(readTail('').summary).toBeNull()
})

test('the saved summary has its first line, none of the words around it, no key, and a limit', async () => {
  const key = `${'gh'}${'p_'}FaKe1234567890abcdefGHIJKLmnop`
  const s = await renderSummary(redact, { text: SUMMARY.replace('Paint it.', `Paint it with ${key}.`), at: '2026-12-01T11:00:00.000Z' }, ID)
  expect(s).toBe(`<!-- compacted 2026-12-01T11:00:00.000Z from ${ID} -->\n1. Paint it with [removed]\n`)
  expect(summaryBody(s)).toBe('1. Paint it with [removed]')
  const long = await renderSummary(redact, { text: 'a line with an é in it\n'.repeat(5_000), at: '2026-12-01T11:00:00.000Z' }, ID)
  expect(new TextEncoder().encode(long).length).toBeLessThan(48 * 1024 + 1)
  expect(long).toContain('too long to keep')
  await expect(renderSummary(redact, { text: 'This session is being continued from x\n', at: '2026-12-01T11:00:00.000Z' }, ID)).rejects.toThrow('empty')
  await expect(renderSummary(async () => { throw new Error('no filter') }, { text: 'x', at: '2026-12-01T11:00:00.000Z' }, ID)).rejects.toThrow('no filter')
})

test('sleep_days', () => {
  expect(sleepDays(null)).toBe(14)
  expect(sleepDays('name: w\nui:\n  labels: {a: b}\n\n  sleep_days: 30 # a month\nx: 1\n')).toBe(30)
  expect(sleepDays('ui: {home: graph, sleep_days: 0}\n')).toBe(0)
  expect(sleepDays('ui:\n  home: graph\nother:\n  sleep_days: 3\n')).toBe(14)
  expect(sleepDays('ui:\n  sleep_days: soon\n')).toBe(14)
  expect(sleepDays('ui:\n  sleep_days: -1\n')).toBe(14)
})

test('status and time in the experiment file', () => {
  const spec = 'id: a\nstatus: active\nversions: []\n'
  const asleep = withStatus(spec, 'archived', '2027-01-02T12:00:00Z')
  expect(asleep).toBe('id: a\nstatus: archived\nslept_at: "2027-01-02T12:00:00Z"\nversions: []\n')
  expect(withStatus(asleep, 'active', null)).toBe(spec)
  const specs = readSpecs(['ab12:experiments/a.yaml:status: archived', 'ab12:experiments/a.yaml:slept_at: "2027-01-02T12:00:00Z"', 'ab12:experiments/b.yaml:status: archived # by hand', 'ab12:experiments/c.yaml:slept_at: 2027-01-02T12:00:00Z'].join('\n'))
  expect(specs.get('a')).toEqual({ status: 'archived', sleptAt: '2027-01-02T12:00:00Z' })
  expect([isAsleep(specs.get('a')), isAsleep(specs.get('b')), isAsleep(specs.get('c')), isAsleep(specs.get('d'))]).toEqual([true, false, false, false])
})

// ---- who goes to sleep

const repo = (o: Partial<RepoRow> = {}): RepoRow => ({ remote: 'https://github.com/acme/tool.git', branch: 'fix/x', head: 'a'.repeat(40), prs: [], preview_url: null, ...o })

/** One app with one session `a`, one conversation file, and a Claude Code that can compact. */
function world(o: { text?: string; repos?: RepoRow[]; gh?: string | null; used?: string; compact?: 'ok' | 'fails'; redact?: () => Promise<string> } = {}) {
  const store = new Map<string, { value: unknown; version: number }>()
  const w = {
    now: NOW, text: o.text ?? old.join('\n'), compacts: [] as string[][], published: [] as string[], logs: [] as string[], store, running: [] as string[], terminals: [] as string[], spec: 'status: active\n',
    isPushLost: false, whileCompacting: () => {}, days: 14, isFree: true,
  }
  const notes = renderNotes({ ...emptyNotes('a', 'mcp'), repos: o.repos ?? [], updated_at: o.used ?? '2026-12-01T10:00:00Z', claude_sessions: [{ id: ID, machine: 'box', project_dir: '/p', last_used: o.used ?? '2026-12-01T10:00:00Z' }] })
  let version = 0
  const host = {
    clock: { now: async () => w.now },
    claude: async () => '/bin/claude',
    log: (t: string) => { w.logs.push(t) },
    session: { redact: o.redact ?? redact },
    store: {
      get: async (k: string) => store.get(k)?.value,
      held: async (k: string) => store.get(k) ?? { value: undefined, version: 0 },
      set: async (k: string, value: unknown) => { store.set(k, { value, version: ++version }) },
      delete: async (k: string) => { store.delete(k) },
      claim: async (k: string, value: unknown, v: number) => (store.get(k)?.version ?? 0) === v && (store.set(k, { value, version: ++version }), true),
    },
    fs: { exists: async () => true, stat: async () => ({ size: w.text.length }), readBytes: async () => btoa(w.text) },
    process: { run: async (argv: readonly string[]) => {
      if (argv[0] === 'gh') return { exitCode: o.gh === null ? 1 : 0, stdout: o.gh ?? '[]', stderr: '' }
      w.compacts.push([...argv])
      if (o.compact === 'fails') return { exitCode: 1, stdout: '', stderr: '' }
      w.text += `\n${line('user', SUMMARY, new Date(w.now).toISOString(), { isCompactSummary: true })}`
      w.whileCompacting()
      return { exitCode: 0, stdout: '{}', stderr: '' }
    } },
  } as unknown as Host
  let heads = new Map([['main', 'm'], ['cc/a', 'n']])
  let files: Record<string, string> = {}
  const ws = {
    fetch: async () => heads, forget: async () => {},
    specs: async () => readSpecs(w.spec.split('\n').map(l => `ab:experiments/a.yaml:${l}`).join('\n')),
    read: async (_: string, path: string) => (path === '.xpcloud.yaml' ? `ui:\n  sleep_days: ${w.days}\n` : path === 'experiments/a.yaml' ? w.spec : path === 'notes/a.md' ? notes : null),
    commit: async (_: string[], f: Record<string, string>) => { files = f; return 'new' },
    publish: async (branch: string, build: (h: Map<string, string>) => Promise<string | null>) => {
      const commit = await build(heads)
      if (commit === null) return false
      if (w.isPushLost) throw new Error('offline')
      heads = new Map(heads).set(branch, commit)
      w.published.push(`${branch}: ${Object.keys(files).join(' ')}`)
      if (branch === 'main') w.spec = files['experiments/a.yaml'] ?? w.spec
      return true
    },
  } as unknown as Workspace
  const deps: SleepDeps = {
    host, machine: () => 'box', app: async () => ({ app: 'workspace' }), space: async () => ws, file: async () => '/c.jsonl', isFree: async () => w.isFree, away: async () => false, work: async () => ({}),
    running: async () => w.running.map(sessionId => ({ sessionId, kind: 'interactive', id: '', name: '', pid: 1 })),
    terminals: async () => w.terminals.map(ref => ({ terminal_id: '', name: '', machine: '', project_dir: '', claude_session_id: '', ref, state: 'idle' })),
  }
  const round = async (s = new Sleeper(deps)) => { await s.look(); w.now += 61_000; await s.look(); return s }
  return { w, deps, round }
}

test('an unused session is compacted in place, without tools or plugins, and archived in one commit', async () => {
  const { w, round } = world()
  await round()
  const [argv = []] = w.compacts
  expect(argv.slice(0, 2)).toEqual(['/bin/claude', '-p'])
  expect(argv).toContain('--safe-mode')
  expect(argv[argv.indexOf('--tools') + 1]).toBe('')
  expect(argv[argv.indexOf('--resume') + 1]).toBe(ID)
  expect(argv).not.toContain('--fork-session')
  expect(w.published).toEqual(['cc/a: notes/a.summary.md', 'main: experiments/a.yaml notes/a.md notes/a.summary.md'])
  expect(w.spec).toMatch(/^status: archived\nslept_at: "2027-01-02T12:01:01Z"\n$/)
})

test('once an hour, by one terminal', async () => {
  const { w, deps } = world({ compact: 'fails' })
  const [a, b] = [new Sleeper(deps), new Sleeper(deps)]
  await Promise.all([a.look(), b.look()])
  w.now += 61_000
  await Promise.all([a.look(), b.look()])
  expect(w.compacts).toHaveLength(1)
  const at = w.store.get('sleep:look')?.value
  w.now += 30 * 60_000
  await Promise.all([a.look(), b.look()])
  expect(w.store.get('sleep:look')?.value).toBe(at)
})

test('a failure is not paid for twice, and the list can say so', async () => {
  const { w, deps, round } = world({ compact: 'fails' })
  await round()
  w.now += 2 * 3_600_000
  const s = await round()
  expect(w.compacts).toHaveLength(1)
  expect(w.spec).toBe('status: active\n')
  const n = { ...emptyNotes('a', ''), updated_at: '2026-12-01T10:00:00Z' }
  expect(await s.needsSummary('workspace', n)).toBe(true)
  expect(await new Sleeper(deps).needsSummary('workspace', { ...n, updated_at: '2027-02-01T10:00:00Z' })).toBe(false)
  // New work in it makes another try worth it.
  w.text += `\n${line('user', 'more', '2026-12-10T10:00:00.000Z')}`
  w.now += 2 * 3_600_000
  await round()
  expect(w.compacts).toHaveLength(2)
})

test('its terminal went away in the middle: tried again, but not for ever', async () => {
  const { w, deps, round } = world({ compact: 'fails' })
  // The terminal is gone before it can write how it ended.
  const run = deps.host.process.run
  Object.assign(deps.host.process, { run: async (argv: readonly string[], init: never) => (argv[0] === 'gh' ? run(argv, init) : (w.compacts.push([...argv]), new Promise(() => {}))) })
  const n = { ...emptyNotes('a', ''), updated_at: '2026-12-01T10:00:00Z' }
  for (const times of [1, 2, 3, 3]) {
    void round(new Sleeper(deps))
    for (let i = 0; i < 200; i++) await Promise.resolve()
    expect(w.compacts).toHaveLength(times)
    w.now += 25 * 3_600_000
    expect(await new Sleeper(deps).needsSummary('workspace', n)).toBe(times === 3)
  }
})

test('the push was lost: the next hour uses the summary that is there', async () => {
  const { w, round } = world()
  w.isPushLost = true
  await round()
  w.isPushLost = false
  w.now += 2 * 3_600_000
  await round()
  expect(w.compacts).toHaveLength(1)
  expect(w.spec).toContain('archived')
})

test('the secret filter cannot run: nothing is written', async () => {
  const { w, round } = world({ redact: async () => { throw new Error('no filter') } })
  await round()
  expect(w.published).toEqual([])
  expect(w.spec).toBe('status: active\n')
})

test('at most three a day', async () => {
  const { w, round } = world()
  w.store.set('sleep:today', { value: { day: '2027-01-02', n: 3 }, version: 1 })
  await round()
  expect(w.compacts).toHaveLength(0)
  w.now += 24 * 3_600_000
  await round()
  expect(w.compacts).toHaveLength(1)
})

test('what is left alone', async () => {
  const cases: [string, Parameters<typeof world>[0], (x: ReturnType<typeof world>) => void][] = [
    ['open on this machine', {}, x => { x.w.running = [ID] }],
    ['open here in a conversation the notes do not know', {}, x => { x.w.running = ['other']; x.w.store.set('bind:other', { value: { app: 'workspace', experiment: 'a' }, version: 1 }) }],
    ['open in a terminal elsewhere', {}, x => { x.w.terminals = ['experiment:workspace/a'] }],
    ['in the cloud', {}, x => { x.deps.away = async () => true }],
    ['Lumid cannot tell which terminals are open', {}, x => { x.deps.terminals = async () => { throw new Error('down') } }],
    ['Claude Code cannot tell what is open', {}, x => { x.deps.running = async () => { throw new Error('no') } }],
    ['an open pull request of its branch', { repos: [repo()], gh: '[{"number":3,"headRefName":"fix/x"}]' }, () => {}],
    ['an open pull request it opened', { repos: [repo({ prs: [3] })], gh: '[{"number":3,"headRefName":"other"}]' }, () => {}],
    ['gh cannot tell', { repos: [repo()], gh: null }, () => {}],
    ['a delivery under way', {}, x => { x.deps.work = async () => ({ a: { prs: [{ repo: 'acme/tool', number: 1, state: 'merged', checks: 'passing', url: '', delivery: { state: 'waiting' } } as never], preview_url: null, as_of: '' } }) }],
    ['last used on another machine', {}, x => { x.deps.machine = () => 'laptop' }],
    ['its conversation is not here', {}, x => { x.deps.file = async () => '' }],
    ['used lately', { used: '2026-12-30T10:00:00Z' }, () => {}],
    ['used lately outside Lumid', { text: [...old, line('user', 'x', '2027-01-01T10:00:00.000Z')].join('\n') }, () => {}],
    ['its file cannot be read', { text: 'something new' }, () => {}],
    ['switched off', {}, x => { x.w.days = 0 }],
    ['archived or concluded already', {}, x => { x.w.spec = 'status: concluded\n' }],
    ['this terminal is busy', {}, x => { x.w.isFree = false }],
  ]
  for (const [name, o, change] of cases) {
    const x = world(o)
    change(x)
    await x.round()
    expect([name, x.w.compacts.length, x.w.published.length]).toEqual([name, 0, 0])
  }
})

test('opened while it was compacted: it stays active', async () => {
  const { w, round } = world()
  w.whileCompacting = () => { w.running = [ID] }
  const s = await round()
  expect(w.compacts).toHaveLength(1)
  expect(w.published).toEqual([])
  expect(await s.isBusy('workspace', 'a')).toBe(false)
})

// ---- a worktree that is gone

test('a worktree whose folder was deleted is made again in its place, from the clone next to it', async () => {
  const HEAD = 'a'.repeat(40)
  const ran: string[] = []
  const host = {
    process: { run: async (argv: readonly string[]) => {
      const a = argv.slice(1).join(' ')
      ran.push(a)
      const out = a === '-C /w/tool rev-parse --show-toplevel HEAD' ? `/w/tool\n${HEAD}` : a.includes('symbolic-ref') ? 'main' : a.includes('get-url') ? 'git@github.com:acme/tool.git' : a.includes('git-common-dir') ? '/w/tool/.git'
        : a.includes('worktree list') ? `worktree /w/tool\nbranch refs/heads/main\n\nworktree /w/_work/s/tool\nbranch refs/heads/fix/x\nprunable gone` : a.startsWith('ls-remote') ? HEAD : a.endsWith('rev-parse HEAD') ? HEAD : a.startsWith('-C /w/tool') ? '' : null
      return { exitCode: out === null ? 1 : 0, stdout: out ?? '', stderr: '' }
    } },
    fs: { exists: async (p: string) => p === '/w/tool' },
  } as unknown as Host
  const cloner = new Cloner(host)
  const code = await cloner.look(repo(), 's', '/elsewhere', '/w/_work/s/tool', ['/w/tool'], true)
  expect(code).toMatchObject({ base: '/w/tool', dir: '/w/_work/s/tool', isThere: false, isStale: true })
  await cloner.get(code)
  expect(ran).toContain('-C /w/tool worktree add --quiet --force /w/_work/s/tool fix/x')
  // No clone here: it says so, without asking the network.
  ran.length = 0
  expect((await cloner.look(repo(), 's', '/elsewhere', '/x', [], true)).base).toBe('')
  expect(ran.some(a => a.startsWith('ls-remote'))).toBe(false)
})
