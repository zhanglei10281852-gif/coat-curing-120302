// 电炉共享窗口能力规划。
// 约束：电炉总功率 sources.electric.totalKw；各温区电炉上限 zones[z].limitsKw。
// 规则：已经进入烘道的车体，其一段工艺最低能力先作为 protected-body 预留锁定，
// 后来的小单只能使用扣除预留后的剩余窗口，不能占用车体承诺份额。

import { R, round2 } from './range.mjs'

export const DEFAULT_PROCESS_KW = { body: 16, thin: 7 }
export const DEFAULT_BACKUP_KW = { body: 7, thin: 3 }
export const DEFAULT_BODY_PROMISE_KW = 20

export function processConfig(site, plan = {}) {
  return {
    processKw: { ...DEFAULT_PROCESS_KW, ...(plan.processKw ?? site?.process?.electricKw ?? {}) },
    backupKw: { ...DEFAULT_BACKUP_KW, ...(plan.backupKw ?? {}) },
    bodyPromiseKw: plan.bodyPromiseKw ?? site?.process?.bodyPromiseKw ?? DEFAULT_BODY_PROMISE_KW,
    inletC: plan.inletC ?? 30,
    horizonMin: plan.horizonMin ?? 120,
  }
}

function zoneLimit(site, zone) {
  return site?.zones?.[zone]?.limitsKw ?? Infinity
}
function totalLimit(site) {
  return site?.sources?.electric?.totalKw ?? Infinity
}

// 为已进入的车体生成“最低工艺能力”预留块（连续 holdMin 分钟 + 升温余量，按承诺功率）
export function bodyPromiseReservation({ part, familyId, zone, family, enteredAt, now, site, cfg, id }) {
  const holdMin = family?.holdMin ?? 0
  const rampMin = family ? Math.ceil(Math.max(0, (family.loC - cfg.inletC) / family.maxRampCPerMin)) : 0
  const minutes = holdMin + rampMin
  const kw = Math.min(cfg.bodyPromiseKw, zoneLimit(site, zone), totalLimit(site))
  const from = Math.max(enteredAt ?? now, now)
  return {
    id: id ?? `promise:${part}`,
    kind: 'protected-body',
    priority: 100,
    part,
    familyId: familyId ?? null,
    zone,
    from,
    to: from + minutes,
    minutes,
    kw: round2(kw),
    label: `已进入车体 ${part}（族 ${familyId ?? '?'}）的最低固化能力：连续保持 ${holdMin}min + 升温 ${rampMin}min`,
  }
}

// 分钟网格装箱：reservations 为已锁定块；demands 为待分配需求。
// 需求按 priority 降序、deadline 升序排列，寻找最早可放置的连续分钟块。
export function planElectricWindow(site, { from, to, reservations = [], demands = [] }) {
  const Z = new Set()
  for (const r of reservations) Z.add(r.zone)
  for (const d of demands) Z.add(d.zone)
  const zones = [...Z]
  const horizon = Math.max(0, to - from)
  const busy = Object.fromEntries(zones.map(z => [z, new Array(horizon).fill(0)]))

  const addBlock = (block) => {
    const bs = Math.max(block.from, from)
    const be = Math.min(block.to, to)
    for (let t = bs - from; t < be - from; t++) {
      if (t >= 0 && t < horizon) busy[block.zone][t] += block.kw
    }
  }
  for (const r of reservations) addBlock(r)

  const minuteFeasible = (zone, t, kw) => {
    const idx = t - from
    if (idx < 0 || idx >= horizon) return false
    if (busy[zone][idx] + kw > zoneLimit(site, zone) + 1e-9) return false
    let globalUsed = 0
    for (const z of zones) globalUsed += busy[z][idx]
    if (globalUsed + kw > totalLimit(site) + 1e-9) return false
    return true
  }

  const sorted = [...demands].sort((a, b) =>
    (b.priority ?? 0) - (a.priority ?? 0) ||
    (a.deadline ?? Infinity) - (b.deadline ?? Infinity) ||
    (a.earliestFrom ?? from) - (b.earliestFrom ?? from) ||
    String(a.id).localeCompare(String(b.id)))

  const allocations = []
  const unmet = []
  for (const d of sorted) {
    const minutes = d.minutes
    const kw = d.kw
    const earliest = Math.max(from, d.earliestFrom ?? from)
    const deadline = d.deadline ?? to
    let placed = null
    for (let start = earliest; start + minutes <= Math.min(to, deadline); start++) {
      let ok = true
      for (let t = start; t < start + minutes; t++) {
        if (!minuteFeasible(d.zone, t, kw)) { ok = false; break }
      }
      if (ok) { placed = { ...d, start, end: start + minutes, from: start, to: start + minutes }; break }
    }
    if (placed) {
      addBlock(placed)
      allocations.push({ ...placed, kwh: round2(placed.kw * placed.minutes / 60) })
    } else {
      // 诊断阻塞原因
      const reasons = []
      if (d.zone && zoneLimit(site, d.zone) < kw) reasons.push(`温区 ${d.zone} 上限 ${zoneLimit(site, d.zone)}kW < 需求 ${kw}kW`)
      let capBlocked = false, globalBlocked = false
      for (let t = earliest; t < Math.min(to, deadline); t++) {
        if (!minuteFeasible(d.zone, t, kw)) {
          const idx = t - from
          if (busy[d.zone] && busy[d.zone][idx] + kw > zoneLimit(site, d.zone) + 1e-9) capBlocked = true
          let gu = 0
          for (const z of zones) gu += busy[z][idx] ?? 0
          if (gu + kw > totalLimit(site) + 1e-9) globalBlocked = true
        }
      }
      if (capBlocked) reasons.push(`温区 ${d.zone} 窗口被预留/在制占用，无连续 ${minutes} 分钟 @${kw}kW`)
      if (globalBlocked) reasons.push(`电炉总功率 ${totalLimit(site)}kW 被车体承诺等占用`)
      if (deadline - earliest < minutes) reasons.push(`距交期仅 ${deadline - earliest} 分钟，不足工艺 ${minutes} 分钟`)
      unmet.push({ ...d, reasons: reasons.length ? reasons : ['窗口内无法放置'] })
    }
  }

  // 预算口径（kWh）：容量上限 - 与窗口相交的已锁定预留
  const clipMinutes = (r) => Math.max(0, Math.min(r.to, to) - Math.max(r.from, from))
  const zoneBudget = {}
  for (const z of zones) {
    const capKwh = zoneLimit(site, z) * horizon / 60
    const reservedKwh = reservations.filter(r => r.zone === z).reduce((s, r) => s + r.kw * clipMinutes(r) / 60, 0)
    zoneBudget[z] = { capKwh: round2(capKwh), reservedKwh: round2(reservedKwh), remainingKwh: round2(Math.max(0, capKwh - reservedKwh)) }
  }
  const globalCapKwh = totalLimit(site) * horizon / 60
  const globalReservedKwh = reservations.reduce((s, r) => s + r.kw * clipMinutes(r) / 60, 0)

  return {
    from, to, horizonMin: horizon,
    constraints: { totalKw: totalLimit(site), zoneLimitsKw: Object.fromEntries(Object.entries(site?.zones ?? {}).map(([z, v]) => [z, v.limitsKw])) },
    reservations,
    allocations,
    unmet,
    zoneBudget,
    globalBudget: { capKwh: round2(globalCapKwh), reservedKwh: round2(globalReservedKwh), remainingKwh: round2(Math.max(0, globalCapKwh - globalReservedKwh)) },
  }
}

// 为一个待生产/待补救工件估算电炉需求（分钟 + 功率 + 电量区间）
export function estimateDemand({ id, part, orderId, zone, familyId, family, verdict, cfg, mode = 'full', earliestFrom, deadline, priority }) {
  const holdMin = family?.holdMin ?? 0
  const loC = family?.loC ?? 0
  const maxRamp = family?.maxRampCPerMin ?? 5
  const famKey = familyId ?? 'thin'
  let minutes = holdMin
  let kw = cfg.processKw[famKey] ?? cfg.processKw.thin
  let modeNote = '完整固化工艺'
  if (mode === 'backup') {
    kw = cfg.backupKw[famKey] ?? cfg.backupKw.thin
    modeNote = '回收热在位，电炉仅补热/保温'
  } else if (mode === 'remaining') {
    const best = verdict?.currentBestRunMin ?? 0
    minutes = Math.max(0, holdMin - best)
    modeNote = `接续现有证据，尚需连续保持 ${minutes} 分钟`
  }
  const rampMin = verdict?.currentCuredAt ? 0 : Math.ceil(Math.max(0, loC - cfg.inletC) / maxRamp)
  if (mode === 'full') minutes += rampMin
  const kwh = round2(kw * minutes / 60)
  return {
    id, part, orderId, zone, familyId: famKey, minutes, kw: round2(kw), kwhRange: R(kwh * 0.9, kwh * 1.1),
    earliestFrom, deadline, priority: priority ?? 0, mode, note: modeNote,
  }
}
