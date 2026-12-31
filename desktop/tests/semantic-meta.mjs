// 4 个纯人类展示字段：白名单、清洗、透传、只读兜底与原文/revision 隔离。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  normalizeEntry, presentEntry, resolveDisplayMeta, SEMANTIC_CATEGORIES,
  MIN_DISPLAY_TITLE_CHARS, MAX_DISPLAY_TITLE_CHARS, MAX_BRIEF_CHARS, MAX_DISPLAY_TAGS,
} from '../core/memory-model.mjs'
import { openMemoryStore } from '../core/memory-store.mjs'
import { userGate } from '../core/policy.mjs'
import { revisionOf } from '../core/bridge.mjs'
import { createReviewService } from '../core/review-service.mjs'

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const clean = (s) => !/[*`]/.test(s)

assert.deepEqual([...SEMANTIC_CATEGORIES], ['原则与偏好', '架构与决议', '工程避坑', '研究与创作', '工具与环境', '线索与待办'])

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-semantic-meta-'))
const file = path.join(dir, 'memory.json')
const demoPath = path.join(dir, 'demo.mjs')
const gate = userGate({ confirmed: true, projectId: 'p1' })

// 旧条目：落盘没有 4 个展示字段，读取时才确定性兜底；读不写盘。
const bare = normalizeEntry({
  layer: 'M4', kind: 'Rule', title: '用户偏好：**先给结论**', content: '用户偏好：先给结论，再讲理由。`code`',
  projectId: 'p1', source: { kind: 'manual' }, actor: 'user',
}, 1700000000000)
bare.id = 'mem-legacy-0001'
bare.logicalId = bare.id
bare.source = { kind: 'manual' }
for (const key of ['displayTitle', 'brief', 'category', 'tags']) delete bare[key]
fs.writeFileSync(file, JSON.stringify({ version: 1, epoch: 1, entries: [bare], audit: [] }, null, 2))
const diskBefore = sha(file)

let store = openMemoryStore({ file, gate })
try {
  assert.equal(sha(file), diskBefore, '打开旧库不得改写原文件')
  const [shown] = store.all()
  assert.equal(sha(file), diskBefore, 'all() 兜底不得写盘')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries[0].displayTitle, undefined)
  assert.ok(shown.displayTitle.length >= MIN_DISPLAY_TITLE_CHARS && shown.displayTitle.length <= MAX_DISPLAY_TITLE_CHARS)
  assert.ok(clean(shown.displayTitle) && clean(shown.brief))
  assert.ok(shown.brief.length <= MAX_BRIEF_CHARS)
  assert.ok(SEMANTIC_CATEGORIES.includes(shown.category))
  assert.ok(Array.isArray(shown.tags) && shown.tags.length >= 1 && shown.tags.length <= MAX_DISPLAY_TAGS)
  assert.equal(shown.category, '原则与偏好', '旧条目按内容关键词确定性归类')
  assert.equal(searchRow(store, shown.id), shown.id)
  assert.equal(sha(file), diskBefore, 'list/search 兜底不得写盘')

  // revision 只由内容决定：补展示字段前后不变。
  const withMeta = { ...shown, displayTitle: '全新的展示标题', brief: '另一段干净简介', category: '线索与待办', tags: ['标签甲', '标签乙'] }
  assert.equal(revisionOf(withMeta), revisionOf(bare), '展示元数据不得改变 revision')

  // 新写入：非法 category 归一、Markdown/路径前缀清洗、长度与标签约束。
  const added = store.add({
    layer: 'M2', kind: 'Fact', title: '原始标题 **保留**', content: '原始正文 **不得改写** `x`。',
    displayTitle: `**乱写** \`${demoPath}\` 路径前缀的标题超长超长超长超长`,
    brief: '**加粗**简介 `code`，' + '好'.repeat(120),
    category: '不存在的分类', tags: ['#记忆', '记忆', '一个特别特别特别特别长的标签名称', '元数据', '第五个'],
  }, { gate })
  assert.equal(added.ok, true)
  const e = added.entry
  assert.ok(SEMANTIC_CATEGORIES.includes(e.category), '非法 category 必须回退到白名单')
  assert.ok(clean(e.displayTitle) && clean(e.brief))
  assert.ok(!e.displayTitle.includes('\\') && !e.displayTitle.includes('B:'))
  assert.ok(e.displayTitle.length >= MIN_DISPLAY_TITLE_CHARS && e.displayTitle.length <= MAX_DISPLAY_TITLE_CHARS)
  assert.ok(e.brief.length <= MAX_BRIEF_CHARS)
  assert.ok(e.tags.length >= 1 && e.tags.length <= MAX_DISPLAY_TAGS)
  assert.equal(new Set(e.tags).size, e.tags.length)
  assert.equal(e.content, '原始正文 **不得改写** `x`。', '原文不得被展示清洗改写')
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8')).entries.find((row) => row.id === e.id)
  assert.deepEqual([persisted.displayTitle, persisted.brief, persisted.category, persisted.tags],
    [e.displayTitle, e.brief, e.category, e.tags], '4 个字段必须真实落盘透传')
  assert.equal(persisted.content, e.content)

  // review-service 的 list/search 也提供干净投影；restore 透传展示字段。
  const service = createReviewService({ store })
  const listed = service.list({}, { limit: 10 })
  assert.ok(listed.ok && listed.entries.every((row) => row.displayTitle && row.brief && row.category && Array.isArray(row.tags)))
  const found = service.search({}, { q: '原始正文', limit: 10 })
  assert.ok(found.ok && found.entries.some((row) => row.id === e.id && row.displayTitle === e.displayTitle))
  assert.equal(store.verify(e.id, { gate, reason: '测试确认' }).ok, true)
  assert.equal(store.archive(e.id, { gate, reason: '测试归档' }).ok, true)
  const restored = service.restore({}, e.id, '测试恢复')
  assert.equal(restored.ok, true)
  assert.deepEqual([restored.entry.displayTitle, restored.entry.brief, restored.entry.category, restored.entry.tags],
    [e.displayTitle, e.brief, e.category, e.tags], '恢复必须沿用原展示字段')

  // 锁定旧条目 + store.all() 快照回写：不得改动锁定行（包括不把兜底字段写进去）。
  assert.equal(store.setLock('mem-legacy-0001', true, { gate, reason: '锁定' }).ok, true)
  const rawLocked = JSON.parse(fs.readFileSync(file, 'utf8')).entries.find((row) => row.id === 'mem-legacy-0001')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.find((row) => row.id === 'mem-legacy-0001').displayTitle !== undefined, true,
    '显式锁定写事务会补齐展示字段，但内容不变')
  const snapshot = { version: 1, entries: store.all() }
  const replaced = store.replaceSnapshot(snapshot, { gate })
  assert.notEqual(replaced.code, 'LOCKED', '来自读投影的快照不得误判为改动锁定行')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).entries.find((row) => row.id === rawLocked.id).content, bare.content)
} finally {
  store.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

function searchRow(s, id) {
  return s.search({ q: '用户偏好 先给结论' }).find((row) => row.id === id)?.id
}

// 纯函数边界：缺字段/脏字段的投影确定性且不改入参。
const legacy = { layer: 'M3', title: '`core/demo.mjs` 架构拍板 **冻结**', content: '决定采用双仓同步架构。' }
const before = JSON.stringify(legacy)
const one = presentEntry(legacy)
const two = presentEntry(legacy)
assert.deepEqual(one, two)
assert.equal(JSON.stringify(legacy), before)
assert.equal(one.category, '架构与决议')
assert.ok(clean(one.displayTitle) && clean(one.brief))
assert.deepEqual(resolveDisplayMeta(legacy), { displayTitle: one.displayTitle, brief: one.brief, category: one.category, tags: one.tags })

console.log(JSON.stringify({
  test: 'semantic-meta', status: 'PASS',
  categories: SEMANTIC_CATEGORIES.length, legacyReadFallback: true, rawUnchanged: true,
  revisionDecoupled: true, writePassthrough: true, restoreCarriesMeta: true, lockedSnapshotSafe: true,
}, null, 2))
