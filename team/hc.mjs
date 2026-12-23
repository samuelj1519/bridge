import {execFile, execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {existsSync, mkdirSync, readFileSync, writeFileSync, statSync, renameSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {setTimeout as sleep} from 'node:timers/promises'
import {promisify} from 'node:util'
import {confirm, terminalMatches} from './host.mjs'
import {cancellationPath} from './desktop-outcome.mjs'
import {observeScreen} from './screen.mjs'
import {execMeter,Unsent} from './usage.mjs'

const execute = promisify(execFile)
const read = path => JSON.parse(readFileSync(path, 'utf8'))
export function publish(path, value) {
  const staging = path + '.part'
  writeFileSync(staging, JSON.stringify(value), {mode:0o600, flag:'wx'})
  renameSync(staging,path)
}

export function launcherAlive(config) {
  if (!config.desktop) return true
  if (!Number.isSafeInteger(config.launcher) || config.launcher < 2) return false
  try {process.kill(config.launcher,0);return true} catch {return false}
}

// After publication or connection, a worker may have received the task even if its receipt is lost.
function trackDispatch(send) {
  return async job => {
    let started = false
    try { return await send(job, () => { started = true }) }
    catch (error) {
      if (started) throw error
      throw new Unsent(error)
    }
  }
}

export function manager(config) {
  const {root,bins,workId}=config
  const measureExec = execMeter()
  const home = join(root,'host')
  const socket = join(home,'hc.sock')
  const env = {HOME:home, TMPDIR:home, HC_SESSION:'bridge'+workId.slice(0,8), HC_SOCKET:socket,
    LANG:'en_US.UTF-8', SHELL:'/bin/sh', PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}
  function run(...args) {
    const out = execFileSync(confirm(bins.hc),args,{cwd:home,env,timeout:5000,encoding:'utf8',stdio:['ignore','pipe','pipe']})
    return JSON.parse(out)
  }
  function socketId() {
    const s = statSync(socket)
    if (!s.isSocket() || s.uid !== process.getuid()) throw Error('hc endpoint unavailable')
    return [s.dev,s.ino].join('/')
  }
  function checkOwner(saved, state, stopping) {
    if (!(saved.pid>1 && saved.core) || state.pid !== saved.pid || state.core.id !== saved.core ||
        (!stopping && state.version !== '0.1.23')) throw Error('hc instance changed')
    return state
  }
  function verify(saved = read(join(home,'owner.json')), stopping = false) {
    if (socketId() !== saved.socket) throw Error('hc endpoint changed')
    return checkOwner(saved,run('server','status','--json'),stopping)
  }
  function get(address,saved) {
    verify(saved)
    return run('get',address,'--json')
  }
  function observe(dir,job,terminal,saved,signal) {
    async function query(deadline,...args) {
      deadline.throwIfAborted()
      if (socketId() !== saved.socket) throw Error('hc endpoint changed')
      const {stdout}=await execute(confirm(bins.hc),[...args,'--json'],{
        cwd:home,env,signal:deadline,killSignal:'SIGKILL',timeout:500,encoding:'utf8'
      })
      return JSON.parse(stdout)
    }
    return observeScreen({job,terminal,signal,
      async inspect(deadline) {
        checkOwner(saved,await query(deadline,'server','status'))
        return query(deadline,'get',job.address)
      },
      read:deadline=>query(deadline,'read',job.address),
      publish:frame=>publish(join(dir,'screen.json'),frame)})
  }
  async function shutdown(owner) {
    const {pid} = verify(owner,true)
    if (!run('server','stop','--json').stopped) throw Error('Missing hc stop receipt')
    for (let i=0;i<100;i++) {
      try { process.kill(pid,0) } catch(err) {
        if (err.code === 'ESRCH') return
        throw err
      }
      await sleep(50)
    }
    throw Error('hc did not exit cleanly')
  }
  const cancelled=cancellationPath(config)
  let owner, native
  return {
    async start(signal) {
      mkdirSync(home,{mode:0o700})
      const state = run('server','start','--json')
      owner={pid:state.pid,core:state.core.id,socket:socketId()}
      try {
        publish(join(home,'owner.json'),owner)
        verify(owner)
        if (config.native) {
          const {startNative}=await import('./native/link.mjs')
          native=await startNative(config,signal)
        }
      } catch(error) {
        await shutdown(owner)
        throw error
      }
    },
    async stop() {
      try { await native?.close() }
      finally { await shutdown(owner) }
    },
    nativeControl() {
      const saved=read(join(home,'owner.json'))
      return (command,...args)=>{
        verify(saved)
        return run(command,'--json',...args)
      }
    },
    dispatch:trackDispatch(async ({id,member,op,task,session,prompt,signal}, started) => {
      signal.throwIfAborted()
      const runConfig = read(join(root,'run.json'))
      if (runConfig.workId !== workId || !Object.hasOwn(runConfig.members,member) ||
          runConfig.native !== config.native) throw Error('Unknown job or member, or execution mode changed')
      if (config.native) {
        const {dispatchNative}=await import('./native/link.mjs')
        return dispatchNative(config,{id,member,op,task,session,prompt},signal,started)
      }
      const kind = runConfig.members[member]
      confirm(bins[kind])
      const token = randomUUID()
      const dir = join(root,'jobs',token)
      const cwd = join(root,'members',member)
      mkdirSync(dir,{mode:0o700})
      const argv = [confirm(bins.node),join(import.meta.dirname,'worker.mjs'),dir]
      const saved=read(join(home,'owner.json'))
      verify(saved)
      signal.throwIfAborted()
      if (!launcherAlive(config) || existsSync(cancelled)) throw Error('Launcher exited or task cancelled')
      const {address} = run('run','--bg','--json','--no-parent','--no-notify','--cwd',cwd,'--',...argv)
      const t = get(address,saved)
      if (t.state !== 'live' || t.cwd !== cwd || t.address !== address || JSON.stringify(t.argv)!==JSON.stringify(argv) ||
          !terminalMatches(t,t)) throw Error('hc worker mismatch')
      const job = {id,workId,member,kind,session,prompt,token,address,pid:t.pid,created:t.created_ms}
      if (config.desktop) Object.assign(job,{op,task})
      const finish = join(dir,'reply.json')
      let stopScreen, reply
      try {
        signal.throwIfAborted()
        if (!launcherAlive(config) || existsSync(cancelled)) throw Error('Launcher exited or task cancelled')
        publish(join(dir,'request.json'),job)
        started()
        if (config.desktop) stopScreen=observe(dir,job,t,saved,signal)
        let nextPoll=Date.now()+1000
        for (;;) {
          signal.throwIfAborted()
          if (existsSync(finish)) break
          if (Date.now()>=nextPoll) {
            const current=get(address,saved)
            if (!terminalMatches(t,current)) throw Error('Worker terminal changed')
            if (current.state!=='live' && !existsSync(finish)) throw Error('Worker terminal returned no result')
            nextPoll=Date.now()+1000
          }
          await sleep(200,undefined,{signal})
        }
        reply = read(finish)
        if (reply.token !== token || reply.pid !== t.pid || reply.workId !== workId || reply.member !== member ||
            reply.id !== id) throw Error('Worker receipt mismatch')
        const end = Date.now()+5000
        for (;;) {
          const status = get(address,saved)
          if (!terminalMatches(t,status)) throw Error('Original terminal replaced')
          if (status.state === 'finished') {
            if (status.exit_code !== 0 || reply.error) throw Error(reply.error || 'Worker did not exit cleanly')
            break
          }
          if (Date.now() >= end) throw Error('Worker exit not confirmed')
          await sleep(80,undefined,{signal})
        }
      } catch (err) {
        try {
          const current = get(address,saved)
          if (terminalMatches(t,current) && current.state === 'live') run('kill',address,'--json')
        } catch { /* The launcher will also stop its private manager. */ }
        throw err
      } finally {
        if (stopScreen) await stopScreen()
      }
      signal.throwIfAborted()
      confirm(bins[kind])
      if (!reply.session || (session && reply.session !== session)) throw Error('Worker session changed')
      const usage = measureExec(member,session,reply,kind)
      return {session:reply.session,text:reply.text,...(usage && {usage})}
    }),
  }
}
