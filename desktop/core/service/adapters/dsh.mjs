/**
 * Read DSH v4 logs (.jsonl / .jsonl.zstd) with explicit source-kind attribution and tool anchors.
 * Exact parity with Python hanlin_service/adapters/_dsh.py.
 */

import path from 'node:path'
import { jsonlEvents, stamp, textParts } from './common.mjs'

const HOST_KINDS = new Set([
  'runtime-context', 'time-context', 'agent-instructions', 'skill-catalog', 'ptc-mode',
  'file-mount', 'agent-message', 'subagent-settled', 'tool-jobs', 'goal', 'tool-goal', 'compact-checkpoint',
])

export function checkPath(filePath, rule) {
  const base = path.basename(filePath)
  const parent = path.basename(path.dirname(filePath))
  if (
    (base !== 'session.v4.jsonl' && base !== 'session.v4.jsonl.zstd')
    || parent !== rule.conversation_id
  ) {
    throw new Error('DSH 路径与白名单会话不匹配')
  }
}

function checkHeader(iter, cid) {
  const first = iter.next()
  if (first.done || !first.value) {
    throw new Error('DSH 缺少完整 v4 会话头')
  }
  const [, header] = first.value
  if (header.version !== 4 || header.id !== cid) {
    throw new Error('DSH 头部会话或版本不匹配')
  }
}

function mapRole(eventType, raw, source) {
  if (eventType === 'user/message' && HOST_KINDS.has(source)) return 'system'
  if (eventType === 'user/message' && raw === 'user' && source === 'user') return 'human'
  if (eventType === 'assistant/message' && raw === 'assistant' && source === 'model') return 'assistant'
  if (eventType === 'tool/result') return 'tool'
  return 'unknown'
}

function* records(iter) {
  const callOwners = new Map()
  for (const [line, event] of iter) {
    const eventType = event.type
    if (eventType !== 'user/message' && eventType !== 'assistant/message' && eventType !== 'tool/result') {
      continue
    }
    const data = event.data || {}
    const message = eventType === 'user/message' ? data : (data.message || {})
    const rawRole = message.role ?? null
    if (eventType === 'assistant/message' && rawRole !== 'assistant' && rawRole !== null) {
      continue
    }
    const source = message.source
    const sourceKind = source && typeof source === 'object' ? (source.kind ?? null) : null
    const role = mapRole(eventType, rawRole, sourceKind)
    const ref = {
      kind: 'dsh_jsonl',
      line,
      event_seq: event.seq ?? null,
      raw_role: rawRole,
      source_kind: sourceKind,
      host_injected: role === 'system',
    }
    const content = message.content
    const key = Number.isInteger(event.seq) ? `event:${event.seq}` : `line:${line}`
    if (role === 'assistant' && Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === 'object' && block.type === 'tool-call' && block.id) {
          callOwners.set(block.id, [key, message.id ?? null, block.name ?? null])
        }
      }
    }
    let parent = null
    let parentId = null
    let tool = null
    if (role === 'tool') {
      const owned = callOwners.get(message.toolCallId)
      if (owned) {
        [parent, parentId, tool] = owned
      }
    }
    yield {
      key,
      message_id: message.id ?? null,
      parent_key: parent,
      parent_message_id: parentId,
      seq: line,
      main_seq: line,
      role,
      timestamp: stamp(event.time, { milliseconds: true }),
      changed: null,
      content: textParts(content) || null,
      kind: typeof tool === 'string' ? tool : eventType,
      ref,
    }
  }
}

export function probe(filePath, rule) {
  const iter = jsonlEvents(filePath)
  try {
    checkHeader(iter, rule.conversation_id)
  } finally {
    iter.return?.()
  }
}

export function* groups(filePath, rule) {
  const cid = rule.conversation_id
  const iter = jsonlEvents(filePath)
  try {
    checkHeader(iter, cid)
  } catch (err) {
    iter.return?.()
    throw err
  }
  const rowsGen = (function* () {
    try {
      yield* records(iter)
    } finally {
      iter.return?.()
    }
  })()
  yield [cid, rule.description ?? null, rowsGen]
}
