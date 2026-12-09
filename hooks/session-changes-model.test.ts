import { expect, test } from 'claude-code/testing'
import {
  MAX_WORKTREES,
  addEdited,
  bringsInOthersWork,
  changedPaths,
  parsePorcelain,
  touchWorktree,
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

test('worktreesFrom keeps only well-formed records', () => {
  expect(worktreesFrom(null)).toEqual([])
  expect(worktreesFrom({ worktrees: 'no' })).toEqual([])
  expect(worktreesFrom({ worktrees: [{ root: '/a', last_active: 1, edited: ['x', 3] }, { root: 2 }] }))
    .toEqual([{ root: '/a', last_active: 1, edited: ['x'] }])
})
