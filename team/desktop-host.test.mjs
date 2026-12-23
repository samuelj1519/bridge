import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, install } from './desktop/index.js'
import { verifySteering } from './desktop/steering.js'
import { createWork } from './work.mjs'
import { checkArtifact, pin, verifyDelivery, verifyFinish } from './host.mjs'
import { verifyAdjustment } from './desktop-observer.mjs'
import { ledgerGoal, ledgerChange } from './examples/verify-ledger.mjs'
import { reasons, settle } from './desktop-outcome.mjs'

const goal = 'Fix the query\nKeep the original parameters'
const input = { id: 'm', role: 'user', source: { kind: 'user', rpcId: 'original' }, content: [{ type: 'text', text: goal }] }

function fixture(t, first = input, source = 'private source') {
  const root = mkdtempSync(join(tmpdir(), 'bridge-desktop-'))
  const config = { root, workspace: join(root, 'workspace'), members: { codex: 'codex', agy: 'agy' },
    desktop: true, launcher: process.pid, source, sourceName: 'input.sql', goal: '', workId: randomUUID(), expires: Date.now() + 60000 }
  const path = name => join(root, name)
  const read = name => JSON.parse(readFileSync(path(name), 'utf8'))
  const has = name => existsSync(path(name))
  const ctx = new EventEmitter()
  const account = { getState: async () => ({ status: 'credential-stored' }) }
  const copies = []
  class Controller {
    async fork(...args) {
      copies.push({ receiver: this, args })
      return 'child'
    }
  }
  const controller = new Controller()
  const services = { deepseekAccount: account, sessionController: controller }
  ctx.get = name => services[name]
  const live = new Map(), starts = [], actions = [], effects = []
  let handler, initiator, delivered = false, stopped = false
  const peer = new AbortController()
  const signal = new AbortController()
  const run = new AbortController()
  ctx.effect = fn => effects.push(fn())
  ctx.dispose = () => effects.splice(0).reverse().forEach(dispose => dispose())
  t.after(() => { ctx.dispose(); rmSync(root, { recursive: true, force: true }) })
  ctx.agents = { get: id => live.get(id), currentInitiator: () => initiator, turnBoundaryOf: session => session.boundary }
  ctx.sessions = { get: id => live.get(id)?.session }
  ctx.tools = { getAll: agent => agent.ctx.tools.registry.getAll(agent) }
  ctx.connection = { rpc: { handle(name, fn) { assert.equal(name, '/bridge-team'); handler = fn } } }
  const work = {
    stop() { stopped = true },
    revise(requirements) { work.requirements = requirements },
    status: () => ({ delivered, stopped }),
    async act(action) {
      actions.push(action)
      delivered = action.op === 'deliver'
      return { ok: true, delivered, stopped, version: 1, message: 'Result' }
    },
  }
  install(ctx, config, value => {
    starts.push(value)
    return { work, signal: run.signal }
  })
  function create({ source = 'startup', header = {}, id = randomUUID(), turn = 0 } = {}) {
    const local = new EventEmitter()
    local.tools = { include(registry) { this.registry = registry }, restrict(filter) { this.filter = filter } }
    local.systemPrompt = { section(x) { this.directive = x }, context(x) { this.source = x } }
    const session = { id, header: { cwd: config.workspace, ...header }, boundary: { lastTurn: turn, openTurnStartSeq: null } }
    const agent = { id, session, ctx: local, status: 'idle', inbox: { nextStep: [], nextTurn: [] },
      cancel() { signal.abort() } }
    live.set(id, agent)
    ctx.emit('agent/created', { agent, source })
    return agent
  }
  function rpc(agent, method = 'bind', extra = {}, principal = 'owner', request = new AbortController()) {
    return handler(method, { session: agent.id, ...extra }, request.signal, { principal: { kind: principal }, signal: peer.signal })
  }
  const view = async agent => (await rpc(agent, 'view')).value
  async function bind() {
    const agent = create()
    assert.equal((await rpc(agent)).value.state, 'ready')
    return agent
  }
  function emit(agent, type, data, surfaceOp = 'append') {
    ctx.emit('session/event', agent.session, { type, data, surfaceOp })
  }
  async function step(agent, messages, step = 1) {
    const [before] = agent.ctx.listeners('agent/pre-step')
    return (await before({ agent, step, turn: 1, messages, signal: signal.signal },
      async () => ({ kind: 'enter', messages }))).kind
  }
  async function start(agent, actual = first, model = { provider: 'deepseek-account', model: 'deepseek-flash' }) {
    emit(agent, 'agent/inbox/spliced', { inserted: [first] })
    agent.status = 'running'
    emit(agent, 'turn/start', { turn: 1 })
    assert.equal(await step(agent, [first]), 'enter')
    assert.equal(starts.length, 0)
    emit(agent, 'user/message', actual)
    const data = { name: 'bridge:source', text: JSON.stringify({ source: config.source }) }
    emit(agent, 'user/message', { source: { kind: 'runtime-context', sections: [data] } })
    emit(agent, 'request/header', { header: { config: model, tools: [{ name: 'bridge_team' }] } })
  }
  function call(agent, op = 'deliver', callId = randomUUID()) {
    initiator = agent
    const [tool] = ctx.tools.getAll(agent)
    const action = typeof op === 'string' ? { op, version: 1 } : op
    return tool.execute(action, { agent, definition: tool, signal: new AbortController().signal,
      callId, rootCallId: callId, toolStep: { agent, declares: entry => entry === tool } })
  }
  return { ctx, peer, config, path, read, has, starts, actions, signal, run, work, create, bind, rpc, view, emit, start, step, call,
    services, account, controller, copies }
}

test('daily profiles, expired runs and a prefilled goal never activate the desktop host', async t => {
  const previous = process.env.BRIDGE_RUN_DIR
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-apply-')))
  t.after(() => {
    if (previous === undefined) delete process.env.BRIDGE_RUN_DIR
    else process.env.BRIDGE_RUN_DIR = previous
    rmSync(root, { force: true, recursive: true })
  })
  process.env.BRIDGE_RUN_DIR = root
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const profile = { name: 'desktop', dir: join(root, 'leader/dsh/profiles/desktop') }
  const config = { desktop: true, launcher: process.pid, goal: '', root, workspace, expires: Date.now() + 60000 }
  const register = (profilePatch, runPatch, controller) => {
    const ctx = new EventEmitter()
    let registered = false, dispose
    ctx.get = key => ({ profileContext: { ...profile, ...profilePatch }, sessionController: controller })[key]
    ctx.effect = fn => { dispose = fn() }
    ctx.connection = { rpc: { handle() { registered = true } } }
    writeFileSync(join(root, 'run.json'), JSON.stringify({ ...config, ...runPatch }))
    apply(ctx)
    dispose?.()
    return registered
  }
  assert.equal(register({ name: 'headless' }), false)
  assert.equal(register({ dir: join(root, 'daily') }), false)
  assert.equal(register({}, { expires: 1 }), false)
  assert.equal(register({}, { goal }), false)
  assert.equal(register({}, { workspace: root }), false)
  assert.equal(register({}), true)
  const sessionId = 'previous'
  writeFileSync(join(root, 'bound-session.json'), JSON.stringify({ sessionId }))
  settle(root, { complete: { sessionId } })
  const fresh = { async fork() { return 'child' } }
  assert.equal(register({}, { expires: 1, launcher: -1 }, fresh), false)
  await assert.rejects(fresh.fork({ sessionId }), { code: 'session/fork-unavailable' })
  assert.equal(await fresh.fork({ sessionId: 'other' }), 'child')
})

test('only an explicit owner bind authorizes the unique blank root before any goal', async t => {
  const f = fixture(t)
  const other = f.create({ header: { cwd: '/elsewhere' } })
  const child = f.create({ header: { parentSession: 'parent' } })
  const agent = f.create()
  for (const wrong of [other, child]) assert.equal((await f.rpc(wrong)).value, null)
  assert.equal(await f.view(agent), null)
  assert.equal((await f.rpc(agent, 'bind', {}, 'guest')).ok, false)
  assert.equal((await f.rpc(agent, 'bind', { goal })).ok, false)
  assert.equal((await f.rpc(agent, 'launch')).ok, false)
  assert.equal(agent.ctx.tools.registry, undefined)
  assert.equal(f.has('bound-session.json'), false)
  const ready = await f.rpc(agent)
  assert.equal(ready.value.state, 'ready')
  assert.deepEqual(await f.rpc(agent), ready)
  assert.deepEqual(f.read('bound-session.json'), { sessionId: agent.id })
  assert.equal(f.has('goal.json'), false)
  assert.deepEqual(agent.ctx.tools.filter, { allow: [] })
  assert.deepEqual(f.ctx.tools.getAll(agent).map(x => x.name), ['bridge_team'])
  assert.equal(agent.ctx.systemPrompt.source.text({ agent: child }), '')
  assert.deepEqual(JSON.parse(agent.ctx.systemPrompt.source.text({ agent })), { source: f.config.source })
  const neighbor = f.create()
  f.emit(neighbor, 'user/message', input)
  assert.equal((await f.rpc(neighbor)).value, null)
  assert.equal(neighbor.ctx.tools.registry, undefined)
  assert.equal(f.starts.length, 0)
  f.create({ id: agent.id })
  assert.equal(await f.view(agent), null)
})

test('ambiguous, resumed, nonempty, derived or already bound conversations never acquire the tool', async t => {
  for (const setup of [
    f => { f.create(); return f.create() }, f => f.create({ source: 'resume' }), f => f.create({ turn: 1 }),
    f => f.create({ header: { origin: 'fork' } }), f => f.create({ header: { isSeeded: true } }),
    f => { writeFileSync(f.path('bound-session.json'), '{}'); return f.create() },
    f => { const agent = f.create(); agent.inbox.nextStep.push(input); return agent },
  ]) {
    const f = fixture(t)
    const agent = setup(f)
    assert.equal((await f.rpc(agent)).value, null)
    assert.equal(agent.ctx.tools.registry, undefined)
  }
})

test('all native fork forms stop before copying the dedicated session, even after disposal or reload', async t => {
  const f = fixture(t)
  const original = Object.getPrototypeOf(f.controller).fork
  // Each gateway invocation sees the same service through its own Cordis view.
  f.services.sessionController = new Proxy(f.controller, {
    get(target, key, receiver) {
      const method = Reflect.get(target, key, receiver)
      return key === 'fork' ? method.bind(receiver) : method
    },
  })
  const agent = await f.bind()
  const gateway = new Proxy(f.controller, {})
  async function blocked() {
    for (const option of [{}, { atSeq: 4 }, { origin: 'side', atSeq: 2 }]) {
      await assert.rejects(gateway.fork({ sessionId: agent.id, ...option }), {
        isDSHRemoteError: true, code: 'session/fork-unavailable', details: { sessionId: agent.id },
      })
    }
    assert.equal(f.copies.length, 0)
  }
  await blocked()
  assert.equal(Object.getOwnPropertyDescriptor(f.controller, 'fork').configurable, true)
  assert.equal(Object.getPrototypeOf(f.controller).fork, original)
  await f.start(agent)
  f.signal.abort()
  await blocked()
  f.ctx.emit('agent/disposed', { agent })
  f.ctx.dispose()
  await blocked()
  const guard = f.controller.fork
  install(f.ctx, f.config)
  assert.equal(f.controller.fork, guard)
  await blocked()
  const request = { sessionId: 'ordinary', atSeq: 5, origin: 'side' }
  const signal = new AbortController().signal
  assert.equal(await gateway.fork(request, signal), 'child')
  assert.equal(f.copies.length, 1)
  assert.equal(f.copies[0].receiver, gateway)
  assert.equal(f.copies[0].args[0], request)
  assert.equal(f.copies[0].args[1], signal)
})

test('missing fork protection or unconfirmed login cannot register the session or expose the tool', async t => {
  for (const mode of ['missing', 'signed-out', 'unknown', 'throw', 'no-controller', 'sealed']) {
    const f = fixture(t)
    if (mode === 'no-controller') delete f.services.sessionController
    else if (mode === 'sealed') Object.freeze(f.controller)
    else if (mode === 'missing') delete f.services.deepseekAccount
    else f.account.getState = async () => {
      if (mode === 'throw') throw Error('private account details')
      return { status: mode }
    }
    const agent = f.create()
    const { value } = await f.rpc(agent)
    assert.equal(value?.state, 'failed', mode)
    assert.match(value.message, ['no-controller', 'sealed'].includes(mode) ? /fork/ : /original client.*signed in/)
    assert.match(value.message, /restart/)
    assert.doesNotMatch(value.message, /private/)
    assert.deepEqual(await f.view(agent), value)
    assert.equal(await f.view(f.create()), null)
    assert.equal(f.has('bound-session.json'), false)
    assert.equal(agent.ctx.tools.registry, undefined)
    assert.equal(f.starts.length, 0)
  }
})

test('binding rechecks the original blank session and authorization after login resolves', async t => {
  for (const change of [
    (f, agent) => { agent.inbox.nextTurn.push(input) },
    (f, agent) => { agent.session = { ...agent.session } },
    f => { f.create() }, f => f.peer.abort(), f => f.ctx.dispose(),
    (f, agent) => f.ctx.emit('agent/disposed', { agent }),
    (f, agent, request) => request.abort(), f => { f.config.expires = 0 },
    f => settle(f.config.root, { message: 'stopped' }),
  ]) {
    const f = fixture(t)
    const agent = f.create()
    const login = Promise.withResolvers()
    f.account.getState = () => login.promise
    const request = new AbortController()
    const pending = f.rpc(agent, 'bind', {}, 'owner', request)
    assert.equal(f.has('bound-session.json'), false)
    change(f, agent, request)
    login.resolve({ status: 'credential-stored' })
    assert.notEqual((await pending).value?.state, 'ready')
    assert.equal(f.has('bound-session.json'), false)
    assert.equal(agent.ctx.tools.registry, undefined)
  }
})

test('each model step needs a current login and still-authorized original session', async t => {
  for (const mode of ['signed-out', 'stopped', 'replaced', 'tool-change', 'next-step']) {
    const f = fixture(t)
    const agent = await f.bind()
    if (mode === 'next-step') await f.start(agent)
    else {
      f.emit(agent, 'agent/inbox/spliced', { inserted: [input] })
      f.emit(agent, 'turn/start', { turn: 1 })
    }
    const login = Promise.withResolvers()
    f.account.getState = () => login.promise
    const getAll = f.ctx.tools.getAll
    const pending = mode === 'next-step' ? f.step(agent, [], 2) : f.step(agent, [input])
    if (mode === 'stopped') f.signal.abort()
    if (mode === 'replaced') f.create({ id: agent.id })
    if (mode === 'tool-change') f.ctx.tools.getAll = () => []
    const loggedOut = mode === 'signed-out' || mode === 'next-step'
    login.resolve({ status: loggedOut ? 'signed-out' : 'credential-stored' })
    assert.equal(await pending, 'reject', mode)
    assert.equal(f.has('goal.json'), mode === 'next-step')
    assert.equal(f.starts.length, mode === 'next-step' ? 1 : 0)
    if (loggedOut) assert.match((await f.view(agent)).message, /original client.*signed in.*restart/)
    f.ctx.tools.getAll = getAll
    await assert.rejects(f.call(agent))
    assert.equal(f.actions.length, 0)
  }
})

test('the original view keeps the winning stop reason and never displays raw errors', async t => {
  for (const message of [reasons.hc, reasons.metadata, reasons.receipt, reasons.expired, 'private error']) {
    const f = fixture(t)
    const agent = await f.bind()
    await f.start(agent)
    settle(f.config.root, { message })
    const expected = message === 'private error' ? reasons.stopped : message
    const value = await f.view(agent)
    assert.equal(value.state, 'failed')
    assert.equal(value.message, expected)
    assert.match(value.message, /restart/)
    f.signal.abort()
    assert.deepEqual(await f.view(agent), value)
    assert.equal(f.read('terminal/cancelled').message, message)
    assert.equal(await f.view(f.create()), null)
    await assert.rejects(f.call(agent))
    assert.equal(f.actions.length, 0)
  }
})

test('first native text starts exactly once and only a matching verified receipt releases its file', async t => {
  const f = fixture(t)
  const agent = await f.bind()
  await f.start(agent)
  for (const kind of ['time-context', 'latest-reminder']) {
    f.emit(agent, 'user/message', { role: 'user', source: { kind, form: 'snapshot' } })
  }
  assert.deepEqual(f.starts, [{ ...f.config, goal }])
  assert.deepEqual(f.read('goal.json'), { sessionId: agent.id, goal })
  assert.equal(f.config.goal, '')
  assert.equal((await f.view(agent)).state, 'running')
  const pending = await f.call(agent)
  assert.equal(pending.delivered, false)
  assert.match(pending.message, /Verification will run after this turn ends/)
  assert.equal(await f.step(agent, [], 2), 'enter')
  f.emit(agent, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  assert.deepEqual(f.read('turn.json'), { type: 'final', sessionId: agent.id, reason: { kind: 'completed' } })
  assert.equal((await f.view(agent)).state, 'running')
  const events = readFileSync(f.path('events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.deepEqual(events.map(e => e.type), ['mounted', 'input', 'input', 'model-request', 'input', 'input', 'call', 'result', 'turn'])
  assert.equal(events[3].model, 'deepseek-flash')
  assert.equal(events[3].seen, 0)
  assert.deepEqual(events.filter(e => e.type === 'input').map(e => e.source),
    ['user', 'runtime-context', 'time-context', 'latest-reminder'])
  assert.equal(events.at(-2).delivered, true)
  assert.doesNotMatch(JSON.stringify(events), /private source|Fix the query/)
  const artifact = f.path('delivery.txt')
  const text = 'SELECT 1;\n'
  const verified = { version: 1, sha256: createHash('sha256').update(text).digest('hex') }
  const receipt = { sessionId: agent.id, workId: f.config.workId, artifact, verified }
  writeFileSync(artifact, text)
  mkdirSync(f.path('terminal'))
  for (const change of [{ sessionId: 'other' }, { workId: 'other' }, { artifact: f.path('other') }]) {
    writeFileSync(f.path('terminal/complete.json'), JSON.stringify({ ...receipt, ...change }))
    assert.equal((await f.view(agent)).state, 'failed')
  }
  writeFileSync(f.path('terminal/complete.json'), JSON.stringify(receipt))
  const result = await f.view(agent)
  assert.equal(result.state, 'complete')
  assert.equal(result.text, text)
  assert.deepEqual(result.verified, verified)
  assert.equal(await f.view(f.create()), null)
  f.signal.abort()
  assert.deepEqual(await f.view(agent), result)
  assert.equal(f.has('terminal/cancelled'), false)
  await assert.rejects(f.controller.fork({ sessionId: agent.id }), { code: 'session/fork-unavailable' })
  writeFileSync(artifact, 'changed')
  assert.equal((await f.view(agent)).state, 'failed')
})

test('only unmodified local user text with the original RPC identifier can start work', async t => {
  for (const patch of [
    { role: 'assistant' }, { id: '' }, { source: { kind: 'user' } }, { source: { ...input.source, principal: { kind: 'guest' } } },
    { source: { kind: 'retry', rpcId: 'r' } }, { source: { kind: 'runtime-context' } },
    { content: [...input.content, { type: 'image' }] }, { content: [{ type: 'text', text: '  ' }] },
    { content: [{ type: 'text', text: '€'.repeat(1400) }] },
  ]) {
    const f = fixture(t)
    const agent = await f.bind()
    const message = { ...input, ...patch }
    f.emit(agent, 'agent/inbox/spliced', { inserted: [message] })
    f.emit(agent, 'turn/start', { turn: 1 })
    assert.equal(await f.step(agent, [message]), 'reject')
    assert.equal(f.has('terminal/cancelled'), true)
    assert.equal(f.starts.length, 0)
  }
  const f = fixture(t)
  const agent = await f.bind()
  await f.start(agent, { ...input, source: { ...input.source, rpcId: 'different' } })
  assert.equal(f.starts.length, 0)
  assert.equal(f.has('terminal/cancelled'), true)
})

test('stopping, replacement input, disposal and permission drift block all new dispatches', async t => {
  for (const stop of [
    f => { f.config.launcher = -1 }, f => f.peer.abort(), f => f.signal.abort(), f => f.run.abort(), f => f.ctx.dispose(),
    (f, agent) => f.emit(agent, 'agent/inbox/spliced', { inserted: [input] }),
    (f, agent) => f.emit(agent, 'user/message', { source: { kind: 'runtime-context', sections: [] } }),
    (f, agent) => f.emit(agent, 'request/header', { header: { config: { provider: 'deepseek-account', model: 'deepseek-flash' }, tools: [{ name: 'bash' }] } }),
    (f, agent) => f.ctx.emit('agent/disposed', { agent }),
    (f, agent) => f.emit(agent, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
    (f, agent) => f.emit(agent, 'turn/end', { turn: 1, reason: { kind: 'canceled' } }),
  ]) {
    const f = fixture(t)
    const agent = await f.bind()
    await f.start(agent)
    stop(f, agent)
    if (f.config.launcher < 0) await new Promise(resolve => setTimeout(resolve, 170))
    assert.equal(f.has('terminal/cancelled'), true)
    assert.equal(f.work.status().stopped, true)
    await assert.rejects(f.call(agent))
    assert.equal(f.actions.length, 0)
    if (f.peer.signal.aborted) assert.equal((await f.rpc(agent,'view')).ok,false)
    else assert.equal((await f.view(agent)).state, 'failed')
  }
})

test('an unqueued message or an altered queued goal cannot authorize dispatch', async t => {
  for (const inserted of [[], [{ ...input, id: 'different' }]]) {
    const f = fixture(t)
    const agent = await f.bind()
    f.emit(agent, 'agent/inbox/spliced', { inserted })
    f.emit(agent, 'turn/start', { turn: 1 })
    assert.equal(await f.step(agent, [input]), 'reject')
    assert.equal(f.starts.length, 0)
    assert.equal(f.has('terminal/cancelled'), true)
  }
})

test('after delivery a new turn cannot overwrite prior evidence or issue calls', async t => {
  const f = fixture(t)
  const agent = await f.bind()
  await f.start(agent)
  await f.call(agent)
  f.emit(agent, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  const before = readFileSync(f.path('events.jsonl'), 'utf8')
  settle(f.config.root, { complete: {} })
  f.emit(agent, 'turn/start', { turn: 2 })
  f.emit(agent, 'turn/end', { turn: 2, reason: { kind: 'blocked' } })
  await assert.rejects(f.call(agent))
  assert.equal(readFileSync(f.path('events.jsonl'), 'utf8'), before)
  assert.equal(f.has('terminal/cancelled'), false)
})

function adjustment(text = 'Show the agy terminal') {
  return { ...input, id: randomUUID(), source: { kind: 'user', rpcId: randomUUID() },
    content: [{ type: 'text', text }] }
}

function enqueue(f, agent, message, patch) {
  f.emit(agent, 'agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [message], ...patch })
}

function claim(f, agent) {
  f.emit(agent, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: 1, inserted: [] })
}

const focus = { op: 'guide', version: 1, view: 'terminal', member: 'agy', task: 'Show the reviewer terminal', revise: false }

function header(f, agent) {
  f.emit(agent, 'request/header', { header: { config: { provider: 'deepseek-account', model: 'deepseek-flash' }, tools: [{ name: 'bridge_team' }] } })
}

async function admit(f, agent, ...messages) {
  f.emit(agent, 'agent/inbox/spliced', { target: 'next-step', start: 0, removedCount: messages.length, inserted: [] })
  assert.equal(await f.step(agent, messages, 2), 'enter')
  for (const message of messages) f.emit(agent, 'user/message', message)
  // DSH rc.4 can reuse the initial headers for the lead turn. An update produces only a verified user/message.
}

test('an incomplete revision cannot disappear when a later message only changes focus', async t => {
  const f = fixture(t)
  const agent = await f.bind()
  await f.start(agent)
  const first = adjustment('Please remove pagination'), second = adjustment()
  f.work.status = () => ({ version: 2 })
  enqueue(f, agent, first)
  await admit(f, agent, first)
  const change = { ...focus, version: 2, view: undefined, revise: true }
  assert.equal((await f.call(agent, change, 'missing-view')).ok, false)
  enqueue(f, agent, second)
  await admit(f, agent, second)
  assert.equal((await f.call(agent, { ...focus, version: 2 })).ok, false)
  assert.equal((await f.call(agent, { op: 'deliver', version: 2 })).ok, false)
  assert.deepEqual(f.actions, [])
})

test('an original-turn adjustment blocks pending calls until read and answered, observation keeps the reviewed draft', async t => {
  const f = fixture(t)
  const agent = await f.bind()
  await f.start(agent)
  const msg = adjustment()
  f.work.status = () => ({ version: 1 })
  enqueue(f, agent, msg)
  assert.equal(f.has('terminal/cancelled'), false)
  assert.equal((await f.view(agent)).board.guide.status, 'pending')
  assert.equal((await f.call(agent)).ok, false)
  claim(f, agent)
  assert.equal(await f.step(agent, [msg], 2), 'enter')
  assert.equal((await f.call(agent, focus)).ok, false)
  f.emit(agent, 'user/message', msg)
  header(f, agent)
  assert.equal((await f.call(agent, 'author')).ok, false)
  for (const patch of [{ version: 0 }, { member: 'unknown' }, { view: 'raw' }, { revise: 'yes' }]) {
    assert.equal((await f.call(agent, { ...focus, ...patch })).ok, false)
  }
  assert.equal((await f.call(agent, focus)).ok, true)
  assert.deepEqual((await f.view(agent)).board.guide, {
    seq: 1, revision: 1, status: 'answered', message: focus.task, member: 'agy', view: 'terminal', revise: false,
  })
  assert.equal((await f.call(agent, focus)).ok, false)
  assert.equal(f.actions.length, 0)
  assert.equal((await f.call(agent)).ok, true)
  assert.deepEqual(f.actions.map(a => a.op), ['deliver'])
  const rows = readFileSync(f.path('events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(rows.filter(e => e.type === 'input' && e.source === 'user').length, 1)
  assert.equal(rows.filter(e => e.type === 'guide').length, 1)
  assert.doesNotMatch(JSON.stringify(rows), /Show the agy terminal/)
  assert.doesNotThrow(() => verifySteering(rows))
  for (const type of ['steer-queued', 'steer', 'guide']) {
    assert.throws(() => verifySteering(rows.filter(e => e.type !== type)), /update/)
  }
})

test('one supplement can change focus after a reply while authorizing only one revision', async t => {
  const f = fixture(t)
  const agent = await f.bind()
  await f.start(agent)
  let version = 1
  f.work.status = () => ({ version, draftSeq: version - 1 })
  const requirement = 'add a sorting comment'
  const request = { op: 'guide', version, task: 'I will request a sorting comment', revise: true, requirement }
  assert.equal((await f.call(agent, { ...request, view: 'all' })).ok, false)
  const msg = adjustment('Show the agy terminal and add a sorting comment')
  enqueue(f, agent, msg)
  claim(f, agent)
  assert.equal(await f.step(agent, [msg], 2), 'enter')
  f.emit(agent, 'user/message', msg)
  header(f, agent)
  assert.equal((await f.call(agent, request)).ok, false)
  assert.equal((await f.call(agent, { ...request, view: 'all' })).ok, true)
  assert.equal((await f.call(agent, { ...focus, revise: true, requirement })).ok, true)
  const guide = (await f.view(agent)).board.guide
  assert.deepEqual([guide.seq, guide.revision, guide.view, guide.member, guide.revise], [1, 2, 'terminal', 'agy', true])
  assert.equal((await f.call(agent, { ...request, view: 'checks', revise: false, requirement: undefined })).ok, true)
  assert.equal((await f.call(agent)).ok, false)
  version = 2
  const act = f.work.act
  f.work.act = async action => ({ ...await act(action), version })
  assert.equal((await f.call(agent, { ...focus, version, revise: true, requirement })).ok, true)
  assert.deepEqual(f.work.requirements, [{ seq: 1, requirement }])
  assert.equal((await f.call(agent, { op: 'deliver', version })).ok, true)
  assert.deepEqual(f.actions.map(a => a.op), ['deliver'])
  const rows = readFileSync(f.path('events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  const changes = rows.filter(e => e.type === 'guide')
  assert.deepEqual(changes.map(e => [e.seq, e.revision]), [[1, 1], [1, 2], [1, 3], [1, 4]])
  assert.doesNotThrow(() => verifySteering(rows))
  for (const patch of [{ revision: 1 }, { seq: 2 }, { revise: false }, { id: 'unknown' }]) {
    assert.throws(() => verifySteering(rows.map(e => e === changes[1] ? { ...e, ...patch } : e)), /update/)
  }
})

test('an adjustment while authoring fences the actual returned draft and cannot race through a late stop', async t => {
  for (const stop of [false, true]) {
    const f = fixture(t)
    const agent = await f.bind()
    await f.start(agent)
    const authored = Promise.withResolvers()
    let version = 0
    f.work.status = () => ({ version, draftSeq: version === 2 ? 1 : 0 })
    f.work.act = async action => {
      f.actions.push(action)
      await authored.promise
      version = action.op === 'author' ? version + 1 : version
      return { ok: true, version, delivered: action.op === 'deliver', stopped: false, message: 'Returned' }
    }
    const draft = v => f.call(agent, { op: 'author', version: v, member: 'codex', task: 'Finish the query' })
    const running = draft(0)
    const change = adjustment('Please remove pagination')
    enqueue(f, agent, change)
    if (stop) f.signal.abort()
    authored.resolve()
    if (stop) {
      await assert.rejects(running)
      assert.equal(f.has('terminal/cancelled'), true)
      await assert.rejects(f.call(agent, focus))
      continue
    }
    assert.equal((await running).version, 1)
    claim(f, agent)
    assert.equal(await f.step(agent, [change], 2), 'enter')
    f.emit(agent, 'user/message', change)
    header(f, agent)
    assert.equal((await f.call(agent, { ...focus, revise: true, requirement: 'remove pagination' })).ok, true)
    assert.equal((await f.call(agent)).ok, false)
    assert.equal((await draft(1)).version, 2)
    assert.equal((await f.call(agent, { op: 'deliver', version: 2 })).ok, true)
    assert.deepEqual(f.actions.map(a => a.op), ['author', 'author', 'deliver'])
    const rows = readFileSync(f.path('events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.doesNotThrow(() => verifySteering(rows))
    assert.throws(() => verifySteering(rows.map(e => e.delivered ? { ...e, version: 1 } : e)), /version/)
    assert.throws(() => verifySteering(rows.map(e => e.type === 'steer' ? { ...e, digest: 'different' } : e)), /input/)
  }
})

test('a revision requested during work requires a new draft even after another focus change', async t => {
  const f = fixture(t)
  const agent = await f.bind()
  await f.start(agent)
  const first = adjustment('Please add a comment on the first line'), second = adjustment()
  let version = 1
  f.work.status = () => ({ version, draftSeq: version === 2 ? 2 : 0 })
  enqueue(f, agent, first)
  claim(f, agent)
  enqueue(f, agent, second)
  assert.equal(await f.step(agent, [first], 2), 'enter')
  f.emit(agent, 'user/message', first)
  header(f, agent)
  assert.equal((await f.call(agent, focus)).ok, false)
  claim(f, agent)
  assert.equal(await f.step(agent, [second], 3), 'enter')
  f.emit(agent, 'user/message', second)
  header(f, agent)
  assert.equal((await f.call(agent, { ...focus, revise: true, requirement: 'add a comment on the first line' })).ok, true)
  assert.equal((await f.call(agent)).ok, false)
  const more = adjustment()
  enqueue(f, agent, more)
  claim(f, agent)
  assert.equal(await f.step(agent, [more], 4), 'enter')
  f.emit(agent, 'user/message', more)
  header(f, agent)
  assert.equal((await f.call(agent, focus)).ok, true)
  assert.equal((await f.call(agent)).ok, false)
  assert.equal(f.actions.length, 0)
  version = 2
  assert.equal((await f.call(agent, { op: 'deliver', version })).ok, true)
})

test('wrong queue, replay, unclaimed or changed adjustments cannot authorize any work', async t => {
  for (const mode of ['queue', 'principal', 'id', 'rpc', 'cancel', 'reorder', 'claim', 'append', 'duplicate']) {
    const f = fixture(t)
    const agent = await f.bind()
    await f.start(agent)
    const msg = adjustment()
    if (mode === 'principal') msg.source.principal = { kind: 'guest' }
    if (mode === 'id') msg.id = input.id
    if (mode === 'rpc') msg.source.rpcId = input.source.rpcId
    enqueue(f, agent, msg, mode === 'queue' ? { target: 'next-turn' } : {})
    if (mode === 'duplicate') enqueue(f, agent, msg, { start: 1 })
    if (mode === 'cancel') enqueue(f, agent, msg, { outcome: 'canceled', removedCount: 1, inserted: [] })
    if (mode === 'claim') assert.equal(await f.step(agent, [msg], 2), 'reject')
    if (mode === 'reorder' || mode === 'append') {
      claim(f, agent)
      if (mode === 'reorder') assert.equal(await f.step(agent, [adjustment()], 2), 'reject')
      else {
        assert.equal(await f.step(agent, [msg], 2), 'enter')
        f.emit(agent, 'user/message', { ...msg, content: input.content })
      }
    }
    assert.equal(f.has('terminal/cancelled'), true, mode)
    await assert.rejects(f.call(agent))
    assert.equal(f.actions.length, 0)
  }
})

test('the seventeenth tool call and a launcher stop both discard any late success', async t => {
  for (const mode of ['limit', 'launcher', 'expired']) {
    const f = fixture(t)
    const agent = await f.bind()
    await f.start(agent)
    const late = Promise.withResolvers()
    f.work.act = (_, signal) => {
      assert.equal(signal.aborted, false)
      return late.promise
    }
    const pending = f.call(agent)
    if (mode === 'limit') {
      for (let i = 0; i < 16; i++) f.emit(agent, 'tool/call', { name: 'bridge_team' })
      assert.equal(f.has('terminal/cancelled'), false)
      f.emit(agent, 'tool/call', { name: 'bridge_team' })
    } else {
      if (mode === 'launcher') settle(f.config.root, { message: reasons.stopped })
      else f.config.expires = 0
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    assert.equal(f.work.status().stopped, true)
    late.resolve({ delivered: true, version: 1, ok: true, stopped: false })
    await assert.rejects(pending)
    assert.doesNotMatch(readFileSync(f.path('events.jsonl'), 'utf8'), /"delivered":true/)
    const view = await f.view(agent)
    assert.equal(view.state, 'failed')
    if (mode === 'expired') assert.equal(view.message, reasons.expired)
  }
})

test('before the explicit bind a candidate cannot start a turn or use other tools',async t=>{
  const f=fixture(t)
  const agent=f.create()
  assert.deepEqual(agent.ctx.tools.filter,{allow:[]})
  assert.equal(await f.step(agent,[input]),'reject')
  assert.equal(f.has('terminal/cancelled'),true)
  assert.equal(f.starts.length,0)
  assert.equal((await f.rpc(agent)).value,null)
})

test('hide update prompts when delivery is pending or the update or tool limit is reached', async t => {
  for (const boundary of ['deliver', 'messages', 'calls']) {
    const f = fixture(t)
    const agent = await f.bind()
    await f.start(agent)
    assert.equal((await f.view(agent)).board.canSteer, true)
    if (boundary === 'deliver') await f.call(agent)
    if (boundary === 'messages') {
      for (let start = 0; start < 8; start++) enqueue(f, agent, adjustment(), {start})
    }
    if (boundary === 'calls') {
      for (let i = 0; i < 15; i++) f.emit(agent, 'tool/call', {name:'bridge_team'})
    }
    const pending = await f.view(agent)
    assert.equal(pending.state, 'running')
    assert.equal(pending.board.canSteer, false)
    if (boundary === 'deliver') {
      assert.match(pending.message, /Verifying delivery/)
      enqueue(f, agent, adjustment())
      assert.equal((await f.view(agent)).state, 'failed')
      assert.equal(f.has('terminal/cancelled'), true)
    }
  }
})

test('another input after turn end invalidates a still pending delivery',async t=>{
  const f=fixture(t)
  const agent=await f.bind()
  await f.start(agent)
  await f.call(agent)
  f.emit(agent,'turn/end',{turn:1, reason:{kind:'completed'}})
  f.emit(agent,'agent/inbox/spliced',{inserted:[input]})
  assert.equal(f.has('terminal/cancelled'),true)
  assert.equal((await f.view(agent)).state,'failed')
})

async function reviewedDraft(t) {
  const f = fixture(t)
  const agent = await f.bind()
  const sessions = { codex: randomUUID(), agy: randomUUID() }
  const prompts = []
  let draft = 0
  Object.assign(f.work, createWork({
    ...f.config, goal,
    dispatch: async job => {
      prompts.push(job)
      const body = job.op === 'author'
        ? { kind: 'proposal', text: ++draft === 3 ? '-- Keep all data\nSELECT 1;' : 'SELECT 1;' }
        : { kind: 'pass', text: 'Recalculated' }
      return { session: sessions[job.member], text: JSON.stringify(body) }
    },
    check: async () => ({ ok: true, output: 'Checked' }),
  }))
  await f.start(agent)
  const call = (action, id) => f.call(agent, action, id)
  const author = version => call({ op: 'author', member: 'codex', task: 'Submit draft', version })
  const review = version => call({ op: 'review', member: 'agy', task: 'Recalculate', version })
  const deliver = version => call({ op: 'deliver', version })
  const rows = name => readFileSync(f.path(name + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal((await author(0)).version, 1)
  assert.equal((await author(1)).version, 2)
  assert.equal((await review(2)).reviewPassed, true)
  return { f, agent, call, author, review, deliver, prompts, rows }
}

const look = { ...focus, version: 2 }
const revise = { ...look, revise: true, requirement: 'Add "Keep all data" as the first line comment' }
for (const mode of ['later-view', 'combine', 'missing-view', 'missing-requirement', 'same-batch', 'correct-view', 'in-flight-missing']) {
  test('pending changes survive guide correction, replays and a newer view — ' + mode, async t => {
    const { f, agent, call, author, review, deliver, prompts, rows } = await reviewedDraft(t)
    const first = adjustment('Add "Keep all data" as the first line comment'), second = adjustment()
    const correction = mode === 'correct-view'
    const inFlight = ['later-view', 'combine', 'in-flight-missing'].includes(mode)
    enqueue(f, agent, first)
    if (mode === 'same-batch') {
      enqueue(f, agent, second, { start: 1 })
      await admit(f, agent, first, second)
    } else await admit(f, agent, first)
    if (correction) assert.equal((await call(look)).ok, true)
    if (inFlight) enqueue(f, agent, second)
    const g1 = mode === 'missing-view' ? { ...revise, view: undefined } :
      ['later-view', 'combine'].includes(mode) ? revise : { ...revise, requirement: undefined }
    assert.equal((await call(g1, 'g1')).ok, false)
    if (!correction && mode !== 'same-batch') {
      if (!inFlight) enqueue(f, agent, second)
      await admit(f, agent, second)
    }
    if (mode !== 'combine') {
      assert.equal((await call(look, 'g2')).ok, false)
      assert.equal((await call(g1, 'g1')).ok, false)
      assert.equal((await call(look, 'g2')).ok, false)
      assert.equal((await call(revise, 'g2')).ok, false)
      assert.equal((await author(2)).ok, false)
    }
    assert.deepEqual(f.work.status().requirements, [])
    assert.equal((await deliver(2)).ok, false)
    assert.equal(f.has('delivery.txt'), false)
    assert.throws(() => verifySteering(rows('events'), rows('work')), /update/)
    assert.equal((await call(revise, 'complete')).ok, true)
    assert.equal((await call(revise, 'complete')).ok, true)
    const seq = correction ? 1 : 2
    assert.deepEqual(f.work.status().requirements, [{ seq, requirement: revise.requirement }])
    assert.equal((await review(2)).ok, false)
    assert.equal((await deliver(2)).ok, false)
    assert.equal((await author(2)).version, 3)
    assert.equal((await review(3)).reviewPassed, true)
    assert.equal((await deliver(3)).ok, true)
    assert.equal(prompts.length, 5)
    assert.deepEqual(prompts.slice(-2).map(item => item.member), ['codex', 'agy'])
    for (const job of prompts.slice(-2)) assert.ok(job.prompt.includes('Active update #' + seq + '\n' + revise.requirement))
    const events = rows('events'), work = rows('work')
    assert.doesNotThrow(() => verifySteering(events, work))
    for (const type of ['steer-intent', 'steer-bound']) {
      assert.throws(() => verifySteering(events.filter(e => e.id !== 'g1' || e.type !== type), work), /update/)
    }
    for (const patch of [{ revise: false }, { from: 2 }, { seq: 0 }]) {
      assert.throws(() => verifySteering(events.map(e => e.id === 'complete' && e.type === 'guide' ? { ...e, ...patch } : e), work), /update/)
    }
    assert.throws(() => verifySteering(events, work.filter(e => e.type !== 'requirements')), /update/)
    assert.throws(() => verifySteering(events, work.map(e => e.op === 'review' && e.version === 3 ?
      { ...e, requirements: [] } : e)), /update/)
  })
}

test('a genuine view can be corrected without manufacturing a new requirement', async t => {
  const { f, agent, call, deliver, prompts, rows } = await reviewedDraft(t)
  const first = adjustment(), second = adjustment()
  enqueue(f, agent, first)
  await admit(f, agent, first)
  enqueue(f, agent, second)
  assert.equal((await call(look, 'early')).ok, false)
  await admit(f, agent, second)
  assert.equal((await call({ ...look, view: undefined })).ok, false)
  assert.equal((await call({ ...revise, version: 1 })).ok, false)
  assert.equal((await call(revise, 'early')).ok, false)
  assert.equal((await call(look)).ok, true)
  assert.equal((await deliver(2)).ok, true)
  assert.equal(prompts.length, 3)
  assert.doesNotThrow(() => verifySteering(rows('events'), rows('work')))
})

test('the selected DSH preferences stay bound to every request, including a follow-up', async t => {
  for (const change of [null, { model: 'deepseek-flash' }, { reasoningEffort: 'low' }, { provider: 'other' }]) {
    const f = fixture(t)
    const desired = { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'high' }
    f.config.models = { dsh: { model: desired.model, effort: desired.reasoningEffort } }
    const agent = await f.bind()
    await f.start(agent, input, desired)
    assert.equal(f.has('terminal/cancelled'), false)
    f.emit(agent, 'request/header', { header: { config: { ...desired, ...change }, tools: [{ name: 'bridge_team' }] } })
    const events = readFileSync(f.path('events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    const requests = events.filter(e => e.type === 'model-request')
    assert.equal(requests.length, change ? 1 : 2)
    assert.deepEqual([requests[0].model, requests[0].effort], [desired.model, desired.reasoningEffort])
    assert.equal(f.has('terminal/cancelled'), !!change)
    if (change) await assert.rejects(f.call(agent))
  }
})

test('valid pending changes are retained while an invalid body must be supplied anew', async t => {
  const { f, agent, call, author, review, deliver, prompts, rows } = await reviewedDraft(t)
  const first = adjustment('Keep the comment'), second = adjustment('Leave the original parameters unchanged')
  enqueue(f, agent, first)
  await admit(f, agent, first)
  assert.equal((await call({ ...revise, view: undefined })).ok, false)
  enqueue(f, agent, second)
  await admit(f, agent, second)
  for (const requirement of ['€'.repeat(1366), '\0', '\ud800', '']) {
    assert.equal((await call({ ...revise, requirement })).ok, false)
  }
  assert.equal((await call({ ...revise, requirement: 'Leave the original parameters unchanged' })).ok, true)
  const expected = revise.requirement + '\nLeave the original parameters unchanged'
  assert.deepEqual(f.work.status().requirements, [{ seq: 2, requirement: expected }])
  assert.equal((await author(2)).version, 3)
  assert.equal((await review(3)).reviewPassed, true)
  assert.equal((await deliver(3)).ok, true)
  for (const job of prompts.slice(-2)) assert.ok(job.prompt.includes(expected))
  assert.doesNotThrow(() => verifySteering(rows('events'), rows('work')))
  assert.doesNotMatch(JSON.stringify(rows('events')), /€{10}/)
})

test('a superseded answer or a late correction cannot rescue an unapproved delivery', async t => {
  const { f, agent, call, author, review, deliver, rows } = await reviewedDraft(t)
  const first = adjustment(), second = adjustment()
  enqueue(f, agent, first)
  await admit(f, agent, first)
  assert.equal((await call(revise)).ok, true)
  enqueue(f, agent, second)
  await admit(f, agent, second)
  assert.equal((await call(look)).ok, true)
  assert.equal((await deliver(2)).ok, false)
  assert.equal((await author(2)).version, 3)
  assert.equal((await review(3)).reviewPassed, true)
  assert.equal((await deliver(3)).ok, true)
  const events = rows('events'), work = rows('work')
  assert.doesNotThrow(() => verifySteering(events, work))
  const response = events.find(e => e.type === 'result' && e.delivered)
  const at = events.findIndex(e => e.type === 'steer' && e.seq === 2)
  const delivery = events.filter(e => e.id === response.id)
  const early = events.filter(e => e.id !== response.id)
  early.splice(at, 0, ...delivery)
  assert.throws(() => verifySteering(early, work), /update/)
  assert.throws(() => verifySteering(events.map(e => e.type === 'steer-bound' && e.seen === 2 ?
    { ...e, seen: 1 } : e), work), /update/)
  assert.throws(() => verifySteering(events.map(e => e.type === 'call' && e.revise ?
    { ...e, revise: false } : e), work), /update/)
})

test('the first model request and root binding are required even without a supplement', async t => {
  const { deliver, rows } = await reviewedDraft(t)
  assert.equal((await deliver(2)).ok, true)
  const events = rows('events'), work = rows('work')
  assert.doesNotThrow(() => verifySteering(events, work))
  assert.throws(() => verifySteering(events.filter(e => e.type !== 'model-request'), work))
  assert.throws(() => verifySteering(events.map(e => e.type === 'call' ? { ...e, session: '' } : e), work))
})

test('a failed requirement write stops the session before a later action can be accepted', async t => {
  const { f, agent, call, deliver } = await reviewedDraft(t)
  const message = adjustment('Comment on the first line')
  enqueue(f, agent, message)
  await admit(f, agent, message)
  f.work.revise = () => { throw Error('write failed') }
  await assert.rejects(call(revise), /write failed/)
  await assert.rejects(deliver(2))
  assert.equal(f.has('terminal/cancelled'), true)
  assert.equal(f.has('delivery.txt'), false)
})

test('ledger steering changes the effective policy on both work orders and the checked delivery', async t => {
  const example = name => join(import.meta.dirname, 'examples', name)
  const source = readFileSync(example('ledger.json'), 'utf8')
  const checker = pin(example('check-ledger'))
  const draft = 'order,platform,store\nA,1000,800\nB,0,\n'
  const corrected = 'order,platform,store\nB,0,\n'
  for (const native of [false, true]) {
    const f = fixture(t, adjustment(ledgerGoal), source)
    const agent = await f.bind()
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const config = { ...f.config, goal: ledgerGoal, native, compact: native }
    const sessions = { codex: randomUUID(), agy: randomUUID() }
    const prompts = []
    Object.assign(f.work, createWork({
      ...config,
      dispatch: async ({ id, member, prompt, op }) => {
        const token = randomUUID(), dir = f.path('jobs/' + token)
        mkdirSync(dir, { recursive: true })
        const inputHash = createHash('sha256').update('Bridge-' + token + ' ' + prompt).digest('hex')
        writeFileSync(join(dir, 'request.json'), JSON.stringify({
          id, token, workId: config.workId, member, ...(native ? { inputHash } : { prompt }),
        }))
        prompts.push(prompt)
        if (prompts.length === 1) {
          entered.resolve()
          await release.promise
        }
        const answer = op === 'review' ? { kind: 'pass', text: 'Only B is missing after deducting pending refunds' } :
          { kind: 'proposal', text: prompts.length === 1 ? draft : corrected }
        return { session: sessions[member], text: JSON.stringify(answer) }
      },
      check: (text,signal) => checkArtifact(checker,text,signal),
    }))
    await f.start(agent)
    const first = { op: 'author', task: 'Return the requested ledger reconciliation', version: 0, member: 'codex' }
    const pending = f.call(agent, first, 'initial')
    await entered.promise
    const message = adjustment(ledgerChange)
    enqueue(f, agent, message)
    release.resolve()
    assert.equal((await pending).selfPassed, true)
    await admit(f, agent, message)
    const change = { ...revise, version: 1, requirement: 'also deduct pending refunds' }
    assert.equal((await f.call(agent, change)).ok, true)
    assert.equal((await f.call(agent, { ...first, version: 1 })).selfPassed, true)
    assert.equal((await f.call(agent, { op: 'review', version: 2, member: 'agy', task: 'Recalculate independently' })).reviewPassed, true)
    assert.equal((await f.call(agent, { op: 'deliver', version: 2 })).ok, true)
    f.emit(agent, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    const rows = name => readFileSync(f.path(name + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    const events = rows('events'), work = rows('work')
    assert.equal(events.filter(e => e.type === 'model-request').length, 1)
    assert.equal(events.find(e => e.type === 'steer-bound').seen, 1)
    assert.doesNotThrow(() => verifyFinish(events, f.read('turn.json')))
    assert.doesNotThrow(() => verifySteering(events, work))
    assert.equal(verifyDelivery(config, events).version, 2)
    const options = { ledger: true, steerRequestId: 'initial' }
    assert.deepEqual(verifyAdjustment(config, ledgerGoal, work, options), {
      before: [['A',1000,800],['B',0,null]], after: [['B',0,null]],
    })
    assert.ok(!prompts[0].includes(change.requirement) && prompts.slice(1).every(text => text.includes(change.requirement)))
    writeFileSync(f.path('delivery.txt'), draft)
    assert.throws(() => verifyAdjustment(config, ledgerGoal, work, options), /pending refunds/)
  }
})

test('a complete response to overlapping revisions preserves each original line and its repetitions', async t => {
  const long = '€'.repeat(700)
  for (const [first, next, expected] of [
    [long, long + '\nKeep parameter A', long + '\nKeep parameter A'],
    ['As is\nAs is', 'Note\nAs is\nAs is\nKeep', 'Note\nAs is\nAs is\nKeep'],
    ['Keep\nSort', 'Sort\nSort\nKeep duplicates', 'Keep\nSort\nSort\nKeep duplicates'],
    ['delete the old value', 'Do not delete the old value', 'delete the old value\nDo not delete the old value'],
    ['Revise', 'Revise\nRevise', 'Revise\nRevise'],
  ]) {
    const { f, agent, call, author, review, deliver, prompts, rows } = await reviewedDraft(t)
    const one = adjustment(first), two = adjustment(next)
    enqueue(f, agent, one)
    await admit(f, agent, one)
    enqueue(f, agent, two)
    assert.equal((await call({ ...revise, requirement: first })).ok, false)
    await admit(f, agent, two)
    const reply = await call({ ...revise, requirement: next })
    assert.equal(reply.ok, true, reply.message)
    assert.deepEqual(f.work.status().requirements, [{ seq: 2, requirement: expected }])
    assert.equal((await author(2)).version, 3)
    assert.equal((await review(3)).reviewPassed, true)
    assert.equal((await deliver(3)).ok, true)
    for (const job of prompts.slice(-2)) assert.ok(job.prompt.includes('Active update #2\n' + expected + '\n\n'))
    const work = rows('work'), events = rows('events')
    assert.doesNotThrow(() => verifySteering(events, work))
    const duplicate = [{ seq: 2, requirement: first + '\n' + expected }]
    const digest = createHash('sha256').update(JSON.stringify(duplicate)).digest('hex')
    assert.throws(() => verifySteering(
      events.map(e => e.type === 'guide' ? { ...e, digest } : e),
      work.map(e => e.requirements?.length ? { ...e, requirements: duplicate } : e)), /update/)
  }
})

test('separate user batches may request the same change twice', async t => {
  const { f, agent, call, author, review, deliver, rows } = await reviewedDraft(t)
  for (let seq = 1; seq <= 2; seq++) {
    const message = adjustment(revise.requirement)
    enqueue(f, agent, message)
    await admit(f, agent, message)
    assert.equal((await call({ ...revise, version: seq + 1 })).ok, true)
    assert.equal((await author(seq + 1)).version, seq + 2)
  }
  assert.deepEqual(f.work.status().requirements, [1,2].map(seq => ({ seq, requirement: revise.requirement })))
  assert.equal((await review(4)).reviewPassed, true)
  assert.equal((await deliver(4)).ok, true)
  assert.doesNotThrow(() => verifySteering(rows('events'), rows('work')))
})
