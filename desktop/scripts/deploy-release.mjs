#!/usr/bin/env node
// Deploy a verified release build into <target>/releases/<version> and
// atomically switch the <target>/current pointer (pure Node ESM, zero deps).
//
// `current` is an atomically replaced JSON pointer file because Windows does
// not permit atomic rename over an existing directory junction. The release
// payload is immutable once published; rollback only switches the pointer.
//
// Usage:
//   node scripts/deploy-release.mjs --verify-build [--build <dir>]
//   node scripts/deploy-release.mjs --build <dir> --target <dir>
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const DEFAULT_BUILD = path.join(ROOT, 'dist')
const DEFAULT_TARGET = process.env.HANLIN_RELEASE_ROOT
  ? path.resolve(process.env.HANLIN_RELEASE_ROOT)
  : path.resolve(path.dirname(ROOT), 'hanlin-releases')
export const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,79}$/
const WINDOWS_PATH_COMPARE = process.platform === 'win32'

function usage() {
  return [
    'Usage:',
    '  node scripts/deploy-release.mjs --verify-build [--build <dir>]',
    '  node scripts/deploy-release.mjs [--build <dir>] [--target <dir>]',
    `Defaults: --build ${DEFAULT_BUILD} --target ${DEFAULT_TARGET}`,
    'Environment: HANLIN_RELEASE_ROOT=<target root>',
  ].join('\n')
}

function parseArgs(argv) {
  const options = { build: DEFAULT_BUILD, target: DEFAULT_TARGET, verifyBuild: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--verify-build') options.verifyBuild = true
    else if (arg === '--build' || arg === '--target') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) {
        throw Object.assign(new Error(`${arg} 缺少路径参数`), { code: 'USAGE' })
      }
      options[arg === '--build' ? 'build' : 'target'] = path.resolve(value)
      index += 1
    } else {
      throw Object.assign(new Error(`未知参数：${arg}`), { code: 'USAGE' })
    }
  }
  return options
}

function comparePath(value) {
  const resolved = path.resolve(String(value))
  return WINDOWS_PATH_COMPARE ? resolved.toLowerCase() : resolved
}

function isSameOrInside(parentDir, targetPath) {
  const parent = comparePath(parentDir)
  const target = comparePath(targetPath)
  if (parent === target) return true
  const rel = path.relative(parent, target)
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export function assertSafeTarget(target) {
  const resolved = path.resolve(target)
  if (isSameOrInside(ROOT, resolved)) {
    throw Object.assign(new Error(`发版目标严禁位于源码仓内：${resolved}`), { code: 'RELEASE_TARGET_INSIDE_SOURCE_REPO' })
  }
  const segments = resolved.split(/[\\/]+/).filter(Boolean)
  if (segments.some((segment) => /^(hanlin-prod|wangchao-prod)$/i.test(segment))) {
    throw Object.assign(new Error(`发版目标命中受保护生产目录：${resolved}`), { code: 'RELEASE_TARGET_PROTECTED' })
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex').toUpperCase()
}

function readTarString(header, offset, length) {
  const slice = header.subarray(offset, offset + length)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul < 0 ? slice.length : nul).toString('utf8')
}

function assertSafeRelativePath(raw, label = 'path') {
  if (typeof raw !== 'string') throw new Error(`${label} must be a string`)
  const posix = raw.replace(/\\/g, '/')
  if (!posix || posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) {
    throw new Error(`unsafe ${label}: ${raw}`)
  }
  const parts = posix.split('/')
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`unsafe ${label}: ${raw}`)
  }
  return posix
}

function parseTarGz(tgzBuffer) {
  const tar = zlib.gunzipSync(tgzBuffer)
  const files = new Map()
  let offset = 0
  let zeroBlocks = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) {
      offset += 512
      zeroBlocks += 1
      if (zeroBlocks >= 2) break
      continue
    }
    zeroBlocks = 0
    const name = readTarString(header, 0, 100)
    const prefix = readTarString(header, 345, 155)
    const fullName = prefix ? `${prefix}/${name}` : name
    const sizeText = readTarString(header, 124, 12).trim() || '0'
    if (!/^[0-7]+$/.test(sizeText)) throw new Error(`invalid tar size for ${fullName}`)
    const size = Number.parseInt(sizeText, 8)
    const typeFlag = String.fromCharCode(header[156] || 0x30)
    offset += 512
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > tar.length) {
      throw new Error(`truncated tar entry: ${fullName}`)
    }
    const data = tar.subarray(offset, offset + size)
    offset += Math.ceil(size / 512) * 512
    if (!fullName.startsWith('package/')) {
      throw new Error(`tar entry is outside package/: ${fullName}`)
    }
    const normalized = assertSafeRelativePath(fullName.slice('package/'.length), 'tar entry')
    if (typeFlag === '5') continue
    if (typeFlag !== '0' && typeFlag !== '\0') {
      throw new Error(`unsupported tar entry type ${typeFlag} for ${fullName}`)
    }
    if (files.has(normalized)) throw new Error(`duplicate tar entry: ${normalized}`)
    files.set(normalized, Buffer.from(data))
  }
  return files
}

function validateManifest(manifest, manifestBytes, { allowLegacyNames = false } = {}) {
  if (!manifest || typeof manifest !== 'object') throw new Error('manifest.json must be an object')
  if (manifest.schemaVersion !== 1) throw new Error(`unsupported manifest schema: ${manifest.schemaVersion}`)
  const allowedNames = allowLegacyNames ? new Set([pkg.name, 'dsh-hanlin']) : new Set([pkg.name])
  if (!manifest.package || !allowedNames.has(manifest.package.name) || typeof manifest.package.version !== 'string') {
    throw new Error(`manifest package mismatch: expected ${pkg.name}`)
  }
  if (!VERSION_RE.test(manifest.package.version)) {
    throw new Error(`invalid package version: ${manifest.package.version}`)
  }
  if (!manifest.tarball || typeof manifest.tarball.file !== 'string') {
    throw new Error('manifest tarball metadata missing')
  }
  if (path.basename(manifest.tarball.file) !== manifest.tarball.file) {
    throw new Error(`unsafe tarball path: ${manifest.tarball.file}`)
  }
  const tarballSha = String(manifest.tarball.sha256 || '').toUpperCase()
  if (!/^[0-9A-F]{64}$/.test(tarballSha) || !Number.isSafeInteger(manifest.tarball.size) || manifest.tarball.size < 0) {
    throw new Error('manifest tarball SHA-256/size invalid')
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('manifest files list missing')
  }
  const seen = new Set()
  const files = manifest.files.map((entry) => {
    if (!entry || typeof entry !== 'object') throw new Error('manifest file entry invalid')
    const rel = assertSafeRelativePath(entry.path, 'manifest file path')
    if (seen.has(rel)) throw new Error(`duplicate manifest file: ${rel}`)
    seen.add(rel)
    const sha = String(entry.sha256 || '').toUpperCase()
    if (!/^[0-9A-F]{64}$/.test(sha) || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error(`manifest file metadata invalid: ${rel}`)
    }
    return { path: rel, size: entry.size, sha256: sha }
  })
  return {
    ...manifest,
    package: { ...manifest.package },
    tarball: { ...manifest.tarball, sha256: tarballSha },
    files,
    manifestSha256: sha256(manifestBytes),
  }
}

export function computeReleaseSha256(manifest) {
  const fileLines = manifest.files
    .slice()
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
    .map((entry) => `${entry.path}\0${entry.size}\0${String(entry.sha256).toUpperCase()}`)
    .join('\n')
  const basis = `${manifest.package.name}\0${manifest.package.version}\n${String(manifest.tarball.sha256).toUpperCase()}\n${fileLines}\n`
  return sha256(Buffer.from(basis, 'utf8'))
}

function readBuildDir(buildDir) {
  const manifestPath = path.join(buildDir, 'manifest.json')
  const manifestBytes = fs.readFileSync(manifestPath)
  const manifest = validateManifest(JSON.parse(manifestBytes.toString('utf8')), manifestBytes)
  const tarballPath = path.join(buildDir, manifest.tarball.file)
  const tarballBytes = fs.readFileSync(tarballPath)
  if (tarballBytes.length !== manifest.tarball.size || sha256(tarballBytes) !== manifest.tarball.sha256) {
    throw Object.assign(new Error('build tarball SHA-256/size does not match manifest'), { code: 'BUILD_HASH_MISMATCH' })
  }
  const tarFiles = parseTarGz(tarballBytes)
  if (tarFiles.size !== manifest.files.length) {
    throw Object.assign(new Error(`tarball file count mismatch: tar=${tarFiles.size} manifest=${manifest.files.length}`), { code: 'BUILD_FILE_COUNT_MISMATCH' })
  }
  for (const entry of manifest.files) {
    const content = tarFiles.get(entry.path)
    if (!content) {
      throw Object.assign(new Error(`tarball missing manifest file: ${entry.path}`), { code: 'BUILD_FILE_MISSING' })
    }
    if (content.length !== entry.size || sha256(content) !== entry.sha256) {
      throw Object.assign(new Error(`tarball file hash mismatch: ${entry.path}`), { code: 'BUILD_FILE_HASH_MISMATCH' })
    }
  }
  return {
    buildDir: path.resolve(buildDir),
    manifest,
    manifestBytes,
    tarballBytes,
    tarballPath,
    tarFiles,
    releaseSha256: computeReleaseSha256(manifest),
  }
}

function listTreeFiles(rootDir) {
  const root = path.resolve(rootDir)
  const files = new Map()
  const walk = (dir, relDir) => {
    if (!fs.existsSync(dir)) return
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const abs = path.join(dir, entry.name)
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      const stat = fs.lstatSync(abs)
      if (stat.isSymbolicLink()) throw new Error(`release contains symlink: ${rel}`)
      if (stat.isDirectory()) walk(abs, rel)
      else if (stat.isFile()) files.set(rel, abs)
      else throw new Error(`release contains unsupported file: ${rel}`)
    }
  }
  walk(root, '')
  return files
}

export function verifyReleaseDir(releaseDir, expectedVersion = '') {
  const resolved = path.resolve(releaseDir)
  const manifestPath = path.join(resolved, 'manifest.json')
  const manifestBytes = fs.readFileSync(manifestPath)
  const manifest = validateManifest(JSON.parse(manifestBytes.toString('utf8')), manifestBytes, { allowLegacyNames: true })
  const version = manifest.package.version
  if (expectedVersion && version !== expectedVersion) {
    throw Object.assign(new Error(`release version mismatch: expected ${expectedVersion}, got ${version}`), { code: 'RELEASE_VERSION_MISMATCH' })
  }
  const releaseMetaPath = path.join(resolved, 'release.json')
  if (!fs.existsSync(releaseMetaPath)) {
    throw Object.assign(new Error(`release metadata missing: ${releaseMetaPath}`), { code: 'RELEASE_METADATA_MISSING' })
  }
  const releaseMeta = JSON.parse(fs.readFileSync(releaseMetaPath, 'utf8'))
  const releaseSha256 = computeReleaseSha256(manifest)
  if (releaseMeta.schemaVersion !== 1 || releaseMeta.version !== version) {
    throw Object.assign(new Error('release.json identity invalid'), { code: 'RELEASE_METADATA_INVALID' })
  }
  if (releaseMeta.previousVersion !== null && releaseMeta.previousVersion !== undefined && !VERSION_RE.test(String(releaseMeta.previousVersion))) {
    throw Object.assign(new Error('release.json previousVersion invalid'), { code: 'RELEASE_METADATA_INVALID' })
  }
  if (releaseMeta.releaseSha256 !== releaseSha256) {
    throw Object.assign(new Error('release SHA-256 metadata mismatch'), { code: 'RELEASE_HASH_MISMATCH' })
  }
  if (releaseMeta.manifest?.sha256 !== sha256(manifestBytes)) {
    throw Object.assign(new Error('release manifest SHA-256 mismatch'), { code: 'RELEASE_MANIFEST_HASH_MISMATCH' })
  }
  if (releaseMeta.tarball?.sha256 !== manifest.tarball.sha256 || releaseMeta.tarball?.size !== manifest.tarball.size) {
    throw Object.assign(new Error('release tarball metadata mismatch'), { code: 'RELEASE_TARBALL_METADATA_MISMATCH' })
  }
  const tarballPath = path.join(resolved, manifest.tarball.file)
  const tarballBytes = fs.readFileSync(tarballPath)
  if (tarballBytes.length !== manifest.tarball.size || sha256(tarballBytes) !== manifest.tarball.sha256) {
    throw Object.assign(new Error('release tarball SHA-256/size mismatch'), { code: 'RELEASE_TARBALL_HASH_MISMATCH' })
  }
  const packageDir = path.join(resolved, 'package')
  const diskFiles = listTreeFiles(packageDir)
  const manifestMap = new Map(manifest.files.map((entry) => [entry.path, entry]))
  if (diskFiles.size !== manifestMap.size) {
    throw Object.assign(new Error(`release package file count mismatch: disk=${diskFiles.size} manifest=${manifestMap.size}`), { code: 'RELEASE_FILE_COUNT_MISMATCH' })
  }
  const verifiedFiles = []
  for (const [rel, entry] of manifestMap) {
    const abs = diskFiles.get(rel)
    if (!abs) {
      throw Object.assign(new Error(`release package missing file: ${rel}`), { code: 'RELEASE_FILE_MISSING' })
    }
    const content = fs.readFileSync(abs)
    const actualSha = sha256(content)
    if (content.length !== entry.size || actualSha !== entry.sha256) {
      throw Object.assign(new Error(`release package file hash mismatch: ${rel}`), { code: 'RELEASE_FILE_HASH_MISMATCH' })
    }
    verifiedFiles.push({ path: rel, size: entry.size, sha256: actualSha })
  }
  for (const rel of diskFiles.keys()) {
    if (!manifestMap.has(rel)) {
      throw Object.assign(new Error(`release package has unexpected file: ${rel}`), { code: 'RELEASE_EXTRA_FILE' })
    }
  }
  return {
    releaseDir: resolved,
    manifest,
    releaseMeta,
    releaseSha256,
    manifestSha256: sha256(manifestBytes),
    verifiedFiles,
    fileCount: verifiedFiles.length,
  }
}

export function writeJsonAtomic(filePath, payload) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeFileSync(fd, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw err
  }
}

export function readCurrent(targetRoot) {
  const file = path.join(targetRoot, 'current')
  if (!fs.existsSync(file)) return null
  const payload = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!payload || typeof payload !== 'object' || !VERSION_RE.test(String(payload.version || ''))) {
    throw Object.assign(new Error('current pointer is invalid'), { code: 'CURRENT_POINTER_INVALID' })
  }
  return payload
}

function extractPackage(tarFiles, destinationDir) {
  fs.mkdirSync(destinationDir, { recursive: true })
  for (const [rel, content] of [...tarFiles.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
    const target = path.join(destinationDir, ...rel.split('/'))
    if (!isSameOrInside(destinationDir, target)) throw new Error(`extraction path escaped package/: ${rel}`)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
}

export function deployRelease({ buildDir, targetDir }) {
  assertSafeTarget(targetDir)
  const build = readBuildDir(buildDir)
  const version = build.manifest.package.version
  fs.mkdirSync(targetDir, { recursive: true })
  const releasesDir = path.join(targetDir, 'releases')
  fs.mkdirSync(releasesDir, { recursive: true })
  const releaseDir = path.join(releasesDir, version)
  if (fs.existsSync(releaseDir)) {
    throw Object.assign(new Error(`release version already exists: ${version}`), { code: 'RELEASE_VERSION_EXISTS' })
  }
  const previousCurrent = readCurrent(targetDir)
  let previousVersion = null
  if (previousCurrent) {
    previousVersion = previousCurrent.version
    const previousInfo = verifyReleaseDir(path.join(releasesDir, previousVersion), previousVersion)
    if (previousCurrent.releaseSha256 && previousCurrent.releaseSha256 !== previousInfo.releaseSha256) {
      throw Object.assign(new Error('current pointer SHA-256 does not match its release'), { code: 'CURRENT_HASH_MISMATCH' })
    }
  }

  const stagingDir = path.join(
    releasesDir,
    `.staging-${version}-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
  )
  let published = false
  try {
    fs.mkdirSync(stagingDir, { recursive: false })
    extractPackage(build.tarFiles, path.join(stagingDir, 'package'))
    fs.writeFileSync(path.join(stagingDir, build.manifest.tarball.file), build.tarballBytes)
    fs.writeFileSync(path.join(stagingDir, 'manifest.json'), build.manifestBytes)
    const releaseMeta = {
      schemaVersion: 1,
      version,
      previousVersion,
      deployedAt: new Date().toISOString(),
      manifest: { file: 'manifest.json', sha256: build.manifest.manifestSha256 },
      tarball: {
        file: build.manifest.tarball.file,
        size: build.manifest.tarball.size,
        sha256: build.manifest.tarball.sha256,
      },
      releaseSha256: build.releaseSha256,
      files: build.manifest.files.length,
    }
    writeJsonAtomic(path.join(stagingDir, 'release.json'), releaseMeta)
    verifyReleaseDir(stagingDir, version)
    fs.renameSync(stagingDir, releaseDir)
    published = true
    const verified = verifyReleaseDir(releaseDir, version)
    const currentPayload = {
      schemaVersion: 1,
      version,
      release: `releases/${version}`,
      releaseSha256: verified.releaseSha256,
      manifestSha256: verified.manifestSha256,
      tarballSha256: verified.manifest.tarball.sha256,
      previousVersion,
      activatedAt: new Date().toISOString(),
    }
    writeJsonAtomic(path.join(targetDir, 'current'), currentPayload)
    const current = readCurrent(targetDir)
    if (current.version !== version || current.releaseSha256 !== verified.releaseSha256) {
      throw Object.assign(new Error('current pointer did not switch atomically'), { code: 'CURRENT_SWITCH_FAILED' })
    }
    return {
      ok: true,
      action: 'deploy',
      version,
      previousVersion,
      target: path.resolve(targetDir),
      releaseDir: verified.releaseDir,
      current,
      releaseSha256: verified.releaseSha256,
      manifestSha256: verified.manifestSha256,
      tarballSha256: verified.manifest.tarball.sha256,
      files: verified.fileCount,
      verified: true,
    }
  } finally {
    if (!published) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }) } catch {}
    }
  }
}

function main() {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help) {
      console.log(usage())
      return
    }
    if (options.verifyBuild) {
      const build = readBuildDir(options.build)
      console.log(JSON.stringify({
        ok: true,
        action: 'verify-build',
        buildDir: build.buildDir,
        version: build.manifest.package.version,
        tarball: build.tarballPath,
        tarballSha256: build.manifest.tarball.sha256,
        releaseSha256: build.releaseSha256,
        files: build.manifest.files.length,
        verified: true,
      }, null, 2))
      return
    }
    console.log(JSON.stringify(deployRelease({ buildDir: options.build, targetDir: options.target }), null, 2))
  } catch (err) {
    console.error(JSON.stringify({
      ok: false,
      code: err?.code || 'DEPLOY_FAILED',
      error: String(err?.message ?? err),
    }, null, 2))
    process.exitCode = err?.code === 'USAGE' ? 2 : 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
