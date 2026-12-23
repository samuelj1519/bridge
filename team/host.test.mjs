import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync,rmSync,existsSync,readFileSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {setTimeout as delay} from 'node:timers/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pin,confirm,checkArtifact,verifyFinish,terminalMatches} from './host.mjs'
import {runCli} from './cli.mjs'

function fixture(t, body) {
  const root=mkdtempSync(join(tmpdir(),'bridge-check-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const path=join(root,'check')
  writeFileSync(path,'#!/bin/sh\n'+body,{mode:0o700})
  return pin(path)
}
test('only the trusted program receives artifact bytes, never shell syntax', async t=>{
  const checker=fixture(t,'/bin/cat')
  assert.deepEqual(await checkArtifact(checker,'$(nope)',new AbortController().signal),{ok:true,output:'$(nope)'})
  writeFileSync(checker.path,'other')
  assert.throws(()=>confirm(checker),/binary changed/)
})
test('business rejection is distinct from a broken, stopped or hung checker', async t=>{
  const run=(code,signal,ms)=>checkArtifact(fixture(t,code),'',signal,ms)
  const live=new AbortController().signal
  assert.equal((await run('exit 1',live)).ok,false)
  await assert.rejects(run('exit 2',live))
  await assert.rejects(run('exit 0',AbortSignal.abort()))
  await assert.rejects(run('exec /bin/sleep 2',live,40))
  await assert.rejects(run('printf "%5000s" x',live))
})

for (const kind of ['checker','cli']) {
  for (const mode of ['abort','timeout','early exit','early exit with closed pipes']) {
    test(`${kind} cleans up only its own process group on ${mode}`, async t=>{
      const cwd=mkdtempSync(join(tmpdir(),'bridge-group-'))
      t.after(()=>rmSync(cwd,{recursive:true,force:true}))
      const bin=join(cwd,'wrapper')
      const file=join(cwd,'pids')
      const control=spawn('/bin/sleep',['8'],{stdio:'ignore'})
      t.after(()=>control.kill())
      writeFileSync(bin,`#!${process.execPath}
const child=require('node:child_process').spawn('/bin/sleep',['5'],{stdio:'${mode.endsWith('closed pipes')?'ignore':'inherit'}'})
require('node:fs').writeFileSync('pids',JSON.stringify([process.pid,child.pid]))
if (${mode.startsWith('early exit')}) process.exit(0)
`,{mode:0o700})
      const controller=new AbortController()
      const ms=mode==='timeout' ? 500 : 3000
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(ms+1000)])
      const result=kind==='cli'
        ? runCli({kind:'codex',bin,cwd,prompt:'test',session:null,env:{},
            signal:AbortSignal.any([signal,AbortSignal.timeout(ms)])})
        : checkArtifact(pin(bin),'',signal,ms)
      const rejected=mode.startsWith('early exit')
        ? assert.rejects(result,/child left running processes/)
        : assert.rejects(result)
      if(mode==='abort') {
        while (!existsSync(file)) {
          signal.throwIfAborted()
          await delay(10)
        }
        controller.abort()
      }
      await rejected
      for(const pid of JSON.parse(readFileSync(file,'utf8'))) {
        assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
      }
      assert.equal(process.kill(control.pid,0),true)
    })
  }
}
test('wrong instance or substituted terminal not accepted',()=>{
  const current={pid:112,created_ms:132,address:'t1',cwd:'/copy'}
  assert.equal(terminalMatches(current,current),true)
  for(const [key,value] of Object.entries({pid:32,created_ms:22,address:'t2',cwd:'/another'}))
    assert.equal(terminalMatches(current,{...current,[key]:value}),false)
})
test('one real user message, one complete turn, explicit delivery and matching DSH exit',()=>{
  const events=[{type:'mounted'},{type:'input',source:'user'},{type:'input',source:'runtime-context'},
    {type:'result',ok:true,delivered:true},{type:'turn',reason:'completed'}].map(e=>({...e,session:'a'}))
  const final={type:'final',reason:{kind:'completed'},sessionId:'a'}
  assert.doesNotThrow(()=>verifyFinish(events,final))
  for (const bad of [events.slice(1),events.slice(0,-1),events.filter(e=>!e.delivered),events.concat(events[1])]) assert.throws(()=>verifyFinish(bad,final))
  assert.throws(()=>verifyFinish(events,{...final,sessionId:'b'}))
})

test('only exact same approval and delivery data can seal a run', async t=>{
  const {verifyDelivery}=await import('./host.mjs')
  const root=mkdtempSync(join(tmpdir(),'bridge-evidence-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const workId='w1', members={a:'codex',b:'agy'}
  const config={workId,members,goal:'g',source:'s',root}
  const events=[{type:'result',id:'d',version:1,ok:true,delivered:true,workId}]
  const rows=[
    {type:'work',goal:'g',source:'s',members},
    {type:'response',id:'a',member:'a',session:'a'},
    {type:'check',op:'author',id:'a',member:'a',version:1,ok:true},
    {type:'result',id:'a',version:1,ok:true,kind:'proposal',text:'example'},
    {type:'response',id:'b',member:'b',session:'b'},
    {type:'check',op:'review',id:'b',member:'b',version:1,ok:true},
    {type:'result',id:'b',version:1,ok:true,kind:'pass'},
    {type:'request',op:'deliver',id:'d',version:1,requirements:[],draftSeq:0},
    {type:'result',id:'d',version:1,ok:true,selfPassed:true,reviewPassed:true,delivered:true}
  ]
  const persist=()=>writeFileSync(join(root,'work.jsonl'),rows.map(e=>JSON.stringify(e)).join('\n'))
  persist()
  for (const name of ['delivery.txt','v1.txt']) writeFileSync(join(root,name),'example')
  assert.equal(verifyDelivery(config,events).version,1)
  rows.at(-2).draftSeq=1
  persist()
  assert.throws(()=>verifyDelivery(config,events),/Assignment requirements/)
  rows.at(-2).draftSeq=0
  persist()
  assert.throws(()=>verifyDelivery(config,[{...events[0],workId:'other'}]))
  rows[5].version=0
  persist()
  assert.throws(()=>verifyDelivery(config,events))
  rows[5].version=1
  persist()
  writeFileSync(join(root,'delivery.txt'),'other')
  assert.throws(()=>verifyDelivery(config,events))
})
