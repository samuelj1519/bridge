import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createMailbox } from './codex-client.mjs'

const goal = { step: 0, goal: 'Check the source\n🍏' }
const thread = randomUUID()
const call = 'tool/call#1'
const identity = { CODEX_THREAD_ID: thread, CODEX_TOOL_CALL_ID: call }

function fixture(t, expires = Date.now() + 10000) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-client-'))
  const ask = join(root, 'ask.mjs')
  const dir = join(root, 'mailbox')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  copyFileSync(new URL('./codex-client.mjs', import.meta.url), ask)
  const next = createMailbox(root, expires)
  function send(body = goal, env = identity) {
    const child = spawn(process.execPath, [ask], { env, timeout: 5000 })
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL') })
    const stdout = [], stderr = []
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    if (body !== null) child.stdin.end(typeof body === 'string' ? body : JSON.stringify(body))
    const closed = once(child, 'close')
    async function receive(code = 0) {
      assert.deepEqual(await closed, [code, null], Buffer.concat(stderr).toString())
      assert.equal(stderr.length, 0)
      return JSON.parse(Buffer.concat(stdout).toString())
    }
    return { child, closed, receive }
  }
  function terminal(name) {
    mkdirSync(join(root, 'terminal'))
    writeFileSync(join(root, 'terminal', name), 'private receipt')
  }
  async function pending() {
    for (let i = 0; i < 100; i++) {
      const name = readdirSync(dir).find(name => name.endsWith('.request'))
      if (name) return name
      await sleep(20)
    }
    assert.fail('no request published')
  }
  return { dir, send, next, terminal, pending }
}

test('separate senders with identical tool IDs receive only their own JSON', async t => {
  const { dir, send, next } = fixture(t)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  const first = send()
  const a = await next(t.signal)
  assert.deepEqual(a.request, { thread, call, body: goal })
  const other = randomUUID()
  const second = send(goal, { ...identity, CODEX_THREAD_ID: other })
  const result = { ok: true, source: 'First copy📘' }
  a.assertLive()
  a.reply(result)
  const b = await next(t.signal)
  assert.deepEqual(b.request, { thread: other, call, body: goal })
  b.reply({ ok: false })
  assert.deepEqual(await first.receive(), result)
  assert.deepEqual(await second.receive(), { ok: false })
})

test('missing identity and malformed input never reach the server', async t => {
  const { send, next } = fixture(t)
  for (const [body, env] of [
    [{ ...goal, thread, call }, {}], [goal, { ...identity, CODEX_THREAD_ID: 'invalid' }],
    [goal, { ...identity, CODEX_TOOL_CALL_ID: ' ' }],
    [goal, { ...identity, CODEX_TOOL_CALL_ID: 'a'.repeat(257) }], ['{private', identity],
  ]) {
    assert.equal((await send(body, env).receive(1)).ok, false)
  }
  const sender = send()
  const message = await next(t.signal)
  assert.deepEqual(message.request, { thread, call, body: goal })
  message.reply({ ok: true })
  assert.deepEqual(await sender.receive(), { ok: true })
})

test('final reply can follow terminal publication but new requests cannot start', async t => {
  const { send, next, terminal } = fixture(t)
  const client = send()
  const message = await next(t.signal)
  terminal('complete.json')
  await sleep(120)
  message.reply({ ok: true, delivered: true })
  assert.deepEqual(await client.receive(), { ok: true, delivered: true })
  assert.equal((await send().receive(1)).ok, false)
  await assert.rejects(next(t.signal))
})

test('a lost client aborts active work and prevents a late reply', async t => {
  const { send, next } = fixture(t)
  const client = send()
  const message = await next(t.signal)
  client.child.kill('SIGKILL')
  await client.closed
  if (!message.signal.aborted) await once(message.signal, 'abort', { signal: AbortSignal.timeout(1500) })
  assert.throws(message.assertLive)
  assert.throws(() => message.reply({ ok: true }))
})

test('unrelated or damaged replies do not leak their contents', async t => {
  for (const reply of ['private invalid JSON', JSON.stringify({ ticket: randomUUID(), result: { ok: true, source: 'private' } })]) {
    const { dir, send, next } = fixture(t)
    const client = send()
    const message = await next(t.signal)
    const name = readdirSync(dir).find(name => name.endsWith('.claimed'))
    writeFileSync(join(dir, name.replace('.claimed', '.reply')), reply)
    const answer = await client.receive(1)
    assert.equal(answer.ok, false)
    assert.doesNotMatch(JSON.stringify(answer), /private/)
    assert.throws(message.assertLive)
  }
})

test('a request copied intact to a different task cannot be claimed there', async t => {
  const a = fixture(t), b = fixture(t)
  const client = a.send()
  const name = await a.pending()
  copyFileSync(join(a.dir, name), join(b.dir, name))
  await assert.rejects(b.next(t.signal))
  const message = await a.next(t.signal)
  message.reply({ ok: true })
  assert.deepEqual(await client.receive(), { ok: true })
})

test('a client cancelled before pickup cannot displace the next live request', async t => {
  const { next, send, pending } = fixture(t)
  const first = send()
  await pending()
  first.child.kill('SIGTERM')
  await first.closed
  const second = send({ step: 0, goal: 'live' })
  const message = await next(t.signal)
  assert.equal(message.request.body.goal, 'live')
  message.reply({ ok: true })
  assert.deepEqual(await second.receive(), { ok: true })
})

test('an unreadable receipt acknowledgement stops the next dispatch', async t => {
  const { dir, next, send } = fixture(t)
  const client = send()
  const message = await next(t.signal)
  message.reply({ ok: true })
  await client.receive()
  writeFileSync(join(dir, readdirSync(dir).find(name => name.endsWith('.received'))), '{}')
  send()
  await assert.rejects(next(t.signal))
})

test('launcher cancellation aborts work and still returns the stop reason', async t => {
  const { next, send, terminal } = fixture(t)
  const client = send()
  const parent = new AbortController()
  const message = await next(parent.signal)
  parent.abort()
  assert.equal(message.signal.aborted, true)
  assert.throws(message.assertLive)
  terminal('cancelled')
  const result = { ok: false, stopped: true, message: 'Stopped' }
  message.reply(result)
  assert.deepEqual(await client.receive(), result)
})

test('expiry bounds both incomplete input and an unanswered request', async t => {
  const { send } = fixture(t, Date.now() + 550)
  const noInput = send(null)
  const noReply = send()
  for (const sender of [noReply, noInput]) assert.equal((await sender.receive(1)).ok, false)
})
