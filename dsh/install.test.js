import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply } from './index.js'

const name = 'bridge-single'
const managed = { name, id: 'bridge-single-managed' }
const legacy = { name, id: name }
const source = { name: new URL('./index.js', import.meta.url).href, id: name }

test('the local package ships a native bundle and its existing client', () => {
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url)))
  assert.equal(pkg.version, '0.1.0')
  assert.equal(pkg.dsh.bundle?.patch, './cordis.patch.yml')
  for (const file of [pkg.dsh.bundle.patch, pkg.exports['.'], pkg.exports['./client']]) {
    assert.ok(pkg.files.includes(file.slice(2)))
    assert.ok(readFileSync(new URL(file, import.meta.url)).length)
  }
  assert.equal(pkg.dsh.client.platform, 'web')
})

function boot(t, { profile = 'desktop', entries = [managed], started = [name], selected = [name],
  dependency = 'file:./local', root = 'absolute' } = {}) {
  const dir = mkdtempDisposableSync('/private/tmp/bridge-install-')
  t.after(() => dir.remove())
  const context = { name: profile, dir: dir.path, startedBundles: started }
  writeFileSync(join(dir.path, 'package.json'), JSON.stringify({
    dependencies: dependency ? { [name]: dependency } : {}, dsh: { profile: { bundles: selected } },
  }))
  const handlers = []
  let subscriptions = 0
  const rpc = { handle: (channel, handle) => {
    assert.equal(channel, '/bridge-single')
    handlers.push(handle)
  } }
  const before = process.env.BRIDGE_ROOT
  try {
    if (!root) delete process.env.BRIDGE_ROOT
    else process.env.BRIDGE_ROOT = root === 'absolute' ? dir.path : root
    const tree = { entries: () => loaded.values() }
    const loaded = entries.map(options => ({ options, disabled: !!options.disabled, parent: { tree } }))
    for (const entry of loaded.filter(row => !row.disabled)) apply({
      get: key => key === 'profileContext' && context,
      fiber: { entry }, connection: { rpc },
      effect: fn => t.after(fn()), on: () => ++subscriptions,
    })
  } finally {
    if (before === undefined) delete process.env.BRIDGE_ROOT
    else process.env.BRIDGE_ROOT = before
  }
  return { handlers, subscriptions }
}

test('the selected package owns one handler even alongside an old manual entry', t => {
  for (const entries of [[managed], [legacy, managed], [managed, legacy]]) {
    const host = boot(t, { entries })
    assert.equal(host.handlers.length, 1)
    assert.equal(host.subscriptions, 1)
  }
})

test('removal and partial removal cannot open a binding or grant any business action', async t => {
  for (const change of [
    { entries: [legacy], dependency: '', started: [], selected: [] },
    { entries: [legacy, { ...legacy, id: 'old' }], dependency: '', started: [], selected: [] },
    { entries: [{ ...managed, disabled: true }, legacy] },
    { entries: [source] }, { dependency: '' }, { started: [] }, { selected: [] },
    { selected: [name, name] }, { profile: 'other' }, { profile: 'web' },
  ]) {
    const host = boot(t, change)
    assert.equal(host.subscriptions, 0)
    assert.equal(host.handlers.length, 1)
    for (const handle of host.handlers) {
      assert.deepEqual(await handle('view'), { ok: true, value: { inactive: true } })
      for (const op of ['start', 'resume', 'answer', 'task']) assert.equal((await handle(op)).ok, false)
    }
  }
})

test('missing and relative roots leave ordinary startup available', t => {
  for (const root of ['', 'relative']) assert.equal(boot(t, { root }).subscriptions, 0)
})

test('desktop and Web only mount on the original clean private directory', async t => {
  const tmp = mkdtempDisposableSync('/private/tmp/bridge-roots-')
  t.after(() => tmp.remove())
  const dir = join(tmp.path, 'root')
  const link = join(tmp.path, 'alias')
  const file = join(tmp.path, 'file')
  mkdirSync(dir, { mode: 0o700 })
  symlinkSync(dir, link)
  writeFileSync(file, '', { mode: 0o700 })
  for (const entry of [{}, { profile: 'web', entries: [source] }]) {
    const check = async root => {
      const host = boot(t, { ...entry, root })
      assert.equal(host.subscriptions, 0, root)
      assert.deepEqual(await host.handlers[0]('view'), { ok: true, value: { inactive: true } })
      assert.equal((await host.handlers[0]('resume')).ok, false)
    }
    assert.equal(boot(t, { ...entry, root: dir }).subscriptions, 1)
    for (const path of [link, dir + '/', dir + '/.', dir + '/../root', file, join(dir, 'missing')]) await check(path)
    for (const mode of [0o750, 0o500]) {
      chmodSync(dir, mode)
      await check(dir)
    }
    chmodSync(dir, 0o700)
  }
  const uid = process.geteuid()
  t.mock.method(process, 'geteuid', () => uid + 1)
  assert.equal(boot(t, { root: dir }).subscriptions, 0)
})

test('the explicit Web source check still opens one handler without a desktop bundle', t => {
  const host = boot(t, { profile: 'web', entries: [source], started: [], selected: [], dependency: '' })
  assert.equal(host.subscriptions, 1)
  assert.equal(host.handlers.length, 1)
})
