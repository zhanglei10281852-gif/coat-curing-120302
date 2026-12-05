import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const CLI = resolve(ROOT, 'src', 'cli.mjs')

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8' })
}

test('CLI analyze --format json 输出三问总报告数据', () => {
  const r = runCli(['analyze', '--format', 'json'])
  assert.equal(r.status, 0, r.stderr)
  const s = JSON.parse(r.stdout)
  assert.equal(s.clock, 206)
  assert.ok(s.parts.some(p => p.part === 'B7' && p.qualityReady === false))
  assert.ok(s.energy.certificates.some(c => c.certId === 'METER:z2c'))
  assert.ok(s.electricWindow.orderResults.length >= 2)
})

test('CLI query receipt A27 输出原收据追溯', () => {
  const r = runCli(['query', 'receipt', 'A27'])
  assert.equal(r.status, 0, r.stderr)
  const t = JSON.parse(r.stdout)
  assert.equal(t.receipt, 'A27')
  assert.equal(t.part.partId, 'B8')
  assert.equal(t.part.curing.qualityReady, true)
})

test('CLI help 列出用法', () => {
  const r = runCli(['help'])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /analyze/)
  assert.match(r.stdout, /serve/)
  assert.match(r.stdout, /query/)
})
