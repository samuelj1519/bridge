const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const now = () => Number(process.hrtime.bigint())

function returned(before, view, expected, host, at) {
  for (const key of ['round', 'task', 'question', 'answer', 'result']) assert.deepEqual(view[key], expected[key])
  assert.equal(view.expires, before.expires)
  assert.ok(view.expires > at && view.online && !view.resumeBlocked)
  assert.ok(view.generation >= before.generation)
  if (host) assert.ok(view.generation > before.generation)
  if (view.generation !== before.generation || view.epoch !== before.epoch || view.paused) {
    assert.ok(view.paused && view.epoch > before.epoch)
  }
}

async function monitor({ journey, event, root, signal }, launch = spawn) {
  signal.throwIfAborted()
  const child = launch('/usr/bin/python3', ['-IB', path.join(__dirname, 'power.py'), journey], {
    signal, cwd: root, stdio: ['ignore', 'pipe', 'inherit'],
    env: { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
  })
  const closed = new Promise(resolve => child.once('close', resolve))
  let armed, result, failure
  function fail(error) {
    if (failure) return
    failure = error
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  child.on('error', fail)
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      signal.throwIfAborted()
      const { kind, ...data } = JSON.parse(line)
      assert.equal(data.mode, journey)
      event(kind, data)
      if (!armed) {
        assert.equal(kind, 'armed')
        armed = data.before
        console.log('armed', journey)
      } else {
        assert.equal(kind, 'power')
        assert.deepEqual(data.before, armed)
        result = data
      }
    }
  } catch (error) {
    fail(error)
  }
  const exit = await closed
  signal.throwIfAborted()
  if (failure) throw failure
  assert.ok(exit === 0 && result?.verified, 'power observation unverified')
  assert.equal(result.slept, journey === 'wake')
}

function journeyChecks(options, log, showHeading) {
  const { journey, chats, cli, until, button, screenshot, event, checkFocus, draft, inspect, signal } = options
  const host = journey === 'host', switching = journey === 'switch'
  const original = round => 'Original draft ' + round
  const neighbor = round => 'Adjacent draft ' + round
  const wakeDraft = 'Resume review after wake'
  let before, pid, bridge
  const counts = () => ({ member: log('member').length, committed: log('committed').length,
    agent: log('agent').length, trace: log('agent/model').length })
  function checkCounts(round) {
    const n = 4 * round - 2
    const current = counts()
    assert.deepEqual(current, { member: n, committed: n / 2, agent: options.real ? n / 2 + 1 : 0,
      trace: options.real ? n : 0 })
    return current
  }
  function row(index) {
    assert.match(chats[index], /^[A-Za-z0-9_-]+$/)
    return options.ui.locator('[role="treeitem"][data-row-key="session:' + chats[index] + '"]')
  }
  async function selected(index) {
    await until(async () => await row(index).getAttribute('aria-selected') === 'true', 'selected conversation')
  }
  function capture(round, task) {
    before = cli('status').view
    pid = options.hostPID
    bridge = options.servicePID
    assert.ok(before.online && !before.paused && before.expires > Date.now())
    assert.equal(before.round, round)
    assert.deepEqual(before.task, { id: task.id, received: true })
    assert.equal(!!before.question, !switching && !host || round === 2)
    event('departure', { round, before, host: pid, bridge, counts: counts() })
  }
  async function leave(round, task) {
    await selected(0)
    capture(round, task)
    if (host) {
      await options.closeHost()
      await until(() => cli('status').view.paused, 'freeze on exit')
      const view = cli('status').view
      assert.ok(view.epoch > before.epoch)
      event('frozen', { round, view })
      return
    }
    await options.edit.fill(original(round))
    await checkFocus(original(round))
    if (round === 1) {
      await options.ui.getByText('\u65b0\u4f1a\u8bdd', { exact: true }).first().click()
      await delay(450)
      chats.push(await options.ordinary('An egret’s wings', 2))
      assert.notEqual(chats[0], chats[1])
    } else {
      await row(1).click()
      await selected(1)
      await until(() => draft(neighbor(1)), 'neighbor draft')
    }
    await selected(1)
    await options.edit.fill(neighbor(round))
    await checkFocus(neighbor(round))
    await options.ui.evaluate(task => {
      let samples = 0, exposed = false
      function inspect() {
        samples++
        const text = document.body.innerText
        if (document.querySelector('section[aria-label="Reviewer progress"]') ||
            [task, 'Your turn', 'Review result', 'online and store totals', 'Check order', 'Order number only', 'amounts differ'].some(s => text.includes(s))) exposed = true
      }
      const observer = new MutationObserver(inspect)
      observer.observe(document.body, { childList: true, characterData: true, subtree: true })
      inspect()
      window.finishNeighbor = () => {
        observer.disconnect()
        inspect()
        delete window.finishNeighbor
        return { samples, exposed }
      }
    }, task.id)
    event('away', { round })
  }
  async function back(round, task, code) {
    await until(() => cli('status').view.question, 'pending on original member', options.real ? 60000 : 8000)
    const pending = cli('status').view
    assert.equal(pending.task.id, task.id)
    assert.equal(pending.question.code, code)
    assert.ok(!pending.answer && !pending.result)
    event('pending-away', { round, pending, counts: checkCounts(round) })
    if (host) assert.ok(pending.paused)
    else {
      await delay(400)
      await selected(1)
      await checkFocus(neighbor(round))
      await screenshot('neighbor-' + round)
      assert.equal(await options.panel.count(), 0)
      const body = await options.ui.locator('body').innerText()
      for (const text of [code, pending.question.id, original(round)]) assert.ok(!body.includes(text))
      const observations = await options.ui.evaluate(() => window.finishNeighbor())
      event('neighbor', { round, ...observations, draft: true })
      assert.equal(observations.exposed, false)
    }
    signal.throwIfAborted()
    const start = now()
    if (host) {
      await options.openWeb(true)
      assert.notEqual(options.hostPID, pid)
    }
    const open = now()
    await row(0).click()
    await selected(0)
    await showHeading(round, 'Your turn · ' + code)
    event('returned', { round, start, open, end: now(), host: options.hostPID, bridge: options.servicePID })
    if (switching) await until(() => draft(original(round)), 'original draft')
  }
  async function waitForWake(expected) {
    await selected(0)
    capture(1, expected.task)
    returned(before, before, expected, false, Date.now())
    checkCounts(1)
    await options.edit.fill(wakeDraft)
    await checkFocus(wakeDraft)
    await inspect('before-' + journey)
    const { powerView } = options
    await monitor({ ...options, event(kind, data) {
      event(kind, data)
      powerView.power(kind, data)
    } })
    const start = now()
    const view = await powerView.fresh()
    returned(before, view, expected, false, Date.now())
    await showHeading(1, 'Your turn · ' + expected.question.code)
    await checkFocus(wakeDraft)
    event('fresh-view', { start, end: now(), view, counts: checkCounts(1) })
  }
  async function verify(round, expected) {
    assert.equal(options.servicePID, bridge)
    if (!host) assert.equal(options.hostPID, pid)
    await selected(0)
    const view = cli('lookup', expected.task.id).view
    returned(before, view, expected, host, Date.now())
    const { panel } = options
    const details = panel.locator('summary')
    await details.click()
    for (const id of [expected.task.id, expected.question.id]) await panel.getByText(id, { exact: true }).waitFor()
    await details.click()
    assert.equal(await button('View question').count(), 0)
    for (const label of ['Both amounts and the difference', 'Order number only']) {
      if (view.paused) assert.equal(await button(label).count(), 0)
      else assert.ok(await button(label).isEnabled())
    }
    await inspect('return-' + round)
    await options.verifyEvents(panel, view, 'return-' + round)
    event('checked-return', { round, view, counts: checkCounts(round), draft: !host })
    if (view.paused) {
      signal.throwIfAborted()
      await button('Resume').click()
      await button('Pause').waitFor()
      const active = cli('status').view
      assert.ok(!active.paused && active.online && active.generation === view.generation)
      assert.deepEqual(active.question, expected.question)
      event('explicit-resume', { round, active, counts: checkCounts(round) })
    }
  }
  return { moves: switching || host, leave, back, waitForWake, verify }
}

module.exports = { returned, journeyChecks, monitor }
