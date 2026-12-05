#!/usr/bin/env node
// 命令行入口：
//   node src/cli.mjs analyze [--dir inputs] [--format text|md|json]
//   node src/cli.mjs demo [--check]
//   node src/cli.mjs serve [--port 8787] [--host 127.0.0.1] [--state data/project.json] [--demo]
//   node src/cli.mjs query <board|deliveries|energy|window|parts|receipt|summary> [--dir inputs] [--state f] [--format json|text]
//   node src/cli.mjs init [--dir inputs] [--state data/project.json]
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { CuringService } from './lib/service.mjs'
import { renderText, renderMarkdown } from './report.mjs'
import { runDemo, assertDemoOutcome, DEFAULT_INPUTS_DIR, WORKSPACE } from './demo-scenario.mjs'
import { startServer } from './server.mjs'

function parseArgs(argv) {
  const [command, ...rest] = argv
  const opts = { command, _: [] }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = rest[i + 1]
      if (next == null || next.startsWith('--')) opts[key] = true
      else { opts[key] = next; i++ }
    } else opts._.push(a)
  }
  return opts
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2))
}

async function loadService(opts) {
  const stateFile = opts.state ? resolve(opts.state) : null
  if (stateFile && existsSync(stateFile)) {
    return CuringService.load(stateFile)
  }
  const dir = resolve(opts.dir ?? DEFAULT_INPUTS_DIR)
  return CuringService.fromDirectory(dir)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const cmd = opts.command ?? 'help'

  if (cmd === 'help' || cmd === '-h' || cmd === '--help') {
    console.log(`固化排产与低碳工件交割（Node.js ${process.version}）

用法:
  node src/cli.mjs analyze [--dir inputs] [--format text|md|json]   对现场资料做取证分析
  node src/cli.mjs demo [--check]                                    运行端到端剧本并写 reports/ 与 data/
  node src/cli.mjs serve [--port 8787] [--host 127.0.0.1] [--state data/project.json] [--demo]
  node src/cli.mjs query <board|deliveries|energy|window|parts|receipt <id>|summary>
        [--dir inputs] [--state data/project.json] [--format json|text]
  node src/cli.mjs init [--dir inputs] [--state data/project.json]     由 inputs/ 初始化项目状态
`)
    return
  }

  if (cmd === 'analyze') {
    const svc = await loadService(opts)
    const summary = svc.summary()
    const format = opts.format ?? 'text'
    if (format === 'json') printJson(summary)
    else if (format === 'md') process.stdout.write(renderMarkdown(summary) + '\n')
    else console.log(renderText(summary))
    return
  }

  if (cmd === 'demo') {
    const { summary, text } = await runDemo({ write: true })
    if (!opts.check) console.log('\n' + text)
    assertDemoOutcome(summary)
    console.log('\n[ok] 演示剧本与关键结论自检通过；报告: reports/demo-report.md|json，状态: data/project.json')
    return
  }

  if (cmd === 'init') {
    const svc = await CuringService.fromDirectory(resolve(opts.dir ?? DEFAULT_INPUTS_DIR))
    const file = resolve(opts.state ?? resolve(WORKSPACE, 'data', 'project.json'))
    await svc.save(file)
    console.log(`已初始化项目状态: ${file}（事件 ${svc.events.length} 条，时钟 t=${svc.clock}）`)
    return
  }

  if (cmd === 'query') {
    const kind = opts._[0] ?? 'summary'
    const svc = await loadService(opts)
    const asJson = (opts.format ?? 'json') === 'json'
    switch (kind) {
      case 'board': return printJson(svc.orderBoard())
      case 'deliveries': return printJson(svc.deliveriesView())
      case 'energy': return printJson(svc.energyCertificatesView())
      case 'window': return printJson(svc.electricWindow())
      case 'parts': return printJson(svc.cures)
      case 'receipt': {
        const id = opts._[1]
        const trace = svc.traceReceipt(id)
        if (!trace) { console.error(`无收据 ${id}`); process.exitCode = 1; return }
        return printJson(trace)
      }
      case 'summary':
      default: {
        const summary = svc.summary()
        if (asJson) return printJson(summary)
        return console.log(renderText(summary))
      }
    }
  }

  if (cmd === 'serve') {
    let svc
    if (opts.demo) {
      // --demo：从 inputs/ 空状态启动并在内存执行剧本，不读写 data/project.json
      svc = await CuringService.fromDirectory(resolve(opts.dir ?? DEFAULT_INPUTS_DIR))
      const { runScenarioOn } = await import('./demo-scenario.mjs')
      const log = []
      runScenarioOn(svc, log)
      console.log(`已载入演示剧本：${log.length} 个操作步骤`)
    } else {
      const stateFile = opts.state ? resolve(opts.state) : resolve(WORKSPACE, 'data', 'project.json')
      if (existsSync(stateFile)) svc = await CuringService.load(stateFile)
      else svc = await CuringService.fromDirectory(resolve(opts.dir ?? DEFAULT_INPUTS_DIR))
    }
    const port = Number(opts.port ?? 8787)
    const host = opts.host ?? '127.0.0.1'
    const { url } = await startServer(svc, { port, host })
    console.log(`固化排产本地服务已启动: ${url}`)
    console.log(`  看板: ${url}    API: ${url}api/summary`)
    console.log('  按 Ctrl+C 停止')
    return
  }

  console.error(`未知命令: ${cmd}（运行 node src/cli.mjs help 查看用法）`)
  process.exitCode = 1
}

main().catch((error) => {
  console.error(error.stack || error.message)
  process.exitCode = 1
})
