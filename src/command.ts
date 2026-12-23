import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

/** Where a command is; null when it is not installed. */
export async function findCommand(name: string): Promise<string | null> {
  // An app started from the Dock does not have the shell's PATH.
  const dirs = [
    ...(process.env.PATH ?? '').split(delimiter),
    join(homedir(), '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin'
  ]
  for (const dir of dirs) {
    if (!dir) continue
    const path = join(dir, name)
    if (await access(path).then(() => true, () => false)) return path
  }
  return null
}
