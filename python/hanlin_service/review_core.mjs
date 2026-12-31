import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { checkLibraryPaths } from './write_pending.mjs'
import { openMemoryStore } from '../../desktop/core/index.mjs'
import { createWriteGate } from '../../desktop/core/policy.mjs'
import { isConflict } from '../../desktop/core/memory-model.mjs'

function fail(code) { throw Object.assign(new Error(code), { code }) }

function dispatch(request) {
  const allowed = path.resolve(import.meta.dirname, '../../_tmp')
  const relative = path.relative(allowed, request.library)
  if (!relative || relative.split(path.sep)[0] === '..' || path.isAbsolute(relative)
      || fs.realpathSync.native(request.library).toLowerCase() !== request.library.toLowerCase()) fail('UNSAFE_LIBRARY_PATH')
  const file = checkLibraryPaths(request.library)
  const raw = () => fs.readFileSync(file)
  const document = () => JSON.parse(raw())
  const before = raw()
  const data = JSON.parse(before)
  if (data.version !== 1 || !Array.isArray(data.entries) || !Array.isArray(data.audit)) fail('STATE_INVALID')
  if (request.action === 'read') {
    const current = data.entries.find(row => row.id === request.id)
    const conflicts = current ? data.entries.filter(row => row.id !== current.id && row.projectId === current.projectId
      && ['active', 'candidate'].includes(row.status) && isConflict(row, current)).map(row => row.id) : []
    return { ...data, conflicts, sha256: createHash('sha256').update(before).digest('hex') }
  }
  if (request.confirm !== true || !['approve', 'reject', 'withdraw'].includes(request.action)) fail('CONFIRMATION_REQUIRED')
  const gate = createWriteGate({ actor: 'user', confirmed: true, source: 'hanlin-review-cli' })
  const store = openMemoryStore({ file, gate })
  try {
    if (createHash('sha256').update(raw()).digest('hex') !== request.sha256) fail('REVIEW_STALE')
    const entry = store.all().find(row => row.id === request.id)
    if (!entry) fail('NOT_FOUND')
    const action = request.action
    const duplicate = (action === 'approve' && entry.status === 'active' && entry.approval === 'Approved')
      || (action === 'reject' && entry.approval === 'Rejected')
      || (action === 'withdraw' && entry.status === 'invalid' && entry.approval === 'Approved')
    if (duplicate) return { entry, duplicate: true }
    if (action === 'withdraw' ? entry.status !== 'active' || entry.approval !== 'Approved'
      : entry.status !== 'candidate' || entry.approval !== 'Pending') fail('INVALID_TRANSITION')
    const opts = { gate, reason: request.note }
    const result = action === 'approve' ? store.verify(entry.id, opts)
      : action === 'reject' ? store.reject(entry.id, opts) : store.invalidate(entry.id, opts)
    if (!result.ok) fail(result.code ?? 'REVIEW_WRITE_FAILED')
    const audit = document().audit.at(-1)
    if (audit?.entryId !== entry.id || audit?.note !== opts.reason) fail('AUDIT_UNCONFIRMED')
    return { entry: result.entry, audit, duplicate: false }
  } finally {
    if (!store.close().ok) fail('LOCK_RELEASE_FAILED')
  }
}

try {
  const request = JSON.parse(fs.readFileSync(0, 'utf8'))
  process.stdout.write(JSON.stringify(dispatch(request)))
} catch (error) {
  process.stdout.write(JSON.stringify({ error: error.code ?? 'REVIEW_CORE_FAILED' }))
  process.exitCode = 1
}
