// Synthetic session. No captured prompts, process identities or run logs.
const ids = { pid: 101, sdkPid: 102, modelPid: 103, session: 'example-session' }
const agent = [{ kind: 'start', ...ids }]
const trace = []
const turns = []
let history = '<|im_start|>system\nReview the sample order.<|im_end|>\n'
for (const [round, code, choice] of [[1, 'A0010', 'sources'], [2, 'A0010', 'code'], [3, 'A0020', 'sources']]) {
  const sample = { code, web: 300 + round, store: 700 - round }
  for (const op of ['task', 'answer']) {
    const turn = turns.length + 1
    const receipt = { round, kind: op, id: 'example-' + turn, choice: op === 'task' ? '' : choice }
    const nonce = String(turn).padStart(4, '0')
    const input = { op, ...sample, nonce, choice: receipt.choice }
    const user = JSON.stringify(input)
    const assistant = JSON.stringify({ nonce, code, action: receipt.choice || 'ask' })
    history += '<|im_start|>user\n' + user + '<|im_end|>\n<|im_start|>assistant\n'
    const prompt = history + '<think>\n\n</think>\n\n'
    history += assistant + '<|im_end|>\n'

    const messageId = 'example-message-' + turn
    const link = { messageId, sdkPid: ids.sdkPid, session: ids.session }
    const result = { raw: assistant, tokens: 20, ms: 15 }
    agent.push({ kind: 'call', ...ids, id: receipt.id, turn, messageId, ...input, user, prompt, assistant, ...result, end: 'completed' })
    trace.push({ kind: 'request', ...link, prompt },
      { kind: 'reply', ...link, ...result, status: 200, truncated: false, stop: 'eos' })
    const events = [
      { type: 'user/message', data: { id: messageId, source: { kind: 'user' }, content: [{ text: user }] } },
      { type: 'assistant/message', data: { turn, interrupted: false, message: {
        source: { kind: 'model', provider: 'local', model: 'qwen3' }, content: [{ text: assistant }],
      } } },
      { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } },
    ]
    turns.push({ receipt, sample, turn: { messageId, events } })
  }
}
agent.push({ kind: 'exit', status: 0 })
module.exports = { agent, trace, turns }
