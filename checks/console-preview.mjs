import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'

function preview() {
  const examples = [
    ['Write the export query', 'Output  SELECT id AS task_id FROM tasks\n    │ WHERE project = :project\n    │   AND state = :state\n    │ ORDER BY id ASC;'],
    ['Independently review version 2', 'Progress  Checking project, state and numeric sorting\nOutput  IDs are unique. Checking start pages.'],
    ['Check page boundaries', 'Output  Pages 1 and 4 both return 23 rows\n    │ Both contain the same IDs'],
    ['Check the required header', 'Output  Expected column name is task_id\n    │ Empty results retain the column name'],
    ['Check project isolation', 'Progress  Checking filters\nOutput  Project A returns only its own rows'],
    ['Test an empty result', 'Output  Project C has no records'],
    ['Verify export order', 'Progress  Checking whether 2 sorts before 10'],
    ['Check for missing rows', 'Output  Comparing each row with the source'],
  ]
  const slot = document.querySelector('#sample')
  const size = document.querySelector('#count')
  const dock = document.querySelector('#dock')
  const pause = document.querySelector('#pause')
  let running = true, step = 0, panel
  function paint() {
    const now = Date.now()
    const members = examples.slice(0, Number(size.value)).map(([task, output], i) => {
      const kind = i % 2 ? 'agy' : 'codex'
      const id = i < 2 ? kind : kind + (i + 1)
      const state = i === 5 ? 'stale' : i === 1 || i === 4 || i > 5 ? 'live' : 'finished'
      const text = 'Start  ' + (kind === 'codex' ? 'Codex CLI' : 'agy') + '\nTask  ' + task + '\n' + output +
        (state === 'live' ? '\nProgress  Reviewed ' + (1 + ((step + i) % 20)) + ' sample groups' : state === 'finished' ? '\nDone  CLI reply received' : '')
      const job = {op:i === 0 ? 'author' : i === 1 ? 'review' : 'consult', version:i === 0 ? 1 : 2,
        address:'t'+(i+2), task, state, text, sampledAt:state==='live'? now : started-10000, truncated:false}
      if (i === 0) job.check = {version:2, ok:true, output:'All 5 filter combinations and 4 start pages passed'}
      return {id,kind,jobs:i ? [job] : [{...job,address:'t1', version:0, task:'Check the first draft', text:'Output  SELECT id FROM tasks',
        check:{version:1,ok:false,output:'The downstream system requires a column named task_id'}},job]}
    })
    panel.update({state:'running',canSteer:true,sourceName:'export.sql',members,updatedAt:now,version:2,selfPassed:true,reviewPassed:false})
  }
  function start() {
    panel?.dispose()
    const root = document.createElement('div')
    slot.replaceChildren(root)
    slot.classList.toggle('compact', dock.checked)
    panel = window.mountBridgeConsole(root,dock.checked)
    paint()
  }
  const started = Date.now()
  size.onchange = dock.onchange = start
  pause.onclick = () => {
    running = !running
    pause.textContent = running ? 'Pause demo' : 'Resume demo'
  }
  start()
  setInterval(() => { if (running) { step++; paint() } }, 1800)
}

const client = readFileSync(new URL('../team/desktop/client.js', import.meta.url), 'utf8')
const page = `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Work console · Layout preview</title>
<style>
html{color-scheme:light dark}body{font:14px system-ui;margin:0}
nav{display:flex;align-items:center;justify-content:center;gap:10px 20px;flex-wrap:wrap;padding:10px 16px}
nav select,nav button{font:inherit;min-height:32px;padding:0 10px;border:1px solid #8293a7;border-radius:8px;cursor:pointer}
nav label{display:flex;align-items:center;gap:6px}
.compact{max-width:680px;margin:4vh auto;border:1px solid #8193a855;border-radius:14px;padding:12px}
</style>
<nav aria-label="Change layout"><strong>Layout preview · Synthetic data</strong>
<label>Team size<select id="count">${[2,3,4,5,6,7,8].map(n=>'<option '+(n===5?'selected':'')+' value="'+n+'">'+n+' members</option>').join('')}</select></label>
<label><input type="checkbox" id="dock">Preview in DSH</label><button id="pause">Pause demo</button></nav>
<main id="sample"></main>
<script>${client}\n;(${preview.toString()})()</script></html>`
const file = join(mkdtempSync(join(tmpdir(),'bridge-preview-')),'console.html')
writeFileSync(file, page, {flag:'wx',mode:0o600})
console.log(pathToFileURL(file).href)
