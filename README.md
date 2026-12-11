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
| EasyTest 集成 | 扫描本地 easytest(pytest) 用例入库、展示、一键运行，复用任务/历史/日志/流水线全链路 |
| 前端 | 原样复用 platform-server 的 Vue3 + Element Plus 构建产物（29M），风格/功能 100% 一致；右下角 🧪 浮层提供 EasyTest 工作台 |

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

## 桌面版（Windows 可执行程序）

不需要装 Node、不需要装 DSH，双击即用。

### 使用

两种分发包，按需选一个（都在 `desktop/dist/`）：

| 产物 | 形态 | 说明 |
|---|---|---|
| `TaskFlow-Workbench-1.0.0.exe` | 单文件便携版（92 MB） | 双击即用，启动时自解包到临时目录，稍慢几秒 |
| `TaskFlow-Workbench-1.0.0-win-x64.zip` | 免安装目录版（140 MB） | 解压后双击 `TaskFlow Workbench.exe`，启动更快，图标/版本信息完整 |

- 数据和配置写在用户目录，不污染安装位置：
  - `%APPDATA%\TaskFlowWorkbench\data\` —— SQLite 库、执行日志
  - `%APPDATA%\TaskFlowWorkbench\desktop-config.json` —— EasyTest 根目录等配置
- 应用菜单：
  - **文件 → 选择 EasyTest 目录…** 指定 easytest 根目录（含 `projects` 的那个），重启生效；首次启动会自动探测 `D:\workspace\easytest` 等常见位置
  - **文件 → 打开数据目录**、**帮助 → 打开日志目录** 直接定位文件
  - **帮助 → 关于** 显示当前端口、数据目录、EasyTest 路径
- 关闭最后一个窗口即退出，内嵌服务同步关闭，不会残留 8899 端口占用。
- 单实例运行：再次双击只会聚焦已有窗口，不会开出第二个进程抢同一个数据库。

### 构建

```bash
cd desktop
npm install
npm run start              # 开发态直接跑（不打包）
npm run pack               # 只生成 dist/win-unpacked 目录
npm run dist               # 生成 dist/TaskFlow-Workbench-1.0.0.exe（单文件便携版）
```

目录版（带自定义图标）做法：先 `npm run pack`，用 `rcedit-x64.exe` 给 `dist/win-unpacked/TaskFlow Workbench.exe` 写图标与版本信息，再 7z 压缩整个目录；如需单文件版，用 `electron-builder --win portable --prepackaged dist/win-unpacked` 直接复用该目录。

实现方式：Electron 主进程在**同一进程内** `import` 本地服务（复用根目录 `server/`，不重复实现业务），窗口加载 `http://127.0.0.1:8899/`；打包时 `server/`、`public/` 经 `extraResources` 复制到 `resources/` 下，`main.cjs` 用 `TASKFLOW_DATA_DIR` / `TASKFLOW_PUBLIC_DIR` 指路。

> 打包排错：`electron-builder` 首次要解压 `winCodeSign`（含 macOS 符号链接），Windows 无权限时 7z 会报“无法创建符号链接”。用 `7za.exe x -bd <hash>.7z -o<hash>` 手动解压到缓存目录后重跑即可，`rcedit-x64.exe` 解出来就够用。

## 本地执行说明（与原系统差异）

原系统任务 = 一个 Jenkins job（参数 `taskid` / `BRANCH` / `Repository_URL`）。本插件改为：

- 任务执行命令来自 `task.taskgroups[].tasks[].m`（shell 脚本）；也兼容 `param.script` / `param.command`
- `task.env` 里的 `{key,value}` 列表注入为子进程环境变量；`param` 里的标量注入为大写环境变量
- 执行工作目录为插件 `data/`；日志写入 `data/logs/<任务名>_<id>.log`
- 状态：INITING → RUNNING → SUCCESS / FAIL / STOPPED
- 同名任务防重入；流水线按 Groups/Loop/Independent 顺序推进

Jenkins / GitLab / 禅道 / 性能 / 硬件等页面保留（风格一致），后端返回空数据占位，不影响任务流水线主流程。

## EasyTest(Python) 集成

对接本地 `easytest`（pytest 框架），把"扫描用例 → 展示 → 点击运行 → 任务/历史/日志/流水线/结果"整条链路打通。

**默认路径**：`D:\workspace\easytest`，可用环境变量覆盖：`EASYTEST_ROOT`、`EASYTEST_PYTHON`。

**入口**：打开工作台后，点右下角 🧪 浮层 → 「扫描用例」把 `projects/**/test_*.py` 的 pytest 用例解析入库（2200+ 用例 / 616 文件），列表中即可搜索、分页、点「▶ 运行」。

**运行方式**：点击运行会生成一个任务（`taskgroups[].m` = `cd /d <easytest> && python -m pytest --no-header -q -k <用例名> ./projects`），走本地执行引擎真实执行：日志落盘 + SSE 实时推送，历史写入 `histask`，失败照实记为 `FAIL`。也可把这些任务加入流水线做串行/并行编排。

> 用例依赖真实存储集群（SSH 节点 / HTTP API / 测试床），本地无环境时用例会失败（`FAIL`），这是预期——链路本身是通的；有测试床时可 PASS。

**相关 API**：
- `POST /api/v1/easytest/scan` — 扫描入库
- `POST /api/v1/easytest/run` — `{ids:[...]}` 运行用例
- `GET /api/v1/easytest/config` — 查看 root/python 配置

**依赖**：easytest 的 `conftest.py` 需要 `pytest colorlog requests pyyaml paramiko pymysql minio boto3 ldap3 openpyxl pandas numpy matplotlib prometheus-api-client prometheus-client`。扫描为静态解析不依赖它们；运行需先 `pip install` 上述包。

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
