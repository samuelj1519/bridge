import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// The observer arms this process after the first question is visible.
export function injectIfReady({ root, sdk, model, session }) {
  const file = name => path.join(root, name)
  if (!fs.existsSync(file('fault.json'))) return false
  const fault = JSON.parse(fs.readFileSync(file('fault.json')))
  const { op } = fault
  assert.deepEqual(fault, { op })
  assert.ok(op === 'exit' || op === 'cut')
  const cut = op === 'cut'
  const rows = name => fs.readFileSync(file(name), 'utf8').split('\n').slice(0, -1).map(JSON.parse)
  const trace = rows('agent/model.jsonl')
  if (cut && trace.length === 2) return false
  assert.deepEqual(trace.map(r => r.kind), cut ? ['request', 'reply', 'request'] : ['request', 'reply'])
  assert.ok(trace.every(r => r.session === session && r.sdkPid === sdk.pid && r.messageId))
  assert.equal(trace[0].messageId, trace[1].messageId)
  if (cut) assert.notEqual(trace[0].messageId, trace[2].messageId)
  assert.deepEqual(rows('committed.jsonl').map(r => r.kind), cut ? ['task', 'answer'] : ['task'])

  // The adapter records its request before llama receives it. Require the
  // single slot to have finished the first task and started the second.
  const log = fs.readFileSync(file('agent/llama.log'), 'utf8')
  const starts = [...log.matchAll(/slot launch_slot_:\s+id\s+0 \| task (\d+) \| processing task/g)]
  if (cut && starts.length === 1) return false
  assert.equal(starts.length, cut ? 2 : 1)
  const first = log.slice(starts[0].index, starts[1]?.index)
  assert.ok(first.includes('| task ' + starts[0][1] + ' | stop processing:'))
  if (cut) {
    assert.notEqual(starts[0][1], starts[1][1])
    assert.doesNotMatch(log.slice(starts[1].index), /print_timing:|stop processing:/)
  }

  const target = cut ? model : sdk
  const signal = 'SIGKILL'
  assert.ok(target.pid && target.exitCode === null && target.signalCode === null)
  const ns = Number(process.hrtime.bigint())
  assert.ok(target.kill(signal), 'target already exited')
  fs.writeFileSync(file('injected.json'), JSON.stringify({
    op, pid: target.pid, ns, signal, task: Number(starts.at(-1)[1]),
    messageId: trace.at(-1).messageId, requests: starts.length, replies: 1,
  }), { flag: 'wx' })
  return true
}

async function watch(group) {
  while (!group.stopped() && !injectIfReady(group)) await delay(5)
}

if (import.meta.main) {
  const { runAgent } = await import('./agent.mjs')
  runAgent(watch)
}
