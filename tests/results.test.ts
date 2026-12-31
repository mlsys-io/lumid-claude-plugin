import { describe, expect, test } from 'claude-code/testing'
import { emptyNotes } from '../hooks/lib/notes'
import { checked, measured, noted, shipped, short } from '../hooks/lib/results'

const state = { baseline: 'current', higher_is_better: true, verdict: 'no separable winner', variants: { current: { mean: 227812.5, n: 8 }, scored: { mean: 520000, n: 4 }, plain: { mean: null, n: 0 } } }

describe('results', () => {
  test('best first, the one compared with is marked, the ones that never ran are named', () => {
    const lines = measured({ metric_name: 'realized_pnl_ticks', arms: [{ id: 'current' }, { id: 'scored' }, { id: 'plain' }], state }).split('\n')
    expect(lines[0]).toBe('Results: average realized pnl ticks, higher is better')
    expect(lines[1]).toBe('  scored   520,000  (4 results)')
    expect(lines[2]).toBe('  current  227,813  (8 results)  what the others are compared with')
    expect(lines.slice(3)).toEqual(['  Not run yet: plain', 'Verdict: no separable winner'])
  })
  test('lower is better turns the order around', () => {
    expect(measured({ state: { ...state, higher_is_better: false } }).split('\n')[1]).toContain('current')
  })
  test('nothing measured, or not an answer at all', () => {
    for (const v of [null, 'x', [], {}, { state: null }, { arms: [{ id: 'a' }], state: { variants: {} } }]) expect(measured(v)).toBe('')
  })
  test('numbers', () => { expect([0, 0.733333, -273125, 1.5, 12345.678].map(short)).toEqual(['0', '0.7333', '-273,125', '1.5', '12,346']) })
  test('text from the server cannot move the cursor', () => {
    expect(measured({ state: { variants: { 'a\u001b[2J': { mean: 1, n: 1 } }, verdict: 'x\u001b]0;y\u0007' } })).not.toMatch(/[\u001b\u0007]/)
  })
  test('pull requests of the session only', () => {
    const work = { work: { a: { prs: [{ repo: 'o/r', number: 7, state: 'merged', checks: 'passing', delivery: { state: 'done' } }], preview_url: null }, b: { prs: [{ repo: 'o/x', number: 8, state: 'open', checks: 'failing' }] } } }
    expect(shipped(work, 'a')).toEqual(['Pull requests', '  o/r #7  merged, checks passing, delivery done'])
    expect(shipped(null, 'a')).toEqual([])
  })
  test('the last check', () => {
    expect(checked(null)).toEqual([])
    expect(checked({ commit: 'ab'.repeat(20), branch: 'fix/x', at: '2026-12-31T10:32:05Z', results: [{ name: 'unit', status: 'passed', seconds: 27.4 }, { name: 'types', status: 'not run', seconds: 0 }] }))
      .toEqual(['Last check, of commit abababab on fix/x, 2026-12-31 10:32 UTC', '  unit   passed  27s', '  types  did not run  0s'])
  })
  test('notes: empty sections are left out, long ones keep the latest work', () => {
    const n = emptyNotes('a', 'b')
    n.sections.Goal = ['ship it']
    n.sections.Done = Array.from({ length: 10 }, (_, i) => `step ${i}`)
    const lines = noted(n)
    expect(lines.slice(0, 3)).toEqual(['Goal', '  - ship it', 'Done'])
    expect(lines).toContain('  - step 9')
    expect(lines).not.toContain('  - step 1')
    expect(lines.at(-1)).toBe('  (2 more in Studio)')
  })
})
