// Pure safe DOM constructors for Hanlin standalone UI.
// Zero raw HTML string injection; all text passes through textContent / createTextNode.
import { BRAND_LOGO_SRC, categoryIndex } from './tokens.js'

export function clearNode(node) {
  if (!node) return node
  while (node.firstChild) node.removeChild(node.firstChild)
  return node
}

export function appendChildren(node, children) {
  if (children === undefined || children === null || children === false) return node
  const list = Array.isArray(children) ? children : [children]
  for (const child of list) {
    if (child === undefined || child === null || child === false) continue
    if (Array.isArray(child)) {
      appendChildren(node, child)
      continue
    }
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)))
    } else {
      node.appendChild(child)
    }
  }
  return node
}

export function el(tag, attrs, children) {
  const node = document.createElement(tag)
  if (attrs) {
    for (const key of Object.keys(attrs)) {
      const value = attrs[key]
      if (value === undefined || value === null || value === false) continue
      if (key === 'className') node.className = String(value)
      else if (key === 'text') node.textContent = String(value)
      else if (key === 'value') node.value = value
      else if (key === 'checked') node.checked = Boolean(value)
      else if (key === 'disabled') node.disabled = Boolean(value)
      else if (key === 'selected') node.selected = Boolean(value)
      else if (key === 'open') node.open = Boolean(value)
      else if (key === 'dataset') {
        for (const dataKey of Object.keys(value)) {
          if (value[dataKey] !== undefined && value[dataKey] !== null) {
            node.dataset[dataKey] = String(value[dataKey])
          }
        }
      } else if (key === 'style' && typeof value === 'object') {
        for (const styleKey of Object.keys(value)) {
          if (styleKey.startsWith('--')) node.style.setProperty(styleKey, String(value[styleKey]))
          else node.style[styleKey] = value[styleKey]
        }
      } else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value)
      } else {
        node.setAttribute(key, value === true ? '' : String(value))
      }
    }
  }
  return appendChildren(node, children)
}

export function svgEl(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  if (attrs) {
    for (const key of Object.keys(attrs)) node.setAttribute(key, String(attrs[key]))
  }
  return node
}

export function createHlLineIcon(kind) {
  const svg = svgEl('svg', {
    class: 'hl-line-icon hl-line-icon-' + kind,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.75',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })
  const add = (tag, attrs) => svg.appendChild(svgEl(tag, attrs))
  if (kind === 'refresh') {
    add('path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' })
    add('path', { d: 'M21 3v6h-6' })
  } else if (kind === 'settings') {
    add('line', { x1: '4', y1: '6', x2: '20', y2: '6' })
    add('circle', { cx: '9', cy: '6', r: '2' })
    add('line', { x1: '4', y1: '12', x2: '20', y2: '12' })
    add('circle', { cx: '15', cy: '12', r: '2' })
    add('line', { x1: '4', y1: '18', x2: '20', y2: '18' })
    add('circle', { cx: '10', cy: '18', r: '2' })
  } else if (kind === 'reset-view') {
    add('circle', { cx: '12', cy: '12', r: '3' })
    add('path', { d: 'M12 3v3M12 18v3M3 12h3M18 12h3' })
  }
  return svg
}

export function buildPill(text, tone) {
  return el('span', { className: 'hl-pill' + (tone ? ' ' + tone : ''), text })
}

export function buildHeaderMetric(label, value, opts = {}) {
  return el('span', { className: 'hl-header-metric' + (opts.tone ? ' is-' + opts.tone : '') }, [
    opts.dot ? el('span', { className: 'hl-header-metric-dot', 'aria-hidden': 'true' }) : null,
    el('span', { className: 'hl-header-metric-label', text: label }),
    el('strong', { className: 'hl-header-metric-num', text: String(value) }),
  ])
}

export function buildCategoryPill(category) {
  const index = categoryIndex(category)
  return el('span', { className: 'hl-pill hl-cat-pill hl-cat-' + index, text: category })
}

export function makeBrandLogo() {
  return el('img', {
    className: 'hl-brand-logo',
    src: BRAND_LOGO_SRC,
    alt: '',
    width: '26',
    height: '26',
    draggable: 'false',
    'aria-hidden': 'true',
  })
}

export function openSimpleModal(id, ariaLabel, className) {
  const old = document.getElementById(id)
  if (old && old.parentNode) old.parentNode.removeChild(old)
  const overlay = el('div', {
    id,
    className: 'hl-modal' + (className ? ' ' + className : ''),
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': ariaLabel,
  })
  document.body.appendChild(overlay)
  return overlay
}

export function closeSimpleModal(id) {
  const node = document.getElementById(id)
  if (node && node.parentNode) node.parentNode.removeChild(node)
}
