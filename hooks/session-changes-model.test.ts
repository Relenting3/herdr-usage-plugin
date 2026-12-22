import { expect, test } from 'claude-code/testing'
import {
  MAX_NAMED_PATHS,
  MAX_WORKTREES,
  addEdited,
  bringsInOthersWork,
  changedPaths,
  enterWorktree,
  parsePorcelain,
  pathsInCommand,
  needsStartHead,
  touchWorktree,
  withStartHead,
  worktreesFrom,
  type WorktreeRecord,
} from './session-changes-model'

test('parsePorcelain reads each NUL-separated entry', () => {
  expect(parsePorcelain(' M app/a.rb\0?? spec/b_spec.rb\0')).toEqual([
    { code: ' M', path: 'app/a.rb' },
    { code: '??', path: 'spec/b_spec.rb' },
  ])
  expect(parsePorcelain('')).toEqual([])
})

test('changedPaths finds new, changed and cleaned files', () => {
  const before = new Map([['a.rb', ' M:1:10'], ['b.rb', ' M:1:10'], ['c.rb', ' M:1:10']])
  const after = new Map([['a.rb', ' M:1:10'], ['b.rb', ' M:2:12'], ['d.rb', '??:3:1']])
  expect(changedPaths(before, after)).toEqual(['b.rb', 'c.rb', 'd.rb'])
  expect(changedPaths(after, after)).toEqual([])
})

test('bringsInOthersWork matches git commands that pull in other work, in any spelling', () => {
  for (const command of [
    'git merge --no-edit origin/main',
    'rtk git rebase origin/main',
    'git -C .claude/tmp/se-1 checkout -- .',
    'cd x && git pull',
    'git worktree add .claude/tmp/se-1 origin/main',
    'git stash push -u -m tag',
  ]) expect(bringsInOthersWork(command)).toBe(true)
  for (const command of [
    "sed -i '' 's/a/b/' app/a.rb",
    'git status --short',
    'git diff HEAD',
    'git commit -m "x"',
    'bin/rails db:migrate',
    'git apply fix.patch',
  ]) expect(bringsInOthersWork(command)).toBe(false)
})

test('touchWorktree moves a checkout to the front and keeps its edits', () => {
  const records: WorktreeRecord[] = [
    { root: '/main', last_active: 2, edited: ['a.rb'] },
    { root: '/wt', last_active: 1, edited: ['b.rb'] },
  ]
  expect(touchWorktree(records, '/wt', 3).map(r => [r.root, r.edited])).toEqual([['/wt', ['b.rb']], ['/main', ['a.rb']]])
  expect(touchWorktree([], '/new', 5)).toEqual([{ root: '/new', last_active: 5, edited: [] }])
})

test('touchWorktree keeps at most MAX_WORKTREES checkouts, dropping the oldest', () => {
  let records: WorktreeRecord[] = []
  for (let index = 0; index < MAX_WORKTREES + 2; index++) records = touchWorktree(records, `/wt${index}`, index)
  expect(records.length).toBe(MAX_WORKTREES)
  expect(records[0]!.root).toBe(`/wt${MAX_WORKTREES + 1}`)
  expect(records.some(r => r.root === '/wt0')).toBe(false)
})

test('enterWorktree makes the folder current until the session has changed files elsewhere', () => {
  expect(enterWorktree([], '/main', 1)).toEqual([{ root: '/main', last_active: 1, edited: [] }])
  const fresh: WorktreeRecord[] = [{ root: '/main', last_active: 1, edited: [] }]
  expect(enterWorktree(fresh, '/wt', 2)[0]!.root).toBe('/wt')
})

test('enterWorktree leaves the worktree the session changed files in current', () => {
  const working: WorktreeRecord[] = [
    { root: '/wt', last_active: 5, edited: ['a.rb'] },
    { root: '/main', last_active: 1, edited: [] },
  ]
  expect(enterWorktree(working, '/main', 9)).toEqual(working)
  const withNew = enterWorktree(working, '/other', 9)
  expect(withNew.map(r => r.root)).toEqual(['/wt', '/main', '/other'])
  expect(withNew[2]).toEqual({ root: '/other', last_active: 0, edited: [] })
})

test('enterWorktree makes a folder current again when the session changed files there', () => {
  const working: WorktreeRecord[] = [
    { root: '/wt', last_active: 5, edited: ['a.rb'] },
    { root: '/main', last_active: 1, edited: ['plan.md'] },
  ]
  expect(enterWorktree(working, '/main', 9)[0]).toEqual({ root: '/main', last_active: 9, edited: ['plan.md'] })
})

test('addEdited adds paths once and only moves the checkout forward when asked', () => {
  const records: WorktreeRecord[] = [
    { root: '/wt', last_active: 5, edited: ['a.rb'] },
    { root: '/main', last_active: 1, edited: [] },
  ]
  const inMain = addEdited(records, '/main', ['x.rb'], 9, false)
  expect(inMain[0]!.root).toBe('/wt')
  expect(inMain.find(r => r.root === '/main')!.edited).toEqual(['x.rb'])
  const inWorktree = addEdited(records, '/wt', ['a.rb', 'b.rb'], 9, true)
  expect(inWorktree[0]).toEqual({ root: '/wt', last_active: 9, edited: ['a.rb', 'b.rb'] })
  expect(addEdited(records, '/wt', [], 9, false)).toEqual(records)
  expect(addEdited([], '/new', ['n.rb'], 4, false)).toEqual([{ root: '/new', last_active: 4, edited: ['n.rb'] }])
})

const SHA = 'a'.repeat(40)

test('withStartHead saves only the first start commit, and only for a listed checkout', () => {
  const records: WorktreeRecord[] = [{ root: '/wt', last_active: 1, edited: [] }]
  const saved = withStartHead(records, '/wt', SHA)
  expect(saved).toEqual([{ root: '/wt', last_active: 1, edited: [], start_head: SHA }])
  expect(withStartHead(saved, '/wt', 'b'.repeat(40))).toEqual(saved)
  expect(withStartHead(records, '/other', SHA)).toEqual(records)
})

test('needsStartHead is true for a checkout not listed or listed without one', () => {
  const records: WorktreeRecord[] = [{ root: '/wt', last_active: 1, edited: [], start_head: SHA }, { root: '/main', last_active: 0, edited: [] }]
  expect(needsStartHead(records, '/wt')).toBe(false)
  expect(needsStartHead(records, '/main')).toBe(true)
  expect(needsStartHead(records, '/new')).toBe(true)
})

test('touchWorktree and addEdited keep the start commit', () => {
  const records: WorktreeRecord[] = [{ root: '/wt', last_active: 1, edited: ['a.rb'], start_head: SHA }]
  expect(touchWorktree(records, '/wt', 5)[0]!.start_head).toBe(SHA)
  expect(addEdited(records, '/wt', ['b.rb'], 5, true)[0]!.start_head).toBe(SHA)
  expect(addEdited(records, '/wt', ['b.rb'], 5, false)[0]!.start_head).toBe(SHA)
})

test('worktreesFrom keeps a well-formed start commit and drops any other', () => {
  expect(worktreesFrom({ worktrees: [{ root: '/a', last_active: 1, edited: [], start_head: SHA }] }))
    .toEqual([{ root: '/a', last_active: 1, edited: [], start_head: SHA }])
  expect(worktreesFrom({ worktrees: [{ root: '/a', last_active: 1, edited: [], start_head: 'HEAD; rm -rf' }] }))
    .toEqual([{ root: '/a', last_active: 1, edited: [] }])
})

test('worktreesFrom keeps only well-formed records', () => {
  expect(worktreesFrom(null)).toEqual([])
  expect(worktreesFrom({ worktrees: 'no' })).toEqual([])
  expect(worktreesFrom({ worktrees: [{ root: '/a', last_active: 1, edited: ['x', 3] }, { root: 2 }] }))
    .toEqual([{ root: '/a', last_active: 1, edited: ['x'] }])
})

const paths = (command: string) => pathsInCommand(command, '/repos/main', '/home/me')

test('pathsInCommand finds where each cd leads', () => {
  expect(paths('cd /repos/wt/se-1 && bin/rspec').entered).toEqual(['/repos/wt/se-1'])
  expect(paths('cd ../wt/se-1 && ls').entered).toEqual(['/repos/wt/se-1'])
  expect(paths('(cd "~/a b" && ls)').entered).toEqual(['/home/me/a b'])
  expect(paths('cd ../wt; cd se-1; ls').entered).toEqual(['/repos/wt', '/repos/wt/se-1'])
  expect(paths('cd - && cd "$UNKNOWN" && abcd /x').entered).toEqual([])
})

test('pathsInCommand follows variables set in the command, and HOME', () => {
  expect(paths('W=/repos/wt/se-1; cd "$W" && ls').entered).toEqual(['/repos/wt/se-1'])
  expect(paths("W=/repos/wt/se-1; sed -i '' s/a/b/ ${W}/app/a.rb").named).toContain('/repos/wt/se-1/app/a.rb')
  expect(paths('cd $HOME/x').entered).toEqual(['/home/me/x'])
})

test('pathsInCommand finds paths passed as arguments or inside a script, once each', () => {
  expect(paths('git -C ../wt/se-1 apply /tmp/x.patch; ls ../wt/se-1').named).toEqual(['/repos/wt/se-1', '/tmp/x.patch'])
  expect(paths("python3 - <<'PY'\nopen('/repos/wt/se-1/a.rb', 'w')\nPY").named).toEqual(['/repos/wt/se-1/a.rb'])
  expect(paths('git status --short').named).toEqual([])
})

test('pathsInCommand stops at MAX_NAMED_PATHS', () => {
  const many = Array.from({ length: MAX_NAMED_PATHS + 5 }, (_, index) => `/p${index}`).join(' ')
  expect(paths(`ls ${many}`).named.length).toBe(MAX_NAMED_PATHS)
})
