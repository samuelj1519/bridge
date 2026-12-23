// One isolated SDK session and one llama.cpp process per order series.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { callLimit, checkResult, localRequest, prepareSession, serveAgent, userMessage } from './agent-protocol.mjs'

const [, , root, weights, orders = '3'] = process.argv
const limit = callLimit(orders)
const app = '/Applications/DeepSeek Harness.app/Contents'
const expected = '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031'
const home = path.join(root, 'agent')
const socket = path.join(home, 'qwen.sock')
const trace = path.join(home, 'model.jsonl')
const session = 'session-' + randomUUID()
const identity = { pid: process.pid, session }
const policy = [
  'You review orders. Process only the latest input. Copy its nonce and code exactly, including leading zeros.',
  'The amounts differ. Ask what to report. If choice is empty, action must be ask. Otherwise copy choice into action.',
  'Output one line of JSON as in these three examples.',
  'Input {"op":"answer","web":123,"store":456,"nonce":"1234","code":"A0001","choice":"sources"}',
  'Output {"nonce":"1234","code":"A0001","action":"sources"}',
  'Input {"op":"answer","web":789,"store":123,"nonce":"2345","code":"A0002","choice":"code"}',
  'Output {"nonce":"2345","code":"A0002","action":"code"}',
  'Input {"op":"task","web":120,"store":350,"nonce":"3456","code":"A0003","choice":""}',
  'Output {"nonce":"3456","code":"A0003","action":"ask"}',
].join('\n')

process.umask(0o077)
const info = fs.lstatSync(root)
assert(path.isAbsolute(root) && info.isDirectory() && !(info.mode & 0o077) && info.uid === process.getuid())
const prep = fs.openSync(path.join(root, 'prep.jsonl'), 'wx')
let stopping = false
function mark(kind) {
  assert(!stopping, 'agent already stopping')
  fs.appendFileSync(prep, JSON.stringify({ kind, ns: Number(process.hrtime.bigint()) }) + '\n')
}
mark('begin')
fs.mkdirSync(home)
const log = fs.openSync(path.join(root, 'agent.jsonl'), 'wx')
const record = (kind, data) => {
  fs.appendFileSync(log, JSON.stringify({ kind, t: Date.now(), ...identity, ...data }) + '\n')
  fs.fsyncSync(log)
}
const env = {
  HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8',
  SHELL: '/bin/sh', DSH_HOME: path.join(home, '.dsh'), DSH_TELEMETRY_MODE: 'OFF',
}
const children = []
function launch(executable, args, extra, name) {
  const fd = fs.openSync(path.join(home, name + '.log'), 'wx')
  const child = spawn(executable, args, {
    cwd: home, env: { ...env, ...extra }, stdio: ['pipe', 'pipe', fd],
  })
  fs.closeSync(fd)
  children.push(child)
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.once('exit', () => { if (!stopping) fail(Error(name + ' exited early')) })
  return child
}

async function shutdown(status, error) {
  if (stopping) return
  stopping = true
  await Promise.all(children.map(async child => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    const done = new Promise(resolve => child.once('exit', resolve))
    if (child.pid === identity.sdkPid) child.stdin.end()
    else child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 3000)
    await done
    clearTimeout(force)
  }))
  try {
    if (error) record('error', { error })
    record('exit', { status, children: children.map(c => ({ pid: c.pid, code: c.exitCode, signal: c.signalCode })) })
  } catch {
    status = 1
  }
  process.exit(status)
}
function fail(error) {
  if (stopping) return
  const detail = String(error).split('\n', 1)[0]
  void shutdown(1, detail.includes('/') ? error.code ?? error.name : detail.slice(0, 512))
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => fail(Error(signal)))
process.stdout.on('error', fail)

async function healthy() {
  while (!stopping) {
    if (fs.existsSync(socket)) {
      try {
        const res = await localRequest(socket, '/health')
        if (res.status === 200) return
        assert.equal(res.status, 503)
      } catch (err) {
        // The socket entry can appear just before the listener starts accepting.
        if (err.code !== 'ECONNREFUSED' && err.code !== 'ENOENT') throw err
      }
    }
    await delay(50)
  }
  throw Error('agent stopped during health check')
}

async function start(onReady) {
  assert(path.isAbsolute(weights) && fs.lstatSync(weights).isFile())
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(weights)) hash.update(chunk)
  assert.equal(hash.digest('hex'), expected)
  mark('hash')
  const patch = path.join(home, 'patch.json')
  fs.writeFileSync(patch, JSON.stringify([
    { id: 'sandbox-policy', config: { mode: 'read-only' } },
    { id: 'compaction-basic', config: { auto: false } },
    ...['tool-fs', 'mcp-resources', 'persistent-bash', 'persistent-pwsh', 'terminal-bash', 'terminal-pwsh',
      'deepseek-auth', 'llm-deepseek', 'llm-retry', 'working-directory-context'].map(id => ({ id, disabled: true })),
    { insert: [{ id: 'local-model', name: path.join(import.meta.dirname, 'agent-adapter.mjs') }] },
  ]))
  const model = launch('/opt/homebrew/bin/llama-server', [
    '--offline', '--host', socket, '--model', weights, '--device', 'MTL0', '--threads', '4',
    '--ctx-size', '4096', '--parallel', '1', '--no-warmup', '--no-ui', '--no-slots',
  ], {}, 'llama')
  model.stdout.resume()
  const sdk = launch(app + '/Resources/runtime/bin/node', [
    app + '/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
    '--profile', 'sdk-minimal', '--patch', patch,
  ], {
    DSH_DESKTOP_NODE_EXECUTABLE: app + '/MacOS/DeepSeek Harness', DSH_SYSTEM_PROMPT: policy,
    AGENT_SESSION: session, AGENT_SOCKET: socket, AGENT_TRACE: trace, AGENT_ORDERS: orders,
  }, 'sdk')
  Object.assign(identity, { sdkPid: sdk.pid, modelPid: model.pid })
  mark('spawn')
  record('start', { weights: expected })
  const lines = createInterface({ input: sdk.stdout })[Symbol.asyncIterator]()
  let serial = 0
  async function rpc(method, params, events = []) {
    const id = ++serial
    sdk.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    for (;;) {
      const line = await lines.next()
      assert(!line.done, 'SDK closed its response channel')
      const msg = JSON.parse(line.value)
      if (msg.method === 'session.event' || msg.method === 'session.status') {
        assert.equal(msg.params.sessionId, session)
        if (msg.method === 'session.event') events.push(msg.params.event)
        continue
      }
      assert.equal(msg.id, id)
      if (msg.error) throw Error(msg.error.message)
      return msg.result
    }
  }
  await prepareSession({ home, session, rpc, healthy, mark, requested: () => fs.existsSync(trace) })
  fs.closeSync(prep)
  // Only a prepared session has an openable request log. The adapter cannot create it.
  fs.closeSync(fs.openSync(trace, 'wx'))
  onReady?.({ root, sdk, model, session, stopped: () => stopping }).catch(fail)
  return (job, index) => ask(rpc, job, index)
}

async function ask(rpc, input, index) {
  const user = userMessage(input)
  const events = []
  const { messageId } = await rpc('session/prompt', { sessionId: session, contentBlocks: [{ type: 'text', text: user }] }, events)
  try {
    await rpc('session/wait', { sessionId: session }, events)
  } finally {
    fs.writeFileSync(path.join(home, 'turn-' + index + '.json'), JSON.stringify({ messageId, events }))
  }
  const select = type => events.filter(e => e.type === type).map(e => e.data)
  assert.equal(select('assistant/attempt').length, 0, 'SDK attempt failed, see turn log')
  const traces = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(traces.length, 2 * index)
  const [request, reply] = traces.slice(-2)
  for (const row of [request, reply]) {
    assert.equal(row.messageId, messageId)
    assert.equal(row.session, session)
    assert.equal(row.sdkPid, identity.sdkPid)
  }
  assert.equal(select('user/message').length, 1)
  const [source] = select('user/message')
  assert.equal(source.id, messageId)
  assert.equal(source.source.kind, 'user')
  const [output] = select('assistant/message')
  const [end] = select('turn/end')
  const assistant = output.message.content.map(block => block.text).join('')
  const { prompt } = request
  const { raw, ms, tokens } = reply
  record('call', { id: input.id, ...JSON.parse(user), messageId, user, prompt, raw, assistant,
    turn: output.turn, end: end.reason.kind, ms, tokens })
  assert.equal(source.content[0].text, user)
  assert(prompt.endsWith('<|im_start|>user\n' + user + '<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n'))
  assert.equal(select('assistant/message').length, 1)
  assert.equal(select('turn/end').length, 1)
  assert.equal(output.turn, index)
  assert(!output.interrupted && output.turn === end.turn && end.reason.kind === 'completed')
  return checkResult(input, raw, assistant)
}

export function runAgent(onReady) {
  serveAgent(process.stdin, limit, () => start(onReady), result => process.stdout.write(JSON.stringify(result) + '\n'))
    .then(() => shutdown(0), fail)
}

if (import.meta.main) runAgent()
