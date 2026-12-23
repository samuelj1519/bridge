const { test } = require('node:test')
const assert = require('node:assert/strict')
const { parseTeam, verifyRound, checkAmounts } = require('./team.cjs')

test('final or replaced processes cannot exit with an error unnoticed', () => {
  const { checkExit } = require('./team.cjs')
  const normal = { pid: 100, exit: 0, signal: null }
  checkExit(normal)
  assert.throws(() => checkExit({ ...normal, exit: 1 }), /shutdown/)
  assert.throws(() => checkExit({ ...normal, exit: null, signal: 'SIGKILL' }), /shutdown/)
})

test('A6511 and its reverse both differ by 17 cents, never minus 17', () => {
  checkAmounts('Online 12.30 CNY Store 12.13 CNY Difference 0.17 CNY', { web: 1230, store: 1213 })
  checkAmounts('Online 12.13 CNY Store 12.30 CNY Difference 0.17 CNY', { web: 1213, store: 1230 })
  assert.throws(() => checkAmounts('Online 12.30 CNY Store 12.13 CNY Difference -0.17 CNY', { web: 1230, store: 1213 }))
})

test('two and five reviewers have fixed timing loads and no model path', () => {
  const run = (...args) => parseTeam(['/tmp/build', 'team', ...args])
  assert.equal(run('2', 'timing').limit, 25)
  assert.equal(run('5', 'timing').limit, 10)
  assert.equal(run('2', 'recovery').limit, 2)
  assert.equal(run('5', 'capacity').limit, 100)
  assert.equal(run('5', 'half').limit, 100)
  assert.throws(() => run('2', 'half'))
  assert.throws(() => run('5', 'half', 'agent'))
  assert.throws(() => run('2', 'capacity'))
  for (const args of [['3', 'timing'], ['05', 'timing'], ['2', 'agent'], ['2', 'timing', 'extra']]) {
    assert.throws(() => run(...args))
  }
})

test('matching order text cannot conceal wrong process, wrong question, extra receipt or missing commit', () => {
  const member = ['task', 'question', 'answer', 'result'].map((kind, i) => ({
    pid: 32, round: 1, id: i < 2 ? 't' : 'a', kind, question: i ? 'q' : '', atNs: i + 1,
    code: i ? 'A1234' : '', choice: i < 2 ? '' : 'code', web: 0, store: 0, difference: 0,
  }))
  const committed = [member[0], member[2]].map(({ round, id, kind, atNs }) => ({ round, id, kind, ns: atNs }))
  const check = (extra = {}) => verifyRound({ pid:32, round:1, code:'A1234', choice:'code', member, committed, ...extra })
  check()
  for (const extra of [{ pid: 33 }, { member: [...member,member[0]] }, { committed: committed.slice(0,1) },
    { member: member.map((e,i) => i === 2 ? { ...e, question:'old' } : e) }, {choice:'sources'}]) {
    assert.throws(() => check(extra))
  }
})
