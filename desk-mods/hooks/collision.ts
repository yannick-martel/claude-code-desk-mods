import type { EngineInterface, Register } from 'claude-code'
import { makeT, pickLang } from './i18n'
import type { T } from './i18n'
import type { Options } from './shared'

// Collision guard: before a file is edited, check whether another open session
// changed it recently. Warning only, not a lock: it asks, and the person decides.
// The registry lives in the plugin's own store (shared by every session of this
// plugin); it holds a path, a session id and a time, never file contents.

const WINDOW_MS = 30 * 60 * 1000
const FORGET_MS = 24 * 60 * 60 * 1000
const PREFIX = 'edit:'

type Entry = { sid: string; at: number; path: string }

let t: T = makeT('en')
// Every session id this process has used: a /clear gives a new id, and the edits made before it are still ours.
const mine = new Set<string>()

// Windows paths (drive letter or backslashes) are case-insensitive; on Linux and macOS two names that differ by case are two files.
const norm = (path: string) => {
  const isWindows = /^[a-zA-Z]:/.test(path) || path.includes(String.fromCharCode(92))
  const slashed = path.split(String.fromCharCode(92)).join('/')
  return isWindows ? slashed.toLowerCase() : slashed
}

// Short stable key; the path itself is stored in the value and compared, so a hash clash cannot raise a false alarm.
export function keyOf(path: string): string {
  let h = 2166136261
  const p = norm(path)
  for (let i = 0; i < p.length; i++) {
    h ^= p.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return PREFIX + h.toString(16)
}

function asEntry(v: unknown): Entry | null {
  if (typeof v !== 'object' || v === null) return null
  const r = v as { sid?: unknown; at?: unknown; path?: unknown }
  return typeof r.sid === 'string' && typeof r.at === 'number' && typeof r.path === 'string' ? { sid: r.sid, at: r.at, path: r.path } : null
}

const baseName = (path: string) => path.replace(/\\/g, '/').split('/').pop() || path

async function check($: EngineInterface, file: string | undefined): Promise<string | null> {
  if (!file) return null
  const sid = await $.session.id()
  mine.add(sid)
  const now = await $.clock.now()
  const rec = asEntry(await $.store.get(keyOf(file)))
  if (!rec || mine.has(rec.sid) || rec.path !== norm(file) || now - rec.at >= WINDOW_MS) return null
  const vars = { file: baseName(file), min: Math.max(1, Math.round((now - rec.at) / 60000)), other: rec.sid.slice(0, 8) }
  // No surface draws here (a -p, scheduled or SDK run with no one attached): never block automation, say so in the transcript.
  if ((await $.session.surfaces()).length === 0) {
    $.ui.log(t('co.noAsk', vars))
    return null
  }
  let choice: string
  try {
    choice = await $.ui.ask(t('co.ask', vars), [t('co.continue'), t('co.cancel')])
  } catch {
    choice = t('co.cancel') // the dialog was dismissed: treat as no
  }
  return choice === t('co.continue') ? null : t('co.denied', vars)
}

async function record($: EngineInterface, file: string | undefined) {
  if (!file) return
  const sid = await $.session.id()
  mine.add(sid)
  await $.store.set(keyOf(file), { sid, at: await $.clock.now(), path: norm(file) })
}

async function forget($: EngineInterface) {
  // Entries older than a day can no longer matter; drop them so the store stays small.
  try {
    const now = await $.clock.now()
    for (const key of await $.store.keys()) {
      if (!key.startsWith(PREFIX)) continue
      const rec = asEntry(await $.store.get(key))
      if (!rec || now - rec.at > FORGET_MS) await $.store.delete(key)
    }
  } catch { /* a failed cleanup never blocks the session */ }
}

export async function startCollision($: EngineInterface) {
  mine.add(await $.session.id())
  await forget($)
}

export const registerCollision = (on: Parameters<Register>[0], options: Options) => {
  t = makeT(pickLang(options?.language))

  on('tool.call', { tool: 'Edit' }, async ($, e, next) => {
    const why = await check($, e.file_path)
    if (why) return { deny: why }
    const out = await next(e)
    if (out.deny === undefined && !out.isError) await record($, e.file_path)
    return out
  })

  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const why = await check($, e.file_path)
    if (why) return { deny: why }
    const out = await next(e)
    if (out.deny === undefined && !out.isError) await record($, e.file_path)
    return out
  })

  on('tool.call', { tool: 'NotebookEdit' }, async ($, e, next) => {
    const why = await check($, e.notebook_path)
    if (why) return { deny: why }
    const out = await next(e)
    if (out.deny === undefined && !out.isError) await record($, e.notebook_path)
    return out
  })
}
