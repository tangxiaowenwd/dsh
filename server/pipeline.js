/**
 * 流水线编排层 —— 对齐 platform-server 的 Groups / LoopBody / Independent。
 * - runway: serial（串行）/ parallel（并行）
 * - strategy: 失败策略 fail-fast / continue / retry
 * - LoopBody 循环体串行；Independent 独立节点
 */
import { all, get, run, audit } from './db.js'
import { startTask, STATUS } from './executor.js'

// 运行中的流水线实例：hisPipeId -> { stage, tasks, status }
const runningPipes = new Map()
// histask.id -> { pipeId, kind, index, ... } 用于推进
const taskBinding = new Map()

function parseJSON(raw, fallback) {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw
    return v ?? fallback
  } catch { return fallback }
}

/** 启动一条流水线。 */
export async function startPipeline(name, { env, param, runMode, owner, branch } = {}) {
  const pipe = get('SELECT * FROM pipeline WHERE name=?', [name])
  if (!pipe) return { ok: false, error: `流水线[${name}]不存在` }

  const dup = get(`SELECT id FROM hispipe WHERE name=? AND status IN ('INITING','RUNNING') LIMIT 1`, [name])
  if (dup) return { ok: false, error: `流水线[${name}]正在运行中` }

  const result = run(`INSERT INTO hispipe (name, project, owner, status, start_time) VALUES (?,?,?,?,datetime('now'))`,
    [pipe.name, pipe.project, owner || (runMode === '定时任务' ? '定时任务' : '手动'), 'INITING'])
  const pipeId = Number(result.lastInsertRowid)
  audit('流水线', '启动', pipe.name)

  const groups = parseJSON(pipe.taskgroups, [])
  const loopBody = parseJSON(pipe.loop_body, [])
  const independent = parseJSON(pipe.independent, [])
  const nodeCount = [...groups, ...loopBody, ...independent].reduce((n, g) => n + (g.tasks?.length || 0), 0)
  run('UPDATE hispipe SET task_count=? WHERE id=?', [nodeCount, pipeId])

  runningPipes.set(pipeId, {
    name, pipeId, status: 'RUNNING', stages: [], current: 0,
    plan: buildPlan(groups, loopBody, independent), failed: false,
    stageTaskIndex: 0, stageIds: [], running: 0,
  })
  run("UPDATE hispipe SET status='RUNNING' WHERE id=?", [pipeId])
  await advance(pipeId)
  return { ok: true, id: pipeId }
}

/** 把三种结构摊平成有序阶段计划。 */
function buildPlan(groups, loopBody, independent) {
  const plan = []
  for (const g of groups || []) {
    if (g.enabled === false) continue
    plan.push({ kind: 'group', runway: g.runway || 'serial', strategy: g.strategy || 'fail-fast',
      tasks: (g.tasks || []).filter(t => t.enabled !== false).map(t => ({ name: t.name, param: t.param })) })
  }
  for (const l of loopBody || []) {
    if (l.enabled === false) continue
    plan.push({ kind: 'loop', runway: 'serial', strategy: l.strategy || 'fail-fast',
      tasks: (l.tasks || []).filter(t => t.enabled !== false).map(t => ({ name: t.name, param: t.param })) })
  }
  for (const ind of independent || []) {
    if (ind.enabled === false) continue
    plan.push({ kind: 'independent', runway: ind.runway || 'parallel', strategy: ind.strategy || 'continue',
      tasks: (ind.tasks || []).filter(t => t.enabled !== false).map(t => ({ name: t.name, param: t.param })) })
  }
  return plan
}

/** 推进到下一阶段。串行阶段逐个启动；并行阶段一次性启动。 */
async function advance(pipeId) {
  const ctx = runningPipes.get(pipeId)
  if (!ctx) return
  if (ctx.current >= ctx.plan.length) {
    const result = ctx.failed ? 'FAIL' : 'PASS'
    run(`UPDATE hispipe SET status=?, result=?, end_time=datetime('now') WHERE id=?`, ['COMPLETED', result, pipeId])
    ctx.status = 'COMPLETED'
    runningPipes.delete(pipeId)
    return
  }
  const stage = ctx.plan[ctx.current]

  if (stage.runway === 'parallel') {
    // 并行阶段：一次性启动全部（仅首次进入时）
    if (ctx.stageIds.length === 0) {
      for (const t of stage.tasks) {
        if (!t || !t.name) continue
        const r = startTask(t.name, {
          runMode: '流水线', owner: `流水线:${ctx.name}`, pipelineId: pipeId,
          param: { ...(ctx.branch ? { BRANCH: ctx.branch } : {}), ...(typeof t.param === 'object' ? t.param : {}) },
        })
        if (r.ok) {
          ctx.stageIds.push(r.id)
          taskBinding.set(r.id, { pipeId, stageIndex: ctx.current })
        } else if (stage.strategy === 'fail-fast') {
          ctx.failed = true
        }
      }
      ctx.running = ctx.stageIds.length
      if (ctx.running === 0) { ctx.current++; return advance(pipeId) }
    }
    return
  }

  // 串行阶段：逐个启动，上一个完成后才启动下一个
  if (ctx.running === 0 && ctx.stageTaskIndex < stage.tasks.length) {
    const t = stage.tasks[ctx.stageTaskIndex]
    ctx.stageTaskIndex++ // 启动即递增，避免同一任务被反复启动
    if (t && t.name) {
      const r = startTask(t.name, {
        runMode: '流水线', owner: `流水线:${ctx.name}`, pipelineId: pipeId,
        param: { ...(ctx.branch ? { BRANCH: ctx.branch } : {}), ...(typeof t.param === 'object' ? t.param : {}) },
      })
      if (r.ok) {
        ctx.stageIds.push(r.id)
        taskBinding.set(r.id, { pipeId, stageIndex: ctx.current })
        ctx.running = 1
        return
      }
      ctx.failed = true // 无法启动视为失败
      return advance(pipeId) // 继续尝试下一个
    }
    // 空任务名跳过，继续下一个
    return advance(pipeId)
  }
  if (ctx.running > 0) return
  // 本阶段结束
  ctx.current++; ctx.stageTaskIndex = 0; ctx.stageIds = []; ctx.running = 0
  return advance(pipeId)
}

/** 由 executor 在任务终态时回调。 */
export async function onTaskFinished(histaskId, status) {
  const binding = taskBinding.get(histaskId)
  if (!binding) return
  taskBinding.delete(histaskId)
  const ctx = runningPipes.get(binding.pipeId)
  if (!ctx) return
  const stage = ctx.plan[binding.stageIndex]
  if (!stage) return
  if (status !== STATUS.SUCCESS && status !== STATUS.COMPLETED) {
    ctx.failed = true
    // fail-fast：跳过本阶段剩余任务
    if (stage.strategy === 'fail-fast' && stage.runway !== 'parallel') {
      ctx.stageTaskIndex = stage.tasks.length
    }
  }
  ctx.running = Math.max(0, ctx.running - 1)
  if (ctx.running > 0) return // 并行阶段仍有任务在跑

  // 本阶段是否还有未执行的串行子任务
  if (stage.runway !== 'parallel' && ctx.stageTaskIndex < stage.tasks.length) {
    return advance(binding.pipeId)
  }
  // 进入下一阶段
  ctx.current++; ctx.stageTaskIndex = 0; ctx.stageIds = []; ctx.running = 0
  await advance(binding.pipeId)
}

/** 停止流水线及其下所有任务。 */
export async function stopPipeline(pipeId) {
  const ctx = runningPipes.get(pipeId)
  if (!ctx) {
    run("UPDATE hispipe SET status='STOPPED', end_time=datetime('now') WHERE id=?", [pipeId])
    return { ok: true }
  }
  const { stopTask } = await import('./executor.js')
  for (const id of (ctx.stageIds || [])) stopTask(id)
  for (const [tid, b] of taskBinding) if (b.pipeId === pipeId) stopTask(tid)
  run("UPDATE hispipe SET status='STOPPED', end_time=datetime('now') WHERE id=?", [pipeId])
  runningPipes.delete(pipeId)
  return { ok: true }
}

/** 查询流水线运行状态。 */
export function pipelineRunStatus(pipeId) {
  const ctx = runningPipes.get(pipeId)
  return ctx ? ctx.status : null
}
