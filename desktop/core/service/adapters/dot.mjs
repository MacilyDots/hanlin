/**
 * Dot source anchors preserve raw role labels; sender attribution is strictly 'unknown'.
 * Excluded from full-text search and memory extraction/proposals.
 * Exact parity with Python hanlin_service/adapters/_dot.py.
 */

import fs from 'node:fs'
import path from 'node:path'
import { digest, encode, stamp } from './common.mjs'
import { readZipFile } from './zip-reader.mjs'

const MD_HEADER_RE = /^## (user|assistant|tool) \| (\S+)(?: \| (\S+))?$/gm
const ZIP_ID_RE = /^(?:official-dot-room-)?(\d+)$/
const ZIP_MEMBER = 'group_chats.json'

function manualJson(filePath, cid) {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  if (data.conversation_id !== cid) {
    throw new Error('Dot JSON 会话标识与授权不同')
  }
  if (!Array.isArray(data.messages) || data.messages.length === 0) {
    throw new Error('没有 Dot 消息')
  }
  return data
}

function manualMd(filePath) {
  let text = fs.readFileSync(filePath, 'utf8')
  if (text.startsWith('\uFEFF')) text = text.slice(1)
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (!text.startsWith('# ')) {
    throw new Error('Dot Markdown 首行应为标题')
  }
  const headers = [...text.matchAll(MD_HEADER_RE)]
  if (headers.length === 0) {
    throw new Error('没有 Dot 消息')
  }
  return [text, headers]
}

function countNewlines(str, start, end) {
  let count = 0
  for (let i = start; i < end; i += 1) {
    if (str.charCodeAt(i) === 10) count += 1
  }
  return count
}

function stripNewlines(str) {
  let s = 0
  let e = str.length
  while (s < e && str.charCodeAt(s) === 10) s += 1
  while (e > s && str.charCodeAt(e - 1) === 10) e -= 1
  return str.slice(s, e)
}

function manualRecords(filePath, cid) {
  let rows
  let title
  if (path.extname(filePath).toLowerCase() === '.json') {
    const data = manualJson(filePath, cid)
    rows = data.messages.map((row, index) => [
      row.role,
      row.timestamp ?? null,
      row.message_id ?? null,
      row.parent_message_id ?? null,
      row.content,
      { kind: 'json', pointer: `/messages/${index}` },
    ])
    title = data.title ?? null
  } else {
    const [text, headers] = manualMd(filePath)
    title = text.split('\n', 1)[0].slice(2)
    rows = []
    for (let index = 0; index < headers.length; index += 1) {
      const header = headers[index]
      const end = index + 1 < headers.length ? headers[index + 1].index : text.length
      const body = stripNewlines(text.slice(header.index + header[0].length, end))
      rows.push([
        header[1],
        header[2],
        header[3] ?? null,
        null,
        body,
        {
          kind: 'dot_md',
          line: countNewlines(text, 0, header.index) + 1,
          last_line: countNewlines(text, 0, end) + (end > 0 && text.charCodeAt(end - 1) !== 10 ? 1 : 0),
        },
      ])
    }
  }
  const records = []
  for (let i = 0; i < rows.length; i += 1) {
    const seq = i + 1
    const [role, rawWhen, mid, parent, body, ref] = rows[i]
    if ((role !== 'user' && role !== 'assistant' && role !== 'tool') || typeof body !== 'string') {
      throw new Error('Dot 消息角色或正文无效')
    }
    const when = stamp(rawWhen)
    const key = typeof mid === 'string' && mid
      ? mid
      : `content:${digest(encode([role, when, body]))}`
    records.push({
      key,
      message_id: mid,
      parent_key: parent,
      parent_message_id: parent,
      seq,
      main_seq: seq,
      role: 'unknown',
      timestamp: when,
      changed: null,
      content: body,
      kind: 'manual',
      ref: { ...ref, raw_role: role, role_evidence: 'quoted_manual_fragment' },
    })
  }
  return [title, records]
}

function readRoom(filePath, cid) {
  const match = ZIP_ID_RE.exec(cid)
  if (!match) {
    throw new Error('Dot ZIP 会话标识应为非负索引或 official-dot-room-N')
  }
  const index = Number.parseInt(match[1], 10)
  const archive = readZipFile(filePath)
  const matching = archive.entries().filter((e) => e.filename === ZIP_MEMBER)
  if (matching.length !== 1) {
    throw new Error('Dot ZIP 应包含唯一的 group_chats.json')
  }
  const info = matching[0]
  if (info.isEncrypted) {
    throw new Error('Dot ZIP 会话成员已加密')
  }
  const payload = JSON.parse(archive.readEntry(info).toString('utf8'))
  const rooms = payload?.chats
  if (!Array.isArray(rooms) || index >= rooms.length) {
    throw new Error('Dot ZIP 缺少授权会话')
  }
  const room = rooms[index]
  if (!room || !Array.isArray(room.messages)) {
    throw new Error('Dot ZIP 会话缺少 messages 数组')
  }
  return [index, room]
}

function zipRecords(filePath, cid) {
  const [index, room] = readRoom(filePath, cid)
  const located = room.messages.map((raw, position) => [stamp(raw?.created_at), position, raw])
  located.sort((a, b) => {
    const ta = a[0] || ''
    const tb = b[0] || ''
    if (ta < tb) return -1
    if (ta > tb) return 1
    return a[1] - b[1]
  })
  const records = []
  for (let i = 0; i < located.length; i += 1) {
    const seq = i + 1
    const [when, position, raw] = located[i]
    const ref = {
      kind: 'zip_json',
      member: ZIP_MEMBER,
      pointer: `/chats/${index}/messages/${position}`,
      raw_role: raw?.role ?? null,
      role_evidence: 'no_sender_discriminator',
    }
    const text = raw?.text
    records.push({
      key: `dot-message:${position}`,
      message_id: null,
      parent_key: null,
      parent_message_id: null,
      seq,
      main_seq: seq,
      role: 'unknown',
      timestamp: when,
      changed: stamp(raw?.updated_at),
      content: typeof text === 'string' ? text : null,
      kind: 'dot_group_message',
      ref,
    })
  }
  return [room.name ?? null, records]
}

export function probe(filePath, rule) {
  const cid = rule.conversation_id
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.zip') {
    readRoom(filePath, cid)
  } else if (ext === '.json') {
    manualJson(filePath, cid)
  } else {
    manualMd(filePath)
  }
}

export function* groups(filePath, rule) {
  const cid = rule.conversation_id
  const [title, records] = path.extname(filePath).toLowerCase() === '.zip'
    ? zipRecords(filePath, cid)
    : manualRecords(filePath, cid)
  yield [cid, title, records]
}
