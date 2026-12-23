import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readBoard } from './board.mjs'
import { execMeter, measured, taskUsage } from './usage.mjs'
import { createWork } from './work.mjs'
import { dshUsage } from './dsh-usage.mjs'

const sessions = {
  codex: 'a3345678-1234-4567-8901-abcdef123456',
  agy: 'b3345678-1234-4567-8901-abcdef123456'
}
const counts = (input, output, more) => ({ input, output, total: input + output, ...more })

test('Resumed processes count only this turn, leave separate agy reads intact and omit conflicting cumulative and turn counts', () => {
  const first = counts(13244,650,{cached:0})
  const next = counts(3630,172,{cached:10769})
  const both = counts(16874,822,{cached:10769})
  const reply = (usage,cumulative,turns) => ({session:'one',usage,cumulative,turns})
  for (const value of [both,undefined,{...both,cached:12000},counts(17000,822,{cached:10769})]) {
    const meter = execMeter()
    assert.deepEqual(meter('agy',null,reply(first,first,1),'agy'),first)
    assert.deepEqual(meter('agy','one',reply(next,value,2),'agy'),value === both ? next : undefined)
    assert.equal(meter('agy','one',reply(next,both,3),'agy'),undefined)
  }
  const meter = execMeter()
  meter('codex',null,{session:'two',cumulative:counts(100,30,{cached:70,uncached:30})})
  assert.deepEqual(meter('codex','two',{session:'two',cumulative:counts(225,50,{cached:160,uncached:65})}),
    counts(125,20,{cached:90,uncached:35}))
})

function dshTurn(read,write,retry = false,fields = {}) {
  const meter = dshUsage()
  meter('turn/start',{turn:1},0)
  meter('step/start',{turn:1,step:1},1)
  if (retry) meter('llm/retry',{turn:1,step:1},2)
  meter('assistant/message',{turn:1,step:1,usage:{inputTokens:7,outputTokens:5,totalTokens:27,
    cacheReadTokens:read,cacheWriteTokens:write,private:'should-be-omitted',...fields}},3)
  meter('step/end',{turn:1,step:1},4)
  const usage = meter('turn/end',{turn:1,reason:{kind:'completed'}},5)
  return {...turn,usage,usageSteps:meter.steps}
}

test('DSH distinguishes reads, writes, zero and missing counts at the same input total, avoids double counting steps and rejects retries or damaged records', async t => {
  const {act,leader,board} = fixture(t,[reply('codex','proposal','task_id',counts(10,2,{cached:6,uncached:4}))])
  await act(author)
  for (const [read,write] of [[13,2],[0,15],[undefined,undefined]]) {
    const event = dshTurn(read,write)
    leader(event)
    const {usage} = board()
    assert.equal(usage.total.input,32)
    assert.equal(usage.total.total,39)
    assert.equal(usage.members[0].cached,read)
    assert.equal(usage.members[0].write,write)
    assert.equal(usage.coverage.total.split,read === undefined ? 1 : 2)
    assert.equal(usage.coverage.total.splitInput,read === undefined ? 10 : 32)
    assert.equal(usage.coverage.members.leader.split,read === undefined ? 0 : 1)
    assert.equal(usage.coverage.steps[0].uncached,7)
    assert.doesNotMatch(JSON.stringify(event),/private|should-be-omitted/)
  }
  const corrupt = dshTurn(13,2)
  corrupt.usageSteps[0].write = 3
  leader(dshTurn(undefined,undefined,false,{inputTokens:undefined}))
  assert.deepEqual(board().usage.members[0],{id:'leader',known:1,attempts:1,...counts(22,5)})
  for (const event of [corrupt,dshTurn(0,15,true)]) {
    leader(event)
    assert.equal(board().usage.total.known,1)
  }
})

test('Separate agy reads and native snapshots stay outside cache breakdowns, missing lead usage stays unknown and snapshots never add up', async t => {
  for (const extra of [{cached:10769},{snapshotRead:7,snapshotWrite:11}]) {
    const {act,board} = fixture(t,[reply('agy','proposal','id',counts(3630,172,extra)),
      reply('agy','proposal','task_id',counts(3630,172,extra))])
    await act({...author,member:'agy'})
    await act({...repair,member:'agy'})
    const usage = board({path:'/query.sql'}).usage
    assert.equal(usage.total.total,7604)
    assert.equal(usage.total.known,2)
    assert.equal(usage.total.attempts,3)
    assert.equal(usage.coverage.total.splitInput,0)
    assert.equal(usage.coverage.stages.repair.split,0)
    assert.equal(usage.coverage.members.leader.reason,'Codex Desktop usage unavailable')
    assert.equal(usage.coverage.members.agy.snapshotRead,extra.snapshotRead)
    assert.equal(usage.coverage.members.agy.snapshotWrite,extra.snapshotWrite)
    assert.equal(usage.coverage.members.agy.reported,extra.cached === undefined ? 0 : 2)
  }
})

test('Resumed exec counts only consecutive deltas for the same member and session, skipping gaps, rollbacks and mixed sessions or members', () => {
  const first = {session:'one',cumulative:counts(100,30,{cached:70,uncached:30})}
  const next = {session:'one',cumulative:counts(225,50,{cached:160,uncached:65})}
  const incomplete = execMeter()
  assert.equal(incomplete('a',null,{session:'one',cumulative:counts(10,1,{cached:18})}),undefined)
  assert.equal(incomplete('a','one',next),undefined)
  for (const bad of [{session:'one'},first,{...next,session:'other'},
    {...next,cumulative:counts(180,35,{cached:60,uncached:120})}]) {
    const meter = execMeter()
    assert.equal(meter('a','one',next),undefined)
    assert.deepEqual(meter('a',null,first),first.cumulative)
    assert.equal(meter('b','one',next),undefined)
    assert.equal(meter('a','one',bad),undefined)
    assert.equal(meter('a','one',next),undefined)
  }
})
const reply = (member, kind, text, usage) => ({ session: sessions[member], text: JSON.stringify({ kind, text }), usage })
const author = { id:'draft', op:'author', version:0, member:'codex', task:'Format the table' }
const repair = { ...author, id:'fix', version:1 }
const review = { id:'review', op:'review', version:1, member:'agy', task:'Check every item' }
const deliver = { id:'send', op:'deliver', version:1 }
const turn = { type:'turn', workId:'job', session:'owner', turn:1, reason:'completed', usage:counts(50,10,{uncached:30}) }

function fixture(t, replies) {
  const root = mkdtempSync(join(tmpdir(),'bridge-usage-test-'))
  t.after(() => rmSync(root,{ recursive:true, force:true }))
  const config = { root, workId:'job', members:{ codex:'codex', agy:'agy' } }
  const work = createWork({
    ...config, goal:'Fix the header', source:'id', compact:true,
    dispatch:() => replies.shift(),
    check:text => ({ ok:text === 'task_id', output:'Check the header' })
  })
  const write = (name, text) => writeFileSync(join(root,name),text)
  const board = input => readBoard({ ...config, input }, { state:'running' })
  const rows = () => readFileSync(join(root,'work.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
  const leader = (...events) => {
    write('bound-session.json', JSON.stringify({ sessionId:'owner' }))
    write('events.jsonl', events.map(event => JSON.stringify(event)).join('\n') + '\n')
  }
  return { ...work, config, write, board, rows, leader }
}

test('Member and stage totals include failed first drafts and exclude replays, stale drafts, checks and delivery', async t => {
  const { act, status, board, leader } = fixture(t, [
    reply('agy','advice','Add missing fields',counts(10,2,{cached:70})),
    reply('codex','proposal','id',counts(20,5,{cached:0,uncached:20})),
    reply('codex','proposal','task_id',counts(30,7,{cached:25,uncached:5})),
    reply('agy','pass','Fields match',counts(40,8))
  ])
  assert.equal((await act({ ...review, op:'consult', id:'ask', version:0 })).ok,true)
  const draft = await act(author)
  assert.equal(draft.selfPassed,false)
  assert.deepEqual(await act(author),draft)
  assert.equal((await act(repair)).selfPassed,true)
  assert.equal((await act(review)).ok,false)
  assert.equal((await act({ ...review, version:2, id:'current' })).reviewPassed,true)
  assert.equal((await act({ ...deliver, version:2 })).delivered,true)
  assert.equal(status().dispatches,4)
  assert.deepEqual(board().usage.total,{ attempts:5, known:4, ...counts(100,22) })
  leader(turn)
  const { usage } = board()
  assert.deepEqual(usage.total,{ attempts:5, known:5, ...counts(150,32) })
  assert.deepEqual(usage.members,[
    { id:'leader', attempts:1, known:1, ...turn.usage },
    { id:'codex', attempts:2, known:2, ...counts(50,12,{cached:25,uncached:25}) },
    { id:'agy', attempts:2, known:2, ...counts(50,10) }
  ])
  assert.deepEqual(usage.stages.map(({ id, total }) => [id,total]),[
    ['leader',60], ['consult',12], ['author',25], ['repair',37], ['review',48]
  ])
  assert.equal(usage.stages.find(stage => stage.id === 'consult').cached,70)
  assert.deepEqual(board().usage,usage)
})

test('Only the bound DSH turn counts toward lead usage and Codex Desktop remains separate from its CLI', async t => {
  const { act, board, leader, write } = fixture(t,[reply('codex','proposal','task_id',counts(12,3))])
  await act(author)
  for (const invalid of [{ session:'other' },{ workId:'other' },{ reason:'aborted' },{ turn:2 }]) {
    leader({ ...turn, ...invalid })
    assert.deepEqual(board().usage.total,{ attempts:2, known:1, ...counts(12,3) })
  }
  leader(turn,turn)
  assert.equal(board().usage.total.known,1)
  write('events.jsonl','{"type":"turn"')
  assert.equal(board().usage.total.known,1)
  leader(turn)
  assert.equal(board().leader,'DSH')
  assert.equal(board().usage.total.known,2)
  const codex = board({ path:'/example.sql' })
  assert.equal(codex.leader,'Codex Desktop')
  assert.deepEqual(codex.usage.total,{ attempts:2, known:1, ...counts(12,3) })
  assert.equal(codex.usage.members.find(m => m.id === 'leader').known,0)
  assert.equal(codex.usage.members.find(m => m.id === 'codex').total,15)
})

test('Missing or damaged counts allow delivery and a reported zero remains distinct from missing data', async t => {
  for (const bad of [undefined, { input:9, output:1, total:11 }, { input:'10', output:0, total:10 }]) {
    const { act, board, rows } = fixture(t,[
      reply('codex','proposal','task_id',bad),
      reply('agy','pass','Fields match',counts(0,0,{ privateData:'omit' }))
    ])
    await act(author)
    await act(review)
    assert.equal((await act(deliver)).delivered,true)
    assert.deepEqual(rows().filter(e => e.type === 'response').map(e => e.usage),[undefined,counts(0,0)])
    assert.deepEqual(board().usage.total,{ attempts:3, known:1, ...counts(0,0) })
  }
})

test('Verified usage survives malformed replies while session changes and late replies after cancellation count only as attempts', async t => {
  const invalid = fixture(t,[{ session:sessions.codex, text:'bad', usage:counts(20,2) }])
  assert.equal((await invalid.act(author)).stopped,true)
  assert.deepEqual(invalid.board().usage.total,{ attempts:2, known:1, ...counts(20,2) })
  const changed = fixture(t,[
    reply('codex','proposal','id',counts(10,1)),
    reply('agy','proposal','task_id',counts(25,5))
  ])
  await changed.act(author)
  assert.equal((await changed.act(repair)).stopped,true)
  assert.deepEqual(changed.board().usage.total,{ attempts:3, known:1, ...counts(10,1) })
  const reused = fixture(t,[
    reply('codex','proposal','task_id',counts(10,1)),
    { ...reply('agy','pass','Matches',counts(30,4)), session:sessions.codex.toUpperCase() }
  ])
  await reused.act(author)
  assert.equal((await reused.act(review)).stopped,true)
  assert.deepEqual(reused.board().usage.total,{ attempts:3, known:1, ...counts(10,1) })
  const late = Promise.withResolvers()
  const cancelled = fixture(t,[late.promise])
  const action = cancelled.act(author)
  await Promise.resolve()
  assert.equal(cancelled.status().dispatches,1)
  const pending = cancelled.board().usage.total
  cancelled.stop()
  late.resolve(reply('codex','proposal','task_id',counts(12,4)))
  assert.equal((await action).stopped,true)
  assert.equal(pending.attempts,2)
  assert.equal(pending.known,0)
  assert.deepEqual(cancelled.board().usage.total,pending)
})

test('An externally changed draft fails locally and an unsent review does not count as an attempt', async t => {
  const { act, write, board, status } = fixture(t,[reply('codex','proposal','task_id',counts(5,2))])
  await act(author)
  write('v1.txt','id')
  assert.equal((await act(review)).stopped,true)
  assert.equal(status().dispatches,1)
  assert.deepEqual(board().usage.total,{ attempts:2, known:1, ...counts(5,2) })
})

test('Duplicate receipts, member mismatches and unrelated call IDs neither inflate totals nor affect other members', async t => {
  const { act, rows, config } = fixture(t,[
    reply('codex','proposal','task_id',counts(12,4)), reply('agy','pass','Matches',counts(20,3))
  ])
  await act(author)
  await act(review)
  const events = rows()
  const first = events.find(e => e.type === 'response')
  const total = extra => taskUsage(config,[...events, extra]).total
  assert.deepEqual(total({ ...first, id:'unrelated' }),{ attempts:3, known:2, ...counts(32,7) })
  for (const invalid of [{ member:'agy' },{ session:null },{ stopped:true }]) {
    const replaced = events.map(event => event === first ? { ...event, ...invalid } : event)
    assert.deepEqual(taskUsage(config,replaced).total,{ attempts:3, known:1, ...counts(20,3) })
  }
  for (const conflict of [{ ...first, usage:counts(99,9) },events.find(e => e.type === 'request')]) {
    assert.deepEqual(total(conflict),{ attempts:3, known:1, ...counts(20,3) })
  }
})

test('Hide invalid counts and totals that overflow when adding safe integers', async t => {
  for (const value of [counts(-1,1),counts(2,0.5),counts(2,3,{cached:-1}),counts(2,3,{uncached:3}),counts(2,3,{cached:2,uncached:1}),
    counts(Number.MAX_SAFE_INTEGER,1)]) assert.equal(measured(value),undefined)
  const { act, board } = fixture(t,[
    reply('codex','proposal','task_id',counts(Number.MAX_SAFE_INTEGER,0)),
    reply('agy','pass','Matches',counts(1,0))
  ])
  await act(author)
  await act(review)
  const usage = board().usage
  assert.equal(usage.total.known,0)
  assert.equal(usage.members.find(m => m.id === 'agy').total,1)
})

test('Keep cache reads included in input separate from extra reads within a stage', async t => {
  const {act, board} = fixture(t,[
    reply('codex','advice','First suggestion',counts(12,1,{cached:5,uncached:7})),
    reply('agy','advice','Second suggestion',counts(10,1,{cached:23}))
  ])
  for (const member of ['codex','agy'])
    await act({...author,op:'consult',id:member,member})
  const {usage} = board()
  assert.equal(usage.members[1].cached,5)
  assert.equal(usage.members[2].cached,23)
  assert.deepEqual(usage.stages[1],{id:'consult',known:2,attempts:2,...counts(22,2)})
  assert.equal(usage.total.cached,undefined)
})

test('Cache details distinguish turns from steps and separate reports from snapshots while flagging older totals without read and write counts', {
  skip: !process.env.BRIDGE_PLAYWRIGHT || !process.env.BRIDGE_CHROMIUM
}, async t => {
  const {chromium} = createRequire(import.meta.url)(process.env.BRIDGE_PLAYWRIGHT)
  const browser = await chromium.launch({executablePath:process.env.BRIDGE_CHROMIUM})
  t.after(() => browser.close())
  const errors = []
  for (const dock of [false,true]) {
    const page = await browser.newPage({viewport:{width:dock ? 360 : 1180,height:850},
      reducedMotion:'reduce',colorScheme:dock ? 'dark' : 'light'})
    page.setDefaultTimeout(3000)
    page.on('pageerror',error => errors.push(error.message))
    page.on('console',event => { if (event.type() === 'error') errors.push(event.text()) })
    await page.addScriptTag({content:readFileSync(new URL('./desktop/client.js',import.meta.url),'utf8')})
    await page.evaluate(mode => {window.panel = window.mountBridgeConsole(document.body,mode)},dock)
    const {act,leader,board} = fixture(t,[
      reply('codex','proposal','task_id',counts(10,2,{cached:6,uncached:4})),
      reply('agy','pass','Matches',counts(18,2,dock ? {snapshotRead:90,snapshotWrite:2} : {cached:90}))
    ])
    await act(author)
    await act(review)
    const draw = input => page.evaluate(value => window.panel.update(value),board(input))
    leader(dshTurn(0,15))
    await draw()
    const toggle = page.locator('[data-usage-toggle]')
    const panel = page.locator('[data-usage-panel]')
    await toggle.press('Enter')
    const text = await panel.innerText()
    assert.match(text,/Usage coverage 3\/3 · Cache breakdown 2\/3 · Share of input with cache data 64%/)
    assert.match(text,/Reads 0 · Share of input 0% · Writes 15 · Uncached 7/)
    assert.match(text,dock ? /Snapshot reads 90, writes 2, turn total unknown/ : /Extra cache reads 90, excluded from input/)
    for (const name of ['Usage by member','Usage by stage']) {
      const cells = panel.getByRole('table',{name}).locator('tbody tr:not(.bc-cache-row) td:last-child')
      assert.deepEqual(await cells.allTextContents(),['27','12','20'])
    }
    const capture = async name => {
      if (!process.env.BRIDGE_METER_SHOTS) return
      const target = dock ? page.locator('.bc-layout') : panel
      await target.screenshot({path:join(process.env.BRIDGE_METER_SHOTS,name + '.png')})
    }
    if (dock) await capture('dark-dock')
    await panel.locator('summary').press('Enter')
    const steps = panel.getByRole('table',{name:'Usage by step'})
    assert.ok(await steps.isVisible())
    assert.equal(await steps.locator('tbody tr:first-child td:last-child').innerText(),'27')
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth),true)
    assert.equal(await panel.evaluate(node => node.scrollWidth <= node.clientWidth),true)
    await capture(dock ? 'dark-steps' : 'light-page')
    leader(turn)
    await draw()
    assert.match(await panel.innerText(),/Read and write counts incomplete · Uncached 30/)
    await draw({path:'/test.sql'})
    assert.match(await panel.innerText(),/Share of input with cache data Unknown/)
    assert.match(await panel.innerText(),/Codex Desktop usage unavailable/)
    await panel.press('Escape')
    assert.ok(await panel.isHidden())
    assert.ok(await toggle.evaluate(node => document.activeElement === node))
    await page.close()
  }
  assert.deepEqual(errors,[])
})
