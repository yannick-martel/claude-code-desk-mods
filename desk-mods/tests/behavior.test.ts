import { describe, expect, mock, test } from 'claude-code/testing'
import type { CommandRunInput, ModelForkResult, On, PromptSubmitInput, RenderPropsOf, TurnCompleteInput, TurnUsage } from 'claude-code'

// Boundary and behaviour tests that the first suites left open: the 50,000 token threshold, /keepwarm off, /clear,
// the automatic 3 hour window after a paid cold write, /handoff, the plugin-origin exemption, French token counts.

const MIN = 60 * 1000
const HOUR = 60 * MIN
const START = 1_000_000
const session = { surface: 'terminal' as const, isInteractive: true, cwd: '/work' }

const usage = (over: Partial<TurnUsage> = {}): TurnUsage => ({
  input_tokens: 2, output_tokens: 10, cache_read_input_tokens: 200000, cache_creation_input_tokens: 0, model: 'claude-fable-5-1', ...over,
})
type AnsweredTurn = Exclude<TurnCompleteInput, { reason: 'refusal' }>
let turns = 0
const turn = (over: Partial<AnsweredTurn> = {}): TurnCompleteInput => ({
  answer: 'ok', durationMs: 1000, isAborted: false, turnId: 'b' + ++turns, reason: 'answer', usage: usage(), ...over,
})
const run = (command: 'keepwarm' | 'cache-tax', args: string): CommandRunInput => ({
  command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
})
const prompt = (text: string, origin: PromptSubmitInput['origin'] = { kind: 'composer' }): PromptSubmitInput => ({ text, wait: false, origin })
const bandProps: RenderPropsOf['AbovePrompt'] = {
  hasSurvey: false, isWorking: false, isCollapsed: false, maxRows: 10, bodyColumns: 75,
  scroll: { offset: 0, bodyRows: 10 }, view: {},
}

type Seen = { forks: number; logs: string[]; entered: string[]; completes: Array<{ model: string; prompt: string }>; copied: string[] }

function world(on: On, opts: { messages?: Array<{ role: 'user' | 'assistant'; text: string; toolUses: never[] }>; completeFails?: boolean; clipboard?: boolean } = {}): Seen {
  const store = new Map<string, unknown>()
  const seen: Seen = { forks: 0, logs: [], entered: [], completes: [], copied: [] }
  on('store.get', ($, e) => ({ value: store.get(e.key) }))
  on('store.set', ($, e) => { store.set(e.key, e.value); return { value: undefined } })
  on('store.delete', ($, e) => { store.delete(e.key); return { value: undefined } })
  on('store.keys', () => ({ value: [...store.keys()] }))
  on('env.get', () => ({ value: undefined }))
  on('config.list', () => ({ value: [{ key: 'theme', label: 'Theme', kind: 'choice', value: 'dark', provider: { plugin: 'engine', tier: 'core' }, isLocked: false }] }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'S1' }))
  on('session.model', () => ({ value: 'claude-fable-5-1' }))
  on('session.usage', () => ({ value: { startedAt: START, context: { window: 1000000, tokens: undefined }, rateLimits: [] } }))
  on('session.surfaces', () => ({ value: ['terminal'] as never }))
  on('session.messages', () => ({ value: (opts.messages ?? []) as never }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: [] }))
  on('turn.complete', ($, e) => ({ text: e.answer }))
  on('prompt.submit', ($, e) => { seen.entered.push(e.text); return { text: e.text } })
  on('session.compact', ($, e) => ({ messages: e.messages }))
  on('classic.SessionStart', () => ({}))
  on('ui.log', ($, e) => { seen.logs.push(e.text); return { value: undefined } })
  on('ui.status', () => ({ value: undefined }))
  on('agent.list', () => ({ value: [] }))
  on('ui.copy', ($, e) => { seen.copied.push(e.text); return { value: opts.clipboard === false ? { isCopied: false, reason: 'no-clipboard' } : { isCopied: true } } as never })
  on('model.complete', (_$, e) => {
    seen.completes.push({ model: e.model, prompt: typeof e.prompt === 'string' ? e.prompt : '' })
    if (opts.completeFails) throw new Error('model blocked')
    return { value: { isAnswered: true, text: 'THE NOTE', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } as never
  })
  on('ui.render', ($, e) => $.ui.resolve(e).Text({ children: [''] }))
  on('model.fork', () => {
    seen.forks++
    const value: ModelForkResult = { isAnswered: true, text: 'warm', usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 200000, cache_creation_input_tokens: 0 } }
    return { value }
  })
  return seen
}

// A turn that leaves the context at exactly `tokens` (input 2 + read + write 0).
const turnWith = (tokens: number) => turn({ usage: usage({ input_tokens: 2, cache_read_input_tokens: tokens - 2 }) })

describe('threshold', () => {
  test('49,999 tokens of cold context go through, 50,000 are held', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on)
    await $.session.start(session)
    await $.turn.complete(turnWith(49_999))
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    await $.turn.complete(turnWith(50_000))
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold/)
  })

  test('59 minutes is still warm, 61 minutes is cold', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(59 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
    await $.turn.complete(turn())
    await clock.advance(61 * MIN)
    expect((await $.prompt.submit(prompt('hi'))).drop).toMatch(/went cold/)
  })

  test('a message sent by another plugin is never held', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    expect((await $.prompt.submit(prompt('hi', { kind: 'plugin', name: 'other' } as never))).drop).toBe(undefined)
  })
})

describe('keepwarm window', () => {
  test('/keepwarm off really stops the pings of a 6 hour window', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on)
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(51 * MIN)
    expect(w.forks).toBe(1)
    await $.command.run(run('keepwarm', 'off'))
    await clock.advance(3 * HOUR)
    expect(w.forks).toBe(1)
  })

  test('without off, the same window keeps pinging', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on)
    await $.session.start(session)
    await $.command.run(run('keepwarm', '6h'))
    await $.turn.complete(turn())
    await clock.advance(51 * MIN)
    await clock.advance(51 * MIN)
    expect(w.forks).toBe(2)
  })

  test('a paid cold write opens a 3 hour window by itself', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    const w = world(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.prompt.submit(prompt('hi'))
    await $.prompt.submit(prompt('hi'))
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 0, cache_creation_input_tokens: 200000 }) }))
    expect((await $.command.run(run('keepwarm', 'status'))).text).toMatch(/keepwarm 2h5\dm left|keepwarm 3h00m left/)
    await clock.advance(51 * MIN)
    expect(w.forks).toBe(1)
  })

  test('/clear forgets the context: the next send is not held', async ($, on) => {
    const clock = mock.clock(on, { now: START })
    world(on)
    await $.session.start(session)
    await $.turn.complete(turn())
    await clock.advance(3 * HOUR)
    await $.classic.SessionStart({ source: 'clear' })
    expect((await $.prompt.submit(prompt('hi'))).drop).toBe(undefined)
  })
})

describe('/handoff', () => {
  const msg = (role: 'user' | 'assistant', text: string) => ({ role, text, toolUses: [] as never[] })

  test('only messages with text are summarized, by Haiku, and the note is copied', async ($, on) => {
    mock.clock(on, { now: START })
    const messages = [msg('user', 'fix the login bug'), msg('assistant', 'done, tests pass'), ...Array.from({ length: 100 }, () => msg('assistant', ''))]
    const w = world(on, { messages })
    await $.session.start(session)
    const out = await $.command.run({ command: 'handoff', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as never)
    expect(w.completes.length).toBe(1)
    expect(w.completes[0]?.model).toBe('haiku')
    expect(w.completes[0]?.prompt).toContain('fix the login bug')
    expect(w.completes[0]?.prompt).toContain('done, tests pass')
    expect(w.copied).toEqual(['THE NOTE'])
    expect(out.text).toContain('/clear')
  })

  test('the excerpt sent to Haiku is capped near 60,000 characters', async ($, on) => {
    mock.clock(on, { now: START })
    const messages = Array.from({ length: 90 }, (_, i) => msg('user', ('x' + i).padEnd(900, 'y')))
    const w = world(on, { messages })
    await $.session.start(session)
    await $.command.run({ command: 'handoff', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as never)
    const sent = w.completes[0]?.prompt ?? ''
    expect(sent.length).toBeGreaterThan(40_000)
    expect(sent.length).toBeLessThan(62_000)
  })

  test('nothing to summarize is said plainly', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { messages: [] })
    await $.session.start(session)
    const cmd = { command: 'handoff', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as never
    expect((await $.command.run(cmd)).text).toMatch(/nothing to summarize/)
  })

  test('without a clipboard the note is printed in the answer', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { messages: [msg('user', 'hello')], clipboard: false })
    await $.session.start(session)
    const out = await $.command.run({ command: 'handoff', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as never)
    expect(out.text).toContain('THE NOTE')
    expect(out.text).toMatch(/Clipboard unavailable/)
  })
})

describe('French token counts', () => {
  test('the band writes 1,5 M, not 1.5M, in French', { options: { language: 'fr' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on)
    await $.session.start(session)
    const ui = await $.ui.mount({ plugin: 'desk-mods', surface: 'terminal', component: 'AbovePrompt', props: bandProps })
    await $.turn.complete(turn({ usage: usage({ cache_read_input_tokens: 1_500_000 }) }))
    const line = await ui.find({ type: 'Text', text: /fil principal/ })
    expect(line?.text).toMatch(/1,5 M/)
    await ui.unmount()
  })
})
