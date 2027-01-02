// A place to work in a repository: a worktree of the person's own clone, started from the newest commit of the remote, in the folder of the
// Lumid session. The clone is fetched into, and its files are never touched.
import { isBranch, join, QUIET } from './clone'
import { GitError, readRepo } from './git'
import type { Host } from './host'
import { plain } from './refs'
import type { Entry, RepoMap } from './repos'
import { byId, isSameRemote } from './repos'

export const folderOf = (start: string, e: Entry) => (e.folder.startsWith('/') ? e.folder : join(start, e.folder))

export class Places {
  constructor(private readonly host: Host) {}

  private async git(dir: string, args: string[], timeoutMs = 20_000): Promise<{ isOk: boolean; out: string; error: string }> {
    try {
      const r = await this.host.process.run(['git', '-C', dir, ...args], { cwd: '/', timeoutMs, env: { ...QUIET, GIT_OPTIONAL_LOCKS: '0' } })
      return { isOk: r.exitCode === 0, out: r.stdout.trim(), error: plain(r.stderr.replace(/:\/\/[^/@\s]+@/g, '://'), 300) }
    } catch { return { isOk: false, out: '', error: `git ${args[0]} did not finish` } }
  }

  private async must(dir: string, args: string[], timeoutMs?: number): Promise<string> {
    const r = await this.git(dir, args, timeoutMs)
    if (!r.isOk) throw new GitError(`git ${args[0]} failed in ${dir}. ${r.error}`)
    return r.out
  }

  /** The clone on this computer, or why it cannot be used. */
  async clone(start: string, e: Entry): Promise<{ dir: string; branch: string; changed: number } | { problem: string }> {
    const dir = folderOf(start, e)
    if (!(await this.host.fs.exists(dir))) return { problem: `${e.id} is not on this computer: there is no folder ${dir}. Get it with: git clone ${e.remote} ${dir}` }
    const repo = await readRepo(this.host, dir)
    const isTop = repo !== null && (await this.git(dir, ['rev-parse', '--show-prefix'])).out === ''
    if (!isTop) return { problem: `${dir} is not a clone of its own, so ${e.id} cannot be used from there.` }
    if (!isSameRemote(repo.remote, e.remote)) return { problem: `${dir} is a clone of ${repo.remote || 'something else'}, not of ${e.remote}.` }
    const changed = (await this.git(dir, ['status', '--porcelain'])).out.split('\n').filter(Boolean).length
    return { dir, branch: repo.branch, changed }
  }

  /** The newest commits of the branch to start from. False when the remote could not be read. */
  private async refresh(dir: string, branch: string): Promise<boolean> {
    for (let i = 0; i < 2; i++) { // another terminal may be fetching into the same clone
      if ((await this.git(dir, ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], 300_000)).isOk) return true
      if (i === 0) await this.host.clock.sleep(1_500)
    }
    return false
  }

  /** The folder that has this branch checked out; '' when none has, or when it is gone. */
  private async holder(clone: string, branch: string): Promise<string> {
    for (const tree of (await this.git(clone, ['worktree', 'list', '--porcelain'])).out.split('\n\n')) {
      const lines = tree.split('\n')
      const dir = lines.includes(`branch refs/heads/${branch}`) ? lines.find(l => l.startsWith('worktree '))?.slice(9) ?? '' : ''
      if (dir !== '' && await this.host.fs.exists(dir)) return dir
    }
    return ''
  }

  /** A worktree at `dir`, on `branch`, or on no branch when it only has to stand there for a build. What is there already stays. */
  private async stand(clone: string, e: Entry, dir: string, branch: string): Promise<{ dir: string; isNew: boolean }> {
    const start = `refs/remotes/origin/${e.branch}`
    const isLocal = branch !== '' && (await this.git(clone, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).isOk
    if (await this.host.fs.exists(dir)) {
      const repo = await readRepo(this.host, dir)
      if (repo === null || !isSameRemote(repo.remote, e.remote)) throw new GitError(`${dir} exists and is something else`)
      // It stood there for another repository's build. Now it is worked in, so it gets the branch.
      if (branch !== '' && repo.branch === '') await this.must(dir, ['switch', '--quiet', ...(isLocal ? [branch] : ['--no-track', '-c', branch])], 120_000)
      return { dir, isNew: false }
    }
    const held = isLocal ? await this.holder(clone, branch) : ''
    if (held !== '') return { dir: held, isNew: false }
    // --force only because git remembers a worktree whose folder somebody deleted; a folder that exists is never written over.
    await this.must(clone, ['worktree', 'add', '--quiet', '--force', ...(branch === '' ? ['--detach', dir, start] : isLocal ? [dir, branch] : ['--no-track', '-b', branch, dir, start])], 300_000)
    return { dir, isNew: true }
  }

  /**
   * The place for one repository of a session, and beside it those it needs for a build. Those are worktrees too, not links to the clones:
   * `..` inside a link leads out of the session's folder, a clone may be old or half changed, and an edit through a link would land in it.
   */
  async workOn(start: string, name: string, e: Entry, map: RepoMap): Promise<{ dir: string; lines: string[] }> {
    if (!isBranch(name) || name.includes('/')) throw new GitError('the session has no name that a branch can have')
    const clone = await this.clone(start, e)
    if ('problem' in clone) throw new GitError(clone.problem)
    const home = join(join(start, '_work'), name)
    const needed = new Map<string, Entry>()
    const collect = (of: Entry) => {
      for (const id of of.needs) {
        const need = byId(map, id)
        if (need && need.id !== e.id && !needed.has(need.id) && needed.size < 12) { needed.set(need.id, need); collect(need) }
      }
    }
    collect(e)
    const [isFresh, ...beside] = await Promise.all([this.refresh(clone.dir, e.branch), ...[...needed.values()].map(async need => {
      try {
        const at = await this.clone(start, need)
        if ('problem' in at) return `CAREFUL: it also needs ${need.id} beside it. ${at.problem}`
        const isNew = await this.refresh(at.dir, need.branch)
        await this.stand(at.dir, need, join(home, need.id), '')
        return `Beside it, for builds: ${join(home, need.id)}${isNew ? '' : ' (could not be refreshed, so it may be old)'}. Call lumid_work_on for it before you change it.`
      } catch (error) { return `CAREFUL: it also needs ${need.id} beside it. ${error instanceof Error ? error.message : ''}` }
    })])
    const { dir, isNew } = await this.stand(clone.dir, e, join(home, e.id), name)
    const now = await readRepo(this.host, dir)
    const behind = Number((await this.git(dir, ['rev-list', '--count', `HEAD..refs/remotes/origin/${e.branch}`])).out) || 0
    const has = async (file: string) => this.host.fs.exists(join(dir, file))
    return {
      dir,
      lines: [
        `${isNew ? 'Made' : 'It was there already'}: ${dir}, on the branch ${now?.branch || name}, at commit ${now?.head.slice(0, 8) ?? '?'}${isNew ? ` of ${e.branch}` : ''}.`,
        ...(isFresh ? [] : [`CAREFUL: the remote could not be read, so this may not be the newest ${e.branch}.`]),
        ...(!isNew && behind > 0 ? [`${e.branch} has ${behind} newer ${behind === 1 ? 'commit' : 'commits'}. Merge them when it suits the work.`] : []),
        'Edit, commit and push only there.',
        ...(await has('CLAUDE.md') ? [`Read ${join(dir, 'CLAUDE.md')} first.`] : []),
        ...(await has('.gitmodules') ? ['It has submodules, which are not filled: git submodule update --init.'] : []),
        ...(clone.changed > 0 ? [`The clone ${clone.dir} has ${clone.changed} changed ${clone.changed === 1 ? 'file' : 'files'}. They were left alone, and are not in this folder.`] : []),
        ...beside,
      ],
    }
  }

  /** Whether somebody pushed this branch, as far as this computer knows. */
  async isPushed(dir: string, branch: string): Promise<boolean> {
    return (await this.git(dir, ['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).isOk
  }

  /** Takes away the places of a session that hold no work. Answers the folders that stay because they do. */
  async clear(start: string, name: string, map: RepoMap): Promise<string[]> {
    const kept: string[] = []
    const home = join(join(start, '_work'), name)
    for (const e of map.repos) {
      const dir = join(home, e.id)
      if (!(await this.host.fs.exists(dir))) continue
      const clone = await this.clone(start, e)
      const status = await this.git(dir, ['status', '--porcelain'])
      const isEmpty = status.isOk && status.out === '' && (await this.git(dir, ['rev-list', '--count', 'HEAD', `^refs/remotes/origin/${e.branch}`])).out === '0'
      if ('problem' in clone || !isEmpty || !(await this.git(clone.dir, ['worktree', 'remove', dir], 120_000)).isOk) { kept.push(dir); continue }
      await this.git(clone.dir, ['branch', '--quiet', '-D', name])
    }
    for (const dir of [home, join(start, '_work')]) await this.host.process.run(['rmdir', dir], { cwd: '/', timeoutMs: 3_000 }).catch(() => null) // only when empty
    return kept
  }
}
