/**
 * 本地执行引擎 —— 替换 platform-server 的 Jenkins job 层。
 * 任务执行单元 = taskgroups 中每个 tasks[].m 里的 shell 命令，本地子进程执行。
 * 保留原设计：任务池串行、同名任务防重入、状态机、日志落盘 + SSE 推送。
 */
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { all, get, run, audit, DATA_DIR } from './db.js'

export const STATUS = {
  INITING: 'INITING',
  RUNNING: 'RUNNING',
  SUCCESS: 'SUCCESS',
  FAIL: 'FAIL',
  STOPPED: 'STOPPED',
  ERR: 'ERR',
  COMPLETED: 'COMPLETED',
}

// 运行中任务缓存：histask.id -> { child, status, stopFlag }
const runningTasks = new Map()
// 串行任务队列
const taskQueue = []
let queueDraining = false
// SSE 订阅者：Set<Response 写入函数>
const logSubscribers = new Map() // histaskId -> Set<(chunk)=>void>
const stateSubscribers = new Set() // 全局状态变更广播

/** 订阅某次任务的日志。返回取消订阅函数。 */
export function subscribeLog(histaskId, fn) {
  if (!logSubscribers.has(histaskId)) logSubscribers.set(histaskId, new Set())
  logSubscribers.get(histaskId).add(fn)
  return () => logSubscribers.get(histaskId)?.delete(fn)
}

/** 订阅全局状态变更（任务/流水线列表刷新）。 */
export function subscribeState(fn) {
  stateSubscribers.add(fn)
  return () => stateSubscribers.delete(fn)
}

function broadcastState(event) {
  for (const fn of stateSubscribers) {
    try { fn(event) } catch { /* 忽略单个订阅者异常 */ }
  }
}

function emitLog(histaskId, chunk) {
  const set = logSubscribers.get(histaskId)
  if (set) for (const fn of set) {
    try { fn(chunk) } catch { /* ignore */ }
  }
}

function logPath(histask) {
  const dir = join(DATA_DIR, 'logs')
  mkdirSync(dir, { recursive: true })
  const safe = String(histask.name || 'task').replace(/[\\/:*?"<>|]/g, '_')
  return join(dir, `${safe}_${histask.id}.log`)
}

/**
 * 解析任务的执行命令序列。
 * 兼容原模型：taskgroups = [{ name, runway, tasks:[{name,type,m,...}] }]
 * 每个 task.m 是 shell 脚本字符串；也兼容 param.script / param.command。
 */
export function resolveCommands(task, extraParam = {}) {
  const commands = []
  let groups = []
  try { groups = JSON.parse(task.taskgroups || '[]') } catch { groups = [] }
  for (const g of groups) {
    if (g.enabled === false) continue
    for (const t of (g.tasks || [])) {
      if (t.enabled === false) continue
      const script = t.m || t.script || t.command
      if (script && String(script).trim()) {
        commands.push({ name: t.name || 'step', script: String(script), runway: g.runway || 'serial' })
      }
    }
  }
  // 兼容 param 里的直接脚本
  let param = {}
  try { param = typeof task.param === 'string' ? JSON.parse(task.param || '{}') : (task.param || {}) } catch { param = {} }
  param = { ...param, ...extraParam }
  if (!commands.length && (param.script || param.command)) {
    commands.push({ name: 'script', script: String(param.script || param.command) })
  }
  // 变量替换：把 param 里的 key 作为环境变量注入在命令前
  return commands
}

function buildEnv(task, extraParam = {}) {
  const env = { ...process.env }
  let vars = []
  try {
    const raw = task.env || '[]'
    vars = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch { vars = [] }
  if (Array.isArray(vars)) {
    for (const v of vars) {
      if (v && v.key != null) env[String(v.key)] = String(v.value ?? '')
    }
  } else if (vars && typeof vars === 'object') {
    Object.assign(env, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, String(v)])))
  }
  let param = {}
  try { param = typeof task.param === 'string' ? JSON.parse(task.param || '{}') : (task.param || {}) } catch { param = {} }
  for (const [k, v] of Object.entries({ ...param, ...extraParam })) {
    if (typeof v !== 'object') env[String(k).toUpperCase()] = String(v)
  }
  env.TASK_NAME = String(task.name || '')
  env.TASK_ID = String(task.id || '')
  return env
}

/** 执行单条 shell 命令，返回 Promise<{code, output}>。 */
function runCommand(script, env, histaskId, onAbort, logFile) {
  return new Promise((resolve) => {
    // Windows 下用绝对路径，避免 cwd 切到其它盘符后 PATH 找不到 cmd.exe
    const shell = process.platform === 'win32'
      ? (process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe')
      : '/bin/sh'
    const args = process.platform === 'win32' ? ['/d', '/c', script] : ['-c', script]
    const child = spawn(shell, args, {
      env,
      // cwd 固定在 data/（C 盘）：Windows 下若 cwd 在 D 盘，PATH 查找 cmd.exe 会失败。
      // easytest 用例的工作目录由命令脚本内的 `cd /d` 前缀切换。
      cwd: DATA_DIR,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const rec = runningTasks.get(histaskId)
    if (rec) rec.child = child

    const push = (buf) => {
      const text = buf.toString('utf8')
      emitLog(histaskId, text)
      if (rec) rec.output += text
      if (logFile) { try { appendFileSync(logFile, text) } catch { /* ignore */ } }
    }
    child.stdout.on('data', push)
    child.stderr.on('data', push)

    const abortHandler = () => {
      try { child.kill() } catch { /* ignore */ }
    }
    onAbort(abortHandler)

    child.on('error', (err) => {
      emitLog(histaskId, `\n[executor] 启动失败: ${err.message}\n`)
      resolve({ code: -1, output: '' })
    })
    child.on('close', (code) => {
      resolve({ code: code ?? 0, output: '' })
    })
  })
}

/** 真正执行一个 histask（由队列调用）。 */
async function doRun(histaskId) {
  const rec = runningTasks.get(histaskId)
  if (!rec || rec.stopFlag) return

  const histask = get('SELECT * FROM histask WHERE id = ?', [histaskId])
  if (!histask) return
  const task = get('SELECT * FROM task WHERE name = ?', [histask.name])
  if (!task) {
    finish(histaskId, STATUS.ERR, '任务定义不存在')
    return
  }

  const started = Date.now()
  run(`UPDATE histask SET status=?, start_time=datetime('now') WHERE id=?`, [STATUS.RUNNING, histaskId])
  rec.status = STATUS.RUNNING
  broadcastState({ type: 'histask', action: 'update', id: histaskId })
  audit('任务', '开始执行', `${histask.name} (本地执行)`)

  const lf = logPath(histask)
  writeFileSync(lf, '')
  run('UPDATE histask SET log_file=? WHERE id=?', [lf, histaskId])
  const head = `[任务] ${histask.name} 开始执行 (本地)\n`
  emitLog(histaskId, head)
  appendFileSync(lf, head)

  const commands = resolveCommands(task)
  if (!commands.length) {
    emitLog(histaskId, '[executor] 未配置任何执行命令（taskgroups 为空且 param 无 script/command）\n')
    finish(histaskId, STATUS.SUCCESS)
    return
  }

  const env = buildEnv(task)
  let finalCode = 0
  for (let i = 0; i < commands.length; i++) {
    if (rec.stopFlag) break
    const cmd = commands[i]
    const stepHead = `\n[step ${i + 1}/${commands.length}] ${cmd.name}\n$ ${cmd.script}\n`
    emitLog(histaskId, stepHead)
    appendFileSync(lf, stepHead)
    let aborter = () => {}
    const { code } = await runCommand(cmd.script, env, histaskId, (fn) => { aborter = fn }, lf)
    appendFileSync(lf, `\n[step ${i + 1}] exit=${code}\n`)
    if (code !== 0) { finalCode = code; break }
  }

  if (rec.stopFlag) {
    finish(histaskId, STATUS.STOPPED)
  } else if (finalCode === 0) {
    finish(histaskId, STATUS.SUCCESS)
  } else {
    emitLog(histaskId, `\n[executor] 命令失败，退出码 ${finalCode}\n`)
    finish(histaskId, STATUS.FAIL, finalCode)
  }
}

function finish(histaskId, status, exitCode = 0) {
  const rec = runningTasks.get(histaskId)
  if (rec) { rec.status = status; rec.stopFlag = true }
  const duration = rec ? Date.now() - rec.started : 0
  run(`UPDATE histask SET status=?, exit_code=?, end_time=datetime('now'), duration_ms=?, stop_time=datetime('now') WHERE id=?`,
    [status, exitCode, duration, histaskId])
  runningTasks.delete(histaskId)
  const tail = `\n[任务] 结束，状态=${status}\n`
  emitLog(histaskId, tail)
  const row = get('SELECT log_file FROM histask WHERE id=?', [histaskId])
  if (row?.log_file) { try { appendFileSync(row.log_file, tail) } catch { /* ignore */ } }
  broadcastState({ type: 'histask', action: 'finish', id: histaskId, status })
  // 驱动流水线推进
  try { import('./pipeline.js').then(m => m.onTaskFinished(histaskId, status)) } catch { /* ignore */ }
}

/** 队列串行消费。 */
async function drainQueue() {
  if (queueDraining) return
  queueDraining = true
  while (taskQueue.length) {
    const id = taskQueue.shift()
    await doRun(id)
  }
  queueDraining = false
}

/**
 * 启动一次任务执行（创建 histask 并入队）。
 * @returns {{ok:boolean, error?:string, id?:number}}
 */
export function startTask(name, { env, param, runMode, owner, branch, pipelineId } = {}) {
  const task = get('SELECT * FROM task WHERE name = ?', [name])
  if (!task) return { ok: false, error: `任务[${name}]不存在` }

  // 防重入：同名任务存在 INITING/RUNNING 则拒绝
  const dup = get(`SELECT id FROM histask WHERE name=? AND status IN ('INITING','RUNNING') LIMIT 1`, [name])
  if (dup) return { ok: false, error: `任务[${name}]正在运行中，请勿重复启动` }

  const asJSON = (v, fallback) => {
    if (v == null || v === '') return fallback
    return typeof v === 'string' ? v : JSON.stringify(v)
  }
  const result = run(`INSERT INTO histask
    (name, project, owner, status, run_mode, branch, opj, env, taskgroups, param, pipeline)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [
    task.name, task.project, owner || (runMode === '定时任务' ? '定时任务' : (owner || '手动')),
    STATUS.INITING, runMode || '手动', branch || task.branch, task.opj,
    asJSON(env, task.env), task.taskgroups, asJSON(param, task.param), pipelineId || 0,
  ])
  const id = Number(result.lastInsertRowid)
  runningTasks.set(id, { child: null, status: STATUS.INITING, stopFlag: false, started: Date.now(), output: '' })
  broadcastState({ type: 'histask', action: 'create', id })
  taskQueue.push(id)
  drainQueue()
  return { ok: true, id }
}

/** 停止任务。 */
export function stopTask(histaskId) {
  const rec = runningTasks.get(histaskId)
  if (!rec) {
    run("UPDATE histask SET status=?, stop_time=datetime('now') WHERE id=? AND status IN ('INITING','RUNNING')",
      [STATUS.STOPPED, histaskId])
    return { ok: true }
  }
  rec.stopFlag = true
  if (rec.child) { try { rec.child.kill() } catch { /* ignore */ } }
  return { ok: true }
}

/** 查询任务是否在运行。 */
export function isRunning(histaskId) {
  return runningTasks.has(histaskId)
}

/** 读取任务日志全文。 */
export function readLog(histaskId) {
  const row = get('SELECT log_file FROM histask WHERE id=?', [histaskId])
  if (!row || !row.log_file) return ''
  try { return readFileSync(row.log_file, 'utf8') } catch { return '' }
}

export function runningCount() {
  return runningTasks.size
}
