import {execFileSync} from 'node:child_process'
import {homedir,userInfo} from 'node:os'
import {isAbsolute,join,resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {createRequire} from 'node:module'
import {accessSync,constants,readFileSync,statSync,mkdtempSync,mkdirSync} from 'node:fs'
import {confirm,pin} from './host.mjs'
import {unsafe} from './native/terminal.mjs'
import {agyNativeVersions,modelChoices} from './models.mjs'

const app = '/Applications/DeepSeek Harness.app/Contents'
function installed(name,versions) {
  let found
  for (const dir of process.env.PATH.split(':').filter(isAbsolute)) {
    const file=join(dir,name)
    try { accessSync(file,constants.X_OK) } catch { continue }
    found = file
    break
  }
  if (!found) throw Error('Cannot find '+name)
  if (found.includes('/mise/shims/')) {
    found=execFileSync('mise',['which',name],{encoding:'utf8',timeout:5000}).trim()
  }
  const bin=pin(found)
  const version=execFileSync(bin.path,['--version'],{encoding:'utf8',timeout:10000}).trim()
  if (!versions.includes(version)) throw Error('Unsupported version of '+name+' '+version)
  confirm(bin)
  return {...bin,version}
}

export function prepare(values, {codexDesktop=false}={}) {
  const info=statSync(values.source)
  if (!info.isFile() || info.size>32768) throw Error('Expected a plain text file of at most 32 KiB')
  const input=pin(resolve(values.source),false)
  const source=new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(input.path))
  confirm(input)
  if (!source.trim() || source.includes('\0')) throw Error('Provide nonempty UTF-8 text')
  if (values.native && unsafe.test(source)) throw Error('Native terminals require LF line endings. Please convert CRLF and remove control characters.')
  const kinds=values.members.split(',')
  if (!kinds.includes('codex') || !kinds.includes('agy') || kinds.length>5 ||
      kinds.some(k=>!['codex','agy'].includes(k))) throw Error('Choose 2 to 5 workers including codex and agy')
  const members={}
  for (const [idx,kind] of kinds.entries()) members[Object.hasOwn(members,kind)?kind+(idx+1):kind]=kind
  process.umask(0o077)
  const checker=pin(values.check)
  const bins={node:pin(process.execPath),hc:installed('hc',['hc 0.1.23']),
    codex:installed('codex',['codex-cli 0.179.0']),agy:installed('agy',['1.6.1',...agyNativeVersions])}
  if (values.native) {
    const require = createRequire(new URL('./native/package.json',import.meta.url))
    const locked = require('./package.json').dependencies.ws
    try {
      if (require('./node_modules/ws/package.json').version !== locked ||
          require.resolve('ws') !== require.resolve('./node_modules/ws')) throw Error()
    } catch {
      throw Error('From the repository root, run npm ci --prefix team/native --ignore-scripts --no-audit --no-fund')
    }
    if (kinds.join(',')!=='codex,agy' || !agyNativeVersions.includes(bins.agy.version))
      throw Error('Native mode requires Codex and agy 1.6.2 or 1.6.3. Omit --native for process mode.')
    const bundle='/Applications/Herdr.app/Contents'
    bins.herdr=pin(join(bundle,'MacOS/Herdr'))
    const version=execFileSync('/usr/libexec/PlistBuddy',['-c','Print CFBundleShortVersionString',join(bundle,'Info.plist')],
      {encoding:'utf8',timeout:3000}).trim()
    if (version!=='0.1.21') throw Error('Native mode requires Herdr 0.1.21. Omit --native for process mode.')
    console.error('Native terminals use private empty directories. Herdr may display your account and source. Do not type in the worker terminals.')
  }
  const root=mkdtempSync('/private/tmp/bridge-team-')
  console.error('Run directory',root)
  const home=homedir()
  const config={workId:randomUUID(),root,home,user:userInfo().username,bins,members,checker,
    goal:values.goal,source,expires:Date.now()+600000}
  if (values.native) config.native=true
  if (values.compact) config.compact=true
  if (codexDesktop) config.input=input
  else {
    bins.dsh=pin(join(app,'Resources/runtime/cli/bin/dsh'))
    bins.desktop=pin(join(app,'MacOS/DeepSeek Harness'))
    bins.bundle=pin(join(app,'Resources/app.asar'),false)
    bins.dsh.version=execFileSync(confirm(bins.dsh),['--version'],{encoding:'utf8',timeout:5000,
      stdio:['ignore','pipe','pipe'],env:{HOME:root,DSH_HOME:root,PATH:'/bin:/usr/bin'}}).trim()
    if (bins.dsh.version!=='0.3.0-rc.4') throw Error('Unsupported DSH version '+bins.dsh.version)
    config.login=process.env.DSH_HOME || join(home,'.dsh')
    if (!isAbsolute(config.login)) throw Error('DSH_HOME must be an absolute path')
  }
  config.models=modelChoices({home,login:values.goal?undefined:config.login,profile:'desktop',
    preferences:process.env.BRIDGE_MODEL_PREFERENCES})
  console.error('Requested models (actual usage may differ)',JSON.stringify(config.models))
  for (const dir of ['leader','jobs','members',...Object.keys(members).map(m=>'members/'+m)]) mkdirSync(join(root,dir))
  return config
}
