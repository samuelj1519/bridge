const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const now = () => Number(process.hrtime.bigint())

function contextGrowth(trace, log) {
  const replies = trace.filter(row => row.kind === 'reply')
  const slots = [...log.matchAll(/stop processing: n_tokens = (\d+), truncated = (\d+)/g)]
  assert.equal(replies.length, 48)
  assert.equal(slots.length, replies.length)
  for (const [i, reply] of replies.entries()) {
    assert.equal(slots[i][2], '0')
    // The final sampled token is returned without another decode into the slot.
    assert.equal(Number(slots[i][1]) + 1, reply.input + reply.tokens)
    if (i) assert.ok(reply.input > replies[i - 1].input)
  }
  const last = replies.at(-1).input
  assert.ok(last > 1840 && last < 4096)
  return { first: replies[0].input, last, slots: slots.length }
}

function sameIdle(before, after, page) {
  assert.deepEqual(after, before)
  assert.ok(page.checks > 2 && page.ticks > 0 && page.lost === 0, 'lost visible state or missing idle observations')
}

async function watchIdle({ cli, ui, panel, edit, checkFocus, event, inspect, signal }, log, stage, ms) {
  const draft = 'Resume review of order twelve'
  const question = stage === 'question'
  if (question) await edit.fill(draft)
  else await edit.focus()
  await checkFocus(draft)
  const sample = () => ({
    view: cli('status').view, attempts: log('member').length, committed: log('committed').length,
    trace: log('agent/model').length, agent: log('agent').length,
  })
  const before = sample()
  assert.ok(before.view.online && !before.view.paused && before.view.round === 12)
  assert.equal(before.trace, question ? 46 : 48)
  assert.equal(before.committed, question ? 23 : 24)
  await inspect('idle-' + stage)
  await panel.evaluate((el, question) => {
    const text = el.innerText
    const buttons = question ? ['Both amounts and the difference', 'Order number only'] : ['Check next order']
    let checks = 0, ticks = 0, lost = 0
    let last = performance.now(), maxGapMs = 0
    const gap = () => {
      const current = performance.now()
      maxGapMs = Math.max(maxGapMs, current - last)
      last = current
    }
    const check = () => {
      checks++
      if (!el.isConnected || !el.checkVisibility() || el.innerText !== text ||
          !buttons.every(name => [...el.querySelectorAll('button')].some(b =>
            b.getAttribute('aria-label') === name && b.innerText.includes(name) && b.checkVisibility() && !b.disabled))) lost++
    }
    const observer = new MutationObserver(check)
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ['disabled', 'hidden', 'aria-expanded'] })
    const timer = setInterval(() => { ticks++; gap(); check() }, 1000)
    check()
    window.finishBridgeIdle = () => {
      clearInterval(timer)
      observer.disconnect()
      gap()
      check()
      delete window.finishBridgeIdle
      return { checks, ticks, maxGapMs, lost }
    }
  }, question)
  const start = now()
  event('idle', { stage, round: 12, ms, start, before })
  const target = start + ms * 1e6
  do { await delay(Math.ceil((target - now()) / 1e6), undefined, { signal }) } while (now() < target)
  const page = await ui.evaluate(() => window.finishBridgeIdle())
  const after = sample()
  event('resumed', { stage, round: 12, start, end: now(), after, page })
  sameIdle(before, after, page)
  assert.ok(page.ticks >= ms / 1000 - 1, 'insufficient samples during idle')
  await checkFocus(draft)
  await inspect('back-' + stage)
}

module.exports = { contextGrowth, sameIdle, watchIdle }
