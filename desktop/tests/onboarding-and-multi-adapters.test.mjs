import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createZipBuffer } from '../core/service/adapters/zip-reader.mjs'
import { registeredProviders, readGroups } from '../core/service/adapters/index.mjs'
import {
  classifyMemoryItem,
  detectModelGateways,
  discoverLocalAgents,
  discoverMemoryPlugins,
  runOnboarding,
} from '../core/service/onboarding.mjs'
import { Service } from '../core/service/service.mjs'
import { startStandaloneUi } from '../tools/hanlin-ui.mjs'

const HTTP_SCHEME = 'http'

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
    res.on('data', (chunk) => chunks.push(chunk))
    res.on('end', () => {
      const buffer = Buffer.concat(chunks)
      let json = null
      try { json = JSON.parse(buffer.toString('utf8')) } catch {}
      resolve({ status: res.statusCode, headers: res.headers, text: buffer.toString('utf8'), json })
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
  return { host, origin: `${HTTP_SCHEME}://${host}`, auth: { Host: host, Cookie: setCookie.split(';')[0] } }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-onboarding-'))
try {
  // 1. All 11 providers registered
  const providers = registeredProviders()
  for (const p of [
    'chatgpt_official', 'chatgpt_incremental', 'dot', 'dsh', 'antigravity', 'codex',
    'claude_code', 'gemini_cli', 'cline', 'claude_export', 'cursor',
  ]) {
    assert.ok(providers.includes(p), `Missing provider: ${p}`)
  }

  // Build fake home with all 5 new adapters
  const fakeHome = path.join(tmp, 'home')
  const workspace = path.join(tmp, 'workspace')
  fs.mkdirSync(workspace, { recursive: true })

  // Claude Code fixture (includes sidechain + duplicate uuid)
  const claudeDir = path.join(fakeHome, '.claude', 'projects', 'demo-proj')
  fs.mkdirSync(claudeDir, { recursive: true })
  const claudeFile = path.join(claudeDir, 'cc-session-1.jsonl')
  fs.writeFileSync(claudeFile, [
    JSON.stringify({
      type: 'user',
      sessionId: 'cc-session-1',
      uuid: 'u1',
      timestamp: '2026-12-01T01:00:00Z',
      message: { role: 'user', content: '我们决定采用 WangchaoProtocolV1 统一接口' },
    }),
    JSON.stringify({
      type: 'assistant',
      sessionId: 'cc-session-1',
      uuid: 'u1',
      timestamp: '2026-12-01T01:00:02Z',
      message: { role: 'assistant', content: '已确认重复 uuid 也不会冲突' },
    }),
    JSON.stringify({
      type: 'assistant',
      isSidechain: true,
      sessionId: 'cc-session-1',
      uuid: 'u-side',
      message: { role: 'assistant', content: 'sidechain should be ignored' },
    }),
  ].join('\n'), 'utf8')

  const ccGroups = [...readGroups({
    provider: 'claude_code',
    source_id: 'cc-1',
    path: claudeFile,
    conversation_id: 'cc-session-1',
    permission_scope: 'local_audit',
    project_id: 'demo-proj',
  })]
  assert.equal(ccGroups.length, 1)
  const ccRows = [...ccGroups[0][3]]
  assert.equal(ccRows.length, 2)
  assert.equal(ccRows[0].key, 'uuid:u1')
  assert.equal(ccRows[1].key, 'uuid:u1#line:2')

  // Gemini CLI fixture
  const geminiChats = path.join(fakeHome, '.gemini', 'tmp', 'proj1', 'chats')
  fs.mkdirSync(geminiChats, { recursive: true })
  const geminiFile = path.join(geminiChats, 'session-gem-1.json')
  fs.writeFileSync(geminiFile, JSON.stringify({
    sessionId: 'gem-1',
    summary: 'Gemini CLI test',
    messages: [
      { id: 'g1', type: 'user', content: '检查 SQLite FTS5 查询' },
      { id: 'g2', type: 'gemini', content: 'FTS5 查询正常可用' },
    ],
  }), 'utf8')

  const gemGroups = [...readGroups({
    provider: 'gemini_cli',
    source_id: 'gem-1',
    path: geminiFile,
    permission_scope: 'local_audit',
    project_id: 'demo-proj',
  })]
  assert.equal(gemGroups.length, 1)
  assert.equal([...gemGroups[0][3]].length, 2)

  // Cline fixture
  const clineTaskDir = path.join(fakeHome, '.config', 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'tasks', 'task-100')
  fs.mkdirSync(clineTaskDir, { recursive: true })
  const clineFile = path.join(clineTaskDir, 'api_conversation_history.json')
  fs.writeFileSync(clineFile, JSON.stringify([
    { role: 'user', content: '请检查 Cline 适配器', ts: 1733014800000 },
    { role: 'assistant', content: [{ type: 'text', text: 'Cline 适配器已就绪' }], ts: 1733014805000 },
  ]), 'utf8')

  const clineGroups = [...readGroups({
    provider: 'cline',
    source_id: 'cline-1',
    path: clineFile,
    conversation_id: 'task-100',
    permission_scope: 'local_audit',
    project_id: 'demo-proj',
  })]
  assert.equal(clineGroups.length, 1)
  assert.equal([...clineGroups[0][3]].length, 2)

  // Claude Export ZIP fixture
  const claudeExportZip = path.join(tmp, 'claude-export.zip')
  const zipBuf = createZipBuffer([{
    name: 'conversations.json',
    data: Buffer.from(JSON.stringify([{
      uuid: 'ce-conv-1',
      name: 'Claude Export Demo',
      chat_messages: [
        { uuid: 'm1', sender: 'human', text: '导出会话测试', created_at: '2026-12-01T02:00:00Z' },
        { uuid: 'm2', sender: 'assistant', text: '读取成功', created_at: '2026-12-01T02:00:05Z' },
      ],
    }]), 'utf8'),
  }])
  fs.writeFileSync(claudeExportZip, zipBuf)

  const ceGroups = [...readGroups({
    provider: 'claude_export',
    source_id: 'ce-1',
    path: claudeExportZip,
    permission_scope: 'local',
    project_id: 'demo-proj',
  })]
  assert.equal(ceGroups.length, 1)
  assert.equal([...ceGroups[0][3]].length, 2)

  // Cursor 0.45+ SQLite fixture (fullConversationHeadersOnly ordering)
  const cursorGlobal = path.join(fakeHome, '.config', 'Cursor', 'User', 'globalStorage')
  fs.mkdirSync(cursorGlobal, { recursive: true })
  const cursorDbPath = path.join(cursorGlobal, 'state.vscdb')
  const cdb = new DatabaseSync(cursorDbPath)
  cdb.exec('CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT)')
  const insertKv = cdb.prepare('INSERT INTO cursorDiskKV (key, value) VALUES (?, ?)')
  insertKv.run('composerData:cur-1', JSON.stringify({
    composerId: 'cur-1',
    name: 'Cursor 0.45+ Test',
    fullConversationHeadersOnly: [{ bubbleId: 'b2' }, { bubbleId: 'b1' }],
  }))
  insertKv.run('bubbleId:cur-1:b1', JSON.stringify({ bubbleId: 'b1', type: 2, text: '第二条助手回复' }))
  insertKv.run('bubbleId:cur-1:b2', JSON.stringify({ bubbleId: 'b2', type: 1, text: '第一条用户提问' }))
  cdb.close()

  const curGroups = [...readGroups({
    provider: 'cursor',
    source_id: 'cur-1',
    path: cursorDbPath,
    permission_scope: 'local_audit',
    project_id: 'demo-proj',
  })]
  assert.equal(curGroups.length, 1)
  const curRows = [...curGroups[0][3]]
  assert.equal(curRows.length, 2)
  assert.equal(curRows[0].content, '第一条用户提问')
  assert.equal(curRows[0].role, 'human')
  assert.equal(curRows[1].content, '第二条助手回复')
  assert.equal(curRows[1].role, 'assistant')

  // Memory plugin fixtures (plus auth file that MUST be ignored)
  const claudeMd = path.join(workspace, 'CLAUDE.md')
  fs.writeFileSync(claudeMd, [
    '# Rules',
    '- 严禁把明文密钥写入 config.json',
    '- 我们决定采用 WangchaoProtocolV1 统一接口',
    '- 一个完全独立的外部冷知识条目',
  ].join('\n'), 'utf8')
  const mnemonDir = path.join(fakeHome, '.mnemon')
  fs.mkdirSync(mnemonDir, { recursive: true })
  fs.writeFileSync(path.join(mnemonDir, 'memories.json'), JSON.stringify({
    entries: [{ title: 'Verdict', content: '复核结论：零模型检索已通过验收' }],
  }), 'utf8')
  fs.writeFileSync(path.join(mnemonDir, 'auth-token.json'), JSON.stringify({ token: 'MUST_NOT_READ' }), 'utf8')

  // Deterministic classification
  assert.deepEqual(classifyMemoryItem('Rule', '严禁明文落盘密钥'), { layer: 'M4', kind: 'Rule' })
  assert.deepEqual(classifyMemoryItem('Verdict', '复核结论：已通过'), { layer: 'M2', kind: 'Verdict' })
  assert.deepEqual(classifyMemoryItem('Arch', '我们决定采用 SQLite'), { layer: 'M2', kind: 'Decision' })
  assert.deepEqual(classifyMemoryItem('Idea', '怀疑是超时导致的'), { layer: 'M1', kind: 'Hypothesis' })
  assert.deepEqual(classifyMemoryItem('Note', '端口默认是 17891'), { layer: 'M1', kind: 'Fact' })

  // Discovery checks
  const fakeEnv = {
    OPENAI_BASE_URL: `${HTTP_SCHEME}://example.invalid/v1`,
    OPENAI_API_KEY: 'env-only',
  }
  const agents = discoverLocalAgents({
    home: fakeHome,
    env: fakeEnv,
    claudeExport: claudeExportZip,
  })
  const foundProviders = new Set(agents.map((a) => a.provider))
  assert.ok(foundProviders.has('claude_code'))
  assert.ok(foundProviders.has('gemini_cli'))
  assert.ok(foundProviders.has('cline'))
  assert.ok(foundProviders.has('claude_export'))
  assert.ok(foundProviders.has('cursor'))

  const plugins = discoverMemoryPlugins({ workspaces: [workspace], home: fakeHome, env: fakeEnv })
  assert.ok(plugins.some((p) => p.plugin === 'claude-md'))
  assert.ok(plugins.some((p) => p.plugin === 'mnemon'))
  assert.ok(!plugins.some((p) => p.path.toLowerCase().includes('auth-token')), 'Must skip auth/token files')

  // Gateway probe mock
  const gateways = await detectModelGateways({
    env: fakeEnv,
    probeFn: async (_host, port) => port === 3425,
  })
  assert.equal(gateways.length, 2)
  assert.equal(gateways[0].kind, 'magpie')
  assert.equal(gateways[1].kind, 'openai_compatible_env')
  assert.equal(gateways[1].api_key_env, 'OPENAI_API_KEY')

  // E2E runOnboarding (dryRun=false)
  const dataRoot = path.join(tmp, 'data-root')
  const cfgPath = path.join(dataRoot, 'config.json')
  const onboardRes = await runOnboarding({
    dataRoot,
    configPath: cfgPath,
    projectId: 'demo-proj',
    claudeExport: claudeExportZip,
    extraWorkspaces: [workspace],
    home: fakeHome,
    env: fakeEnv,
    probeFn: async (_host, port) => port === 3425,
  })
  assert.equal(onboardRes.ok, true)
  assert.equal(onboardRes.protocol, 'wangchao/v1')
  assert.ok(onboardRes.mcp_config?.mcpServers?.wangchao)
  assert.equal(onboardRes.model_setup?.mode, 'gateway')
  assert.equal(onboardRes.model_setup?.gateway?.kind, 'magpie')
  assert.ok(onboardRes.memory_import.imported >= 3)
  assert.ok(onboardRes.memory_import.traced >= 1, 'Expected at least 1 memory traced back to indexed conversation')
  assert.ok(onboardRes.memory_import.imported_unverified >= 1, 'Expected untraceable memory labeled imported_unverified')

  // Verify approved memory.json stays empty (imported memories go strictly to Pending queue)
  const memJson = JSON.parse(fs.readFileSync(path.join(dataRoot, 'memory', 'memory.json'), 'utf8'))
  assert.equal(memJson.version, 1)
  assert.equal(memJson.entries.length, 0)

  // Verify FTS5 search + trace_evidence work with zero model calls
  const svc = new Service(dataRoot, cfgPath, 'demo-proj', { requireStrict: false })
  const search = svc.call('search_messages', { query: 'WangchaoProtocolV1', limit: 5, include_preview: true })
  assert.ok(search.items.length >= 1)
  const traced = svc.call('trace_evidence', {
    provider: search.items[0].provider,
    conversation_id: search.items[0].conversation_id,
    node_key: search.items[0].node_key,
  })
  assert.equal(traced.original_text_verified, true)
  assert.ok(traced.message.content.includes('WangchaoProtocolV1'))

  // Verify onboarding HTTP endpoints in hanlin-ui.mjs
  const uiDataDir = path.join(tmp, 'ui-data')
  fs.mkdirSync(uiDataDir, { recursive: true })
  const uiConfig = path.join(tmp, 'ui-config.json')
  fs.writeFileSync(uiConfig, JSON.stringify({
    strict_scope: true,
    metrics: true,
    sources: [],
    memory_store: { path: path.join(uiDataDir, 'memory.json'), allowed_projects: ['demo-proj'] },
  }), 'utf8')
  const controller = await startStandaloneUi({
    port: 0,
    openBrowser: false,
    dataDir: uiDataDir,
    configPath: uiConfig,
    onboardingHome: fakeHome,
    onboardingEnv: fakeEnv,
    onboardingProbeFn: async (_host, port) => port === 3425,
    config: {
      extractSync: {
        dataRoot,
        configPath: cfgPath,
      },
    },
  })
  try {
    const session = await exchange(controller)

    const discResp = await httpRaw(controller.port, {
      pathname: `/api/standalone/onboarding/discover?workspace=${encodeURIComponent(workspace)}`,
      headers: session.auth,
    })
    assert.equal(discResp.status, 200)
    assert.equal(discResp.json.ok, true)
    assert.ok(discResp.json.discovered_agents.some((a) => a.provider === 'claude_code'))
    assert.equal(discResp.json.onboarding_state.project_id, 'demo-proj')

    const badOrigin = await httpRaw(controller.port, {
      method: 'POST',
      pathname: '/api/standalone/onboarding/apply',
      headers: { ...session.auth, Origin: `${HTTP_SCHEME}://evil.example` },
      body: { dryRun: true },
    })
    assert.equal(badOrigin.status, 403)

    const secretRejected = await httpRaw(controller.port, {
      method: 'POST',
      pathname: '/api/standalone/onboarding/apply',
      headers: { ...session.auth, Origin: session.origin },
      body: { dryRun: true, apiKey: 'sk-should-be-blocked' },
    })
    assert.equal(secretRejected.status, 400)
    assert.equal(secretRejected.json.code, 'SECRET_FORBIDDEN')

    const applyDry = await httpRaw(controller.port, {
      method: 'POST',
      pathname: '/api/standalone/onboarding/apply',
      headers: { ...session.auth, Origin: session.origin },
      body: {
        dryRun: true,
        projectId: 'demo-proj',
        selectedProviders: ['claude_code', 'cursor'],
        extraWorkspaces: [workspace],
      },
    })
    assert.equal(applyDry.status, 200)
    assert.equal(applyDry.json.ok, true)
    assert.equal(applyDry.json.dry_run, true)
    assert.deepEqual(applyDry.json.selected_agents.sort(), ['claude_code', 'cursor'])
    assert.ok(applyDry.json.planned_config.sources.length >= 2)
    assert.equal(applyDry.json.config_merge.mode, 'fresh')

    // 7b. Non-destructive merge protection when config.json already exists
    const existingRoot = path.join(tmp, 'existing-vault')
    fs.mkdirSync(existingRoot, { recursive: true })
    const existingCfgPath = path.join(existingRoot, 'config.json')
    const existingProposals = path.join(existingRoot, 'custom-proposals')
    const existingGovDb = path.join(existingRoot, 'governance.sqlite')
    const existingWorkspace = path.join(tmp, 'existing-ws')
    fs.mkdirSync(existingWorkspace, { recursive: true })
    const existingDoc = {
      strict_scope: true,
      metrics: true,
      memory_store: {
        path: existingGovDb,
        allowed_projects: ['project-dsh', 'hanlin-service'],
        proposal_queue_dir: existingProposals,
      },
      extract_routes: {
        mode: 'two_tier',
        simple: { id: 'deepseek/deepseek-flash', reasoning_effort: 'high' },
      },
      sources: [
        {
          provider: 'claude_code',
          source_id: 'keep-existing-claude',
          path: claudeFile,
          conversation_id: 'claude-sess-001',
          permission_scope: 'local_audit',
          project_id: 'hanlin-research',
        },
      ],
      discovery: [
        {
          provider: 'codex',
          source_id: 'codex-auto',
          project_id: 'hanlin-research',
          permission_scope: 'local_audit',
          enabled: false,
          include_subworkspaces: false,
          sessions_root: path.join(fakeHome, '.codex', 'sessions'),
          workspaces: [existingWorkspace],
          allowed_workspaces: [existingWorkspace],
        },
      ],
    }
    fs.writeFileSync(existingCfgPath, `${JSON.stringify(existingDoc, null, 2)}\n`, 'utf8')

    const mergedDry = await runOnboarding({
      dataRoot: existingRoot,
      configPath: existingCfgPath,
      extraWorkspaces: [workspace],
      selectedProviders: ['claude_code', 'cursor'],
      importMemories: false,
      skipGatewayProbe: true,
      dryRun: true,
      home: fakeHome,
      env: fakeEnv,
    })
    assert.equal(mergedDry.ok, true)
    assert.equal(mergedDry.project_id, 'project-dsh')
    assert.equal(mergedDry.config_merge.mode, 'merged')
    assert.equal(mergedDry.config_merge.added_sources, 1, 'duplicate claude_code source should be deduplicated, cursor added')
    assert.equal(mergedDry.planned_config.strict_scope, true)
    assert.equal(mergedDry.planned_config.memory_store.path, existingGovDb)
    assert.equal(mergedDry.planned_config.extract_routes.simple.id, 'deepseek/deepseek-flash')
    assert.equal(mergedDry.planned_config.discovery[0].enabled, false)
    assert.equal(mergedDry.planned_config.discovery[0].include_subworkspaces, false)

    const mergedReal = await runOnboarding({
      dataRoot: existingRoot,
      configPath: existingCfgPath,
      extraWorkspaces: [workspace],
      selectedProviders: ['claude_code', 'cursor'],
      importMemories: false,
      skipGatewayProbe: true,
      dryRun: false,
      home: fakeHome,
      env: fakeEnv,
    })
    assert.equal(mergedReal.ok, true)
    assert.equal(mergedReal.config_merge.mode, 'merged')
    assert.ok(mergedReal.config_merge.backup_file && fs.existsSync(mergedReal.config_merge.backup_file), 'must back up existing config.json')
    const writtenDoc = JSON.parse(fs.readFileSync(existingCfgPath, 'utf8'))
    assert.equal(writtenDoc.strict_scope, true)
    assert.equal(writtenDoc.memory_store.path, existingGovDb)
    assert.equal(writtenDoc.memory_store.proposal_queue_dir, existingProposals)
    assert.deepEqual(writtenDoc.memory_store.allowed_projects, ['project-dsh', 'hanlin-service'])
    assert.equal(writtenDoc.extract_routes.simple.id, 'deepseek/deepseek-flash')
    assert.equal(writtenDoc.sources.length, 2)
    assert.equal(writtenDoc.sources[0].source_id, 'keep-existing-claude')
    assert.equal(writtenDoc.discovery[0].enabled, false)
    assert.equal(writtenDoc.discovery[0].include_subworkspaces, false)
    assert.equal(fs.existsSync(existingGovDb), false, 'must not create dummy file over .sqlite path')
  } finally {
    await controller.close()
  }

  console.log('onboarding-and-multi-adapters.test.mjs: PASS')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
