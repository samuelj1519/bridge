import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { injectIfReady } from './fault-agent.mjs'

const launch = id => '0.01.149.141 I slot launch_slot_: id  0 | task ' + id + ' | processing task, is_child = 0\n'
const release = id => '0.01.293.289 I slot      release: id  0 | task ' + id + ' | stop processing: n_tokens = 379, truncated = 0\n'

function fixture(t, op) {
  const temp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'bridge-probe-'))
  t.after(() => temp.remove())
  const root = temp.path
  const signals = []
  const child = pid => ({
    pid, exitCode: null, signalCode: null, kill(signal) { signals.push([pid, signal]); return true },
  })
  const group = { root, sdk: child(101), model: child(102), session: 'one' }
  const file = name => path.join(root, name)
  const append = (name, data) => fs.appendFileSync(file(name), JSON.stringify(data) + '\n')
  const trace = (kind, messageId, session = group.session) =>
    append('agent/model.jsonl', { kind, session, sdkPid: group.sdk.pid, messageId })
  const slot = text => fs.appendFileSync(file('agent/llama.log'), text)
  fs.mkdirSync(file('agent'))
  append('committed.jsonl', { kind: 'task' })
  trace('request', 'm1')
  trace('reply', 'm1')
  slot(launch(0) + release(0))
  const inject = () => injectIfReady(group)
  assert.equal(inject(), false)
  append('fault.json', { op })
  return { signals, group, file, append, trace, slot, inject }
}

test('only a second active llama task permits cutting the owned model', t => {
  const { inject, signals, append, trace, slot, file } = fixture(t, 'cut')
  assert.equal(inject(), false)
  append('committed.jsonl', { kind: 'answer' })
  trace('request', 'm2')
  assert.equal(inject(), false)
  assert.deepEqual(signals, [])
  slot(launch(22))
  const before = Number(process.hrtime.bigint())
  assert.equal(inject(), true)
  const { ns, ...record } = JSON.parse(fs.readFileSync(file('injected.json')))
  assert.ok(before <= ns && ns <= Number(process.hrtime.bigint()))
  assert.deepEqual(record, { op: 'cut', pid: 102, signal: 'SIGKILL', task: 22,
    messageId: 'm2', requests: 2, replies: 1 })
  assert.deepEqual(signals, [[102, 'SIGKILL']])
})

test('idle exit targets the SDK after the first reply', t => {
  const { inject, signals, file } = fixture(t, 'exit')
  assert.equal(inject(), true)
  assert.equal(JSON.parse(fs.readFileSync(file('injected.json'))).op, 'exit')
  assert.deepEqual(signals, [[101, 'SIGKILL']])
})

test('a missed window, unrelated model, or extra request cannot count as an interruption', t => {
  for (const problem of ['released', 'timed', 'replied', 'other-session', 'external-pid', 'duplicate']) {
    const { inject, signals, append, trace, slot, file } = fixture(t, 'cut')
    append('committed.jsonl', { kind: 'answer' })
    trace('request', 'm2', problem === 'other-session' ? 'another' : 'one')
    slot(launch(22))
    if (problem === 'released') slot(release(22))
    if (problem === 'timed') slot('I slot print_timing: id  0 | task 22 | prompt eval time = 29.25 ms\n')
    if (problem === 'replied') trace('reply', 'm2')
    if (problem === 'external-pid') fs.writeFileSync(file('fault.json'), '{"op":"cut","pid":999}')
    if (problem === 'duplicate') slot(launch(44))
    assert.throws(inject, assert.AssertionError)
    assert.deepEqual(signals, [])
    assert.ok(!fs.existsSync(file('injected.json')))
  }
})
