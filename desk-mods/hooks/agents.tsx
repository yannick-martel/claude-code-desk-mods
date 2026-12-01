import type { AgentInfo, EngineInterface, Register } from 'claude-code'
import { fmtMoney, fmtPct, makeT, pickLang } from './i18n'
import type { Key, Lang, T } from './i18n'
import type { Options } from './shared'

let t: T = makeT('en')
let lang: Lang = 'en'

const PANE = 'desk-agents'
const TICK_MS = 3000
const IDLE_TICK_MS = 10000

const stateLabel = (status: string): string => {
  const key = ('ag.' + status) as Key
  return ['pending', 'running', 'waiting', 'idle', 'completed', 'failed', 'killed'].includes(status) ? t(key) : status
}
const fmtTok = (n: number) => {
  const dec = lang === 'fr' ? ',' : '.'
  return n >= 1e6 ? (n / 1e6).toFixed(1).replace('.', dec) + (lang === 'fr' ? ' M' : 'M') : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n)
}
const fmtUsd = (n: number) => fmtMoney(lang, n)
const fmtDur = (ms: number) => {
  const sec = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const ss = String(sec % 60).padStart(2, '0')
  if (lang === 'fr') return sec >= 3600 ? `${h} h ${String(m).padStart(2, '0')}` : sec >= 60 ? `${m} min ${ss} s` : `${sec} s`
  return sec >= 3600 ? `${h}h${String(m).padStart(2, '0')}m` : sec >= 60 ? `${m}m${ss}s` : `${sec}s`
}
const isLive = (a: AgentInfo) => a.status === 'running' || a.status === 'waiting' || a.status === 'pending'
const firstLine = (t: string, n: number) => {
  const line = t.split(/\r?\n/).find(l => l.trim()) ?? ''
  return line.length > n ? line.slice(0, n - 1) + '…' : line
}
// A 3-line little Claude for terminals, one color per agent (orange stays the main thread's).
const MASCOT = ['▐▛███▜▌  ', '▝▜█████▛▘', '  ▘▘ ▝▝  ']
const PALETTE = ['#2a9d8f', '#4c8bf5', '#9b6dff', '#3fb950', '#e5679d', '#d4a72c', '#00a8cc', '#c678dd']
const colorOf = (id: string) => {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return PALETTE[h % PALETTE.length] ?? '#2a9d8f'
}
// On desktop, VS Code and mobile the little Claude is a crisp vector drawing built from pixels (# body, e eye); the terminal keeps the block characters.
const GRID = [
  '..#########..',
  '..#########..',
  '.###e###e###.',
  '.###e###e###.',
  '..#########..',
  '..#########..',
  '..#.#.#.#.#..',
]
const mascotSvg = (color: string, dim: boolean) => {
  let rects = ''
  let eyes = ''
  GRID.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      const c = row[x]
      if (c === '#') rects += `<rect x="${x}" y="${y}" width="1" height="1"/>`
      else if (c === 'e') eyes += `<rect x="${x}" y="${y}" width="1" height="1"/>`
    }
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 13 7" shape-rendering="crispEdges" opacity="${dim ? 0.4 : 1}">` +
    `<g fill="${color}">${rects}</g><g fill="#1b1b1b">${eyes}</g></svg>`
}
const bar = (used: number, size: number | undefined, width = 12) => {
  if (!size || size <= 0) return ''
  const filled = Math.min(width, Math.round((used / size) * width))
  return '█'.repeat(filled) + '░'.repeat(width - filled) + ' ' + fmtPct(lang, Math.round((used / size) * 100))
}

let timer: { cancel: () => void } | null = null
let gen = 0                       // only one chain of ticks stays alive
const seenLive = new Set<string>()          // ids this tick has seen alive
const endedAt = new Map<string, number>()  // AgentInfo has no end time: note when we saw it end
let signature = ''
let opened = false

const sig = (list: AgentInfo[]) => list.map(a => `${a.id}:${a.status}:${a.tokenCount}`).join('|')

export async function startAgents($: EngineInterface) {
  await $.command.register({
    name: 'agents-panel',
    description: t('cmd.agents'),
    immediate: true,
  })
  if (timer) timer.cancel()
  const myGen = ++gen
  const tick = async () => {
    if (myGen !== gen) return
    let live = false
    try {
      const list = await $.agent.list()
      if (myGen !== gen) return
      const now = await $.clock.now()
      for (const a of list) {
        // An agent resumed by a message comes back under the same id: its earlier end no longer counts.
        if (isLive(a)) { endedAt.delete(a.id); seenLive.add(a.id) }
        // Seen ending: now. Found already finished (reload, /resume): the start of its last request is a lower bound, better than now.
        else {
          // Resumed and finished between two ticks: a request sent after the noted end proves the resume, so the end is dated again.
          const prev = endedAt.get(a.id)
          if (prev === undefined || (a.lastRequest && a.lastRequest.at > prev)) endedAt.set(a.id, seenLive.has(a.id) || prev !== undefined ? now : (a.lastRequest?.at ?? now))
        }
      }
      live = list.some(isLive)
      const current = sig(list)
      // A live agent's duration moves: redraw on every tick while one runs.
      if (live || current !== signature) {
        signature = current
        $.ui.invalidate('ui.render')
      }
      // First live agent of the session: the panel opens once; the line above the prompt stays as the fallback.
      if (!opened && live) {
        opened = true
        void $.ui.open({ id: PANE, title: 'Agents' })
      }
    } catch { /* a failed tick is retried at the next one */ }
    if (myGen === gen) timer = $.clock.after(live ? TICK_MS : IDLE_TICK_MS, tick)
  }
  timer = $.clock.after(TICK_MS, tick)

}

export const registerAgents = (on: Parameters<Register>[0], options: Options) => {
  lang = pickLang(options?.language)
  t = makeT(lang)
  on('command.run', { command: 'agents-panel' }, async $ => {
    const placed = await $.ui.open({ id: PANE, title: 'Agents' })
    return { text: placed.isPlaced ? t('ag.opened') : t('ag.noPane') }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text } = els
    const Svg = 'Svg' in els ? els.Svg : null
    const now = await $.clock.now()
    const list = (await $.agent.list()).filter(a => a.hasRow || isLive(a))
    const room = Math.max(1, Math.floor(((e.props.scroll?.bodyRows ?? e.viewport?.rows ?? 24) - 2) / 5))
    const live = list.filter(isLive).length
    const total = list.reduce((n, a) => n + (a.cost?.usd ?? 0), 0)
    const shown = [...list].sort((a, b) => Number(isLive(b)) - Number(isLive(a)) || b.startTime - a.startTime).slice(0, room)
    return (
      <Box flexDirection="column">
        <Text bold>{t('ag.summary', { live, total: list.length, usd: fmtUsd(total) })}</Text>
        {list.length === 0 && <Text dimColor>{t('ag.none')}</Text>}
        {shown.map(a => {
          const color = colorOf(a.id)
          return (
            <Box flexDirection="column" key={a.id}>
              <Box flexDirection="row">
                <Box flexDirection="column" flexShrink={0} marginRight={2}>
                  {!Svg
                    ? MASCOT.map((row, n) => <Text key={String(n)} color={color} dimColor={!isLive(a)}>{row}</Text>)
                    : <Svg source={mascotSvg(color, !isLive(a))} width={48} height={32} alt={t('ag.alt', { name: a.name ?? a.type })} />}
                </Box>
                <Box flexDirection="column">
                  <Text bold={isLive(a)} dimColor={!isLive(a)}>{`${a.name ?? a.type} · ${stateLabel(a.status)} · ${fmtDur((isLive(a) ? now : (endedAt.get(a.id) ?? now)) - a.startTime)}`}</Text>
                  <Text dimColor>{`${a.type}${a.model ? ' · ' + a.model : ''}`}</Text>
                  <Text>{firstLine(a.label || a.description, 50)}</Text>
                </Box>
              </Box>
              <Text dimColor>{`${t('ag.tokens', { tokens: fmtTok(a.tokenCount) })} ${bar(a.tokenCount, a.contextWindowSize)}${a.cost ? ' · ' + fmtUsd(a.cost.usd) : ''}`}</Text>
            </Box>
          )
        })}
        {list.length > shown.length && <Text dimColor>{t('ag.more', { n: list.length - shown.length })}</Text>}
      </Box>
    )
  })
}

/** One short line for the band above the prompt while agents run; null when none does. Drawn by the cache band so the module registers a single AbovePrompt hook. */
export async function agentsLine($: EngineInterface): Promise<string | null> {
  let list: AgentInfo[]
  try { list = (await $.agent.list()).filter(isLive) } catch { return null }
  if (!list.length) return null
  const tokens = list.reduce((n, a) => n + a.tokenCount, 0)
  const names = list.slice(0, 3).map(a => a.name ?? a.type).join(', ') + (list.length > 3 ? '…' : '')
  return t('ag.line', { n: list.length, names, tokens: fmtTok(tokens) })
}
