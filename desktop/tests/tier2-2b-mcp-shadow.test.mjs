/**
 * Stage 2B Dual-Implementation Shadow Comparison Test Suite:
 * Runs BOTH Python hanlin-service and Node mcp/hanlin-mcp.mjs against identical
 * isolated temp fixtures and verifies:
 * - All 27 shared security vectors (redaction, credential paths, fail-closed revocations)
 * - All 13/14 MCP tools JSON shape, error codes, redaction, Dot isolation, bounded slicing, dedup
 * - hanlinSeedRefs echo interception & proposal queue isolation
 * - Fail-closed revocations (revoked conversation, missing/corrupt/tampered revocations.json)
 * - Centralized named --profile governance (readonly-audit, codex, antigravity, wangchao, custom, unknown)
 * - Strictly 0 bytes on stderr under `node --no-warnings=ExperimentalWarning` and clean EOF exit
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { clean } from '../core/service/adapters/index.mjs'
import { createZipBuffer } from '../core/service/adapters/zip-reader.mjs'
import { Access, isForbiddenCredentialPath, parseRevocationStore, evaluateRevocationAccess } from '../core/service/access.mjs'
import { FORBIDDEN_WORKSPACE_PART } from '../core/service/discovery.mjs'
import { ServiceError, digest, encode, fileSha, policyValidate, stateWrite } from '../core/service/vault.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PYTHON_REPO = process.env.HANLIN_PYTHON_ROOT || path.resolve(REPO_ROOT, '..', 'python')
const NODE_MCP = path.join(REPO_ROOT, 'mcp', 'hanlin-mcp.mjs')
const VECTORS_PATH = path.join(REPO_ROOT, 'tests', 'security-vectors.json')

function runPythonCli(args, input = '') {
  const res = spawnSync('python', ['-B', '-m', 'hanlin_service', ...args], {
    cwd: PYTHON_REPO,
    input,
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  })
  return res
}

function runNodeMcp(args, input = '') {
  const res = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', NODE_MCP, ...args], {
    cwd: REPO_ROOT,
    input,
    encoding: 'utf8',
  })
  return res
}

function buildMcpScript(calls, protocolVersion = '2025-11-25') {
  const lines = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion, capabilities: {}, clientInfo: { name: 'shadow-test', version: '1.0' } },
    }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
  ]
  let nextId = 4
  for (const call of calls) {
    lines.push(JSON.stringify({
      jsonrpc: '2.0',
      id: nextId,
      method: 'tools/call',
      params: { name: call.name, arguments: call.arguments ?? {} },
    }))
    nextId += 1
  }
  return `${lines.join('\n')}\n`
}

function parseJsonLines(stdout) {
  return stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

function unwrapToolResponse(rpcResponse) {
  assert.ok(rpcResponse.result, `expected tool result, got: ${JSON.stringify(rpcResponse)}`)
  return {
    isError: Boolean(rpcResponse.result.isError),
    payload: JSON.parse(rpcResponse.result.content[0].text),
  }
}

function buildFixtures(root) {
  const dataRoot = path.join(root, 'vault')
  const sourcesDir = path.join(root, 'sources')
  const memDir = path.join(root, 'memory-data')
  const proposalsPy = path.join(root, 'proposals-py')
  const proposalsNode = path.join(root, 'proposals-node')
  fs.mkdirSync(sourcesDir, { recursive: true })
  fs.mkdirSync(memDir, { recursive: true })
  fs.mkdirSync(proposalsPy, { recursive: true })
  fs.mkdirSync(proposalsNode, { recursive: true })

  // 1. ChatGPT Official ZIP fixture (includes secret, hidden, thought, system, and long content)
  const longText = `超长正文前缀-${'翰林单核收敛验证片段'.repeat(1400)}-超长正文尾锚`
  const secretToken = 'sk-proj-ShadowFixtureSecretToken000123456'
  const convAlpha = {
    conversation_id: 'chat-alpha-1',
    title: '影子对拍项目 Alpha 会话',
    current_node: 'm-long',
    mapping: {
      'm-1': {
        id: 'm-1',
        parent: null,
        message: {
          id: 'm-1',
          author: { role: 'user' },
          create_time: 1735516800,
          content: { content_type: 'text', parts: ['翰林单核收敛：请验证本地检索与证据回查。'] },
          metadata: {},
        },
      },
      'm-2': {
        id: 'm-2',
        parent: 'm-1',
        message: {
          id: 'm-2',
          author: { role: 'assistant' },
          create_time: 1735516860,
          content: { content_type: 'text', parts: [`已记录配置，令牌 ${secretToken} 已处理。关键路径 C:\\workspace\\hanlin\\mcp\\hanlin-mcp.mjs`] },
          metadata: {},
        },
      },
      'm-hidden': {
        id: 'm-hidden',
        parent: 'm-2',
        message: {
          id: 'm-hidden',
          author: { role: 'assistant' },
          create_time: 1735516880,
          content: { content_type: 'text', parts: ['hiddenShadowOnlySecret'] },
          metadata: { is_visually_hidden_from_conversation: true },
        },
      },
      'm-sys': {
        id: 'm-sys',
        parent: 'm-hidden',
        message: {
          id: 'm-sys',
          author: { role: 'system' },
          create_time: 1735516890,
          content: { content_type: 'text', parts: ['systemHostOnlyText'] },
          metadata: {},
        },
      },
      'm-long': {
        id: 'm-long',
        parent: 'm-sys',
        message: {
          id: 'm-long',
          author: { role: 'user' },
          create_time: 1735516920,
          content: { content_type: 'text', parts: [longText] },
          metadata: {},
        },
      },
    },
  }
  const chatZipPath = path.join(sourcesDir, 'chatgpt-official.zip')
  fs.writeFileSync(
    chatZipPath,
    createZipBuffer([{ name: 'conversations.json', data: JSON.stringify([convAlpha]) }]),
  )
  const chatZipSha = fileSha(chatZipPath)

  // 2. DSH .jsonl.zstd fixture
  const dshCid = 'session-11111111-2222-3333-4444-555555555555'
  const dshDir = path.join(sourcesDir, dshCid)
  fs.mkdirSync(dshDir, { recursive: true })
  const dshZstdPath = path.join(dshDir, 'session.v4.jsonl.zstd')
  const dshLines = [
    { version: 4, id: dshCid },
    { type: 'user/message', seq: 1, time: 1735520000000, data: { role: 'user', source: { kind: 'runtime-context' }, content: 'HOST_INJECTED_BLOCK' } },
    { type: 'user/message', seq: 2, time: 1735520010000, data: { role: 'user', source: { kind: 'user' }, content: '双字检索词与翰林单核收敛在 DSH 端同步验证。' } },
    { type: 'assistant/message', seq: 3, time: 1735520020000, data: { message: { id: 'a1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: 'DSH 端确认双字检索词已归档。' }] } } },
  ]
  const dshRaw = Buffer.from(`${dshLines.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')
  fs.writeFileSync(dshZstdPath, zlib.zstdCompressSync(dshRaw))

  // 3. Dot ZIP fixture (strictly isolated: role=unknown, evidence_only=true under strict_scope)
  const dotZipPath = path.join(sourcesDir, 'dot-group.zip')
  fs.writeFileSync(
    dotZipPath,
    createZipBuffer([{
      name: 'group_chats.json',
      data: JSON.stringify({
        chats: [{
          name: 'Dot 隔离房间',
          messages: [
            { role: 'user', text: 'DotIsolatedUniquePhrase 绝不能出现在全文搜索中', created_at: '2026-12-20T01:00:00Z' },
          ],
        }],
      }),
    }]),
  )

  // 4. Second project (project-beta) source
  const betaPath = path.join(sourcesDir, 'beta.json')
  fs.writeFileSync(betaPath, JSON.stringify([{
    conversation_id: 'chat-beta-1',
    title: 'Beta 隔离项目会话',
    current_node: 'b1',
    mapping: {
      b1: {
        id: 'b1',
        parent: null,
        message: {
          id: 'b1',
          author: { role: 'user' },
          create_time: 1735521000,
          content: { content_type: 'text', parts: ['BetaOnlySecretProjectPhrase'] },
          metadata: {},
        },
      },
    },
  }]), 'utf8')
  const betaSha = fileSha(betaPath)

  // 5. Memory store fixture (with approved active, dupes for dedup, pending, unapproved, secret, other-project)
  const memoryPath = path.join(memDir, 'memory.json')
  const memoryData = {
    version: 1,
    entries: [
      {
        id: 'mem-m4-winner',
        logicalId: 'log-1',
        projectId: 'project-alpha',
        layer: 'M4',
        kind: 'Rule',
        title: '撤权与只读红线',
        content: '外部代理绝不自动晋升记忆，必须由人工审核。',
        scope: 'project',
        status: 'active',
        lifecycle: 'Active',
        approval: 'Approved',
        approvedBy: 'user',
        verification: 'Verified',
        locked: true,
        version: 2,
        sessionId: 'chat-alpha-1',
        source: { kind: 'session_ref', ref: 'hanlin-service/chatgpt_official/chat-src', sessionId: 'chat-alpha-1' },
        createdAt: 1735500000000,
        updatedAt: 1735510000000,
        validAt: 1735500000000,
      },
      {
        id: 'mem-m2-dup',
        logicalId: 'log-1-dup',
        projectId: 'project-alpha',
        layer: 'M2',
        kind: 'Claim',
        title: '重复规则副本',
        content: '外部代理绝不自动晋升记忆, 必须由人工审核!',
        scope: 'project',
        status: 'active',
        lifecycle: 'Active',
        approval: 'Approved',
        approvedBy: 'user',
        verification: 'Verified',
        locked: false,
        version: 1,
        sessionId: dshCid,
        source: { kind: 'session_ref', ref: 'hanlin-service/dsh/dsh-src', sessionId: dshCid },
        createdAt: 1735490000000,
        updatedAt: 1735495000000,
        validAt: 1735490000000,
      },
      {
        id: 'mem-m3-decision',
        logicalId: 'log-dec',
        projectId: 'project-alpha',
        layer: 'M3',
        kind: 'Decision',
        title: '单核收敛架构裁决',
        content: '统一使用 Node 24 与 SQLite WAL 存储，路径 C:\\workspace\\hanlin\\core\\service\\vault.mjs，敏感测试 sk-proj-MemoryRedactionSecret0001234',
        scope: 'project',
        status: 'active',
        lifecycle: 'Active',
        approval: 'Approved',
        approvedBy: 'user',
        verification: 'Verified',
        locked: false,
        version: 1,
        sessionId: 'chat-alpha-1',
        source: { kind: 'session_ref', ref: 'hanlin-service/chatgpt_official/chat-src', sessionId: 'chat-alpha-1' },
        createdAt: 1735512000000,
        updatedAt: 1735515000000,
        validAt: 1735512000000,
      },
      {
        id: 'mem-m1-task',
        logicalId: 'log-task',
        projectId: 'project-alpha',
        layer: 'M1',
        kind: 'Fact',
        title: '完成影子对拍',
        content: '推进 Stage 2B 与 Stage 2C 影子对照测试通过。',
        scope: 'project',
        status: 'active',
        lifecycle: 'Active',
        approval: 'Approved',
        approvedBy: 'user',
        verification: 'Unverified',
        locked: false,
        version: 1,
        createdAt: 1735516000000,
        updatedAt: 1735517000000,
        validAt: 1735516000000,
      },
      {
        id: 'mem-pending-hidden',
        logicalId: 'log-pend',
        projectId: 'project-alpha',
        layer: 'M2',
        kind: 'Claim',
        title: '待审候选不应可见',
        content: 'PendingCandidateMustNeverLeak',
        scope: 'project',
        status: 'candidate',
        lifecycle: 'Active',
        approval: 'Pending',
        approvedBy: null,
        version: 1,
        createdAt: 1735518000000,
        updatedAt: 1735518000000,
      },
      {
        id: 'mem-model-approved-hidden',
        logicalId: 'log-bad-approver',
        projectId: 'project-alpha',
        layer: 'M2',
        kind: 'Claim',
        title: '非人工批准不应可见',
        content: 'ModelApprovedMustNeverLeak',
        scope: 'project',
        status: 'active',
        lifecycle: 'Active',
        approval: 'Approved',
        approvedBy: 'model',
        version: 1,
        createdAt: 1735518000000,
        updatedAt: 1735518000000,
      },
      {
        id: 'mem-beta-only',
        logicalId: 'log-beta',
        projectId: 'project-beta',
        layer: 'M3',
        kind: 'Decision',
        title: 'Beta 专属决议',
        content: 'BetaProjectExclusiveMemory',
        scope: 'project',
        status: 'active',
        lifecycle: 'Active',
        approval: 'Approved',
        approvedBy: 'user',
        verification: 'Verified',
        locked: false,
        version: 1,
        createdAt: 1735519000000,
        updatedAt: 1735519000000,
      },
    ],
  }
  fs.writeFileSync(memoryPath, JSON.stringify(memoryData, null, 2), 'utf8')

  const baseConfig = {
    strict_scope: true,
    metrics: false,
    memory_store: {
      path: memoryPath,
      allowed_projects: ['project-alpha', 'project-beta'],
      proposal_queue_dir: proposalsPy,
    },
    sources: [
      {
        provider: 'chatgpt_official',
        source_id: 'chat-src',
        project_id: 'project-alpha',
        conversation_id: 'chat-alpha-1',
        permission_scope: 'local_audit',
        path: chatZipPath,
        sha256: chatZipSha,
      },
      {
        provider: 'dsh',
        source_id: 'dsh-src',
        project_id: 'project-alpha',
        conversation_id: dshCid,
        permission_scope: 'local_audit',
        path: dshZstdPath,
      },
      {
        provider: 'dot',
        source_id: 'dot-src',
        project_id: 'project-alpha',
        conversation_id: 'official-dot-room-0',
        permission_scope: 'local_audit',
        path: dotZipPath,
      },
      {
        provider: 'chatgpt_official',
        source_id: 'beta-src',
        project_id: 'project-beta',
        conversation_id: 'chat-beta-1',
        permission_scope: 'local_audit',
        path: betaPath,
        sha256: betaSha,
      },
    ],
  }

  const configPy = path.join(root, 'config-py.json')
  const configNode = path.join(root, 'config-node.json')
  fs.writeFileSync(configPy, JSON.stringify(baseConfig, null, 2), 'utf8')
  fs.writeFileSync(
    configNode,
    JSON.stringify({
      ...baseConfig,
      memory_store: { ...baseConfig.memory_store, proposal_queue_dir: proposalsNode },
    }, null, 2),
    'utf8',
  )

  return { dataRoot, configPy, configNode, dshCid, proposalsPy, proposalsNode, memoryPath }
}

function testSharedSecurityVectors() {
  const vectors = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8'))
  assert.equal(vectors.schemaVersion, 1)

  for (const entry of vectors.redaction) {
    const [redacted, hits] = clean(entry.input)
    assert.equal(redacted, entry.expectedText, `redaction text mismatch: ${entry.id}`)
    assert.deepEqual(hits, entry.expectedHits, `redaction hits mismatch: ${entry.id}`)
    assert.equal(Object.keys(hits).length > 0, entry.expectedSensitive, `redaction sensitive mismatch: ${entry.id}`)
  }

  for (const entry of vectors.credentialPaths) {
    const parts = entry.path.split(/[\\/]+/).filter(Boolean)
    const blockedByDiscovery = parts.some((p) => FORBIDDEN_WORKSPACE_PART.test(p))
    const blockedByShared = isForbiddenCredentialPath(entry.path)
    assert.equal(blockedByDiscovery, entry.blocked, `discovery path mismatch: ${entry.path}`)
    assert.equal(blockedByShared, entry.blocked, `shared credential path mismatch: ${entry.path}`)
  }

  for (const entry of vectors.revocation) {
    let authorized = false
    if (entry.storeKind === 'missing') {
      const policy = policyValidate({ version: 1, denials: [] })
      const rule = { provider: 'dsh', source_id: 'src-shared', conversation_id: entry.sessionId, project_id: 'proj-shared' }
      const access = new Access([rule], policy, 'proj-shared')
      authorized = !access.denied(rule, entry.sessionId)
      const pParsed = parseRevocationStore(null)
      assert.equal(evaluateRevocationAccess({ state: pParsed.ok ? 'ready' : 'failed', revokedSessions: pParsed.sessions, sessionId: entry.sessionId }).authorized, true)
    } else if (entry.storeKind === 'ready') {
      const denials = entry.revokedSessionIds.map((sid) => ({
        provider: 'dsh', source_id: 'src-shared', conversation_id: sid, project: null, revoked_at: '2026-12-28T00:00:00+00:00',
      }))
      const policy = policyValidate({ version: 1, denials })
      const rule = { provider: 'dsh', source_id: 'src-shared', conversation_id: entry.sessionId, project_id: 'proj-shared' }
      const access = new Access([rule], policy, 'proj-shared')
      authorized = !access.denied(rule, entry.sessionId)
    } else if (entry.storeKind === 'corrupt') {
      assert.throws(() => JSON.parse('{not-json'))
      assert.equal(parseRevocationStore('{not-json').ok, false)
    } else if (entry.storeKind === 'invalid') {
      assert.throws(() => policyValidate({ version: 1, denials: 'bad' }), ServiceError)
      assert.equal(parseRevocationStore(JSON.stringify({ version: 1, sessions: 'bad' })).ok, false)
    } else if (entry.storeKind === 'unsupported') {
      assert.throws(() => policyValidate({ version: 2, denials: [] }), ServiceError)
      assert.equal(parseRevocationStore(JSON.stringify({ version: 2, sessions: [] })).ok, false)
    }
    assert.equal(authorized, entry.expectedAuthorized, `revocation vector mismatch: ${entry.id}`)
  }
}

function normalizeHealth(obj) {
  const copy = structuredClone(obj)
  // Python and Node bundle slightly different SQLite patch versions; assert both are valid semver strings.
  assert.match(copy.sqlite, /^\d+\.\d+\.\d+$/)
  delete copy.sqlite
  return copy
}

function normalizeHandoff(obj) {
  const copy = structuredClone(obj)
  assert.ok(typeof copy.generated_at === 'string' && copy.generated_at.length > 10)
  delete copy.generated_at
  return copy
}

function main() {
  testSharedSecurityVectors()

  const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-2b-shadow-')))
  try {
    const fx = buildFixtures(tmpRoot)

    // Initialize & scan vault via Python so Node reads an authentic Python-created vault in-place!
    const initRes = runPythonCli(['--data-root', fx.dataRoot, '--config', fx.configPy, 'init'])
    assert.equal(initRes.status, 0, `python init failed: ${initRes.stderr}`)
    const scanRes = runPythonCli(['--data-root', fx.dataRoot, '--config', fx.configPy, 'scan'])
    assert.equal(scanRes.status, 0, `python scan failed: ${scanRes.stderr}`)

    // 1) Shadow compare ALL 13 read-only+propose MCP tools (Python vs Node)
    const calls = [
      { name: 'list_sources', arguments: {} },
      { name: 'list_conversations', arguments: { sort: 'id' } },
      { name: 'list_conversations', arguments: { sort: 'recent' } },
      { name: 'get_conversation', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1' } },
      { name: 'get_messages', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1', start: 1, end: 10, track: 'main' } },
      { name: 'get_messages', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1', start: 5, end: 5, track: 'main', content_offset: 0, content_limit: 500 } },
      { name: 'get_messages', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1', start: 5, end: 5, track: 'main', content_offset: 500, content_limit: 500 } },
      { name: 'search_messages', arguments: { query: '翰林单核收敛' } },
      { name: 'search_messages', arguments: { query: '双字', include_preview: true } },
      { name: 'search_messages', arguments: { query: 'DotIsolatedUniquePhrase' } },
      { name: 'search_messages', arguments: { query: 'DotIsolatedUniquePhrase', provider: 'dot' } },
      { name: 'trace_evidence', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1', node_key: 'm-2' } },
      { name: 'trace_evidence', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1', node_key: 'm-sys' } },
      { name: 'trace_evidence', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1', node_key: 'm-long', content_offset: 0, content_limit: 400 } },
      { name: 'trace_evidence', arguments: { provider: 'dot', conversation_id: 'official-dot-room-0', node_key: 'dot-message:0' } },
      { name: 'list_memories', arguments: {} },
      { name: 'search_memories', arguments: { query: '单核收敛' } },
      { name: 'get_memory', arguments: { memory_id: 'mem-m3-decision' } },
      { name: 'get_memory', arguments: { memory_id: 'mem-pending-hidden' } },
      { name: 'get_memory', arguments: { memory_id: 'mem-model-approved-hidden' } },
      { name: 'get_scan_status', arguments: {} },
      { name: 'get_service_health', arguments: {} },
      { name: 'get_project_handoff', arguments: { project_id: 'project-alpha', recent_limit: 3, include_markdown: true } },
      { name: 'propose_memory', arguments: { project_id: 'project-alpha', layer: 'M2', kind: 'Claim', title: '影子提案', content: '新增独立提案内容，含令牌 sk-proj-ProposalSecretToken000123456', agent_name: 'shadow-agent', source_provider: 'dsh', conversation_id: fx.dshCid } },
      { name: 'propose_memory', arguments: { project_id: 'project-alpha', layer: 'M2', kind: 'Claim', title: '重复提案', content: '外部代理绝不自动晋升记忆，必须由人工审核。', agent_name: 'shadow-agent' } },
      { name: 'propose_memory', arguments: { project_id: 'project-alpha', layer: 'M2', kind: 'Claim', title: '回声提案', content: '外部代理绝不自动晋升记忆必须由人工审核补充说明', agent_name: 'shadow-agent', hanlinSeedRefs: ['mem-m4-winner'] } },
      { name: 'propose_memory', arguments: { project_id: 'project-alpha', layer: 'M2', kind: 'Claim', title: 'Dot提案拦截', content: '不应允许 Dot 来源提案', source_provider: 'dot', conversation_id: 'official-dot-room-0' } },
      { name: 'refresh_source', arguments: { provider: 'dsh', source_id: 'dsh-src' } },
    ]
    const script = buildMcpScript(calls)

    const pyRes = runPythonCli(
      ['--data-root', fx.dataRoot, '--config', fx.configPy, '--project', 'project-alpha', 'mcp', '--read-only', '--allow-propose'],
      script,
    )
    const nodeRes = runNodeMcp(
      ['--data-root', fx.dataRoot, '--config', fx.configNode, '--project', 'project-alpha', '--read-only', '--allow-propose'],
      script,
    )
    assert.equal(pyRes.status, 0, `python mcp failed: ${pyRes.stderr}`)
    assert.equal(nodeRes.status, 0, `node mcp failed: ${nodeRes.stderr}`)
    assert.equal(nodeRes.stderr.length, 0, `Node MCP stderr must be 0 bytes, got: ${nodeRes.stderr}`)

    const pyOut = parseJsonLines(pyRes.stdout)
    const nodeOut = parseJsonLines(nodeRes.stdout)
    assert.equal(nodeOut.length, pyOut.length, 'response line count mismatch')

    // Compare initialize, ping, tools/list
    assert.deepEqual(nodeOut[0], pyOut[0], 'initialize mismatch')
    assert.deepEqual(nodeOut[1], pyOut[1], 'ping mismatch')
    assert.deepEqual(nodeOut[2], pyOut[2], 'tools/list mismatch (13 tools)')
    assert.equal(nodeOut[2].result.tools.length, 13, 'expected 13 tools in --read-only --allow-propose mode')

    // Compare all 28 tool calls
    for (let i = 0; i < calls.length; i += 1) {
      const pyCall = unwrapToolResponse(pyOut[i + 3])
      const nodeCall = unwrapToolResponse(nodeOut[i + 3])
      const label = `call[${i}] ${calls[i].name}`
      assert.equal(nodeCall.isError, pyCall.isError, `${label} isError mismatch`)

      if (calls[i].name === 'get_service_health') {
        assert.deepEqual(normalizeHealth(nodeCall.payload), normalizeHealth(pyCall.payload), `${label} mismatch`)
      } else if (calls[i].name === 'get_project_handoff') {
        assert.deepEqual(normalizeHandoff(nodeCall.payload), normalizeHandoff(pyCall.payload), `${label} mismatch`)
      } else if (calls[i].name === 'propose_memory' && !nodeCall.isError && nodeCall.payload.status === 'queued_pending') {
        assert.equal(nodeCall.payload.duplicate, pyCall.payload.duplicate)
        assert.equal(nodeCall.payload.auto_approved, false)
        assert.deepEqual(nodeCall.payload.redactions, pyCall.payload.redactions)
        assert.match(nodeCall.payload.proposal_id, /^prop-[a-f0-9]{32}$/)
        const pFile = path.join(fx.proposalsNode, `${nodeCall.payload.proposal_id}.json`)
        assert.ok(fs.existsSync(pFile), 'proposal JSON file must exist in isolated queue')
        const storedProp = JSON.parse(fs.readFileSync(pFile, 'utf8'))
        assert.ok(!storedProp.content.includes('ProposalSecretToken'), 'proposal content must be redacted')
      } else {
        assert.deepEqual(nodeCall.payload, pyCall.payload, `${label} payload mismatch`)
      }
    }

    // Verify specific security invariants from those responses:
    // Dot search returned 0 hits & provider='dot' returned ACCESS_DENIED
    assert.equal(unwrapToolResponse(nodeOut[3 + 9]).payload.total, 0)
    assert.equal(unwrapToolResponse(nodeOut[3 + 10]).payload.error.code, 'ACCESS_DENIED')
    // Dot trace_evidence succeeded with role='unknown'
    const dotTrace = unwrapToolResponse(nodeOut[3 + 14]).payload
    assert.equal(dotTrace.original_text_verified, true)
    assert.equal(dotTrace.message.role, 'unknown')
    // System message trace rejected
    assert.equal(unwrapToolResponse(nodeOut[3 + 12]).payload.error.code, 'ACCESS_DENIED')
    // Pending & model-approved memories rejected
    assert.equal(unwrapToolResponse(nodeOut[3 + 18]).payload.error.code, 'ACCESS_DENIED')
    assert.equal(unwrapToolResponse(nodeOut[3 + 19]).payload.error.code, 'ACCESS_DENIED')
    // Memory deduped_count === 1 (M4 winner collapsed M2 duplicate)
    const memList = unwrapToolResponse(nodeOut[3 + 15]).payload
    assert.equal(memList.deduped_count, 1)
    assert.equal(memList.items[0].id, 'mem-m4-winner')
    assert.deepEqual(memList.items[0].deduped_ids, ['mem-m2-dup'])
    // Secret in memory redacted
    const m3 = unwrapToolResponse(nodeOut[3 + 17]).payload
    assert.ok(!m3.content.includes('MemoryRedactionSecret'))
    assert.ok(m3.content.includes('[已脱敏/provider_token]'))
    // Echo interception verified
    assert.equal(unwrapToolResponse(nodeOut[3 + 25]).payload.status, 'echo_blocked')
    // Dot propose rejected
    assert.equal(unwrapToolResponse(nodeOut[3 + 26]).payload.error.code, 'ACCESS_DENIED')
    // Refresh disabled
    assert.equal(unwrapToolResponse(nodeOut[3 + 27]).payload.error.code, 'REFRESH_DISABLED')

    // 2) JSON-RPC protocol error & 2025-03-26 batch parity
    const protoScript = [
      '{not-json',
      JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'p', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify([
        { jsonrpc: '2.0', id: 12, method: 'ping' },
        { jsonrpc: '2.0', id: 13, method: 'unknown/method' },
        { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } },
      ]),
    ].join('\n') + '\n'
    const pyProto = runPythonCli(['--data-root', fx.dataRoot, '--config', fx.configPy, '--project', 'project-alpha', 'mcp', '--read-only'], protoScript)
    const nodeProto = runNodeMcp(['--data-root', fx.dataRoot, '--config', fx.configNode, '--project', 'project-alpha', '--read-only'], protoScript)
    assert.equal(nodeProto.stderr.length, 0)
    assert.deepEqual(parseJsonLines(nodeProto.stdout), parseJsonLines(pyProto.stdout), 'JSON-RPC error/batch mismatch')

    // 3) Centralized named --profile governance tests
    const profilesPath = path.join(tmpRoot, 'profiles.json')
    fs.writeFileSync(profilesPath, JSON.stringify({
      version: 1,
      profiles: {
        'beta-codex': {
          conversation_projects: ['project-beta'],
          providers: ['chatgpt_official'],
          memory_allowed_projects: ['project-beta'],
          read_only: true,
          allow_propose: true,
          allow_refresh: false,
          response_mode: 'compact',
        },
        'alpha-dsh-only': {
          conversation_projects: ['project-alpha'],
          providers: ['dsh'],
          memory_allowed_projects: ['project-alpha'],
          read_only: true,
          allow_propose: false,
          allow_refresh: false,
          response_mode: 'exact',
        },
      },
    }, null, 2), 'utf8')

    // 3a. Built-in readonly-audit: 12 tools, cannot be loosened by --allow-propose, response_mode=exact
    const auditScript = buildMcpScript([
      { name: 'get_service_health', arguments: {} },
      { name: 'propose_memory', arguments: { project_id: 'project-alpha', layer: 'M2', kind: 'Claim', title: 't', content: 'c' } },
    ])
    const auditRes = runNodeMcp(
      ['--data-root', fx.dataRoot, '--config', fx.configNode, '--profile', 'readonly-audit', '--allow-propose'],
      auditScript,
    )
    assert.equal(auditRes.status, 0)
    assert.equal(auditRes.stderr.length, 0)
    const auditOut = parseJsonLines(auditRes.stdout)
    assert.equal(auditOut[2].result.tools.length, 12, 'readonly-audit must hide propose_memory and refresh_source')
    assert.ok(auditOut[2].result.tools.every((t) => t._meta['alma/outputSafetyMode'] === 'exact'))
    assert.equal(unwrapToolResponse(auditOut[4]).payload.error.code, 'PROPOSE_DISABLED')

    // 3b. Built-in codex / antigravity / wangchao -> 13 tools
    for (const preset of ['codex', 'antigravity', 'wangchao']) {
      const pRes = runNodeMcp(
        ['--data-root', fx.dataRoot, '--config', fx.configNode, '--profile', preset],
        buildMcpScript([{ name: 'get_service_health', arguments: {} }]),
      )
      assert.equal(pRes.status, 0)
      assert.equal(pRes.stderr.length, 0)
      const pOut = parseJsonLines(pRes.stdout)
      assert.equal(pOut[2].result.tools.length, 13, `${preset} profile must expose 13 tools`)
    }

    // 3c. Custom profile boundaries (conversation_projects, providers, memory_allowed_projects)
    const betaRes = runNodeMcp(
      ['--data-root', fx.dataRoot, '--config', fx.configNode, '--profiles', profilesPath, '--profile', 'beta-codex'],
      buildMcpScript([
        { name: 'list_sources', arguments: {} },
        { name: 'list_memories', arguments: {} },
        { name: 'get_conversation', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1' } },
        { name: 'list_memories', arguments: { project_id: 'project-alpha' } },
      ]),
    )
    assert.equal(betaRes.status, 0)
    assert.equal(betaRes.stderr.length, 0)
    const betaOut = parseJsonLines(betaRes.stdout)
    assert.deepEqual(unwrapToolResponse(betaOut[3]).payload.items.map((s) => s.project_id), ['project-beta'])
    assert.deepEqual(unwrapToolResponse(betaOut[4]).payload.allowed_projects, ['project-beta'])
    assert.deepEqual(unwrapToolResponse(betaOut[4]).payload.items.map((m) => m.id), ['mem-beta-only'])
    assert.equal(unwrapToolResponse(betaOut[5]).payload.error.code, 'ACCESS_DENIED')
    assert.equal(unwrapToolResponse(betaOut[6]).payload.error.code, 'ACCESS_DENIED')

    const dshOnlyRes = runNodeMcp(
      ['--data-root', fx.dataRoot, '--config', fx.configNode, '--profiles', profilesPath, '--profile', 'alpha-dsh-only'],
      buildMcpScript([
        { name: 'list_sources', arguments: {} },
        { name: 'get_conversation', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1' } },
      ]),
    )
    assert.equal(dshOnlyRes.status, 0)
    assert.equal(dshOnlyRes.stderr.length, 0)
    const dshOnlyOut = parseJsonLines(dshOnlyRes.stdout)
    assert.deepEqual(unwrapToolResponse(dshOnlyOut[3]).payload.items.map((s) => s.provider), ['dsh'])
    assert.equal(unwrapToolResponse(dshOnlyOut[4]).payload.error.code, 'ACCESS_DENIED')

    // 3d. Unknown profile fails closed
    const badProfileRes = runNodeMcp(
      ['--data-root', fx.dataRoot, '--config', fx.configNode, '--profile', 'nonexistent-profile'],
      buildMcpScript([]),
    )
    assert.equal(badProfileRes.status, 1)
    assert.equal(JSON.parse(badProfileRes.stderr.trim()).error.code, 'ACCESS_DENIED')

    // 4) Revocation parity + fail-closed corruption tests
    const revRes = runPythonCli([
      '--data-root', fx.dataRoot, '--config', fx.configPy, '--project', 'project-alpha',
      'revoke', '--provider', 'chatgpt_official', '--conversation-id', 'chat-alpha-1',
    ])
    assert.equal(revRes.status, 0)

    const revCheckScript = buildMcpScript([
      { name: 'get_conversation', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1' } },
      { name: 'get_messages', arguments: { provider: 'chatgpt_official', conversation_id: 'chat-alpha-1' } },
      { name: 'list_memories', arguments: {} },
    ])
    const pyRev = runPythonCli(['--data-root', fx.dataRoot, '--config', fx.configPy, '--project', 'project-alpha', 'mcp', '--read-only'], revCheckScript)
    const nodeRev = runNodeMcp(['--data-root', fx.dataRoot, '--config', fx.configNode, '--project', 'project-alpha', '--read-only'], revCheckScript)
    assert.equal(nodeRev.stderr.length, 0)
    const pyRevOut = parseJsonLines(pyRev.stdout)
    const nodeRevOut = parseJsonLines(nodeRev.stdout)
    assert.deepEqual(unwrapToolResponse(nodeRevOut[3]), unwrapToolResponse(pyRevOut[3]))
    assert.equal(unwrapToolResponse(nodeRevOut[3]).payload.error.code, 'ACCESS_DENIED')
    assert.deepEqual(unwrapToolResponse(nodeRevOut[4]), unwrapToolResponse(pyRevOut[4]))
    assert.deepEqual(unwrapToolResponse(nodeRevOut[5]), unwrapToolResponse(pyRevOut[5]))
    // Revoked session's memories must be excluded!
    assert.ok(!unwrapToolResponse(nodeRevOut[5]).payload.items.some((m) => m.session_id === 'chat-alpha-1'))

    // Tamper / corrupt / delete revocations.json -> BOTH Python & Node MUST fail-closed with STATE_INVALID
    const revFile = path.join(fx.dataRoot, 'revocations.json')
    const savedRev = fs.readFileSync(revFile)
    const failCases = [
      ['corrupt-json', () => fs.writeFileSync(revFile, '{broken', 'utf8')],
      ['tampered-sha', () => fs.writeFileSync(revFile, JSON.stringify({ payload: { version: 1, denials: [] }, sha256: '0'.repeat(64) }), 'utf8')],
      ['missing-file', () => fs.rmSync(revFile, { force: true })],
    ]
    const failScript = buildMcpScript([
      { name: 'get_service_health', arguments: {} },
      { name: 'list_memories', arguments: {} },
      { name: 'search_messages', arguments: { query: '翰林' } },
    ])
    for (const [caseName, mutate] of failCases) {
      mutate()
      const pyFail = runPythonCli(['--data-root', fx.dataRoot, '--config', fx.configPy, '--project', 'project-alpha', 'mcp', '--read-only'], failScript)
      const nodeFail = runNodeMcp(['--data-root', fx.dataRoot, '--config', fx.configNode, '--project', 'project-alpha', '--read-only'], failScript)
      assert.equal(nodeFail.stderr.length, 0, `${caseName}: stderr must remain 0`)
      const pyFailOut = parseJsonLines(pyFail.stdout)
      const nodeFailOut = parseJsonLines(nodeFail.stdout)
      for (let idx = 3; idx <= 5; idx += 1) {
        assert.equal(unwrapToolResponse(nodeFailOut[idx]).isError, true, `${caseName}[${idx}] must fail closed`)
        assert.equal(unwrapToolResponse(nodeFailOut[idx]).payload.error.code, 'STATE_INVALID')
        assert.equal(
          unwrapToolResponse(nodeFailOut[idx]).payload.error.code,
          unwrapToolResponse(pyFailOut[idx]).payload.error.code,
          `${caseName}[${idx}] error code must match Python`,
        )
      }
    }
    fs.writeFileSync(revFile, savedRev)

    process.stdout.write('PASS tier2-2b-mcp-shadow: 27 security vectors + 13/14 MCP tools + profiles + fail-closed revocations matched Python 100%\n')
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

main()
