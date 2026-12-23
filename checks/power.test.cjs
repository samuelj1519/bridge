const { test } = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { join } = require('node:path')

function trial(mode, clocks, counts) {
  const run = spawnSync('/usr/bin/python3', ['-IB', '-c', `
import json, runpy, sys
power = runpy.run_path(sys.argv[1])
mode, clocks, counts = json.load(sys.stdin)
values = iter((key, x) for row in clocks for key, x in zip((8, 4, 8), row))
def clock(key):
    expected, value = next(values)
    assert key == expected
    return value
def stats():
    return power['parse_counts'](counts.pop(0))
sys.exit(power['monitor'](mode, lambda: power['stamp'](clock), stats, lambda delay: None))
`, join(__dirname, 'power.py')], { encoding: 'utf8', input: JSON.stringify([mode, clocks, counts]) })
  const lines = run.stdout.trim().split('\n').filter(Boolean).map(JSON.parse)
  return { status: run.status, armed: lines[0], power: lines[1], stderr: run.stderr }
}

const stats = (s, w, d = 2) => `Sleep Count: ${s}\nDark Wake Count: ${d}\nUser Wake Count: ${w}\n`
const baseline = stats(4, 1)
const awake = stats(5, 2, 3)
const second = 1e9
const start = [100, 150, 200]
const wake = [second + 100, 6 * second + 250, second + 200]
const deadline = [400 * second, 400 * second + 150, 400 * second + 100]

test('a new sleep and user wake can appear a poll after the five-second lower bound', () => {
  const later = wake.map(n => n + second)
  const run = trial('wake', [start, wake, later], [baseline, stats(5, 1, 3), awake])
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.armed.kind, 'armed')
  assert.equal(run.power.kind, 'power')
  assert.deepEqual(run.armed.before, run.power.before)
  assert.equal(run.power.after.userWake, 2)
  assert.equal(run.power.lowerNs, 5 * second)
  assert.equal(run.power.verified, true)
})

test('counters alone, a stopped process, a dark wake or an uncertain bracket cannot pass', () => {
  const limit = wake.map(n => n + 394 * second - 100)
  const uncertain = [limit[0], limit[1], limit[2] + 1]
  for (const [clocks, counts] of [
    [[deadline], awake],
    [[deadline], baseline],
    [[uncertain], awake],
    [[wake, limit], stats(5, 1, 3)],
    [[wake, limit], stats(4, 2)],
    [[wake.map(n => n + 400 * second)], awake],
  ]) {
    const run = trial('wake', [start, ...clocks], [baseline, counts, counts])
    assert.equal(run.status, 2, run.stderr)
    assert.equal(run.power.verified, false)
  }
})

test('idle confirms only unchanged counts and clocks, invalid stats fail closed', () => {
  const idle = start.map(n => n + 6 * second)
  const run = trial('idle', [start, idle], [baseline, baseline])
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.power.verified, true)
  assert.equal(run.power.slept, false)
  assert.equal(trial('idle', [start, idle], [baseline, awake]).status, 2)
  assert.equal(trial('idle', [start, wake], [baseline, baseline]).status, 2)
  for (const bad of ['Internal failure', baseline + 'Sleep Count: 9\n']) {
    const failed = trial('wake', [start], [bad])
    assert.equal(failed.status, 1)
    assert.equal(failed.armed, undefined)
  }
})
