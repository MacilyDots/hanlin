import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startStandaloneUi, STANDALONE_DEFAULTS, DEFAULT_HANLIN_PORT } from '../../tools/hanlin-ui.mjs'
import { HOST_ONLY_ROUTES, SHARED_REVIEW_ROUTES } from '../../core/http-routes.mjs'

const candidateRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const raw = (port, { method = 'GET', pathname = '/', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  const req = http.request({
    host: '127.0.0.1', port, method, path: pathname,
    headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...headers },
  }, (res) => {
    const chunks = []
    res.on('data', (chunk) => chunks.push(chunk))
    res.on('end', () => {
      const buffer = Buffer.concat(chunks)
      let json = null
      try { json = JSON.parse(buffer.toString('utf8')) } catch {}
      resolve({ status: res.statusCode, headers: res.headers, buffer, text: buffer.toString('utf8'), json })
    })
  })
  req.on('error', reject)
  if (payload) req.write(payload)
  req.end()
})
const exchange = async (controller) => {
  const u = new URL(controller.url)
  const token = u.searchParams.get('token')
  const host = `127.0.0.1:${controller.port}`
  const response = await raw(controller.port, { pathname: `/?token=${encodeURIComponent(token)}`, headers: { Host: host } })
  assert.equal(response.status, 200)
  const setCookie = response.headers['set-cookie']?.[0] ?? ''
  assert.match(setCookie, /^hanlin_ui_session=[A-Za-z0-9_-]+;/)
  assert.match(setCookie, /HttpOnly/i)
  assert.match(setCookie, /SameSite=Strict/i)
  assert.equal(response.text.includes(token), false, 'HTML must not echo the startup token')
  return { token, host, origin: `http://${host}`, cookie: setCookie.split(';')[0] }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-stage1-security-'))
let controller
let autoController
try {
  assert.deepEqual(STANDALONE_DEFAULTS, {
    defaultPort: DEFAULT_HANLIN_PORT,
    heartbeatMs: 15_000,
    graceMs: 25_000,
    startupMs: 30_000,
    maxBodyBytes: 4 * 1024 * 1024,
  })
  controller = await startStandaloneUi({
    dataDir: path.join(root, 'data'), prefsFile: path.join(root, 'prefs.json'), projects: ['project-dsh'], launchBrowser: false,
    heartbeatMs: 60_000, graceMs: 60_000, startupMs: 60_000,
  })
  assert.equal(controller.origin, `http://127.0.0.1:${controller.port}`)
  assert.equal(controller.routes.length, SHARED_REVIEW_ROUTES.length)
  assert.equal(SHARED_REVIEW_ROUTES.length, 19)
  assert.equal(HOST_ONLY_ROUTES.length, 4)
  assert.deepEqual(controller.routes.map((route) => route.path.replace('/api', '')).sort(), [...SHARED_REVIEW_ROUTES].sort())
  const before = await exchangeCandidateInvalidToken()
  async function exchangeCandidateInvalidToken() {
    const u = new URL(controller.url)
    const bad = await raw(controller.port, { pathname: '/?token=invalid', headers: { Host: `127.0.0.1:${controller.port}` } })
    assert.equal(bad.status, 401)
    return u
  }
  await raw(controller.port, { pathname: `/?token=${before.searchParams.get('token')}`, headers: { Host: `evil.example:${controller.port}` } })
    .then((r) => assert.equal(r.status, 403))
  const session = await exchange(controller)
  const replay = await raw(controller.port, {
    pathname: `/?token=${encodeURIComponent(session.token)}`, headers: { Host: session.host, Cookie: session.cookie },
  })
  assert.equal(replay.status, 401, 'one-time token stays consumed even with a valid session cookie')
  const auth = { Host: session.host, Cookie: session.cookie }
  assert.equal((await raw(controller.port, { pathname: '/', headers: { Host: session.host } })).status, 401)
  const shell = await raw(controller.port, { pathname: '/', headers: auth })
  assert.equal(shell.status, 200)
  assert.equal(shell.headers['x-frame-options'], 'DENY')
  assert.match(shell.headers['content-security-policy'], /script-src 'self'/)
  assert.ok(shell.text.includes('<script type="module" src="/static/js/main.js"></script>'))
  assert.ok(shell.text.includes('/static/css/tokens.css'))
  assert.ok(shell.text.includes('/static/css/layout.css'))
  assert.ok(shell.text.includes('/static/css/views.css'))
  assert.ok(shell.text.includes('/static/css/dialogs.css'))
  assert.equal(shell.text.includes('react.production.min.js'), false)
  assert.equal(shell.text.includes('shim.js'), false)
  assert.equal(shell.text.includes('client.js'), false)

  const mainJs = fs.readFileSync(path.join(candidateRoot, 'assets', 'standalone', 'js', 'main.js'), 'utf8')
  assert.match(mainJs, /history\.replaceState/)
  assert.match(mainJs, /new window\.EventSource\('\/api\/events'/)
  assert.match(mainJs, /beforeunload/)
  assert.match(mainJs, /isExtractRunning/)

  // Standalone serves modular native ESM/CSS under strict allowlist; legacy DSH plugin files are stripped.
  assert.equal(fs.existsSync(path.join(candidateRoot, 'client.js')), false, 'legacy client.js must be removed')
  assert.equal(fs.existsSync(path.join(candidateRoot, 'index.mjs')), false, 'legacy index.mjs must be removed')
  assert.equal(fs.existsSync(path.join(candidateRoot, 'cordis.patch.yml')), false, 'legacy cordis.patch.yml must be removed')
  assert.equal(fs.existsSync(path.join(candidateRoot, 'assets', 'standalone', 'client.js')), false, 'no duplicate client.js')
  assert.equal((await raw(controller.port, { pathname: '/static/js/main.js', headers: auth })).status, 200)
  assert.equal((await raw(controller.port, { pathname: '/static/css/tokens.css', headers: auth })).status, 200)
  assert.equal((await raw(controller.port, { pathname: '/static/client.js', headers: auth })).status, 404)
  assert.equal((await raw(controller.port, { pathname: '/static/shim.js', headers: auth })).status, 404)
  assert.equal((await raw(controller.port, { pathname: '/static/../package.json', headers: auth })).status, 404)
  assert.equal((await raw(controller.port, { pathname: '/static/js/../index.html', headers: auth })).status, 404)
  assert.equal((await raw(controller.port, { pathname: '/static/js/%2e%2e/index.html', headers: auth })).status, 404)
  assert.equal((await raw(controller.port, { pathname: '/static/THIRD-PARTY-NOTICES.md', headers: auth })).status, 404)
  assert.equal((await raw(controller.port, { pathname: '/api/events', headers: { Host: 'localhost:' + controller.port, Cookie: session.cookie } })).status, 403)

  // Standard /api/* routes only (legacy /api/dsh-hanlin/* alias completely removed).
  const status = await raw(controller.port, { pathname: '/api/status', headers: auth })
  assert.equal(status.status, 200)
  assert.equal(status.json.ok, true)
  assert.equal(status.json.epoch, 0)
  const legacyStatus = await raw(controller.port, { pathname: '/api/dsh-hanlin/status', headers: auth })
  assert.equal(legacyStatus.status, 404)

  for (const prefix of ['/api', '/api/dsh-hanlin']) {
    for (const route of HOST_ONLY_ROUTES) {
      const isWrite = route === '/pause' || route === '/resume'
      const response = await raw(controller.port, {
        ...(isWrite ? { method: 'POST', body: { confirm: true } } : {}),
        pathname: prefix + route,
        headers: isWrite ? { ...auth, Origin: session.origin } : auth,
      })
      assert.equal(response.status, 404, `${prefix}${route} must not be mounted in standalone mode`)
    }
  }
  const missingConfirm = await raw(controller.port, {
    method: 'POST', pathname: '/api/entry',
    headers: { ...auth, Origin: session.origin }, body: {},
  })
  assert.equal(missingConfirm.status, 400)
  assert.equal(missingConfirm.json?.ok, false)
  assert.equal(missingConfirm.json?.code, 'CONFIRMATION_REQUIRED')
  for (const field of ['ok', 'code', 'error', 'retriable', 'degraded']) {
    assert.ok(Object.hasOwn(missingConfirm.json || {}, field), `error envelope missing ${field}`)
  }
  assert.equal(missingConfirm.json?.retriable, false)
  assert.equal(missingConfirm.json?.degraded, false)
  const checkup = await raw(controller.port, { pathname: '/api/checkup', headers: auth })
  assert.equal(checkup.status, 200)
  assert.equal(checkup.json.ok, true)
  const extractIdle = await raw(controller.port, { pathname: '/api/extract-sync/status', headers: auth })
  assert.deepEqual(extractIdle.json, { ok: true, job: { status: 'idle' } })

  const postRoutes = controller.routes.filter((route) => route.methods.includes('POST'))
  assert.ok(postRoutes.length >= 10)
  for (const route of postRoutes) {
    for (const Origin of [undefined, 'null', 'http://localhost:' + controller.port, 'http://127.0.0.1:' + (controller.port + 1)]) {
      const headers = { ...auth, ...(Origin === undefined ? {} : { Origin }) }
      const response = await raw(controller.port, { method: 'POST', pathname: route.path, headers, body: {} })
      assert.equal(response.status, 403, `${route.path} origin=${Origin}`)
      assert.equal(response.json.code, 'INVALID_ORIGIN')
    }
  }
  assert.equal(controller.store.all().length, 0)
  const created = await raw(controller.port, {
    method: 'POST', pathname: '/api/entry',
    headers: { ...auth, Origin: session.origin },
    body: { confirm: true, projectId: 'project-dsh', layer: 'M2', kind: 'Fact', title: '独立台写入', content: 'standalone-security-entry' },
  })
  assert.equal(created.status, 200)
  assert.equal(created.json.ok, true)
  assert.equal(controller.store.all().length, 1)
  assert.equal(controller.store.all()[0].approvedBy, 'user')
  const wrongHost = await raw(controller.port, { pathname: '/api/status', headers: { Host: 'evil.example', Cookie: session.cookie } })
  assert.equal(wrongHost.status, 403)
  assert.equal(wrongHost.json.code, 'INVALID_HOST')

  // Startup, /status and /list each absorb queued proposals into Pending only.
  const queueDir = path.join(root, 'queue')
  fs.mkdirSync(queueDir, { recursive: true })
  const seedProposal = (i) => {
    const id = `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`
    fs.writeFileSync(path.join(queueDir, `prop-${id}.json`), JSON.stringify({
      schema_version: 1, proposal_id: `prop-${id}`, status: 'queued', agent_name: 'codex',
      project_id: 'project-dsh', layer: 'M2', kind: 'Fact', title: `吸收提案 ${i}`,
      content: `standalone-auto-ingest-${i}`,
      source: { kind: 'manual', projectId: 'project-dsh', ref: `external-agent/codex/${i}` },
    }))
  }
  seedProposal(1)
  autoController = await startStandaloneUi({
    dataDir: path.join(root, 'auto-data'), prefsFile: path.join(root, 'auto-prefs.json'), projects: ['project-dsh'], proposalQueueDir: queueDir,
    launchBrowser: false, heartbeatMs: 60_000, graceMs: 60_000, startupMs: 60_000,
  })
  assert.equal(autoController.store.all().length, 1, 'startup must absorb queued proposal')
  const autoSession = await exchange(autoController)
  seedProposal(2)
  const autoStatus = await raw(autoController.port, {
    pathname: '/api/status', headers: { Host: autoSession.host, Cookie: autoSession.cookie },
  })
  assert.equal(autoStatus.status, 200)
  assert.equal(autoController.store.all().length, 2, '/status must absorb queued proposal')
  seedProposal(3)
  const autoList = await raw(autoController.port, {
    pathname: '/api/list', headers: { Host: autoSession.host, Cookie: autoSession.cookie },
  })
  assert.equal(autoList.status, 200)
  const autoRows = autoController.store.all()
  assert.equal(autoRows.length, 3, '/list must absorb queued proposal')
  assert.equal(autoRows.every((row) => row.status === 'candidate' && row.approval === 'Pending' && row.verification === 'Unverified' && row.approvedBy === null), true)
  console.log(JSON.stringify({
    test: 'stage1-standalone-security', status: 'PASS', tokenReplayRejected: true,
    hostRejected: true, originRejectedForEveryPost: postRoutes.length, cookieHttpOnlySameSiteStrict: true,
    sharedRouteContract: 19, hostRoutesUnmounted: HOST_ONLY_ROUTES.length, nativeEsmStaticAllowlist: true,
    unifiedErrorEnvelope: true,
    proposalAutoIngest: { startup: 1, status: 1, list: 1, pendingOnly: true },
  }, null, 2))
} finally {
  try { await controller?.close() } catch {}
  try { await autoController?.close() } catch {}
  fs.rmSync(root, { recursive: true, force: true })
}
