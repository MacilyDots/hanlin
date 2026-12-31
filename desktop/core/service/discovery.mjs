/**
 * Fail-closed workspace-bound discovery for DSH v4, Antigravity, and Codex transcripts.
 * Exact parity with Python hanlin_service/discovery.py.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { isForbiddenCredentialPath } from '../sensitive-text.mjs'
import { ROLES, inspectSource, readGroups, sourcePath } from './adapters/index.mjs'
import { FILENAME_RE as CODEX_FILENAME_RE } from './adapters/codex.mjs'
import { jsonlEvents } from './adapters/common.mjs'
import {
  IDENTIFIER,
  SHA256_RE,
  ServiceError,
  atomicJson,
  digest,
  encode,
  parseExactJson,
  pathsEqual,
  plainFile,
  requireCondition,
} from './vault.mjs'

export const ALLOWED = Object.freeze({
  dsh: Object.freeze(['C:\\workspace\\hanlin']),
  antigravity: Object.freeze(['C:\\workspace\\hanlin', 'C:\\workspace\\research']),
  codex: Object.freeze(['C:\\workspace\\hanlin', 'C:\\workspace\\research']),
})

export const FORBIDDEN_WORKSPACE_PART = /^(?:\.env(?:\..*)?|\.credentials(?:\..*)?|credentials(?:\..*)?|\.ssh|\.gnupg|\.aws)$/i
const FILE_URI_RE = /file:\/\/\/[^\s<>"')\]}]+/gi
const WORKSPACE_TAG_RE = /<workspace_path>\s*([A-Za-z]:[\\/][^<\r\n]+?)\s*<\/workspace_path>/gi
const WORKSPACE_KV_RE = /(?:Workspace(?:\s+Path|\s+Root)?|Active\s+Workspace|Working\s+[Dd]irectory|Current\s+working\s+directory|CWD|Repository)\s*[:=]\s*`?"?([A-Za-z]:[\\/][^\r\n<>"'|*?`]+)`?"?/gi

export const CACHE_VERSION = 2
export const CACHE_TTL_SECONDS = 24 * 60 * 60
const WITNESS_FIELDS = ['path', 'size', 'mtime_ns', 'ctime_ns', 'device', 'inode']
const SKIP_REASONS = new Set([
  'invalid_unreadable_or_no_importable_rows', 'unprovable_workspace', 'outside_or_mixed_workspace',
  'outside_workspace', 'sensitive_workspace', 'subagent_session',
  'no_transcript', 'invalid_or_unreadable', 'not_directory', 'invalid_id', 'no_session_file', 'invalid_db',
])
const DSH_SAFE_CHAR = /^[A-Za-z0-9._-]$/
const DSH_FORBIDDEN_DECODED = new Set(['<', '>', '"', '|', '?', '*'])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function statId(targetPath, { candidate = false } = {}) {
  let st
  try {
    st = fs.lstatSync(targetPath, { bigint: true })
  } catch {
    return null
  }
  if (st.isSymbolicLink() || (!candidate && !st.isFile())) {
    return null
  }
  const intVal = (b) => (b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : JSON.rawJSON(b.toString()))
  return {
    path: String(targetPath),
    size: intVal(st.size),
    mtime_ns: intVal(st.mtimeNs),
    ctime_ns: intVal(st.ctimeNs),
    device: intVal(st.dev),
    inode: intVal(st.ino),
  }
}

function isSymlinkOrReparse(targetPath) {
  let st
  try {
    st = fs.lstatSync(targetPath)
  } catch {
    return true
  }
  if (st.isSymbolicLink()) return true
  try {
    const real = fs.realpathSync.native(targetPath)
    if (!pathsEqual(real, targetPath)) return true
  } catch {
    return true
  }
  return false
}

function cacheKey(root) {
  const keyPath = path.join(root, '.discovery-cache.key')
  try {
    const fd = fs.openSync(keyPath, 'wx', 0o600)
    try {
      fs.writeSync(fd, crypto.randomBytes(32))
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch (err) {
    if (!err || err.code !== 'EEXIST') throw err
  }
  const key = fs.readFileSync(plainFile(keyPath))
  requireCondition(key.length === 32, 'STATE_INVALID', '发现缓存签名密钥无效')
  return key
}

function witnessEqual(a, b) {
  if (!a || !b) return false
  const norm = (v) => (JSON.isRawJSON(v) ? v.rawJSON : String(v))
  return WITNESS_FIELDS.every((k) => norm(a[k]) === norm(b[k]))
}

class DiscoveryCache {
  constructor(root, configSha256, { readOnly = false } = {}) {
    this.path = path.join(String(root), 'discovery-cache.json')
    this.configSha256 = configSha256
    this.readOnly = readOnly
    this.createdAt = Math.floor(Date.now() / 1000)
    this.records = {}
    this.seen = new Set()
    this.dirty = true
    this.key = null
    try {
      const keyPath = path.join(path.dirname(this.path), '.discovery-cache.key')
      if (readOnly) {
        if (!fs.existsSync(keyPath)) return
        const key = fs.readFileSync(plainFile(keyPath))
        requireCondition(key.length === 32, 'STATE_INVALID', '发现缓存签名密钥无效')
        this.key = key
      } else {
        this.key = cacheKey(path.dirname(this.path))
      }
      plainFile(this.path)
      requireCondition(fs.statSync(this.path).size <= 32 * 1024 * 1024, 'STATE_INVALID', '发现缓存过大')
      const envelope = parseExactJson(fs.readFileSync(this.path, 'utf8'))
      const envKeys = envelope && typeof envelope === 'object' ? Object.keys(envelope).sort() : []
      requireCondition(
        envKeys.length === 2 && envKeys[0] === 'hmac_sha256' && envKeys[1] === 'payload',
        'STATE_INVALID',
        '发现缓存签名无效',
      )
      const { payload, hmac_sha256: signature } = envelope
      const expected = this._sign(payload)
      requireCondition(
        typeof signature === 'string' && signature.length === expected.length
          && /^[\x00-\x7f]+$/.test(signature)
          && crypto.timingSafeEqual(Buffer.from(signature, 'utf8'), Buffer.from(expected, 'utf8')),
        'STATE_INVALID',
        '发现缓存签名无效',
      )
      const pKeys = payload && typeof payload === 'object' ? Object.keys(payload).sort() : []
      const age = Date.now() / 1000 - payload.created_at
      requireCondition(
        pKeys.length === 4
          && pKeys.join(',') === 'config_sha256,created_at,records,version'
          && Number.isInteger(payload.version) && payload.version === CACHE_VERSION
          && payload.config_sha256 === configSha256
          && Number.isInteger(payload.created_at) && age >= 0 && age <= CACHE_TTL_SECONDS
          && payload.records && typeof payload.records === 'object' && !Array.isArray(payload.records)
          && Object.entries(payload.records).every(([k, v]) => typeof k === 'string' && DiscoveryCache._validRecord(v)),
        'STATE_INVALID',
        '发现缓存内容无效',
      )
      this.createdAt = payload.created_at
      this.records = payload.records
      this.dirty = false
    } catch {
      // Fall back to fresh cache on missing/invalid/expired cache file.
    }
  }

  static _validWitness(record) {
    return (
      typeof record.path === 'string'
      && path.isAbsolute(record.path)
      && WITNESS_FIELDS.slice(1).every((k) => {
        const v = record[k]
        return Number.isInteger(v) || (JSON.isRawJSON(v) && /^-?\d+$/.test(v.rawJSON))
      })
    )
  }

  static _validRecord(record) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) return false
    if (record.status !== 'rule' && record.status !== 'skip') return false
    const expected = [...WITNESS_FIELDS, 'status', 'dependencies', record.status === 'rule' ? 'rule' : 'skip_reason'].sort()
    const actual = Object.keys(record).sort()
    if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) return false
    if (!Array.isArray(record.dependencies)) return false
    if (!DiscoveryCache._validWitness(record)) return false
    for (const dep of record.dependencies) {
      if (!dep || typeof dep !== 'object' || Array.isArray(dep)) return false
      const dKeys = Object.keys(dep).sort()
      const wKeys = [...WITNESS_FIELDS].sort()
      if (dKeys.length !== wKeys.length || dKeys.some((k, i) => k !== wKeys[i])) return false
      if (!DiscoveryCache._validWitness(dep)) return false
    }
    return record.status === 'rule'
      ? Boolean(record.rule && typeof record.rule === 'object' && !Array.isArray(record.rule))
      : SKIP_REASONS.has(record.skip_reason)
  }

  _sign(payload) {
    return crypto.createHmac('sha256', this.key).update(encode(payload), 'utf8').digest('hex')
  }

  lookup(key, witnesses) {
    this.seen.add(key)
    const record = this.records[key]
    if (!record) return null
    const primary = {}
    for (const k of WITNESS_FIELDS) primary[k] = record[k]
    const expected = [primary, ...record.dependencies]
    if (expected.length === witnesses.length && expected.every((w, i) => witnessEqual(w, witnesses[i]))) {
      return record
    }
    return null
  }

  put(key, witnesses, status, value = null) {
    const [primary, ...dependencies] = witnesses
    const record = {
      ...primary,
      status,
      dependencies,
      ...(status === 'rule' ? { rule: value } : { skip_reason: value }),
    }
    this.seen.add(key)
    if (encode(this.records[key] ?? null) !== encode(record)) {
      this.records[key] = record
      this.dirty = true
    }
  }

  save() {
    if (this.readOnly) return
    for (const k of Object.keys(this.records)) {
      if (!this.seen.has(k)) {
        delete this.records[k]
        this.dirty = true
      }
    }
    if (!this.dirty || !this.key) return
    try {
      const payload = {
        version: CACHE_VERSION,
        created_at: this.createdAt,
        config_sha256: this.configSha256,
        records: this.records,
      }
      atomicJson(this.path, { payload, hmac_sha256: this._sign(payload) })
      this.dirty = false
    } catch {
      // Cache persistence is best-effort; never breaks discovery.
    }
  }
}

function cacheEntryKey(entry, cid, provider) {
  return digest(encode([provider, entry.source_id, entry.project_id, entry.permission_scope, cid]))
}

function skipCandidate(cache, entry, targetPath, reason) {
  if (!cache) return
  const witness = statId(targetPath, { candidate: true })
  if (witness) {
    cache.put(cacheEntryKey(entry, String(targetPath), entry.provider), [witness], 'skip', reason)
  }
}

export function normalizePathStr(value) {
  const raw = String(value).trim()
  let norm = raw.replace(/\//g, '\\').replace(/\\+$/, '')
  if (/^[a-z]:\\/.test(norm)) {
    norm = norm[0].toUpperCase() + norm.slice(1)
  }
  return norm
}

export function pathKey(value) {
  const norm = normalizePathStr(value)
  return /^[A-Za-z]:\\/.test(norm) ? norm.toUpperCase() : norm
}

export function pathIsWithin(candidate, root) {
  const candKey = pathKey(candidate)
  const rootKey = pathKey(root)
  return candKey === rootKey || candKey.startsWith(`${rootKey}\\`)
}

function splitParts(rawPath) {
  const parsed = path.parse(rawPath)
  const rest = rawPath.slice(parsed.root.length)
  return rest.split(/[\\/]+/).filter(Boolean)
}

function validateWorkspacePath(value, field = '工作区') {
  requireCondition(
    typeof value === 'string' && value.trim().length > 0 && value.length < 32768 && !value.includes('\0'),
    'CONFIG_INVALID',
    `${field}无效`,
  )
  const raw = value.trim()
  requireCondition(
    !raw.startsWith('\\\\') && !raw.startsWith('//'),
    'CONFIG_INVALID',
    `${field}禁止网络或 UNC 路径`,
  )
  const parts = splitParts(raw)
  requireCondition(
    path.isAbsolute(raw) && !parts.includes('..'),
    'CONFIG_INVALID',
    `${field}必须是规范绝对路径`,
  )
  const resolved = path.resolve(raw)
  requireCondition(
    path.dirname(resolved) !== resolved && !/^[A-Za-z]:[\\/]*$/.test(raw),
    'CONFIG_INVALID',
    `${field}禁止配置根目录`,
  )
  for (const part of parts) {
    requireCondition(
      !FORBIDDEN_WORKSPACE_PART.test(part) && !isForbiddenCredentialPath(part),
      'CONFIG_INVALID',
      `${field}禁止包含凭据或敏感目录`,
    )
  }
  let cur = resolved
  while (true) {
    try {
      const st = fs.lstatSync(cur)
      if (st.isSymbolicLink()) {
        throw new ServiceError('CONFIG_INVALID', `${field}禁止符号链接或重解析点`)
      }
      const realCur = fs.realpathSync.native(cur)
      if (!pathsEqual(realCur, cur)) {
        throw new ServiceError('CONFIG_INVALID', `${field}禁止符号链接或重解析点`)
      }
    } catch (err) {
      if (err instanceof ServiceError) throw err
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
    throw new ServiceError('CONFIG_INVALID', `${field}必须是目录`)
  }
  const norm = normalizePathStr(resolved)
  const key = pathKey(norm)
  for (const conventional of [...ALLOWED.antigravity, ...ALLOWED.dsh]) {
    if (pathKey(conventional) === key) return conventional
  }
  return norm
}

export function resolveAllowedWorkspaces(rawValue) {
  if (rawValue === null || rawValue === undefined) return null
  requireCondition(
    Array.isArray(rawValue) && rawValue.length >= 1 && rawValue.length <= 32,
    'CONFIG_INVALID',
    'allowed_workspaces 必须是非空路径列表',
  )
  const resolved = []
  const seen = new Set()
  for (const item of rawValue) {
    const norm = validateWorkspacePath(item, 'allowed_workspaces')
    const key = pathKey(norm)
    if (!seen.has(key)) {
      seen.add(key)
      resolved.push(norm)
    }
  }
  return resolved
}

export function effectiveAllowedWorkspaces(provider, row, globalAllowed = null) {
  const entryAllowed = resolveAllowedWorkspaces(row.allowed_workspaces)
  if (entryAllowed !== null) return entryAllowed
  if (globalAllowed !== null) return globalAllowed
  return [...ALLOWED[provider]]
}

export function resolveWorkspace(value, allowed = null) {
  const norm = validateWorkspacePath(value, '自动发现工作区')
  const key = pathKey(norm)
  const pool = allowed === null ? ALLOWED.antigravity : allowed
  for (const name of pool) {
    if (pathKey(name) === key) return name
  }
  if (allowed !== null) {
    for (const name of pool) {
      if (pathIsWithin(norm, name)) return norm
    }
  } else {
    for (const name of ALLOWED.dsh) {
      if (pathKey(name) === key) return name
    }
  }
  throw new ServiceError('CONFIG_INVALID', '自动发现工作区不在授权列表内')
}

export function validateRoot(value, field) {
  requireCondition(
    typeof value === 'string' && value.length < 32768 && !value.includes('\0'),
    'CONFIG_INVALID',
    `${field}无效`,
  )
  const parts = splitParts(value)
  requireCondition(path.isAbsolute(value) && !parts.includes('..'), 'CONFIG_INVALID', `${field}必须是规范绝对路径`)
  let real
  try {
    real = fs.realpathSync.native(value)
  } catch {
    return null
  }
  const abs = path.resolve(value)
  requireCondition(
    pathsEqual(real, abs) && fs.statSync(real).isDirectory(),
    'CONFIG_INVALID',
    `${field}缺失或被重定向`,
  )
  return real
}

export function dshProjectKey(workspace) {
  const readable = []
  let separatorRun = false
  for (let i = 0; i < workspace.length; i += 1) {
    const code = workspace.charCodeAt(i)
    const ch = workspace[i]
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable.push('-')
      separatorRun = true
    } else if (ch !== '~' && DSH_SAFE_CHAR.test(ch)) {
      readable.push(ch)
      separatorRun = false
    } else {
      readable.push(`~${code.toString(16).toUpperCase().padStart(4, '0')}`)
      separatorRun = false
    }
  }
  const body = (readable.join('').replace(/^-+/, '') || 'root').slice(0, 251)
  return `--${body}--`
}

export function dshDecodeProjectName(name) {
  if (typeof name !== 'string' || !name.startsWith('--') || !name.endsWith('--')) return null
  const body = name.slice(2, -2)
  if (!body || body.length > 251 || body.startsWith('-')) return null
  const decoded = []
  let index = 0
  while (index < body.length) {
    const ch = body[index]
    if (ch === '~') {
      if (index + 5 > body.length) return null
      const esc = body.slice(index + 1, index + 5)
      if (!/^[0-9A-F]{4}$/.test(esc)) return null
      const code = Number.parseInt(esc, 16)
      if (code >= 0xd800 && code <= 0xdfff) return null
      const value = String.fromCharCode(code)
      if ('/\\:'.includes(value) || (value !== '~' && DSH_SAFE_CHAR.test(value))) return null
      if (DSH_FORBIDDEN_DECODED.has(value) || code < 32 || code === 127) return null
      decoded.push(value)
      index += 5
    } else {
      if (ch === '~' || !DSH_SAFE_CHAR.test(ch)) return null
      decoded.push(ch)
      index += 1
    }
  }
  return [body, decoded.join('')]
}

function dshHasForbiddenSegment(decoded) {
  for (const token of decoded.split('-')) {
    if (!token) continue
    if (token === '.' || token === '..') return true
    const probe = token.trim().replace(/[ .]+$/, '')
    if (probe === '.' || probe === '..' || FORBIDDEN_WORKSPACE_PART.test(probe)) return true
  }
  return false
}

export function dshProjectDirStatus(name, allowedWorkspaces, includeSubworkspaces) {
  const parsed = dshDecodeProjectName(name)
  if (!parsed) return 'outside_workspace'
  const [body, decoded] = parsed
  if (dshHasForbiddenSegment(decoded)) return 'sensitive_workspace'
  const bodyKey = body.toUpperCase()
  for (const workspace of allowedWorkspaces) {
    const key = dshProjectKey(workspace).slice(2, -2).toUpperCase()
    if (bodyKey === key) return null
    if (includeSubworkspaces && bodyKey.startsWith(`${key}-`) && bodyKey.length > key.length + 1) {
      return null
    }
  }
  return 'outside_workspace'
}

export function dshAllowedProjectDirs(root, allowedWorkspaces, includeSubworkspaces) {
  if (!root || isSymlinkOrReparse(root) || !fs.statSync(root).isDirectory()) return []
  let children
  try {
    children = fs.readdirSync(root).sort()
  } catch {
    return []
  }
  const result = []
  for (const name of children) {
    const child = path.join(root, name)
    if (isSymlinkOrReparse(child)) continue
    try {
      if (!fs.statSync(child).isDirectory()) continue
    } catch {
      continue
    }
    if (dshProjectDirStatus(name, allowedWorkspaces, includeSubworkspaces) === null) {
      result.push(child)
    }
  }
  return result
}

export function dshCachedPathMatches(candidate, root, cid, allowedWorkspaces, includeSubworkspaces) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) return false
  const parts = splitParts(candidate)
  if (parts.includes('..')) return false
  const base = path.basename(candidate)
  if (base !== 'session.v4.jsonl' && base !== 'session.v4.jsonl.zstd') return false
  const sessionDir = path.dirname(candidate)
  if (path.basename(sessionDir) !== cid) return false
  const projectDir = path.dirname(sessionDir)
  if (pathKey(path.dirname(projectDir)) !== pathKey(root) || !pathIsWithin(candidate, root)) {
    return false
  }
  return dshProjectDirStatus(path.basename(projectDir), allowedWorkspaces, includeSubworkspaces) === null
}

export function dshConfig(entry, effective) {
  const includeSubworkspaces = entry.include_subworkspaces ?? true
  requireCondition(typeof includeSubworkspaces === 'boolean', 'CONFIG_INVALID', 'include_subworkspaces 必须为布尔值')
  const sessionRoot = entry.session_root ?? null
  const sessionsRoot = entry.sessions_root ?? null
  const workspaceValue = entry.workspace ?? null
  if (sessionsRoot !== null) {
    requireCondition(sessionRoot === null, 'CONFIG_INVALID', 'DSH session_root 与 sessions_root 不能同时配置')
    let anchors = [...effective]
    if (workspaceValue !== null) {
      const ws = resolveWorkspace(workspaceValue, effective)
      requireCondition(
        effective.some((r) => pathIsWithin(ws, r)),
        'CONFIG_INVALID',
        'DSH 自动发现工作区不在授权列表内',
      )
      anchors = [ws]
    }
    const root = validateRoot(sessionsRoot, 'sessions_root')
    return {
      mode: 'sessions_root',
      root,
      root_path: path.resolve(sessionsRoot),
      anchors,
      include_subworkspaces: includeSubworkspaces,
    }
  }
  requireCondition(sessionRoot !== null, 'CONFIG_INVALID', 'DSH 自动发现需要 session_root 或 sessions_root')
  requireCondition(workspaceValue !== null, 'CONFIG_INVALID', 'DSH 单目录发现需要 workspace')
  const ws = resolveWorkspace(workspaceValue, effective)
  requireCondition(
    effective.some((r) => pathIsWithin(ws, r)),
    'CONFIG_INVALID',
    'DSH 自动发现工作区不在授权列表内',
  )
  const root = validateRoot(sessionRoot, 'session_root')
  const expected = dshProjectKey(ws)
  requireCondition(path.basename(sessionRoot) === expected, 'CONFIG_INVALID', 'DSH sessions 目录与授权工作区不匹配')
  return {
    mode: 'session_root',
    root,
    root_path: path.resolve(sessionRoot),
    anchors: [ws],
    include_subworkspaces: false,
    workspace: ws,
    expected,
  }
}

function buildRule(template, cid, targetPath) {
  const identity = [template.provider, template.source_id, String(targetPath), template.project_id, cid]
  return {
    ...template,
    conversation_id: cid,
    path: String(targetPath),
    sha256: null,
    evidence_only: false,
    binding: digest(encode(identity)),
  }
}

function sortedObj(map) {
  const out = {}
  for (const k of Object.keys(map).sort()) {
    out[k] = map[k]
  }
  return out
}

function inc(obj, key) {
  obj[key] = (obj[key] ?? 0) + 1
}

function discoverDsh(entry, stats, cache = null, allowedWorkspaces = null) {
  const effective = allowedWorkspaces === null ? [...ALLOWED.dsh] : allowedWorkspaces
  const config = dshConfig(entry, effective)
  const root = config.root
  Object.assign(stats, { candidates: 0, discovered: 0, skipped: {}, cache_hits: 0 })
  if (root === null) {
    stats.skipped.root_unavailable = 1
    return []
  }
  const rules = []
  const skipped = {}
  let projectDirs
  if (config.mode === 'session_root') {
    projectDirs = [root]
  } else {
    projectDirs = []
    for (const name of fs.readdirSync(root).sort()) {
      const child = path.join(root, name)
      if (isSymlinkOrReparse(child) || !fs.statSync(child).isDirectory()) {
        inc(skipped, 'not_directory')
        skipCandidate(cache, entry, child, 'not_directory')
        continue
      }
      const reason = dshProjectDirStatus(name, config.anchors, config.include_subworkspaces)
      if (reason !== null) {
        inc(skipped, reason)
        skipCandidate(cache, entry, child, reason)
        continue
      }
      projectDirs.push(child)
    }
  }
  const rawCandidates = []
  for (const projectDir of projectDirs) {
    for (const name of fs.readdirSync(projectDir).sort()) {
      const child = path.join(projectDir, name)
      stats.candidates += 1
      if (isSymlinkOrReparse(child) || !fs.statSync(child).isDirectory()) {
        inc(skipped, 'not_directory')
        skipCandidate(cache, entry, child, 'not_directory')
        continue
      }
      const rawCid = name
      const identity = rawCid.startsWith('session-') ? rawCid.slice(8) : rawCid
      if (!UUID_RE.test(identity)) {
        inc(skipped, 'invalid_id')
        skipCandidate(cache, entry, child, 'invalid_id')
        continue
      }
      const jsonlPath = path.join(child, 'session.v4.jsonl')
      const zstdPath = path.join(child, 'session.v4.jsonl.zstd')
      const chosen = fs.existsSync(jsonlPath) ? jsonlPath : (fs.existsSync(zstdPath) ? zstdPath : null)
      if (!chosen) {
        inc(skipped, 'no_session_file')
        skipCandidate(cache, entry, child, 'no_session_file')
        continue
      }
      rawCandidates.push([rawCid, chosen])
    }
  }
  const byCid = new Map()
  for (const [cid, filePath] of rawCandidates) {
    const existing = byCid.get(cid)
    if (!existing) {
      byCid.set(cid, filePath)
      continue
    }
    const existingJsonl = path.basename(existing) === 'session.v4.jsonl'
    const candJsonl = path.basename(filePath) === 'session.v4.jsonl'
    if ((!existingJsonl && candJsonl) || (existingJsonl === candJsonl && pathKey(filePath) < pathKey(existing))) {
      byCid.set(cid, filePath)
    }
  }
  for (const cid of [...byCid.keys()].sort()) {
    const filePath = byCid.get(cid)
    const rule = buildRule(entry, cid, filePath)
    const key = cacheEntryKey(entry, cid, 'dsh')
    let witness = null
    let canonical = null
    let cacheable = false
    try {
      canonical = sourcePath(rule)
      witness = statId(canonical)
      cacheable = witness !== null && pathsEqual(canonical, filePath)
      if (cacheable && cache) {
        const hit = cache.lookup(key, [witness])
        if (hit) {
          if (hit.status === 'skip') {
            stats.cache_hits += 1
            inc(skipped, hit.skip_reason)
            continue
          }
          if (encode(hit.rule) === encode(rule)) {
            rules.push(rule)
            stats.cache_hits += 1
            continue
          }
        }
      }
      const meta = inspectSource(rule, { withHash: false })
      requireCondition(meta.status === 'ok', 'CONFIG_INVALID', 'DSH 会话头无效')
      let hasRows = false
      const seenKeys = new Set()
      for (const [, , , rows] of readGroups(rule)) {
        for (const row of rows) {
          const rowKey = row?.key
          requireCondition(
            typeof rowKey === 'string' && rowKey && !seenKeys.has(rowKey) && ROLES.has(row.role),
            'CONFIG_INVALID',
            'DSH 会话行标识或角色无效',
          )
          seenKeys.add(rowKey)
          if (row.role === 'human' || row.role === 'assistant' || row.role === 'tool') {
            hasRows = true
          }
        }
      }
      requireCondition(hasRows, 'CONFIG_INVALID', 'DSH 会话没有可导入记录')
      requireCondition(witness !== null && witnessEqual(statId(canonical), witness), 'SOURCE_CHANGED', 'DSH 来源在发现期间改变')
    } catch {
      inc(skipped, 'invalid_unreadable_or_no_importable_rows')
      if (cache && cacheable && witnessEqual(statId(canonical), witness)) {
        cache.put(key, [witness], 'skip', 'invalid_unreadable_or_no_importable_rows')
      }
      continue
    }
    if (cache && cacheable) {
      cache.put(key, [witness], 'rule', rule)
    }
    rules.push(rule)
  }
  stats.discovered = rules.length
  stats.skipped = sortedObj(skipped)
  return rules
}

// --- Protobuf wire parser for Antigravity trajectory_metadata_blob ---

function readVarint(buf, offset) {
  let value = 0n
  let shift = 0n
  let pos = offset
  while (pos < buf.length) {
    const byte = buf[pos]
    pos += 1
    value |= BigInt(byte & 0x7f) << shift
    if (byte < 0x80) {
      return [value, pos]
    }
    shift += 7n
    if (shift > 63n) {
      throw new Error('invalid protobuf varint')
    }
  }
  throw new Error('truncated protobuf varint')
}

function* iterProtoFields(buf) {
  let offset = 0
  while (offset < buf.length) {
    const [tagBig, nextOff] = readVarint(buf, offset)
    offset = nextOff
    const number = Number(tagBig >> 3n)
    const wire = Number(tagBig & 7n)
    let value
    if (wire === 0) {
      [value, offset] = readVarint(buf, offset)
    } else if (wire === 2) {
      const [sizeBig, afterSize] = readVarint(buf, offset)
      const size = Number(sizeBig)
      offset = afterSize
      if (offset + size > buf.length) throw new Error('truncated protobuf field')
      value = buf.subarray(offset, offset + size)
      offset += size
    } else if (wire === 1) {
      if (offset + 8 > buf.length) throw new Error('truncated protobuf fixed64')
      value = buf.subarray(offset, offset + 8)
      offset += 8
    } else if (wire === 5) {
      if (offset + 4 > buf.length) throw new Error('truncated protobuf fixed32')
      value = buf.subarray(offset, offset + 4)
      offset += 4
    } else {
      throw new Error('unsupported protobuf wire type')
    }
    if (number <= 0) throw new Error('invalid protobuf field')
    yield [number, wire, value]
  }
  if (offset !== buf.length) throw new Error('protobuf field overrun')
}

function extractFileUriPath(uriStr) {
  try {
    const parsed = new URL(uriStr)
    if (parsed.protocol !== 'file:' || parsed.hostname) return null
    let text = decodeURIComponent(parsed.pathname)
    if (/^\/[A-Za-z]:\//.test(text)) text = text.slice(1)
    const raw = normalizePathStr(path.resolve(text))
    if (/^[A-Za-z]:\\?$/.test(raw)) return null
    return raw
  } catch {
    return null
  }
}

export function workspaceUris(blob) {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob)
  const result = new Set()
  for (const [number, wire, value] of iterProtoFields(buf)) {
    if (number !== 1 || wire !== 2) continue
    for (const [childNumber, childWire, child] of iterProtoFields(value)) {
      if (childNumber === 1 && childWire === 2) {
        const str = child.toString('utf8')
        if (str.startsWith('file:///')) {
          const extracted = extractFileUriPath(str)
          if (extracted) result.add(extracted)
        }
      }
    }
  }
  return result
}

function readMetadataBlob(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON')
    const rows = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").all()
    if (rows.length !== 1 || !(rows[0].data instanceof Uint8Array)) {
      throw new Error('missing authoritative metadata')
    }
    return workspaceUris(rows[0].data)
  } finally {
    db.close()
  }
}

function collectPathCandidate(raw, result) {
  if (typeof raw !== 'string' || !raw.trim()) return
  let val = raw.trim().replace(/^[`"']+|[`"']+$/g, '')
  if (val.toLowerCase().startsWith('file:///')) {
    const extracted = extractFileUriPath(val)
    if (extracted) result.add(extracted)
    return
  }
  if (val.startsWith('\\\\?\\')) val = val.slice(4)
  if (!path.isAbsolute(val) || splitParts(val).includes('..')) return
  const norm = normalizePathStr(path.resolve(val))
  if (!/^[A-Za-z]:\\?$/.test(norm) && path.dirname(norm) !== norm) {
    result.add(norm)
  }
}

function transcriptWorkspaces(transcriptPath) {
  const result = new Set()
  let idx = 0
  for (const [, event] of jsonlEvents(transcriptPath)) {
    if (idx >= 120) break
    idx += 1
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue
    const containers = [event]
    if (event.metadata && typeof event.metadata === 'object') containers.push(event.metadata)
    for (const obj of containers) {
      for (const key of ['workspace', 'cwd', 'working_directory', 'workspace_uri', 'workspace_path']) {
        collectPathCandidate(obj[key], result)
      }
      for (const key of ['workspaces', 'workspace_uris']) {
        if (Array.isArray(obj[key])) {
          for (const item of obj[key]) collectPathCandidate(item, result)
        }
      }
    }
    if (typeof event.content === 'string' && event.content) {
      for (const m of event.content.matchAll(FILE_URI_RE)) collectPathCandidate(m[0], result)
      for (const m of event.content.matchAll(WORKSPACE_TAG_RE)) collectPathCandidate(m[1], result)
      for (const m of event.content.matchAll(WORKSPACE_KV_RE)) {
        collectPathCandidate(m[1].replace(/[.,;:)）\]]+$/, ''), result)
      }
    }
  }
  return result
}

function discoverAntigravity(entry, stats, cache = null, allowedWorkspaces = null, allowImplicitWorkspaces = false) {
  const effective = allowedWorkspaces === null ? [...ALLOWED.antigravity] : allowedWorkspaces
  const rawWorkspaces = entry.workspaces
  let workspaces
  if ((rawWorkspaces === null || rawWorkspaces === undefined) && allowImplicitWorkspaces) {
    workspaces = [...effective]
  } else {
    requireCondition(Array.isArray(rawWorkspaces), 'CONFIG_INVALID', 'Antigravity 工作区配置无效')
    workspaces = rawWorkspaces.map((w) => resolveWorkspace(w, effective))
  }
  requireCondition(
    workspaces.length > 0 && workspaces.every((w) => effective.some((r) => pathIsWithin(w, r))),
    'CONFIG_INVALID',
    'Antigravity 自动发现仅允许经核准研发工作区',
  )
  const convRaw = entry.conversations_root ?? null
  const conversations = convRaw !== null ? validateRoot(convRaw, 'conversations_root') : null
  const brain = validateRoot(entry.brain_root, 'brain_root')
  Object.assign(stats, { candidates: 0, discovered: 0, skipped: {}, cache_hits: 0 })
  if (brain === null || (convRaw !== null && conversations === null)) {
    stats.skipped.root_unavailable = 1
    return []
  }
  const rules = []
  const skipped = {}

  if (conversations !== null) {
    const dbFiles = fs.readdirSync(conversations).filter((f) => f.endsWith('.db')).sort()
    for (const fileName of dbFiles) {
      const dbPath = path.join(conversations, fileName)
      stats.candidates += 1
      const stem = fileName.slice(0, -3)
      if (!UUID_RE.test(stem)) {
        inc(skipped, 'invalid_id')
        skipCandidate(cache, entry, dbPath, 'invalid_id')
        continue
      }
      const dbWitness = statId(dbPath)
      if (!dbWitness || !pathsEqual(dbWitness.path, dbPath)) {
        inc(skipped, 'invalid_db')
        skipCandidate(cache, entry, dbPath, 'invalid_db')
        continue
      }
      const transcript = path.join(brain, stem, '.system_generated', 'logs', 'transcript.jsonl')
      const transcriptWitness = fs.existsSync(transcript) ? statId(transcript) : null
      const witnesses = transcriptWitness ? [transcriptWitness, dbWitness] : [dbWitness]
      const key = cacheEntryKey(entry, stem, 'antigravity')
      if (cache) {
        const hit = cache.lookup(key, witnesses)
        if (hit) {
          if (hit.status === 'skip') {
            inc(skipped, hit.skip_reason)
            stats.cache_hits += 1
            continue
          }
          const rule = buildRule(entry, stem, transcript)
          let ok = false
          try {
            requireCondition(transcriptWitness !== null && encode(hit.rule) === encode(rule), 'CONFIG_INVALID', '缓存规则不符')
            const canonical = sourcePath(rule)
            requireCondition(witnessEqual(statId(canonical), transcriptWitness), 'SOURCE_CHANGED', '转录在发现期间改变')
            ok = true
          } catch {}
          if (ok) {
            rules.push(rule)
            stats.cache_hits += 1
            continue
          }
        }
      }
      let uris
      try {
        uris = readMetadataBlob(dbPath)
        requireCondition(witnessEqual(statId(dbPath), dbWitness), 'SOURCE_CHANGED', '工作区元数据在发现期间改变')
      } catch (err) {
        inc(skipped, 'unprovable_workspace')
        if (cache && !(err instanceof ServiceError)) {
          cache.put(key, witnesses, 'skip', 'unprovable_workspace')
        }
        continue
      }
      const uriList = [...uris]
      const inside = uriList.filter((p) => workspaces.some((r) => pathIsWithin(p, r)))
      const outside = uriList.filter((p) => !workspaces.some((r) => pathIsWithin(p, r)))
      if (inside.length === 0 || outside.length > 0) {
        inc(skipped, 'outside_or_mixed_workspace')
        if (cache) cache.put(key, witnesses, 'skip', 'outside_or_mixed_workspace')
        continue
      }
      if (!transcriptWitness) {
        inc(skipped, 'no_transcript')
        if (cache) cache.put(key, [dbWitness], 'skip', 'no_transcript')
        continue
      }
      const rule = buildRule(entry, stem, transcript)
      try {
        const meta = inspectSource(rule, { withHash: false })
        requireCondition(meta.status === 'ok', 'CONFIG_INVALID', 'Antigravity 转录无效')
        requireCondition(witnessEqual(statId(transcript), transcriptWitness), 'SOURCE_CHANGED', '转录在发现期间改变')
      } catch {
        inc(skipped, 'invalid_or_unreadable')
        if (cache) cache.put(key, [transcriptWitness, dbWitness], 'skip', 'invalid_or_unreadable')
        continue
      }
      if (cache) cache.put(key, witnesses, 'rule', rule)
      rules.push(rule)
    }
  } else {
    for (const name of fs.readdirSync(brain).sort()) {
      const child = path.join(brain, name)
      stats.candidates += 1
      if (isSymlinkOrReparse(child) || !fs.statSync(child).isDirectory()) {
        inc(skipped, 'not_directory')
        skipCandidate(cache, entry, child, 'not_directory')
        continue
      }
      if (!UUID_RE.test(name)) {
        inc(skipped, 'invalid_id')
        skipCandidate(cache, entry, child, 'invalid_id')
        continue
      }
      const transcript = path.join(child, '.system_generated', 'logs', 'transcript.jsonl')
      const transcriptWitness = fs.existsSync(transcript) ? statId(transcript) : null
      if (!transcriptWitness) {
        inc(skipped, 'no_transcript')
        skipCandidate(cache, entry, child, 'no_transcript')
        continue
      }
      const siblingDb = path.join(path.dirname(brain), 'conversations', `${name}.db`)
      const dbWitness = fs.existsSync(siblingDb) ? statId(siblingDb) : null
      const witnesses = dbWitness ? [transcriptWitness, dbWitness] : [transcriptWitness]
      const key = cacheEntryKey(entry, name, 'antigravity')
      if (cache) {
        const hit = cache.lookup(key, witnesses)
        if (hit) {
          if (hit.status === 'skip') {
            inc(skipped, hit.skip_reason)
            stats.cache_hits += 1
            continue
          }
          const rule = buildRule(entry, name, transcript)
          let ok = false
          try {
            requireCondition(encode(hit.rule) === encode(rule), 'CONFIG_INVALID', '缓存规则不符')
            const canonical = sourcePath(rule)
            requireCondition(witnessEqual(statId(canonical), transcriptWitness), 'SOURCE_CHANGED', '转录在发现期间改变')
            ok = true
          } catch {}
          if (ok) {
            rules.push(rule)
            stats.cache_hits += 1
            continue
          }
        }
      }
      let uris
      try {
        if (dbWitness) {
          uris = readMetadataBlob(siblingDb)
          requireCondition(witnessEqual(statId(siblingDb), dbWitness), 'SOURCE_CHANGED', '工作区元数据在发现期间改变')
        } else {
          uris = transcriptWorkspaces(transcript)
        }
      } catch (err) {
        inc(skipped, 'unprovable_workspace')
        if (cache && !(err instanceof ServiceError)) {
          cache.put(key, witnesses, 'skip', 'unprovable_workspace')
        }
        continue
      }
      const uriList = [...uris]
      if (uriList.length === 0) {
        inc(skipped, 'unprovable_workspace')
        if (cache) cache.put(key, witnesses, 'skip', 'unprovable_workspace')
        continue
      }
      const inside = uriList.filter((p) => workspaces.some((r) => pathIsWithin(p, r)))
      const outside = uriList.filter((p) => !workspaces.some((r) => pathIsWithin(p, r)))
      if (inside.length === 0 || outside.length > 0) {
        inc(skipped, 'outside_or_mixed_workspace')
        if (cache) cache.put(key, witnesses, 'skip', 'outside_or_mixed_workspace')
        continue
      }
      const rule = buildRule(entry, name, transcript)
      try {
        const meta = inspectSource(rule, { withHash: false })
        requireCondition(meta.status === 'ok', 'CONFIG_INVALID', 'Antigravity 转录无效')
        requireCondition(witnessEqual(statId(transcript), transcriptWitness), 'SOURCE_CHANGED', '转录在发现期间改变')
      } catch {
        inc(skipped, 'invalid_or_unreadable')
        if (cache) cache.put(key, witnesses, 'skip', 'invalid_or_unreadable')
        continue
      }
      if (cache) cache.put(key, witnesses, 'rule', rule)
      rules.push(rule)
    }
  }
  stats.discovered = rules.length
  stats.skipped = sortedObj(skipped)
  return rules
}

function discoverCodex(entry, stats, cache = null, allowedWorkspaces = null, allowImplicitWorkspaces = false) {
  const effective = allowedWorkspaces === null ? [...ALLOWED.codex] : allowedWorkspaces
  const rawWorkspaces = entry.workspaces
  let workspaces
  if ((rawWorkspaces === null || rawWorkspaces === undefined) && allowImplicitWorkspaces) {
    workspaces = [...effective]
  } else {
    requireCondition(Array.isArray(rawWorkspaces), 'CONFIG_INVALID', 'Codex 工作区配置无效')
    workspaces = rawWorkspaces.map((w) => resolveWorkspace(w, effective))
  }
  requireCondition(
    workspaces.length > 0 && workspaces.every((w) => effective.some((r) => pathIsWithin(w, r))),
    'CONFIG_INVALID',
    'Codex 自动发现仅允许经核准研发工作区',
  )
  const root = validateRoot(entry.sessions_root, 'sessions_root')
  Object.assign(stats, { candidates: 0, discovered: 0, cache_hits: 0, skipped: {} })
  if (root === null) {
    stats.skipped.root_unavailable = 1
    return []
  }
  const byCid = new Map()
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const name of fs.readdirSync(current).sort()) {
      const child = path.join(current, name)
      let st
      try { st = fs.lstatSync(child) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        stack.push(child)
        continue
      }
      if (!st.isFile()) continue
      const match = CODEX_FILENAME_RE.exec(name)
      if (!match) continue
      const cid = match[1].toLowerCase()
      if (!UUID_RE.test(cid)) continue
      const existing = byCid.get(cid)
      if (!existing || (path.extname(existing).toLowerCase() !== '.jsonl' && path.extname(child).toLowerCase() === '.jsonl')) {
        byCid.set(cid, child)
      }
    }
  }
  const rules = []
  const skipped = {}
  for (const cid of [...byCid.keys()].sort()) {
    const filePath = byCid.get(cid)
    stats.candidates += 1
    const rule = buildRule(entry, cid, filePath)
    const key = cacheEntryKey(entry, cid, 'codex')
    let canonical = null
    let witness = null
    let cacheable = false
    try {
      canonical = sourcePath(rule)
      witness = statId(canonical)
      cacheable = witness !== null && pathsEqual(canonical, filePath)
      if (cacheable && cache) {
        const hit = cache.lookup(key, [witness])
        if (hit) {
          if (hit.status === 'skip') {
            stats.cache_hits += 1
            inc(skipped, hit.skip_reason)
            continue
          }
          if (encode(hit.rule) === encode(rule)) {
            rules.push(rule)
            stats.cache_hits += 1
            continue
          }
        }
      }
      const iter = jsonlEvents(canonical)
      const first = iter.next()
      iter.return?.()
      if (first.done || !first.value) throw new Error('Codex 会话为空')
      const [, ev0] = first.value
      const payload = ev0 && typeof ev0 === 'object' ? ev0.payload : null
      if (ev0.type !== 'session_meta' || !payload || typeof payload !== 'object' || payload.id !== cid) {
        throw new Error('Codex 头部会话无效')
      }
      if (payload.source && typeof payload.source === 'object' && !Array.isArray(payload.source)) {
        inc(skipped, 'subagent_session')
        if (cache && cacheable && witnessEqual(statId(canonical), witness)) {
          cache.put(key, [witness], 'skip', 'subagent_session')
        }
        continue
      }
      const rawCwd = payload.cwd
      if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
        inc(skipped, 'unprovable_workspace')
        if (cache && cacheable && witnessEqual(statId(canonical), witness)) {
          cache.put(key, [witness], 'skip', 'unprovable_workspace')
        }
        continue
      }
      const cleanCwd = rawCwd.startsWith('\\\\?\\') ? rawCwd.slice(4) : rawCwd
      const cwdPath = path.resolve(cleanCwd)
      if (!workspaces.some((allowedRoot) => pathIsWithin(cwdPath, allowedRoot))) {
        inc(skipped, 'outside_workspace')
        if (cache && cacheable && witnessEqual(statId(canonical), witness)) {
          cache.put(key, [witness], 'skip', 'outside_workspace')
        }
        continue
      }
      const meta = inspectSource(rule, { withHash: false })
      requireCondition(meta.status === 'ok', 'CONFIG_INVALID', 'Codex 会话头无效')
      let hasRows = false
      const seenKeys = new Set()
      for (const [, , , rows] of readGroups(rule)) {
        for (const row of rows) {
          const rowKey = row?.key
          requireCondition(
            typeof rowKey === 'string' && rowKey && !seenKeys.has(rowKey) && ROLES.has(row.role),
            'CONFIG_INVALID',
            'Codex 会话行标识或角色无效',
          )
          seenKeys.add(rowKey)
          if (row.role === 'human' || row.role === 'assistant' || row.role === 'tool') {
            hasRows = true
          }
        }
      }
      requireCondition(hasRows, 'CONFIG_INVALID', 'Codex 会话没有可导入记录')
      requireCondition(witness !== null && witnessEqual(statId(canonical), witness), 'SOURCE_CHANGED', 'Codex 来源在发现期间改变')
    } catch {
      inc(skipped, 'invalid_unreadable_or_no_importable_rows')
      if (cache && cacheable && witnessEqual(statId(canonical), witness)) {
        cache.put(key, [witness], 'skip', 'invalid_unreadable_or_no_importable_rows')
      }
      continue
    }
    if (cache && cacheable) {
      cache.put(key, [witness], 'rule', rule)
    }
    rules.push(rule)
  }
  stats.discovered = rules.length
  stats.skipped = sortedObj(skipped)
  return rules
}

const ALLOWED_DISCOVERY_FIELDS = new Set([
  'provider', 'source_id', 'project_id', 'permission_scope', 'enabled', 'workspace',
  'session_root', 'sessions_root', 'include_subworkspaces', 'workspaces', 'allowed_workspaces',
  'brain_root', 'conversations_root',
])
const REQUIRED_DISCOVERY_FIELDS = ['provider', 'source_id', 'project_id', 'permission_scope']

export function expand(config, { cacheRoot = null, configSha256 = null, readOnlyCache = false } = {}) {
  const globalAllowed = resolveAllowedWorkspaces(config.allowed_workspaces)
  const entries = config.discovery ?? []
  requireCondition(Array.isArray(entries) && entries.length <= 64, 'CONFIG_INVALID', '自动发现配置须为受控数组')
  let cache = null
  if (cacheRoot !== null && cacheRoot !== undefined) {
    requireCondition(
      typeof configSha256 === 'string' && SHA256_RE.test(configSha256),
      'CONFIG_INVALID',
      '发现缓存需要绑定配置摘要',
    )
    cache = new DiscoveryCache(cacheRoot, configSha256, { readOnly: readOnlyCache })
  }
  const rules = []
  const reports = []
  const keys = new Set()
  for (const row of entries) {
    requireCondition(row !== null && typeof row === 'object' && !Array.isArray(row), 'CONFIG_INVALID', '自动发现条目无效')
    const rowKeys = Object.keys(row)
    requireCondition(
      rowKeys.every((k) => ALLOWED_DISCOVERY_FIELDS.has(k))
        && REQUIRED_DISCOVERY_FIELDS.every((k) => Object.hasOwn(row, k)),
      'CONFIG_INVALID',
      '自动发现条目包含未知字段',
    )
    const enabled = row.enabled ?? true
    requireCondition(typeof enabled === 'boolean', 'CONFIG_INVALID', '自动发现 enabled 必须为布尔值')
    const { provider, source_id: sid, project_id: project, permission_scope: perm } = row
    requireCondition(
      Object.hasOwn(ALLOWED, provider)
        && typeof sid === 'string' && IDENTIFIER.test(sid)
        && typeof project === 'string' && IDENTIFIER.test(project)
        && (perm === 'local' || perm === 'local_audit'),
      'CONFIG_INVALID',
      '自动发现来源、项目或权限范围无效',
    )
    const pairKey = `${provider}|${sid}`
    requireCondition(!keys.has(pairKey), 'CONFIG_INVALID', '同一 provider 内自动发现 source_id 必须唯一')
    keys.add(pairKey)
    if (enabled === false) continue

    const effectiveAllowed = effectiveAllowedWorkspaces(provider, row, globalAllowed)
    const explicitAllowed = row.allowed_workspaces !== undefined && row.allowed_workspaces !== null || globalAllowed !== null
    const template = { provider, source_id: sid, project_id: project, permission_scope: perm }
    const stats = {}
    let found
    if (provider === 'dsh') {
      found = discoverDsh(
        {
          ...template,
          workspace: row.workspace ?? null,
          session_root: row.session_root ?? null,
          sessions_root: row.sessions_root ?? null,
          include_subworkspaces: row.include_subworkspaces ?? true,
        },
        stats,
        cache,
        effectiveAllowed,
      )
    } else if (provider === 'codex') {
      found = discoverCodex(
        { ...template, workspaces: row.workspaces ?? null, sessions_root: row.sessions_root ?? null },
        stats,
        cache,
        effectiveAllowed,
        explicitAllowed,
      )
    } else {
      found = discoverAntigravity(
        {
          ...template,
          workspaces: row.workspaces ?? null,
          brain_root: row.brain_root ?? null,
          conversations_root: row.conversations_root ?? null,
        },
        stats,
        cache,
        effectiveAllowed,
        explicitAllowed,
      )
    }
    rules.push(...found)
    const extraReport = {}
    for (const k of ['workspace', 'workspaces', 'allowed_workspaces']) {
      if (Object.hasOwn(row, k)) extraReport[k] = row[k]
    }
    reports.push({
      ...template,
      ...extraReport,
      ...stats,
      discovered_ids: found.map((r) => r.conversation_id),
    })
  }
  const bindingSet = new Set(rules.map((r) => r.binding))
  requireCondition(bindingSet.size === rules.length, 'CONFIG_INVALID', '自动发现产生重复绑定')
  if (cache) cache.save()
  return [rules, reports]
}
