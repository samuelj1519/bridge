import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test as nodeTest } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mount, apply as applyTeam } from './plugin.mjs'

const test = process.versions.electron ? () => {} : nodeTest
const members = { codex: 'codex', agy: 'agy' }
const request = { op: 'author', version: 0, member: 'agy', task: 'private task' }
const reply = { ok: false, version: 1, message: 'private result', delivered: false,
  stopped: false, check: { ok: false, output: 'private evidence' } }

function fixture() {
  const ctx = new EventEmitter()
  const events = [], actions = [], agents = new Map()
  const run = new AbortController(), call = new AbortController()
  let initiator, stops = 0
  ctx.agents = { get: id => agents.get(id), currentInitiator: () => initiator }
  ctx.sessions = { get: id => agents.get(id)?.session }
  ctx.effect = fn => { ctx.dispose = fn() }
  const work = {
    async act(action) { actions.push(action); return reply },
    stop() { stops++ },
  }
  mount(ctx, { members, work, signal: run.signal, record: event => events.push(event) })
  function create(header = {}, id = randomUUID()) {
    const tools = {
      include(registry) { this.registry = registry },
      restrict(filter) { this.filter = filter },
    }
    const agent = { id, session: { id, header }, ctx: { tools } }
    agents.set(id, agent)
    ctx.emit('agent/created', { agent })
    return agent
  }
  const child = create({ parentSession: 'parent' })
  const derived = create({ origin: 'subagent' })
  const owner = initiator = create()
  const neighbor = create()
  const tool = owner.ctx.tools.registry?.get('bridge_team', owner)
  assert.ok(tool)
  const exec = { callId: 'call_1', rootCallId: 'call_1', signal: call.signal,
    name: tool.name, definition: tool, agent: owner, toolStep: { agent: owner, declares: t => t === tool } }
  return { ctx, work, owner, child, derived, neighbor, tool, exec, call, run, actions, events,
    stops: () => stops, changeInitiator: agent => { initiator = agent }, create }
}

test('only the original root can see and invoke the declared tool', async () => {
  const f = fixture()
  const { owner, neighbor, tool, exec, ctx } = f
  const tools = owner.ctx.tools
  assert.deepEqual(tools.filter, { allow: [] })
  assert.deepEqual(tools.registry.getAll(owner), [tool])
  for (const other of [f.child, f.derived, neighbor]) {
    assert.deepEqual(tools.registry.getAll(other), [])
    assert.equal(tools.registry.get('bridge_team', other), undefined)
    assert.equal(other.ctx.tools.registry, undefined)
    assert.equal(other.ctx.tools.filter, undefined)
  }
  const rejected = patch => assert.rejects(tool.execute(request, { ...exec, ...patch }))
  for (const patch of [{ agent: neighbor }, { parent: {} }, { host: {} }, { rootCallId: 'other' },
    { definition: { ...tool } }, { toolStep: undefined }, { toolStep: { ...exec.toolStep, agent: neighbor } },
    { toolStep: { agent: owner, declares: () => false } }]) await rejected(patch)
  f.changeInitiator(neighbor)
  await rejected({})
  f.changeInitiator(owner)
  assert.deepEqual(f.actions, [])
  ctx.emit('agent/disposed', { agent: neighbor })
  assert.deepEqual(await tool.execute(request, exec), reply)
  assert.deepEqual(f.actions, [{ id: exec.callId, ...request }])
  f.create({}, owner.id)
  await rejected({})
  assert.equal(f.actions.length, 1)
})

test('events stay with the exact session and exclude private content', async () => {
  const { ctx, owner, events, tool, exec, actions } = fixture()
  const emit = (session, type, data) => ctx.emit('session/event', session, { type, data })
  for (const source of ['runtime-context', 'user']) {
    const message = { source: { kind: source }, content: 'private' }
    emit({ ...owner.session }, 'user/message', message)
    emit(owner.session, 'user/message', message)
  }
  await tool.execute({ op: 'deliver', version: 1 }, exec)
  assert.deepEqual(actions, [{ id: exec.callId, op: 'deliver', version: 1 }])
  emit(owner.session, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  ctx.dispose()
  assert.deepEqual(events.map(e => e.type), ['mounted', 'input', 'input', 'call', 'result', 'turn'])
  assert.deepEqual(events.filter(e => e.type === 'input').map(e => e.source), ['runtime-context', 'user'])
  assert.equal(events.at(-1).reason, 'completed')
  assert.ok(events.every(e => e.session === owner.id))
  assert.doesNotMatch(JSON.stringify(events), /private/)
})

function measuredTurn(change = () => {}) {
  const {ctx,owner,neighbor,events} = fixture()
  const usage = {inputTokens:7, cacheReadTokens:13, cacheWriteTokens:2, outputTokens:5, reasoningTokens:4}
  const chunk = {type:'chunk',chunk:{type:'usage',usage}}
  const rows = [
    ['turn/start'], ['step/start',1], ['assistant/message',1,{usage,stream:[chunk]}], ['step/end',1],
    ['step/start',2], ['assistant/message',2,{stream:[chunk, {type:'chunk',chunk:{type:'usage',
      usage:{inputTokens:1,outputTokens:2,totalTokens:6}}}]}], ['step/end',2],
    ['turn/end',undefined,{reason:{kind:'completed'}}],
  ]
  change(rows)
  for (const [seq,[type,step,fields]] of rows.entries()) {
    const data = {turn:1,step,private:'private',...fields}
    ctx.emit('session/event',neighbor.session,{type,seq,data})
    ctx.emit('session/event',owner.session,{type,seq,data})
  }
  assert.deepEqual(events.map(e=>e.type),['mounted','turn'])
  assert.doesNotMatch(JSON.stringify(events),/private|stream/)
  return events.at(-1)
}

test('DSH counts only final usage for each step in this turn without counting cached or reasoning tokens twice', () => {
  assert.deepEqual(measuredTurn().usage,{input:26,output:7,total:33,uncached:8})
})

test('Missing, out-of-order, conflicting or retried DSH usage leaves the outcome unchanged', () => {
  for (const change of [
    rows => rows.splice(2,1),
    rows => rows.splice(3,0,rows[2]),
    rows => rows.splice(4,0,['llm/retry',1]),
    rows => rows.splice(2,0,['assistant/attempt',1]),
    rows => { rows[5][1] = 3 },
    rows => { rows[5][2].interrupted = true },
    rows => { rows[5][2].stream = [] },
    rows => { rows[2][2].usage.totalTokens = 1 },
    rows => { rows[2][2].usage.outputTokens = -1 },
    rows => { rows[2][2].usage.inputTokens = Number.MAX_SAFE_INTEGER - 20 },
    rows => { Object.defineProperty(rows[2][2].usage, 'inputTokens', {get() { throw Error() }}) },
  ]) {
    const turn = measuredTurn(change)
    assert.equal(turn.reason,'completed')
    assert.ok(!Object.hasOwn(turn,'usage'))
  }
})

test('only failed team calls shut down dispatch, even if another call has the same ID', async () => {
  const { ctx, owner, exec, tool, stops, events } = fixture()
  const emit = event => ctx.emit('session/event', owner.session, event)
  const callId = exec.callId
  emit({ type: 'tool/call', seq: 2, data: { name: 'bridge_team', callId } })
  emit({ type: 'tool/call', seq: 3, data: { name: 'bash', callId } })
  const fail = seq => emit({ type: 'tool/result', sourceEventSeqs: [seq], data: {
    message: { toolCallId: callId, isError: true },
  } })
  fail(3)
  assert.equal(stops(), 0)
  assert.equal(events.at(-1).type, 'unavailable')
  fail(2)
  assert.equal(stops(), 1)
  assert.equal(events.at(-1).type, 'tool-error')
  await assert.rejects(tool.execute(request, exec))
})

test('refuses an existing headless session before opening a run', async () => {
  await assert.rejects(applyTeam({ headlessStartup: { sessionId: 'old' } }), /fresh/)
})

for (const mode of ['before', 'caller', 'run', 'dispose', 'unload']) {
  test('stop blocks new calls and late delivery on ' + mode, async () => {
    const f = fixture()
    const started = Promise.withResolvers(), finish = Promise.withResolvers()
    f.work.act = (action, signal) => {
      f.actions.push(action)
      started.resolve(signal)
      return finish.promise
    }
    if (mode === 'before') f.call.abort()
    const pending = f.tool.execute(request, f.exec)
    if (mode !== 'before') {
      const signal = await started.promise
      if (mode === 'caller') f.call.abort()
      if (mode === 'run') f.run.abort()
      if (mode === 'dispose') f.ctx.emit('agent/disposed', { agent: f.owner })
      if (mode === 'unload') f.ctx.dispose()
      assert.ok(signal.aborted)
    }
    finish.resolve({ ...reply, ok: true, delivered: true })
    await assert.rejects(pending)
    await assert.rejects(f.tool.execute(request, { ...f.exec, signal: new AbortController().signal }))
    f.ctx.dispose()
    assert.equal(f.stops(), 1)
    assert.equal(f.actions.length, mode === 'before' ? 0 : 1)
    assert.ok(f.events.every(e => !e.delivered))
  })
}

const app = '/Applications/DeepSeek Harness.app/Contents/Resources'
const dsh = join(app, 'runtime/cli/bin/dsh')

// The DSH child uses only the scripted adapter. In one turn it calls a disabled tool and then tries to deliver unchecked work.
export const name = 'bridge-scripted'
export const inject = ['agents', 'tools', 'llm']
export async function apply(ctx) {
  const load = createRequire(join(app, 'app.asar/dsh/package.json'))
  assert.equal(load('./desktop-runtime.json').release.version, '0.3.0-rc.4')
  const { LlmAdapter } = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-llm')))
  const id = randomUUID(), rejected = randomUUID()
  class Scripted extends LlmAdapter {
    async *stream({ tools, messages, sessionId }) {
      assert.deepEqual(tools.map(tool => tool.name), ['bridge_team'])
      yield { type: 'usage', usage: {inputTokens:3,cacheReadTokens:7,cacheWriteTokens:0,outputTokens:2} }
      const last = messages.at(-1)
      if (last.role !== 'tool') {
        for (const meta of [{}, { parentSession: sessionId, origin: 'subagent' }]) {
          const other = await ctx.agents.create({ sessionId: randomUUID(), meta,
            agentOptions: { provider: 'scripted', model: 'fixed' } })
          try {
            assert.equal(ctx.tools.get('bridge_team', other.agent), undefined)
            assert.ok(!ctx.tools.getAll(other.agent).some(tool => tool.name === 'bridge_team'))
          } finally {
            await other.dispose()
          }
        }
        yield { type: 'tool-call-delta', index: 0, name: 'bash', id: rejected,
          argumentsDelta: JSON.stringify({ command: 'true' }) }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else if (last.toolCallId === id) {
        const result = JSON.parse(last.content[0].text)
        assert.equal(result.ok, false)
        assert.equal(result.selfPassed, false)
        assert.equal(result.reviewPassed, false)
        yield { type: 'text-delta', index: 0, text: 'verified' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else {
        assert.equal(last.toolCallId, rejected)
        assert.ok(last.isError)
        yield { type: 'tool-call-delta', index: 0, name: 'bridge_team', id,
          argumentsDelta: JSON.stringify({ op: 'deliver', version: 0 }) }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      }
    }
  }
  ctx.llm.registerAdapter(['scripted'], new Scripted())
}

test('headless isolates the tool and returns its result to the next inference in the same turn',
  { skip: !existsSync(dsh) && 'requires packaged DSH 0.3.0-rc.4' }, t => {
    const root = mkdtempSync(join(tmpdir(), 'bridge-tool-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const patch = join(root, 'patch.json')
    writeFileSync(join(root, 'run.json'), JSON.stringify({
      workId: randomUUID(), root, goal: 'test', source: '', members, expires: Date.now() + 20000,
    }))
    writeFileSync(patch, JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'scripted', model: 'fixed' } },
      ...['llm-deepseek', 'llm-pi-ai', 'session-title-llm', 'tool-web', 'web-search-deepseek',
        'web-deepseek-api', 'llm-retry'].map(id => ({ id, disabled: true })),
      { insert: [
        { id: 'bridge-scripted', name: import.meta.filename },
        { id: 'bridge-team', name: join(import.meta.dirname, 'plugin.mjs') },
      ] },
    ]))
    const result = spawnSync(dsh, ['--profile', 'headless', '--patch', patch,
      '--permission-mode', 'read-only', '--approval-policy', 'never', '--json', '-'], {
      cwd: root, timeout: 18000, input: 'test', encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: root, TMPDIR: root, DSH_HOME: join(root, 'dsh'),
        DSH_TELEMETRY_MODE: 'DISABLED', BRIDGE_RUN_DIR: root, LANG: 'en_US.UTF-8', SHELL: '/bin/sh' },
    })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.match(result.stdout, /verified/)
    const events = readFileSync(join(root, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.deepEqual(events.filter(e => e.type !== 'input').map(e => e.type), ['mounted', 'unavailable', 'call', 'result', 'turn'])
    assert.equal(events.filter(e => e.type === 'input' && e.source === 'user').length, 1)
    assert.equal(events.at(-1).reason, 'completed')
    assert.deepEqual(events.at(-1).usage, {input:30,output:6,total:36,uncached:9})
    assert.ok(events.every(e => e.session === events[0].session))
  })
