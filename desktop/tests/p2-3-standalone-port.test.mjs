// P2-3 regression: Hanlin standalone fixed default port (17891, distinct from Wangchao 17890)
// with automatic random-port fallback on EADDRINUSE + strict zero host-shell residue across
// all native ESM/CSS standalone assets + single source of truth + strict static allowlist.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_HANLIN_PORT, startStandaloneUi } from '../tools/hanlin-ui.mjs'
import { HOST_ONLY_ROUTES } from '../core/http-routes.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const STANDALONE_DIR = path.join(ROOT, 'assets', 'standalone')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-p2-3-'))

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
      resolve({ status: res.statusCode, headers: res.headers, text: buffer.toString('utf8'), json })
    })
  })
  req.on('error', reject)
  if (payload) req.write(payload)
  req.end()
})

function walkTextFiles(dir, base = dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkTextFiles(full, base))
    } else if (/\.(?:html|js|mjs|css|svg|json|webmanifest|md|txt)$/i.test(entry.name)) {
      out.push({ rel: path.relative(base, full).replace(/\\/g, '/'), full })
    }
  }
  return out
}

try {
  assert.equal(DEFAULT_HANLIN_PORT, 17891)

  // 1. Legacy DSH plugin shell files must be completely stripped from package root.
  for (const legacy of ['index.mjs', 'client.js', 'cordis.patch.yml']) {
    assert.equal(fs.existsSync(path.join(ROOT, legacy)), false, `legacy DSH plugin file must be removed: ${legacy}`)
  }

  // 2. Monolithic shim.js, hanlin-theme.css, and vendored React UMD bundles must be removed.
  for (const obsolete of [
    'shim.js',
    'hanlin-theme.css',
    'react.production.min.js',
    'react-dom.production.min.js',
    'LICENSE.react.txt',
    'LICENSE.react-dom.txt',
  ]) {
    assert.equal(fs.existsSync(path.join(STANDALONE_DIR, obsolete)), false, `obsolete file must be removed: ${obsolete}`)
  }

  // 3. Strictly assert 0 hits for all host-shell residues and banned DOM APIs across ALL assets/standalone/ files.
  const standaloneFiles = walkTextFiles(STANDALONE_DIR)
  assert.ok(standaloneFiles.length >= 15, 'expected modular standalone JS/CSS/HTML files')
  const bannedSubstrings = [
    '__ModuleLoader__',
    '--ldr-',
    '/api/dsh-hanlin',
    '/amc-status',
    '/vpe-status',
    '/pause',
    '/resume',
    'innerHTML',
    'outerHTML',
    'insertAdjacentHTML',
    'document.write',
  ]
  for (const file of standaloneFiles) {
    const text = fs.readFileSync(file.full, 'utf8')
    for (const banned of bannedSubstrings) {
      assert.equal(text.includes(banned), false, `assets/standalone/${file.rel} must not contain ${banned}`)
    }
  }

  // 4. Single source of truth for LAYER_LABELS and SEMANTIC_CATEGORIES in assets/standalone/js/tokens.js.
  const jsFiles = standaloneFiles.filter((f) => f.rel.startsWith('js/') && f.rel.endsWith('.js'))
  assert.ok(jsFiles.length >= 9, 'expected modular native ESM files under assets/standalone/js/')
  const layerDefs = jsFiles.filter((f) => /\bconst\s+LAYER_LABELS\s*=/.test(fs.readFileSync(f.full, 'utf8')))
  const categoryDefs = jsFiles.filter((f) => /\bconst\s+SEMANTIC_CATEGORIES\s*=/.test(fs.readFileSync(f.full, 'utf8')))
  assert.deepEqual(layerDefs.map((f) => f.rel), ['js/tokens.js'], 'LAYER_LABELS must have a single definition in js/tokens.js')
  assert.deepEqual(categoryDefs.map((f) => f.rel), ['js/tokens.js'], 'SEMANTIC_CATEGORIES must have a single definition in js/tokens.js')

  // 5. Verify split CSS files exist and contain zero 128px host bottom-padding hack.
  const cssFiles = standaloneFiles.filter((f) => f.rel.startsWith('css/') && f.rel.endsWith('.css'))
  assert.deepEqual(
    cssFiles.map((f) => f.rel).sort(),
    ['css/dialogs.css', 'css/layout.css', 'css/tokens.css', 'css/views.css'],
  )
  for (const cssFile of cssFiles) {
    const cssText = fs.readFileSync(cssFile.full, 'utf8')
    assert.equal(/padding-bottom:\s*128px/i.test(cssText), false, `${cssFile.rel} must not contain 128px bottom padding hack`)
  }

  // 6. Port fallback + standard /api/* routes + strict /static/js/*.js & /static/css/*.css allowlist.
  const dataDir = path.join(tmpRoot, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const blocker = http.createServer((_req, res) => res.end('busy'))
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve))
  const occupiedPort = blocker.address().port
  let ctrl = null
  try {
    ctrl = await startStandaloneUi({
      dataDir,
      prefsFile: path.join(tmpRoot, 'prefs.json'),
      port: occupiedPort,
      fallbackToRandomPort: true,
      launchBrowser: false,
      exitProcess: false,
      startupMs: 30_000,
    })
    assert.equal(ctrl.portFallback, true)
    assert.notEqual(ctrl.port, occupiedPort)
    assert.ok(ctrl.port > 0)

    const token = new URL(ctrl.url).searchParams.get('token')
    const host = `127.0.0.1:${ctrl.port}`
    const origin = `http://${host}`
    const login = await raw(ctrl.port, { pathname: `/?token=${encodeURIComponent(token)}`, headers: { Host: host } })
    assert.equal(login.status, 200)
    const cookie = (login.headers['set-cookie']?.[0] ?? '').split(';')[0]
    const auth = { Host: host, Cookie: cookie }

    // Standard /api/* endpoints work directly.
    assert.equal((await raw(ctrl.port, { pathname: '/api/status', headers: auth })).status, 200)
    assert.equal((await raw(ctrl.port, { pathname: '/api/list', headers: auth })).status, 200)
    assert.equal((await raw(ctrl.port, { pathname: '/api/checkup', headers: auth })).status, 200)
    assert.equal((await raw(ctrl.port, { pathname: '/api/extract-sync/status', headers: auth })).status, 200)
    for (const hostRoute of HOST_ONLY_ROUTES) {
      const isWrite = hostRoute === '/pause' || hostRoute === '/resume'
      const r = await raw(ctrl.port, {
        ...(isWrite ? { method: 'POST', body: { confirm: true } } : {}),
        pathname: `/api${hostRoute}`,
        headers: isWrite ? { ...auth, Origin: origin } : auth,
      })
      assert.equal(r.status, 404, `/api${hostRoute} must return 404 in standalone mode`)
    }

    // Native ESM and split CSS are served cleanly under /static/js/* and /static/css/*.
    for (const assetPath of ['/static/js/main.js', '/static/js/api.js', '/static/js/tokens.js', '/static/css/tokens.css', '/static/css/views.css']) {
      const res = await raw(ctrl.port, { pathname: assetPath, headers: auth })
      assert.equal(res.status, 200, `${assetPath} must be served`)
    }

    // Traversal, obsolete host-shell files, and non-allowlisted paths must return 404.
    for (const blocked of [
      '/static/shim.js',
      '/static/client.js',
      '/static/hanlin-theme.css',
      '/static/react.production.min.js',
      '/static/js/../index.html',
      '/static/js/%2e%2e/index.html',
      '/static/css/../../package.json',
      '/static/js/sub/main.js',
      '/static/THIRD-PARTY-NOTICES.md',
    ]) {
      const res = await raw(ctrl.port, { pathname: blocked, headers: auth })
      assert.equal(res.status, 404, `${blocked} must return 404`)
    }
  } finally {
    if (ctrl) await ctrl.close()
    await new Promise((resolve) => blocker.close(resolve))
  }

  console.log('p2-3-standalone-port: all assertions passed')
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
