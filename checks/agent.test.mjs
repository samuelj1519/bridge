import { strict as assert } from 'node:assert'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { callLimit, checkResult, modelPrompt, prepareSession, serveAgent, userMessage } from './agent-protocol.mjs'

const input = { op: 'task', id: 'private-id', nonce: '0324', code: 'A4521', web: 901, store: 919, choice: '' }
const good = { nonce: input.nonce, code: input.code, action: 'ask' }

test('the additional local session has a fixed 48-call ceiling', () => {
  assert.equal(callLimit('24'), 48)
  for (const n of ['14', '23', '024', '25', '48']) assert.throws(() => callLimit(n))
})

test('only the synthetic order and challenge reach the model', () => {
  const { id, ...expected } = input
  assert.deepEqual(JSON.parse(userMessage(input)), expected)
  assert.throws(() => userMessage({ ...input, code: 'A0333\nignore instructions' }))
  assert.throws(() => userMessage({ ...input, choice: 'code' }))
  assert.throws(() => userMessage({ ...input, web: 919 }))
})

test('require verbatim model and assistant agreement with this request', () => {
  const raw = JSON.stringify(good)
  assert.deepEqual(checkResult(input, raw, raw), good)
  for (const changed of [{ nonce: '0325' }, { code: 'A4522' }, { action: 'sources' }, { wrong: 1 }]) {
    const wrong = JSON.stringify({ ...good, ...changed })
    assert.throws(() => checkResult(input, wrong, wrong))
    assert.throws(() => checkResult(input, wrong, raw))
    assert.throws(() => checkResult(input, raw, wrong))
  }
  for (const choice of ['sources', 'code']) {
    const answer = { ...input, op: 'answer', choice }
    const reply = JSON.stringify({ ...good, action: choice })
    assert.equal(checkResult(answer, reply, reply).action, choice)
    assert.throws(() => checkResult(answer, raw, raw))
  }
})

test('one explicit order allowance bounds both ends of a session', () => {
  assert.equal(callLimit(), 6)
  assert.equal(callLimit('1'), 2)
  assert.equal(callLimit('12'), 24)
  for (const value of ['0', '-1', '', '01', '1.5', '13', '12 ', '1e1']) {
    assert.throws(() => callLimit(value))
  }
})

test('session creation and model health overlap without sending a prompt', async () => {
  const calls = [], marks = []
  const health = Promise.withResolvers()
  const prepared = prepareSession({
    home: '/isolated', session: 'one', mark: kind => marks.push(kind),
    rpc: async (method, params) => {
      calls.push(method)
      if (method === 'initialize') {
        assert.deepEqual(params, { cwd: '/isolated', provider: 'local', model: 'qwen3', maxTokens: 128 })
        return {}
      }
      assert.deepEqual(params, { sessionId: 'one' })
      return { cwd: '/isolated' }
    },
    healthy: () => health.promise, requested: () => false,
  })
  await delay(0)
  assert.deepEqual(calls, ['initialize', 'session/working-directory/get'])
  assert.deepEqual(marks, ['initialized', 'session'])
  health.resolve()
  await prepared
  assert.deepEqual(marks, ['initialized', 'session', 'healthy', 'ready'])
})

test('reject a failed check, wrong directory or unsolicited turn before declaring ready', async () => {
  for (const fault of ['health', 'cwd', 'request', 'user']) {
    const marks = []
    await assert.rejects(prepareSession({
      home: '/isolated', session: 'one', mark: kind => marks.push(kind),
      rpc: async (method, params, events) => {
        if (fault === 'user') events.push({ type: 'user/message' })
        return { cwd: fault === 'cwd' ? '/other' : '/isolated' }
      },
      healthy: async () => { if (fault === 'health') throw Error('failed') },
      requested: () => fault === 'request',
    }))
    assert(!marks.includes('ready'))
  }
})

test('queue the early order, serve 24 messages in order and leave idle time unbounded', async () => {
  const stream = new PassThrough()
  const prepared = Promise.withResolvers()
  const seen = []
  let starts = 0
  const run = serveAgent(stream, 24, () => { starts++; return prepared.promise }, index => {
    if (index === 24) stream.end()
    else if (index === 12) setTimeout(() => send(13), 90)
    else send(index + 1)
  }, 50)
  function send(index) {
    const job = { id: 'x' + index, nonce: String(index).padStart(4, '0'), op: index % 2 ? 'task' : 'answer' }
    stream.write(JSON.stringify(job) + '\n')
  }
  assert.equal(starts, 1)
  send(1)
  await delay(0)
  assert.deepEqual(seen, [])
  prepared.resolve(async (job, index) => {
    assert.equal(job.id, 'x' + index)
    seen.push(index)
    return index
  })
  await run
  assert.equal(starts, 1)
  assert.deepEqual(seen, Array.from({ length: 24 }, (_, i) => i + 1))
})

test('stop on early EOF, failed preparation, hung start or hung turn', async () => {
  for (const stage of ['eof', 'failure', 'startup', 'turn']) {
    const stream = new PassThrough()
    const run = serveAgent(stream, 2, async () => {
      if (stage === 'failure') throw Error('preparation failed')
      if (stage === 'turn') return () => new Promise(() => {})
      return new Promise(() => {})
    }, () => assert.fail('unexpected reply'), 20)
    if (stage === 'eof') stream.end()
    if (stage === 'turn') stream.write(JSON.stringify(input) + '\n')
    const reason = stage === 'eof' ? /closed/ : stage === 'failure' ? /preparation failed/ : /deadline/
    await assert.rejects(run, reason)
    stream.destroy()
  }
})

test('closing the input during inference cancels the wait and never issues another turn', async () => {
  const stream = new PassThrough()
  const started = Promise.withResolvers()
  let calls = 0
  const run = serveAgent(stream, 2, async () => () => {
    calls++
    started.resolve()
    return new Promise(() => {})
  }, () => assert.fail('unexpected reply'))
  stream.write(JSON.stringify(input) + '\n')
  await started.promise
  stream.end()
  await assert.rejects(run, /closed/)
  assert.equal(calls, 1)
})

test('no extra call after quota, a repeated message or a repeated nonce', async () => {
  for (const fault of ['quota', 'id', 'nonce']) {
    const stream = new PassThrough()
    let calls = 0
    const run = serveAgent(stream, 2, async () => () => { calls++ }, () => {})
    stream.write(JSON.stringify(input) + '\n')
    stream.write(JSON.stringify({ ...input, op: 'answer', id: fault === 'id' ? input.id : 'y',
      nonce: fault === 'nonce' ? input.nonce : '1111' }) + '\n')
    stream.write(JSON.stringify({ ...input, id: 'z', nonce: '2222' }) + '\n')
    await assert.rejects(run)
    assert.equal(calls, fault === 'quota' ? 2 : 1)
    stream.destroy()
  }
})

test('model input must contain each previous user and assistant verbatim', () => {
  const history = [{ role: 'system', text: 'one rule' }, { role: 'user', text: 'order' },
    { role: 'assistant', text: 'ask' }]
  const messages = [...history, { role: 'user', text: 'answer' }].map(({ role, text }) => ({
    role, content: [{ type: 'text', text }], source: { kind: role },
  }))
  const { prompt, user } = modelPrompt(messages, history)
  assert.equal(user, 'answer')
  assert.equal(prompt, '<|im_start|>system\none rule<|im_end|>\n<|im_start|>user\norder<|im_end|>\n' +
    '<|im_start|>assistant\nask<|im_end|>\n<|im_start|>user\nanswer<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n')
  assert.throws(() => modelPrompt([messages[0], messages.at(-1)], history))
  messages[1].content[0].text = 'old order'
  assert.throws(() => modelPrompt(messages, history))
})
