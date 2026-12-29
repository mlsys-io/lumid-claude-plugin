// Opening another session in this terminal. The only input is a reference; everything else is looked up with our own token
// and checked. A command shown to the person is printed, never run.
import { isCloneUrl, isUuid, parseRef, plain, quote } from './refs'

export type Outcome = { status: 'done' | 'refused' | 'cancelled'; reason: string }
export type Running = { sessionId: string; kind: string; id: string; name: string; pid: number }

export type Target = { ref: string; app: string; experiment: string; sessionId: string; projectDir: string; cloneUrl: string }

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
  load(id: string): Promise<{ id?: string | undefined; skip?: string | undefined }>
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
  const id = a.session_id
  const here = await d.here()
  if (id === here.sessionId) return { status: 'done', reason: 'It is already open here.' }

  const machine = plain(a.machine, 100)
  if (machine !== '' && machine !== d.machine) return refused(`It was last used on ${machine}. ${elsewhere}`)

  let running: Running[]
  try { running = await d.running() } catch { return refused('Could not check whether it is already open in another terminal, so nothing was opened.') }
  const other = running.find(r => r.sessionId === id)
  if (other) {
    return other.kind === 'background'
      ? refused(`It is running in the background. Run: claude attach ${quote(other.id || id)}`)
      : refused(`It is already open in another terminal on this machine (${plain(other.name, 60) || 'no name'}, process ${other.pid}). Go to that window.`)
  }

  const dir = typeof a.project_dir === 'string' && a.project_dir.startsWith('/') && plain(a.project_dir, 1000) === a.project_dir ? a.project_dir : ''
  if (dir !== here.root) return refused(`It belongs to another folder. Run: ${dir === '' ? '' : `cd ${quote(dir)} && `}claude --resume ${id}`)
  return { ref: ref.text, app, experiment: ref.kind === 'experiment' ? ref.id : '', sessionId: id, projectDir: dir, cloneUrl }
}

const LIFETIME = 10 * 60_000

export class Swapper {
  private current: { key: string; stop: boolean; isLoading: boolean } | null = null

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
    const me = { key, stop: false, isLoading: false }
    this.current = me
    try {
      return await this.run(refText, me)
    } catch {
      return refused('Something went wrong, so nothing was opened.')
    } finally {
      if (this.current === me) this.current = null
      await this.deps.notice(null).catch(() => {})
    }
  }

  private async run(refText: unknown, me: { stop: boolean; isLoading: boolean }): Promise<Outcome> {
    const d = this.deps
    const until = (await d.now()) + LIFETIME
    const cancelled: Outcome = { status: 'cancelled', reason: 'Cancelled in the terminal.' }
    const first = await plan(refText, d)
    if ('status' in first) return first
    const name = first.experiment || first.ref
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
      await d.save()
      if (me.stop) return cancelled
      // The person may have started a turn, or opened the session elsewhere, while the notes were saved.
      if ((await d.here()).state !== 'idle') continue
      const target = await plan(refText, d)
      if ('status' in target) return target
      if (me.stop) return cancelled
      me.isLoading = true
      try {
        const r = await d.load(target.sessionId)
        if (r.id !== target.sessionId) return refused(`Claude Code did not open it${r.skip ? `: ${plain(r.skip, 200)}` : '.'}`)
      } catch (error) {
        me.isLoading = false
        const why = error instanceof Error ? error.message : ''
        // Refused by Claude Code with nothing changed: a turn or a dialog began in between.
        if (/a turn|a dialog/.test(why)) { await d.sleep(500); continue }
        if (/no session of that id/.test(why)) return refused('Its conversation is no longer saved on this machine.')
        return refused('Claude Code could not open it.')
      }
      await d.opened(target)
      return { status: 'done', reason: '' }
    }
  }
}
