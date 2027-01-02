// A session that goes on in the cloud by itself when this computer is gone. The person agrees once, for one conversation. From then on a copy of
// it sleeps in a sandbox and is brought up to date while they work. Lum.id starts Claude in that copy, and only when this terminal was silent
// for five minutes in the middle of work.
//
// The copy holds no login: only a code that lum.id trades for one when it has decided to start. Nothing is copied while Claude works there, and
// what was said here after the last copy is never lost: a conversation that went on in both places comes home as two.
import type { Binding } from '../../types'
import { ApiError } from './api'
import type { Cloud, CloudDeps, Parcel, Sent, Session } from './cloud'
import { binKey, digest, FOLDER, HOURS, RUNNER, stateWords, utf8 } from './cloud'
import { GitError } from './git'
import type { Part } from './question'
import { plain } from './refs'
import { SandboxError } from './sandbox'

export const BY_ITSELF = 'Go on by itself when this computer is gone'
export const NOT_BY_ITSELF = 'Stop going on by itself'
export const YES = 'Yes, until it is finished'
const QUIET = 2 * 60_000
const EVERY = 10 * 60_000
const AWAY = 4 * 60_000 // lum.id waits for five minutes, so after less than this nothing can have started there
const AWAKE = 15 * 60 // seconds that the copy is up for one update
const IN_CLOUD = 'The one in the cloud'
const HERE = 'This one here'
const LATER = 'Ask me later'
const SAY = 'The computer you worked on is gone, and you go on in a copy of it in the cloud, as it was when it was last brought up to date. Background commands do not run any more, and it can take long until somebody answers a question. '
  + 'Look at how things stand, and go on with what you were asked to do. If all of it is done already, say so and stop.'

export type Doing = 'working' | 'waiting' | 'idle'
type Stand = {
  conversation: string; binding: Binding; model: string; mode: string
  /** Files that look like holding a secret, which the person agreed to. */
  agreed: string[]
  /** '' while there is no copy. */
  sandbox: string
  sent: Sent | null
  /** What is being put in place there. Whether it was is only known in the sandbox when this computer goes away meanwhile. */
  next?: Sent
  trees: Record<string, string>
  seen: string
  at: number
  /** The person said yes, and lum.id has not heard it. */
  isNew: boolean
  isCodeThere: boolean
  said: Doing | ''
  /** New files that look like holding a secret: until they are gone, or the person agrees again, nothing is copied. */
  held: string[]
}

const standKey = (conversation: string) => `standby:${conversation}`

/** The question that has to be answered with yes, once. */
export function standbyWords(name: string, what: readonly Part[], terms: readonly Part[]): Part[] {
  return [
    `Let ${name} go on in the cloud by itself when this computer is gone? Nothing moves now.`,
    'From now on a copy sleeps in a sandbox of yours, and these leave this computer, again each time something changed (after two quiet minutes, or every ten):',
    ...what,
    { rank: 1, full: `What Claude reads from now on goes there too. A new file that looks like holding a secret stops the copying, and you are told.`, short: 'What Claude reads from now on too. A new file that looks like a secret stops it.' },
    `When this computer is silent for five minutes in the middle of work, Claude goes on there, up to ${HOURS} hours at a time and three times without you. When Claude waited for you or was done, the copy just sleeps.`,
    ...terms,
    `This counts until you finish the session with /lumid:done, or choose "${NOT_BY_ITSELF}" in /lumid:sessions send.`,
  ]
}

export class Standby {
  /** `sandbox`: the new one, while nobody else knows of it. */
  private copying: { conversation: string; isStopped: boolean; sandbox: string } | null = null
  /** Whether the session is finished or asleep, as the app has it. */
  isOver: (binding: Binding) => Promise<boolean> = async () => false
  /** The question which one goes on, while it is open. */
  asking: Promise<string> | null = null
  private laterUntil = 0
  private checkDue = 0
  private tellDue = 0

  constructor(private readonly d: CloudDeps, private readonly cloud: Cloud) {}

  async of(conversation: string): Promise<Stand | null> { return ((await this.d.host.store.get(standKey(conversation))) as Stand | undefined) ?? null }

  private async all(): Promise<Stand[]> {
    const { store } = this.d.host
    return (await Promise.all((await store.keys()).filter(k => k.startsWith('standby:')).map(k => store.get(k) as Promise<Stand | undefined>))).filter(s => s !== undefined)
  }

  /** What is written is the newest record with these changes: the person can have ended it meanwhile, and then it stays ended. */
  private async change(conversation: string, to: Partial<Stand>): Promise<void> {
    const { store } = this.d.host
    for (let i = 0; i < 20; i++) {
      const { value, version } = await store.held(standKey(conversation))
      if (value === undefined || value === null || await store.claim(standKey(conversation), { ...(value as Stand), ...to } satisfies Stand, version)) return
    }
    throw new SandboxError('', 'the note of the copy could not be written')
  }

  /** Lumid's own list; null when it has none of this yet. */
  async list(): Promise<{ claude_session_id: string; problem: string }[] | null> {
    const answer = await this.d.api().call('GET', '/me/cloud-standby', undefined, 5_000).catch(error => { if (error instanceof ApiError && error.status === 404) return null; throw error })
    const list = (answer as { standbys?: unknown } | null)?.standbys
    return Array.isArray(list) ? list.map(x => ({ claude_session_id: plain((x as Record<string, unknown>)?.claude_session_id, 40), problem: plain((x as Record<string, unknown>)?.problem, 60) })) : null
  }

  // ---- yes and no

  /** The person said yes. */
  async agree(p: Parcel): Promise<void> {
    const old = await this.of(p.conversation)
    const agreed = p.repos.flatMap(r => r.risky.map(f => `${r.top}/${f}`))
    await this.d.host.store.set(standKey(p.conversation), {
      sandbox: '', sent: null, trees: {}, seen: '', at: 0, isCodeThere: false, said: '', ...old, conversation: p.conversation, binding: p.binding, model: p.model, mode: p.mode, agreed, isNew: true, held: [],
    } satisfies Stand)
  }

  /** The copy, its record at Lumid and its code are deleted. What Lumid does not answer now is tried again later. */
  async end(conversation: string): Promise<boolean> {
    const { store } = this.d.host
    const s = await this.of(conversation)
    const making = this.copying?.conversation === conversation ? this.copying : null
    if (making !== null) making.isStopped = true // it cleans up after itself; only the sandbox goes at once
    if (s === null) return false
    await store.delete(standKey(conversation))
    if (making !== null && making.sandbox !== '') await this.d.boxes.kill(making.sandbox, 1).catch(() => {})
    const isAway = (await this.cloud.sent(conversation)) !== null // then the sandbox holds work that is nowhere else
    const bin = { id: '', sandbox: isAway ? '' : s.sandbox, after: 0, standby: conversation, ...(isAway || s.sent === null ? {} : { conversation, tops: (s.sent.repos ?? []).map(r => r.top) }) }
    await store.set(binKey(bin.sandbox || conversation), bin)
    await this.cloud.empty(bin).catch(() => {})
    return true
  }

  async endAll(ref: string): Promise<void> { for (const s of await this.all()) if (s.binding.ref === ref) await this.end(s.conversation) }

  /** Once an hour: those that were stopped in Studio, and those whose session is finished or asleep. */
  async check(now: number): Promise<void> {
    if (now < this.checkDue) return
    this.checkDue = now + 3_600_000
    const all = await this.all()
    if (all.length === 0) return
    const list = await this.list()
    for (const s of all) {
      if (await this.isOver(s.binding)) await this.end(s.conversation)
      else if (list !== null && !s.isNew && s.sandbox !== '' && !list.some(x => x.claude_session_id === s.conversation)) await this.stopped(s)
    }
  }

  private async stopped(s: Stand): Promise<void> {
    if (!(await this.end(s.conversation))) return
    this.d.host.log(`${s.binding.experiment} does not go on by itself any more: that was stopped at Lumid. To have it again: /lumid:sessions send`)
  }

  async lines(): Promise<string[]> {
    const all = await this.all()
    if (all.length === 0) return []
    const list = await this.list().catch(() => null)
    const WHY: Record<string, string> = { full: 'five sessions are in the cloud already', did_not_start: 'it did not start the last time', gone: 'its copy is gone', insufficient_funds: 'your Lumid credit is used up' }
    return all.map(s => {
      const problem = list?.find(x => x.claude_session_id === s.conversation)?.problem ?? ''
      const how = s.held.length > 0 ? `NOT copied any more, because ${s.held.slice(0, 3).map(f => plain(f, 150)).join(', ')} may hold a secret. Agree again with /lumid:sessions send, or name it in .gitignore`
        : s.at === 0 || s.sandbox === '' ? 'there is no copy yet' : `last copied ${new Date(s.at).toISOString().slice(0, 16).replace('T', ' ')} UTC`
      return `Goes on by itself when this computer is gone: ${s.binding.experiment}, ${how}${problem === '' ? '' : `. CAREFUL: ${WHY[problem] ?? problem}`}`
    })
  }

  // ---- the copy

  /** Now and then, for the conversation of this terminal. Copies when there is something new and it is time. Never throws. */
  async look(conversation: string, doing: Doing, quietSince: number, isDirty: boolean): Promise<void> {
    const { host } = this.d
    const s = await this.of(conversation)
    if (s === null || this.copying !== null || this.asking !== null || this.cloud.isSending) return
    const now = await host.clock.now()
    const isQuiet = doing !== 'working' && isDirty && now - quietSince >= QUIET
    if (s.at !== 0 && !isQuiet && now - s.at < EVERY) return
    this.copying = { conversation, isStopped: false, sandbox: '' }
    try { await this.copy(s, doing, this.copying) } catch (error) {
      host.log(`the copy of ${s.binding.experiment} was not brought up to date: ${error instanceof Error ? error.message : 'unknown'}`, 'debug')
      await this.change(conversation, { at: now - EVERY + 60_000 }) // once more in a minute
    } finally { this.copying = null }
  }

  private async copy(s: Stand, doing: Doing, me: { isStopped: boolean; sandbox: string }): Promise<void> {
    const { d, cloud } = this
    const { host, boxes } = d
    const { conversation, binding } = s
    const isStopped = () => me.isStopped
    // Another terminal can stop it too, so this is looked up with every beat.
    const look = (what: string) => { void this.of(conversation).then(now => { me.isStopped ||= now === null }, () => {}); return what }
    // Lumid may have heard of the end before it heard of the copy, so it hears of the end once more. Work that Claude did there is kept.
    const drop = async (it: string) => { if (await cloud.sent(conversation) === null) await cloud.forgetBox(it, p) }
    if (await cloud.sent(conversation) !== null || await cloud.isHeld(s.sandbox || conversation)) return
    const g = await cloud.gather(conversation, binding)
    if ('no' in g || (await host.session.id()) !== conversation) return
    const held = g.repos.flatMap(r => r.risky.map(f => `${r.top}/${f}`)).filter(f => !s.agreed.includes(f))
    if (held.length > 0) {
      if (held.join() !== s.held.join()) host.log(`${binding.experiment} is not copied to the cloud any more: ${held.slice(0, 3).map(f => plain(f, 150)).join(', ')}${held.length > 3 ? ` and ${held.length - 3} more` : ''} may hold a secret. Nothing of it was sent. Name it in .gitignore, or agree again with /lumid:sessions send`)
      await this.change(conversation, { held, at: await host.clock.now() })
      return
    }
    // A snapshot of what did not change is the same as before, whatever its time.
    const repos = g.repos.map(r => {
      const was = s.sent?.repos?.find(w => w.top === r.top)
      return was !== undefined && was.head === r.head && was.branch === r.branch && s.trees[r.top] === r.tree ? { ...r, sent: was.sent } : r
    })
    const texts = await digest(JSON.stringify([[...g.notes], [...g.workspace.files]]))
    const seen = JSON.stringify([g.size, texts, g.root, ...repos.map(r => [r.top, r.sent])])
    if (seen === s.seen && s.sandbox !== '') { await this.change(conversation, { at: await host.clock.now(), held: [] }); return }
    const p: Parcel = { ...g, repos, workspace: g.workspace.files, binding, conversation, model: s.model, mode: s.mode, say: SAY, skips: false, isCompacted: false }
    const trees = Object.fromEntries(repos.map(r => [r.top, r.tree]))

    let box = s.sandbox
    if (box !== '' && (s.sent?.root !== g.root || await boxes.state(box) === 'gone')) {
      if (s.sent?.root !== g.root) await boxes.kill(box).catch(() => {})
      box = ''
    }
    if (box === '') {
      const key = crypto.randomUUID()
      await cloud.beating(() => look(conversation), () => cloud.beating(() => box || key, async () => {
        try {
          await this.assertWanted(conversation)
          const sent = await cloud.copyOut(p, key, isStopped, id => { box = me.sandbox = id })
          await this.assertWanted(conversation)
          await cloud.copyBin(box, p)
          if (!(await this.report({ ...s, sandbox: box, isCodeThere: false }, doing, true))) throw new SandboxError('', 'Lumid did not take it')
          await this.change(conversation, { sandbox: box, sent, trees, seen })
          await this.assertWanted(conversation) // from here on, whoever ends it knows the sandbox
          await host.store.delete(binKey(box))
          await this.rest({ ...s, sandbox: box })
        } catch (error) {
          if (box !== '' && (await this.of(conversation))?.sandbox !== box) await drop(box)
          throw error
        }
      }))
      if (s.isNew) host.log(`A copy of ${binding.experiment} sleeps in the cloud now. Claude goes on there by itself when this computer is gone in the middle of work.`)
      return
    }
    // Lumid is asked first: Claude may work there, or the person may have stopped this elsewhere.
    if (!(await this.report(s, doing, false))) return
    await cloud.beating(() => look(box), async () => {
      await cloud.awaken(box, AWAKE)
      await cloud.putRunner(box)
      const put = (isWhole: boolean) => cloud.copyChanges(p, box, isWhole ? null : s.sent, isStopped, next => this.change(conversation, { next }))
      const sent = await put(false).catch(error => { if (!me.isStopped && (error instanceof GitError || (error instanceof SandboxError && error.code === 'failed'))) return put(true); throw error })
      await this.change(conversation, { sent, next: undefined, trees, seen })
      if (await this.report(s, doing, true)) await this.rest(s)
      await this.assertWanted(conversation)
    }).catch(async error => { if (await this.of(conversation) === null) await drop(box); throw error })
  }

  /** The small program waits in the copy, and the copy sleeps again. */
  private async rest({ sandbox, conversation }: Stand): Promise<void> {
    const { boxes, host } = this.d
    await boxes.start(sandbox, `exec ${RUNNER} standby`, { user: 'user' })
    await boxes.setTimeout(sandbox, 60)
    await this.change(conversation, { at: await host.clock.now(), held: [] })
  }

  private async assertWanted(conversation: string): Promise<void> {
    if (await this.of(conversation) === null) throw new SandboxError('', 'it was stopped meanwhile')
  }

  /** Tells Lumid of the copy. False when nothing may be copied now. */
  private async report(s: Stand, doing: Doing, synced: boolean): Promise<boolean> {
    const { api, boxes, machine } = this.d
    const { conversation, binding, sandbox } = s
    const isNew = s.isNew && synced
    if (isNew && await this.isOver(binding).catch(() => false)) await this.end(conversation)
    if (synced && !s.isCodeThere) await this.change(conversation, { isCodeThere: false })
    await this.assertWanted(conversation)
    try {
      const answer = (await api().call('PUT', `/me/cloud-standby/${conversation}`, {
        agreed: isNew, sandbox_id: sandbox, name: binding.experiment, ref: binding.ref, machine: machine(), state: doing, synced, new_code: synced && !s.isCodeThere,
      }, 10_000)) as { code?: unknown }
      if (answer.code !== undefined) {
        await this.change(conversation, { isCodeThere: false })
        if (typeof answer.code !== 'string' || !/^lc1\.[A-Za-z0-9_.-]{20,200}$/.test(answer.code)) throw new SandboxError('', 'Lumid did not answer in the expected form')
        await boxes.write(sandbox, `${FOLDER}/code`, answer.code, { mode: '0600' })
      }
      await this.change(conversation, { said: doing, ...(synced ? { isNew: false, isCodeThere: true } : {}) })
      return true
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      if (error.status === 404 && !isNew) { if (!s.isNew) await this.stopped(s); return s.isNew }
      if (error.status === 409 && !isNew) { void this.settle(conversation); return false }
      if (error.status === 409) this.d.host.log('Five sessions go on by themselves already, which is the most. Stop one first.')
      if (error.status === 409) await this.end(conversation)
      throw error
    }
  }

  /** What Claude is doing changed, or this terminal closes. */
  async tell(conversation: string, doing: Doing): Promise<void> {
    const s = await this.of(conversation)
    const now = await this.d.host.clock.now()
    if (s === null || s.sandbox === '' || s.said === doing || this.copying !== null || s.isNew || this.asking !== null || now < Math.max(this.laterUntil, this.tellDue)) return
    this.tellDue = now + 30_000 // not at every heartbeat, when it is not taken
    if (await this.report(s, doing, false)) this.tellDue = 0
  }

  // ---- when Claude went on there

  /** What was sent last, when this is the copy that Claude went on in. */
  async claim(there: Session): Promise<Sent | null> {
    const { boxes } = this.d
    const s = await this.of(there.claude_session_id)
    if (s === null || s.sent === null || s.sandbox !== there.sandbox_id) return null
    let { sent } = s
    if (s.next !== undefined) {
      if (await boxes.state(s.sandbox) === 'paused') await boxes.resume(s.sandbox, 600)
      const is = JSON.parse(utf8(await boxes.read(s.sandbox, `${FOLDER}/home.json`))) as Partial<Sent>
      if (is.sha === s.next.sha && JSON.stringify(is.repos) === JSON.stringify(s.next.repos)) sent = s.next
    }
    return { ...sent, id: there.id, ends: Date.parse(there.ends_at) || 0 }
  }

  /** It was brought home, under this id. The next copy is a new one. */
  async cameHome(from: string, to: string): Promise<void> {
    const { store } = this.d.host
    const s = await this.of(from)
    if (s === null) return
    const { next: _, ...rest } = s
    const fresh: Stand = { ...rest, conversation: to, sandbox: '', sent: null, trees: {}, seen: '', at: 0, isCodeThere: false, said: '' }
    if (to === from) { await store.set(standKey(to), fresh); return }
    await this.change(from, { sandbox: '', sent: null }) // the sandbox is ended by whoever brought it
    await this.end(from)
    await store.set(standKey(to), { ...fresh, isNew: true } satisfies Stand)
  }

  /** The person looked at it, so it may start by itself three times again. */
  async looked(conversation: string): Promise<void> {
    if (await this.of(conversation) !== null) await this.d.api().call('POST', `/me/cloud-standby/${conversation}/seen`, {}, 3_000).catch(() => {})
  }

  /** Is this conversation going on in the cloud, while it is open here? `silence`: how long Lumid did not hear of this terminal. */
  async isTaken(conversation: string, silence: number): Promise<boolean> {
    const s = silence < AWAY ? null : await this.of(conversation)
    if (s === null || s.sandbox === '' || (await this.d.host.clock.now()) < this.laterUntil) return false
    return (await this.cloud.there(conversation))?.sandbox_id === s.sandbox
  }

  /** Both could go on. The person says which one does. Answers what to say when this one does not, else ''. */
  settle(conversation: string): Promise<string> {
    this.asking ??= this.choose(conversation).finally(() => { this.asking = null })
    return this.asking
  }

  private async choose(conversation: string): Promise<string> {
    const { d, cloud } = this
    const { host } = d
    if ((await host.clock.now()) < this.laterUntil) return ''
    try {
      const [s, there] = [await this.of(conversation), await cloud.there(conversation)]
      if (s === null || there === null || there.sandbox_id !== s.sandbox || (await host.session.id()) !== conversation) return ''
      const name = s.binding.experiment
      const answer = await d.ask(`This computer was away in the middle of work, so ${name} went on in the cloud by itself. There it ${stateWords(there)}. Which one goes on? What was said in the other one is kept too.`, [IN_CLOUD, HERE, LATER])
      await this.looked(conversation)
      if (answer === IN_CLOUD) { cloud.bringNow(conversation, s.binding.ref); return `${name} comes back from the cloud now, and goes on from there.` }
      if (answer !== HERE) { this.laterUntil = (await host.clock.now()) + EVERY; return '' }
      const sent = await cloud.find(conversation)
      if (sent !== null) await host.store.set(`cloud:${conversation}`, { ...sent, id: '' } satisfies Sent)
      await this.end(conversation)
      host.log(`${name} goes on here, and Claude in the cloud stops. What it did there is kept for 30 days: /clear, then /lumid:sessions ${name} brings it. Until then this one does not go on by itself.`)
      return ''
    } catch (error) {
      this.laterUntil = (await host.clock.now()) + 60_000
      const words = `That did not work: ${error instanceof Error ? error.message : 'unknown'}. You are asked again later.`
      host.log(words)
      return words
    }
  }
}
