// Three-step "入阁引导" (Onboarding & Auto-Discovery) wizard for Hanlin standalone UI.
// Talks to GET /api/standalone/onboarding/discover and POST /api/standalone/onboarding/apply.
import { errorText } from './tokens.js'
import { clearNode, el } from './dom.js'
import { standaloneApi, standalonePost } from './api.js'
import { status, loadData, loadServerSettings } from './state.js'
import { createDialog, createStepper, createSwitch, createDropzone, pushDialog, popDialog } from './primitives.js'

const MODAL_ID = 'wcOnboardingModal'
const STEPS = ['探测本机', '预演确认', '完成与 MCP']

const PROVIDER_LABELS = {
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

let modalRoot = null
let wizState = null

function resetState() {
  return {
    step: 0,
    loading: false,
    error: '',
    discover: null,
    selectedProviders: new Set(),
    selectedWorkspaces: new Set(),
    extraWorkspaces: [],
    importMemories: true,
    dryRunResult: null,
    applyResult: null,
    copied: false,
    dropNote: '',
    mcpHosts: null,
    mcpHostsLoading: false,
    selectedMcpHosts: new Set(),
    mcpConnectBusy: false,
    mcpConnectDryRun: null,
    mcpConnectApplied: null,
    mcpConnectError: '',
  }
}

export function closeOnboardingWizard() {
  popDialog(MODAL_ID)
  if (modalRoot && modalRoot.parentNode) modalRoot.parentNode.removeChild(modalRoot)
  modalRoot = null
  wizState = null
}

async function runDiscover() {
  if (!wizState) return
  wizState.loading = true
  wizState.error = ''
  renderWizard()
  try {
    const params = new URLSearchParams()
    wizState.extraWorkspaces.forEach((ws) => params.append('workspace', ws))
    const query = params.toString()
    const data = await standaloneApi('/onboarding/discover' + (query ? '?' + query : ''))
    if (!wizState) return
    wizState.discover = data
    if (wizState.selectedProviders.size === 0 && Array.isArray(data.discovered_agents)) {
      data.discovered_agents.forEach((agent) => {
        if (agent && agent.supported_adapter) wizState.selectedProviders.add(agent.provider)
      })
    }
    if (wizState.selectedWorkspaces.size === 0 && Array.isArray(data.candidate_workspaces)) {
      data.candidate_workspaces.forEach((ws) => wizState.selectedWorkspaces.add(ws))
    }
    wizState.loading = false
    renderWizard()
  } catch (err) {
    if (!wizState) return
    wizState.loading = false
    wizState.error = errorText(err)
    renderWizard()
  }
}

async function runApply(dryRun) {
  if (!wizState) return
  wizState.loading = true
  wizState.error = ''
  renderWizard()
  try {
    const body = {
      dryRun,
      selectedProviders: Array.from(wizState.selectedProviders),
      selectedWorkspaces: Array.from(wizState.selectedWorkspaces),
      extraWorkspaces: wizState.extraWorkspaces,
      importMemories: wizState.importMemories,
    }
    const data = await standalonePost('/onboarding/apply', body)
    if (!wizState) return
    wizState.loading = false
    if (dryRun) {
      wizState.dryRunResult = data
      wizState.step = 1
    } else {
      wizState.applyResult = data
      wizState.step = 2
      status('入阁引导已完成，配置已安全写入并备份', false)
      loadServerSettings({ silent: true })
      loadData()
      loadMcpHosts()
    }
    renderWizard()
  } catch (err) {
    if (!wizState) return
    wizState.loading = false
    wizState.error = errorText(err)
    renderWizard()
  }
}

function renderStepDiscover() {
  const d = wizState.discover
  if (wizState.loading && !d) {
    return [el('div', { className: 'wc-onb-loading', text: '正在探测本机 AI 工具、候选工作区与网关…' })]
  }
  if (!d) {
    return [el('div', { className: 'wc-onb-empty', text: '尚未取得探测结果，请点击「重新探测」。' })]
  }
  const existing = d.existing_config || {}
  const modeBadge = el('div', {
    className: 'wc-onb-mode ' + (existing.exists ? 'is-merge' : 'is-fresh'),
    text: existing.exists
      ? '安全增量合并模式（保留现有配置并自动备份 config.json）'
      : '首次初始化模式（将生成干净的默认配置与档案库）',
  })

  const agents = Array.isArray(d.discovered_agents) ? d.discovered_agents : []
  const agentGrid = el('div', { className: 'wc-agent-grid' }, agents.map((agent) => {
    const provider = agent.provider
    const label = PROVIDER_LABELS[provider] || provider
    const checked = wizState.selectedProviders.has(provider)
    const count = Number(agent.session_count || agent.file_count || (Array.isArray(agent.session_files) ? agent.session_files.length : 0) || (Array.isArray(agent.db_files) ? agent.db_files.length : 0))
    const supported = agent.supported_adapter !== false
    return el('div', {
      className: 'wc-agent-card' + (checked ? ' is-selected' : '') + (supported ? '' : ' is-disabled'),
      onclick: () => {
        if (!supported) return
        if (checked) wizState.selectedProviders.delete(provider)
        else wizState.selectedProviders.add(provider)
        renderWizard()
      },
    }, [
      el('div', { className: 'wc-agent-card-top' }, [
        el('span', { className: 'hl-source-dot' + (checked ? ' is-on' : ''), 'aria-hidden': 'true' }),
        el('span', { className: 'wc-agent-name', text: label }),
        createSwitch({
          checked,
          disabled: !supported,
          label: '选择 ' + label,
          onChange: (next) => {
            if (next) wizState.selectedProviders.add(provider)
            else wizState.selectedProviders.delete(provider)
            renderWizard()
          },
        }),
      ]),
      el('div', {
        className: 'wc-agent-meta',
        text: supported ? (count > 0 ? '探测到 ' + count + ' 个会话/档案' : '已发现目录') : '只读暂未支持',
      }),
    ])
  }))

  const wsInput = el('input', {
    type: 'text',
    className: 'hl-settings-input wc-ws-input',
    placeholder: '补充绝对工作区路径，如 C:\\workspace\\hanlin',
    'aria-label': '补充工作区路径',
  })
  const addWs = () => {
    const val = wsInput.value.trim()
    if (!val) return
    if (!wizState.extraWorkspaces.includes(val)) wizState.extraWorkspaces.push(val)
    wizState.selectedWorkspaces.add(val)
    wsInput.value = ''
    runDiscover()
  }
  const wsList = Array.from(new Set([...(Array.isArray(d.candidate_workspaces) ? d.candidate_workspaces : []), ...wizState.extraWorkspaces]))
  const wsPills = el('div', { className: 'wc-pill-list' }, wsList.map((ws) => {
    const active = wizState.selectedWorkspaces.has(ws)
    return el('button', {
      type: 'button',
      className: 'wc-pill' + (active ? ' is-active' : ''),
      text: ws,
      onclick: () => {
        if (active) wizState.selectedWorkspaces.delete(ws)
        else wizState.selectedWorkspaces.add(ws)
        renderWizard()
      },
    })
  }))

  const memPlugins = Array.isArray(d.discovered_memory_plugins) ? d.discovered_memory_plugins : []
  const gateways = Array.isArray(d.detected_gateways) ? d.detected_gateways : []
  const gwText = gateways.length > 0
    ? '已探测到网关：' + gateways.map((g) => g.kind || g.name || 'local').join(' / ')
    : '未检测到本地模型网关 · 零模型全文检索仍可直接使用'

  const dropzone = createDropzone({
    accept: ['.zip', '.json', '.md'],
    label: '校验导出包格式（ChatGPT/Claude .zip 或 .md/.json）',
    hint: '受浏览器安全沙箱限制，拖拽仅校验后缀；服务端导入请在上方填入绝对路径',
    onFile: (file) => {
      wizState.dropNote = '已校验文件：' + file.name + '（请在绝对路径中填入其所在目录以供本机服务安全读取）'
      renderWizard()
    },
    onError: (msg) => {
      wizState.dropNote = msg
      renderWizard()
    },
  })

  return [
    modeBadge,
    el('div', { className: 'wc-onb-section' }, [
      el('div', { className: 'wc-onb-section-head', text: '本机 AI 工具（' + wizState.selectedProviders.size + ' 已选）' }),
      agents.length ? agentGrid : el('div', { className: 'hl-meta', text: '暂未探测到本机 AI 工具记录，仍可直接初始化并启用零模型检索。' }),
    ]),
    el('div', { className: 'wc-onb-section' }, [
      el('div', { className: 'wc-onb-section-head', text: '候选工作区' }),
      wsList.length ? wsPills : el('div', { className: 'hl-meta', text: '暂无自动探测工作区，可在下方手动添加。' }),
      el('div', { className: 'hl-workspace-add' }, [
        wsInput,
        el('button', { type: 'button', className: 'hl-btn sm', text: '添加并重探', onclick: addWs }),
      ]),
    ]),
    el('details', { className: 'hl-fold' }, [
      el('summary', { text: '本地记忆迁入与导出包校验（' + memPlugins.length + ' 项）' }),
      el('div', { className: 'hl-fold-body' }, [
        el('label', { className: 'wc-check-row' }, [
          el('input', {
            type: 'checkbox',
            checked: wizState.importMemories,
            onchange: (event) => { wizState.importMemories = Boolean(event.target.checked) },
          }),
          el('span', { text: '自动将探测到的 CLAUDE.md / .cursorrules / mnemon 迁入待审核队列' }),
        ]),
        dropzone,
        wizState.dropNote ? el('div', { className: 'hl-meta', text: wizState.dropNote }) : null,
      ]),
    ]),
    el('div', { className: 'wc-onb-gw-line', text: gwText }),
  ]
}

function renderStepPreview() {
  const r = wizState.dryRunResult
  if (!r) return [el('div', { className: 'wc-onb-empty', text: '暂无预演结果，请返回上一步重试。' })]
  const merge = r.config_merge || {}
  const rows = [
    ['写入模式', merge.mode === 'merged' ? '安全增量合并（保留旧配置并自动备份）' : '首次初始化'],
    ['已选采集端', (r.selected_agents || []).map((p) => PROVIDER_LABELS[p] || p).join('、') || '无'],
    ['已选工作区', String((r.selected_workspaces || []).length) + ' 个'],
    ['新增 sources / discovery', String(merge.added_sources || 0) + ' / ' + String(merge.added_discovery || 0)],
    ['新增工作区白名单', String(merge.added_workspaces || 0) + ' 个'],
    ['保留现有关键字段', Array.isArray(merge.preserved_keys) && merge.preserved_keys.length ? merge.preserved_keys.join(', ') : '无（首次创建）'],
    ['目标配置文件', r.config_path || ''],
  ]
  return [
    el('div', { className: 'wc-onb-mode ' + (merge.mode === 'merged' ? 'is-merge' : 'is-fresh'), text: '预演完成，尚未写入磁盘。请确认以下变更摘要：' }),
    el('div', { className: 'wc-summary-list' }, rows.map(([k, v]) => el('div', { className: 'wc-summary-row' }, [
      el('span', { className: 'wc-summary-key', text: k }),
      el('span', { className: 'wc-summary-val', text: v }),
    ]))),
  ]
}

async function loadMcpHosts() {
  if (!wizState) return
  wizState.mcpHostsLoading = true
  wizState.mcpConnectError = ''
  renderWizard()
  try {
    const data = await standaloneApi('/mcp-connect/discover')
    if (!wizState) return
    const hosts = Array.isArray(data.hosts) ? data.hosts : []
    wizState.mcpHosts = hosts
    if (wizState.selectedMcpHosts.size === 0) {
      hosts.forEach((h) => {
        if (h && h.installed && !h.already_connected) wizState.selectedMcpHosts.add(h.id)
      })
    }
    wizState.mcpHostsLoading = false
    renderWizard()
  } catch (err) {
    if (!wizState) return
    wizState.mcpHostsLoading = false
    wizState.mcpConnectError = errorText(err)
    renderWizard()
  }
}

async function runMcpConnect(dryRun) {
  if (!wizState) return
  const targetIds = Array.from(wizState.selectedMcpHosts)
  if (!targetIds.length) {
    wizState.mcpConnectError = '请先勾选至少一个已安装的客户端'
    renderWizard()
    return
  }
  wizState.mcpConnectBusy = true
  wizState.mcpConnectError = ''
  renderWizard()
  try {
    const r = wizState.applyResult || {}
    const data = await standalonePost('/mcp-connect/apply', {
      targetIds,
      dryRun,
      projectId: r.project_id || undefined,
      dataRoot: r.data_root || undefined,
      configPath: r.config_path || undefined,
    })
    if (!wizState) return
    wizState.mcpConnectBusy = false
    if (Array.isArray(data.hosts)) wizState.mcpHosts = data.hosts
    if (dryRun) {
      wizState.mcpConnectDryRun = data
      wizState.mcpConnectApplied = null
    } else {
      wizState.mcpConnectApplied = data
      wizState.mcpConnectDryRun = null
      status('已备份原配置并写入 Wangchao v1 MCP', false)
    }
    renderWizard()
  } catch (err) {
    if (!wizState) return
    wizState.mcpConnectBusy = false
    wizState.mcpConnectError = errorText(err)
    renderWizard()
  }
}

function mcpActionLabel(action) {
  return ({
    create: '新建配置',
    merge: '无损合并',
    update: '备份更新',
    skip_connected: '已接入（跳过）',
    skip_not_installed: '未安装（跳过）',
    error: '失败',
  })[action] || action
}

function renderMcpConnectBlock() {
  const hosts = Array.isArray(wizState.mcpHosts) ? wizState.mcpHosts : []
  const installed = hosts.filter((h) => h && h.installed)
  const children = [
    el('div', { className: 'wc-onb-section-head-row' }, [
      el('span', { className: 'wc-onb-section-head', text: '一键接入本机 AI 客户端（自动备份原配置）' }),
      el('button', {
        type: 'button',
        className: 'hl-btn sm',
        text: wizState.mcpHostsLoading ? '扫描中…' : '重新扫描',
        disabled: wizState.mcpHostsLoading || wizState.mcpConnectBusy,
        onclick: loadMcpHosts,
      }),
    ]),
  ]

  if (wizState.mcpHostsLoading && !wizState.mcpHosts) {
    children.push(el('div', { className: 'hl-meta', text: '正在扫描本机 Cursor / Codex / Claude / Gemini CLI 等 MCP 配置文件…' }))
  } else if (installed.length === 0) {
    children.push(el('div', { className: 'hl-meta', text: '未探测到常见本地客户端配置目录，可直接复制下方 JSON 手动接入。' }))
  } else {
    children.push(el('div', { className: 'wc-mcp-host-list' }, installed.map((host) => {
      const checked = wizState.selectedMcpHosts.has(host.id)
      return el('label', { className: 'wc-mcp-host-row' + (host.already_connected ? ' is-connected' : '') }, [
        el('input', {
          type: 'checkbox',
          checked,
          disabled: wizState.mcpConnectBusy,
          onchange: (event) => {
            if (event.target.checked) wizState.selectedMcpHosts.add(host.id)
            else wizState.selectedMcpHosts.delete(host.id)
            wizState.mcpConnectDryRun = null
            renderWizard()
          },
        }),
        el('div', { className: 'wc-mcp-host-info' }, [
          el('div', { className: 'wc-mcp-host-name' }, [
            el('span', { text: host.display_name }),
            el('span', {
              className: 'wc-mcp-badge ' + (host.already_connected ? 'is-ok' : 'is-ready'),
              text: host.already_connected ? '已接入' : ('待接入 · ' + String(host.format || '').toUpperCase()),
            }),
          ]),
          el('div', { className: 'wc-mcp-host-path', text: host.config_path }),
        ]),
      ])
    })))
    children.push(el('div', { className: 'wc-mcp-actions' }, [
      el('button', {
        type: 'button',
        className: 'hl-btn sm',
        text: wizState.mcpConnectBusy ? '处理中…' : '① 预演注入',
        disabled: wizState.mcpConnectBusy || wizState.selectedMcpHosts.size === 0,
        onclick: () => runMcpConnect(true),
      }),
      el('button', {
        type: 'button',
        className: 'hl-btn sm primary',
        text: wizState.mcpConnectBusy ? '写入中…' : '② 备份并一键写入',
        disabled: wizState.mcpConnectBusy || !wizState.mcpConnectDryRun || wizState.selectedMcpHosts.size === 0,
        onclick: () => runMcpConnect(false),
      }),
    ]))
  }

  if (wizState.mcpConnectError) {
    children.push(el('div', { className: 'hl-source-error', role: 'alert', text: wizState.mcpConnectError }))
  }
  const report = wizState.mcpConnectApplied || wizState.mcpConnectDryRun
  if (report && Array.isArray(report.results) && report.results.length > 0) {
    children.push(el('div', { className: 'wc-summary-list' }, report.results.map((item) => el('div', { className: 'wc-summary-row' }, [
      el('span', { className: 'wc-summary-key', text: (item.display_name || item.id) + ' · ' + mcpActionLabel(item.action) }),
      el('span', {
        className: 'wc-summary-val',
        text: item.error
          ? item.error
          : (item.backup_file ? ('已备份：' + item.backup_file) : (item.config_path || '')),
      }),
    ]))))
  }
  return el('div', { className: 'wc-onb-section' }, children)
}

function renderStepDone() {
  const r = wizState.applyResult
  if (!r) return []
  const mcpText = JSON.stringify(r.mcp_config || {}, null, 2)
  const copyBtn = el('button', {
    type: 'button',
    className: 'hl-btn sm',
    text: wizState.copied ? '已复制' : '复制 MCP 配置',
    onclick: () => {
      try {
        navigator.clipboard.writeText(mcpText)
        wizState.copied = true
        renderWizard()
      } catch {}
    },
  })
  const backup = r.config_merge && r.config_merge.backup_file ? r.config_merge.backup_file : ''
  return [
    el('div', { className: 'wc-onb-mode is-fresh', text: '入阁引导已完成，王朝 v1 MCP 配置已就绪。' }),
    backup ? el('div', { className: 'hl-meta', text: '旧配置已安全备份至：' + backup }) : null,
    renderMcpConnectBlock(),
    el('details', { className: 'hl-fold' }, [
      el('summary', { text: '手动复制 Wangchao v1 MCP 配置（JSON）' }),
      el('div', { className: 'hl-fold-body' }, [
        el('div', { className: 'wc-onb-section-head-row' }, [
          el('span', { className: 'wc-onb-section-head', text: 'Wangchao v1 MCP 配置' }),
          copyBtn,
        ]),
        el('pre', { className: 'wc-code-block', text: mcpText }),
      ]),
    ]),
  ]
}

function renderWizard() {
  if (!modalRoot || !wizState) return
  clearNode(modalRoot)

  let bodyChildren = []
  let footerChildren = []

  if (wizState.step === 0) {
    bodyChildren = [createStepper(STEPS, 0), ...renderStepDiscover()]
    footerChildren = [
      el('button', { type: 'button', className: 'hl-btn', text: '重新探测', disabled: wizState.loading, onclick: runDiscover }),
      el('button', {
        type: 'button',
        className: 'hl-btn primary',
        text: wizState.loading ? '处理中…' : '下一步：预演确认',
        disabled: wizState.loading || !wizState.discover,
        onclick: () => runApply(true),
      }),
    ]
  } else if (wizState.step === 1) {
    bodyChildren = [createStepper(STEPS, 1), ...renderStepPreview()]
    footerChildren = [
      el('button', { type: 'button', className: 'hl-btn', text: '返回修改', disabled: wizState.loading, onclick: () => { wizState.step = 0; renderWizard() } }),
      el('button', {
        type: 'button',
        className: 'hl-btn primary',
        text: wizState.loading ? '写入中…' : '确认并安全应用',
        disabled: wizState.loading,
        onclick: () => runApply(false),
      }),
    ]
  } else {
    bodyChildren = [createStepper(STEPS, 2), ...renderStepDone()]
    footerChildren = [
      el('button', { type: 'button', className: 'hl-btn primary', text: '完成', onclick: closeOnboardingWizard }),
    ]
  }

  if (wizState.error) {
    bodyChildren.unshift(el('div', { className: 'hl-source-error', role: 'alert', text: wizState.error }))
  }

  const { backdrop } = createDialog({
    id: MODAL_ID,
    title: '入阁引导',
    subtitle: '探测本机 AI 工具、增量合并配置并生成 Wangchao v1 MCP',
    className: 'wc-onb-card',
    onClose: closeOnboardingWizard,
    bodyChildren,
    footerChildren,
  })
  modalRoot.appendChild(backdrop)
}

export function openOnboardingWizard() {
  if (document.getElementById(MODAL_ID)) return
  wizState = resetState()
  modalRoot = el('div', { id: MODAL_ID + 'Host' })
  document.body.appendChild(modalRoot)
  pushDialog(MODAL_ID, closeOnboardingWizard)
  renderWizard()
  runDiscover()
}
