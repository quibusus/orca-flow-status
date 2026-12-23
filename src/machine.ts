// Reads files and runs git on this computer or, over the person's own SSH setup, on another one.
// Only reads. Another machine needs nothing but a shell, git and the usual small tools.
import { execFile, spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createGunzip } from 'node:zlib'

const MAX_TEXT = 1024 * 1024
const MAX_OUTPUT = 16 * 1024 * 1024
const TIMEOUT_MS = 20_000
/** sshd allows 10 sessions on one connection by default. */
const MAX_SSH = 6

export type Entry = { name: string; dir: boolean }
export type Info = { file: boolean; size: number; mtimeMs: number }

export interface Machine {
  /** Tells machines apart in stored keys; empty for this computer. */
  readonly id: string
  /** Null for this computer. */
  readonly name: string | null
  /** The text of a file; null when it is missing or too large to be what we expect. */
  readText(path: string): Promise<string | null>
  list(dir: string): Promise<Entry[]>
  /** In the order asked; null for what is missing. */
  stat(paths: string[]): Promise<(Info | null)[]>
  realpath(path: string): Promise<string>
  /** Where Claude Code keeps its sessions. */
  sessionsRoot(): Promise<string>
  /** Lines of a session file, from byte `from` up to `to`. Images in them may be left out. */
  bytes(path: string, from: number, to: number): AsyncIterable<Buffer>
  /** Null when git reports an error. */
  git(repo: string, args: string[]): Promise<string | null>
}

/** The machine could not be asked. Never to be mistaken for "there is no such file". */
export class Unreachable extends Error {}

// A repository's config can name a program for fsmonitor: never start it.
const GIT = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false']

export const thisComputer: Machine = {
  id: '',
  name: null,
  async readText(path) {
    try {
      const info = await stat(path)
      return info.isFile() && info.size <= MAX_TEXT ? await readFile(path, 'utf8') : null
    } catch {
      return null
    }
  },
  async list(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    return entries.map((e) => ({ name: e.name, dir: e.isDirectory() }))
  },
  stat: (paths) =>
    Promise.all(
      paths.map((path) =>
        stat(path).then(
          (i) => ({ file: i.isFile(), size: i.size, mtimeMs: i.mtimeMs }),
          () => null
        )
      )
    ),
  realpath: (path) => realpath(path).catch(() => path),
  sessionsRoot: async () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'),
  bytes: (path, from, to) => createReadStream(path, { start: from, end: to - 1, highWaterMark: 1024 * 1024 }),
  git: (repo, args) =>
    new Promise((resolve) => {
      const options = { cwd: repo, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, encoding: 'utf8' as const }
      execFile('git', [...GIT, ...args], options, (error, stdout) => resolve(error ? null : stdout))
    })
}

const quote = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`

/** What `stat` prints, by path: GNU and BSD spell the format differently. */
export function parseStat(output: string): Map<string, Info> {
  const found = new Map<string, Info>()
  for (const line of output.split('\n')) {
    const match = /^([^|]*)\|(\d+)\|(\d+)\|(.+)$/.exec(line)
    if (!match) continue
    const file = /^regular/i.test(match[1])
    found.set(match[4], { file, size: Number(match[2]), mtimeMs: Number(match[3]) * 1000 })
  }
  return found
}

/** Runs a shell script elsewhere; tests pass their own. */
export type Remote = (script: string, input?: string) => { command: string; args: string[]; input: string }

let sockets: Promise<string> | null = null
/** One connection per machine, shared by all calls and closed by ssh after a minute unused. */
const socketDir = (): Promise<string> => (sockets ??= mkdtemp('/tmp/orca-flow-'))

export async function closeConnections(): Promise<void> {
  const dir = sockets
  sockets = null
  if (dir) await rm(await dir, { recursive: true, force: true })
}

export async function overSsh(id: string, name: string): Promise<Machine> {
  const dir = await socketDir()
  const options = [
    // Never ask for a password or a new host key: nobody would see the question.
    'BatchMode=yes',
    'ConnectTimeout=8',
    'ServerAliveInterval=5',
    'ControlMaster=auto',
    `ControlPath=${dir}/%C`,
    'ControlPersist=60',
    'ClearAllForwardings=yes'
  ]
  return remoteMachine(id, name, (script, input = '') => ({
    command: 'ssh',
    args: ['-T', ...options.flatMap((o) => ['-o', o]), '--', name, `exec sh -c ${quote(script)}`],
    input
  }))
}

/** Most of a session file is screenshots, which nothing here reads: they are not worth sending. */
const NO_IMAGES = String.raw`s/"(data|base64)":"[A-Za-z0-9+\/=]{1000,}+"/"$1":""/g`

export function remoteMachine(id: string, name: string, remote: Remote): Machine {
  let active = 0
  const waiting: (() => void)[] = []
  const enter = async (): Promise<void> => {
    if (active >= MAX_SSH) await new Promise<void>((go) => waiting.push(go))
    else active++
  }
  const leave = (): void => {
    const next = waiting.shift()
    if (next) next()
    else active--
  }
  const unreachable = (detail: string): Unreachable => {
    const last = detail.trim().split('\n').at(-1)?.slice(0, 200)
    return new Unreachable(`Could not read ${name} over SSH${last ? `: ${last}` : ''}`)
  }

  /** The output, or null when the script itself failed. ssh reports its own failures as 255. */
  async function run(script: string, input?: string): Promise<string | null> {
    await enter()
    try {
      const call = remote(script, input)
      return await new Promise((resolve, reject) => {
        const child = execFile(
          call.command,
          call.args,
          { timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, encoding: 'utf8' },
          (error, stdout, stderr) => {
            if (!error) resolve(stdout)
            else if (typeof error.code === 'number' && error.code !== 255) resolve(null)
            else reject(unreachable(error.killed ? 'no answer in time' : stderr || error.message))
          }
        )
        child.stdin?.on('error', () => undefined)
        child.stdin?.end(call.input)
      })
    } finally {
      leave()
    }
  }

  let root: Promise<string> | null = null
  return {
    id,
    name,
    readText: (path) => {
      const p = quote(path)
      return run(`[ -f ${p} ] && [ "$(wc -c < ${p})" -le ${MAX_TEXT} ] || exit 3; cat ${p}`)
    },
    async list(dir) {
      const names = (await run(`LC_ALL=C ls -1ap ${quote(dir)} 2>/dev/null`)) ?? ''
      return names
        .split('\n')
        .filter((n) => n && n !== './' && n !== '../')
        .map((n) => ({ name: n.replace(/\/$/, ''), dir: n.endsWith('/') }))
    },
    async stat(paths) {
      if (!paths.length) return []
      const script = `if stat -c %s / >/dev/null 2>&1; then f=-c; p='%F|%s|%Y|%n'; else f=-f; p='%HT|%z|%m|%N'; fi
LC_ALL=C xargs -0 stat -L $f "$p" 2>/dev/null || :`
      const found = parseStat((await run(script, paths.map((p) => `${p}\0`).join(''))) ?? '')
      return paths.map((p) => found.get(p) ?? null)
    },
    realpath: async (path) => (await run(`cd ${quote(path)} && pwd -P`))?.trim() || path,
    sessionsRoot: () => {
      root ??= run('printf %s "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"').then((r) => r ?? '')
      // A failed first try must not stick.
      root.catch(() => (root = null))
      return root
    },
    async *bytes(path, from, to) {
      await enter()
      const part = `tail -c +${from + 1} ${quote(path)} | head -c ${to - from}`
      const call = remote(
        `if command -v perl >/dev/null 2>&1; then ${part} | perl -pe ${quote(NO_IMAGES)} | gzip -1; else ${part} | gzip -1; fi`
      )
      const child = spawn(call.command, call.args, { stdio: ['ignore', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString()).slice(-2000)))
      const closed = new Promise<number | null>((resolve) => {
        child.on('close', resolve)
        child.on('error', () => resolve(255))
      })
      try {
        yield* child.stdout.pipe(createGunzip()) as AsyncIterable<Buffer>
        if ((await closed) !== 0) throw unreachable(stderr)
      } catch (error) {
        throw error instanceof Unreachable ? error : unreachable(stderr)
      } finally {
        child.kill()
        leave()
      }
    },
    git: (repo, args) => run(`cd ${quote(repo)} && git ${[...GIT, ...args].map(quote).join(' ')}`)
  }
}
