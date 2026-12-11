/**
 * EasyTest(Python 版) 对接层。
 * - scanCases(): 静态解析 /d/workspace/easytest/projects/**\/test_*.py，提取 pytest 用例入库
 * - buildRunCommand(): 根据用例 selector 构造本地 pytest 命令（真实执行，失败照实记录）
 *
 * 不依赖 pytest 环境即可完成扫描；运行依赖 easytest 目录的 conftest 依赖。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { all, run, get } from './db.js'

// 可通过环境变量覆盖，便于换机器
export const EASYTEST_ROOT = (process.env.EASYTEST_ROOT || 'D:\\workspace\\easytest')
export const PYTHON_BIN = (process.env.EASYTEST_PYTHON || 'python')

const SKIP_DIRS = new Set(['__pycache__', '.pytest_cache', 'output', 'tmp', 'data', '.git', 'node_modules'])

/** 递归列出某目录下所有 test_*.py 文件。 */
function listTestFiles(dir, out = []) {
  let entries
  try { entries = readdirSync(dir) } catch { return out }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) listTestFiles(full, out)
    else if (/^test_.*\.py$/i.test(name)) out.push(full)
  }
  return out
}

/**
 * 解析单个测试文件，提取用例。
 * 返回 [{ name, selector, module, project, file, doc, automated }]
 */
function parseTestFile(full, root) {
  const rel = relative(root, full)
  const relNorm = rel.split(sep).join('/')
  const parts = relNorm.split('/')
  const project = parts[1] || parts[0] || 'default'   // projects/<project>/...
  const module = parts.slice(0, -1).join('/')          // 相对 projects 的目录路径
  let lines
  try { lines = readFileSync(full, 'utf8').split(/\r?\n/) } catch { return [] }

  const cases = []
  let currentClass = null
  let classIndent = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // class TestXxx(...):
    const cls = line.match(/^(\s*)class\s+(Test[A-Za-z0-9_]*)\s*\(?/)
    if (cls) {
      currentClass = cls[2]
      classIndent = cls[1].length
      continue
    }
    // 判断类是否结束：遇到缩进 <= classIndent 的非空、非注释行
    if (currentClass) {
      const trimmed = line.trim()
      const indent = (line.match(/^(\s*)\S/) || [])[1]?.length ?? -1
      if (trimmed && !trimmed.startsWith('#') && indent <= classIndent) currentClass = null
    }
    // def test_xxx(self, ...):
    const def = line.match(/^(\s*)def\s+(test_[A-Za-z0-9_]*)\s*\(/)
    if (!def) continue
    const indent = def[1].length
    const method = def[2]
    const suite = (currentClass && indent > classIndent) ? currentClass : ''
    const selector = `${relNorm}::${suite ? suite + '::' : ''}${method}`
    // 向上找最近的中文/英文 docstring 作为描述（简单取上一行非空注释或函数名美化）
    const prev = (lines[i - 1] || '').trim().replace(/^#+\s*/, '')
    const doc = prev && !prev.startsWith('def ') && !prev.startsWith('class ') ? prev.slice(0, 120) : method
    cases.push({
      name: method,
      selector,
      module,
      project,
      file: relNorm,
      doc,
      automated: 1,
    })
  }
  return cases
}

/**
 * 扫描 easytest 用例并入库（增量：以 selector 作为 trace 唯一键，已存在则更新）。
 * @returns {{scanned:number, created:number, updated:number, projects:number, files:number}}
 */
export function scanCases() {
  const root = EASYTEST_ROOT
  const files = listTestFiles(join(root, 'projects'))
  let created = 0, updated = 0, scanned = 0
  const projects = new Set()
  for (const f of files) {
    const cases = parseTestFile(f, root)
    for (const c of cases) {
      scanned++
      projects.add(c.project)
      const exist = get('SELECT id FROM testcase WHERE trace=?', [c.selector])
      if (exist) {
        run(`UPDATE testcase SET name=?, project=?, module=?, case_type='function', status='reviewed',
             automated=1, precondition=?, pre_condition=?, updated_at=datetime('now') WHERE id=?`,
          [c.name, c.project, c.module, c.doc, c.doc, exist.id])
        updated++
      } else {
        run(`INSERT INTO testcase
          (project, name, module, case_type, priority, status, precondition, pre_condition, steps, expected, trace, risk, owner, automated, marks)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [c.project, c.name, c.module, 'function', 'P2', 'reviewed', c.doc, c.doc, '', '',
           c.selector, '', 'easytest', 1, '["自动化"]'])
        created++
      }
    }
  }
  run('DELETE FROM audit_log WHERE module=?', ['用例扫描']) // 清理旧审计，避免膨胀
  run('INSERT INTO audit_log (module,action,detail,operator) VALUES (?,?,?,?)',
    ['用例扫描', '完成', `扫描 ${files.length} 文件 / ${scanned} 用例，新建 ${created}，更新 ${updated}`, 'easytest'])
  return { scanned, created, updated, projects: projects.size, files: files.length, root }
}

/** 按用例 id 或 selector 查询用例。 */
export function getCase(idOrSelector) {
  if (/^\d+$/.test(String(idOrSelector))) {
    return get('SELECT * FROM testcase WHERE id=?', [idOrSelector])
  }
  return get('SELECT * FROM testcase WHERE trace=?', [idOrSelector])
}

/**
 * 构造 pytest 执行命令（返回 {script, cwd, env}）。
 * 真实执行 easytest 用例，失败照实记录。
 */
export function buildRunCommand(testcase, opts = {}) {
  // 对齐 easytest 框架原生的运行方式：main.py / platform_run.py 都用 `-k 用例名`
  // 而不是 pytest 精确 nodeid（caselist 用例类继承体系下 nodeid 不稳定）
  const selector = testcase.trace || ''
  const root = EASYTEST_ROOT
  const name = testcase.name || selector.split('::').pop()
  const file = (selector.split('::')[0] || '').replace(/\\/g, '/')
  // 关键：node spawn + cmd.exe /c 时双引号会变成字面字符传给 pytest，
  // 导致 -k "name" 报 "got string literal"、路径报 "not found"。
  // 用例名和路径均无空格，直接不加引号；-k 用精确名。
  // 优先按单文件收集（快且干净），失败时 conftest 环境差异由失败状态照实体现。
  const target = file && file.endsWith('.py') ? file : './projects'
  const script = `${PYTHON_BIN} -m pytest --no-header -q -k ${name} ${target}`
  if (opts.collectOnly) return { script: `${PYTHON_BIN} -m pytest --no-header --collect-only -q -k ${name} ${target}`, cwd: root, env: { PYTHONIOENCODING: 'utf-8' }, selector }
  return {
    script,
    cwd: root,
    env: { PYTHONIOENCODING: 'utf-8' },
    selector,
  }
}

/** 批量构造命令（多用例按顺序拼接）。 */
export function buildRunCommands(cases, opts = {}) {
  return cases.map(c => buildRunCommand(c, opts))
}

/**
 * 为一次用例运行创建（或覆盖）task 表记录，使其复用任务/历史/日志/流水线全链路。
 * 命令前缀带 cd /d 切到 easytest 根目录 —— executor 默认 cwd 是 data/。
 * @returns { name, task }
 */
export function ensureRunTask(cases, { name, env, collectOnly } = {}) {
  const root = EASYTEST_ROOT
  // 命令脚本内先 cd 到 easytest 根目录（无引号，路径无空格），再跑 pytest。
  // executor 的 cwd 固定 data/，不能设到 D 盘（否则 cmd.exe 找不到）。
  const fullScript = cases.map(c => {
    const r = buildRunCommand(c, { collectOnly })
    return `cd /d ${root} && ${r.script}`
  }).join('\n')

  const taskName = name || `EasyTest用例运行_${Date.now()}`
  const taskgroups = JSON.stringify([{
    name: 'EasyTest 用例', runway: 'serial', strategy: '总是运行',
    tasks: [{ name: 'pytest', type: '用例', m: fullScript, enabled: true }],
  }])
  const exist = get('SELECT id FROM task WHERE name=?', [taskName])
  const paramJSON = JSON.stringify({ CASE_COUNT: cases.length })
  if (exist) {
    run(`UPDATE task SET taskgroups=?, project='easytest', param=? WHERE id=?`, [taskgroups, paramJSON, exist.id])
  } else {
    run(`INSERT INTO task (name, project, owner, spec, switch, taskgroups, param, env, branch)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      [taskName, 'easytest', 'easytest', 'EasyTest 用例运行（本地 pytest）', 0, taskgroups, paramJSON, '[]', 'main'])
  }
  const task = get('SELECT * FROM task WHERE name=?', [taskName])
  return { name: taskName, task }
}
