// Wangchao "令匣" (Command Palette): Ctrl+K / Cmd+K instant keyboard navigation & memory search.
import { LAYER_LABELS, plainText } from './tokens.js'
import { clearNode, el } from './dom.js'
import { appState, applyView, refreshAll } from './state.js'
import { openSettingsDrawer } from './settings.js'
import { openScanModal } from './scan-wizard.js'
import { openCreateModal, openDetail } from './dossier-view.js'
import { openOnboardingWizard } from './onboarding-wizard.js'
import { pushDialog, popDialog, searchIconSvg } from './primitives.js'

const PALETTE_ID = 'wcCommandPalette'
let paletteEls = null
let activeIndex = 0
let currentItems = []
let currentQuery = ''

function buildItems(query) {
  const q = String(query || '').trim().toLowerCase()
  const actions = [
    { group: '调度', id: 'onboard', title: '接入本机工具（入阁引导）', meta: '探测 11 类适配器', run: () => openOnboardingWizard() },
    { group: '调度', id: 'scan', title: '扫描对话', meta: '增量采集', run: () => openScanModal() },
    { group: '调度', id: 'create', title: '新建记忆', meta: '写入档案', run: () => openCreateModal() },
    { group: '调度', id: 'settings', title: '翰林设置', meta: '阅读 / 采集 / 路由', run: () => openSettingsDrawer() },
    { group: '调度', id: 'refresh', title: '刷新卷库', meta: '重新读取', run: () => refreshAll() },
  ]
  const views = [
    { group: '视图', id: 'view-stars', title: '星图', meta: '有机星海', run: () => applyView('stars') },
    { group: '视图', id: 'view-spines', title: '书脊墙', meta: '分类书架', run: () => applyView('spines') },
    { group: '视图', id: 'view-dossiers', title: '卷宗', meta: '列表审阅', run: () => applyView('dossiers') },
    {
      group: '视图',
      id: 'view-pending',
      title: '直达待审核批阅',
      meta: Number(appState.counts.candidate || 0) + ' 条待审',
      run: () => {
        appState.statusFilter = 'candidate'
        appState.layerFilter = ''
        appState.searchQ = ''
        appState.selectedIds = {}
        applyView('dossiers')
      },
    },
  ]

  const matchItem = (item) => !q
    || item.title.toLowerCase().includes(q)
    || String(item.meta || '').toLowerCase().includes(q)
    || String(item.group || '').toLowerCase().includes(q)

  const filteredActions = actions.filter(matchItem)
  const filteredViews = views.filter(matchItem)

  const entries = Array.isArray(appState.entries) ? appState.entries : []
  const memoryHits = []
  for (const entry of entries) {
    if (memoryHits.length >= (q ? 8 : 4)) break
    const title = plainText(entry.title || entry.summary || entry.id || '未命名记忆')
    const summary = plainText(entry.summary || entry.body || '')
    const layer = LAYER_LABELS[entry.layer] || entry.layer || ''
    if (q && !title.toLowerCase().includes(q) && !summary.toLowerCase().includes(q) && !layer.toLowerCase().includes(q)) {
      continue
    }
    memoryHits.push({
      group: '即检记忆',
      id: 'mem-' + entry.id,
      title: title.slice(0, 48),
      meta: layer,
      run: () => {
        if (typeof openDetail === 'function') openDetail(entry.id)
      },
    })
  }

  return [...filteredActions, ...filteredViews, ...memoryHits]
}

function renderList() {
  if (!paletteEls) return
  currentItems = buildItems(currentQuery)
  if (activeIndex >= currentItems.length) activeIndex = Math.max(0, currentItems.length - 1)
  clearNode(paletteEls.list)

  if (currentItems.length === 0) {
    paletteEls.list.appendChild(el('div', { className: 'wc-cmd-empty', text: '未找到匹配的指令或记忆' }))
    return
  }

  let lastGroup = ''
  currentItems.forEach((item, idx) => {
    if (item.group !== lastGroup) {
      lastGroup = item.group
      paletteEls.list.appendChild(el('div', { className: 'wc-cmd-group-label', text: item.group }))
    }
    const row = el('button', {
      type: 'button',
      role: 'option',
      className: 'wc-cmd-item' + (idx === activeIndex ? ' is-active' : ''),
      'aria-selected': idx === activeIndex ? 'true' : 'false',
      dataset: { cmdIdx: String(idx) },
      onmouseenter: () => {
        activeIndex = idx
        syncActiveRow()
      },
      onclick: () => executeItem(item),
    }, [
      el('span', { className: 'wc-cmd-item-title', text: item.title }),
      item.meta ? el('span', { className: 'wc-cmd-item-meta', text: item.meta }) : null,
    ])
    paletteEls.list.appendChild(row)
  })
}

function syncActiveRow() {
  if (!paletteEls) return
  paletteEls.list.querySelectorAll('.wc-cmd-item').forEach((node) => {
    const idx = Number(node.dataset.cmdIdx)
    const active = idx === activeIndex
    node.classList.toggle('is-active', active)
    node.setAttribute('aria-selected', active ? 'true' : 'false')
    if (active && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' })
    }
  })
}

function executeItem(item) {
  closeCommandPalette()
  if (item && typeof item.run === 'function') item.run()
}

export function isCommandPaletteOpen() {
  return Boolean(document.getElementById(PALETTE_ID))
}

export function closeCommandPalette() {
  popDialog(PALETTE_ID)
  if (paletteEls && paletteEls.backdrop && paletteEls.backdrop.parentNode) {
    paletteEls.backdrop.parentNode.removeChild(paletteEls.backdrop)
  }
  paletteEls = null
  currentQuery = ''
  activeIndex = 0
}

export function openCommandPalette() {
  if (isCommandPaletteOpen()) {
    closeCommandPalette()
    return
  }
  currentQuery = ''
  activeIndex = 0

  const input = el('input', {
    type: 'text',
    className: 'wc-cmd-input',
    placeholder: '搜索指令、视图或记忆…',
    'aria-label': '令匣指令检索',
    oninput: (event) => {
      currentQuery = event.target.value
      activeIndex = 0
      renderList()
    },
    onkeydown: (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        if (currentItems.length) {
          activeIndex = (activeIndex + 1) % currentItems.length
          syncActiveRow()
        }
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        if (currentItems.length) {
          activeIndex = (activeIndex - 1 + currentItems.length) % currentItems.length
          syncActiveRow()
        }
      } else if (event.key === 'Enter') {
        event.preventDefault()
        if (currentItems[activeIndex]) executeItem(currentItems[activeIndex])
      } else if (event.key === 'Escape') {
        event.preventDefault()
        closeCommandPalette()
      }
    },
  })

  const counts = appState.counts || {}
  const totalCount = Number(counts.active || 0) + Number(counts.candidate || 0)
    + Number(counts.superseded || 0) + Number(counts.archived || 0) + Number(counts.invalid || 0)
  const statText = '馆藏 ' + totalCount + ' · 已生效 ' + Number(counts.active || 0)
    + ' · 待审核 ' + Number(counts.candidate || 0) + ' · 已锁定 ' + Number(counts.locked || 0)

  const list = el('div', { className: 'wc-cmd-list', role: 'listbox', 'aria-label': '令匣结果' })
  const card = el('div', {
    className: 'wc-cmd-card',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '令匣指令台',
    onclick: (event) => event.stopPropagation(),
  }, [
    el('div', { className: 'wc-cmd-search-row' }, [
      searchIconSvg(),
      input,
      el('kbd', { className: 'wc-kbd', text: 'ESC' }),
    ]),
    list,
    el('div', { className: 'wc-cmd-foot' }, [
      el('span', { text: statText }),
      el('span', { text: '↑↓ · Enter · Esc' }),
    ]),
  ])

  const backdrop = el('div', {
    id: PALETTE_ID,
    className: 'wc-dialog-backdrop wc-cmd-backdrop',
    onclick: closeCommandPalette,
  }, [card])

  document.body.appendChild(backdrop)
  paletteEls = { backdrop, card, input, list }
  pushDialog(PALETTE_ID, closeCommandPalette)
  renderList()
  window.setTimeout(() => { try { input.focus() } catch {} }, 10)
}
