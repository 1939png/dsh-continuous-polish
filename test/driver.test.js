import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { createDriver, defaultView, retryDelay, SOURCE } from '../lib/driver.js'
import { apply, makeRoute } from '../lib/index.js'

const human = { id: 'u', source: { kind: 'user' } }
function setup(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const agents = new Map()
  const add = (id, header = {}) => {
    const a = {
      id, status: 'idle', session: { header }, calls: [],
      inbox: { nextStep: [], nextTurn: [], remove(id) {
        for (const q of [this.nextStep, this.nextTurn]) {
          const index = q.findIndex(message => message.id === id)
          if (index !== -1) q.splice(index, 1)
        }
      } },
      cancel(cause) { this.calls.push(['cancel', cause]) },
      followup(message) { this.calls.push(['followup', message]); this.inbox.nextTurn.push(message) },
      steer(message) { this.calls.push(['steer', message]); this.inbox.nextStep.push(message) },
    }
    agents.set(id, a)
    return a
  }
  let serial = 0
  const driver = createDriver({ lookup: id => agents.get(id), wrap: op => op(), message: reason => ({ id: `p${++serial}`, reason, source: { kind: SOURCE } }) })
  const event = (a, type, data) => driver.event(a, { type, data })
  let turn = 0
  const end = (a, reason = { kind: 'completed' }) => {
    event(a, 'turn/start'); event(a, 'step/start'); event(a, 'turn/end', { turn: ++turn, reason }); driver.idle(a)
  }
  const start = (a, input = human) => { driver.operate(a.id, 'arm', true); driver.insert(a, input); driver.claim(a, input) }
  t.after(() => driver.close())
  return { add, driver, event, start, end, tick: ms => t.mock.timers.tick(ms) }
}

test('one-time selection attaches only to the next new human prompt in this session', t => {
  const { add, driver, end, event, tick } = setup(t)
  const a = add('a'), b = add('b')
  assert.deepEqual(driver.operate('a', 'get'), defaultView)
  end(a); tick(3000); assert.equal(a.calls.length, 0)
  driver.operate('a', 'arm', true)
  driver.claim(a, { ...human, id: 'old-queued' })
  const notice = { id: 'notice', source: { kind: 'schedule' } }
  driver.insert(a, notice); driver.claim(a, notice)
  assert.deepEqual(driver.snapshot('a'), { ...defaultView, armed: true })
  assert.deepEqual(driver.snapshot('b'), defaultView)
  tick(3000); assert.equal(a.calls.length, 0)
  driver.insert(a, human)
  assert.equal(driver.snapshot('a').auto, false)
  driver.claim(a, human)
  assert.equal(driver.snapshot('a').armed, false)
  assert.equal(driver.snapshot('a').task, human.id)
  end(a); tick(599); assert.equal(a.calls.length, 0)
  assert.equal(driver.snapshot('a').tailTurn, 2)
  tick(1); assert.equal(a.calls.length, 1)
  const prompt = a.inbox.nextTurn.shift()
  assert.deepEqual(driver.filter(a, [prompt]), [prompt])
  event(a, 'user/message', prompt)
  assert.equal(driver.snapshot('a').rounds, 1)
  assert.equal(b.calls.length, 0)
  driver.dispose(a); add('a')
  assert.deepEqual(driver.operate('a', 'get'), defaultView)
  assert.equal(driver.operate(add('child', { origin: 'subagent' }).id, 'arm', true), null)
})

test('honors Retry-After, bounded exponential spacing, and permanent errors', t => {
  const { add, driver, start, end, tick } = setup(t)
  const a = add('a')
  start(a)
  end(a, { kind: 'error', error: { code: 'RATE_LIMIT', providerRetryAfterMs: 9000 } })
  assert.equal(driver.snapshot('a').retryAt, 10_000)
  tick(8999); assert.equal(a.calls.length, 0)
  tick(1); assert.equal(a.calls[0][1].reason, 'error')
  end(a, { kind: 'error', error: { code: 'AUTH', status: 401 } })
  assert.equal(driver.snapshot('a').phase, 'paused')
  tick(100_000); assert.equal(a.calls.length, 1)
  assert.equal(retryDelay({ code: 'HTTP_429' }, 4), 32_000)
  assert.equal(retryDelay({ code: 'TRANSPORT' }, 100), 300_000)
  assert.equal(retryDelay({ code: 'RATE_LIMIT', providerRetryAfterMs: 9200.5 }, 0), 9201)
  assert.equal(retryDelay({ code: 'RATE_LIMIT', providerRetryAfterMs: 3600000 }, 0), 3600000)
  assert.equal(retryDelay({ code: 'CONTENT_REFUSED', status: 503 }, 0), null)
})

test('a human message supersedes the plugin marker without losing the human input', async t => {
  const { add, driver, start, end, tick } = setup(t)
  const a = add('a')
  start(a)
  a.inbox.nextTurn.push(human)
  end(a, { kind: 'error', error: { code: 'TIMEOUT' } }); tick(1000)
  assert.equal(a.calls[0][0], 'steer')
  const marker = a.inbox.nextStep[0]
  assert.deepEqual(driver.filter(a, [marker, human]), [human])
  driver.insert(a, human)
  await Promise.resolve()
  assert.deepEqual(a.inbox.nextTurn, [human]); assert.deepEqual(a.inbox.nextStep, [])
  assert.deepEqual(driver.filter(a, [marker]), [])
})

test('ending fences scheduled or claimed work but never aborts an active reply', t => {
  const { add, driver, start, end, tick } = setup(t)
  const a = add('a')
  start(a); end(a)
  driver.operate('a', 'end', human.id); tick(900)
  assert.equal(a.calls.length, 0)
  start(a, { ...human, id: 'second' }); end(a); tick(600)
  const marker = a.inbox.nextTurn.shift()
  assert.equal(driver.operate('a', 'end', human.id).auto, true)
  driver.pause(a, 'approval')
  assert.deepEqual(driver.filter(a, [marker]), [])
  assert.equal(driver.snapshot('a').phase, 'paused')
  a.status = 'running'
  driver.operate('a', 'end', 'second')
  end(a); tick(900)
  assert.deepEqual(driver.snapshot('a'), defaultView)
  assert.equal(a.calls.length, 1)
})

test('terminating a normal session is a no-op', t => {
  const { add, driver, end, tick } = setup(t)
  const a = add('a')
  a.status = 'running'
  assert.deepEqual(driver.operate('a', 'end', 'old-task'), defaultView)
  end(a); tick(900)
  assert.deepEqual(a.calls, [])
})

test('human supplements keep the current task and restore paused continuation', t => {
  const { add, driver, start, end, event, tick } = setup(t)
  const a = add('a')
  start(a); end(a); tick(600)
  event(a, 'user/message', a.inbox.nextTurn.shift())
  end(a, { kind: 'error', error: { code: 'AUTH' } })
  assert.equal(driver.snapshot('a').issue, 'provider')
  const extra = { ...human, id: 'supplement' }
  driver.insert(a, extra); driver.claim(a, extra); event(a, 'user/message', extra)
  assert.deepEqual(driver.snapshot('a'), { ...defaultView, auto: true, task: human.id, tailTurn: 2, phase: 'running', rounds: 1 })
  tick(3000)
  assert.equal(a.calls.length, 1)
})

test('discarded submissions do not pass their selection to a queued prompt', async t => {
  const { add, driver } = setup(t)
  const a = add('a')
  driver.operate('a', 'arm', true); driver.insert(a, human)
  const extra = { ...human, id: 'extra' }
  driver.insert(a, extra)
  driver.discardInput(a, human)
  await Promise.resolve()
  driver.claim(a, extra)
  assert.deepEqual(driver.snapshot('a'), defaultView)
})

test('host claim enables the first model prompt; end clears it without calling cancel', async () => {
  const events = new Map(), cleanup = []
  const session = { id: 'a', header: {} }
  const agent = { id: session.id, session, status: 'running', inbox: { nextStep: [], nextTurn: [] }, cancel() { assert.fail('ending must not abort the model') } }
  let section, handler
  apply({
    agents: { get: id => id === 'a' ? agent : undefined },
    systemPrompt: { section(definition) { section = definition } },
    effect(fn) { cleanup.push(fn()) }, on: (name, fn) => events.set(name, fn),
    inject(keys, fn) {
      if (keys[0] === 'webServer') fn({ effect: g => g(), webServer: { register(route) { handler = route.handler } } })
    },
  })
  async function post(action, value) {
    let body
    await handler({ method: 'POST', headers: { 'content-type': 'application/json' }, async *iterator() {
      yield Buffer.from(JSON.stringify({ session: 'a', action, value }))
    } }, { writeHead: status => assert.equal(status, 200), end: json => { body = JSON.parse(json) } }, { principal: { kind: 'owner' } })
    return body
  }
  try {
    assert.equal(section.text({ session }), '')
    assert.equal((await post('arm', true)).armed, true)
    assert.equal(section.text({ session }), '')
    events.get('agent/inbox/inserted')({ agent, message: human })
    assert.equal(section.text({ session }), '')
    events.get('agent/inbox/claimed')({ agent, message: human, turn: 1 })
    assert.match(section.text({ session }), /持续推理已开启/)
    assert.equal((await post('end', human.id)).auto, false)
    assert.equal(section.text({ session }), '')
  } finally { for (const dispose of cleanup) dispose?.() }
})

test('HTTP uses exact session identity and an owner-only JSON mutation', async t => {
  const calls = []
  const handler = makeRoute({ async operate(...args) {
    calls.push(args)
    if (args[1] === 'end') throw new Error('write failed')
    return args[0] === 'a' ? defaultView : null
  } })
  const server = createServer((req, res) => void handler(req, res, req.headers['x-test-owner'] ? { principal: { kind: 'owner' } } : undefined).catch(err => res.destroy(err)))
  t.after(() => { server.closeAllConnections(); server.close() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}`
  assert.equal((await fetch(`${url}/?session=a`)).status, 403)
  const headers = { 'X-Test-Owner': 'yes', 'Content-Type': 'application/json' }
  const body = JSON.stringify({ session: 'a', action: 'arm', value: true })
  assert.equal((await fetch(`${url}/?session=b`, { headers })).status, 404)
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://example.com' }, body })).status, 403)
  assert.equal((await fetch(url, { method: 'POST', headers, body: 'x'.repeat(1025) })).status, 413)
  assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 200)
  assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ session: 'a', action: 'end', value: 'task' }) })).status, 500)
  assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ session: 'a', action: 'auto', value: true }) })).status, 400)
  assert.deepEqual(calls, [['b', 'get'], ['a', 'arm', true], ['a', 'end', 'task']])
})
