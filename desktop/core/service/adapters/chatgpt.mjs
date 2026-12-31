/**
 * Official exports and incremental archives share the ChatGPT graph format.
 * Uses pure-JS ZIP reader supporting Central Directory, UTF-8 bit 11, Data Descriptor (bit 3), and ZIP64.
 * Exact parity with Python hanlin_service/adapters/_chatgpt.py.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pointer, stamp } from './common.mjs'
import { readZipFile } from './zip-reader.mjs'

const SHARD_RE = /^conversations(?:-\d+)?\.json$/i
const ROLES_MAP = { user: 'human', assistant: 'assistant', tool: 'tool', system: 'system' }

function shards(archive) {
  const found = archive.entries().filter(
    (info) => !info.isDir && SHARD_RE.test(path.posix.basename(info.filename)),
  )
  if (found.length === 0) {
    throw new Error('ChatGPT ZIP 缺少 conversations JSON 成员')
  }
  const uniqueNames = new Set(found.map((info) => info.filename))
  if (uniqueNames.size !== found.length) {
    throw new Error('ChatGPT ZIP 的会话成员名重复')
  }
  if (found.some((info) => info.isEncrypted)) {
    throw new Error('ChatGPT ZIP 的会话成员已加密')
  }
  return found
}

function jsonConversations(filePath) {
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  if (Array.isArray(data)) return [data, '']
  if (data && typeof data === 'object' && Object.hasOwn(data, 'conversations')) {
    if (!Array.isArray(data.conversations)) {
      throw new Error('ChatGPT conversations 应为数组')
    }
    return [data.conversations, '/conversations']
  }
  if (data && typeof data === 'object') {
    return [[data], null]
  }
  throw new Error('ChatGPT JSON 应为会话对象或数组')
}

function* sessions(filePath) {
  if (path.extname(filePath).toLowerCase() === '.zip') {
    const archive = readZipFile(filePath)
    for (const info of shards(archive)) {
      const values = JSON.parse(archive.readEntry(info).toString('utf8'))
      if (!Array.isArray(values)) {
        throw new Error('ChatGPT ZIP 的会话成员应为数组')
      }
      for (let index = 0; index < values.length; index += 1) {
        yield [values[index], { kind: 'zip_json', member: info.filename, pointer: `/${index}` }]
      }
    }
    return
  }
  const [conversations, prefix] = jsonConversations(filePath)
  for (let index = 0; index < conversations.length; index += 1) {
    yield [conversations[index], { kind: 'json', pointer: prefix !== null ? `${prefix}/${index}` : '' }]
  }
}

export function probe(filePath, rule) {
  const required = rule.conversation_id ?? null
  let found = false
  for (const [conv] of sessions(filePath)) {
    if (!conv || typeof conv !== 'object' || Array.isArray(conv)) {
      throw new Error('ChatGPT 会话应为对象')
    }
    if (required !== null && required !== (conv.conversation_id || conv.id)) {
      continue
    }
    if (!conv.mapping || typeof conv.mapping !== 'object' || Array.isArray(conv.mapping)) {
      throw new Error('ChatGPT JSON 缺少会话 mapping 对象')
    }
    found = true
  }
  if (required !== null && !found) {
    throw new Error('ChatGPT 来源缺少授权会话')
  }
}

function* messages(conv, ref) {
  const mapping = conv.mapping
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
    throw new Error('ChatGPT 会话缺少 mapping 对象')
  }
  let current = conv.current_node ?? null
  const chain = []
  const seen = new Set()
  while (current !== null && Object.hasOwn(mapping, current) && !seen.has(current)) {
    seen.add(current)
    chain.push(current)
    current = mapping[current]?.parent ?? null
  }
  const position = new Map()
  chain.reverse().forEach((k, idx) => position.set(k, idx + 1))

  let seq = 0
  for (const [key, node] of Object.entries(mapping)) {
    seq += 1
    const message = (node && node.message) || {}
    const content = message.content || {}
    const role = (message.author && message.author.role) ?? null
    const kind = content.content_type ?? null
    let text = null
    if (
      (kind === 'text' || kind === 'multimodal_text')
      && (role === 'user' || role === 'assistant' || role === 'tool')
      && !(message.metadata && message.metadata.is_visually_hidden_from_conversation)
    ) {
      const parts = Array.isArray(content.parts)
        ? content.parts.filter((part) => typeof part === 'string')
        : []
      text = parts.join('\n') || null
    }
    const parent = node?.parent ?? null
    const parentId = parent !== null ? (mapping[parent]?.message?.id ?? null) : null
    const location = {
      ...ref,
      pointer: `${ref.pointer}/mapping/${pointer(key)}`,
      raw_role: role,
    }
    yield {
      key,
      message_id: message.id ?? null,
      parent_key: parent,
      parent_message_id: parentId,
      seq,
      main_seq: position.get(key) ?? null,
      role: ROLES_MAP[role] ?? 'unknown',
      timestamp: stamp(message.create_time),
      changed: stamp(message.update_time),
      content: text,
      kind,
      ref: location,
    }
  }
}

export function* groups(filePath, rule) {
  const allowedCid = rule.conversation_id ?? null
  for (const [conv, ref] of sessions(filePath)) {
    const cid = conv?.conversation_id || conv?.id
    if (typeof cid === 'string' && cid && (allowedCid === null || allowedCid === cid)) {
      yield [cid, conv.title ?? null, messages(conv, ref)]
    }
  }
}
