/**
 * Standalone adapter self-check matching Python hanlin_service/adapters/_selfcheck.py
 * plus ZIP64 / UTF-8 bit 11 / Data Descriptor and native zstd checks.
 * Run with: node --no-warnings=ExperimentalWarning core/service/adapters/selfcheck.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  PROVIDERS,
  clean,
  digest,
  fingerprint,
  inspectSource,
  readGroups,
  registerAdapter,
  registeredProviders,
  scrub,
  sourcePath,
} from './index.mjs'
import { createZipBuffer } from './zip-reader.mjs'

const EXPECTED_KEYS = [
  'changed', 'content', 'key', 'kind', 'main_seq', 'message_id',
  'parent_key', 'parent_message_id', 'ref', 'role', 'seq', 'timestamp',
]

function readRows(filePath, provider, cid) {
  const rule = { path: filePath, provider, conversation_id: cid, project_id: 'authorized' }
  const result = inspectSource(rule)
  assert.equal(result.path.toLowerCase(), filePath.toLowerCase())
  assert.equal(result.sha256, fingerprint(filePath))
  assert.equal(result.status, 'ok')
  assert.equal('sha256' in inspectSource(rule, { withHash: false }), false)
  const groups = [...readGroups(rule)]
  assert.equal(groups.length, 1)
  const [seen, , project, rowsIter] = groups[0]
  assert.equal(seen, cid)
  assert.equal(project, 'authorized')
  const rows = [...rowsIter]
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), EXPECTED_KEYS)
  }
  return rows
}

export function runSelfCheck() {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hanlin-adapters-')))
  try {
    const conv = {
      id: 'chat',
      project_id: 'from-export',
      current_node: 'u/~',
      mapping: {
        root: { message: null },
        'u/~': {
          parent: 'root',
          message: {
            author: { role: 'user' },
            content: { content_type: 'text', parts: ['original'] },
          },
        },
      },
    }

    // ChatGPT ZIP with UTF-8 Chinese directory + Data Descriptor + ZIP64
    const zipPath = path.join(tmpDir, 'official.zip')
    fs.writeFileSync(
      zipPath,
      createZipBuffer(
        [{ name: '中文目录/conversations-1.json', data: JSON.stringify([conv]) }],
        { useDataDescriptor: true, forceZip64: true },
      ),
    )
    const original = readRows(zipPath, PROVIDERS[0], 'chat')
    assert.equal(original[0].content, null)
    assert.equal(original[1].main_seq, 2)
    assert.equal(original[1].ref.pointer, '/0/mapping/u~1~0')
    assert.equal(original[1].ref.member, '中文目录/conversations-1.json')

    // ChatGPT incremental JSON
    const incPath = path.join(tmpDir, 'incremental.json')
    fs.writeFileSync(incPath, JSON.stringify({ conversations: [conv] }), 'utf8')
    assert.equal(readRows(incPath, PROVIDERS[1], 'chat')[1].ref.pointer, '/conversations/0/mapping/u~1~0')

    // Dot md / json / zip
    const dotMd = path.join(tmpDir, 'dot.md')
    fs.writeFileSync(dotMd, '\uFEFF# Dot\n## user | 2026-01-01T00:00:00Z\nquoted', 'utf8')
    let dotRow = readRows(dotMd, PROVIDERS[2], 'dot')[0]
    assert.equal(dotRow.role, 'unknown')
    assert.equal(dotRow.ref.raw_role, 'user')
    assert.equal(dotRow.ref.last_line, 3)

    const dotJson = path.join(tmpDir, 'dot.json')
    fs.writeFileSync(
      dotJson,
      JSON.stringify({
        conversation_id: 'dot',
        messages: [{ role: 'assistant', content: 'quoted', message_id: 'dot-m' }],
      }),
      'utf8',
    )
    dotRow = readRows(dotJson, PROVIDERS[2], 'dot')[0]
    assert.equal(dotRow.role, 'unknown')
    assert.equal(dotRow.key, 'dot-m')
    assert.equal(dotRow.ref.pointer, '/messages/0')

    const dotZip = path.join(tmpDir, 'dot.zip')
    fs.writeFileSync(
      dotZip,
      createZipBuffer([
        { name: 'group_chats.json', data: JSON.stringify({ chats: [{ messages: [{ role: 'user', text: 'quoted' }] }] }) },
      ]),
    )
    dotRow = readRows(dotZip, PROVIDERS[2], 'official-dot-room-0')[0]
    assert.equal(dotRow.role, 'unknown')
    assert.equal(dotRow.ref.pointer, '/chats/0/messages/0')

    // DSH jsonl + native zstd
    const dshDir = path.join(tmpDir, 'session-a')
    fs.mkdirSync(dshDir)
    const dshPath = path.join(dshDir, 'session.v4.jsonl')
    const dshEvents = [
      { version: 4, id: 'session-a' },
      { type: 'user/message', seq: 1, data: { role: 'user', source: { kind: 'runtime-context' }, content: 'host' } },
      {
        type: 'assistant/message',
        seq: 2,
        data: {
          message: {
            role: 'assistant',
            id: 'm',
            source: { kind: 'model' },
            content: [{ type: 'tool-call', id: 'call', name: 'demo' }],
          },
        },
      },
      { type: 'tool/result', seq: 3, data: { message: { role: 'tool', toolCallId: 'call', content: null } } },
    ]
    const dshBytes = Buffer.concat([
      Buffer.from(`${dshEvents.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8'),
      Buffer.from('{"partial":', 'utf8'),
    ])
    fs.writeFileSync(dshPath, dshBytes)
    const dshRows = readRows(dshPath, PROVIDERS[3], 'session-a')
    const [host, model, tool] = dshRows
    assert.equal(host.role, 'system')
    assert.equal(host.ref.host_injected, true)
    assert.equal(model.content, null)
    assert.deepEqual([tool.role, tool.kind, tool.parent_key, tool.parent_message_id, tool.content], [
      'tool', 'demo', 'event:2', 'm', null,
    ])

    const dshZstd = path.join(dshDir, 'session.v4.jsonl.zstd')
    fs.writeFileSync(dshZstd, zlib.zstdCompressSync(dshBytes))
    assert.deepEqual(readRows(dshZstd, PROVIDERS[3], 'session-a'), dshRows)

    // Antigravity
    const agDir = path.join(tmpDir, 'agi-a', 'logs', 'run')
    fs.mkdirSync(agDir, { recursive: true })
    const agPath = path.join(agDir, 'transcript.jsonl')
    const agEvents = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\nrequest\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 9, truncated_fields: ['content'], tool_calls: [{ name: 'demo' }] },
      { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', step_index: 9, content: 'host' },
      { type: 'GENERIC', source: 'MODEL', step_index: 9, error: 'tool error' },
    ]
    fs.writeFileSync(agPath, `${agEvents.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8')
    const [user, agModel, sys, agTool] = readRows(agPath, PROVIDERS[4], 'agi-a')
    assert.equal(user.content, 'request')
    assert.deepEqual(agModel.ref.truncated_fields, ['content'])
    assert.equal(sys.role, 'system')
    assert.equal(agTool.parent_key, agModel.key)
    assert.equal(agTool.content, 'tool error')

    // Sensitive path rejection
    const hiddenDir = path.join(tmpDir, 'Network')
    fs.mkdirSync(hiddenDir)
    const hidden = path.join(hiddenDir, 'source.json')
    fs.writeFileSync(hidden, '[]', 'utf8')
    assert.throws(() => sourcePath({ path: hidden, provider: 'chatgpt_incremental' }))

    // Custom registration
    const local = path.join(tmpDir, 'local.json')
    fs.writeFileSync(local, '[]', 'utf8')
    assert.deepEqual(registeredProviders(), [...PROVIDERS])
    registerAdapter('example', {
      formats: { '.json': 'example_json' },
      read: () => [['selfcheck', null, []]],
      probe: () => {},
    })
    assert.deepEqual(registeredProviders(), [...PROVIDERS, 'example'])
    assert.equal(inspectSource({ provider: 'example', path: local }).format, 'example_json')
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  const [redacted, hits] = clean('Cookie: sid=abcdef; other=anothersecret')
  assert.equal(redacted.includes('anothersecret'), false)
  assert.deepEqual(hits, { cookie_header: 1 })
  assert.equal(scrub('prefix <system-reminder>private body'), 'prefix [已脱敏/转录中的宿主块]')
  assert.equal(digest(Buffer.from('original')), digest('original'))
  return '5 providers, 8 source variants: adapter self-check passed'
}

if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('selfcheck.mjs')) {
  process.stdout.write(`${runSelfCheck()}\n`)
}
