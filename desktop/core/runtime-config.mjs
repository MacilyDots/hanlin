// Centralized runtime configuration constants and shared low-level file helpers for Hanlin.
// Keeps lock retries, Windows transient read/write backoff, SSE grace, extract timeouts,
// and .epoch size warning thresholds in a single authoritative module.
import fs from 'node:fs'

export const RUNTIME_DEFAULTS = Object.freeze({
  lockRetryAttempts: 20,
  lockRetryIntervalMs: 25,
  lockReadAttempts: 12,
  lockReadBackoffMs: 5,
  atomicWriteRetries: 5,
  atomicWriteRetryDelayMs: 10,
  transientReadRetries: 8,
  transientReadDelayMs: 10,
  sseGraceMs: 25_000,
  extractPreviewTimeoutMs: 900_000,
  extractRunTimeoutMs: 1_800_000,
  extractStagingPrefix: 'hanlin-045-extract-',
  extractStagingMaxAgeMs: 60 * 60 * 1000,
  epochWarnBytes: 512 * 1024,
  epochWarnLines: 5_000,
  haltedMaxReasonChars: 200,
})

export const TRANSIENT_FS_CODES = Object.freeze(new Set(['EPERM', 'EBUSY', 'EACCES']))

const _sleeper = new Int32Array(new SharedArrayBuffer(4))
export function waitSync(ms) {
  const duration = Math.max(0, Number(ms) || 0)
  if (duration <= 0) return
  Atomics.wait(_sleeper, 0, 0, duration)
}

/**
 * Synchronous UTF-8 file read with bounded retry for Windows transient lock/rename races.
 */
export function readTextWithRetrySync(
  filePath,
  {
    fsImpl = fs,
    retries = RUNTIME_DEFAULTS.transientReadRetries,
    delayMs = RUNTIME_DEFAULTS.transientReadDelayMs,
    allowMissing = false,
  } = {},
) {
  let lastError
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return fsImpl.readFileSync(filePath, 'utf8')
    } catch (err) {
      if (allowMissing && err?.code === 'ENOENT') return null
      lastError = err
      if (!TRANSIENT_FS_CODES.has(err?.code) || attempt === retries) throw err
      waitSync(delayMs * (attempt + 1))
    }
  }
  throw lastError
}

/**
 * Read-only health check for append-only `.epoch` log growth.
 * Never mutates or truncates the epoch file.
 */
export function inspectEpochHealth(
  epochPath,
  {
    fsImpl = fs,
    warnBytes = RUNTIME_DEFAULTS.epochWarnBytes,
    warnLines = RUNTIME_DEFAULTS.epochWarnLines,
  } = {},
) {
  try {
    const stat = fsImpl.statSync(epochPath)
    const bytes = Number(stat?.size) || 0
    let lines = 0
    try {
      const raw = fsImpl.readFileSync(epochPath, 'utf8')
      if (raw) {
        for (const line of raw.split(/\r?\n/)) {
          if (line.trim()) lines += 1
        }
      }
    } catch {
      lines = 0
    }
    const overBytes = bytes >= warnBytes
    const overLines = lines >= warnLines
    const warn = overBytes || overLines
    return {
      exists: true,
      bytes,
      lines,
      warnBytes,
      warnLines,
      warn,
      reason: warn
        ? `epoch 日志体量偏大（${bytes} bytes / ${lines} lines），建议在维护窗口归档或等待阶段二 SQLite WAL 收敛`
        : null,
    }
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        exists: false,
        bytes: 0,
        lines: 0,
        warnBytes,
        warnLines,
        warn: false,
        reason: null,
      }
    }
    return {
      exists: false,
      bytes: 0,
      lines: 0,
      warnBytes,
      warnLines,
      warn: true,
      reason: `无法读取 epoch 体量：${String(err?.message ?? err)}`,
    }
  }
}
