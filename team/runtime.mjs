import {readFileSync,appendFileSync,writeFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {createWork} from './work.mjs'
import {checkArtifact} from './host.mjs'
import {manager} from './hc.mjs'
import {cancellationPath} from './desktop-outcome.mjs'

export function recorder({root,workId}) {
  return event=>appendFileSync(join(root,'events.jsonl'),JSON.stringify({...event,workId,at:Date.now()})+'\n',{mode:0o600})
}

export function openRun(config = JSON.parse(readFileSync(join(process.env.BRIDGE_RUN_DIR,'run.json'),'utf8'))) {
  const root=process.env.BRIDGE_RUN_DIR
  const {workId,members,goal,source,checker,expires}=config
  if (root!==config.root || expires<=Date.now()) throw Error('Invalid run')
  writeFileSync(join(root,'bound'),workId,{flag:'wx',mode:0o600})
  const record = recorder(config)
  const stop=new AbortController()
  const signal=AbortSignal.any([AbortSignal.timeout(expires-Date.now()),stop.signal])
  const cancelled=cancellationPath(config)
  const checkStop=()=>{ if (existsSync(cancelled)) stop.abort() }
  const monitor=setInterval(checkStop,60).unref()
  signal.addEventListener('abort',()=>clearInterval(monitor),{once:true})
  checkStop()
  const hc=manager(config)
  const work=createWork({root,goal,source,members,compact:config.compact,native:config.native,
    dispatch: job=>hc.dispatch({...job,signal:AbortSignal.any([signal,job.signal,AbortSignal.timeout(135000)])}),
    check:(text,stop)=>checkArtifact(checker,text,AbortSignal.any([signal,stop]))})
  return {work,members,record,signal}
}
