/* MQTT 反向控制调试工具（工具箱 · live 模式）
   本地注入指令走与 Broker 下行相同的命令管线（校验/TTL/去重/统一写服务/响应组装），
   用于在 broker 尚未联通或 ACL 未放行时验证指令契约与写链路。 */
let mqttCmdPoints = [];
let mqttCmdStatus = null;
let mqttCmdLastReq = null;
let mqttCmdLastMode = 'local';
let mqttCmdLastRespCompletedAt = null;
let mqttCmdHistory = [];
let mqttCmdBusy = false;
let mqttCmdClockOffset = 0; /* 网关时间 - 浏览器时间（毫秒），用于校正指令 sent_at_ms */

function mqttCmdEsc(v){
  return (typeof escHtml === 'function') ? escHtml(v == null ? '' : String(v))
    : String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function mqttCmdNewId(prefix){
  return prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
}
function mqttCmdRenderStatus(){
  const box = $('#tbMqttCmdStatus');
  if(!box) return;
  const st = mqttCmdStatus;
  if(!st){ box.textContent = '正在读取反向控制状态…'; return; }
  const ops = Array.isArray(st.allowed_operators) && st.allowed_operators.length
    ? st.allowed_operators.join('、') : '不限制';
  let text = 'MQTT 上报：' + (st.mqtt_enabled ? '启用' : '停用')
    + ' · 反向控制：' + (st.enabled ? '启用' : '停用')
    + ' · 连接：' + (st.connected ? '已连接' : '未连接')
    + ' · 指令订阅：' + (st.subscribed ? '已订阅' : (st.subscribe_error ? '订阅失败' : '未订阅')) + '\n'
    + '指令主题：' + (st.command_topic || '—') + ' → 响应主题：' + (st.response_topic || '—')
    + ' · QoS ' + (st.qos === undefined ? '—' : st.qos)
    + ' · 默认 TTL ' + (st.default_ttl_ms === undefined ? '—' : st.default_ttl_ms) + ' ms'
    + ' · 单条最大点位数 ' + (st.max_writes === undefined ? '—' : st.max_writes) + '\n'
    + (Array.isArray(st.supported_versions) && st.supported_versions.length ? '支持版本：v' + st.supported_versions.join('/v') + ' · ' : '')
    + (Array.isArray(st.supported_operations) && st.supported_operations.length ? '支持操作：' + st.supported_operations.join('、') + ' · ' : '')
    + (st.max_payload_bytes === undefined ? '' : '最大报文 ' + st.max_payload_bytes + ' 字节 · ')
    + (st.dedup_window_ms === undefined ? '' : '去重窗口 ' + st.dedup_window_ms + ' ms（仅进程内，重启失效）\n')
    + '操作员白名单：' + ops;
  if(st.subscribe_error && !st.subscribed) text += '\n订阅失败原因：' + st.subscribe_error;
  const lc = st.last_command;
  if(lc && lc.last_processed_at_ms){
    let t = '—';
    try{ t = new Date(lc.last_processed_at_ms).toLocaleTimeString(); }catch(e){}
    text += '\n最近指令：' + t + ' · ' + (lc.last_request_id || '—')
      + ' · ' + (lc.last_status || '—') + '/' + (lc.last_code || '—')
      + (lc.last_message ? ' · ' + lc.last_message : '');
  }
  box.textContent = text;
}
function mqttCmdRenderPoints(){
  const sel = $('#tbMqttCmdPoint');
  if(!sel) return;
  const prev = sel.value;
  if(!mqttCmdPoints.length){
    sel.innerHTML = '<option value="">未找到 writable=true 的点位（请先配置可写点位并保存）</option>';
    return;
  }
  sel.innerHTML = mqttCmdPoints.map(p => {
    const name = p.name ? (' · ' + p.name) : '';
    const dev = p.device_id ? (' [' + p.device_id + ']') : '';
    return '<option value="' + mqttCmdEsc(p.id) + '">' + mqttCmdEsc(p.id + name + dev) + '</option>';
  }).join('');
  if(prev && mqttCmdPoints.some(p => p.id === prev)) sel.value = prev;
}
function mqttCmdRenderHistory(){
  const box = $('#tbMqttCmdHistory');
  if(!box) return;
  if(!mqttCmdHistory.length){ box.textContent = '暂无发送记录（保留最近 20 条）'; return; }
  box.innerHTML = mqttCmdHistory.slice(0, 20).map(h =>
    '<div>' + mqttCmdEsc(h.at) + ' · ' + (h.mode === 'broker' ? 'Broker 环回' : '本地注入')
    + ' · ' + mqttCmdEsc(h.rid) + ' · 点位 ' + mqttCmdEsc(h.point)
    + ' = ' + mqttCmdEsc(h.value) + ' · ' + mqttCmdEsc(h.status) + '/' + mqttCmdEsc(h.code)
    + ' · ' + mqttCmdEsc(h.ms) + ' ms' + (h.replayed ? ' · 同 request_id 重发' : '') + '</div>'
  ).join('');
}
function mqttCmdSyncClock(){
  const st = mqttCmdStatus;
  const serverTs = st ? Number(st.server_ts) : NaN;
  if(Number.isFinite(serverTs) && serverTs > 0) mqttCmdClockOffset = serverTs - Date.now();
}
async function mqttCmdRefreshStatusOnly(){
  try{
    mqttCmdStatus = await GwApi.mqttCommandStatus();
    mqttCmdSyncClock();
    mqttCmdRenderStatus();
  }catch(e){ /* 保留旧状态，不覆盖发送结果 */ }
}
async function mqttCmdRefresh(){
  const box = $('#tbMqttCmdStatus');
  if(box) box.textContent = '正在读取反向控制状态…';
  try{
    mqttCmdStatus = await GwApi.mqttCommandStatus();
    mqttCmdSyncClock();
  }catch(e){
    mqttCmdStatus = null;
    if(box) box.textContent = '读取状态失败：' + ((e && e.message) || '未知错误');
    return;
  }
  mqttCmdRenderStatus();
  let cfg = null;
  try{ cfg = await GwApi.getConfig(); }catch(e){ cfg = null; }
  if(!cfg && window.__GwLiveState && window.__GwLiveState.remoteCfg) cfg = window.__GwLiveState.remoteCfg;
  const pts = (cfg && Array.isArray(cfg.points)) ? cfg.points : [];
  mqttCmdPoints = pts.filter(p => p && p.writable === true && p.id);
  mqttCmdRenderPoints();
  const op = $('#tbMqttCmdOperator');
  const allowedOps = (mqttCmdStatus && Array.isArray(mqttCmdStatus.allowed_operators)) ? mqttCmdStatus.allowed_operators : [];
  if(op && allowedOps.length && allowedOps.indexOf(String(op.value || '').trim()) < 0)
    op.value = allowedOps[0];
}
function mqttCmdSetBusy(on){
  mqttCmdBusy = on;
  ['tbMqttCmdSend', 'tbMqttCmdReload'].forEach(id => { const b = $('#' + id); if(b) b.disabled = on; });
  const rb = $('#tbMqttCmdResend');
  if(rb) rb.disabled = on || !mqttCmdLastReq;
}
async function mqttCmdSend(req, isResend, mode){
  if(mqttCmdBusy) return;
  const useMode = mode === 'broker' ? 'broker' : 'local';
  mqttCmdSetBusy(true);
  const reqBox = $('#tbMqttCmdReqJson');
  const respBox = $('#tbMqttCmdRespJson');
  const resBox = $('#tbMqttCmdResult');
  if(reqBox) reqBox.textContent = JSON.stringify(req, null, 2);
  if(respBox) respBox.textContent = '等待响应…';
  if(resBox) resBox.textContent = useMode === 'broker'
    ? '正在经 Broker 环回：发布到指令主题 → Broker 投递回网关订阅 → worker 处理 → 发布响应…'
    : '正在通过本地注入管线执行指令（校验 → TTL/去重 → 统一写服务）…';
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  let ms = 0;
  /* 发送前即记录本次请求：即使 HTTP/环回超时失败，也可用同 request_id 幂等重发核实，
     避免用户直接重新生成新指令导致设备被二次写入。 */
  if(!isResend){ mqttCmdLastReq = req; mqttCmdLastMode = useMode; mqttCmdLastRespCompletedAt = null; }
  try{
    const resp = await GwApi.mqttCommandDebug(req, useMode);
    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    ms = Math.round(t1 - t0);
    const hadBaseline = mqttCmdLastRespCompletedAt !== null;
    const respCompletedAt = resp ? (resp.completed_at_ms !== undefined ? resp.completed_at_ms : null) : null;
    if(mqttCmdLastRespCompletedAt === null) mqttCmdLastRespCompletedAt = respCompletedAt;
    if(respBox) respBox.textContent = JSON.stringify(resp, null, 2);
    const status = (resp && resp.status) || 'unknown';
    const code = (resp && resp.code) || '';
    const results = (resp && Array.isArray(resp.results)) ? resp.results : [];
    let note = '';
    if(isResend && hadBaseline && mqttCmdLastRespCompletedAt !== null && respCompletedAt === mqttCmdLastRespCompletedAt)
      note = '\n同 request_id 重发命中幂等回放：响应时间与首次一致，未二次执行写入。';
    else if(isResend && hadBaseline)
      note = '\n同 request_id 重发返回了新的响应时间：请确认是否命中缓存或 request_id 已变化。';
    else if(isResend)
      note = '\n首次请求失败后重发已收到响应：可能是幂等回放，也可能是首次执行成功；请结合响应与设备状态确认。';
    if(useMode === 'broker') note += '\n本次经 Broker 环回（耗时含发布/订阅投递往返）。';
    if(resBox){
      resBox.innerHTML = '<span class="k">模式</span> ' + (useMode === 'broker' ? 'Broker 环回' : '本地注入')
        + ' · <span class="k">状态</span> ' + mqttCmdEsc(status)
        + ' · <span class="k">错误码</span> ' + mqttCmdEsc(code)
        + ' · <span class="k">耗时</span> ' + mqttCmdEsc(ms) + ' ms\n'
        + '<span class="k">说明</span> ' + mqttCmdEsc((resp && resp.message) || '')
        + (results.length ? '\n' + results.map(r => '· 点位 ' + mqttCmdEsc(r.point_id) + ' → ' + mqttCmdEsc(r.outcome)
            + (r.code ? '[' + mqttCmdEsc(r.code) + ']' : '')
            + '（值 ' + mqttCmdEsc(r.value) + '）' + (r.message ? ' ' + mqttCmdEsc(r.message) : '')).join('\n') : '')
        + (note ? '\n' + mqttCmdEsc(note.trim()) : '');
    }
    mqttCmdHistory.unshift({
      at: new Date().toLocaleTimeString(), rid: req.request_id, mode: useMode,
      point: (req.writes && req.writes[0] && req.writes[0].point_id) || '—',
      value: (req.writes && req.writes[0] && req.writes[0].value),
      status: status, code: code, ms: ms, replayed: !!isResend
    });
    mqttCmdHistory = mqttCmdHistory.slice(0, 20);
    mqttCmdRenderHistory();
  }catch(err){
    const t1 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    ms = Math.round(t1 - t0);
    if(respBox) respBox.textContent = '';
    if(resBox) resBox.textContent = '指令请求失败（' + (useMode === 'broker' ? 'Broker 环回' : '本地注入') + '）：'
      + ((err && err.message) || '未知错误')
      + (err && err.code !== undefined ? '（code=' + err.code + '）' : '')
      + '\n提示：请求失败时指令可能已到达网关并执行；请点击「同 request_id 重发」核实结果，'
      + '不要直接重新生成指令重复写设备。';
    mqttCmdHistory.unshift({
      at: new Date().toLocaleTimeString(), rid: req.request_id, mode: useMode,
      point: (req.writes && req.writes[0] && req.writes[0].point_id) || '—',
      value: (req.writes && req.writes[0] && req.writes[0].value),
      status: 'error', code: (err && err.code !== undefined ? String(err.code) : 'E_REQUEST'),
      ms: ms, replayed: !!isResend
    });
    mqttCmdHistory = mqttCmdHistory.slice(0, 20);
    mqttCmdRenderHistory();
  }finally{
    mqttCmdSetBusy(false);
    mqttCmdRefreshStatusOnly();
  }
}
function mqttCmdBuildAndSend(){
  const sel = $('#tbMqttCmdPoint');
  const valEl = $('#tbMqttCmdValue');
  const opEl = $('#tbMqttCmdOperator');
  const ttlEl = $('#tbMqttCmdTtl');
  const modeEl = $('#tbMqttCmdMode');
  const mode = modeEl ? String(modeEl.value || 'local') : 'local';
  const pointId = sel ? String(sel.value || '').trim() : '';
  const rawVal = valEl ? String(valEl.value || '').trim() : '';
  const val = Number(rawVal);
  const operator = opEl ? String(opEl.value || '').trim() : '';
  const ttlRaw = ttlEl ? String(ttlEl.value || '').trim() : '';
  const ttl = Number(ttlRaw);
  if(!pointId){ if(typeof toast === 'function') toast('请选择可写点位'); return; }
  if(rawVal === '' || !isFinite(val)){
    if(valEl){ valEl.classList.add('bad'); valEl.focus(); }
    if(typeof toast === 'function') toast('请输入合法的数字写入值');
    return;
  }
  if(valEl) valEl.classList.remove('bad');
  if(!/^\d+$/.test(ttlRaw) || ttl < 100 || ttl > 600000){
    if(ttlEl){ ttlEl.classList.add('bad'); ttlEl.focus(); }
    if(typeof toast === 'function') toast('TTL 必须是 100 ~ 600000 之间的整数毫秒');
    return;
  }
  if(ttlEl) ttlEl.classList.remove('bad');
  if(mode === 'broker' && mqttCmdStatus && (!mqttCmdStatus.connected || !mqttCmdStatus.subscribed)){
    if(typeof toast === 'function') toast('Broker 环回需要 MQTT 已连接且已订阅指令主题（请先检查 Broker/ACL 并刷新状态）');
    return;
  }
  const st = mqttCmdStatus || {};
  const req = {
    version: 2,
    request_id: mqttCmdNewId('web'),
    gateway_id: st.gateway_id || '',
    operation: 'write_points',
    sent_at_ms: Date.now() + mqttCmdClockOffset,
    ttl_ms: ttl,
    operator: operator,
    writes: [{ point_id: pointId, value: val }]
  };
  mqttCmdSend(req, false, mode);
}
function mqttCmdToolBody(){
  return `
    <div class="fp-out" id="tbMqttCmdStatus">正在读取反向控制状态…</div>
    <div class="gw-row">
      <button class="btn-light" id="tbMqttCmdReload" type="button">刷新状态 / 可写点位</button>
    </div>
    <div class="fp-frow">
      <div class="fld"><label>可写点位（仅 writable=true）</label><select id="tbMqttCmdPoint"><option value="">加载中…</option></select></div>
      <div class="fld"><label>写入值</label><input id="tbMqttCmdValue" inputmode="decimal" placeholder="请输入数字" autocomplete="off" /></div>
      <div class="fld"><label>operator</label><input id="tbMqttCmdOperator" value="mqtt-debug" placeholder="操作员（白名单启用时必填）" /></div>
      <div class="fld"><label>TTL（毫秒）</label><input id="tbMqttCmdTtl" value="5000" inputmode="numeric" placeholder="100 ~ 600000" /></div>
      <div class="fld"><label>调试模式</label><select id="tbMqttCmdMode">
        <option value="local">本地注入（同一管线，不经过 Broker）</option>
        <option value="broker">Broker 环回（发布 → 订阅 → 处理 → 响应）</option>
      </select><div class="d-hint">Broker 环回会真实发布到指令主题并等待网关订阅处理，用于验证 ACL 与双向链路。</div></div>
    </div>
    <div class="gw-row">
      <button class="btn-light pri" id="tbMqttCmdSend" type="button">发送指令</button>
      <button class="btn-light" id="tbMqttCmdResend" type="button" disabled>同 request_id 重发（验证幂等）</button>
    </div>
    <div class="fp-frow">
      <div class="fld"><label>请求 JSON</label><div class="fp-out" id="tbMqttCmdReqJson">发送后在此展示自动生成的指令 JSON（version / request_id / gateway_id / operation / sent_at_ms / writes）</div></div>
      <div class="fld"><label>响应 JSON</label><div class="fp-out" id="tbMqttCmdRespJson">等待响应</div></div>
    </div>
    <div class="fp-out" id="tbMqttCmdResult">本地注入走与 Broker 下行相同的命令管线：JSON 校验 → TTL / request_id 去重 → 统一写服务（白名单 / 范围 / 三态 / 审计）→ 响应组装。选择 Broker 环回可进一步验证真实发布/订阅/ACL 全链路。</div>
    <div class="fp-out gw-maxh200" id="tbMqttCmdHistory">暂无发送记录（保留最近 20 条）</div>`;
}
function mqttCmdToolBind(){
  mqttCmdRenderHistory();
  const rb0 = $('#tbMqttCmdResend');
  if(rb0) rb0.disabled = !mqttCmdLastReq;
  const reload = $('#tbMqttCmdReload');
  if(reload) reload.addEventListener('click', () => mqttCmdRefresh());
  const send = $('#tbMqttCmdSend');
  if(send) send.addEventListener('click', () => mqttCmdBuildAndSend());
  const resend = $('#tbMqttCmdResend');
  if(resend) resend.addEventListener('click', () => {
    if(!mqttCmdLastReq){ if(typeof toast === 'function') toast('请先发送一次指令'); return; }
    mqttCmdSend(mqttCmdLastReq, true, mqttCmdLastMode);
  });
  mqttCmdRefresh();
}
