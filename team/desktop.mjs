import {execFileSync, spawn, spawnSync} from 'node:child_process'
import {existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, openSync, closeSync, symlinkSync} from 'node:fs'
import {basename, join, resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'
import {parseArgs} from 'node:util'
import {prepare} from './setup.mjs'
import {dshModel} from './models.mjs'
import {manager, publish} from './hc.mjs'
import {confirm, verifyDelivery, verifyFinish} from './host.mjs'
import {outcome, reasons, settle} from './desktop-outcome.mjs'
import {verifySteering} from './desktop/steering.js'

const app = '/Applications/DeepSeek Harness.app'
const read = file => JSON.parse(readFileSync(file,'utf8'))

function defaultApp() {
  const script='ObjC.import("AppKit"); ObjC.unwrap($.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("dsh://")).path)'
  return execFileSync('/usr/bin/osascript',['-l','JavaScript','-e',script],
    {encoding:'utf8',timeout:6000}).trim()
}

function idle() {
  const status=spawnSync('/usr/bin/pgrep',['-x','DeepSeek Harness'],{encoding:'utf8',timeout:5000})
  if (status.status!==1 || status.stderr) throw Error('Could not confirm DSH has exited. Quit the original desktop first.')
  if (defaultApp()!==app) throw Error('Launch cancelled to preserve the current dsh:// handler')
}

function identity(path) {
  const s=lstatSync(path,{bigint:true,throwIfNoEntry:false})
  if (!s) return null
  return [s.dev,s.ino,s.mode,s.size,s.mtimeNs,s.ctimeNs,s.isSymbolicLink()?readlinkSync(path):''].join('/')
}

function daily({home,login}) {
  const paths=[join(login,'.credentials.yaml'),join(login,'cordis.patch.yml'),
    ...['package.json','cordis.patch.yml'].map(file=>join(login,'profiles/desktop',file)),
    ...[join(home,'.local/bin'),join(login,'bin'),'/usr/local/bin','/opt/homebrew/bin',join(home,'bin')].map(dir=>join(dir,'dsh'))]
  return JSON.stringify(paths.map(identity))
}

export function profile(config) {
  return [
    {id:'credentials',disabled:true},
    {id:'ui-settings-account',config:{version:1,step:'done',completion:'skipped'}},
    {id:'ui-conversation',config:{busyEnter:'steer'}},
    {id:'agent-preset-registry',config:{default:'bridge'}},
    {id:'workspace-controller',config:{documentsDirectory:config.documents}},
    {id:'agent-default-model',config:dshModel(config)},
    {id:'llm-deepseek-account',config:{retryPolicy:{mode:'normal',maxRetries:2,retryableCodes:['TRANSPORT']}}},
    ...['ui-cua','cua-runtime','llm-deepseek','llm-pi-ai','session-title-llm','session-telemetry-otel'].map(id=>({id,disabled:true})),
    {insert:[
      {id:'bridge-readonly-account',name:join(import.meta.dirname,'desktop-login.mjs'),config:{dshHome:config.login,watch:false}},
      {id:'preset-bridge',name:'@deepseek-ai/dsh-agent-preset',config:{id:'bridge',name:'Bridge',plugins:[]}},
      {id:'bridge-team-desktop',name:'bridge-team-desktop'}
    ]}
  ]
}

function configure(source,check,native,compact) {
  const config=prepare({source,check,native,compact,members:'codex,agy',goal:''})
  const {root,login}=config
  if (!existsSync(join(login,'.credentials.yaml'))) throw Error('Confirm you are signed in to the original DSH client first')
  const documents=join(root,'documents')
  Object.assign(config,{desktop:true,launcher:process.pid,sourceName:basename(source),documents,electron:join(root,'electron'),
    workspace:join(documents,'deepseek-harness','default-workspace')})
  const dir=join(root,'leader/dsh/profiles/desktop')
  for (const folder of [join(dir,'node_modules'),config.electron,config.workspace,join(root,'tmp'),join(root,'cache')])
    mkdirSync(folder,{recursive:true,mode:0o700})
  symlinkSync(join(import.meta.dirname,'desktop'),join(dir,'node_modules','bridge-team-desktop'))
  publish(join(root,'run.json'),config)
  publish(join(dir,'cordis.patch.yml'),profile(config))
  return config
}

function launch(config,automation) {
  const {root,electron,bins}=config
  const home=join(root,'leader')
  const env={HOME:home,DSH_HOME:join(home,'dsh'),TMPDIR:join(root,'tmp'),XDG_CACHE_HOME:join(root,'cache'),
    BRIDGE_RUN_DIR:root,LANG:'en_US.UTF-8',SHELL:'/bin/sh',PATH:'/usr/bin:/bin:/usr/sbin:/sbin',
    DSH_TELEMETRY_MODE:'OFF'}
  const args=['--user-data-dir='+electron,'--disable-background-networking','--disable-component-update','--no-first-run']
  if (automation) args.push('--remote-debugging-pipe')
  const fd=openSync(join(root,'desktop.log'),'wx',0o600)
  try {
    return spawn(confirm(bins.desktop),args,{env,cwd:home,
      stdio:automation?['ignore',fd,fd,'pipe','pipe']:['ignore',fd,fd]})
  } finally {closeSync(fd)}
}

const alive=child=>child?.pid && child.exitCode===null && child.signalCode===null
async function quit(child) {
  if (!alive(child)) return
  child.kill('SIGTERM')
  for (let i=0;i<60 && alive(child);i++) await sleep(100)
  if (alive(child)) {
    child.kill('SIGKILL')
    throw Error('The dedicated desktop did not exit cleanly')
  }
}

export function receipt(config) {
  const {root,workId}=config
  const final=read(join(root,'turn.json'))
  const {sessionId}=read(join(root,'bound-session.json'))
  const submitted=read(join(root,'goal.json'))
  if (!submitted.goal?.trim() || submitted.sessionId!==sessionId || final.sessionId!==sessionId)
    throw Error('Goal does not match the original chat')
  const events=readFileSync(join(root,'events.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
  verifyFinish(events,final)
  verifySteering(events,readFileSync(join(root,'work.jsonl'),'utf8').trim().split('\n').map(JSON.parse))
  const verified=verifyDelivery({...config,goal:submitted.goal},events)
  for (const program of [...Object.values(config.bins),config.checker]) confirm(program)
  return {workId,sessionId,artifact:join(root,'delivery.txt'),verified}
}

export async function finishDesktop(config,{checkLive,stopManager,unchanged,verify=receipt}) {
  let message=reasons.hc
  try {
    await stopManager()
    checkLive()
    message=reasons.receipt
    const complete=verify(config)
    message=reasons.metadata
    if (!unchanged()) return settle(config.root,{message})
    checkLive()
    return settle(config.root,{complete})
  } catch {
    return settle(config.root,{message})
  }
}

export async function runDesktop({source,check,prepareOnly=false,native=false,compact=false},observe) {
  idle()
  const config=configure(source,check,native,compact)
  const {root,expires}=config
  const before=daily(config)
  const hc=manager(config)
  const file=name=>join(root,name)
  let child, exited, observation, failure, started=false, interrupted=false
  const cancel=(message=reasons.stopped)=>settle(root,{message})
  function interrupt() {
    interrupted=true
    cancel()
  }
  const signals=['SIGINT','SIGTERM','SIGHUP']
  for (const signal of signals) process.on(signal,interrupt)
  function checkLive() {
    const decision=outcome(root)
    if (decision?.message) throw Error(decision.message)
    if (failure || !alive(child)) throw Error(cancel(reasons.offline).message)
    if (Date.now()>=expires) throw Error(cancel(reasons.expired).message)
  }
  async function stopManager() {
    if (!started) return
    started=false
    await hc.stop()
  }
  try {
    await hc.start()
    started=true
    if (interrupted) throw Error('Launch cancelled')
    child=launch(config,Boolean(observe))
    exited=new Promise(resolve=>{
      child.once('error',err=>{failure=err;resolve()})
      child.once('exit',resolve)
    })
    if (observe) observation=Promise.resolve(observe({child,config})).catch(err=>{failure=err;cancel(reasons.observer)})
    if (prepareOnly && observation) {
      await observation
      if (failure) throw failure
      if (existsSync(file('goal.json')) || !existsSync(file('bound-session.json'))) throw Error('Empty session preflight failed')
      return root
    }
    try {
      while (!existsSync(file('turn.json'))) {
        checkLive()
        await sleep(100)
      }
      checkLive()
      const result=await finishDesktop(config,{checkLive,stopManager,unchanged:()=>daily(config)===before})
      if (!result.complete) throw Error(result.message)
      console.log('Verified file',result.complete.artifact)
    } catch (error) {
      cancel()
      failure ??= error
    }
    await stopManager()
    if (observation) {
      await observation
    } else {
      if (failure) console.error(failure.message)
      while (!interrupted && alive(child)) await sleep(200)
    }
  } finally {
    cancel()
    let cleanupError
    try {await stopManager()} catch (err) {cleanupError=err}
    try {await quit(child)} catch (err) {cleanupError ??= err}
    for (const signal of signals) process.removeListener(signal,interrupt)
    if (exited) await exited
    const isolation={dailyUnchanged:before===daily(config),protocolUnchanged:defaultApp()===app,
      noSocket:!existsSync(file('host/hc.sock')),lockReleased:!identity(join(config.electron,'SingletonLock')),
      exited:!alive(child)}
    publish(file('isolation.json'),isolation)
    if (cleanupError) throw cleanupError
    if (Object.values(isolation).includes(false)) throw Error('Isolated environment failed exit checks')
  }
  if (failure) throw failure
  return root
}

async function main() {
  const {values}=parseArgs({options:{source:{type:'string'},check:{type:'string'},compact:{type:'boolean'},native:{type:'boolean'},help:{type:'boolean'}}})
  if (values.help || !values.source || !values.check) {
    console.log('node team/desktop.mjs --source SOURCE_FILE --check /absolute/path/to/checker [--native] [--compact]')
    console.log('--compact Shorten assignments while preserving the source, current draft and all checks.')
    console.log('--native Let Codex trust a new empty private directory for this run, use existing logins and open an isolated Herdr split view.')
    if (!values.help) process.exitCode=1
    return
  }
  await runDesktop(values)
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)
  main().catch(error=>{console.error('Dedicated desktop',error.message);process.exitCode=1})
