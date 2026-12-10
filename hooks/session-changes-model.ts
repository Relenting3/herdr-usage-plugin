// Pure pieces of the session-changes record: no `$`, so they can be tested alone.

// One git checkout the session worked in, newest activity first in the record.
export type WorktreeRecord = {
  root: string
  last_active: number
  // Paths relative to root that this session changed (Edit/Write, or a Bash command).
  edited: string[]
  // The commit HEAD was on when the session first came to this checkout: Herdr's "This session
  // only" diffs against it, so a branch's earlier commits (another session's) don't show.
  start_head?: string
}

// What Herdr's session-changes mod reads from ~/.cache/claude-session-changes/<session_id>.json.
export type SessionChangesPayload = {
  session_id: string
  claude_pid: number
  updated_at: number
  worktrees: WorktreeRecord[]
}

// A file's state in `git status`: its status letters plus what stat said, so a file that was
// already modified and is modified again still counts as changed.
export type Snapshot = ReadonlyMap<string, string>

export const MAX_WORKTREES = 8
export const MAX_EDITED_PER_WORKTREE = 2000

export type StatusEntry = { code: string; path: string }

// `git status --porcelain=v1 -z --no-renames` output: "XY path\0" per entry.
export function parsePorcelain(stdout: string): StatusEntry[] {
  return stdout
    .split('\0')
    .filter(entry => entry.length > 3)
    .map(entry => ({ code: entry.slice(0, 2), path: entry.slice(3) }))
}

// Every path whose status or file stat differs between the two snapshots, either way round:
// a file the command made clean again was changed by it too.
export function changedPaths(before: Snapshot, after: Snapshot): string[] {
  const changed = new Set<string>()
  for (const [path, signature] of after) if (before.get(path) !== signature) changed.add(path)
  for (const path of before.keys()) if (!after.has(path)) changed.add(path)
  return [...changed].sort()
}

// Git commands that bring in other people's work (a merge from main, a checkout of another
// branch): the files they change are not this session's edits. `git -C <dir>` and `rtk git`
// are matched too.
const OTHERS_WORK = /\bgit\b(?:\s+(?:-C|-c)\s+\S+)*\s+(?:merge|rebase|pull|cherry-pick|checkout|switch|reset|restore|stash|am|revert|worktree|clone|fetch)\b/

export function bringsInOthersWork(command: string): boolean {
  return OTHERS_WORK.test(command)
}

function sortAndCap(records: WorktreeRecord[]): WorktreeRecord[] {
  return [...records].sort((left, right) => right.last_active - left.last_active).slice(0, MAX_WORKTREES)
}

// The records with `root` moved to the front as the session's current checkout.
export function touchWorktree(records: readonly WorktreeRecord[], root: string, now: number): WorktreeRecord[] {
  const existing = records.find(record => record.root === root)
  const others = records.filter(record => record.root !== root)
  return sortAndCap([...others, { ...existing, root, last_active: now, edited: existing?.edited ?? [] }])
}

// The records with `head` saved as `root`'s start commit, unless it already has one: only the
// first visit counts.
export function withStartHead(records: readonly WorktreeRecord[], root: string, head: string): WorktreeRecord[] {
  return records.map(record => record.root === root && !record.start_head ? { ...record, start_head: head } : record)
}

// Whether `root` is listed without a start commit yet.
export function needsStartHead(records: readonly WorktreeRecord[], root: string): boolean {
  const existing = records.find(record => record.root === root)
  return !existing?.start_head
}

// The session moved into `root` (its start folder, a cd, a worktree). That checkout becomes the
// current one only while the session hasn't changed files anywhere else, or when it changed files
// there before: the main checkout is shared and other sessions switch its branch, so a session
// that only passes through it must not pull the panel away from the worktree it works in.
export function enterWorktree(records: readonly WorktreeRecord[], root: string, now: number): WorktreeRecord[] {
  const existing = records.find(record => record.root === root)
  const changedElsewhere = records.some(record => record.root !== root && record.edited.length > 0)
  if (!changedElsewhere || (existing && existing.edited.length > 0)) return touchWorktree(records, root, now)
  if (existing) return [...records]
  return sortAndCap([...records, { root, last_active: 0, edited: [] }])
}

// The records with `paths` added to `root`'s edited files. `makeCurrent` also moves `root` to the
// front; changes found in a checkout the session isn't in (the shared main one) leave the order.
export function addEdited(
  records: readonly WorktreeRecord[],
  root: string,
  paths: readonly string[],
  now: number,
  makeCurrent: boolean,
): WorktreeRecord[] {
  if (paths.length === 0) return makeCurrent ? touchWorktree(records, root, now) : [...records]
  const existing = records.find(record => record.root === root)
  const edited = [...new Set([...(existing?.edited ?? []), ...paths])].slice(-MAX_EDITED_PER_WORKTREE)
  const lastActive = makeCurrent || !existing ? now : existing.last_active
  const others = records.filter(record => record.root !== root)
  return sortAndCap([...others, { ...existing, root, last_active: lastActive, edited }])
}

// A stored payload's worktrees, or [] when the value isn't one this mod wrote.
export function worktreesFrom(value: unknown): WorktreeRecord[] {
  if (!value || typeof value !== 'object' || !Array.isArray((value as { worktrees?: unknown }).worktrees)) return []
  return (value as { worktrees: unknown[] }).worktrees.flatMap(entry => {
    const record = entry as Partial<WorktreeRecord>
    if (typeof record?.root !== 'string' || typeof record.last_active !== 'number' || !Array.isArray(record.edited)) return []
    const edited = record.edited.filter(path => typeof path === 'string')
    const startHead = typeof record.start_head === 'string' && /^[0-9a-f]{40,64}$/.test(record.start_head) ? { start_head: record.start_head } : {}
    return [{ root: record.root, last_active: record.last_active, edited, ...startHead }]
  })
}
