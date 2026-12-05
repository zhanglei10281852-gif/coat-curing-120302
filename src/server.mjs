// 本地 HTTP 服务：把 CuringService 的查询与操作暴露为 JSON API，并托管单页看板。
// 无第三方依赖，Node 22 原生 http。设备/外部脚本也可以直接 POST /api/ingest 喂设备来件。
import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runScenarioOn } from './demo-scenario.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const WEB_INDEX = resolve(HERE, '..', 'web', 'index.html')

function sendJson(res, code, data) {
  const body = JSON.stringify(data, null, 2)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let raw = ''
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > 8 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); return }
      raw += chunk
    })
    req.on('end', () => {
      if (!raw) return resolveBody({})
      try { resolveBody(JSON.parse(raw)) } catch (e) { reject(new Error('请求体不是合法 JSON：' + e.message)) }
    })
    req.on('error', reject)
  })
}

export function createHandler(svc) {
  return async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const path = url.pathname
    try {
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const html = await readFile(WEB_INDEX, 'utf8')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }

      if (path.startsWith('/api/')) {
        // ---- 查询 ----
        if (req.method === 'GET' && path === '/api/summary') return sendJson(res, 200, svc.summary())
        if (req.method === 'GET' && path === '/api/board') return sendJson(res, 200, svc.orderBoard())
        if (req.method === 'GET' && path === '/api/deliveries') return sendJson(res, 200, svc.deliveriesView())
        if (req.method === 'GET' && path === '/api/energy') return sendJson(res, 200, svc.energyCertificatesView())
        if (req.method === 'GET' && path === '/api/window') return sendJson(res, 200, svc.electricWindow())
        if (req.method === 'GET' && path === '/api/parts') {
          return sendJson(res, 200, svc.cures.map(c => ({
            part: c.part, family: c.familyId, currentFit: c.currentFit, zone: c.currentZone,
            cureComplete: c.currentCureComplete, curedAt: c.currentCuredAt,
            bestRunMin: c.currentBestRunMin, requiredHoldMin: c.requiredHoldMin,
            qcPass: c.qcPass, qcAt: c.qcAt, qualityReady: c.qualityReady, blockers: c.blockers,
          })))
        }
        const receiptMatch = path.match(/^\/api\/receipt\/([^/]+)$/)
        if (req.method === 'GET' && receiptMatch) {
          const trace = svc.traceReceipt(decodeURIComponent(receiptMatch[1]))
          return trace ? sendJson(res, 200, trace) : sendJson(res, 404, { error: `无收据 ${receiptMatch[1]}` })
        }
        const partMatch = path.match(/^\/api\/part\/([^/]+)$/)
        if (req.method === 'GET' && partMatch) {
          const c = svc.cureByPart[decodeURIComponent(partMatch[1])]
          return c ? sendJson(res, 200, c) : sendJson(res, 404, { error: `无工件 ${partMatch[1]}` })
        }

        // ---- 操作 ----
        if (req.method === 'POST' && path === '/api/ingest') {
          const body = await readBody(req)
          const events = body.events ?? (body.event ? [body.event] : null)
          if (!events) return sendJson(res, 400, { error: '需要 {event} 或 {events:[]}' })
          return sendJson(res, 200, svc.ingest(events))
        }
        if (req.method === 'POST' && path === '/api/parts') {
          const b = await readBody(req)
          return sendJson(res, 200, svc.addPart(b))
        }
        if (req.method === 'POST' && path === '/api/orders') {
          const b = await readBody(req)
          return sendJson(res, 200, svc.addOrder(b))
        }
        if (req.method === 'POST' && path === '/api/actions') {
          const b = await readBody(req)
          return sendJson(res, 200, svc.recordAction(b))
        }
        if (req.method === 'POST' && path === '/api/reservations') {
          const b = await readBody(req)
          return sendJson(res, 200, svc.addReservation(b))
        }
        if (req.method === 'POST' && path === '/api/deliver') {
          const b = await readBody(req)
          try {
            const d = svc.deliver(b.orderId, b)
            return sendJson(res, 200, d)
          } catch (e) {
            return sendJson(res, e.code === 'CARBON_VARIANCE_REQUIRED' ? 409 : 422,
              { error: e.message, code: e.code ?? null, assessment: e.assessment ?? null })
          }
        }
        if (req.method === 'POST' && path === '/api/demo') {
          const log = []
          if (svc.deliveries.length > 0 || svc.extraLoads.B10) {
            log.push({ at: svc.clock, msg: '演示剧本已在当前项目执行过，直接返回当前台账结果（如需重放请用空状态启动服务）' })
            return sendJson(res, 200, { ok: true, reused: true, log, summary: svc.summary() })
          }
          runScenarioOn(svc, log)
          return sendJson(res, 200, { ok: true, log, summary: svc.summary() })
        }
        if (req.method === 'POST' && path === '/api/save') {
          const b = await readBody(req)
          const file = b.file ?? join(process.cwd(), 'data', 'project.json')
          await svc.save(file)
          return sendJson(res, 200, { ok: true, file })
        }

        return sendJson(res, 404, { error: `未知 API: ${req.method} ${path}` })
      }

      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Not Found')
    } catch (error) {
      sendJson(res, 400, { error: error.message, stack: process.env.DEBUG ? error.stack : undefined })
    }
  }
}

export function startServer(svc, { port = 8787, host = '127.0.0.1' } = {}) {
  const server = http.createServer(createHandler(svc))
  return new Promise((resolveServer, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      const address = server.address()
      resolveServer({ server, url: `http://${address.address}:${address.port}/` })
    })
  })
}
