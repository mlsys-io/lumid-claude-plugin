import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { View } from '../types'
import type { Host } from './lib/host'
import { Runtime } from './lib/runtime'

const EMPTY: View = { line: '', needsYou: false, pending: null, choice: null }
const view = atom({ plugin: 'lumid', key: 'view' } as const, EMPTY)
const terminalId = atom({ plugin: 'lumid', key: 'terminalId' } as const, '')

export const register: Register = (on, options) => {
  let lumid: Runtime | null = null
  const setting = (name: string, fallback: string) => {
    const v = options[name]
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : fallback
  }

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (!e.isInteractive || e.surface !== 'terminal') return started
    const host: Host = {
      pluginRoot: $.plugin.root,
      home: () => $.env.get('HOME'),
      claude: () => $.env.get('CLAUDE_CODE_EXECPATH'),
      http: { fetch: (url, init) => $.http.fetch(url, init) },
      process: { run: (argv, init) => $.process.run(argv, init) },
      fs: {
        exists: path => $.fs.exists(path),
        read: path => $.fs.read(path),
        readBytes: async (path, offset, length) => (await $.fs.read(path, { as: 'bytes', offset, length })).base64,
        write: (path, text) => $.fs.write(path, text),
        writeBytes: (path, base64) => $.fs.write(path, { base64 }),
        remove: path => $.fs.remove(path),
        stat: path => $.fs.stat(path),
      },
      store: {
        get: key => $.store.get(key),
        held: key => $.store.get(key, { isVersioned: true }),
        set: async (key, value) => { await $.store.set(key, value) },
        delete: async key => { await $.store.delete(key) },
        claim: async (key, value, version) => (await $.store.set(key, value, { ifVersion: version })).isSet,
        take: async (key, version) => (await $.store.delete(key, { ifVersion: version })).isDeleted,
        keys: () => $.store.keys(),
      },
      clock: {
        now: () => $.clock.now(),
        sleep: ms => $.clock.sleep(ms),
        after: (ms, fn) => { $.clock.after(ms, fn) },
        every: (ms, fn) => { $.clock.every(ms, fn) },
      },
      session: {
        id: () => $.session.id(),
        root: () => $.session.root(),
        state: async () => (await $.session.info()).state?.status ?? 'idle',
        transcriptPath: async () => (await $.session.info()).transcriptPath,
        facts: async () => {
          const i = await $.session.info()
          // An organization can forbid it, and that must hold in the cloud too, where its settings are not. Not known counts as forbidden.
          const canSkip = await $.settings.read({ key: 'permissions' }).then(p => (p as { disableBypassPermissionsMode?: unknown } | undefined)?.disableBypassPermissionsMode !== 'disable', () => false)
          return { isRemote: i.isWorkspaceRemote === true, rules: i.dataRules ?? [], isKnown: i.dataRules !== undefined, mode: (await $.state.get({ plugin: 'engine', key: 'mode' })).value ?? '', canSkip }
        },
        messages: async args => {
          const rows = await $.session.messages(args)
          return 'deny' in rows ? null : rows
        },
        redact: text => $.session.redact(text),
        clear: () => $.session.load({ messages: [] }),
        load: id => $.session.load({ id }),
        begin: note => $.session.load({ messages: [{ role: 'user', text: note, toolUses: [] }] }),
        note: async text => { await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }) },
      },
      updates: {
        settings: source => (source === undefined ? $.settings.read() : $.settings.read({ source })),
        file: async () => {
          const dir = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${(await $.env.get('HOME')) ?? ''}/.claude`
          return dir.startsWith('/') && dir !== '/.claude' ? `${dir}/settings.json` : ''
        },
        isAllowed: async () => {
          const isSet = (v: string | undefined) => v !== undefined && !['', '0', 'false', 'no', 'off'].includes(v.toLowerCase())
          if (isSet(await $.env.get('FORCE_AUTOUPDATE_PLUGINS'))) return true
          return !isSet(await $.env.get('DISABLE_UPDATES')) && !isSet(await $.env.get('DISABLE_AUTOUPDATER')) && !isSet(await $.env.get('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'))
        },
      },
      complete: request => $.model.complete(request),
      relist: async () => { await $.ui.invalidate('tool.list') },
      slash: async (command, args) => { await $.command.run({ command, args }) },
      ask: (question, options) => $.ui.ask(question, { options, header: 'Lumid' }),
      log: (text, to) => $.ui.log(text, to === undefined ? undefined : { to }),
    }
    const runtime = new Runtime(
      host,
      {
        token: setting('token', ''),
        app: setting('app', 'workspace'),
        lumidUrl: setting('lumid_url', 'https://lum.id').replace(/\/+$/, ''),
        xpUrl: setting('xp_url', 'https://xp.io').replace(/\/+$/, ''),
      },
      async v => { await update($, view, () => v) },
    )
    lumid = runtime
    // Waited for, since tools and the system prompt are fixed with the first prompt. It reads this computer only.
    await Promise.race([runtime.prepare(), $.clock.sleep(1_500)]).catch(() => {})
    // Not awaited: the first prompt never waits for Lumid.
    void (async () => {
      const id = (await read($, terminalId)) || crypto.randomUUID()
      await update($, terminalId, () => id)
      await runtime.start(id)
    })().catch(() => $.ui.log('Lumid could not start', { to: 'debug' }))
    return started
  })

  on('turn.complete', ($, e, next) => {
    if (e.agentId === undefined) lumid?.turnEnded(e.reason)
    return next(e)
  })

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    try {
      const output = 'text' in ran && typeof ran.text === 'string' ? ran.text : ''
      lumid?.toolRan(e.tool, e as unknown as Record<string, unknown>, output)
    } catch { /* only remembering folders and links */ }
    return ran
  })

  on('tool.list', async ($, e, next) => {
    const listed = await next(e)
    const tools = lumid?.tools ?? []
    return listed.value === undefined || tools.length === 0 ? listed : { value: [...listed.value, ...tools] }
  })

  // Reads only, so it is answered ahead of the permission question.
  on('tool.call', { tool: /^lumid_repos$/ }, async ($, e) => {
    if (lumid === null) return { deny: 'Lumid is not active here.' }
    return { result: await lumid.findRepos(e as unknown as Record<string, unknown>) }
  })

  // After the person's own permission rules.
  on('tool.run', { tool: /^lumid_work_on$/ }, async ($, e) => {
    if (lumid === null) return { deny: 'Lumid is not active here.' }
    const r = await lumid.workOn(e as unknown as Record<string, unknown>)
    return r.isOk ? { result: r.text } : { deny: r.text }
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    const section = lumid?.section ?? ''
    if (section === '' || e.traits.includes('bare')) return composed
    return { sections: [...composed.sections, { id: 'lumid:repos', text: section, scope: 'session' }] }
  })

  on('session.compact', ($, e, next) => {
    if (e.agentId === undefined && e.trigger !== 'precompute') lumid?.saveBeforeLeaving(e.messages)
    return next(e)
  })

  on('session.load', ($, e, next) => {
    lumid?.saveBeforeLeaving()
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') lumid?.saveBeforeLeaving()
    else await lumid?.end(next.budget.remainingMs)
    return next(e)
  })

  on('command.run', { command: ['lumid:login', 'lumid:sessions', 'lumid:results', 'lumid:clone', 'lumid:new', 'lumid:check', 'lumid:preview', 'lumid:done', 'lumid:report'] }, async ($, e) => ({
    text: lumid === null ? 'Lumid works in a terminal session only.' : await lumid.command(e.command.slice('lumid:'.length), e.args),
  }))

  // `/mcp__lumid__open experiment:…` is how a session goes on from saved notes in a new conversation or on another machine.
  // An MCP prompt is no `command.run`: it is heard as the submitted text.
  on('prompt.submit', async ($, e, next) => {
    const refusal = await lumid?.refusal(e.text).catch(() => '') ?? ''
    if (refusal !== '') return { drop: refusal }
    const opened = /^\/mcp__lumid__open\s+(\S+)\s*$/.exec(e.text.slice(0, 300))
    if (opened) lumid?.follow(opened[1] ?? '')
    else lumid?.asked(e.text)
    const isTyped = (e.origin.kind === 'composer' || e.origin.kind === 'bridge') && e.command === undefined && e.isMeta !== true
    lumid?.heard(isTyped ? e.text : '')
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const v = await read($, view)
    if (e.props.hasSurvey || (v.line === '' && v.pending === null && !v.choice)) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    if (v.pending !== null) {
      return (
        <Box gap="sm">
          <Text>Lumid: {v.pending}</Text>
          <Button key="cancel" label="Cancel" hotkey="0" onPress={() => { lumid?.cancel() }} />
        </Box>
      )
    }
    if (v.choice) { // not there yet in a view that an older version of this plugin left
      const { text, buttons } = v.choice
      return (
        <Box gap="sm">
          <Text wrap="truncate-end">Lumid: {text}</Text>
          {buttons.map((b, i) => <Button key={b.key} label={b.label} hotkey={buttons.length === 1 ? '0' : String(i + 1)} onPress={() => { void lumid?.press(b.key) }} />)}
        </Box>
      )
    }
    return (
      <Box gap="sm">
        <Text dimColor wrap="truncate-end">{v.line}</Text>
        {v.needsYou && <Text color="warning">needs you</Text>}
      </Box>
    )
  })
}
