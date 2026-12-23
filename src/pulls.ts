// Pull requests of the work at hand and their state on GitHub, asked through the person's own `gh`
// on this computer: the machine a workspace is on may not have it.
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { findCommand } from './command'
import type { PullState } from './protocol'

const TIMEOUT_MS = 20_000
const OPEN_MS = 60_000
/** Merged and closed ones hardly change. */
const OVER_MS = 15 * 60_000
const FIELDS = 'number,title,url,state,isDraft,createdAt,reviewDecision,mergeable,statusCheckRollup'

export type Gh = (args: string[]) => Promise<string>

export const ghCli: Gh = async (args) => {
  const gh = await findCommand('gh')
  if (!gh) throw new Error('the gh command was not found')
  return new Promise((resolve, reject) => {
    const options = {
      cwd: tmpdir(),
      timeout: TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      encoding: 'utf8' as const,
      env: { ...process.env, GH_PROMPT_DISABLED: '1' }
    }
    execFile(gh, args, options, (error, stdout, stderr) => {
      if (!error) resolve(stdout)
      else reject(new Error(error.killed ? 'GitHub did not answer in time' : stderr.trim().split('\n')[0] || 'gh failed'))
    })
  })
}

type Check = {
  __typename?: string
  name?: string
  workflowName?: string
  context?: string
  startedAt?: string
  status?: string
  conclusion?: string
  state?: string
}
type Raw = {
  number: number
  title: string
  url: string
  state: string
  isDraft: boolean
  createdAt: string
  reviewDecision?: string
  mergeable?: string
  statusCheckRollup?: Check[] | null
}

const FAILED = ['FAILURE', 'ERROR', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'CANCELLED']

export function countChecks(checks: Check[]): PullState['checks'] {
  // A check that ran again is listed twice: the later one counts.
  const latest = new Map<string, Check>()
  for (const check of checks) {
    const key = check.context ?? `${check.workflowName}/${check.name}`
    const before = latest.get(key)
    if (!before || (check.startedAt ?? '') >= (before.startedAt ?? '')) latest.set(key, check)
  }
  const count = { passed: 0, failed: 0, running: 0 }
  for (const { status, conclusion, state } of latest.values()) {
    const outcome = conclusion || state || ''
    if (FAILED.includes(outcome)) count.failed++
    else if (outcome === 'SUCCESS') count.passed++
    else if ((status && status !== 'COMPLETED') || outcome === 'PENDING' || outcome === 'EXPECTED') count.running++
  }
  return count
}

export function pullState(raw: Raw): PullState {
  const review = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes', REVIEW_REQUIRED: 'required' } as const
  return {
    title: raw.title,
    createdAt: Date.parse(raw.createdAt),
    state: raw.state === 'MERGED' ? 'merged' : raw.state === 'CLOSED' ? 'closed' : raw.isDraft ? 'draft' : 'open',
    review: review[raw.reviewDecision as keyof typeof review] ?? null,
    checks: countChecks(raw.statusCheckRollup ?? []),
    conflicts: raw.mergeable === 'CONFLICTING'
  }
}

/** `https://host/owner/name/pull/12`, and nothing else: it is passed to gh and opened as a link. */
export function parseUrl(url: string): { url: string; repo: string; number: number } | null {
  const match = /^https:\/\/[\w.-]+\/[\w.-]+\/([\w.-]+)\/pull\/(\d+)$/.exec(url)
  return match && { url, repo: match[1], number: Number(match[2]) }
}

type Kept<T> = { value: T | null; error: string | null; due: number; asking: boolean }

/** Remembers what GitHub said. It never makes the panel wait: `changed` tells that there is news. */
export class Pulls {
  private readonly states = new Map<string, Kept<PullState>>()
  private readonly branches = new Map<string, Kept<string[]>>()

  constructor(
    private readonly gh: Gh,
    private readonly changed: () => void
  ) {}

  state(url: string): { state: PullState | null; error: string | null } {
    const { value, error } = this.keep(this.states, url, async () => {
      const state = pullState(JSON.parse(await this.gh(['pr', 'view', url, '--json', FIELDS])) as Raw)
      return { value: state, lasts: lasts(state) }
    })
    return { state: value, error }
  }

  /** Addresses of the pull requests of a branch; `repo` is `host/owner/name`. */
  ofBranch(repo: string, branch: string): string[] {
    const { value } = this.keep(this.branches, `${repo} ${branch}`, async () => {
      const args = ['pr', 'list', '--repo', repo, '--head', branch, '--state', 'all', '--limit', '5', '--json', FIELDS]
      const found = JSON.parse(await this.gh(args)) as Raw[]
      // A branch name can be used again: then only what is open is about this work.
      const open = found.filter((raw) => raw.state === 'OPEN')
      const chosen = open.length ? open : found.slice(0, 1)
      for (const raw of chosen) {
        const state = pullState(raw)
        this.states.set(raw.url, { value: state, error: null, due: Date.now() + lasts(state), asking: false })
      }
      return { value: chosen.map((raw) => raw.url), lasts: OPEN_MS }
    })
    return value ?? []
  }

  private keep<T>(map: Map<string, Kept<T>>, key: string, ask: () => Promise<{ value: T; lasts: number }>): Kept<T> {
    const kept = map.get(key) ?? { value: null, error: null, due: 0, asking: false }
    map.set(key, kept)
    if (!kept.asking && Date.now() >= kept.due) {
      kept.asking = true
      ask()
        .then(
          ({ value, lasts }) => Object.assign(kept, { value, error: null, due: Date.now() + lasts }),
          (error: Error) => Object.assign(kept, { error: error.message, due: Date.now() + OPEN_MS })
        )
        .finally(() => {
          kept.asking = false
          this.changed()
        })
    }
    return kept
  }
}

const lasts = ({ state }: PullState): number => (state === 'merged' || state === 'closed' ? OVER_MS : OPEN_MS)
