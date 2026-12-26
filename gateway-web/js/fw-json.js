/* ---------- 转发配置 · MQTT JSON 示例与字段口径 ----------
   约定：按设备批量上报，顶层是设备报文数组；每个测点一条记录，把「测点值」与「采集状态」合并在一起：
     pointId      测点 ID（每条设备报文固定首条为 P00 设备在线状态点，其余取工作台测点 ID）
     pointValue   测点值（P00 为 1 在线；本批有数据上报即在线，离线由设备离线/遗嘱机制体现）
     pointStatus  采集状态 1 成功 / 2 存疑 / 0 失败（P00 恒 1，设备状态自身无采集失败概念）
     unit         单位（P00 为空串）
     quality      质量戳（可选），非 GOOD 时不更新平台当前值
     qualityReason 原因码（可选，仅随 quality 且非空时输出，口径为「场景:稳定码」如 collect_failed:TIMEOUT）
     valueText    测点带文本标签时才出现的扩展字段（历史兼容，不受勾选控制，与历史查询文本标签同源）
   不再单独发 Pxx_S 状态点，也没有 pointType / refPoint / statusText / reason。
   latest 布尔 + seq 递增区分「实时值 / 补传」：实时批次 latest=true，outbox 重放补传置为 false。
   示例用当前设备与测点实时拼出，只说明字段口径，不代表真实发送内容。

   字段分必需 / 可选两类：
   必需 pointId / pointValue / pointStatus / sampleTsMs —— 始终输出，界面锁定不可取消；
   可选 devName / unit / latest（顶层）、pointName / sampleTs / sendTs / quality（测点 / 顶层） —— 用户勾选决定是否输出，
   勾选状态按当前目标、当前协议存 opts[proto].optFields（MQTT / Webhook 各自独立），随配置一起保存 / 导入导出。
   unit 与 latest 平台侧都可不依赖（平台能按 pointId 查到单位、按 seq 判定先后），省略后报文更小；
   sampleTsMs（毫秒时间戳）与 sendTsMs 是必需项恒输出；sampleTs（可读采集时间）、sendTs（可读发送时间）
   各自单独受勾选控制，不与毫秒值绑定；quality 取消后整条 point 不再带质量戳。 */
/* 字段分类的唯一来源：界面标签、示例构造、默认值都引用这里 */
const FW_JSON_REQUIRED = ['pointId', 'pointValue', 'pointStatus', 'sampleTsMs'];
const FW_JSON_OPTIONAL = ['devName', 'latest', 'sendTs', 'pointName', 'unit', 'sampleTs', 'quality'];
const FW_JSON_OPT_DEFAULT = {devName:true, latest:true, sendTs:true, pointName:true, unit:true, sampleTs:true, quality:true};
const FW_JSON_OPT_IDS = {
  devName:'fwJfDevName', latest:'fwJfLatest', sendTs:'fwJfSendTs',
  pointName:'fwJfPointName', unit:'fwJfUnit', sampleTs:'fwJfSampleTs', quality:'fwJfQuality'
};
/* 数据格式预览当前看的是哪种报文：data = 数据报文，alarm = 报警事件报文。
   只影响预览，不改目标的任何发送配置 */
let fwFmtTab = 'data';

/* 质量戳 → pointStatus 三态：1 成功 / 2 存疑 / 0 失败。
   把三档压成 0/1 会让「没采到(BAD)」和「采到但不可信(UNCERTAIN)」在报文里等价，
   而 quality 是可选项，取消勾选后平台就没有任何依据区分两者了 */
const FW_POINT_STATUS = {GOOD: 1, UNCERTAIN: 2, BAD: 0};
function fwPointStatus(q){
  const k = String(q || 'GOOD').toUpperCase();
  return k in FW_POINT_STATUS ? FW_POINT_STATUS[k] : 0;
}
/* 读取目标保存的可选字段开关：数据格式按协议各存一套（MQTT 与 Webhook 共用勾选区但互不覆盖），
   旧配置缺 optFields 时回落「全开」，保持原行为 */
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
    opt[k] = el ? !!el.checked : true;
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
    const own = cur && cur.opts && cur.opts.Webhook ? String(cur.opts.Webhook.clientId || '').trim() : '';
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
  const online = !meta.offline;
  /* sampleTsMs（毫秒）必需恒输出；sampleTs（可读）按勾选单独省略，两者不再绑定 */
  const sampleFields = {sampleTsMs: sampleMs, ...(inc.sampleTs ? {sampleTs: fwIso(sampleMs)} : {})};
  /* P00：设备在线状态点。pointValue = 在线 1 / 离线 0；pointStatus 恒 1（设备状态自身无采集失败概念）。
     与采集测点共用同一套 pointId / pointValue / pointStatus / unit / quality 字段。 */
  const deviceStatus = {
    pointId: 'P00',
    ...(inc.pointName ? {pointName:'设备状态'} : {}),
    pointValue: online ? 1 : 0,
    pointStatus: 1,
    ...(inc.unit ? {unit: ''} : {}),
    ...(inc.quality ? {quality: 'GOOD'} : {}),
    ...sampleFields
  };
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
  const points = [deviceStatus];
  sel.forEach(x => {
    const p = x.p, num = Number(p.val), q = String(p.q || 'GOOD').toUpperCase();
    const qr = inc.quality ? fwQualityReason(p, q) : '';
    /* 测点值与采集状态合并为一条：pointValue = 工程量，pointStatus 三态见 fwPointStatus；
       BAD 表示根本没采到值，pointValue 输出 null，不拿旧值或 0 冒充真实采集值 */
    points.push({
      pointId: x.id,
      ...(inc.pointName ? {pointName: p.name} : {}),
      /* 组合量（虚拟点位）没有单寄存器原始值，示例里直接给工程量 */
      pointValue: q === 'BAD' ? null : (p.virt ? 359.386 : (isFinite(num) && p.val !== '' ? num : null)),
      pointStatus: fwPointStatus(q),
      ...(inc.unit ? {unit: p.unit} : {}),
      /* 质量原因码：与 quality 同进同出；GOOD / 空原因时不输出，与后端一致 */
      ...(inc.quality ? {quality: q, ...(qr ? {qualityReason: qr} : {})} : {}),
      ...sampleFields
    });
  });
  /* 顶层时间戳放在 points 之前：平台拿到报文先能定时间、再看测点，
     无需把整段 points 解析完才在末尾读到 sendTsMs */
  const data = {
    gwId: gwId, devId: devId,
    ...(inc.devName ? {devName: meta.name} : {}),
    msgType: 'data', seq: 10241,
    ...(inc.latest ? {latest: true} : {}),
    sendTsMs: sendMs,
    ...(inc.sendTs ? {sendTs: fwIso(sendMs)} : {}),
    points: points
  };
  const base = '/gateway/' + gwId + '/' + devId;
  /* 后端按设备分组后以 JSON 数组发送，预览同样展示数组，避免单对象/数组口径不一致 */
  return {data: [data], topics: base + '/data'};
}
/* ---------- 报警事件报文 ----------
   报警事件与数据共用同一条北向通道，靠 msgType 区分：msgType=alarm。
   event：raise 触发 / clear 恢复，同一事件持续触发只发一次 raise，恢复时按需补发 clear。
   报文口径与后端告警事件保持同源：{gwId,devId,devName,msgType,seq,event,
   ruleId,ruleName,level,pid,pointName,value,unit,threshold,hold,firstAtMs,atMs,hits}。 */
function fwAlarmThreshold(r, unit){
  const u = unit ? ' ' + unit : '';
  if(r.cond === 'gt') return '> ' + r.hi + u;
  if(r.cond === 'lt') return '< ' + r.lo + u;
  if(r.cond === 'out') return '[' + r.lo + ', ' + r.hi + ']' + u;
  if(r.cond === 'change') return '> ' + r.hi + ' %/min';
  return 'offline';
}
/* 示例优先取当前正在触发的规则（值就是越限值），没有触发时取第一条启用的规则，值按阈值给出 */
function fwAlarmPayload(){
  const gwId = fwEffectiveGwId();
  const rules = (typeof alarmRules !== 'undefined' ? alarmRules : [])
    .filter(r => r.en !== '0' && (typeof alarmRuleAlive !== 'function' || alarmRuleAlive(r)));
  const trig = (typeof alarmTriggerList === 'function') ? alarmTriggerList() : [];
  const hit = trig[0] || null;
  const r = hit ? hit.r : rules[0];
  if(!r) return null;
  const meta = (typeof deviceMeta !== 'undefined' && deviceMeta[r.dev]) || {};
  const pt = (typeof pointIndexFor === 'function' ? pointIndexFor(r.dev).get(r.pt)
    : (typeof devicePoints !== 'undefined' ? (devicePoints[r.dev] || []) : []).find(p => p.name === r.pt)) || {};
  const devNo = String(meta.addr || '').replace(/\D/g, '') || '1';
  const devId = String(meta.devId || '').trim() || 'D' + devNo.padStart(3, '0');
  const unit = pt.unit || '';
  const offline = r.cond === 'offline';
  const pid = offline ? 'P00' : (pt.pid || 'P01');
  const pointName = offline ? '设备状态' : (r.pt || '');
  const hold = Number(r.hold) || 0;
  const atMs = Date.now();
  /* 离线类事件没有数值；其余取命中值，未触发时用阈值代表越限数值 */
  const value = offline ? null
    : (hit && hit.value != null && hit.value !== '' ? hit.value
      : Number(r.cond === 'lt' ? r.lo : r.hi));
  const data = {
    gwId: gwId, devId: devId,
    ...(meta.name ? {devName: meta.name} : {}),
    msgType: 'alarm', eventId: 'evt-' + (r.id || 1) + '-raise', seq: 10287, event: 'raise',
    ruleId: r.id, ruleName: r.name, level: r.level,
    pid: pid, pointName: pointName,
    value: value, unit: unit,
    threshold: fwAlarmThreshold(r, unit),
    hold: hold,
    /* firstAtMs 是持续触发的起点，atMs 是本次事件时间，hits 是窗口内累计命中次数 */
    firstAtMs: atMs - Math.max(hold, 60) * 1000,
    atMs: atMs,
    hits: hit ? hit.hits : 3
  };
  /* 报警主题：留空用默认 /gateway/{gwId}/alarm；填了按用户配置，支持 {gwId} 占位 */
  const alarmTopic = fwVal('#fwMqttAlarmTopic').replace(/\{gwId\}/g, gwId);
  return {data: data, topic: alarmTopic || ('/gateway/' + gwId + '/alarm')};
}
function renderFwFmt(){
  const code = $('#fwFmtCode');
  if(!code) return;
  const alarmTab = fwFmtTab === 'alarm';
  /* 页签、字段条、说明按当前报文类型整体切换：两种报文字段口径完全不同，不能混着展示 */
  $$('.fw-fmt-tab').forEach(b => b.classList.toggle('on', b.dataset.fmt === fwFmtTab));
  const fieldsData = $('#fwFmtFieldsData'), fieldsAlarm = $('#fwFmtFieldsAlarm');
  if(fieldsData) fieldsData.style.display = alarmTab ? 'none' : '';
  if(fieldsAlarm) fieldsAlarm.style.display = alarmTab ? '' : 'none';
  $$('.fwFmtDataNote').forEach(el => { el.style.display = alarmTab ? 'none' : ''; });
  $$('.fwFmtAlarmNote').forEach(el => { el.style.display = alarmTab ? '' : 'none'; });
  const tabHint = $('#fwFmtTabHint');
  if(tabHint) tabHint.textContent = alarmTab
    ? '按当前报警规则拼出的报警事件示例，仅说明字段口径 · 点位报警（alarm_high/alarm_low）走 <mqtt.topic>/alarm 独立事件通道、系统磁盘告警走 <mqtt.topic>/system/alarm；报警规则仅本地 Web/API 生效，不上 MQTT · raise / clear 成对出现，持续触发只发一次 raise'
    : '示例按当前设备与测点生成，仅说明字段口径 · 设备 ID / 测点 ID 取南向配置里的配置，每个测点一条记录，测点值与采集状态合并（1 成功 / 2 存疑 / 0 失败）';
  /* Webhook 发的是同一份 JSON 报文，只是外面包了一层 HTTP 请求：预览把请求行 / 头 / 体一起摊开 */
  const hook = fwProtoNow === 'Webhook';
  const label = $('#fwFmtRouteLabel'), route = $('#fwFmtRoute');
  if(alarmTab){
    const a = fwAlarmPayload();
    code.textContent = !a
      ? '（当前没有启用的报警规则，暂无可示例的报警事件报文）'
      : (hook ? fwHookRequest(a.data, true) : JSON.stringify(a.data, null, 2));
    if(label) label.textContent = hook ? '请求' : '报警主题';
    if(route) route.textContent = hook ? fwHookUrl(true) : (a ? a.topic : '—');
    const anote = $('#fwFmtAlarmProtoNote');
    if(anote) anote.textContent = hook
      ? '；报警事件与数据共用同一套发送参数与成功判定：' + fwHookJudgeText()
        + '；连接加密：' + fwHookTlsLabel()
        + (fwVal('#fwHookAlarmPath') ? '；已配独立报警回调路径，平台可按路径把事件与数据分开接收' : '；未配独立报警回调路径，与数据共用同一路径，靠 msgType=alarm 区分')
      : (function(){
          const custom = fwVal('#fwMqttAlarmTopic');
          if(!custom) return '；报警事件固定发到独立主题 /gateway/{gwId}/alarm，不随数据 Topic 变化，平台分别订阅即可把数据与事件分流';
          if(custom === fwVal('#fwMqttTopic')) return '；报警主题与数据 Topic 相同，平台只能靠 msgType=alarm 区分数据与事件';
          return '；报警事件发到配置的独立主题，平台分别订阅即可把数据与事件分流';
        })();
    fwFmtLimitInfo(a ? a.data : null, true);
    return;
  }
  const p = fwFmtPayloads(fwJsonOptsFromDom());
  code.textContent = hook ? fwHookRequest(p.data) : JSON.stringify(p.data, null, 2);
  fwFmtLimitInfo(p.data, false);
  const note = $('#fwFmtProtoNote');
  if(label) label.textContent = hook ? '请求' : '数据主题（Topic）';
  if(route) route.textContent = hook ? fwHookUrl() : fwMqttRoute(p.topics);
  const extraTopics = (typeof fwParseExtraTopics === 'function')
    ? fwParseExtraTopics(fwVal('#fwMqttExtraTopics')) : [];
  if(note) note.textContent = hook
    ? '；Webhook 成功判定：' + fwHookJudgeText()
      + '；请求体是同一份 JSON，Content-Type 可选 application/json / text/plain，连接加密：' + fwHookTlsLabel()
      + fwPtFallbackNote()
    : '；发布主题形如 /gateway/{gwId}/{devId}/data，gwId 取客户端 ID'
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
      note.textContent = `MQTT 整批数据作为一个报文发布，不按测点拆分（客户端库单包上限 256 KB）；当前示例 ${pts} 个测点、约 ${bytes} 字节。`;
      note.classList.remove('warn');
    }
    return;
  }
  const maxPts = Number(fwVal('#fwSendMaxPts')) || 100;
  const over = pts > maxPts;
  if(est){
    est.textContent = `当前示例：${pts} 个测点 ≈ ${bytes} 字节（单报文最多 ${maxPts} 个测点${over ? ' · 已超出上限' : ''}；超出按测点拆分多条报文）`;
    est.classList.toggle('warn', over);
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
  const on = fwVal('#fwMqttResume') !== '停用';
  const re = fwVal('#fwMqttResumeTopic');
  if(!on) return real + '（补传仅实时主题）';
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
  const code = fwVal('#fwHookOkCode') || '2xx';
  const body = fwVal('#fwHookOkBody');
  const retry = fwVal('#fwHookRetry') !== '不重试';
  return '状态码' + (code === '200' ? '必须为 200' : '为 2xx')
    + (body ? ' 且响应体满足 ' + body : '')
    + '；判定失败' + (retry ? '按发送超时与最大尝试次数（含首次）重试' : '不重试，直接记为失败');
}
/* 数据报文的上送节奏说明：目标级只决定批量上送周期；具体策略（周期全量/快照/窗口聚合/变化立即/周期合并、死区、心跳）在点位级配置。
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
/* 报警回调路径留空时沿用数据路径：两者共用一个入口，平台靠 msgType 分流 */
function fwHookPath(alarm){
  if(alarm && fwVal('#fwHookAlarmPath')) return fwVal('#fwHookAlarmPath');
  return fwVal('#fwHookPath') || '/api/energy';
}
/* Basic 认证按标准 Base64 展示；含非 ASCII 字符时退化为占位说明，避免预览抛异常 */
function fwB64(s){
  try { return btoa(s); } catch(e){ return '<base64(用户名:密码)>'; }
}
/* 把 JSON 报文包成完整 HTTP 请求预览：请求行 + 头（Host / Content-Type / 鉴权 / 自定义头 / Content-Length）+ 空行 + 体。
   请求方法仅 POST / PUT，报文体固定为 JSON 字符串；Content-Type 只按所选项（json / text/plain）原样输出。 */
function fwHookRequest(data, alarm){
  const host = fwVal('#fwHost') || '127.0.0.1';
  const port = fwVal('#fwPort') || '80';
  const path = fwHookPath(alarm);
  const method = fwVal('#fwHookMethod') || 'POST';
  const ct = fwVal('#fwHookCt') || 'application/json';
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
  };
  head.addEventListener('click', toggle);
  head.addEventListener('keydown', e => {
    if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); toggle(); }
  });
  let saved = null;
  try{ saved = localStorage.getItem('gw.fwFmtOpen'); }catch(e){}
  apply(saved === null ? true : saved === '0');
})();
/* 数据报文 / 报警报文页签：只切预览内容，不改任何发送配置 */
$$('.fw-fmt-tab').forEach(b => b.addEventListener('click', () => {
  if(fwFmtTab === b.dataset.fmt) return;
  fwFmtTab = b.dataset.fmt;
  renderFwFmt();
}));
