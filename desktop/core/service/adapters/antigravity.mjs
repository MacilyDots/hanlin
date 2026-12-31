/**
 * Read whitelisted Antigravity transcript JSONL without reading desktop caches.
 * Exact parity with Python hanlin_service/adapters/_antigravity.py.
 */

import path from 'node:path'
import { jsonlEvents, stamp } from './common.mjs'

const ROLE_MAP = new Map([
  ['USER_INPUT|USER_EXPLICIT', 'human'],
  ['PLANNER_RESPONSE|MODEL', 'assistant'],
  ['GENERIC|MODEL', 'tool'],
  ['SYSTEM_MESSAGE|SYSTEM', 'system'],
])
const EVENTS = new Set(['USER_INPUT', 'PLANNER_RESPONSE', 'GENERIC', 'SYSTEM_MESSAGE'])
const USER_REQUEST_RE = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/

export function checkPath(filePath, rule) {
  const base = path.basename(filePath)
  const p0 = path.dirname(filePath)
  const p1 = path.dirname(p0)
  const p2 = path.dirname(p1)
  if (
    (base !== 'transcript.jsonl' && base !== 'transcript_full.jsonl')
    || p2 === p1
    || path.basename(p2) !== rule.conversation_id
  ) {
    throw new Error('Antigravity 路径与白名单会话不匹配')
  }
}

export function probe(filePath) {
  let found = false
  for (const [, event] of jsonlEvents(filePath)) {
    if (EVENTS.has(event.type)) {
      found = true
      break
    }
  }
  if (!found) {
    throw new Error('Antigravity 日志缺少完整转录事件')
  }
}

function* records(filePath) {
  let toolQueue = []
  let parent = null
  for (const [line, event] of jsonlEvents(filePath)) {
    const eventType = event.type
    if (!EVENTS.has(eventType)) continue
    const rawSource = event.source ?? null
    const role = ROLE_MAP.get(`${eventType}|${rawSource}`) ?? 'unknown'
    let value = event.content
    const key = `line:${line}`
    let parentKey = null
    let kind = eventType
    if (role === 'human') {
      if (typeof value !== 'string') continue
      const match = USER_REQUEST_RE.exec(value)
      value = match ? match[1] : value
      toolQueue = []
    } else if (role === 'assistant') {
      const calls = Array.isArray(event.tool_calls) ? event.tool_calls : []
      toolQueue = calls.filter((c) => c && typeof c === 'object').map((c) => c.name ?? null)
      parent = key
    } else if (role === 'tool' && toolQueue.length > 0) {
      kind = toolQueue.shift() || kind
      parentKey = parent
    }
    if (role === 'tool' && !value && typeof event.error === 'string') {
      value = event.error
    }
    yield {
      key,
      message_id: null,
      parent_key: parentKey,
      parent_message_id: null,
      seq: line,
      main_seq: line,
      role,
      timestamp: stamp(event.created_at),
      changed: null,
      content: typeof value === 'string' ? value : null,
      kind,
      ref: {
        kind: 'antigravity_jsonl',
        line,
        step_index: event.step_index ?? null,
        raw_role: rawSource,
        source_event: eventType,
        truncated_fields: Array.isArray(event.truncated_fields) ? event.truncated_fields : [],
      },
    }
  }
}

export function* groups(filePath, rule) {
  yield [rule.conversation_id, rule.description ?? null, records(filePath)]
}
