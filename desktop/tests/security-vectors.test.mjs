import assert from 'node:assert/strict'
import fs from 'node:fs'

import {
  cleanSensitiveText,
  isSensitiveText,
  isForbiddenCredentialPath,
} from '../core/sensitive-text.mjs'
import {
  parseRevocationStore,
  evaluateRevocationAccess,
} from '../core/policy.mjs'

const vectors = JSON.parse(fs.readFileSync(new URL('./security-vectors.json', import.meta.url), 'utf8'))
assert.equal(vectors.schemaVersion, 1)

let checked = 0
for (const entry of vectors.redaction) {
  const cleaned = cleanSensitiveText(entry.input)
  assert.equal(cleaned.text, entry.expectedText, `${entry.id}: redacted text mismatch`)
  assert.deepEqual(cleaned.hits, entry.expectedHits, `${entry.id}: hit counts mismatch`)
  assert.equal(isSensitiveText(entry.input), entry.expectedSensitive, `${entry.id}: sensitive flag mismatch`)
  checked += 1
}

for (const entry of vectors.credentialPaths) {
  assert.equal(
    isForbiddenCredentialPath(entry.path),
    entry.blocked,
    `${entry.id || entry.path}: credential path classification mismatch`,
  )
  checked += 1
}

function rawStoreFor(kind, revokedSessionIds) {
  if (kind === 'missing') return null
  if (kind === 'ready') return JSON.stringify({ version: 1, sessions: revokedSessionIds })
  if (kind === 'corrupt') return '{not-json'
  if (kind === 'invalid') return JSON.stringify({ version: 1, sessions: [123] })
  if (kind === 'unsupported') return JSON.stringify({ version: 2, sessions: [] })
  throw new Error(`unknown storeKind: ${kind}`)
}

for (const entry of vectors.revocation) {
  const parsed = parseRevocationStore(rawStoreFor(entry.storeKind, entry.revokedSessionIds))
  const access = evaluateRevocationAccess({
    state: parsed.ok ? 'ready' : 'failed',
    revokedSessions: parsed.sessions,
    sessionId: entry.sessionId,
  })
  assert.equal(access.authorized, entry.expectedAuthorized, `${entry.id}: authorization mismatch`)
  if (entry.storeKind === 'missing') assert.equal(parsed.firstRun, true)
  if (entry.storeKind !== 'ready' && entry.storeKind !== 'missing') assert.equal(parsed.ok, false)
  checked += 1
}

console.log(`security vectors (node): ${checked}/${checked} passed`)
