const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { wakeView } = require('./wake-view.cjs')

const origin = 'http://127.0.0.1:1234'
const url = origin + '/bridge-single/view'
const suspended = 'net::ERR_NETWORK_IO_SUSPENDED'
const message = (location = url, text = 'Failed to load resource: ' + suspended) =>
  ({ location: () => ({ url: location }), text: () => text })
const request = (session = 'A', method = 'view') => ({
  url: () => url, method: () => 'POST', resourceType: () => 'fetch',
  failure: () => ({ errorText: suspended }),
  postDataJSON: () => ({ type: 'client-request', method, rpcId: 'id', payload: { session } }),
})
const page = () => new EventEmitter()

test('a suspended view is provisional only during the wake window and only on the original read', () => {
  const ui = page()
  const watch = wakeView(ui, origin, 'A', 'wake', () => {})
  assert.equal(watch.defer(message()), false)
  watch.power('armed')
  assert.equal(watch.defer(message(url + '2')), false)
  assert.equal(watch.defer(message(url, 'Failed to load resource: net::ERR_FAILED')), false)
  assert.equal(watch.defer(message()), true)
  ui.emit('requestfailed', request())
  watch.power('power', { verified: true, slept: true })
  assert.equal(watch.defer(message()), false)
  const idle = wakeView(page(), origin, 'A', 'idle', () => {})
  idle.power('armed')
  assert.equal(idle.defer(message()), false)
})

test('no sleep, missing request, wrong session or write cannot clear a network error', () => {
  for (const bad of [null, request('B'), request('A', 'answer'), request()]) {
    const ui = page()
    const watch = wakeView(ui, origin, 'A', 'wake', () => {})
    watch.power('armed')
    watch.defer(message())
    if (bad) ui.emit('requestfailed', bad)
    const slept = bad?.postDataJSON().payload.session !== 'A' || bad?.postDataJSON().method !== 'view'
    assert.throws(() => watch.power('power', { verified: slept, slept }))
  }
})

test('fresh view requires a new original page poll and matching successful RPC', async () => {
  const ui = page(), watch = wakeView(ui, origin, 'A', 'idle', () => {})
  const old = request()
  ui.emit('request', old)
  watch.power('armed')
  watch.power('power', { verified: true, slept: false })
  const reply = (r, id) => ({ request: () => r, ok: () => true, json: async () =>
    ({ rpcId: id, result: { ok: true, value: { view: { seq: 8 } } } }) })
  ui.waitForResponse = async accept => {
    assert.equal(accept(reply(old)), false)
    const other = request('B'), current = request()
    ui.emit('request', other)
    ui.emit('request', current)
    assert.equal(accept(reply(other)), false)
    assert.equal(accept(reply(current)), true)
    return reply(current, 'id')
  }
  assert.deepEqual(await watch.fresh(), { seq: 8 })
  ui.waitForResponse = async () => reply(request(), 'wrong')
  await assert.rejects(watch.fresh())
})
