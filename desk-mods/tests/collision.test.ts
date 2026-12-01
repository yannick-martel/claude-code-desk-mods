import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import { keyOf } from '../hooks/collision'

const NOW = 10_000_000
const MIN = 60 * 1000
// A real Windows path: String.raw keeps the backslashes (a plain 'C:\work' string loses them).
const FILE = String.raw`C:\work\app\main.ts`
const NOTEBOOK = String.raw`C:\work\app\a.ipynb`

// The world beneath the plugin: a shared store, a session id, surfaces, and the answer to the dialog.
function world(on: On, opts: { store: Map<string, unknown>; sid?: () => string; surfaces?: string[]; choice?: string; editResult?: object }) {
  const asked: string[] = []
  mock.clock(on, { now: NOW })
  on('store.get', ($, e) => ({ value: opts.store.get(e.key) }))
  on('store.set', ($, e) => { opts.store.set(e.key, e.value); return { value: undefined } })
  on('store.delete', ($, e) => { opts.store.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...opts.store.keys()] }))
  on('session.id', () => ({ value: (opts.sid ?? (() => 'ME'))() }))
  on('session.surfaces', () => ({ value: (opts.surfaces ?? ['desktop']) as never }))
  on('ui.log', () => ({ value: undefined }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  // $.ui.ask is a tool.call of AskUserQuestion: answer it here as the person would.
  on('tool.call', ($, e) => {
    const call = e as unknown as { tool: string; questions?: Array<{ question: string }> }
    if (call.tool === 'AskUserQuestion' && call.questions?.[0]) {
      const question = call.questions[0].question
      asked.push(question)
      if (opts.choice === 'DISMISS') return { deny: 'dismissed' } as never
      return { result: { questions: call.questions, answers: { [question]: opts.choice ?? 'Continue' } } } as never
    }
    return (opts.editResult ?? { result: {} }) as never
  })
  return { asked }
}

const seed = (store: Map<string, unknown>, file: string, sid: string, ageMin: number) =>
  store.set(keyOf(file), { sid, at: NOW - ageMin * MIN, path: file.split(String.fromCharCode(92)).join('/').toLowerCase() })

test('another session edited it 5 minutes ago and you cancel: the edit is denied', async ($, on) => {
  const store = new Map<string, unknown>()
  seed(store, FILE, 'OTHER', 5)
  const w = world(on, { store, choice: 'Cancel' })
  const out = await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'a', new_string: 'b' })
  expect(w.asked.length).toBe(1)
  expect(JSON.stringify(out)).toContain('Edit cancelled')
})

test('you continue: the edit goes through and the file now belongs to you', async ($, on) => {
  const store = new Map<string, unknown>()
  seed(store, FILE, 'OTHER', 5)
  const w = world(on, { store, choice: 'Continue' })
  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'a', new_string: 'b' })
  expect(w.asked.length).toBe(1)
  expect((store.get(keyOf(FILE)) as { sid: string }).sid).toBe('ME')
})

test('nobody is attached (no surface): never blocks, never asks', async ($, on) => {
  const store = new Map<string, unknown>()
  seed(store, FILE, 'OTHER', 5)
  const w = world(on, { store, surfaces: [] })
  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'a', new_string: 'b' })
  expect(w.asked.length).toBe(0)
})

test('an edit older than 30 minutes raises nothing', async ($, on) => {
  const store = new Map<string, unknown>()
  seed(store, FILE, 'OTHER', 45)
  const w = world(on, { store })
  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'a', new_string: 'b' })
  expect(w.asked.length).toBe(0)
})

test('your own earlier id (before a /clear) is not another session', async ($, on) => {
  const store = new Map<string, unknown>()
  let sid = 'BEFORE'
  const w = world(on, { store, sid: () => sid })
  await $.tool.call({ tool: 'Write', file_path: FILE, content: 'x' })
  sid = 'AFTER'
  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'a', new_string: 'b' })
  expect(w.asked.length).toBe(0)
})

test('a failed edit is not recorded as a change', async ($, on) => {
  const store = new Map<string, unknown>()
  world(on, { store, editResult: { isError: true, result: 'old_string not found', text: 'old_string not found' } })
  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'a', new_string: 'b' })
  expect(store.has(keyOf(FILE))).toBe(false)
})

test('a Windows path is the same file whatever its separators or case', async ($, on) => {
  const store = new Map<string, unknown>()
  seed(store, FILE, 'OTHER', 5)
  // keyOf normalizes, so the same file spelled with slashes and capitals finds the same entry.
  expect(keyOf('c:/WORK/app/Main.ts')).toBe(keyOf(FILE))
  const w = world(on, { store, choice: 'Cancel' })
  const out = await $.tool.call({ tool: 'Edit', file_path: 'c:/WORK/app/Main.ts', old_string: 'a', new_string: 'b' })
  expect(w.asked.length).toBe(1)
  expect(JSON.stringify(out)).toContain('Edit cancelled')
})

test('a Write records the file as yours', async ($, on) => {
  const store = new Map<string, unknown>()
  world(on, { store })
  await $.tool.call({ tool: 'Write', file_path: FILE, content: 'x' })
  expect((store.get(keyOf(FILE)) as { sid: string }).sid).toBe('ME')
})

test('a notebook edit is guarded like any other', async ($, on) => {
  const store = new Map<string, unknown>()
  seed(store, NOTEBOOK, 'OTHER', 5)
  const w = world(on, { store, choice: 'Cancel' })
  const out = await $.tool.call({ tool: 'NotebookEdit', notebook_path: NOTEBOOK, new_source: 'x' } as never)
  expect(w.asked.length).toBe(1)
  expect(JSON.stringify(out)).toContain('Edit cancelled')
})

test('a failed notebook edit is not recorded', async ($, on) => {
  const store = new Map<string, unknown>()
  world(on, { store, editResult: { isError: true, result: 'cell not found', text: 'cell not found' } })
  await $.tool.call({ tool: 'NotebookEdit', notebook_path: NOTEBOOK, new_source: 'x' } as never)
  expect(store.has(keyOf(NOTEBOOK))).toBe(false)
})

test('a dismissed dialog counts as no: the edit is denied', async ($, on) => {
  const store = new Map<string, unknown>()
  seed(store, FILE, 'OTHER', 5)
  const w = world(on, { store, choice: 'DISMISS' })
  const out = await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'a', new_string: 'b' })
  expect(w.asked.length).toBe(1)
  expect(JSON.stringify(out)).toContain('Edit cancelled')
})

test('the 30 minute window: 10 minutes asks, exactly 30 does not', async ($, on) => {
  const store = new Map<string, unknown>()
  seed(store, FILE, 'OTHER', 10)
  const w = world(on, { store, choice: 'Continue' })
  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'a', new_string: 'b' })
  expect(w.asked.length).toBe(1)
  seed(store, FILE, 'OTHER', 30)
  await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: 'a', new_string: 'b' })
  expect(w.asked.length).toBe(1)
})

test('a failed Write is not recorded either', async ($, on) => {
  const store = new Map<string, unknown>()
  world(on, { store, editResult: { isError: true, result: 'denied', text: 'denied' } })
  await $.tool.call({ tool: 'Write', file_path: FILE, content: 'x' })
  expect(store.has(keyOf(FILE))).toBe(false)
})

test('on a case-sensitive system two names that differ by case are two files', async ($, on) => {
  expect(keyOf('/home/u/src/App.ts')).not.toBe(keyOf('/home/u/src/app.ts'))
  const store = new Map<string, unknown>()
  store.set(keyOf('/home/u/src/App.ts'), { sid: 'OTHER', at: NOW - 5 * MIN, path: '/home/u/src/App.ts' })
  const w = world(on, { store, choice: 'Cancel' })
  await $.tool.call({ tool: 'Edit', file_path: '/home/u/src/app.ts', old_string: 'a', new_string: 'b' })
  expect(w.asked.length).toBe(0)
})
