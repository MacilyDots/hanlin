/**
 * Read-only cross-client project status and neutral handoff card projection.
 * Zero LLM calls, zero write side effects, strict Dot isolation, and fail-closed revocation enforcement.
 * Exact parity with Python hanlin_service/project_handoff.py.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { clean } from './adapters/index.mjs'
import * as memory from './memory.mjs'
import { ServiceError, digest, encode, now, requireCondition } from './vault.mjs'

export const PROVIDER_LABELS = Object.freeze({
  dsh: 'DSH',
  antigravity: 'Antigravity',
  codex: 'Codex',
  chatgpt_official: 'ChatGPT',
  chatgpt_incremental: 'ChatGPT',
})
export const DYNAMIC_CLIENT_PROVIDERS = new Set(['dsh', 'antigravity', 'codex'])

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PATH_EXTRACT_RE = /[A-Za-z]:\\[^\s"'`<>|*?()\[\]{},;，。！？、；：（）【】「」]+/g
const NOISE_PATH_RE = /(?:^|[\\/])(?:_tmp|temp|tmp|rollback|node_modules|\.git|\.pytest_cache|__pycache__)(?:[\\/]|$)/i
function resolveUserHome() {
  try {
    return os.homedir()
  } catch {
    return process.env.USERPROFILE || process.env.HOME || ''
  }
}
const USER_HOME = resolveUserHome().replace(/[\\/]+$/, '').toLowerCase()
const COARSE_ROOTS = new Set(USER_HOME ? [USER_HOME, `${USER_HOME}\\.dsh`] : [])
const SENSITIVE_PATH_RE = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.credentials(?:\.[^\\/]*)?|credentials\.[^\\/]*|secrets?\.[^\\/]*|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|auth\.json|cookies?\.[^\\/]*|[^\\/]*\.(?:pem|key|pfx|p12|jks|kdbx))$/i
const SENSITIVE_TEXT_RE = new RegExp(
  '(?:api[_-]?key|secret|password|passphrase|credential|private[_-]?key)\\s*[:=：＝]\\s*\\S+' +
  '|(?:token|auth(?:orization)?)\\s*[:=：＝]\\s*(?:bearer\\s+)?[A-Za-z0-9._~+/-]{12,}' +
  '|bearer\\s+[A-Za-z0-9._~+/-]{12,}' +
  '|-----BEGIN [A-Z ]*PRIVATE KEY-----' +
  '|sk-[A-Za-z0-9_-]{16,}' +
  '|AKIA[0-9A-Z]{16}' +
  '|gh[pousr]_[A-Za-z0-9]{20,}' +
  '|xox[baprs]-[A-Za-z0-9-]{10,}' +
  '|(?:密码|密钥|凭据|令牌|口令|私钥)\\s*[:=：＝]\\s*\\S+',
  'i',
)
const REDACTION_MARKER_RE = /\[已脱敏\/[^\]]+\]/
const WHITESPACE_RE = /\s+/g

function isSensitiveText(text) {
  return SENSITIVE_TEXT_RE.test(text)
}

function redactSensitivePaths(text) {
  return text.replace(PATH_EXTRACT_RE, (raw) => {
    const trimmed = raw.replace(/[.,:;!?`'")\]\\]+$/, '')
    if (SENSITIVE_PATH_RE.test(trimmed)) {
      return `[已脱敏路径]${raw.slice(trimmed.length)}`
    }
    return raw
  })
}

function compactSnippet(text, maxLen = 140) {
  if (typeof text !== 'string') return ''
  const [cleaned, redactions] = clean(text)
  if (Object.keys(redactions).length > 0 || isSensitiveText(text) || REDACTION_MARKER_RE.test(cleaned)) {
    return ''
  }
  const safe = redactSensitivePaths(cleaned)
  const oneLine = safe.replace(WHITESPACE_RE, ' ').trim()
  if (!oneLine) return ''
  return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`
}

function normalizeWindowsPath(raw) {
  return raw.replace(/\\{2,}/g, '\\').replace(/[.,:;!?`'")\]\\]+$/, '')
}

function isCoarseOrNoisePath(norm) {
  const low = norm.toLowerCase()
  if (COARSE_ROOTS.has(low)) return true
  if (NOISE_PATH_RE.test(norm)) return true
  const parts = norm.split('\\').filter(Boolean)
  if (parts.length <= 2 && !(parts.length > 0 && parts[parts.length - 1].includes('.'))) return true
  return false
}

function extractSafePaths(text, limit = 5) {
  if (typeof text !== 'string' || !text) return []
  const out = []
  const seen = new Set()
  for (const match of text.matchAll(PATH_EXTRACT_RE)) {
    const raw = normalizeWindowsPath(match[0])
    if (raw.length < 4 || raw.length > 220) continue
    if (isCoarseOrNoisePath(raw)) continue
    if (SENSITIVE_PATH_RE.test(raw) || isSensitiveText(raw)) continue
    const [cleaned, redactions] = clean(raw)
    if (Object.keys(redactions).length > 0 || cleaned !== raw) continue
    const key = raw.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(raw)
    if (out.length >= limit) break
  }
  return out
}

function parseIsoMs(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  let raw = value.trim()
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) raw += 'Z'
  const ms = Date.parse(raw)
  return Number.isNaN(ms) ? null : ms
}

function formatUtcIso(ms) {
  return new Date(ms).toISOString().replace(/\.000Z$/, '+00:00').replace(/Z$/, '+00:00')
}

function formatTs(value) {
  let ms = null
  if (Number.isInteger(value) && value > 0) {
    ms = value
  } else {
    ms = parseIsoMs(value)
  }
  if (ms === null) return '未知时间'
  const d = new Date(ms)
  const pad2 = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`
}

function entryAnchor(entry) {
  const entryId = String(entry.id || 'unknown')
  const revSrc = [entryId, entry.version ?? 1, entry.updatedAt ?? null, entry.content || '']
  const rev8 = digest(encode(revSrc)).slice(0, 8)
  return `[${entryId}@${rev8}]`
}

function entryDedupText(entry) {
  let text = typeof entry.content === 'string' ? entry.content : ''
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && typeof parsed.summary === 'string' && parsed.summary.trim()) {
      text = parsed.summary.trim()
    }
  } catch {}
  const cleaned = compactSnippet(text, 2000)
  if (cleaned) return cleaned
  return compactSnippet(entry.title, 2000) || String(entry.id || '')
}

function handoffCitation(entry) {
  const citation = memory.sourceCitation(entry)
  citation.anchor = entryAnchor(entry)
  return citation
}

function dedupeProjectEntries(rows) {
  const ordered = rows.slice().sort(memory.compareSortKey)
  const groups = new Map()
  const orderKeys = []
  let dedupedCount = 0
  for (const entry of ordered) {
    const fp = memory.textFingerprint(entryDedupText(entry))
    if (!groups.has(fp)) {
      groups.set(fp, [entry, []])
      orderKeys.push(fp)
    } else {
      groups.get(fp)[1].push(entry)
      dedupedCount += 1
    }
  }
  return [orderKeys.map((fp) => groups.get(fp)), dedupedCount]
}

function dedupeRecentSessions(sessions) {
  const deduped = []
  const byFp = new Map()
  let dedupedCount = 0
  for (const session of sessions) {
    const title = String(session.title || '').trim()
    const summary = String(session.summary || '').trim()
    const key = title && summary
      ? `${memory.textFingerprint(title)}|${memory.textFingerprint(summary)}`
      : `|${String(session.conversation_id || '')}`
    if (!byFp.has(key)) {
      byFp.set(key, session)
      deduped.push(session)
    } else {
      const winner = byFp.get(key)
      if (!Array.isArray(winner.merged_sessions)) winner.merged_sessions = []
      winner.merged_sessions.push({
        provider: session.provider,
        provider_label: session.provider_label,
        source_id: session.source_id,
        conversation_id: session.conversation_id,
        last_active_at: session.last_active_at,
      })
      dedupedCount += 1
    }
  }
  return [deduped, dedupedCount]
}

function entrySummary(entry, maxLen = 120) {
  let text = typeof entry.content === 'string' ? entry.content : ''
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && typeof parsed.summary === 'string' && parsed.summary.trim()) {
      text = parsed.summary.trim()
    }
  } catch {}
  const summary = compactSnippet(text, maxLen)
  if (summary) return summary
  return compactSnippet(entry.title, maxLen) || '（已脱敏摘要）'
}

function discoveryRootsPresent(entry) {
  const present = []
  for (const key of ['session_root', 'brain_root', 'conversations_root', 'sessions_root']) {
    const val = entry[key]
    if (typeof val === 'string' && val.trim()) {
      const raw = val.trim()
      try {
        if (path.isAbsolute(raw) && fs.existsSync(raw) && fs.statSync(raw).isDirectory()) {
          present.push(path.resolve(raw))
        }
      } catch {}
    }
  }
  return present
}

function loadConfigPayload(configPath) {
  let data
  try {
    data = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch {
    throw new ServiceError('CONFIG_INVALID', '授权配置缺失、不可读或无效')
  }
  requireCondition(data && typeof data === 'object' && Array.isArray(data.sources), 'CONFIG_INVALID', '授权配置须包含 sources 数组')
  return data
}

function authorizedBindingSpecs(configData, serviceProject, profile = null) {
  const allowedKeys = new Set()
  const pinnedCid = new Map()
  const profileProjects = Array.isArray(profile?.conversation_projects) ? new Set(profile.conversation_projects) : null
  const profileProviders = Array.isArray(profile?.providers) ? new Set(profile.providers) : null

  const allowRow = (provider, pid) => {
    if (provider === 'dot' || typeof provider !== 'string') return false
    if (serviceProject !== null && serviceProject !== undefined && pid !== serviceProject) return false
    if (profileProjects && !profileProjects.has(pid)) return false
    if (profileProviders && !profileProviders.has(provider)) return false
    return true
  }

  for (const row of configData.sources || []) {
    if (!row || typeof row !== 'object') continue
    const { provider, source_id: sid, project_id: pid = null } = row
    if (typeof sid !== 'string' || !allowRow(provider, pid)) continue
    const k = `${provider}|${sid}|${pid ?? ''}`
    allowedKeys.add(k)
    pinnedCid.set(k, typeof row.conversation_id === 'string' ? row.conversation_id : null)
  }
  const discoveryRows = (configData.discovery || []).filter((r) => r && typeof r === 'object' && r.enabled !== false)
  for (const row of discoveryRows) {
    const { provider, source_id: sid, project_id: pid = null } = row
    if (typeof sid !== 'string' || !allowRow(provider, pid)) continue
    allowedKeys.add(`${provider}|${sid}|${pid ?? ''}`)
  }
  return { allowedKeys, pinnedCid, discoveryRows, profileProjects, profileProviders }
}

function isSourcePrefixAllowed(provider, sourceId, projectId, allowedKeys) {
  const exact = `${provider}|${sourceId}|${projectId ?? ''}`
  if (allowedKeys.has(exact)) return true
  for (const entry of allowedKeys) {
    const [p, sid, pid] = entry.split('|')
    if (
      p === provider
      && (pid || null) === (projectId ?? null)
      && (
        sourceId === sid
        || sourceId.startsWith(`${sid}-`)
        || sourceId.startsWith(`${sid}_`)
        || sourceId.startsWith(`${sid}:`)
        || sourceId.startsWith(`${sid}/`)
      )
    ) {
      return true
    }
  }
  return false
}

function scanActiveClientsAndSessions({
  configPath,
  db,
  access,
  serviceProject,
  recentLimit,
  recentWindow = 8000,
}) {
  const configData = loadConfigPayload(configPath)
  const { allowedKeys, pinnedCid, discoveryRows, profileProviders } = authorizedBindingSpecs(
    configData,
    serviceProject,
    access?.profile ?? null,
  )

  const ruleByBinding = new Map()
  for (const b of db.prepare("SELECT id, provider, source_id, project_id FROM bindings WHERE provider != 'dot'").all()) {
    const { provider, source_id: sid, project_id: pid } = b
    if (serviceProject !== null && serviceProject !== undefined && pid !== serviceProject) continue
    if (!isSourcePrefixAllowed(provider, sid, pid, allowedKeys)) continue
    ruleByBinding.set(b.id, {
      binding: b.id,
      provider,
      source_id: sid,
      project_id: pid,
      conversation_id: pinnedCid.get(`${provider}|${sid}|${pid ?? ''}`) ?? null,
    })
  }

  const recentRows = db.prepare(
    `SELECT r.binding, r.conversation_id, MAX(r.id) AS last_rev_id, MAX(r.timestamp) AS last_ts
     FROM (
       SELECT id, binding, conversation_id, timestamp, role, is_head
       FROM revisions
       ORDER BY id DESC
       LIMIT ?
     ) r
     WHERE r.is_head = 1 AND r.role != 'unknown'
     GROUP BY r.binding, r.conversation_id
     ORDER BY last_rev_id DESC`,
  ).all(recentWindow)

  const cutoff30dMs = Date.now() - 30 * 24 * 60 * 60 * 1000
  const providerStats = new Map()
  const pickedByProject = new Map()

  for (const row of recentRows) {
    const rule = ruleByBinding.get(row.binding)
    if (!rule) continue
    const cid = row.conversation_id
    if (typeof cid !== 'string' || !cid) continue
    if (rule.conversation_id !== null && rule.conversation_id !== cid) continue
    if (access.denied(rule, cid)) continue
    const provider = rule.provider
    if (provider === 'dot') continue
    const tsMs = parseIsoMs(row.last_ts)
    if (DYNAMIC_CLIENT_PROVIDERS.has(provider)) {
      if (!providerStats.has(provider)) {
        providerStats.set(provider, { recent_30d_conversations: 0, last_active_ms: null, last_active_at: null })
      }
      const stat = providerStats.get(provider)
      if (tsMs !== null && tsMs >= cutoff30dMs) stat.recent_30d_conversations += 1
      if (tsMs !== null && (stat.last_active_ms === null || tsMs > stat.last_active_ms)) {
        stat.last_active_ms = tsMs
        stat.last_active_at = formatUtcIso(tsMs)
      }
    }
    const pid = rule.project_id || 'unassigned'
    if (!pickedByProject.has(pid)) pickedByProject.set(pid, [])
    const bucket = pickedByProject.get(pid)
    if (bucket.length < recentLimit) {
      bucket.push({
        rule,
        binding: row.binding,
        conversation_id: cid,
        last_rev_id: Number(row.last_rev_id || 0),
        last_ts: row.last_ts,
      })
    }
  }

  const archiveByProject = {}
  for (const [pid, items] of pickedByProject.entries()) {
    let sessions = []
    const keyPaths = []
    const seenPaths = new Set()
    const providersSeen = []
    for (const item of items) {
      const conv = db.prepare('SELECT title FROM conversations WHERE binding = ? AND conversation_id = ?').get(
        item.binding,
        item.conversation_id,
      )
      const tail = db.prepare(
        `SELECT role, timestamp, seq, content
         FROM revisions
         WHERE binding = ? AND conversation_id = ? AND is_head = 1 AND role != 'unknown'
         ORDER BY seq DESC
         LIMIT 8`,
      ).all(item.binding, item.conversation_id)
      let latestMs = parseIsoMs(item.last_ts)
      let snippet = ''
      for (const rev of tail) {
        const revMs = parseIsoMs(rev.timestamp)
        if (revMs !== null && (latestMs === null || revMs > latestMs)) latestMs = revMs
        const body = typeof rev.content === 'string' ? rev.content : ''
        if (!snippet) {
          const cand = compactSnippet(body, 140)
          if (cand) snippet = cand
        }
        if (!isSensitiveText(body)) {
          for (const p of extractSafePaths(body, 5)) {
            const pk = p.toLowerCase()
            if (!seenPaths.has(pk) && keyPaths.length < 5) {
              seenPaths.add(pk)
              keyPaths.push(p)
            }
          }
        }
      }
      const rawTitle = compactSnippet(conv ? conv.title : '', 90)
      const readableTitle = rawTitle && !UUID_RE.test(rawTitle)
        ? rawTitle
        : (compactSnippet(snippet, 60) || item.conversation_id)
      const provider = item.rule.provider
      const label = PROVIDER_LABELS[provider] ?? provider
      if (!providersSeen.includes(label)) providersSeen.push(label)
      sessions.push({
        provider,
        provider_label: label,
        source_id: item.rule.source_id,
        conversation_id: item.conversation_id,
        title: readableTitle,
        summary: snippet || readableTitle,
        last_active_at: latestMs !== null ? formatUtcIso(latestMs) : null,
        _sort_ts: latestMs ?? 0,
      })
    }
    sessions.sort((a, b) => b._sort_ts - a._sort_ts)
    const latestAt = sessions.length > 0 ? sessions[0].last_active_at : null
    for (const s of sessions) delete s._sort_ts
    let archiveDeduped
    ;[sessions, archiveDeduped] = dedupeRecentSessions(sessions)
    archiveByProject[pid] = {
      archive_project_id: pid,
      providers: providersSeen,
      last_active_at: latestAt,
      recent_sessions: sessions,
      key_paths: keyPaths,
      deduped_count: archiveDeduped,
    }
  }

  const activeClients = []
  const seenProviders = new Set()
  for (const entry of discoveryRows) {
    const provider = entry.provider
    if (typeof provider !== 'string' || !DYNAMIC_CLIENT_PROVIDERS.has(provider)) continue
    if (profileProviders && !profileProviders.has(provider)) continue
    if (seenProviders.has(provider)) continue
    const roots = discoveryRootsPresent(entry)
    if (roots.length === 0) continue
    seenProviders.add(provider)
    const stat = providerStats.get(provider) || {}
    activeClients.push({
      provider,
      label: PROVIDER_LABELS[provider] ?? provider,
      source_id: entry.source_id ?? null,
      local_roots_present: roots.length,
      recent_30d_conversations: Number(stat.recent_30d_conversations || 0),
      last_active_at: stat.last_active_at ?? null,
    })
  }
  activeClients.sort((a, b) => (parseIsoMs(b.last_active_at) ?? -Infinity) - (parseIsoMs(a.last_active_at) ?? -Infinity))
  return [activeClients, archiveByProject]
}

function countPendingProposals(proposalQueueDir) {
  const counts = {}
  if (typeof proposalQueueDir !== 'string' || !proposalQueueDir.trim()) return counts
  if (!fs.existsSync(proposalQueueDir) || !fs.statSync(proposalQueueDir).isDirectory()) return counts
  let files
  try { files = fs.readdirSync(proposalQueueDir) } catch { return counts }
  for (const name of files) {
    if (!name.startsWith('prop-') || !name.toLowerCase().endsWith('.json')) continue
    const p = path.join(proposalQueueDir, name)
    try {
      if (!fs.statSync(p).isFile()) continue
      const payload = JSON.parse(fs.readFileSync(p, 'utf8'))
      const pid = payload?.projectId || payload?.project_id
      if (typeof pid === 'string' && pid.trim()) {
        const k = pid.trim()
        counts[k] = (counts[k] ?? 0) + 1
      }
    } catch {}
  }
  return counts
}

function buildMemoryProjects(memoryConfig, access) {
  if (!memoryConfig) return [{}, []]
  const [rawEntries, allowedSet] = memory.loadRawMemoryEntries(memoryConfig, access)
  const [authEntries, allowedProjects] = memory.authoritativeEntries(memoryConfig, access)
  const queueCounts = countPendingProposals(memoryConfig.proposal_queue_dir)

  const candidateCounts = {}
  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object') continue
    const pid = entry.projectId
    if (allowedSet.has(pid) && entry.status === 'candidate') {
      candidateCounts[pid] = (candidateCounts[pid] ?? 0) + 1
    }
  }

  const grouped = new Map(allowedProjects.map((pid) => [pid, []]))
  for (const entry of authEntries) {
    if (entry.verification === 'Refuted') continue
    const pid = entry.projectId
    if (grouped.has(pid)) grouped.get(pid).push(entry)
  }

  const result = {}
  for (const pid of allowedProjects) {
    const rawRows = grouped.get(pid) || []
    const [dedupedGroups, projectDeduped] = dedupeProjectEntries(rawRows)
    const rows = dedupedGroups.map(([winner]) => winner)

    const topicContents = new Map()
    for (const e of rows) {
      const title = String(e.title || '').trim()
      if (!title) continue
      const key = `${e.layer ?? ''}|${e.kind || e.type || ''}|${title}`
      if (!topicContents.has(key)) topicContents.set(key, new Set())
      topicContents.get(key).add(memory.textFingerprint(entryDedupText(e)))
    }
    let conflicts = 0
    for (const vals of topicContents.values()) {
      if (vals.size > 1) conflicts += vals.size
    }

    const makeHandoffItem = (entry, duplicates) => {
      const item = {
        id: entry.id ?? null,
        anchor: entryAnchor(entry),
        summary: entrySummary(entry, 120),
        updated_at: entry.updatedAt || entry.createdAt || null,
      }
      const citation = handoffCitation(entry)
      if (citation.source !== null) item.source = citation.source
      if (citation.evidence_hint !== null) item.evidence_hint = citation.evidence_hint
      if (duplicates.length > 0) {
        item.deduped_ids = duplicates.map((d) => d.id).filter((id) => typeof id === 'string' && id)
        item.merged_anchors = duplicates.map((d) => entryAnchor(d))
        item.merged_sources = duplicates.map((d) => handoffCitation(d))
      }
      return item
    }

    const decisions = dedupedGroups
      .filter(([e]) => e.layer === 'M3')
      .slice(0, 3)
      .map(([e, dups]) => makeHandoffItem(e, dups))
    const activeTasks = dedupedGroups
      .filter(([e]) => e.layer === 'M1')
      .slice(0, 4)
      .map(([e, dups]) => makeHandoffItem(e, dups))

    const keyPaths = []
    const seenPaths = new Set()
    for (const e of rows) {
      const blob = `${e.title || ''}\n${e.content || ''}`
      if (isSensitiveText(blob)) continue
      for (const p of extractSafePaths(blob, 5)) {
        const pk = p.toLowerCase()
        if (!seenPaths.has(pk) && keyPaths.length < 5) {
          seenPaths.add(pk)
          keyPaths.push(p)
        }
      }
      if (keyPaths.length >= 5) break
    }

    let latestEntry = null
    let latestVal = -Infinity
    for (const e of rows) {
      const v = Number(e.updatedAt || e.createdAt || 0)
      if (v > latestVal) {
        latestVal = v
        latestEntry = e
      }
    }

    const projectMergedSources = dedupedGroups
      .filter(([, dups]) => dups.length > 0)
      .map(([winner, dups]) => ({
        winner_id: winner.id ?? null,
        winner_anchor: entryAnchor(winner),
        deduped_ids: dups.map((d) => d.id).filter((id) => typeof id === 'string' && id),
        merged_anchors: dups.map((d) => entryAnchor(d)),
        merged_sources: dups.map((d) => handoffCitation(d)),
      }))

    const projectObj = {
      project_id: pid,
      active_memory_count: rows.length,
      deduped_count: projectDeduped,
      last_memory_updated_at:
        latestEntry && Number.isInteger(latestEntry.updatedAt) && latestEntry.updatedAt > 0
          ? formatUtcIso(latestEntry.updatedAt)
          : null,
      latest_memory_summary: latestEntry ? entrySummary(latestEntry, 120) : null,
      decisions,
      active_tasks: activeTasks,
      conflicts,
      pending_candidates: (candidateCounts[pid] ?? 0) + (queueCounts[pid] ?? 0),
      key_paths: keyPaths,
    }
    if (projectMergedSources.length > 0) {
      projectObj.merged_sources = projectMergedSources
    }
    result[pid] = projectObj
  }
  return [result, allowedProjects]
}

function collectCrossProjectItems(projects) {
  let crossDeduped = 0
  const merge = (kindKey, perProjectCap) => {
    const merged = []
    const byFp = new Map()
    for (const proj of projects) {
      for (const item of (proj[kindKey] || []).slice(0, perProjectCap)) {
        const fp = memory.textFingerprint(String(item.summary || ''))
        const anchors = [item.anchor, ...(item.merged_anchors || [])]
        const updatedAt = Number(item.updated_at || 0)
        if (!byFp.has(fp)) {
          const rec = {
            project_id: proj.project_id,
            summary: item.summary,
            updated_at: updatedAt,
            anchors: [...new Set(anchors)],
          }
          byFp.set(fp, rec)
          merged.push(rec)
        } else {
          const existing = byFp.get(fp)
          if (updatedAt > existing.updated_at) {
            existing.project_id = proj.project_id
            existing.summary = item.summary
            existing.updated_at = updatedAt
            existing.anchors = [...new Set([...anchors, ...existing.anchors])]
          } else {
            for (const anc of anchors) {
              if (!existing.anchors.includes(anc)) existing.anchors.push(anc)
            }
          }
          crossDeduped += 1
        }
      }
    }
    return merged
  }
  return [merge('decisions', 2), merge('active_tasks', 2), crossDeduped]
}

export function formatNeutralHandoffMarkdown({
  scopeLabel,
  activeClients,
  projects,
  archiveGroups,
  mergedDecisions = null,
  mergedTasks = null,
}) {
  const lines = [`## 跨端项目交接｜${scopeLabel}`]
  const clientLabels = activeClients.map((c) => c.label)
  lines.push(`- 本机活跃端：${clientLabels.length > 0 ? clientLabels.join(' / ') : '未检测到本地活跃端'}`)

  let topSession = null
  for (const grp of archiveGroups) {
    if (grp.recent_sessions && grp.recent_sessions.length > 0) {
      topSession = grp.recent_sessions[0]
      break
    }
  }
  if (topSession) {
    lines.push(`- 当前停驻：[${topSession.provider_label}] ${topSession.title}（${formatTs(topSession.last_active_at)}）`)
  } else if (projects.length > 0 && projects[0].latest_memory_summary) {
    lines.push(`- 当前停驻：[权威记忆] ${projects[0].latest_memory_summary}`)
  } else {
    lines.push('- 当前停驻：暂无跨端会话记录')
  }

  let decisions = mergedDecisions
  let tasks = mergedTasks
  if (decisions === null || tasks === null) {
    ;[decisions, tasks] = collectCrossProjectItems(projects)
  }

  const allDecisions = decisions.map((d) => `${d.summary} ${d.anchors.join(' ')}`)
  const allPaths = []
  const seenPaths = new Set()
  const allBlockers = []
  const nextSteps = []

  for (const t of tasks) {
    allBlockers.push(`进行中（${t.project_id}）：${t.summary} ${t.anchors.join(' ')}`)
    if (nextSteps.length < 2) nextSteps.push(`继续闭环（${t.project_id}）：${t.summary}`)
  }
  for (const proj of projects) {
    for (const p of proj.key_paths || []) {
      if (!seenPaths.has(p.toLowerCase()) && allPaths.length < 4) {
        seenPaths.add(p.toLowerCase())
        allPaths.push(p)
      }
    }
    if ((proj.conflicts || 0) > 0) {
      allBlockers.push(`记忆冲突未决（${proj.project_id}）：${proj.conflicts} 条`)
    }
    if ((proj.pending_candidates || 0) > 0) {
      allBlockers.push(`待审核记忆提案（${proj.project_id}）：${proj.pending_candidates} 条`)
    }
  }
  for (const grp of archiveGroups) {
    for (const p of grp.key_paths || []) {
      if (!seenPaths.has(p.toLowerCase()) && allPaths.length < 4) {
        seenPaths.add(p.toLowerCase())
        allPaths.push(p)
      }
    }
  }

  if (allDecisions.length > 0) {
    lines.push(`- 现行决议：${allDecisions.slice(0, 2).join('；')}`)
  }
  if (allPaths.length > 0) {
    lines.push('### 关键路径')
    for (const p of allPaths.slice(0, 4)) lines.push(`- \`${p}\``)
  }
  if (allBlockers.length > 0) {
    lines.push('### 待拍板 / 阻塞')
    for (const b of allBlockers.slice(0, 4)) lines.push(`- ${b}`)
  }
  lines.push('### 下一步')
  if (nextSteps.length > 0) {
    nextSteps.slice(0, 2).forEach((step, idx) => lines.push(`${idx + 1}. ${step}`))
  } else {
    lines.push('1. 基于上述停驻点与关键路径继续推进当前主线。')
  }
  lines.push('> 来源：hanlin-service 本地只读快照（仅 Active+Approved 记忆与非 Dot 跨端归档，零模型调用）。')
  return lines.join('\n')
}

export function buildProjectHandoff({
  configPath,
  db,
  access,
  serviceProject = null,
  memoryConfig,
  args = {},
}) {
  const projectId = args.project_id ?? null
  const recentLimit = args.recent_limit ?? 5
  const includeMarkdown = args.include_markdown ?? true
  requireCondition(Number.isInteger(recentLimit) && recentLimit >= 1 && recentLimit <= 10, 'INVALID_ARGUMENT', 'recent_limit 必须是 1 至 10 的整数')
  requireCondition(typeof includeMarkdown === 'boolean', 'INVALID_ARGUMENT', 'include_markdown 必须是布尔值')

  const [activeClients, archiveByProject] = scanActiveClientsAndSessions({
    configPath,
    db,
    access,
    serviceProject,
    recentLimit,
  })
  const [memByProject, allowedMemProjects] = buildMemoryProjects(memoryConfig, access)

  const authorizedScope = new Set([...allowedMemProjects, ...Object.keys(archiveByProject)])
  let selectedProjects
  let selectedArchives
  let scopeLabel
  if (projectId !== null) {
    requireCondition(authorizedScope.has(projectId), 'ACCESS_DENIED', '请求的项目不在当前记忆或跨端归档授权范围内')
    selectedProjects = Object.hasOwn(memByProject, projectId) ? [memByProject[projectId]] : []
    selectedArchives = Object.hasOwn(archiveByProject, projectId)
      ? [archiveByProject[projectId]]
      : Object.values(archiveByProject)
    scopeLabel = projectId
  } else {
    selectedProjects = Object.values(memByProject)
    selectedArchives = Object.values(archiveByProject)
    scopeLabel = '全项目总览'
  }

  const [mergedDecisions, mergedTasks, crossDeduped] = collectCrossProjectItems(selectedProjects)
  const memoryDeduped = selectedProjects.reduce((acc, p) => acc + Number(p.deduped_count || 0), 0)
  const archiveDeduped = selectedArchives.reduce((acc, g) => acc + Number(g.deduped_count || 0), 0)
  const totalDeduped = memoryDeduped + archiveDeduped + crossDeduped

  const result = {
    generated_at: now(),
    scope: projectId || 'all',
    authority: 'readonly_approved_and_non_dot_archive',
    deduped_count: totalDeduped,
    dedup_breakdown: {
      memories: memoryDeduped,
      archive_sessions: archiveDeduped,
      cross_project_items: crossDeduped,
    },
    active_clients: activeClients,
    projects: selectedProjects,
    archive_activity: selectedArchives,
  }
  if (includeMarkdown) {
    result.handoff_markdown = formatNeutralHandoffMarkdown({
      scopeLabel,
      activeClients,
      projects: selectedProjects,
      archiveGroups: selectedArchives,
      mergedDecisions,
      mergedTasks,
    })
  }
  return result
}
