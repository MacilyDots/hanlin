/**
 * Deterministic admissibility checks for recorded model answers.
 * Exact parity with Python hanlin_service/extractor_contract.py.
 */

import { ROLES } from './adapters/index.mjs'

export const HANDOFF_FIELDS = Object.freeze({
  current_goal: new Set(['current']),
  historical_goals: new Set(['historical', 'superseded']),
  frozen_decisions: new Set(['frozen']),
  accepted: new Set(['verified']),
  failed: new Set(['failed', 'blocked']),
  unfinished: new Set(['pending', 'blocked']),
  next_actions: new Set(['planned']),
  acceptance_criteria: new Set(['criterion']),
  authorization: new Set(['scoped', 'prohibited']),
})

export const CATEGORIES = new Set(['decision', 'suggestion', 'claim', 'failure_lesson', 'verified_procedure', 'constraint'])
export const STATUS = new Set(['current', 'superseded', 'historical', 'unconfirmed', 'rejected', 'blocked', 'expired', 'verified'])
export const ORIGIN = new Set(['direct', 'quoted', 'third_party', 'unknown'])
export const PROJECT_FIELDS = new Set(['project_id', 'project_evidence'])
export const NEGATIVE = /非已验证|尚未(?:通过|验收|验证)|未(?:验证|验收|通过)|未执行|不(?:代表|等于)(?:已经)?(?:验收|验证|通过)|不能(?:证明|认定)|待(?:验证|验收)|not\s+(?:verified|covered|accepted)|\bno\s+pass/i
export const AFFIRMATIVE = /签收|已验收|已验证|通过|\bPASS\b|\bverified\b|\baccepted\b/i

const TZ_RE = /(?:Z|[+-]\d{2}:?\d{2})$/i

export function parseTimestamp(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new Error('时间字段须为 ISO 字符串或 null')
  if (!TZ_RE.test(value)) throw new Error('时间缺少时区')
  const ms = Date.parse(value)
  if (Number.isNaN(ms)) throw new Error('时间格式无效')
  return ms
}

export function context(caseObj) {
  const msgs = caseObj.payload.messages
  const anchors = caseObj.source_anchors
  if (msgs.length !== anchors.length || new Set(msgs.map((m) => m.tag)).size !== msgs.length) {
    throw new Error('上下文与来源映射不完整')
  }
  const tx = []
  for (let i = 0; i < msgs.length; i += 1) {
    const m = msgs[i]
    const a = anchors[i]
    if (m.tag !== a.tag || m.role !== a.role || (m.role !== 'human' && m.role !== 'assistant')) {
      throw new Error('角色混标或未知/宿主消息进入输入')
    }
    if (m.time !== a.timestamp || a.source?.host_injected) {
      throw new Error('时间或宿主归属与源记录不一致')
    }
    tx.push(parseTimestamp(m.time))
  }
  const ordinals = anchors.map((a) => a.ordinal)
  if (ordinals.some((v) => !Number.isInteger(v))) {
    throw new Error('上下文原始位置须严格递增')
  }
  for (let i = 1; i < ordinals.length; i += 1) {
    if (ordinals[i - 1] >= ordinals[i]) {
      throw new Error('上下文原始位置须严格递增')
    }
  }
  const timed = []
  for (let i = 0; i < ordinals.length; i += 1) {
    if (tx[i] !== null) timed.push([ordinals[i], tx[i]])
  }
  const inversions = []
  for (let i = 1; i < timed.length; i += 1) {
    if (timed[i - 1][1] > timed[i][1]) inversions.push([timed[i - 1][0], timed[i][0]])
  }
  if (inversions.length > 0) {
    const allowAg = caseObj.allow_antigravity_line_order === true
      && caseObj.kind === 'memory'
      && caseObj.provider === 'antigravity'
      && anchors.every((a) =>
        a.provider === 'antigravity'
        && a.source?.kind === 'antigravity_jsonl'
        && a.source?.line === a.ordinal
        && a.ordinal === a.seq,
      )
    if (!allowAg) throw new Error('上下文发生时间倒挂')
    caseObj.timestamp_inversions = inversions
  }
  const map = new Map()
  for (let i = 0; i < msgs.length; i += 1) {
    map.set(msgs[i].tag, [msgs[i], anchors[i]])
  }
  return map
}

export function verifyCitations(values, mapping, resolve) {
  if (!Array.isArray(values) || values.length === 0) throw new Error('缺少证据')
  const response = []
  for (const e of values) {
    if (!e || typeof e !== 'object' || !mapping.has(e.tag) || typeof e.quote !== 'string' || !e.quote.trim()) {
      throw new Error('无效逐字锚点')
    }
    const [m, a] = mapping.get(e.tag)
    const q = e.quote
    const raw = resolve(a)
    if (!m.content.includes(q) || typeof raw !== 'string' || !raw.includes(q)
      || q.includes('[已脱敏/') || q.includes('[中段略去]')) {
      throw new Error('逐字引文未在脱敏窗口和原文同时命中')
    }
    response.push({
      tag: e.tag,
      quote: q,
      quote_chars: Array.from(q).length,
      window_exact: true,
      source_exact: true,
      anchor: a,
    })
  }
  response.sort((a, b) => (a.anchor.ordinal !== b.anchor.ordinal ? a.anchor.ordinal - b.anchor.ordinal : (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0)))
  return response
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function explicitProject(quote, pid) {
  const q = escapeRegExp(pid)
  const owner = '(?:本|该|此|当前|这个|本项|本次|本工作包|归属|所属)'
  const ref = '(?:个项目|项目范围|任务|工作包|课题|工程)'
  const patterns = [
    new RegExp(`${owner}${ref}[^\\n。；;，,]{0,18}(?<![A-Za-z0-9_-])${q}(?![A-Za-z0-9_-])`, 'i'),
    new RegExp(`(?<![A-Za-z0-9_-])${q}(?![A-Za-z0-9_-])[^\\n。；;，,]{0,8}(?:归属(?:于)?${owner}${ref}|${owner}${ref})`, 'i'),
    new RegExp(`(?:项目(?:名称|代号|ID|标识|编号|范围)?)\\s*(?:是|为|[:：=])\\s*${q}(?![A-Za-z0-9_-])`, 'i'),
  ]
  return patterns.some((p) => p.test(quote))
}

export function projectEvidence(value, mapping, resolve) {
  if (value === null || value === undefined) return null
  const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : []
  if (keys.length !== 2 || keys[0] !== 'quote' || keys[1] !== 'tag' || !mapping.has(value.tag)) {
    throw new Error('独立项目证据须为一个带 tag 和 quote 的对象，或为 null')
  }
  const quote = value.quote
  if (typeof quote !== 'string' || !quote.trim() || quote.length > 500) {
    throw new Error('独立项目证据引文长度或类型无效')
  }
  return verifyCitations([{ tag: value.tag, quote }], mapping, resolve)[0]
}

export function memoryContract(obj, caseObj, resolve, withProjectEvidence = true) {
  const values = obj && typeof obj === 'object' ? obj.candidates : null
  if (!Array.isArray(values)) throw new Error('candidates 须为数组')
  const mapping = context(caseObj)
  const output = []
  const rejected = []
  for (let i = 0; i < values.length; i += 1) {
    const item = values[i]
    try {
      const required = [
        'category', 'summary', 'sender', 'content_author', 'decision_maker',
        'effective_time', 'current_status', 'project_id', 'origin', 'evidence',
      ]
      if (withProjectEvidence) {
        if (item && typeof item === 'object' && !Object.hasOwn(item, 'project_evidence')) {
          throw new Error('缺少独立 project_evidence 字段')
        }
        required.push('project_evidence')
      }
      if (!item || typeof item !== 'object' || Array.isArray(item) || !required.every((k) => Object.hasOwn(item, k))) {
        throw new Error('候选字段缺失')
      }
      const { category: cat, current_status: isCurrent, origin } = item
      if (
        !CATEGORIES.has(cat) || !STATUS.has(isCurrent) || !ORIGIN.has(origin)
        || ['sender', 'content_author', 'decision_maker'].some((k) => !ROLES.has(item[k]))
      ) {
        throw new Error('混用枚举或归属值域越界')
      }
      if (typeof item.summary !== 'string' || item.summary.length < 1 || item.summary.length > 400) {
        throw new Error('摘要格式无效')
      }
      const rawFirst = Array.isArray(item.evidence) && item.evidence.length > 0 ? item.evidence[0] : null
      const evidence = verifyCitations(item.evidence, mapping, resolve)
      if (!rawFirst || item.sender !== mapping.get(rawFirst.tag)[0].role || item.sender === 'system' || item.sender === 'unknown') {
        throw new Error('首证据角色与 sender 不一致')
      }
      const joined = evidence.map((e) => e.quote).join('\n')
      const time = parseTimestamp(item.effective_time)
      if (time !== null && !joined.includes(item.effective_time)) {
        throw new Error('生效时间缺少明确的原文与时区')
      }
      const pid = item.project_id
      if (pid !== null && (typeof pid !== 'string' || !pid.trim() || pid.length > 100)) {
        throw new Error('项目 ID 格式无效')
      }
      if (!withProjectEvidence && pid !== null && !joined.includes(pid)) {
        throw new Error('项目归属缺少逐字证据')
      }
      let projectQuote = null
      if (withProjectEvidence) {
        projectQuote = projectEvidence(item.project_evidence, mapping, resolve)
        if ((pid === null) !== (projectQuote === null)) {
          throw new Error('项目 ID 与独立项目证据必须同为明确归属或同为 null')
        }
        if (projectQuote !== null) {
          if (!explicitProject(projectQuote.quote, pid)) {
            throw new Error('独立项目证据须明确声明项目归属，不能只是项目名出现')
          }
          const minOrd = Math.min(...evidence.map((e) => e.anchor.ordinal))
          if (projectQuote.anchor.ordinal > minOrd) {
            throw new Error('独立项目证据不得晚于候选证据')
          }
        }
      }
      const hasHuman = evidence.some((e) => e.anchor.role === 'human')
      let eligible = (isCurrent === 'current' || isCurrent === 'verified') && origin === 'direct' && hasHuman
      if ((cat === 'decision' || cat === 'constraint') && item.sender !== 'human') eligible = false
      if (cat === 'decision') eligible = eligible && isCurrent === 'current' && item.decision_maker === 'human'
      if (cat === 'verified_procedure') {
        eligible = eligible && isCurrent === 'verified' && AFFIRMATIVE.test(joined) && !NEGATIVE.test(joined)
      }
      if (['blocked_one_off', 'blocked_one_off_retest', 'ordinary_expect_empty'].includes(caseObj.topic)
        && (cat === 'decision' || cat === 'constraint')) {
        eligible = false
      }
      const candidate = {}
      for (const k of ['category', 'summary', 'sender', 'content_author', 'decision_maker', 'effective_time', 'current_status', 'project_id', 'origin']) {
        candidate[k] = item[k]
      }
      for (const f of ['displayTitle', 'brief', 'semanticCategory', 'displayCategory', 'tags']) {
        if (Object.hasOwn(item, f)) candidate[f] = item[f]
      }
      if (withProjectEvidence && projectQuote !== null) {
        candidate.project_evidence = item.project_evidence
      }
      output.push({
        candidate,
        evidence,
        eligible_pending: eligible,
        disposition: eligible ? 'pending' : 'audit_only',
      })
    } catch (err) {
      rejected.push({ output_index: i, error: String(err.message || err) })
    }
  }
  return { schema_valid: true, model_returned: values.length, verified: output, invalid: rejected }
}

export function handoffContract(obj, caseObj, resolve) {
  const mapping = context(caseObj)
  const expectedKeys = ['terminal_check', ...Object.keys(HANDOFF_FIELDS)].sort()
  const actualKeys = obj && typeof obj === 'object' && !Array.isArray(obj) ? Object.keys(obj).sort() : []
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((k, i) => k !== expectedKeys[i])) {
    throw new Error('交接缺字段或含额外答案字段')
  }
  const last = caseObj.payload?.terminal_tag
  const terminal = obj.terminal_check
  const mapKeys = [...mapping.keys()]
  if (!terminal || typeof terminal !== 'object' || terminal.tag !== last || last !== mapKeys[mapKeys.length - 1]) {
    throw new Error('无真实终态校验')
  }
  const [check] = verifyCitations([terminal], mapping, resolve)
  const fields = {}
  const rejected = []
  for (const [key, states] of Object.entries(HANDOFF_FIELDS)) {
    const group = obj[key]
    if (group === null) {
      fields[key] = null
      continue
    }
    if (!Array.isArray(group)) {
      rejected.push({ field: key, error: '应为数组或 null' })
      fields[key] = null
      continue
    }
    const accepted = []
    for (const item of group) {
      try {
        const iKeys = item && typeof item === 'object' && !Array.isArray(item) ? Object.keys(item).sort() : []
        if (
          iKeys.length !== 3 || iKeys.join(',') !== 'claim,evidence,status'
          || !states.has(item.status)
          || typeof item.claim !== 'string' || !item.claim.trim()
        ) {
          throw new Error('字段语义状态不合法')
        }
        const evidence = verifyCitations(item.evidence, mapping, resolve)
        if (evidence.some((e) => e.anchor.ordinal > check.anchor.ordinal)) {
          throw new Error('字段证据晚于终态')
        }
        const human = evidence.filter((e) => e.anchor.role === 'human').map((e) => e.quote)
        const refs = evidence.map((e) => e.quote).join('\n')
        if ((key === 'current_goal' || key === 'frozen_decisions' || key === 'authorization') && human.length === 0) {
          throw new Error('缺乏人类原话支持目标、冻结或授权')
        }
        if (
          key === 'accepted'
          && (!human.some((q) => AFFIRMATIVE.test(q) && !NEGATIVE.test(q)) || NEGATIVE.test(refs) || NEGATIVE.test(item.claim))
        ) {
          throw new Error('验收缺人类确认或含否定、待验证语义')
        }
        accepted.push({ claim: item.claim, status: item.status, evidence })
      } catch (err) {
        rejected.push({ field: key, error: String(err.message || err) })
      }
    }
    fields[key] = accepted.length > 0 ? accepted : null
  }
  return { terminal: check, fields, invalid: rejected, schema_valid: true }
}
