// Lumid's HTTP routes (contract 12.3 and section 7). Every call has a short timeout. The token goes in a header only and
// is in no message, log line or error made here.
import type { Host } from './host'
import { plain } from './refs'

export type Pr = { repo: string; number: number; state: string; checks: 'passing' | 'failing' | 'running' | 'none'; url: string }
export type Work = { prs: Pr[]; preview_url: string | null; as_of: string; repos?: string[] }
export type Heartbeat = {
  terminal_id: string; name: string; machine: string; project_dir: string; claude_session_id: string
  ref: string; state: 'idle' | 'busy' | 'waiting'; plugin_version: string; work: Work | null
}
export type Terminal = { terminal_id: string; name: string; machine: string; project_dir: string; claude_session_id: string; ref: string; state: string }

export class ApiError extends Error {
  /** `said` is Lumid's own reason, made safe to print; '' when it gave none. */
  constructor(readonly status: number, readonly said = '') { super(status === 0 ? 'Lumid did not answer' : `Lumid answered ${status}`) }
}

export class Api {
  constructor(readonly host: Host, readonly base: string, private readonly token: string) {}

  async call(method: string, path: string, body?: unknown, timeoutMs = 3_000): Promise<unknown> {
    let res
    try {
      res = await this.host.http.fetch(`${this.base}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', 'x-lumid-client': 'claude-code-plugin' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        timeoutMs,
        redirect: 'manual', // never carry the token to another host
      })
    } catch { throw new ApiError(0) }
    if (!res.ok) throw new ApiError(res.status, reason(res.text))
    if (res.text === '') return {}
    try { return JSON.parse(res.text) as unknown } catch { throw new ApiError(0) }
  }
}

function reason(text: string): string {
  try {
    const a = JSON.parse(text) as { message?: unknown; error?: unknown } | null
    return plain(a?.message, 200) || plain(a?.error, 200)
  } catch { return '' }
}

/** How many failures one answer counts as: some will not change in a few seconds, so they start further back. */
export function weight(status: number): number {
  if (status === 401 || status === 403 || status === 409) return 7 // the token, or 50 terminals already: 5 minutes
  if (status === 429 || status === 503) return 4 // 40 seconds
  return 1
}

/** Seconds to the next poll. The server's number is held to 2-120; failures back off to five minutes. */
export function nextDelay(failures: number, asked: unknown): number {
  if (failures > 0) return Math.min(300, 5 * 2 ** (failures - 1))
  return typeof asked === 'number' && Number.isFinite(asked) ? Math.min(120, Math.max(2, asked)) : 20
}
