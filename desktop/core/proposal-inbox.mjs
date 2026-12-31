// External agent proposal inbox: ingests isolated pending proposals written by
// hanlin-service (propose_memory) into the live memory store through modelGate.
// Never auto-approves, never verifies, and never locks any entry.
import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomicSync } from './atomic-write.mjs'
import { acquireWriterLock } from './file-lock.mjs'
import { tokenize } from './memory-model.mjs'

const PROPOSAL_FILE_RE = /^prop-[a-f0-9-]+\.json$/i

function normalizeEchoText(text) {
  return String(text ?? '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim()
}

function normalizeSeedRefs(prop) {
  const raw = prop?.hanlinSeedRefs ?? prop?.hanlin_seed_refs
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function extractIdempotencyKey(prop) {
  const raw = prop?.idempotency_key ?? prop?.idempotencyKey ?? prop?.digest ?? null
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null
}

/**
 * Deterministic same-origin rewritten echo detector scoped by hanlinSeedRefs.
 * Blocks proposals that quote, extend, or lightly rewrite a seed memory referenced
 * during the task turn so self-excitation loops cannot enter the live store.
 */
export function detectSeedEcho(proposalContent, seedRefs, existingEntries) {
  if (!Array.isArray(seedRefs) || seedRefs.length === 0) return null
  const propNorm = normalizeEchoText(proposalContent)
  if (!propNorm) return null
  const propTokens = new Set(tokenize(propNorm))
  const refSet = new Set(seedRefs)
  for (const entry of existingEntries || []) {
    if (!entry || !refSet.has(entry.id)) continue
    const seedText = normalizeEchoText(entry.body || entry.content || '')
    if (!seedText) continue
    if (propNorm === seedText || propNorm.includes(seedText) || seedText.includes(propNorm)) {
      return { matchedSeedId: entry.id, reason: 'SUBSTRING_OVERLAP', ratio: 1 }
    }
    const seedTokens = tokenize(seedText)
    if (seedTokens.length === 0) continue
    let overlap = 0
    for (const token of seedTokens) {
      if (propTokens.has(token)) overlap += 1
    }
    const ratio = overlap / seedTokens.length
    if (ratio >= 0.6) {
      return { matchedSeedId: entry.id, reason: 'TOKEN_OVERLAP', ratio: Number(ratio.toFixed(3)) }
    }
  }
  return null
}

function loadIngestedIdempotencyKeys(fsImpl, ingestedDir, governanceStore = null) {
  const seen = new Map()
  if (governanceStore && typeof governanceStore.listProposals === 'function') {
    try {
      for (const rec of governanceStore.listProposals({ status: 'ingested', limit: 50000 })) {
        const key = extractIdempotencyKey(rec)
        if (key && !seen.has(key)) seen.set(key, rec.memory_id ?? null)
      }
    } catch {}
  }
  let names = []
  try {
    names = fsImpl.readdirSync(ingestedDir).filter((n) => PROPOSAL_FILE_RE.test(n))
  } catch {
    return seen
  }
  for (const name of names) {
    try {
      const rec = JSON.parse(fsImpl.readFileSync(path.join(ingestedDir, name), 'utf8'))
      const key = extractIdempotencyKey(rec)
      if (key && !seen.has(key)) seen.set(key, rec.memory_id ?? null)
    } catch {}
  }
  return seen
}

export function resolveProposalQueueDir(config) {
  const explicit = typeof config?.proposalQueueDir === 'string' ? config.proposalQueueDir.trim() : ''
  if (explicit) return path.isAbsolute(explicit) ? path.resolve(explicit) : null
  const dataRoot = typeof config?.extractSync?.dataRoot === 'string' ? config.extractSync.dataRoot.trim() : ''
  if (dataRoot && path.isAbsolute(dataRoot)) return path.join(path.resolve(dataRoot), 'memory-proposals')
  return null
}

function moveWithMetadata(fsImpl, srcPath, destDir, fileName, record) {
  fsImpl.mkdirSync(destDir, { recursive: true })
  const destPath = path.join(destDir, fileName)
  writeFileAtomicSync(destPath, JSON.stringify(record, null, 2) + '\n', { fsImpl, mode: 0o600, fsync: true })
  try { fsImpl.unlinkSync(srcPath) } catch (e) { if (e?.code !== 'ENOENT') throw e }
  return destPath
}

function normalizeProposalSource(prop) {
  const src = prop?.source
  if (src && typeof src === 'object' && !Array.isArray(src)
    && ['session_ref', 'manual'].includes(src.kind)) {
    return src
  }
  const agent = typeof prop?.agent_name === 'string' && prop.agent_name.trim()
    ? prop.agent_name.trim().slice(0, 64)
    : 'external-agent'
  return {
    kind: 'manual',
    projectId: typeof prop?.project_id === 'string' ? prop.project_id.trim() : undefined,
    ref: `external-agent/${agent}`,
    note: `external_agent=${agent}; proposal_id=${String(prop?.proposal_id ?? '')}`.slice(0, 200),
  }
}

function processProposalRecord({
  prop,
  fileName = null,
  store,
  modelGate,
  fallbackProjectId,
  seenIdempotencyKeys,
  currentEntries,
  currentEpoch,
  now,
}) {
  // Gate 1: 强制幂等键去重（同 idempotencyKey/digest 已入库则直接幂等短路）
  const idempotencyKey = extractIdempotencyKey(prop)
  if (idempotencyKey && seenIdempotencyKeys.has(idempotencyKey)) {
    const existingMemoryId = seenIdempotencyKeys.get(idempotencyKey)
    const finalRecord = {
      ...prop,
      status: 'ingested',
      ingested_at: now(),
      memory_id: existingMemoryId,
      result_status: 'duplicate',
      dedupe_reason: 'IDEMPOTENCY_KEY_REPLAY',
    }
    return {
      outcome: 'duplicate',
      record: finalRecord,
      detail: {
        ...(fileName ? { file: fileName } : {}),
        proposalId: prop.proposal_id,
        status: 'duplicate',
        code: 'IDEMPOTENCY_KEY_REPLAY',
        memoryId: existingMemoryId,
      },
    }
  }

  const projectId = (typeof prop.project_id === 'string' && prop.project_id.trim())
    || (typeof fallbackProjectId === 'string' && fallbackProjectId.trim())
    || null
  if (!projectId) {
    const finalRecord = {
      ...prop, status: 'held', held_at: now(), held_code: 'PROJECT_UNRESOLVED',
    }
    return {
      outcome: 'held',
      record: finalRecord,
      detail: {
        ...(fileName ? { file: fileName } : {}),
        proposalId: prop.proposal_id,
        status: 'held',
        code: 'PROJECT_UNRESOLVED',
      },
    }
  }

  // Gate 2: 基于 hanlinSeedRefs 的同源改写回声拦截
  const seedRefs = normalizeSeedRefs(prop)
  const echoHit = detectSeedEcho(prop.content, seedRefs, currentEntries)
  if (echoHit) {
    const finalRecord = {
      ...prop,
      status: 'held',
      held_at: now(),
      held_code: 'SEED_ECHO_BLOCKED',
      held_reason: `同源改写回声拦截：命中种子条目 ${echoHit.matchedSeedId}（${echoHit.reason}）`,
      echo_match: echoHit,
    }
    return {
      outcome: 'held',
      record: finalRecord,
      detail: {
        ...(fileName ? { file: fileName } : {}),
        proposalId: prop.proposal_id,
        status: 'held',
        code: 'SEED_ECHO_BLOCKED',
        matchedSeedId: echoHit.matchedSeedId,
      },
    }
  }

  // Gate 3: 快照版本冲突标注（不静默覆盖漂移）
  const baseEpochRaw = prop.base_epoch ?? prop.snapshot_epoch ?? prop.snapshotEpoch
  const baseEpoch = Number.isSafeInteger(baseEpochRaw) ? baseEpochRaw : null
  const snapshotConflict = baseEpoch !== null && Number.isSafeInteger(currentEpoch) && baseEpoch < currentEpoch
  const snapshotConflictDetail = snapshotConflict
    ? { baseEpoch, currentEpoch, code: 'SNAPSHOT_VERSION_CONFLICT' }
    : null

  const source = normalizeProposalSource(prop)
  if (snapshotConflict) {
    const conflictTag = `snapshot_conflict(base=${baseEpoch},cur=${currentEpoch})`
    source.note = `${source.note ? `${source.note}; ` : ''}${conflictTag}`.slice(0, 200)
  }
  const gate = modelGate({
    source: 'hanlin-service-proposal',
    projectId,
    sessionId: typeof source.sessionId === 'string' ? source.sessionId : null,
  })
  let added
  try {
    added = store.add(
      {
        layer: prop.layer,
        kind: prop.kind,
        title: prop.title,
        content: prop.content,
        ...(typeof prop.summary === 'string' ? { summary: prop.summary } : {}),
        ...(typeof prop.body === 'string' ? { body: prop.body } : {}),
        ...(prop.evidence !== undefined ? { evidence: prop.evidence } : {}),
      },
      { gate, trustedSource: source },
    )
  } catch (err) {
    added = { ok: false, code: err?.code ?? 'INVALID_PROPOSAL', message: String(err?.message ?? err) }
  }

  if (added?.ok) {
    const isDuplicate = added.duplicate === true
      || added.entry?.status !== 'candidate'
      || added.entry?.approval !== 'Pending'
    const resultStatus = isDuplicate ? 'duplicate' : 'Pending'
    if (idempotencyKey) seenIdempotencyKeys.set(idempotencyKey, added.entry?.id ?? null)
    const finalRecord = {
      ...prop,
      status: 'ingested',
      ingested_at: now(),
      memory_id: added.entry?.id ?? null,
      result_status: resultStatus,
      ...(snapshotConflict ? { snapshot_conflict: true, snapshot_conflict_detail: snapshotConflictDetail } : {}),
    }
    return {
      outcome: isDuplicate ? 'duplicate' : 'ingested',
      record: finalRecord,
      detail: {
        ...(fileName ? { file: fileName } : {}),
        proposalId: prop.proposal_id,
        status: resultStatus,
        memoryId: added.entry?.id ?? null,
        ...(snapshotConflict ? { snapshotConflict: true, snapshotConflictDetail } : {}),
      },
    }
  }
  const finalRecord = {
    ...prop,
    status: 'held',
    held_at: now(),
    held_code: added?.code ?? 'ADD_FAILED',
    held_reason: added?.message ?? null,
  }
  return {
    outcome: 'held',
    record: finalRecord,
    detail: {
      ...(fileName ? { file: fileName } : {}),
      proposalId: prop.proposal_id,
      status: 'held',
      code: added?.code ?? 'ADD_FAILED',
    },
  }
}

/**
 * Ingest `status = 'queued'` proposals stored directly in `governance.sqlite`
 * (`memory_proposals` table) through `modelGate` (never auto-approves).
 */
export function ingestGovernanceProposals({
  governanceStore = null,
  store,
  modelGate,
  fallbackProjectId = null,
  now = () => new Date().toISOString(),
} = {}) {
  const gov = governanceStore ?? store?.governanceStore ?? null
  const report = {
    source: 'governance.sqlite',
    scanned: 0,
    ingested: 0,
    duplicates: 0,
    held: 0,
    details: [],
  }
  if (!gov || typeof gov.listProposals !== 'function') return report
  const queued = gov.listProposals({ status: 'queued', limit: 1000 })
  if (!queued.length) return report

  const seenIdempotencyKeys = new Map()
  for (const rec of gov.listProposals({ status: 'ingested', limit: 50000 })) {
    const key = extractIdempotencyKey(rec)
    if (key && !seenIdempotencyKeys.has(key)) seenIdempotencyKeys.set(key, rec.memory_id ?? null)
  }
  const currentEntries = typeof store?.all === 'function' ? store.all() : []
  const currentEpoch = typeof store?.snapshot === 'function' ? (store.snapshot()?.epoch ?? null) : null

  for (const prop of queued) {
    if (!prop || typeof prop !== 'object' || prop.schema_version !== 1 || prop.status !== 'queued') continue
    report.scanned += 1
    const res = processProposalRecord({
      prop,
      store,
      modelGate,
      fallbackProjectId,
      seenIdempotencyKeys,
      currentEntries,
      currentEpoch,
      now,
    })
    gov.upsertProposal(res.record)
    if (res.outcome === 'ingested') report.ingested += 1
    else if (res.outcome === 'duplicate') report.duplicates += 1
    else report.held += 1
    report.details.push(res.detail)
  }
  return report
}

export function ingestProposalQueue({
  queueDir,
  store,
  governanceStore = null,
  modelGate,
  fallbackProjectId = null,
  fsImpl = fs,
  now = () => new Date().toISOString(),
} = {}) {
  const gov = governanceStore ?? store?.governanceStore ?? null
  const report = {
    queueDir: queueDir ?? null,
    scanned: 0,
    ingested: 0,
    duplicates: 0,
    held: 0,
    details: [],
  }

  const mergeGovReport = () => {
    if (!gov) return
    const sqlReport = ingestGovernanceProposals({
      governanceStore: gov, store, modelGate, fallbackProjectId, now,
    })
    report.scanned += sqlReport.scanned
    report.ingested += sqlReport.ingested
    report.duplicates += sqlReport.duplicates
    report.held += sqlReport.held
    report.details.push(...sqlReport.details)
  }

  if (!queueDir || typeof queueDir !== 'string' || !path.isAbsolute(queueDir)) {
    mergeGovReport()
    return report
  }
  let stat
  try {
    stat = fsImpl.lstatSync(queueDir)
  } catch {
    mergeGovReport()
    return report
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    mergeGovReport()
    return report
  }

  let names
  try {
    names = fsImpl.readdirSync(queueDir).filter((name) => PROPOSAL_FILE_RE.test(name)).sort()
  } catch {
    mergeGovReport()
    return report
  }
  if (!names.length) {
    mergeGovReport()
    return report
  }

  // DSH and the standalone reviewer can scan the same queue at once. A
  // non-blocking, short-lived queue lock lets one mover own the whole scan;
  // the other returns a clean no-op instead of racing add()+unlinkSync().
  let queueLock
  try {
    queueLock = acquireWriterLock({
      file: path.join(queueDir, 'proposal-inbox.json'), fsImpl, attempts: 0, intervalMs: 25,
    })
  } catch (e) {
    if (e?.code === 'LOCK_HELD') return { ...report, locked: true }
    throw e
  }
  try {
    const ingestedDir = path.join(queueDir, 'ingested')
    const heldDir = path.join(queueDir, 'held')
    const seenIdempotencyKeys = loadIngestedIdempotencyKeys(fsImpl, ingestedDir, gov)
    const currentEntries = typeof store?.all === 'function' ? store.all() : []
    const currentEpoch = typeof store?.snapshot === 'function' ? (store.snapshot()?.epoch ?? null) : null

    for (const fileName of names) {
      const filePath = path.join(queueDir, fileName)
      let fileStat
      try {
        fileStat = fsImpl.lstatSync(filePath)
      } catch {
        continue
      }
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue
      report.scanned += 1

      let prop
      try {
        prop = JSON.parse(fsImpl.readFileSync(filePath, 'utf8'))
      } catch (e) {
        if (e?.code === 'ENOENT') continue
        report.held += 1
        report.details.push({ file: fileName, status: 'held', code: 'PARSE_ERROR' })
        continue
      }
      if (!prop || typeof prop !== 'object' || prop.schema_version !== 1 || prop.status !== 'queued') {
        continue
      }

      const res = processProposalRecord({
        prop,
        fileName,
        store,
        modelGate,
        fallbackProjectId,
        seenIdempotencyKeys,
        currentEntries,
        currentEpoch,
        now,
      })
      const destDir = res.outcome === 'held' ? heldDir : ingestedDir
      moveWithMetadata(fsImpl, filePath, destDir, fileName, res.record)
      if (gov && typeof gov.upsertProposal === 'function') {
        try { gov.upsertProposal(res.record) } catch {}
      }
      if (res.outcome === 'ingested') report.ingested += 1
      else if (res.outcome === 'duplicate') report.duplicates += 1
      else report.held += 1
      report.details.push(res.detail)
    }
    mergeGovReport()
    return report
  } finally {
    try { queueLock.release() } catch {}
  }
}
