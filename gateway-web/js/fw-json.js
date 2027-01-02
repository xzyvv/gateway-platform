/* ---------- 转发配置 · MQTT JSON 示例与字段口径 ----------
   约定：按设备批量上报，顶层是设备报文数组；每个测点一条记录，字段统一 snake_case：
     version      协议版本（固定 2）
     gateway_id   网关标识
     device_id    设备 ID
     msg_type     报文类型（固定 data）
     seq          设备报文序号（单调递增）
     sent_at_ms   构建时刻（UTC 毫秒，必需）
     sent_at_iso  可读发送时间（可选，默认关闭）
     point_id     测点 ID（每条设备报文固定首条为 P00 设备在线状态点，其余取工作台测点 ID）
     point_value  测点值（P00 为 1 在线；本批有数据上报即在线，离线由设备离线/遗嘱机制体现）
     point_status 采集状态 1 成功 / 2 存疑 / 0 失败（P00 按本批质量三态取值）
     unit         单位（可选；未配置或为空时省略，P00 不输出）
     quality      质量戳（可选，小写 good/uncertain/bad），非 good 时不更新平台当前值
     quality_reason 原因码（可选，仅随 quality 且非空时输出，口径为「场景:稳定码」如 collect_failed:TIMEOUT）
     sampled_at_ms 采样时刻（UTC 毫秒，必需）
     sampled_at_iso 可读采集时间（可选，默认关闭）
     value_text   测点带文本标签时才出现的扩展字段（历史兼容，不受勾选控制，与历史查询文本标签同源）
   不再单独发 Pxx_S 状态点，也没有 pointType / refPoint / statusText / reason。
   latest 布尔 + seq 递增区分「实时值 / 补传」：实时批次 latest=true，outbox 重放补传置为 false。
   示例用当前设备与测点实时拼出，只说明字段口径，不代表真实发送内容。

   字段分必需 / 可选两类：
   必需 version / gateway_id / device_id / msg_type / seq / sent_at_ms 与测点 point_id / point_value / point_status / sampled_at_ms
   —— 始终输出，界面锁定不可取消；
   可选 device_name / latest（顶层）、point_name / unit / quality（测点 / 顶层）以及可读 ISO 时间
   sent_at_iso / sampled_at_iso（默认关闭） —— 用户勾选决定是否输出；
   勾选后值为空、或 device_name/point_name 与对应 ID 相同时省略，避免重复/空串噪声；
   勾选状态按当前目标、当前协议存 opts[proto].optFields（MQTT / Webhook 各自独立），随配置一起保存 / 导入导出。
   quality 取消后整条 point 不再带质量戳。 */
/* 字段分类的唯一来源：界面标签、示例构造、默认值都引用这里（内部配置键保持原样以兼容已保存配置） */
const FW_JSON_REQUIRED = ['point_id', 'point_value', 'point_status', 'sampled_at_ms'];
const FW_JSON_OPTIONAL = ['devName', 'latest', 'sendTs', 'pointName', 'unit', 'sampleTs', 'quality'];
const FW_JSON_OPT_DEFAULT = {devName:true, latest:true, sendTs:false, pointName:true, unit:true, sampleTs:false, quality:true};
const FW_JSON_OPT_IDS = {
  devName:'fwJfDevName', latest:'fwJfLatest', sendTs:'fwJfSendTs',
  pointName:'fwJfPointName', unit:'fwJfUnit', sampleTs:'fwJfSampleTs', quality:'fwJfQuality'
};
/* 数据格式预览当前看的是哪种报文：data = 数据报文，alarm = 报警事件报文，
   cmdreq = 反向控制请求，cmdresp = 反向控制响应。
   只影响预览，不改目标的任何发送配置 */
let fwFmtTab = 'data';
/* 预览折叠时输入类事件只记脏标记，展开后一次性重算，避免长表单编辑期间反复遍历全部测点 */
let fwFmtDirty = false;
function fwFmtCollapsed(){
  const b = $('#fwFmtBody');
  return !!b && b.classList.contains('off');
}
function fwFmtMarkDirty(){ fwFmtDirty = true; }

/* 质量戳 → pointStatus 三态：1 成功 / 2 存疑 / 0 失败。
   把三档压成 0/1 会让「没采到(BAD)」和「采到但不可信(UNCERTAIN)」在报文里等价，
   而 quality 是可选项，取消勾选后平台就没有任何依据区分两者了 */
const FW_POINT_STATUS = {GOOD: 1, UNCERTAIN: 2, BAD: 0};
function fwPointStatus(q){
  const k = String(q || 'GOOD').toUpperCase();
  return k in FW_POINT_STATUS ? FW_POINT_STATUS[k] : 0;
}
/* 读取目标保存的可选字段开关：数据格式按协议各存一套（MQTT 与 Webhook 共用勾选区但互不覆盖），
   旧配置缺 optFields 时回落默认值（可读 ISO 时间默认关闭，其余开启） */
function fwOptFields(t, proto){
  const p = proto || (typeof fwProtoNow !== 'undefined' && fwProtoNow) || (t && t.proto) || 'MQTT';
  const o = t && t.opts && t.opts[p];
  return Object.assign({}, FW_JSON_OPT_DEFAULT, (o && o.optFields) || {});
}
/* 把目标的选择填回勾选框：切换目标 / 切换协议 / 导入配置 / 重绘表单后调用 */
function fillFwJsonOpts(t, proto){
  const opt = fwOptFields(t, proto);
  FW_JSON_OPTIONAL.forEach(k => {
    const el = $('#' + FW_JSON_OPT_IDS[k]);
    if(el) el.checked = opt[k] !== false;
  });
}
/* 从勾选框收集当前要输出的字段（示例实时跟随勾选） */
function fwJsonOptsFromDom(){
  const opt = {};
  FW_JSON_OPTIONAL.forEach(k => {
    const el = $('#' + FW_JSON_OPT_IDS[k]);
    opt[k] = el ? !!el.checked : FW_JSON_OPT_DEFAULT[k] !== false;
  });
  return opt;
}
/* 勾选变化不再即时写回模型：只重绘预览并亮「未保存」，随表单保存由 commitFwForm 统一写 opts（见 forward.js） */

/* 本地时间 + 时区偏移的 ISO8601（避免 toISOString 把时间显示成 UTC 造成误读） */
function fwIso(ms){
  const d = new Date(ms), pad = (n, w) => String(n).padStart(w || 2, '0');
  const off = -d.getTimezoneOffset();
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
    + '.' + pad(d.getMilliseconds(), 3)
    + (off >= 0 ? '+' : '-') + pad(Math.floor(Math.abs(off) / 60)) + ':' + pad(Math.abs(off) % 60);
}
/* 网关标识取运行配置口径：MQTT 取客户端 ID；Webhook 取显式 Webhook.clientId，
   否则沿用第一条启用 MQTT 目标的客户端 ID；都为空时回落后端默认值 gateway。 */
function fwEffectiveGwId(){
  const proto = (typeof fwProtoNow !== 'undefined' && fwProtoNow)
    || (($('#fwProto') && $('#fwProto').value) || 'MQTT');
  if(proto === 'Webhook'){
    const cur = (typeof fwTargets !== 'undefined' && typeof fwCur !== 'undefined') ? fwTargets[fwCur] : null;
    /* 优先读表单当前值（未保存编辑也即时反映），无表单元素时回退模型已保存值 */
    const el = $('#fwHookGatewayId');
    const own = el ? String(el.value || '').trim()
      : (cur && cur.opts && cur.opts.Webhook ? String(cur.opts.Webhook.clientId || '').trim() : '');
    if(own) return own;
    const m = (typeof fwTargets !== 'undefined')
      ? fwTargets.find(t => t && t.on && t.proto === 'MQTT') : null;
    const mid = m && m.opts && m.opts.MQTT ? String(m.opts.MQTT.clientId || '').trim() : '';
    return mid || 'gateway';
  }
  const el = $('#fwMqttClientId');
  return String((el && el.value) || '').trim() || 'gateway';
}
/* 质量原因码示例按后端真实口径「场景:稳定码」展示；GOOD 或原因为空时省略
   （后端只在 quality_reason 非空时输出该键）。前端演示用短码映射到采集失败场景。 */
function fwQualityReason(p, q, rawOpt){
  if(q === 'GOOD') return '';
  const raw = String((rawOpt !== undefined ? rawOpt : (p && p.qr)) || '').trim();
  if(!raw) return '';
  if(raw.indexOf(':') > 0) return raw;
  const map = {timeout:'collect_failed:TIMEOUT', offline:'collect_failed:NO_REPLY',
    noRegister:'collect_failed:NO_REGISTER', stale:'value:NON_FINITE', overRange:'value:NON_FINITE'};
  return map[raw] || ('collect_failed:' + raw.toUpperCase());
}
/* opt = 可选字段开关；未传时从勾选框实时读取。必需字段恒输出，不做条件判断。 */
function fwFmtPayloads(opt){
  const inc = opt || fwJsonOptsFromDom();
  const gwId = fwEffectiveGwId();
  const devKey = Object.keys(deviceMeta).find(id => (devicePoints[id] || []).length) || '';
  const meta = (devKey && deviceMeta[devKey]) || {name:'—', addr:'1', offline:false};
  const devNo = String(meta.addr || '').replace(/\D/g, '') || '1';
  /* 设备 ID 取工作台「设置设备参数」里的配置，未填时按从站地址兜底编号 */
  const devId = String(meta.devId || '').trim() || 'D' + devNo.padStart(3, '0');
  const sendMs = Date.now(), sampleMs = sendMs - 264;
  /* sampled_at_ms（毫秒）必需恒输出；sampled_at_iso（可读）按勾选单独省略 */
  const sampleFields = {sampled_at_ms: sampleMs, ...(inc.sampleTs ? {sampled_at_iso: fwIso(sampleMs)} : {})};
  /* 示例取前两个可读测点（只写测点没有采集值，不进报文）；若都是 GOOD，
     则替换第二个为质量戳非 GOOD 的测点，把 pointStatus=2 / 0 的情况也展示出来 */
  const all = (devicePoints[devKey] || [])
    .map((p, i) => ({p: p, id: p.pid || 'P' + String(i + 1).padStart(2, '0')}))
    .filter(x => x.p.perm !== 'w');
  let sel = all.slice(0, 2);
  const goods = x => (x.p.q || 'GOOD') === 'GOOD';
  if(sel.length > 1 && sel.every(goods)){
    const bad = all.slice(2).find(x => !goods(x));
    if(bad) sel = [sel[0], bad];
  }
  sel.sort((a, b) => all.indexOf(a) - all.indexOf(b));
  /* P00：设备在线状态点，状态/质量必须跟随本批质量（与后端 device_online_state 同口径）：
     含 GOOD → 1/1/GOOD；无 GOOD 含 UNCERTAIN → 1/2/UNCERTAIN；全部 BAD/离线 → 0/0/BAD。
     旧实现恒输出 1/GOOD，设备离线时与后端真实报文不一致。 */
  const selQuality = x => meta.offline ? 'BAD' : String(x.p.q || 'GOOD').toUpperCase();
  const hasGood = sel.some(x => selQuality(x) === 'GOOD');
  const hasUncertain = !hasGood && sel.some(x => selQuality(x) === 'UNCERTAIN');
  const p00Status = hasGood ? 1 : (hasUncertain ? 2 : 0);
  const p00Quality = hasGood ? 'GOOD' : (hasUncertain ? 'UNCERTAIN' : 'BAD');
  const deviceStatus = {
    point_id: 'P00',
    ...(inc.pointName ? {point_name:'设备状态'} : {}),
    point_value: p00Status > 0 ? 1 : 0,
    point_status: p00Status,
    ...(inc.quality ? {quality: p00Quality.toLowerCase()} : {}),
    ...sampleFields
  };
  const points = [deviceStatus];
  sel.forEach(x => {
    /* 与 P00 共用 selQuality：离线设备的所有测点同样按 bad 输出，避免 P00 离线而测点仍在线 good */
    const p = x.p, num = Number(p.val), q = selQuality(x);
    const qr = inc.quality ? fwQualityReason(p, q) : '';
    const pname = String(p.name || '').trim();
    const punit = String(p.unit || '').trim();
    /* 测点值与采集状态合并为一条：point_value = 工程量，point_status 三态见 fwPointStatus；
       bad 表示根本没采到值，point_value 输出 null，不拿旧值或 0 冒充真实采集值 */
    points.push({
      point_id: x.id,
      ...(inc.pointName && pname && pname !== x.id ? {point_name: pname} : {}),
      /* 组合量（虚拟点位）没有单寄存器原始值，示例里直接给工程量 */
      point_value: q === 'BAD' ? null : (p.virt ? 359.386 : (isFinite(num) && p.val !== '' ? num : null)),
      point_status: fwPointStatus(q),
      ...(inc.unit && punit ? {unit: punit} : {}),
      /* 质量原因码：与 quality 同进同出；good / 空原因时不输出，与后端一致 */
      ...(inc.quality ? {quality: q.toLowerCase(), ...(qr ? {quality_reason: qr} : {})} : {}),
      ...sampleFields
    });
  });
  /* 顶层时间戳放在 points 之前：平台拿到报文先能定时间、再看测点，
     无需把整段 points 解析完才在末尾读到 sent_at_ms */
  const dname = String(meta.name || '').trim();
  const data = {
    version: 2,
    gateway_id: gwId, device_id: devId,
    ...(inc.devName && dname && dname !== devId ? {device_name: dname} : {}),
    msg_type: 'data', seq: 10241,
    ...(inc.latest ? {latest: true} : {}),
    sent_at_ms: sendMs,
    ...(inc.sendTs ? {sent_at_iso: fwIso(sendMs)} : {}),
    points: points
  };
  const base = '/gateway/' + gwId + '/' + devId;
  /* 后端按设备分组后以 JSON 数组发送，预览同样展示数组，避免单对象/数组口径不一致 */
  return {data: [data], topics: base + '/data'};
}
/* ---------- 报警事件报文 ----------
   北向报警事件来自点位阈值报警（alarm_high / alarm_low），后端序列化为 AlarmEvent：
   {version:2, msg_type:"point_alarm", event_id, gateway_id, device_id, point_id,
    alarm_type:"high"|"low", value, threshold, event, occurred_at_ms}。
   系统磁盘告警使用 msg_type:"system_alarm"（字段见后端 DiskAlarmEvent）。
   event：trigger 触发 / recover 恢复，同一事件持续触发只发一次 trigger，恢复时发 recover。
   threshold：触发时为越限阈值；恢复时为该点位当前配置阈值，配置已移除时省略。
   本地报警规则（alarmRules）只在网关本地 /api/alarm-events 展示，不发布北向，不能拿来做北向预览。 */
function fwAlarmPayload(){
  const devKey = Object.keys(devicePoints).find(id => (devicePoints[id] || []).length) || '';
  const list = devKey ? (devicePoints[devKey] || []) : [];
  const candidates = list
    .map((p, i) => ({p: p, id: p.pid || 'P' + String(i + 1).padStart(2, '0')}))
    .filter(x => x.p && x.p.perm !== 'w');
  const numOk = v => v !== '' && v !== null && v !== undefined && isFinite(Number(v));
  const hi = candidates.find(x => numOk(x.p.alarmHi));
  const lo = candidates.find(x => numOk(x.p.alarmLo));
  const pick = hi || lo;
  /* 没有配置点位报警阈值时也给出通用报警格式示例，point_id / threshold 用占位值 */
  const generic = !pick;
  const pointId = pick ? pick.id : (candidates[0] ? candidates[0].id : 'P01');
  const high = pick ? !!hi : true;
  const threshold = pick ? Number(high ? pick.p.alarmHi : pick.p.alarmLo) : 240;
  const ts = Date.now();
  const event = 'trigger';
  /* 触发示例值取越过阈值 1 个单位；恢复事件同样携带实际配置阈值（配置已移除时省略） */
  const value = high ? threshold + 1 : threshold - 1;
  const gwId = fwEffectiveGwId();
  const meta = (typeof deviceMeta !== 'undefined' && deviceMeta[devKey]) || {};
  const devNo = String(meta.addr || '').replace(/\D/g, '') || '1';
  const devId = String(meta.devId || '').trim() || 'D' + devNo.padStart(3, '0');
  const data = {
    version: 2,
    msg_type: 'point_alarm',
    event_id: pointId + '-' + event + '-' + ts + '-0',
    gateway_id: gwId,
    device_id: devId,
    point_id: pointId,
    alarm_type: high ? 'high' : 'low',
    value: value,
    threshold: threshold,
    event: event,
    occurred_at_ms: ts
  };
  const dataTopic = fwVal('#fwMqttTopic') || ('/gateway/' + gwId + '/' + devId + '/data');
  const custom = fwVal('#fwMqttAlarmTopic');
  /* 与后端 point_alarm_topic 一致：自定义报警主题原样使用，留空按当前数据主题派生 <topic>/alarm */
  return {data: data, topic: custom || (dataTopic + '/alarm'), generic: generic};
}
/* 反向控制请求 / 响应示例：按当前网关标识、可写点位、操作员白名单与 TTL 配置拼出，
   与后端 command.rs 的 CommandResponse / CommandRequest 字段口径保持一致 */
function fwCmdPayloads(){
  const devKey = Object.keys(devicePoints).find(id => (devicePoints[id] || []).length) || '';
  const list = devKey ? (devicePoints[devKey] || []) : [];
  const writable = list
    .map((p, i) => ({p: p, id: p.pid || 'P' + String(i + 1).padStart(2, '0')}))
    .filter(x => x.p && (x.p.perm === 'rw' || x.p.perm === 'w'));
  const pick = writable[0] || null;
  const pointId = pick ? pick.id : 'write_point_id';
  const raw = pick ? Number(pick.p.val) : NaN;
  const value = (pick && pick.p.val !== '' && pick.p.val !== null && pick.p.val !== undefined && isFinite(raw)) ? raw : 1;
  /* 反向控制仅 MQTT 生效：当前协议为 Webhook 时，示例仍取生效 MQTT 目标的已保存配置，避免混入 Webhook 网关标识 */
  const isMqtt = (typeof fwProtoNow !== 'undefined' ? fwProtoNow
    : (($('#fwProto') || {}).value || 'MQTT')) === 'MQTT';
  const curT = (typeof fwTargets !== 'undefined' && typeof fwCur !== 'undefined') ? fwTargets[fwCur] : null;
  const effMqtt = (typeof fwTargets !== 'undefined')
    ? fwTargets.find(t => t && t.on && t.proto === 'MQTT') : null;
  const savedMqtt = (!isMqtt && effMqtt && effMqtt.opts && effMqtt.opts.MQTT)
    || (curT && curT.opts && curT.opts.MQTT) || {};
  const pickVal = (sel, key, fallback) => {
    if(isMqtt){
      const el = $(sel);
      return String((el && el.value) || '').trim() || fallback;
    }
    return String(savedMqtt[key] == null ? '' : savedMqtt[key]).trim() || fallback;
  };
  const gwId = pickVal('#fwMqttClientId', 'clientId', 'gateway');
  const ops = pickVal('#fwMqttCmdOperators', 'cmdOperators', '')
    .split(/[\n,，;；]+/).map(s => s.trim()).filter(Boolean);
  const ttlRaw = Number(pickVal('#fwMqttCmdTtlMs', 'cmdTtlMs', ''));
  const ttl = (isFinite(ttlRaw) && ttlRaw >= 100 && ttlRaw <= 600000) ? Math.floor(ttlRaw) : 5000;
  const ts = Date.now();
  const rid = 'web-' + ts + '-1';
  const req = {
    version: 2,
    request_id: rid,
    gateway_id: gwId,
    operation: 'write_points',
    sent_at_ms: ts,
    ttl_ms: ttl,
    operator: ops[0] || 'mqtt-debug',
    writes: [{point_id: pointId, value: value}]
  };
  const resp = {
    version: 2,
    request_id: rid,
    gateway_id: gwId,
    operation: 'write_points',
    status: 'ok',
    code: 'OK',
    message: '全部写入成功（1/1）',
    results: [{point_id: pointId, outcome: 'ok', code: 'OK', retryable: false, value: value}],
    received_at_ms: ts + 12,
    completed_at_ms: ts + 23
  };
  return {
    req: req,
    resp: resp,
    reqTopic: pickVal('#fwMqttCmdTopic', 'cmdTopic', '') || ('gateway/' + gwId + '/cmd/write'),
    respTopic: pickVal('#fwMqttCmdRespTopic', 'cmdRespTopic', '') || ('gateway/' + gwId + '/cmd/response')
  };
}
function renderFwFmt(){
  const code = $('#fwFmtCode');
  if(!code) return;
  if(fwFmtCollapsed()){
    fwFmtDirty = true;
    return;
  }
  fwFmtDirty = false;
  const alarmTab = fwFmtTab === 'alarm';
  const cmdReqTab = fwFmtTab === 'cmdreq';
  const cmdRespTab = fwFmtTab === 'cmdresp';
  const cmdTab = cmdReqTab || cmdRespTab;
  /* 页签、字段条、说明按当前报文类型整体切换：四种报文字段口径完全不同，不能混着展示 */
  $$('.fw-fmt-tab').forEach(b => b.classList.toggle('on', b.dataset.fmt === fwFmtTab));
  const fieldIds = {data:'#fwFmtFieldsData', alarm:'#fwFmtFieldsAlarm', cmdreq:'#fwFmtFieldsCmdReq', cmdresp:'#fwFmtFieldsCmdResp'};
  Object.keys(fieldIds).forEach(k => {
    const el = $(fieldIds[k]);
    if(el) el.style.display = k === fwFmtTab ? '' : 'none';
  });
  const noteSels = {data:'.fwFmtDataNote', alarm:'.fwFmtAlarmNote', cmdreq:'.fwFmtCmdReqNote', cmdresp:'.fwFmtCmdRespNote'};
  Object.keys(noteSels).forEach(k => {
    $$(noteSels[k]).forEach(el => { el.style.display = k === fwFmtTab ? '' : 'none'; });
  });
  const tabHint = $('#fwFmtTabHint');
  if(tabHint) tabHint.textContent = cmdReqTab
    ? '反向控制请求示例（仅 MQTT 生效）：平台向指令主题发布的写点位 JSON，平台按 request_id 关联响应 · 字段口径以当前网关标识、可写点位、操作员白名单与 TTL 配置生成'
    : (cmdRespTab
      ? '反向控制响应示例（仅 MQTT 生效）：网关处理指令后发布到响应主题的 JSON，status 区分整体结果、results[].outcome 区分逐点结果 · 示例与请求使用同一 request_id'
      : (alarmTab
        ? '按点位报警阈值（报警上限 / 报警下限）拼出的报警事件示例，仅说明字段口径 · MQTT 点位报警默认走 <数据主题>/alarm（可在目标参数配置报警主题），系统磁盘告警走 <报警主题>/system/alarm；Webhook 发到配置的报警回调路径（留空复用数据回调地址）；event 为 trigger 触发 / recover 恢复，成对出现，持续触发只发一次 trigger'
        : '示例按当前设备与测点生成，仅说明字段口径 · 设备 ID / 测点 ID 取南向配置里的配置，每个测点一条记录，测点值与采集状态合并（1 成功 / 2 存疑 / 0 失败）'));
  /* Webhook 发的是同一份 JSON 报文，只是外面包了一层 HTTP 请求：预览把请求行 / 头 / 体一起摊开 */
  const hook = fwProtoNow === 'Webhook';
  if(cmdTab){
    const c = fwCmdPayloads();
    code.textContent = JSON.stringify(cmdReqTab ? c.req : c.resp, null, 2);
    const label = $('#fwFmtRouteLabel'), route = $('#fwFmtRoute');
    if(label) label.textContent = cmdReqTab ? '指令主题' : '响应主题';
    if(route) route.textContent = cmdReqTab ? c.reqTopic : c.respTopic;
    const est = $('#fwFmtLimitEst'), note = $('#fwFmtLimitNote');
    if(est){ est.textContent = ''; est.classList.remove('warn'); }
    if(note){
      note.textContent = '反向控制报文为纯 JSON（无压缩标志），单条 payload 上限 64 KB；示例点位优先取当前配置的可写点位，无可写点位时用占位符 write_point_id。'
        + (hook ? ' 当前目标协议为 Webhook，反向控制仅 MQTT 生效，此预览仅作字段口径参考。' : '');
      note.classList.remove('warn');
    }
    return;
  }
  const label = $('#fwFmtRouteLabel'), route = $('#fwFmtRoute');
  if(alarmTab){
    const a = fwAlarmPayload();
    code.textContent = hook ? fwHookRequest(a.data, true) : JSON.stringify(a.data, null, 2);
    if(label) label.textContent = hook ? '请求' : '报警主题';
    if(route) route.textContent = hook ? fwHookUrl(true) : a.topic;
    const anote = $('#fwFmtAlarmProtoNote');
    if(anote) anote.textContent = (hook
      ? '；Webhook 报警事件走独立持久化队列与重试，与数据上报互不阻塞'
      : (function(){
          const custom = fwVal('#fwMqttAlarmTopic');
          if(!custom) return '；未配置报警主题时按当前数据主题派生 <数据主题>/alarm（当前 ' + a.topic + '，随数据主题变化），平台分别订阅即可把数据与事件分流';
          if(custom === fwVal('#fwMqttTopic')) return '；报警主题与数据 Topic 相同，平台靠 msg_type=point_alarm / data 区分数据与事件';
          return '；报警事件发到配置的独立主题，平台分别订阅即可把数据与事件分流';
        })())
      + (a.generic ? '；当前没有配置点位报警阈值（报警上限 / 报警下限），以上为通用报警事件格式示例，point_id / threshold 为占位值' : '');
    fwFmtLimitInfo(a.data, true);
    return;
  }
  const p = fwFmtPayloads(fwJsonOptsFromDom());
  code.textContent = hook ? fwHookRequest(p.data) : JSON.stringify(p.data, null, 2);
  fwFmtLimitInfo(p.data, false);
  const note = $('#fwFmtProtoNote');
  if(label) label.textContent = hook ? '请求' : '数据主题（Topic）';
  const mqttTopic = fwVal('#fwMqttTopic') || p.topics;
  if(route) route.textContent = hook ? fwHookUrl() : fwMqttRoute(mqttTopic);
  const extraTopics = (typeof fwParseExtraTopics === 'function')
    ? fwParseExtraTopics(fwVal('#fwMqttExtraTopics')) : [];
  if(note) note.textContent = hook
    ? '；Webhook 成功判定：' + fwHookJudgeText()
      + '；请求体是同一份 JSON，Content-Type 固定 application/json，连接加密：' + fwHookTlsLabel()
      + fwPtFallbackNote()
    : '；发布主题取上方「数据主题」当前值（' + mqttTopic + '）'
      + (extraTopics.length
          ? '；附加主题（同 Broker 多主题扇出，同一份报文 / 同一个 seq / 同一 QoS 同时发往）：' + extraTopics.join('、')
          : '')
      + '；连接：MQTT ' + (fwVal('#fwMqttVer') || '3.1.1') + ' · ' + (fwVal('#fwMqttTls') || '不加密') + ' · Clean Session ' + (fwVal('#fwMqttClean') || '启用')
      + (fwVal('#fwMqttResume') === '停用'
          ? '；断点续传已停用：断线期间的数据直接丢弃，恢复后只发最新值'
          : (fwVal('#fwMqttResumeTopic')
              ? '；断点续传启用：断线期间数据写缓存，恢复后发到补传主题（latest=false、seq 继续递增），与实时主题分开，互不挤占'
              : '；断点续传启用：未设补传主题，补传与实时共用同一主题，靠 latest=false 区分'))
      + fwPtFallbackNote();
}
/* 单报文上限与数据格式预览联动：示例实际测点数 / 字节数对照上限，说明超出后的拆分口径 */
function fwFmtLimitInfo(payload, isAlarm){
  const est = $('#fwFmtLimitEst'), note = $('#fwFmtLimitNote');
  const hook = (typeof fwProtoNow !== 'undefined' && fwProtoNow)
    ? fwProtoNow === 'Webhook' : (fwVal('#fwProto') === 'Webhook');
  if(!payload){
    if(est){ est.textContent = ''; est.classList.remove('warn'); }
    if(note){
      note.textContent = hook
        ? '单报文上限：按「单报文最多测点数」生效，超出时按测点拆分多条报文。'
        : 'MQTT 整批数据作为一个报文发布，不按测点/字节拆分（客户端库单包上限 256 KB）。';
      note.classList.remove('warn');
    }
    return;
  }
  const json = JSON.stringify(payload);
  const bytes = (typeof TextEncoder === 'function') ? new TextEncoder().encode(json).length : json.length;
  /* 数据报文为设备报文数组：按所有设备报文的测点数合计；报警事件单对象按 1 条 */
  const reports = Array.isArray(payload) ? payload : [payload];
  const pts = isAlarm ? 1 : reports.reduce((n, r) => n + (r && Array.isArray(r.points) ? r.points.length : 0), 0);
  if(!hook){
    if(est){ est.textContent = ''; est.classList.remove('warn'); }
    if(note){
      note.textContent = isAlarm
        ? `MQTT 每条报警事件单独发布一条报文，不与数据点合并（当前示例约 ${bytes} 字节）。`
        : `MQTT 整批数据作为一个报文发布，不按测点拆分（客户端库单包上限 256 KB）；当前示例 ${pts} 个测点、约 ${bytes} 字节。`;
      note.classList.remove('warn');
    }
    return;
  }
  const maxPts = Number(fwVal('#fwSendMaxPts')) || 100;
  const over = pts > maxPts;
  if(est){
    est.textContent = isAlarm
      ? `当前示例：1 条报警事件 ≈ ${bytes} 字节（每条报警事件单独一条报文，不与数据点合并）`
      : `当前示例：${pts} 个测点 ≈ ${bytes} 字节（单报文最多 ${maxPts} 个测点${over ? ' · 已超出上限' : ''}；超出按测点拆分多条报文）`;
    est.classList.toggle('warn', isAlarm ? false : over);
  }
  if(note){
    note.textContent = isAlarm
      ? `单报文上限：每条报警事件单独一条报文（当前示例约 ${bytes} 字节），不会与数据点合并；数据报文超过 ${maxPts} 个测点时会自动按测点拆分发送。`
      : `单报文上限：最多 ${maxPts} 个测点；当前示例 ${pts} 个测点、约 ${bytes} 字节${over ? '（已超出上限，请调大上限或减少每设备测点）' : ''}。超出时按测点拆成多条报文依次发送（seq 递增，latest 与采集周期规则不变）。`;
    note.classList.toggle('warn', over);
  }
}
/* 实时与补传分主题后，Topic 行要同时给出两条：平台分别订阅即可把实时和补传分流 */
function fwMqttRoute(real){
  if(fwVal('#fwMqttResume') === '停用') return real + '（断点续传停用：不做 outbox 补传）';
  const re = fwVal('#fwMqttResumeTopic');
  if(!re) return real + '（未设补传主题：实时与补传同主题，靠 latest 区分）';
  if(re === real) return real + '（补传主题与实时相同，等效不分主题）';
  return '实时 ' + real + ' · 补传 ' + re;
}
/* 表单当前值（未保存的编辑也要体现在预览里） */
const fwVal = sel => { const el = $(sel); return el ? String(el.value || '').trim() : ''; };
/* Webhook 连接加密方式显式决定 URL 协议，不再按端口猜测 HTTPS */
function fwHookTlsLabel(){ return fwVal('#fwHookTls') || 'HTTP（不加密）'; }
function fwHookScheme(){ return fwHookTlsLabel().indexOf('HTTPS') === 0 ? 'https' : 'http'; }
/* Webhook 成功判定文案：状态码 + 可选响应体字段 + 失败是否重试 */
function fwHookJudgeText(){
  const body = fwVal('#fwHookOkBody');
  const retry = Number(fwVal('#fwSendRetry') || '1') > 1;
  return '状态码为 2xx'
    + (body ? ' 且响应体满足 ' + body : '')
    + '；判定失败' + (retry ? '按发送超时与最大尝试次数（含首次）重试' : '不重试，直接记为失败');
}
/* 数据报文的上送节奏说明：上报策略（周期全量/快照/窗口聚合/变化立即/周期合并、死区、心跳）与批量上送周期统一在「目标与参数」配置。
   只在数据页签调用，报警事件走独立事件通道、不走这个节奏，说明里不掺报警口径 */
function fwPtFallbackNote(){
  const cycle = fwVal('#fwPtCycle') || '5';
  const st = fwVal('#fwReportStrategy') || 'full_detail';
  const stTxt = typeof reportStrategyText === 'function' ? reportStrategyText(st) : st;
  const dead = fwVal('#fwDeadband') || '0';
  const hb = fwVal('#fwHeartbeat') || '0';
  return '；上报策略 ' + stTxt + '（目标与参数统一配置，映射 reporting.default_policy），批量上送周期 ' + cycle + ' s（mqtt.publish_interval），死区 ' + dead + '，心跳 ' + (hb === '0' ? '关闭' : hb + ' s');
}
/* Webhook 目标地址：方法 + 完整 URL，用于「请求」行摘要；alarm=true 时优先用报警专用路径 */
function fwHookUrl(alarm){
  const scheme = fwHookScheme();
  const host = fwVal('#fwHost') || '127.0.0.1';
  const port = fwVal('#fwPort') || (scheme === 'https' ? '443' : '80');
  return (fwVal('#fwHookMethod') || 'POST') + ' ' + scheme + '://' + host + ':' + port + fwHookPath(alarm);
}
/* 报警回调路径留空时沿用数据路径：两者共用一个入口，平台靠 msg_type 分流 */
function fwHookPath(alarm){
  if(alarm && fwVal('#fwHookAlarmPath')) return fwVal('#fwHookAlarmPath');
  return fwVal('#fwHookPath') || '/api/energy';
}
/* Basic 认证按标准 Base64 展示；含非 ASCII 字符时退化为占位说明，避免预览抛异常 */
function fwB64(s){
  try { return btoa(s); } catch(e){ return '<base64(用户名:密码)>'; }
}
/* 把 JSON 报文包成完整 HTTP 请求预览：请求行 + 头（Host / Content-Type / 鉴权 / 自定义头 / Content-Length）+ 空行 + 体。
   请求方法仅 POST / PUT，报文体固定为 JSON 字符串；Content-Type 固定 application/json。 */
function fwHookRequest(data, alarm){
  const scheme = fwHookScheme();
  const host = fwVal('#fwHost') || '127.0.0.1';
  /* Host 头默认端口与请求行 URL 同一口径：https 443 / http 80 */
  const port = fwVal('#fwPort') || (scheme === 'https' ? '443' : '80');
  const path = fwHookPath(alarm);
  const method = fwVal('#fwHookMethod') || 'POST';
  const ct = 'application/json';
  const auth = fwVal('#fwHookAuth') || '匿名';
  const token = fwVal('#fwHookToken');
  const body = JSON.stringify(data, null, 2);
  const head = [method + ' ' + path + ' HTTP/1.1', 'Host: ' + host + ':' + port];
  head.push('Content-Type: ' + ct);
  if(auth === 'Token' && token) head.push('Authorization: Bearer ' + token);
  if(auth === 'Basic' && token) head.push('Authorization: Basic ' + fwB64(token));
  /* 自定义请求头：每行一条 Key: Value，格式不完整的行忽略（与实际发送口径一致） */
  fwVal('#fwHookHeader').split(/\r?\n/).map(s => s.trim())
    .filter(s => /^[^:]+:\s*\S/.test(s))
    .forEach(h => head.push(h.replace(/^([^:]+):\s*/, '$1: ')));
  const bytes = (typeof TextEncoder === 'function') ? new TextEncoder().encode(body).length : body.length;
  head.push('Content-Length: ' + bytes);
  return head.join('\n') + '\n\n' + body;
}

/* 数据格式预览可收起：报文示例很长，默认收起；用户手动展开 / 收起后记住偏好 */
(function(){
  const head = $('#fwFmtHead'), body = $('#fwFmtBody'), btn = $('#fwFmtBtn');
  if(!head || !body) return;
  const apply = off => {
    body.classList.toggle('off', off);
    head.classList.toggle('off', off);
    head.setAttribute('aria-expanded', String(!off));
    head.title = off ? '数据格式预览已收起，点击展开' : '点击收起数据格式预览';
    /* 按钮文案跟着状态走，收起后变成「展开」主色态，避免找不到入口 */
    if(btn) btn.textContent = off ? '展开 ⌄' : '收起 ⌃';
  };
  const toggle = () => {
    const off = !body.classList.contains('off');
    apply(off);
    try{ localStorage.setItem('gw.fwFmtOpen', off ? '0' : '1'); }catch(e){}
    if(!off && fwFmtDirty) renderFwFmt();
  };
  head.addEventListener('click', toggle);
  head.addEventListener('keydown', e => {
    if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); toggle(); }
  });
  let saved = null;
  try{ saved = localStorage.getItem('gw.fwFmtOpen'); }catch(e){}
  apply(saved === null ? true : saved === '0');
})();
/* 数据 / 报警 / 反向控制请求 / 响应页签：只切预览内容，不改任何发送配置 */
$$('.fw-fmt-tab').forEach(b => b.addEventListener('click', () => {
  if(fwFmtTab === b.dataset.fmt) return;
  fwFmtTab = b.dataset.fmt;
  renderFwFmt();
}));

/* 字段含义提示：用自定义浮层替代浏览器原生 title，长文本自动换行并避让视口边缘 */
(function(){
  if(typeof document === 'undefined' || !document.body) return;
  const tip = document.createElement('div');
  tip.id = 'fwFieldTip';
  tip.className = 'fw-field-tip';
  tip.setAttribute('role', 'tooltip');
  tip.setAttribute('aria-hidden', 'true');
  document.body.appendChild(tip);
  let cur = null;
  const hide = () => {
    if(cur && cur.dataset.tipBackup){
      cur.setAttribute('title', cur.dataset.tipBackup);
      delete cur.dataset.tipBackup;
    }
    cur = null;
    tip.classList.remove('show');
    tip.setAttribute('aria-hidden', 'true');
  };
  const place = el => {
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1024;
    const vh = window.innerHeight || document.documentElement.clientHeight || 768;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    const half = w / 2;
    const center = r.left + r.width / 2;
    const cx = Math.min(Math.max(center, 8 + half), Math.max(8 + half, vw - 8 - half));
    let top = r.top - h - 10;
    let above = true;
    if(top < 8){ top = r.bottom + 10; above = false; }
    top = Math.min(Math.max(top, 8), Math.max(8, vh - h - 8));
    tip.style.left = cx + 'px';
    tip.style.top = top + 'px';
    tip.style.setProperty('--arrow-left', Math.min(Math.max(center - (cx - half), 10), Math.max(10, w - 10)) + 'px');
    tip.classList.toggle('above', above);
    tip.classList.toggle('below', !above);
  };
  const show = el => {
    if(!el || cur === el) return;
    hide();
    const text = el.getAttribute('data-tip') || el.getAttribute('title');
    if(!text) return;
    if(el.hasAttribute('title')){
      el.dataset.tipBackup = el.getAttribute('title');
      el.removeAttribute('title');
    }
    el.dataset.tip = text;
    cur = el;
    tip.textContent = text;
    tip.classList.add('show');
    tip.setAttribute('aria-hidden', 'false');
    place(el);
  };
  const chipOf = t => (t && t.closest) ? t.closest('.fw-fmt-fields .fw-fld-chip') : null;
  document.addEventListener('mouseover', e => {
    const el = chipOf(e.target);
    if(el) show(el);
  });
  document.addEventListener('mouseout', e => {
    if(!cur) return;
    const to = e.relatedTarget;
    if(to && cur.contains(to)) return;
    hide();
  });
  document.addEventListener('focusin', e => {
    const el = chipOf(e.target);
    if(el) show(el);
  });
  document.addEventListener('focusout', e => {
    if(cur && (!e.relatedTarget || !cur.contains(e.relatedTarget))) hide();
  });
  window.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
  window.addEventListener('blur', hide);
})();
