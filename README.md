# dsh-taskflow · 任务与流水线工作台

把 `platform-server`（测之利器，gin + Vue3）的任务与流水线管理能力移植成 DeepSeek Harness 插件。**页面风格与功能与原系统一致，本地 shell 执行，SQLite 存储，零 Jenkins / MySQL 依赖。**

## 能力

| 模块 | 说明 |
|---|---|
| 任务管理 | 创建/复制/启停/手动执行/重试任务，Cron 定时，`spec` 驱动 |
| 流水线 | Groups / LoopBody / Independent 三种编排，串行/并行 runway，失败策略 |
| 本地执行引擎 | `child_process` 跑 shell 命令，任务池串行、同名防重入、状态机、日志落盘 + SSE 推送 |
| 定时调度 | 秒级 Cron，支持 5/6/7 字段、`*/N`、多空格、月份英文缩写；**重启后从 DB 自动恢复** |
| 历史与分析 | histask / hispipe 历史、结果分析入口 |
| QA 管理 | 用例、缺陷、项目、环境、节点、审计日志 |
| 前端 | 原样复用 platform-server 的 Vue3 + Element Plus 构建产物（29M），风格/功能 100% 一致 |

`/api/v1/*` 接口与原系统对齐；前端 `VITE_APP_BASE_API` 为空，同源相对路径访问本地服务。

## 环境

- Node.js ≥ 22.5（使用内置 `node:sqlite`，无原生依赖编译）
- Windows / macOS / Linux

## 安装（作为 DSH 插件）

仓库地址：<https://github.com/tangxiaowenwd/dsh.git>

```bash
# 方式一：克隆仓库后用 DSH CLI 以 link 方式安装（本地开发）
git clone https://github.com/tangxiaowenwd/dsh.git
dsh plugin --profile web add link:/绝对路径/dsh
```

```bash
# 方式二：直接从 GitHub 安装（若 DSH CLI 支持 git 源）
dsh plugin --profile web add https://github.com/tangxiaowenwd/dsh.git
```

安装后 `dsh web` 启动，插件宿主半会在进程内拉起工作台服务（默认 8899 端口），并暴露 `ctx.taskflow` 服务：

```js
ctx.taskflow.url                    // 工作台地址
ctx.taskflow.listTasks()            // 任务列表
ctx.taskflow.runTask('xxx', {...})  // 执行任务
ctx.taskflow.validateCron('*/5 * * * *')
```

可用 `--patch` 或直接改 profile 的 `cordis.patch.yml` 调整端口：

```yaml
- insert:
    - id: dsh-taskflow
      name: dsh-taskflow
      config:
        port: 8899
```

## 独立运行（不装 DSH 也能用）

```bash
node lib/cli.js              # 启动并自动打开浏览器
node lib/cli.js --no-open    # 只启动服务
node lib/cli.js --port 9000  # 指定端口
# 或
npm start
```

浏览器打开 `http://127.0.0.1:8899/`。

## 本地执行说明（与原系统差异）

原系统任务 = 一个 Jenkins job（参数 `taskid` / `BRANCH` / `Repository_URL`）。本插件改为：

- 任务执行命令来自 `task.taskgroups[].tasks[].m`（shell 脚本）；也兼容 `param.script` / `param.command`
- `task.env` 里的 `{key,value}` 列表注入为子进程环境变量；`param` 里的标量注入为大写环境变量
- 执行工作目录为插件 `data/`；日志写入 `data/logs/<任务名>_<id>.log`
- 状态：INITING → RUNNING → SUCCESS / FAIL / STOPPED
- 同名任务防重入；流水线按 Groups/Loop/Independent 顺序推进

Jenkins / GitLab / 禅道 / 性能 / 硬件等页面保留（风格一致），后端返回空数据占位，不影响任务流水线主流程。

## 数据

SQLite 数据库：`data/taskflow.db`（WAL 模式）。表结构与原 GORM 模型对齐：task / pipeline / histask / hispipe / testcase / bug / project / env / node / analysis / audit_log。删除 `data/` 即重置。

## 目录

```
dsh-taskflow/
├── lib/index.js         宿主半（Cordis apply）
├── lib/cli.js           独立启动 CLI
├── server/index.js      HTTP 服务 + 静态托管 + 启动恢复
├── server/db.js         SQLite 数据层
├── server/executor.js   本地执行引擎
├── server/scheduler.js  Cron 调度与重启恢复
├── server/pipeline.js   流水线编排
├── server/api/router.js /api/v1/* 接口
├── public/              Vue3 前端构建产物（原样复用）
├── cordis.patch.yml     DSH bundle patch
└── data/                运行时数据（自动生成）
```

## 许可证

插件代码 MIT。前端构建产物来自 `platform-server`（测之利器），其原始许可证以该项目为准；商用前请核对原项目 LICENSE。
