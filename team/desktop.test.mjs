import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import {profile,receipt} from './desktop.mjs'
import {inject} from './desktop/index.js'
import {outcome,settle,cancellationPath} from './desktop-outcome.mjs'

const desktop = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'

test('packaged login provider rejects migration and every mutation before any write', {
  skip: !existsSync(desktop)
}, t => {
  const root = mkdtempSync('/private/tmp/bridge-login-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, '.credentials.yaml')
  const data = 'SYNTHETIC_TEST: example\n'
  writeFileSync(file, data, {mode:0o600})
  const probe = `
    const assert = require('node:assert/strict')
    ;(async () => {
      const {default: Provider} = await import(${JSON.stringify(new URL('./desktop-login.mjs',import.meta.url).href)})
      const self = Object.create(Provider.prototype)
      self.spec = {filename:process.cwd()+'/.credentials.yaml'}
      await assert.rejects(self.loadInitial(), /read-only/)
      for (const name of ['set','unset','modifyRecord','deleteRecord','write','migrateFlatDocument']) {
        await assert.rejects(async () => self[name]('demo'), /read-only/)
      }
    })().catch(e => {console.error(e.message);process.exitCode=1})
  `
  const child=spawnSync(desktop,['-e',probe],{cwd:root,timeout:10000,encoding:'utf8',
    env:{ELECTRON_RUN_AS_NODE:'1',PATH:'/bin:/usr/bin',HOME:root,DSH_HOME:root,TMPDIR:root}})
  assert.equal(child.status,0,child.stderr)
  assert.equal(readFileSync(file,'utf8'),data)
})

test('desktop applies the selected model and effort within the same provider', () => {
  const models = { dsh: { model:'deepseek-v4-pro', effort:'high', source:'preference' } }
  const patch = profile({ documents:'/private/docs', login:'/existing', models })
  assert.deepEqual(patch.find(r=>r.id==='agent-default-model').config,
    {provider:'deepseek-account', model:'deepseek-v4-pro', reasoningEffort:'high'})
})

test('desktop loads RPC after its WebServer and skips setup in the private profile', () => {
  assert.ok(inject.includes('webServer') && inject.includes('connection'))
  const patch=profile({documents:'/private/documents',login:'/existing'})
  const row=id=>patch.find(item=>item.id===id)
  assert.deepEqual(row('ui-settings-account').config,{version:1,step:'done',completion:'skipped'})
  for (const id of ['credentials','ui-cua','cua-runtime']) assert.equal(row(id).disabled,true)
  assert.equal(row('agent-preset-registry').config.default,'bridge')
  assert.equal(row('llm-deepseek').disabled,true)
  assert.deepEqual(row('llm-deepseek-account').config.retryPolicy,
    {mode:'normal',maxRetries:2,retryableCodes:['TRANSPORT']})
  assert.equal(row('agent-default-model').config.provider,'deepseek-account')
  assert.equal(row('workspace-controller').config.documentsDirectory,'/private/documents')
  assert.deepEqual(patch.at(-1).insert[0].config,{dshHome:'/existing',watch:false})
})

test('the original turn and a single recorded goal must agree before checking the file', t => {
  const root=mkdtempSync('/private/tmp/bridge-receipt-')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const write=(name,data)=>writeFileSync(join(root,name),JSON.stringify(data))
  write('turn.json',{sessionId:'original',type:'final',reason:{kind:'completed'}})
  write('bound-session.json',{sessionId:'original'})
  for(const [sessionId,goal] of [['other','test'],['original',' ']]) {
    write('goal.json',{sessionId,goal})
    assert.throws(()=>receipt({root}),/Goal does not match the original chat/)
  }
  write('goal.json',{sessionId:'original',goal:'test'})
  write('events.jsonl',{type:'mounted',session:'original'})
  assert.throws(()=>receipt({root}),/Could not verify a single user goal/)
})

test('the first desktop decision wins, including a stop during final verification',async t=>{
  const {finishDesktop}=await import('./desktop.mjs')
  for (const stage of ['stop','hc','receipt','metadata','success']) {
    const root=mkdtempSync('/private/tmp/bridge-finish-')
    t.after(()=>rmSync(root,{recursive:true,force:true}))
    const result={sessionId:'original',artifact:join(root,'delivery.txt')}
    const stop={message:'Native stop'}
    const fail=()=>{throw Error('private error')}
    const winner=await finishDesktop({root},{
      checkLive(){},
      stopManager:stage==='hc' ? fail : async()=>{},
      verify:stage==='receipt' ? fail : ()=>result,
      unchanged(){
        if (stage==='stop') settle(root,stop)
        return stage!=='metadata'
      },
    })
    assert.deepEqual(outcome(root),winner)
    if (stage==='success') assert.deepEqual(winner,{complete:result})
    else if (stage==='stop') assert.deepEqual(winner,stop)
    else {
      assert.match(winner.message,{hc:/hc/,receipt:/Delivery verification/,metadata:/usual settings/}[stage])
      assert.match(winner.message,/restart/)
      assert.doesNotMatch(winner.message,/private error/)
    }
    assert.deepEqual(settle(root,stop),winner)
    assert.deepEqual(settle(root,{complete:result}),winner)
    assert.deepEqual(readdirSync(join(root,'terminal')),[stage==='success'?'complete.json':'cancelled'])
    assert.deepEqual(readdirSync(root),['terminal'])
    assert.equal(existsSync(cancellationPath({root,desktop:true})),stage!=='success')
    assert.equal(cancellationPath({root}),join(root,'cancelled'))
  }
  const root=mkdtempSync('/private/tmp/bridge-publish-')
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const decisions=[{message:'Stopped'},{complete:{sessionId:'original'}}]
  const workers=decisions.map(value=>new Worker(`
    const {parentPort,workerData}=require('node:worker_threads')
    import(workerData.url).then(({settle})=>{
      parentPort.once('message',()=>parentPort.postMessage(settle(workerData.root,workerData.value)))
      parentPort.postMessage('ready')
    })
  `,{eval:true,workerData:{root,value,url:new URL('./desktop-outcome.mjs',import.meta.url).href}}))
  t.after(()=>Promise.all(workers.map(worker=>worker.terminate())))
  await Promise.all(workers.map(worker=>once(worker,'message')))
  const results=workers.map(worker=>once(worker,'message'))
  for(const worker of workers) worker.postMessage('publish')
  const [[first],[second]]=await Promise.all(results)
  assert.deepEqual(first,second)
  assert.deepEqual(first,outcome(root))
  assert.deepEqual(first,decisions[first.complete?1:0])
  assert.deepEqual(readdirSync(root),['terminal'])
  assert.equal(readdirSync(join(root,'terminal')).length,1)
})
