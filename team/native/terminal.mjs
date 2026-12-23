import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { confirm, terminalMatches } from '../host.mjs'
import { publish } from '../hc.mjs'
import { parseReply, validText, unsafe } from '../work.mjs'
import { terminalLine } from '../screen.mjs'

const hash = value => createHash('sha256').update(value).digest('hex')
export { unsafe }
const app = {codex:'codex',agy:'antigravity'}

export function openTerminal(hc, member, cwd, argv) {
  const {address} = hc('run','--bg','--no-parent','--no-notify','--cwd',cwd,'--',...argv)
  const original = hc('get',address)
  function inspect(live=true) {
    const t = hc('get',address)
    if (t.address !== address || !terminalMatches(original,t) || t.cwd !== cwd || t.keep !== false ||
        JSON.stringify(argv) !== JSON.stringify(t.argv) || (live && t.state !== 'live'))
      throw Error('Native terminal changed or exited')
    return t
  }
  function ready(first) {
    const t = inspect()
    if (t.status?.app !== app[member] ||
        !(t.status.state === 'idle' || (!first && t.status.state === 'done'))) return
    const {text,complete,how} = hc('read',address)
    if (complete !== true || how !== 'screen' || typeof text !== 'string' ||
        !text.includes('for shortcuts') || /Trust this folder\?|Sign in to continue|approval required|permission required/i.test(text)) return
    if (first && !text.includes(member === 'codex' ? 'OpenAI Codex' : 'Antigravity CLI')) return
    const now = inspect()
    if (now.status?.app === t.status.app && now.status.state === t.status.state) return now.status.state
  }
  return {
    inspect,
    verifyIdle() {
      const {status} = inspect()
      if (status?.app !== app[member] || !['idle','done'].includes(status.state))
        throw Error('Could not verify that the native worker is idle')
    },
    async wait(signal) {
      while (!ready(true)) await sleep(180,undefined,{signal})
    },
    send(text,first,signal) {
      if (unsafe.test(text) || !validText(text,96*1024)) throw Error('Input contains terminal control characters or is too long')
      const state = ready(first)
      if (!state) throw Error('Native terminal is not ready for an assignment')
      signal.throwIfAborted()
      hc('send',...(state==='idle'?['--if','idle']:[]),address,text)
      inspect()
    },
    async close() {
      if (inspect(false).state === 'live') hc('kill',address)
      for (let i=0;i<30;i++) {
        if (inspect(false).state==='finished') return
        await sleep(100)
      }
      throw Error('Could not confirm worker exit')
    }
  }
}

export async function verifyTeam(terminals, adapters) {
  const deadline = AbortSignal.timeout(6000)
  for (const key of ['codex','agy']) {
    terminals[key].verifyIdle()
    await adapters[key].verify(deadline)
    deadline.throwIfAborted()
  }
  for (const terminal of Object.values(terminals)) terminal.verifyIdle()
}

// Keep the TUI out of the page. Native screens can contain account details, prompts and other private data.
export async function runTurn({config, terminal, adapter, job, signal}) {
  const {id,member,op,session,task,prompt,workId} = job
  const {root,bins} = config
  const token = randomUUID()
  const dir = join(root,'jobs',token)
  const {address,pid,created_ms:created} = terminal.inspect()
  const identity = {id,member,workId,token,address,pid,created,native:true}
  const text = 'Bridge-'+token+' '+prompt
  const startedAt = Date.now()
  mkdirSync(dir,{mode:0o700})
  publish(join(dir,'request.json'),{...identity,op,task,kind:member,session,inputHash:hash(text),startedAt})
  let sent = false
  function frame(state,answer) {
    const status = state==='stale' ? 'Unconfirmed' : answer ? 'Reply received' : sent ? 'Assigned, awaiting receipt' : 'Preparing assignment'
    const summary = 'Assignment summary · '+member+'\n'+terminalLine('Task',task)+terminalLine('Status',status)+
      (answer ? terminalLine('Reply',answer.text) : '')
    try {
      publish(join(dir,'screen.json'),{...identity,state,sampledAt:Date.now(),text:summary,truncated:false})
    } catch { /* Display errors do not affect assignments. */ }
  }
  const lost = new AbortController()
  const current = AbortSignal.any([signal,lost.signal])
  const monitor = setInterval(()=>{
    try {
      const t = terminal.inspect()
      if (['blocked','error'].includes(t.status?.state)) throw Error('Terminal needs user intervention')
      frame('live')
    } catch { lost.abort() }
  },500)
  try {
    frame('live')
    const reply = await adapter.turn({text,session,signal:current,send() {
      if (sent) throw Error('Duplicate assignment')
      confirm(bins[member])
      current.throwIfAborted()
      sent = true
      terminal.send(text,session===null,current)
      frame('live')
    }})
    current.throwIfAborted()
    confirm(bins[member])
    terminal.inspect()
    if (!sent || !reply.turnId || !reply.session || (session && session !== reply.session)) throw Error('Native session mismatch')
    let answer
    try {
      answer = parseReply(op,reply.text)
    } catch {
      // The turn is verified. Return usage only. Do not publish a receipt or display the invalid reply.
      frame('stale')
      return { rejected:true, session:reply.session, usage:reply.usage }
    }
    publish(join(dir,'reply.json'),{...identity,session:reply.session,turnId:reply.turnId,usage:reply.usage,modelReport:reply.modelReport,
      inputHash:hash(text),answerHash:hash(reply.text),receivedAt:Date.now()})
    frame('finished',answer)
    return reply
  } catch (error) {
    frame('stale')
    throw error
  } finally { clearInterval(monitor) }
}
