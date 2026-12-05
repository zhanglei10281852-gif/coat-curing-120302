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

test('原件交货遇到碳区间跨限时默认拒绝，显式接受差额后留痕放行', async () => {
  const svc = await fresh()
  await assert.rejects(
    async () => svc.deliver('A', { mode: 'original', partId: 'B8', at: 210 }),
    /CARBON_VARIANCE_REQUIRED|不能无条件满足/
  )
  assert.equal(svc.deliveries.length, 0) // 失败不留交付
  const d = svc.deliver('A', { mode: 'original', partId: 'B8', at: 210, acceptVariance: true, operator: 'test' })
  assert.equal(d.status, 'released')
  assert.ok(d.variance)
  assert.equal(svc.variances.length, 1)
  assert.ok(svc.variances[0].gapConservativeKg > 0)
  assert.equal(svc.orderBoard().find(r => r.order.id === 'A').delivered.partId, 'B8')
})

test('替代交货必须同族质量就绪且保守碳足迹满足上限，否则拒绝', async () => {
  const svc = await fresh()
  // B9 是 A 单声明替代且碳达标 -> 成功并签发等效证明
  const d = svc.deliver('A', { mode: 'substitute', partId: 'B9', at: 210, operator: 'test' })
  assert.equal(d.partId, 'B9')
  assert.ok(d.equivalenceCertificate)
  const cert = svc.equivalenceCertificates[0]
  assert.equal(cert.originalItem, 'B8')
  assert.equal(cert.substitutePart, 'B9')
  assert.equal(cert.basis.worstCaseWithinCap, true)

  // 新订单把碳不达标但质量合格的 B8 列为替代：替代件必须满足排放上限 -> 拒绝
  const svc2 = await fresh()
  svc2.addOrder({ id: 'T1', item: 'B7', family: 'body', maxKgCO2: 1.0, due: 400, substitute: ['B8'] })
  await assert.rejects(
    async () => svc2.deliver('T1', { mode: 'substitute', partId: 'B8', at: 210 }),
    /替代交货拒绝.*排放上限/
  )
})

test('质量未完成的件任何模式都不能交货（B7 在种子状态）', async () => {
  const svc = await fresh()
  await assert.rejects(
    async () => svc.deliver('B', { mode: 'original', at: 220 }),
    /交货拒绝.*固化\/终检未完成/
  )
})

test('电炉窗口：已进入车体 B7 的承诺优先锁定，且其保守块晚于 B 单交期时如实判不可准时', async () => {
  const svc = await fresh()
  const w = svc.electricWindow({ from: 206, to: 326 })
  const promise = w.protectedReservations.find(r => r.part === 'B7')
  assert.ok(promise, 'B7 应有 protected-body 承诺块')
  assert.equal(promise.kind, 'protected-body')
  assert.equal(promise.zone, 'Z1')
  const bResult = w.orderResults.find(r => r.orderId === 'B')
  assert.equal(bResult.status, 'protected-late')
  assert.match(bResult.detail, /晚于交期 t=230/)
})

test('新件/新单登记后进入看板与窗口评估；非法族与重复 id 报错', async () => {
  const svc = await fresh()
  svc.addPart({ id: 'N1', family: 'thin', rack: 'K9' })
  svc.addOrder({ id: 'N', item: 'N1', family: 'thin', maxKgCO2: 1, due: 500 })
  assert.throws(() => svc.addPart({ id: 'N1', family: 'thin' }), /已登记/)
  assert.throws(() => svc.addOrder({ id: 'N2', item: 'X', family: 'nope' }), /未知工件族/)
  const board = svc.orderBoard()
  assert.ok(board.some(r => r.order.id === 'N'))
})

test('项目状态可导出并重新载入，结论一致', async () => {
  const svc = await fresh()
  svc.deliver('A', { mode: 'substitute', partId: 'B9', at: 210 })
  const state = svc.exportState()
  const svc2 = CuringService.fromState(state)
  assert.equal(svc2.deliveries.length, 1)
  assert.equal(svc2.deliveries[0].partId, 'B9')
  assert.equal(svc2.cureByPart['B8'].currentCuredAt, 171)
  assert.equal(svc2.events.length, svc.events.length)
})
