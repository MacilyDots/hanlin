#!/usr/bin/env node
/**
 * Unified Hanlin Node 24 CLI entry point (replaces Python hanlin_service/cli.py).
 * Zero 3rd-party dependencies. Always run with --no-warnings=ExperimentalWarning
 * for 0-byte stderr hygiene.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Service, ServiceError, VERSION, FIELDS } from '../core/service/service.mjs'
import { ARGUMENT_SCHEMAS, TOOL_SPECS, validArgument } from '../core/service/mcp.mjs'
import * as extractSync from '../core/extract/extract-sync.mjs'
import { control as scheduleControl } from '../core/extract/periodic.mjs'

function cliError(code, message) {
  return { error: { code, message } }
}

function fail(code, message, exitCode = 1) {
  process.stderr.write(`${JSON.stringify(cliError(code, message))}\n`)
  process.exitCode = exitCode
}

function takeOpt(args, idx, name) {
  const val = args[idx + 1]
  if (val === undefined) {
    throw new ServiceError('INVALID_ARGUMENT', `缺少参数值：${name}`)
  }
  return val
}

function parseAbsPath(value, label) {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value)) {
    throw new ServiceError('INVALID_ARGUMENT', `${label} 必须是绝对路径`)
  }
  return path.resolve(value)
}

function parseIntOpt(value, label) {
  if (!/^-?\d+$/.test(String(value))) {
    throw new ServiceError('INVALID_ARGUMENT', `${label} 必须是整数`)
  }
  return Number.parseInt(String(value), 10)
}

function parseFloatOpt(value, label) {
  const n = Number(value)
  if (!Number.isFinite(n)) {
    throw new ServiceError('INVALID_ARGUMENT', `${label} 必须是数字`)
  }
  return n
}

function normalizeCmd(cmd) {
  return String(cmd || '').replace(/-/g, '_')
}

function parseGlobalArgs(argv) {
  const opts = {
    dataRoot: null,
    config: null,
    project: null,
    profile: null,
    profiles: null,
    memoryDir: null,
    version: false,
    help: false,
  }
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]
    if (arg === '--version') { opts.version = true; i += 1 }
    else if (arg === '--help' || arg === '-h') { opts.help = true; i += 1 }
    else if (arg === '--data-root') { opts.dataRoot = parseAbsPath(takeOpt(argv, i, arg), arg); i += 2 }
    else if (arg === '--config') { opts.config = parseAbsPath(takeOpt(argv, i, arg), arg); i += 2 }
    else if (arg === '--project') { opts.project = takeOpt(argv, i, arg); i += 2 }
    else if (arg === '--profile') { opts.profile = takeOpt(argv, i, arg); i += 2 }
    else if (arg === '--profiles') { opts.profiles = parseAbsPath(takeOpt(argv, i, arg), arg); i += 2 }
    else if (arg === '--memory-dir') { opts.memoryDir = parseAbsPath(takeOpt(argv, i, arg), arg); i += 2 }
    else if (arg.startsWith('--')) {
      throw new ServiceError('INVALID_ARGUMENT', `未知全局参数：${arg}`)
    } else {
      break
    }
  }
  return { opts, rest: argv.slice(i) }
}

function parseExtractSyncArgs(rest) {
  const action = rest[0]
  if (action !== 'preview' && action !== 'run') {
    throw new ServiceError('INVALID_ARGUMENT', 'extract-sync 仅支持 preview 或 run')
  }
  const args = rest.slice(1)
  if (action === 'preview') {
    const out = {
      action: 'preview',
      memoryPaths: [],
      output: null,
      providers: null,
      routeMode: null,
      recoveryPlan: null,
      splitWindows: [],
      skipLowUserSignal: false,
      catalogFile: null,
      gatewayUrl: null,
      governanceDb: null,
    }
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]
      if (a === '--memory') { out.memoryPaths.push(parseAbsPath(takeOpt(args, i, a), a)); i += 1 }
      else if (a === '--output') { out.output = parseAbsPath(takeOpt(args, i, a), a); i += 1 }
      else if (a === '--provider') {
        const p = takeOpt(args, i, a)
        if (!extractSync.ALLOWED_PROVIDERS.includes(p)) {
          throw new ServiceError('INVALID_ARGUMENT', `未知或未授权来源：${p}`)
        }
        if (!out.providers) out.providers = []
        out.providers.push(p)
        i += 1
      } else if (a === '--route-mode') {
        const m = takeOpt(args, i, a)
        if (!extractSync.ROUTE_MODES.includes(m)) {
          throw new ServiceError('INVALID_ARGUMENT', `无效 route-mode：${m}`)
        }
        out.routeMode = m
        i += 1
      } else if (a === '--recovery-plan') { out.recoveryPlan = takeOpt(args, i, a); i += 1 }
      else if (a === '--split-window') { out.splitWindows.push(takeOpt(args, i, a)); i += 1 }
      else if (a === '--skip-low-user-signal') { out.skipLowUserSignal = true }
      else if (a === '--catalog-file') { out.catalogFile = parseAbsPath(takeOpt(args, i, a), a); i += 1 }
      else if (a === '--gateway-url') { out.gatewayUrl = takeOpt(args, i, a); i += 1 }
      else if (a === '--governance-db') { out.governanceDb = parseAbsPath(takeOpt(args, i, a), a); i += 1 }
      else {
        throw new ServiceError('INVALID_ARGUMENT', `未知参数：${a}`)
      }
    }
    return out
  }

  const out = {
    action: 'run',
    planId: null,
    confirm: false,
    maxUsd: null,
    maxWindows: null,
    maxConsecutiveFailures: 5,
    skipWindows: [],
    initialFailureStreak: 0,
    libraryRoot: null,
    governanceDb: null,
    proposalQueueDir: null,
    targetProject: null,
    skipLowUserSignal: false,
    gatewayUrl: null,
  }
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]
    if (a === '--plan') { out.planId = takeOpt(args, i, a); i += 1 }
    else if (a === '--confirm') { out.confirm = true }
    else if (a === '--max-usd') { out.maxUsd = parseFloatOpt(takeOpt(args, i, a), a); i += 1 }
    else if (a === '--max-windows') { out.maxWindows = parseIntOpt(takeOpt(args, i, a), a); i += 1 }
    else if (a === '--max-consecutive-failures') { out.maxConsecutiveFailures = parseIntOpt(takeOpt(args, i, a), a); i += 1 }
    else if (a === '--skip-window') { out.skipWindows.push(takeOpt(args, i, a)); i += 1 }
    else if (a === '--initial-failure-streak') { out.initialFailureStreak = parseIntOpt(takeOpt(args, i, a), a); i += 1 }
    else if (a === '--library-root') { out.libraryRoot = parseAbsPath(takeOpt(args, i, a), a); i += 1 }
    else if (a === '--governance-db') { out.governanceDb = parseAbsPath(takeOpt(args, i, a), a); i += 1 }
    else if (a === '--proposal-queue-dir') { out.proposalQueueDir = parseAbsPath(takeOpt(args, i, a), a); i += 1 }
    else if (a === '--target-project') { out.targetProject = takeOpt(args, i, a); i += 1 }
    else if (a === '--skip-low-user-signal') { out.skipLowUserSignal = true }
    else if (a === '--gateway-url') { out.gatewayUrl = takeOpt(args, i, a); i += 1 }
    else {
      throw new ServiceError('INVALID_ARGUMENT', `未知参数：${a}`)
    }
  }
  if (!out.planId) throw new ServiceError('INVALID_ARGUMENT', 'extract-sync run 缺少 --plan')
  return out
}

function parseScheduleArgs(rest) {
  const action = rest[0]
  if (!['status', 'once', 'tick', 'pause', 'resume'].includes(action)) {
    throw new ServiceError('INVALID_ARGUMENT', 'schedule 仅支持 status/once/tick/pause/resume')
  }
  let intervalMinutes = null
  for (let i = 1; i < rest.length; i += 1) {
    const a = rest[i]
    if (a === '--interval-minutes') {
      intervalMinutes = parseIntOpt(takeOpt(rest, i, a), a)
      i += 1
    } else {
      throw new ServiceError('INVALID_ARGUMENT', `未知参数：${a}`)
    }
  }
  return { action, intervalMinutes }
}

function parseServiceToolArgs(op, rest) {
  const spec = FIELDS[op]
  if (!spec) throw new ServiceError('INVALID_ARGUMENT', `未知命令：${op}`)
  const params = {}
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i]
    if (!flag.startsWith('--')) throw new ServiceError('INVALID_ARGUMENT', `未知位置参数：${flag}`)
    const key = flag.slice(2).replace(/-/g, '_')
    const schema = ARGUMENT_SCHEMAS[key]
    const rawVal = takeOpt(rest, i, flag)
    i += 1
    if (schema?.type === 'integer') {
      params[key] = parseIntOpt(rawVal, flag)
    } else if (schema?.type === 'boolean') {
      if (rawVal === 'true') params[key] = true
      else if (rawVal === 'false') params[key] = false
      else throw new ServiceError('INVALID_ARGUMENT', `${flag} 必须是 true 或 false`)
    } else {
      params[key] = rawVal
    }
    if (schema && !validArgument(key, params[key])) {
      throw new ServiceError('INVALID_ARGUMENT', `参数值无效：${flag}`)
    }
  }
  if (op === 'revoke' && !params.source_id && !params.conversation_id) {
    throw new ServiceError('INVALID_ARGUMENT', 'revoke 需要 --source-id 或 --conversation-id')
  }
  return params
}

export async function runCli(argv = process.argv.slice(2)) {
  try {
    const { opts, rest } = parseGlobalArgs(argv)
    if (opts.version) {
      process.stdout.write(`hanlin-cli ${VERSION}\n`)
      return 0
    }
    if (opts.help || rest.length === 0) {
      process.stdout.write(
        '用法: node --no-warnings=ExperimentalWarning bin/hanlin-cli.mjs --data-root <绝对路径> --config <绝对路径> [--project <id>] [--profile <name>] <command>\n'
        + '命令: init | doctor | status | scan | rebuild-index | backup | restore | revoke | schedule | extract-sync <preview|run> | '
        + `${Object.keys(TOOL_SPECS).map((k) => k.replace(/_/g, '-')).join(' | ')}\n`,
      )
      return opts.help ? 0 : 2
    }
    if (!opts.dataRoot || !opts.config) {
      throw new ServiceError('INVALID_ARGUMENT', '必须提供 --data-root 与 --config 绝对路径')
    }
    const rawCmd = rest[0]
    const cmd = normalizeCmd(rawCmd)
    const cmdArgs = rest.slice(1)

    const isExtractRun = cmd === 'extract_sync' && cmdArgs[0] === 'run'
    const service = new Service(opts.dataRoot, opts.config, opts.project, {
      profile: opts.profile,
      profilesPath: opts.profiles,
      memoryDirOverride: opts.memoryDir,
      cacheScanGrants: isExtractRun,
    })

    if (cmd === 'extract_sync') {
      const syncOpts = parseExtractSyncArgs(cmdArgs)
      if (syncOpts.action === 'preview') {
        const routeMode = syncOpts.routeMode || extractSync.configuredRouteModeForService(service)
        const catalog = syncOpts.catalogFile
          ? JSON.parse(fs.readFileSync(syncOpts.catalogFile, 'utf8'))
          : null
        const result = await extractSync.preview(service, {
          memoryPaths: syncOpts.memoryPaths,
          output: syncOpts.output,
          providers: syncOpts.providers,
          routeMode,
          recoveryPlan: syncOpts.recoveryPlan,
          splitWindows: syncOpts.splitWindows,
          skipLowUserSignal: syncOpts.skipLowUserSignal,
          catalog,
          ...(syncOpts.gatewayUrl ? { gatewayUrl: syncOpts.gatewayUrl } : {}),
        })
        process.stdout.write(`${JSON.stringify(result)}\n`)
        return 0
      }

      const result = await extractSync.run(service, {
        planId: syncOpts.planId,
        confirm: syncOpts.confirm,
        maxUsd: syncOpts.maxUsd,
        maxWindows: syncOpts.maxWindows,
        libraryRoot: syncOpts.libraryRoot,
        governanceDbPath: syncOpts.governanceDb,
        proposalQueueDir: syncOpts.proposalQueueDir,
        targetProjectId: syncOpts.targetProject,
        maxConsecutiveFailures: syncOpts.maxConsecutiveFailures,
        skipWindows: syncOpts.skipWindows,
        initialFailureStreak: syncOpts.initialFailureStreak,
        skipLowUserSignal: syncOpts.skipLowUserSignal,
        ...(syncOpts.gatewayUrl ? { gatewayUrl: syncOpts.gatewayUrl } : {}),
        onProgress: (ev) => {
          process.stderr.write(`${JSON.stringify(ev)}\n`)
        },
      })
      process.stdout.write(`${JSON.stringify(result)}\n`)
      return result.status === 'failed' ? 1 : 0
    }

    if (cmd === 'schedule') {
      const sched = parseScheduleArgs(cmdArgs)
      const result = scheduleControl(service, sched.action, sched.intervalMinutes)
      process.stdout.write(`${JSON.stringify(result)}\n`)
      return result.outcome === 'failed' ? 1 : 0
    }

    const params = parseServiceToolArgs(cmd, cmdArgs)
    const result = service.call(cmd, params)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (cmd === 'scan' && result.failed > 0) return 1
    return 0
  } catch (err) {
    if (err instanceof ServiceError) {
      fail(err.code, err.message, err.code === 'INVALID_ARGUMENT' ? 2 : 1)
      return process.exitCode
    }
    fail('INTERNAL_ERROR', String(err?.message ?? err), 1)
    return 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().then((code) => {
    if (typeof code === 'number' && code !== 0) process.exitCode = code
  })
}
