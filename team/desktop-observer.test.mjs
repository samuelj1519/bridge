import {test} from 'node:test'
import assert from 'node:assert/strict'
import {PassThrough} from 'node:stream'
import {setImmediate} from 'node:timers/promises'
import {pipeTransport,closeDesktop,showsDispatch} from './desktop-observer.mjs'

test('the observer checks the current assignment, member and address and rejects older work on the same terminal', () => {
  const frame={native:true, state:'live', address:'t3', token:'b', member:'codex',
    text:'Assignment summary · codex\nTask  Revise\nStatus  Assigned, awaiting receipt\n'}
  const shown={...frame, label:'Codex CLI Assignment summary'}
  assert.ok(showsDispatch(frame,[shown],true))
  for (const key of ['state','address','token','member','text','label']) {
    assert.equal(showsDispatch(frame,[{...shown,[key]:'other'}],true),false)
  }
  assert.equal(showsDispatch({...frame,native:false},[shown],true),false)
  assert.equal(showsDispatch(frame,[shown],false),false)
  const preparing = {...shown,text:frame.text.replace('Assigned, awaiting receipt','Preparing assignment')}
  assert.equal(showsDispatch(preparing,[preparing],true),false)
  const regular={...frame,native:false,text:'Task  Original task'}
  assert.ok(showsDispatch(regular,[regular],false))
})

test('desktop pipe preserves split UTF-8 and dispatches coalesced replies in order', async t => {
  const send = new PassThrough(), receive = new PassThrough()
  const pipe = pipeTransport(send,receive)
  t.after(() => pipe.close())
  const replies = []
  pipe.onmessage = message => replies.push(message)
  const request = {id:1,method:'Browser.getVersion'}
  pipe.send(request)
  assert.equal(send.read().toString(), JSON.stringify(request)+'\0')
  const messages = [{id:1,result:{title:'Team – test'}},{id:2,result:{text:'Original text\0'}}]
  const bytes = Buffer.from(messages.map(m=>JSON.stringify(m)+'\0').join(''))
  const cut = bytes.indexOf('–')+1
  receive.write(bytes.subarray(0,cut))
  await setImmediate()
  assert.deepEqual(replies,[])
  receive.write(bytes.subarray(cut))
  await setImmediate()
  assert.deepEqual(replies,messages)
})

test('broken desktop pipes close both directions once and reject further sends', async () => {
  for (const stop of [
    (send,receive)=>receive.write('invalid\0'),
    (send,receive)=>receive.destroy(),
    send=>send.destroy(Error('pipe closed')),
  ]) {
    const send = new PassThrough(), receive = new PassThrough()
    const pipe = pipeTransport(send,receive)
    let closes = 0
    pipe.onclose = () => closes++
    stop(send,receive)
    await setImmediate()
    assert.ok(send.destroyed && receive.destroyed)
    assert.throws(()=>pipe.send({id:2}),/pipe closed/)
    pipe.close()
    assert.equal(closes,1)
  }
})

test('a frozen Electron dialog cannot block launcher fallback', {timeout:1000}, async () => {
  const stuck = () => new Promise(()=>{})
  const commands = []
  for (const newBrowserCDPSession of [
    stuck,
    async ()=>({send(method){ commands.push(method); return stuck() }}),
  ]) {
    const send=new PassThrough(), receive=new PassThrough()
    const browser={isConnected:()=>true,newBrowserCDPSession}
    const child={exitCode:null,signalCode:null}
    await closeDesktop(browser,child,pipeTransport(send,receive),20)
    assert.ok(send.destroyed && receive.destroyed)
  }
  assert.deepEqual(commands,['Browser.close'])
})
