import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { modelChoices } from './models.mjs'
import { profile } from './desktop.mjs'

const id = 'agent-default-model'
const pro = { provider:'deepseek-account', model:'deepseek-v4-pro', reasoningEffort:'high' }
const flash = { provider:'deepseek-account', model:'deepseek-flash', reasoningEffort:'low' }
const patch = config => JSON.stringify([{id, config}])

function packagedModel(home, login) {
  const program = `
    const load = require('node:module').createRequire('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/package.json')
    const {readProfilePatches, composeEntries} = load('@deepseek-ai/dsh-app-boot')
    const home = process.env.DSH_HOME, dir = home + '/profiles/desktop'
    const layers = [{patches:[{insert:[{id:'agent-default-model', name:'@deepseek-ai/dsh-agent-default-model'}]}]}]
    const patches = readProfilePatches('dsh', {home,dir,patchPath:dir+'/cordis.patch.yml',overlayPaths:[]}, {layers})
    const {provider,model,reasoningEffort} = composeEntries([patches]).find(row => row.id === 'agent-default-model').config
    process.stdout.write(JSON.stringify({provider,model,reasoningEffort}))
  `
  return JSON.parse(execFileSync('/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', ['-e',program], {
    env:{ELECTRON_RUN_AS_NODE:'1', HOME:home, DSH_HOME:login, PATH:'/bin:/usr/bin', TMPDIR:home},
    cwd:home, timeout:10000, stdio:['ignore','pipe','pipe']
  }))
}

function launch(t, desktop, base) {
  const home = mkdtempSync('/private/tmp/bridge-model-')
  t.after(() => rmSync(home, {recursive:true, force:true}))
  const login = join(home, '.dsh')
  const dir = join(login, 'profiles/desktop')
  mkdirSync(dir, {recursive:true})
  const files = [[dir, desktop], [login, base]].filter(([, text]) => text !== undefined)
  for (const [dir, text] of files) writeFileSync(join(dir, 'cordis.patch.yml'), text)
  try {
    const models = modelChoices({home, login, profile:'desktop'})
    assert.equal(models.dsh.source, 'preference')
    const actual = profile({models}).find(row => row.id === id).config
    assert.deepEqual(actual, packagedModel(home,login))
    return actual
  } finally {
    for (const [dir, text] of files) assert.equal(readFileSync(join(dir, 'cordis.patch.yml'), 'utf8'), text)
  }
}

test('DSH rc.4 replaces the entire model configuration in desktop then HOME order', t => {
  assert.deepEqual(launch(t, patch(pro), patch(flash)), flash)
  assert.deepEqual(launch(t, patch(flash), patch(pro)), pro)
  const automatic = {provider:flash.provider, model:flash.model}
  assert.deepEqual(launch(t, patch(pro), patch(automatic)), automatic)
  assert.deepEqual(launch(t, patch(pro), '[{"id":"other","config":{"model":"other"}}]'), pro)
})

test('DSH accepts quotes and inline comments in one YAML layer and inherits only model fields including effort', t => {
  const text = `- id: agent-default-model
  config: # saved in Settings
    provider: deepseek-account
    "model": deepseek-v4-pro
    'reasoningEffort': high
    extra: ignored
- id: other
  config: { model: unrelated }
`
  assert.deepEqual(launch(t, text), pro)
  assert.deepEqual(launch(t, patch(flash), text), pro)
})

test('Unverified DSH settings stop work and reject cross-layer field merging and dynamic configuration', t => {
  for (const invalid of [
    patch({model:pro.model}), patch({provider:pro.provider}),
    patch({...pro, provider:'other'}), patch(null), 'invalid', '',
    '- id: agent-default-model\n  config: {provider: deepseek-account, model: !!js deepseek-flash}',
  ]) {
    assert.throws(() => launch(t, patch(flash), invalid), /model|provider|DSH/)
  }
})
