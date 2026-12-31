// /lumid:results: how a session stands and what came out of it, and the same for an experiment of any of your apps.
import { duration } from './check'
import { SECTIONS, type LastCheck, type Notes } from './notes'
import { plain } from './refs'

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Rec) : {})
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** Four digits are enough to compare by, but a whole part is never rounded. */
export function short(v: number): string {
  return v.toLocaleString('en-US', Math.abs(v) >= 1_000 ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 4 })
}

/** An experiment's numbers, from GET /me/apps/<app>/experiments/<id>; '' when nothing was measured yet. */
export function measured(answer: unknown): string {
  const e = rec(answer)
  const state = rec(e.state)
  const metric = plain(e.metric_name, 60).replaceAll('_', ' ')
  const base = plain(state.baseline, 60)
  const isHigher = state.higher_is_better !== false
  const rows = Object.entries(rec(state.variants))
    .flatMap(([id, v]) => { const { mean, n } = rec(v); return isNumber(mean) ? [{ id: plain(id, 60), mean, n: isNumber(n) ? n : 0 }] : [] })
    .sort((a, b) => (isHigher ? b.mean - a.mean : a.mean - b.mean))
  const waiting = list(e.arms).map(a => plain(rec(a).id, 60)).filter(id => id !== '' && !rows.some(r => r.id === id))
  if (rows.length === 0) return ''
  const wide = Math.max(...rows.map(r => r.id.length))
  const verdict = plain(state.verdict, 400) || plain(state.criteria_reason, 400)
  return [
    `Results: average ${metric || 'result'}, ${isHigher ? 'higher' : 'lower'} is better`,
    ...rows.slice(0, 12).map(r => `  ${r.id.padEnd(wide)}  ${short(r.mean)}  (${r.n} ${r.n === 1 ? 'result' : 'results'})${r.id === base ? '  what the others are compared with' : ''}`),
    ...(rows.length > 12 ? [`  and ${rows.length - 12} more`] : []),
    ...(waiting.length > 0 ? [`  Not run yet: ${waiting.slice(0, 8).join(', ')}${waiting.length > 8 ? ` and ${waiting.length - 8} more` : ''}`] : []),
    ...(verdict === '' ? [] : [`Verdict: ${verdict}`]),
  ].join('\n')
}

/** Pull requests and preview of one session, from GET /me/apps/<app>/work. */
export function shipped(answer: unknown, id: string): string[] {
  const w = rec(rec(rec(answer).work)[id])
  const words: Record<string, string> = { passing: 'checks passing', failing: 'checks failing', running: 'checks running', none: 'no checks' }
  const prs = list(w.prs).map(rec).filter(p => isNumber(p.number)).map(p => {
    const delivery = plain(rec(p.delivery).state, 40)
    return `  ${plain(p.repo, 100)} #${String(p.number)}  ${plain(p.state, 20)}, ${words[plain(p.checks, 20)] ?? 'no checks'}${delivery === '' ? '' : `, delivery ${delivery}`}`
  })
  const preview = plain(w.preview_url, 300)
  return [...(prs.length > 0 ? ['Pull requests', ...prs.slice(-8)] : []), ...(preview === '' ? [] : [`Preview: ${preview}`])]
}

/** How the last check ended. */
export function checked(c: LastCheck | null): string[] {
  if (c === null) return []
  const wide = Math.max(...c.results.map(r => r.name.length))
  return [
    `Last check, of commit ${c.commit.slice(0, 8)}${c.branch === '' ? '' : ` on ${plain(c.branch, 100)}`}, ${plain(c.at, 16).replace('T', ' ')} UTC`,
    ...c.results.map(r => `  ${plain(r.name, 40).padEnd(wide)}  ${{ passed: 'passed', failed: 'FAILED', 'not run': 'did not run' }[r.status]}  ${duration(r.seconds)}`),
  ]
}

/** The notes of a session, section by section. Empty sections are left out. */
export function noted(n: Notes): string[] {
  return SECTIONS.flatMap(name => {
    const lines = n.sections[name]
    if (lines.length === 0) return []
    const last = name === 'Done' || name === 'Decisions' ? lines.slice(-8) : lines.slice(0, 8)
    return [name, ...last.map(l => `  - ${plain(l, 300)}`), ...(lines.length > last.length ? [`  (${lines.length - last.length} more in Studio)`] : [])]
  })
}
