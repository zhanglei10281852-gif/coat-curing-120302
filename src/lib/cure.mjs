// 工件真实固化取证。
// 原则：烘道温度只是周围条件；只有与 (part, fit, zone) 对应的工件测温帧能证明工件自身温度。
// 一帧 C:[cLo,cHi] 是该区间内实测温度包络；只有 cLo >= 族 loC 时，才把整帧计为“连续达标”证据。
// 连续保持要求同一次装载代次内存在一段不被无证据间隙打断、长度 >= holdMin 的达标区间。
// 换架保留既有有效热史与中断记录，但连续计时按新代次/证据间隙重新成立。

import { R, dur } from './range.mjs'
import { sortByObs } from './timeline.mjs'

export function familyOf(site, part) {
  const load = site?.loads?.[part]
  const famId = load?.family
  const family = famId ? site?.families?.[famId] : null
  return { familyId: famId ?? null, family }
}

// 单个测温帧的达标判定
export function classifyFrame(frame, family) {
  const [cLo, cHi] = frame.C
  const loC = family.loC
  if (cLo >= loC) {
    return { ...frame, qualifies: true, mode: 'envelope-above', marginMin: cLo - loC }
  }
  if (cHi < loC) {
    return { ...frame, qualifies: false, mode: 'below' }
  }
  return { ...frame, qualifies: false, mode: 'crossing' } // 包络跨越阈值，不能证明整段连续达标
}

// 计算每个工件（按 fit）的固化档案
export function analyzeCuring(records, site) {
  const tempRecords = sortByObs(records.filter(r => r.type === 'temperature'))
  const finishRecords = sortByObs(records.filter(r => r.device === 'qc' && r.type === 'finish'))
  const parts = new Map()

  const ensurePart = (part) => {
    if (!parts.has(part)) {
      const { familyId, family } = familyOf(site, part)
      parts.set(part, {
        part,
        familyId,
        family,
        fits: new Map(),
        frames: [],
        finishes: [],
        verdict: null,
      })
    }
    return parts.get(part)
  }
  const ensureFit = (p, fit, zone) => {
    if (!p.fits.has(fit)) {
      p.fits.set(fit, { fit, zone: zone ?? null, frames: [], runs: [], provenHoldMin: 0, bestRunMin: 0, cureComplete: false, curedAt: null })
    }
    const f = p.fits.get(fit)
    if (zone && !f.zone) f.zone = zone
    return f
  }

  for (const r of tempRecords) {
    const p = r.payload.part
    const fit = r.payload.fit
    if (!p || !fit || !r.interval || !Array.isArray(r.payload.C)) continue
    const part = ensurePart(p)
    if (!part.family) continue // 未知族无法判定工艺
    const frame = classifyFrame({
      seq: r.seq,
      from: r.interval.from,
      to: r.interval.to,
      zone: r.payload.zone,
      fit,
      C: R(r.payload.C[0], r.payload.C[1]),
      receivedAt: r.receivedAt,
      obsAt: r.obsAt,
    }, part.family)
    part.frames.push(frame)
    const f = ensureFit(part, fit, frame.zone)
    f.frames.push(frame)
  }

  for (const r of finishRecords) {
    const p = r.payload.part
    if (!p) continue
    const part = ensurePart(p)
    part.finishes.push({
      seq: r.seq,
      fit: r.payload.fit ?? null,
      result: r.payload.result,
      at: r.payload.at ?? r.obsAt,
      receivedAt: r.receivedAt,
    })
  }

  const dossier = []
  for (const part of parts.values()) {
    const holdMin = part.family?.holdMin ?? null
    for (const fit of part.fits.values()) {
      // 把相邻（首尾相接或重叠）的达标帧合并为连续达标段；中间夹着非达标/无证据间隙则断开
      const qFrames = fit.frames.filter(f => f.qualifies).sort((a, b) => a.from - b.from)
      const runs = []
      for (const fr of qFrames) {
        const last = runs[runs.length - 1]
        if (last && fr.from <= last.to) {
          last.to = Math.max(last.to, fr.to)
          last.frames.push(fr.seq)
          last.minC = Math.min(last.minC, fr.C[0])
          last.maxC = Math.max(last.maxC, fr.C[1])
        } else {
          runs.push({ from: fr.from, to: fr.to, minutes: dur(fr), frames: [fr.seq], minC: fr.C[0], maxC: fr.C[1] })
        }
      }
      for (const run of runs) run.minutes = dur(run)
      fit.runs = runs
      fit.provenHoldMin = runs.reduce((s, x) => s + x.minutes, 0)
      fit.bestRunMin = runs.reduce((m, x) => Math.max(m, x.minutes), 0)
      if (holdMin != null) {
        const winning = runs.find(run => run.minutes >= holdMin)
        if (winning) {
          fit.cureComplete = true
          // 最早可证完成时刻 = 达标段起点 + 要求保持分钟（该时刻落在帧证据内）
          fit.curedAt = winning.from + holdMin
          fit.winningRun = winning
        }
      }
      // 中断/缺口：同 fit 相邻测温帧之间、以及帧到边界的无证据区间
      fit.gaps = []
      const all = [...fit.frames].sort((a, b) => a.from - b.from)
      for (let i = 1; i < all.length; i++) {
        const g = all[i].from - all[i - 1].to
        if (g > 0) fit.gaps.push({ from: all[i - 1].to, to: all[i].from, minutes: g, kind: 'no-marker-gap' })
      }
    }

    // 工件级结论：当前有效代次（最新 fit）是否已完成；历史代次完成情况保留
    const fitList = [...part.fits.values()].sort((a, b) => {
      const fa = a.frames[0]?.from ?? 0
      const fb = b.frames[0]?.from ?? 0
      return fa - fb
    })
    const currentFit = fitList[fitList.length - 1] ?? null
    const qc = part.finishes.filter(f => f.result === 'pass').sort((a, b) => a.at - b.at)
    const matchingQc = currentFit
      ? qc.find(f => f.fit === currentFit.fit && f.at >= (currentFit.curedAt ?? Infinity))
      : null
    const latestQc = qc[qc.length - 1] ?? null

    part.verdict = {
      part: part.part,
      familyId: part.familyId,
      family: part.family,
      currentFit: currentFit?.fit ?? null,
      currentZone: currentFit?.zone ?? null,
      currentCureComplete: !!currentFit?.cureComplete,
      currentCuredAt: currentFit?.curedAt ?? null,
      currentBestRunMin: currentFit?.bestRunMin ?? 0,
      requiredHoldMin: holdMin,
      totalProvenHoldMin: fitList.reduce((s, f) => s + f.provenHoldMin, 0),
      fits: fitList.map(f => ({
        fit: f.fit, zone: f.zone, cureComplete: f.cureComplete, curedAt: f.curedAt,
        bestRunMin: f.bestRunMin, provenHoldMin: f.provenHoldMin,
        runs: f.runs, gaps: f.gaps,
      })),
      qcPass: !!matchingQc,
      qcAt: matchingQc?.at ?? null,
      qcRecord: matchingQc ?? latestQc ?? null,
      allQc: part.finishes,
      // 只有“当前代次固化可证 + 对应 QC 见证通过”才允许终检签货
      qualityReady: !!currentFit?.cureComplete && !!matchingQc,
      blockers: buildBlockers(part, currentFit, matchingQc, holdMin),
    }
    dossier.push(part.verdict)
  }
  return dossier
}

function buildBlockers(part, currentFit, matchingQc, holdMin) {
  const blockers = []
  if (!part.family) blockers.push('site.loads 未登记工件族')
  if (!currentFit) blockers.push('没有任何工件测温标记')
  else if (!currentFit.cureComplete) {
    blockers.push(`当前代次 ${currentFit.fit} 最长连续达标 ${currentFit.bestRunMin}/${holdMin} 分钟，固化区间不可证`)
  }
  if (currentFit?.cureComplete && !matchingQc) {
    blockers.push('固化已可证但缺少与当前代次/完成时刻对应的终检 pass 见证')
  }
  return blockers
}

// 规划用：给定族与当前温度，估算升到 loC 所需分钟（受最大升温速率限制）
export function rampMinutesNeeded(family, currentC) {
  if (!family || currentC == null || currentC >= family.loC) return 0
  return Math.ceil((family.loC - currentC) / family.maxRampCPerMin)
}
