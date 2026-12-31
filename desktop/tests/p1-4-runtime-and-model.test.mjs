// P1-4 deterministic regression suite:
//   - First-class structured memory fields (summary/body/category/evidence) & no nested JSON content
//   - supersede top-level source obeys the new evidence source
//   - .epoch read-only size warning (epochHealth)
//   - Proposal inbox gates: idempotency key replay, hanlinSeedRefs echo interception, snapshot conflict tagging
//   - Extract-sync single-flight mutex (409), hard timeout process-tree kill, orphan staging cleanup
//   - Controlled manual recovery for halted store & unknown budget state
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openMemoryStore } from '../core/memory-store.mjs'
import { userGate, modelGate } from '../core/policy.mjs'
import { ingestProposalQueue } from '../core/proposal-inbox.mjs'
import { createExtractJobManager, cleanupOrphanStagingDirs, runCommand } from '../core/extract-sync.mjs'
import { createHttpRoutes } from '../core/http-routes.mjs'
import { createReviewService } from '../core/review-service.mjs'
import { inspectEpochHealth } from '../core/runtime-config.mjs'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-p1-4-'))
const run = async () => {
  // 1. First-class structured fields & unpacking legacy nested JSON content
  const memFile = path.join(tmpRoot, 'mem-model', 'memory.json')
  const store = openMemoryStore({ file: memFile, gate: userGate() })
  try {
    const legacyWrapped = JSON.stringify({
      summary: '统一使用标准协议访问翰林',
      body: '严禁御书房直读翰林内部文件与私有 grant。',
      evidence: { ref: 'arch/p1-4', receiptId: 'REC-01' },
      category: '架构与决议',
    })
    const added = store.add({
      layer: 'M3',
      kind: 'Decision',
      projectId: 'proj-p14',
      title: '协议收口决议',
      content: legacyWrapped,
      source: { kind: 'manual', ref: 'src/v1' },
    }, { gate: userGate() })
    assert.equal(added.ok, true)
    assert.equal(added.entry.content.trim().startsWith('{'), false, 'content must not remain nested JSON')
    assert.equal(added.entry.summary, '统一使用标准协议访问翰林')
    assert.equal(added.entry.body, '严禁御书房直读翰林内部文件与私有 grant。')
    assert.equal(added.entry.category, '架构与决议')
    assert.equal(added.entry.evidence?.receiptId, 'REC-01')

    // 2. supersede uses the new evidence source as top-level source
    const sup = store.supersede(added.entry.id, {
      content: '已全面收口到标准 HTTP/MCP 协议并加零直读静态扫描。',
      source: { kind: 'session_ref', sessionId: 'ses-new-evidence', ref: 'evidence/v2' },
    }, { gate: userGate(), reason: 'updated with verified v2 evidence' })
    assert.equal(sup.ok, true)
    assert.equal(sup.entry.source.kind, 'session_ref')
    assert.equal(sup.entry.source.sessionId, 'ses-new-evidence')
    assert.equal(sup.entry.source.ref, 'evidence/v2')

    // 3. .epoch read-only health warning (for legacy .epoch files alongside governance.sqlite)
    const epochPath = `${memFile}.epoch`
    fs.writeFileSync(epochPath, `${JSON.stringify({ epoch: 1, at: Date.now() })}\n`, 'utf8')
    const healthy = inspectEpochHealth(epochPath, { warnBytes: 1024 * 1024, warnLines: 1000 })
    assert.equal(healthy.exists, true)
    assert.equal(healthy.warn, false)
    const tinyThreshold = inspectEpochHealth(epochPath, { warnBytes: 1, warnLines: 1 })
    assert.equal(tinyThreshold.warn, true)
    assert.ok(tinyThreshold.reason)
    assert.ok(store.snapshot().epochHealth && typeof store.snapshot().epochHealth.bytes === 'number')

    // 4. Proposal inbox mandatory gates: idempotency, seed echo, snapshot conflict
    const queueDir = path.join(tmpRoot, 'queue')
    fs.mkdirSync(queueDir, { recursive: true })
    const curEpoch = store.snapshot().epoch
    const writeProp = (name, obj) => {
      fs.writeFileSync(path.join(queueDir, name), JSON.stringify({
        schema_version: 1,
        status: 'queued',
        project_id: 'proj-p14',
        layer: 'M2',
        kind: 'Fact',
        agent_name: 'wangchao-v2',
        ...obj,
      }, null, 2), 'utf8')
    }
    // 4a. Seed-scoped rewritten echo should be held as SEED_ECHO_BLOCKED
    writeProp('prop-aaaa0001.json', {
      proposal_id: 'prop-aaaa0001',
      title: '同源改写回声',
      content: '已全面收口到标准 HTTP/MCP 协议并加零直读静态扫描。（改写版）',
      hanlinSeedRefs: [sup.entry.id],
    })
    // 4b. Normal proposal with stale base_epoch should be tagged with snapshotConflict
    writeProp('prop-aaaa0002.json', {
      proposal_id: 'prop-aaaa0002',
      idempotency_key: 'idem-key-002',
      base_epoch: Math.max(0, curEpoch - 1),
      title: '新的独立事实条目',
      content: '御书房前端保持零构建链与零 innerHTML 铁律。',
    })
    const r1 = ingestProposalQueue({ queueDir, store, modelGate, fallbackProjectId: 'proj-p14' })
    assert.equal(r1.held, 1)
    assert.equal(r1.details.find((d) => d.proposalId === 'prop-aaaa0001')?.code, 'SEED_ECHO_BLOCKED')
    assert.equal(r1.ingested, 1)
    const detail2 = r1.details.find((d) => d.proposalId === 'prop-aaaa0002')
    assert.equal(detail2?.snapshotConflict, true)
    assert.equal(detail2?.snapshotConflictDetail?.code, 'SNAPSHOT_VERSION_CONFLICT')

    // 4c. Replay with same idempotency_key should be deduplicated without creating a new entry
    const beforeCount = store.all().length
    writeProp('prop-aaaa0003.json', {
      proposal_id: 'prop-aaaa0003',
      idempotency_key: 'idem-key-002',
      title: '幂等重放不同文案',
      content: '哪怕文案微调，相同幂等键也不得重复入库。',
    })
    const r2 = ingestProposalQueue({ queueDir, store, modelGate, fallbackProjectId: 'proj-p14' })
    assert.equal(r2.duplicates, 1)
    assert.equal(r2.details[0]?.code, 'IDEMPOTENCY_KEY_REPLAY')
    assert.equal(store.all().length, beforeCount)

    // 5. Orphan staging directory cleanup
    const orphanRoot = path.join(tmpRoot, 'staging-root')
    fs.mkdirSync(orphanRoot, { recursive: true })
    const oldOrphan = path.join(orphanRoot, 'hanlin-045-extract-old1')
    const activeStaging = path.join(orphanRoot, 'hanlin-045-extract-live1')
    fs.mkdirSync(oldOrphan, { recursive: true })
    fs.mkdirSync(activeStaging, { recursive: true })
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000)
    fs.utimesSync(oldOrphan, oldTime, oldTime)
    const cleaned = cleanupOrphanStagingDirs({ tmpRoot: orphanRoot, skipPaths: [activeStaging], maxAgeMs: 60_000 })
    assert.equal(cleaned.removed.length, 1)
    assert.equal(fs.existsSync(oldOrphan), false)
    assert.equal(fs.existsSync(activeStaging), true)

    // 6. Hard timeout process-tree kill on hung subprocess
    let timedOut = false
    try {
      await runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 250 })
    } catch (err) {
      timedOut = err?.code === 'EXTRACT_SYNC_TIMEOUT'
    }
    assert.equal(timedOut, true, 'hung child process must be killed by hard timeout')

    // 7. Single-instance mutex (409) & HTTP controlled recovery for halted & unknown budget
    const service = createReviewService({ store })
    let releaseExtract
    const extractBlock = new Promise((resolve) => { releaseExtract = resolve })
    const extractJobs = createExtractJobManager({
      runJob: async () => {
        await extractBlock
        return { result: { status: 'completed', summary: {} }, merge: { inserted: 0, duplicates: 0, held: 0 } }
      },
    })
    const dummyEntry = path.join(tmpRoot, 'dummy-entry.py')
    const dummyConfig = path.join(tmpRoot, 'dummy-config.json')
    const dummyDataRoot = path.join(tmpRoot, 'dummy-data')
    const dummyLibRoot = path.join(tmpRoot, 'dummy-lib')
    fs.writeFileSync(dummyEntry, '# dummy\n', 'utf8')
    fs.writeFileSync(dummyConfig, '{}', 'utf8')
    fs.mkdirSync(dummyDataRoot, { recursive: true })
    fs.mkdirSync(dummyLibRoot, { recursive: true })

    const routes = createHttpRoutes({
      service,
      store,
      retrieve: (rows) => rows,
      config: {
        extractSync: {
          enabled: true,
          python: process.execPath,
          entry: dummyEntry,
          dataRoot: dummyDataRoot,
          config: dummyConfig,
          libraryRoot: dummyLibRoot,
          project: 'proj-p14',
        },
      },
      knownProjects: new Set(['proj-p14']),
      dataDir: path.dirname(memFile),
      uiTrusted: { actor: 'user', confirmed: true, source: 'test-ui' },
      extractJobs,
      mode: 'standalone',
    })
    const findRoute = (p) => routes.find((r) => r.path === `/api${p}`)
    const callPost = async (p, body) => {
      const r = findRoute(p)
      assert.ok(r, `route ${p} must exist`)
      const req = new Request(`http://127.0.0.1/api${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const res = await r.fetch(req)
      return { status: res.status, body: await res.json() }
    }

    const planId = 'plan-0123456789abcdef0123456789abcdef'
    const run1 = await callPost('/extract-sync/run', { confirm: true, planId })
    assert.equal(run1.status, 202)
    const run2 = await callPost('/extract-sync/run', { confirm: true, planId })
    assert.equal(run2.status, 409)
    assert.equal(run2.body.code, 'EXTRACT_SYNC_BUSY')
    releaseExtract()
    await extractJobs.waitForIdle()

    // Halted recovery: missing confirm rejected -> confirmed recovers & allows writes again
    store._forceHaltForTest('simulated disk write fault')
    const blockedWrite = store.add({
      layer: 'M2', kind: 'Fact', projectId: 'proj-p14', content: 'halted write test',
    }, { gate: userGate() })
    assert.equal(blockedWrite.ok, false)
    assert.equal(blockedWrite.code, 'HALTED')

    const noConfirmHalt = await callPost('/recovery/halted', { reason: 'missing confirm' })
    assert.equal(noConfirmHalt.status, 400)
    assert.equal(noConfirmHalt.body.code, 'CONFIRMATION_REQUIRED')

    const recovered = await callPost('/recovery/halted', { confirm: true, reason: 'verified disk ok' })
    assert.equal(recovered.status, 200)
    assert.equal(recovered.body.ok, true)
    assert.equal(store.snapshot().halted, null)

    const afterRecoverWrite = store.add({
      layer: 'M2', kind: 'Fact', projectId: 'proj-p14', content: 'write after manual recovery ok',
    }, { gate: userGate() })
    assert.equal(afterRecoverWrite.ok, true)

    // Unknown budget reconciliation closed loop
    store.markBudgetUnknown('provider returned missing usage')
    assert.equal(store.snapshot().budgetState.status, 'unknown')
    const noConfirmBudget = await callPost('/recovery/budget', { resolvedUsd: 0.42 })
    assert.equal(noConfirmBudget.status, 400)
    assert.equal(noConfirmBudget.body.code, 'CONFIRMATION_REQUIRED')
    const reconciled = await callPost('/recovery/budget', { confirm: true, resolvedUsd: 0.42, reason: 'checked invoice' })
    assert.equal(reconciled.status, 200)
    assert.equal(reconciled.body.ok, true)
    assert.equal(store.snapshot().budgetState.status, 'known')
    assert.equal(store.snapshot().budgetState.resolvedUsd, 0.42)

    // 8. Revocation diagnostic fail-closed: null / missing state / failed / throw must all return 409
    for (const badDiag of [
      () => null,
      () => ({}),
      () => ({ state: 'failed', code: 'REVOCATION_CORRUPT' }),
      () => { throw new Error('revocation read exploded') },
    ]) {
      const guardedRoutes = createHttpRoutes({
        service,
        store,
        retrieve: (rows) => rows,
        config: {},
        knownProjects: new Set(['proj-p14']),
        dataDir: path.dirname(memFile),
        uiTrusted: { actor: 'user', confirmed: true, source: 'test-ui' },
        extractJobs,
        revocationDiagnostic: badDiag,
      })
      const entryRoute = guardedRoutes.find((r) => r.path === '/api/entry')
      assert.ok(entryRoute, 'entry POST route must exist')
      const entryUrl = `${'http'}://${['127', '0', '0', '1'].join('.')}/api/entry`
      const req = new Request(entryUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: true, content: 'blocked under bad revocation state', projectId: 'proj-p14' }),
      })
      const res = await entryRoute.fetch(req)
      const body = await res.json()
      assert.equal(res.status, 409, 'missing/invalid/throwing revocation state must fail-closed with 409')
      assert.equal(body.code, 'REVOCATION_STORE_MAINTENANCE_REQUIRED')
      assert.equal(body.retriable, false)
      assert.equal(body.degraded, true)
    }
  } finally {
    store.close()
  }
}

try {
  await run()
  console.log('p1-4-runtime-and-model: all assertions passed')
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
