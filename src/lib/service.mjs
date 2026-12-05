// CuringService：本地生产与交货项目的应用核心。
// 一个项目 = 现场资料 site + 可选排产参数 plan + 设备来件事件流（原样追加）+
// 新件/新单登记 + 工程动作 + 电炉预留 + 终检交货决定（原件 / 等效替代 / 接受差额）。
// 所有物理结论都由 reconcile() 从事件流重新取证得到；业务决定单独留痕，不污染证据。

import { loadInputs } from '../../inspect-inputs.mjs'
import { normalizeEvents, buildRouting, buildOccupancy } from './timeline.mjs'
import { analyzeCuring } from './cure.mjs'
import { buildEnergyLedger, assessCarbon } from './energy.mjs'
import {
  processConfig, bodyPromiseReservation, planElectricWindow, estimateDemand,
} from './capacity.mjs'
import { round2 } from './range.mjs'

let uid = 0
function newId(prefix) {
  uid += 1
  return `${prefix}-${Date.now().toString(36)}-${uid}`
}

export class CuringService {
  constructor({ site, events = [], plan = {}, clock = null } = {}) {
    if (!site) throw new Error('CuringService 需要 site 资料')
    this.site = site
    this.plan = plan ?? {}
    this.cfg = processConfig(site, this.plan)
    this.events = [...events]
    this.extraLoads = {}
    this.extraOrders = {}
    this.actions = []
    this.reservations = []
    this.deliveries = []
    this.equivalenceCertificates = []
    this.variances = []
    this.clock = clock ?? this._clockFromEvents()
    this.reconcile()
  }

  static async fromDirectory(directory, { plan = null } = {}) {
    const { site, events } = await loadInputs(directory)
    let planData = plan
    if (!planData) {
      try {
        const { readFile } = await import('node:fs/promises')
        const { resolve } = await import('node:path')
        planData = JSON.parse(new TextDecoder('utf-8', { fatal: true })
          .decode(await readFile(resolve(directory, 'plan.json'))))
      } catch {
        planData = {}
      }
    }
    return new CuringService({ site, events, plan: planData })
  }

  // 合并新登记的件/单后的有效现场资料（不改动原始 site 对象）
  // 注意：inputs/site.json 的 orders 以键为订单号、值内不含 id，这里统一注入 id。
  get effectiveSite() {
    const orders = {}
    for (const [id, o] of Object.entries({ ...this.site.orders, ...this.extraOrders })) {
      orders[id] = { id, ...o }
    }
    return {
      ...this.site,
      loads: { ...this.site.loads, ...this.extraLoads },
      orders,
    }
  }

  _clockFromEvents() {
    let t = 0
    for (const e of this.events) {
      t = Math.max(t, e.receivedAt ?? 0)
      const p = e.payload ?? {}
      for (const k of ['at', 'readingAt', 'observedAt', 'sampleAt', 'from', 'to']) {
        if (Number.isFinite(p[k])) t = Math.max(t, p[k])
      }
    }
    return t
  }

  reconcile() {
    const records = normalizeEvents(this.events)
    const horizon = this.clock
    this.routing = buildRouting(records, this.effectiveSite, horizon)
    this.occupancy = buildOccupancy(records)
    this.cures = analyzeCuring(records, this.effectiveSite)
    this.cureByPart = Object.fromEntries(this.cures.map(c => [c.part, c]))
    this.energy = buildEnergyLedger({
      records, site: this.effectiveSite, routing: this.routing, occupancy: this.occupancy,
    })
    this.receipts = this._buildReceipts(records)
    this.clock = Math.max(this.clock, this._clockFromEvents())
    return this.snapshot()
  }

  _buildReceipts(records) {
    const receipts = new Map()
    for (const r of records) {
      if (r.device === 'dock' && r.type === 'loaded' && r.payload?.receipt) {
        receipts.set(r.payload.receipt, {
          receipt: r.payload.receipt,
          orderId: r.payload.order,
          partId: r.payload.part,
          at: r.payload.at ?? r.obsAt,
          receivedAt: r.receivedAt,
          seq: r.seq,
          source: 'dock/loaded',
          note: 'dock 设备装车观测（物理在途），不等于客户合同放行',
        })
      }
    }
    return [...receipts.values()].sort((a, b) => a.at - b.at)
  }

  // ---------- 事件与登记 ----------

  ingest(eventOrEvents) {
    const list = Array.isArray(eventOrEvents) ? eventOrEvents : [eventOrEvents]
    for (const e of list) {
      if (!e || typeof e.device !== 'string' || typeof e.type !== 'string') {
        throw new Error('设备事件必须包含 device 与 type')
      }
      this.events.push(e)
      const p = e.payload ?? {}
      for (const k of ['receivedAt']) if (Number.isFinite(e[k])) this.clock = Math.max(this.clock, e[k])
      for (const k of ['at', 'from', 'to']) if (Number.isFinite(p[k])) this.clock = Math.max(this.clock, p[k])
    }
    return this.reconcile()
  }

  addPart({ id, family, rack, note = '' }) {
    if (!id || !family) throw new Error('新件需要 id 与 family')
    if (!this.effectiveSite.families[family]) throw new Error(`未知工件族: ${family}`)
    if (this.effectiveSite.loads[id]) throw new Error(`工件已登记: ${id}`)
    this.extraLoads[id] = { family, rack: rack ?? null, note, registeredAt: this.clock }
    this.actions.push({ id: newId('ACT'), at: this.clock, kind: 'register-part', part: id, family, rack, note })
    this.reconcile()
    return this.effectiveSite.loads[id]
  }

  addOrder({ id, item, family, maxKgCO2 = null, due = null, substitute = [], note = '' }) {
    if (!id || !item || !family) throw new Error('新订单需要 id、item、family')
    if (!this.effectiveSite.families[family]) throw new Error(`未知工件族: ${family}`)
    if (this.effectiveSite.orders[id]) throw new Error(`订单已存在: ${id}`)
    if (this.effectiveSite.loads[item] && this.effectiveSite.loads[item].family !== family) {
      throw new Error(`订单 ${id} 的件 ${item} 族与订单族 ${family} 不一致`)
    }
    this.extraOrders[id] = { id, item, family, maxKgCO2, due, substitute, note, registeredAt: this.clock }
    this.actions.push({ id: newId('ACT'), at: this.clock, kind: 'register-order', order: id, item, family, due, maxKgCO2 })
    this.reconcile()
    return this.effectiveSite.orders[id]
  }

  // 工程动作留痕：补热 / 移位 / 复烘 / 改风门 / 合并班次
  recordAction(action) {
    const rec = { id: newId('ACT'), at: this.clock, ...action }
    this.actions.push(rec)
    if (Number.isFinite(rec.at)) this.clock = Math.max(this.clock, rec.at)
    return rec
  }

  addReservation(r) {
    const rec = { id: newId('RSV'), priority: 50, kind: 'planned', ...r }
    this.reservations.push(rec)
    return rec
  }

  // 为所有“已进入烘道的车体”锁定最低工艺能力份额（无论是否已有测温帧）；
  // 已合同放行的车体不再锁定。后来接到的小单不能占用该承诺。
  lockBodyPromises({ from = this.clock, includeDelivered = false } = {}) {
    const made = []
    for (const [part, load] of Object.entries(this.effectiveSite.loads)) {
      if (load?.family !== 'body') continue
      if (!includeDelivered && this.isPartDelivered(part)) continue
      const verdict = this.cureByPart[part]
      const occ = this.occupancy.find(o => o.part === part && o.zone) ?? this.occupancy.find(o => o.part === part)
      if (!occ) continue // 尚未有任何进入/测温证据，不算“已进入”
      const zone = verdict?.currentZone ?? occ.zone
      const family = this.effectiveSite.families[load.family]
      const enteredAt = occ.from ?? this.clock
      const exists = this.reservations.some(r => r.kind === 'protected-body' && r.part === part && r.cancelled !== true)
      if (exists) continue
      const r = bodyPromiseReservation({
        part, familyId: load.family, zone, family, enteredAt, now: from, site: this.effectiveSite, cfg: this.cfg,
      })
      this.reservations.push(r)
      made.push(r)
    }
    return made
  }

  isPartDelivered(partId) {
    return this.deliveries.some(d => d.partId === partId && d.status === 'released')
  }

  // ---------- 交货决策 ----------

  carbonForPart(order, partId) {
    return assessCarbon({ ...order, item: partId }, this.energy.partEnergy)
  }

  // 评估某个订单用某件交货的全部门槛；不产生业务记录
  evaluateCandidate(orderId, partId, { at = this.clock } = {}) {
    const order = this.effectiveSite.orders[orderId]
    if (!order) throw new Error(`未知订单: ${orderId}`)
    const verdict = this.cureByPart[partId] ?? null
    const load = this.effectiveSite.loads[partId] ?? null
    const carbon = this.carbonForPart(order, partId)
    const familyMatch = !!verdict && verdict.familyId === order.family
    const declaredSubstitute = (order.substitute ?? []).includes(partId)
    const quality = !!verdict?.qualityReady
    const carbonGate = carbon.status === 'within'
    const lateMin = order.due != null ? Math.max(0, Math.round(at - order.due)) : 0
    const gates = {
      registered: !!load,
      family: familyMatch || declaredSubstitute,
      familyBasis: familyMatch ? '同族' : (declaredSubstitute ? '订单声明替代件' : '不同族且未声明等效'),
      quality,
      carbon: carbonGate,
      carbonStatus: carbon.status,
      due: order.due == null ? null : at <= order.due,
      lateMin,
    }
    const blockers = []
    if (!load) blockers.push(`件 ${partId} 未在现场登记`)
    if (!familyMatch && !declaredSubstitute) blockers.push(`件族 ${verdict?.familyId ?? '?'} 与订单族 ${order.family} 不满足等效`)
    if (!quality) blockers.push(...(verdict?.blockers ?? [`件 ${partId} 未取得可证固化与终检 pass`]))
    if (!carbonGate) {
      blockers.push(carbon.status === 'over'
        ? `碳足迹保守下限已超上限 ${order.maxKgCO2}kg`
        : `碳足迹区间 ${JSON.stringify(carbon.range)} 跨越上限 ${order.maxKgCO2}kg，无法无条件证明达标`)
    }
    return { orderId, order, partId, at, verdict, carbon, gates, blockers, feasible: blockers.length === 0 }
  }

  // 独立交货决定。mode:
  //  original   交订单绑定件；碳区间跨越/超标时必须 acceptVariance 并记录差额
  //  substitute 交等效替代件；替代件必须同时满足同族质量与排放上限（README 硬性要求）
  deliver(orderId, {
    mode = 'original', partId = null, at = this.clock,
    receiptId = null, acceptVariance = false, varianceNote = '',
    certificateNote = '', operator = 'local-operator',
  } = {}) {
    const order = this.effectiveSite.orders[orderId]
    if (!order) throw new Error(`未知订单: ${orderId}`)
    const targetPart = partId ?? (mode === 'substitute' ? null : order.item)
    if (mode === 'substitute' && !partId) throw new Error('替代交货必须指定 substitutePart')

    const eval0 = this.evaluateCandidate(orderId, targetPart, { at })
    const record = {
      id: newId('DLV'),
      at,
      orderId,
      mode,
      orderItem: order.item,
      partId: targetPart,
      receiptId: receiptId ?? this.receipts.find(r => r.orderId === orderId && r.partId === targetPart)?.receipt ?? null,
      operator,
      status: 'released',
      gates: eval0.gates,
      carbon: eval0.carbon,
      variance: null,
      equivalenceCertificate: null,
      note: '',
    }
    this.clock = Math.max(this.clock, at)

    // 质量与同族是硬门槛，任何模式都不能绕过
    if (!eval0.gates.registered) throw new Error(`交货拒绝：件 ${targetPart} 未登记`)
    if (!eval0.gates.quality) {
      throw new Error(`交货拒绝：${targetPart} 固化/终检未完成 —— ${eval0.verdict?.blockers.join('；') ?? '无证据'}`)
    }
    if (!eval0.gates.family) {
      throw new Error(`交货拒绝：${targetPart} 与订单 ${orderId} 不同族且不在替代清单，无等效合格证明`)
    }

    if (mode === 'substitute') {
      // 替代件必须满足排放上限（保守口径）
      if (!eval0.gates.carbon) {
        throw new Error(`替代交货拒绝：替代件 ${targetPart} 不能证明满足订单 ${orderId} 排放上限 ${order.maxKgCO2}kg（${eval0.carbon.status}）`)
      }
      const cert = {
        id: newId('EQ'),
        issuedAt: at,
        orderId,
        originalItem: order.item,
        substitutePart: targetPart,
        family: eval0.verdict.familyId,
        basis: {
          cure: eval0.verdict.currentFit ? {
            fit: eval0.verdict.currentFit,
            curedAt: eval0.verdict.currentCuredAt,
            bestRunMin: eval0.verdict.currentBestRunMin,
            holdMin: eval0.verdict.requiredHoldMin,
          } : null,
          qcAt: eval0.verdict.qcAt,
          carbonKgRange: eval0.carbon.range,
          capKgCO2: order.maxKgCO2,
          worstCaseWithinCap: eval0.carbon.withinWorstCase,
        },
        note: certificateNote || '同族工艺、可证连续固化、终检 pass、保守碳足迹满足订单排放上限',
      }
      this.equivalenceCertificates.push(cert)
      record.equivalenceCertificate = cert.id
      record.note = `以等效合格件 ${targetPart} 替代原配件 ${order.item} 履行订单 ${orderId}`
    } else {
      // 原件交货：碳不达标只能走“接受差额”
      if (!eval0.gates.carbon) {
        if (!acceptVariance) {
          const err = new Error(
            `原件 ${targetPart} 的碳证据不能无条件满足订单 ${orderId} 上限 ${order.maxKgCO2}kg（状态 ${eval0.carbon.status}，区间 ${JSON.stringify(eval0.carbon.range)}）。` +
            '请选择 substitute 等效替代，或显式 acceptVariance 接受差额')
          err.code = 'CARBON_VARIANCE_REQUIRED'
          err.assessment = eval0.carbon
          throw err
        }
        const variance = {
          id: newId('VAR'),
          at,
          orderId,
          partId: targetPart,
          capKgCO2: order.maxKgCO2,
          carbonKgRange: eval0.carbon.range,
          centralKgCO2: eval0.carbon.central,
          gapCentralKg: eval0.carbon.gapCentral,
          gapConservativeKg: eval0.carbon.gapConservative,
          acceptedBy: operator,
          note: varianceNote || '客户/合同方接受按现有证据区间核算的排放差额，质量仍按通常要求验收',
        }
        this.variances.push(variance)
        record.variance = variance.id
        record.note = `原件 ${targetPart} 交货并登记碳差额接受（${variance.gapCentralKg}kg CO₂ 中枢差额）`
      } else {
        record.note = `原件 ${targetPart} 质量与碳上限均满足，合同放行`
      }
    }

    if (eval0.gates.lateMin > 0) record.note += `；较交期 ${order.due} 晚 ${eval0.gates.lateMin} 分钟`
    this.deliveries.push(record)
    this.actions.push({ id: newId('ACT'), at, kind: 'deliver', ...record })
    return record
  }

  // ---------- 查询 ----------

  // 订单看板：每笔订单的绑定件/替代件候选、门槛与建议
  orderBoard({ at = this.clock } = {}) {
    return Object.values(this.effectiveSite.orders).map(order => {
      const delivered = this.deliveries.find(d => d.orderId === order.id && d.status === 'released')
      const candidates = [order.item, ...(order.substitute ?? [])]
        .filter((v, i, a) => a.indexOf(v) === i)
        .map(partId => {
          const ev = this.evaluateCandidate(order.id, partId, { at })
          return {
            partId,
            isBound: partId === order.item,
            isDeclaredSubstitute: (order.substitute ?? []).includes(partId),
            qualityReady: ev.gates.quality,
            familyOk: ev.gates.family,
            carbonStatus: ev.carbon.status,
            carbonRange: ev.carbon.range,
            carbonCentral: ev.carbon.central,
            cap: order.maxKgCO2,
            feasibleAsOriginal: ev.feasible,
            substituteAllowed: ev.gates.quality && ev.gates.family && ev.gates.carbon,
            blockers: ev.blockers,
            verdict: ev.verdict ? {
              currentFit: ev.verdict.currentFit,
              cureComplete: ev.verdict.currentCureComplete,
              curedAt: ev.verdict.currentCuredAt,
              bestRunMin: ev.verdict.currentBestRunMin,
              requiredHoldMin: ev.verdict.requiredHoldMin,
              qcPass: ev.verdict.qcPass,
              qcAt: ev.verdict.qcAt,
            } : null,
          }
        })
      let recommendation = null
      if (delivered) recommendation = { kind: 'delivered', deliveryId: delivered.id, mode: delivered.mode, partId: delivered.partId }
      else {
        const bound = candidates.find(c => c.isBound)
        const cleanSub = candidates.find(c => c.isDeclaredSubstitute && c.substituteAllowed)
        if (bound?.feasibleAsOriginal) recommendation = { kind: 'deliver-original', partId: order.item }
        else if (bound && !bound.qualityReady) recommendation = { kind: 'rework-first', partId: order.item, blockers: bound?.blockers ?? bound.blockers }
        else if (cleanSub) recommendation = { kind: 'substitute', partId: cleanSub.partId }
        else if (bound && (bound.carbonStatus === 'over' || bound.carbonStatus === 'uncertain')) recommendation = { kind: 'variance-or-new-clean', partId: order.item, carbonStatus: bound.carbonStatus }
        else recommendation = { kind: 'wait-evidence' }
      }
      return {
        order,
        delivered: delivered ?? null,
        dueState: order.due == null ? null : (delivered
          ? (delivered.at <= order.due ? 'on-time' : `late-${Math.round(delivered.at - order.due)}`)
          : (at <= order.due ? 'on-time' : `late-${Math.round(at - order.due)}`)),
        candidates,
        recommendation,
      }
    })
  }

  deliveriesView() {
    return this.deliveries.map(d => ({
      ...d,
      receipt: d.receiptId ? this.traceReceipt(d.receiptId) : null,
      equivalenceCertificate: d.equivalenceCertificate
        ? this.equivalenceCertificates.find(c => c.id === d.equivalenceCertificate) : null,
      varianceRecord: d.variance ? this.variances.find(v => v.id === d.variance) : null,
    }))
  }

  // 按原收据复核质量与来源（A27 这类已随货原配件）
  traceReceipt(receiptId) {
    const dock = this.receipts.find(r => r.receipt === receiptId)
    const delivery = this.deliveries.find(d => d.receiptId === receiptId)
    if (!dock && !delivery) return null
    const partId = dock?.partId ?? delivery?.partId
    const verdict = this.cureByPart[partId] ?? null
    const pe = this.energy.partEnergy[partId] ?? null
    return {
      receipt: receiptId,
      dockRecord: dock ?? null,
      contractDelivery: delivery ? {
        id: delivery.id, orderId: delivery.orderId, mode: delivery.mode, at: delivery.at,
        partId: delivery.partId, status: delivery.status,
        equivalenceCertificate: delivery.equivalenceCertificate
          ? this.equivalenceCertificates.find(c => c.id === delivery.equivalenceCertificate) : null,
        variance: delivery.variance ? this.variances.find(v => v.id === delivery.variance) : null,
      } : null,
      part: {
        partId,
        registeredFamily: this.effectiveSite.loads[partId]?.family ?? null,
        rack: this.effectiveSite.loads[partId]?.rack ?? null,
        curing: verdict ? {
          familyId: verdict.familyId,
          currentFit: verdict.currentFit,
          currentCureComplete: verdict.currentCureComplete,
          currentCuredAt: verdict.currentCuredAt,
          bestRunMin: verdict.currentBestRunMin,
          requiredHoldMin: verdict.requiredHoldMin,
          fits: verdict.fits,
          qcPass: verdict.qcPass,
          qcAt: verdict.qcAt,
          qcRecords: verdict.allQc,
          qualityReady: verdict.qualityReady,
          blockers: verdict.blockers,
        } : null,
      },
      energyAndSource: pe ? {
        // 收据复核要看到完整更正链：含被替代的 z2b 等留痕记录
        electricEvidence: this.energy.certificates
          .filter(c => c.source === 'electric' && c.part === partId)
          .map(c => ({
            certId: c.certId, id: c.id, window: c.window, zone: c.zone, state: c.state,
            kwhRange: c.kwhRange, co2KgRange: c.co2KgRange, status: c.status,
            replaces: c.replaces, supersededBy: c.supersededBy, note: c.note,
          })),
        recoveryEvidence: pe.recovery.map(a => ({
          certId: `AIR:${a.segmentCmd}:${a.zone}`, zone: a.zone, window: a.window,
          availableRange: a.availableRange, minutesRange: a.minutesRange,
          kwhRange: a.kwhRange, co2KgRange: a.co2KgRange,
        })),
        totalKwhRange: pe.totalKwh,
        totalCo2KgRange: pe.totalCo2,
        totalCo2Central: pe.totalCo2Central,
      } : null,
      routing: this.routing.segments.map(s => ({
        cmd: s.cmd, zone: s.targetZone, positionAt: s.positionAt, positionEvidence: s.positionEvidence,
        delayRange: s.delayRange, availableRange: s.availableRange, routeWindow: { from: s.positionAt, to: s.cutAt },
      })),
    }
  }

  energyCertificatesView() {
    return {
      sources: this.energy.sourceSummary,
      certificates: this.energy.certificates.map(c => ({
        certId: c.certId, id: c.id ?? null, source: c.source, evidenceLevel: c.evidenceLevel, metered: c.metered,
        status: c.status, zone: c.zone, part: c.part ?? null, cmd: c.cmd ?? null,
        window: c.window ?? null, kwhRange: c.kwhRange ?? null, co2KgRange: c.co2KgRange ?? null,
        replaces: c.replaces ?? null, supersededBy: c.supersededBy ?? null, note: c.note,
        allocatedParts: c.allocatedParts ?? null,
        positionAt: c.positionAt ?? null, transitionAt: c.transitionAt ?? null,
        delayRange: c.delayRange ?? null, availableRange: c.availableRange ?? null,
        routeWindow: c.routeWindow ?? null,
      })),
    }
  }

  // 余下电炉窗口还够谁用：锁定车体承诺 -> 对待接订单需求做分钟网格装箱
  electricWindow({ from = this.clock, to = this.clock + this.cfg.horizonMin, demandMode = 'auto' } = {}) {
    this.lockBodyPromises({ from })
    const board = this.orderBoard({ at: this.clock })
    const demands = []
    const demandOrders = []
    for (const row of board) {
      if (row.delivered) continue
      const order = row.order
      // 找到该订单当前最可能生产的件：绑定件优先；若绑定件已质量就绪但碳不可行且有合格替代，替代由交货流程处理，
      // 容量规划只针对“尚未取得固化”的件
      const candidatePart = order.item
      const verdict = this.cureByPart[candidatePart]
      const load = this.effectiveSite.loads[candidatePart]
      if (!load) continue
      // 已固化的件工艺窗口已结束，只剩交货/碳决策，不占未来电炉窗口
      if (verdict?.currentCureComplete) continue
      // 已有预留块（如已进入车体的承诺份额）覆盖的件不重复提需求
      if (this.reservations.some(r => r.part === candidatePart && r.cancelled !== true)) continue
      const zone = verdict?.currentZone ?? this.occupancy.find(o => o.part === candidatePart)?.zone
      if (!zone) continue
      const recoveryHere = this.routing.routeAt(this.clock)?.zone === zone
      const mode = recoveryHere ? 'backup' : 'full'
      const d = estimateDemand({
        id: `demand:${order.id}:${candidatePart}`,
        part: candidatePart, orderId: order.id, zone,
        familyId: load.family, family: this.effectiveSite.families[load.family],
        verdict, cfg: this.cfg, mode: demandMode === 'auto' ? mode : demandMode,
        earliestFrom: this.clock,
        deadline: order.due != null ? Math.min(order.due, to) : to,
        priority: load.family === 'body' ? 90 : 10,
      })
      demands.push(d)
      demandOrders.push({ orderId: order.id, partId: candidatePart, family: load.family, due: order.due })
    }
    const plan = planElectricWindow(this.effectiveSite, { from, to, reservations: this.reservations, demands })
    // 对所有未放行订单给出窗口结论：装箱分配 / 装箱失败 / 已被车体承诺锁定（并核对交期）
    const orderResults = board.filter(r => !r.delivered).map(row => {
      const order = row.order
      const partId = order.item
      const verdict = this.cureByPart[partId]
      const alloc = plan.allocations.find(a => a.orderId === order.id)
      const unmet = plan.unmet.find(u => u.orderId === order.id)
      const promise = this.reservations
        .filter(r => r.kind === 'protected-body' && r.part === partId && r.cancelled !== true)
        .sort((a, b) => b.from - a.from)[0]
      if (verdict?.currentCureComplete) {
        return { orderId: order.id, partId, family: order.family, status: 'cured-pending-delivery', fits: true,
          detail: `绑定件已取得可证固化与 QC 基础，不再占用未来电炉窗口；交货走原件/替代/差额决定` }
      }
      if (alloc) {
        return { orderId: order.id, partId, family: order.family, status: 'allocated', fits: true,
          detail: `剩余窗口可放 t[${alloc.start},${alloc.end}] @${alloc.kw}kW ≈${alloc.kwh}kWh`, allocation: alloc }
      }
      if (unmet) {
        return { orderId: order.id, partId, family: order.family, status: 'unmet', fits: false, reasons: unmet.reasons }
      }
      if (promise) {
        const due = order.due
        const onTime = due == null ? true : promise.to <= due
        return {
          orderId: order.id, partId, family: order.family,
          status: onTime ? 'protected-locked' : 'protected-late', fits: onTime,
          promise: { from: promise.from, to: promise.to, kw: promise.kw, minutes: promise.minutes }, due,
          detail: onTime
            ? `已进入车体承诺块 t[${promise.from},${promise.to}] @${promise.kw}kW，不被小单挤占且先于交期 t=${due}`
            : `车体最低工艺承诺完成 t=${promise.to} 晚于交期 t=${due}（差 ${promise.to - due} 分钟），按现交期不应接`,
        }
      }
      return { orderId: order.id, partId, family: order.family, status: 'no-evidence', fits: null, detail: '缺少在位/温区证据，无法评估窗口' }
    })
    return {
      from, to,
      clock: this.clock,
      cfg: this.cfg,
      protectedReservations: this.reservations.filter(r => r.kind === 'protected-body'),
      plannedReservations: this.reservations.filter(r => r.kind !== 'protected-body'),
      demands: demandOrders.map((d, i) => ({ ...d, ...demands[i] })),
      orderResults,
      ...plan,
      verdictByOrder: Object.fromEntries([
        ...plan.allocations.map(a => [a.orderId, { fits: true, allocationId: a.id, start: a.start, end: a.end, kwh: a.kwh }]),
        ...plan.unmet.map(u => [u.orderId, { fits: false, reasons: u.reasons }]),
      ]),
    }
  }

  // 最终三问的总报告数据
  summary({ windowTo = null } = {}) {
    const window = this.electricWindow(windowTo ? { to: windowTo } : {})
    return {
      clock: this.clock,
      deliveries: this.deliveriesView(),
      receipts: this.receipts.map(r => this.traceReceipt(r.receipt)),
      energy: this.energyCertificatesView(),
      electricWindow: window,
      board: this.orderBoard(),
      parts: this.cures.map(c => ({
        part: c.part, family: c.familyId, currentFit: c.currentFit, zone: c.currentZone,
        cureComplete: c.currentCureComplete, curedAt: c.currentCuredAt,
        bestRunMin: c.currentBestRunMin, requiredHoldMin: c.requiredHoldMin,
        qcPass: c.qcPass, qcAt: c.qcAt, qualityReady: c.qualityReady, blockers: c.blockers,
      })),
      actions: this.actions,
      equivalenceCertificates: this.equivalenceCertificates,
      variances: this.variances,
    }
  }

  snapshot() {
    return {
      clock: this.clock,
      parts: this.cures.map(c => ({ part: c.part, qualityReady: c.qualityReady, blockers: c.blockers })),
      energyCertCount: this.energy.certificates.length,
      deliveries: this.deliveries.length,
    }
  }

  exportState() {
    return {
      format: 'coat-curing-project/1',
      site: this.site,
      plan: this.plan,
      events: this.events,
      extraLoads: this.extraLoads,
      extraOrders: this.extraOrders,
      actions: this.actions,
      reservations: this.reservations,
      deliveries: this.deliveries,
      equivalenceCertificates: this.equivalenceCertificates,
      variances: this.variances,
      clock: this.clock,
    }
  }

  static fromState(state) {
    const svc = new CuringService({ site: state.site, events: state.events ?? [], plan: state.plan ?? {}, clock: state.clock })
    svc.extraLoads = state.extraLoads ?? {}
    svc.extraOrders = state.extraOrders ?? {}
    svc.actions = state.actions ?? []
    svc.reservations = state.reservations ?? []
    svc.deliveries = state.deliveries ?? []
    svc.equivalenceCertificates = state.equivalenceCertificates ?? []
    svc.variances = state.variances ?? []
    svc.reconcile()
    return svc
  }

  async save(file) {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(file, JSON.stringify(this.exportState(), null, 2), 'utf8')
  }

  static async load(file) {
    const { readFile } = await import('node:fs/promises')
    const state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readFile(file)))
    return CuringService.fromState(state)
  }
}

export { round2 }
