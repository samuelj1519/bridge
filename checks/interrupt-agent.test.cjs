const { test } = require('node:test')
const assert = require('node:assert/strict')
const { checkInterruption } = require('./interrupt-agent.cjs')

function interrupted(op) {
  const cut = op === 'cut'
  const start = { kind: 'start', session: 'one', pid: 10, sdkPid: 11, modelPid: 12 }
  const agent = [start, { kind: 'call' }, { kind: 'error' }, {
    kind: 'exit', status: 1, children: [
      { pid: 11, signal: cut ? null : 'SIGKILL' }, { pid: 12, signal: cut ? 'SIGKILL' : null },
    ],
  }]
  const trace = ['request', 'reply', ...(cut ? ['request'] : [])].map((kind, i) => ({
    kind, sdkPid: 11, session: 'one', messageId: i === 2 ? 'second' : 'first', ns: i + 1,
  }))
  const starts = 'slot launch_slot_: id  0 | task 0 | processing task\nslot release: id  0 | task 0 | stop processing:\n'
  return { op, agent, trace, llama: starts + (cut ? 'slot launch_slot_: id  0 | task 22 | processing task\n' : ''),
    injected: { op, signal: 'SIGKILL', ns: 5, task: cut ? 22 : 0, pid: cut ? 12 : 11, messageId: trace.at(-1).messageId } }
}

test('the final logs must corroborate the exact child and unfinished call', () => {
  for (const op of ['exit', 'cut']) {
    const data = interrupted(op)
    checkInterruption(data)
    for (const change of [{ pid: 10 }, { ns: 1 }, { task: 99 }, { messageId: 'other' }]) {
      assert.throws(() => checkInterruption({ ...data, injected: { ...data.injected, ...change } }))
    }
    assert.throws(() => checkInterruption({ ...data, trace: [...data.trace, { kind: 'reply' }] }))
    assert.throws(() => checkInterruption({ ...data, agent: data.agent.slice(0, -1) }))
  }
  const data = interrupted('cut')
  assert.throws(() => checkInterruption({ ...data, llama: data.llama + 'slot print_timing: id  0 | task 22 | eval time' }))
  assert.throws(() => checkInterruption({ ...data, llama: data.llama + 'slot release: id  0 | task 22 | stop processing:' }))
})
