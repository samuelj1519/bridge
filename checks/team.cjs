const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const { randomInt } = require('node:crypto')
const { calibration, timing } = require('./rounds.cjs')
const { checkEvents } = require('./events.cjs')

const now = () => Number(process.hrtime.bigint())
const phases = ['task', 'question', 'answer', 'result']
function checkExit({ pid, exit, signal }) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1 && exit === 0 && signal === null,
    'shutdown failed: pid=' + pid + ', exit=' + exit + ', signal=' + signal)
}
function parseTeam(args) {
  const [bridge, choice, size, scenario] = args
  assert.ok(path.isAbsolute(bridge) && args.length === 4 && choice === 'team'
    && ['2', '5'].includes(size) && (['timing', 'recovery'].includes(scenario)
      || size === '5' && ['capacity', 'half'].includes(scenario)),
  'node checks/single.cjs /absolute/bridge team 2|5 timing|recovery or team 5 capacity|half')
  const count = Number(size)
  const limits = { timing: 50 / count, recovery: 2, capacity: 100, half: 100 }
  return { bridge, choice, count, scenario, limit: limits[scenario] }
}

function checkAmounts(details, { web, store }) {
  for (const [key, cents] of [['Online', web], ['Store', store], ['Difference', Math.abs(store - web)]]) {
    assert.ok(details.includes(key + ' ' + (cents / 100).toFixed(2) + ' CNY'), key)
  }
}

function verifyRound({ pid, round, code, choice, web, store, member, committed }) {
  const [t, q, a, r] = member
  assert.deepEqual(member.map(row => row.kind), phases)
  assert.ok(member.every((row, i) => row.pid === pid && row.round === round && row.id
    && Number.isSafeInteger(row.atNs) && row.atNs > 0 && (!i || row.atNs >= member[i-1].atNs)))
  assert.ok(q.question && q.id === t.id && a.id !== t.id && r.id === a.id)
  for (const row of [q, a, r]) {
    assert.equal(row.code, code)
    assert.equal(row.question, q.question)
    if (row !== q) assert.equal(row.choice, choice)
  }
  assert.deepEqual([r.web, r.store, r.difference], choice === 'code' ? [0, 0, 0] : [web, store, Math.abs(web - store)])
  assert.equal(committed.length, 2)
  for (const [i, receipt] of [t, a].entries()) {
    const commit = committed[i]
    assert.ok(commit.id === receipt.id && commit.round === round && commit.kind === receipt.kind
      && Number.isSafeInteger(commit.ns) && commit.ns >= receipt.atNs)
  }
}

function visibleTitle({ id, round, title }) {
  if (document.visibilityState !== 'visible') return false
  const selector = '[data-member="' + id + '"][data-round="' + round + '"] strong'
  const el = [...document.querySelectorAll(selector)].find(node => node.textContent === title)
  if (!el?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 &&
    r.right <= innerWidth && r.bottom <= innerHeight &&
    el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
}

async function observeTeam(o) {
  const { count, limit, root, event, command, session, scenario, until, signal } = o
  const recovery = scenario === 'recovery'
  const ids = Array.from({ length: count }, (_, i) => '0' + (i + 1))
  const file = (id, name = '') => path.join(root, id, name)
  const logs = (id, type) => o.rows(file(id, type + '.jsonl'))
  const status = id => JSON.parse(command('status', file(id))).view
  const row = id => o.panel.locator('[data-member="' + id + '"]')
  const button = (id, name) => row(id).getByRole('button', { name, exact: true })
  async function click(id, label) {
    signal.throwIfAborted()
    await button(id, label).click()
  }
  const waitText = (id, text) => until(async () => (await row(id).innerText()).includes(text), id + text)
  for (const id of ids) fs.mkdirSync(file(id), { mode: 0o700 })
  const { socket, managerPID, members } = await o.startMember()
  assert.deepEqual(members.map(m => m.id), ids)
  for (const key of ['pid', 'address']) assert.equal(new Set(members.map(m => m[key])).size, count)
  event('members', { managerPID, members, limit, scenario })
  const roster = []
  for (const { id, address } of members) {
    command('init', file(id), session, socket, address, String(limit), 'fixed')
    const pair = JSON.parse(fs.readFileSync(file(id, 'pair.json')))
    assert.equal(pair.session, session)
    roster.push({ id, key: pair.key })
    await o.serve(id)
  }
  assert.equal(new Set(roster.map(m => m.key)).size, count)
  fs.writeFileSync(path.join(root, 'team.part'), JSON.stringify({ session, members: roster }), { flag: 'wx' })
  fs.renameSync(path.join(root, 'team.part'), path.join(root, 'team.json'))
  for (const id of ids) {
    await waitText(id, 'Paused')
    await click(id, 'Resume dispatch')
    await waitText(id, 'Dispatch enabled')
  }
  await o.inspect('ready')

  const probes = [], legs = [], used = new Set()
  function calibrate() {
    const batch = Array.from({ length: 5 }, () => ({ before: now(), worker: Number(command('clock')), after: now() }))
    probes.push(...batch)
    event('clock', { probes: batch })
    return calibration(probes)
  }
  calibrate()
  function measured(item, phase, start, end, id) {
    const leg = { member: item.id, round: item.round, phase, start, end, id }
    event('measured', leg)
    legs.push(leg)
  }
  async function deliver(item, phase, label) {
    const { id, round } = item
    const count = (round - 1) * 2 + (phase === 'task' ? 1 : 2)
    const target = button(id, label)
    await target.waitFor()
    signal.throwIfAborted()
    const start = now()
    event('click', { id, round, phase, start })
    await target.click()
    await until(() => logs(id, 'committed').length >= count, id + phase + ' commit')
    const commits = logs(id, 'committed')
    assert.equal(commits.length, count)
    assert.equal(commits.at(-1).kind, phase)
    measured(item, phase, start, commits.at(-1).ns, commits.at(-1).id)
  }
  async function display(item, phase) {
    const { id, round, code } = item
    const input = { id, round, title: (phase === 'question' ? 'Your turn · ' : 'Review result · ') + code }
    const handle = await o.ui.waitForFunction(visibleTitle, input, { timeout: 6000 })
    await handle.dispose()
    await o.ui.evaluate(async () => {
      await new Promise(requestAnimationFrame)
      await new Promise(requestAnimationFrame)
    })
    assert.ok(await o.ui.evaluate(visibleTitle, input))
    const end = now()
    const record = logs(id, 'member').at(-1)
    assert.ok(record.round === round && record.pid === item.pid && record.kind === phase && record.code === code)
    measured(item, phase, record.atNs, end, record.id)
  }
  async function ask(item) {
    const { id, round, code, web, store } = item
    const sample = file(id, round === 1 ? 'sample.json' : 'sample-' + round + '.json')
    assert.ok(status(id).task.received)
    fs.writeFileSync(sample + '.part', JSON.stringify({ code, web, store }), { flag: 'wx' })
    event('sample', { id, round, code, web, store, ns: now() })
    fs.renameSync(sample + '.part', sample)
    await display(item, 'question')
  }
  async function confirm(item) {
    const { id, round, pid, choice } = item
    const member = logs(id, 'member'), committed = logs(id, 'committed')
    assert.equal(member.length, 4 * round)
    assert.equal(committed.length, 2 * round)
    const last = { member: member.slice(-4), committed: committed.slice(-2) }
    verifyRound({ ...item, ...last })
    const v = status(id)
    const [t, q, a] = last.member
    assert.deepEqual(v.task, { id: t.id, received: true })
    assert.deepEqual(v.question, { id: q.question, code: item.code, version: 1 })
    assert.deepEqual(v.answer, { id: a.id, choice, received: true })
    assert.ok(v.result && v.round === round && v.limit === limit)
    assert.equal(v.real, false)
    assert.ok(await row(id).getByText('Controlled process · No model', { exact: true }).isVisible())
    checkEvents({ view: v, pid, ...last })
    for (const key of [t.id, q.question, a.id]) {
      assert.ok(!used.has(key), 'reused identifier')
      used.add(key)
    }
    await click(id, 'View records')
    const details = await row(id).innerText()
    assert.deepEqual(await row(id).locator('code').allTextContents(), [t.id, q.question, a.id])
    assert.deepEqual(await row(id).locator('[data-event]').evaluateAll(list => list.map(el => el.dataset.event)),
      v.events.map(e => e.kind))
    assert.match(details, /Answer received/)
    assert.match(details, /Original unverified, acceptance pending/)
    if (choice === 'sources') {
      checkAmounts(details, item)
    } else {
      assert.match(details, /Order number only/)
      assert.ok(!details.includes(' CNY'))
    }
    if (round === 1 && id === '01') await o.inspect('detail')
    await click(id, 'Collapse')
    event('verified', { id, round, task: t.id, question: q.question, answer: a.id, choice, result: v.result, events: v.events })
  }
  async function answer(item) {
    const { id, choice } = item
    await click(id, 'View question')
    await button(id, 'Order number only').waitFor()
    assert.equal((await row(id).locator('code').allTextContents())[1], logs(id, 'member').at(-1).question)
    await deliver(item, 'answer', choice === 'sources' ? 'Check online and store amounts' : 'Order number only')
    await display(item, 'result')
    await confirm(item)
  }
  async function checkOriginal(id, before, start, source, paused) {
    const title = 'Your turn · ' + before.question.code
    const input = { id, title, round: before.round }
    await (await o.ui.waitForFunction(visibleTitle, input, { timeout: 5000 })).dispose()
    await waitText(id, paused ? 'Paused' : 'Dispatch enabled')
    await o.ui.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.ok(await o.ui.evaluate(visibleTitle, input))
    const end = now()
    const ms = (end - start) / 1e6
    const current = status(id)
    assert.equal(current.paused, paused)
    assert.deepEqual(current.events, before.events)
    assert.deepEqual(current.task, before.task)
    assert.deepEqual(current.question, before.question)
    assert.equal(current.answer, undefined)
    assert.equal(logs(id, 'member').length, 4 * (before.round - 1) + 2)
    const { task, question, events, epoch, generation } = before
    event('recovered', { id, source, start, end, ms, original: { task, question, events, epoch, generation }, current })
    assert.ok(ms <= 5000, source + ' exceeded 5s')
  }
  async function goAway(code) {
    const originals = ids.map(status)
    await o.ui.getByText('\u65b0\u4f1a\u8bdd', { exact: true }).first().click()
    const previous = o.ui.locator('[role="treeitem"][data-row-key="session:' + session + '"]')
    await until(async () => await previous.getAttribute('aria-selected') !== 'true'
      && await o.panel.count() === 0 && await o.draft(''), 'new chat, empty composer')
    const second = await o.ordinary('Reflections in the water', 2)
    assert.notEqual(second, session)
    await o.edit.fill('Another draft')
    await o.ui.waitForTimeout(450)
    assert.equal(await o.panel.count(), 0)
    assert.ok(!(await o.ui.locator('body').innerText()).includes(code))
    await o.checkFocus('Another draft')
    await o.screenshot('neighbor')
    event('neighbor', { panel: false, draft: true })
    const start = now()
    await o.ui.locator('[role="treeitem"][data-row-key="session:' + session + '"]').click()
    for (const [i, id] of ids.entries()) await checkOriginal(id, originals[i], start, 'conversation', false)
    await until(() => o.draft('Draft — keep private'), 'restored draft')
    await o.inspect('returned')
    await o.closeWeb()
    await until(() => ids.every(id => status(id).paused), 'all paused on disconnect')
    const restart = now()
    await o.openWeb()
    await o.ui.locator('[role="treeitem"][data-row-key="session:' + session + '"]').click()
    for (const [i, id] of ids.entries()) {
      await checkOriginal(id, originals[i], restart, 'host', true)
      assert.ok(status(id).generation > originals[i].generation)
    }
    await o.inspect('rejoined')
    event('draft', { sameBrowser: true, newBrowser: await o.draft('Draft — keep private') })
    for (const id of ids) {
      await click(id, 'View question')
      assert.ok(await button(id, 'Check online and store amounts').isDisabled())
      assert.ok(await button(id, 'Order number only').isDisabled())
      await click(id, 'Collapse')
      await click(id, 'Resume dispatch')
      await waitText(id, 'Dispatch enabled')
      const current = status(id)
      assert.ok(!current.paused && !current.answer && current.online)
      assert.deepEqual(current.question, originals[ids.indexOf(id)].question)
      event('explicit-resume', { id, epoch: current.epoch, generation: current.generation, question: current.question })
    }
  }
  const half = scenario === 'half'
    ? require('./half.cjs').halfHour(o, { managerPID, members, logs, status, row }) : null
  for (let round = 1; round <= limit; round++) {
    if (half) await half.before(round)
    const code = 'A' + randomInt(1000, 10000)
    const items = members.map((m, i) => {
      const web = 500 + 10 * round + i
      const store = web + (round % 4 < 2 ? -1 : 1) * randomInt(1, 500)
      return { ...m, round, code, web, store, choice: (round + i) % 2 ? 'sources' : 'code' }
    })
    for (const item of items) {
      await deliver(item, 'task', round === 1 ? 'Check order' : 'Check next order')
      await until(async () => await row(item.id).getAttribute('data-round') === String(round)
        && (await row(item.id).innerText()).includes('Task received'), 'new receipt')
    }
    await o.edit.fill('Draft — keep private')
    const [first, ...others] = items
    if ((recovery && round === 1) || (half && round === 51)) {
      await Promise.all(others.map(ask))
      await o.checkFocus('Draft — keep private')
      const waitingForSample = 4 * (round - 1) + 1
      assert.equal(logs('01', 'member').length, waitingForSample)
      await o.inspect('slow')
      await answer(others[0])
      assert.equal(logs('01', 'member').length, waitingForSample)
      await ask(first)
      await click('01', 'Pause dispatch')
      await waitText('01', 'Paused')
      await click('01', 'View question')
      assert.ok(await button('01', 'Order number only').isDisabled())
      assert.ok(await button('01', 'Check online and store amounts').isDisabled())
      await o.inspect('partial')
      await o.ui.keyboard.press('Escape')
      await button('01', 'View question').waitFor()
      const before = status('01')
      await o.stop('01')
      await waitText('01', 'Disconnected')
      assert.ok(!(await row('01').innerText()).includes(code))
      assert.ok(await row('01').getByText('Mode unknown', { exact: true }).isVisible())
      await o.inspect('offline')
      for (const item of others.slice(1)) await answer(item)
      const restart = now()
      await o.serve('01')
      await checkOriginal('01', before, restart, 'service', true)
      if (half) {
        await click('01', 'View question')
        for (const label of ['Order number only', 'Check online and store amounts']) assert.ok(await button('01', label).isDisabled())
        await o.inspect('reconnected')
        await click('01', 'Collapse')
      }
      signal.throwIfAborted()
      await button('01', 'Resume dispatch').press('Enter')
      await waitText('01', 'Dispatch enabled')
      if (half) {
        const current = status('01')
        assert.ok(current.online && !current.paused && !current.answer)
        assert.deepEqual(current.question, before.question)
        event('explicit-resume', { id: '01', epoch: current.epoch, generation: current.generation, question: current.question })
      }
      await answer(first)
    } else {
      await Promise.all(items.map(ask))
      await o.checkFocus('Draft — keep private')
      if (round === 1 || recovery) await o.inspect('pending')
      if (recovery) {
        await o.ui.setViewportSize({ width: 412, height: 844 })
        await until(() => o.panel.evaluate(el => el.getBoundingClientRect().left >= 0), 'narrow dock')
        await o.inspect('narrow')
        await o.ui.setViewportSize({ width: 1160, height: 820 })
        await o.ui.waitForTimeout(550)
        await goAway(code)
      }
      for (const item of items.toReversed()) await answer(item)
    }
    if (round === Math.ceil(limit / 2)) calibrate()
    if (half) await half.after(round, legs)
  }
  await o.inspect('results')
  for (const id of ids) {
    assert.equal(await button(id, 'Check next order').count(), 0)
    const history = logs(id, 'member')
    for (const r of [1, limit]) {
      const [t, q, a] = history.slice((r - 1) * 4)
      for (const key of [t.id, a.id]) {
        const v = JSON.parse(command('lookup', file(id), key)).view
        assert.ok(v.round === r && v.task.id === t.id && v.question.id === q.question && v.answer.id === a.id)
      }
    }
    assert.equal(logs(id, 'member').length, limit * 4)
    assert.equal(logs(id, 'committed').length, limit * 2)
  }
  const clocks = calibrate()
  const report = timing(legs, clocks, limit * count)
  const byMember = Object.fromEntries(ids.map(id => [id, timing(legs.filter(l => l.member === id), clocks, limit)]))
  event('timing', { report, byMember, clocks })
  assert.ok(report.pass && Object.values(byMember).every(r => r.pass), 'online target missed')
  return { scenario, count, verified: count * limit, down: report.down, up: report.up }
}

module.exports = { parseTeam, verifyRound, checkAmounts, checkExit, observeTeam }
