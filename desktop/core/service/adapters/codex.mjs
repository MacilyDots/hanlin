/**
 * Read-only adapter for authorized Codex CLI/Desktop rollout JSONL(.zst/.zstd) sessions.
 * Exact parity with Python hanlin_service/adapters/_codex.py.
 */

import path from 'node:path'
import { jsonlEvents, stamp } from './common.mjs'

const HOST_USER_PREFIXES = [
  '<environment_context>',
  '<user_instructions>',
  '<permissions instructions>',
  '<app-context>',
  '<codex_apps_client_time_context>',
  '<turn_aborted>',
  '<multi_agent_role>',
  '<multi_agent_mode>',
  '<collaboration_mode>',
  '# agents.md instructions',
]

export const FILENAME_RE = /^(?:rollout-[^\\/]+-)?([0-9a-f-]{36})\.jsonl(?:\.zstd?)?$/i

export function checkPath(filePath, rule) {
  const match = FILENAME_RE.exec(path.basename(filePath))
  if (!match || match[1].toLowerCase() !== String(rule.conversation_id).toLowerCase()) {
    throw new Error('Codex 会话文件名与白名单会话不匹配')
  }
}

function checkHeader(iter, cid) {
  const first = iter.next()
  if (first.done || !first.value) {
    throw new Error('Codex 缺少 session_meta 会话头')
  }
  const [, event] = first.value
  const payload = event && typeof event === 'object' ? event.payload : null
  if (event.type !== 'session_meta' || !payload || typeof payload !== 'object' || payload.id !== cid) {
    throw new Error('Codex 头部类型或会话标识不匹配')
  }
  return payload
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (
      block && typeof block === 'object'
      && (block.type === 'input_text' || block.type === 'output_text' || block.type === 'text')
    ) {
      if (typeof block.text === 'string' && block.text) {
        parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

function isHostUserBlock(text) {
  const stripped = text.trimStart().toLowerCase()
  return HOST_USER_PREFIXES.some((prefix) => stripped.startsWith(prefix))
}

function* records(iter) {
  const callOwners = new Map()
  for (const [line, event] of iter) {
    if (event.type !== 'response_item') continue
    const payload = event.payload
    if (!payload || typeof payload !== 'object') continue
    const ptype = payload.type
    const ts = stamp(event.timestamp)
    const key = `line:${line}`
    if (ptype === 'custom_tool_call' || ptype === 'function_call') {
      const callId = payload.call_id || payload.id
      if (typeof callId === 'string' && callId) {
        callOwners.set(callId, [key, payload.name ?? null])
      }
      continue
    }
    if (ptype === 'custom_tool_call_output' || ptype === 'function_call_output') {
      const callId = payload.call_id
      const [parent, tool] = callOwners.get(callId) ?? [null, null]
      const output = payload.output
      const text = typeof output === 'string' ? output : ''
      const ref = {
        kind: 'codex_jsonl',
        line,
        raw_role: 'tool',
        payload_type: ptype,
        host_injected: false,
      }
      yield {
        key,
        message_id: typeof callId === 'string' ? callId : null,
        parent_key: parent,
        parent_message_id: null,
        seq: line,
        main_seq: line,
        role: 'tool',
        timestamp: ts,
        changed: null,
        content: text || null,
        kind: typeof tool === 'string' ? tool : ptype,
        ref,
      }
      continue
    }
    if (ptype !== 'message') continue
    const rawRole = payload.role ?? null
    const text = contentText(payload.content)
    let role
    let hostInjected
    if (rawRole === 'developer' || rawRole === 'system') {
      role = 'system'
      hostInjected = true
    } else if (rawRole === 'user') {
      hostInjected = isHostUserBlock(text)
      role = hostInjected ? 'system' : 'human'
    } else if (rawRole === 'assistant') {
      role = 'assistant'
      hostInjected = false
    } else {
      role = 'unknown'
      hostInjected = false
    }
    const ref = {
      kind: 'codex_jsonl',
      line,
      raw_role: rawRole,
      payload_type: ptype,
      phase: payload.phase ?? null,
      host_injected: hostInjected,
    }
    yield {
      key,
      message_id: typeof payload.id === 'string' ? payload.id : null,
      parent_key: null,
      parent_message_id: null,
      seq: line,
      main_seq: line,
      role,
      timestamp: ts,
      changed: null,
      content: text || null,
      kind: rawRole ? `${rawRole}/message` : 'message',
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
