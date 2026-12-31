/**
 * Zero-model-first auto-discovery & onboarding backend for Hanlin Desktop
 * (Wangchao Protocol v1 MCP). Pure Node.js >=24 ESM, zero 3rd-party dependencies.
 *
 * Parity with Python hanlin_service/onboarding.py:
 * 1. Read-only discovery of local AI agents (Codex, DSH, Antigravity, Claude Code,
 *    Gemini CLI, Cline/Roo Code, Cursor, optional ChatGPT/Claude export zip).
 * 2. Read-only discovery of local memory plugins (CLAUDE.md, Claude memory/*.md,
 *    .cursorrules, .cursor/rules/*.mdc, Mnemon JSON).
 * 3. Deterministic zero-LLM classification into Hanlin (layer, kind) + best-effort
 *    FTS5 traceability, enqueuing strictly into the isolated Pending proposal queue.
 * 4. Explicit localhost model gateway probing (Magpie / Ollama / OPENAI_BASE_URL env)
 *    without ever reading third-party credential files.
 * 5. Fail-closed config.json generation, admin vault init + scan, onboarding-state.json,
 *    and ready-to-paste Wangchao Protocol v1 MCP config.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as claudeCode from './adapters/claude-code.mjs'
import { FILENAME_RE as CODEX_FILENAME_RE } from './adapters/codex.mjs'
import { jsonlEvents } from './adapters/common.mjs'
import * as cursor from './adapters/cursor.mjs'
import { MAX_CONTENT_CHARS, MAX_TITLE_CHARS, MEMORY_VERSION, layerAllowsKind } from './memory.mjs'
import { Service, ServiceError } from './service.mjs'
import { IDENTIFIER, atomicJson, now } from './vault.mjs'

export const DEFAULT_PROJECT_ID = 'default-project'
export const LOCALHOST = '127.0.0.1'
export const DEFAULT_MAGPIE_PORT = 3425
export const DEFAULT_OLLAMA_PORT = 11434
const HTTP_SCHEME = 'http'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..')

const SENSITIVE_DIR_RE = /^(?:\.env(?:\..*)?|\.credentials(?:\..*)?|credentials(?:\..*)?|\.ssh|\.gnupg|\.aws|node_modules|\.git)$/i
const RULE_HINTS = [
  '禁止', '严禁', '必须', '不得', '红线', '铁律', '绝不', '约束', '规范', '规则',
  'must', 'never', 'always', 'forbidden', 'do not', "don't", 'rule', 'constraint', 'policy',
]
const DECISION_HINTS = [
  '决定', '采用', '选用', '架构', '方案', '协议', '切换', '迁移', '定稿',
  'decision', 'decided', 'chosen', 'architecture', 'protocol', 'migrate', 'adopt',
]
const VERDICT_HINTS = [
  '结论', '判定', '验收', '裁决', '复核', '通过', '驳回',
  'verdict', 'conclusion', 'approved', 'rejected', 'audit',
]
const HYPOTHESIS_HINTS = [
  '假设', '猜想', '可能', '怀疑', '待验证', '待确认',
  'hypothesis', 'maybe', 'suspected', 'tbd', 'to verify',
]
const TOKEN_RE = /[A-Za-z0-9_.-]{3,}|[\u4e00-\u9fff]{2,8}/g
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'not', 'are', 'was', 'will',
  '使用', '需要', '可以', '应该', '我们', '进行', '一个', '这个', '那个', '如果', '以及', '已经',
])

function splitPathParts(rawPath) {
  const parsed = path.parse(rawPath)
  const rest = rawPath.slice(parsed.root.length)
  return rest.split(/[\\/]+/).filter(Boolean)
}

export function isSafeWorkspace(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false
  try {
    const resolved = path.resolve(rawPath)
    if (!path.isAbsolute(rawPath) || path.dirname(resolved) === resolved) return false
    if (splitPathParts(resolved).some((part) => SENSITIVE_DIR_RE.test(part))) return false
    const st = fs.lstatSync(resolved)
    if (st.isSymbolicLink()) return false
    return st.isDirectory()
  } catch {
    return false
  }
}

function isPlainFile(filePath) {
  try {
    const st = fs.lstatSync(filePath)
    return !st.isSymbolicLink() && st.isFile()
  } catch {
    return false
  }
}

function isRealDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath)
    return !st.isSymbolicLink() && st.isDirectory()
  } catch {
    return false
  }
}

function fileSha256(filePath) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024)
    while (true) {
      const read = fs.readSync(fd, buf, 0, buf.length, null)
      if (read <= 0) break
      hash.update(buf.subarray(0, read))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function safeMtimeMs(filePath) {
  try {
    return fs.statSync(filePath).mtimeMs
  } catch {
    return 0
  }
}

function walkFiles(rootDir, matchFn, { maxDepth = 6, maxFiles = 2000 } = {}) {
  const out = []
  const stack = [{ dir: rootDir, depth: 0 }]
  while (stack.length > 0 && out.length < maxFiles) {
    const { dir, depth } = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < maxDepth && !SENSITIVE_DIR_RE.test(entry.name)) {
          stack.push({ dir: full, depth: depth + 1 })
        }
      } else if (entry.isFile() && matchFn(full, entry.name)) {
        out.push(full)
        if (out.length >= maxFiles) break
      }
    }
  }
  return out
}

function extractCodexWorkspaces(sessionsRoot, maxFiles = 80) {
  if (!isRealDir(sessionsRoot)) return { count: 0, workspaces: [] }
  const candidates = walkFiles(
    sessionsRoot,
    (_full, name) => CODEX_FILENAME_RE.test(name),
    { maxDepth: 6, maxFiles: 5000 },
  )
  candidates.sort((a, b) => safeMtimeMs(b) - safeMtimeMs(a))
  const workspaces = []
  const seen = new Set()
  for (const filePath of candidates.slice(0, maxFiles)) {
    try {
      let idx = 0
      for (const [, obj] of jsonlEvents(filePath)) {
        if (idx >= 5) break
        idx += 1
        const payload = obj && typeof obj === 'object' ? obj.payload : null
        const cwd = payload && typeof payload === 'object' ? payload.cwd : null
        if (typeof cwd === 'string' && cwd.trim()) {
          let cleanCwd = cwd.trim()
          if (cleanCwd.startsWith('\\\\?\\')) cleanCwd = cleanCwd.slice(4)
          if (isSafeWorkspace(cleanCwd)) {
            const key = path.resolve(cleanCwd).toLowerCase()
            if (!seen.has(key)) {
              seen.add(key)
              workspaces.push(path.resolve(cleanCwd))
            }
          }
          break
        }
      }
    } catch {
      continue
    }
  }
  return { count: candidates.length, workspaces }
}

export function discoverLocalAgents({
  home = os.homedir(),
  env = process.env,
  extraRoots = {},
  chatgptExport = null,
  claudeExport = null,
} = {}) {
  const userHome = path.resolve(home)
  const found = []

  // 1. Codex
  const codexRoot = extraRoots.codex ? path.resolve(extraRoots.codex) : path.join(userHome, '.codex', 'sessions')
  if (isRealDir(codexRoot)) {
    const { count, workspaces } = extractCodexWorkspaces(codexRoot)
    if (count > 0) {
      found.push({
        provider: 'codex',
        display_name: 'OpenAI Codex CLI',
        supported_adapter: true,
        root: codexRoot,
        session_count: count,
        workspaces,
      })
    }
  }

  // 2. DSH
  const dshCandidates = extraRoots.dsh
    ? [path.resolve(extraRoots.dsh)]
    : [
      env.APPDATA ? path.join(env.APPDATA, 'dsh', 'sessions') : path.join(userHome, '.dsh', 'sessions'),
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'dsh', 'sessions') : path.join(userHome, '.dsh', 'sessions'),
      path.join(userHome, '.dsh', 'sessions'),
    ]
  const seenDsh = new Set()
  for (const rawDsh of dshCandidates) {
    const dshRoot = path.resolve(rawDsh)
    const key = dshRoot.toLowerCase()
    if (seenDsh.has(key) || !isRealDir(dshRoot)) continue
    seenDsh.add(key)
    const sessions = []
    let entries = []
    try { entries = fs.readdirSync(dshRoot, { withFileTypes: true }) } catch {}
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const entryPath = path.join(dshRoot, entry.name)
      if (isPlainFile(path.join(entryPath, 'session.v4.jsonl.zstd')) || isPlainFile(path.join(entryPath, 'session.v4.jsonl'))) {
        sessions.push(entryPath)
        continue
      }
      if (entry.name.startsWith('--') && entry.name.endsWith('--')) {
        let subs = []
        try { subs = fs.readdirSync(entryPath, { withFileTypes: true }) } catch {}
        for (const sub of subs) {
          if (!sub.isDirectory() || sub.isSymbolicLink()) continue
          const subPath = path.join(entryPath, sub.name)
          if (isPlainFile(path.join(subPath, 'session.v4.jsonl.zstd')) || isPlainFile(path.join(subPath, 'session.v4.jsonl'))) {
            sessions.push(subPath)
          }
        }
      }
    }
    if (sessions.length > 0) {
      found.push({
        provider: 'dsh',
        display_name: 'DSH',
        supported_adapter: true,
        root: dshRoot,
        session_count: sessions.length,
        workspaces: [],
      })
    }
  }

  // 3. Antigravity
  const agConv = extraRoots.antigravity_conversations
    ? path.resolve(extraRoots.antigravity_conversations)
    : path.join(userHome, '.gemini', 'antigravity', 'conversations')
  const agBrain = extraRoots.antigravity_brain
    ? path.resolve(extraRoots.antigravity_brain)
    : path.join(userHome, '.gemini', 'antigravity', 'brain')
  if (isRealDir(agConv) || isRealDir(agBrain)) {
    let count = 0
    if (isRealDir(agBrain)) {
      try {
        count = fs.readdirSync(agBrain, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink()).length
      } catch {}
    }
    if (count > 0 || isRealDir(agConv)) {
      found.push({
        provider: 'antigravity',
        display_name: 'Antigravity',
        supported_adapter: true,
        root: isRealDir(agBrain) ? agBrain : agConv,
        brain_root: isRealDir(agBrain) ? agBrain : null,
        conversations_root: isRealDir(agConv) ? agConv : null,
        session_count: count,
        workspaces: [],
      })
    }
  }

  // 4. Optional ChatGPT Official Export
  if (chatgptExport && isPlainFile(path.resolve(chatgptExport))) {
    const exportPath = path.resolve(chatgptExport)
    found.push({
      provider: 'chatgpt_official',
      display_name: 'ChatGPT Official Export',
      supported_adapter: true,
      root: exportPath,
      sha256: fileSha256(exportPath),
      session_count: 1,
      workspaces: [],
    })
  }

  // 5. Optional Claude.ai Export
  if (claudeExport && isPlainFile(path.resolve(claudeExport))) {
    const exportPath = path.resolve(claudeExport)
    found.push({
      provider: 'claude_export',
      display_name: 'Claude.ai Official Export',
      supported_adapter: true,
      root: exportPath,
      sha256: fileSha256(exportPath),
      session_count: 1,
      workspaces: [],
    })
  }

  // 6. Claude Code
  const claudeProjects = extraRoots.claude_code
    ? path.resolve(extraRoots.claude_code)
    : path.join(userHome, '.claude', 'projects')
  if (isRealDir(claudeProjects)) {
    const rawClaude = walkFiles(
      claudeProjects,
      (_full, name) => claudeCode.SESSION_NAME_RE.test(name),
      { maxDepth: 4, maxFiles: 500 },
    )
    rawClaude.sort((a, b) => safeMtimeMs(b) - safeMtimeMs(a))
    const validFiles = []
    for (const candidate of rawClaude.slice(0, 200)) {
      const match = claudeCode.SESSION_NAME_RE.exec(path.basename(candidate))
      if (!match) continue
      try {
        claudeCode.probe(candidate, { conversation_id: match[1] })
        validFiles.push(path.resolve(candidate))
      } catch {
        continue
      }
    }
    if (validFiles.length > 0) {
      found.push({
        provider: 'claude_code',
        display_name: 'Claude Code',
        supported_adapter: true,
        root: claudeProjects,
        session_count: validFiles.length,
        session_files: validFiles,
        workspaces: [],
      })
    }
  }

  // 7. Gemini CLI
  const geminiTmp = extraRoots.gemini_cli
    ? path.resolve(extraRoots.gemini_cli)
    : path.join(userHome, '.gemini', 'tmp')
  if (isRealDir(geminiTmp)) {
    const geminiFiles = walkFiles(
      geminiTmp,
      (full, name) => /^session-.*\.json$/i.test(name) && path.basename(path.dirname(full)).toLowerCase() === 'chats',
      { maxDepth: 3, maxFiles: 500 },
    )
    geminiFiles.sort((a, b) => safeMtimeMs(b) - safeMtimeMs(a))
    if (geminiFiles.length > 0) {
      found.push({
        provider: 'gemini_cli',
        display_name: 'Gemini CLI',
        supported_adapter: true,
        root: geminiTmp,
        session_count: geminiFiles.length,
        session_files: geminiFiles.slice(0, 200).map((f) => path.resolve(f)),
        workspaces: [],
      })
    }
  }

  // 8. Cline / Roo Code
  const vscodeGlobal = extraRoots.cline
    ? path.resolve(extraRoots.cline)
    : (env.APPDATA
      ? path.join(env.APPDATA, 'Code', 'User', 'globalStorage')
      : path.join(userHome, '.config', 'Code', 'User', 'globalStorage'))
  const clineRoots = [
    path.join(vscodeGlobal, 'saoudrizwan.claude-dev', 'tasks'),
    path.join(vscodeGlobal, 'rooveterinaryinc.roo-cline', 'tasks'),
  ]
  const clineFiles = []
  for (const croot of clineRoots) {
    if (!isRealDir(croot)) continue
    let taskDirs = []
    try { taskDirs = fs.readdirSync(croot, { withFileTypes: true }) } catch {}
    for (const d of taskDirs) {
      if (!d.isDirectory() || d.isSymbolicLink()) continue
      const candidate = path.join(croot, d.name, 'api_conversation_history.json')
      if (isPlainFile(candidate)) clineFiles.push(path.resolve(candidate))
    }
  }
  if (clineFiles.length > 0) {
    clineFiles.sort((a, b) => safeMtimeMs(b) - safeMtimeMs(a))
    found.push({
      provider: 'cline',
      display_name: 'Cline / Roo Code',
      supported_adapter: true,
      root: vscodeGlobal,
      session_count: clineFiles.length,
      session_files: clineFiles.slice(0, 200),
      workspaces: [],
    })
  }

  // 9. Cursor (state.vscdb read-only SQLite)
  const cursorUser = extraRoots.cursor
    ? path.resolve(extraRoots.cursor)
    : (env.APPDATA
      ? path.join(env.APPDATA, 'Cursor', 'User')
      : path.join(userHome, '.config', 'Cursor', 'User'))
  const cursorDbs = []
  if (isRealDir(cursorUser)) {
    const globalDb = path.join(cursorUser, 'globalStorage', 'state.vscdb')
    if (isPlainFile(globalDb)) cursorDbs.push(globalDb)
    const wsStorage = path.join(cursorUser, 'workspaceStorage')
    if (isRealDir(wsStorage)) {
      let wsDirs = []
      try { wsDirs = fs.readdirSync(wsStorage, { withFileTypes: true }) } catch {}
      for (const d of wsDirs) {
        if (!d.isDirectory() || d.isSymbolicLink()) continue
        const db = path.join(wsStorage, d.name, 'state.vscdb')
        if (isPlainFile(db)) cursorDbs.push(db)
      }
    }
  }
  if (cursorDbs.length > 0) {
    cursorDbs.sort((a, b) => safeMtimeMs(b) - safeMtimeMs(a))
    const validDbs = []
    for (const db of cursorDbs.slice(0, 50)) {
      try {
        cursor.probe(db, {})
        validDbs.push(path.resolve(db))
      } catch {
        continue
      }
    }
    if (validDbs.length > 0) {
      found.push({
        provider: 'cursor',
        display_name: 'Cursor',
        supported_adapter: true,
        root: cursorUser,
        session_count: validDbs.length,
        db_files: validDbs,
        workspaces: [],
      })
    }
  }

  return found
}

export function discoverMemoryPlugins({
  workspaces = [],
  home = os.homedir(),
  env = process.env,
  extraFiles = [],
} = {}) {
  const userHome = path.resolve(home)
  const candidates = []
  const seen = new Set()

  const addFile = (plugin, filePath) => {
    if (!filePath || !isPlainFile(filePath)) return
    let resolved
    try {
      resolved = fs.realpathSync.native(path.resolve(filePath))
    } catch {
      return
    }
    const key = resolved.toLowerCase()
    if (seen.has(key)) return
    if (splitPathParts(resolved).some((part) => SENSITIVE_DIR_RE.test(part))) return
    seen.add(key)
    try {
      const size = fs.statSync(resolved).size
      candidates.push({ plugin, path: resolved, size })
    } catch {}
  }

  // Claude Code memory markdown
  const claudeProjects = path.join(userHome, '.claude', 'projects')
  if (isRealDir(claudeProjects)) {
    const mdFiles = walkFiles(
      claudeProjects,
      (full, name) => name.toLowerCase().endsWith('.md') && path.basename(path.dirname(full)).toLowerCase() === 'memory',
      { maxDepth: 3, maxFiles: 200 },
    )
    for (const md of mdFiles) addFile('claude-memory', md)
  }
  addFile('claude-memory', path.join(userHome, '.claude', 'CLAUDE.md'))

  // Mnemon local JSON stores (skip auth/key/token files)
  const mnemonRoots = [path.join(userHome, '.mnemon')]
  if (env.APPDATA) mnemonRoots.push(path.join(env.APPDATA, 'mnemon'))
  for (const root of mnemonRoots) {
    if (!isRealDir(root)) continue
    let entries = []
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch {}
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue
      const lname = entry.name.toLowerCase()
      if (!lname.endsWith('.json')) continue
      if (lname.includes('auth') || lname.includes('key') || lname.includes('token')) continue
      addFile('mnemon', path.join(root, entry.name))
    }
  }

  // Workspace-scoped memory / rule files
  for (const ws of workspaces) {
    if (!isSafeWorkspace(ws)) continue
    const wsPath = path.resolve(ws)
    addFile('claude-md', path.join(wsPath, 'CLAUDE.md'))
    addFile('cursor-rules', path.join(wsPath, '.cursorrules'))
    const rulesDir = path.join(wsPath, '.cursor', 'rules')
    if (isRealDir(rulesDir)) {
      let entries = []
      try { entries = fs.readdirSync(rulesDir, { withFileTypes: true }) } catch {}
      for (const entry of entries) {
        if (entry.isFile() && !entry.isSymbolicLink() && entry.name.toLowerCase().endsWith('.mdc')) {
          addFile('cursor-rules', path.join(rulesDir, entry.name))
        }
      }
    }
  }

  for (const extra of extraFiles) {
    addFile('custom-memory', extra)
  }

  return candidates
}

export function classifyMemoryItem(title, content, plugin = '') {
  const blob = `${title} ${content}`.toLowerCase()
  let layer = 'M1'
  let kind = 'Fact'
  if (plugin === 'cursor-rules' || RULE_HINTS.some((h) => blob.includes(h))) {
    layer = 'M4'
    kind = 'Rule'
  } else if (VERDICT_HINTS.some((h) => blob.includes(h))) {
    layer = 'M2'
    kind = 'Verdict'
  } else if (DECISION_HINTS.some((h) => blob.includes(h))) {
    layer = 'M2'
    kind = 'Decision'
  } else if (HYPOTHESIS_HINTS.some((h) => blob.includes(h))) {
    layer = 'M1'
    kind = 'Hypothesis'
  }
  if (!layerAllowsKind(layer, kind)) {
    throw new Error(`非法记忆分类组合: ${layer}/${kind}`)
  }
  return { layer, kind }
}

export function parseMemoryFile(filePath, plugin) {
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return []
  }
  if (!raw.trim()) return []

  const items = []
  if (path.extname(filePath).toLowerCase() === '.json') {
    let data
    try { data = JSON.parse(raw) } catch { return [] }
    const rows = Array.isArray(data)
      ? data
      : (data && typeof data === 'object' ? (data.entries || data.memories || data.items || []) : [])
    if (!Array.isArray(rows)) return []
    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx]
      if (!row || typeof row !== 'object') continue
      const content = String(row.content ?? row.text ?? row.memory ?? '').trim()
      if (content.length < 6) continue
      const title = String(row.title ?? row.summary ?? content.split(/\r?\n/, 1)[0]).trim()
      items.push({
        title: title.slice(0, MAX_TITLE_CHARS),
        content: content.slice(0, MAX_CONTENT_CHARS),
        plugin,
        origin_path: filePath,
        index: idx,
      })
    }
    return items
  }

  let currentHeading = path.basename(filePath, path.extname(filePath))
  for (const line of raw.split(/\r?\n/)) {
    const stripped = line.trim()
    if (!stripped) continue
    if (stripped.startsWith('#')) {
      currentHeading = stripped.replace(/^#+/, '').trim() || currentHeading
      continue
    }
    const bullet = stripped.replace(/^(?:[-*+]|\d+[.)])\s+/, '')
    if (bullet.length < 8) continue
    const title = currentHeading && !bullet.includes(currentHeading) ? `${currentHeading}: ${bullet}` : bullet
    items.push({
      title: title.slice(0, MAX_TITLE_CHARS),
      content: bullet.slice(0, MAX_CONTENT_CHARS),
      plugin,
      origin_path: filePath,
    })
  }
  return items
}

function traceMemoryToArchive(service, title, content) {
  const matches = `${title} ${content}`.match(TOKEN_RE) || []
  const tokens = [...new Set(matches.filter((tok) => !STOPWORDS.has(tok.toLowerCase())))]
  if (tokens.length === 0) return null
  tokens.sort((a, b) => b.length - a.length)
  for (const q of tokens.slice(0, 3)) {
    let res
    try {
      res = service.call('search_messages', { query: q.slice(0, 120), limit: 5, include_preview: true })
    } catch {
      return null
    }
    for (const hit of res?.items || []) {
      if (hit?.provider && hit.provider !== 'dot' && hit?.conversation_id) {
        return {
          source_provider: hit.provider,
          source_id: hit.source_id || null,
          conversation_id: hit.conversation_id,
          node_key: hit.node_key || null,
          matched_query: q,
        }
      }
    }
  }
  return null
}

export function importExternalMemories(service, projectId, pluginFiles, { maxItems = 200 } = {}) {
  let imported = 0
  let traced = 0
  let unverified = 0
  let duplicates = 0
  let failed = 0
  const items = []

  for (const meta of pluginFiles) {
    if (imported + duplicates >= maxItems) break
    const plugin = meta.plugin
    const filePath = meta.path
    const parsed = parseMemoryFile(filePath, plugin)
    for (const item of parsed) {
      if (imported + duplicates >= maxItems) break
      const { layer, kind } = classifyMemoryItem(item.title, item.content, plugin)
      const trace = traceMemoryToArchive(service, item.title, item.content)
      const traceStatus = trace ? 'traced' : 'imported_unverified'
      let rationale = `[${traceStatus}] 从本地记忆源(${plugin})迁入: ${path.basename(filePath)}`
      if (trace) rationale += ` (匹配关键词: ${trace.matched_query})`

      const args = {
        project_id: projectId,
        layer,
        kind,
        title: item.title,
        content: item.content,
        rationale: rationale.slice(0, 500),
        agent_name: `onboarding:${plugin}`.slice(0, 64),
      }
      if (trace) {
        args.source_provider = trace.source_provider
        if (trace.source_id) args.source_id = trace.source_id
        args.conversation_id = trace.conversation_id
        if (trace.node_key) args.node_key = trace.node_key
      }

      let resp
      try {
        resp = service.call('propose_memory', args)
      } catch (err) {
        failed += 1
        items.push({ title: item.title, status: 'failed', error: err?.code || 'ERROR' })
        continue
      }

      if (resp?.duplicate) {
        duplicates += 1
      } else {
        imported += 1
        if (trace) traced += 1
        else unverified += 1
      }
      items.push({
        title: item.title,
        layer,
        kind,
        trace_status: traceStatus,
        proposal_id: resp?.proposal_id ?? null,
        status: resp?.status ?? null,
      })
    }
  }

  return {
    imported,
    traced,
    imported_unverified: unverified,
    duplicates,
    failed,
    items,
  }
}

export function probeLocalHttp(host, port, requestPath, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: host,
        port,
        path: requestPath,
        method: 'GET',
        timeout: timeoutMs,
        headers: { 'User-Agent': 'hanlin-onboarding/1.0' },
      },
      (res) => {
        res.resume()
        resolve(res.statusCode >= 200 && res.statusCode < 500)
      },
    )
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.on('error', () => resolve(false))
    req.end()
  })
}

function parseEndpoint(raw, defaultHost, defaultPort, defaultPrefix = '') {
  if (!raw || typeof raw !== 'string' || !raw.trim()) {
    return {
      host: defaultHost,
      port: defaultPort,
      prefix: defaultPrefix,
      baseUrl: `${HTTP_SCHEME}://${defaultHost}:${defaultPort}${defaultPrefix}`,
    }
  }
  const cleaned = raw.trim().replace(/\/+$/, '')
  const withScheme = cleaned.includes('://') ? cleaned : `${HTTP_SCHEME}://${cleaned}`
  try {
    const parsed = new URL(withScheme)
    const host = parsed.hostname || defaultHost
    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : defaultPort)
    const prefix = parsed.pathname.replace(/\/+$/, '')
    return { host, port, prefix, baseUrl: cleaned }
  } catch {
    return {
      host: defaultHost,
      port: defaultPort,
      prefix: defaultPrefix,
      baseUrl: `${HTTP_SCHEME}://${defaultHost}:${defaultPort}${defaultPrefix}`,
    }
  }
}

export async function detectModelGateways({
  env = process.env,
  probeFn = probeLocalHttp,
} = {}) {
  const detected = []

  const magpie = parseEndpoint(env.MAGPIE_BASE_URL, LOCALHOST, DEFAULT_MAGPIE_PORT, '/v1')
  if (await probeFn(magpie.host, magpie.port, `${magpie.prefix}/models`)) {
    detected.push({
      kind: 'magpie',
      display_name: 'Magpie 本地网关',
      base_url: magpie.baseUrl,
      requires_api_key: false,
    })
  }

  const ollama = parseEndpoint(env.OLLAMA_HOST, LOCALHOST, DEFAULT_OLLAMA_PORT, '')
  if (await probeFn(ollama.host, ollama.port, `${ollama.prefix}/api/tags`)) {
    detected.push({
      kind: 'ollama',
      display_name: 'Ollama 本地模型服务',
      base_url: ollama.baseUrl,
      requires_api_key: false,
    })
  }

  if (env.OPENAI_BASE_URL && String(env.OPENAI_BASE_URL).trim()) {
    detected.push({
      kind: 'openai_compatible_env',
      display_name: '环境变量 OPENAI_BASE_URL',
      base_url: String(env.OPENAI_BASE_URL).trim().replace(/\/+$/, ''),
      api_key_env: env.OPENAI_API_KEY ? 'OPENAI_API_KEY' : null,
      requires_api_key: true,
    })
  }

  return detected
}

export function buildWangchaoMcpConfig({
  cliScript = path.join(REPO_ROOT, 'bin', 'hanlin-cli.mjs'),
  dataRoot,
  configPath,
  projectId = DEFAULT_PROJECT_ID,
  profile = 'hanlin-compact',
  allowPropose = true,
  nodeExe = process.execPath,
} = {}) {
  const args = [
    path.resolve(cliScript),
    '--data-root',
    path.resolve(dataRoot),
    '--config',
    path.resolve(configPath),
    '--project',
    projectId,
    'mcp',
    '--profile',
    profile,
  ]
  if (allowPropose) args.push('--allow-propose')
  return {
    mcpServers: {
      wangchao: {
        command: nodeExe,
        args,
      },
    },
  }
}

export function buildConfigPayload({
  dataRoot,
  projectId,
  selectedAgents,
  selectedWorkspaces,
} = {}) {
  const resolvedRoot = path.resolve(dataRoot)
  const memoryDir = path.join(resolvedRoot, 'memory')
  const memoryFile = path.join(memoryDir, 'memory.json')
  const proposalDir = path.join(memoryDir, 'proposals')
  const workspaces = selectedWorkspaces.filter((ws) => isSafeWorkspace(ws)).map((ws) => path.resolve(ws))

  const sources = []
  const discoveryEntries = []

  selectedAgents.forEach((agent, idxZero) => {
    const idx = idxZero + 1
    if (!agent?.supported_adapter) return
    const provider = agent.provider
    if (provider === 'chatgpt_official') {
      sources.push({
        provider: 'chatgpt_official',
        source_id: `chatgpt-export-${idx}`,
        path: agent.root,
        sha256: agent.sha256,
        permission_scope: 'local',
        project_id: projectId,
      })
    } else if (provider === 'claude_export') {
      sources.push({
        provider: 'claude_export',
        source_id: `claude-export-${idx}`,
        path: agent.root,
        sha256: agent.sha256,
        permission_scope: 'local',
        project_id: projectId,
      })
    } else if (provider === 'codex' && workspaces.length > 0) {
      discoveryEntries.push({
        provider: 'codex',
        source_id: `codex-local-${idx}`,
        project_id: projectId,
        permission_scope: 'local_audit',
        enabled: true,
        sessions_root: agent.root,
        workspaces,
        include_subworkspaces: true,
      })
    } else if (provider === 'dsh' && workspaces.length > 0) {
      workspaces.forEach((ws, wsIdxZero) => {
        discoveryEntries.push({
          provider: 'dsh',
          source_id: `dsh-local-${idx}-${wsIdxZero + 1}`,
          project_id: projectId,
          permission_scope: 'local_audit',
          enabled: true,
          workspace: ws,
          sessions_root: agent.root,
          include_subworkspaces: true,
        })
      })
    } else if (provider === 'antigravity' && workspaces.length > 0 && agent.brain_root) {
      const entry = {
        provider: 'antigravity',
        source_id: `ag-local-${idx}`,
        project_id: projectId,
        permission_scope: 'local_audit',
        enabled: true,
        workspaces,
        include_subworkspaces: true,
        brain_root: agent.brain_root,
      }
      if (agent.conversations_root) entry.conversations_root = agent.conversations_root
      discoveryEntries.push(entry)
    } else if (provider === 'claude_code') {
      ;(agent.session_files || []).forEach((sf, sIdx) => {
        const match = claudeCode.SESSION_NAME_RE.exec(path.basename(sf))
        const cid = match ? match[1] : path.basename(sf, path.extname(sf))
        sources.push({
          provider: 'claude_code',
          source_id: `claude-code-${idx}-${sIdx + 1}`,
          path: sf,
          conversation_id: cid,
          permission_scope: 'local_audit',
          project_id: projectId,
        })
      })
    } else if (provider === 'gemini_cli') {
      ;(agent.session_files || []).forEach((sf, sIdx) => {
        sources.push({
          provider: 'gemini_cli',
          source_id: `gemini-cli-${idx}-${sIdx + 1}`,
          path: sf,
          conversation_id: path.basename(sf, path.extname(sf)),
          permission_scope: 'local_audit',
          project_id: projectId,
        })
      })
    } else if (provider === 'cline') {
      ;(agent.session_files || []).forEach((sf, sIdx) => {
        sources.push({
          provider: 'cline',
          source_id: `cline-${idx}-${sIdx + 1}`,
          path: sf,
          conversation_id: path.basename(path.dirname(sf)),
          permission_scope: 'local_audit',
          project_id: projectId,
        })
      })
    } else if (provider === 'cursor') {
      ;(agent.db_files || []).forEach((dbFile, sIdx) => {
        sources.push({
          provider: 'cursor',
          source_id: `cursor-db-${idx}-${sIdx + 1}`,
          path: dbFile,
          conversation_id: `${path.basename(path.dirname(dbFile)) || 'cursor'}-${path.basename(dbFile, path.extname(dbFile))}`,
          permission_scope: 'local_audit',
          project_id: projectId,
        })
      })
    }
  })

  const payload = {
    strict_scope: false,
    metrics: true,
    sources,
    memory_store: {
      path: memoryFile,
      allowed_projects: [projectId],
      proposal_queue_dir: proposalDir,
    },
  }
  if (workspaces.length > 0) payload.allowed_workspaces = workspaces
  if (discoveryEntries.length > 0) payload.discovery = discoveryEntries
  return payload
}

export function readOnboardingState(dataRoot) {
  if (!dataRoot) return null
  const statePath = path.join(path.resolve(dataRoot), 'onboarding-state.json')
  if (!isPlainFile(statePath)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function normalizePathKey(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return ''
  return path.resolve(rawPath.trim()).toLowerCase()
}

function readExistingConfigFile(configPath) {
  if (!configPath || !isPlainFile(configPath)) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function summarizeExistingConfig(existingDoc) {
  if (!existingDoc) return { exists: false }
  const allowedProjects = Array.isArray(existingDoc?.memory_store?.allowed_projects)
    ? existingDoc.memory_store.allowed_projects.filter((p) => typeof p === 'string' && p.trim())
    : []
  return {
    exists: true,
    strict_scope: existingDoc.strict_scope === true,
    sources_count: Array.isArray(existingDoc.sources) ? existingDoc.sources.length : 0,
    discovery_count: Array.isArray(existingDoc.discovery) ? existingDoc.discovery.length : 0,
    allowed_projects: allowedProjects,
    has_extract_routes: Boolean(existingDoc.extract_routes && typeof existingDoc.extract_routes === 'object'),
    memory_store_path: typeof existingDoc?.memory_store?.path === 'string' ? existingDoc.memory_store.path : '',
  }
}

function backupConfigFile(configPath, originalBytes = null) {
  const dir = path.dirname(configPath)
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const base = `${path.basename(configPath)}.bak-onboarding-${stamp}`
  let candidate = path.join(dir, base)
  let index = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}-${index}`)
    index += 1
  }
  if (originalBytes !== null) {
    fs.writeFileSync(candidate, originalBytes, { flag: 'wx' })
  } else {
    fs.copyFileSync(configPath, candidate, fs.constants.COPYFILE_EXCL)
  }
  return candidate
}

function uniqueSourceId(baseId, usedSet) {
  if (!usedSet.has(baseId)) {
    usedSet.add(baseId)
    return baseId
  }
  let idx = 2
  while (usedSet.has(`${baseId}-${idx}`)) idx += 1
  const next = `${baseId}-${idx}`
  usedSet.add(next)
  return next
}

function discoveryRootKey(entry) {
  if (!entry || typeof entry !== 'object') return ''
  const root = entry.sessions_root || entry.session_root || entry.brain_root || ''
  return `${String(entry.provider || '')}|${normalizePathKey(root)}`
}

export function mergeConfigPayload(existingDoc, plannedDoc, { explicitProjectId = null } = {}) {
  if (!existingDoc || typeof existingDoc !== 'object' || Array.isArray(existingDoc)) {
    return {
      config: plannedDoc,
      mergeReport: {
        mode: 'fresh',
        backup_file: null,
        preserved_keys: [],
        existing_sources: 0,
        existing_discovery: 0,
        added_sources: Array.isArray(plannedDoc.sources) ? plannedDoc.sources.length : 0,
        added_discovery: Array.isArray(plannedDoc.discovery) ? plannedDoc.discovery.length : 0,
        added_workspaces: 0,
      },
    }
  }

  const merged = structuredClone(existingDoc)
  const preservedKeys = []
  for (const key of ['strict_scope', 'metrics', 'memory_store', 'extract_routes']) {
    if (Object.hasOwn(existingDoc, key)) preservedKeys.push(key)
  }

  if (!merged.memory_store || typeof merged.memory_store !== 'object' || Array.isArray(merged.memory_store)) {
    merged.memory_store = structuredClone(plannedDoc.memory_store)
  } else if (explicitProjectId && Array.isArray(merged.memory_store.allowed_projects)) {
    if (!merged.memory_store.allowed_projects.includes(explicitProjectId)) {
      merged.memory_store.allowed_projects.push(explicitProjectId)
    }
  }

  const existingSources = Array.isArray(merged.sources) ? merged.sources : []
  merged.sources = existingSources
  const existingSourceKeys = new Set()
  const usedSourceIds = new Set()
  for (const row of existingSources) {
    if (!row || typeof row !== 'object') continue
    if (typeof row.source_id === 'string') usedSourceIds.add(`${row.provider || ''}|${row.source_id}`)
    const normPath = normalizePathKey(row.path)
    const key = normPath
      ? `${row.provider || ''}|path:${normPath}`
      : `${row.provider || ''}|cid:${String(row.conversation_id || '')}`
    existingSourceKeys.add(key)
  }

  let addedSources = 0
  for (const planned of Array.isArray(plannedDoc.sources) ? plannedDoc.sources : []) {
    const normPath = normalizePathKey(planned.path)
    const key = normPath
      ? `${planned.provider || ''}|path:${normPath}`
      : `${planned.provider || ''}|cid:${String(planned.conversation_id || '')}`
    if (existingSourceKeys.has(key)) continue
    const nextRow = structuredClone(planned)
    const idKey = `${nextRow.provider || ''}|${nextRow.source_id || ''}`
    if (usedSourceIds.has(idKey)) {
      const bareIds = new Set([...usedSourceIds]
        .filter((k) => k.startsWith(`${nextRow.provider || ''}|`))
        .map((k) => k.slice((nextRow.provider || '').length + 1)))
      nextRow.source_id = uniqueSourceId(nextRow.source_id || `${nextRow.provider || 'src'}-onboarding`, bareIds)
    }
    usedSourceIds.add(`${nextRow.provider || ''}|${nextRow.source_id}`)
    existingSourceKeys.add(key)
    merged.sources.push(nextRow)
    addedSources += 1
  }

  const existingDiscovery = Array.isArray(merged.discovery) ? merged.discovery : []
  const usedDiscoveryIds = new Set()
  for (const row of existingDiscovery) {
    if (row && typeof row === 'object' && typeof row.source_id === 'string') {
      usedDiscoveryIds.add(`${row.provider || ''}|${row.source_id}`)
    }
  }

  let addedDiscovery = 0
  let addedWorkspaces = 0
  const plannedDiscovery = Array.isArray(plannedDoc.discovery) ? plannedDoc.discovery : []
  if (plannedDiscovery.length > 0 || Array.isArray(existingDoc.discovery)) {
    merged.discovery = existingDiscovery
  }
  for (const planned of plannedDiscovery) {
    const pRootKey = discoveryRootKey(planned)
    const match = existingDiscovery.find((row) => {
      if (!row || typeof row !== 'object' || row.provider !== planned.provider) return false
      if (pRootKey && discoveryRootKey(row) === pRootKey) return true
      if (planned.provider === 'dsh' && planned.workspace && row.workspace
        && normalizePathKey(row.workspace) === normalizePathKey(planned.workspace)) return true
      return false
    })
    if (match) {
      const incomingWs = [
        ...(Array.isArray(planned.allowed_workspaces) ? planned.allowed_workspaces : []),
        ...(Array.isArray(planned.workspaces) ? planned.workspaces : []),
        ...(typeof planned.workspace === 'string' ? [planned.workspace] : []),
      ].filter((ws) => isSafeWorkspace(ws)).map((ws) => path.resolve(ws))
      if (incomingWs.length > 0) {
        const hasAllowed = Array.isArray(match.allowed_workspaces)
        const hasWorkspaces = Array.isArray(match.workspaces)
        if (hasAllowed || hasWorkspaces) {
          if (!hasAllowed) {
            match.allowed_workspaces = [...match.workspaces]
          }
          const allowedList = match.allowed_workspaces
          const seenAllowed = new Set(allowedList.map((ws) => normalizePathKey(ws)))
          const wsSeen = hasWorkspaces ? new Set(match.workspaces.map((w) => normalizePathKey(w))) : null
          for (const ws of incomingWs) {
            const key = normalizePathKey(ws)
            if (seenAllowed.has(key)) {
              if (wsSeen && !wsSeen.has(key)) {
                match.workspaces.push(ws)
                wsSeen.add(key)
              }
              continue
            }
            if (allowedList.length >= 32) break
            seenAllowed.add(key)
            allowedList.push(ws)
            if (wsSeen && !wsSeen.has(key)) {
              match.workspaces.push(ws)
              wsSeen.add(key)
            }
            addedWorkspaces += 1
          }
        }
      }
      continue
    }
    const nextEntry = structuredClone(planned)
    if (!Array.isArray(nextEntry.allowed_workspaces)) {
      const entryWs = [
        ...(Array.isArray(nextEntry.workspaces) ? nextEntry.workspaces : []),
        ...(typeof nextEntry.workspace === 'string' ? [nextEntry.workspace] : []),
      ].filter((ws) => isSafeWorkspace(ws)).map((ws) => path.resolve(ws))
      if (entryWs.length > 0) {
        nextEntry.allowed_workspaces = entryWs.slice(0, 32)
        if (Array.isArray(nextEntry.workspaces) && nextEntry.workspaces.length > 32) {
          nextEntry.workspaces = nextEntry.workspaces.slice(0, 32)
        }
      }
    }
    const idKey = `${nextEntry.provider || ''}|${nextEntry.source_id || ''}`
    if (usedDiscoveryIds.has(idKey)) {
      const bareIds = new Set([...usedDiscoveryIds]
        .filter((k) => k.startsWith(`${nextEntry.provider || ''}|`))
        .map((k) => k.slice((nextEntry.provider || '').length + 1)))
      nextEntry.source_id = uniqueSourceId(nextEntry.source_id || `${nextEntry.provider || 'disc'}-onboarding`, bareIds)
    }
    usedDiscoveryIds.add(`${nextEntry.provider || ''}|${nextEntry.source_id}`)
    merged.discovery.push(nextEntry)
    addedDiscovery += 1
  }

  return {
    config: merged,
    mergeReport: {
      mode: 'merged',
      backup_file: null,
      preserved_keys: preservedKeys,
      existing_sources: Array.isArray(existingDoc.sources) ? existingDoc.sources.length : 0,
      existing_discovery: Array.isArray(existingDoc.discovery) ? existingDoc.discovery.length : 0,
      added_sources: addedSources,
      added_discovery: addedDiscovery,
      added_workspaces: addedWorkspaces,
    },
  }
}

export async function discoverOnboarding({
  dataRoot = null,
  configPath = null,
  extraWorkspaces = [],
  extraMemoryFiles = [],
  chatgptExport = null,
  claudeExport = null,
  skipMemoryPlugins = false,
  skipGatewayProbe = false,
  home = os.homedir(),
  env = process.env,
  extraAgentRoots = {},
  probeFn = probeLocalHttp,
} = {}) {
  const agents = discoverLocalAgents({ home, env, extraRoots: extraAgentRoots, chatgptExport, claudeExport })
  const candidateWorkspaces = []
  const seenWs = new Set()
  const addWs = (ws) => {
    if (!isSafeWorkspace(ws)) return
    const resolved = path.resolve(ws)
    const key = resolved.toLowerCase()
    if (seenWs.has(key)) return
    seenWs.add(key)
    candidateWorkspaces.push(resolved)
  }
  for (const ws of extraWorkspaces) addWs(ws)
  for (const agent of agents) {
    for (const ws of agent.workspaces || []) addWs(ws)
  }

  const memoryPlugins = skipMemoryPlugins
    ? []
    : discoverMemoryPlugins({ workspaces: candidateWorkspaces, home, env, extraFiles: extraMemoryFiles })
  const gateways = skipGatewayProbe ? [] : await detectModelGateways({ env, probeFn })
  const state = dataRoot ? readOnboardingState(dataRoot) : null
  const existingConfig = configPath ? readExistingConfigFile(configPath) : null

  return {
    ok: true,
    protocol: 'wangchao/v1',
    domains: ['hanlin'],
    discovered_agents: agents,
    candidate_workspaces: candidateWorkspaces,
    discovered_memory_plugins: memoryPlugins,
    detected_gateways: gateways,
    onboarding_state: state,
    existing_config: summarizeExistingConfig(existingConfig),
    zero_model_features_ready: [
      'full_text_search (SQLite FTS5)',
      'verbatim_evidence_trace (trace_evidence)',
      'isolated_pending_memory_queue (propose_memory)',
      'unified_wangchao_v1_mcp',
    ],
  }
}

export async function runOnboarding({
  dataRoot,
  configPath,
  projectId,
  chatgptExport = null,
  claudeExport = null,
  extraWorkspaces = [],
  selectedWorkspaces = null,
  selectedProviders = null,
  extraMemoryFiles = [],
  importMemories = true,
  skipMemoryImport = false,
  skipGatewayProbe = false,
  preferredGatewayKind = null,
  profile = 'hanlin-compact',
  dryRun = false,
  home = os.homedir(),
  env = process.env,
  extraAgentRoots = {},
  probeFn = probeLocalHttp,
} = {}) {
  const resolvedRoot = path.resolve(dataRoot)
  const resolvedCfg = path.resolve(configPath)
  const existingConfig = readExistingConfigFile(resolvedCfg)
  const explicitProjectId = typeof projectId === 'string' && projectId.trim() ? projectId.trim() : null
  const effectiveProjectId = explicitProjectId
    || (Array.isArray(existingConfig?.memory_store?.allowed_projects) && typeof existingConfig.memory_store.allowed_projects[0] === 'string'
      ? existingConfig.memory_store.allowed_projects[0]
      : DEFAULT_PROJECT_ID)
  if (typeof effectiveProjectId !== 'string' || !IDENTIFIER.test(effectiveProjectId)) {
    throw new ServiceError('INVALID_ARGUMENT', 'project_id 必须是合法标识符（字母/数字/下划线/连字符）')
  }
  const archiveProjectId = explicitProjectId
    || (Array.isArray(existingConfig?.discovery) && typeof existingConfig.discovery[0]?.project_id === 'string'
      ? existingConfig.discovery[0].project_id
      : effectiveProjectId)

  const discovery = await discoverOnboarding({
    dataRoot: resolvedRoot,
    configPath: resolvedCfg,
    extraWorkspaces,
    extraMemoryFiles,
    chatgptExport,
    claudeExport,
    skipMemoryPlugins: skipMemoryImport,
    skipGatewayProbe,
    home,
    env,
    extraAgentRoots,
    probeFn,
  })

  const providerFilter = Array.isArray(selectedProviders) ? new Set(selectedProviders.map(String)) : null
  const selectedAgents = discovery.discovered_agents.filter(
    (agent) => agent.supported_adapter && (providerFilter === null || providerFilter.has(agent.provider)),
  )

  const rawWs = Array.isArray(selectedWorkspaces) ? selectedWorkspaces : discovery.candidate_workspaces
  const finalWorkspaces = []
  const seenWs = new Set()
  for (const ws of rawWs) {
    if (!isSafeWorkspace(ws)) continue
    const resolved = path.resolve(ws)
    const key = resolved.toLowerCase()
    if (seenWs.has(key)) continue
    seenWs.add(key)
    finalWorkspaces.push(resolved)
  }

  const plannedFreshConfig = buildConfigPayload({
    dataRoot: resolvedRoot,
    projectId: archiveProjectId,
    selectedAgents,
    selectedWorkspaces: finalWorkspaces,
  })
  const { config: finalConfigPayload, mergeReport } = mergeConfigPayload(
    existingConfig,
    plannedFreshConfig,
    { explicitProjectId },
  )

  let modelSetup = { mode: 'zero_model_first', gateway: null }
  if (discovery.detected_gateways.length > 0 && preferredGatewayKind !== 'none') {
    const chosen = preferredGatewayKind
      ? discovery.detected_gateways.find((g) => g.kind === preferredGatewayKind)
      : discovery.detected_gateways[0]
    if (chosen) {
      modelSetup = { mode: 'gateway', gateway: chosen }
    }
  }

  const mcpConfig = buildWangchaoMcpConfig({
    dataRoot: resolvedRoot,
    configPath: resolvedCfg,
    projectId: effectiveProjectId,
    profile,
    allowPropose: true,
  })

  const result = {
    ok: true,
    dry_run: Boolean(dryRun),
    protocol: 'wangchao/v1',
    domains: ['hanlin'],
    project_id: effectiveProjectId,
    data_root: resolvedRoot,
    config_path: resolvedCfg,
    config_merge: mergeReport,
    discovered_agents: discovery.discovered_agents,
    selected_agents: selectedAgents.map((a) => a.provider),
    selected_workspaces: finalWorkspaces,
    discovered_memory_plugins: discovery.discovered_memory_plugins,
    detected_gateways: discovery.detected_gateways,
    model_setup: modelSetup,
    zero_model_features_ready: discovery.zero_model_features_ready,
    mcp_config: mcpConfig,
  }

  if (dryRun) {
    result.planned_config = finalConfigPayload
    return result
  }

  // Materialize data_root + config.json BEFORE vault init (vault.initialize only accepts empty dir or config.json-only)
  fs.mkdirSync(resolvedRoot, { recursive: true })
  fs.mkdirSync(path.dirname(resolvedCfg), { recursive: true })
  const originalConfigBytes = existingConfig ? fs.readFileSync(resolvedCfg) : null
  atomicJson(resolvedCfg, finalConfigPayload)

  const adminService = new Service(resolvedRoot, resolvedCfg, null, { requireStrict: false })
  const archiveDb = path.join(resolvedRoot, 'index', 'archive.sqlite3')
  try {
    if (!fs.existsSync(archiveDb)) {
      result.init = adminService.call('init', {})
    } else {
      result.init = { status: 'already_initialized' }
    }

    // Only create default memory.json skeleton when memory_store points to a .json file (never clobber governance.sqlite)
    const configuredStorePath = typeof finalConfigPayload?.memory_store?.path === 'string'
      ? finalConfigPayload.memory_store.path
      : path.join(resolvedRoot, 'memory', 'memory.json')
    const configuredProposalDir = typeof finalConfigPayload?.memory_store?.proposal_queue_dir === 'string'
      ? finalConfigPayload.memory_store.proposal_queue_dir
      : path.join(resolvedRoot, 'memory', 'proposals')
    fs.mkdirSync(configuredProposalDir, { recursive: true })
    if (!/\.sqlite3?$/i.test(configuredStorePath) && !fs.existsSync(configuredStorePath)) {
      fs.mkdirSync(path.dirname(configuredStorePath), { recursive: true })
      atomicJson(configuredStorePath, { version: MEMORY_VERSION, entries: [] })
    }

    // Initial zero-model scan (validates merged config; roll back on failure)
    result.scan = adminService.call('scan', {})
  } catch (err) {
    if (originalConfigBytes !== null) {
      fs.writeFileSync(resolvedCfg, originalConfigBytes)
    }
    throw err
  }
  if (originalConfigBytes !== null) {
    mergeReport.backup_file = backupConfigFile(resolvedCfg, originalConfigBytes)
  }

  // Import external memories strictly into isolated Pending proposal queue
  if (importMemories && !skipMemoryImport && discovery.discovered_memory_plugins.length > 0) {
    const projectService = new Service(resolvedRoot, resolvedCfg, effectiveProjectId, { requireStrict: false })
    result.memory_import = importExternalMemories(projectService, effectiveProjectId, discovery.discovered_memory_plugins)
  } else {
    result.memory_import = { skipped: true, imported: 0 }
  }

  // Save non-secret onboarding state
  const statePayload = {
    updated_at: now(),
    protocol: 'wangchao/v1',
    project_id: effectiveProjectId,
    profile,
    selected_agents: result.selected_agents,
    selected_workspaces: finalWorkspaces,
    model_setup: modelSetup,
  }
  atomicJson(path.join(resolvedRoot, 'onboarding-state.json'), statePayload)
  result.onboarding_state = statePayload
  return result
}
