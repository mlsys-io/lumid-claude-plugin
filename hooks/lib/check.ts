// /lumid:check: every check of `.lumid.json` in a sandbox of its own, all at once. Each sandbox is killed whatever happens,
// and has a time limit of its own at Lumid, in case this machine cannot.
import type { Host } from './host'
import type { LastCheck } from './notes'
import type { Tree } from './pack'
import { sentWords } from './pack'
import type { Step } from './recipe'
import { REPO_DIR } from './recipe'
import { SandboxError, uploadSeconds } from './sandbox'
import type { Sandboxes } from './sandbox'
import { clean, SecretError } from './secrets'
import { Share } from './share'

export type Result = { name: string; status: 'passed' | 'failed' | 'stopped' | 'not run'; why: string; tail: string; seconds: number }

export const duration = (seconds: number) => (seconds < 60 ? `${Math.round(seconds)}s` : `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`)

/** The end of a command's output, for a terminal: no control codes, no secret, few lines. */
export async function tidyTail(redact: (t: string) => Promise<string>, raw: string, lines = 15): Promise<string> {
  const text = raw.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r+\n/g, '\n').split('\n')
    .map(l => (l.split('\r').at(-1) ?? '').replace(/\t/g, '  ').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').trimEnd()).filter(l => l !== '')
  try {
    // The whole tail is filtered before it is cut, so a cut cannot hide half of a secret from the filter.
    return (await clean(redact, text.join('\n'))).split('\n').slice(-lines).map(l => l.slice(0, 200)).join('\n')
  } catch (error) {
    if (error instanceof SecretError) return '(output not shown: it may hold a secret)'
    throw error
  }
}

export class Check {
  private live = new Set<string>()
  private isStopped = false
  readonly results: Result[] = []
  readonly runId = crypto.randomUUID()
  /** Sandboxes that would not die, with their own time limit in minutes. */
  private left = 0
  /** Seconds that sending the commit may take, on top of the checks' own time. */
  private uploading = 0
  private share: Share | null = null

  constructor(readonly host: Host, readonly boxes: Sandboxes, readonly tree: Tree, readonly steps: readonly Step[]) {}

  stop(): void { this.isStopped = true; this.share?.stop() }

  /** At exit: ask for all of them at once and do not wait long. */
  async abandon(timeoutMs: number): Promise<void> {
    this.stop()
    await Promise.allSettled([...this.live].map(id => this.boxes.kill(id, 1, timeoutMs)))
  }

  get progress(): string { return `checking ${this.tree.head.slice(0, 8)}: ${this.results.length} of ${this.steps.length} done` }

  async run(pieces: readonly string[], onProgress: () => Promise<void>): Promise<void> {
    this.uploading = uploadSeconds(pieces.length * this.steps.length)
    const share = this.share = new Share(this.boxes, pieces, this.steps.length, () => this.isStopped)
    await Promise.all(this.steps.map(async (s, i) => {
      const r = await this.one(s, i, share)
      this.results.push(r)
      await onProgress().catch(() => {})
    }))
  }

  private async one(s: Step, index: number, share: Share): Promise<Result> {
    const { host, boxes } = this
    const began = await host.clock.now()
    const end = async (status: Result['status'], why = '', tail = ''): Promise<Result> => ({ name: s.name, status, why, tail, seconds: ((await host.clock.now()) - began) / 1_000 })
    let id = ''
    let isCounted = false // whether the share knows that this one needs it no more
    let result: Result
    try {
      id = await boxes.create({
        template: s.template, isDocker: s.isDocker, size: s.size, seconds: s.minutes * 60 + 180 + this.uploading, key: `${this.runId}-${index}`,
        metadata: { made_by: 'lumid-claude-plugin', lumid_run: `${this.runId}-${index}`, check: s.name },
      })
      this.live.add(id)
      isCounted = true
      await share.into(id)
      if (this.isStopped) result = await end('stopped')
      else {
        // Docker answers only root in the Docker template.
        const job = await boxes.start(id, s.run, { user: s.isDocker ? 'root' : 'user', cwd: REPO_DIR, env: { CI: 'true' } })
        const startedAt = await host.clock.now()
        const until = startedAt + s.minutes * 60_000
        let state = { isRunning: true, exitCode: null as number | null, tail: '' }
        let isLate = false
        while (state.isRunning && !this.isStopped && !isLate) {
          // All checks of all terminals share 120 calls a minute, so a long one is looked at less often.
          const isLong = (await host.clock.now()) - startedAt > 60_000
          await host.clock.sleep((isLong ? Math.max(10, 2 * this.steps.length) : Math.max(3, this.steps.length)) * 1_000)
          state = await boxes.look(id, job)
          isLate = (await host.clock.now()) > until
        }
        if (this.isStopped) result = await end('stopped')
        else {
          const passed = !state.isRunning && state.exitCode === 0
          const tail = passed ? '' : await tidyTail(t => host.session.redact(t), (await boxes.look(id, job, 16_000)).tail)
          result = passed ? await end('passed')
            : state.isRunning ? await end('failed', `not finished after ${s.minutes} minutes`, tail)
              : await end('failed', state.exitCode === null ? 'the command was killed, perhaps for lack of memory' : `exit code ${state.exitCode}`, tail)
        }
      }
    } catch (error) {
      result = this.isStopped ? await end('stopped') : await end('not run', error instanceof SandboxError ? error.message : 'something went wrong in the plugin')
    }
    if (!isCounted) share.without()
    if (!this.isStopped) await share.leave(id)
    await this.remove(id, index)
    return result
  }

  private async remove(id: string, index: number): Promise<void> {
    try {
      // Without an id the sandbox may still have been made: its answer was lost.
      const ids = id !== '' ? [id] : await this.boxes.labelled('lumid_run', `${this.runId}-${index}`)
      for (const one of ids) await this.boxes.kill(one)
      this.live.delete(id)
    } catch { this.left = Math.max(this.left, (this.steps[index]?.minutes ?? 0) + 3 + Math.ceil(this.uploading / 60)) }
  }

  private get order(): Result[] { return this.steps.map(s => this.results.find(r => r.name === s.name)).filter(r => r !== undefined) }

  /** What the notes keep of it: names and how each ended, and none of the output. Null when it did not run to its end. */
  last(at: string): LastCheck | null {
    const results = this.order.flatMap(({ name, status, seconds }) => (status === 'stopped' ? [] : [{ name, status, seconds }]))
    return results.length > 0 && results.length === this.steps.length ? { commit: this.tree.head, branch: this.tree.branch, at, results } : null
  }

  report(): string {
    const { order } = this
    const bad = order.filter(r => r.status !== 'passed').length
    const at = `${this.tree.head.slice(0, 8)}${this.tree.branch === '' ? '' : ` on ${this.tree.branch}`}`
    const isStopped = order.some(r => r.status === 'stopped')
    return [
      isStopped ? `Check of ${at} stopped.` : bad === 0 ? `Check of ${at}: all passed.` : `Check of ${at}: ${bad} of ${order.length} did not pass.`,
      ...order.flatMap(r => [
        `${{ passed: 'PASS', failed: 'FAIL', stopped: 'STOPPED', 'not run': 'NOT RUN' }[r.status]}  ${r.name}  ${duration(r.seconds)}${r.why === '' ? '' : `  ${r.why}`}`,
        ...(r.tail === '' ? [] : r.tail.split('\n').map(l => `    ${l}`)),
      ]),
      `Checked: ${sentWords(this.tree)}.`,
      ...(this.left > 0 ? [`A sandbox could not be stopped from here. Lumid stops it by itself within ${this.left} minutes.`] : []),
    ].join('\n')
  }
}
