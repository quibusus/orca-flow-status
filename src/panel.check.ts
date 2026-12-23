import { defineCheck } from 'orca/testing'
import type { FlowView } from './protocol'

const base = { kind: 'flow' as const, workspaceId: 'w', workspace: 'saved-searches', branch: 'feat/saved-searches', machine: 'devbox', sessions: 2, requests: { total: 0, answered: 0, latest: [] }, openWork: null, pulls: [] }
const hour = 3_600_000
const busy: FlowView = {
  ...base,
  plans: [
    {
      id: 'p',
      title: 'Add saved searches',
      repo: 'core',
      tasks: [
        { id: '1', title: 'Saved search table', status: 'done' },
        { id: '2', title: 'Save button in the filter bar', status: 'likely' },
        { id: '3', title: 'List saved searches endpoint', status: 'running' },
        { id: '4', title: 'Email alerts for new matches', status: 'todo' }
      ]
    }
  ],
  repos: [
    {
      name: 'core',
      hasFile: true,
      hasDocs: true,
      search: { at: Date.now() - hour, docsChanged: true },
      error: null,
      steps: [
        { id: 'a', name: 'Grilling', status: 'done', at: Date.now() - 5 * hour, changedFiles: 0, manual: false, why: null },
        { id: 'b', name: 'Self-review', status: 'outdated', at: Date.now() - hour, changedFiles: 3, manual: false, why: null },
        { id: 'c', name: 'PR', status: 'todo', at: null, changedFiles: 0, manual: false, why: null },
        { id: 'd', name: 'Tested by hand', status: 'todo', at: null, changedFiles: 0, manual: true, why: null },
        { id: 'e', name: 'Glossary check', status: 'todo', at: null, changedFiles: 0, manual: true, why: 'CLAUDE.md: terms go to the glossary before building.' }
      ]
    }
  ]
}
const asks = ['Add a sort toggle', 'Simplify the message', '/code-review', 'fix all', 'commit and push both repos', 'update the PR descriptions', 'is the stack running?', 'rebase on main']
const requests: FlowView = {
  ...busy,
  plans: [],
  requests: { total: 8, answered: 6, latest: asks.map((title, i) => ({ number: i + 1, title, status: i === 7 ? 'running' : i === 3 ? 'started' : 'done' })) },
  pulls: [
    { url: 'https://github.com/o/core/pull/42', repo: 'core', number: 42, error: null, state: { title: 'Add saved searches', createdAt: 1, state: 'open', review: 'changes', checks: { passed: 9, failed: 1, running: 2 }, conflicts: true } },
    { url: 'https://github.com/o/shop/pull/12', repo: 'shop', number: 12, error: null, state: { title: 'Search filters', createdAt: 1, state: 'merged', review: null, checks: { passed: 1, failed: 0, running: 0 }, conflicts: false } },
    { url: 'https://github.com/o/shop/pull/13', repo: 'shop', number: 13, error: 'the gh command was not found', state: null }
  ],
  openWork: { at: Date.now() - hour, items: ['The pull request conflicts with main', 'Add the screenshots'], requestsSince: 1 },
  repos: busy.repos.map((repo) => ({ ...repo, steps: repo.steps.map((s) => (s.name === 'Grilling' ? { ...s, status: 'passed' as const, at: null } : s)) }))
}
const answer = (view: FlowView) => ({ requests: { 'flow.get': () => view, 'flow.peek': () => view } })

export default defineCheck({
  busy: answer(busy),
  requests: answer(requests),
  fresh: answer({ ...base, sessions: 0, plans: [], repos: [{ name: 'core', hasFile: false, hasDocs: true, search: null, steps: [], error: null }] }),
  broken: answer({ ...base, plans: [], repos: [{ name: 'core', hasFile: true, hasDocs: true, search: null, steps: [], error: '.orca-flow.json: step 1 has an unknown field "skill"' }] }),
  remote: answer({ kind: 'unsupported', workspace: 'gpu-box', reason: 'gpu-box did not answer.' }),
  loading: answer({ kind: 'loading', workspaceId: 'w', workspace: 'saved-searches' }),
  none: answer({ kind: 'none' })
})
