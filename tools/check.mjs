import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {existsSync, readFileSync, readdirSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = file => readFileSync(join(root, file), 'utf8')
const json = file => JSON.parse(read(file))
const {version, license} = json('package.json')
assert.equal(license, 'MIT')
assert.ok(read('CHANGELOG.md').includes('## ' + version))
for (const dir of ['team/desktop', 'team/native', 'checks/team-dock', 'dsh']) {
  assert.equal(json(dir + '/package.json').version, version, dir)
}
const lock = json('team/native/package-lock.json')
assert.equal(lock.version, version)
assert.equal(lock.packages[''].version, version)
assert.equal(lock.packages['node_modules/ws'].version, json('team/native/package.json').dependencies.ws)

for (const dir of ['', 'docs', '.github']) {
  for (const file of readdirSync(join(root, dir)).filter(name => name.endsWith('.md'))) {
    const path = join(dir, file)
    for (const [, target] of read(path).matchAll(/\]\(([^\s)]+)\)/g)) {
      if (/^(?:https?:|#|mailto:)/.test(target)) continue
      const dest = resolve(root, dirname(path), target.split('#')[0])
      assert.ok(dest.startsWith(root) && existsSync(dest), 'Broken link in ' + path + ' to ' + target)
    }
  }
}

function probe(command, args, status, input) {
  const result = spawnSync(command, args, {cwd: root, input, encoding: 'utf8', timeout: 15000})
  if (result.error) throw result.error
  assert.equal(result.status, status, [command, ...args, result.stderr].join(' '))
  return result.stdout
}

for (const entry of ['codex-desktop', 'desktop', 'run']) {
  const help = probe(process.execPath, ['team/' + entry + '.mjs', '--help'], 0)
  assert.match(help, /--source.*--check/)
}
const checker = 'team/examples/check-query'
const expected = read('team/examples/expected/export.sql')
probe(checker, [], 1, read('team/examples/export.sql'))
probe(checker, [], 0, expected)
probe('team/examples/check-csv', [], 0, read('team/examples/expected/tasks.csv'))
const extra = probe('/usr/bin/python3', ['-IB', 'team/examples/verify-export.py'], 0, expected)
assert.match(extra, /cases=30 bad_headers=0 bad_rows=0/)
console.log('Bridge ' + version + ' passed package, link, CLI and offline example checks.')
console.log(extra.trim())

if (process.argv.includes('--full')) {
  const results = probe(process.execPath, ['--test', '--test-concurrency=2',
    'team/work.test.mjs', 'team/host.test.mjs', 'team/cli.test.mjs',
    'team/revision.test.mjs', 'tools/receipt.test.mjs'], 0)
  console.log(results.trim().split('\n').slice(-8).join('\n'))
}
