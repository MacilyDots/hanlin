// Wangchao-series unstyled, accessible UI primitives (zero dependencies, safe DOM APIs only).
import { el, svgEl } from './dom.js'

const dialogStack = []

export function pushDialog(id, onClose) {
  removeDialogEntry(id)
  dialogStack.push({ id, onClose })
}

export function popDialog(id) {
  removeDialogEntry(id)
}

function removeDialogEntry(id) {
  for (let i = dialogStack.length - 1; i >= 0; i -= 1) {
    if (dialogStack[i].id === id) dialogStack.splice(i, 1)
  }
}

export function handleTopDialogEscape() {
  if (dialogStack.length === 0) return false
  const top = dialogStack[dialogStack.length - 1]
  if (top && typeof top.onClose === 'function') {
    top.onClose()
    return true
  }
  return false
}

export function closeIconSvg() {
  const icon = svgEl('svg', {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })
  icon.appendChild(svgEl('path', { d: 'M18 6L6 18M6 6l12 12' }))
  return icon
}

export function searchIconSvg() {
  const icon = svgEl('svg', {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })
  icon.appendChild(svgEl('circle', { cx: '11', cy: '11', r: '7' }))
  icon.appendChild(svgEl('path', { d: 'M20 20l-3.5-3.5' }))
  return icon
}

export function createSwitch({ checked = false, label = '', disabled = false, onChange } = {}) {
  return el('button', {
    type: 'button',
    role: 'switch',
    className: 'hl-source-switch' + (checked ? ' is-on' : ''),
    'aria-checked': checked ? 'true' : 'false',
    'aria-label': label,
    disabled,
    onclick: (event) => {
      event.stopPropagation()
      if (!disabled && typeof onChange === 'function') onChange(!checked)
    },
  }, [el('span', { className: 'hl-source-switch-knob', 'aria-hidden': 'true' })])
}

export function createStepper(steps, activeIndex = 0) {
  return el('ol', { className: 'wc-stepper', role: 'list', 'aria-label': '引导步骤' }, steps.map((label, idx) => {
    const stateClass = idx < activeIndex ? 'is-done' : (idx === activeIndex ? 'is-active' : 'is-pending')
    return el('li', {
      className: 'wc-step ' + stateClass,
      'aria-current': idx === activeIndex ? 'step' : undefined,
    }, [
      el('span', { className: 'wc-step-num', text: String(idx + 1) }),
      el('span', { className: 'wc-step-label', text: label }),
      idx < steps.length - 1 ? el('span', { className: 'wc-step-rail', 'aria-hidden': 'true' }) : null,
    ])
  }))
}

export function createDialog({ id, title, subtitle = '', className = '', onClose, bodyChildren = [], footerChildren = [] } = {}) {
  const closeBtn = el('button', {
    type: 'button',
    className: 'hl-settings-close',
    title: '关闭 (Esc)',
    'aria-label': '关闭',
    onclick: onClose,
  }, [closeIconSvg()])

  const card = el('div', {
    className: 'wc-dialog-card ' + className,
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': title,
    onclick: (event) => event.stopPropagation(),
  }, [
    el('header', { className: 'wc-dialog-head' }, [
      el('div', { className: 'wc-dialog-title-group' }, [
        el('h2', { className: 'wc-dialog-title', text: title }),
        subtitle ? el('p', { className: 'wc-dialog-sub', text: subtitle }) : null,
      ]),
      closeBtn,
    ]),
    el('div', { className: 'wc-dialog-body' }, bodyChildren),
    footerChildren.length ? el('footer', { className: 'wc-dialog-foot' }, footerChildren) : null,
  ])

  const backdrop = el('div', {
    id,
    className: 'wc-dialog-backdrop',
    onclick: onClose,
  }, [card])

  return { backdrop, card }
}

export function createDropzone({ accept = ['.zip', '.json', '.md'], label = '拖拽导出包至此，或点击选择', hint = '', onFile, onError } = {}) {
  const exts = accept.map((ext) => ext.toLowerCase())
  const input = el('input', {
    type: 'file',
    className: 'wc-dropzone-input',
    accept: exts.join(','),
    tabindex: '-1',
    onchange: () => {
      const file = input.files && input.files[0]
      handle(file)
      input.value = ''
    },
  })

  const zone = el('div', {
    className: 'wc-dropzone',
    role: 'button',
    tabindex: '0',
    'aria-label': label,
    onclick: () => input.click(),
    onkeydown: (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        input.click()
      }
    },
    ondragover: (event) => {
      event.preventDefault()
      zone.classList.add('is-drag')
    },
    ondragleave: () => zone.classList.remove('is-drag'),
    ondrop: (event) => {
      event.preventDefault()
      zone.classList.remove('is-drag')
      const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]
      handle(file)
    },
  }, [
    input,
    el('div', { className: 'wc-dropzone-label', text: label }),
    hint ? el('div', { className: 'wc-dropzone-hint', text: hint }) : null,
  ])

  function handle(file) {
    if (!file) return
    const name = String(file.name || '').toLowerCase()
    const valid = exts.some((ext) => name.endsWith(ext))
    if (!valid) {
      zone.classList.add('is-error')
      if (typeof onError === 'function') onError('仅支持 ' + exts.join(' / ') + ' 文件')
      window.setTimeout(() => zone.classList.remove('is-error'), 1800)
      return
    }
    zone.classList.remove('is-error')
    if (typeof onFile === 'function') onFile(file)
  }

  return zone
}
