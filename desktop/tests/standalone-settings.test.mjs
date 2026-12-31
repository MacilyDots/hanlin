import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startStandaloneUi } from '../tools/hanlin-ui.mjs'

const candidateRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const raw = (port, { method = 'GET', pathname = '/', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  const req = http.request({
    host: '127.0.0.1', port, method, path: pathname,
    headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers },
  }, (res) => {
    const chunks = []
    res.on('data', (chunk) => chunks.push(chunk))
    res.on('end', () => {
      const buffer = Buffer.concat(chunks)
      let json = null
      try { json = JSON.parse(buffer.toString('utf8')) } catch {}
      resolve({ status: res.statusCode, headers: res.headers, raw: buffer, text: buffer.toString('utf8'), json })
    })
  })
  req.on('error', reject)
  if (payload) req.write(payload)
  req.end()
})

const exchange = async (controller) => {
  const token = new URL(controller.url).searchParams.get('token')
  const host = `127.0.0.1:${controller.port}`
  const response = await raw(controller.port, { pathname: `/?token=${encodeURIComponent(token)}`, headers: { Host: host } })
  assert.equal(response.status, 200)
  const setCookie = response.headers['set-cookie']?.[0] ?? ''
  return { host, origin: `http://${host}`, cookie: setCookie.split(';')[0], auth: { Host: host, Cookie: setCookie.split(';')[0] } }
}

const modelCatalog = () => ({
  data: [
    {
      id: 'deepseek/deepseek-flash', display_name: 'DeepSeek Flash', owned_by: 'deepseek',
      pricing: { prompt: '0.00000015', completion: '0.0000006' },
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
    },
    {
      id: 'deepseek/deepseek-v4-pro', display_name: 'DeepSeek V4 Pro', owned_by: 'deepseek',
      pricing: { prompt: '0.00000066', completion: '0.00000198' },
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
    },
    {
      id: 'google/models/gemini-4-neon', display_name: 'Gemini 4 Neon', owned_by: 'google',
      pricing: { prompt: '0.000003', completion: '0.000015' },
      supported_reasoning_levels: [{ effort: 'low' }],
    },
    {
      id: 'other/complex-only', display_name: 'Complex Only', owned_by: 'other',
      pricing: { prompt: '0.000001', completion: '0.000004' },
      reasoning_levels: ['low'],
    },
    {
      id: 'bad/no-price', pricing: { prompt: '0', completion: '0' },
      supported_reasoning_levels: [{ effort: 'high' }],
    },
    {
      id: 'bad/no-effort', pricing: { prompt: '0.1', completion: '0.2' },
      supported_reasoning_levels: [],
    },
  ],
})

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-settings-'))
const workspaceRoot = path.join(root, 'workspace-root')
const workspaceAgent = path.join(workspaceRoot, 'Agent')
const workspaceResearch = path.join(root, 'workspace-research')
fs.mkdirSync(workspaceAgent, { recursive: true })
fs.mkdirSync(workspaceResearch, { recursive: true })
const configPath = path.join(root, 'config.json')
const prefsFile = path.join(root, 'prefs.json')
const configDocument = {
  strict_scope: true,
  metrics: true,
  sources: [],
  memory_store: { path: path.join(root, 'memory.json'), allowed_projects: ['project-settings'] },
  discovery: [
    {
      provider: 'dsh', source_id: 'dsh-auto', project_id: 'project-settings', permission_scope: 'local_audit',
      workspace: workspaceRoot, session_root: path.join(root, 'dsh-sessions'), keep_field: 'dsh-keep',
    },
    {
      provider: 'antigravity', source_id: 'ag-auto', project_id: 'project-settings', permission_scope: 'local_audit',
      workspaces: [workspaceRoot, workspaceResearch], brain_root: path.join(root, 'ag-brain'), keep_field: 'ag-keep',
    },
    {
      provider: 'antigravity', source_id: 'ag-cli-auto', project_id: 'project-settings', permission_scope: 'local_audit',
      allowed_workspaces: [workspaceRoot, workspaceResearch], brain_root: path.join(root, 'ag-cli-brain'),
    },
    {
      provider: 'codex', source_id: 'codex-auto', project_id: 'project-settings', permission_scope: 'local_audit',
      workspaces: [workspaceRoot], allowed_workspaces: [workspaceRoot], sessions_root: path.join(root, 'codex-sessions'),
    },
  ],
  extract_routes: {
    mode: 'two_tier',
    simple: { id: 'deepseek/deepseek-flash', reasoning_effort: 'high' },
    complex: { id: 'deepseek/deepseek-v4-pro', reasoning_effort: 'low' },
    hardest: { id: 'google/models/gemini-4-neon', reasoning_effort: 'low' },
  },
}

let controller
const schedulerSyncCalls = []
try {
  assert.equal(typeof startStandaloneUi, 'function')
  assert.equal(typeof crypto.createHash, 'function')
  fs.writeFileSync(configPath, `${JSON.stringify(configDocument, null, 2)}\n`)
  controller = await startStandaloneUi({
    dataDir: path.join(root, 'data'),
    projects: ['project-settings'],
    prefsFile,
    config: { extractSync: { enabled: true, config: configPath, dataRoot: path.join(root, 'data'), libraryRoot: path.join(root, 'lib') } },
    fetchModels: async () => modelCatalog(),
    syncPeriodicTask: async (payload) => {
      schedulerSyncCalls.push(payload)
      return { synced: true, supported: true, taskName: payload.taskName, intervalMinutes: payload.intervalMinutes }
    },
    launchBrowser: false,
    heartbeatMs: 60_000,
    graceMs: 60_000,
    startupMs: 60_000,
  })
  const session = await exchange(controller)
  const get = (pathname) => raw(controller.port, { pathname, headers: session.auth })
  const post = (pathname, body, headers = {}) => raw(controller.port, {
    method: 'POST', pathname, headers: { ...session.auth, Origin: session.origin, ...headers }, body,
  })

  const initial = await get('/api/standalone/settings')
  assert.equal(initial.status, 200)
  assert.equal(initial.json.ok, true)
  assert.equal(initial.json.typography.defaultView, 'stars')
  assert.equal(initial.json.discoverySources.length, 4)
  assert.equal(initial.json.discoverySources.find((row) => row.sourceId === 'ag-auto').enabled, true)
  assert.equal(initial.json.extractRoutes.mode, 'two_tier')
  assert.equal(initial.json.paused, false)
  assert.equal(initial.json.periodicScan.available, true)
  assert.equal(initial.json.periodicScan.enabled, false)
  assert.equal(initial.json.periodicScan.intervalMinutes, 30)
  assert.equal(initial.json.periodicScan.defaultIntervalMinutes, 30)

  assert.equal((await raw(controller.port, {
    method: 'POST', pathname: '/api/standalone/settings', headers: { Host: session.host, Origin: session.origin }, body: {},
  })).status, 401)
  assert.equal((await post('/api/standalone/settings', {}, { Origin: 'http://localhost:1' })).status, 403)

  const prefsUpdate = await post('/api/standalone/settings', {
    typography: { theme: 'system', size: '17', font: 'kaiti', customFont: 'LXGW WenKai', defaultView: 'spines' },
  })
  assert.equal(prefsUpdate.status, 200)
  assert.equal(prefsUpdate.json.typography.theme, 'system')
  assert.equal(prefsUpdate.json.typography.defaultView, 'spines')
  assert.equal(prefsUpdate.json.defaultView, 'spines')
  assert.equal(JSON.parse(fs.readFileSync(prefsFile, 'utf8')).typography.theme, 'system')
  const secret = await post('/api/standalone/settings', {
    typography: { theme: 'light' }, nested: { apiKey: 'must-not-store' },
  })
  assert.equal(secret.status, 400)
  assert.equal(secret.json.code, 'SECRET_FORBIDDEN')

  const backupsOf = () => fs.readdirSync(root).filter((name) => name.startsWith('config.json.bak-'))
  const beforeToggleBackups = backupsOf().length
  const disable = await post('/api/standalone/settings', {
    discovery: { provider: 'antigravity', sourceId: 'ag-auto', enabled: false },
  })
  assert.equal(disable.status, 200)
  const afterDisableDoc = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  assert.equal(afterDisableDoc.discovery.find((row) => row.source_id === 'ag-auto').enabled, false)
  assert.equal(afterDisableDoc.discovery.find((row) => row.source_id === 'ag-auto').keep_field, 'ag-keep')
  assert.equal(backupsOf().length, beforeToggleBackups + 1)
  assert.equal((await get('/api/standalone/settings')).json.discoverySources.find((row) => row.sourceId === 'ag-auto').enabled, false)
  assert.equal((await post('/api/standalone/settings', {
    discovery: { provider: 'antigravity', sourceId: 'ag-auto', enabled: true },
  })).status, 200)

  const periodicEnable = await post('/api/standalone/settings', {
    periodicScan: { enabled: true, intervalMinutes: 30 },
  })
  assert.equal(periodicEnable.status, 200)
  assert.equal(periodicEnable.json.periodicScan.enabled, true)
  assert.equal(periodicEnable.json.periodicScan.intervalMinutes, 30)
  assert.equal(periodicEnable.json.schedulerSync.synced, true)
  assert.equal(schedulerSyncCalls.length, 1)
  assert.equal(schedulerSyncCalls[0].enabled, true)
  assert.equal(schedulerSyncCalls[0].intervalMinutes, 30)

  const periodicInterval = await post('/api/standalone/settings', {
    periodicScan: { intervalMinutes: 60 },
  })
  assert.equal(periodicInterval.status, 200)
  assert.equal(periodicInterval.json.periodicScan.enabled, true)
  assert.equal(periodicInterval.json.periodicScan.intervalMinutes, 60)
  assert.equal(schedulerSyncCalls.length, 2)
  assert.equal(schedulerSyncCalls[1].intervalMinutes, 60)

  const periodicPause = await post('/api/standalone/settings', {
    periodicScan: { enabled: false },
  })
  assert.equal(periodicPause.status, 200)
  assert.equal(periodicPause.json.periodicScan.enabled, false)
  assert.equal(periodicPause.json.periodicScan.intervalMinutes, 60)
  assert.equal(schedulerSyncCalls.length, 3)
  assert.equal(schedulerSyncCalls[2].enabled, false)

  for (const badInterval of [0, -5, 1441, 1.5, 'abc']) {
    const rejected = await post('/api/standalone/settings', {
      periodicScan: { intervalMinutes: badInterval },
    })
    assert.equal(rejected.status, 400, JSON.stringify(badInterval))
    assert.equal(rejected.json.code, 'INVALID_PERIODIC_INTERVAL')
  }

  const widen = await post('/api/standalone/settings', {
    discovery: {
      provider: 'antigravity', sourceId: 'ag-auto',
      allowedWorkspaces: [workspaceRoot, workspaceAgent, workspaceResearch],
    },
  })
  assert.equal(widen.status, 200)
  assert.deepEqual(
    JSON.parse(fs.readFileSync(configPath, 'utf8')).discovery.find((row) => row.source_id === 'ag-auto').allowed_workspaces,
    [workspaceRoot, workspaceAgent, workspaceResearch],
  )
  for (const bad of [
    ['C:\\'],
    [os.homedir()],
    ['\\\\server\\share\\workspace'],
    [`${workspaceRoot}\\..\\Secret`],
    [`${workspaceRoot}\\.env`],
    [`${workspaceRoot}\\.credentials`],
    [workspaceRoot],
  ]) {
    const rejected = await post('/api/standalone/settings', {
      discovery: { provider: 'antigravity', sourceId: 'ag-auto', allowedWorkspaces: bad },
    })
    assert.equal(rejected.status, 400, JSON.stringify(bad))
    assert.ok(['INVALID_WORKSPACE', 'INVALID_WORKSPACES', 'BASE_WORKSPACE_EXCLUDED'].includes(rejected.json.code))
  }
  let junctionChecked = false
  const realWorkspace = path.join(root, 'real-workspace')
  const linkWorkspace = path.join(root, 'link-workspace')
  try {
    fs.mkdirSync(realWorkspace)
    fs.symlinkSync(realWorkspace, linkWorkspace, 'junction')
    junctionChecked = true
  } catch {}
  if (junctionChecked) {
    const linked = await post('/api/standalone/settings', {
      discovery: {
        provider: 'antigravity', sourceId: 'ag-auto',
        allowedWorkspaces: [workspaceRoot, workspaceAgent, workspaceResearch, linkWorkspace],
      },
    })
    assert.equal(linked.status, 400)
    assert.equal(linked.json.code, 'INVALID_WORKSPACE')
  }

  const models = await get('/api/standalone/models')
  assert.equal(models.status, 200)
  assert.equal(models.json.ok, true)
  assert.equal(models.json.count, 4)
  assert.ok(!models.json.models.some((model) => model.id.startsWith('bad/')))
  const flash = models.json.models.find((model) => model.id === 'deepseek/deepseek-flash')
  assert.equal(flash.inputPerMillion, 0.15)
  assert.equal(flash.outputPerMillion, 0.6)
  assert.ok(flash.eligibleTiers.includes('simple') && flash.eligibleTiers.includes('complex'))
  assert.equal(models.json.models.find((model) => model.id === 'other/complex-only').eligibleTiers.includes('simple'), false)

  const invalidModel = await post('/api/standalone/settings', {
    extractRoutes: {
      mode: 'three_tier',
      simple: { id: 'deepseek/not-installed', reasoningEffort: 'high' },
      complex: { id: 'deepseek/deepseek-v4-pro', reasoningEffort: 'low' },
      hardest: { id: 'google/models/gemini-4-neon', reasoningEffort: 'low' },
    },
  })
  assert.equal(invalidModel.status, 400)
  assert.equal(invalidModel.json.code, 'MODEL_UNAVAILABLE')
  const unsupportedEffort = await post('/api/standalone/settings', {
    extractRoutes: {
      mode: 'two_tier',
      simple: { id: 'other/complex-only', reasoningEffort: 'high' },
      complex: { id: 'deepseek/deepseek-v4-pro', reasoningEffort: 'low' },
      hardest: { id: 'google/models/gemini-4-neon', reasoningEffort: 'low' },
    },
  })
  assert.equal(unsupportedEffort.status, 400)
  assert.equal(unsupportedEffort.json.code, 'MODEL_UNAVAILABLE')
  assert.equal((await post('/api/standalone/settings', {
    extractRoutes: { mode: 'all_simple' },
  })).json.code, 'INVALID_ROUTE_MODE')

  const beforeRouteBackups = backupsOf().length
  const routeSaved = await post('/api/standalone/settings', {
    extractRoutes: {
      mode: 'three_tier',
      simple: { id: 'deepseek/deepseek-flash', reasoningEffort: 'high' },
      complex: { id: 'other/complex-only', reasoningEffort: 'low' },
      hardest: { id: 'google/models/gemini-4-neon', reasoningEffort: 'low' },
    },
  })
  assert.equal(routeSaved.status, 200)
  const routeDoc = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  assert.equal(routeDoc.extract_routes.mode, 'three_tier')
  assert.equal(routeDoc.extract_routes.complex.id, 'other/complex-only')
  assert.equal(routeDoc.extract_routes.hardest.reasoning_effort, 'low')
  assert.equal(backupsOf().length, beforeRouteBackups + 1)
  const twoTierSaved = await post('/api/standalone/settings', {
    extractRoutes: {
      mode: 'two_tier',
      simple: { id: 'deepseek/deepseek-flash', reasoningEffort: 'high' },
      complex: { id: 'deepseek/deepseek-v4-pro', reasoningEffort: 'low' },
      hardest: { id: 'google/models/gemini-4-neon', reasoningEffort: 'low' },
    },
  })
  assert.equal(twoTierSaved.status, 200)
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).extract_routes.mode, 'two_tier')

  for (const prefix of ['/api', '/api/dsh-hanlin']) {
    const pause = await post(`${prefix}/pause`, { confirm: true })
    assert.equal(pause.status, 404, `standalone mode must not mount ${prefix}/pause`)
    const resume = await post(`${prefix}/resume`, { confirm: true })
    assert.equal(resume.status, 404, `standalone mode must not mount ${prefix}/resume`)
  }
  assert.equal((await get('/api/dsh-hanlin/status')).status, 404, 'legacy /api/dsh-hanlin alias must be removed')
  assert.equal((await get('/api/standalone/settings')).json.paused, false)
  assert.equal(controller.state().paused, false)

  const jsDir = path.join(candidateRoot, 'assets', 'standalone', 'js')
  const cssDir = path.join(candidateRoot, 'assets', 'standalone', 'css')
  const jsSource = fs.readdirSync(jsDir).filter((f) => f.endsWith('.js')).sort()
    .map((f) => fs.readFileSync(path.join(jsDir, f), 'utf8')).join('\n')
  const css = fs.readdirSync(cssDir).filter((f) => f.endsWith('.css')).sort()
    .map((f) => fs.readFileSync(path.join(cssDir, f), 'utf8')).join('\n')
  for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML']) {
    assert.equal(jsSource.includes(banned), false, `standalone js must not use ${banned}`)
  }
  for (const token of [
    "getContext('2d')", '/api/standalone', "standaloneApi('/models')", "standaloneApi('/settings')",
    'hl-star-canvas', 'hl-spine-wall', 'hl-pending-banner', 'hl-scan-modal',
    'data-sync-sources', 'data-sync-free-preview', 'data-sync-confirm', 'data-sync-estimate',
    'VIEW_OPTIONS', "value: 'stars'", "value: 'spines'", "value: 'dossiers'", 'dataset: { view',
    'DSH', 'Antigravity 桌面', 'Antigravity CLI', 'Codex',
    '跟随系统', '默认主页视图', '扫描模型路由', '底层目录与引擎信息',
    '后台主动扫描', '扫描频率', '每 30 分钟（默认）', 'PERIODIC_INTERVAL_OPTIONS',
    "setProperty('--font-serif', stack)", "setProperty('--font-sans', uiStack)",
  ]) assert.ok(jsSource.includes(token), `standalone js must include ${token}`)
  for (const selector of [
    '.hl-star-canvas', '.hl-spine-wall', '.hl-spine', '.hl-pending-banner', '.hl-scan-modal',
    '.hl-settings-drawer', '.hl-source-row', '.hl-route-page', '.hl-scan-source-pill',
    '.hl-periodic-head-controls', '.hl-periodic-meta',
  ]) assert.ok(css.includes(selector), `standalone css must include ${selector}`)

  console.log(JSON.stringify({
    test: 'standalone-settings',
    status: 'PASS',
    typography: { themes: ['light', 'dark', 'system'], defaultView: true },
    discovery: { toggle: true, workspaceGuard: true, backupAndAtomicWrite: true, junctionRejected: junctionChecked },
    modelRoutes: { catalogGate: true, threeTierMode: true, twoTierMode: true, exactIds: true },
    hostPlaceholderRoutesUnmounted: true,
    frontendContracts: true,
  }, null, 2))
} finally {
  try { await controller?.close() } catch {}
  fs.rmSync(root, { recursive: true, force: true })
}
