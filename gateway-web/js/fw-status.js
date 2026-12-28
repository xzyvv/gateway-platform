/* 北向配置 · 运行状态页签（真实数据来自网关北向运行状态接口）
   目标：把「配置」和「运行」分开，运行状态不挤占目标参数表单；
   只读展示通道连接 / 待发积压 / 累计发送 / 最近错误 / 实时广播丢帧。
   实时模式下进入页签立即刷新并按 5 秒轮询，页面隐藏或离开页签/页面时停止。 */
const FW_ST_REFRESH_MS = 5000;
let fwStTimer = 0;
let fwStReqSeq = 0;
let fwStLoading = false;
let fwStLastData = null;
let fwStLastAt = 0;
/* 配置页目标卡片也要回写运行时连接状态：与状态页共用同一份 /api/north/status */
let fwStTargetTimer = 0;
let fwStTargetReqSeq = 0;
let fwStTargetLoading = false;
let fwStTargetQueued = false;
let fwStTargetAt = 0;
let fwStTargetErr = '';
function fwStSetHtml(html){
  const body = document.getElementById('fwStBody');
  if(!body) return false;
  if(body._gwHtml === html) return false;
  body._gwHtml = html;
  body.innerHTML = html;
  return true;
}

function fwStIsLive(){
  return typeof GwApi !== 'undefined' && GwApi.mode === 'live';
}
function fwStNum(v, fallback){
  const n = Number(v);
  return Number.isFinite(n) ? n : (fallback == null ? 0 : fallback);
}
function fwStFmt(v){
  return fwStNum(v).toLocaleString('zh-CN');
}
function fwStEsc(v){
  return typeof escHtml === 'function'
    ? escHtml(v == null ? '' : String(v))
    : String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function fwStPaneOn(){
  const pane = document.getElementById('fwPaneStatus');
  return !!(pane && pane.classList.contains('on'));
}
function fwStPageActive(){
  return typeof curPage !== 'undefined' && curPage === 'forward' && fwStPaneOn();
}
function fwStTime(ms){
  try{
    return new Date(ms).toLocaleTimeString('zh-CN', {hour12: false});
  }catch(e){
    return '—';
  }
}
function fwStSetUpdated(text, bad){
  const el = document.getElementById('fwStUpdated');
  if(!el) return;
  el.textContent = text;
  el.title = bad ? '上次刷新失败，以下为上次成功读取的数据' : '数据来源：网关北向运行状态';
}
function fwStSetBusy(on){
  const btn = document.getElementById('fwStRefresh');
  if(!btn) return;
  btn.disabled = !!on;
  btn.classList.toggle('fw-st-btn-spin', !!on);
}
/* 运行时只映射首条启用的同协议目标；这里仅用模型给通道补上可读的目标名称与生效提示 */
function fwStEffectiveTarget(proto){
  const want = String(proto || '').trim().toLowerCase();
  const list = (typeof fwTargets !== 'undefined' && Array.isArray(fwTargets)) ? fwTargets : [];
  return list.find(t => t && t.on && String(t.proto || '').trim().toLowerCase() === want) || null;
}
function fwStRenderMock(){
  fwStSetHtml('<div class="fw-st-empty">当前为离线演示模式，北向运行状态需连接真实网关后查看。</div>');
  fwStSetUpdated('仅实时模式可用', false);
  fwStSetBusy(false);
}
function fwStBadge(cls, text){
  return '<span class="fw-st-badge ' + cls + '">' + fwStEsc(text) + '</span>';
}
function fwStChannelState(ch){
  if(!ch || !ch.enabled) return fwStBadge('off', '未启用');
  if(ch.connected === true) return fwStBadge('ok', '● 已连接');
  return fwStBadge('bad', '● 未连接');
}
function fwStChannelRow(ch, proto, mqttSent){
  if(!ch){
    return '<tr><td><b>' + proto + '</b></td><td colspan="5" class="fw-st-sub">后端未返回该通道信息</td></tr>';
  }
  const ex = ch.extra || {};
  const target = fwStEffectiveTarget(proto);
  const targetName = target ? target.name : '—';
  const targetSub = target ? '首条启用 · 热生效' : '未配置启用目标';
  const pending = fwStNum(ch.queue_length);
  const addr = proto === 'MQTT' ? (ex.broker || '') : (ex.url || '');
  const errText = ex.last_error ? String(ex.last_error) : '';
  const extraTags = proto === 'MQTT' && (ex.circuit_open === true)
    ? ' ' + fwStBadge('warn', '熔断中')
    : '';
  const sf = proto === 'Webhook'
    ? fwStFmt(ex.success_count) + ' / ' + fwStFmt(ex.failed_count)
    : fwStFmt(mqttSent) + ' / —';
  const errHtml = errText
    ? '<div class="fw-st-err" title="' + fwStEsc(errText) + '">' + fwStEsc(errText) + '</div>'
    : '';
  const addrHtml = addr
    ? '<div class="fw-st-sub" title="' + fwStEsc(addr) + '">' + fwStEsc(addr) + '</div>'
    : '';
  return '<tr>' +
    '<td><b>' + proto + '</b></td>' +
    '<td><div>' + fwStEsc(targetName) + '</div><div class="fw-st-sub">' + fwStEsc(targetSub) + '</div></td>' +
    '<td>' + fwStChannelState(ch) + extraTags + '</td>' +
    '<td class="num">' + fwStFmt(pending) + '</td>' +
    '<td class="num">' + sf + '</td>' +
    '<td>' + (errHtml || addrHtml || '<span class="fw-st-sub">—</span>') + (errHtml && addrHtml ? addrHtml : '') + '</td>' +
    '</tr>';
}
function fwStRenderContent(data){
  const agg = (data && data.aggregated) || {};
  const channels = Array.isArray(data && data.channels) ? data.channels : [];
  const sinks = Array.isArray(data && data.sinks) ? data.sinks : [];
  const mqtt = channels.find(c => c && (c.type === 'mqtt' || c.name === 'mqtt')) || null;
  const wh = channels.find(c => c && (c.type === 'http' || c.name === 'webhook')) || null;
  const mqttPending = fwStNum(mqtt && mqtt.queue_length);
  const whPending = fwStNum(wh && wh.queue_length);
  const totalPending = fwStNum(agg.pending_messages, mqttPending + whPending);
  const mqttEnabled = fwStNum(agg.mqtt);
  const httpEnabled = fwStNum(agg.http);
  const enabledCount = mqttEnabled + httpEnabled;
  const connectedCount = fwStNum(agg.mqtt_connected) + fwStNum(agg.http_connected);
  const mqttConn = !!(mqtt && mqtt.connected === true);
  const whConn = !!(wh && wh.connected === true);
  const whEx = (wh && wh.extra) || {};
  const whSuccess = fwStNum(whEx.success_count);
  const whFailed = fwStNum(whEx.failed_count);
  const totalSent = fwStNum(agg.total_messages_sent);
  const mqttSent = Math.max(0, totalSent - whSuccess);
  const queueLen = fwStNum(agg.data_queue_length);
  const th = agg.queue_thresholds || {};
  const warnAt = fwStNum(th.warning);
  const errAt = fwStNum(th.error);
  let queueCls = '';
  let queueFoot = '数据队列同时充当本地历史库';
  if(errAt > 0 && queueLen >= errAt){
    queueCls = 'bad';
    queueFoot = '已超过错误阈值 ' + fwStFmt(errAt);
  }else if(warnAt > 0 && queueLen >= warnAt){
    queueCls = 'warn';
    queueFoot = '已超过警告阈值 ' + fwStFmt(warnAt);
  }else if(warnAt > 0){
    queueFoot = '警告 ' + fwStFmt(warnAt) + ' / 错误 ' + fwStFmt(errAt);
  }
  const connCls = enabledCount === 0 ? '' : (connectedCount === enabledCount ? 'good' : 'bad');
  const pendingCls = totalPending > 0 ? 'warn' : '';
  const sentCls = whFailed > 0 ? 'warn' : '';
  const connFoot = (mqttEnabled ? (mqttConn ? 'MQTT 已连' : 'MQTT 未连') : 'MQTT 未启用')
    + ' · ' + (httpEnabled ? (whConn ? 'Webhook 已连' : 'Webhook 未连') : 'Webhook 未启用');

  const kpis = '<div class="fp-kpis fw-st-kpis">' +
    '<div class="fp-kpi ' + connCls + '"><div class="k-label">已连接通道</div>' +
      '<div class="k-value">' + connectedCount + '<small>/ ' + enabledCount + ' 已启用</small></div>' +
      '<div class="k-foot" title="' + fwStEsc(connFoot) + '">' + fwStEsc(connFoot) + '</div></div>' +
    '<div class="fp-kpi ' + pendingCls + '"><div class="k-label">待发消息</div>' +
      '<div class="k-value">' + fwStFmt(totalPending) + '</div>' +
      '<div class="k-foot">MQTT ' + fwStFmt(mqttPending) + ' · HTTP ' + fwStFmt(whPending) + '</div></div>' +
    '<div class="fp-kpi ' + sentCls + '"><div class="k-label">本次运行累计发送</div>' +
      '<div class="k-value">' + fwStFmt(totalSent) + '</div>' +
      '<div class="k-foot">Webhook 失败 ' + fwStFmt(whFailed) + ' · 成功 ' + fwStFmt(whSuccess) + '</div></div>' +
    '<div class="fp-kpi ' + queueCls + '"><div class="k-label">数据队列长度</div>' +
      '<div class="k-value">' + fwStFmt(queueLen) + '</div>' +
      '<div class="k-foot" title="' + fwStEsc(queueFoot) + '">' + fwStEsc(queueFoot) + '</div></div>' +
    '</div>';

  const channelPanel = '<div class="fw-st-panel">' +
    '<h4>通道状态<span class="hint">连接 · 待发积压 · 最近错误</span></h4>' +
    '<div class="fw-st-table-wrap"><table class="fw-st-table" aria-label="北向通道运行状态">' +
      '<thead><tr><th>通道</th><th>生效目标</th><th>状态</th><th>待发</th><th>成功 / 失败</th><th>最近错误 / 地址</th></tr></thead>' +
      '<tbody>' + fwStChannelRow(mqtt, 'MQTT', mqttSent) + fwStChannelRow(wh, 'Webhook') + '</tbody>' +
    '</table></div>' +
    '<div class="fw-st-sub gw-mt8">待发量来自 outbox（尚未确认送达）；数据队列同时充当本地历史库，不等同于发送积压。</div>' +
    '</div>';

  const lag = agg.lagged_by_consumer || {};
  const lagTotal = fwStNum(agg.lagged_dropped_batches);
  const sinkTable = sinks.length
    ? '<div class="fw-st-table-wrap gw-mt8"><table class="fw-st-table" aria-label="Sink 发送统计">' +
        '<thead><tr><th>Sink</th><th>发送</th><th>丢弃</th><th>队列深度</th></tr></thead><tbody>' +
        sinks.map(s => '<tr><td>' + fwStEsc(s.name) + '</td><td class="num">' + fwStFmt(s.send_total) +
          '</td><td class="num">' + fwStFmt(s.dropped_total) + '</td><td class="num">' + fwStFmt(s.channel_depth) + '</td></tr>').join('') +
        '</tbody></table></div>'
    : '<div class="fw-st-sub gw-mt8">无 Sink 统计</div>';
  const sinkPanel = '<div class="fw-st-panel">' +
    '<h4>实时广播与 Sink<span class="hint">按消费端拆分丢帧</span></h4>' +
    '<div class="fw-st-line"><span>实时广播丢帧 ' + fwStBadge(lagTotal > 0 ? 'warn' : 'ok', lagTotal > 0 ? fwStFmt(lagTotal) + ' 批' : '无丢帧') + '</span>' +
      '<span class="fw-st-sub">north ' + fwStFmt(lag.north) + ' · websocket ' + fwStFmt(lag.websocket) + ' · alarm ' + fwStFmt(lag.alarm) + '</span></div>' +
    sinkTable +
    '</div>';

  const healthPanel = '<div class="fw-st-panel">' +
    '<h4>通道健康判定<span class="hint">MQTT / Webhook</span></h4>' +
    '<div class="fw-st-line"><span>健康状态</span>' +
      fwStBadge(data && data.healthy ? 'ok' : 'bad', data && data.healthy ? '健康' : '存在异常通道') + '</div>' +
    '<div class="fw-st-sub gw-mt6">数据来源：网关北向运行状态 · 每 5 秒自动刷新（页面隐藏时暂停）</div>' +
    '</div>';

  return kpis + channelPanel +
    '<div class="fw-st-cols">' + sinkPanel + healthPanel + '</div>';
}
function fwStRender(data, err){
  const banner = err
    ? '<div class="fw-st-stale">刷新失败：' + fwStEsc(err) + '（显示上次成功读取的数据，可点右上角重试）</div>'
    : '';
  fwStSetHtml(banner + fwStRenderContent(data));
}
function fwStRenderError(err){
  if(fwStLastData){
    fwStRender(fwStLastData, err);
    return;
  }
  fwStSetHtml('<div class="fw-st-empty">读取北向运行状态失败：' + fwStEsc(err) +
    '<br><button class="btn-light" type="button" data-fwst-retry>重试</button></div>');
}
async function fwStLoad(){
  if(!fwStIsLive()){ fwStRenderMock(); return; }
  if(fwStLoading) return;
  fwStLoading = true;
  fwStSetBusy(true);
  const seq = ++fwStReqSeq;
  try{
    const data = await GwApi.getNorthStatus();
    if(seq !== fwStReqSeq) return;
    fwStLastData = data || {};
    fwStLastAt = Date.now();
    fwStTargetAt = fwStLastAt;
    fwStTargetErr = '';
    if(typeof fwApplyRuntimeTargetStates === 'function') fwApplyRuntimeTargetStates(fwStLastData);
    if(typeof fwSyncTargetHint === 'function') fwSyncTargetHint();
    fwStRender(fwStLastData, '');
    fwStSetUpdated('更新于 ' + fwStTime(fwStLastAt) + ' · 每 5 秒自动刷新', false);
  }catch(e){
    if(seq !== fwStReqSeq) return;
    const msg = (e && e.message) ? e.message : '读取运行状态失败';
    fwStTargetErr = msg;
    if(typeof fwSyncTargetHint === 'function') fwSyncTargetHint();
    fwStRenderError(msg);
    fwStSetUpdated('刷新失败 ' + fwStTime(Date.now()), true);
  }finally{
    if(seq === fwStReqSeq){
      fwStLoading = false;
      fwStSetBusy(false);
    }
  }
}
function fwStStopTimer(){
  if(fwStTimer){ clearInterval(fwStTimer); fwStTimer = 0; }
}
function fwStStartTimer(){
  fwStStopTimer();
  fwStTimer = setInterval(() => {
    if(fwStPageActive() && document.visibilityState === 'visible') fwStLoad();
  }, FW_ST_REFRESH_MS);
}
function fwStTargetActive(){
  return typeof curPage !== 'undefined' && curPage === 'forward' && !fwStPaneOn();
}
function fwStStopTargetTimer(){
  if(fwStTargetTimer){ clearInterval(fwStTargetTimer); fwStTargetTimer = 0; }
}
function fwStStopTargetSync(){
  fwStStopTargetTimer();
  fwStTargetReqSeq++;
  fwStTargetLoading = false;
  fwStTargetQueued = false;
}
function fwStStartTargetTimer(){
  fwStStopTargetTimer();
  fwStTargetTimer = setInterval(() => {
    if(fwStTargetActive() && document.visibilityState === 'visible') fwStSyncTargets();
  }, FW_ST_REFRESH_MS);
}
async function fwStSyncTargets(){
  if(!fwStIsLive() || typeof fwApplyRuntimeTargetStates !== 'function') return;
  if(fwStTargetLoading){ fwStTargetQueued = true; return; }
  fwStTargetLoading = true;
  const seq = ++fwStTargetReqSeq;
  try{
    const data = await GwApi.getNorthStatus();
    if(seq !== fwStTargetReqSeq) return;
    fwStTargetAt = Date.now();
    fwStTargetErr = '';
    fwApplyRuntimeTargetStates(data);
    if(typeof fwSyncTargetHint === 'function') fwSyncTargetHint();
  }catch(e){
    if(seq !== fwStTargetReqSeq) return;
    fwStTargetErr = (e && e.message) ? e.message : '请求失败';
    if(typeof fwSyncTargetHint === 'function') fwSyncTargetHint();
    /* 状态读取失败保留上次状态，不打断配置页 */
  }finally{
    if(seq === fwStTargetReqSeq){
      fwStTargetLoading = false;
      if(fwStTargetQueued){
        fwStTargetQueued = false;
        if(fwStTargetActive() && document.visibilityState === 'visible') fwStSyncTargets();
      }
    }
  }
}
function fwStatusTabChange(name){
  if(name !== 'status'){
    fwStStopTimer();
    fwStReqSeq++;
    fwStLoading = false;
    fwStSetBusy(false);
    if(fwStIsLive()){
      fwStStartTargetTimer();
      fwStSyncTargets();
    }else{
      fwStStopTargetSync();
      if(typeof fwSyncTargetHint === 'function') fwSyncTargetHint();
    }
    return;
  }
  fwStStopTargetSync();
  if(!fwStIsLive()){ fwStRenderMock(); return; }
  if(fwStLastData){
    fwStRender(fwStLastData, '');
    fwStSetUpdated('更新于 ' + fwStTime(fwStLastAt) + ' · 每 5 秒自动刷新', false);
  }else{
    fwStSetHtml('<div class="fp-empty">正在读取北向运行状态…</div>');
  }
  fwStStartTimer();
  fwStLoad();
}
function fwStatusStop(){
  fwStStopTimer();
  fwStStopTargetSync();
  fwStReqSeq++;
  fwStLoading = false;
  fwStSetBusy(false);
}
function fwStatusOnForwardRender(){
  if(!fwStIsLive()){
    if(fwStPaneOn()) fwStRenderMock();
    return;
  }
  if(fwStPaneOn()){
    fwStStopTargetSync();
    /* 目标切换 / 配置拉取后刷新一次，让生效目标名称与运行数据保持同步 */
    fwStStartTimer();
    fwStLoad();
    return;
  }
  /* 配置 / 规则页签：目标卡片状态由 /api/north/status 回写并每 5 秒刷新 */
  fwStStopTimer();
  fwStStartTargetTimer();
  fwStSyncTargets();
}
(function bindFwStatus(){
  const btn = document.getElementById('fwStRefresh');
  if(btn) btn.addEventListener('click', () => { if(fwStIsLive()) fwStLoad(); });
  const tgtRetry = document.getElementById('fwStSyncRetry');
  if(tgtRetry) tgtRetry.addEventListener('click', async () => {
    if(tgtRetry.disabled) return;
    if(!fwStIsLive()){ if(typeof fwSyncTargetHint === 'function') fwSyncTargetHint(); return; }
    tgtRetry.disabled = true;
    try{ await fwStSyncTargets(); }finally{ tgtRetry.disabled = false; }
  });
  const body = document.getElementById('fwStBody');
  if(body) body.addEventListener('click', e => {
    if(e.target && e.target.closest && e.target.closest('[data-fwst-retry]') && fwStIsLive()) fwStLoad();
  });
  document.addEventListener('visibilitychange', () => {
    if(document.visibilityState !== 'visible' || !fwStIsLive()) return;
    if(fwStPageActive()) fwStLoad();
    else if(fwStTargetActive()) fwStSyncTargets();
  });
})();
