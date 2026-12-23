import assert from 'node:assert/strict'
import http from 'node:http'
import { createInterface } from 'node:readline'

export function callLimit(orders = '3') {
  assert.match(orders, /^(?:[1-9]|1[0-2]|24)$/)
  return 2 * Number(orders)
}

export async function prepareSession({ home, session, rpc, healthy, requested, mark }) {
  const events = []
  async function initialize() {
    await rpc('initialize', { cwd: home, provider: 'local', model: 'qwen3', maxTokens: 128 }, events)
    mark('initialized')
    const { cwd } = await rpc('session/working-directory/get', { sessionId: session }, events)
    assert.equal(cwd, home, 'unexpected SDK working directory')
    mark('session')
  }
  await Promise.all([initialize(), healthy().then(() => mark('healthy'))])
  assert(!events.some(e => ['user/message', 'assistant/message', 'assistant/attempt'].includes(e.type)))
  assert(!requested(), 'model called during preparation')
  mark('ready')
}

export function modelPrompt(messages, history) {
  const rows = messages.map(({ role, source, content }) => {
    if (role === 'user') assert.equal(source.kind, 'user')
    assert(content.every(block => block.type === 'text'))
    return { role, text: content.map(block => block.text).join('') }
  })
  assert.equal(rows.at(-1).role, 'user')
  assert.deepEqual(rows.slice(0, -1), history, 'session history changed')
  const prompt = rows.map(({ role, text }) => '<|im_start|>' + role + '\n' + text + '<|im_end|>\n').join('') +
    '<|im_start|>assistant\n<think>\n\n</think>\n\n'
  return { prompt, user: rows.at(-1).text }
}

export async function serveAgent(input, limit, prepare, reply, timeout = 55000) {
  const lines = createInterface({ input })
  // Attach the iterator before preparation so an early first order is buffered.
  const jobs = lines[Symbol.asyncIterator]()
  async function bounded(work) {
    assert(!lines.closed, 'input closed while agent was busy')
    const guard = Promise.withResolvers()
    const closed = () => guard.reject(Error('input closed while agent was busy'))
    lines.once('close', closed)
    const timer = setTimeout(() => guard.reject(Error('agent deadline exceeded')), timeout)
    try {
      return await Promise.race([work(), guard.promise])
    } finally {
      clearTimeout(timer)
      lines.off('close', closed)
    }
  }

  try {
    const ask = await bounded(prepare)
    const ids = new Set()
    const nonces = new Set()
    let index = 0
    for await (const line of jobs) {
      const job = JSON.parse(line)
      assert(index < limit && job.op === (index % 2 === 0 ? 'task' : 'answer'))
      assert(job.id && !ids.has(job.id) && !nonces.has(job.nonce))
      ids.add(job.id)
      nonces.add(job.nonce)
      reply(await bounded(() => ask(job, ++index)))
    }
    assert.equal(index, limit, 'input closed before the last answer')
  } finally {
    lines.close()
  }
}

export function userMessage({ op, nonce, code, web, store, choice = '' }) {
  assert(typeof nonce === 'string' && /^[0-9]{4}$/.test(nonce))
  assert(typeof code === 'string' && /^A[0-9]{4}$/.test(code))
  assert([web, store].every(n => Number.isInteger(n) && n > 0 && n <= 999999) && web !== store)
  assert((op === 'task' && choice === '') || (op === 'answer' && ['sources', 'code'].includes(choice)))
  return JSON.stringify({ op, web, store, nonce, code, choice })
}

export function checkResult(input, raw, assistant) {
  assert.equal(raw, assistant)
  const result = JSON.parse(raw)
  assert.deepEqual(result, {
    nonce: input.nonce, code: input.code, action: input.op === 'task' ? 'ask' : input.choice,
  })
  return result
}

export function localRequest(socketPath, path, body, signal) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath, path, signal, agent: false, method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
    }, res => {
      let data = ''
      res.setEncoding('utf8')
      res.on('error', reject)
      res.on('data', part => { data += part })
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(data) })
        } catch (err) {
          reject(err)
        }
      })
    })
    req.on('error', reject)
    req.end(body && JSON.stringify(body))
  })
}
