import type { EngineInterface, Register } from 'claude-code'
import { agentsLine } from './agents'
import { fmtMoney, makeT, pickLang } from './i18n'
import type { Lang, T } from './i18n'
import type { Options } from './shared'

// Language of this module's texts; set once at register time.
let t: T = makeT('en')
let lang: Lang = 'en'
const num = (n: number): string => n.toLocaleString(lang === 'fr' ? 'fr-CA' : 'en-US')

const TTL_MS = 60 * 60 * 1000
const PING_AFTER_MS = 50 * 60 * 1000
const MIN_PING_MS = 60 * 1000
const AUTO_WARM_MS = 3 * 60 * 60 * 1000
const DEFAULT_WINDOW_MS = 6 * 60 * 60 * 1000
const BIG_TOKENS = 50000
const PING_PROMPT = 'Reply with the single word: warm'
const KEY_DEADLINE = 'deadline'
const KEY_EVERY = 'every'
const KEY_GUARD = 'guard'
const KEY_ALWAYS = 'always'

// $ per million tokens, [cache read, 1h cache write, output], list prices September 2026.
// Longer family names first: a model id matches the first row it contains.
const PRICES: Array<[string, number, number, number]> = [
  ['fable-5-1', 0.25, 20, 50],
  ['fable-5', 1, 20, 50],
  ['opus-5', 0.5, 10, 25],
  ['opus-4', 0.5, 10, 25],
  ['sonnet-5', 0.2, 4, 10],
  ['sonnet', 0.3, 6, 15],
  ['haiku', 0.1, 2, 5],
]

type PingRecord = { at: number; read: number; write: number; usd: number | null; warm: boolean }
type Miss = { at: number; tokens: number; usd: number | null }
type GuardMode = 'refuse' | 'warn'

export type State = {
  hasBand: boolean
  tokIn: number
  tokRead: number
  tokOut: number
  sid: string
  deadline: number
  every: number
  always: boolean
  lastRequestAt: number
  lastModel: string | null
  ctx: number
  compacted: boolean
  guard: GuardMode
  ackedAt: number
  coldWritePending: boolean
  misses: Miss[]
  pending: { cancel: () => void } | null
  last: PingRecord | null
  stopped: string | null
}

function priceOf(model: string | null): [number, number, number] | null {
  const m = (model ?? '').toLowerCase().replace(/[\s.]+/g, '-')
  for (const [family, read, write, output] of PRICES) if (m.includes(family)) return [read, write, output]
  return null
}

export function parseDuration(text: string): number | null {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?$/.exec(text.trim())
  if (!m || (m[1] === undefined && m[2] === undefined)) return null
  return (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 * 1000
}

export function fmtDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60000))
  const h = Math.floor(total / 60)
  const m = total % 60
  if (lang === 'fr') {
    if (h >= 48) return `${Math.floor(h / 24)} j ${h % 24} h`
    return h > 0 ? `${h} h ${String(m).padStart(2, '0')}` : `${m} min`
  }
  if (h >= 48) return `${Math.floor(h / 24)}d ${h % 24}h`
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`
}

function fmtUsd(usd: number | null): string {
  return usd == null ? t('na') : fmtMoney(lang, usd)
}

function fmtTok(n: number): string {
  const dec = lang === 'fr' ? ',' : '.'
  return n >= 1e6 ? (n / 1e6).toFixed(1).replace('.', dec) + (lang === 'fr' ? ' M' : 'M') : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n)
}

function coldUsd(s: State): number | null {
  const price = priceOf(s.lastModel)
  return price ? s.ctx * price[1] / 1e6 : null
}

function warmUsd(s: State): number | null {
  const price = priceOf(s.lastModel)
  return price ? s.ctx * price[0] / 1e6 : null
}

/** Everything a fork bills: the cache read, any cache write, uncached input at the base rate (half the 1h write rate), and the output. */
function pingUsd(u: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }, price: [number, number, number]): number {
  return (u.cache_read_input_tokens * price[0] + u.cache_creation_input_tokens * price[1] + u.input_tokens * price[1] / 2 + u.output_tokens * price[2]) / 1e6
}

/** The read-only upper bound: pings at the cache-read rate that cost as much as one cold write of the same context. */
function breakEvenPings(s: State): number | null {
  const price = priceOf(s.lastModel)
  if (!price || s.ctx <= 0) return null
  return Math.floor(price[1] / price[0])
}

function isCold(s: State, now: number): boolean {
  return s.lastRequestAt > 0 && !s.compacted && now - s.lastRequestAt >= TTL_MS
}

function guardText(s: State, now: number): string {
  const price = priceOf(s.lastModel)
  const rate = price ? `${fmtMoney(lang, price[1])}/MTok` : t('guard.rate')
  const warm = warmUsd(s)
  return t('guard.cold', {
    ago: fmtDuration(now - s.lastRequestAt - TTL_MS),
    tokens: num(s.ctx),
    rate,
    cold: fmtUsd(coldUsd(s)),
    warm: warm == null ? '' : t('guard.warm', { warm: fmtUsd(warm) }),
  })
}

export type ResumeFields = {
  source: string
  model?: string
  context_tokens?: number
  seconds_since_last_response?: number
  prompt_cache_likely_expired?: boolean
  estimated_cache_write_usd?: number
}

/** /clear starts a new conversation in the same process; nothing priced before it still exists. */
export function resetForClear(s: State) {
  s.ctx = 0
  s.tokIn = 0
  s.tokRead = 0
  s.tokOut = 0
  s.lastRequestAt = 0
  s.compacted = false
  s.ackedAt = 0
  s.coldWritePending = false
  s.misses = []
  disarm(s)
}

/** Applies a resumed session's fields to the state; returns the line to log, if any. */
export function seedFromResume(s: State, e: ResumeFields, now: number): string | null {
  if (e.source !== 'resume' && e.source !== 'fork') return null
  if (typeof e.context_tokens === 'number' && e.context_tokens > 0) s.ctx = e.context_tokens
  if (typeof e.seconds_since_last_response === 'number') s.lastRequestAt = now - e.seconds_since_last_response * 1000
  if (typeof e.model === 'string') s.lastModel = e.model
  s.compacted = false
  if (e.prompt_cache_likely_expired !== true || s.ctx < BIG_TOKENS) return null
  const usd = typeof e.estimated_cache_write_usd === 'number' ? fmtUsd(e.estimated_cache_write_usd) : fmtUsd(coldUsd(s))
  return t('resume.cold', { tokens: num(s.ctx), usd })
}

function statusText(s: State, now: number): string | undefined {
  if (s.stopped) return t('kw.stopped', { why: s.stopped })
  if (!s.deadline) return undefined
  const pingText = s.last ? t('kw.lastPing', { tokens: fmtTok(s.last.read), usd: fmtUsd(s.last.usd) }) : ''
  const nextText = !s.lastRequestAt ? t('kw.waitFirst')
    : s.compacted ? t('kw.waitCompact')
    : isCold(s, now) ? t('kw.coldNow', { every: fmtDuration(s.every) })
    : t('kw.pingIn', { t: fmtDuration(s.lastRequestAt + s.every - now) })
  return `${t('kw.left', { left: fmtDuration(s.deadline - now) })}${nextText}${pingText}`
}

function updateStatus($: EngineInterface, s: State, now: number) {
  if (s.hasBand) $.ui.invalidate('ui.render')
  else $.ui.status(statusText(s, now))
}

function disarm(s: State) {
  if (s.pending) s.pending.cancel()
  s.pending = null
}

// The window and its ping period belong to the session that armed them, so a
// second session, or one resumed from another transcript, never inherits them
// and cannot turn them off. The always switch and the guard mode stay global.
function deadlineKey(s: State): string {
  return `${KEY_DEADLINE}:${s.sid}`
}

function everyKey(s: State): string {
  return `${KEY_EVERY}:${s.sid}`
}

/** Clears this session's own dead window and the bare keys a store written before 2.1.1 still holds. Other sessions' keys are never touched: a read followed by a delete cannot be made atomic against their renewal. */
async function prune($: EngineInterface, s: State, now: number) {
  for (const key of [KEY_DEADLINE, deadlineKey(s)]) {
    const deadline = await $.store.get(key)
    if (deadline === undefined) continue
    if (typeof deadline === 'number' && deadline > now) continue
    await $.store.delete(key)
    await $.store.delete(KEY_EVERY + key.slice(KEY_DEADLINE.length))
  }
}

async function stop($: EngineInterface, s: State, why: string | null, forgetAlways = false) {
  s.deadline = 0
  s.every = PING_AFTER_MS
  s.stopped = why
  disarm(s)
  await $.store.delete(deadlineKey(s))
  await $.store.delete(everyKey(s))
  if (forgetAlways) {
    s.always = false
    await $.store.delete(KEY_ALWAYS)
  }
  updateStatus($, s, await $.clock.now())
}

async function arm($: EngineInterface, s: State) {
  disarm(s)
  if (!s.deadline) return
  const now = await $.clock.now()
  if (now >= s.deadline) return stop($, s, null)
  // A cold window still needs expiry cleanup, but must not send a model request.
  if (s.lastRequestAt && !s.compacted && !isCold(s, now)) {
    const untilCold = s.lastRequestAt + TTL_MS - now
    const delay = Math.min(s.deadline - now, untilCold, Math.max(1000, s.lastRequestAt + s.every - now))
    s.pending = $.clock.after(delay, () => { void ping($, s) })
  } else {
    s.pending = $.clock.after(s.deadline - now, () => { void arm($, s) })
  }
  updateStatus($, s, now)
}

async function ping($: EngineInterface, s: State) {
  s.pending = null
  if (!s.deadline) return
  const now = await $.clock.now()
  if (now >= s.deadline) return arm($, s)
  // A turn in the meantime re-armed the timer; this callback is stale.
  if (isCold(s, now)) return arm($, s)
  if (now - s.lastRequestAt < s.every - 1000) return
  let reply
  try {
    reply = await $.model.fork({ prompt: PING_PROMPT })
  } catch (err) {
    return stop($, s, t('kw.fail', { why: err instanceof Error ? err.message : String(err) }))
  }
  if (reply === null) return stop($, s, t('kw.noSend'))
  if (reply.isAnswered === false) {
    const reason = reply.reason === 'nothing-to-fork' ? t('kw.nothing')
      : reply.reason === 'api-error' ? t('kw.apiFail', { status: reply.status === null ? '' : ` (${reply.status})` })
      : reply.reason === 'aborted' ? t('kw.aborted')
      : t('kw.noText')
    return stop($, s, reason)
  }
  const u = reply.usage
  const price = priceOf(s.lastModel)
  // A warm ping reads the prefix and writes only its own message; a write of a tenth of the read or more means the prefix broke.
  const warm = u.cache_read_input_tokens > 0 && u.cache_creation_input_tokens < 0.1 * u.cache_read_input_tokens
  const usd = price ? pingUsd(u, price) : null
  s.last = { at: now, read: u.cache_read_input_tokens, write: u.cache_creation_input_tokens, usd, warm }
  if (!warm) return stop($, s, t('kw.gone', { read: fmtTok(u.cache_read_input_tokens), write: fmtTok(u.cache_creation_input_tokens), usd: fmtUsd(usd) }))
  s.lastRequestAt = now
  await arm($, s)
}

/** The reply to an arming command; on a cold cache it says when the first ping can come. */
function armedText(s: State, now: number, windowMs: number): string {
  if (isCold(s, now)) return t('kw.armedCold', { window: fmtDuration(windowMs), every: fmtDuration(s.every) })
  return t('kw.armed', { window: fmtDuration(windowMs), every: fmtDuration(s.every) })
}

async function startWindow($: EngineInterface, s: State, windowMs: number, every: number) {
  const now = await $.clock.now()
  s.every = every
  if (every === PING_AFTER_MS) await $.store.delete(everyKey(s))
  else await $.store.set(everyKey(s), every)
  s.deadline = now + windowMs
  s.stopped = null
  await $.store.set(deadlineKey(s), s.deadline)
  await arm($, s)
}

function card(s: State, now: number): string {
  const lines: string[] = []
  lines.push(`${s.lastModel ?? t('card.noModel')}`)
  if (s.compacted) lines.push(t('card.compacted'))
  else if (!s.lastRequestAt) lines.push(t('card.noReq'))
  else if (isCold(s, now)) lines.push(t('card.cold', { ago: fmtDuration(now - s.lastRequestAt) }))
  else lines.push(t('card.warm', { left: fmtDuration(s.lastRequestAt + TTL_MS - now) }))
  lines.push(t('card.ctx', { tokens: num(s.ctx) }))
  lines.push(t('card.cost', { cold: fmtUsd(coldUsd(s)), warm: fmtUsd(warmUsd(s)) }))
  const always = s.always ? t('card.always') : ''
  const idle = s.always ? t('card.idleAlways') : t('card.idle')
  const kwLine = s.deadline ? t('card.on') + (statusText(s, now) ?? '').replace(/^keepwarm\s*:?\s*/, '') + always
    : s.stopped ? t('card.stopped', { why: s.stopped, always })
    : idle
  lines.push(`keepwarm    ${kwLine}`)
  const pings = breakEvenPings(s)
  if (pings != null) lines.push(t('card.breakeven', { n: pings, idle: fmtDuration(pings * s.every), every: fmtDuration(s.every) }))
  lines.push(s.guard === 'refuse' ? t('card.guardRefuse') : t('card.guardWarn'))
  const paid = s.misses.reduce((a, m) => a + (m.usd ?? 0), 0)
  lines.push(t('card.paid', { n: s.misses.length, usd: fmtUsd(paid) }))
  return lines.join('\n')
}

export function freshState(): State {
  return {
    hasBand: false, tokIn: 0, tokRead: 0, tokOut: 0, sid: '', deadline: 0, every: PING_AFTER_MS, always: false, lastRequestAt: 0, lastModel: null, ctx: 0, compacted: false,
    guard: 'refuse', ackedAt: 0, coldWritePending: false, misses: [], pending: null, last: null, stopped: null,
  }
}

const s = freshState()
let light = false
let bandTimer: { cancel: () => void } | null = null
let noColor = false

export async function startCache($: EngineInterface) {
  s.hasBand = true
  // The band is a cached render: without this tick it freezes while the person is away, exactly when the cache goes cold.
  const tick = () => { $.ui.invalidate('ui.render'); bandTimer = $.clock.after(60000, tick) }
  if (bandTimer) bandTimer.cancel()
  bandTimer = $.clock.after(60000, tick)
  if (s.hasBand) {
    const theme = (await $.config.list()).find(row => row.key === 'theme')?.value
    light = typeof theme === 'string' && theme.startsWith('light')
    noColor = Boolean(await $.env.get('NO_COLOR'))
    $.ui.status(undefined)
  }
  s.sid = await $.session.id()
  const now = await $.clock.now()
  await prune($, s, now)
  const saved = await $.store.get(deadlineKey(s))
  const savedEvery = await $.store.get(everyKey(s))
  const savedGuard = await $.store.get(KEY_GUARD)
  s.deadline = typeof saved === 'number' && saved > now ? saved : 0
  s.every = typeof savedEvery === 'number' && savedEvery >= MIN_PING_MS ? savedEvery : PING_AFTER_MS
  s.guard = savedGuard === 'warn' ? 'warn' : 'refuse'
  s.always = (await $.store.get(KEY_ALWAYS)) === true
  // Always means a fresh default window every session, whatever the last one left behind.
  if (s.always) await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
  const usage = await $.session.usage()
  if (usage.context.tokens) s.ctx = usage.context.tokens
  // Look before registering our own commands: a /keepwarm already there belongs to another plugin.
  const before = await $.command.list()
  if (before.some(c => c.name === 'keepwarm')) $.ui.log(t('dup.mod'))
  await $.command.register({
    name: 'keepwarm',
    description: t('cmd.keepwarm'),
    argumentHint: '[6h | always | off | status]',
    immediate: true,
  })
  await $.command.register({
    name: 'cache-tax',
    description: t('cmd.cache'),
    argumentHint: '[status | guard warn | guard refuse]',
    immediate: true,
  })
  await $.command.register({
    name: 'handoff',
    description: t('cmd.handoff'),
    argumentHint: '',
    immediate: true,
  })
  // The hook form of cache-tax ships a /cache-tax:status skill; both installed means two guards.
  const commands = await $.command.list()
  if (commands.some(c => c.name === 'cache-tax:status')) {
    $.ui.log(t('hook.dup'))
  }
  updateStatus($, s, now)

}

const HANDOFF_MAX_TOKENS = 16000
const HANDOFF_MESSAGES = 200
const HANDOFF_MSG_CHARS = 2500
const HANDOFF_CHARS = 150000
const HANDOFF_HEAD_ROWS = 2
const HANDOFF_HEAD_CHARS = 5000
const HANDOFF_MIN_CHARS = 600

export const registerCache = (on: Parameters<Register>[0], options: Options) => {
  lang = pickLang(options?.language)
  t = makeT(lang)

  on('config.set', { key: 'theme' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny === undefined) {
      light = typeof result.value === 'string' && result.value.startsWith('light')
      if (s.hasBand) $.ui.invalidate('ui.render')
    }
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rest = await next(e)
    if (!s.hasBand || e.props.hasSurvey) return rest
    const now = await $.clock.now()
    const state = s.stopped ? 'stopped' : !s.lastRequestAt || s.compacted ? 'unknown' : isCold(s, now) ? 'cold' : 'warm'
    const color = noColor ? undefined : state === 'warm' ? 'success' : state === 'cold' ? (light ? '#c15f3c' : '#d97757') : undefined
    const { Box, Text } = $.ui.resolve(e)
    const label = state === 'warm' ? t('band.warm') : state === 'cold' ? t('band.cold') : state === 'stopped' ? t('band.stopped') : t('band.unknown')
    const parts: string[] = []
    if (s.tokIn || s.tokRead || s.tokOut) parts.push(t('band.main', { in: fmtTok(s.tokIn), read: fmtTok(s.tokRead), out: fmtTok(s.tokOut) }))
    try {
      const u = await $.session.usage()
      if (u.cost) parts.push(t('band.session', { usd: fmtUsd(u.cost.usd) + (u.cost.hasUnknownPrice ? '+' : '') }))
      const five = u.rateLimits.find(x => x.kind.includes('five'))
      if (five) parts.push(t('band.rate5h', { pct: Math.round(five.percentUsed) }))
    } catch { /* the band stays useful without these figures */ }
    const cold = coldUsd(s)
    const warm = warmUsd(s)
    if (cold != null && warm != null && s.ctx > 0) {
      parts.push(isCold(s, now) ? t('band.relaunchCold', { usd: fmtUsd(cold) }) : t('band.relaunchWarm', { usd: fmtUsd(warm), left: fmtDuration(s.lastRequestAt + TTL_MS - now) }))
    }
    const agents = await agentsLine($)
    const kw = s.stopped ? t('band.stoppedWhy', { why: s.stopped })
      : s.deadline && now < s.deadline ? statusText(s, now) : t('band.offHint')
    return Box({ flexDirection: 'column', children: [
      rest,
      Text({ children: [
        '● ', Text({ color, bold: true, children: [label] }), ` · ${kw}`,
      ] }),
      ...(parts.length ? [Text({ dimColor: true, children: [parts.join(' · ')] })] : []),
      ...(agents ? [Text({ children: [agents] })] : []),
    ] })
  })

  // Resume fields seed the guard before any turn of the resumed session has run.
  on('classic.SessionStart', async ($, e, next) => {
    const r = await next(e)
    if (e.source === 'clear') {
      await stop($, s, null)
      s.stopped = null
      resetForClear(s)
      s.sid = await $.session.id()
      updateStatus($, s, await $.clock.now())
      return r
    }
    const line = seedFromResume(s, e, await $.clock.now())
    // The resume payload may omit the model; without it the guard cannot price the cold write.
    if (!s.lastModel) s.lastModel = await $.session.model()
    if (line) $.ui.log(line)
    // The seeded clock decides whether a restored or always window pings before the first turn: never when it is cold.
    await arm($, s)
    return r
  })

  on('command.run', { command: 'keepwarm' }, async ($, e) => {
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const now = await $.clock.now()
    if (words[0] === 'off') {
      const wasAlways = s.always
      await stop($, s, null, true)
      return { text: wasAlways ? t('kw.offAlways') : t('kw.off') }
    }
    if (words[0] === 'always') {
      s.always = true
      await $.store.set(KEY_ALWAYS, true)
      await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
      const cold = isCold(s, now) ? t('kw.alwaysCold', { every: fmtDuration(s.every) }) : ''
      return { text: t('kw.always', { window: fmtDuration(DEFAULT_WINDOW_MS) }) + cold }
    }
    if (!words.length) {
      await startWindow($, s, DEFAULT_WINDOW_MS, PING_AFTER_MS)
      return { text: armedText(s, now, DEFAULT_WINDOW_MS) }
    }
    if (words[0] !== 'status') {
      const window = parseDuration(words[0] ?? '')
      if (window == null) return { text: t('kw.usage') }
      // "every 2m" is a testing knob and lasts only for the window it was given with.
      let every = PING_AFTER_MS
      if (words[1] === 'every') {
        const period = parseDuration(words[2] ?? '')
        if (period == null || period < MIN_PING_MS) return { text: t('kw.every') }
        every = period
      }
      await startWindow($, s, window, every)
      return { text: armedText(s, now, window) }
    }
    return { text: statusText(s, now) ?? t('kw.off') }
  })

  on('command.run', { command: 'cache-tax' }, async ($, e) => {
    const words = String(e.args ?? '').trim().split(/\s+/).filter(Boolean)
    const now = await $.clock.now()
    if (words[0] === 'guard') {
      if (words[1] !== 'warn' && words[1] !== 'refuse') return { text: t('guard.usage') }
      s.guard = words[1]
      await $.store.set(KEY_GUARD, s.guard)
      return { text: s.guard === 'refuse' ? t('guard.set.refuse') : t('guard.set.warn') }
    }
    return { text: card(s, now) }
  })

  // Resume note: reads the transcript locally (free), has Haiku summarize a bounded excerpt, copies the note.
  // It never touches the session's own cache.
  on('command.run', { command: 'handoff' }, async $ => {
    const msgs = await $.session.messages()
    if ('deny' in msgs) return { text: t('ho.unreadable', { why: String(msgs.deny) }) }
    const NL = String.fromCharCode(10)
    const who = t('ho.user')
    const flat = (x: unknown) => String(x ?? '').replace(/\s+/g, ' ').trim()
    // Cuts never split a UTF-16 pair: a lone half would make the request invalid.
    const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff
    const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff
    const cutHead = (x: string, n: number) => (x.length <= n ? x : x.slice(0, n - (isHigh(x.charCodeAt(n - 1)) ? 1 : 0)))
    const cutTail = (x: string, n: number) => (x.length <= n ? x : x.slice(x.length - n + (isLow(x.charCodeAt(x.length - n)) ? 1 : 0)))
    const clip = (x: string, n: number) => (x.length > n ? cutHead(x, n) + '…' : x)
    const safeJson = (x: unknown) => { try { return JSON.stringify(x) ?? '' } catch { return '' } }
    // One transcript message becomes its text plus one line per tool call: the tool, its argument, the start of its result.
    const rowOf = (m: (typeof msgs)[number]): string => {
      const parts: string[] = []
      const text = String(m.text ?? '').trim()
      if (text) parts.push(`${m.role === 'user' ? who : 'Claude'}: ${cutHead(text, HANDOFF_MSG_CHARS)}`)
      for (const u of m.toolUses ?? []) {
        if (!u) continue
        const input = (u.input ?? {}) as Record<string, unknown>
        const arg = input.command ?? input.file_path ?? input.pattern ?? input.path ?? input.url ?? input.description ?? input.prompt ?? safeJson(input)
        parts.push(`[${u.tool}] ${clip(flat(arg), 200)} -> ${u.isError ? 'ERROR ' : ''}${clip(flat(u.text), 300)}`)
      }
      return parts.join(NL)
    }
    const all = msgs.map(rowOf).filter(Boolean)
    if (!all.length) return { text: t('ho.empty') }
    const win = all.slice(-HANDOFF_MESSAGES)
    const dropped = all.length - win.length
    let digest = win.join(NL + NL)
    const charCut = digest.length > HANDOFF_CHARS
    if (charCut) digest = cutTail(digest, HANDOFF_CHARS)
    // A long session loses its beginning, which is where the goal is: keep the first rows, bounded, and mark the gap.
    // Decided by counts, never by comparing text: two rows can be identical.
    if (dropped > 0 || charCut) {
      // Rows the cut left whole are already in the digest; only the rows before the cut come back, never twice.
      let keep = Math.min(HANDOFF_HEAD_ROWS, dropped)
      if (dropped === 0) {
        const cutAt = win.join(NL + NL).length - digest.length
        let off = 0
        let whole = 0
        for (const row of win) {
          if (off + row.length > cutAt) break
          off += row.length + 2
          whole++
        }
        keep = Math.min(HANDOFF_HEAD_ROWS, whole)
      }
      const headRows = all.slice(0, keep).map(r => cutHead(r, HANDOFF_HEAD_CHARS))
      digest = [...headRows, '[…]', digest].join(NL + NL)
    }
    let r
    try {
      r = await $.model.complete({ model: 'haiku', maxTokens: HANDOFF_MAX_TOKENS, prompt: t('ho.prompt') + NL + NL + digest })
    } catch (err) {
      return { text: t('ho.refused', { why: err instanceof Error ? err.message : String(err) }) }
    }
    if (!r.isAnswered) return { text: t('ho.none', { why: r.reason }) }
    const copied = await $.ui.copy({ text: r.text })
    const head = copied.isCopied ? t('ho.copied') : t('ho.noClip', { why: copied.reason })
    // A reply that hit the cap, or came back far too short, is flagged instead of passed off as a good note.
    const warn = r.usage.output_tokens >= HANDOFF_MAX_TOKENS * 0.98 ? t('ho.cut', { n: r.usage.output_tokens, max: HANDOFF_MAX_TOKENS })
      : r.text.trim().length < HANDOFF_MIN_CHARS ? t('ho.short', { n: r.text.trim().length })
      : ''
    return { text: head + t('ho.next') + (warn ? NL + warn : '') + (copied.isCopied ? '' : NL + NL + r.text) }
  })

  // The message that pays. Only its first character is read.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind === 'plugin') return next(e)
    if (typeof e.text !== 'string' || e.text.trimStart().startsWith('/')) return next(e)
    const now = await $.clock.now()
    if (!isCold(s, now) || s.ctx < BIG_TOKENS) return next(e)
    if (s.guard === 'warn') {
      $.ui.log(t('guard.sendAnyway', { guard: guardText(s, now), window: fmtDuration(AUTO_WARM_MS) }))
      s.coldWritePending = true
      return next(e)
    }
    if (s.ackedAt === s.lastRequestAt) {
      s.ackedAt = 0
      s.coldWritePending = true
      return next(e)
    }
    s.ackedAt = s.lastRequestAt
    return { drop: t('guard.drop', { guard: guardText(s, now), window: fmtDuration(AUTO_WARM_MS) }) }
  })

  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) s.lastRequestAt = await $.clock.now()
    yield* next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r
    const now = await $.clock.now()
    // A sleeping host may deliver this turn before the expired window's timer.
    if (s.deadline && now >= s.deadline) await stop($, s, null)
    // turn.step stamps the exact request time; when no step of this turn did, the turn's end is the floor.
    if (now - s.lastRequestAt > e.durationMs) s.lastRequestAt = now
    s.compacted = false
    s.ackedAt = 0
    const u = e.usage
    if (u) {
      if (u.model) s.lastModel = u.model
      s.tokIn += u.input_tokens + u.cache_creation_input_tokens
      s.tokRead += u.cache_read_input_tokens
      s.tokOut += u.output_tokens
      const prev = s.ctx
      // A turn's usage is its responses summed, so a ten-step turn reports ten
      // reads of the context. The live window is the engine's figure; the sum
      // is only the fallback for a host that reports no tokens.
      const write = u.cache_creation_input_tokens
      const live = (await $.session.usage()).context.tokens
      s.ctx = live && live > 0 ? live : u.input_tokens + u.cache_read_input_tokens + write
      const full = prev > 20000 && write >= 0.5 * prev
      if (full || s.coldWritePending) {
        const price = priceOf(s.lastModel)
        const usd = price ? write * price[1] / 1e6 : null
        s.misses.push({ at: now, tokens: write, usd })
        if (s.deadline < now + AUTO_WARM_MS) {
          await startWindow($, s, AUTO_WARM_MS, s.every)
          $.ui.log(t('cold.paid', { tokens: fmtTok(write), usd: fmtUsd(usd), window: fmtDuration(AUTO_WARM_MS) }))
        }
      }
    }
    s.coldWritePending = false
    await arm($, s)
    // The band is a cached render: redraw it now that the counters moved, not at the next tick.
    $.ui.invalidate('ui.render')
    return r
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId) {
      s.compacted = true
      s.ctx = 0
      s.ackedAt = 0
      disarm(s)
      await arm($, s)
    }
    return r
  })
}
