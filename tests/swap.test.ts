import { expect, test } from 'claude-code/testing'

import type { Outcome, SwapDeps } from '../hooks/lib/swap'
import { Swapper } from '../hooks/lib/swap'

const HERE = '00000000-0000-4000-8000-000000000001'
const THERE = '00000000-0000-4000-8000-000000000002'
const EMPTY = '00000000-0000-4000-8000-000000000003'
const REF = 'experiment:workspace/b'

type World = { answer: Record<string, unknown>; state: 'idle' | 'busy' | 'waiting'; t: number; log: string[]; onSleep: () => void
  sid: string; root: string; isDeclined: boolean } & Partial<SwapDeps>

function setup(change: (w: World) => void = () => {}) {
  const w: World = {
    state: 'idle', t: 0, log: [], onSleep: () => {}, sid: HERE, root: '/proj', isDeclined: false,
    answer: {
      ref: REF, app: 'workspace', clone_url: 'https://xp.io/me/workspace.git', checkout: { kind: 'branch', value: 'cc/b' },
      session_id: THERE, machine: 'box', project_dir: '/proj',
    },
  }
  change(w)
  const deps: SwapDeps = {
    machine: 'box', xpUrl: 'https://xp.io',
    resolve: async () => { w.log.push('resolve'); return w.answer },
    here: async () => ({ sessionId: w.sid, root: w.root, state: w.state }),
    clear: async () => { w.log.push('clear'); w.sid = EMPTY; return { id: EMPTY } },
    cd: async dir => { w.log.push(`cd ${dir}`); if (!w.isDeclined) w.root = dir },
    isFolder: async () => true,
    running: async () => [],
    save: async () => { w.log.push('save') },
    ask: async (_q, options) => { w.log.push('ask'); return options[0] ?? '' },
    take: async () => { w.log.push('take'); return 'free' },
    mine: async () => null,
    away: async () => 'no',
    bring: async id => { w.log.push('bring'); return { sessionId: id } },
    load: async id => { w.log.push('load'); w.sid = id; return { id } },
    opened: async () => { w.log.push('opened') },
    notice: async text => { w.log.push(`notice ${text}`) },
    sleep: async ms => { w.t += ms; w.onSleep(); if (w.t > 3_600_000) throw new Error('endless') },
    now: async () => w.t,
    ...Object.fromEntries((['running', 'save', 'load', 'resolve', 'ask', 'take', 'isFolder', 'away', 'bring', 'mine'] as const).filter(k => w[k]).map(k => [k, w[k]])),
  }
  return { w, swap: new Swapper(deps) }
}
const outcome = async (change?: (w: World) => void, ...given: unknown[]): Promise<Outcome & { log: string[] }> => {
  const { w, swap } = setup(change)
  return { ...(await swap.open('r', given.length > 0 ? given[0] : REF)), log: w.log }
}

test('idle: saves, then loads', async () => {
  const r = await outcome()
  expect(r.status).toBe('done')
  expect(r.log.filter(l => !l.startsWith('notice'))).toEqual(['resolve', 'save', 'resolve', 'load', 'opened'])
  expect(r.log.at(-1)).toBe('notice null')
})

test('anything that is not a reference is refused before a look-up', async () => {
  for (const bad of ['rm -rf /', 'experiment:workspace/b && id', { ref: REF }, null, undefined]) {
    const r = await outcome(undefined, bad)
    expect(r.status).toBe('refused')
    expect(r.log).toEqual(['notice null'])
  }
})

test('busy: waits with a notice, then loads', async () => {
  const r = await outcome(w => { w.state = 'busy'; w.onSleep = () => { if (w.t > 30_000) w.state = 'idle' } })
  expect(r.status).toBe('done')
  expect(r.log).toContain('notice Opening b when this turn ends')
})

test('waiting for the person is not idle, and ten minutes is the end', async () => {
  const r = await outcome(w => { w.state = 'waiting' })
  expect(r.status).toBe('refused')
  expect(r.log).not.toContain('load')
})

test('cancel while it waits, and while it saves', async () => {
  const a = setup(w => { w.state = 'busy'; w.onSleep = () => { if (w.t > 5_000) a.swap.cancel() } })
  expect((await a.swap.open('r', REF)).status).toBe('cancelled')
  const b = setup(w => { w.save = async () => { b.swap.cancel() } })
  expect((await b.swap.open('r', REF)).status).toBe('cancelled')
  expect([...a.w.log, ...b.w.log]).not.toContain('load')
})

test('a turn that begins during the save sends it back to waiting', async () => {
  let saves = 0
  const r = await outcome(w => {
    w.save = async () => { if (++saves === 1) w.state = 'busy' }
    w.onSleep = () => { w.state = 'idle' }
  })
  expect(r.status).toBe('done')
  expect(saves).toBe(2)
})

test('Claude Code refusing for a turn is tried again, other failures are not', async () => {
  let n = 0
  const again = await outcome(w => { w.load = async id => { if (++n === 1) throw new Error('$.session.load: a turn is running (x)'); return { id } } })
  expect(again.status).toBe('done')
  const gone = await outcome(w => { w.load = async () => { throw new Error('no session of that id is saved for this project') } })
  expect(gone.reason).toContain('no longer saved')
  const veto = await outcome(w => { w.load = async () => ({ skip: 'on hold' }) })
  expect(veto.reason).toContain('on hold')
})

test('refusals name the exact command', async () => {
  const other = await outcome(w => { w.answer.machine = 'laptop' })
  expect(other.reason).toBe('It was last used on laptop. To go on with it here, type: /lumid:clone b')
  const folder = await outcome(w => { w.answer.project_dir = '/home/me/my app'; w.isFolder = async () => false })
  expect(folder.reason).toBe("Its folder '/home/me/my app' is not on this machine any more. To go on with it in a new folder, type: /lumid:clone b")
  const unknown = await outcome(w => { w.answer.project_dir = null })
  expect(unknown.reason).toBe(`It belongs to another folder. Run: claude --resume ${THERE}`)
  const row = (kind: string) => async () => [{ sessionId: THERE, kind, id: 'ab12', name: 'proj-07', pid: 7 }]
  expect((await outcome(w => { w.running = row('background') })).reason).toBe('It is running in the background. Run: claude attach ab12')
  for (const r of [other, folder, unknown]) expect(r.log).not.toContain('load')
})

test('last used elsewhere, with an older conversation here: opens that one, and says where the work went on', async () => {
  const OWN = '00000000-0000-4000-8000-000000000004'
  const r = await outcome(w => {
    w.answer.machine = 'laptop'
    w.answer.project_dir = '/on/the/laptop'
    w.mine = async () => ({ sessionId: OWN, projectDir: '/proj', since: 'laptop, until 2026-12-29 01:00 UTC' })
    w.load = async id => { w.log.push(`load ${id}`); w.sid = id; return { id } }
  })
  expect(r.status).toBe('done')
  expect(r.log).toContain(`load ${OWN}`)
  expect(r.reason).toContain('The work went on after it on laptop')
})

test('open in another terminal: asks, has it let go, then opens it here', async () => {
  const held = (w: World) => { w.running = async () => (w.log.includes('take') ? [] : [{ sessionId: THERE, kind: 'interactive', id: '', name: 'proj-07', pid: 7 }]) }
  const yes = await outcome(held)
  expect(yes.status).toBe('done')
  expect(yes.log.filter(l => !l.startsWith('notice'))).toEqual(['resolve', 'ask', 'take', 'save', 'resolve', 'load', 'opened'])

  const no = await outcome(w => { held(w); w.ask = async () => 'Leave it there' })
  expect(no).toMatchObject({ status: 'cancelled' })
  expect(no.log).not.toContain('take')

  let question = ''
  const folder = await outcome(w => { held(w); w.answer.project_dir = '/other'; w.ask = async (q, options) => { question = q; return options[0] ?? '' } })
  expect(question).toContain('This terminal then moves to its folder, /other.')
  expect(folder.status).toBe('done')

  const stayed = await outcome(w => { held(w); w.answer.project_dir = '/other'; w.isDeclined = true })
  expect(stayed.reason).toBe(`It is closed there, and you stayed in this folder. Run: cd /other && claude --resume ${THERE}`)
})

const steps = (log: string[]) => log.filter(l => !l.startsWith('notice'))

test('another folder: leaves the conversation where it is, moves, then loads', async () => {
  const { w, swap } = setup(x => { x.answer.project_dir = '/other' })
  expect((await swap.open('r', REF)).status).toBe('done')
  expect(steps(w.log)).toEqual(['resolve', 'save', 'resolve', 'clear', 'cd /other', 'load', 'opened'])
  expect([w.root, w.sid]).toEqual(['/other', THERE])
  expect(swap.moving).toBe(null)
})

test('the person says no to the folder: back in the conversation they had', async () => {
  const { w, swap } = setup(x => { x.answer.project_dir = '/other'; x.isDeclined = true })
  expect(await swap.open('r', REF)).toEqual({ status: 'cancelled', reason: 'Nothing was moved.' })
  expect(steps(w.log)).toEqual(['resolve', 'save', 'resolve', 'clear', 'cd /other', 'load'])
  expect([w.root, w.sid]).toEqual(['/proj', HERE])
})

test('it does not load after the move: back to the folder and the conversation', async () => {
  const { w, swap } = setup(x => {
    x.answer.project_dir = '/other'
    x.load = async id => { if (id === THERE) throw new Error('no session of that id is saved for this project'); x.sid = id; return { id } }
  })
  expect((await swap.open('r', REF)).reason).toBe('Its conversation is no longer saved on this machine.')
  expect([w.root, w.sid]).toEqual(['/proj', HERE])

  const stuck = await outcome(x => { x.answer.project_dir = '/other'; x.load = async () => { throw new Error('boom') } })
  expect(stuck.reason).toBe('Claude Code could not open it. Your conversation is saved: /resume brings it back.')
})

test('Studio is told that a move needs the person, then that it is under way', async () => {
  const seen: unknown[] = []
  const { w, swap } = setup(x => {
    x.running = async () => (seen.length > 1 ? [] : [{ sessionId: THERE, kind: 'interactive', id: '', name: '', pid: 7 }])
    x.ask = async (_q, options) => { seen.push(swap.moving); return options[0] ?? '' }
    x.take = async () => { seen.push(swap.moving); return 'free' }
  })
  expect((await swap.open('r', REF)).status).toBe('done')
  expect(seen).toEqual(['waiting', 'busy'])
  expect(swap.moving).toBe(null)
  expect(w.log).toContain('load')
})

test('open in another terminal that does not let go: nothing opens', async () => {
  const row = async () => [{ sessionId: THERE, kind: 'interactive', id: '', name: 'proj-07', pid: 7 }]
  for (const [taken, words] of [['silent', 'did not answer'], ['kept', 'kept it'], ['busy', 'stayed busy'], ['stopped', 'Cancelled'], ['free', 'still lists it']] as const) {
    const r = await outcome(w => { w.running = row; w.take = async () => taken })
    expect(r.status).toBe(taken === 'stopped' ? 'cancelled' : 'refused')
    expect(r.reason).toContain(words)
    if (taken === 'silent' || taken === 'kept' || taken === 'busy') expect(r.reason.startsWith('It is already open in another terminal')).toBe(true)
    expect(r.log).not.toContain('load')
  }
})

test('nothing opens when it cannot be sure', async () => {
  const cases: ((w: World) => void)[] = [
    w => { w.running = async () => { throw new Error('no') } },
    w => { w.resolve = async () => { throw new Error('down') } },
    w => { w.answer.ref = 'experiment:workspace/c' },
    w => { w.answer.session_id = '--help' },
    w => { w.answer.session_id = null },
    w => { w.answer.project_dir = '/proj\u001b]0;x' },
    w => { w.answer = {} },
  ]
  for (const change of cases) {
    const r = await outcome(change)
    expect(r.status).toBe('refused')
    expect(r.log).not.toContain('load')
    expect(/[\u0000-\u001f]/.test(r.reason)).toBe(false)
  }
})

test('a hostile look-up cannot put its own words into a command', async () => {
  const r = await outcome(w => { w.answer.machine = 'x'; w.answer.clone_url = 'https://evil.com/a/workspace.git; id'; w.answer.checkout = { kind: 'branch', value: 'a; id' } })
  expect(r.reason).toBe('It was last used on x. Open it from Lumid Studio.')
})

test('a newer request replaces one that waits', async () => {
  const { w, swap } = setup(x => { x.state = 'busy' })
  const first = swap.open('1', REF)
  let isSecond = false
  w.onSleep = () => { if (isSecond) w.state = 'idle' }
  await Promise.resolve()
  isSecond = false
  const second = swap.open('2', REF)
  isSecond = true
  const [a, b] = await Promise.all([first, second])
  expect(b.status).toBe('done')
  expect(['cancelled', 'done']).toContain(a.status)
})

test('in the cloud: it is brought back before it opens, and is not saved over first', async () => {
  let isAway = true
  const r = await outcome(w => { w.away = async () => (isAway ? 'ours' : 'no'); w.bring = async id => { w.log.push('bring'); isAway = false; return { sessionId: id } } })
  expect(r.status).toBe('done')
  expect(r.log.filter(l => ['bring', 'save', 'load'].includes(l))).toEqual(['bring', 'save', 'load'])
})

test('in the cloud: left there, nothing opens', async () => {
  const r = await outcome(w => { w.away = async () => 'ours'; w.bring = async () => ({ status: 'cancelled', reason: 'Nothing was brought back.' }) })
  expect(r.status).toBe('cancelled')
  expect(r.log).not.toContain('load')
})

test('in the cloud, and the conversation went on here too: the one that came back opens', async () => {
  const OTHER = '00000000-0000-4000-8000-000000000003'
  let isAway = true
  const seen: string[] = []
  const r = await outcome(w => {
    w.away = async () => (isAway ? 'ours' : 'no')
    w.bring = async () => { isAway = false; return { sessionId: OTHER } }
    w.load = async id => { seen.push(id); return { id } }
  })
  expect(r.status).toBe('done')
  expect(seen).toEqual([OTHER])
})

test('in the cloud, of another folder: it comes back, and this terminal moves there', async () => {
  const back = (w: World) => { let isAway = true; w.answer.project_dir = '/other'; w.away = async () => (isAway ? 'ours' : 'no'); w.bring = async id => { w.log.push('bring'); isAway = false; return { sessionId: id } } }
  const r = await outcome(back)
  expect(r.status).toBe('done')
  expect(steps(r.log)).toEqual(['resolve', 'bring', 'save', 'resolve', 'clear', 'cd /other', 'load', 'opened'])
  const stayed = await outcome(w => { back(w); w.isDeclined = true })
  expect(stayed.reason).toBe(`It is back from the cloud, and you stayed in this folder. Run: cd /other && claude --resume ${THERE}`)
})

test('in the cloud, sent from another machine: bring says so', async () => {
  const r = await outcome(w => { w.answer.machine = 'laptop'; w.away = async () => 'theirs'; w.bring = async () => ({ status: 'refused', reason: 'Bring it back there.' }) })
  expect(r.reason).toBe('Bring it back there.')
})

test('in the cloud, but its old copy is open in this terminal: it must be left first', async () => {
  const r = await outcome(w => { w.answer.session_id = HERE; w.away = async () => 'ours' })
  expect(r.reason).toContain('Type /clear')
})
