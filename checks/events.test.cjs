const { test } = require('node:test')
const assert = require('node:assert/strict')
const { checkEvents, checkResult } = require('./events.cjs')

test('the compact result identifies this order and keeps the original answer in details after a supplement', () => {
  const result = { code: 'A4321', web: 0, store: 0, difference: 0 }
  const view = { round: 1, limit: 2, answer: { received: true, choice: 'code' }, result }
  const code = 'Returned\nOrder A4321'
  const records = 'Order 1 / 2\nControlled process · No model\nAnswer received · Order number only'
  checkResult(view, code, records)
  for (const wrong of [code.replace('A4321', 'A1234'), code + ' 3.00 CNY', code + records]) {
    assert.throws(() => checkResult(view, wrong, records), assert.AssertionError)
  }
  const supplement = { ...view, supplementResult: { code: result.code, web: 250, store: 550, difference: 300 } }
  const amount = 'Follow-up returned\nOrder A4321\nDifference 3.00 CNY Online 2.50 CNY Store 5.50 CNY\nFrom the saved order. No model call.'
  const after = records + '\nFollow-up received'
  checkResult(supplement, amount, after)
  assert.throws(() => checkResult(supplement, amount.replace('3.00', '2.00'), after), assert.AssertionError)
  assert.throws(() => checkResult(supplement, amount, records), assert.AssertionError)
  assert.throws(() => checkResult(supplement, amount, after.replace('Order number only', 'Both amounts and the difference')), assert.AssertionError)
})

test('the original worker receipt, question ID and actual result bound the display', () => {
  const kinds = ['task_registered', 'task_received', 'question', 'answer_registered', 'answer_received', 'result']
  const view = {
    round: 1, task: { id: 't' }, question: { id: 'q' }, answer: { id: 'a' },
    events: kinds.map((kind, i) => ({ kind, at: 12 + i })),
  }
  const member = ['task', 'question', 'answer', 'result'].map((kind, i) =>
    ({ kind, round: 1, pid: 22, id: i < 2 ? 't' : 'a', question: i ? 'q' : '' }))
  const committed = [member[0], member[2]].map(({ kind, id }) => ({ round: 1, kind, id }))
  const check = (changes = {}) => checkEvents({ view, member, committed, pid: 22, ...changes })
  check()
  for (const change of [{ pid: 23 }, { member: member.slice(0, 3) }, { committed: committed.slice(0, 1) },
    { view: { ...view, question: { id: 'same-text-new-question' } } },
    { view: { ...view, events: view.events.concat(view.events[5]) } },
    { view: { ...view, events: view.events.slice(1) } }]) assert.throws(() => check(change))
  const cut = { ...view, events: [...view.events.slice(0, 5), { kind: 'interrupted', at: 18 }] }
  check({ view: cut, member: member.slice(0, 3), stopped: true })
  assert.throws(() => check({ member: member.slice(0, 3), stopped: true }))
})

test('supplement links a distinct durable receipt and amounts to the same code-only answer', () => {
  const missing = { code: 'A1234', web: 0, store: 0, difference: 0 }
  const amounts = { code: 'A1234', web: 500, store: 625, difference: 125 }
  const kinds = ['task_registered', 'task_received', 'question', 'answer_registered', 'answer_received',
    'result', 'supplement_registered', 'supplement_received', 'supplement_result']
  const view = {
    round: 1, task: { id: 't' }, question: { id: 'q', code: missing.code },
    answer: { id: 'a', received: true, choice: 'code' }, result: missing,
    supplement: { id: 's', received: true }, supplementResult: amounts,
    events: kinds.map((kind, i) => ({ kind, at: 12 + i })),
  }
  const member = ['task', 'question', 'answer', 'result', 'supplement', 'supplement_result'].map((kind, i) =>
    ({ kind, round: 1, pid: 22, id: ['t', 'a', 's'][i >> 1], question: i ? 'q' : '',
      choice: i === 2 || i === 3 ? 'code' : '', ...(i === 5 ? amounts : missing) }))
  const committed = [member[0], member[2], member[4]].map(({ kind, id }) => ({ round: 1, kind, id }))
  const check = (changes = {}) => checkEvents({ view, member, committed, pid: 22, ...changes })
  check()
  check({ member: member.slice(0, 5), view: { ...view, supplementResult: undefined, events: view.events.slice(0, 8) } })
  const interrupted = view.events.with(8, { kind: 'interrupted', at: 20 })
  check({ stopped: true, member: member.slice(0, 5), view: { ...view, supplementResult: undefined, events: interrupted } })
  assert.throws(() => check({ stopped: true, view: { ...view, events: interrupted } }))
  for (const changes of [
    { committed: committed.slice(0, 2) }, { member: member.concat(member[4]) },
    { view: { ...view, supplement: { id: 'a', received: true } } },
    { view: { ...view, supplement: { id: 's', received: false } } },
    { view: { ...view, result: amounts } }, { view: { ...view, supplementResult: missing } },
    { view: { ...view, events: view.events.slice(0, 8) } },
    ...[4, 5].flatMap(i => ['pid', 'id', 'question', 'code'].map(key => ({
      member: member.with(i, { ...member[i], [key]: 'wrong' }),
    }))),
  ]) assert.throws(() => check(changes))
})

test('two same-code rounds have separate requests and ordered commits before each returned item', () => {
  const { verifyLog } = require('./followup.cjs')
  const member = [], committed = []
  for (const round of [1, 2]) {
    for (const [kind, reply] of [['task', 'question'], ['answer', 'result'], ['supplement', 'supplement_result']]) {
      const atNs = 100 + 3 * committed.length
      const id = kind + round
      const info = { round, id, pid: 22, t: 12, question: 'q' + round, code: 'A1234',
        choice: kind === 'answer' ? 'code' : '', web: 0, store: 0, difference: 0 }
      member.push({ ...info, kind, atNs, ...(kind === 'task' && { code: '', question: '' }) },
        { ...info, kind: reply, atNs: atNs + 2,
          ...(kind === 'supplement' && { web: round, store: 5, difference: 5 - round }) })
      committed.push({ round, kind, id, ns: atNs + 1 })
    }
  }
  verifyLog(member, committed)
  for (const [index, patch] of [[4, { id: 'task1' }], [7, { question: 'q1' }], [9, { atNs: 10 }],
    [10, { round: 1 }], [11, { kind: 'result' }]]) {
    assert.throws(() => verifyLog(member.with(index, { ...member[index], ...patch }), committed))
  }
  assert.throws(() => verifyLog(member, committed.with(2, { ...committed[2], ns: 10 })))
  assert.throws(() => verifyLog(member.concat(member[5]), committed))
  assert.throws(() => verifyLog(member, committed.concat(committed[2])))
})
