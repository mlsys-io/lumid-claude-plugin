// The summary of a sleeping session: Claude Code's own /compact, read from the end of the conversation's file. Text only, nothing is run here.
import { plain } from './refs'
import { assertClean, clean } from './secrets'

export const KEEP = 'Keep: the goal, the decisions and why, what is done, the next step, the open questions, and the repositories, branches and pull requests. Leave out passwords, tokens and keys.'

export const summaryPath = (experiment: string) => `notes/${experiment}.summary.md`

export type Tail = {
  /** When somebody last said or did something in it; '' when its end does not show that. */
  lastAt: string
  /** The newest summary, when nothing of substance was said after it. */
  summary: { text: string; at: string } | null
}

/** What a slash command left behind, or a line Claude Code wrote itself: no work. */
const ASIDE = /^\s*<(?:command|local-command)-/

export function readTail(text: string): Tail {
  let lastAt = ''
  let newest: Tail['summary'] = null
  for (const line of text.split('\n')) {
    if (!/"type":\s*"(?:user|assistant)"/.test(line)) continue
    let r: { type?: unknown; isSidechain?: unknown; isMeta?: unknown; isCompactSummary?: unknown; isApiErrorMessage?: unknown; timestamp?: unknown; message?: { content?: unknown } }
    try { r = JSON.parse(line) as typeof r } catch { continue } // the first line is most often cut off
    if (typeof r !== 'object' || r === null || (r.type !== 'user' && r.type !== 'assistant') || r.isSidechain === true || typeof r.timestamp !== 'string') continue
    const content = r.message?.content
    const said = typeof content === 'string' ? content : Array.isArray(content) ? content.map((b: { text?: unknown } | null) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : ''
    if (r.isCompactSummary === true) { if (newest === null || r.timestamp >= newest.at) newest = { text: said, at: r.timestamp }; continue }
    if (r.isMeta === true || r.isApiErrorMessage === true || ASIDE.test(said)) continue
    if (r.timestamp > lastAt) lastAt = r.timestamp
  }
  // By time, not by place: a compaction can put the last messages again behind its summary.
  return { lastAt, summary: newest !== null && newest.at >= lastAt ? newest : null }
}

const MAX_BYTES = 48 * 1024

/** The file as it is saved: without the lines Claude Code puts around a summary for itself, and after the secret filter. Throws when that cannot be done. */
export async function renderSummary(redact: (text: string) => Promise<string>, summary: { text: string; at: string }, sessionId: string): Promise<string> {
  let body = summary.text.replace(/^\s*This session is being continued from[^\n]*\n*/, '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, '').replace(/^\s*Summary:\s*/, '')
  const end = body.lastIndexOf('\nIf you need specific details from before compaction')
  if (end >= 0) body = body.slice(0, end)
  body = body.replace(/\n\s*(?:Please c|C)ontinue the conversation from where[^\n]*\s*$/, '').trim()
  if (body === '') throw new Error('the summary is empty')
  body = await clean(redact, body)
  const head = `<!-- compacted ${new Date(summary.at).toISOString()} from ${sessionId} -->\n`
  const size = (t: string) => new TextEncoder().encode(t).length
  const CUT = '\n(The rest was too long to keep.)'
  if (size(`${head}${body}\n`) > MAX_BYTES) {
    let left = MAX_BYTES - size(`${head}${CUT}\n`)
    const kept: string[] = []
    for (const line of body.split('\n')) {
      left -= size(line) + 1
      if (left < 0) break
      kept.push(line)
    }
    body = (kept.length > 0 ? kept.join('\n') : body.slice(0, MAX_BYTES / 4)) + CUT
  }
  assertClean(body)
  return `${head}${body}\n`
}

export const summaryBody = (file: string): string => file.replace(/^<!--[^\n]*-->\n/, '').trim()

/** `ui.sleep_days` of the app: 14 when it is not said, 0 for never. */
export function sleepDays(app: string | null): number {
  const block = /^ui:[ \t]*(\{[^\n]*\}|(?:#[^\n]*)?(?:\n(?:[ \t]+[^\n]*|[ \t]*#[^\n]*|[ \t]*))*)/m.exec(app ?? '')?.[1] ?? ''
  const said = /(?:^|[\n{,])\s*sleep_days:\s*["']?([^\s,}"'#]+)/.exec(block)?.[1]
  const days = said === undefined ? 14 : Number(said)
  return Number.isFinite(days) && days >= 0 ? days : 14
}

export type Spec = { status: string; sleptAt: string }

/** The lines `status:` and `slept_at:` of every experiment, as `git grep` prints them: `<commit>:experiments/<id>.yaml:<line>`. */
export function readSpecs(out: string): Map<string, Spec> {
  const all = new Map<string, Spec>()
  for (const line of out.split('\n')) {
    const m = /^[0-9a-f]+:experiments\/([a-z0-9][a-z0-9_-]{0,62})\.yaml:(status|slept_at):\s*["']?([^"'#]*?)["']?\s*(?:#.*)?$/.exec(line)
    if (!m) continue
    const spec = all.get(m[1] ?? '') ?? { status: '', sleptAt: '' }
    all.set(m[1] ?? '', m[2] === 'status' ? { ...spec, status: plain(m[3], 40) } : { ...spec, sleptAt: plain(m[3], 40) })
  }
  return all
}

/** One that a person archived has no `slept_at`, and is not woken by being opened. */
export const isAsleep = (s: Spec | undefined): s is Spec => s?.status === 'archived' && s.sleptAt !== ''

/** The time is quoted: a bare one would be read as a date, not as text. */
export function withStatus(spec: string, status: 'active' | 'archived', sleptAt: string | null): string {
  const lines = spec.replace(/\n*$/, '').split('\n').filter(l => !/^slept_at:/.test(l))
  const at = lines.findIndex(l => /^status:/.test(l))
  lines.splice(at < 0 ? lines.length : at, at < 0 ? 0 : 1, `status: ${status}`, ...(sleptAt === null ? [] : [`slept_at: ${JSON.stringify(sleptAt)}`]))
  return `${lines.join('\n')}\n`
}
