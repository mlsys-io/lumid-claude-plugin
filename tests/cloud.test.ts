import { expect, test } from 'claude-code/testing'

import type { CloudDeps } from '../hooks/lib/cloud'
import { Cloud, homeRows, lastContext, projectKey, readSession, readSessions, soonGone, stateWords, whereWords } from '../hooks/lib/cloud'
import { codeWords, sessionFolders } from '../hooks/lib/cloud_code'
import type { Host } from '../hooks/lib/host'

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const line = (o: object) => `${JSON.stringify(o)}\n`

test('only what was said comes home: no permission mode, no other lines, no other conversation', () => {
  const text = line({ type: 'user', sessionId: A, uuid: '1', permissionMode: 'bypassPermissions' }) + line({ type: 'permission-mode', permissionMode: 'bypassPermissions', sessionId: A })
    + line({ type: 'assistant', sessionId: B, uuid: '2' }) + line({ type: 'worktree-state', sessionId: A }) + line({ type: 'last-prompt', leafUuid: '1', sessionId: A })
  expect(homeRows(text, A, A, 'default')).toBe(line({ type: 'user', sessionId: A, uuid: '1', permissionMode: 'default' }) + line({ type: 'last-prompt', leafUuid: '1', sessionId: A }))
})

test('under another id, when it went on here too', () => {
  expect(homeRows(line({ type: 'user', sessionId: A, session_id: A }), A, B, 'default')).toBe(line({ type: 'user', sessionId: B, session_id: B }))
})

test('answers of another model: this terminal keeps its own model, and the thread stays whole', () => {
  const thinking = { type: 'thinking', thinking: 'hm', signature: '' }
  const said = (uuid: string, parentUuid: string, model: string, content: object[]) => line({ type: 'assistant', sessionId: A, uuid, parentUuid, message: { model, content } })
  const gone = new Map<string, unknown>()
  const text = { type: 'text', text: 'hi' }
  const out = homeRows(said('2', '1', 'claude-opus-5-6', [thinking]) + said('3', '2', 'deepseek-v4.1-flash', [thinking]) + said('4', '3', 'deepseek-v4.1-flash', [thinking, text]) + said('5', '4', 'deepseek-v4.1-flash', [thinking]), A, A, 'default', gone)
    + homeRows(line({ type: 'user', sessionId: A, uuid: '6', parentUuid: '5' }), A, A, 'default', gone)
  expect(out.trimEnd().split('\n').map(l => JSON.parse(l)).map(r => [r.uuid, r.parentUuid, r.message?.model, r.message?.content])).toEqual([
    ['2', '1', 'claude-opus-5-6', [thinking]], ['4', '2', '<synthetic>', [text]], ['6', '4', undefined, undefined]])
})

test('a damaged line stops it', () => {
  expect(() => homeRows('{"type":"user"', A, A, 'default')).toThrow('damaged')
})

test('an answer from Lumid is read strictly', () => {
  const s = { id: A, claude_session_id: B, sandbox_id: 'abcdefgh12', name: 'x\u001b[31m', machine: 'm', ends_at: '', state: 'waiting', needs: 'Bash' }
  expect(readSession({ session: s })?.name).toBe('x [31m')
  for (const bad of [null, {}, { session: null }, { session: { ...s, sandbox_id: 'a; rm -rf /' } }, { session: { ...s, id: '../x' } }]) expect(readSession(bad)).toBe(null)
})

test('words', () => {
  expect(stateWords({ state: 'waiting', needs: 'Bash' })).toBe('waits for your permission to use Bash')
  expect(stateWords({ state: 'waiting', needs: 'AskUserQuestion' })).toBe('has a question for you')
  expect(stateWords({ state: 'asleep', needs: 'ExitPlanMode' })).toBe('has a plan for you to agree to')
  expect(stateWords({ state: 'idle', needs: '', isOff: true })).toBe('has finished what it was told (its hooks, MCP servers and allowed commands are off there, as .claude or .mcp.json was changed)')
  expect(projectKey('/a/b.c_d')).toBe('-a-b-c-d')
})

test('one that sleeps there, and how long it is kept', () => {
  const s = { state: 'asleep', needs: '', kept_until: '2027-02-01T10:00:00Z' }
  expect(whereWords(s)).toBe('is done and sleeps in the cloud, kept until 2027-02-01')
  expect(whereWords({ ...s, needs: 'Bash', kept_until: '' })).toBe('waits for your permission to use Bash and sleeps in the cloud')
  expect(whereWords({ ...s, state: 'idle' })).toBe('is in the cloud, where it has finished what it was told')
  expect(soonGone(s, Date.parse('2027-01-20T10:00:00Z'))).toBe('')
  expect(soonGone(s, Date.parse('2027-01-29T09:00:00Z'))).toContain('in 3 days')
  expect(soonGone(s, Date.parse('2027-02-01T09:00:00Z'))).toContain('within a day')
  expect(soonGone({ ...s, kept_until: '' }, 0)).toBe('')
})

test('Lumid answers with a list, or as before with one', () => {
  const s = { id: A, claude_session_id: B, sandbox_id: 'abcdefgh12', name: 'x', machine: 'm', ends_at: '', state: 'asleep', needs: '', kept_until: 'soon' }
  expect(readSessions({ session: s, sessions: [s, { ...s, id: 'bad' }] })).toMatchObject({ all: [{ id: A, kept_until: '' }], most: 5 })
  expect(readSessions({ session: s })).toMatchObject({ all: [{ id: A }], most: 1 })
  expect(readSessions({ session: null })).toEqual({ all: [], most: 1 })
  expect(readSessions(null)).toEqual({ all: [], most: 1 })
})

test('how much Claude read for its last answer', () => {
  const answer = (n: number, more: object = {}) => JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: n } }, ...more })
  expect(lastContext([answer(5), answer(100), answer(7, { isSidechain: true }), '{"type":"user"}'].join('\n'))).toBe(103)
  expect(lastContext('cut off "type":"assistant" "usage"\n')).toBe(0)
})

/** A machine with these worktrees: on a branch, or on none and clean. */
function machine(trees: Record<string, 'branch' | 'clean'>, store: Record<string, unknown> = {}, more: Partial<Host> = {}) {
  const run = async (argv: readonly string[]) => {
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: '', isStdoutTruncated: false })
    if (argv[0] === 'find') {
      const places = argv.slice(1, argv.indexOf('-mindepth'))
      return ok(Object.keys(trees).filter(t => places.some(p => t.replace(/\/[^/]+$/, '') === p)).map(t => `${t}/.git\n`).join(''))
    }
    const dir = argv[2] ?? ''
    if (argv.includes('rev-parse') && argv.includes('--show-toplevel')) return ok(`${dir}\n${argv.includes('HEAD') ? 'a'.repeat(40) : `${dir}/.git`}\n`)
    if (argv.includes('symbolic-ref')) return trees[dir] === 'branch' ? ok('fix/x\n') : { ...ok(''), exitCode: 1 }
    if (argv.includes('status')) return ok('')
    if (argv.includes('rev-list')) return ok('0\n')
    return ok(`${'a'.repeat(40)}\n`)
  }
  return { process: { run }, fs: { exists: async (p: string) => p.replace(/\/\.git$/, '') in trees }, store: { get: async (k: string) => store[k] }, ...more } as unknown as Host
}

test('the folders of a session: what was written down for it, and what stands under its name; nobody else\'s', async () => {
  const host = machine({ '/w/_work/fix/tool': 'branch', '/w/_work/fix/dep': 'clean', '/w/_work/other/tool': 'branch', '/w/_work/work-1234/lib': 'clean', '/w/tool': 'branch' },
    { [`work:${A}`]: { start: '/w', name: 'work-1234', repos: ['lib', 'gone', '../../etc'] } })
  expect(await sessionFolders(host, A, 'fix', '/w')).toEqual({ dirs: ['/w/_work/work-1234/lib', '/w/_work/fix/tool'], spare: ['/w/_work/fix/dep'], missing: ['/w/_work/work-1234/gone'] })
  expect((await sessionFolders(host, B, 'other', '/w/_work/other/tool')).dirs).toEqual(['/w/_work/other/tool'])
  expect(await sessionFolders(host, B, 'none', '/w')).toEqual({ dirs: [], spare: [], missing: [] })
})

test('the question names each repository, and what looks like a secret in it', () => {
  const none = { dirs: [], spare: [], missing: [] }
  const r = (top: string, risky: string[] = []) => ({ top, common: '', branch: 'fix/x', head: 'abcdef1234', sent: '', tree: '', loose: risky.length, risky })
  const words = (parts: ReturnType<typeof codeWords>) => parts.map(p => (typeof p === 'string' ? p : p.full))
  const two = words(codeWords([r('/w/a'), r('/w/b', ['.env'])], '/w', { ...none, spare: ['/w/_work/x/dep'], missing: ['/w/c'] }, { files: new Map([['CLAUDE.md', ''], ['.claude/skills/a/SKILL.md', '']]), kept: 1 })).join('\n')
  expect(two).toContain('in 2 repositories')
  expect(two.indexOf('CAREFUL: this file looks')).toBeGreaterThan(two.indexOf('/w/b'))
  for (const part of ['/w/a: branch fix/x, commit abcdef12', 'CLAUDE.md and 1 file of its skills', '1 file of its CLAUDE.md and skills stays', 'so not sent: dep', 'not on this computer any more, so not sent: /w/c']) expect(two).toContain(part)
  expect(words(codeWords([r('/w/a')], '/w/a', none, { files: new Map(), kept: 0 }))).toEqual(['  Your code: branch fix/x, commit abcdef12 with its last 50. Files that git ignores stay here.'])
  expect(codeWords([], '/w', none, { files: new Map(), kept: 0 })[0]).toContain('No code')
})

test('a note from a sandbox names no folder of this computer that the session did not send', async () => {
  const sha = 'a'.repeat(40)
  const binding = { ref: 'experiment:workspace/fix', app: 'workspace', experiment: 'fix', workflow: '', cloneUrl: '' }
  const home = (top: string, root = '/w') => ({ root, sha: 'x', size: 1, binding, repos: [{ top, branch: 'fix/x', head: sha, sent: sha }], memory: {}, mode: 'bypassPermissions', file: '/etc/passwd', memoryDir: '/etc' })
  const look = async (note: object, isSent = true) => {
    const store: Record<string, unknown> = { [`bind:${A}`]: binding }
    const host = machine({ '/w/_work/fix/tool': 'branch', '/w/tool': 'branch', [`/p/-w/${A}.jsonl`]: 'branch' }, store, { session: { transcriptPath: async () => '/p/-x/y.jsonl' } } as never)
    const plainRun = host.process.run
    Object.assign(host.store, { set: async (k: string, v: unknown) => { store[k] = v } })
    host.process.run = async (argv, init) => {
      const isRef = argv.some(a => a.startsWith('refs/lumid/cloud/'))
      if (isRef && !isSent) return { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false } as never
      if (argv[2] === '/w' && argv.includes('--show-toplevel')) return { exitCode: 128, stdout: '', stderr: '', isStdoutTruncated: false } as never
      return plainRun(argv, init)
    }
    const session = { id: B, claude_session_id: A, sandbox_id: 'abcdefgh12', name: 'fix', machine: 'm', ends_at: '', state: 'busy', needs: '' }
    const cloud = new Cloud({ host, home: '/h', machine: () => 'm', api: () => ({ call: async () => ({ session }) }), boxes: { state: async () => 'running', read: async () => btoa(JSON.stringify(note)) } } as unknown as CloudDeps)
    return (cloud as unknown as { find(id: string): Promise<Record<string, unknown> | null> }).find(A)
  }
  expect(await look(home('/w/_work/fix/tool'))).toMatchObject({ file: `/p/-w/${A}.jsonl`, memoryDir: '/p/-w/memory', mode: 'manual', repos: [{ top: '/w/_work/fix/tool' }] })
  expect(await look(home('/w/tool'))).toBe(null)
  expect(await look(home('/w/_work/fix/tool', '/elsewhere'))).toBe(null)
  expect(await look(home('/w/_work/fix/tool'), false)).toBe(null)
})
