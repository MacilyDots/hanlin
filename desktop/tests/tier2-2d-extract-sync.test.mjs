// Tier 2 Stage 2D verification suite (0 real paid LLM calls — loopback mock gateway only):
//   1. Shadow comparison: Python hanlin_service/extract_sync.py vs Node core/extract/extract-sync.mjs
//      on identical temp fixtures (DSH + Dot + deterministic catalog + deterministic fake response)
//   2. User-Only deterministic signal gate (--skip-low-user-signal)
//   3. Two-step confirm, budget cap reservation, unknown usage -> governance.sqlite budgetState=unknown
//   4. Proposals land in governance.sqlite memory_proposals (Pending-only, never auto-promoted)
//   5. Pure Node CLI spawn (bin/hanlin-cli.mjs) via core/extract-sync.mjs (no Python spawn!)
//   6. Non-loopback gateway rejection (GATEWAY_DENIED) & schedule control parity
//   7. Dot isolation: Dot sessions never extracted or sent to model
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { Service } from '../core/service/service.mjs'
import * as nodeExtractSync from '../core/extract/extract-sync.mjs'
import { validateGatewayBase } from '../core/extract/gateway.mjs'
import { control as scheduleControl } from '../core/extract/periodic.mjs'
import { openGovernanceStore } from '../core/governance-store.mjs'
import { openMemoryStore } from '../core/memory-store.mjs'
import { ingestProposalQueue } from '../core/proposal-inbox.mjs'
import { modelGate, userGate } from '../core/policy.mjs'
import { resolveExtractSync, preview as bridgePreview, runConfirmed as bridgeRunConfirmed, mergeStagedPending } from '../core/extract-sync.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')
const cliEntry = path.join(repoRoot, 'bin', 'hanlin-cli.mjs')
const pyServiceRoot = process.env.HANLIN_PYTHON_ROOT || path.resolve(repoRoot, '..', 'python')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-tier2-2d-'))

const DETERMINISTIC_CATALOG = {
  data: [
    {
      id: 'deepseek/deepseek-flash',
      display_name: 'DeepSeek Flash',
      owned_by: 'deepseek',
      pricing: { prompt: '0.0000005', completion: '0.000002' },
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
      reasoning_levels: ['low', 'high'],
    },
    {
      id: 'deepseek/deepseek-v4-pro',
      display_name: 'DeepSeek V4 Pro',
      owned_by: 'deepseek',
      pricing: { prompt: '0.000001', completion: '0.000004' },
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
      reasoning_levels: ['low', 'high'],
    },
  ],
}

const VALID_CANDIDATE_QUOTE_HUMAN = '我确认验收通过：以后发布前必须先跑只读校验。'
const VALID_CANDIDATE_QUOTE_ASST = '好的，已将发布前先跑只读校验的步骤整理为可复用清单：1. 校验哈希；2. 执行冒烟。'
const VALID_MODEL_ANSWER = {
  candidates: [
    {
      category: 'constraint',
      summary: '发布前必须先跑只读校验。',
      sender: 'human',
      content_author: 'human',
      decision_maker: 'human',
      effective_time: null,
      current_status: 'current',
      project_id: 'proj-2d',
      project_evidence: { tag: 'm1', quote: '项目名称：proj-2d。' },
      origin: 'direct',
      evidence: [{ tag: 'm1', quote: VALID_CANDIDATE_QUOTE_HUMAN }],
      displayTitle: '发布前先跑只读校验',
      brief: '发布前必须先执行只读校验流程。',
      semanticCategory: '工程避坑',
      tags: ['发布', '校验'],
    },
  ],
}

function findPython() {
  const candidates = [
    path.join(pyServiceRoot, '.venv', 'Scripts', 'python.exe'),
    'python',
    'python3',
  ]
  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8', windowsHide: true })
      if (r.status === 0) return bin
    } catch {}
  }
  return null
}

function writeDshFixture(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8')
}

function writeDotFixture(filePath, conversationId) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify({
    conversation_id: conversationId,
    title: 'Dot Secret Fixture',
    messages: [
      { id: 'd1', role: 'user', content: 'DOT_SECRET_SHOULD_NEVER_BE_EXTRACTED_12345', timestamp: '2026-12-01T10:00:00Z' },
      { id: 'd2', role: 'assistant', content: 'DOT_ASSISTANT_SECRET_67890', timestamp: '2026-12-01T10:01:00Z' },
    ],
  }), 'utf8')
}

function buildTempEnv(label, { includeLowSignal = false, includeDot = true } = {}) {
  const root = path.join(tmpRoot, label)
  const dataRoot = path.join(root, 'service-data')
  const sourcesDir = path.join(root, 'sources')
  const workspaceDir = path.join(root, 'workspace')
  fs.mkdirSync(dataRoot, { recursive: true })
  fs.mkdirSync(sourcesDir, { recursive: true })
  fs.mkdirSync(workspaceDir, { recursive: true })

  const dshGood = path.join(sourcesDir, 'sess-good', 'session.v4.jsonl')
  writeDshFixture(dshGood, [
    { version: 4, id: 'sess-good', time: Date.parse('2026-12-01T09:00:00Z'), cwd: workspaceDir },
    {
      type: 'user/message', seq: 1, time: Date.parse('2026-12-01T09:01:00Z'),
      data: { id: 'msg-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `项目名称：proj-2d。${VALID_CANDIDATE_QUOTE_HUMAN}` }] },
    },
    {
      type: 'assistant/message', seq: 2, time: Date.parse('2026-12-01T09:02:00Z'),
      data: { message: { id: 'msg-2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: VALID_CANDIDATE_QUOTE_ASST }] } },
    },
  ])

  const sources = [
    {
      provider: 'dsh',
      source_id: 'dsh-main',
      project_id: 'proj-2d',
      conversation_id: 'sess-good',
      permission_scope: 'local',
      path: dshGood,
    },
  ]

  if (includeLowSignal) {
    const dshLow = path.join(sourcesDir, 'sess-low', 'session.v4.jsonl')
    writeDshFixture(dshLow, [
      { version: 4, id: 'sess-low', time: Date.parse('2026-12-01T10:00:00Z'), cwd: workspaceDir },
      {
        type: 'user/message', seq: 1, time: Date.parse('2026-12-01T10:01:00Z'),
        data: { id: 'lm-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '好的' }] },
      },
      {
        type: 'assistant/message', seq: 2, time: Date.parse('2026-12-01T10:02:00Z'),
        data: { message: { id: 'lm-2', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '我来给你展开写一段非常冗长的助手回复，'.repeat(30) }] } },
      },
      {
        type: 'user/message', seq: 3, time: Date.parse('2026-12-01T10:03:00Z'),
        data: { id: 'lm-3', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
      },
    ])
    sources.push({
      provider: 'dsh',
      source_id: 'dsh-low',
      project_id: 'proj-2d',
      conversation_id: 'sess-low',
      permission_scope: 'local',
      path: dshLow,
    })
  }

  if (includeDot) {
    const dotFile = path.join(sourcesDir, 'dot-secret.json')
    writeDotFixture(dotFile, 'dot-conv-1')
    sources.push({
      provider: 'dot',
      source_id: 'dot-main',
      project_id: 'proj-2d',
      conversation_id: 'dot-conv-1',
      permission_scope: 'local_audit',
      path: dotFile,
    })
  }

  const configPath = path.join(root, 'config.json')
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1,
    sources,
    extract_routes: { mode: 'two_tier' },
  }, null, 2), 'utf8')

  const libraryRoot = path.join(root, 'library')
  fs.mkdirSync(libraryRoot, { recursive: true })

  return { root, dataRoot, sourcesDir, configPath, libraryRoot }
}

function startMockGateway(handler) {
  return new Promise((resolve) => {
    const calls = []
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        let body = null
        if (rawBody) { try { body = JSON.parse(rawBody) } catch {} }
        calls.push({ method: req.method, url: req.url, body })
        if (req.method === 'GET' && req.url === '/v1/models') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(DETERMINISTIC_CATALOG))
          return
        }
        if (req.method === 'POST' && req.url === '/v1/chat/completions') {
          const out = handler(body, calls.length)
          res.writeHead(out.status ?? 200, {
            'content-type': 'application/json',
            'X-Magpie-Model': body?.model ?? '',
            'X-Magpie-Provider': 'deepseek',
            'X-Request-Id': `mock-req-${calls.length}`,
          })
          res.end(JSON.stringify(out.body))
          return
        }
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not found' }))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        url: `http://127.0.0.1:${addr.port}/v1`,
        calls,
        close: () => new Promise((r) => server.close(r)),
      })
    })
  })
}

const summary = {}

try {
  // 0. Loopback guard rejects remote gateway hosts
  assert.throws(() => validateGatewayBase('https://api.example.com/v1'), { code: 'GATEWAY_DENIED' })
  assert.equal(validateGatewayBase('http://127.0.0.1:3425/v1/'), 'http://127.0.0.1:3425/v1')
  summary.loopbackGuard = true

  // 1. Shadow comparison: Python extract_sync.py vs Node core/extract/extract-sync.mjs
  const pyBin = findPython()
  if (pyBin && fs.existsSync(pyServiceRoot)) {
    const pyEnv = buildTempEnv('shadow-py', { includeDot: true })
    const nodeEnv = buildTempEnv('shadow-node', { includeDot: true })

    // Init & run Node side
    const nodeSvc = new Service(nodeEnv.dataRoot, nodeEnv.configPath, 'proj-2d')
    nodeSvc.vault.initialize()
    const fixedTs = '2026-12-30T12:00:00+00:00'
    const nodePreview = await nodeExtractSync.preview(nodeSvc, {
      catalog: DETERMINISTIC_CATALOG,
      gatewayCheckedAt: fixedTs,
      routeMode: 'two_tier',
    })
    assert.equal(nodePreview.model_calls, 0)
    assert.equal(nodePreview.cost_usd, 0)
    assert.equal(nodePreview.discovery.dot_extraction_eligible, false)
    assert.equal(nodePreview.windowization.net_windows, 1)
    assert.equal(nodePreview.windows[0].provider, 'dsh')

    const mockResp = {
      id: 'resp-det-1',
      model: 'deepseek/deepseek-flash',
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(VALID_MODEL_ANSWER) } }],
      usage: { prompt_tokens: 400, completion_tokens: 120, total_tokens: 520 },
    }
    const nodeRun = await nodeExtractSync.run(nodeSvc, {
      planId: nodePreview.plan_id,
      confirm: true,
      maxUsd: 1.0,
      libraryRoot: nodeEnv.libraryRoot,
      transport: async (req) => {
        assert.ok(!JSON.stringify(req).includes('DOT_SECRET_SHOULD_NEVER_BE_EXTRACTED_12345'))
        return mockResp
      },
    })
    assert.equal(nodeRun.status, 'completed')
    assert.equal(nodeRun.summary.processed, 1)
    assert.equal(nodeRun.summary.pending_inserted, 1)
    assert.equal(nodeRun.cost_complete, true)

    // Init & run Python side on identical fixture
    const pyScript = [
      'import json, sys',
      `sys.path.insert(0, r"${pyServiceRoot}")`,
      'from hanlin_service.service import Service',
      'from hanlin_service import extract_sync',
      `svc = Service(r"${pyEnv.dataRoot}", r"${pyEnv.configPath}", "proj-2d")`,
      'svc.vault.initialize()',
      `catalog = json.loads(${JSON.stringify(JSON.stringify(DETERMINISTIC_CATALOG))})`,
      `mock_resp = json.loads(${JSON.stringify(JSON.stringify(mockResp))})`,
      `prev = extract_sync.preview(svc, catalog=catalog, gateway_checked_at="${fixedTs}", route_mode="two_tier")`,
      'run_res = extract_sync.run(svc, plan_id=prev["plan_id"], confirm=True, max_usd=1.0, library_root=None, transport=lambda _req: mock_resp)',
      'wm_file = svc.vault.root / "extract-watermarks.json"',
      'wm = json.loads(wm_file.read_text(encoding="utf-8"))["payload"]["entries"] if wm_file.exists() else {}',
      'print(json.dumps({"preview": prev, "run": run_res, "watermarks": wm}, ensure_ascii=False))',
    ].join('\n')
    const pyOut = spawnSync(pyBin, ['-c', pyScript], { encoding: 'utf8', windowsHide: true })
    assert.equal(pyOut.status, 0, `Python shadow failed: ${pyOut.stderr}\n${pyOut.stdout}`)
    const pyData = JSON.parse(pyOut.stdout.trim().split('\n').at(-1))
    const pyPrev = pyData.preview
    const pyRun = pyData.run

    // Compare preview window math, payload hashes, routing, estimates
    assert.equal(nodePreview.windowization.total_windows, pyPrev.windowization.total_windows)
    assert.equal(nodePreview.windowization.net_windows, pyPrev.windowization.net_windows)
    assert.equal(nodePreview.discovery.dot_extraction_eligible, pyPrev.discovery.dot_extraction_eligible)
    assert.deepEqual(nodePreview.discovery.authorized_provider_counts, pyPrev.discovery.authorized_provider_counts)
    assert.equal(nodePreview.windows.length, pyPrev.windows.length)
    assert.equal(nodePreview.windows[0].tier, pyPrev.windows[0].tier)
    assert.deepEqual(nodePreview.windows[0].routing_flags, pyPrev.windows[0].routing_flags)
    assert.equal(nodePreview.windows[0].payload_sha256, pyPrev.windows[0].payload_sha256)
    assert.equal(nodePreview.windows[0].input_bytes, pyPrev.windows[0].input_bytes)
    assert.equal(nodePreview.windows[0].input_tokens, pyPrev.windows[0].input_tokens)
    assert.equal(nodePreview.windows[0].output_tokens, pyPrev.windows[0].output_tokens)
    assert.equal(nodePreview.windows[0].total_tokens, pyPrev.windows[0].total_tokens)
    assert.equal(nodePreview.windows[0].estimated_usd, pyPrev.windows[0].estimated_usd)
    assert.equal(nodePreview.estimate.estimated_usd, pyPrev.estimate.estimated_usd)

    // Compare run receipt cost & summary & watermark progression
    assert.equal(nodeRun.actual_cost_usd, pyRun.actual_cost_usd)
    assert.equal(nodeRun.known_actual_cost_usd, pyRun.known_actual_cost_usd)
    assert.equal(nodeRun.reserved_cost_usd, pyRun.reserved_cost_usd)
    assert.equal(nodeRun.summary.processed, pyRun.summary.processed)
    assert.equal(nodeRun.summary.actual_model_calls, pyRun.summary.actual_model_calls)
    const nodeWm = nodeExtractSync.readWatermarks(nodeSvc).entries
    assert.deepEqual(Object.keys(nodeWm), Object.keys(pyData.watermarks))
    assert.equal(nodeWm['dsh:sess-good'].last_extracted_seq, pyData.watermarks['dsh:sess-good'].last_extracted_seq)

    // Notice Python's run called transport on the same window; Node's Pending writer populated staging memory.json
    const stagedMem = JSON.parse(fs.readFileSync(path.join(nodeEnv.libraryRoot, 'hanlin-data', 'memory.json'), 'utf8'))
    assert.equal(stagedMem.entries.length, 1)
    assert.equal(stagedMem.entries[0].status, 'candidate')
    assert.equal(stagedMem.entries[0].approval, 'Pending')
    assert.equal(stagedMem.entries[0].approvedBy, null)

    summary.shadowParity = {
      pythonCompared: true,
      payloadSha256Match: true,
      tokenEstimateMatch: true,
      costUsdMatch: true,
      watermarkMatch: true,
      dotExcluded: true,
    }
  } else {
    summary.shadowParity = { pythonCompared: false, reason: 'python unavailable' }
  }

  // 2. User-Only deterministic signal gate (--skip-low-user-signal)
  {
    const env = buildTempEnv('low-signal', { includeLowSignal: true, includeDot: true })
    const svc = new Service(env.dataRoot, env.configPath, 'proj-2d')
    svc.vault.initialize()
    const prev = await nodeExtractSync.preview(svc, {
      catalog: DETERMINISTIC_CATALOG,
      skipLowUserSignal: true,
    })
    assert.equal(prev.windowization.net_windows, 1)
    assert.equal(prev.windowization.low_user_signal_skipped_windows, 1)
    assert.equal(prev.windows[0].conversation_id, 'sess-good')
    assert.equal(prev.low_user_signal.skipped[0].conversation_id, 'sess-low')
    summary.lowUserSignalGate = true
  }

  // 3. Unknown usage -> cost_complete=false + governance.sqlite budget_state=unknown + failed window keeps watermark
  {
    const env = buildTempEnv('unknown-usage', { includeDot: false })
    const govDir = path.join(env.root, 'gov')
    fs.mkdirSync(govDir, { recursive: true })
    const memFile = path.join(govDir, 'memory.json')
    const store = openMemoryStore({ file: memFile, gate: userGate({ projectId: 'proj-2d' }) })
    try {
      const svc = new Service(env.dataRoot, env.configPath, 'proj-2d')
      svc.vault.initialize()
      const prev = await nodeExtractSync.preview(svc, {
        catalog: DETERMINISTIC_CATALOG,
        governanceStore: store.governanceStore,
      })
      // Case A: confirm=false rejected
      await assert.rejects(
        nodeExtractSync.run(svc, { planId: prev.plan_id, confirm: false }),
        { code: 'CONFIRMATION_REQUIRED' },
      )
      // Case B: budget too tight -> not_selected_budget (0 model calls)
      let modelCalls = 0
      const tightRun = await nodeExtractSync.run(svc, {
        planId: prev.plan_id,
        confirm: true,
        maxUsd: 0.00001,
        governanceStore: store.governanceStore,
        transport: async () => { modelCalls += 1; return {} },
      })
      assert.equal(modelCalls, 0)
      assert.equal(tightRun.summary.windows_over_limit, 1)
      assert.equal(tightRun.windows[0].status, 'not_selected_budget')

      // Case C: gateway returns malformed response with NO usage -> failed, watermark NOT advanced, budget=unknown
      const badRun = await nodeExtractSync.run(svc, {
        planId: prev.plan_id,
        confirm: true,
        maxUsd: 1.0,
        governanceStore: store.governanceStore,
        transport: async () => ({ choices: [{ finish_reason: 'stop', message: { content: 'not json' } }] }),
      })
      assert.equal(badRun.status, 'failed')
      assert.equal(badRun.cost_complete, false)
      assert.equal(badRun.actual_cost_usd, null)
      assert.equal(badRun.unknown_cost.length, 1)
      assert.equal(store.governanceStore.getBudgetState().status, 'unknown')
      assert.equal(nodeExtractSync.readWatermarks(svc).entries['dsh:sess-good'], undefined, 'failed window must NOT advance watermark')

      // Manual budget reconcile restores known status
      const rec = store.reconcileBudget({ confirm: true, resolvedUsd: 0.01, reason: 'manual check', gate: userGate() })
      assert.equal(rec.ok, true)
      assert.equal(store.governanceStore.getBudgetState().status, 'known')
    } finally {
      store.close()
    }
    summary.budgetAndUnknownUsage = true
  }

  // 4. Full end-to-end Node CLI spawn via core/extract-sync.mjs + loopback mock gateway -> governance.sqlite memory_proposals
  {
    const env = buildTempEnv('cli-e2e', { includeLowSignal: true, includeDot: true })
    const govDir = path.join(env.root, 'live-hanlin-data')
    fs.mkdirSync(govDir, { recursive: true })
    const liveMemFile = path.join(govDir, 'memory.json')
    const liveStore = openMemoryStore({ file: liveMemFile, gate: userGate({ projectId: 'proj-2d' }) })
    const mockGw = await startMockGateway(() => ({
      body: {
        id: 'gw-1',
        model: 'deepseek/deepseek-flash',
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(VALID_MODEL_ANSWER) } }],
        usage: { prompt_tokens: 300, completion_tokens: 80, total_tokens: 380 },
      },
    }))
    try {
      // Init vault via bin/hanlin-cli.mjs and assert 0 stderr bytes
      const initRun = spawnSync(
        process.execPath,
        ['--no-warnings=ExperimentalWarning', cliEntry, '--data-root', env.dataRoot, '--config', env.configPath, 'init'],
        { encoding: 'utf8', windowsHide: true },
      )
      assert.equal(initRun.status, 0, initRun.stderr)
      assert.equal(Buffer.byteLength(initRun.stderr || '', 'utf8'), 0)

      // Schedule status/pause/resume/tick via pure Node port
      const adminSvc = new Service(env.dataRoot, env.configPath, null)
      assert.equal(scheduleControl(adminSvc, 'status').paused, true)
      assert.equal(scheduleControl(adminSvc, 'tick').outcome, 'paused')
      assert.equal(scheduleControl(adminSvc, 'resume', 5).paused, false)
      const beforeTickSec = Math.floor(Date.now() / 1000)
      const tickRes = scheduleControl(adminSvc, 'tick')
      assert.equal(tickRes.outcome, 'ok')
      // Verify next_due_epoch includes jitter grace so exact 5-min triggers do not alternate-skip,
      // while immediate double-trigger is still cleanly rejected as not_due.
      assert.ok(
        tickRes.next_due_epoch <= beforeTickSec + 290 && tickRes.next_due_epoch >= beforeTickSec + 280,
        `expected next_due_epoch near started+285s, got delta=${tickRes.next_due_epoch - beforeTickSec}`,
      )
      assert.equal(scheduleControl(adminSvc, 'tick').outcome, 'not_due')
      assert.equal(scheduleControl(adminSvc, 'pause').paused, true)

      // Verify fallbackProjectId resolution: conversation scope outside memory_store.allowed_projects
      // must map to allowed_projects[0] instead of hiding proposals under the archive scope.
      const scopeCfgPath = path.join(env.root, 'scope-config.json')
      fs.writeFileSync(scopeCfgPath, JSON.stringify({
        memory_store: { allowed_projects: ['project-dsh', 'hanlin-service'] },
      }), 'utf8')
      assert.equal(
        nodeExtractSync.resolveFallbackProjectId({ project: 'hanlin-research', config: scopeCfgPath }),
        'project-dsh',
      )
      assert.equal(
        nodeExtractSync.resolveFallbackProjectId({ project: 'hanlin-service', config: scopeCfgPath }),
        'hanlin-service',
      )
      assert.equal(
        nodeExtractSync.resolveFallbackProjectId({ project: 'hanlin-research', config: scopeCfgPath }, 'hanlin-service'),
        'hanlin-service',
      )

      // Resolve core/extract-sync.mjs with DEFAULT bin/hanlin-cli.mjs (no python field!)
      const options = resolveExtractSync({
        extractSync: {
          enabled: true,
          dataRoot: env.dataRoot,
          config: env.configPath,
          libraryRoot: env.libraryRoot,
          project: 'proj-2d',
          gatewayUrl: mockGw.url,
          governanceDb: liveStore.dbPath,
          skipLowUserSignal: true,
          timeoutPreviewMs: 15_000,
          timeoutRunMs: 15_000,
        },
      })
      assert.equal(options.entry, cliEntry)
      assert.equal('python' in options, false, 'python spawn config must be eliminated')

      const prevRes = await bridgePreview(options, { providers: ['dsh'] })
      assert.equal(prevRes.result.model_calls, 0)
      assert.equal(prevRes.result.windowization.net_windows, 1)
      assert.equal(mockGw.calls.filter((c) => c.method === 'POST').length, 0, 'preview must make 0 LLM calls')

      const progressEvents = []
      const runRes = await bridgeRunConfirmed(
        options,
        { planId: prevRes.result.plan_id, confirm: true, maxUsd: 0.5 },
        {
          store: liveStore,
          modelGate,
          mergeStagedPending,
          governanceDb: liveStore.dbPath,
          fallbackProjectId: 'proj-2d',
          onProgress: (ev) => progressEvents.push(ev),
        },
      )
      assert.equal(runRes.result.status, 'completed')
      assert.ok(progressEvents.length >= 1, 'must stream window_progress events')
      assert.equal(mockGw.calls.filter((c) => c.method === 'POST').length, 1)
      assert.equal(runRes.merge.inserted, 1)

      // Proposal landed in governance.sqlite memory_proposals AND entry is strictly Pending (never auto-promoted)
      const proposals = liveStore.governanceStore.listProposals({ limit: 50 })
      assert.equal(proposals.length, 1)
      assert.equal(proposals[0].status, 'queued')
      const liveRows = liveStore.all()
      assert.equal(liveRows.length, 1)
      assert.equal(liveRows[0].status, 'candidate')
      assert.equal(liveRows[0].approval, 'Pending')
      assert.equal(liveRows[0].approvedBy, null)

      // Ingesting governance.sqlite proposal queue deduplicates cleanly without creating a 2nd memory
      const ingestRep = ingestProposalQueue({
        queueDir: null,
        store: liveStore,
        governanceStore: liveStore.governanceStore,
        modelGate,
        fallbackProjectId: 'proj-2d',
      })
      assert.equal(ingestRep.scanned, 1)
      assert.equal(ingestRep.duplicates, 1)
      assert.equal(liveStore.all().length, 1)
      assert.equal(liveStore.integrityCheck().ok, true)

      summary.cliE2e = {
        nodeOnlySpawn: true,
        scheduleControlOk: true,
        previewZeroModelCalls: true,
        progressEvents: progressEvents.length,
        mockGatewayCalls: 1,
        governanceProposalQueued: 1,
        pendingOnly: true,
      }
    } finally {
      liveStore.close()
      await mockGw.close()
    }
  }

  console.log(JSON.stringify({
    test: 'tier2-2d-extract-sync',
    status: 'PASS',
    summary,
  }, null, 2))
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
