/**
 * Authorization projection, named --profile governance, and fail-closed revocation enforcement.
 * Parity with Python hanlin_service/access.py + Tier 2 named --profile governance.
 * Reuses core/sensitive-text.mjs & core/policy.mjs as single source of truth.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { cleanSensitiveText, isForbiddenCredentialPath, redactSensitiveText } from '../sensitive-text.mjs'
import { evaluateRevocationAccess, parseRevocationStore } from '../policy.mjs'
import { registeredProviders } from './adapters/index.mjs'
import * as discovery from './discovery.mjs'
import { validateMemoryStoreConfig } from './memory.mjs'
import { IDENTIFIER, SHA256_RE, ServiceError, digest, encode, parseExactJson, plainFile, requireCondition } from './vault.mjs'

export { cleanSensitiveText, redactSensitiveText, isForbiddenCredentialPath, parseRevocationStore, evaluateRevocationAccess }

const DISCOVERY_FIELDS = new Set([
  'provider', 'source_id', 'project_id', 'permission_scope', 'enabled', 'workspace', 'session_root',
  'sessions_root', 'include_subworkspaces', 'workspaces', 'allowed_workspaces', 'brain_root', 'conversations_root',
])
const DISCOVERY_REQUIRED = ['provider', 'source_id', 'project_id', 'permission_scope']

const PROFILE_FIELDS = new Set([
  'conversation_projects',
  'providers',
  'memory_allowed_projects',
  'read_only',
  'allow_propose',
  'allow_refresh',
  'response_mode',
  'require_strict',
])

export const BUILTIN_PROFILES = Object.freeze({
  codex: Object.freeze({
    name: 'codex',
    conversation_projects: null,
    providers: null,
    memory_allowed_projects: null,
    read_only: true,
    allow_propose: true,
    allow_refresh: false,
    response_mode: 'compact',
    require_strict: false,
  }),
  antigravity: Object.freeze({
    name: 'antigravity',
    conversation_projects: null,
    providers: null,
    memory_allowed_projects: null,
    read_only: true,
    allow_propose: true,
    allow_refresh: false,
    response_mode: 'compact',
    require_strict: false,
  }),
  wangchao: Object.freeze({
    name: 'wangchao',
    conversation_projects: null,
    providers: null,
    memory_allowed_projects: null,
    read_only: true,
    allow_propose: true,
    allow_refresh: false,
    response_mode: 'compact',
    require_strict: false,
  }),
  'readonly-audit': Object.freeze({
    name: 'readonly-audit',
    conversation_projects: null,
    providers: null,
    memory_allowed_projects: null,
    read_only: true,
    allow_propose: false,
    allow_refresh: false,
    response_mode: 'exact',
    require_strict: false,
  }),
})

export function validateProfileSpec(name, raw) {
  requireCondition(typeof name === 'string' && IDENTIFIER.test(name), 'CONFIG_INVALID', 'profile 名称无效')
  requireCondition(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'CONFIG_INVALID', `profile ${name} 必须是对象`)
  for (const key of Object.keys(raw)) {
    requireCondition(PROFILE_FIELDS.has(key), 'CONFIG_INVALID', `profile ${name} 包含未知字段: ${key}`)
  }
  const validateProjectList = (val, field) => {
    if (val === null || val === undefined) return null
    requireCondition(
      Array.isArray(val) && val.every((item) => typeof item === 'string' && IDENTIFIER.test(item)),
      'CONFIG_INVALID',
      `profile ${name}.${field} 必须是有效项目标识数组或 null`,
    )
    return [...new Set(val)]
  }
  const providers = raw.providers === null || raw.providers === undefined
    ? null
    : (() => {
        const known = new Set(registeredProviders())
        requireCondition(
          Array.isArray(raw.providers) && raw.providers.every((p) => typeof p === 'string' && known.has(p)),
          'CONFIG_INVALID',
          `profile ${name}.providers 包含未注册来源类型`,
        )
        return [...new Set(raw.providers)]
      })()
  const readOnly = raw.read_only ?? true
  const allowPropose = raw.allow_propose ?? false
  const allowRefresh = raw.allow_refresh ?? false
  const responseMode = raw.response_mode ?? 'exact'
  const requireStrict = raw.require_strict ?? false
  requireCondition(typeof readOnly === 'boolean', 'CONFIG_INVALID', `profile ${name}.read_only 必须是布尔值`)
  requireCondition(typeof allowPropose === 'boolean', 'CONFIG_INVALID', `profile ${name}.allow_propose 必须是布尔值`)
  requireCondition(typeof allowRefresh === 'boolean', 'CONFIG_INVALID', `profile ${name}.allow_refresh 必须是布尔值`)
  requireCondition(typeof requireStrict === 'boolean', 'CONFIG_INVALID', `profile ${name}.require_strict 必须是布尔值`)
  requireCondition(
    responseMode === 'compact' || responseMode === 'exact',
    'CONFIG_INVALID',
    `profile ${name}.response_mode 仅支持 compact 或 exact`,
  )
  return Object.freeze({
    name,
    conversation_projects: validateProjectList(raw.conversation_projects, 'conversation_projects'),
    providers,
    memory_allowed_projects: validateProjectList(raw.memory_allowed_projects, 'memory_allowed_projects'),
    read_only: readOnly,
    allow_propose: allowPropose,
    allow_refresh: readOnly ? false : allowRefresh,
    response_mode: responseMode,
    require_strict: requireStrict,
  })
}

export function loadProfilesMap({ configData = null, configPath = null, dataRoot = null, profilesPath = null } = {}) {
  const merged = { ...BUILTIN_PROFILES }
  const loadFromFile = (filePath, mustExist = false) => {
    if (!filePath) return
    if (!fs.existsSync(filePath)) {
      if (mustExist) {
        throw new ServiceError('CONFIG_INVALID', '指定的 profiles.json 不存在')
      }
      return
    }
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    } catch {
      throw new ServiceError('CONFIG_INVALID', 'profiles.json 不可读或 JSON 格式无效')
    }
    requireCondition(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), 'CONFIG_INVALID', 'profiles.json 必须是对象')
    const table = parsed.profiles && typeof parsed.profiles === 'object' && !Array.isArray(parsed.profiles)
      ? parsed.profiles
      : parsed
    for (const [name, spec] of Object.entries(table)) {
      if (name === 'version' && Number.isInteger(spec)) continue
      merged[name] = validateProfileSpec(name, spec)
    }
  }

  if (profilesPath) {
    loadFromFile(profilesPath, true)
  } else {
    if (configPath) {
      loadFromFile(path.join(path.dirname(String(configPath)), 'profiles.json'), false)
    }
    if (dataRoot && (!configPath || path.resolve(String(dataRoot)) !== path.dirname(path.resolve(String(configPath))))) {
      loadFromFile(path.join(String(dataRoot), 'profiles.json'), false)
    }
  }

  if (configData && configData.profiles !== undefined) {
    requireCondition(
      configData.profiles !== null && typeof configData.profiles === 'object' && !Array.isArray(configData.profiles),
      'CONFIG_INVALID',
      'config.profiles 必须是对象',
    )
    for (const [name, spec] of Object.entries(configData.profiles)) {
      merged[name] = validateProfileSpec(name, spec)
    }
  }
  return merged
}

export function resolveProfile(profileName, options = {}) {
  if (profileName === null || profileName === undefined) return null
  requireCondition(typeof profileName === 'string' && IDENTIFIER.test(profileName), 'ACCESS_DENIED', '无效的 profile 名称')
  const map = loadProfilesMap(options)
  if (!Object.hasOwn(map, profileName)) {
    throw new ServiceError('ACCESS_DENIED', `未授权或未定义的 profile: ${profileName}`)
  }
  return map[profileName]
}

export function authorizationConfig(configPath, { requireStrict = false } = {}) {
  let raw
  let data
  try {
    raw = fs.readFileSync(configPath)
    data = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new ServiceError('CONFIG_INVALID', '授权配置缺失、不可读或无效')
  }
  requireCondition(
    data !== null && typeof data === 'object' && !Array.isArray(data) && Array.isArray(data.sources),
    'CONFIG_INVALID',
    '授权配置须包含 sources 数组',
  )
  validateMemoryStoreConfig(data.memory_store ?? null)
  discovery.resolveAllowedWorkspaces(data.allowed_workspaces ?? null)
  if (data.profiles !== undefined) {
    requireCondition(
      data.profiles !== null && typeof data.profiles === 'object' && !Array.isArray(data.profiles),
      'CONFIG_INVALID',
      '授权配置 profiles 必须是对象',
    )
    for (const [name, spec] of Object.entries(data.profiles)) {
      validateProfileSpec(name, spec)
    }
  }
  const strict = data.strict_scope ?? false
  const metrics = data.metrics ?? false
  requireCondition(
    typeof strict === 'boolean' && typeof metrics === 'boolean' && (strict || !requireStrict),
    'CONFIG_INVALID',
    '正式只读入口需要 strict_scope 授权配置',
  )
  return { raw, data, strict, metrics }
}

export function loadMemoryStoreConfig(configPath, { requireStrict = false, memoryDirOverride = null } = {}) {
  const { data } = authorizationConfig(configPath, { requireStrict })
  let memConfig = validateMemoryStoreConfig(data.memory_store ?? null)
  if (memoryDirOverride) {
    const absDir = path.resolve(String(memoryDirOverride))
    requireCondition(path.isAbsolute(absDir), 'CONFIG_INVALID', 'memory-dir 必须是绝对路径')
    const memJson = path.join(absDir, 'memory.json')
    const proposalsDir = path.join(absDir, 'memory-proposals')
    if (memConfig) {
      memConfig = {
        ...memConfig,
        path: fs.existsSync(memJson) ? memJson : memConfig.path,
        proposal_queue_dir: memConfig.proposal_queue_dir ?? proposalsDir,
      }
    } else if (fs.existsSync(memJson)) {
      const parsed = JSON.parse(fs.readFileSync(memJson, 'utf8'))
      const inferredProjects = [...new Set(
        (Array.isArray(parsed?.entries) ? parsed.entries : [])
          .map((e) => e?.projectId)
          .filter((p) => typeof p === 'string' && IDENTIFIER.test(p)),
      )]
      if (inferredProjects.length > 0) {
        memConfig = {
          path: memJson,
          allowed_projects: inferredProjects,
          proposal_queue_dir: proposalsDir,
        }
      }
    }
  }
  return memConfig
}

function configuredRules(data, strict) {
  const keys = new Set()
  const rules = []
  const knownProviders = new Set(registeredProviders())
  for (const row of data.sources) {
    requireCondition(row !== null && typeof row === 'object' && !Array.isArray(row), 'CONFIG_INVALID', '来源条目无效')
    const provider = row.provider
    const sid = row.source_id
    const project = row.project_id ?? null
    const cid = row.conversation_id ?? null
    const rawPath = row.path
    const pin = row.sha256 ?? null
    requireCondition(
      typeof provider === 'string' && knownProviders.has(provider)
        && typeof sid === 'string' && IDENTIFIER.test(sid)
        && typeof rawPath === 'string' && rawPath.length < 32768 && path.isAbsolute(rawPath) && !rawPath.includes('\0')
        && (row.permission_scope === 'local' || row.permission_scope === 'local_audit')
        && (project === null || (typeof project === 'string' && IDENTIFIER.test(project)))
        && (cid === null || (typeof cid === 'string' && cid.length > 0 && cid.length <= 512 && !cid.includes('\0')))
        && (pin === null || (typeof pin === 'string' && /^[a-fA-F0-9]{64}$/.test(pin))),
      'CONFIG_INVALID',
      '来源类型、路径、范围或 SHA-256 无效',
    )
    requireCondition(
      !['dot', 'dsh', 'antigravity', 'codex', 'claude_code', 'cline'].includes(provider) || cid !== null,
      'CONFIG_INVALID',
      'Dot、DSH、Antigravity、Codex、Claude Code 与 Cline 需要会话白名单',
    )
    requireCondition(
      !strict || (
        Boolean(project)
        && Boolean(cid)
        && (!(provider.startsWith('chatgpt_') || provider === 'claude_export') || Boolean(pin))
      ),
      'CONFIG_INVALID',
      '严格授权需要项目与会话白名单，ChatGPT/Claude 导出档案还需固定 SHA-256',
    )
    const pairKey = `${provider}|${sid}`
    requireCondition(!keys.has(pairKey), 'CONFIG_INVALID', '同一 provider 内 source_id 必须唯一')
    keys.add(pairKey)
    const record = {
      ...row,
      sha256: pin ? pin.toLowerCase() : null,
      project_id: project,
      conversation_id: cid,
      evidence_only: Boolean(strict && provider === 'dot'),
    }
    const identity = [provider, sid, rawPath, project, cid]
    rules.push({ ...record, binding: digest(encode(identity)) })
  }
  return rules
}

export function loadAuthorization(configPath, { requireStrict = false, cacheRoot = null, reports = null, readOnlyCache = false } = {}) {
  const { raw, data, strict, metrics } = authorizationConfig(configPath, { requireStrict })
  const rules = configuredRules(data, strict)
  const [discovered, discoveryReports] = discovery.expand(data, {
    cacheRoot,
    configSha256: digest(raw),
    readOnlyCache,
  })
  if (Array.isArray(reports)) {
    reports.push(...discoveryReports)
  }
  return [rules.concat(discovered), metrics]
}

export function loadGrants(configPath) {
  return loadAuthorization(configPath)[0]
}

function discoveryTemplates(data) {
  const globalAllowed = discovery.resolveAllowedWorkspaces(data.allowed_workspaces ?? null)
  const entries = data.discovery ?? []
  requireCondition(Array.isArray(entries) && entries.length <= 64, 'CONFIG_INVALID', '自动发现配置须为受控数组')
  const result = []
  const keys = new Set()
  for (const row of entries) {
    requireCondition(row !== null && typeof row === 'object' && !Array.isArray(row), 'CONFIG_INVALID', '自动发现条目无效')
    const rKeys = Object.keys(row)
    requireCondition(
      rKeys.every((k) => DISCOVERY_FIELDS.has(k)) && DISCOVERY_REQUIRED.every((k) => Object.hasOwn(row, k)),
      'CONFIG_INVALID',
      '自动发现条目包含未知字段',
    )
    const { provider, source_id: sid, project_id: project, permission_scope: perm } = row
    requireCondition(
      Object.hasOwn(discovery.ALLOWED, provider)
        && typeof sid === 'string' && IDENTIFIER.test(sid)
        && typeof project === 'string' && IDENTIFIER.test(project)
        && (perm === 'local' || perm === 'local_audit'),
      'CONFIG_INVALID',
      '自动发现来源、项目或权限范围无效',
    )
    requireCondition(typeof (row.enabled ?? true) === 'boolean', 'CONFIG_INVALID', '自动发现 enabled 必须为布尔值')
    const pairKey = `${provider}|${sid}`
    requireCondition(!keys.has(pairKey), 'CONFIG_INVALID', '同一 provider 内自动发现 source_id 必须唯一')
    keys.add(pairKey)
    const effectiveAllowed = discovery.effectiveAllowedWorkspaces(provider, row, globalAllowed)
    const core = { provider, source_id: sid, project_id: project, permission_scope: perm }
    let template
    if (provider === 'dsh') {
      discovery.dshConfig(row, effectiveAllowed)
      template = {
        ...core,
        workspace: row.workspace ?? null,
        session_root: row.session_root ?? null,
        sessions_root: row.sessions_root ?? null,
        include_subworkspaces: row.include_subworkspaces ?? true,
      }
    } else if (provider === 'antigravity') {
      const workspaces = row.workspaces ?? null
      let resolved
      if (workspaces === null && (row.allowed_workspaces !== undefined || globalAllowed !== null)) {
        resolved = [...effectiveAllowed]
      } else {
        requireCondition(Array.isArray(workspaces), 'CONFIG_INVALID', 'Antigravity 工作区配置无效')
        resolved = workspaces.map((item) => discovery.resolveWorkspace(item, effectiveAllowed))
      }
      requireCondition(
        resolved.length > 0 && resolved.every((item) => effectiveAllowed.some((r) => discovery.pathIsWithin(item, r))),
        'CONFIG_INVALID',
        'Antigravity 自动发现仅允许经核准研发工作区',
      )
      discovery.validateRoot(row.brain_root, 'brain_root')
      if (row.conversations_root !== undefined && row.conversations_root !== null) {
        discovery.validateRoot(row.conversations_root, 'conversations_root')
      }
      template = {
        ...core,
        workspaces: row.workspaces ?? null,
        brain_root: row.brain_root ?? null,
        conversations_root: row.conversations_root ?? null,
      }
    } else {
      const workspaces = row.workspaces ?? null
      let resolved
      if (workspaces === null && (row.allowed_workspaces !== undefined || globalAllowed !== null)) {
        resolved = [...effectiveAllowed]
      } else {
        requireCondition(Array.isArray(workspaces), 'CONFIG_INVALID', 'Codex 工作区配置无效')
        resolved = workspaces.map((item) => discovery.resolveWorkspace(item, effectiveAllowed))
      }
      requireCondition(
        resolved.length > 0 && resolved.every((item) => effectiveAllowed.some((r) => discovery.pathIsWithin(item, r))),
        'CONFIG_INVALID',
        'Codex 自动发现仅允许经核准研发工作区',
      )
      discovery.validateRoot(row.sessions_root, 'sessions_root')
      template = {
        ...core,
        workspaces: row.workspaces ?? null,
        sessions_root: row.sessions_root ?? null,
      }
    }
    result.push([template, row])
  }
  return result
}

function makeBinding(template, filePath, cid) {
  return digest(encode([template.provider, template.source_id, filePath, template.project_id, cid]))
}

export function cachedDiscoveryPaths(cacheRoot, configSha256) {
  if (!cacheRoot) return {}
  const keyPath = path.join(String(cacheRoot), '.discovery-cache.key')
  const cachePath = path.join(String(cacheRoot), 'discovery-cache.json')
  try {
    const key = fs.readFileSync(plainFile(keyPath))
    requireCondition(key.length === 32, 'STATE_INVALID', '发现缓存签名密钥无效')
    plainFile(cachePath)
    requireCondition(fs.statSync(cachePath).size <= 32 * 1024 * 1024, 'STATE_INVALID', '发现缓存过大')
    const envelope = parseExactJson(fs.readFileSync(cachePath, 'utf8'))
    const envKeys = envelope && typeof envelope === 'object' ? Object.keys(envelope).sort() : []
    requireCondition(
      envKeys.length === 2 && envKeys[0] === 'hmac_sha256' && envKeys[1] === 'payload',
      'STATE_INVALID',
      '发现缓存签名无效',
    )
    const { payload, hmac_sha256: signature } = envelope
    const expected = crypto.createHmac('sha256', key).update(encode(payload), 'utf8').digest('hex')
    requireCondition(
      typeof signature === 'string' && signature.length === expected.length
        && /^[\x00-\x7f]+$/.test(signature)
        && crypto.timingSafeEqual(Buffer.from(signature, 'utf8'), Buffer.from(expected, 'utf8')),
      'STATE_INVALID',
      '发现缓存签名无效',
    )
    const pKeys = payload && typeof payload === 'object' ? Object.keys(payload).sort() : []
    const age = Date.now() / 1000 - payload.created_at
    requireCondition(
      pKeys.length === 4 && pKeys.join(',') === 'config_sha256,created_at,records,version'
        && Number.isInteger(payload.version) && payload.version === discovery.CACHE_VERSION
        && payload.config_sha256 === configSha256
        && Number.isInteger(payload.created_at) && age >= 0 && age <= discovery.CACHE_TTL_SECONDS
        && payload.records && typeof payload.records === 'object' && !Array.isArray(payload.records),
      'STATE_INVALID',
      '发现缓存内容无效',
    )
    const result = {}
    for (const record of Object.values(payload.records)) {
      if (!record || typeof record !== 'object' || record.status !== 'rule') continue
      const rule = record.rule
      if (!rule || typeof rule !== 'object') continue
      if (typeof rule.binding === 'string' && SHA256_RE.test(rule.binding)
        && typeof rule.path === 'string' && path.isAbsolute(rule.path)) {
        result[rule.binding] = rule.path
      }
    }
    return result
  } catch {
    return {}
  }
}

export function loadArchivedAuthorization(configPath, db, { requireStrict = false, cacheRoot = null } = {}) {
  const { raw, data, strict, metrics } = authorizationConfig(configPath, { requireStrict })
  const stored = new Map()
  for (const row of db.prepare('SELECT id, provider, source_id, project_id FROM bindings ORDER BY id').all()) {
    const { id: ident, provider, source_id: sourceId, project_id: project } = row
    if (
      typeof ident === 'string' && SHA256_RE.test(ident)
      && typeof provider === 'string' && typeof sourceId === 'string'
      && (project === null || typeof project === 'string')
    ) {
      stored.set(ident, [provider, sourceId, project])
    }
  }
  const rules = configuredRules(data, strict).filter((rule) => {
    const hit = stored.get(rule.binding)
    return hit && hit[0] === rule.provider && hit[1] === rule.source_id && hit[2] === rule.project_id
  })

  const templates = new Map()
  for (const [template, rawRow] of discoveryTemplates(data)) {
    templates.set(`${template.provider}|${template.source_id}|${template.project_id}`, [template, rawRow])
  }
  const conversations = new Map()
  for (const row of db.prepare('SELECT binding, conversation_id FROM conversations').all()) {
    if (!conversations.has(row.binding)) conversations.set(row.binding, [])
    conversations.get(row.binding).push(row.conversation_id)
  }

  let cachedPaths = null
  const globalAllowed = discovery.resolveAllowedWorkspaces(data.allowed_workspaces ?? null)
  const dshConfigs = new Map()
  const dshProjectDirs = new Map()
  const getCachedPaths = () => {
    if (cachedPaths === null) {
      cachedPaths = cachedDiscoveryPaths(cacheRoot, digest(raw))
    }
    return cachedPaths
  }

  for (const [ident, [provider, sourceId, project]] of stored.entries()) {
    const configured = templates.get(`${provider}|${sourceId}|${project}`)
    if (!configured) continue
    const [template, rawRow] = configured
    const cids = conversations.get(ident) ?? []
    if (cids.length !== 1) continue
    const cid = cids[0]
    if (typeof cid !== 'string' || cid.length === 0 || cid.length > 512 || cid.includes('\0')) continue
    const rule = { ...template, conversation_id: cid, sha256: null, evidence_only: false, binding: ident }
    if (provider === 'dsh') {
      const configKey = `${sourceId}|${project}`
      let cfg = dshConfigs.get(configKey)
      if (!cfg) {
        const effective = discovery.effectiveAllowedWorkspaces('dsh', rawRow, globalAllowed)
        cfg = discovery.dshConfig(rawRow, effective)
        dshConfigs.set(configKey, cfg)
      }
      if (cfg.mode === 'session_root') {
        const root = rawRow.session_root
        const candidates = [
          path.join(root, cid, 'session.v4.jsonl'),
          path.join(root, cid, 'session.v4.jsonl.zstd'),
        ]
        const matched = candidates.filter((cand) => makeBinding(template, cand, cid) === ident)
        if (matched.length === 1) rule.path = matched[0]
      } else {
        const candidate = getCachedPaths()[ident]
        if (
          candidate !== undefined
          && discovery.dshCachedPathMatches(candidate, cfg.root_path, cid, cfg.anchors, cfg.include_subworkspaces)
          && makeBinding(template, candidate, cid) === ident
        ) {
          rule.path = candidate
        } else {
          let projectDirs = dshProjectDirs.get(configKey)
          if (!projectDirs) {
            projectDirs = discovery.dshAllowedProjectDirs(cfg.root, cfg.anchors, cfg.include_subworkspaces)
            dshProjectDirs.set(configKey, projectDirs)
          }
          const matched = []
          for (const projectDir of projectDirs) {
            for (const filename of ['session.v4.jsonl', 'session.v4.jsonl.zstd']) {
              const cand = path.join(projectDir, cid, filename)
              if (makeBinding(template, cand, cid) === ident) matched.push(cand)
            }
          }
          if (matched.length === 1) rule.path = matched[0]
        }
      }
    } else if (provider === 'antigravity') {
      const cand = path.join(rawRow.brain_root, cid, '.system_generated', 'logs', 'transcript.jsonl')
      if (makeBinding(template, cand, cid) === ident) rule.path = cand
    } else if (provider === 'codex') {
      const cand = getCachedPaths()[ident]
      if (cand !== undefined && makeBinding(template, cand, cid) === ident) rule.path = cand
    }
    rules.push(rule)
  }
  return [rules, metrics]
}

export class Access {
  constructor(rules, policy, project = null, profile = null) {
    let filtered = rules.filter((r) => project === null || project === undefined || project === r.project_id)
    if (profile) {
      if (Array.isArray(profile.conversation_projects)) {
        const allowedSet = new Set(profile.conversation_projects)
        filtered = filtered.filter((r) => allowedSet.has(r.project_id))
      }
      if (Array.isArray(profile.providers)) {
        const allowedProviders = new Set(profile.providers)
        filtered = filtered.filter((r) => allowedProviders.has(r.provider))
      }
    }
    this.rules = filtered
    this.denials = policy.denials
    this.profile = profile
  }

  denied(rule, cid = null) {
    const effectiveCid = cid ?? rule.conversation_id ?? null
    return this.denials.some((d) =>
      d.provider === rule.provider
      && (d.project === null || d.project === rule.project_id)
      && (d.source_id === null || d.source_id === rule.source_id)
      && (d.conversation_id === null || d.conversation_id === effectiveCid),
    )
  }

  select(provider = null, sourceId = null, cid = null) {
    return this.rules.filter((rule) =>
      (provider === null || provider === undefined || provider === rule.provider)
      && (sourceId === null || sourceId === undefined || sourceId === rule.source_id)
      && (cid === null || cid === undefined || rule.conversation_id === null || rule.conversation_id === cid)
      && !this.denied(rule, cid),
    )
  }

  effectiveMemoryAllowedProjects(configAllowedProjects) {
    if (!Array.isArray(configAllowedProjects)) return []
    if (this.profile && Array.isArray(this.profile.memory_allowed_projects)) {
      const profileSet = new Set(this.profile.memory_allowed_projects)
      return configAllowedProjects.filter((p) => profileSet.has(p))
    }
    return [...configAllowedProjects]
  }
}
