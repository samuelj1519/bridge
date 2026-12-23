import { terminalMatches } from './host.mjs'

const controls = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu

export function terminalLine(label, text) {
  const clean = text.replaceAll('\r\n', '\n').replaceAll('\t', '    ').replace(controls, '�').replaceAll('\n', '\n    │ ')
  return label + '  ' + clean + '\n'
}

export function observeScreen({ job, terminal, inspect, read, publish, signal }) {
  const { workId, token, id, member, address, pid, created } = job
  const identity = { workId, token, id, member, address, pid, created }
  let last = { sampledAt: 0, text: '', truncated: false }
  let running

  // hc read omits terminal IDs. Check the original instance and assignment before and after each read.
  async function check(deadline) {
    const now = await inspect(deadline)
    if (!terminalMatches(terminal, now) || now.screen !== 'exact' ||
        JSON.stringify(terminal.argv) !== JSON.stringify(now.argv) ||
        !['live', 'finished'].includes(now.state)) throw Error('Could not verify terminal frame')
    return now.state
  }

  function save(state) {
    try { publish({ ...identity, ...last, state }) } catch { /* Observation failures do not change assignment results. */ }
  }

  async function sample(final) {
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(500)])
      const state = await check(deadline)
      const frame = await read(deadline)
      const sampledAt = Date.now()
      await check(deadline)
      deadline.throwIfAborted()
      if ((final && state !== 'finished') || frame.how !== 'screen' ||
          frame.complete !== true || typeof frame.text !== 'string') throw Error('Incomplete frame')
      const text = frame.text.length <= 32768 ? frame.text : Array.from(frame.text).slice(-32768).join('')
      const truncated = text.length < frame.text.length || Boolean(text && !text.startsWith('Start  '))
      last = { sampledAt, text, truncated }
      save(state)
    } catch {
      save('stale')
    }
  }

  function tick() {
    if (!running) running = sample(false).finally(() => { running = undefined })
  }
  const timer = setInterval(tick, 200)
  tick()
  return async () => {
    clearInterval(timer)
    await running
    if (signal.aborted) save('stale')
    else await sample(true)
  }
}
