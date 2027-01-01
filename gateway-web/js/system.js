/* ---------- 系统配置 ---------- */
/* 本页原先是整段静态 HTML 字符串：表单值只存在于 DOM 里，「保存配置」只是弹一句
   toast，关掉页面就没了，也没有第二个地方能读到这些参数。
   现在引入真正的数据模型：
     sysState   —— 已保存的配置（唯一事实来源，与报警规则同源的写法）
     sysDraft   —— 未保存的编辑（切分组 / 离开页面时保留，不丢用户输入）
     sysSavedAt —— 最近一次保存时间（页头显示，让「保存」真的看得见）
   表单值一律从模型渲染（不是写死在 HTML 里），保存时校验后写回模型。 */
/* 当前网关时间：取真实系统时钟，不再写死。定时器只在元素存在（时间分组可见）时更新，避免空转。 */
function gwNowText(){
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
/* 两个 1s 定时器常驻：只有系统页存在对应元素，切走后每次 tick 都在空转。
   先判页面再取元素，离开本页就不再产生无谓的 DOM 查询与格式化。 */
/* 关于分组「运行时间」：与状态栏 #stUptime 同源（runtime-log.js 的 bootAt），不再写死 12 天 04:37:22 */
function sysUptimeText(){
  const s = Math.max(0, Math.floor((Date.now() - bootAt) / 1000));
  const p = n => String(n).padStart(2, '0');
  const d = Math.floor(s / 86400);
  return (d > 0 ? d + ' 天 ' : '')
    + p(Math.floor(s % 86400 / 3600)) + ':' + p(Math.floor(s % 3600 / 60)) + ':' + p(s % 60);
}
/* 单个 1s 定时器同时刷新网关时钟与运行时间：页面不可见或不在系统页时直接跳过 */
setInterval(() => {
  if(typeof curPage === 'undefined' || curPage !== 'system') return;
  if(typeof document !== 'undefined' && document.hidden) return;
  const tEl = document.getElementById('sysGwTime');
  if(tEl) tEl.value = gwNowText();
  const uEl = document.getElementById('sysUptime');
  if(uEl) uEl.value = sysUptimeText();
}, 1000);
const sysGroups = [
  {id:'net',   name:'网络设置', icon:'i-channel', hint:'网口参数、静态地址与 DNS'},
  {id:'time',  name:'时间 / NTP', icon:'i-settings', hint:'系统时钟、时区与校时服务器'},
  {id:'user',  name:'用户与权限', icon:'i-lock', hint:'账号、角色与操作权限', ro:'只读示例'},
  {id:'log',   name:'日志与存储', icon:'i-file', hint:'日志级别、保留策略与本地存储'},
  {id:'hw',    name:'硬件资源', icon:'i-driver', hint:'CPU、内存与系统分区的占用读数'},
  {id:'about', name:'关于', icon:'i-info', hint:'型号、版本、序列号与升级', ro:'升级需后端'}
];
/* 默认值：改这里即改「恢复默认」的回填内容 */
const SYS_DEFAULT = {
  net:  {ip:'192.168.1.100', mask:'255.255.255.0', gw:'192.168.1.1', dns:'192.168.1.1', webPort:'8080', modbusPort:'502', sshPort:'22', ntpPort:'123'},
  time: {tz:'(UTC+08:00) 北京', ntp1:'ntp.aliyun.com', ntp2:'cn.pool.ntp.org', period:'60', prio:'1'},
  log:  {level:'调试 Debug', keepDays:'30', fileSize:'64', roll:'按天', storage:'64', cache:'断网缓存，上线补传'}
};
/* 下拉选项白名单：渲染与校验共用同一份，杜绝「下拉一种写法、校验另一种写法」 */
const SYS_OPTS = {
  tz:    ['(UTC+08:00) 北京', '(UTC+00:00) UTC'],
  level: ['调试 Debug', '信息 Info', '警告 Warn'],
  roll:  ['按天', '按大小', '不滚动'],
  cache: ['断网缓存，上线补传', '仅实时转发']
};
let sysState = JSON.parse(JSON.stringify(SYS_DEFAULT));   /* 已保存的配置 */
let sysDraft = null;                                       /* 未保存的编辑：{net:{...}, time:{...}} */
let sysSavedAt = null;                                     /* 最近保存时间 */
let sysCur = 'net';
/* 日志缓存已用量：运行时读数（原型为模拟值），刻意不放进 sysState —— 它不是配置，不该被保存或导出，
   否则会出现「点保存把已用空间一起存下来」这种假可配置。 */
const logUsedMB = 12.4;
function logUsedPct(storage){
  const st = Number(storage);
  if(!isFinite(st) || st <= 0) return 0;   /* 容量是非法值时先不画满格红条，错误提示交给校验 */
  return Math.min(100, logUsedMB / st * 100);
}
function logUsedCls(storage){
  const p = logUsedPct(storage);
  return p >= 85 ? 'crit' : (p >= 70 ? 'warn' : '');
}
/* 表单当前显示的值 = 已保存值 + 未保存编辑（编辑优先） */
function sysView(g){
  return Object.assign({}, sysState[g] || {}, (sysDraft && sysDraft[g]) || {});
}
/* 哪些分组有未保存的改动：逐组比较合并后的值与已保存值
   「保存配置」提交的是整页（全部分组），不是当前分组，页头文案要能反映这一点 */
function sysDirtyGroups(){
  if(!sysDraft) return [];
  return Object.keys(sysDraft).filter(g =>
    JSON.stringify(sysView(g)) !== JSON.stringify(sysState[g] || {}));
}
function sysDirty(){ return sysDirtyGroups().length > 0; }
/* 页头状态：未保存的改动（含涉及几个分组）/ 最近保存时间 —— 让「保存」真的看得见
   分组导航上的小圆点同步标记「哪一组还没存」，跨分组改完不用逐组翻也能找到 */
function sysUpdateStamp(){
  const dirty = sysDirtyGroups();
  $$('#sysNav [data-g]').forEach(el => el.classList.toggle('dirty', dirty.indexOf(el.dataset.g) >= 0));
  const stamp = $('#sysStamp');
  const discard = $('#sysDiscard'), saveLbl = $('#sysSaveLabel'), save = $('#sysSave');
  const railDirty = $('#sysRailDirty');
  const groupDirty = $('#sysGroupDirty');
  if(!stamp) return;
  const n = dirty.length;
  stamp.textContent = n ? '有未保存的修改' + (n > 1 ? '（' + n + ' 个分组）' : '')
    : (sysSavedAt ? '已保存 ' + sysSavedAt.toLocaleTimeString('zh-CN', {hour12:false}) : '尚未修改');
  if(discard) discard.hidden = !n;
  if(saveLbl) saveLbl.textContent = n ? '保存全部修改' : '保存配置';
  if(save) save.title = n
    ? '提交全部 6 个分组中所有未保存的修改（不是只保存当前分组）'
    : '保存全部 6 个分组（当前没有未保存的修改）';
  if(railDirty) railDirty.hidden = !n;
  if(groupDirty) groupDirty.hidden = n === 0 || dirty.indexOf(sysCur) < 0;
}
/* 把当前分组的表单值收进草稿（切分组 / 离开页面前先调用，否则输入会丢） */
function sysWriteForm(){
  const body = $('#sysBody');
  if(!body) return;
  const g = sysCur;
  if(!sysDraft) sysDraft = {};
  if(!sysDraft[g]) sysDraft[g] = {};
  $$('#sysCol [data-k]').forEach(el => {
    const key = el.dataset.k;
    const parts = key.split('.');
    if(parts.length !== 2) return;
    sysDraft[g][parts[1]] = el.value;
  });
}
/* ---------- 校验 ---------- */
function sysIsIpv4(s){
  const a = String(s).trim().split('.');
  if(a.length !== 4) return false;
  return a.every(x => /^[0-9]{1,3}$/.test(x) && Number(x) <= 255);
}
function sysIsMask(s){
  if(!sysIsIpv4(s)) return false;
  const n = String(s).split('.').reduce((a, x) => (a << 8) + Number(x), 0) >>> 0;
  /* 0.0.0.0 没有任何网络位，不是合法子网掩码，必须先排除。
     此前它会被后面的判据误判为真：n=0 → m=0xFFFFFFFF → (m+1) 在 JS 32 位运算里溢出成 0，
     于是 (m & (m+1)) === 0 恰好成立——这是位运算溢出导致的假阳性。 */
  if(n === 0) return false;
  /* 合法掩码 = 高位连续 1 + 低位连续 0，即主机位 m = ~n 为低位连续 1（形如 2^k-1）或 0（/32） */
  const m = (~n) >>> 0;
  return m === 0 || (m & ((m + 1) >>> 0)) === 0;
}
function sysIsHost(s){
  const t = String(s).trim();
  if(!t) return false;
  /* 四段全数字时只能按 IPv4 校验：否则 300.1.1.1 会被域名规则当成合法主机名；
     纯数字串也不是合法主机名 */
  if(/^\d+(\.\d+){3}$/.test(t)) return sysIsIpv4(t);
  if(/^\d+$/.test(t)) return false;
  if(sysIsIpv4(t)) return true;
  return /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(t);
}
function sysIsInt(s){ return /^-?\d+$/.test(String(s).trim()); }
/* 每个字段的校验规则：类型 + 合法区间 + 提示文案（错误就地可见，见约束 44） */
const SYS_RULES = {
  'net.ip':       {type:'ip',    label:'IP 地址'},
  'net.mask':     {type:'mask',  label:'子网掩码'},
  'net.gw':       {type:'ip',    label:'默认网关'},
  'net.dns':      {type:'host',  label:'DNS 服务器'},
  'net.webPort':  {type:'port',  label:'Web 管理端口'},
  'net.modbusPort':{type:'port', label:'Modbus TCP 从站端口'},
  'net.sshPort':  {type:'port',  label:'SSH 服务端口'},
  'net.ntpPort':  {type:'port',  label:'NTP 服务端口'},
  'time.tz':      {type:'enum',  label:'时区', opts:'tz'},
  'time.ntp1':    {type:'host',  label:'NTP 服务器 1'},
  'time.ntp2':    {type:'hostOpt', label:'NTP 服务器 2'},
  'time.period':  {type:'int',   label:'校时周期', min:1, max:1440, unit:'分钟'},
  'time.prio':    {type:'int',   label:'优先级', min:1, max:99, unit:''},
  'log.level':    {type:'enum',  label:'日志级别', opts:'level'},
  'log.keepDays': {type:'int',   label:'保留天数', min:1, max:3650, unit:'天'},
  'log.fileSize': {type:'int',   label:'单文件大小', min:1, max:1024, unit:'MB'},
  'log.roll':     {type:'enum',  label:'文件滚动', opts:'roll'},
  'log.storage':  {type:'int',   label:'存储容量', min:1, max:1048576, unit:'MB'},
  'log.cache':    {type:'enum',  label:'缓存策略', opts:'cache'}
};
function sysCheckField(key, val){
  const r = SYS_RULES[key];
  if(!r) return null;
  const v = String(val === undefined || val === null ? '' : val).trim();
  if(r.type === 'ip')    return sysIsIpv4(v) ? null : (r.label + '必须是合法的 IPv4 地址');
  if(r.type === 'mask')  return sysIsMask(v) ? null : (r.label + '必须是连续的子网掩码，如 255.255.255.0');
  if(r.type === 'host')  return sysIsHost(v) ? null : (r.label + '必须是域名或 IPv4 地址');
  if(r.type === 'hostOpt') return (!v || sysIsHost(v)) ? null : (r.label + '必须是域名或 IPv4 地址');
  if(r.type === 'port'){
    if(!sysIsInt(v)) return (r.label + '必须是整数');
    const n = Number(v);
    return (n >= 1 && n <= 65535) ? null : (r.label + '必须在 1 ~ 65535 之间');
  }
  if(r.type === 'int'){
    if(!sysIsInt(v)) return (r.label + '必须是非负整数');
    const n = Number(v);
    if(n < r.min) return (r.label + '不能小于 ' + r.min + (r.unit ? ' ' + r.unit : ''));
    if(r.max && n > r.max) return (r.label + '不能大于 ' + r.max + (r.unit ? ' ' + r.unit : ''));
    return null;
  }
  if(r.type === 'enum'){
    const list = SYS_OPTS[r.opts] || [];
    return list.indexOf(v) >= 0 ? null : (r.label + '不在可选范围');
  }
  return null;
}
/* 校验全部分组（不只是当前分组：草稿里可能存着别组的非法值） */
function sysValidate(){
  const errs = [];
  Object.keys(SYS_RULES).forEach(key => {
    const g = key.split('.')[0];
    const f = key.split('.')[1];
    const v = sysView(g)[f];
    const msg = sysCheckField(key, v);
    if(msg) errs.push({key:key, group:g, field:f, msg:msg});
  });
  return errs;
}
/* 错误汇总：切到第一个出错分组，当前分组所有非法字段标红并聚焦第一个；
   #sysErr 输出“共 N 项 + 各分组明细”，模型一个字节都不动 */
function sysShowErrors(errs){
  if(!Array.isArray(errs) || !errs.length) return;
  const first = errs[0];
  if(first.group !== sysCur){ sysCur = first.group; renderSystem(); }
  $$('#sysCol [data-k]').forEach(el => el.classList.remove('bad'));
  errs.filter(err => err.group === sysCur).forEach(err => {
    const el = document.querySelector('#sysCol [data-k="' + err.key + '"]');
    if(el) el.classList.add('bad');
  });
  const firstEl = document.querySelector('#sysCol [data-k="' + first.key + '"]');
  if(firstEl) firstEl.focus();
  const box = $('#sysErr');
  if(box){
    const names = {};
    sysGroups.forEach(g => { names[g.id] = g.name; });
    const byGroup = {};
    errs.forEach(err => { (byGroup[err.group] = byGroup[err.group] || []).push(err.msg); });
    box.textContent = `共 ${errs.length} 项不合法（当前定位「${names[first.group] || first.group}」）\n`
      + Object.keys(byGroup).map(g => (names[g] || g) + '：' + byGroup[g].join('；')).join('\n');
  }
}
function sysClearError(){
  $$('#sysCol [data-k]').forEach(el => el.classList.remove('bad'));
  const box = $('#sysErr');
  if(box) box.textContent = '';
}
/* 系统配置对运行时的实际影响：日志级别是日志面板的显示下限，
   保存 / 恢复默认 / 导入配置后都要立刻按新级别重排，不能等用户切页或点日志筛选 */
function applySysEffects(){
  if(typeof renderLog !== 'function') return;
  const tab = $('.log-tab.on');
  renderLog(tab ? tab.dataset.log : 'log');
}
/* ---------- 保存 / 恢复默认 ---------- */
function sysSaveConfig(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
    toast('实时模式请使用各分组内的专用保存按钮（NTP / 系统参数）');
    return;
  }
  sysWriteForm();
  const errs = sysValidate();
  if(errs.length){ sysShowErrors(errs); toast('系统配置有 ' + errs.length + ' 项不合法，未保存'); return; }
  /* 全部合法才写模型 */
  const n = sysDirtyGroups().length;   /* 提交范围是整页：把本次真正变更的分组数说清楚 */
  Object.keys(sysState).forEach(g => {
    if(sysDraft && sysDraft[g]) sysState[g] = Object.assign({}, sysState[g], sysDraft[g]);
  });
  sysDraft = null;
  sysSavedAt = new Date();
  if(n && typeof cfgMarkDirty === 'function') cfgMarkDirty();
  renderSystem();
  sysClearError();   /* #sysErr 在 #sysBody 之外，重渲染不会清；保存成功后必须显式清掉旧错误文案 */
  applySysEffects();
  toast(n > 1 ? '系统配置已保存（' + n + ' 个分组）' : '系统配置已保存');
}
async function sysResetConfig(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
    toast('实时模式不支持恢复默认系统配置');
    return;
  }
  if(!(await gwConfirm('恢复默认会覆盖当前已保存的系统配置，并丢弃未保存的修改，确定继续？', {title:'恢复默认系统配置', danger:true, okText:'恢复默认'}))){ toast('已取消恢复'); return; }
  sysState = JSON.parse(JSON.stringify(SYS_DEFAULT));
  sysDraft = null;
  sysSavedAt = new Date();
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  renderSystem();
  sysClearError();   /* 同保存路径：#sysErr 不在 #sysBody 内，回填默认值后残留的旧报错要清掉 */
  applySysEffects();
  toast('已恢复系统配置默认值');
}
/* 放弃未保存修改：只回滚草稿，不动已保存值和恢复出厂设置的默认值 */
async function sysDiscardDraft(){
  if(!sysDirty()) return;
  if(!(await gwConfirm('放弃全部未保存的系统配置修改，恢复为上次保存的值？', {title:'放弃未保存修改', danger:true, okText:'放弃修改'}))) return;
  sysDraft = null;
  sysClearError();
  renderSystem();
  toast('已放弃未保存的系统配置修改');
}
/* 导出系统信息：已保存配置 + 硬件读数快照（纯前端生成，与采集配置导出同一套路）
   导出的是 sysState（已保存值），草稿里的未保存修改不在其中——有改动时在 toast 里写明，避免误以为导出了最新编辑 */
function exportSystemInfo(){
  const dirty = sysDirty();
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const live = sysIsLive();
  const lvCache = live ? (GwLiveBridge.getSystemCache() || {}) : {};
  const info = live
    ? {
        schema: 'gateway-system-info',
        mode: 'live',
        exportedAt: d.toISOString(),
        /* 导出快照带上采集时间与失败来源，避免把保留的旧值/缺失字段误当成实时完整数据 */
        fetchedAt: lvCache.at ? new Date(lvCache.at).toISOString() : null,
        failedSources: Array.isArray(lvCache.failed) ? lvCache.failed : [],
        version: lvCache.version || null,
        ntp: lvCache.ntp || null,
        diagnostics: lvCache.diag || null,
        status: lvCache.status || null,
        archives: lvCache.archives || null,
        whoami: lvCache.whoami || null
      }
    : {
        schema: 'gateway-system-info',
        exportedAt: d.toISOString(),
        config: sysState,
        hardware: hwSnapshot()
      };
  const blob = new Blob([JSON.stringify(info, null, 2)], {type:'application/json'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = '系统信息_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-'
    + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.json';
  document.body.appendChild(a);   /* 必须挂到 DOM 再点：游离的 <a> 在 Firefox / Safari 里不触发下载 */
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(dirty ? '已导出系统信息（不含未保存的修改）' : '已导出系统信息');
}
/* ---------- 实时模式（live）：系统页展示后端真实信息 + 安全子集写操作 ----------
   读接口：/api/version、/api/ntp/status、/api/diagnostics/gateway、/api/status、
   /api/diagnostics/logs/archives、/api/auth/whoami、/api/health/*、/api/watchdog/* 等；
   写操作：POST /api/system/settings（日志/保留/队列/Web 子集）、POST /api/ntp/sync、
   POST /api/auth/password、证书上传/续期、看门狗内部服务重启。
   旧版整页 sysState 表单在 live 下禁用，不再展示 SYS_DEFAULT 演示值。 */
function sysIsLive(){
  return typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive();
}
let sysLiveBusy = false;
let sysLiveLoadErr = '';
/* 实时加载失败退避：失败后 cache.at 不会推进，若立即重绘会再次触发加载形成微任务死循环 */
let sysLiveFailAt = 0;
function sysFmtTs(ms){
  if(!ms || !isFinite(Number(ms))) return '—';
  const d = new Date(Number(ms));
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function sysFmtBytes(n){
  const v = Number(n);
  if(!isFinite(v) || v < 0) return '—';
  if(v >= 1024 * 1024 * 1024) return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if(v >= 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
  if(v >= 1024) return (v / 1024).toFixed(1) + ' KB';
  return v + ' B';
}
function sysFmtClock(ms){
  if(!ms || !isFinite(Number(ms))) return '—';
  const d = new Date(Number(ms)), p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
/* 概览/南向页统一口径的设备在线数（按采集器运行态，含未绑定设备点位）；用于与后端健康报告口径对照 */
function sysUiDevCounts(){
  if(typeof deviceMeta === 'undefined' || !deviceMeta) return null;
  const keys = Object.keys(deviceMeta);
  if(!keys.length) return { total: 0, online: 0 };
  const online = keys.filter(k => {
    const m = deviceMeta[k];
    if(!m) return false;
    return typeof isDeviceOnline === 'function' ? isDeviceOnline(m) : (m.offline !== true && m.enabled !== '停用');
  }).length;
  return { total: keys.length, online: online };
}
/* 实时表单字段级错误标记：失败字段标红并聚焦，用户改完再保存即可恢复 */
function sysLvClearBad(ids){
  ids.forEach(id => { const el = document.getElementById(id); if(el) el.classList.remove('bad'); });
}
function sysLvBadFocus(ids, focusId){
  ids.forEach(id => { const el = document.getElementById(id); if(el) el.classList.add('bad'); });
  const f = document.getElementById(focusId || ids[0]);
  if(f) f.focus();
}
function sysLiveField(label, value, id){
  const v = (value === undefined || value === null || value === '' || (typeof value === 'number' && !isFinite(value))) ? '—' : String(value);
  return '<div class="fld"><label>' + escHtml(label) + '</label><input' + (id ? ' id="' + escHtml(id) + '"' : '') + ' value="' + escHtml(v) + '" readonly /></div>';
}
function sysLiveRow(label, value){
  return '<div class="fp-frow">' + sysLiveField(label, value) + '</div>';
}
function sysQueueRetention(queue, field){
  const q = queue || {};
  const legacy = Number(q.retention_days);
  const direct = Number(q[field]);
  if(q[field] !== undefined && q[field] !== null && Number.isFinite(direct) && direct > 0) return direct;
  if(Number.isFinite(legacy) && legacy > 0) return legacy;
  return 30;
}
function sysFmtDays(v){
  if(v === null || v === undefined || !isFinite(Number(v))) return '—';
  const n = Number(v);
  return (n >= 100 ? n.toFixed(0) : (n >= 10 ? n.toFixed(1) : n.toFixed(2))) + ' 天';
}
function sysRetentionPresetOf(raw, agg){
  const r = Number(raw), a = Number(agg);
  if(r === 7 && a === 30) return 'standard';
  if(r === 7 && a === 90) return 'long';
  if(r === 7 && a === 365) return 'xlong';
  return 'custom';
}
function sysCapLimitByDisk(hc){
  const diskCap = Number(hc && hc.max_rows_by_disk);
  const cap = (Number.isFinite(diskCap) && diskCap > 0) ? diskCap : 50000000;
  return Math.max(200000, Math.min(50000000, cap));
}
function sysRecommendedMaxRows(hc, days){
  const dailyRaw = Number(hc && hc.daily_raw_rows) || 0;
  const d = Number(days);
  if(!dailyRaw || !(d > 0)) return null;
  const need = Math.ceil(dailyRaw * d);
  return Math.max(200000, Math.min(sysCapLimitByDisk(hc), need));
}
function sysCapSummaryText(){
  const cache = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getSystemCache) ? GwLiveBridge.getSystemCache() : {};
  const hc = cache && cache.health && cache.health.history_capacity;
  if(!hc || typeof hc !== 'object') return '自动（等待健康报告）';
  const dailyRaw = Number(hc.daily_raw_rows) || 0;
  if(!dailyRaw) return '自动（当前没有启用点位）';
  const rawEl = document.getElementById('sysSetRawRetention');
  const maxEl = document.getElementById('sysSetMaxRows');
  const days = Number(rawEl && rawEl.value) || Number(hc.raw_retention_days) || 0;
  const maxRows = Number(maxEl && maxEl.value) || Number(hc.max_rows) || 0;
  const need = Math.ceil(dailyRaw * days);
  const target = Math.max(200000, Math.min(sysCapLimitByDisk(hc), need));
  const savedMaxRows = Number(hc.max_rows) || 0;
  const pending = savedMaxRows > 0 && maxRows !== savedMaxRows;
  const suffix = pending ? '（保存后生效）' : '';
  if(maxRows >= need){
    return '自动：' + maxRows.toLocaleString('en-US') + ' 行（可满足 ' + days + ' 天）' + suffix;
  }
  return '自动：建议 ' + target.toLocaleString('en-US') + ' 行（当前 ' + maxRows.toLocaleString('en-US') + ' 行，约可存 ' + sysFmtDays(maxRows / dailyRaw) + '）' + suffix;
}
function sysUpdateCapSummary(){
  const el = document.getElementById('sysCapSummary');
  if(el) el.textContent = sysCapSummaryText();
}
function sysSyncRetentionPreset(){
  const presetEl = document.getElementById('sysRetentionPreset');
  const rawEl = document.getElementById('sysSetRawRetention');
  const aggEl = document.getElementById('sysSetAggRetention');
  if(!presetEl || !rawEl || !aggEl) return;
  presetEl.value = sysRetentionPresetOf(rawEl.value, aggEl.value);
}
function sysApplyRetentionPreset(preset){
  const rawEl = document.getElementById('sysSetRawRetention');
  const aggEl = document.getElementById('sysSetAggRetention');
  const maxEl = document.getElementById('sysSetMaxRows');
  const adv = document.getElementById('sysAdvanced');
  if(preset === 'custom'){
    if(adv) adv.open = true;
    if(rawEl) rawEl.focus();
    sysUpdateHistoryEstimate();
    return;
  }
  const pairs = { standard: [7, 30], long: [7, 90], xlong: [7, 365] };
  const pair = pairs[preset];
  if(!rawEl || !aggEl || !pair) return;
  rawEl.value = String(pair[0]);
  aggEl.value = String(pair[1]);
  rawEl.dataset.dirty = '1';
  aggEl.dataset.dirty = '1';
  const cache = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getSystemCache) ? GwLiveBridge.getSystemCache() : {};
  const hc = cache && cache.health && cache.health.history_capacity;
  const rec = sysRecommendedMaxRows(hc, pair[0]);
  if(maxEl && rec){
    maxEl.value = String(rec);
    maxEl.dataset.dirty = '1';
  }
  sysUpdateHistoryEstimate();
}
function sysApplyRecommendedMaxRows(rows){
  const maxEl = document.getElementById('sysSetMaxRows');
  if(!maxEl) return;
  const n = Math.floor(Number(rows));
  if(!Number.isInteger(n) || n < 200000 || n > 50000000) return;
  maxEl.value = String(n);
  maxEl.dataset.dirty = '1';
  sysUpdateHistoryEstimate();
  const days = ((document.getElementById('sysSetRawRetention') || {}).value || '').trim();
  toast('已按 ' + days + ' 天目标填入容量上限 ' + n.toLocaleString('en-US') + ' 行，保存后需重启网关生效');
}
function sysNtpSummaryText(){
  const server = (($('#sysNtpServer') || {}).value || '').trim();
  const period = (($('#sysNtpPeriodMin') || {}).value || '').trim();
  const mode = ($('#sysNtpMode') || {}).value || 'auto';
  if(!server) return '未配置 NTP 服务器';
  return (mode === 'auto' ? '自动：' : '手动：') + '每 ' + (period || '60') + ' 分钟向 ' + server + ' 校时一次';
}
function sysUpdateNtpSummary(){
  const el = document.getElementById('sysNtpSummary');
  if(el) el.textContent = sysNtpSummaryText();
}
function sysSyncNtpMode(){
  const modeEl = document.getElementById('sysNtpMode');
  const serverEl = document.getElementById('sysNtpServer');
  const periodEl = document.getElementById('sysNtpPeriodMin');
  if(!modeEl || !serverEl || !periodEl) return;
  const server = String(serverEl.value || '').trim().toLowerCase();
  const period = Number(String(periodEl.value || '').trim());
  modeEl.value = (server === 'ntp.aliyun.com' && period === 60) ? 'auto' : 'custom';
}
function sysApplyNtpMode(mode){
  const serverEl = document.getElementById('sysNtpServer');
  const periodEl = document.getElementById('sysNtpPeriodMin');
  const adv = document.getElementById('sysNtpAdvanced');
  if(mode === 'custom'){
    if(adv) adv.open = true;
    if(serverEl) serverEl.focus();
    sysUpdateNtpSummary();
    return;
  }
  if(serverEl){ serverEl.value = 'ntp.aliyun.com'; serverEl.dataset.dirty = '1'; }
  if(periodEl){ periodEl.value = '60'; periodEl.dataset.dirty = '1'; }
  sysUpdateNtpSummary();
}
function sysHistoryEstimateCalc(){
  const cache = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getSystemCache) ? GwLiveBridge.getSystemCache() : {};
  const hc = cache && cache.health && cache.health.history_capacity;
  if(!hc || typeof hc !== 'object'){
    return '<span class="gw-c-94">健康报告暂未返回历史容量预估数据。</span>';
  }
  const q = (cache && cache.config && cache.config.queue) || {};
  const domVal = (id, fallback) => {
    const el = document.getElementById(id);
    const n = el ? Number(String(el.value || '').trim()) : NaN;
    return (Number.isFinite(n) && n > 0) ? n : fallback;
  };
  const rawInput = domVal('sysSetRawRetention', Number(hc.raw_retention_days) || sysQueueRetention(q, 'raw_retention_days'));
  const aggInput = domVal('sysSetAggRetention', Number(hc.aggregated_retention_days) || sysQueueRetention(q, 'aggregated_retention_days'));
  const maxRowsInput = domVal('sysSetMaxRows', Number(hc.max_rows) || Number(q.max_rows) || 1000000);
  const maxAggInput = Math.max(200000, Number(domVal('sysSetMaxAggRows', Number(hc.max_aggregated_rows) || 5000000)) || 5000000);
  const dailyRaw = Number(hc.daily_raw_rows) || 0;
  const dailyAgg = Number(hc.daily_aggregated_rows) || 0;
  const aggDiskCap = Number(hc.aggregated_disk_cap_rows) || 0;
  const aggCap = aggDiskCap > 0 ? Math.min(aggDiskCap, maxAggInput) : (Number(hc.aggregated_cap_rows) || 0);
  const activePoints = Number(hc.active_points) || 0;
  const rawBytesPerRow = Number(hc.raw_bytes_per_row) || 200;
  const diskTotal = Number(hc.disk_total_bytes) || 0;
  const diskBudgetPct = Number(hc.disk_budget_pct) || 75;
  const rawDiskBudget = Number(hc.raw_disk_budget_bytes) || 0;
  if(!dailyRaw){
    return '<span class="gw-c-94">当前没有启用点位，暂无历史容量预估。</span>';
  }
  const byRows = maxRowsInput / dailyRaw;
  let rawDays = Math.min(byRows, rawInput);
  const pressureDays = (maxRowsInput * 0.9) / dailyRaw;
  const needRows = Math.ceil(dailyRaw * rawInput);
  const diskKnown = diskTotal > 0;
  const maxRowsByDisk = diskKnown ? Math.min(50000000, Math.floor(rawDiskBudget / (rawBytesPerRow * 2))) : null;
  const byDiskDays = (diskKnown && maxRowsByDisk !== null) ? maxRowsByDisk / dailyRaw : null;
  if(byDiskDays !== null && byDiskDays < rawDays) rawDays = byDiskDays;
  const rawStorageBytes = maxRowsInput * rawBytesPerRow;
  const rawWithBackupBytes = rawStorageBytes * 2;
  const rawDiskExceeded = diskKnown && rawWithBackupBytes > rawDiskBudget;
  const retentionDiskExceeded = diskKnown && needRows > maxRowsByDisk;
  const dailyHourly = Number(hc.daily_hourly_rows) || activePoints * 24;
  const minuteTierDays = Number(hc.aggregated_minute_tier_days) || 7;
  const minuteTierSpan = Math.max(0, minuteTierDays - 1);
  const aggByCap = dailyAgg > 0 ? aggCap / dailyAgg : null;
  // 聚合表只写入 24h 之前的完整分钟桶：保留 N 天时桶覆盖至多 N-1 天；
  // 24h~7d 保留分钟桶，超过 7d 的分钟桶压成小时桶（行数约为分钟桶 1/60）。
  const aggBucketRetention = Math.max(0, aggInput - 1);
  const minuteSpan = Math.min(aggBucketRetention, minuteTierSpan);
  const hourlySpan = Math.max(0, aggBucketRetention - minuteTierSpan);
  let aggMinuteDays = null;
  let aggHourlyDays = null;
  if(aggByCap !== null){
    const minuteRowsNeed = dailyAgg * minuteSpan;
    if(aggCap <= minuteRowsNeed){
      aggMinuteDays = aggCap / dailyAgg;
      aggHourlyDays = 0;
    }else{
      aggMinuteDays = minuteSpan;
      aggHourlyDays = dailyHourly > 0 ? Math.min(hourlySpan, (aggCap - minuteRowsNeed) / dailyHourly) : 0;
    }
  }
  const aggDays = (aggMinuteDays === null) ? null : aggMinuteDays + aggHourlyDays;
  const aggCoverage = aggDays === null ? null : 1 + aggDays;
  const minuteQueryCoverage = (aggMinuteDays === null) ? null : 1 + aggMinuteDays;
  const fmtRows = n => Math.round(Number(n) || 0).toLocaleString('en-US');
  let aggCapacityMaxDays = null;
  if(aggByCap !== null){
    const fullMinuteRows = dailyAgg * minuteTierSpan;
    const bucketDays = aggCap <= fullMinuteRows
      ? aggCap / dailyAgg
      : minuteTierSpan + (dailyHourly > 0 ? (aggCap - fullMinuteRows) / dailyHourly : 0);
    aggCapacityMaxDays = 1 + bucketDays;
  }
  const maxAggDays = aggCapacityMaxDays === null ? null
    : Math.max(1, Math.min(3650, Math.floor(aggCapacityMaxDays)));
  const recMaxRows = sysRecommendedMaxRows(hc, rawInput);
  const applyRows = (byRows < rawInput && recMaxRows && recMaxRows > maxRowsInput && needRows <= 50000000) ? recMaxRows : null;
  const applyBtn = applyRows
    ? '<button type="button" class="btn-light sys-est-apply" data-sys-apply-rows="' + applyRows + '">'
      + (applyRows < needRows
        ? ('按磁盘上限调整（' + fmtRows(applyRows) + ' 行，约 ' + sysFmtDays(applyRows / dailyRaw) + '）')
        : ('按 ' + rawInput + ' 天目标调整（' + fmtRows(applyRows) + ' 行）'))
      + '</button>'
    : '';
  const cards = [];
  cards.push('<div class="sys-est-card"><div class="sys-est-k">原始历史可存</div><div class="sys-est-v">' + sysFmtDays(rawDays) + '</div><div class="sys-est-sub">容量压力线约 ' + sysFmtDays(pressureDays) + '</div></div>');
  cards.push('<div class="sys-est-card"><div class="sys-est-k">原始保留目标</div><div class="sys-est-v">' + rawInput + ' 天</div><div class="sys-est-sub">需约 ' + fmtRows(needRows) + ' 行</div></div>');
  if(aggDays !== null){
    cards.push('<div class="sys-est-card"><div class="sys-est-k">降采样覆盖</div><div class="sys-est-v">' + sysFmtDays(aggCoverage) + '</div><div class="sys-est-sub">24h~7d 分钟桶约 ' + sysFmtDays(aggMinuteDays) + '、更早小时桶约 ' + sysFmtDays(aggHourlyDays) + '</div></div>');
  }
  if(maxAggDays !== null){
    const cappedByConfig = maxAggDays >= 3650;
    const maxSub = '原始保留 ' + rawInput + ' 天时；'
      + (cappedByConfig
        ? ('配置上限 3650 天，容量可支撑约 ' + fmtRows(aggCapacityMaxDays) + ' 天')
        : ('受聚合表容量限制，约 ' + sysFmtDays(aggCapacityMaxDays)));
    cards.push('<div class="sys-est-card"><div class="sys-est-k">聚合历史最多可存</div><div class="sys-est-v">' + maxAggDays + ' 天</div><div class="sys-est-sub">' + maxSub + '</div></div>');
  }
  const notes = [];
  const actualTotalBytes = Number(hc.actual_total_bytes);
  const actualText = (Number.isFinite(actualTotalBytes) && actualTotalBytes > 0)
    ? ('；当前实际库文件+备份约 ' + sysFmtBytes(actualTotalBytes) + '（含原始表与聚合表）')
    : '';
  if(diskKnown){
    if(rawDiskExceeded){
      notes.push('<div class="sys-est-note warn">注意：当前队列上限 ' + fmtRows(maxRowsInput) + ' 行按 200B/行估算原始库+备份约占用 ' + sysFmtBytes(rawWithBackupBytes) + actualText + '，超过磁盘预算约 ' + sysFmtBytes(rawDiskBudget) + '（按分区容量 ' + diskBudgetPct + '% 预留聚合/WAL/日志后估算）；该磁盘最多约可承载 ' + fmtRows(maxRowsByDisk) + ' 行原始数据（约 ' + sysFmtDays(byDiskDays) + '），长期断网待补传时可能提前占满磁盘。</div>');
    }else{
      notes.push('<div class="sys-est-note">磁盘校验：按当前队列上限估算原始库+备份约 ' + sysFmtBytes(rawWithBackupBytes) + '（200B/行）' + actualText + '，在磁盘预算约 ' + sysFmtBytes(rawDiskBudget) + ' 内。</div>');
    }
  }
  if(needRows > 50000000){
    notes.push('<div class="sys-est-note warn">注意：按 ' + rawInput + ' 天保留需约 ' + fmtRows(needRows) + ' 行，超过单机队列上限 50000000 行，无法仅靠调大上限满足；请缩短原始保留期或降低采集频率。</div>');
  }else if(byRows < rawInput){
    notes.push('<div class="sys-est-note warn">注意：原始保留天数 ' + rawInput + ' 天受队列上限限制，实际约 ' + sysFmtDays(byRows) + '；按 ' + rawInput + ' 天保留建议队列上限至少 ' + fmtRows(needRows) + ' 行（当前 ' + fmtRows(maxRowsInput) + '）。' + (applyBtn ? ' ' + applyBtn : '') + '</div>');
  }else{
    notes.push('<div class="sys-est-note">原始保留天数 ' + rawInput + ' 天在当前队列容量内可满足（需约 ' + fmtRows(needRows) + ' 行）。</div>');
  }
  if(diskKnown && retentionDiskExceeded && !rawDiskExceeded){
    notes.push('<div class="sys-est-note warn">注意：按 ' + rawInput + ' 天保留需 ' + fmtRows(needRows) + ' 行，超过磁盘预算可承载约 ' + fmtRows(maxRowsByDisk) + ' 行（约 ' + sysFmtDays(byDiskDays) + '）；本地无法保留满 ' + rawInput + ' 天，请缩短原始保留期、降低采集频率或外部归档。</div>');
  }
  if(hc.max_rows_restart_required && Number(hc.max_rows_runtime) > 0 && maxRowsInput === Number(hc.max_rows)){
    notes.push('<div class="sys-est-note warn">注意：队列上限配置为 ' + fmtRows(maxRowsInput) + ' 行，运行时存储层仍为 ' + fmtRows(hc.max_rows_runtime) + ' 行，重启网关后生效。</div>');
  }
  const savedMaxRows = Number(hc.max_rows) || Number(q.max_rows) || 0;
  if(savedMaxRows > 0 && maxRowsInput !== savedMaxRows){
    notes.push('<div class="sys-est-note">容量上限将由 ' + fmtRows(savedMaxRows) + ' 行调整为 ' + fmtRows(maxRowsInput) + ' 行，保存后需重启网关生效。</div>');
  }
  const savedMaxAggRows = Number(hc.max_aggregated_rows) || 5000000;
  if(savedMaxAggRows > 0 && maxAggInput !== savedMaxAggRows){
    notes.push('<div class="sys-est-note">聚合表行数上限将由 ' + fmtRows(savedMaxAggRows) + ' 行调整为 ' + fmtRows(maxAggInput) + ' 行，保存后在线生效（受磁盘 2% 预算约 ' + fmtRows(aggDiskCap) + ' 行约束）。</div>');
  }
  if(aggDays !== null){
    const maxAggNote = maxAggDays === null ? ''
      : ('；原始保留 ' + rawInput + ' 天时，聚合历史最多可存 ' + maxAggDays + ' 天'
         + (maxAggDays >= 3650 && aggCapacityMaxDays !== null ? '（配置上限；容量可支撑约 ' + fmtRows(aggCapacityMaxDays) + ' 天）' : ''));
    notes.push('<div class="sys-est-note">聚合历史：当前聚合表上限约 ' + fmtRows(aggCap) + ' 行（配置上限 ' + fmtRows(maxAggInput) + ' 行，可在高级设置调整，受磁盘 2% 预算约束）；保留目标 ' + aggInput + ' 天' + maxAggNote + '。</div>');
    if(aggDays + 0.01 < aggBucketRetention){
      notes.push('<div class="sys-est-note warn">注意：聚合保留天数 ' + aggInput + ' 天受聚合表容量限制，实际桶覆盖约 ' + sysFmtDays(aggDays) + '（含近 24h 原始约 ' + sysFmtDays(aggCoverage) + '）。</div>');
    }
    if(rawDays > aggCoverage + 0.01 || rawDays > minuteQueryCoverage + 0.01){
      notes.push('<div class="sys-est-note warn">说明：降采样查询桶宽 ≥ 1 小时约覆盖 ' + sysFmtDays(aggCoverage) + '（含小时桶）；桶宽 1 分钟~1 小时约覆盖 ' + sysFmtDays(minuteQueryCoverage) + '（仅分钟桶 + 近 24h 原始）；原始精度查询约 ' + sysFmtDays(rawDays) + '。</div>');
    }
  }
  if(hc.pending_rows_bypass_retention){
    notes.push('<div class="sys-est-note">提示：未送达的待补传行不按原始保留期清理，长期断网时会继续占用队列上限，可能提前触发容量淘汰。</div>');
  }
  return '<div class="sys-est">'
    + '<div class="sys-est-top">启用点位 ' + activePoints + ' 个，预计每天新增原始历史 ' + fmtRows(dailyRaw) + ' 行、聚合历史 ' + fmtRows(dailyAgg) + ' 行。</div>'
    + '<div class="sys-est-grid">' + cards.join('') + '</div>'
    + (notes.length ? '<div class="sys-est-notes">' + notes.join('') + '</div>' : '')
    + '</div>';
}
function sysUpdateHistoryEstimate(){
  const el = document.getElementById('sysHistoryEstimate');
  if(el) el.innerHTML = sysHistoryEstimateCalc();
  sysUpdateCapSummary();
}
function sysLiveBodies(cache){
  const cfgReady = !!(cache && cache.config && typeof cache.config === 'object');
  const diag = cache.diag || {};
  const status = cache.status || {};
  const ver = cache.version || {};
  const ntp = cache.ntp || {};
  const who = cache.whoami || {};
  const ifaces = Array.isArray(diag.net_interfaces) ? diag.net_interfaces : [];
  const arch = (cache.archives && Array.isArray(cache.archives.archives)) ? cache.archives.archives : [];
  const queueCfg = (cache && cache.config && cache.config.queue) || {};
  const rawRetentionVal = sysQueueRetention(queueCfg, 'raw_retention_days');
  const aggRetentionVal = sysQueueRetention(queueCfg, 'aggregated_retention_days');
  const savedMaxRowsVal = Number(queueCfg.max_rows) || 1000000;
  const savedMaxAggRowsVal = Number(queueCfg.max_aggregated_rows)
    || Number(cache.health && cache.health.history_capacity && cache.health.history_capacity.max_aggregated_rows)
    || 5000000;
  const retentionPresetVal = sysRetentionPresetOf(rawRetentionVal, aggRetentionVal);
  let maxRowsVal = savedMaxRowsVal;
  if(cfgReady && retentionPresetVal !== 'custom'){
    const rec = sysRecommendedMaxRows(cache.health && cache.health.history_capacity, Number(rawRetentionVal));
    if(rec && maxRowsVal < rec) maxRowsVal = rec;
  }
  const maxRowsDirtyAttr = maxRowsVal !== savedMaxRowsVal ? ' data-dirty="1"' : '';
  const timeState = (typeof sysState !== 'undefined' && sysState && sysState.time) || {};
  const ntpServerVal = timeState.ntp1 || 'ntp.aliyun.com';
  const ntpPeriodVal = timeState.period || '60';
  const ntpSecVal = Number(timeState.periodSec) || 0;
  const ntpAutoVal = String(ntpServerVal).trim().toLowerCase() === 'ntp.aliyun.com'
    && (ntpSecVal === 3600 || (!ntpSecVal && Number(ntpPeriodVal) === 60));
  const ifaceHtml = ifaces.length
    ? ifaces.slice(0, 4).map(n => `<div class="fp-frow">`
        + sysLiveField('网口名称', n.name) + sysLiveField('IP 地址', n.ip)
        + sysLiveField('状态', n.status === 'up' ? '已连接 (up)' : '未连接 (down)')
        + sysLiveField('收 / 发字节', (sysFmtBytes(n.rx) + ' / ' + sysFmtBytes(n.tx)))
        + `</div>`).join('')
    : '<div class="fp-empty">后端未返回网口信息</div>';
  const clockTrust = ntp.clock_trusted === true ? '可信' : (ntp.clock_trusted === false ? '不可信' : '—');
  const archRows = arch.length
    ? `<div class="fp-tbl-scroll"><table class="fp-table"><thead><tr><th>日期</th><th>大小</th><th>状态</th><th>下载</th></tr></thead><tbody>`
      + arch.slice(0, 12).map(a => `<tr><td>${escHtml(a.date || '—')}</td><td class="num">${escHtml(sysFmtBytes(a.size_bytes))}</td><td>${a.current ? '<span class="tag en-on">当前写入</span>' : '<span class="tag">归档</span>'}</td>`
        + `<td>${a.date ? `<button class="btn-light" type="button" data-sys-archive="${escHtml(a.date)}" title="下载该日期日志归档">下载</button>` : '—'}</td></tr>`).join('')
      + `</tbody></table></div>`
    : '<div class="fp-empty">后端未返回日志归档</div>';
  const warnList = Array.isArray(who.security_warnings) && who.security_warnings.length
    ? '<div class="fp-hint">安全提示：' + who.security_warnings.map(w => escHtml(String(w))).join('；') + '</div>' : '';
  /* ---- P1-B：健康报告 / 看门狗 / 磁盘历史 / 证书 ---- */
  const health = cache.health || {};
  const healthSummary = health.summary || {};
  const healthProblems = Array.isArray(health.problems) ? health.problems : [];
  const healthStatus = health.status === 'ok' ? '正常 (ok)' : (health.status === 'degraded' ? '降级 (degraded)' : (health.status === 'critical' ? '严重 (critical)' : '—'));
  /* 健康报告的设备在线数来自后端健康报告口径；与概览/南向页按采集器运行态统计的在线数可能不同，
     仅在两者确实不一致时给出对照说明，避免用户误以为数据互相打架 */
  const uiDevs = sysUiDevCounts();
  const healthDevDiff = uiDevs && healthSummary.total_devices !== undefined
    && (Number(uiDevs.total) !== Number(healthSummary.total_devices) || Number(uiDevs.online) !== Number(healthSummary.online_devices))
    ? '<div class="fp-hint">概览/南向页当前口径：设备在线 ' + uiDevs.online + ' / ' + uiDevs.total + ' 台（按采集器运行态统计，含未绑定设备的点位）；健康报告按后端设备表统计。</div>'
    : '';
  const healthHtml = `
      <div class="fp-form">
        <div class="fp-fsec">健康报告</div>
        <div class="fp-frow">
          ${sysLiveField('综合状态', healthStatus)}
          ${sysLiveField('设备（配置 / 采集 / 在线）', (healthSummary.total_devices !== undefined ? healthSummary.total_devices : '—') + ' / ' + (healthSummary.collecting_devices !== undefined ? healthSummary.collecting_devices : '—') + ' / ' + (healthSummary.online_devices !== undefined ? healthSummary.online_devices : '—'))}
          ${sysLiveField('总线数', healthSummary.bus_count)}
          ${sysLiveField('近 24h 成功率', healthSummary.success_rate !== null && healthSummary.success_rate !== undefined ? healthSummary.success_rate + ' %' : '—')}
        </div>
        <div class="fp-frow">
          ${sysLiveField('队列积压', healthSummary.queue_len)}
          ${sysLiveField('磁盘水位', (healthSummary.disk_level || '—') + (healthSummary.disk_free_pct !== undefined && healthSummary.disk_free_pct !== null && isFinite(Number(healthSummary.disk_free_pct)) ? (' · 剩余 ' + (Math.round(Number(healthSummary.disk_free_pct) * 10) / 10) + '%') : ''))}
          ${sysLiveField('容量淘汰行数', healthSummary.queue_evicted_rows)}
        </div>
        ${healthDevDiff}
        <div class="fp-sep"></div>
        <div class="fp-fsec">问题清单<span class="tag">${healthProblems.length} 项</span></div>
        ${healthProblems.length
          ? '<div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>级别</th><th>问题</th><th>处置建议</th></tr></thead><tbody>'
            + healthProblems.map(p => `<tr><td class="${p.level === 'critical' ? 'pt-res-err' : 'pt-res-warn'}">${escHtml(String(p.level || '').toUpperCase() || '—')}</td><td>${escHtml(p.message || p.code || '')}</td><td>${escHtml(p.hint || '')}</td></tr>`).join('')
            + '</tbody></table></div>'
          : '<div class="fp-hint">当前没有健康问题。</div>'}
      </div>`;
  const wdStatusText = st => ({Running:'运行中', Restarting:'重启中', Stopped:'已停止', Unknown:'未知'}[st] || String(st || '—'));
  const wdServices = Array.isArray(cache.watchdogServices) ? cache.watchdogServices : [];
  const wdEvents = Array.isArray(cache.watchdogEvents) ? cache.watchdogEvents : [];
  const wdHtml = `
      <div class="fp-form">
        <div class="fp-fsec">看门狗服务</div>
        ${wdServices.length
          ? '<div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>服务</th><th>状态</th><th>PID</th><th>异常计数</th><th>操作</th></tr></thead><tbody>'
            + wdServices.map(s => {
                const isMain = String(s.name || '').indexOf('主进程') >= 0;
                const counts = [['panic', s.panic_count], ['publish_fail', s.publish_fail_count], ['collect_fail', s.collect_fail_count], ['stall', s.heartbeat_stall_count]]
                  .filter(it => Number(it[1]) > 0).map(it => it[0] + ' ' + Number(it[1]));
                const counters = counts.length ? counts.join(' · ') : '无异常';
                return `<tr><td>${escHtml(s.name || '—')}</td><td class="${s.status === 'Running' ? 'pt-res-ok' : 'pt-res-warn'}">${escHtml(wdStatusText(s.status))}</td>`
                  + `<td class="num">${escHtml(String(s.pid || 0))}</td><td>${escHtml(counters)}</td>`
                  + `<td>${isMain ? '<button class="btn-light" type="button" disabled title="主进程需由外部守护进程重启">重启</button>'
                    : `<button class="btn-light" type="button" data-sys-restart="${escHtml(s.name || '')}" title="通过配置重载重启该内部服务">重启</button>`}</td></tr>`;
              }).join('')
            + '</tbody></table></div>'
          : '<div class="fp-empty">暂无看门狗服务信息</div>'}
        <div class="fp-sep"></div>
        <div class="fp-fsec">自愈事件</div>
        ${wdEvents.length
          ? '<div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>时间</th><th>动作</th><th>对象</th><th>结果</th><th>说明</th></tr></thead><tbody>'
            + wdEvents.slice(0, 10).map(ev => `<tr><td class="gw-nowrap">${escHtml(sysFmtTs((Number(ev.time) || 0) * 1000))}</td><td>${escHtml(String(ev.action || ''))}</td><td>${escHtml(ev.target || '')}</td><td>${escHtml(ev.result || '')}</td><td>${escHtml(ev.detail || ev.reason || '')}</td></tr>`).join('')
            + '</tbody></table></div>'
          : '<div class="fp-hint">暂无自愈事件。</div>'}
      </div>`;
  const diskSamples = (cache.diskHistory && Array.isArray(cache.diskHistory.samples)) ? cache.diskHistory.samples : [];
  const lastDisk = diskSamples.length ? diskSamples[diskSamples.length - 1] : null;
  const diskHtml = `
      <div class="fp-form">
        <div class="fp-fsec">磁盘趋势</div>
        <div class="fp-frow">
          ${sysLiveField('采样点数', diskSamples.length)}
          ${sysLiveField('最新剩余空间', lastDisk ? (Number(lastDisk.free_pct).toFixed(1) + ' %') : '—')}
          ${sysLiveField('最新采样时间', lastDisk ? sysFmtTs(lastDisk.ts) : '—')}
        </div>
        ${diskSamples.length > 1
          ? '<div class="fp-hint">最近采样（剩余 %）：' + escHtml(diskSamples.slice(-12).map(x => Number(x.free_pct).toFixed(1)).join(' → ')) + '</div>'
          : '<div class="fp-hint">采样不足，等待网关累积磁盘健康数据。</div>'}
      </div>`;
  const certs = Array.isArray(cache.certs) ? cache.certs : [];
  const certHtml = `
      <div class="fp-form">
        <div class="fp-fsec">TLS 证书</div>
        ${certs.length
          ? '<div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>名称</th><th>类型</th><th>主题</th><th>到期时间</th><th>剩余天数</th><th>绑定用途</th></tr></thead><tbody>'
            + certs.map(c => {
                const days = Number(c.days_remaining);
                const cls = days < 0 ? 'pt-res-err' : (days < 30 ? 'pt-res-warn' : 'pt-res-ok');
                return `<tr><td>${escHtml(c.name || c.id || '—')}</td><td>${escHtml(c.cert_type || '—')}</td>`
                  + `<td title="${escHtml(c.subject || '')}">${escHtml(String(c.subject || '').slice(0, 42))}</td>`
                  + `<td class="gw-nowrap">${escHtml(sysFmtTs((Number(c.valid_to) || 0) * 1000))}</td>`
                  + `<td class="${cls}">${isFinite(days) ? (days + ' 天') : '—'}</td><td>${escHtml(c.bound_to || '未绑定')}</td></tr>`;
              }).join('')
            + '</tbody></table></div>'
          : '<div class="fp-empty">暂无证书信息</div>'}
        <div class="gw-row-mt8">
          <button class="btn-light" id="sysCertRenew" type="button" title="重新生成自签名证书">重新生成自签名证书</button>
          <button class="btn-light" id="sysCertUpload" type="button" title="上传替换证书与私钥">上传替换证书</button>
        </div>
        <div class="fp-hint">证书到期会影响 MQTT mTLS / OPC UA Server；续期或替换后请确认相关北向服务重连正常。</div>
      </div>`;
  return {
    net: {
      main: `
      <div class="fp-form">
        <div class="fp-fsec">网口状态<span class="tag">来自网关实时主机信息</span></div>
        ${ifaceHtml}
        <div class="fp-sep"></div>
        <div class="fp-hint">网口参数当前只读展示；修改网络配置需在部署环境 / config.json 中调整。</div>
      </div>`,
      auxTitle:'管理端口', auxHint:'来自网关配置 · 只读',
      aux: `
      <div class="fp-form">
        <div class="fp-fsec">管理端口</div>
        <div class="fp-frow">
          ${sysLiveField('Web 管理端口', cfgReady && sysState && sysState.net ? sysState.net.webPort : '—')}
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">修改端口需在部署环境 / config.json 的 web.listen_addr 中调整。</div>
      </div>`
    },
    time: {
      main: `
      <div class="fp-form">
        <div class="fp-fsec">系统时间</div>
        <div class="fp-frow">
          ${sysLiveField('当前网关时间', '', 'sysGwTime')}
          <div class="fld"><label>时间同步方式</label>
            <select id="sysNtpMode">
              <option value="auto"${ntpAutoVal ? ' selected' : ''}>自动校时（推荐）</option>
              <option value="custom"${ntpAutoVal ? '' : ' selected'}>手动指定服务器</option>
            </select>
            <div class="fp-hint gw-m0">自动使用默认 NTP 服务器，每 60 分钟校时一次；内网无外网时可手动指定。</div>
          </div>
          <div class="fld"><label>当前同步策略</label>
            <div class="sys-cap-summary" id="sysNtpSummary">自动</div>
          </div>
        </div>
        <div class="fp-sep"></div>
        <div class="sys-actions">
          <button class="btn-light pri" id="sysNtpSave" type="button" title="只修改时间同步方式 / NTP 服务器与校时周期并热重载">保存时间同步设置</button>
          <span class="fp-hint gw-m0">通常无需修改；保存后触发热重载，在线采集会短暂重载。</span>
        </div>
        <div class="fp-sep"></div>
        <details class="sys-adv" id="sysNtpAdvanced"${ntpAutoVal ? '' : ' open'}>
          <summary>高级设置（一般保持默认）</summary>
          <div class="sys-adv-body">
            <div class="fp-frow">
              <div class="fld"><label>NTP 服务器</label><input id="sysNtpServer" value="${escHtml(ntpServerVal)}" placeholder="如 ntp.aliyun.com" /></div>
              <div class="fld"><label>校时周期（分钟）</label><input id="sysNtpPeriodMin" inputmode="numeric" value="${escHtml(ntpPeriodVal)}" /></div>
            </div>
            <div class="fp-hint gw-m0">默认服务器 ntp.aliyun.com，每 60 分钟自动校时一次；内网无外网时填写可用的内网 NTP 服务器。</div>
          </div>
        </details>
      </div>`,
      auxTitle:'NTP 校时', auxHint:'实时状态与立即校时',
      aux: `
      <div class="fp-form">
        <div class="fp-fsec">校时状态</div>
        <div class="fp-frow">
          ${sysLiveField('校时状态', ntp.status || '—')}
          ${sysLiveField('时间来源', ntp.source || '—')}
          ${sysLiveField('上次校时', sysFmtTs(ntp.last_sync))}
          ${sysLiveField('时钟偏差 (ms)', ntp.offset_ms)}
        </div>
        <div class="fp-frow">
          ${sysLiveField('系统时钟', clockTrust)}
          ${sysLiveField('不可信原因', ntp.clock_untrust_reason || '')}
        </div>
        <div class="fp-sep"></div>
        <div class="gw-flex">
          <button class="btn-light pri" id="sysNtpSync" type="button" title="立即向 NTP 服务器校时并写入审计日志"><svg class="icon"><use href="#i-settings"/></svg>立即校时</button>
        </div>
        <div class="fp-hint">「立即校时」会立即向 NTP 服务器校时并写入审计日志；其余字段只读。</div>
      </div>`
    },
    user: {
      main: `
      <div class="fp-form">
        <div class="fp-fsec">当前登录账号<span class="tag">单账号</span></div>
        <div class="fp-frow">
          ${sysLiveField('用户名', who.username || '—')}
          ${sysLiveField('凭证类型', who.credential || '—')}
          ${sysLiveField('默认密码', who.using_default_password === true ? '是（建议修改）' : (who.using_default_password === false ? '否' : '—'))}
          ${sysLiveField('权限范围', Array.isArray(who.scopes) && who.scopes.length ? who.scopes.join(', ') : '—')}
        </div>
        <div class="fp-sep"></div>
        <div class="fp-fsec">修改密码</div>
        <div class="fp-frow">
          <div class="fld"><label>当前密码</label><input id="sysPwOld" type="password" autocomplete="current-password" /></div>
          <div class="fld"><label>新密码（6~64 位）</label><input id="sysPwNew" type="password" autocomplete="new-password" /></div>
          <div class="fld"><label>确认新密码</label><input id="sysPwNew2" type="password" autocomplete="new-password" /></div>
        </div>
        <div class="gw-mt8"><button class="btn-light pri" id="sysPwSubmit" type="button" title="校验当前密码后修改 web 登录密码，后端会轮换 api_token">修改密码</button></div>
        <div class="fp-hint">改密成功后旧 token 立即失效，后端返回的新 token 会自动写入当前会话（无需重新登录）。</div>
        <div class="fp-sep"></div>
        ${warnList}
        <div class="fp-hint">当前仅支持单账号登录，不支持多用户 / 角色管理；此处可修改该账号密码。</div>
      </div>`,
      auxTitle:'新增与权限', auxHint:'暂不支持',
      aux: `
      <div class="fp-form">
        <div class="gw-mt2"><button class="btn-light" disabled title="暂不支持账号新增与权限管理"><svg class="icon"><use href="#i-plus"/></svg>添加账号</button></div>
        <div class="fp-sep"></div>
        <div class="fp-hint">暂不支持新增账号与角色权限管理。</div>
      </div>`
    },
    log: {
      main: `
      <div class="fp-form sys-log-form">
      ${cfgReady ? `
        <div class="fp-fsec">日志级别</div>
        <div class="fp-frow sys-log-level-row">
          <div class="fld"><label>日志级别</label>
            <select id="sysSetLogLevel">
              ${[['trace','跟踪 Trace'],['debug','调试 Debug'],['info','信息 Info'],['warn','警告 Warn'],['error','错误 Error']].map(o =>
                `<option value="${o[0]}"${String((cache.config && cache.config.logging && cache.config.logging.level) || 'info').toLowerCase() === o[0] ? ' selected' : ''}>${o[1]}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="fp-sep"></div>
        <div class="fp-fsec">历史存储 <span class="tag">按目标自动配置</span></div>
        <div class="fp-frow sys-storage-row">
          <div class="fld"><label>历史数据保留</label>
            <select id="sysRetentionPreset">
              <option value="standard"${retentionPresetVal === 'standard' ? ' selected' : ''}>标准（原始 7 天 / 聚合 30 天）</option>
              <option value="long"${retentionPresetVal === 'long' ? ' selected' : ''}>长期（原始 7 天 / 聚合 90 天）</option>
              <option value="xlong"${retentionPresetVal === 'xlong' ? ' selected' : ''}>超长期（原始 7 天 / 聚合 365 天）</option>
              <option value="custom"${retentionPresetVal === 'custom' ? ' selected' : ''}>自定义</option>
            </select>
            <div class="fp-hint gw-m0">原始明细默认保留 7 天，聚合历史默认保留 30 天；容量上限会按原始保留天数与当前启用点位自动计算。</div>
          </div>
          <div class="fld"><label>容量上限（自动）</label>
            <div class="sys-cap-summary" id="sysCapSummary">自动</div>
          </div>
        </div>
        <div class="fp-hint gw-m0" id="sysHistoryEstimate">${sysHistoryEstimateCalc()}</div>
        <div class="fp-sep"></div>
        <div class="sys-actions">
          <button class="btn-light pri" id="sysSettingsSave" type="button" title="保存日志级别 / 保留策略 / 队列上限 / Web 站点配置子集并热重载">保存系统参数</button>
          <span class="fp-hint gw-m0">日志级别、保留天数与聚合表行数上限在线生效；队列容量上限与实时缓冲修改后需重启网关。</span>
        </div>
        <div class="fp-sep"></div>
        <details class="sys-adv" id="sysAdvanced"${retentionPresetVal === 'custom' ? ' open' : ''}>
          <summary>高级设置（一般保持默认）</summary>
          <div class="sys-adv-body">
            <div class="fp-fsec">保留与容量（手动覆盖）</div>
            <div class="fp-frow sys-storage-row">
              <div class="fld"><label>原始历史保留天数 (1~3650)</label><input id="sysSetRawRetention" type="number" min="1" max="3650" step="1" value="${escHtml(String(rawRetentionVal))}" /></div>
              <div class="fld"><label>聚合历史保留天数 (1~3650)</label><input id="sysSetAggRetention" type="number" min="1" max="3650" step="1" value="${escHtml(String(aggRetentionVal))}" /></div>
              <div class="fld"><label>队列行数上限</label><input id="sysSetMaxRows" type="number" min="200000" max="50000000" step="1000" value="${escHtml(String(maxRowsVal))}"${maxRowsDirtyAttr} /></div>
              <div class="fld"><label>聚合表行数上限 (20万~2000万)</label><input id="sysSetMaxAggRows" type="number" min="200000" max="20000000" step="10000" value="${escHtml(String(savedMaxAggRowsVal))}" /></div>
            </div>
            <div class="fp-hint gw-m0">队列行数上限会按保留目标自动计算；聚合表行数上限默认 500 万行，可在 20 万~2000 万行内调整（实际生效受磁盘 2% 预算约束，保存后在线生效）。</div>
            <div class="fp-sep"></div>
            <div class="fp-fsec">Web 会话与实时推送</div>
            <div class="fp-frow">
              <div class="fld"><label>匿名只读（需主 API Token）</label>
                <select id="sysSetAnon" disabled title="修改匿名只读需要主 API Token，Web 会话不提供主 token；请通过配置文件或 CLI 调整">
                  <option value="0"${(cache.config && cache.config.web && cache.config.web.allow_anon_read) ? '' : ' selected'}>禁止（推荐）</option>
                  <option value="1"${(cache.config && cache.config.web && cache.config.web.allow_anon_read) ? ' selected' : ''}>允许</option>
                </select>
                <div class="fp-hint gw-m0">修改此项需主 API Token，Web 会话下只读；请通过配置文件或 CLI 调整。</div>
              </div>
              <div class="fld"><label>实时广播缓冲（需重启）</label><input id="sysSetRtBuffer" type="number" min="64" max="1048576" step="64" value="${escHtml(String((cache.config && cache.config.web && cache.config.web.realtime_buffer) || 1024))}" /></div>
              <div class="fld"><label>实时并发连接上限</label><input id="sysSetMaxSubs" type="number" min="1" max="1024" step="1" value="${escHtml(String((cache.config && cache.config.web && cache.config.web.realtime_max_subscribers) || 64))}" /></div>
            </div>
            <div class="fp-hint gw-m0">以上为底层调优参数，一般保持默认（1024 / 64）；仅多客户端或高频推送卡顿时调整。</div>
          </div>
        </details>
      ` : `
        <div class="fp-fsec">系统参数（安全配置子集）</div>
        <div class="fp-empty">配置读取失败或尚未加载，暂时无法编辑系统参数；可点右上角「刷新数据」重试。</div>
      `}
        <div class="fp-sep"></div>
        <div class="fp-fsec">日志归档</div>
        ${archRows}
        <div class="gw-row-mt8">
          <button class="btn-light" id="sysLogDownloadCurrent" type="button" title="下载当前运行日志尾部">下载当前日志</button>
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">日志内容与实时流见工作台下方「消息日志栏」；NTP 参数在「时间 / NTP」分组保存。</div>
      </div>`,
      auxTitle:'日志与存储', auxHint:'只读 + 审计',
      aux: `
      <div class="fp-form">
        <div class="fp-fsec">运行日志</div>
        <div class="fp-frow">
          ${sysLiveField('运行状态', status.collect_today !== undefined ? '在线（接口可达）' : '—')}
          ${sysLiveField('队列积压', status.queue_length)}
          ${sysLiveField('今日采集', status.collect_today)}
          ${sysLiveField('今日告警', status.today_alerts)}
        </div>
        <div class="fp-sep"></div>
        <div class="gw-flex">
          <button class="btn-light" id="sysAuditOpen" type="button" title="按操作类型 / 对象 / 来源过滤查询审计日志">查询审计日志</button>
        </div>
        <div class="fp-hint">可按操作类型 / 对象 / 来源过滤查询审计日志。</div>
      </div>`
    },
    hw: {
      main: `
      <div class="fp-form">
        <div class="fp-fsec">主机资源</div>
        <div class="fp-frow">
          ${sysLiveField('CPU 使用率', diag.cpu_usage !== null && diag.cpu_usage !== undefined ? diag.cpu_usage + ' %' : '—')}
          ${sysLiveField('CPU 温度', diag.cpu_temp !== null && diag.cpu_temp !== undefined ? diag.cpu_temp + ' °C' : '—')}
          ${sysLiveField('内存使用率', diag.mem_usage !== null && diag.mem_usage !== undefined ? diag.mem_usage + ' %' : '—')}
          ${sysLiveField('系统平均负载', diag.load_avg)}
        </div>
        <div class="fp-frow">
          ${sysLiveField('进程数', diag.processes)}
          ${sysLiveField('主机运行时长', diag.host_uptime_str || '—')}
          ${sysLiveField('网关进程运行时长', diag.process_uptime_str || '—')}
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">平台不支持的主机指标显示「—」。</div>
      </div>
      ${healthHtml}
      ${diskHtml}`,
      auxTitle:'服务与看门狗', auxHint:'健康自愈与重启',
      aux: `
      <div class="fp-form">
        <div class="fp-fsec">磁盘占用</div>
        <div class="fp-frow">
          ${sysLiveField('存储占用率', diag.disk_usage !== null && diag.disk_usage !== undefined ? diag.disk_usage + ' %' : '—')}
        </div>
        <div class="fp-sep"></div>
        <div class="gw-flex-8">
          <button class="btn-light" id="sysHwRefresh" title="重新拉取主机诊断、健康报告与看门狗信息"><svg class="icon"><use href="#i-activity"/></svg>刷新读数</button>
        </div>
        <div class="fp-hint">点击「刷新读数」重新拉取主机诊断、健康报告与看门狗信息。</div>
      </div>
      ${wdHtml}`
    },
    about: {
      main: `
      <div class="fp-form">
        <div class="fp-fsec">设备信息</div>
        <div class="fp-frow">
          ${sysLiveField('服务', 'gatewayd (gateway-platform)')}
          ${sysLiveField('版本', ver.version)}
          ${sysLiveField('构建时间', ver.build_time)}
          ${sysLiveField('Git 提交', ver.git_hash)}
          ${sysLiveField('进程运行时长', diag.process_uptime_str || '—')}
          ${sysLiveField('当前账号', who.username || '—')}
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">型号 / 序列号 / 硬件版本等字段暂不可用，显示为「—」。</div>
      </div>
      ${certHtml}`,
      auxTitle:'维护操作', auxHint:'导出与升级',
      aux: `
      <div class="fp-form">
        <div class="gw-flex">
          <button class="btn-light" id="sysExport" title="导出当前后端只读系统信息快照"><svg class="icon"><use href="#i-download"/></svg>导出系统信息</button>
          <button class="btn-light" disabled title="固件更新检查需后端接口，当前未提供"><svg class="icon"><use href="#i-activity"/></svg>检查更新</button>
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">固件升级与恢复出厂暂不可用。</div>
      </div>`
    }
  };
}
function renderSystemLive(){
  sysRenderNav();
  sysSyncNav();
  const g = sysGroups.find(x => x.id === sysCur) || sysGroups[0];
  $('#sysTitle').textContent = g.name;
  $('#sysHint').textContent = g.hint;
  const roTag = $('#sysRoTag');
  if(roTag){ roTag.textContent = '实时模式 · 安全子集可写'; roTag.hidden = false; }
  const save = $('#sysSave'), reset = $('#sysReset'), discard = $('#sysDiscard');
  if(save){ save.disabled = true; save.title = '实时模式请使用各分组内的专用保存按钮（NTP / 系统参数）'; const sp = save.querySelector('span'); if(sp) sp.textContent = '分组保存'; }
  if(reset){ reset.disabled = true; reset.title = '实时模式：不支持恢复默认系统配置'; }
  if(discard) discard.hidden = true;
  const railDirty = $('#sysRailDirty'); if(railDirty) railDirty.hidden = true;
  const groupDirty = $('#sysGroupDirty'); if(groupDirty) groupDirty.hidden = true;
  const refreshBtn = $('#sysRefresh'); if(refreshBtn) refreshBtn.hidden = false;
  const cache = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getSystemCache) ? GwLiveBridge.getSystemCache() : { at: 0 };
  const failed = Array.isArray(cache.failed) ? cache.failed : [];
  const stamp = $('#sysStamp');
  if(stamp){
    if(!cache.at){
      stamp.textContent = '正在加载系统数据…';
      stamp.title = '';
    }else{
      stamp.textContent = '数据截至 ' + sysFmtClock(cache.at) + ' · 实时' + (failed.length ? ' · ' + failed.length + ' 个接口加载失败' : '');
      stamp.title = failed.length ? ('加载失败：' + failed.join('、')) : '';
    }
  }
  const bodies = sysLiveBodies(cache);
  const b = bodies[sysCur] || bodies.net;
  const sig = [sysCur, cache.at || 0, failed.join(','), sysLiveLoadErr, cache.config ? 'cfg' : 'nocfg'].join('|');
  const bodyHost = $('#sysBody');
  const canSkip = !!(bodyHost && bodyHost.dataset.sysSig === sig && bodyHost.dataset.g === sysCur);
  if(!canSkip){
    /* 刷新数据前保留用户尚未保存的实时表单草稿（NTP / 系统参数），避免重绘把输入冲回旧值 */
    const preserve = {};
    if(bodyHost){
      $$('#sysBody input, #sysBody select').forEach(el => {
        if(el.id && el.dataset.dirty === '1' && el.type !== 'password') preserve[el.id] = el.value;
      });
    }
    bodyHost.innerHTML = b.main;
    $('#sysAuxBody').innerHTML = b.aux || '';
    gwHydrateStyles($('#sysBody'));
    gwHydrateStyles($('#sysAuxBody'));
    $('#sysAuxTitle').textContent = b.auxTitle || '';
    $('#sysAuxHint').textContent = b.auxHint || '';
    Object.keys(preserve).forEach(id => {
      const el = document.getElementById(id);
      if(el){ el.value = preserve[id]; el.dataset.dirty = '1'; }
    });
    const presetEl = document.getElementById('sysRetentionPreset');
    if(presetEl && presetEl.dataset.dirty !== '1') sysSyncRetentionPreset();
    const ntpModeEl = document.getElementById('sysNtpMode');
    if(ntpModeEl && ntpModeEl.dataset.dirty !== '1') sysSyncNtpMode();
    sysUpdateNtpSummary();
    sysUpdateHistoryEstimate();
    bodyHost.dataset.sysSig = sig;
    bodyHost.dataset.g = sysCur;
    const tEl = document.getElementById('sysGwTime'); if(tEl) tEl.value = gwNowText();
    const hb = $('#sysHwRefresh');
    if(hb) hb.addEventListener('click', async () => {
      if(hb.disabled) return;
      hb.disabled = true;
      try{
        const c = await sysLiveRefresh(true);
        const f = (c && Array.isArray(c.failed)) ? c.failed : [];
        if(f.length) toast('部分数据加载失败：' + f.join('、') + '（已保留上次成功值）');
        else toast('已刷新网关诊断数据');
      }catch(err){
        toast('刷新网关诊断数据失败：' + ((err && err.message) || '未知错误'));
      }finally{
        if(document.contains(hb)) hb.disabled = false;
      }
    });
  }
  const errBox = $('#sysErr');
  if(errBox){
    errBox.textContent = sysLiveLoadErr
      ? ('系统数据刷新失败：' + sysLiveLoadErr + '；已保留上次数据，可点右上角「刷新数据」重试。')
      : (failed.length ? ('部分接口加载失败：' + failed.join('、') + '；已保留上次成功数据，可点右上角「刷新数据」重试。') : '');
  }
  if(!canSkip){
    const nb = $('#sysNtpSync');
  if(nb) nb.addEventListener('click', async () => {
    if(nb.disabled) return;
    const draftServer = $('#sysNtpServer') ? $('#sysNtpServer').value : null;
    const draftPeriod = $('#sysNtpPeriodMin') ? $('#sysNtpPeriodMin').value : null;
    nb.disabled = true;
    const old = nb.innerHTML;
    nb.textContent = '校时中…';
    try{
      await GwApi.syncNtp();
      toast('已触发 NTP 校时');
      await sysLiveRefresh(true);
      /* 立即校时不负责保存 NTP 表单：重绘后恢复用户尚未保存的输入 */
      if(curPage === 'system'){
        const s = $('#sysNtpServer'), p = $('#sysNtpPeriodMin');
        if(s && draftServer !== null) s.value = draftServer;
        if(p && draftPeriod !== null) p.value = draftPeriod;
      }
    }catch(err){
      toast('NTP 校时失败：' + ((err && err.message) || '未知错误'));
    }finally{
      nb.disabled = false;
      if(document.contains(nb)) nb.innerHTML = old;
    }
  });
  /* P1-B：NTP 配置保存 / 改密 / 日志下载 / 审计 / 证书 / 看门狗重启 */
  const ntpSave = $('#sysNtpSave');
  if(ntpSave) ntpSave.addEventListener('click', sysLiveSaveNtp);
  const setSave = $('#sysSettingsSave');
  if(setSave) setSave.addEventListener('click', sysLiveSaveSettings);
  const pwBtn = $('#sysPwSubmit');
  if(pwBtn) pwBtn.addEventListener('click', sysLiveChangePassword);
  const auditBtn = $('#sysAuditOpen');
  if(auditBtn) auditBtn.addEventListener('click', () => {
    if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.openAuditModal) GwLiveBridge.openAuditModal();
    else toast('审计日志查询不可用');
  });
  const curDl = $('#sysLogDownloadCurrent');
  if(curDl) curDl.addEventListener('click', () => sysDownloadLog('', 5000, curDl));
  $$('#sysBody [data-sys-archive]').forEach(b => b.addEventListener('click', () => sysDownloadLog(b.dataset.sysArchive, 5000, b)));
  $$('#sysBody [data-sys-restart], #sysAuxBody [data-sys-restart]').forEach(b => b.addEventListener('click', () => sysRestartService(b.dataset.sysRestart, b)));
  const certRenew = $('#sysCertRenew');
  if(certRenew) certRenew.addEventListener('click', async () => {
    if(certRenew.disabled) return;
    if(!(await gwConfirm('确定重新生成自签名证书？现有证书与私钥会被覆盖，使用该证书的 MQTT mTLS / OPC UA 连接需要重连。', {title:'重新生成自签名证书', danger:true, okText:'重新生成'}))) return;
    certRenew.disabled = true;
    try{
      await GwApi.renewCertificate();
      toast('已重新生成自签名证书');
      await sysLiveRefresh(true);
    }catch(err){
      toast('重新生成证书失败：' + ((err && err.message) || '未知错误'));
    }finally{
      certRenew.disabled = false;
    }
  });
    const certUpload = $('#sysCertUpload');
    if(certUpload) certUpload.addEventListener('click', sysOpenCertModal);
  }
  /* 首次进入或缓存过期时拉取后端只读信息并重绘（软刷新命中时同样要检查过期）。
     未登录时不能发起加载：loadSystemLiveData 会立即返回未更新的缓存，
     随后 .then 重绘又会再次进入这里，形成微任务死循环把页面卡死。 */
  if(!sysLiveBusy && (!cache.at || (Date.now() - cache.at) > 5000)
     && (Date.now() - sysLiveFailAt) > 5000
     && typeof GwApi !== 'undefined' && GwApi.isAuthenticated){
    sysLiveBusy = true;
    GwLiveBridge.loadSystemLiveData(true).then(() => {
      sysLiveBusy = false;
      sysLiveFailAt = 0;
      sysLiveLoadErr = '';
      if(curPage === 'system') renderSystem();
    }).catch(err => {
      sysLiveBusy = false;
      sysLiveFailAt = Date.now();
      sysLiveLoadErr = (err && err.message) || '未知错误';
      if(curPage === 'system') renderSystem();
    });
  }
}
async function sysLiveRefresh(force){
  if(!sysIsLive() || !GwLiveBridge.loadSystemLiveData) return null;
  const cache = await GwLiveBridge.loadSystemLiveData(!!force);
  sysLiveFailAt = 0;
  sysLiveLoadErr = '';
  if(curPage === 'system') renderSystem();
  return cache;
}
/* ---- P1-B：实时模式真实写操作 ---- */
async function sysLiveSaveNtp(){
  const btn = $('#sysNtpSave');
  if(btn && btn.disabled) return;
  const server = (($('#sysNtpServer') || {}).value || '').trim();
  const periodRaw = (($('#sysNtpPeriodMin') || {}).value || '').trim();
  sysLvClearBad(['sysNtpServer', 'sysNtpPeriodMin']);
  if(!sysIsHost(server)){ sysLvBadFocus(['sysNtpServer'], 'sysNtpServer'); toast('NTP 服务器必须是域名或 IPv4 地址'); return; }
  if(!/^\d+$/.test(periodRaw)){ sysLvBadFocus(['sysNtpPeriodMin'], 'sysNtpPeriodMin'); toast('校时周期必须是整数分钟'); return; }
  const periodMin = Number(periodRaw);
  if(periodMin < 1 || periodMin > 1440){ sysLvBadFocus(['sysNtpPeriodMin'], 'sysNtpPeriodMin'); toast('校时周期必须在 1 ~ 1440 分钟之间'); return; }
  if(!(await gwConfirm('保存时间同步设置将写回网关并触发热重载（采集 / 北向会短暂重载），确定继续？', {title:'保存时间同步设置', okText:'保存并应用'}))) return;
  if(btn) btn.disabled = true;
  try{
    /* 原配置可能是 30/45/90 秒等非整分钟值：用户未改动分钟输入框时保留原始秒数，
       避免仅保存 NTP 配置就把 sync_interval 按四舍五入后的分钟数改写 */
    const origPeriod = String((typeof sysState !== 'undefined' && sysState && sysState.time && sysState.time.period) || '');
    const origSec = Number((typeof sysState !== 'undefined' && sysState && sysState.time && sysState.time.periodSec) || NaN);
    const keepOrigSec = periodRaw === origPeriod && Number.isFinite(origSec) && origSec >= 1 && origSec <= 86400;
    const syncInterval = keepOrigSec ? Math.round(origSec) : periodMin * 60;
    if(syncInterval >= 5){
      /* 使用后端局部设置接口，仅更新 NTP 两字段，避免整包配置读改写覆盖其他并发修改 */
      await GwApi.saveSystemSettings({ ntp_server: server, ntp_sync_interval: syncInterval });
    }else{
      /* 1~4 秒仅配置校验允许，系统设置接口要求 >=5 秒：此路径在确认后立即读取并整包保存，缩小竞态窗口 */
      const cfg = await GwApi.getConfig();
      const next = JSON.parse(JSON.stringify(cfg || {}));
      next.ntp = Object.assign({}, next.ntp || {});
      next.ntp.server = server;
      next.ntp.sync_interval = syncInterval;
      const vr = await GwApi.validateConfig(next);
      if(vr && vr.valid === false){
        const issue = (vr.issues || []).filter(i => i && i.level === 'error')[0];
        toast('NTP 配置未通过校验：' + (issue ? (issue.message || issue.code || '校验失败') : '配置无效'));
        return;
      }
      await GwApi.saveConfig(next);
    }
    /* 保存成功后先同步本地回显基线，避免 pull 完成前重绘把输入框恢复成旧 NTP 值 */
    if(typeof sysState !== 'undefined' && sysState){
      if(!sysState.time) sysState.time = {};
      sysState.time.ntp1 = server;
      sysState.time.period = String(Math.max(1, Math.round(syncInterval / 60)));
      sysState.time.periodSec = String(syncInterval);
    }
    toast('NTP 配置已保存并应用：' + server + ' / 每 ' + (keepOrigSec ? (syncInterval + ' 秒') : (periodMin + ' 分钟')));
    if(typeof GwLiveBridge !== 'undefined' && typeof GwLiveBridge.reloadRemoteCfg === 'function'){
      await GwLiveBridge.reloadRemoteCfg().catch(() => null);
    }
    await sysLiveRefresh(true);
    if(typeof GwLiveBridge.pull === 'function') GwLiveBridge.pull().catch(() => null);
  }catch(err){
    toast('保存 NTP 配置失败：' + ((err && err.message) || '未知错误'));
  }finally{
    if(btn) btn.disabled = false;
  }
}
async function sysLiveSaveSettings(){
  const btn = $('#sysSettingsSave');
  if(btn && btn.disabled) return;
  const sysCache = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getSystemCache) ? GwLiveBridge.getSystemCache() : null;
  if(!sysCache || !sysCache.config || typeof sysCache.config !== 'object'){
    toast('系统配置尚未加载成功，暂时无法保存；请刷新后重试');
    return;
  }
  const logLevel = (($('#sysSetLogLevel') || {}).value || 'info').trim();
  const rawRetention = Number((($('#sysSetRawRetention') || {}).value || '').trim());
  const aggRetention = Number((($('#sysSetAggRetention') || {}).value || '').trim());
  const maxRows = Number((($('#sysSetMaxRows') || {}).value || '').trim());
  const maxAggRows = Number((($('#sysSetMaxAggRows') || {}).value || '').trim());
  const rtBuf = Number((($('#sysSetRtBuffer') || {}).value || '').trim());
  const maxSubs = Number((($('#sysSetMaxSubs') || {}).value || '').trim());
  const setIds = ['sysRetentionPreset','sysSetLogLevel','sysSetRawRetention','sysSetAggRetention','sysSetMaxRows','sysSetMaxAggRows','sysSetRtBuffer','sysSetMaxSubs'];
  sysLvClearBad(setIds);
  if(!['trace','debug','info','warn','error'].includes(logLevel)){ sysLvBadFocus(['sysSetLogLevel'], 'sysSetLogLevel'); toast('日志级别不合法'); return; }
  if(!Number.isInteger(rawRetention) || rawRetention < 1 || rawRetention > 3650){ sysLvBadFocus(['sysSetRawRetention'], 'sysSetRawRetention'); toast('原始历史保留天数必须是 1 ~ 3650 的整数'); return; }
  if(!Number.isInteger(aggRetention) || aggRetention < 1 || aggRetention > 3650){ sysLvBadFocus(['sysSetAggRetention'], 'sysSetAggRetention'); toast('聚合历史保留天数必须是 1 ~ 3650 的整数'); return; }
  if(!Number.isInteger(maxRows) || maxRows < 200000 || maxRows > 50000000){ sysLvBadFocus(['sysSetMaxRows'], 'sysSetMaxRows'); toast('队列行数上限必须在 200000 ~ 50000000 之间'); return; }
  if(!Number.isInteger(maxAggRows) || maxAggRows < 200000 || maxAggRows > 20000000){ sysLvBadFocus(['sysSetMaxAggRows'], 'sysSetMaxAggRows'); toast('聚合表行数上限必须在 200000 ~ 20000000 之间'); return; }
  if(!Number.isInteger(rtBuf) || rtBuf < 64 || rtBuf > 1048576){ sysLvBadFocus(['sysSetRtBuffer'], 'sysSetRtBuffer'); toast('实时广播缓冲必须在 64 ~ 1048576 之间'); return; }
  if(!Number.isInteger(maxSubs) || maxSubs < 1 || maxSubs > 1024){ sysLvBadFocus(['sysSetMaxSubs'], 'sysSetMaxSubs'); toast('实时并发连接上限必须在 1 ~ 1024 之间'); return; }
  const hc = sysCache.health && sysCache.health.history_capacity;
  const dailyRaw = Number(hc && hc.daily_raw_rows) || 0;
  if(dailyRaw > 0){
    const needRows = Math.ceil(dailyRaw * rawRetention);
    const diskCap = Number(hc && hc.max_rows_by_disk);
    const cap = (Number.isFinite(diskCap) && diskCap > 0) ? Math.min(50000000, diskCap) : 50000000;
    if(maxRows < needRows && needRows <= cap){
      const adv = $('#sysAdvanced'); if(adv) adv.open = true;
      sysLvBadFocus(['sysSetMaxRows'], 'sysSetMaxRows');
      toast('当前容量上限仅可保留约 ' + sysFmtDays(maxRows / dailyRaw) + '，未达到 ' + rawRetention + ' 天目标；请点击容量预估中的调整按钮后再保存');
      return;
    }
  }
  const prevMaxRows = Number(sysCache && sysCache.config && sysCache.config.queue && sysCache.config.queue.max_rows) || 0;
  const maxRowsChanged = prevMaxRows > 0 && maxRows !== prevMaxRows;
  const prevMaxAggRows = Number(sysCache && sysCache.config && sysCache.config.queue && sysCache.config.queue.max_aggregated_rows) || 5000000;
  const maxAggChanged = prevMaxAggRows > 0 && maxAggRows !== prevMaxAggRows;
  const confirmMsg = '保存系统参数将写回网关配置并触发热重载（采集 / 北向会短暂重载）'
    + (maxRowsChanged ? ('；队列行数上限将由 ' + prevMaxRows.toLocaleString('en-US') + ' 行调整为 ' + maxRows.toLocaleString('en-US') + ' 行，需重启网关后生效') : '')
    + (maxAggChanged ? ('；聚合表行数上限将由 ' + prevMaxAggRows.toLocaleString('en-US') + ' 行调整为 ' + maxAggRows.toLocaleString('en-US') + ' 行，在线生效') : '')
    + '，确定继续？';
  if(!(await gwConfirm(confirmMsg, {title:'保存系统参数', okText:'保存并应用'}))) return;
  if(btn) btn.disabled = true;
  try{
    const res = await GwApi.saveSystemSettings({
      log_level: logLevel,
      raw_retention_days: rawRetention,
      aggregated_retention_days: aggRetention,
      queue_max_rows: maxRows,
      queue_max_aggregated_rows: maxAggRows,
      realtime_buffer: rtBuf,
      realtime_max_subscribers: maxSubs
    });
    const upd = (res && Array.isArray(res.updated)) ? res.updated : [];
    const notes = (res && Array.isArray(res.notes)) ? res.notes : [];
    /* 保存成功后清掉草稿标记：否则下一次刷新仍会用旧输入覆盖服务端回填值与容量预估 */
    setIds.forEach(id => { const el = document.getElementById(id); if(el) delete el.dataset.dirty; });
    toast('系统参数已保存' + (upd.length ? '：' + upd.join('、') : '（无变更）') + (maxRowsChanged ? ' · 容量上限修改需重启网关后生效' : '') + (maxAggChanged ? ' · 聚合表上限已在线生效' : '') + (notes.length ? ' · ' + notes[0] : ''));
    if(typeof GwLiveBridge !== 'undefined' && typeof GwLiveBridge.reloadRemoteCfg === 'function'){
      await GwLiveBridge.reloadRemoteCfg().catch(() => null);
    }
    await sysLiveRefresh(true);
    if(typeof GwLiveBridge.pull === 'function') GwLiveBridge.pull().catch(() => null);
  }catch(err){
    toast('保存系统参数失败：' + ((err && err.message) || '未知错误'));
  }finally{
    if(btn) btn.disabled = false;
  }
}
async function sysLiveChangePassword(){
  const btn = $('#sysPwSubmit');
  if(btn && btn.disabled) return;
  const oldPw = (($('#sysPwOld') || {}).value || '');
  const newPw = (($('#sysPwNew') || {}).value || '');
  const newPw2 = (($('#sysPwNew2') || {}).value || '');
  const pwIds = ['sysPwOld','sysPwNew','sysPwNew2'];
  sysLvClearBad(pwIds);
  if(!oldPw){ sysLvBadFocus(['sysPwOld'], 'sysPwOld'); toast('请输入当前密码'); return; }
  if(newPw.length < 6 || newPw.length > 64){ sysLvBadFocus(['sysPwNew'], 'sysPwNew'); toast('新密码长度必须在 6 ~ 64 位之间'); return; }
  if(newPw !== newPw2){ sysLvBadFocus(['sysPwNew2'], 'sysPwNew2'); toast('两次输入的新密码不一致'); return; }
  if(newPw === oldPw){ sysLvBadFocus(['sysPwNew'], 'sysPwNew'); toast('新密码不能与当前密码相同'); return; }
  if(btn) btn.disabled = true;
  try{
    await GwApi.changePassword(oldPw, newPw);
    ['sysPwOld','sysPwNew','sysPwNew2'].forEach(id => { const el = document.getElementById(id); if(el) el.value = ''; });
    /* 改密会轮换 api_token：立即用新 token 重建实时 / 日志 WS，旧连接不保留 */
    if(typeof GwLiveBridge !== 'undefined' && typeof GwLiveBridge.reconnectLiveStreams === 'function'){
      GwLiveBridge.reconnectLiveStreams();
    }
    toast('密码已修改，登录凭证已自动轮转（旧 token 已失效，新 token 已生效）');
    await sysLiveRefresh(true);
  }catch(err){
    toast('修改密码失败：' + ((err && err.message) || '未知错误'));
  }finally{
    if(btn) btn.disabled = false;
  }
}
async function sysDownloadLog(date, lines, btn){
  if(btn && btn.disabled) return;
  if(btn) btn.disabled = true;
  try{
    const text = await GwApi.getLogTail(lines || 5000, date || '');
    const blob = new Blob([text || ''], {type:'text/plain;charset=utf-8'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = '网关日志_' + (date || '当前') + '.log';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('已下载日志：' + (date || '当前日志'));
  }catch(err){
    toast('下载日志失败：' + ((err && err.message) || '未知错误'));
  }finally{
    if(btn) btn.disabled = false;
  }
}
async function sysRestartService(name, btn){
  if(!name || (btn && btn.disabled)) return;
  if(!(await gwConfirm('确定重启服务「' + name + '」？将通过配置重载重启该内部服务，在线采集 / 北向会短暂重载。', {title:'重启服务', okText:'重启服务'}))) return;
  if(btn) btn.disabled = true;
  try{
    await GwApi.restartWatchdogService(name);
    toast('已触发服务重启：' + name);
    await sysLiveRefresh(true);
  }catch(err){
    toast('重启服务失败：' + ((err && err.message) || '未知错误'));
  }finally{
    if(btn) btn.disabled = false;
  }
}
function sysEnsureCertModal(){
  const modal = document.getElementById('certModal');
  if(!modal || modal.dataset.bound === '1') return;
  modal.dataset.bound = '1';
  const close = () => { modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); };
  const bind = (id, fn) => { const el = document.getElementById(id); if(el) el.addEventListener('click', fn); };
  bind('certX', close); bind('certCancel', close);
  modal.addEventListener('click', e => { if(e.target === modal) close(); });
  const hookFile = (fileId, taId) => {
    const f = document.getElementById(fileId);
    const ta = document.getElementById(taId);
    if(!f || !ta) return;
    f.addEventListener('change', () => {
      const file = f.files && f.files[0];
      if(!file) return;
      const reader = new FileReader();
      reader.onload = () => { ta.value = String(reader.result || ''); };
      reader.onerror = () => toast('读取证书文件失败');
      reader.readAsText(file);
    });
  };
  hookFile('certFile', 'certPem');
  hookFile('certKeyFile', 'certKeyPem');
  bind('certSubmit', async () => {
    const name = (($('#certName') || {}).value || '').trim() || 'gateway';
    const cert = (($('#certPem') || {}).value || '').trim();
    const key = (($('#certKeyPem') || {}).value || '').trim();
    const errBox = $('#certErr');
    if(errBox) errBox.textContent = '';
    if(!cert || !key){
      if(errBox) errBox.textContent = '证书 PEM 与私钥 PEM 均不能为空';
      toast('请提供证书与私钥 PEM 文本（可选择文件自动读取）');
      return;
    }
    if(!/-----BEGIN CERTIFICATE-----/.test(cert) || !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)){
      if(errBox) errBox.textContent = '内容不像标准 PEM：证书需包含 -----BEGIN CERTIFICATE-----，私钥需包含 -----BEGIN ... PRIVATE KEY-----';
      return;
    }
    const btn = $('#certSubmit');
    if(btn && btn.disabled) return;
    if(btn) btn.disabled = true;
    try{
      await GwApi.uploadCertificate({ name: name, cert_pem: cert, key_pem: key });
      toast('证书已上传并安装：' + name);
      close();
      await sysLiveRefresh(true);
    }catch(err){
      const msg = (err && err.message) || '未知错误';
      if(errBox) errBox.textContent = msg;
      toast('上传证书失败：' + msg);
    }finally{
      if(btn) btn.disabled = false;
    }
  });
}
function sysOpenCertModal(){
  sysEnsureCertModal();
  const modal = document.getElementById('certModal');
  if(!modal) return;
  const errBox = $('#certErr'); if(errBox) errBox.textContent = '';
  modal.classList.add('open');
  modal.setAttribute('aria-hidden', 'false');
}

/* ---------- 渲染 ---------- */
function sysField(k, label, opts){
  const parts = k.split('.');
  const v = sysView(parts[0])[parts[1]];
  if(opts && opts.select){
    const list = SYS_OPTS[opts.select] || [];
    return '<div class="fld"><label>' + label + '</label><select data-k="' + k + '">' +
      list.map(o => '<option' + (o === v ? ' selected' : '') + '>' + escHtml(o) + '</option>').join('') +
      '</select></div>';
  }
  /* 数字类字段（端口 / 整数）用 number + min/max：移动端弹数字键盘，桌面端可用上下键微调。
     合法区间直接取自 SYS_RULES，和 sysCheckField 的校验口径同源；非法输入仍由校验兜底报错。 */
  const r = SYS_RULES[k];
  const num = r && (r.type === 'port' || r.type === 'int');
  const attrs = num
    ? ' type="number" inputmode="numeric" step="1" min="' + (r.type === 'port' ? 1 : r.min) + '" max="' + (r.type === 'port' ? 65535 : r.max) + '"'
    : '';
  return '<div class="fld"><label>' + label + '</label><input data-k="' + k + '"' + attrs + ' value="' + escHtml(v === undefined ? '' : v) + '" /></div>';
}
/* 切换分组：先收当前分组草稿，再重渲染；重渲染会把导航整段替换掉，所以要把焦点还给同一项 */
function sysSelectGroup(g){
  if(g === sysCur) return;
  sysWriteForm();
  sysCur = g;
  sysClearError();
  renderSystem();
  const el = document.querySelector('#sysNav [data-g="' + g + '"]');
  if(el) el.focus();
}
/* 分组导航只建一次：切分组只换选中态。
   原来每次切组都重建 6 个按钮 + 重绑 12 个事件，键盘切组后还得靠「重绘后手工还原焦点」兜着，
   既会闪、也会在重绘失败时把焦点丢掉。 */
function sysRenderNav(){
  const nav = $('#sysNav');
  if(!nav || nav.dataset.built === '1') return;
  nav.innerHTML = sysGroups.map(g => `
    <div class="fp-nav-item" data-g="${g.id}" tabindex="0" role="button">
      <svg class="icon"><use href="#${g.icon}"/></svg>${g.name}<i class="sys-dot" title="有未保存的修改" aria-hidden="true"></i>
    </div>`).join('');
  nav.addEventListener('click', e => {
    const el = e.target.closest('[data-g]');
    if(el) sysSelectGroup(el.dataset.g);
  });
  nav.addEventListener('keydown', e => {
    const el = e.target.closest('[data-g]');
    if(!el) return;
    const items = $$('#sysNav [data-g]');
    const i = items.indexOf(el);
    let n = -1;
    if(e.key === 'ArrowUp' || e.key === 'ArrowLeft')       n = (i - 1 + items.length) % items.length;
    else if(e.key === 'ArrowDown' || e.key === 'ArrowRight') n = (i + 1) % items.length;
    else if(e.key === 'Home')                              n = 0;
    else if(e.key === 'End')                               n = items.length - 1;
    else if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); sysSelectGroup(el.dataset.g); return; }
    else return;
    e.preventDefault();
    sysSelectGroup(items[n].dataset.g);
  });
  nav.dataset.built = '1';
}
/* 同步选中态与「哪一组还没存」的小圆点 */
function sysSyncNav(){
  $$('#sysNav [data-g]').forEach(el => {
    const on = el.dataset.g === sysCur;
    el.classList.toggle('on', on);
    if(on) el.setAttribute('aria-current', 'true');
    else el.removeAttribute('aria-current');
  });
  sysUpdateStamp();
}
function renderSystem(){
  if(sysIsLive()){ renderSystemLive(); return; }
  const refreshBtn = $('#sysRefresh'); if(refreshBtn) refreshBtn.hidden = true;
  const bodyHost = $('#sysBody'); if(bodyHost){ delete bodyHost.dataset.sysSig; delete bodyHost.dataset.g; }
  const errBox = $('#sysErr'); if(errBox) errBox.textContent = '';
  sysRenderNav();
  sysSyncNav();
  const g = sysGroups.find(x => x.id === sysCur);
  $('#sysTitle').textContent = g.name;
  $('#sysHint').textContent = g.hint;
  const roTag = $('#sysRoTag');
  if(roTag){ roTag.textContent = g.ro || ''; roTag.hidden = !g.ro; }
  const vl = sysView('log');   /* 只有日志分组需要在模板里直接读值（存储占用条） */
  /* 每个分组拆成「主卡 + 下卡」两块：主卡放最常改的参数，下卡放次要分组与说明，
     两张卡一起撑满右侧可视高度（布局见 feature-pages.css 的 .fp-syscol） */
  const hw = hwBodyHtml();
  const bodies = {
    net: {
      main: `
      <div class="fp-form">
        <div class="fp-fsec">网口参数<span class="tag">eth0</span></div>
        <div class="fp-frow">
          ${sysField('net.ip', 'IP 地址')}
          ${sysField('net.mask', '子网掩码')}
          ${sysField('net.gw', '默认网关')}
          ${sysField('net.dns', 'DNS 服务器')}
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">修改 IP 后需重启网关生效；此处不改变「南向配置」中已配置的采集通道参数。</div>
      </div>`,
      auxTitle:'服务端口', auxHint:'Web / Modbus / SSH / NTP',
      aux: `
      <div class="fp-form">
        <div class="fp-fsec">服务端口</div>
        <div class="fp-frow">
          ${sysField('net.webPort', 'Web 管理端口')}
          ${sysField('net.modbusPort', 'Modbus TCP 从站端口')}
          ${sysField('net.sshPort', 'SSH 服务端口')}
          ${sysField('net.ntpPort', 'NTP 服务端口')}
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">端口保存后由对应服务按新端口监听；1024 以下的端口在部分系统上需要额外权限。</div>
      </div>`
    },
    time: {
      main: `
      <div class="fp-form">
        <div class="fp-fsec">系统时间</div>
        <div class="fp-frow">
          <div class="fld"><label>当前网关时间</label><input id="sysGwTime" value="${gwNowText()}" readonly /></div>
          ${sysField('time.tz', '时区', {select:'tz'})}
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">网关与仪表时钟不同步会影响 CJ/T 188-2018、DL/T 645-2007 的时间戳类测点。</div>
      </div>`,
      auxTitle:'NTP 校时', auxHint:'服务器、校时周期与优先级',
      aux: `
      <div class="fp-form">
        <div class="fp-fsec">校时服务器</div>
        <div class="fp-frow">
          ${sysField('time.ntp1', '服务器 1')}
          ${sysField('time.ntp2', '服务器 2')}
          ${sysField('time.period', '校时周期 (min)')}
          ${sysField('time.prio', '优先级')}
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">服务器 2 为备用源，服务器 1 不可达时才依次启用；校时周期以分钟计，优先级数值小的先被采用。</div>
      </div>`
    },
    /* 账号列表是示例数据，没有可保存的字段：原先那对「新账号 / 角色」输入框会跟着保存落库，
       但「添加账号」按钮又是禁用的，等于收藏了一组永远不会生效的值。这里改成只读展示 + 明确说明。 */
    user: {
      main: `
      <div class="fp-form">
        <div class="fp-fsec">账户列表<span class="tag">3 个账号</span></div>
        <div id="sysUsers"></div>
        <div class="fp-sep"></div>
        <div class="fp-hint">账号列表为示例数据，改密、删号与权限变更均需网关后端接口，不随「保存配置」落库。</div>
      </div>`,
      auxTitle:'新增与权限', auxHint:'需后端接口',
      aux: `
      <div class="fp-form">
        <div class="gw-mt2"><button class="btn-light" disabled title="账号新增、改密与权限变更需网关后端接口，原型不做实际请求"><svg class="icon"><use href="#i-plus"/></svg>添加账号</button></div>
        <div class="fp-sep"></div>
        <div class="fp-hint">角色权限：运维管理员可修改全部配置；调试工程师可改采集与转发；只读观察员仅可查看与导出。</div>
      </div>`
    },
    log: {
      main: `
      <div class="fp-form">
        <div class="fp-fsec">日志参数</div>
        <div class="fp-frow">
          ${sysField('log.level', '日志级别', {select:'level'})}
          ${sysField('log.keepDays', '保留天数')}
          ${sysField('log.fileSize', '单文件大小 (MB)')}
          ${sysField('log.roll', '文件滚动', {select:'roll'})}
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">日志级别同时决定下方「日志」面板显示哪些记录（低于该级别的记录不显示），保存后立即生效；报警事件属于事件流，不受该级别限制。保留天数与单文件大小共同决定可回溯的时间跨度。</div>
      </div>`,
      auxTitle:'本地存储', auxHint:'模拟读数',
      aux: `
      <div class="fp-form">
        <div class="fp-fsec">存储与缓存</div>
        <div class="fp-frow">
          ${sysField('log.storage', '存储容量 (MB)')}
          ${sysField('log.cache', '缓存策略', {select:'cache'})}
        </div>
        <div class="fp-meter"><i class="${logUsedCls(vl.storage)}" data-w="${logUsedPct(vl.storage).toFixed(1)}%"></i></div>
        <div class="fp-hint">已用 ${logUsedMB} MB / ${escHtml(vl.storage)} MB（${logUsedPct(vl.storage).toFixed(1)}%）。已用量是运行时读数，原型为模拟值、真实占用需后端接口，不随「保存配置」落库；存储满后按 FIFO 淘汰最旧数据。</div>
      </div>`
    },
    hw: {main: hw.main, aux: hw.aux, auxTitle:'系统分区', auxHint:'存储占用与剩余空间'},
    about: {
      main: `
      <div class="fp-form">
        <div class="fp-fsec">设备信息</div>
        <div class="fp-frow">
          <div class="fld"><label>设备型号</label><input value="GW-IE2000 工业通信网关" readonly /></div>
          <div class="fld"><label>序列号</label><input value="GW2026A001843" readonly /></div>
          <div class="fld"><label>固件版本</label><input value="v2.1.4 (build 20261120)" readonly /></div>
          <div class="fld"><label>硬件版本</label><input value="Rev.C" readonly /></div>
          <div class="fld"><label>运行时间</label><input id="sysUptime" value="${sysUptimeText()}" readonly /></div>
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">运行时间与顶部状态栏同源，按网关上电时刻累计。</div>
      </div>`,
      auxTitle:'维护操作', auxHint:'导出与升级',
      aux: `
      <div class="fp-form">
        <div class="gw-flex">
          <button class="btn-light" id="sysExport" title="导出已保存的系统配置与硬件读数快照（不含未保存的修改）"><svg class="icon"><use href="#i-download"/></svg>导出系统信息</button>
          <button class="btn-light" disabled title="固件更新检查需网关后端接口，原型不做实际请求"><svg class="icon"><use href="#i-activity"/></svg>检查更新</button>
        </div>
        <div class="fp-sep"></div>
        <div class="fp-hint">恢复出厂设置会清除全部采集、转发与用户配置，请谨慎操作。固件检查需后端接口，原型不做实际请求。</div>
      </div>`
    }
  };
  $('#sysBody').innerHTML = bodies[sysCur].main;
  $('#sysAuxBody').innerHTML = bodies[sysCur].aux || '';
  gwHydrateStyles($('#sysBody'));
  gwHydrateStyles($('#sysAuxBody'));
  $('#sysAuxTitle').textContent = bodies[sysCur].auxTitle || '';
  $('#sysAuxHint').textContent = bodies[sysCur].auxHint || '';
  /* 页头状态：未保存的改动 / 最近保存时间 —— 让「保存」真的看得见 */
  sysUpdateStamp();
  if(sysCur === 'hw'){
    const hb = $('#sysHwRefresh');
    if(hb) hb.addEventListener('click', () => { hwSample(); renderSystem(); toast('已刷新硬件参数读数'); });
  }
  if(sysCur === 'user'){
    /* 角色徽标用中文首字，账号名与角色标签同一行、权限说明另起一行，避免英文缩写与描述挤成一团 */
    const us = [
      {n:'admin',    role:'运维管理员', perm:'全部权限',   s:'管', cls:'r-admin'},
      {n:'engineer', role:'调试工程师', perm:'采集 / 转发', s:'工', cls:'r-eng'},
      {n:'viewer',   role:'只读观察员', perm:'仅查看',     s:'看', cls:'r-view'}
    ];
    $('#sysUsers').innerHTML = us.map(u => `
      <div class="fp-usr">
        <span class="ava ${u.cls}" title="${u.role}">${u.s}</span>
        <div class="u-main">
          <div class="u-top"><span class="u-name">${u.n}</span><span class="u-role-tag">${u.role}</span></div>
          <div class="u-perm">权限：${u.perm}</div>
        </div>
        <button class="btn-light" disabled title="账号操作需网关后端接口，原型不落库"><svg class="icon"><use href="#i-lock"/></svg>重置密码</button>
        <button class="btn-light" disabled title="账号操作需网关后端接口，原型不落库"><svg class="icon"><use href="#i-edit"/></svg>权限</button>
      </div>`).join('');
  }
}

/* 系统配置页的「保存配置 / 恢复默认」按钮：真实处理函数，不挂 data-toast */
/* 表单输入即时同步草稿并刷新页头状态（事件委托：#sysBody 的内容会被重渲染，元素本身不变） */
/* 实时表单草稿标记：刷新重绘时据此保留用户尚未保存的 NTP / 系统参数输入（密码框不保留） */
function sysMarkLiveDraft(e){
  const t = e && e.target;
  if(t && t.id && t.closest && t.closest('#sysBody') && t.type !== 'password') t.dataset.dirty = '1';
}
$('#sysCol').addEventListener('input', e => {
  sysMarkLiveDraft(e);
  sysWriteForm();
  sysUpdateStamp();
  if(e.target && (e.target.id === 'sysRetentionPreset' || e.target.id === 'sysNtpMode')) return;
  if(e.target && ['sysSetRawRetention','sysSetAggRetention'].includes(e.target.id)) sysSyncRetentionPreset();
  if(e.target && ['sysSetRawRetention','sysSetAggRetention','sysSetMaxRows','sysSetMaxAggRows'].includes(e.target.id)) sysUpdateHistoryEstimate();
  if(e.target && ['sysNtpServer','sysNtpPeriodMin'].includes(e.target.id)){ sysSyncNtpMode(); sysUpdateNtpSummary(); }
});
$('#sysCol').addEventListener('change', e => {
  sysMarkLiveDraft(e);
  sysWriteForm();
  sysUpdateStamp();
  if(e.target && e.target.id === 'sysRetentionPreset'){ sysApplyRetentionPreset(e.target.value); return; }
  if(e.target && e.target.id === 'sysNtpMode'){ sysApplyNtpMode(e.target.value); return; }
  if(e.target && ['sysSetRawRetention','sysSetAggRetention'].includes(e.target.id)) sysSyncRetentionPreset();
  if(e.target && ['sysSetRawRetention','sysSetAggRetention','sysSetMaxRows','sysSetMaxAggRows'].includes(e.target.id)) sysUpdateHistoryEstimate();
  if(e.target && ['sysNtpServer','sysNtpPeriodMin'].includes(e.target.id)){ sysSyncNtpMode(); sysUpdateNtpSummary(); }
});
const sysRefreshBtn = $('#sysRefresh');
if(sysRefreshBtn) sysRefreshBtn.addEventListener('click', async () => {
  if(sysRefreshBtn.disabled || !sysIsLive()) return;
  sysRefreshBtn.disabled = true;
  try{
    const c = await sysLiveRefresh(true);
    const f = (c && Array.isArray(c.failed)) ? c.failed : [];
    if(f.length) toast('部分数据加载失败：' + f.join('、') + '（已保留上次成功值）');
    else toast('系统数据已刷新');
  }catch(err){
    sysLiveLoadErr = (err && err.message) || '未知错误';
    if(curPage === 'system') renderSystem();
    toast('刷新系统数据失败：' + sysLiveLoadErr + '（已保留上次数据）');
  }finally{
    sysRefreshBtn.disabled = false;
  }
});
/* 关于分组里的「导出系统信息」与容量预估的一键调整：内容会随分组重渲染，用事件委托绑一次即可 */
$('#sysCol').addEventListener('click', e => {
  const applyBtn = e.target.closest('[data-sys-apply-rows]');
  if(applyBtn){ sysApplyRecommendedMaxRows(applyBtn.dataset.sysApplyRows); return; }
  if(e.target.closest('#sysExport')) exportSystemInfo();
});
$('#sysSave').addEventListener('click', sysSaveConfig);
$('#sysDiscard').addEventListener('click', sysDiscardDraft);
$('#sysReset').addEventListener('click', sysResetConfig);

/* 窗口尺寸变化时重绘概览趋势图（仅概览页激活时）：图表按容器实测宽度生成，避免拉伸变形 */
let ovRsTimer = null;
window.addEventListener('resize', () => {
  if(curPage !== 'overview') return;
  clearTimeout(ovRsTimer);
  ovRsTimer = setTimeout(renderOverview, 180);
});
