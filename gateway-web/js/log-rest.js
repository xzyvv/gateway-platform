/* 日志切换与内容 */
/* 日志事件流：单一数据源，四个页签按类别过滤，全部按时间戳排序。
   类别：log 一般信息 / collect 南向采集与透传报文 / forward 北向上送报文 / alarm 报警信息。
   一条事件可同时属于多个类别（如「上送失败」既是一条北向报文，也是报警）——
   「全部事件」页签包含全部信息，其余三个页签各取自己的类别，互不串味。
   ★ forward 专指北向配置发送的数据：MQTT PUBLISH（数据 / 报警 JSON）、
     Webhook HTTP 请求与应答，报文体是 fw-json.js 的应用层 JSON，不是 Modbus 帧。
     Modbus TCP→RTU 透传是南向链路，归 collect，不能混进 forward（由 fw-frames.js 生成）。
   dir = 报文方向：tx 网关发出（请求 / 写命令 / 上送）/ rx 设备或平台发出（响应 / 异常帧）。
   src = 发起方来源：gw 网关 / dev 现场设备 / sys 系统内部 / cloud 北向平台。
   dev / pt = 具体设备与测点，用于「来源」列的详情说明。 */
const logs = {
  events: [
    {t:'09:08:14.337', lv:'error', dir:'rx', src:'dev', dev:'sim',      pt:'频率给定', msg:'收到异常响应码 0x02（非法数据地址）', frame:'RX  03 83 02 61 31',         cats:['alarm']},
    {t:'09:10:22.619', lv:'warn',  dir:'rx', src:'dev', dev:'sim',      pt:'出口温度', msg:'质量戳由 GOOD 变为 UNCERTAIN',      frame:'',                               cats:['alarm']},
    {t:'09:11:58.043', lv:'error', dir:'tx', src:'sys', dev:'meter',    pt:'—',        msg:'DL/T 645-2007 链路未建立，请检查网络信息', frame:'',                               cats:['alarm']},
    {t:'09:12:33.421', lv:'info',  dir:'tx', src:'gw',  dev:'sim',      pt:'—',        msg:'通道已连接：COM2 / 9600 / 8N1',      frame:'',                               cats:['log']},
    {t:'09:12:34.108', lv:'debug', dir:'tx', src:'gw',  dev:'sim',      pt:'频率给定', msg:'请求读取保持寄存器 0x0002',          frame:'TX  03 03 00 02 00 02 64 29',    cats:['collect']},
    {t:'09:12:34.112', lv:'debug', dir:'rx', src:'dev', dev:'sim',      pt:'频率给定', msg:'响应帧：50.00 Hz',                   frame:'RX  03 03 04 42 48 00 00 4D 9D', cats:['collect']},
    {t:'09:12:35.006', lv:'debug', dir:'tx', src:'gw',  dev:'', peer:'下游 RTU 从站 01', reg:'保持寄存器 0x0002（2 个）', msg:'南向透传 Modbus RTU：读请求', frame:'TX  01 03 00 02 00 02 65 CB', cats:['collect']},
    {t:'09:12:35.104', lv:'debug', dir:'rx', src:'dev', dev:'', peer:'下游 RTU 从站 01', reg:'保持寄存器 0x0002（2 个）', msg:'南向透传 Modbus RTU：从站应答', frame:'RX  01 03 04 42 48 00 00 6E 5D', cats:['collect']},
    {t:'09:12:35.512', lv:'warn',  dir:'tx', src:'gw',  dev:'', peer:'下游 RTU 从站 01', reg:'保持寄存器 0x0006（1 个）', msg:'南向透传 Modbus RTU：从站无应答，重试 1 / 3', frame:'TX  01 03 00 06 00 01 64 0B', cats:['collect','alarm']},
    {t:'09:12:36.204', lv:'debug', dir:'tx', src:'gw',  dev:'sim',      pt:'频率给定', msg:'写入频率给定 50.00 Hz（写 2 个寄存器）', frame:'TX  03 10 00 02 00 02 04 42 48 00 00 ED A0', cats:['collect']},
    {t:'09:12:36.218', lv:'debug', dir:'rx', src:'dev', dev:'sim',      pt:'频率给定', msg:'写入确认帧',                          frame:'RX  03 10 00 02 00 02 04 42 48 00 00 ED A0', cats:['collect']},
    {t:'09:12:37.016', lv:'info',  dir:'tx', src:'gw',  dev:'—',        pt:'—',        msg:'本轮采集完成，耗时 612 ms',           frame:'',                               cats:['log']},
    {t:'09:12:37.110', lv:'debug', dir:'tx', src:'gw',  dev:'heat',     pt:'累计热量', msg:'请求读取热量表 CJ/T 188-2018 数据',       frame:'TX  FE FE FE FE 68 10 00 43 ...', cats:['collect']},
    {t:'09:12:37.310', lv:'debug', dir:'rx', src:'dev', dev:'heat',     pt:'累计热量', msg:'响应帧：12568.4 kWh',                frame:'RX  FE FE 68 10 00 43 00 00 00 ...', cats:['collect']}
  ]
};
/* 页签 → 类别过滤：log = 全部事件；alarm / tx / rx 各取自己的类别 */
const LOG_TAB_FILTER = {log:'', alarm:'alarm', tx:'collect', rx:'forward'};
/* 「仅看当前设备」：按工作台树上选中的设备过滤日志。
   设备 id 每次实时从 .dev.sel 读取，不缓存 —— 切换 / 导入 / 删除设备后口径自动跟随选中态。
   开关只影响本面板的显示，不改事件模型；清空、暂停、导出（若有）仍按原页签口径处理。 */
let logDevOnly = false;
let logPtOnly = false;
function logCurrentDev(){
  const sel = $('#tree .tree-row.dev.sel');
  return sel ? sel.dataset.dev : '';
}
function logCurrentPoint(){
  const tr = $('#pointRows tr.sel');
  if(!tr || !tr.dataset.dev) return null;
  const p = (devicePoints[tr.dataset.dev] || [])[+tr.dataset.i];
  return p ? {dev:tr.dataset.dev, name:p.name} : null;
}
function logPtKey(){
  const pt = logCurrentPoint();
  return pt ? pt.dev + '\u0001' + pt.name : '';
}
function logPassDevPt(e, onlyDev, onlyPt){
  if(onlyDev && e.dev !== onlyDev) return false;
  if(onlyPt && (e.dev !== onlyPt.dev || e.pt !== onlyPt.name)) return false;
  return true;
}
function logDevName(dev){
  if(!dev) return '';
  return (typeof deviceMeta !== 'undefined' && deviceMeta[dev] && deviceMeta[dev].name) || dev;
}
function applyLogDevOnlyUI(){
  const b = $('#btnLogDevOnly');
  if(!b) return;
  b.classList.toggle('on', logDevOnly);
  b.setAttribute('aria-pressed', logDevOnly ? 'true' : 'false');
  const dev = logCurrentDev(), name = logDevName(dev);
  const lbl = $('#logDevOnlyLabel');
  if(lbl) lbl.textContent = logDevOnly && name ? '仅 ' + name : '仅当前设备';
  b.title = logDevOnly
    ? '仅显示选中设备' + (name ? '「' + name + '」' : '') + '的日志，点击取消'
    : (name ? '仅看当前设备「' + name + '」的日志，点击开启' : '仅看当前设备：先在左侧拓扑选中设备，再点击开启');
  const pt = logCurrentPoint();
  const pb = $('#btnLogPtOnly');
  if(pb){
    pb.classList.toggle('on', logPtOnly);
    pb.setAttribute('aria-pressed', logPtOnly ? 'true' : 'false');
    const pl = $('#logPtOnlyLabel');
    const short = pt && pt.name.length <= 4 ? pt.name : '';
    if(pl) pl.textContent = logPtOnly && short ? '仅 ' + short : '仅当前测点';
    pb.title = logPtOnly
      ? ('仅显示测点' + (pt ? '「' + pt.name + '」' : '') + '的日志，点击取消')
      : (pt ? '仅看当前测点「' + pt.name + '」的日志，点击开启' : '仅看当前测点：先在点位表选中一个测点，再点击开启');
  }
}
/* 报文方向：tx = 网关发出（请求 / 写命令），rx = 设备发出（响应 / 异常帧） */
const LOG_DIR = {
  tx:{t:'网关发出', c:'tx'},
  rx:{t:'设备发出', c:'rx'},
  cloud:{t:'平台返回', c:'rx'}
};
/* 来源详情：设备名取自 deviceMeta，测点名取自 devicePoints —— 显示名只有一个来源。
   peer 用于南向透传：对端是下游 Modbus 从站，不在 deviceMeta 里，用文字说明。
   target 用于北向上送：对端是北向配置里的目标（含协议），例如「主控平台 · MQTT」。 */
function logSrcDetail(e){
  const bits = [];
  if(e.target) bits.push(e.target);
  else if(e.peer) bits.push(e.peer);
  else if(e.dev && e.dev !== '—' && deviceMeta[e.dev]) bits.push(deviceMeta[e.dev].name);
  if(e.pt && e.pt !== '—'){
    const ps = devicePoints[e.dev] || [];
    const hit = ps.find(p => p.name === e.pt);
    bits.push(hit ? hit.name : e.pt + '（未在点表中）');
  }
  if(e.reg) bits.push(e.reg);
  return bits.join(' › ');
}
/* 过滤：级别（全部 / 调试 / 信息 / 警告 / 错误）+ 关键字 */
function logMatchLevel(e, lv){ return !lv || e.lv === lv; }
/* 事件上限：长时间运行时事件只增不减，内存与整表重渲染成本会一起涨；
   超出后丢最旧的一条（日志面板本来也只关心最新记录） */
const LOG_MAX_EVENTS = 2000;
/* 日志表格只渲染最近一段，避免 2000 条事件一次性堆进 DOM；更早的记录按需展开。
   计数与导出仍按「全部过滤结果」计算，窗口只影响 DOM 行数。 */
const LOG_RENDER_LIMIT = 300;
const LOG_RENDER_PAGE = 300;
let logRenderLimit = LOG_RENDER_LIMIT;
let logWindowBase = '';
let logAllRows = [];
/* 报文展开 / 行复制作用于当前渲染窗口；导出按 logAllRows 取当前过滤结果的全部行。
   logRowEvents 与 tbody 的 tr[data-lr] 一一对应，增量追加与全量重渲染共用同一份映射。 */
const logExpanded = new WeakSet();
let logRowEvents = [];
/* 关键字命中文本：拼一次即可，过滤与增量判断共用同一份口径 */
function logHay(e){
  const d = LOG_DIR[e.dir];
  return (e.t + ' ' + e.lv + ' ' + (d ? d.t : '') + ' ' + e.src + ' ' + e.dev + ' ' + e.pt + ' ' + logSrcDetail(e) + ' ' + e.msg + ' ' + e.frame).toLowerCase();
}
const LOG_LV_TEXT = {info:'信息', warn:'警告', error:'错误', debug:'调试'};
/* 系统配置里的「日志级别」是日志面板的显示下限：选「警告 Warn」后调试 / 信息级记录不再显示。
   级别来自 system.js 的 sysState，未加载时按最低级别处理（全部显示）；保存后即时重排。
   报警事件例外：它属于「事件流」而不是运行日志，不受级别过滤 ——
   否则把级别调高会把恢复事件（信息级）一起藏掉，看到触发却看不到恢复，角标也会和列表对不上。 */
const LOG_LV_RANK = {debug:0, info:1, warn:2, error:3};
const LOG_SYS_FLOOR = {'调试 Debug':'debug', '信息 Info':'info', '警告 Warn':'warn'};
function logSysFloorRank(){
  const lv = (typeof sysState !== 'undefined' && sysState.log) ? LOG_SYS_FLOOR[sysState.log.level] : '';
  return lv ? LOG_LV_RANK[lv] : 0;
}
function logPassFloor(e){
  if(e && Array.isArray(e.cats) && e.cats.indexOf('alarm') >= 0) return true;
  return (LOG_LV_RANK[e.lv] || 0) >= logSysFloorRank();
}
/* 单行 HTML：整表重建与增量追加共用，避免两处拼串写法漂移 */
function logRowHtml(e){
  const d = LOG_DIR[e.dir] || {t:'系统', c:'sys'};
  const detail = logSrcDetail(e);
  return `<tr data-lr><td class="mono">${escHtml(e.t)}</td><td><span class="lv ${escHtml(e.lv)}">${LOG_LV_TEXT[e.lv] || e.lv}</span></td>`
    + `<td class="src"><span class="src-dir ${escHtml(d.c)}">${escHtml(d.t)}</span>`
    + (detail ? `<span class="src-detail" title="${escHtml(detail)}">${escHtml(detail)}</span>` : '') + `</td>`
    + `<td>${escHtml(e.msg)}</td><td class="mono log-frame" title="${escHtml(e.frame)}"><div class="log-frame-txt">${escHtml(e.frame)}</div></td></tr>`;
}
/* 增量追加：无关键字 / 无级别筛选且新事件本就落在末尾时，只往 tbody 追加一行，
   不再 filter+sort+innerHTML 重建整表（事件上万条时这是日志栏最贵的一步） */
function logAppendRow(e){
  /* 低于系统配置的日志级别：面板本就不显示，直接当已处理，避免无谓整表重排 */
  if(!logPassFloor(e)) return true;
  const tbody = $('#logRows');
  if(!tbody || !tbody.firstElementChild) return false;      /* 空表走全量，顺带补空态判断 */
  if(tbody.querySelector('.log-more-row')) return false;     /* 已截断到窗口：交给全量渲染重算“还有更早” */
  if(tbody.querySelectorAll('tr[data-lr]').length >= logRenderLimit) return false;
  if($('#logSearch').value.trim() || $('#logLevel').value) return false;   /* 有筛选时全量才能保证结果正确 */
  if(tbody.querySelector('.log-empty')) return false;        /* 空态提示行要先清掉 */
  /* 设备 / 测点过滤同样不能走增量：未选中或不属于当前范围时，回退全量重排以更新空态 */
  if(!logPassDevPt(e, logDevOnly ? logCurrentDev() : '', logPtOnly ? logCurrentPoint() : null)) return false;
  const cat = LOG_TAB_FILTER[$('.log-tab.on').dataset.log];
  if(cat && e.cats.indexOf(cat) < 0) return false;           /* 当前页签本就不显示这条 */
  tbody.insertAdjacentHTML('beforeend', logRowHtml(e));
  const added = tbody.lastElementChild;
  if(added){
    added._le = e;
    logRowEvents.push(e);
    logAllRows.push(e);
    if(logExpanded.has(e)) insertLogDetail(added, e);
  }
  /* DOM 行数与事件上限同步裁剪；展开的详情行不算日志条数，要连同宿主行一起删 */
  while(tbody.querySelectorAll('tr[data-lr]').length > LOG_MAX_EVENTS){
    const first = tbody.querySelector('tr[data-lr]');
    const removedEv = first._le;
    const next = first.nextElementSibling;
    if(next && next.classList.contains('log-detail-row')) next.remove();
    first.remove();
    /* 数组必须与 DOM 行同步裁剪，否则增量追加会让 logRowEvents/logAllRows 持续泄漏并与表格错位 */
    if(removedEv){
      const ri = logRowEvents.indexOf(removedEv);
      if(ri >= 0) logRowEvents.splice(ri, 1);
      const ai = logAllRows.indexOf(removedEv);
      if(ai >= 0) logAllRows.splice(ai, 1);
    }
  }
  return true;
}
/* ===== ⑦ 各页签条数 + ⑧ 按页签缓存过滤结果 =====
   日志 / 采集 / 转发三个页签显示「本页签类别 + 级别 + 关键字 + 设备」过滤后的条数，
   一眼判断哪个页签有数据；报警页沿用红色角标（alarm 事件总数、含暂停暂存、不受过滤），
   两者口径不同，各自 title 已注明。
   缓存键 = 页签 + 全部过滤条件 + 事件数量与首尾时间；视图未变时 renderLog 直接短路，
   跳过 filter + sort + innerHTML 重建，展开详情行 / 右键映射 / 滚动位置全部原样保留。 */
function updateTabCounts(){
  const q = $('#logSearch').value.trim().toLowerCase();
  const lv = $('#logLevel').value;
  const onlyDev = logDevOnly ? logCurrentDev() : '';
  const onlyPt = logPtOnly ? logCurrentPoint() : null;
  const counts = {log:0, tx:0, rx:0};
  logs.events.forEach(e => {
    if(!logPassDevPt(e, onlyDev, onlyPt)) return;
    if(!logPassFloor(e)) return;
    if(!logMatchLevel(e, lv)) return;
    if(q && !logHay(e).includes(q)) return;
    counts.log++;
    const cats = e.cats || [];
    if(cats.indexOf('collect') >= 0) counts.tx++;
    if(cats.indexOf('forward') >= 0) counts.rx++;
  });
  $$('.log-tab').forEach(t => {
    const el = t.querySelector('.tab-count');
    if(!el) return;                        /* 报警页没有 tab-count，交给 alarmBadge */
    const n = counts[t.dataset.log] || 0;
    el.textContent = String(n);
    el.classList.toggle('zero', n === 0);
  });
}
const logViewCache = Object.create(null);
/* ★ 当前 DOM 里实际渲染的是哪个页签。缓存命中必须同时满足「签名一致」且「页签没切走」：
   只比签名会漏掉「切到转发端 → 切回日志」——此时 log 的缓存签名没变，直接短路会让
   高亮停在日志、内容却留在转发端的 MQTT 报文（实测 bug）。 */
let logRenderedKey = '';
function logViewSig(key){
  const ev = logs.events, n = ev.length;
  return [key, $('#logSearch').value.trim().toLowerCase(), $('#logLevel').value,
    logDevOnly ? logCurrentDev() : '', logPtOnly ? logPtKey() : '', logSysFloorRank(), n,
    n ? logEventTs(ev[0]) + ':' + ev[0].t : '', n ? logEventTs(ev[n - 1]) + ':' + ev[n - 1].t : ''].join('\u0001');
}
function logFilterBaseSig(key){
  return [key, $('#logSearch').value.trim().toLowerCase(), $('#logLevel').value,
    logDevOnly ? logCurrentDev() : '', logPtOnly ? logPtKey() : '', logSysFloorRank()].join('\u0001');
}
function renderLog(key, force){
  /* 角标每次都算：它反映全量数据，即便视图命中缓存不重建 DOM，条数也要跟着事件走 */
  if(typeof updateAlarmBadge === 'function') updateAlarmBadge();
  updateTabCounts();
  /* ⑧ 视图缓存：仅当「签名一致」且「DOM 仍显示本页签」才短路 —— 展开详情行 / 右键映射 /
     滚动位置原样保留；跨页签切换必须重建 DOM，但可复用缓存的过滤结果，不重复 filter+sort。 */
  const base = logFilterBaseSig(key);
  if(base !== logWindowBase){ logWindowBase = base; logRenderLimit = LOG_RENDER_LIMIT; }
  const sig = logViewSig(key);
  const hit = logViewCache[key];
  if(!force && hit && hit.sig === sig && logRenderedKey === key) return;
  /* q / lv / onlyDev 同时被过滤与空态提示使用，必须放在函数作用域：
     之前只在 else 分支里声明，清空后走空态会 ReferenceError，清空提示也出不来了。 */
  const q = $('#logSearch').value.trim().toLowerCase();
  const lv = $('#logLevel').value;
  const onlyDev = logDevOnly ? logCurrentDev() : '';
  const onlyPt = logPtOnly ? logCurrentPoint() : null;
  let rows;
  if(hit && hit.sig === sig){
    rows = hit.rows;                       /* 页签切走过，过滤结果仍有效，直接用它重建 DOM */
  }else{
    const cat = LOG_TAB_FILTER[key];
    rows = logs.events
      .filter(e => logPassDevPt(e, onlyDev, onlyPt))
      .filter(e => !cat || e.cats.indexOf(cat) >= 0)
      .filter(logPassFloor)
      .filter(e => logMatchLevel(e, lv))
      .filter(e => logHay(e).includes(q))
      .sort(logEvCmp);
    logViewCache[key] = {sig, rows};
  }
  logRenderedKey = key;                     /* 本次真正重建了 DOM，记账当前页签 */
  /* 无内容时给一行空态提示，避免「清空后一片空白」看不出是清空了还是没数据；
     设备过滤单独说清楚，免得用户把「这台设备没有日志」误读成「日志丢了」 */
  if(!rows.length){
    const filtered = q || lv || logDevOnly || logPtOnly;
    let tip = filtered ? '没有匹配的日志内容' : '暂无日志记录';
    if(logDevOnly) tip = onlyDev ? '设备「' + escHtml(logDevName(onlyDev)) + '」下没有匹配的日志内容' : '未选中设备，无法按设备过滤日志';
    if(logPtOnly) tip = onlyPt ? '测点「' + escHtml(onlyPt.name) + '」下没有匹配的日志内容' : '未选中测点，无法按测点过滤日志';
    $('#logRows').innerHTML = `<tr><td colspan="5" class="log-empty">${tip}</td></tr>`;
    logRowEvents = [];
    logAllRows = [];
    return;
  }
  logAllRows = rows;
  const start = Math.max(0, rows.length - logRenderLimit);
  const visible = rows.slice(start);
  let html = '';
  if(start > 0){
    html += `<tr class="log-more-row"><td colspan="5"><button type="button" class="btn-light" data-log-more>加载更早（还有 ${start} 条）</button></td></tr>`;
  }
  html += visible.map(logRowHtml).join('');
  $('#logRows').innerHTML = html;
  bindLogRows(visible);
}
$$('.log-tab').forEach(t => t.addEventListener('click', () => {
  $$('.log-tab').forEach(x => x.classList.remove('on')); t.classList.add('on'); renderLog(t.dataset.log);
}));
/* 关键字过滤：150ms 防抖，连续敲键时只在停顿后重排一次整表 */
let logSearchTimer = null;
$('#logSearch').addEventListener('input', () => {
  clearTimeout(logSearchTimer);
  logSearchTimer = setTimeout(() => renderLog($('.log-tab.on').dataset.log), 150);
});
/* 级别过滤：与页签、关键字三条件叠加 */
$('#logLevel').addEventListener('change', () => renderLog($('.log-tab.on').dataset.log));
/* 清空：真的清掉当前页签的日志条目（不是 toast 空壳） */
const LOG_TAB_NAMES = {log:'全部事件', alarm:'报警事件', tx:'南向采集报文', rx:'北向发送报文'};

$('#btnLogClear').addEventListener('click', () => {
  const key = $('.log-tab.on').dataset.log;
  const cat = LOG_TAB_FILTER[key];
  const n = logs.events.filter(e => !cat || e.cats.indexOf(cat) >= 0).length;
  logs.events = cat ? logs.events.filter(e => e.cats.indexOf(cat) < 0) : [];
  renderLog(key);
  toast(n ? `已清空「${LOG_TAB_NAMES[key] || key}」${n} 条记录` : `「${LOG_TAB_NAMES[key] || key}」本来就是空的`);
});
$('#btnLogPause').addEventListener('click', () => {
  const resuming = logPaused;
  /* 恢复前先取暂存条数：setLogPaused(false) 内部会把 logPending 清空，之后再读永远是 0 */
  const pending = logPending.length;
  setLogPaused(!logPaused);
  toast(resuming
    ? ('已继续日志自动滚动' + (pending ? '，补齐 ' + pending + ' 条暂存日志' : ''))
    : '已暂停日志自动滚动，新日志将暂存至恢复');
});
$('#btnLogDevOnly').addEventListener('click', () => {
  if(!logDevOnly && !logCurrentDev()){
    toast('请先在左侧「驱动与设备」中选中一台设备');
    return;
  }
  logDevOnly = !logDevOnly;
  applyLogDevOnlyUI();
  renderLog($('.log-tab.on').dataset.log);
  toast(logDevOnly ? '已开启仅看当前设备' : '已关闭仅看当前设备，显示全部日志');
  if(logDevOnly) followLog();
});
$('#btnLogPtOnly').addEventListener('click', () => {
  if(!logPtOnly && !logCurrentPoint()){
    toast('请先在点位表中选中一个测点');
    return;
  }
  logPtOnly = !logPtOnly;
  applyLogDevOnlyUI();
  renderLog($('.log-tab.on').dataset.log);
  toast(logPtOnly ? '已开启仅看当前测点' : '已关闭仅看当前测点，显示全部日志');
  if(logPtOnly) followLog();
});
/* 设备选中态变化后跟随新设备：点树、重绘点表、清空点表都会刷新日志。
   只包装现成的全局函数，不改 workbench.js 的模板与事件绑定。 */
function refreshLogForDevChange(){
  if(!logDevOnly && !logPtOnly) return;
  applyLogDevOnlyUI();   /* 设备名也要跟着换，不然按钮还写着上一台设备 */
  renderLog($('.log-tab.on').dataset.log);
}
function refreshLogForPointChange(){
  if(!logPtOnly) return;
  applyLogDevOnlyUI();
  renderLog($('.log-tab.on').dataset.log);
}
(function followDevSelection(){
  const rp = window.renderPoints;
  if(typeof rp === 'function') window.renderPoints = function(){ const r = rp.apply(this, arguments); refreshLogForDevChange(); return r; };
  const cp = window.clearPoints;
  if(typeof cp === 'function') window.clearPoints = function(){ const r = cp.apply(this, arguments); refreshLogForDevChange(); return r; };
})();
$('#tree').addEventListener('click', refreshLogForDevChange);
applyLogDevOnlyUI();
renderLog('log');
followLog();   /* 首屏直接定位到最新一条，否则日志面板停在最老的记录 */
/* 初始化：默认不选中任何设备，点位栏保持空态；只有选中设备后才渲染对应测点 */
clearPoints();
/* 应用初始运行态（通道已连接 · 调试中），让按钮外观与状态栏文案和模型一致 */
applyRuntimeState();

/* ===== 报文展开解析 / 行复制 / 当前页签导出 =====
   解析复用工具箱的 parseFrame，避免两处口径漂移；北向 JSON 单独走高亮视图。
   展开状态按事件对象存 WeakSet：重渲染后自动恢复，事件被回收也不会泄漏。 */
function bindLogRows(events){
  logRowEvents = events;
  $$('#logRows tr[data-lr]').forEach((tr, i) => {
    const e = events[i];
    tr._le = e;
    if(e && logExpanded.has(e)) insertLogDetail(tr, e);
  });
}
function insertLogDetail(tr, e){
  if(!tr) return;
  const next = tr.nextElementSibling;
  if(next && next.classList.contains('log-detail-row')) return;
  const row = document.createElement('tr');
  row.className = 'log-detail-row';
  const td = document.createElement('td');
  td.colSpan = 5;
  td.innerHTML = '<div class="log-detail">' + logDetailHtml(e) + '</div>';
  row.appendChild(td);
  tr.after(row);
}
function toggleLogDetail(tr){
  const e = tr && tr._le;
  if(!e) return;
  const next = tr.nextElementSibling;
  if(next && next.classList.contains('log-detail-row')){
    next.remove(); logExpanded.delete(e); tr.classList.remove('log-open'); return;
  }
  logExpanded.add(e); tr.classList.add('log-open'); insertLogDetail(tr, e);
}
/* 协议从设备驱动名推导；南向透传事件没有 dev，但它的帧本身就是 Modbus RTU */
function logProtoOf(e){
  const meta = (typeof deviceMeta !== 'undefined' && deviceMeta[e.dev]) || {};
  const drv = String(meta.drv || '');
  if(/ASCII/i.test(drv)) return 'Modbus ASCII';
  if(/TCP/i.test(drv)) return 'Modbus TCP';
  if(/Modbus/i.test(drv)) return 'Modbus RTU';
  if(/DL\/T/i.test(drv)) return 'DL/T 645-2007';
  if(/CJ\/T/i.test(drv)) return 'CJ/T 188-2018';
  return 'Modbus RTU';
}
function logFrameHtml(e, raw){
  const proto = logProtoOf(e);
  const body = raw.replace(/^(TX|RX)\s+/i, '').trim();
  if(proto === 'Modbus ASCII') return safeParseFrame(proto, body, body);
  /* 日志里的 '...' 表示截断，只解可见的完整字节，并如实说明校验仅供参考 */
  const bytes = (body.match(/[0-9A-Fa-f]{2}/g) || []).map(h => parseInt(h, 16));
  const note = /\.\.\./.test(raw)
    ? '\n<span class="k">注：原报文含省略号，以上按可见字节解析，校验结果仅供参考</span>' : '';
  return safeParseFrame(proto, bytes, raw) + note;
}
function safeParseFrame(proto, bytes, raw){
  if(typeof parseFrame !== 'function') return escHtml(raw);
  try{ return parseFrame(proto, bytes, raw); }
  catch(err){ return '<span class="k">解析失败</span>：' + escHtml(err && err.message ? err.message : err); }
}
/* 北向报文：MQTT / Webhook / 平台应答的正文是应用层 JSON，按 key / string / number 高亮 */
function logJsonHtml(raw){
  let head = raw, json = '';
  const i = raw.indexOf('{'), j = raw.lastIndexOf('}');
  if(i >= 0 && j > i){
    head = raw.slice(0, i).trim();
    try{ json = JSON.stringify(JSON.parse(raw.slice(i, j + 1)), null, 2); }
    catch(err){ json = raw.slice(i); }
  }
  return (head ? '<span class="k">' + escHtml(head) + '</span>\n' : '')
    + '<span class="log-json">' + hlJson(escHtml(json)) + '</span>';
}
function hlJson(s){
  return s
    .replace(/&quot;([^&]*?)&quot;(\s*:)/g, '<span class="jk">&quot;$1&quot;</span>$2')
    .replace(/:\s*(&quot;[^&]*?&quot;)/g, ': <span class="js">$1</span>')
    .replace(/:\s*(-?\d+(?:\.\d+)?|true|false|null)/g, ': <span class="jn">$1</span>');
}
function logDetailHtml(e){
  const raw = String(e.frame || '').trim();
  const body = !raw ? '<span class="k">该事件没有报文</span>'
    : (e._fw || e.target || /^(MQTT|POST|HTTP)/i.test(raw)) ? logJsonHtml(raw)
    : logFrameHtml(e, raw);
  const d = LOG_DIR[e.dir] || {t:'系统'};
  return '<div class="log-detail-hd"><b>' + escHtml(e.t) + '</b>'
    + '<span>' + escHtml(LOG_LV_TEXT[e.lv] || e.lv) + '</span>'
    + '<span>' + escHtml(d.t) + '</span>'
    + '<span>' + escHtml(logSrcDetail(e)) + '</span>'
    + '<span class="copy" data-copy-detail title="复制解析结果文本">复制解析</span></div>' + body;
}
/* 行文本：复制与导出共用同一字段口径 */
function logEventLine(e){
  const d = LOG_DIR[e.dir] || {t:'系统'};
  return '[' + e.t + '] [' + (LOG_LV_TEXT[e.lv] || e.lv) + '] ' + d.t
    + ' · ' + logSrcDetail(e) + '｜' + e.msg;
}
/* 右键菜单与导出菜单共用容器，用 mode 区分，避免两套定位代码 */
const logCtx = $('#logCtxMenu');
let logCtxEvent = null, logCtxMode = '';
function closeLogCtx(){ logCtx.classList.remove('open'); logCtxEvent = null; logCtxMode = ''; }
function placeLogCtx(x, y){
  logCtx.classList.add('open');
  logCtx.style.left = Math.min(x, window.innerWidth - logCtx.offsetWidth - 8) + 'px';
  logCtx.style.top = Math.min(y, window.innerHeight - logCtx.offsetHeight - 8) + 'px';
}
$('#logRows').addEventListener('click', ev => {
  if(ev.target.closest('[data-log-more]')){
    ev.preventDefault();
    logRenderLimit = Math.min(LOG_MAX_EVENTS, logRenderLimit + LOG_RENDER_PAGE);
    renderLog($('.log-tab.on').dataset.log, true);
    const more = $('#logRows [data-log-more]');
    if(more) more.focus({preventScroll:true});
    return;
  }
  if(ev.target.closest('[data-copy-detail]')){
    const box = ev.target.closest('.log-detail');
    if(box) copyText(box.textContent.replace(/[ \t]+\n/g, '\n').trim(), '解析结果');
    return;
  }
  const cell = ev.target.closest('td.log-frame');
  if(cell) toggleLogDetail(cell.closest('tr[data-lr]'));
});
$('#logRows').addEventListener('contextmenu', ev => {
  const tr = ev.target.closest('tr[data-lr]');
  if(!tr || !tr._le) return;
  ev.preventDefault();
  logCtxEvent = tr._le; logCtxMode = 'row';
  logCtx.innerHTML = '<div class="ctx-item" data-logact="event"><svg class="icon"><use href="#i-copy"/></svg>复制事件</div>'
    + '<div class="ctx-item" data-logact="frame"><svg class="icon"><use href="#i-copy"/></svg>复制报文</div>'
    + '<div class="ctx-item" data-logact="line"><svg class="icon"><use href="#i-copy"/></svg>复制整行（含来源）</div>';
  placeLogCtx(ev.clientX, ev.clientY);
});
$('#btnLogExport').addEventListener('click', ev => {
  ev.stopPropagation();
  logCtxEvent = null; logCtxMode = 'export';
  logCtx.innerHTML = '<div class="ctx-item" data-logact="csv"><svg class="icon"><use href="#i-download"/></svg>导出 CSV（Excel）</div>'
    + '<div class="ctx-item" data-logact="txt"><svg class="icon"><use href="#i-download"/></svg>导出 TXT</div>';
  const r = ev.currentTarget.getBoundingClientRect();
  placeLogCtx(r.left, r.bottom + 4);
});
document.addEventListener('click', ev => {
  if(!logCtx.contains(ev.target) && !ev.target.closest('#btnLogExport')) closeLogCtx();
});
logCtx.addEventListener('click', ev => {
  const item = ev.target.closest('[data-logact]');
  if(!item) return;
  const act = item.dataset.logact, e = logCtxEvent, mode = logCtxMode;
  closeLogCtx();
  if(mode === 'row' && e){
    if(act === 'event') copyText(e.msg, '日志事件');
    else if(act === 'frame') copyText(String(e.frame || ''), '报文');
    else if(act === 'line') copyText(logEventLine(e), '日志行');
    return;
  }
  if(mode === 'export'){
    if(act === 'csv') downloadLogText(buildLogCsv(), 'csv', 'text/csv;charset=utf-8');
    else if(act === 'txt') downloadLogText(buildLogTxt(), 'txt', 'text/plain;charset=utf-8');
  }
});
function buildLogCsv(){
  const q = v => csvSafeCell(v);
  const head = ['时间','级别','方向','来源','事件 / 内容','数据帧'];
  const lines = [head].concat(logAllRows.map(e => [
    e.t, LOG_LV_TEXT[e.lv] || e.lv, (LOG_DIR[e.dir] || {t:''}).t,
    logSrcDetail(e), e.msg, e.frame || ''
  ]));
  return '\uFEFF' + lines.map(r => r.map(q).join(',')).join('\r\n');
}
function buildLogTxt(){
  return logAllRows.map(e => {
    const d = LOG_DIR[e.dir] || {t:''};
    return '[' + e.t + '] [' + (LOG_LV_TEXT[e.lv] || e.lv) + '] ' + d.t + ' · ' + logSrcDetail(e)
      + '\n  ' + e.msg + (e.frame ? '\n  报文：' + String(e.frame).replace(/\n/g, '\n         ') : '');
  }).join('\n\n');
}
function downloadLogText(text, ext, mime){
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  const tab = $('.log-tab.on').dataset.log;
  const blob = new Blob([text], {type: mime});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = '日志_' + (LOG_TAB_NAMES[tab] || tab) + '_' + stamp + '.' + ext;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已导出 ' + logAllRows.length + ' 条日志（' + ext.toUpperCase() + '）');
}
