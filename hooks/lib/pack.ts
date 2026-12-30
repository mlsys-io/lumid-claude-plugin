// The files that go to a sandbox: those of the last commit, and nothing else. `git archive` reads them from the commit, so an
// untracked, ignored or changed file cannot slip in.
import { GitError } from './git'
import type { Host } from './host'
import { CHUNK, each } from './sandbox'
import type { Sandboxes } from './sandbox'
import { FILE, REPO_DIR } from './recipe'

const MOST = 100 * CHUNK // 52 MB packed

/** Shapes of real keys, for `git grep`; and names of files that hold them. */
export const KEYS = '(gh[a-z]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|lm_[a-z]+_[A-Za-z0-9_-]{12,}|bk_(live|test)_[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{20,}|xox[a-z]-[A-Za-z0-9-]{10,}|(AKIA|ASIA)[A-Z0-9]{16}|BEGIN [A-Z ]*PRIVATE KEY)'
export const KEY_FILE = /(?:^|\/)(?:\.env(?:\.(?!example$|sample$|template$|dist$)[^/]*)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|p12|pfx|key|pat|keystore)|\.npmrc|\.pypirc|\.netrc|credentials\.json)$/i

export type Tree = {
  dir: string; common: string; head: string; branch: string
  files: string[]
  /** Tracked files that differ from the commit, and files git does not know. None of these changes is sent. */
  changed: number; untracked: number
  /** Tracked files that seem to hold a secret. */
  risky: string[]
  /** What the recipe leaves out, and how many files that is. */
  skip: string[]; skipped: number
}

/** The same commit without the files and folders in `skip`. */
export function without(t: Tree, skip: readonly string[]): Tree {
  const isIn = (f: string) => !skip.some(s => f === s || f.startsWith(`${s}/`))
  const files = t.files.filter(isIn)
  return { ...t, files, risky: t.risky.filter(isIn), skip: [...skip], skipped: t.files.length - files.length }
}

export class Packer {
  constructor(readonly host: Host, private readonly home: string) {}

  private async git(dir: string, args: string[], isNoMatchFine = false): Promise<string> {
    let r
    try {
      r = await this.host.process.run(['git', '-C', dir, ...args], { cwd: '/', timeoutMs: 60_000, env: { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } })
    } catch { throw new GitError(`git ${args[0]} did not finish`) }
    if (r.exitCode !== 0 && !(isNoMatchFine && r.exitCode === 1)) throw new GitError(`git ${args[0]} failed (${r.exitCode})`)
    if (r.isStdoutTruncated) throw new GitError('the repository has too many files')
    return r.stdout
  }

  async read(folder: string): Promise<Tree> {
    const top = await this.git(folder, ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir']).catch(() => { throw new GitError('this folder is not in a git repository') })
    const [dir = '', common = ''] = top.split('\n')
    const head = (await this.git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch(() => { throw new GitError('this repository has no commit yet') })).trim()
    const branch = (await this.git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], true)).trim()
    const files = (await this.git(dir, ['ls-tree', '-r', '--name-only', '-z', head])).split('\0').filter(Boolean)
    const status = (await this.git(dir, ['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=all'])).split('\n').filter(Boolean)
    const untracked = status.filter(l => l.startsWith('??')).length
    // Names only: what git found is never printed or read.
    const hits = (await this.git(dir, ['grep', '-l', '-z', '-I', '-E', '-e', KEYS, head, '--'], true)).split('\0').filter(Boolean).map(l => l.slice(head.length + 1))
    return { dir, common, head, branch, files, changed: status.length - untracked, untracked, risky: [...new Set([...files.filter(f => KEY_FILE.test(f)), ...hits])].sort(), skip: [], skipped: 0 }
  }

  /** A file of the commit, or null. */
  async file(t: Tree, path: string): Promise<string | null> {
    return t.files.includes(path) ? this.git(t.dir, ['cat-file', 'blob', `${t.head}:${path}`]) : null
  }

  /** Packs the commit into pieces of base64, small enough to send. */
  async pack(t: Tree): Promise<string[]> {
    const path = `${this.home}/.lumid/tmp/${crypto.randomUUID()}.tar.gz`
    try {
      await this.host.fs.write(path, '') // makes the folder
      await this.git(t.dir, ['archive', '--format=tar.gz', '-o', path, t.head, ...(t.skip.length > 0 ? ['--', '.', ...t.skip.map(s => `:(exclude,literal)${s}`)] : [])])
      const { size } = await this.host.fs.stat(path)
      if (size > MOST) throw new GitError(`the branch is ${Math.ceil(size / 1e6)} MB packed; ${Math.floor(MOST / 1e6)} MB is the most that can be sent. Name folders that are not needed in "skip" in ${FILE}`)
      const pieces: string[] = []
      for (let at = 0; at < size; at += CHUNK) pieces.push(await this.host.fs.readBytes(path, at, CHUNK))
      return pieces
    } finally { await this.host.fs.remove(path).catch(() => {}) }
  }
}

/** Puts the packed commit into a sandbox, at REPO_DIR. Sends no more once it is stopped. */
export async function unpack(boxes: Sandboxes, id: string, pieces: readonly string[], isStopped: () => boolean): Promise<void> {
  await each(pieces, 4, async (piece, i) => { if (!isStopped()) await boxes.upload(id, `/tmp/lumid/${String(i).padStart(3, '0')}`, piece) })
  if (isStopped()) return
  await boxes.run(id, `set -o pipefail; mkdir -p ${REPO_DIR} && cat /tmp/lumid/* | tar -xzf - -C ${REPO_DIR}`)
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Says which state is sent, and what is not. */
export function sentWords(t: Tree): string {
  const out = [`${count(t.files.length, 'file', 'files')} of commit ${t.head.slice(0, 8)}${t.branch === '' ? '' : ` on ${t.branch}`}`]
  if (t.skipped > 0) out.push(`left out by ${FILE}: ${count(t.skipped, 'file', 'files')} in ${t.skip.slice(0, 4).join(', ')}${t.skip.length > 4 ? ', ...' : ''}`)
  if (t.changed > 0) out.push(`NOT sent: your changes to ${count(t.changed, 'file', 'files')} since that commit`)
  if (t.untracked > 0) out.push(`${t.changed > 0 ? 'nor' : 'NOT sent:'} ${count(t.untracked, 'file or folder', 'files or folders')} git does not track`)
  return out.join('; ')
}
