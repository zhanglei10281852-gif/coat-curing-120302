// 设备来件的时间轴归一化、风门路由重建与工件在位区间。
// 物理重建一律使用 payload 内的观测时间；receivedAt 只用于“何时知道”和补报排序。
import { R, dur, overlapMin } from './range.mjs'

export function payloadTime(p) {
  if (!p || typeof p !== 'object') return null
  for (const key of ['at', 'readingAt', 'observedAt', 'sampleAt']) {
    if (Number.isFinite(p[key])) return p[key]
  }
  if (Number.isFinite(p.from)) return p.from
  return null
}

// 给原始事件补上归一化观测时间与序号；不修改原对象（原样保留补报与重送）。
export function normalizeEvents(events) {
  return events.map((event, seq) => {
    const p = event.payload ?? {}
    const obsAt = payloadTime(p)
    const interval = Number.isFinite(p.from) && Number.isFinite(p.to)
      ? { from: p.from, to: p.to }
      : (Number.isFinite(p.at) ? { from: p.at, to: p.at } : null)
    return {
      seq,
      receivedAt: event.receivedAt,
      device: event.device,
      type: event.type,
      obsAt,
      interval,
      payload: p,
      raw: event,
    }
  })
}

export function sortByObs(records) {
  return [...records].sort((a, b) =>
    (a.obsAt ?? Infinity) - (b.obsAt ?? Infinity) ||
    a.receivedAt - b.receivedAt || a.seq - b.seq)
}

const ZONE_LIKE = /^Z\d+$/

// 重建回收热风风门路由。返回段（segment）列表与任意时刻的风门位置。
// 段的时间均为分钟：
//   positionAt        风门到位（position 事件的观测时间；applied 无位置反馈时以指令生效时间代用并标注证据）
//   transitionAt      风门开始移动到过渡位的时间（position.zone==='transition'）
//   delayRange        该温区“到位 -> 热风可用”的延迟区间（site.zones[zone].damperDelayMin）
//   availableRange    热风实际可用的不确定区间 = positionAt + delayRange
//   cutAt             该路由被下一次改向截断的时间（开始过渡即失去旧区送风），末段为 horizon
export function buildRouting(records, site, horizon) {
  const H = Number.isFinite(horizon) ? horizon : 10 ** 9
  const air = sortByObs(records.filter(r => r.device === 'air' && r.payload?.source === 'recovery'))
  const segments = []
  let pendingMove = null // { cmd, transitionAt }

  const delayOf = (zone) => {
    const d = site?.zones?.[zone]?.damperDelayMin
    return isRangePair(d) ? R(d[0], d[1]) : R(0, 0)
  }

  const closeLast = (cutAt) => {
    const last = segments[segments.length - 1]
    if (last && last.cutAt == null) last.cutAt = cutAt
  }

  for (const r of air) {
    const p = r.payload
    const t = r.obsAt
    if (r.type === 'applied') {
      const zone = p.zone
      if (typeof zone === 'string' && ZONE_LIKE.test(zone)) {
        closeLast(t)
        segments.push({
          source: 'recovery',
          cmd: p.cmd,
          targetZone: zone,
          commandedAt: t,
          transitionAt: pendingMove && pendingMove.cmd === p.cmd ? pendingMove.transitionAt : null,
          positionAt: t,
          positionEvidence: 'applied',
          delayRange: delayOf(zone),
          availableRange: R(t + delayOf(zone)[0], t + delayOf(zone)[1]),
          cutAt: null,
          events: [r.seq],
        })
        pendingMove = null
      }
    } else if (r.type === 'position') {
      const zone = p.zone
      if (zone === 'transition') {
        pendingMove = { cmd: p.cmd, transitionAt: t }
        closeLast(t) // 风门离开旧温区，旧区回收送风在此时截断
      } else if (typeof zone === 'string' && ZONE_LIKE.test(zone)) {
        let seg = segments.find(s => s.cmd === p.cmd && s.targetZone === zone && s.cutAt == null)
        if (!seg) {
          closeLast(t)
          seg = {
            source: 'recovery',
            cmd: p.cmd,
            targetZone: zone,
            commandedAt: pendingMove && pendingMove.cmd === p.cmd ? pendingMove.transitionAt : t,
            transitionAt: pendingMove && pendingMove.cmd === p.cmd ? pendingMove.transitionAt : null,
            positionAt: t,
            positionEvidence: 'position',
            delayRange: delayOf(zone),
            availableRange: R(t + delayOf(zone)[0], t + delayOf(zone)[1]),
            cutAt: null,
            events: [],
          }
          segments.push(seg)
        } else {
          seg.positionAt = t
          seg.positionEvidence = 'position'
          seg.delayRange = delayOf(zone)
          seg.availableRange = R(t + seg.delayRange[0], t + seg.delayRange[1])
        }
        seg.events.push(r.seq)
        pendingMove = null
      }
    }
  }
  for (const s of segments) {
    if (s.cutAt == null) {
      s.cutAt = H
      s.openEnded = true // 末段在分析时钟之后仍持续，H 只是取证上界
    }
  }

  const routeAt = (t) => {
    for (const s of segments) {
      const active = s.openEnded ? t >= s.positionAt : (t >= s.positionAt && t < s.cutAt)
      if (active) return { zone: s.targetZone, cmd: s.cmd, segment: s }
    }
    return null
  }

  return { segments, routeAt, airRecords: air }
}

function isRangePair(v) {
  return Array.isArray(v) && v.length === 2 && Number.isFinite(v[0]) && Number.isFinite(v[1])
}

// 工件在位区间（按 件/装载代次 fit）。
// 来源：enter（登记进入，区间开放）、transfer（挪架/换 fit，旧代次在挪架时刻闭合）、
// temperature 帧（实测对应；只记录 markerRanges，不把登记中的开放区间截断到帧末）、
// dock loaded（已到 dock 装车，作为离开烘道的上界）。
// 没有任何 enter/transfer 登记、仅由测温帧出现的 fit 标记 inferred，区间取帧范围。
export function buildOccupancy(records) {
  const occ = new Map() // key part|fit -> segment
  const key = (part, fit) => `${part}#${fit}`
  const get = (part, fit, zone) => {
    const k = key(part, fit)
    if (!occ.has(k)) {
      occ.set(k, {
        part, fit, zone: zone ?? null, from: null, to: null,
        inferred: true, registered: false, markerRanges: [], sources: [],
      })
    }
    const seg = occ.get(k)
    if (zone && !seg.zone) seg.zone = zone
    return seg
  }

  for (const r of sortByObs(records)) {
    const p = r.payload
    if (r.type === 'enter' && p.part && p.fit) {
      const seg = get(p.part, p.fit, p.zone)
      seg.registered = true
      seg.inferred = false
      if (seg.from == null || (p.at ?? r.obsAt) < seg.from) seg.from = p.at ?? r.obsAt
      if (p.zone) seg.zone = p.zone
      seg.sources.push(`enter#${r.seq}`)
    } else if (r.type === 'transfer' && p.part && p.newFit) {
      if (p.oldFit) {
        const old = get(p.part, p.oldFit, p.zone)
        if (old.from != null) old.to = p.at ?? r.obsAt
        if (p.zone && !old.zone) old.zone = p.zone
        old.sources.push(`transfer-out#${r.seq}`)
      }
      const nw = get(p.part, p.newFit, p.zone)
      nw.registered = true
      nw.inferred = false
      if (nw.from == null) nw.from = p.at ?? r.obsAt
      if (p.zone) nw.zone = p.zone
      nw.sources.push(`transfer-in#${r.seq}`)
    } else if (r.type === 'temperature' && p.part && p.fit && r.interval) {
      const seg = get(p.part, p.fit, p.zone)
      seg.markerRanges.push({ from: r.interval.from, to: r.interval.to, seq: r.seq })
      seg.sources.push(`temp#${r.seq}`)
      if (p.zone) seg.zone = p.zone
      if (!seg.registered) {
        // 仅靠测温帧推断在位：以帧范围为在位区间
        seg.inferred = true
        if (seg.from == null) seg.from = r.interval.from
        seg.to = r.interval.to
      }
    } else if (r.type === 'loaded' && r.device === 'dock' && p.part) {
      const at = p.at ?? r.obsAt
      for (const seg of occ.values()) {
        if (seg.part !== p.part) continue
        if (seg.registered) {
          if (seg.to == null || at < seg.to) seg.to = at
        } else if (seg.to != null) {
          seg.to = Math.max(seg.to, at)
        }
      }
    }
  }
  return [...occ.values()].map(s => ({ ...s, minutes: s.from != null && s.to != null ? dur(s) : null }))
}

// 分钟网格上的等份额分配：回收热风在某温区每分钟的能量由当时在场的 fit 均分。
// 返回 Map<part, 分配到的供应分钟区间端点候选>，用于能量区间包络。
export function allocateRecoveryMinutes(segment, occupancy) {
  const W = { from: segment.positionAt, to: segment.cutAt }
  const inZone = occupancy.filter(o => o.zone === segment.targetZone && o.from != null)
  // 以分钟桶 [t, t+1) 为单位（时间均为整数分钟）
  const start = Math.floor(W.from)
  const end = Math.ceil(W.to)
  const perPart = new Map() // part -> {minAtLatestStart, maxAtEarliestStart}
  const allocForStart = (supplyStart) => {
    const acc = new Map()
    for (let t = Math.max(start, Math.floor(supplyStart)); t < end; t++) {
      const bucket = { from: t, to: t + 1 }
      const present = inZone.filter(o => {
        const o0 = o.from
        const o1 = o.to ?? Infinity
        return overlapMin(bucket, { from: o0, to: o1 }) > 0
      })
      if (present.length === 0) continue
      for (const o of present) acc.set(o.part, (acc.get(o.part) ?? 0) + 1 / present.length)
    }
    return acc
  }
  // 热风实际可用起点 ∈ availableRange；两个端点给出该段分配分钟的保守/乐观包络
  const latest = allocForStart(segment.availableRange[1])
  const earliest = allocForStart(segment.availableRange[0])
  for (const o of inZone) {
    const lo = latest.get(o.part) ?? 0
    const hi = earliest.get(o.part) ?? 0
    if (hi <= 0) continue // 该件与热风可用窗口无真实重叠，不产生份额
    const range = R(Math.min(lo, hi), Math.max(lo, hi))
    if (!perPart.has(o.part)) perPart.set(o.part, range)
    else {
      const cur = perPart.get(o.part)
      perPart.set(o.part, R(Math.min(cur[0], range[0]), Math.max(cur[1], range[1])))
    }
  }
  return perPart
}
