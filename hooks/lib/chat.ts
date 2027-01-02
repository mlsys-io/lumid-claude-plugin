// A chat of Lumid Studio that goes on in this terminal (contract section 12.12).
//
// What comes is Claude Code's own file of the conversation, the code when the chat has an app, and the notes of its memory that the person
// takes. It was all written where a command of the chat could change it, so only rows of a conversation are kept, and files that can start
// programs are shown before they are put anywhere. Nothing of the chat changes, and nothing here is overwritten that was changed since.
import type { Api } from './api'
import { ApiError } from './api'
import type { Code } from './clone'
import { Cloner, join, QUIET } from './clone'
import { homeRows, NOTE, projectKey } from './cloud'
import { ACTS } from './cloud_code'
import { GitError } from './git'
import type { Host } from './host'
import { isCloneUrl, isSlug, isUuid, plain } from './refs'
import type { Outcome, Running } from './swap'

const MOST = 10_000_000 // packed
const MOST_TALK = 200_000_000
const SLICE = 3_000_000
const LIFETIME = 10 * 60_000
const OPEN = 'Open it here'
const BARE = 'Open it, without those files'
const TAKE = 'Take them'
const GONE = 'The chat'

export type ChatDeps = {
  host: Host
  home: string
  xpUrl: string
  api: () => Api
  ask: (question: string, options: string[]) => Promise<string>
  notice: (text: string | null) => Promise<void>
  /** Is this conversation open in a terminal of this machine? Throws when it cannot tell. */
  isOpen: (conversation: Running['sessionId']) => Promise<boolean>
}

/** A chat that is on this computer. */
type Kept = { id: string; folder: string; file: string; /** Its size when it was written here. */ size: number; /** The size of the chat's own one at that time. */ there: number; told?: string }
type Look = { session: string; title: string; app: string; size: number; packed: number; sha: string; workspace: string; loose: string[]; looseMore: number }
type Files = { code: Code; acts: string[] }
export type Got = { note: string; news: string }

class Stopped extends Error {}

const key = (chat: string) => `chat:${chat}`
const ofKey = (conversation: string) => `chat-of:${conversation}`
const mb = (bytes: number) => (bytes < 100_000 ? 'under 0.1 MB' : `${(bytes / 1e6).toFixed(1)} MB`)
const isPath = (v: unknown): v is string => typeof v === 'string' && v.startsWith('/') && plain(v, 1_000) === v
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
/** Several lines of somebody's text, safe to print. */
const shown = (text: string, lines: number) => {
  const all = text.trimEnd().split('\n')
  return [...all.slice(0, lines).map(l => `    ${plain(l, 200)}`), ...(all.length > lines ? [`    (${all.length - lines} more lines)`] : [])].join('\n')
}

export function readLook(v: unknown): Look | null {
  const a = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>
  if (!isUuid(a.session_id) || typeof a.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(a.sha256) || !isPath(a.workspace)) return null
  if (typeof a.packed !== 'number' || !(a.packed > 0 && a.packed <= MOST) || typeof a.size !== 'number') return null
  return {
    session: a.session_id, title: plain(a.title, 120), app: isSlug(a.app) ? a.app : '', size: a.size, packed: a.packed, sha: a.sha256, workspace: a.workspace,
    loose: Array.isArray(a.loose) ? a.loose.map(n => plain(n, 80)).filter(Boolean).slice(0, 5) : [], looseMore: Number(a.loose_more) || 0,
  }
}

/** Turns the rows of the chat's conversation into rows of one that was held here. Takes the file in pieces of whole lines. */
export class Rows {
  /** Rows that were left out, and the row before each. */
  private readonly gone = new Map<string, unknown>()
  model = ''

  constructor(private readonly from: string, private readonly to: string, private readonly folders: readonly [string, string][], private readonly folder: string) {}

  private before(id: unknown): unknown {
    let at = id
    while (typeof at === 'string' && this.gone.has(at)) at = this.gone.get(at)
    return at
  }

  private place(cwd: string): string {
    for (const [there, here] of this.folders) if (cwd === there || cwd.startsWith(`${there}/`)) return here + cwd.slice(there.length)
    return this.folder
  }

  take(text: string): string {
    let out = ''
    for (const line of homeRows(text, this.from, this.to, 'default').split('\n')) {
      if (line === '') continue
      const row = JSON.parse(line) as Record<string, unknown>
      for (const link of ['parentUuid', 'logicalParentUuid', 'leafUuid']) if (link in row) row[link] = this.before(row[link])
      if (typeof row.cwd === 'string') row.cwd = this.place(row.cwd)
      const message = row.message as { model?: unknown; content?: unknown } | undefined
      if (row.type === 'assistant' && typeof message?.model === 'string' && !message.model.startsWith('<')) {
        this.model = message.model
        if (!message.model.startsWith('claude-')) {
          // Claude Code goes on with the model of the last answer, and the account of this terminal may not have that one.
          message.model = '<synthetic>'
          // Another model's thinking carries no signature that Claude accepts, and the whole conversation would be refused for it.
          if (Array.isArray(message.content)) {
            message.content = message.content.filter((b: { type?: unknown }) => b.type !== 'thinking' && b.type !== 'redacted_thinking')
            if ((message.content as unknown[]).length === 0) { this.gone.set(String(row.uuid), row.parentUuid ?? null); continue }
          }
        }
      }
      out += `${JSON.stringify(row)}\n`
    }
    return out
  }
}

export class Chats {
  private isStopped = false
  private isBusy = false

  constructor(private readonly d: ChatDeps) {}

  cancel(): void { this.isStopped = true }

  /** The chat that this conversation came from; '' for any other. */
  async of(conversation: string): Promise<string> {
    return ((await this.d.host.store.get(ofKey(conversation))) as string | undefined) ?? ''
  }

  private async kept(chat: string): Promise<Kept | null> {
    const k = ((await this.d.host.store.get(key(chat))) as Kept | undefined) ?? null
    return k !== null && await this.d.host.fs.exists(k.file) ? k : null
  }

  /** The place of a chat that is here, in the form in which Lumid answers for a session. */
  async resolve(chat: string, machine: string): Promise<unknown> {
    const k = await this.kept(chat)
    return { ref: key(chat), app: '', session_id: k?.id ?? null, machine, project_dir: k?.folder ?? '' }
  }

  /** So that Studio can say which session the chat is. */
  async tell(chat: string, conversation: string, ref: string, machine: string): Promise<void> {
    const k = await this.kept(chat)
    if (k === null || k.id !== conversation || k.told === ref) return
    await this.d.api().call('PUT', `/me/chats/${chat}/session`, { ref, machine }, 5_000)
    await this.d.host.store.set(key(chat), { ...k, told: ref } satisfies Kept)
  }

  /** Brings it here, after asking, unless it is here as it is. What it answers is for after it was opened. */
  async get(chat: string): Promise<Outcome | Got> {
    const { d } = this
    const refused = (reason: string): Outcome => ({ status: 'refused', reason })
    if (this.isBusy) return refused('Another chat is being brought here. Try again when it is there.')
    this.isBusy = true
    this.isStopped = false
    try {
      await this.untilIdle()
      await d.notice('Looking at the chat')
      const old = await this.kept(chat)
      let look: Look | null
      try { look = readLook(await d.api().call('GET', `/me/chats/${chat}/session`, undefined, 90_000)) } catch (error) {
        if (!(error instanceof ApiError)) throw error
        if (old !== null) return { note: '', news: `${GONE} is open here, as it was on this computer. Lumid could not say whether it went on in Studio since.` }
        return refused(error.said !== '' ? `${error.said[0]?.toUpperCase()}${error.said.slice(1).replace(/\.?$/, '.')}` : error.status === 404 ? 'Lumid does not know this chat.' : 'Lumid did not answer. Nothing was changed.')
      }
      if (look === null) return refused('Lumid did not answer in the expected form, so nothing was opened.')
      if (old !== null && look.size === old.there) return { note: '', news: `${GONE} goes on here, where you left it.` }
      return await this.inFolder(dir => this.bring(chat, look, old, dir))
    } catch (error) {
      if (error instanceof Stopped) return { status: 'cancelled', reason: 'Cancelled in the terminal.' }
      if (error instanceof GitError || error instanceof ApiError) return refused(`That did not work: ${plain(error.message, 160)}.`)
      throw error
    } finally {
      this.isBusy = false
      await d.notice(null).catch(() => {})
    }
  }

  private async untilIdle(): Promise<void> {
    const { clock, session } = this.d.host
    const until = (await clock.now()) + LIFETIME
    while (await session.state() !== 'idle') {
      await this.d.notice('Opening the chat when this turn ends')
      if ((await clock.now()) > until) throw new GitError('this terminal stayed busy for 10 minutes')
      await this.pause(500)
    }
  }

  private async pause(ms: number): Promise<void> {
    await this.d.host.clock.sleep(ms)
    this.check()
  }
  private check(): void { if (this.isStopped) throw new Stopped() }

  /** A fixed script with its values as arguments; no value is ever part of a script. */
  private async sh(script: string, ...values: string[]): Promise<string> {
    const r = await this.d.host.process.run(['sh', '-c', script, 'sh', ...values], { cwd: '/', timeoutMs: 120_000, env: { LC_ALL: 'C' } }).catch(() => null)
    if (r === null || r.exitCode !== 0) throw new GitError('a step on this machine failed')
    return r.stdout
  }

  private async git(dir: string, args: string[]): Promise<string | null> {
    const r = await this.d.host.process.run(['git', '-C', dir, ...args], { cwd: '/', timeoutMs: 120_000, env: QUIET }).catch(() => null)
    return r === null || r.exitCode !== 0 ? null : r.stdout
  }

  private async inFolder<T>(work: (dir: string) => Promise<T>): Promise<T> {
    const dir = `${this.d.home}/.lumid/tmp/${crypto.randomUUID()}`
    try {
      await this.sh('umask 077; mkdir -p "$1"', dir)
      return await work(dir)
    } finally { await this.sh('rm -rf "$1"', dir).catch(() => {}) }
  }

  private async bring(chat: string, look: Look, old: Kept | null, tmp: string): Promise<Outcome | Got> {
    const { d } = this
    const { host } = d
    await d.notice('Getting the chat')
    await this.fetch(chat, look, tmp)
    const root = await host.session.root()
    const files = look.app === '' ? null : await this.code(chat, look.app, root, old, tmp)
    // One that went on here too, or is open somewhere, keeps its file; the chat then comes as another conversation.
    const isOwn = old !== null && (await d.isOpen(old.id) || await this.wentOn(old))
    const last = await this.lastModel(`${tmp}/talk`)

    const where = files === null ? `Claude goes on in this folder, ${root}.`
      : files.code.isThere ? `Its code, the app ${look.app}, is on this computer already. This terminal moves to ${files.code.dir} and gets what is new.`
      : `Its code, the app ${look.app}, ${files.code.base === '' ? `is cloned to ${files.code.dir}` : `comes to ${files.code.dir}, a worktree of ${files.code.base}`}, on the branch ${files.code.row.branch}. This terminal moves there.`
    const acts = files?.acts ?? []
    for (const f of acts) host.log(`From the chat's code: ${plain(f, 100)}\n${shown(await this.git(`${tmp}/look`, ['cat-file', 'blob', `FETCH_HEAD:${f}`]) ?? '', 40)}`)
    const answer = await d.ask([
      `Open the chat ${look.title === '' ? '' : `"${look.title}" `}in this terminal?`,
      `The whole conversation (${mb(look.size)}) comes to this computer. The chat in Studio stays as it is: what you say here does not reach it, and what you write there does not reach this terminal.`,
      where,
      ...(acts.length > 0 ? [`CAREFUL: ${acts.length === 1 ? 'this file in it' : `these ${acts.length} files in it`} can start programs here, and ${acts.length === 1 ? 'is' : 'are'} shown above: ${acts.slice(0, 6).map(f => plain(f, 80)).join(', ')}${acts.length > 6 ? ', ...' : ''}`] : []),
      ...(look.loose.length > 0 ? [`What Claude made there outside an app stays in the chat: ${look.loose.join(', ')}${look.looseMore > 0 ? ` and ${look.looseMore} more` : ''}.`] : []),
      'Settings, hooks and MCP servers of the chat stay there.',
      ...(last !== '' && !last.startsWith('claude-') ? [`There ${last.split('/').at(-1)} answered, which is not Claude. Here the model of this terminal goes on.`] : []),
      ...(isOwn ? ['You went on with this chat here before. That conversation stays saved, and the one from Studio comes beside it.'] : []),
    ].join('\n'), [...(acts.length > 0 && !files?.code.isThere ? [BARE] : []), OPEN, 'Cancel'])
    if (answer !== OPEN && answer !== BARE) return { status: 'cancelled', reason: 'Nothing was opened.' }
    this.check()

    let folder = root
    let top = await this.top(root)
    const news: string[] = []
    if (files !== null) {
      await d.notice('Getting the code of the chat')
      const got = await new Cloner(host).get(files.code)
      folder = files.code.dir
      top = files.code.base || folder
      if (got.words !== '') news.push(got.words)
      if (answer === BARE) { await this.leaveOut(folder, acts); news.push(`${count(acts.length, 'file')} that can start programs stayed out of the folder. They are still in the branch.`) }
    }
    const id = isOwn || (old === null && await this.isSaved(look.session, folder)) ? crypto.randomUUID() : look.session
    const project = await this.project(folder)
    const file = `${project}/${id}.jsonl`
    await this.land(look, new Rows(look.session, id, [...(look.app === '' ? [] : [[`${look.workspace}/${look.app}`, folder] as [string, string]]), [look.workspace, folder]], folder), tmp, file)
    if (old !== null && !isOwn && old.file !== file) await host.fs.remove(old.file) // it lay in another folder, and would be listed twice
    await host.store.set(key(chat), { id, folder, file, size: (await host.fs.stat(file)).size, there: look.size } satisfies Kept)
    await host.store.set(ofKey(id), chat)
    const learned = await this.memory(`${await this.project(top)}/memory`, tmp, top)
    if (learned !== '') news.push(learned)
    return {
      news: [`The chat goes on here${folder === root ? '' : `, in ${folder}`}.`, ...news].join(' '),
      note: [
        'Until now this conversation was held in the chat of Lumid Studio. From here on it goes on in a terminal on the person\'s own computer.',
        `The folder ${look.workspace} of the chat is ${folder} here.`,
        ...(look.loose.length > 0 ? ['Files that were made there outside the app are not here.'] : []),
        'Your tools here can be others than there, and the person\'s own permission settings count.',
      ].join(' '),
    }
  }

  private async fetch(chat: string, look: Look, tmp: string): Promise<void> {
    const { host } = this.d
    const parts: string[] = []
    for (let at = 0; ;) {
      const p = (await this.d.api().call('GET', `/me/chats/${chat}/session/part?sha256=${look.sha}&at=${at}`, undefined, 90_000)) as { data?: unknown; next?: unknown }
      if (typeof p.data !== 'string' || typeof p.next !== 'number' || (p.next !== 0 && !(p.next > at && p.next < look.packed))) throw new GitError('the chat did not arrive whole')
      parts.push(`${tmp}/part.${parts.length}`)
      await host.fs.writeBytes(parts.at(-1) ?? '', p.data)
      this.check()
      at = p.next
      if (at === 0) break
    }
    await this.sh('out=$1; shift; cat "$@" > "$out"', `${tmp}/pack`, ...parts)
    const sha = await this.sh('if command -v sha256sum >/dev/null; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi', `${tmp}/pack`)
    if (sha.slice(0, 64) !== look.sha) throw new GitError('the chat did not arrive whole')
    // By name and to standard output, so that nothing in the pack can choose where it lands.
    for (const [name, to] of [['conversation.jsonl', 'talk'], ['memory.json', 'memory']] as const) await this.sh('tar -xzOf "$1" "$2" | head -c "$4" > "$3"', `${tmp}/pack`, name, `${tmp}/${to}`, String(MOST_TALK + 1))
    if ((await host.fs.stat(`${tmp}/talk`)).size !== look.size) throw new GitError('the chat did not arrive whole')
  }

  /** Has the chat save its code, and finds the place for it here. Null when it has none. */
  private async code(chat: string, app: string, root: string, old: Kept | null, tmp: string): Promise<Files | null> {
    const { d } = this
    let saved
    try { saved = (await d.api().call('POST', `/me/agent/chat/${chat}/continue-in-terminal`, { app }, 110_000)) as Record<string, unknown> } catch (error) {
      if (error instanceof ApiError && /no working copy/.test(error.said)) return null
      throw new GitError(`the chat could not save its code${error instanceof ApiError && error.said !== '' ? `: ${error.said}` : ''}`)
    }
    const a = (await d.api().call('GET', `/me/refs/resolve?ref=${encodeURIComponent(key(chat))}`, undefined, 10_000)) as Record<string, unknown>
    const branch = `cc/${chat}`
    if (!isCloneUrl(a.clone_url, d.xpUrl, app) || saved.branch !== branch || typeof saved.sha !== 'string' || !/^[0-9a-f]{40}$/.test(saved.sha)) throw new GitError('Lumid did not say where the code of the chat is')
    this.check()
    const row = { remote: a.clone_url, branch, head: saved.sha, prs: [], preview_url: null }
    const cloner = new Cloner(d.host)
    const name = `chat-${chat.slice(-6)}`
    const near = old === null ? [] : [old.folder]
    const code = await cloner.look(row, name, root, '', near).catch(async error => {
      if (!(error instanceof GitError) || !error.message.includes('exists already')) throw error
      return cloner.look(row, name, root, join(root.slice(0, root.lastIndexOf('/')) || '/', `${app}-${name}`), near)
    }).catch(error => { throw error instanceof GitError && /cannot read/.test(error.message) ? new GitError(`git on this computer cannot read ${new URL(d.xpUrl).host}. /lumid:login sets that up`) : error })
    const look = `${tmp}/look`
    await this.git('/', ['init', '--quiet', '--bare', '--template=', look])
    if (await this.git(look, ['fetch', '--quiet', '--no-tags', '--depth', '1', code.url, `refs/heads/${branch}`]) === null) throw new GitError('the code of the chat could not be read')
    const all = await this.git(look, ['ls-tree', '-r', '--name-only', '-z', 'FETCH_HEAD'])
    if (all === null) throw new GitError('the code of the chat could not be read')
    return { code, acts: all.split('\0').filter(f => ACTS.test(f)) }
  }

  /** Takes files out of the folder and tells git to leave them out. */
  private async leaveOut(dir: string, files: readonly string[]): Promise<void> {
    if (await this.git(dir, ['update-index', '--skip-worktree', '--', ...files]) === null) throw new GitError('the files that can start programs could not be left out')
    for (const f of files) await this.d.host.fs.remove(join(dir, f))
  }

  /** The folder of a repository that Claude Code files its memory under: the first one, not a worktree of it. */
  private async top(root: string): Promise<string> {
    const git = (await this.git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']))?.trim() ?? ''
    return git.endsWith('/.git') ? git.slice(0, -5) : root
  }

  private async project(folder: string): Promise<string> {
    return `${(await this.d.host.session.transcriptPath()).replace(/\/[^/]+\/[^/]+$/, '')}/${projectKey(folder)}`
  }

  private async isSaved(id: string, folder: string): Promise<boolean> {
    return this.d.host.fs.exists(`${await this.project(folder)}/${id}.jsonl`)
  }

  private async wentOn(k: Kept): Promise<boolean> {
    const { size } = await this.d.host.fs.stat(k.file)
    if (size <= k.size) return size !== k.size
    return /"type":"(?:user|assistant)"/.test(await this.sh('tail -c "+$2" "$1" | head -c 4000000', k.file, String(k.size + 1)))
  }

  private async lastModel(file: string): Promise<string> {
    const out = await this.sh('tail -c 3000000 "$1" | grep -a -o -E \'"model": ?"[A-Za-z0-9][A-Za-z0-9._/-]{2,80}"\' | tail -n 1', file)
    return /"([^"]+)"\s*$/.exec(out)?.[1] ?? ''
  }

  private async land(look: Look, rows: Rows, tmp: string, file: string): Promise<void> {
    const { fs } = this.d.host
    const parts: string[] = []
    let rest = new Uint8Array(0)
    for (let at = 0; at < look.size; at += SLICE) {
      const piece = Uint8Array.from(atob(await fs.readBytes(`${tmp}/talk`, at, SLICE)), c => c.charCodeAt(0))
      const all = new Uint8Array(rest.length + piece.length)
      all.set(rest), all.set(piece, rest.length)
      const end = at + SLICE >= look.size ? all.length : all.lastIndexOf(10) + 1
      rest = all.slice(end)
      parts.push(`${tmp}/rows.${parts.length}`)
      await fs.write(parts.at(-1) ?? '', rows.take(new TextDecoder().decode(all.slice(0, end))))
    }
    await this.sh('umask 077; out=$1; shift; mkdir -p "${out%/*}" && cat "$@" > "$out.new" && test -s "$out.new" && mv "$out.new" "$out"', file, ...parts)
  }

  /** Shows what the chat learned and this computer does not know, and takes it when the person says so. */
  private async memory(dir: string, tmp: string, top: string): Promise<string> {
    const { host, ask } = this.d
    const { fs } = host
    const there = JSON.parse(await fs.read(`${tmp}/memory`)) as Record<string, unknown>
    const INDEX = 'MEMORY.md'
    const news: { to: string; text: string; shown: string }[] = []
    for (const [name, text] of Object.entries(there).slice(0, 300)) {
      if (!NOTE.test(name) || typeof text !== 'string' || text.trim() === '') continue
      const here = await fs.exists(`${dir}/${name}`) ? await fs.read(`${dir}/${name}`) : null
      if (here === text) continue
      if (here === null) { news.push({ to: name, text, shown: text }); continue }
      if (name !== INDEX) { news.push({ to: name.replace(/\.md$/, '-from-chat.md'), text, shown: text }); continue }
      // The list of the notes: what is new in it goes below what is here.
      const more = text.split('\n').filter(l => l.trim() !== '' && !here.split('\n').includes(l)).join('\n')
      if (more !== '') news.push({ to: name, text: `${here.trimEnd()}\n${more}\n`, shown: more })
    }
    if (news.length === 0) return ''
    for (const n of news.slice(0, 30)) host.log(`From the chat's memory: ${n.to}\n${shown(n.shown, 30)}`)
    const answer = await ask(`In your chats Claude wrote ${count(news.length, 'memory note')} that this computer does not have, shown above${news.length > 30 ? ' (the first 30)' : ''}. Take ${news.length === 1 ? 'it' : 'them'} into Claude's memory of ${top}? Claude then reads ${news.length === 1 ? 'it' : 'them'} in every conversation there. Chats share one memory, so some can be about other work.`, [TAKE, 'Leave them'])
    if (answer !== TAKE) return ''
    for (const n of news) await fs.write(`${dir}/${n.to}`, n.text)
    return `${count(news.length, 'memory note')} came along.`
  }
}
