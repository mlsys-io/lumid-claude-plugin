import { expect, test } from 'claude-code/testing'

import { readLook, Rows } from '../hooks/lib/chat'

const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const there = '/data/workspaces/me'
const line = (o: object) => `${JSON.stringify({ sessionId: A, ...o })}\n`
const said = (uuid: string, parentUuid: string | null, model: string, content: object[]) => line({ type: 'assistant', uuid, parentUuid, cwd: there, message: { model, content } })
const read = (text: string) => text.trimEnd().split('\n').map(l => JSON.parse(l))
const thinking = { type: 'thinking', thinking: 'hm', signature: '' }

test('folders of the chat become folders here, and nothing points outside them', () => {
  const rows = new Rows(A, B, [[`${there}/app`, '/home/p/app'], [there, '/home/p/app']], '/home/p/app')
  const out = read(rows.take([`${there}/app/src`, there, `${there}-other`, '/etc'].map((cwd, i) => line({ type: 'user', uuid: `${i}`, cwd })).join('')))
  expect(out.map(r => r.cwd)).toEqual(['/home/p/app/src', '/home/p/app', '/home/p/app', '/home/p/app'])
  expect(out.every(r => r.sessionId === B)).toBe(true)
})

test('another model\'s thinking goes, and the thread stays whole, also from one piece to the next', () => {
  const rows = new Rows(A, A, [], '/x')
  const first = read(rows.take(line({ type: 'user', uuid: '1', parentUuid: null }) + said('2', '1', 'lumid-llm/deepseek', [thinking]) + said('3', '2', 'lumid-llm/deepseek', [thinking, { type: 'text', text: 'hi' }])))
  expect(first.map(r => [r.uuid, r.parentUuid])).toEqual([['1', null], ['3', '1']])
  expect(first[1].message.content).toEqual([{ type: 'text', text: 'hi' }])
  expect(first[1].message.model).toBe('<synthetic>') // or Claude Code would go on with a model that this account may not have
  rows.take(said('4', '3', 'lumid-llm/deepseek', [thinking]))
  expect(read(rows.take(line({ type: 'user', uuid: '5', parentUuid: '4' })))[0].parentUuid).toBe('3')
  expect(rows.model).toBe('lumid-llm/deepseek')
})

test('Claude\'s own thinking stays', () => {
  expect(read(new Rows(A, A, [], '/x').take(said('1', null, 'claude-opus-5-6', [thinking])))[0].message.content).toEqual([thinking])
})

test('settings, hooks and other rows of the file do not come', () => {
  const text = line({ type: 'permission-mode', permissionMode: 'bypassPermissions' }) + line({ type: 'user', uuid: '1', permissionMode: 'bypassPermissions' })
  expect(read(new Rows(A, A, [], '/x').take(text)).map(r => [r.type, r.permissionMode])).toEqual([['user', 'default']])
})

test('an answer from Lumid is read strictly', () => {
  const a = { session_id: A, title: 'x\u001b[31m', app: 'my-app', size: 10, packed: 5, sha256: 'a'.repeat(64), workspace: there, loose: ['a.txt', 1], loose_more: 0 }
  expect(readLook(a)).toEqual({ session: A, title: 'x [31m', app: 'my-app', size: 10, packed: 5, sha: 'a'.repeat(64), workspace: there, loose: ['a.txt'], looseMore: 0 })
  expect(readLook({ ...a, app: '../x' })?.app).toBe('')
  for (const bad of [null, {}, { ...a, session_id: '../x' }, { ...a, sha256: '$(id)' }, { ...a, workspace: 'x' }, { ...a, packed: 20_000_000 }, { ...a, packed: 0 }]) expect(readLook(bad)).toBe(null)
})
