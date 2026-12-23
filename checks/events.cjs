const assert = require('node:assert/strict')

const labels = {
  task_registered: 'Service registered task', task_received: 'Original worker received task', question: 'Original worker asked a question',
  answer_registered: 'Service registered answer', answer_received: 'Original worker received answer', result: 'Original worker returned result',
  supplement_registered: 'Service registered follow-up', supplement_received: 'Original worker received follow-up', supplement_result: 'Original worker returned follow-up',
  interrupted: 'Original worker reported an interruption',
}

// A recorded attempt without a matching durable receipt cannot pass these journeys.
function checkEvents({ view, member, committed, pid, stopped }) {
  const [task, question, answer, result, supplement, returned] = member
  const prefix = ['task_registered', 'task_received']
  const expected = ['task', 'question', 'answer', 'result']
  if (view.supplement) expected.push('supplement', 'supplement_result')
  assert.ok(task && member.every(r => r.pid === pid && r.round === view.round))
  assert.deepEqual(member.map(r => r.kind), expected.slice(0, member.length))
  assert.deepEqual(committed.map(({ round, kind, id }) => ({ round, kind, id })),
    member.filter(r => ['task', 'answer', 'supplement'].includes(r.kind)).map(({ round, kind, id }) => ({ round, kind, id })))
  assert.equal(task.id, view.task.id)
  assert.equal(question?.question, view.question?.id)
  assert.equal(answer?.id, view.answer?.id)
  assert.equal(supplement?.id, view.supplement?.id)
  assert.equal(!!returned, !!view.supplementResult)
  if (question) {
    assert.equal(question.id, task.id)
    prefix.push('question')
  }
  if (answer) {
    assert.equal(answer.question, question.question)
    prefix.push('answer_registered', 'answer_received')
  }
  if (result) {
    assert.equal(result.id, answer.id)
    assert.equal(result.question, question.question)
    prefix.push('result')
  }
  if (supplement) {
    assert.ok(supplement.id && ![task.id, question.question, answer.id].includes(supplement.id))
    assert.deepEqual(view.answer, { id: answer.id, received: true, choice: 'code' })
    assert.deepEqual(view.result, { code: view.question.code, web: 0, store: 0, difference: 0 })
    assert.deepEqual(view.supplement, { id: supplement.id, received: true })
    for (const row of [result, supplement, returned].filter(Boolean)) {
      assert.equal(row.id, row === result ? answer.id : supplement.id)
      assert.equal(row.question, question.question)
      assert.equal(row.choice, row === result ? 'code' : '')
      const { code, web, store, difference } = row
      assert.equal(code, view.question.code)
      assert.deepEqual({ code, web, store, difference }, row === returned ? view.supplementResult : view.result)
    }
    prefix.push('supplement_registered', 'supplement_received')
    if (returned) prefix.push('supplement_result')
  }
  if (stopped) {
    assert.ok(supplement ? !returned : !result)
    prefix.push('interrupted')
  }
  assert.deepEqual(view.events.map(item => item.kind), prefix)
  for (const { at } of view.events) assert.ok(Number.isSafeInteger(at) && at > 0)
}

function checkResult({ round, limit, real, answer, result, supplementResult }, text, records) {
  assert.ok(text.includes('Order ' + result.code) && text.includes(supplementResult ? 'Follow-up returned' : 'Returned'))
  assert.doesNotMatch(text, /Original unverified|received|Batch limit|Original worker|Recorded at|Controlled process|Local model/)
  assert.ok(records.includes(real ? 'DSH Agent · Local model' : 'Controlled process · No model'))
  assert.ok(records.includes('Answer received · ' + (answer.choice === 'code' ? 'Order number only' : 'Both amounts and the difference')))
  if (limit > 1) assert.ok(records.includes('Order ' + round + ' / ' + limit))
  if (supplementResult) {
    assert.ok(records.includes('Follow-up received'))
    assert.ok(text.includes('Follow-up returned') && text.includes('From the saved order. No model call.'))
  }
  if (answer.choice === 'sources' || supplementResult) {
    const { web, store, difference } = supplementResult || result
    for (const [label, value] of [['Online', web], ['Store', store], ['Difference', difference]]) {
      assert.ok(text.includes(label + ' ' + (value / 100).toFixed(2) + ' CNY'))
    }
  } else assert.doesNotMatch(text, / CNY|Follow-up returned/)
}

// In the narrow composer, rows below the fold must scroll into the visible viewport.
function reachable(el) {
  if (el.scrollWidth > el.clientWidth + 1 || (el.scrollHeight > el.clientHeight + 1 &&
    !['auto', 'scroll'].includes(getComputedStyle(el).overflowY))) return false
  const top = el.scrollTop
  const box = el.getBoundingClientRect()
  try {
    for (const item of el.querySelectorAll('[data-event], [data-updated-at], code')) {
      if (!item.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
      el.scrollTop += item.getBoundingClientRect().top - box.top - 2
      const rect = item.getBoundingClientRect()
      if (rect.top < box.top - 1 || rect.bottom > box.bottom + 1 ||
          !item.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) return false
    }
    return true
  } finally {
    el.scrollTop = top
  }
}

function observeEvents({ log, pid, event, inspect }) {
  const seen = new Map()
  return async function verifyEvents(panel, view, name, stopped = false) {
    const round = view.round
    const rows = file => log(file).filter(r => r.round === round)
    checkEvents({ view, member: rows('member'), committed: rows('committed'), pid, stopped })
    const prior = seen.get(view.task.id) || []
    assert.deepEqual(view.events.slice(0, prior.length), prior, 'previous event changed')
    seen.set(view.task.id, view.events)
    if (view.history) {
      assert.ok(!view.updatedAt)
      return
    }
    const details = panel.locator('details')
    const open = await details.evaluate(el => el.open)
    assert.equal(await details.locator('summary').innerText(), 'Details')
    if (!open) await details.locator('summary').click()
    const content = details.locator(':scope > div')
    assert.ok(await content.evaluate(reachable), 'clipped details on ' + name)
    assert.deepEqual(await details.locator('code').allTextContents(),
      [view.task.id, view.question?.id, view.answer?.id, view.supplement?.id].filter(Boolean))
    const entries = await panel.locator('[data-event]').evaluateAll(els => els.map(el => ({
      kind: el.dataset.event, at: Number(el.dataset.at), text: el.innerText, visible: el.checkVisibility(),
    })))
    assert.deepEqual(entries.map(({ kind, at }) => ({ kind, at })), view.events)
    for (const { kind, text, visible } of entries) {
      assert.ok(visible && text.includes(labels[kind]), 'missing source for ' + kind)
      assert.match(text, /\d\d:\d\d:\d\d/)
    }
    const display = await panel.innerText()
    assert.ok(display.includes('Task received') && display.includes(view.real ? 'DSH Agent · Local model' : 'Controlled process · No model'))
    if (view.question) assert.ok(display.includes('Show both amounts?'))
    if (view.answer) assert.ok(display.includes('Answer received'))
    if (view.supplement) assert.ok(display.includes('Follow-up received'))
    assert.ok(display.includes(view.online ? 'Original worker reachable at last check' : 'Original worker connection unverified'))
    assert.ok(display.includes('Tool events unavailable'))
    assert.ok(display.includes('Returned ' + (round - (view.result ? 0 : 1))))
    assert.equal(display.includes('Original unverified, acceptance pending'), !!view.result)
    assert.doesNotMatch(display, /Acceptance passed|Worker exited|All done|Model received|\d+%/)
    assert.ok(view.updatedAt > 0)
    assert.equal(await panel.locator('[data-updated-at]').getAttribute('data-updated-at'), String(view.updatedAt))
    await inspect('events-' + name)
    event('events', { name, round, task: view.task.id, question: view.question?.id, answer: view.answer?.id,
      supplement: view.supplement?.id,
      updatedAt: view.updatedAt, entries, online: view.online, paused: view.paused })
    if (!open) await details.locator('summary').click()
  }
}
module.exports = { checkEvents, checkResult, observeEvents }
