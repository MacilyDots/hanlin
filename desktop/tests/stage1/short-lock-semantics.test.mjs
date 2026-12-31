import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openMemoryStore } from '../../core/memory-store.mjs'
import { userGate, modelGate } from '../../core/policy.mjs'
import { sleepSync } from '../../core/file-lock.mjs'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-stage1-short-semantics-'))
const stores = []
try {
  // Atomics.wait replacement is a real blocking sleep, not a CPU spin loop.
  const t0 = performance.now()
  sleepSync(18)
  assert.ok(performance.now() - t0 >= 12)

  // Default mode uses SQLite WAL (no persistent .lock file); exclusive long lock is retired.
  const modeFile = path.join(root, 'modes', 'memory.json')
  fs.mkdirSync(path.dirname(modeFile), { recursive: true })
  const gate = userGate({ projectId: 'p-short' })
  const shortStore = openMemoryStore({ file: modeFile, gate })
  stores.push(shortStore)
  assert.equal(shortStore.writerInfo().lockMode, 'short')
  assert.equal(shortStore.writerInfo().storageEngine, 'sqlite-wal')
  assert.equal(shortStore.writerInfo().activeLock, false)
  assert.equal(shortStore.add({ layer: 'M2', kind: 'Fact', title: 'short', content: 'short transaction' }, { gate }).ok, true)
  assert.equal(shortStore.writerInfo().activeLock, false)
  assert.equal(shortStore.writerInfo().token, null)
  assert.equal(fs.existsSync(modeFile + '.lock'), false)
  assert.equal(fs.existsSync(path.join(path.dirname(modeFile), 'governance.sqlite')), true)
  assert.equal(fs.existsSync(modeFile), true, 'read-only memory.json snapshot must stay refreshed')

  const exclusiveFile = path.join(root, 'exclusive', 'memory.json')
  fs.mkdirSync(path.dirname(exclusiveFile), { recursive: true })
  assert.throws(
    () => openMemoryStore({ file: exclusiveFile, gate, lockMode: 'exclusive' }),
    (error) => error?.code === 'EXCLUSIVE_LOCK_RETIRED',
  )

  // Every read entry point notices an external SQLite WAL commit and drops stale caches.
  const file = path.join(root, 'reads', 'memory.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const reader = openMemoryStore({ file, gate })
  const writer = openMemoryStore({ file, gate })
  stores.push(reader, writer)
  reader.all(); reader.search({ q: 'seed' })
  const readOps = [
    (flag) => reader.all().length,
    (flag) => reader.list().length,
    (flag) => reader.search({ q: flag }).length,
    (flag) => reader.snapshot().epoch,
    (flag) => { reader.conflicts(); return reader.snapshot().entries },
    (flag) => reader.rebuildIndex().entries,
  ]
  for (let i = 0; i < readOps.length; i += 1) {
    const marker = `refresh-marker-${i}`
    assert.equal(writer.add({ layer: 'M2', kind: 'Fact', title: `refresh-${i}`, content: marker }, { gate }).ok, true)
    const result = readOps[i](marker)
    assert.ok(i === 2 ? result === 1 : result >= i + 1, `read path ${i} did not refresh`)
    if (i !== 2) assert.equal(reader.all().some((entry) => entry.content.includes(marker)), true)
  }

  // A transient tmp from a failed snapshot export is invisible to reads; only writers fail closed.
  const orphan = `${file}.live-writer.tmp`
  fs.writeFileSync(orphan, '{"partial":true}')
  for (const read of [
    () => reader.all(), () => reader.list(), () => reader.search({ q: 'refresh' }),
    () => reader.snapshot(), () => reader.conflicts(), () => reader.rebuildIndex(),
  ]) assert.doesNotThrow(read)
  const epochBeforeDenied = reader.writerInfo().epoch
  const denied = reader.verify(reader.all()[0].id, { gate: modelGate() })
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 'ACTOR_DENIED')
  assert.equal(reader.writerInfo().epoch, epochBeforeDenied, 'pure policy denial must not start a write tx or advance epoch')
  assert.throws(() => reader.add({ layer: 'M2', kind: 'Fact', title: 'blocked', content: 'must not write' }, { gate }), (error) => error?.code === 'ORPHAN_TMP')
  fs.rmSync(orphan)
  assert.equal(reader.add({ layer: 'M2', kind: 'Fact', title: 'after-orphan', content: 'writer works after real orphan cleanup' }, { gate }).ok, true)

  // Legacy memory.json read retry on first auto-migration handles Windows sharing violations.
  const retryFile = path.join(root, 'retry', 'memory.json')
  fs.mkdirSync(path.dirname(retryFile), { recursive: true })
  const seedPayload = {
    version: 1,
    epoch: 42,
    entries: [{
      id: 'mem-retry-1', logicalId: 'mem-retry-1', layer: 'M2', kind: 'Fact', type: 'Fact',
      scope: 'project', projectId: 'p-short', sessionId: null, taskId: null,
      title: 'retry', content: 'windows-read-retry', source: { kind: 'manual' }, actor: 'user',
      lifecycle: 'Active', verification: 'Verified', approval: 'Approved', approvedBy: 'user',
      status: 'active', verified: 'verified', version: 1, supersedes: null, supersededBy: null,
      locked: false, lockedBy: null, lockedAt: null, validAt: 1000, invalidAt: null, archivedAt: null,
      createdAt: 1000, expiredAt: null, updatedAt: 1000,
    }],
    audit: [],
  }
  fs.writeFileSync(retryFile, JSON.stringify(seedPayload, null, 2), 'utf8')
  let remainingEperm = 4
  const fsRetry = {
    ...fs,
    readFileSync(target, ...args) {
      if (remainingEperm > 0 && path.resolve(String(target)) === path.resolve(retryFile)) {
        remainingEperm -= 1
        throw Object.assign(new Error('injected sharing violation'), { code: remainingEperm % 2 ? 'EPERM' : 'EBUSY' })
      }
      return fs.readFileSync(target, ...args)
    },
  }
  const retryReader = openMemoryStore({ file: retryFile, gate, fsImpl: fsRetry })
  stores.push(retryReader)
  assert.equal(retryReader.all().length, 1)
  assert.equal(retryReader.all()[0].content, 'windows-read-retry')
  assert.equal(remainingEperm, 0)

  // SQLite WAL data_version invalidates cached search index immediately across handles even on same-size update.
  const comboFile = path.join(root, 'combo', 'memory.json')
  fs.mkdirSync(path.dirname(comboFile), { recursive: true })
  const comboWriter = openMemoryStore({ file: comboFile, gate })
  const addedAlpha = comboWriter.add({ layer: 'M2', kind: 'Fact', title: 'combo', content: 'alpha' }, { gate })
  assert.equal(addedAlpha.ok, true)
  const comboReader = openMemoryStore({ file: comboFile, gate })
  stores.push(comboReader, comboWriter)
  assert.equal(comboReader.all()[0].content, 'alpha')
  assert.equal(comboReader.search({ q: 'alpha' }).length, 1)
  const sup = comboWriter.supersede(addedAlpha.entry.id, { content: 'omega' }, { gate, reason: 'wal refresh check' })
  assert.equal(sup.ok, true)
  assert.equal(comboReader.search({ q: 'omega' }).length, 1, 'WAL data_version must force reload across handles')
  assert.equal(comboReader.all().some((e) => e.content === 'omega' && e.status === 'active'), true)

  console.log(JSON.stringify({
    test: 'stage1-short-lock-semantics', status: 'PASS',
    defaultLockMode: 'short', storageEngine: 'sqlite-wal', exclusiveLockRetired: true,
    refreshedReadEntries: 6, transientTmpReadIgnored: true, policyDenialEpochUnchanged: true,
    writeOrphanStillFailClosed: true, windowsSharingRetries: 4, walDataVersionRefresh: true,
    atomicsWaitSleep: true,
  }, null, 2))
} finally {
  for (const store of stores.reverse()) { try { store.close() } catch {} }
  fs.rmSync(root, { recursive: true, force: true })
}
