const $ = id => document.getElementById(id);
let snapshot, loading = false, selectedId = null;
const ms = value => value === undefined || value === null ? '—' : value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`;
const time = value => value ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) : '—';
const stages = { received: '接收请求', validating: '校验参数', running: '执行中', connecting: '连接上游', waiting_output: '等待模型输出', retry_wait: '等待重试', streaming: '输出中', tool_calls: '返回工具调用', completed: '已完成', failed: '失败', generating: '生成图像', editing: '编辑图像', analyzing: '分析图像' };
const outcomes = { succeeded: '成功', failed: '失败', cancelled: '取消' };
function node(tag, text, className) { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; if (className) el.className = className; return el; }
function empty(parent, text) { parent.replaceChildren(node('div', text, 'empty')); }
function notice(text) { $('notice').textContent = text; $('notice').hidden = !text; }
async function api(url) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(url, { headers: $('key').value ? { Authorization: `Bearer ${$('key').value}` } : {}, cache: 'no-store', signal: controller.signal });
    if (response.status === 401) throw new Error('需要有效的 API Key，请在上方填写后刷新。');
    if (!response.ok) throw new Error(`状态接口返回 HTTP ${response.status}`);
    return response;
  } finally { clearTimeout(timer); }
}
function match(value) { const search = $('search').value.trim().toLowerCase(); return !search || JSON.stringify(value).toLowerCase().includes(search); }
function pill(text, className) { return node('span', text, `pill ${className}`); }
function requestLink(id) { const button = node('button', id.slice(0, 12), 'request-link'); button.title = id; button.onclick = () => showDetail(id); return button; }
function logLines(parent, entries) {
  parent.replaceChildren();
  if (!entries.length) return empty(parent, '暂无匹配日志');
  for (const e of entries) {
    const { time: timestamp, level, event, id, ...data } = e;
    parent.append(node('div', `${time(timestamp)}  ${level.toUpperCase().padEnd(5)} ${event}  ${JSON.stringify(data)}`, `log-line ${level}`));
  }
}
function render() {
  if (!snapshot) return;
  const s = snapshot, c = s.counts, ended = c.succeeded + c.failed + c.cancelled;
  $('active-count').textContent = s.active.length; $('total').textContent = c.total;
  $('outcomes').textContent = `${c.succeeded} / ${c.failed} / ${c.cancelled}`;
  $('success-rate').textContent = ended ? `已结束请求成功率 ${(c.succeeded / ended * 100).toFixed(1)}%` : '尚无已结束请求';
  $('latency').textContent = `${ms(s.latency.averageMs)} / ${ms(s.latency.p95Ms)}`;
  $('sample-size').textContent = `最近 ${s.latency.sampleSize} 条请求（含恢复的历史）`;
  $('retries').textContent = c.retries; $('memory').textContent = `${(s.memory.rssBytes / 1048576).toFixed(0)} MB`;
  $('uptime').textContent = `已运行 ${Math.floor(s.uptimeSeconds / 3600)}h ${Math.floor(s.uptimeSeconds / 60) % 60}m · Heap ${(s.memory.heapUsedBytes / 1048576).toFixed(0)} MB`;
  $('service-info').textContent = `端口 ${s.service.port} · 文本 ${s.service.chatBackend} · app-server ${s.service.appServer} · 外部工具 Responses（按请求检测）`;
  $('updated').textContent = `更新于 ${time(s.now)}`;
  const max = Math.max(1, ...s.timeline.map(b => b.total)); $('chart').replaceChildren();
  for (const b of s.timeline) {
    const column = node('div', undefined, 'bar'); column.title = `${time(b.time)} · ${b.total} 请求 · ${b.failed} 失败 · ${b.cancelled} 取消`;
    const bad = node('div', undefined, 'bar-bad'), good = node('div', undefined, 'bar-good');
    bad.style.height = `${(b.failed + b.cancelled) / max * 90}%`; good.style.height = `${(b.total - b.failed - b.cancelled) / max * 90}%`;
    column.append(good, bad); $('chart').append(column);
  }
  const active = s.active.filter(match); $('active').replaceChildren();
  if (!active.length) empty($('active'), s.active.length ? '没有匹配的活跃请求' : '当前没有正在运行的请求');
  for (const r of active) {
    const row = node('div', undefined, 'active-row'), identity = node('div');
    identity.append(requestLink(r.requestId), node('span', `  ${r.model || '—'} · ${r.backend || r.route}`));
    row.append(identity, pill(stages[r.stage] || r.stage, 'ok'), node('span', `${ms(r.elapsedMs)} · 重试 ${r.retries}`)); $('active').append(row);
  }
  $('requests').replaceChildren();
  const rows = s.recent.filter(r => match(r) && (!$('outcome').value || r.outcome === $('outcome').value));
  for (const r of rows) {
    const tr = node('tr'), a = node('td'); a.append(node('div', time(r.startedAt)), requestLink(r.requestId));
    const b = node('td', r.model || '—'); b.append(node('small', `${r.backend || '—'} · ${r.route}${r.stream ? ' · SSE' : ''}`));
    const c = node('td'); c.append(pill(outcomes[r.outcome] || r.outcome, r.outcome === 'succeeded' ? 'ok' : r.outcome)); c.append(node('small', `HTTP ${r.httpStatus} · 状态 ${r.status}`));
    tr.append(a, b, c, node('td', `${ms(r.durationMs)} / ${ms(r.firstOutputMs)}`), node('td', `${r.retries || 0} / ${r.toolCalls || 0} / ${r.totalTokens ?? '—'}`), node('td', r.code || '—'));
    $('requests').append(tr);
  }
  if (!rows.length) { const tr = node('tr'), td = node('td', '暂无匹配请求'); td.colSpan = 6; tr.append(td); $('requests').append(tr); }
  const matchingRequests = new Set([...s.active, ...s.recent].filter(match).map(r => r.requestId));
  logLines($('logs'), s.logs.filter(e => (match(e) || matchingRequests.has(e.requestId)) && (!$('level').value || e.level === $('level').value)));
  $('logging-status').textContent = `日志队列 ${s.logging.pendingWrites} · 丢弃 ${s.logging.droppedWrites} · 写入失败 ${s.logging.writeErrors}${s.logging.lastWriteError ? ` (${s.logging.lastWriteError})` : ''}`;
  if (s.logging.writeErrors || s.logging.droppedWrites) notice('日志写入出现异常或队列已丢弃记录，请检查磁盘空间及 LOG_DIR 目录权限；内存看板仍可查看。');
  else if (s.service.appServer === 'unavailable') notice('Codex app-server 当前不可用，纯文本请求可能失败。外部工具使用独立的 Responses 路径。');
}
async function refresh() {
  if (loading) return; loading = true; $('refresh').disabled = true;
  try {
    snapshot = await (await api('/api/ops/overview')).json(); notice('');
    $('connection').textContent = '服务已连接'; $('connection').className = 'pill ok'; render();
    if (selectedId && $('detail').open) await loadDetail(selectedId);
  } catch (error) {
    $('connection').textContent = '连接异常'; $('connection').className = 'pill failed';
    notice(`${error.message} ${snapshot ? '当前显示上次成功获取的数据。' : ''}`);
  } finally { loading = false; $('refresh').disabled = false; }
}
async function loadDetail(id) {
  const d = await (await api(`/api/ops/requests/${encodeURIComponent(id)}`)).json();
  $('detail-summary').textContent = JSON.stringify(d.request, null, 2); logLines($('detail-events'), d.logs);
}
async function showDetail(id) {
  selectedId = id; $('detail-summary').textContent = '正在加载…'; $('detail-events').replaceChildren();
  if (!$('detail').open) $('detail').showModal();
  try { await loadDetail(id); } catch (e) { $('detail-summary').textContent = e.message; }
}
$('close').onclick = () => { selectedId = null; $('detail').close(); };
$('detail').addEventListener('close', () => { selectedId = null; });
$('refresh').onclick = refresh; $('key').onchange = refresh;
for (const id of ['search', 'outcome', 'level']) $(id).addEventListener('input', render);
$('download').onclick = async () => {
  try {
    const params = new URLSearchParams(); if ($('level').value) params.set('level', $('level').value);
    const response = await api(`/api/ops/logs/export?${params}`), blob = await response.blob();
    const url = URL.createObjectURL(blob), a = node('a'); a.href = url; a.download = 'codex2api-logs.ndjson'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) { notice(e.message); }
};
setInterval(() => { if ($('auto').checked && !document.hidden) refresh(); }, 5000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && $('auto').checked) refresh(); });
refresh();
