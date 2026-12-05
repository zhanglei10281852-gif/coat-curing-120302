import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import { CuringService } from '../src/lib/service.mjs'
import { startServer } from '../src/server.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const INPUTS = resolve(HERE, '..', 'inputs')

test('HTTP API 与看板：summary/ingest/deliver 端到端可用', async () => {
  const svc = await CuringService.fromDirectory(INPUTS)
  const { server, url } = await startServer(svc, { port: 0, host: '127.0.0.1' })
  after(() => new Promise(r => server.close(r)))

  const base = url
  const summary = await (await fetch(base + 'api/summary')).json()
  assert.equal(summary.clock, 206)
  assert.ok(summary.parts.some(p => p.part === 'B9' && p.qualityReady))

  // 看板首页
  const home = await fetch(base)
  assert.equal(home.status, 200)
  assert.match(await home.text(), /固化排产与低碳工件交割/)

  // 外部设备 POST 一条新的风门事件，API 可接收并重建
  const ingest = await fetch(base + 'api/ingest', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event: { receivedAt: 220, device: 'air', type: 'position',
      payload: { source: 'recovery', cmd: 's9', zone: 'Z1', at: 218 } } }),
  })
  assert.equal(ingest.status, 200)
  const afterIngest = await (await fetch(base + 'api/energy')).json()
  assert.ok(afterIngest.certificates.some(c => c.certId === 'AIR:s9:Z1'))

  // 交货被碳门槛拦截时返回 409 与评估
  const blocked = await fetch(base + 'api/deliver', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderId: 'A', mode: 'original', partId: 'B8', at: 210 }),
  })
  assert.equal(blocked.status, 409)
  const blockedBody = await blocked.json()
  assert.equal(blockedBody.code, 'CARBON_VARIANCE_REQUIRED')

  // 收据追溯 API
  const receipt = await (await fetch(base + 'api/receipt/A27')).json()
  assert.equal(receipt.part.partId, 'B8')

  // 未知 API 404
  const notFound = await fetch(base + 'api/nope')
  assert.equal(notFound.status, 404)
})
