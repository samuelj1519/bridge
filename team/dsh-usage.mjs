const count = n => Number.isSafeInteger(n) && n >= 0

// DSH rc.4 reports only uncached input in inputTokens. Output already includes reasoning tokens.
function sample(data) {
  const usage = data.usage ?? data.stream?.findLast(
    record => record.type === 'chunk' && record.chunk.type === 'usage')?.chunk.usage
  if (!usage || data.interrupted) return
  const {inputTokens: uncached, outputTokens: output, cacheReadTokens: read,
    cacheWriteTokens: write, reasoningTokens, totalTokens} = usage
  if (!count(output) ||
      [uncached, read, write, reasoningTokens].some(n => n !== undefined && !count(n)) ||
      reasoningTokens > output) return
  const known = (uncached ?? 0) + (read ?? 0) + (write ?? 0)
  const complete = uncached !== undefined && read !== undefined && write !== undefined
  const total = totalTokens === undefined && complete ? known + output : totalTokens
  if (!count(total) || total < known + output || (complete && total !== known + output)) return
  return {input:total - output, output, total, ...(uncached !== undefined && {uncached}),
    ...(complete && {cached:read, write})}
}

export function dshUsage() {
  let phase = 'start', step = 0, seq = -1
  const sums = {input:0, output:0, total:0, uncached:0}
  const stop = () => { phase = 'closed' }
  function meter(type, data, index) {
    if (phase === 'closed') return
    try {
      if (type === 'assistant/attempt' || type === 'llm/retry') return stop()
      if (!['turn/start','step/start','assistant/message','step/end','turn/end'].includes(type)) return
      if (!count(index) || index <= seq || data.turn !== 1) return stop()
      seq = index
      if (type === 'turn/start' && phase === 'start') {
        phase = 'idle'
      } else if (type === 'step/start' && phase === 'idle' && data.step === step + 1) {
        step++
        phase = 'open'
      } else if (type === 'assistant/message' && phase === 'open' && data.step === step) {
        const usage = sample(data)
        if (!usage || !count(sums.total + usage.total)) return stop()
        meter.steps.push({step,...usage})
        if (usage.uncached === undefined) delete sums.uncached
        for (const key of Object.keys(sums)) sums[key] += usage[key]
        phase = 'answered'
      } else if (type === 'step/end' && phase === 'answered' && data.step === step) {
        phase = 'idle'
      } else if (type === 'turn/end' && phase === 'idle' && step && data.reason.kind === 'completed') {
        stop()
        return sums
      } else stop()
    } catch {
      stop()
    }
  }
  meter.steps = []
  return meter
}
