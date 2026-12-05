#!/usr/bin/env node
// 运行端到端演示：node scripts/demo.mjs [--check]
// 产出 reports/demo-report.{json,md} 与 data/project.json，并在终端打印中文报告。
import { runDemo, assertDemoOutcome } from '../src/demo-scenario.mjs'

const checkOnly = process.argv.includes('--check')

try {
  const { text, summary, log } = await runDemo({ write: true })
  if (!checkOnly) {
    console.log('\n—— 剧本操作日志 ——')
    for (const item of log) console.log(`t=${String(item.at).padStart(3)}  ${item.msg}`)
    console.log('\n' + text)
    console.log('\n报告已写入 reports/demo-report.md 与 reports/demo-report.json；项目状态写入 data/project.json')
  }
  assertDemoOutcome(summary)
  console.log('\n[check] 演示结果关键不变量全部通过 ✓')
} catch (error) {
  console.error(error.stack || error.message)
  process.exitCode = 1
}
