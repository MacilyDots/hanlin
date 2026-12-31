// Shared Hanlin memory model. Pure logic; no host or Mnemon dependency.
import { searchBm25, searchWithIndex } from './retrieval.mjs'
export const MEMORY_LAYERS = Object.freeze(['M0', 'M1', 'M2', 'M3', 'M4'])
export const MEMORY_TYPES = Object.freeze(['Fact', 'Claim', 'Hypothesis', 'Decision', 'Rule'])
export const MEMORY_KINDS = Object.freeze(['Claim', 'Fact', 'Hypothesis', 'Decision', 'Verdict', 'Rule'])
export const VERIFICATION_STATES = Object.freeze(['Unverified', 'Supported', 'Verified', 'Refuted', 'Disputed'])
export const LIFECYCLE_STATES = Object.freeze(['Draft', 'Active', 'Superseded', 'Expired', 'Archived'])
export const APPROVAL_STATES = Object.freeze(['Pending', 'Approved', 'Rejected', 'NotRequired'])
export const MEMORY_STATUSES = Object.freeze(['candidate', 'active', 'superseded', 'archived', 'invalid'])
export const VERIFY_STATES = Object.freeze(['unverified', 'verified', 'disputed'])
export const ACTORS = Object.freeze(['user', 'model', 'system'])
export const SOURCE_KINDS = Object.freeze(['session_ref', 'summary_version', 'project_fact', 'task', 'idea', 'rule', 'manual'])
export const MAX_CONTENT_CHARS = 2000
export const MAX_TITLE_CHARS = 160
// 4 个纯人类展示字段与 6 大语义分类白名单。它们与原文解耦：
// 只影响展示，不参与检索、权限、时间有效性判定，也不得反向改写 content。
export const SEMANTIC_CATEGORIES = Object.freeze([
  '原则与偏好', '架构与决议', '工程避坑', '研究与创作', '工具与环境', '线索与待办',
])
export const DEFAULT_SEMANTIC_CATEGORY = '工具与环境'
export const MIN_DISPLAY_TITLE_CHARS = 6
export const MAX_DISPLAY_TITLE_CHARS = 16
export const MAX_BRIEF_CHARS = 80
export const MAX_DISPLAY_TAGS = 4
export const MAX_DISPLAY_TAG_CHARS = 12
export const DISPLAY_FIELDS = Object.freeze(['displayTitle', 'brief', 'category', 'tags'])

export function lifecycleOfStatus(status) {
  return ({ candidate: 'Draft', active: 'Active', superseded: 'Superseded', archived: 'Archived', invalid: 'Expired' })[status] ?? 'Draft'
}
export function statusOfLifecycle(lifecycle) {
  return ({ Draft: 'candidate', Active: 'active', Superseded: 'superseded', Archived: 'archived', Expired: 'invalid' })[lifecycle] ?? 'candidate'
}
export function verificationOfLegacy(verified) {
  return ({ unverified: 'Unverified', verified: 'Verified', disputed: 'Disputed' })[verified] ?? 'Unverified'
}
export function legacyOfVerification(verification) {
  return ({ Unverified: 'unverified', Supported: 'unverified', Verified: 'verified', Refuted: 'disputed', Disputed: 'disputed' })[verification] ?? 'unverified'
}

const obj = (v) => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
const int = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null)

export function memoryFail(code, message) {
  const e = new Error(message)
  e.code = code
  return e
}

export function layerAllowsType(layer, type) {
  if (!MEMORY_LAYERS.includes(layer) || !MEMORY_KINDS.includes(type)) return false
  if (layer === 'M0') return type === 'Fact' || type === 'Claim'
  if (layer === 'M4') return type === 'Rule'
  if (layer === 'M3') return type !== 'Rule'
  return true
}

export function normalizeSource(src) {
  if (!obj(src) || !SOURCE_KINDS.includes(src.kind)) throw memoryFail('INVALID', '来源类型无效')
  const out = { kind: src.kind }
  if (str(src.sessionId)) out.sessionId = str(src.sessionId).slice(0, 120)
  if (int(src.seq) !== null) out.seq = int(src.seq)
  if (str(src.versionId)) out.versionId = str(src.versionId).slice(0, 120)
  if (str(src.projectId)) out.projectId = str(src.projectId).slice(0, 120)
  if (str(src.taskId)) out.taskId = str(src.taskId).slice(0, 120)
  if (str(src.ideaId)) out.ideaId = str(src.ideaId).slice(0, 120)
  if (str(src.ref)) out.ref = str(src.ref).slice(0, 160)
  if (str(src.note)) out.note = str(src.note).slice(0, 200)
  return out
}

const charsOf = (value) => Array.from(String(value ?? ''))
const clipChars = (value, max) => charsOf(value).slice(0, Math.max(0, max)).join('')

/** 去掉 Markdown 装饰符号（星号、反引号、标题/列表/引用前缀、链接语法），只保留可读文本。 */
export function cleanDisplayText(value) {
  if (typeof value !== 'string') return ''
  let s = value.normalize('NFC')
  s = s.replace(/```[\s\S]*?```/g, ' ').replace(/`([^`]*)`/g, '$1').replace(/`/g, '')
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  s = s.replace(/\*\*|__|~~/g, '')
  s = s.replace(/^\s{0,3}(?:#{1,6}\s*|>\s?|[-+•]\s+|\d+[.)]\s+)/gm, '')
  s = s.replace(/[*`~]/g, '')
  return s.replace(/\s+/g, ' ').trim()
}

const ABSOLUTE_PATH_PREFIX = /^["'“”‘’]?(?:[A-Za-z]:[\\/]|\\\\|~?[\\/])(?:[^\s，。；;：:、]+[\\/]?)+(?:\s+|[：:，,、\-—]\s*)?/
const RELATIVE_PATH_PREFIX = /^["'“”‘’]?(?:\.{1,2}[\\/])?(?:[\w.@-]+[\\/])+[\w.@-]+\.[A-Za-z0-9]{1,8}(?=$|[\s：:，,。；;、])[\s：:，。；;、\-—]*/

/** displayTitle 不得以绝对/相对路径开头；仅剥离前缀，不删正文中的技术名词。 */
export function stripDisplayPathPrefix(value) {
  const cleaned = cleanDisplayText(value)
  return cleaned.replace(ABSOLUTE_PATH_PREFIX, '').replace(RELATIVE_PATH_PREFIX, '').trim()
}

const EMBEDDED_PATH = /(?:(?<![\w.@-])[A-Za-z]:[\\/]|(?<![\w.@-])\\\\|(?<![\w.@-])~?[\\/])(?:[^\s，。；;：:、]+[\\/]?)+(?:[\w.@-]+\.[A-Za-z0-9]{1,8})?/gu

// 展示标题里不留任何绝对路径/盘符片段（正文中的路径不受影响）。
function stripPathsForTitle(value) {
  return trimTitleEdges(value.replace(EMBEDDED_PATH, ' ').replace(/\s+/g, ' '))
}

const CATEGORY_HINTS = [
  ['线索与待办', /待办|待续|待定|待研究|未结|后续|下一步|跟进|TODO|todo|未完成|计划中|以后再说|改天再说|待确认|待补/gu],
  ['原则与偏好', /偏好|铁律|原则|习惯|人格|沟通|审美|口吻|语气|称呼|身份|用户要求|用户希望|用户喜欢|用户不喜欢|风格|红线|禁止|不得|必须/gu],
  ['工程避坑', /踩坑|坑点|故障|报错|失败|异常|修复|回归|测试|复盘|教训|bug|Bug|BUG|超时|OOM|权限|兼容|回滚|发布纪律|纪律|死锁|崩溃|注意/gu],
  ['架构与决议', /架构|决议|拍板|边界|设计|方案|决策|裁决|替代|采用|确定|分层|协议|契约|发布|路线|系统|模块|双仓|版本|迁移/gu],
  ['研究与创作', /论文|科研|研究|临床|文献|实验|假设|小说|创作|素材|写作|故事|角色|设定|剧情|美术|绘画|投稿|审稿/gu],
  ['工具与环境', /本机|工具|环境|路径|配置|网关|模型|Magpie|Node|Python|版本|安装|目录|磁盘|GPU|硬件|端口|PowerShell|Windows|DSH|插件|命令|脚本/gu],
]

/** 旧条目没有 category 时的确定性启发式回退；同分按上表顺序，无命中按记忆层级给默认值。 */
export function inferSemanticCategory(entry) {
  const src = obj(entry) ? entry : {}
  const text = [
    typeof src.displayTitle === 'string' ? src.displayTitle : '',
    typeof src.title === 'string' ? src.title : '',
    typeof src.content === 'string' ? src.content : '',
    Array.isArray(src.tags) ? src.tags.filter((t) => typeof t === 'string').join(' ') : '',
  ].join(' ')
  let best = null
  let bestScore = 0
  for (const [category, pattern] of CATEGORY_HINTS) {
    const hits = text.match(pattern)
    const score = hits ? hits.length : 0
    if (score > bestScore) { best = category; bestScore = score }
  }
  if (best) return best
  if (src.layer === 'M4' || src.layer === 'M1') return '原则与偏好'
  if (src.layer === 'M3') return '架构与决议'
  return DEFAULT_SEMANTIC_CATEGORY
}

/** tags 归一：数组或分隔字符串 → 去重后的 1–4 个短词（空数组表示无有效标签）。 */
export function normalizeDisplayTags(value) {
  const raw = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(/[，,、;；\s]+/) : [])
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    let tag = cleanDisplayText(item).replace(/^[#\s]+/, '').replace(/\s+/g, '')
    tag = tag.replace(/^[，,、;；]+|[，,、;；]+$/g, '')
    tag = clipChars(tag, MAX_DISPLAY_TAG_CHARS).replace(/[，,、;；]+$/g, '')
    if (!tag || out.includes(tag)) continue
    out.push(tag)
    if (out.length >= MAX_DISPLAY_TAGS) break
  }
  return out
}

function padDisplayTitle(title, category) {
  let out = title
  for (const suffix of [`·${category}`, '·记忆']) {
    if (charsOf(out).length >= MIN_DISPLAY_TITLE_CHARS) break
    out = clipChars(out + suffix, MAX_DISPLAY_TITLE_CHARS)
  }
  while (charsOf(out).length < MIN_DISPLAY_TITLE_CHARS) out += '…'
  return clipChars(out, MAX_DISPLAY_TITLE_CHARS)
}

function trimTitleEdges(value) {
  return value.replace(/^[\s，,、；;：:\-—]+|[\s，,、；;：:\-—]+$/g, '').trim()
}

function extractStructuredPayload(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed = JSON.parse(trimmed)
    if (!obj(parsed)) return null
    const container = obj(parsed.candidate) ? parsed.candidate : parsed
    const summary = typeof container.summary === 'string' && container.summary.trim() ? container.summary.trim() : ''
    const body = typeof container.body === 'string' && container.body.trim()
      ? container.body.trim()
      : (typeof container.text === 'string' && container.text.trim() ? container.text.trim() : '')
    const evidence = container.evidence ?? parsed.evidence ?? null
    const category = typeof container.category === 'string' && SEMANTIC_CATEGORIES.includes(container.category)
      ? container.category
      : (typeof parsed.category === 'string' && SEMANTIC_CATEGORIES.includes(parsed.category) ? parsed.category : null)
    if (!summary && !body && !evidence) return null
    return { summary, body, evidence, category }
  } catch {
    return null
  }
}

function extractStructuredSummary(raw) {
  return extractStructuredPayload(raw)?.summary ?? ''
}

export function normalizeEvidence(evidence, source) {
  if (Array.isArray(evidence)) {
    const items = evidence
      .filter((item) => item !== null && item !== undefined && item !== '')
      .slice(0, 16)
      .map((item) => (typeof item === 'string' ? { ref: item.slice(0, 200) } : (obj(item) ? { ...item } : { ref: String(item).slice(0, 200) })))
    if (items.length > 0) return items
  } else if (obj(evidence)) {
    return { ...evidence }
  } else if (typeof evidence === 'string' && evidence.trim()) {
    return { ref: evidence.trim().slice(0, 240) }
  }
  const src = obj(source) ? source : { kind: 'manual' }
  return {
    kind: src.kind ?? 'manual',
    ...(str(src.ref) ? { ref: str(src.ref) } : {}),
    ...(str(src.sessionId) ? { sessionId: str(src.sessionId) } : {}),
    ...(str(src.versionId) ? { versionId: str(src.versionId) } : {}),
    ...(str(src.taskId) ? { taskId: str(src.taskId) } : {}),
  }
}

export function normalizeLifecycleTimestamps(entry, at = Date.now()) {
  const lifecycle = LIFECYCLE_STATES.includes(entry.lifecycle)
    ? entry.lifecycle
    : lifecycleOfStatus(entry.status)
  const status = statusOfLifecycle(lifecycle)
  let invalidAt = int(entry.invalidAt) ?? null
  let archivedAt = int(entry.archivedAt) ?? null
  let expiredAt = int(entry.expiredAt) ?? null
  if (lifecycle === 'Superseded' || lifecycle === 'Expired') {
    if (invalidAt === null) invalidAt = at
    if (expiredAt === null) expiredAt = invalidAt
  } else if (lifecycle === 'Archived') {
    if (archivedAt === null) archivedAt = at
    if (expiredAt === null) expiredAt = archivedAt
  } else if (lifecycle === 'Active' || lifecycle === 'Draft') {
    invalidAt = null
    archivedAt = null
    expiredAt = null
  }
  return { lifecycle, status, invalidAt, archivedAt, expiredAt }
}

function deriveDisplayTitle(entry, category) {
  const structuredSummary = extractStructuredSummary(entry?.content)
  const rawTitle = cleanDisplayText(entry?.title)
  const titleSource = rawTitle && !(rawTitle.startsWith('{') && structuredSummary) ? rawTitle : (structuredSummary || cleanDisplayText(entry?.content))
  const raw = stripPathsForTitle(titleSource) || '记忆条目'
  const unpathed = stripDisplayPathPrefix(raw) || raw
  const clause = unpathed.split(/[。！？!?；;\n]/)[0] || unpathed
  let title = trimTitleEdges(clipChars(clause, MAX_DISPLAY_TITLE_CHARS))
  if (!title) title = '记忆条目'
  return padDisplayTitle(title, category)
}

function fitDisplayTitle(raw, entry, category) {
  if (typeof raw === 'string' && raw.trim()) {
    const cleaned = stripDisplayPathPrefix(stripPathsForTitle(cleanDisplayText(raw)))
    if (cleaned) {
      if (charsOf(cleaned).length >= MIN_DISPLAY_TITLE_CHARS) {
        return trimTitleEdges(clipChars(cleaned, MAX_DISPLAY_TITLE_CHARS)) || deriveDisplayTitle(entry, category)
      }
      return padDisplayTitle(clipChars(cleaned, MAX_DISPLAY_TITLE_CHARS), category)
    }
  }
  return deriveDisplayTitle(entry, category)
}

function deriveDisplayBrief(entry) {
  const structuredSummary = extractStructuredSummary(entry?.content)
  let text = cleanDisplayText(structuredSummary || entry?.content) || cleanDisplayText(entry?.title) || '暂无简介'
  if (charsOf(text).length > MAX_BRIEF_CHARS) {
    text = `${clipChars(text, MAX_BRIEF_CHARS - 1).trimEnd()}…`
  }
  return text
}

/**
 * 纯确定性投影：输出总是带齐 4 个干净展示字段。
 * 已存在的合法字段优先（只做清洗/截断），缺失或非法的字段由 title/content/layer 回退。
 */
export function resolveDisplayMeta(entry) {
  const src = obj(entry) ? entry : {}
  const category = SEMANTIC_CATEGORIES.includes(src.category) ? src.category : inferSemanticCategory(src)
  const displayTitle = fitDisplayTitle(src.displayTitle, src, category)
  let brief = typeof src.brief === 'string' ? cleanDisplayText(src.brief) : ''
  if (!brief) brief = deriveDisplayBrief(src)
  else if (charsOf(brief).length > MAX_BRIEF_CHARS) {
    brief = `${clipChars(brief, MAX_BRIEF_CHARS - 1).trimEnd()}…`
  }
  const tags = normalizeDisplayTags(src.tags)
  return { displayTitle, brief, category, tags: tags.length ? tags : [category] }
}

/** 读出投影：返回带兜底展示与一等结构化字段的浅拷贝，不修改入参、不回写磁盘。 */
export function presentEntry(entry) {
  if (!obj(entry)) return entry
  const meta = resolveDisplayMeta(entry)
  const unpacked = extractStructuredPayload(entry.content)
  const summary = str(entry.summary) ?? (unpacked?.summary || meta.brief)
  const body = str(entry.body) ?? (unpacked?.body || unpacked?.summary || (typeof entry.content === 'string' ? entry.content : ''))
  const evidence = entry.evidence !== undefined && entry.evidence !== null
    ? entry.evidence
    : normalizeEvidence(unpacked?.evidence, entry.source)
  return { ...entry, ...meta, summary, body, evidence }
}

export function normalizeEntry(input, now = Date.now()) {
  if (!obj(input)) throw memoryFail('INVALID', '记忆必须是对象')
  const layer = str(input.layer)
  const kindRaw = str(input.kind) ?? str(input.type)
  if (!MEMORY_LAYERS.includes(layer)) throw memoryFail('INVALID', `层级无效：${layer}`)
  if (!MEMORY_KINDS.includes(kindRaw)) throw memoryFail('INVALID', `类型无效：${kindRaw}`)
  if (!layerAllowsType(layer, kindRaw)) throw memoryFail('INVALID', `层级 ${layer} 不允许类型 ${kindRaw}`)
  const rawContent = str(input.content)
  const rawBody = str(input.body)
  const rawSummary = str(input.summary)
  const unpacked = rawContent ? extractStructuredPayload(rawContent) : null
  // 停止新写入路径生成 content 套娃 JSON：若输入为历史 JSON 包装，自动解包成一等字段。
  const normalizedBody = (rawBody ?? (unpacked ? (unpacked.body || unpacked.summary) : rawContent) ?? rawSummary ?? '').slice(0, MAX_CONTENT_CHARS)
  const content = (unpacked ? (unpacked.body || unpacked.summary) : (rawContent ?? normalizedBody)).slice(0, MAX_CONTENT_CHARS)
  if (!content) throw memoryFail('INVALID', '记忆缺 content')
  const actor = ACTORS.includes(input.actor) ? input.actor : 'user'
  const source = normalizeSource(input.source ?? { kind: 'manual', by: actor })
  const title = (str(input.title) ?? (rawSummary || unpacked?.summary || content)).slice(0, MAX_TITLE_CHARS)
  const at = int(input.createdAt) ?? now
  // Trusted invariant: model-authored entries cannot claim authority or lock state.
  const isCandidateActor = actor === 'model' || actor === 'system'
  const rawLifecycle = isCandidateActor ? 'Draft'
    : (LIFECYCLE_STATES.includes(input.lifecycle) ? input.lifecycle
      : (MEMORY_STATUSES.includes(input.status) ? lifecycleOfStatus(input.status) : 'Active'))
  const verification = isCandidateActor ? 'Unverified'
    : (VERIFICATION_STATES.includes(input.verification) ? input.verification
      : (VERIFY_STATES.includes(input.verified) ? verificationOfLegacy(input.verified) : 'Unverified'))
  const approval = isCandidateActor ? 'Pending'
    : (APPROVAL_STATES.includes(input.approval) ? input.approval : 'NotRequired')
  const locked = isCandidateActor ? false : input.locked === true
  const projectId = str(input.projectId)
  const scope = actor === 'user' && input.scope === 'global' ? 'global' : 'project'
  const lifecycleMeta = normalizeLifecycleTimestamps({
    lifecycle: rawLifecycle,
    status: statusOfLifecycle(rawLifecycle),
    invalidAt: input.invalidAt,
    archivedAt: input.archivedAt,
    expiredAt: input.expiredAt,
  }, at)
  // 4 个展示字段与一等结构化字段（summary/body/category/evidence）在写入时统一生成。
  const display = resolveDisplayMeta({
    ...input,
    category: SEMANTIC_CATEGORIES.includes(input.category) ? input.category : (unpacked?.category ?? input.category),
    layer,
    kind: kindRaw,
    title,
    content,
  })
  const summary = (rawSummary ?? unpacked?.summary ?? display.brief).slice(0, MAX_CONTENT_CHARS)
  const evidence = normalizeEvidence(input.evidence ?? unpacked?.evidence, source)
  return {
    id: str(input.id) ?? null,
    logicalId: str(input.logicalId) ?? null,
    layer, kind: kindRaw, type: kindRaw,
    scope,
    projectId, sessionId: str(input.sessionId),
    // D3：允许从 source.taskId 派生任务关联，供 source.kind='task' 的任务状态回溯。
    taskId: str(input.taskId) ?? (source.kind === 'task' ? str(source.taskId) : null),
    title, content, summary, body: normalizedBody || content, evidence, source, actor,
    lifecycle: lifecycleMeta.lifecycle,
    verification,
    approval,
    status: lifecycleMeta.status,
    verified: legacyOfVerification(verification),
    version: Number.isSafeInteger(input.version) && input.version > 0 ? input.version : 1,
    supersedes: str(input.supersedes), supersededBy: str(input.supersededBy),
    locked,
    lockedBy: locked ? (str(input.lockedBy) ?? actor) : null,
    lockedAt: locked ? (int(input.lockedAt) ?? at) : null,
    validAt: int(input.validAt) ?? at,
    invalidAt: lifecycleMeta.invalidAt,
    archivedAt: lifecycleMeta.archivedAt,
    createdAt: at,
    expiredAt: lifecycleMeta.expiredAt,
    updatedAt: int(input.updatedAt) ?? at,
    archiveReason: str(input.archiveReason),
    changeReason: str(input.changeReason),
    ...display,
  }
}

export function validateEntry(e) {
  if (!obj(e)) throw memoryFail('CORRUPT', '记忆条目不是对象')
  if (!str(e.id)) throw memoryFail('CORRUPT', '缺 id')
  if (!MEMORY_LAYERS.includes(e.layer)) throw memoryFail('CORRUPT', `层级无效：${e.layer}`)
  if (!MEMORY_KINDS.includes(e.type)) throw memoryFail('CORRUPT', `类型无效：${e.type}`)
  if (!layerAllowsType(e.layer, e.type)) throw memoryFail('CORRUPT', `层级/类型不匹配：${e.layer}/${e.type}`)
  if (!str(e.content)) throw memoryFail('CORRUPT', '缺 content')
  if (!MEMORY_STATUSES.includes(e.status)) throw memoryFail('CORRUPT', `状态无效：${e.status}`)
  if (!VERIFY_STATES.includes(e.verified)) throw memoryFail('CORRUPT', `验证状态无效：${e.verified}`)
  if (!MEMORY_KINDS.includes(e.kind ?? e.type)) throw memoryFail('CORRUPT', `kind 无效：${e.kind ?? e.type}`)
  for (const field of ['lifecycle', 'verification', 'approval']) {
    const enums = { lifecycle: LIFECYCLE_STATES, verification: VERIFICATION_STATES, approval: APPROVAL_STATES }
    if (e[field] !== undefined && !enums[field].includes(e[field])) throw memoryFail('CORRUPT', `${field} 无效：${e[field]}`)
  }
  for (const k of ['validAt', 'invalidAt', 'archivedAt', 'createdAt', 'expiredAt', 'updatedAt']) {
    if (e[k] !== undefined && e[k] !== null && !Number.isSafeInteger(e[k])) throw memoryFail('CORRUPT', `${k} 必须是整数时间戳`)
  }
  const approvedByUser = e.approval === 'Approved' && e.approvedBy === 'user'
  // SECURITY: authority is a persisted invariant, not just a write-time check.
  // This blocks corrupt/imported rows from becoming user-approved or locked.
  if (e.actor === 'system') {
    if (e.lifecycle === 'Active' || e.verification === 'Verified' || e.approval === 'Approved'
      || e.status === 'active' || e.verified === 'verified') {
      throw memoryFail('CORRUPT', 'system 记忆不得获得用户级批准状态')
    }
    if (e.locked === true || e.lockedBy !== null || e.lockedAt !== null) {
      throw memoryFail('CORRUPT', 'system 记忆不得自带锁定状态')
    }
  }
  if (e.actor === 'model' && !approvedByUser) {
    if (e.lifecycle === 'Active' || e.verification === 'Verified' || e.approval === 'Approved'
      || e.status === 'active' || e.verified === 'verified') {
      throw memoryFail('CORRUPT', '未经用户批准的模型记忆不得为 Active/Verified/Approved')
    }
    if (e.locked === true || e.lockedBy !== null || e.lockedAt !== null) {
      throw memoryFail('CORRUPT', '模型生成的候选不得自带锁定状态')
    }
  }
  if (e.approvedBy !== undefined && e.approvedBy !== null && e.approvedBy !== 'user') {
    throw memoryFail('CORRUPT', `approvedBy 无效：${e.approvedBy}`)
  }
  if (e.approval === 'Approved' && e.approvedBy !== 'user') {
    throw memoryFail('CORRUPT', '只有用户批准记录可以标记 Approved')
  }
  if (e.scope !== undefined && !['project', 'global'].includes(e.scope)) {
    throw memoryFail('CORRUPT', `scope 无效：${e.scope}`)
  }
  if (e.scope === 'global') {
    if (e.layer !== 'M4') throw memoryFail('CORRUPT', '只有 M4 规则可以设为全局范围')
    if (e.projectId !== null && e.projectId !== undefined) throw memoryFail('CORRUPT', '全局规则不得绑定项目')
    if (e.approvedBy !== 'user') throw memoryFail('CORRUPT', '全局规则必须有用户授权')
  }
  if (!ACTORS.includes(e.actor)) throw memoryFail('CORRUPT', `写入主体无效：${e.actor}`)
  if (!Number.isSafeInteger(e.version) || e.version < 1) throw memoryFail('CORRUPT', 'version 非法')
  if (typeof e.locked !== 'boolean') throw memoryFail('CORRUPT', 'locked 必须是布尔值')
  normalizeSource(e.source)
  if ((e.status === 'candidate' || e.status === 'archived') && e.verified === 'verified') {
    throw memoryFail('CORRUPT', `${e.status} 记忆不应带 verified`)
  }
  return true
}

export function dedupeKeyOf(e) {
  const norm = String(e?.content ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
  return [e?.layer ?? '', e?.type ?? '', e?.projectId ?? '', norm].join('|')
}

export function isConflict(a, b) {
  if (!a || !b || a.id === b.id) return false
  if (a.layer !== b.layer || a.type !== b.type) return false
  if ((a.projectId ?? '') !== (b.projectId ?? '')) return false
  if (a.logicalId && b.logicalId && a.logicalId === b.logicalId) return false
  if (['superseded', 'archived', 'invalid'].includes(a.status) || ['superseded', 'archived', 'invalid'].includes(b.status)) return false
  if (a.content.trim() === b.content.trim()) return false
  const ta = new Set(tokenize(`${a.title ?? ''} ${a.content ?? ''}`))
  let shared = 0
  for (const t of tokenize(`${b.title ?? ''} ${b.content ?? ''}`)) {
    if (ta.has(t)) shared += 1
    if (shared >= 2) return true
  }
  return false
}

export function tokenize(text) {
  const s = String(text ?? '').toLowerCase()
  const tokens = new Set()
  for (const w of s.match(/[a-z0-9_][a-z0-9_-]*/g) ?? []) tokens.add(w)
  const cjk = s.replace(/[^\u4e00-\u9fff]/g, '')
  for (let i = 0; i < cjk.length; i += 1) {
    tokens.add(cjk[i])
    if (i + 1 < cjk.length) tokens.add(cjk.slice(i, i + 2))
  }
  return [...tokens]
}

function businessEnd(e) {
  // Archive time is not business invalidation. Only invalidAt ends business validity.
  return Number.isSafeInteger(e.invalidAt) ? e.invalidAt : null
}

/** Business-time validity. Historical superseded entries remain visible for past t. */
export function effectiveAt(entry, t) {
  if (!entry) return false
  if (!Number.isSafeInteger(entry.validAt) || entry.validAt > t) return false
  const end = businessEnd(entry)
  return !(Number.isSafeInteger(end) && t >= end)
}

/** System-time knowledge: what the system knew at t. */
export function knownAt(entry, t) {
  return !!entry && Number.isSafeInteger(entry.createdAt) && entry.createdAt <= t
    && !(Number.isSafeInteger(entry.expiredAt) && entry.expiredAt <= t)
}

/** Current view: active + business-valid only. */
export function currentView(entries, now = Date.now()) {
  return (Array.isArray(entries) ? entries : []).filter((e) => e
    && (e.lifecycle ?? lifecycleOfStatus(e.status)) === 'Active'
    && (e.status === 'active')
    && effectiveAt(e, now))
}

export function queryAsOf(entries, t, mode = 'effective') {
  if (!Number.isSafeInteger(t)) return []
  const rows = Array.isArray(entries) ? entries : []
  return mode === 'known'
    ? rows.filter((e) => knownAt(e, t))
    : rows.filter((e) => effectiveAt(e, t))
}

export function queryBitemporal(entries, { t, mode = 'current', now = Date.now() } = {}) {
  const rows = Array.isArray(entries) ? entries : []
  if (mode === 'current') return { ok: true, view: 'current', entries: currentView(rows, now) }
  if (!Number.isSafeInteger(t)) return { ok: false, code: 'INVALID_TIME', entries: [] }
  if (mode === 'known' && rows.length > 0 && !rows.some((e) => Number.isSafeInteger(e.createdAt) && e.createdAt <= t)) {
    return { ok: false, code: 'INSUFFICIENT_HISTORY', entries: [] }
  }
  return { ok: true, view: mode, entries: queryAsOf(rows, t, mode) }
}

export function buildIndex(entries) {
  const inverted = new Map()
  for (const e of entries) {
    const text = `${e.title ?? ''} ${e.content ?? ''} ${e.projectId ?? ''} ${e.type} ${e.layer}`
    for (const t of tokenize(text)) {
      if (!inverted.has(t)) inverted.set(t, new Set())
      inverted.get(t).add(e.id)
    }
  }
  return inverted
}

export function searchEntries(entries, query = {}, trustedIndex = null) {
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50))
  const q = str(query.q)
  const rows = (Array.isArray(entries) ? entries : []).filter((e) => {
    if (!e) return false
    if (query.projectId && e.projectId !== query.projectId) return false
    if (query.sessionId && e.sessionId !== query.sessionId && e.source?.sessionId !== query.sessionId) return false
    if (query.taskId && e.taskId !== query.taskId) return false
    if (query.type && e.type !== query.type) return false
    if (query.status && e.status !== query.status) return false
    if (query.layer && e.layer !== query.layer) return false
    if (Number.isFinite(query.from) && e.updatedAt < query.from) return false
    if (Number.isFinite(query.to) && e.updatedAt > query.to) return false
    return true
  })
  // RATIONALE：权限与过滤先做完，再交给检索打分；索引不会跨授权共享。
  if (trustedIndex && trustedIndex.entryCount === rows.length
    && trustedIndex.entries.every((entry, i) => entry.id === rows[i]?.id)) {
    // 仅信任调用方单独传入的内部索引；查询参数里的 index 一律忽略，避免跨权限索引注入。
    return searchWithIndex(trustedIndex, { ...query, q: q ?? '', limit })
  }
  return searchBm25(rows, { ...query, q: q ?? '', limit })
}

/** v0.1.1 原算法，保留用于 A/B 对照与可解释回退。 */
export function searchEntriesLegacy(entries, query = {}) {
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50))
  const q = str(query.q)
  const tokens = q ? tokenize(q) : []
  // 原门槛只数"命中 token 数 ≥ min(2, tokens.length)"，
  // 中文长查询靠单字（的/是/理/制）就能凑够 2 个，导致完全无关的条目被召回。
  // 改为区分度门槛：必须有中文 bigram / 长度≥3 的 ASCII 词命中，
  // 或命中查询里的标识符字面量；否则要求覆盖率 ≥ minCoverage（默认 0.2）。
  const strong = new Set(tokens.filter((t) => (/[\u4e00-\u9fff]/.test(t) ? [...t].length >= 2 : t.length >= 3)))
  const literals = q ? (q.match(/[A-Za-z][A-Za-z0-9_.\-:/\\]{2,}/g) ?? []).map((s) => s.toLowerCase()) : []
  const minCoverage = Number.isFinite(query.minCoverage) ? query.minCoverage : 0.2
  const scored = []
  for (const e of entries) {
    if (query.projectId && e.projectId !== query.projectId) continue
    if (query.sessionId && e.sessionId !== query.sessionId && e.source?.sessionId !== query.sessionId) continue
    if (query.taskId && e.taskId !== query.taskId) continue
    if (query.type && e.type !== query.type) continue
    if (query.status && e.status !== query.status) continue
    if (query.layer && e.layer !== query.layer) continue
    if (Number.isFinite(query.from) && e.updatedAt < query.from) continue
    if (Number.isFinite(query.to) && e.updatedAt > query.to) continue
    let score = 0
    let coverage = 1
    let exactMatch = false
    if (tokens.length > 0) {
      const text = `${e.title ?? ''} ${e.content ?? ''}`.toLowerCase()
      let matched = 0
      let strongMatched = 0
      for (const t of tokens) {
        if (!text.includes(t)) continue
        matched += 1
        if (strong.has(t)) strongMatched += 1
      }
      for (const lit of literals) { if (text.includes(lit)) { exactMatch = true; break } }
      coverage = matched / tokens.length
      if (!exactMatch && strongMatched === 0 && coverage < minCoverage) continue
      score = matched
    } else score = 1
    if (e.status === 'active') score += 2
    if (e.verified === 'verified') score += 2
    if (e.locked) score += 1
    scored.push({ entry: e, score, coverage: Number(coverage.toFixed(3)), exactMatch })
  }
  scored.sort((a, b) => (b.score - a.score) || (b.entry.updatedAt - a.entry.updatedAt))
  return scored.slice(0, limit).map((x) => ({
    ...x.entry, score: x.score, coverage: x.coverage, exactMatch: x.exactMatch, engine: 'lexical-v1',
  }))
}
