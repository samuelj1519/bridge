import { appendFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const dsh = createRequire('/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/package.json')
const { version } = dsh('./package.json')
if (version !== '0.3.0-rc.4') throw Error('Unexpected DSH version')
const { LlmAdapter } = await import(pathToFileURL(dsh.resolve('@deepseek-ai/dsh-llm')))
const record = event => appendFileSync(process.env.CHECK_LOG, JSON.stringify(event) + '\n')

export const name = 'bridge-check-fixture'
export const inject = ['llm']

export function apply(ctx) {
  class Fixture extends LlmAdapter {
    async listModels() {
      return [{ id: 'fixture', name: 'Fixture', provider: 'lab' }]
    }

    async *stream() {
      record({ kind: 'fixture' })
      yield { type: 'text-delta', index: 0, text: 'Chat is ready.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  ctx.llm.registerAdapter(['lab'], new Fixture())
  record({ kind: 'mounted', version, node: process.version })
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') {
      record({ kind: 'end', session: session.id ?? session.sessionId })
    }
  })
}
