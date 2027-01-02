// How the repositories stand: default branch, pull requests and releases from GitHub, read with the person's own `gh` in one question for
// several repositories, and what the health page says. Contract section 12.9.
import type { Pr } from './api'
import { githubRepo } from './github'
import type { Host } from './host'
import { plain } from './refs'
import type { Entry, RepoMap } from './repos'
import { mask } from './secrets'

type OpenPr = { number: number; title: string; state: string; checks: Pr['checks']; url: string; branch: string }
/** What one repository looks like at GitHub. `headAt` and `headTitle` are for Claude and are not sent. */
export type Seen = { head: string; headAt: string; headTitle: string; checks: Pr['checks']; prs: OpenPr[]; last_release: { tag: string; at: string } | null; unreleased: number | null }
export type HealthRow = { name: string; dimension: string; check: string; status: string; detail: string }
export type State = { at: number; seen: Record<string, Seen>; rows: HealthRow[] | null }

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {})
const nodes = (v: unknown): Obj[] => { const n = obj(v).nodes; return Array.isArray(n) ? n.map(obj) : [] }
const isSha = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v)
const time = (v: unknown): string => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : '')
const said = (v: unknown, max: number) => mask(plain(v, max)).slice(0, max)

function checksOf(rollup: unknown): Pr['checks'] {
  const state = obj(rollup).state
  return state === 'SUCCESS' ? 'passing' : state === 'FAILURE' || state === 'ERROR' ? 'failing' : state === 'PENDING' || state === 'EXPECTED' ? 'running' : 'none'
}

const ROLLUP = 'statusCheckRollup{state}'

/** One question for these repositories. Every value in it was checked by parseRepos, and is written as a JSON string besides. */
export function question(entries: readonly Entry[]): string {
  return `query{${entries.map((e, i) => {
    const [owner = '', name = ''] = (githubRepo(e.remote) ?? '/').split('/')
    const branch = JSON.stringify(`refs/heads/${e.branch}`)
    return `r${i}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){`
      + `ref(qualifiedName:${branch}){target{... on Commit{oid committedDate messageHeadline ${ROLLUP}}}}`
      + `pullRequests(states:OPEN,first:20,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title isDraft headRefName commits(last:1){nodes{commit{${ROLLUP}}}}}}`
      + `refs(refPrefix:"refs/tags/",first:1,orderBy:{field:TAG_COMMIT_DATE,direction:DESC}){nodes{name target{... on Commit{committedDate} ... on Tag{tagger{date}}} compare(headRef:${branch}){aheadBy}}}}`
  }).join(' ')}}`
}

export function readAnswer(e: Entry, raw: unknown): Seen | null {
  const repo = githubRepo(e.remote)
  if (typeof raw !== 'object' || raw === null || repo === null) return null
  const r = raw as Obj
  const head = obj(obj(r.ref).target)
  const tag = nodes(r.refs)[0]
  const at = tag === undefined ? '' : time(obj(tag.target).committedDate) || time(obj(obj(tag.target).tagger).date)
  const ahead = obj(tag?.compare).aheadBy
  // A tag says something about a release only where tags are how one releases.
  const isTagged = tag !== undefined && at !== '' && (e.release.how === 'auto' || e.release.how === 'button' || e.release.how === 'tag')
  return {
    head: isSha(head.oid) ? head.oid : '', headAt: time(head.committedDate), headTitle: said(head.messageHeadline, 120), checks: checksOf(head.statusCheckRollup),
    prs: nodes(r.pullRequests).flatMap(p => (typeof p.number !== 'number' ? [] : [{
      number: p.number, title: said(p.title, 160), state: p.isDraft === true ? 'draft' : 'open', checks: checksOf(obj(obj(nodes(p.commits)[0]).commit).statusCheckRollup),
      url: `https://github.com/${repo}/pull/${p.number}`, branch: said(p.headRefName, 120),
    }])).slice(0, 20),
    last_release: isTagged ? { tag: said(tag.name, 80), at } : null,
    unreleased: isTagged && typeof ahead === 'number' && e.release.how !== 'auto' ? ahead : null,
  }
}

/** The newest row of each check. */
export function newest(list: unknown): HealthRow[] | null {
  if (!Array.isArray(list)) return null
  const rows = new Map<string, { at: string; row: HealthRow }>()
  for (const raw of list.slice(0, 5_000).map(obj)) {
    const row = { dimension: plain(raw.dimension, 60), check: plain(raw.check_name, 100), status: plain(raw.status, 10).toUpperCase(), detail: plain(raw.detail, 300), name: '' }
    if (row.dimension === '') continue
    row.name = row.check === '' ? row.dimension : `${row.dimension}:${row.check}`
    const at = plain(raw.ts, 40)
    if (at >= (rows.get(row.name)?.at ?? '')) rows.set(row.name, { at, row })
  }
  return [...rows.values()].map(r => r.row)
}

const isOf = (e: Entry, row: HealthRow) => e.health.some(h => h === row.dimension || h === row.name)
/** What is not as it should be, for one repository. */
export const broken = (e: Entry, rows: readonly HealthRow[] | null) => (rows ?? []).filter(r => isOf(e, r) && (r.status === 'FAIL' || r.status === 'WARN'))

export function health(e: Entry, rows: readonly HealthRow[] | null): { state: 'ok' | 'failing' | 'unknown'; failing: string[] } {
  const mine = (rows ?? []).filter(r => isOf(e, r))
  const failing = mine.filter(r => r.status === 'FAIL').map(r => r.name)
  return { state: failing.length > 0 ? 'failing' : mine.some(r => r.status === 'PASS') ? 'ok' : 'unknown', failing: failing.slice(0, 10) }
}

export const live = (e: Entry, rows: readonly HealthRow[] | null): string =>
  mask((rows ?? []).filter(r => r.dimension === 'live' && e.live.includes(r.check)).map(r => `${r.check} ${r.detail}`).join('; ')).slice(0, 200)

/** The body of PUT /me/apps/:app/repos. Lumid takes 128 KB, so with very many pull requests each repository shows fewer. */
export function report(map: RepoMap, state: State, most = 20): { as_of: string; repos: Record<string, unknown> } {
  const body = {
    as_of: new Date(state.at).toISOString(),
    repos: Object.fromEntries(map.repos.map(e => {
      const { headAt: _at, headTitle: _title, ...seen } = state.seen[e.id] ?? { head: '', headAt: '', headTitle: '', checks: 'none', prs: [], last_release: null, unreleased: null }
      return [e.id, { ...seen, prs: seen.prs.slice(0, most), live: live(e, state.rows), health: health(e, state.rows) }]
    })),
  }
  return most > 1 && new TextEncoder().encode(JSON.stringify(body)).length > 120_000 ? report(map, state, Math.floor(most / 2)) : body
}

export class Status {
  constructor(private readonly host: Host) {}

  async rows(map: RepoMap): Promise<HealthRow[] | null> {
    if (map.healthUrl === '') return null
    try {
      const r = await this.host.http.fetch(map.healthUrl, { timeoutMs: 8_000, redirect: 'manual' })
      return r.ok && r.text.length < 4_000_000 ? newest(JSON.parse(r.text)) : null
    } catch { return null }
  }

  /** Eight repositories a question, so that one question stays small. `gh` also fails when a single repository is unknown, with the answer for the others. */
  private async ask(entries: readonly Entry[]): Promise<Record<string, Seen>> {
    try {
      const r = await this.host.process.run(['gh', 'api', 'graphql', '-f', `query=${question(entries)}`], { cwd: '/', timeoutMs: 20_000, env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' } })
      const data = obj(obj(JSON.parse(r.stdout)).data)
      return Object.fromEntries(entries.flatMap((e, i) => { const seen = readAnswer(e, data[`r${i}`]); return seen === null ? [] : [[e.id, seen]] }))
    } catch { return {} }
  }

  /** Null when GitHub could not be asked at all. */
  async read(map: RepoMap): Promise<State | null> {
    const there = map.repos.filter(e => githubRepo(e.remote) !== null)
    const parts: Entry[][] = []
    for (let i = 0; i < there.length; i += 8) parts.push(there.slice(i, i + 8))
    const at = await this.host.clock.now()
    const [rows, ...answers] = await Promise.all([this.rows(map), ...parts.map(p => this.ask(p))])
    const seen = Object.assign({}, ...answers) as Record<string, Seen>
    return Object.keys(seen).length === 0 && there.length > 0 ? null : { at, seen, rows }
  }
}
