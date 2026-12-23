import {isDeepStrictEqual} from 'node:util'

export const ledgerGoal = 'List orders where the net platform amount and store report disagree or either is missing. Use integer cents. Count only posted payments and refunds. Count duplicate entries with the same ID and content once. Keep reported zeros and leave missing values blank. Return CSV in ascending order by order ID with the header order,platform,store.'
export const ledgerChange = 'Focus on the agy terminal and also deduct pending refunds, then revise and review again.'

// This probe checks the specific policy change in this example.
export function verifyRefundChange(requirement, task) {
  const clause = requirement.trim().replace(/\s+/gu, ' ').replace(/[.,;]+$/u, '')
  const added = /^(?:and )?(?:also deduct pending refunds|deduct pending refunds (?:too|from the platform total))(?:,? then revise and review again)?$/i
  const expanded = /(?:any|every|all|regardless of|irrespective of|without regard to|no matter|independent of) (?:the |their )?(?:refunds?|status|statuses)|no (?:distinction|status filter)|do not distinguish|refunds? (?:of (?:any|all) statuses|regardless|in full)|(?<!not )(?:include|count|deduct|subtract|add)(?: all| the| also)? voided|voided refunds? (?:too|also|must|are deducted)/i
  const instructions = task.replace(/\s+/gu, ' ')
    .replace(/\b(?:exclude|ignore|skip) (?:all )?(?:voided refunds?|refunds? (?:with (?:the )?status |marked )voided)\b/gi, '')
  const voided = /\b(?:including|plus|(?:posted|pending)(?: refunds?)?,? (?:and|or)) (?:the )?voided\b/i
  if (!added.test(clause) || expanded.test(instructions) || voided.test(instructions)) {
    throw Error('Could not verify the refund scope. Only pending refunds should be added.')
  }
}

// Recompute amounts independently. The bundled checker only checks CSV structure.
export function verifyLedger(source, text, includeTransit) {
  const {platformEntries: entries, storeReports: store} = JSON.parse(source)
  const ids = new Map(), totals = new Map()
  for (const entry of entries) {
    const {order, id, kind, amount, status} = entry
    if (ids.has(id)) {
      if (!isDeepStrictEqual(ids.get(id), entry)) throw Error('Conflicting entries for ID ' + id)
      continue
    }
    ids.set(id, entry)
    if (status === 'posted' || (kind === 'refund' && includeTransit && status === 'pending')) {
      totals.set(order, (totals.get(order) ?? 0) + (kind === 'refund' ? -amount : amount))
    }
  }
  const orders = [...new Set([...totals.keys(), ...Object.keys(store)])].sort()
  const expected = orders.flatMap(order => {
    const platform = totals.get(order) ?? null
    const reported = store[order] ?? null
    return platform === reported ? [] : [[order, platform, reported]]
  })
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/).map(line =>
    line.split(',').map(cell => cell.replace(/^"([^"]*)"$/, '$1')))
  if (!isDeepStrictEqual(lines.shift(), ['order','platform','store'])) throw Error('Ledger headers do not match')
  const actual = lines.map(([order, ...amounts]) => [order, ...amounts.map(value =>
    value === '' ? null : /^-?[0-9]+$/.test(value) ? Number(value) : NaN)])
  if (!isDeepStrictEqual(actual, expected)) throw Error(includeTransit ? 'Unexpected result after deducting pending refunds' : 'Unexpected result for posted entries only')
  return expected
}
