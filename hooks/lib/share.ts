// One upload for all the checks: the first sandbox gets the commit from this machine, and the others fetch it from there.
// Everybody can reach a sandbox's ports, so what it offers is encrypted, with a key made for this one check that only our
// own sandboxes are given. Whatever goes wrong with it, the commit is uploaded from here as before.
import { unpack } from './pack'
import { REPO_DIR } from './recipe'
import type { Sandboxes } from './sandbox'

/** Below this many pieces, asking for the address takes longer than sending them again. */
const WORTH = 4
const PORT = 47_001
const FOLDER = '/tmp/lumid-share'
const CIPHER = 'aes-256-ctr -pbkdf2 -pass env:LUMID_KEY'

export class Share {
  private source: Promise<string | null> | null = null
  /** The sandbox that offers it, while it does. */
  private from = ''
  private waiting: number
  private open: () => void = () => {}
  private readonly isOver = new Promise<void>(go => { this.open = go })
  private readonly key = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', '')

  /** `count` sandboxes will each call `into` or `without` once. */
  constructor(private readonly boxes: Sandboxes, private readonly pieces: readonly string[], count: number, private readonly isStopped: () => boolean) { this.waiting = count }

  /** Puts the commit into this sandbox. */
  async into(id: string): Promise<void> {
    try {
      if (this.source === null && this.waiting > 1 && this.pieces.length >= WORTH) {
        const sent = this.upload(id)
        this.source = sent.then(() => this.offer(id)).catch(() => null)
        await sent
        return
      }
      const url = await this.source
      if (this.isStopped()) return
      if (url !== null && await this.fetch(id, url).then(() => true, () => false)) return
      await this.upload(id)
    } finally { this.without() }
  }

  /** One sandbox fewer that needs it. */
  without(): void {
    if (--this.waiting > 0) return
    this.open()
    const { from } = this
    this.from = ''
    if (from !== '') void this.boxes.run(from, `kill "$(cat ${FOLDER}.pid)"; rm -rf ${FOLDER} ${FOLDER}.pid`).catch(() => {})
  }

  /** Before a sandbox is killed: the others may still be fetching from it. */
  async leave(id: string): Promise<void> { if (this.from === id) await this.isOver }

  /** Nobody waits for anybody any more. */
  stop(): void { this.open() }

  private upload(id: string): Promise<void> { return unpack(this.boxes, id, this.pieces, this.isStopped) }

  private async offer(id: string): Promise<string | null> {
    if (this.isStopped()) return null
    this.from = id
    await this.boxes.run(id, `set -o pipefail; umask 077; mkdir -p ${FOLDER} && cat /tmp/lumid/* | LUMID_KEY=${this.key} openssl enc -${CIPHER} -out ${FOLDER}/repo`)
    if (this.waiting <= 0 || this.isStopped()) return null // nobody needs it any more
    await this.boxes.start(id, `echo $$ > ${FOLDER}.pid; exec python3 -I -m http.server --directory ${FOLDER} ${PORT}`, { user: 'user' })
    return this.boxes.url(id, PORT)
  }

  private async fetch(id: string, url: string): Promise<void> {
    await this.boxes.run(id, `set -o pipefail; mkdir -p ${REPO_DIR} && curl -sS --fail --retry 4 --retry-delay 1 --retry-all-errors --max-time 50 ${url}/repo | LUMID_KEY=${this.key} openssl enc -d -${CIPHER} | tar -xzf - -C ${REPO_DIR}`)
  }
}
