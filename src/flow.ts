// Decides what is done from the events of a workspace's sessions. No I/O.
import type { OpenWorkView, PlanView, RequestsView, RequestView, StepStatus, TaskStatus, TaskView } from './protocol'
import { isManual, type StepDef } from './steps'
import { ledgerEntries, type FlowEvent, type Session } from './transcript'

/** A turn that wrote nothing for this long is over, whatever the file says. */
const STALE_TURN_MS = 30 * 60_000
const MAX_TASKS = 60
const MAX_REQUESTS = 40
/** After this many more requests a list of open work says little about now. */
const OPEN_WORK_LASTS = 10

export function isLive(session: Session, now: number): boolean {
  return session.open && now - session.lastAt < STALE_TURN_MS
}

/**
 * The sessions, and the events in them, that belong to the work at hand. A linked worktree or a
 * folder workspace is one piece of work. A main checkout is reused for many: there, only sessions
 * that were on the current branch count, and what they did on another feature branch does not.
 */
export function relevantSessions(sessions: Session[], branch: string | null, dedicated: boolean): Session[] {
  if (dedicated || !branch) return sessions
  if (isTrunk(branch)) {
    const last = sessions.reduce<Session | null>((a, b) => (!a || b.lastAt > a.lastAt ? b : a), null)
    return last ? [last] : []
  }
  return sessions
    .filter((session) => session.branches.has(branch))
    .map((session) => ({
      ...session,
      events: session.events.filter((e) => e.branch === branch || isTrunk(e.branch)),
      openWork: session.openWork?.branch === branch ? session.openWork : null
    }))
}

export const isTrunk = (branch: string): boolean => ['', 'HEAD', 'main', 'master'].includes(branch)

/** The repository looked at. */
export type Here = {
  /** Whether a command that ran in `dir` (null: unknown) can count for it. */
  ran: (dir: string | null) => boolean
  /** `owner/name` on its Git host. */
  repo: string | null
}
const anywhere: Here = { ran: () => true, repo: null }

export const PR = 'gh pr create'
/** `npx prettier` and `pnpm exec prettier` are `prettier`. */
const RUNNER = /^(?:npx|bunx|pnpm exec|pnpm dlx|yarn exec|yarn dlx)\s+/
const starts = (text: string, want: string): boolean => text === want || text.startsWith(`${want} `)

function matches(step: StepDef, event: FlowEvent, here: Here): boolean {
  switch (event.kind) {
    case 'skill':
      return step.skills.some((s) => {
        const want = s.replace(/^\//, '')
        return event.name === want || event.name.endsWith(`:${want}`)
      })
    case 'agent':
      return step.agents.some((a) => event.type === a || event.type.endsWith(`:${a}`))
    case 'command':
      return step.commands.some((want) =>
        event.commands.some((c) => here.ran(c.dir) && (starts(c.text, want) || starts(c.text.replace(RUNNER, ''), want)))
      )
    case 'pr':
      return step.commands.includes(PR) && event.repo.toLowerCase() === here.repo?.toLowerCase()
    default:
      return false
  }
}

/** "fix all" right after a review asks for its findings to be fixed. */
const FIXES = /^(?:(?:also|please|now)[,.]?\s+)?fix(?:\s+(?:all|it|them|these|those|everything|what you found|(?:the\s+)?(?:code[- ]?review|review|findings|issues)))*(?=$|[,.;!]|\s+(?:and|then|findings)\b)/i

export type StepRun = { startedAt: number; endedAt: number; running: boolean }

/**
 * The latest run of a step. A review may fix what it finds, so a step with a skill or subagent lasts
 * until the person speaks again, another such step starts, or a plan task starts; changes after that
 * are not covered by it. "Fix all" as the first thing they say is still part of it. A step with only commands is over when its command answers.
 */
export function lastRun(
  step: StepDef,
  all: StepDef[],
  sessions: Session[],
  now: number,
  here: Here = anywhere
): StepRun | null {
  let best: StepRun | null = null
  const lasts = step.skills.length + step.agents.length > 0
  for (const session of sessions) {
    const { events, failed, answered } = session
    const usable = (e: FlowEvent): boolean => !('callId' in e && e.callId && failed.has(e.callId))
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (!usable(event) || !matches(step, event, here)) continue
      const callId = 'callId' in event ? event.callId : undefined
      const pending = callId !== undefined && !answered.has(callId)
      let next: FlowEvent | undefined
      let running: boolean
      if (!lasts) {
        running = pending && isLive(session, now)
        if (pending && !running) continue
      } else {
        // Typed as a command it counts from its result: without one it proves nothing.
        const result = callId === undefined ? undefined : session.typed.get(callId)
        if (result === null) {
          if (now - session.lastAt >= STALE_TURN_MS) continue
          if (!best || event.at > best.startedAt) best = { startedAt: event.at, endedAt: session.lastAt, running: true }
          break
        }
        const later = events.slice(i + 1).filter((e) => e.at >= (result ?? 0))
        const reply = later.find((e) => e.kind === 'prompt')
        const fixes = reply?.kind === 'prompt' && FIXES.test(reply.text) ? reply : null
        next = later
          .find(
            (e) =>
              (e.kind === 'prompt' && e !== fixes) ||
              (e.kind === 'task' && e.state === 'started') ||
              // Not commands: a review runs the linter too.
              (e.kind !== 'command' && e.kind !== 'pr' && usable(e) && all.some((other) => other !== step && matches(other, e, here)))
          )
        running = !next && isLive(session, now)
      }
      const endedAt = !lasts ? event.at : (next?.at ?? session.lastAt)
      if (!best || event.at > best.startedAt) best = { startedAt: event.at, endedAt, running }
      break
    }
  }
  return best
}

export function stepStatus(step: StepDef, run: StepRun | null, changedFiles: number): StepStatus {
  if (!run) return 'todo'
  if (run.running) return 'running'
  return step.recheckAfterChanges && changedFiles > 0 ? 'outdated' : 'done'
}

/**
 * Early steps nobody took are not pending once a later one ran. A step that must be repeated after
 * changes is a check: a pull request opened without it still lacks it.
 */
export function markPassed(steps: StepDef[], statuses: StepStatus[]): StepStatus[] {
  const last = statuses.findLastIndex((status, i) => status !== 'todo' && !isManual(steps[i]))
  return statuses.map((status, i) =>
    status === 'todo' && i < last && !isManual(steps[i]) && !steps[i].recheckAfterChanges ? 'passed' : status
  )
}

type Asked = { at: number; title: string; status: RequestView['status'] }

function asked(sessions: Session[], now: number): Asked[] {
  // A forked session repeats what was said before the fork.
  const all = new Map<string, Asked>()
  for (const session of sessions) {
    const live = isLive(session, now)
    const prompts = session.events.filter((e) => e.kind === 'prompt')
    prompts.forEach((prompt, i) => {
      if (!prompt.text) return
      // Agreeing with a proposal continues the request before it.
      let end = i
      while (prompts[end + 1] && !prompts[end + 1].text) end++
      const { state } = prompts[end]
      const working = live && (state === 'pending' || end === prompts.length - 1)
      const status = working ? 'running' : state === 'answered' ? 'done' : 'started'
      all.set(`${prompt.at} ${prompt.text}`, { at: prompt.at, title: prompt.text, status })
    })
  }
  return [...all.values()].sort((a, b) => a.at - b.at)
}

/** Pull requests the sessions created, newest first. */
export function createdPulls(sessions: Session[]): string[] {
  const created = sessions.flatMap(({ events }) => events.flatMap((e) => (e.kind === 'pr' ? e : [])))
  return [...new Set(created.sort((a, b) => b.at - a.at).map((e) => e.url))]
}

export function requestsView(sessions: Session[], now: number): RequestsView {
  const all = asked(sessions, now)
  return {
    total: all.length,
    answered: all.filter((r) => r.status === 'done').length,
    latest: all.map(({ title, status }, i) => ({ number: i + 1, title, status })).slice(-MAX_REQUESTS)
  }
}

export function openWorkView(sessions: Session[], now: number): OpenWorkView | null {
  const last = sessions.reduce<Session['openWork']>(
    (best, { openWork }) => (openWork && (!best || openWork.at > best.at) ? openWork : best),
    null
  )
  if (!last) return null
  const requestsSince = asked(sessions, now).filter((r) => r.at > last.at).length
  return requestsSince > OPEN_WORK_LASTS ? null : { at: last.at, items: last.items, requestsSince }
}

/** The plans this work is about: written or worked on here, else the one last looked at. */
export function activePlans(sessions: Session[]): string[] {
  const worked = new Map<string, number>()
  const seen = new Map<string, number>()
  for (const { events } of sessions) {
    for (const event of events) {
      if (event.kind === 'plan') {
        seen.set(event.plan, Math.max(event.at, seen.get(event.plan) ?? 0))
        if (event.wrote) worked.set(event.plan, Math.max(event.at, worked.get(event.plan) ?? 0))
      } else if (event.kind === 'task' && event.plan) {
        worked.set(event.plan, Math.max(event.at, worked.get(event.plan) ?? 0))
      }
    }
  }
  const newest = (map: Map<string, number>): string[] => [...map].sort((a, b) => b[1] - a[1]).map(([plan]) => plan)
  return worked.size ? newest(worked) : newest(seen).slice(0, 1)
}

type PlanTask = { id: string; title: string; ticked: boolean }

export function parsePlan(markdown: string): { title: string | null; tasks: PlanTask[] } {
  let title: string | null = null
  let fence: string | null = null
  const tasks: (PlanTask & { boxes: number; done: number })[] = []
  const loose: PlanTask[] = []
  for (const line of markdown.split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (mark && !fence) {
      fence = mark
      continue
    }
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = null
      continue
    }
    if (!title) title = /^#\s+(.+)/.exec(line)?.[1].trim() ?? null
    const heading = /^#{2,4}\s+Task\s+(\d+(?:\.\d+)?)\s*[:.\u2014\u2013-]\s*(.+)/i.exec(line)
    if (heading) {
      tasks.push({ id: heading[1], title: heading[2].trim(), ticked: false, boxes: 0, done: 0 })
      continue
    }
    const box = /^\s*[-*]\s+\[([ xX])\]\s+(.+)/.exec(line)
    if (!box) continue
    const ticked = box[1] !== ' '
    const task = tasks.at(-1)
    if (task) {
      task.boxes++
      if (ticked) task.done++
    } else loose.push({ id: `box-${loose.length + 1}`, title: box[2].trim(), ticked })
  }
  if (!tasks.length) return { title, tasks: loose.slice(0, MAX_TASKS) }
  return {
    title,
    tasks: tasks.slice(0, MAX_TASKS).map((t) => ({ id: t.id, title: t.title, ticked: t.boxes > 0 && t.boxes === t.done }))
  }
}

/**
 * What a TODO list says about a plan's tasks: true when ticked, false when open. The section that
 * links to the plan first is about it; `Task 3a` and `Task 3b` are both task 3.
 */
export function parseTodo(markdown: string, plan: string): Map<string, boolean> {
  const tasks = new Map<string, boolean>()
  for (const section of markdown.split(/^(?=#{1,6}\s)/m)) {
    const link = /\]\(\s*(?:\.\/)?([^)#\s]*\bplans\/[^)#\s]+\.md)/.exec(section)?.[1]
    if (link !== plan) continue
    for (const [, box, task] of section.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+\**Task (\d+(?:\.\d+)?)[a-z]?\b/gm)) {
      tasks.set(task, box !== ' ' && tasks.get(task) !== false)
    }
  }
  return tasks
}

export function planView(
  plan: string,
  repo: string,
  markdown: string,
  records: { ledger: string; todo: Map<string, boolean> },
  sessions: Session[],
  now: number
): PlanView {
  const { title, tasks } = parsePlan(markdown)
  const done = new Set<string>()
  const started = new Map<string, { at: number; live: boolean }>()
  for (const entry of ledgerEntries(records.ledger)) {
    if (entry.state === 'done') done.add(entry.task)
    else if (!started.has(entry.task)) started.set(entry.task, { at: 0, live: false })
  }
  for (const [task, ticked] of records.todo) if (ticked) done.add(task)
  for (const session of sessions) {
    const live = isLive(session, now)
    for (const event of session.events) {
      if (event.kind !== 'task' || event.plan !== plan) continue
      if (event.callId && session.failed.has(event.callId)) continue
      if (event.state === 'started') {
        const before = started.get(event.task)
        if (!before || event.at >= before.at) started.set(event.task, { at: event.at, live })
      } else if (!event.callId || session.answered.has(event.callId)) done.add(event.task)
    }
  }
  const lastStarted = tasks.reduce((last, task, i) => (started.has(task.id) || done.has(task.id) ? i : last), -1)
  const view = tasks.map((task, i): TaskView => {
    let status: TaskStatus = 'todo'
    const start = started.get(task.id)
    if (task.ticked || done.has(task.id)) status = 'done'
    // A list that keeps the task open knows better than a guess.
    else if (start) status = i < lastStarted && !records.todo.has(task.id) ? 'likely' : start.live && i >= lastStarted ? 'running' : 'started'
    return { id: task.id, title: clip(task.title), status }
  })
  return { id: `${repo}/${plan}`, title: clip(title ?? plan), repo, tasks: view }
}

const clip = (text: string): string => (text.length > 160 ? `${text.slice(0, 159)}\u2026` : text)
