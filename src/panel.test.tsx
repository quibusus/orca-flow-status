import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { FlowView } from './protocol'

const view = (status: 'todo' | 'done'): FlowView => ({
  kind: 'flow', workspaceId: 'w', workspace: 'shop', branch: 'feat', machine: null, sessions: 1, plans: [], requests: { total: 0, answered: 0, latest: [] }, openWork: null, pulls: [],
  repos: [{ name: 'shop', hasFile: true, hasDocs: true, search: null, error: null, steps: [{ id: 'shop/QA', name: 'QA', status, at: status === 'done' ? 1 : null, changedFiles: 0, manual: true, why: null }] }]
})

test('ticks a manual step and asks again when the worker says so', async () => {
  let status: 'todo' | 'done' = 'todo'
  const host = mockHost({
    requests: {
      'flow.peek': () => view(status),
      'flow.get': () => view(status),
      'flow.tick': ({ stepId, done }) => {
        assert.equal(stepId, 'shop/QA')
        status = done ? 'done' : 'todo'
        return view(status)
      }
    }
  })
  const ui = await mount(panel, { host })
  await ui.press({ text: 'Mark done' })
  assert.ok(ui.find({ text: 'Clear' }))
  status = 'todo'
  await ui.post('flow.changed', { at: 1 })
  assert.ok(ui.find({ text: 'Mark done' }))
  assert.deepEqual(ui.errors, [])
  assert.deepEqual(ui.warnings, [])
  assert.deepEqual(ui.refusals, [])
  await ui.unmount()
})

test('searches with AI only when asked, and shows why it failed', async () => {
  const host = mockHost({
    requests: {
      'flow.peek': () => view('todo'),
      'flow.get': () => view('todo'),
      'steps.find': () => {
        throw new Error('Claude took too long')
      }
    }
  })
  const ui = await mount(panel, { host })
  const searches = () => host.callsOf('plugin.request').filter((c) => JSON.stringify(c).includes('steps.find')).length
  assert.equal(searches(), 0)
  await ui.press({ text: 'Find steps with AI' })
  assert.equal(searches(), 1)
  assert.ok(ui.find({ text: /took too long/ }))
  assert.ok(ui.find({ text: 'Find steps with AI' }))
  await ui.unmount()
})

test('switching shows the other workspace at once, and a late answer about the one before is dropped', async () => {
  const named = (workspace: string): FlowView => ({ ...view('todo'), workspaceId: workspace, workspace }) as FlowView
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))
  let focus = 'first'
  let slow = 0
  const host = mockHost({
    requests: {
      'flow.peek': () => ({ kind: 'loading' as const, workspaceId: focus, workspace: focus }),
      'flow.get': async () => {
        const asked = named(focus)
        await wait(slow)
        return asked
      }
    }
  })
  const ui = await mount(panel, { host })
  try {
    assert.ok(ui.find({ text: 'first' }))
    // An answer about the first one is on its way when the person switches.
    slow = 150
    const late = ui.post('flow.changed', { at: 1 })
    await wait(20)
    focus = 'second'
    slow = 400
    const next = ui.post('flow.changed', { at: 2, workspace: true })
    await wait(50)
    assert.ok(ui.find({ text: 'second' }))
    assert.equal(ui.findAll({ text: 'Mark done' }).length, 0)
    await wait(150)
    assert.equal(ui.findAll({ text: 'first' }).length, 0)
    await Promise.all([late, next])
    await wait(300)
    assert.ok(ui.find({ text: 'second' }))
    assert.ok(ui.find({ text: 'Mark done' }))
  } finally {
    await ui.unmount()
  }
})
