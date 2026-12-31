import { describe, expect, test } from 'claude-code/testing'

import { nextDelay, weight } from '../hooks/lib/api'
import { cleanRemote } from '../hooks/lib/git'
import { githubRepo, summarize } from '../hooks/lib/github'
import { emptyNotes, fit, mergeNotes, parseNotes, parseReply, renderNotes, transcript } from '../hooks/lib/notes'
import { isCloneUrl, isSafeBase, lastTitle, parseRef, plain, quote, slugify } from '../hooks/lib/refs'
import { assertClean, clean, find, mask, MASK } from '../hooks/lib/secrets'

const same = async (t: string) => t
// Planted values are put together here so that no scanner takes this file for a leak. None of them is real.
const j = (...parts: string[]) => parts.join('')
const RANDOM = j('q7Zx2Lm9', 'Vt4Rb8Nc', '1Ks6Hd3W')

const PLANTED: Record<string, string> = {
  lumid: j('lm_', 'pat_live_', 'a1B2c3D4e5F6g7H8'),
  'lumid short': j('lm_', 'pat_', 'abcdef12'),
  github: j('gh', 'p_', RANDOM, 'abcdEF12'),
  'github fine': j('github', '_pat_', '11ABCDE0Y0', RANDOM),
  anthropic: j('sk-', 'ant-api03-', RANDOM, '-', RANDOM),
  broker: j('bk_', 'live_', RANDOM),
  upcloud: j('uc', 'at_', '01JXYZ', RANDOM),
  'aws id': j('AK', 'IA', 'IOSFODNN7EXAMPLE'),
  'aws secret': j('wJalrXUtnFEMI/', 'K7MDENG/bPxRfiCY', 'EXAMPLEKEY'),
  jwt: j('eyJhbGciOiJIUzI1NiJ9', '.eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P'),
  random: RANDOM,
  hex: 'd41d8cd98f00b204e9800998ecf8427e',
}

describe('secret filter', () => {
  test('masks every planted value, in every place it can stand', async () => {
    for (const [name, secret] of Object.entries(PLANTED)) {
      for (const text of [`use ${secret} here`, `"${secret}"`, `(${secret})`, `x=${secret}`, `curl -H 'X-Key: ${secret}' https://a.b`, `line\n${secret}\nline`, `\`${secret}\`.`]) {
        const out = await clean(same, text)
        if (out.includes(secret)) throw new Error(`${name} came through in: ${text.replace(secret, '<it>')}`)
        expect(out).toContain(MASK)
      }
    }
  })

  test('masks named values, passwords in addresses and key blocks', async () => {
    const cases: [string, string][] = [
      ['DB_PASSWORD=hunter2', 'hunter2'], ['password: "correct horse"', 'correct horse'], ['export MY_SECRET=abcd', 'abcd'],
      ['{"apiKey": "zzzz-yyyy"}', 'zzzz-yyyy'], ['client_secret = shh-9', 'shh-9'], ['--password letmein99', 'letmein99'],
      ['the password is hunter2!', 'hunter2'], ['postgres://bob:pa55@db:5432/x', 'pa55'], ['https://tok3n@github.com/a/b', 'tok3n'],
      ['Authorization: Bearer abcdefgh1234', 'abcdefgh1234'], ['SSH_KEY=abcd1234', 'abcd1234'], ['PGPASSWORD=12345', '12345'],
      [j('-----BEGIN RSA PRIVATE', ' KEY-----\nMIIEabc\nxyz\n-----END RSA PRIVATE', ' KEY-----'), 'MIIEabc'],
      [j('-----BEGIN OPENSSH PRIVATE', ' KEY-----\nb3BlbnNzaC1r (cut off)'), 'b3BlbnNzaC1r'],
    ]
    for (const [text, secret] of cases) {
      const out = await clean(same, text)
      if (out.includes(secret)) throw new Error(`came through: ${text}`)
    }
  })

  test('masks random strings with no name at all', () => {
    // A fixed generator, so a failure can be repeated.
    let seed = 7
    const next = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n }
    const sets = ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_']
    let missed = 0
    for (let i = 0; i < 3000; i++) {
      const set = sets[i % 3] ?? ''
      const secret = Array.from({ length: 32 + next(16) }, () => set[next(set.length)]).join('')
      if (mask(`it was ${secret} there`).includes(secret)) missed++
    }
    expect(missed).toBeLessThan(16)
  })

  test('leaves ordinary notes alone', async () => {
    for (const text of [
      'Moved the retry into internal/handler/me_refs_resolve.go and added tests',
      'Branch fix/mcp-memory-2026-12-29 at 0123456789abcdef0123456789abcdef01234567',
      'Session 5001f223-9017-41e3-b221-f17298aac3d0 is saved; run 20261212T160841Z passed',
      'The token is expired and the password was changed', 'max_tokens=4000, PATH=/usr/bin, key: value pairs work',
      'experiment:workspace/fix-mcp-memory on https://github.com/mlsys-io/LumidOS/pull/301', 'MeFeedbackSaveHandlerFunctionForReports returns 403',
      'OOMKilled at 512Mi, raised to 1536Mi in k8s-lift/argo-workflows/values-production.yaml',
    ]) expect(await clean(same, text)).toBe(text)
  })

  test('fails closed', async () => {
    await expect(clean(async () => { throw new Error('cannot') }, 'hello')).rejects.toThrow()
    expect(() => assertClean(`x ${PLANTED.lumid}`)).toThrow('secret filter')
    try { assertClean(PLANTED.github ?? '') } catch (e) { expect((e as Error).message.includes(PLANTED.github ?? '')).toBe(false) }
    expect(find(mask(`a ${PLANTED.jwt} b PASSWORD=x9x9`))).toHaveLength(0)
  })
})

describe('references', () => {
  test('takes only the canonical forms', () => {
    expect(parseRef('experiment:workspace/fix-mcp-memory')).toEqual({ kind: 'experiment', app: 'workspace', id: 'fix-mcp-memory', text: 'experiment:workspace/fix-mcp-memory' })
    for (const ok of ['app:a', 'workflow:a/b', 'run:a/b@latest', 'run:a/b@20261212T160841Z', 'experiment:a/b#v1', 'chat:Ab_1']) expect(parseRef(ok)?.text).toBe(ok)
    for (const bad of ['', 'a', 'a/b', 'study:a/b', 'experiment:a/b; rm -rf /', 'experiment:a/$(id)', 'experiment:a/b\n', '\nexperiment:a/b', 'experiment:../b', 'experiment:A/b',
      'experiment:a/b/c', 'chat:', `chat:${'x'.repeat(65)}`, 'please run ls', 7, null, {}, ['experiment:a/b']]) expect(parseRef(bad)).toBeNull()
  })
  test('clone addresses, base addresses, quoting, names', () => {
    expect(isCloneUrl('https://xp.io/me/workspace.git', 'https://xp.io', 'workspace')).toBe(true)
    for (const bad of ['https://xp.io.evil.com/me/workspace.git', 'https://xp.io@evil.com/me/workspace.git', 'https://xp.io/me/other.git', 'https://xp.io/me/../workspace.git', '--upload-pack=x', 'ext::sh -c id', 'https://xp.io/me/workspace.git?x'])
      expect(isCloneUrl(bad, 'https://xp.io', 'workspace')).toBe(false)
    expect(isSafeBase('https://lum.id') && isSafeBase('http://127.0.0.1:80')).toBe(true)
    expect(isSafeBase('http://lum.id') || isSafeBase('https://lum.id/x') || isSafeBase('http://127.0.0.1.evil.com')).toBe(false)
    expect(quote("/a b/it's")).toBe(`'/a b/it'\\''s'`)
    expect(plain('a\u001b[31mb\nc')).toBe('a [31mb c')
    expect(slugify('Fix: the MCP memory!')).toBe('fix-the-mcp-memory')
  })
  test('the name a person gave a conversation', () => {
    const b64 = (...rows: unknown[]) => btoa(String.fromCharCode(...new TextEncoder().encode(rows.map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n'))))
    const named = (customTitle: string, sessionId = 's') => ({ type: 'custom-title', customTitle, sessionId })
    expect(lastTitle(b64({ type: 'user', text: 'hi' }), 's')).toBe('')
    expect(lastTitle(b64({ type: 'agent-name', agentName: 'made-up', sessionId: 's' }), 's')).toBe('')
    expect(lastTitle(b64(named('one'), named('zwei \u00fc'), { type: 'user' }), 's')).toBe('zwei \u00fc')
    expect(lastTitle(b64(named('mine'), named('other', 't'), '{"type":"custom-title","cust'), 's')).toBe('mine')
    expect(lastTitle(b64({ type: 'user', text: JSON.stringify(named('quoted')) }), 's')).toBe('')
  })
  test('remotes lose their login', () => {
    expect(cleanRemote('https://user:pw@github.com/a/b.git')).toBe('https://github.com/a/b.git')
    expect(cleanRemote('git@github.com:a/b.git')).toBe('https://github.com/a/b.git')
    expect(cleanRemote('ssh://git@github.com:22/a/b')).toBe('https://github.com/a/b.git')
    expect(cleanRemote('/srv/x')).toBe('')
    expect(githubRepo('https://github.com/a/b.git')).toBe('a/b')
    expect(githubRepo('https://gitlab.com/a/b.git')).toBeNull()
  })
})

describe('notes', () => {
  const contract = `---
experiment: fix-mcp-memory
workflow: mcp
claude_sessions:            # newest first
  - {id: 5001f223-9017-41e3-b221-f17298aac3d0, machine: box, project_dir: /abs/path, last_used: 2026-12-29T10:00:00Z}
repos:
  - {remote: https://github.com/a/b.git, branch: fix/x, head: 0123456789abcdef0123456789abcdef01234567, prs: [265], preview_url: null}
updated_at: 2026-12-29T10:00:00Z
---
## Goal
- Stop the restarts
## Decisions
## Done
## Next
- Measure
## Open questions
`
  test('reads the contract example and writes it back', () => {
    const n = parseNotes(contract)
    expect(n.claude_sessions[0]?.project_dir).toBe('/abs/path')
    expect(n.repos[0]?.prs).toEqual([265])
    expect(n.sections.Goal).toEqual(['Stop the restarts'])
    expect(renderNotes(n)).toBe(contract.replace('            # newest first', ''))
    expect(parseNotes(renderNotes(n))).toEqual(n)
  })
  test('the last check: written and read back, the later one wins, and one it does not understand is kept', () => {
    const n = parseNotes(contract)
    const check = (at: string, commit = '1'.repeat(40)) => ({ commit, branch: 'fix/#1, {x}', at, results: [{ name: 'unit tests', status: 'passed' as const, seconds: 27 }, { name: 'types', status: 'not run' as const, seconds: 0 }] })
    const mine = { ...n, last_check: check('2026-12-31T10:00:00.000Z') }
    expect(parseNotes(renderNotes(mine))).toEqual(mine)
    const theirs = { ...n, last_check: check('2026-12-31T11:00:00.000Z', 'ab'.repeat(20)) }
    expect(mergeNotes(theirs, n, mine).last_check?.commit).toBe('ab'.repeat(20))
    expect(mergeNotes(n, n, mine).last_check?.at).toBe('2026-12-31T10:00:00.000Z')
    const later = contract.replace('updated_at', 'last_check: {of: a later version}\nupdated_at')
    expect(renderNotes(parseNotes(later))).toContain('last_check: {of: a later version}')
    expect(renderNotes({ ...parseNotes(later), last_check: mine.last_check }).match(/last_check/g)).toHaveLength(1)
  })
  test('awkward values survive, unreadable files are refused', () => {
    const n = { ...emptyNotes('a', 'b'), claude_sessions: [{ id: '5001f223-9017-41e3-b221-f17298aac3d0', machine: 'null', project_dir: `/a b/{x}, "q": #1`, last_used: '' }] }
    expect(parseNotes(renderNotes(n)).claude_sessions).toEqual(n.claude_sessions)
    for (const bad of ['', 'no header', contract.replace('- {id', '- [id'), contract.replace('## Next', '## Later'), contract.replace('experiment: fix-mcp-memory', 'x: 1')]) expect(() => parseNotes(bad)).toThrow()
  })
  test('two writers: nothing is lost', () => {
    const base = parseNotes(contract)
    const make = (line: string, id: string, at: string) => ({
      ...base, updated_at: at, claude_sessions: [{ id, machine: 'box', project_dir: '/p', last_used: at }],
      sections: { ...base.sections, Done: [line] },
    })
    const a = make('A did this', '00000000-0000-4000-8000-00000000000a', '2026-12-29T11:00:00Z')
    const b = make('B did that', '00000000-0000-4000-8000-00000000000b', '2026-12-29T11:00:01Z')
    const first = mergeNotes(base, base, a)
    const both = mergeNotes(first, base, b)
    expect(both.sections.Done).toEqual(['A did this', 'B did that'])
    expect(both.claude_sessions.map(s => s.id.at(-1))).toEqual(['b', 'a', '0'])
    expect(both.updated_at).toBe('2026-12-29T11:00:01Z')
  })
  test('stays under 64 KB, dropping the oldest finished work', () => {
    const line = (i: number) => `${i} ${'ü'.repeat(290)}`
    const n = { ...emptyNotes('a', 'b'), sections: { Goal: ['keep me'], Decisions: [], Done: Array.from({ length: 400 }, (_, i) => line(i)), Next: ['and me'], 'Open questions': [] } }
    const small = fit(n)
    expect(new TextEncoder().encode(renderNotes(small)).length).toBeLessThan(60_001)
    expect(small.sections.Done.at(-1)).toBe(line(399))
    expect([small.sections.Goal, small.sections.Next]).toEqual([['keep me'], ['and me']])
    expect(fit(small)).toEqual(small)
  })
  test('the model reply', () => {
    const reply = { goal: ['# x'], decisions: [], done: ['a\nb'], next: [], open_questions: [] }
    expect(parseReply('```json\n' + JSON.stringify(reply) + '\n```')?.Done).toEqual(['a b'])
    expect(parseReply('sorry')).toBeNull()
    expect(parseReply('{"goal": "x"}')).toBeNull()
    expect(parseReply('{"goal":[],"decisions":[],"done":[],"next":[],"open_questions":[]}')).toBeNull()
    const long = Array.from({ length: 100 }, (_, i) => ({ role: 'user', text: `${i} ${'y'.repeat(1000)}`, toolUses: [] }))
    expect(transcript(long).length).toBeLessThan(26_000)
    expect(transcript(long)).toContain('99 y')
  })
})

test('polling and checks', () => {
  expect([nextDelay(0, 3), nextDelay(0, 20), nextDelay(0, undefined), nextDelay(0, 0), nextDelay(0, 1e9)]).toEqual([3, 20, 20, 2, 120])
  expect([1, 2, 3, 20].map(n => nextDelay(n, 3))).toEqual([5, 10, 20, 300])
  expect([0, 429, 503, 409, 401].map(s => nextDelay(weight(s), 3))).toEqual([5, 40, 40, 300, 300])
  expect(summarize([])).toBe('none')
  expect(summarize(['completed success', 'completed skipped'])).toBe('passing')
  expect(summarize(['completed success', 'in_progress null'])).toBe('running')
  expect(summarize(['in_progress null', 'completed failure'])).toBe('failing')
})
