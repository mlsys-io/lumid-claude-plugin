import { expect, test } from 'claude-code/testing'

import { parseRepos } from '../hooks/lib/repos'
import { broken, health, newest, question, readAnswer, report } from '../hooks/lib/status'

const map = parseRepos(`repos:
- id: broker
  remote: https://github.com/acme/broker
  health: [sandbox, "infra:argo"]
  live: [api]
  release: {how: button}
- id: infra
  remote: https://github.com/acme/infra
  branch: migration/uks
  health: [nothing]
  release: {how: own}
- id: elsewhere
  remote: https://xp.io/me/elsewhere.git
`)
if (map === null) throw new Error('no map')
const [broker, infra] = map.repos
if (broker === undefined || infra === undefined) throw new Error('no repositories')
const SHA = 'a'.repeat(40)
const KEY = ['gh', 'p_', 'FaKe1234567890abcdefGHIJKLmnop'].join('')
const ANSWER = {
  ref: { target: { oid: SHA, committedDate: '2027-01-01T10:00:00Z', messageHeadline: 'Fix it', statusCheckRollup: { state: 'FAILURE' } } },
  pullRequests: { nodes: [{ number: 7, title: `Use ${KEY}\u0007 now`, isDraft: false, headRefName: 'fix/x', commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] } }, { title: 'no number' }] },
  refs: { nodes: [{ name: 'v0.1.2', target: { tagger: { date: '2026-12-31T20:00:00+08:00' } }, compare: { aheadBy: 3 } }] },
}

test('one question to GitHub, and what comes of its answer', () => {
  expect(question([broker, infra])).toContain('r1:repository(owner:"acme",name:"infra"){ref(qualifiedName:"refs/heads/migration/uks")')
  const seen = readAnswer(broker, ANSWER)
  expect(seen).toMatchObject({ head: SHA, checks: 'failing', last_release: { tag: 'v0.1.2', at: '2026-12-31T12:00:00.000Z' }, unreleased: 3 })
  expect(seen?.prs).toEqual([{ number: 7, title: 'Use [removed]  now', state: 'open', checks: 'running', url: 'https://github.com/acme/broker/pull/7', branch: 'fix/x' }])
  expect(readAnswer(infra, ANSWER)).toMatchObject({ last_release: null, unreleased: null }) // its tags are no releases
  for (const none of [null, undefined, 'x']) expect(readAnswer(broker, none)).toBe(null)
  expect(readAnswer(broker, {})).toMatchObject({ head: '', checks: 'none', prs: [], last_release: null })
})

test('the newest row of a check counts, and only the checks of the repository', () => {
  const rows = newest([
    { ts: '2', dimension: 'sandbox', check_name: 'home', status: 'PASS', detail: 'fine' }, { ts: '1', dimension: 'sandbox', check_name: 'home', status: 'FAIL', detail: 'old' },
    { ts: '1', dimension: 'infra', check_name: 'argo', status: 'FAIL', detail: 'drift' }, { ts: '1', dimension: 'infra', check_name: 'pods', status: 'FAIL', detail: 'not ours' },
    { ts: '1', dimension: 'live', check_name: 'api', status: 'PASS', detail: 'v1, since 2027-01-01T00:00:00Z' }, null, 'x',
  ])
  expect(health(broker, rows)).toEqual({ state: 'failing', failing: ['infra:argo'] })
  expect(broken(broker, rows).map(r => r.detail)).toEqual(['drift'])
  expect(health(infra, rows)).toEqual({ state: 'unknown', failing: [] })
  expect(newest({ rows: [] })).toBe(null)
  const body = report(map, { at: Date.UTC(2027, 0, 2), seen: { broker: readAnswer(broker, ANSWER) as NonNullable<ReturnType<typeof readAnswer>> }, rows })
  expect(body.as_of).toBe('2027-01-02T00:00:00.000Z')
  expect(Object.keys(body.repos)).toEqual(['broker', 'infra', 'elsewhere'])
  expect(Object.keys(body.repos.broker as object).sort()).toEqual(['checks', 'head', 'health', 'last_release', 'live', 'prs', 'unreleased'])
  expect(body.repos.broker).toMatchObject({ live: 'api v1, since 2027-01-01T00:00:00Z' })
  expect(body.repos.elsewhere).toMatchObject({ head: '', checks: 'none', prs: [], health: { state: 'unknown', failing: [] } })
  expect(JSON.stringify(body)).not.toContain(KEY)
})
