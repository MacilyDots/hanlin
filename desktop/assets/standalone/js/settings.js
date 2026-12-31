// Settings drawer: appearance & reading prefs, discovery source toggles & workspace allowlists,
// Magpie model routing subpage, and maintenance (checkup, recovery, flow purge, import memo).
import {
  SIZE_OPTIONS, FONT_OPTIONS, THEME_OPTIONS, VIEW_OPTIONS,
  SOURCE_DEFS, DEFAULT_TYPOGRAPHY, PERIODIC_INTERVAL_OPTIONS,
  normalizeExtractRoutesUi, formatMillionPrice, formatDateTime, plainText, errorText,
} from './tokens.js'
import { clearNode, el, svgEl } from './dom.js'
import { api, apiPost, standaloneApi, standalonePost } from './api.js'
import {
  appState, getCurrentPrefs, status, commitTypography,
  saveLastView, applyView, applySettingsData, loadServerSettings, loadData,
} from './state.js'
import { openImportModal } from './dossier-view.js'
import { openOnboardingWizard } from './onboarding-wizard.js'

let settingsEls = null
let customFontTimer = 0

function ensureSettingsDrawer() {
  if (settingsEls) return settingsEls
  const backdrop = el('div', {
    className: 'hl-settings-backdrop',
    'aria-hidden': 'true',
    onclick: closeSettingsDrawer,
  })
  const closeSvg = svgEl('svg', {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })
  closeSvg.appendChild(svgEl('path', { d: 'M18 6L6 18M6 6l12 12' }))
  const closeButton = el('button', {
    type: 'button',
    className: 'hl-settings-close',
    title: '收起设置 (Esc)',
    'aria-label': '收起设置',
    onclick: closeSettingsDrawer,
  }, [closeSvg])
  const mainPage = el('div', { className: 'hl-settings-page hl-settings-main-page' })
  const routePage = el('div', { className: 'hl-settings-page hl-route-page', hidden: true })
  const body = el('div', { className: 'hl-settings-body' }, [mainPage, routePage])
  const drawer = el('aside', {
    id: 'hlSettingsDrawer',
    className: 'hl-settings-drawer',
    role: 'dialog',
    'aria-label': '翰林设置',
    'aria-hidden': 'true',
  }, [
    el('div', { className: 'hl-settings-head' }, [
      el('div', { className: 'hl-settings-title-group' }, [
        el('span', { className: 'hl-settings-title', text: '翰林设置' }),
        el('span', { className: 'hl-settings-sub', text: '阅读 · 采集 · 路由 · 馆务' }),
      ]),
      closeButton,
    ]),
    body,
  ])
  document.body.appendChild(backdrop)
  document.body.appendChild(drawer)
  settingsEls = { backdrop, drawer, mainPage, routePage, body }
  return settingsEls
}

export function openSettingsDrawer() {
  const els = ensureSettingsDrawer()
  appState.settingsOpen = true
  appState.settingsPage = 'main'
  els.backdrop.classList.add('is-open')
  els.backdrop.setAttribute('aria-hidden', 'false')
  els.drawer.classList.add('is-open')
  els.drawer.setAttribute('aria-hidden', 'false')
  renderSettings()
  loadServerSettings({ silent: true }).then(() => {
    if (appState.settingsOpen) renderSettings()
  })
}

export function closeSettingsDrawer() {
  appState.settingsOpen = false
  appState.settingsPage = 'main'
  if (settingsEls) {
    settingsEls.backdrop.classList.remove('is-open')
    settingsEls.backdrop.setAttribute('aria-hidden', 'true')
    settingsEls.drawer.classList.remove('is-open')
    settingsEls.drawer.setAttribute('aria-hidden', 'true')
  }
  const btn = document.getElementById('hlSettingsToggleBtn')
  if (btn) btn.setAttribute('aria-expanded', 'false')
}

export function syncSettingsControls() {
  if (!settingsEls) return
  const currentPrefs = getCurrentPrefs()
  settingsEls.mainPage.querySelectorAll('[data-theme-opt]').forEach((button) => {
    const active = button.dataset.themeOpt === currentPrefs.theme
    button.classList.toggle('is-active', active)
    button.setAttribute('aria-pressed', active ? 'true' : 'false')
  })
  settingsEls.mainPage.querySelectorAll('[data-size-opt]').forEach((button) => {
    const active = button.dataset.sizeOpt === currentPrefs.size
    button.classList.toggle('is-active', active)
    button.setAttribute('aria-pressed', active ? 'true' : 'false')
  })
  const fontSelect = settingsEls.mainPage.querySelector('#hlSettingsFontSelect')
  if (fontSelect) fontSelect.value = currentPrefs.font
  const viewSelect = settingsEls.mainPage.querySelector('#hlDefaultViewSelect')
  if (viewSelect) viewSelect.value = currentPrefs.defaultView
  const customInput = settingsEls.mainPage.querySelector('#hlSettingsCustomFont')
  if (customInput && document.activeElement !== customInput) customInput.value = currentPrefs.customFont
}

export function renderSettings() {
  if (!settingsEls) return
  settingsEls.mainPage.hidden = appState.settingsPage !== 'main'
  settingsEls.routePage.hidden = appState.settingsPage !== 'route'
  if (appState.settingsPage === 'route') {
    renderRoutePage()
    return
  }
  clearNode(settingsEls.mainPage)
  settingsEls.mainPage.appendChild(renderAppearanceCard())
  settingsEls.mainPage.appendChild(renderDiscoveryCard())
  settingsEls.mainPage.appendChild(renderPeriodicScanCard())
  settingsEls.mainPage.appendChild(renderRouteEntryCard())
  settingsEls.mainPage.appendChild(renderMaintenanceCard())
  syncSettingsControls()
  const btn = document.getElementById('hlSettingsToggleBtn')
  if (btn) btn.setAttribute('aria-expanded', 'true')
}

function renderAppearanceCard() {
  const currentPrefs = getCurrentPrefs()
  const themeSeg = el('div', { className: 'hl-theme-seg' }, THEME_OPTIONS.map((option) => el('button', {
    type: 'button',
    className: 'hl-seg-btn',
    dataset: { themeOpt: option.value },
    'aria-pressed': currentPrefs.theme === option.value ? 'true' : 'false',
    text: option.label,
    onclick: () => commitTypography({ theme: option.value }, { rerender: true }),
  })))
  const sizeRow = el('div', { className: 'hl-typo-size-row' }, SIZE_OPTIONS.map((option) => el('button', {
    type: 'button',
    className: 'hl-typo-size-btn',
    dataset: { sizeOpt: option.value },
    'aria-pressed': currentPrefs.size === option.value ? 'true' : 'false',
    title: option.px,
    text: option.label,
    onclick: () => commitTypography({ size: option.value }, { rerender: true }),
  })))
  const fontSelect = el('select', {
    id: 'hlSettingsFontSelect',
    className: 'hl-settings-select',
    onchange: (event) => commitTypography({ font: event.target.value }, { rerender: true }),
  }, FONT_OPTIONS.map((option) => el('option', {
    value: option.id,
    text: option.label,
    selected: currentPrefs.font === option.id,
  })))
  const customInput = el('input', {
    id: 'hlSettingsCustomFont',
    className: 'hl-settings-input',
    type: 'text',
    maxlength: '64',
    value: currentPrefs.customFont,
    placeholder: '自定义字体名（选填），如 LXGW WenKai',
    'aria-label': '自定义字体名',
    oninput: (event) => {
      const value = event.target.value
      if (customFontTimer) window.clearTimeout(customFontTimer)
      customFontTimer = window.setTimeout(() => {
        customFontTimer = 0
        commitTypography({ customFont: value }, { rerender: true })
      }, 220)
    },
  })
  const viewSelect = el('select', {
    id: 'hlDefaultViewSelect',
    className: 'hl-settings-select',
    onchange: (event) => {
      const value = event.target.value
      commitTypography({ defaultView: value }, { rerender: false })
      saveLastView(value)
      applyView(value)
    },
  }, VIEW_OPTIONS.map((option) => el('option', {
    value: option.value,
    text: option.label,
    selected: currentPrefs.defaultView === option.value,
  })))
  return el('section', { className: 'hl-settings-card' }, [
    el('div', { className: 'hl-settings-card-head' }, [
      el('h3', { className: 'hl-settings-kicker', text: '外观与阅读' }),
      el('button', {
        type: 'button',
        className: 'hl-settings-reset',
        text: '恢复默认',
        title: '恢复青花瓷白、标准字号与明体书卷字体',
        onclick: () => commitTypography({
          theme: DEFAULT_TYPOGRAPHY.theme,
          size: DEFAULT_TYPOGRAPHY.size,
          font: DEFAULT_TYPOGRAPHY.font,
          customFont: DEFAULT_TYPOGRAPHY.customFont,
        }, { rerender: true }),
      }),
    ]),
    el('div', { className: 'hl-settings-field' }, [
      el('span', { className: 'hl-settings-label', text: '外观主题' }),
      themeSeg,
    ]),
    el('div', { className: 'hl-settings-field' }, [
      el('span', { className: 'hl-settings-label', text: '正文字号' }),
      sizeRow,
    ]),
    el('div', { className: 'hl-settings-field' }, [
      el('label', { className: 'hl-settings-label', for: 'hlSettingsFontSelect', text: '正文字体' }),
      fontSelect,
    ]),
    el('details', { className: 'hl-fold' }, [
      el('summary', { text: '更多选项（默认主页视图 / 自定义字体）' }),
      el('div', { className: 'hl-fold-body' }, [
        el('label', { className: 'hl-settings-label', for: 'hlDefaultViewSelect', text: '默认主页视图' }),
        viewSelect,
        customInput,
      ]),
    ]),
  ])
}

function sourceForDef(def) {
  return appState.settings.discoverySources.find((row) => row
    && row.provider === def.provider && row.sourceId === def.sourceId) || null
}

async function updateDiscovery(def, patch) {
  const key = def.sourceId
  appState.sourceBusyKey = key
  appState.sourceErrors[key] = ''
  renderSettings()
  try {
    const data = await standalonePost('/settings', {
      discovery: { provider: def.provider, sourceId: def.sourceId, ...(patch || {}) },
    })
    applySettingsData(data, { rerender: false })
    appState.sourceBusyKey = ''
    appState.sourceErrors[key] = ''
    status(patch && patch.enabled !== undefined
      ? (def.label + (patch.enabled ? ' 已启用自动采集' : ' 已关闭自动采集，历史归档保留'))
      : (def.label + ' 授权工作区已保存'), false)
    renderSettings()
  } catch (err) {
    appState.sourceBusyKey = ''
    appState.sourceErrors[key] = errorText(err)
    renderSettings()
  }
}

function mergedDiscoveryDefs() {
  const seen = new Set()
  const out = []
  SOURCE_DEFS.forEach((def) => {
    seen.add(def.provider + '|' + def.sourceId)
    out.push(def)
  })
  const dynamicLabels = {
    dsh: 'DSH',
    antigravity: 'Antigravity',
    codex: 'Codex',
    claude_code: 'Claude Code',
    gemini_cli: 'Gemini CLI',
    cline: 'Cline',
    cursor: 'Cursor',
    chatgpt_official: 'ChatGPT 导出',
    claude_export: 'Claude 导出',
    dot: 'Dot 档案',
  }
  ;(appState.settings.discoverySources || []).forEach((row) => {
    if (!row || !row.provider || !row.sourceId) return
    const key = row.provider + '|' + row.sourceId
    if (seen.has(key)) return
    seen.add(key)
    out.push({
      provider: row.provider,
      sourceId: row.sourceId,
      label: dynamicLabels[row.provider] || row.provider + ' · ' + row.sourceId,
    })
  })
  return out
}

function renderDiscoveryCard() {
  const rows = mergedDiscoveryDefs().map((def) => {
    const src = sourceForDef(def)
    const key = def.sourceId
    const enabled = Boolean(src && src.enabled !== false)
    const count = src && Array.isArray(src.allowedWorkspaces) ? src.allowedWorkspaces.length : 0
    const expanded = appState.expandedSources[key] === true
    const busy = appState.sourceBusyKey === key
    const error = appState.sourceErrors[key] || ''
    const toggle = el('button', {
      type: 'button',
      role: 'switch',
      className: 'hl-source-switch' + (enabled ? ' is-on' : ''),
      'aria-checked': enabled ? 'true' : 'false',
      'aria-label': def.label + (enabled ? ' 自动采集已开启' : ' 自动采集已关闭'),
      disabled: !src || busy,
      onclick: (event) => {
        event.stopPropagation()
        updateDiscovery(def, { enabled: !enabled })
      },
    }, el('span', { className: 'hl-source-switch-knob', 'aria-hidden': 'true' }))
    const arrow = el('button', {
      type: 'button',
      className: 'hl-source-arrow',
      'aria-expanded': expanded ? 'true' : 'false',
      'aria-label': (expanded ? '收起' : '展开') + def.label + ' 授权路径',
      disabled: !src,
      text: expanded ? '▾' : '▸',
      onclick: (event) => {
        event.stopPropagation()
        appState.expandedSources[key] = !expanded
        renderSettings()
      },
    })
    const mainRow = el('div', {
      className: 'hl-source-row-main',
      onclick: () => {
        if (!src) return
        appState.expandedSources[key] = !expanded
        renderSettings()
      },
    }, [
      el('span', {
        className: 'hl-source-dot' + (enabled ? ' is-on' : '') + (src ? '' : ' is-missing'),
        'aria-hidden': 'true',
      }),
      el('span', { className: 'hl-source-name', text: def.label }),
      el('span', { className: 'hl-source-count', text: count + ' 个目录' }),
      toggle,
      arrow,
    ])
    const rowChildren = [mainRow]
    if (expanded && src) {
      const allowed = Array.isArray(src.allowedWorkspaces) ? src.allowedWorkspaces.slice() : []
      const tags = el('div', { className: 'hl-workspace-tags' }, allowed.map((workspace) => el('span', {
        className: 'hl-workspace-tag',
      }, [
        el('span', { className: 'hl-workspace-path', text: workspace }),
        el('button', {
          type: 'button',
          className: 'hl-workspace-remove',
          'aria-label': '移除工作区 ' + workspace,
          text: '×',
          disabled: busy,
          onclick: () => {
            const next = allowed.filter((item) => item !== workspace)
            updateDiscovery(def, { allowedWorkspaces: next })
          },
        }),
      ])))
      const input = el('input', {
        className: 'hl-settings-input hl-workspace-input',
        type: 'text',
        placeholder: '安全添加工作区目录，如 C:\\workspace\\hanlin',
        'aria-label': '添加 ' + def.label + ' 工作区',
      })
      const addButton = el('button', {
        type: 'button',
        className: 'hl-btn sm',
        text: busy ? '校验中…' : '添加目录',
        disabled: busy,
        onclick: () => {
          const value = input.value.trim()
          if (!value) {
            appState.sourceErrors[key] = '请输入绝对目录路径'
            renderSettings()
            return
          }
          updateDiscovery(def, { allowedWorkspaces: allowed.concat([value]) })
        },
      })
      rowChildren.push(el('div', { className: 'hl-source-panel' }, [
        tags,
        el('div', { className: 'hl-workspace-add' }, [input, addButton]),
        el('div', { className: 'hl-meta', text: '写回前由服务端校验绝对路径、敏感目录、符号链接与重解析点，并自动备份 config.json。' }),
      ]))
    }
    if (error) rowChildren.push(el('div', { className: 'hl-source-error', role: 'status', text: error }))
    return el('div', { className: 'hl-source-row' }, rowChildren)
  })
  return el('section', { className: 'hl-settings-card' }, [
    el('div', { className: 'hl-settings-card-head' }, [
      el('h3', { className: 'hl-settings-kicker', text: '对话采集开关' }),
      el('button', {
        type: 'button',
        className: 'hl-settings-reset',
        text: '探测与接入',
        title: '自动探测本机 11 类 AI 工具并安全合并配置',
        onclick: () => {
          closeSettingsDrawer()
          openOnboardingWizard()
        },
      }),
    ]),
    el('div', { className: 'hl-source-list-compact' }, rows),
    el('div', { className: 'hl-meta', text: '关闭只会停止该端自动增量采集，不会删除任何历史归档。' }),
  ])
}

async function updatePeriodicScan(patch) {
  appState.periodicBusy = true
  appState.periodicError = ''
  renderSettings()
  try {
    const data = await standalonePost('/settings', { periodicScan: patch || {} })
    applySettingsData(data, { rerender: false })
    appState.periodicBusy = false
    appState.periodicError = ''
    const next = appState.settings.periodicScan
    if (data.schedulerSync && data.schedulerSync.synced === false) {
      appState.periodicError = '已保存扫描配置，但系统计划任务同步失败：' + plainText(data.schedulerSync.error || '未知错误')
      status('扫描配置已保存，但计划任务未同步', true)
    } else if (patch && patch.enabled !== undefined) {
      status(next.enabled
        ? ('后台主动扫描已开启（每 ' + next.intervalMinutes + ' 分钟，静默运行）')
        : '后台主动扫描已关闭', false)
    } else {
      status('后台扫描频率已设为每 ' + next.intervalMinutes + ' 分钟', false)
    }
    renderSettings()
  } catch (err) {
    appState.periodicBusy = false
    appState.periodicError = errorText(err)
    renderSettings()
  }
}

function renderPeriodicScanCard() {
  const periodic = appState.settings.periodicScan || {}
  const available = periodic.available === true
  const enabled = periodic.enabled === true
  const busy = appState.periodicBusy === true
  const interval = Number.isInteger(periodic.intervalMinutes) ? periodic.intervalMinutes : 30
  const hasPreset = PERIODIC_INTERVAL_OPTIONS.some((option) => option.value === interval)
  const options = hasPreset
    ? PERIODIC_INTERVAL_OPTIONS
    : [{ value: interval, label: '每 ' + interval + ' 分钟（当前）' }, ...PERIODIC_INTERVAL_OPTIONS]

  const toggle = el('button', {
    id: 'hlPeriodicScanToggle',
    type: 'button',
    role: 'switch',
    className: 'hl-source-switch' + (enabled ? ' is-on' : ''),
    'aria-checked': enabled ? 'true' : 'false',
    'aria-label': '后台主动扫描' + (enabled ? '已开启' : '已关闭'),
    disabled: !available || busy,
    onclick: () => updatePeriodicScan({ enabled: !enabled, intervalMinutes: interval }),
  }, el('span', { className: 'hl-source-switch-knob', 'aria-hidden': 'true' }))

  const intervalSelect = el('select', {
    id: 'hlPeriodicIntervalSelect',
    className: 'hl-settings-select',
    disabled: !available || busy,
    'aria-label': '主动扫描频率',
    onchange: (event) => {
      const nextMinutes = Number.parseInt(event.target.value, 10)
      if (!Number.isInteger(nextMinutes)) return
      updatePeriodicScan({ intervalMinutes: nextMinutes })
    },
  }, options.map((option) => el('option', {
    value: String(option.value),
    text: option.label,
    selected: option.value === interval,
  })))

  let statusText = '未检测到采集服务数据目录，暂不可配置定时扫描。'
  if (available) {
    if (enabled) {
      const finishedMs = periodic.lastFinishedAt ? Date.parse(periodic.lastFinishedAt) : NaN
      const suffix = Number.isFinite(finishedMs) ? (' · 上次完成 ' + formatDateTime(finishedMs)) : ''
      statusText = '已开启 · 静默后台增量索引（不调模型、不弹黑窗）' + suffix
    } else {
      statusText = '已关闭 · 仅手动扫描或提取预估时更新索引'
    }
  }

  const children = [
    el('div', { className: 'hl-settings-card-head' }, [
      el('h3', { className: 'hl-settings-kicker', text: '后台主动扫描' }),
      el('div', { className: 'hl-periodic-head-controls' }, [
        el('span', { className: 'hl-periodic-state', text: !available ? '未配置' : (enabled ? '已开启' : '已关闭') }),
        toggle,
      ]),
    ]),
    el('div', { className: 'hl-settings-field' }, [
      el('label', { className: 'hl-settings-label', for: 'hlPeriodicIntervalSelect', text: '扫描频率' }),
      intervalSelect,
    ]),
    el('div', { className: 'hl-meta hl-periodic-meta', text: statusText }),
  ]
  if (available && periodic.circuitOpen) {
    children.push(el('div', {
      className: 'hl-source-error',
      role: 'status',
      text: '连续失败已触发熔断，重新开启主动扫描即可复位。',
    }))
  }
  if (appState.periodicError) {
    children.push(el('div', { className: 'hl-source-error', role: 'status', text: appState.periodicError }))
  }
  return el('section', { className: 'hl-settings-card hl-periodic-card' }, children)
}

function formatRouteShortName(modelId) {
  const id = String(modelId || '').toLowerCase()
  if (id.includes('flash')) return 'Flash'
  if (id.includes('v4-pro')) return 'V4-Pro'
  const pieces = String(modelId || '').split('/')
  const last = pieces[pieces.length - 1] || modelId || '未配置'
  return last.length > 16 ? last.slice(0, 16) + '…' : last
}

function routeSummary() {
  const routes = appState.settings.extractRoutes
  return formatRouteShortName(routes.simple && routes.simple.id)
    + ' / ' + formatRouteShortName(routes.complex && routes.complex.id)
}

function renderRouteEntryCard() {
  return el('section', { className: 'hl-settings-card hl-route-entry-card' }, [
    el('button', {
      type: 'button',
      className: 'hl-route-entry',
      onclick: openRoutePage,
    }, [
      el('span', { className: 'hl-route-entry-label', text: '扫描模型路由' }),
      el('span', { className: 'hl-route-entry-summary', text: '· ' + routeSummary() }),
      el('span', { className: 'hl-route-entry-arrow', text: '▸' }),
    ]),
  ])
}

function renderConfirmActionRow(armed, idleLabel, confirmLabel, onArm, onConfirm, onCancel) {
  return el('div', { className: 'hl-purge-row' }, [
    el('button', {
      type: 'button',
      className: 'hl-settings-maint-btn' + (armed ? ' is-danger' : ''),
      text: armed ? confirmLabel : idleLabel,
      onclick: () => {
        if (!armed) onArm()
        else onConfirm()
      },
    }),
    armed ? el('button', { type: 'button', className: 'hl-link-btn', text: '取消', onclick: onCancel }) : null,
  ])
}

function renderMaintenanceCard() {
  const storage = appState.settings.storage || {}
  const kvItems = [
    ['记忆库目录', storage.dataDir || '未提供'],
    ['提案队列目录', storage.proposalQueueDir || '未配置'],
    ['检索引擎', storage.searchEngine || 'lexical-v1'],
    ['采集配置文件', storage.configPath || '未配置'],
  ].map((pair) => el('div', { className: 'hl-storage-kv' }, [
    el('span', { className: 'hl-storage-k', text: pair[0] }),
    el('span', { className: 'hl-storage-v', text: pair[1] }),
  ]))
  const children = [
    el('div', { className: 'hl-settings-card-head' }, [
      el('h3', { className: 'hl-settings-kicker', text: '馆务与数据维护' }),
    ]),
    el('div', { className: 'hl-settings-maint-row' }, [
      el('button', {
        type: 'button',
        className: 'hl-settings-maint-btn',
        text: '运行状态与体检',
        onclick: runDiagnostics,
      }),
      renderConfirmActionRow(
        appState.haltedRecoveryArmed,
        '复位存储熔断状态',
        '确认复位 halted 并清理孤儿暂存',
        () => { appState.haltedRecoveryArmed = true; appState.maintNotice = ''; renderSettings() },
        runHaltedRecovery,
        () => { appState.haltedRecoveryArmed = false; renderSettings() },
      ),
      renderConfirmActionRow(
        appState.budgetRecoveryArmed,
        '核销未知预算状态',
        '确认核销 unknown 预算状态',
        () => { appState.budgetRecoveryArmed = true; appState.maintNotice = ''; renderSettings() },
        runBudgetRecovery,
        () => { appState.budgetRecoveryArmed = false; renderSettings() },
      ),
      renderConfirmActionRow(
        appState.purgeArmed,
        '清理全部流水账',
        '确认清理全部流水账',
        () => { appState.purgeArmed = true; appState.maintNotice = ''; renderSettings() },
        runPurgeFlow,
        () => { appState.purgeArmed = false; renderSettings() },
      ),
      el('button', {
        type: 'button',
        className: 'hl-settings-maint-btn',
        text: '导入备忘',
        onclick: openImportModal,
      }),
    ]),
  ]
  if (appState.diagOpen) {
    children.push(el('pre', {
      className: 'hl-diag-output' + (appState.diagError ? ' is-error' : ''),
      text: appState.diagError || appState.diagText || '读取中…',
    }))
  }
  if (appState.maintNotice) {
    children.push(el('div', { className: 'hl-settings-notice', role: 'status', text: appState.maintNotice }))
  }
  children.push(el('details', { className: 'hl-fold hl-storage-fold' }, [
    el('summary', { text: '底层目录与引擎信息' }),
    el('div', { className: 'hl-fold-body hl-storage-list' }, kvItems),
  ]))
  return el('section', { className: 'hl-settings-card' }, children)
}

async function runDiagnostics() {
  appState.diagOpen = true
  appState.diagError = ''
  appState.diagText = '读取中…'
  renderSettings()
  try {
    const [checkup, statusData] = await Promise.all([api('/checkup'), api('/status')])
    const counts = checkup.stats && checkup.stats.counts ? checkup.stats.counts : {}
    const lines = [
      '模式：' + (statusData.mode || 'standalone') + ' · epoch=' + String(statusData.epoch ?? 0),
      '条目：' + (Object.keys(counts).map((key) => key + '=' + counts[key]).join(' ') || '无'),
      '冲突对：' + Number(checkup.conflictScan && checkup.conflictScan.matchedPairs || 0),
      '重复组：' + (Array.isArray(checkup.duplicates) ? checkup.duplicates.length : 0),
      '已过期候选：' + (Array.isArray(checkup.expiredCandidates) ? checkup.expiredCandidates.length : 0),
      '候选积压：' + (Array.isArray(checkup.candidateBacklog) ? checkup.candidateBacklog.length : 0),
    ]
    appState.diagText = lines.join('\n')
  } catch (err) {
    appState.diagError = '体检失败：' + errorText(err)
  }
  renderSettings()
}

async function runHaltedRecovery() {
  appState.haltedRecoveryArmed = false
  appState.maintNotice = '正在复位存储熔断状态…'
  renderSettings()
  try {
    const result = await apiPost('/recovery/halted', {
      confirm: true,
      cleanupOrphanTmp: true,
      reason: 'ui manual halted recovery',
    })
    appState.maintNotice = '熔断复位完成：' + plainText(result.note || result.state || '已恢复')
    await loadData({ silent: true })
  } catch (err) {
    appState.maintNotice = '熔断复位失败：' + errorText(err)
  }
  if (appState.settingsOpen) renderSettings()
}

async function runBudgetRecovery() {
  appState.budgetRecoveryArmed = false
  appState.maintNotice = '正在核销未知预算状态…'
  renderSettings()
  try {
    const result = await apiPost('/recovery/budget', {
      confirm: true,
      resolvedUsd: 0,
      reason: 'ui manual budget reconcile',
    })
    appState.maintNotice = '预算核销完成：' + plainText(result.note || result.state || '已恢复')
  } catch (err) {
    appState.maintNotice = '预算核销失败：' + errorText(err)
  }
  if (appState.settingsOpen) renderSettings()
}

async function runPurgeFlow() {
  appState.purgeArmed = false
  appState.maintNotice = '正在清理未锁定的失效/归档流水账…'
  renderSettings()
  try {
    const result = await apiPost('/purge', { confirm: true, flowOnly: true })
    appState.maintNotice = '清理完成：移除 ' + Number(result.removed || 0) + ' 条，剩余 '
      + Number(result.remaining || 0) + ' 条' + (result.note ? '；' + plainText(result.note) : '')
    await loadData({ silent: true })
  } catch (err) {
    appState.maintNotice = '清理失败：' + errorText(err)
  }
  if (appState.settingsOpen) renderSettings()
}

function routeDraftFromSettings() {
  const routes = normalizeExtractRoutesUi(appState.settings.extractRoutes)
  return {
    mode: routes.mode === 'three_tier' ? 'three_tier' : 'two_tier',
    simple: { id: routes.simple.id, reasoningEffort: 'high' },
    complex: { id: routes.complex.id, reasoningEffort: 'low' },
    hardest: { id: routes.hardest.id, reasoningEffort: 'low' },
  }
}

async function openRoutePage() {
  appState.settingsPage = 'route'
  appState.routeError = ''
  appState.routeNotice = ''
  appState.routeCatalogError = ''
  appState.routeDraft = routeDraftFromSettings()
  renderSettings()
  await loadModelCatalog()
}

async function loadModelCatalog() {
  appState.routeLoading = true
  appState.routeCatalogError = ''
  renderSettings()
  try {
    const data = await standaloneApi('/models')
    appState.routeModels = data
    if (!appState.routeDraft) appState.routeDraft = routeDraftFromSettings()
  } catch (err) {
    appState.routeModels = null
    appState.routeCatalogError = errorText(err)
  } finally {
    appState.routeLoading = false
    if (appState.settingsOpen && appState.settingsPage === 'route') renderSettings()
  }
}

function routeModelById(id) {
  const list = appState.routeModels && Array.isArray(appState.routeModels.models) ? appState.routeModels.models : []
  return list.find((model) => model.id === id) || null
}

function routeTierPriceText(tier) {
  const draft = appState.routeDraft
  const model = draft && routeModelById(draft[tier].id)
  if (!model) return '未注册或未通过公开单价/推理级别门禁'
  return formatMillionPrice(model.inputPerMillion) + ' 输入 / '
    + formatMillionPrice(model.outputPerMillion) + ' 输出 · 每百万 tokens'
}

function routeTierSelect(tier, label, note) {
  const draft = appState.routeDraft
  const models = appState.routeModels && Array.isArray(appState.routeModels.models) ? appState.routeModels.models : []
  const currentId = draft[tier].id
  const eligible = models.filter((model) => Array.isArray(model.eligibleTiers) && model.eligibleTiers.includes(tier))
  const hasCurrent = eligible.some((model) => model.id === currentId)
  const select = el('select', { className: 'hl-settings-select hl-route-select', 'aria-label': label + '模型' })
  if (!hasCurrent) {
    select.appendChild(el('option', {
      value: currentId,
      className: 'hl-option-missing',
      selected: true,
      text: '⚠ ' + currentId + ' · 网关未注册或未通过门禁（标灰）',
    }))
  }
  for (const model of eligible) {
    select.appendChild(el('option', {
      value: model.id,
      selected: model.id === currentId,
      text: model.id + ' · ' + formatMillionPrice(model.inputPerMillion) + ' / '
        + formatMillionPrice(model.outputPerMillion) + ' 每百万',
    }))
  }
  const priceNote = el('div', {
    className: 'hl-route-price' + (routeModelById(currentId) ? '' : ' is-missing'),
    text: routeTierPriceText(tier),
  })
  select.addEventListener('change', () => {
    draft[tier].id = select.value
    const selectedModel = routeModelById(select.value)
    priceNote.textContent = routeTierPriceText(tier)
    priceNote.classList.toggle('is-missing', !selectedModel)
  })
  return el('div', { className: 'hl-route-tier' }, [
    el('div', { className: 'hl-route-tier-head' }, [
      el('span', { className: 'hl-route-tier-label', text: label }),
      el('span', { className: 'hl-route-tier-note', text: note }),
    ]),
    select,
    priceNote,
  ])
}

function renderRoutePage() {
  if (!settingsEls) return
  const page = clearNode(settingsEls.routePage)
  page.appendChild(el('button', {
    type: 'button',
    className: 'hl-route-back',
    text: '← 返回设置',
    onclick: () => {
      appState.settingsPage = 'main'
      appState.routeError = ''
      renderSettings()
    },
  }))
  page.appendChild(el('h3', { className: 'hl-route-title', text: '扫描模型路由' }))
  page.appendChild(el('p', {
    className: 'hl-meta',
    text: '实时读取本机 Magpie 网关；仅列出具备公开单价与可用 reasoning_effort 的精确模型 ID，保存前由服务端复验并原子写盘。',
  }))
  if (appState.routeLoading) {
    page.appendChild(el('div', { className: 'hl-route-loading', role: 'status', text: '正在读取 Magpie 模型目录与价格门禁…' }))
    return
  }
  if (appState.routeCatalogError) {
    page.appendChild(el('div', { className: 'hl-inline-error', role: 'status', text: appState.routeCatalogError }))
    page.appendChild(el('button', { type: 'button', className: 'hl-btn sm', text: '重新读取模型目录', onclick: loadModelCatalog }))
    return
  }
  if (!appState.routeModels) {
    page.appendChild(el('div', { className: 'hl-meta', text: '等待模型目录。' }))
    return
  }
  if (!appState.routeDraft) appState.routeDraft = routeDraftFromSettings()
  const draft = appState.routeDraft
  page.appendChild(el('div', { className: 'hl-route-tier-list' }, [
    routeTierSelect('simple', '轻量档（日常简单窗）', '默认 deepseek/deepseek-flash · reasoning_effort=high'),
    routeTierSelect('complex', '深析档（复杂优先）', '默认 deepseek/deepseek-v4-pro · reasoning_effort=low'),
  ]))
  const hardestOn = draft.mode === 'three_tier'
  const hardestToggle = el('button', {
    type: 'button',
    role: 'switch',
    className: 'hl-source-switch hl-hardest-switch' + (hardestOn ? ' is-on' : ''),
    'aria-checked': hardestOn ? 'true' : 'false',
    'aria-label': '极难档总开关',
    onclick: () => {
      draft.mode = draft.mode === 'three_tier' ? 'two_tier' : 'three_tier'
      renderRoutePage()
    },
  }, el('span', { className: 'hl-source-switch-knob', 'aria-hidden': 'true' }))
  page.appendChild(el('div', { className: 'hl-hardest-row' }, [
    el('div', null, [
      el('div', { className: 'hl-route-tier-label', text: '极难档独立总开关' }),
      el('div', {
        className: 'hl-route-tier-note',
        text: hardestOn ? '已开启 → three_tier' : '默认关闭 → two_tier',
      }),
    ]),
    hardestToggle,
  ]))
  page.appendChild(routeTierSelect('hardest', '极难档（备用少用）', '默认 google/models/gemini-4-neon · reasoning_effort=low'))
  page.appendChild(el('div', { className: 'hl-route-actions' }, [
    el('button', { type: 'button', className: 'hl-btn primary', text: '保存路由', onclick: saveRouteSettings }),
    el('span', { className: 'hl-meta', text: '写入 config.json 的 extract_routes 前会自动备份。' }),
  ]))
  if (appState.routeError) page.appendChild(el('div', { className: 'hl-inline-error', role: 'status', text: appState.routeError }))
  if (appState.routeNotice) page.appendChild(el('div', { className: 'hl-settings-notice', role: 'status', text: appState.routeNotice }))
  const catalogBox = el('div', { className: 'hl-model-catalog' })
  catalogBox.appendChild(el('div', { className: 'hl-model-catalog-title', text: '网关合格模型（' + appState.routeModels.models.length + '）' }))
  if (!appState.routeModels.models.length) {
    catalogBox.appendChild(el('div', { className: 'hl-meta', text: '当前没有通过公开单价与推理级别门禁的模型。' }))
  } else {
    for (const model of appState.routeModels.models) {
      catalogBox.appendChild(el('div', { className: 'hl-model-item' }, [
        el('div', { className: 'hl-model-id', text: model.id }),
        el('div', {
          className: 'hl-model-prices',
          text: formatMillionPrice(model.inputPerMillion) + ' 输入 / '
            + formatMillionPrice(model.outputPerMillion) + ' 输出 · 每百万 tokens',
        }),
        el('div', {
          className: 'hl-model-tiers',
          text: (model.eligibleTiers || []).map((tier) => ({ simple: '轻量', complex: '深析', hardest: '极难' }[tier] || tier)).join(' · '),
        }),
      ]))
    }
  }
  page.appendChild(catalogBox)
}

async function saveRouteSettings() {
  const draft = appState.routeDraft
  if (!draft) return
  appState.routeError = ''
  appState.routeNotice = ''
  renderRoutePage()
  try {
    const data = await standalonePost('/settings', {
      extractRoutes: {
        mode: draft.mode,
        simple: { id: draft.simple.id, reasoningEffort: 'high' },
        complex: { id: draft.complex.id, reasoningEffort: 'low' },
        hardest: { id: draft.hardest.id, reasoningEffort: 'low' },
      },
    })
    applySettingsData(data, { rerender: false })
    appState.routeNotice = '路由已保存并完成服务端复验'
    status('扫描模型路由已保存', false)
    appState.settingsPage = 'main'
    renderSettings()
  } catch (err) {
    appState.routeError = errorText(err)
    renderRoutePage()
  }
}
