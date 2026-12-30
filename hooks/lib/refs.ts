// The reference grammar of docs/architecture/CLAUDE-CODE.md section 3, canonical forms only.
const SLUG = '[a-z0-9][a-z0-9_-]{0,62}'
const slugRe = new RegExp(`^${SLUG}$`)
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type Ref = { kind: 'app' | 'workflow' | 'run' | 'experiment' | 'chat'; app: string; id: string; text: string }

export const isSlug = (v: unknown): v is string => typeof v === 'string' && slugRe.test(v)
export const isUuid = (v: unknown): v is string => typeof v === 'string' && uuidRe.test(v)

const FORMS: [Ref['kind'], RegExp][] = [
  ['app', new RegExp(`^app:(${SLUG})()$`)],
  ['workflow', new RegExp(`^workflow:(${SLUG})/(${SLUG})$`)],
  ['run', new RegExp(`^run:(${SLUG})/(${SLUG})@(?:\\d{8}T\\d{6}Z|latest)$`)],
  ['experiment', new RegExp(`^experiment:(${SLUG})/(${SLUG})(?:#${SLUG})?$`)],
  ['chat', /^chat:()([A-Za-z0-9_-]{1,64})$/],
]

/** Null for anything that is not exactly one canonical reference. */
export function parseRef(v: unknown): Ref | null {
  if (typeof v !== 'string' || v.length > 200) return null
  for (const [kind, re] of FORMS) {
    const m = re.exec(v)
    if (m) return { kind, app: m[1] ?? '', id: m[2] ?? '', text: v }
  }
  return null
}

export function slugify(title: string): string {
  const s = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return s.slice(0, 48).replace(/-+$/, '')
}

/** Text from a server, made safe to print: one line, no control characters. */
export function plain(v: unknown, max = 200): string {
  if (typeof v !== 'string') return ''
  return v.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max)
}

/** The last name set with /rename in a piece (base64) of a conversation's file; '' when there is none. Names Claude Code made up are not in
 *  such records. */
export function lastTitle(base64: string, sessionId: string): string {
  const text = new TextDecoder().decode(Uint8Array.from(atob(base64), c => c.charCodeAt(0)))
  for (const line of text.split('\n').reverse()) {
    if (!line.startsWith('{"type":"custom-title"')) continue
    try {
      const row = JSON.parse(line) as { customTitle?: unknown; sessionId?: unknown }
      if (row.sessionId === sessionId) return plain(row.customTitle)
    } catch { /* cut off */ }
  }
  return ''
}

/** One word for a POSIX shell, for commands we PRINT. Nothing here is ever run. */
export function quote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`
}

/** The clone address is used with the person's token, so only our own git host is accepted. */
export function isCloneUrl(url: unknown, xpUrl: string, app: string): url is string {
  if (typeof url !== 'string' || !url.startsWith(`${xpUrl}/`)) return false
  const rest = url.slice(xpUrl.length + 1)
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[a-z0-9][a-z0-9_-]{0,62}\.git$/.test(rest) && rest.endsWith(`/${app}.git`)
}

/** Our token may go to https, or to this machine for tests. */
export function isSafeBase(url: string): boolean {
  return /^https:\/\/[a-z0-9.-]+(:\d+)?$/.test(url) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url)
}
