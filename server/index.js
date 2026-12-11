/**
 * dsh-taskflow 本地服务主入口。
 * - 静态托管 platform-server 的 Vue3 dist（同源）
 * - /api/v1/* 业务 API
 * - /api/stream/log、/api/stream/state SSE
 * - 启动时恢复 cron 定时任务
 */
import http from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { join, extname, normalize, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openDB } from './db.js'
import { restore } from './scheduler.js'
import { handleApi, handleLogStream, handleStateStream } from './api/router.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
// 桌面程序打包后 public 位于 resources/ 下，由主进程通过 TASKFLOW_PUBLIC_DIR 指定。
const PUBLIC_DIR = process.env.TASKFLOW_PUBLIC_DIR
  ? resolve(process.env.TASKFLOW_PUBLIC_DIR)
  : resolve(join(__dirname, '..', 'public'))

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.eot': 'application/vnd.ms-fontobject',
  '.map': 'application/json', '.gz': 'application/gzip', '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm', '.mp4': 'video/mp4', '.webm': 'video/webm',
}

async function serveStatic(pathname, res) {
  let rel = decodeURIComponent(pathname)
  if (rel === '/' || rel === '') rel = '/index.html'
  const target = resolve(normalize(join(PUBLIC_DIR, rel)))
  if (target !== PUBLIC_DIR && !target.startsWith(PUBLIC_DIR + (process.platform === 'win32' ? '\\' : '/'))) {
    res.writeHead(403); res.end('Forbidden'); return
  }
  try {
    const s = await stat(target)
    if (!s.isFile()) throw new Error('not file')
    const body = await readFile(target)
    res.writeHead(200, { 'content-type': MIME[extname(target).toLowerCase()] || 'application/octet-stream' })
    res.end(body)
  } catch {
    // SPA fallback：非资源请求回退到 index.html
    try {
      const html = await readFile(join(PUBLIC_DIR, 'index.html'))
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
    } catch {
      res.writeHead(404); res.end('Not Found')
    }
  }
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    try {
      // SSE 日志流
      if (url.pathname === '/api/stream/log') return handleLogStream(req, res, url)
      if (url.pathname === '/api/stream/state') return handleStateStream(req, res)
      // 业务 API
      const handled = await handleApi(req, res, url)
      if (handled) return
      // 静态资源
      await serveStatic(url.pathname, res)
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: String(err?.stack || err) }))
    }
  })
}

/** 启动服务。返回 { port, server }。 */
export function startServer(port = 8899) {
  openDB()
  const restored = restore()
  const server = createServer()
  return new Promise((resolvePromise, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && port < 8910) {
        startServer(port + 1).then(resolvePromise, reject)
      } else reject(err)
    })
    server.listen(port, '127.0.0.1', () => {
      console.log(`[dsh-taskflow] 服务已启动: http://127.0.0.1:${server.address().port}`)
      console.log(`[dsh-taskflow] 已从数据库恢复 ${restored} 个定时任务`)
      resolvePromise({ port: server.address().port, server })
    })
  })
}

// 独立运行入口
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const argPort = parseInt(process.argv[2], 10)
  startServer(isNaN(argPort) ? 8899 : argPort).catch((e) => { console.error(e); process.exit(1) })
}
