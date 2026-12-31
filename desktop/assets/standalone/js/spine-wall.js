// Horizontal reading spine wall + 3x2 overview + FLIP category zoom for Hanlin standalone UI.
import {
  LAYER_LABELS, LAYER_NUMBERS, SEMANTIC_CATEGORIES, STATUS_LABELS,
  filterActiveSurfaceEntries, resolveDisplayMeta, charsOf, hashString,
} from './tokens.js'
import { el } from './dom.js'
import { setViewCleanup } from './state.js'
import { openDetail } from './dossier-view.js'

export function spineTone(entry) {
  if (['archived', 'superseded', 'invalid'].includes(entry.status)) return 'archived'
  if (entry.status === 'candidate') return 'candidate'
  if (entry.locked) return 'locked'
  if (entry.kind === 'Decision' || entry.kind === 'Verdict' || entry.layer === 'M3' || entry.layer === 'M4') return 'decision'
  return 'fact'
}

export function spineMetricsOf(entry) {
  const layer = LAYER_LABELS[entry.layer] ? entry.layer : 'M0'
  const hash = hashString(entry.id)
  const widthMap = { M4: 58, M3: 52, M2: 46, M1: 40, M0: 36 }
  const ratioMap = { M4: 0.97, M3: 0.92, M2: 0.86, M1: 0.80, M0: 0.74 }
  return {
    layer,
    width: widthMap[layer] || 38,
    ratio: ratioMap[layer] || 0.8,
    hash,
  }
}

function resumeOpenAction(entry, view) {
  if (view && view.__hlSuppressClick) return
  openDetail(entry.id, { mode: 'book' })
}

export function renderSpineWall(entries) {
  entries = filterActiveSurfaceEntries(entries)
  const view = el('div', {
    className: 'hl-view-card hl-spine-view',
    dataset: { shelfMode: 'reading' },
  })
  if (!entries.length) {
    view.appendChild(el('div', {
      className: 'hl-empty',
      text: '当前暂无活跃典籍；已替代 / 已归档 / 已失效的旧档可在「卷宗」视图按状态查阅。',
    }))
    return view
  }
  const grouped = SEMANTIC_CATEGORIES.map(() => [])
  for (const entry of entries) {
    const category = resolveDisplayMeta(entry).category
    let index = SEMANTIC_CATEGORIES.indexOf(category)
    if (index < 0) index = 4
    grouped[index].push(entry)
  }
  for (const list of grouped) {
    list.sort((a, b) => {
      const layerDiff = (LAYER_NUMBERS[b.layer] || 0) - (LAYER_NUMBERS[a.layer] || 0)
      if (layerDiff !== 0) return layerDiff
      const updatedDiff = (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
      if (updatedDiff !== 0) return updatedDiff
      return String(a.id).localeCompare(String(b.id))
    })
  }

  const filters = el('div', {
    className: 'hl-shelf-filters',
    role: 'group',
    'aria-label': '书脊墙六大语义类别导览',
  }, SEMANTIC_CATEGORIES.map((category, index) => {
    const count = grouped[index].length
    return el('button', {
      type: 'button',
      className: 'hl-star-filter-pill hl-shelf-cat-pill' + (count ? '' : ' is-empty'),
      'aria-pressed': 'false',
      dataset: { shelfCat: String(index), shelfCount: String(count) },
      style: { '--hl-filter-color': 'var(--hl-cat-' + index + ')' },
      title: '定位至「' + category + '」书区（' + count + ' 册）',
    }, [
      el('span', { className: 'hl-star-filter-dot', 'aria-hidden': 'true' }),
      el('span', { className: 'hl-star-filter-label', text: category }),
      el('span', { className: 'hl-star-filter-count', text: String(count) }),
    ])
  }))

  const titleTokens = ['--hl-fs-sm', '--hl-fs-md', '--hl-fs-lg', '--hl-fs-xl', '--hl-fs-2xl']
  const layerBaseIndex = { M4: 4, M3: 3, M2: 3, M1: 2, M0: 2 }
  const track = el('div', {
    className: 'hl-spine-wall hl-shelf-track',
    'aria-label': '可横向滑动的翰林典籍书脊轨道',
  })
  grouped.forEach((list, categoryIdx) => {
    const books = list.map((entry) => {
      const meta = resolveDisplayMeta(entry)
      const metrics = spineMetricsOf(entry)
      const title = meta.displayTitle
      const titleLength = charsOf(title).length
      const baseIndex = layerBaseIndex[metrics.layer] ?? 2
      const titleSizeToken = titleTokens[Math.max(0, baseIndex - (titleLength > 14 ? 1 : 0))]
      const tone = spineTone(entry)
      return el('button', {
        type: 'button',
        className: 'hl-spine',
        title: title + ' · ' + (LAYER_LABELS[metrics.layer] || metrics.layer) + ' · ' + (STATUS_LABELS[entry.status] || entry.status || '未知状态'),
        'aria-label': SEMANTIC_CATEGORIES[categoryIdx] + '，' + (LAYER_LABELS[metrics.layer] || metrics.layer) + '，'
          + (STATUS_LABELS[entry.status] || entry.status || '未知状态') + '，' + title,
        dataset: {
          layer: metrics.layer,
          status: entry.status || '',
          tone,
          category: meta.category,
          cat: String(categoryIdx),
        },
        style: {
          '--spine-w': metrics.width + 'px',
          '--spine-ratio': String(metrics.ratio),
          '--spine-title-size': 'var(' + titleSizeToken + ')',
        },
        onclick: () => { resumeOpenAction(entry, view) },
      }, [
        el('span', { className: 'hl-spine-label' }, [
          el('span', { className: 'hl-spine-title', text: title }),
        ]),
        el('span', { className: 'hl-spine-stitches', 'aria-hidden': 'true' }, [
          el('i', { className: 'hl-spine-stitch' }),
          el('i', { className: 'hl-spine-stitch' }),
          el('i', { className: 'hl-spine-stitch' }),
          el('i', { className: 'hl-spine-stitch' }),
        ]),
        el('span', { className: 'hl-spine-tip', text: title }),
      ])
    })
    track.appendChild(el('section', {
      className: 'hl-shelf-zone',
      dataset: { cat: String(categoryIdx), shelfZone: String(categoryIdx) },
      'aria-label': SEMANTIC_CATEGORIES[categoryIdx] + '书区，共 ' + list.length + ' 册',
    }, [
      el('div', { className: 'hl-shelf-zone-head' }, [
        el('span', { className: 'hl-shelf-zone-ribbon', 'aria-hidden': 'true' }),
        el('span', { className: 'hl-shelf-zone-title', text: SEMANTIC_CATEGORIES[categoryIdx] }),
        el('span', { className: 'hl-shelf-zone-count', text: list.length + ' 册' }),
      ]),
      el('div', { className: 'hl-shelf-zone-books' }, list.length
        ? books
        : [el('span', { className: 'hl-shelf-zone-empty', text: '暂未典藏' })]),
      el('div', { className: 'hl-shelf-zone-board', 'aria-hidden': 'true' }),
    ]))
  })

  const overview = el('div', {
    className: 'hl-shelf-overview',
    role: 'group',
    'aria-label': '鸟瞰全架：六大语义书区两层概览',
    hidden: true,
  }, grouped.map((list, index) => {
    const miniBooks = list.map((entry) => {
      const metrics = spineMetricsOf(entry)
      return el('span', {
        className: 'hl-mini-spine',
        dataset: { layer: metrics.layer },
        'aria-hidden': 'true',
      })
    })
    return el('button', {
      type: 'button',
      className: 'hl-shelf-zone-mini',
      dataset: { cat: String(index), shelfCat: String(index) },
      'aria-label': SEMANTIC_CATEGORIES[index] + '书区，共 ' + list.length + ' 册，点击放大并定位阅读',
    }, [
      el('span', { className: 'hl-shelf-mini-head' }, [
        el('span', { className: 'hl-shelf-mini-ribbon', 'aria-hidden': 'true' }),
        el('span', { className: 'hl-shelf-mini-title', text: SEMANTIC_CATEGORIES[index] }),
        el('span', { className: 'hl-shelf-mini-count', text: list.length + ' 册' }),
      ]),
      el('span', { className: 'hl-shelf-mini-books' }, list.length
        ? miniBooks
        : [el('span', { className: 'hl-shelf-mini-empty', text: '暂未典藏' })]),
      el('span', { className: 'hl-shelf-mini-board', 'aria-hidden': 'true' }),
    ])
  }))

  const viewport = el('div', {
    className: 'hl-shelf-viewport',
    'aria-label': '书脊墙视口：阅读态锁死纯横向滑动',
  }, [
    el('div', { className: 'hl-shelf-stage' }, [track]),
    overview,
  ])

  view.appendChild(filters)
  view.appendChild(viewport)
  view.appendChild(el('div', { className: 'hl-shelf-hud' }, [
    el('span', { className: 'hl-shelf-hint', text: '滚轮横向滑动 · 按住左右拖拽 · 点击书脊翻开双页书' }),
    el('button', {
      type: 'button',
      className: 'hl-shelf-reset hl-shelf-mode-btn',
      text: '鸟瞰全架',
      'aria-pressed': 'false',
      'aria-label': '切换书脊墙阅读态与鸟瞰态',
    }),
  ]))
  return view
}

export function initShelfWall(view) {
  const viewport = view.querySelector('.hl-shelf-viewport')
  const stage = view.querySelector('.hl-shelf-stage')
  const track = view.querySelector('.hl-shelf-track')
  const overview = view.querySelector('.hl-shelf-overview')
  if (!viewport || !stage || !track) return
  const pills = Array.from(view.querySelectorAll('.hl-shelf-cat-pill'))
  const zones = Array.from(track.querySelectorAll('.hl-shelf-zone'))
  const miniZones = overview ? Array.from(overview.querySelectorAll('.hl-shelf-zone-mini')) : []
  const hint = view.querySelector('.hl-shelf-hint')
  const modeBtn = view.querySelector('.hl-shelf-mode-btn')
  let mode = 'reading'
  let width = 800
  let maxScroll = 0
  let scrollX = 0
  let targetScroll = 0
  let activeIndex = -1
  let lastReadingScroll = 0
  let lastReadingCategory = -1
  let drag = null
  let suppressClick = false
  let raf = 0
  let flipAnim = null
  let alive = true

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

  function measure() {
    width = Math.max(280, Math.round(viewport.clientWidth || view.clientWidth || 800))
  }

  function layoutMetrics() {
    measure()
    if (!zones.length) {
      maxScroll = 0
      return
    }
    const first = zones[0]
    const last = zones[zones.length - 1]
    const padLeft = Math.max(24, Math.round(width / 2 - first.offsetWidth / 2))
    const padRight = Math.max(24, Math.round(width / 2 - last.offsetWidth / 2))
    track.style.paddingLeft = padLeft + 'px'
    track.style.paddingRight = padRight + 'px'
    maxScroll = Math.max(0, Math.round(track.scrollWidth - width))
    const booksProbe = zones[0].querySelector('.hl-shelf-zone-books')
    if (booksProbe && booksProbe.clientHeight > 0) {
      view.style.setProperty('--hl-shelf-book-h', Math.max(140, Math.round(booksProbe.clientHeight - 22)) + 'px')
    }
    scrollX = clamp(scrollX, 0, maxScroll)
    targetScroll = clamp(targetScroll, 0, maxScroll)
  }

  function applyScrollTransform() {
    track.style.transform = 'translate3d(' + (-scrollX).toFixed(2) + 'px, 0px, 0px)'
  }

  function updatePills() {
    pills.forEach((pill, index) => {
      const active = index === activeIndex
      pill.classList.toggle('is-active', active)
      pill.setAttribute('aria-pressed', active ? 'true' : 'false')
    })
  }

  function updateActiveFromScroll() {
    if (mode !== 'reading' || !zones.length) return
    const focus = scrollX + width / 2
    let best = 0
    let bestDistance = Infinity
    zones.forEach((zone, index) => {
      const zoneCenter = zone.offsetLeft + zone.offsetWidth / 2
      const distance = Math.abs(zoneCenter - focus)
      if (distance < bestDistance) {
        bestDistance = distance
        best = index
      }
    })
    if (best !== activeIndex) {
      activeIndex = best
      updatePills()
    }
  }

  function applyScroll() {
    applyScrollTransform()
    updateActiveFromScroll()
  }

  function cancelScrollAnimation() {
    if (raf) {
      window.cancelAnimationFrame(raf)
      raf = 0
    }
  }

  function tick() {
    raf = 0
    if (!alive || mode !== 'reading' || drag) return
    const diff = targetScroll - scrollX
    if (Math.abs(diff) < 0.35) {
      scrollX = targetScroll
      applyScroll()
      return
    }
    scrollX += diff * 0.2
    if (Math.abs(targetScroll - scrollX) < 0.1) scrollX = targetScroll
    applyScroll()
    raf = window.requestAnimationFrame(tick)
  }

  function requestScrollAnimation() {
    if (!raf && alive && mode === 'reading') raf = window.requestAnimationFrame(tick)
  }

  function categoryTarget(index) {
    const zone = zones[index]
    if (!zone) return 0
    return clamp(zone.offsetLeft + zone.offsetWidth / 2 - width / 2, 0, maxScroll)
  }

  function selectCategory(index, immediate) {
    if (!zones.length) return
    const nextIndex = clamp(Number(index) || 0, 0, zones.length - 1)
    activeIndex = nextIndex
    updatePills()
    targetScroll = categoryTarget(nextIndex)
    if (immediate) {
      cancelScrollAnimation()
      scrollX = targetScroll
      applyScroll()
      lastReadingScroll = scrollX
      lastReadingCategory = activeIndex
      return
    }
    requestScrollAnimation()
  }

  function applyMode(nextMode) {
    mode = nextMode
    view.dataset.shelfMode = mode
    if (mode === 'overview') {
      stage.setAttribute('aria-hidden', 'true')
      if (overview) {
        overview.hidden = false
        overview.setAttribute('aria-hidden', 'false')
      }
      if (modeBtn) {
        modeBtn.textContent = '返回阅读'
        modeBtn.setAttribute('aria-pressed', 'true')
      }
      if (hint) hint.textContent = '点击书区或类别牌放大阅读 · 六区两层藏书概览'
      drag = null
      suppressClick = false
      view.__hlSuppressClick = false
      viewport.classList.remove('is-dragging')
    } else {
      stage.setAttribute('aria-hidden', 'false')
      if (overview) {
        overview.hidden = true
        overview.setAttribute('aria-hidden', 'true')
      }
      if (modeBtn) {
        modeBtn.textContent = '鸟瞰全架'
        modeBtn.setAttribute('aria-pressed', 'false')
      }
      if (hint) hint.textContent = '滚轮横向滑动 · 按住左右拖拽 · 点击书脊翻开双页书'
    }
  }

  function showOverview() {
    if (mode === 'overview') return
    cancelScrollAnimation()
    lastReadingScroll = scrollX
    lastReadingCategory = activeIndex >= 0 ? activeIndex : 0
    if (flipAnim) {
      flipAnim.cancel()
      flipAnim = null
    }
    stage.style.transform = ''
    applyMode('overview')
    const targetIndex = lastReadingCategory
    scrollX = categoryTarget(targetIndex)
    targetScroll = scrollX
    applyScrollTransform()
  }

  function returnToReading() {
    if (mode === 'reading') return
    if (flipAnim) {
      flipAnim.cancel()
      flipAnim = null
    }
    stage.style.transform = ''
    applyMode('reading')
    cancelScrollAnimation()
    layoutMetrics()
    targetScroll = clamp(lastReadingScroll, 0, maxScroll)
    scrollX = targetScroll
    if (lastReadingCategory >= 0) activeIndex = lastReadingCategory
    updatePills()
    applyScroll()
    lastReadingScroll = scrollX
    lastReadingCategory = activeIndex
  }

  function enterCategoryFromOverview(index, fromRect) {
    if (!zones.length) return
    const targetIndex = clamp(Number(index) || 0, 0, zones.length - 1)
    if (flipAnim) {
      flipAnim.cancel()
      flipAnim = null
    }
    stage.style.transform = ''
    applyMode('reading')
    cancelScrollAnimation()
    layoutMetrics()
    targetScroll = categoryTarget(targetIndex)
    scrollX = targetScroll
    activeIndex = targetIndex
    updatePills()
    applyScroll()
    lastReadingScroll = scrollX
    lastReadingCategory = activeIndex
    if (!fromRect || typeof stage.animate !== 'function') return
    const stageRect = stage.getBoundingClientRect()
    const toRect = zones[targetIndex].getBoundingClientRect()
    if (!(fromRect.width > 0) || !(toRect.width > 0) || !(stageRect.width > 0)) return
    // FLIP：让鸟瞰书区的屏幕矩形平滑放大并飞出到阅读态居中目标，视觉上锁住被点书区。
    const scale = clamp(fromRect.width / toRect.width, 0.2, 3)
    const tx = fromRect.left - stageRect.left - scale * (toRect.left - stageRect.left)
    const ty = fromRect.top - stageRect.top - scale * (toRect.top - stageRect.top)
    const anim = stage.animate([
      {
        transform: 'translate(' + tx.toFixed(2) + 'px, ' + ty.toFixed(2) + 'px) scale(' + scale.toFixed(4) + ')',
        opacity: 0.72,
      },
      { transform: 'translate(0px, 0px) scale(1)', opacity: 1 },
    ], { duration: 460, easing: 'cubic-bezier(0.2, 0.82, 0.2, 1)' })
    flipAnim = anim
    anim.onfinish = () => { if (flipAnim === anim) flipAnim = null }
    anim.oncancel = () => { if (flipAnim === anim) flipAnim = null }
  }

  function onWheel(event) {
    if (mode !== 'reading' || drag) return
    event.preventDefault()
    let delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX
    if (event.deltaMode === 1) delta *= 18
    else if (event.deltaMode === 2) delta *= width
    if (!delta) return
    targetScroll = clamp(targetScroll + delta, 0, maxScroll)
    requestScrollAnimation()
  }

  function onPointerDown(event) {
    if (mode !== 'reading') return
    if (event.button !== undefined && event.button !== 0) return
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScroll: scrollX,
      moved: false,
    }
  }

  function onPointerMove(event) {
    if (!drag || event.pointerId !== drag.pointerId || mode !== 'reading') return
    const dx = event.clientX - drag.startX
    if (!drag.moved && Math.abs(dx) > 5) {
      drag.moved = true
      suppressClick = true
      view.__hlSuppressClick = true
      viewport.classList.add('is-dragging')
      cancelScrollAnimation()
      try { viewport.setPointerCapture(drag.pointerId) } catch {}
    }
    if (!drag.moved) return
    cancelScrollAnimation()
    scrollX = clamp(drag.startScroll - dx, 0, maxScroll)
    targetScroll = scrollX
    applyScroll()
  }

  function onPointerUp(event) {
    if (!drag) return
    if (event.pointerId !== undefined && event.pointerId !== drag.pointerId) return
    const wasMoved = drag.moved
    const pointerId = drag.pointerId
    drag = null
    if (!wasMoved) return
    try { viewport.releasePointerCapture(pointerId) } catch {}
    viewport.classList.remove('is-dragging')
    lastReadingScroll = scrollX
    lastReadingCategory = activeIndex
    window.setTimeout(() => {
      suppressClick = false
      if (alive) view.__hlSuppressClick = false
    }, 110)
  }

  function onClickCapture(event) {
    if (!suppressClick) return
    event.preventDefault()
    event.stopPropagation()
  }

  function onModeClick() {
    if (mode === 'overview') returnToReading()
    else showOverview()
  }

  function onPillClick(event) {
    const button = event.currentTarget
    const index = Number(button.dataset.shelfCat)
    if (!Number.isFinite(index)) return
    if (mode === 'overview') {
      const mini = miniZones[index]
      enterCategoryFromOverview(index, (mini || button).getBoundingClientRect())
    } else {
      selectCategory(index, false)
    }
  }

  function onOverviewClick(event) {
    if (mode !== 'overview') return
    const mini = event.target && typeof event.target.closest === 'function'
      ? event.target.closest('.hl-shelf-zone-mini') : null
    if (!mini || !overview || !overview.contains(mini)) return
    const index = Number(mini.dataset.shelfCat)
    if (!Number.isFinite(index)) return
    enterCategoryFromOverview(index, mini.getBoundingClientRect())
  }

  function onResize() {
    if (!alive) return
    layoutMetrics()
    if (mode !== 'reading') return
    cancelScrollAnimation()
    const targetIndex = activeIndex >= 0 ? activeIndex : 0
    targetScroll = categoryTarget(targetIndex)
    scrollX = targetScroll
    applyScroll()
    lastReadingScroll = scrollX
    lastReadingCategory = activeIndex
  }

  for (const pill of pills) pill.addEventListener('click', onPillClick)
  if (overview) overview.addEventListener('click', onOverviewClick)
  if (modeBtn) modeBtn.addEventListener('click', onModeClick)
  viewport.addEventListener('wheel', onWheel, { passive: false })
  viewport.addEventListener('pointerdown', onPointerDown)
  viewport.addEventListener('pointermove', onPointerMove)
  viewport.addEventListener('pointerup', onPointerUp)
  viewport.addEventListener('pointercancel', onPointerUp)
  viewport.addEventListener('click', onClickCapture, true)

  applyMode('reading')
  layoutMetrics()
  let initialIndex = 0
  for (let zi = 0; zi < zones.length; zi += 1) {
    if (zones[zi].querySelector('.hl-spine')) {
      initialIndex = zi
      break
    }
  }
  selectCategory(initialIndex, true)

  let resizeObserver = null
  if (typeof window.ResizeObserver === 'function') {
    resizeObserver = new window.ResizeObserver(onResize)
    resizeObserver.observe(viewport)
  } else {
    window.addEventListener('resize', onResize)
  }

  setViewCleanup(() => {
    alive = false
    cancelScrollAnimation()
    if (flipAnim) {
      flipAnim.cancel()
      flipAnim = null
    }
    if (resizeObserver) resizeObserver.disconnect()
    else window.removeEventListener('resize', onResize)
    for (const pill of pills) pill.removeEventListener('click', onPillClick)
    if (overview) overview.removeEventListener('click', onOverviewClick)
    if (modeBtn) modeBtn.removeEventListener('click', onModeClick)
    viewport.removeEventListener('wheel', onWheel)
    viewport.removeEventListener('pointerdown', onPointerDown)
    viewport.removeEventListener('pointermove', onPointerMove)
    viewport.removeEventListener('pointerup', onPointerUp)
    viewport.removeEventListener('pointercancel', onPointerUp)
    viewport.removeEventListener('click', onClickCapture, true)
    view.__hlSuppressClick = false
    stage.style.transform = ''
  })
}
