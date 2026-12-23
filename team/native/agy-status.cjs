const { appendFileSync, constants, readFileSync } = require('node:fs')
const { join } = require('node:path')

// The status line also contains account and quota details. Record usage and model name separately against the current receipt.
try {
  const data = JSON.parse(readFileSync(0, 'utf8'))
  const cwd = join(__dirname, '..', 'members', 'agy')
  const hooks = readFileSync(join(__dirname, 'agy-events.jsonl'), 'utf8').trim().split('\n')
  const latest = hooks.at(-1)
  if (!latest || data.cwd !== cwd || data.workspace?.current_dir !== cwd) return
  const event = JSON.parse(latest)
  const { conversationId, inputHash, hookEventName } = event
  if (event.cwd !== cwd || data.conversation_id !== conversationId || data.session_id !== conversationId ||
      data.agent_state !== 'idle' || !['Stop','PostInvocation'].includes(hookEventName)) return
  const window = data.context_window
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null
  const row = { conversationId, inputHash, hookEventName, count: hooks.length, state: data.agent_state,
    input: count(window?.total_input_tokens), output: count(window?.total_output_tokens) }
  if (window?.current_usage) {
    row.snapshotRead = count(window.current_usage.cache_read_input_tokens)
    row.snapshotWrite = count(window.current_usage.cache_creation_input_tokens)
  }
  const flag = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW
  try {
    appendFileSync(join(__dirname, 'agy-usage.jsonl'), JSON.stringify(row) + '\n', { flag, mode: 0o600 })
  } catch { /* A usage error must not prevent model verification. */ }
  const model = data.model?.display_name
  const effort = data.model?.effort
  if (typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_(). +:-]{0,126}$/.test(model)) {
    const option = {conversationId, inputHash, hookEventName, count:hooks.length, model}
    if (typeof effort==='string' && /^[a-z]{1,12}$/.test(effort)) option.effort = effort
    appendFileSync(join(__dirname,'agy-model.jsonl'), JSON.stringify(option)+'\n', {flag,mode:0o600})
  }
} catch {
  // If status data is unavailable, preserve the work receipt and never print raw events.
}
