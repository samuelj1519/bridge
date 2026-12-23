import {existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'

export const reasons = Object.freeze({
  login:'Could not verify the DSH login. In the original client, confirm you are signed in, then restart the dedicated desktop.',
  expired:'This run timed out. Check that the task fits the time limit, then restart the dedicated desktop.',
  receipt:'Delivery verification failed. Check the file and acceptance program, then restart the dedicated desktop.',
  hc:'Could not verify a clean hc exit. Confirm the team has stopped, then restart the dedicated desktop.',
  metadata:'Your usual settings changed or could not be verified. Check your settings and login, then restart the dedicated desktop.',
  stopped:'Run stopped. Review the work completed so far, then restart the dedicated desktop.',
  offline:'Dedicated desktop closed. Confirm the team has stopped, then restart the dedicated desktop.',
  observer:'Automated observation stopped. Check the run log, then restart the dedicated desktop.',
})

export function cancellationPath({root, desktop}) {
  return desktop ? join(root, 'terminal', 'cancelled') : join(root, 'cancelled')
}

export function outcome(root) {
  const dir = join(root, 'terminal')
  const read = name => JSON.parse(readFileSync(join(dir, name), 'utf8'))
  if (existsSync(join(dir, 'cancelled'))) {
    const {message} = read('cancelled')
    return {message: message || 'Run stopped'}
  }
  if (existsSync(join(dir, 'complete.json'))) return {complete: read('complete.json')}
  return null
}

// On macOS a rename cannot replace a nonempty directory. Publish the entire
// decision in one operation, even when the launcher and host finish together.
export function settle(root, value) {
  const chosen = outcome(root)
  if (chosen) return chosen
  const draft = mkdtempSync(join(root, '.ending-'))
  try {
    const name = value.complete ? 'complete.json' : 'cancelled'
    writeFileSync(join(draft, name), JSON.stringify(value.complete ?? value), {mode:0o600, flag:'wx'})
    renameSync(draft, join(root, 'terminal'))
    return value
  } catch (error) {
    rmSync(draft, {recursive:true, force:true})
    if (error.code === 'EEXIST' || error.code === 'ENOTEMPTY') {
      const winner = outcome(root)
      if (winner) return winner
    }
    throw error
  }
}
