import { assert, test } from 'orca/testing'
import { activePlans, createdPulls, lastRun, markPassed, openWorkView, parsePlan, parseTodo, planView, relevantSessions, requestsView, stepStatus } from './flow'
import { statusPaths } from './files'
import { parseSteps, type StepDef } from './steps'
import { addLine, newSession, shellCommands, type Session } from './transcript'

const T0 = Date.parse('2026-12-01T10:00:00Z')
const at = (minute: number): string => new Date(T0 + minute * 60_000).toISOString()
const ms = (minute: number): number => T0 + minute * 60_000

let calls = 0
const use = (minute: number, name: string, input: object, options: { error?: boolean; pending?: boolean; branch?: string } = {}) => {
  const id = `call-${++calls}`
  const line = { type: 'assistant', timestamp: at(minute), gitBranch: options.branch ?? 'feat', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } }
  if (options.pending) return [line]
  return [line, { type: 'user', timestamp: at(minute), message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: options.error === true }] } }]
}
const say = (minute: number, text: string) => [{ type: 'user', timestamp: at(minute), message: { content: text } }]
const end = (minute: number) => [{ type: 'assistant', timestamp: at(minute), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } }]
function session(...lines: object[][]): Session {
  const s = newSession()
  for (const line of lines.flat()) addLine(s, JSON.stringify(line))
  return s
}
const step = (over: Partial<StepDef>): StepDef => ({ name: 's', skills: [], commands: [], agents: [], recheckAfterChanges: false, ...over })
const review = step({ name: 'Review', skills: ['self-review'], recheckAfterChanges: true })
const pr = step({ name: 'PR', commands: ['gh pr create'] })
const all = [review, pr]

const PLAN = 'docs/superpowers/plans/x.md'
const MARKDOWN = '# Big plan\n### Task 1: One\n- [ ] a\n```md\n### Task 9: not real\n```\n### Task 2: Two\n### Task 3: Three\n- [x] a\n- [x] b\n### Task 4: Four\n'

test('a review covers its own fixes, and ends when the person speaks', () => {
  const s = session(use(1, 'Skill', { skill: 'core:self-review' }), use(5, 'Edit', { file_path: '/a.ts' }), end(6), say(9, 'thanks'))
  assert.deepEqual(lastRun(review, all, [s], ms(10)), { startedAt: ms(1), endedAt: ms(9), running: false })
})

test('a review typed as a slash command runs until the turn ends', () => {
  const typed = say(1, '<command-message>x</command-message>\n<command-name>/self-review</command-name>')
  assert.equal(lastRun(review, all, [session(typed, use(2, 'Read', { file_path: '/a' }))], ms(3))?.running, true)
  assert.equal(lastRun(review, all, [session(typed, end(3))], ms(4))?.running, false)
})

test('a linter inside a review does not end the review', () => {
  const lint = step({ name: 'Lint', commands: ['make lint'] })
  const s = session(use(1, 'Skill', { skill: 'self-review' }), use(2, 'Bash', { command: 'make lint' }), use(5, 'Edit', { file_path: '/a' }), end(6))
  assert.equal(lastRun(review, [review, lint], [s], ms(7))?.endedAt, ms(6))
  assert.equal(lastRun(lint, [review, lint], [s], ms(7))?.endedAt, ms(2))
})

test('a failed or refused call proves nothing', () => {
  assert.equal(lastRun(pr, all, [session(use(1, 'Bash', { command: 'gh pr create -f' }, { error: true }))], ms(2)), null)
})

test('a command counts only as a command, not as text', () => {
  const quoted = session(use(1, 'Bash', { command: "cat > n.md <<'EOF'\ngh pr create\nEOF\necho gh pr create" }))
  assert.equal(lastRun(pr, all, [quoted], ms(2)), null)
  assert.ok(lastRun(pr, all, [session(use(1, 'Bash', { command: 'git push && GH_X=1 gh pr create --body-file - <<EOF\nhi\nEOF' }))], ms(2)))
})

test('knows where a command ran', () => {
  const dirs = (command: string) => shellCommands(command, '/w').map((c) => c.dir)
  assert.deepEqual(dirs('a; cd core && b | c'), ['/w', '/w/core', '/w/core', '/w/core'])
  assert.deepEqual(dirs('cd "/x y/z" && b'), ['/x y/z', '/x y/z'])
  assert.deepEqual(dirs('cd $D && b'), [null, null])
  assert.deepEqual(shellCommands('(cd core; pnpm check) & (cd shop && gh pr create)\nx 2>&1', '/w'), [
    { text: 'cd core', dir: '/w/core' },
    { text: 'pnpm check', dir: '/w/core' },
    { text: 'cd shop', dir: '/w/shop' },
    { text: 'gh pr create', dir: '/w/shop' },
    { text: 'x 2>&1', dir: '/w' }
  ])
})

test('a PR opened in one repository is not a PR in the other', () => {
  const s = session(use(1, 'Bash', { command: 'cd /w/core && gh pr create' }))
  const run = (repo: string) => lastRun(pr, all, [s], ms(2), { ran: (dir) => dir === null || dir === repo, repo: null })
  assert.ok(run('/w/core'))
  assert.equal(run('/w/shop'), null)
})

test('a pull request counts when it was created here, not when it was looked at', () => {
  const run = (minute: number, command: string, output: string, is_error = false) => {
    const [call] = use(minute, 'Bash', { command }, { pending: true }) as { message: { content: { id: string }[] } }[]
    return [call, { type: 'user', timestamp: at(minute), message: { content: [{ type: 'tool_result', tool_use_id: call.message.content[0].id, is_error, content: output }] } }]
  }
  const url = (repo: string) => `https://h/${repo}/pull/1`
  const s = session(
    run(1, 'gh pr view 1', url('Acme/core')),
    run(2, 'cd /tmp && gh pr create --repo Acme/shop', `Creating\n${url('Acme/shop')}\n`),
    run(3, 'URL=$(gh pr create -R Acme/web); echo "at $URL"', `at ${url('Acme/web')}`),
    run(4, 'gh pr create', url('Acme/failed'), true),
    [{ type: 'pr-link', timestamp: at(5), prRepository: 'Acme/core', prUrl: url('Acme/core') }]
  )
  assert.deepEqual(createdPulls([s]), [url('Acme/web'), url('Acme/shop')])
  const here = (repo: string) => ({ ran: () => false, repo })
  assert.equal(lastRun(pr, all, [s], ms(6), here('acme/shop'))?.endedAt, ms(2))
  assert.equal(lastRun(pr, all, [s], ms(6), here('acme/core')), null)
})

test('a summary is not the person speaking, a prompt typed meanwhile is', () => {
  const summary = [{ type: 'user', timestamp: at(3), isCompactSummary: true, message: { content: 'This session is being continued' } }]
  const queued = (origin: object | null) => [{ type: 'attachment', timestamp: at(4), attachment: { type: 'queued_command', commandMode: 'prompt', origin } }]
  const ended = (...more: object[][]) => lastRun(review, all, [session(use(1, 'Skill', { skill: 'self-review' }), summary, ...more, use(5, 'Read', {}))], ms(6))
  assert.equal(ended()?.running, true)
  assert.equal(ended(queued({ kind: 'peer' }))?.running, true)
  assert.equal(ended(queued(null))?.endedAt, ms(4))
})

test('a runner in front of a command does not hide it', () => {
  const format = step({ name: 'Format', commands: ['prettier'] })
  assert.ok(lastRun(format, [format], [session(use(1, 'Bash', { command: 'pnpm exec prettier --write a' }))], ms(2)))
})

test('changes after a review make it outdated only where asked', () => {
  const run = { startedAt: 1, endedAt: 2, running: false }
  assert.equal(stepStatus(review, run, 2), 'outdated')
  assert.equal(stepStatus(pr, run, 2), 'done')
  assert.equal(stepStatus(review, null, 2), 'todo')
})

test('a main checkout ignores what was done on another branch', () => {
  const other = session(use(1, 'Skill', { skill: 'self-review' }, { branch: 'old' }))
  const moved = session(use(1, 'Skill', { skill: 'grilling' }, { branch: 'main' }), use(2, 'Skill', { skill: 'self-review' }, { branch: 'old' }), use(3, 'Read', {}, { branch: 'feat' }))
  const kept = relevantSessions([other, moved], 'feat', false)
  assert.equal(kept.length, 1)
  assert.deepEqual(kept[0].events.map((e) => (e.kind === 'skill' ? e.name : e.kind)), ['grilling'])
  assert.equal(relevantSessions([other, moved], 'feat', true).length, 2)
})

test('reads plan tasks and skips code fences', () => {
  const { title, tasks } = parsePlan(MARKDOWN)
  assert.equal(title, 'Big plan')
  assert.deepEqual(tasks.map((t) => [t.id, t.ticked]), [['1', false], ['2', false], ['3', true], ['4', false]])
  assert.equal(parsePlan('- [x] a\n- [ ] b').tasks.length, 2)
})

test('task state comes from ledger, session and ticks', () => {
  const s = session(
    use(1, 'Write', { file_path: `/r/${PLAN}` }),
    use(2, 'Agent', { description: 'Implement Task 1: One' }),
    use(3, 'Agent', { description: 'Implement Task 2: Two' }),
    use(4, 'Bash', { command: `echo 'Task 2: complete (a..b)' >> .superpowers/sdd/x/progress.md` }),
    use(5, 'Agent', { description: 'Implement Task 4: Four' }, { pending: true })
  )
  assert.deepEqual(activePlans([s]), [PLAN])
  const states = (ledger: string, now: number) => planView(PLAN, 'r', MARKDOWN, { ledger, todo: new Map() }, [s], now).tasks.map((t) => t.status)
  assert.deepEqual(states('', ms(6)), ['likely', 'done', 'done', 'running'])
  assert.deepEqual(states('- Task 1: complete (x)', ms(600)), ['done', 'done', 'done', 'started'])
})

test('a failed task-done does not complete the task', () => {
  const command = `/s/task-done ${PLAN} 1 abc -- npm test`
  const states = (error: boolean) => planView(PLAN, 'r', MARKDOWN, { ledger: '', todo: new Map() }, [session(use(1, 'Bash', { command }, { error }))], ms(2)).tasks[0].status
  assert.equal(states(false), 'done')
  assert.equal(states(true), 'todo')
})

test('a ledger line counts for its own plan, even when a later command fails', () => {
  const s = session(
    use(1, 'Write', { file_path: `/r/${PLAN}` }),
    use(2, 'Write', { file_path: '/r/docs/superpowers/plans/y.md' }),
    use(3, 'Bash', { command: "W=.superpowers/sdd/x && cat >> $W/progress.md <<'EOF'\nTask 1: fix round 1/5. Task 1: complete (staged).\nEOF\nsed -n 1p gone.md" }, { error: true })
  )
  const first = (plan: string) => planView(plan, 'r', MARKDOWN, { ledger: '', todo: new Map() }, [s], ms(4)).tasks[0].status
  assert.equal(first(PLAN), 'done')
  assert.equal(first('docs/superpowers/plans/y.md'), 'todo')
})

test('a TODO list ticks the plan its section links to', () => {
  const todo = [
    '## Now', '- [ ] Sensor. → [Task 5](docs/plans/b-mqtt.md#task-5)',
    '## MQTT', 'Plan: [mqtt](docs/plans/b-mqtt.md)', '- [x] Task 1: a', '- [ ] Task 2: b', '- [x] Task 3a: c', '- [ ] Task 3b: d', '- [x] Task 4: e',
    '## Other', 'Plan: [web](docs/plans/web.md)', '- [x] Task 2: z'
  ].join('\n')
  assert.deepEqual([...parseTodo(todo, 'docs/plans/b-mqtt.md')], [['1', true], ['2', false], ['3', false], ['4', true]])
  assert.deepEqual([...parseTodo(todo, 'docs/plans/web.md')], [['2', true]])
})

test('a commit naming a task shows it is being worked on, in the plan it names', () => {
  const s = session(
    use(1, 'Edit', { file_path: '/r/docs/plans/b-mqtt.md' }),
    use(2, 'Bash', { command: 'cat docs/plans/web.md' }),
    use(3, 'Bash', { command: "git add -A; git commit -qm 'MQTT Task 2: broker'" }),
    use(4, 'Bash', { command: "git commit -qm 'TODO: MQTT Task 3 deferred'" }),
    use(5, 'Bash', { command: "git commit -qm 'MQTT Task 4: x'" }, { pending: true })
  )
  assert.deepEqual(activePlans([s]), ['docs/plans/b-mqtt.md'])
  const todo = new Map([['1', true], ['2', false]])
  const tasks = planView('docs/plans/b-mqtt.md', 'r', MARKDOWN.replace(/x\]/g, ' ]'), { ledger: '', todo }, [s], ms(6)).tasks
  assert.deepEqual(tasks.map((t) => t.status), ['done', 'started', 'todo', 'running'])
})

test('steps file errors say what to fix', () => {
  assert.throws(() => parseSteps('{'), /not valid JSON/)
  assert.throws(() => parseSteps('{"steps":[{"name":"A","skill":["x"]}]}'), /unknown field "skill"/)
  assert.throws(() => parseSteps('{"steps":[{"name":"A"},{"name":"A"}]}'), /two steps/)
  assert.throws(() => parseSteps('{"steps":[{"name":"A","skills":"x"}]}'), /list/)
})

test('reads renames in git status', () => {
  assert.deepEqual(statusPaths('R  new.ts\0old.ts\0 M a b.ts\0?? c.ts\0'), ['new.ts', 'a b.ts', 'c.ts'])
})

test('requests are numbered, answers to the agent are not requests', () => {
  const s = session(
    say(1, 'add a toggle [Image #1]'), end(2), say(3, 'yes'), end(4), say(5, '1a, 2 ok'), end(6),
    say(7, '<command-name>/compact</command-name>\n<command-args></command-args>'), say(8, '<local-command-stdout>Compacted</local-command-stdout>'),
    say(9, 'ok, fix [all](http://x)'), say(10, '[Request interrupted by user]'), say(11, '<command-name>/code-review</command-name>\n<command-args>high</command-args>'), use(12, 'Read', { file_path: '/a' })
  )
  assert.deepEqual(requestsView([s, s], ms(13)), {
    total: 3,
    answered: 1,
    latest: [
      { number: 1, title: 'add a toggle', status: 'done' },
      { number: 2, title: 'fix all', status: 'started' },
      { number: 3, title: '/code-review high', status: 'running' }
    ]
  })
  // Agreeing sets the request before it going again.
  const agreed = session(say(1, 'push it'), end(2), say(3, 'yes'), use(4, 'Read', { file_path: '/a' }))
  assert.equal(requestsView([agreed], ms(5)).latest[0].status, 'running')
})

test('open work is the last list the agent ended a turn with', () => {
  const tell = (minute: number, text: string) => [{ type: 'assistant', timestamp: at(minute), gitBranch: 'feat', message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } }]
  const list = 'Pushed.\n\n**Still to do before merging**\n1. Rebase [shop](http://x) on `main`. I can do it.\n   - detail\n\n2. **Screenshots:** none yet\n\nTell me.\n- not this'
  const s = session(say(1, 'push'), tell(2, '**Still open**\n- old one'), tell(3, list), say(4, 'is it running?'), tell(5, 'Yes. The file is still open.'))
  assert.deepEqual(openWorkView([s], ms(6)), { at: ms(3), items: ['Rebase shop on main', 'Screenshots: none yet'], requestsSince: 1 })
})

test('early steps nobody took are passed, checks are not', () => {
  const design = step({ name: 'Design', skills: ['design'] })
  const byHand = step({ name: 'By hand' })
  assert.deepEqual(markPassed([design, byHand, review, pr], ['todo', 'todo', 'todo', 'done']), ['passed', 'todo', 'todo', 'done'])
  assert.deepEqual(markPassed([design, review, pr], ['todo', 'todo', 'todo']), ['todo', 'todo', 'todo'])
})

const typed = (minute: number) => say(minute, '/self-review')
const result = (minute: number, text: string) => [{ type: 'system', subtype: 'local_command', timestamp: at(minute), content: `<local-command-stdout>${text}</local-command-stdout>` }]

test('a typed review counts from its result, and covers "fix all"', () => {
  assert.equal(lastRun(review, all, [session(typed(1))], ms(2))?.running, true)
  assert.equal(lastRun(review, all, [session(typed(1))], ms(60)), null, 'no result ever came')
  const found = session(typed(1), result(3, '5 findings'))
  assert.deepEqual(lastRun(review, all, [found], ms(4)), { startedAt: ms(1), endedAt: ms(3), running: false })
  assert.equal(lastRun(review, all, [session(typed(1), result(3, 'Error: no'))], ms(4)), null)
  const fix = use(6, 'Edit', { file_path: '/a' })
  const ended = (reply: string) => lastRun(review, all, [session(typed(1), result(3, '5 findings'), say(5, reply), fix, end(7), say(9, 'next'))], ms(10))?.endedAt
  for (const reply of ['fix', 'fix all', 'ok, fix all and push', 'also, fix the code review findings']) assert.equal(ended(reply), ms(9), reply)
  for (const reply of ['fix the login page', 'open a PR']) assert.equal(ended(reply), ms(5), reply)
})

test('a typed review in the background ends with its notification', () => {
  const launch = result(1, 'Running in the background as @x</local-command-stdout>\n<forked-skill-launch>{"agentId":"a1","skillName":"x"}</forked-skill-launch>')
  const told = (status: string) => say(4, `<task-notification>\n<task-id>a1</task-id>\n<status>${status}</status>`)
  assert.equal(lastRun(review, all, [session(typed(1), launch, say(2, 'hm'), end(3))], ms(3))?.running, true)
  assert.deepEqual(lastRun(review, all, [session(typed(1), launch, say(2, 'hm'), end(3), told('completed'), end(5))], ms(6)), { startedAt: ms(1), endedAt: ms(5), running: false })
  assert.equal(lastRun(review, all, [session(typed(1), launch, told('killed'), end(5))], ms(6)), null)
})
