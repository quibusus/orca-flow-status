// The worker over a real repository and session file in a temporary folder.
import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { FlowView } from './protocol'
import { changedSince } from './files'
import { Locator } from './locate'
import { remoteMachine, thisComputer } from './machine'
import * as main from './worker'

const STEPS = { steps: [{ name: 'Review', skills: ['code-review'], recheckAfterChanges: true }, { name: 'By hand' }] }

test('follows a review from not yet to outdated, and keeps ticks', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'flow-')))
  const before = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude')
  try {
    const repo = join(dir, 'repo')
    await mkdir(repo)
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo })
    git('init', '-q', '-b', 'feat')
    await writeFile(join(repo, '.orca-flow.json'), JSON.stringify(STEPS))
    await writeFile(join(repo, 'a.ts'), '1')
    const reviewed = Date.now() - 60_000
    const old = new Date(reviewed - 60_000)
    await utimes(join(repo, 'a.ts'), old, old)

    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'w', branch: 'feat', displayName: 'repo', terminals: [] },
        'workspace.list': { workspaces: [{ id: 'w', kind: 'worktree', name: 'repo', path: repo, branch: 'feat', hostId: 'local' }], truncated: false }
      }
    })
    const worker = await mountWorker(main, { host })
    const steps = (view: FlowView) => (view.kind === 'flow' ? view.repos[0].steps.map((s) => s.status) : view.kind)
    assert.deepEqual(steps(await worker.request('flow.get')), ['todo', 'todo'])

    const sessions = join(dir, 'claude/projects', repo.replace(/[^a-zA-Z0-9]/g, '-'))
    await mkdir(sessions, { recursive: true })
    const file = join(sessions, 's.jsonl')
    const line = (type: string, message: object) => `${JSON.stringify({ type, timestamp: new Date(reviewed).toISOString(), gitBranch: 'feat', message })}\n`
    const call = line('assistant', { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: '1', name: 'Skill', input: { skill: 'code-review' } }] })
    // A line can be half written when it is read.
    await writeFile(file, call.slice(0, 50))
    assert.deepEqual(steps(await worker.request('flow.get')), ['todo', 'todo'])
    await appendFile(file, call.slice(50))
    assert.deepEqual(steps(await worker.request('flow.get')), ['running', 'todo'])
    await appendFile(file, line('assistant', { stop_reason: 'end_turn', content: [] }))
    assert.deepEqual(steps(await worker.request('flow.get')), ['done', 'todo'])

    git('add', '.')
    git('commit', '-qm', 'reviewed work')
    assert.deepEqual(steps(await worker.request('flow.get')), ['done', 'todo'], 'committing reviewed work keeps the review')
    await writeFile(join(repo, 'a.ts'), '2')
    // Counting again happens in the background, and the panel is told.
    for (let i = 0; i < 100 && steps(await worker.request('flow.get'))[0] !== 'outdated'; i++) await new Promise((done) => setTimeout(done, 50))
    assert.deepEqual(steps(await worker.request('flow.get')), ['outdated', 'todo'])
    assert.deepEqual(steps(await worker.request('flow.peek')), ['outdated', 'todo'])
    git('commit', '-qam', 'more')
    assert.deepEqual(steps(await worker.request('flow.get')), ['outdated', 'todo'])

    assert.deepEqual(steps(await worker.request('flow.tick', { workspaceId: 'w', stepId: 'repo/By hand', done: true })), ['outdated', 'done'])
    assert.deepEqual(steps(await worker.request('flow.tick', { workspaceId: 'w', stepId: 'repo/By hand', done: false })), ['outdated', 'todo'])
    // Switching away and back rewrites a.ts, but leaves what was reviewed.
    const since = Date.now()
    await new Promise((done) => setTimeout(done, 1100))
    await writeFile(join(repo, 'b.ts'), '1')
    git('add', '.')
    git('commit', '-qm', 'b')
    git('checkout', '-q', 'HEAD~2')
    git('checkout', '-q', 'feat')
    const now = new Date(Date.now() + 5000)
    await utimes(join(repo, 'a.ts'), now, now)
    assert.equal(await changedSince({ machine: thisComputer, name: 'repo', path: repo, linked: false, main: null }, since), 1)

    // AI adds to the file's steps, is kept, and can be dropped.
    await writeFile(join(repo, 'CLAUDE.md'), 'Run make lint before a PR.')
    let prompts = 0
    main.setAsk(async (_system, prompt) => {
      prompts++
      assert.match(prompt, /make lint before/)
      const base = { skills: [], commands: [], agents: [], recheckAfterChanges: true, why: 'CLAUDE.md' }
      return { steps: [{ ...base, name: 'Lint', commands: ['make lint'] }, { ...base, name: 'Again', skills: ['code-review'] }, { ...base, name: '' }] }
    })
    const names = (view: FlowView) => (view.kind === 'flow' ? view.repos[0].steps.map((s) => s.name) : [])
    const search = () => worker.request('steps.find', { workspaceId: 'w', repo: 'repo' })
    const [first] = await Promise.all([search(), search()])
    assert.equal(prompts, 1, 'a second press joins the first')
    assert.deepEqual(names(first), ['Review', 'By hand', 'Lint'])
    assert.deepEqual(names(await worker.request('steps.drop', { workspaceId: 'w', repo: 'repo', name: 'Lint' })), ['Review', 'By hand'])
    await assert.rejects(worker.request('steps.find', { workspaceId: 'w', repo: '../x' }))

    // A worktree made before the steps file existed uses the main checkout's.
    git('rm', '-q', '--cached', '.orca-flow.json')
    git('commit', '-qm', 'untrack')
    git('worktree', 'add', '-q', '-b', 'other', join(dir, 'tree'))
    host.respond('workspace.list', {
      workspaces: [{ id: 'w', kind: 'worktree', name: 'tree', path: join(dir, 'tree'), branch: 'other', hostId: 'local' }],
      truncated: false
    })
    assert.deepEqual(steps(await worker.request('flow.get')), ['todo', 'todo'])

    // The same worktree on a paired server, read through a shell as over SSH.
    const orca = (online: boolean) => async (args: string[]) => {
      if (args[0] === 'environment') return { environments: [{ id: 'e', name: 'box', orcadDeployment: { sshTargetId: 's' } }] }
      if (args[0] === 'host') return { hosts: [{ kind: 'ssh', id: 's', name: 'box' }] }
      if (!online) throw new Error('offline')
      return { worktrees: [{ id: 'w', path: join(dir, 'tree'), displayName: 'far tree', branch: 'refs/heads/other' }] }
    }
    const shell = async (id: string, name: string) =>
      remoteMachine(id, name, (script, input = '') => ({ command: 'sh', args: ['-c', script], input }))
    host.respond('workspace.list', { workspaces: [], truncated: false })
    main.setLocator(new Locator(orca(true), shell))
    const far = await worker.request('flow.get')
    assert.deepEqual(steps(far), ['todo', 'todo'])
    assert.ok(far.kind === 'flow' && far.machine === 'box' && far.workspace === 'far tree')
    const farSessions = join(dir, 'claude/projects', join(dir, 'tree').replace(/[^a-zA-Z0-9]/g, '-'))
    await mkdir(farSessions, { recursive: true })
    await writeFile(join(farSessions, 's.jsonl'), call + line('assistant', { stop_reason: 'end_turn', content: [] }))
    // The worktree was checked out after that review, so nothing is known to have been there then.
    assert.notEqual(steps(await worker.request('flow.get'))[0], 'todo')
    main.setLocator(new Locator(orca(false), shell))
    assert.deepEqual(await worker.request('flow.get'), { kind: 'unsupported', workspace: 'repo', reason: 'box did not answer.' })
    main.setLocator(new Locator(orca(true), async (id, name) => remoteMachine(id, name, () => ({ command: 'sh', args: ['-c', 'echo no route >&2; exit 255'], input: '' }))))
    await assert.rejects(worker.request('flow.get'), /box over SSH: no route/)
    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = before
    await rm(dir, { recursive: true, force: true })
  }
})
