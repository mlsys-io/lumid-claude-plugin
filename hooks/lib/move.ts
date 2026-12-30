// Moving a conversation from one terminal of this machine to another. The two terminals talk through this plugin's own store, so
// Lumid has no part in it. The request says which conversation and nothing else; the terminal that has it saves, and starts an empty one.
import type { Host } from './host'
import { isUuid, plain } from './refs'

export type Taken = 'free' | 'silent' | 'kept' | 'stopped' | 'busy'

type Ask = { by: string; from: string; until: number }
type Reply = { state: 'waiting' | 'free' | 'kept'; at: number }

const LIFETIME = 10 * 60_000
/** A terminal looks every two seconds, and while it saves its notes it can be quiet for eight. */
const FIRST_WORD = 10_000
const SILENCE = 30_000

const askKey = (sessionId: string) => `move:${sessionId}`
const replyKey = (by: string) => `moved:${by}`

type Store = Pick<Host['store'], 'get' | 'held' | 'set' | 'delete' | 'take'>
type Clock = { now(): Promise<number>; sleep(ms: number): Promise<void> }

function readAsk(v: unknown): Ask | null {
  const a = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>
  return isUuid(a.by) && typeof a.until === 'number' ? { by: a.by, from: plain(a.from, 100), until: a.until } : null
}

/** Takes the request away, unless the other side was first. */
async function withdraw(store: Store, sessionId: string, by: string): Promise<boolean> {
  const held = await store.held(askKey(sessionId))
  return readAsk(held.value)?.by === by && store.take(askKey(sessionId), held.version)
}

/** Asks the terminal that has the conversation to let go of it, and waits until it did. */
export async function take(store: Store, clock: Clock, sessionId: string, from: string, isStopped: () => boolean): Promise<Taken> {
  const by = crypto.randomUUID()
  const begun = await clock.now()
  await store.set(askKey(sessionId), { by, from, until: begun + LIFETIME } satisfies Ask)
  try {
    for (;;) {
      const reply = (await store.get(replyKey(by))) as Reply | undefined
      if (reply?.state === 'free' || reply?.state === 'kept') return reply.state
      const now = await clock.now()
      const why: Taken | null = isStopped() ? 'stopped'
        : now > begun + LIFETIME ? 'busy'
        : now > (reply === undefined ? begun + FIRST_WORD : reply.at + SILENCE) ? 'silent' : null
      // When it cannot be withdrawn, the other terminal is letting go at this moment, and its answer is close.
      if (why !== null && ((await withdraw(store, sessionId, by)) || now > (reply?.at ?? begun) + SILENCE)) return why
      await clock.sleep(300)
    }
  } finally { await store.delete(replyKey(by)).catch(() => {}) }
}

export type GiveDeps = {
  store: Store
  clock: Clock
  here(): Promise<{ sessionId: string; state: 'idle' | 'busy' | 'waiting' }>
  save(): Promise<void>
  /** Starts an empty conversation in this terminal, as /clear does. */
  clear(): Promise<{ id?: string | undefined; skip?: string | undefined }>
  notice(text: string | null): Promise<void>
  gone(from: string): Promise<void>
}

/** The side that has the conversation. */
export class Giver {
  private current: { stop: boolean; isLeaving: boolean } | null = null

  constructor(private readonly d: GiveDeps) {}

  cancel(): boolean {
    if (this.current === null || this.current.isLeaving) return false
    this.current.stop = true
    return true
  }

  /** Looks for a request, and carries it out when this terminal is idle. Called every two seconds; never throws. */
  async look(sessionId: string): Promise<void> {
    if (this.current !== null || sessionId === '') return
    const me = { stop: false, isLeaving: false }
    this.current = me
    try {
      const ask = readAsk(await this.d.store.get(askKey(sessionId)))
      if (ask === null) return
      if (ask.until < (await this.d.clock.now())) { await withdraw(this.d.store, sessionId, ask.by); return }
      try { await this.give(sessionId, ask, me) } finally { await this.d.notice(null) }
    } catch { /* the other terminal hears nothing more, and says so */ } finally { this.current = null }
  }

  private async give(sessionId: string, ask: Ask, me: { stop: boolean; isLeaving: boolean }): Promise<void> {
    const { d } = this
    const say = async (state: Reply['state']) => d.store.set(replyKey(ask.by), { state, at: await d.clock.now() } satisfies Reply)
    for (;;) {
      if (readAsk(await d.store.get(askKey(sessionId)))?.by !== ask.by) return // withdrawn
      if (me.stop) { if (await withdraw(d.store, sessionId, ask.by)) await say('kept'); return }
      await say('waiting')
      let here = await d.here()
      if (here.sessionId !== sessionId) { if (await withdraw(d.store, sessionId, ask.by)) await say('free'); return }
      await d.notice(here.state === 'idle' ? 'Moving this conversation to another terminal' : 'Moving this conversation to another terminal when this turn ends')
      if (here.state !== 'idle') { await d.clock.sleep(500); continue }
      await d.save()
      here = await d.here()
      if (me.stop || here.state !== 'idle' || here.sessionId !== sessionId) continue
      if (!(await withdraw(d.store, sessionId, ask.by))) return
      me.isLeaving = true
      const r = await d.clear().catch(() => null)
      if (r === null) { // a turn or a dialog began in between; nothing was changed
        me.isLeaving = false
        await d.store.set(askKey(sessionId), ask)
        await d.clock.sleep(500)
        continue
      }
      if (r.id === undefined) { await say('kept'); return }
      await say('free')
      await d.gone(ask.from)
      return
    }
  }
}
