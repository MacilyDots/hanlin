/**
 * One authorization projection for every read surface.
 * Exact contract parity with Python hanlin_service/query.py.
 */

import { clean, fingerprint, readGroups, sourcePath } from './adapters/index.mjs'
import { ServiceError, digest, encode, requireCondition } from './vault.mjs'

export const DEFAULT_CONTENT_MAX_CHARS = 12000
export const DEFAULT_CONTENT_MAX_BYTES = 24000
export const MAX_CONTENT_LIMIT_CHARS = 24000
export const DEFAULT_PAGE_MAX_CHARS = 20000
export const DEFAULT_PAGE_MAX_BYTES = 36000
export const DEFAULT_PAGE_JSON_MAX_BYTES = 44000
export const MIN_RESPONSE_CHARS = 256
export const MAX_RESPONSE_CHARS = 48000
export const MAX_RESPONSE_BYTES_CAP = 60000

const PREVIEW_PROVIDER_LABELS = {
  dsh: 'DSH',
  antigravity: 'Antigravity',
  codex: 'Codex',
  chatgpt_official: 'ChatGPT',
  chatgpt_incremental: 'ChatGPT',
}
const PREVIEW_SENSITIVE_FILE_RE = /(?:^|[\s"'`(\\\/])(?:\.credentials(?:\.[A-Za-z0-9_-]+)?|\.env(?:\.[A-Za-z0-9_-]+)?)(?=$|[\s"'`),;:!?\\\/])/gi
const PREVIEW_SENSITIVE_VALUE_RE = new RegExp(
  '(?:api[_-]?key|secret|password|passphrase|credential|private[_-]?key)\\s*[:=：＝]\\s*\\S+' +
  '|(?:token|auth(?:orization)?)\\s*[:=：＝]\\s*(?:bearer\\s+)?[A-Za-z0-9._~+/-]{12,}' +
  '|bearer\\s+[A-Za-z0-9._~+/-]{12,}' +
  '|-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----' +
  '|-----BEGIN [A-Z ]*PRIVATE KEY-----' +
  '|sk-[A-Za-z0-9_-]{16,}' +
  '|AKIA[0-9A-Z]{16}' +
  '|gh[pousr]_[A-Za-z0-9]{20,}' +
  '|xox[baprs]-[A-Za-z0-9-]{10,}' +
  '|(?:密码|密钥|凭据|令牌|口令|私钥)\\s*[:=：＝]\\s*\\S+',
  'gi',
)
const PREVIEW_WHITESPACE_RE = /\s+/g
const TITLE_NOISE_PREFIX_RE = /^(?:<USER_REQUEST>\s*|#+\s*|\[[^\]]{1,24}\]\s*)+/

function safeClean(value) {
  if (typeof value === 'string') return clean(value)[0]
  if (Array.isArray(value)) return value.map(safeClean)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[clean(k)[0]] = safeClean(v)
    }
    return out
  }
  return value
}

export function page(items, args) {
  const offset = args.offset ?? 0
  const limit = args.limit ?? 25
  requireCondition(
    Number.isInteger(offset) && offset >= 0 && Number.isInteger(limit) && limit >= 1 && limit <= 500,
    'INVALID_ARGUMENT',
    'offset 须非负且 limit 须为 1 至 500',
  )
  return { total: items.length, offset, limit, items: items.slice(offset, offset + limit) }
}

export function projection(access, args) {
  const rules = access.select(args.provider ?? null, args.source_id ?? null, args.conversation_id ?? null)
  if (rules.length === 0 && ('provider' in args || 'source_id' in args || 'conversation_id' in args)) {
    throw new ServiceError('ACCESS_DENIED', '访问范围不存在或当前未授权')
  }
  const map = {}
  for (const r of rules) map[r.binding] = r
  return map
}

export function whereBindings(rulesOrBindings, column = 'binding') {
  const keys = Array.isArray(rulesOrBindings) ? rulesOrBindings : Object.keys(rulesOrBindings)
  return keys.length > 0 ? `${column} IN (${keys.map(() => '?').join(',')})` : '0'
}

export function conversation(entry, rule, { includeActivity = false } = {}) {
  const result = {
    provider: rule.provider,
    source_id: rule.source_id,
    project_id: rule.project_id,
    conversation_id: entry.conversation_id,
    title: entry.title ?? null,
    permission_scope: rule.permission_scope,
  }
  if (includeActivity) {
    result.last_active_at = entry.last_active_at ?? null
    result.total_messages = Number(entry.total_messages || 0)
    result.latest_seq = entry.latest_seq !== null && entry.latest_seq !== undefined ? Number(entry.latest_seq) : 0
    result.latest_main_seq = entry.latest_main_seq !== null && entry.latest_main_seq !== undefined ? Number(entry.latest_main_seq) : 0
  }
  return safeClean(result)
}

export function message(row, rule, includeContent = true) {
  const ref = JSON.parse(row.source_reference)
  const result = {
    conversation_id: row.conversation_id,
    node_key: row.node_key,
    message_id: row.message_id ?? null,
    parent_key: row.parent_key ?? null,
    parent_message_id: row.parent_message_id ?? null,
    role: row.role,
    timestamp: row.timestamp ?? null,
    changed: row.changed ?? null,
    seq: Number(row.seq),
    main_seq: row.main_seq !== null && row.main_seq !== undefined ? Number(row.main_seq) : null,
    kind: row.kind ?? null,
    content_hash: row.content_hash ?? null,
    revision: Number(row.revision),
    provider: rule.provider,
    source_id: rule.source_id,
    project_id: rule.project_id,
    message_uid: digest(encode([row.binding, row.conversation_id, row.node_key])),
    raw_role: ref.raw_role ?? null,
    source_reference: ref,
    redactions: JSON.parse(row.redactions),
    sender: row.role,
    content_author: null,
    decision_maker: null,
    effective_time: null,
    extraction_eligible: (row.role === 'human' || row.role === 'assistant') && row.content !== null && row.content !== undefined,
  }
  if (includeContent) {
    result.content = row.role === 'system' ? null : (row.content ?? null)
  }
  return safeClean(result)
}

export function locate(db, access, args) {
  const cid = args.conversation_id
  const rules = projection(access, args)
  const bindingIds = Object.keys(rules)
  const entries = db.prepare(
    `SELECT * FROM conversations WHERE ${whereBindings(bindingIds)} AND conversation_id=?`,
  ).all(...bindingIds, cid)
  requireCondition(entries.length > 0, 'ACCESS_DENIED', '会话不存在或当前未授权')
  requireCondition(entries.length === 1, 'AMBIGUOUS', '多个授权来源含同一会话，需指定 source_id')
  const entry = entries[0]
  return [entry, rules[entry.binding]]
}

export function parseContentSliceArgs(args, { includePageBudget = false } = {}) {
  const contentOffset = args.content_offset ?? 0
  const contentLimit = args.content_limit ?? DEFAULT_CONTENT_MAX_CHARS
  requireCondition(Number.isInteger(contentOffset) && contentOffset >= 0, 'INVALID_ARGUMENT', 'content_offset 必须是非负整数')
  requireCondition(
    Number.isInteger(contentLimit) && contentLimit >= 1 && contentLimit <= MAX_CONTENT_LIMIT_CHARS,
    'INVALID_ARGUMENT',
    `content_limit 须为 1 至 ${MAX_CONTENT_LIMIT_CHARS} 的整数`,
  )
  if (!includePageBudget) return [contentOffset, contentLimit]
  const maxResponseChars = args.max_response_chars ?? DEFAULT_PAGE_MAX_CHARS
  requireCondition(
    Number.isInteger(maxResponseChars) && maxResponseChars >= MIN_RESPONSE_CHARS && maxResponseChars <= MAX_RESPONSE_CHARS,
    'INVALID_ARGUMENT',
    `max_response_chars 须为 ${MIN_RESPONSE_CHARS} 至 ${MAX_RESPONSE_CHARS} 的整数`,
  )
  return [contentOffset, contentLimit, maxResponseChars]
}

function effectiveContentByteCap(charLimit) {
  if (charLimit <= DEFAULT_CONTENT_MAX_CHARS) {
    return Math.min(DEFAULT_CONTENT_MAX_BYTES, Math.max(charLimit * 3, 256))
  }
  return Math.min(MAX_RESPONSE_CHARS, Math.max(DEFAULT_CONTENT_MAX_BYTES, charLimit * 2))
}

function effectivePageByteCaps(maxResponseChars) {
  if (maxResponseChars <= DEFAULT_PAGE_MAX_CHARS) {
    const contentBytes = Math.min(DEFAULT_PAGE_MAX_BYTES, Math.max(maxResponseChars * 3, 512))
    const jsonBytes = Math.min(DEFAULT_PAGE_JSON_MAX_BYTES, contentBytes + 8000)
    return [contentBytes, jsonBytes]
  }
  const contentBytes = Math.min(MAX_RESPONSE_CHARS, Math.max(DEFAULT_PAGE_MAX_BYTES, maxResponseChars * 2))
  const jsonBytes = Math.min(MAX_RESPONSE_BYTES_CAP, contentBytes + 8000)
  return [contentBytes, jsonBytes]
}

function utf8Len(str) {
  return Buffer.byteLength(str, 'utf8')
}

export function sliceBoundedText(text, { offset = 0, maxChars = DEFAULT_CONTENT_MAX_CHARS, maxBytes = null } = {}) {
  const codePoints = Array.from(text)
  const totalChars = codePoints.length
  requireCondition(offset <= totalChars, 'INVALID_ARGUMENT', `content_offset (${offset}) 超出原文总长度 (${totalChars})`)
  const contentSha256 = digest(text)
  const byteCap = maxBytes === null ? effectiveContentByteCap(maxChars) : maxBytes
  let end = Math.min(totalChars, offset + maxChars)
  if (end > offset && utf8Len(codePoints.slice(offset, end).join('')) > byteCap) {
    let low = offset + 1
    let high = end
    let best = offset + 1
    while (low <= high) {
      const mid = (low + high) >> 1
      if (utf8Len(codePoints.slice(offset, mid).join('')) <= byteCap) {
        best = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    end = best
  }
  const chunk = codePoints.slice(offset, end).join('')
  const truncated = end < totalChars
  return {
    content: chunk,
    truncated,
    is_partial: offset > 0 || truncated,
    content_sha256: contentSha256,
    content_offset: offset,
    content_returned_chars: end - offset,
    content_total_chars: totalChars,
    next_content_offset: truncated ? end : null,
  }
}

export function applyContentSlice(item, sliced) {
  if (sliced.is_partial) {
    item.content = sliced.content
    item.truncated = sliced.truncated
    item.content_sha256 = sliced.content_sha256
    item.content_offset = sliced.content_offset
    item.content_returned_chars = sliced.content_returned_chars
    item.content_total_chars = sliced.content_total_chars
    item.next_content_offset = sliced.next_content_offset
  }
  return item
}

function boundedMessagesPage(rows, rule, args) {
  const offset = args.offset ?? 0
  const limit = args.limit ?? 500
  requireCondition(
    Number.isInteger(offset) && offset >= 0 && Number.isInteger(limit) && limit >= 1 && limit <= 500,
    'INVALID_ARGUMENT',
    'offset 须非负且 limit 须为 1 至 500',
  )
  const [contentOffset, contentLimit, maxResponseChars] = parseContentSliceArgs(args, { includePageBudget: true })
  const singleByteCap = effectiveContentByteCap(contentLimit)
  const [pageContentByteCap, pageJsonByteCap] = effectivePageByteCaps(maxResponseChars)

  const total = rows.length
  const windowRows = rows.slice(offset, offset + limit)

  const emitted = []
  let usedContentChars = 0
  let usedContentBytes = 0
  let usedJsonBytes = 0
  let pageTruncated = false
  let nextOffset = null
  let singleSliced = null

  for (const row of windowRows) {
    const msg = message(row, rule)
    const rawContent = msg.content
    if (typeof rawContent === 'string') {
      const rawChars = Array.from(rawContent).length
      const rawBytes = utf8Len(rawContent)
      const remChars = maxResponseChars - usedContentChars
      const remBytes = pageContentByteCap - usedContentBytes

      if (
        emitted.length > 0
        && (rawChars > remChars || rawBytes > remBytes || rawChars > contentLimit || rawBytes > singleByteCap)
      ) {
        pageTruncated = true
        nextOffset = offset + emitted.length
        break
      }

      const effChars = Math.min(contentLimit, maxResponseChars)
      const effBytes = Math.min(singleByteCap, pageContentByteCap)
      const sliced = sliceBoundedText(rawContent, {
        offset: contentOffset,
        maxChars: effChars,
        maxBytes: effBytes,
      })
      applyContentSlice(msg, sliced)
      const itemJsonBytes = utf8Len(encode(msg))
      if (emitted.length > 0 && usedJsonBytes + itemJsonBytes > pageJsonByteCap) {
        pageTruncated = true
        nextOffset = offset + emitted.length
        break
      }

      emitted.push(msg)
      usedContentChars += Array.from(msg.content).length
      usedContentBytes += utf8Len(msg.content)
      usedJsonBytes += itemJsonBytes

      if (sliced.is_partial) {
        singleSliced = sliced
        if (windowRows.length > 1) {
          nextOffset = offset + emitted.length
          if (sliced.truncated || limit > 1) {
            pageTruncated = true
          }
        } else if (sliced.truncated && offset + emitted.length < total) {
          nextOffset = offset + emitted.length
        }
        break
      }
    } else {
      if (contentOffset > 0 && emitted.length === 0) {
        throw new ServiceError('INVALID_ARGUMENT', '空正文不支持非零 content_offset')
      }
      const itemJsonBytes = utf8Len(encode(msg))
      if (emitted.length > 0 && usedJsonBytes + itemJsonBytes > pageJsonByteCap) {
        pageTruncated = true
        nextOffset = offset + emitted.length
        break
      }
      emitted.push(msg)
      usedJsonBytes += itemJsonBytes
    }
  }

  const contentTruncated = Boolean(singleSliced && singleSliced.truncated)
  const truncated = Boolean(pageTruncated || contentTruncated)
  const result = {
    total,
    offset,
    limit,
    returned: emitted.length,
    truncated,
    items: emitted,
  }
  if (singleSliced !== null) {
    result.content_sha256 = singleSliced.content_sha256
    result.content_offset = singleSliced.content_offset
    result.content_returned_chars = singleSliced.content_returned_chars
    result.content_total_chars = singleSliced.content_total_chars
    result.next_content_offset = singleSliced.next_content_offset
  }
  if (nextOffset !== null) {
    result.next_offset = nextOffset
  }
  if (contentTruncated) {
    const continuation = {
      mode: 'content_chunk',
      node_key: emitted[0].node_key,
      offset,
      limit: 1,
      content_offset: singleSliced.next_content_offset,
      content_limit: Math.min(contentLimit, maxResponseChars),
    }
    if (nextOffset !== null) {
      continuation.next_message_offset = nextOffset
    }
    result.continuation = continuation
  } else if (pageTruncated && nextOffset !== null) {
    result.continuation = {
      mode: 'message_page',
      offset: nextOffset,
      limit,
    }
  }
  return result
}

function sanitizePreviewText(text) {
  if (typeof text !== 'string' || !text) return ''
  let [cleaned] = clean(text)
  cleaned = cleaned.replace(PREVIEW_SENSITIVE_VALUE_RE, '[已脱敏/凭据]')
  cleaned = cleaned.replace(PREVIEW_SENSITIVE_FILE_RE, ' [已脱敏/敏感文件]')
  return cleaned
}

function extractSnippet(content, term) {
  const safe = sanitizePreviewText(content)
  if (!safe) return ''
  let pos = safe.indexOf(term)
  if (pos < 0) pos = safe.toLowerCase().indexOf(term.toLowerCase())
  let piece
  let prefix
  let suffix
  if (pos >= 0) {
    const start = Math.max(0, pos - 40)
    const end = Math.min(safe.length, pos + term.length + 100)
    piece = safe.slice(start, end)
    prefix = start > 0 ? '…' : ''
    suffix = end < safe.length ? '…' : ''
  } else {
    piece = safe.slice(0, 140)
    prefix = ''
    suffix = safe.length > 140 ? '…' : ''
  }
  const compact = piece.replace(PREVIEW_WHITESPACE_RE, ' ').trim()
  if (!compact) return ''
  let out = `${prefix}${compact}${suffix}`
  if (out.length > 160) out = `${out.slice(0, 159).trimEnd()}…`
  return safeClean(out)
}

function cleanTitleCandidate(text, maxLen = 48) {
  const safe = sanitizePreviewText(text)
  if (!safe) return ''
  let compact = safe.replace(PREVIEW_WHITESPACE_RE, ' ').trim()
  compact = compact.replace(TITLE_NOISE_PREFIX_RE, '').trim()
  if (!compact) return ''
  return safeClean(compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1).trimEnd()}…`)
}

function resolveConversationTitle(db, binding, cid, provider, cache) {
  const key = `${binding}|${cid}`
  if (cache.has(key)) return cache.get(key)
  const conv = db.prepare('SELECT title FROM conversations WHERE binding=? AND conversation_id=?').get(binding, cid)
  let title = conv && conv.title ? cleanTitleCandidate(conv.title, 48) : ''
  if (!title) {
    const rows = db.prepare(
      `SELECT content FROM revisions
       WHERE binding=? AND conversation_id=? AND is_head=1 AND role='human'
         AND content IS NOT NULL AND length(trim(content))>0
       ORDER BY seq ASC LIMIT 3`,
    ).all(binding, cid)
    for (const row of rows) {
      title = cleanTitleCandidate(row.content, 48)
      if (title) break
    }
  }
  if (!title) {
    const label = PREVIEW_PROVIDER_LABELS[provider] ?? provider
    title = `${label} 历史对话`
  }
  cache.set(key, title)
  return title
}

function searchPreview(db, access, rules, args, term, offset, limit) {
  const targetNeed = offset + limit + 1
  const seenConvs = new Set()
  const picked = []
  const bindingIds = Object.keys(rules)

  const collect = (rows) => {
    for (const r of rows) {
      const rule = rules[r.binding]
      if (!rule) continue
      const cid = r.conversation_id
      if (access.denied(rule, cid)) continue
      const convKey = `${r.binding}|${cid}`
      if (seenConvs.has(convKey)) continue
      seenConvs.add(convKey)
      picked.push(r)
      if (picked.length >= targetNeed) return true
    }
    return false
  }

  const baseClauses = [whereBindings(bindingIds, 'r.binding'), 'r.is_head=1']
  const baseParams = [...bindingIds]
  if ('conversation_id' in args) {
    baseClauses.push('r.conversation_id=?')
    baseParams.push(args.conversation_id)
  }

  if (Array.from(term).length >= 3) {
    const clauses = [...baseClauses, "r.role IN ('human','assistant')", 'instr(r.content,?)>0', 'text_search MATCH ?']
    const params = [...baseParams, term, `"${term.replace(/"/g, '""')}"`]
    const fetchLimit = Math.min(Math.max(targetNeed * 8, 64), 1000)
    const rows = db.prepare(
      `SELECT r.* FROM revisions r JOIN idx.text_search ON r.id=text_search.rowid
       WHERE ${clauses.join(' AND ')}
       ORDER BY r.timestamp DESC, r.id DESC LIMIT ?`,
    ).all(...params, fetchLimit)
    collect(rows)
  } else {
    const cidFilter = args.conversation_id ?? null
    const sql =
      "SELECT r.* FROM revisions r WHERE r.is_head=1 AND r.role='human' " +
      (cidFilter !== null ? 'AND r.conversation_id=? ' : '') +
      'AND instr(r.content,?)>0 ORDER BY r.id DESC'
    const params = cidFilter !== null ? [cidFilter, term] : [term]
    const stmt = db.prepare(sql)
    for (const r of stmt.iterate(...params)) {
      const rule = rules[r.binding]
      if (!rule) continue
      const cid = r.conversation_id
      if (access.denied(rule, cid)) continue
      const convKey = `${r.binding}|${cid}`
      if (seenConvs.has(convKey)) continue
      seenConvs.add(convKey)
      picked.push(r)
      if (picked.length >= targetNeed) break
    }
    if (picked.length < targetNeed) {
      const asstSql =
        'SELECT r.* FROM (' +
        "SELECT * FROM revisions WHERE is_head=1 AND role='assistant' " +
        (cidFilter !== null ? 'AND conversation_id=? ' : '') +
        'ORDER BY id DESC LIMIT 6000' +
        ') r WHERE instr(r.content,?)>0 ORDER BY r.id DESC'
      const asstParams = cidFilter !== null ? [cidFilter, term] : [term]
      const asstStmt = db.prepare(asstSql)
      for (const r of asstStmt.iterate(...asstParams)) {
        const rule = rules[r.binding]
        if (!rule) continue
        const cid = r.conversation_id
        if (access.denied(rule, cid)) continue
        const convKey = `${r.binding}|${cid}`
        if (seenConvs.has(convKey)) continue
        seenConvs.add(convKey)
        picked.push(r)
        if (picked.length >= targetNeed) break
      }
    }
    picked.sort((a, b) => {
      const ta = a.timestamp || ''
      const tb = b.timestamp || ''
      if (ta !== tb) return ta < tb ? 1 : -1
      return Number(b.id) - Number(a.id)
    })
  }

  const hasMore = picked.length > offset + limit
  const pageRows = picked.slice(offset, offset + limit)
  const titleCache = new Map()
  const items = pageRows.map((r) => {
    const rule = rules[r.binding]
    const item = message(r, rule, false)
    item.snippet = extractSnippet(r.content, term)
    item.conversation_title = resolveConversationTitle(db, r.binding, r.conversation_id, rule.provider, titleCache)
    item.provider_label = PREVIEW_PROVIDER_LABELS[rule.provider] ?? rule.provider
    return item
  })
  return {
    total: offset + items.length + (hasMore ? 1 : 0),
    has_more: hasMore,
    offset,
    limit,
    items,
  }
}

export function search(db, access, args) {
  const projected = projection(access, args)
  const rules = {}
  for (const [binding, rule] of Object.entries(projected)) {
    if (!rule.evidence_only) rules[binding] = rule
  }
  requireCondition(
    args.provider !== 'dot' || Object.keys(rules).length > 0 || !access.rules.some((r) => r.evidence_only),
    'ACCESS_DENIED',
    '隔离的 Dot 会话仅支持定向回读',
  )
  const term = args.query
  requireCondition(
    typeof term === 'string' && Array.from(term).length >= 1 && Array.from(term).length <= 500 && !term.includes('\0'),
    'INVALID_ARGUMENT',
    'query 需要 1 至 500 个字符',
  )
  const offset = args.offset ?? 0
  const limit = args.limit ?? 25
  requireCondition(
    Number.isInteger(offset) && offset >= 0 && Number.isInteger(limit) && limit >= 1 && limit <= 500,
    'INVALID_ARGUMENT',
    'offset 须非负且 limit 须为 1 至 500',
  )
  const includePreview = args.include_preview ?? false
  requireCondition(typeof includePreview === 'boolean', 'INVALID_ARGUMENT', 'include_preview 必须是布尔值')
  if (includePreview) {
    return searchPreview(db, access, rules, args, term, offset, limit)
  }

  const bindingIds = Object.keys(rules)
  let joins = ''
  const clauses = [whereBindings(bindingIds, 'r.binding'), 'r.is_head=1', "r.role!='system'", 'instr(r.content,?)>0']
  const params = [...bindingIds, term]
  if (Array.from(term).length >= 3) {
    joins = 'JOIN idx.text_search ON r.id=text_search.rowid'
    clauses.push('text_search MATCH ?')
    params.push(`"${term.replace(/"/g, '""')}"`)
  }
  if ('conversation_id' in args) {
    clauses.push('r.conversation_id=?')
    params.push(args.conversation_id)
  }

  const rowDenials = Object.values(rules).some((rule) =>
    rule.conversation_id === null
    && access.denials.some((d) =>
      d.conversation_id !== null
      && d.provider === rule.provider
      && (d.project === null || d.project === rule.project_id)
      && (d.source_id === null || d.source_id === rule.source_id),
    ),
  )

  const where = clauses.join(' AND ')
  if (!rowDenials) {
    const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM revisions r ${joins} WHERE ${where}`).get(...params)
    const rows = db.prepare(
      `SELECT r.* FROM revisions r ${joins} WHERE ${where}
       ORDER BY r.timestamp DESC,r.id LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset)
    return {
      total: Number(totalRow.cnt),
      offset,
      limit,
      items: rows.map((r) => message(r, rules[r.binding], false)),
    }
  }

  const allRows = db.prepare(
    `SELECT r.* FROM revisions r ${joins} WHERE ${where} ORDER BY r.timestamp DESC,r.id`,
  ).all(...params)
  const allowed = allRows.filter((r) => !access.denied(rules[r.binding], r.conversation_id))
  return {
    total: allowed.length,
    offset,
    limit,
    items: allowed.slice(offset, offset + limit).map((r) => message(r, rules[r.binding], false)),
  }
}

export function trace(row, rule, args = {}) {
  const ref = JSON.parse(row.source_reference)
  requireCondition(row.role !== 'system', 'ACCESS_DENIED', '宿主注入仅可查看时间线元数据')
  const [contentOffset, contentLimit] = parseContentSliceArgs(args || {})
  try {
    const canonical = sourcePath(rule)
    const before = fingerprint(canonical)
    requireCondition(rule.sha256 === null || rule.sha256 === before, 'SOURCE_CHANGED', '原档已不匹配固定授权 SHA-256')
    for (const [cid, , , items] of readGroups({ ...rule, conversation_id: row.conversation_id })) {
      if (cid !== row.conversation_id) continue
      for (const item of items) {
        if (item.key !== row.node_key) continue
        const current = item.content
        const same = (current !== null && current !== undefined ? digest(current) : null) === (row.original_hash ?? null)
        const cleanedCurrent = current !== null && current !== undefined ? clean(current)[0] : null
        requireCondition(
          same && cleanedCurrent === (row.content ?? null) && fingerprint(canonical) === before,
          'EVIDENCE_CHANGED',
          '当前原档无法逐字验证该修订',
        )
        const msg = message(row, rule)
        const rawContent = msg.content
        const result = {
          original_text_verified: true,
          whole_source_digest_matches: ref.sha256 === before,
          message: msg,
          current_locator: safeClean(item.ref),
          truncated: false,
          content_sha256: null,
        }
        if (typeof rawContent === 'string') {
          const sliced = sliceBoundedText(rawContent, { offset: contentOffset, maxChars: contentLimit })
          applyContentSlice(msg, sliced)
          result.truncated = sliced.truncated
          result.content_sha256 = sliced.content_sha256
          if (sliced.is_partial) {
            result.content_offset = sliced.content_offset
            result.content_returned_chars = sliced.content_returned_chars
            result.content_total_chars = sliced.content_total_chars
            result.next_content_offset = sliced.next_content_offset
            result.continuation = sliced.truncated
              ? { content_offset: sliced.next_content_offset, content_limit: contentLimit }
              : null
          }
        } else if (contentOffset > 0) {
          throw new ServiceError('INVALID_ARGUMENT', '空正文不支持非零 content_offset')
        }
        return result
      }
    }
  } catch (err) {
    if (err instanceof ServiceError) throw err
    throw new ServiceError('SOURCE_UNAVAILABLE', '当前原档无法读取或格式已变化')
  }
  throw new ServiceError('EVIDENCE_CHANGED', '当前原档无对应节点')
}

export function dispatch(name, db, access, args) {
  if (name === 'list_conversations') {
    const rules = projection(access, args)
    const bindingIds = Object.keys(rules)
    const sortMode = args.sort ?? 'id'
    requireCondition(sortMode === 'id' || sortMode === 'recent', 'INVALID_ARGUMENT', 'sort 仅支持 id 或 recent')
    if (sortMode === 'recent') {
      const rows = db.prepare(
        `SELECT c.binding, c.conversation_id, c.title,
                MAX(r.timestamp) AS last_active_at,
                COUNT(r.id) AS total_messages,
                MAX(r.seq) AS latest_seq,
                MAX(r.main_seq) AS latest_main_seq
         FROM conversations c
         LEFT JOIN revisions r
           ON r.binding = c.binding
          AND r.conversation_id = c.conversation_id
          AND r.is_head = 1
         WHERE ${whereBindings(bindingIds, 'c.binding')}
         GROUP BY c.binding, c.conversation_id, c.title
         ORDER BY COALESCE(MAX(r.timestamp), '') DESC, c.conversation_id DESC, c.binding`,
      ).all(...bindingIds)
      return page(
        rows
          .filter((r) => !access.denied(rules[r.binding], r.conversation_id))
          .map((r) => conversation(r, rules[r.binding], { includeActivity: true })),
        args,
      )
    }
    const rows = db.prepare(
      `SELECT * FROM conversations WHERE ${whereBindings(bindingIds)} ORDER BY conversation_id,binding`,
    ).all(...bindingIds)
    return page(
      rows
        .filter((r) => !access.denied(rules[r.binding], r.conversation_id))
        .map((r) => conversation(r, rules[r.binding])),
      args,
    )
  }
  if (name === 'search_messages') {
    return search(db, access, args)
  }
  const [entry, rule] = locate(db, access, args)
  if (name === 'get_conversation') {
    return conversation(entry, rule)
  }
  const ids = [entry.binding, entry.conversation_id]
  const version = args.revision ?? null
  requireCondition(version === null || (Number.isInteger(version) && version >= 1), 'INVALID_ARGUMENT', 'revision 必须是正整数')
  const condition = version === null ? 'is_head=1' : 'revision=?'
  const values = version === null ? [] : [version]
  if (name === 'get_messages') {
    const low = args.start ?? 1
    const high = args.end ?? 1000
    const track = args.track ?? 'all'
    requireCondition(
      Number.isInteger(low) && Number.isInteger(high) && low >= 1 && low <= high && high - low < 5000
        && (track === 'all' || track === 'main'),
      'INVALID_ARGUMENT',
      '范围从 1 起且单次最多 5000 个位置',
    )
    const col = track === 'all' ? 'seq' : 'main_seq'
    const rows = db.prepare(
      `SELECT * FROM revisions WHERE binding=? AND conversation_id=? AND ${condition}
       AND ${col} BETWEEN ? AND ? ORDER BY ${col},node_key`,
    ).all(...ids, ...values, low, high)
    const result = boundedMessagesPage(rows, rule, args)
    const tailRow = db.prepare(
      `SELECT max(main_seq) AS m FROM revisions
       WHERE binding=? AND conversation_id=? AND is_head=1 AND role IN ('human','assistant')
       AND length(content)>0`,
    ).get(...ids)
    result.last_eligible_main_seq = tailRow && tailRow.m !== null && tailRow.m !== undefined ? Number(tailRow.m) : null
    return result
  }
  const row = db.prepare(
    `SELECT * FROM revisions WHERE binding=? AND conversation_id=? AND node_key=? AND ${condition}`,
  ).get(...ids, args.node_key, ...values)
  requireCondition(row !== undefined && row !== null, 'NOT_FOUND', '节点或修订不存在')
  return trace(row, rule, args)
}
