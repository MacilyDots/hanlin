// Node 24 built-in node:sqlite (DatabaseSync) wrapper enforcing Hanlin Tier 2 WAL hard rules:
//   1. PRAGMA journal_mode = WAL
//   2. PRAGMA busy_timeout = 5000
//   3. PRAGMA foreign_keys = ON
//   4. BEGIN IMMEDIATE / COMMIT / ROLLBACK write transactions (with nested savepoint support)
//   5. Explicit close() with safe PRAGMA wal_checkpoint(PASSIVE) and integrityCheck()
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { waitSync } from './runtime-config.mjs'

export const DEFAULT_BUSY_TIMEOUT_MS = 5000
const CHECKPOINT_MODES = new Set(['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'])
const SYNCHRONOUS_MODES = new Set(['OFF', 'NORMAL', 'FULL', 'EXTRA'])

export function isSqliteBusyError(err) {
  if (!err || typeof err !== 'object') return false
  const errcode = Number(err.errcode)
  if (errcode === 5 || errcode === 6 || errcode === 261 || errcode === 517) return true
  const msg = String(err.errstr ?? err.message ?? '')
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)
}

function readSingleValue(row) {
  if (!row || typeof row !== 'object') return undefined
  const keys = Object.keys(row)
  return keys.length ? row[keys[0]] : undefined
}

export function openSqliteDb(dbPath, {
  readonly = false,
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
  wal = true,
  foreignKeys = true,
  synchronous = 'NORMAL',
  maxBusyRetries = 12,
  busyRetryBaseMs = 8,
} = {}) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) {
    throw new Error('sqlite-db: dbPath must be a non-empty string')
  }
  const isMemory = dbPath === ':memory:'
  const resolvedPath = isMemory ? ':memory:' : path.resolve(dbPath)
  if (!isMemory && !readonly) {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
  }
  const timeout = Number.isSafeInteger(busyTimeoutMs) && busyTimeoutMs >= 0
    ? busyTimeoutMs
    : DEFAULT_BUSY_TIMEOUT_MS
  const syncMode = SYNCHRONOUS_MODES.has(String(synchronous).toUpperCase())
    ? String(synchronous).toUpperCase()
    : 'NORMAL'

  const db = new DatabaseSync(resolvedPath, {
    readOnly: readonly === true,
    timeout,
  })

  let closed = false
  let txDepth = 0
  let savepointSeq = 0
  let journalMode = isMemory ? 'memory' : 'delete'

  const assertOpen = () => {
    if (closed) {
      throw Object.assign(new Error('SQLite 数据库连接已关闭'), { code: 'DB_CLOSED' })
    }
  }

  const runWithBusyRetry = (fn) => {
    let lastError
    for (let attempt = 0; attempt <= maxBusyRetries; attempt += 1) {
      try {
        return fn()
      } catch (err) {
        if (!isSqliteBusyError(err) || attempt === maxBusyRetries) throw err
        lastError = err
        const jitter = Math.floor(Math.random() * busyRetryBaseMs)
        waitSync(Math.min(200, busyRetryBaseMs * (attempt + 1) + jitter))
      }
    }
    throw lastError
  }

  try {
    // Hard Rule #2: PRAGMA busy_timeout = 5000 (always first so subsequent PRAGMAs wait cleanly)
    db.exec(`PRAGMA busy_timeout = ${timeout};`)
    // Hard Rule #3: PRAGMA foreign_keys = ON
    if (foreignKeys !== false) {
      db.exec('PRAGMA foreign_keys = ON;')
    }
    // Hard Rule #1: PRAGMA journal_mode = WAL
    if (!isMemory && !readonly && wal !== false) {
      runWithBusyRetry(() => {
        const row = db.prepare('PRAGMA journal_mode = WAL;').get()
        const mode = String(readSingleValue(row) ?? '').toLowerCase()
        if (mode) journalMode = mode
      })
      runWithBusyRetry(() => {
        db.exec(`PRAGMA synchronous = ${syncMode};`)
      })
    } else {
      const row = db.prepare('PRAGMA journal_mode;').get()
      const mode = String(readSingleValue(row) ?? '').toLowerCase()
      if (mode) journalMode = mode
    }
  } catch (err) {
    try { db.close() } catch {}
    closed = true
    throw err
  }

  function exec(sql) {
    assertOpen()
    return db.exec(sql)
  }

  function prepare(sql) {
    assertOpen()
    return db.prepare(sql)
  }

  function pragma(name, value) {
    assertOpen()
    if (!/^[a-z_][a-z0-9_]*$/i.test(String(name ?? ''))) {
      throw new Error(`Invalid PRAGMA name: ${name}`)
    }
    if (value === undefined) {
      const row = db.prepare(`PRAGMA ${name};`).get()
      return readSingleValue(row)
    }
    const literal = typeof value === 'number'
      ? String(value)
      : (/^[A-Za-z0-9_]+$/.test(String(value)) ? String(value) : `'${String(value).replace(/'/g, "''")}'`)
    const row = db.prepare(`PRAGMA ${name} = ${literal};`).get()
    return readSingleValue(row)
  }

  // Hard Rule #4: BEGIN IMMEDIATE / COMMIT / ROLLBACK for all write transactions.
  // Supports re-entrant savepoints when called inside an already active write transaction.
  function writeTransaction(fn) {
    assertOpen()
    if (readonly) {
      throw Object.assign(new Error('只读 SQLite 连接不允许写事务'), { code: 'READONLY_DB' })
    }
    if (typeof fn !== 'function') {
      throw new TypeError('writeTransaction requires a callback function')
    }
    if (txDepth > 0) {
      const sp = `hanlin_sp_${++savepointSeq}`
      db.exec(`SAVEPOINT ${sp};`)
      txDepth += 1
      try {
        const result = fn(handle)
        db.exec(`RELEASE SAVEPOINT ${sp};`)
        return result
      } catch (err) {
        try { db.exec(`ROLLBACK TO SAVEPOINT ${sp};`) } catch {}
        try { db.exec(`RELEASE SAVEPOINT ${sp};`) } catch {}
        throw err
      } finally {
        txDepth -= 1
      }
    }

    return runWithBusyRetry(() => {
      let began = false
      try {
        db.exec('BEGIN IMMEDIATE;')
        began = true
        txDepth = 1
        const result = fn(handle)
        db.exec('COMMIT;')
        began = false
        return result
      } catch (err) {
        if (began) {
          try { db.exec('ROLLBACK;') } catch {}
        }
        throw err
      } finally {
        txDepth = 0
      }
    })
  }

  function readTransaction(fn) {
    assertOpen()
    if (typeof fn !== 'function') {
      throw new TypeError('readTransaction requires a callback function')
    }
    if (txDepth > 0) return fn(handle)
    return runWithBusyRetry(() => {
      let began = false
      try {
        db.exec('BEGIN DEFERRED;')
        began = true
        txDepth = 1
        const result = fn(handle)
        db.exec('COMMIT;')
        began = false
        return result
      } catch (err) {
        if (began) {
          try { db.exec('ROLLBACK;') } catch {}
        }
        throw err
      } finally {
        txDepth = 0
      }
    })
  }

  function checkpoint(mode = 'PASSIVE') {
    assertOpen()
    const normalized = String(mode ?? 'PASSIVE').toUpperCase()
    if (!CHECKPOINT_MODES.has(normalized)) {
      throw new Error(`Invalid WAL checkpoint mode: ${mode}`)
    }
    if (isMemory || readonly || journalMode !== 'wal') {
      return { ok: true, skipped: true, mode: normalized, busy: 0, log: 0, checkpointed: 0 }
    }
    const row = db.prepare(`PRAGMA wal_checkpoint(${normalized});`).get()
    return {
      ok: true,
      skipped: false,
      mode: normalized,
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    }
  }

  function integrityCheck({ quick = false } = {}) {
    assertOpen()
    const sql = quick ? 'PRAGMA quick_check;' : 'PRAGMA integrity_check;'
    const rows = db.prepare(sql).all()
    const messages = rows.map((row) => String(readSingleValue(row) ?? '')).filter(Boolean)
    const ok = messages.length === 1 && messages[0].toLowerCase() === 'ok'
    return { ok, quick: Boolean(quick), messages }
  }

  function close() {
    if (closed) return { ok: true, alreadyClosed: true, checkpoint: null }
    let checkpointResult = null
    try {
      if (!isMemory && !readonly && journalMode === 'wal' && txDepth === 0) {
        try {
          checkpointResult = checkpoint('PASSIVE')
        } catch (err) {
          checkpointResult = { ok: false, mode: 'PASSIVE', error: String(err?.message ?? err) }
        }
      }
    } finally {
      closed = true
      db.close()
    }
    return { ok: true, alreadyClosed: false, checkpoint: checkpointResult }
  }

  const handle = {
    db,
    path: resolvedPath,
    readonly: readonly === true,
    journalMode,
    busyTimeoutMs: timeout,
    foreignKeys: foreignKeys !== false,
    isClosed: () => closed,
    inTransaction: () => txDepth > 0,
    exec,
    prepare,
    pragma,
    writeTransaction,
    transaction: writeTransaction,
    readTransaction,
    checkpoint,
    integrityCheck,
    close,
  }

  return handle
}
