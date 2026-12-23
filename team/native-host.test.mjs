import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { manager, publish } from './hc.mjs'
import { pin } from './host.mjs'
import { prepare } from './setup.mjs'
import { listen } from './native/link.mjs'
import { openTerminal, runTurn, verifyTeam } from './native/terminal.mjs'
import { createWork } from './work.mjs'
import { readBoard } from './board.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bnh-'))
  t.after(() => rmSync(root, { recursive:true, force:true }))
  const config = { root, native:true, desktop:true, launcher:process.pid, workId:randomUUID(),
    members:{codex:'codex'}, bins:{codex:pin(process.execPath)} }
  publish(join(root,'run.json'),config)
  mkdirSync(join(root,'jobs'))
  const job = { workId:config.workId, id:randomUUID(), member:'codex', op:'author',
    task:'Create the file', session:null, prompt:'Synthetic input' }
  return { config,job,root }
}

test('native input rejects CRLF before checking programs or opening a window', t => {
  const {root} = fixture(t)
  const source = join(root,'input')
  writeFileSync(source,'first\r\nsecond')
  assert.throws(() => prepare({native:true,source}), /convert CRLF/)
})

test('native manager binds IPC replies and cancels outstanding work on disconnect',
  { skip:!process.env.BRIDGE_TEST_HC, timeout:6000 }, async t => {
    const {config,job,root} = fixture(t)
    const client = manager({...config})
    const session = randomUUID()
    const started = Promise.withResolvers(), lost = Promise.withResolvers()
    const calls = []
    const close = await listen(config,async (request,signal) => {
      calls.push(request)
      if (request.prompt === 'hold') {
        started.resolve()
        await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}))
        lost.resolve()
      }
      return { session,text:request.prompt }
    },AbortSignal.timeout(5000))
    try {
      const send = extra => client.dispatch({...job,signal:AbortSignal.timeout(4000),...extra})
      await assert.rejects(send({member:'other'}),/Unknown job or member/)
      await assert.rejects(manager({...config,native:false}).dispatch({...job,signal:AbortSignal.timeout(1000)}),/execution mode changed/)
      assert.deepEqual(await send(),{session,text:job.prompt})
      const {ticket,...received} = calls[0]
      assert.deepEqual(received,job)
      await assert.rejects(send({id:randomUUID(),session:randomUUID()}),/receipt mismatch/)
      assert.notEqual(calls[1].ticket,ticket)
      const controller = new AbortController()
      const pending = assert.rejects(send({id:randomUUID(),session,prompt:'hold',signal:controller.signal}),{name:'AbortError'})
      await started.promise
      await assert.rejects(send({id:randomUUID(),session}),/receipt mismatch/)
      controller.abort()
      await Promise.all([pending,lost.promise])
      assert.equal(calls.length,3)
      assert.deepEqual(readdirSync(join(root,'jobs')),[])
    } finally { await close() }
    assert.equal(existsSync(join(root,'native.sock')),false)
  })

function fakeTerminal() {
  const sent = []
  const info = { address:'t3',pid:313,created_ms:23,cwd:'/temp',keep:false,argv:['cli'],
    state:'live',status:{app:'codex',state:'idle'} }
  const screen = { complete:true,how:'screen',text:'OpenAI Codex ? for shortcuts' }
  const terminal = openTerminal((op,...args) => {
    if (op==='run' || op==='get') return structuredClone(info)
    if (op==='read') return screen
    if (op==='send') return sent.push(args)
    assert.fail(op)
  },'codex',info.cwd,info.argv)
  return { terminal,info,screen,sent }
}

test('A verified native turn with a malformed reply keeps usage but rejects the contents and stops delivery', async t => {
  const {config,root} = fixture(t)
  const {terminal,sent} = fakeTerminal()
  const usage = {input:90,output:10,total:100}
  const adapter = {turn({send}) {
    send()
    return {session:randomUUID(),turnId:randomUUID(),text:'invalid reply',usage}
  }}
  const close = await listen(config,(job,signal)=>runTurn({config,terminal,job,signal,adapter}),AbortSignal.timeout(5000))
  t.after(close)
  const work = createWork({...config,goal:'Create the file',source:'original draft',dispatch:manager(config).dispatch,
    check:()=>assert.fail('Malformed replies must never reach the checker')})
  const result = await work.act({id:'first',member:'codex',op:'author',task:'Draft',version:0})
  assert.equal(result.stopped,true)
  assert.equal(result.delivered,false)
  assert.equal(sent.length,1)
  assert.equal(existsSync(join(root,'v1.txt')),false)
  assert.equal(existsSync(join(root,'jobs',readdirSync(join(root,'jobs'))[0],'reply.json')),false)
  assert.ok(!readFileSync(join(root,'work.jsonl'),'utf8').includes('invalid reply'))
  assert.deepEqual(readBoard(config,{state:'failed'}).usage.total,{known:1,attempts:2,...usage})
})

test('final verification detects an idle member lost during the other review', async () => {
  const {terminal:codex,info} = fakeTerminal()
  const {terminal:agy} = fakeTerminal()
  const terminals = {codex,agy}
  const adapters = {codex:{verify(){}},agy:{verify(){}}}
  await verifyTeam(terminals,adapters)
  for (const state of ['error','blocked','working']) {
    info.status.state = state
    await assert.rejects(verifyTeam(terminals,adapters),/idle/)
  }
  info.status.state='done'
  info.status.app='other'
  await assert.rejects(verifyTeam(terminals,adapters),/idle/)
  info.status.app='codex'
  await verifyTeam(terminals,adapters)
  adapters.agy.verify = () => { info.state='finished' }
  await assert.rejects(verifyTeam(terminals,adapters),/exited/)
  await assert.rejects(verifyTeam(terminals,adapters),/exited/)
})

test('native terminal never forces input through a prompt or a changed owner', () => {
  const {terminal,info,screen,sent} = fakeTerminal()
  const send = (text='hello') => terminal.send(text,true,AbortSignal.timeout(1000))
  send()
  assert.throws(() => send('test\x1b[H'))
  screen.text += ' Trust this folder?'
  assert.throws(() => send())
  screen.text = 'OpenAI Codex ? for shortcuts'
  info.status.state = 'blocked'
  assert.throws(() => send())
  info.status.state = 'idle'
  info.created_ms++
  assert.throws(() => send())
  assert.deepEqual(sent,[['--if','idle','t3','hello']])
})

test('a native terminal can be reused but a late or unbound result never becomes a receipt',async t => {
  const {config,root,job} = fixture(t)
  const {terminal,sent} = fakeTerminal()
  const controller = new AbortController()
  const answer = {session:randomUUID(),turnId:randomUUID(),text:'{"kind":"proposal","text":"Synthetic file"}'}
  const turn = fn => runTurn({config,terminal,job:{...job,id:randomUUID()},signal:controller.signal,
    adapter:{turn:({send}) => {fn(send);return answer}}})
  assert.deepEqual(await turn(send => send()),answer)
  job.session = answer.session
  await assert.rejects(turn(() => {}),/session mismatch/)
  await assert.rejects(turn(send => {send();send()}),/Duplicate assignment/)
  await assert.rejects(turn(send => {send();controller.abort()}),{name:'AbortError'})
  assert.equal(sent.length,3)
  const dirs = readdirSync(join(root,'jobs')).map(name => join(root,'jobs',name))
  const read = (dir,file) => JSON.parse(readFileSync(join(dir,file),'utf8'))
  const done = dirs.filter(dir => existsSync(join(dir,'reply.json')))
  assert.equal(done.length,1)
  assert.equal(read(done[0],'reply.json').turnId,answer.turnId)
  assert.deepEqual(dirs.map(dir => read(dir,'screen.json').state).sort(),['finished','stale','stale','stale'])
})
