import type { EngineInterface, Register, SessionContextUsage, SessionRateLimit } from 'claude-code'
import { endSessionChanges, followSessionChanges, registerSessionChanges, startSessionChanges } from './session-changes'

// Herdr's bar (the workspace-status-usage mod in ~/.config/herdr-app) reads these files:
// plan usage from the newest one that has it, and context % from the one whose claude_pid
// is the foreground process of the focused pane.
const FOLDER = '.cache/claude-statusline'
const STALE_MS = 7 * 24 * 60 * 60 * 1000

type Figures = { context: SessionContextUsage; rateLimits: SessionRateLimit[] }
type UsageWindow = { used_percentage: number; resets_at: number | null }

// The id this process last wrote under: /clear moves the process to a new session id
// without a session.start, and the old file must go so Herdr doesn't match it. A reload
// starts it over, and session.start writes again.
let writtenSessionId: string | undefined

// Herdr reads the status line's field names, which this mod replaced.
function usageWindow(rateLimits: SessionRateLimit[], kind: string): UsageWindow | undefined {
  const limit = rateLimits.find(candidate => candidate.kind === kind)
  if (!limit) return undefined
  const resetsAtMs = limit.resetsAt ? Date.parse(limit.resetsAt) : NaN
  return { used_percentage: limit.percentUsed, resets_at: Number.isNaN(resetsAtMs) ? null : Math.floor(resetsAtMs / 1000) }
}

function payload(sessionId: string, claudePid: number, figures: Figures) {
  const fiveHour = usageWindow(figures.rateLimits, 'five_hour')
  const sevenDay = usageWindow(figures.rateLimits, 'seven_day')
  return {
    session_id: sessionId,
    claude_pid: claudePid,
    context_window: { used_percentage: figures.context.percent ?? null },
    rate_limits: fiveHour || sevenDay ? { five_hour: fiveHour, seven_day: sevenDay } : null,
  }
}

// Throws when HOME is unset: there is nowhere Herdr would look.
async function folderOf($: EngineInterface): Promise<string> {
  const home = await $.env.get('HOME')
  if (!home) throw new Error('HOME is not set')
  return `${home}/${FOLDER}`
}

// Throws when CLAUDE_PID is missing, or when the file can't be written or renamed.
async function save($: EngineInterface, figures: Figures): Promise<void> {
  const [folder, sessionId, hookEnv] = await Promise.all([folderOf($), $.session.id(), $.process.hookEnv()])
  const claudePid = Number(hookEnv.CLAUDE_PID)
  if (!Number.isInteger(claudePid)) throw new Error(`CLAUDE_PID is not a pid: ${hookEnv.CLAUDE_PID}`)
  // Write then rename, so Herdr never reads a half-written file.
  const temporary = `${folder}/.${sessionId}.tmp`
  await $.fs.write(temporary, JSON.stringify(payload(sessionId, claudePid, figures)))
  await $.fs.rename(temporary, `${folder}/${sessionId}.json`)
  const previous = writtenSessionId
  writtenSessionId = sessionId
  if (previous && previous !== sessionId) await removeFile($, previous)
}

// Throws when the file exists but can't be removed.
async function removeFile($: EngineInterface, sessionId: string): Promise<void> {
  const path = `${await folderOf($)}/${sessionId}.json`
  if (await $.fs.exists(path)) await $.fs.remove(path)
}

// Files of sessions that crashed or were killed never get their session.end.
async function sweep($: EngineInterface): Promise<void> {
  const folder = await folderOf($)
  if (!(await $.fs.exists(folder))) return
  const now = await $.clock.now()
  for (const entry of await $.fs.list(folder)) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.json')) continue
    const path = `${folder}/${entry.name}`
    if (now - (await $.fs.stat(path)).mtimeMs > STALE_MS) await $.fs.remove(path)
  }
}

async function saveCurrent($: EngineInterface): Promise<void> {
  await save($, await $.session.usage())
}

async function endSession($: EngineInterface): Promise<void> {
  const sessionId = writtenSessionId
  if (!sessionId) return
  writtenSessionId = undefined
  await removeFile($, sessionId)
}

// A failed write only leaves Herdr's bar a little behind, so each hook logs it and goes on:
// it must never get in the session's way.
function logFailure($: EngineInterface, what: string, error: unknown): void {
  $.ui.log(`herdr-usage: could not ${what} for this session: ${error}`, { to: 'debug' })
}

export const register: Register = (on, options) => {
  registerSessionChanges(on, options)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    try {
      await saveCurrent($)
    } catch (error) {
      logFailure($, 'save usage at start', error)
    }
    try {
      await sweep($)
    } catch (error) {
      logFailure($, 'remove stale usage files', error)
    }
    await startSessionChanges($)
    return started
  })

  on('session.measure', async ($, e, next) => {
    const measured = await next(e)
    if (!e.changed.includes('context') && !e.changed.includes('rateLimits')) return measured
    try {
      await save($, e)
    } catch (error) {
      logFailure($, 'save usage', error)
    }
    return measured
  })

  // The first prompt after /clear writes the new id's file (and drops the old one).
  on('prompt.submit', async ($, e, next) => {
    try {
      if ((await $.session.id()) !== writtenSessionId) await saveCurrent($)
    } catch (error) {
      logFailure($, 'save usage after /clear', error)
    }
    await followSessionChanges($)
    return next(e)
  })

  // A reload runs session.start again and rewrites the file; anything else (a /clear
  // included) ends the id this process wrote under.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'unload') return next(e)
    try {
      await endSession($)
    } catch (error) {
      logFailure($, 'remove its usage file', error)
    }
    await endSessionChanges($)
    return next(e)
  })
}
