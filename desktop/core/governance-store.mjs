// Unified Hanlin Tier 2 Governance Store (governance.sqlite, WAL mode).
// Atomically stores:
//   - memories (first-class summary/body/category/evidence + bitemporal + version chains + lossless payload_json)
//   - memory_proposals (idempotency_key, hanlinSeedRefs, snapshot conflict markers, status, timestamps)
//   - revocations (revoked sessions/denials + SHA-256 integrity checksum, strictly fail-closed on corruption)
//   - governance_audit (immutable audit trail)
//   - runtime_state (meta/epoch, halted breaker, budget ledger, extract watermarks, revocation state)
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { openSqliteDb, DEFAULT_BUSY_TIMEOUT_MS } from './sqlite-db.mjs'
import { validateEntry, presentEntry } from './memory-model.mjs'
import { parseRevocationStore, evaluateRevocationAccess } from './policy.mjs'
import { writeFileAtomicSync } from './atomic-write.mjs'
import { readEpochFile } from './file-lock.mjs'

export const GOVERNANCE_SCHEMA_VERSION = 1
export const GOVERNANCE_DB_FILENAME = 'governance.sqlite'
export const MEMORY_SNAPSHOT_VERSION = 1
export const MAX_AUDIT_SNAPSHOT = 1000
const PROPOSAL_FILE_RE = /^prop-[a-f0-9-]+\.json$/i

const DEFAULT_BUDGET_STATE = Object.freeze({
  status: 'known',
  unknownReason: null,
  reconciledAt: null,
  resolvedUsd: null,
  note: null,
})

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS memories (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  logical_id TEXT,
  layer TEXT NOT NULL,
  kind TEXT NOT NULL,
  type TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'project',
  project_id TEXT,
  session_id TEXT,
  task_id TEXT,
  actor TEXT NOT NULL,
  title TEXT,
  content TEXT NOT NULL,
  summary TEXT,
  body TEXT,
  category TEXT,
  evidence_json TEXT,
  display_title TEXT,
  brief TEXT,
  tags_json TEXT,
  source_json TEXT NOT NULL,
  status TEXT NOT NULL,
  lifecycle TEXT NOT NULL,
  verification TEXT NOT NULL,
  verified TEXT NOT NULL,
  approval TEXT NOT NULL,
  approved_by TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  supersedes TEXT,
  superseded_by TEXT,
  locked INTEGER NOT NULL DEFAULT 0,
  locked_by TEXT,
  locked_at INTEGER,
  valid_at INTEGER,
  invalid_at INTEGER,
  archived_at INTEGER,
  created_at INTEGER,
  expired_at INTEGER,
  updated_at INTEGER,
  archive_reason TEXT,
  change_reason TEXT,
  restore_of TEXT,
  review_reason TEXT,
  related_ids_json TEXT,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
CREATE INDEX IF NOT EXISTS idx_memories_project_layer ON memories(project_id, layer);
CREATE INDEX IF NOT EXISTS idx_memories_logical_id ON memories(logical_id);
CREATE INDEX IF NOT EXISTS idx_memories_updated_at ON memories(updated_at);
CREATE INDEX IF NOT EXISTS idx_memories_supersedes ON memories(supersedes);

CREATE TABLE IF NOT EXISTS memory_proposals (
  proposal_id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  idempotency_key TEXT,
  digest TEXT,
  agent_name TEXT,
  project_id TEXT,
  layer TEXT,
  kind TEXT,
  title TEXT,
  content TEXT,
  summary TEXT,
  body TEXT,
  evidence_json TEXT,
  hanlin_seed_refs_json TEXT,
  base_epoch INTEGER,
  snapshot_conflict INTEGER NOT NULL DEFAULT 0,
  snapshot_conflict_detail_json TEXT,
  memory_id TEXT,
  result_status TEXT,
  dedupe_reason TEXT,
  held_code TEXT,
  held_reason TEXT,
  source_json TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT,
  ingested_at TEXT,
  held_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proposals_status ON memory_proposals(status);
CREATE INDEX IF NOT EXISTS idx_proposals_idempotency ON memory_proposals(idempotency_key);
CREATE INDEX IF NOT EXISTS idx_proposals_project ON memory_proposals(project_id);

CREATE TABLE IF NOT EXISTS revocations (
  session_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'session',
  reason TEXT,
  actor TEXT,
  revoked_at INTEGER NOT NULL,
  payload_json TEXT
);

CREATE TABLE IF NOT EXISTS governance_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  entry_id TEXT,
  actor TEXT,
  note TEXT,
  meta_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_at ON governance_audit(at);
CREATE INDEX IF NOT EXISTS idx_audit_entry_id ON governance_audit(entry_id);

CREATE TABLE IF NOT EXISTS runtime_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`

export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`
  }
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

export function computeMemoriesChecksum(entries) {
  const list = Array.isArray(entries) ? entries : []
  return sha256Hex(canonicalJson(list))
}

export function computeRevocationsChecksum(rows) {
  const normalized = (Array.isArray(rows) ? rows : [])
    .map((row) => ({
      session_id: String(row.session_id ?? row.sessionId ?? ''),
      kind: String(row.kind ?? 'session'),
      reason: row.reason ?? null,
      actor: row.actor ?? null,
      revoked_at: Number(row.revoked_at ?? row.revokedAt ?? 0),
      payload_json: row.payload_json ?? null,
    }))
    .sort((a, b) => (a.session_id < b.session_id ? -1 : a.session_id > b.session_id ? 1 : 0))
  return sha256Hex(canonicalJson(normalized))
}

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== 'string') return fallback
  try { return JSON.parse(raw) } catch { return fallback }
}

function normalizeSeedRefsList(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function extractProposalIdempotencyKey(prop) {
  const raw = prop?.idempotency_key ?? prop?.idempotencyKey ?? prop?.digest ?? null
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

function entryToSqlParams(entry) {
  const presented = presentEntry(entry)
  return {
    id: entry.id,
    logical_id: entry.logicalId ?? entry.id,
    layer: entry.layer,
    kind: entry.kind ?? entry.type,
    type: entry.type,
    scope: entry.scope ?? 'project',
    project_id: entry.projectId ?? null,
    session_id: entry.sessionId ?? null,
    task_id: entry.taskId ?? null,
    actor: entry.actor,
    title: entry.title ?? null,
    content: entry.content,
    summary: presented.summary ?? null,
    body: presented.body ?? entry.content,
    category: presented.category ?? null,
    evidence_json: presented.evidence !== undefined && presented.evidence !== null
      ? JSON.stringify(presented.evidence) : null,
    display_title: entry.displayTitle ?? presented.displayTitle ?? null,
    brief: entry.brief ?? presented.brief ?? null,
    tags_json: Array.isArray(entry.tags)
      ? JSON.stringify(entry.tags)
      : (Array.isArray(presented.tags) ? JSON.stringify(presented.tags) : null),
    source_json: JSON.stringify(entry.source ?? { kind: 'manual' }),
    status: entry.status,
    lifecycle: entry.lifecycle ?? 'Draft',
    verification: entry.verification ?? 'Unverified',
    verified: entry.verified ?? 'unverified',
    approval: entry.approval ?? 'Pending',
    approved_by: entry.approvedBy ?? null,
    version: Number.isSafeInteger(entry.version) ? entry.version : 1,
    supersedes: entry.supersedes ?? null,
    superseded_by: entry.supersededBy ?? null,
    locked: entry.locked === true ? 1 : 0,
    locked_by: entry.lockedBy ?? null,
    locked_at: Number.isSafeInteger(entry.lockedAt) ? entry.lockedAt : null,
    valid_at: Number.isSafeInteger(entry.validAt) ? entry.validAt : null,
    invalid_at: Number.isSafeInteger(entry.invalidAt) ? entry.invalidAt : null,
    archived_at: Number.isSafeInteger(entry.archivedAt) ? entry.archivedAt : null,
    created_at: Number.isSafeInteger(entry.createdAt) ? entry.createdAt : null,
    expired_at: Number.isSafeInteger(entry.expiredAt) ? entry.expiredAt : null,
    updated_at: Number.isSafeInteger(entry.updatedAt) ? entry.updatedAt : null,
    archive_reason: entry.archiveReason ?? null,
    change_reason: entry.changeReason ?? null,
    restore_of: entry.restoreOf ?? null,
    review_reason: entry.reviewReason ?? null,
    related_ids_json: Array.isArray(entry.relatedIds) ? JSON.stringify(entry.relatedIds) : null,
    payload_json: JSON.stringify(entry),
  }
}

const INSERT_MEMORY_SQL = `
INSERT INTO memories (
  id, logical_id, layer, kind, type, scope, project_id, session_id, task_id, actor,
  title, content, summary, body, category, evidence_json, display_title, brief, tags_json,
  source_json, status, lifecycle, verification, verified, approval, approved_by,
  version, supersedes, superseded_by, locked, locked_by, locked_at,
  valid_at, invalid_at, archived_at, created_at, expired_at, updated_at,
  archive_reason, change_reason, restore_of, review_reason, related_ids_json, payload_json
) VALUES (
  @id, @logical_id, @layer, @kind, @type, @scope, @project_id, @session_id, @task_id, @actor,
  @title, @content, @summary, @body, @category, @evidence_json, @display_title, @brief, @tags_json,
  @source_json, @status, @lifecycle, @verification, @verified, @approval, @approved_by,
  @version, @supersedes, @superseded_by, @locked, @locked_by, @locked_at,
  @valid_at, @invalid_at, @archived_at, @created_at, @expired_at, @updated_at,
  @archive_reason, @change_reason, @restore_of, @review_reason, @related_ids_json, @payload_json
)
`

const UPSERT_MEMORY_SQL = `${INSERT_MEMORY_SQL}
ON CONFLICT(id) DO UPDATE SET
  logical_id=excluded.logical_id, layer=excluded.layer, kind=excluded.kind, type=excluded.type,
  scope=excluded.scope, project_id=excluded.project_id, session_id=excluded.session_id,
  task_id=excluded.task_id, actor=excluded.actor, title=excluded.title, content=excluded.content,
  summary=excluded.summary, body=excluded.body, category=excluded.category,
  evidence_json=excluded.evidence_json, display_title=excluded.display_title, brief=excluded.brief,
  tags_json=excluded.tags_json, source_json=excluded.source_json, status=excluded.status,
  lifecycle=excluded.lifecycle, verification=excluded.verification, verified=excluded.verified,
  approval=excluded.approval, approved_by=excluded.approved_by, version=excluded.version,
  supersedes=excluded.supersedes, superseded_by=excluded.superseded_by, locked=excluded.locked,
  locked_by=excluded.locked_by, locked_at=excluded.locked_at, valid_at=excluded.valid_at,
  invalid_at=excluded.invalid_at, archived_at=excluded.archived_at, created_at=excluded.created_at,
  expired_at=excluded.expired_at, updated_at=excluded.updated_at, archive_reason=excluded.archive_reason,
  change_reason=excluded.change_reason, restore_of=excluded.restore_of, review_reason=excluded.review_reason,
  related_ids_json=excluded.related_ids_json, payload_json=excluded.payload_json
`

const UPSERT_PROPOSAL_SQL = `
INSERT INTO memory_proposals (
  proposal_id, schema_version, status, idempotency_key, digest, agent_name, project_id,
  layer, kind, title, content, summary, body, evidence_json, hanlin_seed_refs_json,
  base_epoch, snapshot_conflict, snapshot_conflict_detail_json, memory_id, result_status,
  dedupe_reason, held_code, held_reason, source_json, payload_json,
  created_at, ingested_at, held_at, updated_at
) VALUES (
  @proposal_id, @schema_version, @status, @idempotency_key, @digest, @agent_name, @project_id,
  @layer, @kind, @title, @content, @summary, @body, @evidence_json, @hanlin_seed_refs_json,
  @base_epoch, @snapshot_conflict, @snapshot_conflict_detail_json, @memory_id, @result_status,
  @dedupe_reason, @held_code, @held_reason, @source_json, @payload_json,
  @created_at, @ingested_at, @held_at, @updated_at
)
ON CONFLICT(proposal_id) DO UPDATE SET
  schema_version=excluded.schema_version, status=excluded.status,
  idempotency_key=excluded.idempotency_key, digest=excluded.digest,
  agent_name=excluded.agent_name, project_id=excluded.project_id,
  layer=excluded.layer, kind=excluded.kind, title=excluded.title, content=excluded.content,
  summary=excluded.summary, body=excluded.body, evidence_json=excluded.evidence_json,
  hanlin_seed_refs_json=excluded.hanlin_seed_refs_json, base_epoch=excluded.base_epoch,
  snapshot_conflict=excluded.snapshot_conflict,
  snapshot_conflict_detail_json=excluded.snapshot_conflict_detail_json,
  memory_id=excluded.memory_id, result_status=excluded.result_status,
  dedupe_reason=excluded.dedupe_reason, held_code=excluded.held_code,
  held_reason=excluded.held_reason, source_json=excluded.source_json,
  payload_json=excluded.payload_json, created_at=excluded.created_at,
  ingested_at=excluded.ingested_at, held_at=excluded.held_at, updated_at=excluded.updated_at
`

function rowToMemoryEntry(row) {
  const parsed = safeJsonParse(row.payload_json, null)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error(`memories 表存在损坏的 payload_json：${row.id}`), { code: 'CORRUPT' })
  }
  return parsed
}

function rowToProposal(row) {
  const payload = safeJsonParse(row.payload_json, {})
  return {
    ...payload,
    proposal_id: row.proposal_id,
    schema_version: row.schema_version,
    status: row.status,
    idempotency_key: row.idempotency_key ?? payload?.idempotency_key ?? null,
    digest: row.digest ?? payload?.digest ?? null,
    agent_name: row.agent_name ?? payload?.agent_name ?? null,
    project_id: row.project_id ?? payload?.project_id ?? null,
    layer: row.layer ?? payload?.layer ?? null,
    kind: row.kind ?? payload?.kind ?? null,
    title: row.title ?? payload?.title ?? null,
    content: row.content ?? payload?.content ?? null,
    summary: row.summary ?? payload?.summary ?? null,
    body: row.body ?? payload?.body ?? null,
    evidence: row.evidence_json ? safeJsonParse(row.evidence_json, null) : (payload?.evidence ?? null),
    hanlinSeedRefs: row.hanlin_seed_refs_json ? safeJsonParse(row.hanlin_seed_refs_json, []) : [],
    base_epoch: Number.isSafeInteger(row.base_epoch) ? row.base_epoch : null,
    snapshot_conflict: Boolean(row.snapshot_conflict),
    snapshot_conflict_detail: row.snapshot_conflict_detail_json
      ? safeJsonParse(row.snapshot_conflict_detail_json, null) : null,
    memory_id: row.memory_id ?? null,
    result_status: row.result_status ?? null,
    dedupe_reason: row.dedupe_reason ?? null,
    held_code: row.held_code ?? null,
    held_reason: row.held_reason ?? null,
    source: row.source_json ? safeJsonParse(row.source_json, null) : (payload?.source ?? null),
    created_at: row.created_at ?? payload?.created_at ?? null,
    ingested_at: row.ingested_at ?? null,
    held_at: row.held_at ?? null,
    updated_at: row.updated_at,
  }
}

function proposalToSqlParams(record, nowIso) {
  const proposalId = typeof record?.proposal_id === 'string' && record.proposal_id.trim()
    ? record.proposal_id.trim()
    : (typeof record?.proposalId === 'string' && record.proposalId.trim()
      ? record.proposalId.trim()
      : `prop-${crypto.randomUUID()}`)
  const seedRefs = normalizeSeedRefsList(record?.hanlinSeedRefs ?? record?.hanlin_seed_refs)
  const baseEpochRaw = record?.base_epoch ?? record?.snapshot_epoch ?? record?.snapshotEpoch
  const baseEpoch = Number.isSafeInteger(baseEpochRaw) ? baseEpochRaw : null
  const conflictDetail = record?.snapshot_conflict_detail ?? record?.snapshotConflictDetail ?? null
  const snapshotConflict = Boolean(record?.snapshot_conflict ?? record?.snapshotConflict ?? conflictDetail)
  const normalizedPayload = { ...record, proposal_id: proposalId }
  return {
    proposal_id: proposalId,
    schema_version: Number.isSafeInteger(record?.schema_version) ? record.schema_version : 1,
    status: typeof record?.status === 'string' && record.status.trim() ? record.status.trim() : 'queued',
    idempotency_key: extractProposalIdempotencyKey(record),
    digest: typeof record?.digest === 'string' && record.digest.trim() ? record.digest.trim() : null,
    agent_name: typeof record?.agent_name === 'string' ? record.agent_name : null,
    project_id: typeof record?.project_id === 'string' ? record.project_id : null,
    layer: typeof record?.layer === 'string' ? record.layer : null,
    kind: typeof record?.kind === 'string' ? record.kind : null,
    title: typeof record?.title === 'string' ? record.title : null,
    content: typeof record?.content === 'string' ? record.content : null,
    summary: typeof record?.summary === 'string' ? record.summary : null,
    body: typeof record?.body === 'string' ? record.body : null,
    evidence_json: record?.evidence !== undefined && record?.evidence !== null ? JSON.stringify(record.evidence) : null,
    hanlin_seed_refs_json: seedRefs.length ? JSON.stringify(seedRefs) : null,
    base_epoch: baseEpoch,
    snapshot_conflict: snapshotConflict ? 1 : 0,
    snapshot_conflict_detail_json: conflictDetail ? JSON.stringify(conflictDetail) : null,
    memory_id: typeof record?.memory_id === 'string' ? record.memory_id : null,
    result_status: typeof record?.result_status === 'string' ? record.result_status : null,
    dedupe_reason: typeof record?.dedupe_reason === 'string' ? record.dedupe_reason : null,
    held_code: typeof record?.held_code === 'string' ? record.held_code : null,
    held_reason: typeof record?.held_reason === 'string' ? record.held_reason : null,
    source_json: record?.source !== undefined && record?.source !== null ? JSON.stringify(record.source) : null,
    payload_json: JSON.stringify(normalizedPayload),
    created_at: typeof record?.created_at === 'string' ? record.created_at : nowIso,
    ingested_at: typeof record?.ingested_at === 'string' ? record.ingested_at : null,
    held_at: typeof record?.held_at === 'string' ? record.held_at : null,
    updated_at: nowIso,
  }
}

/**
 * Parse both legacy revocation file formats with strict fail-closed validation:
 *  - legacy `revoked-sessions.json`: { version: 1, sessions: ["s-1", ...] }
 *  - hanlin-service `revocations.json`: { payload: { version: 1, denials: [...] }, sha256: "..." }
 */
export function parseRevocationFileContent(rawText) {
  if (rawText === null || rawText === undefined) {
    return { ok: true, format: 'empty', firstRun: true, sessions: [], denials: [], code: null, detail: null }
  }
  let parsed
  try {
    parsed = JSON.parse(String(rawText))
  } catch {
    return {
      ok: false, format: 'unknown', firstRun: false, sessions: [], denials: [],
      code: 'REVOCATION_STORE_CORRUPT', detail: 'JSON 解析失败',
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false, format: 'unknown', firstRun: false, sessions: [], denials: [],
      code: 'REVOCATION_STORE_INVALID', detail: '根结构必须是对象',
    }
  }

  // Format B: hanlin-service signed envelope { payload: { version: 1, denials: [...] }, sha256: "..." }
  if (Object.hasOwn(parsed, 'payload') || Object.hasOwn(parsed, 'sha256')) {
    if (!parsed.payload || typeof parsed.payload !== 'object' || Array.isArray(parsed.payload)) {
      return {
        ok: false, format: 'hanlin-service', firstRun: false, sessions: [], denials: [],
        code: 'REVOCATION_STORE_INVALID', detail: 'payload 必须是对象',
      }
    }
    if (typeof parsed.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(parsed.sha256)) {
      return {
        ok: false, format: 'hanlin-service', firstRun: false, sessions: [], denials: [],
        code: 'REVOCATION_CHECKSUM_INVALID', detail: '缺少有效的 sha256 校验和',
      }
    }
    const expected = sha256Hex(canonicalJson(parsed.payload))
    if (expected.toLowerCase() !== parsed.sha256.toLowerCase()) {
      return {
        ok: false, format: 'hanlin-service', firstRun: false, sessions: [], denials: [],
        code: 'REVOCATION_CHECKSUM_MISMATCH', detail: 'revocations.json sha256 校验失败',
      }
    }
    if (parsed.payload.version !== undefined && parsed.payload.version !== 1) {
      return {
        ok: false, format: 'hanlin-service', firstRun: false, sessions: [], denials: [],
        code: 'REVOCATION_STORE_UNSUPPORTED', detail: `version=${String(parsed.payload.version)}`,
      }
    }
    if (!Array.isArray(parsed.payload.denials)) {
      return {
        ok: false, format: 'hanlin-service', firstRun: false, sessions: [], denials: [],
        code: 'REVOCATION_STORE_INVALID', detail: 'payload.denials 必须是数组',
      }
    }
    const sessions = []
    const denials = []
    for (let i = 0; i < parsed.payload.denials.length; i += 1) {
      const item = parsed.payload.denials[i]
      if (typeof item === 'string' && item.trim()) {
        sessions.push(item.trim())
        denials.push({ sessionId: item.trim(), kind: 'session', payload: item })
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const sid = item.session_id ?? item.sessionId ?? item.conversation_id ?? item.id ?? `denial-${i}`
        if (typeof sid !== 'string' || !sid.trim()) {
          return {
            ok: false, format: 'hanlin-service', firstRun: false, sessions: [], denials: [],
            code: 'REVOCATION_STORE_INVALID', detail: `denials[${i}] 缺少有效标识`,
          }
        }
        sessions.push(sid.trim())
        denials.push({ sessionId: sid.trim(), kind: 'denial', reason: item.reason ?? null, payload: item })
      } else {
        return {
          ok: false, format: 'hanlin-service', firstRun: false, sessions: [], denials: [],
          code: 'REVOCATION_STORE_INVALID', detail: `denials[${i}] 结构非法`,
        }
      }
    }
    return {
      ok: true, format: 'hanlin-service', firstRun: false,
      sessions: [...new Set(sessions)], denials, code: null, detail: null,
    }
  }

  // Format A: legacy { version: 1, sessions: [...] }
  const legacy = parseRevocationStore(rawText)
  if (!legacy.ok) {
    return {
      ok: false, format: 'legacy-sessions', firstRun: false, sessions: [], denials: [],
      code: legacy.code, detail: legacy.detail,
    }
  }
  const sessions = [...legacy.sessions]
  return {
    ok: true, format: 'legacy-sessions', firstRun: legacy.firstRun,
    sessions, denials: sessions.map((sid) => ({ sessionId: sid, kind: 'session', payload: null })),
    code: null, detail: null,
  }
}

export function openGovernanceStore({
  dbPath,
  dataDir,
  readonly = false,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const resolvedDbPath = dbPath
    ? (dbPath === ':memory:' ? ':memory:' : path.resolve(dbPath))
    : (dataDir ? path.join(path.resolve(dataDir), GOVERNANCE_DB_FILENAME) : null)
  if (!resolvedDbPath) {
    throw new Error('governance-store: dbPath or dataDir is required')
  }

  const sqlite = openSqliteDb(resolvedDbPath, {
    readonly,
    busyTimeoutMs,
    wal: true,
    foreignKeys: true,
  })

  if (!readonly) {
    sqlite.writeTransaction(() => {
      sqlite.exec(SCHEMA_SQL)
      const metaRow = sqlite.prepare("SELECT value_json FROM runtime_state WHERE key = 'meta'").get()
      if (!metaRow) {
        const at = now()
        sqlite.prepare(
          'INSERT INTO runtime_state (key, value_json, updated_at) VALUES (?, ?, ?)',
        ).run('meta', JSON.stringify({
          version: MEMORY_SNAPSHOT_VERSION,
          schemaVersion: GOVERNANCE_SCHEMA_VERSION,
          epoch: 0,
          migratedAt: null,
          migratedFrom: null,
        }), at)
      }
    })
  }

  function getRuntimeStateRaw(key) {
    const row = sqlite.prepare('SELECT value_json, updated_at FROM runtime_state WHERE key = ?').get(key)
    return row ? { raw: row.value_json, updatedAt: Number(row.updated_at) } : null
  }

  function getRuntimeState(key, fallback = null) {
    const row = getRuntimeStateRaw(key)
    if (!row) return fallback
    return safeJsonParse(row.raw, fallback)
  }

  function setRuntimeState(key, value) {
    const at = now()
    sqlite.writeTransaction(() => {
      sqlite.prepare(
        `INSERT INTO runtime_state (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at`,
      ).run(key, JSON.stringify(value), at)
    })
    return value
  }

  function getMeta() {
    const meta = getRuntimeState('meta', null)
    return {
      version: MEMORY_SNAPSHOT_VERSION,
      schemaVersion: GOVERNANCE_SCHEMA_VERSION,
      epoch: 0,
      migratedAt: null,
      migratedFrom: null,
      ...(meta && typeof meta === 'object' ? meta : {}),
    }
  }

  function getEpoch() {
    const meta = getMeta()
    return Number.isSafeInteger(meta.epoch) ? meta.epoch : 0
  }

  function setMetaPatch(patch) {
    return sqlite.writeTransaction(() => {
      const next = { ...getMeta(), ...patch }
      setRuntimeState('meta', next)
      return next
    })
  }

  function advanceEpoch(minValue = null) {
    return sqlite.writeTransaction(() => {
      const meta = getMeta()
      const current = Number.isSafeInteger(meta.epoch) ? meta.epoch : 0
      const floor = Number.isSafeInteger(minValue) ? minValue : now()
      const nextEpoch = Math.max(current + 1, floor)
      setRuntimeState('meta', { ...meta, epoch: nextEpoch })
      return nextEpoch
    })
  }

  function getHalted() {
    const val = getRuntimeState('halted', null)
    if (!val) return null
    if (typeof val === 'string') return val
    if (typeof val === 'object' && typeof val.reason === 'string') return val.reason
    return null
  }

  function setHalted(reason) {
    const normalized = reason === null || reason === undefined
      ? null
      : { reason: String(reason).slice(0, 200), at: now() }
    setRuntimeState('halted', normalized)
    return normalized ? normalized.reason : null
  }

  function getBudgetState() {
    const val = getRuntimeState('budget_state', null)
    if (!val || typeof val !== 'object') return { ...DEFAULT_BUDGET_STATE }
    return { ...DEFAULT_BUDGET_STATE, ...val }
  }

  function setBudgetState(state) {
    const next = { ...DEFAULT_BUDGET_STATE, ...(state && typeof state === 'object' ? state : {}) }
    setRuntimeState('budget_state', next)
    return next
  }

  function getExtractWatermarks() {
    return getRuntimeState('extract_watermarks', null)
  }

  function setExtractWatermarks(data) {
    return setRuntimeState('extract_watermarks', data ?? null)
  }

  function listMemories({ status, layer, projectId, logicalId } = {}) {
    const clauses = []
    const params = []
    if (status) { clauses.push('status = ?'); params.push(status) }
    if (layer) { clauses.push('layer = ?'); params.push(layer) }
    if (projectId !== undefined) {
      if (projectId === null) clauses.push('project_id IS NULL')
      else { clauses.push('project_id = ?'); params.push(projectId) }
    }
    if (logicalId) { clauses.push('logical_id = ?'); params.push(logicalId) }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
    const rows = sqlite.prepare(`SELECT id, payload_json FROM memories${where} ORDER BY seq ASC`).all(...params)
    return rows.map(rowToMemoryEntry)
  }

  function getMemory(id) {
    const row = sqlite.prepare('SELECT id, payload_json FROM memories WHERE id = ?').get(id)
    return row ? rowToMemoryEntry(row) : null
  }

  function countMemories() {
    const row = sqlite.prepare('SELECT COUNT(*) AS count FROM memories').get()
    return Number(row?.count ?? 0)
  }

  function upsertMemory(entry) {
    validateEntry(entry)
    return sqlite.writeTransaction(() => {
      sqlite.prepare(UPSERT_MEMORY_SQL).run(entryToSqlParams(entry))
      return entry
    })
  }

  function listAudit({ limit = MAX_AUDIT_SNAPSHOT } = {}) {
    const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : MAX_AUDIT_SNAPSHOT
    const rows = sqlite.prepare(
      `SELECT at, action, entry_id, actor, note FROM (
         SELECT seq, at, action, entry_id, actor, note FROM governance_audit ORDER BY seq DESC LIMIT ?
       ) ORDER BY seq ASC`,
    ).all(cap)
    return rows.map((row) => ({
      at: Number(row.at),
      action: row.action,
      entryId: row.entry_id ?? null,
      actor: row.actor ?? null,
      note: row.note ?? null,
    }))
  }

  function appendAudit({ at = now(), action, entryId = null, actor = null, note = null, meta = null }) {
    return sqlite.writeTransaction(() => {
      sqlite.prepare(
        'INSERT INTO governance_audit (at, action, entry_id, actor, note, meta_json) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        Number(at),
        String(action ?? 'unknown'),
        entryId ?? null,
        actor ?? null,
        note !== null && note !== undefined ? String(note).slice(0, 200) : null,
        meta !== null && meta !== undefined ? JSON.stringify(meta) : null,
      )
    })
  }

  function replaceAllMemoriesAndAudit({ entries, audit, epoch, halted, budgetState }) {
    return sqlite.writeTransaction(() => {
      const insertMem = sqlite.prepare(INSERT_MEMORY_SQL)
      sqlite.exec('DELETE FROM memories;')
      for (const entry of entries) {
        validateEntry(entry)
        insertMem.run(entryToSqlParams(entry))
      }
      if (Array.isArray(audit)) {
        sqlite.exec('DELETE FROM governance_audit;')
        const insertAudit = sqlite.prepare(
          'INSERT INTO governance_audit (at, action, entry_id, actor, note, meta_json) VALUES (?, ?, ?, ?, ?, ?)',
        )
        for (const item of audit) {
          insertAudit.run(
            Number(item?.at ?? now()),
            String(item?.action ?? 'unknown'),
            item?.entryId ?? null,
            item?.actor ?? null,
            item?.note !== null && item?.note !== undefined ? String(item.note).slice(0, 200) : null,
            null,
          )
        }
      }
      const nextEpoch = Number.isSafeInteger(epoch) ? epoch : advanceEpoch()
      const meta = getMeta()
      setRuntimeState('meta', { ...meta, epoch: nextEpoch })
      if (halted !== undefined) setHalted(halted)
      if (budgetState !== undefined) setBudgetState(budgetState)
      return { epoch: nextEpoch, entries: entries.length, audit: Array.isArray(audit) ? audit.length : null }
    })
  }

  function getSnapshotData() {
    return sqlite.readTransaction(() => {
      const meta = getMeta()
      const entries = listMemories()
      const audit = listAudit({ limit: MAX_AUDIT_SNAPSHOT })
      return {
        version: MEMORY_SNAPSHOT_VERSION,
        epoch: Number.isSafeInteger(meta.epoch) ? meta.epoch : 0,
        entries,
        audit,
        halted: getHalted(),
        budgetState: getBudgetState(),
      }
    })
  }

  // ---- Proposals (memory_proposals) ----
  function upsertProposal(record) {
    const nowIso = new Date(now()).toISOString()
    const params = proposalToSqlParams(record, nowIso)
    sqlite.writeTransaction(() => {
      sqlite.prepare(UPSERT_PROPOSAL_SQL).run(params)
    })
    return getProposal(params.proposal_id)
  }

  function enqueueProposal(proposal) {
    return sqlite.writeTransaction(() => {
      const nowIso = new Date(now()).toISOString()
      const currentEpoch = getEpoch()
      const baseEpochRaw = proposal?.base_epoch ?? proposal?.snapshot_epoch ?? proposal?.snapshotEpoch
      const baseEpoch = Number.isSafeInteger(baseEpochRaw) ? baseEpochRaw : null
      const snapshotConflict = baseEpoch !== null && baseEpoch < currentEpoch
      const conflictDetail = snapshotConflict
        ? { baseEpoch, currentEpoch, code: 'SNAPSHOT_VERSION_CONFLICT' }
        : null
      const idempotencyKey = extractProposalIdempotencyKey(proposal)
      if (idempotencyKey) {
        const existing = findIngestedByIdempotencyKey(idempotencyKey)
        if (existing) {
          return { ok: true, duplicate: true, code: 'IDEMPOTENCY_KEY_REPLAY', proposal: existing }
        }
      }
      const record = {
        schema_version: 1,
        status: 'queued',
        ...proposal,
        ...(snapshotConflict ? { snapshot_conflict: true, snapshot_conflict_detail: conflictDetail } : {}),
      }
      const params = proposalToSqlParams(record, nowIso)
      sqlite.prepare(UPSERT_PROPOSAL_SQL).run(params)
      return {
        ok: true,
        duplicate: false,
        proposal: getProposal(params.proposal_id),
        snapshotConflict,
        snapshotConflictDetail: conflictDetail,
      }
    })
  }

  function getProposal(proposalId) {
    const row = sqlite.prepare('SELECT * FROM memory_proposals WHERE proposal_id = ?').get(proposalId)
    return row ? rowToProposal(row) : null
  }

  function listProposals({ status, projectId, idempotencyKey, limit = 500 } = {}) {
    const clauses = []
    const params = []
    if (status) { clauses.push('status = ?'); params.push(status) }
    if (projectId) { clauses.push('project_id = ?'); params.push(projectId) }
    if (idempotencyKey) { clauses.push('idempotency_key = ?'); params.push(idempotencyKey) }
    const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : ''
    const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : 500
    params.push(cap)
    const rows = sqlite.prepare(
      `SELECT * FROM memory_proposals${where} ORDER BY created_at ASC, proposal_id ASC LIMIT ?`,
    ).all(...params)
    return rows.map(rowToProposal)
  }

  function findIngestedByIdempotencyKey(key) {
    if (typeof key !== 'string' || !key.trim()) return null
    const row = sqlite.prepare(
      "SELECT * FROM memory_proposals WHERE idempotency_key = ? AND status = 'ingested' ORDER BY ingested_at ASC LIMIT 1",
    ).get(key.trim())
    return row ? rowToProposal(row) : null
  }

  function markProposalIngested(proposalId, {
    memoryId = null,
    resultStatus = 'Pending',
    dedupeReason = null,
    snapshotConflict = false,
    snapshotConflictDetail = null,
    ingestedAt = new Date(now()).toISOString(),
  } = {}) {
    return sqlite.writeTransaction(() => {
      const existing = getProposal(proposalId)
      if (!existing) return { ok: false, code: 'NOT_FOUND' }
      const updated = {
        ...existing,
        status: 'ingested',
        memory_id: memoryId,
        result_status: resultStatus,
        ...(dedupeReason ? { dedupe_reason: dedupeReason } : {}),
        ...(snapshotConflict ? { snapshot_conflict: true, snapshot_conflict_detail: snapshotConflictDetail } : {}),
        ingested_at: ingestedAt,
      }
      sqlite.prepare(UPSERT_PROPOSAL_SQL).run(proposalToSqlParams(updated, ingestedAt))
      return { ok: true, proposal: getProposal(proposalId) }
    })
  }

  function markProposalHeld(proposalId, {
    heldCode = 'HELD',
    heldReason = null,
    echoMatch = null,
    heldAt = new Date(now()).toISOString(),
  } = {}) {
    return sqlite.writeTransaction(() => {
      const existing = getProposal(proposalId)
      if (!existing) return { ok: false, code: 'NOT_FOUND' }
      const updated = {
        ...existing,
        status: 'held',
        held_code: heldCode,
        held_reason: heldReason,
        ...(echoMatch ? { echo_match: echoMatch } : {}),
        held_at: heldAt,
      }
      sqlite.prepare(UPSERT_PROPOSAL_SQL).run(proposalToSqlParams(updated, heldAt))
      return { ok: true, proposal: getProposal(proposalId) }
    })
  }

  // ---- Revocations (strictly fail-closed with SHA-256 integrity checksum) ----
  function readRevocationRowsRaw() {
    return sqlite.prepare(
      'SELECT session_id, kind, reason, actor, revoked_at, payload_json FROM revocations ORDER BY session_id ASC',
    ).all()
  }

  function writeRevocationStateLocked({ state = 'ready', firstRun = false, code = null, detail = null } = {}) {
    const rows = readRevocationRowsRaw()
    const checksum = computeRevocationsChecksum(rows)
    const meta = {
      state,
      version: 1,
      checksum: state === 'ready' ? checksum : null,
      count: rows.length,
      firstRun: Boolean(firstRun),
      code: code ?? null,
      detail: detail ?? null,
      updatedAt: now(),
    }
    setRuntimeState('revocation_state', meta)
    return meta
  }

  function getRevocationStatus() {
    return sqlite.readTransaction(() => {
      let rows
      try {
        rows = readRevocationRowsRaw()
      } catch (err) {
        return {
          state: 'failed',
          firstRun: false,
          revokedCount: 0,
          sessions: [],
          denials: [],
          checksum: null,
          code: 'REVOCATION_STORE_UNREADABLE',
          detail: String(err?.message ?? err),
          updatedAt: null,
        }
      }

      const rawMeta = getRuntimeStateRaw('revocation_state')
      if (!rawMeta) {
        if (rows.length === 0) {
          return {
            state: 'ready',
            firstRun: true,
            revokedCount: 0,
            sessions: [],
            denials: [],
            checksum: computeRevocationsChecksum([]),
            code: null,
            detail: null,
            updatedAt: null,
          }
        }
        return {
          state: 'failed',
          firstRun: false,
          revokedCount: rows.length,
          sessions: [],
          denials: [],
          checksum: null,
          code: 'REVOCATION_CHECKSUM_MISSING',
          detail: 'revocations 表有记录但缺少完整性校验元数据',
          updatedAt: null,
        }
      }

      let meta
      try {
        meta = JSON.parse(rawMeta.raw)
      } catch {
        return {
          state: 'failed',
          firstRun: false,
          revokedCount: rows.length,
          sessions: [],
          denials: [],
          checksum: null,
          code: 'REVOCATION_STORE_CORRUPT',
          detail: 'revocation_state JSON 损坏',
          updatedAt: rawMeta.updatedAt,
        }
      }

      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
        return {
          state: 'failed',
          firstRun: false,
          revokedCount: rows.length,
          sessions: [],
          denials: [],
          checksum: null,
          code: 'REVOCATION_STORE_INVALID',
          detail: 'revocation_state 结构非法',
          updatedAt: rawMeta.updatedAt,
        }
      }

      if (meta.version !== undefined && meta.version !== 1) {
        return {
          state: 'failed',
          firstRun: false,
          revokedCount: rows.length,
          sessions: [],
          denials: [],
          checksum: null,
          code: 'REVOCATION_STORE_UNSUPPORTED',
          detail: `version=${String(meta.version)}`,
          updatedAt: meta.updatedAt ?? rawMeta.updatedAt,
        }
      }

      if (meta.state !== 'ready') {
        return {
          state: 'failed',
          firstRun: false,
          revokedCount: rows.length,
          sessions: [],
          denials: [],
          checksum: null,
          code: meta.code ?? 'REVOCATION_STORE_FAILED',
          detail: meta.detail ?? '撤权状态处于故障维护态',
          updatedAt: meta.updatedAt ?? rawMeta.updatedAt,
        }
      }

      const computed = computeRevocationsChecksum(rows)
      if (typeof meta.checksum !== 'string' || meta.checksum !== computed) {
        return {
          state: 'failed',
          firstRun: false,
          revokedCount: rows.length,
          sessions: [],
          denials: [],
          checksum: computed,
          code: 'REVOCATION_CHECKSUM_MISMATCH',
          detail: 'revocations 表完整性校验失败（检测到未签名篡改或损坏）',
          updatedAt: meta.updatedAt ?? rawMeta.updatedAt,
        }
      }

      return {
        state: 'ready',
        firstRun: Boolean(meta.firstRun),
        revokedCount: rows.length,
        sessions: rows.map((r) => r.session_id),
        denials: rows.map((r) => ({
          sessionId: r.session_id,
          kind: r.kind,
          reason: r.reason ?? null,
          actor: r.actor ?? null,
          revokedAt: Number(r.revoked_at),
          payload: r.payload_json ? safeJsonParse(r.payload_json, null) : null,
        })),
        checksum: computed,
        code: null,
        detail: null,
        updatedAt: meta.updatedAt ?? rawMeta.updatedAt,
      }
    })
  }

  function isSessionAuthorized(sessionId, { externalKillSwitch = false } = {}) {
    const status = getRevocationStatus()
    const evalRes = evaluateRevocationAccess({
      state: status.state,
      revokedSessions: status.sessions,
      sessionId,
      externalKillSwitch,
    })
    return {
      ...evalRes,
      state: status.state,
      ...(status.code ? { causeCode: status.code } : {}),
    }
  }

  function revokeSession(sessionId, { reason = null, actor = 'user', kind = 'session', payload = null } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!sid) return { ok: false, code: 'INVALID_SESSION', message: '缺少有效 sessionId' }
    return sqlite.writeTransaction(() => {
      const status = getRevocationStatus()
      if (status.state !== 'ready') {
        return {
          ok: false,
          code: 'REVOCATION_STORE_MAINTENANCE_REQUIRED',
          causeCode: status.code,
          message: '撤权存储处于维护态，拒绝普通撤权写入',
        }
      }
      const exists = sqlite.prepare('SELECT session_id FROM revocations WHERE session_id = ?').get(sid)
      if (!exists) {
        sqlite.prepare(
          'INSERT INTO revocations (session_id, kind, reason, actor, revoked_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(
          sid,
          String(kind || 'session'),
          reason ? String(reason).slice(0, 200) : null,
          actor ? String(actor) : 'user',
          now(),
          payload !== null && payload !== undefined ? JSON.stringify(payload) : null,
        )
        writeRevocationStateLocked({ state: 'ready', firstRun: false })
        appendAudit({ action: 'revoke', entryId: sid, actor, note: reason ?? 'session revoked' })
      } else if (status.firstRun) {
        writeRevocationStateLocked({ state: 'ready', firstRun: false })
      }
      const updated = getRevocationStatus()
      return {
        ok: true,
        sessionId: sid,
        duplicate: Boolean(exists),
        persisted: true,
        revokedCount: updated.revokedCount,
        checksum: updated.checksum,
      }
    })
  }

  function unrevokeSession(sessionId, { confirm = false, reason = null, actor = 'user' } = {}) {
    if (confirm !== true) {
      return { ok: false, code: 'CONFIRMATION_REQUIRED', message: '解除撤权必须显式 confirm: true' }
    }
    const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!sid) return { ok: false, code: 'INVALID_SESSION', message: '缺少有效 sessionId' }
    return sqlite.writeTransaction(() => {
      const status = getRevocationStatus()
      if (status.state !== 'ready') {
        return {
          ok: false,
          code: 'REVOCATION_STORE_MAINTENANCE_REQUIRED',
          causeCode: status.code,
          message: '撤权存储处于维护态，拒绝普通解除撤权',
        }
      }
      const deleted = sqlite.prepare('DELETE FROM revocations WHERE session_id = ?').run(sid)
      const updated = writeRevocationStateLocked({ state: 'ready', firstRun: false })
      if (deleted.changes > 0) {
        appendAudit({ action: 'unrevoke', entryId: sid, actor, note: reason ?? 'session unrevoked' })
      }
      return {
        ok: true,
        sessionId: sid,
        removed: deleted.changes > 0,
        revokedCount: updated.count,
        checksum: updated.checksum,
      }
    })
  }

  function recoverRevocations({
    confirm = false,
    sessions,
    acknowledgeDataLoss = false,
    actor = 'user',
    reason = 'manual revocation recovery',
  } = {}) {
    return sqlite.writeTransaction(() => {
      const status = getRevocationStatus()
      if (status.state === 'ready') {
        return {
          ok: false,
          code: 'REVOCATION_STORE_NOT_IN_MAINTENANCE',
          message: '撤权存储正常，禁止走维护覆盖入口',
        }
      }
      if (confirm !== true) {
        return { ok: false, code: 'CONFIRMATION_REQUIRED', message: '恢复撤权存储必须显式 confirm: true' }
      }
      if (!Array.isArray(sessions) || sessions.some((s) => typeof s !== 'string' || !s.trim())) {
        return { ok: false, code: 'INVALID_SESSIONS', message: 'sessions 必须是非空字符串数组' }
      }
      const uniqueSessions = [...new Set(sessions.map((s) => s.trim()))]
      if (uniqueSessions.length === 0 && acknowledgeDataLoss !== true) {
        return {
          ok: false,
          code: 'DATA_LOSS_NOT_ACKNOWLEDGED',
          message: '以空清单恢复撤权必须显式 acknowledgeDataLoss: true',
        }
      }
      sqlite.exec('DELETE FROM revocations;')
      const insert = sqlite.prepare(
        'INSERT INTO revocations (session_id, kind, reason, actor, revoked_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      const at = now()
      for (const sid of uniqueSessions) {
        insert.run(sid, 'session', 'recovered', actor, at, null)
      }
      const meta = writeRevocationStateLocked({ state: 'ready', firstRun: false })
      appendAudit({
        action: 'recover_revocations',
        entryId: null,
        actor,
        note: `${String(reason).slice(0, 140)} count=${uniqueSessions.length}`,
      })
      return {
        ok: true,
        recovered: true,
        count: uniqueSessions.length,
        checksum: meta.checksum,
        state: 'ready',
      }
    })
  }

  return {
    db: sqlite,
    dbPath: resolvedDbPath,
    readonly: readonly === true,
    isClosed: sqlite.isClosed,
    close: sqlite.close,
    checkpoint: sqlite.checkpoint,
    integrityCheck: sqlite.integrityCheck,
    writeTransaction: sqlite.writeTransaction,
    readTransaction: sqlite.readTransaction,
    getRuntimeState,
    setRuntimeState,
    getMeta,
    getEpoch,
    setMetaPatch,
    advanceEpoch,
    getHalted,
    setHalted,
    getBudgetState,
    setBudgetState,
    getExtractWatermarks,
    setExtractWatermarks,
    listMemories,
    getMemory,
    countMemories,
    upsertMemory,
    listAudit,
    appendAudit,
    replaceAllMemoriesAndAudit,
    getSnapshotData,
    upsertProposal,
    enqueueProposal,
    getProposal,
    listProposals,
    findIngestedByIdempotencyKey,
    markProposalIngested,
    markProposalHeld,
    getRevocationStatus,
    isSessionAuthorized,
    revokeSession,
    unrevokeSession,
    recoverRevocations,
  }
}

function scanProposalFiles(queueDir, fsImpl) {
  const collected = []
  if (!queueDir || !fsImpl.existsSync(queueDir)) return collected
  const scanDir = (dir, defaultStatus) => {
    let names = []
    try {
      names = fsImpl.readdirSync(dir).filter((n) => PROPOSAL_FILE_RE.test(n)).sort()
    } catch { return }
    for (const name of names) {
      const fullPath = path.join(dir, name)
      try {
        const st = fsImpl.lstatSync(fullPath)
        if (!st.isFile() || st.isSymbolicLink()) continue
        const parsed = JSON.parse(fsImpl.readFileSync(fullPath, 'utf8'))
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          collected.push({
            fileName: name,
            defaultStatus,
            record: {
              ...parsed,
              proposal_id: parsed.proposal_id ?? name.replace(/\.json$/i, ''),
              status: parsed.status ?? defaultStatus,
            },
          })
        }
      } catch {
        // Malformed proposal file during migration is recorded as held so nothing is silently lost.
        collected.push({
          fileName: name,
          defaultStatus: 'held',
          record: {
            schema_version: 1,
            proposal_id: name.replace(/\.json$/i, ''),
            status: 'held',
            held_code: 'PARSE_ERROR',
            held_reason: `迁移时解析失败：${name}`,
          },
        })
      }
    }
  }
  scanDir(queueDir, 'queued')
  scanDir(path.join(queueDir, 'ingested'), 'ingested')
  scanDir(path.join(queueDir, 'held'), 'held')
  return collected
}

function verifyVersionChains(sourceEntries, migratedEntries) {
  const byId = new Map(migratedEntries.map((e) => [e.id, e]))
  const issues = []
  for (const src of sourceEntries) {
    const got = byId.get(src.id)
    if (!got) {
      issues.push(`missing id ${src.id}`)
      continue
    }
    if ((src.logicalId ?? null) !== (got.logicalId ?? null)) {
      issues.push(`logicalId mismatch for ${src.id}`)
    }
    if (src.version !== got.version) {
      issues.push(`version mismatch for ${src.id}`)
    }
    if ((src.supersedes ?? null) !== (got.supersedes ?? null)) {
      issues.push(`supersedes mismatch for ${src.id}`)
    }
    if ((src.supersededBy ?? null) !== (got.supersededBy ?? null)) {
      issues.push(`supersededBy mismatch for ${src.id}`)
    }
  }
  return { ok: issues.length === 0, issues }
}

/**
 * Lossless one-transaction migrator from JSON files (`memory.json`, `memory-proposals/`,
 * `revocations.json` / `revoked-sessions.json`, optional `extract-watermarks.json`)
 * into unified `governance.sqlite` (WAL).
 */
export function migrateJsonToGovernanceSqlite({
  dataDir,
  memoryFile,
  epochFile,
  proposalQueueDir,
  revocationsFile,
  watermarksFile,
  dbPath,
  fsImpl = fs,
  now = Date.now,
  force = false,
} = {}) {
  const resolvedDataDir = dataDir ? path.resolve(dataDir) : (memoryFile ? path.dirname(path.resolve(memoryFile)) : null)
  if (!resolvedDataDir && !dbPath) {
    throw new Error('migrateJsonToGovernanceSqlite: dataDir or dbPath is required')
  }
  const resolvedMemoryFile = memoryFile
    ? path.resolve(memoryFile)
    : (resolvedDataDir ? path.join(resolvedDataDir, 'memory.json') : null)
  const resolvedEpochFile = epochFile
    ? path.resolve(epochFile)
    : (resolvedMemoryFile ? `${resolvedMemoryFile}.epoch` : null)
  const resolvedDbPath = dbPath
    ? path.resolve(dbPath)
    : path.join(resolvedDataDir, GOVERNANCE_DB_FILENAME)

  let resolvedRevocationsFile = revocationsFile ? path.resolve(revocationsFile) : null
  if (!resolvedRevocationsFile && resolvedDataDir) {
    const candidates = [
      path.join(resolvedDataDir, 'revocations.json'),
      path.join(resolvedDataDir, 'revoked-sessions.json'),
    ]
    resolvedRevocationsFile = candidates.find((p) => fsImpl.existsSync(p)) ?? null
  }
  let resolvedWatermarksFile = watermarksFile ? path.resolve(watermarksFile) : null
  if (!resolvedWatermarksFile && resolvedDataDir) {
    const candidate = path.join(resolvedDataDir, 'extract-watermarks.json')
    if (fsImpl.existsSync(candidate)) resolvedWatermarksFile = candidate
  }

  // 1. Parse and validate memory.json
  let sourceEntries = []
  let sourceAudit = []
  let sourceEpoch = 0
  let memoryJsonExists = false
  if (resolvedMemoryFile && fsImpl.existsSync(resolvedMemoryFile)) {
    memoryJsonExists = true
    const raw = fsImpl.readFileSync(resolvedMemoryFile, 'utf8')
    let parsed
    try { parsed = JSON.parse(raw) } catch (e) {
      throw new Error('记忆库不可解析，已暂停', { cause: e })
    }
    if (parsed?.version !== MEMORY_SNAPSHOT_VERSION || !Array.isArray(parsed.entries)) {
      throw new Error('记忆库格式非法，已暂停')
    }
    const seenIds = new Set()
    for (const entry of parsed.entries) {
      validateEntry(entry)
      if (seenIds.has(entry.id)) {
        throw new Error(`记忆库存在重复 id：${entry.id}，已暂停`)
      }
      seenIds.add(entry.id)
    }
    sourceEntries = parsed.entries
    sourceAudit = Array.isArray(parsed.audit) ? parsed.audit : []
    if (Number.isSafeInteger(parsed.epoch) && parsed.epoch > sourceEpoch) {
      sourceEpoch = parsed.epoch
    }
  }
  if (resolvedEpochFile && fsImpl.existsSync(resolvedEpochFile)) {
    const epochFromLog = readEpochFile(resolvedEpochFile, fsImpl)
    if (epochFromLog > sourceEpoch) sourceEpoch = epochFromLog
  }

  // 2. Scan proposals
  const proposals = scanProposalFiles(proposalQueueDir, fsImpl)

  // 3. Read revocations (strictly fail-closed on corruption — never silently dropped)
  let revocationParsed = { ok: true, format: 'empty', firstRun: true, sessions: [], denials: [], code: null, detail: null }
  if (resolvedRevocationsFile) {
    try {
      const rawRev = fsImpl.readFileSync(resolvedRevocationsFile, 'utf8')
      revocationParsed = parseRevocationFileContent(rawRev)
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        revocationParsed = {
          ok: false, format: 'unknown', firstRun: false, sessions: [], denials: [],
          code: 'REVOCATION_STORE_UNREADABLE', detail: String(err?.message ?? err),
        }
      }
    }
  }

  // 4. Optional watermarks
  let watermarks = null
  if (resolvedWatermarksFile && fsImpl.existsSync(resolvedWatermarksFile)) {
    try {
      watermarks = JSON.parse(fsImpl.readFileSync(resolvedWatermarksFile, 'utf8'))
    } catch {
      watermarks = null
    }
  }

  const sourceChecksum = computeMemoriesChecksum(sourceEntries)
  const store = openGovernanceStore({ dbPath: resolvedDbPath, now })
  try {
    const existingMeta = store.getMeta()
    const existingCount = store.countMemories()
    if (!force && (existingCount > 0 || existingMeta.migratedAt !== null)) {
      const currentEntries = store.listMemories()
      return {
        ok: true,
        skipped: true,
        dbPath: resolvedDbPath,
        memoryCount: currentEntries.length,
        auditCount: store.listAudit({ limit: 100000 }).length,
        proposalCount: store.listProposals({ limit: 100000 }).length,
        revocationCount: store.getRevocationStatus().revokedCount,
        revocationState: store.getRevocationStatus().state,
        epoch: store.getEpoch(),
        checksum: computeMemoriesChecksum(currentEntries),
        verified: true,
      }
    }

    const migratedAt = now()
    const nowIso = new Date(migratedAt).toISOString()

    // Single atomic BEGIN IMMEDIATE transaction for all 5 tables
    store.writeTransaction(() => {
      store.db.exec('DELETE FROM memories;')
      store.db.exec('DELETE FROM governance_audit;')
      store.db.exec('DELETE FROM memory_proposals;')
      store.db.exec('DELETE FROM revocations;')

      const insertMem = store.db.prepare(INSERT_MEMORY_SQL)
      for (const entry of sourceEntries) {
        insertMem.run(entryToSqlParams(entry))
      }

      const insertAudit = store.db.prepare(
        'INSERT INTO governance_audit (at, action, entry_id, actor, note, meta_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      for (const row of sourceAudit) {
        insertAudit.run(
          Number(row?.at ?? migratedAt),
          String(row?.action ?? 'unknown'),
          row?.entryId ?? null,
          row?.actor ?? null,
          row?.note !== null && row?.note !== undefined ? String(row.note).slice(0, 200) : null,
          null,
        )
      }

      const upsertProp = store.db.prepare(UPSERT_PROPOSAL_SQL)
      for (const item of proposals) {
        upsertProp.run(proposalToSqlParams(item.record, nowIso))
      }

      if (revocationParsed.ok) {
        const insertRev = store.db.prepare(
          'INSERT OR REPLACE INTO revocations (session_id, kind, reason, actor, revoked_at, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
        )
        for (const denial of revocationParsed.denials) {
          insertRev.run(
            denial.sessionId,
            denial.kind ?? 'session',
            denial.reason ?? null,
            'migration',
            migratedAt,
            denial.payload !== null && denial.payload !== undefined ? JSON.stringify(denial.payload) : null,
          )
        }
        const revRows = store.db.prepare(
          'SELECT session_id, kind, reason, actor, revoked_at, payload_json FROM revocations ORDER BY session_id ASC',
        ).all()
        store.setRuntimeState('revocation_state', {
          state: 'ready',
          version: 1,
          checksum: computeRevocationsChecksum(revRows),
          count: revRows.length,
          firstRun: revocationParsed.firstRun,
          code: null,
          detail: null,
          updatedAt: migratedAt,
        })
      } else {
        // Persist fail-closed fault state so the store NEVER silently allows sessions after corrupt migration!
        store.setRuntimeState('revocation_state', {
          state: 'failed',
          version: 1,
          checksum: null,
          count: 0,
          firstRun: false,
          code: revocationParsed.code,
          detail: revocationParsed.detail,
          updatedAt: migratedAt,
        })
      }

      if (watermarks !== null) {
        store.setRuntimeState('extract_watermarks', watermarks)
      }

      store.setRuntimeState('meta', {
        version: MEMORY_SNAPSHOT_VERSION,
        schemaVersion: GOVERNANCE_SCHEMA_VERSION,
        epoch: sourceEpoch,
        migratedAt,
        migratedFrom: memoryJsonExists ? resolvedMemoryFile : null,
        sourceChecksum,
      })

      // Post-write in-transaction verification
      const migratedEntries = store.listMemories()
      if (migratedEntries.length !== sourceEntries.length) {
        throw Object.assign(
          new Error(`迁移校验失败：条目数不一致 (${migratedEntries.length} != ${sourceEntries.length})`),
          { code: 'MIGRATION_VERIFY_FAILED' },
        )
      }
      for (let i = 0; i < sourceEntries.length; i += 1) {
        if (migratedEntries[i].id !== sourceEntries[i].id) {
          throw Object.assign(
            new Error(`迁移校验失败：第 ${i} 条 ID 不一致 (${migratedEntries[i].id} != ${sourceEntries[i].id})`),
            { code: 'MIGRATION_VERIFY_FAILED' },
          )
        }
      }
      const chainCheck = verifyVersionChains(sourceEntries, migratedEntries)
      if (!chainCheck.ok) {
        throw Object.assign(
          new Error(`迁移校验失败：版本链不一致 (${chainCheck.issues.slice(0, 3).join('; ')})`),
          { code: 'MIGRATION_VERIFY_FAILED' },
        )
      }
      const migratedChecksum = computeMemoriesChecksum(migratedEntries)
      if (migratedChecksum !== sourceChecksum) {
        throw Object.assign(
          new Error(`迁移校验失败：SHA-256 校验和不一致 (${migratedChecksum} != ${sourceChecksum})`),
          { code: 'MIGRATION_VERIFY_FAILED' },
        )
      }
    })

    const integrity = store.integrityCheck()
    if (!integrity.ok) {
      throw Object.assign(
        new Error(`迁移后 integrity_check 失败：${integrity.messages.join('; ')}`),
        { code: 'MIGRATION_INTEGRITY_FAILED' },
      )
    }

    const revStatus = store.getRevocationStatus()
    return {
      ok: true,
      skipped: false,
      dbPath: resolvedDbPath,
      memoryCount: sourceEntries.length,
      auditCount: sourceAudit.length,
      proposalCount: proposals.length,
      revocationCount: revStatus.revokedCount,
      revocationState: revStatus.state,
      revocationCode: revStatus.code,
      epoch: sourceEpoch,
      checksum: sourceChecksum,
      versionChainsVerified: true,
      integrityOk: integrity.ok,
      verified: true,
    }
  } finally {
    store.close()
  }
}

function readSnapshotFromAnyDb(dbOrStore) {
  if (!dbOrStore) throw new Error('exportMemorySnapshot: db or governanceStore is required')
  if (typeof dbOrStore.getSnapshotData === 'function') {
    return dbOrStore.getSnapshotData()
  }
  const rawDb = typeof dbOrStore.prepare === 'function' ? dbOrStore : dbOrStore.db
  if (!rawDb || typeof rawDb.prepare !== 'function') {
    throw new Error('exportMemorySnapshot: invalid database handle')
  }
  const metaRow = rawDb.prepare("SELECT value_json FROM runtime_state WHERE key = 'meta'").get()
  const meta = metaRow ? safeJsonParse(metaRow.value_json, {}) : {}
  const memRows = rawDb.prepare('SELECT id, payload_json FROM memories ORDER BY seq ASC').all()
  const entries = memRows.map(rowToMemoryEntry)
  const auditRows = rawDb.prepare(
    `SELECT at, action, entry_id, actor, note FROM (
       SELECT seq, at, action, entry_id, actor, note FROM governance_audit ORDER BY seq DESC LIMIT ?
     ) ORDER BY seq ASC`,
  ).all(MAX_AUDIT_SNAPSHOT)
  const audit = auditRows.map((row) => ({
    at: Number(row.at),
    action: row.action,
    entryId: row.entry_id ?? null,
    actor: row.actor ?? null,
    note: row.note ?? null,
  }))
  return {
    version: MEMORY_SNAPSHOT_VERSION,
    epoch: Number.isSafeInteger(meta?.epoch) ? meta.epoch : 0,
    entries,
    audit,
  }
}

/**
 * Atomically export a readable `memory.json` snapshot from `governance.sqlite`
 * using `atomic-write.mjs` (for human inspection and backward-compat read-only consumers).
 */
export function exportMemorySnapshot(
  dbOrStore,
  memoryJsonPath,
  {
    fsImpl = fs,
    mode = 0o600,
    fsync = true,
    cleanupOnError = true,
    beforeRename = null,
  } = {},
) {
  if (typeof memoryJsonPath !== 'string' || !memoryJsonPath.trim()) {
    throw new Error('exportMemorySnapshot: memoryJsonPath is required')
  }
  const snap = readSnapshotFromAnyDb(dbOrStore)
  const payload = {
    version: MEMORY_SNAPSHOT_VERSION,
    epoch: snap.epoch,
    entries: snap.entries,
    audit: snap.audit,
  }
  const serialized = JSON.stringify(payload, null, 2)
  writeFileAtomicSync(memoryJsonPath, serialized, {
    fsImpl,
    mode,
    fsync,
    cleanupOnError,
    beforeRename,
  })
  return {
    ok: true,
    path: path.resolve(memoryJsonPath),
    version: payload.version,
    epoch: payload.epoch,
    entries: payload.entries.length,
    audit: payload.audit.length,
    sha256: sha256Hex(serialized),
    entriesChecksum: computeMemoriesChecksum(payload.entries),
  }
}
