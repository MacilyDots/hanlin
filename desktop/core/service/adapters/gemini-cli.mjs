/**
 * Read-only adapter for authorized Gemini CLI chat session JSON files.
 * Parity with Python hanlin_service/adapters/_gemini_cli.py.
 */

import fs from 'node:fs'
import path from 'node:path'
import { stamp } from './common.mjs'

const ROLE_MAP = {
  user: 'human',
  human: 'human',
  gemini: 'assistant',
  model: 'assistant',
  assistant: 'assistant',
  tool: 'tool',
  function: 'tool',
  system: 'system',
  info: 'system',
  warning: 'system',
}
const FILENAME_RE = /^(?:session-)?([A-Za-z0-9._-]+)\.json$/i

function loadSession(filePath) {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  if (!data || typeof data !== 'object' || !Array.isArray(data.messages)) {
    throw new Error('Gemini CLI 会话 JSON 缺少 messages 数组')
  }
  return data
}

function sessionId(filePath, data) {
  const raw = data.sessionId || data.id
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  const base = path.basename(filePath)
  const match = FILENAME_RE.exec(base)
  return match ? match[1] : path.basename(filePath, path.extname(filePath))
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts = []
    for (const item of content) {
      if (typeof item === 'string' && item) parts.push(item)
      else if (item && typeof item === 'object' && typeof item.text === 'string' && item.text) parts.push(item.text)
    }
    return parts.join('\n')
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') {
    return content.text
  }
  return ''
}

export function probe(filePath, rule) {
  const data = loadSession(filePath)
  const sid = sessionId(filePath, data)
  if (rule.conversation_id != null && sid !== rule.conversation_id) {
    throw new Error('Gemini CLI 会话 ID 与白名单不匹配')
  }
}

function* messages(data) {
  let seq = 0
  const list = Array.isArray(data.messages) ? data.messages : []
  for (let idx = 0; idx < list.length; idx += 1) {
    const msg = list[idx]
    if (!msg || typeof msg !== 'object') continue
    const rawRole = String(msg.type || msg.role || '').toLowerCase()
    const text = contentText(msg.content)
    if (!text) continue
    seq += 1
    const msgId = typeof msg.id === 'string' && msg.id ? msg.id : null
    yield {
      key: msgId ? `id:${msgId}` : `idx:${idx}`,
      message_id: msgId,
      parent_key: null,
      parent_message_id: null,
      seq,
      main_seq: seq,
      role: ROLE_MAP[rawRole] ?? 'unknown',
      timestamp: stamp(msg.timestamp),
      changed: null,
      content: text,
      kind: rawRole || 'message',
      ref: { kind: 'gemini_cli_json', index: idx, raw_role: rawRole },
    }
  }
}

export function* groups(filePath, rule) {
  const data = loadSession(filePath)
  const sid = sessionId(filePath, data)
  if (rule.conversation_id == null || rule.conversation_id === sid) {
    const title = data.summary || rule.description || null
    yield [sid, typeof title === 'string' ? title : null, messages(data)]
  }
}
