// /lumid:preview: the last commit, running in a sandbox. Any port of a sandbox is open to the whole internet, so the only open
// one belongs to hooks/preview_proxy.py, which wants a key; the app must listen on 127.0.0.1, and that is checked from the
// inside (all the time) and from the outside (before the address is given to anybody).
import type { Host } from './host'
import type { Tree } from './pack'
import { unpack } from './pack'
import { tidyTail } from './check'
import type { Recipe } from './recipe'
import { PROXY_PORT, REPO_DIR } from './recipe'
import { SandboxError } from './sandbox'
import type { Sandboxes } from './sandbox'

const FOLDER = '/root/lumid-preview'

/** Kept on this machine, so that another terminal, or the next start, can find and stop it. */
export type Live = { sandbox: string; url: string; endsAt: number; head: string }

/** Without its guard the app must not go on: nobody would notice a port that it opens. */
const GUARD = (port: number) =>
  `u=$(id -un 1000); python3 -I ${FOLDER}/proxy.py ${FOLDER} ${PROXY_PORT} ${port} "$u"; echo ended > ${FOLDER}/state; pkill -KILL -u "$u"`

export class PreviewError extends Error {}

export const HOW = 'Make it listen on 127.0.0.1, for example "vite --host 127.0.0.1", "next dev -H 127.0.0.1" or "uvicorn --host 127.0.0.1"'

export class Preview {
  /** The sandbox being started. */
  private id = ''

  constructor(readonly host: Host, readonly boxes: Sandboxes) {}

  async abandon(timeoutMs: number): Promise<void> {
    if (this.id !== '') await this.boxes.kill(this.id, 1, timeoutMs)
  }

  async state(id: string): Promise<string> {
    return (await this.boxes.run(id, `cat ${FOLDER}/state 2>/dev/null || echo starting`, 'root')).trim()
  }

  /** Throws PreviewError with the reason, and leaves no sandbox behind, when it cannot be had safely. */
  async start(tree: Tree, step: NonNullable<Recipe['preview']>, pieces: readonly string[], isStopped: () => boolean): Promise<Live> {
    const { host, boxes } = this
    const run = crypto.randomUUID()
    const endsAt = (await host.clock.now()) + step.minutes * 60_000
    let id = ''
    try {
      id = await boxes.create({
        template: step.template, isDocker: false, size: step.size, seconds: step.minutes * 60, key: run,
        metadata: { made_by: 'lumid-claude-plugin', lumid_run: run, preview: tree.head.slice(0, 8) },
      })
      this.id = id
      await unpack(boxes, id, pieces, isStopped)
      if (isStopped()) throw new PreviewError('The preview was stopped.')
      const key = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', '')
      await boxes.write(id, `${FOLDER}/proxy.py`, await host.fs.read(`${host.pluginRoot}/hooks/preview_proxy.py`), { user: 'root', mode: '0600' })
      await boxes.write(id, `${FOLDER}/key`, key, { user: 'root', mode: '0600' })
      const guard = await boxes.start(id, GUARD(step.port), { user: 'root' })
      for (let i = 0; (await this.state(id)) !== 'waiting'; i++) {
        if (i === 15 || !(await boxes.look(id, guard)).isRunning) throw new PreviewError('The guard in front of the app did not start, so nothing was opened.')
        await host.clock.sleep(1_000)
      }
      const app = await boxes.start(id, step.run, { user: 'user', cwd: REPO_DIR, env: { HOST: '127.0.0.1', PORT: String(step.port) } })
      const until = Math.min(endsAt, (await host.clock.now()) + 15 * 60_000)
      const output = async () => {
        const tail = await tidyTail(t => host.session.redact(t), (await boxes.look(id, app, 16_000)).tail)
        return tail === '' ? '' : `\n${tail.split('\n').map(l => `    ${l}`).join('\n')}`
      }
      for (let now = ''; now !== 'ready';) {
        if (isStopped()) throw new PreviewError('The preview was stopped.')
        await host.clock.sleep(3_000)
        now = await this.state(id)
        if (now.startsWith('exposed')) throw new PreviewError(exposed(now))
        if (now === 'ready') break
        if (!(await boxes.look(id, app)).isRunning) throw new PreviewError(`The app ended before it listened on port ${step.port}.${await output()}`)
        if ((await host.clock.now()) > until) throw new PreviewError(`Nothing listened on port ${step.port} in 15 minutes.${await output()}`)
      }
      const [url, direct] = await Promise.all([boxes.url(id, PROXY_PORT), boxes.url(id, step.port)])
      const [front, back] = await Promise.all([boxes.outside(`${url}/`), boxes.outside(`${direct}/`)])
      // 502 is the sandbox service's own answer for a port that is not open to it.
      if (front.status !== 403 || !front.text.includes('This preview is private') || back.status !== 502) {
        throw new PreviewError('From outside the preview did not look closed, so it was stopped.')
      }
      if (isStopped()) throw new PreviewError('The preview was stopped.')
      return { sandbox: id, url: `${url}/__lumid/open#${key}`, endsAt, head: tree.head }
    } catch (error) {
      const why = error instanceof PreviewError ? error.message : `The preview did not start: ${error instanceof SandboxError ? error.message : 'something went wrong in the plugin'}.`
      let isGone = true
      try { for (const one of id !== '' ? [id] : await boxes.labelled('lumid_run', run)) await boxes.kill(one) } catch { isGone = false }
      throw new PreviewError(isGone ? why : `${why}\nIts sandbox could not be stopped from here. Lumid stops it by itself within ${step.minutes} minutes.`)
    }
  }
}

export const exposed = (state: string) => `The app opened port ${/^exposed (\d{1,5})$/.exec(state)?.[1] ?? ''} to the whole internet, so it was stopped. ${HOW}.`
