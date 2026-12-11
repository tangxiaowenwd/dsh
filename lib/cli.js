#!/usr/bin/env node
/**
 * dsh-taskflow CLI —— 独立于 DSH 也能一键启动工作台。
 *   node lib/cli.js           启动服务并打开浏览器
 *   node lib/cli.js --no-open 只启动服务
 *   node lib/cli.js --port 9000
 */
import { spawn } from 'node:child_process'
import { startServer } from '../server/index.js'

const argv = process.argv.slice(2)
const portArg = argv.indexOf('--port')
const port = portArg >= 0 ? parseInt(argv[portArg + 1], 10) : 8899
const noOpen = argv.includes('--no-open')

function openBrowser(url) {
  const platform = process.platform
  let cmd, args
  if (platform === 'win32') { cmd = 'cmd.exe'; args = ['/c', 'start', '', url] }
  else if (platform === 'darwin') { cmd = 'open'; args = [url] }
  else { cmd = 'xdg-open'; args = [url] }
  try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref() } catch { /* ignore */ }
}

const { port: actual } = await startServer(isNaN(port) ? 8899 : port)
const url = `http://127.0.0.1:${actual}/`
console.log(`\n  任务与流水线工作台已就绪: ${url}`)
console.log(`  按 Ctrl+C 停止服务\n`)
if (!noOpen) openBrowser(url)
