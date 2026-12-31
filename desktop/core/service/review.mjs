/**
 * Local evidence verification and review helpers.
 * Pure Node 24 port of hanlin_service/review.py (zero cross-process Node->Python->Node nesting).
 */

import fs from 'node:fs'
import path from 'node:path'
import { scrub } from './adapters/index.mjs'
import { SHA256_RE, encode, isSubPath, pathsEqual, plainFile, requireCondition } from './vault.mjs'

export const STATES = Object.freeze({ pending: 'Pending', approved: 'Approved', rejected: 'Rejected' })
export const MUTATIONS = new Set(['approve', 'reject', 'withdraw'])

function selector(source) {
  return {
    provider: source.provider,
    source_id: source.source_id,
    conversation_id: source.conversation_id,
  }
}

function isEligible(row) {
  return (
    row.provider !== 'dot'
    && row.extraction_eligible === true
    && (row.role === 'human' || row.role === 'assistant')
    && Boolean(row.content)
  )
}

export function verifyEvidence(call, payload) {
  const scope = selector(payload.source)
  const sha = payload.source?.sha256
  requireCondition(
    typeof sha === 'string' && SHA256_RE.test(sha) && Array.isArray(payload.evidence) && payload.evidence.length > 0,
    'EVIDENCE_INVALID',
    '候选缺少来源哈希或证据',
  )

  const traceOne = ({ node_key: nodeKey, ordinal, role, quote }) => {
    const result = call('trace_evidence', { ...scope, node_key: nodeKey })
    const row = result.message
    requireCondition(
      result.original_text_verified === true
        && isEligible(row)
        && row.main_seq === ordinal
        && row.role === role
        && row.source_reference?.sha256 === sha
        && typeof quote === 'string' && Boolean(quote.trim()) && row.content.includes(quote),
      'EVIDENCE_CHANGED',
      '候选引文与当前授权原文不一致',
    )
    return { quote, context: row.content, message: row, locator: result.current_locator }
  }

  const evidence = payload.evidence.map((item) => traceOne(item))
  const project = payload.project_evidence ?? null
  let projectTrace = null
  if (project !== null) {
    const quote = project.quote
    const cutoff = Math.min(...payload.evidence.map((item) => item.ordinal))
    const hits = call('search_messages', { ...scope, query: quote, limit: 500 })
    const matches = (hits.items || []).filter(
      (r) => r.role === 'human' && r.main_seq !== null && r.main_seq !== undefined && r.main_seq <= cutoff,
    )
    requireCondition(
      hits.total <= 500 && matches.length === 1 && Boolean(payload.project_id) && quote.includes(payload.project_id),
      'PROJECT_EVIDENCE_INVALID',
      '独立项目引文缺失、超序或存在多个可疑锚点',
    )
    const match = matches[0]
    projectTrace = traceOne({ node_key: match.node_key, ordinal: match.main_seq, role: match.role, quote })
  } else {
    requireCondition(payload.project_id === null || payload.project_id === undefined, 'PROJECT_EVIDENCE_INVALID', '明确项目须有独立引文')
  }
  return { verified: true, evidence, project_evidence: projectTrace }
}

export function validateMutationArgs({ reviewAction, reviewer, reason, confirm }) {
  requireCondition(confirm || reviewAction === 'reject', 'CONFIRMATION_REQUIRED', '必须显式确认人工操作')
  requireCondition(
    typeof reviewer === 'string' && reviewer.length > 0 && reviewer === reviewer.trim() && reviewer.length <= 60,
    'INVALID_ARGUMENT',
    '必须提供审核人',
  )
  requireCondition(
    reviewAction === 'approve' || (typeof reason === 'string' && Boolean(reason.trim())),
    'INVALID_ARGUMENT',
    '拒绝与撤销必须填写原因',
  )
  const effectiveReason = reason || '人工确认批准'
  const note = encode({ reviewer, reason: effectiveReason })
  requireCondition(
    Buffer.byteLength(note, 'utf16le') <= 400 && scrub(reviewer) === reviewer && scrub(effectiveReason) === effectiveReason,
    'INVALID_ARGUMENT',
    '审核说明过长或含敏感字段',
  )
  return note
}

export function readLibrarySnapshot(libraryDir, { allowedRoot = null } = {}) {
  const absLib = path.resolve(String(libraryDir))
  const realLib = fs.realpathSync.native(absLib)
  requireCondition(pathsEqual(realLib, absLib), 'UNSAFE_LIBRARY_PATH', '审阅库路径包含重定向')
  if (allowedRoot) {
    const absRoot = path.resolve(String(allowedRoot))
    requireCondition(
      !pathsEqual(absLib, absRoot) && isSubPath(absLib, absRoot),
      'UNSAFE_LIBRARY_PATH',
      '审阅只能使用隔离副本目录',
    )
  }
  const memFile = plainFile(path.join(absLib, 'memory.json'))
  const data = JSON.parse(fs.readFileSync(memFile, 'utf8'))
  requireCondition(
    data && data.version === 1 && Array.isArray(data.entries) && Array.isArray(data.audit),
    'STATE_INVALID',
    '审阅库结构无效',
  )
  return data
}
