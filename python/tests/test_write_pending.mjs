import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openMemoryStore } from '../../desktop/core/index.mjs'
import { checkLibraryPaths, writePending } from '../hanlin_service/write_pending.mjs'

const tmp = fileURLToPath(new URL('../_tmp/', import.meta.url))

function localCase(run) {
  const root = fs.mkdtempSync(path.join(tmp, 'pending-test-'))
  try {
    run(fs.realpathSync.native(root))
  } finally {
    fs.rmSync(root, { recursive: true })
  }
}

const quote = '隔离测试样本，试验报告需带时间。'
const sample = {
  window: 'fixture-window', eligible_pending: true,
  candidate: { category: 'decision', summary: '隔离测试报告附带时间', sender: 'human', content_author: 'human',
    decision_maker: 'human', effective_time: null, current_status: 'current', project_id: null, origin: 'direct' },
  evidence: [{ tag: 'm1', quote, anchor: { provider: 'dsh', source_id: 'fixture-dsh', conversation_id: 'fixture-session',
    role: 'human', node_key: 'fixture-node', ordinal: 2, source: { sha256: 'a'.repeat(64) } } },
  { tag: 'm2', quote: '第二条隔离证据。', anchor: { provider: 'dsh', source_id: 'fixture-dsh', conversation_id: 'fixture-session',
    role: 'assistant', node_key: 'fixture-node-2', ordinal: 3, source: { sha256: 'a'.repeat(64) } } }],
}

test('standard core persists only Pending and keeps different claims for review', () => localCase(root => {
  const file = checkLibraryPaths(root)
  const submit = candidates => writePending({ candidates }, gate => openMemoryStore({ file, gate }))
  const shared = structuredClone(sample)
  shared.candidate.summary = '另一个有待人审的不同归纳'
  const clash = structuredClone(sample)
  clash.evidence[0].anchor.node_key = 'different-node-same-source-and-ordinal'
  const mixed = structuredClone(sample)
  mixed.evidence[1].anchor.source_id = 'different-source'
  const wrongSources = [{ provider: 'dot' }, { role: 'unknown' }, { role: 'system' }].map(fields => {
    const row = structuredClone(sample)
    Object.assign(row.evidence[0].anchor, fields)
    return row
  })
  const result = submit([sample, shared, clash, mixed, ...wrongSources])
  assert.equal(result.written, 2)
  assert.equal(result.inserted, result.written)
  assert.equal(result.duplicates, result.duplicate)
  assert.equal(result.error, undefined)
  assert.deepEqual(result.candidates.slice(2).map(row => row.code),
    ['ANCHOR_CONFLICT', 'MIXED_SOURCE_GROUP', 'INELIGIBLE_SOURCE', 'INELIGIBLE_SOURCE', 'INELIGIBLE_SOURCE'])
  assert.deepEqual(result.candidates[1].sharedEvidenceIds, [result.candidates[0].id])
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(persisted.entries.length, 2)
  for (const row of persisted.entries) {
    assert.deepEqual([row.layer, row.type, row.status, row.approval, row.lifecycle, row.verification, row.locked],
      ['M3', 'Decision', 'candidate', 'Pending', 'Draft', 'Unverified', false])
    assert.equal(row.content, JSON.parse(row.body).summary)
    assert.equal(row.evidence[0].quote, quote)
    assert.equal(JSON.parse(row.body).evidence[0].quote, quote)
  }
  const replay = { ...sample, window: 'different-window', evidence: sample.evidence.toReversed() }
  const retry = submit([replay])
  assert.equal(retry.written, 0)
  assert.equal(retry.duplicate, 1)
  assert.equal(retry.duplicates, 1)
  assert.equal(retry.candidates[0].id, result.candidates[0].id)
}))

test('annotated project evidence keeps its quote without inventing a project-scope write', () => localCase(root => {
  const file = checkLibraryPaths(root)
  const annotated = structuredClone(sample)
  annotated.project_anchor = structuredClone(sample.evidence[0].anchor)
  annotated.project_anchor.tag = 'not-in-body-evidence'
  annotated.project_anchor.role = 'assistant'
  annotated.project_anchor.ordinal = 1
  annotated.candidate.project_id = 'project-alpha'
  annotated.candidate.project_evidence = { tag: 'not-in-body-evidence', quote: '项目名称：project-alpha' }
  const result = writePending({ candidates: [annotated] }, gate => openMemoryStore({ file, gate }))
  assert.equal(result.written, 1)
  const [entry] = JSON.parse(fs.readFileSync(file, 'utf8')).entries
  assert.equal(entry.projectId, 'hanlin-service')
  assert.equal(entry.status, 'candidate')
  assert.equal(entry.approval, 'Pending')
  assert.deepEqual(JSON.parse(entry.body).project_evidence, { quote: '项目名称：project-alpha' })
  const invalid = []
  for (const [field, value] of [['role', 'unknown'], ['source_id', 'other'], ['ordinal', 3]]) {
    const row = structuredClone(annotated)
    row.project_anchor[field] = value
    if (field === 'source_id') row.project_anchor.source = { ...row.project_anchor.source, sha256: 'b'.repeat(64) }
    invalid.push(row)
  }
  const missing = structuredClone(annotated)
  delete missing.project_anchor
  invalid.push(missing)
  const resultWithInvalid = writePending({ candidates: invalid }, gate => openMemoryStore({ file, gate }))
  assert.equal(resultWithInvalid.written, 0)
  assert.deepEqual(resultWithInvalid.candidates.map(row => row.code), Array(4).fill('INVALID_PROJECT_ANCHOR'))
}))

test('library preflight refuses redirected paths and hard-linked files', () => localCase(root => {
  const directory = path.join(root, 'hanlin-data')
  const elsewhere = path.join(root, 'elsewhere')
  fs.mkdirSync(elsewhere)
  fs.symlinkSync(elsewhere, directory, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => checkLibraryPaths(root), { code: 'UNSAFE_LIBRARY_PATH' })
  fs.unlinkSync(directory)
  fs.mkdirSync(directory)
  const other = path.join(elsewhere, 'outside.json')
  const memory = path.join(directory, 'memory.json')
  fs.writeFileSync(other, '{}')
  fs.linkSync(other, memory)
  assert.throws(() => checkLibraryPaths(root), { code: 'UNSAFE_LIBRARY_PATH' })
  fs.unlinkSync(memory)
  fs.linkSync(other, `${memory}.epoch`)
  assert.throws(() => checkLibraryPaths(root), { code: 'UNSAFE_LIBRARY_PATH' })
}))

test('assistant constraint cannot borrow a later human citation into Pending', () => localCase(root => {
  const file = checkLibraryPaths(root)
  const leaked = structuredClone(sample)
  leaked.candidate.category = 'constraint'
  leaked.candidate.sender = 'assistant'
  leaked.candidate.decision_maker = 'assistant'
  leaked.evidence.reverse()
  const result = writePending({ candidates: [leaked] }, gate => openMemoryStore({ file, gate }))
  assert.equal(result.written, 0)
  assert.equal(result.candidates[0].code, 'NOT_ELIGIBLE')
}))

test('display metadata is normalized, whitelisted and persisted outside the evidence content', () => localCase(root => {
  const file = checkLibraryPaths(root)
  const meta = structuredClone(sample)
  meta.window = 'fixture-meta-window'
  meta.candidate.summary = '隔离测试展示元数据摘要'
  meta.candidate.displayTitle = '**乱写** `C:\\workspace\\hanlin\\Agent\\demo.mjs` 路径前缀的标题超长超长超长超长'
  meta.candidate.brief = '`加粗`简介，带 **星号**，' + '好'.repeat(120)
  meta.candidate.semanticCategory = '不存在的分类'
  meta.candidate.tags = ['#记忆', '记忆', '一个特别特别特别特别长的标签名称', '元数据', '第五个']
  const result = writePending({ candidates: [meta] }, gate => openMemoryStore({ file, gate }))
  assert.equal(result.written, 1, JSON.stringify(result.candidates))
  const [entry] = JSON.parse(fs.readFileSync(file, 'utf8')).entries
  const whitelist = ['原则与偏好', '架构与决议', '工程避坑', '研究与创作', '工具与环境', '线索与待办']
  assert.ok(whitelist.includes(entry.category), '非法语义分类必须回退到 6 大白名单')
  assert.ok([...entry.displayTitle].length >= 6 && [...entry.displayTitle].length <= 16)
  assert.equal(/[*`]/.test(entry.displayTitle + entry.brief), false)
  assert.equal(entry.displayTitle.includes('B:'), false)
  assert.ok([...entry.brief].length <= 80)
  assert.ok(Array.isArray(entry.tags) && entry.tags.length >= 1 && entry.tags.length <= 4)
  assert.equal(new Set(entry.tags).size, entry.tags.length)
  // 证据载荷（content）不得被展示元数据污染或改写。
  const payload = JSON.parse(entry.body)
  assert.equal(payload.summary, meta.candidate.summary)
  assert.equal(payload.category, 'decision', 'AMC 证据分类保持不变')
  assert.equal(payload.evidence[0].quote, quote)
  for (const key of ['displayTitle', 'brief', 'semanticCategory', 'tags']) assert.equal(key in payload, false)
  assert.equal(entry.content, meta.candidate.summary)
  assert.ok(entry.evidence.length > 0)
  assert.equal(entry.status, 'candidate')
  assert.equal(entry.approval, 'Pending')
}))

test('write_sync_pending wrapper carries the four display fields through the Monorepo desktop core', () => localCase(root => {
  const candidate = structuredClone(sample)
  candidate.window = 'fixture-sync-window'
  candidate.candidate.summary = '隔离测试同步包装器展示字段'
  candidate.candidate.displayTitle = '同步包装器展示字段'
  candidate.candidate.brief = '验证 write_sync_pending 将展示元数据一并落盘。'
  candidate.candidate.semanticCategory = '架构与决议'
  candidate.candidate.tags = ['同步', '展示字段']
  const script = fileURLToPath(new URL('../hanlin_service/write_sync_pending.mjs', import.meta.url))
  const run = spawnSync(process.execPath, [script], {
    input: JSON.stringify({ library_root: root, candidates: [candidate] }),
    encoding: 'utf8', timeout: 30000,
  })
  assert.equal(run.status, 0, run.stderr || run.stdout)
  const receipt = JSON.parse(run.stdout)
  assert.equal(receipt.written, 1, JSON.stringify(receipt.candidates))
  const [entry] = JSON.parse(fs.readFileSync(path.join(root, 'hanlin-data', 'memory.json'), 'utf8')).entries
  assert.deepEqual([entry.displayTitle, entry.brief, entry.category, entry.tags],
    ['同步包装器展示字段', '验证 write_sync_pending 将展示元数据一并落盘。', '架构与决议', ['同步', '展示字段']])
  assert.equal(JSON.parse(entry.body).summary, candidate.candidate.summary)
  assert.equal(entry.content, candidate.candidate.summary)
}))
