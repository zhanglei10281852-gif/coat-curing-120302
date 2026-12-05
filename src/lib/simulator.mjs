// 本地模拟设备网络：模拟烘道温区、电炉电表、工件测温架、回收热风风门、终检台与 dock。
// 它不直接写结论，只按与 inputs/telemetry.json 相同的消息模式产生设备来件，
// 由 CuringService 的取证管道统一解析——因此“接模拟设备”和“接真实来件”走同一套规则。
//
// 物理模型是确定性的简化模型（分钟步进）：
//   - 风门：指令 -> transition 位置 -> 目标温区 position；到位后按 site.zones[z].damperDelayMin
//     的中值延迟，回收热风才真正可用（分析侧仍保留完整区间做保守核算）。
//   - 温区电炉功率命令累计为电表 kWh；回收热按站点功率区间中值计入热得分。
//   - 工件温度一阶趋近“由热得分决定的目标温度”，每分钟升温不超过族 maxRampCPerMin。

import { R, round2 } from './range.mjs'

function midPair(pair, fallback) {
  const r = Array.isArray(pair) && pair.length === 2 ? pair : fallback
  return (r[0] + r[1]) / 2
}

export class OvenSimulator {
  constructor(service, { frameEvery = 20, gatewayDelay = 1 } = {}) {
    this.svc = service
    this.frameEvery = frameEvery
    this.gatewayDelay = gatewayDelay
    this.clock = service.clock
    this.zoneTemp = { Z1: 150, Z2: 146 }
    this.elecKw = { Z1: 0, Z2: 0 }
    // 风门当前物理状态：从已重建路由的最后一段初始化
    this.damper = this._initDamperFromRouting()
    this.tempState = new Map() // part|fit -> { T, buffer:{from,min,max}, lastFrameAt }
    this.meters = new Map() // id -> {zone, material, from, kwh}
    this.outbox = []
    this.deviceSeq = 1000
  }

  // 动态读取：演示过程中会不断 addPart/addOrder，不能缓存资料快照
  get site() {
    return this.svc.effectiveSite
  }

  _initDamperFromRouting() {
    const segs = this.svc.routing.segments
    const cur = {}
    for (const s of segs) {
      const delayMid = midPair(s.delayRange, [0, 0])
      cur[s.targetZone] = {
        cmd: s.cmd, zone: s.targetZone, positionAt: s.positionAt,
        arriveAt: s.positionAt + delayMid,
      }
    }
    // 只有最后一个仍开放的路由是“当前”风门位置
    const open = segs.filter(s => s.cutAt > this.svc.clock - 1)
    const last = open[open.length - 1] ?? segs[segs.length - 1]
    if (!last) return { zone: null, positionAt: this.clock, arriveAt: this.clock }
    const delayMid = midPair(last.delayRange, [0, 0])
    return { cmd: last.cmd, zone: last.targetZone, positionAt: last.positionAt, arriveAt: last.positionAt + delayMid }
  }

  _rackOf(part) {
    return this.svc.effectiveSite.loads[part]?.rack ?? `K${part}`
  }

  _emit(device, type, payload, at = this.clock) {
    const event = {
      receivedAt: Math.round(at) + this.gatewayDelay,
      device,
      type,
      payload: { ...payload, ...(payload.at == null && payload.from == null ? { at: Math.round(at) } : {}) },
    }
    this.outbox.push(event)
    this.svc.ingest(event)
    return event
  }

  // ---------- 设备操作 ----------

  // 挂载场景开始前已在炉工件的测温状态（如种子资料中的 B7 r7）
  attachProbe(part, fit, { T = 156, from = this.clock } = {}) {
    this.tempState.set(`${part}#${fit}`, {
      T, buffer: { from: Math.round(from), min: T, max: T }, lastFrameAt: Math.round(from),
    })
  }

  // 新件进入烘道（K 测温架登记）
  enter({ part, zone, fit, at = this.clock, startC = 60 }) {
    this.clock = Math.max(this.clock, Math.round(at))
    this.tempState.set(`${part}#${fit}`, {
      T: startC, buffer: { from: Math.round(at), min: startC, max: startC }, lastFrameAt: Math.round(at),
    })
    return this._emit(this._rackOf(part), 'enter', { part, zone, fit, at: Math.round(at) }, at)
  }

  // 风门改向：产生 transition + 到位 position 两条反馈（与种子 s6 同构）
  damperRoute({ cmd, zone, at = this.clock, moveMin = 9 }) {
    const t0 = Math.round(at)
    this.clock = Math.max(this.clock, t0)
    this._emit('air', 'position', { source: 'recovery', cmd, zone: 'transition', at: t0 }, t0)
    const posAt = t0 + moveMin
    const delay = this.site.zones[zone]?.damperDelayMin
    const delayMid = midPair(delay, [10, 14])
    this._emit('air', 'position', { source: 'recovery', cmd, zone, at: posAt }, posAt)
    this.damper = { cmd, zone, positionAt: posAt, arriveAt: posAt + delayMid }
    return { transitionAt: t0, positionAt: posAt, arriveAt: posAt + delayMid }
  }

  // 仅产生 applied 确认（与种子 s2 同构，无后续 position）
  damperApplied({ cmd, zone, at = this.clock }) {
    const t = Math.round(at)
    this.clock = Math.max(this.clock, t)
    this._emit('air', 'applied', { source: 'recovery', cmd, zone, at: t }, t)
    const delay = this.site.zones[zone]?.damperDelayMin
    const delayMid = midPair(delay, [10, 14])
    this.damper = { cmd, zone, positionAt: t, arriveAt: t + delayMid }
  }

  setElectric({ zone, kw, at = this.clock }) {
    this.clock = Math.max(this.clock, Math.round(at))
    this.elecKw[zone] = kw
    return this.svc.recordAction({ at: this.clock, kind: 'set-electric', zone, kw, note: `仿真电炉 ${zone} 功率命令 ${kw}kW` })
  }

  openMeter({ id, zone, material, from = this.clock }) {
    this.meters.set(id, { id, zone, material, from: Math.round(from), kwh: 0 })
  }

  closeMeter({ id, to = this.clock, kwh = null, state = null, replaces = null }) {
    const m = this.meters.get(id)
    if (!m) throw new Error(`未知电表区间 ${id}`)
    const t = Math.round(to)
    this.clock = Math.max(this.clock, t)
    const value = kwh ?? m.kwh
    const band = Math.max(0.05, value * 0.02)
    const kwhRange = [round2(value - band), round2(value + band)]
    const payload = {
      id, zone: m.zone, from: m.from, to: t, kWh: kwhRange, material: m.material,
    }
    if (state) payload.state = state
    if (replaces) payload.replaces = replaces
    this._emit('electric', 'interval', payload, t)
    this.meters.delete(id)
    return payload
  }

  // 电表更正重送（模拟 z2b -> z2c 的补报/重送链）
  correctMeter({ newId, replaces, zone, material, from, to, kwh, state = null }) {
    const band = Math.max(0.05, kwh * 0.02)
    const payload = {
      id: newId, replaces, zone, from, to,
      kWh: [round2(kwh - band), round2(kwh + band)], material,
    }
    if (state) payload.state = state
    return this._emit('electric', 'interval', payload, Math.round(to))
  }

  qcFinish({ part, fit, result = 'pass', at = this.clock }) {
    const t = Math.round(at)
    this.clock = Math.max(this.clock, t)
    return this._emit('qc', 'finish', { part, fit, result, at: t }, t)
  }

  dockLoaded({ order, part, receipt, at = this.clock }) {
    const t = Math.round(at)
    this.clock = Math.max(this.clock, t)
    return this._emit('dock', 'loaded', { order, part, receipt, at: t }, t)
  }

  // 挪架/换代次（工程师移位后由 K 架上报 transfer）
  transfer({ part, oldFit, newFit, zone, at = this.clock }) {
    const t = Math.round(at)
    this.clock = Math.max(this.clock, t)
    this.tempState.set(`${part}#${newFit}`, {
      T: this.tempState.get(`${part}#${oldFit}`)?.T ?? 140,
      buffer: { from: t, min: null, max: null }, lastFrameAt: t,
    })
    return this._emit(this._rackOf(part), 'transfer', { part, oldFit, newFit, zone, at: t }, t)
  }

  // ---------- 步进物理与测温帧 ----------

  _recoveryActiveKw(zone, t) {
    if (this.damper.zone !== zone) return 0
    if (t < this.damper.arriveAt) return 0
    return midPair(this.site.sources?.recovery?.kw, [21, 28])
  }

  _stepMinute(t) {
    // 温区温度惯性（仅用于让模型自洽）
    for (const z of ['Z1', 'Z2']) {
      const heatKw = this.elecKw[z] + this._recoveryActiveKw(z, t)
      const target = 55 + Math.min(heatKw, 40) * 2.6 // 热得分 -> 温区目标
      const cur = this.zoneTemp[z]
      this.zoneTemp[z] = cur + Math.max(-0.6, Math.min(1.1, target - cur))
    }
    // 电表累计
    for (const m of this.meters.values()) {
      m.kwh += this.elecKw[m.zone] / 60
    }
    // 工件温度
    for (const [key, st] of this.tempState) {
      const [part, fit] = key.split('#')
      const load = this.site.loads[part]
      const fam = load ? this.site.families[load.family] : null
      if (!fam) continue
      const zone = this._zoneOf(part, fit)
      const heatKw = (this.elecKw[zone] ?? 0) + this._recoveryActiveKw(zone, t)
      const heat = Math.max(0, Math.min(1, heatKw / 26))
      const target = fam.loC + 2 + 8 * heat // 仅略高于保持阈值，与现场探针包络一致
      const maxRamp = fam.maxRampCPerMin
      const delta = Math.max(-2, Math.min(maxRamp, target - st.T))
      st.T = round1(st.T + delta)
      const b = st.buffer
      if (b.min == null || st.T < b.min) b.min = st.T
      if (b.max == null || st.T > b.max) b.max = st.T
    }
  }

  _zoneOf(part, fit) {
    const occ = this.svc.occupancy.find(o => o.part === part && o.fit === fit)
    if (occ?.zone) return occ.zone
    const ev = [...this.svc.events].reverse().find(e => e.payload?.part === part && (e.payload?.fit === fit || e.payload?.newFit === fit))
    return ev?.payload?.zone ?? 'Z1'
  }

  // 关闭一个测温帧并上报；C 取缓冲实测包络的整数界（下限向下取整，保守）
  flushProbe({ part, fit, at = this.clock }) {
    const key = `${part}#${fit}`
    const st = this.tempState.get(key)
    if (!st || st.buffer.min == null) return null
    const to = Math.round(at)
    const C = [Math.floor(st.buffer.min), Math.ceil(st.buffer.max)]
    const frame = this._emit(this._rackOf(part), 'temperature', {
      part, zone: this._zoneOf(part, fit), fit,
      from: st.buffer.from, to, C,
    }, to)
    st.buffer = { from: to, min: null, max: null }
    st.lastFrameAt = to
    return frame
  }

  // 推进到目标分钟；每 frameEvery 分钟自动对所有活动探针关帧
  runTo(target) {
    const end = Math.round(target)
    while (this.clock < end) {
      this.clock += 1
      this._stepMinute(this.clock)
      for (const [key, st] of this.tempState) {
        const span = this.clock - st.buffer.from
        if (span >= this.frameEvery) {
          const [part, fit] = key.split('#')
          this.flushProbe({ part, fit, at: this.clock })
        }
      }
    }
    return this.clock
  }

  // 结束时把所有未关帧刷出
  flushAll(at = this.clock) {
    for (const key of this.tempState.keys()) {
      const [part, fit] = key.split('#')
      this.flushProbe({ part, fit, at })
    }
  }
}

function round1(v) {
  return Math.round(v * 10) / 10
}

export { R }
