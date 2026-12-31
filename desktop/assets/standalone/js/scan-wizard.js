// Two-step extract-sync conversation scan wizard ($0 preview -> confirmed pending extraction).
import {
  SCAN_PREVIEW_KEY, SCAN_SOURCE_DEFS,
  formatNumber, formatUsd, plainText, errorText,
} from './tokens.js'
import { clearNode, el } from './dom.js'
import { api, apiPost } from './api.js'
import { appState, status, loadData, setExtractRunning } from './state.js'

function whitelistTooltipFor(sourceKey) {
  const sources = appState.settings.discoverySources || []
  let match = []
  if (sourceKey === 'dsh') {
    match = sources.filter((row) => row.provider === 'dsh' || row.sourceId === 'dsh-auto')
  } else if (sourceKey === 'antigravity') {
    match = sources.filter((row) => row.provider === 'antigravity')
  } else if (sourceKey === 'codex') {
    match = sources.filter((row) => row.provider === 'codex')
  }
  const paths = []
  for (const row of match) {
    if (Array.isArray(row.allowedWorkspaces)) {
      for (const item of row.allowedWorkspaces) {
        if (item && !paths.includes(item)) paths.push(item)
      }
    }
  }
  if (sourceKey === 'chatgpt') return '已授权白名单（不枚举私人 ChatGPT 正文）'
  return paths.length ? paths.join('\n') : '已授权工作区白名单'
}

function scanSelectedProviders() {
  const selected = appState.scan.selected
  const providers = []
  if (selected.dsh) providers.push('dsh')
  if (selected.antigravity) providers.push('antigravity')
  if (selected.codex) providers.push('codex')
  if (selected.chatgpt) {
    providers.push('chatgpt_official')
    providers.push('chatgpt_incremental')
  }
  return providers
}

function scanJobRunning() {
  return Boolean(appState.scan.job && appState.scan.job.status === 'running')
}

function scanBusy() {
  return appState.scan.busy || appState.scan.submitting || scanJobRunning()
}

function parseScanLimits() {
  const scan = appState.scan
  const result = { maxUsd: undefined, maxWindows: undefined }
  if (String(scan.maxUsd || '').trim() !== '') {
    const usd = Number(scan.maxUsd)
    if (!Number.isFinite(usd) || usd <= 0) throw new Error('费用上限必须为正数；留空才表示不设费用上限')
    result.maxUsd = usd
  }
  if (String(scan.maxWindows || '').trim() !== '') {
    const windows = Number(scan.maxWindows)
    if (!Number.isSafeInteger(windows) || windows <= 0) throw new Error('窗口上限必须为正整数；留空才表示不设窗口上限')
    result.maxWindows = windows
  }
  return result
}

function scanCloseButtonLabel() {
  const scan = appState.scan
  if (scan.busy) return '取消并关闭'
  if (scan.submitting || scanJobRunning()) return '后台运行'
  return '关闭'
}

function renderScanPreviewCard(preview) {
  const busy = scanBusy()
  const netWindows = Number(preview && preview.windowization && preview.windowization.net_windows || 0)
  const metrics = [
    ['发现授权会话', formatNumber(preview.discovered || 0)],
    ['净待提炼窗口', formatNumber(netWindows)],
    ['预估总 tokens', formatNumber(preview.estimate && preview.estimate.total_tokens || 0)],
    ['预估总费用', formatUsd(preview.estimate && preview.estimate.estimated_usd || 0)],
  ]
  const card = el('div', { className: 'hl-scan-summary', dataset: { syncPreview: preview.planId } })
  card.appendChild(el('div', { className: 'hl-scan-summary-head' }, [
    el('span', { className: 'hl-scan-summary-title', text: '① 0 费用预估已冻结' }),
    el('span', { className: 'hl-scan-summary-id', text: preview.planId }),
  ]))
  card.appendChild(el('div', { className: 'hl-scan-metrics' }, metrics.map((metric) => el('div', {
    className: 'hl-scan-metric',
  }, [
    el('span', { className: 'hl-scan-metric-label', text: metric[0] }),
    el('span', { className: 'hl-scan-metric-value', text: metric[1] }),
  ]))))
  const tiers = preview.routing && preview.routing.tiers ? preview.routing.tiers : {}
  const tierDefs = [
    ['simple', '轻量档'],
    ['complex', '深析档'],
    ['hardest', '极难档'],
  ]
  const tierBox = el('div', { className: 'hl-scan-tiers' })
  for (const def of tierDefs) {
    const tier = tiers[def[0]]
    if (!tier) continue
    tierBox.appendChild(el('div', { className: 'hl-scan-tier-row', dataset: { syncTier: def[0] } }, [
      el('span', { className: 'hl-scan-tier-name', text: def[1] }),
      el('span', { text: formatNumber(tier.windows || 0) + ' 窗' }),
      el('span', { className: 'hl-scan-tier-model', text: tier.model_id || '未返回模型' }),
      el('span', { text: formatNumber(tier.total_tokens || 0) + ' tokens' }),
      el('span', { className: 'hl-scan-tier-cost', text: formatUsd(tier.estimated_usd || 0) }),
    ]))
  }
  card.appendChild(tierBox)
  card.appendChild(el('div', {
    className: 'hl-scan-estimate',
    'data-sync-estimate': '1',
    text: '合计预估 ' + formatNumber(preview.estimate && preview.estimate.total_tokens || 0) + ' tokens，约 '
      + formatUsd(preview.estimate && preview.estimate.estimated_usd || 0) + '。'
      + (preview.estimate && preview.estimate.disclaimer ? preview.estimate.disclaimer : ''),
  }))
  const excludedKeys = preview.excluded && typeof preview.excluded === 'object' ? Object.keys(preview.excluded) : []
  const excludedText = excludedKeys.length
    ? excludedKeys.map((key) => key + '=' + plainText(preview.excluded[key])).join('，')
    : '无'
  card.appendChild(el('div', {
    className: 'hl-scan-detail',
    text: '来源统计：DSH ' + Number(preview.sources && preview.sources.dsh || 0)
      + ' · Antigravity ' + Number(preview.sources && preview.sources.antigravity || 0)
      + ' · Codex ' + Number(preview.sources && preview.sources.codex || 0)
      + ' · ChatGPT ' + (Number(preview.sources && preview.sources.chatgpt_official || 0)
        + Number(preview.sources && preview.sources.chatgpt_incremental || 0))
      + '；排除项：' + excludedText + '；Dot 不参与自动提炼。',
  }))
  if (preview.batching && preview.batching.note) {
    card.appendChild(el('div', { className: 'hl-scan-detail', text: '分批建议：' + plainText(preview.batching.note) }))
  }
  const confirm = el('button', {
    type: 'button',
    className: 'hl-btn primary hl-scan-confirm',
    'data-sync-confirm': '1',
    disabled: busy || netWindows === 0,
    text: appState.scan.submitting ? '提交中…' : '② 确认提炼进待审',
    onclick: confirmScanExtract,
  })
  card.appendChild(el('div', { className: 'hl-scan-confirm-row' }, [
    confirm,
    el('span', { className: 'hl-meta', text: '仅将产物写入待审核队列，不会自动晋升。' }),
  ]))
  return card
}

function renderScanJobNote() {
  const job = appState.scan.job
  if (!job || job.status === 'idle') return null
  const jobStatus = job.status || 'unknown'
  let text
  if (jobStatus === 'running') {
    text = '后台提炼中：' + Number(job.completedWindows || 0) + '/' + Number(job.totalWindows || 0)
      + ' 窗；可收起弹窗，任务将在后台继续。'
  } else if (jobStatus === 'failed') {
    text = '提炼失败：' + plainText(job.error && job.error.message ? job.error.message : job.error || '扫描服务不可用')
  } else {
    const summary = job.summary || (job.run && job.run.summary) || {}
    text = '提炼' + (jobStatus === 'partial' ? '部分完成' : '完成') + '：新增待审 '
      + Number(summary.pending_inserted || summary.inserted || 0) + '，门禁拦截 '
      + Number(summary.gate_blocked || 0) + '，实际费用 '
      + (job.run && job.run.actual_cost_usd !== undefined ? formatUsd(job.run.actual_cost_usd) : '未知')
  }
  return el('div', {
    className: 'hl-scan-job' + (jobStatus === 'failed' ? ' is-error' : ''),
    'data-sync-job': jobStatus,
    role: 'status',
    text,
  })
}

export function updateScanModal() {
  const overlay = document.getElementById('hlScanModal')
  if (!overlay) return
  const scan = appState.scan
  overlay.querySelectorAll('.hl-scan-source-pill').forEach((pill) => {
    const key = pill.dataset.syncProvider
    const selected = scan.selected[key] === true
    pill.classList.toggle('is-selected', selected)
    pill.setAttribute('aria-pressed', selected ? 'true' : 'false')
  })
  const step1 = overlay.querySelector('[data-scan-step="1"]')
  const step2 = overlay.querySelector('[data-scan-step="2"]')
  if (step1) step1.classList.toggle('is-complete', Boolean(scan.preview))
  if (step2) step2.classList.toggle('is-active', Boolean(scan.preview))
  const previewButton = overlay.querySelector('[data-sync-free-preview]')
  if (previewButton) {
    previewButton.textContent = scan.busy ? '预估中…' : (scan.preview ? '重新扫描预估' : '开始免费预估')
    previewButton.disabled = scanBusy() || scanSelectedProviders().length === 0
  }
  const closeButton = overlay.querySelector('.hl-scan-close')
  if (closeButton) {
    closeButton.textContent = scanCloseButtonLabel()
    if (scan.busy) closeButton.setAttribute('data-sync-cancel', '1')
    else closeButton.removeAttribute('data-sync-cancel')
    if (scan.submitting || scanJobRunning()) closeButton.setAttribute('data-sync-background', '1')
    else closeButton.removeAttribute('data-sync-background')
  }
  const statusLine = overlay.querySelector('[data-sync-status]')
  if (statusLine) {
    const text = scan.error ? scan.error : scan.notice
    statusLine.textContent = text || ''
    statusLine.hidden = !text
    statusLine.classList.toggle('is-error', Boolean(scan.error))
  }
  const previewHost = overlay.querySelector('.hl-scan-preview-host')
  if (previewHost) {
    clearNode(previewHost)
    if (scan.preview) previewHost.appendChild(renderScanPreviewCard(scan.preview))
  }
  const jobHost = overlay.querySelector('.hl-scan-job-host')
  if (jobHost) {
    clearNode(jobHost)
    const jobNote = renderScanJobNote()
    if (jobNote) jobHost.appendChild(jobNote)
  }
}

export function openScanModal() {
  if (!appState.scan.preview) {
    try {
      const raw = window.localStorage.getItem(SCAN_PREVIEW_KEY)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed.planId === 'string') appState.scan.preview = parsed
      }
    } catch {}
  }
  if (document.getElementById('hlScanModal')) {
    updateScanModal()
    return
  }
  appState.scan.open = true
  appState.scan.error = ''
  if (!appState.scan.notice) appState.scan.notice = '选择来源与可选上限，再点击「开始免费预估」。'
  const overlay = el('div', {
    id: 'hlScanModal',
    className: 'hl-scan-modal',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '扫描 Agent 对话',
  })
  const card = el('section', { className: 'hl-scan-card' }, [
    el('div', { className: 'hl-scan-head' }, [
      el('div', null, [
        el('h2', { className: 'hl-scan-title', text: '扫描 Agent 对话' }),
        el('p', { className: 'hl-meta', text: '两段式：先免费预估，再显式确认。所有产物只能进入待审核队列。' }),
      ]),
      el('button', { type: 'button', className: 'hl-btn hl-scan-close', text: '关闭', onclick: closeScanModal }),
    ]),
    el('div', { className: 'hl-scan-steps' }, [
      el('span', { className: 'hl-scan-step is-active', 'data-scan-step': '1', text: '① 0 费用预估' }),
      el('span', { className: 'hl-scan-step-arrow', text: '→' }),
      el('span', { className: 'hl-scan-step', 'data-scan-step': '2', text: '② 确认提炼进待审' }),
    ]),
    el('div', { className: 'hl-scan-sources', 'data-sync-sources': '1' }, SCAN_SOURCE_DEFS.map((def) => {
      const selected = appState.scan.selected[def.key] === true
      const tip = whitelistTooltipFor(def.key)
      return el('button', {
        type: 'button',
        role: 'switch',
        className: 'hl-scan-source-pill' + (selected ? ' is-selected' : ''),
        'aria-pressed': selected ? 'true' : 'false',
        dataset: { syncProvider: def.key, tip },
        title: tip,
        text: def.label,
        onclick: () => {
          appState.scan.selected[def.key] = !appState.scan.selected[def.key]
          appState.scan.notice = ''
          appState.scan.error = ''
          updateScanModal()
        },
      })
    })),
    el('details', { className: 'hl-fold hl-scan-budget' }, [
      el('summary', { text: '高级预算上限（可选）' }),
      el('div', { className: 'hl-fold-body hl-form-row' }, [
        el('label', null, [
          el('span', { className: 'hl-settings-label', text: '本批费用上限（美元）' }),
          el('input', {
            className: 'hl-input',
            name: 'sync-max-usd',
            type: 'number',
            min: '0.000001',
            step: '0.01',
            value: appState.scan.maxUsd,
            placeholder: '留空表示不设上限',
            oninput: (event) => { appState.scan.maxUsd = event.target.value },
          }),
        ]),
        el('label', null, [
          el('span', { className: 'hl-settings-label', text: '本批窗口上限' }),
          el('input', {
            className: 'hl-input',
            name: 'sync-max-windows',
            type: 'number',
            min: '1',
            step: '1',
            value: appState.scan.maxWindows,
            placeholder: '留空表示不设上限',
            oninput: (event) => { appState.scan.maxWindows = event.target.value },
          }),
        ]),
      ]),
    ]),
    el('div', { className: 'hl-scan-controls' }, [
      el('button', {
        type: 'button',
        className: 'hl-btn primary',
        'data-sync-free-preview': '1',
        text: '开始免费预估',
        onclick: runScanPreview,
      }),
      el('span', { className: 'hl-meta', text: '预估阶段不发起任何模型请求，费用为 $0。' }),
    ]),
    el('div', { className: 'hl-scan-status', 'data-sync-status': '1', role: 'status', hidden: true }),
    el('div', { className: 'hl-scan-preview-host' }),
    el('div', { className: 'hl-scan-job-host' }),
    el('p', { className: 'hl-meta', text: '费用上限与窗口上限默认折叠；确认提炼后仍只写入待审核队列，原文不会被改写。' }),
  ])
  card.querySelectorAll('.hl-scan-source-pill').forEach((pill) => {
    pill.setAttribute('data-tip', whitelistTooltipFor(pill.dataset.syncProvider))
  })
  overlay.appendChild(card)
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) closeScanModal()
  })
  document.body.appendChild(overlay)
  updateScanModal()
}

export function closeScanModal() {
  const scan = appState.scan
  if (scan.busy && scan.abort) {
    scan.abort.abort()
    scan.abort = null
    scan.busy = false
    scan.notice = '已取消本次预估。'
  }
  scan.open = false
  const overlay = document.getElementById('hlScanModal')
  if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay)
}

async function runScanPreview() {
  const scan = appState.scan
  if (scanBusy()) return
  const providers = scanSelectedProviders()
  if (!providers.length) {
    scan.error = '请至少选择一个对话来源'
    scan.notice = ''
    updateScanModal()
    return
  }
  let limits
  try { limits = parseScanLimits() } catch (err) {
    scan.error = errorText(err)
    scan.notice = ''
    updateScanModal()
    return
  }
  if (scan.abort) {
    try { scan.abort.abort() } catch {}
  }
  const controller = new AbortController()
  scan.abort = controller
  scan.busy = true
  scan.error = ''
  scan.notice = '正在增量扫描授权会话并计算费用预估（$0，不发模型请求）…'
  updateScanModal()
  const body = { providers }
  if (limits.maxUsd !== undefined) body.maxUsd = limits.maxUsd
  if (limits.maxWindows !== undefined) body.maxWindows = limits.maxWindows
  try {
    const result = await api('/extract-sync/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (scan.abort !== controller) return
    scan.preview = result
    scan.notice = '免费预估已冻结：' + result.planId + '。确认前不会发起任何模型调用。'
    try { window.localStorage.setItem(SCAN_PREVIEW_KEY, JSON.stringify(result)) } catch {}
  } catch (err) {
    if (err && err.name === 'AbortError') return
    scan.error = errorText(err)
    scan.notice = ''
  } finally {
    if (scan.abort === controller) {
      scan.abort = null
      scan.busy = false
      updateScanModal()
    }
  }
}

async function confirmScanExtract() {
  const scan = appState.scan
  if (scanBusy() || !scan.preview || !scan.preview.planId) return
  let limits
  try { limits = parseScanLimits() } catch (err) {
    scan.error = errorText(err)
    scan.notice = ''
    updateScanModal()
    return
  }
  scan.submitting = true
  scan.error = ''
  scan.notice = '正在提交后台提炼；仅写入待审核队列，可在运行中收起弹窗。'
  updateScanModal()
  const body = { planId: scan.preview.planId, confirm: true }
  if (limits.maxUsd !== undefined) body.maxUsd = limits.maxUsd
  if (limits.maxWindows !== undefined) body.maxWindows = limits.maxWindows
  try {
    const result = await apiPost('/extract-sync/run', body)
    const job = result && result.job && typeof result.job === 'object' ? result.job : null
    scan.job = job && job.status !== 'idle' ? job : null
    if (scan.job && scan.job.status === 'running') {
      scan.notice = '后台提炼已启动；进度会自动更新。'
    } else if (scan.job && (scan.job.status === 'completed' || scan.job.status === 'partial')) {
      scan.notice = '提炼执行完成，待审核列表已刷新。'
      await loadData({ silent: true })
    } else if (scan.job) {
      scan.error = '提炼执行失败；失败窗口不会推进水位线。'
      scan.notice = ''
    } else {
      scan.notice = '提炼任务已提交。'
    }
  } catch (err) {
    if (err && err.code === 'EXTRACT_SYNC_BUSY') {
      scan.error = '已有提炼任务运行中，正在同步状态。'
      await pollExtractStatus()
    } else {
      scan.error = errorText(err)
      scan.notice = ''
    }
  } finally {
    scan.submitting = false
    updateScanModal()
  }
}

export async function pollExtractStatus() {
  try {
    const data = await api('/extract-sync/status')
    const job = data && data.job ? data.job : null
    const wasRunning = scanJobRunning()
    setExtractRunning(Boolean(job && job.status === 'running'))
    if (job && job.status !== 'idle') {
      const previousStatus = appState.scan.job ? appState.scan.job.status : ''
      appState.scan.job = job
      if (job.status !== 'running' && (wasRunning || previousStatus === 'running')) {
        const summary = job.summary || (job.run && job.run.summary) || {}
        status('后台提炼' + (job.status === 'failed' ? '失败' : '完成')
          + '：新增待审 ' + Number(summary.pending_inserted || summary.inserted || 0), job.status === 'failed')
        await loadData({ silent: true })
      }
      if (appState.scan.open) updateScanModal()
    } else {
      setExtractRunning(false)
    }
  } catch {}
}
