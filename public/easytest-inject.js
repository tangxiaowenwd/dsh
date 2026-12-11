/**
 * EasyTest 用例接入浮层 —— 在 platform-server 前端上叠加，不修改原页面与风格。
 * 提供：扫描用例 / 浏览展示 / 点击运行 / 实时日志 / 跳转历史。
 * 任务、历史、流水线、结果查看仍走原页面（后端 API 已打通）。
 */
(function () {
  'use strict'
  if (window.__EASYTEST_INJECTED__) return
  window.__EASYTEST_INJECTED__ = true

  const API = ''
  const state = { tab: 'list', keyword: '', cases: [], total: 0, page: 1, size: 50, running: null, es: null }

  // ---------- DOM 基座（Shadow DOM 隔离样式）----------
  const host = document.createElement('div')
  host.id = 'easytest-inject-host'
  host.style.cssText = 'position:fixed;z-index:2147483000;right:0;bottom:0;'
  document.body.appendChild(host)
  const shadow = host.attachShadow({ mode: 'open' })

  shadow.innerHTML = `
  <style>
    *{box-sizing:border-box;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
    .fab{position:fixed;right:22px;bottom:22px;width:52px;height:52px;border-radius:50%;
      background:linear-gradient(135deg,#409eff,#2b7de9);color:#fff;border:none;cursor:pointer;
      box-shadow:0 6px 18px rgba(64,158,255,.45);font-size:22px;transition:transform .2s;}
    .fab:hover{transform:scale(1.06)}
    .panel{position:fixed;right:0;top:0;height:100vh;width:440px;background:#fff;
      box-shadow:-6px 0 24px rgba(0,0,0,.12);display:none;flex-direction:column;
      transform:translateX(100%);transition:transform .25s ease;}
    .panel.open{display:flex;transform:translateX(0)}
    .head{padding:14px 16px;border-bottom:1px solid #ebeef5;display:flex;align-items:center;gap:10px}
    .head h3{margin:0;font-size:15px;color:#303133;flex:1;font-weight:600}
    .head .sub{font-size:12px;color:#909399;font-weight:400}
    .close{cursor:pointer;color:#909399;font-size:18px;line-height:1;border:none;background:none}
    .toolbar{padding:10px 16px;display:flex;gap:8px;border-bottom:1px solid #f2f3f5;flex-wrap:wrap}
    .btn{border:1px solid #dcdfe6;background:#fff;color:#606266;border-radius:6px;padding:6px 12px;
      font-size:13px;cursor:pointer;transition:.15s;line-height:1}
    .btn:hover{border-color:#409eff;color:#409eff}
    .btn.primary{background:#409eff;border-color:#409eff;color:#fff}
    .btn.primary:hover{background:#66b1ff;border-color:#66b1ff;color:#fff}
    .btn.success{background:#67c23a;border-color:#67c23a;color:#fff}
    .btn.success:hover{background:#85ce61;border-color:#85ce61;color:#fff}
    .btn:disabled{opacity:.55;cursor:not-allowed}
    .search{flex:1;min-width:120px;border:1px solid #dcdfe6;border-radius:6px;padding:6px 10px;font-size:13px;outline:none}
    .search:focus{border-color:#409eff}
    .body{flex:1;overflow:auto;padding:8px 12px}
    #tab-list{flex:1;display:flex;flex-direction:column;overflow:hidden;min-height:0}
    .empty{text-align:center;color:#909399;font-size:13px;padding:40px 0}
    .case{display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:8px;border:1px solid transparent}
    .case:hover{background:#f5f9ff;border-color:#e3efff}
    .case .meta{flex:1;min-width:0}
    .case .name{font-size:13px;color:#303133;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .case .path{font-size:11px;color:#909399;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}
    .tag{display:inline-block;font-size:11px;padding:1px 6px;border-radius:4px;background:#ecf5ff;color:#409eff;margin-right:4px}
    .tag.proj{background:#f0f9eb;color:#67c23a}
    .run{font-size:12px;padding:4px 10px}
    .footer{padding:8px 16px;border-top:1px solid #ebeef5;display:flex;align-items:center;gap:10px;font-size:12px;color:#909399}
    .pager{margin-left:auto;display:flex;gap:6px}
    .pager button{border:1px solid #dcdfe6;background:#fff;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:12px}
    .pager button:disabled{opacity:.5;cursor:not-allowed}
    .logbox{padding:10px 16px;border-top:1px solid #ebeef5;background:#1e1e1e;color:#d4d4d4;
      font-family:Consolas,Monaco,monospace;font-size:12px;line-height:1.5;max-height:240px;overflow:auto;display:none;white-space:pre-wrap}
    .logbox.show{display:block}
    .loghead{display:flex;align-items:center;gap:8px;margin-bottom:6px;color:#9cdcfe}
    .banner{margin:8px 16px 0;padding:8px 12px;border-radius:6px;font-size:12px;display:none}
    .banner.show{display:block}
    .banner.ok{background:#f0f9eb;color:#67c23a;border:1px solid #e1f3d8}
    .banner.err{background:#fef0f0;color:#f56c6c;border:1px solid #fde2e2}
    .banner.info{background:#ecf5ff;color:#409eff;border:1px solid #d9ecff}
    .tabs{display:flex;border-bottom:1px solid #ebeef5;padding:0 12px}
    .tabs .t{padding:10px 12px;font-size:13px;color:#606266;cursor:pointer;border-bottom:2px solid transparent;margin-bottom:-1px}
    .tabs .t.active{color:#409eff;border-bottom-color:#409eff;font-weight:600}
  </style>
  <button class="fab" id="fab" title="EasyTest 用例工作台">🧪</button>
  <div class="panel" id="panel">
    <div class="head">
      <h3>EasyTest 用例工作台 <span class="sub" id="rootHint"></span></h3>
      <button class="close" id="close">✕</button>
    </div>
    <div class="tabs">
      <div class="t active" data-tab="list">用例列表</div>
      <div class="t" data-tab="scan">扫描</div>
    </div>
    <div class="banner" id="banner"></div>
    <div id="tab-list">
      <div class="toolbar">
        <button class="btn primary" id="btnScan">🔄 扫描用例</button>
        <button class="btn" id="btnReload">刷新</button>
        <input class="search" id="search" placeholder="搜索用例名 / 模块" />
      </div>
      <div class="body" id="caseList"><div class="empty">点击「扫描用例」从本地 easytest 框架导入用例</div></div>
      <div class="footer">
        <span id="countHint">共 0 条</span>
        <div class="pager">
          <button id="prev">上一页</button>
          <button id="next">下一页</button>
        </div>
      </div>
    </div>
    <div class="logbox" id="logbox">
      <div class="loghead"><span id="logTitle">运行日志</span><span id="logStatus"></span></div>
      <div id="logContent"></div>
    </div>
  </div>
  `

  const $ = (id) => shadow.getElementById(id)
  const banner = (msg, type = 'info') => {
    const b = $('banner'); b.className = 'banner show ' + type; b.textContent = msg
    clearTimeout(banner._t); banner._t = setTimeout(() => { b.className = 'banner' }, 4000)
  }

  async function api(path, opts) {
    const res = await fetch(API + path, opts)
    const text = await res.text()
    try { return JSON.parse(text) } catch { return { code: -1, message: text } }
  }

  // ---------- 扫描 ----------
  async function doScan() {
    const btn = $('btnScan'); const old = btn.textContent
    btn.disabled = true; btn.textContent = '扫描中...'
    try {
      const r = await api('/api/v1/easytest/scan', { method: 'POST' })
      if (r.code === 0) {
        banner(`扫描完成：${r.data.files} 文件 / ${r.data.scanned} 用例（新建 ${r.data.created}，更新 ${r.data.updated}）`, 'ok')
        await loadCases(1)
      } else banner('扫描失败：' + (r.message || '未知错误'), 'err')
    } catch (e) { banner('扫描异常：' + e.message, 'err') }
    finally { btn.disabled = false; btn.textContent = old }
  }

  // ---------- 列表 ----------
  async function loadCases(page = state.page) {
    state.page = page
    const q = new URLSearchParams({ page: String(page), size: String(state.size) })
    if (state.keyword) q.set('name', state.keyword)
    const r = await api('/api/v1/testcase?' + q.toString())
    state.cases = r.data || []
    state.total = r.total || 0
    renderCases()
  }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])) }

  function renderCases() {
    const box = $('caseList')
    if (!state.cases.length) {
      box.innerHTML = `<div class="empty">${state.keyword ? '没有匹配的用例' : '暂无用例，点击「扫描用例」导入'}</div>`
    } else {
      box.innerHTML = state.cases.map(c => `
        <div class="case" data-id="${c.id}">
          <div class="meta">
            <div class="name">${esc(c.name)}</div>
            <div class="path"><span class="tag proj">${esc(c.project || '-')}</span><span class="tag">${esc(c.module || '-')}</span></div>
          </div>
          <button class="btn success run" data-run="${c.id}">▶ 运行</button>
        </div>`).join('')
      box.querySelectorAll('[data-run]').forEach(btn => {
        btn.onclick = () => runCase(Number(btn.dataset.run))
      })
    }
    $('countHint').textContent = `共 ${state.total} 条 · 第 ${state.page} 页`
    $('prev').disabled = state.page <= 1
    $('next').disabled = state.page * state.size >= state.total
  }

  // ---------- 运行 + 实时日志 ----------
  async function runCase(id) {
    try {
      const r = await api('/api/v1/easytest/run', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [id] }),
      })
      if (r.code !== 0) { banner('运行失败：' + (r.message || ''), 'err'); return }
      const { id: taskId, name, cases } = r.data
      banner(`已启动：${name}`, 'info')
      openLog(taskId, (cases && cases[0] && cases[0].name) || name)
    } catch (e) { banner('运行异常：' + e.message, 'err') }
  }

  function openLog(taskId, title) {
    const box = $('logbox'); box.classList.add('show')
    $('logTitle').textContent = '运行 #' + taskId + ' · ' + title
    $('logContent').textContent = ''
    $('logStatus').textContent = '运行中...'
    if (state.es) { try { state.es.close() } catch {} }
    const es = new EventSource('/api/stream/log?id=' + taskId)
    state.es = es
    es.onmessage = (ev) => {
      try {
        const d = JSON.parse(ev.data)
        if (d.type === 'log' && d.chunk) {
          $('logContent').textContent += d.chunk
          box.scrollTop = box.scrollHeight
        }
      } catch {}
    }
    es.onerror = () => { /* 服务端在任务结束后会关闭 */ }
    // 轮询最终状态
    const poll = async () => {
      const s = await api('/api/v1/task/status?id=' + taskId)
      const st = s?.data?.status
      if (st && !['INITING', 'RUNNING'].includes(st)) {
        $('logStatus').textContent = st === 'SUCCESS' ? '✓ 成功' : (st === 'FAIL' ? '✗ 失败（见日志）' : '✗ ' + st)
        $('logStatus').style.color = st === 'SUCCESS' ? '#67c23a' : '#f56c6c'
        try { es.close() } catch {}
        return
      }
      setTimeout(poll, 1500)
    }
    setTimeout(poll, 1200)
  }

  // ---------- 事件绑定 ----------
  $('fab').onclick = () => { $('panel').classList.add('open'); if (!state.cases.length) loadCases(1) }
  $('close').onclick = () => { $('panel').classList.remove('open') }
  $('btnScan').onclick = doScan
  $('btnReload').onclick = () => loadCases(state.page)
  $('prev').onclick = () => loadCases(Math.max(1, state.page - 1))
  $('next').onclick = () => loadCases(state.page + 1)
  let st
  $('search').oninput = (e) => { clearTimeout(st); st = setTimeout(() => { state.keyword = e.target.value.trim(); loadCases(1) }, 300) }
  shadow.querySelectorAll('.tabs .t').forEach(t => {
    t.onclick = () => {
      shadow.querySelectorAll('.tabs .t').forEach(x => x.classList.remove('active'))
      t.classList.add('active')
      const tab = t.dataset.tab
      $('tab-list').style.display = tab === 'list' ? '' : 'none'
      if (tab === 'scan') doScan()
    }
  })

  // 读取配置展示 root
  api('/api/v1/easytest/config').then(r => {
    if (r?.data?.root) $('rootHint').textContent = '· ' + r.data.root
  }).catch(() => {})
})()
