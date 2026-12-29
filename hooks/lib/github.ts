// Pull requests and their checks, read with the person's own `gh`. When gh is missing or signed out there is simply nothing.
import type { Host } from './host'

import type { Pr } from './api'
import type { Repo } from './git'

export type PrInfo = Pr & { head: string; branch: string }

export const githubRepo = (remote: string): string | null =>
  /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)\.git$/.exec(remote)?.[1] ?? null

/** One word for all checks of a commit, from `status conclusion` lines. */
export function summarize(lines: string[]): Pr['checks'] {
  const all = lines.map(l => l.trim().toLowerCase()).filter(Boolean)
  if (all.length === 0) return 'none'
  if (all.some(l => /\b(failure|timed_out|cancelled|action_required|startup_failure|error)\b/.test(l))) return 'failing'
  if (all.some(l => /^(queued|in_progress|waiting|requested|pending)\b/.test(l))) return 'running'
  return 'passing'
}

const FIELDS = 'number,state,isDraft,headRefOid,headRefName'

export class GitHub {
  constructor(readonly host: Host) {}

  private async gh(args: string[]): Promise<string | null> {
    try {
      const r = await this.host.process.run(['gh', ...args], { cwd: '/', timeoutMs: 8_000, env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' } })
      return r.exitCode === 0 ? r.stdout : null
    } catch { return null }
  }

  private async checks(repo: string, sha: string): Promise<Pr['checks']> {
    const [runs, statuses] = await Promise.all([
      this.gh(['api', '--paginate', `repos/${repo}/commits/${sha}/check-runs?per_page=100`, '--jq', '.check_runs[] | "\\(.status) \\(.conclusion)"']),
      this.gh(['api', `repos/${repo}/commits/${sha}/status?per_page=100`, '--jq', '.statuses[].state']),
    ])
    return summarize([...(runs ?? '').split('\n'), ...(statuses ?? '').split('\n')])
  }

  private async info(repo: string, raw: unknown): Promise<PrInfo | null> {
    const p = raw as { number?: unknown; state?: unknown; isDraft?: unknown; headRefOid?: unknown; headRefName?: unknown }
    if (typeof p.number !== 'number' || typeof p.headRefOid !== 'string' || !/^[0-9a-f]{40}$/.test(p.headRefOid)) return null
    const state = String(p.state).toLowerCase()
    return {
      repo, number: p.number, state: state === 'open' && p.isDraft === true ? 'draft' : state, url: `https://github.com/${repo}/pull/${p.number}`,
      head: p.headRefOid, branch: String(p.headRefName ?? ''), checks: await this.checks(repo, p.headRefOid),
    }
  }

  /** Pull requests of these branches, and those seen being opened (`owner/name#12`). Null when gh could not answer. */
  async read(repos: readonly Repo[], seen: ReadonlySet<string>): Promise<PrInfo[] | null> {
    const found = new Map<string, PrInfo>()
    let isAnswered = false
    const add = async (repo: string, out: string | null) => {
      if (out === null) return
      isAnswered = true
      let v: unknown
      try { v = JSON.parse(out) } catch { return }
      for (const raw of Array.isArray(v) ? v : [v]) {
        const pr = await this.info(repo, raw)
        if (pr) found.set(`${repo}#${pr.number}`, pr)
      }
    }
    for (const r of repos) {
      const repo = githubRepo(r.remote)
      if (repo === null || r.branch === '' || r.branch === 'main' || r.branch === 'master') continue
      await add(repo, await this.gh(['pr', 'list', '--repo', repo, `--head=${r.branch}`, '--state', 'all', '--limit', '2', '--json', FIELDS]))
    }
    for (const one of [...seen].slice(-6)) {
      if (found.has(one)) continue
      const [repo = '', number = ''] = one.split('#')
      await add(repo, await this.gh(['pr', 'view', number, '--repo', repo, '--json', FIELDS]))
    }
    return isAnswered ? [...found.values()].slice(-10) : null
  }
}
