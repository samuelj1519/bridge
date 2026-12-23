import {existsSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {readBoard} from './board.mjs'
import {outcome} from './desktop-outcome.mjs'

export function openPage(config) {
  const {root} = config
  const path = name => join(root, name)
  let previous, written = 0
  function update() {
    try {
      const result = outcome(root)
      const state = result?.complete ? 'complete' : result?.message ? 'failed' :
        existsSync(path('work.jsonl')) ? 'running' : 'ready'
      const message = result?.message ?? {
        complete: 'Delivered. See the file in the original Codex chat.', running: 'Led by Codex Desktop',
        ready: 'Send this link and your goal together in a new Codex chat.',
      }[state]
      const board = readBoard(config, {state, message})
      const now = Date.now()
      const current = JSON.stringify(board).replaceAll('<', '\\u003c')
      if (previous === current && now - written < 1000) return
      writeFileSync(path('.frame'), 'window.bridgeFrame={"at":'+now+',"board":'+current+'}\n', {mode: 0o600})
      renameSync(path('.frame'), path('frame.js'))
      previous = current
      written = now
    } catch {
      // The page detects interruptions by timestamp. Observer write failures must not affect assignments.
    }
  }
  try {
    for (const [name, file] of [['console.html','console.html'], ['console.js','desktop/client.js'], ['watch.js','watch.js']]) {
      writeFileSync(path(name), readFileSync(new URL(file, import.meta.url)), {flag:'wx', mode:0o600})
    }
    update()
    const timer = setInterval(update, 220).unref()
    return {
      url: pathToFileURL(path('console.html')).href,
      finish() { clearInterval(timer); update() },
    }
  } catch {
    return null
  }
}
