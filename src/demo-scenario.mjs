// 端到端演示剧本：先加载 inputs/ 的历史来件完成取证，再用新件、新订单与模拟设备反馈
// 推进一个完整班次，最后做出独立交货决定并回答三问：
//   1) 哪些件真正交给哪笔订单；2) 哪些能源来源有证；3) 余下电炉窗口还够谁用。
// 该剧本同时被 scripts/demo.mjs、HTTP /api/demo 与测试复用（runScenarioOn 作用于任意 Service）。

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CuringService } from './lib/service.mjs'
import { OvenSimulator } from './lib/simulator.mjs'
import { renderText, renderMarkdown } from './report.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_INPUTS_DIR = resolve(HERE, '..', 'inputs')
export const WORKSPACE = resolve(HERE, '..')

export function runScenarioOn(svc, log = []) {
  const note = (msg) => { log.push({ at: svc.clock, msg }); return msg }

  // ---- 0. 班次合并留痕（时间轴不变，补报/重送原样保留）----
  svc.recordAction({ at: 207, kind: 'merge-shift', shifts: ['白班', '夜班'], batch: 'BATCH-2026-12-04',
    note: '合并班次统一取证；设备补报与重送仍按原始事件保留' })
  note('合并白/夜班，建立统一分钟时间轴')

  // 已进入烘道的车体 B7 先锁定最低工艺能力份额（后来的小单不得占用）
  const promises0 = svc.lockBodyPromises({ from: 207 })
  note(`为已进入车体锁定电炉承诺：${promises0.map(r => `${r.part} t[${r.from},${r.to}]@${r.kw}kW`).join('；')}`)

  const sim = new OvenSimulator(svc, { frameEvery: 100000 })
  // B7 是种子资料中已在 Z1 的车体：最近测温 153-159（t111-125），仅证 14/31 分钟
  sim.attachProbe('B7', 'r7', { T: 156, from: 207 })
  sim.setElectric({ zone: 'Z1', kw: 8, at: 208 })
  sim.openMeter({ id: 'm-b7', zone: 'Z1', material: 'B7', from: 208 })

  // ---- 1. 新订单 C（紧低碳上限）绑定新薄板配件 B10，进 Z2（回收热已被 s6 改到 Z1）----
  svc.addPart({ id: 'B10', family: 'thin', rack: 'K4', note: '新一批配件，订单 C 绑定' })
  svc.addOrder({ id: 'C', item: 'B10', family: 'thin', maxKgCO2: 2.6, due: 262, substitute: [], note: '低碳上限订单' })
  sim.enter({ part: 'B10', zone: 'Z2', fit: 'r11', at: 208, startC: 55 })
  sim.setElectric({ zone: 'Z2', kw: 16, at: 208 })
  sim.openMeter({ id: 'm-b10', zone: 'Z2', material: 'B10', from: 208 })
  note('新件 B10（订单 C，碳上限 2.6kg）进入 Z2；回收热在 Z1，Z2 由电炉供电')

  // ---- 2. 新车体 B11（订单 D）进入 Z1，与 B7 同区，回收热风在位 ----
  svc.addPart({ id: 'B11', family: 'body', rack: 'K5', note: '新车体，订单 D' })
  svc.addOrder({ id: 'D', item: 'B11', family: 'body', maxKgCO2: 6.0, due: 300, substitute: [] })
  sim.enter({ part: 'B11', zone: 'Z1', fit: 'r12', at: 212, startC: 120 })
  note('新车体 B11（订单 D，交期 t300）进入 Z1')

  // ---- 3. 订单 A 的独立交货决定：B8 碳区间跨越 1.7 上限 -> 选用有等效合格证明的 B9 ----
  const decisionA = svc.evaluateCandidate('A', 'B9', { at: 210 })
  if (!decisionA.feasible) throw new Error(`演示前提失败：B9 不应可作为 A 的替代件：${decisionA.blockers.join('；')}`)
  const dlvA = svc.deliver('A', {
    mode: 'substitute', partId: 'B9', at: 210, operator: '调度员·林',
    certificateNote: 'B9 与 B8 同族 thin：测温 [153,181] 包络 144-148，连续达标 28≥23min（t176 可证完成）；QC pass@189；电表 1.1-1.4kWh，保守 CO2 0.63kg ≤ 订单 A 上限 1.7kg',
  })
  note(`订单 A 以等效合格件 B9 合同放行（证书 ${dlvA.equivalenceCertificate}）；原配件 B8 仍凭收据 A27 可复核`)
  const receiptA27 = svc.traceReceipt('A27')
  note(`收据 A27 复核：${receiptA27.part.partId} 固化就绪=${receiptA27.part.curing.qualityReady}，碳区间=${JSON.stringify(receiptA27.energyAndSource.totalCo2KgRange)}`)

  // ---- 4. 升温段反馈：先出跨阈值的升温帧（不计达标），再出保持帧 ----
  sim.runTo(224)
  sim.flushProbe({ part: 'B10', fit: 'r11', at: 224 }) // 升温帧，包络下限低 -> crossing
  sim.flushProbe({ part: 'B11', fit: 'r12', at: 224 }) // 升温帧
  note('t224 测温反馈：B10/B11 升温帧包络跨越阈值，不构成连续保持证据')

  // ---- 5. 后来接到的小单 E（B12）在 t230 进入 Z2 ----
  svc.addPart({ id: 'B12', family: 'thin', rack: 'K6', note: '后来接到的小单 E 配件' })
  svc.addOrder({ id: 'E', item: 'B12', family: 'thin', maxKgCO2: 2.0, due: 320, substitute: [] })
  sim.enter({ part: 'B12', zone: 'Z2', fit: 'r13', at: 230, startC: 50 })
  note('晚到小单 E/B12 进入 Z2（不得占用已进入车体的承诺份额）')

  // ---- 6. B7 补热完成：t207-240 连续 33min ≥153（156-163），t238 可证固化 ----
  sim.runTo(240)
  sim.flushProbe({ part: 'B7', fit: 'r7', at: 240 })
  sim.closeMeter({ id: 'm-b7', to: 240, state: 'reheat-backup' })
  note('B7 补热测温帧 [207,240] 156-163°C：连续 33≥31min，t238 可证完成；电表区间已上报')

  sim.runTo(244)
  sim.qcFinish({ part: 'B7', fit: 'r7', result: 'pass', at: 244 })
  const dlvB = svc.deliver('B', { mode: 'original', partId: 'B7', at: 246, receiptId: 'B31', operator: '终检·周',
    varianceNote: 'B7 较交期 t230 晚 16 分钟放行，已在交付记录标注' })
  sim.dockLoaded({ order: 'B', part: 'B7', receipt: 'B31', at: 248 })
  note(`订单 B 原件 B7 终检 pass 后放行（t246，晚交期 16min 已标注；收据 B31）`)

  // Z1 电炉命令降到补保温功率，并为 B11 开独立电表区间
  sim.setElectric({ zone: 'Z1', kw: 6, at: 240 })
  sim.openMeter({ id: 'm-b11', zone: 'Z1', material: 'B11', from: 240 })

  // ---- 7. B10 保持帧 [224,248] 24min ≥144 -> t247 可证；电表全电区间；QC；C 单接受差额 ----
  sim.runTo(248)
  sim.flushProbe({ part: 'B10', fit: 'r11', at: 248 })
  sim.closeMeter({ id: 'm-b10', to: 248, state: 'electric-only' })
  sim.runTo(250)
  sim.qcFinish({ part: 'B10', fit: 'r11', result: 'pass', at: 250 })
  const cEval = svc.evaluateCandidate('C', 'B10', { at: 252 })
  note(`订单 C/B10 碳判定 ${cEval.carbon.status} 区间 ${JSON.stringify(cEval.carbon.range)} 上限 2.6`)
  const dlvC = svc.deliver('C', {
    mode: 'original', partId: 'B10', at: 252, receiptId: 'C51', acceptVariance: true, operator: '客户代表·陈（线上确认）',
    varianceNote: '回收热误区期间 Z2 全电加热，B10 质量按薄件标准合格；碳证据区间跨越 2.6kg 上限，合同方接受中枢差额',
  })
  sim.dockLoaded({ order: 'C', part: 'B10', receipt: 'C51', at: 253 })
  note(`订单 C 原件 B10 放行并登记碳差额接受（${dlvC.variance}）；收据 C51 留痕，B10 在位区间在装车时刻闭合`)

  // ---- 8. 调度改风门 s7：回收热从 Z1 改回 Z2（t254 过渡，t263 到位，Z2 延迟 12-20min）----
  svc.recordAction({ at: 254, kind: 'damper-redirect', cmd: 's7', fromZone: 'Z1', toZone: 'Z2',
    reason: 'B7/B11 已基本完成，把回收热风改回 Z2 支援晚到薄板；改向到位与热风实际到位的延迟进入取证' })
  sim.runTo(254)
  sim.damperRoute({ cmd: 's7', zone: 'Z2', at: 254, moveMin: 9 })
  note('风门 s7 改向 Z2：t254 过渡、t263 到位，按 Z2 延迟区间热风约 t275-283 可用')

  // ---- 9. B11 保持帧 [224,256] 32min ≥153 -> t255 可证；QC；D 单准时交付 ----
  sim.flushProbe({ part: 'B11', fit: 'r12', at: 256 })
  sim.closeMeter({ id: 'm-b11', to: 256, state: 'backup' })
  sim.qcFinish({ part: 'B11', fit: 'r12', result: 'pass', at: 260 })
  const dlvD = svc.deliver('D', { mode: 'original', partId: 'B11', at: 262, receiptId: 'D41', operator: '终检·周' })
  sim.dockLoaded({ order: 'D', part: 'B11', receipt: 'D41', at: 264 })
  note('订单 D/B11 车体补热完成并准时放行（t262 ≤ 交期 t300；收据 D41）')

  // ---- 10. 再接入两笔新需求：F/B13 薄板（可入剩余窗口）与 G/B14 晚到车体（交期过紧）----
  svc.addPart({ id: 'B13', family: 'thin', rack: 'K7' })
  svc.addOrder({ id: 'F', item: 'B13', family: 'thin', maxKgCO2: 2.0, due: 330, substitute: [] })
  sim.enter({ part: 'B13', zone: 'Z2', fit: 'r14', at: 272, startC: 55 })

  svc.addPart({ id: 'B14', family: 'body', rack: 'K8' })
  svc.addOrder({ id: 'G', item: 'B14', family: 'body', maxKgCO2: 8.0, due: 300, substitute: [] })
  sim.enter({ part: 'B14', zone: 'Z1', fit: 'r15', at: 280, startC: 120 })
  note('新订单 F/B13（薄板，due330）与 G/B14（车体，due300）进入；G 交期紧于车体工艺时长')

  sim.runTo(285)
  // B12 长时间升温但只留下跨阈值帧：固化区间仍不可证（不得提前终检）
  sim.flushProbe({ part: 'B12', fit: 'r13', at: 285 })
  note('t285 B12 反馈帧包络仍含升温段，连续保持未达成 -> 订单 E 保持待生产/待补热')

  return { log, deliveries: [dlvA, dlvB, dlvC, dlvD] }
}

export async function runDemo({ inputsDir = DEFAULT_INPUTS_DIR, write = false, stateFile = null } = {}) {
  const svc = await CuringService.fromDirectory(inputsDir)
  const log = []
  const scenario = runScenarioOn(svc, log)
  const summary = svc.summary()
  const text = renderText(summary)
  const md = renderMarkdown(summary)

  if (write) {
    await mkdir(resolve(WORKSPACE, 'reports'), { recursive: true })
    await mkdir(resolve(WORKSPACE, 'data'), { recursive: true })
    await writeFile(resolve(WORKSPACE, 'reports', 'demo-report.json'), JSON.stringify(summary, null, 2), 'utf8')
    await writeFile(resolve(WORKSPACE, 'reports', 'demo-report.md'), md, 'utf8')
    await svc.save(stateFile ?? resolve(WORKSPACE, 'data', 'project.json'))
  }
  return { svc, summary, text, md, log, scenario }
}

// 关键不变量自检（scripts/demo.mjs --check 与测试共用思路）
export function assertDemoOutcome(summary) {
  const assert = (cond, msg) => { if (!cond) throw new Error(`演示结果自检失败：${msg}`) }
  const byOrder = Object.fromEntries(summary.deliveries.map(d => [d.orderId, d]))
  assert(byOrder.A?.partId === 'B9' && byOrder.A.mode === 'substitute', '订单 A 应由等效件 B9 替代交付')
  assert(byOrder.B?.partId === 'B7', '订单 B 应由补热完成的 B7 交付')
  assert(byOrder.C?.partId === 'B10' && byOrder.C.variance, '订单 C 应由 B10 原件+碳差额接受交付')
  assert(byOrder.D?.partId === 'B11', '订单 D 应由 B11 交付')
  const aCert = summary.equivalenceCertificates.find(c => c.orderId === 'A')
  assert(aCert && aCert.substitutePart === 'B9', 'A 的等效合格证明存在且指向 B9')
  const a27 = summary.receipts.find(r => r.receipt === 'A27')
  assert(a27 && a27.part.partId === 'B8' && a27.part.curing.qualityReady, '收据 A27 仍可复核 B8 质量就绪')
  const energyIds = summary.energy.certificates.map(c => c.certId)
  assert(energyIds.some(id => id.startsWith('METER:z2c')), '更正电表 z2c 有证')
  assert(energyIds.some(id => id.startsWith('AIR:s6:Z1')), 's6->Z1 风门路由有证')
  const wr = Object.fromEntries(summary.electricWindow.orderResults.map(r => [r.orderId, r]))
  assert(wr.E?.fits === true, '剩余 Z2 窗口应够订单 E/B12')
  assert(wr.F?.fits === true, '剩余 Z2 窗口应够订单 F/B13')
  assert(wr.G?.status === 'protected-late' || wr.G?.fits === false, '晚到车体 G 交期不足应被判不可接/承诺超时')
  return true
}
