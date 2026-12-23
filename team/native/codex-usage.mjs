import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

function counts({input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: total}) {
  if (![input, cached, output, total].every(n => Number.isSafeInteger(n) && n >= 0) ||
      cached > input || input + output !== total) throw Error('Invalid Codex token count')
  return {input, cached, output, total, uncached:input - cached}
}

// In 0.179.0 token_count has no turn ID. Take only consecutive deltas within verified native turn boundaries.
function measured(lines, threadId, cwd, history) {
  const {type:kind, payload:meta} = JSON.parse(lines[0])
  if (kind !== 'session_meta' || meta.id !== threadId || meta.cwd !== cwd ||
      meta.forked_from_id || meta.parent_thread_id || (meta.session_id && meta.session_id !== threadId)) return
  let index = 0, active, start, usage
  let current = {input:0, cached:0, output:0, total:0, uncached:0}
  const delta = (a,b) => Object.fromEntries(Object.keys(a).map(k => [k,a[k]-b[k]]))
  for (let i=1;i<lines.length;i++) {
    const {type,payload} = JSON.parse(lines[i])
    if (type === 'session_meta') return
    if (type === 'turn_context' && payload.turn_id && payload.turn_id !== active) return
    if (type !== 'event_msg') continue
    if (payload.type === 'task_started') {
      if (active || !payload.turn_id || payload.turn_id !== history[index]?.id) return
      active = payload.turn_id
      start = current
    } else if (payload.type === 'token_count' && payload.info) {
      const next = counts(payload.info.total_token_usage)
      const change = delta(next,current)
      if (Object.values(change).every(n => n === 0)) continue
      if (!active || (payload.turn_id && payload.turn_id !== active)) return
      const last = counts(payload.info.last_token_usage)
      if (Object.keys(change).some(k => change[k] !== last[k])) return
      current = next
    } else if (payload.type === 'task_complete') {
      if (!active || active !== payload.turn_id || current === start) return
      usage = delta(current,start)
      const prior = history[index].usage
      if (index < history.length - 1 && !prior) return
      if (prior && Object.keys(usage).some(k => prior[k] !== usage[k])) return
      index++
      active = undefined
    } else if (payload.type === 'turn_aborted' || payload.type === 'thread_rolled_back') return
  }
  if (!active && index === history.length) return usage
}

export function codexUsage({path, home, cwd, threadId, history}) {
  const prefix = join(home,'sessions') + '/'
  if (!path.startsWith(prefix) || !/^\d{4}\/\d\d\/\d\d\/rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-[a-f\d-]{36}\.jsonl$/.test(path.slice(prefix.length)) ||
      !path.endsWith('-'+threadId+'.jsonl')) return
  try {
    if (realpathSync(path) !== path) return
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1 || info.size > 8 * 1024 * 1024) return
      const raw = new TextDecoder('utf8',{fatal:true}).decode(readFileSync(fd))
      return measured(raw.trimEnd().split('\n'),threadId,cwd,history)
    } finally { closeSync(fd) }
  } catch {
    // Missing, incomplete or conflicting usage data does not affect the outcome.
  }
}
