import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { manager, publish } from '../hc.mjs'
import { cancellationPath } from '../desktop-outcome.mjs'
import { promptFor, verifyRequirements } from '../work.mjs'
import { listen } from './link.mjs'
import { herdr } from './herdr.mjs'
import { openTerminal, runTurn, verifyTeam } from './terminal.mjs'
import { prepareCodex } from './codex.mjs'
import { prepareAgy } from './agy.mjs'
import { workerPolicy } from '../models.mjs'

function boundaries(home,dir) {
  const account = x => join(home,x)
  const {policy,files} = workerPolicy(home)
  files.push(...['settings','view','window','shared'].map(s=>account('.config/herdr-app/'+s+'.json')))
  const identity = () => JSON.stringify(files.map(path=>{
    const s = lstatSync(path,{throwIfNoEntry:false,bigint:true})
    return s && [s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs].join('/')
  }))
  const before = identity()
  const path = join(dir,'protect.sb')
  writeFileSync(path,policy,{flag:'wx',mode:0o600})
  return {restricted:['/usr/bin/sandbox-exec','-f',path],unchanged:()=>identity()===before}
}

const root = process.argv[2]
const config = JSON.parse(readFileSync(join(root,'run.json'),'utf8'))
const {workId,expires,launcher} = config
const info = lstatSync(root)
if (!process.send || !config.native || !config.desktop || process.ppid !== launcher ||
    info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700 || realpathSync(root)!==root ||
    !info.isDirectory() || config.root!==root) throw Error('Could not verify the launcher for this run')

process.umask(0o077)
const owner = manager(config)
const hc = owner.nativeControl()
const dir = join(root,'native')
mkdirSync(dir)
const {restricted,unchanged} = boundaries(config.home,dir)
const env = {
  HOME:join(dir,'client'), CFFIXED_USER_HOME:join(dir,'client'), TMPDIR:join(dir,'tmp'),
  USER:config.user, PATH:'/usr/bin:/bin:/usr/sbin:/sbin', SHELL:'/bin/sh',
  LANG:'en_US.UTF-8', TERM:'xterm-256color', COLORTERM:'truecolor'
}
mkdirSync(env.HOME)
mkdirSync(env.TMPDIR)
const viewer = herdr(config,dir,hc)
const adapters = {}, terminals = {}
const life = new AbortController()
const {signal} = life
const stop = () => life.abort()
const cancelled = cancellationPath(config)
let requested = false, failed = false, closeListener, stage = 'startup'
const journal = () => readFileSync(join(root,'work.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
const seen = new Set()

function checkAlive() {
  if (!process.connected || process.ppid!==launcher || Date.now()>=expires || existsSync(cancelled)) stop()
}

async function dispatch(job, current) {
  checkAlive()
  current.throwIfAborted()
  const {member,id,op,session,task,prompt} = job
  const rows = journal()
  verifyRequirements(rows)
  const last = rows.at(-1)
  if (failed || !Object.hasOwn(terminals,member) || seen.has(id) || seen.size>=10 ||
      last.type!=='request' || last.id!==id || last.member!==member || op!==last.op ||
      session!==last.session || task!==last.task || !unchanged()) throw Error('Assignment log or runtime environment mismatch')
  const previous = last.version ? readFileSync(join(root,'v'+last.version+'.txt'),'utf8') : null
  if (prompt !== promptFor(last,rows[0].goal,config.source,previous,config.input?'Codex Desktop':'DSH',config.compact))
    throw Error('Assignment text mismatch')
  seen.add(id)
  try {
    for (const terminal of Object.values(terminals)) terminal.inspect()
    const reply = await runTurn({config, job, terminal:terminals[member], adapter:adapters[member], signal:current})
    if (reply.rejected) failed = true
    return reply
  } catch (error) {
    console.error('Native assignments stopped',member,safeReason(error))
    failed = !existsSync(cancelled)
    stop()
    throw error
  }
}

function safeReason(error) {
  if (error instanceof SyntaxError) return 'Invalid structured reply'
  if (error.code === 'ETIMEDOUT') return 'Local command timed out without a retry'
  const reason = error.message?.split('\n')[0] ?? ''
  return /^[\u4e00-\u9fffA-Za-z0-9\uff0c\u3002\u3001 ]{1,85}$/.test(reason) ? reason : 'Check local programs, sign-in and receipts'
}

process.once('disconnect',stop)
process.once('message',message=>{ if (message?.stop) { requested = true; stop() } })
for (const s of ['SIGHUP','SIGINT','SIGTERM']) process.on(s,stop)
const monitor = setInterval(checkAlive,100)
const cleanup = {}
async function release(name,fn) {
  try {
    await fn()
    cleanup[name] = true
  } catch {
    cleanup[name] = false
    console.error('Could not confirm resource cleanup',name)
  }
}
try {
  const startup = AbortSignal.any([signal,AbortSignal.timeout(70000)])
  stage = 'Herdr'
  await viewer.open(startup)
  for (const [member,prepare] of Object.entries({codex:prepareCodex,agy:prepareAgy})) {
    stage = member
    const cwd = join(root,'members',member)
    const adapter = adapters[member] = await prepare({config,dir,cwd,env,restricted,signal})
    startup.throwIfAborted()
    terminals[member] = openTerminal(hc,member,cwd,adapter.argv)
  }
  const bound = {}
  for (const [member,terminal] of Object.entries(terminals)) {
    stage = member+' readiness'
    await terminal.wait(startup)
    await adapters[member].bind()
    const {pid,address,created_ms,keep} = terminal.inspect()
    bound[member] = {pid,address,created:created_ms,keep}
  }
  stage = 'Herdr split view'
  const display = await viewer.show(terminals,startup)
  startup.throwIfAborted()
  if (!unchanged()) throw Error('User settings changed')
  publish(join(root,'native-ready.json'),{workId,display,bound})
  closeListener = await listen(config,dispatch,signal)
  checkAlive()
  signal.throwIfAborted()
  process.send({workId,state:'ready'})
  await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
} catch (error) {
  failed = true
  console.error('Native team is not ready',stage,safeReason(error))
} finally {
  stop()
  clearInterval(monitor)
  if (closeListener) await release('listener',closeListener)
  let verified = false
  if (requested && closeListener && !failed && !existsSync(cancelled)) {
    try {
      await verifyTeam(terminals,adapters)
      verified = true
    } catch (error) {
      failed = true
      console.error('Could not verify the original session before shutdown',safeReason(error))
    }
  }
  await release('herdr',()=>viewer.close())
  for (const [key,t] of Object.entries(terminals)) await release(key,()=>t.close())
  for (const [key,a] of Object.entries(adapters)) await release(key+'Service',()=>a.close())
  if (!process.connected || process.ppid !== launcher) await release('orphanHc',()=>owner.stop())
  await release('temporary',()=>rmSync(dir,{recursive:true}))
  cleanup.preferences = unchanged()
  const stopped = existsSync(cancelled)
  publish(join(root,'native-closed.json'),{workId,cleanup,dispatches:seen.size,failed,stopped,verified})
  if (!Object.values(cleanup).every(Boolean)) process.exitCode=1
  else if (process.connected) process.send({workId,state:'closed',verified})
  if (process.connected) process.disconnect()
}
