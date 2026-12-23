import {createHash} from 'node:crypto'
import {readFileSync,readdirSync,readlinkSync,writeFileSync,existsSync,realpathSync,lstatSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join,isAbsolute} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'
import {readBoard} from './board.mjs'
import {promptFor} from './work.mjs'
import {ledgerChange,ledgerGoal,verifyLedger,verifyRefundChange} from './examples/verify-ledger.mjs'

const require = createRequire(import.meta.url)
const panel = 'section[aria-label="Team task"]'
const conversation = '[data-conversation-content][data-conversation-session]'
const editor = '[data-composer-seat] [data-composer-input]'
const appURL = url => /^dsh-app:\/\/app\//.test(url)
const sha = data => createHash('sha256').update(data).digest('hex')
const check = (ok, message) => { if (!ok) throw Error(message) }

// Chromium's private debugging pipe has NUL-delimited UTF-8 messages. No listening port.
export function pipeTransport(send, receive) {
  let pending = '', closed = false
  const transport = {
    send(message) {
      if (closed) throw Error('Desktop observer pipe closed')
      send.write(JSON.stringify(message)+'\0')
    },
    close() {
      if (closed) return
      closed = true
      send.destroy()
      receive.destroy()
      transport.onclose?.()
    }
  }
  receive.setEncoding('utf8')
  receive.on('data', text => {
    const frames = (pending + text).split('\0')
    pending = frames.pop()
    for (const frame of frames) {
      let value
      try { value = JSON.parse(frame) } catch { return transport.close() }
      setImmediate(() => { if (!closed) transport.onmessage?.(value) })
    }
  })
  for (const stream of [send,receive]) {
    stream.on('error', transport.close)
    stream.on('close', transport.close)
  }
  return transport
}

// An Electron startup dialog can block both renderer evaluation and the CDP close reply.
export async function closeDesktop(browser, child, pipe, timeout=4000) {
  try {
    if (!browser?.isConnected() || child.exitCode!==null || child.signalCode) return
    browser.newBrowserCDPSession().then(session=>session.send('Browser.close')).catch(()=>{})
    const stop = Date.now()+timeout
    while (Date.now()<stop && child.exitCode===null && !child.signalCode)
      await sleep(Math.min(100,stop-Date.now()))
  } finally {
    pipe?.close()
  }
}

async function ready(page) {
  const onboarding = page.locator('[data-desktop-onboarding]:visible').last()
  check(!await onboarding.isVisible(),'Setup wizard still visible in the dedicated workspace')
  check(!await page.locator(panel+'[data-state=failed]:visible').isVisible(),'Team failed startup checks')
  // Match both English and localized controls in the external DSH client.
  const notice = page.getByRole('dialog',{name:/^(\u9884\u89c8\u7248\u8bf4\u660e|Preview Notice)$/i})
  const proceed = notice.getByRole('button',{name:/^(\u7ee7\u7eed|Continue)$/i})
  if (await proceed.isVisible()) {
    await proceed.click()
    await sleep(400)
    return false
  }
  return page.locator(panel+'[data-state=ready]:visible').isVisible()
}

async function inspectPanel(card, file) {
  const metrics = await card.evaluate(node => {
    const box = node.getBoundingClientRect()
    const pixel = document.createElement('canvas').getContext('2d')
    pixel.fillStyle = getComputedStyle(node).backgroundColor
    pixel.fillRect(0,0,1,1)
    return {width:innerWidth,height:innerHeight,dark:matchMedia('(prefers-color-scheme: dark)').matches,
      opaque:pixel.getImageData(0,0,1,1).data[3] === 255,
      visible:box.x >= -1 && box.y >= -1 && box.right <= innerWidth+1 && box.bottom <= innerHeight+1,
      overflow:node.scrollWidth > node.clientWidth+1}
  })
  check(metrics.visible && !metrics.overflow,'Team status is clipped')
  check(metrics.opaque,'Chat text may show through the team card')
  await card.screenshot({path:file,animations:'disabled'})
  return metrics
}

async function inspectUsage(card, config) {
  const board = card.locator('.bridge-console')
  const {usage} = readBoard(config, {state:'complete'})
  const reopen = board.locator('[data-reopen]')
  if (await reopen.isVisible()) await reopen.click()
  const toggle = board.locator('[data-usage-toggle]')
  const {known,attempts,total} = usage.total
  const amount = known ? total.toLocaleString('en-US') : 'unknown'
  const label = await toggle.getAttribute('aria-label')
  check(label.includes(amount) && label.includes(known+'/'+attempts),'Usage total or coverage mismatch')
  await toggle.press('Enter')
  const details = board.locator('[data-usage-panel]')
  await details.waitFor()
  const text = await details.innerText()
  check(text.includes('Usage coverage '+known+'/'+attempts) &&
    text.includes('Cache breakdown '+usage.coverage.total.split+'/'+attempts),'Cache coverage mismatch')
  for (const [name,items] of [['member',usage.members],['stage',usage.stages]]) {
    const cells = await details.getByRole('table',{name:'Usage by '+name}).locator('tbody tr:not(.bc-cache-row) td:last-child').allTextContents()
    check(cells.length === items.length && items.every((row,i) =>
      cells[i] === (row.known ? row.total.toLocaleString('en-US') : row.attempts ? 'Unknown' : 'No activity')), name+' usage mismatch')
  }
  await board.screenshot({path:join(config.root,'usage.png'),animations:'disabled'})
  await toggle.press('Enter')
  await board.locator('[data-collapse]').click()
  return usage
}

async function verifyVisible(page, card, session, config, record) {
  const {root,workId} = config
  const done = JSON.parse(readFileSync(join(root,'terminal/complete.json'),'utf8'))
  check(done.sessionId === session && done.workId === workId &&
    done.artifact === join(root,'delivery.txt') && lstatSync(done.artifact).isFile(),'Delivery belongs to a different run, session or file')
  const bytes = readFileSync(done.artifact)
  check(sha(bytes) === done.verified.sha256,'Delivery digest mismatch')
  const visible = page.locator(conversation+'[data-conversation-session="'+session+'"]:visible')
  const answer = visible.locator('[data-chat-flow-kind=assistant-step][data-chat-turn="1"]:not([data-chat-group-part=reasoning]):visible').last()
  const reply = await answer.innerText()
  check(reply.trim(),'Missing native assistant reply')
  record.assistantSha256 = sha(reply)
  record.verified = done.verified.sha256
  const header = await card.locator('header').innerText()
  check(header.includes('Delivered') && header.includes('Version '+done.verified.version+' · Verification passed'),'Verified version or status missing from the card')
  record.desktop = await inspectPanel(card,join(root,'delivered.png'))
  const summary = card.locator('summary')
  await summary.focus()
  await summary.press('Enter')
  await card.locator('pre').waitFor()
  check((await card.locator('code').textContent()) === done.artifact,'Displayed file path mismatch')
  check(sha(await card.locator('pre').textContent()) === record.verified,'Displayed content mismatch')
  record.visibleFile = true
  await summary.press('Enter')
  record.usage = await inspectUsage(card,config)
  const size = await page.evaluate(()=>({width:innerWidth,height:innerHeight}))
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'})
  await page.setViewportSize({width:412,height:844})
  await sleep(550)
  record.narrow = await inspectPanel(card,join(root,'narrow.png'))
  check(record.narrow.width <= 412 && record.narrow.dark,'Could not enter narrow dark mode')
  await page.setViewportSize(size)
  await page.emulateMedia({colorScheme:null,reducedMotion:null})
  await sleep(400)
  const journal = () => sha(readFileSync(join(root,'events.jsonl')))
  const original = journal()
  await page.getByText(/^(\u65b0\u4f1a\u8bdd|New session)$/i).first().click()
  await visible.waitFor({state:'hidden'})
  const other = page.locator(conversation+':visible').filter({has:page.locator(editor+':visible')})
  await other.waitFor()
  await sleep(1000)
  const neighbor = await other.innerText()
  check((await other.getAttribute('data-conversation-session')) !== session && !await page.locator(panel+':visible').count() &&
    ![done.artifact,config.source.trim(),bytes.toString().trim()].some(text=>neighbor.includes(text)),'Team details visible in an unrelated chat')
  record.neighbor = true
  await page.locator('[role=treeitem][data-row-key="session:'+session+'"]').click()
  await visible.locator(panel+'[data-state=complete]').waitFor()
  if (!await card.locator('pre').isVisible()) await card.locator('summary').click()
  check(sha(await card.locator('pre').textContent()) === record.verified,'Displayed content changed after switching back')
  check(journal() === original,'Run log changed after switching chats')
  record.returned = true
}

const markText = 'Verification marker Q7'
const adjustment = 'Focus on the agy terminal and add the comment "-- '+markText+'" as the first SQL line. Revise and verify again.'

export function verifyAdjustment(config, goal, work, {ledger,steerRequestId}) {
  const {root,source,workId,native,compact} = config
  const requests = work.filter(e=>e.type==='request')
  const version = requests.at(-1).version
  const authors = requests.filter(e=>e.op==='author')
  const review = requests.findLast(e=>e.op==='review')
  const author = authors.at(-1)
  const delivery = readFileSync(join(root,'delivery.txt'),'utf8')
  check(authors.length>1 && !authors[0].requirements.length && author.version===version-1 &&
    review?.version===version && review.draftSeq===1 &&
    review.requirements[0]?.requirement===author.requirements[0]?.requirement,
    'Could not verify the update in subsequent assignments and delivery')
  if (!ledger) check(!goal.includes(markText) && !source.includes(markText) && !authors[0].task.includes(markText) &&
    delivery.startsWith('-- '+markText),'Could not verify the comment on the first SQL line')
  const jobs = readdirSync(join(root,'jobs')).map(token=>JSON.parse(readFileSync(join(root,'jobs',token,'request.json'),'utf8')))
  for (const row of [author,review]) {
    const item = row.requirements[0]
    const job = jobs.find(job=>job.id===row.id && job.workId===workId && job.member===row.member)
    const previous = row.version ? readFileSync(join(root,'v'+row.version+'.txt'),'utf8') : null
    const prompt = promptFor(row,goal,source,previous,'DSH',compact)
    check(item?.seq===1 && (ledger || item.requirement.includes(markText)) && prompt.includes('Active update #1\n'+item.requirement) &&
      job && (native ? job.inputHash===sha('Bridge-'+job.token+' '+prompt) : job.prompt===prompt),
      'Could not verify the update sent to the author and reviewer')
    if (ledger) {
      check(goal===ledgerGoal && row.requirements.length===1,'Ledger goal or update scope mismatch')
      verifyRefundChange(item.requirement,row.task)
    }
  }
  if (ledger) {
    const first = work.find(e=>e.type==='result' && e.id===authors[0].id)
    const initial = readFileSync(join(root,'v1.txt'),'utf8')
    check(authors[0].id===steerRequestId && first?.kind==='proposal' && first.version===1 &&
      first.text===initial && first.ok,'Could not verify the first draft before the pending refund rule changed')
    return {before:verifyLedger(source,initial,false),after:verifyLedger(source,delivery,true)}
  }
}

export function showsDispatch(frame, screens, native = false) {
  if (frame.state !== 'live' || typeof frame.text !== 'string' || !frame.text.includes('Task  ') ||
      (frame.native === true) !== native) return false
  if (native && (!frame.token || !frame.text.startsWith('Assignment summary · '+frame.member+'\nTask  ') ||
      !frame.text.includes('\nStatus  Assigned, awaiting receipt\n'))) return false
  return screens.some(screen => screen.member === frame.member && screen.address === frame.address &&
    screen.state === 'live' && screen.text === frame.text &&
    (!native || (screen.token === frame.token && screen.label?.endsWith(' Assignment summary'))))
}

async function observeConsole(card, edit, {root, native}, record, steer, lock) {
  const board = card.locator('.bridge-console:visible')
  if (!await board.count()) return
  const screens = await board.locator('[data-member] [data-screen]:visible').evaluateAll(nodes => nodes.map(node => {
    const pane = node.closest('[data-member]')
    return {member:pane.dataset.member, address:pane.querySelector('[data-terminal]').textContent,
      state:pane.dataset.status, token:pane.dataset.dispatch, text:node.textContent, label:node.getAttribute('aria-label')}
  }))
  const frames = readdirSync(join(root,'jobs')).flatMap(dir => {
    const file = join(root,'jobs',dir,'screen.json')
    return existsSync(file) ? [JSON.parse(readFileSync(file,'utf8'))] : []
  })
  for (const frame of frames) {
    if (!showsDispatch(frame,screens,native)) continue
    if (!record.live[frame.member]) {
      record.live[frame.member] = frame.address
      await board.screenshot({path:join(root,'live-'+frame.member+'.png'),animations:'disabled'})
    }
    if (steer && record.sends === 1) {
      const job = JSON.parse(readFileSync(join(root,'jobs',frame.token,'request.json')))
      if (job.op !== 'author') continue
      lock()
      check(!existsSync(join(root,'terminal')) && await edit.isEditable() &&
        !await edit.evaluate(node => (node.isContentEditable ? node.innerText : node.value).trim()), 'A draft exists or the run has ended')
      const text = record.ledger ? ledgerChange : adjustment
      await edit.fill(text)
      check(await edit.evaluate(node=>(node.isContentEditable ? node.innerText : node.value).trim()) === text, 'Update text changed')
      record.steerRequestId = job.id
      record.sends++
      await edit.press('Enter')
    }
  }
  if (steer && !record.focused && await board.getAttribute('data-focus') === 'agy') {
    record.focused = true
    await board.screenshot({path:join(root,'guided.png'),animations:'disabled'})
  }
}

export async function observe({child,config,goal,prepareOnly=false,steer=false,ledger=false}) {
  const {root,electron} = config
  const record = {prepareOnly,ledger,sends:0,states:[],live:{},consoleErrors:0,pageErrors:0}
  let browser, page, pipe, stage, timer
  const mark = (label,timeout=45000) => {
    stage=label
    console.error('Dedicated desktop',label)
    clearTimeout(timer)
    timer=setTimeout(()=>{record.timeout=true; pipe?.close()},timeout)
  }
  const data = name => JSON.parse(readFileSync(join(root,name),'utf8'))
  const lock = () => {
    check(child.exitCode === null && !child.signalCode && child.pid > 1,'Dedicated desktop exited')
    check(realpathSync(electron).startsWith(realpathSync(root)+'/') &&
      readlinkSync(join(electron,'SingletonLock')).endsWith('-'+child.pid),'Dedicated desktop data lock mismatch')
  }
  async function until(timeout, predicate) {
    const deadline = Date.now()+timeout
    while (Date.now()<deadline) {
      if (record.timeout || !browser.isConnected()) throw Error('Observer connection timed out or disconnected')
      if (child.exitCode !== null || child.signalCode) throw Error('Desktop exited')
      const value = await predicate()
      if (value) return value
      await sleep(200)
    }
    throw Error('Timed out')
  }
  try {
    mark('Connecting to the run process',25000)
    check(child.spawnargs?.includes('--user-data-dir='+electron) &&
      child.spawnargs.includes('--remote-debugging-pipe'),'Unexpected desktop process')
    const path=process.env.BRIDGE_PLAYWRIGHT
    check(path && isAbsolute(path),'Provide an absolute path to the local Playwright installation')
    const {chromium}=require(path)
    pipe=pipeTransport(child.stdio[3],child.stdio[4])
    browser=await chromium.connectOverCDP(pipe,{timeout:20000,noDefaults:true,artifactsDir:root})
    mark('Checking the native window')
    page=await until(35000,async()=>{
      const pages=browser.contexts().flatMap(c=>c.pages())
      record.targets=pages.map(p=>appURL(p.url())?'app':'other')
      const candidates=pages.filter(p=>appURL(p.url()))
      if (candidates.length===1 && await candidates[0].evaluate(()=>document.visibilityState==='visible').catch(()=>false)) return candidates[0]
    })
    lock()
    page.setDefaultTimeout(9000)
    page.on('console',m=>{if(m.type()==='error') record.consoleErrors++})
    page.on('pageerror',()=>{record.pageErrors++})
    mark('Checking the team chat')
    await until(35000,()=>{
      check(appURL(page.url()),'Desktop address changed')
      return ready(page)
    })
    const {sessionId}=data('bound-session.json')
    check(typeof sessionId==='string' && /^[a-zA-Z0-9_-]+$/.test(sessionId),'Missing dedicated session ID')
    const active = page.locator(conversation+'[data-conversation-session="'+sessionId+'"]:visible')
    const card=active.locator(panel+':visible')
    const edit=active.locator(editor+':visible')
    await edit.waitFor()
    const eligible=async()=>{
      lock()
      check(appURL(page.url()) && data('bound-session.json').sessionId === sessionId &&
        await card.getAttribute('data-state') === 'ready' && await edit.isEditable() &&
        Date.now() < config.expires && !['goal.json','terminal'].some(name=>existsSync(join(root,name))),
        'The native session no longer has a single input target')
    }
    await edit.click({trial:true})
    await eligible()
    const prompt = await card.innerText()
    check([config.sourceName,'DSH','Codex','agy','plan'].every(label=>prompt.includes(label)),'Team prompt is missing the source, members or usage notice')
    if (config.native) check(prompt.includes('assignment summary') && prompt.includes('Herdr'),'Missing native mode instructions')
    record.ready = await inspectPanel(card,join(root,'ready.png'))
    record.bound = true
    if (!prepareOnly) {
      mark('Submitting the goal once')
      const draft=()=>edit.evaluate(node=>node.isContentEditable ? node.innerText : node.value)
      check(goal?.trim() && !(await draft()).trim(),'The goal is empty or a draft already exists')
      await edit.fill(goal)
      await eligible()
      check((await draft()).trim()===goal.trim(),'Goal text changed')
      record.sends++
      await edit.press('Enter')
      mark('Observing the original chat',Math.max(15000,config.expires-Date.now()+10000))
      await until(Math.max(10000,config.expires-Date.now()+5000),async()=>{
        const state=await card.getAttribute('data-state')
        if (record.states.at(-1)!==state) record.states.push(state)
        if (state==='failed') throw Error('Team did not deliver in the native chat')
        if (state==='running') await observeConsole(card, edit, config, record, steer, lock)
        return state==='complete'
      })
      check(data('goal.json').goal===goal,'Recorded goal mismatch')
      const rows = name => readFileSync(join(root,name),'utf8').trim().split('\n').map(JSON.parse)
      const events = rows('events.jsonl')
      if (steer) {
        const guide = events.findLast(e=>e.type==='guide')
        check(record.sends===2 && record.focused && guide?.seq===1 && guide.revision>0 && guide.revise && guide.view==='terminal' &&
          guide.member==='agy' && events.filter(e=>e.type==='steer').length===1, 'Could not verify the update and terminal focus in the original chat')
        record.reconciliation = verifyAdjustment(config,goal,rows('work.jsonl'),record)
      } else {
        check(record.sends===1 && !events.some(e=>e.type==='steer' || e.type==='guide') && record.live.codex && record.live.agy,
          config.native ? 'Could not verify autonomous work and both assignment summaries' : 'Could not verify autonomous work and both real terminals')
      }
      mark('Checking delivery and the adjacent chat')
      await verifyVisible(page,card,sessionId,config,record)
    }
    check(!record.consoleErrors && !record.pageErrors,'Desktop reported a console or page error')
    record.ok=true
    return record
  } catch(error) {
    record.ok=false
    record.failedStage=stage
    clearTimeout(timer)
    timer=setTimeout(()=>pipe?.close(),1800)
    if (browser?.isConnected() && page && appURL(page.url())) {
      record.diagnostic=await page.evaluate(()=>({
        guide:document.querySelector('[data-desktop-onboarding]')?.getAttribute('data-desktop-onboarding'),
        chats:document.querySelectorAll('[data-conversation-session]').length,
        editors:document.querySelectorAll('[data-composer-input]').length,
        team:document.querySelector('section[aria-label="Team task"]')?.getAttribute('data-state'),
        flows:Array.from(document.querySelectorAll('[data-chat-flow-kind]'),node=>node.getAttribute('data-chat-flow-kind')).slice(-10)
      })).catch(()=>undefined)
    }
    throw Error(stage+' failed. '+String(error.message).split('\n')[0].slice(0,140))
  } finally {
    clearTimeout(timer)
    await closeDesktop(browser,child,pipe)
    writeFileSync(join(root,'observation.json'),JSON.stringify(record,null,2)+'\n',{mode:0o600})
  }
}
