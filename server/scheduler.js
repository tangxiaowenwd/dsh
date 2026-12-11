/**
 * Cron 调度层 —— 对齐 platform-server/pkg/cron 与 WatchTaskCron/WatchPipeCron。
 * 自实现 5/6 字段 cron（秒级），零外部依赖；支持重启后从 DB 恢复定时任务。
 */
import { all, get } from './db.js'
import { startTask } from './executor.js'

// 运行中调度：key -> { timer, nextTimes }
const jobs = new Map()

/**
 * cron 归一化：对齐原 normalizeCron。
 * - 5 字段（分 时 日 月 周）→ 前补 "0 "（秒）
 * - 7 字段（秒 分 时 日 月 周 年）→ 取前 6
 * - "?" 替换为 "*"
 * - 支持步长 N（如每 5 分钟）、逗号列表、范围 a-b、以及月份/星期的英文缩写
 */
export function normalizeCron(spec) {
  if (!spec || typeof spec !== 'string') return ''
  let fields = spec.trim().split(/\s+/)
  if (fields.length === 5) fields = ['0', ...fields]
  else if (fields.length >= 7) fields = fields.slice(0, 6)
  return fields.map(f => f.replace(/\?/g, '*')).join(' ')
}

const MONTH_MAP = { jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12 }
const DOW_MAP = { sun:0,mon:1,tue:2,wed:3,thu:4,fri:5,sat:6 }

/** 解析单个字段为 Set<number>。field: 0-59 或 23 或 1-12 或 0-6 或星号或带步长或列表。 */
function parseField(field, min, max, map) {
  const result = new Set()
  for (let part of String(field).split(',')) {
    part = part.trim().toLowerCase()
    if (!part) continue
    let step = 1
    if (part.includes('/')) {
      const [base, s] = part.split('/')
      step = parseInt(s, 10) || 1
      part = base
    }
    let start, end
    if (part === '*' || part === '') { start = min; end = max }
    else if (part.includes('-')) {
      const [a, b] = part.split('-')
      start = map ? (map[a] ?? parseInt(a, 10)) : parseInt(a, 10)
      end = map ? (map[b] ?? parseInt(b, 10)) : parseInt(b, 10)
    } else {
      const v = map ? (map[part] ?? parseInt(part, 10)) : parseInt(part, 10)
      if (isNaN(v)) continue
      start = v
      end = step > 1 ? max : v
    }
    if (isNaN(start) || isNaN(end)) continue
    for (let i = start; i <= end; i += step) {
      if (i >= min && i <= max) result.add(i)
    }
  }
  return result
}

/** 校验 cron 表达式合法性（供 API validate 用）。支持步长与多余空格。 */
export function validateCron(spec) {
  const norm = normalizeCron(spec)
  const f = norm.split(' ')
  if (f.length !== 6) return { valid: false, error: '需 5 或 6 个字段', normalized: norm }
  const ranges = [[0,59],[0,59],[0,23],[1,31],[1,12],[0,7]]
  const maps = [null,null,null,null,MONTH_MAP,DOW_MAP]
  for (let i = 0; i < 6; i++) {
    const set = parseField(f[i], ranges[i][0], ranges[i][1], maps[i])
    if (set.size === 0) return { valid: false, error: `第 ${i+1} 字段无效: ${f[i]}`, normalized: norm }
  }
  return { valid: true, normalized: norm }
}

/** 计算下一次触发时间（从 now 之后，最多向前扫描 2 年）。 */
export function nextFireTime(spec, after = new Date()) {
  const norm = normalizeCron(spec)
  if (!norm) return null
  const f = norm.split(' ')
  if (f.length !== 6) return null
  const secs = parseField(f[0], 0, 59)
  const mins = parseField(f[1], 0, 59)
  const hours = parseField(f[2], 0, 23)
  const days = parseField(f[3], 1, 31)
  const months = parseField(f[4], 1, 12, MONTH_MAP)
  const dows = parseField(f[5], 0, 7, DOW_MAP)

  const t = new Date(after.getTime())
  t.setSeconds(t.getSeconds() + 1)
  t.setMilliseconds(0)
  const limit = new Date(t.getTime() + 2 * 365 * 86400 * 1000)
  while (t < limit) {
    if (!months.has(t.getMonth() + 1)) { t.setMonth(t.getMonth() + 1); t.setDate(1); t.setHours(0,0,0,0); continue }
    if (!days.has(t.getDate()) || (dows.size && !dows.has(t.getDay()) && !dows.has(0) && !dows.has(7) && f[5] !== '*')) {
      t.setDate(t.getDate() + 1); t.setHours(0,0,0,0); continue
    }
    if (!hours.has(t.getHours())) { t.setHours(t.getHours() + 1, 0, 0, 0); continue }
    if (!mins.has(t.getMinutes())) { t.setMinutes(t.getMinutes() + 1, 0, 0); continue }
    if (!secs.has(t.getSeconds())) { t.setSeconds(t.getSeconds() + 1); continue }
    return t
  }
  return null
}

/** 调度一个任务（每秒扫描一次到期）。 */
export function addJob(id, spec, fire) {
  if (jobs.has(id)) removeJob(id)
  const state = { spec: normalizeCron(spec), fire, lastMinute: -1 }
  const timer = setInterval(() => {
    try {
      const d = new Date()
      const key = d.getFullYear()*100000000 + (d.getMonth()+1)*1000000 + d.getDate()*10000 + d.getHours()*100 + d.getMinutes()
      if (key === state.lastMinute) return
      const next = nextFireTime(state.spec, new Date(d.getTime() - 1000))
      if (next && Math.abs(next.getTime() - d.getTime()) < 1500) {
        state.lastMinute = key
        fire()
      }
    } catch { /* 忽略单次扫描异常 */ }
  }, 1000)
  state.timer = timer
  jobs.set(id, state)
}

export function removeJob(id) {
  const state = jobs.get(id)
  if (state) { clearInterval(state.timer); jobs.delete(id) }
}

export function hasJob(id) { return jobs.has(id) }

/** 预览下一次执行时间。 */
export function preview(spec) {
  const n = nextFireTime(spec)
  return n ? n.toISOString() : null
}

/**
 * 重启恢复：对齐 WatchTaskCron + WatchPipeCron。
 * 启动时从 DB 读取 switch=1 且 spec 非空的 task / pipeline 重建调度。
 */
export function restore() {
  const tasks = all("SELECT name, spec, switch FROM task WHERE switch=1 AND spec IS NOT NULL AND spec<>''")
  let count = 0
  for (const t of tasks) {
    addJob(`task@${t.name}`, t.spec, () => {
      startTask(t.name, { runMode: '定时任务', owner: '定时任务' })
    })
    count++
  }
  const pipes = all("SELECT name, spec, switch FROM pipeline WHERE switch=1 AND spec IS NOT NULL AND spec<>''")
  for (const p of pipes) {
    addJob(`pipe@${p.name}`, p.spec, async () => {
      try { const m = await import('./pipeline.js'); await m.startPipeline(p.name, { runMode: '定时任务' }) } catch { /* ignore */ }
    })
    count++
  }
  return count
}

/** 修改任务/流水线的调度（由 API 在 switch/spec 更新后调用）。 */
export function syncTaskCron(name) {
  const t = get('SELECT name, spec, switch FROM task WHERE name=?', [name])
  if (!t || !t.switch || !t.spec) removeJob(`task@${name}`)
  else addJob(`task@${name}`, t.spec, () => startTask(name, { runMode: '定时任务', owner: '定时任务' }))
}

export function syncPipeCron(name) {
  const p = get('SELECT name, spec, switch FROM pipeline WHERE name=?', [name])
  if (!p || !p.switch || !p.spec) removeJob(`pipe@${name}`)
  else addJob(`pipe@${p.name}`, p.spec, async () => {
    try { const m = await import('./pipeline.js'); await m.startPipeline(name, { runMode: '定时任务' }) } catch { /* ignore */ }
  })
}
