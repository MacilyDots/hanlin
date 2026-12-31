import fs from 'node:fs'
import path from 'node:path'
import { openMemoryStore } from '../../desktop/core/index.mjs'
import { checkLibraryPaths, writePending } from './write_pending.mjs'

function require(condition, code) {
  if (!condition) throw Object.assign(new Error(code), { code })
}

// stdin: {library_root, candidates}. The target is a directory whose
// hanlin-data/memory.json is the ordinary Hanlin store. Existing writePending
// supplies the modelGate, Pending-only checks, duplicate and anchor checks.
try {
  require(process.argv.length === 2, 'STDIN_ONLY')
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'))
  require(payload && typeof payload.library_root === 'string' && path.isAbsolute(payload.library_root)
    && Array.isArray(payload.candidates), 'INVALID_INPUT')
  const root = fs.realpathSync.native(payload.library_root)
  require(root === payload.library_root, 'UNSAFE_LIBRARY_ROOT')
  const file = checkLibraryPaths(root)
  if (!fs.existsSync(path.dirname(file))) fs.mkdirSync(path.dirname(file), { recursive: true })
  const result = writePending({ candidates: payload.candidates }, gate => openMemoryStore({ file, gate }),
    { preserveProjects: true })
  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (result.error) process.exitCode = 1
} catch (error) {
  process.stderr.write(`${JSON.stringify({ error: error.code ?? 'WRITE_PENDING_FAILED' })}\n`)
  process.exitCode = 1
}
