import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { discoverMcpHosts, applyMcpConnect } from '../core/service/mcp-connect.mjs'
import { startStandaloneUi } from '../tools/hanlin-ui.mjs'

const httpRaw = (port, { method = 'GET', pathname = '/', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  const req = http.request({
    host: '127.0.0.1',
    port,
    method,
    path: pathname,
    headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers },
  }, (res) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => {
      const buf = Buffer.concat(chunks)
      let json = null
      try { json = JSON.parse(buf.toString('utf8')) } catch {}
      resolve({ status: res.statusCode, headers: res.headers, json, text: buf.toString('utf8') })
    })
  })
  req.on('error', reject)
  if (payload) req.write(payload)
  req.end()
})

const exchange = async (controller) => {
  const token = new URL(controller.url).searchParams.get('token')
  const host = `127.0.0.1:${controller.port}`
  const response = await httpRaw(controller.port, { pathname: `/?token=${encodeURIComponent(token)}`, headers: { Host: host } })
  assert.equal(response.status, 200)
  const setCookie = response.headers['set-cookie']?.[0] ?? ''
  return { host, origin: `http://${host}`, auth: { Host: host, Cookie: setCookie.split(';')[0] } }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-mcp-connect-'))
try {
  const fakeHome = path.join(tmp, 'home')
  const fakeAppData = path.join(fakeHome, 'AppData', 'Roaming')
  const fakeEnv = { APPDATA: fakeAppData }

  // 1. Seed Cursor (existing JSON with another server), Codex (existing TOML with comments + other table),
  //    Claude Code (dir exists, no config yet), Gemini CLI (malformed JSON -> must fail-closed).
  const cursorDir = path.join(fakeHome, '.cursor')
  const cursorCfg = path.join(cursorDir, 'mcp.json')
  fs.mkdirSync(cursorDir, { recursive: true })
  fs.writeFileSync(cursorCfg, JSON.stringify({
    keepTop: true,
    mcpServers: { otherServer: { command: 'node', args: ['other.js'] } },
  }, null, 2) + '\n', 'utf8')

  const codexDir = path.join(fakeHome, '.codex')
  const codexCfg = path.join(codexDir, 'config.toml')
  fs.mkdirSync(codexDir, { recursive: true })
  const initialToml = '# User comment must survive\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "python"\nargs = ["-m", "other"]\n'
  fs.writeFileSync(codexCfg, initialToml, 'utf8')

  fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true })

  const geminiDir = path.join(fakeHome, '.gemini')
  const geminiCfg = path.join(geminiDir, 'settings.json')
  fs.mkdirSync(geminiDir, { recursive: true })
  fs.writeFileSync(geminiCfg, '{ broken json', 'utf8')

  const hosts = discoverMcpHosts({ home: fakeHome, env: fakeEnv, platform: 'win32' })
  assert.equal(hosts.find((h) => h.id === 'cursor').status, 'ready')
  assert.equal(hosts.find((h) => h.id === 'codex').status, 'ready')
  assert.equal(hosts.find((h) => h.id === 'claude_code').status, 'ready')
  assert.equal(hosts.find((h) => h.id === 'windsurf').status, 'not_installed')

  const serverSpec = {
    command: 'C:\\Nodejs\\node.exe',
    args: ['C:\\workspace\\hanlin\\desktop\\bin\\hanlin-cli.mjs', '--data-root', 'C:\\data', '--config', 'C:\\data\\config.json', 'mcp'],
  }

  // 2. Dry-run preview must not modify disk
  const dry = applyMcpConnect({
    targetIds: ['cursor', 'codex', 'claude_code', 'gemini_cli', 'windsurf'],
    mcpServerSpec: serverSpec,
    dryRun: true,
    home: fakeHome,
    env: fakeEnv,
    platform: 'win32',
  })
  assert.equal(dry.ok, true)
  assert.equal(dry.dry_run, true)
  assert.equal(dry.results.find((r) => r.id === 'cursor').action, 'merge')
  assert.equal(dry.results.find((r) => r.id === 'codex').action, 'merge')
  assert.equal(dry.results.find((r) => r.id === 'claude_code').action, 'create')
  assert.equal(dry.results.find((r) => r.id === 'gemini_cli').action, 'error')
  assert.equal(dry.results.find((r) => r.id === 'windsurf').action, 'skip_not_installed')
  assert.equal(fs.existsSync(path.join(fakeHome, '.claude.json')), false)
  assert.equal(fs.readFileSync(codexCfg, 'utf8'), initialToml)

  // 3. Apply: backs up Cursor + Codex, creates Claude Code, refuses broken Gemini JSON
  const applied = applyMcpConnect({
    targetIds: ['cursor', 'codex', 'claude_code', 'gemini_cli'],
    mcpServerSpec: serverSpec,
    dryRun: false,
    home: fakeHome,
    env: fakeEnv,
    platform: 'win32',
  })
  assert.equal(applied.ok, true)
  const curRes = applied.results.find((r) => r.id === 'cursor')
  assert.ok(curRes.backup_file && fs.existsSync(curRes.backup_file))
  const curDoc = JSON.parse(fs.readFileSync(cursorCfg, 'utf8'))
  assert.equal(curDoc.keepTop, true)
  assert.deepEqual(curDoc.mcpServers.otherServer, { command: 'node', args: ['other.js'] })
  assert.deepEqual(curDoc.mcpServers.wangchao, serverSpec)

  const codexRes = applied.results.find((r) => r.id === 'codex')
  assert.ok(codexRes.backup_file && fs.existsSync(codexRes.backup_file))
  const codexText = fs.readFileSync(codexCfg, 'utf8')
  assert.ok(codexText.includes('# User comment must survive'))
  assert.ok(codexText.includes('[mcp_servers.other]'))
  assert.ok(codexText.includes('[mcp_servers.wangchao]'))
  assert.ok(codexText.includes('C:\\\\Nodejs\\\\node.exe'))

  const claudeDoc = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude.json'), 'utf8'))
  assert.deepEqual(claudeDoc.mcpServers.wangchao, serverSpec)
  assert.equal(fs.readFileSync(geminiCfg, 'utf8'), '{ broken json')

  // 4. Re-run without overwriteExisting skips already connected
  const rerun = applyMcpConnect({
    targetIds: ['cursor', 'codex'],
    mcpServerSpec: serverSpec,
    dryRun: false,
    overwriteExisting: false,
    home: fakeHome,
    env: fakeEnv,
    platform: 'win32',
  })
  assert.equal(rerun.results.find((r) => r.id === 'cursor').action, 'skip_connected')
  assert.equal(rerun.results.find((r) => r.id === 'codex').action, 'skip_connected')

  // 5. HTTP endpoints security & contract checks
  const uiDataDir = path.join(tmp, 'ui-data')
  const extractRoot = path.join(tmp, 'extract-root')
  fs.mkdirSync(uiDataDir, { recursive: true })
  fs.mkdirSync(extractRoot, { recursive: true })
  const extractCfg = path.join(extractRoot, 'config.json')
  fs.writeFileSync(extractCfg, JSON.stringify({ strict_scope: false, sources: [], discovery: [] }), 'utf8')

  const controller = await startStandaloneUi({
    launchBrowser: false,
    dataDir: uiDataDir,
    onboardingHome: fakeHome,
    onboardingEnv: fakeEnv,
    platform: 'win32',
    config: { extractSync: { dataRoot: extractRoot, config: extractCfg, project: 'demo-proj' } },
  })
  try {
    const session = await exchange(controller)
    const disc = await httpRaw(controller.port, {
      pathname: '/api/standalone/mcp-connect/discover',
      headers: session.auth,
    })
    assert.equal(disc.status, 200)
    assert.equal(disc.json.ok, true)
    assert.equal(disc.json.hosts.find((h) => h.id === 'cursor').already_connected, true)

    const badOrigin = await httpRaw(controller.port, {
      method: 'POST',
      pathname: '/api/standalone/mcp-connect/apply',
      headers: { ...session.auth, Origin: 'http://evil.example' },
      body: { targetIds: ['cursor'], dryRun: true },
    })
    assert.equal(badOrigin.status, 403)

    const secretBlocked = await httpRaw(controller.port, {
      method: 'POST',
      pathname: '/api/standalone/mcp-connect/apply',
      headers: { ...session.auth, Origin: session.origin },
      body: { targetIds: ['cursor'], dryRun: true, apiKey: 'sk-blocked' },
    })
    assert.equal(secretBlocked.status, 400)
    assert.equal(secretBlocked.json.code, 'SECRET_FORBIDDEN')

    const applyPreview = await httpRaw(controller.port, {
      method: 'POST',
      pathname: '/api/standalone/mcp-connect/apply',
      headers: { ...session.auth, Origin: session.origin },
      body: { targetIds: ['cursor', 'codex'], dryRun: true, overwriteExisting: true },
    })
    assert.equal(applyPreview.status, 200)
    assert.equal(applyPreview.json.ok, true)
    assert.equal(applyPreview.json.dry_run, true)
    assert.equal(applyPreview.json.results.find((r) => r.id === 'codex').action, 'update')
  } finally {
    await controller.close()
  }

  console.log('mcp-connect.test.mjs: PASS')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
