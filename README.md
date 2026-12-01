# desk-mods

Three mods for people who spend their day in Claude Code. They add what the interface does not show you: what the next message will cost, what your subagents are doing, and whether another session is about to edit the same file.

Français : [README.fr.md](README.fr.md)

## What is in it

**Cache guard** (built on cache-tax by Karan Bansal)
- Before a message that would re-write a cold prompt cache of 50,000 tokens or more, it stops once and shows the price. Send it again and it goes through. A smaller cold context goes through without a stop. `/cache-tax guard warn` makes it show the price and send at once instead; `/cache-tax guard refuse` brings the stop back.
- `/keepwarm` sends a small ping after 50 idle minutes so the cache stays read, not re-written. It stops by itself when its window ends, when a ping fails, or when a ping finds the cache already gone.
- `/handoff` asks Haiku for a resume note (goal, state, decisions, what is verified and what is not, files, open questions, next step) and copies it to the clipboard. Open a new session (or run `/clear`), paste, and you start fresh for a small cost instead of re-writing the whole context.
- A band above the prompt: cache state, keepwarm timer, input, cache-read and output tokens for the main thread, session cost, price of the next turn, and your 5-hour limit when your plan reports one.

**Agent panel**
- `/agents-panel` opens a live card for each subagent: name, state, time running, model, task, tokens used out of its context window, cost estimate. Each agent gets a small pixel Claude in one of eight colors.
- The panel opens by itself the first time an agent runs in a session. A one-line summary also sits in the band above the prompt while agents run, in case your surface draws no panel.

**Collision guard**
- Before `Edit`, `Write` or `NotebookEdit`, it checks whether another session changed that file in the last 30 minutes, open or since closed. If so, it asks. It is a warning, not a lock.
- With nobody to ask (a headless or scheduled run), it never blocks: it writes a line in the transcript and lets the edit through.

## Requirements

Claude Code 2.1.330 or later (the version it was tested on), in the terminal, the Code tab of the desktop app, or the VS Code extension. The docs list no mods for Cowork or claude.ai chat, so assume they do nothing there.

## Install

```
/plugin install desk-mods --marketplace yannick-martel/claude-code-desk-mods
```

Then pick your language in the plugin settings: `en` (default) or `fr`.

Do not install it next to the cache-tax mod: both would guard the same send and ping twice. If another plugin already provides `/keepwarm`, this one writes a warning in the transcript.

## What it costs and what it touches

- Keepwarm pings use your model and your tokens, and it has no spending cap: it pings every 50 idle minutes until its window ends. `/keepwarm` opens a 6-hour window; `/keepwarm 90m` sets your own. Pick a window that matches when you expect to be back. `/keepwarm off` stops it.
- Keepwarm also arms itself for 3 hours when you pay a cold send anyway, so you do not pay for the same cache twice. `/keepwarm always` arms a 6-hour window at the start of every session.
- `/handoff` sends up to about 160,000 characters of your recent conversation (the earliest messages available, your recent messages, and your tool calls with their arguments and the start of their results) to Haiku, through your own session. Nothing is sent anywhere else.
- The mods make no network calls of their own and start no processes.
- The collision guard keeps a file path, a session id and a time in the plugin's store. Entries older than a day are dropped. File contents are never stored.

## Limits

- Prices come from a list-price table dated September 2026. The figures are estimates, not your bill. Update the table in `hooks/cache.ts` when prices change.
- A subagent's cache window may be shorter than the session's. The guard prices the main thread.
- The collision guard only sees sessions that have this plugin loaded, and it cannot tell an open session from one that closed in the last 30 minutes.
- The warning about another `/keepwarm` only works if that plugin registered its command before this one started.
- On a surface with no place to draw them (some headless runs), the panel and the band do not show. The commands still work.

## Credits and license

The cache guard is a modified copy of cache-tax 2.2.1 by Karan Bansal (MIT). The handoff idea comes from Cache Keeper in nateherkai's claude-code-mods, and the panel from the mod ideas in Stephen Smith's article on Claude Code mods. No code was taken from those two.

MIT. See LICENSE and NOTICE.
