// 区间与时间工具。现场资料里的 [lo, hi] 一律表示观测/参数的不确定区间（闭区间）。
// 所有合规判断同时给出乐观（下限）与保守（上限）口径，避免把区间中点当成事实。

export function isRange(value) {
  return Array.isArray(value) && value.length === 2 &&
    Number.isFinite(value[0]) && Number.isFinite(value[1]) && value[0] <= value[1]
}

export function R(lo, hi) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) throw new Error(`非法区间: [${lo}, ${hi}]`)
  if (lo > hi) [lo, hi] = [hi, lo]
  return [lo, hi]
}

export function rMid(r) {
  return (r[0] + r[1]) / 2
}

export function rAdd(...rs) {
  return R(rs.reduce((s, r) => s + r[0], 0), rs.reduce((s, r) => s + r[1], 0))
}

// 区间相乘：四个端点取最小/最大（输入均为非负）
export function rMul(a, b) {
  const xs = [a[0] * b[0], a[0] * b[1], a[1] * b[0], a[1] * b[1]]
  return R(Math.min(...xs), Math.max(...xs))
}

export function rScale(r, k) {
  return R(r[0] * k, r[1] * k)
}

// 区间与标量相加
export function rShift(r, d) {
  return R(r[0] + d, r[1] + d)
}

export function rMax(a, b) {
  return R(Math.max(a[0], b[0]), Math.max(a[1], b[1]))
}

// 两个时间区间 [from,to] 的重叠时长（分钟）；端点相接不算重叠（duration = to-from）
export function overlapMin(a, b) {
  return Math.max(0, Math.min(a.to, b.to) - Math.max(a.from, b.from))
}

export function intersectInterval(a, b) {
  const from = Math.max(a.from, b.from)
  const to = Math.min(a.to, b.to)
  return to > from ? { from, to } : null
}

// 时间区间长度（分钟）
export function dur(iv) {
  return Math.max(0, iv.to - iv.from)
}

// 把若干时间区间合并为不相交的并集（输入按 from 排序即可，函数内排序）
export function mergeIntervals(intervals) {
  const sorted = intervals
    .filter(Boolean)
    .map(i => ({ from: i.from, to: i.to }))
    .sort((a, b) => a.from - b.from || a.to - b.to)
  const out = []
  for (const iv of sorted) {
    const last = out[out.length - 1]
    if (last && iv.from <= last.to) {
      last.to = Math.max(last.to, iv.to)
    } else {
      out.push({ from: iv.from, to: iv.to })
    }
  }
  return out
}

// 区间集合的总覆盖分钟
export function unionMinutes(intervals) {
  return mergeIntervals(intervals).reduce((s, i) => s + dur(i), 0)
}

export function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v))
}

export function round2(v) {
  return Math.round(v * 100) / 100
}

export function round3(v) {
  return Math.round(v * 1000) / 1000
}

export function fmtRange(r, digits = 2) {
  const f = (x) => Number(x.toFixed(digits))
  return `[${f(r[0])}, ${f(r[1])}]`
}
