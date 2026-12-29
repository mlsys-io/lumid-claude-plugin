// What to run in a sandbox: `.lumid.json` at the top of the repository, which the person can read and edit. JSON, because it
// is then read exactly as shown, with no guessing.
import { plain } from './refs'

export const FILE = '.lumid.json'
export const REPO_DIR = '/home/user/repo'

export type Step = { name: string; run: string; isDocker: boolean; template: string; size: string; minutes: number }
export type Recipe = { check: Step[]; preview: (Step & { port: number }) | null; skip: string[] }

export class RecipeError extends Error {}

const SIZES = ['c1m1', 'c2m2', 'c2m4', 'c4m8', 'c8m16']
export const PROXY_PORT = 47_000

function step(name: string, raw: unknown, minutes: number, most: number, extra: readonly string[] = []): Step {
  const r = (typeof raw === 'string' ? { run: raw } : raw) as Record<string, unknown> | null
  const bad = (what: string): never => { throw new RecipeError(`${FILE}: "${name}" ${what}`) }
  if (typeof r !== 'object' || r === null || Array.isArray(r)) return bad('must be a command, or an object with "run"')
  const allowed = ['run', 'docker', 'template', 'size', 'minutes', ...extra]
  const odd = Object.keys(r).find(k => !allowed.includes(k))
  if (odd !== undefined) bad(`has "${plain(odd, 30)}", which is not one of ${allowed.join(', ')}`)
  // Shown on one line and run exactly as shown, so nothing in it may be invisible.
  if (typeof r.run !== 'string' || r.run.trim() === '' || r.run.length > 1_000 || plain(r.run, 2_000) !== r.run.trim()) return bad('needs "run": one line of at most 1000 characters. Put longer things in a script in the repository')
  if (r.docker !== undefined && typeof r.docker !== 'boolean') bad('has "docker", which must be true or false')
  const isDocker = r.docker === true
  if (r.template !== undefined && (typeof r.template !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(r.template))) bad('has a "template" that is not a template name')
  if (r.size !== undefined && !SIZES.includes(r.size as string)) bad(`has a "size" that is not one of ${SIZES.join(', ')}`)
  if (r.minutes !== undefined && !(Number.isInteger(r.minutes) && (r.minutes as number) >= 1 && (r.minutes as number) <= most)) bad(`has "minutes", which must be a whole number from 1 to ${most}`)
  return {
    name, run: r.run.trim(), isDocker, template: (r.template as string | undefined) ?? (isDocker ? 'docker' : 'common'),
    size: (r.size as string | undefined) ?? 'c2m4', minutes: (r.minutes as number | undefined) ?? minutes,
  }
}

/** A plain path inside the repository: shown as it is, and no pattern. */
const isPath = (p: unknown): p is string => typeof p === 'string' && p.length <= 200 && p !== '' && plain(p, 300) === p && !/[*?[\]\\]/.test(p) && p.split('/').every(s => s !== '' && s !== '.' && s !== '..')

export function parseRecipe(source: string): Recipe {
  let v: Record<string, unknown>
  try { v = JSON.parse(source) as Record<string, unknown> } catch { throw new RecipeError(`${FILE} is not valid JSON`) }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new RecipeError(`${FILE} must hold an object`)
  const odd = Object.keys(v).find(k => k !== 'check' && k !== 'preview' && k !== 'skip')
  if (odd !== undefined) throw new RecipeError(`${FILE} has "${plain(odd, 30)}", which is not "check", "preview" or "skip"`)
  const skip = v.skip ?? []
  if (!Array.isArray(skip) || skip.length > 20 || !skip.every(isPath)) throw new RecipeError(`${FILE}: "skip" must be a list of at most 20 files or folders, written from the top of the repository, such as "docs/images"`)
  const checks = v.check ?? {}
  if (typeof checks !== 'object' || checks === null || Array.isArray(checks)) throw new RecipeError(`${FILE}: "check" must be an object with a name and a command for each check`)
  const rows = Object.entries(checks)
  if (rows.length > 6) throw new RecipeError(`${FILE} has more than 6 checks. Each one is a sandbox you pay for`)
  for (const [name] of rows) if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(name)) throw new RecipeError(`${FILE} has a check whose name is not plain letters and digits`)
  const check = rows.map(([name, raw]) => step(name, raw, 15, 60))
  if (v.preview === undefined) return { check, preview: null, skip }
  const preview = step('preview', v.preview, 60, 240, ['port'])
  const { port } = v.preview as { port?: unknown }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65_535 || port === PROXY_PORT || port === 49_983) {
    throw new RecipeError(`${FILE}: "preview" needs "port", the number from 1024 to 65535 that the app listens on`)
  }
  if (preview.isDocker) throw new RecipeError(`${FILE}: "preview" cannot use Docker yet: the plugin could not make sure that its ports stay private`)
  return { check, preview: { ...preview, port }, skip }
}

/** The first test command for a repository that has none written down, from files at its top. Null when we would be guessing. */
export function propose(files: ReadonlySet<string>, packageJson: string | null, makefile: string | null): string | null {
  const run = ((): string | null => {
    if (makefile !== null && /^test\s*:(?!=)/m.test(makefile)) return 'make test'
    if (packageJson !== null) {
      try {
        const test = (JSON.parse(packageJson) as { scripts?: { test?: unknown } }).scripts?.test
        if (typeof test === 'string' && !test.includes('no test specified')) {
          if (files.has('pnpm-lock.yaml')) return 'npx --yes pnpm install --frozen-lockfile && npx --yes pnpm test'
          if (files.has('yarn.lock')) return 'npx --yes yarn install --frozen-lockfile && npx --yes yarn test'
          return `${files.has('package-lock.json') ? 'npm ci' : 'npm install'} && npm test`
        }
      } catch { /* not ours to judge */ }
    }
    if (files.has('pyproject.toml')) return 'uv run --with pytest pytest'
    if (files.has('requirements.txt')) return 'uv run --with pytest --with-requirements requirements.txt pytest'
    return null
  })()
  return run === null ? null : `${JSON.stringify({ check: { tests: run } }, null, 2)}\n`
}

export const EXAMPLE = `{ "check": { "tests": "npm ci && npm test", "types": "npm ci && npx tsc --noEmit" }, "preview": { "run": "npm ci && npm run dev", "port": 5173 } }`
