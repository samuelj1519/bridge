import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'

const file = name => join(import.meta.dirname, 'examples', name)
function check(name, input, status) {
  const result = spawnSync(file(name), [], {
    input, encoding:'utf8', timeout:5000, env:{PATH:'/usr/bin:/bin', LANG:'en_US.UTF-8'}
  })
  assert.ifError(result.error)
  assert.equal(result.status, status, result.stdout + result.stderr)
  assert.doesNotMatch(result.stderr, /Traceback/)
  return status === 0 ? result.stdout : result.stderr
}

test('CSV matches deduplicated open IDs across all pages, rejects malformed and equal-length wrong data', () => {
  const rows = JSON.parse(readFileSync(file('tasks.json'), 'utf8')).pages.flat()
  const ids = [...new Set(rows.filter(([,state]) => state === 'open').map(([id]) => id))].sort((a,b) => a-b)
  assert.equal(ids.length, 23)
  const csv = ['id', ...ids].join('\n')
  assert.match(check('check-csv', csv + '\n', 0), /23/)
  check('check-csv', csv.replaceAll('\n', '\r\n'), 0)
  assert.match(check('check-csv', csv.replace(/111$/, '"111'), 1), /quotes/)
  check('check-csv', csv.replace('\n', '\u2028'), 1)
  check('check-csv', csv.replace(/111$/, '93'), 1)
  check('check-csv', csv.replace('1\n4\n', '4\n1\n'), 1)
})

const filtered = 'SELECT id AS task_id FROM tasks WHERE project = :project AND state = :state'
const ordered = filtered + ' ORDER BY id'

test('export SQL must match the independent header, numeric order and all filtered IDs on every page', () => {
  assert.match(check('check-query', ordered + ';', 0), /5 filters × 4 starting pages/)
  assert.match(check('check-query', readFileSync(file('export.sql'), 'utf8'), 1), /got 10 rows/)
  assert.match(check('check-query', ordered.replace(' AS task_id', ''), 1), /task_id/)
  assert.match(check('check-query', filtered, 1), /numeric order/)
  assert.match(check('check-query', ordered + ' LIMIT 23', 1), /D\/open.*37 rows.*got 23 rows/)
  assert.match(check('check-query', ordered + ' LIMIT -1 OFFSET :offset', 1), /page 2.*got 13 rows/)
  assert.match(check('check-query', ordered + ' LIMIT -1 OFFSET (:offset = 30)', 1), /page 4/)
  check('check-query', ordered.replace(' AND state = :state', ''), 1)
})

test('export checker rejects writes and extra statements', () => {
  check('check-query', 'DELETE FROM tasks', 1)
  check('check-query', ordered + '; SELECT 1;', 1)
})

test('synthetic delivery traces bind the two expected artifacts to their exact inputs and checkers', () => {
  const evidence = name => join(import.meta.dirname, 'examples/expected', name)
  const sha = name => createHash('sha256').update(readFileSync(name)).digest('hex')
  const {runs} = JSON.parse(readFileSync(evidence('runs.json'), 'utf8'))
  const current = runs.filter(run => run.sample === 'shared-input')
  assert.deepEqual(current.map(run => run.artifact).sort(), ['export.sql','tasks.csv'])
  for (const run of current) {
    const sql = run.artifact === 'export.sql'
    assert.equal(run.checker,sql ? 'check-query' : 'check-csv')
    assert.equal(run.source,sql ? 'export.sql' : 'tasks.json')
    assert.equal(sha(file(run.source)), run.sourceSha256)
    assert.equal(sha(file(run.checker)), run.checkerSha256)
    assert.equal(sha(evidence(run.artifact)), run.sha256)
    assert.deepEqual(run.inputs, ['user','runtime-context'])
    assert.equal(run.turn, 'completed')
    const [author, review, delivery] = run.steps.slice(-3)
    assert.deepEqual([author.op,review.op,delivery.op], ['author','review','deliver'])
    assert.notEqual(author.member,review.member)
    assert.ok([author,review,delivery].every(s => s.ok && s.versionAfter === delivery.versionAfter))
    assert.equal(review.versionBefore,author.versionAfter)
    if (sql) {
      const failed=run.steps[0]
      assert.equal(failed.ok,false)
      assert.match(failed.check,/task_id/)
      assert.equal(author.member,failed.member)
      assert.ok(author.resumed && author.versionAfter > failed.versionAfter)
    }
    check(run.checker, readFileSync(evidence(run.artifact)), 0)
  }
})

test('Check both word orders and mixed formats, rejecting omissions, duplicates, mismatches and extra text',()=>{
  const result=spawnSync('/usr/bin/python3',['-IB',file('verify-counts.py')],{encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  assert.match(result.stdout,/92 incorrect samples rejected/)
})

test('Independent data catches missing IDs even when all 20 positive-ID cases pass',()=>{
  const bad=filtered+' AND id > 0 ORDER BY id'
  for(const [text,expected] of [[ordered,0],[bad,1]]) {
    check('check-query',text,0)
    const probe=spawnSync('/usr/bin/python3',['-IB',file('verify-export.py')],{input:text,encoding:'utf8'})
    assert.equal(probe.status,expected,probe.stderr)
    assert.match(probe.stdout,expected ? /bad_rows=[1-9]/ : /bad_rows=0/)
  }
})

test('Rename only the column and reject extra line breaks or filter changes',()=>{
  const source=readFileSync(file('column.sql'),'utf8')
  const good=source.replace('SELECT id','SELECT id AS task_id')
  check('check-column',good,0)
  for(const bad of [source,good+'\n',good.replace(':project',':other')]) check('check-column',bad,1)
})
