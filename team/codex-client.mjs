import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const decode = bytes => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
const read = path => decode(readFileSync(path))
const ended = root => existsSync(join(root, 'terminal'))
const poll = 50

function alive(pid, launcher = false) {
  if (!Number.isSafeInteger(pid) || pid < 2) throw Error('Invalid process ID')
  try {
    return process.kill(pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return false
    // Desktop sandbox restrictions can hide the launcher's process status.
    if (launcher && error.code === 'EPERM') return true
    throw error
  }
}

function publish(path, data) {
  writeFileSync(path + '.part', JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  renameSync(path + '.part', path)
}

function validate({ thread, call, body }) {
  if (typeof thread !== 'string' || !uuid.test(thread) || typeof call !== 'string' ||
      !call.trim() || Buffer.byteLength(call) > 256 || !body || typeof body !== 'object' ||
      Array.isArray(body) || 'thread' in body || 'call' in body) throw Error('Invalid request')
}

export function createMailbox(root, expires) {
  const dir = join(root, 'mailbox')
  const owner = randomUUID()
  mkdirSync(dir, { mode: 0o700 })
  publish(join(dir, 'launcher.json'), { owner, pid: process.pid, expires })
  let busy = false, previous
  return async function next(parent) {
    if (busy) throw Error('The previous request is still running')
    busy = true
    for (;;) {
      parent.throwIfAborted()
      if (ended(root) || Date.now() >= expires) throw Error('This run has ended')
      if (previous) {
        if (alive(previous.pid)) {
          await sleep(poll, undefined, { signal: parent })
          continue
        }
        if (read(previous.path + '.received').ticket !== previous.ticket) throw Error('The previous receipt was not acknowledged')
        previous = undefined
      }
      const name = readdirSync(dir).find(name => name.endsWith('.request'))
      if (!name) {
        await sleep(poll, undefined, { signal: parent })
        continue
      }
      const ticket = name.slice(0, -'.request'.length)
      if (!uuid.test(ticket)) throw Error('Invalid request ticket')
      const path = join(dir, ticket)
      renameSync(path + '.request', path + '.claimed')
      const data = read(path + '.claimed')
      if (data.owner !== owner || data.ticket !== ticket) throw Error('Request ticket mismatch')
      validate(data.request)
      const connected = () => !existsSync(path + '.cancelled') && alive(data.pid)
      if (!connected()) continue
      const lost = new AbortController()
      const signal = AbortSignal.any([parent, lost.signal])
      function assertLive() {
        if (Date.now() >= expires || existsSync(join(root, 'terminal/cancelled')) || !connected()) lost.abort()
        signal.throwIfAborted()
      }
      assertLive()
      const monitor = setInterval(() => {
        try { assertLive() } catch { lost.abort() }
      }, poll)
      const clear = () => clearInterval(monitor)
      signal.addEventListener('abort', clear, { once: true })
      let sent = false
      return {
        request: data.request,
        signal,
        assertLive,
        reply(result) {
          if (sent) throw Error('Receipt already sent')
          if (result.ok || !result.stopped) assertLive()
          publish(path + '.reply', { ticket, result })
          sent = true
          clear()
          signal.removeEventListener('abort', clear)
          previous = { path, ticket, pid: data.pid }
          busy = false
        },
      }
    }
  }
}

async function readBody(expires) {
  const timer = setTimeout(() => process.stdin.destroy(Error('Input timed out')), expires - Date.now())
  const chunks = []
  let bytes = 0
  try {
    for await (const chunk of process.stdin) {
      bytes += chunk.length
      if (bytes > 65536) throw Error('Input too long')
      chunks.push(chunk)
    }
    return decode(Buffer.concat(chunks))
  } finally {
    clearTimeout(timer)
  }
}

async function ask(root) {
  const dir = join(root, 'mailbox')
  const { owner, pid, expires } = read(join(dir, 'launcher.json'))
  if (!uuid.test(owner) || !Number.isSafeInteger(expires) || ended(root) || Date.now() >= expires || !alive(pid, true))
    throw Error('This run has ended')
  const { CODEX_THREAD_ID: thread, CODEX_TOOL_CALL_ID: call } = process.env
  const request = { thread, call, body: await readBody(expires) }
  validate(request)
  if (ended(root) || Date.now() >= expires || !alive(pid, true)) throw Error('This run has ended')
  const ticket = randomUUID()
  const path = join(dir, ticket)
  const cancel = () => {
    try { publish(path + '.cancelled', { ticket }) } catch { /* The launcher also checks our PID. */ }
  }
  process.once('exit', cancel)
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(name, () => process.exit(1))
  publish(path + '.request', { owner, ticket, pid: process.pid, request })
  let grace
  while (!existsSync(path + '.reply')) {
    // The launcher publishes its terminal record immediately before its final reply.
    if (ended(root)) grace ??= Date.now() + 1000
    if (Date.now() >= (grace ?? expires) || !alive(pid, true)) break
    await sleep(poll)
  }
  const data = read(path + '.reply')
  if (data.ticket !== ticket || typeof data.result?.ok !== 'boolean') throw Error('Receipt mismatch')
  process.stdout.on('error', () => process.exit(1))
  process.stdout.write(JSON.stringify(data.result) + '\n', error => {
    if (error) return
    try {
      publish(path + '.received', { ticket })
      process.removeListener('exit', cancel)
    } catch { process.exitCode = 1 }
  })
}

if (import.meta.main && basename(import.meta.filename) === 'ask.mjs') {
  ask(import.meta.dirname).catch(() => {
    console.log(JSON.stringify({ ok: false, stopped: true, message: 'Unconfirmed call. Stop and check the run records.' }))
    process.exitCode = 1
  })
}
