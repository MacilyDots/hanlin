/**
 * Read-only adapter registry and hardened local source path checks.
 * Exact parity with Python hanlin_service/adapters/__init__.py.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathsEqual } from '../vault.mjs'
import * as antigravity from './antigravity.mjs'
import * as chatgpt from './chatgpt.mjs'
import * as claudeCode from './claude-code.mjs'
import * as claudeExport from './claude-export.mjs'
import * as cline from './cline.mjs'
import * as codex from './codex.mjs'
import { ROLES, clean, digest, encode, fingerprint, scrub } from './common.mjs'
import * as cursor from './cursor.mjs'
import * as dot from './dot.mjs'
import * as dsh from './dsh.mjs'
import * as geminiCli from './gemini-cli.mjs'

export { ROLES, clean, scrub, encode, digest, fingerprint }

export const PROVIDERS = Object.freeze([
  'chatgpt_official',
  'chatgpt_incremental',
  'dot',
  'dsh',
  'antigravity',
  'codex',
  'claude_code',
  'gemini_cli',
  'cline',
  'claude_export',
  'cursor',
])

const SENSITIVE_COMPONENTS = new Set([
  'network', 'credentials', 'payments', 'cache', 'code cache', 'gpucache', 'browser cache',
  '.ssh', '.aws', '.gnupg',
])

const ADAPTERS = new Map()

export function registerAdapter(provider, {
  formats,
  read,
  probe,
  checkPath = null,
  requiresConversationId = false,
} = {}) {
  if (typeof provider !== 'string' || !/^[a-z][a-z0-9_]*$/.test(provider)) {
    throw new Error('适配器 provider 名称无效')
  }
  if (ADAPTERS.has(provider)) {
    throw new Error('适配器 provider 已注册')
  }
  if (
    !formats || typeof formats !== 'object' || Object.keys(formats).length === 0
    || Object.entries(formats).some(([suffix, name]) => !/^\.[a-z0-9]+$/.test(suffix) || typeof name !== 'string' || !name)
  ) {
    throw new Error('适配器格式映射无效')
  }
  if (typeof read !== 'function' || typeof probe !== 'function' || (checkPath !== null && typeof checkPath !== 'function')) {
    throw new Error('适配器需要可调用的读取和检查函数')
  }
  ADAPTERS.set(provider, Object.freeze({
    formats: { ...formats },
    read,
    probe,
    checkPath,
    requiresConversationId: Boolean(requiresConversationId),
  }))
}

export function registeredProviders() {
  return [...ADAPTERS.keys()]
}

for (const provider of PROVIDERS.slice(0, 2)) {
  registerAdapter(provider, {
    formats: { '.zip': 'chatgpt_zip', '.json': 'chatgpt_json' },
    read: chatgpt.groups,
    probe: chatgpt.probe,
  })
}
registerAdapter('dot', {
  formats: { '.zip': 'dot_zip', '.json': 'dot_json', '.md': 'dot_md' },
  read: dot.groups,
  probe: dot.probe,
  requiresConversationId: true,
})
registerAdapter('dsh', {
  formats: { '.jsonl': 'dsh_jsonl', '.zstd': 'dsh_jsonl_zstd' },
  read: dsh.groups,
  probe: dsh.probe,
  checkPath: dsh.checkPath,
  requiresConversationId: true,
})
registerAdapter('antigravity', {
  formats: { '.jsonl': 'antigravity_jsonl' },
  read: antigravity.groups,
  probe: antigravity.probe,
  checkPath: antigravity.checkPath,
  requiresConversationId: true,
})
registerAdapter('codex', {
  formats: { '.jsonl': 'codex_jsonl', '.zst': 'codex_jsonl_zst', '.zstd': 'codex_jsonl_zstd' },
  read: codex.groups,
  probe: codex.probe,
  checkPath: codex.checkPath,
  requiresConversationId: true,
})
registerAdapter('claude_code', {
  formats: { '.jsonl': 'claude_code_jsonl', '.zst': 'claude_code_jsonl_zst', '.zstd': 'claude_code_jsonl_zstd' },
  read: claudeCode.groups,
  probe: claudeCode.probe,
  checkPath: claudeCode.checkPath,
  requiresConversationId: true,
})
registerAdapter('gemini_cli', {
  formats: { '.json': 'gemini_cli_json' },
  read: geminiCli.groups,
  probe: geminiCli.probe,
})
registerAdapter('cline', {
  formats: { '.json': 'cline_json' },
  read: cline.groups,
  probe: cline.probe,
  checkPath: cline.checkPath,
  requiresConversationId: true,
})
registerAdapter('claude_export', {
  formats: { '.zip': 'claude_export_zip', '.json': 'claude_export_json' },
  read: claudeExport.groups,
  probe: claudeExport.probe,
})
registerAdapter('cursor', {
  formats: { '.vscdb': 'cursor_vscdb' },
  read: cursor.groups,
  probe: cursor.probe,
})

function getAdapter(rule) {
  const provider = rule?.provider
  if (typeof provider !== 'string' || !ADAPTERS.has(provider)) {
    throw new Error('来源 provider 未注册')
  }
  return ADAPTERS.get(provider)
}

function splitPathParts(rawPath) {
  const parsed = path.parse(rawPath)
  const rest = rawPath.slice(parsed.root.length)
  return rest.split(/[\\/]+/).filter(Boolean)
}

function isSensitivePath(rawPath) {
  for (const part of splitPathParts(rawPath)) {
    const name = part.toLowerCase().replace(/[ .]+$/, '')
    if (
      name.includes('cookie')
      || SENSITIVE_COMPONENTS.has(name)
      || name.startsWith('login data')
      || name.startsWith('web data')
    ) {
      return true
    }
  }
  return false
}

export function sourcePath(rule) {
  const adapter = getAdapter(rule)
  const cid = rule.conversation_id
  if ((cid !== undefined && cid !== null || adapter.requiresConversationId) && (typeof cid !== 'string' || !cid)) {
    throw new Error('来源需要有效的会话级白名单')
  }
  const scope = rule.permission_scope ?? 'local'
  if (scope !== 'local' && scope !== 'local_audit') {
    throw new Error('来源授权范围必须是 local 或 local_audit')
  }
  const rawStr = rule.path
  if (typeof rawStr !== 'string' || !rawStr) {
    throw new Error('白名单路径无效')
  }
  const parts = splitPathParts(rawStr)
  if (
    !path.isAbsolute(rawStr)
    || rawStr.startsWith('\\\\')
    || rawStr.startsWith('//')
    || parts.includes('..')
    || (process.platform === 'win32' && parts.some((p) => p.includes(':')))
  ) {
    throw new Error('白名单路径必须是本地绝对路径')
  }
  if (isSensitivePath(rawStr)) {
    throw new Error('来源位于排除的敏感数据路径')
  }
  const ext = path.extname(rawStr).toLowerCase()
  if (!Object.hasOwn(adapter.formats, ext)) {
    throw new Error('来源文件格式未获该 provider 支持')
  }

  // Check every path component for symlinks / reparse points without following them.
  const normRaw = path.resolve(rawStr)
  const chain = []
  let cur = normRaw
  while (true) {
    chain.push(cur)
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  chain.reverse()
  let lastStat = null
  for (const component of chain) {
    const st = fs.lstatSync(component)
    if (st.isSymbolicLink()) {
      throw new Error('白名单路径包含符号链接或重解析点')
    }
    lastStat = st
  }

  const real = fs.realpathSync.native(normRaw)
  if (!pathsEqual(real, normRaw) || !lastStat || !lastStat.isFile()) {
    throw new Error('白名单路径重定向或不是文件')
  }
  if (isSensitivePath(real)) {
    throw new Error('来源位于排除的敏感数据路径')
  }
  if (adapter.checkPath !== null) {
    adapter.checkPath(real, rule)
  }
  return real
}

export function inspectSource(rule, { withHash = true } = {}) {
  const canonical = sourcePath(rule)
  const adapter = getAdapter(rule)
  const before = fs.statSync(canonical, { bigint: true })
  adapter.probe(canonical, rule)
  const result = {
    path: canonical,
    provider: rule.provider,
    format: adapter.formats[path.extname(canonical).toLowerCase()],
    status: 'ok',
    size: Number(before.size),
    mtime_ns: Number(before.mtimeNs),
  }
  if (withHash) {
    result.sha256 = fingerprint(canonical)
  }
  const after = fs.statSync(canonical, { bigint: true })
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.dev !== after.dev || before.ino !== after.ino) {
    const err = new Error('来源在检查期间发生变化')
    err.code = 'EIO'
    throw err
  }
  return result
}

export function* readGroups(rule) {
  const canonical = sourcePath(rule)
  const adapter = getAdapter(rule)
  const project = rule.project_id ?? null
  for (const [cid, title, rows] of adapter.read(canonical, rule)) {
    if (typeof cid !== 'string' || !cid) {
      throw new Error('适配器返回无效的会话标识')
    }
    if (rule.conversation_id === undefined || rule.conversation_id === null || rule.conversation_id === cid) {
      yield [cid, title, project, rows]
    }
  }
}
