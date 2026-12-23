// A machine read through a shell must answer exactly as this computer does.
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { findRepos } from './files'
import { workRoot } from './locate'
import { parseStat, remoteMachine, thisComputer } from './machine'

test('reads the same through a shell, odd names included', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "flow it's $(x) ")))
  try {
    const far = remoteMachine('s', 'box', (script, input = '') => ({ command: 'sh', args: ['-c', script], input }))
    const file = join(dir, "a 'b' $c.txt")
    await writeFile(file, 'hello\nwörld\n')
    await mkdir(join(dir, 'core'))
    execFileSync('git', ['init', '-q', '-b', 'x'], { cwd: join(dir, 'core') })
    await writeFile(join(dir, '.orca-task-folder.json'), '{}')

    const both = async <T>(ask: (m: typeof far) => Promise<T>) => {
      const [near, there] = await Promise.all([ask(thisComputer), ask(far)])
      assert.deepEqual(there, near)
      return near
    }
    assert.equal(await both((m) => m.readText(file)), 'hello\nwörld\n')
    assert.equal(await both((m) => m.readText(join(dir, 'none'))), null)
    assert.equal(await both((m) => m.readText(dir)), null)
    await both(async (m) => (await m.list(dir)).sort((a, b) => (a.name < b.name ? -1 : 1)))
    assert.deepEqual(await both((m) => m.list(join(dir, 'none'))), [])
    await both(async (m) => (await m.stat([file, join(dir, 'none'), dir])).map((i) => i && [i.file, i.size, Math.floor(i.mtimeMs / 1000)]))
    const text = async (m: typeof far) => {
      const parts: Buffer[] = []
      for await (const part of m.bytes(file, 2, 8)) parts.push(part)
      return Buffer.concat(parts).toString('latin1')
    }
    await both(text)
    const image = `{"a":1,"source":{"data":"${'Ab+/'.repeat(500)}="},"b":2}\n{"half":"`
    await writeFile(join(dir, 'image'), image)
    let sent = ''
    for await (const part of far.bytes(join(dir, 'image'), 0, image.length)) sent += part.toString()
    assert.equal(sent, '{"a":1,"source":{"data":""},"b":2}\n{"half":"', 'images stay behind, a half line stays half')
    assert.equal(await both((m) => m.git(join(dir, 'core'), ['branch', '--show-current'])), 'x\n')
    assert.equal(await both((m) => m.git(dir, ['status'])), null)
    // Orca names a member; the task folder around it is what counts.
    assert.equal(await both((m) => workRoot(m, join(dir, 'core'))), dir)
    assert.deepEqual((await findRepos(far, dir)).map((r) => r.name), ['core'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reads GNU and BSD stat', () => {
  const info = parseStat('regular file|5|10|/a|b\nRegular File|6|11|/c\ndirectory|1|2|/d\nregular empty file|0|3|/e')
  assert.deepEqual([...info].map(([p, i]) => [p, i.file, i.size]), [['/a|b', true, 5], ['/c', true, 6], ['/d', false, 1], ['/e', true, 0]])
})
