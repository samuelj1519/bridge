import {readFileSync} from 'node:fs'
import {join} from 'node:path'

const count = value => Number.isSafeInteger(value) && value >= 0

export class Unsent extends Error {
  constructor(error) {
    super(error?.message ?? String(error), {cause:error})
    this.name = error?.name || 'Error'
  }
}

export function measured(value) {
  if (!value) return
  const {input, output, total, cached, uncached, write, snapshotRead, snapshotWrite} = value
  if (![input,output,total].every(count) || input + output !== total ||
      (cached !== undefined && !count(cached)) ||
      (uncached !== undefined && (!count(uncached) || uncached > input)) ||
      (write !== undefined && (!count(write) || cached === undefined || uncached === undefined)) ||
      (cached !== undefined && uncached !== undefined && cached + uncached + (write ?? 0) !== input)) return
  return {input,output,total,...(cached !== undefined && {cached}),...(uncached !== undefined && {uncached}),
    ...(write !== undefined && {write}),...(count(snapshotRead) && {snapshotRead}),
    ...(count(snapshotWrite) && {snapshotWrite})}
}

function memberUsage(kind,value) {
  const usage = measured(value)
  if (!usage || usage.write !== undefined) return
  if (kind === 'agy') return usage.uncached === undefined ? usage : undefined
  if (usage.cached !== undefined) {
    if (usage.cached > usage.input) return
    usage.uncached = usage.input - usage.cached
  }
  return usage
}

// Codex reports cumulative usage. On resume, the agy DONE count for this turn must match the cumulative delta.
export function execMeter() {
  const prior = new Map()
  return (member, session, reply, kind = 'codex') => {
    const current = memberUsage(kind,reply.cumulative)
    const last = prior.get(member)
    const same = session && last?.session === session && reply.session === session
    prior.delete(member)
    const turns = session ? last?.turns + 1 : 1
    const done = kind === 'agy' && memberUsage(kind,reply.usage)
    if (kind === 'agy' && (!done || (reply.turns !== undefined && reply.turns !== turns))) return
    const matches = sample => ['input','output','cached'].every(k =>
      sample[k] === undefined || done[k] === undefined || sample[k] === done[k])
    if (!session) {
      if (done && current && !matches(current)) return
      if (current) prior.set(member,{session:reply.session,usage:current,turns})
      return done || current
    }
    if (!same || !last.usage || !current) return
    const delta = {}
    for (const key of ['input','output','total','cached','uncached']) {
      if (current[key] !== undefined && last.usage[key] !== undefined)
        delta[key] = current[key] - last.usage[key]
    }
    const usage = delta.input > 0 && delta.output > 0 ? measured(delta) : undefined
    if (!usage || (done && !matches(usage))) return
    prior.set(member,{session,usage:current,turns})
    return done || usage
  }
}

function leaderUsage({root,workId,input}) {
  if (input) return {reason:'Codex Desktop usage unavailable'}
  try {
    const {sessionId} = JSON.parse(readFileSync(join(root,'bound-session.json'),'utf8'))
    const events = readFileSync(join(root,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse)
    const turns = events.filter(e=>e.type === 'turn')
    const turn = turns[0]
    if (!turns.length) return {reason:'Waiting for the lead turn log'}
    if (!sessionId || turns.length !== 1 || turn.workId !== workId || turn.session !== sessionId ||
        turn.turn !== 1 || turn.reason !== 'completed') return {reason:'Lead turn interrupted or ownership unverified'}
    const usage = measured(turn.usage)
    if (!usage) return {reason:'Missing lead usage or gaps in the step sequence'}
    if (turn.usageSteps === undefined) return {usage}
    const steps = turn.usageSteps.map((step,index) => step.step === index+1 && measured(step))
    const total = sum(steps)
    if (!steps.length || total.known !== steps.length ||
        ['input','output','total','uncached'].some(key => usage[key] !== total[key])) {
      return {reason:'Step totals differ from lead turn usage'}
    }
    return {usage:measured(total),steps}
  } catch { return {reason:'Lead turn log temporarily unavailable'} }
}

function sum(items) {
  const readings = items.filter(Boolean)
  const result = {known:readings.length,attempts:items.length,input:0,output:0,total:0}
  for (const key of ['input','output','total','cached','uncached','write']) {
    if (!readings.length || readings.some(item=>item[key] === undefined)) continue
    // Codex includes cache reads in input when uncached input is known. agy reports reads separately.
    if (key === 'cached' && readings.some(r=>r.uncached === undefined) &&
        readings.some(r=>r.uncached !== undefined)) continue
    const value = readings.reduce((sum,item)=>sum + item[key],0)
    if (!count(value)) return {known:0,attempts:items.length,input:0,output:0,total:0}
    result[key] = value
  }
  return result
}

function coverage(list) {
  const valid = list.filter(c => !c.conflict && c.usage)
  const readings = valid.map(c => c.usage)
  const split = readings.filter(u => u.cached !== undefined && u.uncached !== undefined)
  const separate = list.filter(c => c.separate)
  const reported = separate.filter(c => !c.conflict && c.usage?.cached !== undefined)
  const input = split.reduce((n,u) => n + u.input,0)
  const result = {split:split.length,splitInput:count(input) ? input : undefined,reported:reported.length}
  if (separate.length) {
    result.reportedAttempts = separate.length
    const read = reported.reduce((n,c) => n + c.usage.cached,0)
    if (reported.length && count(read)) result.reportedRead = read
  }
  const missing = list.find(c => c.conflict || !c.usage)
  if (missing) result.reason = missing.conflict ? 'Conflicting receipts' : missing.reason || 'No valid counts received'
  if (list.length && list.every(c => c.member === list[0].member)) {
    // Show only the latest snapshot. Never sum snapshots across turns or use them in place of missing turn totals.
    const last = list.at(-1)
    if (!last.conflict && last.usage) {
      for (const key of ['snapshotRead','snapshotWrite']) {
        if (last.usage[key] !== undefined) result[key] = last.usage[key]
      }
    }
  }
  return result
}

export function taskUsage(config, rows) {
  const calls = new Map()
  for (const event of rows) {
    const {id,member,op,version,session} = event
    if (event.type === 'request' && ['author','review','consult'].includes(op) && Object.hasOwn(config.members,member)) {
      const stage = op === 'author' && version > 0 ? 'repair' : op
      if (calls.has(id)) calls.get(id).conflict = true
      else calls.set(id,{member,stage,session,separate:!config.native && config.members[member] === 'agy'})
    }
    const call = calls.get(id)
    if (event.type === 'stop' && event.unsent === true && call && member === call.member) {
      if (call.seen || call.unsent) call.conflict = true
      call.unsent = true
    }
    if (event.type === 'response' && call) {
      if (call.seen || call.unsent || !session || member !== call.member || (call.session && session !== call.session)) call.conflict = true
      call.seen = true
      if (!event.stopped) call.usage = memberUsage(config.members[call.member],event.usage)
      else call.reason = 'Stopped before counts were verified'
    }
  }
  const items = [...calls.values()].filter(c => !c.unsent || c.conflict)
  const leader = rows[0]?.type === 'work' && leaderUsage(config)
  if (leader) items.push({member:'leader',stage:'leader',...leader})
  const values = list => sum(list.map(c=>c.conflict ? undefined : c.usage))
  const detail = {total:coverage(items),members:{},stages:{},steps:leader?.steps ?? []}
  const group = (by,ids) => ids.map(id=>{
    const list = items.filter(c=>c[by]===id)
    detail[by+'s'][id] = coverage(list)
    return {id,...values(list)}
  })
  return {
    total:values(items),
    members:group('member',['leader',...Object.keys(config.members)]),
    stages:group('stage',['leader','consult','author','repair','review']).filter(s=>s.attempts),
    coverage:detail
  }
}
