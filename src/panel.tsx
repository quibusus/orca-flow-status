import {
  atom,
  Badge,
  Button,
  Callout,
  Code,
  Collapsible,
  EmptyState,
  Heading,
  Link,
  List,
  ListItem,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  set,
  Skeleton,
  Stack,
  Text,
  update,
  type IconName,
  type PanelContext,
  type Tone
} from 'orca'
import type { FlowView, OpenWorkView, PlanView, PullState, PullView, RepoView, RequestsView, RequestView, StepView, TaskStatus } from './protocol'

const REFRESH_MS = 5000
/** Another machine is asked less often. */
const REMOTE_TICKS = 3

const flow = atom<FlowView | null>(null)
const failure = atom<string | null>(null)

/** Counts workspace switches: an answer about the workspace before is not shown. */
let turn = 0
/** The turn that is being asked about. */
let asking: number | null = null
let again = false
async function refresh(): Promise<void> {
  if (asking === turn) {
    again = true
    return
  }
  const mine = turn
  asking = mine
  again = false
  try {
    // The first read of a workspace goes through all its sessions.
    const view = await plugin.request('flow.get', undefined, { timeoutMs: 60_000 })
    if (mine !== turn) return
    set(flow, view)
    set(failure, null)
  } catch (error) {
    if (mine === turn) set(failure, (error as Error).message)
  } finally {
    if (asking === mine) {
      asking = null
      if (again) void refresh()
    }
  }
}

/** Shows at once what is known of the workspace now in focus, then reads it. */
async function switched(): Promise<void> {
  const mine = ++turn
  void refresh()
  const view = await plugin.request('flow.peek').catch(() => null)
  if (!view || mine !== turn || asking !== mine) return
  const shown = read(flow)
  if (shown && 'workspaceId' in shown && 'workspaceId' in view && shown.workspaceId === view.workspaceId) return
  set(flow, view)
  set(failure, null)
}

async function tick(workspaceId: string, step: StepView): Promise<void> {
  try {
    set(flow, await plugin.request('flow.tick', { workspaceId, stepId: step.id, done: step.status === 'todo' }))
  } catch (error) {
    set(failure, (error as Error).message)
  }
}

/** Repositories being searched with AI, and what went wrong in the last search. */
const searching = atom<string[]>([])
const searchError = atom<Record<string, string>>({})

async function find(workspaceId: string, repo: string): Promise<void> {
  const key = `${workspaceId}/${repo}`
  if (read(searching).includes(key)) return
  update(searching, (keys) => [...keys, key])
  update(searchError, ({ [key]: _, ...rest }) => rest)
  try {
    await plugin.request('steps.find', { workspaceId, repo }, { timeoutMs: 120_000 })
    // The person may have moved to another workspace meanwhile.
    await refresh()
  } catch (error) {
    update(searchError, (errors) => ({ ...errors, [key]: (error as Error).message }))
  } finally {
    update(searching, (keys) => keys.filter((k) => k !== key))
  }
}

async function drop(workspaceId: string, repo: string, name: string): Promise<void> {
  try {
    set(flow, await plugin.request('steps.drop', { workspaceId, repo, name }))
  } catch (error) {
    set(failure, (error as Error).message)
  }
}

export function setup(ctx: PanelContext): () => void {
  ctx.subscriptions.push(plugin.on('flow.changed', ({ workspace }) => void (workspace ? switched() : refresh())))
  void switched()
  let ticks = 0
  const timer = setInterval(() => {
    const view = read(flow)
    const wait = view?.kind === 'flow' && view.machine ? REMOTE_TICKS : 1
    if (read(ctx.visible) && ++ticks % wait === 0) void refresh()
  }, REFRESH_MS)
  return () => clearInterval(timer)
}

const TASK: Record<TaskStatus, { icon: IconName; tone: Tone; label: string }> = {
  todo: { icon: 'more', tone: 'neutral', label: '' },
  running: { icon: 'play', tone: 'accent', label: 'running' },
  started: { icon: 'pause', tone: 'warning', label: 'started' },
  likely: { icon: 'check', tone: 'neutral', label: 'likely done' },
  done: { icon: 'check', tone: 'success', label: 'done' }
}

function Plan({ plan, open }: { plan: PlanView; open: boolean }) {
  const done = plan.tasks.filter((t) => t.status === 'done' || t.status === 'likely').length
  const total = plan.tasks.length
  return (
    <Collapsible title={plan.title} description={`${done} of ${total} tasks`} defaultOpen={open}>
      <Stack gap="xs">
        <Progress label={`${done} of ${total} tasks`} labelHidden value={(done / total) * 100} />
        <List label={plan.title}>
          {plan.tasks.map((task) => {
            const look = TASK[task.status]
            const number = task.id.startsWith('box-') ? '' : `${task.id}. `
            return (
              <ListItem key={task.id} icon={look.icon} current={task.status === 'running'}>
                <Row justify="between" gap="sm">
                  <Text size="sm" muted={task.status === 'todo'}>
                    {number + task.title}
                  </Text>
                  {look.label ? <Badge tone={look.tone}>{look.label}</Badge> : null}
                </Row>
              </ListItem>
            )
          })}
        </List>
      </Stack>
    </Collapsible>
  )
}

/** Shown without opening "Earlier". */
const RECENT = 6

function Requests({ requests, open }: { requests: RequestsView; open: boolean }) {
  const { total, answered, latest } = requests
  const count = `${answered} of ${total} answered`
  const earlier = latest.slice(0, -RECENT)
  const rows = (items: RequestView[], label: string) => (
    <List label={label}>
      {items.map(({ number, title, status }) => (
        <ListItem key={`${number}`} icon={TASK[status].icon} current={status === 'running'}>
          <Row justify="between" gap="sm">
            <Text size="sm">{`${number}. ${title}`}</Text>
            {status === 'done' ? null : (
              <Badge tone={TASK[status].tone}>{status === 'running' ? 'running' : 'stopped'}</Badge>
            )}
          </Row>
        </ListItem>
      ))}
    </List>
  )
  return (
    <Collapsible title="Your requests" description={count} defaultOpen={open}>
      <Stack gap="xs">
        <Progress label={count} labelHidden value={(answered / total) * 100} />
        {earlier.length ? (
          <Collapsible title={`${total - RECENT} earlier`}>{rows(earlier, 'Earlier requests')}</Collapsible>
        ) : null}
        {rows(latest.slice(-RECENT), 'Latest requests')}
      </Stack>
    </Collapsible>
  )
}

function OpenWork({ work }: { work: OpenWorkView }) {
  const { requestsSince: since } = work
  return (
    <Collapsible title="Still open" description={`${work.items.length} from the agent's last list`} defaultOpen>
      <Stack gap="xs">
        <List label="Still open">
          {work.items.map((item, i) => (
            <ListItem key={`${i}`} icon="more">
              <Text size="sm">{item}</Text>
            </ListItem>
          ))}
        </List>
        <Text size="xs" muted>
          {'Written '}
          <RelativeTime at={work.at} />
          {since ? `, ${since} ${since === 1 ? 'request' : 'requests'} since` : ''}
        </Text>
      </Stack>
    </Collapsible>
  )
}

const PULL: Record<PullState['state'], { tone: Tone; over: boolean }> = {
  draft: { tone: 'neutral', over: false },
  open: { tone: 'success', over: false },
  merged: { tone: 'accent', over: true },
  closed: { tone: 'danger', over: true }
}
const REVIEW = { approved: 'approved', changes: 'changes requested', required: 'review required' }

/** What stands between a pull request and merging, most pressing first. */
function pullNotes({ review, checks, conflicts }: PullState): string {
  const { passed, failed, running } = checks
  const notes = [
    conflicts && 'conflicts',
    failed && `${failed} ${failed === 1 ? 'check' : 'checks'} failed`,
    running && `${running} ${running === 1 ? 'check' : 'checks'} running`,
    passed && !failed && !running && 'checks passed',
    review && REVIEW[review]
  ]
  return notes.filter(Boolean).join(', ')
}

function Pull({ pull }: { pull: PullView }) {
  const { state } = pull
  const over = state !== null && PULL[state.state].over
  const alarming = state !== null && !over && (state.conflicts || state.checks.failed > 0)
  const notes = state && !over ? pullNotes(state) : ''
  return (
    <ListItem icon={over ? 'check' : alarming ? 'warning' : 'more'}>
      <Stack gap="xs">
        <Row justify="between" gap="sm">
          <Link href={pull.url}>{`${pull.repo} #${pull.number}`}</Link>
          {state ? <Badge tone={PULL[state.state].tone}>{state.state}</Badge> : null}
        </Row>
        {state ? (
          <Text size="xs" muted>
            {state.title}
          </Text>
        ) : null}
        {notes ? <Text size="xs">{notes[0].toUpperCase() + notes.slice(1)}</Text> : null}
        {pull.error ? (
          <Text size="xs" muted>
            {`${state ? 'Status may be old' : 'Status unknown'}: ${pull.error}`}
          </Text>
        ) : state ? null : (
          <Text size="xs" muted>
            Asking GitHub
          </Text>
        )}
      </Stack>
    </ListItem>
  )
}

function Pulls({ pulls }: { pulls: PullView[] }) {
  const open = pulls.filter((p) => p.state && !PULL[p.state.state].over).length
  return (
    <Collapsible title="Pull requests" description={`${open} open of ${pulls.length}`} defaultOpen>
      <List label="Pull requests">
        {pulls.map((pull) => (
          <Pull key={pull.url} pull={pull} />
        ))}
      </List>
    </Collapsible>
  )
}

const STEP: Record<StepView['status'], { icon: IconName; tone: Tone; label: string }> = {
  todo: { icon: 'more', tone: 'neutral', label: '' },
  passed: { icon: 'more', tone: 'neutral', label: '' },
  running: { icon: 'play', tone: 'accent', label: 'running' },
  done: { icon: 'check', tone: 'success', label: '' },
  outdated: { icon: 'warning', tone: 'warning', label: 'outdated' }
}

function Step({ step, number, repo, workspaceId }: { step: StepView; number: number | null; repo: string; workspaceId: string }) {
  const look = STEP[step.status]
  const files = step.changedFiles === 1 ? '1 file' : `${step.changedFiles} files`
  return (
    <ListItem icon={look.icon} current={step.status === 'running'}>
      <Stack gap="xs">
        <Row justify="between" gap="sm">
          <Text size="sm" muted={step.status === 'todo'}>
            {number === null ? step.name : `${number}. ${step.name}`}
          </Text>
          {look.label ? <Badge tone={look.tone}>{look.label}</Badge> : null}
          {step.status === 'done' && step.at !== null ? (
            <Text size="xs" muted>
              <RelativeTime at={step.at} />
            </Text>
          ) : null}
          {step.manual && step.status === 'todo' ? (
            <Button size="xs" variant="outline" onPress={() => tick(workspaceId, step)}>
              Mark done
            </Button>
          ) : null}
        </Row>
        {step.status === 'outdated' && step.at !== null ? (
          <Text size="xs" muted>
            {`${files} changed since it ran `}
            <RelativeTime at={step.at} />
          </Text>
        ) : null}
        {step.why ? (
          <Text size="xs" muted>
            {step.why}
          </Text>
        ) : null}
        {(step.manual && step.status !== 'todo') || step.why !== null ? (
          <Row gap="xs">
            {step.manual && step.status !== 'todo' ? (
              <Button size="xs" variant="ghost" onPress={() => tick(workspaceId, step)}>
                Clear
              </Button>
            ) : null}
            {step.why !== null ? (
              <Button size="xs" variant="ghost" onPress={() => drop(workspaceId, repo, step.name)}>
                Remove
              </Button>
            ) : null}
          </Row>
        ) : null}
      </Stack>
    </ListItem>
  )
}

const EXAMPLE = `{
  "steps": [
    {
      "name": "Code review",
      "skills": ["code-review"],
      "recheckAfterChanges": true
    },
    { "name": "PR", "commands": ["gh pr create"] },
    { "name": "Tested by hand" }
  ]
}`

function Steps({ repo, named, workspaceId }: { repo: RepoView; named: boolean; workspaceId: string }) {
  const key = `${workspaceId}/${repo.name}`
  const busy = read(searching).includes(key)
  const problem = read(searchError)[key]
  const defined = repo.steps.filter((s) => s.why === null && s.status !== 'passed')
  const passed = repo.steps.filter((s) => s.status === 'passed')
  const done = defined.filter((s) => s.status === 'done').length
  const count = `${done} of ${defined.length} steps`
  const found = repo.steps.filter((s) => s.why !== null)
  const rows = (steps: StepView[], numbered: boolean) =>
    steps.map((step, i) => <Step key={step.id} step={step} number={numbered ? i + 1 : null} repo={repo.name} workspaceId={workspaceId} />)
  return (
    <Collapsible title={named ? `Steps in ${repo.name}` : 'Steps'} description={defined.length ? count : undefined} defaultOpen>
      <Stack gap="sm">
        {defined.length ? <Progress label={count} labelHidden value={(done / defined.length) * 100} /> : null}
        {repo.error ? (
          <Callout tone="danger" title="Steps file cannot be used">
            <Text size="sm">{repo.error}</Text>
          </Callout>
        ) : null}
        {defined.length ? <List label={`Steps in ${repo.name}`}>{rows(defined, true)}</List> : null}
        {passed.length ? (
          <Text size="xs" muted>
            {`Not seen here: ${passed.map((s) => s.name).join(', ')}`}
          </Text>
        ) : null}
        {repo.hasFile ? null : (
          <Collapsible title="Define steps in a file" description=".orca-flow.json in the root of the repository">
            <Code block>{EXAMPLE}</Code>
          </Collapsible>
        )}
        {found.length ? (
          <Collapsible
            title="Found by AI"
            description={`${found.filter((s) => s.status === 'done').length} of ${found.length} steps`}
          >
            <List label={`Steps AI found in ${repo.name}`}>{rows(found, false)}</List>
          </Collapsible>
        ) : null}
        {repo.search && !busy ? (
          <Text size="xs" muted>
            {found.length ? 'Searched ' : 'AI found no other steps, '}
            <RelativeTime at={repo.search.at} />
            {repo.search.docsChanged ? '. The docs changed since.' : ''}
          </Text>
        ) : null}
        {problem ? (
          <Callout tone="danger" title="AI search failed">
            <Text size="sm">{problem}</Text>
          </Callout>
        ) : null}
        {repo.hasDocs && !repo.error ? (
          <Row>
            <Button
              size="xs"
              variant="outline"
              icon="search"
              disabled={busy}
              tooltip="Sends CLAUDE.md and similar docs to Claude. Uses your Claude plan."
              onPress={() => find(workspaceId, repo.name)}
            >
              {busy ? 'Searching the docs' : repo.search ? 'Search again' : 'Find steps with AI'}
            </Button>
          </Row>
        ) : null}
      </Stack>
    </Collapsible>
  )
}

export default function Panel() {
  const view = read(flow)
  const error = read(failure)
  if (!view) {
    return error ? (
      <Callout tone="danger" title="Could not read the flow">
        <Text size="sm">{error}</Text>
      </Callout>
    ) : (
      <Skeleton lines={6} label="Reading sessions" />
    )
  }
  if (view.kind === 'none') {
    return <EmptyState icon="flag" title="No workspace open" description="Open a workspace to see its flow." />
  }
  if (view.kind === 'loading') {
    return (
      <Stack gap="md">
        <Heading level={2}>{view.workspace}</Heading>
        {error ? (
          <Callout tone="danger" title="Could not read the flow">
            <Text size="sm">{error}</Text>
          </Callout>
        ) : (
          <Skeleton lines={6} label="Reading sessions" />
        )}
      </Stack>
    )
  }
  if (view.kind === 'unsupported') {
    return <EmptyState icon="cloud" title={view.workspace} description={view.reason} />
  }
  return (
    <Stack gap="md">
      <Stack gap="none">
        <Heading level={2}>{view.workspace}</Heading>
        {view.machine || (view.branch && view.branch !== view.workspace) ? (
          <Text size="xs" muted truncate>
            {[view.branch, view.machine && `on ${view.machine}`].filter(Boolean).join(' ')}
          </Text>
        ) : null}
      </Stack>
      {error ? (
        <Callout tone="warning" title="Not up to date">
          <Text size="sm">{error}</Text>
        </Callout>
      ) : null}
      {view.plans.map((plan, i) => (
        <Plan key={`${view.workspaceId}/${plan.id}`} plan={plan} open={i === 0} />
      ))}
      {view.requests.total ? <Requests key={`asked-${view.workspaceId}`} requests={view.requests} open={!view.plans.length} /> : null}
      {view.openWork ? <OpenWork key={`open-${view.workspaceId}`} work={view.openWork} /> : null}
      {view.pulls.length ? <Pulls key={`pulls-${view.workspaceId}`} pulls={view.pulls} /> : null}
      {view.sessions ? null : (
        <Text size="sm" muted>
          No Claude Code sessions found for this workspace yet.
        </Text>
      )}
      {view.repos.map((repo) => (
        <Steps key={`${view.workspaceId}/${repo.name}`} repo={repo} named={view.repos.length > 1} workspaceId={view.workspaceId} />
      ))}
    </Stack>
  )
}
