import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {pin} from './host.mjs'
import {manager,publish} from './hc.mjs'

// The command uses a fresh hc, local fake Codex output and no user profiles or model.
test('live hc binds replies to their original worker, rejects cancellation and shuts down',
  {skip: !process.env.BRIDGE_TEST_HC},async t=>{
    const root=mkdtempSync('/private/tmp/bhc-')
    t.after(()=>rmSync(root,{recursive:true,force:true}))
    for (const name of ['jobs','members','members/main']) mkdirSync(join(root,name))
    const program=join(root,'sim')
    const session=randomUUID()
    writeFileSync(program,`#!${process.execPath}
const fs = require('node:fs')
const text = fs.readFileSync(0,'utf8')
if (text === 'hold') {
  fs.writeFileSync('holding', String(process.pid))
  setTimeout(()=>process.exit(1),6000)
} else {
  const usage = process.argv.includes('resume')
    ? {input_tokens:37500,cached_input_tokens:17100,output_tokens:40}
    : {input_tokens:18000,cached_input_tokens:0,output_tokens:13}
  for (const e of [{type:'thread.started',thread_id:'${session}'},{type:'turn.started'},
    {type:'item.completed',item:{type:'agent_message',phase:'final_answer',text}},{type:'turn.completed',usage}])
    console.log(JSON.stringify(e))
}
`,{mode:0o700})
    const config={root,workId:randomUUID(),members:{main:'codex'},expires:Date.now()+30000,home:root,user:'test',
      bins:{hc:pin(process.env.BRIDGE_TEST_HC),node:pin(process.execPath),codex:pin(program)}}
    publish(join(root,'run.json'),config)
    const hc=manager(config)
    await hc.start()
    const jobs=()=>readdirSync(join(root,'jobs'))
    try {
      const job={id:randomUUID(),member:'main',session:null,prompt:randomUUID(),signal:AbortSignal.timeout(7000)}
      await assert.rejects(hc.dispatch({...job,signal:AbortSignal.abort()}))
      assert.equal(jobs().length,0)
      const r=await hc.dispatch(job)
      assert.equal(r.session,session)
      assert.equal(r.text,job.prompt)
      assert.deepEqual(r.usage,{input:18000,cached:0,uncached:18000,output:13,total:18013})
      const next=await hc.dispatch({...job,id:randomUUID(),session,prompt:'repair'})
      assert.deepEqual(next.usage,{input:19500,cached:17100,uncached:2400,output:27,total:19527})
      const ac=new AbortController()
      const file=join(root,'members/main/holding')
      const halted=assert.rejects(hc.dispatch({...job,id:randomUUID(),session,prompt:'hold',
        signal:AbortSignal.any([ac.signal,AbortSignal.timeout(5500)])}))
      for(let i=0;i<60 && !existsSync(file);i++) await sleep(50)
      ac.abort()
      await halted
      assert.ok(existsSync(file))
      const pid=Number(readFileSync(file,'utf8'))
      assert.equal(jobs().length,3)
      for(let i=0;i<25;i++){
        try {process.kill(pid,0)} catch {break}
        await sleep(60)
      }
      assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
    } finally {await hc.stop()}
  })

test('startup failure after launch reclaims only the new hc instance',
  {skip: !process.env.BRIDGE_TEST_HC},async t=>{
    const root=mkdtempSync('/private/tmp/bhc-')
    t.after(()=>rmSync(root,{recursive:true,force:true}))
    const program=join(root,'proxy')
    writeFileSync(program,`#!${process.execPath}
const fs = require('node:fs')
const args=process.argv.slice(2)
const out = require('node:child_process').execFileSync(${JSON.stringify(process.env.BRIDGE_TEST_HC)}, args)
if (args[1]==='start') fs.writeFileSync('owner.json.part', String(JSON.parse(out).pid))
process.stdout.write(out)
`,{mode:0o700})
    const hc=manager({root,workId:randomUUID(),bins:{hc:pin(program)}})
    await assert.rejects(hc.start(),{code:'EEXIST'})
    const pid=Number(readFileSync(join(root,'host','owner.json.part'),'utf8'))
    assert.ok(pid>1)
    assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
    assert.equal(existsSync(join(root,'host','hc.sock')),false)
  })
