import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

// detached establishes a fresh POSIX process group with the child's PID as its ID.
// Signal it only while we own the child or as part of handling its exit.
export function runChild({ bin, args = [], cwd, env, input, signal, limit, stdout, stderr, allowEpipe }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const child = spawn(bin, args, { cwd, env, stdio: 'pipe', detached: true })
    const group = child.pid > 1 ? -child.pid : undefined
    let bytes = 0
    let failure
    let stopped = false
    let sent = false

    function stop() {
      if (!group || stopped) return
      stopped = true
      try {
        sent = process.kill(group, 'SIGKILL')
      } catch (error) {
        if (error.code !== 'ESRCH') failure = error
      }
    }

    function fail(error) {
      failure ??= error
      stop()
      for (const stream of child.stdio) stream?.destroy()
    }

    function abort() { fail(signal.reason) }
    function consume(handler) {
      return chunk => {
        if (failure) return
        try {
          bytes += chunk.length
          if (bytes > limit) throw Error('child output limit exceeded')
          handler?.(chunk)
        } catch (error) { fail(error) }
      }
    }

    process.once('exit', stop)
    signal.addEventListener('abort', abort, { once: true })
    child.once('error', () => fail(Error('child launch failed')))
    for (const stream of child.stdio) {
      stream?.on('error', error => {
        if (stream === child.stdin && allowEpipe && error.code === 'EPIPE') return
        fail(Error('child pipe failed'))
      })
    }
    child.stderr.on('data', consume(stderr))
    child.stdout.on('data', consume(stdout))
    child.once('exit', () => {
      // A wrapper may exit while a descendant still owns the pipes.
      stop()
      if (sent && !failure) fail(Error('child left running processes'))
    })
    child.once('close', async code => {
      signal.removeEventListener('abort', abort)
      process.removeListener('exit', stop)
      try {
        if (sent) await waitForExit(group)
        if (failure) throw failure
        signal.throwIfAborted()
        resolve(code)
      } catch (error) { reject(error) }
    })
    child.stdin.end(input)
  })
}

async function waitForExit(group) {
  for (let i = 0; i < 100; i++) {
    try { process.kill(group, 0) } catch (error) {
      if (error.code === 'ESRCH') return
      // macOS can report EPERM briefly while the killed group is being reaped.
      if (error.code !== 'EPERM') throw error
    }
    await delay(10)
  }
  throw Error('process group did not exit')
}
