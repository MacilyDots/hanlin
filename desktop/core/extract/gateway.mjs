/**
 * Local loopback model gateway client for Hanlin extract-sync.
 * Strictly restricted to loopback hosts (127.0.0.1 / localhost / ::1) to avoid
 * unintended outbound calls. Zero 3rd-party dependencies.
 */

import { ServiceError } from '../service/vault.mjs'

export const DEFAULT_GATEWAY_BASE = 'http://127.0.0.1:3425/v1'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

export function validateGatewayBase(rawBase = DEFAULT_GATEWAY_BASE) {
  let url
  try {
    url = new URL(String(rawBase || DEFAULT_GATEWAY_BASE))
  } catch {
    throw new ServiceError('CONFIG_INVALID', '网关地址无效')
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new ServiceError('CONFIG_INVALID', '网关协议仅允许 http/https')
  }
  if (!LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) {
    throw new ServiceError('GATEWAY_DENIED', `仅允许本机回环网关地址，已拒绝：${url.hostname}`)
  }
  return url.toString().replace(/\/+$/, '')
}

function readHeaders(headers) {
  const out = {}
  if (!headers || typeof headers.get !== 'function') return out
  for (const key of ['X-Magpie-Model', 'X-Magpie-Provider', 'X-Request-Id']) {
    const val = headers.get(key)
    if (val !== null) out[key] = val
  }
  return out
}

/**
 * Call local loopback gateway endpoint (e.g. '/models' or '/chat/completions').
 * Returns `[parsedJson, headersMap]`.
 */
export async function gatewayRequest(endpoint, body = null, {
  baseUrl = DEFAULT_GATEWAY_BASE,
  timeoutMs = 60_000,
  tag = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new ServiceError('GATEWAY_UNAVAILABLE', '当前运行时缺少 fetch')
  }
  const base = validateGatewayBase(baseUrl)
  const suffix = String(endpoint || '').startsWith('/') ? String(endpoint) : `/${String(endpoint || '')}`
  const url = `${base}${suffix}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(500, Number(timeoutMs) || 60_000))
  timer.unref?.()
  const headers = { accept: 'application/json' }
  if (body !== null && body !== undefined) {
    headers['content-type'] = 'application/json'
  }
  if (typeof tag === 'string' && tag.trim()) {
    headers['X-Hanlin-Run-Id'] = tag.trim().slice(0, 128)
  }
  try {
    const res = await fetchImpl(url, {
      method: body === null || body === undefined ? 'GET' : 'POST',
      headers,
      body: body === null || body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) {
      throw new ServiceError('GATEWAY_HTTP_ERROR', `网关返回 HTTP ${res.status}`)
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new ServiceError('GATEWAY_RESPONSE', '网关响应不是合法 JSON')
    }
    return [parsed, readHeaders(res.headers)]
  } catch (err) {
    if (err instanceof ServiceError) throw err
    if (err?.name === 'AbortError') {
      throw new ServiceError('GATEWAY_TIMEOUT', '本机模型网关请求超时')
    }
    throw new ServiceError('GATEWAY_UNAVAILABLE', `无法连接本机模型网关：${String(err?.message ?? err)}`)
  } finally {
    clearTimeout(timer)
  }
}
