import test from 'node:test'
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'

const client = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

// Exercise slot mounting, controls and polling. The bundled web app has separate layout and focus checks.
async function panel(t, service, storage = new Map(), now = Date.now, withCommands = true) {
  let plugin, command, dispose, state, poll
  let draft = '/bridge-order'
  const signal = new AbortController().signal
  let main = true, binding = {}, generation = {}
  const ref = {}, slots = new Map()
  const retained = () => ({ retainedBy: { mainView: Number(main) } })
  const session = sessionId => ({ sessionId, useSessionRetainInfo: select => select(retained()) })
  const window = new EventTarget(), document = new EventTarget()
  const react = {
    createElement: (tag, props, ...children) =>
      typeof tag === 'function' ? tag(props) : { tag, props, children: children.flat() },
    useSyncExternalStore: (_, get) => get(),
    useRef: () => ref,
    useState: () => [state, value => { state = value }],
    useLayoutEffect: start => { dispose ??= start() },
  }
  runInNewContext(client, {
    window: Object.assign(window, {
      __ModuleLoader__: { load: ({ factory }) => { plugin = factory(() => react) } },
      sessionStorage: {
        getItem: key => storage.get(key),
        setItem: (key, value) => storage.set(key, value),
        removeItem: key => storage.delete(key),
      },
    }),
    document, Date: class extends Date { static now() { return now() } },
    AbortController, AbortSignal, crypto: webcrypto,
    setTimeout(fn, ms) { if (ms < 1000) poll = fn },
    clearTimeout() {},
  })
  plugin.apply({
    sessions: {
      binding: () => binding,
      scope(sessionId) {
        assert.equal(sessionId, 'A')
        return {
          bail(target, method, { guard }) {
            assert.equal(target, this)
            assert.equal(method, 'slash/input-consume-token')
            assert.deepEqual({ ...guard }, { kind: 'bare-token', token: '/bridge-order' })
            if (draft.trim() !== guard.token) return false
            draft = ''
            return true
          },
        }
      },
      retainInfo: () => ({ getSnapshot: retained }),
    },
    connection: { isLoopback: true, generation: { getSnapshot: () => generation }, rpc: { call: service } },
    slots: { inject: (_, apply) => apply(), register: ({ name }, component) => slots.set(name, component) },
    inject(names, apply) {
      if (!withCommands) return
      assert.deepEqual([...names], ['inputTriggers'])
      apply({
        get(name) {
          assert.equal(name, 'inputTriggers')
          return { registerSource(value) { command = value } }
        },
        effect: fn => fn(),
      })
    },
  })
  const draw = () => slots.get('conversation.input.dock')(session('A'))
  function find(node, label) {
    if (node?.tag === 'button' && (node.props['aria-label'] ?? text(node)) === label) return node.props
    return node?.children?.map(child => find(child, label)).find(Boolean)
  }
  function text(node, folded = false) {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (node?.tag === 'style' || (folded && node?.tag === 'details')) return ''
    return node?.children?.map(child => text(child, folded)).join('') ?? ''
  }
  function nodes(node) {
    return node?.children ? [node, ...node.children.flatMap(nodes)] : []
  }
  draw()
  t.after(dispose)
  await setImmediate()
  return {
    window, document, command,
    draft: () => draft,
    fill(text) { draft = text },
    options: (sessionId = 'A', change) => command.candidates(session(sessionId),
      { position: 'leading', query: 'bridge-order', signal, ...change }),
    pick: (candidate, change) => command.onPick({
      candidate, session: session('A'), position: 'leading', via: 'menu', action: 'pick', ...change,
    }),
    enter: (sessionId = 'A', cancel = signal) => command.matchEnter(session(sessionId), draft.trim(), cancel),
    toolbar: (id = 'A') => find(slots.get('conversation.input.left')(session(id)), 'Check order'),
    retain(value) { main = value },
    rebind() { binding = {} },
    reconnect() { generation = {} },
    button: label => find(draw(), label),
    text: () => text(draw()),
    overview: () => text(draw(), true),
    details: () => text(nodes(draw()).find(node => node.tag === 'details')),
    elements: tag => nodes(draw()).filter(node => node.tag === tag).map(node => ({ ...node.props, text: text(node) })),
    message: () => state.error,
    polling: () => !!poll,
    next: () => poll(),
    dispose,
  }
}

test('a leftover plugin stops querying an inactive host, while an unpaired host stays discoverable', async t => {
  for (const value of [{ inactive: true }, null]) {
    const ui = await panel(t, async () => ({ ok: true, value }))
    assert.equal(ui.text(), '')
    assert.equal(ui.toolbar(), undefined)
    assert.equal(ui.polling(), value === null)
  }
})

for (const event of ['focus', 'pageshow', 'visibilitychange']) {
  test(event + ' clears expired work before timers resume and rejects late replies and clicks', async t => {
    const calls = []
    let now = 1000, reply, pending
    const view = {
      seq: 7, epoch: 9, generation: 1, online: true, paused: false, expires: 31000,
      task: { id: 'task-1', received: true }, question: { id: 'question-1', version: 1, code: 'A1234' },
    }
    const ui = await panel(t, async (_, method, input, signal) => {
      calls.push(method)
      if (calls.length === 1) return { ok: true, value: { scope: 'active', view } }
      pending = signal
      return new Promise(resolve => { reply = resolve })
    }, new Map(), () => now)
    const target = event === 'visibilitychange' ? ui.document : ui.window
    const waiting = ui.next()
    now = view.expires - 1
    target.dispatchEvent(new Event(event))
    assert.match(ui.text(), /Your turn · A1234.*amounts differ/)
    const choose = ui.button('Order number only')
    assert.equal(choose.disabled, false)
    assert.equal(pending.aborted, false)
    now = view.expires
    target.dispatchEvent(new Event(event))
    assert.match(ui.text(), /Pairing expired/)
    assert.doesNotMatch(ui.text(), /A1234|online and store totals|task-1|question-1|Order number only/)
    assert.equal(pending.aborted, true)
    assert.equal(getEventListeners(target, event).length, 0)
    choose.onClick()
    reply({ ok: true, value: { scope: 'active', view: { ...view, seq: 8, expires: now + 30000 } } })
    await waiting
    assert.match(ui.text(), /Pairing expired/)
    assert.deepEqual(calls, ['view', 'view'])
  })
}

test('an unexpired panel still sends after focus and releases all listeners on unmount', async t => {
  const calls = []
  const view = { seq: 1, epoch: 1, generation: 1, online: true, paused: false, expires: 31000 }
  const ui = await panel(t, async (_, method) => {
    calls.push(method)
    return { ok: true, value: { scope: 'active', view } }
  }, new Map(), () => view.expires - 1)
  ui.window.dispatchEvent(new Event('focus'))
  ui.button('Check order').onClick()
  assert.deepEqual(calls, ['view', 'task'])
  ui.dispose()
  assert.equal(getEventListeners(ui.window, 'focus').length, 0)
  assert.equal(getEventListeners(ui.window, 'pageshow').length, 0)
  assert.equal(getEventListeners(ui.document, 'visibilitychange').length, 0)
})

for (const op of ['pause', 'resume']) {
  test(op + ' keeps the exact unanswered control through reload, never dispatching on an old view', async t => {
    const calls = [], storage = new Map()
    const start = { seq: 3, epoch: 2, generation: 1, paused: op === 'resume', online: true, expires: Date.now() + 30000 }
    let result = { scope: 'active', view: start }
    const service = async (_, method, request) => {
      calls.push({ method, ...request })
      if (method !== 'view') throw new Error('confirmation lost')
      return { ok: true, value: result }
    }
    const ui = await panel(t, service, storage)
    const stale = ui.button(op === 'pause' ? 'Check order' : 'Resume')
    ui.button(op === 'pause' ? 'Pause' : 'Resume').onClick()
    await setImmediate()
    await ui.next()
    const { id } = calls[1]
    const original = { op, id, epoch: start.epoch, generation: start.generation }
    assert.deepEqual(calls[2], { method: 'view', session: 'A', scope: 'active', ...original })
    assert.ok(ui.message().includes(id))
    assert.ok(!ui.button('Check order'))
    stale.onClick()
    ui.dispose()

    const refreshed = await panel(t, service, storage)
    assert.deepEqual(calls[3], calls[2])
    assert.match(refreshed.message(), op === 'pause' ? /Pause unconfirmed/ : /Resume unconfirmed/)
    result = {
      scope: 'active', view: { ...start, epoch: 3, seq: 4, paused: !start.paused },
      control: { ...original, id: 'unrelated' },
    }
    await refreshed.next()
    assert.ok(refreshed.message().includes(id))
    result.control = original
    await refreshed.next()
    assert.ok(!refreshed.message())
    assert.equal(refreshed.button('Check order').disabled, op === 'pause')
    assert.equal(storage.size, 0)
    assert.deepEqual(calls.map(c => c.method), ['view', op, 'view', 'view', 'view', 'view'])
  })
}

test('a stopped pairing with no remaining controls cannot offer another resume', async t => {
  const view = {
    seq: 91, epoch: 65, generation: 1, online: true, paused: true,
    resumeBlocked: true, reason: 'Control limit reached', expires: Date.now() + 30000,
  }
  const ui = await panel(t, async () => ({ ok: true, value: { scope: 'active', view } }))
  assert.match(ui.text(), /Control limit reached/)
  assert.doesNotMatch(ui.text(), /Agent interrupted/)
  assert.equal(ui.button('Resume'), undefined)
  assert.equal(ui.button('Check order'), undefined)
})

for (const answered of [false, true]) {
  test('interrupted Agent keeps the original question read-only ' + (answered ? 'after' : 'before') + ' answer receipt', async t => {
    let view = {
      seq: 7, epoch: 9, generation: 1, real: true, paused: true, online: true, expires: Date.now() + 30000,
      task: { id: 'task-1', received: true }, question: { id: 'question-1', version: 1, code: 'A1234' },
    }
    const calls = []
    const ui = await panel(t, async (_, method) => {
      calls.push(method)
      return { ok: true, value: { scope: 'active', view } }
    })
    const resume = ui.button('Resume')
    assert.equal(resume.disabled, false)
    assert.match(ui.overview(), /Paused.*A1234/)
    assert.equal(ui.button('Order number only'), undefined)
    view = { ...view, seq: 8, epoch: 10, paused: false }
    await ui.next()
    const choose = ui.button('Order number only')
    assert.equal(choose.disabled, false)
    view = {
      ...view, seq: 9, epoch: 11, online: false, paused: true, resumeBlocked: true,
      reason: 'Agent interrupted. This batch is read-only.',
      answer: answered ? { id: 'answer-1', choice: 'code', received: true } : undefined,
    }
    await ui.next()
    const shown = ui.text()
    assert.match(shown, /Agent interrupted\. This batch is read-only\./)
    assert.match(shown, /Task received/)
    assert.match(shown, /Original question · A1234/)
    assert.match(shown, /The online and store totals differ\. Show both amounts\?/)
    assert.match(ui.details(), /task-1.*question-1/)
    assert.equal(shown.includes('Answer received · Order number only'), answered)
    assert.equal(shown.includes('answer-1'), answered)
    assert.doesNotMatch(shown, /Your turn|Review result|Waiting for model|Reviewer connection unverified/)
    for (const label of ['Resume', 'Pause', 'Check next order', 'View question', 'Both amounts and the difference', 'Order number only']) {
      assert.equal(ui.button(label), undefined, label)
    }
    resume.onClick()
    choose.onClick()
    assert.deepEqual(calls, ['view', 'view', 'view'])
  })
}

test('stop cancels the waiting view and stale replies cannot re-enable work', async t => {
  const view = { seq: 7, epoch: 9, generation: 1, online: true, paused: false, expires: Date.now() + 30000 }
  const value = { scope: 'owner', view }
  let previous, answer, pending
  const ui = await panel(t, async (_, method, input, signal) => {
    if (method === 'pause') {
      return { ok: true, value: {
        scope: value.scope, view: { ...view, seq: 8, epoch: 10, paused: true },
        control: { op: method, id: input.id, epoch: 9, generation: 1 },
      } }
    }
    if (!previous) {
      previous = input
      return { ok: true, value }
    }
    pending = { input, signal }
    return new Promise(resolve => { answer = resolve })
  })
  const waiting = ui.next()
  assert.equal(pending.input.afterSeq, 7)
  assert.equal(pending.input.scope, 'owner')
  assert.equal(pending.signal.aborted, false)
  ui.button('Pause').onClick()
  assert.equal(pending.signal.aborted, true)
  await setImmediate()
  answer({ ok: true, value })
  await waiting
  assert.equal(ui.button('Check order').disabled, true)
  assert.ok(ui.button('Resume'))
})

test('next review requires an issued result and binds to the displayed item', async t => {
  const calls = []
  const task = { id: 'first', received: true }
  let view = { seq: 1, epoch: 2, generation: 1, round: 1, limit: 2, task, online: true, paused: false, expires: Date.now() + 30000 }
  const ui = await panel(t, async (_, method, payload) => {
    calls.push({ method, ...payload })
    return { ok: true, value: { scope: 'active', view } }
  })
  assert.ok(!ui.button('Check next order'))
  view = { ...view, seq: 2, answer: { choice: 'code', received: true }, result: { code: 'A4188' } }
  await ui.next()
  const next = ui.button('Check next order')
  assert.ok(next && !next.disabled)
  next.onClick()
  await setImmediate()
  assert.equal(calls.at(-1).task, 'first')
  view = { ...view, seq: 3, round: 2, task: { id: 'second', received: true } }
  await ui.next()
  next.onClick()
  assert.ok(!ui.button('Check next order'))
  assert.equal(calls.filter(c => c.method === 'task').length, 1)
})

const recorded = new Date(2026, 11, 21, 9, 25, 7).getTime()
const receipt = [
  { kind: 'task_registered', at: 0 },
  { kind: 'task_received', at: recorded },
]
const asked = {
  task: { id: 'task-A', received: true }, question: { id: 'question-A', code: 'A1234', version: 1 },
  events: [...receipt, { kind: 'question', at: recorded }],
}
const answered = {
  ...asked, answer: { id: 'answer-A', choice: 'code', received: true },
  events: [...asked.events, { kind: 'answer_registered', at: recorded + 2000 },
    { kind: 'answer_received', at: recorded + 1000 }],
}

async function timeline(t, start) {
  const calls = []
  let view = {
    seq: 1, epoch: 2, generation: 1, round: 1, limit: 3, online: true, paused: false,
    expires: Date.now() + 30000, events: [], updatedAt: recorded, ...start,
  }
  const ui = await panel(t, async (_, method, input) => {
    calls.push({ method, ...input })
    return view ? { ok: true, value: { scope: 'active', view } } : { ok: false }
  })
  return {
    ...ui, calls,
    async show(change) {
      view = change && { ...view, seq: view.seq + 1, ...change }
      await ui.next()
    },
    rows: () => ui.elements('li').map(line => [line['data-event'], line['data-at'], line.text]),
  }
}

const fresh = { prompt: true, paused: true, firstUse: true, epoch: 1 }
const firstView = () => ({ ...fresh, seq: 1, generation: 1, round: 1, limit: 2, online: true,
  expires: Date.now() + 30000 })
const reply = view => ({ ok: true, value: { scope: 'active', view } })

function checkRepeat(button) {
  for (const key of ['Enter', ' ']) {
    const event = new Event('keydown', { cancelable: true })
    button.onKeyDown(Object.assign(event, { key, repeat: true }))
    assert.ok(event.defaultPrevented, key)
  }
}

test('a prompt pairing reports a failed first check without closing first use', async t => {
  const ui = await timeline(t, { ...fresh, online: false })
  assert.equal(ui.text(), '')
  assert.equal(ui.toolbar(), undefined)
  await ui.show({ firstOffline: true })
  assert.match(ui.overview(), /Reviewer connection unverified/)
  assert.equal(ui.elements('button').length, 0)
  assert.equal(ui.toolbar(), undefined)
  await ui.show({ firstOffline: false, online: true })
  assert.equal(ui.text(), '')
  assert.ok(ui.toolbar())
  assert.deepEqual(ui.calls.map(c => c.method), ['view', 'view', 'view'])
})

test('a prompt pairing leaves the dock empty until the first explicit order', async t => {
  const ui = await timeline(t, fresh)
  const { command } = ui
  assert.equal(ui.text(), '')
  assert.equal(ui.elements('section').length, 0)
  assert.equal(command.name, 'bridge-order')
  assert.equal(command.trigger, '/')
  const options = await ui.options()
  assert.equal(options.length, 1)
  assert.equal(options[0].label, 'Check order')
  assert.equal(options[0].name, 'bridge-order')
  assert.equal((await ui.options('B')).length, 0)
  assert.equal(ui.toolbar('B'), undefined)
  ui.pick(options[0], { session: { sessionId: 'B' } })
  const stale = ui.toolbar()
  ui.retain(false)
  assert.equal(ui.toolbar(), undefined)
  assert.equal((await ui.options()).length, 0)
  ui.pick(options[0])
  stale.onClick()
  ui.retain(true)
  ui.window.dispatchEvent(new Event('focus'))
  await ui.show({ online: false })
  assert.equal(ui.toolbar(), undefined)
  assert.equal((await ui.options()).length, 0)
  ui.pick(options[0])
  stale.onClick()
  await ui.show({ online: true, generation: 2, epoch: 2, firstUse: false })
  assert.equal(ui.toolbar(), undefined)
  assert.equal((await ui.options()).length, 0)
  assert.ok(ui.button('Resume'))
  assert.deepEqual(ui.calls.map(c => c.method), ['view', 'view', 'view'])
})

test('ordinary text, an aborted enter and a stale pick never consume the draft or start an order', async t => {
  const ui = await timeline(t, fresh)
  const [candidate] = await ui.options()
  for (const change of [{ position: 'inline' }, { query: 'bridge-or' }, { signal: AbortSignal.abort() }]) {
    assert.equal((await ui.options('A', change)).length, 0)
  }
  for (const text of ['Explain /bridge-order', '/bridge-order explain this command', '/bridge-or']) {
    ui.fill(text)
    assert.equal(ui.pick(candidate), undefined)
    assert.equal(await ui.enter(), undefined)
    assert.equal(ui.draft(), text)
  }
  ui.fill('/bridge-order')
  for (const change of [{ position: 'inline' }, { action: 'drill' }, { via: 'space' }]) {
    assert.equal(ui.pick(candidate, change), undefined)
  }
  assert.equal(await ui.enter('A', AbortSignal.abort()), undefined)
  await ui.show({ online: false, firstOffline: true })
  await ui.show({ online: true, firstOffline: false })
  assert.equal(ui.pick(candidate), undefined)
  assert.equal(ui.draft(), '/bridge-order')
  assert.deepEqual(ui.calls.map(c => c.method), ['view', 'view', 'view'])
  assert.equal(await ui.enter(), 'handled')
  assert.equal(ui.draft(), '')
  assert.deepEqual(ui.calls.map(c => c.method), ['view', 'view', 'view', 'start'])
})

for (const source of ['command', 'button']) {
  test('a single first ' + source + ' starts once even if the other entry fires too', async t => {
    const view = firstView(), calls = []
    const ui = await panel(t, async (_, method, input) => {
      calls.push({ method, ...input })
      if (method === 'start') return reply({ ...view, seq: 2, firstUse: false, paused: false,
        task: { id: input.id, received: true }, events: receipt })
      return reply(view)
    })
    const start = ui.toolbar()
    assert.equal(start.type, 'button')
    checkRepeat(start)
    const [candidate] = await ui.options()
    const run = () => ui.pick(candidate)
    if (source === 'command') run()
    else start.onClick()
    assert.equal(ui.toolbar(), undefined)
    assert.equal((await ui.options()).length, 0)
    start.onClick()
    run()
    await setImmediate()
    start.onClick()
    run()
    const id = calls[1].id
    assert.match(id, /^[0-9a-f-]{36}$/)
    assert.deepEqual(calls, [{ method: 'view', session: 'A' },
      { method: 'start', session: 'A', scope: 'active', epoch: 1, id }])
    assert.match(ui.overview(), /Reviewer received the order/)
    assert.doesNotMatch(ui.overview(), /Task received|Recorded at|limit|DSH|hc/)
    assert.ok(ui.details().includes(id))
    assert.equal(ui.toolbar(), undefined)
    assert.ok(ui.button('Pause'))
  })
}

test('the button works without command UI and a stale binding or connection cannot order', async t => {
  const calls = []
  const service = async (_, method) => {
    calls.push(method)
    return reply(firstView())
  }
  for (const change of ['rebind', 'reconnect', 'dispose']) {
    const ui = await panel(t, service)
    const button = ui.toolbar()
    const [candidate] = await ui.options()
    ui[change]()
    button.onClick()
    ui.pick(candidate)
    await ui.enter()
    assert.equal(ui.draft(), '/bridge-order')
  }
  const plain = await panel(t, service, new Map(), Date.now, false)
  plain.toolbar().onClick()
  assert.deepEqual(calls, ['view', 'view', 'view', 'view', 'start'])
})

test('a failed first write keeps the recovery instruction and original ID without resending', async t => {
  const calls = []
  const ui = await panel(t, async (_, method, input) => {
    calls.push({ method, ...input })
    if (calls.length === 1) return reply(firstView())
    return { ok: true, value: { error: 'Records unavailable. Restart and check the original request.' } }
  })
  ui.toolbar().onClick()
  await setImmediate()
  await ui.next()
  assert.match(ui.overview(), /First dispatch unconfirmed.*Records unavailable\. Restart and check the original request\./)
  assert.ok(ui.details().includes(calls[1].id))
  assert.equal(ui.toolbar(), undefined)
  assert.deepEqual(calls.map(c => c.method), ['view', 'start', 'view'])
})

test('a lost first reply survives reload and only an ordinary view can recover its registration', async t => {
  const calls = [], storage = new Map()
  let view = firstView()
  const service = async (_, method, input) => {
    calls.push({ method, ...input })
    if (method === 'start') throw Error('reply lost')
    return reply(view)
  }
  const ui = await panel(t, service, storage)
  ui.toolbar().onClick()
  await setImmediate()
  const { id } = calls[1]
  assert.match(ui.overview(), /First dispatch unconfirmed/)
  assert.ok(ui.text().includes(id))
  await ui.next()
  ui.dispose()
  const refreshed = await panel(t, service, storage)
  assert.ok(refreshed.text().includes(id))
  assert.equal(refreshed.toolbar(), undefined)
  assert.equal((await refreshed.options()).length, 0)
  assert.ok(refreshed.button('Pause'))
  view = { ...view, seq: 2, paused: false, firstUse: false, task: { id, received: false } }
  await refreshed.next()
  assert.match(refreshed.overview(), /Confirming receipt of order/)
  assert.doesNotMatch(refreshed.text(), /received|First dispatch unconfirmed/)
  assert.equal(storage.size, 0)
  assert.deepEqual(calls.slice(2), Array(3).fill({ method: 'view', session: 'A' }))
})

test('an empty old view cannot cancel a pending start, while a new term requires manual resume', async t => {
  const storage = new Map(), calls = []
  let view = firstView()
  const ui = await panel(t, async (_, method, input) => {
    calls.push(method)
    if (method === 'start') throw Error('lost')
    if (method === 'resume') return { ok: true, value: {
      scope: 'active', view: { ...view, seq: 3, epoch: 3, paused: false },
      control: { op: method, id: input.id, epoch: 2, generation: 2 },
    } }
    return reply(view)
  }, storage)
  const stale = ui.toolbar()
  stale.onClick()
  await setImmediate()
  await ui.next()
  stale.onClick()
  assert.match(ui.overview(), /First dispatch unconfirmed/)
  assert.equal(ui.button('Resume'), undefined)
  assert.equal(storage.size, 1)
  view = { ...view, seq: 2, epoch: 2, generation: 2, firstUse: false }
  await ui.next()
  stale.onClick()
  assert.equal(ui.toolbar(), undefined)
  assert.equal(storage.size, 0)
  assert.match(ui.overview(), /Paused.*No orders dispatched/)
  ui.button('Resume').onClick()
  await setImmediate()
  assert.equal(ui.toolbar(), undefined)
  assert.ok(!ui.button('Check order').disabled)
  assert.deepEqual(calls, ['view', 'start', 'view', 'view', 'resume'])
})

test('a lost start followed by an empty view can still be paused and the stop recovered independently', async t => {
  const calls = [], storage = new Map(), view = firstView()
  let control
  const service = async (_, method, input) => {
    calls.push({ method, ...input })
    if (method === 'start') throw Error('start reply lost')
    if (method === 'pause') {
      control = { op: 'pause', id: input.id, epoch: 1, generation: 1 }
      throw Error('pause reply lost')
    }
    if (!control) return reply(view)
    return { ok: true, value: {
      scope: 'active', control, view: { ...view, seq: 2, epoch: 2, firstUse: false },
    } }
  }
  const ui = await panel(t, service, storage)
  await ui.enter()
  await setImmediate()
  await ui.next()
  assert.match(ui.overview(), /First dispatch unconfirmed/)
  const pause = ui.button('Pause')
  checkRepeat(pause)
  pause.onClick()
  await setImmediate()
  assert.match(ui.overview(), /Pause unconfirmed/)
  assert.notEqual(control.id, calls[1].id)
  assert.ok(ui.details().includes(control.id))
  ui.dispose()
  const refreshed = await panel(t, service, storage)
  assert.deepEqual(calls.map(c => c.method), ['view', 'start', 'view', 'pause', 'view'])
  assert.deepEqual(calls.at(-1), { method: 'view', session: 'A', scope: 'active', ...control })
  assert.equal(refreshed.toolbar(), undefined)
  assert.ok(refreshed.button('Resume'))
  assert.equal(storage.size, 0)
})

test('pause can seal an in-flight first dispatch before its reply, without starting again', async t => {
  const calls = [], storage = new Map()
  const view = firstView()
  let finish
  const ui = await panel(t, async (_, method, input) => {
    calls.push({ method, ...input })
    if (method === 'start') return new Promise(resolve => { finish = resolve })
    if (method === 'pause') return { ok: true, value: {
      scope: 'active', view: { ...view, seq: 2, firstUse: false, epoch: 2 },
      control: { op: 'pause', id: input.id, epoch: 1, generation: 1 },
    } }
    return reply(view)
  }, storage)
  const start = ui.toolbar()
  start.onClick()
  const pause = ui.button('Pause')
  assert.equal(pause.disabled, false)
  pause.onClick()
  pause.onClick()
  await setImmediate()
  finish(reply({ ...view, seq: 3, paused: false, task: { id: calls[1].id, received: true } }))
  await setImmediate()
  start.onClick()
  assert.equal(ui.toolbar(), undefined)
  assert.ok(ui.button('Resume'))
  assert.doesNotMatch(ui.text(), /received the order|unconfirmed/)
  assert.equal(storage.size, 0)
  assert.deepEqual(calls.map(c => c.method), ['view', 'start', 'pause'])
  assert.equal(calls[2].epoch, 1)
  assert.notEqual(calls[2].id, calls[1].id)
})

for (const [choice, label] of [['sources', 'Both amounts and the difference'], ['code', 'Order number only']]) {
  test('the prompt offers two direct answers and submits only ' + choice, async t => {
    const ui = await timeline(t, asked)
    assert.equal(ui.button('View question'), undefined)
    assert.match(ui.overview(), /Your turn · A1234.*amounts differ.*What should I list/)
    assert.doesNotMatch(ui.overview(), /Reviewer last|Order 1|limit|Task received|Original question|Service|Tool|Model/)
    assert.deepEqual(ui.elements('summary').map(el => el.text), ['Details'])
    const options = ui.elements('button').filter(b => b['aria-label'] !== 'Pause')
    assert.deepEqual(options.map(b => b['aria-label']), ['Both amounts and the difference', 'Order number only'])
    for (const button of options) {
      assert.equal(button.type, 'button')
      assert.equal(button.disabled, false)
      assert.ok(!button.autoFocus)
      checkRepeat(button)
    }
    assert.equal(ui.calls.length, 1)
    ui.button(label).onClick()
    assert.ok(!ui.button('Pause').disabled)
    assert.equal(ui.button('Order number only'), undefined)
    for (const button of options) button.onClick()
    await setImmediate()
    await ui.show({ ...answered, answer: { ...answered.answer, choice } })
    for (const button of options) button.onClick()
    assert.deepEqual(ui.calls.filter(c => c.method !== 'view'), [{ method: 'answer', id: ui.calls[1].id,
      session: 'A', scope: 'active', epoch: 2, task: 'task-A', question: 'question-A', version: 1, choice }])
    assert.ok(ui.details().includes('Answer received · ' + label))
  })
}

test('legacy first use keeps two steps and opening dispatch never sends an order', async t => {
  const calls = []
  const view = { seq: 1, epoch: 1, generation: 1, online: true, paused: true, firstUse: true,
    reason: 'Dispatch disabled', round: 1, limit: 2, expires: Date.now() + 30000 }
  const ui = await panel(t, async (_, method, request) => {
    calls.push({ method, ...request })
    if (method === 'resume') return { ok: true, value: {
      scope: 'active', view: { ...view, firstUse: false, paused: false, reason: '', epoch: 2, seq: 2 },
      control: { id: request.id, op: method, epoch: 1, generation: 1 },
    } }
    return { ok: true, value: { scope: 'active', view } }
  })
  assert.equal(ui.toolbar(), undefined)
  assert.equal((await ui.options()).length, 0)
  await ui.enter()
  assert.equal(ui.elements('button').length, 1)
  assert.match(ui.overview(), /Once enabled.*Check order.*send this order to Reviewer 01/)
  assert.doesNotMatch(ui.overview(), /Paused|Resume dispatch|Reason for pause|Dispatch disabled/)
  const open = ui.button('Enable dispatch')
  assert.equal(open.disabled, false)
  open.onClick()
  open.onClick()
  await setImmediate()
  assert.deepEqual(calls.map(c => c.method), ['view', 'resume'])
  assert.deepEqual(calls[1], { method: 'resume', session: 'A', scope: 'active', epoch: 1, id: calls[1].id })
  assert.match(ui.overview(), /Dispatch enabled/)
  assert.ok(!ui.button('Check order').disabled)
  ui.button('Check order').onClick()
  assert.deepEqual(calls.map(c => c.method), ['view', 'resume', 'task'])
})

test('offline first use preserves the fault and an older or rebound pairing requires resume', async t => {
  const ui = await timeline(t, { paused: true, firstUse: true })
  const stale = ui.button('Enable dispatch')
  await ui.show({ online: false, reason: 'Original worker disconnected' })
  assert.match(ui.overview(), /Original worker disconnected/)
  assert.ok(ui.button('Enable dispatch').disabled)
  ui.button('Enable dispatch').onClick()
  stale.onClick()
  await ui.show({ firstUse: undefined, reason: 'Check the status before resuming dispatch.', online: true, generation: 2 })
  assert.match(ui.overview(), /Paused.*No orders dispatched/)
  assert.equal(ui.button('Enable dispatch'), undefined)
  assert.equal(ui.button('Resume').disabled, false)
  assert.ok(ui.button('Check order').disabled)
  ui.button('Check order').onClick()
  stale.onClick()
  assert.deepEqual(ui.calls.map(c => c.method), ['view', 'view', 'view'])
})

test('a lost first activation remains an activation on reload, with the original resume wire format', async t => {
  const storage = new Map(), calls = []
  const view = { seq: 1, epoch: 1, generation: 1, paused: true, firstUse: true, online: true,
    expires: Date.now() + 30000 }
  const service = async (_, method, request) => {
    calls.push({ method, ...request })
    if (method !== 'view') throw Error('lost')
    return { ok: true, value: { scope: 'active', view } }
  }
  const ui = await panel(t, service, storage)
  ui.button('Enable dispatch').onClick()
  await setImmediate()
  assert.match(ui.message(), /Activation unconfirmed/)
  ui.dispose()
  const refreshed = await panel(t, service, storage)
  assert.match(refreshed.message(), /Activation unconfirmed/)
  assert.deepEqual(calls[2], { method: 'view', op: 'resume', session: 'A', scope: 'active',
    epoch: 1, generation: 1, id: calls[1].id })
  assert.equal(refreshed.elements('button').length, 0)
})

const codeOnly = { ...answered, result: { code: 'A1234', web: 0, store: 0, difference: 0 },
  events: [...answered.events, { kind: 'result', at: recorded + 3000 }] }
const supplementResult = { code: 'A1234', web: 1520, store: 1504, difference: 16 }

test('a second click at the old position never answers, supplements or advances the next screen', async t => {
  const point = { detail: 1, clientX: 210, clientY: 630 }
  let now = 1000
  const calls = []
  let view = { ...firstView(), expires: 31000 }
  const ui = await panel(t, async (_, method, input) => {
    calls.push(method)
    if (method === 'start') view = { ...view, ...asked, seq: 2, firstUse: false, paused: false,
      task: { id: input.id, received: true } }
    if (method === 'answer') view = { ...view, seq: 3, answer: { ...answered.answer, id: input.id },
      result: codeOnly.result, canSupplement: true }
    if (method === 'task') view = { ...view, ...asked, seq: 4, task: { id: input.id, received: true },
      round: 2, question: { ...asked.question, id: 'question-B' }, result: undefined, answer: undefined }
    return reply(view)
  }, new Map(), () => now)
  ui.toolbar().onClick(point)
  await setImmediate()
  now += 100
  ui.button('Order number only').onClick(point)
  assert.deepEqual(calls, ['view', 'start'])
  now += 800
  ui.button('Order number only').onClick(point)
  assert.deepEqual(calls, ['view', 'start'])
  now += 400
  const previous = ui.button('Order number only')
  previous.onClick(point)
  await setImmediate()
  now += 200
  const next = ui.button('Check next order')
  checkRepeat(next)
  next.onClick(point)
  ui.button('Show amounts for this order').onClick({ ...point, clientX: 213 })
  assert.deepEqual(calls, ['view', 'start', 'answer'])
  now += 800
  next.onClick(point)
  assert.deepEqual(calls, ['view', 'start', 'answer'])
  now += 400
  next.onClick(point)
  await setImmediate()
  now += 100
  ui.button('Both amounts and the difference').onClick(point)
  now += 800
  previous.onClick(point)
  assert.deepEqual(calls, ['view', 'start', 'answer', 'task'])
  assert.match(ui.details(), /question-B/)
})

test('interrupted supplement preserves the original receipt and never offers another action', async t => {
  const ui = await timeline(t, { ...codeOnly, paused: true, online: false, resumeBlocked: true,
    reason: 'Follow-up incomplete. This batch is read-only.', supplement: { id: 'extra', received: true },
    events: [...codeOnly.events, { kind: 'supplement_registered', at: recorded + 4000 },
      { kind: 'supplement_received', at: recorded + 5000 }, { kind: 'interrupted', at: recorded + 6000 }] })
  assert.match(ui.overview(), /Follow-up incomplete.*Order A1234.*Returned/)
  assert.doesNotMatch(ui.overview(), /Follow-up returned| CNY|Waiting for results/)
  assert.match(ui.details(), /Answer received · Order number only.*Follow-up received/)
  assert.deepEqual(ui.elements('code').map(el => el.text), ['task-A', 'question-A', 'answer-A', 'extra'])
  assert.equal(ui.elements('button').length, 0)
})

test('supplement requires explicit capability on the code-only result and an active connection', async t => {
  const ui = await timeline(t, codeOnly)
  assert.equal(ui.button('Show amounts for this order'), undefined)
  await ui.show({ canSupplement: true })
  const stale = ui.button('Show amounts for this order')
  await ui.show({ paused: true })
  assert.match(ui.overview(), /Paused.*A1234/)
  assert.equal(ui.button('Show amounts for this order'), undefined)
  stale.onClick()
  await ui.show({ paused: false, online: false })
  assert.equal(ui.button('Show amounts for this order'), undefined)
  assert.doesNotMatch(ui.text(), /A1234|task-A|Returned/)
  stale.onClick()
  await ui.show({ online: true, resumeBlocked: true, paused: true })
  assert.equal(ui.button('Show amounts for this order'), undefined)
  await ui.show({ online: true, resumeBlocked: false, paused: false,
    answer: { ...answered.answer, choice: 'sources' }, result: supplementResult })
  assert.equal(ui.button('Show amounts for this order'), undefined)
  assert.match(ui.overview(), /Difference 0\.16 CNY.*Online 15\.20 CNY.*Store 15\.04 CNY/)
  assert.ok(ui.calls.every(c => c.method === 'view'))
})

test('supplement stays on the displayed item, preserves receipts and gates stale next clicks', async t => {
  const ui = await timeline(t, { ...codeOnly, canSupplement: true })
  assert.match(ui.overview(), /Starting the next order archives this one and disables follow-up\./)
  assert.doesNotMatch(ui.overview(), / CNY/)
  const staleNext = ui.button('Check next order')
  const extra = ui.button('Show amounts for this order')
  assert.equal(extra?.disabled, false)
  extra.onClick()
  staleNext.onClick()
  extra.onClick()
  await setImmediate()
  const sent = ui.calls[1]
  assert.deepEqual(sent, { method: 'supplement', id: sent.id, session: 'A', scope: 'active', epoch: 2,
    task: 'task-A', question: 'question-A', version: 1, answer: 'answer-A' })
  assert.match(sent.id, /^[0-9a-f-]{36}$/)
  const supplement = { id: sent.id, received: true }
  const events = [...codeOnly.events, { kind: 'supplement_registered', at: recorded + 4000 }]
  await ui.show({ canSupplement: false, supplement: { ...supplement, received: false }, events })
  assert.match(ui.overview(), /Confirming receipt of follow-up/)
  assert.match(ui.details(), /Follow-up registered, receipt pending/)
  assert.doesNotMatch(ui.overview(), /Follow-up received|Follow-up returned| CNY/)
  assert.equal(ui.button('Check next order'), undefined)
  assert.equal(ui.button('Show amounts for this order'), undefined)
  assert.ok(!ui.button('Pause').disabled)
  events.push({ kind: 'supplement_received', at: recorded + 5000 })
  await ui.show({ supplement, events })
  assert.match(ui.overview(), /Follow-up received\. Waiting for results\./)
  assert.match(ui.details(), /Follow-up received/)
  assert.doesNotMatch(ui.overview(), /Follow-up returned| CNY/)
  assert.equal(ui.button('Check next order'), undefined)
  events.push({ kind: 'supplement_result', at: recorded + 6000 })
  await ui.show({ supplementResult, events })
  staleNext.onClick()
  extra.onClick()
  assert.equal(ui.button('Show amounts for this order'), undefined)
  assert.match(ui.overview(), /Order A1234.*Follow-up returned/)
  assert.match(ui.details(), /Returned 1/)
  assert.match(ui.details(), /Answer received · Order number only/)
  assert.match(ui.details(), /Follow-up received/)
  assert.match(ui.overview(), /From the saved order\. No model call\./)
  assert.match(ui.overview(), /Difference 0\.16 CNY.*Online 15\.20 CNY.*Store 15\.04 CNY/)
  assert.match(ui.elements('details')[0].text, /The online and store totals differ\. Show both amounts\?/)
  assert.deepEqual(ui.elements('code').map(el => el.text), ['task-A', 'question-A', 'answer-A', sent.id])
  assert.deepEqual(ui.rows().slice(-3), [
    ['supplement_registered', recorded + 4000, 'Service registered follow-up2026-12-21 09:25:11'],
    ['supplement_received', recorded + 5000, 'Original worker received follow-up2026-12-21 09:25:12'],
    ['supplement_result', recorded + 6000, 'Original worker returned follow-up2026-12-21 09:25:13'],
  ])
  ui.button('Check next order').onClick()
  const next = ui.calls.at(-1)
  assert.deepEqual(next, { method: 'task', id: next.id, session: 'A', scope: 'active', epoch: 2,
    task: 'task-A', afterSupplement: sent.id })
  assert.deepEqual(ui.calls.filter(c => c.method !== 'view'), [sent, next])
})

test('even the last result allows one supplement and a lost response leads only to reads', async t => {
  const calls = []
  let view = { ...codeOnly, seq: 1, epoch: 2, generation: 1, round: 2, limit: 2, online: true, paused: false,
    canSupplement: true, expires: Date.now() + 30000 }
  const ui = await panel(t, async (_, method, input) => {
    calls.push(method)
    if (method === 'supplement') {
      view = { ...view, seq: 2, canSupplement: false, supplement: { id: input.id, received: false } }
      throw Error('lost')
    }
    return { ok: true, value: { scope: 'active', view } }
  })
  assert.doesNotMatch(ui.overview(), /next order/)
  assert.equal(ui.button('Show amounts for this order')?.disabled, false)
  ui.button('Show amounts for this order').onClick()
  await setImmediate()
  await ui.next()
  assert.match(ui.overview(), /Confirming receipt of follow-up/)
  assert.match(ui.details(), /Follow-up registered, receipt pending/)
  assert.equal(ui.button('Show amounts for this order'), undefined)
  assert.deepEqual(calls, ['view', 'supplement', 'view'])
})

test('a saved request is not a receipt, and a receipt is not proof of work or tool use', async t => {
  const ui = await timeline(t, { paused: true, updatedAt: 0 })
  assert.match(ui.details(), /Recorded at.*Time unknown/)
  assert.match(ui.details(), /Returned 0 · Batch limit 3/)
  assert.match(ui.text(), /Tool events unavailable/)
  assert.doesNotMatch(ui.text(), /exited|Task received|Model has|percent|%/)
  assert.deepEqual(ui.rows(), [])
  await ui.show({ paused: false, online: true, task: { id: 'task-A', received: false },
    events: receipt.slice(0, 1), updatedAt: recorded })
  assert.match(ui.details(), /Original worker reachable at last check/)
  assert.match(ui.details(), /Recorded at.*2026-12-21 09:25:07/)
  assert.equal(ui.elements('time').find(el => el['data-updated-at'])['data-updated-at'], recorded)
  assert.match(ui.overview(), /Confirming receipt of order/)
  assert.match(ui.details(), /Task registered, receipt pending/)
  assert.doesNotMatch(ui.text(), /Dispatched|Task received|Your turn|Review result/)
  assert.deepEqual(ui.rows(), [['task_registered', 0, 'Service registered taskTime unknown']])
  await ui.show({ task: asked.task, events: receipt })
  assert.match(ui.overview(), /Reviewer received the order/)
  assert.match(ui.details(), /Task received/)
  assert.doesNotMatch(ui.text(), /Started|Processing|Model read|Self-reported|Tool succeeded|Idle|Timed out/)
  assert.equal(ui.elements('details').length, 1)
  assert.ok(!ui.elements('details')[0].open)
  assert.doesNotMatch(ui.overview(), /task-A|Service registered task/)
  assert.deepEqual(ui.calls.map(c => c.method), ['view', 'view', 'view'])
})

test('preserve service order, evidence and unknown times across answer and result updates', async t => {
  const ui = await timeline(t, { ...asked, real: true })
  const old = ui.button('Both amounts and the difference')
  await ui.show({ paused: true })
  assert.match(ui.overview(), /Paused.*A1234/)
  assert.equal(ui.button('Order number only'), undefined)
  old.onClick()
  await ui.show({ ...answered, answer: { ...answered.answer, received: false },
    events: answered.events.slice(0, -1), paused: false })
  assert.match(ui.overview(), /Confirming receipt of answer/)
  assert.match(ui.details(), /Answer registered, receipt pending · Order number only/)
  assert.match(ui.details(), /Original question · A1234.*Show both amounts\?/)
  assert.doesNotMatch(ui.text(), /Your turn|Answer received|Review result|Returned 1/)
  assert.equal(ui.button('View question'), undefined)
  old.onClick()
  await ui.show(answered)
  assert.match(ui.overview(), /Answer received\. Waiting for results\./)
  assert.match(ui.details(), /Answer received · Order number only/)
  assert.match(ui.details(), /Original question · A1234/)
  assert.equal(ui.button('Order number only'), undefined)
  assert.doesNotMatch(ui.text(), /Review result|Returned 1|Model has|Accepted/)
  const events = [...answered.events, { kind: 'result', at: recorded + 1000 }]
  await ui.show({ result: { code: 'A1234' }, events, updatedAt: recorded + 3000 })
  await ui.show({ seq: 5 })
  assert.equal(ui.elements('details').length, 1)
  assert.deepEqual(ui.rows(), [
    ['task_registered', 0, 'Service registered taskTime unknown'],
    ['task_received', recorded, 'Original worker received task2026-12-21 09:25:07'],
    ['question', recorded, 'Original worker asked a question2026-12-21 09:25:07'],
    ['answer_registered', recorded + 2000, 'Service registered answer2026-12-21 09:25:09'],
    ['answer_received', recorded + 1000, 'Original worker received answer2026-12-21 09:25:08'],
    ['result', recorded + 1000, 'Original worker returned result2026-12-21 09:25:08'],
  ])
  assert.match(ui.details(), /Returned 1 · Batch limit 3/)
  assert.match(ui.overview(), /Order A1234.*Returned/)
  assert.match(ui.details(), /Original unverified, acceptance pending/)
  assert.doesNotMatch(ui.overview(), / CNY|Waiting|Accepted|%|completed/)
  assert.match(ui.text(), /service first recorded/)
  assert.match(ui.text(), /question-A · v1/)
  assert.deepEqual(ui.elements('code').map(el => el.text), ['task-A', 'question-A', 'answer-A'])
  assert.ok(ui.calls.every(c => c.method === 'view'))
})

test('a new question with the same code replaces all prior details and rejects stale actions', async t => {
  const ui = await timeline(t, { ...answered, result: { code: 'A1234' },
    events: [...answered.events, { kind: 'result', at: recorded }] })
  const old = ui.button('Check next order')
  await ui.show({ round: 2, task: { id: 'task-B', received: true },
    question: { ...asked.question, id: 'question-B' }, answer: undefined, result: undefined, events: asked.events })
  old.onClick()
  assert.match(ui.details(), /Order 2 \/ 3/)
  assert.match(ui.details(), /Returned 1 · Batch limit 3/)
  assert.equal(ui.text().split('Your turn · A1234').length - 1, 1)
  assert.doesNotMatch(ui.text(), /task-A|question-A|answer-A|returned result|Review result/)
  assert.deepEqual(ui.elements('code').map(el => el.text), ['task-B', 'question-B'])
  const choose = ui.button('Order number only')
  await ui.show({ seq: 1, ...answered, result: { code: 'A1234' } })
  assert.match(ui.overview(), /Disconnected\. Status unknown\./)
  assert.deepEqual(ui.rows(), [])
  assert.doesNotMatch(ui.text(), /A1234|Recorded at|Check next order|Batch limit/)
  choose.onClick()
  assert.deepEqual(ui.calls.map(c => c.method), ['view', 'view', 'view'])
})

test('after reconnection the pause reason is historical and the operator must resume', async t => {
  const ui = await timeline(t, { ...asked, online: false, paused: true, reason: 'Original worker disconnected' })
  assert.match(ui.overview(), /Disconnected\. Status unknown\./)
  assert.equal(ui.button('Resume'), undefined)
  assert.doesNotMatch(ui.text(), /A1234|task-A|Original worker reachable at last check/)
  await ui.show({ online: true })
  assert.match(ui.details(), /Original worker reachable at last check/)
  assert.match(ui.text(), /Reason for pause · Original worker disconnected/)
  assert.ok(!ui.button('Resume').disabled)
  assert.match(ui.overview(), /Paused.*A1234/)
  assert.equal(ui.button('Order number only'), undefined)
  assert.equal(ui.rows().length, 3)
  assert.ok(ui.calls.every(c => c.method === 'view'))
})

test('only an attributed interruption belongs in this task, control limits and missing access do not', async t => {
  const ui = await timeline(t, { ...asked, paused: true, resumeBlocked: true,
    reason: 'Control limit reached for this pairing. Existing records are read-only.' })
  assert.match(ui.overview(), /Control limit reached/)
  assert.doesNotMatch(ui.text(), /interruption|Resume dispatch|Your turn/)
  assert.equal(ui.rows().length, 3)
  await ui.show({ online: false, reason: 'Agent interrupted. This batch is read-only.' })
  assert.match(ui.details(), /Original worker connection unverified/)
  assert.equal(ui.rows().length, 3)
  await ui.show({ events: [...asked.events, { kind: 'interrupted', at: recorded }] })
  assert.deepEqual(ui.rows().at(-1), ['interrupted', recorded, 'Original worker reported an interruption2026-12-21 09:25:07'])
  assert.match(ui.details(), /Original question · A1234/)
  assert.doesNotMatch(ui.text(), /Your turn|Waiting for the original worker|Review result|Returned 1|exited/)
  assert.equal(ui.elements('button').length, 0)
  await ui.show(null)
  assert.equal(ui.elements('details').length, 0)
  assert.doesNotMatch(ui.text(), /A1234|task-A|question-A|interruption|Recorded at|Reachable at last check/)
})

test('a failed fixed result keeps the answer receipt without offering a retry', async t => {
  const ui = await timeline(t, { ...answered, real: false, online: false, paused: true, resumeBlocked: true,
    reason: 'Answer received, processing incomplete. This batch is read-only.',
    events: [...answered.events, { kind: 'interrupted', at: recorded + 3000 }] })
  assert.match(ui.overview(), /Answer received, processing incomplete/)
  assert.match(ui.details(), /Answer received.*answer-A/)
  assert.doesNotMatch(ui.text(), /Disconnected|Agent interrupted|Waiting for results|Result received/)
  assert.equal(ui.elements('button').length, 0)
})

test('a reachable member with only the previous result leaves this order pending and paused', async t => {
  const ui = await timeline(t, { paused: true, online: false, round: 2,
    task: { id: 'task-B', received: false }, events: receipt.slice(0, 1) })
  await ui.show({ online: true })
  assert.match(ui.overview(), /Paused.*Confirming receipt of order/)
  assert.match(ui.details(), /Task registered, receipt pending.*task-B/)
  assert.doesNotMatch(ui.text(), /Disconnected|Result received|Task received/)
  assert.deepEqual(ui.calls.map(c => c.method), ['view', 'view'])
})
