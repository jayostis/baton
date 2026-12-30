// What one agent cost, read from its transcript. Every turn re-reads the agent's whole context, so the bill is turns
// times context, and the number that predicts the next turn's cost is the context of the last one. An agent's own
// handback reports neither; the transcript is the only witness.

import { readFileSync, existsSync } from 'node:fs'

// Timestamps are compared as instants: an offset ISO string (2026-10-30T19:00:00-07:00) does not sort as one.
export const instant = (s) => (s ? Date.parse(s) : NaN)

export function contextOf(usage) {
  return (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0)
}

// A response streamed in several records repeats its usage on each; count it once, by message id.
// With a window, only turns stamped inside [since, until) are counted, so a long session cut to one epic's dates costs
// that epic only what it spent there. With window.maxTurns, only the first that many turns are counted.
export function summarize(path, window) {
  const out = { turns: 0, models: {}, cacheRead: 0, cacheWrite: 0, input: 0, output: 0, peakContext: 0, lastContext: 0, first: null, last: null, prompt: '' }
  if (!existsSync(path)) return null
  const seen = new Set()
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue
    if (window?.maxTurns && out.turns >= window.maxTurns) break
    let record
    try { record = JSON.parse(line) } catch { continue }
    if (window && record.timestamp) {
      const at = instant(record.timestamp)
      if ((window.since && at < instant(window.since)) || (window.until && at >= instant(window.until))) continue
    }
    if (record.timestamp) { out.first ??= record.timestamp; out.last = record.timestamp }
    if (!out.prompt && record.type === 'user' && typeof record.message?.content === 'string') out.prompt = record.message.content
    const usage = record.message?.usage
    if (record.type !== 'assistant' || !usage) continue
    const id = record.message.id
    if (id) { if (seen.has(id)) continue; seen.add(id) }
    const model = record.message.model || 'unknown'
    if (model === '<synthetic>') continue
    out.turns += 1
    out.models[model] = (out.models[model] || 0) + 1
    out.input += usage.input_tokens || 0
    out.output += usage.output_tokens || 0
    out.cacheRead += usage.cache_read_input_tokens || 0
    out.cacheWrite += usage.cache_creation_input_tokens || 0
    out.lastContext = contextOf(usage)
    out.peakContext = Math.max(out.peakContext, out.lastContext)
  }
  return out
}

export function mainModel(summary) {
  return Object.entries(summary.models).sort((a, b) => b[1] - a[1])[0]?.[0] || 'unknown'
}

// The harness's words to an agent that must hand back through the tool, and its refusal of a tool it no longer has.
const OFFERED = 'Your final report is delivered through SubagentHandback'
const TOOL_GONE = 'No such tool available'

const textOf = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => c.text ?? '').join('') : '')
// What the harness puts in a user turn on its own (a reminder, a background task's notice), which is nobody's message.
const fromHarness = (text) => /^\s*(<system-reminder>|\[SYSTEM NOTIFICATION)/.test(text)

// What the transcript says about SubagentHandback: whether the agent was given it, whether a call of it went through
// (a hook may refuse one), and whether a message has arrived since.
function handbackOf(records) {
  let offered = false
  let resumed = false
  const calls = new Map()
  for (const { type, isMeta, message } of records) {
    const content = message?.content
    const parts = Array.isArray(content) ? content : []
    if (type === 'assistant') {
      for (const c of parts) if (c.type === 'tool_use' && c.name === 'SubagentHandback') { offered = true; resumed = false; calls.set(c.id, true) }
    } else if (type === 'user') {
      if (isMeta && textOf(content).includes(OFFERED)) offered = true
      for (const c of parts) {
        if (c.type !== 'tool_result' || !calls.has(c.tool_use_id) || !c.is_error) continue
        calls.set(c.tool_use_id, false)
        if (JSON.stringify(c.content ?? '').includes(TOOL_GONE)) offered = false
      }
      const said = typeof content === 'string' ? content : textOf(parts.filter((c) => c.type !== 'tool_result'))
      if (said && !fromHarness(said) && [...calls.values()].includes(true)) resumed = true
    }
  }
  return { offered, called: [...calls.values()].includes(true), resumed }
}

// Has the agent handed back? An agent that was given SubagentHandback has when a call of it went through: its meta.json
// may say `finished` while it only waits on its own background command. A message after the call resumes it, and it
// counts as running until meta.json says `finished` again. Without the tool, the meta.json decides: it carries
// `finished: true` once the agent has handed back. With no meta file either, the transcript does: its last response ended
// the turn, and nothing but tool results has arrived since. A message sent after that resumes it from its whole
// transcript.
export function isFinished(path) {
  if (!existsSync(path)) return false
  let meta = null
  try { meta = JSON.parse(readFileSync(path.replace(/\.jsonl$/, '.meta.json'), 'utf8')) } catch {}
  const records = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue
    try { records.push(JSON.parse(line)) } catch {}
  }
  const handback = handbackOf(records)
  if (handback.offered) return handback.called && (meta?.finished === true || !handback.resumed)
  if (meta) return meta.finished === true
  let last = null
  let resumed = false
  for (const record of records) {
    if (record.type === 'assistant' && record.message?.model !== '<synthetic>') { last = record; resumed = false }
    else if (last && record.type === 'user') {
      const content = record.message?.content
      if (typeof content === 'string' || (Array.isArray(content) && content.some((c) => c.type !== 'tool_result'))) resumed = true
    }
  }
  if (!last || resumed) return false
  return last.message?.stop_reason === 'end_turn' || last.message?.stop_reason === 'stop_sequence'
}
