const assert = require('node:assert/strict')
const { test } = require('node:test')
const { contextGrowth, sameIdle } = require('./continuity.cjs')
const { observe } = require('./rounds.cjs')

test('growth requires all native releases without truncation, not only cached requests', () => {
  const inputs = Array.from({ length: 48 }, (_, i) => 292 + 66 * i)
  const trace = inputs.map(input => ({ kind: 'reply', input, tokens: 21 }))
  const log = inputs.map(n => 'slot  release: id  0 | task 0 | stop processing: n_tokens = ' + (n + 20) + ', truncated = 0').join('\n')
  assert.equal(contextGrowth(trace, log).last, inputs.at(-1))
  assert.throws(() => contextGrowth(trace, log.replace('truncated = 0', 'truncated = 1')))
  assert.throws(() => contextGrowth(trace.slice(1), log))
  assert.throws(() => contextGrowth(trace, log.replace('312,', '300,')))
  assert.throws(() => contextGrowth(trace, log + '\n' + log))
})

test('a matched last screen cannot hide a rebind, extra turn or lost question', () => {
  const before = { view: { generation: 1 }, trace: 46, attempts: 46 }
  sameIdle(before, structuredClone(before), { checks: 3, ticks: 1, lost: 0 })
  for (const change of [{ view: { generation: 2 } }, { trace: 48 }, { attempts: 47 }]) {
    assert.throws(() => sameIdle(before, { ...before, ...change }, { checks: 3, ticks: 1, lost: 0 }))
  }
  for (const report of [{ checks: 0, ticks: 0, lost: 0 }, { checks: 9, ticks: 0, lost: 0 }, { checks: 9, ticks: 7, lost: 1 }]) {
    assert.throws(() => sameIdle(before, before, report))
  }
})

test('a page error while awaiting a button prevents the next dispatch', async () => {
  const controller = new AbortController()
  let clicks = 0
  const group = observe({
    real: true, limit: 24, root: '/unused', signal: controller.signal,
    ui: { evaluate: async () => {} }, event() {}, clock: () => Number(process.hrtime.bigint()), rows: () => [],
    first: {
      waitFor() { controller.abort(Error('page failed')) },
      click() { clicks++; throw Error('unexpected dispatch') },
    },
  })
  await assert.rejects(group, /page failed/)
  assert.equal(clicks, 0)
})
