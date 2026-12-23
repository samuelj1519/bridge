import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtempSync, mkdirSync, writeFileSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

test('the receipt helper rejects mismatched paths, reviewers, versions, bytes and cancellation', t => {
  const root = mkdtempSync(join(tmpdir(), 'receipt-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  mkdirSync(join(root, 'terminal'))
  const artifact = join(root, 'delivery.txt')
  const text = 'An example with a final LF.\n'
  for (const file of ['delivery.txt', 'v2.txt']) writeFileSync(join(root, file), text)
  const verified = {
    version:2, author:'agy', reviewer:'codex', sha256:createHash('sha256').update(text).digest('hex'),
    checks:['agy','codex'].map(member => ({member, version:2, ok:true}))
  }
  function verify(changes, path = artifact) {
    writeFileSync(join(root, 'terminal/complete.json'), JSON.stringify({artifact:path, verified:{...verified, ...changes}}))
    const result = spawnSync(process.execPath, [join(import.meta.dirname,'receipt.mjs'), root], {encoding:'utf8'})
    if (result.error) throw result.error
    return result
  }
  const result = verify({})
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).version, 2)
  assert.match(verify({}, join(root, 'v2.txt')).stderr, /path/)
  for (const change of [{reviewer:'agy'}, {version:1}, {checks:verified.checks.slice(0,1)}]) {
    assert.match(verify(change).stderr, /same-version/)
  }
  writeFileSync(artifact, text.trimEnd())
  assert.match(verify({}).stderr, /do not match/)
  writeFileSync(artifact, text)
  writeFileSync(join(root, 'terminal/cancelled'), '{}')
  assert.match(verify({}).stderr, /unambiguous/)
})
