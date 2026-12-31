// 高置信度凭据形态检测，与 hanlin-service/hanlin_service/adapters/_common.py 的
// frozen scanner redaction categories 保持同序同规则。
const REDACTION_RULES = Object.freeze([
  Object.freeze({
    name: 'private_key',
    source: String.raw`-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|(?![\s\S]))`,
    flags: 'g',
  }),
  Object.freeze({
    name: 'cookie_header',
    source: String.raw`^\s*(?:set-cookie|cookie)\s*:\s*[^\r\n]+`,
    flags: 'gim',
  }),
  Object.freeze({
    name: 'named_credential',
    source: String.raw`(?:\b[\w-]*(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|session[_ -]?token|secret|password|passwd|pwd|cookie)\b|密码|访问令牌|密钥)\s*["']?\s*[:=：]\s*(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[a-z0-9_.$@+/=~%!-]{6,})`,
    flags: 'gi',
  }),
  Object.freeze({
    name: 'authorization',
    source: String.raw`\b(?:authorization\s*[:=]\s*["']?|bearer\s+|basic\s+)(?:bearer\s+|basic\s+)?[a-z0-9._~+/=-]{12,}`,
    flags: 'gi',
  }),
  Object.freeze({
    name: 'provider_token',
    source: String.raw`(?<![\w-])(?:sk-(?:(?:proj|svcacct|ant-api\d+|or-v1)-)?[\w-]{20,}|(?:gh[pousr]_|github_pat_|hf_|gsk_|pplx-|xox[baprs]-|npm_|ya29\.)[A-Za-z0-9_\-.]{18,}|AIza[A-Za-z0-9_\-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16})(?![\w-])`,
    flags: 'g',
  }),
  Object.freeze({
    name: 'jwt',
    source: String.raw`(?<![\w-])eyJ[\w-]{6,}\.eyJ[\w-]{6,}\.[\w-]{10,}`,
    flags: 'g',
  }),
  Object.freeze({
    name: 'url_credential',
    source: String.raw`\b(?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|ftp)://[^\s:/@<>]+:[^\s/@<>]+@`,
    flags: 'gi',
  }),
  Object.freeze({
    name: 'email',
    source: String.raw`\b[A-Z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+\b`,
    flags: 'gi',
  }),
  Object.freeze({
    name: 'url_secret',
    source: String.raw`[?&](?:token|key|secret|signature|sig|password|access_token)=[^\s&#>]+`,
    flags: 'gi',
  }),
])

export const SENSITIVE_REDACTION_RULES = REDACTION_RULES

const FORBIDDEN_CREDENTIAL_PART_RE = /^(?:\.env(?:\..*)?|\.credentials(?:\..*)?|credentials(?:\..*)?|\.ssh|\.gnupg|\.aws)$/i

export function cleanSensitiveText(text) {
  let output = String(text ?? '')
  const hits = {}
  for (const rule of REDACTION_RULES) {
    const expression = new RegExp(rule.source, rule.flags)
    let count = 0
    output = output.replace(expression, () => {
      count += 1
      return `[已脱敏/${rule.name}]`
    })
    if (count > 0) hits[rule.name] = count
  }
  return { text: output, hits }
}

export function redactSensitiveText(text) {
  return cleanSensitiveText(text).text
}

export function isSensitiveText(text) {
  return Object.keys(cleanSensitiveText(text).hits).length > 0
}

export function isForbiddenCredentialPath(rawPath) {
  const raw = String(rawPath ?? '').trim()
  if (!raw) return false
  return raw.split(/[\\/]+/).filter(Boolean).some((part) => FORBIDDEN_CREDENTIAL_PART_RE.test(part))
}

export const isSensitiveCredentialPath = isForbiddenCredentialPath

export function isSensitiveEntry(entry) {
  const raw = entry.content ?? ''
  if (isSensitiveText(`${entry.title ?? ''}\n${raw}`)) return true
  let value
  try { value = JSON.parse(raw) } catch { return false }
  const pending = [['', value]]
  while (pending.length) {
    const [key, field] = pending.pop()
    if (typeof field === 'string' && field.trim() && isSensitiveText(`${key}=${field}`)) return true
    if (field && typeof field === 'object') {
      for (const child of Object.entries(field)) pending.push(child)
    }
  }
  return false
}
