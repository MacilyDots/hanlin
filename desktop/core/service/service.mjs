/**
 * Service command boundary shared by the CLI and local MCP process.
 * Exact contract parity with Python hanlin_service/service.py plus Tier 2 --profile governance.
 */

import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  Access,
  authorizationConfig,
  loadArchivedAuthorization,
  loadAuthorization,
  loadMemoryStoreConfig,
  resolveProfile,
} from './access.mjs'
import {
  ROLES,
  clean,
  fingerprint,
  inspectSource,
  readGroups,
  registeredProviders,
  sourcePath,
} from './adapters/index.mjs'
import { BadZipError } from './adapters/zip-reader.mjs'
import * as memory from './memory.mjs'
import * as projectHandoff from './project-handoff.mjs'
import * as query from './query.mjs'
import {
  IDENTIFIER,
  SCHEMA_VERSION,
  ServiceError,
  Vault,
  atomicJson,
  digest,
  encode,
  now,
  pathsEqual,
  plainFile,
  requireCondition,
  transaction,
} from './vault.mjs'

export const VERSION = '0.1.0'
export { ServiceError }

export const FIELDS = Object.freeze({
  init: ['', ''],
  doctor: ['', ''],
  status: ['', ''],
  get_service_health: ['', ''],
  scan: ['', 'provider source_id'],
  rebuild_index: ['', ''],
  backup: ['path', ''],
  restore: ['path', ''],
  revoke: ['provider', 'source_id conversation_id'],
  refresh_source: ['provider source_id', ''],
  list_sources: ['', 'provider'],
  get_scan_status: ['', 'provider source_id'],
  list_conversations: ['', 'provider source_id offset limit sort'],
  get_conversation: ['provider conversation_id', 'source_id'],
  get_messages: ['provider conversation_id', 'source_id start end track revision offset limit content_offset content_limit max_response_chars'],
  search_messages: ['query', 'provider source_id conversation_id offset limit include_preview'],
  trace_evidence: ['provider conversation_id node_key', 'source_id revision content_offset content_limit'],
  list_memories: ['', 'project_id layer kind offset limit'],
  search_memories: ['query', 'project_id layer kind offset limit'],
  get_memory: ['memory_id', 'content_offset content_limit'],
  propose_memory: ['project_id layer kind title content', 'rationale source_provider source_id conversation_id node_key agent_name hanlinSeedRefs'],
  get_project_handoff: ['', 'project_id recent_limit include_markdown'],
})

export const READ_QUERIES = new Set([
  'list_conversations',
  'get_conversation',
  'get_messages',
  'search_messages',
  'trace_evidence',
])
export const MEMORY_OPS = new Set(['list_memories', 'search_memories', 'get_memory', 'propose_memory'])
const WRITE_OPS = new Set(['init', 'scan', 'refresh_source', 'rebuild_index', 'backup', 'restore', 'revoke'])
const SOURCE_NAME_FIELDS = new Set([
  'provider', 'source_id', 'conversation_id', 'node_key', 'path', 'track', 'query',
  'project_id', 'layer', 'kind', 'memory_id', 'title', 'content', 'source_provider', 'agent_name',
])

export function validateCall(name, args) {
  requireCondition(
    Object.hasOwn(FIELDS, name) && args !== null && typeof args === 'object' && !Array.isArray(args),
    'INVALID_ARGUMENT',
    '未知命令或参数非对象',
  )
  const [reqStr, optStr] = FIELDS[name]
  const required = reqStr ? reqStr.split(' ') : []
  const optional = optStr ? optStr.split(' ') : []
  const allowed = new Set([...required, ...optional])
  const argKeys = Object.keys(args)
  requireCondition(
    required.every((k) => Object.hasOwn(args, k)) && argKeys.every((k) => allowed.has(k)),
    'INVALID_ARGUMENT',
    '调用参数缺失或包含未支持字段',
  )
  for (const [k, v] of Object.entries(args)) {
    if (SOURCE_NAME_FIELDS.has(k)) {
      requireCondition(
        typeof v === 'string' && v.length > 0 && !v.includes('\0') && v.length <= 32768,
        'INVALID_ARGUMENT',
        '字符串参数无效',
      )
    }
  }
  if ('provider' in args) {
    requireCondition(registeredProviders().includes(args.provider), 'INVALID_ARGUMENT', '未知来源类型')
  }
  if ('source_id' in args) {
    requireCondition(IDENTIFIER.test(args.source_id), 'INVALID_ARGUMENT', '来源标识无效')
  }
  if ('include_preview' in args) {
    requireCondition(typeof args.include_preview === 'boolean', 'INVALID_ARGUMENT', 'include_preview 必须是布尔值')
  }
  if ('sort' in args) {
    requireCondition(args.sort === 'id' || args.sort === 'recent', 'INVALID_ARGUMENT', 'sort 仅支持 id 或 recent')
  }
  if ('hanlinSeedRefs' in args) {
    const refs = args.hanlinSeedRefs
    requireCondition(
      Array.isArray(refs) && refs.length <= 64
        && refs.every((r) => typeof r === 'string' && r.trim().length >= 1 && r.trim().length <= 128 && !r.includes('\0')),
      'INVALID_ARGUMENT',
      'hanlinSeedRefs 必须为非空字符串数组',
    )
  }
}

export function storeMessage(db, rule, cid, row, sha, counts, access) {
  requireCondition(
    typeof row.key === 'string' && row.key.length > 0 && ROLES.has(row.role)
      && (rule.provider !== 'dot' || row.role === 'unknown'),
    'SOURCE_FORMAT',
    '消息标识或角色不符合适配契约',
  )
  const original = row.content
  const [text, redactions] = original !== null && original !== undefined ? clean(original) : [null, {}]
  const originalHash = original !== null && original !== undefined ? digest(original) : null
  const meta = [
    row.message_id ?? null,
    row.parent_key ?? null,
    row.parent_message_id ?? null,
    row.role,
    row.timestamp ?? null,
    row.changed ?? null,
    row.kind ?? null,
  ]
  const signature = digest(encode([...meta, originalHash]))
  const identity = [rule.binding, cid, row.key]
  const current = db.prepare(
    'SELECT * FROM revisions WHERE binding=? AND conversation_id=? AND node_key=? AND is_head=1',
  ).get(...identity) ?? null

  let baseline = null
  if (current === null && rule.provider === 'chatgpt_incremental') {
    const eligible = access.select('chatgpt_official', null, cid)
      .filter((r) => r.project_id === rule.project_id)
      .map((r) => r.binding)
    const matches = eligible.length > 0
      ? db.prepare(
          `SELECT r.* FROM revisions r WHERE ${query.whereBindings(eligible, 'r.binding')}
           AND r.conversation_id=? AND r.node_key=? AND r.is_head=1`,
        ).all(...eligible, cid, row.key)
      : []
    requireCondition(matches.length <= 1, 'AMBIGUOUS', '增量来源关联到多个官方基线')
    baseline = matches.length === 1 ? matches[0] : null
  }
  const prior = current || baseline
  if (prior !== null && prior.signature === signature) {
    counts.unchanged += 1
    if (current !== null && (Number(current.seq) !== row.seq || (current.main_seq ?? null) !== (row.main_seq ?? null))) {
      db.prepare('UPDATE revisions SET seq=?,main_seq=? WHERE id=?').run(row.seq, row.main_seq ?? null, current.id)
    }
    return
  }
  if (current !== null) {
    db.prepare('UPDATE revisions SET is_head=0 WHERE id=?').run(current.id)
    db.prepare('DELETE FROM idx.text_search WHERE rowid=?').run(current.id)
  }
  const rev = prior ? Number(prior.revision) + 1 : 1
  const ref = {
    ...row.ref,
    provider: rule.provider,
    source_id: rule.source_id,
    sha256: sha,
    attribution: { sender: row.role, content_author: null, decision_maker: null, effective_time: null },
  }
  if (rule.evidence_only) ref.evidence_only = true
  const res = db.prepare(
    `INSERT INTO revisions(binding,conversation_id,node_key,message_id,parent_key,parent_message_id,
       role,timestamp,changed,kind,seq,main_seq,content,content_hash,source_reference,original_hash,signature,revision,is_head,redactions)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`,
  ).run(
    ...identity,
    ...meta,
    row.seq,
    row.main_seq ?? null,
    text,
    text !== null ? digest(text) : null,
    encode(ref),
    originalHash,
    signature,
    rev,
    encode(redactions),
  )
  if (text && row.role !== 'system' && !rule.evidence_only) {
    db.prepare('INSERT INTO idx.text_search(rowid,content) VALUES(?,?)').run(res.lastInsertRowid, text)
  }
  counts[prior ? 'updated' : 'inserted'] += 1
  for (const [k, v] of Object.entries(redactions)) {
    counts[`redaction_${k}`] = (counts[`redaction_${k}`] ?? 0) + v
  }
}

export function sourceStamp(filePath) {
  const st = fs.statSync(filePath, { bigint: true })
  return [Number(st.size), Number(st.mtimeNs), Number(st.ctimeNs), Number(st.dev), Number(st.ino)]
}

function stampsEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i])
}

export function scanSource(db, rule, access, crashAfter = -1, { periodic = false, reuseUnchanged = false } = {}) {
  const filePath = sourcePath(rule)
  const stamp = reuseUnchanged || ['dsh', 'antigravity', 'codex'].includes(rule.provider)
    ? sourceStamp(filePath)
    : null
  if ((reuseUnchanged || periodic) && stamp !== null) {
    const current = db.prepare(
      `SELECT c.sha256,c.stats FROM checkpoint_states s JOIN checkpoints c
       ON c.binding=s.binding AND c.sha256=s.sha256 WHERE s.binding=?`,
    ).get(rule.binding)
    if (
      current
      && (rule.sha256 === null || rule.sha256 === current.sha256)
      && stampsEqual(JSON.parse(current.stats).source_stamp, stamp)
    ) {
      return { reused: true, stat_only: true, inserted: 0, updated: 0, new_conversations: 0, sha256: current.sha256 }
    }
  }
  const sha = fingerprint(filePath)
  requireCondition(rule.sha256 === null || rule.sha256 === sha, 'SOURCE_CHANGED', '来源 SHA-256 与固定授权不符')
  const key = [rule.binding, sha]
  return transaction(db, () => {
    const previous = db.prepare('SELECT stats FROM checkpoints WHERE binding=? AND sha256=?').get(...key)
    if (previous) {
      if (stamp !== null && stampsEqual(sourceStamp(filePath), stamp)) {
        const stats = JSON.parse(previous.stats)
        if (!stampsEqual(stats.source_stamp, stamp)) {
          db.prepare('UPDATE checkpoints SET stats=? WHERE binding=? AND sha256=?').run(
            encode({ ...stats, source_stamp: stamp }),
            ...key,
          )
        }
      }
      return { reused: true, inserted: 0, updated: 0, new_conversations: 0, sha256: sha }
    }
    db.prepare('INSERT OR IGNORE INTO bindings VALUES(?,?,?,?)').run(
      rule.binding,
      rule.provider,
      rule.source_id,
      rule.project_id ?? null,
    )
    const counts = { inserted: 0, updated: 0, unchanged: 0, seen: 0, conversations: 0, new_conversations: 0 }
    for (const [cid, rawTitle, , rows] of readGroups(rule)) {
      requireCondition(
        typeof cid === 'string' && cid.length > 0 && cid.length <= 512
          && (rule.conversation_id === null || rule.conversation_id === cid),
        'SOURCE_FORMAT',
        '会话标识不符合来源授权',
      )
      if (access.denied(rule, cid)) continue
      const title = typeof rawTitle === 'string' ? clean(rawTitle)[0] : null
      const ins = db.prepare('INSERT OR IGNORE INTO conversations VALUES(?,?,?)').run(rule.binding, cid, title)
      counts.new_conversations += Number(ins.changes || 0)
      db.prepare('UPDATE conversations SET title=? WHERE binding=? AND conversation_id=? AND title IS NOT ?').run(
        title,
        rule.binding,
        cid,
        title,
      )
      counts.conversations += 1
      const seenKeys = new Set()
      for (const row of rows) {
        requireCondition(!seenKeys.has(row.key), 'SOURCE_FORMAT', '同一快照中消息标识重复')
        seenKeys.add(row.key)
        storeMessage(db, rule, cid, row, sha, counts, access)
        counts.seen += 1
        if (crashAfter === counts.seen) process.exit(73)
      }
    }
    requireCondition(counts.seen > 0, 'SOURCE_FORMAT', '来源没有可导入的已授权消息')
    requireCondition(
      fingerprint(filePath) === sha && (stamp === null || stampsEqual(sourceStamp(filePath), stamp)),
      'SOURCE_CHANGED',
      '扫描期间来源改变，已回滚',
    )
    const stats = stamp !== null ? { ...counts, source_stamp: stamp } : counts
    db.prepare('INSERT INTO checkpoints VALUES(?,?,?,?)').run(...key, now(), encode(stats))
    db.prepare('INSERT INTO checkpoint_states VALUES(?,?) ON CONFLICT(binding) DO UPDATE SET sha256=excluded.sha256').run(...key)
    return { ...counts, reused: false, sha256: sha }
  })
}

export class Service {
  constructor(root, configPath, project = null, {
    requireStrict = false,
    cacheScanGrants = false,
    profile = null,
    profilesPath = null,
    readOnly = false,
    memoryDirOverride = null,
  } = {}) {
    requireCondition(
      project === null || project === undefined || (typeof project === 'string' && IDENTIFIER.test(project)),
      'INVALID_ARGUMENT',
      '项目作用域无效',
    )
    this.vault = new Vault(root)
    this.config = path.resolve(String(configPath))
    this.project = project ?? null
    this.memoryDirOverride = memoryDirOverride ? path.resolve(String(memoryDirOverride)) : null
    this.profilesPath = profilesPath ? path.resolve(String(profilesPath)) : null

    // Resolve optional named --profile against config.json / profiles.json / built-ins.
    let resolvedProfile = null
    if (profile !== null && profile !== undefined) {
      let configData = null
      try {
        configData = JSON.parse(fs.readFileSync(this.config, 'utf8'))
      } catch {}
      resolvedProfile = typeof profile === 'string'
        ? resolveProfile(profile, {
            configData,
            configPath: this.config,
            dataRoot: this.vault.root,
            profilesPath: this.profilesPath,
          })
        : profile
    }
    this.profile = resolvedProfile
    this.requireStrict = Boolean(requireStrict || (resolvedProfile && resolvedProfile.require_strict))
    this.readOnly = Boolean(readOnly || (resolvedProfile && resolvedProfile.read_only))
    this._accessCache = null
    this._accessReports = []
    this._cacheScanGrants = Boolean(cacheScanGrants)
    if (!resolvedProfile) {
      requireCondition(!this.requireStrict || this.project !== null, 'ACCESS_DENIED', '正式只读 MCP 需要固定项目范围')
    }
  }

  call(name, args = {}) {
    validateCall(name, args)
    try {
      if (name === 'init') {
        requireCondition(this.project === null, 'ACCESS_DENIED', '管理需要本地管理员入口')
        loadAuthorization(this.config)
        return this.vault.initialize()
      }
      const isWrite = WRITE_OPS.has(name)
      return this.vault.withLock(() => {
        const start = performance.now()
        if (name === 'scan' || name === 'refresh_source') {
          this._accessCache = null
        }
        let access
        let metrics = false
        if (READ_QUERIES.has(name)) {
          const policy = this.vault.policy()
          const [rules, m] = this.vault.withDb((db) =>
            loadArchivedAuthorization(this.config, db, {
              requireStrict: this.requireStrict,
              cacheRoot: this.vault.root,
            }),
          { readonly: true })
          access = new Access(rules, policy, this.project, this.profile)
          metrics = m
        } else if (name === 'get_service_health') {
          authorizationConfig(this.config, { requireStrict: this.requireStrict })
          access = new Access([], this.vault.policy(), this.project, this.profile)
          metrics = false
        } else if (
          (!MEMORY_OPS.has(name) && name !== 'get_project_handoff')
          || (name === 'propose_memory' && ['source_provider', 'source_id', 'conversation_id'].some((k) => k in args))
        ) {
          ;[access, metrics] = this._access()
        } else {
          access = new Access([], this.vault.policy(), this.project, this.profile)
          metrics = false
        }
        let result
        try {
          result = this._locked(name, args, access)
        } catch (err) {
          if (err instanceof ServiceError && metrics && !this.readOnly && (err.code === 'ACCESS_DENIED' || name === 'scan' || name === 'search_messages')) {
            this._metric(name, start, { denied: err.code === 'ACCESS_DENIED', failed: true })
          }
          throw err
        }
        if (metrics && !this.readOnly && (name === 'scan' || name === 'refresh_source' || name === 'search_messages')) {
          this._metric(name, start, { scan: name !== 'search_messages' ? result : null })
        }
        return result
      }, { readonly: !isWrite })
    } catch (err) {
      if (err instanceof ServiceError) throw err
      if (err instanceof BadZipError) throw new ServiceError('BACKUP_INVALID', '无法读取备份结构')
      if (err && typeof err.code === 'string' && err.code.startsWith('ERR_SQLITE')) {
        throw new ServiceError('DATABASE_ERROR', '数据库操作失败，可运行 doctor 或对照备份')
      }
      if (err && typeof err.code === 'string' && ['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'EISDIR', 'ENOTDIR'].includes(err.code)) {
        throw new ServiceError('IO_ERROR', '本地文件不可读写或被占用')
      }
      throw new ServiceError('DATA_INVALID', '服务状态或数据格式无效')
    }
  }

  _access() {
    const policy = this.vault.policy()
    if (!this._cacheScanGrants) {
      const reports = []
      const [rules, metrics] = loadAuthorization(this.config, {
        requireStrict: this.requireStrict,
        cacheRoot: this.vault.root,
        reports,
        readOnlyCache: this.readOnly,
      })
      this._accessReports = reports
      return [new Access(rules, policy, this.project, this.profile), metrics]
    }
    const signature = digest(fs.readFileSync(this.config))
    if (this._accessCache !== null) {
      const [cached, rules, metrics] = this._accessCache
      if (cached === signature) {
        return [new Access(rules, policy, this.project, this.profile), metrics]
      }
    }
    const reports = []
    const [rules, metrics] = loadAuthorization(this.config, {
      requireStrict: this.requireStrict,
      cacheRoot: this.vault.root,
      reports,
      readOnlyCache: this.readOnly,
    })
    this._accessReports = reports
    requireCondition(signature === digest(fs.readFileSync(this.config)), 'CONFIG_INVALID', '授权配置在自动发现期间发生变动')
    this._accessCache = [signature, rules, metrics]
    return [new Access(rules, policy, this.project, this.profile), metrics]
  }

  _metric(name, start, { scan = null, denied = false, failed = false } = {}) {
    const event = {
      at: now(),
      event: denied ? 'access_denied' : name,
      duration_ms: Math.round((performance.now() - start) * 1000) / 1000,
      authorization_denials: denied ? 1 : 0,
      failed: failed ? 1 : 0,
    }
    if (scan !== null) {
      event.new_conversations = scan.items.reduce((acc, row) => acc + (row.new_conversations || 0), 0)
      event.new_messages = scan.items.reduce((acc, row) => acc + (row.inserted || 0), 0)
      event.updated_messages = scan.items.reduce((acc, row) => acc + (row.updated || 0), 0)
      event.stat_only_sources = scan.items.reduce((acc, row) => acc + (row.stat_only ? 1 : 0), 0)
      event.failed = scan.failed
    }
    try {
      event.index_bytes = fs.statSync(this.vault.paths()[1]).size
      const folder = path.join(this.vault.root, 'logs')
      const logPath = path.join(folder, 'metrics.jsonl')
      if (!fs.existsSync(folder)) fs.mkdirSync(folder)
      requireCondition(pathsEqual(fs.realpathSync.native(folder), folder), 'UNSAFE_PATH', '统计路径重定向')
      if (fs.existsSync(logPath)) plainFile(logPath)
      fs.appendFileSync(logPath, `${encode(event)}\n`, 'utf8')
    } catch {
      // Observability never changes authorization or committed scans.
    }
  }

  _locked(name, args, access) {
    if (name === 'backup' || name === 'restore' || name === 'rebuild_index') {
      requireCondition(this.project === null, 'ACCESS_DENIED', '全库维护仅可在管理员入口执行')
    }
    if (name === 'revoke') {
      return this._revoke(access, this.vault.policy(), args)
    }
    if (name === 'scan' || name === 'refresh_source') {
      const summary = this._scan(access, args)
      if (name === 'refresh_source') {
        requireCondition(summary.failed === 0, 'SOURCE_UNAVAILABLE', '增量刷新失败，原库保持一致，详情见 get_scan_status')
      }
      return summary
    }
    if (name === 'backup') {
      return this.vault.backup(args.path, this.vault.policy())
    }
    if (name === 'restore') {
      return this.vault.restore(args.path, this.vault.policy())
    }
    if (name === 'rebuild_index') {
      return this.vault.rebuildIndex()
    }
    if (name === 'doctor' || name === 'get_service_health') {
      return this._health(access, name === 'doctor')
    }
    if (MEMORY_OPS.has(name)) {
      const memoryConfig = loadMemoryStoreConfig(this.config, {
        requireStrict: this.requireStrict,
        memoryDirOverride: this.memoryDirOverride,
      })
      if (name === 'list_memories') return memory.listMemories(memoryConfig, access, args)
      if (name === 'search_memories') return memory.searchMemories(memoryConfig, access, args)
      if (name === 'get_memory') return memory.getMemory(memoryConfig, access, args)
      return memory.proposeMemory(this.vault.root, memoryConfig, access, args)
    }
    return this.vault.withDb((db) => {
      if (name === 'get_project_handoff') {
        const memoryConfig = loadMemoryStoreConfig(this.config, {
          requireStrict: this.requireStrict,
          memoryDirOverride: this.memoryDirOverride,
        })
        return projectHandoff.buildProjectHandoff({
          configPath: this.config,
          db,
          access,
          serviceProject: this.project,
          memoryConfig,
          args,
        })
      }
      if (READ_QUERIES.has(name)) {
        return query.dispatch(name, db, access, args)
      }
      if (name === 'list_sources') {
        return { items: access.select(args.provider ?? null).map((r) => Service.describe(r)) }
      }
      return this._status(db, access, args, { includeHealth: name === 'status' })
    }, { readonly: true })
  }

  static describe(rule) {
    return {
      provider: rule.provider ?? null,
      source_id: rule.source_id ?? null,
      project_id: rule.project_id ?? null,
      conversation_id: rule.conversation_id ?? null,
      permission_scope: rule.permission_scope ?? null,
    }
  }

  _status(db, access, args, { includeHealth = false } = {}) {
    const selection = query.projection(access, args)
    const items = []
    for (const [binding, rule] of Object.entries(selection)) {
      const checkpoint = db.prepare(
        `SELECT c.sha256,c.scanned_at,c.stats FROM checkpoint_states s
         JOIN checkpoints c ON c.binding=s.binding AND c.sha256=s.sha256 WHERE s.binding=?`,
      ).get(binding) ?? null
      const receipt = db.prepare('SELECT status,stamped,attempts,error FROM scan_receipts WHERE binding=?').get(binding) ?? null
      const partial = access.denials.some((d) =>
        d.provider === rule.provider
        && d.conversation_id !== null
        && (d.source_id === null || d.source_id === rule.source_id)
        && (d.project === null || d.project === rule.project_id),
      )
      let cpObj = null
      if (checkpoint && !partial) {
        const parsedStats = JSON.parse(checkpoint.stats)
        delete parsedStats.source_stamp
        cpObj = { sha256: checkpoint.sha256, scanned_at: checkpoint.scanned_at, stats: parsedStats }
      }
      const lastScan = receipt
        ? { status: receipt.status, stamped: receipt.stamped, attempts: Number(receipt.attempts), error: receipt.error ?? null }
        : null
      items.push({
        ...Service.describe(rule),
        checkpoint: cpObj,
        last_scan: lastScan,
        partially_revoked: partial,
      })
    }
    const result = { items, schema_version: SCHEMA_VERSION }
    if (includeHealth) {
      let disk = null
      if (this.project === null) {
        const [normPath, idxPath] = this.vault.paths()
        disk = {
          normalized: fs.statSync(normPath).size,
          index: fs.statSync(idxPath).size,
        }
      }
      result.disk_bytes = disk
      result.revocations_active = access.denials.filter(
        (d) => d.project === null || d.project === this.project || this.project === null,
      ).length
      result.health = items.some((i) => i.last_scan?.status === 'failed') ? 'degraded' : 'ok'
    }
    return result
  }

  _health(access, full) {
    const checks = {}
    let sqliteVer = 'unknown'
    this.vault.withDb((db) => {
      if (full) {
        Vault.integrity(db)
        checks.integrity = 'ok'
      }
      db.prepare('SELECT rowid FROM idx.text_search WHERE text_search MATCH ? LIMIT 1').all('"环境体检"')
      checks.fts5_trigram = 'ok'
      sqliteVer = Vault.sqliteVersion(db)
    }, { readonly: true })
    const memConfig = loadMemoryStoreConfig(this.config, { memoryDirOverride: this.memoryDirOverride })
    const result = {
      status: 'ok',
      version: VERSION,
      schema_version: SCHEMA_VERSION,
      checks,
      sqlite: sqliteVer,
      configuration: 'ok',
      revocation_state: 'ok',
      revocations_active: access.denials.filter(
        (d) => d.project === null || d.project === this.project || this.project === null,
      ).length,
      revocation_revision: digest(encode(access.denials)),
      transport: 'local_stdio_or_cli',
      memory_store: memory.memoryHealth(memConfig, access),
    }
    if (full) {
      result.node = process.versions.node
      result.permissions = {}
      for (const name of ['normalized', 'index', 'raw', 'hanlin-data']) {
        let ok = false
        try {
          fs.accessSync(path.join(this.vault.root, name), fs.constants.R_OK | fs.constants.W_OK)
          ok = true
        } catch {}
        result.permissions[name] = ok
      }
      result.sources = []
      for (const rule of access.select()) {
        let row
        try {
          const info = inspectSource(rule)
          const pin = rule.sha256
          row = {}
          for (const k of ['status', 'format', 'size', 'sha256']) {
            if (k in info) row[k] = info[k]
          }
          row.pin_matches = pin ? info.sha256 === pin : null
        } catch {
          row = { status: 'unavailable' }
        }
        result.sources.push({ ...Service.describe(rule), ...row })
      }
      if (result.sources.some((r) => r.status !== 'ok' || r.pin_matches === false)) {
        result.status = 'degraded'
      }
    }
    return result
  }

  _revoke(access, policy, args) {
    const provider = args.provider
    const sid = args.source_id ?? null
    const cid = args.conversation_id ?? null
    requireCondition(Boolean(sid || cid), 'INVALID_ARGUMENT', '需要 source_id 或 conversation_id')
    requireCondition(
      access.rules.some((r) =>
        r.provider === provider
        && (sid === null || sid === r.source_id)
        && (cid === null || r.conversation_id === null || r.conversation_id === cid),
      ),
      'ACCESS_DENIED',
      '撤权范围不在当前配置',
    )
    this.vault.addDenial(policy, { provider, source_id: sid, conversation_id: cid, project: this.project })
    return { revoked: true, provider, source_id: sid, conversation_id: cid, project_id: this.project }
  }

  scanForHistoryCleanup() {
    return this.vault.withLock(() => {
      this._accessCache = null
      const [access] = this._access()
      return this._scan(access, {}, { independent: true })
    }, { readonly: false })
  }

  scanForPreview() {
    return this.vault.withLock(() => {
      const start = performance.now()
      this._accessCache = null
      const configSha256 = digest(fs.readFileSync(this.config))
      const [access, metrics] = this._access()
      requireCondition(configSha256 === digest(fs.readFileSync(this.config)), 'CONFIG_INVALID', '授权配置在扫描预估期间发生变动')
      this._previewScope = [access, this._accessReports, configSha256]
      const result = this._scan(access, {}, { independent: true, reuseUnchanged: true, deferReceipts: true })
      if (metrics && !this.readOnly) {
        this._metric('preview_scan', start, { scan: result, failed: Boolean(result.failed) })
      }
      return result
    }, { readonly: false })
  }

  _scan(access, args, { crashAfter = -1, periodic = false, independent = false, reuseUnchanged = false, deferReceipts = false } = {}) {
    let rules = Object.values(query.projection(access, args))
    if (periodic) {
      rules = ['dsh', 'antigravity', 'codex'].flatMap((p) => rules.filter((r) => r.provider === p))
    }
    const items = []
    let circuit = false
    const receipts = []
    const attempts = periodic ? [1] : [1, 2]
    this.vault.withDb((db) => {
      for (const rule of rules) {
        const item = Service.describe(rule)
        if (circuit) {
          items.push({ ...item, status: 'skipped_circuit_open', attempts: 0 })
          continue
        }
        let row = null
        for (const attempt of attempts) {
          try {
            const counts = scanSource(db, rule, access, crashAfter, { periodic, reuseUnchanged })
            row = { ...item, ...counts, status: 'ok', attempts: attempt }
            const rawDir = path.join(this.vault.root, 'raw')
            if (fs.existsSync(rawDir) && fs.statSync(rawDir).isDirectory() && pathsEqual(fs.realpathSync.native(rawDir), rawDir)) {
              const receiptPath = path.join(rawDir, `${rule.binding}-${counts.sha256}.json`)
              if (!fs.existsSync(receiptPath)) {
                try {
                  atomicJson(receiptPath, { ...item, sha256: counts.sha256, managed: false })
                } catch {
                  row.raw_receipt = 'not_materialized'
                }
              }
            }
            break
          } catch (err) {
            const code = err instanceof ServiceError ? err.code : 'SOURCE_UNAVAILABLE'
            row = { ...item, status: 'failed', error: code, attempts: attempt }
            if (attempt !== attempts[attempts.length - 1]) {
              continue
            }
            circuit = !(periodic || independent)
          }
        }
        const receipt = [
          rule.binding,
          rule.provider,
          rule.source_id,
          rule.project_id ?? null,
          row.status,
          now(),
          row.attempts,
          row.error ?? null,
        ]
        if (deferReceipts) {
          receipts.push(receipt)
        } else {
          Service._publishReceipts(db, [receipt])
        }
        items.push(row)
      }
      if (receipts.length > 0) {
        Service._publishReceipts(db, receipts)
      }
    }, { readonly: false })
    return { items, failed: items.filter((r) => r.status === 'failed').length, circuit_open: circuit }
  }

  static _publishReceipts(db, receipts) {
    transaction(db, () => {
      for (const [binding, provider, sourceId, projectId, status, stamped, attempts, error] of receipts) {
        db.prepare('INSERT OR IGNORE INTO bindings VALUES(?,?,?,?)').run(binding, provider, sourceId, projectId)
        db.prepare(
          `INSERT INTO scan_receipts VALUES(?,?,?,?,?) ON CONFLICT(binding) DO UPDATE SET
           status=excluded.status,stamped=excluded.stamped,attempts=excluded.attempts,error=excluded.error`,
        ).run(binding, status, stamped, attempts, error)
      }
    })
  }
}
