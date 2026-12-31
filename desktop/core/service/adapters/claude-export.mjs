/**
 * Read-only adapter for official Claude.ai export archives (zip / conversations.json).
 * Parity with Python hanlin_service/adapters/_claude_export.py.
 */

import fs from 'node:fs'
import path from 'node:path'
import { stamp } from './common.mjs'
import { readZipFile } from './zip-reader.mjs'

const SHARD_RE = /^conversations(?:-\d+)?\.json$/i
const ROLE_MAP = {
  human: 'human',
  user: 'human',
  assistant: 'assistant',
  tool: 'tool',
  system: 'system',
}

function shards(archive) {
  const found = archive.entries().filter(
    (info) => !info.isDir && SHARD_RE.test(path.posix.basename(info.filename)),
  )
  if (found.length === 0) {
    throw new Error('Claude 导出 ZIP 缺少 conversations.json 成员')
  }
  const uniqueNames = new Set(found.map((info) => info.filename))
  if (uniqueNames.size !== found.length) {
    throw new Error('Claude 导出 ZIP 的会话成员名重复')
  }
  if (found.some((info) => info.isEncrypted)) {
    throw new Error('Claude 导出 ZIP 的会话成员已加密')
  }
  return found
}

function* sessions(filePath) {
  if (path.extname(filePath).toLowerCase() === '.zip') {
    const archive = readZipFile(filePath)
    for (const info of shards(archive)) {
      const values = JSON.parse(archive.readEntry(info).toString('utf8'))
      if (!Array.isArray(values)) {
        throw new Error('Claude 导出 ZIP 的会话成员应为数组')
      }
      for (let idx = 0; idx < values.length; idx += 1) {
        yield [values[idx], { kind: 'claude_export_zip', member: info.filename, pointer: `/${idx}` }]
      }
    }
    return
  }
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  if (Array.isArray(data)) {
    for (let idx = 0; idx < data.length; idx += 1) {
      yield [data[idx], { kind: 'claude_export_json', pointer: `/${idx}` }]
    }
    return
  }
  if (data && typeof data === 'object' && Array.isArray(data.chat_messages)) {
    yield [data, { kind: 'claude_export_json', pointer: '' }]
    return
  }
  throw new Error('Claude 导出 JSON 应为会话数组或含 chat_messages 的对象')
}

function messageText(msg) {
  if (typeof msg.text === 'string' && msg.text) return msg.text
  if (Array.isArray(msg.content)) {
    const parts = []
    for (const block of msg.content) {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text) {
        parts.push(block.text)
      }
    }
    return parts.join('\n')
  }
  return ''
}

export function probe(filePath, rule) {
  const required = rule.conversation_id ?? null
  let found = false
  for (const [conv] of sessions(filePath)) {
    if (!conv || typeof conv !== 'object' || Array.isArray(conv)) {
      throw new Error('Claude 导出会话应为对象')
    }
    const cid = conv.uuid || conv.id
    if (required !== null && cid !== required) continue
    if (!Array.isArray(conv.chat_messages)) {
      throw new Error('Claude 导出会话缺少 chat_messages 数组')
    }
    found = true
  }
  if (required !== null && !found) {
    throw new Error('Claude 导出缺少授权会话')
  }
}

function* messages(conv, ref) {
  let seq = 0
  const list = Array.isArray(conv.chat_messages) ? conv.chat_messages : []
  for (let idx = 0; idx < list.length; idx += 1) {
    const msg = list[idx]
    if (!msg || typeof msg !== 'object') continue
    const text = messageText(msg)
    if (!text) continue
    seq += 1
    const sender = String(msg.sender || msg.role || '').toLowerCase()
    const msgId = typeof (msg.uuid || msg.id) === 'string' ? (msg.uuid || msg.id) : null
    yield {
      key: msgId ? `uuid:${msgId}` : `idx:${idx}`,
      message_id: msgId,
      parent_key: null,
      parent_message_id: null,
      seq,
      main_seq: seq,
      role: ROLE_MAP[sender] ?? 'unknown',
      timestamp: stamp(msg.created_at),
      changed: stamp(msg.updated_at),
      content: text,
      kind: sender || 'message',
      ref: { ...ref, pointer: `${ref.pointer}/chat_messages/${idx}`, raw_role: sender },
    }
  }
}

export function* groups(filePath, rule) {
  for (const [conv, ref] of sessions(filePath)) {
    const cid = conv?.uuid || conv?.id
    if (typeof cid === 'string' && cid && (rule.conversation_id == null || rule.conversation_id === cid)) {
      const title = conv.name || conv.title || null
      yield [cid, typeof title === 'string' ? title : null, messages(conv, ref)]
    }
  }
}
