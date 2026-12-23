import { createWork, correction, requestFor, validText } from './work.mjs'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function parse(body, team) {
  const { step, ...input } = body ?? {}
  if (!Number.isSafeInteger(step) || step < 0) return
  const size = Object.keys(input).length
  if (step === 0) {
    if (size === 1 && validText(input.goal, 4096)) return input
  } else if (size === (input.op === 'deliver' ? 2 : 4)) {
    return requestFor(input, team)
  }
}

export function createSession({ config, dispatch, check, finish, record }) {
  const { root, source, members } = config
  const team = new Map(Object.entries(members))
  const history = []
  const calls = new Map()
  const lifetime = new AbortController()
  let owner, goal, work
  let busy = false
  function stop() {
    lifetime.abort()
    work?.stop()
  }

  async function send(job) {
    const reply = await dispatch(job)
    if (reply?.session?.toLowerCase() === owner.toLowerCase()) throw Error('Worker and leader share a session')
    return reply
  }

  async function submit(envelope, external) {
    const { thread, call, body } = envelope ?? {}
    const next = history.length
    const reject = message => ({ ok: false, next, delivered: false, stopped: lifetime.signal.aborted, message })
    if (typeof thread !== 'string' || !uuid.test(thread) || !validText(call, 256) ||
        (owner && thread !== owner)) return reject('Conversation or tool call ID mismatch')
    if (busy) return reject('Wait for the previous action to finish')
    if (external?.aborted) stop()
    if (lifetime.signal.aborted) return reject('This run has stopped')
    const id = thread + '/' + call
    const step = body?.step
    if (calls.has(id) && calls.get(id) !== step) return reject('Tool call ID conflicts with the original action')
    // Reserve the call ID before validation so a rejected request cannot be rewritten under the same ID.
    if (!calls.has(id)) calls.set(id, -1)
    const request = parse(body, team)
    if (!request || step > next) {
      if (work && step === next && !request) {
        const { version } = work.status()
        return { ...reject(correction(body, team, version)), version }
      }
      return reject('Action or step mismatch')
    }
    const key = JSON.stringify(request)
    const prior = history[step]
    if (prior && prior.key !== key) return reject('Step conflicts with the original action')
    calls.set(id, step)
    if (prior) return prior.result
    if (history.at(-1)?.result.delivered) return reject('Already delivered')
    if (step > 16) {
      stop()
      return reject('The team has used all 16 actions')
    }
    busy = true
    try {
      const signal = external ? AbortSignal.any([lifetime.signal, external]) : lifetime.signal
      const result = await execute({ session: thread, step, id: call }, request, signal)
      if (result.stopped) stop()
      else if (!result.delivered) signal.throwIfAborted()
      const reply = { ...result, next: next + 1 }
      history.push({ key, result: reply })
      return reply
    } catch {
      stop()
      return reject('Run stopped after an interruption or unconfirmed receipt')
    } finally {
      busy = false
    }
  }

  async function execute(identity, request, signal) {
    const { session: thread, step, id } = identity
    if (step === 0) {
      owner = thread
      goal = request.goal
      work = createWork({ root, source, members, goal, dispatch: send, check, coordinator: 'Codex Desktop', compact:config.compact,native:config.native })
      record({ type: 'input', ...identity, source: 'user' })
      return { ok: true, source, members, version: 0 }
    }
    const { op, member, version } = request
    record({ type: 'call', ...identity, op, version, ...(member && { member }) })
    const result = await work.act({ ...request, id }, signal)
    const { ok, delivered, stopped } = result
    record({ type: 'result', ...identity, ok, version: result.version, delivered, stopped })
    if (!delivered) return result
    signal.throwIfAborted()
    const receipt = await finish({ goal, thread, signal })
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || !Object.keys(receipt).length) {
      throw Error('Missing delivery receipt')
    }
    return { ...result, receipt }
  }

  return { submit, stop }
}
