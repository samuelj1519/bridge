import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { mountSingle, privateRoot } from '../../dsh/index.js'

export { inject } from '../../dsh/index.js'
export const name = 'bridge-team-probe'

const denied = { ok: false, error: { code: 'bridge/denied', message: 'Request unavailable', details: {} } }
const hidden = { ok: true, value: null }
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value)

function read(root, file) {
  if (!privateRoot(root)) throw Error('Invalid isolated pairing directory')
  const path = join(root, file)
  const info = lstatSync(path)
  if (!info.isFile() || info.uid !== process.geteuid() || info.size > 4096) throw Error('Invalid isolated pairing file')
  return JSON.parse(readFileSync(path, 'utf8'))
}

function roster(root, ids) {
  try {
    const { session, members } = read(root, 'team.json')
    if (!identifier(session) || !Array.isArray(members) || members.length !== ids.length) return
    const keys = new Set()
    for (const [i, id] of ids.entries()) {
      const item = members[i]
      const pair = read(join(root, id), 'pair.json')
      if (item.id !== id || !identifier(item.key) || keys.has(item.key)
        || pair.session !== session || pair.key !== item.key) return
      keys.add(item.key)
    }
    return { session, keys: [...keys] }
  } catch {
    // The isolated observer publishes the complete roster after all pairs exist.
  }
}

export function apply(ctx) {
  const { BRIDGE_ROOT: root, BRIDGE_TEAM: count } = process.env
  if (!root || !isAbsolute(root) || !['2', '5'].includes(count)) throw Error('Specify an isolated test directory and worker count')
  if (!privateRoot(root)) {
    ctx.connection.rpc.handle('/bridge-team-probe', async method => method === 'roster' || method === 'view' ? hidden : denied)
    return
  }
  const ids = Array.from({ length: Number(count) }, (_, i) => '0' + (i + 1))
  const handlers = new Map(), disposers = [], detach = []
  let pinned, active, closed = false

  function close() {
    if (closed) return
    closed = true
    for (const dispose of disposers) dispose()
  }
  function valid() {
    if (closed) return false
    const next = roster(root, ids)
    if (!pinned) pinned = next
    if (!pinned) return false
    if (!next || next.session !== pinned.session || !pinned.keys.every((k, i) => next.keys[i] === k)) {
      close()
      return false
    }
    return true
  }
  function release(agent) {
    for (const fn of detach) fn({ agent })
    if (agent === active) active = undefined
  }
  function owner() {
    if (!valid()) return
    const agent = ctx.agents.get(pinned.session)
    const header = agent?.session.header
    const current = header && !header.origin && !header.parentSession && agent.id === pinned.session &&
      ctx.sessions.get(pinned.session) === agent.session ? agent : undefined
    if (active && active !== current) release(active)
    active = current
    return current
  }

  ctx.effect(() => close, 'bridge-team-probe: close all bindings')
  ctx.on('agent/disposed', ({ agent }) => release(agent))
  for (const id of ids) {
    mountSingle({
      agents: { get: () => owner() },
      sessions: ctx.sessions,
      effect: start => disposers.push(start()),
      on: (event, fn) => { if (event === 'agent/disposed') detach.push(fn) },
      connection: { rpc: { handle(channel, fn) {
        if (channel !== '/bridge-single') throw Error('Unexpected single-worker endpoint')
        handlers.set(id, fn)
      } } },
    }, join(root, id))
  }

  ctx.connection.rpc.handle('/bridge-team-probe', async (method, data, signal, peer) => {
    if (signal.aborted || peer.signal?.aborted || peer.principal.kind !== 'owner' || !identifier(data?.session)) return denied
    if (!['roster', 'view', 'task', 'answer', 'pause', 'resume'].includes(method)
      || Object.hasOwn(data, 'afterSupplement')) return denied
    const query = method === 'roster' || method === 'view'
    const agent = owner()
    if (!agent || data.session !== pinned.session) return query ? hidden : denied
    if (method === 'roster') return Object.keys(data).length === 1 ? { ok: true, value: { members: ids } } : denied

    const { member, ...request } = data
    const handler = handlers.get(member)
    if (!handler) return denied
    const prefix = member + '_'
    if (Object.hasOwn(request, 'id')) {
      if (typeof request.id !== 'string' || !request.id.startsWith(prefix)) return denied
      request.id = request.id.slice(prefix.length)
    }
    const reply = await handler(method, request, signal, peer)
    if (owner() !== agent || signal.aborted || peer.signal?.aborted) return query ? hidden : denied
    const control = reply.value?.control
    if (control) control.id = prefix + control.id
    return reply
  })
}
