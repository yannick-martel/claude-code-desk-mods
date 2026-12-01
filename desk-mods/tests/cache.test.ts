import { describe, expect, mock, test } from 'claude-code/testing'
import type { CommandRunInput, ModelForkResult, On, PromptSubmitInput, RenderPropsOf, TurnCompleteInput, TurnUsage } from 'claude-code'

const MIN = 60 * 1000
const HOUR = 60 * MIN
const START = 1_000_000

const session = { surface: 'terminal' as const, isInteractive: true, cwd: '/work' }

const usage = (over: Partial<TurnUsage> = {}): TurnUsage => ({
  input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 200000, cache_creation_input_tokens: 500, model: 'claude-fable-5-1', ...over,
})

type AnsweredTurn = Exclude<TurnCompleteInput, { reason: 'refusal' }>
let turns = 0
const turn = (over: Partial<AnsweredTurn> = {}): TurnCompleteInput => ({
  answer: 'ok', durationMs: 1000, isAborted: false, turnId: 't' + ++turns, reason: 'answer', usage: usage(), ...over,
})

const run = (command: 'keepwarm' | 'cache-tax', args: string): CommandRunInput => ({
  command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
})
const prompt = (text: string): PromptSubmitInput => ({ text, wait: false, origin: { kind: 'composer' } })

const bandProps: RenderPropsOf['AbovePrompt'] = {
  hasSurvey: false, isWorking: false, isCollapsed: false, maxRows: 10, bodyColumns: 75,
  scroll: { offset: 0, bodyRows: 10 }, view: {},
}

// The world beneath the plugin: store, engine answers, and a fork that replies from a script.
function world(on: On, opts: { store?: Map<string, unknown>; commands?: string[] } = {}) {
  const store = opts.store ?? new Map<string, unknown>()
  on('store.get', ($, e) => ({ value: store.get(e.key) }))
  on('store.set', ($, e) => { store.set(e.key, e.value); return { value: undefined } })
  on('store.delete', ($, e) => { store.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('env.get', () => ({ value: undefined }))
  on('config.list', () => ({ value: [{ key: 'theme', label: 'Theme', kind: 'choice', value: 'dark', provider: { plugin: 'engine', tier: 'core' }, isLocked: false }] }))
  const forks: number[] = []
  const logs: string[] = []
  const entered: string[] = []
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'S1' }))
  on('session.model', () => ({ value: 'claude-fable-5-1' }))
  on('session.usage', () => ({ value: { startedAt: START, context: { window: 1000000, tokens: undefined }, rateLimits: [] } }))
  on('session.surfaces', () => ({ value: ['terminal'] as never }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: (opts.commands ?? []).map(name => ({ name, description: '', source: 'plugin' as const })) }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('prompt.submit', ($, e) => { entered.push(e.text); return { text: e.text } })
  on('session.compact', ($, e) => ({ messages: e.messages }))
  on('classic.SessionStart', () => ({}))
  on('ui.log', ($, e) => { logs.push(e.text); return { value: undefined } })
  on('ui.status', () => ({ value: undefined }))
  on('agent.list', () => ({ value: [] }))
  on('ui.render', ($, e) => $.ui.resolve(e).Text({ children: [''] }))
  on('model.fork', () => {
    forks.push(forks.length)
    const value: ModelForkResult = { isAnswered: true, text: 'warm', usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 200000, cache_creation_input_tokens: 0 } }
    return { value }
  })
  return { forks, logs, entered, store }
}

describe('cache guard', () => {
  test('refuses a cold send once with the price, points to /handoff, then lets the resend through', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toMatch(/the prompt cache went cold 2h00m ago\. Sending this re-writes up to 200,502 tokens at \$20\.00\/MTok = \$4\.01/)
    expect(first.drop).toContain('/handoff')
    expect(first.drop).toContain('alone on its line')
    expect(first.drop).toContain('new session')
    expect(first.drop).toContain('no turn is sent to the model')
    expect(w.entered).toEqual([])
    const second = await $.prompt.submit(prompt('hi'))
    expect(second.drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
  })

  test('lets slash commands and warm sends through', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    expect((await $.prompt.submit(prompt('warm'))).drop).toBe(undefined)
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('/help'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['warm', '/help'])
  })

  test('warn mode sends at once and says the price', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on)
    await $.session.start(session)
    await $.command.run(run('cache-tax', 'guard warn'))
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    expect(w.entered).toEqual(['hi'])
    expect(w.logs.join('\n')).toMatch(/Sending anyway/)
  })

  test('the French messages are used when the language is fr', { options: { language: 'fr' } }, async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    const first = await $.prompt.submit(prompt('hi'))
    expect(first.drop).toMatch(/le cache de prompt est froid depuis 2 h 00/)
    expect(first.drop).toContain('4,01 $')
    expect(first.drop).toContain('seul sur sa ligne')
    expect(first.drop).toContain('nouvelle session')
    expect(first.drop).toContain('aucun tour envoyé au modèle')
  })
})

describe('French formats', () => {
  test('the /cache-tax card writes durations the French way', { options: { language: 'fr' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on)
    await $.session.start(session)
    const card = await $.command.run(run('cache-tax', ''))
    expect(card.text).toContain('6 h 00')
    expect(card.text).not.toMatch(/6h00m/)
  })
})

describe('keepwarm', () => {
  test('pings after 50 idle minutes, and never once it is switched off', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on)
    await $.session.start(session)
    await $.command.run(run('keepwarm', '90m'))
    await $.turn.complete(turn())
    await clock.advance(49 * MIN)
    expect(w.forks.length).toBe(0)
    await clock.advance(2 * MIN)
    expect(w.forks.length).toBe(1)
    await $.command.run(run('keepwarm', 'off'))
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(1)
  })

  test('no ping on a cold cache', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(2 * HOUR)
    await $.command.run(run('keepwarm', '6h'))
    await clock.advance(2 * HOUR)
    expect(w.forks.length).toBe(0)
  })

  test('a /keepwarm that another plugin already provides is reported', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { commands: ['keepwarm'] })
    await $.session.start(session)
    expect(w.logs.join('\n')).toMatch(/another plugin already provides \/keepwarm/)
  })
})

describe('band', () => {
  test('shows the main thread tokens and the state after a turn', async ($, on) => {
    mock.clock(on, { now: START })
    world(on)
    await $.session.start(session)
    const ui = await $.ui.mount({ plugin: 'desk-mods', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await $.turn.complete(turn())
    expect((await ui.find({ type: 'Text', text: /main thread: in/ }))?.text).toMatch(/cache read 200k/)
    expect((await ui.find({ type: 'Text', text: /cache warm/ }))).not.toBe(undefined)
    await ui.unmount()
  })
})
