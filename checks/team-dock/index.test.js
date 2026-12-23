import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { apply } from './index.js'

async function fixture(t, suffix = '') {
  const tmp = mkdtempDisposableSync('/private/tmp/team-rpc-')
  const root = tmp.path + suffix
  const session = 'original'
  const agent = { id: session, session: { header: {} } }
  const members = ['01', '02'].map(id => ({ id, key: randomUUID() }))
  const write = (file, obj) => writeFileSync(file, JSON.stringify(obj), { mode: 0o600 })
  const calls = [], connections = new Set(), servers = [], cleanups = []
  let dispatch, stalled
  const host = {
    calls, agent, members, connections,
    publish: (items = members) => write(join(root, 'team.json'), { session, members: items }),
    pair: (member, change) => write(join(root, member.id, 'pair.json'), { session, key: member.key, ...change }),
    rpc: (op, data = {}, kind = 'owner') =>
      dispatch(op, { session, ...data }, new AbortController().signal, { principal: { kind } }),
    hold: () => { stalled = Promise.withResolvers(); return stalled.resolve },
  }
  t.after(async () => {
    for (const close of cleanups) close()
    for (const socket of connections) socket.destroy()
    for (const server of servers) await new Promise(resolve => server.close(resolve))
    tmp.remove()
  })
  for (const member of members) {
    const path = join(root, member.id)
    mkdirSync(path, { mode: 0o700 })
    host.pair(member)
    let epoch = 1, generation = 0
    const server = createServer(socket => {
      connections.add(socket)
      socket.once('close', () => connections.delete(socket))
      let line = ''
      socket.setEncoding('utf8').on('data', async chunk => {
        line += chunk
        if (!line.endsWith('\n')) return
        const request = JSON.parse(line)
        assert.equal(request.key, member.key)
        calls.push([member.id, request.op, request.id])
        const reply = {}
        if (request.op === 'bind') reply.binding = 'lease' + (++generation)
        if (request.op === 'pause') {
          if (stalled) await stalled.promise
          reply.control = { id: request.id, op: request.op, epoch: epoch++, generation }
        }
        reply.view = { epoch, generation, seq: calls.length, expires: Date.now() + 60000 }
        socket.write(JSON.stringify(reply) + '\n')
      })
    })
    servers.push(server)
    server.listen(join(path, 'bridge.sock'))
    await once(server, 'listening')
  }
  const keys = { BRIDGE_ROOT: root, BRIDGE_TEAM: '2' }
  const saved = { ...process.env }
  try {
    Object.assign(process.env, keys)
    apply({
      agents: { get: () => agent }, sessions: { get: () => agent.session },
      on() {}, effect: fn => cleanups.push(fn()),
      connection: { rpc: { handle(name, fn) { assert.equal(name, '/bridge-team-probe'); dispatch = fn } } },
    })
    assert.equal(process.env.BRIDGE_ROOT, root)
  } finally {
    for (const key in keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
  return host
}

test('member path joining cannot turn a noncanonical team root into a valid origin', async t => {
  const h = await fixture(t, '/')
  h.publish()
  assert.equal((await h.rpc('roster')).value, null)
  assert.equal((await h.rpc('view', { member: '01' })).value, null)
  assert.deepEqual(h.calls, [])
})

test('only a complete fixed roster on the original live owner root is visible', async t => {
  const h = await fixture(t)
  const roster = () => h.rpc('roster')
  assert.equal((await roster()).value, null)
  h.publish(h.members.slice(0, 1))
  assert.equal((await roster()).value, null)
  h.publish([h.members[0], h.members[0]])
  assert.equal((await roster()).value, null)
  h.pair(h.members[1], { key: h.members[0].key })
  h.publish([h.members[0], { ...h.members[1], key: h.members[0].key }])
  assert.equal((await roster()).value, null)
  h.publish()
  h.pair(h.members[1], { session: 'neighbor' })
  assert.equal((await roster()).value, null)
  h.pair(h.members[1])
  assert.equal((await h.rpc('roster', {}, 'guest')).ok, false)
  assert.equal((await h.rpc('roster', { session: 'neighbor' })).value, null)
  h.agent.session.header.origin = 'child'
  assert.equal((await roster()).value, null)
  delete h.agent.session.header.origin
  assert.deepEqual(await roster(), { ok: true, value: { members: ['01', '02'] } })
  assert.equal((await h.rpc('view', { member: '../' })).ok, false)
  assert.deepEqual(h.calls, [])
})

test('a held control fences only its own member, rejects retargets and returns the same ID', async t => {
  const h = await fixture(t)
  h.publish()
  const bind = async member => ({ member, epoch: 1, id: member + '_' + randomUUID(),
    scope: (await h.rpc('view', { member })).value.scope })
  const first = await bind('01'), second = await bind('02')
  assert.notEqual(first.scope, second.scope)
  for (const payload of [{ ...second, id: first.id }, { ...second, scope: first.scope },
    { ...second, id: first.id.slice(3) }, { ...second, member: '03' }]) {
    assert.equal((await h.rpc('task', payload)).ok, false)
  }
  assert.equal(h.calls.length, 2)
  const release = h.hold()
  const waiting = h.rpc('pause', first)
  assert.equal((await h.rpc('task', first)).value.error, 'Pause unconfirmed')
  assert.ok((await h.rpc('task', second)).value.view)
  release()
  assert.equal((await waiting).value.control.id, first.id)
  assert.equal((await h.rpc('task', first)).ok, false)
  assert.deepEqual(h.calls.filter(c => c[1] === 'task'), [['02', 'task', second.id.slice(3)]])
})

test('a changed peer pair closes both bindings and suppresses an in-flight reply', async t => {
  const h = await fixture(t)
  h.publish()
  const { value } = await h.rpc('view', { member: '01' })
  await h.rpc('view', { member: '02' })
  const release = h.hold()
  const pending = h.rpc('pause', { member: '01', scope: value.scope, epoch: 1, id: '01_' + randomUUID() })
  h.pair(h.members[1], { key: 'replaced' })
  assert.equal((await h.rpc('roster')).value, null)
  release()
  assert.ok(!(await pending).value?.view)
  h.pair(h.members[1])
  assert.ok(!(await h.rpc('view', { member: '01' })).value?.view)
  for (let i = 0; h.connections.size && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(h.connections.size, 0)
})

test('the team probe does not inherit single-member supplement commands or task fields', async t => {
  const h = await fixture(t)
  h.publish()
  const member = '01'
  const { value: { scope } } = await h.rpc('view', { member })
  const data = { member, scope, epoch: 1, id: '01_' + randomUUID(), task: 't1' }
  const extra = { ...data, question: 'q1', version: 1, answer: 'a1' }
  assert.equal((await h.rpc('supplement', extra)).ok, false)
  assert.equal((await h.rpc('task', { ...data, afterSupplement: 's1' })).ok, false)
  assert.equal((await h.rpc('task', data)).ok, true)
  assert.deepEqual(h.calls.map(c => c[1]), ['bind', 'task'])
})
