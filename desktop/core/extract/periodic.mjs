/**
 * Single-invocation scanner for Windows Task Scheduler and manual control.
 * Pure Node 24 ESM port of Python hanlin_service/periodic.py.
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { ServiceError, Vault, requireCondition, stateRead, stateWrite } from '../service/vault.mjs'

const execFileAsync = promisify(execFile)

export const DEFAULT_PERIODIC_INTERVAL_MINUTES = 30
export const PERIODIC_INTERVAL_PRESETS = Object.freeze([5, 15, 30, 60, 120])
export const DEFAULT_WINDOWS_TASK_NAME = 'Hanlin-Service-02A'
const WINDOWS_TASK_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/

const DEFAULT_KEYS = Object.freeze([
  'paused',
  'interval_minutes',
  'consecutive_failures',
  'in_progress',
  'next_due_epoch',
  'last_outcome',
  'last_finished_epoch',
])

function defaultState() {
  return {
    paused: true,
    interval_minutes: DEFAULT_PERIODIC_INTERVAL_MINUTES,
    consecutive_failures: 0,
    in_progress: false,
    next_due_epoch: 0,
    last_outcome: null,
    last_finished_epoch: null,
  }
}

function isSameKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  const keys = Object.keys(obj)
  return keys.length === DEFAULT_KEYS.length && DEFAULT_KEYS.every((k) => Object.hasOwn(obj, k))
}

function validateStateShape(state) {
  requireCondition(
    isSameKeys(state)
      && typeof state.paused === 'boolean'
      && typeof state.in_progress === 'boolean'
      && Number.isInteger(state.consecutive_failures)
      && state.consecutive_failures >= 0 && state.consecutive_failures <= 2
      && Number.isInteger(state.interval_minutes)
      && state.interval_minutes >= 1 && state.interval_minutes <= 1440
      && Number.isInteger(state.next_due_epoch),
    'STATE_INVALID',
    '周期扫描状态格式异常',
  )
}

function loadStateFile(filePath) {
  let exists = false
  try {
    fs.lstatSync(filePath)
    exists = true
  } catch {
    exists = false
  }
  const state = exists ? stateRead(filePath, '周期扫描状态') : defaultState()
  validateStateShape(state)
  return state
}

function epochToIso(epochSec) {
  return Number.isFinite(epochSec) && epochSec > 0
    ? new Date(epochSec * 1000).toISOString()
    : null
}

function presentScheduleState(state, extra = {}) {
  return {
    available: true,
    enabled: !state.paused,
    paused: state.paused,
    intervalMinutes: state.interval_minutes,
    defaultIntervalMinutes: DEFAULT_PERIODIC_INTERVAL_MINUTES,
    presets: [...PERIODIC_INTERVAL_PRESETS],
    consecutiveFailures: state.consecutive_failures,
    circuitOpen: state.consecutive_failures >= 2,
    inProgress: state.in_progress,
    lastOutcome: state.last_outcome,
    lastFinishedAt: epochToIso(state.last_finished_epoch),
    nextDueAt: epochToIso(state.next_due_epoch),
    ...extra,
  }
}

function buildResult(state, outcome, extra = {}) {
  return {
    ...state,
    outcome,
    circuit_open: state.consecutive_failures >= 2,
    ...extra,
  }
}

function runControl(service, filePath, action, intervalMinutes) {
  const state = loadStateFile(filePath)
  if (state.in_progress) {
    state.in_progress = false
    state.last_outcome = 'interrupted'
    state.last_finished_epoch = Math.floor(Date.now() / 1000)
    state.consecutive_failures = Math.min(2, state.consecutive_failures + 1)
    state.next_due_epoch = 0
    stateWrite(filePath, state)
  }
  if (action === 'pause' || action === 'resume') {
    state.paused = action === 'pause'
    if (action === 'resume') {
      state.consecutive_failures = 0
      state.next_due_epoch = 0
      state.interval_minutes = intervalMinutes ?? state.interval_minutes
    }
    stateWrite(filePath, state)
  }
  if (action === 'status' || action === 'pause' || action === 'resume') {
    return buildResult(state, action)
  }
  if (state.consecutive_failures >= 2) {
    return buildResult(state, 'circuit_open')
  }
  const epochNow = Date.now() / 1000
  if (action === 'tick' && state.paused) {
    return buildResult(state, 'paused')
  }
  if (action === 'tick' && epochNow < state.next_due_epoch) {
    return buildResult(state, 'not_due')
  }

  state.in_progress = true
  stateWrite(filePath, state)
  const started = Math.floor(Date.now() / 1000)
  const start = performance.now()
  let metrics = false
  let scan = null
  let error = null
  try {
    const [access, m] = service._access()
    metrics = m
    scan = service._scan(access, {}, { periodic: true })
    if (scan.failed) {
      error = 'SOURCE_UNAVAILABLE'
    }
  } catch (err) {
    if (err instanceof ServiceError) error = err.code
    else if (typeof err?.code === 'string' && err.code.startsWith('ERR_SQLITE')) error = 'DATABASE_ERROR'
    else error = 'IO_ERROR'
  }
  const finished = Math.floor(Date.now() / 1000)
  const outcome = error ? 'failed' : 'ok'
  const failures = error ? state.consecutive_failures + 1 : 0
  const intervalSeconds = 60 * state.interval_minutes
  // Anchor next_due_epoch to scan start minus a small scheduler jitter grace
  // (up to 15s, capped at 1/4 of the interval) so 3-8s scans never push the
  // next exact-interval Task Scheduler trigger into `not_due` alternating skips.
  const jitterGrace = Math.min(15, Math.floor(intervalSeconds / 4))
  state.in_progress = false
  state.last_outcome = outcome
  state.last_finished_epoch = finished
  state.next_due_epoch = started + Math.max(1, intervalSeconds - jitterGrace)
  state.consecutive_failures = failures
  stateWrite(filePath, state)
  if (metrics && typeof service._metric === 'function') {
    service._metric('periodic_scan', start, { scan, failed: Boolean(error) })
  }
  return buildResult(state, outcome, { error, scan })
}

export function control(service, action, intervalMinutes = null) {
  requireCondition(service.project === null, 'ACCESS_DENIED', '周期扫描仅可由本地管理员控制')
  requireCondition(
    intervalMinutes === null || intervalMinutes === undefined
      || (action === 'resume' && Number.isInteger(intervalMinutes) && intervalMinutes >= 1 && intervalMinutes <= 1440),
    'INVALID_ARGUMENT',
    '仅 resume 接受 1 至 1440 分钟的间隔',
  )
  const schedulePath = path.join(service.vault.root, 'schedule.json')
  try {
    return service.vault.withLock(() => runControl(service, schedulePath, action, intervalMinutes), { readonly: false })
  } catch (err) {
    if (err instanceof ServiceError && err.code === 'BUSY' && action === 'tick') {
      return { outcome: 'busy' }
    }
    throw err
  }
}

export function readScheduleState(dataRoot) {
  if (typeof dataRoot !== 'string' || !dataRoot.trim() || !path.isAbsolute(dataRoot.trim())) {
    return presentScheduleState(defaultState(), { available: false })
  }
  const root = path.resolve(dataRoot.trim())
  if (!fs.existsSync(root)) {
    return presentScheduleState(defaultState(), { available: false })
  }
  const schedulePath = path.join(root, 'schedule.json')
  const state = loadStateFile(schedulePath)
  return presentScheduleState(state, { available: true })
}

export function configureScheduleState({ dataRoot, enabled, intervalMinutes } = {}) {
  requireCondition(
    typeof dataRoot === 'string' && dataRoot.trim() && path.isAbsolute(dataRoot.trim()),
    'SCHEDULE_UNAVAILABLE',
    '周期扫描数据目录未配置或无效',
  )
  const root = path.resolve(dataRoot.trim())
  requireCondition(fs.existsSync(root), 'SCHEDULE_UNAVAILABLE', '周期扫描数据目录不存在')
  const hasEnabled = enabled !== undefined
  const hasInterval = intervalMinutes !== undefined
  requireCondition(hasEnabled || hasInterval, 'INVALID_ARGUMENT', '周期扫描更新缺少可写字段')
  if (hasEnabled) {
    requireCondition(typeof enabled === 'boolean', 'INVALID_ARGUMENT', 'enabled 必须为布尔值')
  }
  if (hasInterval) {
    requireCondition(
      Number.isInteger(intervalMinutes) && intervalMinutes >= 1 && intervalMinutes <= 1440,
      'INVALID_ARGUMENT',
      '扫描频率必须为 1 至 1440 之间的整数分钟',
    )
  }
  const schedulePath = path.join(root, 'schedule.json')
  const apply = () => {
    const state = loadStateFile(schedulePath)
    if (hasInterval) state.interval_minutes = intervalMinutes
    if (hasEnabled) state.paused = !enabled
    if (!state.paused) {
      state.consecutive_failures = 0
      state.next_due_epoch = 0
    }
    stateWrite(schedulePath, state)
    return presentScheduleState(state, { available: true })
  }
  if (fs.existsSync(path.join(root, '.service.lock'))) {
    const vault = new Vault(root)
    return vault.withLock(apply, { readonly: false })
  }
  return apply()
}

const SYNC_WINDOWS_TASK_PS = `
$ErrorActionPreference = 'Stop'
$taskName = $env:HANLIN_TASK_NAME
$enabled = $env:HANLIN_ENABLED -eq 'true'
$interval = [int]$env:HANLIN_INTERVAL_MIN
$conhostExe = $env:HANLIN_CONHOST_EXE
$nodeExe = $env:HANLIN_NODE_EXE
$cliPath = $env:HANLIN_CLI_PATH
$dataRoot = $env:HANLIN_DATA_ROOT
$configPath = $env:HANLIN_CONFIG_PATH
$workDir = $env:HANLIN_WORKDIR

$argLine = '--headless "' + $nodeExe + '" --no-warnings=ExperimentalWarning "' + $cliPath + '" --data-root "' + $dataRoot + '" --config "' + $configPath + '" schedule tick'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue

if (-not $task) {
  if (-not $enabled) {
    [PSCustomObject]@{ synced = $true; exists = $false; taskName = $taskName; state = 'Absent'; intervalMinutes = $interval } | ConvertTo-Json -Compress
    exit 0
  }
  $action = New-ScheduledTaskAction -Execute $conhostExe -Argument $argLine -WorkingDirectory $workDir
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes $interval)
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew
  $principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive
  Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description ("Hanlin Service Node | " + $cliPath + " | " + $dataRoot) | Out-Null
} else {
  $action = New-ScheduledTaskAction -Execute $conhostExe -Argument $argLine -WorkingDirectory $workDir
  $trigger = if ($task.Triggers -and $task.Triggers.Count -gt 0) { $task.Triggers[0] } else { New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes $interval) }
  $trigger.StartBoundary = (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
  if ($trigger.Repetition) {
    $trigger.Repetition.Interval = "PT" + $interval + "M"
  }
  Set-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger | Out-Null
  if ($enabled) {
    Enable-ScheduledTask -TaskName $taskName | Out-Null
  } else {
    Disable-ScheduledTask -TaskName $taskName | Out-Null
  }
}

$after = Get-ScheduledTask -TaskName $taskName
$info = Get-ScheduledTaskInfo -TaskName $taskName
[PSCustomObject]@{
  synced = $true
  exists = $true
  taskName = $taskName
  state = $after.State.ToString()
  intervalMinutes = $interval
  nextRunTime = if ($info.NextRunTime -and $info.NextRunTime.Year -gt 2000) { $info.NextRunTime.ToString('o') } else { $null }
} | ConvertTo-Json -Compress
`.trim()

export async function syncWindowsScheduledTask({
  taskName = DEFAULT_WINDOWS_TASK_NAME,
  enabled,
  intervalMinutes,
  nodePath,
  cliPath,
  dataRoot,
  configPath,
  workDir,
  platform = process.platform,
} = {}) {
  if (platform !== 'win32') {
    return { synced: false, supported: false, reason: 'NON_WINDOWS' }
  }
  const cleanName = typeof taskName === 'string' && taskName.trim() ? taskName.trim() : DEFAULT_WINDOWS_TASK_NAME
  requireCondition(WINDOWS_TASK_NAME_RE.test(cleanName), 'INVALID_TASK_NAME', '计划任务名称无效')
  requireCondition(typeof enabled === 'boolean', 'INVALID_ARGUMENT', 'enabled 必须为布尔值')
  requireCondition(
    Number.isInteger(intervalMinutes) && intervalMinutes >= 1 && intervalMinutes <= 1440,
    'INVALID_ARGUMENT',
    '扫描频率必须为 1 至 1440 之间的整数分钟',
  )
  const resolvedNode = typeof nodePath === 'string' && nodePath.trim() ? path.resolve(nodePath.trim()) : process.execPath
  const resolvedCli = path.resolve(String(cliPath || ''))
  const resolvedDataRoot = path.resolve(String(dataRoot || ''))
  const resolvedConfig = path.resolve(String(configPath || ''))
  const resolvedWorkDir = path.resolve(String(workDir || path.dirname(path.dirname(resolvedCli))))
  const systemRoot = process.env.SystemRoot || 'C:\\WINDOWS'
  const conhostExe = path.join(systemRoot, 'system32', 'conhost.exe')
  const encoded = Buffer.from(SYNC_WINDOWS_TASK_PS, 'utf16le').toString('base64')
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    {
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 256 * 1024,
      env: {
        ...process.env,
        HANLIN_TASK_NAME: cleanName,
        HANLIN_ENABLED: enabled ? 'true' : 'false',
        HANLIN_INTERVAL_MIN: String(intervalMinutes),
        HANLIN_CONHOST_EXE: conhostExe,
        HANLIN_NODE_EXE: resolvedNode,
        HANLIN_CLI_PATH: resolvedCli,
        HANLIN_DATA_ROOT: resolvedDataRoot,
        HANLIN_CONFIG_PATH: resolvedConfig,
        HANLIN_WORKDIR: resolvedWorkDir,
      },
    },
  )
  const text = String(stdout || '').trim()
  const parsed = text ? JSON.parse(text) : { synced: true, taskName: cleanName }
  return { supported: true, silentMode: 'conhost-headless', ...parsed }
}
