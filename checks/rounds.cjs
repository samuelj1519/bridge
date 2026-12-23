const assert = require('node:assert/strict')

const fs = require('node:fs')
const path = require('node:path')
const { randomInt } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const { watchIdle, contextGrowth } = require('./continuity.cjs')
const { checkResult } = require('./events.cjs')
const now = () => Number(process.hrtime.bigint())

const phases = ['task', 'question', 'answer', 'result']
const down = phase => phase === 'task' || phase === 'answer'
const valid = n => Number.isSafeInteger(n) && n > 0

function parseRun(args) {
  const [bridge, choice = 'sources', extra, count] = args
  if (choice === 'supplement') {
    assert.ok(path.isAbsolute(bridge || '') && args.length === 2, 'node checks/single.cjs /absolute/bridge supplement')
    return { bridge, choice, real: false, series: true, limit: 2 }
  }
  const journey = ['switch', 'host', 'wake', 'idle'].includes(choice) ? choice : undefined
  if (journey) {
    const real = args.length === 3
    assert.ok(path.isAbsolute(bridge || '') && (real ? path.isAbsolute(extra) : args.length === 2 && choice !== 'wake'),
      'node checks/single.cjs /absolute/bridge switch|host|idle [/model.gguf] or wake /model.gguf')
    return { bridge, choice, journey, real, series: true, limit: 3, weights: extra }
  }
  const fault = ['cut', 'exit'].includes(choice) ? choice : undefined
  const real = choice === 'agent' || choice === 'history' || !!fault
  const series = real || choice === 'series'
  let limit = 1
  if (choice === 'agent') limit = Number(count ?? 3)
  if (choice === 'series') limit = Number(extra ?? 100)
  if (choice === 'history') limit = 24
  const usage = 'node checks/single.cjs /absolute/bridge [sources|code|series [N]|agent /model.gguf [N]|history /model.gguf|cut /model.gguf|exit /model.gguf]'
  assert.ok(path.isAbsolute(bridge || '') && valid(limit), usage)
  if (real) {
    assert.ok(path.isAbsolute(extra || ''), usage)
    assert.ok(choice === 'agent' ? args.length <= 4 && limit <= 12 : args.length === 3, usage)
  } else if (series) assert.ok(args.length <= 3 && limit <= 100, usage)
  else assert.ok(['sources', 'code'].includes(choice) && args.length <= 2, usage)
  return { bridge, choice, real, series, limit, weights: real ? extra : undefined, fault }
}

function checkStartup(times, steps) {
  const { start, inputs, launch, member, click, request, question } = times
  const ordered = (...ns) => ns.every((n, i) => valid(n) && (!i || ns[i - 1] <= n))
  const prep = Object.fromEntries(steps.map(({ kind, ns }) => [kind, ns]))
  assert.ok(steps.length === 7 && ordered(...steps.map(s => s.ns)), 'invalid preparation log')
  assert.ok(ordered(start, inputs, launch, member, click, request, question), 'invalid first turn')
  assert.ok(ordered(launch, prep.begin, prep.hash, prep.spawn, prep.initialized, prep.session, prep.ready, request) &&
    ordered(prep.spawn, prep.healthy, prep.ready), 'invalid preparation or early model request')
  return { ...times, prep, startMs: (question - start) / 1e6, clickMs: (question - click) / 1e6 }
}

// Node = member + offset. Sleep separates two independently calibrated intervals.
function calibration(samples) {
  let lo = -Infinity, hi = Infinity
  const overheadMs = samples.map(({ before, worker, after }) => {
    assert.ok([before, worker, after].every(valid) && after >= before, 'invalid clock sample')
    lo = Math.max(lo, before - worker)
    hi = Math.min(hi, after - worker)
    return (after - before) / 1e6
  })
  assert.ok(lo <= hi && overheadMs.length, 'no common monotonic clock offset')
  return { lo, hi, widthMs: (hi - lo) / 1e6, overheadMs }
}

function timing(legs, clocks, limit) {
  function stats(selected) {
    let n = limit * selected.length
    const values = []
    let timeouts = 0, awayCount = 0
    for (const { phase, start, end, timeout, away, offset = clocks } of legs) {
      if (!selected.includes(phase)) continue
      if (timeout) {
        timeouts++
      } else if (end !== undefined) {
        assert.ok(valid(start) && valid(end), 'invalid ' + phase + ' endpoint')
        const ns = end - start + (down(phase) ? offset.hi : -offset.lo)
        assert.ok(ns >= 0, 'negative ' + phase + ' latency')
        if (away) {
          assert.ok(phase === 'question' && ++awayCount === 1)
          n--
          continue
        }
        values.push(ns / 1e6)
      }
    }
    const missing = n - values.length - timeouts
    assert.ok(missing >= 0, 'extra observations')
    values.sort((a, b) => a - b)
    // Keep timeouts and missing observations at the tail; never claim a finite unobserved rank.
    const mid = Math.floor(n / 2)
    const median = mid >= values.length ? null : (values[mid] + values[Math.ceil(n / 2) - 1]) / 2
    return { n, ...(awayCount ? { awayCount } : {}), missing, timeouts, median, p95: values[Math.ceil(n * 0.95) - 1] ?? null,
      max: values[n - 1] ?? null, over: timeouts + values.filter(ms => ms > 1000).length }
  }
  const result = Object.fromEntries(phases.map(phase => [phase, stats([phase])]))
  result.down = stats(phases.filter(down))
  result.up = stats(phases.filter(phase => !down(phase)))
  result.pass = Object.values(result).every(row => !row.missing && !row.timeouts && row.p95 <= 1000) &&
    (limit !== 100 || result.question.p95 <= 250)
  return result
}

// Runs in the browser. Matching the order code alone would accept the previous round.
function headingVisible({ round, title }) {
  if (document.visibilityState !== 'visible') return false
  const panel = document.querySelector('section[aria-label="Reviewer progress"][data-round="' + round + '"]')
  if (panel?.innerText.includes('Agent interrupted')) throw new Error('Agent stopped before display')
  const text = panel && [...panel.querySelectorAll('strong')].find(el => el.textContent === title)
  if (!text?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
  const box = text.getBoundingClientRect()
  return box.width > 0 && box.height > 0 && box.left >= 0 && box.top >= 0 &&
    box.right <= innerWidth && box.bottom <= innerHeight &&
    text.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
}
async function frames() {
  await new Promise(requestAnimationFrame)
  await new Promise(requestAnimationFrame)
}

function checkView(view, expected) {
  for (const key of ['round', 'task', 'question', 'answer', 'result']) {
    assert.deepEqual(view[key], expected[key], 'view mismatch: ' + key)
  }
}

async function observe(options) {
  const { limit, real, root, member, startup, clock, cli, button, rows, event, until, inspect, fault, journey } = options
  let { ui, panel } = options
  const log = name => rows(path.join(root, name + '.jsonl'))
  const returning = journey && require('./return.cjs').journeyChecks(options, log, showHeading)
  const extended = real && limit === 24
  const probes = [], legs = [], history = []
  const ids = new Set()
  let clocks, report, round
  function calibrate(stage) {
    for (let i = 0; i < 5; i++) probes.push({ before: now(), worker: clock(), after: now() })
    event('clock', { stage, probes: probes.slice(-5) })
    clocks = calibration(probes)
  }
  function receipt(phase) {
    const logs = log('member')
    const index = (round - 1) * 4 + phases.indexOf(phase)
    const row = logs[index]
    assert.ok(row && row.round === round && row.kind === phase && row.pid === member.pid && row.id,
      'unexpected member receipt for ' + phase + ' in ' + round)
    assert.ok(valid(row.atNs) && (!index || row.atNs >= logs[index - 1].atNs))
    return row
  }
  async function deliver(phase, label) {
    const control = phase === 'task' && round === 1 ? options.first : button(label)
    await control.waitFor({ state: 'visible' })
    options.signal.throwIfAborted()
    const leg = { round, phase, start: now() }
    legs.push(leg)
    await control.click()
    const count = 2 * round - (phase === 'task' ? 1 : 0)
    await until(() => log('committed').length >= count, 'commit ' + phase)
    const commits = log('committed')
    const row = receipt(phase)
    const last = commits.at(-1)
    assert.equal(commits.length, count)
    assert.ok(last.kind === phase && last.id === row.id && last.round === round && last.ns >= row.atNs)
    Object.assign(leg, { id: row.id, end: last.ns })
    event('measured', leg)
    return row
  }
  async function showHeading(round, title) {
    const ui = options.ui
    const shown = await ui.waitForFunction(headingVisible, { round, title }, { timeout: real ? 60000 : 8000 })
    await shown.dispose()
    await ui.evaluate(frames)
    assert.ok(await ui.evaluate(headingVisible, { round, title }), 'heading lost before paint')
  }
  async function display(phase, code, away = false) {
    const leg = { round, phase }
    legs.push(leg)
    const title = (phase === 'question' ? 'Your turn · ' : 'Order ') + code
    await showHeading(round, title)
    const end = now()
    const row = receipt(phase)
    Object.assign(leg, { id: row.id, start: row.atNs, end })
    if (away) leg.away = true
    event('measured', leg)
    assert.equal(row.code, code)
    return row
  }
  function verifyAgent(receipt, sample) {
    const index = 2 * round - (receipt.kind === 'task' ? 1 : 0)
    const turn = JSON.parse(fs.readFileSync(path.join(root, 'agent', 'turn-' + index + '.json')))
    const trace = log('agent/model')
    const inference = checkAgent({ receipt, sample, entries: log('agent'), trace, turn, limit })
    if (index === 1) {
      event('startup', checkStartup({ ...startup, click: legs[0].start, request: trace[0].ns,
        question: legs[1].end }, log('prep')))
    }
    event('inference', inference)
  }
  let code
  const middle = Math.ceil(limit / 2)
  try {
    calibrate('begin')
    const baseline = now()
    await ui.evaluate(frames)
    event('baseline', { framesMs: (now() - baseline) / 1e6 })
    for (round = 1; round <= limit; round++) {
      const task = await deliver('task', round === 1 ? 'Check order' : 'Check next order')
      await until(async () => await panel.getAttribute('data-round') === String(round) &&
        await panel.getByText('Reviewer received the order').isVisible(), 'current task receipt')
      if (round === 1) await options.verifyFirst(task.id)
      if (round % 2) code = 'A' + randomInt(1000, 10000)
      const choice = round % 2 ? 'sources' : 'code'
      const web = 500 + round, store = randomInt(950, 2000)
      const sample = { code, web, store }
      const file = path.join(root, round === 1 ? 'sample.json' : 'sample-' + round + '.json')
      const away = returning?.moves && round === 1
      if (away) await returning.leave(round, task)
      options.signal.throwIfAborted()
      fs.writeFileSync(file + '.part', JSON.stringify(sample), { flag: 'wx' })
      event('sample', { round, ...sample, ns: now() })
      fs.renameSync(file + '.part', file)

      if (away) {
        await returning.back(round, task, code)
        ui = options.ui
        panel = options.panel
      }
      const question = await display('question', code, away)
      const expected = { round, task: { id: task.id, received: true },
        question: { id: question.question, code, version: 1 } }
      assert.equal(question.id, task.id)
      assert.ok(question.question)
      const pending = cli('status').view
      checkView(pending, expected)
      assert.equal(pending.real, real)
      assert.equal(pending.limit, limit)
      if (real) verifyAgent(task, sample)
      if (returning?.moves && round <= 2) {
        if (!away) {
          await returning.leave(round, task)
          await returning.back(round, task, code)
          ui = options.ui
          panel = options.panel
        }
        await returning.verify(round, expected)
      }
      if (limit <= 3 && !journey) await options.verifyEvents(panel, pending, 'question-' + round)
      assert.equal(await button('View question').count(), 0)
      assert.match(await panel.innerText(), /amounts differ.*What should I list/)
      if (real && round === 1) await inspect('question-1')
      if (returning && !returning.moves && round === 1) {
        calibrate('before-power')
        for (const leg of legs) leg.offset = clocks
        event('before-power', { clocks })
        probes.length = 0
        await returning.waitForWake(expected)
        calibrate('after-power')
        await returning.verify(round, expected)
        assert.equal(await button('View question').count(), 0)
      }
      if (fault) {
        options.signal.throwIfAborted()
        const { interrupt } = require('./interrupt-agent.cjs')
        return await interrupt({ ...options, log, deliver, expected, sample, checkView })
      }
      if (extended && round === middle) await watchIdle(options, log, 'question', 300000)
      const answer = await deliver('answer', choice === 'sources' ? 'Both amounts and the difference' : 'Order number only')
      const result = await display('result', code)
      if (real) verifyAgent(answer, sample)
      assert.equal(result.id, answer.id)
      for (const entry of [answer, result]) {
        assert.equal(entry.question, question.question)
        assert.equal(entry.code, code)
        assert.equal(entry.choice, choice)
      }
      for (const id of [task.id, question.question, answer.id]) {
        assert.ok(!ids.has(id), 'reused id')
        ids.add(id)
      }
      assert.equal(log('member').length, 4 * round)
      expected.answer = { id: answer.id, received: true, choice }
      expected.result = choice === 'sources'
        ? { code, web, store, difference: Math.abs(web - store) }
        : { code, web: 0, store: 0, difference: 0 }
      for (const [key, value] of Object.entries(expected.result)) assert.equal(result[key], value)
      const current = cli('status').view
      checkView(current, expected)
      if (limit <= 3 || round === 1 || round === limit) await options.verifyEvents(panel, current, 'result-' + round)
      checkResult(current, await panel.innerText(), await panel.locator('details').textContent())
      assert.deepEqual(JSON.parse(fs.readFileSync(file)), sample)
      event('verified', expected)
      history.push(expected)
      if (real || round === 1 || round === limit) await inspect('result-' + round)
      if (round === middle && extended) {
        await watchIdle(options, log, 'result', 60000)
        calibrate('middle')
      } else if (round === middle) {
        const ms = real && limit === 12 ? 60000 : 750
        const start = now()
        event('idle', { round, ms, start })
        const end = start + ms * 1e6
        do { await delay(Math.ceil((end - now()) / 1e6), undefined, { signal: options.signal }) } while (now() < end)
        event('resumed', { round, start, end: now() })
        calibrate('middle')
      }
    }
    assert.equal(await button('Check next order').count(), 0)
    for (const number of new Set([1, middle, limit])) {
      const expected = history[number - 1]
      for (const { id } of [expected.task, expected.answer]) {
        const view = cli('lookup', id).view
        checkView(view, expected)
        assert.equal(!!view.history, number < limit)
        if (view.history) await options.verifyEvents(panel, view)
        event('lookup', { round: number, id, history: !!view.history })
      }
    }
    checkView(cli('status').view, history.at(-1))
    assert.equal(log('member').length, 4 * limit)
    assert.equal(log('committed').length, 2 * limit)
    if (real) {
      await until(() => log('agent').at(-1)?.kind === 'exit', 'Agent exit')
      assert.equal(log('agent').at(-1).status, 0)
      if (extended) event('context', contextGrowth(log('agent/model'), fs.readFileSync(path.join(root, 'agent/llama.log'), 'utf8')))
    } else assert.equal(log('agent').length, 0)
  } catch (e) {
    const leg = legs.at(-1)
    const source = real && log('agent').find(row => row.kind === 'error')
    if (real) {
      const trace = log('agent/model')
      event('agent-failure', { round, ...modelCounts(trace), ms: trace.at(-1)?.ms })
    }
    if (leg && !leg.end) {
      leg.timeout = !source && /timeout/i.test(String(e))
      event('incomplete', leg)
    }
    event('interrupted', { round, verified: history.length })
    throw e
  } finally {
    if (!fault) {
      calibrate('end')
      report = timing(legs, clocks, limit)
      event('timing', { clocks, report, verified: history.length })
    }
  }
  if (!real || extended || journey) assert.ok(report.pass, 'communication latency did not meet target')
  return { pid: member.pid, limit, verified: history.length, clocks, report }
}

function checkAgent({ receipt, sample, entries, trace, turn, limit }) {
  const index = receipt.round * 2 - (receipt.kind === 'task' ? 1 : 0)
  const [start, ...calls] = entries
  assert.equal(start.kind, 'start')
  assert.ok(start.session && [start.pid, start.sdkPid, start.modelPid].every(valid))
  if (index === 2 * limit && calls.at(-1)?.kind === 'exit') assert.equal(calls.pop().status, 0)
  assert.equal(calls.length, index)
  assert.ok(calls.every((c, i) => c.kind === 'call' && c.turn === i + 1))
  const call = calls.at(-1)
  for (const key of ['pid', 'sdkPid', 'modelPid', 'session']) assert.equal(call[key], start[key])
  assert.equal(call.id, receipt.id)
  for (const key of ['messageId', 'nonce']) {
    assert.ok(call[key])
    assert.equal(new Set(calls.map(c => c[key])).size, index)
  }
  assert.match(call.nonce, /^\d{4}$/)
  const input = { ...sample, nonce: call.nonce, op: receipt.kind, choice: receipt.choice }
  for (const [key, value] of Object.entries(input)) assert.equal(call[key], value)
  assert.deepEqual(JSON.parse(call.user), input)

  const types = ['user/message', 'assistant/message', 'turn/end']
  const native = turn.events.filter(e => types.includes(e.type) || e.type === 'assistant/attempt')
  assert.deepEqual(native.map(e => e.type), types)
  const [source, response, end] = native.map(e => e.data)
  assert.equal(turn.messageId, call.messageId)
  assert.equal(source.id, call.messageId)
  assert.equal(source.source.kind, 'user')
  assert.equal(source.content.map(b => b.text).join(''), call.user)
  assert.deepEqual(response.message.source, { kind: 'model', provider: 'local', model: 'qwen3' })
  assert.ok(!response.interrupted && response.turn === index && end.turn === index)
  assert.equal(end.reason.kind, 'completed')
  assert.equal(call.end, 'completed')
  assert.equal(response.message.content.map(b => b.text).join(''), call.assistant)
  assert.equal(trace.length, 2 * index)
  const [request, reply] = trace.slice(-2)
  for (const row of [request, reply]) {
    for (const key of ['sdkPid', 'session', 'messageId']) assert.equal(row[key], call[key])
  }
  assert.equal(request.kind, 'request')
  assert.equal(request.prompt, call.prompt)
  // One unchanged system message followed by every prior exchange and this user turn.
  const system = calls[0].prompt.split('<|im_end|>\n', 1)[0]
  assert.ok(system.startsWith('<|im_start|>system\n') && !system.slice(1).includes('<|im_start|>'))
  let prompt = system + '<|im_end|>\n'
  for (const c of calls) {
    prompt += '<|im_start|>user\n' + c.user + '<|im_end|>\n<|im_start|>assistant\n'
    if (c !== call) prompt += c.assistant + '<|im_end|>\n'
  }
  assert.equal(request.prompt, prompt + '<think>\n\n</think>\n\n')
  assert.equal(reply.kind, 'reply')
  assert.ok(reply.status === 200 && !reply.truncated && reply.stop !== 'limit')
  assert.ok(valid(reply.tokens) && reply.tokens <= 128 && reply.tokens === call.tokens)
  assert.ok(Number.isFinite(reply.ms) && reply.ms >= 0 && reply.ms <= 60000 && reply.ms === call.ms)
  assert.equal(reply.raw, call.raw)
  assert.equal(reply.raw, call.assistant)
  assert.deepEqual(JSON.parse(reply.raw), { nonce: call.nonce, code: sample.code, action: receipt.choice || 'ask' })
  return { index, id: call.id, messageId: call.messageId, ms: call.ms, tokens: call.tokens }
}

function modelCounts(trace) {
  return { calls: trace.filter(r => r.kind === 'request').length, replies: trace.filter(r => r.kind === 'reply').length }
}

async function agentClosed(root, rows, event, until, success, limit) {
  const entries = rows(path.join(root, 'agent.jsonl'))
  const pids = new Set(entries.flatMap(r => [r.pid, r.sdkPid, r.modelPid]).filter(pid => valid(pid) && pid > 1))
  function stopped(pid) {
    try { process.kill(pid, 0) } catch (e) { return e.code === 'ESRCH' }
    return false
  }
  await until(() => [...pids].every(stopped), 'Agent processes stopped')
  const trace = rows(path.join(root, 'agent', 'model.jsonl'))
  const outcome = pids.size === 3 ? 'agent-closed' : 'agent-exit-unknown'
  event(outcome, { pids: [...pids], status: entries.at(-1)?.status, ...modelCounts(trace) })
  if (success) {
    assert.equal(pids.size, 3)
    const turns = Array.from({ length: limit * 2 }, (_, i) => 'turn-' + (i + 1) + '.json')
    assert.deepEqual(entries.map(r => r.kind), ['start', ...turns.map(() => 'call'), 'exit'])
    assert.deepEqual(trace.map(r => r.kind), turns.flatMap(() => ['request', 'reply']))
    assert.deepEqual(fs.readdirSync(path.join(root, 'agent')).filter(f => /^turn-.*\.json$/.test(f)).sort(), turns.sort())
    assert.equal(entries.at(-1).status, 0)
  }
}

module.exports = { parseRun, calibration, timing, checkStartup, checkAgent, observe, agentClosed }
