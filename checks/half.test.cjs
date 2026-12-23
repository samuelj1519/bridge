const { test } = require('node:test')
const assert = require('node:assert/strict')
const { checkGap, checkWindow, checkCounts } = require('./half.cjs')

test('half-hour needs ten real bursts, a full window and a quiet interval between each', () => {
  const bursts = Array.from({ length: 10 }, (_, i) => ({ start: 1e9 + i * 200e9, end: 18e9 + i * 200e9 }))
  checkWindow(bursts)
  assert.throws(() => checkWindow(bursts.slice(0, 9)), /ten/)
  assert.throws(() => checkWindow([...bursts.slice(0, 9), { start: 1797e9, end: 1800e9 }]), /short/)
  assert.throws(() => checkWindow([{ ...bursts[0], end: 82e9 }, ...bursts.slice(1)]), /idle/)
})

test('a sleep or missing sample cannot count towards continuous time', () => {
  const tick = s => ({ upLoNs: s * 1e9, upHiNs: s * 1e9 + 500, continuousNs: (s + 10) * 1e9, sleep: 2 })
  const first = tick(1)
  checkGap(first, first, tick(46))
  assert.throws(() => checkGap(first, first, tick(47)), /gap/)
  assert.throws(() => checkGap(first, first, { ...tick(31), sleep: 3 }), /sleep/)
  assert.throws(() => checkGap(first, first, { ...tick(31), continuousNs: 44e9 }), /clocks/)
})

test('idle checks reject an extra receipt, missing result or outstanding task per member', () => {
  const normal = { records: 200, commits: 100, results: 50, outstanding: 0 }
  checkCounts(normal, 50)
  for (const change of [{ commits: 101 }, { records: 201 }, { results: 49 }, { outstanding: 1 }]) {
    assert.throws(() => checkCounts({ ...normal, ...change }, 50), /count/)
  }
})
