/**
 * dsh-taskflow 宿主半（Cordis 插件）。
 * DeepSeek Harness 启动本 bundle 时调用 apply(ctx, config)：
 *  - 在进程内拉起本地工作台服务（API + SQLite + 本地执行引擎 + Vue 前端）
 *  - 通过 ctx.webServer.register 暴露 /dsh-taskflow/* 路由（DSH 同源，走宿主鉴权）
 *  - 暴露 ctx.taskflow 服务供其他插件 / Agent 调用
 *  - 卸载时撤销全部副作用（可逆）
 *
 * 该插件零 DSH peer 硬依赖：仅用 cordis 的 ctx 约定；若宿主没有 webServer，
 * 退化为独立 127.0.0.1 端口服务（self-host 模式），不影响主功能。
 */

import { startServer } from '../server/index.js'
import { startTask, stopTask, readLog, STATUS } from '../server/executor.js'
import { startPipeline, stopPipeline } from '../server/pipeline.js'
import { validateCron, preview } from '../server/scheduler.js'
import { all, get, run } from '../server/db.js'

export const name = 'taskflow'
export const inject = []

/** 与 DSH Config 对齐：字段均可从 cordis.yml 覆盖。 */
export const Config = {}

let state = null // { server, port, baseUrl }

/** 供 ctx.taskflow 使用的稳定服务接口。 */
class TaskflowService {
  constructor(getState) { this._getState = getState }
  get url() { return this._getState()?.baseUrl || '' }
  get port() { return this._getState()?.port || 0 }
  listTasks() { return all('SELECT name, project, switch, spec FROM task') }
  listPipelines() { return all('SELECT name, project, switch, spec FROM pipeline') }
  runTask(name, opts) { return startTask(name, opts) }
  stopTask(id) { return stopTask(id) }
  runPipeline(name, opts) { return startPipeline(name, opts) }
  stopPipeline(id) { return stopPipeline(id) }
  taskLog(id) { return readLog(id) }
  taskStatus(id) { return get('SELECT id,name,status,exit_code FROM histask WHERE id=?', [id]) }
  validateCron(spec) { return validateCron(spec) }
  cronPreview(spec) { return preview(spec) }
}

/**
 * Cordis 入口。
 * @param {object} ctx - Cordis Context
 * @param {object} config - 插件配置（port, autoOpen 等）
 */
export async function apply(ctx, config = {}) {
  const port = Number(config.port || 8899)
  const baseUrl = `http://127.0.0.1:${port}`

  // 1) 启动本地工作台服务（进程内）
  const { server } = await startServer(port)
  state = { server, port, baseUrl }

  // 2) 暴露服务给其他插件 / Agent
  ctx.effect(() => {
    ctx.provide('taskflow', new TaskflowService(() => state))
    return () => { /* ctx 卸载时由 cordis 回收 */ }
  })

  // 3) 若有 webServer，注册同源 API 镜像路由（可选增强；失败不影响独立服务）
  if (ctx.webServer?.register) {
    try {
      ctx.effect(() => ctx.webServer.register({
        path: '/dsh-taskflow/status',
        method: 'GET',
        auth: 'owner',
        handler: async () => new Response(JSON.stringify({
          ok: true, baseUrl: state?.baseUrl, port: state?.port,
        }), { headers: { 'content-type': 'application/json' } }),
      }), 'dsh-taskflow: status route')
    } catch { /* 宿主 webServer API 差异时忽略，独立服务仍可用 */ }
  }

  // 4) 生命周期：宿主退出时关闭 server
  ctx.on('dispose', () => {
    try { state?.server?.close() } catch { /* ignore */ }
    state = null
  })

  ctx.logger?.info?.(`[dsh-taskflow] 工作台运行在 ${baseUrl}`)
}
