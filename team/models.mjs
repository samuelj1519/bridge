import { spawnSync } from 'node:child_process'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export const agyNativeVersions = ['1.6.2', '1.6.3']

function read(path, optional = true) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 1024 * 1024) throw Error()
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd))
  } catch (error) {
    if (optional && error.code === 'ENOENT') return
    throw Error('Could not verify the model preferences file. Check its path, format and permissions')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function json(text) {
  try { return JSON.parse(text) } catch { throw Error('Invalid JSON format in model preferences') }
}

function select(kind, model, effort, source = 'preference') {
  const name = kind === 'agy' && source === 'preference'
    ? /^[a-zA-Z0-9][a-zA-Z0-9_(). +:-]{0,126}$/ : /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$/
  if ((model !== undefined && (typeof model !== 'string' || !name.test(model))) ||
      (effort !== undefined && (typeof effort !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(effort))) ||
      (kind === 'dsh' && !['deepseek-flash', 'deepseek-v4-pro'].includes(model)) ||
      (kind === 'agy' && effort && !['none','low','medium','high','xhigh','max'].includes(effort))) {
    throw Error(kind + ' model or reasoning effort could not be verified')
  }
  return { source, ...(model && {model}), ...(effort && {effort}) }
}

function fallback(kind) {
  if (kind === 'dsh') return select(kind, 'deepseek-flash', undefined, 'isolated')
  return {source:'isolated'}
}

// Accept only simple top-level strings written by the CLI. Never execute config or inherit project settings, profiles, providers or tools.
function codexDefaults(home) {
  const text = read(join(home, '.codex/config.toml')) ?? ''
  const fields = new Map()
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break
    if (/^\s*(?:#|$)/.test(line)) continue
    if (line.includes('"""') || line.includes("'''")) throw Error('Could not verify the scope of a multiline Codex configuration')
    const key = line.match(/^\s*["']?(model|model_reasoning_effort|model_provider|profile)["']?\s*=/)?.[1]
    if (!key) continue
    const match = line.slice(line.indexOf('=')+1).match(/^\s*(["'])([a-zA-Z0-9_.-]+)\1\s*(?:#.*)?$/)
    if (!match || fields.has(key)) throw Error('Invalid Codex model preference format')
    fields.set(key, match[2])
  }
  if ((fields.get('model_provider') ?? 'openai') !== 'openai' || fields.has('profile')) {
    throw Error('Isolated runs cannot inherit a different Codex provider or profile')
  }
  return fields.size ? select('codex', fields.get('model'), fields.get('model_reasoning_effort')) : fallback('codex')
}

function agyDefaults(home) {
  const settings = json(read(join(home, '.gemini/antigravity-cli/settings.json')) || '{}')
  if (settings.modelProvider) throw Error('Isolated runs cannot inherit a different agy provider')
  if (!settings.model && !settings.effort) return fallback('agy')
  return select('agy', settings.model || undefined, settings.effort)
}

// Node cannot load app.asar directly. Send patches over stdin and parse only static data with the bundled Node runtime.
const parseDsh = `
  const load = require('node:module').createRequire('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/package.json')
  if (load('./desktop-runtime.json').release.version !== '0.3.0-rc.4') process.exit(1)
  const {parseDocument} = load('yaml')
  const id = 'agent-default-model'
  let selected
  function checkInsert(rows) {
    if (!Array.isArray(rows)) process.exit(1)
    for (const row of rows) {
      if (row.id === id) process.exit(1)
      if (row.group && Array.isArray(row.config)) checkInsert(row.config)
    }
  }
  for (const text of JSON.parse(require('node:fs').readFileSync(0,'utf8'))) {
    const doc = parseDocument(text, {schema:'core'})
    if (doc.errors.length || doc.warnings.length) process.exit(1)
    const rows = doc.toJS()
    if (!Array.isArray(rows)) process.exit(1)
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) process.exit(1)
      if (row.insert) checkInsert(row.insert)
      if (row.id !== id) continue
      if (row.insert || row.disabled || (row.name && row.name !== '@deepseek-ai/dsh-agent-default-model')) process.exit(1)
      if (Object.hasOwn(row,'config')) selected = row.config
    }
  }
  if (selected === undefined) process.stdout.write('null')
  else {
    const {provider, model, reasoningEffort} = selected
    if (typeof provider !== 'string' || typeof model !== 'string' ||
        (reasoningEffort !== undefined && typeof reasoningEffort !== 'string')) process.exit(1)
    process.stdout.write(JSON.stringify({provider, model, reasoningEffort}))
  }
`

function dshDefaults(login, profile) {
  // In rc.4, readProfilePatches reads desktop before HOME. The latter replaces the entire config.
  const patches = [join(login,'profiles',profile), login]
    .map(dir => read(join(dir,'cordis.patch.yml'))).filter(text => text !== undefined)
  if (!patches.length) return fallback('dsh')
  const child = spawnSync('/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', ['-e', parseDsh], {
    input:JSON.stringify(patches), encoding:'utf8', timeout:10000, cwd:'/var/empty',
    env:{ELECTRON_RUN_AS_NODE:'1', PATH:'/bin:/usr/bin', HOME:'/var/empty', DSH_HOME:'/var/empty', TMPDIR:'/var/empty'}
  })
  if (child.status !== 0) throw Error('Could not verify DSH model preferences. Check the static patches and desktop version')
  const choice = json(child.stdout)
  if (choice === null) return fallback('dsh')
  const {provider, model, reasoningEffort} = choice
  if (provider !== 'deepseek-account') throw Error('DSH supports only the authorized DeepSeek account provider')
  return select('dsh', model, reasoningEffort)
}

export function modelChoices({home, login, profile, preferences}) {
  if (preferences && !isAbsolute(preferences)) throw Error('The model preferences file requires an absolute path')
  const overrides = preferences ? json(read(preferences, false)) : {}
  const defaults = {codex:()=>codexDefaults(home), agy:()=>agyDefaults(home)}
  if (login) defaults.dsh = () => dshDefaults(login,profile)
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) ||
      Object.keys(overrides).some(k=>!Object.hasOwn(defaults,k))) throw Error('Unknown client in model preferences')
  const models = {}
  for (const [kind, resolve] of Object.entries(defaults)) {
    if (!Object.hasOwn(overrides,kind)) models[kind] = resolve()
    else {
      const value = overrides[kind]
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.keys(value).some(k=>!['model','effort','required'].includes(k))) throw Error('Only model and reasoning effort preferences are supported')
      if (value.required !== undefined && (value.required !== true || kind !== 'dsh' || profile !== 'desktop')) {
        throw Error(kind + ' could not verify the required model. No assignment sent')
      }
      if (!value.model && !value.effort) throw Error('Specify a model or reasoning effort')
      models[kind] = select(kind, value.model, value.effort, 'request')
    }
  }
  return models
}

export function dshModel(config) {
  const {model, effort} = config.models?.dsh ?? fallback('dsh')
  return {provider:'deepseek-account', model, ...(effort && {reasoningEffort:effort})}
}

export function agyOptions(choice = {}) {
  const settings = {sharedServer:'off',useG1Credits:false,showThinking:false,
    permissions:{deny:['Bash','Write','Edit','Read']}}
  // settings.json stores the display label. An explicit --model takes a CLI ID. Keep these distinct.
  if (choice.source === 'preference' && choice.model) settings.model = choice.model
  const flags = [
    ...(choice.source !== 'preference' && choice.model ? ['--model', choice.model] : []),
    ...(choice.effort ? ['--effort', choice.effort] : []),
  ]
  return {settings, flags}
}

export function workerPolicy(home) {
  const account = x => join(home,x)
  const hide = ['.codex/config.toml','.gemini/antigravity-cli/settings.json'].map(account)
  const protect = [...hide,...['.codex/hooks.json','.codex/AGENTS.md','.gemini/config',
    '.gemini/antigravity-cli/history.jsonl','.config/herdr-app','.config/herdr-core','.dsh/profiles'].map(account)]
  const ignore = ['.gemini/config/hooks.json','.gemini/config/mcp_config.json','.gemini/config/plugins',
    '.gemini/antigravity-cli/plugins','.codex/hooks.json'].map(account)
  const policy = [
    '(version 1)(allow default)',
    '(deny file-read-data (literal '+JSON.stringify(account('.codex/sessions'))+'))',
    // Archiving unrelated desktop conversations leaves these preferences unchanged. Workers cannot read or write the archive.
    '(deny file-read* file-write* (subpath '+JSON.stringify(account('.codex/archived_sessions'))+'))',
    ...hide.map(p=>'(deny file-read* file-test-existence (with errno 2) (literal '+JSON.stringify(p)+'))'),
    ...protect.map(p=>'(deny file-write* (subpath '+JSON.stringify(p)+'))'),
    ...ignore.map(p=>'(deny file-read-data (subpath '+JSON.stringify(p)+'))')
  ].join('\n')
  return {policy,files:[...protect,...ignore]}
}
