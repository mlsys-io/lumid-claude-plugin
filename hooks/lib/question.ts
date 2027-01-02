// A question to the person. Claude Code shows none that is longer than about 2,000 characters, so a long one says less, and the whole of it is
// printed in the terminal first.

const MOST = 1_800
const LINE = 1_800 // of one printed message the terminal draws 2,000 characters

/** A part of a question. One with `short` can be said that way when there is no room; the lowest `rank` goes first. `short` keeps every number and every CAREFUL. */
export type Part = string | { full: string; short: string; rank: number }
export type Question = string | readonly Part[]

/** The person never saw the question, so no answer may be taken from it. */
export class NotAsked extends Error {
  constructor(why: string) { super(`The question could not be shown in this terminal, so nothing was done. Claude Code says: ${why}`) }
}

const ABOVE = 'This is the short form. Everything is listed above.'

/** What to ask, and what to print before it. */
export function fit(question: Question, most = MOST): { text: string; above: string[] } {
  const parts = typeof question === 'string' ? [question] : question
  const isShort = new Set<Part>()
  const say = (more: string[] = []) => [...parts.map(p => (typeof p === 'string' ? p : isShort.has(p) ? p.short : p.full)).filter(Boolean), ...more].join('\n')
  if (say().length <= most) return { text: say(), above: [] }
  for (const p of parts.filter(p => typeof p !== 'string').sort((a, b) => a.rank - b.rank)) {
    isShort.add(p)
    if (say([ABOVE]).length <= most) return { text: say([ABOVE]), above: printed(parts.filter(x => isShort.has(x)).map(x => (x as { full: string }).full)) }
  }
  // Names and folders can be of any length. Each line keeps its beginning.
  const lines = say().split('\n')
  let room = 400
  const cut = () => [...lines.map(l => (l.length > room ? `${l.slice(0, room - 3)}...` : l)), ABOVE].join('\n')
  while (cut().length > most && room > 20) room = Math.floor(room * 0.8)
  return { text: cut().slice(0, most), above: printed(parts.map(p => (typeof p === 'string' ? p : p.full))) }
}

// One message a line: the terminal draws no line breaks within a message.
const printed = (texts: readonly string[]) => texts.join('\n').split('\n').flatMap(l => l.trim().match(new RegExp(`.{1,${LINE}}`, 'gsu')) ?? [])

/** Names for a short form, which all stay. */
export const shortNames = (names: readonly string[], room: number) => names.map(n => (n.length > room ? `${n.slice(0, room - 3)}...` : n)).join(', ')
