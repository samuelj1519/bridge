import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { validText } from '../work.mjs'

const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex')

function fingerprint({ id, op, version, member, view, revise, taskHash, taskValid, requirement, invalidRequirement }) {
  return digest({ id, op, version, member, view, revise, taskHash, taskValid, requirement, invalidRequirement })
}

// Match original offsets, preserving CRLF pairs and line breaks inside each block.
function lineBounds(text) {
  const starts = [0], ends = new Set([text.length])
  for (const match of text.matchAll(/\r?\n/g)) {
    ends.add(match.index)
    starts.push(match.index + match[0].length)
  }
  return { starts, ends }
}

function mergePending(pending, current) {
  const blocks = []
  for (const part of new Set([...pending.map(item => item.requirement), current])) {
    if (!part) continue
    // Replace only trailing blocks repeated in full and in order. A follow-up may add blank lines or requirements between blocks.
    const { starts, ends } = lineBounds(part)
    let start = part.length + 1, end = part.length
    while (blocks.length) {
      const prior = blocks.at(-1)
      const at = starts.findLast(i => i < start && i + prior.length <= end &&
        ends.has(i + prior.length) && part.startsWith(prior, i))
      if (at === undefined) break
      start = at
      end = at + prior.length
      blocks.pop()
    }
    blocks.push(part)
  }

  // The earliest matching line start gives the longest overlap. Later separators belong to the new response.
  if (!blocks.length) return ''
  return blocks.reduce((text, part) => {
    const { ends } = lineBounds(part)
    const at = lineBounds(text).starts.find(i => ends.has(text.length - i) && part.startsWith(text.slice(i)))
    if (at !== undefined) return text + part.slice(text.length - at)
    return text + (text.endsWith('\r') ? '\r\n' : '\n') + part
  })
}

// The call log binds the authorized arguments before any validation rejects them.
export function guideEvidence(action) {
  const { task, member, view, revise, requirement } = action
  const evidence = { member, taskHash: digest({ task }) }
  if (action.op === 'guide') {
    Object.assign(evidence, { view, revise, taskValid: validText(task, 1024) })
    if (revise === true && validText(requirement, 4096)) evidence.requirement = requirement
    else if (requirement !== undefined) evidence.invalidRequirement = digest({ requirement })
  }
  return { ...evidence, argsHash: fingerprint({ id: action.id, op: action.op, version: action.version, ...evidence }) }
}

export function steering(original, members, record) {
  const messages = [], calls = new Map(), pending = []
  let answered = 0, batchStart = 1, requirements = []
  let claimed = 0, admitted = 0, received = 0, minimum = 0, revision = 0, guide

  const acceptsMore = () => messages.length < 8

  // rc.4 dequeues a full batch before assembling model input asynchronously. Updates received in the meantime wait for the next step.
  function splice({ target, start, outcome, inserted, removedCount = 0 }, parse) {
    if (target !== 'next-step' || outcome !== undefined) return false
    if (removedCount) {
      if (inserted.length || start !== 0 || removedCount !== messages.length - claimed) return false
      claimed = messages.length
      return true
    }
    if (start !== messages.length - claimed || inserted.length !== 1 || !acceptsMore()) return false
    const input = parse(inserted[0])
    if (!input || [original, ...messages].some(m => m.id === input.id || m.rpcId === input.rpcId)) return false
    const seq = messages.push(input)
    guide = { seq, status: 'pending', view: 'all', message: 'Update received. Waiting for the next chat step' }
    record({ type: 'steer-queued', seq, digest: digest(input) })
    return true
  }

  function beforeStep(batch) {
    if (admitted !== received || !isDeepStrictEqual(batch, messages.slice(received, claimed))) return false
    admitted = claimed
    return true
  }

  function receive(input) {
    if (received >= admitted || !isDeepStrictEqual(input, messages[received])) return false
    record({ type: 'steer', seq: ++received, digest: digest(input) })
    if (received === messages.length) guide = { ...guide, message: 'Update sent to the chat. Waiting for the lead to respond' }
    return true
  }

  function request() {
    if (received !== admitted) throw Error('The full update has not reached the chat')
    return received
  }

  function intercept(action, state, reviseWork) {
    // rc.4 may report request headers once per lead turn. Each verified user/message extends the visible range.
    const visible = received
    const { version, busy, stopped, delivered } = state
    const { id, op, revise, task, member, view, requirement } = action
    const reply = (message, ok = false) => ({ ok, version, message, delivered: false, stopped: false })
    if (!validText(id, 4096) || stopped || delivered) return reply('Invalid call ID or run already ended.')
    const evidence = guideEvidence(action)
    const prior = calls.get(id)
    const from = pending[0]?.from ?? (answered < visible ? answered + 1 : batchStart)
    if (op === 'guide') record({ type: 'steer-bound', id, from, seen: visible, version })
    if (prior && prior.hash !== evidence.argsHash) return reply('Call ID conflicts with the original request. Use a new ID.')
    const barrier = visible !== messages.length || answered !== messages.length || pending.length
    if (prior) {
      if (barrier) return reply('Some updates still need an answer. Respond with a new call ID.')
      return prior.result // The core retrieves admitted member actions by the original call ID.
    }
    const call = { hash: evidence.argsHash }
    calls.set(id, call)
    const respond = (...args) => (call.result = reply(...args))
    if (op !== 'guide') {
      if (barrier) return respond('Action skipped. Use guide to answer every pending update and include all revision requirements.')
      if ((op === 'deliver' || op === 'review') &&
          (version < minimum || (requirements.length && state.draftSeq !== requirements.at(-1).seq))) {
        return respond('The update requires a new draft. Use author to assign the changes first.')
      }
      return
    }

    if (!visible || action.version !== version) return respond('No visible update or version mismatch. Check the current version.')
    const previous = requirements.find(item => item.seq === visible)
    if (revise === true && (!previous || previous.requirement !== requirement)) {
      // Bind the visible range first so a queued update or missing parameters cannot erase a revision request.
      const intent = { id, from, seen: visible, requirement: evidence.requirement }
      record({ type: 'steer-intent', id, from, seen: visible, digest: digest(intent) })
      pending.push(intent)
    }
    if (visible !== messages.length) return respond('A new update arrived. Action skipped. Once you see it, use a new call ID to answer updates ' +
      from + ' through ' + messages.length + '.')
    const combined = mergePending(pending, evidence.requirement)
    if (Buffer.byteLength(combined) > 4096) return respond('The combined updates exceed 4096 bytes. Do not truncate them. Stop and explain.')
    if (pending.length && revise !== true) {
      return respond('A revision is still required. Use a new call ID with revise=true and a complete requirement covering updates ' + from + ' through ' +
        visible + '. The following requirements will be kept. ' + JSON.stringify(combined))
    }
    if (busy || !evidence.taskValid || typeof revise !== 'boolean' ||
        (revise ? !evidence.requirement : requirement !== undefined) ||
        !['all', 'terminal', 'checks'].includes(view) ||
        (view === 'terminal' ? typeof member !== 'string' || !Object.hasOwn(members, member) : member !== undefined)) {
      return respond('For guide, pass the current version, view, a short task and a boolean revise. Include requirement (up to 4096 bytes) for revisions only. Specify member only for view=terminal. Use a new call ID.')
    }
    const revisionRequired = revise || !!previous
    if (!pending.length && guide.status === 'answered' && guide.view === view && guide.member === member &&
        guide.message === task && guide.revise === revisionRequired) return respond('This response is already visible. Continue working.')
    if (revise) {
      if (!validText(combined, 4096) || (previous && previous.requirement !== combined)) {
        return respond('Cannot overwrite a confirmed revision or truncate oversized content. Stop and explain the conflict.')
      }
      if (!previous) {
        requirements = [...requirements, { seq: visible, requirement: combined }]
        reviseWork(requirements)
        minimum = version + 1
      }
    }
    record({ type: 'guide', seq: visible, from, revision: ++revision, id, view, member,
      revise: revisionRequired, version, digest: digest(requirements) })
    guide = { seq: visible, revision, view, member, message: task, revise: revisionRequired, status: 'answered' }
    batchStart = from
    answered = visible
    pending.length = 0
    return respond(version < minimum ? 'Update answered. The original author must submit a new draft for verification.' : 'Update answered. Continue the original task.', true)
  }

  return { splice, beforeStep, receive, request, intercept, acceptsMore, view: () => guide }
}

// Verify literal matches against the original call. A matching block alone cannot rule out duplicate concatenation.
function expectedRevision(raw, check) {
  const starts = (s, i) => i === 0 || s[i - 1] === '\n'
  const ends = (s, i) => i === s.length || s.startsWith('\r\n', i) || (s[i] === '\n' && s[i - 1] !== '\r')
  function locate(s, block, limit = s.length) {
    while (limit >= 0) {
      const i = s.lastIndexOf(block, limit)
      if (i < 0) break
      if (starts(s, i) && ends(s, i + block.length)) return i
      limit = i - 1
    }
    return -1
  }
  const parts = []
  for (const [i, block] of raw.entries()) {
    if (raw.indexOf(block) !== i) continue
    let start = block.length + 1, end = block.length
    while (parts.length) {
      const prior = parts.at(-1)
      start = locate(block, prior, Math.min(start - 1, end - prior.length))
      if (start < 0) break
      end = start + prior.length
      parts.pop()
    }
    parts.push(block)
  }

  let expected = parts[0]
  for (const block of parts.slice(1)) {
    let cut = Math.min(expected.length, block.length)
    while (cut >= 0 && !(ends(block, cut) && starts(expected, expected.length - cut) &&
      expected.endsWith(block.slice(0, cut)))) cut--
    if (cut < 0) expected += expected.endsWith('\r') ? '\r\n' : '\n'
    expected += block.slice(Math.max(cut, 0))
  }
  check(raw.every(block => locate(expected, block) >= 0))
  return expected
}

// Reconstruct authorization from the original calls, not the current console view.
export function verifySteering(events, work) {
  const queue = [], pending = [], requirements = []
  const seenIds = new Map(), inflight = new Map()
  const changes = work?.filter(row => ['requirements', 'request'].includes(row.type))
  const members = work?.[0]?.members
  const owner = events.find(row => row.type === 'mounted')
  let seen = 0, confirmed = false, answered = 0, start = 1, revision = 0, minimum = 0
  let version = 0, draftSeq = 0, delivered = false

  function check(condition, message = 'Inconsistent update response') {
    if (!condition) throw Error(message)
  }
  const blocked = () => pending.length || answered !== queue.length || seen !== queue.length
  const activeSeq = () => requirements.at(-1)?.seq ?? 0
  for (let index = 0; index < events.length; index++) {
    const row = events[index]
    if (['result','call','steer-queued','steer','model-request'].includes(row.type)) {
      check(owner?.session && row.session === owner.session && row.workId === owner.workId)
    }
    if (['steer-bound', 'steer-intent', 'guide'].includes(row.type)) throw Error('Missing matching update call')
    if (row.type === 'result') {
      const calls = inflight.get(row.id)
      const current = calls?.shift()
      check(current)
      if (current.denied) check(!row.ok && !row.delivered)
      if (current.guide !== undefined) check(row.ok === current.guide && !row.delivered)
      if (current.request) {
        const answer = work.find(item => item.type === 'result' && item.id === row.id)
        check(answer && answer.version === row.version && answer.ok === row.ok && answer.delivered === row.delivered)
        if (answer.kind === 'proposal') {
          check(current.request.op === 'author' && answer.version === ++version)
          draftSeq = current.seq
        } else check(row.version === version)
      }
      if (row.delivered) {
        check(row.ok && current.op === 'deliver' && !blocked())
        check(row.version >= minimum && (!work || (current.request && draftSeq === activeSeq())), 'Delivered version predates the update')
        delivered = true
      }
      continue
    }
    if (!['steer-queued', 'steer', 'model-request', 'call'].includes(row.type)) continue
    if (row.type === 'steer-queued') {
      check(!delivered && row.digest && queue.length < 8 && row.seq === queue.push(row.digest), 'Out-of-order update records')
      continue
    }
    if (row.type === 'steer') {
      check(!delivered && row.seq === seen + 1 && row.digest && queue[seen] === row.digest, 'Inconsistent update input')
      seen = row.seq
      continue
    }
    if (row.type === 'model-request') {
      check(row.seen === seen)
      confirmed = true
      continue
    }

    const { id, op, argsHash, revise, requirement } = row
    check(confirmed && validText(id, 4096) && argsHash === fingerprint(row))
    const current = { op }
    if (!inflight.has(id)) inflight.set(id, [])
    inflight.get(id).push(current)
    const prior = seenIds.get(id)
    if (!prior) seenIds.set(id, row)
    if (op !== 'guide') {
      current.denied = !!(delivered || blocked() || (prior && prior.argsHash !== argsHash))
      if (changes?.[0]?.id === id && changes[0].type === 'request') {
        const request = changes.shift()
        check(!prior && !current.denied && request.op === op && request.version === version &&
          row.version === version && request.member === row.member &&
          digest({ task: request.task }) === row.taskHash &&
          isDeepStrictEqual(request.requirements, requirements) && request.draftSeq === draftSeq)
        if (op === 'review' || op === 'deliver') {
          check(version >= minimum && activeSeq() === draftSeq, 'This version omits required updates')
        }
        current.request = request
        current.seq = activeSeq()
      } else if (work && !prior) current.denied = true
      continue
    }

    if (delivered) {
      current.denied = true
      continue
    }
    const binding = events[++index]
    const from = pending[0]?.from ?? (answered < seen ? answered + 1 : start)
    check(binding?.type === 'steer-bound' && binding.id === id && binding.seen === seen &&
      binding.from === from && binding.session === row.session && (!work || binding.version === version))
    if (prior) {
      current.guide = !!(!delivered && !blocked() && prior.argsHash === argsHash && prior.accepted)
      continue
    }
    current.guide = false
    if (!seen || row.version !== binding.version || delivered) continue
    const last = requirements.at(-1)
    const previous = last?.seq === seen ? last : undefined
    if (revise === true && (!previous || previous.requirement !== requirement)) {
      const proof = events[++index]
      const item = { id, from, seen, requirement }
      check(proof?.type === 'steer-intent' && proof.id === id && proof.from === from &&
        proof.seen === seen && proof.session === row.session && proof.digest === digest(item))
      pending.push(item)
    }
    if (events[index + 1]?.type !== 'guide') continue
    const guide = events[++index]
    check(guide.id === id && guide.session === row.session && guide.version === row.version &&
      Number.isSafeInteger(row.version) && row.version >= 0 && row.taskValid === true &&
      !row.invalidRequirement && typeof revise === 'boolean' && (revise || !pending.length) &&
      guide.seq === seen && seen === queue.length && guide.from === from && guide.revision === ++revision &&
      guide.revise === (revise || !!previous) && guide.view === row.view && guide.member === row.member &&
      ['all','checks','terminal'].includes(row.view) &&
      (row.view === 'terminal' ? typeof row.member === 'string' && (!members || Object.hasOwn(members, row.member)) :
        row.member === undefined))
    if (revise) {
      check(validText(requirement, 4096))
      const combined = expectedRevision([...pending.map(item => item.requirement), requirement].filter(Boolean), check)
      check(validText(combined, 4096) && (!previous || previous.requirement === combined))
      if (!previous) {
        requirements.push({ seq: seen, requirement: combined })
        minimum = row.version + 1
        if (work) {
          const update = changes.shift()
          check(update?.type === 'requirements' && update.version === version && isDeepStrictEqual(update.requirements, requirements))
        }
      }
    } else check(requirement === undefined)
    check(guide.digest === digest(requirements))
    current.guide = true
    seenIds.set(id, { ...row, accepted: true })
    pending.length = 0
    start = from
    answered = seen
  }
  check(!blocked() && !changes?.length && ![...inflight.values()].some(list => list.length), 'Unprocessed updates')
}
