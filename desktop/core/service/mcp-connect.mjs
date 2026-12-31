/**
 * Safe, zero-dependency multi-host MCP auto-discovery & config merger for Hanlin.
 *
 * Security & safety invariants:
 * - Only targets explicitly known local AI client config locations whose host directory exists.
 * - Rejects symlinks / reparse points before reading or writing.
 * - Supports dry-run preview before any filesystem mutation.
 * - Always writes a timestamped exclusive backup before modifying an existing config file.
 * - Preserves all other keys, comments (TOML), and existing MCP servers; only touches `wangchao`.
 * - Never writes secrets or API keys.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { atomicJson, ServiceError } from './vault.mjs'

function isSymlinkSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink()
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

function resolveAppData(userHome, env, platform) {
  if (platform === 'win32') {
    return env.APPDATA ? path.resolve(env.APPDATA) : path.join(userHome, 'AppData', 'Roaming')
  }
  if (platform === 'darwin') {
    return path.join(userHome, 'Library', 'Application Support')
  }
  return env.XDG_CONFIG_HOME ? path.resolve(env.XDG_CONFIG_HOME) : path.join(userHome, '.config')
}

function buildHostSpecs({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const userHome = path.resolve(home)
  const appData = resolveAppData(userHome, env, platform)
  const vscodeGlobalStorage = path.join(appData, 'Code', 'User', 'globalStorage')

  return [
    {
      id: 'cursor',
      display_name: 'Cursor',
      format: 'json',
      root_key: 'mcpServers',
      detect_dir: path.join(userHome, '.cursor'),
      config_path: path.join(userHome, '.cursor', 'mcp.json'),
    },
    {
      id: 'claude_desktop',
      display_name: 'Claude Desktop',
      format: 'json',
      root_key: 'mcpServers',
      detect_dir: path.join(appData, 'Claude'),
      config_path: path.join(appData, 'Claude', 'claude_desktop_config.json'),
    },
    {
      id: 'claude_code',
      display_name: 'Claude Code',
      format: 'json',
      root_key: 'mcpServers',
      detect_dir: path.join(userHome, '.claude'),
      config_path: path.join(userHome, '.claude.json'),
    },
    {
      id: 'codex',
      display_name: 'OpenAI Codex CLI',
      format: 'toml',
      root_key: 'mcp_servers',
      detect_dir: path.join(userHome, '.codex'),
      config_path: path.join(userHome, '.codex', 'config.toml'),
    },
    {
      id: 'gemini_cli',
      display_name: 'Gemini CLI',
      format: 'json',
      root_key: 'mcpServers',
      detect_dir: path.join(userHome, '.gemini'),
      config_path: path.join(userHome, '.gemini', 'settings.json'),
    },
    {
      id: 'windsurf',
      display_name: 'Windsurf',
      format: 'json',
      root_key: 'mcpServers',
      detect_dir: path.join(userHome, '.codeium', 'windsurf'),
      config_path: path.join(userHome, '.codeium', 'windsurf', 'mcp_config.json'),
    },
    {
      id: 'cline',
      display_name: 'Cline (VS Code)',
      format: 'json',
      root_key: 'mcpServers',
      detect_dir: path.join(vscodeGlobalStorage, 'saoudrizwan.claude-dev'),
      config_path: path.join(vscodeGlobalStorage, 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
    },
    {
      id: 'roo_code',
      display_name: 'Roo Code (VS Code)',
      format: 'json',
      root_key: 'mcpServers',
      detect_dir: path.join(vscodeGlobalStorage, 'rooveterinaryinc.roo-cline'),
      config_path: path.join(vscodeGlobalStorage, 'rooveterinaryinc.roo-cline', 'settings', 'cline_mcp_settings.json'),
    },
  ]
}

function tomlBasicString(value) {
  return `"${String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')}"`
}

export function renderTomlWangchaoBlock(serverSpec) {
  const command = tomlBasicString(serverSpec.command)
  const args = (Array.isArray(serverSpec.args) ? serverSpec.args : []).map(tomlBasicString).join(', ')
  return `[mcp_servers.wangchao]\ncommand = ${command}\nargs = [${args}]\n`
}

function findTomlSectionRange(text, sectionHeader) {
  const lines = text.split(/\r?\n/)
  const escaped = sectionHeader.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const startRe = new RegExp(`^\\s*\\[${escaped}\\]\\s*(?:#.*)?$`)
  const anyTableRe = /^\s*\[(?:\[)?[^\]\r\n]+\](?:\])?\s*(?:#.*)?$/
  let startLine = -1
  let endLine = lines.length
  for (let i = 0; i < lines.length; i += 1) {
    if (startLine < 0) {
      if (startRe.test(lines[i])) startLine = i
    } else if (anyTableRe.test(lines[i])) {
      endLine = i
      break
    }
  }
  return { startLine, endLine, lines }
}

function hasWangchaoInJson(filePath, rootKey) {
  if (!isPlainFile(filePath)) return false
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return Boolean(parsed && typeof parsed === 'object' && parsed[rootKey] && Object.hasOwn(parsed[rootKey], 'wangchao'))
  } catch {
    return false
  }
}

function hasWangchaoInToml(filePath) {
  if (!isPlainFile(filePath)) return false
  try {
    const text = fs.readFileSync(filePath, 'utf8')
    return findTomlSectionRange(text, 'mcp_servers.wangchao').startLine >= 0
  } catch {
    return false
  }
}

function backupFileExclusive(filePath) {
  const dir = path.dirname(filePath)
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const base = `${path.basename(filePath)}.bak-hanlin-mcp-${stamp}`
  let candidate = path.join(dir, base)
  let idx = 2
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}-${idx}`)
    idx += 1
  }
  fs.copyFileSync(filePath, candidate, fs.constants.COPYFILE_EXCL)
  return candidate
}

function atomicWriteText(filePath, text) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`)
  let fd = null
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.writeFileSync(fd, text, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    fs.renameSync(tmp, filePath)
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw err
  }
}

export function discoverMcpHosts({ home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const specs = buildHostSpecs({ home, env, platform })
  return specs.map((spec) => {
    const configExists = isPlainFile(spec.config_path)
    const dirExists = isRealDir(spec.detect_dir)
    const installed = configExists || dirExists
    const alreadyConnected = configExists
      ? (spec.format === 'toml'
        ? hasWangchaoInToml(spec.config_path)
        : hasWangchaoInJson(spec.config_path, spec.root_key))
      : false
    return {
      id: spec.id,
      display_name: spec.display_name,
      format: spec.format,
      config_path: spec.config_path,
      config_exists: configExists,
      installed,
      already_connected: alreadyConnected,
      status: !installed ? 'not_installed' : (alreadyConnected ? 'connected' : 'ready'),
    }
  })
}

export function applyMcpConnect({
  targetIds = [],
  mcpServerSpec,
  dryRun = true,
  overwriteExisting = false,
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  if (!mcpServerSpec || typeof mcpServerSpec !== 'object' || typeof mcpServerSpec.command !== 'string' || !Array.isArray(mcpServerSpec.args)) {
    throw new ServiceError('INVALID_ARGUMENT', 'mcpServerSpec 必须包含 command 与 args')
  }
  if (!Array.isArray(targetIds) || targetIds.length === 0) {
    throw new ServiceError('INVALID_ARGUMENT', '请至少选择一个要接入的目标客户端')
  }
  const specsById = new Map(buildHostSpecs({ home, env, platform }).map((s) => [s.id, s]))
  const discoveredById = new Map(discoverMcpHosts({ home, env, platform }).map((h) => [h.id, h]))
  const cleanServer = {
    command: String(mcpServerSpec.command),
    args: mcpServerSpec.args.map((a) => String(a)),
  }

  const results = []
  const seen = new Set()
  for (const rawId of targetIds) {
    const id = String(rawId || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const spec = specsById.get(id)
    const host = discoveredById.get(id)
    if (!spec || !host) {
      results.push({ id, ok: false, action: 'error', error: '不支持的客户端标识' })
      continue
    }
    if (!host.installed) {
      results.push({
        id,
        display_name: spec.display_name,
        config_path: spec.config_path,
        format: spec.format,
        ok: false,
        action: 'skip_not_installed',
        error: '未检测到该客户端配置目录，已跳过',
      })
      continue
    }
    if (isSymlinkSafe(spec.config_path) || isSymlinkSafe(path.dirname(spec.config_path))) {
      results.push({
        id,
        display_name: spec.display_name,
        config_path: spec.config_path,
        format: spec.format,
        ok: false,
        action: 'error',
        error: '目标路径为符号链接，已拒绝写入',
      })
      continue
    }
    if (host.already_connected && !overwriteExisting) {
      results.push({
        id,
        display_name: spec.display_name,
        config_path: spec.config_path,
        format: spec.format,
        ok: true,
        action: 'skip_connected',
        backup_file: null,
      })
      continue
    }

    if (spec.format === 'json') {
      let existingDoc = {}
      if (host.config_exists) {
        try {
          const parsed = JSON.parse(fs.readFileSync(spec.config_path, 'utf8'))
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('JSON 根节点必须是对象')
          }
          existingDoc = parsed
        } catch (err) {
          results.push({
            id,
            display_name: spec.display_name,
            config_path: spec.config_path,
            format: spec.format,
            ok: false,
            action: 'error',
            error: `原 JSON 无法解析，已拒绝覆写：${err.message}`,
          })
          continue
        }
      }
      const nextDoc = structuredClone(existingDoc)
      if (!nextDoc[spec.root_key] || typeof nextDoc[spec.root_key] !== 'object' || Array.isArray(nextDoc[spec.root_key])) {
        nextDoc[spec.root_key] = {}
      }
      nextDoc[spec.root_key].wangchao = cleanServer
      const action = !host.config_exists ? 'create' : (host.already_connected ? 'update' : 'merge')
      let backupFile = null
      if (!dryRun) {
        fs.mkdirSync(path.dirname(spec.config_path), { recursive: true })
        if (host.config_exists) backupFile = backupFileExclusive(spec.config_path)
        atomicJson(spec.config_path, nextDoc)
      }
      results.push({
        id,
        display_name: spec.display_name,
        config_path: spec.config_path,
        format: spec.format,
        ok: true,
        action,
        backup_file: backupFile,
        snippet: JSON.stringify({ [spec.root_key]: { wangchao: cleanServer } }, null, 2),
      })
      continue
    }

    // TOML host (Codex config.toml)
    const block = renderTomlWangchaoBlock(cleanServer)
    const existingText = host.config_exists ? fs.readFileSync(spec.config_path, 'utf8') : ''
    const range = findTomlSectionRange(existingText, 'mcp_servers.wangchao')
    let nextText
    if (range.startLine >= 0) {
      const before = range.lines.slice(0, range.startLine).join('\n').replace(/\s+$/, '')
      const after = range.lines.slice(range.endLine).join('\n').replace(/^\s+/, '')
      nextText = [before, block.trimEnd(), after].filter(Boolean).join('\n\n') + '\n'
    } else if (existingText.trim()) {
      nextText = `${existingText.replace(/\s+$/, '')}\n\n${block}`
    } else {
      nextText = block
    }
    const action = !host.config_exists ? 'create' : (host.already_connected ? 'update' : 'merge')
    let backupFile = null
    if (!dryRun) {
      fs.mkdirSync(path.dirname(spec.config_path), { recursive: true })
      if (host.config_exists) backupFile = backupFileExclusive(spec.config_path)
      atomicWriteText(spec.config_path, nextText)
    }
    results.push({
      id,
      display_name: spec.display_name,
      config_path: spec.config_path,
      format: spec.format,
      ok: true,
      action,
      backup_file: backupFile,
      snippet: block.trimEnd(),
    })
  }

  return {
    ok: true,
    dry_run: Boolean(dryRun),
    protocol: 'wangchao/v1',
    results,
    hosts: discoverMcpHosts({ home, env, platform }),
  }
}
