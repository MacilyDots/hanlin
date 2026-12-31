// Standard standalone HTTP client for Hanlin UI.
// Exclusively uses /api/* and /api/standalone/* endpoints.
import { plainText } from './tokens.js'

function errorMessageFromData(data, status) {
  if (data && typeof data === 'object') {
    if (data.error !== undefined && data.error !== null && data.error !== '') return plainText(data.error)
    if (data.message !== undefined && data.message !== null && data.message !== '') return plainText(data.message)
    if (data.code) return plainText(data.code)
  }
  return 'HTTP ' + status
}

export async function requestJson(url, options = {}) {
  let response
  try {
    response = await window.fetch(url, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
    })
  } catch (networkError) {
    if (networkError && networkError.name === 'AbortError') throw networkError
    throw new Error('无法连接本机翰林服务')
  }
  let data = null
  try { data = await response.json() } catch {}
  if (!response.ok || !data || data.ok !== true) {
    const failure = new Error(errorMessageFromData(data, response.status))
    failure.status = response.status
    failure.code = data && data.code ? data.code : ''
    throw failure
  }
  return data
}

export function api(path, options) {
  return requestJson('/api' + path, options)
}

export function apiPost(path, body) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  })
}

export function standaloneApi(path, options) {
  return requestJson('/api/standalone' + path, options)
}

export function standalonePost(path, body) {
  return standaloneApi(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  })
}
