'use strict'
const root = document.getElementById('board')
root.replaceChildren()
const consoleView = window.mountBridgeConsole(root)

// Classic scripts can read sibling files from a local page without starting a server.
function refresh() {
  const script = document.createElement('script')
  script.src = './frame.js?t=' + Date.now()
  script.onload = script.onerror = () => {
    script.remove()
    const frame = window.bridgeFrame
    window.bridgeFrame = null
    const done = ['failed', 'complete'].includes(frame?.board?.state)
    const fresh = done || Date.now() - frame?.at < 3000
    consoleView.update(fresh ? frame.board : null)
    if (!done) setTimeout(refresh, fresh ? 220 : 900)
  }
  document.head.append(script)
}
refresh()
