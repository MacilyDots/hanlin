// Dossier list, compact rows, batch review, two-page book & star popover detail views,
// and create/import-memo modals for Hanlin standalone UI.
import {
  LAYER_LABELS, STATUS_LABELS, KIND_LABELS,
  resolveDisplayMeta, contentText, safeMemoryTitle, categoryIndex,
  formatDateTime, memoSourceOf, badgeLabel, errorText,
} from './tokens.js'
import { clearNode, el, openSimpleModal, closeSimpleModal } from './dom.js'
import { api, apiPost } from './api.js'
import {
  appState, status, loadData, defaultProjectId,
  requestRenderApp, getStarControl,
} from './state.js'

let detailEls = null

export function filteredEntries() {
  const q = appState.searchQ.trim().toLowerCase()
  return appState.entries.filter((entry) => {
    if (appState.statusFilter === 'locked') {
      if (!entry.locked) return false
    } else if (appState.statusFilter && appState.statusFilter !== 'all') {
      if (entry.status !== appState.statusFilter) return false
    }
    if (appState.layerFilter && entry.layer !== appState.layerFilter) return false
    if (q) {
      const meta = resolveDisplayMeta(entry)
      const haystack = [
        entry.id, entry.title, entry.content, entry.projectId, entry.layer, entry.kind,
        meta.displayTitle, meta.brief, meta.category, (meta.tags || []).join(' '),
      ].filter(Boolean).join(' ').toLowerCase()
      if (!haystack.includes(q)) return false
    }
    return true
  })
}

export function renderDossierView() {
  const wrapper = el('div', { className: 'hl-dossier-view' })
  const resultsHost = el('div', { className: 'hl-dossier-results' })
  const tabs = el('div', { className: 'hl-dossier-tabs', role: 'tablist', 'aria-label': '记忆状态筛选' },
    ['all', 'candidate', 'active', 'locked', 'superseded', 'archived', 'invalid'].map((key) => el('button', {
      type: 'button',
      role: 'tab',
      className: 'hl-dossier-tab' + (appState.statusFilter === key ? ' is-active' : ''),
      'aria-selected': appState.statusFilter === key ? 'true' : 'false',
      text: STATUS_LABELS[key] || key,
      onclick: () => {
        appState.statusFilter = key
        appState.selectedIds = {}
        requestRenderApp()
      },
    })))
  const layerSelect = el('select', {
    className: 'hl-select hl-dossier-layer',
    'aria-label': '层级筛选',
    onchange: (event) => {
      appState.layerFilter = event.target.value
      fillDossierResults(resultsHost)
    },
  }, [
    el('option', { value: '', text: '全部层级' }),
    ['M0', 'M1', 'M2', 'M3', 'M4'].map((layer) => el('option', {
      value: layer,
      text: LAYER_LABELS[layer],
      selected: appState.layerFilter === layer,
    })),
  ])
  const searchInput = el('input', {
    className: 'hl-input hl-dossier-search',
    type: 'search',
    value: appState.searchQ,
    placeholder: '检索标题、简介、分类或记忆 ID',
    'aria-label': '检索记忆',
    oninput: (event) => {
      appState.searchQ = event.target.value
      fillDossierResults(resultsHost)
    },
  })
  const toolbar = el('div', { className: 'hl-dossier-toolbar' }, [
    tabs,
    el('div', { className: 'hl-dossier-filters' }, [layerSelect, searchInput]),
  ])
  wrapper.appendChild(toolbar)
  wrapper.appendChild(resultsHost)
  fillDossierResults(resultsHost)
  return wrapper
}

export function fillDossierResults(host) {
  if (!host) return
  clearNode(host)
  const rows = filteredEntries()
  const candidates = rows.filter((entry) => entry.status === 'candidate')
  if (candidates.length > 0) host.appendChild(renderBatchBar(candidates))
  if (!rows.length) {
    host.appendChild(el('div', { className: 'hl-empty', text: appState.searchQ.trim() ? '没有匹配的记忆条目' : '当前筛选下暂无记忆' }))
    return
  }
  const list = el('div', { className: 'hl-dossier-list' })
  for (const entry of rows) list.appendChild(renderDossierCard(entry))
  host.appendChild(list)
}

function renderBatchBar(candidates) {
  const selected = candidates.filter((entry) => appState.selectedIds[entry.id] === true)
  const allSelected = candidates.length > 0 && selected.length === candidates.length
  const selectAll = el('input', {
    type: 'checkbox',
    checked: allSelected,
    'aria-label': '全选当前筛选待审核记忆',
    onchange: (event) => {
      const checked = event.target.checked
      for (const entry of candidates) {
        if (checked) appState.selectedIds[entry.id] = true
        else delete appState.selectedIds[entry.id]
      }
      requestRenderApp()
    },
  })
  const actionButton = (label, handler, primary) => el('button', {
    type: 'button',
    className: 'hl-btn sm' + (primary ? ' primary' : ''),
    disabled: selected.length === 0,
    text: label,
    onclick: handler,
  })
  return el('div', { className: 'hl-batch-bar hl-dossier-batch' }, [
    el('label', { className: 'hl-check-label' }, [
      selectAll,
      el('span', { text: '全选当前待审核（' + candidates.length + '）· 已选 ' + selected.length }),
    ]),
    el('div', { className: 'hl-actions' }, [
      actionButton('确认生效', () => runBatch('verify', selected), true),
      actionButton('拒绝', () => runBatch('reject', selected), false),
      actionButton('归档', () => runBatch('archive', selected), false),
    ]),
  ])
}

async function runBatch(action, selected) {
  if (!selected.length) return
  const items = selected.map((entry) => {
    if (action === 'verify') {
      return {
        id: entry.id,
        layer: entry.layer || 'M2',
        kind: entry.layer === 'M4' ? 'Rule' : (entry.kind || entry.type || 'Fact'),
        scope: entry.scope === 'global' && entry.layer === 'M4' ? 'global' : 'project',
      }
    }
    return entry.id
  })
  status('正在处理 ' + selected.length + ' 条待审记忆…', false, true)
  try {
    const result = await apiPost('/batch', { confirm: true, action, items, reason: 'ui batch ' + action })
    appState.selectedIds = {}
    status('批量处理完成：成功 ' + Number(result.succeeded || 0) + ' 条，失败 ' + Number(result.failed || 0) + ' 条', false)
    await loadData({ silent: true })
  } catch (err) {
    status('批量处理失败：' + errorText(err), true)
  }
}

export function renderDossierCard(entry) {
  const meta = resolveDisplayMeta(entry)
  const content = contentText(entry.content)
  const title = meta.displayTitle
  const brief = meta.brief || '（暂无简介）'
  const layer = LAYER_LABELS[entry.layer] ? entry.layer : 'M0'
  const catIdx = categoryIndex(meta.category)
  const expanded = appState.expandedCards[entry.id] === true
  const statusText = entry.locked && entry.status === 'active' ? '已锁定' : badgeLabel(entry)
  const statusTone = entry.locked && entry.status === 'active' ? ' accent'
    : (entry.status === 'active' ? ' ok' : (entry.status === 'candidate' ? ' warn' : ''))
  const row = el('article', {
    className: 'hl-dossier-card hl-dossier-row' + (expanded ? ' is-expanded' : '') + (entry.locked ? ' is-locked' : ''),
    dataset: { layer, status: entry.status || '', cat: String(catIdx), locked: entry.locked ? 'true' : 'false' },
    style: { '--dossier-cat-color': 'var(--hl-cat-' + catIdx + ')' },
  })
  const stop = (event) => {
    if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
  }
  const toggleExpand = () => {
    if (!content) {
      openDetail(entry.id)
      return
    }
    appState.expandedCards[entry.id] = !expanded
    requestRenderApp()
  }
  const leading = []
  if (entry.status === 'candidate') {
    leading.push(el('input', {
      type: 'checkbox',
      checked: appState.selectedIds[entry.id] === true,
      'aria-label': '选择待审核记忆 ' + safeMemoryTitle(entry, 24),
      onclick: stop,
      onchange: (event) => {
        if (event.target.checked) appState.selectedIds[entry.id] = true
        else delete appState.selectedIds[entry.id]
        requestRenderApp()
      },
    }))
  }
  leading.push(el('span', {
    className: 'hl-dossier-cat-mark',
    dataset: { cat: String(catIdx) },
    title: meta.category,
    'aria-label': '类别：' + meta.category,
  }))
  const layerBadge = el('span', {
    className: 'hl-dossier-layer-badge',
    dataset: { layer },
    text: LAYER_LABELS[layer] || layer,
  })
  const controls = el('div', { className: 'hl-dossier-row-actions' }, [])
  if (content) {
    controls.appendChild(el('button', {
      type: 'button',
      className: 'hl-link-btn hl-dossier-expand-btn',
      text: expanded ? '收起' : '展开',
      'aria-expanded': expanded ? 'true' : 'false',
      onclick: (event) => {
        stop(event)
        toggleExpand()
      },
    }))
  }
  controls.appendChild(el('button', {
    type: 'button',
    className: 'hl-btn sm',
    text: '详情',
    onclick: (event) => {
      stop(event)
      openDetail(entry.id)
    },
  }))
  if (entry.status === 'candidate') {
    controls.appendChild(el('button', {
      type: 'button',
      className: 'hl-btn sm primary',
      text: '确认',
      onclick: (event) => {
        stop(event)
        quickVerify(entry)
      },
    }))
  } else if (entry.status === 'active') {
    controls.appendChild(el('button', {
      type: 'button',
      className: 'hl-btn sm',
      text: entry.locked ? '解锁' : '锁定',
      onclick: (event) => {
        stop(event)
        runEntryAction(entry.id, '/lock', {
          locked: !entry.locked,
          reason: entry.locked ? 'ui unlock' : 'ui lock',
        }, entry.locked ? '已解锁' : '已锁定')
      },
    }))
  }
  const statusEl = el('span', { className: 'hl-dossier-status' + statusTone, text: statusText })
  const main = el('div', { className: 'hl-dossier-main' }, [
    el('div', { className: 'hl-dossier-line' }, [
      el('span', { className: 'hl-dossier-title', text: title, title }),
      layerBadge,
      el('div', { className: 'hl-dossier-line-right' }, [statusEl, controls]),
    ]),
    el('div', { className: 'hl-dossier-second-line' }, [
      el('span', { className: 'hl-dossier-brief', text: brief, title: brief }),
      el('span', {
        className: 'hl-dossier-submeta',
        text: meta.category + ' · ' + (entry.projectId || '未归类') + ' · ' + formatDateTime(entry.updatedAt),
      }),
    ]),
  ])
  row.appendChild(el('div', {
    className: 'hl-dossier-row-main',
    onclick: toggleExpand,
  }, [...leading, main]))
  if (expanded) {
    row.appendChild(el('div', { className: 'hl-dossier-expand' }, [
      el('pre', { className: 'hl-dossier-expand-text', text: content || '（无正文）' }),
    ]))
  }
  return row
}

export async function runEntryAction(id, path, body, successText) {
  status('正在处理…', false, true)
  try {
    await apiPost(path, { confirm: true, id, ...(body || {}) })
    status(successText || '操作已完成', false)
    await loadData({ silent: true })
    if (appState.detailId) renderDetail()
    return true
  } catch (err) {
    status('操作失败：' + errorText(err), true)
    if (appState.detailId && appState.detailState) {
      appState.detailState.error = errorText(err)
      renderDetail()
    }
    return false
  }
}

export function quickVerify(entry) {
  return runEntryAction(entry.id, '/verify', {
    layer: entry.layer || 'M2',
    kind: entry.layer === 'M4' ? 'Rule' : (entry.kind || entry.type || 'Fact'),
    scope: entry.layer === 'M4' && entry.scope === 'global' ? 'global' : 'project',
    title: entry.title,
    content: entry.content,
    reason: 'ui verify',
  }, '已确认生效')
}

function ensureBookOverlay() {
  if (detailEls && detailEls.overlay) return detailEls
  const backdrop = el('div', { className: 'hl-book-backdrop', 'aria-hidden': 'true' })
  const overlay = el('div', {
    className: 'hl-book-overlay',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '典籍批注',
    'aria-hidden': 'true',
  })
  const book = el('div', { className: 'hl-book-spread' })
  const left = el('article', { className: 'hl-book-page hl-book-left' })
  const right = el('article', { className: 'hl-book-page hl-book-right' })
  book.appendChild(left)
  book.appendChild(right)
  overlay.appendChild(book)
  const popover = el('div', {
    className: 'hl-star-popover',
    role: 'dialog',
    'aria-label': '星辰简介',
    'aria-hidden': 'true',
  })
  popover.hidden = true
  document.body.appendChild(backdrop)
  document.body.appendChild(overlay)
  document.body.appendChild(popover)
  backdrop.addEventListener('click', closeDetail)
  overlay.addEventListener('pointerdown', (event) => {
    if (event.target === overlay) closeDetail()
  })
  detailEls = { backdrop, overlay, book, left, right, popover }
  return detailEls
}

export function openDetail(id, opts = {}) {
  const mode = opts.mode || (appState.view === 'stars' ? 'popover' : 'book')
  appState.detailId = id
  appState.detailMode = mode
  appState.detailState = {
    edit: Boolean(opts.edit),
    restore: Boolean(opts.restore),
    showOriginal: false,
    originalText: '',
    originalLoading: false,
    originalError: '',
    error: '',
    busy: false,
    anchor: opts.anchor || null,
  }
  renderDetail()
}

export function closeDetail() {
  appState.detailId = null
  appState.detailMode = null
  appState.detailState = null
  document.body.classList.remove('hl-book-open')
  if (detailEls) {
    detailEls.backdrop.classList.remove('is-open')
    detailEls.backdrop.setAttribute('aria-hidden', 'true')
    detailEls.overlay.classList.remove('is-open')
    detailEls.overlay.setAttribute('aria-hidden', 'true')
    detailEls.popover.classList.remove('is-open')
    detailEls.popover.hidden = true
    detailEls.popover.setAttribute('aria-hidden', 'true')
  }
  const starControl = getStarControl()
  if (starControl && typeof starControl.onDetailClosed === 'function') {
    try { starControl.onDetailClosed() } catch {}
  }
}

async function toggleDetailOriginal(entry, memoSource) {
  const ds = appState.detailState
  if (!ds) return
  if (ds.showOriginal) {
    ds.showOriginal = false
    renderDetail()
    return
  }
  ds.showOriginal = true
  ds.originalError = ''
  if (!memoSource) {
    ds.originalText = entry.content || ''
    renderDetail()
    return
  }
  if (ds.originalText) {
    renderDetail()
    return
  }
  ds.originalLoading = true
  renderDetail()
  try {
    const query = new URLSearchParams(memoSource).toString()
    const result = await api('/expand?' + query)
    if (result.id !== entry.id || !result.source || result.source.ref !== entry.source.ref
      || result.source.versionId !== memoSource.version || typeof result.markdown !== 'string') {
      throw new Error('返回原文与选中条目的来源不一致')
    }
    ds.originalText = result.markdown
  } catch (err) {
    ds.originalError = '读取来源原文失败：' + errorText(err)
  } finally {
    ds.originalLoading = false
    if (appState.detailState === ds) renderDetail()
  }
}

function addMetaRow(host, label, value) {
  host.appendChild(el('div', { className: 'hl-detail-meta-row' }, [
    el('dt', { text: label }),
    el('dd', { text: String(value === undefined || value === null || value === '' ? '-' : value) }),
  ]))
}

function renderProvenanceBlock(entry, ds, memoSource) {
  const host = el('div', { className: 'hl-provenance-block' })
  const rawContent = entry.content === undefined || entry.content === null ? '' : String(entry.content)
  host.appendChild(el('div', { className: 'hl-provenance-caption', text: '原始归档（content）' }))
  host.appendChild(el('pre', { className: 'hl-provenance-pre', text: rawContent || '（无正文）' }))
  if (memoSource || ds.originalLoading || ds.originalError || ds.originalText) {
    if (ds.originalLoading) {
      host.appendChild(el('div', { className: 'hl-provenance-note', text: '正在读取来源原文…' }))
    } else if (ds.originalError) {
      host.appendChild(el('div', { className: 'hl-provenance-error', text: ds.originalError }))
    } else if (ds.originalText && ds.originalText !== rawContent) {
      host.appendChild(el('div', { className: 'hl-provenance-caption', text: '来源原文' }))
      host.appendChild(el('pre', { className: 'hl-provenance-pre', text: ds.originalText }))
    }
  }
  const meta = el('dl', { className: 'hl-detail-meta hl-provenance-meta' })
  addMetaRow(meta, '记忆 ID', entry.id || '-')
  addMetaRow(meta, '版本 / 修订', 'v' + (entry.version || 1) + (entry.rev ? ' · ' + entry.rev : ''))
  addMetaRow(meta, '所属项目', entry.projectId || '未归类')
  addMetaRow(meta, '更新时间', formatDateTime(entry.updatedAt))
  addMetaRow(meta, '审批 / 验证', (entry.approval || '-') + ' / ' + (entry.verification || '-'))
  if (entry.source) {
    addMetaRow(meta, '来源锚点', (entry.source.kind || '-') + (entry.source.ref ? ' · ' + entry.source.ref : '')
      + (entry.source.versionId ? ' · ' + entry.source.versionId : ''))
  }
  if (entry.changeReason) addMetaRow(meta, '变更原因', entry.changeReason)
  host.appendChild(meta)
  return host
}

function renderProvenanceToggle(entry, ds, memoSource, mode) {
  const labels = mode === 'popover'
    ? ['溯源原始记录', '收起溯源原始记录']
    : ['翻阅原始归档与溯源', '收起原始归档与溯源']
  return el('button', {
    type: 'button',
    className: 'hl-provenance-toggle' + (ds.showOriginal ? ' is-open' : ''),
    'aria-expanded': ds.showOriginal ? 'true' : 'false',
    text: ds.showOriginal ? labels[1] : labels[0],
    onclick: () => toggleDetailOriginal(entry, memoSource),
  })
}

function renderEntryActions(entry, ds, opts = {}) {
  const compact = Boolean(opts.compact)
  const actions = el('div', { className: 'hl-detail-actions' + (compact ? ' is-compact' : '') })
  const addButton = (label, tone, handler, disabled) => {
    actions.appendChild(el('button', {
      type: 'button',
      className: 'hl-btn sm' + (tone ? ' ' + tone : ''),
      text: label,
      disabled: Boolean(disabled),
      onclick: handler,
    }))
  }
  if (entry.status === 'candidate') {
    addButton(ds.busy ? '处理中…' : '确认生效', 'primary', () => quickVerify(entry), ds.busy)
    addButton(ds.edit ? '取消修正' : '修正', '', () => {
      ds.edit = !ds.edit
      ds.restore = false
      appState.detailState = ds
      renderDetail()
    }, ds.busy)
    addButton('归档', '', () => runEntryAction(entry.id, '/archive', { reason: 'ui archive' }, '已归档'), ds.busy || entry.locked)
    addButton('拒绝', '', () => runEntryAction(entry.id, '/reject', { reason: '用户拒绝候选' }, '已拒绝候选'), ds.busy || entry.locked)
  } else if (entry.status === 'active') {
    addButton(entry.locked ? '解锁' : '锁定', '', () => {
      runEntryAction(entry.id, '/lock', {
        locked: !entry.locked,
        reason: entry.locked ? 'ui unlock' : 'ui lock',
      }, entry.locked ? '已解锁' : '已锁定')
    }, ds.busy)
    if (!entry.locked) {
      addButton(ds.edit ? '取消修正' : '修正', '', () => {
        ds.edit = !ds.edit
        ds.restore = false
        appState.detailState = ds
        renderDetail()
      }, ds.busy)
    }
    addButton('归档', '', () => runEntryAction(entry.id, '/archive', { reason: 'ui archive' }, '已归档'), ds.busy || entry.locked)
  } else if (['archived', 'superseded', 'invalid'].includes(entry.status)) {
    addButton(ds.restore ? '取消恢复' : '提议恢复', '', () => {
      ds.restore = !ds.restore
      ds.edit = false
      appState.detailState = ds
      renderDetail()
    }, ds.busy)
  }
  return actions
}

function renderEditForm(entry, ds) {
  const editLayer = LAYER_LABELS[entry.layer] ? entry.layer : 'M2'
  const editKind = entry.layer === 'M4' ? 'Rule' : (entry.kind || entry.type || 'Fact')
  const layerSel = el('select', { className: 'hl-select', 'aria-label': '层级' },
    ['M0', 'M1', 'M2', 'M3', 'M4'].map((layer) => el('option', {
      value: layer,
      text: LAYER_LABELS[layer],
      selected: layer === editLayer,
    })))
  const kindSel = el('select', { className: 'hl-select', 'aria-label': '类型' },
    ['Fact', 'Decision', 'Claim', 'Hypothesis', 'Rule'].map((kind) => el('option', {
      value: kind,
      text: KIND_LABELS[kind] || kind,
      selected: kind === editKind,
    })))
  kindSel.disabled = editLayer === 'M4'
  layerSel.addEventListener('change', () => {
    if (layerSel.value === 'M4') {
      kindSel.value = 'Rule'
      kindSel.disabled = true
    } else {
      kindSel.disabled = false
      if (kindSel.value === 'Rule') kindSel.value = 'Fact'
    }
  })
  const titleInput = el('input', { className: 'hl-input', value: entry.title || '', placeholder: '标题（可选）', 'aria-label': '标题' })
  const contentInput = el('textarea', { className: 'hl-textarea', value: entry.content || '', 'aria-label': '正文' })
  const reasonInput = el('input', {
    className: 'hl-input',
    value: entry.status === 'active' ? '人工修正' : 'ui candidate verify',
    placeholder: '修正原因',
    'aria-label': '修正原因',
  })
  return el('div', { className: 'hl-detail-form' }, [
    el('div', { className: 'hl-form-row' }, [layerSel, kindSel]),
    titleInput,
    contentInput,
    reasonInput,
    el('div', { className: 'hl-actions' }, [
      el('button', {
        type: 'button',
        className: 'hl-btn sm primary',
        text: entry.status === 'active' ? '保存为新生效版本' : '保存并确认生效',
        onclick: async () => {
          if (!contentInput.value.trim()) {
            ds.error = '正文不能为空'
            appState.detailState = ds
            renderDetail()
            return
          }
          if (entry.scope === 'global' && layerSel.value !== 'M4') {
            ds.error = '全局律令只能保持 M4'
            appState.detailState = ds
            renderDetail()
            return
          }
          ds.busy = true
          ds.error = ''
          appState.detailState = ds
          renderDetail()
          try {
            if (entry.status === 'active') {
              await apiPost('/supersede', {
                confirm: true,
                id: entry.id,
                layer: layerSel.value,
                kind: layerSel.value === 'M4' ? 'Rule' : kindSel.value,
                title: titleInput.value,
                projectId: entry.projectId,
                scope: entry.scope,
                content: contentInput.value,
                reason: reasonInput.value.trim() || 'ui revision',
              })
              status('已提交修正，新版本已生效', false)
              closeDetail()
            } else {
              await apiPost('/verify', {
                confirm: true,
                id: entry.id,
                layer: layerSel.value,
                kind: layerSel.value === 'M4' ? 'Rule' : kindSel.value,
                scope: layerSel.value === 'M4' ? entry.scope || 'project' : 'project',
                title: titleInput.value,
                content: contentInput.value,
                reason: reasonInput.value.trim() || 'ui verify',
              })
              status('已修正并确认生效', false)
            }
            await loadData({ silent: true })
            if (appState.detailId) renderDetail()
          } catch (err) {
            ds.busy = false
            ds.error = errorText(err)
            appState.detailState = ds
            renderDetail()
          }
        },
      }),
      el('button', {
        type: 'button',
        className: 'hl-btn sm',
        text: '取消',
        onclick: () => {
          ds.edit = false
          appState.detailState = ds
          renderDetail()
        },
      }),
    ]),
  ])
}

function renderRestoreForm(entry, ds) {
  const restoreReason = el('input', {
    className: 'hl-input',
    value: '人工提议恢复',
    placeholder: '恢复理由',
    'aria-label': '恢复理由',
  })
  return el('div', { className: 'hl-detail-form' }, [
    restoreReason,
    el('div', { className: 'hl-actions' }, [
      el('button', {
        type: 'button',
        className: 'hl-btn sm primary',
        text: '确认提议恢复',
        onclick: async () => {
          ds.busy = true
          ds.error = ''
          appState.detailState = ds
          renderDetail()
          try {
            await apiPost('/restore', {
              confirm: true,
              id: entry.id,
              reason: restoreReason.value.trim() || '人工提议恢复',
            })
            status('已创建一条待审核恢复候选', false)
            await loadData({ silent: true })
            if (appState.detailId) renderDetail()
          } catch (err) {
            ds.busy = false
            ds.error = errorText(err)
            appState.detailState = ds
            renderDetail()
          }
        },
      }),
      el('button', {
        type: 'button',
        className: 'hl-btn sm',
        text: '取消',
        onclick: () => {
          ds.restore = false
          appState.detailState = ds
          renderDetail()
        },
      }),
    ]),
  ])
}

function renderBookDetail(entry, ds) {
  const els = ensureBookOverlay()
  const meta = resolveDisplayMeta(entry)
  const category = meta.category
  const categoryIdx = categoryIndex(category)
  const memoSource = memoSourceOf(entry)
  els.popover.classList.remove('is-open')
  els.popover.hidden = true
  els.popover.setAttribute('aria-hidden', 'true')
  clearNode(els.left)
  clearNode(els.right)
  els.left.appendChild(el('div', { className: 'hl-book-seals' }, [
    el('span', { className: 'hl-book-stamp hl-book-stamp-cat', dataset: { cat: String(categoryIdx) }, text: category }),
    el('span', { className: 'hl-book-stamp hl-book-stamp-layer', text: LAYER_LABELS[entry.layer] || entry.layer || '未分层' }),
    el('span', {
      className: 'hl-book-stamp hl-book-stamp-status',
      dataset: { status: entry.status || '' },
      text: badgeLabel(entry),
    }),
  ]))
  els.left.appendChild(el('h2', { className: 'hl-book-title', text: meta.displayTitle }))
  els.left.appendChild(el('p', { className: 'hl-book-brief', text: meta.brief }))
  if (meta.tags && meta.tags.length) {
    els.left.appendChild(el('div', { className: 'hl-book-tags' }, meta.tags.map((tag) => el('span', {
      className: 'hl-book-tag',
      text: '#' + tag,
    }))))
  }
  els.left.appendChild(el('div', { className: 'hl-book-colophon' }, [
    el('span', { text: '翰林院藏本 · 第 ' + (entry.version || 1) + ' 版' }),
    el('span', { text: formatDateTime(entry.updatedAt) }),
  ]))
  els.right.appendChild(el('div', { className: 'hl-book-page-head' }, [
    el('span', { className: 'hl-book-page-kicker', text: '批注与归档' }),
    el('button', { type: 'button', className: 'hl-icon-btn', 'aria-label': '合书', text: '✕', onclick: closeDetail }),
  ]))
  if (ds.error) els.right.appendChild(el('div', { className: 'hl-inline-error', role: 'status', text: ds.error }))
  els.right.appendChild(renderEntryActions(entry, ds, { compact: false }))
  if (ds.edit) els.right.appendChild(renderEditForm(entry, ds))
  if (ds.restore) els.right.appendChild(renderRestoreForm(entry, ds))
  const provenance = el('div', { className: 'hl-book-provenance' }, [
    renderProvenanceToggle(entry, ds, memoSource, 'book'),
  ])
  if (ds.showOriginal) provenance.appendChild(renderProvenanceBlock(entry, ds, memoSource))
  els.right.appendChild(provenance)
  document.body.classList.add('hl-book-open')
  els.backdrop.classList.add('is-open')
  els.backdrop.setAttribute('aria-hidden', 'false')
  els.overlay.classList.add('is-open')
  els.overlay.setAttribute('aria-hidden', 'false')
}

function renderStarPopover(entry, ds) {
  const els = ensureBookOverlay()
  const meta = resolveDisplayMeta(entry)
  const memoSource = memoSourceOf(entry)
  els.backdrop.classList.remove('is-open')
  els.backdrop.setAttribute('aria-hidden', 'true')
  els.overlay.classList.remove('is-open')
  els.overlay.setAttribute('aria-hidden', 'true')
  document.body.classList.remove('hl-book-open')
  clearNode(els.popover)
  const anchor = ds.anchor || { x: window.innerWidth / 2, y: window.innerHeight / 2 }
  els.popover.appendChild(el('div', { className: 'hl-star-pop-head' }, [
    el('div', { className: 'hl-star-pop-tags' }, [
      el('span', { className: 'hl-star-pop-cat hl-star-pop-cat-' + categoryIndex(meta.category), text: meta.category }),
      el('span', { className: 'hl-star-pop-layer', text: '✦ ' + (LAYER_LABELS[entry.layer] || entry.layer || '未分层') }),
    ]),
    el('button', { type: 'button', className: 'hl-star-pop-close', 'aria-label': '关闭简介', text: '✕', onclick: closeDetail }),
  ]))
  els.popover.appendChild(el('h3', { className: 'hl-star-pop-title', text: meta.displayTitle }))
  els.popover.appendChild(el('p', { className: 'hl-star-pop-brief', text: meta.brief }))
  els.popover.appendChild(el('div', { className: 'hl-star-pop-bar' }, [
    renderEntryActions(entry, ds, { compact: true }),
    renderProvenanceToggle(entry, ds, memoSource, 'popover'),
  ]))
  if (ds.edit) els.popover.appendChild(renderEditForm(entry, ds))
  if (ds.restore) els.popover.appendChild(renderRestoreForm(entry, ds))
  if (ds.showOriginal) els.popover.appendChild(renderProvenanceBlock(entry, ds, memoSource))
  els.popover.hidden = false
  els.popover.classList.add('is-open')
  els.popover.setAttribute('aria-hidden', 'false')
  const popW = els.popover.offsetWidth || 336
  const popH = els.popover.offsetHeight || 260
  const gap = 18
  let left = anchor.x + gap
  if (left + popW > window.innerWidth - 18) left = anchor.x - popW - gap
  left = Math.max(18, Math.min(window.innerWidth - popW - 18, left))
  let top = anchor.y - Math.min(56, popH * 0.26)
  top = Math.max(92, Math.min(window.innerHeight - popH - 20, top))
  els.popover.style.left = Math.round(left) + 'px'
  els.popover.style.top = Math.round(top) + 'px'
}

export function renderDetail() {
  if (!appState.detailId) return
  const entry = appState.entries.find((row) => row.id === appState.detailId)
  if (!entry) {
    closeDetail()
    return
  }
  const ds = appState.detailState || {
    edit: false,
    restore: false,
    showOriginal: false,
    originalText: '',
    originalLoading: false,
    originalError: '',
    error: '',
    busy: false,
    anchor: null,
  }
  appState.detailState = ds
  if (appState.detailMode === 'popover') renderStarPopover(entry, ds)
  else renderBookDetail(entry, ds)
}

function projectOptions(selectedId) {
  let ids = appState.knownProjects.slice()
  if (!ids.length) ids = ['']
  return ids.map((id) => el('option', {
    value: id,
    text: id || '（未指定项目）',
    selected: id === selectedId,
  }))
}

export function openCreateModal() {
  appState.createOpen = true
  const project = defaultProjectId()
  const layerSelect = el('select', { className: 'hl-select', 'aria-label': '层级' },
    ['M0', 'M1', 'M2', 'M3', 'M4'].map((layer) => el('option', {
      value: layer,
      text: LAYER_LABELS[layer],
      selected: layer === 'M2',
    })))
  const kindSelect = el('select', { className: 'hl-select', 'aria-label': '类型' },
    ['Fact', 'Decision', 'Claim', 'Hypothesis', 'Rule'].map((kind) => el('option', {
      value: kind,
      text: KIND_LABELS[kind] || kind,
      selected: kind === 'Fact',
    })))
  layerSelect.addEventListener('change', () => {
    if (layerSelect.value === 'M4') {
      kindSelect.value = 'Rule'
      kindSelect.disabled = true
    } else {
      kindSelect.disabled = false
      if (kindSelect.value === 'Rule') kindSelect.value = 'Fact'
    }
  })
  const projectSelect = el('select', { className: 'hl-select', 'aria-label': '项目' }, projectOptions(project))
  const scopeSelect = el('select', { className: 'hl-select', 'aria-label': '作用域' }, [
    el('option', { value: 'project', text: '作用域：项目内', selected: true }),
    el('option', { value: 'global', text: '作用域：全局（仅 M4 有效）' }),
  ])
  const titleInput = el('input', { className: 'hl-input', placeholder: '标题（可选，最多 160 字）', maxlength: '160', 'aria-label': '标题' })
  const contentInput = el('textarea', { className: 'hl-textarea', placeholder: '输入权威记忆正文（最多 2000 字）', maxlength: '2000', 'aria-label': '正文' })
  const errorBox = el('div', { className: 'hl-inline-error', hidden: true })
  const submit = el('button', { type: 'submit', className: 'hl-btn primary', text: '确认保存' })
  const closeModal = () => {
    closeSimpleModal('hlCreateModal')
    appState.createOpen = false
  }
  const form = el('form', { className: 'hl-modal-card' }, [
    el('div', { className: 'hl-modal-head' }, [
      el('h2', { text: '新建记忆' }),
      el('button', { type: 'button', className: 'hl-icon-btn', 'aria-label': '关闭新建记忆', text: '✕', onclick: closeModal }),
    ]),
    el('div', { className: 'hl-form-row' }, [projectSelect, layerSelect, kindSelect, scopeSelect]),
    titleInput,
    contentInput,
    errorBox,
    el('div', { className: 'hl-modal-actions' }, [
      submit,
      el('button', { type: 'button', className: 'hl-btn', text: '取消', onclick: closeModal }),
    ]),
  ])
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (!contentInput.value.trim()) {
      errorBox.hidden = false
      errorBox.textContent = '正文不能为空'
      return
    }
    submit.disabled = true
    submit.textContent = '保存中…'
    errorBox.hidden = true
    try {
      await apiPost('/entry', {
        confirm: true,
        projectId: projectSelect.value || undefined,
        layer: layerSelect.value,
        kind: layerSelect.value === 'M4' ? 'Rule' : kindSelect.value,
        scope: layerSelect.value === 'M4' ? scopeSelect.value : 'project',
        title: titleInput.value,
        content: contentInput.value,
      })
      closeModal()
      status('记忆已保存', false)
      await loadData({ silent: true })
    } catch (err) {
      errorBox.hidden = false
      errorBox.textContent = errorText(err)
      submit.disabled = false
      submit.textContent = '确认保存'
    }
  })
  const overlay = openSimpleModal('hlCreateModal', '新建记忆')
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) closeModal()
  })
  overlay.appendChild(form)
  window.setTimeout(() => { contentInput.focus() }, 20)
}

export function openImportModal() {
  appState.importOpen = true
  const project = defaultProjectId()
  const projectSelect = el('select', { className: 'hl-select', 'aria-label': '项目' }, projectOptions(project))
  const sourceIdInput = el('input', {
    className: 'hl-input',
    placeholder: '来源 ID，如 memo-project-001',
    pattern: '[a-z0-9](?:[a-z0-9_]|-){0,63}',
    'aria-label': '来源 ID',
  })
  const versionInput = el('input', {
    className: 'hl-input',
    placeholder: '来源版本，如 v1',
    'aria-label': '来源版本',
  })
  const markdownInput = el('textarea', { className: 'hl-textarea', placeholder: 'Markdown 原文', 'aria-label': 'Markdown 原文' })
  const errorBox = el('div', { className: 'hl-inline-error', hidden: true })
  const submit = el('button', { type: 'submit', className: 'hl-btn primary', text: '确认导入为候选' })
  const closeModal = () => {
    closeSimpleModal('hlImportModal')
    appState.importOpen = false
  }
  const form = el('form', { className: 'hl-modal-card' }, [
    el('div', { className: 'hl-modal-head' }, [
      el('h2', { text: '导入备忘' }),
      el('button', { type: 'button', className: 'hl-icon-btn', 'aria-label': '关闭导入备忘', text: '✕', onclick: closeModal }),
    ]),
    el('p', { className: 'hl-meta', text: '首行使用一级标题，并用一行「> 工作事实：」标记要审核的事实。导入只会进入待审核队列。' }),
    el('div', { className: 'hl-form-row' }, [projectSelect, sourceIdInput, versionInput]),
    markdownInput,
    errorBox,
    el('div', { className: 'hl-modal-actions' }, [
      submit,
      el('button', { type: 'button', className: 'hl-btn', text: '取消', onclick: closeModal }),
    ]),
  ])
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (!sourceIdInput.value.trim() || !versionInput.value.trim() || !markdownInput.value.trim()) {
      errorBox.hidden = false
      errorBox.textContent = '请填写项目、来源 ID、来源版本与 Markdown 原文'
      return
    }
    submit.disabled = true
    submit.textContent = '导入中…'
    errorBox.hidden = true
    try {
      await apiPost('/import-memo', {
        confirm: true,
        projectId: projectSelect.value,
        sourceId: sourceIdInput.value.trim(),
        version: versionInput.value.trim(),
        markdown: markdownInput.value,
      })
      closeModal()
      status('已导入待审核候选', false)
      await loadData({ silent: true })
    } catch (err) {
      errorBox.hidden = false
      errorBox.textContent = errorText(err)
      submit.disabled = false
      submit.textContent = '确认导入为候选'
    }
  })
  const overlay = openSimpleModal('hlImportModal', '导入备忘')
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) closeModal()
  })
  overlay.appendChild(form)
}
