// 把 CuringService.summary() 渲染为中文终端文本 / Markdown 报告。
import { fmtRange, round2 } from './lib/range.mjs'

function pct(x) { return `${Math.round(x * 100)}%` }

export function renderText(s) {
  const L = []
  L.push('============================================================')
  L.push(' 固化排产与低碳工件交割 —— 本地生产与交货报告')
  L.push(` 场景时钟 t=${s.clock} 分钟（同一时间轴）`)
  L.push('============================================================')

  L.push('\n【一】哪些件真正交给了哪笔订单（合同放行，区别于 dock 装车观测）')
  if (s.deliveries.length === 0) L.push('  （暂无合同放行记录）')
  for (const d of s.deliveries) {
    const mode = d.mode === 'substitute' ? `等效替代 ${d.partId}` : (d.variance ? `原件 ${d.partId} + 接受碳差额` : `原件 ${d.partId}`)
    L.push(`  ✓ ${d.orderId} <- ${mode}  @t=${d.at}  [${d.status}]`)
    L.push(`      门槛: 质量=${d.gates.quality ? '过' : '不过'} 同族/等效=${d.gates.family ? '过' : '不过'} 碳上限=${d.gates.carbon ? '过' : '不过'} (${d.carbon?.status ?? '-'}) 交期=${d.gates.due == null ? '无' : (d.gates.due ? '准时' : `晚${d.gates.lateMin}min`)}`)
    if (d.equivalenceCertificate) L.push(`      等效合格证明: ${d.equivalenceCertificate.id}（${d.equivalenceCertificate.note}）`)
    if (d.varianceRecord) L.push(`      差额接受: ${d.varianceRecord.id} 碳区间 ${fmtRange(d.varianceRecord.carbonKgRange)}kg 上限 ${d.varianceRecord.capKgCO2}kg，中枢差额 ${d.varianceRecord.gapCentralKg}kg，保守差额 ${d.varianceRecord.gapConservativeKg}kg`)
    if (d.receipt) L.push(`      原收据 ${d.receipt.receipt}: dock=${d.receipt.dockRecord ? `订单${d.receipt.dockRecord.orderId}/${d.receipt.dockRecord.partId}@t${d.receipt.dockRecord.at}` : '无'}；质量档案=${d.receipt.part?.curing?.qualityReady ? '可证固化+QC pass' : '未完成'}`)
  }
  const dockOnly = s.receipts.filter(r => !s.deliveries.some(d => d.receiptId === r.receipt))
  for (const r of dockOnly) {
    const dk = r.dockRecord ?? {}
    const ready = r.part?.curing?.qualityReady ? '质量档案=可证固化+QC pass' : `质量档案=${r.part?.curing?.blockers?.join('；') ?? '无测温证据'}`
    const co2 = r.energyAndSource?.totalCo2KgRange ? `碳区间 ${fmtRange(r.energyAndSource.totalCo2KgRange)}kg` : '无能源证据'
    L.push(`  · 收据 ${r.receipt}：dock 已装车 ${dk.partId ?? '?'}->订单 ${dk.orderId ?? '?'}@t=${dk.at ?? '?'}；${ready}；${co2}（可按原收据复核）`)
  }

  L.push('\n【二】工件固化取证状态（测温标记必须与在段工件对应）')
  for (const p of s.parts) {
    const mark = p.qualityReady ? '✓ 可交货' : (p.cureComplete ? '◐ 固化可证/待QC' : '✗ 未完成')
    L.push(`  ${mark} ${p.part}（${p.family}，当前代次 ${p.currentFit ?? '-'}，${p.zone ?? '-'}）`)
    L.push(`      连续达标最长 ${p.bestRunMin}/${p.requiredHoldMin} min${p.curedAt != null ? `，可证完成 t=${p.curedAt}` : ''}；QC pass=${p.qcPass ? `@t${p.qcAt}` : '无'}`)
    for (const b of p.blockers) L.push(`      阻塞: ${b}`)
  }

  L.push('\n【三】哪些能源来源有证')
  const e = s.energy
  L.push(`  电炉(electric): 计量证据 ${e.sources.electric.authoritativeRecords} 条有效 + ${e.sources.electric.supersededRecords} 条更正留痕；有效电量 ${fmtRange(e.sources.electric.totalKwhRange)} kWh；因子 ${fmtRange(e.sources.electric.factorRange)} kgCO2/kWh`)
  L.push(`  回收热风(recovery): 风门路由证据段 ${e.sources.recovery.routingSegments} 个；功率 ${fmtRange(e.sources.recovery.kwRange)} kW；因子 ${fmtRange(e.sources.recovery.factorRange)} kgCO2/kWh（路由可证，电量为区间估算）`)
  for (const c of e.certificates) {
    const tag = c.status === 'certified' ? '有证' : `留痕(${c.status})`
    const where = c.zone ? ` ${c.zone}` : ''
    const what = c.source === 'electric' ? `电表 ${c.id} 区间 t[${c.window.from},${c.window.to}] ${c.part ?? ''} ${fmtRange(c.kwhRange)}kWh CO2${fmtRange(c.co2KgRange)}`
      : `风门 ${c.cmd}->${c.zone} 到位@${c.positionAt} 可用区间${fmtRange(c.availableRange)} 分摊件 ${(c.allocatedParts ?? []).join('/')}`
    L.push(`  [${tag}] ${c.certId} ${c.source}${where}：${what}`)
    if (c.replaces) L.push(`        更正链: replaces ${c.replaces}${c.supersededBy ? ` / 被 ${c.supersededBy} 替代` : ''}`)
  }

  L.push('\n【四】余下电炉窗口还够谁用')
  const w = s.electricWindow
  L.push(`  规划窗口 t=[${w.from}, ${w.to}]（${w.horizonMin} min）；电炉总功率 ${w.constraints.totalKw}kW，温区上限 ${JSON.stringify(w.constraints.zoneLimitsKw)}`)
  L.push(`  全局电量预算: 上限 ${w.globalBudget.capKwh} kWh，窗口内已锁定预留 ${w.globalBudget.reservedKwh}，剩余 ${w.globalBudget.remainingKwh} kWh`)
  for (const [z, b] of Object.entries(w.zoneBudget)) {
    L.push(`    ${z}: 上限 ${b.capKwh}kWh / 窗口内预留 ${b.reservedKwh} / 剩余 ${b.remainingKwh} kWh`)
  }
  for (const r of w.protectedReservations) {
    const inWin = r.to > w.from && r.from < w.to
    L.push(`  [车体承诺·优先锁定${inWin ? '·本窗口' : '·历史块/窗口外'}] ${r.part} ${r.zone} t[${r.from},${r.to}] @${r.kw}kW（${r.minutes}min）— ${r.label}`)
  }
  L.push('  待接订单逐户结论：')
  for (const r of w.orderResults ?? []) {
    const mark = r.fits === true ? '✓ 够' : (r.fits === false ? '✗ 不够/不可接' : '?')
    L.push(`    ${mark} 订单 ${r.orderId} <- ${r.partId}（${r.family}）：${r.detail ?? (r.reasons ?? []).join('；')}`)
  }
  if (!w.orderResults?.length) L.push('  （所有订单均已放行，无待分配需求）')

  L.push('\n【五】订单看板与建议')
  for (const row of s.board) {
    const o = row.order
    L.push(`  订单 ${o.id}：绑定 ${o.item}（${o.family}），碳上限 ${o.maxKgCO2 ?? '-'} kgCO2，交期 t=${o.due ?? '-'}，状态 ${row.dueState ?? '-'}；建议=${row.recommendation.kind}${row.recommendation.partId ? `:${row.recommendation.partId}` : ''}`)
  }
  L.push('============================================================')
  return L.join('\n')
}

export function renderMarkdown(s) {
  const lines = []
  lines.push('# 固化排产与低碳工件交割报告')
  lines.push('')
  lines.push(`场景时钟：**t=${s.clock} 分钟**（统一分钟轴）`)
  lines.push('')
  lines.push('## 1. 哪些件真正交给哪笔订单')
  lines.push('')
  lines.push('| 订单 | 交付件 | 方式 | 时刻 | 质量 | 同族/等效 | 碳门槛 | 交期 | 证明/差额 |')
  lines.push('|---|---|---|---|---|---|---|---|---|')
  for (const d of s.deliveries) {
    const mode = d.mode === 'substitute' ? '等效替代' : (d.variance ? '原件+接受差额' : '原件')
    const proof = d.equivalenceCertificate ? d.equivalenceCertificate.id : (d.varianceRecord ? `${d.varianceRecord.id} 差额${d.varianceRecord.gapCentralKg}kg` : '合同放行')
    lines.push(`| ${d.orderId} | ${d.partId} | ${mode} | ${d.at} | ${d.gates.quality ? '✅' : '❌'} | ${d.gates.family ? '✅' : '❌'} | ${d.gates.carbon ? '✅' : '⚠️'}（${d.carbon?.status}） | ${d.gates.due ? '准时' : `晚${d.gates.lateMin}min`} | ${proof} |`)
  }
  for (const r of s.receipts.filter(r => !s.deliveries.some(d => d.receiptId === r.receipt))) {
    const dk = r.dockRecord ?? {}
    lines.push(`| ${dk.orderId ?? '?'}（dock 装车） | ${dk.partId ?? '?'} | 仅装车观测 | ${dk.at ?? '-'} | — | — | — | — | 收据 ${r.receipt} 可复核 |`)
  }
  lines.push('')
  lines.push('### 原收据复核')
  for (const r of s.receipts) {
    const dk = r.dockRecord ?? {}
    const linked = r.contractDelivery ? `已关联合同放行 ${r.contractDelivery.id}（${r.contractDelivery.mode} -> ${r.contractDelivery.partId}）` : '尚无合同放行直接关联'
    const quality = r.part?.curing
      ? (r.part.curing.qualityReady ? '固化可证且 QC pass' : `未就绪：${r.part.curing.blockers.join('；')}`)
      : '无质量档案'
    const carbon = r.energyAndSource?.totalCo2KgRange ? fmtRange(r.energyAndSource.totalCo2KgRange) + ' kgCO₂' : '无'
    lines.push(`- **收据 ${r.receipt}** → ${dk.partId ?? r.contractDelivery?.partId ?? '?'} / 订单 ${dk.orderId ?? r.contractDelivery?.orderId ?? '?'}（dock@t${dk.at ?? '-'}）；质量：${quality}；碳证据：${carbon}；${linked}`)
  }
  lines.push('')
  lines.push('## 2. 工件固化取证')
  lines.push('')
  lines.push('| 件 | 族 | 当代次/区 | 最长连续达标 | 可证完成 | QC | 结论 |')
  lines.push('|---|---|---|---|---|---|---|')
  for (const p of s.parts) {
    lines.push(`| ${p.part} | ${p.family} | ${p.currentFit ?? '-'}/${p.zone ?? '-'} | ${p.bestRunMin}/${p.requiredHoldMin}min | ${p.curedAt ?? '-'} | ${p.qcPass ? `pass@${p.qcAt}` : '无'} | ${p.qualityReady ? '✅ 可交货' : (p.cureComplete ? '◐ 待QC' : '❌ 未完成')} |`)
  }
  lines.push('')
  lines.push('## 3. 能源来源取证')
  lines.push('')
  lines.push('- **电炉（电表计量）**：有效区间 ' + s.energy.sources.electric.authoritativeRecords + ' 条，更正留痕 ' + s.energy.sources.electric.supersededRecords + ' 条；有效电量 ' + fmtRange(s.energy.sources.electric.totalKwhRange) + ' kWh。')
  lines.push('- **回收热风（风门路由可证、电量估算）**：路由段 ' + s.energy.sources.recovery.routingSegments + ' 个；功率 ' + fmtRange(s.energy.sources.recovery.kwRange) + ' kW。')
  lines.push('')
  lines.push('| 证书 | 来源 | 等级 | 状态 | 关键内容 |')
  lines.push('|---|---|---|---|---|')
  for (const c of s.energy.certificates) {
    const detail = c.source === 'electric'
      ? `${c.id} t[${c.window.from},${c.window.to}] ${c.part ?? ''} ${fmtRange(c.kwhRange)}kWh / CO₂ ${fmtRange(c.co2KgRange)}${c.replaces ? `；replaces ${c.replaces}` : ''}`
      : `${c.cmd}→${c.zone} 到位@${c.positionAt}，可用 ${fmtRange(c.availableRange)}，分摊 ${(c.allocatedParts ?? []).join('/')}`
    lines.push(`| ${c.certId} | ${c.source} | ${c.evidenceLevel} | ${c.status} | ${detail} |`)
  }
  lines.push('')
  lines.push('## 4. 余下电炉窗口还够谁用')
  lines.push('')
  const w = s.electricWindow
  lines.push(`窗口 t=[${w.from}, ${w.to}]（${w.horizonMin} min）；总功率 ${w.constraints.totalKw}kW；全局剩余预算 **${w.globalBudget.remainingKwh} kWh**（上限 ${w.globalBudget.capKwh}，锁定 ${w.globalBudget.reservedKwh}）。`)
  lines.push('')
  for (const r of w.protectedReservations) {
    const inWin = r.to > w.from && r.from < w.to
    lines.push(`- 🔒 车体承诺优先锁定${inWin ? '（本窗口）' : '（历史块/窗口外）'}：${r.part}（${r.zone}）t[${r.from},${r.to}] @${r.kw}kW — ${r.label}`)
  }
  lines.push('')
  lines.push('| 订单 | 件 | 族 | 窗口结论 | 依据 |')
  lines.push('|---|---|---|---|---|')
  for (const r of w.orderResults ?? []) {
    const mark = r.fits === true ? '✅ 够' : (r.fits === false ? '❌ 不够/不可接' : '❔')
    lines.push(`| ${r.orderId} | ${r.partId} | ${r.family} | ${mark} | ${r.detail ?? (r.reasons ?? []).join('；')} |`)
  }
  if (!w.orderResults?.length) lines.push('| - | - | - | 无待接订单 | - |')
  lines.push('')
  lines.push('## 5. 订单看板')
  lines.push('')
  lines.push('| 订单 | 绑定件 | 族 | 碳上限 | 交期 | 交期状态 | 建议 |')
  lines.push('|---|---|---|---|---|---|---|')
  for (const row of s.board) {
    const o = row.order
    lines.push(`| ${o.id} | ${o.item} | ${o.family} | ${o.maxKgCO2 ?? '-'} | t=${o.due ?? '-'} | ${row.dueState ?? '-'} | ${row.recommendation.kind}${row.recommendation.partId ? `:${row.recommendation.partId}` : ''} |`)
  }
  lines.push('')
  return lines.join('\n')
}

export { round2 }
