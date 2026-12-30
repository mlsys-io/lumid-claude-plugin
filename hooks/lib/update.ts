// Asks once whether the plugin may keep itself up to date. Claude Code leaves that off for every marketplace that is not Anthropic's,
// and only the person may turn it on: this writes the same setting as the switch in /plugin, after a yes.
import type { Host } from './host'

const KEY = 'auto-update'
const YES = 'Yes, keep it up to date'
const NO = 'No'
const REPO = 'mlsys-io/lumid-claude-plugin'
const WHERE = '/plugin, Marketplaces, lumid'

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : null)
const entry = (settings: unknown): Obj | null => obj(obj(obj(settings)?.extraKnownMarketplaces)?.lumid)

/** Is it our own marketplace, and has nobody said yes or no yet? A copy in a folder, or somebody's own marketplace of that name, is not ours to switch. */
export function isOpen(settings: unknown): boolean {
  const e = entry(settings)
  const s = obj(e?.source)
  if (e === null || s === null || e.autoUpdate !== undefined) return false
  return (s.source === 'github' && s.repo === REPO) || (s.source === 'git' && (s.url === `https://github.com/${REPO}` || s.url === `https://github.com/${REPO}.git`))
}

/** The settings file with the switch on and everything else as it was, or null when the file is not as expected. */
export function switchedOn(text: string): string | null {
  let all: Obj | null
  try { all = obj(JSON.parse(text)) } catch { return null }
  if (all === null || !isOpen(all)) return null
  const e = entry(all)
  if (e === null) return null
  e.autoUpdate = true
  const indent = /^\{\r?\n([ \t]+)"/.exec(text)?.[1] ?? 2
  return `${JSON.stringify(all, null, indent)}${text.endsWith('\n') ? '\n' : ''}`
}

export class Updates {
  constructor(private readonly host: Host) {}

  /** After signing in this terminal starts anew, and asks then. */
  async askSoon(): Promise<void> {
    if ((await this.host.store.get(KEY)) === undefined) await this.host.store.set(KEY, 'soon')
  }

  async isSoon(): Promise<boolean> { return (await this.host.store.get(KEY)) === 'soon' }

  /** Once per person. Never stands in the way of a command: whatever goes wrong here, the command goes on. */
  async offer(): Promise<void> {
    const { host } = this
    try {
      if ((await host.store.get(KEY)) === 'asked' || !(await host.updates.isAllowed())) return
      // The user's own file must hold it, and no other settings may have decided already.
      const mine = await host.updates.settings('user')
      if (!isOpen(mine) || !isOpen(await host.updates.settings())) return
      await host.store.set(KEY, 'asked') // first, so that no other terminal asks too
      const answer = await host.ask(
        `Keep the Lumid plugin up to date by itself? Claude Code then gets new versions from github.com/${REPO} in the background. This changes one setting, for this plugin only. Turn it off at any time in ${WHERE}.`,
        [YES, NO],
      ).catch(() => '')
      if (answer !== YES) { host.log(`The Lumid plugin does not update itself. You can turn that on in ${WHERE}.`); return }
      const isOn = await this.turnOn().catch(() => false)
      host.log(isOn ? 'The Lumid plugin now updates itself. A new version works from the next start of Claude Code, or after /reload-plugins.'
        : `The setting could not be changed. Turn on auto-update in ${WHERE}.`)
    } catch { /* it is asked another time */ }
  }

  private async turnOn(): Promise<boolean> {
    const { fs, updates } = this.host
    const file = await updates.file()
    if (file === '') return false
    const next = switchedOn(await fs.read(file))
    if (next === null) return false
    await fs.write(file, next)
    return (await fs.read(file)) === next
  }
}
