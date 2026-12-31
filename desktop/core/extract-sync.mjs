// 0.4.5 candidate bridge to the local hanlin-service extract-sync CLI.
// No network is used here; preview is always $0 and run is only reachable
// after an explicit confirm from the second UI step.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { acquireWriterLock } from './file-lock.mjs'
import { RUNTIME_DEFAULTS } from './runtime-config.mjs'

const DEFAULT_CLI_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'hanlin-cli.mjs')
export const EXTRACT_PROVIDERS = Object.freeze(['dsh', 'antigravity', 'codex', 'chatgpt_official', 'chatgpt_incremental'])

function killProcessTree(child) {
  if (!child) return
  const pid = child.pid
  let killed = false
  if (process.platform === 'win32' && Number.isSafeInteger(pid) && pid > 0) {
    try {
      const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      })
      if (!res.error && res.status === 0) killed = true
    } catch {}
  }
  if (!killed) {
    try { child.kill('SIGKILL') } catch {
      try { child.kill() } catch {}
    }
  }
}

/**
 * Scan and remove orphaned staging directories left behind by crashed/killed extract runs.
 * Active staging directories (in `skipPaths`) and fresh directories younger than `maxAgeMs` are kept.
 */
export function cleanupOrphanStagingDirs({
  tmpRoot = os.tmpdir(),
  prefix = RUNTIME_DEFAULTS.extractStagingPrefix,
  maxAgeMs = RUNTIME_DEFAULTS.extractStagingMaxAgeMs,
  now = Date.now,
  fsImpl = fs,
  skipPaths = null,
} = {}) {
  const skipped = new Set([...(skipPaths || [])].map((p) => path.resolve(String(p)).toLowerCase()))
  const report = { scanned: 0, removed: [], kept: 0, errors: [] }
  let entries
  try {
    entries = fsImpl.readdirSync(tmpRoot, { withFileTypes: true })
  } catch {
    return report
  }
  const cutoff = now() - Math.max(0, Number(maxAgeMs) || 0)
  for (const dirent of entries) {
    if (!dirent.name.startsWith(prefix)) continue
    const full = path.join(tmpRoot, dirent.name)
    report.scanned += 1
    if (skipped.has(path.resolve(full).toLowerCase())) {
      report.kept += 1
      continue
    }
    try {
      const st = fsImpl.lstatSync(full)
      if (!st.isDirectory() || st.isSymbolicLink()) {
        report.kept += 1
        continue
      }
      if (st.mtimeMs > cutoff) {
        report.kept += 1
        continue
      }
      fsImpl.rmSync(full, { recursive: true, force: true })
      report.removed.push(full)
    } catch (err) {
      report.errors.push({ path: full, message: String(err?.message ?? err) })
    }
  }
  return report
}

function unavailable(error, code = 'EXTRACT_SYNC_UNAVAILABLE') {
  return Object.assign(new Error(error), { code })
}

export function resolveExtractSync(config) {
  const raw = config?.extractSync
  if (!raw || raw.enabled !== true) throw unavailable('扫描 Agent 对话服务未配置，原有翰林院功能不受影响')
  const keys = ['dataRoot', 'config', 'libraryRoot', 'project']
  for (const key of keys) if (typeof raw[key] !== 'string' || !raw[key].trim()) throw unavailable(`扫描服务配置缺少 ${key}`)
  const entry = typeof raw.entry === 'string' && raw.entry.trim() ? raw.entry.trim() : DEFAULT_CLI_ENTRY
  for (const [key, value] of [['entry', entry], ['dataRoot', raw.dataRoot], ['config', raw.config], ['libraryRoot', raw.libraryRoot]]) {
    if (!path.isAbsolute(value)) throw unavailable(`扫描服务 ${key} 必须是绝对路径`)
    if (!fs.existsSync(value)) throw unavailable(`扫描服务 ${key} 不存在`)
  }
  if (!fs.statSync(entry).isFile() || !fs.statSync(raw.config).isFile() || !fs.statSync(raw.dataRoot).isDirectory() || !fs.statSync(raw.libraryRoot).isDirectory()) {
    throw unavailable('扫描服务入口、配置、数据根或目标库不可用')
  }
  if (!/^[a-z0-9](?:[a-z0-9_]|-){0,63}$/.test(raw.project)) throw unavailable('扫描服务 project 无效')
  const library = fs.realpathSync.native(raw.libraryRoot)
  if (path.basename(raw.libraryRoot).toLowerCase() === 'hanlin-data') throw unavailable('libraryRoot 应为包含 hanlin-data 的目标库根')
  const nodeBin = typeof raw.node === 'string' && raw.node.trim() ? raw.node.trim() : process.execPath
  return {
    node: nodeBin,
    entry,
    dataRoot: raw.dataRoot,
    config: raw.config,
    project: raw.project,
    libraryRoot: library,
    targetProject: typeof raw.targetProject === 'string' && raw.targetProject.trim() ? raw.targetProject.trim() : null,
    skipLowUserSignal: raw.skipLowUserSignal === true,
    gatewayUrl: typeof raw.gatewayUrl === 'string' && raw.gatewayUrl.trim() ? raw.gatewayUrl.trim() : null,
    governanceDb: typeof raw.governanceDb === 'string' && raw.governanceDb.trim() ? raw.governanceDb.trim() : null,
    timeoutPreviewMs: Number.isSafeInteger(raw.timeoutPreviewMs) && raw.timeoutPreviewMs >= 1000 ? raw.timeoutPreviewMs : RUNTIME_DEFAULTS.extractPreviewTimeoutMs,
    timeoutRunMs: Number.isSafeInteger(raw.timeoutRunMs) && raw.timeoutRunMs >= 1000 ? raw.timeoutRunMs : RUNTIME_DEFAULTS.extractRunTimeoutMs,
  }
}

function positiveNumber(value, label, integer = false) {
  if (value === undefined || value === null || value === '') return undefined
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0 || (integer && !Number.isSafeInteger(number))) {
    throw unavailable(`${label} 必须为正${integer ? '整数' : '数'}`, 'INVALID_ARGUMENT')
  }
  return number
}

export function normalizePreviewRequest(body = {}) {
  let providers
  if (Array.isArray(body.providers) && body.providers.length) {
    providers = [...new Set(body.providers)]
    if (providers.some((name) => !EXTRACT_PROVIDERS.includes(name))) throw unavailable('选择了未授权来源；Dot 不进入自动提炼', 'INVALID_ARGUMENT')
  }
  return {
    providers,
    maxUsd: positiveNumber(body.maxUsd, '最大费用'),
    maxWindows: positiveNumber(body.maxWindows, '最大窗口数', true),
    skipLowUserSignal: body.skipLowUserSignal === true,
  }
}

export function buildPreviewArgs(options, body = {}) {
  const request = normalizePreviewRequest(body)
  const args = ['--no-warnings=ExperimentalWarning', options.entry, '--data-root', options.dataRoot, '--config', options.config,
    '--project', options.project, 'extract-sync', 'preview']
  for (const provider of request.providers ?? []) args.push('--provider', provider)
  if (request.skipLowUserSignal || options.skipLowUserSignal) args.push('--skip-low-user-signal')
  if (options.gatewayUrl) args.push('--gateway-url', options.gatewayUrl)
  return { args, request }
}

export function buildRunArgs(options, body = {}, stagingRoot, { governanceDb = null, proposalQueueDir = null, targetProjectId = null } = {}) {
  if (body?.confirm !== true) throw unavailable('必须先查看免费预估并显式确认提炼', 'CONFIRMATION_REQUIRED')
  if (typeof body.planId !== 'string' || !/^plan-[a-f0-9]{32}$/.test(body.planId)) throw unavailable('plan_id 无效', 'INVALID_ARGUMENT')
  const maxUsd = positiveNumber(body.maxUsd, '最大费用')
  const maxWindows = positiveNumber(body.maxWindows, '最大窗口数', true)
  const args = ['--no-warnings=ExperimentalWarning', options.entry, '--data-root', options.dataRoot, '--config', options.config,
    '--project', options.project, 'extract-sync', 'run', '--plan', body.planId, '--confirm', '--library-root', stagingRoot]
  if (maxUsd !== undefined) args.push('--max-usd', String(maxUsd))
  if (maxWindows !== undefined) args.push('--max-windows', String(maxWindows))
  if (body.skipLowUserSignal === true || options.skipLowUserSignal) args.push('--skip-low-user-signal')
  if (options.gatewayUrl) args.push('--gateway-url', options.gatewayUrl)
  const govDb = governanceDb ?? options.governanceDb
  if (govDb) args.push('--governance-db', govDb)
  if (proposalQueueDir) args.push('--proposal-queue-dir', proposalQueueDir)
  const targetProject = typeof targetProjectId === 'string' && targetProjectId.trim()
    ? targetProjectId.trim()
    : (typeof options.targetProject === 'string' && options.targetProject.trim() ? options.targetProject.trim() : null)
  if (targetProject) args.push('--target-project', targetProject)
  return args
}

/**
 * 解析服务端 stderr 的脱敏进度行。只接受固定事件与白名单字段；
 * 非 JSON 日志、任意正文/路径/密钥均被忽略，返回 null。
 */
export function parseProgressLine(line) {
  if (typeof line !== 'string') return null
  const text = line.trim()
  if (!text.startsWith('{')) return null
  let parsed
  try { parsed = JSON.parse(text) } catch { return null }
  if (!parsed || parsed.event !== 'window_progress') return null
  const { completed, total, window_id: windowId, status } = parsed
  if (!Number.isSafeInteger(completed) || completed < 0) return null
  if (!Number.isSafeInteger(total) || total < 0) return null
  if (typeof windowId !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(windowId)) return null
  if (typeof status !== 'string' || !/^[a-z][a-z_]{0,39}$/.test(status)) return null
  return { event: 'window_progress', completed, total, window_id: windowId, status }
}

function sanitizeErrorText(value, { redactPaths = false, maxLen = 220 } = {}) {
  if (typeof value !== 'string') return ''
  let text = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (!text) return ''
  text = text.replace(/\b(?:Bearer\s+\S+|sk-[A-Za-z0-9_-]{8,})/gi, '[已脱敏]')
  if (redactPaths) {
    text = text.replace(/[A-Za-z]:\\[^\s"'`<>|]+/g, '[本地路径]')
  }
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}

export function extractStderrDetail(stderrText) {
  const errorLines = String(stderrText ?? '')
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse()
  for (const line of errorLines) {
    try {
      const parsed = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const nested = parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
        ? parsed.error
        : null
      const candidates = [
        nested?.message,
        parsed.message,
        typeof parsed.error === 'string' ? parsed.error : null,
        nested?.code,
        parsed.code,
      ]
      for (const candidate of candidates) {
        const clean = sanitizeErrorText(candidate)
        if (clean) return clean
      }
    } catch {}
  }
  for (const line of errorLines) {
    if (line.startsWith('{') || line.startsWith('}') || /^Traceback\b/i.test(line) || /^File\s+"/i.test(line)) continue
    const clean = sanitizeErrorText(line, { redactPaths: true })
    if (clean) return clean
  }
  return ''
}

export function runCommand(command, args, { timeoutMs = RUNTIME_DEFAULTS.extractPreviewTimeoutMs, cwd, env, spawnImpl = spawn, maxBytes = 64 * 1024 * 1024, signal, onProgress } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(unavailable('已取消免费预估', 'EXTRACT_SYNC_CANCELLED')); return }
    let child
    try { child = spawnImpl(command, args, { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) } catch (e) { reject(unavailable(String(e?.message ?? e))); return }
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let progressBuffer = Buffer.alloc(0)
    let settled = false
    let timer
    let onAbort
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      if (error) reject(error); else resolve(value)
    }
    const append = (buffer, chunk) => Buffer.concat([buffer, Buffer.from(chunk)]).subarray(-maxBytes)
    const emitProgress = (line) => {
      if (typeof onProgress !== 'function') return
      const parsed = parseProgressLine(line)
      if (!parsed) return
      try { onProgress(parsed) } catch {}
    }
    const drainProgress = (final = false) => {
      let idx
      while ((idx = progressBuffer.indexOf(0x0a)) >= 0) {
        const line = progressBuffer.subarray(0, idx).toString('utf8').trim()
        progressBuffer = progressBuffer.subarray(idx + 1)
        emitProgress(line)
      }
      if (progressBuffer.length > 64 * 1024) progressBuffer = progressBuffer.subarray(-64 * 1024)
      if (final && progressBuffer.length) {
        emitProgress(progressBuffer.toString('utf8').trim())
        progressBuffer = Buffer.alloc(0)
      }
    }
    child.stdout?.on('data', (chunk) => { stdout = append(stdout, chunk) })
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk)
      progressBuffer = Buffer.concat([progressBuffer, Buffer.from(chunk)])
      drainProgress()
    })
    child.on('error', (e) => finish(unavailable(`无法启动扫描服务：${String(e?.message ?? e)}`)))
    child.on('close', (code, signal) => {
      drainProgress(true)
      if (signal) { finish(unavailable(`扫描服务被终止：${signal}`, 'EXTRACT_SYNC_CANCELLED')); return }
      if (code !== 0) {
        const detail = extractStderrDetail(stderr.toString('utf8'))
        finish(unavailable(`扫描服务返回失败${detail ? `：${detail}` : ''}`))
        return
      }
      try { finish(null, JSON.parse(stdout.toString('utf8').trim().split('\n').at(-1))) }
      catch { finish(unavailable('扫描服务返回了无法解析的响应')) }
    })
    timer = setTimeout(() => { killProcessTree(child); finish(unavailable('扫描服务超时，未执行确认提炼或未确认完成', 'EXTRACT_SYNC_TIMEOUT')) }, timeoutMs)
    onAbort = () => { killProcessTree(child); finish(unavailable('已取消免费预估', 'EXTRACT_SYNC_CANCELLED')) }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

export async function preview(options, body = {}, deps = {}) {
  const { args, request } = buildPreviewArgs(options, body)
  const result = await runCommand(options.node ?? process.execPath, args, { cwd: options.libraryRoot, env: deps.env ?? process.env, timeoutMs: options.timeoutPreviewMs, spawnImpl: deps.spawnImpl, signal: deps.signal })
  return { result, request }
}

export function summarizePreview(result) {
  const counts = {}
  for (const [provider, value] of Object.entries(result?.discovery?.authorized_provider_counts ?? {})) counts[provider] = value
  const discovered = Object.values(counts).reduce((sum, value) => sum + value, 0)
  const exclusion = {}
  for (const entry of result?.discovery?.entries ?? []) {
    for (const [reason, value] of Object.entries(entry.skipped ?? {})) exclusion[reason] = (exclusion[reason] ?? 0) + value
  }
  return {
    planId: result.plan_id,
    discovered,
    sources: counts,
    excluded: exclusion,
    dotExcluded: result?.discovery?.dot_extraction_eligible === false,
    windowization: result.windowization,
    dedupe: { memory: result.dedupe?.memory ?? [], skippedWindows: result.dedupe?.skipped_windows ?? 0, reasons: result.dedupe?.reasons ?? {} },
    routing: result.routing,
    estimate: result.estimate,
    batching: result.batching,
    createdAt: result.created_at,
    modelCalls: 0,
    costUsd: 0,
  }
}

export function mergeStagedPending(store, modelGate, entries, fallbackProjectId = null) {
  const report = { inserted: 0, duplicates: 0, held: 0, details: [] }
  for (const staged of entries) {
    const source = staged?.source
    if (!source || source.kind !== 'session_ref') { report.held += 1; report.details.push({ status: 'held', code: 'INVALID_STAGED_SOURCE' }); continue }
    // 上游写入 staging 时已校验 Pending 归属；优先透传其项目，缺省才落到当前库已注册的首个项目。
    const stagedProject = typeof staged?.projectId === 'string' && staged.projectId.trim() ? staged.projectId.trim() : null
    const fallbackProject = typeof fallbackProjectId === 'string' && fallbackProjectId.trim() ? fallbackProjectId.trim() : null
    const projectId = stagedProject ?? fallbackProject
    if (!projectId) { report.held += 1; report.details.push({ status: 'held', code: 'PROJECT_UNRESOLVED' }); continue }
    const gate = modelGate({ source: 'hanlin-service', projectId, sessionId: source.sessionId })
    const added = store.add({
      layer: staged.layer,
      kind: staged.kind,
      title: staged.title,
      content: staged.content,
      ...(typeof staged.summary === 'string' ? { summary: staged.summary } : {}),
      ...(typeof staged.body === 'string' ? { body: staged.body } : {}),
      ...(typeof staged.category === 'string' ? { category: staged.category } : {}),
      ...(typeof staged.displayTitle === 'string' ? { displayTitle: staged.displayTitle } : {}),
      ...(typeof staged.brief === 'string' ? { brief: staged.brief } : {}),
      ...(Array.isArray(staged.tags) ? { tags: staged.tags } : {}),
      ...(staged.evidence !== undefined ? { evidence: staged.evidence } : {}),
    },
    { gate, trustedSource: source })
    if (!added?.ok) { report.held += 1; report.details.push({ status: 'held', code: added?.code ?? 'ADD_FAILED' }); continue }
    if (added.duplicate || added.entry?.status !== 'candidate' || added.entry?.approval !== 'Pending') {
      report.duplicates += 1; report.details.push({ status: 'duplicate', id: added.entry?.id }); continue
    }
    report.inserted += 1; report.details.push({ status: 'Pending', id: added.entry.id })
  }
  return report
}

export async function runConfirmed(options, body, deps = {}) {
  const lockFile = deps.lockFile ?? (options?.dataRoot ? path.join(options.dataRoot, '.extract-sync-run') : null)
  let runLock = null
  if (lockFile && deps.skipCrossProcessLock !== true) {
    try {
      runLock = acquireWriterLock({ file: lockFile, fsImpl: deps.fsImpl ?? fs, attempts: 0, intervalMs: 25 })
    } catch (err) {
      if (err?.code === 'LOCK_HELD') {
        throw unavailable('已有跨进程提炼任务运行中，请等待完成', 'EXTRACT_SYNC_BUSY')
      }
      throw err
    }
  }
  const tmpRoot = deps.tmpRoot ?? os.tmpdir()
  const stagingRoot = fs.mkdtempSync(path.join(tmpRoot, RUNTIME_DEFAULTS.extractStagingPrefix))
  if (deps.cleanupOrphans !== false) {
    cleanupOrphanStagingDirs({ tmpRoot, skipPaths: [stagingRoot], fsImpl: deps.fsImpl ?? fs })
  }
  try {
    const args = buildRunArgs(options, body, stagingRoot, {
      governanceDb: deps.governanceDb ?? null,
      proposalQueueDir: deps.proposalQueueDir ?? null,
      targetProjectId: deps.fallbackProjectId ?? options.targetProject ?? null,
    })
    let result
    try {
      result = await runCommand(options.node ?? process.execPath, args, {
        cwd: options.libraryRoot, env: deps.env ?? process.env, timeoutMs: options.timeoutRunMs,
        spawnImpl: deps.spawnImpl, signal: deps.signal, onProgress: deps.onProgress,
      })
    } catch (e) {
      try { fs.rmSync(stagingRoot, { recursive: true, force: true }) } catch {}
      throw e
    }
    const stagedFile = path.join(stagingRoot, 'hanlin-data', 'memory.json')
    let entries = []
    if (fs.existsSync(stagedFile)) entries = JSON.parse(fs.readFileSync(stagedFile, 'utf8')).entries ?? []
    if (typeof deps.mergeStagedPending !== 'function' || typeof deps.modelGate !== 'function' || !deps.store) {
      const error = unavailable('候选活库的 Pending 合并门禁不可用，staging 已保留供恢复', 'EXTRACT_SYNC_MERGE_UNAVAILABLE')
      error.stagingRoot = stagingRoot
      throw error
    }
    let merge
    try {
      merge = deps.mergeStagedPending(deps.store, deps.modelGate, entries, deps.fallbackProjectId ?? null)
    } catch (e) {
      e.stagingRoot = stagingRoot
      throw e
    }
    try { fs.rmSync(stagingRoot, { recursive: true, force: true }) } catch {}
    return { result, merge, entries, stagingRoot }
  } catch (e) {
    throw e
  } finally {
    if (runLock) { try { runLock.release() } catch {} }
  }
}

/**
 * 单飞后台提炼任务管理器：
 * - 启动前校验 confirm/planId/费用/窗口上限（由 buildRunArgs 统一执行），再检查运行中任务；
 * - 同一时刻最多一个任务；冲突抛 EXTRACT_SYNC_BUSY 并带当前 job；
 * - 任务在后台执行 runJob（默认 runConfirmed），结束后校正 ui_merge 统计并更新状态；
 * - 只暴露启动/查询/等待/卸载清理，不持久化 job，不触碰生产目录。
 */
export function createExtractJobManager({
  runJob = runConfirmed, now = Date.now,
  makeId = () => `extract-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
} = {}) {
  let active = null
  let activeController = null
  let activePromise = null
  let last = null
  let disposed = false
  const copy = (job) => (job ? { ...job } : null)
  const isProgress = (progress) => progress && progress.event === 'window_progress'

  function start(options, body, runDeps = {}) {
    if (disposed) throw unavailable('插件已卸载，不能启动后台提炼', 'EXTRACT_SYNC_UNAVAILABLE')
    // 先做参数合法性校验（confirm/planId/maxUsd/maxWindows），再判断是否运行中。
    buildRunArgs(options, body, path.join(os.tmpdir(), 'hanlin-extract-validation'))
    if (active) {
      const error = unavailable('已有提炼任务运行中，请等待完成或查看进度', 'EXTRACT_SYNC_BUSY')
      error.job = copy(active)
      throw error
    }
    const startedAt = now()
    const job = {
      jobId: makeId(), planId: body.planId, status: 'running', startedAt,
      totalWindows: 0, completedWindows: 0, currentWindow: null, lastEventAt: startedAt,
    }
    const controller = new AbortController()
    active = job
    activeController = controller
    activePromise = Promise.resolve().then(async () => {
      try {
        const receipt = await runJob(options, body, {
          ...runDeps,
          jobId: job.jobId,
          signal: controller.signal,
          onProgress: (progress) => {
            if (active !== job || job.status !== 'running' || !isProgress(progress)) return
            if (Number.isSafeInteger(progress.total) && progress.total >= 0) job.totalWindows = progress.total
            if (Number.isSafeInteger(progress.completed) && progress.completed >= job.completedWindows) {
              job.completedWindows = progress.completed
            }
            if (typeof progress.window_id === 'string') job.currentWindow = progress.window_id
            job.lastEventAt = now()
          },
        })
        const result = receipt?.result
        const merge = receipt?.merge
        if (!result || typeof result !== 'object' || !merge || typeof merge !== 'object') {
          throw unavailable('扫描服务返回了无法识别的执行结果', 'EXTRACT_SYNC_INVALID_RESULT')
        }
        if (!result.summary || typeof result.summary !== 'object') result.summary = {}
        // 与既有 routes 返回口径一致：待审入队数取活库实际新增，另附校正后的 ui_merge。
        result.summary.pending_inserted = merge.inserted
        result.summary.duplicate_at_write = (Number(result.summary.duplicate_at_write) || 0) + merge.duplicates
        result.summary.gate_blocked = (Number(result.summary.gate_blocked) || 0) + merge.held
        result.ui_merge = { inserted: merge.inserted, duplicates: merge.duplicates, held: merge.held }
        const finishedAt = now()
        job.finishedAt = finishedAt
        job.lastEventAt = Math.max(job.lastEventAt ?? startedAt, finishedAt)
        job.currentWindow = null
        job.run = result
        if (result.status === 'completed' || result.status === 'partial') {
          job.status = result.status
        } else {
          job.status = 'failed'
          job.error = { code: 'EXTRACT_SYNC_RUN_FAILED', message: '提炼执行失败；失败窗口不推进水位线。' }
        }
      } catch (e) {
        const finishedAt = now()
        job.status = 'failed'
        job.finishedAt = finishedAt
        job.lastEventAt = Math.max(job.lastEventAt ?? startedAt, finishedAt)
        job.currentWindow = null
        job.error = disposed
          ? { code: 'EXTRACT_SYNC_DISPOSED', message: '插件已卸载，后台提炼已终止' }
          : { code: e?.code ?? 'EXTRACT_SYNC_FAILED', message: String(e?.message ?? e) }
      } finally {
        if (active === job) { active = null; activeController = null }
        last = copy(job)
      }
      return copy(job)
    })
    return copy(job)
  }

  function status() {
    return copy(active) ?? copy(last) ?? { status: 'idle' }
  }

  function waitForIdle() {
    return activePromise ?? Promise.resolve(copy(last) ?? { status: 'idle' })
  }

  function dispose() {
    disposed = true
    if (activeController) { try { activeController.abort() } catch {} }
    return waitForIdle()
  }

  return { start, status, waitForIdle, dispose }
}
