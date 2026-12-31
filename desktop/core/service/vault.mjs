/**
 * Local archive vault, attached FTS5 index, and serialized maintenance.
 * In-place compatible with Python hanlin_service/vault.py (schema user_version=2).
 * Zero 3rd-party dependencies (Node 24 built-in node:sqlite, node:crypto, node:fs).
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readZipFile, createZipBuffer } from './adapters/zip-reader.mjs'

export const SCHEMA_VERSION = 2
export const LAYERS = Object.freeze(['raw', 'normalized', 'index', 'hanlin-data'])
export const FILE_NAMES = Object.freeze(['archive.sqlite3', 'search.sqlite3'])
export const GENERATION = /^[a-f0-9]{32}$/
export const IDENTIFIER = /^[A-Za-z0-9_.-]{1,128}$/
export const SHA256_RE = /^[a-f0-9]{64}$/

export const SCHEMA = `
CREATE TABLE bindings(id TEXT PRIMARY KEY, provider TEXT NOT NULL, source_id TEXT NOT NULL, project_id TEXT);
CREATE TABLE checkpoints(binding TEXT NOT NULL REFERENCES bindings, sha256 TEXT NOT NULL, scanned_at TEXT NOT NULL,
                         stats TEXT NOT NULL, PRIMARY KEY(binding, sha256));
CREATE TABLE conversations(binding TEXT NOT NULL REFERENCES bindings, conversation_id TEXT NOT NULL, title TEXT,
                           PRIMARY KEY(binding, conversation_id));
CREATE TABLE revisions(id INTEGER PRIMARY KEY, binding TEXT NOT NULL, conversation_id TEXT NOT NULL,
  node_key TEXT NOT NULL, message_id TEXT, parent_key TEXT, parent_message_id TEXT, role TEXT NOT NULL,
  timestamp TEXT, changed TEXT, seq INTEGER NOT NULL, main_seq INTEGER, kind TEXT, content TEXT, content_hash TEXT,
  source_reference TEXT NOT NULL, original_hash TEXT, signature TEXT NOT NULL, revision INTEGER NOT NULL,
  is_head INTEGER NOT NULL CHECK(is_head IN (0,1)), redactions TEXT NOT NULL,
  UNIQUE(binding,conversation_id,node_key,revision), FOREIGN KEY(binding,conversation_id) REFERENCES conversations);
CREATE UNIQUE INDEX revision_heads ON revisions(binding,conversation_id,node_key) WHERE is_head=1;
CREATE INDEX revision_ranges ON revisions(binding,conversation_id,seq,main_seq);
CREATE TABLE scan_receipts(binding TEXT PRIMARY KEY REFERENCES bindings, status TEXT, stamped TEXT, attempts INTEGER,
                           error TEXT);
`

export class ServiceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ServiceError'
    this.code = code
    this.message = message
  }
}

export function requireCondition(condition, code, message) {
  if (!condition) {
    throw new ServiceError(code, message)
  }
}

export function now() {
  return new Date().toISOString().replace(/Z$/, '+00:00')
}

export function parseExactJson(text) {
  return JSON.parse(text, (_key, value, ctx) => {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && ctx?.source && /^-?\d+$/.test(ctx.source)) {
      return JSON.rawJSON(ctx.source)
    }
    return value
  })
}

function sortKeysDeep(value) {
  if (value === null) return null
  if (JSON.isRawJSON(value)) return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Out of range float values are not JSON compliant')
    }
    return value
  }
  if (typeof value === 'bigint') {
    return JSON.rawJSON(value.toString())
  }
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep)
  }
  if (typeof value === 'object') {
    const out = {}
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    for (const key of keys) {
      if (value[key] !== undefined) {
        out[key] = sortKeysDeep(value[key])
      }
    }
    return out
  }
  return value
}

export function encode(value) {
  return JSON.stringify(sortKeysDeep(value))
}

export function digest(data) {
  const hash = crypto.createHash('sha256')
  if (typeof data === 'string') {
    hash.update(data, 'utf8')
  } else {
    hash.update(data)
  }
  return hash.digest('hex')
}

export function fileSha(filePath) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  const buf = Buffer.allocUnsafe(65536)
  try {
    while (true) {
      const read = fs.readSync(fd, buf, 0, buf.length, null)
      if (read === 0) break
      hash.update(buf.subarray(0, read))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

export function pathsEqual(a, b) {
  const normA = path.resolve(a)
  const normB = path.resolve(b)
  if (process.platform === 'win32') {
    return normA.toLowerCase() === normB.toLowerCase()
  }
  return normA === normB
}

export function isSubPath(target, base) {
  const normTarget = path.resolve(target)
  const normBase = path.resolve(base)
  const rel = process.platform === 'win32'
    ? path.win32.relative(normBase.toLowerCase(), normTarget.toLowerCase())
    : path.relative(normBase, normTarget)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function atomicJson(filePath, data) {
  const parent = path.dirname(filePath)
  const tmpName = `.stage-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  const tmpPath = path.join(parent, tmpName)
  const payload = Buffer.from(`${encode(data)}\n`, 'utf8')
  let fd = null
  try {
    fd = fs.openSync(tmpPath, 'wx')
    fs.writeSync(fd, payload)
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(tmpPath, filePath)
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.rmSync(tmpPath, { force: true }) } catch {}
    throw err
  }
}

export function plainFile(filePath) {
  const resolvedInput = path.resolve(String(filePath))
  let lstat
  let real
  try {
    lstat = fs.lstatSync(resolvedInput)
    real = fs.realpathSync.native(resolvedInput)
  } catch {
    throw new ServiceError('UNSAFE_PATH', '服务状态必须使用非链接的普通文件')
  }
  requireCondition(
    pathsEqual(real, resolvedInput) && !lstat.isSymbolicLink() && lstat.isFile() && lstat.nlink === 1,
    'UNSAFE_PATH',
    '服务状态必须使用非链接的普通文件',
  )
  return resolvedInput
}

export function stateRead(filePath, label) {
  try {
    const safePath = plainFile(filePath)
    const envelope = JSON.parse(fs.readFileSync(safePath, 'utf8'))
    const keys = envelope && typeof envelope === 'object' && !Array.isArray(envelope)
      ? Object.keys(envelope).sort()
      : []
    requireCondition(
      keys.length === 2 && keys[0] === 'payload' && keys[1] === 'sha256'
        && typeof envelope.sha256 === 'string'
        && digest(encode(envelope.payload)) === envelope.sha256,
      'STATE_INVALID',
      `${label}校验失败`,
    )
    return envelope.payload
  } catch (err) {
    if (err instanceof ServiceError && err.code === 'STATE_INVALID') {
      throw new ServiceError('STATE_INVALID', `${label}缺失、格式异常或校验失败`)
    }
    throw new ServiceError('STATE_INVALID', `${label}缺失、格式异常或校验失败`)
  }
}

export function stateWrite(filePath, payload) {
  atomicJson(filePath, { payload, sha256: digest(encode(payload)) })
}

export function policyValidate(payload) {
  const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  requireCondition(
    isPlainObj(payload)
      && Object.keys(payload).length === 2
      && Object.hasOwn(payload, 'version')
      && Object.hasOwn(payload, 'denials')
      && Number.isInteger(payload.version)
      && payload.version === 1
      && Array.isArray(payload.denials),
    'STATE_INVALID',
    '撤权状态格式异常',
  )
  const expectedKeys = ['conversation_id', 'project', 'provider', 'revoked_at', 'source_id']
  for (const d of payload.denials) {
    const dKeys = isPlainObj(d) ? Object.keys(d).sort() : []
    requireCondition(
      dKeys.length === expectedKeys.length
        && expectedKeys.every((k, i) => dKeys[i] === k)
        && typeof d.provider === 'string' && d.provider.length > 0
        && typeof d.revoked_at === 'string'
        && (d.source_id !== null || d.conversation_id !== null)
        && ['source_id', 'conversation_id', 'project'].every(
          (k) => d[k] === null || (typeof d[k] === 'string' && d[k].length > 0 && d[k].length <= 512),
        ),
      'STATE_INVALID',
      '撤权记录格式异常',
    )
  }
  return payload
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    throw err
  }
}

function getSqliteVersion(db) {
  const row = db.prepare('SELECT sqlite_version() AS v').get()
  return row ? String(row.v) : 'unknown'
}

export class Vault {
  constructor(root) {
    const absRoot = path.resolve(String(root))
    let realRoot = absRoot
    if (fs.existsSync(absRoot)) {
      realRoot = fs.realpathSync.native(absRoot)
      requireCondition(pathsEqual(realRoot, absRoot), 'UNSAFE_PATH', '数据根必须是规范绝对路径')
    } else {
      const parent = path.dirname(absRoot)
      if (fs.existsSync(parent)) {
        const realParent = fs.realpathSync.native(parent)
        requireCondition(pathsEqual(realParent, parent), 'UNSAFE_PATH', '数据根必须是规范绝对路径')
      }
    }
    this.root = absRoot
    this.lockPath = path.join(absRoot, '.service.lock')
    this.writeLockPath = path.join(absRoot, '.service.write.lock')
    this.pointer = path.join(absRoot, 'state.json')
    this.denials = path.join(absRoot, 'revocations.json')
  }

  initialize() {
    fs.mkdirSync(this.root, { recursive: true })
    const existing = fs.readdirSync(this.root, { withFileTypes: true })
    requireCondition(
      existing.every((entry) => entry.isFile() && entry.name === 'config.json'),
      'ALREADY_INITIALIZED',
      '初始化仅接受空运行目录或仅含安装配置的目录',
    )
    try {
      const fd = fs.openSync(this.lockPath, 'wx')
      try {
        fs.writeSync(fd, Buffer.from('0'))
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        throw new ServiceError('ALREADY_INITIALIZED', '初始化仅接受空运行目录或仅含安装配置的目录')
      }
      throw err
    }
    return this.withLock(() => {
      for (const name of LAYERS) {
        fs.mkdirSync(path.join(this.root, name))
      }
      fs.mkdirSync(path.join(this.root, 'backups'))
      const gen = crypto.randomBytes(16).toString('hex')
      const db = this.connect(this.paths(gen), { create: true })
      try {
        this.migrate(db)
      } finally {
        db.close()
      }
      stateWrite(this.denials, { version: 1, denials: [] })
      stateWrite(this.pointer, { version: 1, generation: gen })
      return { initialized: true, schema_version: SCHEMA_VERSION }
    }, { readonly: false })
  }

  withLock(fn, { readonly = true } = {}) {
    requireCondition(fs.existsSync(this.lockPath), 'NOT_INITIALIZED', '缺少服务状态，先初始化空运行目录')
    plainFile(this.lockPath)
    if (readonly) {
      // Strictly read-only: never mutate or create lock files on disk.
      return fn()
    }
    let lockFd = null
    try {
      lockFd = fs.openSync(this.writeLockPath, 'wx')
      fs.writeSync(lockFd, `${process.pid}\n`)
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        // Check stale lock from a dead process before rejecting as BUSY
        let stale = false
        try {
          const content = fs.readFileSync(this.writeLockPath, 'utf8').trim()
          const pid = Number.parseInt(content, 10)
          if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
            try {
              process.kill(pid, 0)
            } catch (killErr) {
              if (killErr && killErr.code === 'ESRCH') stale = true
            }
          }
        } catch {}
        if (stale) {
          try { fs.rmSync(this.writeLockPath, { force: true }) } catch {}
          try {
            lockFd = fs.openSync(this.writeLockPath, 'wx')
            fs.writeSync(lockFd, `${process.pid}\n`)
          } catch {
            throw new ServiceError('BUSY', '已有本地操作，稍后重新发起')
          }
        } else {
          throw new ServiceError('BUSY', '已有本地操作，稍后重新发起')
        }
      } else {
        throw err
      }
    }
    try {
      return fn()
    } finally {
      if (lockFd !== null) {
        try { fs.closeSync(lockFd) } catch {}
      }
      try { fs.rmSync(this.writeLockPath, { force: true }) } catch {}
    }
  }

  policy() {
    return policyValidate(stateRead(this.denials, '撤权状态'))
  }

  addDenial(policy, rule) {
    const selector = {
      provider: rule.provider ?? null,
      source_id: rule.source_id ?? null,
      conversation_id: rule.conversation_id ?? null,
      project: rule.project ?? null,
    }
    const exists = policy.denials.some((d) =>
      Object.entries(selector).every(([k, v]) => d[k] === v),
    )
    if (!exists) {
      policy.denials.push({ ...selector, revoked_at: now() })
      stateWrite(this.denials, policy)
    }
    return policy
  }

  paths(generation = null) {
    let gen = generation
    if (gen === null || gen === undefined) {
      const state = stateRead(this.pointer, '数据库代际指针')
      requireCondition(
        state !== null && typeof state === 'object' && !Array.isArray(state)
          && Object.keys(state).length === 2
          && state.version === 1
          && Object.hasOwn(state, 'generation'),
        'STATE_INVALID',
        '数据库代际指针格式错误',
      )
      gen = state.generation
    }
    requireCondition(typeof gen === 'string' && GENERATION.test(gen), 'STATE_INVALID', '数据库代际无效')
    const pair = [
      path.join(this.root, 'normalized', gen, FILE_NAMES[0]),
      path.join(this.root, 'index', gen, FILE_NAMES[1]),
    ]
    for (const p of pair) {
      if (fs.existsSync(p)) {
        const real = fs.realpathSync.native(p)
        requireCondition(pathsEqual(real, p), 'UNSAFE_PATH', '数据库路径重定向')
      }
    }
    return pair
  }

  connect(pair = null, { readonly = false, create = false, journalMode = null } = {}) {
    const targetPaths = pair || this.paths()
    for (const filePath of targetPaths) {
      if (create) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        requireCondition(!fs.existsSync(filePath), 'UNSAFE_PATH', '新代际不得覆盖既有数据库')
      } else {
        plainFile(filePath)
      }
    }
    const db = new DatabaseSync(targetPaths[0], { readOnly: readonly })
    try {
      db.exec('PRAGMA busy_timeout=5000')
      db.prepare('ATTACH DATABASE ? AS idx').run(targetPaths[1])
      db.exec('PRAGMA foreign_keys=ON')
      if (readonly) {
        db.exec('PRAGMA query_only=ON')
      } else {
        for (const schema of ['main', 'idx']) {
          const currentModeRow = db.prepare(`PRAGMA ${schema}.journal_mode`).get()
          const currentMode = currentModeRow ? String(Object.values(currentModeRow)[0]).toLowerCase() : ''
          const desired = journalMode ? journalMode.toLowerCase() : (currentMode === 'wal' ? 'wal' : 'delete')
          if (currentMode !== desired) {
            const setRow = db.prepare(`PRAGMA ${schema}.journal_mode=${desired.toUpperCase()}`).get()
            const actual = setRow ? String(Object.values(setRow)[0]).toLowerCase() : ''
            requireCondition(actual === desired, 'DATABASE_ERROR', `无法切换 ${schema} journal_mode=${desired}`)
          }
          db.exec(`PRAGMA ${schema}.synchronous=${desired === 'wal' ? 'NORMAL' : 'FULL'}`)
        }
      }
      return db
    } catch (err) {
      try { db.close() } catch {}
      throw err
    }
  }

  versions(db) {
    const mainRow = db.prepare('PRAGMA main.user_version').get()
    const idxRow = db.prepare('PRAGMA idx.user_version').get()
    return [Number(mainRow.user_version), Number(idxRow.user_version)]
  }

  migrate(db) {
    const [mainVer, idxVer] = this.versions(db)
    requireCondition(
      (mainVer === 0 || mainVer === 1 || mainVer === SCHEMA_VERSION) && idxVer === mainVer,
      'SCHEMA_UNSUPPORTED',
      '数据库版本不兼容',
    )
    if (mainVer === SCHEMA_VERSION) return
    if (mainVer === 0) {
      for (const s of ['main', 'idx']) {
        const existing = db.prepare(`SELECT name FROM ${s}.sqlite_master LIMIT 1`).get()
        requireCondition(!existing, 'SCHEMA_UNSUPPORTED', '未知未版本化数据库，不能原地迁移')
      }
    }
    const first = mainVer === 0
      ? `${SCHEMA}CREATE VIRTUAL TABLE idx.text_search USING fts5(content, tokenize='trigram');`
      : ''
    transaction(db, () => {
      db.exec(`${first}
        CREATE TABLE checkpoint_states(binding TEXT PRIMARY KEY REFERENCES bindings, sha256 TEXT NOT NULL,
            FOREIGN KEY(binding,sha256) REFERENCES checkpoints(binding,sha256));
        INSERT INTO checkpoint_states(binding,sha256)
          SELECT binding,sha256 FROM checkpoints WHERE rowid IN (SELECT max(rowid) FROM checkpoints GROUP BY binding);
        PRAGMA main.user_version=2;
        PRAGMA idx.user_version=2;
      `)
    })
  }

  withDb(fn, { readonly = true } = {}) {
    const db = this.connect(null, { readonly })
    try {
      if (readonly) {
        const [mainVer, idxVer] = this.versions(db)
        requireCondition(
          mainVer === SCHEMA_VERSION && idxVer === SCHEMA_VERSION,
          'SCHEMA_UNSUPPORTED',
          '需由显式 scan/migrate 迁移数据库',
        )
      } else {
        this.migrate(db)
      }
      return fn(db)
    } finally {
      db.close()
    }
  }

  static integrity(db) {
    for (const name of ['main', 'idx']) {
      const row = db.prepare(`PRAGMA ${name}.integrity_check`).get()
      const val = row ? String(Object.values(row)[0]) : ''
      requireCondition(val === 'ok', 'DATABASE_ERROR', '数据库完整性失败')
    }
    const fk = db.prepare('PRAGMA foreign_key_check').get()
    requireCondition(!fk, 'DATABASE_ERROR', '数据库外键关系异常')
  }

  static rebuild(db) {
    let count = 0
    transaction(db, () => {
      db.exec('DELETE FROM idx.text_search')
      db.exec(`INSERT INTO idx.text_search(rowid,content) SELECT id,content FROM revisions
        WHERE is_head=1 AND role!='system' AND length(content)>0
        AND coalesce(json_extract(source_reference,'$.evidence_only'),0)=0`)
      const row = db.prepare('SELECT count(*) AS cnt FROM idx.text_search').get()
      count = Number(row.cnt)
    })
    return { indexed_rows: count }
  }

  static sqliteVersion(db) {
    return getSqliteVersion(db)
  }

  rebuildIndex() {
    const [archive] = this.paths()
    const active = plainFile(archive)
    const generation = crypto.randomBytes(16).toString('hex')
    const [normal, index] = this.paths(generation)
    fs.mkdirSync(path.dirname(normal), { recursive: false })
    fs.mkdirSync(path.dirname(index), { recursive: false })

    const source = new DatabaseSync(active, { readOnly: true })
    let version = 0
    try {
      const qc = source.prepare('PRAGMA quick_check').get()
      requireCondition(qc && String(Object.values(qc)[0]) === 'ok', 'DATABASE_ERROR', '规范化库损坏，请从备份恢复')
      version = Number(source.prepare('PRAGMA user_version').get().user_version)
      requireCondition(version === 1 || version === SCHEMA_VERSION, 'SCHEMA_UNSUPPORTED', '规范化库版本不兼容')
      source.prepare('VACUUM INTO ?').run(normal)
    } finally {
      source.close()
    }

    const idxDb = new DatabaseSync(index)
    try {
      idxDb.exec("CREATE VIRTUAL TABLE text_search USING fts5(content,tokenize='trigram')")
      idxDb.exec(`PRAGMA user_version=${version}`)
    } finally {
      idxDb.close()
    }

    let result
    const db = this.connect([normal, index], { readonly: false })
    try {
      this.migrate(db)
      result = Vault.rebuild(db)
      Vault.integrity(db)
    } finally {
      db.close()
    }
    stateWrite(this.pointer, { version: 1, generation })
    return { ...result, generation, previous_generation_preserved: true }
  }

  backup(target, policy) {
    const absTarget = path.resolve(String(target))
    const parentDir = path.dirname(absTarget)
    requireCondition(
      fs.existsSync(parentDir) && fs.statSync(parentDir).isDirectory()
        && pathsEqual(fs.realpathSync.native(parentDir), parentDir)
        && !fs.existsSync(absTarget),
      'UNSAFE_PATH',
      '备份要求新的普通文件路径及已存在的目录',
    )
    const backupRoot = path.join(this.root, 'backups')
    requireCondition(
      !isSubPath(absTarget, this.root) || pathsEqual(parentDir, this.root) || isSubPath(parentDir, backupRoot),
      'UNSAFE_PATH',
      '备份只能位于数据根、独立目录或 backups 目录',
    )
    const stageDir = fs.mkdtempSync(path.join(parentDir, '.hanlin-backup-'))
    try {
      this.withDb((db) => {
        Vault.integrity(db)
        db.prepare('VACUUM main INTO ?').run(path.join(stageDir, FILE_NAMES[0]))
        db.prepare('VACUUM idx INTO ?').run(path.join(stageDir, FILE_NAMES[1]))
      }, { readonly: false })

      const files = {}
      const zipEntries = []
      for (const name of FILE_NAMES) {
        const p = path.join(stageDir, name)
        files[name] = fileSha(p)
        zipEntries.push({ name, data: fs.readFileSync(p) })
      }
      const manifest = encode({ version: 1, schema_version: SCHEMA_VERSION, files, policy })
      const zipBuf = createZipBuffer([
        { name: 'manifest.json', data: Buffer.from(manifest, 'utf8') },
        ...zipEntries,
      ])
      const fd = fs.openSync(absTarget, 'wx')
      try {
        fs.writeSync(fd, zipBuf)
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      return { path: absTarget, sha256: fileSha(absTarget), bytes: fs.statSync(absTarget).size }
    } finally {
      try { fs.rmSync(stageDir, { recursive: true, force: true }) } catch {}
    }
  }

  restore(source, policy) {
    let resolvedSource
    try {
      resolvedSource = fs.realpathSync.native(path.resolve(String(source)))
    } catch {
      throw new ServiceError('BACKUP_INVALID', '无法读取备份结构')
    }
    const generation = crypto.randomBytes(16).toString('hex')
    const targetPaths = this.paths(generation)
    let zip
    try {
      zip = readZipFile(resolvedSource)
    } catch {
      throw new ServiceError('BACKUP_INVALID', '无法读取备份结构')
    }
    const names = zip.names().slice().sort()
    const expected = ['manifest.json', ...FILE_NAMES].sort()
    requireCondition(
      names.length === expected.length && names.every((n, i) => n === expected[i]),
      'BACKUP_INVALID',
      '备份成员不匹配',
    )
    const manifestEntry = zip.getEntry('manifest.json')
    requireCondition(manifestEntry.uncompressedSize <= 4 * 1024 * 1024, 'BACKUP_INVALID', '备份清单过大')
    const manifest = JSON.parse(zip.readEntry(manifestEntry).toString('utf8'))
    const fileKeys = manifest && manifest.files && typeof manifest.files === 'object'
      ? Object.keys(manifest.files).sort()
      : []
    requireCondition(
      manifest.version === 1
        && (manifest.schema_version === 1 || manifest.schema_version === SCHEMA_VERSION)
        && fileKeys.length === FILE_NAMES.length
        && fileKeys.every((k, i) => k === [...FILE_NAMES].sort()[i]),
      'BACKUP_INVALID',
      '无法识别的备份版本',
    )
    const backupPolicy = policyValidate(manifest.policy)
    for (let i = 0; i < FILE_NAMES.length; i += 1) {
      const name = FILE_NAMES[i]
      const destPath = targetPaths[i]
      fs.mkdirSync(path.dirname(destPath), { recursive: false })
      const content = zip.readEntry(zip.getEntry(name))
      const fd = fs.openSync(destPath, 'wx')
      try {
        fs.writeSync(fd, content)
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      requireCondition(fileSha(destPath) === manifest.files[name], 'BACKUP_INVALID', '备份库 SHA-256 不符')
    }

    let catalog
    const db = this.connect(targetPaths, { readonly: false })
    try {
      Vault.integrity(db)
      this.migrate(db)
      catalog = db.prepare(
        `SELECT b.id,b.provider,b.source_id,b.project_id,c.sha256 FROM checkpoints c
         JOIN bindings b ON b.id=c.binding`,
      ).all()
    } finally {
      db.close()
    }

    const rawDir = path.join(this.root, 'raw')
    requireCondition(
      fs.existsSync(rawDir) && fs.statSync(rawDir).isDirectory()
        && pathsEqual(fs.realpathSync.native(rawDir), rawDir),
      'UNSAFE_PATH',
      '原档指纹目录不可用或重定向',
    )
    for (const entry of catalog) {
      const binding = entry.id
      const sha = entry.sha256
      requireCondition(
        typeof binding === 'string' && SHA256_RE.test(binding)
          && typeof sha === 'string' && SHA256_RE.test(sha),
        'BACKUP_INVALID',
        '备份的指纹目录索引格式无效',
      )
      const receipt = path.join(rawDir, `${binding}-${sha}.json`)
      if (!fs.existsSync(receipt)) {
        atomicJson(receipt, {
          provider: entry.provider,
          source_id: entry.source_id,
          project_id: entry.project_id,
          sha256: sha,
          managed: false,
        })
      }
    }
    const union = new Map()
    for (const d of [...backupPolicy.denials, ...policy.denials]) {
      const { revoked_at: _ignored, ...rest } = d
      union.set(encode(rest), d)
    }
    stateWrite(this.denials, { version: 1, denials: [...union.values()] })
    stateWrite(this.pointer, { version: 1, generation })
    return {
      restored: true,
      generation,
      retained_denials: union.size,
      previous_generation_preserved: true,
    }
  }
}
