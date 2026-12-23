import {verifyRequirements} from './work.mjs'
import {runChild} from './children.mjs'
import {createHash} from 'node:crypto'
import {lstatSync, readFileSync, realpathSync, statSync, accessSync, constants} from 'node:fs'
import {dirname, isAbsolute, join} from 'node:path'

export function pin(path, executable = true) {
  if (!isAbsolute(path)) throw Error('Provide an absolute path to the executable')
  path = realpathSync(path)
  const s = statSync(path, {bigint: true})
  if (!s.isFile()) throw Error('Expected a regular file')
  accessSync(path, executable ? constants.X_OK : constants.R_OK)
  return {path, executable, identity: [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join('/')}
}

export function confirm(file) {
  const now = pin(file.path,file.executable)
  if (now.identity !== file.identity || now.path !== file.path) throw Error('File or binary changed. Verify the version again.')
  return file.path
}

export async function checkArtifact(checker, text, signal, timeout = 10000) {
  const stdout = [], stderr = []
  const code = await runChild({
    bin: confirm(checker), cwd: dirname(checker.path), input: text,
    env: {PATH:'/usr/bin:/bin', LANG:'en_US.UTF-8'},
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    limit: 4096, allowEpipe: true,
    stdout: chunk => stdout.push(chunk),
    stderr: chunk => stderr.push(chunk)
  })
  if (code !== 0 && code !== 1) throw Error('Checker interrupted or exited unexpectedly')
  confirm(checker)
  return {ok: code === 0, output: Buffer.concat(stdout.length ? stdout : stderr).toString().trim()}
}

export function terminalMatches(a,b) {
  return a.pid > 1 && a.created_ms > 0 && a.address && a.cwd &&
    ['address','pid','created_ms','cwd'].every(k=>a[k] === b[k])
}

export function verifyFinish(events, final) {
  const rows = type => events.filter(e=>e.type === type)
  if (!final?.sessionId || final.type !== 'final' || final.reason?.kind !== 'completed' ||
      events.some(e=>e.session && e.session !== final.sessionId) ||
      rows('mounted').length !== 1 || rows('input').filter(e=>e.source === 'user').length !== 1 ||
      rows('turn').length !== 1 || rows('turn')[0].reason !== 'completed' ||
      new Set(rows('result').filter(e=>e.delivered && e.ok).map(e=>e.id)).size !== 1 ||
      rows('tool-error').length || rows('result').some(e=>e.stopped && !e.delivered)) {
    throw Error('Could not verify a single user goal and complete delivery in the same DSH session')
  }
}

export function verifyDelivery({root,workId,goal,source,members},events) {
  const rows=readFileSync(join(root,'work.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
  const record=rows[0]
  const delivered=rows.at(-1)
  const request=rows.at(-2)
  const {version,id}=delivered
  if (record.type!=='work' || record.goal!==goal || record.source!==source ||
      JSON.stringify(record.members)!==JSON.stringify(members) ||
      !Number.isSafeInteger(version) || version<1 || request.op!=='deliver' ||
      request.type!=='request' || request.id!==id || request.version!==version ||
      delivered.type!=='result' || !delivered.ok || !delivered.delivered ||
      !delivered.selfPassed || !delivered.reviewPassed || rows.some(e=>e.type==='stop' || e.stopped) ||
      events.some(e=>e.workId!==workId) ||
      !events.some(e=>e.type==='result' && e.id===id && e.delivered && e.ok && e.version===version))
    throw Error('Task and delivery records disagree')
  verifyRequirements(rows)
  const measured=rows.filter(e=>e.type==='check' && e.version===version)
  const [author,reviewer]=[measured[0],measured.at(-1)]
  const approval=check=>rows.find(e=>e.type==='result' && e.id===check.id && e.version===version && e.ok)
  const actor=check=>rows.find(e=>e.type==='response' && e.id===check.id && e.member===check.member)?.session
  if (author?.op!=='author' || reviewer?.op!=='review' || !author.ok || !reviewer.ok ||
      !Object.hasOwn(members,author.member) || !Object.hasOwn(members,reviewer.member) ||
      members[author.member]===members[reviewer.member] || !actor(author) || !actor(reviewer) ||
      actor(author)===actor(reviewer) || approval(author)?.kind!=='proposal' || approval(reviewer)?.kind!=='pass')
    throw Error('Missing a check or independent review for this version')
  const text=Buffer.from(approval(author).text)
  for (const file of ['v'+version+'.txt','delivery.txt']) {
    const path=join(root,file)
    if (!lstatSync(path).isFile() || !readFileSync(path).equals(text)) throw Error('The delivered bytes differ from the verified draft')
  }
  return {version,author:author.member,reviewer:reviewer.member,
    reviewerConsulted:rows.some(r=>r.type==='request' && r.op==='consult' && r.member===reviewer.member),
    sha256:createHash('sha256').update(text).digest('hex'),
    checks:rows.filter(e=>e.type==='check').map(({member,version,ok,output})=>({member,version,ok,output}))}
}
