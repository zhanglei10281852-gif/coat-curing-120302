// 能源来源取证与碳核算。
// 电表 interval 是计量证据（保留补报/重送与 replaces 更正链，核算以链尾为准）；
// 回收热风没有电量表，依据 air 设备的指令/风门到位记录 + 站点功率/排放因子区间，
// 按“到位延迟区间 -> 热风可用区间”和分钟网格在场份额估算，证据等级标为 routing-derived。
import { R, rAdd, rMul, rScale, round2 } from './range.mjs'
import { allocateRecoveryMinutes } from './timeline.mjs'

export const DEFAULT_ELECTRIC_FACTOR = R(0.35, 0.45)
export const DEFAULT_RECOVERY_KW = R(21, 28)
export const DEFAULT_RECOVERY_FACTOR = R(0.04, 0.07)

function pair(v, fallback) {
  return Array.isArray(v) && v.length === 2 ? R(v[0], v[1]) : fallback
}

// 解析电表区间与更正链
export function buildElectricLedger(records) {
  const elec = records.filter(r => r.device === 'electric' && r.type === 'interval')
  const byId = new Map()
  const parsed = elec.map((r, idx) => {
    const p = r.payload
    const id = p.id ?? `elec-${r.seq}`
    const rec = {
      id,
      seq: r.seq,
      receivedAt: r.receivedAt,
      obsFrom: p.from ?? r.interval?.from,
      obsTo: p.to ?? r.interval?.to,
      from: p.from,
      to: p.to,
      zone: p.zone ?? null,
      material: p.material ?? null,
      state: p.state ?? null,
      replaces: p.replaces ?? null,
      kwhRange: pair(p.kWh, R(0, 0)),
      rawPayload: p,
      authoritative: true,
      supersededBy: null,
      chainHead: id,
    }
    byId.set(id, rec)
    return rec
  })
  for (const rec of parsed) {
    if (rec.replaces && byId.has(rec.replaces)) {
      const old = byId.get(rec.replaces)
      old.authoritative = false
      old.supersededBy = rec.id
      // 链尾继承：若新记录本身又是某条更正的对象，稍后再覆盖
      rec.chainHead = old.chainHead
    }
  }
  // 若一条记录引用的旧记录又被别的记录替换……本资料为单层链；通用地把被引用链的根标记
  for (const rec of parsed) {
    let cur = rec
    const seen = new Set()
    while (cur.replaces && byId.has(cur.replaces) && !seen.has(cur.id)) {
      seen.add(cur.id)
      cur = byId.get(cur.replaces)
      cur.authoritative = false
      if (cur.supersededBy == null) cur.supersededBy = rec.id
    }
  }
  return parsed.sort((a, b) => a.from - b.from || a.seq - b.seq)
}

// 汇总每个工件的能源/碳足迹与来源证书
export function buildEnergyLedger({ records, site, routing, occupancy }) {
  const electricRecords = buildElectricLedger(records)
  const elecFactor = pair(site?.sources?.electric?.factor, DEFAULT_ELECTRIC_FACTOR)
  const recKw = pair(site?.sources?.recovery?.kw, DEFAULT_RECOVERY_KW)
  const recFactor = pair(site?.sources?.recovery?.factor, DEFAULT_RECOVERY_FACTOR)

  const partEnergy = new Map()
  const ensure = (part) => {
    if (!partEnergy.has(part)) {
      partEnergy.set(part, {
        part,
        electric: [],
        recovery: [],
        electricKwh: R(0, 0),
        recoveryKwh: R(0, 0),
        totalKwh: R(0, 0),
        electricCo2: R(0, 0),
        recoveryCo2: R(0, 0),
        totalCo2: R(0, 0),
        evidenceGaps: [],
      })
    }
    return partEnergy.get(part)
  }

  const certificates = []

  // 电表：按 material 直接归属（并用在位区间核对 zone 对应）
  for (const e of electricRecords) {
    const co2 = rMul(e.kwhRange, elecFactor)
    const cert = {
      certId: `METER:${e.id}`,
      source: 'electric',
      evidenceLevel: 'metered',
      metered: true,
      status: e.authoritative ? 'certified' : 'superseded',
      id: e.id,
      seq: e.seq,
      receivedAt: e.receivedAt,
      window: { from: e.from, to: e.to },
      zone: e.zone,
      part: e.material,
      state: e.state,
      kwhRange: e.kwhRange,
      factorRange: elecFactor,
      co2KgRange: co2,
      replaces: e.replaces,
      supersededBy: e.supersededBy,
      note: e.authoritative
        ? (e.replaces ? `电表更正记录，替代 ${e.replaces}；原始读数保留在事件链中` : '电表区间计量记录，可直接作为能源来源证据')
        : `已被 ${e.supersededBy} 更正替代，仅作补报/重送留痕`,
    }
    certificates.push(cert)
    if (e.material && e.authoritative) {
      const pe = ensure(e.material)
      pe.electric.push(cert)
      pe.electricKwh = rAdd(pe.electricKwh, e.kwhRange)
      pe.electricCo2 = rAdd(pe.electricCo2, co2)
    }
  }

  // 回收热风：路由段 -> 分钟份额 -> 电量/碳区间
  for (const seg of routing.segments) {
    const minutesByPart = allocateRecoveryMinutes(seg, occupancy)
    const allocations = []
    for (const [part, minRange] of minutesByPart) {
      const kwh = R(minRange[0] * recKw[0] / 60, minRange[1] * recKw[1] / 60)
      const co2 = rMul(kwh, recFactor)
      const pe = ensure(part)
      const alloc = {
        part,
        minutesRange: minRange,
        kwhRange: kwh,
        co2KgRange: co2,
        segmentCmd: seg.cmd,
        zone: seg.targetZone,
        window: { from: seg.positionAt, to: seg.cutAt },
        availableRange: seg.availableRange,
      }
      allocations.push(alloc)
      pe.recovery.push(alloc)
      pe.recoveryKwh = rAdd(pe.recoveryKwh, kwh)
      pe.recoveryCo2 = rAdd(pe.recoveryCo2, co2)
    }
    certificates.push({
      certId: `AIR:${seg.cmd}:${seg.targetZone}`,
      source: 'recovery',
      evidenceLevel: 'damper-routing-derived',
      metered: false,
      status: 'certified',
      cmd: seg.cmd,
      zone: seg.targetZone,
      positionEvidence: seg.positionEvidence,
      positionAt: seg.positionAt,
      transitionAt: seg.transitionAt,
      delayRange: seg.delayRange,
      availableRange: seg.availableRange,
      routeWindow: { from: seg.positionAt, to: seg.cutAt },
      kwRange: recKw,
      factorRange: recFactor,
      allocatedParts: allocations.map(a => a.part),
      allocations,
      note: `风门${seg.positionEvidence === 'position' ? '到位' : '指令生效'}记录可证回收热路由；到位后 ${seg.delayRange[0]}-${seg.delayRange[1]} 分钟热风可用；电量按功率区间与同区在场工件等份额估算，无独立电表`,
    })
  }

  for (const pe of partEnergy.values()) {
    pe.totalKwh = rAdd(pe.electricKwh, pe.recoveryKwh)
    pe.totalCo2 = rAdd(pe.electricCo2, pe.recoveryCo2)
    pe.totalCo2Central = round2((pe.totalCo2[0] + pe.totalCo2[1]) / 2)
    pe.totalKwhCentral = round2((pe.totalKwh[0] + pe.totalKwh[1]) / 2)
  }

  // 来源级取证摘要
  const sourceSummary = {
    electric: {
      source: 'electric',
      certified: certificates.some(c => c.source === 'electric' && c.status === 'certified'),
      metered: true,
      authoritativeRecords: electricRecords.filter(e => e.authoritative).length,
      supersededRecords: electricRecords.filter(e => !e.authoritative).length,
      totalKwhRange: electricRecords.filter(e => e.authoritative)
        .reduce((acc, e) => rAdd(acc, e.kwhRange), R(0, 0)),
      factorRange: elecFactor,
      evidence: '电表 interval 事件 + replaces 更正链',
    },
    recovery: {
      source: 'recovery',
      certified: routing.segments.length > 0,
      metered: false,
      routingSegments: routing.segments.length,
      kwRange: recKw,
      factorRange: recFactor,
      evidence: 'air applied/position 风门记录 + 温区延迟区间 + 工件在位对应',
    },
  }

  return {
    electricRecords,
    certificates,
    partEnergy: Object.fromEntries(partEnergy),
    sourceSummary,
    factors: { electric: elecFactor, recovery: recFactor, recoveryKw: recKw },
  }
}

// 订单碳合规判定：返回三态 + 差额
export function assessCarbon(order, partEnergy) {
  const pe = partEnergy?.[order.item]
  const cap = order.maxKgCO2
  if (cap == null) return { cap: null, status: 'no-cap', range: pe?.totalCo2 ?? null }
  if (!pe) {
    return { cap, status: 'no-energy-evidence', range: R(0, 0), central: 0, gapCentral: null, gapConservative: null }
  }
  const [lo, hi] = pe.totalCo2
  const central = (lo + hi) / 2
  let status
  if (hi <= cap) status = 'within'            // 保守上限都不超标
  else if (lo > cap) status = 'over'          // 乐观下限都超标
  else status = 'uncertain'                   // 区间跨越上限
  return {
    cap,
    status,
    range: pe.totalCo2,
    central: round2(central),
    withinBestCase: lo <= cap,
    withinWorstCase: hi <= cap,
    gapCentral: round2(Math.max(0, central - cap)),
    gapConservative: round2(Math.max(0, hi - cap)),
    marginBest: round2(cap - lo),
    marginWorst: round2(cap - hi),
  }
}
