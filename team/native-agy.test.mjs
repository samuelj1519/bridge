import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { pin } from './host.mjs'
import { prepareAgy } from './native/agy.mjs'

async function fixture(t, version = '1.6.2', choice) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'bridge-agy-'))
  const dir = join(home, 'native'), cwd = join(home, 'members/agy')
  mkdirSync(dir)
  mkdirSync(cwd, { recursive: true })
  const bins = { node: pin(process.execPath), agy: { ...pin(process.execPath), version } }
  const life = new AbortController()
  const cli = await prepareAgy({ config: { home, bins, models: { agy: choice } }, dir, cwd, env: { HOME: dir },
    restricted: ['/usr/bin/sandbox-exec', '-f', 'local'], signal: life.signal })
  const hooks = join(cwd, '.agents/hooks.json')
  const { bridge } = JSON.parse(readFileSync(hooks))
  const id = randomUUID()
  const path = join(home, '.gemini/antigravity-cli/brain', id, '.system_generated/logs/transcript_full.jsonl')
  mkdirSync(dirname(path), { recursive: true })
  await cli.bind()
  t.after(async () => {
    try {
      await cli.close()
      assert.equal(existsSync(hooks), false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
  function hook(name, text, fields) {
    const input = JSON.stringify({ hookEventName: name, cwd, workspacePaths: [cwd], lastUserInput: '/plan ' + text,
      conversationId: id, rootConversationId: id, transcriptPath: path, executionNum: 0,
      terminationReason: 'NO_TOOL_CALL', fullyIdle: true, privateNote: 'DO-NOT-LOG', ...fields })
    return JSON.parse(execFileSync(bridge[name][0].command, [], { input, cwd, timeout: 3000 }))
  }
  const receipt = join(dir, 'agy-events.jsonl')
  const samples = join(dir, 'agy-usage.jsonl')
  const settings = JSON.parse(readFileSync(cli.argv[cli.argv.indexOf('--settings') + 1]))
  function status(input, output, fields = {}) {
    assert.equal(settings.statusLine.stack_with_default, true)
    const data = { session_id: id, conversation_id: id, cwd, workspace: {current_dir: cwd},
      agent_state: 'idle', email: 'DO-NOT-LOG', quota: {key: 'DO-NOT-LOG'}, conversation_title: 'DO-NOT-LOG',
      context_window: { total_input_tokens: input, total_output_tokens: output }, ...fields }
    assert.equal(execFileSync(settings.statusLine.command, [], {
      cwd, input: JSON.stringify(data), encoding: 'utf8', timeout: 3000 }).trim(), '')
  }
  function complete(text, index = 0, modify = () => {}) {
    const rows = [
      { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', step_index: index,
        content: '<USER_REQUEST>\n/plan ' + text + '\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nx\n</USER_SETTINGS_CHANGE>' },
      { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', step_index: index + 1, content: 'Answer €' + index }
    ]
    modify(rows)
    appendFileSync(path, rows.map(row => JSON.stringify(row) + '\n').join(''))
    if (!index) hook('SessionStart', text)
    hook('PreInvocation', text)
    hook('PostInvocation', text)
    hook('Stop', text)
  }
  const request = { text: 'Bridge-123 Order €5\nA', session: null, signal: AbortSignal.timeout(7000) }
  return { cli, id, cwd, home, hook, receipt, path, complete, request, life, samples, status }
}

test('agy 1.6.3 carries its own model selection through isolated settings without changing tool grants', async t => {
  const choice = { model: 'Orchestrator (Neon)', source: 'preference' }
  const { cli, request, complete, id } = await fixture(t, '1.6.3', choice)
  const settings = JSON.parse(readFileSync(cli.argv[cli.argv.indexOf('--settings') + 1]))
  assert.equal(settings.model, choice.model)
  assert.equal(settings.useG1Credits, false)
  assert.deepEqual(settings.permissions.deny, ['Bash', 'Write', 'Edit', 'Read'])
  assert.ok(!cli.argv.includes('--model'))
  const first = await cli.turn({ ...request, send: () => complete(request.text) })
  const next = await cli.turn({ ...request, session: first.session, send: () => complete(request.text, 2) })
  assert.equal(next.session, id)
})

test('agy checks the selected label against only the matching conversation and turn', async t => {
  const choice = {model:'Gemini Neon (High)',source:'preference'}
  const {cli, request, complete, id, status} = await fixture(t, '1.6.3', choice)
  const first = await cli.turn({...request, send() {
    complete(request.text)
    status(30, 5, {model:{display_name:'unrelated'},session_id:randomUUID()})
    status(30, 5, {model:{display_name:choice.model, effort:'high', unrelated:'ignore'}})
  }})
  assert.deepEqual(first.modelReport, {source:'statusLine',model:choice.model,effort:'high'})
  await assert.rejects(cli.turn({...request, session:id, send() {
    complete(request.text,2)
    status(50, 18, {model:{display_name:'different'}})
  }}), /model/)
})

test('Native agy counts only the deduplicated delta for this turn in the bound workspace and session', async t => {
  const {cli, request, status, complete, id, samples} = await fixture(t)
  const first = await cli.turn({...request, send() {
    complete(request.text)
    status(70, 10, {session_id: randomUUID()})
    status(80, 20, {conversation_id: randomUUID()})
    status(90, 30, {workspace: {current_dir: '/'}})
    status(93, 3, {agent_state: 'working'})
    status(100, 40)
    status(100, 40)
  }})
  assert.deepEqual(first.usage, {input: 100, output: 40, total: 140})
  assert.doesNotMatch(readFileSync(samples, 'utf8'), /DO-NOT-LOG|Order|Answer|email|quota/)
  const text = request.text + ' Revise'
  const second = await cli.turn({...request, text, session: id, send() {
    complete(text, 2)
    status(230, 72)
  }})
  assert.deepEqual(second.usage, {input: 130, output: 32, total: 162})
})

test('Missing, conflicting or damaged agy samples do not affect delivery or roll missing usage into the next turn', async t => {
  await Promise.all(['missing','conflict','broken','invalid'].map(async kind => {
    const {cli, request, status, complete, id, samples} = await fixture(t)
    const first = await cli.turn({...request, send() {
      complete(request.text)
      if (kind === 'conflict') { status(100, 20); status(101, 20) }
      if (kind === 'broken') writeFileSync(samples, '{')
      if (kind === 'invalid') status(100, 'DO-NOT-LOG')
    }})
    assert.deepEqual(first, {session: id, turnId:'1', text:'Answer €0'})
    const text = request.text + ' Revise'
    const second = await cli.turn({...request, text, session: id, send() {
      complete(text, 2)
      status(200, 70)
    }})
    assert.deepEqual(second, {session: id, turnId:'3', text:'Answer €2'})
  }))
})

test('agy verifies a single input, final answer and receipt for each of three turns in one session without logging raw text in hooks', async t => {
  const { cli, home, cwd, id, request, receipt, complete, path } = await fixture(t)
  const settings = JSON.parse(readFileSync(cli.argv[cli.argv.indexOf('--settings') + 1]))
  assert.deepEqual(settings.trustedWorkspaces, [cwd])
  assert.ok(cli.argv.includes('--sandbox') && cli.argv.includes('--no-server') && cli.argv.includes('HOME=' + home))
  for (const index of [0, 2, 4]) {
    const text = request.text + index
    const reply = await cli.turn({ ...request, session: index ? id : null, text, send: () => complete(text, index) })
    assert.deepEqual(reply, { session: id, turnId: String(index + 1), text: 'Answer €' + index })
  }
  assert.doesNotMatch(readFileSync(receipt, 'utf8'), /DO-NOT-LOG|Order|Answer/)
  cli.verify()
  writeFileSync(path, '[]')
  assert.throws(() => cli.verify(), /session log changed/)
  await assert.rejects(cli.turn({ ...request, session: id, send: assert.fail }), /session log changed/)
})

test('agy rejects wrong identities, extra events, tools, abnormal stops and incomplete records', async t => {
  const failures = [
    [{ cwd: '/' }], [{ workspacePaths: ['/'] }], [{ rootConversationId: randomUUID() }],
    [{ lastUserInput: '/plan other' }], [{ transcriptPath: '/other' }],
    [{ terminationReason: 'USER_CANCELED' }], [{ executionNum: 1 }], [{ fullyIdle: false }],
    [{ error: 'stopped' }]
  ]
  await Promise.all(failures.map(async ([fields]) => {
    const { cli, hook, request } = await fixture(t)
    await assert.rejects(cli.turn({ ...request, send() {
      for (const name of ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']) {
        hook(name, request.text, name === 'Stop' ? fields : {})
      }
    } }), /receipt order|did not finish normally/)
  }))
  const { cli, hook, request } = await fixture(t)
  await assert.rejects(cli.turn({ ...request, send() {
    assert.equal(hook('PreToolUse', request.text).decision, 'deny')
  } }), /receipt order/)
  await assert.rejects(cli.turn({ ...request, send: assert.fail }), /abort/i)
})

test('agy rejects extra input, duplicate final states, wrong steps and results from other turns without following symlinks', async t => {
  const mutations = [
    r => r.push(r[0]), r => { r[1].step_index = 3 }, r => { r[1].status = 'ACTIVE' },
    r => { r[0].content = '<USER_REQUEST>\n/plan changed\n</USER_REQUEST>' },
    r => { r[1].source = 'USER_EXPLICIT' }
  ]
  await Promise.all(mutations.map(async mutate => {
    const { cli, request, complete } = await fixture(t)
    await assert.rejects(cli.turn({ ...request, send: () => complete(request.text, 0, mutate) }),
      /log discontinuity|input does not match this assignment|missing final reply/)
  }))
  const { cli, hook, request, complete } = await fixture(t)
  await assert.rejects(cli.turn({ ...request, send() {
    complete(request.text)
    hook('Stop', request.text)
  } }), /receipt order/)
  const link = await fixture(t)
  await assert.rejects(link.cli.turn({ ...link.request, send() {
    link.complete(link.request.text)
    rmSync(link.path)
    symlinkSync(link.receipt, link.path)
  } }), /log unavailable/)
})

test('After cancellation, host exit or a missing receipt, agy refuses late results and never resends', async t => {
  for (const kind of ['abort', 'close', 'timeout']) {
    const { cli, request, complete, life, hook } = await fixture(t)
    const job = new AbortController()
    await assert.rejects(cli.turn({ ...request, signal: kind === 'timeout' ? AbortSignal.timeout(250) : job.signal,
      send() {
        if (kind === 'timeout') return hook('SessionStart', request.text)
        if (kind === 'abort') job.abort()
        else life.abort()
        complete(request.text)
      }
    }), /abort/i)
    await assert.rejects(cli.turn({ ...request, send: assert.fail }), /abort/i)
  }
})

test('Native agy separates snapshots from turn totals, counts each snapshot once and omits reads and writes on conflict', async t => {
  const {cli,request,status,complete,id,samples} = await fixture(t)
  const snapshot = (input,output,read,write) => status(input,output,{context_window:{
    total_input_tokens:input,total_output_tokens:output,
    current_usage:{cache_read_input_tokens:read,cache_creation_input_tokens:write,secret:'DO-NOT-LOG'}
  }})
  const first = await cli.turn({...request,send() {
    complete(request.text)
    snapshot(100,40,900,0)
    snapshot(100,40,900,0)
  }})
  assert.deepEqual(first.usage,{input:100,output:40,total:140,snapshotRead:900,snapshotWrite:0})
  const text = request.text + ' Revise'
  const second = await cli.turn({...request,session:id,text,send() {
    complete(text,2)
    snapshot(230,72,910,2)
    snapshot(230,72,911,3)
  }})
  assert.deepEqual(second.usage,{input:130,output:32,total:162})
  assert.doesNotMatch(readFileSync(samples,'utf8'),/DO-NOT-LOG|secret|email|quota/)
})
