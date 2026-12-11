/**
 * TaskFlow 工作台 —— Windows 桌面程序主进程。
 *
 * 职责：
 * - 选定数据目录（用户目录，安装目录只读不可写）
 * - 在进程内启动本地服务（127.0.0.1，端口被占用时自动顺延）
 * - 用 BrowserWindow 加载工作台页面
 * - 退出时优雅关闭服务，避免端口与 SQLite 句柄残留
 * 说明：主进程用 CJS。Electron 的 `electron` 模块是 CJS 封装，ESM 静态导入拿不到
 * 命名导出（SyntaxError: does not provide an export named 'BrowserWindow'）；
 * 本地服务是 ESM，用动态 import() 加载即可。
 */
const { app, BrowserWindow, Menu, dialog, shell } = require('electron')
const { join, dirname, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { existsSync, readFileSync, writeFileSync, mkdirSync } = require('node:fs')

const isDev = !app.isPackaged

app.setName('TaskFlowWorkbench')
// 单实例：再次双击时聚焦已有窗口，避免两个实例抢同一个 SQLite
if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

/** 开发态用仓库目录，打包后由 extraResources 复制到 resources/ 下。 */
const SERVER_DIR = isDev ? resolve(join(__dirname, '..', 'server')) : join(process.resourcesPath, 'app-server')
const PUBLIC_DIR = isDev ? resolve(join(__dirname, '..', 'public')) : join(process.resourcesPath, 'app-public')

const DATA_DIR = join(app.getPath('userData'), 'data')
const CONFIG_FILE = join(app.getPath('userData'), 'desktop-config.json')

/** 读取桌面端持久配置（目前只有 easytest 根目录）。 */
function readConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
  } catch {
    return {}
  }
}

function writeConfig(patch) {
  const next = { ...readConfig(), ...patch }
  try {
    mkdirSync(dirname(CONFIG_FILE), { recursive: true })
    writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8')
  } catch {
    /* 配置写入失败不阻断启动 */
  }
  return next
}

/** 依次探测常见 EasyTest 目录，命中即用；都没有则留空（扫描为空，不影响主流程）。 */
function detectEasyTestRoot() {
  const configured = readConfig().easytestRoot || process.env.EASYTEST_ROOT
  if (configured && existsSync(configured)) return configured
  const candidates = [
    'D:\\workspace\\easytest',
    'C:\\workspace\\easytest',
    join(app.getPath('home'), 'easytest'),
    join(app.getPath('documents'), 'easytest'),
  ]
  return candidates.find(p => existsSync(join(p, 'projects'))) || configured || ''
}

let mainWindow = null
let httpServer = null
let serverPort = 0

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#f5f7fa',
    title: 'TaskFlow 工作台',
    autoHideMenuBar: false,
    icon: join(__dirname, 'icon.ico'),
    show: false,
    webPreferences: {
      // 页面来自本地服务，仅需普通浏览器能力，不开放 Node
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  })
  mainWindow.once('ready-to-show', () => mainWindow.show())
  mainWindow.loadURL(url)

  // 调试用：TASKFLOW_SHOT=<png 路径> 时在加载完成后截取窗口画面
  if (process.env.TASKFLOW_SHOT) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          const img = await mainWindow.webContents.capturePage()
          writeFileSync(process.env.TASKFLOW_SHOT, img.toPNG())
        } catch { /* ignore */ }
      }, 4000)
    })
  }

  // 站外链接交给系统浏览器，窗口内不做导航
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (!target.startsWith('http://127.0.0.1')) shell.openExternal(target)
    return { action: 'deny' }
  })

  mainWindow.on('closed', () => { mainWindow = null })
}

function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '重新加载页面', accelerator: 'CmdOrCtrl+R', click: () => mainWindow?.reload() },
        { type: 'separator' },
        {
          label: '打开数据目录',
          click: () => shell.openPath(DATA_DIR),
        },
        {
          label: '选择 EasyTest 目录…',
          click: async () => {
            const r = await dialog.showOpenDialog(mainWindow, {
              title: '选择 EasyTest 根目录（包含 projects 的目录）',
              properties: ['openDirectory'],
            })
            if (r.canceled || !r.filePaths[0]) return
            writeConfig({ easytestRoot: r.filePaths[0] })
            const choice = await dialog.showMessageBox(mainWindow, {
              type: 'info',
              message: 'EasyTest 目录已保存，重启后生效。',
              buttons: ['立即重启', '稍后'],
              defaultId: 0,
            })
            if (choice.response === 0) {
              app.relaunch()
              app.exit(0)
            }
          },
        },
        { type: 'separator' },
        {
          label: '退出',
          accelerator: 'CmdOrCtrl+Q',
          click: () => app.quit(),
        },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { role: 'resetZoom', label: '实际大小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        { label: '开发者工具', accelerator: 'F12', click: () => mainWindow?.webContents.toggleDevTools() },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '关于 TaskFlow 工作台',
          click: () => dialog.showMessageBox(mainWindow, {
            type: 'info',
            title: '关于',
            message: 'TaskFlow 工作台',
            detail: [
              `版本：${app.getVersion()}`,
              `服务地址：http://127.0.0.1:${serverPort}`,
              `数据目录：${DATA_DIR}`,
              `EasyTest：${process.env.EASYTEST_ROOT || '未配置'}`,
            ].join('\n'),
          }),
        },
        {
          label: '打开日志目录',
          click: () => shell.openPath(join(DATA_DIR, 'logs')),
        },
      ],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/** 启动内嵌服务并显示窗口。 */
async function bootstrap() {
  mkdirSync(DATA_DIR, { recursive: true })

  // 服务模块在加载期读取这些变量，必须在 import 之前设置
  process.env.TASKFLOW_DATA_DIR = DATA_DIR
  process.env.TASKFLOW_PUBLIC_DIR = PUBLIC_DIR
  const easytestRoot = detectEasyTestRoot()
  if (easytestRoot) {
    process.env.EASYTEST_ROOT = easytestRoot
    // 探测到的路径回写，下次启动直接命中
    if (readConfig().easytestRoot !== easytestRoot) writeConfig({ easytestRoot })
  }

  if (!existsSync(join(PUBLIC_DIR, 'index.html'))) {
    dialog.showErrorBox('启动失败', `前端资源缺失：${PUBLIC_DIR}`)
    app.quit()
    return
  }

  let startServer
  try {
    ;({ startServer } = await import(pathToFileURL(join(SERVER_DIR, 'index.js')).href))
  } catch (e) {
    dialog.showErrorBox('启动失败', `无法加载本地服务：\n${e.message}`)
    app.quit()
    return
  }

  try {
    const r = await startServer(8899)
    httpServer = r.server
    serverPort = r.port
  } catch (e) {
    dialog.showErrorBox('启动失败', `本地服务无法监听端口：\n${e.message}`)
    app.quit()
    return
  }

  buildMenu()
  createWindow(`http://127.0.0.1:${serverPort}/`)
}

app.on('second-instance', () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
})

app.whenReady().then(bootstrap)

app.on('window-all-closed', () => {
  app.quit()
})

// 退出前关闭 HTTP 服务与数据库句柄
app.on('before-quit', () => {
  try { httpServer?.close() } catch { /* ignore */ }
})
