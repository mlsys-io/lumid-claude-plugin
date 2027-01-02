// Everything this plugin may touch outside its own memory. register.tsx builds it from the hook's `$`; nothing else is reachable.
import type { EngineInterface } from 'claude-code'

type $ = EngineInterface

export type Host = {
  pluginRoot: string
  home(): Promise<string | undefined>
  claude(): Promise<string | undefined>
  http: Pick<$['http'], 'fetch'>
  process: { run(argv: readonly string[], init: NonNullable<Parameters<$['process']['run']>[1]>): ReturnType<$['process']['run']> }
  fs: Pick<$['fs'], 'exists'> & {
    read(path: string): Promise<string>
    /** Part of a file, as base64. */
    readBytes(path: string, offset: number, length: number): Promise<string>
    write(path: string, text: string): Promise<void>
    writeBytes(path: string, base64: string): Promise<void>
    remove(path: string): Promise<void>
    stat(path: string): Promise<{ size: number }>
  }
  store: {
    get(key: string): Promise<unknown>
    held(key: string): Promise<{ value: unknown; version: number }>
    set(key: string, value: unknown): Promise<void>
    delete(key: string): Promise<void>
    /** Writes only while the key stands at that version (0: while it is not there). Answers whether it did. */
    claim(key: string, value: unknown, version: number): Promise<boolean>
    take(key: string, version: number): Promise<boolean>
    /** Writes it, unless somebody else wrote since. */
    claim(key: string, value: unknown, version: number): Promise<boolean>
    keys(): Promise<string[]>
  }
  clock: {
    now(): Promise<number>
    sleep(ms: number): Promise<void>
    after(ms: number, fn: () => void): void
    every(ms: number, fn: () => void): void
  }
  session: {
    id(): Promise<string>
    root(): Promise<string>
    state(): Promise<'idle' | 'busy' | 'waiting'>
    transcriptPath(): Promise<string>
    /** Whether it runs on another machine, and an organization's data rules; `isKnown` is false when Claude Code cannot tell them. `mode` is the permission mode now. `canSkip`: no setting forbids working without permission questions. */
    facts(): Promise<{ isRemote: boolean; rules: readonly string[]; isKnown: boolean; mode: string; canSkip: boolean }>
    messages(args: { last: number } | { id: string }): Promise<readonly { role: string; text: string; toolUses: readonly { tool: string; input: Record<string, unknown> }[] }[] | null>
    redact(text: string): Promise<string>
    /** Leaves the conversation, which stays saved, for an empty one. */
    clear(): Promise<{ id?: string | undefined; skip?: string | undefined }>
    load(id: string): Promise<{ id?: string | undefined; skip?: string | undefined }>
    /** Leaves the conversation for a new one, in which Claude is told this with the first prompt. */
    begin(note: string): Promise<{ id?: string | undefined; skip?: string | undefined }>
    /** Tells Claude this with the next prompt, in the conversation that is open. */
    note(text: string): Promise<void>
  }
  /** What decides whether Claude Code updates this plugin by itself. */
  updates: {
    /** One source's settings, or all of them together. */
    settings(source?: 'user'): Promise<unknown>
    /** The person's own settings file. */
    file(): Promise<string>
    /** False when this computer has updates switched off altogether. */
    isAllowed(): Promise<boolean>
  }
  complete: $['model']['complete']
  /** Has Claude Code ask again which tools there are. */
  relist(): Promise<void>
  /** Runs a slash command once the session is idle, as if the person had typed it. */
  slash(command: string, args: string): Promise<void>
  ask(question: string, options: readonly string[]): Promise<string>
  log(text: string, to?: 'debug'): void
}
