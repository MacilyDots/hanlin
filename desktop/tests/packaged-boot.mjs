// 独立打包产物启动验证：解包安装目录并验证零 DSH 插件残留 + 独立 UI/CLI/MCP/核心模块全通。
// 用法：node tests/packaged-boot.mjs <已解包的 hanlin 目录>
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'

const installDir = process.argv[2]
if (!installDir) throw new Error('usage: node tests/packaged-boot.mjs <installed hanlin dir>')
const manifest = JSON.parse(fs.readFileSync(path.join(installDir, 'package.json'), 'utf8'))
assert.equal(manifest.name, 'hanlin')
assert.equal('dsh' in manifest, false, 'package.json must not declare dsh plugin metadata')
assert.equal('dsh' in (manifest.engines || {}), false, 'engines must not depend on dsh')
for (const banned of ['index.mjs', 'client.js', 'cordis.patch.yml']) {
  assert.equal(fs.existsSync(path.join(installDir, banned)), false, `DSH plugin file must be absent: ${banned}`)
}

const coreMod = await import(pathToFileURL(path.join(installDir, 'core', 'index.mjs')).href)
const bridgeMod = await import(pathToFileURL(path.join(installDir, 'core', 'bridge.mjs')).href)
const uiMod = await import(pathToFileURL(path.join(installDir, 'tools', 'hanlin-ui.mjs')).href)
assert.equal(typeof coreMod.openMemoryStore, 'function', 'core must export openMemoryStore')
assert.equal(typeof bridgeMod.createBridge, 'function', 'bridge must export createBridge')
assert.equal(typeof uiMod.startStandaloneUi, 'function', 'ui must export startStandaloneUi')

// Verify pure Node CLI & MCP entrypoints from unpacked package
const cliVer = spawnSync(
  process.execPath,
  ['--no-warnings=ExperimentalWarning', path.join(installDir, 'bin', 'hanlin-cli.mjs'), '--version'],
  { encoding: 'utf8', windowsHide: true },
)
assert.equal(cliVer.status, 0, cliVer.stderr)
assert.match(cliVer.stdout.trim(), /^hanlin-cli\s+/)

const mcpVer = spawnSync(
  process.execPath,
  ['--no-warnings=ExperimentalWarning', path.join(installDir, 'mcp', 'hanlin-mcp.mjs'), '--version'],
  { encoding: 'utf8', windowsHide: true },
)
assert.equal(mcpVer.status, 0, mcpVer.stderr)
assert.match(mcpVer.stdout.trim(), /^hanlin-mcp\s+/)

// Boot standalone HTTP review console from unpacked package
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-pack-'))
const dataDir = path.join(root, 'data')
const prefsFile = path.join(root, 'prefs.json')
const ctrl = await uiMod.startStandaloneUi({
  dataDir,
  prefsFile,
  projects: ['project-alpha'],
  port: 0,
  launchBrowser: false,
  exitProcess: false,
  startupMs: 30_000,
  graceMs: 200,
})
try {
  const bootRes = await fetch(ctrl.url, { redirect: 'manual' })
  assert.equal(bootRes.status, 200)
  const cookie = bootRes.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie, 'session cookie must be issued')

  const statusRes = await fetch(`${ctrl.origin}/api/status`, { headers: { cookie } })
  assert.equal(statusRes.status, 200)
  const statusJson = await statusRes.json()
  assert.equal(statusJson.ok, true)

  // Legacy /api/dsh-hanlin alias must be absent (404)
  const legacyRes = await fetch(`${ctrl.origin}/api/dsh-hanlin/status`, { headers: { cookie } })
  assert.equal(legacyRes.status, 404)

  const addRes = await fetch(`${ctrl.origin}/api/entry`, {
    method: 'POST',
    headers: { cookie, origin: ctrl.origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      confirm: true,
      layer: 'M2',
      kind: 'Fact',
      projectId: 'project-alpha',
      content: '独立打包产物冒烟：零 DSH 插件壳，纯独立启动通过。',
    }),
  })
  assert.equal(addRes.status, 200)
  const added = await addRes.json()
  assert.equal(added.ok, true)

  const checkupRes = await fetch(`${ctrl.origin}/api/checkup`, { headers: { cookie } })
  assert.equal(checkupRes.status, 200)
  assert.equal((await checkupRes.json()).ok, true)

  console.log(JSON.stringify({
    test: 'packaged-boot',
    status: 'PASS',
    package: `${manifest.name}@${manifest.version}`,
    standaloneUiBoot: true,
    cliBoot: true,
    mcpBoot: true,
    legacyAliasRemoved: true,
    zeroDshPluginShell: true,
  }, null, 2))
} finally {
  await ctrl.close()
  fs.rmSync(root, { recursive: true, force: true })
}
