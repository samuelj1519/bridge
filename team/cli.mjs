import { runChild } from './children.mjs'
import { measured } from './usage.mjs'
import { isAbsolute } from 'node:path'
import { agyOptions } from './models.mjs'

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

function check(valid, message = 'invalid CLI event') {
  if (!valid) throw new Error(message)
}

function argumentsFor(kind, session, prompt, choice = {}) {
  if (kind === 'codex') {
    return [
      'exec', '--ignore-user-config', '--skip-git-repo-check', '--json', '-s', 'read-only',
      '--disable', 'shell_tool', '--disable', 'unified_exec',
      ...(choice.model ? ['--model', choice.model] : []),
      ...(choice.effort ? ['-c', 'model_reasoning_effort=' + JSON.stringify(choice.effort)] : []),
      ...(session ? ['resume', session] : []), '-'
    ]
  }
  check(kind === 'agy', 'unknown CLI')
  const {settings, flags} = agyOptions(choice)
  return [
    '--no-server', '--mode', 'plan', '--sandbox', '--disable-slash-commands',
    ...flags, '--settings', JSON.stringify(settings),
    '--print-timeout', '110s', '--output-format', 'stream-json',
    ...(session ? ['--conversation', session] : []), '-p', prompt
  ]
}

function codexUsage(data) {
  if (!data) return
  const { input_tokens: input, output_tokens: output, cached_input_tokens: cached,
    reasoning_output_tokens: reasoning, total_tokens } = data
  if (!Number.isSafeInteger(input) || !Number.isSafeInteger(output) ||
      (reasoning !== undefined && (!Number.isSafeInteger(reasoning) || reasoning < 0 || reasoning > output))) return
  const counts = measured({ input, output, cached, total: total_tokens === undefined ? input + output : total_tokens })
  if (!counts || cached === undefined) return counts
  if (cached <= input) return { ...counts, uncached: input - cached }
}

function agyCounts(data) {
  if (!data) return
  const { input_tokens: input, output_tokens: output, cache_read_tokens: cached,
    thinking_tokens: thinking, total_tokens: total } = data
  if (thinking !== undefined && (!Number.isSafeInteger(thinking) || thinking < 0 || thinking > output)) return
  // agy reports cache reads separately. They can exceed input and must not be subtracted from it.
  return measured({ input, output, cached, total })
}

function agyUsage(done, result, resumed) {
  const turns = result.num_turns
  if (turns !== undefined && (!Number.isSafeInteger(turns) || (resumed ? turns < 2 : turns !== 1))) return
  const current = agyCounts(done)
  if (result.usage === undefined) return current
  // On resume, use this DONE only. hc checks the cumulative delta against the previous result for this session.
  const all = agyCounts(result.usage)
  if (done === undefined && !resumed && turns === 1) return all
  if (!current || !all) return
  for (const key of ['input', 'output', 'cached']) {
    if (current[key] === undefined || all[key] === undefined) continue
    if (resumed ? current[key] > all[key] : current[key] !== all[key]) return
  }
  return current
}

function parse(kind, expected, includeCumulative, choice) {
  let phase = 'start'
  let session
  let text = ''
  let index = -1
  let doneUsage, usage, cumulative, turns
  let modelReport

  function report(data) {
    const model = data.model
    const effort = kind === 'codex' ? data.model_reasoning_effort : data.effort
    if (model == null && effort == null) return
    check((model == null || (typeof model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_(). +:-]{0,126}$/.test(model) &&
      (!choice?.model || model === choice.model) && (!modelReport?.model || model === modelReport.model))) &&
      (effort == null || (typeof effort === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(effort) &&
      (!choice?.effort || effort === choice.effort) && (!modelReport?.effort || effort === modelReport.effort))),
    'The reported worker model differs from the request')
    modelReport = {source:'cli',...modelReport,...(model && {model}),...(effort && {effort})}
  }

  function codex(row) {
    if (phase === 'thread') {
      check(row.type === 'turn.started')
      phase = 'turn'
    } else if (phase === 'turn') {
      check(row.type === 'item.completed' && row.item && !row.item.error)
      if (row.item.type === 'reasoning') return
      check(row.item.type === 'agent_message' && typeof row.item.text === 'string')
      if (row.item.phase === 'commentary') return
      check(row.item.phase === 'final_answer')
      text = row.item.text
      phase = 'answer'
    } else {
      check(phase === 'answer' && row.type === 'turn.completed')
      report(row)
      usage = codexUsage(row.usage)
      phase = 'done'
    }
  }

  function agy(row) {
    if (phase === 'answer') {
      check(row.event === 'result' && row.result?.conversation_id === session, 'invalid CLI result or session')
      check(row.result.status === 'SUCCESS' && !row.result.error && row.result.response === text)
      report(row.result)
      usage = agyUsage(doneUsage, row.result, expected)
      if (includeCumulative && usage) {
        cumulative = agyCounts(row.result.usage)
        turns = row.result.num_turns
      }
      phase = 'done'
      return
    }
    const step = row.step_update
    check(phase !== 'done' && row.event === 'step_update' && step && !step.error)
    check(step.conversation_id === session, 'wrong CLI session')
    check(Number.isSafeInteger(step.step_index) && (phase === 'stream' ? step.step_index === index : step.step_index > index))
    index = step.step_index
    if (phase === 'thread') {
      check(step.step_type === 'user_input' && step.state === 'DONE')
      phase = 'turn'
    } else if (phase === 'turn' && step.step_type === 'system_message') {
      check(step.state === 'DONE')
    } else {
      check(step.step_type === 'agent_response' && ['ACTIVE', 'DONE'].includes(step.state))
      check(step.text_delta === undefined || typeof step.text_delta === 'string')
      text += step.text_delta ?? ''
      if (step.state === 'DONE') doneUsage = step.usage
      phase = step.state === 'DONE' ? 'answer' : 'stream'
    }
  }

  return {
    accept(row) {
      check(!row.error)
      if (phase === 'start') {
        if (kind === 'codex') {
          check(row.type === 'thread.started')
          report(row)
          session = row.thread_id
        } else {
          check(row.event === 'init' && row.init?.permission_mode === 'request-review')
          report(row.init)
          session = row.conversation_id
        }
        check(typeof session === 'string' && uuid.test(session) && (!expected || expected === session), 'wrong CLI session')
        phase = 'thread'
        return
      }
      check((row.thread_id === undefined || row.thread_id === session) &&
        (row.conversation_id === undefined || row.conversation_id === session), 'wrong CLI session')
      if (kind === 'codex') codex(row)
      else agy(row)
    },
    result() {
      check(phase === 'done' && text.trim(), 'incomplete CLI response')
      check(Buffer.byteLength(text) <= 128 * 1024, 'CLI text limit exceeded')
      const result = { session, text }
      if (modelReport) result.modelReport = modelReport
      if (usage) result[kind === 'codex' ? 'cumulative' : 'usage'] = usage
      if (cumulative) Object.assign(result,{cumulative,turns})
      return result
    }
  }
}

export async function runCli({ kind, bin, prompt, session, cwd, env, signal, onProgress, includeCumulative, choice, policy }) {
  signal.throwIfAborted()
  check(isAbsolute(bin) && isAbsolute(cwd) && env && typeof env === 'object', 'invalid CLI launch')
  check(session === null || (typeof session === 'string' && uuid.test(session)), 'invalid CLI session')
  check(typeof prompt === 'string' && prompt.trim() && !prompt.includes('\0') && Buffer.byteLength(prompt) <= 96 * 1024, 'invalid CLI prompt')
  const args = argumentsFor(kind, session, prompt, choice)
  const parser = parse(kind, session, includeCumulative, choice)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  let received = 0, next = 0
  function consume(line) {
    let row
    try { row = JSON.parse(line) } catch { throw new Error('invalid CLI JSON') }
    check(row && typeof row === 'object')
    parser.accept(row)
    if (!onProgress) return
    if (kind === 'codex') {
      if (row.type === 'turn.started') onProgress('Codex started the turn')
      if (row.type === 'item.completed' && row.item.type === 'agent_message' &&
          row.item.phase === 'commentary') onProgress('Codex sent a progress update')
    } else if (row.event === 'step_update' && row.step_update.step_type === 'user_input') {
      onProgress('agy registered the input')
    } else if (row.event === 'step_update' && row.step_update.step_type === 'agent_response') {
      received += Buffer.byteLength(row.step_update.text_delta ?? '')
      if (Date.now() >= next && received) {
        onProgress('Received agy response data ' + received + ' bytes')
        next = Date.now() + 200
      }
    }
  }
  const code = await runChild({
    bin: policy ? '/usr/bin/sandbox-exec' : bin,
    args: policy ? ['-p', policy, bin, ...args] : args, cwd, env, signal, limit: 2 * 1024 * 1024,
    input: kind === 'codex' ? prompt : undefined,
    stdout(chunk) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n')
      pending = lines.pop()
      for (const line of lines) consume(line)
    }
  })
  check(code === 0, 'CLI exited unsuccessfully')
  pending += decoder.decode()
  if (pending) consume(pending)
  return parser.result()
}
