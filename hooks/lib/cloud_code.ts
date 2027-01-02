// The code of a session that goes to the cloud and comes back: one or more repositories, each at the same path there as here.
// Nothing here is staged, changed or overwritten on the way out; on the way back only what nobody changed here in the meantime.
import { repoName } from './clone'
import { GitError, readRepo } from './git'
import type { Host } from './host'
import { KEY_FILE, KEYS } from './pack'
import type { Part } from './question'
import { shortNames } from './question'
import { isSlug, plain, quote } from './refs'
import { each, SandboxError } from './sandbox'
import { assertClean } from './secrets'

const MOST_LOOSE = 100_000_000 // files that are not in a commit
const MOST_FILES = 5_000
const MOST_REPOS = 12
const MOST_WORKSPACE = 2_000_000
/** Folders of a machine that a repository cannot take the place of. */
export const SYSTEM = /^\/(?:$|(?:bin|boot|dev|etc|lib|lib64|proc|root|run|sbin|sys|tmp|usr)$|home$|home\/user$|(?:bin|boot|dev|etc|lib|lib64|proc|root|run|sbin|sys|usr)\/)/
/** Files that make a program do something by itself. Changed in the cloud, they come home on a branch only. */
export const ACTS = /(?:^|\/)(?:\.claude|\.vscode|\.idea|\.husky|\.githooks|\.devcontainer)\/|(?:^|\/)(?:\.mcp\.json|\.lumid\.json|\.envrc|\.pre-commit-config\.yaml)$/

/** One repository as it was sent. `sent` is `head` with everything on top that was not in a commit. */
export type Repo = { top: string; branch: string; head: string; sent: string }
export type Found = Repo & { common: string; loose: number; risky: string[]; tree: string }
/** What the sandbox says about one repository. */
export type BackRepo = { head: string; work: string; branch: string; others: string[]; changed: boolean; file: string } | { error: string }
export type Folders = { dirs: string[]
  /** Worktrees that only stand there so that another one builds. */
  spare: string[]
  /** Recorded as the session's, and not there any more. */
  missing: string[]
}

export const mb = (bytes: number) => (bytes < 100_000 ? 'under 0.1 MB' : `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`)
export const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
const nameOf = (path: string) => path.split('/').at(-1) ?? path

/**
 * The worktrees of one session: those that `lumid_work_on` wrote down for the conversation, and whatever stands in the folder that has the
 * session's name. Never another session's, and never a clone.
 */
export async function sessionFolders(host: Host, conversation: string, experiment: string, root: string): Promise<Folders> {
  const held = (await host.store.get(`work:${conversation}`)) as { start?: unknown; name?: unknown; repos?: unknown } | undefined
  const isPart = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/.test(v)
  const work = typeof held?.start === 'string' && held.start.startsWith('/') && isPart(held.name) && Array.isArray(held.repos)
    ? { start: held.start.replace(/\/+$/, ''), name: held.name, repos: held.repos.filter(isPart).slice(0, MOST_REPOS) } : null
  const own = (work?.repos ?? []).map(id => `${work?.start}/_work/${work?.name}/${id}`)
  const starts = new Set([...(work === null ? [] : [work.start]), /^(.*?)\/_work\//.exec(root)?.[1] ?? root.replace(/\/+$/, '')])
  const places = [...starts].flatMap(s => [...new Set([...(work === null ? [] : [work.name]), ...(isSlug(experiment) ? [experiment] : [])])].map(n => `${s}/_work/${n}`))
  const r = places.length === 0 ? null : await host.process.run(['find', ...places, '-mindepth', '2', '-maxdepth', '2', '-name', '.git', '-type', 'f'], { cwd: '/', timeoutMs: 10_000 }).catch(() => null)
  const there = (r?.stdout ?? '').split('\n').filter(Boolean).map(p => p.slice(0, -5)).sort()
  const dirs: string[] = []
  const missing: string[] = []
  const spare: string[] = []
  for (const dir of own) (there.includes(dir) || await host.fs.exists(`${dir}/.git`) ? dirs : missing).push(dir)
  const git = async (dir: string, args: string[]) => {
    const out = await host.process.run(['git', '-C', dir, ...args], { cwd: '/', timeoutMs: 20_000, env: { GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' } }).catch(() => null)
    return out === null || out.exitCode !== 0 ? null : out.stdout.trim()
  }
  for (const dir of there.filter(d => !dirs.includes(d))) {
    const isIdle = (await readRepo(host, dir))?.branch === '' && await git(dir, ['status', '--porcelain']) === '' && await git(dir, ['rev-list', '--count', 'HEAD', '--not', '--remotes']) === '0'
    ;(isIdle ? spare : dirs).push(dir)
  }
  return { dirs, spare, missing }
}

export class Code {
  constructor(private readonly host: Host, private readonly home: string) {}

  async git(dir: string, args: string[], o: { env?: Record<string, string>; timeoutMs?: number; fine?: number } = {}): Promise<string> {
    const name = args[args[0] === '-c' ? 2 : 0]
    let r
    try {
      r = await this.host.process.run(['git', '-C', dir, ...args], {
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
  async sh(script: string, ...values: string[]): Promise<string> {
    const r = await this.host.process.run(['sh', '-c', script, 'sh', ...values], { cwd: '/', timeoutMs: 300_000, env: { LC_ALL: 'C' } }).catch(() => null)
    if (r === null || r.exitCode !== 0) throw new GitError('a step on this machine failed')
    return r.stdout
  }

  // ---- out

  /** Everything in the repository's folder that git does not ignore, as one tree that no branch knows. Nothing is staged or changed.
   *  A repository that lies inside it is left out: git would only note its commit. */
  private async tree(top: string): Promise<string> {
    const { host, home } = this
    const index = `${home}/.lumid/tmp/${crypto.randomUUID()}.index`
    const env = { GIT_INDEX_FILE: index }
    try {
      await host.fs.write(index, '')
      await host.fs.remove(index)
      const real = (await this.git(top, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trim()
      if (await host.fs.exists(real)) await this.sh('cp "$1" "$2"', real, index) // git then knows which files did not change
      else await this.git(top, ['read-tree', 'HEAD'], { env })
      const nested = (await this.git(top, ['ls-files', '--others', '--exclude-standard', '-z'], { env })).split('\0').filter(f => f.endsWith('/'))
      await this.git(top, ['add', '-A', ...(nested.length > 0 ? ['--', '.', ...nested.map(f => `:(exclude,literal)${f.slice(0, -1)}`)] : [])], { env, timeoutMs: 120_000 })
      return (await this.git(top, ['write-tree'], { env })).trim()
    } finally { await host.fs.remove(index).catch(() => {}) }
  }

  /** The repositories in these folders, each once. What may be sent at most counts for all of them together. */
  async look(dirs: readonly string[]): Promise<Found[]> {
    const found = new Map<string, Found>()
    const used = { files: 0, size: 0 }
    for (const dir of dirs) {
      try {
        const [top = '', common = ''] = (await this.git(dir, ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir'])).split('\n')
        if (!found.has(top)) found.set(top, await this.snapshot(top, common, used))
      } catch (error) {
        if (error instanceof GitError && dirs.length > 1) throw new GitError(`${plain(dir, 200)}: ${error.message}`)
        throw error
      }
      if (found.size > MOST_REPOS) throw new GitError(`the session works in more than ${MOST_REPOS} repositories, which is the most that can be sent`)
    }
    return [...found.values()]
  }

  private async snapshot(top: string, common: string, used: { files: number; size: number }): Promise<Found> {
    const { host } = this
    if (SYSTEM.test(top)) throw new GitError(`${top} cannot have the same place in a sandbox`)
    const head = (await this.git(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch(() => { throw new GitError('this repository has no commit yet') })).trim()
    const branch = (await this.git(top, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { fine: 1 })).trim()
    for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
      if (await host.fs.exists((await this.git(top, ['rev-parse', '--path-format=absolute', '--git-path', name])).trim())) throw new GitError('a merge or rebase is under way. Finish it first')
    }
    // Before git takes them in: a folder of data that was never ignored would fill the disk.
    const names = async (args: string[]) => (await this.git(top, args)).split('\0').filter(Boolean)
    const loose = [...new Set([...await names(['diff', '--name-only', '-z', '--ignore-submodules=all', 'HEAD']), ...await names(['ls-files', '--others', '--exclude-standard', '-z'])])].filter(f => !f.endsWith('/'))
    used.files += loose.length
    if (used.files > MOST_FILES) throw new GitError(`${used.files} files are not in a commit. Commit them, or name them in .gitignore`)
    await each(loose, 8, async f => { used.size += (await host.fs.stat(`${top}/${f}`).catch(() => ({ size: 0 }))).size })
    if (used.size > MOST_LOOSE) throw new GitError(`the files that are not in a commit are ${mb(used.size)}; ${mb(MOST_LOOSE)} is the most that can be sent. Commit them, or name them in .gitignore`)
    const tree = await this.tree(top)
    const same = tree === (await this.git(top, ['rev-parse', `${head}^{tree}`])).trim()
    const sent = same ? head : (await this.git(top, ['commit-tree', tree, '-p', head, '-m', 'Not committed at home'])).trim()
    const files = (await this.git(top, ['ls-tree', '-r', '--name-only', '-z', sent])).split('\0').filter(Boolean)
    // Names only: what git found is never printed or read.
    const hits = (await this.git(top, ['grep', '-l', '-z', '-I', '-E', '-e', KEYS, sent, '--'], { fine: 1 })).split('\0').filter(Boolean).map(l => l.slice(sent.length + 1))
    return { top, common, branch, head, sent, tree, loose: loose.length, risky: [...new Set([...files.filter(f => KEY_FILE.test(f)), ...hits])].sort() }
  }

  /** What Claude reads at every start in a folder that is no repository: its CLAUDE.md and its skills, also through links. Text only. */
  async workspace(root: string): Promise<{ files: Map<string, string>; kept: number }> {
    const files = new Map<string, string>()
    let kept = 0
    let size = 0
    const base = root.replace(/\/+$/, '')
    const found = await this.sh('find -L "$1/CLAUDE.md" "$1/.claude/skills" -maxdepth 6 -name .git -prune -o -type f -size -2049k -exec grep -I -l "" {} + 2>/dev/null || :', base)
    for (const path of found.split('\n').filter(Boolean).sort().slice(0, 2_000)) {
      const text = await this.host.fs.read(path)
      size += new TextEncoder().encode(text).length
      try {
        if (size > MOST_WORKSPACE || KEY_FILE.test(path)) throw new Error('stays')
        assertClean(text, { entropy: false })
        files.set(path.slice(base.length + 1), text)
      } catch { kept++ }
    }
    return { files, kept }
  }

  /** Each repository keeps what was sent until it is back. Two worktrees of one clone share its refs, so they are numbered. */
  private ref(conversation: string, i: number, kind: 'cloud' | 'back' = 'cloud'): string { return `refs/lumid/${kind}/${conversation}${i === 0 ? '' : `.${i}`}` }

  /** The last commits of each, packed as `code-<number>.tar.gz`. Answers the names. */
  async pack(repos: readonly Found[], conversation: string, dir: string): Promise<string[]> {
    await each(repos, 3, (r, i) => this.packOne(r, i, conversation, dir))
    return repos.map((_, i) => `code-${i}.tar.gz`)
  }

  private async packOne(r: Found, i: number, conversation: string, dir: string): Promise<void> {
    const ref = this.ref(conversation, i)
    const bare = `${dir}/code-${i}`
    await this.git(r.top, ['update-ref', ref, r.sent]) // so that git keeps it until it is back
    await this.git('/', ['init', '--quiet', '--bare', '--template=', bare])
    const from = `file://${r.common.split('/').map(encodeURIComponent).join('/')}`
    await this.git(bare, ['fetch', '--quiet', '--no-tags', '--depth', '50', from, `${ref}:refs/lumid/sent`], { timeoutMs: 300_000 })
    await this.sh('tar -czf "$1.tar.gz" -C "$1" . && rm -rf "$1"', bare)
  }

  /** Only what the other side does not have: nothing of a repository that did not change, and new commits alone where that is possible. Answers the names. */
  async packChanges(repos: readonly Found[], conversation: string, dir: string, last: readonly Repo[]): Promise<string[]> {
    const names: string[] = []
    await each(repos, 3, async (r, i) => {
      const was = last.find(l => l.top === r.top)
      if (was !== undefined && was.sent === r.sent && was.head === r.head && was.branch === r.branch) return
      const ref = this.ref(conversation, i)
      await this.git(r.top, ['update-ref', ref, r.sent])
      const isSmall = was !== undefined && await this.git(r.top, ['bundle', 'create', '--quiet', `${dir}/code-${i}.bundle`, ref, `^${was.sent}`]).then(() => true, () => false)
      if (!isSmall) await this.packOne(r, i, conversation, dir)
      names.push(`code-${i}.${isSmall ? 'bundle' : 'tar.gz'}`)
    })
    return names
  }

  async forget(tops: readonly string[], conversation: string): Promise<void> {
    for (const [i, top] of tops.entries()) await this.git(top, ['update-ref', '-d', this.ref(conversation, i)]).catch(() => {})
  }

  /** Was exactly this sent from here? Nobody in a sandbox can write a ref in a repository of this computer. */
  async isSent(r: Repo, i: number, conversation: string): Promise<boolean> {
    return (await this.git(r.top, ['rev-parse', '--verify', '--quiet', this.ref(conversation, i)], { fine: 1 }).catch(() => '')).trim() === r.sent
  }

  // ---- back

  /** On the branch it left from, when nothing changed there; else on a branch of its own. Can be done twice. */
  async land(r: Repo, i: number, s: { name: string; conversation: string; isOne: boolean }, dir: string, out: Exclude<BackRepo, { error: string }>): Promise<string[]> {
    const { top } = r
    if (!(await this.host.fs.exists(top))) throw new GitError('its folder is not there any more')
    const at = this.ref(s.conversation, i, 'back')
    const [head, work] = [out.head === r.head ? r.head : `${at}/head`, out.work === r.head ? r.head : `${at}/work`]
    const refs = [...(head === r.head ? [] : ['head']), ...(work === r.head ? [] : ['work']), ...out.others.slice(0, 20).map((_, n) => `other/${n}`)]
    if (refs.length > 0) {
      await this.git(top, ['-c', 'transfer.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--no-recurse-submodules', `${dir}/${out.file}`,
        ...refs.map(x => `+refs/lumid/${x}:${at}/${x}`)], { timeoutMs: 120_000 })
    }
    const words: string[] = []
    const where = s.isOne ? '' : `${top}: `
    try {
      const sha = async (rev: string) => (await this.git(top, ['rev-parse', '--verify', '--quiet', rev])).trim()
      if ((await sha(head)) !== out.head || (await sha(work)) !== out.work) throw new SandboxError('', 'the code did not arrive as announced')
      const [sentTree, newTree, headNow] = [await sha(`${r.sent}^{tree}`), await sha(`${out.work}^{tree}`), await sha('HEAD')]
      const branchNow = (await this.git(top, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { fine: 1 })).trim()
      const now = await this.tree(top)
      const files = (await this.git(top, ['diff', '--name-only', '-z', '--no-renames', sentTree, newTree])).split('\0').filter(Boolean)
      const acts = files.filter(f => ACTS.test(f))
      const isDone = headNow === out.head && now === newTree
      // What is staged here is staged again only by hand, so a version that lies in the index alone would be lost.
      const staged = (await this.git(top, ['write-tree']).catch(() => '')).trim()
      const isSame = headNow === r.head && branchNow === r.branch && out.branch === r.branch && now === sentTree && [await sha(`${r.head}^{tree}`), sentTree].includes(staged)
      if (isDone) { /* put in place by an earlier try */ }
      else if (isSame && acts.length === 0 && await this.apply(r, `${dir}/index-${i}`, out.head, sentTree, newTree)) {
        words.push(`${count(files.length, 'file', 'files')} changed there, and ${out.head === r.head ? 'the changes are' : 'its commits and changes are'} in ${top}.`)
      } else {
        const name = await this.branch(top, `cloud/${s.name}`, out.work)
        words.push(acts.length > 0 && isSame
          ? `${where}Its code is on the branch ${name} and not in your files yet, because it changed ${acts.slice(0, 3).map(f => plain(f, 80)).join(', ')}, which can start programs here. Look at it, then: git merge ${quote(name)}`
          : `${where}The code here changed too, so the code from the cloud is on the branch ${name}. To join them: git merge ${quote(name)}`)
      }
      for (const [n, other] of out.others.slice(0, 20).entries()) {
        const made = await this.branch(top, `cloud/${s.name}-${plain(other, 60).replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || n}`, await sha(`${at}/other/${n}`))
        words.push(`${where}Its branch ${plain(other, 60)} is here as ${made}.`)
      }
      return words
    } finally { for (const x of refs) await this.git(top, ['update-ref', '-d', `${at}/${x}`]).catch(() => {}) }
  }

  /** False when git would have to overwrite something, such as an ignored file; then nothing was changed. */
  private async apply(r: Repo, index: string, head: string, from: string, to: string): Promise<boolean> {
    const env = { GIT_INDEX_FILE: index }
    await this.git(r.top, ['read-tree', from], { env })
    await this.git(r.top, ['update-index', '-q', '--refresh'], { env, fine: 1 })
    try { await this.git(r.top, ['read-tree', '-m', '-u', from, to], { env, timeoutMs: 120_000 }) } catch { return false }
    if (head !== r.head) await this.git(r.top, ['update-ref', '-m', 'back from the cloud', 'HEAD', head, r.head])
    await this.git(r.top, ['reset', '--quiet', '--mixed'], { fine: 1 })
    return true
  }

  private async branch(top: string, wanted: string, commit: string): Promise<string> {
    for (let i = 1; i < 100; i++) {
      const name = i === 1 ? wanted : `${wanted}-${i}`
      const has = (await this.git(top, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], { fine: 1 })).trim()
      if (has === commit) return name
      if (has !== '') continue
      await this.git(top, ['update-ref', `refs/heads/${name}`, commit, ''])
      return name
    }
    throw new GitError(`there are too many branches named ${wanted}`)
  }
}

/** What leaves this computer of the code, for the question. */
export function codeWords(repos: readonly Found[], root: string, f: Folders, workspace: { files: ReadonlyMap<string, string>; kept: number }): Part[] {
  const loose = (n: number) => (n > 0 ? `, and ${count(n, 'file', 'files')} not in a commit` : '')
  const facts = (r: Found) => `${r.branch === '' ? '' : `branch ${plain(r.branch, 80)}, `}commit ${r.head.slice(0, 8)} with its last 50${loose(r.loose)}`
  const secret = (n: number) => `CAREFUL: ${n === 1 ? 'this file looks' : `these ${n} files look`} like holding a secret, and would go too`
  const care = (r: Found) => (r.risky.length === 0 ? [] : [`  ${secret(r.risky.length)}: ${r.risky.slice(0, 200).map(x => plain(x, 300)).join(', ')}${r.risky.length > 200 ? ', ...' : ''}`])
  const [one] = repos
  const skills = [...workspace.files.keys()].filter(n => n !== 'CLAUDE.md').length
  const sum = (of: (r: Found) => number) => repos.reduce((n, r) => n + of(r), 0)
  const risky = sum(r => r.risky.length)
  const short = `${loose(sum(r => r.loose))}. Files that git ignores stay here.${risky === 0 ? '' : ` CAREFUL: ${risky === 1 ? '1 file looks' : `${risky} files look`} like holding a secret, and would go too.`}`
  return [
    ...(one === undefined ? [`  No code: ${plain(root, 200)} is not in a git repository, and this session has no work folder of its own.`]
      : repos.length === 1 ? [{ rank: 1, full: [`  Your code: ${one.top === root ? '' : `${plain(one.top, 200)}, `}${facts(one)}. Files that git ignores stay here.`, ...care(one)].join('\n'),
        short: `  Your code: ${shortNames([plain(nameOf(one.top), 200)], 60)}, with its last 50 commits${short}` }]
      : [{ rank: 1, full: [`  Your code, in ${repos.length} repositories. Files that git ignores stay here.`, ...repos.flatMap(r => [`  - ${plain(r.top, 1_000)}: ${facts(r)}`, ...care(r)])].join('\n'),
        short: `  Your code, in ${repos.length} repositories: ${shortNames(repos.map(r => plain(nameOf(r.top), 200)), 24)}. The last 50 commits of each${short}` }]),
    ...(workspace.files.size > 0 ? [{ rank: 3, full: `  From ${plain(root, 200)}: ${[...(workspace.files.has('CLAUDE.md') ? ['CLAUDE.md'] : []), ...(skills > 0 ? [`${count(skills, 'file', 'files')} of its skills`] : [])].join(' and ')}, and nothing else of it.`,
      short: `  Of the start folder: ${count(workspace.files.size, 'file', 'files')}, its CLAUDE.md and skills.` }] : []),
    ...(workspace.kept > 0 ? [{ rank: 3, full: `  ${count(workspace.kept, 'file', 'files')} of its CLAUDE.md and skills ${workspace.kept === 1 ? 'stays' : 'stay'} here, as too big or looking like holding a key.`, short: `  ${count(workspace.kept, 'more file', 'more files')} of it ${workspace.kept === 1 ? 'stays' : 'stay'} here.` }] : []),
    ...(f.spare.length > 0 ? [{ rank: 2, full: `  Only there for builds, so not sent: ${f.spare.map(nameOf).map(n => plain(n, 60)).join(', ')}.`, short: '' }] : []),
    ...(f.missing.length > 0 ? [{ rank: 2, full: `  CAREFUL: not on this computer any more, so not sent: ${f.missing.map(d => plain(d, 1_000)).join(', ')}.`, short: `  CAREFUL: ${count(f.missing.length, 'folder', 'folders')} of it not on this computer any more, so not sent.` }] : []),
  ]
}

/** Repositories that Claude made there by itself, to be told. */
export const cloneWords = (path: string, remote: string) => `Claude also made a clone there, ${plain(path, 200)}${remote === '' ? '' : ` of ${plain(repoName(remote), 60) || plain(remote, 100)}`}, which was not brought`
