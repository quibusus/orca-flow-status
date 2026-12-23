// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.

/**
 * `outdated`: it ran, but files changed afterwards. `passed`: no sign of it, while a later step ran, so
 * nobody is waiting for it.
 */
export type StepStatus = 'todo' | 'running' | 'done' | 'outdated' | 'passed'

export type StepView = {
  id: string
  name: string
  status: StepStatus
  /** When it last ran, in ms; null when it never did. */
  at: number | null
  /** Files changed since, for `outdated`. */
  changedFiles: number
  /** Nothing can detect this step: the person ticks it. */
  manual: boolean
  /** For a step AI found: the rule it comes from. Null for a step in the steps file. */
  why: string | null
}

/** `likely`: a later task started, but nothing recorded this one as complete. */
export type TaskStatus = 'todo' | 'running' | 'started' | 'likely' | 'done'

export type TaskView = { id: string; title: string; status: TaskStatus }

export type PlanView = { id: string; title: string; repo: string; tasks: TaskView[] }

/** What the person asked for. `started` is a request that was stopped before its answer. */
export type RequestView = { number: number; title: string; status: 'running' | 'started' | 'done' }

export type RequestsView = {
  total: number
  answered: number
  /** The latest ones, oldest first. */
  latest: RequestView[]
}

/** The last list of open work the agent ended a turn with. */
export type OpenWorkView = {
  at: number
  items: string[]
  /** Requests made after it: the more, the less it can be trusted. */
  requestsSince: number
}

/** What GitHub says about a pull request. */
export type PullState = {
  title: string
  createdAt: number
  state: 'draft' | 'open' | 'merged' | 'closed'
  /** Null when no review is asked for. */
  review: 'approved' | 'changes' | 'required' | null
  checks: { passed: number; failed: number; running: number }
  conflicts: boolean
}

export type PullView = {
  url: string
  repo: string
  number: number
  /** Null until GitHub answered. */
  state: PullState | null
  /** Why the last question failed; `state` is then what was known before. */
  error: string | null
}

export type RepoView = {
  name: string
  hasFile: boolean
  /** The steps file's steps, then those AI found. */
  steps: StepView[]
  /** The last search for steps with AI; null when there was none. */
  search: { at: number; docsChanged: boolean } | null
  /** There is documentation to search. */
  hasDocs: boolean
  /** Set when the steps file exists but cannot be used. */
  error: string | null
}

export type FlowView =
  | { kind: 'none' }
  /** Its first read is not finished. */
  | { kind: 'loading'; workspaceId: string; workspace: string }
  | { kind: 'unsupported'; workspace: string; reason: string }
  | {
      kind: 'flow'
      workspaceId: string
      workspace: string
      branch: string | null
      /** The other computer it was read from; null for this one. */
      machine: string | null
      plans: PlanView[]
      requests: RequestsView
      openWork: OpenWorkView | null
      pulls: PullView[]
      repos: RepoView[]
      /** Claude Code sessions that were read for this workspace. */
      sessions: number
    }

declare module 'orca' {
  interface PluginRequests {
    /** Where the focused workspace stands now. */
    'flow.get': { output: FlowView }
    /** What is already known of the focused workspace, without reading anything. */
    'flow.peek': { output: FlowView }
    /** Ticks or unticks a manual step. */
    'flow.tick': { input: { workspaceId: string; stepId: string; done: boolean }; output: FlowView }
    /** Asks Claude for steps the repository's documentation describes. Costs tokens. */
    'steps.find': { input: { workspaceId: string; repo: string }; output: FlowView }
    /** Forgets one step AI found. */
    'steps.drop': { input: { workspaceId: string; repo: string; name: string }; output: FlowView }
  }
  interface PluginPanelEvents {
    /** Something happened that may have moved the flow; the panel asks again. */
    'flow.changed': { at: number; workspace?: boolean }
  }
}
