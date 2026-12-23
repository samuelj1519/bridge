import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate } from 'node:timers/promises'

const client = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
const view = {
  round: 1, limit: 2, seq: 1, epoch: 2, generation: 1, online: true, paused: false,
  expires: Date.now() + 60000,
}

// Simulate two mounts in one tab. Only pending control records survive.
async function mount(t, storage, service, now = Date.now) {
  let Dock, plugin, slots, i
  const components = new Map(), disposers = [], timers = new Map(), binding = {}
  const react = {
    createElement(tag, props, ...children) {
      if (typeof tag !== 'function') return { tag, props, children: children.flat() }
      const key = tag.name + props.key
      if (!components.has(key)) components.set(key, [])
      const previous = slots, index = i
      slots = components.get(key)
      i = 0
      const el = tag(props)
      slots = previous
      i = index
      return el
    },
    useState(initial) {
      const key = i++, current = slots
      if (!(key in current)) current[key] = initial
      return [current[key], fn => { current[key] = typeof fn === 'function' ? fn(current[key]) : fn }]
    },
    useRef: () => (slots[i++] ??= {}),
    useSyncExternalStore: (_, read) => read(),
    useLayoutEffect(fn) {
      const key = i++
      if (slots[key]) return
      slots[key] = true
      disposers.push(fn())
    },
  }
  const window = Object.assign(new EventTarget(), {
    __ModuleLoader__: { load({ factory }) { plugin = factory(() => react) } },
    sessionStorage: {
      getItem: key => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
  })
  runInNewContext(client, {
    window, document: new EventTarget(), crypto, AbortController, AbortSignal,
    Date: class extends Date { static now() { return now() } },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn },
    clearTimeout(fn) { timers.delete(fn) },
  })
  plugin.apply({
    sessions: { binding: () => binding, retainInfo: () => ({ getSnapshot: () => ({ retainedBy: { mainView: 1 } }) }) },
    connection: { isLoopback: true, generation: { getSnapshot: () => binding }, rpc: { call: service } },
    slots: { inject: (_, register) => register(), register: (_, component) => { Dock = component } },
  })
  const dispose = () => disposers.splice(0).forEach(fn => fn())
  t.after(dispose)
  const draw = () => Dock({ sessionId: 'A', useSessionRetainInfo: () => true })
  const all = el => el?.children ? [el, ...el.children.flatMap(all)] : []
  const row = member => all(draw()).find(el => el.props?.['data-member'] === member)
  const button = (member, label) => all(row(member)).find(el => el.tag === 'button' && el.children[0] === label)?.props
  draw()
  await setImmediate()
  draw()
  await setImmediate()
  return { button, dispose, draw, row, async poll(ms) {
    const fn = [...timers].find(([, delay]) => ms === delay)[0]
    timers.delete(fn)
    await fn()
    draw()
    await setImmediate()
  } }
}

function text(node) {
  return typeof node === 'string' ? node : node?.children?.map(text).join(' ') ?? ''
}

test('a fast second click cannot undo a pause, while separate members and deliberate controls work', async t => {
  const calls = []
  let now = Date.now()
  const ui = await mount(t, new Map(), async (_, op, data) => {
    if (op === 'roster') return { ok: true, value: { members: ['01', '02'] } }
    const { member } = data
    if (op === 'view') return { ok: true, value: { scope: member, view: { ...view, paused: member === '02' } } }
    calls.push([member, op])
    const current = { ...view, seq: data.epoch, epoch: data.epoch + 1, paused: op === 'pause' }
    return { ok: true, value: { scope: member, view: current, control: { ...data, generation: 1, op } } }
  }, () => now)
  const click = async (member, action, x = 100) => {
    ui.button(member, action).onClick({ detail: 1, clientX: x, clientY: 60 })
    await setImmediate()
  }
  await click('01', 'Pause dispatch')
  now += 100
  await click('01', 'Resume dispatch')
  assert.deepEqual(calls, [['01', 'pause']])
  await click('01', 'Resume dispatch', 112)
  assert.deepEqual(calls, [['01', 'pause']])
  assert.match(text(ui.row('01')), /Paused/)
  await click('02', 'Resume dispatch')
  await click('02', 'Pause dispatch')
  await click('01', 'Resume dispatch', 113)
  await click('01', 'Pause dispatch', 113)
  now += 1200
  await click('01', 'Resume dispatch', 113)
  assert.deepEqual(calls, [['01', 'pause'], ['02', 'resume'], ['02', 'pause'],
    ['01', 'resume'], ['01', 'pause'], ['01', 'resume']])
})

test('Enter and space suppress key repeats but still allow one explicit resume', async t => {
  const calls = []
  const ui = await mount(t, new Map(), async (_, op, { member }) => {
    if (op === 'roster') return { ok: true, value: { members: ['01', '02'] } }
    if (op !== 'view') calls.push([member, op])
    return { ok: true, value: { scope: member, view: { ...view, paused: member === '02' } } }
  })
  const resume = ui.button('02', 'Resume dispatch')
  for (const button of [ui.button('01', 'Pause dispatch'), resume]) {
    for (const key of ['Enter', ' ']) {
      for (const repeat of [true, false]) {
        const event = new Event('keydown', { cancelable: true })
        button.onKeyDown?.(Object.assign(event, { key, repeat }))
        assert.equal(event.defaultPrevented, repeat)
      }
    }
  }
  resume.onClick({ detail: 0 })
  await setImmediate()
  assert.deepEqual(calls, [['02', 'resume']])
})

test('each member shows its own paired mode and drops it on loss of the view', async t => {
  const members = ['01', '02', '03', '04', '05']
  const modes = [{ real: true }, { real: false }, {}, { real: 'false' }, { real: null }]
  let disconnected = false
  const ui = await mount(t, new Map(), async (_, op, { member }) => {
    if (op === 'roster') return { ok: true, value: { members } }
    if (member === '01' && disconnected) throw Error('offline')
    const current = { ...view, ...modes[members.indexOf(member)], online: member !== '02' }
    return { ok: true, value: { scope: member, view: current } }
  })
  const labels = node => text(node).match(/Agent mode|Controlled process · No model|Mode unknown/g) ?? []
  const expected = ['Agent mode', 'Controlled process · No model', 'Mode unknown', 'Mode unknown', 'Mode unknown']
  assert.deepEqual(labels(ui.draw()), expected, 'no shared mode in the header')
  members.forEach((id, i) => assert.deepEqual(labels(ui.row(id)), [expected[i]]))
  assert.match(text(ui.row('02')), /Connection unverified/)
  disconnected = true
  await ui.poll(10)
  assert.match(text(ui.row('01')), /Disconnected/)
  assert.deepEqual(labels(ui.row('01')), ['Mode unknown'])
  assert.deepEqual(labels(ui.row('02')), [expected[1]])
  disconnected = false
  await ui.poll(300)
  assert.deepEqual(labels(ui.draw()), expected)
})

test('wait for the complete fixed roster and clear the dock on loss of eligibility', async t => {
  let members
  const calls = []
  const ui = await mount(t, new Map(), async (_, op, data) => {
    if (op === 'roster') return { ok: true, value: members ? { members } : null }
    calls.push(data.member)
    return { ok: true, value: { view, scope: data.member } }
  })
  assert.equal(ui.draw(), null)
  members = ['01', '01']
  await ui.poll(800)
  assert.deepEqual(calls, [])
  members = ['01', '02']
  await ui.poll(800)
  assert.deepEqual(calls, ['01', '02'])
  assert.ok(ui.button('02', 'Check order'))
  members = null
  await ui.poll(800)
  assert.equal(ui.draw(), null)
})

test('pending pause follows one original request on remount and never blocks a peer', async t => {
  const storage = new Map(), calls = []
  const service = async (_, op, data) => {
    if (op === 'roster') return { ok: true, value: { members: ['01', '02'] } }
    calls.push({ op, data })
    if (op === 'pause') throw Error('lost')
    const current = data.op === 'pause' ? { ...view, seq: 2, epoch: 3, paused: true } : view
    return { ok: true, value: { view: current, scope: data.member, control: data.op && data } }
  }
  const first = await mount(t, storage, service)
  const old = first.button('01', 'Check order')
  first.button('01', 'Pause dispatch').onClick()
  await setImmediate()
  const pause = calls.at(-1).data
  assert.match(pause.id, /^01_/)
  assert.deepEqual([...storage.keys()], ['bridge-team-probe/A/01'])
  old.onClick()
  first.button('02', 'Check order').onClick()
  await setImmediate()
  assert.deepEqual(calls.map(r => r.op), ['view', 'view', 'pause', 'task'])
  assert.match(calls.at(-1).data.id, /^02_/)
  first.dispose()
  const key = 'bridge-team-probe/A/01'
  storage.set(key, JSON.stringify({ ...JSON.parse(storage.get(key)), session: 'old', member: '02' }))
  const next = await mount(t, storage, service)
  const [a, b] = calls.slice(-2)
  assert.equal(a.op, 'view')
  assert.equal(a.data.session, 'A')
  assert.equal(a.data.member, '01')
  assert.equal(a.data.id, pause.id)
  assert.equal(b.data.member, '02')
  assert.equal(b.data.id, undefined)
  assert.equal(storage.size, 0)
  assert.ok(next.button('01', 'Resume dispatch'))
  assert.ok(next.button('02', 'Pause dispatch'))
})
