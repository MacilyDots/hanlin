#!/usr/bin/env node
// 跨平台测试入口：并行隔离执行 tests/*.mjs 断言脚本（每个测试自带独立 mkdtemp 临时目录与 prefsFile，无共享锁耦合）。
//
// 用法:
//   npm test
//   node scripts/run-tests.mjs [--serial]
//
// 可选环境变量:
//   HANLIN_TEST_PACKAGE 传给 tests/packaged-boot.mjs 的安装目录（默认在 npm run verify:build 自动必跑）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const testsDir = path.join(root, 'tests')
const serial = process.argv.includes('--serial')
const concurrency = serial ? 1 : Math.max(1, Math.min(4, os.cpus().length || 2))
const files = fs.readdirSync(testsDir).filter((f) => f.endsWith('.mjs')).sort()

const runnable = []
const skipped = []
const testPackageDir = process.env.HANLIN_TEST_PACKAGE || process.env.DSH_TEST_PACKAGE || ''
for (const f of files) {
  if (f === 'packaged-boot.mjs' && !testPackageDir) {
    skipped.push(`${f} (由 npm run verify:build 自动解包必跑；或设 HANLIN_TEST_PACKAGE)`)
    continue
  }
  const args = [path.join(testsDir, f)]
  if (f === 'packaged-boot.mjs') args.push(testPackageDir)
  runnable.push({ file: f, args })
}

function runOne(item) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, item.args, {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env },
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (err) => {
      resolve({ file: item.file, status: 1, stdout, stderr: `${stderr}\n${String(err?.stack ?? err)}` })
    })
    child.on('close', (code) => {
      resolve({ file: item.file, status: code ?? 1, stdout, stderr })
    })
  })
}

const results = new Array(runnable.length)
let cursor = 0
async function worker() {
  while (cursor < runnable.length) {
    const idx = cursor
    cursor += 1
    results[idx] = await runOne(runnable[idx])
  }
}

await Promise.all(Array.from({ length: Math.min(concurrency, runnable.length) }, () => worker()))

let passed = 0
const failed = []
for (const res of results) {
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  if (res.status === 0) passed += 1
  else failed.push(res.file)
}

console.log(`\n${passed}/${runnable.length} passed (concurrency=${concurrency})`)
if (skipped.length) console.log(`skipped: ${skipped.join('; ')}`)
if (failed.length) {
  console.error(`failed: ${failed.join(', ')}`)
  process.exit(1)
}
