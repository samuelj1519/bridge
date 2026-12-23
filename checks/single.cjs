const startup = { start: Number(process.hrtime.bigint()) }
const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { createHash, randomInt, randomUUID } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { parseRun, observe, agentClosed } = require('./rounds.cjs')
const { checkResult } = require('./events.cjs')

const args = process.argv.slice(2)
const team = args[1] === 'team' && require('./team.cjs').parseTeam(args)
const half = team?.scenario === 'half'
const { bridge, choice, real, series, limit, weights, fault, journey } = team || parseRun(args)
const supplement = choice === 'supplement'
const narrow = choice === 'code' || supplement
const teamServices = new Map()
const { chromium } = require(process.env.BRIDGE_PLAYWRIGHT || 'playwright')
fs.accessSync(bridge, fs.constants.X_OK)
const hc = execFileSync('/usr/bin/which', ['hc'], { encoding: 'utf8' }).trim()
process.umask(0o077)
const lab = fs.mkdtempSync('/private/tmp/bridge-')
const root = path.join(lab, 'run')
const work = path.join(lab, 'work')
const documents = path.join(lab, 'documents')
for (const folder of [root, work, documents]) fs.mkdirSync(folder)
console.log(choice, lab)

const env = { HOME: lab, TMPDIR: lab, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8', SHELL: '/bin/sh' }
const options = { env, cwd: lab, stdio: ['ignore', 'pipe', 'pipe'] }
const hostLog = path.join(lab, 'host.jsonl')
const memberLog = path.join(root, 'member.jsonl')
const event = (kind, data = {}) => fs.appendFileSync(path.join(lab, 'observed.jsonl'),
  JSON.stringify({ kind, t: Date.now(), ...data }) + '\n')
function rows(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line))
}
function artifacts() {
  const files = ['dsh/index.js', 'dsh/client.js', 'dsh/package.json',
    'checks/single.cjs', 'checks/hc.py', 'checks/fixture.mjs', 'checks/rounds.cjs', 'checks/continuity.cjs',
    'checks/events.cjs', 'checks/team.cjs']
  if (fault) files.push('checks/fault-agent.mjs', 'checks/interrupt-agent.cjs')
  if (supplement) files.push('checks/followup.cjs')
  if (team) files.push('checks/hc_team.py', 'checks/team-dock/package.json',
    'checks/team-dock/index.js', 'checks/team-dock/client.js')
  if (half) files.push('checks/half.cjs', 'checks/half_sample.py', 'checks/power.py')
  if (journey) files.push('checks/return.cjs', 'checks/power.py')
  if (journey === 'wake' || journey === 'idle') files.push('checks/wake-view.cjs')
  const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  const hashes = { bridge: sha256(bridge) }
  if (real) {
    files.push('checks/agent.mjs', 'checks/agent-protocol.mjs', 'checks/agent-adapter.mjs')
    hashes.gguf = execFileSync('/usr/bin/shasum', ['-a', '256', weights],
      { ...options, timeout: 15000, encoding: 'utf8' }).split(' ')[0]
    assert.equal(hashes.gguf, '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031')
  }
  for (const name of files) hashes[name] = sha256(path.resolve(__dirname, '..', name))
  return hashes
}
const safe = s => String(s).replace(/https?:\/\/\S+/g, '[local]').replace(/[a-zA-Z0-9_-]{28,}/g, '[id]')
let manager, host, service, browser, ui, panel, edit
let powerView
const clientErrors = []
const submissions = []
const observation = new AbortController()
async function until(predicate, label, timeout = 8000) {
  const end = Date.now() + timeout
  do {
    if (await predicate()) return
    await delay(25)
  } while (Date.now() < end)
  throw Error('timeout ' + label)
}

function start(cmd, args, opts) {
  const child = spawn(cmd, args, opts)
  child.output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { child.output = (child.output + chunk).slice(-65536) })
  }
  child.on('error', error => { child.error = error })
  return child
}
function ended(child) {
  return child.error || child.exitCode !== null || child.signalCode !== null
}
async function terminate(child) {
  if (!child || ended(child)) return
  child.kill('SIGTERM')
  try {
    await until(() => ended(child), 'terminate child', 3500)
  } catch {
    child.kill('SIGKILL')
    await until(() => ended(child), 'kill child')
  }
}
function checkStopped(role, child) {
  const record = { role, pid: child.pid, exit: child.exitCode, signal: child.signalCode }
  if (record.exit !== 0) record.error = safe(child.output).replaceAll(lab, '[private]').slice(-200)
  event('stopped', record)
  require('./team.cjs').checkExit(record)
}
async function startMember() {
  const args = series ? [String(limit)] : []
  if (real) args.push(process.execPath, path.join(__dirname, fault ? 'fault-agent.mjs' : 'agent.mjs'), weights)
  if (team) args.push(String(team.count), String(limit))
  if (half) args.push('half')
  manager = start('/usr/bin/python3', ['-IB', path.join(__dirname, team ? 'hc_team.py' : 'hc.py'), hc, bridge, root, ...args],
    { ...options, stdio: ['pipe', 'pipe', 'pipe'] })
  await until(() => ended(manager) || manager.output.includes('\n'), 'start hc', 20000)
  if (ended(manager)) throw Error(safe(manager.output))
  return JSON.parse(manager.output.split('\n')[0])
}
function cli(op, ...args) {
  const out = execFileSync(bridge, [op, root, ...args], { ...options, timeout: 6000, encoding: 'utf8' })
  if (op !== 'init') return JSON.parse(out)
}
async function serve() {
  service = start(bridge, ['serve', root], options)
  await until(() => ended(service) || fs.existsSync(path.join(root, 'bridge.sock')), 'bridge serve')
  if (ended(service)) throw Error(safe(service.output))
}

async function openWeb(reopen = false) {
  const base = '/Applications/DeepSeek Harness.app/Contents'
  const patch = path.join(lab, 'config.yml')
  fs.writeFileSync(patch, JSON.stringify([
    { id: 'agent-default-model', config: { provider: 'lab', model: 'fixture' } },
    { id: 'workspace-controller', config: { documentsDirectory: documents } },
    ...['session-title-llm', 'session-telemetry-otel', 'llm-pi-ai', 'llm-deepseek-account',
      'llm-deepseek'].map(id => ({ id, disabled: true })),
    { insert: [
      { id: 'bridge-check-fixture', name: path.join(__dirname, 'fixture.mjs') },
      team ? { id: 'bridge-team-probe', name: path.join(__dirname, 'team-dock/index.js') }
        : { id: 'bridge-single', name: path.resolve(__dirname, '../dsh/index.js') },
    ] },
  ]))
  host = start(base + '/Resources/runtime/bin/node', [
    base + '/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
    '--profile', 'web', '--patch', patch, '--no-open', '--host', '127.0.0.1', '--port', '0',
  ], {
    ...options, cwd: work,
    env: { ...env, CHECK_LOG: hostLog, BRIDGE_ROOT: root, DSH_HOME: lab + '/.dsh',
      ...(team && { BRIDGE_TEAM: String(team.count) }),
      DSH_DESKTOP_NODE_EXECUTABLE: base + '/MacOS/DeepSeek Harness', DSH_TELEMETRY_MODE: 'OFF' },
  })
  const local = /http:\/\/127\.0\.0\.1:\d+\/[^\s\x1b]+/
  await until(() => ended(host) || local.test(host.output), 'DSH Web', 20000)
  if (ended(host)) throw Error(safe(host.output))
  const url = new URL(host.output.match(local)[0])
  browser = await chromium.launch({
    executablePath: process.env.BRIDGE_CHROMIUM, headless: true, env, timeout: 15000,
    args: ['--disable-background-networking', '--disable-component-update', '--no-first-run'],
  })
  // Keep the host locale fixed. Escaped selectors below match DSH controls outside the plugin.
  const context = await browser.newContext({ reducedMotion: 'reduce', locale: 'zh-CN', serviceWorkers: 'block',
    colorScheme: narrow ? 'dark' : 'light', viewport: { width: 1160, height: 820 } })
  await context.route('**/*', r => r.request().url().startsWith(url.origin + '/') ? r.continue() : r.abort())
  ui = await context.newPage()
  ui.setDefaultTimeout(6500)
  if (!team) ui.on('request', request => {
    const method = new URL(request.url()).pathname.match(/^\/bridge-single\/(start|task|answer|supplement|pause|resume)$/)?.[1]
    if (!method || request.method() !== 'POST') return
    const { payload } = request.postDataJSON()
    const entry = { method, id: payload.id }
    submissions.push(entry)
    event('submitted', entry)
  })
  const error = msg => {
    clientErrors.push(safe(msg).slice(0, 180))
    event('client-error', { msg: clientErrors.at(-1) })
    observation.abort(Error('DSH page failed'))
  }
  ui.on('pageerror', e => error(e.message))
  ui.on('console', m => { if (m.type() === 'error' && !powerView?.defer(m)) error(m.text()) })
  await ui.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 15000 })
  const continueButton = ui.getByText('\u7ee7\u7eed', { exact: true }).last()
  if (reopen) {
    const existing = ui.locator('[role="treeitem"][data-row-key^="session:"]').first()
    await existing.or(continueButton).first().waitFor({ state: 'visible', timeout: 15000 })
  }
  if (!reopen || await continueButton.isVisible()) await continueButton.click()
  await delay(600)
  const picker = ui.getByText('\u8bf7\u9009\u62e9\u6a21\u578b', { exact: true }).last()
  if (!reopen && await picker.isVisible()) {
    await picker.click()
    await ui.getByText('Fixture', { exact: true }).last().click()
  }
  panel = ui.locator(team ? 'section[aria-label="Team review experiment"]:visible' : 'section[aria-label="Reviewer progress"]:visible')
  edit = ui.locator('textarea:visible,[contenteditable=true]:visible').last()
}

async function ordinary(title, number) {
  await edit.fill(title)
  return sendOrdinary(number)
}
async function sendOrdinary(number) {
  await edit.press('Enter')
  const sessions = () => rows(hostLog).filter(e => e.kind === 'end')
  await until(() => sessions().length === number, 'ordinary DSH turn')
  await ui.getByText('Chat is ready.', { exact: true }).last().waitFor({ state: 'visible' })
  const session = sessions().at(-1).session
  assert.ok(session)
  return session
}

const button = name => (name === 'Check order' ? ui : panel).getByRole('button', { name, exact: true })
const orderOption = () => ui.getByRole('option').filter({ hasText: 'bridge-order' })
const visible = text => until(() => panel.getByText(text).first().isVisible(), text)
const screenshot = name => ui.screenshot({ path: path.join(lab, name + '.png') })
const draft = text => edit.evaluate((el, text) => (el.value || el.innerText) === text, text)
async function checkFocus(text) {
  assert.ok(await edit.evaluate(el => el.contains(document.activeElement)), 'draft lost focus')
  assert.ok(await draft(text), 'draft content changed')
}
async function inspect(name) {
  await screenshot(name)
  const { fit, sizes, bounds } = await panel.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const bounds = []
    for (let node = el; node; node = node.parentElement) {
      const { x, y, width, height } = node.getBoundingClientRect()
      bounds.push([node.tagName, x, y, width, height, node.scrollLeft, node.scrollWidth])
    }
    return {
      bounds,
      fit: rect.x >= -1 && rect.y >= -1 && rect.right <= innerWidth + 1 && rect.bottom <= innerHeight + 1
        && el.scrollWidth <= el.clientWidth + 1,
      sizes: [...el.querySelectorAll('button, summary')].map(b => [b.offsetWidth, b.offsetHeight]),
    }
  })
  if (!fit) event('overflow', { name, bounds })
  assert.ok(fit, name + ' overflow')
  assert.ok(sizes.every(([w, h]) => w >= 24 && h >= 24), name + ' small target')
  event('screen', { name, fit, sizes })
}
const owner = 'Isolated review'
const ownerDraft = 'Review order 12 now'
const command = '/bridge-order'
async function idle(entry, screen) {
  await entry.waitFor()
  await until(() => entry.isEnabled(), 'first use online')
  const initial = cli('status').view
  assert.ok(initial.prompt && initial.firstUse && initial.paused && initial.online && !initial.task)
  await until(() => entry.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight &&
      rect.width >= 24 && rect.height >= 24 && el.contains(document.elementFromPoint(
        rect.left + rect.width / 2, rect.top + rect.height / 2))
  }), 'visible first action')
  assert.equal(await panel.count(), 0)
  assert.equal(await ui.getByRole('button', { name: 'Enable dispatch' }).count(), 0)
  assert.deepEqual(submissions, [])
  assert.deepEqual(rows(memberLog), [])
  assert.deepEqual(rows(path.join(root, 'committed.jsonl')), [])
  if (screen) await screenshot(screen)
  event('idle-entry', { epoch: initial.epoch, generation: initial.generation, receipts: 0, screen })
  return initial
}

async function prepareCommand(entry, session) {
  assert.equal(await ordinary(command + ' explain this command', 2), session)
  await idle(entry)
  await edit.fill('Explain ')
  await edit.press('End')
  await ui.keyboard.type(command)
  await delay(500)
  await checkFocus('Explain ' + command)
  assert.equal(await sendOrdinary(3), session)
  await idle(entry)
  await ui.getByText('\u65b0\u4f1a\u8bdd', { exact: true }).first().click()
  await delay(450)
  assert.notEqual(await ordinary('Separate chat', 4), session)
  await edit.fill(command)
  await delay(500)
  assert.equal(await orderOption().count(), 0)
  assert.equal(await entry.count(), 0)
  assert.equal(await panel.count(), 0)
  await checkFocus(command)
  await ui.getByText(owner, { exact: true }).first().click()
  await idle(entry, 'first-return')
  await edit.fill(command)
  await orderOption().waitFor()
  await screenshot('command')
  // Force the bare Enter route, independently of picking a menu row.
  await ui.keyboard.press('Escape')
  await orderOption().waitFor({ state: 'hidden' })
  await checkFocus(command)
  await idle(entry)
}

async function neighbor(session, code) {
  await ui.getByText('\u65b0\u4f1a\u8bdd', { exact: true }).first().click()
  await delay(450)
  const second = await ordinary('An egret’s wings', 5)
  assert.notEqual(second, session)
  await edit.fill('Adjacent draft ')
  await edit.press('End')
  await delay(700)
  await ui.keyboard.press('2')
  await checkFocus('Adjacent draft 2')
  assert.equal(await panel.count(), 0)
  assert.equal(await button('Check order').count(), 0)
  assert.ok(!(await ui.locator('body').innerText()).includes(code), 'neighbor leak')
  await screenshot('neighbor')
  await ui.getByText(owner, { exact: true }).first().click()
  await visible('Your turn')
  assert.ok(await draft(ownerDraft), 'owner draft missing after return')
  event('neighbor', { distinct: true, private: true, draft: true })
}

async function run() {
  await openWeb()
  const session = await ordinary(owner, 1)
  assert.equal(await panel.count(), 0)
  observation.signal.throwIfAborted()
  startup.launch = Number(process.hrtime.bigint())
  event('member-launch', { ns: startup.launch })
  if (team) {
    const result = await require('./team.cjs').observeTeam({
      ...team, root, session, event, rows, until, startMember, inspect, checkFocus, draft, ordinary, screenshot,
      signal: observation.signal, get panel() { return panel }, get ui() { return ui }, get edit() { return edit },
      command: (...argv) => execFileSync(bridge, argv, { ...options, timeout: 6000, encoding: 'utf8' }),
      sample(pids) {
        const group = { observer: process.pid, launcher: manager.pid, web: host.pid, ...pids }
        for (const [id, child] of teamServices) group['service' + id] = child.pid
        const argv = ['-IB', path.join(__dirname, 'half_sample.py'), ...Object.values(group).map(String)]
        const raw = execFileSync('/usr/bin/python3', argv, { ...options, timeout: 12000, encoding: 'utf8' })
        return { group, ...JSON.parse(raw) }
      },
      async serve(id) {
        const dir = path.join(root, id)
        const child = start(bridge, ['serve', dir], options)
        teamServices.set(id, child)
        await until(() => ended(child) || fs.existsSync(path.join(dir, 'bridge.sock')), 'serve ' + id)
        assert.ok(!ended(child), safe(child.output))
      },
      async stop(id) {
        const child = teamServices.get(id)
        await terminate(child)
        checkStopped(id, child)
        teamServices.delete(id)
      },
      async closeWeb() {
        await browser.close()
        await terminate(host)
        event('host-exited', { pid: host.pid, exit: host.exitCode, signal: host.signalCode })
        checkStopped('host', host)
      },
      openWeb: () => openWeb(true),
    })
    const mounted = rows(hostLog).find(e => e.kind === 'mounted')
    event('runtime', { dsh: mounted.version, node: mounted.node, chromium: browser.version(), hc: '0.1.23' })
    const turns = team.scenario === 'recovery' ? 2 : 1
    assert.equal(rows(hostLog).filter(e => e.kind === 'fixture').length, turns)
    assert.equal(rows(hostLog).filter(e => e.kind === 'end').length, turns)
    assert.deepEqual(clientErrors, [])
    return { choice, ...result }
  }
  const member = await startMember()
  const verifyEvents = require('./events.cjs').observeEvents({
    log: name => rows(path.join(root, name + '.jsonl')), pid: member.pid, event, inspect,
  })
  startup.member = Number(process.hrtime.bigint())
  const mounted = rows(hostLog).find(e => e.kind === 'mounted')
  event('runtime', { dsh: mounted.version, node: mounted.node, chromium: browser.version(), hc: '0.1.23' })
  event('member', { pid: member.pid, created: member.created, ns: startup.member })
  cli('init', session, member.socket, member.address, ...(series ? [String(limit), real ? 'agent' : 'fixed'] : []), '--prompt')
  await serve()
  if (narrow) await ui.setViewportSize({ width: 412, height: 844 })
  const entry = button('Check order')
  const initial = await idle(entry, narrow ? 'narrow' : 'first-use')
  const menu = journey === 'switch' && !real
  const startDraft = menu ? 'Before  after' : 'Draft — do not send'
  if (choice === 'sources') await prepareCommand(entry, session)
  if (choice === 'code') await entry.focus()
  if (menu || supplement) {
    await edit.fill(startDraft)
    if (menu) {
      await edit.press('Home')
      for (let i = 0; i < 'Before '.length; i++) await ui.keyboard.press('ArrowRight')
      await ui.keyboard.type('/bridge-or')
      await delay(500)
      assert.equal(await orderOption().count(), 0)
      await checkFocus('Before /bridge-or after')
      await ui.keyboard.type('der')
      await delay(500)
      assert.equal(await orderOption().count(), 0)
      await checkFocus('Before /bridge-order after')
      await idle(entry)
      await edit.fill(command)
      await orderOption().waitFor()
      await screenshot('pick-command')
    }
    assert.deepEqual(submissions, [])
  }
  async function verifyFirst(id) {
    const view = cli('status').view
    assert.ok(view.prompt && !view.paused && !view.firstUse && view.online)
    assert.equal(view.epoch, initial.epoch)
    assert.equal(view.generation, initial.generation)
    assert.deepEqual(view.task, { id, received: true })
    assert.deepEqual(submissions, [{ method: 'start', id }])
    assert.deepEqual(rows(memberLog).map(r => r.id), [id])
    assert.deepEqual(rows(path.join(root, 'committed.jsonl')).map(r => r.id), [id])
    assert.equal(await entry.count(), 0)
    if (menu || choice === 'sources') {
      await until(() => edit.evaluate(el => !(el.value || el.innerText).trim()), 'consumed bare token')
      assert.ok(await edit.evaluate(el => el.contains(document.activeElement)), 'command lost focus')
    }
    if (supplement) await checkFocus(startDraft)
    const via = menu ? 'menu' : choice === 'sources' ? 'command' : choice === 'code' ? 'keyboard' : 'click'
    event('first', { id, via, epoch: view.epoch, receipts: 1, draft: menu || supplement })
  }
  if (series) {
    const clock = () => Number(execFileSync(bridge, ['clock'], { ...options, timeout: 2000, encoding: 'utf8' }))
    const restart = async () => {
      await terminate(service)
      checkStopped('service', service)
      await visible('Disconnected')
      await serve()
    }
    const chats = [session]
    if (journey === 'wake' || journey === 'idle') {
      powerView = require('./wake-view.cjs').wakeView(ui, new URL(ui.url()).origin, session, journey, event)
    }
    async function closeHost() {
      const pid = host.pid
      await browser.close()
      event('window-closed', { pid, view: cli('status').view })
      await terminate(host)
      event('host-exited', { pid, exit: host.exitCode, signal: host.signalCode, bridge: service.pid })
      checkStopped('host', host)
    }
    const runSeries = supplement ? require('./followup.cjs').observeSupplement : observe
    const result = await runSeries({ limit, real, root, member, startup, clock, cli,
      first: menu ? orderOption() : entry, verifyFirst, submissions,
      get ui() { return ui }, get panel() { return panel }, get edit() { return edit },
      get hostPID() { return host.pid }, get servicePID() { return service.pid },
      button, rows, event, until, inspect, checkFocus, fault, restart, signal: observation.signal,
      journey, powerView, chats, ordinary, closeHost, openWeb, draft, screenshot, verifyEvents })
    assert.equal(chats.length, journey === 'switch' ? 2 : 1)
    assert.equal(rows(hostLog).filter(e => e.kind === 'fixture').length, chats.length)
    assert.deepEqual(rows(hostLog).filter(e => e.kind === 'end').map(e => e.session), chats)
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'pair.json'))).session, session)
    event('host', { sessionHash: createHash('sha256').update(session).digest('hex'), ordinaryTurns: chats.length })
    assert.deepEqual(clientErrors, [])
    return { choice, ...result }
  }
  const submit = Date.now()
  observation.signal.throwIfAborted()
  await ui.keyboard.press('Enter')
  await until(() => rows(path.join(root, 'committed.jsonl')).length, 'durable task at hc member')
  const [task] = rows(memberLog)
  assert.equal(task.kind, 'task')
  assert.equal(task.pid, member.pid)
  await visible('Reviewer received the order')
  await verifyFirst(task.id)
  const received = cli('lookup', task.id).view
  assert.equal(received.task.received, true)
  await inspect('received')
  await verifyEvents(panel, received, 'received')
  event('task', { id: task.id, submit, received: task.t })
  await edit.fill('Review order  now')
  await edit.press('End')
  for (let i = 0; i < ' now'.length; i++) await ui.keyboard.press('ArrowLeft')
  await ui.keyboard.press('1')
  await checkFocus('Review order 1 now')
  const code = 'A' + randomInt(1000, 10000)
  let web = randomInt(500, 900), store = randomInt(950, 2000)
  if (choice === 'code') [web, store] = [store, web]
  const sample = { code, web, store }
  const file = path.join(root, 'sample.json')
  fs.writeFileSync(file + '.part', JSON.stringify(sample), { flag: 'wx' })
  event('sample', sample)
  fs.renameSync(file + '.part', file)
  await visible('Your turn')
  const pending = Date.now()
  await ui.keyboard.press('2')
  await checkFocus(ownerDraft)
  const question = rows(memberLog)[1]
  assert.equal(question.kind, 'question')
  assert.equal(question.id, task.id)
  assert.equal(question.code, code)
  assert.ok(question.question)
  assert.deepEqual(cli('status').view.question, { id: question.question, code, version: 1 })
  event('question', { id: question.question, time: question.t, detected: pending })
  await inspect('pending')
  if (choice === 'sources') await neighbor(session, code)

  const answerLabels = ['Both amounts and the difference', 'Order number only']
  const prompt = await panel.innerText()
  assert.ok(prompt.includes('Your turn · ' + code))
  assert.match(prompt, /amounts differ.*What should I list/)
  assert.doesNotMatch(prompt, /View question|received|Batch limit|Original worker|Recorded at|Controlled process|Local model/)
  const details = panel.locator('details')
  const summary = details.locator('summary')
  const focused = control => control.evaluate(el => document.activeElement === el)
  assert.equal(await details.evaluate(el => el.open), false)
  const tabOrder = await panel.locator('button').evaluateAll(els => els.map(el => el.getAttribute('aria-label')))
  assert.deepEqual(tabOrder, ['Pause', ...answerLabels])
  await button(tabOrder[0]).focus()
  for (const label of tabOrder) {
    const current = button(label)
    assert.ok(await focused(current) && await current.isEnabled(), 'Tab to ' + label)
    if (label !== 'Pause') assert.ok(await current.evaluate(el => el.offsetWidth >= el.parentElement.clientWidth - 1 &&
      el.offsetWidth >= el.closest('section').clientWidth * 0.8))
    await ui.keyboard.press('Tab')
  }
  assert.ok(await focused(summary))
  await ui.keyboard.press('Enter')
  await details.locator('code').first().waitFor()
  assert.ok((await details.innerText()).includes('Show both amounts?'))
  await inspect('expanded')
  if (choice === 'sources') await ui.keyboard.press('Escape')
  else await ui.keyboard.press('Enter')
  assert.ok(await focused(summary) && !(await details.evaluate(el => el.open)))
  assert.equal(await panel.innerText(), prompt)
  assert.ok(await draft(ownerDraft))
  assert.equal(submissions.length, 1)
  const before = cli('status').view
  assert.equal(before.paused, false)
  await verifyEvents(panel, before, 'question')
  if (choice === 'sources') {
    const stop = randomUUID()
    const paused = cli('pause', String(before.epoch), stop)
    assert.equal(paused.view.paused, true)
    const { generation, ...control } = cli('lookup', stop).control
    assert.ok(Number.isSafeInteger(generation) && generation > 0)
    assert.deepEqual(control, { id: stop, op: 'pause', epoch: before.epoch })
    event('pause', { stop, epoch: before.epoch })
  } else {
    await terminate(service)
    checkStopped('service', service)
    await visible('Disconnected')
    assert.ok(!(await panel.innerText()).includes(code), 'retained disconnected body')
    await inspect('offline')
    await serve()
    event('restarted')
  }
  await visible('Paused')
  await visible('Your turn')
  const paused = cli('lookup', task.id).view
  assert.equal(paused.paused, true)
  assert.ok(!paused.firstUse)
  assert.equal(await entry.count(), 0)
  assert.deepEqual(paused.task, before.task)
  assert.deepEqual(paused.question, before.question)
  await verifyEvents(panel, paused, 'paused')
  await inspect('paused')
  for (const label of answerLabels) assert.equal(await button(label).count(), 0)
  assert.deepEqual(rows(memberLog).map(row => row.kind), ['task', 'question'])
  await button('Resume').click()
  await button('Pause').waitFor({ state: 'visible' })
  assert.deepEqual(rows(memberLog).map(row => row.kind), ['task', 'question'])
  const answer = button(answerLabels[choice === 'sources' ? 0 : 1])
  await answer.focus()
  const sent = Date.now()
  await ui.keyboard.down('Enter')
  await ui.keyboard.down('Enter')
  await visible('Order ' + code)
  const finish = Date.now()
  await ui.keyboard.down('Enter')
  await ui.keyboard.up('Enter')
  assert.deepEqual(submissions.map(r => r.method), ['start', 'resume', 'answer'])
  const [, , receipt, result] = rows(memberLog)
  assert.equal(receipt.question, question.question)
  assert.equal(receipt.choice, choice)
  assert.equal(result.id, receipt.id)
  assert.equal(result.question, question.question)
  assert.equal(result.choice, choice)
  assert.equal(result.code, code)
  const expected = choice === 'sources'
    ? { code, web, store, difference: Math.abs(web - store) }
    : { code, web: 0, store: 0, difference: 0 }
  for (const key of Object.keys(expected)) assert.equal(result[key], expected[key], 'result ' + key)
  const final = cli('lookup', receipt.id).view
  assert.deepEqual(final.task, before.task)
  assert.deepEqual(final.answer, { id: receipt.id, received: true, choice })
  assert.deepEqual(final.result, expected)
  assert.equal(!!final.canSupplement, choice === 'code')
  event('answer', { id: receipt.id, sent, received: receipt.t, processed: result.t, detected: finish })
  for (const name of ['result', 'refreshed']) {
    if (name === 'refreshed') {
      await ui.reload({ waitUntil: 'domcontentloaded' })
      await visible('Order ' + code)
    }
    const text = await panel.innerText()
    checkResult(final, text, await details.textContent())
    assert.ok(text.includes(code), 'missing order on ' + name)
    if (choice === 'sources') {
      assert.equal(await button('Show amounts for this order').count(), 0)
      for (const [label, cents] of [['Online', web], ['Store', store], ['Difference', expected.difference]]) {
        assert.ok(text.includes(label + ' ' + (cents / 100).toFixed(2) + ' CNY'), 'wrong ' + label + ' on ' + name)
      }
    } else {
      assert.ok(!text.includes(' CNY') && text.includes('Order ' + code), 'wrong code-only result')
      assert.ok(await button('Show amounts for this order').isEnabled())
    }
    await until(() => draft(ownerDraft), 'owner draft on ' + name)
    await inspect(name)
    await verifyEvents(panel, cli('lookup', receipt.id).view, name)
  }
  await summary.click()
  for (const id of [task.id, question.question, receipt.id]) await visible(id)
  await inspect('ids')
  await summary.click()
  const stop = await button('Pause').boundingBox()
  const point = [stop.x + stop.width / 2, stop.y + stop.height / 2]
  const at = Date.now()
  await ui.mouse.click(...point)
  await visible('Paused')
  assert.equal(cli('status').view.paused, true)
  const target = await ui.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('button')?.getAttribute('aria-label') || '', point)
  const elapsed = Date.now() - at
  await ui.mouse.click(...point)
  await delay(120)
  assert.deepEqual(submissions.map(r => r.method), ['start', 'resume', 'answer', 'pause'])
  assert.equal(cli('status').view.paused, true)
  event('repeat-click', { after: 'pause', point, target, elapsed, added: 0 })
  await button('Resume').press('Enter')
  await button('Pause').waitFor()
  await visible('Order ' + code)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), sample)
  assert.equal(rows(hostLog).filter(e => e.kind === 'fixture').length, choice === 'sources' ? 5 : 1)
  assert.deepEqual(clientErrors, [])
  const active = cli('status').view
  assert.equal(active.paused, false)
  await terminate(host)
  assert.ok(ended(host))
  await until(() => cli('status').view.paused, 'freeze on host disconnect')
  const stopped = cli('lookup', receipt.id).view
  assert.ok(stopped.paused && stopped.epoch > active.epoch)
  assert.deepEqual(stopped.result, expected)
  event('host-closed', { paused: true, epoch: stopped.epoch })
  const log = rows(memberLog)
  assert.deepEqual(log.map(row => row.kind), ['task', 'question', 'answer', 'result'])
  assert.ok(log.every(row => row.pid === member.pid), 'hc process changed')
  const times = { taskMs: task.t - submit, questionMs: pending - question.t, answerMs: receipt.t - sent,
    resultMs: finish - result.t }
  assert.ok(Object.values(times).every(ms => Number.isSafeInteger(ms) && ms >= 0))
  return { choice, code, pid: member.pid, ...times }
}

async function main() {
  let result
  let timeout
  event('start', { ns: startup.start, choice, limit })
  const hashes = artifacts()
  startup.inputs = Number(process.hrtime.bigint())
  event('inputs', { hashes, node: process.version, choice, limit, ns: startup.inputs })
  try {
    result = await Promise.race([run(), new Promise((_, reject) => {
      observation.signal.addEventListener('abort', () => reject(observation.signal.reason), { once: true })
      timeout = setTimeout(() => observation.abort(Error('timeout observer')), half ? 34 * 60000 : 530000)
    })])
    assert.deepEqual(artifacts(), hashes, 'inputs changed during check')
  } catch (e) {
    if (ui) await screenshot('failure').catch(() => {})
    event('failure', { error: safe(e.stack).slice(0, 800) })
    for (const child of [manager, service, host]) {
      if (child?.output) console.error(safe(child.output).slice(-700))
    }
    throw e
  } finally {
    clearTimeout(timeout)
    try {
      await Promise.all([terminate(service), browser?.close(), terminate(host), ...Array.from(teamServices.values(), terminate)])
    } finally {
      if (manager) {
        manager.stdin.end()
        await until(() => ended(manager), 'close hc', 18000)
        if (real) await agentClosed(root, rows, event, until, !!result && !fault, limit)
        if (team) {
          event('team-closed', { manager: manager.exitCode, services: [...teamServices.values()].map(c => c.exitCode) })
          for (const [id, child] of teamServices) checkStopped(id, child)
        } else if (service) {
          checkStopped('service', service)
        }
        checkStopped('manager', manager)
        checkStopped('host', host)
      }
    }
  }
  if (half) assert.ok(Number(process.hrtime.bigint()) - startup.start <= 2160e9, 'cleanup exceeded 36 min')
  event('complete', result)
  console.log(result)
}
main().catch(e => {
  console.error(safe(e.stack).slice(0, 800))
  process.exitCode = 1
})
