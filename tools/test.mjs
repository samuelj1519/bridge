import {existsSync, mkdtempSync, readdirSync, rmSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

const root = new URL('../', import.meta.url)
const desktop = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
const suites = ['team', 'dsh', 'checks', 'checks/team-dock', 'tools']
const files = suites.flatMap(dir => readdirSync(new URL(dir, root))
  .filter(file => /\.test\.[cm]?js$/.test(file))
  .map(file => join(dir, file)))
const tests = files.filter(file => {
  if (file !== 'team/models-dsh.test.mjs' || existsSync(desktop)) return true
  console.warn('Skipping the DSH model preference suite. It needs the packaged DSH runtime.')
  return false
})

const base = process.platform === 'darwin' ? '/private/tmp' : tmpdir()
const home = mkdtempSync(join(base, 'bridge-tests-'))
try {
  const env = {
    HOME: home, TMPDIR: home, CFFIXED_USER_HOME: home,
    PATH: process.env.PATH, LANG: 'en_US.UTF-8', SHELL: '/bin/sh',
  }
  for (const name of ['BRIDGE_TEST_HC', 'BRIDGE_TEST_SANDBOX', 'BRIDGE_PLAYWRIGHT', 'BRIDGE_CHROMIUM']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=3', ...tests], {
    cwd: root, stdio: 'inherit', env
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  rmSync(home, {recursive: true, force: true})
}
