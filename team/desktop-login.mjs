import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'

const load = createRequire('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/package.json')
const {LocalCredentialProvider} = await import(pathToFileURL(load.resolve('@deepseek-ai/dsh-credentials-local')))
if (load('./desktop-runtime.json').release.version !== '0.3.0-rc.4') throw Error('Unverified account component')

// Keep all login reads inside the native DSH provider, including initial parsing.
function deny() {
  throw Error('The dedicated desktop has read-only access to your existing login. Manage your account in the original client.')
}
export default class ReadOnlyAccount extends LocalCredentialProvider {
  constructor(ctx, config) {
    super(ctx, {dshHome:config.dshHome, watch:false})
  }
  set() { deny() }
  unset() { deny() }
  write() { deny() }
  modifyRecord() { deny() }
  deleteRecord() { deny() }
  migrateFlatDocument() { deny() }
}
