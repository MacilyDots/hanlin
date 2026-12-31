/**
 * Read-only adapter for authorized Cline / Roo Code api_conversation_history.json files.
 * Parity with Python hanlin_service/adapters/_cline.py.
 */

import fs from 'node:fs'
import path from 'node:path'
import { stamp } from './common.mjs'

function loadRows(filePath) {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  if (!Array.isArray(data)) {
    throw new Error('Cline/Roo Code 会话 JSON 应为消息数组')
  }
  return data
}

export function checkPath(filePath, rule) {
  if (path.basename(filePath).toLowerCase() !== 'api_conversation_history.json') {
    throw new Error('Cline/Roo Code 会话文件名必须为 api_conversation_history.json')
  }
  if (path.basename(path.dirname(filePath)) !== String(rule.conversation_id)) {
    throw new Error('Cline/Roo Code 任务目录与白名单会话不匹配')
  }
}

function extractContent(content) {
  if (typeof content === 'string') return [content, false]
  if (!Array.isArray(content)) return ['', false]
  const parts = []
  let allToolResults = content.length > 0
  for (const block of content) {
    if (!block || typeof block !== 'object') {
      allToolResults = false
      continue
    }
    if (block.type === 'text' && typeof block.text === 'string' && block.text) {
      parts.push(block.text)
      allToolResults = false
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
    } else {
      allToolResults = false
    }
  }
  return [parts.join('\n'), allToolResults]
}

export function probe(filePath) {
  const rows = loadRows(filePath)
  if (!rows.some((row) => row && typeof row === 'object' && (row.role === 'user' || row.role === 'assistant'))) {
    throw new Error('Cline/Roo Code 会话缺少可导入的 user/assistant 消息')
  }
}

function* messages(rows) {
  let seq = 0
  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx]
    if (!row || typeof row !== 'object') continue
    const rawRole = String(row.role || '').toLowerCase()
    const [text, isToolResult] = extractContent(row.content)
    if (!text) continue
    seq += 1
    let role
    if (isToolResult) role = 'tool'
    else if (rawRole === 'user') role = 'human'
    else if (rawRole === 'assistant') role = 'assistant'
    else if (rawRole === 'system') role = 'system'
    else role = 'unknown'
    yield {
      key: `idx:${idx}`,
      message_id: null,
      parent_key: null,
      parent_message_id: null,
      seq,
      main_seq: seq,
      role,
      timestamp: typeof row.ts === 'number' ? stamp(row.ts, { milliseconds: true }) : stamp(row.timestamp),
      changed: null,
      content: text,
      kind: isToolResult ? `${rawRole}/tool_result` : (rawRole || 'message'),
      ref: { kind: 'cline_json', index: idx, raw_role: rawRole },
    }
  }
}

export function* groups(filePath, rule) {
  const rows = loadRows(filePath)
  const cid = rule.conversation_id ? String(rule.conversation_id) : path.basename(path.dirname(filePath))
  yield [cid, rule.description ?? null, messages(rows)]
}
