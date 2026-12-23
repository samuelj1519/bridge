import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { lstatSync, readlinkSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'

// On macOS, Codex 0.179 symlinks the requested path to its hash in a private per-user directory.
export function socketTarget(path) {
  const uid = process.getuid()
  const entry = lstatSync(path)
  if (entry.isSocket() && entry.uid === uid) return path
  const folder = '/private/tmp/codex-daemon-' + uid
  const target = folder + '/' + createHash('sha256').update(path).digest('hex')
  if (!entry.isSymbolicLink() || entry.uid !== uid || readlinkSync(path) !== target)
    throw Error('Codex endpoint mismatch')
  const dir = lstatSync(folder)
  const socket = lstatSync(target)
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) ||
      !socket.isSocket() || socket.uid !== uid) throw Error('Private Codex endpoint mismatch')
  return target
}

export async function openRpc(path, child, signal) {
  while (!lstatSync(path, { throwIfNoEntry: false })) {
    if (!child.pid || child.exitCode !== null || child.signalCode) throw Error('Codex service did not start')
    await sleep(80, undefined, { signal })
  }
  socketTarget(path)
  const ws = new WebSocket('ws+unix://' + path + ':/', { handshakeTimeout: 5000, maxPayload: 8 * 1024 * 1024 })
  const pending = new Map()
  let counter = 0

  function close() {
    for (const end of pending.values()) end()
    ws.terminate()
  }
  ws.on('error', close)
  ws.on('close', close)
  ws.on('message', bytes => {
    try {
      const frame = JSON.parse(bytes)
      if (!frame.method) pending.get(frame.id)?.(frame)
    } catch {
      close()
    }
  })
  try {
    await once(ws, 'open', { signal })
  } catch {
    close()
    throw Error('Could not establish a private connection to Codex')
  }

  function call(method, params = {}, stop = signal) {
    stop.throwIfAborted()
    if (ws.readyState !== WebSocket.OPEN) throw Error('Private Codex connection closed')
    const id = ++counter
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(end, 7000)
      function end(frame) {
        clearTimeout(timeout)
        pending.delete(id)
        stop.removeEventListener('abort', end)
        if (frame?.result && !frame.error) resolve(frame.result)
        else reject(Error('Could not verify the Codex service receipt for ' + method))
      }
      pending.set(id, end)
      stop.addEventListener('abort', end, { once: true })
      ws.send(JSON.stringify({ id, method, params }) + '\n')
    })
  }
  return {
    close, call,
    initialized: () => ws.send(JSON.stringify({ method: 'initialized' }) + '\n'),
  }
}
