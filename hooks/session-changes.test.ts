import type { On } from 'claude-code'
import { expect, mock, test, type Engine } from 'claude-code/testing'

// The test environment has it, but the kit's types leave it out.
declare const setTimeout: (run: () => void, ms: number) => unknown

const HOME = '/home/me'
const MAIN = '/repos/main'
const WORKTREE = '/repos/wt/se-1'
const FOLDERS = ['/', '/repos', '/repos/wt', MAIN, WORKTREE, `${WORKTREE}/app`]
const HEAD = 'a'.repeat(40)
const RECORD = `${HOME}/.cache/claude-session-changes/session-1.json`

type Outcome = { isError?: true }

// A session that sits in MAIN, with a sibling worktree. Its folder is MAIN before and after every
// command, as in Claude Code when a `cd` leaves the working folders and is undone.
function sessionInMain($: Engine, on: On) {
  const modified = new Map<string, number>()
  const files = new Map<string, string>()
  const statusRuns: string[] = []
  let effect: () => Outcome = () => ({})
  let edits = 0

  const checkoutOf = (path: string) => [MAIN, WORKTREE].find(root => path === root || path.startsWith(`${root}/`))
  const git = (argv: readonly string[], folder: string): string | null => {
    const root = checkoutOf(folder)
    if (!root) return null
    if (argv.includes('--show-toplevel')) return `${root}\n${folder.slice(root.length + 1)}\n`
    if (argv.includes('--verify')) return `${HEAD}\n`
    statusRuns.push(root)
    return [...modified.keys()].filter(path => checkoutOf(path) === root).map(path => ` M ${path.slice(root.length + 1)}\0`).join('')
  }

  mock.env(on, { HOME })
  on('session.id', () => ({ value: 'session-1' }))
  on('session.cwd', () => ({ value: MAIN }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: '42' } }))
  on('process.run', (_, e) => {
    const stdout = git(e.argv, e.init?.cwd ?? MAIN)
    return { value: { exitCode: stdout === null ? 128 : 0, stdout: stdout ?? '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.stat', (_, e) => {
    const kind = FOLDERS.includes(e.path) ? 'dir' as const : modified.has(e.path) ? 'file' as const : null
    if (!kind) return { deny: `ENOENT ${e.path}` }
    return { value: { kind, size: 1, mtimeMs: modified.get(e.path) ?? 0, isLink: false, version: 1 } }
  })
  on('fs.write', (_, e) => {
    files.set(e.path, e.text)
    return { value: undefined }
  })
  on('fs.rename', (_, e) => {
    files.set(e.to, files.get(e.from) ?? '')
    files.delete(e.from)
    return { value: undefined }
  })
  on('ui.log', () => ({ value: undefined }))
  on('tool.run', { tool: 'Bash' }, () => {
    const outcome = effect()
    return outcome.isError
      ? { isError: true, result: 'Exit code 1', text: 'Exit code 1' }
      : { result: { stdout: '', stderr: '', interrupted: false } }
  })

  return {
    statusRuns,
    modify: (path: string) => { modified.set(path, ++edits) },
    bash: async (command: string, what: () => Outcome | void = () => {}) => {
      effect = () => what() ?? {}
      await $.tool.run({ tool: 'Bash', command, id: 'call-1' } as never)
      // The record is written after the hook answers.
      await new Promise<void>(resolve => setTimeout(resolve, 50))
    },
    worktrees: (): { root: string; edited: string[] }[] => {
      const record = files.get(RECORD)
      return record ? JSON.parse(record).worktrees.map(({ root, edited }: { root: string; edited: string[] }) => ({ root, edited })) : []
    },
  }
}

test('a command that cds into a sibling worktree marks its files there', async ($, on) => {
  const session = sessionInMain($, on)
  await session.bash(`cd ${WORKTREE} && python3 edit.py`, () => session.modify(`${WORKTREE}/app/a.rb`))
  expect(session.worktrees()[0]).toEqual({ root: WORKTREE, edited: ['app/a.rb'] })
})

test('a worktree reached through a variable, without a cd, is marked too', async ($, on) => {
  const session = sessionInMain($, on)
  await session.bash(`W=${WORKTREE}; sed -i '' s/a/b/ $W/app/new.rb`, () => session.modify(`${WORKTREE}/app/new.rb`))
  expect(session.worktrees()[0]).toEqual({ root: WORKTREE, edited: ['app/new.rb'] })
})

test('a command that edits and then fails still marks its files', async ($, on) => {
  const session = sessionInMain($, on)
  await session.bash(`cd ${WORKTREE} && python3 edit.py && bin/rspec`, () => {
    session.modify(`${WORKTREE}/app/a.rb`)
    return { isError: true }
  })
  expect(session.worktrees()[0]).toEqual({ root: WORKTREE, edited: ['app/a.rb'] })
})

test('a file already modified before the command is not marked', async ($, on) => {
  const session = sessionInMain($, on)
  session.modify(`${WORKTREE}/app/old.rb`)
  await session.bash(`cd ${WORKTREE} && sed -i '' s/a/b/ app/a.rb`, () => session.modify(`${WORKTREE}/app/a.rb`))
  expect(session.worktrees()[0]).toEqual({ root: WORKTREE, edited: ['app/a.rb'] })
})

test('a read in the worktree keeps it current after an edit in the main checkout', async ($, on) => {
  const session = sessionInMain($, on)
  await session.bash('echo plan > plan.md', () => session.modify(`${MAIN}/plan.md`))
  await session.bash(`cd ${WORKTREE} && touch app/a.rb`, () => session.modify(`${WORKTREE}/app/a.rb`))
  await session.bash(`cd ${WORKTREE} && bin/rubocop`)
  expect(session.worktrees()).toEqual([
    { root: WORKTREE, edited: ['app/a.rb'] },
    { root: MAIN, edited: ['plan.md'] },
  ])
})

test('naming a checkout without changing it does not list it', async ($, on) => {
  const session = sessionInMain($, on)
  await session.bash(`cat ${WORKTREE}/app/a.rb`)
  expect(session.worktrees()).toEqual([{ root: MAIN, edited: [] }])
})

test('git commands that bring in other work mark nothing', async ($, on) => {
  const session = sessionInMain($, on)
  await session.bash(`cd ${WORKTREE} && git merge origin/main`, () => session.modify(`${WORKTREE}/app/a.rb`))
  expect(session.worktrees()[0]).toEqual({ root: WORKTREE, edited: [] })
})

test('a command that names no other checkout only runs git status in its own', async ($, on) => {
  const session = sessionInMain($, on)
  await session.bash('ls /tmp/x app')
  expect(session.statusRuns).toEqual([MAIN, MAIN])
})
