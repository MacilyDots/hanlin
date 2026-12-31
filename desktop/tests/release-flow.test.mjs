// P0-1 release build -> manifest SHA256 -> deploy -> atomic current -> rollback drill.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-p01-release-'))

function runNode(args, cwd = ROOT) {
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  })
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').toUpperCase()
}

function copyRepoForVersion(destination, version) {
  const skipTop = new Set(['.git', 'dist', 'data', 'worktrees', 'node_modules', 'tests'])
  fs.cpSync(ROOT, destination, {
    recursive: true,
    filter: (source) => {
      const rel = path.relative(ROOT, source)
      if (!rel) return true
      return !skipTop.has(rel.split(path.sep)[0])
    },
  })
  const pkgPath = path.join(destination, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  pkg.version = version
  fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
}

try {
  const buildV1 = path.join(tmp, 'build-v1')
  const buildV1Repeat = path.join(tmp, 'build-v1-repeat')
  const buildV2 = path.join(tmp, 'build-v2')
  const repoV2 = path.join(tmp, 'repo-v2')
  const target = path.join(tmp, 'release-target')

  const expectedV1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
  const built1 = runNode([path.join(ROOT, 'scripts', 'build-package.mjs'), '--out', buildV1])
  assert.equal(built1.status, 0, built1.stderr || built1.stdout)
  const manifest1 = JSON.parse(fs.readFileSync(path.join(buildV1, 'manifest.json'), 'utf8'))
  assert.equal(manifest1.package.name, 'hanlin')
  assert.equal(manifest1.package.version, expectedV1)
  const packagedPaths = new Set(manifest1.files.map((f) => f.path))
  for (const required of [
    'bin/hanlin-cli.mjs',
    'mcp/hanlin-mcp.mjs',
    'tools/hanlin-ui.mjs',
    'core/index.mjs',
    'assets/standalone/index.html',
    'assets/standalone/js/main.js',
    'assets/standalone/js/api.js',
    'assets/standalone/js/state.js',
    'assets/standalone/js/tokens.js',
    'assets/standalone/js/dom.js',
    'assets/standalone/js/star-map.js',
    'assets/standalone/js/spine-wall.js',
    'assets/standalone/js/dossier-view.js',
    'assets/standalone/js/settings.js',
    'assets/standalone/js/scan-wizard.js',
    'assets/standalone/js/primitives.js',
    'assets/standalone/js/command-palette.js',
    'assets/standalone/js/onboarding-wizard.js',
    'assets/standalone/fonts/noto-serif-sc-subset.woff2',
    'assets/standalone/css/tokens.css',
    'assets/standalone/css/layout.css',
    'assets/standalone/css/views.css',
    'assets/standalone/css/dialogs.css',
  ]) {
    assert.equal(packagedPaths.has(required), true, `manifest must include ${required}`)
  }
  for (const obsolete of [
    'index.mjs',
    'client.js',
    'cordis.patch.yml',
    'assets/standalone/shim.js',
    'assets/standalone/hanlin-theme.css',
    'assets/standalone/react.production.min.js',
    'assets/standalone/react-dom.production.min.js',
  ]) {
    assert.equal(packagedPaths.has(obsolete), false, `manifest must exclude ${obsolete}`)
  }

  const built1Repeat = runNode([path.join(ROOT, 'scripts', 'build-package.mjs'), '--out', buildV1Repeat])
  assert.equal(built1Repeat.status, 0, built1Repeat.stderr || built1Repeat.stdout)
  const verifiedBuilds = runNode([
    path.join(ROOT, 'scripts', 'verify-build.mjs'),
    buildV1,
    buildV1Repeat,
    '--self-test',
  ])
  assert.equal(verifiedBuilds.status, 0, verifiedBuilds.stderr || verifiedBuilds.stdout)
  const verifyReport = JSON.parse(verifiedBuilds.stdout)
  assert.equal(verifyReport.verdict, 'PASS')
  assert.equal(verifyReport.selfTest.tempDirCleaned, true)
  assert.equal(verifyReport.packagedBoot.status, 'PASS')
  assert.equal(verifyReport.packagedBoot.tempDirCleaned, true)

  const secondVersion = `${expectedV1}-p01-test2`
  copyRepoForVersion(repoV2, secondVersion)
  const built2 = runNode([path.join(repoV2, 'scripts', 'build-package.mjs'), '--out', buildV2], repoV2)
  assert.equal(built2.status, 0, built2.stderr || built2.stdout)
  const manifest2 = JSON.parse(fs.readFileSync(path.join(buildV2, 'manifest.json'), 'utf8'))
  assert.equal(manifest2.package.version, secondVersion)

  const deployed1 = runNode([
    path.join(ROOT, 'scripts', 'deploy-release.mjs'),
    '--build', buildV1,
    '--target', target,
  ])
  assert.equal(deployed1.status, 0, deployed1.stderr || deployed1.stdout)
  const deployInfo1 = JSON.parse(deployed1.stdout)
  assert.equal(deployInfo1.ok, true)
  assert.equal(deployInfo1.version, expectedV1)
  assert.equal(deployInfo1.current.version, expectedV1)
  assert.equal(fs.existsSync(path.join(target, 'releases', expectedV1, 'package', 'tools', 'hanlin-ui.mjs')), true)
  assert.equal(fs.existsSync(path.join(target, 'releases', expectedV1, 'package', 'index.mjs')), false)

  const deployed2 = runNode([
    path.join(ROOT, 'scripts', 'deploy-release.mjs'),
    '--build', buildV2,
    '--target', target,
  ])
  assert.equal(deployed2.status, 0, deployed2.stderr || deployed2.stdout)
  const deployInfo2 = JSON.parse(deployed2.stdout)
  assert.equal(deployInfo2.version, secondVersion)
  assert.equal(deployInfo2.previousVersion, expectedV1)
  assert.equal(deployInfo2.current.version, secondVersion)

  const rolledBack = runNode([
    path.join(ROOT, 'scripts', 'rollback-release.mjs'),
    '--target', target,
  ])
  assert.equal(rolledBack.status, 0, rolledBack.stderr || rolledBack.stdout)
  const rollbackInfo = JSON.parse(rolledBack.stdout)
  assert.equal(rollbackInfo.ok, true)
  assert.equal(rollbackInfo.fromVersion, secondVersion)
  assert.equal(rollbackInfo.toVersion, expectedV1)
  assert.equal(rollbackInfo.hashesMatch, true)
  assert.equal(rollbackInfo.restoredReleaseSha256, deployInfo1.releaseSha256)
  assert.equal(rollbackInfo.matchedFiles, rollbackInfo.totalFiles)
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'current'), 'utf8')).version, expectedV1)

  for (const entry of manifest1.files) {
    const filePath = path.join(target, 'releases', expectedV1, 'package', ...entry.path.split('/'))
    assert.equal(sha256File(filePath), entry.sha256.toUpperCase())
  }

  const refusedInsideRepo = runNode([
    path.join(ROOT, 'scripts', 'deploy-release.mjs'),
    '--build', buildV1,
    '--target', path.join(ROOT, 'tmp-release-inside-repo'),
  ])
  assert.notEqual(refusedInsideRepo.status, 0)
  assert.equal(JSON.parse(refusedInsideRepo.stderr).code, 'RELEASE_TARGET_INSIDE_SOURCE_REPO')
  assert.equal(fs.existsSync(path.join(ROOT, 'tmp-release-inside-repo')), false)

  console.log('release-flow: build/verify/deploy/rollback PASS')
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
}
