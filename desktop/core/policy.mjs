// Shared memory write authority. Trusted context is supplied by the host adapter.
// Model/system parameters never become user approval or lock authority here.
export { isForbiddenCredentialPath, isSensitiveCredentialPath } from './sensitive-text.mjs'

export const WRITE_OPERATIONS = Object.freeze([
  'add', 'verify', 'setLock', 'unlock', 'supersede', 'archive', 'invalidate', 'import', 'restore',
  'recover_halted', 'reconcile_budget',
])

export const ACTOR_RANK = Object.freeze({ system: 0, model: 1, user: 2 })
const userOps = new Set(['add', 'verify', 'setLock', 'unlock', 'supersede', 'archive', 'invalidate', 'recover_halted', 'reconcile_budget'])

export function createWriteGate(input = {}) {
  const actor = ['user', 'system', 'model'].includes(input.actor) ? input.actor : 'system'
  const confirmed = input.confirmed === true
  const maintenance = input.maintenance === true && actor === 'user' && confirmed
  const source = typeof input.source === 'string' && input.source ? input.source : 'unspecified'
  const projectId = typeof input.projectId === 'string' ? input.projectId : null
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : null
  const cwd = typeof input.cwd === 'string' ? input.cwd : null
  const authorizationRevision = Number.isSafeInteger(input.authorizationRevision) ? input.authorizationRevision : null

  function decide(operation, payload = {}) {
    if (!WRITE_OPERATIONS.includes(operation)) return { ok: false, code: 'UNKNOWN_OPERATION' }
    // SECURITY: system is an internal maintenance identity, never a user approver.
    // SECURITY: model can only add candidates; it cannot verify, lock or archive.
    if (actor === 'system') {
      if (operation !== 'add') return { ok: false, code: 'ACTOR_DENIED' }
      return { ok: true, actor, status: 'candidate', confirmed: false, maintenance: false, source }
    }
    if (actor === 'model') {
      if (operation !== 'add') return { ok: false, code: 'ACTOR_DENIED' }
      return { ok: true, actor, status: 'candidate', confirmed: false, maintenance: false, source }
    }
    // INVARIANT: import/restore are maintenance-only and still produce user-confirmed
    // data; a model or unconfirmed call must never reach this branch.
    if (operation === 'import' || operation === 'restore') {
      if (!maintenance || !confirmed) return { ok: false, code: 'MAINTENANCE_REQUIRED' }
      return { ok: true, actor, status: 'active', confirmed: true, maintenance: true, source }
    }
    if (!userOps.has(operation)) return { ok: false, code: 'OPERATION_DENIED' }
    if (!confirmed) return { ok: false, code: 'CONFIRMATION_REQUIRED' }
    return { ok: true, actor, status: 'active', confirmed: true, maintenance: false, source }
  }

  return {
    actor, confirmed, maintenance, source, projectId, sessionId, cwd, authorizationRevision,
    decide,
    can(operation, payload) { return decide(operation, payload).ok },
  }
}

export const userGate = (extra = {}) => createWriteGate({ actor: 'user', confirmed: true, source: 'local-user', ...extra })
export const modelGate = (extra = {}) => createWriteGate({ actor: 'model', confirmed: false, source: 'local-model', ...extra })
export const systemGate = (extra = {}) => createWriteGate({ actor: 'system', confirmed: false, source: 'local-system', ...extra })
export const maintenanceGate = (extra = {}) => createWriteGate({ actor: 'user', confirmed: true, maintenance: true, source: 'local-maintenance', ...extra })

// 撤权账本语义与 hanlin-service 的 fail-closed 契约对齐：
// 缺失账本视为首次运行空集；损坏/结构异常/版本不支持绝不放行任何会话。
export function parseRevocationStore(rawText) {
  if (rawText === null || rawText === undefined) {
    return { ok: true, sessions: new Set(), firstRun: true, code: null, detail: null }
  }
  let parsed
  try {
    parsed = JSON.parse(String(rawText))
  } catch {
    return {
      ok: false,
      sessions: new Set(),
      firstRun: false,
      code: 'REVOCATION_STORE_CORRUPT',
      detail: 'JSON 解析失败',
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.sessions)) {
    return {
      ok: false,
      sessions: new Set(),
      firstRun: false,
      code: 'REVOCATION_STORE_INVALID',
      detail: '缺少 sessions 数组',
    }
  }
  const badType = parsed.sessions.filter((sessionId) => typeof sessionId !== 'string' || !sessionId).length
  if (badType > 0) {
    return {
      ok: false,
      sessions: new Set(),
      firstRun: false,
      code: 'REVOCATION_STORE_INVALID',
      detail: `含 ${badType} 条非法会话 id`,
    }
  }
  if (parsed.version !== undefined && parsed.version !== 1) {
    return {
      ok: false,
      sessions: new Set(),
      firstRun: false,
      code: 'REVOCATION_STORE_UNSUPPORTED',
      detail: `version=${String(parsed.version)}`,
    }
  }
  return { ok: true, sessions: new Set(parsed.sessions), firstRun: false, code: null, detail: null }
}

export function evaluateRevocationAccess({
  state = 'ready',
  revokedSessions = [],
  sessionId = '',
  externalKillSwitch = false,
} = {}) {
  if (state !== 'ready') {
    return { authorized: false, code: 'REVOCATION_STORE_FAILED' }
  }
  if (externalKillSwitch === true) {
    return { authorized: false, code: 'EXTERNAL_KILL_SWITCH' }
  }
  const revoked = revokedSessions instanceof Set
    ? revokedSessions
    : new Set(Array.isArray(revokedSessions) ? revokedSessions : [])
  if (typeof sessionId === 'string' && revoked.has(sessionId)) {
    return { authorized: false, code: 'SESSION_REVOKED' }
  }
  return { authorized: true, code: null }
}
