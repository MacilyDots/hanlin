/**
 * Stage 2C Dual-Implementation Shadow Comparison Test Suite:
 * Compares Python hanlin_service adapters + discovery against Node core/service/adapters + discovery:
 * - DSH .jsonl and .jsonl.zstd (native node:zlib.zstdDecompressSync vs Python compression.zstd)
 * - Antigravity transcript.jsonl (+ protobuf trajectory_metadata_blob discovery & brain-only discovery)
 * - Codex rollout .jsonl and .jsonl.zst (including subagent skip & cwd workspace filtering)
 * - ChatGPT .json and .zip (including UTF-8 Chinese filename bit 11 + Data Descriptor bit 3 + ZIP64!)
 * - Dot .md (UTF-8 BOM), .json, .zip (strict role='unknown', excluded from FTS5)
 * - Signed HMAC-SHA256 discovery cache interoperability (Node <-> Python) & credential dir blocking
 * - Incremental scan checkpoint/receipt parity & read-only source file mtime/sha256 assertions
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { cachedDiscoveryPaths } from '../core/service/access.mjs'
import { inspectSource, readGroups, sourcePath } from '../core/service/adapters/index.mjs'
import { createZipBuffer, readZipFile } from '../core/service/adapters/zip-reader.mjs'
import * as discovery from '../core/service/discovery.mjs'
import { Service } from '../core/service/service.mjs'
import { digest, encode, fileSha } from '../core/service/vault.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PYTHON_REPO = process.env.HANLIN_PYTHON_ROOT || path.resolve(REPO_ROOT, '..', 'python')

function runPythonSnippet(code, payload) {
  const res = spawnSync('python', ['-B', '-c', code], {
    cwd: PYTHON_REPO,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  })
  assert.equal(res.status, 0, `python snippet failed:\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
  return JSON.parse(res.stdout)
}

function encodeVarint(n) {
  const bytes = []
  let v = BigInt(n)
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  bytes.push(Number(v))
  return Buffer.from(bytes)
}

function encodeProtoBytes(fieldNum, dataBuf) {
  const tag = encodeVarint((fieldNum << 3) | 2)
  const len = encodeVarint(dataBuf.length)
  return Buffer.concat([tag, len, dataBuf])
}

function buildAntigravityMetadataBlob(fileUris) {
  const chunks = fileUris.map((uri) => {
    const inner = encodeProtoBytes(1, Buffer.from(uri, 'utf8'))
    return encodeProtoBytes(1, inner)
  })
  return Buffer.concat(chunks)
}

function snapshotSourceStats(paths) {
  return paths.map((p) => {
    const st = fs.statSync(p, { bigint: true })
    return { path: p, size: st.size, mtimeNs: st.mtimeNs, sha256: fileSha(p) }
  })
}

function assertSourcesUntouched(before) {
  for (const prev of before) {
    const st = fs.statSync(prev.path, { bigint: true })
    assert.equal(st.size, prev.size, `source size changed: ${prev.path}`)
    assert.equal(st.mtimeNs, prev.mtimeNs, `source mtime changed: ${prev.path}`)
    assert.equal(fileSha(prev.path), prev.sha256, `source sha256 changed: ${prev.path}`)
  }
}

function main() {
  const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-2c-shadow-')))
  try {
    const workspaceRoot = path.join(tmpRoot, 'allowed-ws')
    const subWorkspace = path.join(workspaceRoot, 'sub-app')
    const outsideWorkspace = path.join(tmpRoot, 'outside-ws')
    fs.mkdirSync(subWorkspace, { recursive: true })
    fs.mkdirSync(outsideWorkspace, { recursive: true })

    // === 1. DSH .jsonl + .jsonl.zstd ===
    const dshSessionsRoot = path.join(tmpRoot, 'dsh-sessions')
    const dshProjDir = path.join(dshSessionsRoot, discovery.dshProjectKey(workspaceRoot))
    const dshSubProjDir = path.join(dshSessionsRoot, discovery.dshProjectKey(subWorkspace))
    const dshOutsideDir = path.join(dshSessionsRoot, discovery.dshProjectKey(outsideWorkspace))
    const dshCredDir = path.join(dshSessionsRoot, '--B-DSH-.ssh--')
    const dshCid1 = 'session-aaaaaaaa-1111-4111-8111-111111111111'
    const dshCid2 = 'bbbbbbbb-2222-4222-8222-222222222222'
    fs.mkdirSync(path.join(dshProjDir, dshCid1), { recursive: true })
    fs.mkdirSync(path.join(dshSubProjDir, dshCid2), { recursive: true })
    fs.mkdirSync(path.join(dshOutsideDir, 'cccccccc-3333-4333-8333-333333333333'), { recursive: true })
    fs.mkdirSync(path.join(dshCredDir, 'dddddddd-4444-4444-8444-444444444444'), { recursive: true })

    const dshEvents1 = [
      { version: 4, id: dshCid1 },
      { type: 'user/message', seq: 1, time: 1735600000123, data: { role: 'user', source: { kind: 'runtime-context' }, content: 'host ctx' } },
      { type: 'user/message', seq: 2, time: 1735600001000, data: { role: 'user', source: { kind: 'user' }, content: '你好 DSH zstd 逐字节对拍测试' } },
      { type: 'assistant/message', seq: 3, time: 1735600002500, data: { message: { id: 'asst-1', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: '正在执行工具' }, { type: 'tool-call', id: 'tc-1', name: 'read_file' }] } } },
      { type: 'tool/result', seq: 4, time: 1735600003000, data: { message: { id: 'tr-1', role: 'tool', toolCallId: 'tc-1', content: 'file body ok' } } },
    ]
    const dshRawBytes = Buffer.concat([
      Buffer.from(`${dshEvents1.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8'),
      Buffer.from('{"truncated_tail": true', 'utf8'),
    ])
    const dshZstdPath = path.join(dshProjDir, dshCid1, 'session.v4.jsonl.zstd')
    fs.writeFileSync(dshZstdPath, zlib.zstdCompressSync(dshRawBytes))

    const dshEvents2 = [
      { version: 4, id: dshCid2 },
      { type: 'user/message', seq: 1, time: 1735600010000, data: { role: 'user', source: { kind: 'user' }, content: '子工作区 DSH 会话测试' } },
    ]
    const dshJsonlPath = path.join(dshSubProjDir, dshCid2, 'session.v4.jsonl')
    fs.writeFileSync(dshJsonlPath, `${dshEvents2.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')

    // Outside & sensitive DSH sessions (must be skipped by discovery!)
    fs.writeFileSync(
      path.join(dshOutsideDir, 'cccccccc-3333-4333-8333-333333333333', 'session.v4.jsonl'),
      `${JSON.stringify({ version: 4, id: 'cccccccc-3333-4333-8333-333333333333' })}\n${JSON.stringify({ type: 'user/message', seq: 1, data: { role: 'user', source: { kind: 'user' }, content: 'outside' } })}\n`,
      'utf8',
    )
    fs.writeFileSync(
      path.join(dshCredDir, 'dddddddd-4444-4444-8444-444444444444', 'session.v4.jsonl'),
      `${JSON.stringify({ version: 4, id: 'dddddddd-4444-4444-8444-444444444444' })}\n${JSON.stringify({ type: 'user/message', seq: 1, data: { role: 'user', source: { kind: 'user' }, content: 'secret' } })}\n`,
      'utf8',
    )

    // === 2. Antigravity transcript.jsonl + conversations/*.db (protobuf) + brain-only ===
    const agBrainRoot = path.join(tmpRoot, 'ag-brain')
    const agConvRoot = path.join(tmpRoot, 'ag-conversations')
    const agCliBrainRoot = path.join(tmpRoot, 'ag-cli-brain')
    const agCidOk = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const agCidMixed = '22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const agCliCid = '33333333-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    fs.mkdirSync(path.join(agBrainRoot, agCidOk, '.system_generated', 'logs'), { recursive: true })
    fs.mkdirSync(path.join(agBrainRoot, agCidMixed, '.system_generated', 'logs'), { recursive: true })
    fs.mkdirSync(agConvRoot, { recursive: true })
    fs.mkdirSync(path.join(agCliBrainRoot, agCliCid, '.system_generated', 'logs'), { recursive: true })

    const agTranscriptPath = path.join(agBrainRoot, agCidOk, '.system_generated', 'logs', 'transcript.jsonl')
    const agEvents = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-29T08:00:00+08:00', content: '<USER_REQUEST>\n执行 Antigravity 影子验证\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: '2026-12-29T00:00:10.500Z', step_index: 2, truncated_fields: ['thought'], tool_calls: [{ name: 'run_command' }], content: '准备运行命令' },
      { type: 'GENERIC', source: 'MODEL', created_at: '2026-12-29T00:00:11Z', step_index: 3, error: 'tool stderr fallback' },
      { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: '2026-12-29T00:00:12Z', step_index: 4, content: 'host system message' },
    ]
    fs.writeFileSync(agTranscriptPath, `${agEvents.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')
    fs.writeFileSync(
      path.join(agBrainRoot, agCidMixed, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify(agEvents[0])}\n`,
      'utf8',
    )

    const wsFileUri = `file:///${workspaceRoot.replace(/\\/g, '/')}`
    const outFileUri = `file:///${outsideWorkspace.replace(/\\/g, '/')}`
    const createAgMetaDb = (dbPath, uris) => {
      const db = new DatabaseSync(dbPath)
      try {
        db.exec('CREATE TABLE trajectory_metadata_blob(id TEXT PRIMARY KEY, data BLOB)')
        db.prepare('INSERT INTO trajectory_metadata_blob VALUES(?, ?)').run('main', buildAntigravityMetadataBlob(uris))
      } finally {
        db.close()
      }
    }
    createAgMetaDb(path.join(agConvRoot, `${agCidOk}.db`), [wsFileUri])
    createAgMetaDb(path.join(agConvRoot, `${agCidMixed}.db`), [wsFileUri, outFileUri])

    const agCliTranscript = path.join(agCliBrainRoot, agCliCid, '.system_generated', 'logs', 'transcript.jsonl')
    fs.writeFileSync(
      agCliTranscript,
      `${JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: '2026-12-29T01:00:00Z',
        content: `<workspace_path>${subWorkspace}</workspace_path>\n<USER_REQUEST>\nCLI 独立发现测试\n</USER_REQUEST>`,
      })}\n`,
      'utf8',
    )

    // === 3. Codex .jsonl + .jsonl.zst (including subagent & outside workspace) ===
    const codexRoot = path.join(tmpRoot, 'codex-sessions')
    const codexDayDir = path.join(codexRoot, '2026', '12', '30')
    fs.mkdirSync(codexDayDir, { recursive: true })
    const codexCid1 = '44444444-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const codexCid2 = '55555555-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const codexCidSub = '66666666-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const codexCidOut = '77777777-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

    const codexEvents1 = [
      { type: 'session_meta', payload: { id: codexCid1, cwd: workspaceRoot } },
      { type: 'response_item', timestamp: '2026-12-30T01:00:00Z', payload: { type: 'message', role: 'developer', content: 'dev prompt' } },
      { type: 'response_item', timestamp: '2026-12-30T01:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>env</environment_context>' }] } },
      { type: 'response_item', timestamp: '2026-12-30T01:00:02Z', payload: { type: 'message', role: 'user', id: 'u1', content: [{ type: 'input_text', text: 'Codex 正常提问内容' }] } },
      { type: 'response_item', timestamp: '2026-12-30T01:00:03Z', payload: { type: 'function_call', call_id: 'fc-1', name: 'shell' } },
      { type: 'response_item', timestamp: '2026-12-30T01:00:04Z', payload: { type: 'function_call_output', call_id: 'fc-1', output: 'exit 0' } },
      { type: 'response_item', timestamp: '2026-12-30T01:00:05Z', payload: { type: 'message', role: 'assistant', phase: 'final', content: [{ type: 'output_text', text: 'Codex 回答完成' }] } },
    ]
    const codexJsonlPath = path.join(codexDayDir, `rollout-2026-12-30T01-00-00-${codexCid1}.jsonl`)
    fs.writeFileSync(codexJsonlPath, `${codexEvents1.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')

    const codexEvents2 = [
      { type: 'session_meta', payload: { id: codexCid2, cwd: subWorkspace } },
      { type: 'response_item', timestamp: '2026-12-30T02:00:00Z', payload: { type: 'message', role: 'user', content: 'Codex zst 压缩会话' } },
    ]
    const codexZstPath = path.join(codexDayDir, `rollout-2026-12-30T02-00-00-${codexCid2}.jsonl.zst`)
    fs.writeFileSync(codexZstPath, zlib.zstdCompressSync(Buffer.from(`${codexEvents2.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')))

    // Subagent & outside sessions (must be skipped!)
    fs.writeFileSync(
      path.join(codexDayDir, `rollout-sub-${codexCidSub}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: codexCidSub, cwd: workspaceRoot, source: { subagent: true } } })}\n${JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: 'sub' } })}\n`,
      'utf8',
    )
    fs.writeFileSync(
      path.join(codexDayDir, `rollout-out-${codexCidOut}.jsonl`),
      `${JSON.stringify({ type: 'session_meta', payload: { id: codexCidOut, cwd: outsideWorkspace } })}\n${JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: 'out' } })}\n`,
      'utf8',
    )

    // === 4. ChatGPT ZIP with UTF-8 Chinese filename (bit 11) + Data Descriptor (bit 3) + ZIP64! ===
    const chatConv = {
      conversation_id: 'gpt-zip64-chat',
      title: 'ChatGPT ZIP64 中文导出对拍',
      current_node: 'node/a~b',
      mapping: {
        root: { id: 'root', parent: null, message: null },
        'u-1': {
          id: 'u-1',
          parent: 'root',
          message: {
            id: 'u-1',
            author: { role: 'user' },
            create_time: 1735601000.25,
            update_time: 1735601001,
            content: { content_type: 'text', parts: ['请解析 UTF-8 中文目录 + Data Descriptor + ZIP64'] },
            metadata: {},
          },
        },
        'node/a~b': {
          id: 'node/a~b',
          parent: 'u-1',
          message: {
            id: 'a-1',
            author: { role: 'assistant' },
            create_time: 1735601005,
            content: { content_type: 'multimodal_text', parts: ['已完整解析', { type: 'image' }, '无损对拍通过'] },
            metadata: {},
          },
        },
      },
    }
    const chatZip64Path = path.join(tmpRoot, 'chatgpt-utf8-dd-zip64.zip')
    const zip64Buf = createZipBuffer(
      [{ name: '归档导出/中文路径/conversations-001.json', data: JSON.stringify([chatConv]) }],
      { compress: true, useDataDescriptor: true, forceZip64: true },
    )
    fs.writeFileSync(chatZip64Path, zip64Buf)

    // Verify ZIP flags directly in our pure-JS ZipArchive
    const parsedZip = readZipFile(chatZip64Path)
    const zipEntry = parsedZip.getEntry('归档导出/中文路径/conversations-001.json')
    assert.ok(zipEntry, 'ZIP64 UTF-8 Chinese entry must be found')
    assert.equal(zipEntry.isUtf8, true, 'UTF-8 bit 11 must be set')
    assert.equal(zipEntry.hasDataDescriptor, true, 'Data Descriptor bit 3 must be set')

    const chatJsonPath = path.join(tmpRoot, 'chatgpt-inc.json')
    fs.writeFileSync(chatJsonPath, JSON.stringify({ conversations: [chatConv] }), 'utf8')

    // === 5. Dot .md (UTF-8 BOM), .json, .zip ===
    const dotMdPath = path.join(tmpRoot, 'dot-manual.md')
    fs.writeFileSync(dotMdPath, '\uFEFF# Dot 标题\n## user | 2026-12-30T01:00:00Z | dot-msg-1\n第一段人工摘录\n## assistant | 2026-12-30T01:01:00Z\n第二段摘录', 'utf8')

    const dotJsonPath = path.join(tmpRoot, 'dot-manual.json')
    fs.writeFileSync(dotJsonPath, JSON.stringify({
      conversation_id: 'dot-json-room',
      title: 'Dot JSON',
      messages: [
        { role: 'user', timestamp: '2026-12-30T02:00:00Z', message_id: 'dj-1', content: 'JSON 摘录' },
      ],
    }), 'utf8')

    const dotZipPath = path.join(tmpRoot, 'dot-official.zip')
    fs.writeFileSync(dotZipPath, createZipBuffer([{
      name: 'group_chats.json',
      data: JSON.stringify({
        chats: [{
          name: 'Dot 群聊',
          messages: [
            { role: 'assistant', text: '第二条时间较晚', created_at: '2026-12-30T03:05:00Z', updated_at: '2026-12-30T03:06:00Z' },
            { role: 'user', text: '第一条时间较早', created_at: '2026-12-30T03:01:00Z' },
          ],
        }],
      }),
    }]))

    const allSourceFiles = [
      dshZstdPath, dshJsonlPath, agTranscriptPath, agCliTranscript,
      codexJsonlPath, codexZstPath, chatZip64Path, chatJsonPath,
      dotMdPath, dotJsonPath, dotZipPath,
    ]
    const beforeSnapshot = snapshotSourceStats(allSourceFiles)

    // === Shadow compare ALL 11 adapter source rules: Node vs Python ===
    const adapterRules = [
      { provider: 'dsh', path: dshZstdPath, conversation_id: dshCid1, project_id: 'proj-shadow', permission_scope: 'local' },
      { provider: 'dsh', path: dshJsonlPath, conversation_id: dshCid2, project_id: 'proj-shadow', permission_scope: 'local' },
      { provider: 'antigravity', path: agTranscriptPath, conversation_id: agCidOk, project_id: 'proj-shadow', permission_scope: 'local' },
      { provider: 'antigravity', path: agCliTranscript, conversation_id: agCliCid, project_id: 'proj-shadow', permission_scope: 'local' },
      { provider: 'codex', path: codexJsonlPath, conversation_id: codexCid1, project_id: 'proj-shadow', permission_scope: 'local' },
      { provider: 'codex', path: codexZstPath, conversation_id: codexCid2, project_id: 'proj-shadow', permission_scope: 'local' },
      { provider: 'chatgpt_official', path: chatZip64Path, conversation_id: 'gpt-zip64-chat', project_id: 'proj-shadow', permission_scope: 'local' },
      { provider: 'chatgpt_incremental', path: chatJsonPath, conversation_id: 'gpt-zip64-chat', project_id: 'proj-shadow', permission_scope: 'local' },
      { provider: 'dot', path: dotMdPath, conversation_id: 'dot-md-room', project_id: 'proj-shadow', permission_scope: 'local' },
      { provider: 'dot', path: dotJsonPath, conversation_id: 'dot-json-room', project_id: 'proj-shadow', permission_scope: 'local' },
      { provider: 'dot', path: dotZipPath, conversation_id: 'official-dot-room-0', project_id: 'proj-shadow', permission_scope: 'local' },
    ]

    const pyAdapterDump = runPythonSnippet(
      `
import json, sys
from hanlin_service.adapters import inspect_source, read_groups
rules = json.load(sys.stdin)
out = []
for rule in rules:
    info = inspect_source(rule)
    groups = []
    for cid, title, project, rows in read_groups(rule):
        groups.append({"cid": cid, "title": title, "project": project, "rows": list(rows)})
    out.append({"info": info, "groups": groups})
print(json.dumps(out, ensure_ascii=False))
`,
      adapterRules,
    )

    for (let i = 0; i < adapterRules.length; i += 1) {
      const rule = adapterRules[i]
      const nodeInfo = inspectSource(rule)
      const nodeGroups = [...readGroups(rule)].map(([cid, title, project, rows]) => ({
        cid,
        title,
        project,
        rows: [...rows],
      }))
      const py = pyAdapterDump[i]
      const label = `adapter[${i}] ${rule.provider} (${path.basename(rule.path)})`
      assert.equal(nodeInfo.format, py.info.format, `${label} format mismatch`)
      assert.equal(nodeInfo.sha256, py.info.sha256, `${label} sha256 mismatch`)
      assert.equal(nodeInfo.size, py.info.size, `${label} size mismatch`)
      assert.deepEqual(nodeGroups, py.groups, `${label} parsed rows mismatch!`)
      if (rule.provider === 'dot') {
        for (const g of nodeGroups) {
          assert.ok(g.rows.every((r) => r.role === 'unknown'), `${label} Dot role must ALWAYS be unknown`)
        }
      }
    }

    // === Shadow compare Discovery (DSH + Antigravity DB + Antigravity CLI + Codex) + Signed Cache Interop ===
    const discoveryConfig = {
      allowed_workspaces: [workspaceRoot],
      sources: [],
      discovery: [
        { provider: 'dsh', source_id: 'dsh-auto', project_id: 'proj-shadow', permission_scope: 'local_audit', sessions_root: dshSessionsRoot, include_subworkspaces: true },
        { provider: 'antigravity', source_id: 'ag-auto', project_id: 'proj-shadow', permission_scope: 'local_audit', brain_root: agBrainRoot, conversations_root: agConvRoot },
        { provider: 'antigravity', source_id: 'ag-cli-auto', project_id: 'proj-shadow', permission_scope: 'local_audit', brain_root: agCliBrainRoot },
        { provider: 'codex', source_id: 'codex-auto', project_id: 'proj-shadow', permission_scope: 'local_audit', sessions_root: codexRoot },
      ],
    }
    const cfgSha = digest(encode(discoveryConfig))
    const cacheDir = path.join(tmpRoot, 'disc-cache')
    fs.mkdirSync(cacheDir)

    // Run Node discovery (populates signed cache)
    const [nodeRules, nodeReports] = discovery.expand(discoveryConfig, { cacheRoot: cacheDir, configSha256: cfgSha })
    // Verify Python verifies Node's HMAC-signed discovery cache (0 errors, reads all cached paths)
    const pyReadNodeCache = runPythonSnippet(
      `
import json, sys
from pathlib import Path
from hanlin_service.access import _cached_discovery_paths
p = json.load(sys.stdin)
print(json.dumps(_cached_discovery_paths(Path(p["cache_root"]), p["cfg_sha"]), ensure_ascii=False))
`,
      { cache_root: cacheDir, cfg_sha: cfgSha },
    )
    assert.equal(Object.keys(pyReadNodeCache).length, 6, 'Python must verify Node HMAC-signed discovery cache and load all 6 paths!')

    // Verify Node second discovery run gets cache hits on its own signed cache
    const [nodeRules2, nodeReports2] = discovery.expand(discoveryConfig, { cacheRoot: cacheDir, configSha256: cfgSha })
    assert.equal(nodeRules2.length, nodeRules.length)
    assert.ok(nodeReports2.every((r) => r.cache_hits > 0), 'Node second discovery run must hit signed cache')

    // Run Python discovery into a fresh cache dir (populates Python HMAC-signed cache with 64-bit Win32 dev/ctime_ns)
    const pyCacheDir = path.join(tmpRoot, 'py-disc-cache')
    fs.mkdirSync(pyCacheDir)
    const pyDiscovery = runPythonSnippet(
      `
import json, sys
from hanlin_service import discovery
payload = json.load(sys.stdin)
rules, reports = discovery.expand(payload["config"], cache_root=payload["cache_root"], config_sha256=payload["cfg_sha"])
print(json.dumps({"rules": rules, "reports": reports}, ensure_ascii=False))
`,
      { config: discoveryConfig, cache_root: pyCacheDir, cfg_sha: cfgSha },
    )

    assert.equal(nodeRules.length, 6, 'expected 2 DSH + 1 AG-DB + 1 AG-CLI + 2 Codex discovered rules')
    assert.deepEqual(
      nodeRules.map((r) => ({ provider: r.provider, source_id: r.source_id, cid: r.conversation_id, binding: r.binding })),
      pyDiscovery.rules.map((r) => ({ provider: r.provider, source_id: r.source_id, cid: r.conversation_id, binding: r.binding })),
      'discovered rules & binding hashes must match Python 100%',
    )

    // Verify Node verifies Python's HMAC-signed discovery cache (preserving 64-bit Win32 integers losslessly!)
    const nodeReadPyCache = cachedDiscoveryPaths(pyCacheDir, cfgSha)
    assert.equal(Object.keys(nodeReadPyCache).length, 6, 'Node must verify Python HMAC-signed discovery cache and load all 6 paths!')

    // Tampered cache must be rejected cleanly
    const pyCacheFile = path.join(pyCacheDir, 'discovery-cache.json')
    const tampered = fs.readFileSync(pyCacheFile, 'utf8').replace('"hmac_sha256":"', '"hmac_sha256":"00')
    fs.writeFileSync(pyCacheFile, tampered, 'utf8')
    assert.deepEqual(cachedDiscoveryPaths(pyCacheDir, cfgSha), {}, 'tampered discovery cache must fail closed')

    // Credential directory rejection in discovery
    assert.throws(() => discovery.resolveAllowedWorkspaces([path.join(tmpRoot, '.ssh')]))
    assert.throws(() => discovery.resolveAllowedWorkspaces([path.join(tmpRoot, '.aws')]))
    assert.throws(() => discovery.resolveAllowedWorkspaces([path.join(tmpRoot, '.env.local')]))

    // Sensitive path rejection in adapter sourcePath
    const credFile = path.join(tmpRoot, 'Credentials', 'dump.json')
    fs.mkdirSync(path.dirname(credFile), { recursive: true })
    fs.writeFileSync(credFile, '[]', 'utf8')
    assert.throws(() => sourcePath({ provider: 'chatgpt_incremental', path: credFile }))

    // === Incremental Vault Write + Python Read-Back Compatibility ===
    const nodeVaultRoot = path.join(tmpRoot, 'node-vault')
    const fullConfigPath = path.join(tmpRoot, 'full-config.json')
    fs.writeFileSync(fullConfigPath, JSON.stringify({
      strict_scope: true,
      allowed_workspaces: [workspaceRoot],
      sources: [
        { provider: 'chatgpt_official', source_id: 'gpt-zip64', project_id: 'proj-shadow', conversation_id: 'gpt-zip64-chat', permission_scope: 'local_audit', path: chatZip64Path, sha256: fileSha(chatZip64Path) },
        { provider: 'dot', source_id: 'dot-room', project_id: 'proj-shadow', conversation_id: 'official-dot-room-0', permission_scope: 'local_audit', path: dotZipPath },
      ],
      discovery: discoveryConfig.discovery,
    }, null, 2), 'utf8')

    const svc = new Service(nodeVaultRoot, fullConfigPath)
    assert.deepEqual(svc.call('init', {}), { initialized: true, schema_version: 2 })
    const scan1 = svc.call('scan', {})
    assert.equal(scan1.failed, 0, `Node scan failed: ${JSON.stringify(scan1)}`)
    assert.equal(scan1.items.length, 8, 'expected 2 explicit + 6 discovered sources scanned')
    assert.ok(scan1.items.every((i) => i.status === 'ok' && i.reused === false))

    // Second scan must reuse checkpoints idempotently
    const scan2 = svc.call('scan', {})
    assert.equal(scan2.failed, 0)
    assert.ok(scan2.items.every((i) => i.status === 'ok' && i.reused === true))

    // Dot excluded from FTS5 search, allowed via trace_evidence with role=unknown
    const dotSearch = svc.call('search_messages', { query: '第一条时间较早' })
    assert.equal(dotSearch.total, 0, 'Dot messages must NOT appear in FTS5 search')
    const dotTrace = svc.call('trace_evidence', { provider: 'dot', conversation_id: 'official-dot-room-0', node_key: 'dot-message:1' })
    assert.equal(dotTrace.original_text_verified, true)
    assert.equal(dotTrace.message.role, 'unknown')

    // Verify Python can open & read the Node-initialized & Node-scanned vault seamlessly!
    const pyReadNodeVault = runPythonSnippet(
      `
import json, sys
from pathlib import Path
from hanlin_service.service import Service
p = json.load(sys.stdin)
svc = Service(Path(p["vault"]), Path(p["config"]), "proj-shadow", require_strict=True)
print(json.dumps({
    "health": svc.call("get_service_health", {}),
    "convs": svc.call("list_conversations", {"limit": 50}),
    "search_zstd": svc.call("search_messages", {"query": "逐字节对拍"}),
    "search_zip64": svc.call("search_messages", {"query": "无损对拍通过"}),
    "search_dot": svc.call("search_messages", {"query": "第一条时间较早"}),
}, ensure_ascii=False))
`,
      { vault: nodeVaultRoot, config: fullConfigPath },
    )
    assert.equal(pyReadNodeVault.health.status, 'ok')
    assert.equal(pyReadNodeVault.convs.total, 8)
    assert.equal(pyReadNodeVault.search_zstd.total, 1)
    assert.equal(pyReadNodeVault.search_zip64.total, 1)
    assert.equal(pyReadNodeVault.search_dot.total, 0)

    // === Final Read-Only Source Integrity Assertion ===
    assertSourcesUntouched(beforeSnapshot)

    process.stdout.write('PASS tier2-2c-adapters-shadow: 5 providers (DSH zstd, AG, Codex zst, ChatGPT ZIP64/UTF-8/DD, Dot) + discovery + vault interop matched Python 100%, 0 source mutations\n')
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

main()
