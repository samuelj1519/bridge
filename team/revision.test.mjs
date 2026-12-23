import assert from 'node:assert/strict'
import {test} from 'node:test'
import {randomUUID, createHash} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {spawnSync} from 'node:child_process'
import {steering,guideEvidence,verifySteering} from './desktop/steering.js'
import {createWork} from './work.mjs'
import {readBoard} from './board.mjs'
import {verifyLedger,verifyRefundChange} from './examples/verify-ledger.mjs'

function fixture(t, compact) {
  const root=mkdtempSync(join(tmpdir(),'bridge-revision-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const config={root,members:{codex:'codex',agy:'agy'},sourceName:'Table',goal:'Check two tables',source:'A,B',workId:randomUUID()}
  const prompts=[], events=[], session=randomUUID()
  const work=createWork({...config,compact,check:async()=>({ok:true,output:'Valid format'}),
    dispatch:async job=>{
      prompts.push(job.prompt)
      const kind=job.op==='author'?'proposal':'pass'
      return {session:job.session??randomUUID(),text:JSON.stringify({kind,text:'Check results'})}
    }})
  const record=e=>events.push({...e,session,workId:config.workId})
  const controls=steering({id:'user',rpcId:'initial'},config.members,record)
  record({type:'mounted'})
  record({type:'model-request',seen:0})
  function admit(goal){
    const item={goal,id:randomUUID(),rpcId:randomUUID()}
    assert.ok(controls.splice({target:'next-step',start:0,inserted:[item]},x=>x))
    assert.ok(controls.splice({target:'next-step',start:0,inserted:[],removedCount:1},x=>x))
    assert.ok(controls.beforeStep([item]) && controls.receive(item))
  }
  async function call(op,fields={}){
    const id=randomUUID(),version=work.status().version
    const action={id,op,version,...(op==='deliver'?{}:{task:'Check'}),...fields}
    record({type:'call',op,id,version,...guideEvidence(action)})
    const result=await (controls.intercept(action,work.status(),work.revise)??work.act(action))
    record({type:'result',id,version:result.version,ok:result.ok,delivered:result.delivered})
    return result.ok
  }
  return {admit,call,prompts,events,board:()=>readBoard(config,{state:'running',guide:controls.view()}),
    rows:()=>readFileSync(join(root,'work.jsonl'),'utf8').trimEnd().split('\n').map(JSON.parse)}
}

const a='Outliers in table A:\nInvalid', b='Outliers in table B:\nInvalid'
const author={member:'codex'}, reviewer={member:'agy'}

test('Preserve matching values from different fields in follow-up replies and verify both assignments against the original calls',async t=>{
  for(const compact of [false,true]) for(const answer of [b,a+'\n'+b]){
    const f=fixture(t,compact)
    f.admit(a)
    assert.equal(await f.call('guide',{revise:true,requirement:a}),false)
    f.admit(b)
    assert.ok(await f.call('guide',{revise:true,requirement:answer,view:'all'}))
    assert.ok(await f.call('author',author))
    assert.ok(await f.call('review',reviewer))
    assert.ok(await f.call('deliver'))
    assert.equal(f.prompts.length,2)
    for(const prompt of f.prompts) assert.ok(prompt.includes(a+'\n'+b+'\n\n'))
    verifySteering(f.events,f.rows())
    const bad=[{seq:2,requirement:a+'\nOutliers in table B:'}]
    const digest=createHash('sha256').update(JSON.stringify(bad)).digest('hex')
    assert.throws(()=>verifySteering(f.events.map(e=>e.type==='guide'?{...e,digest}:e),
      f.rows().map(r=>r.requirements?.length?{...r,requirements:bad}:r)),/update/)
  }
})

test('Count a whole block once per batch and preserve identical text in a later update',async t=>{
  const f=fixture(t,false)
  f.admit(a)
  assert.equal(await f.call('guide',{revise:true,requirement:a}),false)
  f.admit(b)
  assert.equal(await f.call('guide',{revise:true,requirement:b}),false)
  assert.ok(await f.call('guide',{revise:true,requirement:a,view:'all'}))
  f.admit(a)
  assert.ok(await f.call('guide',{revise:true,requirement:a,view:'all'}))
  assert.ok(await f.call('author',author))
  assert.ok(await f.call('review',reviewer))
  assert.ok(await f.call('deliver'))
  const rows=f.rows()
  assert.deepEqual(rows.find(e=>e.type==='request').requirements,[{seq:2,requirement:a+'\n'+b},{seq:3,requirement:a}])
  verifySteering(f.events,rows)
})

test('Dropping identical lines cannot bring two oversized blocks under the limit',async t=>{
  const f=fixture(t,false)
  const common='€'.repeat(690)
  f.admit('A\n'+common)
  assert.equal(await f.call('guide',{revise:true,requirement:'A\n'+common}),false)
  f.admit('B\n'+common)
  assert.equal(await f.call('guide',{revise:true,view:'all',requirement:'B\n'+common}),false)
  assert.equal(await f.call('author',author),false)
  assert.equal(f.prompts.length,0)
})

test('Viewing keeps approval while a revision invalidates it immediately until the new draft passes review',async t=>{
  const f=fixture(t,false)
  assert.ok(await f.call('author',author))
  assert.ok(await f.call('review',reviewer))
  f.admit('Show results')
  assert.ok(await f.call('guide',{view:'checks',revise:false}))
  assert.equal(f.board().reviewPassed,true)
  f.admit(b)
  assert.ok(await f.call('guide',{view:'all',revise:true,requirement:b}))
  const board=f.board()
  assert.equal(board.selfPassed,false)
  assert.equal(board.reviewPassed,false)
  assert.equal(board.needsRevision,true)
  assert.equal(board.members[1].jobs[0].check.ok,true)
  assert.equal(await f.call('deliver'),false)
  assert.ok(await f.call('author',author))
  assert.ok(!f.board().needsRevision && !f.board().reviewPassed)
  assert.ok(await f.call('review',reviewer))
  assert.equal(f.board().reviewPassed,true)
})

test('Column rename preserves every byte outside the requested replacement',()=>{
  const dir=join(import.meta.dirname,'examples')
  const good=readFileSync(join(dir,'column.sql'),'utf8').replace('SELECT id FROM','SELECT id AS task_id FROM')
  assert.ok(good.endsWith('\n'))
  for(const input of [good,good.slice(0,-1),good+'\n',good.replace('\n','\r\n'),good.replace(':state',':s')]){
    const p=spawnSync(join(dir,'check-column'),[],{input})
    assert.equal(p.status,input===good?0:1)
  }
})

test('Pending refunds change A, voided refunds leave C unchanged and missing amounts stay blank',()=>{
  const source=readFileSync(join(import.meta.dirname,'examples/ledger.json'),'utf8')
  assert.ok(JSON.parse(source).platformEntries.some(e=>e.order==='C'&&e.status==='voided'&&e.kind==='refund'&&e.amount===15))
  const ok='order,platform,store\nB,0,\n'
  assert.deepEqual(verifyLedger(source,ok,true),[['B',0,null]])
  assert.throws(()=>verifyLedger(source,ok+'C,885,900\n',true),/pending refunds/)
})

test('Reject an expanded refund scope for either the author or reviewer even if the amounts happen to match',()=>{
  const change='also deduct pending refunds'
  verifyRefundChange(change,'Draft according to this request')
  verifyRefundChange('and deduct pending refunds too, then revise and review again.','Add pending refunds only. Do not include voided refunds')
  verifyRefundChange('Deduct pending refunds from the platform total','Recalculate independently. Do not count voided refunds')
  verifyRefundChange(change,'Count posted and pending refunds only. Exclude all refunds with status voided.')
  for(const wrong of ['Deduct refunds including voided ones','Include pending and voided refunds',
    'Deduct refunds regardless of status (including pending)',
    'Do not distinguish statuses when deducting refunds from the platform total. Deduct pending refunds too','Deduct every refund','Deduct voided refunds too','Deduct refunds of all statuses','Deduct refunds in full']){
    assert.throws(()=>verifyRefundChange(wrong,'Recalculate independently'),/refund scope/)
    assert.throws(()=>verifyRefundChange(change,wrong),/refund scope/)
  }
})

test('Restated pending blocks can use blank lines or new requirements as separators and send the accepted wording once',async t=>{
  for(const compact of [false,true]) for (const separator of ['\n','\n\n','\nAdd a title\n','\n\n  Another table\n\n']){
    const f=fixture(t,compact)
    const pad=separator==='\n\n'?'€'.repeat(375):''
    const first=a+pad, second=b+pad, answer=first+separator+second
    f.admit(first)
    assert.equal(await f.call('guide',{revise:true,requirement:first}),false)
    f.admit(second)
    assert.equal(await f.call('guide',{revise:true,view:'terminal',requirement:second}),false)
    assert.ok(await f.call('guide',{revise:true,view:'all',requirement:answer}))
    assert.ok(await f.call('author',author))
    assert.ok(await f.call('review',reviewer))
    assert.ok(await f.call('deliver'))
    const rows=f.rows()
    for(const prompt of f.prompts) assert.ok(prompt.includes('Active update #2\n'+answer+'\n\n'))
    assert.deepEqual(rows.find(row=>row.type==='request').requirements,[{seq:2,requirement:answer}])
    verifySteering(f.events,rows)
    const twice=[{seq:2,requirement:first+'\n'+second+'\n'+answer}]
    const digest=createHash('sha256').update(JSON.stringify(twice)).digest('hex')
    assert.throws(()=>verifySteering(f.events.map(e=>e.type==='guide'?{...e,digest}:e),
      rows.map(r=>r.requirements?.length?{...r,requirements:twice}:r)),/update/)
  }
})

test('Restatements preserve the order of updates and adjacent blocks may share a boundary line',async t=>{
  for(const [first,second,answer,expected] of [
    [a,b,b+'\n'+a,a+'\n'+b+'\n'+a],
    ['A\nB','B\nC','Note\nA\nB\nC','Note\nA\nB\nC'],
  ]){
    const f=fixture(t,false)
    for(const block of [first,second]){
      f.admit(block)
      assert.equal(await f.call('guide',{revise:true,requirement:block}),false)
    }
    assert.ok(await f.call('guide',{revise:true,view:'all',requirement:answer}))
    assert.ok(await f.call('author',author))
    assert.ok(await f.call('review',reviewer))
    assert.ok(await f.call('deliver'))
    assert.deepEqual(f.rows().find(r=>r.type==='requirements').requirements,[{seq:2,requirement:expected}])
    verifySteering(f.events,f.rows())
  }
})

test('LF and CRLF can separate restatements and overlapping lines while original text within blocks stays intact through delivery',async t=>{
  const x='Keep the original arguments',y='Keep the filters',z='Add sorting'
  const left='Outliers in table A:\r\nInvalid',right='Outliers in table B:\r\nInvalid'
  const cases=[
    [[x],x+'\r\n'+z],
    [[x+'\r\n'+y],y+'\r\n'+z,x+'\r\n'+y+'\r\n'+z],
    [[x+'\n'+y],y+'\r\n'+z,x+'\n'+y+'\r\n'+z],
    [[a,b],a+'\r\n\r\n'+b],
    [[left],a,left+'\n'+a],
    [[x+'\r'],z,x+'\r\r\n'+z],
  ]
  for(const size of [0,490]){
    const blocks=[left,right].map(s=>s+'€'.repeat(size))
    const full=blocks.join('\r\n\r\n')
    assert.equal(Buffer.byteLength(full),size?3002:62)
    cases.push([blocks,full])
  }
  for(const compact of [false,true]) for(const [blocks,answer,expected=answer] of cases){
    const f=fixture(t,compact)
    for(const block of blocks){
      f.admit(block)
      assert.equal(await f.call('guide',{revise:true,requirement:block}),false)
    }
    assert.ok(await f.call('guide',{revise:true,view:'all',requirement:answer}))
    assert.ok(await f.call('author',author))
    assert.ok(await f.call('review',reviewer))
    assert.ok(await f.call('deliver'))
    const rows=f.rows(),seq=blocks.length
    assert.deepEqual(rows.find(r=>r.type==='requirements').requirements,[{seq,requirement:expected}])
    for(const prompt of f.prompts) assert.ok(prompt.includes('Active update #'+seq+'\n'+expected+'\n\n'))
    verifySteering(f.events,rows)
    const bad=[{seq,requirement:blocks[0]+'\n'+expected}]
    const digest=createHash('sha256').update(JSON.stringify(bad)).digest('hex')
    assert.throws(()=>verifySteering(f.events.map(e=>e.type==='guide'?{...e,digest}:e),
      rows.map(r=>r.requirements?.length?{...r,requirements:bad}:r)),/update/)
  }
})
