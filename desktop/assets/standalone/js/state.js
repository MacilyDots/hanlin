// Centralized standalone UI state, localStorage preference persistence,
// typography application, server data/settings sync, and notification helpers.
import {
  VIZ_SHELL_STATE, PREFS_STORAGE_KEY, LEGACY_PREFS_KEY, THEME_KEY, LAST_VIEW_KEY,
  FONT_OPTIONS, VIEW_OPTIONS, DEFAULT_TYPOGRAPHY,
  sanitizeTypography, normalizeExtractRoutesUi, normalizePeriodicScanUi, presentEntryLocal, errorText,
} from './tokens.js'
import { api, standaloneApi, standalonePost } from './api.js'

export function loadLocalTypography() {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY)
    if (raw) return sanitizeTypography(JSON.parse(raw))
    const legacy = window.localStorage.getItem(LEGACY_PREFS_KEY)
    if (legacy) return sanitizeTypography(JSON.parse(legacy))
  } catch {}
  let legacyTheme = 'light'
  try {
    const storedTheme = window.localStorage.getItem(THEME_KEY)
    if (storedTheme === 'dark' || storedTheme === 'light') legacyTheme = storedTheme
  } catch {}
  return sanitizeTypography({
    theme: legacyTheme,
    size: DEFAULT_TYPOGRAPHY.size,
    font: DEFAULT_TYPOGRAPHY.font,
    customFont: '',
    defaultView: DEFAULT_TYPOGRAPHY.defaultView,
  })
}

export function saveLocalTypography(prefs) {
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs))
    window.localStorage.setItem(THEME_KEY, prefs.theme)
  } catch {}
}

export function loadLastView() {
  try {
    const value = window.localStorage.getItem(LAST_VIEW_KEY)
    if (VIEW_OPTIONS.some((option) => option.value === value)) return value
  } catch {}
  return ''
}

export function saveLastView(view) {
  try { window.localStorage.setItem(LAST_VIEW_KEY, view) } catch {}
}

export function mediaQueryDark() {
  try { return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) } catch { return false }
}

export function effectiveTheme(preference) {
  if (preference === 'system') return mediaQueryDark() ? 'dark' : 'light'
  return preference === 'dark' ? 'dark' : 'light'
}

export function syncVizShell(view) {
  // 星图 / 书脊墙 / 卷宗共用同一套玄青夜阁母版壳，仅记录当前视图，不切换明暗底色。
  document.documentElement.setAttribute('data-hl-viz', VIZ_SHELL_STATE)
  document.documentElement.setAttribute('data-hl-view', view || 'stars')
  if (document.body) {
    document.body.setAttribute('data-hl-viz', VIZ_SHELL_STATE)
    document.body.setAttribute('data-hl-view', view || 'stars')
  }
}

let currentPrefs = loadLocalTypography()
const initialLastView = loadLastView()

export function getCurrentPrefs() {
  return currentPrefs
}

export const appState = {
  mounted: false,
  loaded: false,
  loading: false,
  loadError: '',
  entries: [],
  counts: { active: 0, candidate: 0, locked: 0, archived: 0, superseded: 0, invalid: 0 },
  total: 0,
  projectRoots: [],
  knownProjects: [],
  view: initialLastView || currentPrefs.defaultView || 'stars',
  statusFilter: 'all',
  layerFilter: '',
  searchQ: '',
  expandedCards: {},
  selectedIds: {},
  detailId: null,
  detailMode: null,
  detailState: null,
  settingsLoaded: false,
  settingsLoadStarted: false,
  settings: {
    typography: currentPrefs,
    discoverySources: [],
    periodicScan: normalizePeriodicScanUi(null),
    extractRoutes: normalizeExtractRoutesUi(null),
    routeMode: 'two_tier',
    storage: { dataDir: '', proposalQueueDir: '', searchEngine: '', configPath: '' },
  },
  settingsOpen: false,
  settingsPage: 'main',
  expandedSources: {},
  sourceBusyKey: '',
  sourceErrors: {},
  periodicBusy: false,
  periodicError: '',
  routeLoading: false,
  routeError: '',
  routeModels: null,
  routeCatalogError: '',
  routeDraft: null,
  routeNotice: '',
  diagOpen: false,
  diagText: '',
  diagError: '',
  purgeArmed: false,
  haltedRecoveryArmed: false,
  budgetRecoveryArmed: false,
  maintNotice: '',
  createOpen: false,
  importOpen: false,
  scan: {
    open: false,
    selected: { dsh: true, antigravity: true, codex: true, chatgpt: true },
    preview: null,
    busy: false,
    submitting: false,
    job: null,
    error: '',
    notice: '',
    abort: null,
    maxUsd: '',
    maxWindows: '',
  },
}

let extractRunning = false
let persistTimer = 0
let toastTimer = 0
let viewCleanup = null
let starControl = null

const callbacks = {
  renderApp: () => {},
  renderDetail: () => {},
  closeDetail: () => {},
  renderSettings: () => {},
  syncSettingsControls: () => {},
}

export function setRenderCallbacks(next) {
  Object.assign(callbacks, next)
}

export function requestRenderApp() { callbacks.renderApp() }
export function requestRenderDetail() { callbacks.renderDetail() }
export function requestCloseDetail() { callbacks.closeDetail() }
export function requestRenderSettings() { callbacks.renderSettings() }
export function requestSyncSettingsControls() { callbacks.syncSettingsControls() }

export function setViewCleanup(fn) { viewCleanup = fn }
export function runViewCleanup() {
  if (typeof viewCleanup === 'function') {
    try { viewCleanup() } catch {}
  }
  viewCleanup = null
  starControl = null
}

export function setStarControl(ctrl) { starControl = ctrl }
export function getStarControl() { return starControl }

export function setExtractRunning(running) { extractRunning = Boolean(running) }
export function isExtractRunning() { return extractRunning }

export function status(text, bad, persist) {
  const banner = document.getElementById('hanlin-connection')
  if (!banner) return
  if (toastTimer) {
    window.clearTimeout(toastTimer)
    toastTimer = 0
  }
  banner.textContent = text || ''
  banner.hidden = !text
  banner.setAttribute('data-state', bad ? 'bad' : 'ok')
  if (text && !bad && !persist) {
    toastTimer = window.setTimeout(() => {
      toastTimer = 0
      banner.hidden = true
    }, 3600)
  }
}

export function fail(err) {
  const text = errorText(err)
  const fatal = document.getElementById('hanlin-fatal')
  if (fatal) {
    fatal.hidden = false
    fatal.textContent = '独立审阅台挂载失败：' + text
  }
  status('界面初始化失败，请关闭窗口后重新打开。', true, true)
}

const DEFAULT_UI_SANS = '"Segoe UI", "Microsoft YaHei UI", "PingFang SC", system-ui, -apple-system, sans-serif'

export function applyTypography(nextInput, options = {}) {
  const next = sanitizeTypography(nextInput)
  currentPrefs = next
  const rootEl = document.documentElement
  rootEl.dataset.theme = effectiveTheme(next.theme)
  rootEl.dataset.themePref = next.theme
  const preset = FONT_OPTIONS.find((option) => option.id === next.font) || FONT_OPTIONS[0]
  const stack = next.customFont ? (`"${next.customFont}", ${preset.stack}`) : preset.stack
  const uiStack = (next.customFont || next.font !== 'song') ? stack : DEFAULT_UI_SANS
  rootEl.style.setProperty('--hl-font-size-body', next.size + 'px')
  rootEl.style.setProperty('--hl-font-body', stack)
  rootEl.style.setProperty('--font-body', stack)
  rootEl.style.setProperty('--font-serif', stack)
  rootEl.style.setProperty('--font-sans', uiStack)
  saveLocalTypography(next)
  appState.settings.typography = next
  if (options.rerender === true && appState.mounted) requestRenderApp()
  return next
}

function schedulePersistPrefs() {
  if (persistTimer) window.clearTimeout(persistTimer)
  persistTimer = window.setTimeout(() => {
    persistTimer = 0
    standalonePost('/settings', { typography: currentPrefs }).then((data) => {
      if (data && data.typography) {
        appState.settings.typography = sanitizeTypography(data.typography)
      }
    }).catch((err) => {
      status('保存阅读设置失败：' + errorText(err), true)
    })
  }, 180)
}

export function commitTypography(patch, options = {}) {
  const next = { ...currentPrefs, ...(patch || {}) }
  applyTypography(next, { rerender: options.rerender === true })
  if (options.persist !== false) schedulePersistPrefs()
  if (appState.settingsOpen) requestSyncSettingsControls()
  return next
}

export function applyView(view, opts) {
  const valid = VIEW_OPTIONS.some((option) => option.value === view) ? view : 'stars'
  if (appState.detailId) requestCloseDetail()
  appState.view = valid
  syncVizShell(valid)
  if (!opts || opts.remember !== false) saveLastView(valid)
  if (appState.mounted) requestRenderApp()
}

export function applySettingsData(data, options = {}) {
  if (!data || typeof data !== 'object') return
  if (data.typography && typeof data.typography === 'object') {
    applyTypography(data.typography, { rerender: false })
  }
  appState.settingsLoaded = true
  appState.settings.typography = currentPrefs
  appState.settings.discoverySources = Array.isArray(data.discoverySources)
    ? data.discoverySources : appState.settings.discoverySources
  if (data.periodicScan || data.periodic_scan) {
    appState.settings.periodicScan = normalizePeriodicScanUi(data.periodicScan || data.periodic_scan)
  }
  appState.settings.extractRoutes = normalizeExtractRoutesUi(data.extractRoutes || data.extract_routes)
  appState.settings.routeMode = appState.settings.extractRoutes.mode
  if (data.storage && typeof data.storage === 'object') appState.settings.storage = data.storage
  if (options.applyDefaultView === true && !loadLastView() && data.defaultView) {
    appState.view = VIEW_OPTIONS.some((option) => option.value === data.defaultView)
      ? data.defaultView : 'stars'
  }
  if (options.rerender === true && appState.mounted) requestRenderApp()
  if (appState.settingsOpen) requestRenderSettings()
}

export async function loadServerSettings(options = {}) {
  try {
    const data = await standaloneApi('/settings')
    applySettingsData(data, {
      applyDefaultView: options.applyDefaultView === true,
      rerender: options.rerender === true,
    })
    return data
  } catch (err) {
    if (!options.silent) status('读取设置失败：' + errorText(err), true)
    return null
  }
}

export function defaultProjectId() {
  if (appState.projectRoots.length && appState.projectRoots[0].projectId) return appState.projectRoots[0].projectId
  if (appState.knownProjects.length) return appState.knownProjects[0]
  return ''
}

function updateKnownProjects(statusData) {
  const projects = {}
  for (const root of appState.projectRoots) if (root && root.projectId) projects[root.projectId] = true
  for (const id of appState.knownProjects) if (id) projects[id] = true
  for (const entry of appState.entries) if (entry && entry.projectId) projects[entry.projectId] = true
  if (statusData && Array.isArray(statusData.knownProjects)) {
    for (const id of statusData.knownProjects) if (typeof id === 'string' && id) projects[id] = true
  }
  appState.knownProjects = Object.keys(projects)
}

export async function loadData(options = {}) {
  if (appState.loading) return
  appState.loading = true
  if (!appState.loaded && !options.silent) requestRenderApp()
  try {
    const [statusData, listData] = await Promise.all([api('/status'), api('/list?limit=200&status=all')])
    const rawEntries = Array.isArray(listData.entries) ? listData.entries : []
    appState.entries = rawEntries.map(presentEntryLocal)
    appState.counts = listData.counts && typeof listData.counts === 'object' ? listData.counts : appState.counts
    appState.total = Number.isFinite(Number(listData.total)) ? Number(listData.total) : appState.entries.length
    appState.projectRoots = Array.isArray(statusData.projectRoots) ? statusData.projectRoots : []
    updateKnownProjects(statusData)
    appState.loaded = true
    appState.loadError = ''
  } catch (err) {
    appState.loadError = errorText(err)
    if (!options.silent) status('读取记忆失败：' + appState.loadError, true)
  } finally {
    appState.loading = false
    if (appState.mounted) {
      requestRenderApp()
      if (appState.detailId) requestRenderDetail()
    }
  }
}

export async function refreshAll() {
  status('正在刷新…', false, true)
  await loadServerSettings({ silent: true })
  await loadData({ silent: true })
  status(appState.loadError ? ('刷新失败：' + appState.loadError) : '已刷新', Boolean(appState.loadError))
}
