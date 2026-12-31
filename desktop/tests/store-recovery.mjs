import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { openMemoryStore } from '../core/memory-store.mjs'
import { userGate } from '../core/policy.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-test-fencing-'))
const file = path.join(dir, 'memory.json')
const gate = userGate()
const storeUrl = new URL('../core/memory-store.mjs', import.meta.url).href
const args = [file, storeUrl]
const seed = { layer: 'M2', kind: 'Fact', content: 'baseline evidence' }
let owner
try {
  // Tier 2 Stage 2A: legacy `exclusive` long lock is retired.
  assert.throws(() => openMemoryStore({ file, gate, lockMode: 'exclusive' }), { code: 'EXCLUSIVE_LOCK_RETIRED' })

  owner = openMemoryStore({ file, gate })
  assert.equal(owner.writerInfo().storageEngine, 'sqlite-wal')
  assert.equal(owner.add(seed).ok, true)
  const epoch = owner.writerInfo().epoch

  // Concurrent cross-process WAL reader/writer succeeds without LOCK_HELD.
  const peer = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', '--input-type=module', '-e', `
    const { openMemoryStore } = await import(process.argv[2]);
    const { userGate } = await import(new URL('./policy.mjs', process.argv[2]).href);
    const s = openMemoryStore({ file: process.argv[1], gate: userGate() });
    try {
      const r = s.add({ layer: 'M2', kind: 'Fact', content: 'cross-process wal entry' });
      process.exit(r.ok && s.all().length === 2 ? 0 : 8);
    } finally { s.close() }
  `, ...args], { stdio: 'inherit' })
  assert.equal(peer.status, 0)
  assert.equal(owner.all().length, 2)
  assert.ok(owner.writerInfo().epoch > epoch)
  owner.close()

  // Simulated abrupt crash leaves SQLite WAL recoverable without manual lock takeover.
  const crashed = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', '--input-type=module', '-e', `
    const { openMemoryStore } = await import(process.argv[2]);
    openMemoryStore({ file: process.argv[1] }); process.exit(23);
  `, ...args], { stdio: 'inherit' })
  assert.equal(crashed.status, 23)

  // Injected snapshot rename failure rolls back the SQLite tx, preserves memory.json, sets HALTED,
  // and keeps the orphan .tmp file for fail-closed quarantine until cleaned.
  const before = fs.readFileSync(file)
  owner = openMemoryStore({ file, gate, fsImpl: { ...fs, renameSync(from, to) {
    if (path.resolve(String(to)) === path.resolve(file)) throw new Error('injected rename failure')
    return fs.renameSync(from, to)
  } } })
  assert.throws(() => owner.add({ ...seed, content: 'failed candidate transaction' }))
  assert.equal(owner.all().length, 2)
  assert.deepEqual(fs.readFileSync(file), before)
  assert.equal(owner.add(seed).code, 'HALTED')
  owner.close()

  // Reopen still sees HALTED persisted in runtime_state AND orphan .tmp file on disk.
  const tmp = fs.readdirSync(dir).filter((name) => /^memory\.json\.[\w-]+\.tmp$/.test(name))
  assert.equal(tmp.length, 1)
  owner = openMemoryStore({ file, gate })
  assert.equal(owner.snapshot().halted !== null, true)
  assert.equal(owner.add({ ...seed, content: 'blocked while halted' }).code, 'HALTED')
  const recovered = owner.recoverHalted({ confirm: true, reason: 'quarantined tmp cleaned', gate })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.removedTmp, 1)
  assert.equal(owner.all()[0].content, seed.content)
  assert.equal(owner.all().length, 2)
  assert.equal(owner.add({ ...seed, content: 'write succeeds after recovery' }).ok, true)
  assert.equal(owner.integrityCheck().ok, true)
  console.log('PASS store recovery: retired exclusive lock, WAL concurrency, crash recovery, failed rename rollback, halted & orphan recovery')
} finally {
  owner?.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
