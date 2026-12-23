import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pin } from './host.mjs'
import { codexThread, prepareCodex } from './native/codex.mjs'
import { codexUsage } from './native/codex-usage.mjs'

function reply(text, answer = 'Total €5') {
  return {
    id: randomUUID(), status: 'completed', error: null, itemsView: 'full',
    items: [
      { type: 'userMessage', content: [{ type: 'text', text }] },
      { type: 'agentMessage', phase: 'commentary', text: 'Working…' },
      { type: 'agentMessage', phase: 'final_answer', text: answer },
    ],
  }
}

function fixture(home = '/test/config', choice) {
  const id = randomUUID(), cwd = '/test/empty'
  const thread = { id, cwd, path: home + '/sessions/' + id + '.jsonl', status: { type: 'idle' }, turns: [] }
  const loaded = [id], interruptions = [], lifetime = new AbortController()
  const call = async (method, params) => {
    if (method === 'thread/loaded/list') return { data: loaded }
    if (method === 'turn/interrupt') return interruptions.push(params)
    assert.equal(method, 'thread/read')
    assert.deepEqual(params, { threadId: id, includeTurns: true })
    return { thread }
  }
  const client = codexThread({ call, cwd, home, choice, guard() {}, lifetime: lifetime.signal })
  function turn(send, text = 'Check €5', session = null, signal = AbortSignal.timeout(2500)) {
    return client.turn({ send, text, session, signal })
  }
  return { client, turn, thread, id, loaded, interruptions, lifetime }
}

test('Codex native verifies the configured model independently of per-turn execution', async () => {
  const {client, thread, turn} = fixture(undefined, {model:'demo',effort:'ultra'})
  Object.assign(thread,{model:'demo', reasoningEffort:'ultra'})
  await client.bind()
  const result = await turn(() => thread.turns.push(reply('Check €5')))
  assert.deepEqual(result.modelReport,{source:'thread/read',model:'demo',effort:'ultra'})
  thread.reasoningEffort = 'low'
  await assert.rejects(client.verify(new AbortController().signal), /model/)
})

function metered(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'bridge-codex-usage-'))
  t.after(() => rmSync(home, { recursive:true, force:true }))
  const dir = join(home, 'sessions/2026/01/10')
  mkdirSync(dir, { recursive:true })
  const f = fixture(home)
  f.thread.path = join(dir, 'rollout-2026-01-10T10-00-00-' + f.id + '.jsonl')
  const { path, cwd } = f.thread
  const first = reply('First turn'), next = reply('Revise')
  const tokens = (input, cached, output) => ({ input_tokens:input, cached_input_tokens:cached,
    output_tokens:output, total_tokens:input+output })
  const event = (type, attrs) => ({ type:'event_msg', payload:{ type,...attrs } })
  const sample = (total,last = total) => event('token_count', {
    info:{ total_token_usage:total, last_token_usage:last },
  })
  const rows = [
    {type:'session_meta',payload:{id:f.id,cwd}},
    event('task_started',{turn_id:first.id}),
    event('token_count',{info:null}),
    sample(tokens(100,60,15)),
    event('task_complete',{turn_id:first.id}),
    event('task_started',{turn_id:next.id}),
    {type:'turn_context',payload:{turn_id:next.id}},
    sample(tokens(100,60,15)),
    sample(tokens(154,83,30),tokens(54,23,15)),
    sample(tokens(176,84,33),tokens(22,1,3)),
    event('task_complete',{turn_id:next.id}),
  ]
  const save = data => writeFileSync(path, data.map(row => JSON.stringify(row)).join('\n')+'\n')
  return {...f, first,next,rows,save, scope:{home,path,cwd,threadId:f.id,history:[first,next]}}
}

test('Native Codex counts the cumulative delta once per turn on the same work thread', async t => {
  const {client,turn,thread,id,first,next,rows,save} = metered(t)
  await client.bind()
  const one = await turn(() => { thread.turns.push(first); save(rows.slice(0,5)) }, 'First turn')
  assert.deepEqual(one.usage, {input:100,cached:60,uncached:40,output:15,total:115})
  const two = await turn(() => { thread.turns.push(next); save(rows) }, 'Revise',id)
  assert.deepEqual(two.usage, {input:76,cached:24,uncached:52,output:18,total:94})
})

test('Codex ignores missing final states, wrong threads or turns, rollbacks, late samples and invalid deltas', t => {
  const {scope,rows,save} = metered(t)
  save(rows)
  assert.equal(codexUsage(scope),undefined,'The first turn lacks a verified baseline')
  scope.history[0].usage = {input:100,cached:60,uncached:40,output:15,total:115}
  assert.deepEqual(codexUsage(scope),{input:76,cached:24,uncached:52,output:18,total:94})
  for (const mutate of [
    a => { a[0].payload.id = randomUUID() },
    a => { a[0].payload.session_id = randomUUID() },
    a => { a[0].payload.forked_from_id = randomUUID() },
    a => { a[0].payload.cwd += '/other' },
    a => { a[1].payload.turn_id = randomUUID() },
    a => { a[6].payload.turn_id = randomUUID() },
    a => { a[8].payload.turn_id = randomUUID() },
    a => { a[9].payload.info.last_token_usage.cached_input_tokens = -1 },
    a => { a[9].payload.info.total_token_usage.input_tokens = Number.MAX_SAFE_INTEGER+1 },
    a => { a[9].payload.info.total_token_usage.total_tokens++ },
    a => { a[9] = a[7] },
    a => { a.splice(3,1) },
    a => { a.splice(8,1) },
    a => { a.push(a[8]) },
    a => { a.pop() },
  ]) {
    const changed = structuredClone(rows)
    mutate(changed)
    save(changed)
    assert.equal(codexUsage(scope),undefined)
  }
  save(rows)
  scope.history[0].usage = {input:102,cached:60,uncached:42,output:15,total:117}
  assert.equal(codexUsage(scope),undefined)
})

test('Missing, linked or damaged Codex usage data leaves the final answer unchanged', async t => {
  const {client,turn,thread,first,next,id,scope,rows,save} = metered(t)
  await client.bind()
  const one = await turn(() => thread.turns.push(first), 'First turn')
  assert.deepEqual(one, {session:id,turnId:first.id,text:'Total €5'})
  const two = await turn(() => {
    thread.turns.push(next)
    writeFileSync(scope.path,'{')
  }, 'Revise',id)
  assert.deepEqual(two,{session:id,turnId:next.id,text:'Total €5'})
  save(rows)
  scope.history[0].usage = {input:100,cached:60,uncached:40,output:15,total:115}
  const link = scope.path.replace('10-00-00','10-00-01')
  symlinkSync(scope.path,link)
  assert.equal(codexUsage({...scope,path:link}),undefined)
})

test('Codex binds the only empty thread, ignores new background threads and returns only the final message for the revision turn', async () => {
  const { client, turn, thread, loaded, id } = fixture()
  await client.bind()
  const first = reply('Check €5'), next = reply('Revise', 'Revised draft')
  const one = await turn(() => {
    loaded.unshift(randomUUID())
    thread.turns.push(first)
  })
  assert.deepEqual(one, { session: id, text: 'Total €5', turnId: first.id })
  const two = await turn(() => thread.turns.push(next), 'Revise', one.session)
  assert.deepEqual(two, { session: id, text: 'Revised draft', turnId: next.id })
  await client.verify(AbortSignal.timeout(1000))
  thread.turns.push(reply('Unassigned'))
  await assert.rejects(client.verify(AbortSignal.timeout(1000)), /unregistered/)
  thread.turns.pop()
  let sent = false
  thread.turns[0].items.at(-1).text = 'Replaced'
  await assert.rejects(turn(() => { sent = true }, 'Third turn', id), /earlier Codex turn/)
  assert.equal(sent, false)
})

test('Codex refuses to send on ambiguous new sessions, changed directories, extra turns, missing targets or wrong sessions', async () => {
  const initial = fixture()
  initial.loaded.push(randomUUID())
  await assert.rejects(initial.client.bind(), /Could not identify/)
  const stale = fixture()
  stale.thread.turns.push(reply('History'))
  await assert.rejects(stale.client.bind(), /unregistered/)
  let calls = 0
  for (const mutate of [
    ({ thread }) => { thread.cwd += '-other' },
    ({ thread }) => { thread.id = randomUUID() },
    ({ thread }) => { thread.path += '-other' },
    ({ thread }) => { thread.status = { type: 'active', activeFlags: ['waitingOnApproval'] } },
    ({ thread }) => { thread.turns.push(reply('Another turn')) },
    ({ loaded }) => { loaded.length = 0 },
    ({ lifetime }) => lifetime.abort(),
  ]) {
    const f = fixture()
    await f.client.bind()
    mutate(f)
    await assert.rejects(f.turn(() => calls++))
  }
  const own = fixture()
  await own.client.bind()
  await assert.rejects(own.turn(() => calls++, 'Check €5', randomUUID()))
  assert.equal(calls, 0)
})

test('Codex rejects wrong input, abnormal final states, tool calls and incomplete or duplicate answers without retrying', async () => {
  await Promise.all([
    t => { t.items[0].content[0].text = 'Someone else’s assignment' },
    t => { t.items[0].content.push({ type: 'image' }) },
    t => { t.items.splice(1, 0, { type: 'commandExecution' }) },
    t => { t.status = 'interrupted' },
    t => { t.status = 'failed' },
    t => { t.error = { code: 'bad' } },
    t => { t.itemsView = 'summary' },
    t => t.items.push(t.items.at(-1)),
    t => t.items.pop(),
    t => { t.items.at(-1).phase = null },
    (t, thread) => thread.turns.push(reply('Check €5')),
  ].map(async mutate => {
    const { client, turn, thread } = fixture()
    await client.bind()
    let sent = 0
    await assert.rejects(turn(() => {
      sent++
      const receipt = reply('Check €5')
      thread.turns.push(receipt)
      mutate(receipt, thread)
    }), /mismatch/)
    await assert.rejects(turn(() => sent++), /stopped/)
    assert.equal(sent, 1)
  }))
})

test('Cancelling a verified active turn interrupts its original thread once and a late reply cannot restart assignments', async () => {
  const { client, turn, id, thread, interruptions } = fixture()
  await client.bind()
  const active = reply('Check €5')
  active.status = 'inProgress'
  active.items.pop()
  const controller = new AbortController()
  const task = turn(() => {
    thread.turns.push(active)
    thread.status.type = 'active'
    setTimeout(() => controller.abort(), 300)
  }, 'Check €5', null, controller.signal)
  await assert.rejects(task, { name: 'AbortError' })
  assert.deepEqual(interruptions, [{ threadId: id, turnId: active.id }])
  active.status = 'completed'
  active.items.push(reply('Check €5').items.at(-1))
  await assert.rejects(turn(() => assert.fail()), /stopped/)
})

test('The trusted directory must be new, private and empty for this run', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'bridge-codex-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'native'), cwd = join(root, 'members/codex'), HOME = join(dir, 'client')
  for (const path of [HOME, cwd]) mkdirSync(path, { recursive: true, mode: 0o700 })
  writeFileSync(join(cwd, 'existing'), 'Preserve')
  const config = { root, home: root, bins: { codex: pin(process.execPath) } }
  await assert.rejects(prepareCodex({ config, dir, cwd, env: { HOME }, signal: new AbortController().signal }),
    /Empty Codex temporary directory changed/)
})
