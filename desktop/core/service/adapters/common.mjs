/**
 * Shared normalization, redaction, timestamp formatting, and JSONL/Zstd reading
 * matching hanlin_service/adapters/_common.py.
 * Reuses core/sensitive-text.mjs as the single source of truth for redaction.
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { cleanSensitiveText } from '../../sensitive-text.mjs'
import { digest, encode, fileSha } from '../vault.mjs'

export const ROLES = new Set(['human', 'assistant', 'tool', 'system', 'unknown'])

export { digest, encode }

export function fingerprint(filePath) {
  return fileSha(String(filePath))
}

export function clean(text) {
  const { text: cleaned, hits } = cleanSensitiveText(text)
  return [cleaned, hits]
}

const SCRUB_PATTERNS = [
  [/<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder\s*>|$)/gi, '[已脱敏/转录中的宿主块]'],
  [/<\/?system-reminder\b[^>]*>/gi, '[宿主提醒标签]'],
  [/\[file-mount:[^\]\r\n]*\]/gi, '[已脱敏/文件挂载提示]'],
  [/(?:https?:\/\/|file:\/\/|sandbox:\/)[^\s<>\]\)"`，。；、]+/gi, '[已脱敏/链接]'],
  [/(?<![\w])[A-Z]:[\\/][^\s<>\]\)"`，。；、]+|(?<![\w:])\/(?:home|Users|mnt|tmp|var|opt)\/[^\s<>\]\)"`]+/gi, '[已脱敏/路径]'],
  [/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{32,}\b/gi, '[已脱敏/标识]'],
  [/(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/g, '[已脱敏/号码]'],
]

export function scrub(text) {
  let [out] = clean(text)
  for (const [expr, replacement] of SCRUB_PATTERNS) {
    out = out.replace(expr, replacement)
  }
  const [, remainingHits] = clean(out)
  if (Object.keys(remainingHits).length > 0 || /<system-reminder(?:\s|>)|\[file-mount:/i.test(out)) {
    throw new Error('出站正文仍含可识别凭据或宿主注入')
  }
  return out
}

function pad2(n) {
  return String(n).padStart(2, '0')
}

function formatUtcIso(secFloat, explicitMicros = null) {
  let wholeSec = Math.floor(secFloat)
  let micros = explicitMicros !== null
    ? explicitMicros
    : Math.round((secFloat - wholeSec) * 1_000_000)
  if (micros >= 1_000_000) {
    wholeSec += 1
    micros -= 1_000_000
  } else if (micros < 0) {
    wholeSec -= 1
    micros += 1_000_000
  }
  const d = new Date(wholeSec * 1000)
  if (Number.isNaN(d.getTime())) return null
  const base =
    `${String(d.getUTCFullYear()).padStart(4, '0')}-` +
    `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T` +
    `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`
  if (micros > 0) {
    return `${base}.${String(micros).padStart(6, '0')}+00:00`
  }
  return `${base}+00:00`
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})$/i

/**
 * Exact parity with Python `_common.stamp`:
 * - numbers (not booleans): UTC ISO-8601 (`+00:00`, with 6-digit microseconds only when fractional != 0)
 * - ISO strings WITH timezone offset: normalized to UTC `+00:00` preserving up to microsecond precision
 * - ISO strings WITHOUT timezone offset or other values: returns null
 */
export function stamp(value, { milliseconds = false } = {}) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const sec = milliseconds ? value / 1000 : value
    return formatUtcIso(sec)
  }
  if (typeof value === 'string' && value.length > 0) {
    const match = ISO_RE.exec(value)
    if (match) {
      const [, y, mo, da, h, mi, s, frac = '', tz] = match
      let micros = 0
      if (frac) {
        const padded = frac.slice(0, 6).padEnd(6, '0')
        micros = Number.parseInt(padded, 10)
      }
      let offsetMinutes = 0
      if (tz.toUpperCase() !== 'Z') {
        const sign = tz[0] === '-' ? -1 : 1
        const cleanTz = tz.slice(1).replace(':', '')
        offsetMinutes = sign * (Number.parseInt(cleanTz.slice(0, 2), 10) * 60 + Number.parseInt(cleanTz.slice(2, 4), 10))
      }
      const utcMs = Date.UTC(
        Number.parseInt(y, 10),
        Number.parseInt(mo, 10) - 1,
        Number.parseInt(da, 10),
        Number.parseInt(h, 10),
        Number.parseInt(mi, 10),
        Number.parseInt(s, 10),
      ) - offsetMinutes * 60_000
      return formatUtcIso(utcMs / 1000, micros)
    }
    // Fallback for valid ISO strings with timezone (e.g. fractional seconds / extended forms)
    if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
      const ms = Date.parse(value)
      if (!Number.isNaN(ms)) {
        return formatUtcIso(ms / 1000)
      }
    }
    return null
  }
  return null
}

export function pointer(value) {
  return String(value).replace(/~/g, '~0').replace(/\//g, '~1')
}

export function textParts(blocks) {
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

export function* jsonlEvents(filePath) {
  const ext = path.extname(String(filePath)).toLowerCase()
  let rawBuf
  if (ext === '.zstd' || ext === '.zst') {
    const compressed = fs.readFileSync(filePath)
    try {
      rawBuf = zlib.zstdDecompressSync(compressed)
    } catch (err) {
      throw new Error(`来源 zstd 压缩数据无效: ${err.message}`)
    }
  } else {
    rawBuf = fs.readFileSync(filePath)
  }

  let start = 0
  let lineNo = 0
  while (start < rawBuf.length) {
    const nl = rawBuf.indexOf(0x0a, start)
    if (nl === -1) {
      // Match Python: trailing partial line without '\n' is ignored.
      break
    }
    lineNo += 1
    const lineBuf = rawBuf.subarray(start, nl + 1)
    start = nl + 1
    let event
    try {
      event = JSON.parse(lineBuf.toString('utf8'))
    } catch (err) {
      throw new Error(`JSONL 第 ${lineNo} 行解析失败: ${err.message}`)
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      throw new Error(`JSONL 第 ${lineNo} 行应为对象`)
    }
    yield [lineNo, event]
  }
}
