/* 北向发送参数：目标级、MQTT / Webhook 通用，与「协议参数」分开存。
   每个目标独立一份，切换目标 / 协议、导入导出都不能丢。 */
/* 默认不配死区：死区只在「变化上报 = 是」时生效，默认 0.02 会变成不生效的误导值 */
const FW_SEND_DEFAULT = {timeout:'5000', retry:'3', retryGap:'500', maxPts:'100', maxBytes:'65536',
  ptCycle:'5', ptChange:'否', ptTrig:'周期聚合', ptDead:'', ptFallback:''};
const FW_SEND_FIELDS = [
  {id:'fwSendTimeout',  key:'timeout',  label:'发送超时'},
  {id:'fwSendRetry',    key:'retry',    label:'重试次数'},
  {id:'fwSendRetryGap', key:'retryGap', label:'重试间隔'},
  {id:'fwSendMaxPts',   key:'maxPts',   label:'单报文最大测点数'},
  {id:'fwSendMaxBytes', key:'maxBytes', label:'单报文最大字节数'}
];
function normFwSend(v){
  const ok = (key, allowZero) => {
    const s = String((v && v[key]) ?? '').trim();
    return /^\d+$/.test(s) && (allowZero || Number(s) > 0) ? s : FW_SEND_DEFAULT[key];
  };
  const bounded = (key, min, max) => {
    const s = String((v && v[key]) ?? '').trim();
    return /^\d+$/.test(s) && Number(s) >= min && Number(s) <= max ? s : FW_SEND_DEFAULT[key];
  };
  /* 测点上送节奏同样是目标级参数：老配置没有这些字段时补默认值，避免表单回填出 undefined */
  const ptCycle = String((v && v.ptCycle) ?? '').trim();
  const ptDead = String((v && v.ptDead) ?? '').trim();
  const ptFallback = String((v && v.ptFallback) ?? '').trim();
  return {
    timeout:ok('timeout',false), retry:ok('retry',true), retryGap:ok('retryGap',true),
    maxPts:bounded('maxPts',1,1000), maxBytes:bounded('maxBytes',256,1048576),
    ptCycle: /^\d+$/.test(ptCycle) && Number(ptCycle) > 0 ? ptCycle : FW_SEND_DEFAULT.ptCycle,
    ptChange: (v && v.ptChange) === '是' ? '是' : '否',
    /* 变化触发方式：只在变化上报=是时有意义；变化上报=否时归一为默认「周期聚合」 */
    ptTrig: (v && v.ptChange) === '是' && (v && v.ptTrig) === '变化立即上报' ? '变化立即上报' : '周期聚合',
    ptDead: !ptDead || /^-?\d+(\.\d+)?$/.test(ptDead) ? ptDead : FW_SEND_DEFAULT.ptDead,
    ptFallback: !ptFallback ? '' : (/^\d+$/.test(ptFallback) && Number(ptFallback) >= 1 && Number(ptFallback) <= 86400 ? ptFallback : '')
  };
}
function targetSend(t){
  if(!t.send) t.send = normFwSend(null);
  /* 只补齐缺失的字段，不覆盖用户已经保存的值 */
  if(t.send.ptCycle === undefined || t.send.ptTrig === undefined || t.send.maxPts === undefined || t.send.maxBytes === undefined || t.send.ptFallback === undefined){
    const d = normFwSend(t.send);
    t.send.ptCycle = d.ptCycle;
    t.send.ptChange = d.ptChange;
    t.send.ptTrig = d.ptTrig;
    t.send.ptDead = d.ptDead;
    t.send.maxPts = d.maxPts;
    t.send.maxBytes = d.maxBytes;
    t.send.ptFallback = d.ptFallback;
  }
  return t.send;
}
/* 两种上送方式的参数集互不相同，不能共用一套字段只换标签：
    MQTT    —— 客户端 ID / Topic / QoS / 认证 / 用户名密码 / 心跳周期 / 遗嘱消息；
    Webhook —— 回调路径 / 请求方法 / Content-Type / 认证方式 / Token / 超时时间 / 自定义请求头。
   两组字段各自独立显示，各自独立保存在目标的 opts 里，切换协议不丢另一套已填配置。 */
const FW_PROTO_GROUPS = {
  'MQTT': {
    fields:['fwMqttClientId','fwMqttTopic','fwMqttAlarmTopic','fwMqttQos','fwMqttVer','fwMqttClean','fwMqttTls','fwMqttAuth','fwMqttUser','fwMqttPass','fwMqttCaCert','fwMqttClientCert','fwMqttClientKey','fwMqttKeep','fwMqttReconnect','fwMqttWill','fwMqttWillPayload',
            'fwMqttResume','fwMqttResumeStore','fwMqttResumeMax','fwMqttResumePolicy','fwMqttResumeRate','fwMqttResumeTopic'],
    keys:  ['clientId','topic','alarmTopic','qos','mqttVer','cleanSession','tls','auth','user','pass','caCert','clientCert','clientKey','keep','reconnect','will','willPayload',
            'resume','resumeStore','resumeMax','resumePolicy','resumeRate','resumeTopic'],
    hint:'MQTT：按主题发布采集数据，发布主题形如 /gateway/<工程>/<数据集>；报警主题选填，留空则发到 /gateway/{gwId}/alarm，与数据主题分开订阅；传输加密可选 TLS 单向 / 双向，双向时需客户端证书与私钥（证书路径指网关设备上的本地文件路径）；QoS 决定送达语义，心跳周期决定保活间隔，Clean Session 决定重连是否复用会话；断点续传决定断线期间的数据是否缓存、恢复后如何补传。'
  },
  'Webhook': {
    fields:['fwHookPath','fwHookAlarmPath','fwHookMethod','fwHookCt','fwHookAuth','fwHookToken','fwHookHeader',
            'fwHookTls','fwHookCaCert','fwHookClientCert','fwHookClientKey','fwHookOkCode','fwHookOkBody','fwHookRetry'],
    keys:  ['path','alarmPath','method','ct','auth','token','header',
            'tls','caCert','clientCert','clientKey','okCode','okBody','okRetry'],
    hint:'Webhook：向目标地址发起 HTTP 回调，路径形如 /api/<数据集>；报警回调路径选填，留空则报警事件与数据共用同一路径，靠 msgType=alarm 区分；连接加密支持 HTTP / HTTPS（校验证书 / 自定义 CA / 双向认证 / 跳过校验，证书路径指网关设备上的本地文件路径）；请求方法支持 POST / PUT；成功判定按状态码 + 可选响应体字段，非成功可配置是否按发送参数重试。'
  }
};
const FW_PROTO_DEFAULTS = {
  'MQTT':    {clientId:'gw_demo_w10', topic:'/gateway/DEMO_W10/data', alarmTopic:'', qos:'1',
              mqttVer:'3.1.1', cleanSession:'启用', tls:'不加密', auth:'匿名', user:'demo', pass:'demo',
              caCert:'', clientCert:'', clientKey:'', keep:'30', reconnect:'5', will:'', willPayload:'',
              resume:'启用', resumeStore:'本地文件（断电保持）', resumeMax:'10000', resumePolicy:'覆盖最旧', resumeRate:'50',
              resumeTopic:'/gateway/DEMO_W10/replay',
              optFields:Object.assign({}, FW_JSON_OPT_DEFAULT)},
  'Webhook': {path:'/api/energy', alarmPath:'', method:'POST', ct:'application/json', auth:'匿名', token:'', header:'X-Source: gateway',
              tls:'HTTP（不加密）', caCert:'', clientCert:'', clientKey:'',
              okCode:'2xx', okBody:'', okRetry:'重试',
              optFields:Object.assign({}, FW_JSON_OPT_DEFAULT)}
};
/* 新建目标时留空的字段：地址 / 标识 / 凭据类都交给用户填，只保留有明确默认值的选项类字段。
   留空后保存会被校验拦住，避免新目标带着演示地址「假连接成功」。 */
const FW_NEW_EMPTY = {
  MQTT: ['clientId', 'topic', 'user', 'pass', 'caCert', 'clientCert', 'clientKey', 'will', 'willPayload', 'resumeTopic'],
  Webhook: ['path', 'token', 'header', 'caCert', 'clientCert', 'clientKey', 'okBody']
};
/* 旧配置迁移：认证方式「证书」拆成「TLS 双向 + 匿名」；Webhook 的 GET / 表单类型 / 旧专属超时
   收敛到新口径（方法仅 POST / PUT、类型仅 json / text/plain、超时统一走发送超时）。
   只在读取补齐时做一次并写回 opts，保证回填、校验、脏检查、导入看到同一份值 */
function normFwProtoOpts(proto, o){
  if(!o) return o;
  if(proto === 'MQTT'){
    if(o.auth === '证书'){
      o.tls = 'TLS 双向';
      o.auth = '匿名';
    }
    if(o.auth !== '匿名' && o.auth !== '用户名 / 密码') o.auth = '匿名';
    if(o.tls !== '不加密' && o.tls !== 'TLS 单向' && o.tls !== 'TLS 双向') o.tls = '不加密';
    if(o.mqttVer !== '3.1.1' && o.mqttVer !== '5.0') o.mqttVer = '3.1.1';
    if(o.cleanSession !== '启用' && o.cleanSession !== '停用') o.cleanSession = '启用';
    if(o.reconnect === undefined) o.reconnect = '5';
    if(o.willPayload === undefined) o.willPayload = '';
  }
  if(proto === 'Webhook'){
    if(o.method !== 'POST' && o.method !== 'PUT') o.method = 'POST';
    if(o.ct !== 'application/json' && o.ct !== 'text/plain') o.ct = 'application/json';
    const tlsOpts = ['HTTP（不加密）', 'HTTPS · 校验证书', 'HTTPS · 自定义 CA', 'HTTPS · 双向认证', 'HTTPS · 跳过校验'];
    if(tlsOpts.indexOf(o.tls) < 0) o.tls = 'HTTP（不加密）';
    if(o.okCode !== '2xx' && o.okCode !== '200') o.okCode = '2xx';
    if(o.okRetry !== '重试' && o.okRetry !== '不重试') o.okRetry = '重试';
    ['caCert', 'clientCert', 'clientKey', 'okBody'].forEach(k => { if(o[k] === undefined) o[k] = ''; });
    if('timeout' in o) delete o.timeout;   /* 已合并到目标级「发送超时」，不再保留旧字段 */
  }
  return o;
}
function blankProtoOpts(proto){
  const o = Object.assign({}, FW_PROTO_DEFAULTS[proto]);
  (FW_NEW_EMPTY[proto] || []).forEach(k => { o[k] = ''; });
  /* 新目标默认不开启断点续传：写盘缓存对首次使用者侵入太强，需要时再手动启用 */
  if(proto === 'MQTT') o.resume = '停用';
  if(o.optFields) o.optFields = Object.assign({}, o.optFields);
  return normFwProtoOpts(proto, o);
}
/* ===== 场景预设（轻量）=====
   预设 = 一份「目标参数快照」：协议 / 地址端口 / 两套协议 opts / 发送参数。
   不含上送规则——规则引用具体设备与测点，跨现场没有意义；套用后规则仍为空，由用户按现场选。
   内置 4 个覆盖常见场景，用户可在管理弹窗里「存为预设」补充自己的；随 cfgSnapshot 落盘、
   并支持独立导出 / 导入 JSON（schema gateway-fw-presets）。 */
const FW_PRESET_SCHEMA = 'gateway-fw-presets';
const FW_PRESET_NAME_MAX = 40;
const FW_PRESET_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
function fwPresetCleanName(v){
  return String(v == null ? '' : v).trim().slice(0, FW_PRESET_NAME_MAX);
}
function fwSafePresetId(id){
  const s = String(id || '').trim();
  return FW_PRESET_ID_RE.test(s) ? s : ('fp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6));
}
/* 预设只固化「推荐配置口径」，不保存任何现场 / 凭据值：
   地址 / 端口 / 标识 / 主题 / 证书路径 / 用户名 / 密码 / Token 一律留空，避免演示值或凭据跨现场扩散。 */
const FW_PRESET_STRIP = ['user', 'pass', 'token'];
const FW_PRESET_BUILTIN = [
  {id:'fp-mqtt-std', name:'标准 MQTT', builtin:true, proto:'MQTT', host:'', port:'1883',
   opts:{MQTT:Object.assign({}, FW_PROTO_DEFAULTS.MQTT, {clientId:'', topic:'', resumeTopic:'', user:'', pass:'', resume:'停用'})},
   send:Object.assign({}, FW_SEND_DEFAULT),
   note:'明文 MQTT、周期聚合、5 s 批量周期。地址 / 客户端 ID / Topic / 用户名密码按现场填写。'},
  {id:'fp-hook-std', name:'Webhook REST', builtin:true, proto:'Webhook', host:'', port:'80',
   opts:{Webhook:Object.assign({}, FW_PROTO_DEFAULTS.Webhook, {path:'', header:'', token:''})},
   send:Object.assign({}, FW_SEND_DEFAULT),
   note:'HTTP POST / JSON、2xx 成功判定、失败重试。地址 / 回调路径 / Token 按现场填写。'},
  {id:'fp-mqtt-reliable', name:'高可靠续传', builtin:true, proto:'MQTT', host:'', port:'8883',
   opts:{MQTT:Object.assign({}, FW_PROTO_DEFAULTS.MQTT, {clientId:'', topic:'', resumeTopic:'', user:'', pass:'', tls:'TLS 单向',
     resume:'启用', resumeStore:'本地文件（断电保持）', resumeMax:'10000', resumePolicy:'覆盖最旧', resumeRate:'50'})},
   send:Object.assign({}, FW_SEND_DEFAULT, {timeout:'8000', retry:'5', retryGap:'2000'}),
   note:'TLS 加密 + 断点续传 + 更长超时重试。证书路径 / 地址 / 主题 / 用户名密码按现场填写。'},
  {id:'fp-minimal', name:'最小配置', builtin:true, proto:'MQTT', host:'', port:'1883',
   opts:{MQTT:Object.assign({}, FW_PROTO_DEFAULTS.MQTT, {clientId:'', topic:'', resumeTopic:'', user:'', pass:'', resume:'停用'})},
   send:Object.assign({}, FW_SEND_DEFAULT, {retry:'0', retryGap:'0', maxPts:'1000', maxBytes:'1048576'}),
   note:'关闭重试、放宽单报文上限，适合内网稳定环境快速起步。用户名密码按现场填写。'}
];
let fwPresets = JSON.parse(JSON.stringify(FW_PRESET_BUILTIN));
function fwPresetNameTaken(name, ignore){
  return fwPresets.some(p => p !== ignore && p.name === name);
}
function fwPresetUniqueName(base){
  const clean = fwPresetCleanName(base) || '未命名预设';
  if(!fwPresetNameTaken(clean)) return clean;
  let n = 2;
  while(true){
    const suffix = ' (' + n + ')';
    const candidate = clean.slice(0, Math.max(1, FW_PRESET_NAME_MAX - suffix.length)) + suffix;
    if(!fwPresetNameTaken(candidate)) return candidate;
    n++;
  }
}
function fwPresetUniqueId(id, used){
  let next = fwSafePresetId(id);
  while(used && used.has(next)) next = fwSafePresetId('');
  if(used) used.add(next);
  return next;
}
function fwPresetImportName(base){
  const clean = fwPresetCleanName(base) || '未命名预设';
  if(!fwPresetNameTaken(clean)) return clean;
  const imported = fwPresetCleanName(clean + ' (导入)');
  if(!fwPresetNameTaken(imported)) return imported;
  let n = 2;
  while(true){
    const suffix = ' (导入 ' + n + ')';
    const candidate = clean.slice(0, Math.max(1, FW_PRESET_NAME_MAX - suffix.length)) + suffix;
    if(!fwPresetNameTaken(candidate)) return candidate;
    n++;
  }
}
/* 归一化：字段补齐 + 枚举收敛，导入的旧 / 缺字段预设不会让套用炸掉 */
function normFwPreset(p){
  if(!p || typeof p !== 'object') return null;
  const proto = p.proto === 'Webhook' ? 'Webhook' : 'MQTT';
  const opts = {};
  ['MQTT', 'Webhook'].forEach(k => {
    const merged = Object.assign({}, FW_PROTO_DEFAULTS[k], (p.opts && p.opts[k]) || {});
    /* 凭据不进入预设：内置默认里的演示账号（demo/demo）与自定义 / 导入预设带来的账号密码 Token 一律清空；
       归一化在保存、导入、快照恢复、套用统一入口生效，老数据也会被洗干净 */
    FW_PRESET_STRIP.forEach(key => { if(key in merged) merged[key] = ''; });
    if(merged.optFields) merged.optFields = Object.assign({}, merged.optFields);
    opts[k] = normFwProtoOpts(k, merged);
  });
  return {id: fwSafePresetId(p.id),
    name: fwPresetCleanName(p.name) || '未命名预设', builtin: !!p.builtin,
    proto, host: String(p.host || ''), port: String(p.port || ''),
    note: String(p.note || '').slice(0, 200), opts, send: normFwSend(p.send)};
}
/* 套用预设到新目标：深拷贝，避免多目标共享 opts.optFields 引用；地址 / 标识类留空等用户填 */
function fwTargetFromPreset(p){
  const n = normFwPreset(p);
  return {name:'新建目标', proto:n.proto, host:n.host, port:n.port, on:false, state:'待连接',
    opts:JSON.parse(JSON.stringify(n.opts)), send:JSON.parse(JSON.stringify(n.send)), rules:[]};
}
/* 目标在某协议下的参数：不存在则取该协议默认值（切到别的协议再切回来，配置仍在）。
   optFields 是嵌套对象，必须单独深拷贝，否则多个目标会共享同一份勾选状态。 */
function targetOpts(t, proto){
  if(!t.opts) t.opts = {};
  if(!t.opts[proto]){
    t.opts[proto] = Object.assign({}, FW_PROTO_DEFAULTS[proto]);
    if(t.opts[proto].optFields)
      t.opts[proto].optFields = Object.assign({}, t.opts[proto].optFields);
  }else{
    /* 旧配置 / 旧模板缺字段时按默认值补齐（新增字段后，老文件也能正常回填） */
    const o = t.opts[proto], base = FW_PROTO_DEFAULTS[proto];
    Object.keys(base).forEach(k => {
      if(o[k] !== undefined) return;
      /* optFields 是嵌套对象：必须单独拷贝，否则多个目标共享同一份勾选状态 */
      o[k] = (k === 'optFields') ? Object.assign({}, base.optFields) : base[k];
    });
  }
  return normFwProtoOpts(proto, t.opts[proto]);
}
/* 卡片上显示的协议关键信息：每种协议显示自己的关键字段 */
function fwSummary(t){
  const p = t.proto, o = (t.opts && t.opts[p]) || FW_PROTO_DEFAULTS[p] || {};
  if(p === 'MQTT')    return o.topic || '未设置发布主题';
  return (o.method ? o.method + ' ' : '') + (o.path || '未设置路径');
}
/* 上送规则用 dev（设备 key，如 sim / meter）+ pt（测点名）引用工作台对象，
   与报警规则同一套引用语义：显示名只有一个来源（deviceMeta），改名自动跟随；
   删除设备 / 测点时由 dropFwRulesOfDev / dropFwRulesOfPoint 级联移除，杜绝孤儿规则。
   旧数据（dev 存显示名字符串）由 fwRuleDevId() 兼容读取，保存时统一转成 key。 */
const fwRuleDevId = r => {
  if(!r) return '';
  if(r.devId && deviceMeta[r.devId]) return r.devId;             /* 新格式：key */
  if(r.dev && deviceMeta[r.dev]) return r.dev;                    /* dev 已是 key */
  const hit = Object.keys(deviceMeta).find(k => deviceMeta[k].name === r.dev);
  return hit || r.devId || r.dev || '';                            /* 旧格式：显示名反查 */
};
const fwRuleDevName = r => {
  const id = fwRuleDevId(r);
  return deviceMeta[id] ? deviceMeta[id].name : ((r.devId || r.dev || '—') + '（已删除）');
};
/* 上送规则分两类，存在同一张 rules 表里：
     point —— 数据点：按周期 / 变化上报 / 死区上送测点值（原有行为，旧规则缺 kind 一律按它处理）；
     alarm —— 报警事件：只上送报警规则产生的 raise / clear，按级别过滤，可用设备 / 测点范围
              收窄到单个测点，不设周期与死区。
   两类共用「启用」与目标级发送参数，导入导出、配置快照里靠 kind 区分。 */
const FR_KINDS = {point:'数据点', alarm:'报警事件'};
const FR_LEVELS = ['error', 'warn', 'info'];
const frKindOf = r => (r && r.kind === 'alarm') ? 'alarm' : 'point';
/* 级别过滤：缺省视为全部级别 —— 老配置或手写文件没写 levels 时不至于一个事件都不发 */
function frLevelsOf(r){
  const picked = (r && Array.isArray(r.levels) ? r.levels : []).filter(k => FR_LEVELS.indexOf(k) >= 0);
  return picked.length ? picked : FR_LEVELS.slice();
}
function frLevelText(levels){
  return (levels || []).map(k => (typeof ALARM_LEVELS !== 'undefined' && ALARM_LEVELS[k]) || k).join(' + ');
}
/* 规则在提示文案里的称呼：报警事件没有测点名，用级别组合代替 */
function frRuleLabel(r){
  return frKindOf(r) === 'alarm'
    ? '报警事件（' + frAlarmDevText(r) + ' · ' + frAlarmPtText(r) + ' · ' + frLevelText(frLevelsOf(r)) + '）'
    : (r.pt || '—');
}
/* 报警事件规则的作用范围：devSel 空 = 全部设备，ptSel 空 = 范围设备的全部测点。
   旧规则没有这两个字段，读取时按空处理，等价于原来的「全部设备」 */
function frAlarmDevs(r){ return Array.isArray(r && r.devSel) ? r.devSel : []; }
function frAlarmPts(r){ return Array.isArray(r && r.ptSel) ? r.ptSel : []; }
function frAlarmDevText(r){
  const ids = frAlarmDevs(r);
  if(!ids.length) return '全部设备';
  /* 勾满全部设备与「不限设备」等价，统一显示成全部设备，避免出现「设备 001… 等 5 台」这种读起来像限定了 5 台的文案 */
  if(ids.length === Object.keys(deviceMeta).length) return '全部设备';
  const names = ids.map(id => (deviceMeta[id] && deviceMeta[id].name) || id);
  return names.length > 2 ? names.slice(0, 2).join('、') + ' 等 ' + names.length + ' 台' : names.join('、');
}
function frAlarmPtText(r){
  const pts = frAlarmPts(r);
  if(!pts.length) return '全部测点';
  return pts.length > 2 ? pts.slice(0, 2).join('、') + ' 等 ' + pts.length + ' 个' : pts.join('、');
}
/* 一条报警事件规则是否命中某事件：级别（level 传 null 只查范围）+ 设备 + 测点，
   未配置设备 / 测点的维度视为不限，保证旧规则行为不变 */
function frAlarmHit(r, level, devId, pt){
  if(!r) return false;
  if(level && frLevelsOf(r).indexOf(level) < 0) return false;
  const devs = frAlarmDevs(r);
  if(devs.length && devId && devs.indexOf(devId) < 0) return false;
  const pts = frAlarmPts(r);
  if(pts.length && pt && pts.indexOf(pt) < 0) return false;
  return true;
}
/* 点表索引缓存：北向规则搜索与报警规则文本共用；配置写入时由 cfgMarkDirty 清空，
   设备点表数组被整体替换时再用 list 引用兜底重建。 */
const pointIndexCache = new Map();
window.invalidatePointIndex = function(){ pointIndexCache.clear(); };
function pointIndexFor(devId){
  const list = devicePoints[devId] || [];
  const hit = pointIndexCache.get(devId);
  if(hit && hit.list === list) return hit.map;
  const map = new Map();
  list.forEach(p => { if(p && p.name !== undefined) map.set(p.name, p); });
  pointIndexCache.set(devId, {list:list, map:map});
  return map;
}
/* 报警路由：一次查询同时服务列表筛选 / 行状态 / 表单提示。
   基础索引按当前启用的目标 / 报警事件规则构建一次，结果按 (level, device, point) 缓存；
   任何北向配置写入都由 cfgMarkDirty 调用 invalidateFwAlarmRoute 失效。 */
let fwAlarmRouteBase = null;
const fwAlarmRouteCache = new Map();
window.invalidateFwAlarmRoute = function(){
  fwAlarmRouteBase = null;
  fwAlarmRouteCache.clear();
};
function fwAlarmRouteBaseIndex(){
  if(fwAlarmRouteBase) return fwAlarmRouteBase;
  const onTargets = fwTargets.filter(t => t.on);
  const all = [];
  onTargets.forEach(t => (t.rules || []).forEach(r => {
    if(frKindOf(r) === 'alarm' && r.on) all.push({t: t, r: r});
  }));
  fwAlarmRouteBase = {onTargets: onTargets, all: all};
  return fwAlarmRouteBase;
}
/* 报警事件「会不会上送」的唯一判定点：目标是否启用 → 目标下是否有启用的报警事件规则 →
   规则范围是否覆盖该测点 → 级别是否覆盖 → 是否带恢复事件，全部只看北向配置。
   报警规则的动作只描述本地处理（记日志 / 界面告警），不再参与判定，避免两套开关互相矛盾。
   传 level / devId / pt 时按该事件判断；不传则返回全局汇总。
   返回原因位：hasTarget 有启用目标、hasRule 有启用的报警事件规则、hasScope 范围覆盖该测点。 */
function fwAlarmRoute(level, devId, pt){
  const key = [level || '', devId || '', pt || ''].join('\u0001');
  const cached = fwAlarmRouteCache.get(key);
  if(cached) return cached;
  const base = fwAlarmRouteBaseIndex();
  const onTargets = base.onTargets, all = base.all;
  const inScope = all.filter(x => frAlarmHit(x.r, null, devId, pt));
  const hit = inScope.filter(x => !level || frLevelsOf(x.r).indexOf(level) >= 0);
  const levels = [];
  inScope.forEach(x => frLevelsOf(x.r).forEach(k => { if(levels.indexOf(k) < 0) levels.push(k); }));
  const names = [];
  hit.forEach(x => { if(names.indexOf(x.t.name) < 0) names.push(x.t.name); });
  const out = {
    ok: hit.length > 0,
    names: names,
    levels: levels,
    /* 恢复事件只看命中的规则：A 目标配了、B 没配时不能被算成「含恢复」 */
    clear: hit.some(x => x.r.clear),
    hasTarget: onTargets.length > 0,
    hasRule: all.length > 0,
    hasScope: inScope.length > 0
  };
  fwAlarmRouteCache.set(key, out);
  return out;
}
const fwTargets = [
  {name:'主控平台', proto:'MQTT', host:'192.168.1.200', port:'1883', on:true, state:'已连接',
   opts:{'MQTT':{clientId:'gw_demo_w10', topic:'/gateway/DEMO_W10/data', qos:'1', auth:'用户名 / 密码', user:'demo', pass:'demo', keep:'30', will:''}},
   /* 说明：mqttVer / cleanSession / tls / reconnect / willPayload / alarmTopic 等缺省字段由 targetOpts 按默认值补齐 */
   send:Object.assign({}, FW_SEND_DEFAULT, {ptChange:'是', ptDead:'0.02'}),
   rules:[
     {devId:'sim',  pt:'累计流量', cycle:'5 s', change:true, dead:'0.02', on:true},
     {devId:'sim',  pt:'出口温度', cycle:'5 s', change:true, dead:'0.02', on:true},
     {devId:'meter',pt:'当前总电能', cycle:'5 s', change:true, dead:'0.02', on:true},
     /* 报警事件规则：错误 / 警告都上送，并带恢复事件 —— 演示「会上送」的正常状态 */
     {kind:'alarm', levels:['error','warn'], clear:true, on:true, devSel:[], ptSel:[]}
   ]},
  {name:'能耗分析库', proto:'Webhook', host:'10.10.0.8', port:'8080', on:true, state:'已连接',
   opts:{'Webhook':{path:'/api/energy', method:'POST', ct:'application/json', auth:'匿名', token:'', header:'X-Source: gateway'}},
   send:{timeout:'5000', retry:'2', retryGap:'1000', ptCycle:'60', ptChange:'是', ptDead:'0.5'},
   rules:[
     {devId:'meter', pt:'A 相电压', cycle:'60 s', change:true, dead:'0.5', on:true},
     {devId:'meter', pt:'总功率因数', cycle:'60 s', change:true, dead:'0.5', on:false}
   ]},
  {name:'边缘采集器', proto:'MQTT', host:'172.16.4.21', port:'1883', on:false, state:'待连接',
   opts:{'MQTT':{clientId:'edge_gw01', topic:'/edge/gw01', qos:'0', tls:'TLS 双向', auth:'匿名', user:'', pass:'',
                 caCert:'/etc/gateway/ca.pem', clientCert:'/etc/gateway/client.pem', clientKey:'/etc/gateway/client.key', keep:'120', will:''}},
   send:{timeout:'8000', retry:'5', retryGap:'2000', ptCycle:'300', ptChange:'否', ptDead:''},
   rules:[
     {devId:'heat', pt:'累计热量', cycle:'300 s', change:false, dead:'', on:true}
   ]}
];
/* 上送规则引用级联：删除设备 / 测点时同步清理，与报警规则口径一致 */
function dropFwRulesOfDev(devId){
  let n = 0;
  fwTargets.forEach(t => {
    const before = (t.rules || []).length;
    t.rules = (t.rules || []).filter(r => {
      /* 报警事件规则按范围引用设备：只把该设备从范围里摘掉，不整条删除；
         范围里唯一的那台设备被删则规则失去意义，一起移除 */
      if(frKindOf(r) === 'alarm'){
        const devs = frAlarmDevs(r);
        if(devs.indexOf(devId) < 0) return true;
        const left = devs.filter(id => id !== devId);
        if(!left.length) return false;
        r.devSel = left;
        /* 指定测点依附于范围里的第一台设备，那台被删时测点范围一并清空 */
        if(frAlarmPts(r).length && devs[0] === devId) r.ptSel = [];
        return true;
      }
      return fwRuleDevId(r) !== devId;
    });
    n += before - t.rules.length;
  });
  return n;
}
function dropFwRulesOfPoint(devId, ptName){
  let n = 0;
  fwTargets.forEach(t => {
    const before = (t.rules || []).length;
    t.rules = (t.rules || []).filter(r => {
      /* 报警事件规则的测点范围里包含该测点：摘掉；摘空说明这条规则原本只盯这几个点，整条移除 */
      if(frKindOf(r) === 'alarm'){
        const pts = frAlarmPts(r);
        if(!pts.length || pts.indexOf(ptName) < 0 || frAlarmDevs(r)[0] !== devId) return true;
        const left = pts.filter(x => x !== ptName);
        if(!left.length) return false;
        r.ptSel = left;
        return true;
      }
      return !(fwRuleDevId(r) === devId && r.pt === ptName);
    });
    n += before - t.rules.length;
  });
  return n;
}
function renameFwRulesPoint(devId, oldName, newName){
  let n = 0;
  fwTargets.forEach(t => (t.rules || []).forEach(r => {
    if(frKindOf(r) === 'alarm'){
      const pts = frAlarmPts(r);
      if(frAlarmDevs(r)[0] === devId && pts.indexOf(oldName) >= 0){
        r.ptSel = pts.map(x => (x === oldName ? newName : x));
        n++;
      }
      return;
    }
    if(fwRuleDevId(r) === devId && r.pt === oldName){ r.pt = newName; n++; }
  }));
  return n;
}
/* 某测点被几条上送规则引用：改成只写 / 删除测点前提示影响面 */
function countFwRulesOfPoint(devId, ptName){
  let n = 0;
  fwTargets.forEach(t => (t.rules || []).forEach(r => {
    if(frKindOf(r) === 'alarm'){
      if(frAlarmDevs(r)[0] === devId && frAlarmPts(r).indexOf(ptName) >= 0) n++;
      return;
    }
    if(fwRuleDevId(r) === devId && r.pt === ptName) n++;
  }));
  return n;
}
let fwCur = 0;
/* 正在编辑的规则下标：-1 表示新增，>=0 表示原位编辑某条规则 */
let fwEditRule = -1;
/* 当前正在编辑哪套协议参数：切换协议时先落盘旧的那套，再换组 */
let fwProtoNow = 'MQTT';
/* 端口是否被用户手改过：未手改时，切换传输加密可按 1883 ↔ 8883 自动跟随；手改后不再覆盖 */
let fwPortTouched = false;
const hostOk = v => /^\d{1,5}$/.test(v) && Number(v) > 0 && Number(v) <= 65535;
/* 主机地址：IPv4 或域名。纯点分数字必须过 IPv4 校验，避免 300.1.1.1 这类"像 IP"的值被放过 */
function isFwHostText(v){
  if(/^\d+(\.\d+){3}$/.test(v)) return typeof isIpv4Text === 'function' ? isIpv4Text(v) : true;
  return /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(v);
}
/* 连通测试的模拟往返时延：同一 host:port 每次得到同样的值，避免演示时数值乱跳。
   静态原型不发包，真实连通性必须由网关后端探测后返回。 */
function fwPingLatency(host, port){
  const s = String(host || '') + ':' + String(port || '');
  let h = 0;
  for(let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 100000;
  return 8 + (h % 73);
}
let fwPingSeq = 0;
/* 北向发送参数：表单 → 模型对象（只读取，校验通过后才写回） */
function readFwSend(){
  const out = {};
  FW_SEND_FIELDS.forEach(f => { out[f.key] = $('#' + f.id).value.trim(); });
  /* 测点上送节奏是目标级参数：规则只选测点，不再逐条配周期 / 变化 / 死区 */
  const ptChange = $('#fwPtChange').value;
  out.ptCycle = ($('#fwPtCycle').value || '').trim();
  out.ptChange = ptChange;
  /* 触发方式只在变化上报开启时有意义：选「否」时归一为默认「周期聚合」，避免带着不生效的配置 */
  out.ptTrig = ptChange === '是' ? ($('#fwPtTrig') ? $('#fwPtTrig').value : '周期聚合') : '周期聚合';
  /* 死区 / 保底周期只在变化上报开启时有意义：选「否」时一律存空，避免带着不生效的配置 */
  out.ptDead = ptChange === '是' ? ($('#fwPtDead').value || '').trim() : '';
  out.ptFallback = ptChange === '是' ? ($('#fwPtFallback').value || '').trim() : '';
  return out;
}
/* 变化上报联动：死区与无变化保底周期只在「变化上报 = 是」时需要；选「否」时禁用并说明原因，
   同时提示当前保底设置对「长时间静默可能被平台判离线」的影响 */
function syncFwDead(){
  const ch = $('#fwPtChange'), dead = $('#fwPtDead'), fb = $('#fwPtFallback');
  if(!ch) return;
  const on = ch.value === '是';
  const trigEl = $('#fwPtTrig'), trig = trigEl ? trigEl.value : '周期聚合';
  const immediate = on && trig === '变化立即上报';
  /* 触发方式开关：变化上报=否时按周期全量上送，触发方式不起作用，禁用并提示 */
  if(trigEl){
    trigEl.disabled = !on;
    trigEl.title = on ? '' : '变化上报为「否」时按周期全量上送，触发方式不生效';
  }
  const trigHint = $('#fwPtTrigHint');
  if(trigHint){
    trigHint.textContent = !on ? '变化上报为「否」时按周期全量上送，触发方式不生效'
      : immediate ? '变化即刻发一条报文，不受批量周期限频；建议配死区抑制抖动'
      : '周期内变化攒到点合成一条报文，频率上限 1 / 周期';
    trigHint.classList.toggle('warn', !on);
  }
  /* 批量周期在「变化立即上报」下不再限制变化报文，只作兜底与产生速率估算基准 */
  const cycHint = $('#fwPtCycleLabelHint');
  if(cycHint) cycHint.textContent = immediate ? '变化立即上报时不限制变化报文频率' : '到点把这段时间的测点值合成一个报文';
  /* 作用域说明条跟随当前模式，避免静态文案与新选项冲突 */
  const scope = $('#fwScopeHint'), cycle = ($('#fwPtCycle') || {}).value || '5';
  if(scope){
    const core = !on
      ? `本组只管<strong>数据点报文</strong>：每 ${escHtml(cycle)} s 全量上送一次，不走变化触发。`
      : immediate
        ? `本组只管<strong>数据点报文</strong>：数值变化（超死区）即刻发一条，不等批量周期；没变化按保底补发一次。`
        : `本组只管<strong>数据点报文</strong>：每 ${escHtml(cycle)} s 检查一次，周期内变化（超死区）到点合成一条；没变化按保底补发一次。`;
    scope.innerHTML = core + '<strong>报警事件不走这里</strong>——出现即发，不受这里的周期 / 变化上报 / 死区 / 保底影响。';
  }
  if(dead){
    dead.disabled = !on;
    dead.placeholder = on ? '如 0.02，留空表示不配死区' : '变化上报为「否」时不生效';
    dead.title = on ? '' : '变化上报为「否」时按周期全量上送，死区不生效';
  }
  if(fb){
    fb.disabled = !on;
    fb.placeholder = on ? '如 300，留空 = 无保底' : '变化上报为「否」时不生效';
    fb.title = on ? '' : '变化上报为「否」时按周期全量上送，不需要保底周期';
  }
  const hint = $('#fwPtFallbackHint');
  if(hint){
    const v = fb ? fb.value.trim() : '';
    let txt = '', warn = false;
    if(!on){
      txt = '当前：变化上报为「否」，按周期全量上送，不走保底';
    }else if(!v){
      txt = '当前：变化上报为「是」且未设保底，数值无变化时不发报文，长期静默可能被平台判离线';
      warn = true;
    }else if(!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 86400){
      txt = '保底周期需为 1 ~ 86400 之间的整数秒，保存时会被拦截';
      warn = true;
    }else if(!immediate && Number(v) < Number(($('#fwPtCycle') || {}).value || 0)){
      txt = '周期聚合模式下，保底周期不能小于批量上送周期，保存时会被拦截';
      warn = true;
    }else{
      txt = immediate
        ? `当前：变化即刻上报；无变化时每 ${v} s 也补发一次当前值（latest=true）`
        : `当前：每 ${v} s 至少补发一次当前值（无变化也发，latest=true）`;
    }
    hint.textContent = txt;
    hint.classList.toggle('warn', warn);
  }
}
/* 布尔项统一为开关：隐藏域沿用原下拉的 value 口径，校验 / 脏检查 / 预览逻辑无需改口径；
   开关的 aria-checked 与右侧文字由隐藏域值反推，保证以代码改值（回填 / 导入 / 重置）后也同步 */
function syncFwSwitches(){
  [['fwPtChange', 'fwPtChangeSw', 'fwPtChangeTxt', '是', '否'],
   ['fwMqttResume', 'fwMqttResumeSw', 'fwMqttResumeTxt', '启用', '停用'],
   ['fwMqttClean', 'fwMqttCleanSw', 'fwMqttCleanTxt', '启用', '停用'],
   ['fwHookRetry', 'fwHookRetrySw', 'fwHookRetryTxt', '重试', '不重试']].forEach(([inputId, btnId, txtId, onVal, offVal]) => {
    const inp = $('#' + inputId), btn = $('#' + btnId), txt = $('#' + txtId);
    if(!inp || !btn) return;
    const on = inp.value === onVal;
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    if(txt) txt.textContent = on ? onVal : offVal;
  });
}
/* 发送参数的最坏耗时估算：首发 1 次 + 重试 N 次，每次都要等满超时再加一次重试间隔。
   只做提示不写模型；填写无效或超上限时仍由保存校验拦截 */
function updateFwSendEst(){
  const el = $('#fwSendEst'); if(!el) return;
  const tEl = $('#fwSendTimeout'), rEl = $('#fwSendRetry'), gEl = $('#fwSendRetryGap');
  if(!tEl || !rEl || !gEl) return;
  const tv = tEl.value.trim(), rv = rEl.value.trim(), gv = gEl.value.trim();
  if(!/^\d+$/.test(tv) || !/^\d+$/.test(rv) || !/^\d+$/.test(gv) || Number(tv) < 1){
    el.textContent = '最坏耗时：填好发送超时、重试次数与重试间隔后自动估算';
    el.classList.remove('warn');
    return;
  }
  const timeout = Number(tv), retry = Number(rv), gap = Number(gv);
  const worst = timeout * (retry + 1) + gap * retry;
  const sec = worst >= 1000 ? `${Number((worst / 1000).toFixed(2))} s` : `${worst} ms`;
  el.textContent = retry === 0
    ? `最坏约 ${sec}（首发 1 次，不重试）`
    : `最坏约 ${sec}（首发 1 次 + 重试 ${retry} 次：超时 ${timeout} ms × ${retry + 1} + 间隔 ${gap} ms × ${retry}）`;
  const over = timeout > 60000 || retry > 10;
  el.classList.toggle('warn', over);
  if(over) el.textContent += ' · 超上限，保存会被拦截（超时 ≤ 60000 ms，重试 ≤ 10 次）';
}
/* 补传自检：按当前目标的启用数据点规则与上送周期估算产生速率，
   与缓存上限 / 补传速率对比给出可读结论，并可一键把补传速率调到建议值 */
function fwResumeCalc(){
  const max = Number(($('#fwMqttResumeMax') || {}).value || '');
  const rate = Number(($('#fwMqttResumeRate') || {}).value || '');
  const cycle = Number(($('#fwPtCycle') || {}).value || '');
  const changeOn = ($('#fwPtChange') || {}).value === '是';
  const trig = ($('#fwPtTrig') || {}).value === '变化立即上报' ? '变化立即上报' : '周期聚合';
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
  const on = ($('#fwMqttResume') || {}).value === '启用';
  const c = fwResumeCalc();
  const box = $('#fwResumeCheck');
  if(!on){
    txt.textContent = '断点续传停用：断线期间数据不缓存、不补传，无需设置缓存与补传速率。';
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
      + (c.trig === '变化立即上报'
          ? '（变化立即上报：这是每周期都变的理论上限，实际取决于变化频率，通常更低）'
          : (c.changeOn ? '（变化聚合上报，实际通常低于该值）' : '')));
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
  FW_SEND_FIELDS.forEach(f => { const el = $('#' + f.id); if(el) el.value = s[f.key]; });
  const c = $('#fwPtCycle'), ch = $('#fwPtChange'), tr = $('#fwPtTrig'), d = $('#fwPtDead'), fb = $('#fwPtFallback');
  if(c) c.value = s.ptCycle;
  if(ch) ch.value = s.ptChange;
  if(tr) tr.value = s.ptTrig || '周期聚合';
  if(d) d.value = s.ptDead;
  if(fb) fb.value = s.ptFallback || '';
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
    port: $('#fwPort').value.trim(), proto: proto, send: readFwSend(), vals: vals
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
  FW_SEND_FIELDS.forEach(f => { send[f.key] = String(s[f.key] == null ? '' : s[f.key]).trim(); });
  send.ptCycle = String(s.ptCycle == null ? '' : s.ptCycle).trim();
  send.ptChange = s.ptChange;
  send.ptTrig = String(s.ptTrig == null ? '' : s.ptTrig).trim();
  send.ptDead = String(s.ptDead == null ? '' : s.ptDead).trim();
  send.ptFallback = String(s.ptFallback == null ? '' : s.ptFallback).trim();
  return {name:String(t.name || '').trim(), host:String(t.host || '').trim(),
    port:String(t.port == null ? '' : t.port).trim(), proto:proto, send:send, vals:vals};
}
/* 校验一份待校验值；返回里带 field（出错的 DOM id），保存 / 启停 / 检查表单定位都用它。
   同名目标会在卡片、规则归属里无法区分，保存前直接拦掉。 */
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
  if(!isFwHostText(host)) return {ok:false, msg:'主机地址需为 IPv4 或域名，如 192.168.1.200', field:'fwHost'};
  if(!hostOk(port)) return {ok:false, msg:'端口号必须是 1-65535 的数字', field:'fwPort'};
  const send = f.send || {};
  const sv = key => String(send[key] == null ? '' : send[key]).trim();
  if(!/^\d+$/.test(sv('timeout')) || Number(sv('timeout')) < 1 || Number(sv('timeout')) > 60000)
    return {ok:false, msg:'北向发送超时必须是 1 ~ 60000 之间的整数毫秒', field:'fwSendTimeout'};
  if(!/^\d+$/.test(sv('retry')) || Number(sv('retry')) > 10)
    return {ok:false, msg:'北向重试次数必须是 0 ~ 10 之间的整数', field:'fwSendRetry'};
  if(!/^\d+$/.test(sv('retryGap')))
    return {ok:false, msg:'北向重试间隔必须是非负整数毫秒', field:'fwSendRetryGap'};
  if(!/^\d+$/.test(sv('maxPts')) || Number(sv('maxPts')) < 1 || Number(sv('maxPts')) > 1000)
    return {ok:false, msg:'单报文最大测点数必须是 1 ~ 1000 之间的整数', field:'fwSendMaxPts'};
  if(!/^\d+$/.test(sv('maxBytes')) || Number(sv('maxBytes')) < 256 || Number(sv('maxBytes')) > 1048576)
    return {ok:false, msg:'单报文最大字节数必须是 256 ~ 1048576 之间的整数', field:'fwSendMaxBytes'};
  if(!/^\d+$/.test(sv('ptCycle')) || Number(sv('ptCycle')) < 1 || Number(sv('ptCycle')) > 86400)
    return {ok:false, msg:'测点上送周期必须是 1 ~ 86400 之间的整数秒', field:'fwPtCycle'};
  if(sv('ptTrig') !== '周期聚合' && sv('ptTrig') !== '变化立即上报')
    return {ok:false, msg:'变化触发方式仅支持「周期聚合 / 变化立即上报」', field:'fwPtTrig'};
  if(sv('ptDead') && !/^-?\d+(\.\d+)?$/.test(sv('ptDead')))
    return {ok:false, msg:'死区必须是一个数字，留空表示不配死区', field:'fwPtDead'};
  if(sv('ptFallback')){
    if(!/^\d+$/.test(sv('ptFallback')) || Number(sv('ptFallback')) < 1 || Number(sv('ptFallback')) > 86400)
      return {ok:false, msg:'无变化保底上送周期必须是 1 ~ 86400 之间的整数秒，留空表示不设', field:'fwPtFallback'};
    /* 「周期聚合」下保底是批量周期的心跳下限，不能比周期还密；「变化立即上报」下周期不是聚合窗口，不再约束保底 */
    if(sv('ptTrig') !== '变化立即上报' && Number(sv('ptFallback')) < Number(sv('ptCycle')))
      return {ok:false, msg:`周期聚合模式下，无变化保底上送周期不能小于批量上送周期（${sv('ptCycle')} s）`, field:'fwPtFallback'};
  }
  const proto = FW_PROTO_GROUPS[f.proto] ? f.proto : 'MQTT';
  const g = FW_PROTO_GROUPS[proto];
  const vals = {};
  g.keys.forEach(k => { vals[k] = String(f.vals && f.vals[k] != null ? f.vals[k] : '').trim(); });
  const fid = key => {
    const i = g.keys.indexOf(key);
    return i >= 0 ? g.fields[i] : '';
  };
  if(proto === 'MQTT' && !vals.topic)
    return {ok:false, msg:'MQTT 的发布主题 (Topic) 不能为空', field:fid('topic')};
  /* 发布主题不能带空格与通配符（发布不支持 # / +），且只用 ASCII：中文在部分 Broker / 平台侧会乱码或被拒收 */
  if(proto === 'MQTT' && vals.topic && /\s/.test(vals.topic))
    return {ok:false, msg:'发布主题不能包含空格', field:fid('topic')};
  if(proto === 'MQTT' && vals.topic && /[^\x00-\x7F]/.test(vals.topic))
    return {ok:false, msg:'发布主题只能用英文、数字和符号，不能包含中文', field:fid('topic')};
  if(proto === 'MQTT' && vals.topic && /[#+]/.test(vals.topic))
    return {ok:false, msg:'发布主题不能包含 # 或 +（发布主题不支持通配符）', field:fid('topic')};
  if(proto === 'MQTT' && !/^\d+$/.test(vals.keep))
    return {ok:false, msg:'MQTT 的心跳周期必须是整数秒', field:fid('keep')};
  if(proto === 'MQTT' && (!/^\d+$/.test(vals.reconnect) || Number(vals.reconnect) < 1 || Number(vals.reconnect) > 3600))
    return {ok:false, msg:'MQTT 的重连间隔必须是 1 ~ 3600 之间的整数秒', field:fid('reconnect')};
  /* 认证方式与传输加密解耦：选「用户名 / 密码」时两项都不能空；双向 TLS 需客户端证书与私钥 */
  if(proto === 'MQTT' && vals.auth === '用户名 / 密码'){
    if(!vals.user)
      return {ok:false, msg:'用户名 / 密码认证需填写用户名', field:fid('user')};
    if(!vals.pass)
      return {ok:false, msg:'用户名 / 密码认证需填写密码', field:fid('pass')};
  }
  if(proto === 'MQTT' && vals.tls === 'TLS 双向'){
    if(!vals.clientCert)
      return {ok:false, msg:'TLS 双向加密需填写客户端证书路径', field:fid('clientCert')};
    if(!vals.clientKey)
      return {ok:false, msg:'TLS 双向加密需填写客户端私钥路径', field:fid('clientKey')};
  }
  /* 遗嘱消息：主题必传才启用；主题不能含中文 / 空格 / 通配符，内容只在填了主题时才有意义 */
  if(proto === 'MQTT' && vals.will){
    if(/[^\x00-\x7F]/.test(vals.will))
      return {ok:false, msg:'遗嘱主题只能用英文、数字和符号，不能包含中文', field:fid('will')};
    if(/\s/.test(vals.will))
      return {ok:false, msg:'遗嘱主题不能包含空格', field:fid('will')};
    if(/[#+]/.test(vals.will))
      return {ok:false, msg:'遗嘱主题不能包含 # 或 +（发布主题不支持通配符）', field:fid('will')};
  }
  if(proto === 'MQTT' && vals.willPayload && !vals.will)
    return {ok:false, msg:'填写了遗嘱内容时，需同时填写遗嘱主题', field:fid('will')};
  /* 报警主题选填：留空走默认 /gateway/{gwId}/alarm；通配符只用于订阅，发布主题不能带 */
  if(proto === 'MQTT' && vals.alarmTopic){
    if(/\s/.test(vals.alarmTopic))
      return {ok:false, msg:'报警主题不能包含空格', field:fid('alarmTopic')};
    if(/[^\x00-\x7F]/.test(vals.alarmTopic))
      return {ok:false, msg:'报警主题只能用英文、数字和符号，不能包含中文', field:fid('alarmTopic')};
    if(/[#+]/.test(vals.alarmTopic))
      return {ok:false, msg:'报警主题不能包含 # 或 +（发布主题不支持通配符）', field:fid('alarmTopic')};
  }
  /* 断点续传：启用时缓存上限与补传速率才参与校验；停用时字段置灰但数值保留 */
  if(proto === 'MQTT' && vals.resume === '启用'){
    if(!/^\d+$/.test(vals.resumeMax) || Number(vals.resumeMax) < 1 || Number(vals.resumeMax) > 1000000)
      return {ok:false, msg:'缓存上限必须是 1 ~ 1000000 之间的整数条', field:fid('resumeMax')};
    if(!/^\d+$/.test(vals.resumeRate) || Number(vals.resumeRate) < 1 || Number(vals.resumeRate) > 10000)
      return {ok:false, msg:'补传速率必须是 1 ~ 10000 之间的整数条 / 秒', field:fid('resumeRate')};
    /* 补传主题留空表示不分主题（与实时同主题，靠 latest 区分）；填了就不能带空格和发布通配符 */
    if(vals.resumeTopic && /\s/.test(vals.resumeTopic))
      return {ok:false, msg:'补传主题不能包含空格', field:fid('resumeTopic')};
    if(vals.resumeTopic && /[^\x00-\x7F]/.test(vals.resumeTopic))
      return {ok:false, msg:'补传主题只能用英文、数字和符号，不能包含中文', field:fid('resumeTopic')};
    if(vals.resumeTopic && /[#+]/.test(vals.resumeTopic))
      return {ok:false, msg:'补传主题不能包含 # 或 +（发布主题不支持通配符）', field:fid('resumeTopic')};
  }
  if(proto === 'Webhook' && !/^\//.test(vals.path))
    return {ok:false, msg:'Webhook 的回调路径需以 / 开头', field:fid('path')};
  if(proto === 'Webhook' && ['POST', 'PUT'].indexOf(vals.method) < 0)
    return {ok:false, msg:'Webhook 请求方法仅支持 POST / PUT（报文体固定为 JSON）', field:fid('method')};
  if(proto === 'Webhook' && ['application/json', 'text/plain'].indexOf(vals.ct) < 0)
    return {ok:false, msg:'Webhook Content-Type 仅支持 application/json 或 text/plain', field:fid('ct')};
  /* HTTPS 安全参数：显式选择校验方式（不再靠端口猜），按所选方式要求对应证书路径 */
  if(proto === 'Webhook' && vals.tls === 'HTTPS · 自定义 CA' && !vals.caCert)
    return {ok:false, msg:'自定义 CA 需填写 CA 证书路径（网关设备上的路径）', field:fid('caCert')};
  if(proto === 'Webhook' && vals.tls === 'HTTPS · 双向认证'){
    if(!vals.clientCert)
      return {ok:false, msg:'HTTPS 双向认证需填写客户端证书路径（网关设备上的路径）', field:fid('clientCert')};
    if(!vals.clientKey)
      return {ok:false, msg:'HTTPS 双向认证需填写客户端私钥路径（网关设备上的路径）', field:fid('clientKey')};
  }
  /* 成功判定：状态码 2xx / 200 + 可选响应体字段断言；失败重试显式记录 */
  if(proto === 'Webhook' && ['2xx', '200'].indexOf(vals.okCode) < 0)
    return {ok:false, msg:'期望状态码仅支持 2xx 或 200', field:fid('okCode')};
  if(proto === 'Webhook' && vals.okBody && !/^[A-Za-z_][A-Za-z0-9_.]*\s*==\s*\S+$/.test(vals.okBody))
    return {ok:false, msg:'响应体判定需写成「字段==值」，如 code==0；留空只看状态码', field:fid('okBody')};
  if(proto === 'Webhook' && vals.okRetry !== '重试' && vals.okRetry !== '不重试')
    return {ok:false, msg:'非成功重试选项仅支持「重试 / 不重试」', field:fid('okRetry')};
  if(proto === 'Webhook' && vals.alarmPath && !/^\//.test(vals.alarmPath))
    return {ok:false, msg:'Webhook 的报警回调路径需以 / 开头（留空表示与数据共用同一路径）', field:fid('alarmPath')};
  if(proto === 'Webhook' && vals.auth !== '匿名' && !vals.token)
    return {ok:false, msg: vals.auth === 'Basic' ? 'Basic 认证需填写「用户名:密码」' : 'Token 认证需填写 Token', field:fid('token')};
  if(proto === 'Webhook' && vals.auth === 'Basic' && vals.token.indexOf(':') <= 0)
    return {ok:false, msg:'Basic 认证的凭据格式为「用户名:密码」', field:fid('token')};
  return {ok:true, t, name, host, port, proto, vals, send};
}
function validateFwForm(){
  const t = fwTargets[fwCur];
  if(!t) return {ok:false, msg:'没有选中的目标', field:'fwName'};
  return fwCheckTarget(t, readFwForm(), fwCur);
}
/* 校验通过才落盘；silent=true 用于离开/重绘前的静默检查（失败不展示提示，模型保持干净），
   其余场景失败时在表单内定位错误字段，而不是只弹一条会消失的 toast */
function commitFwForm(silent){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
    if(!silent) toast('live 模式暂不支持保存北向配置（后端未提供目标/规则写接口）');
    return { ok:false, msg:'live 模式暂不支持保存北向配置' };
  }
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
  /* 数据格式可选字段随「保存」统一写回当前协议，勾选不再绕过保存即时落盘 */
  if(typeof fwJsonOptsFromDom === 'function') o.optFields = fwJsonOptsFromDom();
  /* 测点上送节奏是目标级参数：保存后同步到该目标下已有的数据点规则，
     规则页只负责选测点，避免两处各配一套周期（cycle 与表格口径一致，带 s 后缀） */
  (r.t.rules || []).forEach(x => {
    if(frKindOf(x) !== 'point') return;
    x.cycle = r.send.ptCycle + ' s';
    x.change = r.send.ptChange === '是';
    x.trig = r.send.ptTrig || '周期聚合';
    x.dead = r.send.ptDead;
    x.fallback = r.send.ptFallback || '';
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
  const tlsHint = $('#fwMqttTlsHint');
  if(tlsHint) tlsHint.textContent = tls === 'TLS 双向'
    ? '校验证书 + 客户端证书 / 私钥，默认端口 8883'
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
      : hookTls === 'HTTPS · 自定义 CA' ? '用指定 CA 证书校验服务器，默认端口 443'
      : hookTls === 'HTTPS · 双向认证' ? '客户端证书 + 私钥；CA 留空用系统 CA，默认端口 443'
      : hookTls === 'HTTPS · 跳过校验' ? '不校验证书，仅测试 / 内网自签环境使用，存在被中间人风险'
      : '明文 HTTP，默认端口 80；切换 HTTPS 且端口未手改时自动切到 443';
    hookTlsHint.classList.toggle('warn', hookTls === 'HTTPS · 跳过校验');
  }
  /* 断点续传停用时，缓存相关字段置灰（数值保留，重新启用即恢复） */
  const resumeOn = $('#fwMqttResume').value === '启用';
  ['fwMqttResumeStore', 'fwMqttResumeMax', 'fwMqttResumePolicy', 'fwMqttResumeRate', 'fwMqttResumeTopic'].forEach(id => {
    const el = $('#' + id); if(el) el.disabled = !resumeOn;
  });
  const resumeHint = $('#fwMqttResumeHint');
  if(resumeHint) resumeHint.textContent = resumeOn
    ? '断线期间数据先写缓存，恢复连接后按补传速率重发，补传报文 latest=false'
    : '断线期间的数据直接丢弃，不做补传；恢复后只发新采集值（latest=true）';
  syncFwSwitches();
  updateFwResumeCheck();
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
  const sentChanged = FW_SEND_FIELDS.some(f => String($('#' + f.id).value).trim() !== String(s[f.key] == null ? '' : s[f.key]));
  if(sentChanged) return true;
  if($('#fwPtCycle').value.trim() !== String(s.ptCycle == null ? '' : s.ptCycle)) return true;
  if($('#fwPtChange').value !== String(s.ptChange == null ? '否' : s.ptChange)) return true;
  /* 触发方式只在变化上报开启时参与比较：关闭时 DOM 里的旧值不算改动 */
  const trigDom = $('#fwPtChange').value === '是' && $('#fwPtTrig')
    ? $('#fwPtTrig').value : '周期聚合';
  if(trigDom !== String(s.ptTrig == null ? '周期聚合' : s.ptTrig)) return true;
  /* 死区 / 保底周期只在变化上报开启时参与比较：关闭时 DOM 里残留的旧值不算改动 */
  const deadDom = $('#fwPtChange').value === '是' ? $('#fwPtDead').value.trim() : '';
  if(deadDom !== String(s.ptDead == null ? '' : s.ptDead)) return true;
  const fbDom = $('#fwPtChange').value === '是' ? $('#fwPtFallback').value.trim() : '';
  if(fbDom !== String(s.ptFallback == null ? '' : s.ptFallback)) return true;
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
  return false;
}
/* 同步「未保存」标记：任何输入变化都重算一次，避免用户不知道改动还没落盘 */
function refreshFwDirty(){
  const d = fwFormDirty();
  const badge = $('#fwDirty');
  if(badge) badge.hidden = !d;
}
/* 离开北向配置页前的未保存确认：目标表单不静默自动保存，也不静默丢弃 */
function fwLeaveGuard(){
  if(fwFormDirty() && !confirm('当前上送目标有未保存的修改，离开后将丢失。确定继续？')) return false;
  if(fwRuleFormDirty() && !confirm('上送规则还有未保存的修改，离开后本次编辑将丢失，是否继续？')) return false;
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
  fillFwJsonOpts(t, proto);
  syncFwSwitches();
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
/* 规则抽屉：列表常驻，新增 / 编辑用右侧抽屉；头部的目标名与标题随当前目标和编辑态同步 */
let frDrawerReturn = null;
/* 规则草稿：在抽屉里点「修改」去改上送节奏时，抽屉收起但表单内容与编辑态保留，改完可返回继续 */
let frDraft = null;
function frDraftActive(){ return !!frDraft && frDraft.cur === fwCur && !$('#fwRuleForm').classList.contains('on'); }
function syncFrDraftBar(){
  /* 草稿只属于当前目标：目标被切走 / 删除后归属对不上即作废，避免切回旧目标时又冒出来 */
  if(frDraft && !fwTargets[frDraft.cur]) frDraft = null;
  else if(frDraft && frDraft.cur !== fwCur && !$('#fwRuleForm').classList.contains('on')) frDraft = null;
  const bar = $('#fwPolicyDraft');
  if(bar) bar.hidden = !frDraftActive();
}
function syncFrDrawerHead(){
  const t = fwTargets[fwCur];
  const targetEl = $('#frDrawerTarget');
  if(targetEl) targetEl.textContent = t ? t.name : '未选择目标';
  const titleEl = $('#frDrawerTitle');
  if(titleEl) titleEl.textContent = fwEditRule >= 0 ? '编辑上送规则' : '新增上送规则';
}
function openFrDrawer(){
  const active = document.activeElement;
  const panel = $('#fwRuleForm');
  if(active && active !== document.body && panel && !panel.contains(active)) frDrawerReturn = active;
  syncFrDrawerHead();
  syncFrOnToggle();
  /* 打开任一规则抽屉即接管当前草稿，避免返回条与新表单同时存在 */
  if(frDraft){ frDraft = null; }
  syncFrDraftBar();
  if(typeof setFwRuleFilterOpen === 'function') setFwRuleFilterOpen(false);
  if(panel){ panel.classList.add('on'); panel.setAttribute('aria-hidden', 'false'); }
  const mask = $('#frDrawerMask');
  if(mask) mask.hidden = false;
}
function closeFrDrawer(){
  const panel = $('#fwRuleForm');
  const wasOpen = !!panel && panel.classList.contains('on');
  if(panel){ panel.classList.remove('on'); panel.setAttribute('aria-hidden', 'true'); }
  const mask = $('#frDrawerMask');
  if(mask) mask.hidden = true;
  frDraft = null;
  syncFrDraftBar();
  if(wasOpen && frDrawerReturn && document.body.contains(frDrawerReturn)){
    const back = frDrawerReturn;
    frDrawerReturn = null;
    setTimeout(() => {
      if(back && !$('#fwRuleForm').classList.contains('on')) back.focus({preventScroll:true});
    }, 0);
  }else if(!wasOpen){
    frDrawerReturn = null;
  }
}
function renderForward(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){ renderForwardLive(); return; }
  const keepFocus = captureFwFocus();
  $('#fwHint').textContent = fwTargets.length + ' 个目标 · ' + fwTargets.filter(t => t.on).length + ' 启用';
  $('#fwTgts').innerHTML = fwTargets.map((t, i) => {
    /* 启用与连接是两件事：停用显示「未启用」；启用但运行时还没连上显示「待连接」 */
    const st = !t.on ? '未启用' : (t.state && t.state !== '未启用' ? t.state : '待连接');
    const stCls = st === '已连接' ? 'ok' : (st === '待连接' ? 'warn' : '');
    const addrText = (t.host ? t.host + ':' + t.port : '未配置地址') + ' · ' + fwSummary(t);
    return `
    <div class="fp-tgt ${i === fwCur ? 'sel' : ''}" data-i="${i}" tabindex="0" role="button" aria-pressed="${i === fwCur}">
      <div class="tg-top">
        <span class="tg-name" title="${escHtml(t.name)}">${escHtml(t.name)}</span>
        <span class="sp"></span>
        <span class="fp-sw ${t.on ? 'on' : ''}" data-sw="${i}" tabindex="0" role="switch" aria-checked="${!!t.on}"
          title="${t.on ? '停用' : '启用'}上送目标（启用不代表已连接，连接状态以网关运行时为准）"
          aria-label="${t.on ? '停用' : '启用'}上送目标「${escHtml(t.name)}」"><i></i></span>
        <button class="tg-del" type="button" data-del="${i}" title="删除该目标及其上送规则" aria-label="删除目标「${escHtml(t.name)}」"><svg class="icon"><use href="#i-trash"/></svg></button>
      </div>
      <div class="tg-addr" title="${escHtml(addrText)}">${escHtml(addrText)}</div>
      <div class="tg-foot" title="连接状态（由网关运行时上报）">
        <span class="tag tg-proto">${escHtml(t.proto)}</span>
        <span class="dot ${stCls}"></span>${escHtml(st)}
        <span>·</span><span>${(t.rules || []).length} 条规则</span>
      </div>
    </div>`;
  }).join('') || '<div class="fp-empty">暂无上送目标，点右上角「新建目标」创建</div>';
  $$('#fwTgts .fp-tgt').forEach(el => el.addEventListener('click', e => {
    if(e.target.closest('[data-sw]') || e.target.closest('[data-del]')) return;
    const next = +el.dataset.i;
    if(next === fwCur) return;
    /* 切换目标会重绘表单：有未保存修改先确认，不静默自动保存也不静默丢弃 */
    if(fwFormDirty() && !confirm('当前目标有未保存的修改，切换后本次修改将丢失，是否继续？')) return;
    /* 规则表单里未保存的改动同样会随切换丢失 */
    if(fwRuleFormDirty() && !confirm('上送规则还有未保存的修改，切换目标后本次编辑将丢失，是否继续？')) return;
    fwEditRule = -1;
    closeFrDrawer();
    fwCur = next;
    /* 换目标时清空规则筛选与页码，避免沿用上一个目标的筛选条件 */
    fwRulePage = 0; fwRuleDevFilter = ''; fwRuleDrvFilter = ''; fwRuleChFilter = ''; fwRuleQuery = ''; fwRuleKind = '';
    if($('#fwRuleSearch')) $('#fwRuleSearch').value = '';
    renderForward();
    fwRuleScrollTop();
  }));
  $$('#fwTgts [data-sw]').forEach(el => el.addEventListener('click', e => {
    e.stopPropagation();
    const idx = +el.dataset.sw;
    const t = fwTargets[idx];
    if(!t) return;
    const turningOn = !t.on;
    /* 开关会触发整页重绘：当前表单先静默校验；有未保存的错误就停在原地并定位，
       不带着看不见的错误继续操作，也不丢掉用户输入 */
  const curChk = commitFwForm(true);
    if(!curChk.ok && (fwFormDirty() || (turningOn && idx === fwCur))){
      showFwFormError(curChk.msg, curChk.field);
      return;
    }
    if(turningOn){
      /* 启用前必须有完整配置：当前目标用刚校验过的表单，其他目标从模型校验 */
      const chk = idx === fwCur ? curChk : fwCheckTarget(t, fwModelForm(t), idx);
      if(!chk.ok){
        if(idx === fwCur) showFwFormError(chk.msg, chk.field);
        else toast(`目标「${t.name}」配置不完整：${chk.msg}。请先补全后再启用`);
        return;
      }
    }
    t.on = turningOn;
    if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
    /* 启用只代表允许上送，不再冒充「已连接」；真正的连接状态由运行时上报 */
    t.state = turningOn ? '待连接' : '未启用';
    toast(`「${t.name}」已${turningOn ? '启用，等待连接' : '停用'}`);
    renderForward();
  }));
  /* 键盘：目标卡片 Enter / Space 切换，开关 Enter / Space 启停 */
  $$('#fwTgts .fp-tgt').forEach(el => el.addEventListener('keydown', e => {
    if(e.target !== el) return;                 /* 卡片内的删除 / 开关按钮自行处理键盘，不能被父卡片吞掉 */
    if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); el.click(); }
  }));
  $$('#fwTgts [data-sw]').forEach(el => el.addEventListener('keydown', e => {
    if(e.target !== el) return;
    if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); e.stopPropagation(); el.click(); }
  }));
  /* 卡片上的快捷删除：不切到「目标与参数」页签也能删（新建目标后想撤销最常踩的坑） */
  $$('#fwTgts [data-del]').forEach(el => el.addEventListener('click', e => {
    e.stopPropagation();
    fwDeleteTarget(+el.dataset.del);
  }));
  const cur = fwTargets[fwCur];
  setFwActionsEnabled(!!cur);
  /* 目标被删光：清空右侧表单与规则，避免残留上一个目标的内容 */
  if(!cur){
    $('#fwTgtName').textContent = '—';
    $('#fwName').value = ''; $('#fwHost').value = ''; $('#fwPort').value = '';
    fwPortTouched = false;
    FW_SEND_FIELDS.forEach(f => { const el = $('#' + f.id); if(el) el.value = FW_SEND_DEFAULT[f.key]; });
    if($('#fwPtTrig')) $('#fwPtTrig').value = FW_SEND_DEFAULT.ptTrig;
    syncFwDead();
    updateFwSendEst();
    $$('.fp-pgroup').forEach(el => el.classList.remove('on'));
    $('#fwProtoHint').textContent = '新建目标后可配置协议参数。';
    $('#fwRules').innerHTML = '<tr><td colspan="7" class="fp-empty">暂无上送规则</td></tr>';
    $('#fwRuleHint').textContent = '已启用 0 / 共 0';
    $('#fwTabN').textContent = '0';
    $('#fwRulePageInfo').textContent = '';
    $('#fwRulePrev').disabled = true;
    $('#fwRuleNext').disabled = true;
    closeFrDrawer();
    $('#fwTestBar').hidden = true;
    clearFwFormError();
    refreshFwDirty();
    syncFrDirty();
    restoreFwFocus(keepFocus);
    return;
  }
  fwProtoNow = cur.proto;
  $('#fwTgtName').textContent = cur.name;
  $('#fwName').value = cur.name;
  $('#fwProto').value = cur.proto;
  $('#fwHost').value = cur.host;
  $('#fwPort').value = cur.port;
  fwPortTouched = false;   /* 换目标 / 保存后重新装载：端口回到“未手改”态，TLS 可重新自动跟随 */
  fillFwSend(cur);
  fillFwProtoFields(cur, cur.proto);
  /* 只显示当前协议的参数组 */
  applyFwProto(cur.proto);
  /* MQTT 数据格式示例：跟着当前设备 / 测点与客户端 ID 一起刷新 */
  renderFwFmt();
  renderRuleRows();
  /* 换目标 / 保存后表单与模型一致：清掉未保存标记与上一次的测试结果 */
  $('#fwTestBar').hidden = true;
  clearFwFormError();
  refreshFwDirty();
  syncFrDirty();
  syncFrDraftBar();
  restoreFwFocus(keepFocus);
}
/* 规则表：设备筛选 + 搜索 + 分页。400 条规则时不必靠长滚动找点，
   只重绘表格本身，不重绘目标与参数表单，搜索/翻页不会丢未保存的编辑 */
const FW_RULE_PAGE = 50;
let fwRulePage = 0, fwRuleDevFilter = '', fwRuleDrvFilter = '', fwRuleChFilter = '', fwRuleQuery = '', fwRuleKind = '';
let fwRuleSearchTimer = 0;
/* 从报警配置页「去配置上送规则」带来的上下文：临时只看覆盖该报警的报警事件规则 */
let fwRuleCtx = null;
/* 规则类型页签与 fwRuleKind 同步；页签只改「看哪类规则」，不再用下拉框 */
function syncFwRuleKindTabs(){
  $$('#fwRuleKindTabs button').forEach(b => {
    const on = (b.dataset.kind || '') === fwRuleKind;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}
function fwRuleScrollTop(){
  const el = $('.fw-rule-scroll');
  if(el) el.scrollTop = 0;
}
/* 三个筛选下拉当前已渲染内容的指纹：不变就跳过重建（见 renderRuleRows） */
let fwRuleFilterSig = '';
/* 拓扑筛选：驱动 → 通道 → 设备 逐级收窄，选项只取当前规则里实际出现的对象 */
function fwRuleMeta(r){ return deviceMeta[fwRuleDevId(r)] || {}; }
function fwRuleChOf(r){ const m = fwRuleMeta(r); return m.chId || m.ch || ''; }
function renderRuleRows(){
  const cur = fwTargets[fwCur];
  const rules = (cur && cur.rules) || [];
  syncFwRuleKindTabs();
  /* 点表索引由 pointIndexFor() 按设备缓存，配置写入时失效；
     不再每敲一个字 / 每次翻页都遍历全部设备点位重建 Map */
  const ptOf = (devId, name) => {
    const m = pointIndexFor(devId);
    return (m && m.get(name)) || null;
  };
  /* 报警事件的设备范围全被删掉时同样算失效，避免「开着但发不出」仍计入生效 */
  const alarmAlive = r => {
    const devs = frAlarmDevs(r);
    return !devs.length || devs.some(id => !!deviceMeta[id]);
  };
  const drvIds = [], chIds = [], devIds = [];
  rules.forEach(r => {
    const d = fwRuleMeta(r).drv;
    if(d && drvIds.indexOf(d) < 0) drvIds.push(d);
  });
  if(fwRuleDrvFilter && drvIds.indexOf(fwRuleDrvFilter) < 0) fwRuleDrvFilter = '';
  rules.forEach(r => {
    const m = fwRuleMeta(r), c = fwRuleChOf(r);
    if(fwRuleDrvFilter && m.drv !== fwRuleDrvFilter) return;
    if(c && chIds.indexOf(c) < 0) chIds.push(c);
  });
  if(fwRuleChFilter && chIds.indexOf(fwRuleChFilter) < 0) fwRuleChFilter = '';
  rules.forEach(r => {
    const m = fwRuleMeta(r), id = fwRuleDevId(r);
    if(fwRuleDrvFilter && m.drv !== fwRuleDrvFilter) return;
    if(fwRuleChFilter && fwRuleChOf(r) !== fwRuleChFilter) return;
    if(id && devIds.indexOf(id) < 0) devIds.push(id);
  });
  if(fwRuleDevFilter && devIds.indexOf(fwRuleDevFilter) < 0) fwRuleDevFilter = '';
  /* 筛选下拉只在「可选对象及其显示名」变化时重建：否则每次筛选 / 重绘都重建 option，
     展开中的下拉会闪断、焦点与滚动位置也一起丢 */
  const fSig = drvIds.map(d => d + ':' + drvNameOf(d)).join('|') + '#'
    + chIds.map(c => c + ':' + (chNameOf(c) || c)).join('|') + '#'
    + devIds.map(id => {
      const m = deviceMeta[id] || {};
      return id + ':' + (m.name || '') + ':' + (m.devId || '');
    }).join('|');
  if(fSig !== fwRuleFilterSig){
    $('#fwRuleDrvFilter').innerHTML = '<option value="">全部驱动</option>' + drvIds.map(d =>
      `<option value="${escHtml(d)}">${escHtml(drvNameOf(d))}</option>`).join('');
    $('#fwRuleChFilter').innerHTML = '<option value="">全部通道</option>' + chIds.map(c =>
      `<option value="${escHtml(c)}">${escHtml(chNameOf(c) || c)}</option>`).join('');
    $('#fwRuleDevFilter').innerHTML = '<option value="">全部设备</option>' + devIds.map(id => {
      const m = deviceMeta[id] || {};
      return `<option value="${escHtml(id)}">${escHtml(m.name || id)}${m.devId ? ' · ' + escHtml(m.devId) : ''}</option>`;
    }).join('');
    fwRuleFilterSig = fSig;
  }
  $('#fwRuleDrvFilter').value = fwRuleDrvFilter;
  $('#fwRuleChFilter').value = fwRuleChFilter;
  $('#fwRuleDevFilter').value = fwRuleDevFilter;
  syncFwRuleFilterUI();
  const q = fwRuleQuery.trim().toLowerCase();
  const shown = rules.map((r, i) => ({r: r, i: i}))
    .filter(x => {
      /* 类型筛选优先：数据点与报警事件在表里混排，按类型收窄后其余列口径才一致 */
      if(fwRuleKind && frKindOf(x.r) !== fwRuleKind) return false;
      if(fwRuleCtx){
        if(frKindOf(x.r) !== 'alarm') return false;
        if(!frAlarmHit(x.r, fwRuleCtx.level, fwRuleCtx.dev, fwRuleCtx.pt)) return false;
      }
      /* 报警事件带设备 / 测点范围：拓扑筛选按范围内的设备匹配，
         范围为空（全部设备）时设备筛选视为命中，驱动 / 通道筛选无法判定则隐藏 */
      if(frKindOf(x.r) === 'alarm'){
        const devs = frAlarmDevs(x.r);
        if(fwRuleDevFilter && devs.length && devs.indexOf(fwRuleDevFilter) < 0) return false;
        if(fwRuleDrvFilter || fwRuleChFilter){
          if(!devs.length) return false;
          const anyHit = devs.some(id => {
            const dm = deviceMeta[id] || {};
            if(fwRuleDrvFilter && dm.drv !== fwRuleDrvFilter) return false;
            if(fwRuleChFilter && (dm.chId || dm.ch) !== fwRuleChFilter) return false;
            return true;
          });
          if(!anyHit) return false;
        }
        if(!q) return true;
        return ['报警事件', frAlarmDevText(x.r), frAlarmPtText(x.r), frLevelText(frLevelsOf(x.r)),
          x.r.clear ? '恢复事件' : '只发触发'].join(' ').toLowerCase().indexOf(q) >= 0;
      }
      const m = fwRuleMeta(x.r);
      if(fwRuleDrvFilter && m.drv !== fwRuleDrvFilter) return false;
      if(fwRuleChFilter && fwRuleChOf(x.r) !== fwRuleChFilter) return false;
      if(fwRuleDevFilter && fwRuleDevId(x.r) !== fwRuleDevFilter) return false;
      if(!q) return true;
      /* 搜索覆盖整条拓扑：测点名 / 测点 ID / 设备名 / 设备 ID / 通道 / 驱动 */
      const pt = ptOf(fwRuleDevId(x.r), x.r.pt) || {};
      return [x.r.pt, pt.pid || '', fwRuleDevName(x.r), m.devId || '', fwRuleDevId(x.r),
        drvNameOf(m.drv), (m.chId ? chNameOf(m.chId) : '') || m.ch || '']
        .join(' ').toLowerCase().indexOf(q) >= 0;
    });
  const pages = Math.max(1, Math.ceil(shown.length / FW_RULE_PAGE));
  if(fwRulePage > pages - 1) fwRulePage = pages - 1;
  if(fwRulePage < 0) fwRulePage = 0;
  const rows = shown.slice(fwRulePage * FW_RULE_PAGE, (fwRulePage + 1) * FW_RULE_PAGE);
  /* 设备显示名从 deviceMeta 反查（唯一来源），目标已删除时补「（已删除）」提示，不显示旧名造成误导。
     报警事件与数据点混排在同一张表：前两列给类型与对象，中间几列按类型给不同的条件口径 */
  $('#fwRules').innerHTML = rows.length ? rows.map(({r, i}) => {
    const isAlarm = frKindOf(r) === 'alarm';
    const devId = fwRuleDevId(r);
    const pt = isAlarm ? null : ptOf(devId, r.pt);
    const alive = isAlarm ? true : !!pt;
    /* 只写测点采集不到值：规则保留但标出来，避免以为「配了就一定会发数据」 */
    const wOnly = !isAlarm && alive && pt.perm === 'w';
    const m = fwRuleMeta(r);
    const objCell = isAlarm
      ? escHtml(frAlarmPtText(r)) + (alarmAlive(r) ? '' : ' <span class="tag rw" title="范围里的设备已被删除">失效</span>')
      : escHtml(r.pt) + (alive ? '' : ' <span class="tag rw" title="采集对象中已不存在">失效</span>')
        + (wOnly ? ' <span class="tag rw" title="该测点是只写权限，采集不到数据，不会上送">只写</span>' : '');
    /* 报警事件范围里设备的驱动 › 通道：同一驱动 / 通道才写具体值，跨多个时给「多个通道」 */
    let alarmRoute = '—';
    if(isAlarm){
      const ids = frAlarmDevs(r), seen = [];
      ids.forEach(id => {
        const dm = deviceMeta[id] || {};
        const k = drvNameOf(dm.drv) + ' › ' + ((dm.chId ? chNameOf(dm.chId) : '') || dm.ch || '—');
        if(seen.indexOf(k) < 0) seen.push(k);
      });
      if(seen.length === 1) alarmRoute = seen[0];
      else if(seen.length > 1) alarmRoute = '多个通道（' + seen.length + '）';
    }
    /* 周期 / 变化 / 死区已经统一在「目标与参数」里配置，表里合成一列，
       既避免三列重复，也把宽度让给对象与设备 */
    const policyCell = isAlarm
      ? '事件触发 · ' + escHtml(frLevelText(frLevelsOf(r))) + ' · ' + (r.clear ? '含恢复' : '只发触发')
      : escHtml(r.cycle) + ' · ' + (r.change
          ? (r.trig === '变化立即上报' ? '变化即报' : '变化聚合')
          : '固定周期') + ' · 死区 ' + escHtml(r.dead || '不配')
        + (r.change && r.fallback ? ' · 保底 ' + escHtml(r.fallback) + ' s' : '');
    return `<tr>
      <td><span class="tag${isAlarm ? ' w' : ''}">${FR_KINDS[frKindOf(r)]}</span></td>
      <td>${objCell}</td>
      <td>${isAlarm ? escHtml(alarmRoute) : escHtml(drvNameOf(m.drv)) + ' › ' + escHtml((m.chId ? chNameOf(m.chId) : '') || m.ch || '—')}</td>
      <td>${isAlarm ? escHtml(frAlarmDevText(r)) : escHtml(fwRuleDevName(r))}</td>
      <td class="fw-policy">${policyCell}</td>
      <td><span class="fp-sw ${r.on ? 'on' : ''}" data-rule="${i}" tabindex="0" role="switch" aria-checked="${!!r.on}" aria-label="${r.on ? '停用' : '启用'}上送规则「${escHtml(frRuleLabel(r))}」" title="${r.on ? '停用' : '启用'}上送规则"><i></i></span></td>
      <td><button class="fp-lnk" data-edit="${i}">编辑</button> <button class="fp-lnk" data-del="${i}">删除</button></td>
    </tr>`;
  }).join('') : '<tr><td colspan="7" class="fp-empty">' + (rules.length
      ? (fwRuleCtx ? '当前目标没有覆盖该报警的上送规则，可点上方「新增匹配规则」' : '没有匹配的规则，清空筛选条件试试')
      : '暂无上送规则，点右上角「新增规则」添加') + '</td></tr>';
  /* 开关 / 编辑 / 删除统一走 #fwRules 上的一次事件委托（见下方监听），
     此前每次重绘都要给 3×N 个元素各绑一个闭包，规则一多就是几百个监听 */
  /* 「生效」只算真正能发出事件的规则：数据点指向已删除测点、报警事件范围里的设备全被删，
     即使开着也不该计入；范围为空（全部设备）算生效 */
  const deadN = rules.filter(r => frKindOf(r) === 'alarm' ? !alarmAlive(r) : !ptOf(fwRuleDevId(r), r.pt)).length;
  const liveOn = rules.filter(r => r.on && (frKindOf(r) === 'alarm' ? alarmAlive(r) : !!ptOf(fwRuleDevId(r), r.pt))).length;
  /* 术语统一：「已启用 X / 共 Y」直接回答有多少条开着、总数多少；失效的另算 */
  $('#fwRuleHint').textContent = `已启用 ${liveOn} / 共 ${rules.length}`
    + (deadN ? ` · 失效 ${deadN}` : '');
  $('#fwTabN').textContent = rules.length;
  $('#fwRulePageInfo').textContent = shown.length
    ? `第 ${fwRulePage + 1} / ${pages} 页 · 共 ${shown.length} 条`
    : '0 条';
  $('#fwRulePrev').disabled = fwRulePage <= 0;
  $('#fwRuleNext').disabled = fwRulePage >= pages - 1;
  syncFwAlarmCtx();
}
/* 当前目标下覆盖某个报警上下文的报警事件上送规则（不含数据点规则） */
function fwAlarmCtxTargetRules(t, ctx){
  if(!t || !ctx) return [];
  return (t.rules || []).filter(r => frKindOf(r) === 'alarm'
    && frAlarmHit(r, ctx.level, ctx.dev, ctx.pt));
}
function fwAlarmCtxLabel(ctx){
  const devName = ctx.dev && deviceMeta[ctx.dev] ? deviceMeta[ctx.dev].name : (ctx.dev || '—');
  const where = ctx.cond === 'offline' ? devName + ' · 设备离线'
    : devName + (ctx.pt ? ' › ' + ctx.pt : '');
  return where + ' · ' + frLevelText([ctx.level]);
}
function syncFwAlarmCtx(){
  const bar = $('#fwAlarmCtx');
  if(!bar) return;
  if(!fwRuleCtx){ bar.hidden = true; return; }
  const ctx = fwRuleCtx, t = fwTargets[fwCur];
  let text = '来自报警规则「' + (ctx.name || '—') + '」：' + fwAlarmCtxLabel(ctx);
  if(!t){
    text += '。当前没有上送目标，请先新建一个目标。';
  }else{
    const matched = fwAlarmCtxTargetRules(t, ctx);
    const onN = matched.filter(r => r.on).length;
    if(!matched.length){
      text += '。目标「' + t.name + '」下没有覆盖它的报警事件上送规则，可点「新增匹配规则」。';
    }else{
      text += '。目标「' + t.name + '」有 ' + matched.length + ' 条报警事件规则覆盖它（' + onN + ' 条已启用）'
        + (t.on ? '' : '，但目标未启用');
    }
  }
  const txt = $('#fwAlarmCtxText');
  if(txt) txt.textContent = text;
  const add = $('#fwAlarmCtxNew');
  if(add) add.disabled = !t;
  bar.hidden = false;
}
function fwClearAlarmCtx(render){
  if(!fwRuleCtx) return;
  fwRuleCtx = null;
  if(render === false) return;
  syncFwAlarmCtx();
  renderRuleRows();
}
/* 从报警配置页跳转：选一个能承接当前报警的目标，并只看覆盖它的报警事件规则 */
function fwOpenAlarmRuleContext(ctx){
  fwRuleCtx = ctx || null;
  if(!ctx){
    switchFwTab('rules');
    return;
  }
  const cover = t => fwAlarmCtxTargetRules(t, ctx).length > 0;
  const anyAlarm = t => (t.rules || []).some(r => frKindOf(r) === 'alarm');
  const curT = fwTargets[fwCur];
  let idx = -1;
  if(curT && curT.on && cover(curT)) idx = fwCur;
  if(idx < 0) idx = fwTargets.findIndex(t => t.on && cover(t));
  if(idx < 0) idx = fwTargets.findIndex(t => t.on && anyAlarm(t));
  if(idx < 0) idx = fwTargets.findIndex(t => cover(t));
  if(idx < 0) idx = fwTargets.findIndex(t => t.on);
  if(idx < 0) idx = fwTargets.findIndex(t => anyAlarm(t));
  if(idx < 0 && fwTargets.length) idx = 0;
  const canSwitch = !fwFormDirty() && !fwRuleFormDirty();
  if(canSwitch){
    if(idx >= 0 && idx !== fwCur) fwCur = idx;
    if($('#fwRuleForm').classList.contains('on')){
      fwEditRule = -1;
      closeFrDrawer();
      syncFrDirty();
    }
  }
  fwRulePage = 0; fwRuleDevFilter = ''; fwRuleDrvFilter = ''; fwRuleChFilter = ''; fwRuleQuery = ''; fwRuleKind = 'alarm';
  if($('#fwRuleSearch')) $('#fwRuleSearch').value = '';
  renderForward();
  switchFwTab('rules');
  fwRuleScrollTop();
}
/* 根据来源上下文打开一条报警事件上送规则草稿（设备 / 测点 / 级别预填） */
function fwNewAlarmRuleFromCtx(){
  if(!fwRuleCtx) return;
  if(!fwTargets[fwCur]){ toast('请先新建上送目标'); return; }
  if(fwRuleFormDirty()){
    if(!confirm('上送规则表单有未保存的修改，生成匹配规则将丢失，是否继续？')) return;
    fwEditRule = -1;
    closeFrDrawer();
    syncFrDirty();
  }
  if(!commitFwForm().ok) return;
  $('#fwRuleAdd').click();
  if(!$('#fwRuleForm').classList.contains('on')) return;
  const ctx = fwRuleCtx;
  $('#frKind').value = 'alarm';
  fillFrAlarmOpts({levels:[ctx.level], clear:false});
  const hasDev = !!ctx.dev && !!deviceMeta[ctx.dev];
  frDevSel = hasDev ? [ctx.dev] : [];
  const pick = hasDev && !!ctx.pt;
  Array.from($$('input[name="frScope"]')).forEach(x => { x.checked = x.value === (pick ? 'pick' : 'all'); });
  frDevDrv = ''; frDevCh = '';
  if($('#frDevSearch')) $('#frDevSearch').value = '';
  renderFrDevChips();
  if(pick){
    $('#frDev').value = ctx.dev;
    fillRulePoints();
    const list = devicePoints[ctx.dev] || [];
    const pi = list.findIndex(p => p.name === ctx.pt);
    Array.from($$('#frPts input[type="checkbox"]')).forEach(cb => { cb.checked = (+cb.dataset.i === pi); });
    updateFrPtCount();
  }
  syncFrKind();
  updateFrEstimate();
  syncFrDirty();
}
const fwAlarmCtxNewEl = $('#fwAlarmCtxNew');
if(fwAlarmCtxNewEl) fwAlarmCtxNewEl.addEventListener('click', fwNewAlarmRuleFromCtx);
const fwAlarmCtxClearEl = $('#fwAlarmCtxClear');
if(fwAlarmCtxClearEl) fwAlarmCtxClearEl.addEventListener('click', () => fwClearAlarmCtx());
/* 规则表事件：一次委托覆盖开关 / 编辑 / 删除，重绘多少次都只挂一个监听 */
$('#fwRules').addEventListener('click', e => {
  const rules = (fwTargets[fwCur] && fwTargets[fwCur].rules) || [];
  const sw = e.target.closest('[data-rule]');
  if(sw){
    /* 规则开关同样会重绘页面：先校验落盘 */
    if(!commitFwForm().ok) return;
    const r = rules[+sw.dataset.rule]; if(!r) return;
    r.on = !r.on;
    if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
    toast(`规则「${frRuleLabel(r)}」已${r.on ? '启用' : '停用'}`);
    renderForward();
    return;
  }
  const ed = e.target.closest('[data-edit]');
  if(ed){
    const i = +ed.dataset.edit;
    if(rules[i]) openRuleEditor(rules[i], i);
    return;
  }
  const del = e.target.closest('[data-del]');
  if(!del) return;
  const i = +del.dataset.del, r = rules[i];
  if(!r) return;
  if(!commitFwForm().ok) return;
  /* 与测点 / 设备 / 通道删除同一口径：先确认，避免连点误删 */
  if(!confirm(`确定删除上送规则「${frRuleLabel(r)}」？`
    + (fwRuleFormDirty() ? ' 规则表单里未保存的修改也会被丢弃。' : ''))) return;
  fwEditRule = -1;
  closeFrDrawer();
  rules.splice(i, 1);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  renderForward();
  toast(`上送规则「${frRuleLabel(r)}」已删除`);
});
/* 规则表开关的键盘操作：让 role=switch 的 tabindex=0 元素可以 Enter / Space 切换 */
$('#fwRules').addEventListener('keydown', e => {
  const sw = e.target.closest('[data-rule]');
  if(!sw) return;
  if(e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  sw.click();
});
/* ---------- 新增上送规则：真正往当前目标的规则表里加一条 ---------- */
/* 规则里的测点取自「工作台」的真实测点表（deviceMeta / devicePoints），与采集配置同源 */
function fillRuleForm(){
  const devSel = $('#frDev');
  const devs = Object.keys(deviceMeta);
  devSel.innerHTML = devs.map(id => '<option value="' + escHtml(id) + '">' + escHtml(deviceMeta[id].name) + '</option>').join('');
  if(!devSel.value && devs.length) devSel.value = devs[0];
  fillRulePoints();
}
function fillRulePoints(){
  const devId = $('#frDev').value;
  const pts = devicePoints[devId] || [];
  /* 只写测点没有可读数据：列出来但置灰不可勾；其余测点可多选，一次建多条规则 */
  $('#frPts').innerHTML = pts.length
    ? pts.map((p, i) => `<label class="fr-pt${p.perm === 'w' ? ' off' : ''}" title="${escHtml(p.name)}"><input type="checkbox" data-i="${i}"${p.perm === 'w' ? ' disabled' : ''}><span>${escHtml(p.name)}</span>${p.perm === 'w' ? '<em>只写</em>' : ''}</label>`).join('')
    : '<div class="fp-empty">该设备暂无测点</div>';
  $('#frPtAll').checked = false;
  updateFrPtCount();
}
function updateFrPtCount(){
  const all = Array.from($$('#frPts input[type="checkbox"]'));
  const usable = all.filter(cb => !cb.disabled);
  const n = usable.filter(cb => cb.checked).length;
  $('#frPtCount').textContent = usable.length ? `已选 ${n} / ${usable.length}` : '该设备没有可读测点';
  /* 全选框跟随实际勾选：勾一半时显示横线态，避免「全选」看着没勾却已经选了几条 */
  const allBox = $('#frPtAll');
  if(allBox){
    allBox.checked = usable.length > 0 && n === usable.length;
    allBox.indeterminate = n > 0 && n < usable.length;
  }
  updateFrEstimate();
}
$('#frPtAll').addEventListener('change', () => {
  const on = $('#frPtAll').checked;
  Array.from($$('#frPts input[type="checkbox"]')).forEach(cb => { if(!cb.disabled) cb.checked = on; });
  updateFrPtCount();
});
/* 测点区也配一个「清空」：设备区有、这里没有时，取消勾选只能一个个点 */
$('#frPtNone').addEventListener('click', () => {
  Array.from($$('#frPts input[type="checkbox"]')).forEach(cb => { if(!cb.disabled) cb.checked = false; });
  updateFrPtCount();
});
$('#frPts').addEventListener('change', updateFrPtCount);

/* ---------- 设备多选：一台网关几十台设备，靠搜索 + 全选勾选，不再逐个进下拉找 ---------- */
let frDevSel = [], frDevDrv = '', frDevCh = '';
/* 表单指纹快照：打开表单 / 应用成功后记录，用来判断「应用」是否有真正可落地的改动 */
let frFormSnap = null;
function frFormSig(){
  const pts = Array.from($$('#frPts input[type="checkbox"]')).filter(cb => cb.checked)
    .map(cb => cb.dataset.i).join(',');
  return JSON.stringify({
    edit: fwEditRule,
    kind: $('#frKind').value,
    levels: frLevelsFromDom().join(','),
    clear: $('#frClear').value,
    scope: frScopeNow(),
    devs: frDevSel.slice().sort(),
    dev: $('#frDev').value,
    pts: pts,
    on: $('#frOn').value
  });
}
/* 规则表单是否有未保存修改：切换目标 / 新建规则 / 编辑其他规则 / 离开页面都先查这一处。
   去改上送节奏时保留下来的草稿同样算未保存内容，避免切目标或离开时被无提示丢掉。 */
function fwRuleFormDirty(){
  const active = $('#fwRuleForm').classList.contains('on') || frDraftActive();
  return active && frFormSnap != null && frFormSig() !== frFormSnap;
}
function syncFrDirty(){
  const el = $('#frDirty');
  if(el) el.hidden = !fwRuleFormDirty();
}
/* 按拓扑取设备：先驱动、后通道，与南向拓扑树同源，几十台设备时先收窄再勾 */
function frDevList(){
  const q = ($('#frDevSearch').value || '').trim().toLowerCase();
  /* 测点关键字：只列含有匹配测点的设备，跨设备圈「相电压」这类同类测点时不用逐台翻 */
  const kw = ($('#frDevPtKw').value || '').trim().toLowerCase();
  return Object.keys(deviceMeta).filter(id => {
    const m = deviceMeta[id] || {};
    if(frDevDrv && m.drv !== frDevDrv) return false;
    if(frDevCh && (m.chId || m.ch) !== frDevCh) return false;
    if(kw && !(devicePoints[id] || []).some(p => String(p.name || '').toLowerCase().indexOf(kw) >= 0)) return false;
    if(!q) return true;
    return String(m.name || '').toLowerCase().indexOf(q) >= 0
      || String(id).toLowerCase().indexOf(q) >= 0
      || String(m.devId || '').toLowerCase().indexOf(q) >= 0;
  });
}
/* 驱动 / 通道下拉只列还有设备的项；改上级自动清掉下级，避免出现空组合 */
function renderFrDevFilters(){
  const drvs = [];
  Object.keys(deviceMeta).forEach(id => {
    const d = deviceMeta[id].drv;
    if(d && drvs.indexOf(d) < 0) drvs.push(d);
  });
  if(frDevDrv && drvs.indexOf(frDevDrv) < 0) frDevDrv = '';
  const chs = [];
  Object.keys(deviceMeta).forEach(id => {
    const m = deviceMeta[id];
    if(frDevDrv && m.drv !== frDevDrv) return;
    const c = m.chId || m.ch;
    if(c && chs.indexOf(c) < 0) chs.push(c);
  });
  if(frDevCh && chs.indexOf(frDevCh) < 0) frDevCh = '';
  $('#frDevDrv').innerHTML = '<option value="">全部驱动</option>' + drvs.map(d =>
    `<option value="${escHtml(d)}">${escHtml(drvNameOf(d))}</option>`).join('');
  $('#frDevDrv').value = frDevDrv;
  $('#frDevCh').innerHTML = '<option value="">全部通道</option>' + chs.map(c =>
    `<option value="${escHtml(c)}">${escHtml(chNameOf(c) || c)}</option>`).join('');
  $('#frDevCh').value = frDevCh;
}
/* 计数口径：选中数按全部设备算，筛选生效时明确说明「当前筛选只显示 N 台」，
   否则「已选 5 台」和页面上看得见的 2 个勾选框会对不上，像在自相矛盾 */
function frDevCountText(visible){
  const total = Object.keys(deviceMeta).length;
  const n = frDevSel.length;
  /* 报警事件：一台都不勾表示不限设备（全部设备），不能显示成「已选 0 台」 */
  if(n === 0) return $('#frKind').value === 'alarm' ? `未限设备（全部 ${total} 台）` : `已选 0 / ${total} 台`;
  const head = n === total ? `已选全部 ${total} 台` : `已选 ${n} / ${total} 台`;
  return head + (visible != null && visible < total ? ` · 当前筛选显示 ${visible} 台` : '');
}
function renderFrDevChips(){
  renderFrDevFilters();
  const ids = frDevList();
  /* 「全部设备」放在设备勾选项最前面，和它们同一套样式；虚线边框区分「这是全选开关」 */
  const allOn = frDevSel.length > 0 && frDevSel.length === Object.keys(deviceMeta).length;
  const allChip = `<label class="fr-pt fr-pt-all" title="忽略上面的驱动 / 通道筛选，一次选中全部设备"><input type="checkbox" id="frDevAllAll"${allOn ? ' checked' : ''}><span>全部设备</span></label>`;
  $('#frDevChips').innerHTML = allChip + (ids.length ? ids.map(id => {
    const m = deviceMeta[id] || {};
    const on = frDevSel.indexOf(id) >= 0;
    return `<label class="fr-pt"><input type="checkbox" data-dev="${escHtml(id)}"${on ? ' checked' : ''}><span>${escHtml(m.name || id)}</span></label>`;
  }).join('') : '<div class="fp-empty">没有匹配的设备</div>');
  $('#frDevCount').textContent = frDevCountText(ids.length);
  updateFrEstimate();
}
$('#frDevChips').addEventListener('change', e => {
  /* 全选开关在列表里，跟随 innerHTML 重建，走同一个委托，避免每次重绘重绑 */
  if(e.target.id === 'frDevAllAll'){
    frDevSel = e.target.checked ? Object.keys(deviceMeta) : [];
    renderFrDevChips();
    return;
  }
  const cb = e.target.closest('input[data-dev]');
  if(!cb) return;
  const id = cb.dataset.dev, at = frDevSel.indexOf(id);
  if(cb.checked && at < 0) frDevSel.push(id);
  if(!cb.checked && at >= 0) frDevSel.splice(at, 1);
  $('#frDevCount').textContent = frDevCountText(frDevList().length);
  const all = $('#frDevAllAll');
  if(all) all.checked = frDevSel.length > 0 && frDevSel.length === Object.keys(deviceMeta).length;
  updateFrEstimate();
});
let frDevSearchTimer = 0;
function scheduleFrDevChips(){
  clearTimeout(frDevSearchTimer);
  frDevSearchTimer = setTimeout(() => {
    frDevSearchTimer = 0;
    renderFrDevChips();
  }, 150);
}
$('#frDevSearch').addEventListener('input', scheduleFrDevChips);
$('#frDevPtKw').addEventListener('input', scheduleFrDevChips);
$('#frDevDrv').addEventListener('change', () => {
  frDevDrv = $('#frDevDrv').value; frDevCh = ''; renderFrDevChips();
  /* 该驱动下只有一条通道：直接选中它，省掉再选「全部通道」这一步 */
  const only = Array.from($('#frDevCh').options).map(o => o.value).filter(v => v);
  if(only.length === 1){ frDevCh = only[0]; renderFrDevChips(); }
});
$('#frDevCh').addEventListener('change', () => {
  frDevCh = $('#frDevCh').value; renderFrDevChips();
});
$('#frDevAll').addEventListener('click', () => {
  frDevList().forEach(id => { if(frDevSel.indexOf(id) < 0) frDevSel.push(id); });
  renderFrDevChips();
});
$('#frDevNone').addEventListener('click', () => { frDevSel = []; renderFrDevChips(); });

/* 测点范围：全部可读测点（跨设备） / 只在指定设备里挑。
   两套设备选择互斥显示：全部模式用设备多选，手动模式只保留一个设备下拉 + 测点清单。 */
function frScopeNow(){
  const el = Array.from($$('input[name="frScope"]')).find(x => x.checked);
  return el ? el.value : 'all';
}
function syncFrScope(){
  const all = frScopeNow() === 'all';
  const alarm = $('#frKind').value === 'alarm';
  const devFld = $('#frDevFld'), pickBox = $('#frPickBox');
  if(devFld) devFld.style.display = all ? '' : 'none';
  if(pickBox) pickBox.style.display = all ? 'none' : '';
  const hint = $('#frScopeHint');
  if(hint) hint.textContent = all
    ? (alarm ? '不选设备 = 全部设备；范围内全部测点的报警事件都会上送' : '为所选设备的每个可读测点各新增 1 条规则；只写测点自动跳过')
    : (alarm ? '先选一台设备，再勾选要监听的测点，可多选' : '先选一台设备，再勾选要上送的测点，可多选');
  updateFrEstimate();
}
/* ---------- 规则类型：数据点 / 报警事件（双卡片，隐藏域兼容原读写路径） ---------- */
function syncFrKindCards(){
  const k = $('#frKind').value === 'alarm' ? 'alarm' : 'point';
  Array.from($$('#frKindCards input[name="frKindPick"]')).forEach(r => { r.checked = r.value === k; });
}
/* 报警事件的级别勾选：读 / 写表单，保存时直接落到规则的 levels */
function frLevelsFromDom(){
  return Array.from($$('#frLevels input[type="checkbox"]')).filter(cb => cb.checked).map(cb => cb.value);
}
function fillFrAlarmOpts(r){
  const lv = frLevelsOf(r);
  Array.from($$('#frLevels input[type="checkbox"]')).forEach(cb => { cb.checked = lv.indexOf(cb.value) >= 0; });
  const clear = $('#frClear');
  if(clear) clear.value = (r && r.clear) ? '是' : '否';
}
/* 上送节奏由目标级参数统一决定：规则表单只读展示继承值，点「修改」去「目标与参数」改 */
function syncFrPolicy(){
  const t = fwTargets[fwCur];
  const s = t ? targetSend(t) : FW_SEND_DEFAULT;
  if($('#frCycle')) $('#frCycle').value = s.ptCycle;
  if($('#frChange')) $('#frChange').value = s.ptChange;
  if($('#frDead')) $('#frDead').value = s.ptDead;
  const el = $('#frPolicyText');
  if(el) el.textContent = `每 ${s.ptCycle} 秒上送 · 变化上报：${s.ptChange}`
    + (s.ptChange === '是' ? ` · 触发：${s.ptTrig === '变化立即上报' ? '变化立即上报' : '周期聚合'}` : '')
    + ` · 死区：${s.ptDead === '' || s.ptDead == null ? '不设' : s.ptDead}`
    + (s.ptChange === '是' && s.ptFallback ? ` · 无变化保底：${s.ptFallback} s` : '');
  const hint = $('#frPolicyHint');
  if(hint) hint.textContent = t ? `只读 · 继承自目标「${t.name}」的发送参数` : '只读 · 请先选择上送目标';
}
/* 保存后启用：底栏开关写隐藏域 #frOn，沿用原有保存逻辑 */
function syncFrOnToggle(){
  const on = $('#frOn').value === '启用';
  const b = $('#frOnToggle');
  if(b){ b.setAttribute('aria-checked', on ? 'true' : 'false'); b.classList.toggle('on', on); }
  const l = $('#frOnLabel');
  if(l) l.textContent = on ? '保存后启用' : '保存后停用';
}
/* 类型联动：报警事件不需要周期 / 变化上报 / 死区，换成级别过滤 + 是否补发恢复事件；
   设备与测点范围两种类型都保留（报警事件不选设备 = 全部设备），切回数据点恢复其余字段 */
function syncFrKind(){
  const alarm = $('#frKind').value === 'alarm';
  syncFrKindCards();
  /* 周期 / 变化 / 死区不再在规则里配：无论哪种类型都收起，
     数据点规则改为展示一行只读的「上送节奏」，并给入口去目标页修改 */
  ['frCycleFld', 'frChangeFld', 'frDeadFld'].forEach(id => {
    const el = $('#' + id); if(el) el.style.display = 'none';
  });
  const note = $('#frPolicyNote');
  if(note) note.style.display = alarm ? 'none' : '';
  syncFrPolicy();
  const box = $('#frAlarmBox'), clearFld = $('#frClearFld');
  if(box) box.style.display = alarm ? '' : 'none';
  if(clearFld) clearFld.style.display = alarm ? '' : 'none';
  const devHint = $('#frDevAlarmHint');
  if(devHint) devHint.style.display = alarm ? '' : 'none';
  const devLabelHint = $('#frDevHint');
  if(devLabelHint) devLabelHint.textContent = alarm ? '可多选；不勾选 = 全部设备' : '可多选；需至少勾选 1 台设备';
  const allTxt = $('#frScopeAllText'), pickTxt = $('#frScopePickText');
  if(allTxt) allTxt.textContent = alarm ? '全部测点' : '全部可读测点';
  if(pickTxt) pickTxt.textContent = alarm ? '指定测点' : '手动挑选测点';
  /* 第三段标题跟着类型走：数据点讲「怎么发」，报警事件讲「发哪些级别」 */
  const sec3 = $('#frSec3');
  if(sec3) sec3.innerHTML = alarm
    ? '<b>③ 发哪些级别</b><span class="hint">只上报勾选级别的报警事件，未勾选的级别不发</span>'
    : '<b>③ 怎么发</b><span class="hint">上送节奏在「目标与参数」里统一配置，这里只选测点</span>';
  syncFrScope();
  updateFrEstimate();
}
Array.from($$('input[name="frScope"]')).forEach(el => el.addEventListener('change', () => {
  /* 从「全部可读测点」切到手动选点时，优先带入已勾的第一台设备，少选一次 */
  if(frScopeNow() === 'pick' && frDevSel.length){
    const candidate = frDevSel.find(id => !!deviceMeta[id]);
    if(candidate && $('#frDev').value !== candidate){
      $('#frDev').value = candidate;
      fillRulePoints();
    }
  }
  syncFrScope();
}));
$('#frKindCards').addEventListener('change', e => {
  const r = e.target.closest('input[name="frKindPick"]');
  if(!r) return;
  $('#frKind').value = r.value;
  syncFrKind();
});
$('#frOnToggle').addEventListener('click', () => {
  $('#frOn').value = $('#frOn').value === '启用' ? '停用' : '启用';
  syncFrOnToggle();
  syncFrDirty();
  updateFrEstimate();
});
/* 周期 / 变化上报 / 死区改动要即时反映到「应用」可用性 */
['#frCycle', '#frChange', '#frDead'].forEach(sel => {
  $(sel).addEventListener('input', updateFrEstimate);
  $(sel).addEventListener('change', updateFrEstimate);
});

/* 规则预估：切设备 / 切范围 / 勾测点时即时算出会新增多少条，避免一键生成后才发现不对 */
function updateFrEstimate(){
  const el = $('#frEst');
  if(!el) return;
  syncFrDirty();
  const t = fwTargets[fwCur];
  const rules = (t && t.rules) || [];
  const kind = $('#frKind').value;
  const scope = frScopeNow();
  const dirty = frFormSnap != null && frFormSig() !== frFormSnap;
  const apply = $('#frApply');
  /* 报警事件：一次只建一条，范围 + 级别 + 恢复开关共同决定覆盖范围；
     与已有规则完全重复时提前提示，不再让用户点保存后才知道。 */
  if(kind === 'alarm'){
    const levels = frLevelsFromDom();
    const pick = scope === 'pick';
    const devSel = pick ? [$('#frDev').value].filter(Boolean) : frDevSel.slice();
    const ptSel = pick ? Array.from($$('#frPts input[type="checkbox"]')).filter(cb => cb.checked)
      .map(cb => (devicePoints[$('#frDev').value] || [])[+cb.dataset.i]).filter(Boolean).map(p => p.name) : [];
    const clear = $('#frClear').value === '是';
    const need = !levels.length ? '请至少勾选一个报警级别'
      : (pick && !devSel.length ? '请选择一台设备'
        : (pick && !ptSel.length ? '请至少勾选一个测点' : ''));
    const sig = arr => arr.slice().sort().join(',');
    const dup = !need && fwEditRule < 0 && rules.some(r =>
      frKindOf(r) === 'alarm'
      && frLevelsOf(r).join(',') === levels.join(',')
      && !!r.clear === clear
      && sig(frAlarmDevs(r)) === sig(devSel)
      && sig(frAlarmPts(r)) === sig(ptSel));
    if(need) el.textContent = need;
    else if(dup) el.textContent = '该范围与级别组合的报警事件规则已存在，无需重复新增';
    else{
      el.textContent = (fwEditRule >= 0 ? '将更新 1 条报警事件规则' : '将新增 1 条报警事件规则')
        + `（1 条覆盖所选范围：${frAlarmDevText({devSel: devSel})} · ${frAlarmPtText({ptSel: ptSel})}`
        + `；级别：${frLevelText(levels)}；${clear ? '含恢复事件' : '只发触发事件'}）`;
    }
    const impact = $('#frAlarmImpact');
    if(impact){
      if(!levels.length){
        impact.textContent = '请选择级别后查看将覆盖的报警规则';
      }else if(pick && !ptSel.length){
        impact.textContent = '请选择测点后查看将覆盖的报警规则';
      }else{
        const draft = {levels:levels, devSel:devSel, ptSel:ptSel};
        const matched = typeof alarmRules !== 'undefined' && typeof alarmRuleAlive === 'function'
          ? alarmRules.filter(x => alarmRuleAlive(x) && frAlarmHit(draft, x.level, x.dev, x.pt))
          : [];
        const onN = matched.filter(x => x.en !== '0').length;
        impact.textContent = matched.length
          ? '将覆盖 ' + onN + ' 条启用中的报警规则（匹配 ' + matched.length + ' 条'
            + (matched.length > onN ? '，其中 ' + (matched.length - onN) + ' 条已停用' : '') + '）'
          : '当前范围 / 级别下没有可覆盖的报警规则';
      }
    }
    if(apply) apply.disabled = !(dirty && !need && !dup);
    return;
  }
  /* 数据点：源码口径是「每测点 1 条规则」，不是 1 条规则带多个测点；预估必须按同一口径说明 */
  const exists = (devId, name) => rules.some((r, i) => i !== fwEditRule && fwRuleDevId(r) === devId && r.pt === name);
  let will = 0, skip = 0, wOnly = 0;
  const count = (devId, pts) => pts.forEach(p => {
    if(p.perm === 'w'){ wOnly++; return; }
    if(exists(devId, p.name)) skip++; else will++;
  });
  const editing = fwEditRule >= 0;
  if(scope === 'all'){
    const devs = frDevSel.filter(id => !!deviceMeta[id]);
    if(!devs.length){
      el.textContent = '请先勾选至少一台设备，再查看将新增的规则数';
      if(apply) apply.disabled = true;
      return;
    }
    devs.forEach(id => count(id, devicePoints[id] || []));
    const extras = (skip ? ` · 跳过 ${skip} 条已存在` : '') + (wOnly ? ` · 忽略 ${wOnly} 个只写测点` : '');
    if(!editing && !will){
      el.textContent = (skip
        ? `所选 ${skip} 个测点均已有数据点规则，无需重复新增`
        : '所选设备没有可上送的可读测点') + (wOnly ? ` · 忽略 ${wOnly} 个只写测点` : '');
      if(apply) apply.disabled = true;
      return;
    }
    el.textContent = (editing
      ? (will > 1 ? `将更新 1 条数据点规则，并新增 ${will - 1} 条（每测点 1 条）` : '保存后更新当前数据点规则')
      : `将新增 ${will} 条数据点规则（每测点 1 条）`)
      + ` · 已选 ${devs.length} 台设备` + extras;
    if(apply) apply.disabled = !(dirty && (will > 0 || editing));
    return;
  }
  const devId = $('#frDev').value;
  if(!deviceMeta[devId]){
    el.textContent = '请选择一台设备';
    if(apply) apply.disabled = true;
    return;
  }
  const picked = Array.from($$('#frPts input[type="checkbox"]')).filter(cb => cb.checked)
    .map(cb => (devicePoints[devId] || [])[+cb.dataset.i]).filter(Boolean);
  if(!picked.length){
    el.textContent = '请至少勾选一个测点，再查看将新增的规则数';
    if(apply) apply.disabled = true;
    return;
  }
  count(devId, picked);
  const extras = (skip ? ` · 跳过 ${skip} 条已存在` : '') + (wOnly ? ` · 忽略 ${wOnly} 个只写测点` : '');
  if(!editing && !will){
    el.textContent = (skip
      ? `所选 ${skip} 个测点均已有数据点规则，无需重复新增`
      : '所选测点都是只写测点，没有可上送的可读数据') + (wOnly ? ` · 忽略 ${wOnly} 个只写测点` : '');
    if(apply) apply.disabled = true;
    return;
  }
  el.textContent = (editing
    ? (will > 1 ? `将更新 1 条数据点规则，并新增 ${will - 1} 条（每测点 1 条）` : '保存后更新当前数据点规则')
    : `将新增 ${will} 条数据点规则（每测点 1 条）`)
    + ` · ${deviceMeta[devId].name} · 已选 ${picked.length} 个测点` + extras;
  /* 「保存并继续 / 保存并关闭」只在参数确实改过且确有可落地内容时可点 */
  if(apply) apply.disabled = !(dirty && (will > 0 || editing));
}
/* 编辑既有规则：把规则值填回同一个表单，确认时原位替换 */
function openRuleEditor(r, i){
  /* 正在编辑的表单有未保存修改：打开另一条规则前先确认，避免无提示覆盖 */
  if(fwRuleFormDirty()){
    if(!confirm('当前规则表单有未保存的修改，打开另一条规则将丢失，是否继续？')) return;
    fwEditRule = -1;
    closeFrDrawer();
    syncFrDirty();
  }
  /* 目标参数有改动时在规则操作前落盘；失败会切回目标表单并定位错误字段 */
  if(!commitFwForm().ok) return;
  fwEditRule = i;
  frFormSnap = null;
  fillRuleForm();
  const isAlarm = frKindOf(r) === 'alarm';
  $('#frKind').value = isAlarm ? 'alarm' : 'point';
  fillFrAlarmOpts(r);
  frDevSel = [];
  frDevDrv = ''; frDevCh = '';
  if(isAlarm){
    /* 报警事件回填范围：有指定测点 → 「指定测点」模式；否则「全部测点」，设备可空（= 全部设备） */
    frDevSel = frAlarmDevs(r).slice();
    const pts = frAlarmPts(r);
    const pick = pts.length > 0 && frDevSel.length > 0;
    Array.from($$('input[name="frScope"]')).forEach(x => { x.checked = x.value === (pick ? 'pick' : 'all'); });
    renderFrDevChips();
    syncFrScope();
    if(pick){
      $('#frDev').value = frDevSel[0];
      fillRulePoints();
      const list = devicePoints[$('#frDev').value] || [];
      Array.from($$('#frPts input[type="checkbox"]')).forEach(cb => {
        const p = list[+cb.dataset.i];
        cb.checked = !!p && pts.indexOf(p.name) >= 0;
      });
      updateFrPtCount();
    }
  }else{
    /* 编辑单条数据点规则：切到「指定测点」模式，避免批量模式把整台设备的点又建一遍 */
    Array.from($$('input[name="frScope"]')).forEach(x => { x.checked = x.value === 'pick'; });
    renderFrDevChips();
    syncFrScope();
    const devId = fwRuleDevId(r);
    if(devId && deviceMeta[devId]) $('#frDev').value = devId;
    fillRulePoints();
    const pts = devicePoints[$('#frDev').value] || [];
    const pi = pts.findIndex(p => p.name === r.pt);
    /* 既有规则指向只写测点时也回填勾选，保存时由「保存」拦住，避免悄悄换成别的测点 */
    Array.from($$('#frPts input[type="checkbox"]')).forEach(cb => { cb.checked = (+cb.dataset.i === pi); });
    updateFrPtCount();
  }
  /* 报警事件没有周期 / 变化 / 死区：字段隐藏后给默认值即可，不参与保存 */
  $('#frCycle').value = isAlarm ? '10' : String(r.cycle || '').replace(/\s*s$/, '');
  $('#frChange').value = (!isAlarm && r.change) ? '是' : '否';
  $('#frDead').value = (!isAlarm && r.dead && r.dead !== '—') ? r.dead : '';
  $('#frOn').value = r.on ? '启用' : '停用';
  openFrDrawer();
  syncFrKind();
  frFormSnap = frFormSig();
  updateFrEstimate();
  setTimeout(() => (isAlarm ? $('#frClear') : $('#frDev')).focus(), 0);
}
$('#frDev').addEventListener('change', fillRulePoints);
/* 规则类型 / 级别过滤 / 恢复事件：改动即时联动字段显隐与「应用」可用性 */
$('#frKind').addEventListener('change', syncFrKind);
/* 「修改」不丢规则草稿：收起抽屉但保留表单内容与编辑态，切到「目标与参数」，
   顶部草稿条提供「返回规则编辑」，改完保存上送节奏后接着填 */
$('#frPolicyGo').addEventListener('click', () => {
  if(!fwTargets[fwCur]) return;
  closeFrDrawer();                       /* 关闭动作会先清掉旧草稿 */
  frDraft = {cur: fwCur};
  syncFrDraftBar();
  switchFwTab('cfg');
  toast('已保留规则草稿；改完上送节奏并保存后，点「返回规则编辑」继续');
});
$('#frLevels').addEventListener('change', updateFrEstimate);
$('#frClear').addEventListener('change', updateFrEstimate);
/* 从草稿条返回：重新打开抽屉、按最新目标参数刷新继承的上送节奏，草稿内容原样保留 */
function fwResumeRuleDraft(){
  if(!frDraftActive()){ frDraft = null; syncFrDraftBar(); return; }
  frDraft = null;
  switchFwTab('rules');
  syncFrPolicy();
  if(document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur();
  openFrDrawer();
  frDrawerReturn = $('#fwRuleAdd') || frDrawerReturn;
  syncFrDirty();
  updateFrEstimate();
  setTimeout(() => {
    const first = $('#frKindCards input[name="frKindPick"]:checked');
    if(first) first.focus();
  }, 0);
}
$('#fwPolicyDraftBack').addEventListener('click', fwResumeRuleDraft);
$('#fwPolicyDraftDrop').addEventListener('click', () => {
  if(!frDraftActive()) return;
  if(fwRuleFormDirty() && !confirm('规则草稿里有未保存的修改，丢弃后不会保留，是否继续？')) return;
  frDraft = null;
  fwEditRule = -1;
  syncFrDirty();
  syncFrDraftBar();
  toast('已丢弃规则草稿');
});
/* 右侧页签：目标与参数 / 上送规则。规则多时整栏都给表格用，不再挤在参数下方滚动 */
function switchFwTab(name){
  $$('#fwTabs button').forEach(b => b.classList.toggle('on', b.dataset.fwtab === name));
  $('#fwPaneCfg').classList.toggle('on', name === 'cfg');
  $('#fwPaneRules').classList.toggle('on', name === 'rules');
  if(name !== 'rules' && typeof setFwRuleFilterOpen === 'function') setFwRuleFilterOpen(false);
  if(name === 'rules') renderRuleRows();
}
$$('#fwTabs button').forEach(b => b.addEventListener('click', () => switchFwTab(b.dataset.fwtab)));
/* 工具栏「筛选」浮层：类型 + 搜索常显，驱动 / 通道 / 设备收进浮层，按钮上只显示已启用筛选数 */
function syncFwRuleFilterUI(){
  const n = [fwRuleDrvFilter, fwRuleChFilter, fwRuleDevFilter].filter(Boolean).length;
  const badge = $('#fwRuleFilterCount'), btn = $('#fwRuleFilterBtn');
  if(badge){ badge.hidden = !n; badge.textContent = String(n); }
  if(btn) btn.classList.toggle('on', n > 0);
}
function setFwRuleFilterOpen(open){
  const panel = $('#fwRuleFilterPanel'), btn = $('#fwRuleFilterBtn');
  if(!panel || !btn) return;
  panel.hidden = !open;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if(open){
    const first = panel.querySelector('select');
    if(first && !panel.contains(document.activeElement)) first.focus();
  }
}
$('#fwRuleFilterBtn').addEventListener('click', e => {
  e.stopPropagation();
  const panel = $('#fwRuleFilterPanel');
  if(panel) setFwRuleFilterOpen(panel.hidden);
});
$('#fwRuleFilterPanel').addEventListener('click', e => e.stopPropagation());
document.addEventListener('click', e => {
  const wrap = $('#fwRuleFilter'), panel = $('#fwRuleFilterPanel');
  if(!wrap || !panel || panel.hidden) return;
  if(!wrap.contains(e.target)) setFwRuleFilterOpen(false);
});
document.addEventListener('keydown', e => {
  if(e.key !== 'Escape') return;
  const panel = $('#fwRuleFilterPanel');
  if(panel && !panel.hidden){
    e.preventDefault();
    setFwRuleFilterOpen(false);
    const btn = $('#fwRuleFilterBtn');
    if(btn) btn.focus();
  }
});
$('#fwRuleFilterClear').addEventListener('click', () => {
  fwRuleDrvFilter = ''; fwRuleChFilter = ''; fwRuleDevFilter = ''; fwRulePage = 0;
  renderRuleRows(); fwRuleScrollTop();
  setFwRuleFilterOpen(false);
});
/* 规则筛选与翻页：只重绘表格，不重绘目标与参数，搜索时不会丢未保存的编辑 */
/* 拓扑筛选：改驱动清空通道与设备，改通道清空设备，保证层级一致 */
$('#fwRuleDrvFilter').addEventListener('change', () => {
  fwRuleDrvFilter = $('#fwRuleDrvFilter').value;
  fwRuleChFilter = ''; fwRuleDevFilter = ''; fwRulePage = 0; renderRuleRows(); fwRuleScrollTop();
});
$('#fwRuleChFilter').addEventListener('change', () => {
  fwRuleChFilter = $('#fwRuleChFilter').value;
  fwRuleDevFilter = ''; fwRulePage = 0; renderRuleRows(); fwRuleScrollTop();
});
$('#fwRuleDevFilter').addEventListener('change', () => {
  fwRuleDevFilter = $('#fwRuleDevFilter').value; fwRulePage = 0; renderRuleRows(); fwRuleScrollTop();
});
  $('#fwRuleSearch').addEventListener('input', () => {
    fwRuleQuery = $('#fwRuleSearch').value; fwRulePage = 0;
    clearTimeout(fwRuleSearchTimer);
    fwRuleSearchTimer = setTimeout(() => {
      fwRuleSearchTimer = 0;
      renderRuleRows();
      fwRuleScrollTop();
    }, 150);
  });
$('#fwRuleKindTabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-kind]');
  if(!b) return;
  fwRuleKind = b.dataset.kind || '';
  if(fwRuleKind === 'point' && fwRuleCtx) fwRuleCtx = null;
  fwRulePage = 0;
  renderRuleRows();
  fwRuleScrollTop();
});
$('#fwRulePrev').addEventListener('click', () => { fwRulePage--; renderRuleRows(); fwRuleScrollTop(); });
$('#fwRuleNext').addEventListener('click', () => { fwRulePage++; renderRuleRows(); fwRuleScrollTop(); });
$('#fwRuleAdd').addEventListener('click', () => {
  /* 原先这里绑了两个 click（切 tab + 初始化表单），每次点击都跑两遍并多做一次整表重绘 */
  switchFwTab('rules');
  if(fwRuleFormDirty()){
    if(!confirm('上送规则表单有未保存的修改，继续新增将丢失，是否继续？')) return;
    fwEditRule = -1;
    closeFrDrawer();
    syncFrDirty();
  }
  if(!commitFwForm().ok) return;
  fwEditRule = -1;
  frFormSnap = null;
  fillRuleForm();
  /* 新增默认建「数据点」规则；要发报警事件时在这里切类型 */
  $('#frKind').value = 'point';
  fillFrAlarmOpts(null);
  /* 新增：默认「全部可读测点」批量模式，设备勾选清空，先选设备再点确定 */
  Array.from($$('input[name="frScope"]')).forEach(x => { x.checked = x.value === 'all'; });
  frDevSel = [];
  frDevDrv = ''; frDevCh = '';
  $('#frDevSearch').value = '';
  renderFrDevChips();
  syncFrKind();
  /* 新增时恢复默认值：变化上报默认否，死区选填留空 */
  $('#frCycle').value = '10';
  $('#frChange').value = '否';
  $('#frDead').value = '';
  $('#frOn').value = '启用';
  openFrDrawer();
  frFormSnap = frFormSig();
  updateFrEstimate();
  setTimeout(() => {
    const r = $('#frKindCards input[name="frKindPick"]:checked');
    if(r) r.focus();
  }, 0);
});
$('#frCancel').addEventListener('click', () => {
  fwEditRule = -1;
  closeFrDrawer();
  syncFrDirty();
});
/* 抽屉右上角 × 与遮罩点击都走同一条取消路径，和 Esc 保持一致 */
$('#frDrawerClose').addEventListener('click', () => $('#frCancel').click());
$('#frDrawerMask').addEventListener('click', () => $('#frCancel').click());
/* 规则表单与弹窗 / 抽屉的键盘习惯一致：Esc 取消，Tab 在抽屉内循环，输入框内回车等同「保存」 */
$('#fwRuleForm').addEventListener('keydown', e => {
  if(e.key === 'Escape'){ e.preventDefault(); $('#frCancel').click(); return; }
  if(e.key === 'Tab'){
    const panel = $('#fwRuleForm');
    const focusables = Array.from(panel.querySelectorAll('button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter(el => el.offsetParent !== null || el.closest('.fr-kind-card'));
    if(!focusables.length) return;
    const first = focusables[0], last = focusables[focusables.length - 1];
    if(e.shiftKey && document.activeElement === first){ e.preventDefault(); last.focus(); }
    else if(!e.shiftKey && document.activeElement === last){ e.preventDefault(); first.focus(); }
    return;
  }
  if(e.key !== 'Enter') return;
  const tag = e.target && e.target.tagName;
  if(tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  /* 设备搜索框、设备 / 测点勾选框里的回车不当作「保存」，避免误建规则 */
  if(e.target && (e.target.type === 'checkbox' || e.target.type === 'radio' || e.target.closest('.fr-dev-bar'))) return;
  e.preventDefault();
  $('#frSave').click();
});
/* 应用 / 保存共用一套校验与写回：close=false 只刷新表格，表单留着继续配；close=true 收起表单 */
function applyRuleForm(close){
  const t = fwTargets[fwCur];
  if(!t){ toast('请先新建一个上送目标'); return false; }
  if(!t.rules) t.rules = [];
  const rules = t.rules;
  const editing = fwEditRule >= 0 && !!rules[fwEditRule];
  /* 报警事件：不绑周期 / 死区，按级别过滤 + 设备 / 测点范围，可选是否补发恢复事件 */
  if($('#frKind').value === 'alarm'){
    const levels = frLevelsFromDom();
    if(!levels.length){ toast('请至少勾选一个报警级别'); return false; }
    /* 范围：全部测点模式只记设备（可为空=全部设备）；指定测点模式记设备 + 测点名 */
    let devSel = [], ptSel = [];
    if(frScopeNow() === 'pick'){
      const devId = $('#frDev').value;
      if(!deviceMeta[devId]){ toast('请选择设备'); return false; }
      const picked = Array.from($$('#frPts input[type="checkbox"]')).filter(cb => cb.checked)
        .map(cb => (devicePoints[devId] || [])[+cb.dataset.i]).filter(Boolean).map(p => p.name);
      if(!picked.length){ toast('请至少勾选一个测点'); return false; }
      devSel = [devId];
      ptSel = picked;
    }else{
      devSel = frDevSel.slice();
    }
    const base = {kind:'alarm', levels: levels, clear: $('#frClear').value === '是',
      on: $('#frOn').value === '启用', devSel: devSel, ptSel: ptSel};
    const sig = arr => arr.slice().sort().join(',');
    if(!editing){
      /* 同一目标下「级别组合 + 恢复开关 + 范围」完全相同的报警事件规则只建一条，避免重复事件 */
      const dup = rules.some(r => frKindOf(r) === 'alarm'
        && frLevelsOf(r).join(',') === levels.join(',')
        && !!r.clear === base.clear
        && sig(frAlarmDevs(r)) === sig(devSel)
        && sig(frAlarmPts(r)) === sig(ptSel));
      if(dup){
        toast('同级别、同范围的报警事件规则已存在，无需重复添加');
        if(close){ fwEditRule = -1; closeFrDrawer(); renderForward(); }
        return false;
      }
    }
    if(editing) rules[fwEditRule] = base;
    else rules.push(base);
    if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
    if(close) fwEditRule = -1;
    if(close){
      closeFrDrawer();
      renderForward();
    }else{
      /* 应用：表格与预估即时刷新，表单保留，方便改完级别再应用一次 */
      renderRuleRows();
      frFormSnap = frFormSig();
      updateFrEstimate();
    }
    toast(`${close ? '已保存并关闭' : '已保存'}报警事件上送规则（${frAlarmDevText(base)} · ${frAlarmPtText(base)} · 级别：${frLevelText(levels)}`
      + (base.clear ? '，含恢复事件' : '，只发触发事件') + '）');
    return true;
  }
  /* 组装「设备 → 测点」清单：批量模式取每台设备的全部可读测点 */
  let groups = [];
  if(frScopeNow() === 'all'){
    if(!frDevSel.length){ toast('请至少勾选一台设备'); return false; }
    groups = frDevSel.map(id => ({devId: id, pts: devicePoints[id] || []}));
  }else{
    const devId = $('#frDev').value;
    if(!deviceMeta[devId]){ toast('请选择设备'); return false; }
    const picked = Array.from($$('#frPts input[type="checkbox"]')).filter(cb => cb.checked)
      .map(cb => (devicePoints[devId] || [])[+cb.dataset.i]).filter(Boolean);
    if(!picked.length){ toast('请至少勾选一个测点'); return false; }
    groups = [{devId: devId, pts: picked}];
  }
  /* 必填：上送周期；选填：死区（留空表示不配） */
  const cycle = $('#frCycle').value.trim();
  if(!/^\d+$/.test(cycle) || Number(cycle) < 1){ toast('上送周期必填，且必须是正整数秒'); return false; }
  const dead = $('#frDead').value.trim();
  if(dead !== '' && !(Number(dead) >= 0)){ toast('死区选填，填了必须是非负数'); return false; }
  const base = {kind:'point', cycle: cycle + ' s', change: $('#frChange').value === '是',
    dead: dead === '' ? '—' : dead, on: $('#frOn').value === '启用'};
  /* 编辑时原规则指向只写测点：直接拦下，避免保存后悄悄换点 */
  if(editing){
    const old = rules[fwEditRule];
    const op = pointIndexFor(fwRuleDevId(old)).get(old.pt);
    if(op && op.perm === 'w'){ toast(`「${op.name}」是只写测点，没有可读数据，不能作为转发测点`); return false; }
  }
  let added = 0, skipped = 0, wOnly = 0, edited = false;
  groups.forEach(g => g.pts.forEach(p => {
    if(p.perm === 'w'){ wOnly++; return; }
    if(editing && !edited){
      /* 整条重建：从报警事件改回数据点时，旧的 levels / clear 必须一起丢掉 */
      rules[fwEditRule] = Object.assign({}, base, {devId: g.devId, pt: p.name});
      edited = true; added++; return;
    }
    /* 同一目标下同一设备的同一测点只允许一条规则 */
    if(rules.some((r, i) => i !== fwEditRule && fwRuleDevId(r) === g.devId && r.pt === p.name)){ skipped++; return; }
    rules.push(Object.assign({}, base, {devId: g.devId, pt: p.name}));
    added++;
  }));
  if(!added){
    const msg = skipped ? '勾选的测点都已在该目标的上送规则中' : '勾选的测点都不可上送（只写权限）';
    /* 保存是「收工」动作：没有新增也照样收起表单，行为保持一致 */
    if(close){
      fwEditRule = -1;
      closeFrDrawer();
      renderForward();
    }
    toast(msg);
    return false;
  }
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  /* 保存后结束编辑；应用保留编辑态，方便改完参数再应用一次 */
  if(close) fwEditRule = -1;
  if(close){
    closeFrDrawer();
    renderForward();
  }else{
    /* 应用：表格与预估即时刷新，表单保留，方便接着换设备 / 改参数再应用 */
    renderRuleRows();
    frFormSnap = frFormSig();
    updateFrEstimate();
  }
  toast(`${close ? '已保存并关闭' : '已保存'} ${added} 条上送规则`
    + (skipped ? `，跳过 ${skipped} 条已存在` : '')
    + (wOnly ? `，${wOnly} 个只写测点已忽略` : '')
    + (close ? '' : '，可继续配置'));
  return true;
}
$('#frApply').addEventListener('click', () => applyRuleForm(false));
$('#frSave').addEventListener('click', () => applyRuleForm(true));
/* ===== 场景预设 UI：查看参数 / 创建目标 / 重命名删除导入导出统一在一个弹窗 ===== */
let fwPresetSel = '';               /* 当前选中的预设 id */
let fwPresetQuery = '';
let fwPresetSearchTimer = 0;
let fwPresetReturn = null;
const fwPresetModal = $('#fwPresetModal');
/* 预设参数预览：把选定预设的连接 / 发送 / 节奏 / 协议参数铺开只读显示，套用前可核对。
   密码与 Token 只显示「已配置」；空值显示「未填」；预览不含上送规则（规则本就按现场另配） */
const FW_PRESET_KEY_LABELS = {
  MQTT: {clientId:'客户端 ID', topic:'发布主题', alarmTopic:'报警主题', qos:'QoS', mqttVer:'协议版本',
    cleanSession:'Clean Session', tls:'传输加密', auth:'认证方式', user:'用户名', pass:'密码',
    caCert:'CA 证书', clientCert:'客户端证书', clientKey:'客户端私钥', keep:'心跳周期', reconnect:'重连间隔',
    will:'遗嘱主题', willPayload:'遗嘱内容', resume:'断点续传', resumeStore:'缓存存储', resumeMax:'缓存上限',
    resumePolicy:'缓存策略', resumeRate:'补传速率', resumeTopic:'补传主题'},
  Webhook: {path:'回调路径', alarmPath:'报警回调路径', method:'请求方法', ct:'Content-Type', auth:'认证方式',
    token:'Token', header:'自定义请求头', tls:'连接加密', caCert:'CA 证书', clientCert:'客户端证书',
    clientKey:'客户端私钥', okCode:'期望状态码', okBody:'响应体判定', okRetry:'非成功重试'}
};
const FW_PRESET_JSON_LABELS = {devName:'设备名', latest:'latest 标志', sendTs:'发送时间',
  pointName:'测点名', unit:'单位', sampleTs:'采集时间', quality:'质量戳'};
function fwPresetPreviewHtml(p){
  if(!p) return '<div class="fw-preset-pv-empty">选择一个预设查看完整参数</div>';
  const proto = p.proto === 'Webhook' ? 'Webhook' : 'MQTT';
  const o = (p.opts && p.opts[proto]) || {};
  const s = p.send || {};
  const yes = s.ptChange === '是';
  const cell = (label, val, emptyText) => {
    const t = val == null ? '' : String(val).trim();
    const isValObj = t === '0' || t === 'false';   /* 0 也算有值 */
    const empty = !isValObj && !t;
    return '<div class="fw-preset-pv-kv"><span>' + escHtml(label) + '</span><b' + (empty ? ' class="muted"' : '') + '>'
      + escHtml(empty ? (emptyText || '未填') : t) + '</b></div>';
  };
  const sec = (title, cells) => '<div class="fw-preset-pv-sec"><div class="fw-preset-pv-title">' + escHtml(title) + '</div>'
    + '<div class="fw-preset-pv-grid">' + cells.join('') + '</div></div>';
  const base = [
    cell('协议', proto === 'Webhook' ? 'Webhook' : 'MQTT'),
    cell('地址', p.host),
    cell('端口', p.port),
    cell('发送超时', s.timeout ? s.timeout + ' ms' : ''),
    cell('重试次数', s.retry),
    cell('重试间隔', s.retryGap ? s.retryGap + ' ms' : ''),
    cell('单报文上限', (s.maxPts || s.maxBytes) ? (s.maxPts || '—') + ' 点 / ' + (s.maxBytes || '—') + ' 字节' : '')
  ];
  const rhythm = [
    cell('批量周期', s.ptCycle ? s.ptCycle + ' s' : ''),
    cell('变化上报', s.ptChange),
    cell('触发方式', yes ? (s.ptTrig || '周期聚合') : '固定周期'),
    cell('死区', yes && s.ptDead ? s.ptDead : '', '不设'),
    cell('无变化保底', yes && s.ptFallback ? s.ptFallback + ' s' : '', '无')
  ];
  const labels = FW_PRESET_KEY_LABELS[proto];
  const protoCells = (FW_PROTO_GROUPS[proto].keys || []).map(key => {
    let v = o[key];
    if((key === 'pass' || key === 'token') && String(v || '').trim()) v = '••••（已配置）';
    return cell(labels[key] || key, v);
  });
  const jsonOpt = Object.assign({}, FW_JSON_OPT_DEFAULT, o.optFields || {});
  const jsonCells = FW_JSON_OPTIONAL.map(k => cell(FW_PRESET_JSON_LABELS[k] || k, jsonOpt[k] === false ? '不输出' : '输出'));
  return '<div class="fw-preset-pv-head"><b>' + escHtml(p.name) + '</b>'
    + '<span>' + (p.builtin ? '内置预设' : '自定义预设') + ' · 套用前参数预览（只读）</span></div>'
    + sec('目标与发送参数', base)
    + sec('测点上送节奏', rhythm)
    + sec(proto + ' 协议参数', protoCells)
    + sec('数据格式字段', jsonCells)
    + '<div class="fw-preset-pv-foot">不含上送规则（按现场设备 / 测点另配）；用户名 / 密码 / Token 不存入预设，套用时按现场填写。</div>';
}
function fwPresetRename(id){
  const p = fwPresets.find(x => x.id === id);
  if(!p) return;
  const name = prompt('重命名预设', p.name);
  if(name === null) return;
  const v = fwPresetCleanName(name);
  if(!v){ toast('名称不能为空'); return; }
  if(fwPresetNameTaken(v, p)){ toast('已有同名预设'); return; }
  p.name = v;
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  renderFwPresets(true);
  toast('预设已重命名');
}
function fwPresetDelete(id){
  const p = fwPresets.find(x => x.id === id);
  if(!p) return;
  if(!confirm('确定删除预设「' + p.name + '」？')) return;
  const i = fwPresets.indexOf(p);
  if(i >= 0) fwPresets.splice(i, 1);
  if(fwPresetSel === p.id) fwPresetSel = '';
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  renderFwPresets(true);
  toast('预设已删除');
}
function fwPresetFocusSelected(){
  const el = document.querySelector('#fwPresetList .fw-preset-item.sel');
  if(el){ el.focus({preventScroll:true}); return; }
  const search = $('#fwPresetSearch');
  if(search) search.focus({preventScroll:true});
}
function fwPresetFocusables(){
  return Array.from(fwPresetModal.querySelectorAll('button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'))
    .filter(el => el.offsetParent !== null);
}
function fwFlushPresetSearch(){
  if(!fwPresetSearchTimer) return;
  clearTimeout(fwPresetSearchTimer);
  fwPresetSearchTimer = 0;
  renderFwPresets();
}
function openFwPresetModal(){
  if(!fwPresetModal.classList.contains('open')){
    const active = document.activeElement;
    fwPresetReturn = active && active !== document.body ? active : null;
  }
  fwPresetSel = fwPresets.length ? fwPresets[0].id : '';
  fwPresetQuery = '';
  clearTimeout(fwPresetSearchTimer);
  fwPresetSearchTimer = 0;
  if($('#fwPresetSearch')) $('#fwPresetSearch').value = '';
  $('#fwPresetTitle').textContent = '场景预设';
  $('#fwPresetNote').textContent = '选一个预设查看完整参数并一键创建目标（不含上送规则，也不保存用户名 / 密码 / Token）；自定义预设可重命名 / 删除，内置预设随版本更新不可修改，导出 / 导入只处理自定义预设。';
  const apply = $('#fwPresetApply');
  apply.textContent = '用选中预设创建目标';
  apply.hidden = false;
  renderFwPresets();
  fwPresetModal.classList.add('open');
  fwPresetModal.setAttribute('aria-hidden', 'false');
  setTimeout(() => { const s = $('#fwPresetSearch'); if(s) s.focus(); }, 0);
}
function closeFwPresetModal(){
  clearTimeout(fwPresetSearchTimer);
  fwPresetSearchTimer = 0;
  const wasOpen = fwPresetModal.classList.contains('open');
  fwPresetModal.classList.remove('open');
  fwPresetModal.setAttribute('aria-hidden', 'true');
  if(wasOpen && fwPresetReturn && document.body.contains(fwPresetReturn)){
    const back = fwPresetReturn;
    fwPresetReturn = null;
    setTimeout(() => {
      if(back && !fwPresetModal.classList.contains('open')) back.focus({preventScroll:true});
    }, 0);
  }else if(!wasOpen){
    fwPresetReturn = null;
  }
}
function renderFwPresets(focusSelection){
  const list = $('#fwPresetList');
  if(!list) return;
  const pv = $('#fwPresetPreview');
  const paintPreview = () => { if(pv) pv.innerHTML = fwPresetPreviewHtml(fwPresets.find(x => x.id === fwPresetSel)); };
  const q = fwPresetQuery.trim().toLowerCase();
  const items = fwPresets.filter(p => !q || (p.name + ' ' + (p.note || '')).toLowerCase().indexOf(q) >= 0);
  /* 搜索过滤后选中项必须仍在可见列表里；否则预览和「用此预设创建目标」会作用到被隐藏的旧选中项 */
  if(!items.some(p => p.id === fwPresetSel)) fwPresetSel = items.length ? items[0].id : '';
  const applyBtn = $('#fwPresetApply');
  if(applyBtn) applyBtn.disabled = !fwPresetSel;
  if(!items.length){
    list.innerHTML = '<div class="fw-preset-empty">没有匹配的预设</div>';
    paintPreview();
    if(focusSelection) fwPresetFocusSelected();
    return;
  }
  list.innerHTML = items.map(p => {
    const proto = p.proto === 'Webhook' ? 'Webhook' : 'MQTT';
    const host = p.host ? p.host + ':' + p.port : '未填地址';
    const meta = proto + ' · ' + host + ' · ' + (p.send && p.send.ptChange === '是' ? '变化上报' : '固定周期');
    const acts = p.builtin ? '' : '<button type="button" data-rename="' + escHtml(p.id) + '">重命名</button><button type="button" data-del="' + escHtml(p.id) + '">删除</button>';
    return '<div class="fw-preset-item ' + (fwPresetSel === p.id ? 'sel' : '') + '" data-pid="' + escHtml(p.id) + '" tabindex="0" role="button">'
      + '<div class="fw-preset-main"><div class="fw-preset-name">' + escHtml(p.name)
      + (p.builtin ? '<span class="fw-preset-badge">内置</span>' : '<span class="fw-preset-badge">自定义</span>') + '</div>'
      + '<div class="fw-preset-meta">' + escHtml(meta) + '</div>'
      + (p.note ? '<div class="fw-preset-note">' + escHtml(p.note) + '</div>' : '') + '</div>'
      + '<div class="fw-preset-acts">' + acts + '</div></div>';
  }).join('');
  paintPreview();
  if(focusSelection) fwPresetFocusSelected();
}
/* 从选中预设创建新目标：沿用新建目标的未保存保护与命名避重，参数来自预设深拷贝 */
function fwCreateFromPreset(){
  fwFlushPresetSearch();
  const p = fwPresets.find(x => x.id === fwPresetSel);
  if(!p){ toast('请先选择一个预设'); return; }
  if(fwFormDirty() && !confirm('当前目标有未保存的修改，创建后本次修改将丢失，是否继续？')) return;
  if(fwRuleFormDirty() && !confirm('上送规则还有未保存的修改，创建后本次编辑将丢失，是否继续？')) return;
  const t = fwTargetFromPreset(p);
  let n = fwTargets.length + 1;
  while(fwTargets.some(x => x.name === '新建目标 ' + n)) n++;
  t.name = '新建目标 ' + n;
  fwTargets.push(t);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  fwCur = fwTargets.length - 1;
  fwEditRule = -1;
  closeFrDrawer();
  renderForward();
  closeFwPresetModal();
  toast('已从预设「' + p.name + '」创建目标，请补齐地址等必填项后保存');
}
/* 从当前表单「存为预设」：不要求先保存目标，直接读表单值；空地址也允许，套用时仍需填 */
function fwSaveAsPreset(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
    toast('live 模式暂不支持保存场景预设');
    return;
  }
  if(!fwTargets[fwCur]){ toast('请先新建或选中一个目标'); return; }
  const form = readFwForm();
  const target = fwTargets[fwCur];
  const opts = {};
  ['MQTT','Webhook'].forEach(k => {
    if(k === form.proto){
      /* 当前协议读未保存表单；数据格式勾选不在 FW_PROTO_GROUPS.keys 里，单独收进来 */
      const cur = Object.assign({}, form.vals);
      if(typeof fwJsonOptsFromDom === 'function') cur.optFields = fwJsonOptsFromDom();
      opts[k] = cur;
    }else{
      /* 隐藏协议不能读 DOM（那里可能为空或上一条目标的残留），取当前目标模型并深拷贝 */
      opts[k] = JSON.parse(JSON.stringify(targetOpts(target, k)));
    }
  });
  const p = normFwPreset({
    id: 'fp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
    name: '自定义预设 ' + (fwPresets.filter(x => !x.builtin).length + 1),
    builtin:false, proto:form.proto, host:form.host, port:form.port,
    opts:opts,
    send:form.send, note:'从目标「' + form.name + '」存为预设'
  });
  const name = prompt('存为场景预设（可稍后在「场景预设」里重命名）', p.name);
  if(name === null) return;
  const v = fwPresetCleanName(name);
  if(!v){ toast('名称不能为空'); return; }
  if(fwPresetNameTaken(v)){ toast('已有同名预设，请换一个名字'); return; }
  p.name = v;
  fwPresets.push(p);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  toast('已存为预设「' + p.name + '」（不含用户名 / 密码 / Token）');
}
/* 预设导出 / 导入：只处理自定义预设，内置预设随代码版本走 */
function fwExportPresets(){
  const customs = fwPresets.filter(p => !p.builtin);
  if(!customs.length){ toast('没有可导出的自定义预设'); return; }
  const cfg = {schema:FW_PRESET_SCHEMA, exportedAt:new Date().toISOString(), presets:customs};
  const blob = new Blob([JSON.stringify(cfg, null, 2)], {type:'application/json'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = '北向场景预设_' + Date.now() + '.json';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已导出 ' + customs.length + ' 个自定义预设');
}
function fwImportPresets(text){
  let cfg;
  try{ cfg = JSON.parse(text); }catch(e){ toast('文件不是合法 JSON'); return; }
  if(!cfg || cfg.schema !== FW_PRESET_SCHEMA || !Array.isArray(cfg.presets)){
    toast('不是北向场景预设文件'); return;
  }
  const incoming = cfg.presets.map(p => normFwPreset(Object.assign({}, p, {builtin:false})))
    .filter(p => p && p.name);
  if(!incoming.length){ toast('文件里没有有效预设'); return; }
  let added = 0;
  incoming.forEach(p => {
    p.name = fwPresetImportName(p.name);
    p.id = 'fp-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6) + '-' + added;
    fwPresets.push(p); added++;
  });
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  renderFwPresets();
  toast('已导入 ' + added + ' 个自定义预设');
}

$('#fwPresetOpen').addEventListener('click', () => openFwPresetModal());
$('#fwSavePreset').addEventListener('click', fwSaveAsPreset);
$('#fwPresetApply').addEventListener('click', fwCreateFromPreset);
$('#fwPresetX').addEventListener('click', closeFwPresetModal);
$('#fwPresetCancel').addEventListener('click', closeFwPresetModal);
fwPresetModal.addEventListener('click', e => { if(e.target === fwPresetModal) closeFwPresetModal(); });
fwPresetModal.addEventListener('keydown', e => {
  if(e.key === 'Escape'){
    e.preventDefault();
    e.stopPropagation();
    closeFwPresetModal();
    return;
  }
  if(e.key !== 'Tab') return;
  const focusables = fwPresetFocusables();
  if(!focusables.length) return;
  const first = focusables[0], last = focusables[focusables.length - 1];
  if(e.shiftKey && document.activeElement === first){ e.preventDefault(); last.focus(); }
  else if(!e.shiftKey && document.activeElement === last){ e.preventDefault(); first.focus(); }
});
/* 列表选中 / 操作后重新渲染可能把焦点落到 body：从文档层兜底 Esc 与 Tab，避免焦点陷阱失效 */
document.addEventListener('keydown', e => {
  if(!fwPresetModal.classList.contains('open')) return;
  if(fwPresetModal.contains(document.activeElement)) return;
  if(e.key === 'Escape'){ e.preventDefault(); closeFwPresetModal(); return; }
  if(e.key !== 'Tab') return;
  const focusables = fwPresetFocusables();
  if(!focusables.length) return;
  e.preventDefault();
  (e.shiftKey ? focusables[focusables.length - 1] : focusables[0]).focus();
});
$('#fwPresetList').addEventListener('click', e => {
  const rn = e.target.closest('[data-rename]');
  if(rn){ e.stopPropagation(); fwPresetRename(rn.dataset.rename); return; }
  const del = e.target.closest('[data-del]');
  if(del){ e.stopPropagation(); fwPresetDelete(del.dataset.del); return; }
  const item = e.target.closest('.fw-preset-item');
  if(item){ fwPresetSel = item.dataset.pid; renderFwPresets(true); }
});
$('#fwPresetList').addEventListener('keydown', e => {
  const item = e.target.closest('.fw-preset-item');
  if(!item || e.target !== item) return;     /* 内部按钮自行处理 Enter / Space */
  if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); item.click(); }
});
$('#fwPresetSearch').addEventListener('input', e => {
  fwPresetQuery = e.target.value;
  clearTimeout(fwPresetSearchTimer);
  fwPresetSearchTimer = setTimeout(() => {
    fwPresetSearchTimer = 0;
    renderFwPresets();
  }, 150);
});
$('#fwPresetExport').addEventListener('click', fwExportPresets);
$('#fwPresetImport').addEventListener('click', () => $('#fwPresetFile').click());
$('#fwPresetFile').addEventListener('change', e => {
  const f = e.target.files && e.target.files[0];
  if(!f) return;
  const r = new FileReader();
  r.onload = () => fwImportPresets(String(r.result || ''));
  r.readAsText(f);
  e.target.value = '';
});
$('#fwPresetReset').addEventListener('click', () => {
  const n = fwPresets.filter(p => !p.builtin).length;
  if(!n){ toast('当前没有自定义预设'); return; }
  if(!confirm('删除全部 ' + n + ' 个自定义预设，恢复为内置预设？此操作不可撤销。')) return;
  fwPresets.length = 0;
  FW_PRESET_BUILTIN.forEach(p => fwPresets.push(normFwPreset(p)));
  fwPresetSel = '';
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  renderFwPresets();
  toast('已恢复内置预设');
});

/* 新建目标：真正往数据模型里加一条并选中它（此前只弹 toast，什么都没建） */
$('#fwNew').addEventListener('click', () => {
  /* 新建目标会选中新目标：当前目标 / 规则表单的未保存修改先确认，避免无提示丢失 */
  if(fwFormDirty() && !confirm('当前目标有未保存的修改，新建目标后将丢失，是否继续？')) return;
  if(fwRuleFormDirty() && !confirm('上送规则还有未保存的修改，新建目标后将丢失，是否继续？')) return;
  /* 默认名要避开已存在的目标：删过目标后 length+1 会撞名，新建即被重名校验卡住 */
  let n = fwTargets.length + 1;
  while(fwTargets.some(x => x.name === '新建目标 ' + n)) n++;
  const t = {name:'新建目标 ' + n, proto:'MQTT', host:'',
    port:'', on:false, state:'待连接', opts:{}, send:Object.assign({}, FW_SEND_DEFAULT), rules:[]};
  /* 地址 / 客户端 ID / Topic / 账号等留空，由用户按现场填写 */
  t.opts.MQTT = blankProtoOpts('MQTT');
  fwTargets.push(t);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  fwCur = fwTargets.length - 1;
  fwEditRule = -1;
  closeFrDrawer();
  renderForward();
  toast(`已新建上送目标「${t.name}」，请配置参数后保存`);
});
/* 删除指定目标：卡片快捷删除与「目标与参数」页签的「删除目标」按钮共用这一套，
   连同其下上送规则一起移除；删的是当前目标才关闭规则编辑表单，避免误丢别的目标的未存改动 */
function fwDeleteTarget(idx){
  const t = fwTargets[idx];
  if(!t) return;
  const n = (t.rules || []).length;
  const msg = n
    ? `目标「${t.name}」下有 ${n} 条上送规则，删除后一并移除，确定继续？`
    : `确定删除目标「${t.name}」？`;
  if(!confirm(msg)) return;
  fwTargets.splice(idx, 1);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  if(frDraft && idx < frDraft.cur) frDraft.cur--;   /* 草稿归属目标索引跟着前移 */
  if(idx < fwCur){
    fwCur--;                                   /* 删的是前面的目标：选中索引前移，仍指向原目标 */
  }else if(idx === fwCur){
    fwEditRule = -1;
    closeFrDrawer();
    fwCur = Math.max(0, Math.min(idx, fwTargets.length - 1));
  }
  renderForward();
  toast(`已删除目标「${t.name}」`);
}
/* 「目标与参数」页签的删除按钮：删当前选中的目标 */
$('#fwDel').addEventListener('click', () => fwDeleteTarget(fwCur));
/* 报文预览要遍历当前设备全部测点并序列化 JSON：输入类事件统一防抖 150ms，避免每个按键都整段重算 */
let fwFmtTimer = 0;
function renderFwFmtSoon(){
  clearTimeout(fwFmtTimer);
  fwFmtTimer = setTimeout(() => renderFwFmt(), 150);
}
/* MQTT 数据格式示例：客户端 ID 变化时同步 gwId 与 Topic；改报警主题时预览的报警 Topic 也要跟着变 */
$('#fwMqttClientId').addEventListener('input', renderFwFmtSoon);
$('#fwMqttAlarmTopic').addEventListener('input', renderFwFmtSoon);
/* Webhook 请求预览：路径 / 方法 / 类型 / 认证 / 请求头 / 成功判定 / 主机端口改动即时刷新（不必先保存） */
['fwHookPath', 'fwHookAlarmPath', 'fwHookMethod', 'fwHookCt', 'fwHookAuth', 'fwHookToken', 'fwHookHeader',
 'fwHookOkCode', 'fwHookOkBody', 'fwHookRetry', 'fwHost', 'fwPort'].forEach(id => {
  const el = $('#' + id); if(!el) return;
  el.addEventListener('input', renderFwFmtSoon);
  el.addEventListener('change', renderFwFmtSoon);
});
/* 断点续传开关：预览下方的补传说明跟着切换 */
$('#fwMqttResume').addEventListener('change', renderFwFmtSoon);
/* 补传主题：预览的 Topic 行要区分实时 / 补传 */
$('#fwMqttResumeTopic').addEventListener('input', renderFwFmtSoon);
/* 可选字段勾选：只即时重绘示例（预览跟随勾选）；勾选状态与其它字段一样亮「未保存」，点保存才写回目标 opts */
FW_JSON_OPTIONAL.forEach(k => {
  const el = $('#' + FW_JSON_OPT_IDS[k]);
  if(el) el.addEventListener('change', () => renderFwFmt());
});
/* 变化上报 / 断点续传 / Clean Session / Webhook 失败重试开关：切换后派发 change，联动死区 / 缓存 / 预览 / 未保存标记；隐藏域保留原值口径 */
[['fwPtChange', 'fwPtChangeSw', '是', '否'],
 ['fwMqttResume', 'fwMqttResumeSw', '启用', '停用'],
 ['fwMqttClean', 'fwMqttCleanSw', '启用', '停用'],
 ['fwHookRetry', 'fwHookRetrySw', '重试', '不重试']].forEach(([inputId, btnId, onVal, offVal]) => {
  const btn = $('#' + btnId), inp = $('#' + inputId);
  if(!btn || !inp) return;
  btn.addEventListener('click', () => {
    inp.value = inp.value === onVal ? offVal : onVal;
    syncFwSwitches();
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
});
syncFwSwitches();
/* 变化上报切换时联动死区 / 保底周期可用性，并刷新补传自检与预览说明 */
$('#fwPtChange').addEventListener('change', () => { syncFwDead(); updateFwResumeCheck(); renderFwFmtSoon(); refreshFwDirty(); });
/* 变化触发方式切换：更新作用域 / 周期 / 保底提示、补传自检与预览，并亮「未保存」 */
$('#fwPtTrig').addEventListener('change', () => { syncFwDead(); updateFwResumeCheck(); renderFwFmtSoon(); refreshFwDirty(); });
['fwPtCycle', 'fwPtFallback'].forEach(id => {
  const el = $('#' + id); if(!el) return;
  el.addEventListener('input', () => { syncFwDead(); updateFwResumeCheck(); renderFwFmtSoon(); });
});
/* 导入配置后刷新转发页（目标数组已被导入逻辑原地替换） */
function refreshForwardAfterImport(){
  fwCur = 0;
  fwEditRule = -1;
  closeFrDrawer();
  renderForward();
}
/* 切换转发协议：只把当前协议字段暂存到目标 opts，不校验公共字段 / 旧协议；
   新建目标可以先选 Webhook 再填主机与回调路径，保存 / 检查表单时才统一校验。
   公共字段不重绘，继续留在 DOM 里，切协议不会把它们冲掉 */
$('#fwProto').addEventListener('change', () => {
  const prev = fwProtoNow;
  const next = $('#fwProto').value;
  if(next === prev) return;
  const t = fwTargets[fwCur];
  if(!t){ $('#fwProto').value = prev; return; }
  stashFwProtoFields(t, prev);
  fwProtoNow = next;
  fillFwProtoFields(t, next);
  applyFwProto(next);
  renderFwFmt();
  clearFwFormError();
  refreshFwDirty();
});
/* 认证方式变化时，用户名密码 / Token 字段随之显隐 */
$('#fwMqttAuth').addEventListener('change', () => applyFwProto(fwProtoNow));
$('#fwHookAuth').addEventListener('change', () => applyFwProto(fwProtoNow));
/* 传输加密切换：证书行 / 提示随之显隐；协议版本与加密方式影响预览说明。
   端口未被手改过时按默认端口跟随：不加密 1883 ↔ 加密 8883；手改过端口后不再覆盖 */
$('#fwMqttTls').addEventListener('change', () => {
  const tls = $('#fwMqttTls').value, portEl = $('#fwPort');
  if(!fwPortTouched && portEl){
    const p = String(portEl.value || '').trim();
    if(tls === '不加密' && p === '8883') portEl.value = '1883';
    else if(tls !== '不加密' && p === '1883') portEl.value = '8883';
  }
  applyFwProto(fwProtoNow);
  renderFwFmtSoon();
  refreshFwDirty();
});
/* 端口手改标记：只用于决定 TLS 切换时能否自动跟随，不改变端口本身的值 */
$('#fwPort').addEventListener('input', () => { fwPortTouched = true; });
/* Webhook 连接加密切换：显式 HTTPS 校验方式 / 证书行随之显隐；端口未手改时 80 ↔ 443 自动跟随；
   HTTPS 方案由所选加密方式决定，不再靠端口号猜测 */
$('#fwHookTls').addEventListener('change', () => {
  const tls = $('#fwHookTls').value, portEl = $('#fwPort');
  const https = tls.indexOf('HTTPS') === 0;
  if(!fwPortTouched && portEl){
    const p = String(portEl.value || '').trim();
    if(https && p === '80') portEl.value = '443';
    else if(!https && p === '443') portEl.value = '80';
  }
  applyFwProto(fwProtoNow);
  renderFwFmtSoon();
  refreshFwDirty();
});
/* 发送参数实时估算：超时 / 重试次数 / 重试间隔任一改动都刷新最坏耗时提示 */
['fwSendTimeout', 'fwSendRetry', 'fwSendRetryGap'].forEach(id => {
  const el = $('#' + id);
  if(el) el.addEventListener('input', updateFwSendEst);
});
/* 单报文上限影响数据格式预览里的拆分提示，实时刷新 */
['fwSendMaxPts', 'fwSendMaxBytes'].forEach(id => {
  const el = $('#' + id);
  if(el) el.addEventListener('input', renderFwFmtSoon);
});
updateFwSendEst();
$('#fwMqttVer').addEventListener('change', renderFwFmtSoon);
$('#fwMqttClean').addEventListener('change', renderFwFmtSoon);
/* 断点续传开关：联动缓存字段的可用状态与说明文案 */
$('#fwMqttResume').addEventListener('change', () => applyFwProto(fwProtoNow));
/* 补传自检跟随缓存上限 / 补传速率实时刷新；一键把补传速率设为建议值 */
['fwMqttResumeMax', 'fwMqttResumeRate'].forEach(id => {
  const el = $('#' + id); if(!el) return;
  el.addEventListener('input', updateFwResumeCheck);
  el.addEventListener('change', updateFwResumeCheck);
});
$('#fwResumeSuggest').addEventListener('click', () => {
  const btn = $('#fwResumeSuggest'), rateEl = $('#fwMqttResumeRate');
  const v = Number(btn.dataset.rate || '');
  if(!rateEl || !(v > 0)) return;
  rateEl.value = String(v);
  rateEl.dispatchEvent(new Event('input', { bubbles: true }));
  rateEl.dispatchEvent(new Event('change', { bubbles: true }));
  updateFwResumeCheck();
  toast(`补传速率已按当前规则建议改为 ${v} 条 / 秒，记得点保存`);
});
/* 保存：把表单真正写回数据模型，并重绘卡片列表让改动可见 */
$('#fwSave').addEventListener('click', () => {
  /* commitFwForm 内部已在表单里展示错误并定位字段，这里只处理成功后的重绘 */
  const r = commitFwForm();
  if(!r.ok) return;
  renderForward();
  toast(`目标「${r.t.name}」参数已保存`);
});
/* 检查表单：只做本地字段校验，不写模型、不改连接状态。
   真实连通性必须由网关后端返回，否则按钮名会让人误以为已经连上。
   结果写进表单顶部结果条并保留，失败时滚到并聚焦出问题的字段，不用靠 3 秒就消失的 toast。 */
$('#fwTest').addEventListener('click', () => {
  const bar = $('#fwTestBar');
  const r = validateFwForm();
  clearFwFormError();
  if(!r.ok){
    bar.className = 'fw-testbar err';
    bar.textContent = r.msg + '。改完后再点一次「检查表单」。';
    bar.hidden = false;
    fwMarkField(r.field, r.msg);
    return;
  }
  bar.className = 'fw-testbar ok';
  bar.textContent = `「${r.name}」表单检查通过：${r.proto} ${r.host}:${r.port}。未发起真实连接，连通性以网关后端返回为准。`;
  bar.hidden = false;
});
/* 连通测试：只校验主机与端口，再做一次带等待反馈的模拟探测。
   静态页面发不了 ICMP / TCP，结果明确标注「模拟」；
   真实连通性由网关后端探测后返回，避免按钮名让人误以为已经连上。 */
$('#fwPing').addEventListener('click', () => {
  const bar = $('#fwTestBar'), btn = $('#fwPing');
  if(!bar || !btn || btn.disabled) return;
  const host = $('#fwHost').value.trim();
  const port = $('#fwPort').value.trim();
  clearFwFormError();
  if(!host || !isFwHostText(host) || !hostOk(port)){
    const field = (!host || !isFwHostText(host)) ? 'fwHost' : 'fwPort';
    const msg = !host ? '主机地址不能为空'
      : !isFwHostText(host) ? '主机地址需为 IPv4 或域名，如 192.168.1.200'
      : '端口号必须是 1-65535 的数字';
    bar.className = 'fw-testbar err';
    bar.textContent = msg + '。请先填写正确的目标 IP / 域名与端口。';
    bar.hidden = false;
    fwMarkField(field, msg);
    return;
  }
  const seq = ++fwPingSeq;
  btn.disabled = true;
  bar.className = 'fw-testbar busy';
  bar.textContent = `正在测试 ${host}:${port} 连通性…（模拟）`;
  bar.hidden = false;
  setTimeout(() => {
    btn.disabled = false;
    if(seq !== fwPingSeq) return;
    if(host !== $('#fwHost').value.trim() || port !== $('#fwPort').value.trim()) return;
    const t = fwTargets[fwCur];
    if(!t || t.on === false){
      bar.className = 'fw-testbar err';
      bar.textContent = `「${t ? t.name : '当前目标'}」已停用，未发起连通测试（模拟）。启用后再测试；实际连通性以网关后端返回为准。`;
      return;
    }
    const ms = fwPingLatency(host, port);
    bar.className = 'fw-testbar ok';
    bar.textContent = `连通测试通过（模拟）· ${host}:${port} · 往返 ${ms} ms，端口可连接。静态原型不发送 ICMP / TCP 包，真实结果由网关后端返回。`;
  }, 650);
});
/* 证书路径字段：注明路径在网关设备上，并挂「选择…」快捷入口。
   静态原型不读设备文件系统，但可一键填入网关常见路径，仍允许手动输入；菜单同时展示路径口径说明 */
const FW_CERT_PATHS = {
  fwMqttCaCert:     ['/etc/gateway/ca.pem', '/etc/ssl/certs/ca-certificates.crt'],
  fwMqttClientCert: ['/etc/gateway/client.pem', '/etc/gateway/client.crt'],
  fwMqttClientKey:  ['/etc/gateway/client.key'],
  fwHookCaCert:     ['/etc/gateway/ca.pem', '/etc/ssl/certs/ca-certificates.crt'],
  fwHookClientCert: ['/etc/gateway/client.pem', '/etc/gateway/client.crt'],
  fwHookClientKey:  ['/etc/gateway/client.key']
};
(function initFwCertPickers(){
  let openMenu = null;
  const closeMenu = () => { if(openMenu){ openMenu.hidden = true; openMenu = null; } };
  Object.keys(FW_CERT_PATHS).forEach(id => {
    const inp = $('#' + id);
    if(!inp || inp.dataset.certPick) return;
    inp.dataset.certPick = '1';
    const wrap = document.createElement('span');
    wrap.className = 'fw-cert-wrap';
    inp.parentNode.insertBefore(wrap, inp);
    wrap.appendChild(inp);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'fw-cert-pick';
    btn.textContent = '选择…';
    btn.title = '从网关设备常用路径中选择；路径指网关设备上的本地文件';
    btn.setAttribute('aria-label', '选择证书路径');
    const menu = document.createElement('div');
    menu.className = 'fw-cert-menu';
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    FW_CERT_PATHS[id].forEach(p => {
      const it = document.createElement('button');
      it.type = 'button';
      it.className = 'fw-cert-opt';
      it.setAttribute('role', 'menuitem');
      it.textContent = p;
      it.addEventListener('click', e => {
        e.stopPropagation();
        inp.value = p;
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(new Event('change', { bubbles: true }));
        closeMenu();
        inp.focus();
      });
      menu.appendChild(it);
    });
    const tip = document.createElement('div');
    tip.className = 'fw-cert-tip';
    tip.textContent = '路径指网关设备上的本地文件；可直接点选常用路径或手动填写';
    menu.appendChild(tip);
    menu.addEventListener('click', e => e.stopPropagation());
    wrap.appendChild(btn);
    wrap.appendChild(menu);
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const willOpen = menu.hidden;
      closeMenu();
      if(willOpen){ menu.hidden = false; openMenu = menu; }
    });
  });
  document.addEventListener('click', closeMenu);
  document.addEventListener('keydown', e => { if(e.key === 'Escape') closeMenu(); });
})();
/* 表单任何输入都重算「未保存」标记；上一次的错误 / 校验结果在修改后已过期，一并收起 */
['input', 'change'].forEach(evt => {
  $('#fwPaneCfg').addEventListener(evt, () => {
    /* 修改地址 / 端口后，正在进行的 Ping 结果已过期：丢弃回调并复位按钮 */
    fwPingSeq++;
    const pingBtn = $('#fwPing');
    if(pingBtn) pingBtn.disabled = false;
    refreshFwDirty();
    clearFwFormError();
    const bar = $('#fwTestBar');
    if(bar) bar.hidden = true;
  });
});
/* 规则表单任意改动都同步「未保存」标记（字段很多，统一挂在表单上） */
$('#fwRuleForm').addEventListener('input', syncFrDirty);
$('#fwRuleForm').addEventListener('change', syncFrDirty);
/* 长表单折叠：点分段标题即可收起该段；「高级设置」与断点续传是低频配置，默认收起缩短首屏。
   标题做成可聚焦的分组条（role=button + aria-expanded），键盘 Enter / Space 同样可开合 */
$$('#fwPaneCfg .fp-fsec').forEach(sec => {
  if(/数据格式/.test(sec.textContent)) return;
  sec.classList.add('fw-fold');
  sec.setAttribute('role', 'button');
  sec.setAttribute('tabindex', '0');
  sec.setAttribute('aria-expanded', 'true');
  sec.title = '点击收起 / 展开本组字段';
  const ic = document.createElement('span');
  ic.className = 'fw-fold-ic';
  ic.setAttribute('aria-hidden', 'true');
  ic.textContent = '⌄';
  sec.appendChild(ic);
  const setClosed = closed => {
    sec.classList.toggle('closed', closed);
    sec.setAttribute('aria-expanded', closed ? 'false' : 'true');
    /* 只收起本段自己的字段行：遇到下一个分段标题、测试结果条或协议分组（.fp-pgroup）就停，
       否则「测点上送节奏」这类位于 .fp-form 末尾的分段会把后面的 MQTT / Webhook 分组一起隐藏 */
    let n = sec.nextElementSibling;
    while(n && !n.classList.contains('fp-fsec') && !n.classList.contains('fw-testbar') && !n.classList.contains('fp-pgroup')){
      n.style.display = closed ? 'none' : '';
      n = n.nextElementSibling;
    }
  };
  const toggle = () => setClosed(!sec.classList.contains('closed'));
  if(/高级设置|断点续传/.test(sec.textContent)) setClosed(true);
  sec.addEventListener('click', toggle);
  sec.addEventListener('keydown', e => {
    if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); toggle(); }
  });
});

/* ===== P2-B：live 北向单目标视图（mqtt / webhook 配置 + 状态 + 死信 + 上行模板） =====
   后端实时模式只有全局 mqtt / webhook 单目标配置与 /api/uplink/* 模板能力；
   多目标 / 规则 / 场景预设仅离线演示保留。所有保存走 GET /api/config → 校验 → POST /api/config。 */
const fwLive = {
  config: null, status: null, dead: null, uplink: null, vars: null, history: null,
  at: 0, loading: null, loadError: '',
  deadProtocol: 'http',
  whTest: null, whResult: null,
  upEnabled: null, upTemplate: null, upVarsText: '', upResult: null,
  upHist: null
};
function fwLiveEsc(v){
  if(typeof escHtml === 'function') return escHtml(v == null ? '' : String(v));
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function fwLiveFmtTs(ms){
  if(!ms || !isFinite(Number(ms))) return '—';
  const d = new Date(Number(ms)), p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function fwLiveDefaultVars(){
  const now = Date.now();
  return JSON.stringify({
    timestamp_ms: now, timestamp_iso: new Date(now).toISOString(), source_ts: now,
    device_id: 'dev_demo', device_name: '演示设备', device_group: 'line1',
    point_id: 'p1', point_name: '电压', unit: 'V', value: 220.5, raw_value: 2205,
    quality_code: 0, quality_text: 'good', quality_reason: '', stale_count: 0
  }, null, 2);
}
function fwLiveEnsureLoaded(force){
  if(!(typeof GwApi !== 'undefined' && GwApi.mode === 'live')) return Promise.resolve();
  const now = Date.now();
  if(!force && fwLive.at && (now - fwLive.at) < 5000) return Promise.resolve();
  if(fwLive.loading) return fwLive.loading;
  fwLive.loadError = '';
  fwLive.loading = (async () => {
    try{
      const [config, status, dead, uplink, vars, history] = await Promise.all([
        GwApi.getConfig().catch(() => null),
        GwApi.getNorthStatus().catch(() => null),
        GwApi.getDeadLetters({ protocol: fwLive.deadProtocol, limit: 50 }).catch(() => null),
        GwApi.getUplinkConfig().catch(() => null),
        GwApi.getUplinkVars().catch(() => null),
        GwApi.getUplinkHistory(20).catch(() => null)
      ]);
      if(config) fwLive.config = config;
      fwLive.status = status;
      fwLive.dead = dead;
      if(uplink){
        fwLive.uplink = uplink;
        if(fwLive.upTemplate === null) fwLive.upTemplate = uplink.template || '';
        if(fwLive.upEnabled === null) fwLive.upEnabled = !!uplink.enabled;
      }
      fwLive.vars = vars;
      fwLive.history = history;
      fwLive.at = Date.now();
    }catch(err){
      fwLive.loadError = (err && err.message) || '加载失败';
      fwLive.at = Date.now();
    }finally{
      fwLive.loading = null;
    }
  })();
  return fwLive.loading;
}
function fwLiveHeaderLines(headers){
  return Object.keys(headers || {}).map(k => k + ': ' + headers[k]).join('\n');
}
function fwLiveParseHeaderLines(text){
  const out = {};
  String(text || '').split(/\r?\n/).forEach(line => {
    const t = line.trim();
    if(!t) return;
    const i = t.indexOf(':');
    if(i <= 0) throw new Error('请求头格式应为 Key: Value，当前行：' + t);
    const k = t.slice(0, i).trim(), v = t.slice(i + 1).trim();
    if(!k) throw new Error('请求头名称不能为空');
    out[k] = v;
  });
  return out;
}
function fwLiveConfigBase(cfg){
  return JSON.parse(JSON.stringify(cfg || {}));
}
async function fwLiveValidateAndSave(next, okMsg){
  const tpls = await GwApi.getTemplates().catch(() => []);
  const names = (Array.isArray(tpls) ? tpls : []).map(t => t && t.name).filter(Boolean);
  const vr = await GwApi.validateConfig(next, names);
  if(vr && vr.valid === false){
    const issue = (vr.issues || []).filter(i => i && i.level === 'error')[0];
    throw new Error(issue ? (issue.message || issue.code || '校验失败') : '配置校验未通过');
  }
  await GwApi.saveConfig(next);
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.reloadRemoteCfg) await GwLiveBridge.reloadRemoteCfg();
  if(typeof toast === 'function') toast(okMsg || '已保存并热重载');
}
async function fwLiveSaveMqtt(){
  const sec = document.querySelector('.fp[data-fp="forward"]');
  if(!sec || fwLiveBusy) return;
  const val = id => String((sec.querySelector('#' + id) || {}).value || '').trim();
  const enabled = val('fwlMqttEnabled') === '1';
  const broker = val('fwlMqttBroker');
  const topic = val('fwlMqttTopic');
  if(enabled && !broker){ toast('启用 MQTT 时必须填写 broker 地址'); return; }
  if(!broker){ toast('broker 地址不能为空'); return; }
  if(!topic){ toast('发布主题 Topic 不能为空'); return; }
  const interval = Number(val('fwlMqttInterval'));
  if(!isFinite(interval) || interval < 1){ toast('批量上送周期必须是 >=1 的整数秒'); return; }
  const qos = Number(val('fwlMqttQos'));
  if(qos !== 1){ toast('后端上行固定 QoS1（配置 0/2 会被校验拒绝），请选择 QoS 1'); return; }
  const kaRaw = val('fwlMqttKeep');
  const keepAlive = kaRaw === '' ? null : Number(kaRaw);
  if(keepAlive !== null && (!isFinite(keepAlive) || keepAlive < 1)){ toast('心跳周期必须是正整数秒或留空'); return; }
  fwLiveBusy = true;
  const btn = sec.querySelector('#fwlMqttSave'); if(btn){ btn.disabled = true; btn.textContent = '保存中…'; }
  try{
    const cfg = await GwApi.getConfig();
    const next = fwLiveConfigBase(cfg);
    next.mqtt = Object.assign({}, next.mqtt || {});
    next.mqtt.enabled = enabled;
    next.mqtt.broker = broker;
    next.mqtt.topic = topic;
    next.mqtt.publish_interval = Math.round(interval);
    next.mqtt.qos = qos;
    next.mqtt.keep_alive = keepAlive;
    const user = val('fwlMqttUser');
    next.mqtt.username = user === '' ? null : user;
    const pass = val('fwlMqttPass');
    if(pass !== '') next.mqtt.password = pass;   /* 留空保留后端原值/脱敏占位（由后端还原） */
    if(!confirm('保存 MQTT 配置将整包写回并触发热重载，确定继续？')) return;
    await fwLiveValidateAndSave(next, 'MQTT 配置已保存并热重载');
    fwLive.upResult = null;
    await fwLiveEnsureLoaded(true);
    renderForwardLive();
  }catch(err){
    toast('保存 MQTT 配置失败：' + ((err && err.message) || '未知错误'));
    if(btn){ btn.disabled = false; btn.textContent = '保存 MQTT 配置'; }
  }finally{
    fwLiveBusy = false;
    if(btn && document.body.contains(btn)){ btn.disabled = false; btn.textContent = '保存 MQTT 配置'; }
  }
}
async function fwLiveSaveWebhook(){
  const sec = document.querySelector('.fp[data-fp="forward"]');
  if(!sec || fwLiveBusy) return;
  const val = id => String((sec.querySelector('#' + id) || {}).value || '').trim();
  const enabled = val('fwlWhEnabled') === '1';
  const url = val('fwlWhUrl');
  if(enabled && !/^https?:\/\//i.test(url)){ toast('启用 Webhook 时 URL 必须以 http:// 或 https:// 开头'); return; }
  if(url && !/^https?:\/\//i.test(url)){ toast('Webhook URL 必须以 http:// 或 https:// 开头'); return; }
  const timeout = Number(val('fwlWhTimeout'));
  const batch = Number(val('fwlWhBatch'));
  const interval = Number(val('fwlWhInterval'));
  const retries = Number(val('fwlWhRetries'));
  if(!isFinite(timeout) || timeout < 1) { toast('请求超时必须 >=1 秒'); return; }
  if(!isFinite(batch) || batch < 1) { toast('单批条数必须 >=1'); return; }
  if(!isFinite(interval) || interval < 1) { toast('上报间隔必须 >=1 毫秒'); return; }
  if(!isFinite(retries) || retries < 0) { toast('重试次数必须 >=0'); return; }
  let headers;
  try{ headers = fwLiveParseHeaderLines((sec.querySelector('#fwlWhHeaders') || {}).value || ''); }
  catch(e){ toast(e.message); return; }
  fwLiveBusy = true;
  const btn = sec.querySelector('#fwlWhSave'); if(btn){ btn.disabled = true; btn.textContent = '保存中…'; }
  try{
    const cfg = await GwApi.getConfig();
    const next = fwLiveConfigBase(cfg);
    next.webhook = Object.assign({}, next.webhook || {}, {
      enabled: enabled, url: url, headers: headers,
      timeout_secs: Math.round(timeout), batch_size: Math.round(batch),
      interval_ms: Math.round(interval), max_retries: Math.round(retries)
    });
    if(!confirm('保存 Webhook 配置将整包写回并触发热重载，确定继续？')) return;
    await fwLiveValidateAndSave(next, 'Webhook 配置已保存并热重载');
    await fwLiveEnsureLoaded(true);
    renderForwardLive();
  }catch(err){
    toast('保存 Webhook 配置失败：' + ((err && err.message) || '未知错误'));
    if(btn){ btn.disabled = false; btn.textContent = '保存 Webhook 配置'; }
  }finally{
    fwLiveBusy = false;
    if(btn && document.body.contains(btn)){ btn.disabled = false; btn.textContent = '保存 Webhook 配置'; }
  }
}
async function fwLiveTestWebhook(){
  const sec = document.querySelector('.fp[data-fp="forward"]');
  if(!sec || fwLiveBusy) return;
  const val = id => String((sec.querySelector('#' + id) || {}).value || '');
  const url = val('fwlWhTestUrl').trim();
  const method = val('fwlWhTestMethod') || 'POST';
  const body = val('fwlWhTestBody');
  if(!/^https?:\/\//i.test(url)){ toast('测试 URL 必须以 http:// 或 https:// 开头'); return; }
  let headers;
  try{ headers = fwLiveParseHeaderLines(val('fwlWhTestHeaders')); }
  catch(e){ toast(e.message); return; }
  fwLive.whTest = { url: url, method: method, headers: val('fwlWhTestHeaders'), body: body };
  const box = sec.querySelector('#fwlWhTestResult');
  if(box) box.innerHTML = '<div class="fp-hint">正在发送 Webhook 测试请求…</div>';
  try{
    const res = await GwApi.testWebhook({ url: url, method: method, headers: headers, body: body });
    fwLive.whResult = res;
    if(box) box.innerHTML = fwLiveWhResultHtml(res);
    toast(res && res.ok ? 'Webhook 测试成功：HTTP ' + res.status + '（' + res.latency + ' ms）' : 'Webhook 测试失败：' + ((res && res.error) || ('HTTP ' + (res && res.status))));
  }catch(err){
    if(box) box.innerHTML = '<div class="fp-empty">Webhook 测试请求失败：' + fwLiveEsc((err && err.message) || '未知错误') + '</div>';
    toast('Webhook 测试失败：' + ((err && err.message) || '未知错误'));
  }
}
function fwLiveWhResultHtml(res){
  if(!res) return '';
  const ok = !!res.ok;
  const body = String(res.response_body || '').slice(0, 2000);
  const hs = res.response_headers ? Object.keys(res.response_headers).map(k => k + ': ' + res.response_headers[k]).join('\n') : '';
  return `<div class="fp-hint ${ok ? '' : 'pt-warn'}" style="margin-top:8px">HTTP ${fwLiveEsc(res.status)} ${fwLiveEsc(res.status_text || '')} · ${fwLiveEsc(res.latency || 0)} ms${res.error ? ' · ' + fwLiveEsc(res.error) : ''}</div>`
    + (body ? `<pre style="max-height:120px;overflow:auto;background:#F8FAFC;border:1px solid var(--line);border-radius:6px;padding:6px 8px;font-size:11px;white-space:pre-wrap;word-break:break-all">${fwLiveEsc(body)}</pre>` : '')
    + (hs ? `<details style="font-size:11px;margin-top:4px"><summary>响应头</summary><pre style="white-space:pre-wrap">${fwLiveEsc(hs)}</pre></details>` : '');
}
function fwLiveStatusHtml(){
  const st = fwLive.status;
  if(!st) return '<div class="fp-empty">未获取到北向状态（/api/north/status 不可用）</div>';
  const agg = st.aggregated || {};
  const chs = Array.isArray(st.channels) ? st.channels : [];
  const rows = chs.map(c => {
    const ex = c.extra || {};
    const extra = c.name === 'mqtt'
      ? ('broker ' + (ex.broker || '—') + (ex.circuit_open ? ' · 断路器开启' : ''))
      : ('url ' + (ex.url || '—') + ' · 成功 ' + (ex.success_count || 0) + ' / 失败 ' + (ex.failed_count || 0));
    const cc = c.connected === true ? 'pt-res-ok' : (c.enabled ? 'pt-res-warn' : '');
    return `<tr><td>${fwLiveEsc(c.name)}</td><td>${fwLiveEsc(c.type || '—')}</td><td>${c.enabled ? '启用' : '停用'}</td>`
      + `<td class="${cc}">${c.enabled ? (c.connected === true ? '已连接' : (c.connected === false ? '未连接' : '—')) : '未启用'}</td>`
      + `<td class="num">${fwLiveEsc(String(c.queue_length === undefined ? '—' : c.queue_length))}</td>`
      + `<td title="${fwLiveEsc(extra + (ex.last_error ? ' · 错误：' + ex.last_error : ''))}">${fwLiveEsc(extra)}${ex.last_error ? ' · ' + fwLiveEsc(String(ex.last_error).slice(0, 40)) : ''}</td></tr>`;
  }).join('') || '<tr><td colspan="6"><div class="fp-empty">后端未返回北向通道</div></td></tr>';
  const healthy = st.healthy === true;
  return `<div class="pt-cards" style="margin-bottom:8px">
      <div class="pt-card"><div class="pc-k">整体健康</div><div class="pc-v ${healthy ? 'pt-res-ok' : 'pt-res-warn'}">${healthy ? '正常' : '需关注'}</div></div>
      <div class="pt-card"><div class="pc-k">已启用通道</div><div class="pc-v">${(agg.mqtt || 0) + (agg.http || 0)}<small>个</small></div></div>
      <div class="pt-card"><div class="pc-k">待发消息</div><div class="pc-v">${fwLiveEsc(String(agg.pending_messages === undefined ? '—' : agg.pending_messages))}<small>条</small></div></div>
      <div class="pt-card"><div class="pc-k">数据队列深度</div><div class="pc-v">${fwLiveEsc(String(agg.data_queue_length === undefined ? '—' : agg.data_queue_length))}<small>条</small></div></div>
      <div class="pt-card"><div class="pc-k">累计上行成功</div><div class="pc-v">${fwLiveEsc(String(agg.total_messages_sent === undefined ? '—' : agg.total_messages_sent))}<small>条</small></div></div>
    </div>
    <div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>通道</th><th>类型</th><th>启用</th><th>连接</th><th>待发</th><th>详情</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}
function fwLiveDeadHtml(){
  const d = fwLive.dead;
  if(!d) return '<div class="fp-empty">死信库不可用或尚未加载（outbox 数据库打开失败时后端返回 503，不会用空列表掩盖）</div>';
  const items = Array.isArray(d.items) ? d.items : [];
  const rows = items.map(it => `<tr>
      <td class="num">${fwLiveEsc(String(it.id))}</td><td>${fwLiveEsc(it.protocol || '—')}</td>
      <td style="word-break:break-all;max-width:220px">${fwLiveEsc(String(it.topic || '') || ('data#' + it.data_id))}</td>
      <td class="num">${fwLiveEsc(String(it.payload_len))}</td>
      <td title="${fwLiveEsc(it.reason || '')}">${fwLiveEsc(String(it.reason || '').slice(0, 48))}</td>
      <td style="white-space:nowrap">${fwLiveFmtTs(it.failed_at)}</td>
      <td>${it.replayed_at ? ('已重投 ' + fwLiveFmtTs(it.replayed_at)) : '<button class="btn-light" type="button" data-fwl-replay="' + fwLiveEsc(String(it.id)) + '">重投</button>'}</td>
    </tr>`).join('');
  return `<div class="fp-hint">协议 ${fwLiveEsc(d.protocol || fwLive.deadProtocol)} · 共 ${fwLiveEsc(String(d.total === undefined ? items.length : d.total))} 条`
    + (d.trimmed_total ? ` · 累计自动裁剪 ${fwLiveEsc(String(d.trimmed_total))} 条` : '')
    + ' · 死信仅表示未送达，数据仍保留在 outbox/死信库中，可修复接收端后重投。</div>'
    + `<div class="pt-table-wrap" style="max-height:220px;margin-top:6px"><table class="pt-table"><thead><tr><th>ID</th><th>协议</th><th>主题 / 目标</th><th>字节</th><th>原因</th><th>失败时间</th><th>操作</th></tr></thead><tbody>`
    + (rows || '<tr><td colspan="7"><div class="fp-empty">当前协议没有死信记录</div></td></tr>')
    + '</tbody></table></div>';
}
function fwLiveUplinkHtml(){
  const vars = Array.isArray(fwLive.vars) ? fwLive.vars : [];
  const hist = Array.isArray(fwLive.history) ? fwLive.history : (Array.isArray(fwLive.upHist) ? fwLive.upHist : []);
  const enabled = fwLive.upEnabled !== null ? fwLive.upEnabled : !!(fwLive.uplink && fwLive.uplink.enabled);
  const tpl = fwLive.upTemplate !== null ? fwLive.upTemplate : ((fwLive.uplink && fwLive.uplink.template) || '');
  if(!fwLive.upVarsText) fwLive.upVarsText = fwLiveDefaultVars();
  const varsHtml = vars.length
    ? vars.slice(0, 24).map(v => `<span class="tag" title="${fwLiveEsc(v.description || '')}">${fwLiveEsc(v.name)}${v.optional ? '?' : ''}</span>`).join(' ')
    : '<span class="hint">未获取到模板变量清单</span>';
  const histRows = hist.map(h => `<tr><td style="white-space:nowrap">${fwLiveFmtTs(h.timestamp)}</td><td>${h.send ? (h.delivered ? '<span class="pt-res-ok">已送达</span>' : '<span class="pt-res-err">发送失败</span>') : '仅预览'}</td><td class="num">${fwLiveEsc(String(h.bytes !== undefined ? h.bytes : String(h.rendered || '').length))}</td><td>${fwLiveEsc(String(h.latency_ms || 0))} ms</td><td style="word-break:break-all;max-width:260px">${fwLiveEsc(String(h.rendered || '').slice(0, 160))}</td></tr>`).join('')
    || '<tr><td colspan="5"><div class="fp-empty">暂无发送测试历史（仅真实发送 send=true 会记录）</div></td></tr>';
  return `<div class="fp-frow">
      <div class="fld"><label>启用自定义上行模板</label><select id="fwlUpEnabled"><option value="1"${enabled ? ' selected' : ''}>启用（按模板逐点渲染 JSON Lines）</option><option value="0"${enabled ? '' : ' selected'}>停用（使用默认 JSON 格式）</option></select></div>
      <div class="fld"><label>当前后端模板状态</label><input value="${fwLiveEsc(fwLive.uplink ? (fwLive.uplink.enabled ? '已启用' : '未启用') : '—')}" readonly /></div>
    </div>
    <div class="fld"><label>模板变量清单（可在模板中用 \${变量名} 引用，带 ? 为可选）</label><div style="display:flex;flex-wrap:wrap;gap:4px;line-height:1.8">${varsHtml}</div></div>
    <div class="fp-sep"></div>
    <div class="fp-fsec">模板内容<span class="tag">POST /api/uplink/config</span></div>
    <div class="fld"><textarea id="fwlUpTemplate" rows="5" spellcheck="false" placeholder="如 {&quot;device&quot;:&quot;\${device_id}&quot;,&quot;point&quot;:&quot;\${point_id}&quot;,&quot;value&quot;:\${value}}">${fwLiveEsc(tpl)}</textarea></div>
    <div class="fp-fsec">测试变量（JSON，仅预览 / 测试发送使用）</div>
    <div class="fld"><textarea id="fwlUpVars" rows="5" spellcheck="false">${fwLiveEsc(fwLive.upVarsText)}</textarea></div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
      <button class="btn-light pri" id="fwlUpSave" type="button" title="保存模板到网关并热重载（POST /api/uplink/config）">保存模板</button>
      <button class="btn-light" id="fwlUpPreview" type="button" title="仅渲染预览，不发送（POST /api/uplink/test send=false）">渲染预览</button>
      <button class="btn-light" id="fwlUpSend" type="button" title="真实发布一条测试消息到 MQTT（POST /api/uplink/test send=true，需 MQTT 已启用且连接）">测试发送</button>
      <button class="btn-light" id="fwlUpExport" type="button" title="导出当前后端模板为 JSON">导出模板</button>
      <button class="btn-light" id="fwlUpImport" type="button" title="从 JSON 导入并热重载模板">导入模板</button>
      <input type="file" id="fwlUpFile" accept=".json,application/json" hidden />
    </div>
    <div id="fwlUpResult" style="margin-top:8px">${fwLiveUpResultHtml(fwLive.upResult)}</div>
    <div class="fp-sep"></div>
    <div class="fp-fsec">发送测试历史<span class="tag">GET /api/uplink/test/history</span>
      <button class="btn-light" id="fwlUpHistRefresh" type="button" style="margin-left:auto">刷新</button>
      <button class="btn-light danger" id="fwlUpHistClear" type="button">清空历史</button>
    </div>
    <div class="pt-table-wrap" style="max-height:180px"><table class="pt-table"><thead><tr><th>时间</th><th>方式</th><th>字节</th><th>耗时</th><th>渲染结果</th></tr></thead><tbody>${histRows}</tbody></table></div>`;
}
function fwLiveUpResultHtml(res){
  if(!res) return '';
  const ok = !!res.ok;
  const pub = res.publish ? `<div class="fp-hint">发布：topic ${fwLiveEsc(res.publish.topic)} · QoS ${fwLiveEsc(String(res.publish.qos))} · delivered ${res.publish.delivered ? '是' : '否'} · ${fwLiveEsc(String(res.publish.latency_ms || 0))} ms</div>` : '';
  return `<div class="fp-hint ${ok ? '' : 'pt-warn'}">${res.error ? ('错误：' + fwLiveEsc(res.error)) : (ok ? '测试成功' : '测试失败')} · ${fwLiveEsc(String(res.bytes || 0))} 字节</div>${pub}`
    + (res.rendered !== undefined && res.rendered !== '' ? `<pre style="max-height:140px;overflow:auto;background:#F8FAFC;border:1px solid var(--line);border-radius:6px;padding:6px 8px;font-size:11px;white-space:pre-wrap;word-break:break-all">${fwLiveEsc(res.rendered)}</pre>` : '');
}
let fwLiveBusy = false;
function renderForwardLive(){
  const sec = document.querySelector('.fp[data-fp="forward"]');
  if(!sec) return;
  const wrap = sec.querySelector('.fp-wrap');
  if(!wrap) return;
  if(!fwLive.at && !fwLive.loading){
    wrap.innerHTML = `<div class="fp-head"><div><div class="fp-crumb">网关 / 北向配置</div><h1>北向配置（单目标）</h1><div class="fp-sub">正在加载北向配置与状态…</div></div></div><div class="fp-empty">正在加载 /api/config、/api/north/status、/api/uplink/* …</div>`;
    fwLiveEnsureLoaded(true).then(() => { if(typeof curPage !== 'undefined' && curPage === 'forward') renderForwardLive(); });
    return;
  }
  const cfg = fwLive.config || {};
  const m = cfg.mqtt || {};
  const wh = cfg.webhook || {};
  const mqttEnabled = m.enabled === true;
  const whEnabled = wh.enabled === true;
  const mqttPassSet = !!(m.password && String(m.password).trim());
  const mqttUser = (m.username && String(m.username) !== '********') ? String(m.username) : '';
  const whHeadersText = fwLiveHeaderLines(wh.headers || {});
  const whTest = fwLive.whTest || { url: wh.url || '', method: 'POST', headers: '', body: '{\n  "msgType": "test",\n  "source": "gateway-web"\n}' };
  wrap.innerHTML = `
    <div class="fp-head">
      <div>
        <div class="fp-crumb">网关 / 北向配置</div>
        <h1>北向配置（单目标）</h1>
        <div class="fp-sub">实时模式：后端仅支持全局 MQTT / Webhook 单目标配置与上行模板；保存走整包配置校验后热重载。多目标 / 上送规则 / 场景预设仅离线演示保留。</div>
      </div>
      <div class="fp-actions">
        <span class="fp-stamp">${fwLive.loadError ? ('加载异常：' + fwLiveEsc(fwLive.loadError)) : ('数据截至 ' + fwLiveFmtTs(fwLive.at))}</span>
        <button class="btn-light" id="fwlRefresh" type="button" title="重新读取配置、北向状态、死信、模板与历史"><svg class="icon"><use href="#i-activity"/></svg>刷新</button>
      </div>
    </div>
    <div class="fp-card" style="margin-bottom:12px">
      <div class="fp-card-head"><h3>北向状态</h3><div class="sp"><span class="hint">GET /api/north/status · ${fwLiveEsc((fwLive.status && fwLive.status.generated_at ? '' : ''))}</span></div></div>
      <div class="fp-form" id="fwlStatusBox">${fwLiveStatusHtml()}</div>
    </div>
    <div class="fp-grid2" style="gap:12px;align-items:start">
      <div class="fp-card">
        <div class="fp-card-head"><h3>MQTT 配置</h3><div class="sp"><span class="hint">config.mqtt</span></div></div>
        <div class="fp-form">
          <div class="fp-frow">
            <div class="fld"><label>启用 MQTT</label><select id="fwlMqttEnabled"><option value="1"${mqttEnabled ? ' selected' : ''}>启用</option><option value="0"${mqttEnabled ? '' : ' selected'}>停用</option></select></div>
            <div class="fld"><label>Broker 地址</label><input id="fwlMqttBroker" value="${fwLiveEsc(m.broker || '')}" placeholder="tcp://host:1883 / ssl://host:8883 / mqtt://..." /></div>
          </div>
          <div class="fp-frow">
            <div class="fld"><label>发布主题 Topic</label><input id="fwlMqttTopic" value="${fwLiveEsc(m.topic || '')}" /></div>
            <div class="fld"><label>批量上送周期 (s)</label><input id="fwlMqttInterval" inputmode="numeric" value="${fwLiveEsc(String(m.publish_interval === undefined ? 5 : m.publish_interval))}" /></div>
            <div class="fld"><label>QoS（后端仅支持 1）</label><select id="fwlMqttQos"><option value="1"${Number(m.qos) === 1 || m.qos === undefined ? ' selected' : ''}>1 · 至少一次</option><option value="0"${Number(m.qos) === 0 ? ' selected' : ''}>0（校验会拒绝）</option><option value="2"${Number(m.qos) === 2 ? ' selected' : ''}>2（校验会拒绝）</option></select></div>
            <div class="fld"><label>心跳周期 (s，留空=默认)</label><input id="fwlMqttKeep" inputmode="numeric" value="${fwLiveEsc(m.keep_alive === null || m.keep_alive === undefined ? '' : String(m.keep_alive))}" /></div>
          </div>
          <div class="fp-frow">
            <div class="fld"><label>用户名（留空=匿名）</label><input id="fwlMqttUser" value="${fwLiveEsc(mqttUser)}" /></div>
            <div class="fld"><label>密码${mqttPassSet ? '（已设置，留空保持原值）' : '（未设置）'}</label><input id="fwlMqttPass" type="password" autocomplete="new-password" value="" placeholder="${mqttPassSet ? '留空 = 保持当前密码不变' : '输入新密码'}" /></div>
          </div>
          <div class="fp-hint">只暴露常用字段；TLS / 重连退避 / 断点续传等高级配置保持原值不变（可用配置导出编辑）。GET 返回的凭据为脱敏占位，保存时由后端按键还原。</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><button class="btn-light pri" id="fwlMqttSave" type="button">保存 MQTT 配置</button></div>
        </div>
      </div>
      <div class="fp-card">
        <div class="fp-card-head"><h3>Webhook 配置</h3><div class="sp"><span class="hint">config.webhook</span></div></div>
        <div class="fp-form">
          <div class="fp-frow">
            <div class="fld"><label>启用 Webhook</label><select id="fwlWhEnabled"><option value="1"${whEnabled ? ' selected' : ''}>启用</option><option value="0"${whEnabled ? '' : ' selected'}>停用</option></select></div>
            <div class="fld" style="flex:2"><label>上报 URL</label><input id="fwlWhUrl" value="${fwLiveEsc(wh.url || '')}" placeholder="http://host/path 或 https://..." /></div>
          </div>
          <div class="fp-frow">
            <div class="fld"><label>请求超时 (s)</label><input id="fwlWhTimeout" inputmode="numeric" value="${fwLiveEsc(String(wh.timeout_secs === undefined ? 10 : wh.timeout_secs))}" /></div>
            <div class="fld"><label>单批条数</label><input id="fwlWhBatch" inputmode="numeric" value="${fwLiveEsc(String(wh.batch_size === undefined ? 100 : wh.batch_size))}" /></div>
            <div class="fld"><label>上报间隔 (ms)</label><input id="fwlWhInterval" inputmode="numeric" value="${fwLiveEsc(String(wh.interval_ms === undefined ? 1000 : wh.interval_ms))}" /></div>
            <div class="fld"><label>最大重试次数</label><input id="fwlWhRetries" inputmode="numeric" value="${fwLiveEsc(String(wh.max_retries === undefined ? 8 : wh.max_retries))}" /></div>
          </div>
          <div class="fld"><label>自定义请求头（每行 Key: Value；凭据值脱敏为 ******** 时保持原样即还原）</label><textarea id="fwlWhHeaders" rows="3" spellcheck="false">${fwLiveEsc(whHeadersText)}</textarea></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><button class="btn-light pri" id="fwlWhSave" type="button">保存 Webhook 配置</button></div>
          <div class="fp-sep"></div>
          <div class="fp-fsec">连通性测试<span class="tag">POST /api/webhook/test</span></div>
          <div class="fp-frow">
            <div class="fld" style="flex:2"><label>测试 URL</label><input id="fwlWhTestUrl" value="${fwLiveEsc(whTest.url)}" placeholder="http://127.0.0.1:9000/hook" /></div>
            <div class="fld"><label>方法</label><select id="fwlWhTestMethod"><option${whTest.method === 'GET' ? ' selected' : ''}>GET</option><option${whTest.method === 'PUT' ? ' selected' : ''}>PUT</option><option${whTest.method !== 'GET' && whTest.method !== 'PUT' ? ' selected' : ''}>POST</option></select></div>
          </div>
          <div class="fld"><label>测试请求头（每行 Key: Value，可留空）</label><textarea id="fwlWhTestHeaders" rows="2" spellcheck="false">${fwLiveEsc(whTest.headers || '')}</textarea></div>
          <div class="fld"><label>测试请求体（GET 忽略）</label><textarea id="fwlWhTestBody" rows="3" spellcheck="false">${fwLiveEsc(whTest.body || '')}</textarea></div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px"><button class="btn-light" id="fwlWhTest" type="button" title="真实向目标 URL 发送一次 HTTP 请求（落审计）">发送测试请求</button></div>
          <div id="fwlWhTestResult">${fwLiveWhResultHtml(fwLive.whResult)}</div>
        </div>
      </div>
    </div>
    <div class="fp-card" style="margin-top:12px">
      <div class="fp-card-head"><h3>死信队列</h3><div class="sp"><span class="hint">GET/POST/DELETE /api/north/dead-letters</span></div></div>
      <div class="fp-form">
        <div class="pt-tools-row">
          <select id="fwlDeadProto" style="max-width:180px"><option value="http"${fwLive.deadProtocol === 'http' ? ' selected' : ''}>协议 http（Webhook）</option><option value="mqtt"${fwLive.deadProtocol === 'mqtt' ? ' selected' : ''}>协议 mqtt</option></select>
          <button class="btn-light" id="fwlDeadLoad" type="button">加载死信</button>
          <button class="btn-light danger" id="fwlDeadPurge" type="button" title="确认丢弃后才清理当前协议全部死信">清空当前协议死信</button>
        </div>
        <div id="fwlDeadBox" style="margin-top:8px">${fwLiveDeadHtml()}</div>
      </div>
    </div>
    <div class="fp-card" style="margin-top:12px">
      <div class="fp-card-head"><h3>上行模板与测试</h3><div class="sp"><span class="hint">/api/uplink/config · vars · test · history</span></div></div>
      <div class="fp-form" id="fwlUplinkBox">${fwLiveUplinkHtml()}</div>
    </div>`;
  fwLiveBind();
}
function fwLiveBind(){
  const sec = document.querySelector('.fp[data-fp="forward"]');
  if(!sec) return;
  const on = (sel, ev, fn) => { const el = sec.querySelector(sel); if(el) el.addEventListener(ev, fn); };
  on('#fwlRefresh', 'click', async () => {
    await fwLiveEnsureLoaded(true);
    renderForwardLive();
    toast(fwLive.loadError ? ('刷新失败：' + fwLive.loadError) : '已刷新北向配置与状态');
  });
  on('#fwlMqttSave', 'click', fwLiveSaveMqtt);
  on('#fwlWhSave', 'click', fwLiveSaveWebhook);
  on('#fwlWhTest', 'click', fwLiveTestWebhook);
  /* 死信协议切换：仅切换并重新加载 */
  const dp = sec.querySelector('#fwlDeadProto');
  if(dp) dp.addEventListener('change', async () => {
    fwLive.deadProtocol = dp.value === 'mqtt' ? 'mqtt' : 'http';
    fwLive.dead = null;
    await fwLiveEnsureLoaded(true);
    renderForwardLive();
  });
  on('#fwlDeadLoad', 'click', async () => { fwLive.dead = null; await fwLiveEnsureLoaded(true); renderForwardLive(); });
  on('#fwlDeadPurge', 'click', async () => {
    if(fwLiveBusy) return;
    if(!confirm('确定清空协议「' + fwLive.deadProtocol + '」的全部死信？死信是这批数据唯一副本，清空后不可恢复。')) return;
    fwLiveBusy = true;
    try{
      const res = await GwApi.purgeDeadLetters({ protocol: fwLive.deadProtocol });
      toast('已清空死信：' + ((res && res.deleted) !== undefined ? res.deleted : 0) + ' 条');
      fwLive.dead = null;
      await fwLiveEnsureLoaded(true);
      renderForwardLive();
    }catch(err){
      toast('清空死信失败：' + ((err && err.message) || '未知错误'));
    }finally{ fwLiveBusy = false; }
  });
  const deadBox = sec.querySelector('#fwlDeadBox');
  if(deadBox) deadBox.addEventListener('click', async e => {
    const b = e.target.closest('[data-fwl-replay]');
    if(!b || fwLiveBusy) return;
    const id = b.dataset.fwlReplay;
    if(!confirm('确定重投死信 #' + id + '？将把该批数据重新交给北向通道发送并落审计。')) return;
    fwLiveBusy = true; b.disabled = true;
    try{
      const res = await GwApi.replayDeadLetter(id);
      toast('死信重投已入队：' + ((res && res.outbox_id) ? ('outbox #' + res.outbox_id) : '已提交'));
      fwLive.dead = null;
      await fwLiveEnsureLoaded(true);
      renderForwardLive();
    }catch(err){
      toast('重投死信失败：' + ((err && err.message) || '未知错误'));
      b.disabled = false;
    }finally{ fwLiveBusy = false; }
  });
  /* 上行模板：保存 / 预览 / 发送 / 导出 / 导入 / 历史 */
  const syncUpInputs = () => {
    const en = sec.querySelector('#fwlUpEnabled');
    if(en) fwLive.upEnabled = en.value === '1';
    const tp = sec.querySelector('#fwlUpTemplate');
    if(tp) fwLive.upTemplate = tp.value;
    const va = sec.querySelector('#fwlUpVars');
    if(va) fwLive.upVarsText = va.value;
  };
  on('#fwlUpSave', 'click', async () => {
    if(fwLiveBusy) return;
    syncUpInputs();
    const enabled = !!fwLive.upEnabled;
    const template = String(fwLive.upTemplate || '');
    if(enabled && !template.trim()){ toast('启用自定义模板时必须填写模板内容'); return; }
    if(!confirm('保存上行模板将写入 config.mqtt.payload_template 并热重载，确定继续？')) return;
    fwLiveBusy = true;
    const btn = sec.querySelector('#fwlUpSave'); if(btn){ btn.disabled = true; btn.textContent = '保存中…'; }
    try{
      const res = await GwApi.saveUplinkConfig({ enabled: enabled, template: template });
      fwLive.uplink = res || { enabled: enabled, template: template };
      fwLive.upTemplate = template; fwLive.upEnabled = enabled;
      if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.reloadRemoteCfg) await GwLiveBridge.reloadRemoteCfg();
      toast('上行模板已保存并热重载');
      await fwLiveEnsureLoaded(true);
      renderForwardLive();
    }catch(err){
      toast('保存上行模板失败：' + ((err && err.message) || '未知错误'));
      if(btn){ btn.disabled = false; btn.textContent = '保存模板'; }
    }finally{ fwLiveBusy = false; }
  });
  const runUplinkTest = async (send) => {
    if(fwLiveBusy) return;
    syncUpInputs();
    const template = String(fwLive.upTemplate || '');
    if(!template.trim()){ toast('请先填写模板内容'); return; }
    let vars;
    try{ vars = JSON.parse(String(fwLive.upVarsText || '{}')); }
    catch(e){ toast('测试变量不是合法 JSON：' + e.message); return; }
    if(!vars || typeof vars !== 'object' || Array.isArray(vars)){ toast('测试变量必须是 JSON 对象'); return; }
    if(send && !confirm('确定向网关 MQTT 真实发布一条测试消息？（需 MQTT 已启用且已连接，会落审计与测试历史）')) return;
    const box = sec.querySelector('#fwlUpResult');
    if(box) box.innerHTML = '<div class="fp-hint">正在' + (send ? '发布测试消息' : '渲染预览') + '…</div>';
    fwLiveBusy = true;
    try{
      const res = await GwApi.testUplink({ template: template, vars: vars, send: !!send });
      fwLive.upResult = res;
      if(box) box.innerHTML = fwLiveUpResultHtml(res);
      if(send){ fwLive.history = null; await fwLiveEnsureLoaded(true); }
      toast(res && res.ok ? (send ? '测试消息已发送' : '模板渲染成功') : ('测试失败：' + ((res && res.error) || '未知错误')));
    }catch(err){
      if(box) box.innerHTML = '<div class="fp-empty">上行测试失败：' + fwLiveEsc((err && err.message) || '未知错误') + '</div>';
      toast('上行测试失败：' + ((err && err.message) || '未知错误'));
    }finally{ fwLiveBusy = false; }
  };
  on('#fwlUpPreview', 'click', () => runUplinkTest(false));
  on('#fwlUpSend', 'click', () => runUplinkTest(true));
  on('#fwlUpExport', 'click', async () => {
    const u = fwLive.uplink || {};
    const payload = { template: fwLive.upTemplate !== null ? fwLive.upTemplate : (u.template || ''), enabled: fwLive.upEnabled !== null ? fwLive.upEnabled : !!u.enabled };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = '上行模板_' + fwLiveFmtTs(Date.now()).replace(/[-: ]/g, '') + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已导出上行模板 JSON');
  });
  on('#fwlUpImport', 'click', () => { const f = sec.querySelector('#fwlUpFile'); if(f) f.click(); });
  const fileEl = sec.querySelector('#fwlUpFile');
  if(fileEl) fileEl.addEventListener('change', async () => {
    const file = fileEl.files && fileEl.files[0];
    fileEl.value = '';
    if(!file) return;
    let obj = null;
    try{ obj = JSON.parse(await file.text()); }
    catch(e){ toast('模板文件不是合法 JSON'); return; }
    if(!obj || typeof obj.template !== 'string'){ toast('模板 JSON 需包含 template 字符串字段'); return; }
    if(!confirm('导入模板将写入网关并热重载，确定继续？')) return;
    try{
      const res = await GwApi.importUplinkTemplate({ template: obj.template, enabled: obj.enabled !== false });
      fwLive.uplink = res || null;
      fwLive.upTemplate = obj.template;
      fwLive.upEnabled = obj.enabled !== false;
      if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.reloadRemoteCfg) await GwLiveBridge.reloadRemoteCfg();
      toast('上行模板已导入并热重载');
      await fwLiveEnsureLoaded(true);
      renderForwardLive();
    }catch(err){
      toast('导入模板失败：' + ((err && err.message) || '未知错误'));
    }
  });
  on('#fwlUpHistRefresh', 'click', async () => { await fwLiveEnsureLoaded(true); renderForwardLive(); });
  on('#fwlUpHistClear', 'click', async () => {
    if(fwLiveBusy) return;
    if(!confirm('确定清空全部发送测试历史？')) return;
    fwLiveBusy = true;
    try{ await GwApi.clearUplinkHistory(); toast('已清空测试历史'); fwLive.history = null; await fwLiveEnsureLoaded(true); renderForwardLive(); }
    catch(err){ toast('清空测试历史失败：' + ((err && err.message) || '未知错误')); }
    finally{ fwLiveBusy = false; }
  });
}
