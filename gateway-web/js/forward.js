/* 北向发送参数：目标级、MQTT / Webhook 通用，与「协议参数」分开存。
   每个目标独立一份，切换目标 / 协议、导入导出都不能丢。 */
/* 目标级发送参数：传输/报文参数、批量上送周期与数据点上报策略（唯一配置入口）。
   上报策略映射后端 reporting.default_policy，批量周期映射 mqtt.publish_interval。 */
/* 公共节奏参数（MQTT / Webhook 共用）与 Webhook 专属传输参数 */
const FW_SEND_COMMON_DEFAULT = {ptCycle:'5', reportStrategy:'full_detail', reportWindow:'60', reportFunc:'last', deadband:'0', heartbeat:'0'};
const FW_SEND_DEFAULT = Object.assign({timeout:'10000', retry:'8', maxPts:'100'}, FW_SEND_COMMON_DEFAULT);
/* 上报策略选中后的一行说明（选项本身只留短标签，解释放在这里） */
const FW_STRATEGY_DESC = {
  full_detail: '每个样本都上行，不做去重与合并。',
  latest_snapshot: '每个上报周期每点只发最新一条；周期内没有新样本就不发。',
  window_aggregate: '按聚合窗口与聚合函数产出一条，窗口闭合后随上报周期投递。',
  immediate: '数值变化超过死区立即上行，不等上报周期；无变化不发。',
  coalesced: '上报周期内收集变化点位，周期到点只发每个变化点最新值；无变化不发。'
};
/* 仅 Webhook 使用的传输/报文参数；MQTT 由 QoS、保活与库层确认机制控制，不配置这些字段 */
const FW_SEND_FIELDS = [
  {id:'fwSendTimeout', key:'timeout', label:'发送超时'},
  {id:'fwSendRetry',   key:'retry',   label:'最大尝试次数（含首次）'},
  {id:'fwSendMaxPts',  key:'maxPts',  label:'单报文最多测点数'}
];
function normFwSend(v){
  const bounded = (key, min, max) => {
    const s = String((v && v[key]) ?? '').trim();
    return /^\d+$/.test(s) && Number(s) >= min && Number(s) <= max ? s : FW_SEND_DEFAULT[key];
  };
  /* 测点上送节拍与策略：老配置缺字段时补默认值；旧字段 reportMode/ptChange/ptTrig/
     ptDead/ptFallback 已下线，仅清理不激活。 */
  const ptCycle = String((v && v.ptCycle) ?? '').trim();
  const strategies = ['full_detail','latest_snapshot','window_aggregate','immediate','coalesced'];
  const rs = String((v && v.reportStrategy) ?? '').trim();
  const win = String((v && v.reportWindow) ?? '').trim();
  const funcs = ['last','avg','max','min','sum'];
  const fn = String((v && v.reportFunc) ?? '').trim();
  const dead = String((v && v.deadband) ?? '').trim();
  const hb = String((v && v.heartbeat) ?? '').trim();
  return {
    /* 与后端 WEBHOOK_TIMEOUT_MAX_MS / WEBHOOK_RETRY_MAX / batch_size 范围对齐 */
    timeout:bounded('timeout',1,300000), retry:bounded('retry',0,100), maxPts:bounded('maxPts',1,1000),
    ptCycle: /^\d+$/.test(ptCycle) && Number(ptCycle) > 0 ? ptCycle : FW_SEND_DEFAULT.ptCycle,
    reportStrategy: strategies.indexOf(rs) >= 0 ? rs : FW_SEND_DEFAULT.reportStrategy,
    reportWindow: /^\d+$/.test(win) && Number(win) >= 1 && Number(win) <= 2592000 ? win : FW_SEND_DEFAULT.reportWindow,
    reportFunc: funcs.indexOf(fn) >= 0 ? fn : FW_SEND_DEFAULT.reportFunc,
    deadband: /^\d+(\.\d+)?$/.test(dead) ? dead : FW_SEND_DEFAULT.deadband,
    heartbeat: /^\d+$/.test(hb) && Number(hb) <= 2592000 ? hb : FW_SEND_DEFAULT.heartbeat
  };
}
function targetSend(t){
  if(!t.send) t.send = normFwSend(null);
  const webhook = (t.proto || 'MQTT') === 'Webhook';
  const d = normFwSend(t.send);
  const hookKeys = ['timeout','retry','maxPts'];
  const normalizeKeys = ['timeout','retry','maxPts'];
  Object.keys(FW_SEND_DEFAULT).forEach(k => {
    if(!webhook && hookKeys.indexOf(k) >= 0) return;
    if(t.send[k] === undefined || t.send[k] === null) t.send[k] = d[k];
    else if(normalizeKeys.indexOf(k) >= 0 && String(t.send[k]).trim() !== String(d[k])) t.send[k] = d[k];
  });
  /* MQTT 不保存传输/报文参数；重试间隔与最大体积已下线，旧配置残留字段清理 */
  if(!webhook){
    delete t.send.timeout; delete t.send.retry; delete t.send.maxPts;
  }
  delete t.send.retryGap; delete t.send.maxBytes;
  delete t.send.reportMode;
  delete t.send.ptChange; delete t.send.ptTrig; delete t.send.ptDead; delete t.send.ptFallback;
  return t.send;
}
/* 两种上送方式的参数集互不相同，不能共用一套字段只换标签：
    MQTT    —— 客户端 ID / Topic / QoS / 认证 / 用户名密码 / 心跳周期 / 遗嘱消息；
    Webhook —— 回调路径 / 请求方法 / Content-Type / 认证方式 / Token / 超时时间 / 自定义请求头。
   两组字段各自独立显示，各自独立保存在目标的 opts 里，切换协议不丢另一套已填配置。 */
const FW_PROTO_GROUPS = {
  'MQTT': {
    fields:['fwMqttClientId','fwMqttClientIdProto','fwMqttTopic','fwMqttAlarmTopic','fwMqttQos','fwMqttVer','fwMqttClean','fwMqttSessionExpiry','fwMqttTls','fwMqttAuth','fwMqttUser','fwMqttPass','fwMqttCaCert','fwMqttClientCert','fwMqttClientKey','fwMqttKeep','fwMqttReconnect','fwMqttAckTimeout','fwMqttWill','fwMqttWillPayload',
            'fwMqttResume','fwMqttResumeExplicit','fwMqttResumeStore','fwMqttResumeMax','fwMqttResumePolicy','fwMqttResumeRate','fwMqttResumeTopic',
            'fwMqttCmdEnabled','fwMqttCmdTopic','fwMqttCmdRespTopic','fwMqttCmdQos','fwMqttCmdTtlMs','fwMqttCmdMaxWrites','fwMqttCmdOperators'],
    keys:  ['clientId','mqttClientId','topic','alarmTopic','qos','mqttVer','cleanSession','sessionExpiry','tls','auth','user','pass','caCert','clientCert','clientKey','keep','reconnect','ackTimeout','will','willPayload',
            'resume','resumeExplicit','resumeStore','resumeMax','resumePolicy','resumeRate','resumeTopic',
            'cmdEnabled','cmdTopic','cmdRespTopic','cmdQos','cmdTtlMs','cmdMaxWrites','cmdOperators'],
    hint:'MQTT：向 Broker 发布采集数据，数据主题形如 /gateway/<工程>/<数据集>；支持 MQTT 3.1.1 / 5.0、QoS 0/1/2、TLS 单向/双向与断点续传。'
  },
  'Webhook': {
    fields:['fwHookPath','fwHookAlarmPath','fwHookMethod','fwHookAuth','fwHookToken','fwHookGatewayId','fwHookHeader',
            'fwHookTls','fwHookCaCert','fwHookClientCert','fwHookClientKey','fwHookOkBody'],
    keys:  ['path','alarmPath','method','auth','token','clientId','header',
            'tls','caCert','clientCert','clientKey','okBody'],
    hint:'Webhook：向目标地址发起 POST/PUT + JSON 回调，路径形如 /api/<数据集>；支持 HTTP/HTTPS、Token/Basic 认证、自定义请求头与响应体判定。'
  }
};
/* 附加发布主题：模型存字符串数组（opts.MQTT.extraTopics），表单 textarea 每行/逗号/分号分隔。
   解析只负责 trim / 去空，保留重复项交给校验阶段提示；保存前由校验保证合法。 */
function fwParseExtraTopics(v){
  const raw = Array.isArray(v) ? v : (typeof v === 'string' ? [v] : []);
  const out = [];
  raw.forEach(item => String(item == null ? '' : item).split(/[\n,;]+/).forEach(t => {
    t = t.trim();
    if(t) out.push(t);
  }));
  return out;
}
const FW_PROTO_DEFAULTS = {
  'MQTT':    {clientId:'gw_demo_w10', mqttClientId:'', topic:'/gateway/DEMO_W10/data', alarmTopic:'', qos:'1',
              mqttVer:'3.1.1', cleanSession:'启用', sessionExpiry:'0', tls:'不加密', auth:'匿名', user:'demo', pass:'demo',
              caCert:'', clientCert:'', clientKey:'', keep:'30', reconnect:'5', ackTimeout:'10', will:'', willPayload:'',
              resume:'启用', resumeExplicit:'', resumeStore:'本地文件（断电保持）', resumeMax:'100000', resumePolicy:'覆盖最旧', resumeRate:'',
              resumeTopic:'',
              cmdEnabled:'停用', cmdTopic:'', cmdRespTopic:'', cmdQos:'1', cmdTtlMs:'5000', cmdMaxWrites:'16', cmdOperators:'',
              extraTopics:[],
              optFields:Object.assign({}, FW_JSON_OPT_DEFAULT)},
  'Webhook': {path:'/api/energy', alarmPath:'', method:'POST', auth:'匿名', token:'', clientId:'', header:'X-Source: gateway',
              tls:'HTTP（不加密）', caCert:'', clientCert:'', clientKey:'',
              okBody:'',
              optFields:Object.assign({}, FW_JSON_OPT_DEFAULT)}
};
/* 新建目标时留空的字段：地址 / 标识 / 凭据类都交给用户填，只保留有明确默认值的选项类字段。
   留空后保存会被校验拦住，避免新目标带着演示地址「假连接成功」。 */
const FW_NEW_EMPTY = {
  MQTT: ['clientId', 'mqttClientId', 'topic', 'user', 'pass', 'caCert', 'clientCert', 'clientKey', 'will', 'willPayload', 'resumeTopic'],
  Webhook: ['path', 'token', 'header', 'clientId', 'caCert', 'clientCert', 'clientKey']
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
    /* 旧认证标签（空 / 不认证）语义等价匿名；未知值不再静默改成匿名（fail-open），
       保留原值由 fwCheckTarget 明确报错 */
    if(o.auth === '' || o.auth === '不认证') o.auth = '匿名';
    /* 旧 TLS 标签按语义映射到新标签；未知值不静默降级为明文，保留原值由校验拦截 */
    if(o.tls === 'TLS') o.tls = 'TLS 单向';
    if(o.tls === '' || o.tls === '关闭') o.tls = '不加密';
    if(o.qos === undefined || o.qos === null || o.qos === '') o.qos = '1';
    else o.qos = String(o.qos).trim();
    if(o.mqttVer !== '3.1.1' && o.mqttVer !== '5.0') o.mqttVer = '3.1.1';
    if(o.cleanSession !== '启用' && o.cleanSession !== '停用') o.cleanSession = '启用';
    if(o.sessionExpiry === undefined || o.sessionExpiry === null || o.sessionExpiry === '') o.sessionExpiry = '0';
    if(o.ackTimeout === undefined || o.ackTimeout === null) o.ackTimeout = '10';
    if(o.reconnect === undefined) o.reconnect = '5';
    if(o.willPayload === undefined) o.willPayload = '';
    if(o.mqttClientId === undefined) o.mqttClientId = '';
    if(o.resumeRate === undefined) o.resumeRate = '';
    if(o.resumeTopic === undefined) o.resumeTopic = '';
    if(o.resumeExplicit === undefined) o.resumeExplicit = '';
    if(o.resume === undefined || o.resume === null || o.resume === '') o.resume = '启用';
    /* 兼容旧配置：旧版开关是禁用占位，保存的「停用」并非用户显式关闭；无显式标记时迁移为启用 */
    if(o.resume === '停用' && o.resumeExplicit !== '1') o.resume = '启用';
    if(o.resumeStore !== '本地文件（断电保持）' && o.resumeStore !== '内存') o.resumeStore = '本地文件（断电保持）';
    if(o.resumePolicy !== '覆盖最旧' && o.resumePolicy !== '拒绝新数据') o.resumePolicy = '覆盖最旧';
    if(!/^\d+$/.test(String(o.resumeMax || ''))) o.resumeMax = '100000';
    if(!/^\d+$/.test(String(o.reconnect || '')) || Number(o.reconnect) < 1 || Number(o.reconnect) > 3600) o.reconnect = '5';
    /* 反向控制：缺省关闭，主题留空由后端按 gateway/<gwId>/cmd/* 派生 */
    if(o.cmdEnabled === undefined || o.cmdEnabled === null || o.cmdEnabled === '') o.cmdEnabled = '停用';
    if(o.cmdTopic === undefined || o.cmdTopic === null) o.cmdTopic = '';
    if(o.cmdRespTopic === undefined || o.cmdRespTopic === null) o.cmdRespTopic = '';
    if(o.cmdQos === undefined || o.cmdQos === null || o.cmdQos === '') o.cmdQos = '1';
    if(o.cmdTtlMs === undefined || o.cmdTtlMs === null || o.cmdTtlMs === '') o.cmdTtlMs = '5000';
    if(o.cmdMaxWrites === undefined || o.cmdMaxWrites === null || o.cmdMaxWrites === '') o.cmdMaxWrites = '16';
    if(o.cmdOperators === undefined || o.cmdOperators === null) o.cmdOperators = '';
    o.extraTopics = fwParseExtraTopics(o.extraTopics);
  }
  if(proto === 'Webhook'){
    if(o.method === '') o.method = 'POST';
    /* 旧认证标签（空 / 无认证 / 不认证）语义等价匿名；未知值保留由校验拦截 */
    if(o.auth === '' || o.auth === '无认证' || o.auth === '不认证') o.auth = '匿名';
    /* 旧 HTTPS 标签语义等价于系统 CA 校验证书，不能降级成明文 HTTP；
       未知值保留由校验拦截，不能静默回落明文（fail-open） */
    if(o.tls === 'HTTPS') o.tls = 'HTTPS · 校验证书';
    if(o.tls === '' || o.tls === 'HTTP' || o.tls === '关闭' || o.tls === '不加密') o.tls = 'HTTP（不加密）';
    ['caCert', 'clientCert', 'clientKey', 'okBody', 'clientId'].forEach(k => { if(o[k] === undefined) o[k] = ''; });
    /* 已删除/未接入字段：旧配置残留清理 */
    delete o.ct; delete o.okCode; delete o.okRetry;
    if('timeout' in o) delete o.timeout;   /* 已合并到目标级「发送超时」，不再保留旧字段 */
  }
  return o;
}
function blankProtoOpts(proto){
  const o = Object.assign({}, FW_PROTO_DEFAULTS[proto]);
  (FW_NEW_EMPTY[proto] || []).forEach(k => { o[k] = ''; });
  /* 断点续传默认启用（可靠性优先）；如需减少写盘可在目标参数手动关闭或改为内存 */
  if(o.optFields) o.optFields = Object.assign({}, o.optFields);
  if(Array.isArray(o.extraTopics)) o.extraTopics = o.extraTopics.slice();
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
const FW_PRESET_STRIP = ['user', 'pass', 'token', 'header'];
const FW_REDACTED_SECRET = '********';   /* 与后端 REDACTED_SECRET 同值：GET 脱敏占位，保存时后端还原 */
const FW_PRESET_BUILTIN = [
  {id:'fp-mqtt-std', name:'标准 MQTT', builtin:true, proto:'MQTT', host:'', port:'1883',
   opts:{MQTT:Object.assign({}, FW_PROTO_DEFAULTS.MQTT, {clientId:'', topic:'', resumeTopic:'', user:'', pass:'', resume:'停用'})},
   send:Object.assign({}, FW_SEND_COMMON_DEFAULT),
   note:'明文 MQTT、全量明细（可在目标参数切换上报策略）、5 s 批量周期。地址 / 客户端 ID / Topic / 用户名密码按现场填写。'},
  {id:'fp-hook-std', name:'Webhook REST', builtin:true, proto:'Webhook', host:'', port:'80',
   opts:{Webhook:Object.assign({}, FW_PROTO_DEFAULTS.Webhook, {path:'', header:'', token:''})},
   send:Object.assign({}, FW_SEND_DEFAULT),
   note:'HTTP POST / JSON、2xx 成功判定、失败重试。地址 / 回调路径 / Token 按现场填写。'},
  {id:'fp-mqtt-reliable', name:'TLS 单向加密', builtin:true, proto:'MQTT', host:'', port:'8883',
   opts:{MQTT:Object.assign({}, FW_PROTO_DEFAULTS.MQTT, {clientId:'', mqttClientId:'', topic:'', resumeTopic:'', user:'', pass:'', tls:'TLS 单向',
     resume:'启用', resumeStore:'本地文件（断电保持）', resumeMax:'100000', resumePolicy:'覆盖最旧', resumeRate:''})},
   send:Object.assign({}, FW_SEND_COMMON_DEFAULT),
   note:'TLS 单向加密、全量明细、5 s 批量周期；断点续传默认启用。证书路径 / 地址 / 主题 / 用户名密码按现场填写。'},
  {id:'fp-minimal', name:'最小配置', builtin:true, proto:'MQTT', host:'', port:'1883',
   opts:{MQTT:Object.assign({}, FW_PROTO_DEFAULTS.MQTT, {clientId:'', topic:'', resumeTopic:'', user:'', pass:'', resume:'停用'})},
   send:Object.assign({}, FW_SEND_COMMON_DEFAULT),
   note:'全量明细、5 s 批量周期，适合内网稳定环境快速起步。用户名密码按现场填写。'}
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
  let n = 1;
  while(used && used.has(next)) next = fwSafePresetId('') + '-' + (n++);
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
/* 归一化：字段补齐 + 枚举收敛，导入的旧 / 缺字段预设不会让套用炸掉。
   keepRedactedSecrets=true 仅用于 live 模式加载后端已有自定义预设：保留 "********" 脱敏占位，
   让未改动的预设原样回传由后端还原真实凭据，避免编辑其它预设时把它们的凭据清空；
   新建 / 导入 / 套用到目标仍一律剥离凭据。 */
function normFwPreset(p, opts2){
  if(!p || typeof p !== 'object') return null;
  const keepRedacted = !!(opts2 && opts2.keepRedactedSecrets);
  const proto = p.proto === 'Webhook' ? 'Webhook' : 'MQTT';
  const opts = {};
  ['MQTT', 'Webhook'].forEach(k => {
    const merged = Object.assign({}, FW_PROTO_DEFAULTS[k], (p.opts && p.opts[k]) || {});
    /* 凭据不进入预设：内置默认里的演示账号（demo/demo）与自定义 / 导入预设带来的账号密码 Token 一律清空；
       归一化在保存、导入、快照恢复、套用统一入口生效，老数据也会被洗干净 */
    FW_PRESET_STRIP.forEach(key => {
      if(!(key in merged)) return;
      if(keepRedacted && merged[key] === FW_REDACTED_SECRET) return;
      merged[key] = '';
    });
    if(merged.optFields) merged.optFields = Object.assign({}, merged.optFields);
    if(Array.isArray(merged.extraTopics)) merged.extraTopics = merged.extraTopics.slice();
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
    if(Array.isArray(t.opts[proto].extraTopics))
      t.opts[proto].extraTopics = t.opts[proto].extraTopics.slice();
  }else{
    /* 旧配置 / 旧模板缺字段时按默认值补齐（新增字段后，老文件也能正常回填） */
    const o = t.opts[proto], base = FW_PROTO_DEFAULTS[proto];
    Object.keys(base).forEach(k => {
      if(o[k] !== undefined) return;
      /* optFields / extraTopics 是引用类型：必须单独拷贝，否则多个目标共享同一份配置 */
      o[k] = (k === 'optFields') ? Object.assign({}, base.optFields)
        : (k === 'extraTopics' ? base.extraTopics.slice() : base[k]);
    });
  }
  return normFwProtoOpts(proto, t.opts[proto]);
}
/* 卡片上显示的协议关键信息：每种协议显示自己的关键字段 */
function fwSummary(t){
  const p = t.proto, o = (t.opts && t.opts[p]) || FW_PROTO_DEFAULTS[p] || {};
  if(p === 'MQTT')    return o.topic || '未设置数据主题';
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
  const list = Object.prototype.hasOwnProperty.call(devicePoints, devId) && Array.isArray(devicePoints[devId])
    ? devicePoints[devId] : [];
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
   send:Object.assign({}, FW_SEND_COMMON_DEFAULT),
   rules:[
     {devId:'sim',  pt:'累计流量', cycle:'5 s', on:true},
     {devId:'sim',  pt:'出口温度', cycle:'5 s', on:true},
     {devId:'meter',pt:'当前总电能', cycle:'5 s', on:true},
     /* 报警事件规则：错误 / 警告都上送，并带恢复事件 —— 演示「会上送」的正常状态 */
     {kind:'alarm', levels:['error','warn'], clear:true, on:true, devSel:[], ptSel:[]}
   ]},
  {name:'能耗分析库', proto:'Webhook', host:'10.10.0.8', port:'8080', on:true, state:'已连接',
   opts:{'Webhook':{path:'/api/energy', method:'POST', auth:'匿名', token:'', clientId:'', header:'X-Source: gateway'}},
   send:Object.assign({}, FW_SEND_DEFAULT, {timeout:'5000', retry:'2', maxPts:'100', ptCycle:'60',
     reportStrategy:'window_aggregate', reportWindow:'300', reportFunc:'avg', deadband:'0.5', heartbeat:'60'}),
   rules:[
     {devId:'meter', pt:'A 相电压', cycle:'60 s', on:true},
     {devId:'meter', pt:'总功率因数', cycle:'60 s', on:false}
   ]},
  {name:'边缘采集器', proto:'MQTT', host:'172.16.4.21', port:'1883', on:false, state:'待连接',
   opts:{'MQTT':{clientId:'edge_gw01', topic:'/edge/gw01', qos:'0', tls:'TLS 双向', auth:'匿名', user:'', pass:'',
                 caCert:'/etc/gateway/ca.pem', clientCert:'/etc/gateway/client.pem', clientKey:'/etc/gateway/client.key', keep:'120', will:''}},
   send:Object.assign({}, FW_SEND_COMMON_DEFAULT, {ptCycle:'300',
     reportStrategy:'latest_snapshot', reportWindow:'60', reportFunc:'last', deadband:'0', heartbeat:'0'}),
   rules:[
     {devId:'heat', pt:'累计热量', cycle:'300 s', on:true}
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