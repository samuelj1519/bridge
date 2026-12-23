import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runCli } from './cli.mjs'

const id = '0194264e-197d-7227-ab7d-c611f6b9662e'
const other = '4a824f1c-1112-4b00-86d8-d63b9269ec70'
const text = 'Check complete ✅\n'
const prompt = '--remote "$(exit 2)"\nReturn plain text only'
const codex = [
  { type: 'thread.started', thread_id: id },
  { type: 'turn.started' },
  { type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text } },
  { type: 'turn.completed' }
]

function step(step_index, step_type, text_delta, state = 'DONE') {
  return { event: 'step_update', step_update: { conversation_id: id, step_index, step_type, text_delta, state } }
}
const agy = [
  { event: 'init', conversation_id: id, init: { permission_mode: 'request-review' } },
  step(2, 'user_input'),
  step(3, 'system_message'),
  step(4, 'agent_response', text.slice(0, 2), 'ACTIVE'),
  step(4, 'agent_response', text.slice(2)),
  { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: text, num_turns: 2 } }
]

test('a reported CLI model conflict must stop the turn, a missing report stays unknown', async t => {
  for (const [kind, events] of Object.entries({codex, agy})) {
    const rows = structuredClone(events)
    const report = kind === 'codex' ? rows[0] : rows[0].init
    const choice = {source:'preference',model:'demo'}
    const original = await runCli({...await fixture(t, kind, events),choice})
    assert.equal(original.modelReport,undefined)
    report.model='other'
    await assert.rejects(runCli({...await fixture(t, kind, rows),choice}),/model/)
    report.model='demo'
    const result = await runCli({...await fixture(t, kind, rows),choice})
    assert.equal(result.modelReport.model,'demo')
  }
})

async function fixture(t, kind, events) {
  const cwd = await mkdtemp(join(tmpdir(), 'bridge-cli-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  const bin = join(cwd, 'cli')
  await writeFile(bin, `#!${process.execPath}
const fs = require('node:fs')
const input = fs.readFileSync(0, 'utf8')
fs.writeFileSync('seen', JSON.stringify([process.argv.slice(2), input]))
const data = fs.readFileSync('stdout')
const offset = Math.max(5, data.indexOf('✅') + 1)
process.stdout.write(data.subarray(0, offset))
process.stdout.write(data.subarray(offset), () => fs.writeFileSync('sent', String(process.pid)))
if (process.env.LOUD) process.stderr.write(Buffer.alloc(2 * 1024 * 1024))
process.exitCode = Number(process.env.EXIT || 0)
if (process.env.HANG) setInterval(() => {}, 1000)
`, { mode: 0o700 })
  const out = Array.isArray(events) ? events.map(e => JSON.stringify(e)).join('\n') + '\n' : events
  await writeFile(join(cwd, 'stdout'), out)
  return { bin, kind, cwd, prompt, session: null, env: {}, signal: AbortSignal.timeout(5000) }
}

for (const [kind, events] of Object.entries({ codex, agy })) {
  test(`${kind} applies only this work's model request to the first turn and resume`, async t => {
    const options = await fixture(t, kind, events)
    const choice = kind === 'codex'
      ? { model: 'demo-1', effort: 'ultra', source: 'preference' }
      : { model: 'Orchestrator (Neon)', source: 'preference' }
    for (const session of [null, id]) {
      await runCli({ ...options, session, choice })
      const [args] = JSON.parse(await readFile(join(options.cwd, 'seen'), 'utf8'))
      if (kind === 'codex') {
        assert.equal(args[args.indexOf('--model') + 1], choice.model)
        assert.ok(args.includes('model_reasoning_effort="ultra"') && args.includes('--ignore-user-config'))
      } else {
        assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).model, choice.model)
        assert.ok(!args.includes('--model') && args.includes('--sandbox'))
      }
      assert.ok(!args.includes('gemini-4-neon-low') && !args.includes('model_reasoning_effort="low"'))
    }
  })

  test(`${kind} returns the original text only with a complete turn`, async t => {
    const options = await fixture(t, kind, events)
    options.choice = kind === 'codex' ? { effort: 'low' } : { model: 'gemini-4-neon-low' }
    const initial = await runCli(options)
    assert.deepEqual(initial, { session: id, text })
    const seen = async () => JSON.parse(await readFile(join(options.cwd, 'seen'), 'utf8'))
    const common = kind === 'codex'
      ? ['exec', '--ignore-user-config', '--skip-git-repo-check', '--json', '-s', 'read-only',
         '--disable', 'shell_tool', '--disable', 'unified_exec', '-c', 'model_reasoning_effort="low"']
      : ['--no-server', '--mode', 'plan', '--sandbox', '--disable-slash-commands',
         '--model', 'gemini-4-neon-low', '--settings', JSON.stringify({
           sharedServer:'off',useG1Credits:false,showThinking:false,permissions:{deny:['Bash','Write','Edit','Read']}
         }), '--print-timeout', '110s', '--output-format', 'stream-json']
    const expected = ref => kind === 'codex'
      ? [[...common, ...(ref ? ['resume', ref] : []), '-'], prompt]
      : [[...common, ...(ref ? ['--conversation', ref] : []), '-p', prompt], '']
    assert.deepEqual(await seen(), expected(null))
    assert.deepEqual(await runCli({ ...options, session: initial.session }), initial)
    assert.deepEqual(await seen(), expected(id))
    await assert.rejects(runCli({ ...options, session: other }), /session/)
    await assert.rejects(runCli(await fixture(t, kind, events.slice(0, -1))), /incomplete/)
    await assert.rejects(runCli(await fixture(t, kind, [...events, events.at(-1)])), /invalid/)
    await assert.rejects(runCli({ ...options, env: { EXIT: '1' } }), /exited/)
  })

  test(`${kind} rejects cancellation before launch and after a complete message`, async t => {
    const options = await fixture(t, kind, events)
    await assert.rejects(runCli({ ...options, signal: AbortSignal.abort() }), { name: 'AbortError' })
    await assert.rejects(readFile(join(options.cwd, 'seen')), { code: 'ENOENT' })
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, options.signal])
    const result = runCli({ ...options, env: { HANG: '1' }, signal })
    const rejected = assert.rejects(result, { name: 'AbortError' })
    let pid
    while (!pid) {
      signal.throwIfAborted()
      pid = Number(await readFile(join(options.cwd, 'sent'), 'utf8').catch(() => ''))
      if (!pid) await delay(10)
    }
    controller.abort()
    await rejected
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  })
}

test('Codex accepts only the final answer and rejects failed or mixed turns', async t => {
  const [start, turn, answer, end] = codex
  const commentary = { type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'progress' } }
  const good = [start, turn, commentary, answer, end]
  assert.deepEqual(await runCli(await fixture(t, 'codex', good)), { session: id, text })
  for (const bad of [
    [start, turn, commentary, end],
    [start, turn, answer, answer, end],
    [start, turn, answer, { ...end, thread_id: other }],
    [start, turn, answer, { type: 'turn.failed' }, end],
    [start, turn, { type: 'error' }, answer, end],
    [start, { type:'item.completed', item:{type:'error',message:'Model metadata not found'} }, turn, answer, end],
    [start, turn, { type: 'item.started', item: { type: 'command_execution' } }, answer, end],
    [start, turn, { type: 'item.completed', item: { type: 'mcp_tool_call', status: 'failed' } }, answer, end],
    [start, turn, { ...answer, item: { ...answer.item, text: '  ' } }, end]
  ]) await assert.rejects(runCli(await fixture(t, 'codex', bad)), /invalid|incomplete|session/)
})

test('Codex reports cumulative usage for the manager to difference on resume', async t => {
  const data = { input_tokens: 16174, cached_input_tokens: 16000, output_tokens: 62, reasoning_output_tokens: 10 }
  const withUsage = usage => fixture(t, 'codex', [...codex.slice(0, -1), { ...codex.at(-1), usage }])
  const options = await withUsage(data)
  assert.deepEqual(await runCli(options), { session: id, text,
    cumulative: { input: 16174, output: 62, cached: 16000, uncached: 174, total: 16236 } })
  const resumed = await withUsage({input_tokens:37500,cached_input_tokens:17100,output_tokens:40})
  assert.deepEqual(await runCli({ ...resumed, session: id }), { session: id, text,
    cumulative:{input:37500,cached:17100,uncached:20400,output:40,total:37540} })
  for (const invalid of [
    { input_tokens: -1 }, { total_tokens: 1 }, { cached_input_tokens: 16175 },
    { output_tokens: Number.MAX_SAFE_INTEGER }, { reasoning_output_tokens: 63 },
    { input_tokens: { toString: null } }
  ]) assert.deepEqual(await runCli(await withUsage({ ...data, ...invalid })), { session: id, text })
})

test('agy measures DONE separately from the cumulative result and never adds cached or thinking tokens', async t => {
  const first = { input_tokens: 13244, output_tokens: 650, thinking_tokens: 616, cache_read_tokens: 0, total_tokens: 13894 }
  const next = { input_tokens: 3630, output_tokens: 172, thinking_tokens: 134, cache_read_tokens: 10769, total_tokens: 3802 }
  const sum = { input_tokens: 16874, output_tokens: 822, thinking_tokens: 750, cache_read_tokens: 10769, total_tokens: 17696 }
  async function measure(done, cumulative, turns = 2) {
    const rows = structuredClone(agy)
    rows.at(-3).step_update.usage = first
    rows.at(-2).step_update.usage = done
    rows.at(-1).result.usage = cumulative
    rows.at(-1).result.num_turns = turns
    return runCli({ ...await fixture(t, 'agy', rows), session: turns === 1 ? null : id })
  }
  const initial = { session: id, text, usage: { input: 13244, output: 650, cached: 0, total: 13894 } }
  assert.deepEqual(await measure(first, first, 1), initial)
  assert.deepEqual(await measure(undefined, first, 1), initial)
  assert.deepEqual(await measure(next, sum), { session: id, text,
    usage: { input: 3630, output: 172, cached: 10769, total: 3802 } })
  for (const invalid of [
    [undefined, sum], [next, first], [next, sum, 1], [{ ...next, total_tokens: 0 }, sum],
    [{ ...next, cache_read_tokens: -1 }, sum], [{ ...next, output_tokens: 1.5 }, sum],
    [{ ...next, thinking_tokens: 173 }, sum], [next, { ...sum, input_tokens: '16874' }]
  ]) assert.deepEqual(await measure(...invalid), { session: id, text })
})

test('agy binds the result to one completed response and every step to the same conversation', async t => {
  const [init, user, , active, done, end] = agy
  const good = [init, user, step(3, 'agent_response', text), end]
  assert.deepEqual(await runCli(await fixture(t, 'agy', good)), { session: id, text })
  for (const bad of [
    [{ ...init, init: { permission_mode: 'auto' } }, ...good.slice(1)],
    [init, user, { ...active, step_update: { ...active.step_update, conversation_id: other } }, done, end],
    [init, user, step(3, 'run_command'), active, done, end],
    [init, user, step(3, 'run_command', '', 'DENIED'), active, done, end],
    [init, user, active, end],
    [init, user, step(3, 'agent_response', 'Old reply'), end],
    ...[{ status: 'ERROR' }, { error: 'denied' }, { conversation_id: other }].map(patch =>
      [init, user, active, done, { event: 'result', result: { ...end.result, ...patch } }])
  ]) await assert.rejects(runCli(await fixture(t, 'agy', bad)), /invalid|session/)
})

test('invalid parameters never reach either CLI', async t => {
  const options = await fixture(t, 'agy', agy)
  for (const patch of [
    { kind: 'custom' }, { bin: './cli' }, { session: '--last' }, { session: [id] },
    { prompt: 'x\0y' }, { prompt: '€'.repeat(32769) }
  ]) await assert.rejects(runCli({ ...options, ...patch }), /invalid|unknown/)
  await assert.rejects(readFile(join(options.cwd, 'seen')), { code: 'ENOENT' })
  await assert.rejects(runCli({ ...options, bin: join(options.cwd, 'missing') }), /launch/)
})

test('decode, output and time limits apply even to zero-exit CLIs', async t => {
  const options = await fixture(t, 'codex', codex)
  await assert.rejects(runCli({ ...options, signal: AbortSignal.timeout(80), env: { HANG: '1' } }), { name: 'TimeoutError' })
  await assert.rejects(runCli({ ...options, env: { LOUD: '1' } }), /output limit/)
  await assert.rejects(runCli(await fixture(t, 'codex', Buffer.from([0xff]))), /encoded/)
  await assert.rejects(runCli(await fixture(t, 'codex', 'bad JSON\n')), /invalid CLI JSON/)
  const big = structuredClone(codex)
  big[2].item.text = 'x'.repeat(128 * 1024 + 1)
  await assert.rejects(runCli(await fixture(t, 'codex', big)), /text limit/)
})

test('agy preserves the session and reply while reporting per-turn and cumulative usage to hc', async t => {
  const rows = structuredClone(agy)
  rows.at(-2).step_update.usage = {input_tokens:3630,output_tokens:172,cache_read_tokens:10769,total_tokens:3802}
  rows.at(-1).result.usage = {input_tokens:16874,output_tokens:822,cache_read_tokens:10769,total_tokens:17696}
  const input = {...await fixture(t,'agy',rows), session:id}
  const simple = await runCli(input)
  const measured = await runCli({...input,includeCumulative:true})
  assert.deepEqual(simple,{session:id,text,usage:{input:3630,output:172,cached:10769,total:3802}})
  assert.deepEqual(measured,{...simple,turns:2,cumulative:{input:16874,output:822,cached:10769,total:17696}})
})
