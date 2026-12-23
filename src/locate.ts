// Finds the machine and folder of a workspace. Orca gives plugins the workspaces of this computer;
// for those of a paired Orca server its own command line tool is asked.
import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { dirname } from 'node:path'
import { overSsh, thisComputer, type Machine } from './machine'

export type Place = { machine: Machine; path: string; name: string; branch: string | null }
/** `reason`: why its files cannot be read. */
export type Located = Place | { reason: string }

type Row = { id: string; name: string; path: string; branch: string | null; hostId: string | null }
export type Orca = (args: string[]) => Promise<unknown>

export const orcaCli: Orca = async (args) => {
  const bundled = '/Applications/Orca.app/Contents/Resources/bin/orca'
  const command = await access(bundled).then(() => bundled, () => 'orca')
  return new Promise((resolve, reject) => {
    execFile(command, [...args, '--json'], { timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      try {
        const answer = JSON.parse(stdout) as { ok?: boolean; result?: unknown; error?: { message?: string } }
        if (answer.ok) resolve(answer.result)
        else reject(new Error(answer.error?.message ?? 'Orca did not answer'))
      } catch {
        reject(error ?? new Error('Orca did not answer'))
      }
    })
  })
}

type Environment = { id: string; name: string; orcadDeployment?: { sshTargetId?: string } | null }
type Worktree = { id: string; path: string; displayName: string; branch?: string | null }
type Host = { kind: string; id: string; name: string }

export class Locator {
  private readonly machines = new Map<string, Promise<Machine | null>>()
  private readonly known = new Map<string, Place>()

  constructor(
    private readonly orca: Orca = orcaCli,
    private readonly connect: (id: string, name: string) => Promise<Machine> = overSsh
  ) {}

  async locate(workspaceId: string, rows: Row[], displayName = 'This workspace'): Promise<Located> {
    const row = rows.find((r) => r.id === workspaceId)
    if (row) {
      const host = row.hostId ?? 'local'
      if (host === 'local') return { machine: thisComputer, path: row.path, name: row.name, branch: row.branch }
      const machine = await this.machineOf(host)
      return machine
        ? { machine, path: row.path, name: row.name, branch: row.branch }
        : { reason: `Orca has no SSH connection to the machine of ${row.name}.` }
    }
    const before = this.known.get(workspaceId)
    if (before) return before
    const { environments } = (await this.orca(['environment', 'list'])) as { environments: Environment[] }
    const silent: string[] = []
    for (const environment of environments) {
      const answer = (await this.orca(['worktree', 'list', '--environment', environment.id]).catch(() => null)) as {
        worktrees: Worktree[]
      } | null
      if (!answer) {
        silent.push(environment.name)
        continue
      }
      const worktree = answer.worktrees.find((w) => w.id === workspaceId)
      if (!worktree) continue
      const machine = await this.machineOf(`runtime:${environment.id}`, environments)
      if (!machine) return { reason: `${environment.name} is not connected over SSH, so its files cannot be read.` }
      const branch = worktree.branch?.replace(/^refs\/heads\//, '') ?? null
      const place = { machine, path: worktree.path, name: worktree.displayName, branch }
      this.known.set(workspaceId, place)
      return place
    }
    if (silent.length) return { reason: `${silent.join(' and ')} did not answer.` }
    return { reason: `Orca does not say where ${displayName} is.` }
  }

  private machineOf(hostId: string, environments?: Environment[]): Promise<Machine | null> {
    const find = async (): Promise<Machine | null> => {
      let ssh = /^ssh:(.+)$/.exec(hostId)?.[1]
      const runtime = /^runtime:(.+)$/.exec(hostId)?.[1]
      if (runtime) {
        const all = environments ?? ((await this.orca(['environment', 'list'])) as { environments: Environment[] }).environments
        ssh = all.find((e) => e.id === runtime)?.orcadDeployment?.sshTargetId
      }
      if (!ssh) return null
      const { hosts } = (await this.orca(['host', 'list'])) as { hosts: Host[] }
      // Orca names its SSH targets after the Host entries of the SSH config.
      const host = hosts.find((h) => h.kind === 'ssh' && h.id === ssh)
      return host ? this.connect(host.id, host.name) : null
    }
    let machine = this.machines.get(hostId)
    if (!machine) {
      machine = find()
      this.machines.set(hostId, machine)
      const forget = (): boolean => this.machines.delete(hostId)
      machine.then((m) => m ?? forget(), forget)
    }
    return machine
  }
}

/** Orca names one member of a multi-repository task as the workspace; the work is in its folder. */
export async function workRoot(machine: Machine, path: string): Promise<string> {
  const parent = dirname(path)
  const [marker] = await machine.stat([`${parent}/.orca-task-folder.json`])
  return marker?.file ? parent : path
}
