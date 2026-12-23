import {existsSync, readdirSync, readFileSync} from 'node:fs'
import {basename, join} from 'node:path'
import {taskUsage} from './usage.mjs'

const unavailable = { text: '', sampledAt: 0, truncated: false, state: 'stale' }
const read = path => JSON.parse(readFileSync(path, 'utf8'))

function screen(dir, ticket, ended, native) {
  const {address} = ticket
  try {
    const frame = read(join(dir, 'screen.json'))
    if (['workId', 'token', 'id', 'member', 'address', 'pid', 'created'].some(k => frame[k] !== ticket[k])) {
      return {address, ...unavailable}
    }
    const {sampledAt, text, truncated} = frame
    let {state} = frame
    if (!['live', 'finished', 'stale'].includes(state) || typeof text !== 'string' ||
        (frame.native === true) !== native || (native && !text.startsWith('Assignment summary')) ||
        !Number.isSafeInteger(sampledAt) || sampledAt < 0 || sampledAt > Date.now() + 1000) {
      return {address, ...unavailable}
    }
    if (state === 'live' && (ended || Date.now() - sampledAt > 1600)) state = 'stale'
    return {address, state, sampledAt, text, truncated: !!truncated}
  } catch (error) {
    return {address, ...unavailable, state: !ended && error.code === 'ENOENT' ? 'waiting' : 'stale'}
  }
}

function screens({root, workId, members, native = false}, ended) {
  const jobs = join(root, 'jobs')
  const map = new Map()
  if (!existsSync(jobs)) return map
  for (const entry of readdirSync(jobs, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue
    const dir = join(jobs, entry.name)
    const path = join(dir, 'request.json')
    if (!existsSync(path)) continue
    const ticket = read(path)
    if (ticket.workId !== workId || ticket.token !== entry.name || !Object.hasOwn(members, ticket.member) ||
        ticket.kind !== members[ticket.member] || !/^t[0-9a-z]+$/.test(ticket.address)) continue
    const frame = {member: ticket.member, ...screen(dir, ticket, ended, native)}
    if (native) frame.token = ticket.token
    map.set(ticket.id, frame)
  }
  return map
}

// Use the run log for assignment order and check results. Terminals provide frames only.
export function readBoard(config, {state, message, guide}) {
  const {root, members, sourceName, input} = config
  const team = new Map(Object.entries(members).map(([id, kind]) => [id, {id, kind, jobs: []}]))
  const board = {state, message, guide, members: [...team.values()], version: 0,
    sourceName: sourceName ?? basename(input?.path ?? ''), updatedAt: 0, selfPassed: false, reviewPassed: false}
  if (config.native) board.native = true
  board.leader = input ? 'Codex Desktop' : 'DSH'
  board.usage = taskUsage(config, [])
  try {
    const path = join(root, 'work.jsonl')
    if (!existsSync(path)) return board
    const ended = state === 'complete' || state === 'failed'
    const frames = screens(config, ended)
    const requests = new Map()
    const rows = readFileSync(path, 'utf8').trimEnd().split('\n').map(JSON.parse)
    board.usage = taskUsage(config, rows)
    for (const event of rows) {
      const {type, member, id, op, version} = event
      board.updatedAt = Math.max(board.updatedAt, Date.parse(event.at) || 0)
      if (type === 'request' && op !== 'deliver') {
        const frame = frames.get(id)
        const job = {op, version, task: event.task, ...unavailable, address: '', state: ended ? 'stale' : 'waiting'}
        if (frame?.member === member) {
          Object.assign(job, frame)
          board.updatedAt = Math.max(board.updatedAt, job.sampledAt)
        }
        team.get(member).jobs.push(job)
        requests.set(id, job)
      } else if (type === 'check') {
        const job = requests.get(id)
        if (job?.op === op && team.get(member)?.jobs.includes(job)) {
          job.check = {version, ok: event.ok, output: event.output}
        }
      } else if (type === 'requirements') {
        board.needsRevision = true
        board.selfPassed = board.reviewPassed = false
      } else if (type === 'result') {
        board.version = version
        if (event.kind === 'proposal') board.needsRevision = false
        if (board.needsRevision) continue
        board.selfPassed = event.selfPassed
        board.reviewPassed = event.reviewPassed
      }
    }
    return board
  } catch {
    return null
  }
}
