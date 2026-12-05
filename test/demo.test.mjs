import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runDemo, assertDemoOutcome } from '../src/demo-scenario.mjs'
import { renderMarkdown } from '../src/report.mjs'

test('端到端剧本：新件/新单/模拟反馈后，三问结论完整且不变量成立', async () => {
  const { summary, md, log } = await runDemo({ write: false })
  assert.doesNotThrow(() => assertDemoOutcome(summary))
  // 剧本确实操作了五类设备与业务动作
  const kinds = new Set(log.map(l => l.msg))
  assert.ok(log.length >= 12)
  // 报告包含三个必答问题的中文段落
  assert.match(md, /哪些件真正交给哪笔订单/)
  assert.match(md, /哪些能源来源取证|能源来源取证/)
  assert.match(md, /余下电炉窗口还够谁用/)
  // 最终时钟推进到 t286
  assert.equal(summary.clock, 286)
  // 四笔合同放行 + 三张以上收据
  assert.equal(summary.deliveries.length, 4)
  assert.ok(summary.receipts.length >= 3)
  // 等效证书与差额记录各一
  assert.equal(summary.equivalenceCertificates.length, 1)
  assert.equal(summary.variances.length, 1)
  // 动作留痕包含合并班次与风门改向
  assert.ok(summary.actions.some(a => a.kind === 'merge-shift'))
  assert.ok(summary.actions.some(a => a.kind === 'damper-redirect'))
})

test('Markdown 报告中的关键事实可被直接检索', async () => {
  const { summary } = await runDemo({ write: false })
  const md = renderMarkdown(summary)
  assert.match(md, /A \| B9 \| 等效替代/)
  assert.match(md, /C \| B10 \| 原件\+接受差额/)
  assert.match(md, /METER:z2c/)
  assert.match(md, /AIR:s7:Z2/)
  assert.match(md, /\| E \| B12 \| thin \| ✅ 够/)
  assert.match(md, /\| G \| B14 \| body \| ❌ 不够\/不可接/)
})
