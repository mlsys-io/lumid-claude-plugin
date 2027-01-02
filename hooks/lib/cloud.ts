// A session that goes on in a Lumid sandbox while this computer is off, and comes back here.
//
// Out: the person agrees, each time; the conversation is let go of; the code, the conversation and Claude's memory of the project go into
// a sandbox; and only when all of it is there does Claude start in it. Until that moment nothing here has changed, so a computer that
// sleeps or loses its network halfway still has the whole session. Back: what comes is checked, and nothing here is overwritten that was
// changed in the meantime. The conversation then stands on its own, and the code on a branch.
//
// A terminal can be gone at any moment without a word. So whoever moves a session writes down that it still does, every few seconds, and
// what it had begun is ended or finished by the next terminal once that stops.
import type { Binding } from '../../types'
import type { Api } from './api'
import { ApiError } from './api'
import type { BackRepo, Folders, Found, Repo } from './cloud_code'
import { cloneWords, Code, codeWords, count, mb, sessionFolders, SYSTEM } from './cloud_code'
import { GitError } from './git'
import type { Host } from './host'
import { KEYS } from './pack'
import type { Part, Question } from './question'
import { shortNames } from './question'
import { isUuid, plain, quote } from './refs'
import type { Job, Sandboxes } from './sandbox'
import { CHUNK, each, SandboxError } from './sandbox'
import { assertClean } from './secrets'
import { compact, readEnd } from './sleep'
import { BY_ITSELF, NOT_BY_ITSELF, Standby, standbyWords, YES } from './standby'
import type { Outcome } from './swap'

export const HOURS = 8
const KEPT = 30 * 24 * 3600 // seconds a paused sandbox is kept: the most there is
const SENDING = 45 * 60_000
const MAKING = 8 * 60_000 // the longest that a sandbox takes to be there after it was asked for
const MOST = 200 * CHUNK // 105 MB packed
const MOST_TALK = 500_000_000
const PIECE = 180_000 // one sandbox_read_file, with room to spare
const MOST_BACK = 100_000_000
export const FOLDER = '/home/user/.lumid-cloud'
const READY = '/opt/claude-code' // where the template has some versions of Claude Code
/** The template was refused, not the person: it is not known, or no server has it ready yet. Only for the common one do these count. */
const isTemplate = (error: unknown) => error instanceof SandboxError && error.code !== '' && (['no_capacity', 'burst_queue'].includes(error.code) || /template/.test(`${error.code} ${error.message}`))
export const RUNNER = `python3 -I ${FOLDER}/cloud_runner.py`
const DAY = 24 * 3_600_000
const MOST_THERE = 5
const BEAT = 10_000
const SILENT = 4 * BEAT // nobody is at it any more
const BIG_TALK = 10_000_000
const BIG_CONTEXT = 100_000
const SEND = 'Send it'
const SKIP = 'Send it, and run commands without asking'
const COMPACT = 'Compact it first'
const BRING = 'Bring it back'
const OFF = 'its hooks, MCP servers and allowed commands are off there, as .claude or .mcp.json was changed'
const ON = 'Go on in the cloud'
const TEXTS = ['conversation.gz', 'memory.json', 'workspace.json']
export const NOTE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,120}\.md$/
/** What Claude Code needs to go on. Other lines, such as the permission mode, are this machine's own business. */
const ROWS = new Set(['user', 'assistant', 'attachment', 'system', 'last-prompt'])
/** Auto mode's safety check does not run for a session that uses Claude through Lumid: Claude Code then refuses every command. The nearest that is no looser. */
const MODES: Record<string, string> = { default: 'manual', manual: 'manual', acceptEdits: 'acceptEdits', auto: 'acceptEdits', plan: 'plan', dontAsk: 'dontAsk', bypassPermissions: 'bypassPermissions' }
const MODE_WORDS: Record<string, string> = {
  manual: 'it asks before it changes files or runs commands', acceptEdits: 'it edits files by itself and asks before commands', plan: 'plan mode',
  dontAsk: 'it does not ask, and leaves out what is not allowed', bypassPermissions: 'it does NOT ask before it runs commands',
}

export type Session = { id: string; name: string; claude_session_id: string; sandbox_id: string; machine: string; ends_at: string; state: string; needs: string
  /** When a sandbox that sleeps is deleted; '' when Lumid does not say. */
  kept_until: string
  /** Something in `.claude` or `.mcp.json` was changed there, so hooks and the like are off. */
  isOff?: boolean
}

/** What this machine remembers of a session it sent. */
export type Sent = {
  id: string; sandbox: string; name: string; binding: Binding; conversation: string; file: string; size: number; sha: string
  root: string; memoryDir: string; memory: Record<string, string>
  /** The permission mode it has here, and gets back here, whatever it was in the cloud. */
  mode: string
  repos?: Repo[]
  ends?: number
  /** Claude was told to start there, and nobody has seen yet that it did. */
  unsure?: boolean
  /** It had been there before that start, so the sandbox holds work that is nowhere else. */
  isAgain?: boolean
  /** The id under which the conversation comes home when it went on here too. */
  as?: string
} & Partial<Repo> // in place of `repos`, from version 0.11.0
/** What is to be ended although nobody waits for it: tried until Lumid says it is gone. */
type Bin = { id: string; sandbox: string; after: number
  /** The conversation whose copy, which waited for this computer to go away, is over. */
  standby?: string
  /** The label of a sandbox whose id is not known yet. */
  key?: string
  /** Whoever works on it says so all the time, so it need not be waited for until `after`. */
  beats?: boolean
  conversation?: string; tops?: string[]
}
/** Parts that could not come home and stay in the sandbox: repositories by their folder, other things by their path. */
type Rest = Sent & { rest: { what: string; why: string }[] }
type Extra = { what: 'clone' | 'files'; path: string; remote: string; names: string[]; count: number; file: string; error: string }
type Back = { files: Record<string, { size: number; sha256: string }>; grown: boolean; repos: BackRepo[]; extras: Extra[]; state: { state?: string; needs?: string; why?: string }; is_changed?: boolean }
type Facts = Awaited<ReturnType<Host['session']['facts']>>
export type Parcel = Pick<Sent, 'conversation' | 'file' | 'root' | 'memoryDir' | 'mode'> & {
  repos: Found[]; workspace: Map<string, string>; binding: Binding; notes: Map<string, string>; model: string; say: string; skips: boolean; isCompacted: boolean
}
type Me = { stop: boolean; isStarting: boolean }
type Gathered = { root: string; file: string; size: number; folders: Folders; repos: Found[]; workspace: { files: Map<string, string>; kept: number }; memoryDir: string; notes: Map<string, string>; kept: number }

export type CloudDeps = {
  host: Host
  boxes: Sandboxes
  api: () => Api
  home: string
  machine: () => string
  binding: () => Binding | null
  /** '' when the person chose nothing. Throws when the question could not be shown. */
  ask: (question: Question, options: string[]) => Promise<string>
  notice: (text: string | null) => Promise<void>
  /** Saves the notes and starts an empty conversation here. False when the person went on instead. */
  leave: (sessionId: string, isStopped: () => boolean) => Promise<boolean>
  /** Opens it here again, when this terminal is still empty. */
  reopen: (sessionId: string) => Promise<boolean>
  bind: (sessionId: string, binding: Binding) => Promise<void>
  /** Leaves this conversation and opens the session, as after /lumid:sessions. */
  open: (ref: string) => void
}

class Stopped extends Error {}

const awayKey = (conversation: string) => `cloud:${conversation}`
export const binKey = (sandbox: string) => `cloud-bin:${sandbox}`
const beatKey = (what: string) => `cloud-beat:${what}`
const restKey = (ref: string) => `cloud-rest:${ref}`
const reposOf = (s: Sent): Repo[] => s.repos ?? [{ top: s.top ?? '', branch: s.branch ?? '', head: s.head ?? '', sent: s.sent ?? '' }]
/** The folder name Claude Code gives to a path. */
export const projectKey = (path: string) => path.replace(/[^A-Za-z0-9]/g, '-')

/** Every session in the cloud, and how many there can be. Lumid had room for one before it answered with a list. */
export function readSessions(v: unknown): { all: Session[]; most: number } {
  const list = (v as { sessions?: unknown } | null)?.sessions
  if (!Array.isArray(list)) { const one = readSession(v); return { all: one === null ? [] : [one], most: 1 } }
  return { all: list.map(session => readSession({ session })).filter(s => s !== null), most: MOST_THERE }
}

export function readSession(v: unknown): Session | null {
  const s = (typeof v === 'object' && v !== null ? (v as { session?: unknown }).session : null) as Record<string, unknown> | null
  if (typeof s !== 'object' || s === null || !isUuid(s.id) || !isUuid(s.claude_session_id) || typeof s.sandbox_id !== 'string' || !/^[a-z0-9]{8,64}$/.test(s.sandbox_id)) return null
  return {
    id: s.id, claude_session_id: s.claude_session_id, sandbox_id: s.sandbox_id, name: plain(s.name, 80), machine: plain(s.machine, 100),
    ends_at: plain(s.ends_at, 40), state: plain(s.state, 20), needs: plain(s.needs, 80),
    kept_until: typeof s.kept_until === 'string' && !Number.isNaN(Date.parse(s.kept_until)) ? plain(s.kept_until, 40) : '',
    ...(s.settings_off === true ? { isOff: true } : {}),
  }
}

/** How it stands there, to go after "It ". */
export function stateWords(s: Pick<Session, 'state' | 'needs' | 'isOff'>): string {
  return `${standWords(s)}${s.isOff === true ? ` (${OFF})` : ''}`
}

function standWords(s: Pick<Session, 'state' | 'needs'>): string {
  if ((s.state === 'waiting' || s.state === 'asleep') && s.needs === 'AskUserQuestion') return 'has a question for you'
  if ((s.state === 'waiting' || s.state === 'asleep') && s.needs === 'ExitPlanMode') return 'has a plan for you to agree to'
  if (s.state === 'waiting') return `waits for your permission${s.needs === '' ? '' : ` to use ${s.needs}`}`
  if (s.state === 'idle') return 'has finished what it was told'
  if (s.state === 'asleep') return s.needs === '' ? 'is done' : `waits for your permission to use ${s.needs}`
  if (s.state === 'ended') return 'has stopped'
  return 'is working'
}

/** Where it is and how it stands, to go after its name. */
export function whereWords(s: Pick<Session, 'state' | 'needs' | 'kept_until' | 'isOff'>): string {
  if (s.state !== 'asleep') return `is in the cloud, where it ${stateWords(s)}`
  return `${stateWords(s)} and sleeps in the cloud${s.kept_until === '' ? '' : `, kept until ${s.kept_until.slice(0, 10)}`}`
}

/** A word of care when what sleeps there is soon deleted; '' otherwise. */
export function soonGone(s: Pick<Session, 'state' | 'kept_until'>, now: number): string {
  const days = s.state === 'asleep' && s.kept_until !== '' ? (Date.parse(s.kept_until) - now) / DAY : 99
  return days >= 5 ? '' : `. CAREFUL: it is deleted there ${days < 1 ? 'within a day' : `in ${count(Math.floor(days), 'day', 'days')}`}, so bring it back before`
}

/** How much Claude had to read for its last answer, in tokens; 0 when that is not in the text. */
export function lastContext(tail: string): number {
  for (const line of tail.split('\n').reverse()) {
    if (!/"type":\s*"assistant"/.test(line) || !line.includes('"usage"')) continue
    try {
      const r = JSON.parse(line) as { isSidechain?: unknown; message?: { usage?: Record<string, unknown> } }
      const u = r.message?.usage
      if (r.isSidechain === true || u === undefined) continue
      return ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].reduce((n, k) => n + (typeof u[k] === 'number' ? u[k] : 0), 0)
    } catch { /* cut off */ }
  }
  return 0
}

/** The rows of a conversation that may come home, as they may come home. Throws on anything that is not such a file. `gone` holds the rows that
 *  were left out, with the row before each: a file that is taken in pieces needs it for all of them. */
export function homeRows(text: string, from: string, to: string, mode: string, gone = new Map<string, unknown>()): string {
  let out = ''
  for (const line of text.split('\n')) {
    if (line === '') continue
    let row: Record<string, unknown>
    try { row = JSON.parse(line) as Record<string, unknown> } catch { throw new SandboxError('', 'the conversation came back damaged') }
    if (typeof row !== 'object' || row === null || !ROWS.has(String(row.type)) || row.sessionId !== from) continue
    if ('permissionMode' in row) row.permissionMode = mode
    for (const link of ['parentUuid', 'logicalParentUuid', 'leafUuid']) while (typeof row[link] === 'string' && gone.has(row[link])) row[link] = gone.get(row[link])
    const message = row.message as { model?: unknown; content?: unknown } | undefined
    if (row.type === 'assistant' && typeof message?.model === 'string' && !message.model.startsWith('<') && !message.model.startsWith('claude-')) {
      // Claude Code goes on with the model of the last answer, and the account of this terminal may not have that one.
      message.model = '<synthetic>'
      // Another model's thinking carries no signature that Claude accepts, and the whole conversation would be refused for it.
      if (Array.isArray(message.content)) {
        message.content = message.content.filter((b: { type?: unknown }) => b.type !== 'thinking' && b.type !== 'redacted_thinking')
        if ((message.content as unknown[]).length === 0) { gone.set(String(row.uuid), row.parentUuid ?? null); continue }
      }
    }
    out += `${JSON.stringify({ ...row, sessionId: to, ...(row.session_id === from ? { session_id: to } : {}) })}\n`
  }
  return out
}

export class Cloud {
  private current: Me | null = null
  private lookDue = 0
  private isFirstLook = true
  private tidying: Promise<void> | null = null
  /** To be said once the conversation is open again. */
  private news = ''

  /** The conversation that the person said is to come home. */
  private agreedToBring = ''
  private readonly code: Code
  readonly standby: Standby

  constructor(private readonly d: CloudDeps) { this.code = new Code(d.host, d.home); this.standby = new Standby(d, this) }

  get isSending(): boolean { return this.current !== null }

  /** Not once Claude is being started there. */
  cancel(): void { if (this.current !== null && !this.current.isStarting) this.current.stop = true }

  takeNews(): string { const n = this.news; this.news = ''; return n }

  // ---- small helpers

  private sh(script: string, ...values: string[]): Promise<string> { return this.code.sh(script, ...values) }

  private async sha(file: string, most?: number): Promise<string> {
    const out = await this.sh('head -c "$2" "$1" | if command -v sha256sum >/dev/null; then sha256sum; else shasum -a 256; fi', file, String(most ?? Number.MAX_SAFE_INTEGER))
    return out.slice(0, 64)
  }

  /** A folder for this one job, and nothing of it left afterwards. */
  private async inFolder<T>(work: (dir: string) => Promise<T>): Promise<T> {
    const dir = `${this.d.home}/.lumid/tmp/${crypto.randomUUID()}`
    try {
      await this.sh('umask 077; mkdir -p "$1"', dir)
      return await work(dir)
    } finally { await this.sh('rm -rf "$1"', dir).catch(() => {}) }
  }

  /** A command in the sandbox, waited for however long it takes. */
  private async job(box: string, command: string, minutes: number, isStopped: () => boolean): Promise<string> {
    const { boxes, host } = this.d
    const job: Job = await boxes.start(box, command, { user: 'user' })
    const until = (await host.clock.now()) + minutes * 60_000
    for (;;) {
      if (isStopped()) throw new Stopped()
      const s = await boxes.look(box, job, 32_000)
      if (!s.isRunning) {
        if (s.exitCode !== 0) throw new SandboxError('failed', `a step in the sandbox failed: ${plain(s.tail.trim().split('\n').at(-1), 200)}`)
        return s.tail
      }
      if ((await host.clock.now()) > until) throw new SandboxError('failed', 'a step in the sandbox took too long')
      await host.clock.sleep(1_000)
    }
  }

  async status(): Promise<ReturnType<typeof readSessions>> {
    return readSessions(await this.d.api().call('GET', '/me/cloud-sessions', undefined, 5_000))
  }

  /** The one that this conversation, or this sandbox, belongs to. */
  async there(what: string): Promise<Session | null> {
    return (await this.status()).all.find(s => s.claude_session_id === what || s.sandbox_id === what) ?? null
  }

  /** For the list: where it is, how it stands, and when it is deleted. */
  async listWords(s: Session): Promise<string> {
    if (await this.isHeld(s.sandbox_id)) return 'on its way between here and the cloud'
    return `${whereWords(s).replace(/^is /, '')}${soonGone(s, await this.d.host.clock.now())}`
  }

  async sent(conversation: string): Promise<Sent | null> {
    return ((await this.d.host.store.get(awayKey(conversation))) as Sent | undefined) ?? null
  }

  /** Says all the time that somebody is at it, until the work is done. `what` is the sandbox, or its label while it has no name. */
  async beating<T>(what: () => string, work: () => Promise<T>): Promise<T> {
    const { store, clock } = this.d.host
    let isOver = false
    const said = new Set<string>()
    const beat = async () => { said.add(what()); await store.set(beatKey(what()), await clock.now()) }
    await beat()
    const going = (async () => {
      for (;;) {
        await clock.sleep(BEAT)
        if (isOver) return
        await beat().catch(() => {})
      }
    })()
    going.catch(() => {})
    try { return await work() } finally {
      isOver = true
      said.add(what())
      for (const key of said) await store.delete(beatKey(key)).catch(() => {})
    }
  }

  async isHeld(what: string): Promise<boolean> {
    const at = await this.d.host.store.get(beatKey(what))
    return typeof at === 'number' && Math.abs((await this.d.host.clock.now()) - at) < SILENT
  }

  // ---- what is to go

  /** Claude's memory of the project. Notes that look like they hold a key stay here. */
  private async memory(dir: string): Promise<{ notes: Map<string, string>; kept: number }> {
    const { host } = this.d
    const notes = new Map<string, string>()
    let kept = 0
    if (!(await host.fs.exists(dir))) return { notes, kept }
    const names = (await this.sh('find "$1" -maxdepth 1 -type f -name "*.md" -size -1024k', dir)).split('\n').map(p => p.slice(dir.length + 1)).filter(n => NOTE.test(n))
    for (const name of names.slice(0, 1_000)) {
      const text = await host.fs.read(`${dir}/${name}`)
      try { assertClean(text, { entropy: false }); notes.set(name, text) } catch { kept++ }
    }
    return { notes, kept }
  }

  /** Which model answers there. Lumid gives real Claude models to its admins only: for others it refuses Opus and Fable, and lets
   *  DeepSeek answer what is asked of Sonnet or Haiku. So theirs is asked for as Sonnet, and the person is told who answers. */
  private async modelThere(here: string): Promise<{ model: string; words: Part }> {
    const said = (await this.d.api().call('GET', '/user').catch(() => null)) as { data?: { role?: unknown } } | null
    const role = said?.data?.role
    const line = (full: string, short: string): Part => ({ rank: 10, full: `Who answers there: ${full}.`, short: `Who answers there: ${short}.` })
    if (role === 'admin' || role === 'super_admin') return { model: here, words: `Who answers there: ${here === '' ? 'the usual Claude model' : `${here}, as here`}.` }
    if (role === 'user') return { model: 'sonnet', words: line('DeepSeek, an open model that Lumid runs, not Claude. Lumid gives real Claude models to its admins only. Expect it to be slower, and weaker at hard work', 'DeepSeek, not Claude. Slower, and weaker at hard work') }
    return { model: here, words: line('Lumid did not say which. Unless you are a Lumid admin, it is DeepSeek, an open model that Lumid runs, not Claude', 'Lumid did not say. Unless you are its admin, DeepSeek, not Claude') }
  }

  /** The model, as the end of the conversation's file has it, and whether the conversation is long enough to be summed up first. */
  private async ending(file: string, size: number): Promise<{ model: string; isLong: boolean }> {
    const from = Math.max(0, size - 3_000_000)
    const text = new TextDecoder().decode(Uint8Array.from(atob(await this.d.host.fs.readBytes(file, from, size - from)), c => c.charCodeAt(0)))
    return {
      model: [...text.matchAll(/"model":"(claude-[a-z0-9.-]{3,60})"/g)].at(-1)?.[1] ?? '',
      isLong: (size > BIG_TALK || lastContext(text) > BIG_CONTEXT) && (await readEnd(this.d.host, file)).summary === null,
    }
  }

  // ---- out

  /** `/lumid:sessions send [what to do]`: looks, says what would go, and asks. */
  async send(words: string): Promise<string> {
    const { d } = this
    const { host } = d
    const binding = d.binding()
    if (this.current !== null) return 'A session is being sent already.'
    if (binding === null && words === '') return 'Only a Lumid session can go to the cloud. Make this conversation one with /lumid:new <title>.'
    const facts = await host.session.facts()
    if (facts.isRemote) return 'This session already runs on another machine.'
    if (facts.rules.length > 0) return `Your organization has data rules for this session (${facts.rules.map(r => plain(r, 40)).join(', ')}), so it stays on this machine.`
    let there: Awaited<ReturnType<Cloud['status']>>
    try { there = await this.status() } catch (error) {
      if (error instanceof ApiError && error.status === 404) return 'This Lumid server has no cloud sessions.'
      throw error
    }
    // Words typed in an empty terminal are for a session that is there already; so are words in a copy of it that is open here. This machine
    // can know one that Lumid does not list, when it was to go on there and that failed.
    for (const x of there.all) await this.find(x.claude_session_id).catch(() => null)
    const known = (await Promise.all((await host.store.keys()).filter(k => k.startsWith('cloud:')).map(k => host.store.get(k) as Promise<Sent | undefined>))).filter(s => s !== undefined)
    const mine = known.filter(s => binding === null || binding.ref === s.binding.ref)
    const [one] = mine
    if (one !== undefined && mine.length === 1) return this.askToGoOn(one, there.all.find(x => x.sandbox_id === one.sandbox) ?? null, words, facts)
    if (mine.length > 1) return `More than one session is in the cloud: ${mine.map(s => s.name).join(', ')}. Open the one you mean, for example /lumid:sessions ${one?.name}, and choose "${ON}".`
    if (there.all.length >= there.most) {
      const names = there.all.map(x => x.name).join(', ')
      return there.most === 1 ? `${names} is in the cloud already, and only one can be there at a time. Bring it back first: /lumid:sessions ${names}. To let it go on there: /clear, then /lumid:sessions send <what to do>`
        : `${there.all.length} sessions are in the cloud already, which is the most: ${names}. Bring one back first, for example: /lumid:sessions ${there.all[0]?.name}`
    }
    if (binding === null) return 'Only a Lumid session can go to the cloud. Make this conversation one with /lumid:new <title>.'
    if ((await host.store.get(restKey(binding.ref))) !== undefined) return `Some of ${binding.experiment} is still in the cloud from the last time. Get it first: /lumid:sessions ${binding.experiment}`

    const conversation = await host.session.id()
    const g = await this.gather(conversation, binding)
    if ('no' in g) return g.no
    const { root, file, size, folders, repos, workspace, memoryDir, notes, kept } = g
    const { model: here, isLong } = await this.ending(file, size)
    const { model, words: who } = await this.modelThere(here)
    // One that is not known here is taken as the strictest.
    const mode = MODES[facts.mode] ?? 'manual'
    const keys = Number((await this.sh('grep -a -c -E -e "$2" -- "$1" || test $? = 1', file, KEYS)).trim()) || 0
    const say = words === '' ? 'Continue with the next steps.' : words

    const terms = this.terms(mode, facts, who)
    const stand = await this.standby.of(conversation)
    // Not offered by a Lumid that does not know it. Agreed once, it can be stopped, and agreed again when a new file may hold a secret.
    const byItself = stand !== null && stand.held.length === 0 ? NOT_BY_ITSELF : await this.standby.list().then(l => (l === null ? '' : BY_ITSELF), () => '')
    const wanted = [...terms.choices, ...(isLong ? [COMPACT] : []), ...(byItself === '' ? [] : [byItself])]
    const choices = wanted.length < 4 ? [...wanted, 'Cancel'] : wanted // a dialog has room for four
    const what: Part[] = [
      { rank: 4, full: `  The whole conversation (${mb(size)}): what you and Claude wrote, and the files and command output that Claude read.${keys > 0 ? ` CAREFUL: ${count(keys, 'place', 'places')} in it look like a key or password.` : ''}`,
        short: `  The whole conversation (${mb(size)}), with what Claude read.${keys > 0 ? ` CAREFUL: ${count(keys, 'place', 'places')} in it look like a key or password.` : ''}` },
      ...codeWords(repos, root, folders, workspace),
      `  Claude's memory of this project: ${count(notes.size, 'note', 'notes')}${kept > 0 ? `; ${kept} more that look like holding a key stay here` : ''}.`,
      { rank: 5, full: 'Your logins, settings, MCP servers and background commands stay here. Claude there cannot push to GitHub.', short: 'Your logins and settings stay here. Claude there cannot push.' },
    ]
    const answer = await d.ask([
      head('Move', binding.experiment, ' to the cloud', say),
      'These leave this computer:',
      ...what,
      ...terms.lines,
      ...(isLong ? [{ rank: 8, full: `This conversation is long. With "${COMPACT}", Claude goes on there from a summary that is made here first. That uses less, and it remembers less. The whole conversation still goes along.`,
        short: `"${COMPACT}": Claude there goes on from a summary. The whole conversation still goes along.` }] : []),
      ...(byItself === BY_ITSELF ? [`"${BY_ITSELF}" moves nothing now, and asks you first.`] : byItself === '' ? [] : ['It goes on there by itself when this computer is gone, as you chose before.']),
      ...(choices.includes('Cancel') ? [] : ['Press Esc to leave everything as it is.']),
    ], choices)
    if (answer === NOT_BY_ITSELF) { await this.standby.end(conversation); return `${binding.experiment} does not go on by itself any more. Its copy in the cloud is deleted.` }
    if (answer === BY_ITSELF) {
      const { lines } = this.terms(mode, { ...facts, canSkip: false }, who)
      const agreed = await d.ask(standbyWords(binding.experiment, what, lines), [YES, 'Cancel'])
      if (agreed === 'Cancel' && await this.standby.end(conversation)) return `Nothing was sent, and ${binding.experiment} does not go on by itself any more. Its copy in the cloud is deleted.`
      if (agreed !== YES) return 'Nothing was sent.'
      await this.standby.agree({ ...g, workspace: workspace.files, conversation, binding, model, mode, say, skips: false, isCompacted: false })
      return `From now on ${binding.experiment} goes on in the cloud by itself when this computer is gone. The first copy is made now; you can go on working.`
    }
    if (!terms.choices.includes(answer) && !(isLong && answer === COMPACT)) return 'Nothing was sent.'
    const skips = answer === SKIP
    const parcel: Parcel = { repos, workspace: workspace.files, conversation, file, root, memoryDir, mode, model, binding, notes, say, skips, isCompacted: answer === COMPACT }
    this.current = { stop: false, isStarting: false }
    host.clock.after(200, () => void this.transfer(parcel)) // this command must end before the conversation can be left
    return `Sending ${binding.experiment} to the cloud${skips ? ', where Claude runs commands without asking' : ''}. Leave this computer on until it says that it arrived.`
  }

  /** Everything of this conversation that would go, as it is now. */
  async gather(conversation: string, binding: Binding): Promise<Gathered | { no: string }> {
    const { host } = this.d
    const root = await host.session.root()
    const file = await host.session.transcriptPath()
    if (file === '' || !(await host.fs.exists(file))) return { no: 'Nothing was said in this conversation yet, so there is nothing to go on with.' }
    const { size } = await host.fs.stat(file)
    if (size > MOST_TALK) return { no: `The conversation is ${mb(size)}; ${mb(MOST_TALK)} is the most that can be sent.` }
    const top = (await this.code.git(root, ['rev-parse', '--show-toplevel'], { fine: 128 })).trim()
    if (top === '' && SYSTEM.test(root)) return { no: `${root} cannot have the same place in a sandbox, so a session of this folder cannot go.` }
    const folders = await sessionFolders(host, conversation, binding.experiment, root)
    const repos = await this.code.look([...(top === '' ? [] : [root]), ...folders.dirs])
    const workspace = top === '' ? await this.code.workspace(root) : { files: new Map<string, string>(), kept: 0 }
    const own = repos.find(r => r.top === top)
    const memoryDir = `${file.replace(/\/[^/]+\/[^/]+$/, '')}/${projectKey(own === undefined ? root : own.common.endsWith('/.git') ? own.common.slice(0, -5) : own.top)}/memory`
    return { root, file, size, folders, repos, workspace, memoryDir, ...await this.memory(memoryDir) }
  }

  /** What holds for every start there, and what can be answered. */
  private terms(mode: string, facts: Facts, who: Part): { lines: Part[]; choices: string[] } {
    const canSkip = facts.canSkip && mode !== 'bypassPermissions'
    return {
      lines: [
        who,
        `Permissions there: ${MODE_WORDS[mode]}${facts.mode === 'auto' ? ' (auto mode does not work there)' : MODES[facts.mode] === undefined ? '' : ', as here'}. When it has a question, it waits for you.`,
        ...(canSkip ? [{ rank: 9, full: `  With "${SKIP}", Claude there changes files and runs every command by itself, and nobody checks them first. It has your code, this conversation and the internet, but none of your logins. That counts for this time only.`,
          short: `  "${SKIP}": nobody checks first what it changes or runs. It has your code, this conversation and the internet, but none of your logins. This time only.` }] : []),
        { rank: 7, full: 'Lumid keeps a record of what runs there and of what Claude is asked and answers, for 30 days unless you changed that. You and Lumid\'s admins can read it.',
          short: 'Lumid records what runs and is said there, usually for 30 days. You and its admins can read it.' },
        { rank: 6, full: `It uses your Lumid credit for the sandbox, and your model use on Lumid.${facts.isKnown ? '' : ' Claude Code cannot tell whether your organization has data rules, so make sure that you may send this.'}`,
          short: `It uses your Lumid credit.${facts.isKnown ? '' : ' Make sure that your organization lets you send this.'}` },
      ],
      choices: canSkip ? [SEND, SKIP] : [SEND],
    }
  }

  private async transfer(p: Parcel): Promise<void> {
    const { d } = this
    const { host } = d
    const me = this.current ?? { stop: false, isStarting: false }
    const name = p.binding.experiment
    const isStopped = () => me.stop
    const key = crypto.randomUUID()
    let box = ''
    let hasLeft = false
    try {
      await d.notice(`Sending ${name} to the cloud`)
      await this.beating(() => box || key, async () => {
        // The sandbox gets ready while this side packs. Its own end is near, in case nobody is left to end it.
        const ready = this.ready(p, key, isStopped, id => { box = id })
        ready.catch(() => { me.stop = true })
        try {
          hasLeft = await d.leave(p.conversation, isStopped)
          if (!hasLeft) throw new Stopped()
          if (p.isCompacted) {
            await d.notice(`Summing up ${name} before it goes`)
            await compact(host, p.conversation, p.root, p.file).catch(() => { throw new GitError('the conversation could not be summed up') })
            if (isStopped()) throw new Stopped()
            await d.notice(`Sending ${name} to the cloud`)
          }
          const { sent, job } = await this.inFolder(async dir => {
            const [talk, code] = await Promise.all([this.packTalk(p.file, dir), this.code.pack(p.repos, p.conversation, dir), this.packTexts(p, dir)])
            await ready
            const files = [...TEXTS, ...code]
            await this.upload(box, dir, files, isStopped)
            return this.setUp(p, box, talk, files, isStopped)
          })
          await this.launch(sent, job, me)
        } catch (error) { await ready.catch(first => { if (!(first instanceof Stopped)) throw first }); throw error }
      })
      host.log(`${name} goes on in the cloud, for up to ${HOURS} hours. You can turn this computer off. Bring it back with /lumid:sessions ${name}`)
    } catch (error) {
      const isGone = box === '' || await d.boxes.kill(box).then(() => true, () => false)
      const words = said(error)
      if (isGone || !me.isStarting) {
        // Claude does not run there, so the session is here as before. What could not be ended yet is in the bin.
        if (box !== '') await this.forget(p.conversation, box)
        await this.code.forget(p.repos.map(r => r.top), p.conversation)
        const isBack = !hasLeft || await d.reopen(p.conversation).catch(() => false)
        host.log(`${words} ${name} was not sent${isBack ? ', and nothing here has changed.' : `. Open it with /lumid:sessions ${name}`}`)
      } else {
        host.log(`${words} ${name} may have started in the cloud all the same, so it was not opened here. When Lumid answers again: /lumid:sessions ${name}`)
      }
    } finally {
      this.current = null
      await d.notice(null).catch(() => {})
    }
  }

  // ---- a copy that waits, in which nothing is started

  /** The first one, in a sandbox of its own. */
  async copyOut(p: Parcel, key: string, isStopped: () => boolean, made: (id: string) => void): Promise<Sent> {
    let box = ''
    await this.ready(p, key, isStopped, id => { box = id; made(id) })
    return this.inFolder(async dir => {
      const [talk, code] = await Promise.all([this.packTalk(p.file, dir), this.code.pack(p.repos, p.conversation, dir), this.packTexts(p, dir)])
      const files = [...TEXTS, ...code]
      await this.upload(box, dir, files, isStopped)
      return (await this.setUp(p, box, talk, files, isStopped)).sent
    })
  }

  /** What changed since `last`, or everything again when that is null. The sandbox looks at all of it first, and then puts it in place at once. */
  async copyChanges(p: Parcel, box: string, last: Sent | null, isStopped: () => boolean, next: (sent: Sent) => Promise<void>): Promise<Sent> {
    const { boxes, host } = this.d
    return this.inFolder(async dir => {
      const was = last !== null && (await this.sha(p.file, last.size)) === last.sha ? last.size : 0
      const [talk, code] = await Promise.all([this.packTalk(p.file, dir, was), this.code.packChanges(p.repos, p.conversation, dir, last?.repos ?? []), this.packTexts(p, dir)])
      const files = [...TEXTS, ...code]
      const { sent, job } = await this.note(p, box, talk)
      if ((sent.repos ?? []).some(r => !last?.repos?.some(l => l.top === r.top))) await this.places(box, p)
      await boxes.run(box, `cd ${FOLDER} && rm -rf up next && mkdir next`)
      await this.upload(box, dir, files, isStopped)
      await boxes.write(box, `${FOLDER}/next/job.json`, JSON.stringify({ ...job, id: '', ends: 0, from: was }), { mode: '0600' })
      await boxes.write(box, `${FOLDER}/next/home.json`, base64(JSON.stringify(sent)), { isBase64: true, mode: '0600' })
      await next(sent)
      await this.job(box, `set -e; umask 077; cd ${FOLDER}; for f in ${files.join(' ')}; do cat up/$f.* > next/$f; done; rm -rf up; ${RUNNER} sync`, 10, isStopped)
      await host.store.set(beatKey(box), await host.clock.now())
      return sent
    })
  }

  /** Before Lumid hears of this copy: whoever finds it unfinished ends it there too, unless the person still wants one. */
  async copyBin(box: string, p: Parcel): Promise<Bin> {
    const { store } = this.d.host
    const bin: Bin = { id: '', after: 0, ...((await store.get(binKey(box))) as Bin | undefined), sandbox: box, standby: p.conversation, conversation: p.conversation, tops: p.repos.map(r => r.top) }
    await store.set(binKey(box), bin)
    return bin
  }

  async forgetBox(box: string, p: Parcel): Promise<void> { await this.empty(await this.copyBin(box, p)) }

  /** The person said that the one in the cloud goes on, so nobody asks again. */
  bringNow(conversation: string, ref: string): void { this.agreedToBring = conversation; this.d.open(ref) }

  private async packTexts(p: Parcel, dir: string): Promise<void> {
    for (const [file, texts] of Object.entries({ memory: p.notes, workspace: p.workspace })) await this.d.host.fs.write(`${dir}/${file}.json`, JSON.stringify(Object.fromEntries([...texts].map(([n, t]) => [n, base64(t)]))))
  }

  private async ready(p: Parcel, key: string, isStopped: () => boolean, made: (id: string) => void): Promise<void> {
    const { boxes, host } = this.d
    if (isStopped()) throw new Stopped()
    const bin = { id: '', sandbox: '', after: (await host.clock.now()) + SENDING, key, beats: true, conversation: p.conversation, tops: p.repos.map(r => r.top) } satisfies Bin
    await host.store.set(binKey(key), bin)
    const make = (template: string, again: string) => boxes.create({
      template, isDocker: false, size: 'c2m4', seconds: SENDING / 1000, keep: KEPT, key: again,
      metadata: { made_by: 'lumid-plugin', cloud_session: p.binding.experiment, cloud_key: key },
    })
    // The first has Claude Code in it. A refusal comes before anything is made.
    const box = await make('claude-code', key).catch(error => {
      if (isTemplate(error)) return make('common', crypto.randomUUID())
      throw error
    })
    await host.store.set(beatKey(box), await host.clock.now())
    await host.store.set(binKey(box), { ...bin, sandbox: box } satisfies Bin)
    made(box)
    await host.store.delete(binKey(key))
    if (isStopped()) throw new Stopped()
    const exe = (await host.claude()) ?? 'claude'
    const version = /^\d+\.\d+\.\d+/.exec((await host.process.run([exe, '--version'], { cwd: '/', timeoutMs: 10_000 }).catch(() => null))?.stdout ?? '')?.[0]
    const get = (v: string) => `npm install -g --prefix ${FOLDER}/claude --no-audit --no-fund @anthropic-ai/claude-code@${v}`
    await this.putRunner(box)
    await this.places(box, p)
    await this.job(box, version === undefined ? get('latest') : `if [ -x ${READY}/${version}/claude ]; then mkdir -p ${FOLDER}/claude/bin && ln -sf ${READY}/${version}/claude ${FOLDER}/claude/bin/claude; else ${get(version)} || ${get('latest')}; fi`, 10, isStopped)
  }

  private async places(box: string, p: Parcel): Promise<void> {
    // The code lies at the same paths as here, so that the paths in the conversation are right. Folders between the start folder and a
    // repository belong to Claude too, or it could not make another one there.
    const places = new Set([p.root, ...p.repos.flatMap(r => {
      const parts = r.top.startsWith(`${p.root}/`) ? r.top.slice(p.root.length + 1).split('/') : []
      return [r.top, ...parts.map((_, i) => `${p.root}/${parts.slice(0, i + 1).join('/')}`)]
    })])
    const list = [...places].map(sure).join(' ')
    await this.d.boxes.run(box, `mkdir -p ${list} && chown user: ${list}`, 'root')
  }

  async putRunner(box: string): Promise<void> {
    const { boxes, host } = this.d
    for (const name of ['cloud_talk.py', 'cloud_runner.py']) await boxes.write(box, `${FOLDER}/${name}`, await host.fs.read(`${host.pluginRoot}/hooks/${name}`))
  }

  /** `from`: how much of it is there already. */
  private async packTalk(file: string, dir: string, from = 0): Promise<{ size: number; sha: string }> {
    const { fs, clock } = this.d.host
    // Claude Code may still be writing the last of it.
    for (let last = -1, i = 0; i < 10; i++) {
      const { size } = await fs.stat(file)
      if (size === last) break
      last = size
      await clock.sleep(500)
    }
    const copy = `${dir}/conversation`
    await this.sh('cp "$1" "$2"', file, copy)
    const facts = { size: (await fs.stat(copy)).size, sha: await this.sha(copy) }
    await this.sh('tail -c "+$2" "$1" | gzip > "$1.gz" && rm "$1"', copy, String(from + 1))
    return facts
  }

  private async upload(box: string, dir: string, files: readonly string[], isStopped: () => boolean): Promise<void> {
    const { boxes, host } = this.d
    const parts: { name: string; at: number }[] = []
    let total = 0
    for (const name of files) {
      const { size } = await host.fs.stat(`${dir}/${name}`)
      total += size
      for (let at = 0; at < size; at += CHUNK) parts.push({ name, at })
    }
    if (total > MOST) throw new GitError(`the session is ${mb(total)} packed; ${mb(MOST)} is the most that can be sent`)
    await each(parts, 4, async ({ name, at }) => {
      if (isStopped()) throw new Stopped()
      await boxes.upload(box, `${FOLDER}/up/${name}.${String(at / CHUNK).padStart(4, '0')}`, await host.fs.readBytes(`${dir}/${name}`, at, CHUNK))
    })
  }

  /** What this machine keeps of it, and what the sandbox is to do. */
  private async note(p: Parcel, box: string, talk: { size: number; sha: string }): Promise<{ sent: Sent; job: object }> {
    const { d } = this
    const repos = p.repos.map(({ top, branch, head, sent }) => ({ top, branch, head, sent }))
    const own = repos.find(r => p.root === r.top || p.root.startsWith(`${r.top}/`))
    const job = {
      repos, root: p.root, project: projectKey(p.root), memory: projectKey(own?.top ?? p.root), conversation: p.conversation,
      size: talk.size, sha256: talk.sha, mode: p.skips ? 'bypassPermissions' : p.mode, model: p.model, say: p.say, lumid: d.api().base, claude: `${d.api().base}/claude`,
    }
    const memory: Record<string, string> = {}
    for (const [n, t] of p.notes) memory[n] = await digest(t)
    const sent: Sent = {
      id: '', sandbox: box, name: p.binding.experiment, binding: p.binding, conversation: p.conversation, file: p.file, size: talk.size, sha: talk.sha,
      root: p.root, repos, memoryDir: p.memoryDir, memory, mode: p.mode,
    }
    return { sent, job }
  }

  /** Everything in its place there, ready for a start. */
  private async setUp(p: Parcel, box: string, talk: { size: number; sha: string }, files: readonly string[], isStopped: () => boolean): Promise<{ sent: Sent; job: object }> {
    const { d } = this
    if (isStopped()) throw new Stopped()
    const { sent, job } = await this.note(p, box, talk)
    await d.boxes.write(box, `${FOLDER}/job.json`, JSON.stringify({ ...job, id: '', ends: 0 }), { mode: '0600' })
    await d.boxes.write(box, `${FOLDER}/home.json`, base64(JSON.stringify(sent)), { isBase64: true, mode: '0600' })
    await this.job(box, `set -e; umask 077; cd ${FOLDER}; mkdir -p in; for f in ${files.join(' ')}; do cat up/$f.* > in/$f; done; rm -rf up; ${RUNNER} setup`, 10, isStopped)
    return { sent, job }
  }

  /** Has Claude go on there. From here on it may run, so this machine remembers it first. */
  private async launch(s: Sent, job: object, me: Me): Promise<void> {
    const { d } = this
    const { boxes, host } = d
    const box = s.sandbox
    if (me.stop) throw new Stopped()
    const made = await d.api().call('POST', '/me/cloud-sessions', { sandbox_id: box, claude_session_id: s.conversation, ref: s.binding.ref, name: s.name, machine: d.machine() }, 20_000)
    const session = readSession(made)
    const token = (made as { token?: unknown }).token
    if (session === null || typeof token !== 'string' || !/^lm_[A-Za-z0-9_-]{20,200}$/.test(token)) throw new SandboxError('', 'Lumid did not answer in the expected form')
    const ends = Date.parse(session.ends_at) || (await host.clock.now()) + HOURS * 3_600_000
    const sent: Sent = { ...s, id: session.id, ends }
    if (s.isAgain) await host.store.set(awayKey(s.conversation), sent)
    await boxes.write(box, `${FOLDER}/job.json`, JSON.stringify({ ...job, id: session.id, ends: Math.floor(ends / 1000) }), { mode: '0600' })
    await boxes.write(box, `${FOLDER}/token`, token, { mode: '0600' })
    if (me.stop) throw new Stopped()
    me.isStarting = true
    await host.store.set(awayKey(s.conversation), { ...sent, unsure: true } satisfies Sent)
    await host.store.delete(binKey(box))
    await boxes.start(box, `exec ${RUNNER} run`, { user: 'user' })
    for (let i = 0; i < 40; i++) {
      const now = await this.stateThere(box)
      if (now.state === 'ended') throw new SandboxError('failed', `Claude stopped there at once (${plain(now.why, 200)})`)
      if (now.state !== undefined && now.state !== 'ready' && (i > 3 || now.state !== 'busy')) {
        // Only now the long time: a sandbox in which nothing was started goes to sleep soon.
        await this.seen(sent)
        return
      }
      await host.clock.sleep(1_000)
    }
    throw new SandboxError('failed', 'Claude did not start there')
  }

  private async stateThere(box: string): Promise<Back['state']> {
    return JSON.parse((await this.d.boxes.run(box, `cat ${FOLDER}/state.json 2>/dev/null || echo {}`)) || '{}') as Back['state']
  }

  /** Claude was seen there, so the sandbox runs until its time is up. */
  private async seen(s: Sent): Promise<void> {
    const { boxes, host } = this.d
    await boxes.setTimeout(s.sandbox, Math.max(600, Math.floor(((s.ends ?? 0) - (await host.clock.now())) / 1000)))
    const { unsure: _, ...sure } = s
    await host.store.set(awayKey(s.conversation), sure)
  }

  // ---- once more, without coming home

  private async askToGoOn(s: Sent, there: Session | null, words: string, facts: Facts): Promise<string> {
    const { host } = this.d
    if (s.unsure || await this.isHeld(s.sandbox)) return MOVING
    if (there !== null && ['busy', 'starting'].includes(there.state)) return `${s.name} is working in the cloud already. To tell it something else, bring it back first: /lumid:sessions ${s.name}`
    const agreed = await this.agreeToGoOn(s, words, facts)
    if (agreed === null) return 'Nothing was started.'
    host.clock.after(200, () => void this.goOn(s, agreed))
    return `${s.name} goes on in the cloud${agreed.skips ? ', where Claude runs commands without asking' : ''}. Leave this computer on until it says that Claude works there.`
  }

  private async agreeToGoOn(s: Sent, words: string, facts: Facts): Promise<{ say: string; model: string; skips: boolean } | null> {
    const { model, words: who } = await this.modelThere('')
    const say = words === '' ? 'Continue with the next steps.' : words
    const terms = this.terms(s.mode, { ...facts, mode: s.mode }, who)
    const answer = await this.d.ask([
      head('Let', s.name, ' go on in the cloud', say),
      'Only these words leave this computer. The conversation and the code are there already, as Claude left them. What you changed here in the meantime stays here.',
      ...terms.lines,
    ], [...terms.choices, 'Cancel'])
    return terms.choices.includes(answer) ? { say, model, skips: answer === SKIP } : null
  }

  /** A new token and a new record for the same sandbox. Whatever goes wrong, what is there stays there, and this machine still knows it. */
  private async goOn(s: Sent, o: { say: string; model: string; skips: boolean }): Promise<boolean> {
    const { d } = this
    const { boxes, host } = d
    const me: Me = { stop: false, isStarting: false }
    const box = s.sandbox
    this.current = me
    try {
      await d.notice(`Starting ${s.name} in the cloud`)
      await this.beating(() => box, async () => {
        await this.awaken(box)
        await this.putRunner(box)
        await this.job(box, `${RUNNER} stop && ${RUNNER} again`, 3, () => me.stop)
        const job = JSON.parse(utf8(await boxes.read(box, `${FOLDER}/job.json`))) as { model?: string }
        const { all, most } = await this.status()
        const there = all.find(x => x.sandbox_id === box)
        if (there === undefined && all.length >= most) throw new SandboxError('', `${all.map(x => x.name).join(', ')} ${all.length === 1 ? 'is' : 'are'} in the cloud now, and there is no room for one more`)
        const before: Sent = { ...s, id: '', isAgain: true }
        await host.store.set(awayKey(s.conversation), before)
        if (there !== undefined) await this.endRecord(there.id)
        await this.launch(before, { ...job, lumid: d.api().base, claude: `${d.api().base}/claude`, say: o.say, model: o.model || job.model, mode: o.skips ? 'bypassPermissions' : s.mode }, me)
      })
      host.log(`${s.name} goes on in the cloud, for up to ${HOURS} hours. You can turn this computer off. Bring it back with /lumid:sessions ${s.name}`)
      return true
    } catch (error) {
      if (!me.isStarting) await this.restAgain(s.conversation)
      host.log(`${said(error)} ${me.isStarting ? `${s.name} may have gone on in the cloud all the same` : `${s.name} did not go on. It is in the cloud as it was`}, and nothing is lost: /lumid:sessions ${s.name}`)
      return false
    } finally {
      this.current = null
      await d.notice(null).catch(() => {})
    }
  }

  /** One that was not started again sleeps on, with all that is in it. */
  private async restAgain(conversation: string): Promise<void> {
    const { boxes, host } = this.d
    const s = await this.sent(conversation)
    if (s === null) return
    const id = s.id || (await this.there(s.sandbox).catch(() => null))?.id || ''
    if (s.isAgain && id !== '') await this.endRecord(id).catch(() => host.store.set(binKey(id), { id, sandbox: '', after: 0 } satisfies Bin))
    const { unsure: _, ...rest } = s
    await host.store.set(awayKey(conversation), { ...rest, id: s.isAgain ? '' : s.id })
    await boxes.setTimeout(s.sandbox, 60).catch(() => {})
  }

  async awaken(box: string, seconds = SENDING / 1000): Promise<void> {
    const { boxes } = this.d
    const state = await boxes.state(box)
    if (state === 'gone') throw new SandboxError('', 'its sandbox is gone')
    if (state === 'paused') await boxes.resume(box, seconds)
    else await boxes.setTimeout(box, seconds)
  }

  // ---- what a terminal left behind that is gone

  /** Ends what nobody works on any more, and finds out about a start that nobody saw the end of. */
  tidy(): Promise<void> {
    this.tidying ??= this.tidyNow().finally(() => { this.tidying = null })
    return this.tidying
  }

  private async tidyNow(): Promise<void> {
    const { host } = this.d
    const now = await host.clock.now()
    for (const key of await host.store.keys()) {
      if (key.startsWith('cloud-bin:')) {
        const bin = (await host.store.get(key)) as Bin | undefined
        if (bin !== undefined && (bin.after < now || (bin.beats === true && !(await this.isHeld(bin.sandbox || bin.key || ''))))) await this.empty(bin).catch(() => {})
      } else if (key.startsWith('cloud:')) {
        const s = (await host.store.get(key)) as Sent | undefined
        if (s?.unsure === true) await this.settle(s).catch(() => {})
      }
    }
  }

  /** Claude was told to start there, and then this computer heard no more. Did it? */
  private async settle(s: Sent): Promise<void> {
    const { boxes, host } = this.d
    const held = await host.store.held(beatKey(s.sandbox))
    if (await this.isHeld(s.sandbox) || !(await host.store.claim(beatKey(s.sandbox), await host.clock.now(), held.version))) return
    try {
      const state = await boxes.state(s.sandbox)
      if (state === 'paused') await boxes.resume(s.sandbox, 600)
      const isStarted = state !== 'gone' && !['ready', undefined].includes((await this.stateThere(s.sandbox)).state)
      if (isStarted) { await this.seen(s); return }
      if (s.isAgain && state !== 'gone') {
        await this.restAgain(s.conversation)
        host.log(`${s.name} did not go on in the cloud, because this computer went away first. It is there as it was: /lumid:sessions ${s.name}`)
        return
      }
      if (s.isAgain) return // what was there is gone, and the person is told when they open it
      await this.code.forget(reposOf(s).map(r => r.top), s.conversation)
      await this.forget(s.conversation, s.sandbox)
      host.log(`${s.name} had not started in the cloud yet when this computer went away. It is here as before: /lumid:sessions ${s.name}`)
    } finally { await host.store.delete(beatKey(s.sandbox)) }
  }

  /** What this machine knows of it. When that was lost, Lumid's record and a note in the sandbox tell it again, and each part of that note is
   *  checked against what is here: Claude could have changed it there. */
  async find(conversation: string): Promise<Sent | null> {
    const known = await this.sent(conversation)
    if (known !== null) return known
    const { boxes, host, machine } = this.d
    const there = await this.there(conversation)
    if (there === null || there.machine !== machine() || (await host.store.get(binKey(there.sandbox_id))) !== undefined) return null
    const own = await this.standby.claim(there)
    if (own !== null) { await host.store.set(awayKey(conversation), own); return own }
    const box = there.sandbox_id
    const state = await boxes.state(box)
    if (state === 'gone') return null
    if (state === 'paused') await boxes.resume(box, 600)
    let s: Sent
    try { s = JSON.parse(utf8(await boxes.read(box, `${FOLDER}/home.json`))) as Sent } catch { return null }
    const projects = (await host.session.transcriptPath()).replace(/\/[^/]+\/[^/]+$/, '')
    const b = s.binding as Partial<Binding> | undefined
    const isText = (...v: unknown[]) => v.every(x => typeof x === 'string')
    if (!isText(s.root, s.sha) || !Number.isInteger(s.size) || !Array.isArray(s.repos) || !s.repos.every(r => isText(r?.top, r?.branch, r?.head, r?.sent)) || b === undefined || !isText(b.ref, b.app, b.experiment, b.workflow, b.cloneUrl)) return null
    const file = `${projects}/${projectKey(s.root)}/${conversation}.jsonl`
    const held = (await host.store.get(`bind:${conversation}`)) as Binding | undefined
    if (!(await host.fs.exists(file)) || held === undefined) return null
    const place = (await this.code.git(s.root, ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir'], { fine: 128 }).catch(() => '')).split('\n')
    const allowed = [place[0], ...(await sessionFolders(host, conversation, held.experiment, s.root)).dirs]
    for (const [i, r] of s.repos.entries()) if (!allowed.includes(r.top) || !(await this.code.isSent(r, i, conversation))) return null
    const common = place[1]?.endsWith('/.git') ? place[1].slice(0, -5) : place[0]
    const sent: Sent = {
      id: there.id, sandbox: box, name: held.experiment, binding: held, conversation, file, size: s.size, sha: s.sha, root: s.root, repos: s.repos.map(({ top, branch, head, sent: all }) => ({ top, branch, head, sent: all })),
      memoryDir: `${projects}/${projectKey(common || s.root)}/memory`, memory: typeof s.memory === 'object' && s.memory !== null ? s.memory : {}, mode: 'manual', ends: Date.parse(there.ends_at) || 0,
    }
    await host.store.set(awayKey(conversation), sent)
    if (state === 'paused') await boxes.setTimeout(box, 60).catch(() => {})
    return sent
  }

  /** Ends it at Lumid and here. What Lumid does not answer now is tried again later. */
  private async forget(conversation: string, box: string, id = ''): Promise<void> {
    const { host } = this.d
    const away = await this.sent(conversation)
    const bin: Bin = { id: id || away?.id || ((await host.store.get(binKey(box))) as Bin | undefined)?.id || '', sandbox: box, after: 0 }
    await host.store.set(binKey(box), bin)
    await host.store.delete(awayKey(conversation))
    await this.empty(bin).catch(() => {})
  }

  private async endRecord(id: string): Promise<void> {
    await this.d.api().call('DELETE', `/me/cloud-sessions/${id}`, undefined, 10_000).catch(error => { if (!(error instanceof ApiError && error.status === 404)) throw error })
  }

  private async endStandby(conversation: string): Promise<void> {
    await this.d.api().call('DELETE', `/me/cloud-standby/${conversation}`, undefined, 10_000).catch(error => { if (!(error instanceof ApiError && error.status === 404)) throw error })
  }

  async empty(bin: Bin): Promise<void> {
    const { boxes, host } = this.d
    const made = bin.sandbox !== '' ? [bin.sandbox] : bin.key === undefined ? [] : await boxes.labelled('cloud_key', bin.key)
    // Whoever asked for it may have gone before it was there.
    if (made.length === 0 && bin.key !== undefined && (await host.clock.now()) < bin.after - SENDING + MAKING) return
    const isWanted = bin.standby !== undefined && (await this.standby.of(bin.standby)) !== null // agreed again since
    // Its terminal may have gone before it could write down what Lumid answered.
    const id = bin.id || (made[0] === undefined ? '' : (await this.there(made[0]))?.id ?? '')
    // Both at once: for some seconds Lumid may still take the token of a session that has ended.
    const done = await Promise.allSettled([id === '' ? null : this.endRecord(id), bin.standby === undefined || isWanted ? null : this.endStandby(bin.standby), ...made.map(box => boxes.kill(box, 2))])
    if (!done.every(r => r.status === 'fulfilled')) return
    if (bin.conversation !== undefined && !isWanted) await this.code.forget(bin.tops ?? [], bin.conversation)
    await host.store.delete(binKey(bin.sandbox || bin.key || bin.id || bin.standby || ''))
  }

  // ---- back

  /** Where a conversation is: with us, in the cloud from this machine, or in the cloud from another one. */
  async away(conversation: string): Promise<'no' | 'ours' | 'theirs'> {
    await this.tidy().catch(() => {})
    if ((await this.sent(conversation)) !== null) return 'ours'
    return this.there(conversation).then(s => (s === null ? 'no' : 'theirs'), () => 'no')
  }

  /** Asks, ends Claude there, and puts everything in its place here. Answers the conversation to open, or why not. */
  async bring(conversation: string, isStopped: () => boolean, moving: (state: 'waiting' | 'busy') => void): Promise<Outcome | { sessionId: string }> {
    const { d } = this
    const { boxes, host } = d
    const refused = (reason: string): Outcome => ({ status: 'refused', reason })
    const cancelled: Outcome = { status: 'cancelled', reason: 'Nothing was brought back.' }
    const s = await this.find(conversation).catch(() => null)
    if (s === null) {
      const from = await this.there(conversation).then(x => x?.machine ?? '', () => '')
      if (from === d.machine()) return refused('It is in the cloud, but not enough is known here to bring it back. If another terminal is sending it, try again in a minute.')
      return refused(`It is in the cloud. Bring it back on the computer it was sent from${from === '' ? '' : ` (${from})`}.`)
    }
    try {
      if (s.unsure || await this.isHeld(s.sandbox)) return refused(MOVING)
      const [now, state] = [await this.there(s.sandbox), await boxes.state(s.sandbox)]
      moving('waiting')
      if (state === 'gone') {
        const answer = await d.ask(`${s.name} was in the cloud, but its sandbox is gone, and what Claude did there with it. Open the conversation as it was when you sent it?`, ['Open it', 'Cancel'])
        if (answer !== 'Open it') return cancelled
        await this.standby.cameHome(conversation, conversation)
        await this.forget(conversation, s.sandbox)
        return { sessionId: conversation }
      }
      const how = now ?? { state: 'ended', needs: '', kept_until: '' }
      const isBusy = how.state === 'busy' || how.state === 'starting'
      const stand = await this.standby.of(conversation)
      const isAgreed = this.agreedToBring === conversation
      this.agreedToBring = ''
      const answer = isAgreed ? BRING : await d.ask(`${s.name} ${whereWords(how)}. Bring it back here?${isBusy ? ' Claude there stops at once, also in the middle of something; you can tell it to go on here.' : ` Or give it another ${HOURS} hours there.`}${stand === null ? '' : ' Back here, it is copied again and goes on by itself when this computer is gone, as you chose.'}`, [BRING, ...(isBusy ? [] : [ON]), 'Leave it there'])
      await this.standby.looked(conversation)
      if (answer === ON && !isBusy) {
        const facts = await host.session.facts()
        const agreed = await this.agreeToGoOn(s, '', facts)
        moving('busy')
        if (agreed === null || !(await this.goOn(s, agreed))) return { status: 'cancelled', reason: agreed === null ? 'Nothing was started.' : 'It did not go on. The terminal says why.', isSaid: agreed !== null }
        return { status: 'cancelled', reason: 'It goes on in the cloud, as you chose.', isSaid: true }
      }
      if (answer !== BRING) return cancelled
      if (await this.isHeld(s.sandbox)) return refused(MOVING)
      moving('busy')
      await d.notice(`Bringing ${s.name} back from the cloud`)
      const { sessionId, words } = await this.beating(() => s.sandbox, async () => {
        await this.awaken(s.sandbox)
        await this.putRunner(s.sandbox) // one from an earlier version answers in an earlier form
        await this.job(s.sandbox, `${RUNNER} stop home`, 3, isStopped)
        const back = await this.inFolder(dir => this.land(s, dir, isStopped))
        await this.standby.cameHome(conversation, back.sessionId)
        if (back.rest.length > 0) await this.keepRest({ ...s, rest: back.rest })
        else {
          await this.code.forget(reposOf(s).map(r => r.top), conversation)
          await this.forget(conversation, s.sandbox, now?.id ?? s.id)
        }
        return back
      })
      const news = [`${s.name} is back from the cloud.`, ...words, ...(how.state === 'waiting' ? [`It ${stateWords(how).replace('waits', 'waited')}. Tell it to go on, and it asks again here.`] : isBusy ? ['It was still working. Tell it to go on.'] : [])]
      this.news = news.join(news.length > 3 ? '\n' : ' ')
      return { sessionId }
    } catch (error) {
      if (error instanceof Stopped) return { status: 'cancelled', reason: `Cancelled. ${s.name} is still in the cloud, where Claude has stopped.` }
      if (error instanceof SandboxError || error instanceof GitError || error instanceof ApiError) return refused(`It is still in the cloud: ${plain(error.message, 150)}. Try again.`)
      throw error
    } finally { await d.notice(null).catch(() => {}) }
  }

  private async collect(box: string, isWhole: boolean, isStopped: () => boolean): Promise<Back> {
    await this.job(box, `${RUNNER} collect${isWhole ? '' : ' whole'} > ${FOLDER}/answer.json`, 10, isStopped)
    const out = JSON.parse(utf8(await this.d.boxes.read(box, `${FOLDER}/answer.json`))) as Back
    const isSha = (x: unknown) => typeof x === 'string' && /^[0-9a-f]{40,64}$/.test(x)
    const isGood = (r: BackRepo) => 'error' in r || (isSha(r.head) && isSha(r.work) && Array.isArray(r.others) && typeof r.branch === 'string' && /^(?:code-\d{1,2}\.bundle)?$/.test(r.file))
    if (!Array.isArray(out.repos) || !out.repos.every(isGood) || !Array.isArray(out.extras) || typeof out.files !== 'object') throw new SandboxError('', 'the sandbox did not answer in the expected form')
    return out
  }

  private async land(s: Sent, dir: string, isStopped: () => boolean): Promise<{ sessionId: string; words: string[]; rest: Rest['rest'] }> {
    const { host } = this.d
    const isThere = await host.fs.exists(s.file)
    const isWhole = isThere && (await this.sha(s.file, s.size)) === s.sha
    const out = await this.collect(s.sandbox, isWhole, isStopped)
    for (const name of ['conversation.gz', 'memory.json']) await this.fetch(s.sandbox, dir, name, out.files[name], isStopped)
    // Each part can be done twice, so when this machine stops in between, bringing it back again puts the rest in place.
    const { words, rest } = await this.landCode(s, dir, out, isStopped)
    words.push(...await this.landMemory(s, await host.fs.read(`${dir}/memory.json`)))
    const sessionId = await this.landTalk(s, dir, isThere, isWhole, out.grown)
    await this.d.bind(sessionId, s.binding)
    if (sessionId !== s.conversation) {
      const work = await host.store.get(`work:${s.conversation}`)
      if (work !== undefined) await host.store.set(`work:${sessionId}`, work)
      words.push(`This conversation went on here too while it was away. The one from the cloud is open now; the other is saved: claude --resume ${s.conversation}`)
    }
    if (rest.length > 0) words.push(`NOT back yet: ${rest.map(r => `${plain(r.what, 200)} (${plain(r.why, 200)})`).join('; ')}. It is kept in the cloud, in sandbox ${s.sandbox}, for 30 days. To try again: /lumid:sessions ${s.name}`)
    const why = plain(out.state.why, 200)
    if (out.state.state === 'ended' && why !== '' && why !== 'it was called home') words.push(`Claude had stopped there: ${why}.`)
    if (out.is_changed === true) words.push('CAREFUL: something in .claude or .mcp.json was changed there, and it counts here. Look at it before you go on.')
    return { sessionId, words, rest }
  }

  /** Every repository by itself: one that cannot be put in its place does not hold up the others. `only`: what did not come the last time. */
  private async landCode(s: Sent, dir: string, out: Back, isStopped: () => boolean, only?: readonly string[]): Promise<{ words: string[]; rest: Rest['rest'] }> {
    const words: string[] = []
    const rest: Rest['rest'] = []
    const repos = reposOf(s)
    let room = MOST_BACK
    /** False when it stays there. */
    const get = async (what: string, file: string): Promise<boolean> => {
      const size = out.files[file]?.size
      if (size === undefined || size > room) { rest.push({ what, why: size === undefined ? 'it could not be packed' : `it is ${mb(size)}, and ${mb(MOST_BACK)} is the most that can come back at once` }); return false }
      room -= size
      await this.fetch(s.sandbox, dir, file, out.files[file], isStopped)
      return true
    }
    const save = async (what: string, file: string): Promise<string> => {
      const folder = `${this.d.home}/.lumid/from-cloud/${s.name}`
      const to = `${folder}/${(what.split('/').at(-1) ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+/, '') || 'files'}-${(out.files[file]?.sha256 ?? '').slice(0, 8)}${file.replace(/^[^.]*/, '')}`
      try { await this.sh('umask 077; mkdir -p "$1" && cp "$2" "$3"', folder, `${dir}/${file}`, to); return to } catch { rest.push({ what, why: 'it could not be saved on this computer' }); return '' }
    }
    for (const [i, r] of repos.entries()) {
      if (only !== undefined && !only.includes(r.top)) continue
      const b = out.repos[i]
      if (b === undefined || 'error' in b) { rest.push({ what: r.top, why: plain(b?.error, 200) || 'the sandbox did not pack it' }); continue }
      if (!b.changed || (b.file !== '' && !(await get(r.top, b.file)))) continue
      if (isStopped()) throw new Stopped()
      try { words.push(...await this.code.land(r, i, { name: s.name, conversation: s.conversation, isOne: repos.length === 1 }, dir, b)) } catch (error) {
        if (!(error instanceof GitError || error instanceof SandboxError)) throw error
        const to = b.file === '' ? '' : await save(r.top, b.file)
        if (to !== '') words.push(`The code of ${r.top} could not be put in its place (${plain(error.message, 150)}). It is saved in ${to}. To get it into a clone, type there: git fetch ${quote(to)} '+refs/lumid/*:refs/remotes/from-cloud/*'`)
      }
    }
    for (const x of out.extras.slice(0, 21)) {
      const path = plain(x.path, 300)
      if (path === '' || (only !== undefined && !only.includes(path))) continue
      if (x.what === 'clone') {
        if (typeof x.error === 'string') { rest.push({ what: path, why: `a clone that Claude made there, which could not be read: ${plain(x.error, 150)}` }); continue }
        const to = x.file !== '' && /^clone-\d{1,2}\.bundle$/.test(x.file) && await get(path, x.file) ? await save(path, x.file) : ''
        if (x.file === '' || to !== '') words.push(`${cloneWords(path, plain(x.remote, 300))}${to === '' ? '. There is no work in it' : `. The work in it is saved in ${to}`}.`)
      } else if (x.what === 'files' && x.file === 'files.tar.gz' && await get(path, x.file)) {
        const to = await save(path, x.file)
        const names = (Array.isArray(x.names) ? x.names : []).slice(0, 5).map(n => plain(n, 80)).join(', ')
        if (to !== '') words.push(`Claude also made or changed ${count(Number(x.count) || 1, 'file', 'files')} in ${path}, outside every repository (${names}${Number(x.count) > 5 ? ', ...' : ''}). They were not put in place, and are saved in ${to}.`)
      }
    }
    return { words, rest }
  }

  /** The session is home, and a part of it is not. Its token ends, and the sandbox is kept, asleep, until that is fetched or given up. */
  private async keepRest(r: Rest): Promise<void> {
    const { boxes, host } = this.d
    await host.store.set(restKey(r.binding.ref), r)
    await host.store.delete(awayKey(r.conversation))
    if (r.id !== '') await this.endRecord(r.id).catch(() => host.store.set(binKey(r.id), { id: r.id, sandbox: '', after: 0 } satisfies Bin))
    await boxes.setTimeout(r.sandbox, 60).catch(() => {})
  }

  /** What is still there of sessions that came back, as lines for the list. */
  async restLines(): Promise<string[]> {
    const { store } = this.d.host
    const all = await Promise.all((await store.keys()).filter(k => k.startsWith('cloud-rest:')).map(k => store.get(k) as Promise<Rest | undefined>))
    return all.filter(r => r !== undefined).map(r => `Still in the cloud, of ${r.name}: ${r.rest.map(x => plain(x.what, 200)).join(', ')}. Get it with /lumid:sessions ${r.name}`)
  }

  async hasRest(ref: string): Promise<boolean> { return (await this.d.host.store.get(restKey(ref))) !== undefined }

  /** Once more for what did not come back. Answers what to say; '' when there is nothing. */
  async bringRest(ref: string): Promise<string> {
    const { d } = this
    const { boxes, host } = d
    const r = (await host.store.get(restKey(ref))) as Rest | undefined
    if (r === undefined || this.current !== null || await this.isHeld(r.sandbox)) return ''
    const end = async () => {
      await this.code.forget(reposOf(r).map(x => x.top), r.conversation)
      await host.store.delete(restKey(ref))
      await this.forget(r.conversation, r.sandbox)
    }
    try {
      if (await boxes.state(r.sandbox) === 'gone') { await end(); return `What was left in the cloud of ${r.name} is gone: ${r.rest.map(x => plain(x.what, 200)).join(', ')}.` }
      const answer = await d.ask([`Not all of ${r.name} came back from the cloud:`,
        { rank: 1, full: r.rest.map(x => `  ${plain(x.what, 200)}: ${plain(x.why, 200)}`).join('\n'), short: `  ${count(r.rest.length, 'part', 'parts')}: ${shortNames(r.rest.map(x => plain(x.what.split('/').at(-1), 200)), 30)}` }, 'Get it now?'], ['Get it', 'Delete it there', 'Leave it there'])
      if (answer === 'Delete it there') { await end(); return `What was left in the cloud of ${r.name} is deleted.` }
      if (answer !== 'Get it') return ''
      await d.notice(`Getting the rest of ${r.name} from the cloud`)
      return await this.beating(() => r.sandbox, async () => {
        await this.awaken(r.sandbox)
        await this.putRunner(r.sandbox)
        const { words, rest } = await this.inFolder(async dir => this.landCode(r, dir, await this.collect(r.sandbox, true, () => false), () => false, r.rest.map(x => x.what)))
        if (rest.length === 0) await end()
        else { await host.store.set(restKey(ref), { ...r, rest }); await boxes.setTimeout(r.sandbox, 60).catch(() => {}) }
        return [...words, rest.length === 0 ? `Everything of ${r.name} is here now.` : `Still in the cloud: ${rest.map(x => `${plain(x.what, 200)} (${plain(x.why, 200)})`).join('; ')}.`].join(' ')
      })
    } catch (error) {
      if (error instanceof SandboxError || error instanceof GitError || error instanceof ApiError) return `The rest of ${r.name} is still in the cloud: ${plain(error.message, 150)}. Try again.`
      throw error
    } finally { await d.notice(null).catch(() => {}) }
  }

  private async fetch(box: string, dir: string, name: string, facts: { size: number; sha256: string } | undefined, isStopped: () => boolean): Promise<void> {
    const { boxes, host } = this.d
    if (facts === undefined || !Number.isInteger(facts.size) || facts.size > MOST_BACK) throw new SandboxError('', `what came back is more than ${mb(MOST_BACK)}`)
    await boxes.run(box, `cd ${FOLDER}/out && rm -f ${name}.0* && split -b ${PIECE} -a 4 --numeric-suffixes ${name} ${name}.`)
    const pieces = Array.from({ length: Math.ceil(facts.size / PIECE) }, (_, i) => `${name}.${String(i).padStart(4, '0')}`)
    await each(pieces, 3, async piece => {
      if (isStopped()) throw new Stopped()
      await host.fs.writeBytes(`${dir}/${piece}`, await boxes.read(box, `${FOLDER}/out/${piece}`))
    })
    await this.sh('cd "$1" && cat "$2".0* > "$2"', dir, name)
    if ((await this.sha(`${dir}/${name}`)) !== facts.sha256) throw new SandboxError('', 'a file did not arrive whole')
  }

  private async landMemory(s: Sent, text: string): Promise<string[]> {
    const { fs } = this.d.host
    const beside: string[] = []
    let n = 0
    for (const [name, data] of Object.entries(JSON.parse(text) as Record<string, unknown>).slice(0, 1_000)) {
      if (!NOTE.test(name) || typeof data !== 'string') continue
      const file = `${s.memoryDir}/${name}`
      const bytes = new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0)))
      const here = (await fs.exists(file)) ? await fs.read(file) : null
      if (here === bytes) continue
      const isOurs = (here === null ? undefined : await digest(here)) === s.memory[name]
      if (!isOurs) beside.push(name.replace(/\.md$/, '-from-cloud.md'))
      await fs.write(isOurs ? file : `${s.memoryDir}/${beside.at(-1)}`, bytes)
      n++
    }
    if (n === 0) return []
    return [`Claude wrote ${count(n, 'memory note', 'memory notes')} there${beside.length > 0 ? `; you changed ${beside.length} of them here too, so the other version is beside it: ${beside.slice(0, 3).join(', ')}` : ''}.`]
  }

  /**
   * Adds what was said there to the conversation's file. Did somebody go on with it here too, then it is written whole under an id of its own.
   * A try that was cut off left rows here that are in the sandbox as well, so those do not count as said here.
   */
  private async landTalk(s: Sent, dir: string, isThere: boolean, isWhole: boolean, grown: boolean): Promise<string> {
    const { fs, store } = this.d.host
    const rows = `${dir}/rows`
    await this.sh('gzip -dc "$1" | head -c "$3" > "$2"', `${dir}/conversation.gz`, rows, String(MOST_TALK + 1))
    if ((await fs.stat(rows)).size > MOST_TALK) throw new SandboxError('', 'the conversation is too long to come back')
    const IDS = `{ grep -a -o -E '"uuid": *"[0-9a-f-]+"' || :; } | tr -d ' ' | sort -u`
    const compare = (flags: string) => this.sh(`tail -c "+$2" "$1" | { grep -a -E '"type": *"(user|assistant)"' || :; } | ${IDS} > "$3.here"; cat "$3" | ${IDS} > "$3.there"; comm ${flags} "$3.here" "$3.there" | head -n 1`, s.file, String(isWhole ? s.size + 1 : 1), rows)
    const isOwn = isThere && (await compare('-23')) !== ''
    const isCut = grown && !isOwn && ((await compare('-12')) !== '' || (await this.sh('tail -c 1 "$1"', s.file)).trim() !== '')
    const sessionId = isOwn ? s.as ?? crypto.randomUUID() : s.conversation
    if (isOwn && s.as === undefined) await store.set(awayKey(s.conversation), { ...s, as: sessionId } satisfies Sent)
    if (isOwn && grown) await this.sh('head -c "$2" "$1" > "$3.all" && cat "$3" >> "$3.all" && mv "$3.all" "$3"', s.file, String(s.size), rows)

    const { size } = await fs.stat(rows)
    const parts: string[] = []
    let rest = new Uint8Array(0)
    const gone = new Map<string, unknown>()
    for (let at = 0; at < size; at += 3_000_000) {
      const piece = Uint8Array.from(atob(await fs.readBytes(rows, at, 3_000_000)), c => c.charCodeAt(0))
      const all = new Uint8Array(rest.length + piece.length)
      all.set(rest), all.set(piece, rest.length)
      const end = at + 3_000_000 >= size ? all.length : all.lastIndexOf(10) + 1
      rest = all.slice(end)
      parts.push(`${dir}/rows.${parts.length}`)
      await fs.write(parts.at(-1) ?? '', homeRows(new TextDecoder().decode(all.slice(0, end)), s.conversation, sessionId, s.mode === 'manual' ? 'default' : s.mode, gone))
    }
    const file = s.file.replace(/[^/]+$/, `${sessionId}.jsonl`)
    if (grown && !isOwn && !isCut) { if (parts.length > 0) await this.sh('out=$1; shift; cat "$@" >> "$out"', file, ...parts) }
    else await this.sh('umask 077; out=$1; n=$2; shift 2; mkdir -p "${out%/*}"; { [ "$n" = 0 ] || head -c "$n" "$out"; cat "$@" < /dev/null; } > "$out.new" && mv "$out.new" "$out"', file, String(isCut ? s.size : 0), ...parts)
    return sessionId
  }

  // ---- now and then

  /** Says once when it needs the person or is done, and then lets the sandbox rest, which costs nothing. Also ends what was left behind. */
  async look(): Promise<void> {
    const { host, machine } = this.d
    const now = await host.clock.now()
    if (now < this.lookDue) return
    this.lookDue = now + 60_000
    const isFirst = this.isFirstLook
    this.isFirstLook = false
    if (isFirst) await this.sh('find "$1" -mindepth 1 -maxdepth 1 -mmin +60 -exec rm -rf {} + 2>/dev/null || :', `${this.d.home}/.lumid/tmp`).catch(() => {}) // of a terminal that is gone
    await this.tidy()
    const isAway = (await host.store.keys()).some(k => k.startsWith('cloud:') || k.startsWith('standby:'))
    if ((!isAway && !isFirst) || this.current !== null) return
    for (const there of (await this.status()).all) {
      if ((there.machine === machine() || isAway) && (await this.find(there.claude_session_id).catch(() => null)) !== null) await this.tell(there)
    }
  }

  private async tell(there: Session): Promise<void> {
    const { boxes, host } = this.d
    if (!['waiting', 'idle', 'ended', 'asleep'].includes(there.state) || await this.isHeld(there.sandbox_id)) return
    const told = `cloud-told:${there.id}`
    const last = await host.store.get(told)
    if (last === there.state || (last !== undefined && there.state === 'asleep')) return
    await host.store.set(told, there.state)
    host.log(`${there.name} ${there.state === 'asleep' ? whereWords(there) : `in the cloud ${stateWords(there)}`}. Bring it back with /lumid:sessions ${there.name}`)
    if (there.state !== 'asleep') await boxes.setTimeout(there.sandbox_id, 60).catch(() => {})
  }
}

/** The first line of a question: what happens, and what Claude there is told first. */
const head = (verb: string, name: string, where: string, say: string): Part => ({
  rank: 11, full: `${verb} ${name}${where}? Claude goes on there for up to ${HOURS} hours, also while this computer is off, and starts with: "${plain(say, 200)}"`,
  short: `${verb} ${name}${where}, for up to ${HOURS} hours? Claude there starts with: "${shortNames([plain(say, 200)], 80)}"`,
})

const MOVING = 'Another terminal is moving it at this moment. Try again in a minute.'

const said = (error: unknown) => (error instanceof Stopped ? 'Cancelled.' : `That did not work: ${error instanceof Error && error.message !== '' ? error.message : 'unknown'}.`)

export const utf8 = (data: string) => new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0)))

export const base64 = (text: string) => {
  const bytes = new TextEncoder().encode(text)
  let out = ''
  for (let i = 0; i < bytes.length; i += 30_000) out += btoa(String.fromCharCode(...bytes.subarray(i, i + 30_000)))
  return out
}

export async function digest(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** A path as one word of a command that runs in the sandbox. */
function sure(path: string): string {
  if (/[\u0000-\u001f]/.test(path)) throw new GitError('the folder has a name that cannot be sent')
  return quote(path)
}
