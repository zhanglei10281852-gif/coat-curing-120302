import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import { CuringService } from '../src/lib/service.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const INPUTS = resolve(HERE, '..', 'inputs')

async function fresh() {
  return CuringService.fromDirectory(INPUTS)
}

test('种子案例：B8 凭 Z1/r9 测温帧证明固化并通过对应 QC，t171 可证完成', async () => {
  const svc = await fresh()
  const b8 = svc.cureByPart['B8']
  assert.equal(b8.currentFit, 'r9')
  assert.equal(b8.currentZone, 'Z1')
  assert.equal(b8.currentCureComplete, true)
  assert.equal(b8.currentCuredAt, 171)
  assert.equal(b8.currentBestRunMin, 25)
  assert.equal(b8.qcPass, true)
  assert.equal(b8.qcAt, 174)
  assert.equal(b8.qualityReady, true)
})

test('种子案例：B7 车体只有 14/31 分钟连续达标，炉区改热不等于工件固化', async () => {
  const svc = await fresh()
  const b7 = svc.cureByPart['B7']
  assert.equal(b7.familyId, 'body')
  assert.equal(b7.currentCureComplete, false)
  assert.equal(b7.currentBestRunMin, 14)
  assert.equal(b7.requiredHoldMin, 31)
  assert.equal(b7.qcPass, false)
  assert.equal(b7.qualityReady, false)
  assert.match(b7.blockers[0], /最长连续达标 14\/31/)
})

test('种子案例：B9 薄件 28/23 分钟可证固化且 QC pass，是 A 单的合格替代', async () => {
  const svc = await fresh()
  const b9 = svc.cureByPart['B9']
  assert.equal(b9.currentCuredAt, 176)
  assert.equal(b9.qcAt, 189)
  assert.equal(b9.qualityReady, true)

  const board = svc.orderBoard()
  const a = board.find(r => r.order.id === 'A')
  assert.deepEqual(a.recommendation, { kind: 'substitute', partId: 'B9' })
  const b9cand = a.candidates.find(c => c.partId === 'B9')
  assert.equal(b9cand.substituteAllowed, true)
  assert.equal(b9cand.carbonStatus, 'within')
  assert.ok(b9cand.carbonRange[1] <= 1.7) // 保守上限也满足 A 单低碳上限
})

test('种子案例：B8 碳足迹区间跨越 A 单 1.7kg 上限，不能无条件宣称低碳达标', async () => {
  const svc = await fresh()
  const carbon = svc.carbonForPart(svc.effectiveSite.orders.A, 'B8')
  assert.equal(carbon.status, 'uncertain')
  assert.ok(carbon.range[0] <= 1.7 && carbon.range[1] > 1.7)
  assert.ok(carbon.gapConservative > 0)
})

test('风门路由按观测时间重建：s2->Z2 截断于 129；s6 到位 Z1@138，热风可用区间 146-152', async () => {
  const svc = await fresh()
  const segs = svc.routing.segments
  const s2 = segs.find(s => s.cmd === 's2')
  const s6 = segs.find(s => s.cmd === 's6')
  assert.equal(s2.targetZone, 'Z2')
  assert.deepEqual(s2.availableRange, [119, 127]) // 107 + [12,20]
  assert.equal(s2.cutAt, 129)
  assert.equal(s6.targetZone, 'Z1')
  assert.equal(s6.positionAt, 138)
  assert.equal(s6.positionEvidence, 'position')
  assert.deepEqual(s6.availableRange, [146, 152]) // 138 + [8,14]
  assert.equal(svc.routing.routeAt(150).zone, 'Z1')
})

test('电表更正链原样保留：z2c 替代 z2b，核算以链尾为准', async () => {
  const svc = await fresh()
  const z2b = svc.energy.electricRecords.find(e => e.id === 'z2b')
  const z2c = svc.energy.electricRecords.find(e => e.id === 'z2c')
  assert.equal(z2b.authoritative, false)
  assert.equal(z2b.supersededBy, 'z2c')
  assert.equal(z2c.authoritative, true)
  assert.equal(z2c.replaces, 'z2b')
  assert.deepEqual(z2c.kwhRange, [3.3, 4.5])
  const certIds = svc.energy.certificates.map(c => c.certId)
  assert.ok(certIds.includes('METER:z2c'))
  assert.ok(certIds.includes('METER:z2b'))
  assert.equal(svc.energy.sourceSummary.electric.supersededRecords, 1)
})

test('收据 A27 可按原收据复核 B8 的质量、来源与更正能源链', async () => {
  const svc = await fresh()
  const trace = svc.traceReceipt('A27')
  assert.equal(trace.dockRecord.orderId, 'A')
  assert.equal(trace.dockRecord.partId, 'B8')
  assert.equal(trace.dockRecord.at, 197)
  assert.equal(trace.part.partId, 'B8')
  assert.equal(trace.part.curing.qualityReady, true)
  const meterIds = trace.energyAndSource.electricEvidence.map(e => e.id)
  assert.ok(meterIds.includes('z2c'))
  assert.ok(meterIds.includes('z2b'))
  assert.ok(trace.routing.some(r => r.cmd === 's6' && r.zone === 'Z1'))
})

test('dock 装车不等于合同放行：种子状态下 A/B 均无交付记录', async () => {
  const svc = await fresh()
  assert.equal(svc.deliveries.length, 0)
  assert.deepEqual(svc.receipts.map(r => r.receipt), ['A27'])
})
