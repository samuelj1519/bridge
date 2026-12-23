const assert = require('node:assert/strict')
const { randomInt } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { checkResult } = require('./events.cjs')

function verifyLog(member, committed) {
  assert.equal(member.length, 12)
  assert.equal(committed.length, 6)
  const kinds = ['task', 'question', 'answer', 'result', 'supplement', 'supplement_result']
  const ids = new Set()
  let previous = 0
  for (const round of [1, 2]) {
    const start = 6 * (round - 1)
    const rows = member.slice(start, start + 6)
    assert.deepEqual(rows.map(r => r.kind), kinds)
    const [task, question, answer, , supplement] = rows
    for (const id of [task.id, question.question, answer.id, supplement.id]) {
      assert.ok(id && !ids.has(id), 'missing or reused request / question ID')
      ids.add(id)
    }
    for (const [i, r] of rows.entries()) {
      assert.equal(r.round, round)
      assert.equal(r.pid, member[0].pid)
      assert.equal(r.question, i ? question.question : '')
      assert.equal(r.code, i ? member[1].code : '')
      assert.equal(r.choice, i === 2 || i === 3 ? 'code' : '')
      if (i < 5) assert.deepEqual([r.web, r.store, r.difference], [0, 0, 0])
      assert.ok(Number.isSafeInteger(r.t) && r.t > 0)
      assert.ok(Number.isSafeInteger(r.atNs) && r.atNs >= previous)
      previous = r.atNs
      if (i % 2 === 0) {
        const { ns, ...commit } = committed[(start + i) / 2]
        assert.deepEqual(commit, { kind: r.kind, round, id: r.id })
        assert.equal(rows[i + 1].id, r.id)
        assert.ok(Number.isSafeInteger(ns) && ns >= r.atNs && ns <= rows[i + 1].atNs)
      }
    }
  }
}

function checkOrder(view, order, history = false) {
  assert.equal(!!view.history, history)
  assert.equal(view.real, false)
  assert.equal(view.limit, 2)
  for (const key of ['round', 'task', 'question', 'answer', 'result', 'supplement', 'supplementResult']) {
    assert.deepEqual(view[key], order[key], 'wrong ' + key + ' for order ' + order.round)
  }
  if (order.events) assert.deepEqual(view.events, order.events)
}

async function observeSupplement({ root, ui, panel, button, until, member, cli, rows, event, inspect, verifyEvents, signal,
  verifyFirst, submissions }) {
  const log = name => rows(path.join(root, name + '.jsonl'))
  const status = () => cli('status').view
  const orders = []
  const more = button('Show amounts for this order')
  const next = button('Check next order')
  async function center(control) {
    const { x, y, width, height } = await control.boundingBox()
    return [x + width / 2, y + height / 2]
  }
  async function repeatClick({ point, at }, after, round, edge = false) {
    const requestCount = submissions.length
    const before = status()
    const target = await ui.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label') || '', point)
    const elapsed = Date.now() - at
    await ui.mouse.click(...point)
    await delay(120)
    const added = submissions.length - requestCount
    event('repeat-click', { round, after, point, target, elapsed, added, edge })
    if (!edge) assert.equal(target, '', 'previous center is occupied by ' + target)
    assert.equal(added, 0, 'repeat click after ' + after + ' triggered ' + target)
    assert.deepEqual(status(), before)
    assert.equal(log('committed').length, round * 3 - ({ next: 2, code: 1, supplement: 0 })[after])
    assert.equal(log('member').length, 2 * log('committed').length)
  }
  async function send(control, kind, round, count) {
    signal.throwIfAborted()
    const middle = await center(control)
    const point = kind === 'task' && round === 2 ? [middle[0], middle[1] + 15] : middle
    const at = Date.now()
    await ui.mouse.click(...point)
    await until(() => log('committed').length >= count, 'durable ' + kind + ' for order ' + round)
    const commits = log('committed')
    const receipt = log('member')[2 * (count - 1)]
    assert.equal(commits.length, count)
    assert.equal(receipt.kind, kind)
    assert.equal(receipt.pid, member.pid)
    assert.equal(receipt.round, round)
    assert.equal(commits.at(-1).id, receipt.id)
    assert.equal(commits.at(-1).kind, kind)
    assert.equal(commits.at(-1).round, round)
    event('committed', { round, op: kind, id: receipt.id, ns: commits.at(-1).ns })
    return { id: receipt.id, point, middle, at }
  }
  let code
  for (const round of [1, 2]) {
    const offset = 3 * (round - 1)
    const file = path.join(root, round === 1 ? 'sample.json' : 'sample-2.json')
    assert.equal(fs.existsSync(file), false)
    const task = await send(round === 1 ? button('Check order') : next, 'task', round, offset + 1)
    const { id } = task
    await until(async () => await panel.getAttribute('data-round') === String(round) &&
      await panel.getByText('Reviewer received the order').isVisible(), 'new order receipt')
    if (round === 1) await verifyFirst(id)
    const order = { round, task: { id, received: true } }
    checkOrder(status(), order)
    assert.doesNotMatch(await panel.innerText(), /Follow-up returned| CNY/)

    // Reuse only the order code. The amount ranges and the sign of the difference change.
    if (round === 1) code = 'A' + randomInt(1000, 10000)
    const sample = round === 1
      ? { code, web: randomInt(1200, 2000), store: randomInt(500, 900) }
      : { code, web: randomInt(2500, 3000), store: randomInt(5500, 7000) }
    fs.writeFileSync(file + '.part', JSON.stringify(sample), { flag: 'wx' })
    event('sample', { round, ...sample })
    fs.renameSync(file + '.part', file)
    await panel.getByText('Your turn · ' + code, { exact: true }).waitFor()
    if (round === 2) {
      await repeatClick({ ...task, point: task.middle }, 'next', round)
      await delay(650)
      await repeatClick(task, 'next', round, true)
    }
    order.question = { id: log('member').at(-1).question, code, version: 1 }
    const question = status()
    checkOrder(question, order)
    await verifyEvents(panel, question, 'question-' + round)
    assert.match(await panel.innerText(), /amounts differ.*What should I list/)
    assert.ok(await button('Both amounts and the difference').isEnabled())
    await inspect('choice-' + round)
    const answer = await send(button('Order number only'), 'answer', round, offset + 2)
    await more.waitFor()
    await repeatClick(answer, 'code', round)
    order.answer = { id: answer.id, received: true, choice: 'code' }
    order.result = { code, web: 0, store: 0, difference: 0 }
    const original = status()
    checkOrder(original, order)
    assert.ok(original.canSupplement && await more.isEnabled())
    assert.equal(await next.count(), round === 1 ? 1 : 0)
    const text = await panel.innerText()
    checkResult(original, text, await panel.locator('details').textContent())
    assert.doesNotMatch(text, / CNY|Follow-up returned/)
    if (round === 1) assert.match(text, /Starting the next order archives this one and disables follow-up\./)
    await inspect('code-only-' + round)
    await verifyEvents(panel, original, 'code-only-' + round)

    assert.deepEqual(JSON.parse(fs.readFileSync(file)), sample)
    const changed = { code, web: 8100 + round, store: 18000 }
    fs.writeFileSync(file, JSON.stringify(changed))
    event('sample-changed', { round, ...changed })
    if (round === 1) {
      await button('Pause').click()
      await button('Resume').waitFor()
      const paused = status()
      checkOrder(paused, order)
      assert.ok(paused.paused && !paused.firstUse)
      assert.equal(await button('Enable dispatch').count(), 0)
      assert.equal(await more.count(), 0)
      assert.equal(await next.count(), 0)
      assert.match(await panel.innerText(), /Paused/)
      checkResult(paused, await panel.innerText(), await panel.locator('details').textContent())
      await inspect('paused-before-supplement')
      await button('Resume').press('Enter')
      await button('Pause').waitFor()
      assert.ok(!status().paused && await more.isEnabled())
      assert.equal(log('member').length, 4)
      assert.equal(log('committed').length, 2)
    }
    // The old center must still be safe once the duplicate-click guard expires.
    if (round === 2) {
      await delay(1300)
      await repeatClick(answer, 'code', round)
    }
    const extra = await send(more, 'supplement', round, offset + 3)
    order.supplement = { id: extra.id, received: true }
    order.supplementResult = { ...sample, difference: Math.abs(sample.web - sample.store) }
    for (const stage of ['supplement', 'reloaded']) {
      if (stage === 'reloaded') await ui.reload({ waitUntil: 'domcontentloaded' })
      await panel.getByText('Follow-up returned', { exact: true }).waitFor()
      if (stage === 'supplement') await repeatClick(extra, stage, round)
      const current = status()
      checkOrder(current, order)
      assert.ok(!current.canSupplement && !current.paused)
      assert.deepEqual(current.events.slice(0, original.events.length), original.events)
      order.events = current.events
      const shown = await panel.innerText()
      checkResult(current, shown, await panel.locator('details').textContent())
      for (const [label, cents] of [['Online', sample.web], ['Store', sample.store], ['Difference', order.supplementResult.difference]]) {
        assert.ok(shown.includes(label + ' ' + (cents / 100).toFixed(2) + ' CNY'), 'wrong ' + label)
      }
      assert.equal(await more.count(), 0)
      assert.equal(await next.count(), round === 1 ? 1 : 0)
      await inspect(stage + '-' + round)
      await verifyEvents(panel, current, stage + '-' + round)
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), changed)
    event('verified', order)
    orders.push(order)
    for (const prior of orders) {
      for (const { id } of [prior.task, prior.answer, prior.supplement]) {
        const view = cli('lookup', id).view
        checkOrder(view, prior, prior !== order)
        if (view.history) await verifyEvents(panel, view)
        event('lookup', { round: prior.round, id, history: !!view.history })
      }
    }
  }
  checkOrder(status(), orders.at(-1))
  verifyLog(log('member'), log('committed'))
  assert.deepEqual(log('agent'), [])
  return { pid: member.pid, code, limit: 2, verified: orders.length, supplements: 2 }
}

module.exports = { verifyLog, observeSupplement }
