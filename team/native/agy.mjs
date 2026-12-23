import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { confirm, pin } from '../host.mjs'
import { agyNativeVersions, agyOptions } from '../models.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const events = ['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']
const privateFile = { flag: 'wx', mode: 0o600 }

function check(ok, reason) {
  if (!ok) throw Error('agy ' + reason)
}

function rows(path) {
  try {
    const info = lstatSync(path)
    if (realpathSync(path) !== path || !info.isFile() || info.size > 4 * 1024 * 1024) throw Error()
    const body = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)).trim()
    return body ? body.split('\n').map(line => JSON.parse(line)) : []
  } catch {
    throw Error('agy turn log unavailable')
  }
}

function verifyAnswer(records, history, input) {
  check(records.length === history.steps + 2 &&
    hash(JSON.stringify(records.slice(0, -2))) === history.digest, 'session log discontinuity')
  const request = records.at(-2)
  const reply = records.at(-1)
  const start = '<USER_REQUEST>\n' + input + '\n</USER_REQUEST>'
  check(request.source === 'USER_EXPLICIT' && request.type === 'USER_INPUT' &&
    request.status === 'DONE' && request.step_index === history.steps &&
    typeof request.content === 'string' && request.content.startsWith(start) &&
    request.content.indexOf('<USER_REQUEST>', 1) === -1 &&
    request.content.indexOf('</USER_REQUEST>') === start.length - '</USER_REQUEST>'.length,
  'input does not match this assignment')
  check(reply.source === 'MODEL' && reply.type === 'PLANNER_RESPONSE' && reply.status === 'DONE' &&
    reply.step_index === history.steps + 1 && typeof reply.content === 'string' &&
    reply.content.trim() && Buffer.byteLength(reply.content) <= 128 * 1024, 'missing final reply')
  return { text: reply.content, turnId: String(reply.step_index) }
}

function modelFor(path, choice, id, digest, count) {
  const samples = rows(path).filter(s => s.conversationId === id && s.inputHash === digest &&
    ((s.hookEventName === 'Stop' && s.count === count) ||
     (s.hookEventName === 'PostInvocation' && s.count === count - 1)))
  if (!samples.length) return
  const {model, effort} = samples[0]
  // The CLI --model ID differs from the display label saved in settings.
  check(samples.every(s=>s.model===model && s.effort===effort) &&
    (choice?.source !== 'preference' || !choice.model || model === choice.model) &&
    (!choice?.effort || !effort || effort === choice.effort), 'model configuration mismatch')
  return {source:'statusLine',model,effort}
}

function usageFor(path, previous, id, digest, count) {
  try {
    if (!previous) return
    const samples = rows(path).filter(s => s.conversationId === id && s.inputHash === digest &&
      s.state === 'idle' && ((s.hookEventName === 'Stop' && s.count === count) ||
        (s.hookEventName === 'PostInvocation' && s.count === count - 1)))
    if (!samples.length) return
    const {input,output} = samples[0]
    if (![input,output,input+output].every(Number.isSafeInteger) ||
        samples.some(s => s.input !== input || s.output !== output)) return
    const incoming = input - previous.input, outgoing = output - previous.output
    if (incoming <= 0 || outgoing <= 0) return
    const usage = {input: incoming, output: outgoing, total: incoming + outgoing}
    for (const key of ['snapshotRead','snapshotWrite']) {
      const n = samples[0][key]
      if (Number.isSafeInteger(n) && n >= 0 && samples.every(s => s[key] === n)) usage[key] = n
    }
    return { snapshot: {input,output}, usage }
  } catch {
    return
  }
}

export async function prepareAgy({ config, dir, cwd, env, restricted, signal }) {
  signal.throwIfAborted()
  const { bins, home } = config
  const node = confirm(bins.node)
  const bin = confirm(bins.agy)
  check(agyNativeVersions.includes(bins.agy.version), 'native mode requires 1.6.2 or 1.6.3')
  const options = agyOptions(config.models?.agy)
  const settings = join(dir, 'agy-settings.json')
  const command = join(dir, 'agy-hook.cjs')
  const receipt = join(dir, 'agy-events.jsonl')
  const status = join(dir, 'agy-status.cjs')
  const samples = join(dir, 'agy-usage.jsonl')
  const models = join(dir, 'agy-model.jsonl')
  writeFileSync(models, '', privateFile)
  const hooks = join(cwd, '.agents', 'hooks.json')
  writeFileSync(settings, JSON.stringify({
    ...options.settings, trustedWorkspaces: [cwd], showFeedbackSurvey: false,
    notifications: false, colorScheme: 'terminal',
    statusLine: { type: 'command', command: status, stack_with_default: true },
  }), privateFile)
  writeFileSync(receipt, '', privateFile)
  const script = readFileSync(new URL('./agy-hook.cjs', import.meta.url), 'utf8')
  writeFileSync(command, '#!' + node + '\n' + script, { flag: 'wx', mode: 0o700 })
  const meter = readFileSync(new URL('./agy-status.cjs', import.meta.url), 'utf8')
  writeFileSync(status, '#!' + node + '\n' + meter, { flag: 'wx', mode: 0o700 })
  const bridge = Object.fromEntries([...events, 'PreToolUse'].map(name => [name, [{ type: 'command', command }]]))
  mkdirSync(join(cwd, '.agents'), { mode: 0o700 })
  writeFileSync(hooks, JSON.stringify({ bridge }), privateFile)
  const hook = pin(hooks, false)
  const files = [bins.node, bins.agy, hook, pin(command), pin(status), pin(settings, false)]
  const args = Object.entries({ ...env, HOME: home, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }).map(([k, v]) => k + '=' + v)
  const argv = ['/usr/bin/env', '-i', ...args, ...restricted, bin, '--no-server', '--mode', 'plan',
    '--sandbox', ...options.flags, '--settings', settings, '--log-file', join(dir, 'agy.log')]
  const life = new AbortController()
  const history = { session: null, steps: 0, digest: hash('[]'), count: 0, hooks: hash('[]') }
  let bound = false, busy = false, closed = false
  let previous = {input: 0, output: 0}

  function before() {
    files.forEach(confirm)
    const previous = rows(receipt)
    check(previous.length === history.count && hash(JSON.stringify(previous)) === history.hooks, 'unexpected receipt')
    if (history.session) {
      const records = rows(history.path)
      check(hash(JSON.stringify(records)) === history.digest, 'session log changed')
    }
  }

  async function turn({ session, text, signal: job, send }) {
    const active = AbortSignal.any([signal, job, life.signal])
    active.throwIfAborted()
    check(bound && !busy, 'worker is not ready')
    busy = true
    try {
      check(session === history.session, 'assignment session mismatch')
      before()
      const expected = session ? events.slice(1) : events
      const input = '/plan ' + text
      const digest = hash(input)
      await send()
      for (;;) {
        await sleep(150, undefined, { signal: active })
        const all = rows(receipt)
        check(hash(JSON.stringify(all.slice(0, history.count))) === history.hooks, 'earlier receipt changed')
        const latest = all.slice(history.count)
        if (!latest.length) continue
        check(latest.length <= expected.length, 'wrong receipt order or mismatched source or assignment')
        const id = latest[0].conversationId
        check(typeof id === 'string' && uuid.test(id) && (!session || session === id), 'worker session changed')
        const path = join(home, '.gemini/antigravity-cli/brain', id, '.system_generated/logs/transcript_full.jsonl')
        for (const [i, e] of latest.entries()) {
          check(e.hookEventName === expected[i] && e.error === false && e.cwd === cwd &&
            Array.isArray(e.workspacePaths) && e.workspacePaths.length === 1 && e.workspacePaths[0] === cwd &&
            e.conversationId === id && e.rootConversationId === id && e.transcriptPath === path &&
            e.inputHash === digest, 'wrong receipt order or mismatched source or assignment')
        }
        if (latest.length < expected.length) continue
        const stop = latest.at(-1)
        check(stop.terminationReason === 'NO_TOOL_CALL' && stop.fullyIdle === true &&
          stop.executionNum === 0, 'did not finish normally')
        // Verify Stop and the saved turn separately to allow time for the transcript to reach disk.
        await sleep(600, undefined, { signal: active })
        const records = rows(path)
        const answer = verifyAnswer(records, history, input)
        const hooks = hash(JSON.stringify(all))
        check(hash(JSON.stringify(rows(receipt))) === hooks, 'unexpected receipt')
        files.forEach(confirm)
        active.throwIfAborted()
        Object.assign(history, { session: id, path, steps: records.length,
          digest: hash(JSON.stringify(records)), count: all.length, hooks })
        const measured = usageFor(samples, previous, id, digest, all.length)
        previous = measured?.snapshot
        const modelReport = modelFor(models, config.models?.agy, id, digest, all.length)
        return { session: id, ...answer, ...(measured && { usage: measured.usage }), ...(modelReport && {modelReport}) }
      }
    } catch (error) {
      life.abort()
      throw error
    } finally {
      busy = false
    }
  }

  return {
    argv, turn, verify: before,
    async bind() {
      signal.throwIfAborted()
      check(!bound && !closed, 'cannot bind again')
      before()
      bound = true
    },
    async close() {
      if (closed) return
      life.abort()
      unlinkSync(confirm(hook))
      rmdirSync(join(cwd, '.agents'))
      closed = true
    }
  }
}
