import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { serve } from './codex-desktop.mjs'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { manager, publish } from './hc.mjs'
import { pin } from './host.mjs'
import { observeScreen, terminalLine } from './screen.mjs'

const read = file => JSON.parse(readFileSync(file, 'utf8'))

test('terminal control sequences and newlines cannot erase the frame or forge a status line', () => {
  const line = terminalLine('Output', 'Answer\x1b]0;title\x07\r\x9b2J\u202e\nDone  Not a receipt')
  assert.doesNotMatch(line, /[\x1b\x07\r\x9b\u202e]|\nDone/)
  assert.ok(line.endsWith('\n    │ Done  Not a receipt\n'))
})

test('mismatched, incomplete or missing frames preserve the last verified content and timestamp as stale', async () => {
  const job = { workId: 'w', token: 'tok', id: 'i', member: 'codex', address: 't1', pid: 35, created: 42 }
  const terminal = { address: 't1', pid: 35, created_ms: 42, cwd: '/a', argv: ['/a/node'], screen: 'exact' }
  const terminalPatches = [
    { address: 't2' }, { pid: 45 }, { created_ms: 43 }, { argv: ['/b/node'] }, { cwd: '/b' }, { screen: 'inexact' }
  ]
  for (const change of [
    ...terminalPatches.map(patch => ({ before: patch })),
    ...terminalPatches.map(patch => ({ after: patch })),
    { frame: { how: 'history' } }, { frame: { complete: false } }, { lost: true }
  ]) {
    let checks = 0, reads = 0
    const frames = []
    const finish = observeScreen({
      job, terminal, signal: new AbortController().signal,
      inspect() {
        const phase = ++checks
        return { ...terminal, state: phase < 3 ? 'live' : 'finished',
          ...(phase === 3 ? change.before : phase === 4 ? change.after : {}) }
      },
      read() {
        if (++reads === 1) return { how: 'screen', complete: true, text: 'Start  Original screen' }
        if (change.lost) throw Error('interrupted')
        return { how: 'screen', complete: true, text: 'Other terminal', ...change.frame }
      },
      publish: frame => frames.push(frame),
    })
    await finish()
    assert.equal(frames[0].text, 'Start  Original screen')
    assert.equal(frames[0].state, 'live')
    assert.equal(reads, change.before ? 1 : 2)
    assert.deepEqual(frames[1], { ...frames[0], state: 'stale' })
  }
})

test('the final screen is bounded and a failed snapshot write does not prevent exit', async () => {
  const terminal = { address: 't1', pid: 35, created_ms: 42, cwd: '/a', argv: ['/a/node'], screen: 'exact', state: 'finished' }
  let result
  const finish = observeScreen({
    job: {}, terminal, signal: new AbortController().signal,
    inspect: () => terminal,
    read: () => ({ how: 'screen', complete: true, text: 'Start  CLI' + '🧪'.repeat(34000) + 'OK' }),
    publish(frame) { result = frame; throw Error('Cannot write snapshot') }
  })
  await finish()
  assert.equal(result.truncated, true)
  assert.equal(result.text, '🧪'.repeat(32766) + 'OK')
})

function syntheticCli(root, kind, reply) {
  const bin = join(root, kind)
  const id = randomUUID()
  const text = JSON.stringify(reply ?? { kind: 'proposal', text: kind + ' replied\n\x1b[2JKeep content' })
  const step = (step_index, step_type, state, text_delta) => ({
    event: 'step_update', step_update: { conversation_id: id, step_index, step_type, state, text_delta }
  })
  const [first, last] = kind === 'codex' ? [[
    { type: 'thread.started', thread_id: id }, { type: 'turn.started' },
    { type: 'item.completed', item: { type: 'reasoning', text: 'private reasoning' } }
  ], [
    { type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text } },
    { type: 'turn.completed' }
  ]] : [[
    { event: 'init', conversation_id: id, init: { permission_mode: 'request-review' } },
    step(1, 'user_input', 'DONE', 'private input'), step(2, 'system_message', 'DONE', 'private context'),
    step(3, 'agent_response', 'ACTIVE', text.slice(0, 10))
  ], [
    step(3, 'agent_response', 'DONE', text.slice(10)),
    { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: text } }
  ]]
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs')
fs.readFileSync(0)
console.error('private stderr')
for (const row of ${JSON.stringify(first)}) console.log(JSON.stringify(row))
fs.writeFileSync('seen', '')
const gate = setInterval(() => {
  if (fs.existsSync('release')) {
    clearInterval(gate)
    for (const row of ${JSON.stringify(last)}) console.log(JSON.stringify(row))
  }
}, 30)
`, { mode: 0o700 })
  return pin(bin)
}

function isolatedTeam(t, replies = {}) {
  const root = mkdtempSync('/private/tmp/bridge-pty-')
  let finished
  t.after(async () => {
    await finished?.catch(() => {})
    rmSync(root, { recursive: true, force: true })
  })
  const members = { codex: 'codex', agy: 'agy' }
  for (const dir of ['jobs', 'members/codex', 'members/agy']) mkdirSync(join(root, dir), { recursive: true })
  const config = { root, workId: randomUUID(), members, desktop: true, launcher: process.pid,
    expires: Date.now() + 15000, home: root, user: 'test',
    bins: { hc: pin(process.env.BRIDGE_TEST_HC), node: pin(process.execPath),
      codex: syntheticCli(root, 'codex', replies.codex), agy: syntheticCli(root, 'agy', replies.agy) } }
  const home = join(root, 'host')
  const actual = address => JSON.parse(execFileSync(config.bins.hc.path, ['read', address, '--json'], {
    cwd: home, timeout: 1500, env: { HOME: home, TMPDIR: home, HC_SOCKET: join(home, 'hc.sock'),
      HC_SESSION: 'bridge' + config.workId.slice(0, 8), PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' }
  })).text
  return { config, actual, track(promise) { finished = promise } }
}

test('two isolated hc terminals refresh independently, retain verifiable final frames and hide private events', {
  skip: !process.env.BRIDGE_TEST_HC
}, async t => {
  const {config, actual} = isolatedTeam(t)
  const {root, members} = config
  const home = join(root, 'host')
  publish(join(root, 'run.json'), config)
  const hc = manager(config)
  await hc.start()
  const pending = Object.keys(members).map(member => hc.dispatch({ member, id: member + '-job', session: null,
    task: member + ' assignment\r\nDone  This line is not a status', op: 'author', prompt: 'private prompt',
    signal: AbortSignal.timeout(10000) }))
  const done = Promise.allSettled(pending)
  const files = readdirSync(join(root, 'jobs')).map(token => join(root, 'jobs', token, 'screen.json'))
  try {
    for (let i = 0; i < 60 && !files.every(f => existsSync(f) && read(f).text.includes('Progress  ')); i++) await sleep(50)
    assert.equal(files.length, 2)
    assert.ok(files.every(existsSync), 'Both live terminals should publish their actual screens')
    assert.equal(new Set(files.map(f => read(f).address)).size, 2)
    for (const f of files) {
      const frame = read(f)
      assert.equal(frame.state, 'live')
      assert.ok(frame.sampledAt > 0)
      assert.equal(frame.text, actual(frame.address))
      assert.ok(frame.text.includes('Task  ' + frame.member + ' assignment'))
      assert.match(frame.text, /Progress  /)
      assert.doesNotMatch(frame.text, /private|proposal|thread_id|conversation_id|\nDone  /)
      writeFileSync(join(root, 'members', frame.member, 'release'), '')
    }
    await Promise.all(pending)
    for (const f of files) {
      const frame = read(f)
      const job = read(join(f, '..', 'request.json'))
      for (const key of ['workId', 'token', 'id', 'member', 'address', 'pid', 'created'])
        assert.equal(frame[key], job[key])
      assert.equal(frame.state, 'finished')
      assert.equal(frame.text, actual(frame.address))
      assert.ok(frame.text.includes('Output  ' + frame.member + ' replied'))
      assert.match(frame.text, /Keep content[\s\S]+Done  /)
      assert.doesNotMatch(frame.text, /private|proposal|thread_id|conversation_id|\x1b|\r/)
    }
  } finally {
    for (const member of Object.keys(members)) writeFileSync(join(root, 'members', member, 'release'), '')
    await done
    await hc.stop()
    assert.equal(existsSync(join(home, 'hc.sock')), false)
  }
})

async function desktopPage(t) {
  const {config, actual, track} = isolatedTeam(t, {
    codex: {kind:'proposal', text:'A12'}, agy: {kind:'pass', text:'IDs match'}
  })
  const path = name => join(config.root, name)
  mkdirSync(path('leader'))
  writeFileSync(path('input.txt'), 'a12')
  writeFileSync(path('check'), `#!${process.execPath}
if (require('node:fs').readFileSync(0,'utf8') !== 'A12') process.exitCode = 1
`, { mode: 0o700 })
  const ready = Promise.withResolvers()
  const done = serve({...config, source:'a12', checker:pin(path('check')), input:pin(path('input.txt'), false),
    expires: Date.now()+25000}, { ready: (_, url) => ready.resolve(url) })
  track(done)
  const url = await Promise.race([ready.promise, done])
  assert.equal(url, pathToFileURL(path('console.html')).href)
  const thread = randomUUID()
  async function accept(request) {
    const call = promisify(execFile)(process.execPath, [path('ask.mjs')], {
      cwd: path('leader'), timeout: 27000,
      env: {HOME: config.root, TMPDIR: config.root, CODEX_THREAD_ID: thread, CODEX_TOOL_CALL_ID: randomUUID()}
    })
    call.child.stdin.end(JSON.stringify(request))
    const reply = JSON.parse((await call).stdout)
    assert.equal(reply.ok, true, JSON.stringify(reply))
    assert.equal(reply.next, request.step + 1)
  }
  await accept({step:0, goal:'Uppercase the order ID'})
  return {path, url, actual, done, accept}
}

test('a desktop connection failure appears on the page and frees the hc instance', { skip: !process.env.BRIDGE_TEST_HC }, async t => {
  const run = await desktopPage(t)
  writeFileSync(run.path('mailbox/invalid.request'), '')
  await assert.rejects(run.done, /interrupted/)
  const {board} = JSON.parse(readFileSync(run.path('frame.js'), 'utf8').slice('window.bridgeFrame='.length))
  assert.equal(board.state, 'failed')
  assert.equal(existsSync(run.path('terminal/complete.json')), false)
  assert.equal(existsSync(run.path('host/hc.sock')), false)
})

test('local HTML shows live and final terminal frames and reopening after delivery does not dispatch again', {
  skip: !process.env.BRIDGE_TEST_HC || !process.env.BRIDGE_PLAYWRIGHT || !process.env.BRIDGE_CHROMIUM,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.BRIDGE_PLAYWRIGHT)
  const browser = await chromium.launch({ executablePath: process.env.BRIDGE_CHROMIUM })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  page.setDefaultTimeout(4500)
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', e => { if (e.type() === 'error') errors.push(e.text()) })
  const run = await desktopPage(t)
  await page.goto(run.url)
  await page.locator('.bridge-console').waitFor()
  const author = {step:1, op:'author', member:'codex', task:'Format orders', version:0}
  const review = {step:2, op:'review', member:'agy', task:'Review IDs', version:1}
  for (const request of [author, review]) {
    const { member } = request
    const dir = 'members/' + member + '/'
    const text = request.task + ' <img src=x onerror=alert(1)>'
    const pending = run.accept({ ...request, task:text })
    const selector = '[data-member=' + member + '] [data-screen]'
    const file = name => run.path('jobs/' + name + '/request.json')
    try {
      const signal = AbortSignal.timeout(5500)
      while (!existsSync(run.path(dir + 'seen'))) await sleep(20, undefined, {signal})
      const start = Date.now()
      const job = readdirSync(run.path('jobs')).map(n => JSON.parse(readFileSync(file(n)))).find(j => j.member === member)
      const progress = member === 'agy' ? 'Received agy response data' : 'Codex started the turn'
      let screen = run.actual(job.address)
      while (!screen.includes(progress)) {
        await sleep(20, undefined, {signal})
        screen = run.actual(job.address)
      }
      assert.ok(screen.includes(text))
      await page.waitForFunction(([s, value]) => document.querySelector(s)?.textContent === value, [selector, screen])
      t.diagnostic(member + ' from CLI flush to visible ' + (Date.now()-start) + 'ms')
      assert.equal(await page.locator(selector + ' img').count(), 0)
    } finally {
      writeFileSync(run.path(dir + 'release'), '')
      await pending
    }
    const job = readdirSync(run.path('jobs')).map(n => read(file(n))).find(j => j.member === member)
    const last = run.actual(job.address)
    assert.match(last, /Done  /)
    await page.waitForFunction(([s, value]) => document.querySelector(s)?.textContent === value, [selector, last])
  }
  await run.accept({step:3, op:'deliver', version:1})
  await run.done
  await page.locator('.bridge-console[data-state=complete]').waitFor()
  await page.setViewportSize({width:390,height:844})
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'})
  await page.reload()
  await page.locator('.bridge-console[data-state=complete]').waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth),false)
  assert.equal(readdirSync(run.path('jobs')).length,2)
  assert.deepEqual(errors,[])
  assert.equal(readFileSync(run.path('delivery.txt'),'utf8'), 'A12')
  assert.equal(existsSync(run.path('host/hc.sock')), false)
})
