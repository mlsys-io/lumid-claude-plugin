// Lumid's sandboxes, through the `sandbox_*` tools of lum.id/mcp and the person's own token. The token goes to lum.id in a
// header; it is never sent into a sandbox, and neither is anything from this machine's environment.
import type { Host } from './host'
import { plain } from './refs'

export class SandboxError extends Error {
  /** `code` is the service's own word for it, such as `no_capacity`; empty when there was no answer. */
  constructor(readonly code: string, message: string) { super(message) }
}

const WORDS: Record<string, string> = {
  no_capacity: 'no server has room for it now. Try again in a few minutes',
  burst_queue: 'no server has room for it now. Try again in a few minutes',
  insufficient_funds: 'your Lumid credit is used up',
  budget_exceeded: 'the sandbox budget of your key "lum.id / Claude Code" is used up. You can raise it at https://runmesh.ai/console/keys',
  missing_scope: 'your token may not use sandboxes',
  unauthenticated: 'Lumid did not accept the token',
}
/** Lumid said no before it did anything, so asking again cannot do a thing twice. */
const BUSY = new Set(['rate_limited', 'too_many_requests'])
const TRY_AGAIN = new Set(['', 'rate_limited', 'too_many_requests', 'sandboxes_unavailable', 'sandbox_unreachable'])

export type Spec = { template: string; isDocker: boolean; size: string; seconds: number; /** Seconds it is kept, asleep, after its time; without this it is then gone. */ keep?: number; metadata: Record<string, string>; key: string }
export type Job = { id: string; user: 'user' | 'root' }
export type JobState = { isRunning: boolean; exitCode: number | null; tail: string }

export const CHUNK = 512 * 1024 // the most one sandbox_write_file takes

// Lumid takes 120 calls a minute from one person. Uploads leave room for the calls that start, watch and stop the checks.
const BURST = 40
const PER_MINUTE = 45
/** Room for uploading this many pieces: waiting for a turn, or 3 s for each (measured: 1.8 s). */
export const uploadSeconds = (pieces: number) => Math.max(3 * pieces, Math.ceil(Math.max(0, pieces - BURST) * 60 / PER_MINUTE))

// Lumid serves 4 file and process calls at once for one person. One is left for another terminal.
const AT_ONCE = 3
const IN_SANDBOX = new Set(['sandbox_write_file', 'sandbox_read_file', 'sandbox_exec', 'sandbox_process_list'])

export class Sandboxes {
  private going = 0
  private readonly waiting: (() => void)[] = []
  private free = BURST
  private freeAt = 0

  constructor(readonly host: Host, private readonly base: string, private readonly token: string) {}

  private async once(tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (!IN_SANDBOX.has(tool)) return this.ask(tool, args, timeoutMs)
    if (this.going < AT_ONCE) this.going++
    else await new Promise<void>(go => { this.waiting.push(go) })
    try { return await this.ask(tool, args, timeoutMs) } finally {
      // The place goes straight to the next in line.
      const next = this.waiting.shift()
      if (next === undefined) this.going--
      else next()
    }
  }

  private async ask(tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    let res
    try {
      res = await this.host.http.fetch(`${this.base}/mcp/`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
        timeoutMs,
        redirect: 'manual',
      })
    } catch { throw new SandboxError('', 'Lumid did not answer') }
    if (res.status === 401 || res.status === 403) throw new SandboxError('unauthenticated', WORDS.unauthenticated ?? '')
    if (res.status === 429) throw new SandboxError('rate_limited', 'Lumid is busy')
    if (!res.ok) throw new SandboxError('', `Lumid answered ${res.status}`)
    let answer: { result?: { isError?: unknown; structuredContent?: unknown; content?: { text?: unknown }[] }; error?: { message?: unknown } }
    try {
      const line = res.text.split('\n').findLast(l => l.startsWith('data:'))
      answer = JSON.parse(line === undefined ? res.text : line.slice(5)) as typeof answer
    } catch { throw new SandboxError('', 'Lumid did not answer in the expected form') }
    const { result } = answer
    const text = result?.content?.[0]?.text
    if (result === undefined || result.isError === true) {
      const said = plain(result === undefined ? answer.error?.message : text, 300)
      // The count per minute is refused one step earlier than the rest, under another name: "runmesh: at most 120 requests a minute".
      const code = /at most \d+ requests a minute/.test(said) ? 'rate_limited' : /^([a-z_]{3,40}):/.exec(said)?.[1] ?? 'refused'
      throw new SandboxError(code, WORDS[code] ?? (said || 'Lumid refused it'))
    }
    if (typeof result.structuredContent === 'object' && result.structuredContent !== null) return result.structuredContent as Record<string, unknown>
    try { return JSON.parse(String(text)) as Record<string, unknown> } catch { return {} }
  }

  /** Only for calls that may be made twice, unless `again` holds only answers that mean nothing was done. */
  private async call(tool: string, args: Record<string, unknown>, timeoutMs = 30_000, tries = 5, again: ReadonlySet<string> = TRY_AGAIN): Promise<Record<string, unknown>> {
    for (let i = 1; ; i++) {
      try { return await this.once(tool, args, timeoutMs) } catch (error) {
        // The count of calls starts again every minute, so a busy answer is outwaited for longer than that.
        const most = error instanceof SandboxError && BUSY.has(error.code) && tries > 1 ? Math.max(tries, 7) : tries
        if (!(error instanceof SandboxError) || !again.has(error.code) || i >= most) throw error
        await this.host.clock.sleep(1_000 * 2 ** i)
      }
    }
  }

  /** The key makes a repeat answer the same sandbox, so a lost answer does not leave a second one. */
  async create(s: Spec): Promise<string> {
    const made = await this.call('sandbox_create', {
      template: s.template, size: s.size, timeout_s: s.seconds, metadata: s.metadata, idempotency_key: s.key, ...(s.isDocker ? { docker: true } : {}), ...(s.keep === undefined ? {} : { auto_pause: true, paused_retention_s: s.keep }),
    }, 110_000, 3)
    if (typeof made.id !== 'string' || !/^[a-z0-9]{8,64}$/.test(made.id)) throw new SandboxError('', 'Lumid did not name the sandbox')
    return made.id
  }

  async kill(id: string, tries = 4, timeoutMs = 15_000): Promise<void> {
    try { await this.call('sandbox_kill', { sandbox_id: id }, timeoutMs, tries) } catch (error) {
      if (!(error instanceof SandboxError && error.code === 'not_found')) throw error
    }
  }

  /** Ids of live sandboxes that carry this label. */
  async labelled(name: string, value: string): Promise<string[]> {
    const { sandboxes } = await this.call('sandbox_list', { limit: 200 })
    return (Array.isArray(sandboxes) ? sandboxes as { id?: unknown; metadata?: Record<string, unknown> }[] : [])
      .filter(s => typeof s.id === 'string' && s.metadata?.[name] === value).map(s => String(s.id))
  }

  /** False when it has ended; throws when nobody could say. */
  async isLive(id: string): Promise<boolean> {
    try { return (await this.call('sandbox_get', { sandbox_id: id }, 15_000, 1)).state === 'running' } catch (error) {
      if (error instanceof SandboxError && error.code === 'not_found') return false
      throw error
    }
  }

  /** Asleep is `paused`; `gone` is sure, and no answer throws. */
  async state(id: string): Promise<'running' | 'paused' | 'gone'> {
    try {
      const { state } = await this.call('sandbox_get', { sandbox_id: id }, 15_000)
      return state === 'killed' || state === 'failed' || state === 'expired' ? 'gone' : state === 'paused' || state === 'pausing' ? 'paused' : 'running'
    } catch (error) {
      if (error instanceof SandboxError && error.code === 'not_found') return 'gone'
      throw error
    }
  }

  async setTimeout(id: string, seconds: number): Promise<void> { await this.call('sandbox_set_timeout', { sandbox_id: id, timeout_s: seconds }) }

  async resume(id: string, seconds: number): Promise<void> { await this.call('sandbox_resume', { sandbox_id: id, timeout_s: seconds }, 90_000) }

  /** A small file, as base64. */
  async read(id: string, path: string): Promise<string> {
    const r = await this.call('sandbox_read_file', { sandbox_id: id, path, encoding: 'base64', max_bytes: 262_144 }, 60_000)
    if (typeof r.content !== 'string' || r.truncated === true) throw new SandboxError('', 'a file could not be read')
    return r.content
  }

  async write(id: string, path: string, content: string, o: { isBase64?: true; user?: 'root'; mode?: string } = {}): Promise<void> {
    await this.call('sandbox_write_file', {
      sandbox_id: id, path, content, ...(o.isBase64 ? { encoding: 'base64' } : {}), ...(o.user ? { user: o.user } : {}), ...(o.mode ? { mode: o.mode } : {}),
    }, 60_000)
  }

  /** One piece of a packed commit. All checks of this terminal share the pace. */
  async upload(id: string, path: string, piece: string): Promise<void> {
    const now = await this.host.clock.now()
    this.free = Math.min(BURST, this.free + Math.max(0, now - this.freeAt) * PER_MINUTE / 60_000) - 1
    this.freeAt = now
    if (this.free < 0) await this.host.clock.sleep(Math.ceil(-this.free * 60_000 / PER_MINUTE))
    await this.write(id, path, piece, { isBase64: true })
  }

  /** A short command that may be run twice. Answers what it printed. */
  async run(id: string, command: string, user: 'user' | 'root' = 'user'): Promise<string> {
    const r = await this.call('sandbox_exec', { sandbox_id: id, command, user, timeout_s: 60 }, 90_000)
    if (r.exit_code !== 0) throw new SandboxError('failed', 'a step in the sandbox failed')
    return String(r.stdout ?? '')
  }

  /** Starts a command and leaves it running. Asked again only when Lumid was too busy to take it: any other second try could start it twice. */
  async start(id: string, command: string, o: { user: 'user' | 'root'; cwd?: string; env?: Record<string, string> }): Promise<Job> {
    const r = await this.call('sandbox_exec', { sandbox_id: id, command, background: true, ...o }, 60_000, 5, BUSY)
    if (typeof r.process_id !== 'string') throw new SandboxError('', 'the command did not start')
    return { id: r.process_id, user: o.user }
  }

  async look(id: string, job: Job, tailBytes = 0): Promise<JobState> {
    const { processes } = await this.call('sandbox_process_list', { sandbox_id: id, process_id: job.id, ...(tailBytes > 0 ? { tail_bytes: tailBytes } : {}) })
    const p = (Array.isArray(processes) ? processes[0] : undefined) as { state?: unknown; exit_code?: unknown; log_tail?: unknown } | undefined
    return { isRunning: p?.state === 'running', exitCode: typeof p?.exit_code === 'number' ? p.exit_code : null, tail: typeof p?.log_tail === 'string' ? p.log_tail : '' }
  }

  async url(id: string, port: number): Promise<string> {
    const { url } = await this.call('sandbox_url', { sandbox_id: id, port })
    if (typeof url !== 'string' || url.length > 300 || !(url.startsWith('https://') || url.startsWith('http://127.0.0.1:') && this.base.startsWith('http://127.0.0.1:'))) {
      throw new SandboxError('', 'Lumid gave no usable address')
    }
    return url.replace(/\/+$/, '')
  }

  /** What anybody on the internet gets at an address: the status, or 0 without an answer. No token is sent. */
  async outside(url: string): Promise<{ status: number; text: string }> {
    try {
      const r = await this.host.http.fetch(url, { method: 'GET', timeoutMs: 15_000, redirect: 'manual' })
      return { status: r.status, text: r.text.slice(0, 5_000) }
    } catch { return { status: 0, text: '' } }
  }
}

/** Runs at most `width` at once, in order of the list. The first failure stops the rest. */
export async function each<T>(items: readonly T[], width: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0
  let isStopped = false
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (!isStopped && next < items.length) {
      const at = next++
      try { await work(items[at] as T, at) } catch (error) { isStopped = true; throw error }
    }
  }))
}
