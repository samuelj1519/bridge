import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,mkdirSync,readFileSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {agyOptions,modelChoices,workerPolicy} from './models.mjs'

function fixture(t) {
  const home = mkdtempSync('/private/tmp/bridge-options-')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const login = join(home,'.dsh')
  const codex = join(home,'.codex/config.toml')
  const agy = join(home,'.gemini/antigravity-cli/settings.json')
  const desktop = join(login,'profiles/desktop/cordis.patch.yml')
  const preferences = join(home,'selection.json')
  for (const path of [codex,agy,desktop]) mkdirSync(dirname(path),{recursive:true})
  const resolve = (override, profile='desktop') => {
    if (override) writeFileSync(preferences,JSON.stringify(override))
    return modelChoices({home,login,profile,preferences:override && preferences})
  }
  return {home,login,codex,agy,desktop,preferences,resolve}
}

const desktopRuntime = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
for (const withPatch of [false, true]) test('Client preferences stay separate ' +
  (withPatch ? 'with a DSH desktop patch' : 'without a DSH desktop patch'), {
  skip: withPatch && !existsSync(desktopRuntime) && 'Requires the packaged DSH runtime'
}, t=>{
  const {codex,agy,desktop,resolve} = fixture(t)
  const inputs = [
    [codex,'model = "gpt-test" # user\nmodel_reasoning_effort = "ultra"\n[profiles.other]\nmodel="unrelated"\n[plugins.other]\nenabled=true'],
    [agy,JSON.stringify({model:'Orchestrator (Neon)',useG1Credits:true,permissions:{allow:['Bash']},plugins:['other']})],
  ]
  if (withPatch) inputs.push([desktop,'- id: agent-default-model\n  config:\n    provider: deepseek-account\n    model: deepseek-v4-pro\n    reasoningEffort: high\n- id: other\n  config:\n    model: unrelated\n'])
  for (const [path, content] of inputs) writeFileSync(path,content)
  const picks=resolve()
  assert.deepEqual(picks,{
    codex:{model:'gpt-test',effort:'ultra',source:'preference'},
    agy:{model:'Orchestrator (Neon)',source:'preference'},
    dsh:withPatch ? {model:'deepseek-v4-pro',effort:'high',source:'preference'} : {model:'deepseek-flash',source:'isolated'}
  })
  assert.equal(agyOptions(picks.agy).settings.useG1Credits,false)
  assert.equal(resolve(null,'headless').dsh.source,'isolated')
  assert.deepEqual(resolve({codex:{effort:'low'},agy:{model:'gemini-4-neon-low'},dsh:{model:'deepseek-flash',required:true}}),{
    codex:{effort:'low',source:'request'},agy:{model:'gemini-4-neon-low',source:'request'},
    dsh:{model:'deepseek-flash',source:'request'}
  })
  for (const [path, content] of inputs) assert.equal(readFileSync(path,'utf8'),content)
})

test('Unavailable preferences, unverifiable required models and unauthorized options cannot trigger silent fallback', t=>{
  const {home,login,codex,agy,desktop,resolve} = fixture(t)
  assert.deepEqual(resolve(),{codex:{source:'isolated'},agy:{source:'isolated'},dsh:{source:'isolated',model:'deepseek-flash'}})
  assert.equal(Object.hasOwn(modelChoices({home}),'dsh'),false)
  for (const override of [
    {codex:{model:'demo',required:true}}, {agy:{model:'demo',required:true}},
    {dsh:{model:'external'}}, {agy:{model:'--plugin'}}, {other:{effort:'high'}},
    {codex:{model:'demo',tools:['exec']}}, {agy:{model:'gemini-api://remote'}},
    {dsh:{model:'deepseek-flash',provider:'anything'}}, {codex:{effort:'low"\nprovider='}}
  ]) assert.throws(()=>resolve(override))
  assert.throws(()=>resolve({dsh:{model:'deepseek-v4-pro',required:true}},'headless'),/No assignment sent/)
  assert.throws(()=>modelChoices({home,login,profile:'desktop',preferences:join(home,'missing')}),/Could not verify/)
  writeFileSync(agy,JSON.stringify({modelProvider:'gemini',model:'demo'}))
  assert.throws(()=>resolve(),/provider/)
  writeFileSync(agy,'{}')
  writeFileSync(codex,'model_provider="other"')
  assert.throws(()=>resolve(),/provider/)
  writeFileSync(codex,'model="demo"\nmodel="second"')
  assert.throws(()=>resolve(),/format/)
  writeFileSync(codex,'')
  symlinkSync(agy,desktop)
  assert.throws(()=>resolve(),/Could not verify/)
})

test('Isolated processes cannot see local preferences, tools or plugins and leave original files intact', {skip:!process.env.BRIDGE_TEST_SANDBOX}, t=>{
  const {home,codex,agy,desktop} = fixture(t)
  const loaded = [codex,agy,join(home,'.gemini/config/hooks.json'),join(home,'.codex/hooks.json')]
  for (const path of [...loaded,desktop]) {
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,'fixture')
  }
  const {policy} = workerPolicy(home)
  const probe = `
    const fs = require('node:fs')
    const paths = process.argv.slice(1)
    if (fs.readFileSync(paths.pop(), 'utf8') !== 'fixture') process.exit(1)
    for (const path of paths) {
      try { fs.readFileSync(path); process.exit(2) } catch {}
      try { fs.writeFileSync(path,'changed'); process.exit(3) } catch {}
    }`
  const result=spawnSync('/usr/bin/sandbox-exec',['-p',policy,process.execPath,'-e',probe,...loaded,desktop],
    {cwd:home,encoding:'utf8',env:{HOME:home,PATH:'/usr/bin:/bin'}})
  assert.equal(result.status,0,result.stderr)
  for (const path of [...loaded,desktop]) assert.equal(readFileSync(path,'utf8'),'fixture')
})

test('Isolated workers cannot read or write the conversation archive and unrelated archive changes stay outside the run configuration', {skip:!process.env.BRIDGE_TEST_SANDBOX}, t=>{
  const {home,codex}=fixture(t)
  const archive=join(home,'.codex/archived_sessions')
  mkdirSync(archive)
  const file=join(archive,'old')
  writeFileSync(file,'existing')
  const {policy,files}=workerPolicy(home)
  const probe=`
    const fs=require('node:fs'), file=process.argv[1]
    for (const op of [()=>fs.readFileSync(file),()=>fs.writeFileSync(file,'change'),()=>fs.writeFileSync(file+'2','new')]) {
      try { op(); process.exit(1) } catch {}
    }`
  const result=spawnSync('/usr/bin/sandbox-exec',['-p',policy,process.execPath,'-e',probe,file],
    {cwd:home,encoding:'utf8',env:{HOME:home,PATH:'/usr/bin:/bin'}})
  assert.equal(result.status,0,result.stderr)
  assert.equal(readFileSync(file,'utf8'),'existing')
  assert.ok(files.includes(codex))
  assert.ok(!files.includes(archive))
})
