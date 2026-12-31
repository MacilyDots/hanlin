// Tier 2 Stage 2A verification suite:
//   1. core/sqlite-db.mjs hard rules (WAL, busy_timeout=5000, foreign_keys=ON, BEGIN IMMEDIATE, close+checkpoint, integrityCheck)
//   2. Lossless migration from a synthetic legacy JSON fixture (memory, revocations, proposals, epoch)
//   3. exportMemorySnapshot parity (both GovernanceStore and raw DatabaseSync handles)
//   4. Multi-process concurrent stress test (parallel reads, writes, proposal ingestion, revocation toggles)
//   5. Fail-closed revocation corruption (corrupt JSON, tampered sha256, SQL row tamper) & recovery gates
//   6. Persisted halted breaker + unknown budget reconciliation + hanlin-ui.mjs integration
//   7. Retired exclusive long lock & zero WRITER_KEY global registry
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { openSqliteDb, DEFAULT_BUSY_TIMEOUT_MS } from '../core/sqlite-db.mjs'
import {
  openGovernanceStore,
  migrateJsonToGovernanceSqlite,
  exportMemorySnapshot,
  computeMemoriesChecksum,
  GOVERNANCE_DB_FILENAME,
  canonicalJson,
  sha256Hex,
} from '../core/governance-store.mjs'
import { openMemoryStore } from '../core/memory-store.mjs'
import { openReadonlyView } from '../core/readonly-core.mjs'
import { ingestGovernanceProposals } from '../core/proposal-inbox.mjs'
import { userGate, modelGate } from '../core/policy.mjs'
import { startStandaloneUi } from '../tools/hanlin-ui.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-tier2-2a-'))

function fileDigest(filePath) {
  const buf = fs.readFileSync(filePath)
  const st = fs.statSync(filePath)
  return { sha256: crypto.createHash('sha256').update(buf).digest('hex'), mtimeMs: st.mtimeMs, size: st.size }
}

function runWorkerScript(code, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--no-warnings=ExperimentalWarning', '--input-type=module', '-e', code, ...args],
      { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('close', (exitCode) => resolve({ exitCode, stdout, stderr }))
  })
}

function httpRequest(port, { method = 'GET', pathname = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathname,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const summary = {}

try {
  // =========================================================================
  // 1. core/sqlite-db.mjs hard rules
  // =========================================================================
  {
    const dbFile = path.join(tmpRoot, 'hard-rules', 'test.sqlite')
    const handle = openSqliteDb(dbFile)
    try {
      assert.equal(handle.journalMode, 'wal')
      assert.equal(String(handle.pragma('journal_mode')).toLowerCase(), 'wal')
      assert.equal(Number(handle.pragma('busy_timeout')), DEFAULT_BUSY_TIMEOUT_MS)
      assert.equal(Number(handle.pragma('busy_timeout')), 5000)
      assert.equal(Number(handle.pragma('foreign_keys')), 1)

      handle.writeTransaction(() => {
        handle.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY);')
        handle.exec('CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id));')
        handle.prepare('INSERT INTO parent (id) VALUES (?)').run(1)
        handle.prepare('INSERT INTO child (id, parent_id) VALUES (?, ?)').run(10, 1)
      })
      // Foreign key constraint must be enforced
      assert.throws(() => {
        handle.writeTransaction(() => {
          handle.prepare('INSERT INTO child (id, parent_id) VALUES (?, ?)').run(11, 999)
        })
      })
      // Transaction rollback on error leaves zero partial writes
      assert.throws(() => {
        handle.writeTransaction(() => {
          handle.prepare('INSERT INTO parent (id) VALUES (?)').run(2)
          throw new Error('forced rollback')
        })
      }, /forced rollback/)
      assert.equal(handle.prepare('SELECT COUNT(*) AS c FROM parent').get().c, 1)

      // Nested writeTransaction savepoint rollback preserves outer tx
      handle.writeTransaction(() => {
        handle.prepare('INSERT INTO parent (id) VALUES (?)').run(3)
        assert.throws(() => {
          handle.writeTransaction(() => {
            handle.prepare('INSERT INTO parent (id) VALUES (?)').run(4)
            throw new Error('inner rollback')
          })
        }, /inner rollback/)
      })
      assert.equal(handle.prepare('SELECT COUNT(*) AS c FROM parent').get().c, 2)
      assert.equal(handle.prepare('SELECT id FROM parent WHERE id = 4').get(), undefined)

      const check = handle.integrityCheck()
      assert.equal(check.ok, true)
      assert.deepEqual(check.messages, ['ok'])
    } finally {
      const closed1 = handle.close()
      assert.equal(closed1.ok, true)
      assert.equal(closed1.alreadyClosed, false)
      assert.equal(closed1.checkpoint?.ok, true)
      const closed2 = handle.close()
      assert.equal(closed2.ok, true)
      assert.equal(closed2.alreadyClosed, true)
    }
    summary.sqliteHardRules = true
  }

  // =========================================================================
  // 2. Lossless migration from a synthetic legacy JSON fixture
  // =========================================================================
  {
    const fixtureSourceDir = path.join(tmpRoot, 'legacy-fixture-source')
    const fixtureMemoryPath = path.join(fixtureSourceDir, 'memory.json')
    const fixtureEpochPath = path.join(fixtureSourceDir, 'memory.json.epoch')
    const fixtureRevPath = path.join(fixtureSourceDir, 'revocations.json')
    const fixtureProposalsDir = path.join(fixtureSourceDir, 'memory-proposals')
    fs.mkdirSync(fixtureProposalsDir, { recursive: true })

    const fixtureStore = openMemoryStore({
      file: fixtureMemoryPath,
      gate: userGate({ projectId: 'proj-migration-fixture', source: 'legacy-fixture' }),
    })
    try {
      for (const [title, content] of [
        ['迁移夹具规则', '合成夹具用于验证旧 JSON 记忆库无损迁移。'],
        ['迁移夹具事实', '合成夹具不读取任何贡献者的个人数据目录。'],
      ]) {
        const added = fixtureStore.add({ layer: 'M2', kind: 'Fact', title, content, projectId: 'proj-migration-fixture' })
        assert.equal(added.ok, true)
      }
    } finally {
      fixtureStore.close()
    }
    fs.writeFileSync(fixtureEpochPath, '{"epoch":7}\n', 'utf8')
    const revocationPayload = {
      version: 1,
      denials: [{ session_id: 'sess-fixture-revoked', reason: 'synthetic migration fixture' }],
    }
    fs.writeFileSync(fixtureRevPath, JSON.stringify({
      payload: revocationPayload,
      sha256: sha256Hex(canonicalJson(revocationPayload)),
    }, null, 2), 'utf8')
    const fixtureProposalPath = path.join(fixtureProposalsDir, 'prop-0001.json')
    fs.writeFileSync(fixtureProposalPath, JSON.stringify({
      schema_version: 1,
      proposal_id: 'prop-fixture-0001',
      status: 'queued',
      agent_name: 'synthetic-agent',
      project_id: 'proj-migration-fixture',
      layer: 'M2',
      kind: 'Fact',
      title: '迁移夹具提案',
      content: '合成提案仅用于确认旧待审队列随记忆库一起迁入 SQLite。',
    }, null, 2), 'utf8')

    const memoryBefore = fileDigest(fixtureMemoryPath)
    const revBefore = fileDigest(fixtureRevPath)
    const proposalBefore = fileDigest(fixtureProposalPath)

    const migDir = path.join(tmpRoot, 'fixture-migration')
    const migQueueDir = path.join(migDir, 'memory-proposals')
    fs.mkdirSync(migDir, { recursive: true })
    fs.copyFileSync(fixtureMemoryPath, path.join(migDir, 'memory.json'))
    fs.copyFileSync(fixtureEpochPath, path.join(migDir, 'memory.json.epoch'))
    fs.copyFileSync(fixtureRevPath, path.join(migDir, 'revocations.json'))
    fs.cpSync(fixtureProposalsDir, migQueueDir, { recursive: true })

    const originalJson = JSON.parse(fs.readFileSync(path.join(migDir, 'memory.json'), 'utf8'))
    const migReport = migrateJsonToGovernanceSqlite({
      dataDir: migDir,
      proposalQueueDir: migQueueDir,
      revocationsFile: path.join(migDir, 'revocations.json'),
    })
    assert.equal(migReport.ok, true)
    assert.equal(migReport.skipped, false)
    assert.equal(migReport.verified, true)
    assert.equal(migReport.integrityOk, true)
    assert.equal(migReport.versionChainsVerified, true)
    assert.equal(migReport.memoryCount, originalJson.entries.length)
    assert.equal(migReport.memoryCount, 2)
    assert.equal(migReport.proposalCount, 1)
    assert.equal(Number.isSafeInteger(migReport.epoch), true)
    assert.equal(migReport.revocationState, 'ready')
    assert.equal(migReport.revocationCount, 1)

    // Re-running migration without force is a clean idempotent no-op
    const rerun = migrateJsonToGovernanceSqlite({ dataDir: migDir })
    assert.equal(rerun.ok, true)
    assert.equal(rerun.skipped, true)
    assert.equal(rerun.memoryCount, originalJson.entries.length)

    // Verify first-class SQL columns (summary/body/category/evidence_json) populated for all rows
    const gov = openGovernanceStore({ dataDir: migDir })
    try {
      const missingFirstClass = gov.db.prepare(
        "SELECT COUNT(*) AS c FROM memories WHERE summary IS NULL OR body IS NULL OR category IS NULL OR evidence_json IS NULL",
      ).get().c
      assert.equal(missingFirstClass, 0, 'every migrated memory must populate first-class SQL columns')

      // Export snapshot via GovernanceStore AND via raw DatabaseSync handle
      const exportedPath1 = path.join(migDir, 'exported-via-store.json')
      const exportedPath2 = path.join(migDir, 'exported-via-raw-db.json')
      const exp1 = exportMemorySnapshot(gov, exportedPath1)
      const exp2 = exportMemorySnapshot(gov.db.db, exportedPath2)
      assert.equal(exp1.ok, true)
      assert.equal(exp2.ok, true)
      assert.equal(exp1.entries, originalJson.entries.length)
      assert.equal(exp2.entries, originalJson.entries.length)
      assert.equal(exp1.entriesChecksum, computeMemoriesChecksum(originalJson.entries))
      assert.equal(exp2.entriesChecksum, computeMemoriesChecksum(originalJson.entries))

      const exportedParsed = JSON.parse(fs.readFileSync(exportedPath1, 'utf8'))
      assert.deepEqual(exportedParsed.entries, originalJson.entries, 'lossless roundtrip parity with fixture memory.json')
      // Backward-compat readonly consumer reads exported snapshot cleanly
      const ro = openReadonlyView(exportedPath1)
      assert.equal(ro.all().length, originalJson.entries.length)
    } finally {
      gov.close()
    }

    // Confirm read-only source fixture files were never modified
    assert.deepEqual(fileDigest(fixtureMemoryPath), memoryBefore, 'fixture memory.json must remain untouched')
    assert.deepEqual(fileDigest(fixtureRevPath), revBefore, 'fixture revocations.json must remain untouched')
    assert.deepEqual(fileDigest(fixtureProposalPath), proposalBefore, 'fixture proposal must remain untouched')
    summary.fixtureMigration = {
      memories: migReport.memoryCount,
      proposals: migReport.proposalCount,
      epoch: migReport.epoch,
      checksumMatch: true,
      fixtureUntouched: true,
    }
  }

  // =========================================================================
  // 3. Multi-process concurrent stress test (reads, writes, proposals, revocations)
  // =========================================================================
  {
    const stressDir = path.join(tmpRoot, 'stress')
    fs.mkdirSync(stressDir, { recursive: true })
    const memFile = path.join(stressDir, 'memory.json')
    const dbFile = path.join(stressDir, GOVERNANCE_DB_FILENAME)
    const memoryStoreUrl = new URL('../core/memory-store.mjs', import.meta.url).href
    const govStoreUrl = new URL('../core/governance-store.mjs', import.meta.url).href
    const policyUrl = new URL('../core/policy.mjs', import.meta.url).href
    const inboxUrl = new URL('../core/proposal-inbox.mjs', import.meta.url).href

    // Seed one active memory so proposal worker can also test seed echo under concurrency
    const seeder = openMemoryStore({ file: memFile, gate: userGate({ projectId: 'proj-stress' }) })
    const seedRes = seeder.add({
      layer: 'M2', kind: 'Fact', title: '并发基线种子', content: '基线种子内容用于并发压测回声拦截校验',
      projectId: 'proj-stress',
    })
    assert.equal(seedRes.ok, true)
    const seedId = seedRes.entry.id
    seeder.close()

    const WRITES_PER_WRITER = 25
    const PROPOSALS_COUNT = 15
    const REVOCATION_CYCLES = 20

    const writerCode = `
      const { openMemoryStore } = await import(process.argv[1]);
      const { userGate } = await import(process.argv[2]);
      const file = process.argv[3];
      const wid = process.argv[4];
      const count = Number(process.argv[5]);
      const gate = userGate({ projectId: 'proj-stress', source: 'stress-writer-' + wid });
      const store = openMemoryStore({ file, gate });
      let ok = 0;
      const errors = [];
      try {
        for (let i = 0; i < count; i += 1) {
          store.all();
          store.search({ q: 'stress-w' + wid });
          const r = store.add({
            layer: 'M2', kind: 'Fact',
            title: 'stress-w' + wid + '-' + i,
            content: 'concurrent-wal-record-w' + wid + '-seq-' + i + '-' + ((i + 1) * 7919),
            projectId: 'proj-stress',
          }, { gate });
          if (!r?.ok) errors.push(r);
          else ok += 1;
        }
      } finally {
        store.close();
      }
      console.log(JSON.stringify({ role: 'writer', wid, ok, errors }));
    `

    const proposalCode = `
      const { openMemoryStore } = await import(process.argv[1]);
      const { modelGate, userGate } = await import(process.argv[2]);
      const { ingestGovernanceProposals } = await import(process.argv[3]);
      const file = process.argv[4];
      const count = Number(process.argv[5]);
      const seedId = process.argv[6];
      const store = openMemoryStore({ file, gate: userGate({ projectId: 'proj-stress' }) });
      let ingested = 0;
      let duplicates = 0;
      let held = 0;
      try {
        for (let i = 0; i < count; i += 1) {
          store.governanceStore.enqueueProposal({
            proposal_id: 'prop-stress-' + String(i).padStart(4, '0'),
            idempotency_key: 'idem-stress-' + i,
            agent_name: 'stress-agent',
            project_id: 'proj-stress',
            layer: 'M2',
            kind: 'Fact',
            title: '并发提案 ' + i,
            content: '独立外部提案内容 stress-prop-unique-' + i + '-' + ((i + 3) * 104729),
          });
          // Replay exact same idempotency_key as a second queued proposal
          if (i % 5 === 0) {
            store.governanceStore.upsertProposal({
              schema_version: 1,
              proposal_id: 'prop-stress-replay-' + String(i).padStart(4, '0'),
              status: 'queued',
              idempotency_key: 'idem-stress-' + i,
              agent_name: 'stress-agent',
              project_id: 'proj-stress',
              layer: 'M2',
              kind: 'Fact',
              title: '重复幂等键提案 ' + i,
              content: '重复幂等键应当短路 ' + i,
            });
          }
          const rep = ingestGovernanceProposals({ store, modelGate, fallbackProjectId: 'proj-stress' });
          ingested += rep.ingested;
          duplicates += rep.duplicates;
          held += rep.held;
        }
        // Seed echo proposal should be held
        store.governanceStore.enqueueProposal({
          proposal_id: 'prop-stress-echo-0001',
          agent_name: 'stress-agent',
          project_id: 'proj-stress',
          layer: 'M2',
          kind: 'Fact',
          title: '回声拦截',
          content: '基线种子内容用于并发压测回声拦截校验（同源改写）',
          hanlinSeedRefs: [seedId],
        });
        const echoRep = ingestGovernanceProposals({ store, modelGate, fallbackProjectId: 'proj-stress' });
        ingested += echoRep.ingested;
        duplicates += echoRep.duplicates;
        held += echoRep.held;
      } finally {
        store.close();
      }
      console.log(JSON.stringify({ role: 'proposal', ingested, duplicates, held }));
    `

    const revocationCode = `
      const { openGovernanceStore } = await import(process.argv[1]);
      const dbPath = process.argv[2];
      const cycles = Number(process.argv[3]);
      const gov = openGovernanceStore({ dbPath });
      const errors = [];
      try {
        for (let i = 0; i < cycles; i += 1) {
          const sid = 'sess-stress-' + i;
          const r1 = gov.revokeSession(sid, { reason: 'stress cycle ' + i });
          if (!r1.ok) errors.push({ step: 'revoke', i, r1 });
          const auth1 = gov.isSessionAuthorized(sid);
          if (auth1.authorized !== false) errors.push({ step: 'check-revoked', i, auth1 });
          if (i % 2 === 0) {
            const r2 = gov.unrevokeSession(sid, { confirm: true, reason: 'toggle back' });
            if (!r2.ok) errors.push({ step: 'unrevoke', i, r2 });
            const auth2 = gov.isSessionAuthorized(sid);
            if (auth2.authorized !== true) errors.push({ step: 'check-unrevoked', i, auth2 });
          }
        }
      } finally {
        gov.close();
      }
      console.log(JSON.stringify({ role: 'revocation', cycles, errors }));
    `

    const [w1, w2, wp, wr] = await Promise.all([
      runWorkerScript(writerCode, [memoryStoreUrl, policyUrl, memFile, '1', String(WRITES_PER_WRITER)]),
      runWorkerScript(writerCode, [memoryStoreUrl, policyUrl, memFile, '2', String(WRITES_PER_WRITER)]),
      runWorkerScript(proposalCode, [memoryStoreUrl, policyUrl, inboxUrl, memFile, String(PROPOSALS_COUNT), seedId]),
      runWorkerScript(revocationCode, [govStoreUrl, dbFile, String(REVOCATION_CYCLES)]),
    ])

    for (const res of [w1, w2, wp, wr]) {
      assert.equal(res.exitCode, 0, `worker failed: stdout=${res.stdout} stderr=${res.stderr}`)
      assert.equal(res.stderr.length, 0, `worker emitted unexpected stderr: ${res.stderr}`)
    }
    const rW1 = JSON.parse(w1.stdout.trim())
    const rW2 = JSON.parse(w2.stdout.trim())
    const rWp = JSON.parse(wp.stdout.trim())
    const rWr = JSON.parse(wr.stdout.trim())

    assert.equal(rW1.ok, WRITES_PER_WRITER)
    assert.deepEqual(rW1.errors, [])
    assert.equal(rW2.ok, WRITES_PER_WRITER)
    assert.deepEqual(rW2.errors, [])
    assert.equal(rWp.ingested, PROPOSALS_COUNT)
    assert.equal(rWp.duplicates, 3)
    assert.equal(rWp.held, 1)
    assert.deepEqual(rWr.errors, [])

    const verifyStore = openMemoryStore({ file: memFile, gate: userGate({ projectId: 'proj-stress' }) })
    try {
      const expectedTotal = 1 + WRITES_PER_WRITER * 2 + PROPOSALS_COUNT
      assert.equal(verifyStore.all().length, expectedTotal, 'zero lost writes across 4 concurrent processes')
      const revStatus = verifyStore.governanceStore.getRevocationStatus()
      assert.equal(revStatus.state, 'ready')
      assert.equal(revStatus.revokedCount, REVOCATION_CYCLES / 2)
      assert.equal(verifyStore.governanceStore.isSessionAuthorized('sess-stress-1').authorized, false)
      assert.equal(verifyStore.governanceStore.isSessionAuthorized('sess-stress-2').authorized, true)

      // Snapshot parity with SQLite
      const diskSnap = JSON.parse(fs.readFileSync(memFile, 'utf8'))
      assert.equal(diskSnap.entries.length, expectedTotal)
      assert.equal(
        computeMemoriesChecksum(diskSnap.entries),
        computeMemoriesChecksum(verifyStore.governanceStore.listMemories()),
        'memory.json snapshot must have zero drift from governance.sqlite',
      )
      assert.equal(verifyStore.integrityCheck().ok, true)
    } finally {
      const closeRes = verifyStore.close()
      assert.equal(closeRes.ok, true)
      assert.equal(closeRes.checkpoint?.ok, true)
    }
    summary.concurrentStress = {
      workers: 4,
      memories: 1 + WRITES_PER_WRITER * 2 + PROPOSALS_COUNT,
      proposalsIngested: rWp.ingested,
      proposalsDuplicates: rWp.duplicates,
      proposalsHeld: rWp.held,
      revocationToggles: REVOCATION_CYCLES,
      sqliteBusyErrors: 0,
      workerStderrBytes: 0,
      zeroCrossTableDrift: true,
    }
  }

  // =========================================================================
  // 4. Fail-closed revocation corruption & recovery tests
  // =========================================================================
  {
    // 4a. Corrupt revocations.json (tampered sha256) migrates as fail-closed
    const badRevDir = path.join(tmpRoot, 'rev-corrupt')
    fs.mkdirSync(badRevDir, { recursive: true })
    const badRevPath = path.join(badRevDir, 'revocations.json')
    fs.writeFileSync(badRevPath, JSON.stringify({
      payload: { version: 1, denials: ['sess-bad-1'] },
      sha256: '0'.repeat(64),
    }), 'utf8')
    const migBad = migrateJsonToGovernanceSqlite({ dataDir: badRevDir, revocationsFile: badRevPath })
    assert.equal(migBad.ok, true)
    assert.equal(migBad.revocationState, 'failed')
    assert.equal(migBad.revocationCode, 'REVOCATION_CHECKSUM_MISMATCH')

    const govBad = openGovernanceStore({ dataDir: badRevDir })
    try {
      assert.equal(govBad.isSessionAuthorized('sess-innocent').authorized, false)
      assert.equal(govBad.isSessionAuthorized('sess-innocent').code, 'REVOCATION_STORE_FAILED')
      const blockedRevoke = govBad.revokeSession('sess-new')
      assert.equal(blockedRevoke.ok, false)
      assert.equal(blockedRevoke.code, 'REVOCATION_STORE_MAINTENANCE_REQUIRED')

      // Recovery gates
      assert.equal(govBad.recoverRevocations({ sessions: ['sess-bad-1'] }).code, 'CONFIRMATION_REQUIRED')
      assert.equal(govBad.recoverRevocations({ confirm: true, sessions: [] }).code, 'DATA_LOSS_NOT_ACKNOWLEDGED')
      assert.equal(govBad.recoverRevocations({ confirm: true, sessions: [123] }).code, 'INVALID_SESSIONS')

      const rec = govBad.recoverRevocations({ confirm: true, sessions: ['sess-bad-1'] })
      assert.equal(rec.ok, true)
      assert.equal(rec.state, 'ready')
      assert.equal(govBad.isSessionAuthorized('sess-bad-1').authorized, false)
      assert.equal(govBad.isSessionAuthorized('sess-innocent').authorized, true)

      // Recovery entry is blocked while ready
      assert.equal(
        govBad.recoverRevocations({ confirm: true, sessions: [], acknowledgeDataLoss: true }).code,
        'REVOCATION_STORE_NOT_IN_MAINTENANCE',
      )

      // 4b. Direct SQL tampering on revocations table triggers fail-closed REVOCATION_CHECKSUM_MISMATCH
      govBad.db.exec("DELETE FROM revocations WHERE session_id = 'sess-bad-1';")
      const tamperedStatus = govBad.getRevocationStatus()
      assert.equal(tamperedStatus.state, 'failed')
      assert.equal(tamperedStatus.code, 'REVOCATION_CHECKSUM_MISMATCH')
      assert.equal(govBad.isSessionAuthorized('sess-innocent').authorized, false)
      assert.equal(govBad.isSessionAuthorized('sess-bad-1').authorized, false)
    } finally {
      govBad.close()
    }
    summary.revocationFailClosed = {
      tamperedFileBlocked: true,
      sqlRowTamperDetected: true,
      recoveryGatesVerified: true,
    }
  }

  // =========================================================================
  // 5. Persisted halted breaker + budget reconcile + exclusive retirement + WRITER_KEY absence
  // =========================================================================
  {
    const haltDir = path.join(tmpRoot, 'halt-recovery')
    fs.mkdirSync(haltDir, { recursive: true })
    const haltFile = path.join(haltDir, 'memory.json')
    const gate = userGate({ projectId: 'proj-halt' })

    // Retired exclusive lock & WRITER_KEY
    assert.throws(() => openMemoryStore({ file: haltFile, gate, lockMode: 'exclusive' }), { code: 'EXCLUSIVE_LOCK_RETIRED' })
    const WRITER_SYM = Symbol.for('dsh-hanlin.memory.writer.v1')
    assert.equal(globalThis[WRITER_SYM], undefined, 'WRITER_KEY resident registry must not exist')

    let s = openMemoryStore({ file: haltFile, gate })
    assert.equal(s.add({ layer: 'M2', kind: 'Fact', content: 'pre-halt memory' }).ok, true)
    s._forceHaltForTest('simulated disk error')
    s.markBudgetUnknown('missing provider usage')
    assert.equal(s.add({ layer: 'M2', kind: 'Fact', content: 'blocked while halted' }).code, 'HALTED')
    s.close()

    // Reopen: halted & unknown budget MUST persist via runtime_state
    s = openMemoryStore({ file: haltFile, gate })
    try {
      assert.equal(s.snapshot().halted, 'simulated disk error')
      assert.equal(s.snapshot().budgetState.status, 'unknown')
      assert.equal(s.add({ layer: 'M2', kind: 'Fact', content: 'still blocked after restart' }).code, 'HALTED')
      assert.equal(s.recoverHalted({ reason: 'no confirm' }).code, 'CONFIRMATION_REQUIRED')
      const rec = s.recoverHalted({ confirm: true, reason: 'verified WAL integrity', gate })
      assert.equal(rec.ok, true)
      assert.equal(rec.recovered, true)
      assert.equal(s.snapshot().halted, null)
      assert.equal(s.add({ layer: 'M2', kind: 'Fact', content: 'post-recovery memory' }).ok, true)

      const bud = s.reconcileBudget({ confirm: true, resolvedUsd: 1.25, reason: 'invoice checked', gate })
      assert.equal(bud.ok, true)
      assert.equal(s.snapshot().budgetState.status, 'known')
      assert.equal(s.snapshot().budgetState.resolvedUsd, 1.25)
    } finally {
      s.close()
    }
    assert.equal(globalThis[WRITER_SYM], undefined, 'WRITER_KEY must remain absent after store lifecycle')
    summary.haltedAndRetirement = {
      persistedHaltedRecovered: true,
      budgetReconciled: true,
      exclusiveLockRetired: true,
      writerKeyAbsent: true,
    }
  }

  // =========================================================================
  // 6. hanlin-ui.mjs integration with governance.sqlite
  // =========================================================================
  {
    const uiDir = path.join(tmpRoot, 'ui-gov')
    fs.mkdirSync(uiDir, { recursive: true })
    const controller = await startStandaloneUi({
      dataDir: uiDir,
      prefsFile: path.join(tmpRoot, 'ui-prefs.json'),
      projects: ['proj-ui'],
      launchBrowser: false,
      heartbeatMs: 60_000,
      graceMs: 60_000,
      startupMs: 60_000,
    })
    try {
      const u = new URL(controller.url)
      const host = `127.0.0.1:${controller.port}`
      const login = await httpRequest(controller.port, {
        pathname: `/?token=${encodeURIComponent(u.searchParams.get('token'))}`,
        headers: { Host: host },
      })
      assert.equal(login.status, 200)
      const cookie = login.headers['set-cookie'][0].split(';')[0]
      const auth = { Host: host, Cookie: cookie }

      // Settings report SQLite WAL storage
      const settings = await httpRequest(controller.port, { pathname: '/api/standalone/settings', headers: auth })
      assert.equal(settings.status, 200)
      assert.equal(settings.json.storage.storageEngine, 'sqlite-wal')
      assert.ok(settings.json.storage.governanceDbPath.endsWith(GOVERNANCE_DB_FILENAME))

      // Queue a proposal directly in governance.sqlite -> /api/status absorbs it into Pending
      controller.governanceStore.enqueueProposal({
        proposal_id: 'prop-ui-sql-0001',
        agent_name: 'codex',
        project_id: 'proj-ui',
        layer: 'M2',
        kind: 'Fact',
        title: '来自 governance.sqlite 的提案',
        content: '通过 SQLite memory_proposals 入队并在审阅台吸收为 Pending。',
      })
      const status = await httpRequest(controller.port, { pathname: '/api/status', headers: auth })
      assert.equal(status.status, 200)
      assert.equal(status.json.counts.candidate, 1)
      assert.equal(status.json.counts.active, 0)

      // Add an entry via HTTP -> persists in governance.sqlite AND refreshes memory.json snapshot
      const created = await httpRequest(controller.port, {
        method: 'POST',
        pathname: '/api/entry',
        headers: { ...auth, Origin: controller.origin },
        body: {
          confirm: true,
          projectId: 'proj-ui',
          layer: 'M2',
          kind: 'Fact',
          title: '审阅台写入验证',
          content: 'SQLite WAL 写事务提交后自动导出只读 memory.json 快照。',
        },
      })
      assert.equal(created.status, 200)
      assert.equal(created.json.ok, true)

      const snapOnDisk = JSON.parse(fs.readFileSync(path.join(uiDir, 'memory.json'), 'utf8'))
      assert.equal(snapOnDisk.entries.length, 2)
      assert.equal(fs.existsSync(path.join(uiDir, GOVERNANCE_DB_FILENAME)), true)
      assert.equal(fs.existsSync(path.join(uiDir, 'memory.json.lock')), false)
    } finally {
      await controller.close()
    }
    summary.hanlinUiIntegration = true
  }

  console.log(JSON.stringify({
    test: 'tier2-2a-governance-sqlite',
    status: 'PASS',
    summary,
  }, null, 2))
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
