import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

const client = readFileSync(new URL('./desktop/client.js', import.meta.url), 'utf8')
const ready = { state: 'ready', sourceName: 'draft.sql', message: 'Send your goal once' }
const complete = {
  ...ready, state: 'complete', message: 'Verification passed', verified: { version: 2, sha256: 'a'.repeat(64) },
  artifact: '/private/tmp/this-run/delivery.txt', text: 'select 1 < 2;\n',
}
const success = value => ({ ok: true, value })
const find = (node, tag) => node?.tag === tag ? node : node?.children?.map(n => find(n, tag)).find(Boolean)
const text = node => typeof node === 'string' ? node : node?.children?.map(text).join('') ?? ''

test('the local page and desktop plugin each mount a single entry point', () => {
  const standalone = {}
  runInNewContext(client, { window: standalone })
  assert.equal(typeof standalone.mountBridgeConsole, 'function')
  const registered = []
  const desktop = { __ModuleLoader__: { load: entry => registered.push(entry.id) } }
  runInNewContext(client, { window: desktop })
  assert.deepEqual(registered, ['bridge-team-desktop'])
  assert.equal(desktop.mountBridgeConsole, undefined)
})

test('the console waits for its first frame and preserves history selection until a new lead instruction', {
  skip: !process.env.BRIDGE_PLAYWRIGHT || !process.env.BRIDGE_CHROMIUM,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.BRIDGE_PLAYWRIGHT)
  const browser = await chromium.launch({ executablePath: process.env.BRIDGE_CHROMIUM })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(3000)
  await page.addScriptTag({ content: client })
  await page.evaluate(() => { window.panel = window.mountBridgeConsole(document.body, true) })
  const draw = value => page.evaluate(board => window.panel.update(board), value)
  await draw(null)
  assert.equal(await page.locator('button:visible').count(), 0)
  const first = { address: 't1', op: 'author', version: 0, state: 'finished', text: 'Output  First draft' }
  const next = { ...first, address: 't2', version: 1, text: 'Output  Revised draft' }
  const board = { ...ready, state: 'running', version: 1,
    members: [{ id: 'codex', jobs: [first, next] }, { id: 'agy', jobs: [] }],
    guide: { seq: 1, status: 'answered', view: 'all', message: 'All' } }
  await draw(board)
  const codex = page.locator('[data-member=codex]')
  await codex.locator('[data-history]').selectOption('t1')
  await draw(board)
  assert.equal(await codex.locator('[data-screen]').textContent(), first.text)
  board.guide = { ...board.guide, revision: 1, view: 'terminal', member: 'agy', message: 'Show review' }
  await draw(board)
  assert.equal(await codex.isVisible(), false)
  await page.locator('[data-member=agy] [data-expand]').press('Enter')
  await draw(board)
  assert.equal(await codex.isVisible(), true)
  assert.equal(await codex.locator('[data-screen]').textContent(), next.text)
  await draw({ ...board, canSteer:true })
  assert.match(await page.locator('body').innerText(), /add requirements/)
  await draw({ ...board, canSteer:true, reviewPassed:true })
  assert.doesNotMatch(await page.locator('body').innerText(), /add requirements/)
  await draw({ ...board, canSteer:false, message:'Verifying delivery' })
  const verifying = await page.locator('body').innerText()
  assert.doesNotMatch(verifying, /add requirements/)
  assert.match(verifying, /Verifying delivery/)
  assert.match(verifying, /Do not send more messages/)
})

test('native mode keeps revisions separate on the same terminal and labels summaries on narrow screens', {
  skip: !process.env.BRIDGE_PLAYWRIGHT || !process.env.BRIDGE_CHROMIUM,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.BRIDGE_PLAYWRIGHT)
  const browser = await chromium.launch({ executablePath: process.env.BRIDGE_CHROMIUM })
  t.after(() => browser.close())
  for (const dock of [false, true]) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(3000)
    await page.addScriptTag({ content: client })
    await page.evaluate(mode => { window.panel = window.mountBridgeConsole(document.body, mode) }, dock)
    const first = { token:'abc', address:'t3', op:'author', version:0, state:'finished',
      text:'Assignment summary · codex\nTask  First draft\nStatus  Reply received\n' }
    const next = { ...first, token:'def', version:1, state:'live',
      text:'Assignment summary · codex\nTask  Revision\nStatus  Assigned, awaiting receipt\n' }
    const board = { ...ready, state:'running', version:1, native:true,
      members:[{id:'codex', jobs:[first]}, {id:'agy', jobs:[]}] }
    const draw = () => {
      next.sampledAt = Date.now()
      return page.evaluate(data => window.panel.update(data), board)
    }
    await draw()
    const card = page.locator('[data-member=codex]')
    const screen = card.locator('[data-screen]')
    const history = card.locator('[data-history]')
    assert.equal(await screen.getAttribute('aria-label'), 'Codex CLI Assignment summary')
    assert.match(await card.innerText(), /Reply received/)
    const visible = await page.locator('body').innerText()
    assert.match(await page.locator('.bc-status').innerText(), /Assignment summary/)
    assert.match(visible, /Herdr/)
    assert.doesNotMatch(visible, /Exited|Final screen|Live screen|Raw/)
    await screen.evaluate(el => getSelection().selectAllChildren(el))
    board.members[0].jobs.push(next)
    await draw()
    assert.equal(await screen.textContent(), first.text)
    assert.equal(await history.inputValue(), first.token)
    assert.deepEqual(await history.locator('option').allTextContents(), ['Latest · Assignment 2', 'Assignment 1'])
    await card.locator('[data-latest]').click()
    assert.equal(await card.getAttribute('data-dispatch'), next.token)
    assert.equal(await card.getAttribute('data-status'), 'live')
    assert.equal(await screen.textContent(), next.text)
    assert.equal(await screen.locator('[data-part=Status]').count(), 1)
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true)
    await page.evaluate(() => window.panel.update(null))
    assert.match(await card.innerText(), /Summary out of date/)
    await draw()
    await history.selectOption(first.token)
    next.state = 'finished'
    next.text = next.text.replace('Assigned, awaiting receipt', 'Reply received') + 'Reply  Revised draft\n'
    await draw()
    assert.equal(await card.getAttribute('data-dispatch'), first.token)
    assert.match(await card.innerText(), /Past summary/)
    await card.locator('[data-latest]').click()
    assert.equal(await screen.textContent(), next.text)
    assert.match(await card.innerText(), /Reply received/)
    await page.close()
  }
})

test('usage by member and stage shows coverage, distinguishes unknown from zero and survives disconnect and delivery', {
  skip: !process.env.BRIDGE_PLAYWRIGHT || !process.env.BRIDGE_CHROMIUM,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.BRIDGE_PLAYWRIGHT)
  const browser = await chromium.launch({ executablePath: process.env.BRIDGE_CHROMIUM })
  t.after(() => browser.close())
  const errors = []
  for (const dock of [false, true]) {
    const page = await browser.newPage({ viewport:{width:dock ? 360 : 1280, height:820},
      reducedMotion:'reduce', colorScheme:dock ? 'dark' : 'light' })
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', event => { if (event.type() === 'error') errors.push(event.text()) })
    page.setDefaultTimeout(3000)
    await page.addScriptTag({ content: client })
    await page.evaluate(mode => { window.panel = window.mountBridgeConsole(document.body, mode) }, dock)
    const draw = value => page.evaluate(data => window.panel.update(data), value)
    const board = { ...ready, native:dock, leader:dock ? 'DSH' : 'Codex Desktop',
      members:[{id:'codex',jobs:[]},{id:'agy',jobs:[]}] }
    const toggle = page.locator('[data-usage-toggle]')
    const panel = page.locator('[data-usage-panel]')
    await draw(board)
    assert.ok(await toggle.isHidden())
    const waiting = {known:0, attempts:0, input:0, output:0, total:0}
    board.usage = {total:waiting,members:[],stages:[]}
    await draw(board)
    assert.match(await toggle.innerText(), /Usage pending/)
    const unknown = {...waiting,id:'leader',attempts:1}
    board.state = 'running'
    board.usage = {total:unknown,members:[unknown],stages:[unknown]}
    await draw(board)
    assert.match(await toggle.innerText(), /Usage unknown/)
    await toggle.press('Enter')
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true')
    assert.match(await panel.innerText(), /Unknown/)
    assert.doesNotMatch(await panel.innerText(), /input 0/)
    const known = {known:1,attempts:1,input:12080,output:345,total:12425,cached:3500}
    const partial = {...known,attempts:2}
    board.usage = {total:partial, members:[{...known,id:'codex'},{...waiting,id:'agy'},unknown],
      stages:[{...known,id:'repair'},unknown]}
    await draw(board)
    assert.match(await toggle.innerText(), /12,425 tokens\s*Partial 1\/2/)
    const people = panel.getByRole('table',{name:'Usage by member'})
    const stages = panel.getByRole('table',{name:'Usage by stage'})
    assert.match(await people.innerText(), /Codex CLI/)
    assert.match(await people.textContent(), new RegExp(board.leader + ' · Lead'))
    assert.match(await stages.innerText(), /Revision/)
    assert.match(await stages.innerText(), /Extra cache reads 3,500/)
    board.usage.members[0].uncached = known.input - known.cached
    await draw(board)
    assert.match(await people.innerText(), /Includes cached 3,500/)
    assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth), true)
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true)
    assert.equal(await page.locator('[data-member]:visible').count(), 2)
    await draw(null)
    assert.match(await panel.innerText(), /12,425/)
    await panel.press('Escape')
    assert.ok(await panel.isHidden())
    assert.equal(await toggle.evaluate(el => document.activeElement === el), true)
    const leader = {...known,id:'leader',input:0,output:0,total:0,cached:0}
    board.usage.total = {...partial,known:2}
    board.usage.members[2] = board.usage.stages[1] = leader
    await draw({...board,state:'complete'})
    if (dock) {
      assert.match(await page.locator('body').innerText(), /12,425 tokens/)
      await page.locator('[data-reopen]').click()
    }
    assert.match(await toggle.innerText(), /Reported 2\/2/)
    await toggle.press('Space')
    assert.doesNotMatch(await people.innerText(), /Unknown/)
    assert.equal(await people.locator('tbody tr:last-child td:last-child').innerText(), '0')
    await page.locator('[data-checks]').click()
    assert.ok(await panel.isHidden())
    assert.ok(await page.locator('[data-evidence]').isVisible())
    await page.close()
  }
  assert.deepEqual(errors,[])
})

test('member layout adapts to width and keeps pins through errors, lead focus and output reordering', {
  skip: !process.env.BRIDGE_PLAYWRIGHT || !process.env.BRIDGE_CHROMIUM,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.BRIDGE_PLAYWRIGHT)
  const browser = await chromium.launch({ executablePath: process.env.BRIDGE_CHROMIUM })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  page.setDefaultTimeout(3000)
  await page.addScriptTag({ content: client })
  const draw = board => page.evaluate(value => window.panel.update(value), board)
  const start = async (size, dock = false) => {
    const board = { ...ready, members: ['codex', 'agy', 'codex3', 'agy4', 'codex5', 'agy6', 'codex7', 'agy8']
      .slice(0, size).map((id, i) => ({ id, kind: i % 2 ? 'agy' : 'codex',
        jobs: [{ address: 't' + (i + 1), state: 'finished', op: 'author', version: 0, text: 'Output  ' + id }] })) }
    await page.evaluate(dock => {
      window.panel?.dispose()
      document.body.replaceChildren(document.createElement('main'))
      window.panel = window.mountBridgeConsole(document.querySelector('main'), dock)
    }, dock)
    await draw(board)
    return board
  }
  const shown = () => page.locator('[data-member]:visible').evaluateAll(nodes => nodes.map(n => n.dataset.member))
  const pin = id => page.locator('[data-member=' + id + '] [data-pin]').click()
  for (const count of [3, 5, 6]) {
    const board = await start(count)
    assert.equal((await shown()).length, count)
    assert.equal(await page.locator('[data-summary]').isVisible(), count === 5)
    await pin('codex')
    await pin('codex3')
    board.guide = { seq: 2, view: 'terminal', member: 'agy', status: 'answered', message: 'Show review' }
    await draw(board)
    assert.deepEqual(await shown(), ['codex', 'codex3'])
    await page.locator('[data-member=codex3] [data-expand]').press('Enter')
    assert.deepEqual(await shown(), ['codex3'])
    await page.keyboard.press('Escape')
    assert.deepEqual(await shown(), ['codex', 'codex3'])
  }
  const board = await start(8)
  assert.deepEqual(await shown(), ['codex'])
  for (const id of ['agy', 'codex3', 'agy4', 'codex5']) {
    await page.locator('[data-row=' + id + '] [data-pin]').click()
  }
  assert.equal(await page.locator('[data-row=codex7] [data-pin]').isDisabled(), true)
  board.members.at(-1).jobs[0].state = 'stale'
  board.members[6].jobs[0].text += '\nOutput  Still receiving'
  board.members.reverse()
  await draw(board)
  assert.equal(await page.locator('[data-row]').first().getAttribute('data-row'), 'agy8')
  assert.match(await page.locator('[data-row=codex7] [data-last]').textContent(), /Still receiving/)
  assert.deepEqual(await shown(), ['agy', 'codex3', 'agy4', 'codex5'])
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForFunction(() => document.body.scrollWidth <= innerWidth)
  assert.deepEqual(await shown(), ['agy', 'codex3', 'agy4', 'codex5'])
  await start(5)
  assert.equal((await shown()).length, 1)
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.locator('[data-layout=grid]').waitFor()
  await start(6, true)
  assert.equal((await shown()).length, 1)
  assert.equal(await page.locator('[data-row]').count(), 6)
})

test('history and selection preserve the screen while updates arrive and allow a jump to the latest frame', {
  skip: !process.env.BRIDGE_PLAYWRIGHT || !process.env.BRIDGE_CHROMIUM,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.BRIDGE_PLAYWRIGHT)
  const browser = await chromium.launch({ executablePath: process.env.BRIDGE_CHROMIUM })
  t.after(() => browser.close())
  for (const dock of [false, true]) {
    const page = await browser.newPage({ viewport: { width: dock ? 680 : 1380, height: 844 } })
    page.setDefaultTimeout(3000)
    await page.addScriptTag({ content: client })
    await page.evaluate(mode => { window.panel = window.mountBridgeConsole(document.body, mode) }, dock)
    const lines = start => Array.from({length:120}, (_, i) => 'Output  Line ' + (start+i)).join('\n')
    const first = {address:'t1', version:0, op:'author', state:'live', text:lines(1)}
    const second = {...first, address:'t2', text:'Waiting'}
    const board = {...ready, state:'running', members:[{id:'codex', jobs:[first]}, {id:'agy', jobs:[second]}]}
    const refresh = () => {
      first.sampledAt = second.sampledAt = Date.now()
      return page.evaluate(data => window.panel.update(data), board)
    }
    const term = page.locator('[data-member=codex]')
    const screen = term.locator('[data-screen]')
    const latest = term.locator('[data-latest]')
    const select = i => screen.evaluate((el, index) => {
      const node = el.querySelectorAll('.bc-key')[index].nextSibling
      getSelection().setBaseAndExtent(node, 0, node, node.length-1)
      return getSelection().toString()
    }, i)
    await refresh()
    const last = await select(118)
    assert.equal(last, 'Line 119')
    first.text = lines(11)
    await refresh()
    assert.equal(await page.evaluate(() => getSelection().toString()), last)
    await latest.click()
    assert.equal(await screen.textContent(), lines(11))
    await screen.evaluate(el => { el.scrollTop = 500 })
    await latest.waitFor()
    first.text = lines(21)
    second.text = 'Reviewing'
    await refresh()
    assert.equal(await screen.textContent(), lines(11))
    assert.equal(await screen.evaluate(el => el.scrollTop), 500)
    assert.equal(await page.locator('[data-member=agy] [data-screen]').textContent(), second.text)
    const selected = await select(26)
    first.state = 'finished'
    first.text = lines(31)
    await refresh()
    assert.equal(await page.evaluate(() => getSelection().toString()), selected)
    assert.match(await term.innerText(), /Updates available/)
    await screen.evaluate(el => { getSelection().removeAllRanges(); el.scrollTop = el.scrollHeight })
    await page.waitForFunction(text => document.querySelector('[data-member=codex] [data-screen]').textContent === text, first.text)
    board.members[0].jobs.push({...first, address:'t3', text:'Second assignment'})
    await refresh()
    await term.locator('select').selectOption('t1')
    const box = await screen.boundingBox()
    assert.ok((await latest.boundingBox()).y >= box.y + box.height - 1)
    await latest.click()
    assert.equal(await screen.textContent(), 'Second assignment')
    await term.locator('select').selectOption('t1')
    await screen.evaluate(el => { el.scrollTop = 500 })
    const excerpt = await select(26)
    board.state = 'complete'
    await refresh()
    assert.equal(await screen.isVisible(), true)
    assert.equal(await page.evaluate(() => getSelection().toString()), excerpt)
    await page.close()
  }
})

// Simulate a single slot lifecycle. Test chat switching, keyboard input and layout in the native window separately.
function mount(t, replies, { loopback = true, main = true } = {}) {
  let plugin, dock, dispose, poll, hook
  const calls = [], hooks = [], copied = []
  const current = { binding: {}, generation: {}, main }
  const retain = () => ({ retainedBy: { mainView: Number(current.main) } })
  const clipboard = { writeText: value => copied.push(value) }
  const react = {
    Fragment: Symbol(),
    createElement: (tag, props, ...children) => typeof tag === 'function' ? tag(props) : { tag, props, children },
    useSyncExternalStore: (_, get) => get(),
    useState(initial) {
      const i = hook++
      return [hooks[i] ?? initial, value => { hooks[i] = value }]
    },
    useLayoutEffect: start => { dispose ??= start() },
  }
  runInNewContext(client, {
    window: { __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => react) } } },
    navigator: { clipboard }, AbortSignal, AbortController,
    setTimeout(fn) { poll = fn; return fn },
    clearTimeout(fn) { if (fn === poll) poll = undefined },
  })
  plugin.apply({
    connection: {
      isLoopback: loopback, generation: { getSnapshot: () => current.generation },
      rpc: { call(path, method, payload, signal) {
        calls.push({ path, method, payload: { ...payload }, signal })
        const reply = replies.shift()
        if (reply instanceof Error) throw reply
        return reply
      } },
    },
    sessions: { binding: () => current.binding, retainInfo: () => ({ getSnapshot: retain }) },
    slots: { inject: (_, register) => register(), register: ({ name }, panel) => {
      assert.equal(name, 'conversation.input.dock')
      dock = panel
    } },
  })
  function draw() {
    hook = 0
    return dock?.({ sessionId: 'A', useSessionRetainInfo: select => select(retain()) })
  }
  draw()
  t.after(() => dispose?.())
  return {
    draw, calls, current, copied, clipboard, unmount: () => dispose?.(), polling: () => Boolean(poll),
    async next() {
      const run = poll
      poll = undefined
      await run()
      return draw()
    },
  }
}

test('startup waits for binding, reads only this chat and writes to the clipboard only on request', async t => {
  const ui = mount(t, [success(null), success(ready),
    success({ ...ready, state: 'running', message: 'Verifying delivery' }), success(complete)])
  await setImmediate()
  assert.equal(ui.draw(), null)
  const initial = await ui.next()
  assert.equal(initial.props['aria-label'], 'Team task')
  assert.equal(initial.props['data-state'], 'ready')
  assert.match(text(initial), /draft.sql.*DSH.*Codex.*agy.*plan/)
  assert.equal(find(initial, 'button'), undefined)
  const progress = await ui.next()
  assert.match(text(progress), /Verifying delivery/)
  assert.equal(find(progress, 'pre'), undefined)
  const result = await ui.next()
  assert.equal(result.props['data-state'], 'complete')
  assert.match(text(result), /Version 2.*Verification passed/)
  assert.equal(text(find(result, 'pre')), complete.text)
  assert.equal(text(find(result, 'code')), complete.artifact)
  assert.equal(ui.polling(), false)
  assert.deepEqual(ui.calls.map(c => c.method), ['bind', 'bind', 'view', 'view'])
  for (const { path, payload } of ui.calls) {
    assert.equal(path, '/bridge-team')
    assert.deepEqual(payload, { session: 'A' })
  }
  assert.deepEqual(ui.copied, [])
  await find(result, 'button').props.onClick()
  assert.deepEqual(ui.copied, [complete.text])
  assert.match(text(ui.draw()), /Copied/)
  ui.clipboard.writeText = () => { throw Error('denied') }
  await find(result, 'button').props.onClick()
  assert.match(text(ui.draw()), /copy manually/)
})

test('native mode explains the assignment summary and Herdr on the first screen', async t => {
  const ui = mount(t, [success({ ...ready, native:true })])
  await setImmediate()
  assert.match(text(ui.draw()), /DSH.*Codex.*agy.*plan.*assignment summary.*Herdr/)
})

test('remote connections and secondary views do not request the team session', t => {
  for (const options of [{ loopback: false }, { main: false }]) {
    const ui = mount(t, [], options)
    assert.equal(ui.draw() == null, true)
    assert.equal(ui.calls.length, 0)
  }
})

test('disconnects and incomplete receipts never show success, recovery is read-only and failure hides the file', async t => {
  const ui = mount(t, [success(ready), Error('private'), success({ ...complete, verified: undefined }),
    success({ ...complete, state: 'failed', message: 'Task stopped' })])
  await setImmediate()
  for (let i = 0; i < 2; i++) {
    const pending = await ui.next()
    assert.equal(pending.props['data-state'], 'offline')
    assert.doesNotMatch(text(pending), /private|Delivered|delivery.txt/)
  }
  const failed = await ui.next()
  assert.match(text(failed), /Task stopped.*Restart/)
  assert.equal(find(failed, 'pre'), undefined)
  assert.equal(ui.polling(), false)
  assert.deepEqual(ui.calls.map(c => c.method), ['bind', 'view', 'view', 'view'])
})

test('host restart instructions appear only once', async t => {
  const message = 'Run incomplete. Check the run log and restart the dedicated desktop.'
  const ui = mount(t, [success({ ...ready, state: 'failed', message })])
  await setImmediate()
  assert.ok(text(ui.draw()).endsWith(message))
})

test('discard late delivery after host changes, rebinding, main view loss or unmount', async t => {
  for (const change of ['generation', 'binding', 'main', 'unmount']) {
    const { promise, resolve } = Promise.withResolvers()
    const ui = mount(t, [promise])
    if (change === 'unmount') {
      ui.unmount()
      assert.equal(ui.calls[0].signal.aborted, true)
    } else ui.current[change] = change === 'main' ? false : {}
    resolve(success(complete))
    await setImmediate()
    ui.current.main = true
    assert.equal(ui.draw(), null)
    assert.equal(ui.polling(), false)
  }
})
