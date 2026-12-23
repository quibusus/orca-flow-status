import { assert, test } from 'orca/testing'
import { parseOrigin } from './files'
import { countChecks, parseUrl, Pulls } from './pulls'

const raw = (over: object = {}) => ({ number: 4, title: 'T', url: 'https://github.com/o/shop/pull/4', state: 'OPEN', isDraft: false, createdAt: '1970-01-01T00:00:00.007Z', reviewDecision: '', mergeable: 'CONFLICTING', statusCheckRollup: [], ...over })

test('counts checks once, by their last run', () => {
  const run = (name: string, startedAt: string, status: string, conclusion: string) => ({ name, workflowName: 'CI', startedAt, status, conclusion })
  assert.deepEqual(
    countChecks([run('a', '2', 'COMPLETED', 'SUCCESS'), run('a', '1', 'COMPLETED', 'FAILURE'), run('b', '1', 'IN_PROGRESS', ''), run('c', '1', 'COMPLETED', 'SKIPPED'), { context: 'x', state: 'ERROR' }, { context: 'y', state: 'PENDING' }]),
    { passed: 1, failed: 1, running: 2 }
  )
})

test('asks in the background, once, and keeps what it knew when GitHub fails', async () => {
  const asked: string[] = []
  let answer: () => string = () => JSON.stringify([raw({ state: 'CLOSED', number: 3 }), raw()])
  let news = 0
  const pulls = new Pulls(async (args) => (asked.push(args.slice(0, 2).join(' ')), answer()), () => news++)
  assert.deepEqual(pulls.ofBranch('github.com/o/shop', 'feat'), [])
  assert.deepEqual(pulls.ofBranch('github.com/o/shop', 'feat'), [])
  await new Promise((done) => setTimeout(done, 5))
  const [url] = pulls.ofBranch('github.com/o/shop', 'feat')
  assert.deepEqual(pulls.state(url).state, { title: 'T', createdAt: 7, state: 'open', review: null, checks: { passed: 0, failed: 0, running: 0 }, conflicts: true })
  assert.deepEqual([asked, news], [['pr list'], 1], 'the list already said the state')
  answer = () => {
    throw new Error('no login')
  }
  assert.deepEqual(pulls.state('https://github.com/o/shop/pull/9'), { state: null, error: null })
  await new Promise((done) => setTimeout(done, 5))
  assert.equal(pulls.state('https://github.com/o/shop/pull/9').error, 'no login')
})

test('reads addresses', () => {
  for (const url of ['git@acme.ghe.com:Org/shop.git', 'ssh://git@acme.ghe.com:22/Org/shop.git', 'https://u:p@acme.ghe.com/Org/shop', 'https://acme.ghe.com/Org/shop/']) {
    assert.deepEqual(parseOrigin(url), { host: 'acme.ghe.com', repo: 'Org/shop' }, url)
  }
  assert.equal(parseUrl('https://github.com/o/shop/pull/4')?.number, 4)
  for (const url of ['--web', 'http://github.com/o/s/pull/4', 'https://github.com/o/s/pull/4/files']) assert.equal(parseUrl(url), null)
})
