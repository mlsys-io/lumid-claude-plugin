// Git for the notes. Always argument lists, never a shell. Files are written with git's own object commands, so nothing is
// checked out, any number of terminals can share the clone, and the remote decides who was first.
import type { Host } from './host'

import type { Notes } from './notes'
import { emptyNotes, fit, mergeNotes, parseNotes, renderBody, renderHeader, renderNotes } from './notes'
import { assertClean } from './secrets'
import { isSlug } from './refs'
import type { Spec } from './summary'
import { readSpecs } from './summary'

const ID = { GIT_AUTHOR_NAME: 'Lumid plugin', GIT_AUTHOR_EMAIL: 'claude-code@lum.id', GIT_COMMITTER_NAME: 'Lumid plugin', GIT_COMMITTER_EMAIL: 'claude-code@lum.id' }

export class GitError extends Error {}

export class Workspace {
  private isReady = false
  private n = 0

  /** `dir` is ~/.lumid/workspaces/<app>; `me` names this terminal's own refs, so two terminals never lock each other. */
  constructor(
    readonly host: Host, readonly dir: string, readonly url: string, readonly xpUrl: string,
    private readonly token: string, readonly me: string,
  ) {}

  private async git(args: string[], o: { env?: Record<string, string>; stdin?: string; timeoutMs?: number; isRemote?: true; isNoneOk?: true } = {}): Promise<string> {
    // The token travels in this one process's environment: not in an argument, an address or a config file.
    const auth: Record<string, string> = o.isRemote
      ? {
          GIT_CONFIG_COUNT: '3',
          GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
          GIT_CONFIG_KEY_1: `http.${this.xpUrl}/.extraHeader`, GIT_CONFIG_VALUE_1: `Authorization: Basic ${btoa(`lumid:${this.token}`)}`,
          GIT_CONFIG_KEY_2: 'http.followRedirects', GIT_CONFIG_VALUE_2: 'false',
        }
      : {}
    let r
    try {
      r = await this.host.process.run(['git', '--git-dir', this.dir, ...args], {
        cwd: '/', timeoutMs: o.timeoutMs ?? 10_000, ...(o.stdin === undefined ? {} : { stdin: o.stdin }),
        env: { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_TRACE: '0', GIT_TRACE_CURL: '0', GIT_CURL_VERBOSE: '0', LC_ALL: 'C', ...ID, ...auth, ...o.env },
      })
    } catch { throw new GitError(`git ${args[0]} did not finish`) }
    if (r.exitCode !== 0 && !(o.isNoneOk && r.exitCode === 1)) throw new GitError(`git ${args[0]} failed (${r.exitCode})`)
    return r.stdout
  }

  private async ready(): Promise<void> {
    if (this.isReady) return
    // `git init` on an existing repository changes nothing. Two terminals doing the very first one at once can trip over
    // each other, so it is tried again.
    for (let i = 0; ; i++) {
      let r
      try { r = await this.host.process.run(['git', 'init', '--quiet', '--bare', this.dir], { cwd: '/', timeoutMs: 10_000 }) } catch { throw new GitError('git is not available') }
      if (r.exitCode === 0) break
      if (i === 5) throw new GitError('git init failed')
      await this.host.clock.sleep(50 + Math.random() * 100)
    }
    this.isReady = true
  }

  /** Fetches branches into this terminal's own refs and answers their commits. */
  async fetch(timeoutMs = 10_000): Promise<Map<string, string>> {
    await this.ready()
    const ns = `refs/lumid/${this.me}`
    const get = () => this.git(['fetch', '--quiet', '--no-tags', '--prune', '--no-write-fetch-head', '--no-auto-maintenance', this.url,
      `+refs/heads/main:${ns}/main`, `+refs/heads/cc/*:${ns}/cc/*`], { isRemote: true, timeoutMs })
    try { await get() } catch (error) {
      if (!(error instanceof GitError) || !error.message.includes('failed')) throw error
      await this.host.clock.sleep(100 + Math.random() * 200) // two fetches of this terminal at once are in each other's way
      await get()
    }
    return this.heads()
  }

  async heads(): Promise<Map<string, string>> {
    const ns = `refs/lumid/${this.me}/`
    const out = await this.git(['for-each-ref', '--format=%(objectname) %(refname)', ns])
    return new Map(out.split('\n').filter(Boolean).map(l => {
      const at = l.indexOf(' ')
      return [l.slice(at + 1 + ns.length), l.slice(0, at)]
    }))
  }

  async read(commit: string, path: string): Promise<string | null> {
    const listed = await this.git(['ls-tree', commit, '--', path])
    return listed.trim() === '' ? null : this.git(['cat-file', 'blob', `${commit}:${path}`])
  }

  async list(commit: string, folder: string): Promise<string[]> {
    const out = await this.git(['ls-tree', '--name-only', commit, '--', `${folder}/`])
    return out.split('\n').filter(Boolean).map(p => p.slice(folder.length + 1))
  }

  /** The lines of a folder's files that match one of these patterns. One process, however many files there are. */
  async grep(commit: string, folder: string, patterns: readonly string[]): Promise<{ path: string; line: string }[]> {
    const out = await this.git(['grep', '-I', '--no-color', ...patterns.flatMap(p => ['-e', p]), commit, '--', folder], { isNoneOk: true })
    return out.split('\n').flatMap(l => {
      const m = l.startsWith(`${commit}:`) ? /^([^:]+):(.*)$/.exec(l.slice(commit.length + 1)) : null
      return m === null ? [] : [{ path: m[1] ?? '', line: m[2] ?? '' }]
    })
  }

  /** Status and time of falling asleep of every experiment, in one call. */
  async specs(commit: string): Promise<Map<string, Spec>> {
    // It answers 1 when no file has such a line.
    return readSpecs(await this.git(['grep', '-E', '^(status|slept_at):', commit, '--', 'experiments/']).catch(() => ''))
  }

  /** One commit on top of `parents[0]` with these files changed; null takes a file away. */
  async commit(parents: string[], files: Record<string, string | null>, message: string): Promise<string> {
    const index = `${this.dir}/lumid-index-${this.me}-${++this.n}`
    const env = { GIT_INDEX_FILE: index }
    try {
      await this.git(['read-tree', parents[0] ?? ''], { env })
      for (const [path, content] of Object.entries(files)) {
        if (content === null) { await this.git(['update-index', '--index-info'], { env, stdin: `0 ${'0'.repeat(40)}\t${path}\n` }); continue } // --force-remove wants a work tree
        const blob = (await this.git(['hash-object', '-w', '--stdin'], { stdin: content })).trim()
        await this.git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { env })
      }
      const tree = (await this.git(['write-tree'], { env })).trim()
      return (await this.git(['commit-tree', tree, ...parents.flatMap(p => ['-p', p]), '-F', '-'], { stdin: message })).trim()
    } finally { await this.host.fs.remove(index).catch(() => {}) }
  }

  /** Never forced: the remote refuses it when somebody else pushed first. */
  async push(commit: string, branch: string, timeoutMs = 10_000): Promise<void> {
    await this.git(['push', '--quiet', this.url, `${commit}:refs/heads/${branch}`], { isRemote: true, timeoutMs })
  }

  /** Takes a branch away at the remote. */
  async drop(branch: string, timeoutMs = 10_000): Promise<void> {
    await this.git(['push', '--quiet', this.url, `:refs/heads/${branch}`], { isRemote: true, timeoutMs })
  }

  /**
   * Builds and pushes until it lands. `build` gets fresh heads each time. A push that failed for another reason than a
   * newer branch is not repeated.
   */
  async publish(branch: string, build: (heads: Map<string, string>) => Promise<string | null>, o: { timeoutMs?: number; tries?: number } = {}): Promise<boolean> {
    let heads = await this.fetch(o.timeoutMs)
    for (let i = 0; ; i++) {
      const commit = await build(heads)
      if (commit === null) return false
      try {
        await this.push(commit, branch, o.timeoutMs)
        return true
      } catch (error) {
        if (i + 1 >= (o.tries ?? 10)) throw error
        await this.host.clock.sleep(50 + Math.random() * 200 * (i + 1))
        const now = await this.fetch(o.timeoutMs)
        if (now.get(branch) === commit) return true
        if (now.get(branch) === heads.get(branch) && i >= 1) throw error
        heads = now
      }
    }
  }

  async readNotes(experiment: string, heads: Map<string, string>, workflow = ''): Promise<Notes> {
    const at = heads.get(`cc/${experiment}`) ?? heads.get('main')
    const source = at === undefined ? null : await this.read(at, `notes/${experiment}.md`)
    return source === null ? emptyNotes(experiment, workflow) : parseNotes(source)
  }

  /** Saves `mine`, written from `base`, on branch cc/<experiment>. */
  async saveNotes(mine: Notes, base: Notes | null, o: { timeoutMs?: number; tries?: number } = {}): Promise<Notes> {
    if (!isSlug(mine.experiment)) throw new GitError('bad experiment name')
    const branch = `cc/${mine.experiment}`
    let saved = mine
    await this.publish(branch, async heads => {
      const parent = heads.get(branch) ?? heads.get('main')
      if (parent === undefined) throw new GitError('the app has no main branch')
      const theirs = await this.readNotes(mine.experiment, heads, mine.workflow)
      saved = fit(mergeNotes(theirs, base, mine))
      // The last gate: the exact text about to be committed. The header holds only ids, paths and addresses.
      assertClean(renderBody(saved.sections))
      assertClean(renderHeader(saved), { entropy: false })
      return this.commit([parent], { [`notes/${mine.experiment}.md`]: renderNotes(saved) }, `notes: ${mine.experiment}\n`)
    }, o)
    return saved
  }

  async forget(): Promise<void> {
    for (const name of (await this.heads()).keys()) await this.git(['update-ref', '-d', `refs/lumid/${this.me}/${name}`])
  }
}

/** `git@host:a/b.git` and `https://user:pw@host/a/b` become `https://host/a/b.git`: no login, ever. */
export function cleanRemote(remote: string): string {
  const r = remote.trim()
  const m = /^(?:https?|ssh|git):\/\/(?:[^/]*@)?([^/:@]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/.exec(r) ?? /^(?:[^/@:]+@)?([^/@:]+):(?!\/\/)(.+?)(?:\.git)?\/?$/.exec(r)
  if (!m || /[?#@\s]/.test(m[2] ?? '')) return ''
  return `https://${m[1]}/${m[2]}.git`
}

export type Repo = { dir: string; remote: string; branch: string; head: string }

/** What a folder's repository stands on; null when it is not in one, or has no remote we can name. */
export async function readRepo(host: Host, dir: string): Promise<Repo | null> {
  const run = async (args: string[]) => {
    const r = await host.process.run(['git', '-C', dir, ...args], { cwd: '/', timeoutMs: 3_000, env: { GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } })
    return r.exitCode === 0 ? r.stdout.trim() : ''
  }
  try {
    const [top = '', head = ''] = (await run(['rev-parse', '--show-toplevel', 'HEAD'])).split('\n')
    if (!/^[0-9a-f]{40}$/.test(head)) return null
    const branch = await run(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    return { dir: top, head, branch, remote: cleanRemote(await run(['remote', 'get-url', 'origin'])) }
  } catch { return null }
}
