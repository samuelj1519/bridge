import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { isAbsolute, join, resolve } from 'node:path'

export const name = 'bridge-single'
export const inject = ['agents', 'sessions', 'connection', 'webServer']

const ok = value => ({ ok: true, value })
const denied = { ok: false, error: { code: 'bridge/denied', message: 'Request unavailable', details: {} } }
const inactive = ok({ inactive: true })
const offline = ok({ error: 'Disconnected. Status unknown.' })
const expired = ok({ error: 'Pairing expired' })
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value)
const controlling = op => op === 'pause' || op === 'resume'
const waiting = op => ok({ error: op === 'pause' ? 'Pause unconfirmed' : 'Resume unconfirmed' })

export function privateRoot(root) {
  if (!root || !isAbsolute(root) || resolve(root) !== root) return false
  try {
    const dir = lstatSync(root)
    return dir.isDirectory() && dir.uid === process.geteuid() && (dir.mode & 0o777) === 0o700
  } catch {
    return false
  }
}

function command(method, data) {
  const count = Object.keys(data).length
  if (method === 'view' && count === 1) return { op: method }
  if (method === 'view' && count === 3 && identifier(data.scope)
    && Number.isSafeInteger(data.afterSeq) && data.afterSeq > 0) {
    return { op: method, afterSeq: data.afterSeq }
  }
  const { id, epoch, task, question, version, choice, answer, afterSupplement } = data
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
    || !Number.isSafeInteger(epoch) || epoch < 0 || !identifier(data.scope)) return
  if (method === 'view') {
    if (count === 6 && controlling(data.op) && Number.isSafeInteger(data.generation)) return { op: method, id }
    return
  }
  if (count === 4 && (method === 'start' || method === 'task' || controlling(method))) return { op: method, id, epoch }
  if (!identifier(task)) return
  if (method === 'task') {
    if (count === 5) return { op: method, id, epoch, task }
    if (count === 6 && identifier(afterSupplement)) return { op: method, id, epoch, task, afterSupplement }
    return
  }
  if (count !== 8 || !Number.isSafeInteger(version) || !identifier(question)) return
  if (method === 'answer' && ['code', 'sources'].includes(choice)) {
    return { op: method, id, epoch, task, question, version, choice }
  }
  if (method === 'supplement' && version === 1 && identifier(answer)) {
    return { op: method, id, epoch, task, question, version, answer }
  }
}

// Keep the binding open after the first line. Separate connections let pause bypass pending queries.
function exchange(socket, request, current, signal) {
  const bind = request.op === 'bind'
  const timeout = request.op === 'pause' ? 1500 : bind || request.op === 'view' ? 2500 : 5000
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => socket.destroy(), timeout)
    const abort = () => socket.destroy()
    signal?.addEventListener('abort', abort, { once: true })
    function clear() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
    socket.on('error', abort)
    function failed() {
      clear()
      reject(new Error('Bridge connection closed'))
    }
    socket.once('close', failed)
    socket.once('connect', () => {
      if (signal?.aborted || !current()) return socket.destroy()
      socket.write(JSON.stringify(request) + '\n')
    })
    let line = ''
    function receive(chunk) {
      line += chunk
      if (line.length > 32768) return socket.destroy()
      if (!line.includes('\n')) return
      try {
        const reply = JSON.parse(line)
        clear()
        socket.off('close', failed)
        socket.off('data', receive)
        if (!bind) socket.destroy()
        resolve(reply)
      } catch {
        socket.destroy()
      }
    }
    socket.setEncoding('utf8').on('data', receive)
  })
}

const selectedOnce = bundles => Array.isArray(bundles) && bundles.filter(item => item === name).length === 1

function installed(profile) {
  try {
    const manifest = JSON.parse(readFileSync(join(profile.dir, 'package.json'), 'utf8'))
    const spec = manifest.dependencies?.[name]
    return typeof spec === 'string' && !!spec.trim() && selectedOnce(manifest.dsh?.profile?.bundles)
  } catch {
    return false
  }
}

export function apply(ctx) {
  const root = process.env.BRIDGE_ROOT
  const profile = ctx.get?.('profileContext')
  const entry = ctx.fiber?.entry
  const managed = row => row.options.name === name && row.options.id === 'bridge-single-managed'
  // Legacy entries may share a client. Prefer the enabled bundle, or report inactivity once.
  if (entry && !managed(entry)) {
    const rows = [...entry.parent.tree.entries()].filter(row => row.options.name === entry.options.name && !row.disabled)
    if (rows.some(managed) || rows[0] !== entry) return
  }
  if (privateRoot(root)) {
    if (profile?.name === 'web' && entry?.options.id === name && entry.options.name === import.meta.url) {
      return mountSingle(ctx, root)
    }
    if (profile?.name === 'desktop' && entry && managed(entry) && selectedOnce(profile.startedBundles) && installed(profile)) {
      return mountSingle(ctx, root)
    }
  }
  // Manual entries may expose the client. Report inactivity without reading the pairing or opening a connection.
  ctx.connection.rpc.handle('/bridge-single', async method => method === 'view' ? inactive : denied)
}

export function mountSingle(ctx, root) {
  const path = join(root, 'bridge.sock')
  let pinned, lease
  let disposed = false

  function release(active) {
    if (active && lease === active) {
      lease = undefined
      active.socket.destroy()
    }
  }
  function dispose() {
    disposed = true
    release(lease)
  }
  ctx.effect(() => dispose, 'bridge-single: close binding')
  ctx.on('agent/disposed', ({ agent }) => {
    if (lease?.agent === agent) release(lease)
  })

  function ready() {
    if (!disposed && privateRoot(root)) return true
    dispose()
    return false
  }
  function readPair() {
    if (!ready()) return
    try {
      const { session, key } = JSON.parse(readFileSync(join(root, 'pair.json'), 'utf8'))
      if (identifier(session) && identifier(key)) return { session, key }
    } catch {
      // A valid directory may receive its pairing later.
    }
  }
  function live(agent) {
    const header = agent?.session.header
    return !disposed && header && !header.origin && !header.parentSession
      && agent.id === pinned.session && ctx.agents.get(pinned.session) === agent
      && ctx.sessions.get(pinned.session) === agent.session
  }
  function current(active, pair = readPair()) {
    return active === lease && !active.socket.destroyed && live(active.agent)
      && pair?.session === pinned.session && pair.key === pinned.key
  }
  function bind(agent) {
    const socket = createConnection(path)
    const active = { agent, socket, scope: randomUUID() }
    lease = active
    socket.once('close', () => release(active))
    active.opening = exchange(socket, { op: 'bind', ...pinned }, () => current(active))
      .then(reply => {
        active.opening = undefined
        if (current(active) && typeof reply.binding === 'string' && reply.binding
          && Number.isSafeInteger(reply.view?.generation)) {
          active.binding = reply.binding
          active.generation = reply.view.generation
          active.epoch = reply.view.epoch
          active.prompt = reply.view.prompt === true
        } else release(active)
        return reply
      })
    return active
  }

  ctx.connection.rpc.handle('/bridge-single', async (method, data, signal, peer) => {
    if (peer.principal.kind !== 'owner' || !data || typeof data.session !== 'string'
      || signal.aborted || peer.signal?.aborted) return denied
    const request = command(method, data)
    if (!request) return denied
    const query = method === 'view'
    const pair = readPair()
    if (disposed) return query ? inactive : denied
    if (lease && !current(lease, pair)) release(lease)
    if (!pair || data.session !== pair.session) return query ? ok(null) : denied
    pinned ??= pair
    if (pinned.key !== pair.key || pinned.session !== pair.session) return denied
    const agent = ctx.agents.get(pinned.session)
    if (!live(agent)) return query ? ok(null) : denied
    if (request.afterSeq && (!lease?.binding || lease.scope !== data.scope)) return denied
    if (!query && (!lease?.binding || lease.scope !== data.scope || data.epoch !== lease.epoch)) return denied
    if (method === 'start' && !lease.prompt) return denied

    if (!lease && !ready()) return query ? inactive : denied
    const active = lease ?? bind(agent)
    if (active.control) return waiting(active.control)
    // Only current controls and their lookups can block dispatch. An old page can still query its original ID.
    const checking = query && request.id && data.scope === active.scope
      && data.generation === active.generation && data.epoch === active.epoch
    const guard = controlling(method) || checking
    if (guard) active.control = query ? data.op : method
    try {
      let reply
      if (!active.binding) reply = await active.opening
      if (active.binding && (!reply || request.id)) {
        if (!current(active)) {
          release(active)
          return offline
        }
        reply = await exchange(createConnection(path), { ...pinned, binding: active.binding, ...request },
          () => current(active) && (guard || !active.control), signal)
      }
      if (signal.aborted || peer.signal?.aborted) {
        if (guard || !current(active)) release(active)
        return denied
      }
      if (reply.error === 'Pairing expired' || reply.view?.expires <= Date.now()) {
        release(active)
        return expired
      }
      if (!current(active) || !active.binding) {
        release(active)
        return offline
      }
      if (!guard && active.control) return waiting(active.control)
      if (reply.error) return ok({ error: reply.error })
      const { view, control } = reply
      if (view.history) return ok({ error: 'Request already processed. Retrieving the current order.' })
      if (!Number.isSafeInteger(view.expires) || view.generation !== active.generation
        || !Number.isSafeInteger(view.epoch) || view.epoch < active.epoch) {
        if (guard) release(active)
        return offline
      }
      active.epoch = view.epoch
      const confirmed = control && control.id === data.id && control.op === active.control
        && control.epoch === data.epoch && control.generation === active.generation
      if (guard && (view.epoch === data.epoch || (!query && !confirmed))) {
        // A request in this generation may still be in flight even without a receipt.
        release(active)
        return waiting(active.control)
      }
      return ok({ scope: active.scope, view, ...(control ? { control } : {}) })
    } catch {
      if (guard || !current(active)) release(active)
      return offline
    } finally {
      if (guard) active.control = undefined
    }
  })
}
