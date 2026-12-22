import type { EngineInterface, Register } from 'claude-code'
import {
  addEdited,
  bringsInOthersWork,
  changedPaths,
  enterWorktree,
  needsStartHead,
  parsePorcelain,
  pathsInCommand,
  withStartHead,
  worktreesFrom,
  type SessionChangesPayload,
  type Snapshot,
  type WorktreeRecord,
} from './session-changes-model'

// Herdr's session-changes mod (this repository's herdr/session-changes) reads these files to show
// the focused Claude session's checkout, not the folder its terminal started in. Each file names
// the claude process (claude_pid), the git checkouts the session worked in (newest first) and the
// files it changed in each.
const FOLDER = '.cache/claude-session-changes'
const STALE_MS = 7 * 24 * 60 * 60 * 1000
// Past this many changed files a snapshot keeps status letters only: a stat per file would slow
// every Bash call down.
const MAX_STATS_PER_SNAPSHOT = 500
const GIT_TIMEOUT_MS = 10_000
// Checkouts a command names beyond the session's own: each costs two `git status` runs.
const MAX_NAMED_CHECKOUTS = 4

type Location = { root: string; prefix: string }

type Before = { snapshot: Snapshot; head: string | null }

type TrackerState = {
  sessionId: string | undefined
  claudePid: number | undefined
  worktrees: WorktreeRecord[]
}

// The session this process is tracking. Every change goes through `apply`, which also queues the
// write, so the record on disk follows the same order the changes happened in.
let state: TrackerState = { sessionId: undefined, claudePid: undefined, worktrees: [] }
let writes: Promise<void> = Promise.resolve()
// A folder's checkout and its path inside it. Cached because Edit calls repeat the same folders.
const locations = new Map<string, Location | null>()
// The latest snapshot of each checkout, used as the "before" when a Bash command moved the session
// into a checkout it had no fresh snapshot of.
const lastSnapshots = new Map<string, Snapshot>()

const parentOf = (path: string): string => path.replace(/\/[^/]*$/, '') || '/'
const nameOf = (path: string): string => path.replace(/^.*\//, '')

async function folderOf($: EngineInterface): Promise<string> {
  const home = await $.env.get('HOME')
  if (!home) throw new Error('HOME is not set')
  return `${home}/${FOLDER}`
}

// The git checkout holding `folder` and the folder's path inside it, or null outside git.
// Throws only when git can't be started at all.
async function locate($: EngineInterface, folder: string): Promise<Location | null> {
  if (locations.has(folder)) return locations.get(folder) ?? null
  const found = await $.process.run(['git', 'rev-parse', '--show-toplevel', '--show-prefix'], { cwd: folder, timeoutMs: GIT_TIMEOUT_MS })
  const [root, prefix = ''] = found.stdout.split('\n')
  const location = found.exitCode === 0 && root ? { root, prefix } : null
  if (locations.size > 500) locations.clear()
  locations.set(folder, location)
  return location
}

// The checkout holding `path`, which may not exist yet (a file the command is about to create):
// its nearest existing folder is looked up instead. Null outside git.
async function checkoutHolding($: EngineInterface, path: string): Promise<string | null> {
  for (let folder = path; ; folder = parentOf(folder)) {
    if (await isFolder($, folder)) return (await locate($, folder))?.root ?? null
    if (folder === '/') return null
  }
}

async function isFolder($: EngineInterface, path: string): Promise<boolean> {
  try {
    return (await $.fs.stat(path)).kind === 'dir'
  } catch {
    // Missing, or not ours to look at: either way not a folder to run git in.
    return false
  }
}

// The checkouts a command names, and the one its last `cd` leads to. A folder that doesn't exist
// (a `cd` inside quoted text) leads nowhere.
async function checkoutsNamed($: EngineInterface, command: string, folder: string): Promise<{ roots: string[]; entered: string | null }> {
  const home = await $.env.get('HOME')
  if (!home) throw new Error('HOME is not set')
  const paths = pathsInCommand(command, folder, home)
  const found = await Promise.all(paths.named.map(path => checkoutHolding($, path)))
  const roots = [...new Set(found.filter((root): root is string => root !== null))].slice(0, MAX_NAMED_CHECKOUTS)
  const target = paths.entered.at(-1)
  const entered = target && await isFolder($, target) ? (await locate($, target))?.root ?? null : null
  return { roots, entered }
}

// `git status` of the checkout plus each changed file's mtime and size.
// Throws when git fails, which the hook logs and skips.
async function snapshot($: EngineInterface, root: string): Promise<Snapshot> {
  const status = await $.process.run(
    ['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'],
    { cwd: root, timeoutMs: GIT_TIMEOUT_MS },
  )
  if (status.exitCode !== 0) throw new Error(`git status failed in ${root}: ${status.stderr.trim()}`)
  const entries = parsePorcelain(status.stdout)
  const withStats = entries.length <= MAX_STATS_PER_SNAPSHOT
  const signatures = await Promise.all(entries.map(async ({ code, path }) => {
    if (!withStats || code.includes('D')) return [path, code] as const
    try {
      const stat = await $.fs.stat(`${root}/${path}`)
      return [path, `${code}:${stat.mtimeMs}:${stat.size}`] as const
    } catch {
      // Gone between status and stat: the next snapshot sees what's there.
      return [path, code] as const
    }
  }))
  const result = new Map(signatures)
  lastSnapshots.set(root, result)
  return result
}

function payload(current: TrackerState): SessionChangesPayload | null {
  if (!current.sessionId || current.claudePid === undefined) return null
  return { session_id: current.sessionId, claude_pid: current.claudePid, updated_at: Date.now(), worktrees: current.worktrees }
}

async function writeRecord($: EngineInterface, record: SessionChangesPayload): Promise<void> {
  const folder = await folderOf($)
  const temporary = `${folder}/.${record.session_id}.tmp`
  await $.fs.write(temporary, JSON.stringify(record))
  await $.fs.rename(temporary, `${folder}/${record.session_id}.json`)
}

async function removeRecord($: EngineInterface, sessionId: string): Promise<void> {
  const path = `${await folderOf($)}/${sessionId}.json`
  if (await $.fs.exists(path)) await $.fs.remove(path)
}

function logFailure($: EngineInterface, what: string, error: unknown): void {
  $.ui.log(`herdr-usage: could not ${what} for this session's changes: ${error}`, { to: 'debug' })
}

// Applies one change to the tracked state and queues writing the result.
function apply($: EngineInterface, change: (worktrees: WorktreeRecord[]) => WorktreeRecord[]): void {
  const worktrees = change(state.worktrees)
  // Most read-only commands change nothing: skip the write.
  if (JSON.stringify(worktrees) === JSON.stringify(state.worktrees)) return
  state = { ...state, worktrees }
  const record = payload(state)
  if (!record) return
  writes = writes.then(() => writeRecord($, record)).catch(error => logFailure($, 'save the record', error))
}

// Starts tracking the session that is running now: after /clear the process has a new id, whose
// record starts empty, and the old id's file goes so Herdr doesn't match it.
async function follow($: EngineInterface): Promise<void> {
  const [sessionId, hookEnv] = await Promise.all([$.session.id(), $.process.hookEnv()])
  if (sessionId === state.sessionId) return
  const claudePid = Number(hookEnv.CLAUDE_PID)
  if (!Number.isInteger(claudePid)) throw new Error(`CLAUDE_PID is not a pid: ${hookEnv.CLAUDE_PID}`)
  const previous = state.sessionId
  state = { sessionId, claudePid, worktrees: await restored($, sessionId) }
  if (previous) await removeRecord($, previous)
}

// A reload keeps the session id but starts this module over: read back what it had written.
async function restored($: EngineInterface, sessionId: string): Promise<WorktreeRecord[]> {
  const path = `${await folderOf($)}/${sessionId}.json`
  if (!(await $.fs.exists(path))) return []
  try {
    return worktreesFrom(JSON.parse(await $.fs.read(path)))
  } catch (error) {
    logFailure($, `read back ${path}`, error)
    return []
  }
}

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

// The commit the checkout is on, or null before its first commit. Throws only when git can't be
// started at all.
async function headOf($: EngineInterface, root: string): Promise<string | null> {
  const found = await $.process.run(['git', 'rev-parse', '--verify', '-q', 'HEAD'], { cwd: root, timeoutMs: GIT_TIMEOUT_MS })
  const head = found.stdout.trim()
  return found.exitCode === 0 && head ? head : null
}

// Saves the commit a listed checkout was on when the session first came to it. `head` is the one
// read before a command ran, so a commit the command made still counts as the session's.
async function noteStartHead($: EngineInterface, root: string, head?: string | null): Promise<void> {
  if (!state.worktrees.some(record => record.root === root && !record.start_head)) return
  const startHead = head ?? await headOf($, root)
  if (startHead) apply($, worktrees => withStartHead(worktrees, root, startHead))
}

// The session (or subagent) is now working in `folder`: its checkout becomes the current one.
async function moveTo($: EngineInterface, folder: string): Promise<void> {
  const location = await locate($, folder)
  if (!location) return
  const now = Date.now()
  apply($, worktrees => enterWorktree(worktrees, location.root, now))
  await noteStartHead($, location.root)
}

// Edit, Write and NotebookEdit name their file: mark it, unless git ignores it (a plan in
// .claude/tmp shouldn't pull the panel back to the main checkout).
async function recordFileEdit($: EngineInterface, filePath: string): Promise<void> {
  const folder = parentOf(filePath)
  const location = await locate($, folder)
  if (!location) return
  const ignored = await $.process.run(['git', 'check-ignore', '-q', '--', nameOf(filePath)], { cwd: folder, timeoutMs: GIT_TIMEOUT_MS })
  if (ignored.exitCode === 0) return
  const path = `${location.prefix}${nameOf(filePath)}`
  const now = Date.now()
  apply($, worktrees => addEdited(worktrees, location.root, [path], now, true))
  await noteStartHead($, location.root)
}

function failed(ran: { deny?: unknown; isError?: unknown }): boolean {
  return ran.deny !== undefined || ran.isError === true
}

// The usage hooks in register.ts own session.start, prompt.submit and session.end (an event takes
// one unmatched hook per plugin) and call these. Each logs its own failure and never throws.

export async function startSessionChanges($: EngineInterface): Promise<void> {
  try {
    await follow($)
    await moveTo($, await $.session.cwd())
  } catch (error) {
    logFailure($, 'start tracking', error)
  }
  try {
    await sweep($)
  } catch (error) {
    logFailure($, 'remove stale records', error)
  }
}

// The first prompt after /clear starts a new record.
export async function followSessionChanges($: EngineInterface): Promise<void> {
  try {
    await follow($)
  } catch (error) {
    logFailure($, 'follow a new session id', error)
  }
}

export async function endSessionChanges($: EngineInterface): Promise<void> {
  const sessionId = state.sessionId
  state = { sessionId: undefined, claudePid: undefined, worktrees: [] }
  try {
    await writes
    if (sessionId) await removeRecord($, sessionId)
  } catch (error) {
    logFailure($, 'remove the record', error)
  }
}

export const registerSessionChanges: Register = on => {
  // EnterWorktree, --worktree, /cd and a shell `cd` that stays all end up here.
  on('classic.CwdChanged', async ($, e, next) => {
    const result = await next(e)
    try {
      await follow($)
      await moveTo($, e.new_cwd)
    } catch (error) {
      logFailure($, 'follow the new folder', error)
    }
    return result
  })

  on('tool.run', { tool: 'Edit' }, async ($, e, next) => {
    const ran = await next(e)
    if (failed(ran)) return ran
    try {
      await follow($)
      await recordFileEdit($, e.file_path)
    } catch (error) {
      logFailure($, `record the edit of ${e.file_path}`, error)
    }
    return ran
  })

  on('tool.run', { tool: 'Write' }, async ($, e, next) => {
    const ran = await next(e)
    if (failed(ran)) return ran
    try {
      await follow($)
      await recordFileEdit($, e.file_path)
    } catch (error) {
      logFailure($, `record the write of ${e.file_path}`, error)
    }
    return ran
  })

  on('tool.run', { tool: 'NotebookEdit' }, async ($, e, next) => {
    const ran = await next(e)
    if (failed(ran)) return ran
    try {
      await follow($)
      await recordFileEdit($, e.notebook_path)
    } catch (error) {
      logFailure($, `record the edit of ${e.notebook_path}`, error)
    }
    return ran
  })

  // A Bash command may change files too (sed -i, a migration, a generator). Compare git status
  // before and after in the session's checkout and in every checkout the command names, and mark
  // what changed, unless the command brings in other people's work. The checkout the command works
  // in, by a `cd` that stayed or one that was undone afterwards, becomes the current one.
  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    if (e.run_in_background) return next(e)
    const before = new Map<string, Before>()
    let startFolder: string | null = null
    let startRoot: string | null = null
    try {
      // Inside a subagent's own worktree this is the subagent's folder.
      startFolder = await $.session.cwd()
      startRoot = (await locate($, startFolder))?.root ?? null
      const { roots } = await checkoutsNamed($, e.command, startFolder)
      await Promise.all([...new Set([...(startRoot ? [startRoot] : []), ...roots])].map(async root => {
        const head = needsStartHead(state.worktrees, root) ? await headOf($, root) : null
        before.set(root, { snapshot: await snapshot($, root), head })
      }))
    } catch (error) {
      logFailure($, 'read git status before a command', error)
    }
    const ran = await next(e)
    // A command that failed may still have changed files first (an edit, then a failing spec).
    if (ran.deny !== undefined) return ran
    try {
      await follow($)
      const endFolder = await $.session.cwd()
      const own = (await locate($, endFolder))?.root ?? null
      const { entered } = await checkoutsNamed($, e.command, startFolder ?? endFolder)
      const workingIn = entered ?? own
      const marking = !bringsInOthersWork(e.command)
      // The session's own checkout goes last: once a sibling has changes, a mere stay in this one
      // doesn't take its place.
      const roots = [...new Set([...before.keys(), workingIn].filter(root => root !== own)), own].filter((root): root is string => root !== null)
      const now = Date.now()
      for (const root of roots) {
        const previous = before.get(root)?.snapshot ?? lastSnapshots.get(root)
        const current = await snapshot($, root)
        const changed = marking && previous ? changedPaths(previous, current) : []
        // Files changed in a checkout the session doesn't sit in were reached on purpose, by path.
        const isCurrent = root === workingIn || (root !== own && root !== startRoot)
        if (changed.length > 0) apply($, worktrees => addEdited(worktrees, root, changed, now, isCurrent))
        // A command that changed nothing (a lint run, a read) only counts as entering the folder.
        else if (root === workingIn) apply($, worktrees => enterWorktree(worktrees, root, now))
        await noteStartHead($, root, before.get(root)?.head)
      }
    } catch (error) {
      logFailure($, 'compare git status after a command', error)
    }
    return ran
  })
}
