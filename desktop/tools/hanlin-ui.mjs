#!/usr/bin/env node
// Standalone, on-demand Hanlin review console. Pure Node/ESM, loopback only.
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  openMemoryStore, userGate, modelGate, createWriteGate, searchEntries, searchEntriesLegacy,
  SEARCH_ENGINES,
} from '../core/index.mjs'
import { createReviewService } from '../core/review-service.mjs'
import { createHttpRoutes } from '../core/http-routes.mjs'
import { resolveProposalQueueDir, ingestProposalQueue } from '../core/proposal-inbox.mjs'
import { createExtractJobManager, runConfirmed, mergeStagedPending } from '../core/extract-sync.mjs'
import {
  DEFAULT_PERIODIC_INTERVAL_MINUTES,
  DEFAULT_WINDOWS_TASK_NAME,
  PERIODIC_INTERVAL_PRESETS,
  readScheduleState,
  configureScheduleState,
  syncWindowsScheduledTask,
} from '../core/extract/periodic.mjs'
import { discoverOnboarding, runOnboarding, buildWangchaoMcpConfig } from '../core/service/onboarding.mjs'
import { discoverMcpHosts, applyMcpConnect } from '../core/service/mcp-connect.mjs'
import { writeFileAtomicSync } from '../core/atomic-write.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_HANLIN_PORT = 17891
export const STANDALONE_DEFAULTS = Object.freeze({
  defaultPort: DEFAULT_HANLIN_PORT,
  heartbeatMs: 15_000,
  graceMs: 25_000,
  startupMs: 30_000,
  maxBodyBytes: 4 * 1024 * 1024,
})
const COOKIE_NAME = 'hanlin_ui_session'
const DEFAULT_TYPOGRAPHY = Object.freeze({ theme: 'light', size: '15.5', font: 'song', customFont: '', defaultView: 'stars' })
const ALLOWED_THEMES = new Set(['light', 'dark', 'system'])
const ALLOWED_SIZES = new Set(['14', '15.5', '17', '19'])
const ALLOWED_FONTS = new Set(['song', 'sans', 'fangsong', 'kaiti'])
const ALLOWED_VIEWS = new Set(['stars', 'spines', 'dossiers'])
const FORBIDDEN_PREF_KEYS = new Set([
  'apiKey', 'apikey', 'api_key', 'secret', 'token', 'password', 'passphrase',
  'privateKey', 'private_key', 'credential', 'credentials',
])
const ROUTE_TIERS = Object.freeze(['simple', 'complex', 'hardest'])
const DEFAULT_ROUTE_MODE = 'two_tier'
const ROUTE_CONFIG_MODES = new Set(['two_tier', 'three_tier'])
const ROUTE_EFFORT_DEFAULTS = Object.freeze({ simple: 'high', complex: 'low', hardest: 'low' })
const ALLOWED_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/
const FORBIDDEN_WORKSPACE_PART = /^(?:\.env(?:\..*)?|\.credentials(?:\..*)?|credentials(?:\..*)?|\.ssh|\.gnupg|\.aws)$/i
const MAGPIE_MODELS_URL = 'http://127.0.0.1:3425/v1/models'
const DEFAULT_ROUTE_SPECS = Object.freeze({
  simple: Object.freeze({ id: 'deepseek/deepseek-flash', reasoningEffort: 'high', note: '轻量日常档' }),
  complex: Object.freeze({ id: 'deepseek/deepseek-v4-pro', reasoningEffort: 'low', note: '优先深析档' }),
  hardest: Object.freeze({ id: 'google/models/gemini-4-neon', reasoningEffort: 'low', note: '仅 three_tier 极难窗' }),
})

function sanitizeCustomFont(raw) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f"'\\;{}<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
}

function sanitizeTypographyPrefs(input, base = DEFAULT_TYPOGRAPHY) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const fallback = base && typeof base === 'object' ? base : DEFAULT_TYPOGRAPHY
  const rawTheme = src.theme !== undefined ? String(src.theme) : String(fallback.theme || 'light')
  const rawSize = src.size !== undefined ? String(src.size) : String(fallback.size || '15.5')
  const rawFont = src.font !== undefined ? String(src.font) : String(fallback.font || 'song')
  const rawCustom = src.customFont !== undefined ? src.customFont : (fallback.customFont || '')
  const rawView = src.defaultView !== undefined ? String(src.defaultView) : String(fallback.defaultView || 'stars')
  return {
    theme: ALLOWED_THEMES.has(rawTheme) ? rawTheme : DEFAULT_TYPOGRAPHY.theme,
    size: ALLOWED_SIZES.has(rawSize) ? rawSize : DEFAULT_TYPOGRAPHY.size,
    font: ALLOWED_FONTS.has(rawFont) ? rawFont : DEFAULT_TYPOGRAPHY.font,
    customFont: sanitizeCustomFont(rawCustom),
    defaultView: ALLOWED_VIEWS.has(rawView) ? rawView : DEFAULT_TYPOGRAPHY.defaultView,
  }
}

function readPrefsFile(prefsFile) {
  try {
    if (!prefsFile || !fs.existsSync(prefsFile)) return { ...DEFAULT_TYPOGRAPHY }
    const parsed = JSON.parse(fs.readFileSync(prefsFile, 'utf8'))
    const raw = parsed && typeof parsed === 'object'
      ? (parsed.typography && typeof parsed.typography === 'object'
        ? { ...parsed.typography, defaultView: parsed.typography.defaultView ?? parsed.defaultView }
        : parsed)
      : {}
    return sanitizeTypographyPrefs(raw, DEFAULT_TYPOGRAPHY)
  } catch {
    return { ...DEFAULT_TYPOGRAPHY }
  }
}

function writePrefsFile(prefsFile, typography) {
  const clean = sanitizeTypographyPrefs(typography, DEFAULT_TYPOGRAPHY)
  fs.mkdirSync(path.dirname(prefsFile), { recursive: true })
  writeFileAtomicSync(
    prefsFile,
    `${JSON.stringify({
      schemaVersion: 1, updatedAt: new Date().toISOString(), typography: clean, defaultView: clean.defaultView,
    }, null, 2)}\n`,
    { mode: 0o600, fsync: true },
  )
  return clean
}

function defaultExtractRoutes() {
  return {
    mode: DEFAULT_ROUTE_MODE,
    simple: { ...DEFAULT_ROUTE_SPECS.simple },
    complex: { ...DEFAULT_ROUTE_SPECS.complex },
    hardest: { ...DEFAULT_ROUTE_SPECS.hardest },
  }
}

function resolveExtractConfigPath(configObj) {
  const raw = configObj?.extractSync?.config
  if (typeof raw !== 'string' || !raw.trim()) return ''
  const trimmed = raw.trim()
  return path.isAbsolute(trimmed) ? path.normalize(trimmed) : ''
}

function resolveExtractDataRoot(configObj) {
  const raw = configObj?.extractSync?.dataRoot
  if (typeof raw === 'string' && raw.trim() && path.isAbsolute(raw.trim())) {
    return path.normalize(raw.trim())
  }
  const cfgPath = resolveExtractConfigPath(configObj)
  return cfgPath ? path.dirname(cfgPath) : ''
}

function resolvePeriodicTaskName(configObj) {
  const raw = configObj?.extractSync?.taskName
  return typeof raw === 'string' && raw.trim() ? raw.trim() : DEFAULT_WINDOWS_TASK_NAME
}

function readPeriodicScanSnapshot(configObj) {
  const dataRoot = resolveExtractDataRoot(configObj)
  const taskName = resolvePeriodicTaskName(configObj)
  try {
    const state = readScheduleState(dataRoot)
    return {
      ...state,
      taskName,
      silentMode: 'conhost-headless',
    }
  } catch {
    return {
      available: false,
      enabled: false,
      paused: true,
      intervalMinutes: DEFAULT_PERIODIC_INTERVAL_MINUTES,
      defaultIntervalMinutes: DEFAULT_PERIODIC_INTERVAL_MINUTES,
      presets: [...PERIODIC_INTERVAL_PRESETS],
      consecutiveFailures: 0,
      circuitOpen: false,
      inProgress: false,
      lastOutcome: null,
      lastFinishedAt: null,
      nextDueAt: null,
      taskName,
      silentMode: 'conhost-headless',
    }
  }
}

function normalizePeriodicScanPatch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw configError('INVALID_PAYLOAD', 'periodicScan 必须为对象')
  }
  const hasEnabled = raw.enabled !== undefined
  if (hasEnabled && typeof raw.enabled !== 'boolean') {
    throw configError('INVALID_PAYLOAD', 'periodicScan.enabled 必须为布尔值')
  }
  const rawInterval = raw.intervalMinutes ?? raw.interval_minutes
  const hasInterval = rawInterval !== undefined
  let intervalMinutes
  if (hasInterval) {
    const parsedNum = typeof rawInterval === 'string' && /^\d+$/.test(rawInterval.trim())
      ? Number.parseInt(rawInterval.trim(), 10)
      : rawInterval
    if (!Number.isInteger(parsedNum) || parsedNum < 1 || parsedNum > 1440) {
      throw configError('INVALID_PERIODIC_INTERVAL', '扫描频率必须为 1 至 1440 之间的整数分钟')
    }
    intervalMinutes = parsedNum
  }
  if (!hasEnabled && !hasInterval) {
    throw configError('INVALID_PAYLOAD', 'periodicScan 缺少可写字段')
  }
  return {
    ...(hasEnabled ? { enabled: raw.enabled } : {}),
    ...(hasInterval ? { intervalMinutes } : {}),
  }
}

function uniquePathList(...values) {
  const result = []
  const seen = new Set()
  for (const value of values) {
    const list = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])
    for (const item of list) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed) continue
      const key = trimmed.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      result.push(trimmed)
    }
  }
  return result
}

function readExtractSyncMetadata(configObj) {
  const discoverySources = []
  const extractRoutes = defaultExtractRoutes()
  const cfgPath = resolveExtractConfigPath(configObj)
  if (!cfgPath || !fs.existsSync(cfgPath)) {
    return { discoverySources, extractRoutes, configPath: cfgPath }
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    if (Array.isArray(parsed?.discovery)) {
      for (const entry of parsed.discovery) {
        if (!entry || typeof entry !== 'object') continue
        const configuredWorkspaces = uniquePathList(entry.workspace, entry.workspaces)
        const allowedWorkspaces = uniquePathList(entry.allowed_workspaces, configuredWorkspaces)
        discoverySources.push({
          provider: String(entry.provider || ''),
          sourceId: String(entry.source_id || ''),
          projectId: String(entry.project_id || ''),
          enabled: entry.enabled !== false,
          allowedWorkspaces,
          configuredWorkspaces,
          directoryCount: allowedWorkspaces.length,
          roots: {
            sessionRoot: typeof entry.session_root === 'string' ? entry.session_root : '',
            sessionsRoot: typeof entry.sessions_root === 'string' ? entry.sessions_root : '',
            brainRoot: typeof entry.brain_root === 'string' ? entry.brain_root : '',
            conversationsRoot: typeof entry.conversations_root === 'string' ? entry.conversations_root : '',
          },
        })
      }
    }
    if (parsed?.extract_routes && typeof parsed.extract_routes === 'object' && !Array.isArray(parsed.extract_routes)) {
      if (parsed.extract_routes.mode === 'two_tier' || parsed.extract_routes.mode === 'three_tier') {
        extractRoutes.mode = parsed.extract_routes.mode
      }
      for (const tier of ROUTE_TIERS) {
        const override = parsed.extract_routes[tier]
        if (!override || typeof override !== 'object') continue
        if (typeof override.id === 'string' && override.id.trim()) {
          extractRoutes[tier].id = override.id.trim()
        }
        const effort = override.reasoning_effort ?? override.reasoningEffort
        if (typeof effort === 'string' && ALLOWED_EFFORTS.has(effort.trim())) {
          extractRoutes[tier].reasoningEffort = effort.trim()
        }
      }
    }
  } catch { /* 只读解析失败时保留默认展示，不阻断服务 */ }
  return { discoverySources, extractRoutes, configPath: cfgPath }
}

function configError(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status })
}

function normalizeWorkspacePath(raw) {
  if (typeof raw !== 'string') throw configError('INVALID_WORKSPACE', '工作区路径必须为字符串')
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length >= 32768 || trimmed.includes('\0')) {
    throw configError('INVALID_WORKSPACE', '工作区路径为空或过长')
  }
  if (/^(?:\\\\|\/\/)/.test(trimmed)) throw configError('INVALID_WORKSPACE', '禁止 UNC 或网络路径')
  const slashed = trimmed.replace(/\//g, '\\')
  if (!/^[A-Za-z]:\\/.test(slashed)) throw configError('INVALID_WORKSPACE', '工作区必须是盘符下的绝对路径')
  const withoutTrailing = slashed.replace(/\\+$/g, '')
  if (/^[A-Za-z]:$/.test(withoutTrailing)) throw configError('INVALID_WORKSPACE', '禁止配置盘符根目录')
  const parts = withoutTrailing.slice(3).split('\\')
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw configError('INVALID_WORKSPACE', '工作区路径必须规范，禁止相对跳转')
  }
  if (parts.some((part) => FORBIDDEN_WORKSPACE_PART.test(part))) {
    throw configError('INVALID_WORKSPACE', '工作区禁止包含凭据或敏感目录')
  }
  const normalized = `${withoutTrailing[0].toUpperCase()}${withoutTrailing.slice(1)}`
  let home = ''
  try { home = path.resolve(os.homedir()).replace(/\//g, '\\').replace(/\\+$/g, '') } catch {}
  if (home && normalized.toLowerCase() === home.toLowerCase()) {
    throw configError('INVALID_WORKSPACE', '禁止直接授权用户家目录')
  }
  let current = normalized
  while (true) {
    if (fs.existsSync(current)) {
      let st
      try { st = fs.lstatSync(current) } catch { throw configError('INVALID_WORKSPACE', '工作区路径不可访问') }
      if (st.isSymbolicLink()) throw configError('INVALID_WORKSPACE', '工作区禁止符号链接或重解析点')
      try {
        const resolved = fs.realpathSync.native(current)
        if (path.resolve(resolved).toLowerCase() !== path.resolve(current).toLowerCase()) {
          throw configError('INVALID_WORKSPACE', '工作区禁止符号链接或重解析点')
        }
      } catch (error) {
        if (error?.code === 'INVALID_WORKSPACE') throw error
        throw configError('INVALID_WORKSPACE', '工作区路径校验失败')
      }
      if (current.toLowerCase() === normalized.toLowerCase() && !st.isDirectory()) {
        throw configError('INVALID_WORKSPACE', '工作区必须是目录')
      }
      break
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return normalized
}

function normalizeAllowedWorkspaces(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 32) {
    throw configError('INVALID_WORKSPACES', 'allowed_workspaces 必须是 1 到 32 个目录')
  }
  const result = []
  const seen = new Set()
  for (const item of raw) {
    const normalized = normalizeWorkspacePath(item)
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(normalized)
  }
  if (!result.length) throw configError('INVALID_WORKSPACES', 'allowed_workspaces 不能为空')
  return result
}

function pathWithin(candidate, root) {
  const cand = String(candidate).replace(/\//g, '\\').replace(/\\+$/g, '').toLowerCase()
  const base = String(root).replace(/\//g, '\\').replace(/\\+$/g, '').toLowerCase()
  return cand === base || cand.startsWith(`${base}\\`)
}

function readConfigDocument(cfgPath) {
  if (!cfgPath || !fs.existsSync(cfgPath)) throw configError('CONFIG_UNAVAILABLE', '采集服务配置文件不可用', 503)
  let parsed
  try { parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) } catch {
    throw configError('CONFIG_INVALID', '采集服务配置不是合法 JSON', 500)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.discovery)) {
    throw configError('CONFIG_INVALID', '采集服务配置缺少 discovery 数组', 500)
  }
  return parsed
}

function backupPathFor(file) {
  const dir = path.dirname(file)
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const base = `${path.basename(file)}.bak-${stamp}`
  let candidate = path.join(dir, base)
  let index = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}-${index}`)
    index += 1
  }
  return candidate
}

function writeConfigDocument(cfgPath, document) {
  const backup = backupPathFor(cfgPath)
  fs.copyFileSync(cfgPath, backup, fs.constants.COPYFILE_EXCL)
  writeFileAtomicSync(cfgPath, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600, fsync: true })
  return backup
}

function findDiscoveryEntry(document, provider, sourceId) {
  const entry = document.discovery.find((row) => row && typeof row === 'object'
    && row.provider === provider && row.source_id === sourceId)
  if (!entry) throw configError('DISCOVERY_NOT_FOUND', '未找到对应的采集端配置', 404)
  return entry
}

function normalizeDiscoveryPatch(raw) {
  const patch = Array.isArray(raw) ? raw[0] : raw
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw configError('INVALID_PAYLOAD', '采集开关更新必须为对象')
  }
  const provider = typeof patch.provider === 'string' ? patch.provider.trim() : ''
  const sourceId = typeof (patch.sourceId ?? patch.source_id) === 'string'
    ? String(patch.sourceId ?? patch.source_id).trim() : ''
  if (!provider || !sourceId) throw configError('INVALID_PAYLOAD', '采集开关更新缺少 provider 或 sourceId')
  const hasEnabled = patch.enabled !== undefined
  if (hasEnabled && typeof patch.enabled !== 'boolean') {
    throw configError('INVALID_PAYLOAD', 'enabled 必须为布尔值')
  }
  const rawWorkspaces = patch.allowedWorkspaces ?? patch.allowed_workspaces
  const hasWorkspaces = rawWorkspaces !== undefined
  if (!hasEnabled && !hasWorkspaces) throw configError('INVALID_PAYLOAD', '采集开关更新没有可写字段')
  return {
    provider, sourceId,
    ...(hasEnabled ? { enabled: patch.enabled } : {}),
    ...(hasWorkspaces ? { allowedWorkspaces: normalizeAllowedWorkspaces(rawWorkspaces) } : {}),
  }
}

function applyDiscoveryPatch(document, patch) {
  const entry = findDiscoveryEntry(document, patch.provider, patch.sourceId)
  if (patch.enabled !== undefined) entry.enabled = patch.enabled
  if (patch.allowedWorkspaces !== undefined) {
    const configured = uniquePathList(entry.workspace, entry.workspaces)
    for (const workspace of configured) {
      if (!patch.allowedWorkspaces.some((root) => pathWithin(workspace, root))) {
        throw configError('BASE_WORKSPACE_EXCLUDED', `授权列表必须保留当前采集目录：${workspace}`)
      }
    }
    entry.allowed_workspaces = [...patch.allowedWorkspaces]
  }
  return entry
}

function normalizeRouteUpdate(raw, parsed, currentRoutes) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw configError('INVALID_PAYLOAD', 'extractRoutes 必须为对象')
  }
  const source = raw.routes && typeof raw.routes === 'object' && !Array.isArray(raw.routes) ? raw.routes : raw
  let mode = raw.mode ?? parsed.routeMode ?? source.mode ?? currentRoutes.mode
  if (parsed.hardestEnabled !== undefined) {
    if (typeof parsed.hardestEnabled !== 'boolean') throw configError('INVALID_PAYLOAD', 'hardestEnabled 必须为布尔值')
    mode = parsed.hardestEnabled ? 'three_tier' : 'two_tier'
  }
  if (typeof mode !== 'string' || !ROUTE_CONFIG_MODES.has(mode)) {
    throw configError('INVALID_ROUTE_MODE', '路由模式仅允许 two_tier 或 three_tier')
  }
  const updates = {}
  for (const tier of ROUTE_TIERS) {
    const candidate = source[tier]
    if (candidate === undefined) {
      updates[tier] = {
        id: currentRoutes[tier].id,
        reasoningEffort: currentRoutes[tier].reasoningEffort,
        explicit: false,
      }
      continue
    }
    if (typeof candidate === 'string') {
      updates[tier] = {
        id: candidate.trim(), reasoningEffort: ROUTE_EFFORT_DEFAULTS[tier], explicit: true,
      }
      continue
    }
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw configError('INVALID_ROUTE', `extractRoutes.${tier} 必须为对象`)
    }
    const id = candidate.id === undefined ? currentRoutes[tier].id : String(candidate.id).trim()
    const effortRaw = candidate.reasoningEffort ?? candidate.reasoning_effort
    const effort = effortRaw === undefined ? currentRoutes[tier].reasoningEffort : String(effortRaw).trim()
    updates[tier] = { id, reasoningEffort: effort, explicit: true }
  }
  for (const tier of ROUTE_TIERS) {
    const update = updates[tier]
    if (!MODEL_ID_RE.test(update.id)) throw configError('INVALID_ROUTE_MODEL', `extractRoutes.${tier}.id 无效`)
    if (!ALLOWED_EFFORTS.has(update.reasoningEffort)) {
      throw configError('INVALID_ROUTE_EFFORT', `extractRoutes.${tier}.reasoning_effort 无效`)
    }
  }
  return { mode, updates }
}

function roundPrice(value) {
  return Number((Number(value) * 1_000_000).toFixed(6))
}

function normalizeModelCatalog(catalog) {
  if (!catalog || typeof catalog !== 'object' || !Array.isArray(catalog.data)) {
    throw configError('MODEL_CATALOG_INVALID', 'Magpie 模型目录格式无效', 502)
  }
  const registeredModelIds = []
  const models = []
  let unqualifiedCount = 0
  for (const row of catalog.data) {
    if (!row || typeof row !== 'object') continue
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (!MODEL_ID_RE.test(id)) continue
    registeredModelIds.push(id)
    let prompt = NaN
    let completion = NaN
    if (row.pricing && typeof row.pricing === 'object') {
      prompt = Number(row.pricing.prompt)
      completion = Number(row.pricing.completion)
    }
    const levels = []
    const seenLevels = new Set()
    const addLevel = (value) => {
      if (typeof value !== 'string') return
      const trimmed = value.trim()
      if (!ALLOWED_EFFORTS.has(trimmed) || seenLevels.has(trimmed)) return
      seenLevels.add(trimmed)
      levels.push(trimmed)
    }
    if (Array.isArray(row.supported_reasoning_levels)) {
      for (const item of row.supported_reasoning_levels) {
        addLevel(item && typeof item === 'object' ? item.effort : item)
      }
    }
    if (Array.isArray(row.reasoning_levels)) row.reasoning_levels.forEach(addLevel)
    if (!Number.isFinite(prompt) || !Number.isFinite(completion) || prompt < 0 || completion <= 0 || levels.length === 0) {
      unqualifiedCount += 1
      continue
    }
    const eligibleTiers = ROUTE_TIERS.filter((tier) => levels.includes(ROUTE_EFFORT_DEFAULTS[tier]))
    if (eligibleTiers.length === 0) {
      unqualifiedCount += 1
      continue
    }
    const promptPerMillion = roundPrice(prompt)
    const completionPerMillion = roundPrice(completion)
    models.push({
      id,
      displayName: typeof row.display_name === 'string' && row.display_name.trim() ? row.display_name.trim() : id,
      ownedBy: typeof row.owned_by === 'string' ? row.owned_by : '',
      pricing: { prompt: String(prompt), completion: String(completion) },
      pricingPerMillion: { input: promptPerMillion, output: completionPerMillion },
      promptPerMillion,
      completionPerMillion,
      inputPerMillion: promptPerMillion,
      outputPerMillion: completionPerMillion,
      reasoningEfforts: levels,
      eligibleTiers,
    })
  }
  return { models, registeredModelIds, unqualifiedCount }
}

async function fetchMagpieModels(url = MAGPIE_MODELS_URL, timeoutMs = 1500) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json' } })
    if (!response.ok) throw configError('MODEL_CATALOG_UNAVAILABLE', `Magpie 模型目录返回 HTTP ${response.status}`, 503)
    const payload = await response.json()
    if (!payload || !Array.isArray(payload.data)) throw configError('MODEL_CATALOG_INVALID', 'Magpie 模型目录格式无效', 502)
    return payload
  } catch (error) {
    if (['MODEL_CATALOG_UNAVAILABLE', 'MODEL_CATALOG_INVALID'].includes(error?.code)) throw error
    throw configError('MODEL_CATALOG_UNAVAILABLE', '无法连接本机 Magpie 网关读取模型目录', 503)
  } finally {
    clearTimeout(timer)
  }
}

function validateRouteAgainstCatalog(routeUpdate, catalog, currentRoutes, configDocument) {
  if (!catalog) throw configError('MODEL_CATALOG_UNAVAILABLE', '模型目录不可用', 503)
  const byId = new Map(catalog.models.map((model) => [model.id, model]))
  for (const tier of ROUTE_TIERS) {
    const update = routeUpdate.updates[tier]
    const active = tier !== 'hardest' || routeUpdate.mode === 'three_tier'
    if (!active) {
      const existing = currentRoutes[tier]?.id
      if (update.id !== existing && !byId.has(update.id)) {
        throw configError('MODEL_UNAVAILABLE', `极难档模型未通过网关价格与推理级别门禁：${update.id}`)
      }
      continue
    }
    const model = byId.get(update.id)
    if (!model) {
      throw configError('MODEL_UNAVAILABLE', `网关未注册或未通过门禁的精确模型：${update.id}`)
    }
    if (!model.reasoningEfforts.includes(update.reasoningEffort)) {
      throw configError('MODEL_UNAVAILABLE', `模型 ${update.id} 不支持 reasoning_effort=${update.reasoningEffort}`)
    }
  }
  const existingRaw = configDocument.extract_routes && typeof configDocument.extract_routes === 'object'
    && !Array.isArray(configDocument.extract_routes) ? configDocument.extract_routes : {}
  const next = { mode: routeUpdate.mode }
  for (const tier of ROUTE_TIERS) {
    const update = routeUpdate.updates[tier]
    const previous = existingRaw[tier] && typeof existingRaw[tier] === 'object' ? existingRaw[tier] : {}
    const spec = { id: update.id, reasoning_effort: update.reasoningEffort }
    if (Number.isInteger(previous.max_output_tokens)) spec.max_output_tokens = previous.max_output_tokens
    next[tier] = spec
  }
  return next
}

function containsForbiddenPrefKey(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return false
  if (Array.isArray(value)) return value.some((item) => containsForbiddenPrefKey(item, depth + 1))
  return Object.keys(value).some((key) => FORBIDDEN_PREF_KEYS.has(key)
    || containsForbiddenPrefKey(value[key], depth + 1))
}
const STANDALONE_DIR = path.join(ROOT, 'assets', 'standalone')
const STANDALONE_JS_DIR = path.join(STANDALONE_DIR, 'js')
const STANDALONE_CSS_DIR = path.join(STANDALONE_DIR, 'css')
const STANDALONE_FONTS_DIR = path.join(STANDALONE_DIR, 'fonts')
const HTML = fs.readFileSync(path.join(STANDALONE_DIR, 'index.html'))
const STATIC_EXACT = new Map([
  ['/favicon.ico', { file: path.join(STANDALONE_DIR, 'favicon.ico'), type: 'image/x-icon' }],
  ['/static/favicon.ico', { file: path.join(STANDALONE_DIR, 'favicon.ico'), type: 'image/x-icon' }],
  ['/static/favicon.svg', { file: path.join(STANDALONE_DIR, 'favicon.svg'), type: 'image/svg+xml; charset=utf-8' }],
  ['/static/favicon-256.png', { file: path.join(STANDALONE_DIR, 'favicon-256.png'), type: 'image/png' }],
  ['/static/manifest.webmanifest', { file: path.join(STANDALONE_DIR, 'manifest.webmanifest'), type: 'application/manifest+json; charset=utf-8' }],
])
const STATIC_JS_RE = /^\/static\/js\/([a-z0-9][a-z0-9-]*\.js)$/
const STATIC_CSS_RE = /^\/static\/css\/([a-z0-9][a-z0-9-]*\.css)$/
const STATIC_FONT_RE = /^\/static\/fonts\/([a-z0-9][a-z0-9-]*\.woff2)$/

function resolveStaticAsset(rawPathname, parsedPathname) {
  if (/%2e|%2f|%5c|\\/i.test(rawPathname)) return null
  if (STATIC_EXACT.has(parsedPathname)) return STATIC_EXACT.get(parsedPathname)
  let match = STATIC_JS_RE.exec(parsedPathname)
  if (match) {
    const file = path.join(STANDALONE_JS_DIR, match[1])
    if (path.dirname(file) !== STANDALONE_JS_DIR) return null
    return { file, type: 'text/javascript; charset=utf-8' }
  }
  match = STATIC_CSS_RE.exec(parsedPathname)
  if (match) {
    const file = path.join(STANDALONE_CSS_DIR, match[1])
    if (path.dirname(file) !== STANDALONE_CSS_DIR) return null
    return { file, type: 'text/css; charset=utf-8' }
  }
  match = STATIC_FONT_RE.exec(parsedPathname)
  if (match) {
    const file = path.join(STANDALONE_FONTS_DIR, match[1])
    if (path.dirname(file) !== STANDALONE_FONTS_DIR) return null
    return { file, type: 'font/woff2' }
  }
  return null
}
const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
})

function timingSafeText(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function cookieToken(req) {
  const raw = req.headers.cookie
  if (typeof raw !== 'string') return null
  for (const piece of raw.split(';')) {
    const idx = piece.indexOf('=')
    if (idx < 0) continue
    if (piece.slice(0, idx).trim() === COOKIE_NAME) return piece.slice(idx + 1).trim()
  }
  return null
}

function send(res, status, body, headers = {}, method = 'GET') {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8')
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Length': payload.length, ...headers })
  if (method === 'HEAD') res.end()
  else res.end(payload)
}

function jsonResponse(res, payload, status = 200) {
  send(res, status, JSON.stringify(payload), {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
  })
}

function readNodeBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(Object.assign(new Error('请求正文过大'), { code: 'BODY_TOO_LARGE' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export function findEdge(env = process.env, platform = process.platform) {
  if (platform !== 'win32') return null
  const candidates = [
    env.HANLIN_EDGE_PATH,
    env['ProgramFiles(x86)'] && path.join(env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    env.ProgramFiles && path.join(env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean)
  return candidates.find((candidate) => { try { return fs.statSync(candidate).isFile() } catch { return false } }) ?? null
}

function launchEdge(url, { env = process.env, platform = process.platform, spawnImpl = spawn } = {}) {
  const edge = findEdge(env, platform)
  if (!edge) return false
  try {
    const profileDir = (typeof env.HANLIN_EDGE_PROFILE_DIR === 'string' && env.HANLIN_EDGE_PROFILE_DIR.trim())
      ? env.HANLIN_EDGE_PROFILE_DIR.trim()
      : path.join(os.homedir(), '.hanlin-ui-edge-profile')
    const child = spawnImpl(edge, [
      `--app=${url}`,
      '--window-size=1380,880',
      `--user-data-dir=${profileDir}`,
      '--class=HanlinReviewApp',
      '--no-first-run',
      '--no-default-browser-check',
    ], {
      detached: true, stdio: 'ignore', windowsHide: false, shell: false,
    })
    child.on?.('error', () => {})
    child.unref()
    return true
  } catch { return false }
}

export async function startStandaloneUi(options = {}) {
  const dataDir = path.resolve(String(options.dataDir || ''))
  if (!options.dataDir || !path.isAbsolute(String(options.dataDir))) throw new Error('hanlin-ui: 必须提供绝对路径 dataDir')
  fs.mkdirSync(dataDir, { recursive: true })
  const prefsFile = typeof options.prefsFile === 'string' && options.prefsFile.trim()
    ? path.resolve(options.prefsFile.trim())
    : path.join(os.homedir(), '.hanlin-ui-prefs.json')
  const magpieModelsUrl = typeof options.magpieModelsUrl === 'string' && options.magpieModelsUrl.trim()
    ? options.magpieModelsUrl.trim()
    : MAGPIE_MODELS_URL
  const modelsTimeoutMs = Number.isFinite(options.modelsTimeoutMs) && options.modelsTimeoutMs >= 100
    ? options.modelsTimeoutMs
    : 1500
  const fetchModelsImpl = typeof options.fetchModels === 'function'
    ? options.fetchModels
    : (args) => fetchMagpieModels(args?.url ?? magpieModelsUrl, args?.timeoutMs ?? modelsTimeoutMs)
  const syncPeriodicTaskImpl = typeof options.syncPeriodicTask === 'function'
    ? options.syncPeriodicTask
    : (options.manageSystemTask === true && process.platform === 'win32' ? syncWindowsScheduledTask : null)
  const searchEngine = SEARCH_ENGINES.includes(options.searchEngine) ? options.searchEngine : 'lexical-v1'
  const retrieve = (entries, query) => (searchEngine === 'lexical-v1'
    ? searchEntriesLegacy(entries, query) : searchEntries(entries, query))
  const maintenanceTickets = new Set()
  let paused = false
  const maintenanceVerifier = (auth, operation) => {
    if (!auth || !maintenanceTickets.has(auth.id)) return { ok: false, code: 'INVALID_MAINTENANCE' }
    if (!Number.isSafeInteger(auth.at) || Date.now() - auth.at > 60_000) return { ok: false, code: 'MAINTENANCE_EXPIRED' }
    return auth.scope === 'purge' && operation === 'restore'
      ? { ok: true } : { ok: false, code: 'OPERATION_DENIED' }
  }
  const purgeMaintenanceGate = createWriteGate({ actor: 'user', confirmed: true, maintenance: true, source: 'hanlin-ui-standalone-purge' })
  const store = openMemoryStore({
    file: path.join(dataDir, 'memory.json'), lockMode: 'short', searchEngine,
    gate: userGate({ source: 'hanlin-ui-standalone-instance' }), maintenanceVerifier,
  })
  const knownProjects = new Set()
  for (const root of Array.isArray(options.projectRoots) ? options.projectRoots : []) {
    const id = typeof root === 'string' ? root : root?.projectId
    if (typeof id === 'string' && id.trim()) knownProjects.add(id.trim())
  }
  for (const id of Array.isArray(options.projects) ? options.projects : []) {
    if (typeof id === 'string' && id.trim()) knownProjects.add(id.trim())
  }
  for (const entry of store.all()) if (entry.projectId) knownProjects.add(entry.projectId)
  const config = {
    ...(options.config ?? {}),
    ...(options.extractSync ? { extractSync: options.extractSync } : {}),
    ...(options.proposalQueueDir ? { proposalQueueDir: options.proposalQueueDir } : {}),
    projectRoots: options.projectRoots ?? options.config?.projectRoots ?? [],
    searchEngine,
  }
  const proposalQueueDir = typeof options.proposalQueueDir === 'string' && path.isAbsolute(options.proposalQueueDir)
    ? path.resolve(options.proposalQueueDir)
    : resolveProposalQueueDir(config)
  let lastProposalInbox = { queueDir: proposalQueueDir, scanned: 0, ingested: 0, duplicates: 0, held: 0 }
  const syncProposalInbox = () => {
    try {
      const report = ingestProposalQueue({
        queueDir: proposalQueueDir, store, governanceStore: store.governanceStore,
        modelGate, fallbackProjectId: [...knownProjects][0] ?? null,
      })
      if (report.scanned > 0) lastProposalInbox = report
      return report
    } catch { return lastProposalInbox }
  }
  syncProposalInbox()

  const fallbackProjectId = () => [...knownProjects][0] ?? null
  const injectedRunJob = typeof options.runExtractJob === 'function' ? options.runExtractJob : runConfirmed
  const persistReceipt = options.persistJobReceipt !== false
  const jobRunner = async (jobOptions, body, deps = {}) => {
    const receipt = await injectedRunJob(jobOptions, body, deps)
    if (persistReceipt) {
      const dir = path.join(dataDir, 'extract-sync-receipts')
      const record = {
        schemaVersion: 1, jobId: deps.jobId ?? null, planId: body?.planId ?? null,
        finishedAt: new Date().toISOString(),
        status: receipt?.result?.status ?? 'unknown',
        summary: receipt?.result?.summary ?? {},
        merge: receipt?.merge ?? null,
      }
      writeFileAtomicSync(path.join(dir, `${String(deps.jobId ?? crypto.randomUUID())}.json`),
        JSON.stringify(record, null, 2) + '\n', { mode: 0o600, fsync: true })
    }
    return receipt
  }
  const extractJobs = createExtractJobManager({ runJob: jobRunner })
  const service = createReviewService({ store })
  const uiTrusted = Object.freeze({ actor: 'user', confirmed: true, sessionId: 'ui:standalone' })
  const requestAuthToken = Symbol('hanlin-standalone-request-auth')
  const routes = createHttpRoutes({
    service, store, retrieve, config, knownProjects, dataDir, uiTrusted,
    syncProposalInbox, getProposalInbox: () => lastProposalInbox, extractJobs,
    authorizeWrite: ({ request }) => (
      request?.[requestAuthToken] === true
        ? { ok: true }
        : { ok: false, status: 403, code: 'UNAUTHORIZED', error: '写操作缺少已鉴权会话' }
    ),
    isPaused: () => paused,
    setPaused: (value) => { paused = Boolean(value) },
    extractRunDeps: {
      modelGate, mergeStagedPending, fallbackProjectId: fallbackProjectId(),
      governanceDb: store.dbPath || null,
      proposalQueueDir: proposalQueueDir || null,
    },
    maintenanceTickets, purgeMaintenanceGate, mode: 'standalone', includeHostExtensions: false, apiPrefix: '/api',
  })
  const apiRoutes = new Map()
  for (const spec of routes) {
    apiRoutes.set(spec.path, spec)
  }
  const settingsSnapshot = () => {
    const metadata = readExtractSyncMetadata(config)
    const typography = readPrefsFile(prefsFile)
    const periodicScan = readPeriodicScanSnapshot(config)
    return {
      ok: true,
      typography,
      defaultView: typography.defaultView,
      discoverySources: metadata.discoverySources,
      periodicScan,
      extractRoutes: metadata.extractRoutes,
      routeMode: metadata.extractRoutes.mode,
      paused,
      storage: {
        dataDir,
        governanceDbPath: store.dbPath || '',
        storageEngine: 'sqlite-wal',
        proposalQueueDir: proposalQueueDir || '',
        searchEngine,
        configPath: metadata.configPath || '',
      },
    }
  }

  const heartbeatMs = Number.isFinite(options.heartbeatMs) ? Math.max(1, options.heartbeatMs) : STANDALONE_DEFAULTS.heartbeatMs
  const graceMs = Number.isFinite(options.graceMs) ? Math.max(0, options.graceMs) : STANDALONE_DEFAULTS.graceMs
  const startupMs = Number.isFinite(options.startupMs) ? Math.max(0, options.startupMs) : STANDALONE_DEFAULTS.startupMs
  const maxBodyBytes = Number.isFinite(options.maxBodyBytes) ? options.maxBodyBytes : STANDALONE_DEFAULTS.maxBodyBytes
  let startupToken = crypto.randomBytes(32).toString('base64url')
  const sessionToken = crypto.randomBytes(32).toString('base64url')
  let port = 0
  let expectedHost = ''
  let expectedOrigin = ''
  let startupTimer = null
  let graceTimer = null
  let shuttingDown = false
  let exitPending = false
  let exitReason = null
  let resolveExit
  const exitPromise = new Promise((resolve) => { resolveExit = resolve })
  const sse = new Map()

  const clearStartupTimer = () => { if (startupTimer) { clearTimeout(startupTimer); startupTimer = null } }
  const clearGraceTimer = () => { if (graceTimer) { clearTimeout(graceTimer); graceTimer = null } }
  const removeSse = (res) => {
    const connection = sse.get(res)
    if (!connection) return
    clearInterval(connection.heartbeat)
    sse.delete(res)
    if (!shuttingDown && sse.size === 0) scheduleGrace()
  }
  const waitForExtractThenExit = async (reason) => {
    if (!exitPending || shuttingDown) return
    try { await extractJobs.waitForIdle() } catch {}
    if (!exitPending || shuttingDown) return
    if (sse.size > 0) { exitPending = false; return }
    if (extractJobs.status().status === 'running') return waitForExtractThenExit(reason)
    shutdown(reason)
  }
  const requestExit = (reason) => {
    if (shuttingDown) return
    if (sse.size > 0) return
    if (extractJobs.status().status === 'running') {
      exitPending = true
      waitForExtractThenExit(reason)
      return
    }
    shutdown(reason)
  }
  function scheduleGrace() {
    clearGraceTimer()
    if (shuttingDown || sse.size > 0) return
    graceTimer = setTimeout(() => { graceTimer = null; requestExit('sse-grace-expired') }, graceMs)
    graceTimer.unref?.()
  }
  function shutdown(reason) {
    if (shuttingDown) return exitPromise
    shuttingDown = true
    exitReason = reason
    exitPending = false
    clearStartupTimer()
    clearGraceTimer()
    for (const [res, connection] of sse) {
      clearInterval(connection.heartbeat)
      try { res.end() } catch {}
    }
    sse.clear()
    const finish = () => {
      try { service.close() } catch {}
      try { store.close() } catch {}
      const result = { exited: true, reason, exitCode: 0, residualLock: fs.existsSync(path.join(dataDir, 'memory.json.lock')) }
      resolveExit(result)
      if (options.exitProcess === true) setImmediate(() => process.exit(0))
    }
    try {
      server.close(finish)
      server.closeAllConnections?.()
    } catch { finish() }
    return exitPromise
  }

  const server = http.createServer(async (req, res) => {
    const method = req.method || 'GET'
    try {
      if (req.headers.host !== expectedHost) {
        jsonResponse(res, { ok: false, code: 'INVALID_HOST' }, 403)
        return
      }
      const incoming = new URL(req.url || '/', `http://${expectedHost}`)
      if (method === 'GET' && incoming.pathname === '/') {
        const supplied = incoming.searchParams.get('token')
        if (supplied !== null) {
          if (!startupToken || !timingSafeText(supplied, startupToken)) {
            jsonResponse(res, { ok: false, code: 'INVALID_OR_REPLAYED_TOKEN' }, 401)
            return
          }
          startupToken = null
          send(res, 200, HTML, {
            'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
            'Set-Cookie': `${COOKIE_NAME}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`,
          })
          return
        }
        if (!timingSafeText(cookieToken(req), sessionToken)) {
          jsonResponse(res, { ok: false, code: 'SESSION_REQUIRED' }, 401)
          return
        }
        send(res, 200, HTML, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        return
      }
      // 公开图标与 PWA 清单例外：Edge --app 首跳抓取图标/manifest 时可能不携带 Cookie；其余脚本与全部 /api/* 继续强制校验 Cookie
      const isPublicBrandAsset = incoming.pathname === '/favicon.ico'
        || incoming.pathname === '/static/favicon.ico'
        || incoming.pathname === '/static/favicon.svg'
        || incoming.pathname === '/static/favicon-256.png'
        || incoming.pathname === '/static/manifest.webmanifest'
      if (!isPublicBrandAsset && !timingSafeText(cookieToken(req), sessionToken)) {
        jsonResponse(res, { ok: false, code: 'SESSION_REQUIRED' }, 401)
        return
      }
      if (incoming.pathname === '/api/events') {
        if (method !== 'GET') { jsonResponse(res, { ok: false, code: 'METHOD_NOT_ALLOWED' }, 405); return }
        res.writeHead(200, {
          ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store, no-transform', Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        res.flushHeaders?.()
        res.write(': connected\n\n')
        clearStartupTimer()
        clearGraceTimer()
        exitPending = false
        const heartbeat = setInterval(() => {
          try { res.write(': heartbeat\n\n') } catch { removeSse(res) }
        }, heartbeatMs)
        heartbeat.unref?.()
        sse.set(res, { heartbeat })
        res.on('close', () => removeSse(res))
        req.on('close', () => removeSse(res))
        return
      }
      const rawPathname = String(req.url || '/').split('?')[0]
      const staticAsset = resolveStaticAsset(rawPathname, incoming.pathname)
      if (staticAsset) {
        if (!['GET', 'HEAD'].includes(method)) { jsonResponse(res, { ok: false, code: 'METHOD_NOT_ALLOWED' }, 405); return }
        let stat
        try { stat = fs.lstatSync(staticAsset.file) } catch { stat = null }
        if (!stat || !stat.isFile() || stat.isSymbolicLink()) { jsonResponse(res, { ok: false, code: 'NOT_FOUND' }, 404); return }
        send(res, 200, fs.readFileSync(staticAsset.file), {
          'Content-Type': staticAsset.type, 'Cache-Control': 'no-store',
        }, method)
        return
      }
      if (incoming.pathname === '/api/standalone/models') {
        if (method !== 'GET') {
          jsonResponse(res, { ok: false, code: 'METHOD_NOT_ALLOWED' }, 405)
          return
        }
        try {
          const rawCatalog = await fetchModelsImpl({ url: magpieModelsUrl, timeoutMs: modelsTimeoutMs })
          const catalog = normalizeModelCatalog(rawCatalog)
          const metadata = readExtractSyncMetadata(config)
          jsonResponse(res, {
            ok: true,
            source: magpieModelsUrl,
            checkedAt: new Date().toISOString(),
            count: catalog.models.length,
            models: catalog.models,
            registeredModelIds: catalog.registeredModelIds,
            unqualifiedCount: catalog.unqualifiedCount,
            routeMode: metadata.extractRoutes.mode,
            extractRoutes: metadata.extractRoutes,
          })
        } catch (error) {
          jsonResponse(res, {
            ok: false, code: error?.code ?? 'MODEL_CATALOG_UNAVAILABLE',
            error: String(error?.message ?? error),
          }, Number.isInteger(error?.status) ? error.status : 503)
        }
        return
      }
      if (incoming.pathname === '/api/standalone/settings') {
        if (method === 'GET') {
          jsonResponse(res, settingsSnapshot())
          return
        }
        if (method === 'POST') {
          if (req.headers.origin !== expectedOrigin) {
            jsonResponse(res, { ok: false, code: 'INVALID_ORIGIN' }, 403)
            return
          }
          try {
            const rawBuf = await readNodeBody(req, maxBodyBytes)
            const rawText = rawBuf.toString('utf8').trim()
            let parsed = {}
            if (rawText) {
              try { parsed = JSON.parse(rawText) } catch {
                jsonResponse(res, { ok: false, code: 'INVALID_JSON', error: '请求体不是合法 JSON' }, 400)
                return
              }
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              jsonResponse(res, { ok: false, code: 'INVALID_PAYLOAD', error: '设置负载必须为对象' }, 400)
              return
            }
            if (containsForbiddenPrefKey(parsed)) {
              jsonResponse(res, { ok: false, code: 'SECRET_FORBIDDEN', error: '偏好设置禁止包含任何密钥字段' }, 400)
              return
            }
            if (parsed.typography !== undefined
              && (!parsed.typography || typeof parsed.typography !== 'object' || Array.isArray(parsed.typography))) {
              jsonResponse(res, { ok: false, code: 'INVALID_PAYLOAD', error: 'typography 必须为对象' }, 400)
              return
            }
            const currentPrefs = readPrefsFile(prefsFile)
            const hasTypography = parsed.typography !== undefined
              || ['theme', 'size', 'font', 'customFont', 'defaultView'].some((key) => Object.hasOwn(parsed, key))
            const typographySource = parsed.typography !== undefined
              ? { ...parsed, ...parsed.typography }
              : parsed
            const rawDiscovery = parsed.discoveryUpdate ?? parsed.discovery
              ?? (Array.isArray(parsed.discoverySources) ? parsed.discoverySources[0] : undefined)
            const discoveryPatch = rawDiscovery === undefined ? null : normalizeDiscoveryPatch(rawDiscovery)
            const rawPeriodic = parsed.periodicScan ?? parsed.periodic_scan
            const periodicPatch = rawPeriodic === undefined ? null : normalizePeriodicScanPatch(rawPeriodic)
            const rawRoutes = parsed.extractRoutes ?? parsed.extract_routes
            const hasRoutes = rawRoutes !== undefined || parsed.routeMode !== undefined || parsed.hardestEnabled !== undefined
            if (hasRoutes && rawRoutes !== undefined
              && (!rawRoutes || typeof rawRoutes !== 'object' || Array.isArray(rawRoutes))) {
              throw configError('INVALID_PAYLOAD', 'extractRoutes 必须为对象')
            }
            let backupFile = ''
            let schedulerSync = null
            if (discoveryPatch || hasRoutes) {
              const cfgPath = resolveExtractConfigPath(config)
              const document = readConfigDocument(cfgPath)
              if (discoveryPatch) applyDiscoveryPatch(document, discoveryPatch)
              if (hasRoutes) {
                const currentMetadata = readExtractSyncMetadata(config)
                const rawCatalog = await fetchModelsImpl({ url: magpieModelsUrl, timeoutMs: modelsTimeoutMs })
                const catalog = normalizeModelCatalog(rawCatalog)
                const routeUpdate = normalizeRouteUpdate(rawRoutes ?? {}, parsed, currentMetadata.extractRoutes)
                document.extract_routes = validateRouteAgainstCatalog(
                  routeUpdate, catalog, currentMetadata.extractRoutes, document,
                )
              }
              backupFile = writeConfigDocument(cfgPath, document)
            }
            if (periodicPatch) {
              const extractDataRoot = resolveExtractDataRoot(config)
              const extractCfgPath = resolveExtractConfigPath(config)
              const nextPeriodic = configureScheduleState({
                dataRoot: extractDataRoot,
                enabled: periodicPatch.enabled,
                intervalMinutes: periodicPatch.intervalMinutes,
              })
              if (syncPeriodicTaskImpl) {
                const taskName = resolvePeriodicTaskName(config)
                const nodePath = typeof config?.extractSync?.node === 'string' && config.extractSync.node.trim()
                  ? config.extractSync.node.trim() : process.execPath
                const cliPath = path.join(ROOT, 'bin', 'hanlin-cli.mjs')
                try {
                  schedulerSync = await syncPeriodicTaskImpl({
                    taskName,
                    enabled: nextPeriodic.enabled,
                    intervalMinutes: nextPeriodic.intervalMinutes,
                    nodePath,
                    cliPath,
                    dataRoot: extractDataRoot,
                    configPath: extractCfgPath,
                    workDir: ROOT,
                  })
                } catch (syncError) {
                  schedulerSync = {
                    synced: false,
                    supported: true,
                    taskName,
                    error: String(syncError?.message ?? syncError),
                  }
                }
              }
            }
            if (hasTypography) {
              writePrefsFile(prefsFile, sanitizeTypographyPrefs({
                theme: typographySource.theme,
                size: typographySource.size,
                font: typographySource.font,
                customFont: typographySource.customFont,
                defaultView: typographySource.defaultView,
              }, currentPrefs))
            }
            jsonResponse(res, {
              ...settingsSnapshot(),
              ...(backupFile ? { backupFile } : {}),
              ...(schedulerSync ? { schedulerSync } : {}),
            })
          } catch (error) {
            jsonResponse(res, {
              ok: false, code: error?.code ?? 'SETTINGS_ERROR',
              error: String(error?.message ?? error),
            }, Number.isInteger(error?.status) ? error.status
              : (error?.code === 'BODY_TOO_LARGE' ? 413 : 400))
          }
          return
        }
        send(res, 405, JSON.stringify({ ok: false, code: 'METHOD_NOT_ALLOWED' }), {
          'Content-Type': 'application/json; charset=utf-8', Allow: 'GET, POST',
        })
        return
      }
      if (incoming.pathname === '/api/standalone/onboarding/discover') {
        if (method !== 'GET') {
          send(res, 405, JSON.stringify({ ok: false, code: 'METHOD_NOT_ALLOWED' }), {
            'Content-Type': 'application/json; charset=utf-8', Allow: 'GET',
          })
          return
        }
        try {
          const discoverFn = options.discoverOnboardingImpl ?? discoverOnboarding
          const extractDataRoot = resolveExtractDataRoot(config)
          const extractCfgPath = resolveExtractConfigPath(config)
          const extraWorkspaces = incoming.searchParams.getAll('workspace').filter(Boolean)
          const skipMemoryPlugins = incoming.searchParams.get('skipMemory') === '1'
          const skipGatewayProbe = incoming.searchParams.get('skipGateway') === '1'
          const payload = await discoverFn({
            dataRoot: extractDataRoot,
            configPath: extractCfgPath || null,
            extraWorkspaces,
            chatgptExport: incoming.searchParams.get('chatgptExport') || null,
            claudeExport: incoming.searchParams.get('claudeExport') || null,
            skipMemoryPlugins,
            skipGatewayProbe,
            ...(options.onboardingHome ? { home: options.onboardingHome } : {}),
            ...(options.onboardingEnv ? { env: options.onboardingEnv } : {}),
            ...(options.onboardingExtraAgentRoots ? { extraAgentRoots: options.onboardingExtraAgentRoots } : {}),
            ...(options.onboardingProbeFn ? { probeFn: options.onboardingProbeFn } : {}),
          })
          jsonResponse(res, payload)
        } catch (error) {
          jsonResponse(res, {
            ok: false,
            code: error?.code ?? 'ONBOARDING_DISCOVER_ERROR',
            error: String(error?.message ?? error),
          }, Number.isInteger(error?.status) ? error.status : 500)
        }
        return
      }
      if (incoming.pathname === '/api/standalone/onboarding/apply') {
        if (method !== 'POST') {
          send(res, 405, JSON.stringify({ ok: false, code: 'METHOD_NOT_ALLOWED' }), {
            'Content-Type': 'application/json; charset=utf-8', Allow: 'POST',
          })
          return
        }
        if (req.headers.origin !== expectedOrigin) {
          jsonResponse(res, { ok: false, code: 'INVALID_ORIGIN' }, 403)
          return
        }
        try {
          const rawBuf = await readNodeBody(req, maxBodyBytes)
          const rawText = rawBuf.toString('utf8').trim()
          let parsed = {}
          if (rawText) {
            try { parsed = JSON.parse(rawText) } catch {
              jsonResponse(res, { ok: false, code: 'INVALID_JSON', error: '请求体不是合法 JSON' }, 400)
              return
            }
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            jsonResponse(res, { ok: false, code: 'INVALID_PAYLOAD', error: '引导配置负载必须为对象' }, 400)
            return
          }
          if (containsForbiddenPrefKey(parsed)) {
            jsonResponse(res, { ok: false, code: 'SECRET_FORBIDDEN', error: '引导配置禁止包含任何密钥字段' }, 400)
            return
          }
          const runFn = options.runOnboardingImpl ?? runOnboarding
          const extractDataRoot = typeof parsed.dataRoot === 'string' && parsed.dataRoot.trim()
            ? parsed.dataRoot.trim()
            : resolveExtractDataRoot(config)
          const extractCfgPath = typeof parsed.configPath === 'string' && parsed.configPath.trim()
            ? parsed.configPath.trim()
            : resolveExtractConfigPath(config)
          const payload = await runFn({
            dataRoot: extractDataRoot,
            configPath: extractCfgPath,
            projectId: typeof parsed.projectId === 'string' && parsed.projectId.trim() ? parsed.projectId.trim() : undefined,
            chatgptExport: typeof parsed.chatgptExport === 'string' && parsed.chatgptExport.trim() ? parsed.chatgptExport.trim() : null,
            claudeExport: typeof parsed.claudeExport === 'string' && parsed.claudeExport.trim() ? parsed.claudeExport.trim() : null,
            extraWorkspaces: Array.isArray(parsed.extraWorkspaces) ? parsed.extraWorkspaces : [],
            selectedWorkspaces: Array.isArray(parsed.selectedWorkspaces) ? parsed.selectedWorkspaces : null,
            selectedProviders: Array.isArray(parsed.selectedProviders) ? parsed.selectedProviders : null,
            extraMemoryFiles: Array.isArray(parsed.extraMemoryFiles) ? parsed.extraMemoryFiles : [],
            importMemories: parsed.importMemories !== false,
            skipMemoryImport: parsed.skipMemoryImport === true,
            skipGatewayProbe: parsed.skipGatewayProbe === true,
            preferredGatewayKind: typeof parsed.preferredGatewayKind === 'string' ? parsed.preferredGatewayKind : null,
            profile: typeof parsed.profile === 'string' && parsed.profile.trim() ? parsed.profile.trim() : undefined,
            dryRun: parsed.dryRun === true,
            ...(options.onboardingHome ? { home: options.onboardingHome } : {}),
            ...(options.onboardingEnv ? { env: options.onboardingEnv } : {}),
            ...(options.onboardingExtraAgentRoots ? { extraAgentRoots: options.onboardingExtraAgentRoots } : {}),
            ...(options.onboardingProbeFn ? { probeFn: options.onboardingProbeFn } : {}),
          })
          if (parsed.dryRun !== true) {
            syncProposalInbox()
          }
          jsonResponse(res, payload)
        } catch (error) {
          jsonResponse(res, {
            ok: false,
            code: error?.code ?? 'ONBOARDING_APPLY_ERROR',
            error: String(error?.message ?? error),
          }, Number.isInteger(error?.status) ? error.status
            : (error?.code === 'BODY_TOO_LARGE' ? 413
              : (error?.code === 'INVALID_ARGUMENT' ? 400 : 400)))
        }
        return
      }
      if (incoming.pathname === '/api/standalone/mcp-connect/discover') {
        if (method !== 'GET') {
          send(res, 405, JSON.stringify({ ok: false, code: 'METHOD_NOT_ALLOWED' }), {
            'Content-Type': 'application/json; charset=utf-8', Allow: 'GET',
          })
          return
        }
        try {
          const discoverHostsFn = options.discoverMcpHostsImpl ?? discoverMcpHosts
          const extractDataRoot = resolveExtractDataRoot(config)
          const extractCfgPath = resolveExtractConfigPath(config)
          const hosts = discoverHostsFn({
            ...(options.onboardingHome ? { home: options.onboardingHome } : {}),
            ...(options.onboardingEnv ? { env: options.onboardingEnv } : {}),
            ...(options.platform ? { platform: options.platform } : {}),
          })
          const profileParam = incoming.searchParams.get('profile') || 'hanlin-compact'
          const projectParam = incoming.searchParams.get('projectId')
            || (typeof config?.extractSync?.project === 'string' && config.extractSync.project.trim()
              ? config.extractSync.project.trim() : undefined)
          const mcpConfig = extractDataRoot && extractCfgPath
            ? buildWangchaoMcpConfig({
              dataRoot: extractDataRoot,
              configPath: extractCfgPath,
              projectId: projectParam,
              profile: profileParam,
              allowPropose: true,
              nodeExe: typeof config?.extractSync?.node === 'string' && config.extractSync.node.trim()
                ? config.extractSync.node.trim() : process.execPath,
            })
            : null
          jsonResponse(res, { ok: true, protocol: 'wangchao/v1', hosts, mcp_config: mcpConfig })
        } catch (error) {
          jsonResponse(res, {
            ok: false,
            code: error?.code ?? 'MCP_CONNECT_DISCOVER_ERROR',
            error: String(error?.message ?? error),
          }, Number.isInteger(error?.status) ? error.status : 500)
        }
        return
      }
      if (incoming.pathname === '/api/standalone/mcp-connect/apply') {
        if (method !== 'POST') {
          send(res, 405, JSON.stringify({ ok: false, code: 'METHOD_NOT_ALLOWED' }), {
            'Content-Type': 'application/json; charset=utf-8', Allow: 'POST',
          })
          return
        }
        if (req.headers.origin !== expectedOrigin) {
          jsonResponse(res, { ok: false, code: 'INVALID_ORIGIN' }, 403)
          return
        }
        try {
          const rawBuf = await readNodeBody(req, maxBodyBytes)
          const rawText = rawBuf.toString('utf8').trim()
          let parsed = {}
          if (rawText) {
            try { parsed = JSON.parse(rawText) } catch {
              jsonResponse(res, { ok: false, code: 'INVALID_JSON', error: '请求体不是合法 JSON' }, 400)
              return
            }
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            jsonResponse(res, { ok: false, code: 'INVALID_PAYLOAD', error: 'MCP 注入负载必须为对象' }, 400)
            return
          }
          if (containsForbiddenPrefKey(parsed)) {
            jsonResponse(res, { ok: false, code: 'SECRET_FORBIDDEN', error: 'MCP 注入负载禁止包含密钥字段' }, 400)
            return
          }
          const applyHostsFn = options.applyMcpConnectImpl ?? applyMcpConnect
          const extractDataRoot = typeof parsed.dataRoot === 'string' && parsed.dataRoot.trim()
            ? parsed.dataRoot.trim() : resolveExtractDataRoot(config)
          const extractCfgPath = typeof parsed.configPath === 'string' && parsed.configPath.trim()
            ? parsed.configPath.trim() : resolveExtractConfigPath(config)
          const mcpConfig = buildWangchaoMcpConfig({
            dataRoot: extractDataRoot,
            configPath: extractCfgPath,
            projectId: typeof parsed.projectId === 'string' && parsed.projectId.trim()
              ? parsed.projectId.trim()
              : (typeof config?.extractSync?.project === 'string' && config.extractSync.project.trim()
                ? config.extractSync.project.trim() : undefined),
            profile: typeof parsed.profile === 'string' && parsed.profile.trim() ? parsed.profile.trim() : 'hanlin-compact',
            allowPropose: parsed.allowPropose !== false,
            nodeExe: typeof config?.extractSync?.node === 'string' && config.extractSync.node.trim()
              ? config.extractSync.node.trim() : process.execPath,
          })
          const payload = applyHostsFn({
            targetIds: Array.isArray(parsed.targetIds) ? parsed.targetIds : [],
            mcpServerSpec: mcpConfig.mcpServers.wangchao,
            dryRun: parsed.dryRun !== false,
            overwriteExisting: parsed.overwriteExisting === true,
            ...(options.onboardingHome ? { home: options.onboardingHome } : {}),
            ...(options.onboardingEnv ? { env: options.onboardingEnv } : {}),
            ...(options.platform ? { platform: options.platform } : {}),
          })
          jsonResponse(res, payload)
        } catch (error) {
          jsonResponse(res, {
            ok: false,
            code: error?.code ?? 'MCP_CONNECT_APPLY_ERROR',
            error: String(error?.message ?? error),
          }, Number.isInteger(error?.status) ? error.status
            : (error?.code === 'BODY_TOO_LARGE' ? 413 : 400))
        }
        return
      }
      const spec = apiRoutes.get(incoming.pathname)
      if (!spec) { jsonResponse(res, { ok: false, code: 'NOT_FOUND' }, 404); return }
      if (!spec.methods.includes(method)) {
        send(res, 405, JSON.stringify({ ok: false, code: 'METHOD_NOT_ALLOWED' }), {
          'Content-Type': 'application/json; charset=utf-8', Allow: spec.methods.join(', '),
        })
        return
      }
      if (method === 'POST' && req.headers.origin !== expectedOrigin) {
        jsonResponse(res, { ok: false, code: 'INVALID_ORIGIN' }, 403)
        return
      }
      const body = ['GET', 'HEAD'].includes(method) ? undefined : await readNodeBody(req, maxBodyBytes)
      const controller = new AbortController()
      res.on('close', () => { if (!res.writableEnded) controller.abort() })
      const headers = {}
      if (typeof req.headers['content-type'] === 'string') headers['content-type'] = req.headers['content-type']
      const request = new Request(`http://${expectedHost}${incoming.pathname}${incoming.search}`, {
        method, headers, body, signal: controller.signal,
      })
      Object.defineProperty(request, requestAuthToken, { value: true, enumerable: false })
      const response = await spec.fetch(request)
      send(res, response.status, Buffer.from(await response.arrayBuffer()), {
        'Content-Type': response.headers.get('content-type') || 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      }, method)
    } catch (error) {
      if (!res.headersSent) jsonResponse(res, {
        ok: false, code: error?.code ?? 'INTERNAL_ERROR', error: String(error?.message ?? error),
      }, Number.isInteger(error?.status) ? error.status : (error?.code === 'BODY_TOO_LARGE' ? 413 : 500))
      else { try { res.end() } catch {} }
    }
  })
  server.keepAliveTimeout = 5000

  const requestedPort = Number.isInteger(options.port) && options.port >= 0 && options.port <= 65535
    ? options.port
    : 0
  let portFallback = false
  const listenOnce = (targetPort) => new Promise((resolve, reject) => {
    const onErr = (err) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onErr)
      resolve()
    }
    server.once('error', onErr)
    server.once('listening', onListening)
    server.listen(targetPort, '127.0.0.1')
  })
  try {
    await listenOnce(requestedPort)
  } catch (err) {
    if (err?.code === 'EADDRINUSE' && requestedPort > 0 && options.fallbackToRandomPort === true) {
      portFallback = true
      await listenOnce(0)
    } else {
      throw err
    }
  }
  port = server.address().port
  expectedHost = `127.0.0.1:${port}`
  expectedOrigin = `http://${expectedHost}`
  const url = `${expectedOrigin}/?token=${startupToken}`
  startupTimer = setTimeout(() => { startupTimer = null; requestExit('startup-no-sse') }, startupMs)
  startupTimer.unref?.()
  let browserLaunched = false
  if (options.launchBrowser !== false) {
    browserLaunched = launchEdge(url, { env: options.env, platform: options.platform, spawnImpl: options.spawnImpl })
  }
  return {
    url, origin: expectedOrigin, port, portFallback, dataDir, store, governanceStore: store.governanceStore,
    service, extractJobs, routes,
    browserLaunched,
    waitForExit: () => exitPromise,
    close: () => shutdown('manual'),
    state: () => ({ activeSse: sse.size, exitPending, shuttingDown, exitReason, graceMs, startupMs, heartbeatMs, paused }),
  }
}

function parseArgs(argv) {
  const cli = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') cli.help = true
    else if (arg === '--no-browser') cli.noBrowser = true
    else if (arg === '--port') {
      const n = Number(argv[++i])
      if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error('--port 必须是 0..65535 的整数')
      cli.port = n
    } else if (['--data-dir', '--config', '--proposal-queue', '--search-engine'].includes(arg)) {
      if (!argv[i + 1]) throw new Error(`缺少参数值：${arg}`)
      cli[arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i]
    } else throw new Error(`未知参数：${arg}`)
  }
  return cli
}

async function main() {
  const cli = parseArgs(process.argv.slice(2))
  if (cli.help) {
    console.log('用法: node tools/hanlin-ui.mjs --data-dir <绝对路径> [--proposal-queue <绝对路径>] [--config <json>] [--no-browser]')
    return
  }
  const fileConfig = cli.config ? JSON.parse(fs.readFileSync(path.resolve(cli.config), 'utf8')) : {}
  const dataDir = cli.dataDir || process.env.HANLIN_UI_DATA_DIR || fileConfig.dataDir
  if (!dataDir || !path.isAbsolute(String(dataDir))) {
    throw new Error('请用 --data-dir、HANLIN_UI_DATA_DIR 或配置文件 dataDir 指向包含 memory.json 的绝对路径')
  }
  const explicitPort = cli.port !== undefined
  const controller = await startStandaloneUi({
    config: fileConfig,
    extractSync: fileConfig.extractSync,
    projectRoots: fileConfig.projectRoots,
    projects: fileConfig.projects,
    dataDir,
    port: explicitPort ? cli.port : DEFAULT_HANLIN_PORT,
    fallbackToRandomPort: !explicitPort,
    proposalQueueDir: cli.proposalQueue || process.env.HANLIN_UI_PROPOSAL_QUEUE || fileConfig.proposalQueueDir,
    searchEngine: cli.searchEngine || fileConfig.searchEngine,
    launchBrowser: cli.noBrowser !== true,
    manageSystemTask: true,
    exitProcess: true,
  })
  const fallbackNote = controller.portFallback ? `（默认端口 ${DEFAULT_HANLIN_PORT} 已占用，自动回退随机端口 ${controller.port}）` : ''
  if (controller.browserLaunched) console.log(`翰林独立审阅台已启动${fallbackNote}：${controller.origin}/`)
  else console.log(`未自动拉起 Edge${fallbackNote}；请在本机浏览器打开一次性启动地址：${controller.url}`)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(`hanlin-ui: ${String(error?.message ?? error)}`); process.exitCode = 1 })
}
