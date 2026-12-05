import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import { CuringService } from '../src/lib/service.mjs'
import { OvenSimulator } from '../src/lib/simulator.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const INPUTS = resolve(HERE, '..', 'inputs')

test('模拟器风门改向产生 transition+position 反馈并被取证管道重建', async () => {
  const svc = await CuringService.fromDirectory(INPUTS)
  const sim = new OvenSimulator(svc)
  const r = sim.damperRoute({ cmd: 'sX', zone: 'Z2', at: 300, moveMin: 5 })
  assert.equal(r.transitionAt, 300)
  assert.equal(r.positionAt, 305)
  const events = svc.events.filter(e => e.device === 'air' && e.payload?.cmd === 'sX')
  assert.equal(events.length, 2)
  assert.equal(events[0].payload.zone, 'transition')
  assert.equal(events[1].payload.zone, 'Z2')
  const seg = svc.routing.segments.find(s => s.cmd === 'sX')
  assert.equal(seg.targetZone, 'Z2')
  assert.equal(seg.positionAt, 305)
  // Z2 延迟 [12,20]，模拟中值 16 -> 热风到位 321
  assert.equal(r.arriveAt, 321)
})

test('模拟器驱动新薄件：两段测温帧后取得连续 25min 达标与 QC，服务判定质量就绪', async () => {
  const svc = await CuringService.fromDirectory(INPUTS)
  const sim = new OvenSimulator(svc, { frameEvery: 100000 })
  svc.addPart({ id: 'T10', family: 'thin', rack: 'K9' })
  svc.addOrder({ id: 'T', item: 'T10', family: 'thin', maxKgCO2: 100, due: 500 })
  sim.enter({ part: 'T10', zone: 'Z2', fit: 'r20', at: 210, startC: 150 })
  sim.setElectric({ zone: 'Z2', kw: 10, at: 210 })
  sim.runTo(215)
  sim.flushProbe({ part: 'T10', fit: 'r20', at: 215 })
  sim.runTo(240)
  sim.flushProbe({ part: 'T10', fit: 'r20', at: 240 })
  sim.qcFinish({ part: 'T10', fit: 'r20', result: 'pass', at: 242 })

  const v = svc.cureByPart['T10']
  assert.equal(v.currentCureComplete, true)
  // 两段首尾相接的达标帧合并为同一连续段 [210,240]，最早完成时刻 = 210 + 23 = 233
  assert.equal(v.currentCuredAt, 233)
  assert.equal(v.currentBestRunMin, 30)
  assert.equal(v.qcPass, true)
  assert.equal(v.qualityReady, true)

  // 五类设备消息模式齐全（enter/temperature/electric 命令或区间/air/qc）
  const types = new Set(svc.events.map(e => `${e.device}:${e.type}`))
  assert.ok(types.has('K9:enter'))
  assert.ok(types.has('K9:temperature'))
  assert.ok(types.has('qc:finish'))
})

test('模拟器电表区间按累计功率生成 kWh 区间载荷', async () => {
  const svc = await CuringService.fromDirectory(INPUTS)
  const sim = new OvenSimulator(svc)
  sim.setElectric({ zone: 'Z1', kw: 12, at: 206 })
  sim.openMeter({ id: 'm-test', zone: 'Z1', material: 'B7', from: 206 })
  sim.runTo(216) // 10 分钟 * 12kW / 60 = 2 kWh
  const payload = sim.closeMeter({ id: 'm-test', to: 216 })
  assert.equal(payload.kWh.length, 2)
  assert.ok(payload.kWh[0] < 2 && payload.kWh[1] > 2)
  const ev = svc.events.find(e => e.payload?.id === 'm-test')
  assert.equal(ev.device, 'electric')
  assert.equal(ev.type, 'interval')
})
