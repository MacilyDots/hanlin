// Native ESM entry point for Hanlin standalone review console.
// Zero build chain, zero host-shell wrapper, zero third-party runtime dependencies.
import {
  BRAND_LOGO_SRC, VIEW_OPTIONS, filterActiveSurfaceEntries,
} from './tokens.js'
import {
  clearNode, el, createHlLineIcon, buildHeaderMetric, makeBrandLogo, closeSimpleModal,
} from './dom.js'
import {
  appState, getCurrentPrefs, syncVizShell, status, fail,
  applyTypography, applyView, loadData, loadServerSettings, refreshAll,
  runViewCleanup, getStarControl, setRenderCallbacks, isExtractRunning,
} from './state.js'
import { renderStarView, initStarMap } from './star-map.js'
import { renderSpineWall, initShelfWall } from './spine-wall.js'
import {
  renderDossierView, renderDetail, closeDetail, openCreateModal,
} from './dossier-view.js'
import {
  openSettingsDrawer, closeSettingsDrawer, renderSettings, syncSettingsControls,
} from './settings.js'
import { openScanModal, closeScanModal, pollExtractStatus } from './scan-wizard.js'
import { openCommandPalette } from './command-palette.js'
import { handleTopDialogEscape, searchIconSvg } from './primitives.js'

let initialWindowFallbackDone = false
let appEl = null
let sse = null
let extractPollTimer = 0

function applyInitialWideWindowFallback() {
  if (initialWindowFallbackDone) return
  initialWindowFallbackDone = true
  try {
    const availWidth = Number(window.screen && window.screen.availWidth) || 0
    const availHeight = Number(window.screen && window.screen.availHeight) || 0
    if (window.outerWidth < 1180 && availWidth >= 1200) {
      const width = Math.min(1380, availWidth - 80)
      const height = Math.min(880, availHeight - 80)
      window.resizeTo(width, height)
      window.moveTo(
        Math.max(0, Math.round((availWidth - width) / 2)),
        Math.max(0, Math.round((availHeight - height) / 2)),
      )
    }
  } catch {}
}

function viewSwitch() {
  return el('div', { className: 'hl-view-switch', role: 'tablist', 'aria-label': '视图切换' },
    VIEW_OPTIONS.map((option) => el('button', {
      type: 'button',
      role: 'tab',
      className: 'hl-view-btn' + (appState.view === option.value ? ' is-active' : ''),
      'aria-selected': appState.view === option.value ? 'true' : 'false',
      dataset: { view: option.value },
      text: option.label,
      onclick: () => applyView(option.value),
    })))
}

function renderHeader() {
  const titleRow = el('div', { className: 'hl-app-brand' }, [
    makeBrandLogo(),
    el('div', { className: 'hl-app-brand-text' }, [
      el('div', { className: 'hl-app-title', text: '翰林院' }),
    ]),
  ])
  const actions = el('div', { className: 'hl-top-actions' }, [
    el('button', {
      type: 'button',
      className: 'wc-cmd-trigger',
      title: '打开令匣指令台 (Ctrl+K)',
      'aria-label': '打开令匣指令台',
      onclick: openCommandPalette,
    }, [
      searchIconSvg(),
      el('span', { className: 'wc-cmd-trigger-text', text: '令匣' }),
    ]),
    el('button', {
      type: 'button',
      className: 'hl-icon-btn hl-header-icon-btn hl-settings-btn',
      title: '翰林设置',
      'aria-label': '设置',
      'aria-expanded': appState.settingsOpen ? 'true' : 'false',
      id: 'hlSettingsToggleBtn',
      onclick: () => {
        if (appState.settingsOpen) closeSettingsDrawer()
        else openSettingsDrawer()
      },
    }, [createHlLineIcon('settings')]),
  ])
  return el('header', { className: 'hl-app-header' }, [
    titleRow,
    el('div', { className: 'hl-header-center' }, [viewSwitch()]),
    el('div', { className: 'hl-header-right' }, [actions]),
  ])
}

function renderPendingBanner() {
  const candidate = Number(appState.counts.candidate || 0)
  if (candidate <= 0) return null
  return el('button', {
    type: 'button',
    className: 'hl-pending-banner',
    onclick: () => {
      appState.statusFilter = 'candidate'
      appState.layerFilter = ''
      appState.searchQ = ''
      appState.selectedIds = {}
      applyView('dossiers')
    },
  }, [
    el('span', { className: 'hl-pending-dot', 'aria-hidden': 'true' }),
    el('span', { text: '当前有 ' + candidate + ' 条待审核记忆' }),
    el('span', { className: 'hl-pending-arrow', text: '→ 立即批阅' }),
  ])
}

function renderMainView() {
  if (!appState.loaded && appState.loading) {
    return el('section', { className: 'hl-view-card hl-loading-card' }, [
      el('img', {
        className: 'hl-loading-mark',
        src: BRAND_LOGO_SRC,
        alt: '',
        width: '46',
        height: '46',
        draggable: 'false',
        'aria-hidden': 'true',
      }),
      el('div', { text: '正在展卷…' }),
    ])
  }
  if (!appState.loaded && appState.loadError) {
    return el('section', { className: 'hl-view-card hl-view-error' }, [
      el('h2', { text: '暂时无法读取翰林记忆库' }),
      el('p', { text: appState.loadError }),
      el('button', { type: 'button', className: 'hl-btn primary', text: '重试', onclick: () => loadData() }),
    ])
  }
  const errorBar = appState.loadError
    ? el('div', { className: 'hl-inline-error', role: 'status', text: appState.loadError })
    : null
  let body
  if (appState.view === 'spines') body = renderSpineWall(filterActiveSurfaceEntries(appState.entries))
  else if (appState.view === 'dossiers') body = renderDossierView()
  else body = renderStarView(filterActiveSurfaceEntries(appState.entries))
  return el('section', { className: 'hl-view-stage hl-view-stage-' + appState.view }, [errorBar, body])
}

export function renderApp() {
  if (!appEl) return
  syncVizShell(appState.view)
  runViewCleanup()
  clearNode(appEl)
  appEl.appendChild(renderHeader())
  const pending = renderPendingBanner()
  if (pending) appEl.appendChild(pending)
  const main = renderMainView()
  appEl.appendChild(main)
  if (appState.view === 'stars') {
    const canvas = main.querySelector('.hl-star-canvas')
    if (canvas) initStarMap(canvas, main)
  } else if (appState.view === 'spines') {
    const shelf = main.querySelector('.hl-spine-view')
    if (shelf) initShelfWall(shelf)
  }
}

function connectEvents() {
  if (typeof window.EventSource !== 'function') return
  try { if (sse) sse.close() } catch {}
  sse = new window.EventSource('/api/events', { withCredentials: true })
  sse.onopen = () => { status('', false) }
  sse.onerror = () => { status('审阅台连接中断，正在重连…', true, true) }
}

function boot() {
  try {
    applyInitialWideWindowFallback()
    try { window.history.replaceState(null, '', window.location.pathname) } catch {}
    syncVizShell(appState.view)

    setRenderCallbacks({
      renderApp,
      renderDetail,
      closeDetail,
      renderSettings,
      syncSettingsControls,
    })

    appEl = document.getElementById('hlStandaloneApp')
    if (!appEl) {
      appEl = el('div', { id: 'hlStandaloneApp', className: 'hl-app' })
      document.body.appendChild(appEl)
    }

    appState.mounted = true
    applyTypography(getCurrentPrefs())
    renderApp()
    loadData()
    loadServerSettings({ applyDefaultView: true, rerender: true, silent: true }).then(() => {
      renderApp()
    })

    connectEvents()
    window.addEventListener('pageshow', (event) => {
      if (event && event.persisted) connectEvents()
    })
    extractPollTimer = window.setInterval(pollExtractStatus, 1500)
    window.addEventListener('beforeunload', (event) => {
      if (!isExtractRunning()) return
      event.preventDefault()
      event.returnValue = ''
    })

    try {
      const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null
      const onSystemThemeChange = () => {
        const prefs = getCurrentPrefs()
        if (prefs.theme !== 'system') return
        applyTypography(prefs, { rerender: true })
      }
      if (media && typeof media.addEventListener === 'function') media.addEventListener('change', onSystemThemeChange)
      else if (media && typeof media.addListener === 'function') media.addListener(onSystemThemeChange)
    } catch {}

    document.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && String(event.key || '').toLowerCase() === 'k') {
        event.preventDefault()
        openCommandPalette()
        return
      }
      if (event.key !== 'Escape') return
      if (handleTopDialogEscape()) return
      if (document.getElementById('hlScanModal')) { closeScanModal(); return }
      if (document.getElementById('hlCreateModal')) { closeSimpleModal('hlCreateModal'); appState.createOpen = false; return }
      if (document.getElementById('hlImportModal')) { closeSimpleModal('hlImportModal'); appState.importOpen = false; return }
      if (appState.detailId) { closeDetail(); return }
      if (appState.settingsOpen) { closeSettingsDrawer(); return }
      const starControl = getStarControl()
      if (appState.view === 'stars' && starControl && starControl.escape && starControl.escape()) return
    })

    window.__hanlinStandalone = {
      mounted: true,
      state: appState,
      refresh: refreshAll,
      dispose: () => {
        appState.mounted = false
        if (extractPollTimer) { window.clearInterval(extractPollTimer); extractPollTimer = 0 }
        try { if (sse) sse.close() } catch {}
        sse = null
        runViewCleanup()
        closeDetail()
        closeScanModal()
        closeSettingsDrawer()
      },
    }
  } catch (err) {
    fail(err)
  }
}

boot()
