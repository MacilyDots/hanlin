/**
 * Authoritative read-only memory projection and isolated pending proposal queue.
 * Exact contract parity with Python hanlin_service/memory.py, plus optional
 * governance.sqlite read/proposal integration when present.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { clean, registeredProviders } from './adapters/index.mjs'
import * as query from './query.mjs'
import { IDENTIFIER, ServiceError, atomicJson, digest, encode, now, pathsEqual, requireCondition } from './vault.mjs'

export const MEMORY_VERSION = 1
export const MEMORY_LAYERS = Object.freeze(['M0', 'M1', 'M2', 'M3', 'M4'])
export const MEMORY_KINDS = Object.freeze(['Claim', 'Fact', 'Hypothesis', 'Decision', 'Verdict', 'Rule'])
export const LAYER_PRIORITY = Object.freeze({ M4: 4, M3: 3, M2: 2, M1: 1, M0: 0 })
export const MAX_TITLE_CHARS = 160
export const MAX_CONTENT_CHARS = 2000
export const MAX_RATIONALE_CHARS = 500
export const MAX_AGENT_NAME_CHARS = 64
export const PROPOSAL_ID_PREFIX = 'prop-'

const SPLIT_RE = /[^\p{L}\p{N}_\u4e00-\u9fff-]+/u
const WHITESPACE_RE = /\s+/gu
const CJK_SPACE_RE = /(?<=[\u4e00-\u9fff])\s+|\s+(?=[\u4e00-\u9fff])/gu
const PUNCT_OR_SPACE_RE = /[\s\p{P}]/u
const CONFIG_KEYS = new Set(['path', 'allowed_projects', 'proposal_queue_dir'])

export function layerAllowsKind(layer, kind) {
  if (!MEMORY_LAYERS.includes(layer) || !MEMORY_KINDS.includes(kind)) return false
  if (layer === 'M0') return kind === 'Fact' || kind === 'Claim'
  if (layer === 'M4') return kind === 'Rule'
  if (layer === 'M3') return kind !== 'Rule'
  return true
}

export function validateMemoryStoreConfig(raw) {
  if (raw === null || raw === undefined) return null
  requireCondition(
    typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).every((k) => CONFIG_KEYS.has(k)),
    'CONFIG_INVALID',
    'memory_store 配置必须是仅含受支持字段的对象',
  )
  const pathRaw = raw.path
  requireCondition(
    typeof pathRaw === 'string' && pathRaw.length > 0 && pathRaw.length < 32768
      && !pathRaw.includes('\0') && path.isAbsolute(pathRaw),
    'CONFIG_INVALID',
    'memory_store.path 必须是绝对路径',
  )
  const projectsRaw = raw.allowed_projects
  requireCondition(
    Array.isArray(projectsRaw) && projectsRaw.length > 0,
    'CONFIG_INVALID',
    'memory_store.allowed_projects 必须是非空项目列表',
  )
  const allowedProjects = []
  const seen = new Set()
  for (const item of projectsRaw) {
    requireCondition(
      typeof item === 'string' && IDENTIFIER.test(item),
      'CONFIG_INVALID',
      'memory_store.allowed_projects 包含无效项目标识',
    )
    if (!seen.has(item)) {
      seen.add(item)
      allowedProjects.push(item)
    }
  }
  const queueRaw = raw.proposal_queue_dir ?? null
  if (queueRaw !== null) {
    requireCondition(
      typeof queueRaw === 'string' && queueRaw.length > 0 && queueRaw.length < 32768
        && !queueRaw.includes('\0') && path.isAbsolute(queueRaw),
      'CONFIG_INVALID',
      'memory_store.proposal_queue_dir 必须是绝对路径',
    )
  }
  return {
    path: pathRaw,
    allowed_projects: allowedProjects,
    proposal_queue_dir: queueRaw,
  }
}

function safeClean(value, counts = null) {
  if (typeof value === 'string') {
    const [cleaned, redactions] = clean(value)
    if (counts !== null) {
      for (const [k, c] of Object.entries(redactions)) {
        counts[k] = (counts[k] ?? 0) + c
      }
    }
    return cleaned
  }
  if (Array.isArray(value)) return value.map((item) => safeClean(item, counts))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[String(k)] = safeClean(v, counts)
    }
    return out
  }
  return value
}

function normalizeText(text) {
  return String(text || '').trim().replace(WHITESPACE_RE, ' ').toLowerCase()
}

export function textFingerprint(text) {
  const normalized = String(text ?? '').normalize('NFKC').toLowerCase()
  const chars = []
  for (const ch of normalized) {
    chars.push(PUNCT_OR_SPACE_RE.test(ch) ? ' ' : ch)
  }
  let collapsed = chars.join('').replace(WHITESPACE_RE, ' ').trim()
  collapsed = collapsed.replace(CJK_SPACE_RE, '')
  if (!collapsed) {
    collapsed = normalized.replace(WHITESPACE_RE, ' ').trim()
  }
  return digest(collapsed)
}

export function parseSourceIdentity(entry) {
  const source = entry.source && typeof entry.source === 'object' ? entry.source : {}
  const ref = source.ref
  let provider = null
  let sourceId = null
  const known = new Set(registeredProviders())
  if (typeof ref === 'string' && ref.includes('/')) {
    const parts = ref.split('/').filter(Boolean)
    if (parts.length >= 2 && known.has(parts[1])) {
      provider = parts[1]
      if (parts.length >= 3) sourceId = parts[2]
    } else if (parts.length >= 1 && known.has(parts[0])) {
      provider = parts[0]
      if (parts.length >= 2) sourceId = parts[1]
    }
  }
  let sessionId = entry.sessionId
  if (typeof sessionId !== 'string' || !sessionId) {
    const cand = source.sessionId
    sessionId = typeof cand === 'string' && cand ? cand : null
  }
  return [provider, sourceId, sessionId]
}

export function sourceCitation(entry) {
  const [provider, sourceId, sessionId] = parseSourceIdentity(entry)
  const source = entry.source && typeof entry.source === 'object' ? safeClean(entry.source, {}) : null
  const hint = provider && sessionId
    ? { provider, source_id: sourceId, conversation_id: sessionId }
    : null
  return {
    memory_id: entry.id ?? null,
    logical_id: entry.logicalId ?? null,
    project_id: entry.projectId ?? null,
    layer: entry.layer ?? null,
    kind: entry.kind || entry.type || null,
    session_id: sessionId,
    source,
    evidence_hint: hint,
    updated_at: entry.updatedAt ?? null,
  }
}

function entryFingerprint(projected) {
  const basis = String(projected.content || '').trim() || String(projected.title || '').trim()
  return textFingerprint(basis)
}

function mergeDedupedProjection(winner, duplicates) {
  if (!duplicates || duplicates.length === 0) return winner
  const dedupedIds = []
  const mergedSources = []
  for (const dupEntry of duplicates) {
    if (typeof dupEntry.id === 'string' && dupEntry.id) dedupedIds.push(dupEntry.id)
    mergedSources.push(sourceCitation(dupEntry))
  }
  winner.deduped_ids = dedupedIds
  winner.merged_sources = mergedSources
  return winner
}

export function compareSortKey(a, b) {
  const la = LAYER_PRIORITY[String(a.layer || 'M0')] ?? 0
  const lb = LAYER_PRIORITY[String(b.layer || 'M0')] ?? 0
  if (la !== lb) return lb - la
  const lockA = a.locked ? 1 : 0
  const lockB = b.locked ? 1 : 0
  if (lockA !== lockB) return lockB - lockA
  const updA = Number.isInteger(a.updatedAt) ? a.updatedAt : 0
  const updB = Number.isInteger(b.updatedAt) ? b.updatedAt : 0
  if (updA !== updB) return updB - updA
  const idA = String(a.id || '')
  const idB = String(b.id || '')
  return idA < idB ? -1 : idA > idB ? 1 : 0
}

function projectEntry(entry, { includeEvidenceHint = false } = {}) {
  const redactions = {}
  const title = safeClean(String(entry.title || ''), redactions)
  const content = safeClean(String(entry.content || ''), redactions)
  const source = entry.source && typeof entry.source === 'object' ? safeClean(entry.source, redactions) : null
  const [provider, sourceId, sessionId] = parseSourceIdentity(entry)
  const result = {
    id: entry.id ?? null,
    logical_id: entry.logicalId ?? null,
    project_id: entry.projectId ?? null,
    layer: entry.layer ?? null,
    kind: entry.kind || entry.type || null,
    title,
    content,
    scope: entry.scope ?? 'project',
    status: entry.status ?? null,
    approval: entry.approval ?? null,
    verification: entry.verification || entry.verified || null,
    locked: Boolean(entry.locked),
    version: entry.version ?? 1,
    session_id: sessionId,
    source,
    created_at: entry.createdAt ?? null,
    updated_at: entry.updatedAt ?? null,
    valid_at: entry.validAt ?? null,
    redactions,
  }
  if (includeEvidenceHint) {
    result.evidence_hint = provider && sessionId
      ? { provider, source_id: sourceId, conversation_id: sessionId }
      : null
  }
  return result
}

function dedupeEntries(entries) {
  const ordered = entries.slice().sort(compareSortKey)
  const groups = new Map()
  const orderKeys = []
  let dedupedCount = 0
  for (const entry of ordered) {
    const projected = projectEntry(entry)
    const fp = entryFingerprint(projected)
    if (!groups.has(fp)) {
      groups.set(fp, [entry, projected, []])
      orderKeys.push(fp)
    } else {
      groups.get(fp)[2].push(entry)
      dedupedCount += 1
    }
  }
  return [orderKeys.map((fp) => groups.get(fp)), dedupedCount]
}

function boundMemoryPage(items) {
  let truncated = false
  const bounded = []
  for (const item of items) {
    const content = item.content
    if (
      typeof content === 'string'
      && (Array.from(content).length > query.DEFAULT_CONTENT_MAX_CHARS
        || Buffer.byteLength(content, 'utf8') > query.DEFAULT_CONTENT_MAX_BYTES)
    ) {
      const sliced = query.sliceBoundedText(content, { offset: 0, maxChars: query.DEFAULT_CONTENT_MAX_CHARS })
      query.applyContentSlice(item, sliced)
      if (sliced.truncated) truncated = true
    }
    bounded.push(item)
  }
  return [bounded, truncated]
}

function isRevoked(entry, denials) {
  if (!denials || denials.length === 0) return false
  const [provider, sourceId, sessionId] = parseSourceIdentity(entry)
  const projectId = entry.projectId
  for (const denial of denials) {
    if (denial.project !== null && denial.project !== projectId) continue
    if (provider !== null && denial.provider !== provider) continue
    if (provider === null) {
      if (denial.conversation_id === null || sessionId !== denial.conversation_id) continue
      return true
    }
    if (denial.source_id !== null && denial.source_id !== sourceId) continue
    if (denial.conversation_id !== null && denial.conversation_id !== sessionId) continue
    return true
  }
  return false
}

function loadEntriesFromGovernanceSqlite(sqlitePath) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA query_only=ON;')
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memories'").get()
    if (!tbl) return null
    const rows = db.prepare('SELECT * FROM memories').all()
    return rows.map((row) => {
      if (typeof row.raw_json === 'string') {
        try { return JSON.parse(row.raw_json) } catch {}
      }
      if (typeof row.payload_json === 'string') {
        try { return JSON.parse(row.payload_json) } catch {}
      }
      return {
        id: row.id,
        logicalId: row.logical_id ?? row.logicalId ?? null,
        projectId: row.project_id ?? row.projectId ?? null,
        layer: row.layer,
        kind: row.kind ?? row.type ?? null,
        title: row.title ?? '',
        content: row.content ?? '',
        scope: row.scope ?? 'project',
        status: row.status,
        lifecycle: row.lifecycle ?? 'Active',
        approval: row.approval,
        approvedBy: row.approved_by ?? row.approvedBy ?? null,
        verification: row.verification ?? row.verified ?? null,
        locked: Boolean(row.locked),
        version: row.version ?? 1,
        sessionId: row.session_id ?? row.sessionId ?? null,
        source: typeof row.source_json === 'string' ? JSON.parse(row.source_json) : (row.source ?? null),
        createdAt: row.created_at ?? row.createdAt ?? null,
        updatedAt: row.updated_at ?? row.updatedAt ?? null,
        validAt: row.valid_at ?? row.validAt ?? null,
      }
    })
  } finally {
    db.close()
  }
}

export function loadRawMemoryEntries(memoryConfig, access = null) {
  requireCondition(memoryConfig !== null && memoryConfig !== undefined, 'MEMORY_NOT_CONFIGURED', '当前服务未配置 memory_store，无法访问记忆库')
  const effectiveAllowed = access && typeof access.effectiveMemoryAllowedProjects === 'function'
    ? access.effectiveMemoryAllowedProjects(memoryConfig.allowed_projects)
    : [...memoryConfig.allowed_projects]
  const rawPath = memoryConfig.path
  let resolved
  try {
    resolved = fs.realpathSync.native(rawPath)
  } catch {
    throw new ServiceError('MEMORY_UNAVAILABLE', '记忆库文件不存在或不可读')
  }
  requireCondition(fs.statSync(resolved).isFile(), 'MEMORY_UNAVAILABLE', '记忆库路径不是普通文件')

  if (/\.(?:sqlite|sqlite3|db)$/i.test(resolved)) {
    try {
      const entries = loadEntriesFromGovernanceSqlite(resolved)
      requireCondition(Array.isArray(entries), 'MEMORY_UNAVAILABLE', '记忆库版本或结构无效')
      return [entries, new Set(effectiveAllowed), effectiveAllowed]
    } catch (err) {
      if (err instanceof ServiceError) throw err
      throw new ServiceError('MEMORY_UNAVAILABLE', '记忆库不可读取或结构损坏')
    }
  }

  let payload
  try {
    payload = JSON.parse(fs.readFileSync(resolved, 'utf8'))
  } catch {
    throw new ServiceError('MEMORY_UNAVAILABLE', '记忆库不可读取或 JSON 格式损坏')
  }
  requireCondition(
    payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      && payload.version === MEMORY_VERSION && Array.isArray(payload.entries),
    'MEMORY_UNAVAILABLE',
    '记忆库版本或结构无效',
  )
  return [payload.entries, new Set(effectiveAllowed), effectiveAllowed]
}

export function authoritativeEntries(memoryConfig, access) {
  const [rawEntries, allowedSet, allowedList] = loadRawMemoryEntries(memoryConfig, access)
  const items = []
  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    if (entry.status !== 'active') continue
    if ((entry.lifecycle ?? 'Active') !== 'Active') continue
    if (entry.approval !== 'Approved' || entry.approvedBy !== 'user') continue
    if (!allowedSet.has(entry.projectId)) continue
    if (isRevoked(entry, access.denials)) continue
    items.push(entry)
  }
  return [items, allowedList]
}

function validateFilterArgs(args, allowedProjects) {
  const projectId = args.project_id ?? null
  if (projectId !== null) {
    requireCondition(allowedProjects.includes(projectId), 'ACCESS_DENIED', '请求的项目不在记忆授权范围内')
  }
  const layer = args.layer ?? null
  if (layer !== null) {
    requireCondition(MEMORY_LAYERS.includes(layer), 'INVALID_ARGUMENT', 'layer 必须为 M0 至 M4')
  }
  const kind = args.kind ?? null
  if (kind !== null) {
    requireCondition(MEMORY_KINDS.includes(kind), 'INVALID_ARGUMENT', 'kind 不在受支持类型列表内')
  }
  const offset = args.offset ?? 0
  const limit = args.limit ?? 25
  requireCondition(
    Number.isInteger(offset) && offset >= 0 && Number.isInteger(limit) && limit >= 1 && limit <= 200,
    'INVALID_ARGUMENT',
    'offset 须非负且 limit 须为 1 至 200',
  )
  return [projectId, layer, kind, offset, limit]
}

export function listMemories(memoryConfig, access, args) {
  const [entries, allowedProjects] = authoritativeEntries(memoryConfig, access)
  const [projectId, layer, kind, offset, limit] = validateFilterArgs(args, allowedProjects)
  const filtered = entries.filter((entry) =>
    (projectId === null || entry.projectId === projectId)
    && (layer === null || entry.layer === layer)
    && (kind === null || (entry.kind || entry.type) === kind),
  )
  const [dedupedGroups, dedupedCount] = dedupeEntries(filtered)
  const projectedItems = dedupedGroups
    .slice(offset, offset + limit)
    .map(([, projected, duplicates]) => mergeDedupedProjection(projected, duplicates))
  const [pageItems, truncated] = boundMemoryPage(projectedItems)
  const result = {
    total: dedupedGroups.length,
    offset,
    limit,
    deduped_count: dedupedCount,
    allowed_projects: allowedProjects,
    authority: 'approved_active_only',
    items: pageItems,
  }
  if (truncated) result.truncated = true
  return result
}

function scoreEntry(projected, rawQuery, tokens) {
  const title = String(projected.title || '').toLowerCase()
  const content = String(projected.content || '').toLowerCase()
  const needle = rawQuery.trim().toLowerCase()
  let score = 0.0
  if (title.includes(needle)) score += 12.0
  if (content.includes(needle)) score += 8.0
  if (tokens.length > 0) {
    let matched = 0
    for (const token of tokens) {
      const inTitle = title.includes(token)
      const inContent = content.includes(token)
      if (inTitle || inContent) {
        matched += 1
        score += (inTitle ? 3.0 : 0.0) + (inContent ? 1.5 : 0.0)
      }
    }
    if (score === 0.0 && matched === 0) return 0.0
    if (!title.includes(needle) && !content.includes(needle) && matched * 2 < tokens.length) {
      return 0.0
    }
    if (matched === tokens.length) score += 4.0
  }
  return Math.round(score * 1000) / 1000
}

export function searchMemories(memoryConfig, access, args) {
  const [entries, allowedProjects] = authoritativeEntries(memoryConfig, access)
  const term = args.query
  requireCondition(
    typeof term === 'string' && Array.from(term.trim()).length >= 1 && Array.from(term.trim()).length <= 500 && !term.includes('\0'),
    'INVALID_ARGUMENT',
    'query 需要 1 至 500 个有效字符',
  )
  const [projectId, layer, kind, offset, limit] = validateFilterArgs(args, allowedProjects)
  const tokens = term.trim().toLowerCase().split(SPLIT_RE).filter(Boolean)
  const matched = []
  for (const entry of entries) {
    if (projectId !== null && entry.projectId !== projectId) continue
    if (layer !== null && entry.layer !== layer) continue
    if (kind !== null && (entry.kind || entry.type) !== kind) continue
    const projected = projectEntry(entry)
    const score = scoreEntry(projected, term, tokens)
    if (score > 0) {
      matched.push({ score, entry, projected })
    }
  }

  matched.sort((a, b) => compareSortKey(a.entry, b.entry))
  const grouped = new Map()
  let dedupedCount = 0
  for (const row of matched) {
    const fp = entryFingerprint(row.projected)
    if (!grouped.has(fp)) {
      grouped.set(fp, { bestScore: row.score, entry: row.entry, projected: row.projected, duplicates: [] })
    } else {
      const grp = grouped.get(fp)
      if (row.score > grp.bestScore) grp.bestScore = row.score
      grp.duplicates.push(row.entry)
      dedupedCount += 1
    }
  }

  const scored = [...grouped.values()].map((grp) => {
    grp.projected.match_score = grp.bestScore
    mergeDedupedProjection(grp.projected, grp.duplicates)
    return grp
  })
  scored.sort((a, b) => {
    if (a.bestScore !== b.bestScore) return b.bestScore - a.bestScore
    return compareSortKey(a.entry, b.entry)
  })
  const [pageItems, truncated] = boundMemoryPage(scored.slice(offset, offset + limit).map((r) => r.projected))
  const result = {
    total: scored.length,
    offset,
    limit,
    deduped_count: dedupedCount,
    query: clean(term.trim())[0],
    allowed_projects: allowedProjects,
    authority: 'approved_active_only',
    items: pageItems,
  }
  if (truncated) result.truncated = true
  return result
}

export function getMemory(memoryConfig, access, args) {
  const [entries] = authoritativeEntries(memoryConfig, access)
  const memoryId = args.memory_id
  requireCondition(
    typeof memoryId === 'string' && memoryId.trim().length >= 1 && memoryId.trim().length <= 128 && !memoryId.includes('\0'),
    'INVALID_ARGUMENT',
    'memory_id 无效',
  )
  const [contentOffset, contentLimit] = query.parseContentSliceArgs(args)
  const wanted = memoryId.trim()
  for (const entry of entries) {
    if (entry.id === wanted) {
      const projected = projectEntry(entry, { includeEvidenceHint: true })
      const rawContent = projected.content
      if (typeof rawContent === 'string') {
        const sliced = query.sliceBoundedText(rawContent, { offset: contentOffset, maxChars: contentLimit })
        projected.content = sliced.content
        projected.truncated = sliced.truncated
        projected.content_sha256 = sliced.content_sha256
        if (sliced.is_partial) {
          projected.content_offset = sliced.content_offset
          projected.content_returned_chars = sliced.content_returned_chars
          projected.content_total_chars = sliced.content_total_chars
          projected.next_content_offset = sliced.next_content_offset
          projected.continuation = sliced.truncated
            ? { content_offset: sliced.next_content_offset, content_limit: contentLimit }
            : null
        }
      } else {
        if (contentOffset > 0) {
          throw new ServiceError('INVALID_ARGUMENT', '空正文不支持非零 content_offset')
        }
        projected.truncated = false
        projected.content_sha256 = null
      }
      return projected
    }
  }
  throw new ServiceError('ACCESS_DENIED', '记忆不存在或当前未授权')
}

function resolveQueueDir(vaultRoot, memoryConfig) {
  const configured = memoryConfig.proposal_queue_dir
  const queueDir = configured ? path.resolve(configured) : path.join(String(vaultRoot), 'memory-proposals')
  requireCondition(path.isAbsolute(queueDir), 'UNSAFE_PATH', '候选队列目录必须是绝对路径')
  if (fs.existsSync(queueDir)) {
    const lstat = fs.lstatSync(queueDir)
    const real = fs.realpathSync.native(queueDir)
    requireCondition(
      pathsEqual(real, queueDir) && lstat.isDirectory() && !lstat.isSymbolicLink(),
      'UNSAFE_PATH',
      '候选队列目录不能是符号链接或普通文件',
    )
  } else {
    const parent = path.dirname(queueDir)
    requireCondition(
      fs.existsSync(parent) && pathsEqual(fs.realpathSync.native(parent), parent),
      'UNSAFE_PATH',
      '候选队列父目录不可用或含符号链接',
    )
    fs.mkdirSync(queueDir, { recursive: false })
  }
  return queueDir
}

function tryMirrorProposalToGovernanceSqlite(memoryConfig, record) {
  const memDir = path.dirname(memoryConfig.path)
  const govPath = path.join(memDir, 'governance.sqlite')
  if (!fs.existsSync(govPath)) return
  let db = null
  try {
    db = new DatabaseSync(govPath)
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;')
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_proposals'").get()
    if (!tbl) return
    const cols = new Set(db.prepare('PRAGMA table_info(memory_proposals)').all().map((c) => c.name))
    if (cols.has('proposal_id') && cols.has('digest') && cols.has('payload_json') && cols.has('updated_at')) {
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare(
          `INSERT OR IGNORE INTO memory_proposals(
             proposal_id, schema_version, status, idempotency_key, digest, agent_name,
             project_id, layer, kind, title, content, hanlin_seed_refs_json,
             source_json, payload_json, created_at, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          record.proposal_id,
          record.schema_version ?? 1,
          record.status,
          record.digest,
          record.digest,
          record.agent_name ?? null,
          record.project_id ?? null,
          record.layer ?? null,
          record.kind ?? null,
          record.title ?? null,
          record.content ?? null,
          record.hanlinSeedRefs ? encode(record.hanlinSeedRefs) : null,
          record.source ? encode(record.source) : null,
          encode(record),
          record.created_at,
          record.created_at,
        )
        db.exec('COMMIT')
      } catch {
        try { db.exec('ROLLBACK') } catch {}
      }
    }
  } catch {
    // Non-fatal mirror; isolated queue JSON remains authoritative fallback.
  } finally {
    if (db) {
      try { db.close() } catch {}
    }
  }
}

export function proposeMemory(vaultRoot, memoryConfig, access, args) {
  const [rawEntries, allowedSet] = loadRawMemoryEntries(memoryConfig, access)
  const projectId = args.project_id
  requireCondition(typeof projectId === 'string' && allowedSet.has(projectId), 'ACCESS_DENIED', '目标项目不在记忆授权范围内')
  const layer = args.layer
  const kind = args.kind
  requireCondition(
    typeof layer === 'string' && typeof kind === 'string' && layerAllowsKind(layer, kind),
    'INVALID_ARGUMENT',
    `层级 ${layer} 与类型 ${kind} 组合不符合翰林记忆模型约束`,
  )
  const rawTitle = args.title
  const rawContent = args.content
  requireCondition(
    typeof rawTitle === 'string' && Array.from(rawTitle.trim()).length >= 1
      && Array.from(rawTitle.trim()).length <= MAX_TITLE_CHARS && !rawTitle.includes('\0'),
    'INVALID_ARGUMENT',
    `title 需为 1 至 ${MAX_TITLE_CHARS} 字符的非空字符串`,
  )
  requireCondition(
    typeof rawContent === 'string' && Array.from(rawContent.trim()).length >= 1
      && Array.from(rawContent.trim()).length <= MAX_CONTENT_CHARS && !rawContent.includes('\0'),
    'INVALID_ARGUMENT',
    `content 需为 1 至 ${MAX_CONTENT_CHARS} 字符的非空字符串`,
  )
  const rawRationale = args.rationale ?? null
  if (rawRationale !== null) {
    requireCondition(
      typeof rawRationale === 'string' && Array.from(rawRationale.trim()).length <= MAX_RATIONALE_CHARS && !rawRationale.includes('\0'),
      'INVALID_ARGUMENT',
      `rationale 不能超过 ${MAX_RATIONALE_CHARS} 字符`,
    )
  }
  let agentName = args.agent_name ?? 'external-agent'
  requireCondition(
    typeof agentName === 'string' && Array.from(agentName.trim()).length >= 1
      && Array.from(agentName.trim()).length <= MAX_AGENT_NAME_CHARS && !agentName.includes('\0'),
    'INVALID_ARGUMENT',
    'agent_name 无效',
  )
  agentName = agentName.trim()

  const sourceProvider = args.source_provider ?? null
  const sourceId = args.source_id ?? null
  const conversationId = args.conversation_id ?? null
  const nodeKey = args.node_key ?? null
  const knownProviders = new Set(registeredProviders())
  if (sourceProvider !== null) {
    requireCondition(knownProviders.has(sourceProvider), 'INVALID_ARGUMENT', '未知 source_provider')
    requireCondition(sourceProvider !== 'dot', 'ACCESS_DENIED', 'Dot 来源禁止用于记忆提炼或提案')
  }
  let resolvedSourceId = null
  if (sourceProvider !== null || sourceId !== null || conversationId !== null) {
    requireCondition(
      typeof sourceProvider === 'string' && typeof conversationId === 'string' && Boolean(conversationId.trim()),
      'INVALID_ARGUMENT',
      '提供对话来源时必须同时指定 source_provider 与 conversation_id',
    )
    const matchedRules = access.select(sourceProvider, sourceId, conversationId)
    requireCondition(matchedRules.length > 0, 'ACCESS_DENIED', '所引用的来源对话不在当前授权范围或已撤权')
    resolvedSourceId = sourceId || matchedRules[0].source_id
  }

  const redactions = {}
  const cleanedTitle = String(safeClean(rawTitle.trim(), redactions))
  const cleanedContent = String(safeClean(rawContent.trim(), redactions))
  const cleanedRationale = typeof rawRationale === 'string' && rawRationale.trim()
    ? String(safeClean(rawRationale.trim(), redactions))
    : null

  const normalizedContent = normalizeText(cleanedContent)
  const rawSeedRefs = args.hanlinSeedRefs ?? null
  let seedRefs = []
  if (rawSeedRefs !== null) {
    requireCondition(
      Array.isArray(rawSeedRefs) && rawSeedRefs.length <= 64
        && rawSeedRefs.every((r) => typeof r === 'string' && r.trim().length >= 1 && r.trim().length <= 128 && !r.includes('\0')),
      'INVALID_ARGUMENT',
      'hanlinSeedRefs 必须为非空字符串数组',
    )
    seedRefs = rawSeedRefs.map((r) => r.trim())
  }
  const seedRefSet = new Set(seedRefs)

  for (const existing of rawEntries) {
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) continue
    if (existing.projectId !== projectId) continue
    if (existing.status !== 'active' && existing.status !== 'candidate') continue
    const existingNorm = normalizeText(String(existing.content || ''))
    if (existingNorm === normalizedContent) {
      return {
        ok: true,
        proposal_id: null,
        status: 'duplicate_in_store',
        existing_memory_id: existing.id ?? null,
        existing_status: existing.status ?? null,
        approval: existing.approval ?? null,
        duplicate: true,
        auto_approved: false,
        redactions,
        notice: '记忆库中已存在同项目同内容条目，未重复提交。',
      }
    }
    if (seedRefSet.size > 0 && seedRefSet.has(existing.id) && existingNorm) {
      if (normalizedContent.includes(existingNorm) || existingNorm.includes(normalizedContent)) {
        return {
          ok: true,
          proposal_id: null,
          status: 'echo_blocked',
          existing_memory_id: existing.id ?? null,
          existing_status: existing.status ?? null,
          approval: existing.approval ?? null,
          duplicate: true,
          auto_approved: false,
          redactions,
          notice: '检测到基于 hanlinSeedRefs 的同源改写回声，已拦截未入队。',
        }
      }
      const seedChars = new Set(Array.from(existingNorm))
      const propChars = new Set(Array.from(normalizedContent))
      let intersection = 0
      for (const ch of seedChars) {
        if (propChars.has(ch)) intersection += 1
      }
      if (seedChars.size > 0 && intersection / seedChars.size >= 0.75) {
        return {
          ok: true,
          proposal_id: null,
          status: 'echo_blocked',
          existing_memory_id: existing.id ?? null,
          existing_status: existing.status ?? null,
          approval: existing.approval ?? null,
          duplicate: true,
          auto_approved: false,
          redactions,
          notice: '检测到基于 hanlinSeedRefs 的同源改写回声，已拦截未入队。',
        }
      }
    }
  }

  const proposalDigest = digest(encode([projectId, layer, kind, normalizeText(cleanedTitle), normalizedContent]))
  const queueDir = resolveQueueDir(vaultRoot, memoryConfig)
  const queueFiles = fs.readdirSync(queueDir)
    .filter((f) => f.startsWith(PROPOSAL_ID_PREFIX) && f.endsWith('.json'))
    .sort()
  for (const fileName of queueFiles) {
    const filePath = path.join(queueDir, fileName)
    let st
    try { st = fs.lstatSync(filePath) } catch { continue }
    if (!st.isFile() || st.isSymbolicLink()) continue
    let existingProp
    try {
      existingProp = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    } catch { continue }
    if (existingProp?.status === 'queued' && existingProp?.digest === proposalDigest) {
      return {
        ok: true,
        proposal_id: existingProp.proposal_id ?? null,
        status: 'queued_pending',
        approval: 'Pending',
        duplicate: true,
        auto_approved: false,
        redactions,
        notice: '隔离待审队列中已有相同候选，未重复入队。',
      }
    }
  }

  const proposalId = `${PROPOSAL_ID_PREFIX}${crypto.randomBytes(16).toString('hex')}`
  const noteParts = [`external_agent=${agentName}`, `proposal_id=${proposalId}`]
  if (nodeKey) noteParts.push(`node_key=${String(nodeKey).trim().slice(0, 64)}`)
  if (cleanedRationale) noteParts.push(`rationale=${cleanedRationale.slice(0, 100)}`)
  const note = noteParts.join('; ').slice(0, 200)

  const sourceObj = sourceProvider && conversationId
    ? {
        kind: 'session_ref',
        sessionId: conversationId.trim().slice(0, 120),
        projectId,
        ref: `hanlin-service/${sourceProvider}/${resolvedSourceId}`.slice(0, 160),
        note,
      }
    : {
        kind: 'manual',
        projectId,
        ref: `external-agent/${agentName}`.slice(0, 160),
        note,
      }

  const record = {
    schema_version: 1,
    proposal_id: proposalId,
    digest: proposalDigest,
    status: 'queued',
    created_at: now(),
    agent_name: agentName,
    project_id: projectId,
    layer,
    kind,
    title: cleanedTitle,
    content: cleanedContent,
    rationale: cleanedRationale,
    ...(seedRefs.length > 0 ? { hanlinSeedRefs: seedRefs } : {}),
    source: sourceObj,
    redactions,
    ingested_at: null,
    memory_id: null,
  }
  const target = path.join(queueDir, `${proposalId}.json`)
  atomicJson(target, record)
  tryMirrorProposalToGovernanceSqlite(memoryConfig, record)
  return {
    ok: true,
    proposal_id: proposalId,
    status: 'queued_pending',
    approval: 'Pending',
    duplicate: false,
    auto_approved: false,
    project_id: projectId,
    layer,
    kind,
    redactions,
    notice: '已写入隔离待审队列，尚未生效；需在 DSH 翰林院面板人工审核批准后才进入共享记忆库。',
  }
}

export function memoryHealth(memoryConfig, access = null) {
  if (!memoryConfig) return { configured: false }
  const memPath = memoryConfig.path
  let status = 'ok'
  let totalEntries = null
  let approvedEntries = null
  let effectiveAllowed = [...memoryConfig.allowed_projects]
  try {
    const [rawEntries, allowedSet, allowedList] = loadRawMemoryEntries(memoryConfig, access)
    effectiveAllowed = allowedList
    totalEntries = rawEntries.length
    approvedEntries = rawEntries.filter((e) =>
      e && typeof e === 'object' && !Array.isArray(e)
      && e.status === 'active'
      && (e.lifecycle ?? 'Active') === 'Active'
      && e.approval === 'Approved'
      && e.approvedBy === 'user'
      && allowedSet.has(e.projectId),
    ).length
  } catch {
    status = 'unavailable'
  }
  return {
    configured: true,
    status,
    allowed_projects: effectiveAllowed,
    total_entries: totalEntries,
    authorized_approved_entries: approvedEntries,
    path_exists: fs.existsSync(memPath) && fs.statSync(memPath).isFile(),
  }
}
