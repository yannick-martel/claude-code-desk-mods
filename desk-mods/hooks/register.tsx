import type { Register } from 'claude-code'
import { registerAgents, startAgents } from './agents'
import { registerCache, startCache } from './cache'
import { registerCollision, startCollision } from './collision'

// One plugin, three mods. The engine allows one unmatched session.start hook per module, so the start work of each mod is a
// function it exports and this file calls in order. A start that throws must not take the others down with it.
export const register: Register = (on, options) => {
  const opts = (options ?? {}) as { [key: string]: unknown }
  registerCache(on, opts)
  registerAgents(on, opts)
  registerCollision(on, opts)
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    try { await startCache($) } catch (err) { $.ui.log(`desk-mods cache: ${err instanceof Error ? err.message : String(err)}`) }
    try { await startAgents($) } catch (err) { $.ui.log(`desk-mods agents: ${err instanceof Error ? err.message : String(err)}`) }
    try { await startCollision($) } catch (err) { $.ui.log(`desk-mods collision: ${err instanceof Error ? err.message : String(err)}`) }
    return r
  })
}
