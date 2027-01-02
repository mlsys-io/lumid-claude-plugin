// A session that goes on in a Lumid sandbox while this computer is off, and comes back here.
//
// Out: the person agrees, each time; the conversation is let go of; the code, the conversation and Claude's memory of the project go into
// a sandbox; and only when all of it is there does Claude start in it. Until that moment nothing here has changed, so a computer that
// sleeps or loses its network halfway still has the whole session. Back: what comes is checked, and nothing here is overwritten that was
// changed in the meantime. The conversation then stands on its own, and the code on a branch.
import type { Binding } from '../../types'
import type { Api } from './api'
import { ApiError } from './api'
import { GitError } from './git'
import type { Host } from './host'
import { KEY_FILE, KEYS } from './pack'
import { isUuid, plain, quote } from './refs'
import type { Job, Sandboxes } from './sandbox'
import { CHUNK, each, SandboxError } from './sandbox'
import { assertClean } from './secrets'
import type { Outcome } from './swap'

const HOURS = 8
const KEPT = 7 * 24 * 3600 // seconds a paused sandbox is kept
const SENDING = 45 * 60_000
const MOST = 200 * CHUNK // 105 MB packed
const MOST_LOOSE = 100_000_000 // files that are not in a commit
const MOST_TALK = 500_000_000
const PIECE = 180_000 // one sandbox_read_file, with room to spare
const MOST_BACK = 100_000_000
const FOLDER = '/home/user/.lumid-cloud'
const RUNNER = `python3 -I ${FOLDER}/cloud_runner.py`
const SEND = 'Send it'
const SKIP = 'Send it, and run commands without asking'
const BRING = 'Bring it back'
export const NOTE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,120}\.md$/
/** Folders of a machine that a repository cannot take the place of. */
const SYSTEM = /^\/(?:$|(?:bin|boot|dev|etc|lib|lib64|proc|root|run|sbin|sys|tmp|usr)$|home$|home\/user$|(?:bin|boot|dev|etc|lib|lib64|proc|root|run|sbin|sys|usr)\/)/
/** Files that make a program do something by itself. Changed in the cloud, they come home on a branch only. */
export const ACTS = /(?:^|\/)(?:\.claude|\.vscode|\.idea|\.husky|\.githooks|\.devcontainer)\/|(?:^|\/)(?:\.mcp\.json|\.lumid\.json|\.envrc|\.pre-commit-config\.yaml)$/
/** What Claude Code needs to go on. Other lines, such as the permission mode, are this machine's own business. */
const ROWS = new Set(['user', 'assistant', 'attachment', 'system', 'last-prompt'])
/** Auto mode's safety check does not run for a session that uses Claude through Lumid: Claude Code then refuses every command. The nearest that is no looser. */
const MODES: Record<string, string> = { default: 'manual', manual: 'manual', acceptEdits: 'acceptEdits', auto: 'acceptEdits', plan: 'plan', dontAsk: 'dontAsk', bypassPermissions: 'bypassPermissions' }
const MODE_WORDS: Record<string, string> = {
  manual: 'it asks before it changes files or runs commands', acceptEdits: 'it edits files by itself and asks before commands', plan: 'plan mode',
  dontAsk: 'it does not ask, and leaves out what is not allowed', bypassPermissions: 'it does NOT ask before it runs commands',
}

export type Session = { id: string; name: string; claude_session_id: string; sandbox_id: string; machine: string; ends_at: string; state: string; needs: string }

/** What this machine remembers of a session it sent. */
export type Sent = {
  id: string; sandbox: string; name: string; binding: Binding; conversation: string; file: string; size: number; sha: string
  top: string; root: string; branch: string; head: string; sent: string; memoryDir: string; memory: Record<string, string>
  /** The permission mode it has here, and gets back here, whatever it was in the cloud. */
  mode: string
}
/** What is to be ended although nobody waits for it: tried until Lumid says it is gone. */
type Bin = { id: string; sandbox: string; after: number }
type Back = {
  files: Record<string, { size: number; sha256: string }>; grown: boolean; head: string; work: string; branch: string; others: string[]; changed: boolean
  state: { state?: string; needs?: string; why?: string }
}
type Snapshot = Pick<Sent, 'top' | 'branch' | 'head' | 'sent'> & { common: string; loose: number; risky: string[] }
type Parcel = Pick<Sent, 'conversation' | 'file' | 'root' | 'memoryDir' | 'mode'> & Snapshot & { binding: Binding; notes: Map<string, string>; model: string; say: string; skips: boolean }

export type CloudDeps = {
  host: Host
  boxes: Sandboxes
  api: () => Api
  home: string
  machine: () => string
  binding: () => Binding | null
  ask: (question: string, options: string[]) => Promise<string>
  notice: (text: string | null) => Promise<void>
  /** Saves the notes and starts an empty conversation here. False when the person went on instead. */
  leave: (sessionId: string, isStopped: () => boolean) => Promise<boolean>
  /** Opens it here again, when this terminal is still empty. */
  reopen: (sessionId: string) => Promise<boolean>
  bind: (sessionId: string, binding: Binding) => Promise<void>
}

class Stopped extends Error {}

const awayKey = (conversation: string) => `cloud:${conversation}`
const binKey = (sandbox: string) => `cloud-bin:${sandbox}`
const mb = (bytes: number) => (bytes < 100_000 ? 'under 0.1 MB' : `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`)
const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
/** The folder name Claude Code gives to a path. */
export const projectKey = (path: string) => path.replace(/[^A-Za-z0-9]/g, '-')

export function readSession(v: unknown): Session | null {
  const s = (typeof v === 'object' && v !== null ? (v as { session?: unknown }).session : null) as Record<string, unknown> | null
  if (typeof s !== 'object' || s === null || !isUuid(s.id) || !isUuid(s.claude_session_id) || typeof s.sandbox_id !== 'string' || !/^[a-z0-9]{8,64}$/.test(s.sandbox_id)) return null
  return {
    id: s.id, claude_session_id: s.claude_session_id, sandbox_id: s.sandbox_id, name: plain(s.name, 80), machine: plain(s.machine, 100),
    ends_at: plain(s.ends_at, 40), state: plain(s.state, 20), needs: plain(s.needs, 80),
  }
}

/** How it stands there, to go after "It ". */
export function stateWords(s: Pick<Session, 'state' | 'needs'>): string {
  if (s.state === 'waiting') return `waits for your permission${s.needs === '' ? '' : ` to use ${s.needs}`}`
  if (s.state === 'idle') return 'has finished what it was told'
  if (s.state === 'ended') return 'has stopped'
  return 'is working'
}

/** The rows of a conversation that may come home, as they may come home. Throws on anything that is not such a file. */
export function homeRows(text: string, from: string, to: string, mode: string): string {
  let out = ''
  for (const line of text.split('\n')) {
    if (line === '') continue
    let row: Record<string, unknown>
    try { row = JSON.parse(line) as Record<string, unknown> } catch { throw new SandboxError('', 'the conversation came back damaged') }
    if (typeof row !== 'object' || row === null || !ROWS.has(String(row.type)) || row.sessionId !== from) continue
    if ('permissionMode' in row) row.permissionMode = mode
    out += `${JSON.stringify({ ...row, sessionId: to, ...(row.session_id === from ? { session_id: to } : {}) })}\n`
  }
  return out
}

export class Cloud {
  private current: { stop: boolean; isStarting: boolean } | null = null
  private lookDue = 0
  /** To be said once the conversation is open again. */
  private news = ''

  constructor(private readonly d: CloudDeps) {}

  get isSending(): boolean { return this.current !== null }

  /** Not once Claude is being started there. */
  cancel(): void { if (this.current !== null && !this.current.isStarting) this.current.stop = true }

  takeNews(): string { const n = this.news; this.news = ''; return n }

  // ---- small helpers

  private async git(dir: string, args: string[], o: { env?: Record<string, string>; timeoutMs?: number; fine?: number } = {}): Promise<string> {
    const name = args[args[0] === '-c' ? 2 : 0]
    let r
    try {
      r = await this.d.host.process.run(['git', '-C', dir, ...args], {
        cwd: '/', timeoutMs: o.timeoutMs ?? 60_000,
        env: {
          GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C',
          GIT_AUTHOR_NAME: 'Lumid plugin', GIT_AUTHOR_EMAIL: 'claude-code@lum.id', GIT_COMMITTER_NAME: 'Lumid plugin', GIT_COMMITTER_EMAIL: 'claude-code@lum.id', ...o.env,
        },
      })
    } catch { throw new GitError(`git ${name} did not finish`) }
    if (r.exitCode !== 0 && r.exitCode !== o.fine) throw new GitError(`git ${name} failed (${r.exitCode})`)
    if (r.isStdoutTruncated) throw new GitError('the repository has too many files')
    return r.stdout
  }

  /** A fixed script with its values as arguments; no value is ever part of a script. */
  private async sh(script: string, ...values: string[]): Promise<string> {
    const r = await this.d.host.process.run(['sh', '-c', script, 'sh', ...values], { cwd: '/', timeoutMs: 300_000, env: { LC_ALL: 'C' } }).catch(() => null)
    if (r === null || r.exitCode !== 0) throw new GitError('a step on this machine failed')
    return r.stdout
  }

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

  async status(): Promise<Session | null> {
    return readSession(await this.d.api().call('GET', '/me/cloud-sessions', undefined, 5_000))
  }

  async sent(conversation: string): Promise<Sent | null> {
    return ((await this.d.host.store.get(awayKey(conversation))) as Sent | undefined) ?? null
  }

  // ---- what is to go

  /** Everything in the repository's folder that git does not ignore, as one commit that no branch knows. Nothing is staged or changed. */
  private async tree(top: string, isFresh = false): Promise<string> {
    const { host, home } = this.d
    const index = `${home}/.lumid/tmp/${crypto.randomUUID()}.index`
    const env = { GIT_INDEX_FILE: index }
    try {
      await host.fs.write(index, '')
      await host.fs.remove(index)
      const real = (await this.git(top, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim()
      if (!isFresh && await host.fs.exists(real)) await this.sh('cp "$1" "$2"', real, index) // git then knows which files did not change
      else await this.git(top, ['read-tree', 'HEAD'], { env })
      await this.git(top, ['add', '-A'], { env, timeoutMs: 120_000 })
      return (await this.git(top, ['write-tree'], { env })).trim()
    } finally { await host.fs.remove(index).catch(() => {}) }
  }

  private async snapshot(folder: string): Promise<Snapshot> {
    const { host } = this.d
    const found = await this.git(folder, ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir']).catch(() => { throw new GitError('this folder is not in a git repository, so the code cannot come back safely') })
    const [top = '', common = ''] = found.split('\n')
    if (SYSTEM.test(top)) throw new GitError(`${top} cannot have the same place in a sandbox`)
    const head = (await this.git(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch(() => { throw new GitError('this repository has no commit yet') })).trim()
    const branch = (await this.git(top, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { fine: 1 })).trim()
    for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
      if (await host.fs.exists((await this.git(top, ['rev-parse', '--path-format=absolute', '--git-path', name])).trim())) throw new GitError('a merge or rebase is under way. Finish it first')
    }
    // Before git takes them in: a folder of data that was never ignored would fill the disk.
    const names = async (args: string[]) => (await this.git(top, args)).split('\0').filter(Boolean)
    const loose = [...new Set([...await names(['diff', '--name-only', '-z', '--ignore-submodules=all', 'HEAD']), ...await names(['ls-files', '--others', '--exclude-standard', '-z'])])]
    if (loose.length > 5_000) throw new GitError(`${loose.length} files are not in a commit. Commit them, or name them in .gitignore`)
    let size = 0
    await each(loose, 8, async f => { size += (await host.fs.stat(`${top}/${f}`).catch(() => ({ size: 0 }))).size })
    if (size > MOST_LOOSE) throw new GitError(`the files that are not in a commit are ${mb(size)}; ${mb(MOST_LOOSE)} is the most that can be sent. Commit them, or name them in .gitignore`)
    const tree = await this.tree(top)
    const same = tree === (await this.git(top, ['rev-parse', `${head}^{tree}`])).trim()
    const sent = same ? head : (await this.git(top, ['commit-tree', tree, '-p', head, '-m', 'Not committed at home'])).trim()
    const files = (await this.git(top, ['ls-tree', '-r', '--name-only', '-z', sent])).split('\0').filter(Boolean)
    // Names only: what git found is never printed or read.
    const hits = (await this.git(top, ['grep', '-l', '-z', '-I', '-E', '-e', KEYS, sent, '--'], { fine: 1 })).split('\0').filter(Boolean).map(l => l.slice(sent.length + 1))
    return { top, common, branch, head, sent, loose: loose.length, risky: [...new Set([...files.filter(f => KEY_FILE.test(f)), ...hits])].sort() }
  }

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
  private async modelThere(here: string): Promise<{ model: string; words: string }> {
    const said = (await this.d.api().call('GET', '/user').catch(() => null)) as { data?: { role?: unknown } } | null
    const role = said?.data?.role
    const NOT = 'DeepSeek, an open model that Lumid runs, not Claude. Lumid gives real Claude models to its admins only. Expect it to be slower, and weaker at hard work'
    if (role === 'admin' || role === 'super_admin') return { model: here, words: `${here === '' ? 'the usual Claude model' : here}${here === '' ? '' : ', as here'}` }
    if (role === 'user') return { model: 'sonnet', words: NOT }
    return { model: here, words: 'Lumid did not say which. Unless you are a Lumid admin, it is DeepSeek, an open model that Lumid runs, not Claude' }
  }

  /** The model, as the end of the conversation's file has it. */
  private async lastModel(file: string, size: number): Promise<string> {
    const from = Math.max(0, size - 3_000_000)
    const text = new TextDecoder().decode(Uint8Array.from(atob(await this.d.host.fs.readBytes(file, from, size - from)), c => c.charCodeAt(0)))
    return [...text.matchAll(/"model":"(claude-[a-z0-9.-]{3,60})"/g)].at(-1)?.[1] ?? ''
  }

  // ---- out

  /** `/lumid:sessions send [what to do]`: looks, says what would go, and asks. */
  async send(words: string): Promise<string> {
    const { d } = this
    const { host } = d
    const binding = d.binding()
    if (this.current !== null) return 'A session is being sent already.'
    if (binding === null) return 'Only a Lumid session can go to the cloud. Make this conversation one with /lumid:new <title>.'
    const facts = await host.session.facts()
    if (facts.isRemote) return 'This session already runs on another machine.'
    if (facts.rules.length > 0) return `Your organization has data rules for this session (${facts.rules.map(r => plain(r, 40)).join(', ')}), so it stays on this machine.`
    let there: Session | null
    try { there = await this.status() } catch (error) {
      if (error instanceof ApiError && error.status === 404) return 'This Lumid server has no cloud sessions.'
      throw error
    }
    if (there !== null) return `${there.name} is in the cloud already, and only one can be there at a time. Bring it back first: /lumid:sessions ${there.name}`

    const conversation = await host.session.id()
    const root = await host.session.root()
    const file = await host.session.transcriptPath()
    if (file === '' || !(await host.fs.exists(file))) return 'Nothing was said in this conversation yet, so there is nothing to go on with.'
    const { size } = await host.fs.stat(file)
    if (size > MOST_TALK) return `The conversation is ${mb(size)}; ${mb(MOST_TALK)} is the most that can be sent.`
    const snap = await this.snapshot(root)
    const { model, words: who } = await this.modelThere(await this.lastModel(file, size))
    // One that is not known here is taken as the strictest.
    const mode = MODES[facts.mode] ?? 'manual'
    const keys = Number((await this.sh('grep -a -c -E -e "$2" -- "$1" || test $? = 1', file, KEYS)).trim()) || 0
    const projects = file.replace(/\/[^/]+\/[^/]+$/, '')
    const memoryDir = `${projects}/${projectKey(snap.common.endsWith('/.git') ? snap.common.slice(0, -5) : snap.top)}/memory`
    const { notes, kept } = await this.memory(memoryDir)
    const say = words === '' ? 'Continue with the next steps.' : words

    const canSkip = facts.canSkip && mode !== 'bypassPermissions'
    const answer = await d.ask([
      `Move ${binding.experiment} to the cloud? Claude goes on there for up to ${HOURS} hours, also while this computer is off, and starts with: "${plain(say, 200)}"`,
      'These leave this computer:',
      `  The whole conversation (${mb(size)}): what you and Claude wrote, and the files and command output that Claude read.${keys > 0 ? ` CAREFUL: ${count(keys, 'place', 'places')} in it look like a key or password.` : ''}`,
      `  Your code: ${snap.branch === '' ? '' : `branch ${plain(snap.branch, 80)}, `}commit ${snap.head.slice(0, 8)} with its last 50${snap.loose > 0 ? `, and ${count(snap.loose, 'file', 'files')} not in a commit` : ''}. Files that git ignores stay here.`,
      ...(snap.risky.length > 0 ? [`  CAREFUL: ${snap.risky.length === 1 ? 'this file looks' : `these ${snap.risky.length} files look`} like holding a secret, and would go too: ${snap.risky.slice(0, 6).map(f => plain(f, 80)).join(', ')}${snap.risky.length > 6 ? ', ...' : ''}`] : []),
      `  Claude's memory of this project: ${count(notes.size, 'note', 'notes')}${kept > 0 ? `; ${kept} more that look like holding a key stay here` : ''}.`,
      'Your logins, settings, MCP servers and background commands stay here. Claude there cannot push to GitHub.',
      `Who answers there: ${who}.`,
      `Permissions there: ${MODE_WORDS[mode]}${facts.mode === 'auto' ? ' (auto mode does not work there)' : MODES[facts.mode] === undefined ? '' : ', as here'}. When it has a question, it waits for you.`,
      ...(canSkip ? [`  With "${SKIP}", Claude there changes files and runs every command by itself, and nobody checks them first. It has your code, this conversation and the internet, but none of your logins. That counts for this time only.`] : []),
      'Lumid keeps a record of what runs there and of what Claude is asked and answers, for 30 days unless you changed that. You and Lumid\'s admins can read it.',
      `It uses your Lumid credit for the sandbox, and your model use on Lumid.${facts.isKnown ? '' : ' Claude Code cannot tell whether your organization has data rules, so make sure that you may send this.'}`,
    ].join('\n'), canSkip ? [SEND, SKIP, 'Cancel'] : [SEND, 'Cancel'])
    const skips = canSkip && answer === SKIP
    if (answer !== SEND && !skips) return 'Nothing was sent.'
    const parcel: Parcel = { ...snap, conversation, file, root, memoryDir, mode, model, binding, notes, say, skips }
    this.current = { stop: false, isStarting: false }
    host.clock.after(200, () => void this.transfer(parcel)) // this command must end before the conversation can be left
    return `Sending ${binding.experiment} to the cloud${skips ? ', where Claude runs commands without asking' : ''}. Leave this computer on until it says that it arrived.`
  }

  private async transfer(p: Parcel): Promise<void> {
    const { d } = this
    const { host } = d
    const me = this.current ?? { stop: false, isStarting: false }
    const name = p.binding.experiment
    const isStopped = () => me.stop
    let box = ''
    let hasLeft = false
    try {
      await d.notice(`Sending ${name} to the cloud`)
      // The sandbox gets ready while this side packs. Its own end is near, in case nobody is left to end it.
      const ready = this.ready(p, isStopped, id => { box = id })
      ready.catch(() => { me.stop = true })
      try {
        hasLeft = await d.leave(p.conversation, isStopped)
        if (!hasLeft) throw new Stopped()
        const facts = await this.inFolder(async dir => {
          const [talk] = await Promise.all([this.packTalk(p.file, dir), this.packCode(p, dir), host.fs.write(`${dir}/memory.json`, JSON.stringify(Object.fromEntries([...p.notes].map(([n, t]) => [n, base64(t)]))))])
          await ready
          await this.upload(box, dir, isStopped)
          return talk
        })
        await this.start(p, box, facts, me)
      } catch (error) { await ready.catch(first => { if (!(first instanceof Stopped)) throw first }); throw error }
      host.log(`${name} goes on in the cloud, for up to ${HOURS} hours. You can turn this computer off. Bring it back with /lumid:sessions ${name}`)
    } catch (error) {
      const isGone = box === '' || await d.boxes.kill(box).then(() => true, () => false)
      const words = error instanceof Stopped ? 'Cancelled.' : `That did not work: ${error instanceof Error && error.message !== '' ? error.message : 'unknown'}.`
      if (isGone || !me.isStarting) {
        // Claude does not run there, so the session is here as before. What could not be ended yet is in the bin.
        if (box !== '') await this.forget(p.conversation, box)
        await this.git(p.top, ['update-ref', '-d', `refs/lumid/cloud/${p.conversation}`]).catch(() => {})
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

  private async ready(p: Parcel, isStopped: () => boolean, made: (id: string) => void): Promise<void> {
    const { boxes, host } = this.d
    const box = await boxes.create({
      template: 'common', isDocker: false, size: 'c2m4', seconds: SENDING / 1000, keep: KEPT, key: crypto.randomUUID(),
      metadata: { made_by: 'lumid-plugin', cloud_session: p.binding.experiment },
    })
    made(box)
    await host.store.set(binKey(box), { id: '', sandbox: box, after: (await host.clock.now()) + SENDING } satisfies Bin)
    if (isStopped()) throw new Stopped()
    const exe = (await host.claude()) ?? 'claude'
    const version = /^\d+\.\d+\.\d+/.exec((await host.process.run([exe, '--version'], { cwd: '/', timeoutMs: 10_000 }).catch(() => null))?.stdout ?? '')?.[0]
    const get = (v: string) => `npm install -g --prefix ${FOLDER}/claude --no-audit --no-fund @anthropic-ai/claude-code@${v}`
    await boxes.write(box, `${FOLDER}/cloud_runner.py`, await host.fs.read(`${host.pluginRoot}/hooks/cloud_runner.py`))
    // The code lies at the same path as here, so that the paths in the conversation are right.
    await boxes.run(box, `mkdir -p ${sure(p.top)} && chown user: ${sure(p.top)}`, 'root')
    await this.job(box, version === undefined ? get('latest') : `${get(version)} || ${get('latest')}`, 10, isStopped)
  }

  private async packTalk(file: string, dir: string): Promise<{ size: number; sha: string }> {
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
    await this.sh('gzip "$1"', copy)
    return facts
  }

  private async packCode(p: Parcel, dir: string): Promise<void> {
    const ref = `refs/lumid/cloud/${p.conversation}`
    await this.git(p.top, ['update-ref', ref, p.sent]) // so that git keeps it until it is back
    await this.git('/', ['init', '--quiet', '--bare', '--template=', `${dir}/code`])
    const from = `file://${p.common.split('/').map(encodeURIComponent).join('/')}`
    await this.git(`${dir}/code`, ['fetch', '--quiet', '--no-tags', '--depth', '50', from, `${ref}:refs/lumid/sent`], { timeoutMs: 300_000 })
    await this.sh('tar -czf "$1/code.tar.gz" -C "$1/code" .', dir)
  }

  private async upload(box: string, dir: string, isStopped: () => boolean): Promise<void> {
    const { boxes, host } = this.d
    const parts: { name: string; at: number }[] = []
    let total = 0
    for (const name of ['conversation.gz', 'code.tar.gz', 'memory.json']) {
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

  /** From here on Claude may run there, so this machine remembers it first. */
  private async start(p: Parcel, box: string, talk: { size: number; sha: string }, me: { stop: boolean; isStarting: boolean }): Promise<void> {
    const { d } = this
    const { boxes, host } = d
    if (me.stop) throw new Stopped()
    const { binding } = p
    const job = {
      top: p.top, root: p.root, project: projectKey(p.root), memory: projectKey(p.top), conversation: p.conversation, branch: p.branch, head: p.head, sent: p.sent,
      size: talk.size, sha256: talk.sha, mode: p.skips ? 'bypassPermissions' : p.mode, model: p.model, say: p.say, lumid: d.api().base, claude: `${d.api().base}/claude`,
    }
    const put = (more: object) => boxes.write(box, `${FOLDER}/job.json`, JSON.stringify({ ...job, ...more }), { mode: '0600' })
    await put({ id: '', ends: 0 })
    await this.job(box, `set -e; umask 077; cd ${FOLDER}; mkdir -p in; for f in conversation.gz code.tar.gz memory.json; do cat up/$f.* > in/$f; done; rm -rf up; ${RUNNER} setup`, 10, () => me.stop)
    if (me.stop) throw new Stopped()

    const made = await d.api().call('POST', '/me/cloud-sessions', { sandbox_id: box, claude_session_id: p.conversation, ref: binding.ref, name: binding.experiment, machine: d.machine() }, 20_000)
    const session = readSession(made)
    const token = (made as { token?: unknown }).token
    if (session === null || typeof token !== 'string' || !/^lm_[A-Za-z0-9_-]{20,200}$/.test(token)) throw new SandboxError('', 'Lumid did not answer in the expected form')
    const memory: Record<string, string> = {}
    for (const [n, t] of p.notes) memory[n] = await digest(t)
    const left: Sent = {
      id: session.id, sandbox: box, name: binding.experiment, binding, conversation: p.conversation, file: p.file, size: talk.size, sha: talk.sha,
      top: p.top, root: p.root, branch: p.branch, head: p.head, sent: p.sent, memoryDir: p.memoryDir, memory, mode: p.mode,
    }
    await host.store.set(binKey(box), { id: session.id, sandbox: box, after: (await host.clock.now()) + SENDING } satisfies Bin)
    const ends = Date.parse(session.ends_at) || (await host.clock.now()) + HOURS * 3_600_000
    await put({ id: session.id, ends: Math.floor(ends / 1000) })
    await boxes.write(box, `${FOLDER}/token`, token, { mode: '0600' })
    await boxes.setTimeout(box, Math.max(600, Math.floor((ends - (await host.clock.now())) / 1000)))
    if (me.stop) throw new Stopped()
    me.isStarting = true
    await host.store.set(awayKey(p.conversation), left)
    await host.store.delete(binKey(box))
    await boxes.start(box, `exec ${RUNNER} run`, { user: 'user' })
    for (let i = 0; i < 40; i++) {
      const said = JSON.parse((await boxes.run(box, `cat ${FOLDER}/state.json`)) || '{}') as { state?: string; why?: string }
      if (said.state === 'ended') throw new SandboxError('failed', `Claude stopped there at once (${plain(said.why, 200)})`)
      if (said.state !== undefined && said.state !== 'ready') { if (i > 3 || said.state !== 'busy') return }
      await host.clock.sleep(1_000)
    }
    throw new SandboxError('failed', 'Claude did not start there')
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

  private async empty(bin: Bin): Promise<void> {
    const { api, boxes, host } = this.d
    // Both at once: for some seconds Lumid may still take the token of a session that has ended.
    const done = await Promise.allSettled([
      bin.id === '' ? null : api().call('DELETE', `/me/cloud-sessions/${bin.id}`, undefined, 10_000).catch(error => { if (!(error instanceof ApiError && error.status === 404)) throw error }),
      boxes.kill(bin.sandbox, 2),
    ])
    if (done.every(r => r.status === 'fulfilled')) await host.store.delete(binKey(bin.sandbox))
  }

  // ---- back

  /** Where a conversation is: with us, in the cloud from this machine, or in the cloud from another one. */
  async away(conversation: string): Promise<'no' | 'ours' | 'theirs'> {
    if ((await this.sent(conversation)) !== null) return 'ours'
    return this.status().then(s => (s?.claude_session_id === conversation ? 'theirs' : 'no'), () => 'no')
  }

  /** Asks, ends Claude there, and puts everything in its place here. Answers the conversation to open, or why not. */
  async bring(conversation: string, isStopped: () => boolean, moving: (state: 'waiting' | 'busy') => void): Promise<Outcome | { sessionId: string }> {
    const { d } = this
    const { boxes, host } = d
    const refused = (reason: string): Outcome => ({ status: 'refused', reason })
    const cancelled: Outcome = { status: 'cancelled', reason: 'Nothing was brought back.' }
    const s = await this.sent(conversation)
    if (s === null) {
      const from = await this.status().then(x => x?.machine ?? '', () => '')
      return refused(`It is in the cloud. Bring it back on the computer it was sent from${from === '' ? '' : ` (${from})`}.`)
    }
    try {
      const [now, state] = [await this.status(), await boxes.state(s.sandbox)]
      moving('waiting')
      if (state === 'gone') {
        const answer = await d.ask(`${s.name} was in the cloud, but its sandbox is gone, and what Claude did there with it. Open the conversation as it was when you sent it?`, ['Open it', 'Cancel'])
        if (answer !== 'Open it') return cancelled
        await this.forget(conversation, s.sandbox)
        return { sessionId: conversation }
      }
      const how = now?.id === s.id ? now : { state: 'ended', needs: '' }
      const isBusy = how.state === 'busy' || how.state === 'starting'
      const answer = await d.ask(`${s.name} is in the cloud, where it ${stateWords(how)}. Bring it back here?${isBusy ? ' Claude there stops at once, also in the middle of something; you can tell it to go on here.' : ''}`, [BRING, 'Leave it there'])
      if (answer !== BRING) return cancelled
      moving('busy')
      await d.notice(`Bringing ${s.name} back from the cloud`)
      if (state === 'paused') await boxes.resume(s.sandbox, SENDING / 1000)
      else await boxes.setTimeout(s.sandbox, SENDING / 1000)
      await this.job(s.sandbox, `${RUNNER} stop`, 3, isStopped)
      const { sessionId, words } = await this.inFolder(dir => this.land(s, dir, isStopped))
      await this.git(s.top, ['update-ref', '-d', `refs/lumid/cloud/${conversation}`]).catch(() => {})
      await this.forget(conversation, s.sandbox, s.id)
      this.news = [`${s.name} is back from the cloud.`, ...words, ...(how.state === 'waiting' ? [`It ${stateWords(how).replace('waits', 'waited')}. Tell it to go on, and it asks again here.`] : isBusy ? ['It was still working. Tell it to go on.'] : [])].join(' ')
      return { sessionId }
    } catch (error) {
      if (error instanceof Stopped) return { status: 'cancelled', reason: `Cancelled. ${s.name} is still in the cloud, where Claude has stopped.` }
      if (error instanceof SandboxError || error instanceof GitError || error instanceof ApiError) return refused(`It is still in the cloud: ${plain(error.message, 150)}. Try again.`)
      throw error
    } finally { await d.notice(null).catch(() => {}) }
  }

  private async land(s: Sent, dir: string, isStopped: () => boolean): Promise<{ sessionId: string; words: string[] }> {
    const { boxes, host } = this.d
    // Did somebody go on with it here, although it was away?
    const isThere = await host.fs.exists(s.file)
    const isWhole = isThere && (await this.sha(s.file, s.size)) === s.sha
    let wentOn = !isWhole
    if (isWhole) {
      const { size } = await host.fs.stat(s.file)
      const more = size > s.size ? await this.sh('tail -c "+$2" "$1" | head -c 4000000', s.file, String(s.size + 1)) : ''
      wentOn = more.length >= 3_900_000 || /"type":"(?:user|assistant)"/.test(more)
    }
    const out = JSON.parse((await this.job(s.sandbox, `${RUNNER} collect${wentOn ? ' whole' : ''}`, 10, isStopped)).trim().split('\n').at(-1) ?? '') as Back
    if (![out.head, out.work].every(x => /^[0-9a-f]{40,64}$/.test(x)) || !Array.isArray(out.others) || typeof out.branch !== 'string') throw new SandboxError('', 'the sandbox did not answer in the expected form')
    for (const name of ['conversation.gz', 'memory.json', ...(out.changed ? ['code.bundle'] : [])]) await this.fetch(s.sandbox, dir, name, out.files[name], isStopped)
    if (isStopped()) throw new Stopped()

    const words: string[] = []
    // Each part can be done twice, so when this machine stops in between, bringing it back again puts the rest in place.
    if (out.changed) words.push(...await this.landCode(s, dir, out))
    words.push(...await this.landMemory(s, await host.fs.read(`${dir}/memory.json`)))
    const isOwn = wentOn && isThere
    const sessionId = isOwn ? crypto.randomUUID() : s.conversation
    await this.landTalk(s, dir, sessionId, wentOn || !out.grown)
    await this.d.bind(sessionId, s.binding)
    if (isOwn) words.push(`This conversation went on here too while it was away. The one from the cloud is open now; the other is saved: claude --resume ${s.conversation}`)
    const why = plain(out.state.why, 200)
    if (why !== '' && why !== 'it was called home') words.push(`Claude had stopped there: ${why}.`)
    return { sessionId, words }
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
    await this.sh('cd "$1" && cat "$2".* > "$2"', dir, name)
    if ((await this.sha(`${dir}/${name}`)) !== facts.sha256) throw new SandboxError('', 'a file did not arrive whole')
  }

  /** On the branch it left from, when nothing changed there; else on a branch of its own. */
  private async landCode(s: Sent, dir: string, out: Back): Promise<string[]> {
    const at = `refs/lumid/back/${s.conversation}`
    const [head, work] = [out.head === s.head ? s.head : `${at}/head`, out.work === s.head ? s.head : `${at}/work`]
    const refs = [...(head === s.head ? [] : ['head']), ...(work === s.head ? [] : ['work']), ...out.others.slice(0, 20).map((_, i) => `other/${i}`)]
    await this.git(s.top, ['-c', 'transfer.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--no-recurse-submodules', `${dir}/code.bundle`,
      ...refs.map(r => `+refs/lumid/${r}:${at}/${r}`)], { timeoutMs: 120_000 })
    const words: string[] = []
    try {
      const sha = async (rev: string) => (await this.git(s.top, ['rev-parse', '--verify', '--quiet', rev])).trim()
      if ((await sha(head)) !== out.head || (await sha(work)) !== out.work) throw new SandboxError('', 'the code did not arrive as announced')
      const [sentTree, newTree, headNow] = [await sha(`${s.sent}^{tree}`), await sha(`${out.work}^{tree}`), await sha('HEAD')]
      const branchNow = (await this.git(s.top, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { fine: 1 })).trim()
      const now = await this.tree(s.top)
      const files = (await this.git(s.top, ['diff', '--name-only', '-z', '--no-renames', sentTree, newTree])).split('\0').filter(Boolean)
      const acts = files.filter(f => ACTS.test(f))
      const isDone = headNow === out.head && now === newTree
      // What is staged here is staged again only by hand, so a version that lies in the index alone would be lost.
      const staged = (await this.git(s.top, ['write-tree']).catch(() => '')).trim()
      const isSame = headNow === s.head && branchNow === s.branch && out.branch === s.branch && now === sentTree && [await sha(`${s.head}^{tree}`), sentTree].includes(staged)
      if (isDone) { /* put in place by an earlier try */ }
      else if (isSame && acts.length === 0 && await this.apply(s, dir, out, sentTree, newTree)) {
        words.push(`${count(files.length, 'file', 'files')} changed there, and ${out.head === s.head ? 'the changes are' : 'its commits and changes are'} in ${s.top}.`)
      } else {
        const name = await this.branch(s, `cloud/${s.name}`, out.work)
        words.push(acts.length > 0 && isSame
          ? `Its code is on the branch ${name} and not in your files yet, because it changed ${acts.slice(0, 3).map(f => plain(f, 80)).join(', ')}, which can start programs here. Look at it, then: git merge ${quote(name)}`
          : `The code here changed too, so the code from the cloud is on the branch ${name}. To join them: git merge ${quote(name)}`)
      }
      for (const [i, other] of out.others.slice(0, 20).entries()) {
        const made = await this.branch(s, `cloud/${s.name}-${plain(other, 60).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || i}`, await sha(`${at}/other/${i}`))
        words.push(`Its branch ${plain(other, 60)} is here as ${made}.`)
      }
      return words
    } finally { for (const r of refs) await this.git(s.top, ['update-ref', '-d', `${at}/${r}`]).catch(() => {}) }
  }

  /** False when git would have to overwrite something, such as an ignored file; then nothing was changed. */
  private async apply(s: Sent, dir: string, out: Back, from: string, to: string): Promise<boolean> {
    const env = { GIT_INDEX_FILE: `${dir}/index` }
    await this.git(s.top, ['read-tree', from], { env })
    await this.git(s.top, ['update-index', '-q', '--refresh'], { env, fine: 1 })
    try { await this.git(s.top, ['read-tree', '-m', '-u', from, to], { env, timeoutMs: 120_000 }) } catch { return false }
    if (out.head !== s.head) await this.git(s.top, ['update-ref', '-m', 'back from the cloud', 'HEAD', out.head, s.head])
    await this.git(s.top, ['reset', '--quiet', '--mixed'], { fine: 1 })
    return true
  }

  private async branch(s: Sent, wanted: string, commit: string): Promise<string> {
    for (let i = 1; i < 100; i++) {
      const name = i === 1 ? wanted : `${wanted}-${i}`
      const has = (await this.git(s.top, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], { fine: 1 })).trim()
      if (has === commit) return name
      if (has !== '') continue
      await this.git(s.top, ['update-ref', `refs/heads/${name}`, commit, ''])
      return name
    }
    throw new GitError(`there are too many branches named ${wanted}`)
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

  /** Adds what was said there to the conversation's file, or writes the whole of it under its own id. */
  private async landTalk(s: Sent, dir: string, sessionId: string, isWhole: boolean): Promise<void> {
    const { fs } = this.d.host
    const rows = `${dir}/rows`
    await this.sh('gzip -dc "$1" | head -c "$3" > "$2"', `${dir}/conversation.gz`, rows, String(MOST_TALK + 1))
    const { size } = await fs.stat(rows)
    if (size > MOST_TALK) throw new SandboxError('', 'the conversation is too long to come back')
    const parts: string[] = []
    let last = ''
    let rest = new Uint8Array(0)
    for (let at = 0; at < size; at += 3_000_000) {
      const piece = Uint8Array.from(atob(await fs.readBytes(rows, at, 3_000_000)), c => c.charCodeAt(0))
      const all = new Uint8Array(rest.length + piece.length)
      all.set(rest), all.set(piece, rest.length)
      const end = at + 3_000_000 >= size ? all.length : all.lastIndexOf(10) + 1
      rest = all.slice(end)
      const text = homeRows(new TextDecoder().decode(all.slice(0, end)), s.conversation, sessionId, s.mode === 'manual' ? 'default' : s.mode)
      last = [...text.matchAll(/"uuid":"([0-9a-f-]{36})"/g)].at(-1)?.[1] ?? last
      parts.push(`${dir}/rows.${parts.length}`)
      await fs.write(parts.at(-1) ?? '', text)
    }
    const file = s.file.replace(/[^/]+$/, `${sessionId}.jsonl`)
    if (isWhole) { await this.sh('umask 077; out=$1; shift; cat "$@" > "$out"', file, ...parts); return }
    // It may be there already, from a try that was cut off afterwards.
    const isIn = last !== '' && (await this.sh('tail -c "+$2" "$1" | grep -a -c -F -e "$3" || test $? = 1', file, String(s.size + 1), last)).trim() !== '0'
    if (!isIn && parts.length > 0) await this.sh('out=$1; shift; cat "$@" >> "$out"', file, ...parts)
  }

  // ---- now and then

  /** Says once when it needs the person or is done, and then lets the sandbox rest, which costs nothing. Also ends what was left behind. */
  async look(): Promise<void> {
    const { boxes, host } = this.d
    const now = await host.clock.now()
    if (now < this.lookDue) return
    this.lookDue = now + 60_000
    const keys = await host.store.keys()
    for (const key of keys.filter(k => k.startsWith('cloud-bin:'))) {
      const bin = (await host.store.get(key)) as Bin | undefined
      if (bin !== undefined && bin.after < now) await this.empty(bin).catch(() => {})
    }
    const away = keys.filter(k => k.startsWith('cloud:'))
    if (away.length === 0 || this.current !== null) return
    const there = await this.status()
    if (there === null || !away.includes(awayKey(there.claude_session_id)) || !['waiting', 'idle', 'ended'].includes(there.state)) return
    const told = `cloud-told:${there.id}`
    if ((await host.store.get(told)) === there.state) return
    await host.store.set(told, there.state)
    host.log(`${there.name} in the cloud ${stateWords(there)}. Bring it back with /lumid:sessions ${there.name}`)
    await boxes.setTimeout(there.sandbox_id, 60).catch(() => {})
  }
}

const base64 = (text: string) => {
  const bytes = new TextEncoder().encode(text)
  let out = ''
  for (let i = 0; i < bytes.length; i += 30_000) out += btoa(String.fromCharCode(...bytes.subarray(i, i + 30_000)))
  return out
}

async function digest(text: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** A path as one word of a command that runs in the sandbox. */
function sure(path: string): string {
  if (/[\u0000-\u001f]/.test(path)) throw new GitError('the folder has a name that cannot be sent')
  return quote(path)
}
