import { fork } from 'node:child_process'
import { createServer, request } from 'node:http'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { confirm } from '../host.mjs'
import { cancellationPath } from '../desktop-outcome.mjs'

const socket = config => join(config.root, 'native.sock')
const limit = 512 * 1024

async function body(stream) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > limit) throw Error('Assignment too long')
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf8', {fatal:true}).decode(Buffer.concat(chunks)))
}

// DSH assigns work in the plugin process. A separate child of the launcher manages persistent terminals.
export function dispatchNative(config, job, signal, connected = () => {}) {
  signal.throwIfAborted()
  const ticket = randomUUID()
  const {workId} = config
  return new Promise((resolve, reject) => {
    const req = request({socketPath:socket(config), method:'POST', agent:false, signal}, async response => {
      try {
        const data = await body(response)
        signal.throwIfAborted()
        if (data.workId !== workId || data.ticket !== ticket ||
            data.id !== job.id || data.member !== job.member || !data.session ||
            (job.session && job.session !== data.session)) throw Error('Native terminal receipt mismatch')
        if (response.statusCode === 422 && data.rejected === true && data.text === undefined)
          return resolve({session:data.session, rejected:true, usage:data.usage})
        if (response.statusCode !== 200 || data.rejected || !data.text) throw Error('Native terminal receipt mismatch')
        resolve({session:data.session, text:data.text, ...(data.usage && {usage:data.usage})})
      } catch (error) { reject(error) }
    })
    req.once('socket', socket => {
      if (socket.connecting) socket.once('connect',connected)
      else connected()
    })
    req.on('error', reject)
    req.end(JSON.stringify({...job,workId,ticket}))
  })
}

export async function listen(config, dispatch, lifetime) {
  let active, closing = false
  const server = createServer(async (req, res) => {
    if (closing || active || req.method !== 'POST' || req.url !== '/') {
      res.writeHead(409).end('{}')
      return
    }
    const lost = new AbortController()
    const signal = AbortSignal.any([lifetime, lost.signal, AbortSignal.timeout(135000)])
    res.once('close', () => { if (!res.writableFinished) lost.abort() })
    const pending = (async () => {
      const job = await body(req)
      signal.throwIfAborted()
      if (job?.workId !== config.workId || !/^[a-f0-9-]{36}$/.test(job.ticket)) throw Error('Work identity mismatch')
      const reply = await dispatch(job, signal)
      signal.throwIfAborted()
      const {ticket,workId,id,member} = job
      if (reply.rejected) {
        res.writeHead(422).end(JSON.stringify({ticket,workId,id,member,session:reply.session,rejected:true,usage:reply.usage}))
        return
      }
      res.end(JSON.stringify({ticket,workId,id,member,session:reply.session,text:reply.text,usage:reply.usage}))
    })()
    active = pending
    try { await pending }
    catch { res.writeHead(409).end('{}') }
    finally { active = null }
  })
  await new Promise((resolve,reject) => {
    server.once('error',reject)
    server.listen(socket(config),resolve)
  })
  return async () => {
    closing = true
    const closed = new Promise(resolve => server.close(resolve))
    server.closeAllConnections()
    await Promise.allSettled([closed,active])
  }
}

export async function startNative(config, signal) {
  signal?.throwIfAborted()
  const child = fork(new URL('./service.mjs',import.meta.url), [config.root], {
    execPath:confirm(config.bins.node), execArgv:[], cwd:config.root,
    env:{HOME:config.root,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'},
    stdio:['ignore','ignore','inherit','ipc']
  })
  const ready = Promise.withResolvers()
  let clean = false, verified = false
  const exit = new Promise(resolve => {
    child.once('error', error => {ready.reject(error); resolve(false)})
    child.once('exit', (code) => {
      ready.reject(Error('Native terminals are not ready. Try restarting without --native'))
      resolve(code === 0 && clean && !existsSync(socket(config)))
    })
  })
  child.on('message', value => {
    if (value.workId !== config.workId) return
    if (value.state === 'ready') ready.resolve()
    if (value.state === 'closed') {
      clean = true
      verified = value.verified === true
    }
  })
  function stop() {
    if (child.connected) child.send({stop:true}, () => {})
  }
  async function close() {
    stop()
    const timer = setTimeout(() => child.kill('SIGTERM'), 15000).unref()
    try {
      if (!await exit) throw Error('Could not confirm native team shutdown or user settings changed')
      if (!verified && !existsSync(cancellationPath(config))) throw Error('Could not verify the final state of native worker sessions')
    } finally { clearTimeout(timer) }
  }
  const abort = () => ready.reject(Error('Startup cancelled'))
  signal?.addEventListener('abort',abort,{once:true})
  try {
    await ready.promise
    return {close}
  } catch (error) {
    await close().catch(() => {})
    throw error
  } finally { signal?.removeEventListener('abort',abort) }
}
