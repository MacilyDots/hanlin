/**
 * Read-only adapter for authorized Claude Code CLI JSONL(.zst/.zstd) session transcripts.
 * Parity with Python hanlin_service/adapters/_claude_code.py.
 */

import path from 'node:path'
import { jsonlEvents, stamp } from './common.mjs'

export const SESSION_NAME_RE = /^([A-Za-z0-9._-]+)\.jsonl(?:\.zstd?)?$/i

export function checkPath(filePath, rule) {
  const match = SESSION_NAME_RE.exec(path.basename(filePath))
  if (!match || match[1].toLowerCase() !== String(rule.conversation_id).toLowerCase()) {
    throw new Error('Claude Code 会话文件名与白名单会话不匹配')
  }
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push(block.text)
    } else if (block.type === 'tool_result') {
      const inner = block.content
      if (typeof inner === 'string' && inner) {
        parts.push(inner)
      } else if (Array.isArray(inner)) {
        for (const sub of inner) {
          if (sub && typeof sub === 'object' && sub.type === 'text' && typeof sub.text === 'string' && sub.text) {
            parts.push(sub.text)
          }
        }
      }
    }
  }
  return parts.join('\n')
}

function* records(iter, cid) {
  const seenKeys = new Set()
  let seq = 0
  for (const [line, event] of iter) {
    if (!event || typeof event !== 'object') continue
    if (event.isSidechain === true) continue
    const sessionId = event.sessionId
    if (typeof sessionId === 'string' && sessionId && sessionId.toLowerCase() !== cid.toLowerCase()) {
      continue
    }
    const etype = event.type
    if (etype !== 'user' && etype !== 'assistant') continue
    const message = event.message
    if (!message || typeof message !== 'object') continue
    const rawRole = message.role || etype
    const content = message.content
    const isToolResult = Array.isArray(content)
      && content.length > 0
      && content.every((b) => b && typeof b === 'object' && b.type === 'tool_result')
    const text = contentText(content)
    if (!text) continue

    const uuid = typeof event.uuid === 'string' && event.uuid ? event.uuid : null
    const baseKey = uuid ? `uuid:${uuid}` : `line:${line}`
    const key = seenKeys.has(baseKey) ? `${baseKey}#line:${line}` : baseKey
    seenKeys.add(key)

    seq += 1
    let role
    if (isToolResult) role = 'tool'
    else if (rawRole === 'user') role = 'human'
    else if (rawRole === 'assistant') role = 'assistant'
    else if (rawRole === 'system' || rawRole === 'developer') role = 'system'
    else role = 'unknown'

    const parentUuid = typeof event.parentUuid === 'string' && event.parentUuid ? event.parentUuid : null
    yield {
      key,
      message_id: uuid,
      parent_key: parentUuid ? `uuid:${parentUuid}` : null,
      parent_message_id: parentUuid,
      seq,
      main_seq: seq,
      role,
      timestamp: stamp(event.timestamp),
      changed: null,
      content: text,
      kind: isToolResult ? `${rawRole}/tool_result` : `${rawRole}/message`,
      ref: {
        kind: 'claude_code_jsonl',
        line,
        raw_role: rawRole,
        is_meta: Boolean(event.isMeta),
      },
    }
  }
}

export function probe(filePath, rule) {
  const cid = String(rule.conversation_id)
  const iter = jsonlEvents(filePath)
  let found = false
  try {
    for (const [, event] of iter) {
      if (!event || typeof event !== 'object') continue
      if (event.isSidechain === true) continue
      const sid = event.sessionId
      if (typeof sid === 'string' && sid && sid.toLowerCase() !== cid.toLowerCase()) continue
      if ((event.type === 'user' || event.type === 'assistant') && event.message && typeof event.message === 'object') {
        found = true
        break
      }
    }
  } finally {
    iter.return?.()
  }
  if (!found) {
    throw new Error('Claude Code 会话文件缺少可导入的 user/assistant 消息')
  }
}

function* sessionRecords(iter, cid) {
  try {
    yield* records(iter, cid)
  } finally {
    iter.return?.()
  }
}

export function* groups(filePath, rule) {
  const cid = String(rule.conversation_id)
  const iter = jsonlEvents(filePath)
  yield [cid, rule.description ?? null, sessionRecords(iter, cid)]
}
