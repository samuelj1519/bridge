const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')

const now = () => Number(process.hrtime.bigint())
const period = 200e9

function checkGap(first, previous, current) {
  const gap = current.continuousNs - previous.continuousNs
  assert.ok(gap > 0 && gap <= 45e9, 'sampling gap')
  assert.equal(current.sleep, first.sleep, 'system sleep')
  const elapsed = current.continuousNs - first.continuousNs
  assert.ok(elapsed >= current.upLoNs - first.upHiNs - 1e9 &&
    elapsed <= current.upHiNs - first.upLoNs + 1e9, 'inconsistent clocks')
}

function checkWindow(bursts) {
  assert.equal(bursts.length, 10, 'expected ten bursts')
  const start = bursts[0].start
  assert.ok(bursts.at(-1).end - start >= 1800e9, 'short observation')
  for (const [i, burst] of bursts.entries()) {
    const offset = burst.start - start - i * period
    assert.ok(offset >= 0 && offset <= 5e9 && burst.end > burst.start, 'burst schedule')
    if (i) assert.ok(burst.start - bursts[i - 1].end >= 120e9, 'short idle interval')
  }
}

function checkCounts({ records, commits, results, outstanding }, round) {
  assert.ok(records === 4 * round && commits === 2 * round && results === round &&
    outstanding === 0, 'unexpected idle counts')
}

function halfHour(o, { managerPID, members, logs, status, row }) {
  const pids = { hc: managerPID }
  for (const { id, pid } of members) pids['member' + id] = pid
  let first, previous
  const bursts = []

  async function sample(round, phase) {
    o.signal.throwIfAborted()
    const info = o.sample(pids)
    const state = {}
    for (const { id, pid } of members) {
      const history = logs(id, 'member')
      const v = status(id)
      const results = history.filter(r => r.kind === 'result').length
      const outstanding = history.filter(r => r.kind === 'task').length - results
      const counts = { records: history.length, commits: logs(id, 'committed').length, results, outstanding }
      checkCounts(counts, round)
      assert.ok(v.online && !v.paused && !v.real && v.limit === 100 && v.expires > Date.now())
      if (round) {
        const last = history.at(-1)
        assert.ok(last.pid === pid && v.round === round && v.answer.received &&
          v.answer.id === last.id && v.result.code === last.code)
        assert.equal(await row(id).getAttribute('data-round'), String(round))
        assert.ok((await row(id).innerText()).includes('Review result · ' + last.code))
      } else {
        assert.ok(!v.task && !v.result)
      }
      state[id] = { ...counts, expires: v.expires, generation: v.generation, task: v.task?.id,
        answer: v.answer?.id, question: v.question?.id, result: v.result }
    }
    const point = { round, phase, ...info, state }
    o.event('checkpoint', point)
    const roles = Object.keys(info.group)
    assert.equal(roles.length, 14)
    assert.deepEqual(info.processes.map(p => p.pid), Object.values(info.group))
    if (previous) {
      checkGap(first, previous, point)
      for (const [i, role] of roles.entries()) {
        if (role === 'service01' && previous.round === 50 && round === 60) {
          assert.notEqual(info.group[role], previous.group[role])
          continue
        }
        assert.equal(info.group[role], previous.group[role])
        const prior = previous.processes.find(p => p.pid === info.group[role])
        assert.equal(info.processes[i].started, prior.started)
      }
      for (const { id } of members) {
        assert.equal(state[id].expires, first.state[id].expires)
        const reconnected = id === '01' && round >= 60
        assert.equal(state[id].generation, first.state[id].generation + Number(reconnected))
      }
      if (round === previous.round) assert.deepEqual(state, previous.state, 'idle state changed')
    }
    first ??= point
    previous = point
  }

  async function before(round) {
    if ((round - 1) % 10 !== 0) return
    if (bursts.length) {
      const due = bursts[0].start + bursts.length * period
      while (now() < due) {
        await delay(Math.min(30000, Math.ceil((due - now()) / 1e6)), undefined, { signal: o.signal })
        if (now() < due) await sample(round - 1, 'idle')
      }
    }
    await sample(round - 1, 'before')
  }

  async function after(round, legs) {
    if (round % 10 !== 0) return
    const burst = { start: legs[(round - 10) * 5 * 4].start, end: now() }
    bursts.push(burst)
    o.event('burst', { ...burst, round })
    await sample(round, 'after')
    if (round === 100) {
      checkWindow(bursts)
      assert.ok(previous.upLoNs - first.upHiNs >= 1800e9, 'short uptime')
      assert.ok(previous.continuousNs - first.continuousNs >= 1800e9, 'short elapsed time')
    }
  }
  return { before, after }
}

module.exports = { checkGap, checkWindow, checkCounts, halfHour }
