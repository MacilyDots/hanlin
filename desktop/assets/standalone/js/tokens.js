// Single source of truth for Hanlin standalone tokens, labels, display metadata,
// active-surface filtering, and pure formatting helpers. Zero host/React dependencies.

export const VIZ_SHELL_STATE = 'qingdai'
export const BRAND_LOGO_SRC = '/static/favicon.svg?v=6'

export const PREFS_STORAGE_KEY = 'hanlin_standalone_prefs_v2'
export const LEGACY_PREFS_KEY = 'hanlin_standalone_prefs_v1'
export const THEME_KEY = 'hanlin_standalone_theme'
export const LAST_VIEW_KEY = 'hanlin_last_view'
export const SCAN_PREVIEW_KEY = 'hanlin_scan_preview'

export const SIZE_OPTIONS = Object.freeze([
  Object.freeze({ value: '14', px: '14px', label: '偏小' }),
  Object.freeze({ value: '15.5', px: '15.5px', label: '标准' }),
  Object.freeze({ value: '17', px: '17px', label: '舒朗' }),
  Object.freeze({ value: '19', px: '19px', label: '大字' }),
])

export const FONT_OPTIONS = Object.freeze([
  Object.freeze({ id: 'song', label: '明体书卷', stack: '"Hanlin Ming", "Noto Serif SC", "Songti SC", "STSong", "SimSun", serif' }),
  Object.freeze({ id: 'sans', label: '现代无衬线', stack: '"Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", system-ui, sans-serif' }),
  Object.freeze({ id: 'fangsong', label: '仿宋手札', stack: '"FangSong", "仿宋", "STFangsong", "Hanlin Ming", "Noto Serif SC", serif' }),
  Object.freeze({ id: 'kaiti', label: '楷体手书', stack: '"KaiTi", "楷体", "STKaiti", "LXGW WenKai", serif' }),
])

export const THEME_OPTIONS = Object.freeze([
  Object.freeze({ value: 'light', label: '青花瓷白' }),
  Object.freeze({ value: 'dark', label: '玄青星夜' }),
  Object.freeze({ value: 'system', label: '跟随系统' }),
])

export const VIEW_OPTIONS = Object.freeze([
  Object.freeze({ value: 'stars', label: '星图' }),
  Object.freeze({ value: 'spines', label: '书脊墙' }),
  Object.freeze({ value: 'dossiers', label: '卷宗' }),
])

export const DEFAULT_TYPOGRAPHY = Object.freeze({
  theme: 'light',
  size: '15.5',
  font: 'song',
  customFont: '',
  defaultView: 'stars',
})

export const LAYER_LABELS = Object.freeze({
  M0: 'M0 底档',
  M1: 'M1 随记',
  M2: 'M2 实录',
  M3: 'M3 决议',
  M4: 'M4 律令',
})

export const LAYER_NUMBERS = Object.freeze({
  M0: 0,
  M1: 1,
  M2: 2,
  M3: 3,
  M4: 4,
})

export const SEMANTIC_CATEGORIES = Object.freeze([
  '原则与偏好',
  '架构与决议',
  '工程避坑',
  '研究与创作',
  '工具与环境',
  '线索与待办',
])

export const STATUS_LABELS = Object.freeze({
  all: '全部',
  candidate: '待审核',
  active: '已生效',
  locked: '已锁定',
  superseded: '已替代',
  archived: '已归档',
  invalid: '已失效',
})

export const KIND_LABELS = Object.freeze({
  Fact: '事实',
  Decision: '决策',
  Claim: '主张',
  Hypothesis: '假设',
  Verdict: '裁决',
  Rule: '律令',
})

export const DEFAULT_PERIODIC_INTERVAL_MINUTES = 30

export const PERIODIC_INTERVAL_OPTIONS = Object.freeze([
  Object.freeze({ value: 5, label: '每 5 分钟' }),
  Object.freeze({ value: 15, label: '每 15 分钟' }),
  Object.freeze({ value: 30, label: '每 30 分钟（默认）' }),
  Object.freeze({ value: 60, label: '每 60 分钟' }),
  Object.freeze({ value: 120, label: '每 2 小时' }),
])

export const SOURCE_DEFS = Object.freeze([
  Object.freeze({ provider: 'dsh', sourceId: 'dsh-auto', label: 'DSH' }),
  Object.freeze({ provider: 'antigravity', sourceId: 'ag-auto', label: 'Antigravity 桌面' }),
  Object.freeze({ provider: 'antigravity', sourceId: 'ag-cli-auto', label: 'Antigravity CLI' }),
  Object.freeze({ provider: 'codex', sourceId: 'codex-auto', label: 'Codex' }),
])

export const SCAN_SOURCE_DEFS = Object.freeze([
  Object.freeze({ key: 'dsh', label: 'DSH' }),
  Object.freeze({ key: 'antigravity', label: 'Antigravity' }),
  Object.freeze({ key: 'codex', label: 'Codex' }),
  Object.freeze({ key: 'chatgpt', label: 'ChatGPT' }),
])

// 星图与书脊墙只承载活跃记忆：已生效（active/verified）、已锁定（locked）与待审核（candidate/pending）。
// 历史旧档不删除、不改写，只在卷宗视图保留完整的状态筛选入口。
export const SURFACE_ACTIVE_STATUSES = Object.freeze(['verified', 'locked', 'pending', 'active', 'candidate'])
export const SURFACE_HIDDEN_STATUSES = Object.freeze(['superseded', 'archived', 'expired', 'invalid'])

export function filterActiveSurfaceEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => {
    if (!entry) return false
    const status = String(entry.status || '').trim().toLowerCase()
    if (SURFACE_HIDDEN_STATUSES.includes(status)) return false
    if (SURFACE_ACTIVE_STATUSES.includes(status)) return true
    return !status && Boolean(entry.locked)
  })
}

export function sanitizeCustomFont(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f"'\\;{}<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
}

export function sanitizeTypography(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const theme = src.theme === 'dark' || src.theme === 'system' ? src.theme : 'light'
  const rawSize = String(src.size === '15' || src.size === 15 ? '15.5' : (src.size ?? ''))
  const size = SIZE_OPTIONS.some((option) => option.value === rawSize)
    ? rawSize : DEFAULT_TYPOGRAPHY.size
  const font = FONT_OPTIONS.some((option) => option.id === src.font)
    ? src.font : DEFAULT_TYPOGRAPHY.font
  const defaultView = VIEW_OPTIONS.some((option) => option.value === src.defaultView)
    ? src.defaultView : DEFAULT_TYPOGRAPHY.defaultView
  return {
    theme,
    size,
    font,
    customFont: sanitizeCustomFont(src.customFont),
    defaultView,
  }
}

export function defaultExtractRoutesUi() {
  return {
    mode: 'two_tier',
    simple: { id: 'deepseek/deepseek-flash', reasoningEffort: 'high', note: '轻量日常档' },
    complex: { id: 'deepseek/deepseek-v4-pro', reasoningEffort: 'low', note: '优先深析档' },
    hardest: { id: 'google/models/gemini-4-neon', reasoningEffort: 'low', note: '仅 three_tier 极难窗' },
  }
}

export function normalizeExtractRoutesUi(raw) {
  const out = defaultExtractRoutesUi()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  if (raw.mode === 'three_tier' || raw.mode === 'two_tier') out.mode = raw.mode
  for (const tier of ['simple', 'complex', 'hardest']) {
    const row = raw[tier]
    if (!row || typeof row !== 'object') continue
    if (typeof row.id === 'string' && row.id.trim()) out[tier].id = row.id.trim()
    const effort = row.reasoningEffort || row.reasoning_effort
    if (typeof effort === 'string' && effort.trim()) out[tier].reasoningEffort = effort.trim()
  }
  return out
}

export function normalizePeriodicScanUi(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const intervalRaw = Number(src.intervalMinutes ?? src.interval_minutes)
  const intervalMinutes = Number.isInteger(intervalRaw) && intervalRaw >= 1 && intervalRaw <= 1440
    ? intervalRaw : DEFAULT_PERIODIC_INTERVAL_MINUTES
  const enabled = src.enabled !== undefined
    ? Boolean(src.enabled)
    : (src.paused !== undefined ? !src.paused : false)
  return {
    available: src.available === true,
    enabled,
    paused: !enabled,
    intervalMinutes,
    defaultIntervalMinutes: DEFAULT_PERIODIC_INTERVAL_MINUTES,
    circuitOpen: Boolean(src.circuitOpen ?? src.circuit_open),
    consecutiveFailures: Number.isInteger(Number(src.consecutiveFailures)) ? Number(src.consecutiveFailures) : 0,
    lastOutcome: typeof src.lastOutcome === 'string' ? src.lastOutcome : null,
    lastFinishedAt: typeof src.lastFinishedAt === 'string' ? src.lastFinishedAt : null,
    nextDueAt: typeof src.nextDueAt === 'string' ? src.nextDueAt : null,
    taskName: typeof src.taskName === 'string' ? src.taskName : '',
  }
}

export function plainText(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (typeof value === 'object') {
    for (const key of ['message', 'error', 'detail', 'code', 'reason']) {
      const nested = value[key]
      if (nested !== undefined && nested !== null && nested !== '') {
        const text = plainText(nested)
        if (text) return text
      }
    }
    try {
      const json = JSON.stringify(value)
      if (json && json !== '{}') return json.slice(0, 320)
    } catch {}
  }
  return '未知错误'
}

export function errorText(error) {
  if (!error) return '请求未成功'
  if (error instanceof Error) return plainText(error.message || error.code || '请求失败')
  return plainText(error)
}

export function contentText(content) {
  if (typeof content !== 'string') return plainText(content)
  try {
    const parsed = JSON.parse(content)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && typeof parsed.summary === 'string' && parsed.summary.trim()) {
      return parsed.summary.trim()
    }
  } catch {}
  return content
}

export function redactExcerpt(text) {
  return String(text || '')
    .replace(/Bearer\s+\S+/gi, '[已脱敏]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[已脱敏]')
    .replace(/[A-Za-z]:\\[^\s"'`<>|]+/g, '[本地路径]')
    .replace(/\s+/g, ' ')
    .trim()
}

export function charsOf(value) {
  return Array.from(String(value === undefined || value === null ? '' : value))
}

export function clipChars(value, max) {
  return charsOf(value).slice(0, Math.max(0, max)).join('')
}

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
const RELATIVE_PATH_PREFIX = /^["'“”‘’]?(?:\.{1,2}[\\/])?(?:[\w.@-]+[\\/])+[\w.@-]+\.[A-Za-z0-9]{1,8}(?=$|[\s：:，,。；;、])[\s：:，,。；;、\-—]*/
const EMBEDDED_PATH = /(?:(?<![\w.@-])[A-Za-z]:[\\/]|(?<![\w.@-])\\\\|(?<![\w.@-])~?[\\/])(?:[^\s，。；;：:、]+[\\/]?)+(?:[\w.@-]+\.[A-Za-z0-9]{1,8})?/gu
const CATEGORY_HINTS = [
  ['线索与待办', /待办|待续|待定|待研究|未结|后续|下一步|跟进|TODO|todo|未完成|计划中|以后再说|改天再说|待确认|待补/gu],
  ['原则与偏好', /偏好|铁律|原则|习惯|人格|沟通|审美|口吻|语气|称呼|身份|用户要求|用户希望|用户喜欢|用户不喜欢|风格|红线|禁止|不得|必须/gu],
  ['工程避坑', /踩坑|坑点|故障|报错|失败|异常|修复|回归|测试|复盘|教训|bug|Bug|BUG|超时|OOM|权限|兼容|回滚|发布纪律|纪律|死锁|崩溃|注意/gu],
  ['架构与决议', /架构|决议|拍板|边界|设计|方案|决策|裁决|替代|采用|确定|分层|协议|契约|发布|路线|系统|模块|双仓|版本|迁移/gu],
  ['研究与创作', /论文|科研|研究|临床|文献|实验|假设|小说|创作|素材|写作|故事|角色|设定|剧情|美术|绘画|投稿|审稿/gu],
  ['工具与环境', /本机|工具|环境|路径|配置|网关|模型|Magpie|Node|Python|版本|安装|目录|磁盘|GPU|硬件|端口|PowerShell|Windows|DSH|插件|命令|脚本/gu],
]

function stripDisplayPathPrefix(value) {
  const cleaned = cleanDisplayText(value)
  return cleaned.replace(ABSOLUTE_PATH_PREFIX, '').replace(RELATIVE_PATH_PREFIX, '').trim()
}

function trimTitleEdges(value) {
  return String(value || '').replace(/^[\s，,、；;：:\-—]+|[\s，,、；;：:\-—]+$/g, '').trim()
}

function stripPathsForTitle(value) {
  return trimTitleEdges(String(value || '').replace(EMBEDDED_PATH, ' ').replace(/\s+/g, ' '))
}

export function inferSemanticCategory(entry) {
  const src = entry && typeof entry === 'object' ? entry : {}
  const text = [
    typeof src.displayTitle === 'string' ? src.displayTitle : '',
    typeof src.title === 'string' ? src.title : '',
    typeof src.content === 'string' ? src.content : '',
    Array.isArray(src.tags) ? src.tags.filter((t) => typeof t === 'string').join(' ') : '',
  ].join(' ')
  let best = ''
  let bestScore = 0
  for (const pair of CATEGORY_HINTS) {
    const hits = text.match(pair[1])
    const score = hits ? hits.length : 0
    if (score > bestScore) {
      best = pair[0]
      bestScore = score
    }
  }
  if (best) return best
  if (src.layer === 'M4' || src.layer === 'M1') return '原则与偏好'
  if (src.layer === 'M3') return '架构与决议'
  return '工具与环境'
}

export function normalizeDisplayTags(value) {
  const raw = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? value.split(/[，,、;；\s]+/) : [])
  const out = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    let tag = cleanDisplayText(item).replace(/^[#\s]+/, '').replace(/\s+/g, '')
    tag = tag.replace(/^[，,、;；]+|[，,、;；]+$/g, '')
    tag = clipChars(tag, 12).replace(/[，,、;；]+$/g, '')
    if (!tag || out.includes(tag)) continue
    if (out.length < 4) out.push(tag)
  }
  return out
}

function padDisplayTitle(title, category) {
  let out = title
  for (const suffix of ['·' + category, '·记忆']) {
    if (charsOf(out).length >= 6) break
    out = clipChars(out + suffix, 16)
  }
  while (charsOf(out).length < 6) out += '…'
  return clipChars(out, 16)
}

function deriveDisplayTitle(entry, category) {
  const raw = stripPathsForTitle(cleanDisplayText(entry && entry.title))
    || stripPathsForTitle(cleanDisplayText(entry && entry.content)) || '记忆条目'
  const unpathed = stripDisplayPathPrefix(raw) || raw
  let clause = unpathed.split(/[。！？!?；;\n：:]/)[0] || unpathed
  if (charsOf(clause).length < 6) clause = unpathed.split(/[。！？!?；;\n]/)[0] || unpathed
  let title = trimTitleEdges(clipChars(clause, 16))
  if (!title) title = '记忆条目'
  return padDisplayTitle(title, category)
}

function fitDisplayTitle(raw, entry, category) {
  if (typeof raw === 'string' && raw.trim()) {
    const cleaned = stripDisplayPathPrefix(stripPathsForTitle(cleanDisplayText(raw)))
    if (cleaned) {
      if (charsOf(cleaned).length >= 6) return trimTitleEdges(clipChars(cleaned, 16)) || deriveDisplayTitle(entry, category)
      return padDisplayTitle(clipChars(cleaned, 16), category)
    }
  }
  return deriveDisplayTitle(entry, category)
}

function deriveDisplayBrief(entry) {
  let text = cleanDisplayText(entry && entry.summary)
    || cleanDisplayText(entry && entry.content)
    || cleanDisplayText(entry && entry.title)
    || '暂无简介'
  if (charsOf(text).length > 80) text = clipChars(text, 79).trim() + '…'
  return text
}

export function resolveDisplayMeta(entry) {
  const src = entry && typeof entry === 'object' ? entry : {}
  const category = SEMANTIC_CATEGORIES.includes(src.category) ? src.category : inferSemanticCategory(src)
  const displayTitle = fitDisplayTitle(src.displayTitle, src, category)
  let brief = typeof src.brief === 'string' ? cleanDisplayText(src.brief) : ''
  if (!brief) brief = deriveDisplayBrief(src)
  else if (charsOf(brief).length > 80) brief = clipChars(brief, 79).trim() + '…'
  const tags = normalizeDisplayTags(src.tags)
  return { displayTitle, brief, category, tags: tags.length ? tags : [category] }
}

export function presentEntryLocal(entry) {
  if (!entry || typeof entry !== 'object') return entry
  return { ...entry, ...resolveDisplayMeta(entry) }
}

export function categoryIndex(category) {
  const index = SEMANTIC_CATEGORIES.indexOf(category)
  return index >= 0 ? index : 4
}

export function hexToRgba(hex, alpha) {
  let value = String(hex || '').replace('#', '')
  if (value.length === 3) {
    value = value[0] + value[0] + value[1] + value[1] + value[2] + value[2]
  }
  const num = parseInt(value, 16)
  if (!Number.isFinite(num) || value.length !== 6) return 'transparent'
  return `rgba(${(num >> 16) & 255},${(num >> 8) & 255},${num & 255},${alpha})`
}

export function readCssVar(name, fallback) {
  try {
    const rootStyle = window.getComputedStyle(document.documentElement)
    let value = rootStyle.getPropertyValue(name).trim()
    let guard = 0
    while (/^var\(/.test(value) && guard < 8) {
      const match = /^var\(\s*(--[^,\s)]+)\s*(?:,\s*([\s\S]+))?\)$/.exec(value)
      if (!match) break
      const next = rootStyle.getPropertyValue(match[1]).trim()
      value = next || (match[2] ? match[2].trim() : '')
      guard += 1
    }
    return value || fallback || ''
  } catch {
    return fallback || ''
  }
}

export function safeMemoryTitle(entry, maxLength = 48) {
  if (!entry || typeof entry !== 'object') return '未命名记忆'
  const meta = resolveDisplayMeta(entry)
  const raw = meta.displayTitle || entry.displayTitle || entry.title || contentText(entry.content)
  let clean = redactExcerpt(raw)
  if (!clean) clean = '未命名记忆'
  return clean.length > maxLength ? clean.slice(0, maxLength) + '…' : clean
}

export function safeMemoryBrief(entry, maxLength = 80) {
  if (!entry || typeof entry !== 'object') return '暂无简介'
  const brief = redactExcerpt(resolveDisplayMeta(entry).brief || '') || '暂无简介'
  return brief.length > maxLength ? brief.slice(0, maxLength) + '…' : brief
}

export function formatDateTime(ts) {
  if (!Number.isFinite(Number(ts)) || Number(ts) <= 0) return '-'
  try { return new Date(Number(ts)).toLocaleString('zh-CN', { hour12: false }) } catch { return String(ts) }
}

export function formatNumber(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return '0'
  return num.toLocaleString('zh-CN')
}

export function formatUsd(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return '$0.000000'
  return '$' + num.toFixed(6)
}

export function formatMillionPrice(value) {
  const num = Number(value)
  if (!Number.isFinite(num)) return '—'
  return '$' + num.toFixed(6).replace(/\.?0+$/, '')
}

export function hashString(value) {
  const text = String(value || '')
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

export function memoSourceOf(entry) {
  const source = entry && entry.source
  const prefix = 'hanlin-memo:'
  if (!source || source.kind !== 'project_fact' || typeof source.ref !== 'string'
    || !source.ref.startsWith(prefix) || !source.versionId || !entry.projectId) return null
  return { projectId: entry.projectId, sourceId: source.ref.slice(prefix.length), version: source.versionId }
}

export function badgeLabel(entry) {
  if (entry.status === 'archived' || entry.status === 'superseded' || entry.status === 'invalid') {
    return STATUS_LABELS[entry.status] || entry.status
  }
  if (entry.approval === 'Rejected') return '已拒绝'
  return STATUS_LABELS[entry.status] || entry.status || '未知'
}
