/**
 * Zero-cost frozen extraction planning and confirmed Pending-only execution.
 * Pure Node 24 ESM port of Python hanlin_service/extract_sync.py.
 *
 * Preview never sends a model request ($0). Run accepts only a signed frozen
 * plan and explicitly configured model IDs; a missing route is never replaced
 * by a fallback. Model calls go solely through the injected transport or the
 * local loopback gateway.
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import * as extractor from './extractor.mjs'
import { gatewayRequest, DEFAULT_GATEWAY_BASE } from './gateway.mjs'
import {
  ServiceError,
  atomicJson,
  digest,
  encode,
  now,
  requireCondition,
  stateRead,
  stateWrite,
} from '../service/vault.mjs'
import { scrub } from '../service/adapters/index.mjs'
import { openGovernanceStore } from '../governance-store.mjs'

export const ROUTES = Object.freeze({
  simple: Object.freeze({
    id: 'deepseek/deepseek-flash',
    settings: Object.freeze({ reasoning_effort: 'high' }),
    max_output_tokens: 16384,
    response_format: Object.freeze({ type: 'json_object' }),
  }),
  complex: Object.freeze({
    id: 'deepseek/deepseek-v4-pro',
    settings: Object.freeze({ reasoning_effort: 'low' }),
    max_output_tokens: 4096,
    response_format: Object.freeze({ type: 'json_object' }),
  }),
  hardest: Object.freeze({
    id: 'google/models/gemini-4-neon',
    settings: Object.freeze({ reasoning_effort: 'low' }),
    max_output_tokens: 4096,
    response_format: Object.freeze({ type: 'json_object' }),
  }),
})

export const CLIP_CHARS = 2400
export const MAX_MESSAGES = 24
export const MAX_CHARS = 30000
export const SIMPLE_CHARS = 12000
export const HARDEST_CHARS = 24000
export const HARDEST_MESSAGES = 20
export const PROMPT = extractor.PROMPT
export const DISPLAY_FIELDS = extractor.DISPLAY_FIELDS
export const ALLOWED_PROVIDERS = Object.freeze([
  'dsh', 'antigravity', 'codex', 'chatgpt_official', 'chatgpt_incremental',
])
export const ROUTE_MODES = Object.freeze(['two_tier', 'three_tier', 'all_simple'])

const CONFIG_ROUTE_MODES = new Set(['two_tier', 'three_tier'])
const ALLOWED_ROUTE_TIERS = new Set(Object.keys(ROUTES))
const ALLOWED_ROUTE_FIELDS = new Set(['id', 'reasoning_effort', 'max_output_tokens'])
const ALLOWED_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const PLAN_ID_RE = /^plan-[a-f0-9]{32}$/

// ---- Exact fixed-point decimal helpers (BigInt, 18 fractional digits) ----
const DEC_SCALE = 18n
const DEC_UNIT = 10n ** DEC_SCALE

function parseDecimal(raw, label = 'value') {
  const s = String(raw ?? '').trim()
  const m = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(s)
  if (!m) throw new ServiceError('INVALID_ARGUMENT', `${label} 无效`)
  const sign = m[1] === '-' ? -1n : 1n
  const intPart = m[2]
  const fracPart = m[3] || ''
  const exp = m[4] ? Number(m[4]) : 0
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 30) {
    throw new ServiceError('INVALID_ARGUMENT', `${label} 无效`)
  }
  const digits = intPart + fracPart
  const totalShift = Number(DEC_SCALE) - fracPart.length + exp
  let val = BigInt(digits)
  if (totalShift >= 0) {
    val *= 10n ** BigInt(totalShift)
  } else {
    const div = 10n ** BigInt(-totalShift)
    // Half-even / round half up not needed for typical 1e-12 prices, use exact truncation check
    val = (val + div / 2n) / div
  }
  return sign * val
}

function formatDecimalUnscaled(bigVal) {
  const neg = bigVal < 0n
  const abs = neg ? -bigVal : bigVal
  const whole = abs / DEC_UNIT
  const frac = abs % DEC_UNIT
  if (frac === 0n) return `${neg ? '-' : ''}${whole}`
  const fracStr = frac.toString().padStart(Number(DEC_SCALE), '0').replace(/0+$/, '')
  return `${neg ? '-' : ''}${whole}.${fracStr}`
}

function moneyHalfEven(bigVal) {
  // Quantize to 6 decimal places (matches Python Decimal.quantize(Decimal('0.000001')) ROUND_HALF_EVEN)
  const step = 10n ** 12n
  const neg = bigVal < 0n
  const abs = neg ? -bigVal : bigVal
  const q = abs / step
  const r = abs % step
  const half = step / 2n
  let rounded = q
  if (r > half || (r === half && (q % 2n === 1n))) {
    rounded = q + 1n
  }
  const signed = neg ? -rounded : rounded
  return Number(signed) / 1_000_000
}

function moneyCeiling(bigVal) {
  const step = 10n ** 12n
  const neg = bigVal < 0n
  const abs = neg ? -bigVal : bigVal
  const q = abs / step
  const r = abs % step
  const rounded = r > 0n && !neg ? q + 1n : q
  const signed = neg ? -rounded : rounded
  return Number(signed) / 1_000_000
}

function floatFromDecimal(bigVal) {
  return Number(formatDecimalUnscaled(bigVal))
}

function mulPrice(count, priceBig) {
  return BigInt(count) * priceBig
}

function cloneRoutes(obj) {
  return {
    simple: { id: obj.simple.id, settings: { ...obj.simple.settings }, max_output_tokens: obj.simple.max_output_tokens, response_format: { ...obj.simple.response_format } },
    complex: { id: obj.complex.id, settings: { ...obj.complex.settings }, max_output_tokens: obj.complex.max_output_tokens, response_format: { ...obj.complex.response_format } },
    hardest: { id: obj.hardest.id, settings: { ...obj.hardest.settings }, max_output_tokens: obj.hardest.max_output_tokens, response_format: { ...obj.hardest.response_format } },
  }
}

function activeTiers(routeMode) {
  if (routeMode === 'all_simple') return ['simple']
  if (routeMode === 'three_tier') return ['simple', 'complex', 'hardest']
  return ['simple', 'complex']
}

export function effectiveRoutes(configRoutes = null) {
  const resolved = cloneRoutes(ROUTES)
  if (configRoutes === null || configRoutes === undefined) return resolved
  requireCondition(
    typeof configRoutes === 'object' && !Array.isArray(configRoutes),
    'CONFIG_INVALID',
    'extract_routes 必须为对象',
  )
  if (Object.hasOwn(configRoutes, 'mode')) {
    const mode = configRoutes.mode
    requireCondition(
      typeof mode === 'string' && CONFIG_ROUTE_MODES.has(mode),
      'CONFIG_INVALID',
      'extract_routes.mode 仅允许 two_tier 或 three_tier',
    )
  }
  for (const [tier, override] of Object.entries(configRoutes)) {
    if (tier === 'mode') continue
    requireCondition(ALLOWED_ROUTE_TIERS.has(tier), 'CONFIG_INVALID', `extract_routes 包含未知档位：${tier}`)
    requireCondition(
      override && typeof override === 'object' && !Array.isArray(override) && Object.keys(override).length > 0,
      'CONFIG_INVALID',
      `extract_routes.${tier} 必须为非空对象`,
    )
    requireCondition(
      Object.keys(override).every((k) => ALLOWED_ROUTE_FIELDS.has(k)),
      'CONFIG_INVALID',
      `extract_routes.${tier} 包含未知字段`,
    )
    const spec = resolved[tier]
    if (Object.hasOwn(override, 'id')) {
      requireCondition(
        typeof override.id === 'string' && MODEL_ID_RE.test(override.id),
        'CONFIG_INVALID',
        `extract_routes.${tier}.id 无效`,
      )
      spec.id = override.id
    }
    if (Object.hasOwn(override, 'reasoning_effort')) {
      requireCondition(
        typeof override.reasoning_effort === 'string' && ALLOWED_EFFORTS.has(override.reasoning_effort),
        'CONFIG_INVALID',
        `extract_routes.${tier}.reasoning_effort 无效`,
      )
      spec.settings = { ...spec.settings, reasoning_effort: override.reasoning_effort }
    }
    if (Object.hasOwn(override, 'max_output_tokens')) {
      const maxTok = override.max_output_tokens
      requireCondition(
        Number.isInteger(maxTok) && maxTok >= 256 && maxTok <= 65536,
        'CONFIG_INVALID',
        `extract_routes.${tier}.max_output_tokens 必须为 256..65536 整数`,
      )
      spec.max_output_tokens = maxTok
    }
  }
  return resolved
}

export function configuredRouteMode(configRoutes = null) {
  effectiveRoutes(configRoutes)
  if (configRoutes && typeof configRoutes === 'object' && Object.hasOwn(configRoutes, 'mode')) {
    return configRoutes.mode
  }
  return 'two_tier'
}

function readConfigJson(service) {
  try {
    return JSON.parse(fs.readFileSync(service.config, 'utf8'))
  } catch {
    throw new ServiceError('CONFIG_INVALID', '授权配置缺失、不可读或无效')
  }
}

export function configRoutesForService(service) {
  const data = readConfigJson(service)
  return effectiveRoutes(data && typeof data === 'object' ? (data.extract_routes ?? null) : null)
}

export function configuredRouteModeForService(service) {
  const data = readConfigJson(service)
  return configuredRouteMode(data && typeof data === 'object' ? (data.extract_routes ?? null) : null)
}

export async function resolveRoutes(catalog = null, {
  checkedAt = null,
  routeMode = 'two_tier',
  routes = null,
  gatewayUrl = DEFAULT_GATEWAY_BASE,
  fetchImpl = globalThis.fetch,
} = {}) {
  requireCondition(ROUTE_MODES.includes(routeMode), 'INVALID_ARGUMENT', `route-mode 仅允许 ${ROUTE_MODES.join(', ')}`)
  const routeTable = routes ?? effectiveRoutes(null)
  let cat = catalog
  if (cat === null || cat === undefined) {
    const [raw] = await gatewayRequest('/models', null, { baseUrl: gatewayUrl, fetchImpl })
    cat = raw
  }
  requireCondition(
    cat && typeof cat === 'object' && Array.isArray(cat.data),
    'MODEL_CATALOG',
    '网关模型目录无效',
  )
  const models = new Map()
  for (const row of cat.data) {
    if (row && typeof row === 'object' && typeof row.id === 'string') {
      models.set(row.id, row)
    }
  }
  const active = activeTiers(routeMode)
  const resolved = {}
  for (const tier of active) {
    const spec = routeTable[tier]
    const row = models.get(spec.id)
    requireCondition(Boolean(row), 'MODEL_UNAVAILABLE', `网关未注册精确模型 ${spec.id}，已阻断该路由`)
    const pricing = row.pricing
    requireCondition(
      pricing && typeof pricing === 'object' && !Array.isArray(pricing),
      'MODEL_UNAVAILABLE',
      `模型 ${spec.id} 没有公开价格，已阻断该路由`,
    )
    let prompt
    let completion
    try {
      if (pricing.prompt === undefined || pricing.completion === undefined) {
        throw new Error('missing price')
      }
      prompt = parseDecimal(pricing.prompt, 'pricing.prompt')
      completion = parseDecimal(pricing.completion, 'pricing.completion')
    } catch {
      throw new ServiceError('MODEL_UNAVAILABLE', `模型 ${spec.id} 的价格不完整`)
    }
    requireCondition(prompt >= 0n && completion > 0n, 'MODEL_UNAVAILABLE', `模型 ${spec.id} 价格无效`)
    const levels = Array.isArray(row.supported_reasoning_levels)
      ? row.supported_reasoning_levels.filter((x) => x && typeof x === 'object').map((x) => x.effort)
      : []
    const requiredEffort = spec.settings.reasoning_effort
    requireCondition(
      levels.includes(requiredEffort),
      'MODEL_UNAVAILABLE',
      `模型 ${spec.id} 不支持 reasoning_effort=${requiredEffort}`,
    )
    resolved[tier] = {
      ...spec,
      display_name: row.display_name ?? null,
      owned_by: row.owned_by ?? null,
      pricing,
      reasoning_levels: row.reasoning_levels ?? null,
      prompt_price_usd_per_token: formatDecimalUnscaled(prompt),
      completion_price_usd_per_token: formatDecimalUnscaled(completion),
    }
  }
  const hardestSpec = routeTable.hardest
  const hardestStatus = {
    id: hardestSpec.id,
    enabled: active.includes('hardest'),
    registered_in_gateway: models.has(hardestSpec.id),
    reason: active.includes('hardest')
      ? '已显式启用 three_tier 最难档'
      : (!models.has(hardestSpec.id)
        ? '当前路由模式未启用 hardest 档；网关未注册该精确模型'
        : '当前路由模式未启用 hardest 档（仅 --route-mode three_tier 显式启用）'),
  }
  resolved.hardest_status = hardestStatus
  const absent = 'deepseek/deepseek-v4.1-flash'
  if (!models.has(absent)) {
    resolved.missing_unqualified_variant = {
      id: absent,
      blocked: true,
      reason: '网关未注册该精确 ID；没有猜名或静默替换',
    }
  }
  return {
    source: `GET ${gatewayUrl.replace(/\/+$/, '')}/models`,
    checked_at: checkedAt || now(),
    route_mode: routeMode,
    hardest_status: hardestStatus,
    routes: resolved,
  }
}

function pricesFromEvidence(evidence) {
  const routes = evidence.routes || {}
  const out = {}
  for (const tier of Object.keys(ROUTES)) {
    const row = routes[tier]
    if (row && typeof row === 'object' && row.prompt_price_usd_per_token !== undefined) {
      out[tier] = [
        parseDecimal(row.prompt_price_usd_per_token, 'prompt_price'),
        parseDecimal(row.completion_price_usd_per_token, 'completion_price'),
      ]
    }
  }
  return out
}

function normalizeText(text) {
  const nfkc = String(text ?? '').normalize('NFKC').toLowerCase()
  return nfkc.replace(/[^\p{L}\p{N}]+/gu, '')
}

function* extractStrings(value, depth = 0) {
  if (depth > 6) return
  if (typeof value === 'string') {
    if (Array.from(value).length < 12) return
    const stripped = value.trim()
    if (stripped && ['{', '[', '"'].includes(stripped[0])) {
      try {
        const parsed = JSON.parse(value)
        if (parsed && (typeof parsed === 'object' || typeof parsed === 'string')) {
          yield* extractStrings(parsed, depth + 1)
          return
        }
      } catch {}
    }
    yield value
  } else if (Array.isArray(value)) {
    for (const child of value) yield* extractStrings(child, depth + 1)
  } else if (value && typeof value === 'object') {
    for (const [k, child] of Object.entries(value)) {
      if (['summary', 'content', 'claim', 'text', 'quote', 'title'].includes(k.toLowerCase())) {
        yield* extractStrings(child, depth + 1)
      }
    }
  }
}

/**
 * Read-only anchor/hash/node_key/normalized-text comparison index.
 * Supports reading legacy `memory.json` snapshots AND `governance.sqlite` DBs directly.
 */
export class MemoryIndex {
  constructor(paths = []) {
    this.paths = []
    this.anchors = new Map()
    this.explicitHashes = new Map()
    this.nodeKeys = new Map()
    this.texts = []
    this.ids = new Map()
    for (const raw of paths || []) {
      const p = path.resolve(String(raw))
      if (!fs.existsSync(p)) {
        this.paths.push({ path: p, exists: false, entries: 0 })
        continue
      }
      let entries = null
      if (p.toLowerCase().endsWith('.sqlite') || p.toLowerCase().endsWith('.sqlite3')) {
        const gov = openGovernanceStore({ dbPath: p, readonly: true })
        try {
          entries = gov.listMemories()
        } finally {
          gov.close()
        }
      } else {
        const data = JSON.parse(fs.readFileSync(p, 'utf8'))
        entries = data && typeof data === 'object' ? data.entries : null
      }
      requireCondition(Array.isArray(entries), 'MEMORY_INVALID', `已有记忆库格式无效：${p}`)
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue
        const mid = String(entry.id || 'unknown')
        const source = entry.source && typeof entry.source === 'object' ? entry.source : {}
        const cid = source.sessionId || source.conversationId || source.conversation_id
        if (typeof cid === 'string' && cid) {
          const cidl = cid.toLowerCase()
          if (!this.anchors.has(cidl)) this.anchors.set(cidl, [])
          const list = this.anchors.get(cidl)
          if (Number.isInteger(source.seq)) {
            list.push([mid, source.seq, source.seq, 'seq'])
          }
          if (typeof source.ref === 'string') {
            const m = /\/(\d+)-(\d+)$/.exec(source.ref)
            if (m && Number(m[1]) <= Number(m[2])) {
              list.push([mid, Number(m[1]), Number(m[2]), 'source_ref'])
            }
          }
        }
        for (const obj of [entry, source]) {
          for (const key of ['content_hash', 'contentHash']) {
            const v = obj[key]
            if (typeof v === 'string' && v) {
              if (!this.explicitHashes.has(v)) this.explicitHashes.set(v, new Set())
              this.explicitHashes.get(v).add(mid)
            }
          }
          for (const key of ['node_key', 'nodeKey']) {
            const v = obj[key]
            if (typeof v === 'string' && v) {
              if (!this.nodeKeys.has(v)) this.nodeKeys.set(v, new Set())
              this.nodeKeys.get(v).add(mid)
            }
          }
        }
        for (const text of extractStrings(entry.content)) {
          const norm = normalizeText(text)
          if (Array.from(norm).length >= 12) {
            this.texts.push([norm, mid])
          }
        }
        if (!this.ids.has(mid)) this.ids.set(mid, new Set())
        this.ids.get(mid).add(mid)
      }
      this.paths.push({ path: p, exists: true, entries: entries.length })
    }
  }

  matchWindow(cid, rows) {
    const cidl = String(cid || '').toLowerCase()
    const ranges = (this.anchors.get(cidl) || []).filter((a) =>
      rows.some((r) => a[1] <= r.main_seq && r.main_seq <= a[2]),
    )
    if (ranges.length > 0) {
      return {
        reason: 'source_anchor',
        memory_ids: [...new Set(ranges.map((a) => a[0]))].sort(),
        basis: `sessionId 与 seq/source_ref ${ranges[0][1]}-${ranges[0][2]} 命中`,
      }
    }
    for (const row of rows) {
      const h = row.content_hash
      if (this.explicitHashes.has(h)) {
        return {
          reason: 'content_hash',
          memory_ids: [...this.explicitHashes.get(h)].sort(),
          basis: '既有 content_hash 相同',
        }
      }
      if (this.nodeKeys.has(row.node_key)) {
        return {
          reason: 'node_key',
          memory_ids: [...this.nodeKeys.get(row.node_key)].sort(),
          basis: '既有 node_key 相同',
        }
      }
    }
    for (const row of rows) {
      const norm = normalizeText(row.content || '')
      if (Array.from(norm).length < 12) continue
      for (const [existing, mid] of this.texts) {
        if (norm === existing) {
          return { reason: 'normalized_text_exact', memory_ids: [mid], basis: '规范化文本完全一致' }
        }
        const [shorter, longer] = norm.length <= existing.length ? [norm, existing] : [existing, norm]
        if (Array.from(shorter).length >= 48 && longer.includes(shorter)) {
          return { reason: 'normalized_text_suspected', memory_ids: [mid], basis: '规范化文本包含关系（疑似重复）' }
        }
      }
    }
    return null
  }
}

// ---- Deterministic User-Only signal gate (--skip-low-user-signal) ----
const TRIVIAL_USER_RE = /^(?:好(?:的|吧|呀|哒|滴)?|嗯+|哦+|行(?:吧)?|可以|收到|继续|谢谢|多谢|了解|明白|ok(?:ay)?|yes|no|yep|nope|thx|thanks|got\s+it|continue|go\s+ahead|sure|fine|nice|great|cool|\.+|!+|\?+|[。！？，、\s])+$/iu

/**
 * Compute deterministic User-Only signal score strictly from `role === 'human'` turns.
 * Assistant verbosity never inflates this score.
 */
export function evaluateUserSignal(rows) {
  const humanRows = (Array.isArray(rows) ? rows : []).filter((r) => r && r.role === 'human' && r.content)
  if (humanRows.length === 0) {
    return { lowSignal: true, reason: 'no_human_turns', humanTurns: 0, substantiveChars: 0 }
  }
  let substantiveChars = 0
  let hasSubstantiveTurn = false
  for (const row of humanRows) {
    const text = String(row.content).replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim()
    if (!text) continue
    if (TRIVIAL_USER_RE.test(text)) continue
    const alnum = text.replace(/[^\p{L}\p{N}]+/gu, '')
    const len = Array.from(alnum).length
    substantiveChars += len
    if (len >= 8) hasSubstantiveTurn = true
  }
  const lowSignal = !hasSubstantiveTurn || substantiveChars < 10
  return {
    lowSignal,
    reason: lowSignal ? 'low_user_signal' : 'ok',
    humanTurns: humanRows.length,
    substantiveChars,
  }
}

function watermarksPath(service) {
  return path.join(service.vault.root, 'extract-watermarks.json')
}

export function readWatermarks(service, scopes = null, { governanceStore = null } = {}) {
  const wmFile = watermarksPath(service)
  if (fs.existsSync(wmFile)) {
    const state = stateRead(wmFile, '提炼水位线')
    requireCondition(
      state && typeof state === 'object'
        && state.version === 1
        && state.entries && typeof state.entries === 'object' && !Array.isArray(state.entries)
        && Array.isArray(state.baseline_keys),
      'STATE_INVALID',
      '提炼水位线格式异常',
    )
    return state
  }
  const state = {
    version: 1,
    baseline_keys: [...(scopes || [])].sort(),
    baseline_initialized_at: now(),
    baseline_initialized_by: 'extract-sync preview',
    entries: {},
  }
  stateWrite(wmFile, state)
  if (governanceStore) {
    try { governanceStore.setExtractWatermarks(state) } catch {}
  }
  return state
}

function saveWatermarks(service, state, governanceStore = null) {
  stateWrite(watermarksPath(service), state)
  if (governanceStore) {
    try { governanceStore.setExtractWatermarks(state) } catch {}
  }
}

function checkpointSha(db, binding) {
  const row = db.prepare(
    `SELECT c.sha256 FROM checkpoint_states s JOIN checkpoints c
     ON c.binding=s.binding AND c.sha256=s.sha256 WHERE s.binding=?`,
  ).get(binding)
  return row ? row.sha256 : null
}

function queryRows(db, binding, cid, after = -1) {
  return db.prepare(
    `SELECT * FROM revisions WHERE binding=? AND conversation_id=?
     AND is_head=1 AND role IN ('human','assistant') AND content IS NOT NULL
     AND length(content)>0 AND main_seq IS NOT NULL AND main_seq>? ORDER BY main_seq,node_key`,
  ).all(binding, cid, after)
}

function chunkRows(rows) {
  const out = []
  let chunk = []
  let size = 0
  for (const row of rows) {
    const length = Array.from(String(row.content)).length
    if (chunk.length > 0 && (chunk.length >= MAX_MESSAGES || size + length > MAX_CHARS)) {
      out.push(chunk)
      chunk = []
      size = 0
    }
    chunk.push(row)
    size += length
  }
  if (chunk.length > 0) out.push(chunk)
  return out
}

function classifyComplexity(rows, { routeMode = 'two_tier' } = {}) {
  const flags = []
  let chars = 0
  const clues = new Set()
  let hasReport = false
  for (const row of rows) {
    const content = String(row.content)
    chars += Array.from(content).length
    const projMatches = content.match(/\bproject-[a-z0-9][a-z0-9_-]*/gi) || []
    for (const m of projMatches) clues.add(m.toLowerCase())
    const headingCount = (content.match(/^#{1,6}\s+\S/gm) || []).length
    if (
      /转贴|转帖|原始报告|全文如下|```(?:markdown|text)/i.test(content)
      || (Array.from(content).length >= 6000 && headingCount >= 2)
    ) {
      hasReport = true
      flags.push('long_report_or_repost')
    }
  }
  if (chars > SIMPLE_CHARS) flags.push('more_than_12000_chars')
  const hasMultiProject = clues.size > 1
  if (hasMultiProject) flags.push('multiple_projects')
  if (routeMode === 'three_tier') {
    const hardestFlags = []
    if (chars >= HARDEST_CHARS && rows.length >= HARDEST_MESSAGES) {
      hardestFlags.push('dense_long_multi_turn')
    }
    if (chars >= HARDEST_CHARS && (hasReport || hasMultiProject)) {
      hardestFlags.push('extreme_chars_with_cross_project_or_report')
    }
    if (rows.length >= HARDEST_MESSAGES && hasReport && hasMultiProject) {
      hardestFlags.push('multi_turn_dense_cross_review')
    }
    if (hardestFlags.length > 0) {
      return ['hardest', [...new Set([...flags, ...hardestFlags])].sort()]
    }
  }
  return flags.length > 0
    ? ['complex', [...new Set(flags)].sort()]
    : ['simple', ['short_single_project']]
}

function buildPreviewWindow(db, rule, origin, chunk, { routeMode = 'two_tier' } = {}) {
  const positions = chunk.map((r) => r.main_seq)
  const messages = []
  const anchors = []
  let charCount = 0
  for (const row of chunk) {
    charCount += Array.from(String(row.content)).length
    const tag = `m${messages.length + 1}`
    const [text, abbrev] = extractor.clip(scrub(row.content), CLIP_CHARS)
    const ref = JSON.parse(row.source_reference)
    const scope = {
      provider: rule.provider,
      source_id: rule.source_id,
      conversation_id: rule.conversation_id,
    }
    messages.push({ tag, role: row.role, time: row.timestamp, content: text, excerpted: abbrev })
    anchors.push({
      ...scope,
      tag,
      ordinal: row.main_seq,
      seq: row.seq,
      timestamp: row.timestamp,
      node_key: row.node_key,
      role: row.role,
      revision: row.revision,
      source: ref,
      content_hash: row.content_hash,
      source_sha256: ref.sha256,
    })
  }
  const payload = { messages }
  const [complexityTier, flags] = classifyComplexity(chunk, { routeMode })
  const tier = routeMode === 'all_simple' ? 'simple' : complexityTier
  const win = {
    id: 'pending-window-id',
    kind: 'memory',
    provider: rule.provider,
    source_id: rule.source_id,
    conversation_id: rule.conversation_id,
    binding: rule.binding,
    project_id: rule.project_id ?? null,
    origin,
    start_seq: Math.min(...positions),
    end_seq: Math.max(...positions),
    positions,
    messages: anchors.map((a) => ({
      ordinal: a.ordinal,
      seq: a.seq,
      node_key: a.node_key,
      revision: a.revision,
      content_hash: a.content_hash,
    })),
    payload_sha256: digest(encode(payload)),
    tier,
    complexity_tier: complexityTier,
    routing_flags: flags,
    message_count: chunk.length,
    char_count: charCount,
    source_sha256: checkpointSha(db, rule.binding),
    tokens: {},
    cost_usd: {},
  }
  return [win, payload]
}

function estimateWindow(payload, tier, prices, routeTable = ROUTES) {
  const size = Buffer.byteLength(encode(payload), 'utf8') + Buffer.byteLength(PROMPT, 'utf8')
  const inputTokens = 128 + Math.round(size * 0.55)
  const outputTokens = routeTable[tier].max_output_tokens
  const [prompt, completion] = prices[tier]
  const costBig = mulPrice(inputTokens, prompt) + mulPrice(outputTokens, completion)
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
    input_bytes: size,
    cost_usd: moneyHalfEven(costBig),
    pricing_basis: '网关 /v1/models 公开单价；无缓存命中假设',
    token_basis: '输入=128+round(0.55×系统提示与冻结窗口UTF8字节)；输出=单窗 max_tokens 上限；非Tokenizer实测',
  }
}

function publicWindowFields(win, estimate, evidence) {
  const route = evidence.routes[win.tier]
  return {
    id: win.id,
    provider: win.provider,
    source_id: win.source_id,
    conversation_id: win.conversation_id,
    origin: win.origin,
    start_seq: win.start_seq,
    end_seq: win.end_seq,
    positions: win.positions,
    message_count: win.message_count,
    char_count: win.char_count,
    tier: win.tier,
    complexity_tier: win.complexity_tier,
    routing_flags: win.routing_flags,
    payload_sha256: win.payload_sha256,
    source_sha256: win.source_sha256,
    model_id: route.id,
    request_settings: {
      ...route.settings,
      response_format: route.response_format,
      max_tokens: route.max_output_tokens,
    },
    ...estimate,
    estimated_input_tokens: estimate.input_tokens,
    estimated_output_tokens: estimate.output_tokens,
    estimated_usd: estimate.cost_usd,
  }
}

function recoveryChunks(rows) {
  const totalChars = rows.reduce((s, r) => s + Array.from(String(r.content)).length, 0)
  if (rows.length <= 8 && totalChars <= 6000) return [rows]
  const indices = []
  for (let i = 2; i < rows.length - 1; i += 1) indices.push(i)
  indices.sort((a, b) => {
    const da = Math.abs(2 * a - rows.length)
    const db = Math.abs(2 * b - rows.length)
    return da !== db ? da - db : a - b
  })
  for (const boundary of indices) {
    const left = rows.slice(0, boundary)
    const right = rows.slice(boundary)
    if (new Set(left.map((r) => r.role)).size === 2 && new Set(right.map((r) => r.role)).size === 2) {
      return [...recoveryChunks(left), ...recoveryChunks(right)]
    }
  }
  return [rows]
}

export function loadPlan(service, planId, { checkConfig = true } = {}) {
  requireCondition(typeof planId === 'string' && PLAN_ID_RE.test(planId), 'INVALID_ARGUMENT', 'plan_id 无效')
  const planPath = path.join(service.vault.root, 'extract-plans', `${planId}.json`)
  const plan = stateRead(planPath, '冻结提炼计划')
  const seal = plan.sha256
  delete plan.sha256
  requireCondition(seal === digest(encode(plan)), 'PLAN_INVALID', '冻结计划的完整性校验失败')
  plan.sha256 = seal
  requireCondition(plan.status === 'frozen_preview', 'PLAN_INVALID', '计划状态无效')
  requireCondition(ROUTE_MODES.includes(plan.route_mode ?? 'two_tier'), 'PLAN_INVALID', '冻结计划路由模式无效')
  const configOk = !checkConfig || (
    plan.scope?.config === path.resolve(String(service.config))
    && plan.scope?.config_sha256 === digest(fs.readFileSync(service.config))
  )
  requireCondition(
    plan.scope?.data_root === String(service.vault.root)
      && plan.scope?.project === service.project
      && configOk,
    'PLAN_INVALID',
    '冻结计划的数据目录、配置或项目范围已改变',
  )
  return plan
}

export async function buildPlan(service, {
  catalog = null,
  memoryPaths = null,
  gatewayCheckedAt = null,
  providers = null,
  routeMode = 'two_tier',
  recoveryPlan = null,
  splitWindows = [],
  scannedScope = null,
  skipLowUserSignal = false,
  gatewayUrl = DEFAULT_GATEWAY_BASE,
  fetchImpl = globalThis.fetch,
  governanceStore = null,
} = {}) {
  requireCondition(ROUTE_MODES.includes(routeMode), 'INVALID_ARGUMENT', `route-mode 仅允许 ${ROUTE_MODES.join(', ')}`)
  requireCondition(
    (recoveryPlan !== null && routeMode === 'all_simple') || (!recoveryPlan && (!splitWindows || splitWindows.length === 0)),
    'INVALID_ARGUMENT',
    '定向恢复仅支持 all_simple',
  )
  const routeTable = configRoutesForService(service)
  const evidence = await resolveRoutes(catalog, {
    checkedAt: gatewayCheckedAt,
    routeMode,
    routes: routeTable,
    gatewayUrl,
    fetchImpl,
  })
  const prices = pricesFromEvidence(evidence)
  const memoryIndex = new MemoryIndex(memoryPaths || [])
  const configSha256 = digest(fs.readFileSync(service.config))
  let access
  let discoveryReport
  if (scannedScope === null || scannedScope === undefined) {
    ;[access] = service._access()
    discoveryReport = service._accessReports
  } else {
    let scannedSha256
    ;[access, discoveryReport, scannedSha256] = scannedScope
    requireCondition(configSha256 === scannedSha256, 'CONFIG_INVALID', '授权配置在扫描预估期间发生变动')
    access = new access.constructor(access.rules, service.vault.policy(), service.project, service.profile ?? null)
  }
  const rules = access.select()
  let scoped = new Map()
  const duplicates = {}
  for (const rule of rules) {
    if (rule.provider === 'dot') continue
    const k = `${rule.provider}\0${rule.conversation_id}`
    if (scoped.has(k)) {
      duplicates[rule.provider] = (duplicates[rule.provider] ?? 0) + 1
      continue
    }
    scoped.set(k, rule)
  }
  const scopeKeys = [...scoped.values()].map((r) => `${r.provider}:${r.conversation_id}`)
  if (providers !== null && providers !== undefined) {
    requireCondition(
      Array.isArray(providers) && providers.every((p) => typeof p === 'string' && ALLOWED_PROVIDERS.includes(p)),
      'INVALID_ARGUMENT',
      '预览来源选择仅允许 DSH、Antigravity、Codex 与显式 ChatGPT 权威来源',
    )
    const selectedSet = new Set(providers)
    scoped = new Map([...scoped.entries()].filter(([, r]) => selectedSet.has(r.provider)))
  }
  const watermarks = service.vault.withLock(() => readWatermarks(service, scopeKeys, { governanceStore }), { readonly: false })
  const baseline = new Set(watermarks.baseline_keys)
  const wmEntries = watermarks.entries
  const recovery = new Map()
  const splitIds = new Set(splitWindows || [])
  if (recoveryPlan !== null) {
    const original = loadPlan(service, recoveryPlan, { checkConfig: false })
    const origIds = new Set(original.windows.map((w) => w.id))
    requireCondition([...splitIds].every((id) => origIds.has(id)), 'INVALID_ARGUMENT', '拆分窗口不属于原计划')
    for (const old of original.windows) {
      const key = `${old.provider}:${old.conversation_id}`
      const mark = wmEntries[key]?.last_extracted_seq ?? -1
      if (old.end_seq > mark) {
        const rk = `${old.provider}\0${old.conversation_id}`
        if (!recovery.has(rk)) recovery.set(rk, [])
        recovery.get(rk).push(old)
      }
    }
    requireCondition([...recovery.keys()].every((k) => scoped.has(k)), 'STALE_PLAN', '原未完成会话不在当前授权范围')
    scoped = new Map([...recovery.keys()].map((k) => [k, scoped.get(k)]))
  }

  const windows = []
  const skipped = []
  const lowSignalSkipped = []
  const counted = {}
  const bump = (name) => { counted[name] = (counted[name] ?? 0) + 1 }
  const byProvider = {}
  for (const rule of scoped.values()) {
    byProvider[rule.provider] = (byProvider[rule.provider] ?? 0) + 1
  }

  service.vault.withDb((db) => {
    for (const rule of scoped.values()) {
      const provider = rule.provider
      const cid = rule.conversation_id
      const key = `${provider}:${cid}`
      const trajectory = wmEntries[key]
      const last = trajectory && typeof trajectory === 'object' ? trajectory.last_extracted_seq : -1
      const fresh = queryRows(db, rule.binding, cid, last)
      if (fresh.length === 0) {
        bump('no_new_messages')
        continue
      }
      const origin = trajectory
        ? 'incremental_activity'
        : (baseline.has(key) ? 'history_baseline' : 'new_conversation')
      const parents = new Map()
      const restoredByStart = new Map()
      let candidates
      if (recoveryPlan !== null) {
        const current = new Map(fresh.map((r) => [r.main_seq, r]))
        candidates = []
        const rk = `${provider}\0${cid}`
        for (const old of recovery.get(rk) || []) {
          const wanted = old.positions.filter((p) => p > last)
          requireCondition(wanted.every((p) => current.has(p)), 'STALE_PLAN', '原未完成位置已改变或失去资格')
          const chunk = wanted.map((p) => current.get(p))
          const saved = new Map(old.message_fingerprints.map((r) => [r.ordinal, r]))
          const identityFields = provider !== 'antigravity' ? ['seq', 'node_key', 'content_hash'] : ['seq', 'node_key']
          requireCondition(
            chunk.every((r) => identityFields.every((k) => r[k] === saved.get(r.main_seq)?.[k])),
            'STALE_PLAN',
            '原未完成位置的正文或节点已改变',
          )
          const restored = chunk
            .filter((r) => saved.has(r.main_seq) && r.content_hash !== saved.get(r.main_seq).content_hash)
            .map((r) => r.main_seq)
          const parts = splitIds.has(old.id) ? recoveryChunks(chunk) : [chunk]
          for (const part of parts) {
            requireCondition(new Set(part.map((r) => r.role)).size === 2, 'STALE_PLAN', '恢复窗口缺少人机正文')
            parents.set(part[0].main_seq, old.id)
            if (restored.length > 0) restoredByStart.set(part[0].main_seq, restored)
            candidates.push(part)
          }
        }
      } else {
        candidates = chunkRows(fresh).filter(
          (chunk) => chunk.length >= 2 && new Set(chunk.map((r) => r.role)).size === 2,
        )
      }
      if (candidates.length === 0) {
        bump('no_reviewable_human_assistant_window')
        continue
      }
      bump('conversations_with_candidate_windows')
      for (const chunk of candidates) {
        if (skipLowUserSignal && recoveryPlan === null) {
          const signal = evaluateUserSignal(chunk)
          if (signal.lowSignal) {
            bump('low_user_signal_skipped_windows')
            lowSignalSkipped.push({
              provider,
              source_id: rule.source_id,
              conversation_id: cid,
              start_seq: Math.min(...chunk.map((r) => r.main_seq)),
              end_seq: Math.max(...chunk.map((r) => r.main_seq)),
              origin,
              message_count: chunk.length,
              reason: signal.reason,
              human_turns: signal.humanTurns,
              substantive_chars: signal.substantiveChars,
            })
            continue
          }
        }
        let win
        let payload
        try {
          ;[win, payload] = buildPreviewWindow(db, rule, origin, chunk, { routeMode })
        } catch (err) {
          if (recoveryPlan !== null) throw err
          bump('outbound_redaction_or_scope_skipped')
          continue
        }
        if (recoveryPlan !== null) {
          win.recovery_parent = parents.get(chunk[0].main_seq)
          win.recovery_full_content_positions = restoredByStart.get(chunk[0].main_seq) || []
          if (provider === 'antigravity') win.allow_antigravity_line_order = true
        }
        const hit = recoveryPlan === null ? memoryIndex.matchWindow(cid, chunk) : null
        if (hit) {
          bump('dedupe_skipped_windows')
          skipped.push({
            provider,
            source_id: rule.source_id,
            conversation_id: cid,
            start_seq: win.start_seq,
            end_seq: win.end_seq,
            origin,
            message_count: win.message_count,
            ...hit,
          })
          continue
        }
        windows.push([win, payload])
      }
    }
  }, { readonly: true })

  const planId = `plan-${randomUUID().replace(/-/g, '')}`
  const kept = []
  const totals = { windows: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0 }
  const tiers = {}
  for (const t of Object.keys(ROUTES)) {
    tiers[t] = { windows: 0, input_tokens: 0, output_tokens: 0, total_tokens: 0 }
  }
  let spentBig = 0n
  for (let i = 0; i < windows.length; i += 1) {
    const [win, payload] = windows[i]
    win.id = `w-${String(i + 1).padStart(5, '0')}`
    const estimate = estimateWindow(payload, win.tier, prices, routeTable)
    win.estimate = estimate
    Object.assign(win, publicWindowFields(win, estimate, evidence))
    win.message_fingerprints = win.messages
    delete win.messages
    kept.push(win)
    totals.windows += 1
    totals.input_tokens += estimate.input_tokens
    totals.output_tokens += estimate.output_tokens
    totals.total_tokens += estimate.total_tokens
    tiers[win.tier].windows += 1
    tiers[win.tier].input_tokens += estimate.input_tokens
    tiers[win.tier].output_tokens += estimate.output_tokens
    tiers[win.tier].total_tokens += estimate.total_tokens
    spentBig += parseDecimal(String(estimate.cost_usd), 'cost_usd')
  }
  const spentFloat = moneyHalfEven(spentBig)
  const routeSummary = {}
  for (const tier of Object.keys(ROUTES)) {
    const route = evidence.routes[tier] ?? routeTable[tier]
    const tierSum = kept
      .filter((w) => w.tier === tier)
      .reduce((acc, w) => acc + parseDecimal(String(w.estimate.cost_usd), 'tier_cost'), 0n)
    routeSummary[tier] = {
      model_id: routeTable[tier].id,
      ...tiers[tier],
      estimated_usd: moneyHalfEven(tierSum),
      pricing: route.pricing ?? null,
      settings: routeTable[tier].settings,
    }
  }
  const plansDir = path.join(service.vault.root, 'extract-plans')
  fs.mkdirSync(plansDir, { recursive: true })
  const originCounts = {}
  for (const w of kept) originCounts[w.origin] = (originCounts[w.origin] ?? 0) + 1
  const dedupeReasons = {}
  for (const s of skipped) dedupeReasons[s.reason] = (dedupeReasons[s.reason] ?? 0) + 1
  const sortedProviderCounts = {}
  for (const k of Object.keys(byProvider).sort()) sortedProviderCounts[k] = byProvider[k]
  const suggestedMaxUsd = Math.max(
    0.01,
    Math.round((spentFloat / Math.max(1, Math.ceil(kept.length / 25))) * 100) / 100,
  )

  const plan = {
    version: 1,
    status: 'frozen_preview',
    plan_id: planId,
    created_at: now(),
    model_calls: 0,
    cost_usd: 0,
    route_mode: routeMode,
    recovery_plan: recoveryPlan,
    scope: {
      data_root: String(service.vault.root),
      config: path.resolve(String(service.config)),
      project: service.project,
      config_sha256: configSha256,
    },
    discovery: {
      entries: discoveryReport,
      authorized_provider_counts: sortedProviderCounts,
      duplicate_rule_skips: duplicates,
      dot_extraction_eligible: false,
      authorized_provider_total: Object.values(sortedProviderCounts).reduce((a, b) => a + b, 0),
    },
    scan: { note: '增量扫描已由 preview 先行完成；明细见服务扫描日志' },
    selected_providers: providers !== null && providers !== undefined
      ? [...new Set(providers)].sort()
      : 'all_authorized_except_dot',
    windowization: {
      total_windows: windows.length + skipped.length + lowSignalSkipped.length,
      dedupe_skipped_windows: skipped.length,
      ...(skipLowUserSignal ? { low_user_signal_skipped_windows: lowSignalSkipped.length } : {}),
      net_windows: kept.length,
      counts: counted,
      origin_counts: originCounts,
      thresholds: {
        max_messages: MAX_MESSAGES,
        max_chars: MAX_CHARS,
        clip_chars: CLIP_CHARS,
        simple_chars: SIMPLE_CHARS,
      },
    },
    dedupe: {
      memory: memoryIndex.paths,
      skipped_windows: skipped.length,
      skipped,
      reasons: dedupeReasons,
    },
    ...(skipLowUserSignal ? { low_user_signal: { skipped_windows: lowSignalSkipped.length, skipped: lowSignalSkipped } } : {}),
    routing: { mode: routeMode, evidence, tiers: routeSummary },
    estimate: {
      ...totals,
      estimated_usd: spentFloat,
      disclaimer: '预留估算，非模型tokenizer实测，也不代表最终账单；无强制总费用阻断',
    },
    batching: {
      suggested_max_windows: 25,
      suggested_max_usd: suggestedMaxUsd,
      note: '按冻结窗口顺序分批；可选 --max-windows 和 --max-usd 控制实际执行。',
    },
    windows: kept,
    memory_paths: (memoryPaths || []).map((p) => path.resolve(String(p))),
  }
  plan.sha256 = digest(encode(plan))
  service.vault.withLock(() => {
    requireCondition(
      configSha256 === digest(fs.readFileSync(service.config))
        && encode(access.denials) === encode(service.vault.policy().denials),
      'STALE_PLAN',
      '授权配置或撤权状态在扫描预估期间发生变动',
    )
    stateWrite(path.join(plansDir, `${planId}.json`), plan)
  }, { readonly: false })
  delete plan.sha256
  return plan
}

export async function preview(service, {
  memoryPaths = null,
  output = null,
  catalog = null,
  gatewayCheckedAt = null,
  providers = null,
  routeMode = 'two_tier',
  recoveryPlan = null,
  splitWindows = [],
  skipLowUserSignal = false,
  gatewayUrl = DEFAULT_GATEWAY_BASE,
  fetchImpl = globalThis.fetch,
  governanceStore = null,
} = {}) {
  const scan = recoveryPlan ? service.scanForHistoryCleanup() : service.scanForPreview()
  const successful = new Set(
    scan.items.filter((r) => r.status === 'ok').map((r) => `${r.provider}\0${r.conversation_id}`),
  )
  requireCondition(
    scan.failed === 0
      || (Boolean(recoveryPlan) && scan.items.filter((r) => r.status === 'failed').every((r) => successful.has(`${r.provider}\0${r.conversation_id}`))),
    'SOURCE_UNAVAILABLE',
    '增量扫描有来源不可用，未冻结预估',
  )
  const plan = await buildPlan(service, {
    catalog,
    memoryPaths,
    gatewayCheckedAt,
    providers,
    routeMode,
    recoveryPlan,
    splitWindows,
    scannedScope: recoveryPlan ? null : service._previewScope,
    skipLowUserSignal,
    gatewayUrl,
    fetchImpl,
    governanceStore,
  })
  const result = {
    plan_id: plan.plan_id,
    status: plan.status,
    route_mode: plan.route_mode,
    model_calls: 0,
    cost_usd: 0,
    scan,
    windowization: plan.windowization,
    dedupe: plan.dedupe,
    discovery: plan.discovery,
    routing: plan.routing,
    estimate: plan.estimate,
    batching: plan.batching,
    created_at: plan.created_at,
    windows: plan.windows,
    ...(plan.low_user_signal ? { low_user_signal: plan.low_user_signal } : {}),
  }
  if (output) {
    const outPath = path.resolve(String(output))
    requireCondition(
      path.isAbsolute(String(output)) && fs.existsSync(path.dirname(outPath)) && fs.statSync(path.dirname(outPath)).isDirectory(),
      'UNSAFE_PATH',
      'preview 输出目录无效',
    )
    atomicJson(outPath, result)
  }
  return result
}

function positiveDecimal(value, label) {
  if (value === null || value === undefined) return null
  const num = parseDecimal(value, label)
  requireCondition(num > 0n, 'INVALID_ARGUMENT', `${label} 必须大于 0`)
  return num
}

function parseModelAnswer(raw) {
  try {
    const choice = raw?.choices?.[0]
    requireCondition(
      choice && (choice.finish_reason === 'stop' || choice.finish_reason === 'end_turn'),
      'GATEWAY_RESPONSE',
      '模型输出未完整结束',
    )
    const content = choice.message?.content
    if (typeof content !== 'string') throw new Error('missing content')
    const stripped = content.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')
    return JSON.parse(stripped)
  } catch (err) {
    if (err instanceof ServiceError) throw err
    throw new ServiceError('MODEL_RESPONSE_INVALID', '模型响应不是约定 JSON')
  }
}

function parseUsage(raw, tier, prices) {
  const usage = raw && typeof raw === 'object' ? raw.usage : null
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null
  const prompt = usage.prompt_tokens
  const completion = usage.completion_tokens
  if (!Number.isInteger(prompt) || !Number.isInteger(completion) || prompt < 0 || completion < 0) return null
  const total = usage.total_tokens
  if (total !== undefined && total !== null && (!Number.isInteger(total) || total < prompt + completion)) {
    return null
  }
  const billedCompletion = total === undefined || total === null ? completion : total - prompt
  const [pin, pout] = prices[tier]
  const costBig = mulPrice(prompt, pin) + mulPrice(billedCompletion, pout)
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    billed_completion_tokens: billedCompletion,
    actual_cost_usd: floatFromDecimal(costBig),
    cost_basis: '网关实际 usage × 冻结公开单价；不含缓存优惠',
  }
}

function sameFingerprints(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]
    const y = b[i]
    if (!x || !y) return false
    for (const k of ['ordinal', 'seq', 'node_key', 'revision', 'content_hash']) {
      if (x[k] !== y[k]) return false
    }
  }
  return true
}

export function resolveFallbackProjectId(service, targetProjectId = null) {
  if (typeof targetProjectId === 'string' && targetProjectId.trim()) {
    return targetProjectId.trim()
  }
  const serviceProject = typeof service?.project === 'string' && service.project.trim()
    ? service.project.trim()
    : null
  try {
    if (service?.config && fs.existsSync(service.config)) {
      const cfg = JSON.parse(fs.readFileSync(service.config, 'utf8'))
      const allowed = cfg?.memory_store?.allowed_projects
      if (Array.isArray(allowed)) {
        const cleanAllowed = allowed.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim())
        if (cleanAllowed.length > 0) {
          if (serviceProject && cleanAllowed.includes(serviceProject)) return serviceProject
          return cleanAllowed[0]
        }
      }
    }
  } catch {}
  return serviceProject
}

export async function run(service, {
  planId,
  confirm = false,
  maxUsd = null,
  maxWindows = null,
  libraryRoot = null,
  governanceStore = null,
  governanceDbPath = null,
  proposalQueueDir = null,
  targetProjectId = null,
  transport = null,
  gatewayUrl = DEFAULT_GATEWAY_BASE,
  fetchImpl = globalThis.fetch,
  maxConsecutiveFailures = 5,
  skipWindows = [],
  initialFailureStreak = 0,
  skipLowUserSignal = false,
  onProgress = null,
} = {}) {
  requireCondition(confirm === true, 'CONFIRMATION_REQUIRED', '必须显式确认后才可执行提炼')
  const budgetBig = positiveDecimal(maxUsd, 'max-usd')
  requireCondition(
    maxWindows === null || maxWindows === undefined || (Number.isInteger(maxWindows) && maxWindows > 0),
    'INVALID_ARGUMENT',
    'max-windows 必须为正整数',
  )
  requireCondition(
    Number.isInteger(maxConsecutiveFailures) && maxConsecutiveFailures > 0,
    'INVALID_ARGUMENT',
    'max-consecutive-failures 必须为正整数',
  )
  requireCondition(
    Number.isInteger(initialFailureStreak) && initialFailureStreak >= 0 && initialFailureStreak < maxConsecutiveFailures,
    'INVALID_ARGUMENT',
    '初始连续失败数无效或已达到熔断阈值',
  )
  const plan = loadPlan(service, planId)
  const routeTable = configRoutesForService(service)
  const routeMode = plan.route_mode ?? 'two_tier'
  requireCondition(
    routeMode !== 'all_simple' || transport !== null || budgetBig !== null,
    'INVALID_ARGUMENT',
    'all_simple 真实执行必须设置费用上限',
  )
  const skippedIds = new Set(skipWindows || [])
  const planWindowIds = new Set(plan.windows.map((w) => w.id))
  requireCondition([...skippedIds].every((id) => planWindowIds.has(id)), 'INVALID_ARGUMENT', '跳过窗口不属于冻结计划')

  const evidence = plan.routing.evidence
  for (const tier of new Set(plan.windows.map((w) => w.tier))) {
    requireCondition(Boolean(evidence.routes?.[tier]), 'STALE_PLAN', '冻结计划缺少所需档位路由证据，请重新免费预估')
    const frozen = evidence.routes[tier]
    const spec = routeTable[tier]
    const match = Object.entries(spec).every(([k, v]) => encode(frozen[k]) === encode(v))
    requireCondition(match, 'STALE_PLAN', '冻结计划的模型参数已经变更，请重新免费预估')
  }
  const prices = pricesFromEvidence(evidence)

  // Open optional governance store once if path supplied so proposals/watermarks/budget stay synchronized
  let ownedGov = null
  const gov = governanceStore
    ?? (governanceDbPath ? (ownedGov = openGovernanceStore({ dbPath: governanceDbPath })) : null)

  try {
    const scan = routeMode === 'all_simple' ? service.scanForHistoryCleanup() : service.call('scan', {})
    requireCondition(routeMode === 'all_simple' || scan.failed === 0, 'SOURCE_UNAVAILABLE', '执行前增量扫描失败')
    const scanned = new Set(
      scan.items.filter((r) => r.status === 'ok').map((r) => `${r.provider}\0${r.source_id}\0${r.conversation_id}`),
    )

    const runId = `run-${randomUUID().replace(/-/g, '')}`
    const started = now()
    const rowsOut = []
    const counts = {
      processed: 0,
      already_processed: 0,
      duplicate_skipped: 0,
      windows_over_limit: 0,
      pending_inserted: 0,
      gate_blocked: 0,
      duplicate_at_write: 0,
      actual_model_calls: 0,
      ...(skipLowUserSignal ? { low_user_signal_skipped: 0 } : {}),
    }
    let actualCostBig = 0n
    let reservedCostBig = 0n
    let costComplete = true
    const unknownCost = []
    let selectedAttempts = 0
    let consecutiveFailures = initialFailureStreak
    let stoppedReason = null
    const failures = []
    const blockedSessions = new Set()
    const memoryIndex = new MemoryIndex(plan.memory_paths || [])
    const totalWindows = plan.windows.length
    let completedWindows = 0

    const emitProgress = (windowId, status) => {
      completedWindows += 1
      if (typeof onProgress === 'function') {
        try {
          onProgress({
            event: 'window_progress',
            completed: completedWindows,
            total: totalWindows,
            window_id: windowId,
            status,
          })
        } catch {}
      }
    }

    for (const win of plan.windows) {
      // Strictly exclude Dot at run time as defense-in-depth even if a tampered plan slipped through.
      if (win.provider === 'dot') {
        const failed = { window_id: win.id, status: 'failed', code: 'DOT_EXCLUDED' }
        rowsOut.push(failed)
        failures.push(failed)
        emitProgress(win.id, 'failed')
        continue
      }
      const key = `${win.provider}:${win.conversation_id}`
      const state = readWatermarks(service, null, { governanceStore: gov })
      const wm = state.entries[key]
      if (wm && win.end_seq <= wm.last_extracted_seq) {
        counts.already_processed += 1
        rowsOut.push({ window_id: win.id, status: 'already_processed' })
        emitProgress(win.id, 'already_processed')
        continue
      }
      if (skippedIds.has(win.id)) {
        blockedSessions.add(key)
        rowsOut.push({ window_id: win.id, status: 'deferred_failure' })
        emitProgress(win.id, 'deferred_failure')
        continue
      }
      if (blockedSessions.has(key)) {
        rowsOut.push({ window_id: win.id, status: 'blocked_by_previous_window' })
        emitProgress(win.id, 'blocked_by_previous_window')
        continue
      }
      if (wm && wm.last_extracted_seq >= win.start_seq) {
        throw new ServiceError('STALE_WATERMARK', '水位线落入冻结窗口内部，拒绝重放或重复推进')
      }
      if (routeMode === 'all_simple') {
        requireCondition(
          win.tier === 'simple' && win.model_id === routeTable.simple.id,
          'PLAN_INVALID',
          'all_simple 冻结计划混入了非 Flash 窗口',
        )
      }
      if (maxWindows !== null && maxWindows !== undefined && selectedAttempts >= maxWindows) {
        counts.windows_over_limit += 1
        rowsOut.push({ window_id: win.id, status: 'not_selected_limit' })
        emitProgress(win.id, 'not_selected_limit')
        continue
      }
      let thisCostBig = parseDecimal(String(win.estimate.cost_usd), 'estimate.cost_usd')
      if (routeMode === 'all_simple' && transport === null) {
        const [pin, pout] = prices.simple
        const reserved = mulPrice(win.estimate.input_bytes + 512, pin)
          + mulPrice(routeTable.simple.max_output_tokens, pout)
        const ceilBig = parseDecimal(String(moneyCeiling(reserved)), 'reserved_ceil')
        if (ceilBig > thisCostBig) thisCostBig = ceilBig
      }
      if (budgetBig !== null && reservedCostBig + thisCostBig > budgetBig) {
        blockedSessions.add(key)
        counts.windows_over_limit += 1
        rowsOut.push({ window_id: win.id, status: 'not_selected_budget' })
        emitProgress(win.id, 'not_selected_budget')
        continue
      }

      const [selected, currentCp] = service.vault.withDb((db) => {
        const posSet = new Set(win.positions)
        const sel = queryRows(db, win.binding, win.conversation_id).filter((r) => posSet.has(r.main_seq))
        const cp = checkpointSha(db, win.binding)
        return [sel, cp]
      }, { readonly: true })
      const actualFp = selected.map((r) => ({
        ordinal: r.main_seq,
        seq: r.seq,
        node_key: r.node_key,
        revision: r.revision,
        content_hash: r.content_hash,
      }))
      const scopeExact = `${win.provider}\0${win.source_id}\0${win.conversation_id}`
      const scopeWild = `${win.provider}\0${win.source_id}\0null`
      if (
        (!scanned.has(scopeExact) && !scanned.has(scopeWild))
        || currentCp !== win.source_sha256
        || !sameFingerprints(actualFp, win.message_fingerprints)
      ) {
        blockedSessions.add(key)
        const failed = { window_id: win.id, status: 'failed', code: 'STALE_PLAN' }
        rowsOut.push(failed)
        failures.push(failed)
        consecutiveFailures += 1
        emitProgress(win.id, 'failed')
        if (consecutiveFailures >= maxConsecutiveFailures) {
          stoppedReason = 'consecutive_failures'
          break
        }
        continue
      }

      if (skipLowUserSignal && !plan.recovery_plan) {
        const signal = evaluateUserSignal(selected)
        if (signal.lowSignal) {
          counts.low_user_signal_skipped = (counts.low_user_signal_skipped ?? 0) + 1
          rowsOut.push({
            window_id: win.id,
            status: 'low_user_signal_skipped',
            reason: signal.reason,
            human_turns: signal.humanTurns,
            substantive_chars: signal.substantiveChars,
          })
          emitProgress(win.id, 'low_user_signal_skipped')
          continue
        }
      }

      const hit = !plan.recovery_plan ? memoryIndex.matchWindow(win.conversation_id, selected) : null
      if (hit) {
        counts.duplicate_skipped += 1
        state.entries[key] = {
          last_extracted_seq: win.end_seq,
          source_sha256: win.source_sha256,
          updated_at: now(),
          provider: win.provider,
          conversation_id: win.conversation_id,
        }
        saveWatermarks(service, state, gov)
        rowsOut.push({ window_id: win.id, status: 'duplicate_skipped', ...hit })
        emitProgress(win.id, 'duplicate_skipped')
        continue
      }

      reservedCostBig += thisCostBig
      selectedAttempts += 1
      let modelAttempted = false
      let usageAccounted = false
      let unknownRecorded = false
      let usage = null
      let route = null
      let responseRoute = null
      const spec = {
        id: win.id,
        provider: win.provider,
        source_id: win.source_id,
        conversation_id: win.conversation_id,
        kind: 'memory',
        start: win.start_seq,
        end: win.end_seq,
        positions: win.positions,
        clip_chars: CLIP_CHARS,
        allow_antigravity_line_order: Boolean(win.allow_antigravity_line_order),
      }
      try {
        const caseObj = extractor.buildCase(service, spec)
        requireCondition(caseObj.payload_sha256 === win.payload_sha256, 'STALE_PLAN', '冻结窗口载荷已改变')
        const tier = win.tier
        route = evidence.routes[tier]
        requireCondition(route.id === routeTable[tier].id, 'MODEL_UNAVAILABLE', '冻结模型不是已核准模型')
        const request = {
          model: route.id,
          messages: [
            { role: 'system', content: PROMPT },
            { role: 'user', content: encode(caseObj.payload) },
          ],
          reasoning_effort: route.settings.reasoning_effort,
          max_tokens: route.max_output_tokens,
          response_format: routeTable[tier].response_format,
        }
        let raw
        if (transport === null) {
          counts.actual_model_calls += 1
          modelAttempted = true
          const [resp, headers] = await gatewayRequest('/chat/completions', request, {
            baseUrl: gatewayUrl,
            tag: runId,
            fetchImpl,
          })
          raw = resp
          responseRoute = {
            model: raw && typeof raw === 'object' ? (raw.model ?? null) : null,
            gateway_model: headers['X-Magpie-Model'] ?? null,
            provider: headers['X-Magpie-Provider'] ?? null,
            request_id: headers['X-Request-Id'] ?? null,
          }
        } else {
          counts.actual_model_calls += 1
          modelAttempted = true
          raw = await transport(JSON.parse(JSON.stringify(request)))
        }
        usage = parseUsage(raw, tier, prices)
        if (usage) {
          actualCostBig += parseDecimal(String(usage.actual_cost_usd), 'actual_cost_usd')
          usageAccounted = true
          if (routeMode === 'all_simple' && transport === null
            && parseDecimal(String(usage.actual_cost_usd), 'actual_cost_usd') > thisCostBig) {
            stoppedReason = 'reservation_exceeded'
            throw new ServiceError('BUDGET_ACCOUNTING', '实际计费超过单窗预留')
          }
        } else {
          costComplete = false
          unknownRecorded = true
          unknownCost.push({
            window_id: win.id,
            provider: win.provider,
            conversation_id: win.conversation_id,
            reason: 'USAGE_MISSING',
            reserved_estimate_usd: floatFromDecimal(thisCostBig),
          })
          if (routeMode === 'all_simple' && transport === null) {
            stoppedReason = 'unknown_usage'
            throw new ServiceError('BUDGET_ACCOUNTING', '网关响应缺少用量')
          }
        }
        if (routeMode === 'all_simple' && responseRoute !== null) {
          if (
            responseRoute.model !== route.id
            || responseRoute.gateway_model !== route.id
            || responseRoute.provider !== 'deepseek'
          ) {
            stoppedReason = 'unexpected_response_route'
            throw new ServiceError('MODEL_MISMATCH', '返回的模型或供应商不符')
          }
        }
        const answer = parseModelAnswer(raw)
        const evaluation = extractor.evaluate(service, caseObj, answer)
        const verified = evaluation.verified ?? []
        const blocked = verified.filter((r) => !r.eligible_pending).length
        const other = Object.entries(evaluation)
          .filter(([name, val]) => name !== 'verified' && Array.isArray(val))
          .reduce((sum, [, val]) => sum + val.length, 0)
        counts.gate_blocked += blocked + other
        const resolvedFallbackProjectId = resolveFallbackProjectId(service, targetProjectId)
        const pending = extractor.writePendingCandidates(service, [caseObj], { [caseObj.id]: evaluation }, {
          libraryRoot,
          governanceStore: gov,
          proposalQueueDir,
          fallbackProjectId: resolvedFallbackProjectId,
        })
        counts.pending_inserted += pending.inserted ?? 0
        counts.gate_blocked += (pending.held ?? 0) + (pending.candidates || []).filter(
          (item) => item.status !== 'Pending' && item.status !== 'duplicate',
        ).length
        counts.duplicate_at_write += pending.duplicates ?? 0
        requireCondition(
          ((pending.inserted ?? 0) === 0 || (pending.candidates || []).length > 0) && !pending.error,
          'PENDING_WRITE_FAILED',
          'Pending 写入回执异常',
        )
        const wmState = readWatermarks(service, null, { governanceStore: gov })
        wmState.entries[key] = {
          last_extracted_seq: win.end_seq,
          source_sha256: win.source_sha256,
          updated_at: now(),
          provider: win.provider,
          conversation_id: win.conversation_id,
        }
        saveWatermarks(service, wmState, gov)
        counts.processed += 1
        consecutiveFailures = 0
        rowsOut.push({
          window_id: win.id,
          status: 'processed',
          tier,
          model_id: route.id,
          message_count: win.message_count,
          pending_inserted: pending.inserted ?? 0,
          gate_blocked: blocked + (pending.held ?? 0),
          duplicate_at_write: pending.duplicates ?? 0,
          usage,
          response_route: responseRoute,
          timestamp_inversions: caseObj.timestamp_inversions ?? [],
          estimated_usd: win.estimate.cost_usd,
          watermark: wmState.entries[key],
        })
        emitProgress(win.id, 'processed')
      } catch (err) {
        if (modelAttempted && !usageAccounted && !unknownRecorded) {
          costComplete = false
          unknownCost.push({
            window_id: win.id,
            provider: win.provider,
            conversation_id: win.conversation_id,
            reason: 'MODEL_CALL_USAGE_UNKNOWN',
            reserved_estimate_usd: floatFromDecimal(thisCostBig),
          })
        }
        blockedSessions.add(key)
        const failed = {
          window_id: win.id,
          status: 'failed',
          code: err?.code ?? 'MODEL_CALL_FAILED',
          error: String(err?.message ?? err),
          usage: usageAccounted ? usage : null,
          model_id: route ? route.id : null,
          response_route: responseRoute,
          reserved_estimate_usd: floatFromDecimal(thisCostBig),
        }
        rowsOut.push(failed)
        failures.push(failed)
        consecutiveFailures += 1
        emitProgress(win.id, 'failed')
        if (stoppedReason || consecutiveFailures >= maxConsecutiveFailures) {
          stoppedReason = stoppedReason || 'consecutive_failures'
          break
        }
      }
    }

    // Mark governance.sqlite budget ledger unknown whenever any call lacked usage
    if (!costComplete && gov) {
      try {
        gov.setBudgetState({
          status: 'unknown',
          unknownReason: `extract-sync ${runId}: ${unknownCost.length} 个窗口用量未知，待人工核销`,
          reconciledAt: null,
          resolvedUsd: null,
          note: null,
        })
      } catch {}
    }

    let overall
    if (failures.length > 0 || stoppedReason) {
      const progressed = counts.processed > 0 || counts.duplicate_skipped > 0 || counts.already_processed > 0
      overall = progressed ? 'partial' : 'failed'
    } else {
      overall = (counts.windows_over_limit > 0 || blockedSessions.size > 0) ? 'partial' : 'completed'
    }
    const estSelectedBig = plan.windows
      .filter((w) => rowsOut.some((r) => r.window_id === w.id && (r.status === 'processed' || r.status === 'duplicate_skipped')))
      .reduce((acc, w) => acc + parseDecimal(String(w.estimate.cost_usd), 'selected_cost'), 0n)

    const receipt = {
      version: 1,
      run_id: runId,
      plan_id: planId,
      plan_seal: plan.sha256,
      started_at: started,
      finished_at: now(),
      status: overall,
      route_mode: routeMode,
      confirm: true,
      max_usd: budgetBig === null ? null : floatFromDecimal(budgetBig),
      max_windows: maxWindows ?? null,
      max_consecutive_failures: maxConsecutiveFailures,
      stopped_reason: stoppedReason,
      consecutive_failures: consecutiveFailures,
      library_root: libraryRoot ? path.resolve(String(libraryRoot)) : null,
      summary: counts,
      actual_cost_usd: costComplete ? moneyHalfEven(actualCostBig) : null,
      known_actual_cost_usd: moneyHalfEven(actualCostBig),
      cost_complete: costComplete,
      unknown_cost: unknownCost,
      reserved_cost_usd: moneyHalfEven(reservedCostBig),
      selected_attempts: selectedAttempts,
      estimated_selected_cost_usd: moneyHalfEven(estSelectedBig),
      windows: rowsOut,
      failures,
      note: '只有成功完成（包括确定性去重或门禁拦截）的窗口才推进水位线；失败窗口不推进。',
    }
    const runsDir = path.join(service.vault.root, 'extract-runs')
    fs.mkdirSync(runsDir, { recursive: true })
    stateWrite(path.join(runsDir, `${runId}.json`), receipt)
    return receipt
  } finally {
    if (ownedGov) ownedGov.close()
  }
}
