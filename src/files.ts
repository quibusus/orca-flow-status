// What the flow needs from a machine's disk: session files, repositories, plans. It writes nothing.
import { basename, join, resolve } from 'node:path'
import type { Machine } from './machine'
import { addLine, newSession, type Session } from './transcript'
import { isTrunk } from './flow'
import { STEPS_FILE } from './steps'

const MAX_REPOS = 20
const NEWLINE = 10

/** `main`: the main checkout, for a linked worktree. */
export type Repo = { machine: Machine; name: string; path: string; linked: boolean; main: string | null }

/** The workspace itself, or the repositories directly inside a folder workspace. */
export async function findRepos(machine: Machine, path: string): Promise<Repo[]> {
  const reposAt = async (dirs: string[]): Promise<Repo[]> => {
    const gits = await machine.stat(dirs.map((dir) => join(dir, '.git')))
    const found = dirs.flatMap((dir, i) => (gits[i] ? [{ dir, linked: gits[i].file }] : [])).slice(0, MAX_REPOS)
    return Promise.all(
      found.map(async ({ dir, linked }) => ({
        machine,
        name: basename(dir),
        path: dir,
        linked,
        main: linked ? mainCheckout(dir, await machine.readText(join(dir, '.git'))) : null
      }))
    )
  }
  const self = await reposAt([path])
  if (self.length) return self
  const dirs = (await machine.list(path)).filter((e) => e.dir && !e.name.startsWith('.'))
  return reposAt(dirs.map((e) => join(path, e.name)))
}

function mainCheckout(dir: string, gitFile: string | null): string | null {
  const pointer = /^gitdir:\s*(.+)$/m.exec(gitFile ?? '')?.[1].trim()
  return /^(.+)\/\.git\/worktrees\/[^/]+$/.exec(pointer ? resolve(dir, pointer) : '')?.[1] ?? null
}

/** `rest`: the pieces of a line that is not complete yet. */
type Tail = { offset: number; rest: Buffer[]; session: Session; reading: Promise<void> | null }

/** Session files of one machine, each read once and then only from where the last read stopped. */
export class SessionReader {
  private readonly tails = new Map<string, Tail>()

  constructor(private readonly machine: Machine) {}

  async read(paths: string[]): Promise<Session[]> {
    const root = await this.machine.sessionsRoot()
    const real = await Promise.all(paths.map((path) => this.machine.realpath(path)))
    const dirs = new Set([...paths, ...real].map((p) => join(root, p.replace(/[^a-zA-Z0-9]/g, '-'))))
    const files: string[] = []
    for (const dir of dirs) {
      const entries = await this.machine.list(dir)
      files.push(...entries.filter((e) => !e.dir && e.name.endsWith('.jsonl')).map((e) => join(dir, e.name)))
    }
    const infos = await this.machine.stat(files)
    // One at a time: a first read can be tens of megabytes.
    const sessions: Session[] = []
    for (const [i, file] of files.entries()) {
      const info = infos[i]
      if (info) sessions.push(await this.tail(file, info.size))
    }
    return sessions
  }

  private async tail(file: string, size: number): Promise<Session> {
    let tail = this.tails.get(file)
    if (!tail || size < tail.offset) {
      tail = { offset: 0, rest: [], session: newSession(), reading: null }
      this.tails.set(file, tail)
    }
    const current = tail
    if (size > current.offset || current.reading) {
      current.reading ??= this.advance(file, current, size)
        .catch((error) => {
          // How far it came is not known: begin again next time.
          this.tails.delete(file)
          throw error
        })
        .finally(() => (current.reading = null))
      await current.reading
    }
    return current.session
  }

  private async advance(file: string, tail: Tail, size: number): Promise<void> {
    for await (const chunk of this.machine.bytes(file, tail.offset, size)) {
      // Chunks from another machine are small and a line with an image is not: join it only once.
      if (!chunk.includes(NEWLINE)) {
        tail.rest.push(Buffer.from(chunk))
        continue
      }
      const data = tail.rest.length ? Buffer.concat([...tail.rest, chunk]) : chunk
      let from = 0
      for (let to = data.indexOf(NEWLINE); to !== -1; to = data.indexOf(NEWLINE, from)) {
        addLine(tail.session, data.toString('utf8', from, to))
        from = to + 1
      }
      tail.rest = from < data.length ? [Buffer.from(data.subarray(from))] : []
    }
    // Not the bytes received: another machine leaves images out.
    tail.offset = size
  }
}

export async function currentBranch({ machine, path }: Repo): Promise<string | null> {
  return (await machine.git(path, ['branch', '--show-current']))?.trim() || null
}

/** The origin on its Git host, from any form of URL. */
export async function origin({ machine, path }: Repo): Promise<{ host: string; repo: string } | null> {
  const url = (await machine.git(path, ['config', '--get', 'remote.origin.url']))?.trim() ?? ''
  return parseOrigin(url)
}

export function parseOrigin(url: string): { host: string; repo: string } | null {
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([\w.-]+)(?::\d+(?=\/))?[:/]+(?:.*\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)
  return match && { host: match[1], repo: match[2] }
}

/** The name the current branch has on its remote; null on main and the like, or without a branch. */
export async function pushedBranch({ machine, path }: Repo): Promise<string | null> {
  const list = await machine.git(path, ['for-each-ref', '--format=%(HEAD)%09%(refname:short)%09%(upstream:short)', 'refs/heads'])
  const [, local = '', upstream = ''] = (list ?? '').split('\n').find((l) => l.startsWith('*'))?.split('\t') ?? []
  const pushed = upstream.replace(/^[^/]+\//, '')
  // A new branch may still follow the branch it was made from.
  return [pushed, local].find((name) => !isTrunk(name)) ?? null
}

/** Paths in `git status --porcelain -z`; a rename is followed by the old path, which is skipped. */
export function statusPaths(output: string): string[] {
  const parts = output.split('\0')
  const paths: string[] = []
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue
    paths.push(parts[i].slice(3))
    if (/^(?:[RC].|.[RC])/.test(parts[i])) i++
  }
  return paths
}

/** A list of open work that ticks the tasks of plans. */
export const TODO_FILE = 'TODO.md'

const isFlowFile = (path: string): boolean =>
  path === STEPS_FILE || /^docs\/(?:[\w-]+\/)*plans\//.test(path) || path === TODO_FILE || path.startsWith('.superpowers/')

/** Slow in a large repository, and the same for every `since`. */
const gitStatus = ({ machine, path }: Pick<Repo, 'machine' | 'path'>): Promise<string | null> =>
  machine.git(path, ['status', '--porcelain', '-z', '--untracked-files=all'])

/** Never spend more than about a tenth of the time on counting. */
const REST = 9

type Count = { files: Promise<number>; last: number | null; asking: boolean; due: number }

/**
 * Remembers how many files changed. Only the first count of a kind is waited for; later ones are
 * made in the background, and `changed` tells when the number moved.
 */
export class ChangeCounter {
  private readonly counts = new Map<string, Count>()
  private readonly statuses = new Map<string, Promise<string | null>>()

  constructor(private readonly changed: () => void) {}

  async count(repo: Repo, since: number): Promise<number> {
    const key = `${repo.machine.id}:${repo.path}:${since}`
    let count = this.counts.get(key)
    if (!count) {
      if (this.counts.size > 500) this.counts.clear()
      count = { files: Promise.resolve(0), last: null, asking: false, due: 0 }
      this.counts.set(key, count)
    }
    if (!count.asking && Date.now() >= count.due) this.ask(count, repo, since)
    return count.last ?? count.files
  }

  private ask(count: Count, repo: Repo, since: number): void {
    const began = Date.now()
    count.asking = true
    count.files = changedSince(repo, since, this.status(repo))
    count.files
      .then(
        (files) => {
          const moved = count.last !== null && count.last !== files
          count.last = files
          if (moved) this.changed()
        },
        // The one who waits for it hears of it; a later one tries again.
        () => undefined
      )
      .finally(() => {
        count.asking = false
        count.due = Date.now() + REST * (Date.now() - began)
      })
  }

  /** Counts that start while one runs share it. */
  private status(repo: Repo): Promise<string | null> {
    const key = `${repo.machine.id}:${repo.path}`
    const running = this.statuses.get(key)
    if (running) return running
    const status = gitStatus(repo)
    this.statuses.set(key, status)
    const forget = (): boolean => this.statuses.delete(key)
    status.then(forget, forget)
    return status
  }
}

/**
 * How many files changed after `since`. A file counts when all of this holds: it is uncommitted or in
 * a commit made since (merged-in work is left out), it differs from the commit checked out at
 * `since` (switching branches back and forth rewrites files without changing them), and it was
 * written after `since` (work that was there uncommitted may have been committed since).
 */
export async function changedSince(
  { machine, path: repo }: Repo,
  since: number,
  uncommitted: Promise<string | null> = gitStatus({ machine, path: repo })
): Promise<number> {
  const git = (...args: string[]): Promise<string | null> => machine.git(repo, args)
  const after = `--since=@${Math.floor(since / 1000)}`
  const head = (await git('rev-parse', '--verify', '-q', `HEAD@{${new Date(since).toISOString()}}`))?.trim()
  const [log, status, diff] = await Promise.all([
    git('log', '--first-parent', '--no-merges', after, '--name-only', '--format=', '-z'),
    uncommitted,
    head ? git('diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', head) : null
  ])
  if (status === null) throw new Error(`git status failed in ${repo}`)
  const differs = diff === null ? null : new Set(diff.split('\0'))
  const untracked = new Set(status.split('\0').filter((p) => p.startsWith('?? ')).map((p) => p.slice(3)))
  const paths = [...new Set([...(log ?? '').split('\0').map((p) => p.trim()), ...statusPaths(status)])].filter(
    (path) => path && !isFlowFile(path) && (!differs || differs.has(path) || untracked.has(path))
  )
  const infos = await machine.stat(paths.map((path) => join(repo, path)))
  // Gone: nothing tells when, so it counts.
  return infos.filter((info) => !info || info.mtimeMs > since + 1000).length
}

/** The ledger of a plan, wherever the execution skills put it. */
export async function readLedger({ machine, path }: Repo, plan: string): Promise<string> {
  const base = join(path, '.superpowers/sdd')
  const slug = basename(plan, '.md')
  for (const { name } of await machine.list(base)) {
    if (name !== slug && !name.startsWith(`${slug}-`)) continue
    const owner = (await machine.readText(join(base, name, 'plan-path')))?.trim()
    if (owner ? owner.endsWith(plan) : name === slug) {
      return (await machine.readText(join(base, name, 'progress.md'))) ?? ''
    }
  }
  return ''
}
