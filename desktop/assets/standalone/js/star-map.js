// Native Canvas 2D organic star sea view for Hanlin standalone UI.
import {
  LAYER_LABELS, LAYER_NUMBERS, SEMANTIC_CATEGORIES,
  filterActiveSurfaceEntries, resolveDisplayMeta, categoryIndex,
  hexToRgba, readCssVar, hashString,
} from './tokens.js'
import { clearNode, el, createHlLineIcon } from './dom.js'
import { appState, setViewCleanup, setStarControl } from './state.js'
import { openDetail, closeDetail } from './dossier-view.js'

function roundRectPath(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, Math.abs(width) / 2, Math.abs(height) / 2))
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + width, y, x + width, y + height, r)
  ctx.arcTo(x + width, y + height, x, y + height, r)
  ctx.arcTo(x, y + height, x, y, r)
  ctx.arcTo(x, y, x + width, y, r)
  ctx.closePath()
}

export function renderStarView(entries) {
  entries = filterActiveSurfaceEntries(entries)
  const counts = {}
  for (const entry of entries) {
    const meta = resolveDisplayMeta(entry)
    counts[meta.category] = (counts[meta.category] || 0) + 1
  }
  const wrap = el('div', { className: 'hl-view-card hl-star-wrap' })
  function filterPill(category, label, index) {
    const isAll = category === 'all'
    const active = isAll
    return el('button', {
      type: 'button',
      className: 'hl-star-filter-pill' + (active ? ' is-active' : ''),
      'aria-pressed': active ? 'true' : 'false',
      dataset: { starCategory: category },
      style: isAll ? null : { '--hl-filter-color': 'var(--hl-cat-' + index + ')' },
      title: isAll ? '显示全部记忆星点' : ('高亮「' + label + '」并压暗其余星点'),
      onclick: () => {
        if (wrap.__hlFilterCategory) wrap.__hlFilterCategory(category)
      },
    }, [
      el('span', { className: 'hl-star-filter-dot' + (isAll ? ' is-all' : ''), 'aria-hidden': 'true' }),
      el('span', { className: 'hl-star-filter-label', text: label }),
      el('span', { className: 'hl-star-filter-count', text: String(isAll ? entries.length : (counts[label] || 0)) }),
    ])
  }
  wrap.appendChild(el('canvas', {
    className: 'hl-star-canvas',
    'aria-label': '深空记忆星海：全部记忆融合为一片有机星海，可按六大语义类别筛选；悬停星辰显现关联星轨与名称，点击锁定星点、关联星轨与简介气泡',
  }))
  wrap.appendChild(el('div', { className: 'hl-star-filters', role: 'group', 'aria-label': '语义类别筛选' }, [
    filterPill('all', '全部', -1),
    ...SEMANTIC_CATEGORIES.map((category, index) => filterPill(category, category, index)),
  ]))
  wrap.appendChild(el('div', { className: 'hl-star-hint', text: '悬停看关联星轨 · 点击锁定星点与简介 · 再点同点或空白解除' }))
  wrap.appendChild(el('button', {
    type: 'button',
    className: 'hl-star-reset',
    title: '重置视野',
    'aria-label': '重置视野',
    onclick: () => {
      if (wrap.__hlResetView) wrap.__hlResetView()
    },
  }, [createHlLineIcon('reset-view'), el('span', { className: 'hl-star-reset-label', text: '重置视野' })]))
  wrap.appendChild(el('div', { className: 'hl-star-tooltip', hidden: true }))
  if (!entries.length) {
    wrap.appendChild(el('div', { className: 'hl-star-empty', text: '当前尚无活跃记忆星辰；历史旧档可在「卷宗」视图按状态查阅。' }))
  }
  return wrap
}

export function initStarMap(canvas, container) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const wrap = container.querySelector('.hl-star-wrap') || container
  const tooltip = wrap.querySelector('.hl-star-tooltip')
  const entries = filterActiveSurfaceEntries(appState.entries)
  const nodes = []
  const cssVar = (name) => readCssVar(name)
  const nebulaColors = SEMANTIC_CATEGORIES.map((_, ci) => cssVar('--hl-cat-' + ci))
  // 星点光晕收紧锐化，避免瓷白底色上晕成模糊墨点。
  const STAR_GLOW_RATIO = { M4: 2.1, M3: 2.2, M2: 2.2, M1: 2.3, M0: 2.3 }
  const STAR_GLOW_ALPHA = { M4: 0.28, M3: 0.22, M2: 0.18, M1: 0.15, M0: 0.12 }
  const starStyle = {
    M4: { radius: 7.4, core: cssVar('--hl-star-core'), glow: cssVar('--hl-star-m4-glow'), mid: cssVar('--hl-star-m4-mid') },
    M3: { radius: 6.2, core: cssVar('--hl-star-core'), glow: cssVar('--hl-star-m3-glow'), mid: cssVar('--hl-star-m3-mid') },
    M2: { radius: 5.0, core: cssVar('--hl-star-core'), glow: cssVar('--hl-star-m2-glow'), mid: cssVar('--hl-star-m2-mid') },
    M1: { radius: 3.6, core: cssVar('--hl-star-core'), glow: cssVar('--hl-star-m1-glow'), mid: cssVar('--hl-star-m1-mid') },
    M0: { radius: 2.8, core: cssVar('--hl-star-core'), glow: cssVar('--hl-star-m0-glow'), mid: cssVar('--hl-star-m0-mid') },
  }
  const dust = []
  for (let di = 0; di < 160; di += 1) {
    const h1 = hashString('dust-x-' + di)
    const h2 = hashString('dust-y-' + di)
    const h3 = hashString('dust-s-' + di)
    dust.push({
      x: (h1 % 10007) / 10007,
      y: (h2 % 10009) / 10009,
      r: 0.35 + ((h3 % 100) / 100) * 0.9,
      alpha: 0.14 + ((h1 % 100) / 100) * 0.42,
      phase: (h2 % 628) / 100,
      speed: 0.00032 + ((h3 % 1000) / 1000) * 0.00105,
      depth: 0.45 + ((h1 % 100) / 100) * 0.9,
    })
  }

  // 单一有机星海：所有记忆共用一片连续星域，只按哈希做自然散布，不划分六个独立方阵。
  const goldenAngle = Math.PI * (3 - Math.sqrt(5))
  const fieldRx = 520
  const fieldRy = 310
  const ordered = entries.slice().sort((a, b) => String(a.id).localeCompare(String(b.id)))
  const total = ordered.length
  ordered.forEach((entry, index) => {
    const meta = resolveDisplayMeta(entry)
    const hash = hashString(entry.id)
    const layer = LAYER_LABELS[entry.layer] ? entry.layer : 'M0'
    const angle = index * goldenAngle + ((hash % 1000) / 1000) * 0.62
    const radial = total <= 1 ? 0.06 : Math.sqrt((index + 0.45) / total)
    const jitter = 0.84 + (((hash >>> 8) % 1000) / 1000) * 0.30
    const stretchX = 1 - (((hash >>> 17) % 1000) / 1000) * 0.12
    const stretchY = 0.88 + (((hash >>> 21) % 1000) / 1000) * 0.24
    const warpX = Math.sin(index * 0.41 + (hash % 29)) * 22 * radial
    const warpY = Math.cos(index * 0.33 + (hash % 23)) * 16 * radial
    nodes.push({
      entry,
      meta,
      category: meta.category,
      layer,
      x: Math.cos(angle) * fieldRx * radial * jitter * stretchX + warpX,
      y: Math.sin(angle) * fieldRy * radial * jitter * stretchY + warpY,
      radius: (starStyle[layer] || starStyle.M0).radius * (0.94 + ((hash >>> 13) % 13) / 100),
      phase: ((hash >>> 3) % 628) / 100,
      active: !['archived', 'superseded', 'invalid'].includes(entry.status),
      candidate: entry.status === 'candidate',
      locked: Boolean(entry.locked),
      tags: Array.isArray(meta.tags) ? meta.tags.map((tag) => String(tag).toLowerCase()) : [],
    })
  })

  const bounds = { minX: -480, maxX: 480, minY: -275, maxY: 275 }
  for (const node of nodes) {
    bounds.minX = Math.min(bounds.minX, node.x - 34)
    bounds.maxX = Math.max(bounds.maxX, node.x + 34)
    bounds.minY = Math.min(bounds.minY, node.y - 34)
    bounds.maxY = Math.max(bounds.maxY, node.y + 34)
  }

  let width = 800
  let height = 600
  let dpr = 1
  const view = { tx: 0, ty: 0, scale: 1 }
  const target = { tx: 0, ty: 0, scale: 1 }
  const velocity = { tx: 0, ty: 0, scale: 0 }
  let baseScale = 0.9
  let activeCategory = ''
  let selectedNode = null
  let selectedRelated = []
  let selectedRelatedIds = {}
  let selectedStart = 0
  let hovered = null
  let hoveredRelated = []
  let hoveredRelatedIds = {}
  let hoverStart = 0
  let dragging = false
  let moved = false
  let dragStart = null
  let alive = true
  let raf = 0

  const now = () => (window.performance && typeof window.performance.now === 'function'
    ? window.performance.now() : Date.now())
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value))

  function measure() {
    width = Math.max(320, Math.round(canvas.clientWidth || wrap.clientWidth || 800))
    height = Math.max(320, Math.round(canvas.clientHeight || wrap.clientHeight || 600))
    dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1))
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
  }

  function computeFit() {
    const availW = Math.max(300, width - 92)
    const availH = Math.max(270, height - 190)
    const worldW = Math.max(420, bounds.maxX - bounds.minX)
    const worldH = Math.max(300, bounds.maxY - bounds.minY)
    const scale = clamp(Math.min(availW / worldW, availH / worldH), 0.22, 1.55)
    return {
      scale,
      tx: -((bounds.minX + bounds.maxX) / 2) * scale,
      ty: -((bounds.minY + bounds.maxY) / 2) * scale + 2,
    }
  }

  function snapCamera() {
    view.tx = target.tx
    view.ty = target.ty
    view.scale = target.scale
    velocity.tx = 0
    velocity.ty = 0
    velocity.scale = 0
  }

  function fitOverview(immediate) {
    const next = computeFit()
    baseScale = next.scale
    target.tx = next.tx
    target.ty = next.ty
    target.scale = next.scale
    if (immediate) snapCamera()
  }

  function screenPoint(worldX, worldY) {
    return {
      x: width / 2 + view.tx + worldX * view.scale,
      y: height / 2 + view.ty + worldY * view.scale,
    }
  }

  function relationsOf(node) {
    const result = []
    const seen = {}
    const add = (other) => {
      if (!other || other.entry.id === node.entry.id || seen[other.entry.id]) return
      seen[other.entry.id] = true
      result.push(other)
    }
    const category = node.meta.category
    const ownTags = node.tags.filter((tag) => tag && tag !== String(category).toLowerCase())
    for (const other of nodes) {
      let related = false
      if (ownTags.length) {
        for (const tag of ownTags) {
          if (other.tags.includes(tag)) { related = true; break }
        }
      }
      if (!related) {
        const a = node.entry
        const b = other.entry
        if (a.supersedes && (a.supersedes === b.id || a.supersedes === b.logicalId)) related = true
        else if (b.supersedes && (b.supersedes === a.id || b.supersedes === a.logicalId)) related = true
        else if (a.supersededBy && (a.supersededBy === b.id || a.supersededBy === b.logicalId)) related = true
        else if (b.supersededBy && (b.supersededBy === a.id || b.supersededBy === a.logicalId)) related = true
        else if (a.logicalId && b.logicalId && a.logicalId === b.logicalId) related = true
      }
      if (related) add(other)
    }
    if (result.length < 3) {
      const nearby = nodes
        .filter((other) => other.entry.id !== node.entry.id && other.category === node.category)
        .sort((a, b) => {
          const adx = a.x - node.x
          const ady = a.y - node.y
          const bdx = b.x - node.x
          const bdy = b.y - node.y
          return (adx * adx + ady * ady) - (bdx * bdx + bdy * bdy)
        })
      for (let ni = 0; ni < nearby.length && result.length < 3; ni += 1) add(nearby[ni])
    }
    return result
  }

  function setHovered(node) {
    if (hovered === node) return
    hovered = node
    hoveredRelated = node ? relationsOf(node) : []
    hoveredRelatedIds = {}
    for (const item of hoveredRelated) hoveredRelatedIds[item.entry.id] = true
    hoverStart = now()
  }

  function relationSource() {
    if (selectedNode) {
      return { node: selectedNode, related: selectedRelated, ids: selectedRelatedIds, start: selectedStart }
    }
    if (hovered) {
      return { node: hovered, related: hoveredRelated, ids: hoveredRelatedIds, start: hoverStart }
    }
    return null
  }

  function updateFilterPills() {
    const pills = wrap.querySelectorAll('.hl-star-filter-pill')
    for (const pill of pills) {
      const category = pill.dataset.starCategory || pill.dataset.category
      const active = category === 'all' ? !activeCategory : activeCategory === category
      pill.classList.toggle('is-active', active)
      pill.setAttribute('aria-pressed', active ? 'true' : 'false')
    }
  }

  function zoomToCategory(category) {
    if (!category) {
      fitOverview(false)
      return
    }
    const subset = nodes.filter((node) => node.category === category)
    if (!subset.length) {
      fitOverview(false)
      return
    }
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const node of subset) {
      if (node.x < minX) minX = node.x
      if (node.x > maxX) maxX = node.x
      if (node.y < minY) minY = node.y
      if (node.y > maxY) maxY = node.y
    }
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    const spanX = Math.max(220, maxX - minX + 140)
    const spanY = Math.max(160, maxY - minY + 120)
    const nextScale = clamp(
      Math.min((width * 0.72) / spanX, (height * 0.66) / spanY),
      baseScale * 1.22,
      baseScale * 2.25,
    )
    target.scale = nextScale
    target.tx = -cx * nextScale
    target.ty = -cy * nextScale + 18
  }

  function zoomToNode(node) {
    if (!node) return
    const nextScale = clamp(Math.max(target.scale, baseScale * 2.05), baseScale * 1.65, baseScale * 2.8)
    const offsetX = width > 900 ? -Math.min(130, width * 0.11) : 0
    target.scale = nextScale
    target.tx = -node.x * nextScale + offsetX
    target.ty = -node.y * nextScale + 12
  }

  function setCategoryFilter(category) {
    let next = category || ''
    if (next && next === activeCategory) next = ''
    if (next && !SEMANTIC_CATEGORIES.includes(next)) next = ''
    if (next === activeCategory) return
    if (selectedNode) clearSelection(true)
    activeCategory = next
    updateFilterPills()
    zoomToCategory(activeCategory)
  }

  wrap.__hlFilterCategory = (category) => {
    if (!category || category === 'all') {
      if (activeCategory) {
        if (selectedNode) clearSelection(true)
        activeCategory = ''
        updateFilterPills()
      }
      fitOverview(false)
      return
    }
    setCategoryFilter(category)
  }

  function clearSelection(closePopover) {
    const had = Boolean(selectedNode)
    selectedNode = null
    selectedRelated = []
    selectedRelatedIds = {}
    selectedStart = 0
    if (closePopover && appState.detailId && appState.detailMode === 'popover') closeDetail()
    if (!had) return
    if (activeCategory) zoomToCategory(activeCategory)
    else fitOverview(false)
  }

  function selectNode(node) {
    selectedNode = node
    selectedRelated = relationsOf(node)
    selectedRelatedIds = {}
    for (const item of selectedRelated) selectedRelatedIds[item.entry.id] = true
    selectedStart = now()
    setHovered(null)
    updateTooltip(null)
    zoomToNode(node)
    const rect = canvas.getBoundingClientRect()
    const anchorX = rect.left + width / 2 + target.tx + node.x * target.scale
    const anchorY = rect.top + height / 2 + target.ty + node.y * target.scale
    openDetail(node.entry.id, {
      mode: 'popover',
      anchor: { x: anchorX, y: anchorY },
    })
  }

  function nearestNode(clientX, clientY) {
    const rect = canvas.getBoundingClientRect()
    const px = clientX - rect.left
    const py = clientY - rect.top
    let nearest = null
    let best = Infinity
    for (const node of nodes) {
      const pos = screenPoint(node.x, node.y)
      const dx = pos.x - px
      const dy = pos.y - py
      const distance = dx * dx + dy * dy
      const hit = Math.max(17, node.radius * view.scale + 9)
      if (distance <= hit * hit && distance < best) {
        best = distance
        nearest = node
      }
    }
    return nearest
  }

  function updateTooltip(node, clientX, clientY) {
    if (!tooltip) return
    if (!node) {
      tooltip.hidden = true
      return
    }
    if (tooltip.__hlNodeId !== node.entry.id) {
      tooltip.__hlNodeId = node.entry.id
      clearNode(tooltip)
      tooltip.appendChild(el('span', { className: 'hl-star-tip-title', text: node.meta.displayTitle }))
      tooltip.appendChild(el('span', { className: 'hl-star-tip-layer', text: '✦ ' + (LAYER_LABELS[node.layer] || node.layer) }))
    }
    tooltip.hidden = false
    const rect = wrap.getBoundingClientRect()
    const tipW = tooltip.offsetWidth || 180
    const tipH = tooltip.offsetHeight || 28
    let left = clientX - rect.left + 16
    let top = clientY - rect.top - tipH - 10
    if (left + tipW > rect.width - 12) left = clientX - rect.left - tipW - 14
    if (left < 12) left = 12
    if (top < 86) top = clientY - rect.top + 18
    if (top + tipH > rect.height - 12) top = rect.height - tipH - 12
    tooltip.style.left = Math.round(left) + 'px'
    tooltip.style.top = Math.round(top) + 'px'
  }

  function nodeAlpha(node) {
    let dim = 1
    const source = relationSource()
    if (source) {
      const focused = source.node.entry.id === node.entry.id || source.ids[node.entry.id]
      dim = focused ? 1 : 0.18
    } else if (activeCategory) {
      dim = node.category === activeCategory ? 1 : 0.15
    }
    return dim * (node.active ? 1 : 0.46)
  }

  function quadPoint(a, control, b, t) {
    const inv = 1 - t
    return {
      x: inv * inv * a.x + 2 * inv * t * control.x + t * t * b.x,
      y: inv * inv * a.y + 2 * inv * t * control.y + t * t * b.y,
    }
  }

  function drawDust(time) {
    ctx.save()
    ctx.fillStyle = cssVar('--hl-star-dust')
    const parallaxX = view.tx * 0.045
    const parallaxY = view.ty * 0.045
    for (const item of dust) {
      const x = ((item.x * width + parallaxX * item.depth) % width + width) % width
      const y = ((item.y * height + parallaxY * item.depth) % height + height) % height
      const alpha = item.alpha * (0.62 + 0.38 * Math.sin(time * item.speed + item.phase))
      ctx.globalAlpha = Math.max(0.03, alpha)
      ctx.beginPath()
      ctx.arc(x, y, item.r, 0, Math.PI * 2)
      ctx.fill()
    }
    ctx.restore()
  }

  function drawNebula(time) {
    const washes = [
      { x: -230, y: -110, rx: 430, ry: 270, color: nebulaColors[1] || cssVar('--hl-qingdai'), alpha: 0.070 },
      { x: 230, y: 140, rx: 470, ry: 290, color: nebulaColors[3] || cssVar('--hl-ochre'), alpha: 0.052 },
      { x: 50, y: -30, rx: 330, ry: 210, color: nebulaColors[2] || cssVar('--hl-jade'), alpha: 0.036 },
    ]
    washes.forEach((wash, index) => {
      const pulse = 1 + Math.sin(time * 0.00038 + index * 1.1) * 0.025
      const rx = wash.rx * pulse
      const ry = wash.ry * pulse
      ctx.save()
      ctx.translate(wash.x, wash.y)
      ctx.scale(1, ry / rx)
      const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, rx * 1.08)
      gradient.addColorStop(0, hexToRgba(wash.color, wash.alpha))
      gradient.addColorStop(0.45, hexToRgba(wash.color, wash.alpha * 0.42))
      gradient.addColorStop(1, hexToRgba(wash.color, 0))
      ctx.fillStyle = gradient
      ctx.beginPath()
      ctx.arc(0, 0, rx * 1.08, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
    })
  }

  function drawRelationLines(time) {
    const source = relationSource()
    if (!source || !source.related.length) return
    const hoverStyle = starStyle[source.node.layer] || starStyle.M2
    ctx.save()
    ctx.globalCompositeOperation = 'source-over'
    source.related.forEach((other, index) => {
      const progress = clamp((time - source.start - index * 55) / 560, 0, 1)
      if (progress <= 0) return
      const eased = 1 - Math.pow(1 - progress, 3)
      const dx = other.x - source.node.x
      const dy = other.y - source.node.y
      const length = Math.sqrt(dx * dx + dy * dy) || 1
      const normalX = -dy / length
      const normalY = dx / length
      const bend = (index % 2 === 0 ? 1 : -1) * Math.min(42, length * 0.16 + 8)
      const control = {
        x: (source.node.x + other.x) / 2 + normalX * bend,
        y: (source.node.y + other.y) / 2 + normalY * bend,
      }
      ctx.beginPath()
      ctx.moveTo(source.node.x, source.node.y)
      for (let step = 1; step <= 28; step += 1) {
        const point = quadPoint(source.node, control, other, eased * step / 28)
        ctx.lineTo(point.x, point.y)
      }
      const lineGradient = ctx.createLinearGradient(source.node.x, source.node.y, other.x, other.y)
      lineGradient.addColorStop(0, hexToRgba(hoverStyle.glow, 0.82))
      lineGradient.addColorStop(0.6, hexToRgba((starStyle[other.layer] || starStyle.M2).glow, 0.40))
      lineGradient.addColorStop(1, hexToRgba(cssVar('--hl-qingdai'), 0.18))
      ctx.strokeStyle = lineGradient
      ctx.lineWidth = Math.max(0.85, 1.15 / Math.max(0.8, view.scale))
      ctx.shadowColor = hexToRgba(hoverStyle.glow, 0.55)
      ctx.shadowBlur = 6
      ctx.stroke()
      ctx.shadowBlur = 0
      if (progress >= 0.98) {
        const flowT = (time * 0.00042 + index * 0.163) % 1
        const bead = quadPoint(source.node, control, other, flowT)
        const beadRadius = 6.4 / Math.max(0.75, view.scale)
        const beadGradient = ctx.createRadialGradient(bead.x, bead.y, 0, bead.x, bead.y, beadRadius)
        beadGradient.addColorStop(0, hexToRgba(cssVar('--hl-star-core'), 0.92))
        beadGradient.addColorStop(0.32, hexToRgba(hoverStyle.glow, 0.66))
        beadGradient.addColorStop(1, hexToRgba(hoverStyle.glow, 0))
        ctx.globalAlpha = 0.88
        ctx.fillStyle = beadGradient
        ctx.beginPath()
        ctx.arc(bead.x, bead.y, beadRadius, 0, Math.PI * 2)
        ctx.fill()
        ctx.globalAlpha = 1
      }
    })
    ctx.restore()
  }

  function drawStars(time) {
    ctx.save()
    ctx.globalCompositeOperation = 'source-over'
    const source = relationSource()
    const isDark = document.documentElement.dataset.theme === 'dark'
    for (const node of nodes) {
      const style = starStyle[node.layer] || starStyle.M0
      const alpha = nodeAlpha(node)
      if (alpha <= 0.01) continue
      const catColor = nebulaColors[categoryIndex(node.category)] || style.glow
      const isFocused = (selectedNode && selectedNode.entry.id === node.entry.id)
        || (hovered && hovered.entry.id === node.entry.id)
      const highlighted = source && (source.node.entry.id === node.entry.id || source.ids[node.entry.id])
      const twinkle = 0.5 + 0.5 * Math.sin(time * 0.0020 + node.phase)

      // 精巧锐利的星点尺寸：收敛雾团，突出通透晶莹的星核与细芒
      const baseR = Math.max(1.8, node.radius * 0.54)
      const coreR = baseR * (0.95 + twinkle * 0.10) * (isFocused ? 1.28 : (highlighted ? 1.14 : 1))
      const haloR = coreR * (node.layer === 'M4' ? 3.2 : (node.layer === 'M3' ? 2.6 : 2.1))
      const haloAlpha = (isDark ? 0.28 : 0.20) * (0.85 + twinkle * 0.25) * (isFocused ? 1.45 : 1)

      // 1. 极克制的内层星晕（不再糊成灰雾球）
      const glow = ctx.createRadialGradient(node.x, node.y, 0, node.x, node.y, haloR)
      glow.addColorStop(0, hexToRgba(catColor, Math.min(0.55, haloAlpha)))
      glow.addColorStop(0.45, hexToRgba(catColor, haloAlpha * 0.28))
      glow.addColorStop(1, hexToRgba(catColor, 0))
      ctx.globalAlpha = alpha
      ctx.fillStyle = glow
      ctx.beginPath()
      ctx.arc(node.x, node.y, haloR, 0, Math.PI * 2)
      ctx.fill()

      // 2. 针尖四角星芒（M4 / M3 / 锁定 / 焦点星）
      if (node.layer === 'M4' || node.layer === 'M3' || node.entry.locked || isFocused) {
        const rayLen = coreR * (isFocused ? 5.2 : (node.layer === 'M4' ? 4.4 : 3.2)) * (0.90 + twinkle * 0.18)
        const rayColor = node.layer === 'M4' ? cssVar('--hl-star-ray') : catColor
        const rayW = Math.max(0.55, 0.85 / Math.max(0.85, view.scale))
        ctx.globalAlpha = alpha * (isFocused ? 0.72 : (node.layer === 'M4' ? 0.56 : 0.34))
        const hGrad = ctx.createLinearGradient(node.x - rayLen, node.y, node.x + rayLen, node.y)
        hGrad.addColorStop(0, hexToRgba(rayColor, 0))
        hGrad.addColorStop(0.5, hexToRgba(rayColor, 0.92))
        hGrad.addColorStop(1, hexToRgba(rayColor, 0))
        ctx.fillStyle = hGrad
        ctx.fillRect(node.x - rayLen, node.y - rayW / 2, rayLen * 2, rayW)
        const vGrad = ctx.createLinearGradient(node.x, node.y - rayLen, node.x, node.y + rayLen)
        vGrad.addColorStop(0, hexToRgba(rayColor, 0))
        vGrad.addColorStop(0.5, hexToRgba(rayColor, 0.92))
        vGrad.addColorStop(1, hexToRgba(rayColor, 0))
        ctx.fillStyle = vGrad
        ctx.fillRect(node.x - rayW / 2, node.y - rayLen, rayW, rayLen * 2)
      }

      // 3. 锐利彩色星身 + 针尖冰白高光核
      ctx.globalAlpha = alpha * (0.90 + twinkle * 0.10)
      ctx.fillStyle = catColor
      ctx.beginPath()
      ctx.arc(node.x, node.y, coreR, 0, Math.PI * 2)
      ctx.fill()

      ctx.globalAlpha = alpha * (isDark ? 0.96 : 0.78)
      ctx.fillStyle = isDark ? '#f8fcff' : '#ffffff'
      ctx.beginPath()
      ctx.arc(node.x, node.y, Math.max(0.95, coreR * 0.46), 0, Math.PI * 2)
      ctx.fill()

      // 4. 待审核 / 锁定 / 选中细环
      if (node.candidate) {
        const ringPulse = 0.48 + 0.24 * Math.sin(time * 0.002 + node.phase)
        ctx.globalAlpha = alpha * ringPulse
        ctx.strokeStyle = cssVar('--hl-star-candidate')
        ctx.lineWidth = Math.max(0.75, 1.0 / Math.max(0.8, view.scale))
        ctx.beginPath()
        ctx.arc(node.x, node.y, coreR + 4.0 / Math.max(0.8, view.scale), 0, Math.PI * 2)
        ctx.stroke()
      }
      if (selectedNode && selectedNode.entry.id === node.entry.id) {
        ctx.globalAlpha = 0.95
        ctx.strokeStyle = cssVar('--hl-gold-line')
        ctx.lineWidth = Math.max(0.9, 1.35 / Math.max(0.8, view.scale))
        ctx.beginPath()
        ctx.arc(node.x, node.y, coreR + 6.4 / Math.max(0.8, view.scale), 0, Math.PI * 2)
        ctx.stroke()
      } else if (hovered && hovered.entry.id === node.entry.id) {
        ctx.globalAlpha = 0.72
        ctx.strokeStyle = cssVar('--hl-ink-1')
        ctx.lineWidth = Math.max(0.7, 1.0 / Math.max(0.8, view.scale))
        ctx.beginPath()
        ctx.arc(node.x, node.y, coreR + 5.6 / Math.max(0.8, view.scale), 0, Math.PI * 2)
        ctx.stroke()
      }
    }
    ctx.restore()
  }

  function drawLabels() {
    // 纯星海模式：全景零常驻标签；放大到局部时为视口内所有可见星点浮出无框轻字，悬停星点已有浮窗故不再重复绘制旁字。
    const source = relationSource()
    const zoomedIn = view.scale >= baseScale * 1.48
    const hoveredId = hovered ? hovered.entry.id : null
    const list = []
    const addedIds = new Set()
    const pushNode = (node) => {
      if (!node || addedIds.has(node.entry.id)) return
      addedIds.add(node.entry.id)
      list.push(node)
    }
    if (source) {
      pushNode(source.node)
      for (const rel of source.related.slice(0, 6)) pushNode(rel)
    }
    if (zoomedIn) {
      const layerRank = { M4: 4, M3: 3, M2: 2, M1: 1, M0: 0 }
      const visible = nodes.filter((node) => {
        if (activeCategory && node.category !== activeCategory) return false
        const pt = screenPoint(node.x, node.y)
        return pt.x >= -20 && pt.x <= width + 20 && pt.y >= 64 && pt.y <= height + 20
      })
      visible.sort((a, b) => {
        const ra = (layerRank[a.layer] || 0) + (a.entry.locked ? 0.5 : 0)
        const rb = (layerRank[b.layer] || 0) + (b.entry.locked ? 0.5 : 0)
        if (rb !== ra) return rb - ra
        const pa = screenPoint(a.x, a.y)
        const pb = screenPoint(b.x, b.y)
        const da = (pa.x - width / 2) ** 2 + (pa.y - height / 2) ** 2
        const db = (pb.x - width / 2) ** 2 + (pb.y - height / 2) ** 2
        return da - db
      })
      for (const node of visible) pushNode(node)
    }
    if (!list.length) return

    const occupied = []
    const labelFontToken = width < 720 ? cssVar('--hl-fs-2xs') : cssVar('--hl-fs-xs')
    const labelFontSize = parseFloat(labelFontToken) || 11.5
    const boxHeight = labelFontSize + 6
    const isDark = document.documentElement.dataset.theme === 'dark'
    ctx.save()
    ctx.textBaseline = 'middle'
    ctx.font = '500 ' + labelFontToken + ' ' + cssVar('--hl-font-body')
    for (const node of list) {
      if (hoveredId && node.entry.id === hoveredId) continue
      const point = screenPoint(node.x, node.y)
      const radius = Math.max(5, node.radius * view.scale * 0.65)
      if (point.x < -40 || point.x > width + 40 || point.y < 60 || point.y > height + 40) continue
      const isPrimary = source && source.node.entry.id === node.entry.id
      const rawText = node.meta.displayTitle || ''
      const text = rawText.length > 18 ? (rawText.slice(0, 17) + '…') : rawText
      const textWidth = ctx.measureText(text).width
      const candidates = [
        [point.x + radius + 9, point.y - boxHeight / 2],
        [point.x - radius - 9 - textWidth, point.y - boxHeight / 2],
        [point.x - textWidth / 2, point.y - radius - boxHeight - 7],
        [point.x - textWidth / 2, point.y + radius + 7],
      ]
      let chosen = null
      let bestScore = Infinity
      for (let ci = 0; ci < candidates.length; ci += 1) {
        const rawLeft = candidates[ci][0]
        const rawTop = candidates[ci][1]
        const outOfBounds = rawLeft < 10 || rawLeft + textWidth > width - 12 || rawTop < 84 || rawTop + boxHeight > height - 12
        const left = Math.max(10, Math.min(width - textWidth - 12, rawLeft))
        const top = Math.max(84, Math.min(height - boxHeight - 12, rawTop))
        const box = { x: left - 6, y: top - 2, w: textWidth + 12, h: boxHeight + 4 }
        let overlap = 0
        for (const other of occupied) {
          const overlapW = Math.min(box.x + box.w, other.x + other.w) - Math.max(box.x, other.x)
          const overlapH = Math.min(box.y + box.h, other.y + other.h) - Math.max(box.y, other.y)
          if (overlapW > 0 && overlapH > 0) overlap += overlapW * overlapH
        }
        const hitSelf = box.x < point.x + radius + 3 && box.x + box.w > point.x - radius - 3
          && box.y < point.y + radius + 3 && box.y + box.h > point.y - radius - 3
        const score = overlap * 10 + (hitSelf ? 5000 : 0) + (outOfBounds ? 400 : 0) + ci * 0.05
        if (score < bestScore) {
          bestScore = score
          chosen = { x: left, y: top }
        }
      }
      if (!chosen || (!isPrimary && bestScore > 20)) continue
      occupied.push({ x: chosen.x - 6, y: chosen.y - 2, w: textWidth + 12, h: boxHeight + 4 })
      ctx.globalAlpha = isPrimary ? 0.96 : 0.78
      ctx.lineWidth = 3
      ctx.strokeStyle = isDark ? 'rgba(12, 20, 28, 0.86)' : 'rgba(244, 247, 248, 0.92)'
      ctx.textAlign = 'left'
      ctx.strokeText(text, chosen.x, chosen.y + boxHeight / 2)
      ctx.fillStyle = isPrimary ? cssVar('--hl-ink-1') : cssVar('--hl-ink-2')
      ctx.fillText(text, chosen.x, chosen.y + boxHeight / 2)
    }
    ctx.restore()
  }

  let lastFrameTime = 0
  function drawFrame(time) {
    if (!alive) return
    if (!document.body.contains(canvas)) {
      alive = false
      return
    }
    const dt = Math.min(0.032, Math.max(0.001, (time - (lastFrameTime || time - 16)) / 1000))
    lastFrameTime = time
    const stiffness = 150
    const damping = 21
    for (const key of ['tx', 'ty', 'scale']) {
      const acceleration = (target[key] - view[key]) * stiffness - velocity[key] * damping
      velocity[key] += acceleration * dt
      view[key] += velocity[key] * dt
    }
    if (view.scale < 0.08) view.scale = 0.08

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    drawDust(time)
    ctx.save()
    ctx.translate(width / 2 + view.tx, height / 2 + view.ty)
    ctx.scale(view.scale, view.scale)
    drawNebula(time)
    drawRelationLines(time)
    drawStars(time)
    ctx.restore()
    drawLabels()
    raf = window.requestAnimationFrame(drawFrame)
  }

  function onPointerDown(event) {
    if (event.button !== undefined && event.button !== 0) return
    dragging = true
    moved = false
    dragStart = { x: event.clientX, y: event.clientY, tx: target.tx, ty: target.ty }
    try { canvas.setPointerCapture(event.pointerId) } catch {}
    if (tooltip) tooltip.hidden = true
  }

  function onPointerMove(event) {
    if (dragging && dragStart) {
      const dx = event.clientX - dragStart.x
      const dy = event.clientY - dragStart.y
      if (Math.abs(dx) + Math.abs(dy) > 3) {
        moved = true
        canvas.classList.add('is-dragging')
      }
      if (moved) {
        target.tx = dragStart.tx + dx
        target.ty = dragStart.ty + dy
        view.tx = target.tx
        view.ty = target.ty
        velocity.tx = 0
        velocity.ty = 0
        setHovered(null)
        updateTooltip(null, event.clientX, event.clientY)
        return
      }
    }
    const node = nearestNode(event.clientX, event.clientY)
    setHovered(node)
    canvas.classList.toggle('is-hovering', Boolean(node))
    updateTooltip(node, event.clientX, event.clientY)
  }

  function onPointerUp(event) {
    if (!dragging) return
    dragging = false
    canvas.classList.remove('is-dragging')
    try { canvas.releasePointerCapture(event.pointerId) } catch {}
    const wasMoved = moved
    dragStart = null
    if (wasMoved) return
    const node = nearestNode(event.clientX, event.clientY)
    if (node) {
      if (selectedNode && selectedNode.entry.id === node.entry.id) {
        clearSelection(true)
        return
      }
      selectNode(node)
      return
    }
    if (selectedNode) {
      clearSelection(true)
      return
    }
    if (appState.detailId && appState.detailMode === 'popover') closeDetail()
  }

  function onPointerLeave() {
    if (dragging) return
    setHovered(null)
    updateTooltip(null, 0, 0)
    canvas.classList.remove('is-hovering')
  }

  function onWheel(event) {
    event.preventDefault()
    setHovered(null)
    updateTooltip(null, 0, 0)
    canvas.classList.remove('is-hovering')
    const rect = canvas.getBoundingClientRect()
    const mx = event.clientX - rect.left
    const my = event.clientY - rect.top
    const worldX = (mx - width / 2 - target.tx) / target.scale
    const worldY = (my - height / 2 - target.ty) / target.scale
    const factor = Math.exp(-event.deltaY * 0.0012)
    const nextScale = clamp(target.scale * factor, baseScale * 0.42, baseScale * 7.5)
    target.scale = nextScale
    target.tx = mx - width / 2 - worldX * nextScale
    target.ty = my - height / 2 - worldY * nextScale
  }

  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointermove', onPointerMove)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('pointercancel', onPointerUp)
  canvas.addEventListener('pointerleave', onPointerLeave)
  canvas.addEventListener('wheel', onWheel, { passive: false })

  wrap.__hlResetView = () => {
    clearSelection(true)
    activeCategory = ''
    updateFilterPills()
    const next = computeFit()
    baseScale = next.scale
    target.tx = next.tx
    target.ty = next.ty
    target.scale = next.scale
    setHovered(null)
    updateTooltip(null, 0, 0)
  }

  setStarControl({
    escape: () => {
      if (selectedNode) {
        clearSelection(true)
        return true
      }
      if (appState.detailId && appState.detailMode === 'popover') {
        closeDetail()
        return true
      }
      if (activeCategory) {
        activeCategory = ''
        updateFilterPills()
        return true
      }
      return false
    },
    onDetailClosed: () => {
      if (selectedNode) clearSelection(false)
    },
  })

  measure()
  fitOverview(true)
  updateFilterPills()

  let resizeObserver = null
  const onResize = () => {
    const oldWidth = width
    const oldHeight = height
    measure()
    if (oldWidth === width && oldHeight === height) return
    const fit = computeFit()
    baseScale = fit.scale
    target.tx = fit.tx
    target.ty = fit.ty
    target.scale = fit.scale
    snapCamera()
  }
  if (typeof window.ResizeObserver === 'function') {
    resizeObserver = new window.ResizeObserver(onResize)
    resizeObserver.observe(wrap)
  } else {
    window.addEventListener('resize', onResize)
  }
  raf = window.requestAnimationFrame(drawFrame)

  setViewCleanup(() => {
    alive = false
    if (raf) window.cancelAnimationFrame(raf)
    if (resizeObserver) resizeObserver.disconnect()
    else window.removeEventListener('resize', onResize)
    canvas.removeEventListener('pointerdown', onPointerDown)
    canvas.removeEventListener('pointermove', onPointerMove)
    canvas.removeEventListener('pointerup', onPointerUp)
    canvas.removeEventListener('pointercancel', onPointerUp)
    canvas.removeEventListener('pointerleave', onPointerLeave)
    canvas.removeEventListener('wheel', onWheel)
    wrap.__hlResetView = null
    wrap.__hlFilterCategory = null
    setStarControl(null)
  })
}
