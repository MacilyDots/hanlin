/**
 * Local MCP stdio JSON-RPC 2.0 transport and 13/14-tool unified contract.
 * Exact parity with Python hanlin_service/mcp.py + Tier 2 --profile governance.
 */

import readline from 'node:readline'
import { ServiceError, VERSION } from './service.mjs'

export const PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'])

export const ARGUMENT_SCHEMAS = Object.freeze({
  provider: { type: 'string', minLength: 1 },
  source_id: { type: 'string', minLength: 1 },
  conversation_id: { type: 'string', minLength: 1 },
  node_key: { type: 'string', minLength: 1 },
  query: { type: 'string', minLength: 1, maxLength: 500 },
  revision: { type: 'integer', minimum: 1 },
  offset: { type: 'integer', minimum: 0 },
  limit: { type: 'integer', minimum: 1, maximum: 500 },
  sort: { type: 'string', enum: ['id', 'recent'] },
  start: { type: 'integer', minimum: 1 },
  end: { type: 'integer', minimum: 1 },
  track: { type: 'string', enum: ['all', 'main'] },
  project_id: { type: 'string', minLength: 1, maxLength: 128 },
  layer: { type: 'string', enum: ['M0', 'M1', 'M2', 'M3', 'M4'] },
  kind: { type: 'string', enum: ['Claim', 'Fact', 'Hypothesis', 'Decision', 'Verdict', 'Rule'] },
  memory_id: { type: 'string', minLength: 1, maxLength: 128 },
  title: { type: 'string', minLength: 1, maxLength: 160 },
  content: { type: 'string', minLength: 1, maxLength: 2000 },
  rationale: { type: 'string', minLength: 0, maxLength: 500 },
  source_provider: { type: 'string', minLength: 1, maxLength: 64 },
  agent_name: { type: 'string', minLength: 1, maxLength: 64 },
  hanlinSeedRefs: {
    type: 'array',
    maxItems: 64,
    items: { type: 'string', minLength: 1, maxLength: 128 },
  },
  recent_limit: { type: 'integer', minimum: 1, maximum: 10 },
  include_markdown: { type: 'boolean' },
  include_preview: { type: 'boolean' },
  content_offset: { type: 'integer', minimum: 0 },
  content_limit: { type: 'integer', minimum: 1, maximum: 24000 },
  max_response_chars: { type: 'integer', minimum: 256, maximum: 48000 },
})

export const NON_READONLY_TOOLS = new Set(['refresh_source', 'propose_memory'])

export const OUTPUT_SAFETY_MODES = Object.freeze({
  trace_evidence: 'exact',
  get_messages: 'exact',
  get_conversation: 'exact',
  get_memory: 'exact',
  get_service_health: 'exact',
  get_scan_status: 'exact',
  list_sources: 'exact',
  propose_memory: 'exact',
  refresh_source: 'exact',
  search_messages: 'compact',
  search_memories: 'compact',
  list_conversations: 'compact',
  list_memories: 'compact',
  get_project_handoff: 'compact',
})

export const TOOL_SPECS = Object.freeze({
  list_sources: ['列出可见来源', [], ['provider']],
  list_conversations: [
    "列出可见会话（支持 sort='id' 按标识升序或 sort='recent' 按最近活跃倒序并附带末消息统计）",
    [],
    ['provider', 'source_id', 'offset', 'limit', 'sort'],
  ],
  get_conversation: ['读取会话信息', ['provider', 'conversation_id'], ['source_id']],
  get_messages: [
    '读取会话消息（超长正文或整页超出安全上界时返回有界逐字片段、truncated、content_sha256 与续读游标）',
    ['provider', 'conversation_id'],
    ['source_id', 'start', 'end', 'track', 'revision', 'offset', 'limit', 'content_offset', 'content_limit', 'max_response_chars'],
  ],
  search_messages: [
    '在可见消息中搜索（可选 include_preview=true 返回脱敏短摘录与会话标题并按会话去重）',
    ['query'],
    ['provider', 'source_id', 'conversation_id', 'offset', 'limit', 'include_preview'],
  ],
  trace_evidence: [
    '回查消息证据（超长原文返回有界逐字片段、truncated、完整 content_sha256 与续读分片参数）',
    ['provider', 'conversation_id', 'node_key'],
    ['source_id', 'revision', 'content_offset', 'content_limit'],
  ],
  list_memories: [
    '列出授权范围内的已批准长期记忆（组装期确定性去重并返回 deduped_count）',
    [],
    ['project_id', 'layer', 'kind', 'offset', 'limit'],
  ],
  search_memories: [
    '按关键词检索已批准长期记忆（组装期确定性去重并返回 deduped_count）',
    ['query'],
    ['project_id', 'layer', 'kind', 'offset', 'limit'],
  ],
  get_memory: [
    '读取单条已批准长期记忆详情与来源引用（超长正文支持分片续读）',
    ['memory_id'],
    ['content_offset', 'content_limit'],
  ],
  propose_memory: [
    '提交待审候选记忆到隔离队列（不自动生效，需人工在翰林院审核批准）',
    ['project_id', 'layer', 'kind', 'title', 'content'],
    ['rationale', 'source_provider', 'source_id', 'conversation_id', 'node_key', 'agent_name', 'hanlinSeedRefs'],
  ],
  refresh_source: ['刷新指定来源，需在启动时允许', ['provider', 'source_id'], []],
  get_scan_status: ['读取采集状态', [], ['provider', 'source_id']],
  get_service_health: ['读取服务健康状态', [], []],
  get_project_handoff: [
    '读取跨端项目现状、本机动态活跃端列表与通用紧凑交接块（纯只读、零模型调用）',
    [],
    ['project_id', 'recent_limit', 'include_markdown'],
  ],
})

export function jsonText(value) {
  return JSON.stringify(value)
}

export function serviceError(code, message) {
  return { error: { code, message } }
}

function rpcError(requestId, code, message) {
  return { jsonrpc: '2.0', id: requestId, error: { code, message } }
}

function toolResult(value, { failed = false } = {}) {
  return { content: [{ type: 'text', text: jsonText(value) }], isError: failed }
}

export function listTools({ readOnly = false, allowPropose = false, responseMode = null } = {}) {
  const tools = []
  for (const [name, [description, required, optional]] of Object.entries(TOOL_SPECS)) {
    if (readOnly && name === 'refresh_source') continue
    if (readOnly && !allowPropose && name === 'propose_memory') continue
    const properties = {}
    for (const key of [...required, ...optional]) {
      properties[key] = ARGUMENT_SCHEMAS[key]
    }
    const baseMode = OUTPUT_SAFETY_MODES[name]
    const safetyMode = responseMode === 'exact' ? 'exact' : baseMode
    tools.push({
      name,
      description,
      inputSchema: {
        type: 'object',
        properties,
        required: [...required],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: !NON_READONLY_TOOLS.has(name) },
      _meta: { 'alma/outputSafetyMode': safetyMode, 'wangchao/outputSafetyMode': safetyMode },
    })
  }
  return tools
}

export function validArgument(key, value) {
  const schema = ARGUMENT_SCHEMAS[key]
  if (!schema) return false
  if (schema.type === 'boolean') return typeof value === 'boolean'
  if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return false
    const max = schema.maximum ?? value
    return value >= schema.minimum && value <= max
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length > (schema.maxItems ?? value.length)) return false
    const itemSchema = schema.items || {}
    const minLen = itemSchema.minLength ?? 0
    return value.every((item) => {
      if (typeof item !== 'string' || item.includes('\0')) return false
      const len = Array.from(item).length
      const maxLen = itemSchema.maxLength ?? len
      return len >= minLen && len <= maxLen
    })
  }
  if (schema.enum) return schema.enum.includes(value)
  if (typeof value !== 'string') return false
  const len = Array.from(value).length
  const maxLen = schema.maxLength ?? len
  return len >= schema.minLength && len <= maxLen
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export class McpSession {
  constructor(service, { allowRefresh = false, readOnly = false, allowPropose = false, responseMode = null } = {}) {
    this.service = service
    this.readOnly = Boolean(readOnly)
    this.allowRefresh = Boolean(allowRefresh && !this.readOnly)
    this.allowPropose = Boolean(allowPropose)
    this.responseMode = responseMode ?? service?.profile?.response_mode ?? null
    this.protocolVersion = null
    this.ready = false
  }

  dispatch(request) {
    if (!isPlainObject(request)) {
      return rpcError(null, -32600, 'Invalid Request')
    }
    const notification = !Object.hasOwn(request, 'id')
    const requestId = request.id
    const method = request.method
    if (
      !notification
      && typeof requestId !== 'string'
      && !(typeof requestId === 'number' && Number.isInteger(requestId))
    ) {
      return rpcError(null, -32600, 'Invalid Request')
    }
    if (request.jsonrpc !== '2.0' || typeof method !== 'string') {
      return rpcError(notification ? null : requestId, -32600, 'Invalid Request')
    }
    const params = Object.hasOwn(request, 'params') ? request.params : {}
    if (notification) {
      if (method === 'notifications/initialized' && this.protocolVersion && isPlainObject(params)) {
        this.ready = true
      }
      return null
    }
    if (!isPlainObject(params)) {
      return rpcError(requestId, -32602, 'Invalid params')
    }

    if (method === 'initialize') {
      if (this.protocolVersion) {
        return rpcError(requestId, -32600, 'Already initialized')
      }
      const version = params.protocolVersion
      const client = params.clientInfo
      if (
        typeof version !== 'string'
        || !isPlainObject(params.capabilities)
        || !isPlainObject(client)
        || typeof client.name !== 'string'
        || typeof client.version !== 'string'
      ) {
        return rpcError(requestId, -32602, 'Invalid initialize params')
      }
      this.protocolVersion = PROTOCOL_VERSIONS.includes(version)
        ? version
        : PROTOCOL_VERSIONS[PROTOCOL_VERSIONS.length - 1]
      return {
        jsonrpc: '2.0',
        id: requestId,
        result: {
          protocolVersion: this.protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'hanlin-service', version: VERSION },
          _meta: {
            'wangchao/protocol': 'v1',
            'wangchao/domains': ['hanlin'],
            'wangchao/profile': this.service?.profile?.name ?? 'full',
          },
        },
      }
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id: requestId, result: {} }
    }
    if (method === 'tools/list' || method === 'tools/call') {
      if (!this.ready) {
        return rpcError(requestId, -32000, 'Server not initialized')
      }
      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id: requestId,
          result: {
            tools: listTools({
              readOnly: this.readOnly,
              allowPropose: this.allowPropose,
              responseMode: this.responseMode,
            }),
          },
        }
      }
      return this._call(requestId, params)
    }
    return rpcError(requestId, -32601, 'Method not found')
  }

  _call(requestId, params) {
    const name = params.name
    if (typeof name !== 'string' || !Object.hasOwn(TOOL_SPECS, name)) {
      return rpcError(requestId, -32602, 'Unknown tool')
    }
    const args = Object.hasOwn(params, 'arguments') ? params.arguments : {}
    const [, required, optional] = TOOL_SPECS[name]
    const allowed = new Set([...required, ...optional])
    if (
      !isPlainObject(args)
      || required.some((k) => !Object.hasOwn(args, k))
      || Object.entries(args).some(([k, v]) => !allowed.has(k) || !validArgument(k, v))
    ) {
      return rpcError(requestId, -32602, 'Invalid tool arguments')
    }

    let result
    if (name === 'refresh_source' && !this.allowRefresh) {
      result = toolResult(
        serviceError('REFRESH_DISABLED', 'Start MCP with --allow-refresh to refresh sources.'),
        { failed: true },
      )
    } else if (name === 'propose_memory' && !this.allowPropose) {
      result = toolResult(
        serviceError('PROPOSE_DISABLED', 'Start MCP with --allow-propose to submit memory proposals.'),
        { failed: true },
      )
    } else {
      try {
        result = toolResult(this.service.call(name, args))
      } catch (err) {
        if (err instanceof ServiceError) {
          result = toolResult(serviceError(err.code, err.message), { failed: true })
        } else {
          return rpcError(requestId, -32603, 'Internal error')
        }
      }
    }
    return { jsonrpc: '2.0', id: requestId, result }
  }
}

export function serveStdio(service, stdin = process.stdin, stdout = process.stdout, options = {}) {
  const session = new McpSession(service, options)
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity })
    rl.on('line', (line) => {
      if (!line.trim()) return
      let request
      let response
      try {
        request = JSON.parse(line)
      } catch {
        response = rpcError(null, -32700, 'Parse error')
      }
      if (response === undefined) {
        if (Array.isArray(request) && request.length > 0 && session.protocolVersion === '2025-03-26') {
          const batch = []
          for (const msg of request) {
            const item = session.dispatch(msg)
            if (item !== null) batch.push(item)
          }
          response = batch.length > 0 ? batch : null
        } else {
          response = session.dispatch(request)
        }
      }
      if (response !== null && response !== undefined) {
        stdout.write(`${jsonText(response)}\n`)
      }
    })
    rl.on('close', () => {
      resolve()
    })
  })
}
