#!/usr/bin/env node
// One-command rollback to the release recorded as previousVersion by the
// active release, with full file/tarball SHA-256 re-verification.
//
// Usage: node scripts/rollback-release.mjs [--target <dir>]
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertSafeTarget,
  readCurrent,
  verifyReleaseDir,
  writeJsonAtomic,
} from './deploy-release.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_TARGET = process.env.HANLIN_RELEASE_ROOT
  ? path.resolve(process.env.HANLIN_RELEASE_ROOT)
  : path.resolve(path.dirname(ROOT), 'hanlin-releases')

function usage() {
  return [
    'Usage: node scripts/rollback-release.mjs [--target <dir>]',
    `Default: --target ${DEFAULT_TARGET}`,
    'Environment: HANLIN_RELEASE_ROOT=<target root>',
  ].join('\n')
}

function parseArgs(argv) {
  const options = { target: DEFAULT_TARGET }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--target') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) {
        throw Object.assign(new Error('--target 缺少路径参数'), { code: 'USAGE' })
      }
      options.target = path.resolve(value)
      index += 1
    } else {
      throw Object.assign(new Error(`未知参数：${arg}`), { code: 'USAGE' })
    }
  }
  return options
}

export function rollbackRelease({ targetDir }) {
  assertSafeTarget(targetDir)
  const current = readCurrent(targetDir)
  if (!current) {
    throw Object.assign(new Error('current pointer not found; nothing to roll back'), { code: 'CURRENT_NOT_FOUND' })
  }
  const releasesDir = path.join(targetDir, 'releases')
  const currentReleaseDir = path.join(releasesDir, current.version)
  const currentInfo = verifyReleaseDir(currentReleaseDir, current.version)
  if (current.releaseSha256 && current.releaseSha256 !== currentInfo.releaseSha256) {
    throw Object.assign(new Error('current pointer SHA-256 does not match active release'), { code: 'CURRENT_HASH_MISMATCH' })
  }
  const previousVersion = currentInfo.releaseMeta.previousVersion
  if (!previousVersion || typeof previousVersion !== 'string') {
    throw Object.assign(new Error(`release ${current.version} has no previousVersion to roll back to`), { code: 'NO_PREVIOUS_RELEASE' })
  }
  if (previousVersion === current.version) {
    throw Object.assign(new Error('previousVersion points to the active release'), { code: 'INVALID_PREVIOUS_RELEASE' })
  }
  const previousReleaseDir = path.join(releasesDir, previousVersion)
  const expectedPrevious = verifyReleaseDir(previousReleaseDir, previousVersion)

  const nextCurrent = {
    schemaVersion: 1,
    version: previousVersion,
    release: `releases/${previousVersion}`,
    releaseSha256: expectedPrevious.releaseSha256,
    manifestSha256: expectedPrevious.manifestSha256,
    tarballSha256: expectedPrevious.manifest.tarball.sha256,
    previousVersion: expectedPrevious.releaseMeta.previousVersion ?? null,
    rolledBackFrom: current.version,
    activatedAt: new Date().toISOString(),
  }
  writeJsonAtomic(path.join(targetDir, 'current'), nextCurrent)

  const restoredCurrent = readCurrent(targetDir)
  if (restoredCurrent.version !== previousVersion || restoredCurrent.releaseSha256 !== expectedPrevious.releaseSha256) {
    throw Object.assign(new Error('current pointer did not switch to previous release'), { code: 'ROLLBACK_SWITCH_FAILED' })
  }
  const restored = verifyReleaseDir(previousReleaseDir, previousVersion)
  const previousHashes = new Map(expectedPrevious.verifiedFiles.map((entry) => [entry.path, entry.sha256]))
  const restoredHashes = new Map(restored.verifiedFiles.map((entry) => [entry.path, entry.sha256]))
  const filesMatch = previousHashes.size === restoredHashes.size
    && [...previousHashes.entries()].every(([rel, sha]) => restoredHashes.get(rel) === sha)
  const hashesMatch = expectedPrevious.releaseSha256 === restored.releaseSha256
    && expectedPrevious.manifestSha256 === restored.manifestSha256
    && expectedPrevious.manifest.tarball.sha256 === restored.manifest.tarball.sha256
    && filesMatch
  if (!hashesMatch) {
    throw Object.assign(new Error('rollback hash verification failed'), { code: 'ROLLBACK_HASH_MISMATCH' })
  }
  return {
    ok: true,
    action: 'rollback',
    fromVersion: current.version,
    toVersion: previousVersion,
    fromReleaseSha256: currentInfo.releaseSha256,
    expectedPreviousSha256: expectedPrevious.releaseSha256,
    restoredReleaseSha256: restored.releaseSha256,
    manifestSha256: restored.manifestSha256,
    tarballSha256: restored.manifest.tarball.sha256,
    hashesMatch: true,
    matchedFiles: restored.verifiedFiles.length,
    totalFiles: expectedPrevious.verifiedFiles.length,
    releaseDir: restored.releaseDir,
    current: restoredCurrent,
    verified: true,
  }
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
      console.log(usage())
      return
    }
    console.log(JSON.stringify(rollbackRelease({ targetDir: options.target }), null, 2))
  } catch (err) {
    console.error(JSON.stringify({
      ok: false,
      code: err?.code || 'ROLLBACK_FAILED',
      error: String(err?.message ?? err),
    }, null, 2))
    process.exitCode = err?.code === 'USAGE' ? 2 : 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
