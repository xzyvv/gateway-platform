/* 拆分自 forward.js：北向目标表单状态、校验、回填与协议字段切换 */
let fwCur = 0;
/* 正在编辑的规则下标：-1 表示新增，>=0 表示原位编辑某条规则 */
let fwEditRule = -1;
/* 当前正在编辑哪套协议参数：切换协议时先落盘旧的那套，再换组 */
let fwProtoNow = 'MQTT';
/* 端口是否被用户手改过：未手改时，切换传输加密可按 1883 ↔ 8883 自动跟随；手改后不再覆盖 */
let fwPortTouched = false;
const hostOk = v => /^\d{1,5}$/.test(v) && Number(v) > 0 && Number(v) <= 65535;
/* 主机地址：IPv4、[IPv6] 或域名。纯点分数字必须过 IPv4 校验，避免 300.1.1.1 这类"像 IP"的值被放过；
   IPv6 与后端一致使用 [地址] 形式（端口填在 port），用 URL 解析器校验字面量合法性 */
function isFwIpv6Text(s){
  if(!/^[0-9a-fA-F:.]+$/.test(s) || s.indexOf(':') < 0) return false;
  try { new URL('http://[' + s + ']/'); return true; } catch(e) { return false; }
}
function isFwHostText(v){
  if(v.startsWith('[') || v.endsWith(']')){
    if(!(v.startsWith('[') && v.endsWith(']'))) return false;
    return isFwIpv6Text(v.slice(1, -1));
  }
  if(/^\d+(\.\d+){3}$/.test(v)) return typeof isIpv4Text === 'function' ? isIpv4Text(v) : true;
  return /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(v);
}
/* 网络连通检测的请求序号：切换目标 / 修改表单时自增，丢弃过期的异步回调 */
let fwConnSeq = 0;
/* 北向发送参数：表单 → 模型对象（只读取，校验通过后才写回） */
function readFwSend(){
  const out = {};
  /* 传输/报文参数仅 Webhook 使用；MQTT 不写入这些字段 */
  if((fwProtoNow || 'MQTT') === 'Webhook')
    FW_SEND_FIELDS.forEach(f => { out[f.key] = $('#' + f.id).value.trim(); });
  /* 目标级统一配置批量上送周期与数据点上报策略（映射 mqtt.publish_interval / reporting.default_policy） */
  out.ptCycle = ($('#fwPtCycle').value || '').trim();
  out.reportStrategy = ($('#fwReportStrategy') || {}).value || 'full_detail';
  out.reportWindow = (($('#fwReportWindow') || {}).value || '').trim();
  out.reportFunc = ($('#fwReportFunc') || {}).value || 'last';
  out.deadband = (($('#fwDeadband') || {}).value || '0').trim();
  out.heartbeat = (($('#fwHeartbeat') || {}).value || '0').trim();
  return out;
}
/* 变化上报联动：死区与无变化保底周期只在「变化上报 = 是」时需要；选「否」时禁用并说明原因，
   同时提示当前保底设置对「长时间静默可能被平台判离线」的影响 */
function syncFwDead(){
  /* 上报策略统一在目标与参数配置：窗口/函数仅 window_aggregate 可见，并刷新说明 */
  const strategy = ($('#fwReportStrategy') || {}).value || 'full_detail';
  const isWin = strategy === 'window_aggregate';
  ['fldFwReportWindow', 'fldFwReportFunc'].forEach(id => {
    const el = $('#' + id);
    if(el) el.style.display = isWin ? '' : 'none';
  });
  const cycle = ($('#fwPtCycle') || {}).value || '5';
  const cycHint = $('#fwPtCycleLabelHint');
  if(cycHint) cycHint.textContent = `周期类策略的出队节拍（当前 ${cycle} s）`;
  const stHint = $('#fwStrategyHint');
  if(stHint) stHint.textContent = FW_STRATEGY_DESC[strategy] || FW_STRATEGY_DESC.full_detail;
  syncFwPolicyAvailability();
  syncFwTransportAvailability();
}
/* 当前生效目标：与后端 apply_effective_north_targets 同优先级——第一条启用 MQTT，其次第一条启用 Webhook */
function fwPolicyTargetIdx(){
  let mqttIdx = -1, hookIdx = -1;
  fwTargets.forEach((t, i) => {
    if(!t || !t.on) return;
    if(t.proto === 'MQTT' && mqttIdx < 0) mqttIdx = i;
    else if(t.proto === 'Webhook' && hookIdx < 0) hookIdx = i;
  });
  return mqttIdx >= 0 ? mqttIdx : hookIdx;
}
/* 策略唯一生效目标约束：已启用但不是生效目标时锁定策略输入并明确提示，避免界面值被运行时忽略 */
function syncFwPolicyAvailability(){
  const cur = fwTargets[fwCur];
  const effIdx = fwPolicyTargetIdx();
  const hasEff = effIdx >= 0;
  const effName = hasEff && fwTargets[effIdx] ? (fwTargets[effIdx].name || fwTargets[effIdx].proto || '') : '';
  const locked = !!(cur && cur.on && hasEff && fwCur !== effIdx);
  ['fwPtCycle','fwReportStrategy','fwReportWindow','fwReportFunc','fwDeadband','fwHeartbeat'].forEach(id => {
    const el = $('#' + id); if(el) el.disabled = locked;
  });
  const scope = $('#fwScopeHint');
  if(!scope) return;
  let extra = '';
  if(locked){
    extra = `当前策略与上报周期由生效目标「${escHtml(effName)}」统一控制；本目标已启用但不是生效目标，此处参数暂不生效。`;
  }else if(cur && !cur.on){
    extra = '当前目标未启用；保存并启用为生效目标后，这里配置的策略才会生效。';
  }else if(hasEff){
    extra = `当前生效目标：${escHtml(effName)}（策略与上报周期作用于全部点位）。`;
  }
  scope.innerHTML = '统一配置全部数据点的上报策略与上报周期；本地历史与实时画面始终保留原始样本。'
    + '<strong>报警事件不走这里</strong>：点位报警、系统告警走独立事件通道，出现即发；报警规则只在网关本地生效。'
    + (extra ? ' ' + extra : '');
}
/* 传输与单报文上限仅 Webhook 使用：MQTT 由 QoS/保活与库层确认机制控制，整段隐藏 */
function syncFwTransportAvailability(proto){
  const p = proto || fwProtoNow || ($('#fwProto') || {}).value || 'MQTT';
  const webhook = p === 'Webhook';
  ['fwTransportSec','fwLimitSec'].forEach(id => { const el = $('#' + id); if(el) el.hidden = !webhook; });
  ['fwSendTimeout','fwSendRetry','fwSendMaxPts'].forEach(id => { const el = $('#' + id); if(el) el.disabled = !webhook; });
  const hint = $('#fwSendSupportHint');
  if(hint) hint.textContent = '重试间隔由后端指数退避自动处理，无需配置。';
}
/* 布尔项统一为开关：隐藏域沿用原下拉的 value 口径，校验 / 脏检查 / 预览逻辑无需改口径；
   开关的 aria-checked 与右侧文字由隐藏域值反推，保证以代码改值（回填 / 导入 / 重置）后也同步 */
function syncFwSwitches(){
  [['fwMqttResume', 'fwMqttResumeSw', 'fwMqttResumeTxt', '启用', '停用'],
   ['fwMqttClean', 'fwMqttCleanSw', 'fwMqttCleanTxt', '启用', '停用'],
   ['fwMqttCmdEnabled', 'fwMqttCmdSw', 'fwMqttCmdTxt', '启用', '停用']].forEach(([inputId, btnId, txtId, onVal, offVal]) => {
    const inp = $('#' + inputId), btn = $('#' + btnId), txt = $('#' + txtId);
    if(!inp || !btn) return;
    const on = inp.value === onVal;
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    if(txt) txt.textContent = on ? onVal : offVal;
  });
  /* 反向控制默认关闭：未启用时收起主题 / TTL / 白名单 / 预览明细，只保留开关，减少长表单噪声 */
  const cmdOn = ($('#fwMqttCmdEnabled') || {}).value === '启用';
  $$('#fwPaneCfg .fw-cmd-detail').forEach(el => el.classList.toggle('off', !cmdOn));
}
/* MQTT 5.0：Clean Start 停用时若会话过期时间仍为 0/空，自动补 3600，
   避免“停用清理会话却断线即清会话”的默认组合；用户手动改过则不覆盖 */
function syncFwMqttSessionDefault(){
  const verEl = $('#fwMqttVer'), cleanEl = $('#fwMqttClean'), exp = $('#fwMqttSessionExpiry');
  const ver = (verEl || {}).value || '3.1.1';
  const clean = (cleanEl || {}).value || '启用';
  if(!exp) return false;
  const v = String(exp.value || '').trim();
  if(ver === '5.0' && clean === '停用' && (v === '' || v === '0')){
    exp.value = '3600';
    return true;
  }
  return false;
}
/* 发送参数的最坏耗时估算：首发 1 次 + 重试 N 次，每次都要等满超时再加一次重试间隔。
   只做提示不写模型；填写无效或超上限时仍由保存校验拦截 */
function updateFwSendEst(){
  const el = $('#fwSendEst'); if(!el) return;
  const proto = fwProtoNow || ($('#fwProto') || {}).value || 'MQTT';
  if(proto !== 'Webhook'){
    el.textContent = '';
    el.classList.remove('warn');
    return;
  }
  const tEl = $('#fwSendTimeout'), rEl = $('#fwSendRetry');
  if(!tEl || !rEl) return;
  const tv = tEl.value.trim(), rv = rEl.value.trim();
  if(!/^\d+$/.test(tv) || !/^\d+$/.test(rv) || Number(tv) < 1){
    el.textContent = '最坏耗时：填好发送超时与最大尝试次数后自动估算';
    el.classList.remove('warn');
    return;
  }
  const timeout = Number(tv), attempts = Math.max(1, Number(rv));
  const worst = timeout * attempts;
  const sec = worst >= 1000 ? `${Number((worst / 1000).toFixed(2))} s` : `${worst} ms`;
  const attemptText = attempts <= 1 ? '最多尝试 1 次（不重试）' : `最多尝试 ${attempts} 次`;
  el.textContent = `最坏约 ${sec}（${attemptText}：超时 ${timeout} ms × ${attempts}；重试间隔由后端指数退避自动处理）`;
  const over = timeout > 300000 || Number(rv) > 100;
  el.classList.toggle('warn', over);
  if(over) el.textContent += ' · 超上限，保存会被拦截（超时 ≤ 300000 ms，最大尝试次数 ≤ 100）';
}
/* 补传自检：按当前目标的启用数据点规则与上送周期估算产生速率，
   与缓存上限 / 补传速率对比给出可读结论，并可一键把补传速率调到建议值 */
function fwResumeCalc(){
  const max = Number(($('#fwMqttResumeMax') || {}).value || '');
  const rate = Number(($('#fwMqttResumeRate') || {}).value || '');
  const cycle = Number(($('#fwPtCycle') || {}).value || '');
  /* 变化上报 / 触发方式 / 死区已下沉到点位级 ReportPolicy，不再由目标级估算 */
  const changeOn = false;
  const trig = '按目标上报策略';
  const t = fwTargets[fwCur];
  const rules = t ? (t.rules || []).filter(r => frKindOf(r) === 'point' && r.on !== false) : [];
  const pts = rules.length;
  const prod = cycle > 0 && pts > 0 ? pts / cycle : 0;
  return {max, rate, cycle, changeOn, trig, pts, prod};
}
function fmtFwRate(n){ return isFinite(n) ? String(Number(n.toFixed(2))) : '0'; }
function updateFwResumeCheck(){
  const txt = $('#fwResumeCheckText'), btn = $('#fwResumeSuggest');
  if(!txt) return;
  const box = $('#fwResumeCheck');
  const on = ($('#fwMqttResume') || {}).value === '启用';
  const c = fwResumeCalc();
  if(!on){
    txt.textContent = '断点续传停用：不写 outbox、不做 outbox 重放，无需设置缓存与补传速率。';
    txt.classList.remove('warn');
    if(box) box.classList.remove('warn');
    if(btn){ btn.hidden = true; btn.dataset.rate = ''; }
    return;
  }
  const parts = [];
  if(c.max > 0 && c.rate > 0){
    const sec = c.max / c.rate;
    const secTxt = sec >= 60 ? `${Number(sec.toFixed(1))} s（约 ${Number((sec / 60).toFixed(1))} 分钟）` : `${Number(sec.toFixed(1))} s`;
    parts.push(`补完缓存 ${c.max} 条 ÷ ${c.rate} 条/秒 = 需 ${secTxt}`);
  }else{
    parts.push('缓存上限与补传速率需填正整数');
  }
  if(c.prod > 0){
    parts.push(`当前 ${c.pts} 条启用数据点规则 ÷ ${c.cycle} s 周期 ≈ 产生 ${fmtFwRate(c.prod)} 条/秒`
      + '（按每周期每点一条估算上限；快照 / 变化类策略实际产生量更低）');
  }else{
    parts.push(c.pts === 0 ? '当前目标还没有启用的数据点规则，暂不能估算产生速率' : '批量上送周期无效，暂不能估算产生速率');
  }
  let warn = false, suggested = 0;
  if(c.prod > 0 && c.rate > 0){
    if(c.prod > c.rate){
      warn = true;
      suggested = Math.min(10000, Math.ceil(c.prod * 1.5));
      parts.push(`产生速率 ${fmtFwRate(c.prod)} 条/秒 > 补传速率 ${c.rate} 条/秒，断线积压会追不上；建议补传速率 ≥ ${suggested} 条/秒`);
    }else{
      parts.push('产生速率不高于补传速率，恢复后可逐步消化积压');
    }
  }
  txt.textContent = parts.join('；');
  txt.classList.toggle('warn', warn);
  if(box) box.classList.toggle('warn', warn);
  if(btn){
    const show = on && suggested > 0 && suggested !== c.rate;
    btn.hidden = !show;
    if(show) btn.textContent = `按当前规则建议：${suggested} 条/秒`;
    btn.dataset.rate = show ? String(suggested) : '';
  }
}
function fillFwSend(t){
  const s = targetSend(t);
  FW_SEND_FIELDS.forEach(f => { const el = $('#' + f.id); if(el) el.value = s[f.key] != null ? s[f.key] : FW_SEND_DEFAULT[f.key]; });
  const c = $('#fwPtCycle');
  if(c) c.value = s.ptCycle;
  [['fwReportStrategy','reportStrategy'],['fwReportWindow','reportWindow'],['fwReportFunc','reportFunc'],['fwDeadband','deadband'],['fwHeartbeat','heartbeat']].forEach(([id, key]) => {
    const el = $('#' + id);
    if(el) el.value = s[key];
  });
  syncFwSwitches();
  syncFwDead();
  updateFwSendEst();
  syncFrPolicy();
}
/* 把当前表单读成一个与模型无关的「待校验值」对象：
   DOM 校验与未选中目标的模型校验共用同一套规则，避免两处校验口径漂移 */
function readFwForm(){
  const proto = fwProtoNow;
  const g = FW_PROTO_GROUPS[proto] || FW_PROTO_GROUPS['MQTT'];
  const vals = {};
  g.fields.forEach((id, i) => {
    const el = $('#' + id);
    vals[g.keys[i]] = el ? String(el.value || '').trim() : '';
  });
  return {
    name: $('#fwName').value.trim(), host: $('#fwHost').value.trim(),
    port: $('#fwPort').value.trim(), proto: proto, send: readFwSend(), vals: vals,
    extraTopics: proto === 'MQTT' ? fwParseExtraTopics($('#fwMqttExtraTopics') ? $('#fwMqttExtraTopics').value : '') : []
  };
}
/* 从模型取一个目标的已保存值：给「开启未选中的目标」做校验，不依赖当前表单 */
function fwModelForm(t){
  const proto = FW_PROTO_GROUPS[t.proto] ? t.proto : 'MQTT';
  const g = FW_PROTO_GROUPS[proto];
  const o = targetOpts(t, proto);
  const vals = {};
  g.keys.forEach(k => { vals[k] = String(o[k] == null ? '' : o[k]).trim(); });
  const s = targetSend(t);
  const send = {};
  if(proto === 'Webhook')
    FW_SEND_FIELDS.forEach(f => { send[f.key] = String(s[f.key] == null ? '' : s[f.key]).trim(); });
  send.ptCycle = String(s.ptCycle == null ? '' : s.ptCycle).trim();
  ['reportStrategy','reportWindow','reportFunc','deadband','heartbeat'].forEach(k => {
    send[k] = String(s[k] == null ? '' : s[k]).trim();
  });
  return {name:String(t.name || '').trim(), host:String(t.host || '').trim(),
    port:String(t.port == null ? '' : t.port).trim(), proto:proto, send:send, vals:vals,
    extraTopics: proto === 'MQTT' ? fwParseExtraTopics(o.extraTopics) : []};
}
/* 校验一份待校验值；返回里带 field（出错的 DOM id），保存 / 启停 / 检查表单定位都用它。
   同名目标会在卡片、规则归属里无法区分，保存前直接拦掉。 */
/* MQTT 反向控制参数校验：与后端 north_targets/command.rs 与 mqtt.command_errors 同口径 */
function fwCheckMqttCommand(vals, extraTopics){
  const gw = String(vals.clientId || '').trim() || 'gateway';
  const topicRaw = String(vals.cmdTopic || '').trim();
  const respRaw = String(vals.cmdRespTopic || '').trim();
  const topic = topicRaw || ('gateway/' + gw + '/cmd/write');
  const resp = respRaw || ('gateway/' + gw + '/cmd/response');
  const terr = fwMqttTopicErr(topic);
  if(terr) return {ok:false, msg:'反向控制指令主题' + terr + '（留空时请确保网关标识可作主题）', field:'fwMqttCmdTopic'};
  const rerr = fwMqttTopicErr(resp);
  if(rerr) return {ok:false, msg:'反向控制响应主题' + rerr + '（留空时请确保网关标识可作主题）', field:'fwMqttCmdRespTopic'};
  if(topic === resp)
    return {ok:false, msg:'反向控制指令主题与响应主题不能相同（须主题分离）', field:'fwMqttCmdRespTopic'};
  const reserved = [];
  const main = String(vals.topic || '').trim();
  if(main) reserved.push(main);
  (extraTopics || []).forEach(t => reserved.push(t));
  const alarm = String(vals.alarmTopic || '').trim();
  if(alarm) reserved.push(alarm); else if(main) reserved.push(main.replace(/\/+$/, '') + '/alarm');
  const resume = String(vals.resumeTopic || '').trim();
  if(resume) reserved.push(resume);
  const will = String(vals.will || '').trim();
  if(will) reserved.push(will); else if(main) reserved.push(main.replace(/\/+$/, '') + '/status');
  if(reserved.indexOf(topic) >= 0)
    return {ok:false, msg:'反向控制指令主题「' + topic + '」与数据 / 报警 / 状态 / 补传主题冲突', field:'fwMqttCmdTopic'};
  if(reserved.indexOf(resp) >= 0)
    return {ok:false, msg:'反向控制响应主题「' + resp + '」与数据 / 报警 / 状态 / 补传主题冲突', field:'fwMqttCmdRespTopic'};
  if(['0', '1', '2'].indexOf(String(vals.cmdQos || '')) < 0)
    return {ok:false, msg:'反向控制 QoS 仅支持 0 / 1 / 2', field:'fwMqttCmdQos'};
  const ttl = String(vals.cmdTtlMs || '').trim();
  if(!/^\d+$/.test(ttl) || Number(ttl) < 100 || Number(ttl) > 600000)
    return {ok:false, msg:'反向控制默认 TTL 必须是 100 ~ 600000 之间的整数毫秒', field:'fwMqttCmdTtlMs'};
  const mw = String(vals.cmdMaxWrites || '').trim();
  if(!/^\d+$/.test(mw) || Number(mw) < 1 || Number(mw) > 64)
    return {ok:false, msg:'反向控制单条最大点位数必须是 1 ~ 64 之间的整数', field:'fwMqttCmdMaxWrites'};
  const ops = String(vals.cmdOperators || '').split(/[\n,，;；]+/).map(s => s.trim()).filter(Boolean);
  if(ops.length > 32)
    return {ok:false, msg:'反向控制操作员白名单最多 32 个，当前 ' + ops.length + ' 个', field:'fwMqttCmdOperators'};
  for(let i = 0; i < ops.length; i++){
    if([...ops[i]].length > 64 || /[\x00-\x1f\x7f-\x9f]/.test(ops[i]))
      return {ok:false, msg:'操作员白名单第 ' + (i + 1) + ' 项长度不能超过 64 字符且不能含控制字符', field:'fwMqttCmdOperators'};
  }
  return null;
}
/* 反向控制主题预览：随网关标识 / 指令主题 / 响应主题即时刷新，避免用户误以为留空就是不订阅 */
function updateFwCmdPreview(){
  const el = $('#fwMqttCmdPreview');
  if(!el) return;
  const on = ($('#fwMqttCmdEnabled') || {}).value === '启用';
  const gw = String(($('#fwMqttClientId') || {}).value || '').trim() || 'gateway';
  const topic = String(($('#fwMqttCmdTopic') || {}).value || '').trim() || ('gateway/' + gw + '/cmd/write');
  const resp = String(($('#fwMqttCmdRespTopic') || {}).value || '').trim() || ('gateway/' + gw + '/cmd/response');
  const qos = String(($('#fwMqttCmdQos') || {}).value || '1');
  el.textContent = (on ? '已启用：' : '未启用（保存后不订阅）：')
    + '网关订阅 ' + topic + '，响应发布到 ' + resp + '（QoS ' + qos + '）。'
    + 'Broker ACL 需分别放行订阅指令主题、发布响应主题（以及原有数据/报警/状态主题）；响应不进入数据 outbox/断点续传队列。';
}
/* MQTT 发布主题校验：与后端 validate_mqtt_topic 保持一致（控制字符/空格/#+/$ 前缀/非 ASCII 拒绝）。 */
function fwMqttTopicErr(topic){
  if(/[\x00-\x1F\x7F-\x9F]/.test(topic)) return '不能包含控制字符';
  if(/\s/.test(topic)) return '不能包含空格';
  if(topic.charAt(0) === '$') return '不能以 $ 开头（Broker 系统保留前缀）';
  if(/[#+]/.test(topic)) return '不能包含 # 或 +（发布主题不支持通配符）';
  if(/[^\x00-\x7F]/.test(topic)) return '只能用英文、数字和符号，不能包含中文';
  return '';
}
/* 长度校验统一按 UTF-8 字节数，与后端 String::len 口径一致（JS .length 是 UTF-16 码元，中文会低估） */
function fwUtf8Bytes(s){
  s = String(s == null ? '' : s);
  if(typeof TextEncoder === 'function') return new TextEncoder().encode(s).length;
  try { return encodeURIComponent(s).replace(/%[0-9A-F]{2}/gi, '_').length; } catch(e) { return s.length; }
}
/* 自定义请求头拆分：与后端 header_entries 一致（按行；整行含分号且每段都有冒号时按分号拆） */
function fwHeaderEntries(raw){
  const out = [];
  String(raw == null ? '' : raw).split(/\r?\n/).forEach(line => {
    const s = line.trim();
    if(!s) return;
    if(s.indexOf(';') >= 0){
      const segs = s.split(';').map(x => x.trim()).filter(Boolean);
      if(segs.length > 1 && segs.every(x => x.indexOf(':') >= 0)){ out.push.apply(out, segs); return; }
    }
    out.push(s);
  });
  return out;
}
function fwHeaderEntryErr(entry){
  const i = entry.indexOf(':');
  if(i < 0) return '应为「名称: 值」';
  if(!entry.slice(0, i).trim() || !entry.slice(i + 1).trim()) return '名称和值都不能为空';
  return '';
}
function fwCheckTarget(t, f, selfIdx){
  if(!t) return {ok:false, msg:'没有选中的目标', field:'fwName'};
  f = f || {};
  const name = String(f.name || '').trim();
  const host = String(f.host || '').trim();
  const port = String(f.port || '').trim();
  if(!name) return {ok:false, msg:'目标名称不能为空', field:'fwName'};
  if(fwTargets.some((x, i) => i !== selfIdx && String(x.name || '').trim() === name))
    return {ok:false, msg:`已存在同名目标「${name}」，请换个名称`, field:'fwName'};
  if(!host) return {ok:false, msg:'主机地址不能为空', field:'fwHost'};
  if(!isFwHostText(host)) return {ok:false, msg:'主机地址需为 IPv4 / [IPv6] / 域名，如 192.168.1.200 或 [::1]', field:'fwHost'};
  if(!hostOk(port)) return {ok:false, msg:'端口号必须是 1-65535 的数字', field:'fwPort'};
  const send = f.send || {};
  const sv = key => String(send[key] == null ? '' : send[key]).trim();
  const proto = FW_PROTO_GROUPS[f.proto] ? f.proto : 'MQTT';
  if(proto === 'Webhook'){
    if(!/^\d+$/.test(sv('timeout')) || Number(sv('timeout')) < 1 || Number(sv('timeout')) > 300000)
      return {ok:false, msg:'北向发送超时必须是 1 ~ 300000 之间的整数毫秒', field:'fwSendTimeout'};
    if(!/^\d+$/.test(sv('retry')) || Number(sv('retry')) > 100)
      return {ok:false, msg:'最大尝试次数（含首次）必须是 0 ~ 100 之间的整数（0 与 1 均只发 1 次，不重试）', field:'fwSendRetry'};
    if(!/^\d+$/.test(sv('maxPts')) || Number(sv('maxPts')) < 1 || Number(sv('maxPts')) > 1000)
      return {ok:false, msg:'单报文最多测点数必须是 1 ~ 1000 之间的整数', field:'fwSendMaxPts'};
  }
  /* 非生效目标已启用时策略/周期字段被锁定（disabled），校验跳过，避免历史非法值锁死保存 */
  const policyLocked = !!(selfIdx != null && selfIdx >= 0 && t.on && selfIdx !== fwPolicyTargetIdx());
  if(!policyLocked){
    if(!/^\d+$/.test(sv('ptCycle')) || Number(sv('ptCycle')) < 1 || Number(sv('ptCycle')) > 86400)
      return {ok:false, msg:'上报周期必须是 1 ~ 86400 之间的整数秒', field:'fwPtCycle'};
    const rpStrategy = sv('reportStrategy') || 'full_detail';
    if(['full_detail','latest_snapshot','window_aggregate','immediate','coalesced'].indexOf(rpStrategy) < 0)
      return {ok:false, msg:'上报策略取值非法', field:'fwReportStrategy'};
    const rpDead = sv('deadband') === '' ? '0' : sv('deadband');
    if(!/^\d+(\.\d+)?$/.test(rpDead))
      return {ok:false, msg:'变化死区必须是非负数值（0 = 任何差异）', field:'fwDeadband'};
    const rpHb = sv('heartbeat') === '' ? '0' : sv('heartbeat');
    if(!/^\d+$/.test(rpHb) || Number(rpHb) > 2592000)
      return {ok:false, msg:'心跳补发周期必须是 0 ~ 2592000 之间的整数秒（0 = 关闭）', field:'fwHeartbeat'};
    if(rpStrategy === 'window_aggregate'){
      const rpWin = sv('reportWindow');
      if(!/^\d+$/.test(rpWin) || Number(rpWin) < 1 || Number(rpWin) > 2592000)
        return {ok:false, msg:'聚合窗口必须是 1 ~ 2592000 之间的整数秒', field:'fwReportWindow'};
      if(['last','avg','max','min','sum'].indexOf(sv('reportFunc')) < 0)
        return {ok:false, msg:'聚合函数取值非法', field:'fwReportFunc'};
    }
  }
  const g = FW_PROTO_GROUPS[proto];
  const vals = {};
  g.keys.forEach(k => { vals[k] = String(f.vals && f.vals[k] != null ? f.vals[k] : '').trim(); });
  const fid = key => {
    const i = g.keys.indexOf(key);
    return i >= 0 ? g.fields[i] : '';
  };
  if(proto === 'MQTT' && !vals.topic)
    return {ok:false, msg:'MQTT 的数据主题（Topic）不能为空', field:fid('topic')};
  /* 发布主题不能带控制字符/空格与通配符（发布不支持 # / +），不能以 $ 开头，且只用 ASCII：
     与后端 north_targets 校验及 mqtt.topic 校验同一口径，避免前端通过、保存才失败 */
  if(proto === 'MQTT' && vals.topic){
    const terr = fwMqttTopicErr(vals.topic);
    if(terr) return {ok:false, msg:'数据主题' + terr, field:fid('topic')};
  }
  let extraTopics = [];
  if(proto === 'MQTT'){
    extraTopics = fwParseExtraTopics(f.extraTopics);
    if(extraTopics.length > 8)
      return {ok:false, msg:'MQTT 附加发布主题最多 8 个，当前 ' + extraTopics.length + ' 个', field:'fwMqttExtraTopics'};
    const seenTopics = new Set();
    if(vals.topic) seenTopics.add(vals.topic);
    for(let i = 0; i < extraTopics.length; i++){
      const ex = extraTopics[i], label = '附加发布主题第 ' + (i + 1) + ' 行';
      const exErr = fwMqttTopicErr(ex);
      if(exErr)
        return {ok:false, msg:label + exErr, field:'fwMqttExtraTopics'};
      if(seenTopics.has(ex))
        return {ok:false, msg: ex === vals.topic ? label + '不能与主发布主题相同' : label + '重复：' + ex, field:'fwMqttExtraTopics'};
      seenTopics.add(ex);
    }
  }
  if(proto === 'MQTT' && vals.keep !== ''){
    if(!/^\d+$/.test(vals.keep))
      return {ok:false, msg:'MQTT 的保活周期必须是整数秒', field:fid('keep')};
    {
      const kv = Number(vals.keep);
      if(kv < 5 || kv > 3600)
        return {ok:false, msg:'MQTT 的保活周期必须在 5 ~ 3600 秒之间', field:fid('keep')};
    }
  }
  if(proto === 'MQTT' && ['0', '1', '2'].indexOf(vals.qos) < 0)
    return {ok:false, msg:'MQTT QoS 仅支持 0 / 1 / 2', field:fid('qos')};
  if(proto === 'MQTT' && vals.clientId){
    if(fwUtf8Bytes(vals.clientId) > 128 || /[\x00-\x1f\x7f-\x9f]/.test(vals.clientId))
      return {ok:false, msg:'MQTT 网关标识长度不能超过 128 字节（UTF-8）且不能包含控制字符', field:fid('clientId')};
  }
  if(proto === 'MQTT' && vals.mqttClientId){
    if(fwUtf8Bytes(vals.mqttClientId) > 65535 || /[\x00-\x1f\x7f-\x9f]/.test(vals.mqttClientId))
      return {ok:false, msg:'MQTT 客户端 ID 长度不能超过 65535 字节（UTF-8）且不能包含控制字符', field:fid('mqttClientId')};
  }
  if(proto === 'MQTT' && vals.alarmTopic){
    const aerr = fwMqttTopicErr(vals.alarmTopic);
    if(aerr) return {ok:false, msg:'报警主题' + aerr, field:fid('alarmTopic')};
  }
  if(proto === 'MQTT' && vals.resumeTopic){
    const rerr = fwMqttTopicErr(vals.resumeTopic);
    if(rerr) return {ok:false, msg:'补传主题' + rerr, field:fid('resumeTopic')};
  }
  if(proto === 'MQTT' && vals.resumeRate !== ''){
    if(!/^\d+$/.test(vals.resumeRate) || Number(vals.resumeRate) < 1 || Number(vals.resumeRate) > 10000)
      return {ok:false, msg:'补传/上行限速必须是 1 ~ 10000 之间的整数条/秒（留空 = 不限速）', field:fid('resumeRate')};
  }
  /* 认证方式与传输加密解耦：选「用户名 / 密码」时两项都不能空；双向 TLS 需客户端证书与私钥 */
  if(proto === 'MQTT' && ['匿名', '用户名 / 密码'].indexOf(vals.auth) < 0)
    return {ok:false, msg:'MQTT 认证方式仅支持 匿名 / 用户名 / 密码', field:fid('auth')};
  if(proto === 'MQTT' && ['不加密', 'TLS 单向', 'TLS 双向'].indexOf(vals.tls) < 0)
    return {ok:false, msg:'MQTT 传输加密仅支持 不加密 / TLS 单向 / TLS 双向', field:fid('tls')};
  if(proto === 'MQTT' && vals.auth === '用户名 / 密码'){
    if(!vals.user)
      return {ok:false, msg:'用户名 / 密码认证需填写用户名', field:fid('user')};
    if(!vals.pass)
      return {ok:false, msg:'用户名 / 密码认证需填写密码', field:fid('pass')};
  }
  if(proto === 'MQTT'){
    if(vals.mqttVer !== '3.1.1' && vals.mqttVer !== '5.0')
      return {ok:false, msg:'MQTT 协议版本仅支持 3.1.1 或 5.0', field:fid('mqttVer')};
    if(vals.cleanSession !== '启用' && vals.cleanSession !== '停用')
      return {ok:false, msg:'Clean Session 取值非法', field:fid('cleanSession')};
    if(vals.mqttVer === '5.0' && vals.sessionExpiry !== ''){
      if(!/^\d+$/.test(vals.sessionExpiry) || Number(vals.sessionExpiry) > 4294967295)
        return {ok:false, msg:'MQTT 5.0 会话过期时间必须是 0 ~ 4294967295 之间的整数秒', field:fid('sessionExpiry')};
    }
    if(vals.ackTimeout !== ''){
      if(!/^\d+$/.test(vals.ackTimeout) || Number(vals.ackTimeout) < 1 || Number(vals.ackTimeout) > 300)
        return {ok:false, msg:'MQTT QoS 确认超时必须是 1 ~ 300 之间的整数秒（留空默认 10）', field:fid('ackTimeout')};
    }
    if(!/^\d+$/.test(vals.reconnect) || Number(vals.reconnect) < 1 || Number(vals.reconnect) > 3600)
      return {ok:false, msg:'断线重连初始间隔必须是 1 ~ 3600 之间的整数秒', field:fid('reconnect')};
    if(vals.tls === 'TLS 双向'){
      if(!vals.clientCert)
        return {ok:false, msg:'选择 TLS 双向时必须填写客户端证书路径', field:fid('clientCert')};
      if(!vals.clientKey)
        return {ok:false, msg:'选择 TLS 双向时必须填写客户端私钥路径', field:fid('clientKey')};
    }
    if(vals.will){
      const werr = fwMqttTopicErr(vals.will);
      if(werr) return {ok:false, msg:'遗嘱主题' + werr, field:fid('will')};
    } else if(vals.willPayload){
      return {ok:false, msg:'填写遗嘱内容时必须同时填写遗嘱主题', field:fid('will')};
    }
    if(vals.resume !== '启用' && vals.resume !== '停用')
      return {ok:false, msg:'断点续传取值非法', field:fid('resume')};
    if(vals.resumeStore !== '本地文件（断电保持）' && vals.resumeStore !== '内存')
      return {ok:false, msg:'断点续传缓存位置取值非法', field:fid('resumeStore')};
    if(vals.resumePolicy !== '覆盖最旧' && vals.resumePolicy !== '拒绝新数据')
      return {ok:false, msg:'断点续传写满策略取值非法', field:fid('resumePolicy')};
    if(!/^\d+$/.test(vals.resumeMax) || Number(vals.resumeMax) < 100 || Number(vals.resumeMax) > 1000000)
      return {ok:false, msg:'断点续传缓存上限必须是 100 ~ 1000000 之间的整数条', field:fid('resumeMax')};
    if(vals.cmdEnabled !== '启用' && vals.cmdEnabled !== '停用')
      return {ok:false, msg:'MQTT 反向控制开关取值非法（仅支持 启用 / 停用）', field:fid('cmdEnabled')};
    if(vals.cmdEnabled === '启用'){
      const cmdErr = fwCheckMqttCommand(vals, extraTopics);
      if(cmdErr) return cmdErr;
    }
  }
  if(proto === 'Webhook'){
    if(vals.method !== 'POST' && vals.method !== 'PUT')
      return {ok:false, msg:'Webhook 请求方法仅支持 POST / PUT', field:fid('method')};
    if(['HTTP（不加密）', 'HTTPS · 校验证书', 'HTTPS · 自定义 CA', 'HTTPS · 双向认证'].indexOf(vals.tls) < 0)
      return {ok:false, msg:'Webhook 传输加密选项非法，仅支持 HTTP（不加密）/ HTTPS 校验证书 / 自定义 CA / 双向认证', field:fid('tls')};
    if(vals.tls === 'HTTPS · 自定义 CA' && !vals.caCert)
      return {ok:false, msg:'选择 HTTPS · 自定义 CA 时必须填写 CA 证书路径', field:fid('caCert')};
    if(vals.tls === 'HTTPS · 双向认证'){
      if(!vals.clientCert)
        return {ok:false, msg:'选择 HTTPS · 双向认证时必须填写客户端证书路径', field:fid('clientCert')};
      if(!vals.clientKey)
        return {ok:false, msg:'选择 HTTPS · 双向认证时必须填写客户端私钥路径', field:fid('clientKey')};
    }
    if(!/^\//.test(vals.path))
      return {ok:false, msg:'Webhook 的回调路径需以 / 开头', field:fid('path')};
    if(/[\s\x00-\x1f\x7f-\x9f]/.test(vals.path))
      return {ok:false, msg:'Webhook 回调路径不能包含空白或控制字符', field:fid('path')};
    if(fwUtf8Bytes(vals.path) > 2048)
      return {ok:false, msg:'Webhook 回调路径长度不能超过 2048 字节（UTF-8）', field:fid('path')};
    if(vals.alarmPath){
      if(!/^\//.test(vals.alarmPath))
        return {ok:false, msg:'Webhook 报警回调路径需以 / 开头（留空复用数据回调地址）', field:fid('alarmPath')};
      if(/[\s\x00-\x1f\x7f-\x9f]/.test(vals.alarmPath))
        return {ok:false, msg:'Webhook 报警回调路径不能包含空白或控制字符', field:fid('alarmPath')};
      if(fwUtf8Bytes(vals.alarmPath) > 2048)
        return {ok:false, msg:'Webhook 报警回调路径长度不能超过 2048 字节（UTF-8）', field:fid('alarmPath')};
    }
    const origin = (vals.tls === 'HTTP（不加密）' ? 'http' : 'https') + '://' + host + ':' + port;
    if(fwUtf8Bytes(origin + vals.path) > 2048)
      return {ok:false, msg:'Webhook 回调地址总长度不能超过 2048 字节（UTF-8）', field:fid('path')};
    if(vals.alarmPath && fwUtf8Bytes(origin + vals.alarmPath) > 2048)
      return {ok:false, msg:'Webhook 报警回调地址总长度不能超过 2048 字节（UTF-8）', field:fid('alarmPath')};
    if(vals.okBody && !/^[A-Za-z_][A-Za-z0-9_.]*\s*==\s*\S+$/.test(vals.okBody))
      return {ok:false, msg:'成功响应体判定格式应为「字段==值」，如 code==0（留空只看 HTTP 2xx）', field:fid('okBody')};
    if(vals.clientId && (fwUtf8Bytes(vals.clientId) > 128 || /[\x00-\x1f\x7f-\x9f]/.test(vals.clientId)))
      return {ok:false, msg:'Webhook 网关标识长度不能超过 128 字节（UTF-8）且不能包含控制字符', field:fid('clientId')};
  }
  if(proto === 'Webhook' && vals.header !== FW_REDACTED_SECRET){
    /* live 读取后的脱敏占位符不是真实 header，保存时原样提交由后端还原 */
    const entries = fwHeaderEntries(vals.header);
    for(let i = 0; i < entries.length; i++){
      const herr = fwHeaderEntryErr(entries[i]);
      if(herr)
        return {ok:false, msg:'自定义请求头第 ' + (i + 1) + ' 行格式非法：' + herr + '（' + entries[i] + '）', field:fid('header')};
      /* 认证方式会写 Authorization 头并覆盖自定义头：同时配置容易产生「填了却被覆盖」的歧义 */
      if((vals.auth === 'Token' || vals.auth === 'Basic') && entries[i].slice(0, entries[i].indexOf(':')).trim().toLowerCase() === 'authorization')
        return {ok:false, msg:'已选择认证方式（Token / Basic）时，请勿在自定义请求头中重复配置 Authorization（会被认证方式覆盖）', field:fid('header')};
    }
  }
  if(proto === 'Webhook' && ['匿名', 'Token', 'Basic'].indexOf(vals.auth) < 0)
    return {ok:false, msg:'Webhook 认证方式仅支持 匿名 / Token / Basic', field:fid('auth')};
  if(proto === 'Webhook' && vals.auth !== '匿名' && !vals.token)
    return {ok:false, msg: vals.auth === 'Basic' ? 'Basic 认证需填写「用户名:密码」' : 'Token 认证需填写 Token', field:fid('token')};
  /* live 回传的 "********" 是后端脱敏占位，保存时由后端还原真实凭据，前端不能按明文格式拦截 */
  if(proto === 'Webhook' && vals.auth === 'Basic' && vals.token !== FW_REDACTED_SECRET){
    const ci = vals.token.indexOf(':');
    if(ci <= 0 || !vals.token.slice(0, ci).trim() || !vals.token.slice(ci + 1))
      return {ok:false, msg:'Basic 认证的凭据格式为「用户名:密码」，且用户名和密码都不能为空', field:fid('token')};
  }
  return {ok:true, t, name, host, port, proto, vals, send, extraTopics};
}
function validateFwForm(){
  const t = fwTargets[fwCur];
  if(!t) return {ok:false, msg:'没有选中的目标', field:'fwName'};
  return fwCheckTarget(t, readFwForm(), fwCur);
}
/* 校验通过才落盘；silent=true 用于离开/重绘前的静默检查（失败不展示提示，模型保持干净），
   其余场景失败时在表单内定位错误字段，而不是只弹一条会消失的 toast */
function commitFwForm(silent){
  const wasDirty = fwFormDirty();
  const r = validateFwForm();
  if(!r.ok){ if(!silent) showFwFormError(r.msg, r.field); return r; }
  clearFwFormError();
  const o = targetOpts(r.t, r.proto);
  Object.keys(r.vals).forEach(k => { o[k] = r.vals[k]; });
  r.t.name = r.name;
  r.t.host = r.host;
  r.t.port = r.port;
  r.t.proto = r.proto;
  r.t.send = Object.assign({}, r.send);
  /* 附加发布主题是数组，不放进 vals 的字符串循环里；随保存写回当前协议 */
  if(r.proto === 'MQTT') o.extraTopics = Array.isArray(r.extraTopics) ? r.extraTopics.slice() : [];
  /* 数据格式可选字段随「保存」统一写回当前协议，勾选不再绕过保存即时落盘 */
  if(typeof fwJsonOptsFromDom === 'function') o.optFields = fwJsonOptsFromDom();
  /* 批量上送周期是目标级参数：保存后同步到该目标下已有的数据点规则（仅展示用 cycle 镜像） */
  (r.t.rules || []).forEach(x => {
    if(frKindOf(x) !== 'point') return;
    x.cycle = r.send.ptCycle + ' s';
  });
  if(wasDirty && typeof cfgMarkDirty === 'function') cfgMarkDirty();
  return r;
}
/* 按协议切换参数组：只显示该协议独有的字段，并按认证方式决定用户名密码 / Token 是否出现 */
function applyFwProto(proto){
  const g = FW_PROTO_GROUPS[proto] || FW_PROTO_GROUPS['MQTT'];
  /* data-proto 支持空格分隔的多个协议：数据格式块 MQTT / Webhook 共用 */
  $$('.fp-pgroup').forEach(el => el.classList.toggle('on', String(el.dataset.proto || '').split(/\s+/).indexOf(proto) >= 0));
  $('#fwProtoHint').textContent = g.hint;
  /* 认证方式与传输加密解耦：认证只决定用户名/密码是否出现，加密只决定 CA 与客户端证书行是否出现 */
  const credOn = $('#fwMqttAuth').value === '用户名 / 密码';
  ['fldMqttUser', 'fldMqttPass'].forEach(id => {
    const el = $('#' + id); if(el) el.classList.toggle('off', !credOn);
  });
  const tls = $('#fwMqttTls') ? $('#fwMqttTls').value : '不加密';
  const caFld = $('#fldMqttCaCert');
  if(caFld) caFld.classList.toggle('off', tls === '不加密');
  const certRow = $('#fldMqttCertRow');
  if(certRow) certRow.classList.toggle('off', tls !== 'TLS 双向');
  /* MQTT 5.0 会话过期时间仅 5.0 生效，3.1.1 下隐藏（值保留，切回 5.0 可继续用） */
  const sessFld = $('#fldMqttSessionExpiry');
  if(sessFld) sessFld.classList.toggle('off', ($('#fwMqttVer') ? $('#fwMqttVer').value : '3.1.1') !== '5.0');
  const tlsHint = $('#fwMqttTlsHint');
  if(tlsHint) tlsHint.textContent = tls === 'TLS 双向'
    ? '使用下方客户端证书/私钥进行双向认证，可选自定义 CA 校验证书，默认端口 8883'
    : (tls === 'TLS 单向' ? '只校验服务器证书，可选自定义 CA，默认端口 8883' : '明文连接，默认端口 1883');
  $('#fldHookToken').classList.toggle('off', $('#fwHookAuth').value === '匿名');
  /* Basic 认证的凭据是「用户名:密码」，与 Bearer Token 语义不同：标签与占位随认证方式切换 */
  const hookAuth = $('#fwHookAuth').value;
  $('#fwHookTokenLabel').textContent = hookAuth === 'Basic' ? '用户名:密码' : 'Token';
  $('#fwHookToken').placeholder = hookAuth === 'Basic' ? 'admin:secret' : 'Bearer Token，可留空';
  /* Webhook 连接加密：显式决定 HTTPS 校验方式与证书条件行，不再按端口猜测 */
  const hookTls = $('#fwHookTls') ? $('#fwHookTls').value : 'HTTP（不加密）';
  const hookCa = $('#fldHookCaCert');
  if(hookCa) hookCa.classList.toggle('off', !(hookTls === 'HTTPS · 自定义 CA' || hookTls === 'HTTPS · 双向认证'));
  const hookCertRow = $('#fldHookCertRow');
  if(hookCertRow) hookCertRow.classList.toggle('off', hookTls !== 'HTTPS · 双向认证');
  const hookTlsHint = $('#fwHookTlsHint');
  if(hookTlsHint){
    hookTlsHint.textContent = hookTls === 'HTTPS · 校验证书' ? '用网关系统 CA 校验证书，默认端口 443'
      : hookTls === 'HTTPS · 自定义 CA' ? '用下方自定义 CA 证书校验证书，默认端口 443'
      : hookTls === 'HTTPS · 双向认证' ? '用下方客户端证书/私钥进行双向认证，可选自定义 CA 校验证书，默认端口 443'
      : '明文 HTTP，默认端口 80；切换 HTTPS 且端口未手改时自动切到 443。';
    hookTlsHint.classList.toggle('warn', false);
  }
  /* 断点续传参数：开关 / 缓存位置 / 上限 / 写满策略 / 补传限速 / 补传主题 */
  ['fwMqttResumeStore', 'fwMqttResumeMax', 'fwMqttResumePolicy', 'fwMqttResumeRate', 'fwMqttResumeTopic'].forEach(id => {
    const el = $('#' + id); if(el) el.disabled = false;
  });
  const resumeHint = $('#fwMqttResumeHint');
  if(resumeHint) resumeHint.textContent = '启用后未确认报文写入 outbox，断线恢复后按补传主题与限速重放。';
  syncFwSwitches();
  updateFwResumeCheck();
  updateFwSendEst();
  updateFwCmdPreview();
  syncFwPolicyAvailability();
  syncFwTransportAvailability(proto);
}
/* 表单是否与模型不一致：新建的空目标什么都没填时，切走 / 启停不该被校验锁住 */
function fwFormDirty(){
  const t = fwTargets[fwCur];
  if(!t) return false;
  if($('#fwName').value.trim() !== String(t.name || '')) return true;
  if($('#fwHost').value.trim() !== String(t.host || '')) return true;
  if($('#fwPort').value.trim() !== String(t.port || '')) return true;
  /* 发送参数与测点上送节奏也属于目标级配置，改动同样要亮「未保存」 */
  const s = targetSend(t);
  if(fwProtoNow === 'Webhook'){
    const sentChanged = FW_SEND_FIELDS.some(f => String($('#' + f.id).value).trim() !== String(s[f.key] == null ? '' : s[f.key]));
    if(sentChanged) return true;
  }
  if($('#fwPtCycle').value.trim() !== String(s.ptCycle == null ? '' : s.ptCycle)) return true;
  if(['fwReportStrategy','fwReportWindow','fwReportFunc','fwDeadband','fwHeartbeat'].some((id, i) => {
    const key = ['reportStrategy','reportWindow','reportFunc','deadband','heartbeat'][i];
    const el = $('#' + id);
    return el && String(el.value).trim() !== String(s[key] == null ? '' : s[key]);
  })) return true;
  /* 协议下拉是待保存的视图状态：只切了协议、还没保存也要亮「未保存」 */
  if($('#fwProto').value !== String(t.proto || '')) return true;
  const g = FW_PROTO_GROUPS[fwProtoNow];
  if(!g) return false;
  const o = targetOpts(t, fwProtoNow);
  if(g.fields.some((id, i) => {
    const el = $('#' + id);
    const v = o[g.keys[i]];
    return el && String(el.value) !== String(v == null ? '' : v);
  })) return true;
  /* 数据格式可选字段也走「改了要保存」：勾选变化先只亮未保存，保存时才写回 opts */
  if(typeof fwJsonOptsFromDom === 'function' && typeof fwOptFields === 'function'){
    const optDom = fwJsonOptsFromDom(), optSaved = fwOptFields(t, fwProtoNow);
    if(FW_JSON_OPTIONAL.some(k => !!optDom[k] !== !!optSaved[k])) return true;
  }
  if(fwProtoNow === 'MQTT'){
    const exEl = $('#fwMqttExtraTopics');
    if(exEl && fwParseExtraTopics(exEl.value).join('\n') !== fwParseExtraTopics(o.extraTopics).join('\n')) return true;
  }
  return false;
}
/* 同步「未保存」标记：任何输入变化都重算一次，避免用户不知道改动还没落盘 */
function refreshFwDirty(){
  const d = fwFormDirty();
  const badge = $('#fwDirty');
  if(badge) badge.hidden = !d;
}
/* 离开北向配置页前的未保存确认：目标表单不静默自动保存，也不静默丢弃 */
async function fwLeaveGuard(){
  if(fwFormDirty() && !(await gwConfirm('当前上送目标有未保存的修改，离开后将丢失。确定继续？', {title:'未保存的修改', okText:'离开'}))) return false;
  if(fwRuleFormDirty() && !(await gwConfirm('上送规则还有未保存的修改，离开后本次编辑将丢失，是否继续？', {title:'未保存的修改', okText:'离开'}))) return false;
  return true;
}
/* 离开北向页确认后收口：关闭规则抽屉 / 丢弃草稿，避免切到别的页面时规则表单还悬着 */
function fwLeaveCleanup(){
  const panel = $('#fwRuleForm');
  if((panel && panel.classList.contains('on')) || frDraft){
    fwEditRule = -1;
    frDrawerReturn = null;
    closeFrDrawer();
    syncFrDirty();
  }
  if(typeof fwStatusStop === 'function') fwStatusStop();
}
/* 校验错误就地定位：先展开字段所在的折叠段，再标红 / 滚动 / 聚焦。
   折叠段默认「高级设置」与断点续传收起，但用户也可能手动收起核心段，不能假设字段一定可见 */
function fwMarkField(field, msg){
  if(!field) return;
  const el = $('#' + field);
  if(!el) return;
  $$('#fwPaneCfg .fw-fld-err').forEach(n => n.remove());
  const row = el.closest ? el.closest('.fp-frow') : null;
  if(row){
    let prev = row.previousElementSibling;
    while(prev && !(prev.classList && prev.classList.contains('fp-fsec'))) prev = prev.previousElementSibling;
    if(prev && prev.classList.contains('fw-fold') && prev.classList.contains('closed')) prev.click();
  }
  el.classList.add('bad');
  /* 错误文本跟字段走：长表单里顶部的提示条可能已滚出视口，聚焦字段时要能读到原因 */
  if(msg && el.parentNode){
    const node = document.createElement('div');
    node.className = 'fw-fld-err';
    node.textContent = msg;
    el.parentNode.insertBefore(node, el.nextSibling);
  }
  if(el.scrollIntoView) el.scrollIntoView({block:'center'});
  if(el.focus) el.focus({preventScroll:true});
}
function clearFwFormError(){
  const box = $('#fwFormErr');
  if(box){ box.hidden = true; box.textContent = ''; }
  $$('#fwPaneCfg .bad').forEach(el => el.classList.remove('bad'));
  $$('#fwPaneCfg .fw-fld-err').forEach(el => el.remove());
}
function showFwFormError(msg, field){
  const box = $('#fwFormErr');
  if(box){ box.textContent = msg; box.hidden = false; }
  const bar = $('#fwTestBar'); if(bar) bar.hidden = true;
  /* 规则 tab 里的操作失败时，错误字段藏在目标表单里：自动切回「目标与参数」并定位 */
  if(field && typeof switchFwTab === 'function') switchFwTab('cfg');
  fwMarkField(field, msg);
}
/* 把某协议的参数填回表单（含 MQTT JSON 可选字段勾选） */
function fillFwProtoFields(t, proto){
  const g = FW_PROTO_GROUPS[proto], o = targetOpts(t, proto);
  g.fields.forEach((id, i) => { const el = $('#' + id); if(el) el.value = o[g.keys[i]]; });
  const exEl = $('#fwMqttExtraTopics');
  if(exEl) exEl.value = proto === 'MQTT' ? fwParseExtraTopics(o.extraTopics).join('\n') : '';
  fillFwJsonOpts(t, proto);
  syncFwSwitches();
  updateFwCmdPreview();
}
/* 切协议前只暂存当前协议的字段到该目标的 opts（不校验、不写公共字段）：
   切回来还能看到刚填的那套；名字 / 地址 / 发送节奏继续留在 DOM，切协议不会把它们冲掉 */
function stashFwProtoFields(t, proto){
  if(!t) return;
  const g = FW_PROTO_GROUPS[proto];
  if(!g) return;
  const o = targetOpts(t, proto);
  g.fields.forEach((id, i) => {
    const el = $('#' + id);
    if(el) o[g.keys[i]] = String(el.value || '').trim();
  });
  if(proto === 'MQTT'){
    const exEl = $('#fwMqttExtraTopics');
    o.extraTopics = fwParseExtraTopics(exEl ? exEl.value : '');
  }
  if(typeof fwJsonOptsFromDom === 'function') o.optFields = fwJsonOptsFromDom();
}
function setFwActionsEnabled(on){
  ['fwSave', 'fwTest', 'fwDel', 'fwRuleAdd'].forEach(id => {
    const b = $('#' + id); if(b) b.disabled = !on;
  });
}
/* 重建卡片 / 规则表后把焦点还给原控件：键盘用户开关一条规则不必重新 Tab 一遍 */
function captureFwFocus(){
  const el = document.activeElement;
  if(!el || !el.closest) return null;
  const sw = el.closest('#fwTgts [data-sw]');
  if(sw) return '#fwTgts [data-sw="' + sw.dataset.sw + '"]';
  const card = el.closest('#fwTgts .fp-tgt');
  if(card) return '#fwTgts .fp-tgt[data-i="' + card.dataset.i + '"]';
  const ed = el.closest('#fwRules [data-edit]');
  if(ed) return '#fwRules [data-edit="' + ed.dataset.edit + '"]';
  /* 删除按钮不还原焦点：删除后同下标的按钮会指向另一条规则，避免回车误删 */
  const rule = el.closest('#fwRules [data-rule]');
  if(rule) return '#fwRules [data-rule="' + rule.dataset.rule + '"]';
  return null;
}
function restoreFwFocus(sel){
  if(!sel) return;
  const el = $(sel);
  if(el) el.focus({preventScroll:true});
}