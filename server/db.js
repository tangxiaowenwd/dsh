/**
 * SQLite 数据层 —— 对应 platform-server 的 GORM 模型。
 * 使用 Node 内置 node:sqlite（零原生依赖），表结构对齐原 Go model。
 */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
// 桌面程序（Electron）下安装目录只读，主进程会通过 TASKFLOW_DATA_DIR 指到用户数据目录；
// 独立 CLI / DSH 插件模式沿用仓库内的 data/。
export const DATA_DIR = process.env.TASKFLOW_DATA_DIR
  ? resolve(process.env.TASKFLOW_DATA_DIR)
  : join(__dirname, '..', 'data')
mkdirSync(DATA_DIR, { recursive: true })

let db

/** 打开（或创建）数据库并执行建表。重复调用返回同一实例。 */
export function openDB() {
  if (db) return db
  db = new DatabaseSync(join(DATA_DIR, 'taskflow.db'))
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  migrate()
  return db
}

export function getDB() {
  return db || openDB()
}

/** 建表：字段与原 GORM model 对齐，类型用 TEXT 承载 JSON。 */
function migrate() {
  db.exec(`
  CREATE TABLE IF NOT EXISTS project (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    code TEXT DEFAULT '',
    owner TEXT DEFAULT '',
    description TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS env (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    project TEXT DEFAULT '',
    vars TEXT DEFAULT '[]',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS task (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    project TEXT NOT NULL DEFAULT '',
    owner TEXT DEFAULT '',
    spec TEXT DEFAULT '',
    switch INTEGER DEFAULT 0,
    opj TEXT DEFAULT '',
    branch TEXT DEFAULT 'main',
    slice INTEGER DEFAULT 1,
    retry_strategy INTEGER DEFAULT 0,
    env TEXT DEFAULT '[]',
    taskgroups TEXT DEFAULT '[]',
    param TEXT DEFAULT '{}',
    number INTEGER DEFAULT 0,
    desc TEXT DEFAULT '',
    email_notification INTEGER DEFAULT 0,
    notify_users TEXT DEFAULT '[]',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS pipeline (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    project TEXT NOT NULL DEFAULT '',
    owner TEXT DEFAULT '',
    type TEXT DEFAULT '',
    spec TEXT DEFAULT '',
    switch INTEGER DEFAULT 0,
    param TEXT DEFAULT '{}',
    taskgroups TEXT DEFAULT '[]',
    loop_body TEXT DEFAULT '[]',
    independent TEXT DEFAULT '[]',
    env TEXT DEFAULT '[]',
    ubify_env INTEGER DEFAULT 0,
    ubify_branch INTEGER DEFAULT 0,
    ubify_repo INTEGER DEFAULT 0,
    opj TEXT DEFAULT '',
    branch TEXT DEFAULT '',
    b_version TEXT DEFAULT '',
    email_notification INTEGER DEFAULT 0,
    notify_users TEXT DEFAULT '[]',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS histask (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    project TEXT DEFAULT '',
    owner TEXT DEFAULT '',
    status TEXT DEFAULT 'INITING',
    run_mode TEXT DEFAULT '手动',
    runway TEXT DEFAULT '',
    branch TEXT DEFAULT '',
    opj TEXT DEFAULT '',
    env TEXT DEFAULT '[]',
    taskgroups TEXT DEFAULT '[]',
    param TEXT DEFAULT '{}',
    log TEXT DEFAULT '',
    log_file TEXT DEFAULT '',
    exit_code INTEGER DEFAULT 0,
    start_time TEXT DEFAULT (datetime('now')),
    end_time TEXT DEFAULT '',
    duration_ms INTEGER DEFAULT 0,
    pipeline INTEGER DEFAULT 0,
    stop_time TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_histask_name_status ON histask(name, status);

  CREATE TABLE IF NOT EXISTS hispipe (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    project TEXT DEFAULT '',
    owner TEXT DEFAULT '',
    status TEXT DEFAULT 'INITING',
    result TEXT DEFAULT '',
    start_time TEXT DEFAULT (datetime('now')),
    end_time TEXT DEFAULT '',
    duration_ms INTEGER DEFAULT 0,
    task_count INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS analysis (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_type TEXT NOT NULL,
    target_id INTEGER NOT NULL,
    status TEXT DEFAULT 'pending',
    result TEXT DEFAULT '{}',
    log TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS testcase (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT DEFAULT '',
    name TEXT DEFAULT '',
    module TEXT DEFAULT '',
    priority TEXT DEFAULT '',
    status TEXT DEFAULT '',
    pre_condition TEXT DEFAULT '',
    steps TEXT DEFAULT '',
    expected TEXT DEFAULT '',
    trace TEXT DEFAULT '',
    risk TEXT DEFAULT '',
    owner TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS testcase_module (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT DEFAULT '',
    name TEXT DEFAULT '',
    father INTEGER DEFAULT -1,
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS bug (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT DEFAULT '',
    title TEXT DEFAULT '',
    severity TEXT DEFAULT '',
    status TEXT DEFAULT '',
    description TEXT DEFAULT '',
    reporter TEXT DEFAULT '',
    assignee TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS node (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT DEFAULT '',
    project TEXT DEFAULT '',
    host TEXT DEFAULT '',
    port INTEGER DEFAULT 0,
    status TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    module TEXT DEFAULT '',
    action TEXT DEFAULT '',
    detail TEXT DEFAULT '',
    operator TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );
  `)
  // 兼容已有 DB：给 testcase 补齐 platform-server 前端用到的字段
  const testcaseExtra = {
    case_type: "TEXT DEFAULT 'function'",
    father: "TEXT DEFAULT ''",
    precondition: "TEXT DEFAULT ''",
    module_id: 'INTEGER DEFAULT 0',
    automated: 'INTEGER DEFAULT 1',
    marks: "TEXT DEFAULT '[]'",
    uid: "TEXT DEFAULT ''",
    utime: "TEXT DEFAULT ''",
    auto_id: "TEXT DEFAULT ''",
    desc: "TEXT DEFAULT ''",
    updated_at: "TEXT DEFAULT (datetime('now'))",
  }
  const cols = new Set(db.prepare('PRAGMA table_info(testcase)').all().map(r => r.name))
  for (const [col, def] of Object.entries(testcaseExtra)) {
    if (!cols.has(col)) {
      try { db.exec(`ALTER TABLE testcase ADD COLUMN ${col} ${def}`) } catch { /* 忽略 */ }
    }
  }
}

/** 通用查询助手：返回对象数组。 */
export function all(sql, params = []) {
  return getDB().prepare(sql).all(...params)
}

/** 通用查询助手：返回首行或 undefined。 */
export function get(sql, params = []) {
  return getDB().prepare(sql).get(...params)
}

/** 通用执行助手：返回 { changes, lastInsertRowid }。 */
export function run(sql, params = []) {
  return getDB().prepare(sql).run(...params)
}

/** 审计日志。 */
export function audit(module, action, detail = '', operator = '平台') {
  try {
    run('INSERT INTO audit_log (module, action, detail, operator) VALUES (?,?,?,?)',
      [module, action, detail, operator])
  } catch { /* 审计失败不影响主流程 */ }
}
