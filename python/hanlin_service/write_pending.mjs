import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isSensitiveText, MAX_CONTENT_CHARS, MAX_TITLE_CHARS, modelGate, openMemoryStore, resolveDisplayMeta, SEMANTIC_CATEGORIES }
  from '../../desktop/core/index.mjs'

const PROJECT = 'hanlin-service'
const PROVIDERS = ['chatgpt_official', 'chatgpt_incremental', 'dsh', 'antigravity']
const CATEGORIES = ['decision', 'suggestion', 'claim', 'failure_lesson', 'verified_procedure', 'constraint']
const PEOPLE = ['human', 'assistant']
const ATTRIBUTION = [...PEOPLE, 'unknown']
const FIELDS = ['category', 'summary', 'sender', 'content_author', 'decision_maker',
  'effective_time', 'current_status', 'project_id', 'origin']
const CORE_REJECTIONS = new Set(['LOCKED', 'REVIVAL_BLOCKED', 'RECENTLY_REJECTED', 'CAPACITY'])

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value, limit) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit
const identifier = (value, limit) => text(value, limit) && value.trim() === value
const quoteText = value => typeof value === 'string' && value.trim().length > 0
  && !/\[已脱敏\/|\[中段略去\]|<\/?system-reminder\b|\[file-mount:/i.test(value)
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

function require(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code })
}

export function checkLibraryPaths(root) {
  const dir = path.join(root, 'hanlin-data')
  const file = path.join(dir, 'memory.json')
  const claim = `${file}.lock.claim`
  const required = [path.dirname(root), root]
  const directories = [...required, dir, claim]
  const paths = [...directories, file, `${file}.epoch`, `${file}.lock`, path.join(claim, 'claim.json')]
  for (const target of paths) {
    const stat = fs.lstatSync(target, { throwIfNoEntry: false })
    if (!stat) {
      require(!required.includes(target), 'UNSAFE_LIBRARY_PATH')
      continue
    }
    require(!stat.isSymbolicLink() && (directories.includes(target) ? stat.isDirectory() : (stat.isFile() && stat.nlink === 1))
      && samePath(fs.realpathSync.native(target), target), 'UNSAFE_LIBRARY_PATH')
  }
  if (process.platform === 'win32') {
    // Node lstat recognizes symlinks and junctions. FileAttributes also covers other Windows reparse tags.
    const executable = path.join(process.env.SystemRoot ?? '', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    require(path.isAbsolute(executable), 'LIBRARY_CHECK_FAILED')
    const command = [
      '$ErrorActionPreference = "Stop"',
      'foreach ($target in (ConvertFrom-Json $env:HANLIN_LIBRARY_CHECK_PATHS)) {',
      '  try { $attrs = [IO.File]::GetAttributes($target) }',
      '  catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { continue }',
      '  if ($attrs -band [IO.FileAttributes]::ReparsePoint) { exit 2 }',
      '}',
      'exit 0',
    ].join('\n')
    const checked = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
      env: { ...process.env, HANLIN_LIBRARY_CHECK_PATHS: JSON.stringify(paths) },
      stdio: 'ignore', timeout: 10000, windowsHide: true,
    })
    require(checked.status !== 2, 'UNSAFE_LIBRARY_PATH')
    require(checked.status === 0 && !checked.error, 'LIBRARY_CHECK_FAILED')
  }
  return file
}

function compareCitation(a, b) {
  return a.ordinal - b.ordinal || (a.quote < b.quote ? -1 : Number(a.quote > b.quote))
}

function anchorIdentity(anchor, code, sourceCode = 'INELIGIBLE_SOURCE') {
  require(record(anchor), code)
  const { provider, source_id, conversation_id, role, node_key, ordinal, source } = anchor
  require(PROVIDERS.includes(provider) && PEOPLE.includes(role) && !source?.host_injected, sourceCode)
  require(identifier(source_id, 512) && identifier(conversation_id, 120) && identifier(node_key, 512)
    && Number.isSafeInteger(ordinal) && ordinal >= 0 && record(source)
    && typeof source.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(source.sha256), code)
  return { provider, source_id, conversation_id, sha256: source.sha256.toLowerCase(), ordinal, node_key, role }
}

function prepare(row) {
  require(row?.eligible_pending === true, 'NOT_ELIGIBLE')
  const { window, candidate, evidence, project_anchor } = row
  require(text(window, 160) && record(candidate) && FIELDS.every(key => Object.hasOwn(candidate, key))
    && text(candidate.summary, 400) && CATEGORIES.includes(candidate.category)
    && PEOPLE.includes(candidate.sender) && ATTRIBUTION.includes(candidate.content_author)
    && ATTRIBUTION.includes(candidate.decision_maker) && Array.isArray(evidence) && evidence.length > 0,
  'INVALID_CANDIDATE')
  const { category, summary, sender, decision_maker, effective_time, current_status, project_id, origin, project_evidence } = candidate
  require(origin === 'direct' && ['current', 'verified'].includes(current_status)
    && (!['decision', 'constraint'].includes(category) || sender === 'human')
    && (category !== 'decision' || (current_status === 'current' && decision_maker === 'human'))
    && (category !== 'verified_procedure' || current_status === 'verified'), 'NOT_ELIGIBLE')
  require(project_id === null || text(project_id, 100), 'INVALID_PROJECT')
  if (project_id !== null || project_evidence != null) {
    require(project_id !== null && record(project_evidence) && identifier(project_evidence.tag, 160)
      && quoteText(project_evidence.quote) && project_evidence.quote.length <= 500
      && project_evidence.quote.includes(project_id), 'INVALID_PROJECT_EVIDENCE')
  } else require(project_anchor == null, 'INVALID_PROJECT_ANCHOR')
  let group
  const citations = []
  for (const citation of evidence) {
    const anchor = citation?.anchor
    require(identifier(citation?.tag, 160) && quoteText(citation.quote), 'INVALID_EVIDENCE')
    const identity = anchorIdentity(anchor, 'INVALID_ANCHOR')
    const { provider, source_id, conversation_id, sha256, role, node_key, ordinal } = identity
    group ??= { provider, source_id, conversation_id, sha256 }
    require(['provider', 'source_id', 'conversation_id', 'sha256'].every(key => group[key] === identity[key]),
      'MIXED_SOURCE_GROUP')
    citations.push({ ordinal, node_key, role, quote: citation.quote })
  }
  if (project_evidence != null) {
    const identity = anchorIdentity(project_anchor, 'INVALID_PROJECT_ANCHOR', 'INVALID_PROJECT_ANCHOR')
    require(project_anchor.tag === project_evidence.tag
      && ['provider', 'source_id', 'conversation_id', 'sha256'].every(key => group[key] === identity[key])
      && identity.ordinal <= Math.min(...citations.map(citation => citation.ordinal)), 'INVALID_PROJECT_ANCHOR')
  }
  require(citations.some(citation => citation.role === 'human') && citations.some(citation => citation.role === sender),
    'UNSUPPORTED_ATTRIBUTION')
  require(effective_time === null || (text(effective_time, 80)
    && citations.some(citation => citation.quote.includes(effective_time))),
  'INVALID_EFFECTIVE_TIME')
  const fields = Object.fromEntries(FIELDS.map(key => [key, candidate[key]]))
  // The upstream contract already resolved tag to an independent project anchor.
  if (project_evidence != null) fields.project_evidence = { quote: project_evidence.quote }
  const ordered = [...new Map(citations.sort(compareCitation).map(citation => [JSON.stringify(citation), citation])).values()]
  const payload = { ...fields, source: group, evidence: ordered }
  const body = JSON.stringify(payload)
  require(![window, body, ...ordered.map(citation => citation.quote), project_evidence?.quote].some(isSensitiveText),
    'SENSITIVE_TEXT')
  require(body.length <= MAX_CONTENT_CHARS, 'CONTENT_TOO_LONG')
  const seq = ordered[0].ordinal
  const source = { kind: 'session_ref', sessionId: group.conversation_id, seq,
    ref: `sha256:${group.sha256}/${group.provider}/${seq}-${ordered.at(-1).ordinal}` }
  const entry = category === 'decision' ? { layer: 'M3', kind: 'Decision' } : { layer: 'M2', kind: 'Claim' }
  // 4 个纯展示字段与证据载荷解耦：只挂在条目顶层，不写进 content 的引文 JSON。
  // 白名单由 core 的 resolveDisplayMeta 统一把关，非法 category 自动归一/回退，绝不因此多调一次模型。
  const display = resolveDisplayMeta({
    ...entry, title: summary, content: summary, body,
    displayTitle: candidate.displayTitle, brief: candidate.brief,
    category: candidate.semanticCategory ?? candidate.displayCategory, tags: candidate.tags,
  })
  if (!SEMANTIC_CATEGORIES.includes(display.category)) throw Object.assign(new Error('INVALID_DISPLAY_CATEGORY'), { code: 'INVALID_CANDIDATE' })
  return { payload, source, entry: {
    ...entry, title: summary.slice(0, MAX_TITLE_CHARS), content: summary, summary, body,
    evidence: ordered, ...display,
  } }
}

function contradictoryAnchor(left, right) {
  return (left.ordinal === right.ordinal || left.node_key === right.node_key)
    && (left.ordinal !== right.ordinal || left.node_key !== right.node_key || left.role !== right.role)
}

function savedRow(entry) {
  if (entry.source?.kind !== 'session_ref') return null
  for (const raw of [entry.body, entry.content]) {
    try {
      const payload = JSON.parse(raw)
      if (record(payload?.source) && Array.isArray(payload.evidence)) return { entry, payload }
    } catch {}
  }
  return null
}

export function writePending(batch, openStore, { preserveProjects = false } = {}) {
  require(Array.isArray(batch?.candidates), 'INVALID_BATCH')
  const candidates = []
  const prepared = []
  for (const [index, row] of batch.candidates.entries()) {
    const receipt = { index }
    candidates.push(receipt)
    if (text(row?.window, 160) && !isSensitiveText(row.window)) receipt.window = row.window
    try {
      const item = prepare(row)
      require(!item.payload.evidence.some((left, i) => item.payload.evidence.slice(i + 1)
        .some(right => contradictoryAnchor(left, right))), 'ANCHOR_CONFLICT')
      prepared.push({ item, receipt })
    } catch (error) {
      Object.assign(receipt, { status: 'held', code: error.code ?? 'INVALID_CANDIDATE' })
    }
  }

  let error
  if (prepared.length) {
    const gate = modelGate({ source: PROJECT, projectId: PROJECT })
    const store = openStore(gate)
    try {
      const saved = store.all().filter(row => preserveProjects || row.projectId === PROJECT).map(savedRow).filter(Boolean)
      for (const { item, receipt } of prepared) {
        if (error) {
          Object.assign(receipt, { status: 'not_attempted', code: error })
          continue
        }
        const { payload, entry, source } = item
        const projectId = preserveProjects && payload.project_evidence ? payload.project_id : PROJECT
        const group = saved.filter(row => row.entry.projectId === projectId
          && Object.keys(payload.source).every(key => row.payload.source[key] === payload.source[key]))
        const inconsistent = group.filter(row => row.payload.evidence.some(left => left && payload.evidence
          .some(right => contradictoryAnchor(left, right))))
        if (inconsistent.length) {
          Object.assign(receipt, { status: 'held', code: 'ANCHOR_CONFLICT', relatedIds: inconsistent.map(row => row.entry.id) })
          continue
        }
        const same = group.find(row => row.entry.content === entry.content && ['candidate', 'active'].includes(row.entry.status)
          && row.entry.approval !== 'Rejected')
        if (same) {
          Object.assign(receipt, { status: 'duplicate', id: same.entry.id, existingApproval: same.entry.approval })
          continue
        }
        const sharedEvidenceIds = group.filter(row => ['candidate', 'active'].includes(row.entry.status)
          && row.payload.evidence.some(left => left && payload.evidence.some(right => left.node_key === right.node_key
            && left.quote === right.quote))).map(row => row.entry.id)
        try {
          const callGate = modelGate({ source: PROJECT, projectId, sessionId: source.sessionId })
          const added = store.add(entry, { gate: callGate, trustedSource: source })
          if (!added.ok) {
            const code = added.code ?? 'ADD_FAILED'
            if (!CORE_REJECTIONS.has(code)) error = code
            Object.assign(receipt, { status: error ? 'error' : 'held', code,
              relatedIds: added.relatedIds ?? (added.locked ? [added.locked] : []) })
            continue
          }
          const savedEntry = added.entry
          if (added.duplicate) {
            Object.assign(receipt, { status: 'duplicate', id: savedEntry.id, existingApproval: savedEntry.approval })
            continue
          }
          require(savedEntry.status === 'candidate' && savedEntry.approval === 'Pending'
            && savedEntry.lifecycle === 'Draft' && savedEntry.verification === 'Unverified'
            && savedEntry.locked === false && savedEntry.approvedBy === null && savedEntry.actor === 'model'
            && savedEntry.projectId === projectId && savedEntry.content === entry.content
            && savedEntry.summary === entry.summary && savedEntry.body === entry.body
            && JSON.stringify(savedEntry.evidence) === JSON.stringify(entry.evidence)
            && Object.keys(source).every(key => savedEntry.source[key] === source[key])
            && ['displayTitle', 'brief', 'category', 'tags'].every(key => JSON.stringify(savedEntry[key]) === JSON.stringify(entry[key])),
          'UNEXPECTED_CORE_RESULT')
          saved.push({ entry: savedEntry, payload })
          Object.assign(receipt, { status: 'Pending', id: savedEntry.id, source,
            conflicts: added.conflicts ?? [], relatedIds: added.relatedIds ?? [], sharedEvidenceIds })
        } catch (err) {
          error = err.code ?? 'ADD_FAILED'
          Object.assign(receipt, { status: 'error', code: error })
        }
      }
    } finally {
      const closed = store.close()
      if (!closed.ok) error ??= closed.code ?? 'LOCK_RELEASE_FAILED'
    }
  }
  const written = candidates.filter(row => row.status === 'Pending').length
  const duplicates = candidates.filter(row => row.status === 'duplicate').length
  return { candidates, written, inserted: written, duplicate: duplicates, duplicates,
    held: candidates.filter(row => row.status === 'held').length, ...(error ? { error } : {}) }
}

if (import.meta.main) {
  try {
    require(process.argv.length === 2, 'STDIN_ONLY')
    const dir = fs.realpathSync.native(path.dirname(fileURLToPath(import.meta.url)))
    const root = fs.realpathSync.native(path.dirname(dir))
    require(path.basename(dir) === 'hanlin_service', 'UNSAFE_WORKSPACE')
    let batch
    try {
      batch = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(0)))
    } catch {
      require(false, 'INVALID_JSON')
    }
    const result = writePending(batch, gate => {
      const file = checkLibraryPaths(root)
      if (!fs.existsSync(path.dirname(file))) {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        checkLibraryPaths(root)
      }
      return openMemoryStore({ file, gate })
    })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (result.error) process.exitCode = 1
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ error: error.code ?? 'WRITE_PENDING_FAILED' })}\n`)
    process.exitCode = 1
  }
}
