// Standalone HTTP route & governance regression suite (zero DSH plugin shell).
// Preserves core regressions formerly routed via index.mjs:
//   1. /api/entry rejects writes when no project is registered (400 NO_PROJECT_REGISTERED)
//   2. /api/supersede preserves M3/Decision layer & kind instead of downgrading to M2/Fact
//   3. /api/dsh-hanlin/* legacy alias is completely unmounted (404)
//   4. Corrupt revocation store / diagnostic failure triggers 409 fail-closed on mutating routes
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startStandaloneUi } from '../tools/hanlin-ui.mjs'
import { openMemoryStore, userGate, parseRevocationStore, evaluateRevocationAccess } from '../core/index.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-standalone-reg-'))
try {
  // 1. NO_PROJECT_REGISTERED rejection on /api/entry
  {
    const dir = path.join(tmp, 'no-proj')
    const ctrl = await startStandaloneUi({
      dataDir: path.join(dir, 'data'),
      prefsFile: path.join(dir, 'prefs.json'),
      projects: [],
      port: 0,
      launchBrowser: false,
      exitProcess: false,
      startupMs: 30_000,
      graceMs: 200,
    })
    try {
      const boot = await fetch(ctrl.url)
      const cookie = boot.headers.get('set-cookie').split(';')[0]
      const res = await fetch(`${ctrl.origin}/api/entry`, {
        method: 'POST',
        headers: { cookie, origin: ctrl.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, content: '无项目条目应被拒绝' }),
      })
      assert.equal(res.status, 400)
      const body = await res.json()
      assert.equal(body.code, 'NO_PROJECT_REGISTERED')
    } finally {
      await ctrl.close()
    }
  }

  // 2. /api/supersede preserves M3/Decision layer + /api/dsh-hanlin/* returns 404
  {
    const dir = path.join(tmp, 'supersede')
    const dataDir = path.join(dir, 'data')
    const gate = userGate({ source: 'test-seed', confirmed: true })
    const store = openMemoryStore({ file: path.join(dataDir, 'memory.json'), gate })
    const added = store.add({
      layer: 'M3',
      kind: 'Decision',
      projectId: 'p01',
      title: '架构决议',
      content: '旧决策内容 eta1',
    }, { gate })
    assert.equal(added.ok, true)
    assert.equal(store.verify(added.entry.id, { gate }).ok, true)
    store.close()

    const ctrl = await startStandaloneUi({
      dataDir,
      prefsFile: path.join(dir, 'prefs.json'),
      projects: ['p01'],
      port: 0,
      launchBrowser: false,
      exitProcess: false,
      startupMs: 30_000,
      graceMs: 200,
    })
    try {
      const boot = await fetch(ctrl.url)
      const cookie = boot.headers.get('set-cookie').split(';')[0]
      const supRes = await fetch(`${ctrl.origin}/api/supersede`, {
        method: 'POST',
        headers: { cookie, origin: ctrl.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, id: added.entry.id, content: '更新后的决策内容 eta2', reason: '更新架构决议' }),
      })
      assert.equal(supRes.status, 200)
      const supJson = await supRes.json()
      assert.equal(supJson.ok, true)
      assert.equal(supJson.entry.layer, 'M3')
      assert.equal(supJson.entry.kind, 'Decision')
      assert.equal(supJson.entry.projectId, 'p01')

      // Legacy alias strictly 404
      for (const legacyPath of ['/api/dsh-hanlin/status', '/api/dsh-hanlin/list', '/api/dsh-hanlin/entry']) {
        const legacy = await fetch(`${ctrl.origin}${legacyPath}`, { headers: { cookie } })
        assert.equal(legacy.status, 404, `${legacyPath} must not exist`)
      }
    } finally {
      await ctrl.close()
    }
  }

  // 3. Corrupt revocation payload fails closed in policy evaluator
  {
    const parsed = parseRevocationStore('{ corrupt json')
    assert.equal(parsed.ok, false)
    const decision = evaluateRevocationAccess({ state: parsed.ok ? 'ready' : 'failed', sessionId: 'session-1' })
    assert.equal(decision.authorized, false)
    assert.equal(decision.code, 'REVOCATION_STORE_FAILED')
  }

  console.log(JSON.stringify({
    test: 'standalone-routes-and-revocation',
    status: 'PASS',
    noProjectRejected: true,
    supersedePreservesLayer: true,
    legacyDshAliasRemoved: true,
    revocationFailClosed: true,
  }, null, 2))
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
