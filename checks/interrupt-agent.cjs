const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const now = () => Number(process.hrtime.bigint())
const stopped = 'Agent interrupted. This batch is read-only.'

function checkInterruption({ op, agent, trace, llama, injected }) {
  const cut = op === 'cut'
  const [start, , , end] = agent
  assert.deepEqual(agent.map(r => r.kind), ['start', 'call', 'error', 'exit'])
  assert.equal(end.status, 1)
  assert.equal(injected.op, op)
  assert.equal(injected.signal, 'SIGKILL')
  assert.equal(injected.pid, cut ? start.modelPid : start.sdkPid)
  assert.equal(end.children.find(c => c.pid === injected.pid)?.signal, injected.signal)
  assert.deepEqual(trace.map(r => r.kind), cut ? ['request', 'reply', 'request'] : ['request', 'reply'])
  assert.ok(trace.every(r => r.session === start.session && r.sdkPid === start.sdkPid))
  assert.equal(injected.messageId, trace.at(-1).messageId)
  assert.ok(injected.ns >= trace.at(-1).ns)
  const tasks = [...llama.matchAll(/slot launch_slot_:\s+id\s+0 \| task (\d+) \| processing task/g)]
  assert.equal(tasks.length, cut ? 2 : 1)
  assert.equal(Number(tasks.at(-1)[1]), injected.task)
  assert.equal(llama.match(/stop processing:/g)?.length, 1)
  if (cut) assert.doesNotMatch(llama.slice(tasks[1].index), /print_timing:|stop processing:/)
}

async function interrupt({ root, member, ui, panel, event, cli, log, until, inspect, fault, restart,
  deliver, expected, sample, checkView, verifyEvents }) {
  const file = name => path.join(root, name)
  const cut = fault === 'cut'
  const ids = [expected.task.id, expected.question.id]
  fs.writeFileSync(file('fault.part'), JSON.stringify({ op: fault }), { flag: 'wx' })
  const armed = now()
  fs.renameSync(file('fault.part'), file('fault.json'))
  if (cut) {
    const answer = await deliver('answer', 'Both amounts and the difference')
    assert.equal(answer.question, expected.question.id)
    assert.equal(answer.choice, 'sources')
    expected.answer = { id: answer.id, choice: answer.choice, received: true }
    ids.push(answer.id)
  }

  const reason = panel.getByRole('status').and(panel.getByText(stopped, { exact: true }))
  await reason.waitFor({ state: 'visible' })
  await ui.evaluate(async () => {
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
  })
  const shown = now()
  const injected = JSON.parse(fs.readFileSync(file('injected.json')))
  assert.ok(armed <= injected.ns && injected.ns <= shown)
  event('interruption', { armed, injected, shown, ms: (shown - injected.ns) / 1e6 })
  const trace = log('agent/model')
  const agent = log('agent')
  const llama = fs.readFileSync(file('agent/llama.log'), 'utf8')
  checkInterruption({ op: fault, agent, trace, llama, injected })
  if (cut) {
    const [first, answer] = [agent[1], trace[2]]
    const parts = answer.prompt.split('<|im_start|>user\n')
    assert.equal(parts.length, 3)
    const [json, suffix] = parts.at(-1).split('<|im_end|>\n')
    const input = JSON.parse(json)
    assert.equal(suffix, '<|im_start|>assistant\n<think>\n\n</think>\n\n')
    assert.match(input.nonce, /^\d{4}$/)
    assert.notEqual(input.nonce, first.nonce)
    assert.deepEqual(input, { ...sample, op: 'answer', nonce: input.nonce, choice: 'sources' })
    assert.ok(answer.prompt.startsWith(first.prompt.split('<think>')[0] + first.raw + '<|im_end|>\n'))
  }

  // A receipt is durable only after the matching commit, even in the gap before shutdown.
  const attempts = log('member'), committed = log('committed')
  assert.deepEqual(attempts.map(r => r.kind), cut ? ['task', 'question', 'answer'] : ['task', 'question'])
  assert.ok(attempts.every(r => r.pid === member.pid && r.round === 1))
  assert.deepEqual(committed.map(r => r.id), [expected.task.id, ...(cut ? [expected.answer.id] : [])])
  const originals = cut ? [expected.task.id, expected.answer.id] : [expected.task.id]
  for (const stage of ['stopped', 'reload', 'restart']) {
    if (stage === 'reload') await ui.reload({ waitUntil: 'domcontentloaded' })
    if (stage === 'restart') await restart()
    await reason.waitFor({ state: 'visible' })
    assert.doesNotMatch(await panel.innerText(), /Your turn|Review result|Waiting for model|Resume|Returned/)
    assert.equal(await panel.locator('button').count(), 0)
    await inspect(fault + '-' + stage)
    const details = panel.locator('details')
    if (!(await details.evaluate(d => d.open))) await details.locator('summary').click()
    await details.getByText('Original question · ' + sample.code).waitFor()
    const text = await details.innerText()
    assert.ok(text.includes('Task received') && text.includes('Show both amounts?'))
    assert.equal(text.includes('Answer received'), cut)
    for (const id of ids) await panel.getByText(id, { exact: true }).waitFor()
    const current = cli('status').view
    assert.ok(current.paused && !current.online && current.resumeBlocked && current.reason === stopped)
    checkView(current, expected)
    await verifyEvents(panel, current, fault + '-' + stage, true)
    for (const id of originals) assert.deepEqual(cli('lookup', id).view, current)
    assert.deepEqual(log('member'), attempts)
    assert.deepEqual(log('committed'), committed)
    assert.deepEqual(log('agent/model'), trace)
    event('read-only', { stage, view: current, lookup: originals })
  }
  await until(() => {
    try { process.kill(agent[0].pid, 0) } catch (e) { return e.code === 'ESRCH' }
    return false
  }, 'wrapper exited')
  return { pid: member.pid, interrupted: fault, attempts: attempts.length, committed: committed.length }
}

module.exports = { checkInterruption, interrupt }
