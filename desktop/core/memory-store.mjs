// Shared Hanlin memory store: SQLite WAL atomic governance store + read-only memory.json snapshot + trusted WriteGate.
// Tier 2 Stage 2A: retired legacy `exclusive` long-lock mode & WRITER_KEY resident registry.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  normalizeEntry, validateEntry, dedupeKeyOf, isConflict, searchEntries, searchEntriesLegacy, buildIndex, tokenize,
  layerAllowsType, MEMORY_LAYERS, MEMORY_KINDS, presentEntry, DISPLAY_FIELDS,
} from './memory-model.mjs'
import { canonicalPath, readEpochFile, sleepSync } from './file-lock.mjs'
import { inspectEpochHealth } from './runtime-config.mjs'
import { buildSearchIndex } from './retrieval.mjs'
import { createWriteGate, ACTOR_RANK } from './policy.mjs'
import { isImportedMemo, sameMemo } from './import-memo.mjs'
import {
  openGovernanceStore,
  exportMemorySnapshot,
  computeMemoriesChecksum,
  GOVERNANCE_DB_FILENAME,
} from './governance-store.mjs'

export const MEMORY_VERSION = 1
export const MAX_ENTRIES = 5000
export const MAX_AUDIT = 1000
const REJECTION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000
// RELATED links a review candidate; BLOCK_SCORE ends a revival attempt.
const NEAR_DUPLICATE = 0.5
const BLOCK_SCORE = 0.75
const MAINTENANCE_OPS = new Set(['import', 'restore'])
const READ_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const historical = (e) => ['superseded', 'archived', 'invalid'].includes(e.status)
  || ['Superseded', 'Archived', 'Expired'].includes(e.lifecycle)
  || e.verification === 'Refuted' || e.approval === 'Rejected'
const sourceFields = {
  session_ref: ['sessionId', 'seq'], summary_version: ['sessionId', 'versionId'],
  project_fact: ['projectId', 'ref'], task: ['taskId', 'ref'], idea: ['ideaId', 'ref'], rule: ['ref'],
}
function evidenceKey(source) {
  const anchors = sourceFields[source?.kind]?.map((key) => source[key])
  return anchors?.every((value) => Number.isSafeInteger(value) && value >= 0
    || typeof value === 'string' && value.trim()) ? JSON.stringify([source.kind, ...anchors]) : null
}
// 只复制“已实际落盘”的展示字段，避免把读投影的兜底值误当成原值继承/伪造。
const storedDisplay = (row) => DISPLAY_FIELDS.reduce((out, key) => {
  if (row && row[key] !== undefined) out[key] = row[key]
  return out
}, {})

function readFileWithRetry(filePath, fsImpl) {
  let lastError = null
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return fsImpl.readFileSync(filePath, 'utf8')
    } catch (e) {
      if (e?.code === 'ENOENT') return null
      if (READ_RETRY_CODES.has(e?.code)) {
        lastError = e
        sleepSync(5 * (attempt + 1))
        continue
      }
      throw new Error('记忆库不可读，已暂停', { cause: e })
    }
  }
  throw new Error('记忆库读取持续被占用，已暂停', { cause: lastError })
}

export function openMemoryStore({
  file,
  dbPath = null,
  fsImpl = fs,
  now = Date.now,
  maxEntries = MAX_ENTRIES,
  lockMode = 'short',
  syncJsonSnapshot = true,
  // 与插件默认一致：旧算法为默认（零退化），bm25-v2 显式启用。
  searchEngine = 'lexical-v1',
  gate = createWriteGate({ actor: 'system', confirmed: false, source: 'unspecified' }),
  maintenanceVerifier = null,
} = {}) {
  if (typeof file !== 'string' || !file) throw new Error('记忆库缺文件路径')
  if (!gate || typeof gate.decide !== 'function') throw new Error('WriteGate 无效')
  if (lockMode === 'exclusive') {
    throw Object.assign(
      new Error('exclusive 长锁模式已于 Tier 2 Stage 2A 废弃，请使用默认 SQLite WAL 事务存储'),
      { code: 'EXCLUSIVE_LOCK_RETIRED' },
    )
  }
  if (!['short', 'sqlite-wal'].includes(lockMode)) {
    throw new Error('lockMode 必须是 short 或 sqlite-wal')
  }

  const target = canonicalPath(file, fsImpl)
  const dir = path.dirname(target)
  const base = path.basename(target)
  const tmpPrefix = `${base.toLowerCase()}.`
  const epochPath = `${target}.epoch`
  const sqlitePath = dbPath
    ? canonicalPath(dbPath, fsImpl)
    : path.join(dir, GOVERNANCE_DB_FILENAME)

  const gov = openGovernanceStore({ dbPath: sqlitePath, now })

  let entries = []
  let audit = []
  let closed = false
  let halted = null
  let budgetState = { status: 'known', unknownReason: null, reconciledAt: null, resolvedUsd: null, note: null }
  let diskEpoch = 0
  let lastFingerprint = null
  let indexCache = null
  // ponytail: 单份语料索引，commit/load 时失效；收窄过滤的查询会临时重建。
  let searchCache = null

  const assertNoTmp = () => {
    let names
    try { names = fsImpl.readdirSync(dir) } catch (e) {
      if (e?.code === 'ENOENT') return
      throw new Error('记忆库目录不可读，已暂停', { cause: e })
    }
    if (names.some((n) => n.toLowerCase().startsWith(tmpPrefix) && /\.tmp$/i.test(n))) {
      throw Object.assign(new Error('记忆库存在未落盘临时文件，状态不可确认，已暂停；需人工核对后清理'), { code: 'ORPHAN_TMP' })
    }
  }

  function ensureMigratedFromLegacyJson() {
    const preMeta = gov.getMeta()
    if (preMeta.migratedAt !== null || gov.countMemories() > 0 || preMeta.epoch > 0) return
    if (!fsImpl.existsSync(target)) return
    gov.writeTransaction(() => {
      const meta = gov.getMeta()
      if (meta.migratedAt !== null || gov.countMemories() > 0 || meta.epoch > 0) return
      const raw = readFileWithRetry(target, fsImpl)
      if (raw === null) return
      let data
      try { data = JSON.parse(raw) } catch (e) { throw new Error('记忆库不可解析，已暂停', { cause: e }) }
      if (data?.version !== MEMORY_VERSION || !Array.isArray(data.entries)) {
        throw new Error('记忆库格式非法，已暂停')
      }
      const ids = new Set()
      for (const e of data.entries) {
        validateEntry(e)
        if (ids.has(e.id)) throw new Error(`记忆库存在重复 id：${e.id}，已暂停`)
        ids.add(e.id)
      }
      let parsedEpoch = readEpochFile(epochPath, fsImpl)
      if (Number.isSafeInteger(data.epoch) && data.epoch > parsedEpoch) parsedEpoch = data.epoch
      const migratedAudit = Array.isArray(data.audit) ? data.audit.slice(-MAX_AUDIT) : []
      gov.replaceAllMemoriesAndAudit({
        entries: data.entries,
        audit: migratedAudit,
        epoch: parsedEpoch,
      })
      gov.setMetaPatch({
        migratedAt: now(),
        migratedFrom: target,
        sourceChecksum: computeMemoriesChecksum(data.entries),
      })
    })
  }

  function dbFingerprint() {
    const dataVer = gov.db.pragma('data_version')
    const meta = gov.getMeta()
    const haltedVal = gov.getHalted()
    const budgetVal = gov.getBudgetState()
    return `${dataVer}|${meta.epoch}|${haltedVal ?? ''}|${budgetVal.status}:${budgetVal.reconciledAt ?? ''}:${budgetVal.resolvedUsd ?? ''}`
  }

  function loadFromDb() {
    const snap = gov.getSnapshotData()
    const ids = new Set()
    for (const e of snap.entries) {
      validateEntry(e)
      if (ids.has(e.id)) throw new Error(`记忆库存在重复 id：${e.id}，已暂停`)
      ids.add(e.id)
    }
    diskEpoch = snap.epoch
    entries = snap.entries
    audit = snap.audit.slice(-MAX_AUDIT)
    if (snap.halted) halted = snap.halted
    else if (snap.halted === null) halted = null
    budgetState = { ...snap.budgetState }
    indexCache = null
    searchCache = null
    lastFingerprint = dbFingerprint()
  }

  function refreshForRead() {
    if (closed) return
    if (lastFingerprint !== null && dbFingerprint() === lastFingerprint) return
    loadFromDb()
  }

  // Pure, filesystem-free policy decision. Every writer runs this before starting
  // a SQLite write transaction (so denied agents never inflate epoch) and again on
  // the authoritative state inside BEGIN IMMEDIATE.
  function authorizePolicy(operation, payload, callGate, opts = {}) {
    if (closed) return { ok: false, code: 'CLOSED', message: '记忆库已关闭' }
    if (halted) return { ok: false, code: 'HALTED', message: `记忆库已暂停：${halted}` }
    const maintenanceOperation = MAINTENANCE_OPS.has(operation)
    // Maintenance is a separate path: whitelisted operation + verifier ticket +
    // maintenance callGate. A bare boolean or normal gate can never unlock it.
    if (opts.maintenanceAuth) {
      if (!maintenanceOperation) return { ok: false, code: 'OPERATION_DENIED' }
      if (typeof maintenanceVerifier !== 'function') return { ok: false, code: 'MAINTENANCE_UNAVAILABLE' }
      const verified = maintenanceVerifier(opts.maintenanceAuth, operation, payload)
      if (!verified || verified.ok !== true) return verified ?? { ok: false, code: 'INVALID_MAINTENANCE' }
      if (!callGate || typeof callGate.decide !== 'function') return { ok: false, code: 'MAINTENANCE_GATE_REQUIRED' }
      const invoked = callGate.decide(operation, payload)
      if (!invoked.ok) return invoked
      if (invoked.maintenance !== true || invoked.actor !== 'user' || invoked.confirmed !== true) {
        return { ok: false, code: 'INVALID_MAINTENANCE_GATE' }
      }
      return { ok: true, actor: 'user', confirmed: true, maintenance: true }
    }
    if (maintenanceOperation) return { ok: false, code: 'MAINTENANCE_REQUIRED' }
    // Instance gate is the ceiling; a call gate may only narrow authority.
    // Maintenance must never propagate through the instance gate into ordinary ops.
    const rawCeiling = gate.decide(operation, payload)
    if (!rawCeiling.ok) return rawCeiling
    const ceiling = { ...rawCeiling, maintenance: false }
    let effective = ceiling
    if (callGate) {
      if (typeof callGate.decide !== 'function') return { ok: false, code: 'INVALID_GATE' }
      const invoked = callGate.decide(operation, payload)
      if (!invoked.ok) return invoked
      if ((ACTOR_RANK[invoked.actor] ?? -1) > (ACTOR_RANK[ceiling.actor] ?? -1)) {
        return { ok: false, code: 'ACTOR_DENIED' }
      }
      if (invoked.confirmed === true && ceiling.confirmed !== true) {
        return { ok: false, code: 'CONFIRMATION_REQUIRED' }
      }
      if (invoked.maintenance === true) return { ok: false, code: 'MAINTENANCE_REQUIRED' }
      effective = invoked
    }
    // SECURITY: store-level boundary. Policy already denies agents, but a custom gate
    // must not be able to turn an agent decision into user authority for approval ops.
    if (operation !== 'add' && effective.actor !== 'user') return { ok: false, code: 'ACTOR_DENIED' }
    if (effective.actor === 'user' && effective.confirmed !== true) return { ok: false, code: 'CONFIRMATION_REQUIRED' }
    return effective
  }

  function withWriteTx(operation, payload, opts, fn) {
    const preflight = authorizePolicy(operation, payload, opts.gate, opts)
    if (!preflight.ok) return preflight

    let pendingHalt = null
    try {
      return gov.writeTransaction(() => {
        // Check orphan .tmp INSIDE BEGIN IMMEDIATE so a live concurrent writer's
        // transient snapshot export .tmp is never mistaken for a real orphan.
        assertNoTmp()
        loadFromDb()
        const decision = authorizePolicy(operation, payload, opts.gate, opts)
        if (!decision.ok) return decision
        return fn(decision)
      })
    } catch (err) {
      if (err?.__hanlinSnapshotWriteFault) {
        pendingHalt = String(err.cause?.message ?? err.message ?? err).slice(0, 200)
        halted = pendingHalt
        try { gov.setHalted(pendingHalt) } catch {}
        try { loadFromDb() } catch {}
        halted = pendingHalt
        throw new Error('记忆库写入失败，已暂停；临时文件已保留，需人工核对', { cause: err.cause ?? err })
      }
      throw err
    }
  }

  function commit(nextEntries, nextAudit, decision, writeMemoSource, extraState = {}) {
    if (!decision?.ok) return { ok: false, code: decision?.code ?? 'DENIED' }
    for (const e of nextEntries) validateEntry(e)
    if (nextEntries.length > maxEntries) return { ok: false, code: 'CAPACITY', message: `记忆条目已达上限 ${maxEntries}` }
    // Imported originals are written before the store commit; a failed write aborts.
    if (writeMemoSource) {
      const result = writeMemoSource()
      if (!result.ok) return result
    }
    const nextEpoch = Math.max(diskEpoch + 1, now())
    const nextHalted = Object.hasOwn(extraState, 'halted') ? extraState.halted : halted
    const nextBudget = Object.hasOwn(extraState, 'budgetState') ? extraState.budgetState : budgetState
    gov.replaceAllMemoriesAndAudit({
      entries: nextEntries,
      audit: nextAudit,
      epoch: nextEpoch,
      halted: nextHalted,
      budgetState: nextBudget,
    })
    if (syncJsonSnapshot !== false) {
      try {
        exportMemorySnapshot(gov, target, {
          fsImpl,
          mode: 0o600,
          fsync: false,
          cleanupOnError: false,
        })
      } catch (e) {
        throw Object.assign(new Error('快照导出失败'), { __hanlinSnapshotWriteFault: true, cause: e })
      }
    }
    // Commit succeeded in SQLite + snapshot; promote in-memory cache.
    entries = nextEntries
    audit = nextAudit
    halted = nextHalted
    budgetState = { ...nextBudget }
    indexCache = null
    searchCache = null
    diskEpoch = nextEpoch
    lastFingerprint = dbFingerprint()
    return { ok: true }
  }

  const auditAppend = (action, entryId, actor, note) =>
    [...audit, { at: now(), action, entryId: entryId ?? null, actor: actor ?? gate.actor, note: note ? String(note).slice(0, 200) : null }].slice(-MAX_AUDIT)

  // ponytail: bounded O(entries × audit) scan; MAX_ENTRIES/MAX_AUDIT cap it without a second index.
  const squash = (v) => String(v ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}_-]+/gu, ' ').trim()
  const similarity = (candidate, entry) => {
    const left = squash(candidate.content)
    const right = squash(entry.content)
    if (left === right) return 1
    const a = new Set(tokenize(left))
    const b = new Set(tokenize(right))
    if (!a.size || !b.size) return 0
    let shared = 0
    for (const token of a) if (b.has(token)) shared += 1
    return shared / (a.size + b.size - shared)
  }
  const nearEntries = (candidate) => entries
    .filter((x) => x.layer === candidate.layer && x.type === candidate.type
      && ((x.projectId ?? '') === (candidate.projectId ?? '')
        || (candidate.layer === 'M4' && x.scope === 'global' && x.approvedBy === 'user')))
    .map((entry) => ({ entry, score: similarity(candidate, entry) }))
    .filter((x) => x.score >= NEAR_DUPLICATE)
  // SECURITY: 复活/拒绝拦截不能按层过滤。模型把被拒的 M2 事实改投 M1 主张，
  // 层与类型都会变，只比同层就会漏掉。这里只按项目范围比对正文。
  const blockingEntries = (candidate) => entries
    .filter((x) => (x.projectId ?? '') === (candidate.projectId ?? '')
      || (x.scope === 'global' && x.approvedBy === 'user'))
    .map((entry) => ({ entry, score: similarity(candidate, entry) }))
    .filter((x) => x.score >= BLOCK_SCORE)
  const recentRejection = (entry) => {
    if (entry.status === 'active') return false
    const awaitingReview = entry.approval === 'Pending' || (entry.actor !== 'user' && !entry.approvedBy)
    const reject = audit.find((r) => r?.entryId === entry.id && r.actor === 'user' && (r.action === 'reject'
      || awaitingReview && ['invalidate', 'archive'].includes(r.action)))
    if (!reject && entry.approval !== 'Rejected' && !awaitingReview) return false
    const at = reject?.at
      ?? (Number.isSafeInteger(entry.archivedAt) ? entry.archivedAt
        : Number.isSafeInteger(entry.expiredAt) ? entry.expiredAt
          : (entry.approval === 'Rejected' ? entry.updatedAt : null))
    return Number.isSafeInteger(at) && now() - at <= REJECTION_WINDOW_MS
  }

  function addLocked(input, opts, decision) {
    if (entries.length >= maxEntries) {
      const wantContent = String(input?.content ?? '').trim()
      const wantProject = input?.projectId ?? (opts.gate ?? gate)?.projectId ?? null
      const existing = entries.find((x) => String(x.content ?? '').trim() === wantContent
        && (x.projectId ?? null) === (wantProject ?? null))
      if (existing) return { ok: true, duplicate: true, entry: presentEntry(existing), reason: 'CAPACITY_EXISTING' }
      return { ok: false, code: 'CAPACITY', message: `记忆条目已达上限 ${maxEntries}` }
    }
    const actor = decision.actor
    const trusted = opts.gate ?? gate
    // SECURITY: agents get a fixed field allowlist and a host-supplied source identity.
    const trustedInput = actor === 'user'
      ? { ...input, projectId: input.projectId ?? trusted.projectId ?? null, sessionId: input.sessionId ?? trusted.sessionId ?? null, source: opts.trustedSource ?? input.source, actor }
      : {
        layer: input.layer, kind: input.kind, type: input.type, title: input.title, content: input.content,
        displayTitle: input.displayTitle, brief: input.brief, category: input.category, tags: input.tags,
        summary: input.summary, body: input.body, evidence: input.evidence,
        projectId: trusted.projectId ?? null,
        sessionId: input.sessionId !== undefined ? input.sessionId : (trusted.sessionId ?? null),
        source: opts.trustedSource ?? { kind: 'manual' }, actor,
      }
    const e = normalizeEntry(trustedInput, now())
    e.id = `mem-${crypto.randomUUID()}`
    e.logicalId = e.logicalId ?? e.id
    e.createdAt = now()
    e.updatedAt = e.createdAt
    e.approvedBy = actor === 'user' && decision.confirmed === true ? 'user' : null
    // SECURITY: agents (model/system) only ever produce Draft candidates.
    if (actor !== 'user') {
      Object.assign(e, { status: 'candidate', lifecycle: 'Draft', verification: 'Unverified', verified: 'unverified', approval: 'Pending' })
    }
    const newMemoVersion = (row) => opts.writeMemoSource && sameMemo(row, e) && row.source.versionId !== e.source.versionId
    const keyOfEntry = dedupeKeyOf(e)
    const same = entries.filter((x) => dedupeKeyOf(x) === keyOfEntry)
    const sameScope = (x) => (x.scope ?? 'project') === (e.scope ?? 'project')
    const exact = same.find((x) => x.status === 'active' && !historical(x) && sameScope(x) && x.content.trim() === e.content.trim() && !newMemoVersion(x))
    if (exact) return { ok: true, duplicate: true, entry: presentEntry(exact), relatedIds: [exact.id], reason: 'EXACT_ACTIVE' }
    const locked = same.find((x) => sameScope(x) && x.locked && ['active', 'candidate'].includes(x.status))
    if (locked) return { ok: false, code: 'LOCKED', locked: locked.id, message: '同主题已存在锁定记忆，拒绝静默覆盖' }

    const related = nearEntries(e)
    let relatedIds = related.map(({ entry }) => entry.id)
    const lockedNear = related.find(({ entry, score }) => score >= BLOCK_SCORE && sameScope(entry)
      && entry.locked && ['active', 'candidate'].includes(entry.status))
    if (lockedNear) return { ok: false, code: 'LOCKED', locked: lockedNear.entry.id, relatedIds, message: '邻近已有锁定记忆，拒绝静默覆盖' }

    const restoreOf = typeof opts.restoreOf === 'string' ? opts.restoreOf : null
    const restoreTarget = restoreOf ? entries.find((x) => x.id === restoreOf) : null
    const restoring = !!restoreTarget && historical(restoreTarget) && actor === 'user'
      && restoreTarget.approval !== 'Rejected' && decision.confirmed === true
      && sameScope(restoreTarget) && dedupeKeyOf(restoreTarget) === keyOfEntry
      && restoreTarget.content.trim() === e.content.trim()
    if (isImportedMemo(restoreTarget)) return { ok: false, code: 'IMPORT_NEW_VERSION_REQUIRED' }
    if (restoreOf && !restoring) return { ok: false, code: 'INVALID_RESTORE', relatedIds, message: 'restoreOf 必须是用户确认的同范围、同内容历史条目' }
    if (restoring && restoreTarget.locked) return { ok: false, code: 'LOCKED', locked: restoreOf }
    if (restoring && !(typeof opts.reason === 'string' && opts.reason.trim())) return { ok: false, code: 'REASON_REQUIRED' }
    const blocking = blockingEntries(e)
    const terminalRows = blocking.filter(({ entry }) => !newMemoVersion(entry)
      && (entry.status === 'superseded' || entry.supersededBy || entry.verification === 'Refuted'))
    const rejectedRows = blocking.filter(({ entry }) => recentRejection(entry))
    const anchor = evidenceKey(e.source)
    const newEvidence = !!anchor && rejectedRows.length > 0
      && rejectedRows.every(({ entry }) => newMemoVersion(entry) || anchor !== evidenceKey(entry.source))
    const blockingIds = [...new Set([...terminalRows, ...rejectedRows].map((x) => x.entry.id))]
    if (blockingIds.length) relatedIds = [...new Set([...relatedIds, ...blockingIds])]
    if (!restoring) {
      if (terminalRows.length) {
        return actor === 'user'
          ? { ok: false, code: 'RESTORE_REQUIRED', relatedIds: terminalRows.map((x) => x.entry.id), message: '历史条目已被替代或证伪；确需恢复请以 restoreOf 指定原条目并经人审' }
          : { ok: false, code: 'REVIVAL_BLOCKED', relatedIds: terminalRows.map((x) => x.entry.id), reason: 'TERMINAL_HISTORY', message: '历史已被替代或证伪，模型不得复活' }
      }
      if (rejectedRows.length && !newEvidence) {
        return { ok: false, code: 'RECENTLY_REJECTED', relatedIds: rejectedRows.map((x) => x.entry.id), reason: 'RECENT_HUMAN_REJECTION', message: '近期人工拒绝过相同或类似内容；请提供新证据或由用户显式恢复' }
      }
    }

    {
      const pending = same.find((x) => x.status === 'candidate' && x.approval !== 'Rejected' && sameScope(x)
        && x.content.trim() === e.content.trim() && (actor === 'user' || evidenceKey(x.source) === anchor) && !newMemoVersion(x))
      if (pending) return { ok: true, duplicate: true, entry: presentEntry(pending), reason: 'EXACT_CANDIDATE' }
    }
    const sameTopic = entries.filter((x) => x.status === 'active' && x.layer === e.layer && x.type === e.type
      && (x.projectId ?? '') === (e.projectId ?? ''))
    const conflicts = sameTopic.filter((x) => isConflict(x, e)).map((x) => x.id)
    const reviewReason = restoring ? 'EXPLICIT_RESTORE_REVIEW'
      : newEvidence ? 'NEW_EVIDENCE_REVIEW'
        : related.length > 0 ? 'SIMILAR_ENTRY_REVIEW' : conflicts.length > 0 ? 'CONFLICT_REVIEW' : null
    if (reviewReason) {
      Object.assign(e, {
        status: 'candidate', lifecycle: 'Draft', verification: 'Unverified', verified: 'unverified', approval: 'Pending',
        approvedBy: null, relatedIds, reviewReason,
      })
    }
    if (restoring) e.restoreOf = restoreOf
    const action = restoring ? 'restore-request' : conflicts.length ? 'add-conflict' : 'add'
    const nextAudit = auditAppend(action, e.id, actor, restoring ? `${restoreOf} ${opts.reason.trim()}` : relatedIds.join(',') || conflicts.join(','))
    const res = commit([...entries, e], nextAudit, decision, opts.writeMemoSource)
    return res.ok ? { ok: true, entry: e, conflicts, relatedIds, reason: reviewReason } : res
  }

  function add(input, opts = {}) {
    return withWriteTx('add', { entry: input }, opts, (decision) => addLocked(input, opts, decision))
  }

  function verifyLocked(id, opts, decision) {
    const idx = entries.findIndex((x) => x.id === id)
    if (idx < 0) return { ok: false, code: 'NOT_FOUND' }
    const cur = entries[idx]
    if (cur.locked && !(decision.maintenance && opts.force === true)) return { ok: false, code: 'LOCKED', message: '锁定记忆需先解锁' }
    if (opts.reject === true && cur.approval === 'Rejected') return { ok: true, duplicate: true, entry: presentEntry(cur) }
    if (historical(cur)) return { ok: false, code: 'RESTORE_REQUIRED', message: '历史条目需显式提议恢复并审核新候选' }
    if (opts.reject === true) {
      if (cur.status !== 'candidate') return { ok: false, code: 'CANDIDATE_ONLY' }
      const at = now()
      const rejected = presentEntry({
        ...cur, lifecycle: 'Expired', status: 'invalid', verification: 'Unverified', verified: 'unverified',
        approval: 'Rejected', approvedBy: null, invalidAt: at, expiredAt: at, updatedAt: at,
      })
      const res = commit(entries.map((x, i) => (i === idx ? rejected : x)), auditAppend('reject', id, decision.actor, opts.reason), decision)
      return res.ok ? { ok: true, entry: rejected } : res
    }
    const editsText = opts.title !== undefined || opts.content !== undefined
    if (editsText && cur.status !== 'candidate') return { ok: false, code: 'CANDIDATE_ONLY', message: '仅候选记忆可编辑正文或标题；已生效条目请走 supersede' }
    let nextTitle = cur.title
    let nextContent = cur.content
    if (opts.title !== undefined) {
      if (typeof opts.title !== 'string') return { ok: false, code: 'INVALID', message: 'title 必须是字符串' }
      nextTitle = opts.title.trim().slice(0, 200)
    }
    if (opts.content !== undefined) {
      if (typeof opts.content !== 'string') return { ok: false, code: 'INVALID', message: 'content 必须是字符串' }
      nextContent = opts.content.trim().slice(0, 2000)
      if (!nextContent) return { ok: false, code: 'INVALID', message: 'content 不能为空' }
    }
    const nextLayer = MEMORY_LAYERS.includes(opts.layer) ? opts.layer : cur.layer
    const nextKind = MEMORY_KINDS.includes(opts.kind) ? opts.kind : (cur.kind ?? cur.type)
    if (!layerAllowsType(nextLayer, nextKind)) {
      return { ok: false, code: 'INVALID', message: `层级 ${nextLayer} 不允许类型 ${nextKind}` }
    }
    if (isImportedMemo(cur)) {
      if (nextTitle !== cur.title || nextContent !== cur.content || nextLayer !== cur.layer || nextKind !== (cur.kind ?? cur.type)) {
        return { ok: false, code: 'IMPORT_NEW_VERSION_REQUIRED' }
      }
      if (entries.some((row) => row.id !== id && row.status === 'active' && sameMemo(cur, row))) {
        return { ok: false, code: 'USE_SUPERSEDE' }
      }
      if (opts.scope === 'global' || (opts.projectId && opts.projectId !== cur.projectId)) {
        return { ok: false, code: 'SOURCE_SCOPE_REQUIRED' }
      }
    }
    let nextScope = cur.scope ?? 'project'
    let nextProjectId = cur.projectId ?? null
    if (opts.scope === 'global' && nextLayer === 'M4') {
      nextScope = 'global'
      nextProjectId = null
    } else if (opts.scope === 'project') {
      nextScope = 'project'
      if (typeof opts.projectId === 'string' && opts.projectId.trim()) nextProjectId = opts.projectId.trim()
    }
    const next = presentEntry({
      ...cur,
      actor: cur.actor === 'system' ? 'user' : cur.actor,
      title: nextTitle,
      content: nextContent,
      layer: nextLayer,
      kind: nextKind,
      type: nextKind,
      scope: nextScope,
      projectId: nextProjectId,
      status: 'active',
      lifecycle: 'Active',
      verified: opts.disputed === true ? 'disputed' : 'verified',
      verification: opts.disputed === true ? 'Disputed' : 'Verified',
      approval: 'Approved',
      approvedBy: 'user',
      updatedAt: now(),
    })
    const res = commit(entries.map((x, i) => (i === idx ? next : x)), auditAppend('verify', id, decision.actor, opts.reason), decision)
    return res.ok ? { ok: true, entry: next } : res
  }

  function verify(id, opts = {}) {
    return withWriteTx('verify', { id, force: opts.force === true }, opts,
      (decision) => verifyLocked(id, opts, decision))
  }

  function setLockLocked(id, locked, opts, decision) {
    const op = locked === true ? 'setLock' : 'unlock'
    const idx = entries.findIndex((x) => x.id === id)
    if (idx < 0) return { ok: false, code: 'NOT_FOUND' }
    const next = presentEntry({
      ...entries[idx], locked: locked === true,
      lockedBy: locked === true ? decision.actor : null,
      lockedAt: locked === true ? now() : null,
      updatedAt: now(),
    })
    const res = commit(entries.map((x, i) => (i === idx ? next : x)), auditAppend(op, id, decision.actor, opts.reason), decision)
    return res.ok ? { ok: true, entry: next } : res
  }

  function setLock(id, locked, opts = {}) {
    const op = locked === true ? 'setLock' : 'unlock'
    return withWriteTx(op, { id, locked }, opts, (decision) => setLockLocked(id, locked, opts, decision))
  }

  function supersedeLocked(id, input, opts, decision) {
    const old = entries.find((x) => x.id === id)
    if (!old) return { ok: false, code: 'NOT_FOUND' }
    if (old.locked) return { ok: false, code: 'LOCKED', message: '锁定记忆不得被覆盖，请先解锁' }
    const reason = typeof opts.reason === 'string' && opts.reason.trim() ? opts.reason.trim() : null
    if (old.type === 'Decision' && !reason) return { ok: false, code: 'REASON_REQUIRED' }
    if (isImportedMemo(old) && opts.candidateId === undefined) return { ok: false, code: 'IMPORT_NEW_VERSION_REQUIRED' }
    const candidate = opts.candidateId === undefined ? null : entries.find((x) => x.id === opts.candidateId)
    if (opts.candidateId !== undefined && (!candidate || old.status !== 'active' || historical(old)
      || candidate.status !== 'candidate' || candidate.approval !== 'Pending' || candidate.locked
      || !sameMemo(candidate, old) || candidate.source.versionId === old.source.versionId
      || candidate.scope !== old.scope)) {
      return { ok: false, code: 'INVALID_REPLACEMENT_CANDIDATE' }
    }
    const at = now()
    const oldDisplay = storedDisplay(old)
    const inheritDisplay = (!candidate && input?.content !== undefined)
      ? (oldDisplay.category ? { category: oldDisplay.category } : {})
      : oldDisplay
    const nextSource = candidate
      ? candidate.source
      : (input?.source && typeof input.source === 'object' ? input.source : old.source)
    const e = normalizeEntry({
      ...inheritDisplay,
      layer: old.layer,
      kind: old.kind ?? old.type,
      type: old.type,
      scope: old.scope,
      projectId: old.projectId,
      sessionId: old.sessionId,
      ...(candidate ? {} : input),
      source: nextSource,
      actor: decision.actor,
      supersedes: id,
      ...(candidate ? {
        content: candidate.content,
        summary: candidate.summary,
        body: candidate.body,
        evidence: candidate.evidence,
        title: candidate.title,
        source: candidate.source,
        ...storedDisplay(candidate),
      } : {}),
      version: old.version + 1,
    }, at)
    e.id = candidate?.id ?? `mem-${crypto.randomUUID()}`
    e.logicalId = old.logicalId ?? old.id
    Object.assign(e, { status: 'active', lifecycle: 'Active', verified: 'verified', verification: 'Verified', approval: 'Approved', approvedBy: decision.actor === 'user' ? 'user' : null, changeReason: reason, validAt: at, createdAt: candidate?.createdAt ?? at, updatedAt: at })
    const nextOld = presentEntry({
      ...old, status: 'superseded', lifecycle: 'Superseded', supersededBy: e.id,
      invalidAt: Number.isSafeInteger(old.invalidAt) ? old.invalidAt : at, expiredAt: at, updatedAt: at,
    })
    const nextEntries = entries.map((row) => {
      if (row.id === id) return nextOld
      if (row.id === candidate?.id) return e
      return row
    })
    if (!candidate) nextEntries.push(e)
    const res = commit(nextEntries, auditAppend('supersede', e.id, decision.actor, reason), decision)
    return res.ok ? { ok: true, entry: e, previous: nextOld } : res
  }

  function supersede(id, input, opts = {}) {
    return withWriteTx('supersede', { id, reason: opts.reason }, opts,
      (decision) => supersedeLocked(id, input, opts, decision))
  }

  function terminalLocked(id, status, opts, decision) {
    const idx = entries.findIndex((x) => x.id === id)
    if (idx < 0) return { ok: false, code: 'NOT_FOUND' }
    if (entries[idx].locked) return { ok: false, code: 'LOCKED' }
    const cur = entries[idx]
    if (cur.status === 'archived' || cur.status === 'invalid') return { ok: true, duplicate: true, entry: presentEntry(cur) }
    const rejected = cur.status === 'candidate'
    const lifecycle = status === 'archive' ? 'Archived' : 'Expired'
    const next = presentEntry({
      ...cur, status: status === 'archive' ? 'archived' : 'invalid', lifecycle,
      approval: rejected ? 'Rejected' : cur.approval,
      approvedBy: rejected ? null : cur.approvedBy,
      verified: status === 'archive' ? 'unverified' : cur.verified,
      invalidAt: (status === 'invalidate' || status === 'archive') && !Number.isSafeInteger(cur.invalidAt) ? now() : cur.invalidAt,
      archivedAt: status === 'archive' && !Number.isSafeInteger(cur.archivedAt) ? now() : cur.archivedAt,
      expiredAt: now(), archiveReason: typeof opts.reason === 'string' ? opts.reason.slice(0, 200) : null, updatedAt: now(),
    })
    const res = commit(entries.map((x, i) => (i === idx ? next : x)), auditAppend(rejected ? 'reject' : status, id, decision.actor, opts.reason), decision)
    return res.ok ? { ok: true, entry: next } : res
  }

  function terminal(id, status, opts = {}) {
    return withWriteTx(status, { id }, opts, (decision) => terminalLocked(id, status, opts, decision))
  }

  /** Maintenance-only import. Locked records are preserved by id, logicalId and dedupe key. */
  function importSnapshotLocked(snapshot, opts, decision) {
    if (!snapshot || !Array.isArray(snapshot.entries)) return { ok: false, code: 'INVALID' }
    const incoming = snapshot.entries.map((e) => { validateEntry(e); return { ...e } })

    const locked = entries.filter((e) => e.locked)
    const lockedIds = new Set(locked.map((e) => e.id))
    const lockedLogical = new Set(locked.map((e) => e.logicalId).filter(Boolean))
    const lockedKeys = new Set(locked.map((e) => dedupeKeyOf(e)))
    const internal = new Map()
    const seen = []
    for (const e of incoming) {
      const key = dedupeKeyOf(e)
      const content = String(e.content ?? '').trim()
      if (internal.has(key) && internal.get(key) !== content) {
        return { ok: false, code: 'IMPORT_CONFLICT', message: '导入集合内部存在同主题冲突，拒绝静默合并' }
      }
      internal.set(key, content)
      if (seen.some((prev) => isConflict(prev, e))) {
        return { ok: false, code: 'IMPORT_CONFLICT', message: '导入集合内部存在主题冲突，拒绝静默合并' }
      }
      seen.push(e)
    }

    const merged = new Map(entries.map((e) => [e.id, e]))
    let preserved = 0
    let imported = 0
    for (const e of incoming) {
      if (lockedIds.has(e.id) || (e.logicalId && lockedLogical.has(e.logicalId)) || lockedKeys.has(dedupeKeyOf(e))) {
        preserved += 1
        continue
      }
      merged.set(e.id, e)
      imported += 1
    }
    const res = commit([...merged.values()], auditAppend('import', null, decision.actor, `imported=${imported},preserved=${preserved}`), decision)
    return res.ok ? { ok: true, imported, preserved } : res
  }

  function importSnapshot(snapshot, opts = {}) {
    return withWriteTx(opts.restore === true ? 'restore' : 'import', { snapshot }, opts,
      (decision) => importSnapshotLocked(snapshot, opts, decision))
  }

  /** Maintenance-only exact restore. Runs through the same SQLite WAL transaction path. */
  function replaceSnapshotLocked(snapshot, opts, decision) {
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.entries)) return { ok: false, code: 'INVALID' }
    const next = snapshot.entries.map((e) => { validateEntry(e); return { ...e } })
    const incomingById = new Map(next.map((e) => [e.id, e]))
    for (const cur of entries.filter((e) => e.locked)) {
      const kept = incomingById.get(cur.id)
      if (!kept) return { ok: false, code: 'LOCKED', locked: cur.id, message: '备份缺少锁定条目，拒绝恢复' }
      if (isDeepStrictEqual(kept, cur)) continue
      if (isDeepStrictEqual(kept, presentEntry(cur))) {
        const index = next.findIndex((e) => e.id === cur.id)
        next[index] = { ...cur }
        incomingById.set(cur.id, next[index])
        continue
      }
      return { ok: false, code: 'LOCKED', locked: cur.id, message: '备份会改动锁定条目，拒绝恢复' }
    }
    const ids = new Set()
    for (const e of next) {
      if (ids.has(e.id)) return { ok: false, code: 'CORRUPT', message: `备份存在重复 id：${e.id}` }
      ids.add(e.id)
    }
    const res = commit(next, auditAppend('restore', null, decision.actor, `entries=${next.length}`), decision)
    return res.ok ? { ok: true, restored: next.length } : res
  }

  function replaceSnapshot(snapshot, opts = {}) {
    return withWriteTx('restore', { snapshot }, opts,
      (decision) => replaceSnapshotLocked(snapshot, opts, decision))
  }

  const CONFLICT_MAX_PAIRS = 20000
  function conflicts() {
    refreshForRead()
    const out = []
    const groups = new Map()
    for (const e of entries) {
      const k = `${e.layer ?? ''}|${e.type ?? ''}|${e.projectId ?? ''}`
      let list = groups.get(k)
      if (!list) { list = []; groups.set(k, list) }
      list.push(e)
    }
    let pairs = 0
    let truncated = false
    for (const list of groups.values()) {
      if (list.length < 2) continue
      for (let i = 0; i < list.length && !truncated; i += 1) {
        for (let j = i + 1; j < list.length; j += 1) {
          if (pairs >= CONFLICT_MAX_PAIRS) { truncated = true; break }
          pairs += 1
          if (isConflict(list[i], list[j])) {
            out.push({ a: list[i].id, b: list[j].id, key: dedupeKeyOf(list[i]) })
          }
        }
      }
      if (truncated) break
    }
    out.scannedPairs = pairs
    out.truncated = truncated
    return out
  }

  function snapshot() {
    refreshForRead()
    return {
      version: MEMORY_VERSION, file: target, dbPath: sqlitePath, epoch: diskEpoch,
      entries: entries.length, audit: audit.length,
      counts: {
        active: entries.filter((e) => e.status === 'active').length,
        candidate: entries.filter((e) => e.status === 'candidate').length,
        superseded: entries.filter((e) => e.status === 'superseded').length,
        archived: entries.filter((e) => e.status === 'archived').length,
        invalid: entries.filter((e) => e.status === 'invalid').length,
        locked: entries.filter((e) => e.locked).length,
      },
      conflicts: [], conflictTotal: null,
      conflictScan: { skipped: true, reason: 'USE_CHECKUP' },
      lastAuditAt: audit.length ? audit[audit.length - 1].at : null,
      halted,
      budgetState: { ...budgetState },
      epochHealth: inspectEpochHealth(epochPath, { fsImpl }),
      storage: { engine: 'sqlite-wal', dbPath: sqlitePath, journalMode: gov.db.journalMode },
    }
  }

  function cleanupOrphanTmpFiles() {
    let removed = 0
    try {
      for (const name of fsImpl.readdirSync(dir)) {
        if (name.toLowerCase().startsWith(tmpPrefix) && name.toLowerCase().endsWith('.tmp')) {
          try {
            fsImpl.unlinkSync(path.join(dir, name))
            removed += 1
          } catch {}
        }
      }
    } catch {}
    return removed
  }

  function markBudgetUnknown(reason = '外部提炼费用未知，等待人工核销') {
    budgetState = {
      status: 'unknown',
      unknownReason: String(reason || '未知费用').slice(0, 200),
      reconciledAt: null,
      resolvedUsd: null,
      note: null,
    }
    if (!closed) {
      gov.setBudgetState(budgetState)
      lastFingerprint = dbFingerprint()
    }
    return { ok: true, budgetState: { ...budgetState } }
  }

  function recoverHalted(opts = {}) {
    if (closed) return { ok: false, code: 'CLOSED', message: '记忆库已关闭' }
    if (opts.confirm !== true) {
      return { ok: false, code: 'CONFIRMATION_REQUIRED', message: '解除 halted 熔断态必须显式 confirm: true' }
    }
    refreshForRead()
    const prevHalted = halted
    halted = null
    const auth = authorizePolicy('recover_halted', { reason: opts.reason ?? 'manual recovery' }, opts.gate, opts)
    if (!auth.ok) {
      halted = prevHalted
      return auth
    }
    const removedTmp = opts.cleanupOrphanTmp === false ? 0 : cleanupOrphanTmpFiles()
    const reason = typeof opts.reason === 'string' && opts.reason.trim()
      ? opts.reason.trim().slice(0, 200)
      : 'manual halted recovery'
    const res = gov.writeTransaction(() => {
      const snap = gov.getSnapshotData()
      entries = snap.entries
      audit = snap.audit.slice(-MAX_AUDIT)
      diskEpoch = snap.epoch
      budgetState = { ...snap.budgetState }
      halted = null
      const decision = authorizePolicy('recover_halted', { reason }, opts.gate, opts)
      if (!decision.ok) return decision
      return commit(entries, auditAppend('recover_halted', target, decision.actor, reason), decision, null, { halted: null })
    })
    if (!res?.ok) {
      halted = prevHalted
      try { gov.setHalted(prevHalted) } catch {}
      return res
    }
    return { ok: true, recovered: Boolean(prevHalted), previousHalted: prevHalted, removedTmp, halted: null }
  }

  function reconcileBudget(opts = {}) {
    if (closed) return { ok: false, code: 'CLOSED', message: '记忆库已关闭' }
    if (opts.confirm !== true) {
      return { ok: false, code: 'CONFIRMATION_REQUIRED', message: '核销未知预算态必须显式 confirm: true' }
    }
    const resolvedUsd = Number(opts.resolvedUsd ?? 0)
    if (!Number.isFinite(resolvedUsd) || resolvedUsd < 0) {
      return { ok: false, code: 'INVALID_ARGUMENT', message: 'resolvedUsd 必须为非负有限数' }
    }
    const reason = typeof opts.reason === 'string' && opts.reason.trim()
      ? opts.reason.trim().slice(0, 200)
      : `reconcile budget=${resolvedUsd}`
    const nextBudget = {
      status: 'known',
      unknownReason: null,
      reconciledAt: now(),
      resolvedUsd,
      note: reason,
    }
    const res = withWriteTx('reconcile_budget', { resolvedUsd, reason }, opts, (decision) => {
      return commit(entries, auditAppend('reconcile_budget', target, decision.actor, reason), decision, null, { budgetState: nextBudget })
    })
    if (!res?.ok) return res
    return { ok: true, budgetState: { ...budgetState } }
  }

  function close() {
    if (closed) return { ok: true, duplicate: true }
    closed = true
    return gov.close()
  }

  try {
    ensureMigratedFromLegacyJson()
    loadFromDb()
  } catch (e) {
    closed = true
    try { gov.close() } catch {}
    throw e
  }

  // 无收窄过滤时复用同一份语料索引；带过滤的查询由 searchEntries 现建（索引不跨集合复用）。
  const corpusIndex = () => {
    if (!searchCache || searchCache.source !== entries) {
      searchCache = { source: entries, index: buildSearchIndex(entries) }
    }
    return searchCache.index
  }
  const hasNarrowing = (q) => ['projectId', 'sessionId', 'taskId', 'type', 'status', 'layer'].some((k) => q?.[k])
    || Number.isFinite(q?.from) || Number.isFinite(q?.to)
  const searchWith = searchEngine === 'lexical-v1' ? searchEntriesLegacy : searchEntries

  return {
    add, verify, setLock, supersede,
    reject: (id, opts) => verify(id, { ...opts, reject: true }),
    archive: (id, opts) => terminal(id, 'archive', opts),
    invalidate: (id, opts) => terminal(id, 'invalidate', opts),
    importSnapshot, replaceSnapshot, conflicts,
    recoverHalted, reconcileBudget, markBudgetUnknown,
    _forceHaltForTest: (reason = 'injected halt') => {
      halted = String(reason).slice(0, 200)
      if (!closed) {
        gov.setHalted(halted)
        lastFingerprint = dbFingerprint()
      }
    },
    list: (filter = {}) => {
      refreshForRead()
      return searchWith(entries, { ...filter, q: filter.q ?? '' }, hasNarrowing(filter) ? null : corpusIndex()).map(presentEntry)
    },
    search: (query = {}) => {
      refreshForRead()
      return searchWith(entries, query, hasNarrowing(query) ? null : corpusIndex()).map(presentEntry)
    },
    all: () => { refreshForRead(); return entries.map(presentEntry) },
    snapshot,
    rebuildIndex: () => {
      refreshForRead()
      indexCache = buildIndex(entries)
      return { tokens: indexCache.size, entries: entries.length }
    },
    exportSnapshot: (destPath = target, opts = {}) => exportMemorySnapshot(gov, destPath, { fsImpl, ...opts }),
    integrityCheck: (opts) => gov.integrityCheck(opts),
    governanceStore: gov,
    dbPath: sqlitePath,
    close,
    writerInfo: () => ({
      canonical: target, dbPath: sqlitePath, token: null, epoch: diskEpoch,
      gate: gate.actor, lockMode: 'short', storageEngine: 'sqlite-wal', activeLock: false,
    }),
  }
}
