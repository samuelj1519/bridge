import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { apply } from './index.js'

const pair = { session: 'A', key: 'test-only' }
const view = () => ({ expires: Date.now() + 30000, online: true, paused: true, seq: 1, epoch: 1, generation: 1 })
const request = scope => ({ scope, id: randomUUID(), epoch: 1 })

async function fixture(t) {
  const root = mkdtempDisposableSync('/private/tmp/bridge-dsh-')
  const sockets = new Set()
  const calls = []
  const agent = { id: pair.session, session: { header: {} } }
  const host = {
    agent,
    calls,
    root: root.path,
    generation: 0,
    pair: (key = pair.key) => writeFileSync(join(root.path, 'pair.json'), JSON.stringify({ ...pair, key })),
    rpc: (op, data = {}, kind = 'owner') =>
      host.dispatch(op, { session: pair.session, ...data }, new AbortController().signal, { principal: { kind } }),
    reply(op, socket) {
      const snapshot = { ...view(), generation: host.generation }
      let control
      if (op === 'pause' || op === 'resume') {
        const { epoch, id } = calls.at(-1)
        control = { id, op, epoch, generation: host.generation }
        Object.assign(snapshot, { epoch: epoch + 1, paused: op === 'pause', seq: 2 })
      }
      socket.write(JSON.stringify({ view: snapshot, control }) + '\n')
    },
  }
  const server = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    let line = ''
    socket.setEncoding('utf8').on('data', chunk => {
      line += chunk
      if (!line.endsWith('\n')) return
      const message = JSON.parse(line)
      calls.push(message)
      if (message.op === 'bind') {
        host.bound = socket
        host.onBind?.()
        socket.write(JSON.stringify({ binding: 'private', view: { ...view(), prompt: host.prompt, generation: ++host.generation } }) + '\n')
      } else host.reply(message.op, socket)
    })
  })
  t.after(async () => {
    host.dispose?.()
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    root.remove()
  })
  server.listen(join(root.path, 'bridge.sock'))
  await once(server, 'listening')
  const saved = process.env.BRIDGE_ROOT
  const entry = {
    options: { id: 'bridge-single', name: new URL('./index.js', import.meta.url).href },
    parent: { tree: { entries: () => [entry] } },
  }
  try {
    process.env.BRIDGE_ROOT = root.path
    apply({
      get: key => key === 'profileContext' && { name: 'web' },
      fiber: { entry },
      agents: { get: () => host.agent },
      sessions: { get: () => agent.session },
      on: (event, fn) => { if (event === 'agent/disposed') host.disposed = fn },
      effect: fn => { host.dispose = fn() },
      connection: { rpc: { handle: (channel, fn) => {
        assert.equal(channel, '/bridge-single')
        host.dispatch = fn
      } } },
    })
  } finally {
    if (saved === undefined) delete process.env.BRIDGE_ROOT
    else process.env.BRIDGE_ROOT = saved
  }
  return host
}

test('a root that lost privacy before pairing cannot open a binding', async t => {
  const h = await fixture(t)
  assert.equal((await h.rpc('view')).value, null)
  h.pair()
  chmodSync(h.root, 0o750)
  assert.deepEqual((await h.rpc('view')).value, { inactive: true })
  assert.deepEqual(h.calls, [])
})

test('a bind reply cannot establish a lease after the directory becomes public', async t => {
  const h = await fixture(t)
  h.pair()
  let closed
  h.onBind = () => {
    chmodSync(h.root, 0o755)
    closed = once(h.bound, 'close', { signal: AbortSignal.timeout(1000) })
  }
  assert.ok(!(await h.rpc('view')).value?.view)
  await closed
  assert.ok(h.bound.destroyed)
  assert.deepEqual(h.calls.map(c => c.op), ['bind'])
})

test('loss of root privacy revokes an open lease before forwarding the next command', async t => {
  const h = await fixture(t)
  h.pair()
  const { value: { scope } } = await h.rpc('view')
  const closed = once(h.bound, 'close', { signal: AbortSignal.timeout(1000) })
  chmodSync(h.root, 0o750)
  assert.equal((await h.rpc('resume', request(scope))).ok, false)
  await closed
  assert.deepEqual(h.calls.map(c => c.op), ['bind'])
})

test('a late view cannot disclose work or leave a live lease after loss of root privacy', async t => {
  const h = await fixture(t)
  h.pair()
  await h.rpc('view')
  const closed = once(h.bound, 'close', { signal: AbortSignal.timeout(1000) })
  h.reply = (_, socket) => {
    chmodSync(h.root, 0o750)
    socket.write(JSON.stringify({ view: { ...view(), result: { code: 'private order' } } }) + '\n')
  }
  assert.ok(!(await h.rpc('view')).value?.view)
  await closed
  assert.deepEqual(h.calls.map(c => c.op), ['bind', 'view'])
})

test('waiting for a change is scoped to a live binding and carries only the sequence', async t => {
  const h = await fixture(t)
  h.pair()
  const { value: { scope } } = await h.rpc('view')
  const read = { scope, afterSeq: 1 }
  for (const fields of [{ scope: 'stale' }, { afterSeq: -1 }, { afterSeq: 1.5 }, { id: randomUUID() }]) {
    assert.equal((await h.rpc('view', { ...read, ...fields })).ok, false)
  }
  assert.equal(h.calls.length, 1)
  const result = await h.rpc('view', read)
  assert.ok(result.value?.view)
  assert.deepEqual(h.calls.at(-1), { ...pair, binding: 'private', op: 'view', afterSeq: 1 })
  h.disposed({ agent: h.agent })
  assert.equal((await h.rpc('view', read)).ok, false)
  assert.equal(h.calls.length, 2)
})

test('only the paired live root owner reaches the service, without disclosing the binding', async t => {
  const h = await fixture(t)
  assert.deepEqual(await h.rpc('view'), { ok: true, value: null })
  h.pair()
  assert.equal((await h.rpc('view', {}, 'guest')).ok, false)
  assert.equal((await h.rpc('view', { session: 'B' })).value, null)
  h.agent.session.header.parentSession = 'parent'
  assert.equal((await h.rpc('view')).value, null)
  delete h.agent.session.header.parentSession
  assert.equal((await h.rpc('task', request('stale'))).ok, false)
  assert.deepEqual(h.calls, [])
  const { value } = await h.rpc('view')
  assert.ok(value.scope)
  assert.deepEqual(Object.keys(value).sort(), ['scope', 'view'])
  assert.notEqual(value.scope, 'private')
  assert.deepEqual(h.calls, [{ ...pair, op: 'bind' }])
  const payload = { ...request(value.scope), task: 't1', question: 'Q', version: 2, choice: 'sources' }
  assert.equal((await h.rpc('answer', { ...payload, choice: 'invalid' })).ok, false)
  assert.equal((await h.rpc('answer', { ...payload, session: 'B' })).ok, false)
  assert.equal((await h.rpc('answer', { ...payload, member: '2' })).ok, false)
  assert.equal((await h.rpc('answer', payload)).ok, true)
  assert.equal(h.calls.length, 2)
  const { scope, ...expected } = payload
  assert.deepEqual(h.calls[1], { ...pair, binding: 'private', op: 'answer', ...expected })
  h.pair('replaced')
  assert.equal((await h.rpc('task', request(scope))).ok, false)
  assert.equal(h.calls.length, 2)
})

test('start requires a prompt lease, carries only the original intent and never blocks pause', async t => {
  const legacy = await fixture(t)
  legacy.pair()
  const bound = await legacy.rpc('view')
  assert.equal((await legacy.rpc('start', request(bound.value.scope))).ok, false)
  assert.deepEqual(legacy.calls.map(c => c.op), ['bind'])

  const h = await fixture(t)
  h.prompt = true
  h.pair()
  const { value: { scope } } = await h.rpc('view')
  const first = request(scope)
  for (const changes of [{ session: 'other' }, { scope: 'other' }, { epoch: 0 }, { task: 't' },
    { afterSupplement: 's' }, { choice: 'sources' }, { generation: 1 }, { id: 'bad' }]) {
    assert.equal((await h.rpc('start', { ...first, ...changes })).ok, false)
  }
  assert.equal((await h.rpc('start', first, 'guest')).ok, false)
  assert.equal((await h.rpc('view', { ...first, generation: 1, op: 'start' })).ok, false)
  const held = Promise.withResolvers()
  const regular = h.reply
  h.reply = (op, socket) => op === 'start' ? held.resolve(socket) : regular(op, socket)
  const pending = h.rpc('start', first)
  const socket = await Promise.race([held.promise, pending.then(() => assert.fail('start rejected'))])
  assert.deepEqual(h.calls[1], { ...pair, binding: 'private', op: 'start', id: first.id, epoch: 1 })
  assert.equal((await h.rpc('pause', request(scope))).value.control.op, 'pause')
  socket.destroy()
  assert.equal((await pending).value.error, 'Disconnected. Status unknown.')
  assert.equal((await h.rpc('start', first)).ok, false)
  assert.deepEqual(h.calls.map(c => c.op), ['bind', 'start', 'pause'])
})

test('pause bypasses pending work and a lost response never triggers a resend', async t => {
  const h = await fixture(t)
  h.pair()
  const { value: { scope } } = await h.rpc('view')
  const task = Promise.withResolvers()
  const regular = h.reply
  h.reply = (op, socket) => op === 'task' ? task.resolve(socket) : regular(op, socket)
  const waiting = h.rpc('task', request(scope))
  const socket = await task.promise
  assert.equal((await h.rpc('pause', request(scope))).value.view.paused, true)
  assert.ok(!socket.destroyed)
  socket.destroy()
  assert.equal((await waiting).value.error, 'Disconnected. Status unknown.')
  await h.rpc('view')
  assert.deepEqual(h.calls.map(c => c.op), ['bind', 'task', 'pause', 'view'])
})

test('agent disposal closes the lease, invalidates in-flight data and requires a fresh view', async t => {
  const h = await fixture(t)
  h.pair()
  const { value: { scope } } = await h.rpc('view')
  const held = Promise.withResolvers()
  h.reply = (op, socket) => held.resolve(socket)
  const pending = h.rpc('view')
  const socket = await held.promise
  const closed = once(h.bound, 'close')
  h.disposed({ agent: h.agent })
  await closed
  socket.write(JSON.stringify({ view: view() }) + '\n')
  assert.ok(!(await pending).value?.view)
  assert.equal((await h.rpc('resume', request(scope))).ok, false)
  const next = await h.rpc('view')
  assert.notEqual(next.value.scope, scope)
  assert.equal((await h.rpc('task', request(scope))).ok, false)
  assert.deepEqual(h.calls.map(c => c.op), ['bind', 'view', 'bind'])
  const unloaded = once(h.bound, 'close')
  h.dispose()
  await unloaded
})

test('elapsed authorization strips late results', async t => {
  const h = await fixture(t)
  h.pair()
  await h.rpc('view')
  h.reply = (op, socket) => socket.write(JSON.stringify({
    view: { ...view(), expires: Date.now() - 1, result: { code: 'private order' } },
  }) + '\n')
  assert.deepEqual(await h.rpc('view'), { ok: true, value: { error: 'Pairing expired' } })
})

test('pending pause blocks all pages, a lost host reply seals the lease and rebind checks the original ID', async t => {
  const h = await fixture(t)
  h.pair()
  const { value: { scope } } = await h.rpc('view')
  const pause = request(scope)
  const held = Promise.withResolvers()
  h.reply = (op, socket) => held.resolve(socket)
  const stopped = h.rpc('pause', pause)
  const socket = await held.promise
  assert.match((await h.rpc('task', request(scope))).value.error, /Pause unconfirmed/)
  assert.match((await h.rpc('view')).value.error, /Pause unconfirmed/)
  const closed = once(h.bound, 'close')
  socket.destroy()
  await stopped
  await closed
  assert.equal((await h.rpc('resume', request(scope))).ok, false)

  const control = { id: pause.id, op: 'pause', epoch: 1, generation: 1 }
  h.reply = (_, socket) => socket.write(JSON.stringify({
    control, view: { ...view(), epoch: 2, generation: 2, seq: 3 },
  }) + '\n')
  const after = await h.rpc('view', { ...control, scope })
  assert.deepEqual(after.value.control, control)
  assert.notEqual(after.value.scope, scope)
  assert.deepEqual(h.calls.map(c => c.op), ['bind', 'pause', 'bind', 'view'])
  assert.deepEqual(h.calls.at(-1), { ...pair, binding: 'private', op: 'view', id: pause.id })
})

test('unreceived control fences its original generation only, then allows explicit recovery', async t => {
  const h = await fixture(t)
  h.pair()
  const { value: { scope } } = await h.rpc('view')
  const lost = { ...request(scope), op: 'resume', generation: 1 }
  const closed = once(h.bound, 'close')
  assert.match((await h.rpc('view', lost)).value.error, /Resume unconfirmed/)
  await closed
  const next = (await h.rpc('view', lost)).value
  assert.equal(next.view.generation, 2)
  assert.ok(next.view.paused)
  assert.equal(next.control, undefined)
  assert.equal((await h.rpc('view', lost)).value.scope, next.scope)
  const recovery = request(next.scope)
  const ack = (await h.rpc('resume', recovery)).value
  assert.deepEqual(ack.control, { id: recovery.id, epoch: 1, op: 'resume', generation: 2 })
  assert.equal(ack.view.paused, false)
  assert.deepEqual(h.calls.map(c => c.op), ['bind', 'view', 'bind', 'view', 'view', 'resume'])
})

test('a follow-on task carries exactly its previous task ID, never a substituted action', async t => {
  const h = await fixture(t)
  h.pair()
  const { value: { scope } } = await h.rpc('view')
  const next = { ...request(scope), task: 'previous-task' }
  assert.equal((await h.rpc('task', { ...next, choice: 'code' })).ok, false)
  assert.equal((await h.rpc('resume', next)).ok, false)
  assert.equal((await h.rpc('task', next)).ok, true)
  assert.deepEqual(h.calls.map(c => c.op), ['bind', 'task'])
  assert.equal(h.calls[1].task, next.task)
})

test('only the live owner can forward a supplement with the original answer and no new choice', async t => {
  const h = await fixture(t)
  h.pair()
  const { value: { scope } } = await h.rpc('view')
  const extra = { ...request(scope), task: 't1', question: 'q1', version: 1, answer: 'a1' }
  for (const changed of [{ scope: 'stale' }, { epoch: 0 }, { session: 'B' }, { choice: 'sources' },
    { answer: '' }, { answer: '../' }, { question: '' }, { task: '' }, { version: 0 }, { version: 2 },
    { afterSupplement: 'alt' }, { member: '02' }]) {
    assert.equal((await h.rpc('supplement', { ...extra, ...changed })).ok, false)
  }
  assert.equal((await h.rpc('supplement', extra, 'guest')).ok, false)
  assert.equal((await h.rpc('answer', extra)).ok, false)
  assert.equal(h.calls.length, 1)
  assert.equal((await h.rpc('supplement', extra)).ok, true)
  assert.deepEqual(h.calls[1], { ...pair, binding: 'private', op: 'supplement',
    id: extra.id, epoch: 1, task: 't1', question: 'q1', version: 1, answer: 'a1' })
  h.agent.session.header.parentSession = 'child'
  assert.equal((await h.rpc('supplement', extra)).ok, false)
  assert.equal(h.calls.length, 2)
})

test('a completed supplement ID belongs only on a follow-on task with the prior task ID', async t => {
  const h = await fixture(t)
  h.pair()
  const { value: { scope } } = await h.rpc('view')
  const base = request(scope)
  const next = { ...base, task: 't1', afterSupplement: 's1' }
  assert.equal((await h.rpc('task', { ...base, afterSupplement: 's1' })).ok, false)
  assert.equal((await h.rpc('task', { ...next, afterSupplement: '' })).ok, false)
  assert.equal((await h.rpc('task', { ...next, answer: 'a1' })).ok, false)
  assert.equal((await h.rpc('task', next)).ok, true)
  assert.deepEqual(h.calls.map(c => c.op), ['bind', 'task'])
  assert.deepEqual(h.calls[1], { ...pair, binding: 'private', op: 'task', id: next.id,
    epoch: 1, task: 't1', afterSupplement: 's1' })
})
