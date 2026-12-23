import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { confirm } from '../host.mjs'
import { codexUsage } from './codex-usage.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const disabled = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'memories', 'multi_agent']
const hash = value => createHash('sha256').update(value).digest('hex')

function requireMatch(ok, message = 'Native Codex receipt mismatch') {
  if (!ok) throw Error(message)
}

function privateDirectory(path) {
  const s = lstatSync(path, { bigint: true })
  requireMatch(s.isDirectory() && s.uid === BigInt(process.getuid()) && (s.mode & 0o777n) === 0o700n &&
    realpathSync(path) === path, 'Isolated Codex directory mismatch')
  return [s.dev, s.ino, s.birthtimeNs].join('/')
}

function readTurn(turn) {
  requireMatch(uuid.test(turn.id) && turn.itemsView === 'full' && !turn.error &&
    (turn.status === 'inProgress' || turn.status === 'completed'))
  const { items } = turn
  requireMatch(items.every(item => ['userMessage', 'agentMessage', 'reasoning'].includes(item.type)))
  if (!items.length && turn.status === 'inProgress') return {}
  const users = items.filter(item => item.type === 'userMessage')
  const finals = items.filter(item => item.type === 'agentMessage' && item.phase === 'final_answer')
  requireMatch(users.length === 1 && users[0] === items[0] && users[0].content.length === 1 &&
    users[0].content[0].type === 'text' && typeof users[0].content[0].text === 'string' && finals.length <= 1)
  const input = users[0].content[0].text
  if (turn.status === 'inProgress') return { input }
  requireMatch(finals.length === 1 && finals[0] === items.at(-1) && typeof finals[0].text === 'string' &&
    finals[0].text.trim() && Buffer.byteLength(finals[0].text) <= 128 * 1024)
  return { input, answer: finals[0].text }
}

// The service may load background threads after the first TUI submission. Track only the empty thread bound before dispatch.
export function codexThread({ call, cwd, home, guard, lifetime, choice }) {
  let threadId, path, busy = false, bound = false
  const history = []

  async function read(signal) {
    signal.throwIfAborted()
    guard()
    const { data } = await call('thread/loaded/list', {}, signal)
    if (!threadId) {
      requireMatch(data.length === 1 && uuid.test(data[0]), 'Could not identify the new Codex session')
      threadId = data[0]
    }
    requireMatch(data.includes(threadId), 'Bound Codex session is offline')
    const { thread } = await call('thread/read', { threadId, includeTurns: true }, signal)
    signal.throwIfAborted()
    guard()
    // thread/read verifies session settings. The model that ran each turn remains unverified.
    const { model, reasoningEffort: effort } = thread
    requireMatch((!choice?.model || model == null || model === choice.model) &&
      (!choice?.effort || effort == null || effort === choice.effort), 'Codex worker session model mismatch')
    const modelReport = (model || effort) ? {source:'thread/read',model,effort} : undefined
    path ??= thread.path
    requireMatch(thread.id === threadId && thread.cwd === cwd && !thread.parentThreadId &&
      !thread.forkedFromId && !thread.attachedToThreadId && path === thread.path &&
      path?.startsWith(join(home, 'sessions') + '/') && path.includes(threadId))
    const { status, turns } = thread
    requireMatch(['idle', 'active'].includes(status.type) && !status.activeFlags?.length)
    requireMatch(turns.length >= history.length && turns.length <= history.length + 1)
    for (const [index, previous] of history.entries()) {
      const turn = turns[index]
      const { input, answer } = readTurn(turn)
      requireMatch(turn.id === previous.id && answer &&
        hash(input) === previous.input && hash(answer) === previous.answer, 'An earlier Codex turn changed')
    }
    return { idle: status.type === 'idle', current: turns[history.length], modelReport }
  }

  async function ready(signal) {
    const { idle, current } = await read(signal)
    requireMatch(idle && !current, 'Codex terminal contains unregistered work')
  }
  return {
    verify: ready,
    async bind() {
      requireMatch(!threadId)
      await ready(lifetime)
      bound = true
    },
    async turn({ session, text, signal, send }) {
      requireMatch(bound && !busy && session === (history.length ? threadId : null),
        'Original Codex session mismatched or stopped')
      busy = true
      const stop = AbortSignal.any([lifetime, signal])
      let turnId, active
      try {
        await ready(stop)
        stop.throwIfAborted()
        await send()
        for (;;) {
          await sleep(200, undefined, { signal: stop })
          const { idle, current, modelReport } = await read(stop)
          if (!current) {
            requireMatch(!turnId)
            continue
          }
          turnId ??= current.id
          requireMatch(turnId === current.id && !history.some(previous => previous.id === turnId))
          const { input, answer } = readTurn(current)
          if (input === undefined && current.status === 'inProgress') continue
          requireMatch(input === text, 'Codex assignment input mismatch')
          active = current.status === 'inProgress'
          if (!idle || !answer) continue
          history.push({ id: turnId, input: hash(input), answer: hash(answer) })
          const usage = codexUsage({path, home, cwd, threadId, history})
          if (usage) history.at(-1).usage = usage
          return { session: threadId, text: answer, turnId, ...(usage && {usage}), ...(modelReport && {modelReport}) }
        }
      } catch (error) {
        bound = false
        if (active) {
          try {
            await call('turn/interrupt', { threadId, turnId }, AbortSignal.timeout(1500))
          } catch {
            // After cancellation the host still closes the dedicated terminal and service.
          }
        }
        throw error
      } finally {
        busy = false
      }
    },
  }
}

export async function prepareCodex({ config, dir, cwd, env, restricted, signal }) {
  const executable = confirm(config.bins.codex)
  const home = join(config.home, '.codex')
  const client = join(dir, 'client', '.codex')
  const socket = join(dir, 'codex.sock')
  const server = join(dir, 'codex.server')
  const logs = join(dir, 'codex.logs')
  const sql = join(dir, 'codex.sql')
  requireMatch(cwd === join(config.root, 'members/codex') && dir === join(config.root, 'native') &&
    /^[a-zA-Z0-9_/-]+$/.test(cwd) && env.HOME === join(dir, 'client') && !existsSync(socket))
  privateDirectory(config.root)
  privateDirectory(dir)
  privateDirectory(env.HOME)
  const initial = privateDirectory(cwd)
  function guard() {
    confirm(config.bins.codex)
    requireMatch(privateDirectory(cwd) === initial && !readdirSync(cwd).length, 'Empty Codex temporary directory changed')
  }
  signal.throwIfAborted()
  guard()
  const { openRpc } = await import('./rpc.mjs')
  for (const path of [client, server, sql, logs]) mkdirSync(path, { mode: 0o700 })
  // Welcome animation characters can land on the input line and cause hc to wait for the user to finish a draft.
  writeFileSync(join(client, 'config.toml'),
    'tui.animations=false\nsandbox_mode="read-only"\napproval_policy="never"\n[projects."' + cwd + '"]\ntrust_level="trusted"\n',
    { flag: 'wx', mode: 0o600 })
  const {model,effort} = config.models?.codex ?? {}
  const overrides = [
    'projects.' + cwd + '.trust_level="trusted"', 'sandbox_mode="read-only"', 'approval_policy="never"',
    'tui.animations=false', 'history.persistence="none"', 'check_for_update_on_startup=false', 'web_search="disabled"',
    ...(model ? ['model=' + JSON.stringify(model)] : []),
    ...(effort ? ['model_reasoning_effort=' + JSON.stringify(effort)] : []),
    'notify=[]', 'sqlite_home="' + sql + '"', 'log_dir="' + logs + '"',
  ]
  guard()
  const child = spawn(restricted[0], [
    ...restricted.slice(1), executable, ...disabled.flatMap(key => ['--disable', key]),
    ...overrides.flatMap(value => ['-c', value]),
    'app-server', '--listen', 'unix://' + socket, '--log-dir', logs,
  ], { cwd, env: { ...env, HOME: server, CODEX_HOME: home }, stdio: 'ignore' })
  const exited = new Promise(resolve => {
    child.once('error', resolve)
    child.once('exit', resolve)
  })
  let rpc
  async function close() {
    rpc?.close()
    if (child.pid && child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 6000)
    try { await exited } finally { clearTimeout(force) }
    requireMatch(!existsSync(socket) && child.signalCode !== 'SIGKILL', 'Codex service did not exit normally')
    guard()
  }
  try {
    const startup = AbortSignal.any([signal, AbortSignal.timeout(30000)])
    rpc = await openRpc(socket, child, startup)
    const { call } = rpc
    await call('initialize', {
      clientInfo: { name: 'bridge', title: 'Bridge', version: '0.1' },
      capabilities: { experimentalApi: true },
    })
    rpc.initialized()
    requireMatch((await call('account/read', { refreshToken: false })).account, 'Sign in to Codex CLI first')
    const { config: scope } = await call('config/read', { cwd, includeLayers: false })
    requireMatch((!model || scope.model === model) && (!effort || scope.model_reasoning_effort === effort),
      'Codex model configuration mismatch')
    requireMatch(scope.projects?.[cwd]?.trust_level === 'trusted' && scope.sandbox_mode === 'read-only' &&
      scope.approval_policy === 'never' && !Object.values(scope.mcp_servers ?? {}).some(s => s.enabled !== false) &&
      disabled.every(name => scope.features?.[name] !== true), 'Could not verify that Codex is configured for read only access')
    requireMatch(!(await call('thread/loaded/list')).data.length, 'Codex service already has loaded threads')
    guard()
    const entries = Object.entries({ ...env, CODEX_HOME: client }).map(([name, value]) => name + '=' + value)
    return {
      argv: ['/usr/bin/env', '-i', ...entries, executable, '--remote', 'unix://' + socket, '-C', cwd],
      ...codexThread({ call, cwd, home, guard, lifetime: signal, choice:config.models?.codex }),
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
