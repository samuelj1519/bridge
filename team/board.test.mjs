import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readBoard } from './board.mjs'
import { openPage } from './local-page.mjs'
import { settle } from './desktop-outcome.mjs'

function sample(t) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-view-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const config = {root, workId:'job', members:{codex:'codex',agy:'agy'}, sourceName:'example.sql'}
  const requests = [1,2].map(n => ({type:'request', id:'call'+n, member:'codex', op:'author', version:n-1, task:'Draft '+n}))
  const rows = [{type:'work', source:'private source'}, ...requests.flatMap(r => [
    r, {type:'response', text:'private CLI response'},
    {...r, type:'check', version:r.version+1, ok:!!r.version, output:'Check '+r.version},
    {type:'result', id:r.id, version:r.version+1, selfPassed:!!r.version, reviewPassed:false},
  ])]
  const record = () => writeFileSync(join(root,'work.jsonl'), rows.map(e=>JSON.stringify(e)).join('\n')+'\n')
  record()
  function screen(n, changes, terminal) {
    const token = 'job'+n
    const dir = join(root, 'jobs', token)
    mkdirSync(dir, {recursive:true})
    const ticket = {workId:'job', token, id:'call'+n, member:'codex', kind:'codex', pid:1212+n,
      address:'t'+n, created:14000+n, prompt:'private prompt', ...terminal}
    writeFileSync(join(dir,'request.json'), JSON.stringify(ticket))
    writeFileSync(join(dir,'screen.json'), JSON.stringify({...ticket, state:'finished', sampledAt:Date.now(),
      text:'Frame'+n, truncated:false, ...changes}))
  }
  screen(2)
  screen(1)
  return {config, screen, record, rows, view:(state='running')=>readBoard(config, {state})}
}

test('assignments use their original call IDs and reject stale or unrelated terminal frames',t=>{
  const {screen,view,config,record,rows} = sample(t)
  const board=view()
  assert.doesNotMatch(JSON.stringify(board), /private/)
  assert.equal(board.selfPassed,true)
  assert.equal(board.reviewPassed,false)
  const [author,other]=board.members
  assert.deepEqual(other.jobs,[])
  assert.deepEqual(author.jobs.map(j=>[j.address,j.text,j.check.version,j.check.ok]),
    [['t1','Frame1',1,false],['t2','Frame2',2,true]])
  for (const k of ['workId','token','id','member','address','pid','created']) {
    screen(2,{[k]:'neighbor',text:'Must stay hidden'})
    const current=view().members[0].jobs.at(-1)
    assert.equal(current.state,'stale')
    assert.equal(current.text,'')
  }
  screen(2,{state:'live',sampledAt:Date.now()-5000})
  assert.equal(view().members[0].jobs.at(-1).state,'stale')
  screen(2,{state:'live'})
  assert.equal(view('failed').members[0].jobs.at(-1).state,'stale')
  assert.equal(view().members[0].jobs.at(-1).state,'live')
  rows.push({type:'stop'})
  writeFileSync(join(config.root,'work.jsonl'),'{')
  assert.equal(view(),null)
  record()
  assert.equal(view().members.length,2)
})

test('the local page publishes only run fields, treats text as data and shows stopped work as undelivered',t=>{
  const {screen,config} = sample(t)
  const text='</script><script>doNotRun()</script>\u2028&"'
  screen(2,{text})
  const page=openPage(config)
  assert.match(page.url,/^file:.*console.html$/)
  settle(config.root,{message:'Stopped'})
  page.finish()
  const file=readFileSync(join(config.root,'frame.js'),'utf8')
  assert.doesNotMatch(file,/private |<script>/)
  const {board}=JSON.parse(file.slice('window.bridgeFrame='.length))
  assert.equal(board.state,'failed')
  assert.equal(board.members[0].jobs.at(-1).text,text)
})

test('native summaries separate assignments on one terminal and never publish raw screens to the console', t => {
  const {config, screen, view} = sample(t)
  const terminal = {pid:655, created:10983, address:'t3'}
  config.native = true
  screen(1, {native:true, text:'Assignment summary\nTask  Draft one'}, terminal)
  screen(2, {native:true, text:'Assignment summary\nTask  Draft two', state:'live'}, terminal)
  const board = view()
  assert.equal(board.native, true)
  assert.deepEqual(board.members[0].jobs.map(job => [job.token, job.address, job.text, job.check.ok]), [
    ['job1', 't3', 'Assignment summary\nTask  Draft one', false],
    ['job2', 't3', 'Assignment summary\nTask  Draft two', true],
  ])
  for (const changes of [{text:'Account'}, {native:true, text:'Account'}, {native:true, token:'job1', text:'Assignment summary  Account'}]) {
    screen(2, changes, terminal)
    const current = view()
    assert.equal(current.members[0].jobs.at(-1).state, 'stale')
    assert.doesNotMatch(JSON.stringify(current), /private|Account/)
  }
})
