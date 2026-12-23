const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { returned, monitor } = require('./return.cjs')

test('aborting an armed monitor waits for the child and reports the original failure', async () => {
  const stop = new AbortController()
  const failure = Error('DSH page failed')
  let closed = false
  function launch(cmd, args, options) {
    const child = spawn(process.execPath, ['-e', `
      console.log(JSON.stringify({ kind: 'armed', mode: 'wake', before: {} }))
      setTimeout(() => {}, 3000)
    `], options)
    child.once('close', () => { closed = true })
    return child
  }
  const event = kind => {
    assert.equal(kind, 'armed')
    stop.abort(failure)
  }
  await assert.rejects(monitor({ journey: 'wake', signal: stop.signal, root: __dirname, event }, launch),
    error => error === failure)
  assert.equal(closed, true)
})

test('a valid return must keep the same unresolved item and freeze a replaced binding', () => {
  const expected = { round: 1, task: { id: 'first', received: true }, question: { id: 'q1', version: 1, code: 'A0123' } }
  const original = { ...expected, epoch: 2, generation: 1, paused: false, online: true, expires: 2000 }
  const rebound = { ...original, epoch: 3, generation: 2, paused: true }
  returned(original, original, expected, false, 1999)
  returned(original, rebound, expected, true, 1999)
  assert.throws(() => returned(original, original, expected, true, 1999))
  for (const bad of [{ epoch: 2 }, { paused: false }, { expires: 3000 }, { answer: { id: 'late' } },
    { task: { id: 'other' } }, { question: { ...expected.question, version: 2 } }, { resumeBlocked: true }]) {
    assert.throws(() => returned(original, { ...rebound, ...bad }, expected, false, 1999))
  }
  assert.throws(() => returned(original, rebound, expected, false, 2000))
})
