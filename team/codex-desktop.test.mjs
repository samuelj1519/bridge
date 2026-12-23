import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { serve } from './codex-desktop.mjs'
import { pin } from './host.mjs'

const live = { skip: !process.env.BRIDGE_TEST_HC }
const source = 'ID\n10\n2\n'
const goal = 'Keep the header and sort IDs in ascending numeric order.'
const expected = 'ID\n2\n10\n'
const author = { step: 1, op: 'author', member: 'codex', task: 'Sort the rows', version: 0 }
const review = { step: 2, op: 'review', member: 'agy', task: 'Verify every row', version: 1 }
const deliver = { step: 3, op: 'deliver', version: 1 }

function programs(root) {
  function script(name, body) {
    const file = join(root, name)
    writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs')
${body}
`, { mode: 0o700 })
    return pin(file)
  }
  function member(name, rows) {
    return script(name, `
const prompt = ${name === 'codex' ? "fs.readFileSync(0, 'utf8')" : 'process.argv.at(-1)'}
process.stdout.write(${JSON.stringify(rows.map(row => JSON.stringify(row)).join('\n') + '\n')}, () => {
  fs.writeFileSync('seen', JSON.stringify({ prompt, pid: process.pid, worker: process.ppid }), { flag: 'wx' })
  if (fs.existsSync('hold')) setTimeout(() => process.exit(1), 30000)
})`)
  }
  const proposal = JSON.stringify({ kind: 'proposal', text: expected })
  const codex = member('codex', [
    { type: 'thread.started', thread_id: randomUUID() }, { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: proposal } },
    { type: 'turn.completed' }
  ])
  const conversation_id = randomUUID()
  const response = JSON.stringify({ kind: 'pass', text: '2 is less than 10. The header is intact.' })
  const agy = member('agy', [
    { event: 'init', conversation_id, init: { permission_mode: 'request-review' } },
    { event: 'step_update', step_update: { conversation_id, step_index: 1, step_type: 'user_input', state: 'DONE' } },
    { event: 'step_update', step_update: { conversation_id, step_index: 2, step_type: 'agent_response',
      state: 'DONE', text_delta: response } },
    { event: 'result', result: { conversation_id, status: 'SUCCESS', response } }
  ])
  const checker = script('check', `
const text = fs.readFileSync(0, 'utf8')
fs.appendFileSync('checked', JSON.stringify(text) + '\\n')
if (text !== ${JSON.stringify(expected)}) process.exitCode = 1`)
  return { codex, agy, checker }
}

async function launch(t, lifetime = 20000) {
  const root = mkdtempSync('/private/tmp/bridge-cdx-')
  const path = name => join(root, name)
  const read = name => JSON.parse(readFileSync(path(name), 'utf8'))
  let done
  t.after(async () => {
    await done?.catch(() => {})
    rmSync(root, { recursive: true, force: true })
  })
  for (const dir of ['leader', 'jobs', 'members/codex', 'members/agy']) mkdirSync(path(dir), { recursive: true })
  writeFileSync(path('input.txt'), source)
  const { codex, agy, checker } = programs(root)
  const config = { root, home: root, user: 'test', workId: randomUUID(), expires: Date.now() + lifetime,
    bins: { node: pin(process.execPath), hc: pin(process.env.BRIDGE_TEST_HC), codex, agy },
    source, goal: '', checker, input: pin(path('input.txt'), false), members: { codex: 'codex', agy: 'agy' } }
  const started = Promise.withResolvers()
  done = serve(config, { ready: started.resolve })
  assert.equal(await Promise.race([started.promise, done]), root)
  const thread = randomUUID()
  function send(request) {
    const call = promisify(execFile)(process.execPath, [path('ask.mjs')], {
      cwd: path('leader'), timeout: lifetime + 5000,
      env: { HOME: root, TMPDIR: root, CODEX_THREAD_ID: thread, CODEX_TOOL_CALL_ID: randomUUID() }
    })
    call.child.stdin.end(JSON.stringify(request))
    return call
  }
  const ask = async request => JSON.parse((await send(request)).stdout)
  async function accept(request) {
    const reply = await ask(request)
    assert.equal(reply.ok, true, JSON.stringify(reply))
    assert.equal(reply.next, request.step + 1)
  }
  await accept({ step: 0, goal })
  return { path, read, done, send, ask, accept, thread, workId: config.workId }
}

async function reviewed(t) {
  const run = await launch(t)
  await run.accept(author)
  await run.accept(review)
  return run
}

function stopped(run) {
  assert.equal(existsSync(run.path('host/hc.sock')), false)
  const { pid } = run.read('host/owner.json')
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
}

test('Both workers receive desktop requests through private hc and the receipt matches the checked bytes', live, async t => {
  const run = await reviewed(t)
  for (const request of [author, review]) {
    const { prompt } = run.read('members/' + request.member + '/seen')
    for (const text of [goal, source, request.task]) assert.ok(prompt.includes(text))
    if (request === review) assert.ok(prompt.includes(expected))
  }
  const checks = readFileSync(run.path('checked'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(checks, [expected, expected])
  assert.equal(existsSync(run.path('terminal/complete.json')), false)
  const reply = await run.ask(deliver)
  assert.equal(reply.ok, true)
  assert.equal(reply.delivered, true)
  stopped(run)
  const receipt = await run.done
  assert.deepEqual(reply.receipt, receipt)
  assert.deepEqual(run.read('terminal/complete.json'), receipt)
  assert.equal(existsSync(run.path('terminal/cancelled')), false)
  assert.equal(receipt.thread, run.thread)
  assert.equal(receipt.workId, run.workId)
  assert.equal(receipt.verified.version, 1)
  assert.equal(receipt.verified.sha256, createHash('sha256').update(expected).digest('hex'))
  assert.equal(receipt.artifact, run.path('delivery.txt'))
  assert.deepEqual(readFileSync(receipt.artifact), Buffer.from(expected))
  assert.deepEqual(readFileSync(run.path('input.txt')), Buffer.from(source))
})

async function denied(run, request) {
  const reply = await run.ask(request).catch(error => {
    assert.equal(error.code, 1)
    return JSON.parse(error.stdout)
  })
  assert.equal(reply.ok, false)
  assert.notEqual(reply.delivered, true)
}

async function cancelled(run, reason) {
  await assert.rejects(run.done, reason)
  assert.match(run.read('terminal/cancelled').message, reason)
  assert.equal(existsSync(run.path('terminal/complete.json')), false)
  stopped(run)
}

for (const file of ['input.txt', 'check']) {
  test(`Changing ${file} after review blocks delivery and stops this hc instance`, live, async t => {
    const run = await reviewed(t)
    writeFileSync(run.path(file), 'Changed\n', { flag: 'a' })
    await denied(run, deliver)
    await cancelled(run, /verification/)
  })
}

async function workerStopped(run) {
  const { pid, worker } = run.read('members/codex/seen')
  for (const id of [pid, worker]) {
    for (let i = 0; i < 25; i++) {
      try { process.kill(id, 0) } catch { break }
      await sleep(60)
    }
    assert.throws(() => process.kill(id, 0), { code: 'ESRCH' })
  }
  assert.equal(existsSync(run.path('checked')), false)
  assert.equal(existsSync(run.path('v1.txt')), false)
}

test('Expiry stops a worker that returned a full reply without exiting and discards the late result', live, async t => {
  const run = await launch(t, 4000)
  writeFileSync(run.path('members/codex/hold'), '')
  await denied(run, author)
  await cancelled(run, /expired/)
  await workerStopped(run)
})

test('If ask exits during dispatch, stop immediately and discard its output', live, async t => {
  const run = await launch(t)
  writeFileSync(run.path('members/codex/hold'), '')
  const call = run.send(author)
  const exit = call.catch(error => error)
  const signal = AbortSignal.timeout(6000)
  while (!existsSync(run.path('members/codex/seen'))) await sleep(30, undefined, { signal })
  assert.equal(call.child.kill('SIGKILL'), true)
  assert.equal((await exit).signal, 'SIGKILL')
  await cancelled(run, /interrupted/)
  await workerStopped(run)
})
