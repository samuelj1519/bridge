const { appendFileSync, readFileSync } = require('node:fs')
const { createHash } = require('node:crypto')
const { join } = require('node:path')

// Keep raw input, tool arguments and model content out of receipts.
try {
  const data = JSON.parse(readFileSync(0, 'utf8'))
  const event = {}
  for (const field of ['hookEventName', 'cwd', 'workspacePaths', 'conversationId',
    'rootConversationId', 'transcriptPath', 'executionNum', 'fullyIdle', 'terminationReason']) {
    event[field] = data[field]
  }
  event.error = Boolean(data.error)
  event.inputHash = typeof data.lastUserInput === 'string'
    ? createHash('sha256').update(data.lastUserInput).digest('hex') : null
  appendFileSync(join(__dirname, 'agy-events.jsonl'), JSON.stringify(event) + '\n', { mode: 0o600 })
  if (event.hookEventName === 'PreToolUse') {
    console.log(JSON.stringify({ decision: 'deny', reason: 'Bridge members may only return text.' }))
  } else {
    console.log(event.hookEventName === 'Stop' ? '{"decision":"allow"}' : '{}')
  }
} catch {
  console.log('{"decision":"deny","reason":"Missing Bridge receipt"}')
  process.exitCode = 1
}
