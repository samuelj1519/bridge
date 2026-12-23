import {createHash} from 'node:crypto'
import {existsSync, lstatSync, readFileSync} from 'node:fs'
import {join, resolve} from 'node:path'

// A local consistency check. The launcher remains responsible for verifying the run.
function readFile(path, limit) {
  const file = lstatSync(path)
  if (!file.isFile() || file.size > limit) throw Error('Invalid file type or size')
  return readFileSync(path)
}

function inspect(root) {
  const terminal = join(root, 'terminal')
  if (!lstatSync(terminal).isDirectory() || existsSync(join(terminal, 'cancelled'))) {
    throw Error('No unambiguous completed run')
  }
  const {artifact, verified} = JSON.parse(readFile(join(terminal, 'complete.json'), 512 * 1024))
  if (artifact !== join(root, 'delivery.txt')) throw Error('Receipt points outside the expected delivery path')
  const {version, author, reviewer, sha256, checks} = verified
  if (!Number.isSafeInteger(version) || version < 1 ||
      !['codex', 'agy'].includes(author) || !['codex', 'agy'].includes(reviewer) ||
      author === reviewer || !Array.isArray(checks) ||
      ![author, reviewer].every(member => checks.some(c => c.ok === true && c.member === member && c.version === version))) {
    throw Error('Missing same-version checks by distinct desktop workers')
  }
  const bytes = readFile(artifact, 32 * 1024)
  if (createHash('sha256').update(bytes).digest('hex') !== sha256 ||
      !readFile(join(root, 'v' + version + '.txt'), 32 * 1024).equals(bytes)) {
    throw Error('Delivery, draft and receipt do not match')
  }
  return {version, author, reviewer, sha256}
}

try {
  if (process.argv.length !== 3 || !process.argv[2]) throw Error('Usage: node tools/receipt.mjs RUN_DIRECTORY')
  console.log(JSON.stringify(inspect(resolve(process.argv[2])), null, 2))
} catch (error) {
  console.error(error.code || error.name === 'SyntaxError' ? 'Cannot read the run files or receipt' : error.message)
  process.exitCode = 1
}
