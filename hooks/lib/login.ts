// /lumid:login (contract 12.6): the person approves this terminal on lum.id, and the terminal collects a token. Nobody copies one,
// and it is never on a command line, in a message or in a log: programs get it on their standard input.
import type { Host } from './host'
import { isSafeBase, plain } from './refs'
import { Updates } from './update'

export type Ask = { deviceCode: string; code: string; url: string; everySec: number; endsInSec: number }
export type Answer = { state: 'pending' | 'denied' | 'gone' | 'refused' | 'unknown' } | { state: 'approved'; token: string }
type Told = Record<string, unknown>

const CODE = /^[A-Z]{4}-[A-Z]{4}$/
const TOKEN = /^lm_pat_live_[A-Za-z0-9]{16,128}$/

/** The server's answer to `start`, or null when any part is not as agreed: the address must be Lumid's own. */
export function parseAsk(v: unknown, base: string): Ask | null {
  const d = (v as { data?: Told } | null)?.data
  if (typeof d?.device_code !== 'string' || !/^[0-9a-f]{64}$/.test(d.device_code)) return null
  if (typeof d.user_code !== 'string' || !CODE.test(d.user_code)) return null
  const url = `${base}/studio/account/connect/claude-code?code=${d.user_code}`
  if (d.verify_url !== url) return null
  const num = (x: unknown, least: number, most: number, or: number) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(most, Math.max(least, x)) : or)
  return { deviceCode: d.device_code, code: d.user_code, url, everySec: num(d.interval, 2, 30, 3), endsInSec: num(d.expires_in, 30, 900, 600) }
}

export function parseAnswer(status: number, v: unknown): Answer {
  if (status === 404) return { state: 'gone' }
  if (status === 403) return { state: 'refused' }
  const d = (v as { data?: Told } | null)?.data
  if (status !== 200 || d === undefined) return { state: 'unknown' }
  if (d.state === 'approved' && typeof d.token === 'string' && TOKEN.test(d.token)) return { state: 'approved', token: d.token }
  return d.state === 'pending' || d.state === 'denied' ? { state: d.state } : { state: 'unknown' }
}

export class Login {
  /** Only the newest one goes on. */
  private turn = 0

  constructor(private readonly host: Host, private readonly base: string, private readonly xpUrl: string) {}

  private async post(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
    const res = await this.host.http.fetch(`${this.base}/api/v1/identity/claude-code/login${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-lumid-client': 'claude-code-plugin' }, body: JSON.stringify(body), timeoutMs: 8_000, redirect: 'manual',
    })
    try { return { status: res.status, body: JSON.parse(res.text) as unknown } } catch { return { status: res.status, body: null } }
  }

  /** Answers the command at once; the rest goes on while the person is in the browser. */
  async begin(machine: string, isSignedIn: boolean): Promise<string> {
    const { host } = this
    if (!isSafeBase(this.base) || !isSafeBase(this.xpUrl)) return 'The Lumid address in the plugin settings must start with https://.'
    const ALL = 'Sign in, and set up git and the Lumid tools too'
    const ONE = 'Sign in this plugin only'
    const picked = await host.ask(
      `${isSignedIn ? 'This computer has a Lumid token already; signing in again replaces it here. ' : ''}Sign this computer in to Lumid? You approve it on ${new URL(this.base).host}. `
      + `With git and the Lumid tools, git keeps your login for ${new URL(this.xpUrl).host} and Claude Code gets the "lumid" MCP server.`,
      [ALL, ONE, 'Not now'],
    )
    if (picked !== ALL && picked !== ONE) return 'Nothing was changed.'
    const turn = ++this.turn
    const res = await this.post('/start', { machine }).catch(() => null)
    const ask = res?.status === 200 ? parseAsk(res.body, this.base) : null
    if (ask === null) return res?.status === 429 ? 'Too many tries from here. Wait a minute, then type /lumid:login again.' : 'Lumid did not answer. Try again in a moment.'
    void this.collect(ask, turn, picked === ALL).catch(() => host.log('Signing in did not work. Type /lumid:login to try again.'))
    return `Open this page and press Approve:\n\n  ${ask.url}\n\nIt must show the code ${ask.code}. This terminal then goes on by itself.`
  }

  private async collect(ask: Ask, turn: number, isAll: boolean): Promise<void> {
    const { host } = this
    const end = (await host.clock.now()) + ask.endsInSec * 1000
    while ((await host.clock.now()) < end) {
      await host.clock.sleep(ask.everySec * 1000)
      if (turn !== this.turn) return
      const res = await this.post('/poll', { device_code: ask.deviceCode }).catch(() => null)
      const answer = res === null ? { state: 'unknown' as const } : parseAnswer(res.status, res.body)
      if (answer.state === 'pending' || answer.state === 'unknown') continue // Lumid may be away for a moment
      if (answer.state === 'approved') return this.keep(answer.token, isAll)
      host.log(answer.state === 'denied' ? 'You refused this sign-in. Nothing was changed.'
        : answer.state === 'refused' ? 'Your account may not sign in Claude Code. Ask a Lumid admin.'
        : 'The code has ended. Type /lumid:login for a new one.')
      return
    }
    host.log('Nobody approved the code in time. Type /lumid:login for a new one.')
  }

  private async run(argv: string[], stdin?: string): Promise<{ isOk: boolean; out: string }> {
    const r = await this.host.process.run(argv, { cwd: '/', timeoutMs: 20_000, ...(stdin === undefined ? {} : { stdin }) }).catch(() => null)
    return { isOk: r?.exitCode === 0, out: r?.stdout ?? '' }
  }

  private async keep(token: string, isAll: boolean): Promise<void> {
    const { host } = this
    const claude = (await host.claude()) ?? 'claude'
    if (!(await this.run([claude, 'plugin', 'configure', 'lumid@lumid', '--values-stdin'], JSON.stringify({ token }))).isOk) {
      host.log('Approved, but Claude Code could not save the token. Type /lumid:login to try again.')
      return
    }
    const parts = ['Signed in to Lumid.']
    if (isAll) {
      parts.push((await this.git(token)) ? '' : `git could not keep your login for ${new URL(this.xpUrl).host}.`)
      parts.push(await this.tools(claude, token))
    }
    host.log(plain(parts.filter(p => p !== '').join(' '), 400))
    await new Updates(host).askSoon().catch(() => {})
    await host.slash('reload-plugins', '') // this terminal takes the new token
  }

  /** git's own helper keeps the login; a plain file, and only for this host, when the person has no helper. */
  private async git(token: string): Promise<boolean> {
    const { protocol, host } = new URL(this.xpUrl)
    const has = async (key: string) => { const r = await this.run(['git', 'config', '--global', '--get-all', key]); return r.isOk && r.out.trim() !== '' }
    const own = `credential.${protocol}//${host}.helper`
    if (!(await has('credential.helper')) && !(await has(own)) && !(await this.run(['git', 'config', '--global', own, 'store'])).isOk) return false
    return (await this.run(['git', 'credential', 'approve'], `protocol=${protocol.slice(0, -1)}\nhost=${host}\nusername=lumid\npassword=${token}\n\n`)).isOk
  }

  private async tools(claude: string, token: string): Promise<string> {
    const url = `${this.base}/mcp/`
    const now = await this.run([claude, 'mcp', 'get', 'lumid'])
    if (now.isOk) {
      // Somebody's own server of that name stays.
      if (!now.out.includes(url) || !/user config/i.test(now.out)) return 'You have another MCP server with the name "lumid", so that one was left as it is.'
      await this.run([claude, 'mcp', 'remove', '--scope', 'user', 'lumid'])
    }
    const made = await this.run([claude, 'mcp', 'add-json', '--scope', 'user', 'lumid', '-'], JSON.stringify({ type: 'http', url, headers: { Authorization: `Bearer ${token}` } }))
    return made.isOk ? 'Claude Code now has the Lumid tools.' : 'The Lumid tools could not be added.'
  }
}
