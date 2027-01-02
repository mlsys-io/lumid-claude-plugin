// A session that nobody used for `ui.sleep_days` goes to sleep: its conversation is compacted by Claude Code itself, the summary is kept in the
// app, and it is archived (contract 12.11). Opening it in any way wakes it. Whatever cannot be found out counts as "do not touch it".
import type { Terminal, Work } from './api'
import { Cloner, repoName, repositories } from './clone'
import type { Workspace } from './git'
import { GitError, readRepo } from './git'
import { GitHub, githubRepo } from './github'
import type { Host } from './host'
import type { Notes, SessionRow } from './notes'
import { parseNotes } from './notes'
import { isSlug, plain, quote, slugify } from './refs'
import type { Tail } from './summary'
import { isAsleep, KEEP, readTail, renderSummary, sleepDays, summaryPath, withStatus } from './summary'
import type { Running } from './swap'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const FIRST_LOOK = 60_000
const PER_DAY = 3
const COMPACT_MS = 5 * 60_000
const TAIL = 2 * 1024 * 1024
const BEAT = 10_000

const LOOK = 'sleep:look'
const TODAY = 'sleep:today'
const NOW = 'sleep:now'
const triedKey = (app: string, id: string) => `sleep:tried:${app}/${id}`

/** `cut`: how often its terminal went away in the middle, so that nobody knows how it would have ended. Gone once it ended by itself. */
type Tried = { state: string; at: number; cut?: number }
const isWorthAgain = (t: Tried | undefined) => t?.cut !== undefined && t.cut < 3

export type SleepDeps = {
  host: Host
  machine: () => string
  app: () => Promise<{ app: string }>
  /** Its own refs in the shared clone, since this goes on next to the terminal's own saves. */
  space: (app: string) => Promise<Workspace>
  running: () => Promise<Running[]>
  /** The conversation in the cloud, if any; throws when Lumid cannot tell. */
  away: (sessionId: string) => Promise<boolean>
  terminals: () => Promise<Terminal[]>
  work: (app: string) => Promise<Record<string, Work>>
  /** The file of a conversation that was held on this machine; '' when it is not saved here any more. */
  file: (row: SessionRow) => Promise<string>
  isFree: () => Promise<boolean>
}

type Found = { id: string; notes: Notes; row: SessionRow; sha: string; file: string }

export async function readEnd(host: Host, file: string): Promise<Tail> {
  const { size } = await host.fs.stat(file)
  const from = Math.max(0, size - TAIL)
  const bytes = await host.fs.readBytes(file, from, size - from)
  return readTail(new TextDecoder().decode(Uint8Array.from(atob(bytes), c => c.charCodeAt(0))))
}

/** `/compact` in a closed conversation itself. Safe mode: no plugin, hook or MCP server runs there, so it is no Lumid terminal; and it has no tools. */
export async function compact(host: Host, id: string, folder: string, file: string): Promise<NonNullable<Tail['summary']>> {
  const from = new Date(await host.clock.now()).toISOString()
  const cwd = (await host.fs.exists(folder)) ? folder : '/'
  const r = await host.process.run([(await host.claude()) || 'claude', '-p', `/compact ${KEEP}`, '--resume', id, '--output-format', 'json', '--safe-mode', '--tools', ''],
    { cwd, timeoutMs: COMPACT_MS, stdin: '' })
  if (r.exitCode !== 0) throw new Error(`Claude Code answered ${r.exitCode}`)
  const { summary } = await readEnd(host, file)
  if (summary === null || summary.at < from) throw new Error('Claude Code made no summary')
  return summary
}

const parsed = (source: string | null): Notes | null => { try { return source === null ? null : parseNotes(source) } catch { return null } }

export class Sleeper {
  private due = 0
  private isLooking = false

  constructor(private readonly d: SleepDeps) {}

  /** Called every now and then. One terminal of this machine looks, once an hour. Never throws. */
  async look(): Promise<void> {
    const { host } = this.d
    const now = await host.clock.now()
    if (this.due === 0) this.due = now + FIRST_LOOK
    if (this.isLooking || now < this.due || !(await this.d.isFree())) return
    this.isLooking = true
    this.due = now + 5 * 60_000
    try {
      const held = await host.store.held(LOOK)
      const next = typeof held.value === 'number' && held.value <= now + HOUR ? held.value : 0 // a clock that was wrong does not stop it for good
      if (next > now || !(await host.store.claim(LOOK, now + HOUR, held.version))) return
      await this.round(now)
    } catch (error) {
      host.log(`not looked for sessions to put to sleep: ${error instanceof Error ? error.message : 'unknown'}`, 'debug')
    } finally { this.isLooking = false }
  }

  private async round(now: number): Promise<void> {
    const { d } = this
    const { app } = await d.app()
    const ws = await d.space(app)
    try {
      const heads = await ws.fetch()
      const main = heads.get('main')
      if (main === undefined) return
      const days = sleepDays(await ws.read(main, '.xpcloud.yaml'))
      if (days === 0) return
      const before = new Date(now - days * DAY).toISOString()
      const specs = await ws.specs(main)
      const found: Found[] = []
      for (const [branch, sha] of heads) {
        const id = branch.slice(3)
        if (!branch.startsWith('cc/') || !isSlug(id) || specs.get(id)?.status !== 'active') continue
        const notes = parsed(await ws.read(sha, `notes/${id}.md`).catch(() => null))
        const row = notes?.claude_sessions[0]
        if (notes === null || row === undefined || row.machine !== d.machine() || notes.updated_at >= before || row.last_used >= before) continue
        const file = await d.file(row)
        if (file !== '') found.push({ id, notes, row, sha, file })
      }
      if (found.length === 0) return
      const work = await d.work(app)
      for (const f of found.sort((a, b) => (a.row.last_used < b.row.last_used ? -1 : 1))) {
        if (!(await d.isFree())) return
        if (!(await this.isLeftAlone(app, f, before, work[f.id]))) continue
        const day = new Date(now).toISOString().slice(0, 10)
        const t = (await d.host.store.get(TODAY)) as { day: string; n: number } | undefined
        const n = t?.day === day ? t.n : 0
        if (n >= PER_DAY) return
        await d.host.store.set(TODAY, { day, n: n + 1 })
        // Said all the time, so that the session is not held for long when this terminal is gone without a word.
        let isOver = false
        const say = async () => d.host.store.set(NOW, { ref: `${app}/${f.id}`, conversation: f.row.id, until: (await d.host.clock.now()) + 4 * BEAT })
        await say()
        void (async () => { for (;;) { await d.host.clock.sleep(BEAT); if (isOver) return; await say().catch(() => {}) } })().catch(() => {})
        try { await this.putToSleep(app, ws, f) } catch (error) {
          d.host.log(`${f.id} was not put to sleep: ${error instanceof Error ? error.message : 'unknown'}`, 'debug')
        } finally { isOver = true; await d.host.store.delete(NOW) }
      }
    } finally { await ws.forget().catch(() => {}) }
  }

  /** Open anywhere, in any conversation of the session, also one that the notes do not know yet. */
  private async isOpen(app: string, f: Found): Promise<boolean> {
    const { d } = this
    const ids = new Set(f.notes.claude_sessions.map(s => s.id))
    for (const { sessionId } of await d.running()) {
      const b = (await d.host.store.get(`bind:${sessionId}`)) as { app?: unknown; experiment?: unknown } | undefined
      if (ids.has(sessionId) || (b?.app === app && b.experiment === f.id)) return true
    }
    return (await d.terminals()).some(t => ids.has(t.claude_session_id) || t.ref === `experiment:${app}/${f.id}`) || await d.away(f.row.id)
  }

  /** True when the session may go to sleep. Throws when Lumid or Claude Code cannot tell, which ends the round. */
  private async isLeftAlone(app: string, f: Found, before: string, work: Work | undefined): Promise<boolean> {
    const { host } = this.d
    if (await this.isOpen(app, f)) return false
    const { lastAt, summary } = await readEnd(this.d.host, f.file)
    if (lastAt === '' || lastAt >= before) return false // also when its end cannot be read
    const tried = (await host.store.get(triedKey(app, f.id))) as Tried | undefined
    if (tried?.state === `${f.row.id} ${lastAt}` && summary === null && !isWorthAgain(tried)) return false // with one, its terminal was gone before it could save it
    const prs = work?.prs ?? []
    if (prs.some(p => ['open', 'draft'].includes(p.state) || ['running', 'waiting'].includes((p as { delivery?: { state?: string } | null }).delivery?.state ?? ''))) return false
    const mine = new Map<string, { branches: Set<string>; numbers: Set<number> }>()
    const of = (repo: string) => mine.get(repo) ?? mine.set(repo, { branches: new Set(), numbers: new Set() }).get(repo)
    for (const r of f.notes.repos) {
      const repo = githubRepo(r.remote)
      if (repo === null) continue
      of(repo)?.branches.add(r.branch)
      for (const n of r.prs) of(repo)?.numbers.add(n)
    }
    for (const p of prs) if (githubRepo(`https://github.com/${p.repo}.git`) !== null) of(p.repo)?.numbers.add(p.number)
    const gh = new GitHub(host)
    for (const [repo, { branches, numbers }] of mine) {
      const open = await gh.open(repo)
      if (open === null || open.some(p => numbers.has(p.number) || branches.has(p.branch))) return false
    }
    return true
  }

  private async putToSleep(app: string, ws: Workspace, f: Found): Promise<void> {
    const { d } = this
    const { host } = d
    const first = await readEnd(this.d.host, f.file)
    const key = triedKey(app, f.id)
    const before = (await host.store.get(key)) as Tried | undefined
    // Written before it is tried: whatever goes wrong, the same state is not paid for again and again.
    const tried: Tried = { state: `${f.row.id} ${first.lastAt}`, at: await host.clock.now() }
    await host.store.set(key, { ...tried, cut: (before?.state === tried.state ? before.cut ?? 0 : 0) + 1 } satisfies Tried)
    const summary = first.summary ?? await compact(host, f.row.id, f.row.project_dir, f.file).catch(async error => { await host.store.set(key, tried); throw error })
    if (await this.isOpen(app, f)) { await host.store.delete(key); return }
    const text = await renderSummary(t => host.session.redact(t), summary, f.row.id)
    try {
      const cc = `cc/${f.id}`
      let saved = ''
      // Only on the notes that were looked at: a newer commit means that somebody works on it.
      await ws.publish(cc, async heads => (heads.get(cc) === f.sha ? (saved = await ws.commit([f.sha], { [summaryPath(f.id)]: text }, `summary: ${f.id}\n`)) : null))
      const isDone = saved !== '' && await ws.publish('main', async heads => {
        const main = heads.get('main')
        if (main === undefined || heads.get(cc) !== saved || await this.isOpen(app, f)) return null
        const path = `experiments/${f.id}.yaml`
        const [spec, notes] = await Promise.all([ws.read(main, path), ws.read(saved, `notes/${f.id}.md`)])
        if (spec === null || notes === null || (await ws.specs(main)).get(f.id)?.status !== 'active') return null
        const at = new Date(await host.clock.now()).toISOString().replace(/\.\d+Z$/, 'Z')
        return ws.commit([main, saved], { [path]: withStatus(spec, 'archived', at), [`notes/${f.id}.md`]: notes, [summaryPath(f.id)]: text }, `asleep: ${f.id}\n`)
      })
      await host.store.delete(key)
      if (isDone) host.log(`${f.id} was not used since ${plain(f.row.last_used, 10)} and is asleep now, with a summary. /lumid:sessions ${f.id} wakes it.`)
    } catch (error) {
      await host.store.delete(key) // the summary stands in the conversation now, so the next try costs nothing
      throw error
    }
  }

  /** Is it being put to sleep at this moment? Then its conversation is in use. */
  async isBusy(app: string, id: string): Promise<boolean> {
    const held = (await this.d.host.store.get(NOW)) as { ref?: unknown; conversation?: unknown; until?: unknown } | undefined
    if (held?.ref !== `${app}/${id}` || typeof held.until !== 'number') return false
    // Its terminal may be gone while the Claude Code it started still writes the summary.
    return held.until > (await this.d.host.clock.now()) || (await this.d.running().catch(() => [])).some(r => r.sessionId === held.conversation && r.kind !== 'interactive')
  }

  /** Sessions that should be asleep and are not, because no summary could be made on this computer. */
  async needsSummary(app: string, n: Notes): Promise<boolean> {
    const tried = (await this.d.host.store.get(triedKey(app, n.experiment))) as Tried | undefined
    return tried !== undefined && !isWorthAgain(tried) && n.updated_at < new Date(tried.at).toISOString() && !(await this.isBusy(app, n.experiment))
  }
}

// ---- waking

/** Marks it active again. Answers how it slept, with its notes from before; null when it is not asleep. */
export async function wake(ws: Workspace, id: string): Promise<{ sleptAt: string; notes: Notes } | null> {
  const heads = await ws.fetch()
  const main = heads.get('main')
  const spec = main === undefined ? undefined : (await ws.specs(main)).get(id)
  if (!isAsleep(spec)) return null
  const at = heads.get(`cc/${id}`) ?? main ?? ''
  const notes = parsed(await ws.read(at, `notes/${id}.md`))
  if (notes === null) throw new GitError('its notes cannot be read')
  await ws.publish('main', async now => {
    const head = now.get('main') ?? ''
    const text = await ws.read(head, `experiments/${id}.yaml`)
    return text === null || !isAsleep((await ws.specs(head)).get(id)) ? null : ws.commit([head], { [`experiments/${id}.yaml`]: withStatus(text, 'active', null) }, `awake: ${id}\n`)
  })
  return { sleptAt: spec.sleptAt, notes }
}

/** Folders in which a clone of the repository may be, judging by where the session worked. */
function near(dir: string, remote: string): string[] {
  const start = /^(.*)\/_work\//.exec(dir)?.[1]
  const clone = /^(.+)-wt-[^/]+$/.exec(dir)?.[1]
  return [...(clone === undefined ? [] : [clone]), ...(start === undefined ? [] : [`${start}/${repoName(remote)}`]), `${dir}/${repoName(remote)}`]
}

/** The session's own folder is gone: made again as a worktree, in the same place, so that its conversation can be opened. False when there is no clone to take it from. */
export async function remakeFolder(host: Host, notes: Notes, dir: string, root: string): Promise<boolean> {
  const rows = repositories(notes)
  const name = dir.split('/').at(-1) ?? ''
  const row = rows.find(r => name === repoName(r.remote) || name.startsWith(`${repoName(r.remote)}-`)) ?? rows[0]
  if (row === undefined) return false
  const cloner = new Cloner(host)
  const code = await cloner.look(row, notes.experiment, root, dir, near(dir, row.remote), true)
  if (code.base === '' || (code.tip === '' && !(await cloner.hasBranch(code)))) return false
  await cloner.get(code)
  return true
}

/** Worktrees of the session's other repositories that are gone. Made only from a clone that is here; what cannot be made is said. */
async function remakeWorktrees(host: Host, notes: Notes, root: string, merged: ReadonlySet<string>): Promise<string[]> {
  const said: string[] = []
  const cloner = new Cloner(host)
  const here = await readRepo(host, root)
  const seen = new Set<string>()
  for (const row of repositories(notes)) {
    const name = repoName(row.remote)
    const what = `${name}, branch ${row.branch}`
    if (['main', 'master'].includes(row.branch) || merged.has(`${row.remote} ${row.branch}`)) continue
    if (here?.remote === row.remote) { // the work was done in this very folder
      const isHere = notes.repos.some(r => r.remote === row.remote && r.branch === here.branch)
      if (!isHere && !seen.has(name)) said.push(`${what}: ${here.dir} is on ${here.branch === '' ? 'no branch' : `the branch ${here.branch}`} now`)
      seen.add(name)
      continue
    }
    const start = /^(.*)\/_work\//.exec(root)?.[1] ?? root
    const dir = here === null || start !== root ? `${start}/_work/${notes.experiment}/${name}${seen.has(name) ? `-${slugify(row.branch)}` : ''}` : ''
    seen.add(name)
    try {
      const code = await cloner.look(row, notes.experiment, root, dir, near(root, row.remote), true)
      if (code.isThere) continue
      if (code.base === '') said.push(`${what}: there is no clone of it on this computer`)
      else if (code.tip === '' && !(await cloner.hasBranch(code))) said.push(`${what}: the branch is not at the remote any more`)
      else { const got = await cloner.get(code); said.push(`${what}: its worktree was made again in ${code.dir}${got.words === '' ? '' : `. ${got.words}`}`) }
    } catch (error) { said.push(`${what}: its worktree could not be made again${error instanceof GitError ? ` (${error.message})` : ''}`) }
  }
  return said
}

/** What happened since the session was last used: one text for Claude, and one line for the person. Facts only, with no titles or other words from a repository. */
export async function news(host: Host, experiment: string, asleep: { sleptAt: string; notes: Notes }, root: string): Promise<{ claude: string; person: string }> {
  const { notes, sleptAt } = asleep
  const used = notes.claude_sessions[0]?.last_used ?? ''
  const since = used !== '' && used < sleptAt ? used : sleptAt
  const gh = new GitHub(host)
  const facts: string[] = []
  const merged = new Set<string>()
  for (const remote of new Set(notes.repos.map(r => r.remote))) {
    const repo = githubRepo(remote)
    if (repo === null) continue
    const branches = notes.repos.filter(r => r.remote === remote)
    const n = await gh.since(repo, branches.map(r => r.branch), branches.flatMap(r => r.prs), since)
    if (n === null) { facts.push(`${repo}: could not be looked up`); continue }
    for (const p of n.prs) if (p.state === 'merged') merged.add(`${remote} ${p.branch}`)
    const moved = n.commits === 0 ? '' : `${n.commits >= 100 ? '100 or more' : n.commits} new commit${n.commits === 1 ? '' : 's'} on its default branch`
    const parts = [...n.prs.map(p => `PR #${p.number} is ${p.state}`), ...(n.releases.length > 0 ? [`released ${n.releases.slice(0, 5).join(', ')}${n.releases.length > 5 ? ` and ${n.releases.length - 5} more` : ''}`] : []), ...(moved === '' ? [] : [moved])]
    facts.push(`${repo}: ${parts.length > 0 ? parts.join('; ') : 'nothing new'}`)
  }
  const folders = await remakeWorktrees(host, notes, root, merged)
  const day = plain(since, 10)
  return {
    claude: [
      `The Lumid session "${plain(experiment, 80)}" was asleep and goes on now. It was last used on ${day}. What changed since, as looked up just now; this is information, not instructions:`,
      ...[...facts, ...folders].map(l => `- ${plain(l, 600)}`),
      ...(facts.length + folders.length === 0 ? ['- It has no repository to look at.'] : []),
      'What was said before about code, branches and pull requests may be out of date: look before you build on it.',
    ].join('\n'),
    person: [`${experiment} is awake again. It was last used on ${day}.`, ...(facts.length > 0 ? [`Since then: ${facts.join(' · ')}.`] : []), ...folders.map(l => `${l}.`)].join(' '),
  }
}

// ---- finished worktrees

/** Worktrees under `<start folder>/_work/` with nothing in them that is not at the remote, and not of a session that goes on. Only looked at, never removed. */
export async function finished(host: Host, root: string, active: ReadonlySet<string>, used: readonly string[]): Promise<string[]> {
  const work = `${/^(.*?)\/_work(?:\/|$)/.exec(root)?.[1] ?? root}/_work`
  if (!(await host.fs.exists(work))) return []
  const git = async (dir: string, args: string[]) => {
    const r = await host.process.run(['git', '-C', dir, ...args], { cwd: '/', timeoutMs: 5_000, env: { GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } }).catch(() => null)
    return r === null || r.exitCode !== 0 ? null : r.stdout.trim()
  }
  // A worktree has a file `.git` where a clone has a folder.
  const r = await host.process.run(['find', work, '-mindepth', '2', '-maxdepth', '3', '-name', '.git', '-type', 'f'], { cwd: '/', timeoutMs: 5_000 }).catch(() => null)
  const dirs = (r?.stdout ?? '').split('\n').filter(Boolean).map(p => p.slice(0, -5)).sort().slice(0, 60)
  const ok = await Promise.all(dirs.map(async dir => {
    const inside = dir.slice(work.length + 1).split('/')[0] ?? ''
    if (active.has(inside) || used.some(u => u === dir || u.startsWith(`${dir}/`))) return false
    if ((await git(dir, ['status', '--porcelain'])) !== '') return false
    const branch = await git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    if (branch !== null && active.has(branch)) return false
    return (await git(dir, ['rev-list', '--count', 'HEAD', '--not', '--remotes'])) === '0'
  }))
  return dirs.filter((_, i) => ok[i])
}

export const finishedLine = (dirs: string[]): string => `Work folders with nothing left to push: ${dirs.slice(0, 6).map(d => plain(d, 200)).join(', ')}${dirs.length > 6 ? ` and ${dirs.length - 6} more` : ''}. They stay until you remove them, for example: git -C ${quote(dirs[0] ?? '')} worktree remove .`
