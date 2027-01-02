// The commands /lumid:check and /lumid:preview, and what runs because of them. Both go on in the background: the prompt is
// free, and the result comes as a line in the terminal.
import { Check } from './check'
import { GitError } from './git'
import type { Host } from './host'
import type { Tree } from './pack'
import { Packer, sentWords, without } from './pack'
import type { Live } from './preview'
import { exposed, Preview, PreviewError } from './preview'
import type { Recipe, Step } from './recipe'
import { EXAMPLE, FILE, parseRecipe, propose, RecipeError } from './recipe'
import type { LastCheck } from './notes'
import type { Question } from './question'
import { NotAsked, shortNames } from './question'
import { plain } from './refs'
import type { Sandboxes } from './sandbox'

const RUN = 'Run it'
const LOOK_EVERY = 60_000

export type RunsDeps = {
  host: Host
  boxes: Sandboxes
  home: string
  /** What the preview belongs to: the Lumid session when there is one, else this conversation. */
  owners: () => string[]
  ask: (question: Question, options: string[]) => Promise<string>
  /** Asked when a check starts: what keeps its result with the Lumid session it was started in. Null without one. */
  keeper: () => ((last: LastCheck) => Promise<void>) | null
  /** Something to show or to tell Lumid has changed. */
  changed: () => Promise<void>
}

export class Runs {
  preview: Live | null = null
  /** When `preview` last changed; 0 when it did not. */
  previewAt = 0
  private check: Check | null = null
  private report = ''
  private starting: { preview: Preview; isStopped: boolean } | null = null
  private isPreparing = false
  private lookDue = 0
  private readonly packer: Packer

  constructor(private readonly d: RunsDeps) { this.packer = new Packer(d.host, d.home) }

  /** For the line above the prompt. */
  get words(): string[] {
    const out: string[] = []
    if (this.check !== null) out.push(this.check.progress)
    if (this.starting !== null) out.push('starting the preview')
    if (this.preview !== null) {
      const t = new Date(this.preview.endsAt)
      out.push(`preview until ${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`)
    }
    return out
  }

  /** Claude Code draws a notice as one line, so each line is one. */
  private say(text: string): void {
    for (const line of text.split('\n')) this.d.host.log(line)
  }

  // ---- asking

  /**
   * The recipe and the commit, once the person has agreed to them; or the words why not. They are asked once for each
   * repository and all its worktrees, and again when a command changes or another file looks like a secret.
   */
  private async prepare(kind: 'check' | 'preview'): Promise<{ tree: Tree; recipe: Recipe } | string> {
    const { host } = this.d
    let tree = await this.packer.read(await host.session.root())
    const path = `${tree.dir}/${FILE}`
    let source: string | null = (await host.fs.exists(path)) ? await host.fs.read(path) : null
    const isNew = source === null
    if (source === null && kind === 'check') {
      const [pkg, make] = await Promise.all([this.packer.file(tree, 'package.json'), this.packer.file(tree, 'Makefile')])
      source = propose(new Set(tree.files), pkg, make)
    }
    const recipe = source === null ? null : parseRecipe(source)
    const steps: Step[] = recipe === null ? [] : kind === 'check' ? recipe.check : recipe.preview === null ? [] : [recipe.preview]
    if (source === null || recipe === null || steps.length === 0) {
      return `There is no ${kind === 'check' ? 'test command' : 'preview'} for this repository yet. Write it in ${path}, for example:\n${EXAMPLE}`
    }
    tree = without(tree, recipe.skip)
    const facts = JSON.stringify([kind, steps, tree.risky, ...(recipe.skip.length > 0 ? [recipe.skip] : [])])
    const key = `agreed:${tree.common}`
    const held = await host.store.get(key)
    const agreed = Array.isArray(held) ? held.filter(x => typeof x === 'string') : []
    if (isNew || !agreed.includes(facts)) {
      const answer = await this.d.ask([
        `${kind === 'check' ? (steps.length === 1 ? 'Run this check in a Lumid sandbox?' : `Run these checks in ${steps.length} Lumid sandboxes?`) : 'Run this preview in a Lumid sandbox?'}`,
        { rank: 1, full: steps.map(s => `  ${s.name}: ${s.run}   (${s.size}${s.isDocker ? ', Docker' : ''}, at most ${s.minutes} min)`).join('\n'),
          short: `  ${shortNames(steps.map(s => s.name), 24)}. CAREFUL: read the commands above before you agree.` },
        `Sent there: ${sentWords(tree)}.`,
        ...(tree.risky.length > 0 ? [{ rank: 2, full: `CAREFUL: ${tree.risky.length === 1 ? 'this file looks' : `these ${tree.risky.length} files look`} like holding a secret, and would be sent too: ${tree.risky.slice(0, 6).map(f => plain(f, 80)).join(', ')}${tree.risky.length > 6 ? ', ...' : ''}`,
          short: `CAREFUL: ${tree.risky.length === 1 ? '1 file looks' : `${tree.risky.length} files look`} like holding a secret, and would be sent too.` }] : []),
        ...(kind === 'preview' ? ['Only somebody with the link can open it. The link is shown here and, for a Lumid session, to you in Studio.'] : []),
        `A sandbox is a machine at Lumid and uses your Lumid credit while it runs. ${isNew ? `The command is saved in ${FILE}, where you can edit it. ` : `The commands come from ${FILE}. `}You are asked again only when a command changes or another file looks like a secret.`,
      ], [RUN, 'Cancel'])
      if (answer !== RUN) return 'Nothing was sent.'
      if (isNew) await host.fs.write(path, source)
      await host.store.set(key, [...agreed.filter(x => x !== facts), facts].slice(-20))
    }
    return { tree, recipe }
  }

  private explain(error: unknown): string {
    if (error instanceof NotAsked) return error.message
    if (error instanceof RecipeError) return `${error.message}. Nothing was sent.`
    if (error instanceof PreviewError) return error.message
    if (error instanceof GitError) return `That did not work: ${error.message}. Nothing was sent.`
    return 'That did not work.'
  }

  // ---- check

  async checkCommand(args: string): Promise<string> {
    if (args === 'result') return this.report || 'There is no result yet.'
    if (args === 'stop') {
      if (this.check === null) return 'No check is running.'
      this.check.stop()
      return 'Stopping the check.'
    }
    if (args !== '') return 'Use /lumid:check, /lumid:check result or /lumid:check stop.'
    if (this.check !== null) return `Still ${this.check.progress}. Stop it with /lumid:check stop.`
    if (this.isPreparing) return 'Something is being prepared already.'
    this.isPreparing = true
    try {
      const got = await this.prepare('check')
      if (typeof got === 'string') return got
      const { tree, recipe } = got
      const pieces = await this.packer.pack(tree)
      const check = new Check(this.d.host, this.d.boxes, tree, recipe.check)
      this.check = check
      void this.finish(check, pieces)
      return `Checking in ${recipe.check.length === 1 ? 'a sandbox' : `${recipe.check.length} sandboxes`}: ${recipe.check.map(s => s.name).join(', ')}. Sent: ${sentWords(tree)}. The result comes here; stop it with /lumid:check stop.`
    } catch (error) { return this.explain(error) } finally { this.isPreparing = false }
  }

  private async finish(check: Check, pieces: readonly string[]): Promise<void> {
    const { changed } = this.d
    const keep = this.d.keeper()
    await changed().catch(() => {})
    await check.run(pieces, changed).catch(() => {})
    this.report = check.report()
    this.check = null
    await changed().catch(() => {})
    this.say(`${this.report}\nClaude has not seen this. To show it: /lumid:check result`)
    const last = check.last(new Date(await this.d.host.clock.now()).toISOString())
    if (keep !== null && last !== null) await keep(last)
  }

  // ---- preview

  async previewCommand(args: string): Promise<string> {
    if (args === 'stop') return (await this.stopPreview()) ?? 'No preview is running.'
    if (args !== '') return 'Use /lumid:preview or /lumid:preview stop.'
    if (this.starting !== null) return 'The preview is still starting. Stop it with /lumid:preview stop.'
    if (this.isPreparing) return 'Something is being prepared already.'
    this.isPreparing = true
    try {
      const [owner = ''] = this.d.owners()
      const got = await this.prepare('preview')
      if (typeof got === 'string') return got
      const { tree, recipe } = got
      await this.load()
      if (this.preview?.head === tree.head) return `This commit is running already: ${this.preview.url}\nStop it with /lumid:preview stop.`
      const pieces = await this.packer.pack(tree)
      const said = this.preview === null ? null : await this.stopPreview()
      if (this.preview !== null) return said ?? 'The preview that is running could not be stopped.'
      if (recipe.preview === null) return 'Nothing was sent.'
      const starting = { preview: new Preview(this.d.host, this.d.boxes), isStopped: false }
      this.starting = starting
      void this.open(starting, owner, tree, recipe.preview, pieces)
      return `Starting the preview in a sandbox. Sent: ${sentWords(tree)}. The link comes here${owner.startsWith('experiment:') ? ' and on the session in Studio' : ''}.`
    } catch (error) { return this.explain(error) } finally { this.isPreparing = false }
  }

  private async open(starting: NonNullable<Runs['starting']>, owner: string, tree: Tree, step: NonNullable<Recipe['preview']>, pieces: readonly string[]): Promise<void> {
    const { changed, host } = this.d
    await changed().catch(() => {})
    let said: string
    try {
      const live = await starting.preview.start(tree, step, pieces, () => starting.isStopped)
      await host.store.set(`preview:${owner}`, live)
      if (this.d.owners().includes(owner)) { this.preview = live; this.previewAt = await host.clock.now() }
      this.lookDue = (await host.clock.now()) + LOOK_EVERY
      said = `Preview of ${tree.head.slice(0, 8)}: ${live.url}\nAnybody with this link can open it. It stops in ${step.minutes} minutes, with /lumid:done, or with /lumid:preview stop.`
    } catch (error) { said = this.explain(error) }
    this.starting = null
    await changed().catch(() => {})
    this.say(said)
  }

  /** Reads which preview belongs to this session. A preview that has reached its time is forgotten. */
  async load(): Promise<void> {
    const { host } = this.d
    const now = await host.clock.now()
    let found: Live | null = null
    for (const owner of this.d.owners()) {
      const p = (await host.store.get(`preview:${owner}`)) as Live | undefined
      if (p === undefined) continue
      if (p.endsAt <= now) { await host.store.delete(`preview:${owner}`); this.previewAt = now } else found ??= p
    }
    if (found?.sandbox !== this.preview?.sandbox) this.previewAt = now
    this.preview = found
  }

  private async forget(): Promise<void> {
    const gone = this.preview?.sandbox
    for (const owner of this.d.owners()) {
      const p = (await this.d.host.store.get(`preview:${owner}`)) as Live | undefined
      if (p?.sandbox === gone) await this.d.host.store.delete(`preview:${owner}`)
    }
    this.preview = null
    this.previewAt = await this.d.host.clock.now()
  }

  /** Null when there is none. */
  async stopPreview(): Promise<string | null> {
    if (this.starting !== null) { this.starting.isStopped = true; return 'Stopping the preview.' }
    await this.load()
    if (this.preview === null) return null
    try { await this.d.boxes.kill(this.preview.sandbox) } catch {
      return `Lumid did not answer, so the preview may still run. It stops by itself within ${Math.ceil((this.preview.endsAt - (await this.d.host.clock.now())) / 60_000)} minutes. Try /lumid:preview stop again.`
    }
    await this.forget()
    await this.d.changed()
    return 'The preview is stopped.'
  }

  /** Now and then: is the preview still there, and still closed to others? */
  async look(): Promise<void> {
    const { boxes, host } = this.d
    await this.load()
    const now = await host.clock.now()
    if (this.preview === null || now < this.lookDue) return
    this.lookDue = now + LOOK_EVERY
    const { sandbox } = this.preview
    let state = ''
    try { state = await new Preview(host, boxes).state(sandbox) } catch {
      if (await boxes.isLive(sandbox)) return
    }
    if (this.preview?.sandbox !== sandbox) return
    if (state === 'ready') return
    await boxes.kill(sandbox)
    await this.forget()
    this.say(state.startsWith('exposed') ? exposed(state) : 'The preview has ended.')
  }

  /** At exit. A check nobody waits for is stopped; a preview that runs stays until its time. */
  async end(timeoutMs: number): Promise<void> {
    if (this.starting !== null) this.starting.isStopped = true
    await Promise.allSettled([this.check?.abandon(timeoutMs), this.starting?.preview.abandon(timeoutMs)])
  }
}
