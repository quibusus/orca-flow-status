// Answers the panel: reads the focused workspace's sessions, plans and steps file on each request.
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { ChangeCounter, currentBranch, findRepos, origin, pushedBranch, readLedger, SessionReader, TODO_FILE, type Repo } from './files'
import { askClaude, findSteps, readDocs, type Ask, type FoundStep, type RepoDocs } from './find'
import { activePlans, createdPulls, lastRun, markPassed, openWorkView, parseTodo, PR, planView, relevantSessions, requestsView, stepStatus } from './flow'
import { Locator, workRoot } from './locate'
import { closeConnections, type Machine } from './machine'
import type { FlowView, PlanView, PullView, RepoView, StepView } from './protocol'
import { ghCli, parseUrl, Pulls, type Gh } from './pulls'
import { isManual, parseSteps, STEPS_FILE, type StepDef } from './steps'
import type { Session } from './transcript'

const MAX_PLANS = 4
const MAX_PULLS = 6

type Focus = { workspaceId: string; displayName: string }
type Ticks = Record<string, number>
const ticksKey = (workspaceId: string): string => `ticks:${workspaceId}`

/** What AI found, kept per repository so that all its worktrees share it. */
type Found = { at: number; docs: string; steps: FoundStep[] }
const foundKey = (place: Repo): string => `found:${place.machine.id && `${place.machine.id}:`}${place.main ?? place.path}`

let ask: Ask = askClaude
let locator = new Locator()
/** For tests: stands in for the orca command and SSH. */
export function setLocator(next: Locator): void {
  locator = next
}
/** For tests: stands in for the claude command. */
export function setAsk(next: Ask): void {
  ask = next
}

let gh: Gh = ghCli
/** For tests: stands in for the gh command. */
export function setGh(next: Gh): void {
  gh = next
}

export const deactivate = closeConnections

export default function activate(orca: OrcaWorkerApi): void {
  const readers = new Map<Machine, SessionReader>()
  const readerOf = (machine: Machine): SessionReader => {
    const reader = readers.get(machine) ?? new SessionReader(machine)
    readers.set(machine, reader)
    return reader
  }

  const changed = (): void => orca.panels.post('flow.changed', { at: Date.now() })
  const github = new Pulls((args) => gh(args), changed)

  const counter = new ChangeCounter(changed)

  /** Addresses of the pull requests of the branch each repository is on. */
  async function branchPulls(repos: Repo[]): Promise<Map<Repo, string[]>> {
    const found = repos.map(async (repo): Promise<[Repo, string[]]> => {
      const [at, branch] = await Promise.all([origin(repo), pushedBranch(repo)])
      return [repo, at && branch ? github.ofBranch(`${at.host}/${at.repo}`, branch) : []]
    })
    return new Map(await Promise.all(found))
  }

  function readPulls(ofBranches: string[], sessions: Session[]): PullView[] {
    const known = [...new Set([...ofBranches, ...createdPulls(sessions)])].flatMap((url) => parseUrl(url) ?? [])
    const views = known.slice(0, 2 * MAX_PULLS).map((pull): PullView => ({ ...pull, ...github.state(pull.url) }))
    const over = ({ state }: PullView): number => (state?.state === 'merged' || state?.state === 'closed' ? 1 : 0)
    return views.sort((a, b) => over(a) - over(b)).slice(0, MAX_PULLS)
  }

  // Documentation rarely changes: once a minute is often enough to notice.
  const docs = new Map<string, { at: number; docs: Promise<RepoDocs | null> }>()
  const docsOf = (place: Repo): Promise<RepoDocs | null> => {
    const key = `${place.machine.id}:${place.path}`
    const known = docs.get(key)
    if (known && Date.now() - known.at < 60_000) return known.docs
    const fresh = readDocs(place)
    docs.set(key, { at: Date.now(), docs: fresh })
    fresh.catch(() => docs.delete(key))
    return fresh
  }

  async function readTicks(workspaceId: string): Promise<Ticks> {
    const value = await orca.storage.get(ticksKey(workspaceId))
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Ticks) : {}
  }

  async function readFound(place: Repo): Promise<Found | null> {
    const value = await orca.storage.get(foundKey(place))
    return value && typeof value === 'object' && 'steps' in value ? (value as unknown as Found) : null
  }

  /** The repository a request names, looked up again: a panel never passes a path. */
  async function findPlace(workspaceId: string, name: string): Promise<Repo> {
    const { workspaces } = await orca.host.call('workspace.list')
    const found = await locator.locate(workspaceId, workspaces)
    const place =
      'reason' in found
        ? undefined
        : (await findRepos(found.machine, await workRoot(found.machine, found.path))).find((r) => r.name === name)
    if (!place) throw new Error('This repository is no longer open')
    return place
  }

  async function readFlow(context: Focus): Promise<FlowView> {
    const { workspaces } = await orca.host.call('workspace.list')
    const workspace = await locator.locate(context.workspaceId, workspaces, context.displayName)
    if ('reason' in workspace) {
      return { kind: 'unsupported', workspace: context.displayName, reason: workspace.reason }
    }
    const { machine } = workspace
    const root = await workRoot(machine, workspace.path)
    const repos = await findRepos(machine, root)
    const single = repos.length === 1 && repos[0].path === root ? repos[0] : null
    const [branch, all, ofBranches, ticks] = await Promise.all([
      single ? currentBranch(single) : workspace.branch,
      readerOf(machine).read([...new Set([root, ...repos.map((r) => r.path)])]),
      branchPulls(repos),
      readTicks(context.workspaceId)
    ])
    const sessions = relevantSessions(all, branch, !single || single.linked)
    const now = Date.now()

    const places: Repo[] = single ? repos : [{ machine, name: workspace.name, path: root, linked: true, main: null }, ...repos]
    const readPlace = async (place: Repo): Promise<RepoView[]> => {
      const covered = place.path === root ? repos : [place]
      const [found, docs] = await Promise.all([readFound(place), docsOf(place)])
      const opened = (ofBranches.get(place) ?? []).flatMap((url) => github.state(url).state?.createdAt ?? [])
      const view = await readSteps(place, covered, single !== null, sessions, ticks, now, found, docs, counter, opened[0] ?? null)
      // The folder around several repositories is only worth showing with a file of its own.
      return single || place.path !== root || view.hasFile ? [view] : []
    }
    const [plans, ...views] = await Promise.all([readPlans(places, sessions, now), ...places.map(readPlace)])
    return {
      kind: 'flow',
      workspaceId: context.workspaceId,
      machine: machine.name,
      workspace: workspace.name,
      branch,
      plans,
      requests: requestsView(sessions, now),
      openWork: openWorkView(sessions, now),
      pulls: readPulls([...ofBranches.values()].flat(), sessions),
      repos: views.flat(),
      sessions: sessions.length
    }
  }

  // The panel asks on a timer and on events; answers that overlap share one read.
  const reading = new Map<string, Promise<FlowView>>()
  const known = new Map<string, FlowView>()
  const focus = async (): Promise<Focus | null> => {
    const context = await orca.host.call('workspace.readContext')
    return context?.workspaceId ? { workspaceId: context.workspaceId, displayName: context.displayName } : null
  }
  const flow = async (): Promise<FlowView> => {
    const context = await focus()
    if (!context) return { kind: 'none' }
    const id = context.workspaceId
    let read = reading.get(id)
    if (!read) {
      read = readFlow(context).finally(() => reading.delete(id))
      reading.set(id, read)
    }
    const view = await read
    known.set(id, view)
    return view
  }

  orca.panels.handle('flow.get', flow)
  orca.panels.handle('flow.peek', async (): Promise<FlowView> => {
    const context = await focus()
    if (!context) return { kind: 'none' }
    return known.get(context.workspaceId) ?? { kind: 'loading', workspaceId: context.workspaceId, workspace: context.displayName }
  })
  orca.panels.handle('flow.tick', async ({ workspaceId, stepId, done }) => {
    const ticks = await readTicks(workspaceId)
    if (done) ticks[stepId] = Date.now()
    else delete ticks[stepId]
    await orca.storage.set(ticksKey(workspaceId), ticks)
    return afterChange()
  })

  const afterChange = async (): Promise<FlowView> => {
    // A read that began before the change would answer without it.
    await Promise.allSettled(reading.values())
    return flow()
  }

  const searches = new Map<string, Promise<void>>()
  orca.panels.handle('steps.find', async ({ workspaceId, repo }, { signal }) => {
    const place = await findPlace(workspaceId, repo)
    const key = foundKey(place)
    const search = async (): Promise<void> => {
      const docs = await readDocs(place)
      if (!docs) throw new Error('No CLAUDE.md, AGENTS.md or CONTRIBUTING.md to read')
      const file = await readStepsFile(place)
      const steps = await findSteps(docs, file?.steps ?? [], signal, ask)
      await orca.storage.set(key, { at: Date.now(), docs: docs.hash, steps })
    }
    // A second press, or a second panel, joins the search that runs.
    if (!searches.has(key)) searches.set(key, search().finally(() => searches.delete(key)))
    await searches.get(key)
    return afterChange()
  })
  orca.panels.handle('steps.drop', async ({ workspaceId, repo, name }) => {
    const place = await findPlace(workspaceId, repo)
    const found = await readFound(place)
    if (found) {
      await orca.storage.set(foundKey(place), { ...found, steps: found.steps.filter((s) => s.name !== name) })
    }
    return afterChange()
  })

  orca.events.on('workspace.changed', () => orca.panels.post('flow.changed', { at: Date.now(), workspace: true }))
  orca.events.on('agent.status.changed', changed)
}

/** The steps file; throws when it cannot be used, null when there is none. */
async function readStepsFile(place: Repo): Promise<{ steps: StepDef[] } | null> {
  const own = await place.machine.readText(join(place.path, STEPS_FILE))
  // One file in the main checkout serves all its worktrees, on whatever branch they are.
  const text = own ?? (place.main ? await place.machine.readText(join(place.main, STEPS_FILE)) : null)
  if (text === null) return null
  try {
    return parseSteps(text)
  } catch (error) {
    throw new Error(`${STEPS_FILE}: ${(error as Error).message}`)
  }
}

async function readSteps(
  place: Repo,
  covered: Repo[],
  alone: boolean,
  sessions: Session[],
  ticks: Ticks,
  now: number,
  found: Found | null,
  docs: RepoDocs | null,
  counter: ChangeCounter,
  /** When the pull request of its branch was opened. */
  opened: number | null
): Promise<RepoView> {
  let file: { steps: StepDef[] } | null = null
  let error: string | null = null
  try {
    file = await readStepsFile(place)
  } catch (e) {
    error = (e as Error).message
  }
  const fromFile = file?.steps ?? []
  const names = new Set(fromFile.map((s) => s.name.toLowerCase()))
  const fromAi = (found?.steps ?? []).filter((s) => !names.has(s.name.toLowerCase()))
  // With several repositories side by side, `gh pr create` in one says nothing about the other.
  const here = {
    ran: (dir: string | null) => alone || dir === null || dir === place.path || dir.startsWith(`${place.path}/`),
    repo: (await origin(place))?.repo ?? null
  }
  const changedAfter = async (since: number): Promise<number> =>
    (await Promise.all(covered.map((repo) => counter.count(repo, since)))).reduce((a, b) => a + b, 0)
  const view = async (step: StepDef, all: StepDef[], why: string | null): Promise<StepView> => {
    const id = `${place.name}/${step.name}`
    const manual = isManual(step)
    const tick = ticks[id]
    const run = manual
      ? tick
        ? { startedAt: tick, endedAt: tick, running: false }
        : null
      : (lastRun(step, all, sessions, now, here) ??
        (opened !== null && step.commands.includes(PR) ? { startedAt: opened, endedAt: opened, running: false } : null))
    const changedFiles = run && !run.running && step.recheckAfterChanges ? await changedAfter(run.endedAt) : 0
    const status = stepStatus(step, run, changedFiles)
    return { id, name: step.name, status, at: run?.endedAt ?? null, changedFiles, manual, why }
  }
  // What AI found is in no order, so only the steps file's steps can be passed.
  const own = await Promise.all(fromFile.map((step) => view(step, fromFile, null)))
  const statuses = markPassed(fromFile, own.map((s) => s.status))
  return {
    name: place.name,
    hasFile: file !== null || error !== null,
    steps: await Promise.all([
      // What AI found must not change how the steps file's steps are judged.
      ...own.map((step, i) => ({ ...step, status: statuses[i] })),
      ...fromAi.map((step) => view(step, [...fromFile, ...fromAi], step.why))
    ]),
    search: found ? { at: found.at, docsChanged: docs !== null && docs.hash !== found.docs } : null,
    hasDocs: docs !== null,
    error
  }
}

async function readPlans(places: Repo[], sessions: Session[], now: number): Promise<PlanView[]> {
  const plans: PlanView[] = []
  for (const plan of activePlans(sessions)) {
    if (plan.split('/').includes('..')) continue
    for (const place of places) {
      const markdown = await place.machine.readText(join(place.path, plan))
      if (markdown === null) continue
      const [ledger, todo] = await Promise.all([
        readLedger(place, plan),
        place.machine.readText(join(place.path, TODO_FILE))
      ])
      const records = { ledger, todo: parseTodo(todo ?? '', plan) }
      const view = planView(plan, place.name, markdown, records, sessions, now)
      if (view.tasks.length) plans.push(view)
      break
    }
    if (plans.length === MAX_PLANS) break
  }
  return plans
}
