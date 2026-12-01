import { expect, mock, test } from 'claude-code/testing'
import type { AgentInfo, On, RenderPropsOf } from 'claude-code'

const START = 1_000_000
const session = { surface: 'terminal' as const, isInteractive: true, cwd: '/work' }

const PANE = {
  plugin: 'desk-mods',
  component: 'Pane',
  requestId: 'desk-agents',
  props: { title: 'Agents', isFocused: false, bodyColumns: 70, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

const bandProps: RenderPropsOf['AbovePrompt'] = {
  hasSurvey: false, isWorking: false, isCollapsed: false, maxRows: 10, bodyColumns: 75,
  scroll: { offset: 0, bodyRows: 10 }, view: {},
}

const agent = (over: Partial<AgentInfo> = {}): AgentInfo => ({
  id: 'a1', description: 'check the login', type: 'Explore', status: 'running', kind: 'local_agent', taskStatus: 'running',
  label: 'reading auth.ts', startTime: START - 128_000, cwd: '/work', model: 'claude-opus-5-5', contextWindowSize: 1_000_000,
  tokenCount: 1_500_000, tokenSamples: [], hasRow: true, ...over,
} as AgentInfo)

function world(on: On, agents: () => AgentInfo[]) {
  const store = new Map<string, unknown>()
  on('store.get', ($, e) => ({ value: store.get(e.key) }))
  on('store.set', ($, e) => { store.set(e.key, e.value); return { value: undefined } })
  on('store.delete', ($, e) => { store.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('env.get', () => ({ value: undefined }))
  on('config.list', () => ({ value: [{ key: 'theme', label: 'Theme', kind: 'choice', value: 'dark', provider: { plugin: 'engine', tier: 'core' }, isLocked: false }] }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'S1' }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: START, context: { window: 1000000, tokens: undefined }, rateLimits: [] } }))
  on('session.surfaces', () => ({ value: ['terminal'] as never }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('classic.SessionStart', () => ({}))
  on('ui.log', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.list', () => ({ value: agents() }))
}

test('a finished agent shows its duration the English way', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  world(on, () => [agent({ status: 'completed', taskStatus: 'completed' })])
  await $.session.start(session)
  await clock.advance(3000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /done/ }))?.text).toMatch(/2m\d\ds/)
  await ui.unmount()
})

test('the French panel writes minutes and tokens the French way', { options: { language: 'fr' } }, async ($, on) => {
  const clock = mock.clock(on, { now: START })
  world(on, () => [agent({ status: 'completed', taskStatus: 'completed' })])
  await $.session.start(session)
  await clock.advance(3000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /terminé/ }))?.text).toMatch(/2 min \d\d s/)
  expect((await ui.find({ type: 'Text', text: /jetons/ }))?.text).toMatch(/1,5 M/)
  await ui.unmount()
})

test('the panel redraws when an agent changes', async ($, on) => {
  const clock = mock.clock(on, { now: START })
  let status: AgentInfo['status'] = 'running'
  world(on, () => [agent({ status, tokenCount: 1000 })])
  await $.session.start(session)
  await clock.advance(3000)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /running/ })).not.toBe(undefined)
  status = 'completed'
  await clock.advance(10_000)
  expect(await ui.find({ type: 'Text', text: /done/ })).not.toBe(undefined)
  await ui.unmount()
})

test('a running agent shows in the band above the prompt', async ($, on) => {
  mock.clock(on, { now: START })
  world(on, () => [agent()])
  await $.session.start(session)
  const ui = await $.ui.mount({ plugin: 'desk-mods', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
  expect((await ui.find({ type: 'Text', text: /agents · 1 running/ }))).not.toBe(undefined)
  await ui.unmount()
})
