import { describe, expect, test } from 'claude-code/testing'

import { Check, tidyTail } from '../hooks/lib/check'
import type { Host } from '../hooks/lib/host'
import type { Tree } from '../hooks/lib/pack'
import { Packer, sentWords, without } from '../hooks/lib/pack'
import { Preview } from '../hooks/lib/preview'
import type { Step } from '../hooks/lib/recipe'
import { parseRecipe, propose, RecipeError } from '../hooks/lib/recipe'
import { Sandboxes, uploadSeconds } from '../hooks/lib/sandbox'

const TOKEN = 'not-a-real-token'
const HEAD = 'a'.repeat(40)
const tree: Tree = { dir: '/r', common: '/r/.git', head: HEAD, branch: 'fix/x', files: ['a', 'b'], changed: 0, untracked: 0, risky: [], skip: [], skipped: 0 }
const step = (name: string, more: Partial<Step> = {}): Step => ({ name, run: `run ${name}`, isDocker: false, template: 'common', size: 'c2m4', minutes: 1, ...more })

type Call = { tool: string; args: Record<string, unknown> }
type Reply = Record<string, unknown> | string | number // an answer, a refusal in words, or a bare HTTP status

/** Lumid's sandbox tools, as the real ones answered on 2026-12-29. `on` changes one of them. */
function service(on: (c: Call, n: number) => Reply | undefined = () => undefined, state = 'ready') {
  const calls: Call[] = []
  const live = new Map<string, Record<string, unknown>>()
  const keys = new Map<string, string>()
  const sent: string[] = []
  let now = 0
  const busy = { now: 0, most: 0 }
  const usual = ({ tool, args }: Call): Reply => {
    const id = String(args.sandbox_id)
    if (tool === 'sandbox_create') {
      const key = String(args.idempotency_key)
      if (!keys.has(key)) { keys.set(key, `sandbox${keys.size}`); live.set(`sandbox${keys.size - 1}`, args.metadata as Record<string, unknown>) }
      return { id: keys.get(key), state: 'running' }
    }
    if (tool === 'sandbox_list') return { sandboxes: [...live].map(([one, metadata]) => ({ id: one, metadata })) }
    if (!live.has(id)) return 'not_found: no such sandbox'
    if (tool === 'sandbox_kill') { live.delete(id); return { state: 'killed' } }
    if (tool === 'sandbox_exec' && args.background === true) return { process_id: 'bg-1', state: 'running' }
    if (tool === 'sandbox_exec') return { exit_code: 0, stdout: String(args.command).startsWith('cat /root') ? (calls.some(c => c.args.env !== undefined) ? state : 'waiting') : '' }
    if (tool === 'sandbox_process_list') return { processes: [{ process_id: 'bg-1', state: 'exited', exit_code: 0, log_tail: 'fine' }] }
    if (tool === 'sandbox_url') return { url: `https://${args.port}-${id}.sbx.example` }
    return {}
  }
  const host = {
    pluginRoot: '/plugin',
    http: {
      fetch: async (url: string, init: { body?: string; headers?: Record<string, string> }) => {
        sent.push(`${url} ${init.body ?? ''}`)
        if (!url.startsWith('https://lum.id/')) {
          expect(JSON.stringify(init)).not.toContain(TOKEN)
          return url.startsWith('https://47000-') ? { status: 403, ok: false, text: 'This preview is private' } : { status: 502, ok: false, text: '' }
        }
        expect(init.headers?.authorization).toBe(`Bearer ${TOKEN}`)
        const { params } = JSON.parse(init.body ?? '') as { params: { name: string; arguments: Record<string, unknown> } }
        const call = { tool: params.name, args: params.arguments }
        if (['sandbox_write_file', 'sandbox_exec', 'sandbox_process_list'].includes(call.tool)) {
          busy.most = Math.max(busy.most, ++busy.now)
          await new Promise(r => { setTimeout(r, 0) })
          busy.now--
        }
        calls.push(call)
        const usually = usual(call)
        const reply = on(call, calls.filter(c => c.tool === call.tool).length) ?? usually
        if (typeof reply === 'number') return { status: reply, ok: false, text: '' }
        const result = typeof reply === 'string' ? { isError: true, content: [{ type: 'text', text: reply }] } : { isError: false, structuredContent: reply }
        return { status: 200, ok: true, text: JSON.stringify({ jsonrpc: '2.0', id: 1, result }) }
      },
    },
    clock: { now: async () => now, sleep: async (ms: number) => { now += ms } },
    session: { redact: async (t: string) => t },
    fs: { read: async () => 'the guard' },
  } as unknown as Host
  return { calls, live, sent, busy, host, boxes: new Sandboxes(host, 'https://lum.id', TOKEN), count: (tool: string) => calls.filter(c => c.tool === tool).length }
}
const nothing = async () => {}

describe('the recipe', () => {
  test('a command alone, and every setting', () => {
    const r = parseRecipe('{"check":{"unit":"npm test","all":{"run":"docker compose up --exit-code-from t","docker":true,"size":"c4m8","minutes":30}},"preview":{"run":"npm run dev","port":5173}}')
    expect(r.check[0]).toEqual({ name: 'unit', run: 'npm test', isDocker: false, template: 'common', size: 'c2m4', minutes: 15 })
    expect(r.check[1]).toMatchObject({ isDocker: true, template: 'docker', size: 'c4m8', minutes: 30 })
    expect(r.preview).toMatchObject({ port: 5173, minutes: 60 })
  })
  test('what is not understood, too large, or not visible is refused', () => {
    for (const bad of [
      'nope', '[]', '{"chek":{}}', '{"check":["npm test"]}', '{"check":{"a":{"cmd":"x"}}}', '{"check":{"a":""}}', '{"check":{"a":{"run":"x","size":"c128m512"}}}',
      '{"check":{"a":{"run":"x","minutes":600}}}', '{"check":{"a":"npm test\\nrm -rf x"}}', '{"check":{"a":"npm \\u202etest"}}', '{"check":{"a\\u001b[2J":"x"}}',
      '{"check":{"a":"1","b":"1","c":"1","d":"1","e":"1","f":"1","g":"1"}}', '{"preview":{"run":"x"}}', '{"preview":{"run":"x","port":80}}', '{"preview":{"run":"x","port":47000}}',
      '{"preview":{"run":"docker compose up","docker":true,"port":3000}}',
    ]) expect(() => parseRecipe(bad)).toThrow(RecipeError)
  })
  test('folders to leave out are plain paths inside the repository', () => {
    expect(parseRecipe('{"skip":["docs/img","a b.png"]}').skip).toEqual(['docs/img', 'a b.png'])
    for (const bad of ['"docs"', '["../x"]', '["/etc"]', '["docs/"]', '["*.png"]', '[""]', '["./a"]', '[1]', '["a\\u202eb"]']) {
      expect(() => parseRecipe(`{"skip":${bad}}`)).toThrow(RecipeError)
    }
  })
  test('proposes a command only when the repository names one', () => {
    const run = (files: string[], pkg: string | null = null, make: string | null = null) => {
      const p = propose(new Set(files), pkg, make)
      return p === null ? null : parseRecipe(p).check[0]?.run
    }
    expect(run(['package.json', 'package-lock.json'], '{"scripts":{"test":"vitest"}}')).toBe('npm ci && npm test')
    expect(run(['package.json'], '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}')).toBeNull()
    expect(run(['Makefile'], null, 'build:\n\ntest: build\n\tgo test')).toBe('make test')
    expect(run(['pyproject.toml'])).toBe('uv run --with pytest pytest')
    expect(run(['README.md'])).toBeNull()
  })
})

test('it says which state is sent and what is not', () => {
  expect(sentWords(tree)).toBe('2 files of commit aaaaaaaa on fix/x')
  expect(sentWords({ ...tree, changed: 1, untracked: 2 })).toBe('2 files of commit aaaaaaaa on fix/x; NOT sent: your changes to 1 file since that commit; nor 2 files or folders git does not track')
})

test('what is left out is said, and is not named as a risk', () => {
  const t = without({ ...tree, files: ['docs/img/a.png', 'docs/img/.env', 'docs/imgs.ts', 'x.ts'], risky: ['docs/img/.env', 'x.ts'] }, ['docs/img'])
  expect(t).toMatchObject({ files: ['docs/imgs.ts', 'x.ts'], risky: ['x.ts'], skipped: 2 })
  expect(sentWords(t)).toBe('2 files of commit aaaaaaaa on fix/x; left out by .lumid.json: 2 files in docs/img')
})

test('files that look like secrets are named, templates of them are not', async () => {
  const host = { process: { run: async (argv: readonly string[]) => {
    const out: Record<string, string> = {
      'rev-parse': argv.includes('--show-toplevel') ? '/r\n/r/.git\n' : `${HEAD}\n`, 'symbolic-ref': 'main\n', status: ' M a.ts\n?? new/\n',
      'ls-tree': '.env\0.env.example\0a.ts\0certs/site.pem\0', grep: `${HEAD}:a.ts\0`,
    }
    return { exitCode: 0, stdout: out[argv[3] ?? ''] ?? '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
  } } } as unknown as Host
  expect(await new Packer(host, '/h').read('/r')).toMatchObject({ changed: 1, untracked: 1, risky: ['.env', 'a.ts', 'certs/site.pem'] })
})

test('the end of the output is cleaned: control codes, progress bars and secrets', async () => {
  const key = ['gh', 'p_', 'FaKe1234567890abcdefGHIJKLmnop'].join('')
  const out = await tidyTail(async t => t, `old\n\u001b[31mred\u001b[0m\n10%\r100%\nkey ${key}\n\u001b]0;title\u0007\n`, 3)
  expect(out).toBe('red\n100%\nkey [removed]')
})

describe('check', () => {
  test('each check has its own sandbox, only the commit goes in, and all are killed', async () => {
    const s = service((c, n) => (c.tool === 'sandbox_process_list' && n > 1 && c.args.sandbox_id === 'sandbox1' ? { processes: [{ state: 'exited', exit_code: 2, log_tail: 'boom' }] } : undefined))
    const check = new Check(s.host, s.boxes, tree, [step('unit'), step('whole', { isDocker: true, template: 'docker' })])
    await check.run(['cGFjaw=='], nothing)
    expect(check.report()).toContain('1 of 2 did not pass')
    expect(check.report()).toMatch(/PASS {2}unit.*\nFAIL {2}whole .*exit code 2\n {4}boom/)
    expect(s.live.size).toBe(0)
    const starts = s.calls.filter(c => c.tool === 'sandbox_exec' && c.args.background === true)
    expect(starts.map(c => [c.args.command, c.args.user, c.args.env])).toEqual([['run unit', 'user', { CI: 'true' }], ['run whole', 'root', { CI: 'true' }]])
    expect(s.calls.filter(c => c.tool === 'sandbox_create').map(c => [c.args.docker, c.args.timeout_s])).toEqual([[undefined, 246], [true, 246]])
    for (const body of s.sent) expect(body).not.toContain(TOKEN)
  })
  test('a sandbox is killed when a step fails, when time runs out, and when it is stopped', async () => {
    const running = { processes: [{ state: 'running', log_tail: 'still' }] }
    const cases: [string, Parameters<typeof service>[0], (c: Check) => void, string][] = [
      ['upload', c => (c.tool === 'sandbox_write_file' ? 'bad_arguments: no' : undefined), () => {}, 'NOT RUN'],
      ['start', c => (c.tool === 'sandbox_exec' && c.args.background === true ? 500 : undefined), () => {}, 'NOT RUN'],
      ['late', c => (c.tool === 'sandbox_process_list' ? running : undefined), () => {}, 'not finished after 1 minutes'],
      ['stop', c => (c.tool === 'sandbox_process_list' ? running : undefined), c => { c.stop() }, 'STOPPED'],
      ['memory', c => (c.tool === 'sandbox_process_list' ? { processes: [{ state: 'exited', log_tail: '' }] } : undefined), () => {}, 'was killed'],
      ['kill is refused at first', (c, n) => (c.tool === 'sandbox_kill' && n < 3 ? 503 : undefined), () => {}, 'PASS'],
    ]
    for (const [name, on, during, want] of cases) {
      const s = service(on)
      const check = new Check(s.host, s.boxes, tree, [step('unit')])
      const done = check.run(['cGFjaw=='], nothing)
      during(check)
      await done
      expect(`${name}: ${check.report()}`).toContain(want)
      expect([name, s.live.size]).toEqual([name, 0])
    }
  })
  test('large uploads stay below 120 calls a minute, and all pieces arrive', async () => {
    const times: number[] = []
    const s = service(() => { void s.host.clock.now().then(t => times.push(t)); return undefined })
    const check = new Check(s.host, s.boxes, tree, ['a', 'b', 'c'].map(n => step(n)))
    const pieces = Array.from({ length: 44 }, () => 'cGFjaw==')
    await check.run(pieces, nothing)
    expect(check.report()).toContain('all passed')
    expect(s.count('sandbox_write_file')).toBe(44)
    expect(s.busy.most).toBe(3)
    for (const t of times) expect(times.filter(x => x >= t && x < t + 60_000).length).toBeLessThan(120)
    expect(s.calls.find(c => c.tool === 'sandbox_create')?.args.timeout_s).toBe(240 + uploadSeconds(132))
  })
  test('the commit is uploaded once: the other sandboxes fetch it, encrypted, and nothing stays open', async () => {
    const pieces = Array.from({ length: 5 }, () => 'cGFjaw==')
    const s = service()
    const check = new Check(s.host, s.boxes, tree, ['a', 'b', 'c'].map(n => step(n)))
    await check.run(pieces, nothing)
    expect(check.report()).toContain('all passed')
    expect(new Set(s.calls.filter(c => c.tool === 'sandbox_write_file').map(c => c.args.sandbox_id)).size).toBe(1)
    const commands = s.calls.filter(c => c.tool === 'sandbox_exec').map(c => String(c.args.command))
    const [key = ''] = /(?<=LUMID_KEY=)[0-9a-f]{64}/.exec(commands.find(c => c.includes('openssl')) ?? '') ?? []
    expect(key).toHaveLength(64)
    const got = commands.filter(c => c.includes('curl'))
    expect(got).toHaveLength(2)
    for (const c of got) expect(c).toContain(`https://47001-sandbox`)
    expect(commands.find(c => c.includes('http.server'))).not.toContain(key)
    expect(commands.filter(c => c.startsWith('kill '))).toHaveLength(1)
    const order = s.calls.map(c => (c.tool === 'sandbox_exec' && String(c.args.command).includes('curl') ? 'fetch' : c.tool === 'sandbox_kill' ? 'kill' : '')).filter(Boolean)
    expect(order.indexOf('kill')).toBeGreaterThan(order.lastIndexOf('fetch'))
    expect(s.live.size).toBe(0)
  })
  test('when the others cannot fetch it, or it cannot be offered, it is uploaded to them too', async () => {
    for (const [what, writes] of [['curl', 10], ['openssl enc -aes', 10], ['http.server', 10]] as const) {
      const s = service(c => (c.tool === 'sandbox_exec' && String(c.args.command).includes(what) ? (what === 'http.server' ? 'refused: no' : { exit_code: 1, stdout: '' }) : undefined))
      const check = new Check(s.host, s.boxes, tree, [step('a'), step('b')])
      await check.run(Array.from({ length: 5 }, () => 'cGFjaw=='), nothing)
      expect(`${what}: ${check.report()}`).toContain('all passed')
      expect([what, s.count('sandbox_write_file'), s.live.size]).toEqual([what, writes, 0])
    }
  })
  test('one sandbox that is never made does not hold up the one that offers the commit', async () => {
    const s = service(c => (c.tool === 'sandbox_create' && (c.args.metadata as { check: string }).check === 'b' ? 'no_capacity: full' : undefined))
    const check = new Check(s.host, s.boxes, tree, [step('a'), step('b')])
    await check.run(Array.from({ length: 5 }, () => 'cGFjaw=='), nothing)
    expect(check.report()).toMatch(/PASS {2}a[\s\S]*NOT RUN {2}b/)
    expect(s.live.size).toBe(0)
  })
  test('the notes keep how each check ended, and nothing of a stopped one', async () => {
    const s = service((c, n) => (c.tool === 'sandbox_process_list' && n > 1 && c.args.sandbox_id === 'sandbox1' ? { processes: [{ state: 'exited', exit_code: 2, log_tail: 'boom' }] } : undefined))
    const check = new Check(s.host, s.boxes, tree, [step('unit'), step('whole')])
    await check.run(['cGFjaw=='], nothing)
    expect(check.last('T')).toMatchObject({ commit: HEAD, branch: 'fix/x', at: 'T', results: [{ name: 'unit', status: 'passed' }, { name: 'whole', status: 'failed' }] })
    expect(JSON.stringify(check.last('T'))).not.toContain('boom')
    const other = new Check(s.host, s.boxes, tree, [step('unit')])
    other.stop()
    await other.run(['cGFjaw=='], nothing)
    expect(other.last('T')).toBeNull()
  })
  test('stopping ends a long upload at once', async () => {
    const s = service((c, n) => { if (c.tool === 'sandbox_write_file' && n === 10) check.stop(); return undefined })
    const check = new Check(s.host, s.boxes, tree, [step('unit')])
    await check.run(Array.from({ length: 100 }, () => 'cGFjaw=='), nothing)
    expect(check.report()).toContain('STOPPED')
    expect(s.count('sandbox_write_file')).toBeLessThan(15)
    expect(s.live.size).toBe(0)
  })
  test('a start refused as busy is asked again; one without an answer is not', async () => {
    for (const [reply, starts, want] of [['too_many_requests: at most 4 at once', 3, 'PASS'], [500, 1, 'NOT RUN']] as const) {
      let n = 0
      const s = service(c => (c.tool === 'sandbox_exec' && c.args.background === true && n++ < 2 ? reply : undefined))
      const check = new Check(s.host, s.boxes, tree, [step('unit')])
      await check.run(['cGFjaw=='], nothing)
      expect(check.report()).toContain(want)
      expect(n).toBe(starts)
      expect(s.live.size).toBe(0)
    }
  })
  test('a full minute of "busy" is outwaited', async () => {
    const s = service(c => (c.tool === 'sandbox_write_file' ? busy() : undefined))
    const from = await s.host.clock.now()
    let left = 0
    const busy = (): Reply | undefined => (left++ < 5 ? 429 : undefined)
    const check = new Check(s.host, s.boxes, tree, [step('unit')])
    await check.run(['cGFjaw=='], nothing)
    expect(check.report()).toContain('all passed')
    expect((await s.host.clock.now()) - from).toBeGreaterThan(60_000)
  })
  test('the count per minute is outwaited in the words Lumid really uses, wherever it is met', async () => {
    for (const tool of ['sandbox_create', 'sandbox_write_file', 'sandbox_exec', 'sandbox_process_list', 'sandbox_kill']) {
      let left = 0
      const s = service(c => (c.tool === tool && left++ < 2 ? 'runmesh: at most 120 requests a minute per key' : undefined))
      const check = new Check(s.host, s.boxes, tree, [step('unit')])
      await check.run(['cGFjaw=='], nothing)
      expect(check.report()).toContain('all passed')
      expect(s.live.size).toBe(0)
    }
  })
  test('a sandbox whose creation was never answered is found by its label and killed', async () => {
    const s = service(c => (c.tool === 'sandbox_create' ? 504 : undefined))
    const check = new Check(s.host, s.boxes, tree, [step('unit')])
    await check.run([], nothing)
    expect(s.count('sandbox_create')).toBe(3)
    expect(new Set(s.calls.filter(c => c.tool === 'sandbox_create').map(c => c.args.idempotency_key)).size).toBe(1)
    expect(s.live.size).toBe(0)
  })
  test('no credit and no room are said in plain words, and nothing is tried again', async () => {
    const s = service(c => (c.tool === 'sandbox_create' ? 'insufficient_funds: balance 0' : undefined))
    const check = new Check(s.host, s.boxes, tree, [step('unit')])
    await check.run([], nothing)
    expect(check.report()).toContain('your Lumid credit is used up')
    expect(s.count('sandbox_create')).toBe(1)
  })
  test('when Lumid cannot be reached to stop it, the report says so', async () => {
    const s = service(c => (c.tool === 'sandbox_kill' ? 503 : undefined))
    const check = new Check(s.host, s.boxes, tree, [step('unit')])
    await check.run([], nothing)
    expect(check.report()).toContain('Lumid stops it by itself within 4 minutes')
  })
})

describe('preview', () => {
  const app = { ...step('preview'), port: 3000 }
  const running = (c: Call): Reply | undefined => (c.tool === 'sandbox_process_list' ? { processes: [{ state: 'running', log_tail: 'app output' }] } : undefined)
  const never = () => false

  test('the link holds the key after the #, and the guard starts before the app', async () => {
    const s = service(running)
    const live = await new Preview(s.host, s.boxes).start(tree, app, ['cGFjaw=='], never)
    const [, key = ''] = /^https:\/\/47000-sandbox0\.sbx\.example\/__lumid\/open#([0-9a-f]{64})$/.exec(live.url) ?? []
    expect(key).toHaveLength(64)
    expect(live.url.length).toBeLessThan(500)
    const starts = s.calls.filter(c => c.tool === 'sandbox_exec' && c.args.background === true)
    expect(starts.map(c => c.args.user)).toEqual(['root', 'user'])
    expect(starts[1]?.args.env).toEqual({ HOST: '127.0.0.1', PORT: '3000' })
    // The key goes in one file that only root can read, and in no command.
    expect(s.calls.filter(c => JSON.stringify(c.args).includes(key)).map(c => [c.tool, c.args.user, c.args.mode])).toEqual([['sandbox_write_file', 'root', '0600']])
    expect(s.sent.filter(x => !x.startsWith('https://lum.id/') && x.includes(key))).toHaveLength(0)
    expect(s.live.size).toBe(1)
  })
  test('no link and no sandbox when it is not closed to others, or does not start', async () => {
    const ended = (c: Call, n: number): Reply | undefined => (c.tool === 'sandbox_process_list' && n > 0 ? { processes: [{ state: 'exited', exit_code: 1, log_tail: 'no such script' }] } : undefined)
    for (const [on, state, want] of [
      [running, 'exposed 3000', 'opened port 3000 to the whole internet'],
      [ended, 'starting', 'ended before it listened'],
      [running, 'waiting', 'Nothing listened on port 3000'],
    ] as const) {
      const s = service(on, state)
      let said = ''
      try { await new Preview(s.host, s.boxes).start(tree, app, [], never) } catch (error) { said = String(error) }
      expect(said).toContain(want)
      expect(s.live.size).toBe(0)
    }
    const s = service(running)
    const open = { ...s.host, http: { fetch: async (url: string, init: never) => (url.startsWith('https://3000-') ? { status: 200, ok: true, text: 'the app' } : s.host.http.fetch(url, init)) } } as unknown as Host
    let said = ''
    try { await new Preview(open, new Sandboxes(open, 'https://lum.id', TOKEN)).start(tree, app, [], never) } catch (error) { said = String(error) }
    expect(said).toContain('did not look closed')
    expect(s.live.size).toBe(0)
  })
})
