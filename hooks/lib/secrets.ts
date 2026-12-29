// The secret filter. Everything that leaves this machine passes `clean`. It fails closed: when it cannot run, or when
// something still looks like a secret after masking, it throws and the caller sends nothing.
export const MASK = '[removed]'

const PATTERNS: [string, RegExp][] = [
  ['private key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g],
  ['Lumid token', /\blm_[a-z]+_[A-Za-z0-9_.-]{6,}/g],
  ['GitHub token', /\b(?:gh[a-z]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})/g],
  ['API key', /\bsk-[A-Za-z0-9_-]{12,}/g],
  ['sandbox key', /\bbk_(?:live|test)_[A-Za-z0-9_-]{6,}/g],
  ['UpCloud token', /\bucat_[A-Za-z0-9_-]{6,}/g],
  ['AWS key id', /\b(?:AKIA|ASIA|AROA|AIDA)[A-Z0-9]{12,}/g],
  ['service token', /\b(?:xox[a-z]-|glpat-|hf_|npm_|AIza|dop_v1_|pypi-)[A-Za-z0-9_-]{10,}/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?/g],
  ['password in an address', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@"'<>]+@/gi],
  ['authorization header', /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi],
]

const SECRET_WORDS = new Set([
  'secret', 'secrets', 'token', 'password', 'passwd', 'pwd', 'pass', 'passphrase', 'pat', 'pw', 'apikey', 'credential',
  'credentials', 'auth', 'authorization', 'cookie', 'dsn', 'psk',
])

function isSecretName(name: string): boolean {
  const parts = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
  return parts.at(-1) === 'key' || parts.some(p => SECRET_WORDS.has(p) || /(?:password|passwd|secret|token|apikey)$/.test(p))
}

const isPlaceholder = (v: string) =>
  v === '' || v === MASK || /^(?:\$\{?\w+\}?|\$\(.*|<[^>]*>|\*{3,}|\[?(?:removed|redacted)\]?|true|false|null|none|yes|no)$/i.test(v)

const ASSIGN = /(--)?([A-Za-z][\w.-]*)(["']?\s*(=|:)\s*|\s+)("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|\[removed\]|[^\s,;)}\]]+)/g

type Hit = { start: number; end: number; kind: string }

function assignments(text: string): Hit[] {
  const hits: Hit[] = []
  ASSIGN.lastIndex = 0
  for (let m = ASSIGN.exec(text); m; m = ASSIGN.exec(text)) {
    const [whole, dashes, name = '', , sign, raw = ''] = m
    const start = m.index + whole.length - raw.length
    ASSIGN.lastIndex = m.index + (dashes ?? '').length + name.length
    if (!isSecretName(name)) continue
    const value = raw.replace(/^["']|["']$/g, '')
    if (isPlaceholder(value)) continue
    const isWordy = /^[A-Za-z]+[.!?]?$/.test(value)
    if (sign === '=' ? /^\d{1,5}$/.test(value) && !/pass|pwd|pw|pin/i.test(name) : false) continue
    // "token: expired", "the password was changed" are prose: a bare word after a colon or a space.
    if (sign === ':' && raw === value && isWordy && value.length < 16) continue
    if (sign === undefined && !(dashes !== undefined || (/[0-9]/.test(value) && /[A-Za-z]/.test(value) && value.length >= 6))) continue
    hits.push({ start, end: start + raw.length, kind: 'named secret' })
    ASSIGN.lastIndex = start + raw.length
  }
  // "password is hunter2", "the token was abc123"
  for (const m of text.matchAll(/\b(?:password|passphrase|passwd|token|secret|key|pin)\s+(?:is|was|to|=>)\s+["'`]?([^\s"'`]{4,})/gi)) {
    const value = m[1] ?? ''
    if (isPlaceholder(value) || /^[A-Za-z]+[.,!?]?$/.test(value)) continue
    const start = m.index + m[0].length - value.length
    hits.push({ start, end: start + value.length, kind: 'named secret' })
  }
  return hits
}

export function entropy(s: string): number {
  const seen = new Map<string, number>()
  for (const c of s) seen.set(c, (seen.get(c) ?? 0) + 1)
  let bits = 0
  for (const n of seen.values()) bits -= (n / s.length) * Math.log2(n / s.length)
  return bits
}

/** Random text changes between upper case, lower case and digits far more often than words, names and paths do. */
function isJumpy(s: string): boolean {
  const turns = (s.match(/(?<=[a-z])[A-Z0-9]|(?<=[A-Z])[a-z0-9]|(?<=[0-9])[A-Za-z]/g) ?? []).length
  return s.length >= 24 && turns >= s.length * (/[0-9]/.test(s) ? 0.28 : 0.35)
}

function isRandom(word: string): boolean {
  if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(word)) return false // session and run ids
  if (/^[0-9a-f]{40}$/.test(word)) return false // git commits
  if (/^\d{8}T\d{6}Z$/.test(word)) return false
  if (/^[0-9a-f]{32,}$/i.test(word)) return true
  if (isJumpy(word)) return true
  // Names are made of short words; random strings hold long mixed pieces.
  return word.split(/[-_=+.]+/).some(piece => {
    if (piece.length < 16) return false
    const digits = (piece.match(/[0-9]/g) ?? []).length
    const turns = (piece.match(/[a-z][A-Z]|[A-Z][a-z]|[0-9][A-Za-z]|[A-Za-z][0-9]/g) ?? []).length
    return entropy(piece) >= 3 && ((digits >= 2 && turns >= 4) || turns >= piece.length / 3)
  })
}

function randomStrings(text: string): Hit[] {
  const hits: Hit[] = []
  for (const m of text.matchAll(/[A-Za-z0-9+_=.-]{16,}/g)) {
    if (isRandom(m[0])) hits.push({ start: m.index, end: m.index + m[0].length, kind: 'random string' })
  }
  // Base64 with slashes, such as an AWS secret.
  for (const m of text.matchAll(/[A-Za-z0-9+/_-]{32,}={0,2}/g)) {
    if (m[0].includes('/') && isJumpy(m[0])) hits.push({ start: m.index, end: m.index + m[0].length, kind: 'random string' })
  }
  return hits
}

/** Everything in the text that looks like a secret. `entropy: false` skips the random-string rule (for our own header). */
export function find(text: string, options: { entropy?: boolean } = {}): Hit[] {
  const hits: Hit[] = []
  for (const [kind, re] of PATTERNS) {
    for (const m of text.matchAll(re)) hits.push({ start: m.index, end: m.index + m[0].length, kind })
  }
  hits.push(...assignments(text))
  if (options.entropy !== false) hits.push(...randomStrings(text))
  return hits.sort((a, b) => a.start - b.start || b.end - a.end)
}

export function mask(text: string): string {
  let out = ''
  let at = 0
  for (const hit of find(text)) {
    if (hit.end <= at) continue
    out += text.slice(at, Math.max(at, hit.start)) + (hit.start >= at ? MASK : '')
    at = hit.end
  }
  return out + text.slice(at)
}

export class SecretError extends Error {}

/** Throws, naming the kinds and never the text, when anything still looks like a secret. */
export function assertClean(text: string, options: { entropy?: boolean } = {}): void {
  const kinds = [...new Set(find(text, options).map(h => h.kind))]
  if (kinds.length > 0) throw new SecretError(`the secret filter stopped it (${kinds.join(', ')})`)
}

/** Claude Code's own masking first, then ours, then a check of the result. */
export async function clean(redact: (text: string) => Promise<string>, text: string): Promise<string> {
  if (text === '') return ''
  let out = ''
  for (let i = 0; i < text.length; i += 90_000) out += await redact(text.slice(i, i + 90_000))
  // Masking can join two pieces into something new, so go round until nothing is found.
  for (let i = 0; i < 4 && find(out).length > 0; i++) out = mask(out)
  assertClean(out)
  return out
}
