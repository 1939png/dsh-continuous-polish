import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultView } from '../lib/driver.js'
import { mountNative } from '../lib/native.js'

test('native panel uses one contextual action and respects the active task ID', () => {
  let state = defaultView, panel, strip, tapStrip
  const calls = []
  mountNative({
    strip(_id, fn) { strip = fn },
    on(_id, fn) { tapStrip = fn },
    panel(_id, definition) { panel = definition },
  }, {
    subscribe(_id, callback) { callback(); return () => {} },
    operate(id, action, value) {
      if (action === 'get') return id === 'a' ? state : null
      calls.push([id, action, value])
      return state
    },
  })
  const scope = { sessionId: 'a' }, caps = { locale: 'zh-CN' }
  const data = (scope) => { let result; panel.data(scope, next => { result = next }, caps); return result }
  const stripData = () => { let result; strip(scope, next => { result = next }, caps); return result }
  const click = ({ id, args }) => panel.actions[id](scope, { ...caps, value: args })
  assert.equal(stripData().text, '持续推理')
  assert.deepEqual(tapStrip(scope, caps), { open: 'panel:polish-controls' })
  assert.equal(data(scope).controls[0].label, 'Continuous Reasoning')
  click(data(scope).controls[0].action)
  state = { ...defaultView, armed: true }
  assert.equal(data(scope).controls[0].label, '取消选择')
  state = { ...defaultView, auto: true, task: 'current-task', phase: 'paused', issue: 'approval' }
  assert.equal(stripData().text, '终止推理')
  assert.equal(stripData().icon, 'stop')
  assert.match(tapStrip(scope, caps).toast, /已取消后续轮次/)
  const view = data(scope)
  assert.match(view.status, /工具审批未通过/)
  assert.deepEqual(view.controls.map(x => x.label), ['终止推理'])
  click({ id: 'end', args: { task: 'stale-task' } })
  click(view.controls[0].action)
  assert.deepEqual(calls, [['a', 'arm', true], ['a', 'end', 'current-task'], ['a', 'end', 'current-task']])
  assert.deepEqual(data({}).controls, [])
})
