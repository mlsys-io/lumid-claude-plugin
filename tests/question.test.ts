import { expect, test } from 'claude-code/testing'
import type { CloudDeps } from '../hooks/lib/cloud'
import { Cloud } from '../hooks/lib/cloud'
import type { Found } from '../hooks/lib/cloud_code'
import { codeWords } from '../hooks/lib/cloud_code'
import type { Host } from '../hooks/lib/host'
import type { Part, Question } from '../hooks/lib/question'
import { fit } from '../hooks/lib/question'
import { Runtime } from '../hooks/lib/runtime'

const LIMIT = 1_900

test('short enough: nothing changes', () => {
  expect(fit('Go on?')).toEqual({ text: 'Go on?', above: [] })
  expect(fit(['Go on?', '', { rank: 1, full: 'all', short: 'less' }])).toEqual({ text: 'Go on?\nall', above: [] })
})

test('the lowest rank goes first, and what is short here is printed in full', () => {
  const { text, above } = fit(['Go on?', { rank: 2, full: 'b'.repeat(900), short: 'short b' }, { rank: 1, full: 'a'.repeat(1_000), short: 'short a' }])
  expect(text).toContain('short a')
  expect(text).toContain('b'.repeat(900))
  expect(text).toContain('listed above')
  expect(above).toEqual(['a'.repeat(1_000)])
})

test('a plain question of any length fits, and every printed part does too', () => {
  const long = `Go on in ${'/x'.repeat(4_000)}?\n${'y\n'.repeat(3_000)}`
  const { text, above } = fit(long)
  expect(text.length).toBeLessThan(LIMIT)
  expect(text.startsWith('Go on in /x')).toBe(true)
  expect(above.every(a => a.length <= 1_900)).toBe(true)
  expect(above.join('').replace(/\n/g, '')).toBe(long.replace(/\n/g, ''))
})

const name = (i: number) => `a-repository-with-a-very-long-name-${String(i).padStart(2, '0')}-${'x'.repeat(50)}`
const worst: Found[] = Array.from({ length: 12 }, (_, i) => ({
  top: `/home/somebody/${'deep/'.repeat(25)}_work/some-session/${i}-${name(i)}`, common: '', branch: `feat/${'b'.repeat(80)}`, head: 'abcdef1234', sent: '', tree: '', loose: 400, risky: Array.from({ length: 30 }, (_, n) => `${'config/'.repeat(10)}secret-${n}.env`),
}))

test('the worst question to send a session: it fits, and keeps what matters', async () => {
  const asked: Question[] = []
  const host = { http: {}, session: { facts: async () => ({}) } } as unknown as Host
  const cloud = new Cloud({ host, home: '/h', api: () => ({ call: async () => ({ data: { role: 'user' } }) }), ask: async (q: Question) => { asked.push(q); return '' } } as unknown as CloudDeps)
  const facts = { isRemote: false, rules: [], isKnown: false, mode: 'auto', canSkip: true }
  const say = 'do this and that '.repeat(12)
  await (cloud as unknown as { agreeToGoOn(s: object, say: string, facts: object): Promise<unknown> }).agreeToGoOn({ name: 'n'.repeat(63), mode: 'auto' }, say, facts)
  const again = asked[0] as Part[]
  const files = new Map([['CLAUDE.md', ''], ...Array.from({ length: 200 }, (_, i) => [`.claude/skills/${i}/SKILL.md`, ''] as const)] as [string, string][])
  const code = codeWords(worst, '/home/somebody/work', { dirs: [], spare: worst.map(r => r.top), missing: worst.map(r => `${r.top}-gone`) }, { files, kept: 7 })
  for (const q of [again, [...again.slice(0, 1), ...code, ...again.slice(1)]]) {
    const { text, above } = fit(q)
    expect(text.length).toBeLessThan(LIMIT)
    for (const part of ['?', 'DeepSeek', 'not Claude', 'Permissions there', 'Send it, and run commands without asking', 'nobody checks', '30 days']) expect(text).toContain(part)
    expect(above.every(a => a.length <= 1_900)).toBe(true)
  }
  const { text, above } = fit([...again.slice(0, 1), ...code, ...again.slice(1)])
  for (const part of ['12 repositories', '360 files look like holding a secret', '12 folders', '4800 files not in a commit', 'listed above']) expect(text).toContain(part)
  for (const i of worst.keys()) expect(text).toContain(`${i}-a-repository`)
  expect(above.join('\n')).toContain('secret-29.env')
  expect(above.join('\n')).toContain(name(11))
})

test('a question that was not shown is no answer', async () => {
  let why = 'the dialog was dismissed'
  const host = { log: () => {}, ask: async () => { throw new Error(why) }, store: {} } as unknown as Host
  const ask = (new Runtime(host, { token: '', app: 'workspace', lumidUrl: 'https://lum.id', xpUrl: 'https://xp.io' }, async () => {}) as unknown as { ask(q: string, o: string[]): Promise<string> })
  expect(await ask.ask('Go on?', ['Yes', 'No'])).toBe('')
  why = 'InputValidationError: too long'
  await expect(ask.ask('Go on?', ['Yes', 'No'])).rejects.toThrow('could not be shown in this terminal, so nothing was done')
})
