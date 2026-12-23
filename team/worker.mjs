import {readFileSync,existsSync} from 'node:fs'
import {basename,dirname,join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {runCli} from './cli.mjs'
import {workerPolicy} from './models.mjs'
import {confirm} from './host.mjs'
import {launcherAlive,publish} from './hc.mjs'
import {cancellationPath} from './desktop-outcome.mjs'
import {parseReply} from './work.mjs'
import {terminalLine} from './screen.mjs'

process.umask(0o077)
let visible=false
process.stdout.on('error',()=>{ visible=false })
function show(label,text) {
  if (!visible) return
  try { process.stdout.write(terminalLine(label,text)) } catch { visible=false }
}

async function run() {
  const dir=process.argv[2]
  const root=dirname(dirname(dir))
  const read = path => JSON.parse(readFileSync(path,'utf8'))
  const config=read(join(root,'run.json'))
  visible=config.desktop===true
  const request=join(dir,'request.json')
  const stop=new AbortController()
  for (const name of ['SIGHUP','SIGTERM','SIGINT']) process.once(name,()=>stop.abort())
  const cancelled=cancellationPath(config)
  const checkStop=()=>{ if (!launcherAlive(config) || existsSync(cancelled)) stop.abort() }
  const monitor=setInterval(checkStop,60).unref()
  const until=Date.now()+10000
  while (!existsSync(request) && Date.now()<until) await sleep(30,undefined,{signal:stop.signal})
  const {token,id,member,kind,op,task,session,prompt,pid,workId} = read(request)
  if (pid!==process.pid || workId!==config.workId || token!==basename(dir) ||
      config.members[member]!==kind || process.cwd()!==join(root,'members',member)) throw Error('Work identity mismatch')
  const result={token,id,member,pid,workId}
  try {
    const {home,user,bins}=config
    const env={HOME:home,USER:user,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',SHELL:'/bin/sh',LANG:'en_US.UTF-8',TMPDIR:dir}
    const signal=AbortSignal.any([stop.signal,AbortSignal.timeout(Math.max(1,Math.min(120000,config.expires-Date.now())))])
    checkStop()
    if (config.expires<=Date.now()) throw Error('Work expired')
    show('Start',kind==='codex'?'Codex CLI':'agy')
    if (typeof task==='string') show('Task',task)
    const onProgress=visible ? text=>show('Progress',text) : undefined
    if (kind==='agy') env.AGY_CLI_DISABLE_AUTO_UPDATE='true'
    const value=await runCli({kind,bin:confirm(bins[kind]),prompt,session,cwd:process.cwd(),env,signal,onProgress,
      policy:kind==='agy'?workerPolicy(home).policy:undefined,includeCumulative:true,choice:config.models?.[kind]})
    confirm(bins[kind])
    Object.assign(result,value)
    if (visible) {
      try {
        show('Output',parseReply(op,value.text).text)
        show('Done','CLI returned a reply')
      } catch { show('Error','Invalid reply format') }
    }
  } catch (err) {
    show('Error','Worker did not exit normally')
    result.error=String(err.message).slice(0,300)
    process.exitCode=1
  }
  clearInterval(monitor)
  publish(join(dir,'reply.json'),result)
}

await run().catch(()=>{
  show('Error','Could not verify the work log')
  process.exitCode=1
})
