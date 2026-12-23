const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { parseRun, calibration, timing, checkStartup, checkAgent, agentClosed } = require('./rounds.cjs')

test('supplement uses exactly two fixed orders without model or count arguments', () => {
  const args = ['/bridge', 'supplement']
  const run = parseRun(args)
  assert.ok(run.series && !run.real && run.choice === 'supplement' && run.limit === 2)
  assert.equal(run.weights, undefined)
  for (const extra of ['2', '/model.gguf']) assert.throws(() => parseRun([...args, extra]))
  assert.throws(() => parseRun(['bridge', 'supplement']))
})

test('return paths have three fixed orders and explicit local model inputs', () => {
  for (const mode of ['switch', 'host', 'wake', 'idle']) {
    const run = parseRun(['/bridge', mode, '/model.gguf'])
    assert.ok(run.real && run.series && run.limit === 3 && run.journey === mode)
    assert.throws(() => parseRun(['/bridge', mode, '/model.gguf', '12']))
    if (mode === 'wake') assert.throws(() => parseRun(['/bridge', mode]))
    else assert.equal(parseRun(['/bridge', mode]).real, false)
  }
})

test('separate an absent page from missing measurements and recalibrate after sleep', () => {
  const legs = ['task', 'question', 'answer', 'result'].flatMap(phase =>
    [1, 2, 3].map(round => ({ round, phase, start: 1, end: 10000001 })))
  const clocks = { lo: 0, hi: 0 }
  legs[3].away = true
  legs[3].end = 5e9
  legs[6].offset = { lo: 2e6, hi: 3e6 }
  const report = timing(legs, clocks, 3)
  assert.equal(report.pass, true)
  assert.equal(report.question.n, 2)
  assert.equal(report.up.n, 5)
  assert.equal(report.answer.max, 13)
  delete legs[3].end
  assert.equal(timing(legs, clocks, 3).pass, false)
})

test('extended and interrupted runs require a separate explicit entry', () => {
  for (const [mode, n] of [['history', 24], ['exit', 1], ['cut', 1]]) {
    const args = ['/bridge', mode, '/model.gguf']
    const run = parseRun(args)
    assert.ok(run.real && run.series)
    assert.equal(run.limit, n)
    assert.equal(run.fault, mode === 'history' ? undefined : mode)
    assert.throws(() => parseRun([...args, '24']))
    assert.throws(() => parseRun(args.slice(0, 2)))
  }
  assert.throws(() => parseRun(['/bridge', 'agent', '/model.gguf', '24']))
})

test('real runs default to three orders and allow only an explicit 1..12', () => {
  const args = ['/bridge', 'agent', '/model.gguf']
  assert.equal(parseRun(args).limit, 3)
  for (let n = 1; n <= 12; n++) assert.equal(parseRun([...args, String(n)]).limit, n)
  for (const bad of ['0', '13', '-1', '2.5', '']) assert.throws(() => parseRun([...args, bad]))
  assert.throws(() => parseRun([...args, '1', '2']))
  assert.throws(() => parseRun(['/bridge', 'agent', 'relative.gguf']))
  assert.throws(() => parseRun(['/bridge', 'series', '1', '2']))
  assert.equal(parseRun(['/bridge', 'series']).limit, 100)
  assert.equal(parseRun(['/bridge']).choice, 'sources')
})

test('intersect clock brackets and choose the slower endpoint in each direction', () => {
  const clocks = calibration([
    { before: 10000001, worker: 1, after: 16000001 },
    { before: 20000002, worker: 8000002, after: 23000002 },
  ])
  assert.deepEqual(clocks, { lo: 12000000, hi: 15000000, widthMs: 3, overheadMs: [6, 3] })
  const result = timing([
    { phase: 'task', start: 20000000, end: 15000000 },
    { phase: 'question', start: 15000000, end: 30000000 },
  ], clocks, 1)
  assert.equal(result.task.max, 10)
  assert.equal(result.question.max, 3)
  assert.throws(() => calibration([{ before: 10, worker: 9, after: 11 }, { before: 14, worker: 10, after: 15 }]))
  assert.throws(() => calibration([{ before: 3, worker: 1, after: 2 }]))
  assert.throws(() => timing([{ phase: 'answer', start: 1e9, end: 1 }], clocks, 1))
})

test('nearest-rank P95, boundary, missing and timeout remain in the denominator', () => {
  const clocks = { lo: 0, hi: 0 }
  const legs = ['task', 'question', 'answer', 'result'].flatMap(phase =>
    Array.from({ length: 20 }, (_, i) => ({ phase, start: 1, end: 1 + (982 + i) * 1e6 })))
  const full = timing(legs, clocks, 20)
  assert.deepEqual(full.result, { n: 20, missing: 0, timeouts: 0, median: 991.5, p95: 1000, max: 1001, over: 1 })
  assert.equal(full.down.n, 40)
  assert.equal(full.up.n, 40)
  assert.equal(full.pass, true)
  legs[1].end = 1 + 1002e6
  assert.equal(timing(legs, clocks, 20).pass, false)
  legs[1] = { phase: 'task', timeout: true }
  legs.pop()
  const incomplete = timing(legs, clocks, 20)
  assert.equal(incomplete.pass, false)
  assert.equal(incomplete.task.timeouts, 1)
  assert.equal(incomplete.task.over, 2)
  assert.equal(incomplete.task.p95, 1001)
  assert.equal(incomplete.result.missing, 1)
  assert.equal(incomplete.result.n, 20)
  assert.equal(incomplete.up.max, null)
})

test('100-order question P95 uses the conservative upper endpoint and includes 250 ms', () => {
  const legs = ['question', 'task', 'answer', 'result'].flatMap(phase =>
    Array.from({ length: 100 }, (_, i) => ({ phase, start: 1, end: 1 + (i < 95 ? 249 : 300) * 1e6 })))
  const clocks = { lo: -1e6, hi: 0 }
  assert.equal(timing(legs, clocks, 100).pass, true)
  legs[94].end++
  assert.equal(timing(legs, clocks, 100).pass, false)
})

test('preparation can overlap the first click but never the first inference', () => {
  const times = { start: 1, inputs: 2, launch: 3, member: 6, click: 7, request: 11, question: 13 }
  const steps = ['begin', 'hash', 'spawn', 'healthy', 'initialized', 'session', 'ready']
    .map((kind, i) => ({ kind, ns: i + 4 }))
  const startup = checkStartup(times, steps)
  assert.equal(startup.startMs, 12 / 1e6)
  assert.equal(startup.clickMs, 6 / 1e6)
  assert.equal(checkStartup({ ...times, click: 11 }, steps).prep.ready, 10)
  assert.throws(() => checkStartup({ ...times, request: 9 }, steps))
  assert.throws(() => checkStartup({ ...times, question: 9 }, steps))
  assert.throws(() => checkStartup(times, steps.filter(s => s.kind !== 'healthy')))
  assert.throws(() => checkStartup(times, [...steps, steps.at(-1)]))
  const reversed = structuredClone(steps)
  reversed[2].ns = 12
  assert.throws(() => checkStartup(times, reversed))
})

const { agent, trace: modelTrace, turns } = require('./fixtures/order-session.cjs')

function sampleTurn(index) {
  return structuredClone({ ...turns[index - 1], limit: 3,
    entries: agent.slice(0, index === 6 ? 8 : index + 1), trace: modelTrace.slice(0, 2 * index) })
}

test('replay native messages and full model history, including the final exit for a one-order run', () => {
  for (let i = 1; i <= 6; i++) checkAgent(sampleTurn(i))
  const short = sampleTurn(2)
  short.entries.push(agent.at(-1))
  assert.throws(() => checkAgent(short), assert.AssertionError)
  checkAgent({ ...short, limit: 1 })
})

test('reject lost history, repeated messages, wrong native turn and extra requests', () => {
  const lost = sampleTurn(6)
  lost.trace.at(-2).prompt = lost.entries[6].prompt = lost.entries[6].prompt.replace(lost.entries[1].assistant, '')
  assert.throws(() => checkAgent(lost), assert.AssertionError)
  const duplicate = sampleTurn(3)
  duplicate.turn.events.unshift(duplicate.turn.events[0])
  assert.throws(() => checkAgent(duplicate), assert.AssertionError)
  const wrong = sampleTurn(2)
  wrong.turn.events[1].data.turn = wrong.turn.events[2].data.turn = wrong.entries[2].turn = 1
  assert.throws(() => checkAgent(wrong), assert.AssertionError)
  const extra = sampleTurn(5)
  extra.trace.push(extra.trace[0])
  assert.throws(() => checkAgent(extra), assert.AssertionError)
})

test('after exit, twelve orders require exactly 24 calls, request/reply pairs and native files', async t => {
  const entries = [agent[0], ...Array(24).fill({ kind: 'call' }), agent.at(-1)]
  const trace = Array.from({ length: 24 }, () => [{ kind: 'request' }, { kind: 'reply' }]).flat()
  const files = Array.from({ length: 24 }, (_, i) => 'turn-' + (i + 1) + '.json')
  t.mock.method(fs, 'readdirSync', () => files)
  const rows = file => file.endsWith('/model.jsonl') ? trace : entries
  const verify = () => agentClosed('/unused', rows, () => {}, async () => {}, true, 12)
  await verify()
  files.push('turn-25.json')
  await assert.rejects(verify, assert.AssertionError)
  files.pop()
  trace.push({ kind: 'request' })
  await assert.rejects(verify, assert.AssertionError)
  trace.pop()
  entries.splice(1, 1)
  await assert.rejects(verify, assert.AssertionError)
})

test('failure accounting includes a model request that never got a reply', async () => {
  const trace = modelTrace.slice(0, 3)
  const rows = file => file.endsWith('/model.jsonl') ? trace : [{ kind: 'error' }]
  const events = []
  await agentClosed('/unused', rows, (kind, data) => events.push({ kind, ...data }), async () => {}, false, 12)
  assert.equal(events.at(-1).kind, 'agent-exit-unknown')
  assert.equal(events.at(-1).calls, 2)
  assert.equal(events.at(-1).replies, 1)
})
