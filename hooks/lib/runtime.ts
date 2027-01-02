import type { ToolInfo } from 'claude-code'

import type { Binding, View } from '../../types'
import { Api, ApiError, nextDelay, weight } from './api'
import type { Heartbeat, Terminal, Work } from './api'
import { Auto, decide } from './auto'
import type { Base } from './auto'
import type { Repo } from './git'
import { GitError, readRepo, Workspace } from './git'
import { GitHub, githubRepo } from './github'
import type { PrInfo } from './github'
import type { Host } from './host'
import type { LastCheck, Notes, Row, SessionRow } from './notes'
import { parseNotes, parseReply, renderBody, SCHEMA, SECTIONS, SYSTEM, transcript } from './notes'
import type { Question } from './question'
import { fit, NotAsked } from './question'
import { isCloneUrl, isSafeBase, isSlug, lastTitle, parseRef, plain, quote, slugify } from './refs'
import { briefing, Cloner, repoName, repositories } from './clone'
import type { Code } from './clone'
import { Chats } from './chat'
import { Cloud, projectKey } from './cloud'
import { sessionFolders } from './cloud_code'
import { checked, measured, noted, shipped } from './results'
import { Runs } from './runs'
import { Sandboxes } from './sandbox'
import { assertClean, clean, MASK, SecretError } from './secrets'
import { Giver, take } from './move'
import type { Outcome, Running } from './swap'
import { Swapper } from './swap'
import { finished, finishedLine, news, remakeFolder, Sleeper, wake } from './sleep'
import { isAsleep, summaryBody, summaryPath } from './summary'
import { Login } from './login'
import { Updates } from './update'
import { Talk, TOOLS } from './talk'

const SAVE_EVERY = 10 * 60_000
const HOUSEKEEPING = 15_000
const DOING = { busy: 'working', waiting: 'waiting', idle: 'idle' } as const
const LOOK = 2_000
const TITLE_TAIL = 512 * 1024
const SIGN_IN = 'Type /lumid:login to sign in.'

export type Settings = { token: string; app: string; lumidUrl: string; xpUrl: string }

type Snapshot = { sessionId: string; binding: Binding; rows: readonly Row[]; root: string; repos: readonly Repo[]; prs: readonly PrInfo[]; at: string }
/** What /lumid:clone is to do, once the person agreed. */
type Ready = { cloner: Cloner; code: Code | null; notes: Notes; summary: string; binding: Binding }
const NOTHING = 'Nothing was done.'
type Pending = { sessionId: string; root: string; binding: Binding }

/** A name that no session has: not in the app, and not as a branch. */
function freeName(wanted: string, files: readonly string[], heads: ReadonlyMap<string, string>): string {
  const isTaken = (id: string) => files.includes(`${id}.yaml`) || heads.has(`cc/${id}`)
  let id = wanted
  for (let i = 2; isTaken(id); i++) id = `${wanted}-${i}`
  return id
}

/** Lumid keeps 200 characters. Half a command is worse than none, so a longer one is only shown in the terminal. */
export function shorten(reason: string): string {
  if (reason.length <= 200) return reason
  const at = reason.indexOf('Run: ')
  return at > 0 && at < 160 ? `${reason.slice(0, at)}The command is in the terminal.` : reason.slice(0, 200)
}

export class Runtime {
  machine = ''
  version = ''
  home = ''
  terminalId = ''
  sessionId = ''
  root = ''
  name = ''
  binding: Binding | null = null
  api: Api | null = null
  private login: Login
  private updates: Updates
  swapper: Swapper
  private giver: Giver
  runs: Runs | null = null
  private cloud: Cloud | null = null
  private chats: Chats | null = null
  /** The chat of Lumid Studio that this conversation came from; '' for any other. */
  private chat = ''
  private auto: Auto
  private talk: Talk
  private naming: Promise<void> = Promise.resolve()
  private sleeper: Sleeper | null = null
  /** This conversation's session may be asleep, and that was not looked up yet. */
  private isWakeDue = false
  /** Its folders are made again, and what changed is looked up. */
  private waking: Promise<unknown> = Promise.resolve()
  /** The conversation that came home from the cloud and is to open here. */
  private cameBack = ''

  private failures = 0
  /** Why Lumid turned the token down, in words for the person; '' while it is accepted. */
  private rejected = ''
  /** Requests seen: null while one is being answered, then its answer, since Lumid may hand the same one out again. */
  private requests = new Map<string, Outcome | null>()
  private rows: readonly Row[] = []
  private isDirty = false
  private lastSummary = 0
  private saving: Promise<void> = Promise.resolve()
  private saveProblem = ''
  private folders = new Set<string>()
  private seenPrs = new Set<string>()
  private repos: Repo[] = []
  private prs: PrInfo[] = []
  private prsAsOf = 0
  private prsDue = 0
  /** Whether pull requests were looked for in this session, with or without an answer. */
  private isPrsTried = false
  private pending: string | null = null
  private state: 'idle' | 'busy' | 'waiting' = 'idle'
  private spaces = new Map<string, Workspace>()
  private listed: string[] = []
  private shown = ''
  private isKeeping = false
  /** A prompt was taken, and its turn has not ended. */
  private isWorking = false
  /** When the last turn ended, and when the last one that was stopped. */
  private quietSince = 0
  private cutAt = 0
  /** The end of the turn after which the last copy was made. */
  private copiedFor = 0
  /** When Lumid last heard of this conversation in this terminal. */
  private heardAt = 0
  /** The session that /lumid:clone is getting. */
  private cloning: string | null = null
  private isCloneStopped = false

  constructor(readonly host: Host, readonly settings: Settings, private readonly show: (view: View) => Promise<void>) {
    this.updates = new Updates(host)
    this.auto = new Auto({
      host,
      here: () => ({ sessionId: this.sessionId, folder: this.root, isBound: this.binding !== null, isReady: this.sessionId !== '' && this.talk.map !== null }),
      base: () => this.base(),
      create: (base, title, area) => this.publishSession(base, title, area, true),
      take: (id, binding) => this.takeOn(id, binding),
      undo: (id, binding) => this.undo(id, binding),
      draw: () => this.draw(),
    })
    this.talk = new Talk({
      host, app: settings.app, auto: this.auto,
      api: () => this.need(),
      base: () => this.base(),
      here: () => ({ sessionId: this.sessionId, root: this.root, binding: this.binding }),
      watch: dir => this.addFolder(dir),
      changed: () => { this.prsDue = 0 }, // one time stands for pull requests and repositories, so both are read again
    })
    this.login = new Login(host, settings.lumidUrl, settings.xpUrl)
    this.swapper = new Swapper({
      resolve: async ref => {
        const chat = parseRef(ref)
        if (chat?.kind === 'chat') return this.chats?.resolve(chat.id, this.machine)
        return this.need().call('GET', `/me/refs/resolve?ref=${encodeURIComponent(ref)}`, undefined, 5_000)
      },
      machine: '',
      xpUrl: settings.xpUrl,
      here: async () => ({ sessionId: await host.session.id(), root: await host.session.root(), state: await this.readState() }),
      running: () => this.running(),
      save: () => this.saveBounded(8_000),
      ask: (question, options) => this.ask(question, options),
      take: (id, isStopped) => take(host.store, host.clock, id, this.root, isStopped),
      load: id => host.session.load(id),
      clear: () => host.session.clear(),
      cd: dir => host.slash('cd', dir),
      isFolder: path => host.fs.exists(path),
      mine: async id => {
        const notes = await this.savedNotes(id)
        const row = notes === null ? undefined : await this.heldHere(notes)
        const last = notes?.claude_sessions[0]
        return row && last ? { sessionId: row.id, projectDir: row.project_dir, since: `${plain(last.machine, 60)}, until ${plain(last.last_used, 16).replace('T', ' ')} UTC` } : null
      },
      away: id => this.cloud?.away(id) ?? Promise.resolve('no' as const),
      bring: (id, isStopped, moving) => {
        if (this.cloud === null) throw new ApiError(0)
        return this.cloud.bring(id, isStopped, moving).then(back => { if (!('status' in back)) this.cameBack = back.sessionId; return back })
      },
      opened: async t => {
        if (t.experiment !== '') await this.bind(t.sessionId, { ref: `experiment:${t.app}/${t.experiment}`, app: t.app, experiment: t.experiment, workflow: '', cloneUrl: t.cloneUrl })
        if (this.binding === null) this.sessionId = '' // the heartbeat was here first, before it was tied
        await this.adopt()
        if (t.sessionId === this.cameBack) { this.turnEnded(); this.lastSummary = 0 } // what was done there goes into the notes soon
        this.cameBack = ''
      },
      notice: async text => {
        this.pending = text
        await this.draw()
        // At the end, also when it came back and then did not open: a line written before would go with the conversation that was left.
        const news = text === null ? this.cloud?.takeNews() ?? '' : ''
        if (news !== '') host.log(news)
      },
      sleep: ms => host.clock.sleep(ms),
      now: () => host.clock.now(),
    })
    // Read before the conversation is left: the heartbeat may notice the empty one first, and then nothing here knows the old one.
    let left = { name: '', isOurs: false }
    this.giver = new Giver({
      store: host.store, clock: host.clock,
      here: async () => ({ sessionId: await host.session.id(), state: await this.readState() }),
      save: () => this.saveBounded(8_000),
      clear: () => {
        const name = this.binding?.experiment ?? ''
        left = { name, isOurs: name !== '' && this.name === name }
        return host.session.clear()
      },
      notice: async text => { this.pending = text; await this.draw() },
      gone: async from => {
        const { name, isOurs } = left
        await this.adopt()
        if (isOurs) await this.unname().catch(() => {})
        host.log(`${name || 'The conversation'} moved to another terminal${from === '' ? '' : ` in ${from}`}. This one starts empty.${name === '' ? '' : ` Bring it back with /lumid:sessions ${name}`}`)
      },
    })
  }

  /** The Cancel above the prompt: for a conversation that is to open here, and for one that is to leave. */
  cancel(): void {
    this.swapper.cancel()
    this.giver.cancel()
    this.cloud?.cancel()
    this.chats?.cancel()
    this.isCloneStopped = true
  }

  // ---- start

  /** Why Lumid is off, or null when it can work. */
  get problem(): string | null {
    if (this.settings.token === '') return `This computer is not signed in to Lumid. ${SIGN_IN}`
    if (!isSafeBase(this.settings.lumidUrl) || !isSafeBase(this.settings.xpUrl)) return 'The Lumid address in the plugin settings must start with https://.'
    if (!isSlug(this.settings.app)) return 'The Workspace app in the plugin settings is not a valid app name.'
    return null
  }

  /** What the first prompt needs, from this computer only. */
  async prepare(): Promise<void> {
    if (this.problem !== null) return
    await this.talk.begin(await this.host.session.id(), await this.host.session.root())
  }

  async start(terminalId: string): Promise<void> {
    const { host } = this
    this.terminalId = terminalId
    if (this.problem !== null) return
    this.api = new Api(host, this.settings.lumidUrl, this.settings.token)
    this.home = (await host.home()) ?? ''
    this.version = String((JSON.parse(await host.fs.read(`${host.pluginRoot}/.claude-plugin/plugin.json`)) as { version?: unknown }).version ?? '')
    const uname = await host.process.run(['uname', '-n'], { cwd: '/', timeoutMs: 3_000 }).catch(() => null)
    this.machine = plain(uname?.stdout, 100)
    this.swapper = new Swapper({ ...this.swapper.deps, machine: this.machine })
    const boxes = new Sandboxes(host, this.settings.lumidUrl, this.settings.token)
    this.cloud = new Cloud({
      host, boxes, home: this.home, api: () => this.need(), machine: () => this.machine, binding: () => this.binding,
      ask: (question, options) => this.ask(question, options),
      notice: async text => { this.pending = text; await this.draw() },
      leave: (id, isStopped) => this.leave(id, isStopped),
      reopen: async id => {
        if (await this.readState() !== 'idle' || (await host.session.messages({ last: 1 }))?.length !== 0) return false
        const isOpen = (await host.session.load(id)).id === id
        await this.adopt()
        return isOpen
      },
      bind: (id, binding) => this.bind(id, binding),
      open: ref => {
        const { sessionId } = this
        void (async () => {
          if (!(await this.leave(sessionId, () => false))) return
          const o = await this.open(`local-${ref}`, ref)
          if (o.isSaid !== true && (o.status !== 'done' || o.reason !== '')) host.log(o.reason)
        })().catch(() => {})
      },
    })
    this.chats = new Chats({
      host, home: this.home, xpUrl: this.settings.xpUrl,
      api: () => this.need(),
      ask: (question, options) => this.ask(question, options),
      notice: async text => { this.pending = text; await this.draw() },
      isOpen: id => this.running().then(l => l.some(r => r.sessionId === id)),
    })
    this.runs = new Runs({
      host, home: this.home, boxes,
      owners: () => (this.binding === null ? [this.sessionId] : [this.binding.ref, this.sessionId]),
      ask: (question, options) => this.ask(question, options),
      keeper: () => {
        const { binding } = this // the terminal may be on another session when the check ends
        return binding === null ? null : last => this.keepCheck(binding, last)
      },
      changed: () => {
        if ((this.runs?.previewAt ?? 0) > this.prsAsOf) this.prsDue = 0 // one time stands for both, so both are read again
        return this.draw()
      },
    })
    this.sleeper = new Sleeper({
      host, machine: () => this.machine,
      app: () => this.appBinding(),
      space: async () => {
        const b = await this.appBinding()
        return this.newSpace(b, `${this.terminalId.slice(0, 8)}-s`)
      },
      running: () => this.running(),
      away: async id => {
        if (this.cloud === null || (await this.cloud.sent(id)) !== null) return true
        return (await this.cloud.status()).all.some(s => s.claude_session_id === id)
      },
      terminals: async () => {
        const { terminals } = (await this.need().call('GET', '/me/terminals')) as { terminals?: Terminal[] }
        if (!Array.isArray(terminals)) throw new ApiError(0)
        return terminals
      },
      work: async app => ((await this.need().call('GET', `/me/apps/${app}/work`, undefined, 10_000)) as { work?: Record<string, Work> }).work ?? {},
      file: row => this.fileOf(row),
      isFree: async () => this.failures === 0 && !this.swapper.isPending && this.cloning === null && this.cloud?.isSending !== true && await this.readState() === 'idle',
    })
    this.lastSummary = await host.clock.now()
    await this.adopt()
    this.pollIn(0)
    host.clock.every(LOOK, () => void this.giver.look(this.sessionId))
    host.clock.every(HOUSEKEEPING, () => void this.housekeeping())
    void this.housekeeping()
    host.clock.after(20_000, () => void this.catchUp())
    if (await this.updates.isSoon().catch(() => false)) await this.updates.offer()
  }

  /** Lets go of the conversation once its turn has ended and its notes are saved. This terminal then has an empty one. */
  private async leave(id: string, isStopped: () => boolean): Promise<boolean> {
    const { host } = this
    const until = (await host.clock.now()) + 10 * 60_000
    const isHere = async () => (await host.session.id()) === id
    while (!isStopped() && (await host.clock.now()) < until && await isHere()) {
      if (await this.readState() !== 'idle') { await host.clock.sleep(300); continue }
      await this.saveBounded(8_000)
      if (isStopped() || await this.readState() !== 'idle' || !(await isHere())) continue
      const name = this.binding?.experiment ?? ''
      const isOurs = name !== '' && this.name === name
      const cleared = await host.session.clear().catch(() => null)
      if (cleared === null) { await host.clock.sleep(300); continue } // a turn or a dialog began in between
      if (cleared.id === undefined) return false
      await this.adopt()
      if (isOurs) await this.unname().catch(() => {})
      return true
    }
    return false
  }

  private need(): Api {
    if (this.api === null) throw new ApiError(0)
    return this.api
  }

  private async readState(): Promise<'idle' | 'busy' | 'waiting'> {
    return this.host.session.state()
  }

  /** Called when the session in this terminal is, or may be, another one than before. */
  async adopt(): Promise<void> {
    const id = await this.host.session.id()
    if (id === this.sessionId) return
    this.sessionId = id
    this.heardAt = 0
    this.isWorking = false
    this.root = await this.host.session.root()
    this.name = ''
    this.rows = []
    this.isDirty = false
    this.saveProblem = ''
    this.folders = new Set([this.root])
    this.seenPrs = new Set()
    this.repos = []
    this.prs = []
    this.prsAsOf = 0
    this.prsDue = 0
    this.isPrsTried = false
    this.binding = ((await this.host.store.get(`bind:${id}`)) as Binding | undefined) ?? null
    this.chat = await this.chats?.of(id).catch(() => '') ?? ''
    await this.auto.begin(id).catch(() => {})
    await this.talk.begin(id, this.root).catch(() => {})
    if (this.runs !== null) { this.runs.previewAt = 0; await this.runs.load().catch(() => {}) }
    if (this.binding !== null) for (const dir of (await sessionFolders(this.host, id, this.binding.experiment, this.root).catch(() => ({ dirs: [] }))).dirs) this.addFolder(dir)
    await this.draw()
    this.isWakeDue = this.binding !== null
    if (this.binding !== null) {
      void this.wakeUp() // before the save, which writes that it is used now
      void this.save(false)
      void this.nameIt().catch(() => {})
    }
    const sent = await this.cloud?.sent(id).catch(() => null)
    if (sent) this.host.log(`${sent.name} is in the cloud. This is how it was before, and what you say here does not reach it. To bring it back: /clear, then /lumid:sessions ${sent.name}`)
  }

  /** Claude Code then shows the Lumid session's name where it shows its own. Once for each conversation, and never over a name that the
   *  person gave with /rename. Claude Code's list of open sessions cannot tell: after a switch it keeps the name of the one before. */
  private async nameIt(): Promise<void> {
    const { sessionId, binding } = this
    if (binding === null) return
    const key = `named:${sessionId}`
    const last = (await this.host.store.get(key)) as string | undefined
    const given = await this.givenName(sessionId)
    if (sessionId !== this.sessionId) return
    if (given !== '') this.name = given
    if (last === binding.experiment) return
    await this.host.store.set(key, binding.experiment)
    if (given !== '' && given !== last) return
    await this.host.slash('rename', binding.experiment)
    if (sessionId === this.sessionId) this.name = binding.experiment
  }

  /** An empty conversation keeps the name of the one before it. That would show one Lumid session in two terminals, so it takes the folder's name. */
  private async unname(): Promise<void> {
    const name = plain(this.root.split('/').at(-1), 60) || 'terminal'
    await this.host.store.set(`named:${this.sessionId}`, name) // ours, so a session that opens here later may replace it
    await this.host.slash('rename', name)
    this.name = name
  }

  /** The name set with /rename, from the end of the conversation's own file, where Claude Code repeats it; '' when there is none. */
  private async givenName(sessionId: string): Promise<string> {
    const { fs, session } = this.host
    const file = (await session.transcriptPath()).replace(/[^/]+$/, `${sessionId}.jsonl`)
    if (!(await fs.exists(file))) return '' // nothing said yet
    const { size } = await fs.stat(file)
    const from = Math.max(0, size - TITLE_TAIL)
    return lastTitle(await fs.readBytes(file, from, size - from), sessionId)
  }

  async bind(sessionId: string, binding: Binding): Promise<void> {
    const old = (await this.host.store.get(`bind:${sessionId}`)) as Binding | undefined
    await this.host.store.set(`bind:${sessionId}`, { ...binding, workflow: binding.workflow || (old?.workflow ?? '') })
  }

  /** This conversation continues the named experiment, when it is the person's own. */
  follow(args: string): void {
    const ref = parseRef(args.trim().split(/\s+/)[0])
    if (this.api === null || ref?.kind !== 'experiment') return
    const id = this.sessionId
    void (async () => {
      const a = (await this.need().call('GET', `/me/refs/resolve?ref=${encodeURIComponent(ref.text)}`, undefined, 5_000)) as Record<string, unknown>
      if (a.is_owner !== true || a.ref !== ref.text || !isCloneUrl(a.clone_url, this.settings.xpUrl, ref.app) || id !== this.sessionId) return
      if (this.binding !== null && this.binding.experiment !== ref.id) this.saveBeforeLeaving()
      await this.bind(id, { ref: `experiment:${ref.app}/${ref.id}`, app: ref.app, experiment: ref.id, workflow: '', cloneUrl: a.clone_url })
      this.sessionId = ''
      await this.adopt()
    })().catch(() => {})
  }

  // ---- what happens in the session. These run inside hooks, so they only remember and return.

  /** Claude is asked something. A terminal can be closed by force at any moment, so the next one knows from now on that notes may be missing. */
  asked(text: string): void {
    if (/^\s*[/!]/.test(text)) return
    this.isWorking = true
    this.owe()
  }

  /** A prompt waits while it is not known whether this session or the one that began in the cloud by itself goes on. What to say instead of
   *  taking it, or ''. */
  async refusal(text: string): Promise<string> {
    const standby = this.cloud?.standby
    if (standby === undefined || /^\s*[/!]/.test(text)) return ''
    const id = this.sessionId
    const isOpen = standby.asking !== null || await standby.isTaken(id, (await this.host.clock.now()) - this.heardAt).catch(() => false)
    return isOpen ? standby.settle(id) : ''
  }

  private owe(): void {
    if (this.api === null || this.binding === null) return
    void this.host.store.set(`pending:${this.sessionId}`, { sessionId: this.sessionId, root: this.root, binding: this.binding } satisfies Pending).catch(() => {})
  }

  /** A prompt went in; its text, when the person typed it and it is no command. */
  heard(text: string): void {
    if (this.api === null && this.problem !== null) return
    this.talk.spoken()
    if (text !== '' && !/^[/!]/.test(text)) this.auto.hear(text)
  }

  get section(): string { return this.talk.section }
  get tools(): readonly ToolInfo[] { return this.talk.hasTools ? TOOLS : [] }
  press(key: string): Promise<void> { return this.auto.press(key).catch(() => {}) }

  async findRepos(input: Record<string, unknown>): Promise<string> {
    return this.talk.repos(input).catch(error => this.explain(error))
  }

  async workOn(input: Record<string, unknown>): Promise<{ isOk: boolean; text: string }> {
    try { return { isOk: true, text: await this.talk.workOn(input) } } catch (error) { return { isOk: false, text: this.explain(error) } }
  }

  turnEnded(reason = 'answer'): void {
    if (this.api === null) return
    this.isWorking = false
    void this.host.clock.now().then(now => { this.quietSince = now; if (reason === 'aborted') this.cutAt = now })
    this.owe()
    void (async () => {
      this.rows = await this.host.session.messages({ last: 60 }).then(r => r ?? this.rows)
      this.isDirty = true
      this.prsDue = Math.min(this.prsDue, (await this.host.clock.now()) + 5_000)
    })().catch(() => {})
  }

  toolRan(tool: string, input: Record<string, unknown>, output: string): void {
    if (this.api === null) return
    const path = input.file_path
    if (typeof path === 'string' && path.startsWith('/') && (tool === 'Edit' || tool === 'Write' || tool === 'NotebookEdit')) this.addFolder(path.slice(0, path.lastIndexOf('/')) || '/')
    const command = input.command
    if (tool !== 'Bash' || typeof command !== 'string') return
    for (const m of command.slice(0, 4_000).matchAll(/(?:^|[;&|\s])(?:cd|git -C)\s+(\/[A-Za-z0-9_./+@-]+)/g)) this.addFolder(m[1] ?? '')
    if (/\bgh\s+pr\s+create\b/.test(command)) {
      for (const m of output.slice(-4_000).matchAll(/https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d{1,7})\b/g)) this.seenPrs.add(`${m[1]}#${m[2]}`)
    }
    if (/\bgit\b.*\bpush\b|\bgh\s+pr\b/.test(command)) this.prsDue = 0
  }

  private addFolder(dir: string): void {
    this.folders.delete(dir)
    this.folders.add(dir)
    if (this.folders.size > 12) for (const old of this.folders) if (old !== this.root) { this.folders.delete(old); break }
  }

  /** Before a compaction, a /clear, or the person's own /resume. Works on a copy, so nothing waits for it. */
  saveBeforeLeaving(rows?: readonly Row[]): void {
    if (rows !== undefined) { this.rows = rows.slice(-60); this.isDirty = true }
    if (this.isDirty && this.binding !== null) void this.save(true)
  }

  /** At exit there is about a second in all. Most often that is too short for a model call, so the summary is left for the next start. */
  async end(remainingMs: number): Promise<void> {
    if (this.api === null) return
    const ms = Math.min(20_000, remainingMs - 300)
    if (ms < 100) return
    const work: Promise<unknown>[] = []
    const isOnline = this.failures === 0
    if (this.isDirty && this.binding !== null) {
      const pending: Pending = { sessionId: this.sessionId, root: this.root, binding: this.binding }
      await this.host.store.set(`pending:${this.sessionId}`, pending).catch(() => {})
      if (isOnline) {
        const isLong = ms > 10_000
        work.push(this.save(isLong, ms).then(async () => { if (isLong && !this.isDirty) await this.host.store.delete(`pending:${pending.sessionId}`) }))
      }
    }
    if (this.runs !== null) work.push(this.runs.end(Math.min(ms, 1_000)))
    // Claude Code ends the turn first when it is closed in the middle of one, and that work is not done.
    const isCut = this.isWorking || (await this.host.clock.now()) - this.cutAt < 3_000
    if (isOnline && this.cloud !== null) work.push(this.cloud.standby.tell(this.sessionId, this.state === 'waiting' ? 'waiting' : isCut ? 'working' : 'idle').catch(() => {}))
    if (isOnline) work.push(this.api.call('DELETE', `/me/terminals/${this.terminalId}`, undefined, Math.min(ms, 800)).catch(() => {}))
    if (work.length > 0) await Promise.race([Promise.allSettled(work), this.host.clock.sleep(ms).catch(() => {})])
  }

  // ---- heartbeat

  private pollIn(seconds: number): void {
    this.host.clock.after(seconds * 1_000, () => void this.poll())
  }

  private async poll(): Promise<void> {
    let asked: unknown
    try {
      await this.adopt()
      const root = await this.host.session.root()
      if (root !== this.root) { this.root = root; this.addFolder(root) } // the person's own /cd
      this.state = await this.readState()
      const beat = this.heartbeat()
      for (const v of [beat.name, beat.machine, beat.project_dir, beat.work?.preview_url ?? '', ...(beat.work?.prs.map(p => p.url) ?? [])]) assertClean(v, { entropy: false })
      const answer = (await this.need().call('POST', '/me/terminals/heartbeat', beat)) as { next_poll_sec?: unknown; request?: unknown }
      asked = answer.next_poll_sec
      this.failures = 0
      this.rejected = ''
      const id = this.sessionId
      const silence = (await this.host.clock.now()) - this.heardAt
      this.heardAt = await this.host.clock.now()
      void this.byItself(id, silence).catch(() => {})
      this.onRequest(answer.request)
    } catch (error) {
      const status = error instanceof ApiError ? error.status : 0
      this.failures = Math.max(this.failures + 1, weight(status))
      this.rejected = status === 401 ? 'the token is not valid any more' : status === 403 ? 'this token may not use the Lumid tools' : ''
    }
    await this.draw().catch(() => {})
    this.pollIn(nextDelay(this.failures, asked))
  }

  /** For a session that goes on in the cloud by itself: did it, while nobody heard of this terminal? And Lumid hears what Claude does. */
  private async byItself(id: string, silence: number): Promise<void> {
    const standby = this.cloud?.standby
    if (standby === undefined) return
    if (await standby.isTaken(id, silence)) await standby.settle(id)
    else if (!this.isWakeDue && id === this.sessionId) await standby.tell(id, DOING[this.state])
  }

  /** A last word on this session before the terminal lets go of it, so that Studio does not keep a dead link. */
  private async reportNow(): Promise<void> {
    if (this.work() !== null) await this.need().call('POST', '/me/terminals/heartbeat', this.heartbeat()).catch(() => {})
  }

  private heartbeat(): Heartbeat {
    return {
      terminal_id: this.terminalId,
      name: plain(this.name, 80) || this.root.split('/').at(-1) || 'terminal',
      machine: this.machine,
      // The folder path stays on the machine until the person ties this terminal to a Lumid session.
      project_dir: this.binding !== null && this.root.length <= 1024 ? this.root : '',
      claude_session_id: this.sessionId,
      ref: this.binding?.ref ?? (this.chat === '' ? '' : `chat:${this.chat}`),
      state: this.swapper.moving ?? this.state,
      plugin_version: this.version,
      work: this.work(),
    }
  }

  private work(): Work | null {
    const previewAt = this.runs?.previewAt ?? 0
    // The report replaces the one before, so it waits until the pull requests were looked for too.
    const { workAt } = this.talk
    if (this.binding === null || (this.prsAsOf === 0 && ((previewAt === 0 && workAt === 0) || !this.isPrsTried))) return null
    if (this.prs.length === 0 && this.auto.isFresh(this.binding)) return null // it may be undone yet, and then nothing of it should stay
    const repos = this.talk.ids(this.repos)
    return {
      prs: this.prs.map(({ repo, number, state, checks, url }) => ({ repo, number, state, checks, url })),
      preview_url: this.runs?.preview?.url ?? null,
      as_of: new Date(Math.max(this.prsAsOf, previewAt, workAt)).toISOString(),
      ...(repos.length > 0 ? { repos } : {}),
    }
  }

  private onRequest(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return
    const { id, ref } = raw as { id?: unknown; ref?: unknown }
    // The id goes into an address, so it is checked too. Anything else in the request is not read.
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id) ) return
    const known = this.requests.get(id)
    if (known === null) return
    if (known !== undefined) { void this.answer(id, known); return }
    this.requests.set(id, null)
    for (const old of this.requests.keys()) if (this.requests.size > 50) this.requests.delete(old)
    void this.open(id, ref).then(outcome => {
      this.requests.set(id, outcome)
      if (outcome.status === 'refused') this.host.log(`Lumid asked to open another session here. ${outcome.reason}`)
      return this.answer(id, outcome)
    }).catch(() => {})
  }

  private async answer(id: string, outcome: Outcome): Promise<void> {
    const body = { status: outcome.status, reason: shorten(outcome.reason) }
    for (let i = 0; i < 3; i++) {
      try { await this.need().call('POST', `/me/terminals/${this.terminalId}/requests/${id}`, body); return } catch (error) {
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) return
        await this.host.clock.sleep(2_000 * (i + 1))
      }
    }
  }

  private async running(): Promise<Running[]> {
    const own = await this.host.claude()
    for (const exe of own ? [own, 'claude'] : ['claude']) {
      const r = await this.host.process.run([exe, 'agents', '--json', '--all'], { cwd: '/', timeoutMs: 5_000 }).catch(() => null)
      if (r === null || r.exitCode !== 0) continue
      const list: unknown = JSON.parse(r.stdout)
      if (!Array.isArray(list)) break
      return list.map(x => ({ sessionId: String(x.sessionId ?? ''), kind: String(x.kind ?? ''), id: String(x.id ?? ''), name: String(x.name ?? ''), pid: Number(x.pid ?? 0), cwd: String(x.cwd ?? '') }))
    }
    throw new Error('cannot list the open sessions')
  }

  // ---- branch, commit, pull requests, and the save every ten minutes

  private async housekeeping(): Promise<void> {
    if (this.isKeeping) return
    this.isKeeping = true
    try {
      const now = await this.host.clock.now()
      const id = this.sessionId
      if (this.failures === 0) { this.talk.look(now); this.auto.again(now) }
      if (this.name === '') this.name = (await this.running().catch(() => [])).find(r => r.sessionId === id)?.name ?? ''
      if (this.binding !== null && now >= this.prsDue) {
        const found = new Map<string, Repo>()
        for (const dir of this.folders) {
          const repo = await readRepo(this.host, dir)
          if (repo) found.set(repo.dir, repo)
        }
        const repos = [...found.values()]
        const prs = await new GitHub(this.host).read(repos, this.seenPrs)
        if (id !== this.sessionId) return
        this.repos = repos
        this.isPrsTried = true
        if (prs !== null) { this.prs = prs; this.prsAsOf = await this.host.clock.now() }
        this.prsDue = now + (prs === null ? 600_000 : prs.some(p => p.checks === 'running') ? 60_000 : 300_000)
      }
      if (this.chat !== '' && this.failures === 0) await this.chats?.tell(this.chat, id, this.binding?.ref ?? '', this.machine).catch(() => {})
      await this.runs?.look().catch(() => {})
      await this.cloud?.look().catch(() => {})
      if (this.cloud !== null && this.failures === 0 && !this.swapper.isPending && id === this.sessionId) {
        const { standby } = this.cloud
        const doing = DOING[await this.readState()]
        standby.isOver = async b => (await this.base()).sessions.find(s => s.id === b.experiment)?.isActive === false
        void standby.look(id, doing, this.quietSince, this.copiedFor !== this.quietSince)
        if (doing !== 'working' && now - this.quietSince > 150_000) this.copiedFor = this.quietSince
        void standby.check(now).catch(() => {})
      }
      if (this.isWakeDue && this.failures === 0) void this.wakeUp()
      void this.sleeper?.look()
      await this.draw()
      if (this.isDirty && this.binding !== null && now - this.lastSummary >= SAVE_EVERY && this.failures === 0) await this.save(true)
    } catch { /* the next round tries again */ } finally { this.isKeeping = false }
  }

  // ---- sleep

  /** A session that is open is not asleep, however it was opened. Claude then hears what changed meanwhile. Never throws; tried again later. */
  private wakeUp(): Promise<void> {
    const { binding, sessionId } = this
    this.isWakeDue = false
    if (binding === null) return Promise.resolve()
    const isHere = () => sessionId === this.sessionId
    this.saving = this.saving.then(async () => {
      if (!isHere()) return
      if (await this.sleeper?.isBusy(binding.app, binding.experiment)) { this.isWakeDue = true; return } // it is being put to sleep, and will be seen open
      const asleep = await wake(this.space(binding), binding.experiment)
      if (asleep === null) return
      // Not waited for by the next save: it asks GitHub and may make worktrees.
      this.waking = news(this.host, binding.experiment, asleep, this.root).then(async said => {
        if (!isHere()) return
        await this.host.session.note(said.claude)
        this.host.log(said.person)
      }).catch(error => { this.host.log(`what changed is not known: ${error instanceof Error ? error.message : 'unknown'}`, 'debug') })
    }).catch(() => { if (isHere()) this.isWakeDue = true })
    return this.saving
  }

  /** Opens a session in this terminal. One that is asleep and cannot be opened as it was goes on from its summary. */
  private async open(key: string, refText: unknown): Promise<Outcome> {
    const ref = parseRef(refText)
    const refused = (reason: string): Outcome => ({ status: 'refused', reason })
    if (ref?.kind === 'chat') return this.openChat(key, ref.id)
    if (ref?.kind === 'experiment' && ref.app === this.settings.app) {
      if (await this.sleeper?.isBusy(ref.app, ref.id)) return refused('It is being put to sleep at this moment. Try again in a minute.')
      const notes = await this.sleeping(ref.id).catch(() => null)
      const first = notes?.claude_sessions[0]
      if (notes !== null && ref.id !== this.binding?.experiment) {
        const held = await this.heldHere(notes)
        // The newest conversation, or this computer's own one when the newest is elsewhere.
        let isHere = held !== undefined && (held.id === first?.id || first?.machine !== this.machine)
        if (isHere && held !== undefined && !(await this.host.fs.exists(held.project_dir))) {
          try { isHere = await remakeFolder(this.host, notes, held.project_dir, await this.host.session.root()) } catch (error) {
            return refused(`Its folder ${plain(held.project_dir, 200)} is gone and could not be made again. ${this.explain(error)}`)
          }
        }
        if (!isHere) return this.goOnFromSummary(ref.id)
      }
    }
    return this.swapper.open(key, refText)
  }

  /** A chat of Lumid Studio goes on here: what was said there comes to this computer first. */
  private async openChat(key: string, id: string): Promise<Outcome> {
    const { host } = this
    if (this.chats === null) return { status: 'refused', reason: 'Lumid is still starting. Try again in a moment.' }
    if (this.chat === id) return { status: 'done', reason: 'It is already open here.' }
    const got = await this.chats.get(id).catch((error): Outcome => ({ status: 'refused', reason: this.explain(error) }))
    if ('status' in got) return got
    const outcome = await this.swapper.open(key, `chat:${id}`)
    if (outcome.status !== 'done') return outcome
    if (got.note !== '') await host.session.note(got.note).catch(() => {})
    host.log(got.news)
    return { ...outcome, reason: got.news, isSaid: true }
  }

  private async goOnFromSummary(id: string): Promise<Outcome> {
    const { host } = this
    const until = (await host.clock.now()) + 10 * 60_000
    while (await this.readState() !== 'idle') {
      if ((await host.clock.now()) > until) return { status: 'refused', reason: 'This terminal stayed busy for 10 minutes. Press the button again.' }
      await host.clock.sleep(500)
    }
    const ready = await this.prepareClone(id, '').catch(error => this.explain(error))
    if (typeof ready === 'string') return { status: ready === NOTHING ? 'cancelled' : 'refused', reason: ready }
    const outcome = await this.goOn(ready)
    if (outcome.status === 'done') host.log(outcome.reason)
    return outcome
  }

  /** The notes of a session that is asleep; null for any other. */
  private async sleeping(id: string): Promise<Notes | null> {
    const ws = this.space(await this.appBinding())
    const main = (await ws.fetch(5_000)).get('main')
    return main !== undefined && isAsleep((await ws.specs(main)).get(id)) ? this.savedNotes(id) : null
  }

  // ---- notes

  private newSpace(b: Binding, me: string): Workspace {
    if (!isSlug(b.app) || !isCloneUrl(b.cloneUrl, this.settings.xpUrl, b.app) || !this.home.startsWith('/')) throw new GitError('the app address is not valid')
    return new Workspace(this.host, `${this.home}/.lumid/workspaces/${b.app}`, b.cloneUrl, this.settings.xpUrl, this.settings.token, me)
  }

  private space(b: Binding): Workspace {
    const ws = this.spaces.get(b.app) ?? this.newSpace(b, this.terminalId.slice(0, 8))
    this.spaces.set(b.app, ws)
    return ws
  }

  private async saveBounded(ms: number): Promise<void> {
    if (!this.isDirty || this.binding === null) return
    await Promise.race([this.save(true), this.host.clock.sleep(ms).catch(() => {})]) // it goes on from its own copy if time runs out
  }

  /** One save at a time in this terminal. Never throws. */
  save(withModel: boolean, timeoutMs?: number): Promise<void> {
    if (this.binding === null) return Promise.resolve()
    const snap: Snapshot = {
      sessionId: this.sessionId, binding: this.binding, rows: this.rows, root: this.root, repos: this.repos, prs: this.prs, at: new Date().toISOString(),
    }
    if (withModel) this.isDirty = false
    this.saving = this.saving.then(async () => {
      try {
        // The first save comes before the first look at the folders, and for a short session it is the only one.
        const repo = snap.repos.length > 0 ? null : await readRepo(this.host, snap.root)
        const isSummed = await this.write(repo === null ? snap : { ...snap, repos: [repo] }, withModel, timeoutMs)
        if (withModel && !isSummed && snap.sessionId === this.sessionId) this.isDirty = true
        if (withModel && isSummed && (snap.sessionId !== this.sessionId || (!this.isDirty && await this.readState() === 'idle'))) await this.host.store.delete(`pending:${snap.sessionId}`)
        this.saveProblem = ''
      } catch (error) {
        if (withModel && snap.sessionId === this.sessionId) this.isDirty = true
        // Being offline is not worth a word. A stop by the secret filter is.
        this.saveProblem = error instanceof SecretError ? 'notes not saved: possible secret' : ''
        this.host.log(`notes not saved: ${error instanceof Error ? error.message : 'unknown'}`, 'debug')
      }
      if (withModel) this.lastSummary = await this.host.clock.now()
    }).catch(() => {})
    return this.saving
  }

  /** So that Studio and another computer can say how the last check ended. Never throws: the terminal has told it already. */
  private keepCheck(binding: Binding, last: LastCheck): Promise<void> {
    this.saving = this.saving.then(async () => {
      const ws = this.space(binding)
      const base = await ws.readNotes(binding.experiment, await ws.fetch(), binding.workflow)
      await ws.saveNotes({ ...base, last_check: last, updated_at: last.at }, base)
    }).catch(error => { this.host.log(`check not saved: ${error instanceof Error ? error.message : 'unknown'}`, 'debug') })
    return this.saving
  }

  private async write(snap: Snapshot, withModel: boolean, timeoutMs?: number): Promise<boolean> {
    const ws = this.space(snap.binding)
    const { experiment, workflow } = snap.binding
    const base = await ws.readNotes(experiment, await ws.fetch(timeoutMs), workflow)
    const sections = withModel && snap.rows.length > 0 ? await this.summarize(base, snap.rows) : null
    const mine: Notes = {
      ...base,
      sections: sections ?? base.sections,
      workflow: base.workflow || workflow,
      claude_sessions: [{ id: snap.sessionId, machine: this.machine, project_dir: snap.root, last_used: snap.at }],
      repos: snap.repos.filter(r => r.remote !== '' && r.branch !== '').map(r => ({
        remote: r.remote, branch: r.branch, head: r.head, preview_url: null, // its link holds a key, which does not belong in git
        prs: snap.prs.filter(p => p.repo === githubRepo(r.remote) && p.branch === r.branch).map(p => p.number),
      })),
      updated_at: snap.at,
    }
    await ws.saveNotes(mine, base, { ...(timeoutMs === undefined ? {} : { timeoutMs }) })
    return sections !== null || snap.rows.length === 0
  }

  private async summarize(base: Notes, rows: readonly Row[]): Promise<Notes['sections'] | null> {
    const redact = (t: string) => this.host.session.redact(t)
    // Filtered on the way in, so the model never sees a secret to repeat, and again on the way out.
    const messages = await clean(redact, transcript(rows))
    const notes = await clean(redact, renderBody(base.sections))
    const reply = await this.host.complete({
      model: 'haiku', system: SYSTEM, schema: SCHEMA, maxTokens: 2_000, effort: 'low', timeoutMs: 45_000,
      prompt: `<notes>\n${notes}\n</notes>\n\n<messages>\n${messages}\n</messages>`,
    })
    if (!reply.isAnswered) return null
    const sections = parseReply(reply.text)
    if (sections === null) return null
    for (const name of SECTIONS) sections[name] = (await Promise.all(sections[name].map(line => clean(redact, line)))).filter(l => l.replaceAll(MASK, '').trim() !== '')
    return sections
  }

  /** Sessions that ended before their notes were summed up, in this folder and not open anywhere. */
  private async catchUp(): Promise<void> {
    try {
      const { host } = this
      const keys = (await host.store.keys()).filter(k => k.startsWith('pending:')).slice(-5)
      if (keys.length === 0 || this.failures > 0) return
      const open = new Set((await this.running()).map(r => r.sessionId))
      for (const key of keys) {
        const held = await host.store.held(key)
        const p = held.value as Pending | undefined
        if (!p || p.root !== this.root) continue
        const isOurs = p.sessionId === this.sessionId
        if (!isOurs && open.has(p.sessionId)) continue
        if (!(await host.store.take(key, held.version))) continue // one terminal takes it
        const file = (await host.session.transcriptPath()).replace(/[^/]+$/, `${p.sessionId}.jsonl`)
        if ((await host.fs.stat(file)).size > 200_000_000) continue
        const rows = await host.session.messages({ id: p.sessionId })
        if (rows === null) continue
        await this.write({ sessionId: p.sessionId, binding: p.binding, rows: rows.slice(-60), root: p.root, repos: [], prs: [], at: new Date().toISOString() }, true)
      }
    } catch { /* the conversation itself is still saved by Claude Code */ }
  }

  // ---- the line above the prompt

  private async draw(): Promise<void> {
    const parts: string[] = []
    if (this.rejected !== '') parts.push(`${this.rejected}. ${SIGN_IN}`)
    if (this.binding !== null) {
      parts.push(this.binding.experiment)
      const repo = this.repos.find(r => this.root === r.dir || this.root.startsWith(`${r.dir}/`)) ?? this.repos.at(-1)
      if (repo?.branch) parts.push(plain(repo.branch, 60))
      const time = new Date(this.prsAsOf)
      for (const p of this.prs.slice(-2)) {
        const isOlder = this.repos.some(r => githubRepo(r.remote) === p.repo && r.branch === p.branch && r.head !== p.head)
        const checks = { passing: 'checks passing', failing: 'checks failing', running: 'checks running', none: 'no checks' }[p.checks]
        parts.push(`PR #${p.number} ${p.state === 'open' ? '' : `${p.state}, `}${checks}${isOlder ? ' for an older commit' : ''} at ${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`)
      }
      if (this.saveProblem !== '') parts.push(this.saveProblem)
    }
    parts.push(...(this.runs?.words ?? []))
    const view: View = { line: parts.length > 0 ? `Lumid: ${parts.join(' · ')}` : '', needsYou: this.binding !== null && this.state === 'waiting', pending: this.pending, choice: this.auto.choice }
    const text = JSON.stringify(view)
    if (text === this.shown) return
    this.shown = text
    await this.show(view)
  }

  // ---- commands

  private async appBinding(): Promise<Binding> {
    const { app } = this.settings
    const a = (await this.need().call('GET', `/me/refs/resolve?ref=${encodeURIComponent(`app:${app}`)}`, undefined, 5_000)) as Record<string, unknown>
    if (a.is_owner !== true) throw new ApiError(403)
    if (!isCloneUrl(a.clone_url, this.settings.xpUrl, app)) throw new GitError('the app address is not valid')
    return { ref: '', app, experiment: '', workflow: '', cloneUrl: a.clone_url }
  }

  private explain(error: unknown): string {
    if (error instanceof NotAsked) return error.message
    if (error instanceof ApiError) {
      if (error.status === 0 || error.status >= 500) return 'Lumid did not answer. Nothing was changed. Your session goes on as usual.'
      if (error.status === 401) return `The Lumid token is not valid any more. ${SIGN_IN}`
      if (error.status === 403) return `You do not own the app "${this.settings.app}", or this token may not use the Lumid tools. ${SIGN_IN}`
      if (error.status === 404) return `Lumid does not know the app "${this.settings.app}". Install Workspace first, or set the app name in the plugin settings.`
      return error.message
    }
    if (error instanceof SecretError) return `Not sent: ${error.message}.`
    if (error instanceof GitError) return `That did not work: ${error.message}.`
    return 'That did not work.'
  }

  /** '' when the person chose nothing. Throws when the question could not be shown: that is no answer. */
  private async ask(question: Question, options: string[]): Promise<string> {
    const { text, above } = fit(question)
    for (const part of above) this.host.log(part)
    return this.host.ask(text, options).catch(error => {
      const why = error instanceof Error ? error.message : ''
      if (/dismissed|no answer/.test(why)) return ''
      throw new NotAsked(plain(why, 300) || 'nothing')
    })
  }

  async command(name: string, args: string): Promise<string> {
    if (name === 'login') {
      const uname = await this.host.process.run(['uname', '-n'], { cwd: '/', timeoutMs: 3_000 }).catch(() => null)
      return this.login.begin(plain(uname?.stdout, 60), this.settings.token !== '' && this.rejected === '')
    }
    if (this.problem !== null) return this.problem
    if (this.api === null || this.runs === null) return 'Lumid is still starting. Try again in a moment.'
    await this.updates.offer()
    try {
      if (name === 'sessions') return await this.sessions(args.trim())
      if (name === 'results') return await this.results(args.trim())
      if (name === 'clone') return await this.clone(args.trim())
      if (name === 'new') return await this.create(args.trim())
      if (name === 'done') return await this.done()
      if (name === 'report') return await this.report(args.trim())
      if (name === 'check') return await this.runs.checkCommand(args.trim())
      return await this.runs.previewCommand(args.trim())
    } catch (error) { return this.explain(error) }
  }

  private async sessions(pick: string): Promise<string> {
    const auto = /^auto\s+(on|off)$/.exec(pick)
    if (auto) {
      const folder = await this.host.session.root()
      await this.auto.allow(folder, auto[1] === 'on')
      return auto[1] === 'off' ? `Lumid makes no session by itself in ${folder}.` : `Lumid now makes a session by itself when you ask for work in ${folder}.${this.talk.map === null ? ' It needs the file repos.yaml in your app for that, and there is none yet.' : ''}`
    }
    const send = /^send(?:\s+([\s\S]+))?$/.exec(pick)
    if (this.cloud?.isSending) return 'A session is being sent to the cloud. Wait until it arrived, or press 0 to cancel.'
    if (send && this.cloud !== null) {
      // One that was just woken first gets its folders back, since they go too.
      await Promise.race([this.saving.then(() => this.waking), this.host.clock.sleep(90_000)])
      return this.cloud.send((send[1] ?? '').trim())
    }
    const chat = parseRef(pick)
    if (chat?.kind === 'chat') {
      this.host.clock.after(200, () => void this.open(`local-${chat.id}`, chat.text).then(o => { if (!o.isSaid) this.host.log(o.reason) }))
      return 'Opening the chat.'
    }
    const app = await this.appBinding()
    if (pick !== '' && pick !== 'asleep') {
      const id = /^\d+$/.test(pick) ? this.listed[Number(pick) - 1] : pick
      if (id === undefined) return 'There is no session with that number. Run /lumid:sessions to see the list.'
      const ref = parseRef(`experiment:${app.app}/${id}`)
      if (ref === null) return 'That is not a session name.'
      const hasRest = await this.cloud?.hasRest(ref.text) ?? false
      // This command must end before Claude Code can open another session.
      this.host.clock.after(200, () => void this.open(`local-${ref.id}`, ref.text).then(o => {
        if (o.isSaid !== true && (o.status !== 'done' || o.reason !== '')) this.host.log(o.reason)
        return hasRest && o.status === 'done' ? this.cloud?.bringRest(ref.text) : ''
      }).then(words => { if (words) this.host.log(words) }).catch(error => { if (error instanceof NotAsked) this.host.log(error.message) }))
      return `Opening ${ref.id}.`
    }
    const ws = this.space(app)
    const heads = await ws.fetch()
    const open = await this.need().call('GET', '/me/terminals').then(v => (v as { terminals?: Terminal[] }).terminals ?? [], () => [] as Terminal[])
    await this.cloud?.tidy().catch(() => {}) // so that it does not name what another terminal left unfinished
    const inCloud = new Map<string, string>()
    for (const s of await this.cloud?.status().then(x => x.all, () => []) ?? []) inCloud.set(s.claude_session_id, await this.cloud?.listWords(s) ?? '')
    const all = await Promise.all([...heads].filter(([b]) => b.startsWith('cc/') && isSlug(b.slice(3))).map(async ([b, sha]) => {
      const source = await ws.read(sha, `notes/${b.slice(3)}.md`).catch(() => null)
      try { return source === null ? null : parseNotes(source) } catch { return null }
    }))
    const specs = await ws.specs(heads.get('main') ?? '')
    const isOver = (n: Notes) => ['concluded', 'archived'].includes(specs.get(n.experiment)?.status ?? '')
    const every = all.filter(n => n !== null).sort((a, b) => Number(isOver(a)) - Number(isOver(b)) || (a.updated_at < b.updated_at ? 1 : -1))
    const asleep = every.filter(n => isAsleep(specs.get(n.experiment)))
    const isAll = pick === 'asleep'
    const rows = isAll ? [] : every.filter(n => !asleep.includes(n)).slice(0, 30)
    const resting = asleep.slice(0, isAll ? 100 : 5)
    this.listed = [...rows, ...resting].map(n => n.experiment)
    if (isAll && asleep.length === 0) return 'No session is asleep.'
    if (this.listed.length === 0) return 'No sessions yet. Create one with /lumid:new <title>.'
    const unsummed = new Set<string>()
    for (const n of rows) if (!isOver(n) && await this.sleeper?.needsSummary(app.app, n).catch(() => false)) unsummed.add(n.experiment)
    const used = await this.running().then(l => l.map(r => r.cwd ?? ''), () => null)
    const going = new Set(every.filter(n => !isOver(n)).flatMap(n => [n.experiment, ...n.repos.map(r => r.branch)]))
    // When it is not known where Claude Code is open, no folder is called finished.
    const over = isAll || used === null ? [] : await finished(this.host, await this.host.session.root(), going, used).catch(() => [])
    const lines = (list: Notes[], from: number) => list.map((n, i) => `${from + i + 1}. ${n.experiment}  last used ${plain(n.claude_sessions[0]?.last_used ?? n.updated_at, 10)}`)
    return [
      ...rows.map((n, i) => {
        const last = n.claude_sessions[0]
        const terminal = open.find(t => t.ref === `experiment:${app.app}/${n.experiment}`)
        const away = n.claude_sessions.find(c => inCloud.has(c.id))
        const where = away !== undefined ? inCloud.get(away.id)
          : this.binding?.experiment === n.experiment ? 'open here'
          : terminal ? `open in ${plain(terminal.name, 60)} on ${plain(terminal.machine, 60)}`
          : last ? `${plain(last.machine, 60)}:${plain(last.project_dir, 120)}` : 'not started'
        return `${i + 1}. ${n.experiment}  ${plain(n.updated_at, 16).replace('T', ' ')}  ${where}${isOver(n) ? ', finished' : ''}${unsummed.has(n.experiment) ? ', needs a summary' : ''}`
      }),
      ...(resting.length > 0 ? ['Asleep (opening one wakes it):', ...lines(resting, rows.length)] : []),
      ...(asleep.length > resting.length ? [`and ${asleep.length - resting.length} more${isAll ? '' : ': /lumid:sessions asleep'}`] : []),
      ...(await this.cloud?.restLines().catch(() => []) ?? []),
      ...(await this.cloud?.standby.lines().catch(() => []) ?? []),
      ...(over.length > 0 ? [finishedLine(over)] : []),
      'Switch with /lumid:sessions <number or name>. See what one achieved with /lumid:results <number or name>. Let this one go on in the cloud with /lumid:sessions send.',
      ...(rows.some(n => n.claude_sessions.length > 0 && !n.claude_sessions.some(c => c.machine === this.machine)) ? ['One from another computer goes on here with /lumid:clone <number or name>.'] : []),
    ].join('\n')
  }

  /** Reads only. A session: its notes, pull requests and numbers. `app/experiment`: the numbers of an experiment in any of your apps. */
  private async results(pick: string): Promise<string> {
    const [, other = '', name = ''] = /^(?:experiment:)?([^/\s]+)\/([^/\s]+)$/.exec(pick) ?? []
    const own = this.settings.app
    const id = name !== '' ? name : /^\d+$/.test(pick) ? this.listed[Number(pick) - 1] : pick === '' ? this.binding?.experiment : pick
    if (id === undefined) return pick === '' ? 'This terminal is not working on a Lumid session. Name one: /lumid:results <name>. /lumid:sessions lists them.' : 'There is no session with that number. Run /lumid:sessions to see the list.'
    const ref = parseRef(`experiment:${other || own}/${id}`)
    if (ref === null) return 'That is not a session name.'
    const isSession = ref.app === own
    const missing = isSession ? `There is no session "${ref.id}". /lumid:sessions lists them.` : `There is no experiment "${ref.id}" in an app "${ref.app}" of yours.`
    const none = (error: unknown) => { if (error instanceof ApiError && error.status === 404) return null; throw error }
    const [answer, work, notes] = await Promise.all([
      this.need().call('GET', `/me/apps/${ref.app}/experiments/${ref.id}`, undefined, 10_000).catch(none),
      isSession ? this.need().call('GET', `/me/apps/${ref.app}/work`, undefined, 5_000).catch(() => null) : null,
      isSession ? this.savedNotes(ref.id) : null,
    ])
    if (answer === null && notes === null) return missing
    const e = ((answer as { data?: unknown } | null)?.data ?? {}) as Record<string, unknown>
    const title = plain(e.title, 200) || ref.id
    const question = plain(e.hypothesis, 400) || plain(e.description, 400)
    const numbers = measured(e)
    const body = [
      ...(isSession || question === '' || question === title ? [] : [question]),
      ...(notes === null ? [] : [...noted(notes), ...checked(notes.last_check)]),
      ...shipped(work, ref.id),
      ...(numbers !== '' ? [numbers] : isSession ? [] : ['No results yet.']),
    ]
    return [
      `${title}${title === ref.id ? '' : ` (${ref.id})`}${plain(e.status, 40) === '' ? '' : `, ${plain(e.status, 40)}`}`,
      ...(body.length > 0 ? body : ['Nothing is saved yet. Notes are written while you work.']),
      `In Studio: ${this.settings.lumidUrl}/studio/library/experiments?app=${ref.app}&id=${ref.id}`,
    ].join('\n')
  }

  /** From the session's own branch, or from main when it is finished. */
  private async savedNotes(id: string): Promise<Notes | null> {
    const ws = this.space(await this.appBinding())
    const heads = await ws.fetch()
    for (const branch of [`cc/${id}`, 'main']) {
      const sha = heads.get(branch)
      const source = sha === undefined ? null : await ws.read(sha, `notes/${id}.md`).catch(() => null)
      if (source !== null) try { return parseNotes(source) } catch { return null }
    }
    return null
  }

  /** What was kept of the conversation when the session went to sleep; '' when it never did. */
  private async savedSummary(id: string): Promise<string> {
    const ws = this.space(await this.appBinding())
    const heads = await ws.heads()
    for (const branch of [`cc/${id}`, 'main']) {
      const sha = heads.get(branch)
      const source = sha === undefined ? null : await ws.read(sha, summaryPath(id)).catch(() => null)
      if (source !== null) return summaryBody(source)
    }
    return ''
  }

  /** The newest conversation of a session that was held on this machine and is still saved here. */
  private async heldHere(notes: Notes): Promise<SessionRow | undefined> {
    for (const row of notes.claude_sessions) if (row.machine === this.machine && await this.fileOf(row) !== '') return row
    return undefined
  }

  /** Where Claude Code keeps a conversation of this machine; '' when it is not there. */
  private async fileOf(row: SessionRow): Promise<string> {
    const projects = (await this.host.session.transcriptPath()).replace(/\/[^/]+\/[^/]+$/, '')
    const file = `${projects}/${projectKey(row.project_dir)}/${row.id}.jsonl`
    return await this.host.fs.exists(file) ? file : ''
  }

  /** `/lumid:clone <session> [folder]`: goes on here with a session of another computer, in a new conversation. */
  private async clone(args: string): Promise<string> {
    const [, pick = '', named = ''] = /^(\S+)(?:\s+(.+))?$/.exec(args) ?? []
    if (pick === '') return 'Name the session: /lumid:clone <number or name> [folder]. /lumid:sessions lists them.'
    const id = /^\d+$/.test(pick) ? this.listed[Number(pick) - 1] : pick
    if (id === undefined) return 'There is no session with that number. Run /lumid:sessions to see the list.'
    if (!isSlug(id)) return 'That is not a session name.'
    const ready = await this.prepareClone(id, named)
    if (typeof ready === 'string') return ready
    // This command must end before the conversation can be left.
    this.host.clock.after(200, () => void this.goOn(ready).then(o => this.host.log(o.reason)))
    return `Getting ${id}.`
  }

  /** Looks, and asks. Answers what to do, or why nothing is done. */
  private async prepareClone(id: string, named: string): Promise<Ready | string> {
    const { host } = this
    if (this.cloning !== null) return `Still getting ${this.cloning}. Press 0 in an empty prompt to cancel.`
    const app = await this.appBinding()
    const notes = await this.savedNotes(id)
    if (notes === null) return `There is no session "${id}" with saved notes. /lumid:sessions lists them.`
    if (this.binding?.experiment === id) return 'It is open here already.'
    const last = notes.claude_sessions[0]
    const isLost = last?.machine === this.machine && await this.fileOf(last) === ''
    const held = await this.heldHere(notes)
    if (held !== undefined && !isLost && await host.fs.exists(held.project_dir)) return `Its conversation is on this computer. Open it with /lumid:sessions ${id}`
    const there = isLost ? 'this computer' : plain(last?.machine, 60) || 'another computer'
    const summary = await this.savedSummary(id)
    const cloud = (await this.cloud?.status().catch(() => null))?.all.find(s => notes.claude_sessions.some(c => c.id === s.claude_session_id))
    if (cloud !== undefined) return `It is in the cloud. Bring it back on ${plain(cloud.machine, 60) || there} first: /lumid:sessions ${id}`
    const terminals = await this.need().call('GET', '/me/terminals').then(v => (v as { terminals?: Terminal[] }).terminals ?? [], () => [] as Terminal[])
    const open = terminals.find(t => t.ref === `experiment:${app.app}/${id}` && t.terminal_id !== this.terminalId)

    const root = await host.session.root()
    if (named !== '' && (plain(named, 1_000) !== named || named.startsWith('~') || named.split('/').includes('..'))) return 'Write the folder in full, such as /home/me/work/name.'
    const wanted = named === '' ? '' : (named.startsWith('/') ? named : `${root}/${named}`).replace(/\/+$/, '')
    const repos = repositories(notes)
    let row = repos[0]
    if (repos.length > 1) {
      const names = repos.slice(0, 3).map(r => `${repoName(r.remote)}, branch ${r.branch}`)
      row = repos[names.indexOf(await this.ask(`${id} worked in more than one repository. Which one do you want here?`, [...names, 'Cancel']))]
      if (row === undefined) return NOTHING
    }
    const cloner = new Cloner(host)
    const code = row === undefined ? null : await cloner.look(row, id, root, wanted)
    const YES = 'Go on here'
    const what = code === null ? `No repository was saved with it, so only the notes come, and Claude starts in this folder, ${root}.`
      : code.isThere ? `Its branch ${code.row.branch} is checked out on this computer already. This terminal moves to that folder, ${code.dir}, and pulls what is new.`
      : `${code.base === '' ? `Its repository, ${code.row.remote}, is cloned to ${code.dir}` : `${code.dir} is made, a worktree of ${code.base}`}, on ${code.tip === '' ? `a branch ${code.row.branch}, which is not at the remote` : `the branch ${code.row.branch}, now at ${code.tip.slice(0, 8)}`}. This terminal moves there.`
    const answer = await this.ask([
      `Go on with ${id} on this computer? It was last used on ${there}${last ? `, ${plain(last.last_used, 16).replace('T', ' ')} UTC` : ''}.`,
      what,
      `Claude starts a new conversation and gets the saved notes${summary === '' ? '' : ' and the summary of the last conversation'}. ${held !== undefined || isLost ? 'That conversation cannot be opened here any more.' : `The conversation itself stays on ${there}, because it was never sent to Lumid.`}`,
      ...(code === null ? [] : [code.tip !== '' && code.tip === code.row.head ? `The last commit saved with the notes is there. Changes on ${there} that were not committed are not.` : `Commits on ${there} that were not pushed, and changes that were not committed, do not come along.`]),
      ...(open === undefined ? [] : [`It is open on ${plain(open.machine, 60) || there} now. What happens there from now on does not come here by itself.`]),
      ...(this.binding === null ? [] : [`${this.binding.experiment}, which is open here, is saved first.`]),
    ].join('\n'), [YES, 'Cancel'])
    if (answer !== YES) return NOTHING
    this.cloning = id
    this.isCloneStopped = false
    return { cloner, code, notes, summary, binding: { ref: `experiment:${app.app}/${id}`, app: app.app, experiment: id, workflow: notes.workflow, cloneUrl: app.cloneUrl } }
  }

  /** Its `reason` is to be told to the person in every case. */
  private async goOn({ cloner, code, notes, summary, binding }: Ready): Promise<Outcome> {
    const not = (reason: string, status: Outcome['status'] = 'refused'): Outcome => ({ status, reason })
    const { host } = this
    const { experiment } = binding
    const isStopped = () => this.isCloneStopped
    let isCoded = false
    try {
      this.pending = code === null || code.isThere ? `Opening ${experiment}` : `Getting the code of ${experiment}`
      await this.draw()
      const got = code === null ? null : await cloner.get(code)
      isCoded = code !== null && !code.isThere
      const dir = code?.dir ?? this.root
      const again = isCoded ? ` The code is in ${dir}. To go on there: /lumid:clone ${experiment}` : ''
      if (isStopped() || !(await this.leave(await host.session.id(), isStopped))) return not(`Cancelled.${again}`, 'cancelled')
      if ((await host.session.root()) !== dir) {
        await host.slash('cd', dir) // Claude Code asks the person about a folder it has not worked in
        if ((await host.session.root()) !== dir) return not(`You stayed in this folder.${again} Your conversation from before is saved: /resume brings it back.`)
      }
      const where = code === null || got === null ? '' : `The code is in ${dir}, on the branch ${code.row.branch} at commit ${got.head.slice(0, 8)}. ${got.words}`
      const begun = await host.session.begin(briefing(notes, where, summary))
      if (begun.id === undefined) return not(`Claude Code did not start the conversation.${again}`)
      await this.bind(begun.id, binding)
      this.sessionId = '' // the heartbeat may have been here first, before it was tied
      await this.adopt()
      return { status: 'done', reason: `${experiment} goes on here${code === null ? '' : `, in ${dir}`}. Claude gets the notes${summary === '' ? '' : ' and the summary'} with your first message.${got?.words ? ` CAREFUL: ${got.words}` : ''}`, isSaid: true }
    } catch (error) {
      return not(`${this.explain(error)}${isCoded ? ` The code is in ${code?.dir}.` : ''}`)
    } finally {
      this.cloning = null
      this.pending = null
      await this.draw().catch(() => {})
    }
  }

  /** The app as it is now: its areas and its sessions. */
  private async base(): Promise<Base> {
    const app = await this.appBinding()
    const ws = this.space(app)
    const main = (await ws.fetch()).get('main')
    if (main === undefined) throw new GitError(`the app "${app.app}" has no main branch yet`)
    const [files, names, specs] = await Promise.all([ws.list(main, 'workflows'), ws.grep(main, 'workflows', ['^name:', '^description:']), ws.grep(main, 'experiments', ['^id:', '^title:', '^status:', '^workflow:'])])
    const of = (rows: typeof names, path: string, key: string) => plain(rows.find(r => r.path === path && r.line.startsWith(`${key}:`))?.line.slice(key.length + 1).trim().replace(/^(["'])(.*)\1$/, '$2'), 200)
    const ids = (paths: readonly string[]) => paths.filter(f => f.endsWith('.yaml')).map(f => f.slice(0, -5)).filter(isSlug)
    return {
      app, ws, main,
      areas: ids(files).map(id => ({ id, name: [of(names, `workflows/${id}.yaml`, 'name'), of(names, `workflows/${id}.yaml`, 'description')].filter(Boolean).join('. ') })),
      sessions: ids([...new Set(specs.map(r => r.path.replace(/^experiments\//, '')))]).map(id => {
        const path = `experiments/${id}.yaml`
        return { id, title: of(specs, path, 'title') || id, area: of(specs, path, 'workflow'), isActive: of(specs, path, 'status') === 'active' }
      }),
    }
  }

  /** Writes the new session to the app. Its title was checked before. */
  private async publishSession({ app, ws, main }: Base, title: string, area: string, isAuto: boolean): Promise<Binding> {
    let id = ''
    await ws.publish('main', async now => {
      const parent = now.get('main') ?? main
      id = freeName(slugify(title), await ws.list(parent, 'experiments'), now)
      const text = [
        '# yaml-language-server: $schema=https://xp.io/schemas/app.v2.json',
        `id: ${id}`, `title: ${JSON.stringify(title)}`, `workflow: ${area}`, `question: ${JSON.stringify(title)}`, 'status: active', ...(isAuto ? ['made_by: auto'] : []), 'versions: []', '',
      ].join('\n')
      assertClean(text, { entropy: false })
      return ws.commit([parent], { [`experiments/${id}.yaml`]: text }, `new session: ${id}\n`)
    })
    return { ref: `experiment:${app.app}/${id}`, app: app.app, experiment: id, workflow: area, cloneUrl: app.cloneUrl }
  }

  /** A conversation works on this session from now on. */
  private async takeOn(sessionId: string, binding: Binding): Promise<void> {
    if (sessionId !== this.sessionId) { await this.bind(sessionId, binding); return }
    if (this.binding !== null && this.isDirty) await this.saveBounded(8_000)
    await this.bind(sessionId, binding)
    this.binding = binding
    this.lastSummary = 0 // a first summary at the next chance
    this.prsDue = 0
    if (await this.readState() === 'busy') this.owe() // it was made for what Claude does right now
    void this.save(false)
    this.naming = this.nameIt().catch(() => {})
    await this.draw()
  }

  /** Takes a session back that made itself: its file, its branch, and the folders that hold no work. Null when Lumid did not answer. */
  private async undo(sessionId: string, binding: Binding): Promise<string | null> {
    const { store } = this.host
    const { experiment } = binding
    const isHere = () => sessionId === this.sessionId
    if (isHere() && (this.prs.length > 0 || await this.talk.isPushed())) return `${experiment} has work at GitHub already, so it stays. /lumid:done finishes it.`
    if (isHere()) this.binding = null // no new save begins
    await store.delete(`bind:${sessionId}`)
    let isGone = false
    this.saving = this.saving.then(async () => { // after a save that is under way, which would bring the branch back
      const ws = this.space(binding)
      await ws.publish('main', async heads => {
        const main = heads.get('main')
        return main === undefined || await ws.read(main, `experiments/${experiment}.yaml`) === null ? null : ws.commit([main], { [`experiments/${experiment}.yaml`]: null }, `undo: ${experiment}\n`)
      })
      if ((await ws.fetch()).has(`cc/${experiment}`)) await ws.drop(`cc/${experiment}`)
      isGone = true
    }).catch(() => {})
    await this.saving
    if (!isGone) {
      await this.bind(sessionId, binding)
      if (isHere()) this.binding = binding
      return null
    }
    await store.delete(`pending:${sessionId}`)
    const kept = isHere() ? await this.talk.clear(sessionId) : []
    // The name may still wait for the turn to end.
    void this.naming.then(() => (isHere() && this.binding === null && this.name === experiment ? this.unname() : undefined)).catch(() => {})
    await this.draw()
    return `The session ${experiment} is gone, and this conversation makes no new one by itself.${kept.length > 0 ? ` There is work in ${kept.join(', ')}, so that stays.` : ''}`
  }

  private async create(args: string): Promise<string> {
    const { host } = this
    const m = /(?:^|\s)--area[= ]([^\s]+)/.exec(args)
    const title = args.replace(m?.[0] ?? '', ' ').replace(/\s+/g, ' ').trim()
    if (title === '') return 'Give it a title: /lumid:new <title> [--area <area>]'
    if (title.length > 200) return 'The title is too long (200 characters at most).'
    const wanted = slugify(title)
    if (!isSlug(wanted)) return 'The title needs at least one letter or digit (a-z, 0-9).'
    if ((await clean(t => host.session.redact(t), title)) !== title) return 'The title looks like it holds a password or key, so nothing was created.'

    const base = await this.base()
    const { app, ws, main } = base
    const areas = base.areas.map(a => a.id)
    let area = m?.[1] ?? (areas.length === 1 ? areas[0] : undefined)
    if (area === undefined && areas.length >= 2 && areas.length <= 4) {
      area = await this.ask('Which area does this belong to?', areas)
      if (area === '') return 'Nothing was created.'
    }
    // More than a dialog can offer: the small model picks one, and the question below names it.
    if (area === undefined && areas.length > 4) area = (await decide(host, base, [title], true).catch(() => null))?.area
    if (area === undefined || !areas.includes(area)) {
      return areas.length === 0 ? `The app "${app.app}" has no areas yet.` : `Name an area: /lumid:new ${title} --area <${areas.join(' | ')}>`
    }

    const root = await host.session.root()
    const repo = await readRepo(host, root)
    const id = freeName(wanted, await ws.list(main, 'experiments'), await ws.heads())
    const folder = repo === null ? '' : `${repo.dir}-wt-${id}`
    const WITH = 'Create, with a worktree'
    const HERE = 'Create, for this terminal'
    const choice = await this.ask(
      `Create the Lumid session "${title}" (${id}, area ${area})? This adds experiments/${id}.yaml to the app ${app.app}.${repo === null ? '' : ` A worktree would be ${folder}, on a new branch ${id} from the current commit.`} Go ahead?`,
      repo === null ? [HERE, 'Cancel'] : [WITH, HERE, 'Cancel'],
    )
    if (choice !== WITH && choice !== HERE) return 'Nothing was created.'
    if (choice === WITH && (await host.fs.exists(folder))) return `The folder ${folder} already exists, so nothing was created.`

    const binding = await this.publishSession(base, title, area, false)
    return choice === HERE ? this.createdHere(binding, repo === null) : this.createdApart(binding, repo?.dir ?? '')
  }

  private async createdHere(binding: Binding, isLoose: boolean): Promise<string> {
    await this.takeOn(this.sessionId, binding)
    return `Created ${binding.experiment}. This terminal now works on it.${isLoose && this.section !== '' ? ' Say what you want: Claude finds the repositories and makes a folder for each.' : ''}`
  }

  private async createdApart(binding: Binding, repoDir: string): Promise<string> {
    const { host } = this
    const id = binding.experiment
    const dir = `${repoDir}-wt-${id}`
    const made = await host.process.run(['git', '-C', repoDir, 'worktree', 'add', '-b', id, dir], { cwd: '/', timeoutMs: 120_000 }).catch(() => null)
    if (made === null || made.exitCode !== 0) return `Created ${id}, but git could not make the worktree. ${plain(made?.stderr, 300)}`
    if (this.binding === null) {
      // Nothing to paste: this conversation takes the session on and moves into its folder.
      await this.bind(this.sessionId, binding)
      this.sessionId = ''
      host.clock.after(200, () => void (async () => {
        await host.slash('cd', dir)
        await this.adopt()
      })().catch(() => host.log(`Could not move there by itself. Type: /cd ${dir}`)))
      return `Created ${id}. This terminal moves to ${dir}.`
    }
    const next = crypto.randomUUID()
    await this.bind(next, binding)
    return `Created ${id}. Start it with:\ncd ${quote(dir)} && claude --session-id ${next}`
  }

  private async done(): Promise<string> {
    const b = this.binding
    if (b === null) return 'This terminal is not working on a Lumid session.'
    const YES = 'Finish it'
    if ((await this.ask(`Finish the Lumid session ${b.experiment}? Its notes are merged to main and it is marked as concluded. Your code, branches and worktrees stay as they are. Finish it?`, [YES, 'Cancel'])) !== YES) return 'Nothing was changed.'
    this.rows = await this.host.session.messages({ last: 60 }).then(r => r ?? this.rows)
    await this.save(true)
    if (this.saveProblem !== '') return `Not finished: ${this.saveProblem}.`
    const ws = this.space(b)
    await ws.publish('main', async heads => {
      const main = heads.get('main')
      const notes = heads.get(`cc/${b.experiment}`)
      if (main === undefined || notes === undefined) throw new GitError('the notes are not on the server')
      const spec = await ws.read(main, `experiments/${b.experiment}.yaml`)
      const text = await ws.read(notes, `notes/${b.experiment}.md`)
      if (spec === null || text === null) throw new GitError('the session is not in the app')
      const ended = /^status:.*$/m.test(spec) ? spec.replace(/^status:.*$/m, 'status: concluded') : `${spec.replace(/\n*$/, '\n')}status: concluded\n`
      return ws.commit([main, notes], { [`experiments/${b.experiment}.yaml`]: ended, [`notes/${b.experiment}.md`]: text }, `done: ${b.experiment}\n`)
    })
    await this.cloud?.standby.endAll(b.ref)
    const preview = await this.runs?.stopPreview()
    if (this.runs?.preview === null) await this.reportNow()
    await this.host.store.delete(`bind:${this.sessionId}`)
    await this.host.store.delete(`pending:${this.sessionId}`)
    this.binding = null
    await this.draw()
    return `Finished ${b.experiment}. Its notes are on main.${preview ? ` ${preview}` : ''}`
  }

  private async report(text: string): Promise<string> {
    if (text === '') return 'Say what went wrong: /lumid:report <what went wrong>'
    const note = (await clean(t => this.host.session.redact(t), text)).slice(0, 2_000)
    const YES = 'Send it'
    if ((await this.ask(`Send this to Lumid, exactly as written here and nothing else? "${note}"`, [YES, 'Cancel'])) !== YES) return 'Nothing was sent.'
    await this.need().call('POST', '/me/feedback', { app: this.settings.app, kind: 'wrong', label: 'problem report', note }, 5_000)
    return 'Sent. Thank you.'
  }
}
