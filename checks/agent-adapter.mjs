import assert from 'node:assert/strict'
import { appendFileSync, constants } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { callLimit, localRequest, modelPrompt } from './agent-protocol.mjs'

const dsh = createRequire('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/package.json')
assert.equal(dsh('./package.json').version, '0.3.0-rc.4')
const { LlmAdapter, isAgentLoopRequest, resolveRetryPolicy } =
  await import(pathToFileURL(dsh.resolve('@deepseek-ai/dsh-llm')))

// One grammar for all requests. It supplies no sample digits or selected action.
const grammar = 'root ::= "{\\"nonce\\":\\"" [0-9]{4} "\\",\\"code\\":\\"A" [0-9]{4} "\\",\\"action\\":\\"" ("ask" | "sources" | "code") "\\"}"'
const record = row => appendFileSync(process.env.AGENT_TRACE,
  JSON.stringify({ session: process.env.AGENT_SESSION, sdkPid: process.pid,
    t: Date.now(), ns: Number(process.hrtime.bigint()), ...row }) + '\n',
  { flag: constants.O_WRONLY | constants.O_APPEND })

export const name = 'bridge-local-model'
export const inject = ['llm']

export function apply(ctx) {
  const limit = callLimit(process.env.AGENT_ORDERS)
  const history = [{ role: 'system', text: process.env.DSH_SYSTEM_PROMPT }]
  const calls = new Set()
  ctx.on('llm/stream', (options, next) => {
    assert(isAgentLoopRequest(options) && !options.purpose)
    assert.equal(options.sessionId, process.env.AGENT_SESSION)
    assert(!options.tools?.length)
    return next()
  })

  class Local extends LlmAdapter {
    providerRetryPolicy() {
      return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'bridge')
    }
    async resolveModel(provider, model) {
      assert.equal(model, 'qwen3')
      return { provider, id: model, name: model, contextWindow: 4096 }
    }
    async *stream({ messages, sessionId, signal, tools, purpose }) {
      assert.equal(sessionId, process.env.AGENT_SESSION)
      assert(!tools?.length && !purpose)
      const last = messages.at(-1)
      assert(last.id && !calls.has(last.id) && calls.size < limit)
      const { prompt, user } = modelPrompt(messages, history)
      calls.add(last.id)
      record({ kind: 'request', messageId: last.id, prompt })
      const start = performance.now()
      const { status, data } = await localRequest(process.env.AGENT_SOCKET, '/completion', {
        prompt, grammar, temperature: 0, n_predict: 128, stream: false, cache_prompt: true,
      }, signal)
      const ms = performance.now() - start
      record({ kind: 'reply', messageId: last.id, status, ms, raw: data.content,
        input: data.tokens_evaluated, evaluated: data.timings?.prompt_n, cached: data.timings?.cache_n,
        tokens: data.tokens_predicted, stop: data.stop_type, truncated: data.truncated })
      assert.equal(status, 200, data.error?.message)
      assert(data.truncated === false && data.stop_type !== 'limit' && data.tokens_predicted <= 128)
      history.push({ role: 'user', text: user }, { role: 'assistant', text: data.content })
      yield { type: 'text-delta', index: 0, text: data.content }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['local'], new Local())
}
