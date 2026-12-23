// UI automation accepts only the packaged synthetic examples.
import {join} from 'node:path'
import {parseArgs} from 'node:util'
import {runDesktop} from './desktop.mjs'
import {observe} from './desktop-observer.mjs'
import {ledgerGoal} from './examples/verify-ledger.mjs'

const {values} = parseArgs({options:{live:{type:'boolean'},steer:{type:'boolean'},ledger:{type:'boolean'},compact:{type:'boolean'},native:{type:'boolean'}}})
const {ledger} = values
const steer = ledger || values.steer
if (steer && !values.live) throw Error('Steering requires both --live and either --steer or --ledger')
const example = join(import.meta.dirname,'examples')
const prepareOnly = !values.live
const goal = ledger ? ledgerGoal : 'Fix the task list CSV export query. Keep the original project and state parameters. From any page, export every matching task exactly once in ascending numeric ID order. Keep the header compatible with downstream tools.'
const source = join(example,ledger ? 'ledger.json' : 'export.sql')
const check = join(example,ledger ? 'check-ledger' : 'check-query')
try {
  await runDesktop({source,check,prepareOnly,compact:values.compact,native:values.native},
    options=>observe({...options,goal,prepareOnly,steer,ledger}))
} catch (error) {
  console.error('Automated verification failed',error.message)
  process.exitCode=1
}
