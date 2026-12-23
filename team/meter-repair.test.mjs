import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { manager } from './hc.mjs'
import { pin } from './host.mjs'
import { readBoard } from './board.mjs'
import { taskUsage } from './usage.mjs'
import { createWork } from './work.mjs'

const members = {codex:'codex',agy:'agy'}
const author = {id:'a',op:'author',member:'codex',version:0,task:'Revise'}

test('Both desktop clients exclude worker attempts only on a verified failure before publishing or connecting', async t => {
  for (const native of [false,true]) for (const input of [undefined,{path:'query.sql'}]) {
    const root = mkdtempSync(join(tmpdir(),'bm-'))
    t.after(() => rmSync(root,{recursive:true,force:true}))
    const exe = join(root,'tool')
    writeFileSync(exe,'#!/bin/sh\nexit 1\n',{mode:0o700})
    mkdirSync(join(root,'jobs'))
    const config = {root,workId:'work',input,native,members,bins:{codex:pin(exe)}}
    writeFileSync(join(root,'run.json'),JSON.stringify(config))
    if (!native) writeFileSync(exe,'#!/bin/sh\nexit 2\n# updated\n')
    const work = createWork({...config,goal:'Rename the column',source:'Original draft',dispatch:manager(config).dispatch})
    assert.equal((await work.act(author)).stopped,true)
    assert.equal(work.status().dispatches,1)
    assert.deepEqual(readdirSync(join(root,'jobs')),[])
    const rows = readFileSync(join(root,'work.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
    const stopped = rows.pop()
    assert.match(stopped.reason,native ? /ENOENT|EPERM/ : /binary changed/)
    const {usage} = readBoard(config,{state:'failed'})
    assert.equal(usage.members[1].attempts,0)
    assert.equal(usage.total.attempts,1)
    assert.deepEqual(usage.stages.map(s => s.id),['leader'])
    for (const row of [{...stopped,member:'agy'},{...stopped,id:'other'},{...stopped,unsent:undefined}]) {
      assert.equal(taskUsage(config,[...rows,row]).total.attempts,2)
    }
    const reply = {type:'response',id:'a',member:'codex',session:'s',usage:{input:1,output:1,total:2}}
    for (const pair of [[reply,stopped],[stopped,reply]]) {
      const item = taskUsage(config,[...rows,...pair]).members[1]
      assert.equal(item.attempts,1)
      assert.equal(item.known,0)
    }
  }
})

test('Keep the attempt if sending started but the receipt was lost, even when the error text matches', async t => {
  const root = mkdtempSync(join(tmpdir(),'bm-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  let received = 0
  const work = createWork({root,members,goal:'Rename the column',source:'Original draft',dispatch:async () => {
    received++
    throw Error('File or binary changed. Verify the version again.')
  }})
  assert.equal((await work.act(author)).stopped,true)
  const {usage} = readBoard({root,members},{state:'failed'})
  assert.equal(received,1)
  assert.equal(usage.members[1].attempts,1)
  assert.equal(usage.members[1].known,0)
})

test('Separate agy cache reports show totals and coverage for applicable calls, distinguishing zeros, missing data, mixed reports and snapshots', () => {
  const request = (member,id) => ({type:'request',member,id,op:'review',version:1})
  const reply = (member,id,cached) => ({type:'response',member,id,session:member,usage:{input:20,output:5,total:25,cached}})
  for (const [a,b,n,read] of [[0,12899,2,12899],[0,undefined,1,0],[undefined,12899,1,12899],[undefined,undefined,0,undefined]]) {
    const rows = [request('agy','a'),reply('agy','a',a),request('agy','b'),reply('agy','b',b),
      request('codex','c'),reply('codex','c',8)]
    const {total,coverage} = taskUsage({members},rows)
    assert.equal(total.total,75)
    assert.equal(coverage.total.splitInput,20)
    for (const detail of [coverage.total,coverage.members.agy,coverage.stages.review]) {
      assert.equal(detail.reported,n)
      assert.equal(detail.reportedAttempts,2)
      assert.equal(detail.reportedRead,read)
    }
  }
  const rows = [request('agy','a'),reply('agy','a',0),request('agy','b')]
  assert.equal(taskUsage({members},rows).coverage.total.reportedAttempts,2)
  rows[1].usage = {input:20,output:5,total:25,snapshotRead:90}
  const native = taskUsage({members,native:true},rows).coverage.total
  assert.equal(native.reported,0)
  assert.equal(native.reportedAttempts,undefined)
})
