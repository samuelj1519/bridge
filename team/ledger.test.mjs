import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkArtifact, pin } from './host.mjs'

const file = name => join(import.meta.dirname, 'examples', name)
const source = readFileSync(file('ledger.json'), 'utf8')
const title = 'order,platform,store\n'
const initial = title + 'A,1000,800\nB,0,\n'
const final = title + 'B,0,\n'

test('ledger cannot start a live desktop without the explicit switch', () => {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'check-desktop.mjs'), '--ledger'],
    { encoding: 'utf8', timeout: 4000 })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /requires both --live/)
  assert.doesNotMatch(result.stderr, /Run directory/)
})

test('a single structural checker permits both policies and rejects malformed rows', async () => {
  const checker = pin(file('check-ledger'))
  const check = text => checkArtifact(checker, text, new AbortController().signal)
  for (const text of [initial, final, final.replace('B,0,', '"B","0",""').replaceAll('\n','\r\n'), title+'B,0,0']) {
    assert.equal((await check(text)).ok, true)
  }
  for (const text of [title+'B,0', title+'B,0,\nB,0,', title+'B,0,\nA,0,', final.replace('0','0 USD'),
    title+'B,0,"',title+'B,0,missing',final.replace('store','seller')]) {
    assert.equal((await check(text)).ok, false)
  }
})

test('independent reconciliation rejects the wrong policy, duplicate counts, zero-filled gaps and unresolved conflicts', async () => {
  const { verifyLedger } = await import('./examples/verify-ledger.mjs')
  assert.deepEqual(verifyLedger(source, initial, false), [['A',1000,800],['B',0,null]])
  assert.deepEqual(verifyLedger(source, final, true), [['B',0,null]])
  assert.deepEqual(verifyLedger(source, final.replace('B,0,', '"B","0",""').replaceAll('\n','\r\n'), true), [['B',0,null]])
  assert.throws(() => verifyLedger(source, final, false), /posted entries only/)
  assert.throws(() => verifyLedger(source, initial.replace('1000','2000'), false), /posted entries only/)
  for (const wrong of [initial,title,final+'C,900,900',final.replace('B,0,','B,0,0'),title+'B,,']) {
    assert.throws(() => verifyLedger(source, wrong, true), /pending refunds/)
  }
  const conflicting = JSON.parse(source)
  conflicting.platformEntries[1].amount = 900
  assert.throws(() => verifyLedger(JSON.stringify(conflicting), final, true), /Conflicting entries for ID.*P1/)
})
