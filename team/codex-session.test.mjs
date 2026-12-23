import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createSession } from './codex-session.mjs'
import { verifyDelivery } from './host.mjs'

const desktop = 'abcd1234-1234-4567-8901-abcdef123456'
const writer = '13345678-1234-4567-8901-abcdef123456'
const reviewer = '23345678-1234-4567-8901-abcdef123456'
const start = { step: 0, goal: 'Export by ID in ascending order' }
const author = (step, version) => ({ step, op: 'author', member: 'codex', task: 'Write the complete list', version })
const review = (step, version) => ({ step, op: 'review', member: 'agy', task: 'Check each item', version })
const deliver = (step, version) => ({ step, op: 'deliver', version })
const proposal = (text = '1,2') => ({ session: writer, text: JSON.stringify({ kind: 'proposal', text }) })
const pass = { session: reviewer, text: JSON.stringify({ kind: 'pass', text: 'Checks passed' }) }

function fixture(t, replies = [], options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-codex-session-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = { root, workId: 'work', source: 'ID 2, 1', members: { codex: 'codex', agy: 'agy' } }
  const events = [], calls = [], finishes = []
  const { submit, stop } = createSession({
    config,
    record(event) { events.push({ ...event, workId: config.workId }) },
    async dispatch(job) {
      calls.push(job)
      return replies.shift()
    },
    async check(text) { return { ok: text === '1,2', output: 'Check by ID in ascending order' } },
    async finish(request) {
      finishes.push(request)
      return verifyDelivery({ ...config, goal: request.goal }, events)
    },
    ...options
  })
  const send = (body, call = 'call-' + body.step, thread = desktop, signal) =>
    submit({ thread, call, body }, signal)
  return { config, events, calls, finishes, send, stop }
}

test('Only a valid initial goal binds a conversation. Reject wrong identities, reordered steps, goal changes and extra fields', async t => {
  const { config, events, calls, send } = fixture(t, [proposal()])
  for (const [index, request] of [
    [start, 'a', ''], [start, 'b', '123'], [start, ''], [start, ' '], [start, 'x'.repeat(257)],
    [{ step: 0, goal: ' ' }], [{ step: 0, goal: '€'.repeat(1400) }], [{ ...start, path: '/tmp' }], [author(1, 0)]
  ].entries()) {
    const result = await send(request[0], request[1] ?? 'bad-' + index, request[2])
    assert.equal(result.ok, false)
    assert.equal(result.next, 0)
    assert.equal(result.source, undefined)
  }
  assert.equal(events.length, 0)
  const initial = await send(start)
  assert.equal(initial.ok, true)
  assert.equal(initial.next, 1)
  assert.equal(initial.source, config.source)
  assert.deepEqual(initial.members, config.members)
  assert.deepEqual(await send({ goal: start.goal, step: 0 }, 'retry-0'), initial)
  for (const [body, call, thread] of [
    [start, 'call-0', reviewer], [author(1, 0), 'foreign', reviewer],
    [{ ...start, goal: 'Change the goal' }, 'change'], [author(2, 0), 'skip'],
    [author(1, 0), 'call-0'], [author(1, 0), 'retry-0'],
    [{ ...author(1, 0), id: 'fake' }, 'fake'], [{ ...author(1, 0), member: 'other' }, 'other'],
    [{ ...author(1, 0), path: 'v1.txt' }, 'path'], [{ ...deliver(1, 0), task: '' }, 'extra']
  ]) {
    const result = await send(body, call, thread)
    assert.equal(result.ok, false)
    assert.equal(result.next, 1)
    assert.equal(result.source, undefined)
  }
  assert.equal(events.length, 1)
  assert.equal(calls.length, 0)
  assert.equal((await send(author(1, 0))).ok, true)
  assert.equal(calls.length, 1)
})

test('Replay with a new ID does not dispatch again and reserves both IDs', async t => {
  const { send, events, calls } = fixture(t, [proposal(), pass])
  await send(start)
  const first = await send(author(1, 0))
  assert.equal(first.ok, true)
  assert.equal(first.next, 2)
  assert.deepEqual(await send(author(1, 0)), first)
  assert.deepEqual(await send({ version: 0, ...author(1, 0) }, 'retry'), first)
  assert.equal((await send({ ...author(1, 0), task: 'Change the content' }, 'new')).ok, false)
  for (const id of ['call-1', 'retry', 'new']) assert.equal((await send(review(2, 1), id)).ok, false)
  assert.equal(calls.length, 1)
  assert.equal(events.length, 3)
  assert.equal((await send(review(2, 1))).ok, true)
  assert.equal(calls.length, 2)
})

test('A failed check requires same-session revision and delivery needs a matching review and receipt', async t => {
  const { config, send, calls, events, finishes } = fixture(t, [proposal('2,1'), proposal(), pass])
  await send(start)
  const failed = await send(author(1, 0))
  assert.equal(failed.ok, false)
  assert.equal(failed.check.ok, false)
  assert.equal(failed.version, 1)
  assert.equal((await send(author(2, 1))).selfPassed, true)
  assert.equal((await send(review(3, 1))).ok, false)
  assert.equal((await send(deliver(4, 2))).delivered, false)
  assert.equal(finishes.length, 0)
  assert.equal((await send(review(5, 2))).reviewPassed, true)
  assert.deepEqual(calls.map(job => job.session), [null, writer, null])
  const done = await send(deliver(6, 2))
  assert.equal(done.delivered, true)
  assert.equal(done.receipt.version, 2)
  assert.deepEqual(done.receipt.checks.map(c => [c.member, c.version, c.ok]),
    [['codex', 1, false], ['codex', 2, true], ['agy', 2, true]])
  assert.equal(readFileSync(join(config.root, 'delivery.txt'), 'utf8'), '1,2')
  assert.deepEqual(await send(deliver(6, 2), 'again'), done)
  assert.equal((await send(author(7, 2))).ok, false)
  assert.equal(finishes.length, 1)
  assert.equal(finishes[0].thread, desktop)
  assert.equal(finishes[0].goal, start.goal)
  assert.deepEqual(events[0], { type: 'input', session: desktop, step: 0, id: 'call-0', source: 'user', workId: 'work' })
  assert.equal(events.length, 13)
  for (const [index, event] of events.slice(1).entries()) {
    const step = 1 + Math.floor(index / 2)
    assert.equal(event.type, index % 2 ? 'result' : 'call')
    assert.equal(event.session, desktop)
    assert.equal(event.id, 'call-' + step)
    assert.equal(event.step, step)
  }
  assert.doesNotMatch(JSON.stringify(events), /by ID|ID 2|complete list|Check|1,2|2,1/)
})

test('Reject a desktop session reused by a worker even after case changes or reassignment', async t => {
  for (const session of [desktop, desktop.toUpperCase()]) {
    const { send, calls } = fixture(t, [{ ...proposal(), session }])
    await send(start)
    const result = await send(author(1, 0))
    assert.equal(result.stopped, true)
    assert.equal(result.ok, false)
    assert.equal(result.version, 0)
    assert.equal((await send(start, 'new')).ok, false)
    assert.equal((await send(author(2, 0))).ok, false)
    assert.equal(calls.length, 1)
  }
})

test('External cancellation and manual stop prevent late replies from triggering new work', async t => {
  for (const phase of ['before', 'dispatch', 'stop']) {
    const controller = new AbortController()
    const gate = Promise.withResolvers()
    const { send, calls, stop } = fixture(t, [gate.promise])
    await send(start)
    if (phase === 'before') controller.abort()
    const pending = send(author(1, 0), 'one', desktop, controller.signal)
    await Promise.resolve()
    if (phase === 'stop') stop()
    else controller.abort()
    gate.resolve(proposal())
    const result = await pending
    assert.equal(result.stopped, true)
    assert.equal(result.ok, false)
    assert.equal((await send(start, 'retry')).ok, false)
    assert.equal(calls.length, phase === 'before' ? 0 : 1)
  }
})

test('A delivery request is logged before verification and fails on interruption, error or missing receipt', async t => {
  for (const phase of ['abort', 'stop', 'throw', 'missing', 'empty']) {
    const controller = new AbortController()
    const started = Promise.withResolvers(), gate = Promise.withResolvers()
    const { send, events, stop } = fixture(t, [proposal(), pass], {
      async finish({ signal }) {
        started.resolve(signal)
        await gate.promise
        if (phase === 'missing') return
        if (phase === 'empty') return {}
        signal.throwIfAborted()
        throw Error('sensitive checker path')
      }
    })
    await send(start)
    await send(author(1, 0))
    await send(review(2, 1))
    const pending = send(deliver(3, 1), 'deliver', desktop, controller.signal)
    const signal = await started.promise
    assert.equal(events.at(-1).type, 'result')
    assert.equal(events.at(-1).delivered, true)
    if (phase === 'stop') stop()
    if (phase === 'abort') controller.abort()
    gate.resolve()
    const result = await pending
    assert.equal(signal.aborted, true)
    assert.equal(result.ok, false)
    assert.equal(result.stopped, true)
    assert.equal(result.delivered, false)
    assert.equal(result.receipt, undefined)
    assert.doesNotMatch(JSON.stringify(result), /checker path|Delivered/)
    assert.equal((await send(deliver(3, 1), 'retry')).ok, false)
    assert.equal(events.length, 7)
  }
})

test('Stop without exposing exception details if the delivery request could not be recorded', async t => {
  const { send, finishes } = fixture(t, [proposal(), pass], {
    record(event) {
      if (event.type === 'result' && event.delivered) throw Error('local private path')
    }
  })
  await send(start)
  await send(author(1, 0))
  await send(review(2, 1))
  const result = await send(deliver(3, 1))
  assert.equal(result.stopped, true)
  assert.equal(result.delivered, false)
  assert.doesNotMatch(JSON.stringify(result), /private path/)
  assert.equal(finishes.length, 0)
})

test('Cancellation after confirmed publication cannot overwrite the receipt', async t => {
  const controller = new AbortController()
  const { send, config, events } = fixture(t, [proposal(), pass], {
    async finish({ goal, signal }) {
      signal.throwIfAborted()
      const receipt = verifyDelivery({ ...config, goal }, events)
      controller.abort()
      return receipt
    }
  })
  await send(start)
  await send(author(1, 0))
  await send(review(2, 1))
  const result = await send(deliver(3, 1), 'final', desktop, controller.signal)
  assert.equal(result.delivered, true)
  assert.equal(result.receipt.version, 1)
})

test('Limit runs to ten assignments and sixteen actions without charging replays', async t => {
  const advice = { session: writer, text: JSON.stringify({ kind: 'advice', text: 'ascending' }) }
  const { send, calls, events } = fixture(t, Array(11).fill(advice))
  await send(start)
  for (let step = 1; step <= 16; step++) {
    const body = { ...author(step, 0), op: 'consult' }
    const result = await send(body)
    assert.equal(result.ok, step <= 10)
    assert.equal(result.next, step + 1)
    assert.deepEqual(await send(body, 'retry-' + step), result)
  }
  const over = await send(author(17, 0))
  assert.equal(over.stopped, true)
  assert.equal(over.ok, false)
  assert.equal(calls.length, 10)
  assert.equal(events.length, 33)
})

test('Correct a missing worker with a new call ID at the same step without double dispatch or delivery',async t=>{
  const {send,calls}=fixture(t,[proposal()])
  await send(start)
  const invalid={step:1,op:'author',version:0}
  const response=await send(invalid,'bad')
  assert.equal(response.next,1)
  assert.equal(response.version,0)
  assert.match(response.message,/member/)
  assert.equal((await send(author(1,0),'bad')).ok,false)
  assert.equal(calls.length,0)
  const ok=await send(author(1,0),'fixed')
  assert.equal(ok.ok,true)
  assert.deepEqual(await send(author(1,0),'again'),ok)
  assert.equal(calls.length,1)
})
