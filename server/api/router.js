/**
 * API 路由 —— 对齐 platform-server 的 /api/v1/* 接口。
 * 用原生 http（无 express 依赖）。路由表按前缀匹配。
 */
import { all, get, run, audit } from '../db.js'
import { STATUS, startTask, stopTask, readLog, subscribeLog, subscribeState, runningCount } from '../executor.js'
import { startPipeline, stopPipeline } from '../pipeline.js'
import { validateCron, preview, syncTaskCron, syncPipeCron } from '../scheduler.js'
import { scanCases, getCase, ensureRunTask, EASYTEST_ROOT, PYTHON_BIN } from '../easytest.js'

const json = (res, data, code = 200) => {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
  })
  res.end(typeof data === 'string' ? data : JSON.stringify(data))
  return true // 标记请求已处理，避免主循环再走静态回退
}

const bodyOf = async (req) => {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  try { return JSON.parse(raw) } catch { return {} }
}

const qOf = (url) => Object.fromEntries(new URL(url, 'http://x').searchParams)

/** 通用分页助手。 */
function paginate(req, table, extraWhere = '', extraParams = [], order = 'id DESC') {
  const q = qOf(req.url)
  const page = Math.max(1, parseInt(q.page) || 1)
  const size = Math.min(500, Math.max(1, parseInt(q.size || q.limit) || 20))
  const offset = (page - 1) * size
  let where = extraWhere
  const params = [...extraParams]
  const keyword = q.keyword || q.name
  if (keyword && !where.includes('name LIKE')) {
    where += (where ? ' AND ' : ' WHERE ') + 'name LIKE ?'
    params.push(`%${keyword}%`)
  }
  const countSql = `SELECT COUNT(*) c FROM ${table}${where}`
  const total = get(countSql, params)?.c || 0
  const rows = all(`SELECT * FROM ${table}${where} ORDER BY ${order} LIMIT ? OFFSET ?`, [...params, size, offset])
  return { rows, total, page, size }
}

/** 通用 CRUD 工厂。 */
function crud(table, opts = {}) {
  return {
    list: (req) => {
      const pg = paginate(req, table, opts.where || '', opts.whereParams || [], opts.order)
      let rows = pg.rows
      if (opts.decorate) rows = rows.map(opts.decorate)
      return { code: 0, data: rows, total: pg.total, page: pg.page, size: pg.size }
    },
    get: (id) => {
      const row = get(`SELECT * FROM ${table} WHERE id=?`, [id])
      return row ? { code: 0, data: row } : { code: 1, message: 'not found' }
    },
    create: (body) => {
      const fields = Object.keys(body).filter(k => k !== 'id' && k !== 'created_at' && k !== 'updated_at')
      if (!fields.length) return { code: 1, message: 'empty body' }
      const sql = `INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`
      const r = run(sql, fields.map(k => {
        const v = body[k]
        return typeof v === 'object' ? JSON.stringify(v) : v
      }))
      audit(opts.module || table, '创建', body.name || '')
      return { code: 0, data: { id: Number(r.lastInsertRowid), ...body }, message: 'ok' }
    },
    update: (body) => {
      const id = body.id
      if (!id) return { code: 1, message: 'id required' }
      const fields = Object.keys(body).filter(k => !['id','created_at','updated_at'].includes(k))
      if (!fields.length) return { code: 0, message: 'ok' }
      const touch = fields.includes('updated_at') ? '' : ",updated_at=datetime('now')"
      const sql = `UPDATE ${table} SET ${fields.map(f => `${f}=?`).join(',')}${touch} WHERE id=?`
      run(sql, [...fields.map(k => {
        const v = body[k]
        return typeof v === 'object' ? JSON.stringify(v) : v
      }), id])
      audit(opts.module || table, '更新', body.name || String(id))
      return { code: 0, message: 'ok' }
    },
    remove: (id) => {
      run(`DELETE FROM ${table} WHERE id=?`, [id])
      audit(opts.module || table, '删除', String(id))
      return { code: 0, message: 'ok' }
    },
  }
}

const projectApi = crud('project', { module: '项目' })
const envApi = crud('env', { module: '环境' })
const testcaseApi = crud('testcase', { module: '用例' })
const bugApi = crud('bug', { module: '缺陷' })
const nodeApi = crud('node', { module: '节点' })
const taskApi = crud('task', { module: '任务', order: 'id DESC' })
const pipeApi = crud('pipeline', { module: '流水线', order: 'id DESC' })

/** 装饰任务/流水线：填充运行状态（空闲/运行中）。 */
function decorateRunStatus(table, hisTable) {
  return (row) => {
    const running = get(`SELECT 1 FROM ${hisTable} WHERE name=? AND status IN ('INITING','RUNNING') LIMIT 1`, [row.name])
    return { ...row, status: running ? 'RUNNING' : 'IDLE', run_status: running ? 'RUNNING' : 'IDLE' }
  }
}
taskApi.decorate = decorateRunStatus('task', 'histask')
pipeApi.decorate = decorateRunStatus('pipeline', 'hispipe')

/**
 * 主分发器。返回 true 表示已处理。
 */
export async function handleApi(req, res, url) {
  const path = url.pathname
  const method = req.method
  const q = qOf(req.url)

  // 统一规范化 GORM 风格响应：前端 MSuccess 判断 res.status===200 + data.message/msg
  // 我们的 json() 直接返回业务对象；前端 axios 拿 response.status=200，response.data 即对象。
  // 因此错误也用 HTTP 200 包裹 code/message，避免前端弹 axios error。

  // ===== EasyTest(Python) 用例扫描 / 运行 =====
  if (path === '/api/v1/easytest/config') {
    return json(res, { code: 0, data: { root: EASYTEST_ROOT, python: PYTHON_BIN } })
  }
  if (path === '/api/v1/easytest/scan' && method === 'POST') {
    try {
      const r = scanCases()
      return json(res, { code: 0, data: r, message: `扫描完成：${r.scanned} 个用例` })
    } catch (e) {
      return json(res, { code: 1, message: `扫描失败：${e.message}` })
    }
  }
  if (path === '/api/v1/easytest/run' && method === 'POST') {
    const b = await bodyOf(req)
    let ids = b.ids || (b.id != null ? [b.id] : [])
    if (typeof ids === 'string') ids = ids.split(',').map(s => s.trim()).filter(Boolean)
    if (!ids.length) return json(res, { code: 1, message: '请选择要运行的用例' })
    const cases = []
    for (const id of ids) {
      const c = getCase(id)
      if (c) cases.push(c)
    }
    if (!cases.length) return json(res, { code: 1, message: '未找到对应用例' })
    const runMode = b.run_mode === '定时任务' ? '定时任务' : '手动'
    const taskName = b.task_name || `EasyTest_${cases.length}用例_${Date.now()}`
    const { name } = ensureRunTask(cases, { name: taskName, collectOnly: !!b.collect_only })
    const r = startTask(name, { runMode, owner: b.owner || '手动', param: { CASE_IDS: ids.join(',') } })
    return json(res, r.ok
      ? { code: 0, data: { id: r.id, name, cases: cases.map(c => ({ id: c.id, name: c.name, selector: c.trace })) }, message: '已启动' }
      : { code: 1, message: r.error })
  }

  // ===== 状态/握手 =====
  if (path === '/api/v1/info' || path === '/api/workbench/info') {
    return json(res, { name: 'dsh-taskflow', version: '1.0.0', running: runningCount() })
  }
  if (path === '/api/v1/dashboard/stats') {
    return json(res, {
      task: get('SELECT COUNT(*) c FROM task')?.c || 0,
      pipeline: get('SELECT COUNT(*) c FROM pipeline')?.c || 0,
      histask: get('SELECT COUNT(*) c FROM histask')?.c || 0,
      hispipe: get('SELECT COUNT(*) c FROM hispipe')?.c || 0,
      running: runningCount(),
      testcase: get('SELECT COUNT(*) c FROM testcase')?.c || 0,
      bug: get('SELECT COUNT(*) c FROM bug')?.c || 0,
    })
  }

  // ===== 登录（本地模式：任意账号密码直接放行） =====
  if (path === '/api/v1/login' && method === 'POST') {
    return json(res, {
      code: 0, message: 'ok',
      data: {
        token: 'local-mode-token',
        username: 'admin', name: 'admin', role: '超级管理员', roles: ['超级管理员'],
        menus: [], authorities: [], projects: [],
      },
    })
  }
  if (path === '/api/v1/logout') return json(res, { code: 0, message: 'ok' })
  if (path === '/api/v1/user/me' || path === '/api/v1/user/info' || (path === '/api/v1/user' && method === 'GET')) {
    return json(res, { id: 1, username: 'admin', name: 'admin', role: '超级管理员', roles: ['超级管理员'] })
  }
  if (path === '/api/v1/user' && method === 'POST') {
    return json(res, { code: 0, data: { token: 'local-mode-token' }, message: 'ok' })
  }
  if (path === '/api/v1/user/me/token') return json(res, { code: 0, data: 'local-mode-token' })
  if (path === '/api/v1/user/list') return json(res, { code: 0, data: [{ id: 1, username: 'admin', role: '超级管理员' }], total: 1 })

  // ===== cron 校验/预览（对齐你之前修的 bug） =====
  if (path === '/api/v1/cron/validate' || path === '/api/v1/task/cron/validate') {
    const body = method === 'POST' ? await bodyOf(req) : q
    return json(res, validateCron(body.spec || body.cron || ''))
  }
  if (path === '/api/v1/cron/preview' || path === '/api/v1/task/cron/preview') {
    const body = method === 'POST' ? await bodyOf(req) : q
    return json(res, { next: preview(body.spec || body.cron || '') })
  }

  // ===== 任务 =====
  if (path === '/api/v1/task') {
    if (method === 'GET') return json(res, taskApi.list(req))
    if (method === 'POST') { const r = taskApi.create(await bodyOf(req)); syncTaskCron(r.data?.name); return json(res, r) }
    if (method === 'PUT') { const b = await bodyOf(req); const r = taskApi.update(b); syncTaskCron(b.name); return json(res, r) }
  }
  if (path === '/api/v1/task/run' && method === 'PUT') {
    const b = await bodyOf(req)
    const r = startTask(b.name, { env: b.env, param: b.param, branch: b.branch, runMode: b.run_mode || '手动', owner: b.owner })
    return json(res, r.ok ? { code: 0, data: { id: r.id }, message: '已启动' } : { code: 1, message: r.error })
  }
  if (path === '/api/v1/task/retry' && method === 'POST') {
    const b = await bodyOf(req)
    const prev = b.id ? get('SELECT * FROM histask WHERE id=?', [b.id]) : null
    const r = startTask(b.name || prev?.name, { env: b.env || prev?.env, param: b.param || prev?.param })
    return json(res, r.ok ? { code: 0, data: { id: r.id }, message: '已重试' } : { code: 1, message: r.error })
  }
  if (path === '/api/v1/task/switch' && method === 'PUT') {
    const b = await bodyOf(req)
    run('UPDATE task SET switch=? WHERE name=?', [b.switch ? 1 : 0, b.name])
    syncTaskCron(b.name)
    return json(res, { code: 0, message: 'ok' })
  }
  if (path === '/api/v1/task/copy' && method === 'POST') {
    const b = await bodyOf(req)
    const src = b.id ? get('SELECT * FROM task WHERE id=?', [b.id]) : get('SELECT * FROM task WHERE name=?', [b.name])
    if (!src) return json(res, { code: 1, message: '源任务不存在' })
    const { id, created_at, updated_at, ...rest } = src
    rest.name = b.name || `${src.name}_copy`
    const fields = Object.keys(rest)
    const r = run(`INSERT INTO task (${fields.join(',')}) VALUES (${fields.map(()=>'?').join(',')})`, fields.map(k => rest[k]))
    return json(res, { code: 0, data: { id: Number(r.lastInsertRowid) }, message: 'ok' })
  }
  if (path.startsWith('/api/v1/task/') && /^\d+$/.test(path.split('/').pop())) {
    const id = path.split('/').pop()
    if (method === 'DELETE') return json(res, taskApi.remove(id))
  }
  if (path.startsWith('/api/v1/task/') && method === 'GET' && path !== '/api/v1/task/status') {
    const name = decodeURIComponent(path.slice('/api/v1/task/'.length))
    if (name && !/^\d+$/.test(name)) return json(res, { code: 0, data: get('SELECT * FROM task WHERE name=?', [name]) || {} })
  }

  // ===== 流水线 =====
  if (path === '/api/v1/pipeline') {
    if (method === 'GET') return json(res, pipeApi.list(req))
    if (method === 'POST') { const r = pipeApi.create(await bodyOf(req)); syncPipeCron(r.data?.name); return json(res, r) }
    if (method === 'PUT') { const b = await bodyOf(req); const r = pipeApi.update(b); syncPipeCron(b.name); return json(res, r) }
  }
  if (path === '/api/v1/pipeline/run' && method === 'PUT') {
    const b = await bodyOf(req)
    const r = await startPipeline(b.name, { env: b.env, param: b.param, branch: b.branch, runMode: b.run_mode || '手动', owner: b.owner })
    return json(res, r.ok ? { code: 0, data: { id: r.id }, message: '已启动' } : { code: 1, message: r.error })
  }
  if (path === '/api/v1/pipeline/switch' && method === 'PUT') {
    const b = await bodyOf(req)
    run('UPDATE pipeline SET switch=? WHERE name=?', [b.switch ? 1 : 0, b.name])
    syncPipeCron(b.name)
    return json(res, { code: 0, message: 'ok' })
  }
  if (path === '/api/v1/pipeline/copy' && method === 'POST') {
    const b = await bodyOf(req)
    const src = b.id ? get('SELECT * FROM pipeline WHERE id=?', [b.id]) : get('SELECT * FROM pipeline WHERE name=?', [b.name])
    if (!src) return json(res, { code: 1, message: '源流水线不存在' })
    const { id, created_at, updated_at, ...rest } = src
    rest.name = b.name || `${src.name}_copy`
    const fields = Object.keys(rest)
    const r = run(`INSERT INTO pipeline (${fields.join(',')}) VALUES (${fields.map(()=>'?').join(',')})`, fields.map(k => rest[k]))
    return json(res, { code: 0, data: { id: Number(r.lastInsertRowid) }, message: 'ok' })
  }
  if (path.startsWith('/api/v1/pipeline/') && /^\d+$/.test(path.split('/').pop())) {
    const id = path.split('/').pop()
    if (method === 'DELETE') return json(res, pipeApi.remove(id))
  }
  if (path.startsWith('/api/v1/pipeline/') && method === 'GET') {
    const name = decodeURIComponent(path.slice('/api/v1/pipeline/'.length))
    if (name && !/^\d+$/.test(name)) return json(res, { code: 0, data: get('SELECT * FROM pipeline WHERE name=?', [name]) || {} })
  }

  // ===== 历史任务 / 历史流水线 =====
  if (path === '/api/v1/histask') return json(res, paginateResult(req, 'histask'))
  if (path === '/api/v1/hispipe') return json(res, paginateResult(req, 'hispipe'))
  if (path.startsWith('/api/v1/histask/')) {
    const rest = path.slice('/api/v1/histask/'.length)
    const parts = rest.split('/')
    const name = decodeURIComponent(parts[0])
    if (parts[1] === 'stop' && method === 'PUT') {
      const b = await bodyOf(req)
      return json(res, stopTask(b.id || q.id))
    }
    if (parts[1] === 'log') return json(res, { code: 0, data: readLog(parts[0] || q.id) })
    if (parts[1] === 'analysis') return json(res, analysisHandler('histask', name, parts[2], method, await bodyOf(req)))
    return json(res, { code: 0, data: get('SELECT * FROM histask WHERE name=? ORDER BY id DESC LIMIT 1', [name]) || {} })
  }
  if (path.startsWith('/api/v1/hispipe/')) {
    const rest = path.slice('/api/v1/hispipe/'.length)
    const parts = rest.split('/')
    if (parts[0] === 'stop' && method === 'PUT') { const b = await bodyOf(req); return json(res, await stopPipeline(b.id || q.id)) }
    if (parts[1] === 'analysis') return json(res, analysisHandler('hispipe', parts[0], parts[2], method, await bodyOf(req)))
    if (/^\d+$/.test(parts[0])) return json(res, { code: 0, data: get('SELECT * FROM hispipe WHERE id=?', [parts[0]]) || {} })
  }

  // ===== 任务执行状态轮询 =====
  if (path === '/api/v1/task/status' || path === '/api/v1/histask/status') {
    const id = q.id || (await bodyOf(req)).id
    const row = get('SELECT id,name,status,exit_code,duration_ms FROM histask WHERE id=?', [id])
    return json(res, { code: 0, data: row || {} })
  }

  // ===== 用例 / 缺陷 / 项目 / 环境 / 节点 =====
  const crudMap = {
    '/api/v1/testcase': testcaseApi, '/api/v1/hiscase': testcaseApi,
    '/api/v1/bug': bugApi, '/api/v1/project': projectApi,
    '/api/v1/env': envApi, '/api/v1/node': nodeApi,
    '/api/v1/hardware': nodeApi,
  }
  for (const [prefix, api] of Object.entries(crudMap)) {
    if (path === prefix) {
      if (method === 'GET') return json(res, api.list(req))
      if (method === 'POST') return json(res, api.create(await bodyOf(req)))
      if (method === 'PUT') return json(res, api.update(await bodyOf(req)))
    }
    if (path.startsWith(prefix + '/') && /^\d+$/.test(path.split('/').pop()) && method === 'DELETE') {
      return json(res, api.remove(path.split('/').pop()))
    }
    if (path.startsWith(prefix + '/') && method === 'GET') {
      const id = path.split('/').pop()
      if (/^\d+$/.test(id)) return json(res, api.get(id))
    }
  }

  // 用例菜单/模块/标签 —— 基于扫描入库的 module 字段构建树
  if (path.match(/^\/api\/v1\/testcase\/(menu|meau|module)(\/tree)?$/)) {
    const isTree = path.endsWith('/tree')
    const proj = q.project || ''
    const rows = all("SELECT DISTINCT module FROM testcase WHERE module IS NOT NULL AND module<>''" + (proj ? ' AND project=?' : ''), proj ? [proj] : [])
    // 收集所有层级目录（common/testcases/protocol/cifs -> common, common/testcases, ...）
    const names = new Set()
    for (const r of rows) {
      const segs = String(r.module).split('/')
      for (let i = 1; i <= segs.length; i++) names.add(segs.slice(0, i).join('/'))
    }
    const sorted = [...names].sort()
    const idOf = new Map(sorted.map((n, i) => [n, i + 1]))
    const list = sorted.map((n) => {
      const parentPath = n.includes('/') ? n.split('/').slice(0, -1).join('/') : ''
      return { id: idOf.get(n), name: n.split('/').pop(), father: parentPath ? idOf.get(parentPath) : -1, path: n }
    })
    if (isTree) {
      const nodeMap = new Map(sorted.map(n => [n, { id: idOf.get(n), name: n.split('/').pop(), childs: [] }]))
      const roots = []
      for (const n of sorted) {
        const node = nodeMap.get(n)
        const parentPath = n.includes('/') ? n.split('/').slice(0, -1).join('/') : ''
        if (parentPath && nodeMap.has(parentPath)) nodeMap.get(parentPath).childs.push(node)
        else roots.push(node)
      }
      return json(res, { code: 0, data: roots })
    }
    return json(res, { code: 0, data: list.map(({path, ...m}) => m), total: list.length })
  }
  if (path === '/api/v1/mark' || path === '/api/v1/tool/menu') {
    return json(res, { code: 0, data: all("SELECT DISTINCT module name FROM testcase WHERE module<>''"), total: 0 })
  }

  // ===== 审计日志 =====
  if (path === '/api/v1/log') return json(res, paginateResult(req, 'audit_log', 'id DESC'))

  // ===== 任务系统（自定义）—— 复用 task 表 =====
  if (path === '/api/v1/task_system') {
    if (method === 'GET') return json(res, paginateResult(req, 'task'))
    if (method === 'POST') return json(res, taskApi.create(await bodyOf(req)))
    if (method === 'PUT') return json(res, taskApi.update(await bodyOf(req)))
  }
  if (path.startsWith('/api/v1/task_system/') && method === 'DELETE') return json(res, taskApi.remove(path.split('/').pop()))

  // ===== Jenkins 相关 —— 本地模式返回空/健康，避免前端报错 =====
  if (path.startsWith('/api/v1/jenkins/') || path === '/api/v1/jenkins/jobs') {
    return json(res, { code: 0, data: [], total: 0, status: 'local-mode' })
  }

  // ===== GitLab —— 本地模式返回空 =====
  if (path.startsWith('/api/v1/gitlab/')) {
    if (method === 'GET') return json(res, { code: 0, data: [], total: 0 })
    return json(res, { code: 0, message: 'ok' })
  }

  // ===== 性能/硬件/FIO/NFS —— 返回空占位 =====
  if (path.match(/^\/api\/v1\/(performance|fio|nfs|hardware)/)) {
    if (method === 'GET') return json(res, { code: 0, data: [], total: 0 })
    return json(res, { code: 0, message: 'ok' })
  }

  // 未匹配的 api 请求：返回空成功，避免前端整体崩溃
  if (path.startsWith('/api/')) {
    return json(res, { code: 0, data: method === 'GET' ? [] : {}, total: 0, message: 'ok (local-mode stub)' })
  }
  return false
}

function paginateResult(req, table, order = 'id DESC') {
  const pg = paginate(req, table, '', [], order)
  return { code: 0, data: pg.rows, total: pg.total, page: pg.page, size: pg.size }
}

function analysisHandler(targetType, targetId, sub, method, body) {
  if (sub === 'trigger' && method === 'POST') {
    run('DELETE FROM analysis WHERE target_type=? AND target_id=?', [targetType, targetId])
    run('INSERT INTO analysis (target_type,target_id,status) VALUES (?,?,?)', [targetType, targetId, 'pending'])
    return { code: 0, message: '分析已触发' }
  }
  if (sub === 'status') {
    const row = get('SELECT status FROM analysis WHERE target_type=? AND target_id=? ORDER BY id DESC LIMIT 1', [targetType, targetId])
    return { code: 0, data: { status: row?.status || 'idle' } }
  }
  if (sub === 'log') return { code: 0, data: get('SELECT log FROM analysis WHERE target_type=? AND target_id=? ORDER BY id DESC LIMIT 1', [targetType, targetId])?.log || '' }
  const row = get('SELECT * FROM analysis WHERE target_type=? AND target_id=? ORDER BY id DESC LIMIT 1', [targetType, targetId])
  return { code: 0, data: row || { status: 'idle', result: '{}' } }
}

/** SSE 日志流。 */
export function handleLogStream(req, res, url) {
  const q = qOf(req.url)
  const id = q.id || url.pathname.split('/').pop()
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'connection': 'keep-alive',
    'access-control-allow-origin': '*',
  })
  res.write(`data: ${JSON.stringify({ type: 'log', chunk: readLog(id) })}\n\n`)
  const unsub = subscribeLog(Number(id) || id, (chunk) => {
    try { res.write(`data: ${JSON.stringify({ type: 'log', chunk })}\n\n`) } catch { /* ignore */ }
  })
  const keep = setInterval(() => { try { res.write(': ping\n\n') } catch { /* ignore */ } }, 15000)
  req.on('close', () => { clearInterval(keep); unsub(); try { res.end() } catch { /* ignore */ } })
}

/** SSE 全局状态流。 */
export function handleStateStream(req, res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'connection': 'keep-alive',
    'access-control-allow-origin': '*',
  })
  res.write(`data: ${JSON.stringify({ type: 'state', event: 'connected' })}\n\n`)
  const unsub = subscribeState((event) => {
    try { res.write(`data: ${JSON.stringify({ type: 'state', event })}\n\n`) } catch { /* ignore */ }
  })
  const keep = setInterval(() => { try { res.write(': ping\n\n') } catch { /* ignore */ } }, 15000)
  req.on('close', () => { clearInterval(keep); unsub(); try { res.end() } catch { /* ignore */ } })
}
