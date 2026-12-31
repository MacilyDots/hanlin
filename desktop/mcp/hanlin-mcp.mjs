#!/usr/bin/env node
/**
 * Unified 13/14-tool Hanlin stdio MCP server entry point (Node 24 pure ESM, 0 3rd-party deps).
 * Supports named --profile governance (codex / antigravity / wangchao / readonly-audit / custom)
 * and exact contract parity with Python hanlin_service MCP.
 *
 * Launch with: node --no-warnings=ExperimentalWarning mcp/hanlin-mcp.mjs --profile <name> --data-root <abs> --config <abs>
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serveStdio, serviceError, jsonText } from '../core/service/mcp.mjs'
import { Service, ServiceError, VERSION } from '../core/service/service.mjs'

function parseArgs(argv) {
  const opts = {
    dataRoot: null,
    config: null,
    project: null,
    profile: null,
    profiles: null,
    memoryDir: null,
    readOnly: false,
    allowPropose: false,
    allowRefresh: false,
    version: false,
    help: false,
  }
  const valueFlags = new Map([
    ['--data-root', 'dataRoot'],
    ['--config', 'config'],
    ['--project', 'project'],
    ['--profile', 'profile'],
    ['--profiles', 'profiles'],
    ['--memory-dir', 'memoryDir'],
  ])
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]
    if (raw === 'mcp') continue // tolerate optional subcommand for drop-in CLI compatibility
    if (raw === '--read-only') {
      opts.readOnly = true
      continue
    }
    if (raw === '--allow-propose') {
      opts.allowPropose = true
      continue
    }
    if (raw === '--allow-refresh') {
      opts.allowRefresh = true
      continue
    }
    if (raw === '--version') {
      opts.version = true
      continue
    }
    if (raw === '--help' || raw === '-h') {
      opts.help = true
      continue
    }
    let flag = raw
    let val = null
    const eq = raw.indexOf('=')
    if (eq !== -1) {
      flag = raw.slice(0, eq)
      val = raw.slice(eq + 1)
    }
    if (valueFlags.has(flag)) {
      if (val === null) {
        if (i + 1 >= argv.length) {
          throw new ServiceError('INVALID_ARGUMENT', `missing value for ${flag}`)
        }
        i += 1
        val = argv[i]
      }
      opts[valueFlags.get(flag)] = val
      continue
    }
    throw new ServiceError('INVALID_ARGUMENT', `unknown argument: ${raw}`)
  }
  return opts
}

export async function runCli(argv = process.argv.slice(2), { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const opts = parseArgs(argv)
    if (opts.version) {
      stdout.write(`hanlin-mcp ${VERSION}\n`)
      return 0
    }
    if (opts.help) {
      stdout.write(
        'Usage: node --no-warnings=ExperimentalWarning mcp/hanlin-mcp.mjs ' +
        '--data-root <abs-path> --config <abs-path> [--profile <name>] [--profiles <abs-path>] ' +
        '[--project <id>] [--memory-dir <abs-path>] [--read-only] [--allow-propose] [--allow-refresh]\n',
      )
      return 0
    }
    if (!opts.dataRoot || !path.isAbsolute(opts.dataRoot)) {
      throw new ServiceError('INVALID_ARGUMENT', '--data-root must be an absolute path')
    }
    if (!opts.config || !path.isAbsolute(opts.config)) {
      throw new ServiceError('INVALID_ARGUMENT', '--config must be an absolute path')
    }
    if (opts.readOnly && opts.allowRefresh) {
      throw new ServiceError('INVALID_ARGUMENT', '--read-only and --allow-refresh are mutually exclusive')
    }
    if (opts.profiles && !path.isAbsolute(opts.profiles)) {
      throw new ServiceError('INVALID_ARGUMENT', '--profiles must be an absolute path')
    }
    if (opts.memoryDir && !path.isAbsolute(opts.memoryDir)) {
      throw new ServiceError('INVALID_ARGUMENT', '--memory-dir must be an absolute path')
    }

    const legacyReadOnly = !opts.profile && opts.readOnly
    const service = new Service(opts.dataRoot, opts.config, opts.project, {
      requireStrict: legacyReadOnly,
      profile: opts.profile,
      profilesPath: opts.profiles,
      readOnly: opts.readOnly,
      memoryDirOverride: opts.memoryDir,
    })

    // Profile governs defaults; --read-only always tightens, never loosens a profile.
    const profile = service.profile
    const effectiveReadOnly = Boolean((profile ? profile.read_only : false) || opts.readOnly)
    const effectiveAllowPropose = profile
      ? (profile.allow_propose && !opts.readOnly) || (profile.allow_propose && opts.allowPropose)
      : Boolean(opts.allowPropose)
    const effectiveAllowRefresh = profile
      ? Boolean(profile.allow_refresh && !effectiveReadOnly)
      : Boolean(opts.allowRefresh && !effectiveReadOnly)

    await serveStdio(service, stdin, stdout, {
      readOnly: effectiveReadOnly,
      allowPropose: effectiveAllowPropose,
      allowRefresh: effectiveAllowRefresh,
      responseMode: profile ? profile.response_mode : null,
    })
    return 0
  } catch (err) {
    if (err instanceof ServiceError) {
      stderr.write(`${jsonText(serviceError(err.code, err.message))}\n`)
      return err.code === 'INVALID_ARGUMENT' ? 2 : 1
    }
    stderr.write(`${jsonText(serviceError('INTERNAL_ERROR', 'Internal service error.'))}\n`)
    return 1
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isMain) {
  runCli().then((code) => {
    process.exitCode = code
  })
}
