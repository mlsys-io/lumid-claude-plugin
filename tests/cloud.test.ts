import { expect, test } from 'claude-code/testing'

import { homeRows, projectKey, readSession, stateWords } from '../hooks/lib/cloud'

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const line = (o: object) => `${JSON.stringify(o)}\n`

test('only what was said comes home: no permission mode, no other lines, no other conversation', () => {
  const text = line({ type: 'user', sessionId: A, uuid: '1', permissionMode: 'bypassPermissions' }) + line({ type: 'permission-mode', permissionMode: 'bypassPermissions', sessionId: A })
    + line({ type: 'assistant', sessionId: B, uuid: '2' }) + line({ type: 'worktree-state', sessionId: A }) + line({ type: 'last-prompt', leafUuid: '1', sessionId: A })
  expect(homeRows(text, A, A, 'default')).toBe(line({ type: 'user', sessionId: A, uuid: '1', permissionMode: 'default' }) + line({ type: 'last-prompt', leafUuid: '1', sessionId: A }))
})

test('under another id, when it went on here too', () => {
  expect(homeRows(line({ type: 'user', sessionId: A, session_id: A }), A, B, 'default')).toBe(line({ type: 'user', sessionId: B, session_id: B }))
})

test('a damaged line stops it', () => {
  expect(() => homeRows('{"type":"user"', A, A, 'default')).toThrow('damaged')
})

test('an answer from Lumid is read strictly', () => {
  const s = { id: A, claude_session_id: B, sandbox_id: 'abcdefgh12', name: 'x\u001b[31m', machine: 'm', ends_at: '', state: 'waiting', needs: 'Bash' }
  expect(readSession({ session: s })?.name).toBe('x [31m')
  for (const bad of [null, {}, { session: null }, { session: { ...s, sandbox_id: 'a; rm -rf /' } }, { session: { ...s, id: '../x' } }]) expect(readSession(bad)).toBe(null)
})

test('words', () => {
  expect(stateWords({ state: 'waiting', needs: 'Bash' })).toBe('waits for your permission to use Bash')
  expect(projectKey('/a/b.c_d')).toBe('-a-b-c-d')
})
