const assert = require('node:assert/strict')

function wakeView(ui, origin, session, journey, event) {
  const url = origin + '/bridge-single/view'
  const suspended = 'net::ERR_NETWORK_IO_SUSPENDED'
  let armed = false, reports = 0, failures = 0, verified = false
  function read(request) {
    if (request.url() !== url || request.method() !== 'POST' || request.resourceType() !== 'fetch') return
    const data = request.postDataJSON()
    if (data?.type === 'client-request' && data.method === 'view' && data.payload?.session === session &&
      data.rpcId != null && !data.payload.id) return data
  }
  function failed(request) {
    if (!armed || request.failure()?.errorText !== suspended || !read(request)) return
    event('view-suspended', { count: ++failures })
  }
  function defer(message) {
    if (!armed || message.location().url !== url || message.text() !== 'Failed to load resource: ' + suspended) return false
    event('suspension-diagnostic', { count: ++reports, code: suspended })
    return true
  }
  function power(kind, data) {
    if (kind === 'armed' && journey === 'wake') {
      armed = true
      ui.on('requestfailed', failed)
    }
    if (kind !== 'power') return
    armed = false
    ui.off('requestfailed', failed)
    assert.ok(data.verified && data.slept === (journey === 'wake'), 'power observation unverified')
    assert.equal(reports, failures, 'unmatched suspension diagnostic')
    verified = true
  }
  async function fresh() {
    assert.ok(verified)
    const initiated = new WeakSet()
    const track = r => { if (read(r)) initiated.add(r) }
    ui.on('request', track)
    try {
      const response = await ui.waitForResponse(r => initiated.has(r.request()), { timeout: 8000 })
      assert.ok(response.ok())
      const reply = await response.json()
      assert.ok(reply.rpcId === read(response.request()).rpcId && reply.result?.ok && reply.result.value?.view,
        'no fresh view on the original DSH connection')
      return reply.result.value.view
    } finally {
      ui.off('request', track)
    }
  }
  return { defer, power, fresh }
}
module.exports = { wakeView }
