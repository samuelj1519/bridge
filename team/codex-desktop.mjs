import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { prepare } from './setup.mjs'
import { manager, publish } from './hc.mjs'
import { recorder } from './runtime.mjs'
import { checkArtifact, confirm, verifyDelivery } from './host.mjs'
import { settle } from './desktop-outcome.mjs'
import { createMailbox } from './codex-client.mjs'
import { directions } from './work.mjs'
import { createSession } from './codex-session.mjs'
import { openPage } from './local-page.mjs'

function installLink(root) {
  const ask = join(root, 'ask.mjs')
  const files = { flag: 'wx', mode: 0o600 }
  writeFileSync(ask, readFileSync(new URL('./codex-client.mjs', import.meta.url)), files)
  const skill = readFileSync(new URL('./codex-skill.md', import.meta.url), 'utf8')
  writeFileSync(join(root, 'SKILL.md'), skill.replaceAll('{{ASK}}', ask).replace('{{RULES}}',directions({codex:'codex',agy:'agy'})), files)
}

function receipt(config, goal, thread) {
  const { root, workId, input, checker, bins } = config
  const events = readFileSync(join(root, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse)
  if (events[0]?.type !== 'input' || events[0].source !== 'user' ||
      events.filter(e => e.type === 'input').length !== 1 ||
      events.some(e => e.session !== thread || e.stopped) ||
      events.filter(e => e.type === 'result' && e.delivered).length !== 1) {
    throw Error('Could not confirm the original conversation and delivery request')
  }
  const verified = verifyDelivery({ ...config, goal }, events)
  for (const program of [...Object.values(bins), checker]) confirm(program)
  const source = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(confirm(input)))
  if (source !== config.source) throw Error('The source file changed')
  return { workId, thread, artifact: join(root, 'delivery.txt'), verified }
}

export async function serve(config, { ready } = {}) {
  const { root, expires, checker } = config
  const run = { ...config, desktop: true, launcher: process.pid }
  const hc = manager(run)
  const stop = new AbortController()
  const abort = () => stop.abort()
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  const deadline = setTimeout(abort, Math.max(0, expires - Date.now()))
  let started = false, active, session, complete, page
  let reason = 'Team startup failed. Check the local tools and environment.'
  async function closeManager() {
    if (!started) return
    started = false
    await hc.stop()
    if (existsSync(join(root, 'host/hc.sock'))) throw Error('The hc instance for this run is still active')
  }
  function live() {
    stop.signal.throwIfAborted()
    if (Date.now() >= expires) throw Error('Run expired')
    active?.assertLive()
  }
  async function finish({ goal, thread, signal }) {
    live()
    reason = 'Could not confirm that hc shut down cleanly. Check this team before retrying.'
    await closeManager()
    reason = 'Delivery verification failed. Check the input, checker and run records.'
    const result = receipt(config, goal, thread)
    signal.throwIfAborted()
    live()
    const chosen = settle(root, { complete: result })
    if (chosen.complete !== result) throw Error('This task has ended')
    complete = result
    return result
  }
  for (const name of signals) process.on(name, abort)
  try {
    live()
    publish(join(root, 'run.json'), run)
    const next = createMailbox(root, expires)
    installLink(root)
    session = createSession({
      config: run, record: recorder(run), finish,
      dispatch(job) {
        live()
        const signal = AbortSignal.any([active.signal, job.signal, AbortSignal.timeout(135000)])
        return hc.dispatch({ ...job, signal })
      },
      check(text, signal) {
        live()
        return checkArtifact(checker, text, AbortSignal.any([active.signal, signal]))
      },
    })
    reason = run.native ? 'Native workers are not ready. Check startup messages or restart without --native.' : reason
    await hc.start(stop.signal)
    started = true
    live()
    reason = 'Team interrupted. Check the run records before restarting.'
    page = openPage(run)
    ready?.(root, page?.url)
    for (;;) {
      active = await next(stop.signal)
      live()
      const result = await session.submit(active.request, active.signal)
      if (result.stopped) throw Error(reason)
      if (!complete) live()
      active.reply(result)
      active = undefined
      if (complete) return complete
    }
  } catch {
    if (complete) throw Error('File delivered but the desktop receipt could not be sent. Check terminal/complete.json before retrying.')
    const message = Date.now() >= expires ? 'Team run expired' : stop.signal.aborted ? 'Team run stopped' : reason
    settle(root, { message })
    try { active?.reply({ ok: false, stopped: true, message }) } catch { /* The client may have exited. */ }
    throw Error(message)
  } finally {
    clearTimeout(deadline)
    page?.finish()
    stop.abort()
    session?.stop()
    try { await closeManager() }
    finally { for (const name of signals) process.removeListener(name, abort) }
  }
}

async function main() {
  const { values } = parseArgs({ options: { source: { type: 'string' }, check: { type: 'string' }, compact: { type: 'boolean' }, native: { type: 'boolean' }, help: { type: 'boolean' } } })
  if (values.help || !values.source || !values.check) {
    console.log('node team/codex-desktop.mjs --source FILE --check /absolute/path/to/checker [--native] [--compact]')
    console.log('--compact Shorten instructions while keeping the source, current draft and checks.')
    console.log('--native Trust a new, private empty directory for this Codex run and open both terminals in Herdr using existing sign-ins.')
    if (!values.help) process.exitCode = 1
    return
  }
  const config = prepare({ ...values, members: 'codex,agy', goal: '' }, { codexDesktop: true })
  const result = await serve(config, { ready(root, url) {
    console.log('In a new Codex Desktop conversation, paste the next line and your goal in a single message.')
    console.log('[$bridge-team](' + join(root, 'SKILL.md') + ')')
    console.log('Keep this terminal open. Online work uses your quota. The run expires in 10 minutes. Press Ctrl+C to stop.')
    const link = config.native ? 'Watch the native terminals in Herdr. Open the assignment summary at  ' : 'Open the live console in your browser at  '
    console.log(url ? link + url : 'Console unavailable. The result will still return to the original conversation.')
  } })
  console.log('Verified file', result.artifact)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(error => { console.error('Codex team', error.message); process.exitCode = 1 })
