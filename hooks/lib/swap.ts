// Opening another session in this terminal. The only input is a reference; everything else is looked up with our own token
// and checked. A command shown to the person is printed, never run.
import type { Taken } from './move'
import { NotAsked } from './question'
import { isCloneUrl, isUuid, parseRef, plain, quote } from './refs'

export type Outcome = { status: 'done' | 'refused' | 'cancelled'; reason: string
  /** The person was told the reason already. */
  isSaid?: boolean
}
export type Running = { sessionId: string; kind: string; id: string; name: string; pid: number; cwd?: string }

export type Target = { ref: string; app: string; experiment: string; sessionId: string; projectDir: string; cloneUrl: string
  /** The other terminal of this machine that has it open. */
  holder: Running | null
  /** It is in the cloud. */
  isAway: boolean
  /** To be said once it is open. */
  news: string
}

export type SwapDeps = {
  resolve(ref: string): Promise<unknown>
  machine: string
  xpUrl: string
  /** The session and project folder here, now. */
  here(): Promise<{ sessionId: string; root: string; state: 'idle' | 'busy' | 'waiting' }>
  /** Every Claude Code on this machine, this one left out; throws when it cannot tell. */
  running(): Promise<Running[]>
  /** Saves the notes of the session we are leaving; bounded, never throws. */
  save(): Promise<void>
  ask(question: string, options: string[]): Promise<string>
  /** Has the other terminal let go of the conversation. */
  take(sessionId: string, isStopped: () => boolean): Promise<Taken>
  /** The newest conversation of an experiment that was held on this machine, when it is saved here. `since`: where it went on after that. */
  mine(experiment: string): Promise<{ sessionId: string; projectDir: string; since: string } | null>
  /** Is the conversation in the cloud? */
  away(sessionId: string): Promise<'no' | 'ours' | 'theirs'>
  /** Brings it back from there, after asking. Answers the conversation to open: the same one, unless it went on here too. */
  bring(sessionId: string, isStopped: () => boolean, moving: (state: 'waiting' | 'busy') => void): Promise<Outcome | { sessionId: string }>
  load(id: string): Promise<{ id?: string | undefined; skip?: string | undefined }>
  /** Leaves the conversation, which stays saved, for an empty one. */
  clear(): Promise<{ id?: string | undefined; skip?: string | undefined }>
  /** `/cd`, as if the person had typed it: Claude Code asks them first about a folder it has not worked in. */
  cd(dir: string): Promise<void>
  isFolder(path: string): Promise<boolean>
  opened(target: Target): Promise<void>
  notice(text: string | null): Promise<void>
  sleep(ms: number): Promise<void>
  now(): Promise<number>
}

const refused = (reason: string): Outcome => ({ status: 'refused', reason })

/** Decides whether the reference can be opened here, or says exactly what the person can run instead. */
export async function plan(refText: unknown, d: SwapDeps): Promise<Outcome | Target> {
  const ref = parseRef(refText)
  if (ref === null) return refused('That is not a Lumid reference.')
  let raw: unknown
  try { raw = await d.resolve(ref.text) } catch { return refused('Lumid could not look this up. Try again.') }
  const a = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  if (a.ref !== ref.text) return refused('Lumid answered for something else, so nothing was opened.')
  const app = ref.app || (typeof a.app === 'string' ? a.app : '')
  const checkout = (typeof a.checkout === 'object' && a.checkout !== null ? a.checkout : {}) as Record<string, unknown>
  const branch = typeof checkout.value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/.test(checkout.value) && !checkout.value.includes('..') ? checkout.value : ''
  const cloneUrl = isCloneUrl(a.clone_url, d.xpUrl, app) ? a.clone_url : ''
  const elsewhere = cloneUrl === '' || branch === ''
    ? 'Open it from Lumid Studio.'
    : `Run: git clone ${quote(cloneUrl)} && cd ${quote(app)} && git switch ${checkout.kind === 'sha' ? '--detach ' : ''}${quote(branch)} && claude "/mcp__lumid__open ${ref.text}"`

  if (!isUuid(a.session_id)) return refused(`It has no saved Claude Code session yet. ${elsewhere}`)
  let id = a.session_id
  const here = await d.here()
  const isAway = (await d.away(id)) !== 'no'
  const machine = plain(a.machine, 100)
  const canClone = ref.kind === 'experiment' && cloneUrl !== ''
  let folder = a.project_dir
  let news = ''
  if (machine !== '' && machine !== d.machine && !isAway) {
    const mine = canClone ? await d.mine(ref.id).catch(() => null) : null
    if (mine === null) return refused(`It was last used on ${machine}. ${canClone ? `To go on with it here, type: /lumid:clone ${ref.id}` : elsewhere}`)
    ;({ sessionId: id, projectDir: folder } = mine)
    news = `This is the conversation of this computer. The work went on after it on ${mine.since}: /lumid:results shows you and Claude the notes, and git pull brings the code that was pushed.`
  }
  if (id === here.sessionId) {
    return isAway ? refused(`It is in the cloud, and this terminal shows it as it was before. Type /clear, then /lumid:sessions ${ref.id}`) : { status: 'done', reason: 'It is already open here.' }
  }

  let running: Running[]
  try { running = await d.running() } catch { return refused('Could not check whether it is already open in another terminal, so nothing was opened.') }
  const holder = running.find(r => r.sessionId === id) ?? null
  if (holder?.kind === 'background') return refused(`It is running in the background. Run: claude attach ${quote(holder.id || id)}`)

  const dir = typeof folder === 'string' && folder.startsWith('/') && plain(folder, 1000) === folder ? folder : ''
  const target: Target = { holder, isAway, ref: ref.text, app, experiment: ref.kind === 'experiment' ? ref.id : '', sessionId: id, projectDir: dir, cloneUrl, news }
  if (isAway) return target
  if (dir === '') return refused(`It belongs to another folder. Run: claude --resume ${id}`)
  if (dir !== here.root && !(await d.isFolder(dir))) return refused(`Its folder ${quote(dir)} is not on this machine any more. ${canClone ? `To go on with it in a new folder, type: /lumid:clone ${ref.id}` : elsewhere}`)
  return target
}

/** Studio knows by these first words that the session is still open elsewhere, and then offers no command that would split it. */
const OPEN = 'It is already open in another terminal'
const MOVE = 'Move it here'

const LIFETIME = 10 * 60_000

type Request = { key: string; stop: boolean; isLoading: boolean
  /** Where this terminal was before it was emptied to change folders. */
  from: { sessionId: string; root: string } | null
  /** Where the conversation was, when it has left there already. */
  left: '' | 'closed there' | 'back from the cloud'
}

export class Swapper {
  private current: Request | null = null

  /** What Studio is told while a session is moved here. For an idle terminal it would offer the command that opens the session a second time. */
  moving: 'waiting' | 'busy' | null = null

  constructor(readonly deps: SwapDeps) {}

  get isPending(): boolean { return this.current !== null }

  /** False once the session is being bound: that step cannot be taken back. */
  cancel(): boolean {
    if (this.current === null || this.current.isLoading) return false
    this.current.stop = true
    return true
  }

  /** A newer request replaces one that still waits. */
  async open(key: string, refText: unknown): Promise<Outcome> {
    while (this.current !== null) {
      this.cancel()
      await this.deps.sleep(100)
    }
    const me: Request = { key, stop: false, isLoading: false, from: null, left: '' }
    this.current = me
    try {
      const outcome = await this.run(refText, me).catch(error => refused(error instanceof NotAsked ? error.message : 'Something went wrong, so nothing was opened.'))
      if (outcome.status === 'done' || me.from === null || await this.goBack(me.from)) return outcome
      return { ...outcome, reason: `${outcome.reason} Your conversation is saved: /resume brings it back.` }
    } finally {
      if (this.current === me) this.current = null
      await this.deps.notice(null).catch(() => {})
    }
  }

  private async run(refText: unknown, me: Request): Promise<Outcome> {
    const d = this.deps
    const until = (await d.now()) + LIFETIME
    const cancelled: Outcome = { status: 'cancelled', reason: 'Cancelled in the terminal.' }
    const first = await plan(refText, d)
    if ('status' in first) return first
    const name = first.experiment || first.ref
    let held: Target | null = first.holder === null ? null : first
    let away: Target | null = first.isAway ? first : null
    let opens = ''
    const busy = refused('This terminal stayed busy for 10 minutes. Press the button again.')
    for (;;) {
      if (me.stop) return cancelled
      if ((await d.now()) > until) return busy
      await d.notice((await d.here()).state === 'idle' ? `Opening ${name}` : `Opening ${name} when this turn ends`)
      while ((await d.here()).state !== 'idle') {
        if (me.stop) return cancelled
        if ((await d.now()) > until) return busy
        await d.sleep(500)
      }
      if (held !== null) {
        const moved = await this.move(held, name, me).finally(() => { this.moving = null })
        if (moved !== null) return moved
        me.left = 'closed there'
        held = null
        continue
      }
      if (away !== null) {
        const back = await d.bring(away.sessionId, () => me.stop, state => { this.moving = state }).finally(() => { this.moving = null })
        if ('status' in back) return back
        // Its notes still name the conversation that was sent, which can be another one now.
        opens = back.sessionId
        me.left = 'back from the cloud'
        away = null
        continue
      }
      await d.save()
      if (me.stop) return cancelled
      // The person may have started a turn, or opened the session elsewhere, while the notes were saved.
      if ((await d.here()).state !== 'idle') continue
      const target = await plan(refText, d)
      if ('status' in target) return target
      if (target.holder !== null) { held = target; continue }
      if (me.stop) return cancelled
      me.isLoading = true
      try {
        if (!(await this.enter(target, me))) {
          return me.left !== ''
            ? refused(`It is ${me.left}, and you stayed in this folder. Run: cd ${quote(target.projectDir)} && claude --resume ${opens || target.sessionId}`)
            : { status: 'cancelled', reason: 'Nothing was moved.' }
        }
        const id = opens || target.sessionId
        const r = await d.load(id)
        if (r.id !== id) return refused(`Claude Code did not open it${r.skip ? `: ${plain(r.skip, 200)}` : '.'}`)
      } catch (error) {
        me.isLoading = false
        const why = error instanceof Error ? error.message : ''
        // Refused by Claude Code with nothing changed: a turn or a dialog began in between.
        if (/a turn|a dialog/.test(why)) { await d.sleep(500); continue }
        if (/no session of that id/.test(why)) return refused('Its conversation is no longer saved on this machine.')
        return refused('Claude Code could not open it.')
      }
      await d.opened({ ...target, sessionId: opens || target.sessionId })
      return { status: 'done', reason: target.news }
    }
  }
  /**
   * Has this terminal work in the session's folder; false when the person, or Claude Code, would not. `/cd` takes the
   * conversation that is open along to the new folder, so it is left for an empty one first and stays where it was.
   */
  private async enter(target: Target, me: Request): Promise<boolean> {
    const d = this.deps
    const here = await d.here()
    if (here.root === target.projectDir) return true
    if ((await d.clear()).skip !== undefined) return false
    me.from ??= { sessionId: here.sessionId, root: here.root }
    // Claude Code may ask the person about the folder, and an idle terminal would be offered to Studio as not answering.
    this.moving = 'waiting'
    try { await d.cd(target.projectDir) } finally { this.moving = null }
    return (await d.here()).root === target.projectDir
  }

  /** To the folder and the conversation that this terminal had; false when that did not work. */
  private async goBack(from: { sessionId: string; root: string }): Promise<boolean> {
    const d = this.deps
    try {
      if ((await d.here()).root !== from.root) await d.cd(from.root)
      return (await d.load(from.sessionId)).id === from.sessionId
    } catch { return false }
  }

  /** The conversation is open in another terminal. Null when that one has let go of it and it can be opened here. */
  private async move(target: Target, name: string, me: { stop: boolean }): Promise<Outcome | null> {
    const d = this.deps
    const other = target.holder
    const where = `another terminal on this machine (${plain(other?.name, 60) || 'no name'}, process ${other?.pid})`
    const folder = (await d.here()).root === target.projectDir ? '' : ` This terminal then moves to its folder, ${target.projectDir}.`
    this.moving = 'waiting'
    const answer = await d.ask(
      `${name} is open in ${where}. Move it here? That terminal finishes its turn, saves its notes and starts an empty conversation. Background commands it started go on there.${folder}`,
      [MOVE, 'Leave it there'])
    if (answer !== MOVE) return { status: 'cancelled', reason: 'Nothing was moved.' }
    this.moving = 'busy'
    await d.notice(`Waiting for the other terminal to let go of ${name}`)
    const taken = await d.take(target.sessionId, () => me.stop)
    if (taken === 'stopped') return { status: 'cancelled', reason: 'Cancelled in the terminal.' }
    if (taken === 'kept') return refused(`${OPEN}, which kept it.`)
    if (taken === 'busy') return refused(`${OPEN}, which stayed busy for 10 minutes, so nothing was moved.`)
    const until = (await d.now()) + 10_000
    // Also after silence: it may have been closed by hand in the meantime.
    for (;;) {
      const isOpen = await d.running().then(l => l.some(r => r.sessionId === target.sessionId), () => true)
      if (!isOpen) break
      if (taken === 'silent') return refused(`It is already open in ${where}, which did not answer. Go to that window. To move it from there next time, update the Lumid plugin and restart Claude Code in it.`)
      if ((await d.now()) > until) return refused('The other terminal let go of it, but Claude Code still lists it as open. Try again.')
      await d.sleep(500)
    }
    return null
  }
}
