/**
 * Read-only multi-version SQLite adapter for Cursor state.vscdb stores.
 * Uses Node.js 24 built-in node:sqlite (readOnly: true).
 * Parity with Python hanlin_service/adapters/_cursor.py (including Cursor 0.45+
 * fullConversationHeadersOnly ordering and duplicate key dedup).
 */

import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { stamp } from './common.mjs'

function decodeJson(raw) {
  let text = raw
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    text = Buffer.from(raw).toString('utf8')
  }
  if (typeof text !== 'string' || !text.trim()) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function tableExists(db, name) {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(name)
  return Boolean(row)
}

function openReadOnly(filePath) {
  const uri = `${pathToFileURL(path.resolve(filePath)).href}?mode=ro&immutable=1`
  return new DatabaseSync(uri, { readOnly: true })
}

function extractSessions(filePath) {
  const sessions = []
  let db
  try {
    db = openReadOnly(filePath)
    if (tableExists(db, 'cursorDiskKV')) {
      const composerRows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'").all()
      for (const row of composerRows) {
        const data = decodeJson(row.value)
        if (!data || typeof data !== 'object') continue
        const cid = String(data.composerId || String(row.key).split(':', 2)[1] || '').trim()
        if (!cid) continue
        const title = data.name || data.title || null
        const msgs = []

        if (Array.isArray(data.conversation) && data.conversation.length > 0) {
          for (let idx = 0; idx < data.conversation.length; idx += 1) {
            const item = data.conversation[idx]
            if (!item || typeof item !== 'object') continue
            const text = item.text || item.rawText || ''
            if (typeof text !== 'string' || !text.trim()) continue
            const role = (item.type === 1 || item.type === 'user' || item.type === 'human') ? 'human' : 'assistant'
            msgs.push([item.bubbleId || `idx:${idx}`, role, text, item.createdAt ?? null])
          }
        }

        if (msgs.length === 0) {
          const bubbleRows = db.prepare('SELECT key, value FROM cursorDiskKV WHERE key LIKE ?').all(`bubbleId:${cid}:%`)
          const bubbleMap = new Map()
          for (const brow of bubbleRows) {
            const bdata = decodeJson(brow.value)
            if (!bdata || typeof bdata !== 'object') continue
            const text = bdata.text || bdata.rawText || ''
            if (typeof text !== 'string' || !text.trim()) continue
            const bid = String(bdata.bubbleId || String(brow.key).split(':').at(-1) || '')
            const role = (bdata.type === 1 || bdata.type === 'user' || bdata.type === 'human') ? 'human' : 'assistant'
            bubbleMap.set(bid, [bid, role, text, bdata.createdAt ?? null])
          }
          const headers = Array.isArray(data.fullConversationHeadersOnly) ? data.fullConversationHeadersOnly : []
          const used = new Set()
          for (const hdr of headers) {
            const bid = hdr && typeof hdr === 'object' ? String(hdr.bubbleId || '') : ''
            if (bid && bubbleMap.has(bid) && !used.has(bid)) {
              msgs.push(bubbleMap.get(bid))
              used.add(bid)
            }
          }
          const remaining = [...bubbleMap.entries()]
            .filter(([bid]) => !used.has(bid))
            .map(([, val]) => val)
            .sort((a, b) => String(a[3] ?? '').localeCompare(String(b[3] ?? '')))
          msgs.push(...remaining)
        }

        if (msgs.length > 0) {
          sessions.push([cid, typeof title === 'string' ? title : null, msgs])
        }
      }
    }

    if (tableExists(db, 'ItemTable')) {
      const row = db.prepare("SELECT value FROM ItemTable WHERE key='workbench.panel.aichat.view.aichat.chatdata' LIMIT 1").get()
      if (row) {
        const data = decodeJson(row.value)
        const tabs = data && typeof data === 'object' && Array.isArray(data.tabs) ? data.tabs : []
        for (let tidx = 0; tidx < tabs.length; tidx += 1) {
          const tab = tabs[tidx]
          if (!tab || typeof tab !== 'object') continue
          const cid = String(tab.tabId || tab.id || `cursor-tab-${tidx}`).trim()
          const title = tab.chatTitle || tab.title || null
          const msgs = []
          const bubbles = Array.isArray(tab.bubbles) ? tab.bubbles : []
          for (let bidx = 0; bidx < bubbles.length; bidx += 1) {
            const bubble = bubbles[bidx]
            if (!bubble || typeof bubble !== 'object') continue
            const text = bubble.text || bubble.rawText || ''
            if (typeof text !== 'string' || !text.trim()) continue
            const btype = String(bubble.type || '').toLowerCase()
            const role = (btype === 'user' || btype === 'human') ? 'human' : 'assistant'
            msgs.push([bubble.id || `b:${bidx}`, role, text, bubble.createdAt ?? null])
          }
          if (msgs.length > 0) {
            sessions.push([cid, typeof title === 'string' ? title : null, msgs])
          }
        }
      }
    }
  } finally {
    try { db?.close() } catch {}
  }
  return sessions
}

function* toRows(cid, msgs) {
  const seenKeys = new Set()
  let seq = 0
  for (const [rawMid, role, text, tsRaw] of msgs) {
    seq += 1
    const mid = String(rawMid)
    const baseKey = `cursor:${mid}`
    const key = seenKeys.has(baseKey) ? `${baseKey}#${seq}` : baseKey
    seenKeys.add(key)
    const ts = typeof tsRaw === 'number' ? stamp(tsRaw, { milliseconds: true }) : stamp(tsRaw)
    yield {
      key,
      message_id: mid,
      parent_key: null,
      parent_message_id: null,
      seq,
      main_seq: seq,
      role,
      timestamp: ts,
      changed: null,
      content: text,
      kind: `cursor/${role}`,
      ref: { kind: 'cursor_vscdb', conversation_id: cid, bubble_id: mid, raw_role: role },
    }
  }
}

export function probe(filePath, rule) {
  const ext = path.extname(filePath).toLowerCase()
  if (ext !== '.vscdb' && ext !== '.sqlite' && ext !== '.db') {
    throw new Error('Cursor 会话存储须为 state.vscdb SQLite 文件')
  }
  const sessions = extractSessions(filePath)
  if (sessions.length === 0) {
    throw new Error('Cursor state.vscdb 中未找到可导入对话')
  }
  if (rule.conversation_id != null && !sessions.some(([cid]) => cid === rule.conversation_id)) {
    throw new Error('Cursor state.vscdb 中未找到授权会话')
  }
}

export function* groups(filePath, rule) {
  const required = rule.conversation_id ?? null
  for (const [cid, title, msgs] of extractSessions(filePath)) {
    if (required === null || required === cid) {
      yield [cid, title, toRows(cid, msgs)]
    }
  }
}
