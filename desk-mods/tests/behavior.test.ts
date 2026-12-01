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

type Seen = { forks: number; logs: string[]; entered: string[]; completes: Array<{ model: string; prompt: string; maxTokens?: number }>; copied: string[] }

function world(on: On, opts: { messages?: Array<{ role: 'user' | 'assistant'; text: string; toolUses: never[] }>; completeFails?: boolean; clipboard?: boolean; noteText?: string; outTokens?: number } = {}): Seen {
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
    seen.completes.push({ model: e.model, prompt: typeof e.prompt === 'string' ? e.prompt : '', maxTokens: e.maxTokens })
    if (opts.completeFails) throw new Error('model blocked')
    return { value: { isAnswered: true, text: opts.noteText ?? 'THE NOTE', usage: { input_tokens: 1, output_tokens: opts.outTokens ?? 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } as never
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
    const empty = Array.from({ length: 250 }, () => msg('user', ''))
    const messages = [msg('user', 'fix the login bug'), ...empty.slice(0, 125), msg('assistant', 'done, tests pass'), ...empty.slice(125)]
    const w = world(on, { messages })
    await $.session.start(session)
    const out = await $.command.run({ command: 'handoff', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as never)
    expect(w.completes.length).toBe(1)
    expect(w.completes[0]?.model).toBe('haiku')
    expect(w.completes[0]?.prompt).toContain('fix the login bug')
    expect(w.completes[0]?.prompt).toContain('done, tests pass')
    const sent = w.completes[0]?.prompt ?? ''
    expect(bodyOf(sent)).not.toContain('[…]')
    expect(sent).not.toContain(String.fromCharCode(10).repeat(3))
    expect(w.copied).toEqual(['THE NOTE'])
    expect(out.text).toContain('/clear')
    expect(out.text).toContain('Open a new session')
  })

  const handoffCmd = { command: 'handoff', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } } as never
  const NLC = String.fromCharCode(10)
  const GAP = '[…]'
  const bodyOf = (p: string | undefined) => (p ?? '').split('No preamble.')[1] ?? ''
  const toolRow = (tool: string, input: Record<string, unknown>, text: string, isError?: true) => ({ tool, input, text, isError, tool_use_id: 'x' })

  test('the excerpt sent to Haiku is capped near 150,000 characters', async ($, on) => {
    mock.clock(on, { now: START })
    const messages = Array.from({ length: 200 }, (_, i) => msg('user', ('x' + i).padEnd(1500, 'y')))
    const w = world(on, { messages })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const sent = w.completes[0]?.prompt ?? ''
    expect(sent.length).toBeGreaterThan(140_000)
    expect(sent.length).toBeLessThan(158_000)
    expect(w.completes[0]?.maxTokens).toBe(16000)
    expect(bodyOf(sent)).toContain(GAP)
    expect(bodyOf(sent)).toContain('User: x0yy')
  })

  test('the count limit binds: 250 short messages keep the last 200, plus the first two with a gap marker', async ($, on) => {
    mock.clock(on, { now: START })
    const messages = Array.from({ length: 250 }, (_, i) => msg('user', `K${String(i).padStart(3, '0')} short`))
    const w = world(on, { messages })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const p = w.completes[0]?.prompt
    for (const k of ['K050', 'K249', 'K000', 'K001']) expect(p).toContain(k)
    for (const k of ['K049', 'K002']) expect(p).not.toContain(k)
    expect(bodyOf(p)).toContain(GAP)
  })

  test('a short conversation has no gap marker', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { messages: [msg('user', 'D000 a'), msg('user', 'D001 b')] })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    expect(bodyOf(w.completes[0]?.prompt)).not.toContain(GAP)
  })

  test('201 rows: the row that falls out comes back once, with the marker', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { messages: Array.from({ length: 201 }, (_, i) => msg('user', `D${String(i).padStart(3, '0')} x`)) })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const p = w.completes[0]?.prompt ?? ''
    expect(p.split('D000').length - 1).toBe(1)
    expect(p.split('D001').length - 1).toBe(1)
    expect(p).toContain('D200')
    expect(bodyOf(p)).toContain(GAP)
  })

  test('the character cap keeps the end of a long conversation, and the head is still kept', async ($, on) => {
    mock.clock(on, { now: START })
    const messages = Array.from({ length: 250 }, (_, i) => msg('user', `M${String(i).padStart(3, '0')}`.padEnd(3000, 'y')))
    const w = world(on, { messages })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const p = w.completes[0]?.prompt ?? ''
    expect(p).toContain('M249')
    expect(p).toContain('M000')
    expect(p).not.toContain('M100')
    expect(p).not.toContain('M002')
  })

  test('the head is kept even when the first row repeats a later one, and it is bounded', async ($, on) => {
    mock.clock(on, { now: START })
    const msgs = Array.from({ length: 250 }, (_, i) => msg('user', i === 0 || i === 50 ? 'continue' : `E${String(i).padStart(3, '0')}`))
    const w = world(on, { messages: msgs })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const body = bodyOf(w.completes[0]?.prompt)
    expect(body.indexOf('continue')).toBeGreaterThan(-1)
    expect(body.indexOf('continue')).toBeLessThan(body.indexOf(GAP))
  })

  test('the head rows are bounded even when the first row holds hundreds of tool calls', async ($, on) => {
    mock.clock(on, { now: START })
    const big = { role: 'assistant' as const, text: '', toolUses: Array.from({ length: 400 }, () => toolRow('Bash', { command: 'c'.repeat(100) }, 'r'.repeat(100))) as never[] }
    const w = world(on, { messages: [big, ...Array.from({ length: 250 }, (_, i) => msg('user', `F${i}`))] })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    expect((w.completes[0]?.prompt ?? '').length).toBeLessThan(12_000)
  })

  test('a message is cut at exactly 2500 characters', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { messages: [msg('user', 'z'.repeat(3000))] })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const lines = (w.completes[0]?.prompt ?? '').split(NLC)
    expect(lines.some(l => l === 'User: ' + 'z'.repeat(2500))).toBe(true)
  })

  test('tool calls and their results go into the excerpt, errors marked, long results clipped', async ($, on) => {
    mock.clock(on, { now: START })
    const messages = [
      msg('user', 'run the tests'),
      { role: 'assistant' as const, text: '', toolUses: [toolRow('Bash', { command: 'claude plugin test' }, '45 pass 0 fail'), toolRow('Read', { file_path: 'a.ts' }, 'boom', true), toolRow('Bash', { command: 'long' }, 'r'.repeat(900))] as never[] },
    ]
    const w = world(on, { messages })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const p = w.completes[0]?.prompt ?? ''
    expect(p).toContain('[Bash] claude plugin test -> 45 pass 0 fail')
    expect(p).toContain('[Read] a.ts -> ERROR boom')
    expect(p).toContain('[Bash] long -> ' + 'r'.repeat(300) + '…')
    expect(p).not.toContain('r'.repeat(301))
  })

  test('a tool command and result that span lines become one line each; the argument is cut at 200', async ($, on) => {
    mock.clock(on, { now: START })
    const tool = toolRow('Bash', { command: 'a' + NLC + NLC + '   b' + 'c'.repeat(400) }, 'x' + NLC + 'y  z')
    const w = world(on, { messages: [{ role: 'assistant' as const, text: '', toolUses: [tool] as never[] }] })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const line = (w.completes[0]?.prompt ?? '').split(NLC).find(l => l.startsWith('[Bash]')) ?? ''
    expect(line).toBe('[Bash] a b' + 'c'.repeat(197) + '… -> x y z')
  })

  test('a circular tool input does not break the command', async ($, on) => {
    mock.clock(on, { now: START })
    const circ: Record<string, unknown> = {}
    circ.self = circ
    const w = world(on, { messages: [{ role: 'assistant' as const, text: '', toolUses: [toolRow('Weird', circ, 'ok')] as never[] }] })
    await $.session.start(session)
    const out = await $.command.run(handoffCmd)
    expect(w.completes.length).toBe(1)
    expect(out.text).toContain('/clear')
  })

  test('a cut never leaves half of an emoji', async ($, on) => {
    mock.clock(on, { now: START })
    const emoji = String.fromCodePoint(0x1f600)
    const w = world(on, { messages: [msg('user', 'a'.repeat(2499) + emoji + 'tail')] })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const p = w.completes[0]?.prompt ?? ''
    for (let i = 0; i < p.length; i++) {
      const c = p.charCodeAt(i)
      if (c >= 0xd800 && c <= 0xdbff) { expect(p.charCodeAt(i + 1) >= 0xdc00 && p.charCodeAt(i + 1) <= 0xdfff).toBe(true); i++ } else expect(c >= 0xdc00 && c <= 0xdfff).toBe(false)
    }
  })

  test('a cut by characters alone brings back only the rows it left out, never twice', async ($, on) => {
    mock.clock(on, { now: START })
    const rows = Array.from({ length: 101 }, (_, i) => msg('user', 'y'.repeat(1490) + 'T' + String(i).padStart(3, '0')))
    const w = world(on, { messages: rows })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const body = bodyOf(w.completes[0]?.prompt)
    expect(body.split('T000').length - 1).toBe(1)
    expect(body.split('T001').length - 1).toBe(1)
    expect(body.split('T100').length - 1).toBe(1)
    expect(body).toContain(GAP)
  })

  test('a null entry in toolUses is skipped', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { messages: [{ role: 'assistant' as const, text: '', toolUses: [null, toolRow('Bash', { command: 'ls' }, 'a.ts')] as never[] }] })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    expect(w.completes[0]?.prompt).toContain('[Bash] ls -> a.ts')
  })

  test('a cut at the end never leaves half of an emoji', async ($, on) => {
    mock.clock(on, { now: START })
    const emoji = String.fromCodePoint(0x1f600)
    const first = 'y'.repeat(647) + emoji + 'y'.repeat(1400 - 649)
    const rows = Array.from({ length: 107 }, (_, i) => msg('user', i === 0 ? first : 'y'.repeat(1400)))
    const w = world(on, { messages: rows })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const p = w.completes[0]?.prompt ?? ''
    for (let i = 0; i < p.length; i++) {
      const c = p.charCodeAt(i)
      if (c >= 0xd800 && c <= 0xdbff) { expect(p.charCodeAt(i + 1) >= 0xdc00 && p.charCodeAt(i + 1) <= 0xdfff).toBe(true); i++ } else expect(c >= 0xdc00 && c <= 0xdfff).toBe(false)
    }
  })

  test('a cut by characters that lands in the first row keeps the marker', async ($, on) => {
    mock.clock(on, { now: START })
    const rows = Array.from({ length: 107 }, () => msg('user', 'y'.repeat(1400)))
    const w = world(on, { messages: rows })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    expect(bodyOf(w.completes[0]?.prompt)).toContain(GAP)
  })

  test('a row that ends exactly where the cut starts is brought back', async ($, on) => {
    mock.clock(on, { now: START })
    // 99 rows of 1506 characters with their separators, then one of 2214: the cut falls on 1506, the end of row 0.
    const rows = [...Array.from({ length: 99 }, (_, i) => msg('user', 'y'.repeat(1496) + 'T' + String(i).padStart(3, '0'))), msg('user', 'y'.repeat(2208))]
    const w = world(on, { messages: rows })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    expect(bodyOf(w.completes[0]?.prompt).split('T000').length - 1).toBe(1)
  })

  test('a row the cut lands inside is not also brought back whole', async ($, on) => {
    mock.clock(on, { now: START })
    // The cut falls on 3012, two characters before the end of row 1, which is the second row.
    const rows = [msg('user', 'y'.repeat(1500)), msg('user', 'y'.repeat(1499) + 'Q'), ...Array.from({ length: 98 }, () => msg('user', 'y'.repeat(1500))), msg('user', 'y'.repeat(2206))]
    const w = world(on, { messages: rows })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    expect(bodyOf(w.completes[0]?.prompt).split('Q').length - 1).toBe(1)
  })

  test('the prompt tells Haiku the length target, the tool lines and the gap marker', async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { messages: [msg('user', 'hi')] })
    await $.session.start(session)
    await $.command.run(handoffCmd)
    const p = w.completes[0]?.prompt ?? ''
    expect(p).toContain('1500 to 3500 words')
    expect(p).toContain('like [Bash]')
    expect(p).toContain('marks omitted ones')
  })

  test('15679 output tokens is fine', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { messages: [msg('user', 'hello')], noteText: 'x'.repeat(2000), outTokens: 15679 })
    await $.session.start(session)
    expect((await $.command.run(handoffCmd)).text).not.toMatch(/Warning/)
  })

  test('15680 output tokens is flagged', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { messages: [msg('user', 'hello')], noteText: 'x'.repeat(2000), outTokens: 15680 })
    await $.session.start(session)
    const text = (await $.command.run(handoffCmd)).text
    expect(text).toMatch(/Warning: the note used 15680 of 16000 output tokens/)
    expect(text).not.toMatch(/hit the/)
  })

  test('a note under 600 characters is flagged, trimmed first', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { messages: [msg('user', 'hello')], noteText: ' ' + 'x'.repeat(598) + ' ', outTokens: 5 })
    await $.session.start(session)
    expect((await $.command.run(handoffCmd)).text).toMatch(/only 598 characters, too short/)
  })

  test('a 600 character note gets no warning', async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { messages: [msg('user', 'hello')], noteText: 'x'.repeat(600), outTokens: 200 })
    await $.session.start(session)
    expect((await $.command.run(handoffCmd)).text).not.toMatch(/Warning/)
  })

  test('French: the short and cap warnings agree and the prompt is French', { options: { language: 'fr' } }, async ($, on) => {
    mock.clock(on, { now: START })
    const w = world(on, { messages: [msg('user', 'hi')], noteText: 'x'.repeat(2000), outTokens: 15800 })
    await $.session.start(session)
    expect((await $.command.run(handoffCmd)).text).toContain('la note a utilisé 15800 jetons de sortie sur 16000')
    expect(w.completes[0]?.prompt).toContain('1500 à 3500 mots')
  })

  test('French: a tiny note is too short, feminine', { options: { language: 'fr' } }, async ($, on) => {
    mock.clock(on, { now: START })
    world(on, { messages: [msg('user', 'hi')], noteText: 'tiny', outTokens: 5 })
    await $.session.start(session)
    expect((await $.command.run(handoffCmd)).text).toMatch(/trop courte/)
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
