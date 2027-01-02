export type View = {
  /** The one line above the prompt; empty draws nothing. */
  line: string
  needsYou: boolean
  /** Text of a pending "open another session", or null. */
  pending: string | null
  /** Something the person can press a button for, or null. */
  choice: { text: string; buttons: { key: string; label: string }[] } | null
}

/** Which experiment a Claude Code session works on. Kept by session id. */
export type Binding = {
  ref: string
  app: string
  experiment: string
  workflow: string
  cloneUrl: string
}

declare module 'claude-code' {
  interface PluginState {
    lumid: { view: View; terminalId: string }
  }
}
