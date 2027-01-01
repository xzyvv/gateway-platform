/* ---------- 功能页：历史数据 ---------- */
/* 原型无后端：按「设备+测点+时间范围」生成可复现的模拟采样序列（同一条件结果一致） */
const HS_HOURS = {6:'最近 6 小时', 12:'最近 12 小时', 24:'最近 24 小时', 72:'最近 3 天'};
/* 每页明细行数：每页只把 20 行写进 DOM；明细不再内滚，分页条吸顶后页面统一滚动 */
const HS_PAGE_SIZE = 20;
const HS_CUSTOM_MAX_MS = 31 * 24 * 60 * 60 * 1000;
/* 聚合分层：超过 7 天的分钟桶已压成小时桶，查询 7 天前历史时桶宽至少 60 分钟才能命中小时桶 */
const HS_MINUTE_TIER_MS = 7 * 24 * 60 * 60 * 1000;
/* 测点未配置单位时模型里常是占位符「—」：展示口径按「无单位」处理，避免出现「0 ——」「数值 (—)」 */
function hsUnit(v){ const s = String(v == null ? '' : v).trim(); return (!s || s === '—' || s === '-') ? '' : s; }
const HS_ROW_FILTERS = [
  {key:'all', label:'全部'},
  {key:'over', label:'越限'},
  {key:'uncertain', label:'质量存疑'},
  {key:'bad', label:'无数据'},
  {key:'normal', label:'正常'}
];
/* 采样 / 阈值缓存：历史页、概览报警评估共用 hsSamples，配置写入时统一清空。
   hsShownRows 再按「当前 rows 引用 + 状态筛选 + 排序」缓存，翻页 / 页码跳转不再重复过滤整张表。 */
const HS_SAMPLE_CACHE_ROWS = 30000;
const hsSampleCache = new Map();
let hsSampleCacheRows = 0;
const hsLimitCache = new Map();
let hsShownCache = {rows:null, filter:'', sort:'', out:[]};
let hsRowFilterSig = '';
/* 内容签名守卫：结果重复渲染（例如空结果分支再次调用 renderHsPage）时不重写相同 DOM */
function hsSetHtml(el, html){
  if(!el) return false;
  if(el._gwHtml === html) return false;
  el._gwHtml = html;
  el.innerHTML = html;
  return true;
}
window.invalidateHistoryCaches = function(){
  hsSampleCache.clear();
  hsSampleCacheRows = 0;
  hsLimitCache.clear();
  hsShownCache = {rows:null, filter:'', sort:'', out:[]};
  hsRowFilterSig = '';
};
function hsCacheSample(key, rows){
  if(rows.length > HS_SAMPLE_CACHE_ROWS) return;
  if(hsSampleCache.has(key)){
    hsSampleCacheRows -= hsSampleCache.get(key).length;
    hsSampleCache.delete(key);
  }
  while(hsSampleCache.size && hsSampleCacheRows + rows.length > HS_SAMPLE_CACHE_ROWS){
    const oldest = hsSampleCache.keys().next().value;
    hsSampleCacheRows -= hsSampleCache.get(oldest).length;
    hsSampleCache.delete(oldest);
  }
  hsSampleCache.set(key, rows.map(r => Object.assign({}, r)));
  hsSampleCacheRows += rows.length;
}
let hsQuery = {drv:'', ch:'', dev:'sim', pt:'出口温度', compare:[], mode:'preset', hours:6, from:null, to:null, step:5, rows:[], series:null, limits:[], page:1, filter:'all', sort:'asc'};
/* 叠加曲线配色：第 0 项固定主测点蓝色，其余按顺序取色 */
const HS_SERIES_COLORS = ['#2563EB', '#16A34A', '#D97706', '#7C3AED', '#DB2777'];
const HS_COMPARE_MAX = 4;
/* 四个筛选下拉当前已渲染内容的指纹：不变就跳过重建（见 renderHistory） */
let hsFilterSig = '', hsPointSig = '', hsCompareSig = '';
/* 上次查询条件的指纹（含采样桶）：相同就复用上次结果，见 hsRun */
let hsRunSig = '';
/* 历史曲线的绘制几何：供自绘十字线 / 最近采样读数做坐标映射 */
let hsChartGeom = null;
/* 上一次悬停命中的采样下标：同一采样内移动鼠标不重复写十字线/读数 DOM */
let hsHoverIdx = -1;
/* 查询卡收起状态：窄屏首访默认收起；用户手动操作后保持 */
let hsCondCollapsed = !!(window.matchMedia && window.matchMedia('(max-width:1180px)').matches);
let hsCondUserSet = false;
/* 地址栏参数只在首次进入历史页时读一次；之后由界面条件反向同步 */
let hsUrlStateApplied = false;
function hsSyncCondCollapse(){
  const card = $('#hsCondCard'), btn = $('#hsCondToggle');
  if(!card || !btn) return;
  card.classList.toggle('collapsed', hsCondCollapsed);
  btn.textContent = hsCondCollapsed ? '展开条件' : '收起';
  btn.setAttribute('aria-expanded', hsCondCollapsed ? 'false' : 'true');
}
function hsAutoCondCollapse(){
  if(hsCondUserSet) return;
  hsCondCollapsed = !!(window.matchMedia && window.matchMedia('(max-width:1180px)').matches);
}
function hsReadUrlState(){
  if(hsUrlStateApplied) return;
  hsUrlStateApplied = true;
  let qs;
  try{ qs = new URLSearchParams(location.search); }catch(e){ return; }
  if(qs.get('page') !== 'history') return;
  ['drv', 'ch', 'dev', 'pt'].forEach(k => { if(qs.has(k)) hsQuery[k] = qs.get(k) || ''; });
  const from = hsParseTimeInput(qs.get('from'));
  const to = hsParseTimeInput(qs.get('to'));
  const custom = qs.get('range') === 'custom' || (qs.has('from') && qs.has('to'));
  if(custom && isFinite(from) && isFinite(to) && to > from){
    hsQuery.mode = 'custom';
    hsQuery.from = from;
    hsQuery.to = to;
  }else{
    hsQuery.mode = 'preset';
    hsQuery.from = null;
    hsQuery.to = null;
    const h = Number(qs.get('hours'));
    if(HS_HOURS[h]) hsQuery.hours = h;
  }
  const s = Number(qs.get('step'));
  if([5, 10, 30, 60].indexOf(s) >= 0) hsQuery.step = s;
  const f = qs.get('filter');
  if(f && HS_ROW_FILTERS.some(x => x.key === f)) hsQuery.filter = f;
  const sort = qs.get('sort');
  if(sort === 'asc' || sort === 'desc') hsQuery.sort = sort;
  hsQuery.page = 1;
}
function hsSyncUrl(){
  if(curPage !== 'history') return;
  try{
    const u = new URL(location.href);
    const qs = u.searchParams;
    qs.set('page', 'history');
    const setOrDel = (k, v) => { if(v) qs.set(k, v); else qs.delete(k); };
    setOrDel('drv', hsQuery.drv);
    setOrDel('ch', hsQuery.ch);
    setOrDel('dev', hsQuery.dev);
    setOrDel('pt', hsQuery.pt);
    if(hsQuery.mode === 'custom' && isFinite(hsQuery.from) && isFinite(hsQuery.to)){
      qs.set('range', 'custom');
      qs.set('from', hsInputTime(hsQuery.from));
      qs.set('to', hsInputTime(hsQuery.to));
      qs.delete('hours');
    }else{
      qs.delete('range');
      qs.delete('from');
      qs.delete('to');
      qs.set('hours', String(hsQuery.hours));
    }
    qs.set('step', String(hsQuery.step));
    setOrDel('filter', hsQuery.filter && hsQuery.filter !== 'all' ? hsQuery.filter : '');
    setOrDel('sort', hsQuery.sort === 'desc' ? 'desc' : '');
    const next = u.href;
    if(location.href !== next) window.history.replaceState(null, '', next);
  }catch(e){}
}
/* 离开历史页时清掉历史专属参数：page 指到新页面，避免刷新又回到历史页 */
function hsLeaveHistoryUrl(nextPage){
  try{
    const u = new URL(location.href);
    const qs = u.searchParams;
    ['drv', 'ch', 'dev', 'pt', 'range', 'from', 'to', 'hours', 'step', 'filter', 'sort'].forEach(k => qs.delete(k));
    if(nextPage && nextPage !== 'workbench' && typeof isKnownPage === 'function' && isKnownPage(nextPage)) qs.set('page', nextPage);
    else qs.delete('page');
    const next = u.href;
    if(location.href !== next) window.history.replaceState(null, '', next);
  }catch(e){}
}
/* 跨页带入测点：点表 / 报警规则统一走这里；离开前有未保存确认，取消则还原历史页状态 */
async function hsOpenHistoryFor(dev, pt, opts){
  const pts = devicePoints[dev] || [];
  if(!deviceMeta[dev] || !pts.some(p => p.name === pt)){
    toast('该测点已不存在，无法查看历史');
    return false;
  }
  const prev = {drv:hsQuery.drv, ch:hsQuery.ch, dev:hsQuery.dev, pt:hsQuery.pt, compare:hsQuery.compare,
    mode:hsQuery.mode, hours:hsQuery.hours, from:hsQuery.from, to:hsQuery.to,
    step:hsQuery.step, filter:hsQuery.filter, sort:hsQuery.sort, page:hsQuery.page,
    sig:hsRunSig, urlApplied:hsUrlStateApplied};
  hsQuery.drv = '';
  hsQuery.ch = '';
  hsQuery.dev = dev;
  hsQuery.pt = pt;
  hsQuery.compare = [];
  hsQuery.filter = 'all';
  hsQuery.sort = 'asc';
  hsQuery.page = 1;
  if(opts){
    const h = Number(opts.hours);
    if(HS_HOURS[h]){ hsQuery.mode = 'preset'; hsQuery.hours = h; }
    const s = Number(opts.step);
    if([5, 10, 30, 60].indexOf(s) >= 0) hsQuery.step = s;
  }
  hsRunSig = '';
  hsUrlStateApplied = true;
  const ok = await switchPage('history');
  if(ok === false){
    Object.keys(prev).forEach(k => {
      if(k === 'sig') hsRunSig = prev[k];
      else if(k === 'urlApplied') hsUrlStateApplied = prev[k];
      else hsQuery[k] = prev[k];
    });
    return false;
  }
  return true;
}
/* 自定义区间：内部统一用毫秒时间戳，界面与 URL 使用浏览器本地 datetime-local 文本 */
function hsPad2(n){ return String(n).padStart(2, '0'); }
function hsInputTime(ms){
  const d = new Date(ms);
  if(!isFinite(d.getTime())) return '';
  return d.getFullYear() + '-' + hsPad2(d.getMonth() + 1) + '-' + hsPad2(d.getDate())
    + 'T' + hsPad2(d.getHours()) + ':' + hsPad2(d.getMinutes());
}
function hsParseTimeInput(v){
  if(!v) return NaN;
  const t = new Date(v).getTime();
  if(!isFinite(t)) return NaN;
  /* datetime-local 只有分钟精度：统一截到分钟，避免秒级残差让 URL / 缓存指纹抖动 */
  return Math.floor(t / 60000) * 60000;
}
function hsFileStamp(ms){
  const d = new Date(ms);
  return d.getFullYear() + hsPad2(d.getMonth() + 1) + hsPad2(d.getDate())
    + '-' + hsPad2(d.getHours()) + hsPad2(d.getMinutes());
}
function hsDefaultCustomRange(){
  const step = Number($('#hsStep').value) || hsQuery.step || 5;
  const now = new Date();
  now.setSeconds(0, 0);
  now.setMinutes(Math.floor(now.getMinutes() / step) * step);
  const hours = HS_HOURS[hsQuery.hours] ? hsQuery.hours : 6;
  return {from: now.getTime() - hours * 3600000, to: now.getTime()};
}
function hsEnsureCustomRange(){
  if(isFinite(hsQuery.from) && isFinite(hsQuery.to) && hsQuery.to > hsQuery.from) return;
  const r = hsDefaultCustomRange();
  hsQuery.from = r.from;
  hsQuery.to = r.to;
}
function hsSetRangeError(msg){
  const err = $('#hsRangeErr');
  if(err){ err.hidden = !msg; err.textContent = msg || ''; }
  const bad = !!msg;
  ['hsFrom', 'hsTo'].forEach(id => {
    const el = document.getElementById(id);
    if(!el) return;
    el.classList.toggle('hs-input-bad', bad);
    el.setAttribute('aria-invalid', bad ? 'true' : 'false');
  });
}
function hsSyncRangeUI(){
  const sel = $('#hsRange');
  if(!sel) return;
  if(hsQuery.mode === 'custom') hsEnsureCustomRange();
  const custom = hsQuery.mode === 'custom';
  sel.value = custom ? 'custom' : String(hsQuery.hours);
  const row = $('#hsCustomRange');
  if(row) row.hidden = !custom;
  if(custom){
    if(isFinite(hsQuery.from)) $('#hsFrom').value = hsInputTime(hsQuery.from);
    if(isFinite(hsQuery.to)) $('#hsTo').value = hsInputTime(hsQuery.to);
  }
  hsSetRangeError('');
}
function hsValidateCustomRange(from, to, step, live){
  if(!isFinite(from) || !isFinite(to)) return '请选择开始和结束时间';
  if(to <= from) return '结束时间必须晚于开始时间';
  const dur = to - from;
  if(dur < step * 60000) return '时间范围至少覆盖一个采样间隔（' + step + ' 分钟）';
  if(dur > HS_CUSTOM_MAX_MS) return '自定义范围最长 31 天';
  if(to > Date.now()) return '结束时间不能晚于当前时间';
  /* 仅实时模式走后端小时桶分层；离线原型是前端模拟样本，不受该限制 */
  if(live !== false && step < 60 && from < Date.now() - HS_MINUTE_TIER_MS){
    return '查询 7 天前的历史时，采样间隔至少选择 60 分钟（更早数据按小时桶存储）';
  }
  return '';
}
function hsRangeText(){
  if(hsQuery.mode === 'custom' && isFinite(hsQuery.from) && isFinite(hsQuery.to)){
    return hsShortTime(new Date(hsQuery.from)) + ' ~ ' + hsShortTime(new Date(hsQuery.to));
  }
  return HS_HOURS[hsQuery.hours] || hsQuery.hours + ' 小时';
}
function hsRangeFileLabel(){
  if(hsQuery.mode === 'custom' && isFinite(hsQuery.from) && isFinite(hsQuery.to)){
    return hsFileStamp(hsQuery.from) + '_' + hsFileStamp(hsQuery.to);
  }
  return HS_HOURS[hsQuery.hours] || hsQuery.hours + 'h';
}
/* 确定性伪随机：同一测点同一区间多次查询结果一致 */
function hsNoise(i, seed){
  const x = Math.sin((i + 1) * 12.9898 + seed * 78.233) * 43758.5453;
  return x - Math.floor(x);
}
function hsSeedOf(dev, pt){
  let s = 0;
  const k = dev + '|' + pt;
  for(let i = 0; i < k.length; i++) s = (s * 31 + k.charCodeAt(i)) >>> 0;
  return s;
}
/* 取该测点生效的报警阈值（用于越限判定与阈值线） */
function hsLimitsOf(dev, pt){
  const key = dev + '|' + pt;
  const hit = hsLimitCache.get(key);
  if(hit) return hit;
  const out = [];
  alarmRules.filter(r => r.dev === dev && r.pt === pt && r.en !== '0').forEach(r => {
    if(r.cond === 'gt')       out.push({v:parseFloat(r.hi), label:'上限'});
    else if(r.cond === 'lt')  out.push({v:parseFloat(r.lo), label:'下限'});
    else if(r.cond === 'out'){ out.push({v:parseFloat(r.hi), label:'上限'}); out.push({v:parseFloat(r.lo), label:'下限'}); }
  });
  const limits = out.filter(x => isFinite(x.v));
  hsLimitCache.set(key, limits);
  return limits;
}
/* 生成采样点：时间、数量、质量戳、越限状态全部进模型。
   range 仅历史页自定义区间使用；报警评估仍按旧的 4 参签名走预设小时数。 */
function hsSamples(dev, pt, hours, step, range){
  const p = pointIndexFor(dev).get(pt);
  if(!p) return [];
  const nowMs = Date.now();
  const customRange = !!(range && isFinite(range.from) && isFinite(range.to));
  const bucket = Math.floor(nowMs / (step * 60000));
  const key = customRange
    ? ['c', dev, pt, step, range.from, range.to, p.val].join('|')
    : ['p', dev, pt, hours, step, bucket, p.val].join('|');
  const cached = hsSampleCache.get(key);
  if(cached){
    hsSampleCache.delete(key);
    hsSampleCache.set(key, cached);       /* 命中即刷新 LRU 次序 */
    return cached.map(r => Object.assign({}, r));
  }
  const base = parseFloat(p.val);
  const isNum = isFinite(base);
  const seed = hsSeedOf(dev, pt);
  /* 波动幅度：与量级相关；若该测点配了报警阈值，再按「当前值到阈值的距离」放大，
     使越限点在曲线上真实可见（原型无后端，取值只用于展示） */
  let amp = isNum ? Math.abs(base) * 0.08 : 1;
  hsLimitsOf(dev, pt).forEach(t => { amp = Math.max(amp, Math.abs(base - t.v) * 1.2); });
  amp = Math.max(amp, 0.5);
  let n, firstT;
  if(range && isFinite(range.from) && isFinite(range.to)){
    n = Math.max(2, Math.floor((range.to - range.from) / (step * 60000)) + 1);
    firstT = range.from;
  }else{
    n = Math.max(2, Math.round(hours * 60 / step));
    const end = new Date(nowMs);
    end.setSeconds(0, 0);
    /* 再把结束时间对齐到采样桶边界：同一桶内反复查询得到完全相同的时间戳，
       否则「同一条件」会因秒/分漂移被判成不同查询，缓存与导出文件名都不稳定 */
    end.setMinutes(Math.floor(end.getMinutes() / step) * step);
    firstT = end.getTime() - (n - 1) * step * 60000;
  }
  const rows = [];
  /* 质量戳按原因码生成，三档对应真实的采集情形：
       请求超时 → BAD(timeout)；重传后只拿到旧值 → UNCERTAIN(stale，值沿用上一点)；
       超量程 → UNCERTAIN(overRange)；其余 GOOD。
     一次通信中断本来就会连续影响几个周期，所以 stale 按 2~5 个周期的突发生成：
     前 3 个周期标「存疑」，第 4 个周期起仍没有新值就降级 BAD(offline) ——
     否则一个停了两小时的点会永远挂着「存疑但可用」，运维无从判断。 */
  const plan = [];
  /* staleRun 跨突发连续累加：两个相邻的中断突发如果各自 2~3 个周期，
     合起来会超过 3 个周期没有任何新值，同样要降级 BAD(offline) */
  let staleRun = 0;
  for(let i = 0; i < n; i++){
    const r = hsNoise(i * 13 + 5, seed + 11);
    if(r > 0.975){
      /* 超时 ≈ 2.5% */
      staleRun = 0;
      plan.push({q:'BAD', qr:'timeout', hold:false});
    }else if(r > 0.94){
      /* 保持值突发起点 ≈ 3.5%，每次影响 2~5 个周期（折算后 stale 约 8%、offline 约 3%） */
      const len = 2 + Math.floor(hsNoise(i * 7 + 3, seed + 29) * 4);
      for(let k = i; k < Math.min(n, i + len); k++){
        staleRun++;
        plan[k] = staleRun <= 3 ? {q:'UNCERTAIN', qr:'stale', hold:true} : {q:'BAD', qr:'offline', hold:false};
      }
      i += len - 1;
    }else if(r > 0.92){
      /* 超量程 ≈ 2% */
      staleRun = 0;
      plan.push({q:'UNCERTAIN', qr:'overRange', hold:false});
    }else{
      staleRun = 0;
      plan.push({q:'GOOD', qr:'ok', hold:false});
    }
  }
  let lastVal = null;
  for(let i = 0; i < n; i++){
    const t = new Date(firstT + i * step * 60000);
    const wave = Math.sin((i / n) * Math.PI * 3) * 0.7 + (hsNoise(i, seed) - 0.5) * 0.6;
    let v = isNum ? base + amp * wave : (hsNoise(i * 3 + 1, seed) > 0.5 ? 1 : 0);
    if(isNum) v = Math.round(v * 100) / 100;
    const pl = plan[i] || {q:'GOOD', qr:'ok', hold:false};
    /* 保持值：用上一次测量值，不是本次读数 —— 数值列会带 ? 标明不可信 */
    if(pl.hold && lastVal !== null) v = lastVal;
    if(pl.q !== 'BAD') lastVal = v;
    rows.push({t:t, v:v, q:pl.q, qr:pl.qr, over:false, st:''});
  }
  hsCacheSample(key, rows);
  return rows;
}
/* 越限判定：按该测点生效的报警规则计算。
   判据统一走数据层的 alarmHitIndexes()，与概览 alarmTriggerList() 共用同一套口径——
   覆盖 gt / lt / out / change / offline 全部条件。变化率必须按**实际采样间隔**折算成
   %/min：若固定按 60 分钟算，5 分钟采样的变化量会被摊薄 12 倍，同一规则在历史页
   的结论就会比概览宽松，两页互相对不上。 */
function hsMarkOver(rows, dev, pt, step){
  const rs = alarmRules.filter(r => r.dev === dev && r.pt === pt && r.en !== '0');
  const hit = new Set();
  rs.forEach(rule => alarmHitIndexes(rule, rows, step).forEach(i => hit.add(i)));
  rows.forEach((r, i) => {
    r.over = hit.has(i);
    /* 状态按质量戳优先：BAD 无数据、UNCERTAIN 质量存疑，只有 GOOD 才谈越限/正常 */
    r.st = hsStateOf(r, r.over);
  });
}
const hsHM = t => String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
const hsShortTime = t => String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0') + ' ' + hsHM(t);
function hsLimitText(limits, unit){
  return (limits || []).map(l => l.label + ' ' + l.v + (unit || '')).join(' / ');
}
function hsRowMatch(r, key){
  if(!key || key === 'all') return true;
  if(key === 'over') return r.st === '越限';
  if(key === 'uncertain') return r.st === '质量存疑';
  if(key === 'bad') return r.st === '无数据';
  if(key === 'normal') return r.st === '正常';
  return true;
}
/* 明细表的显示集合：先按状态筛选，再按时间顺序（默认从早到晚） */
function hsShownRows(){
  const f = hsQuery.filter || 'all';
  const rows = hsQuery.rows || [];
  const sort = hsQuery.sort === 'desc' ? 'desc' : 'asc';
  if(hsShownCache.rows === rows && hsShownCache.filter === f && hsShownCache.sort === sort)
    return hsShownCache.out;
  const out = rows.filter(r => hsRowMatch(r, f));
  if(sort === 'desc') out.reverse();
  hsShownCache = {rows:rows, filter:f, sort:sort, out:out};
  return out;
}
function hsPageCount(){
  return Math.max(1, Math.ceil(hsShownRows().length / HS_PAGE_SIZE));
}
function hsRowCounts(rows){
  const c = {all: rows.length, over:0, uncertain:0, bad:0, normal:0};
  rows.forEach(r => {
    if(r.st === '越限') c.over++;
    else if(r.st === '质量存疑') c.uncertain++;
    else if(r.st === '无数据') c.bad++;
    else c.normal++;
  });
  return c;
}
function hsSetRowFilterUI(){
  const active = HS_ROW_FILTERS.some(f => f.key === hsQuery.filter) ? hsQuery.filter : 'all';
  hsQuery.filter = active;
  $$('#hsRowFilter button').forEach(b => {
    const on = b.dataset.hsFilter === active;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}
function hsRenderRowFilters(){
  const el = $('#hsRowFilter'); if(!el) return;
  const rows = hsQuery.rows || [];
  if(!rows.length){ el.hidden = true; if(el.innerHTML){ el.innerHTML = ''; el._gwHtml = ''; } hsRowFilterSig = ''; return; }
  if(!HS_ROW_FILTERS.some(f => f.key === hsQuery.filter)) hsQuery.filter = 'all';
  const counts = hsRowCounts(rows);
  const sig = [counts.all, counts.over, counts.uncertain, counts.bad, counts.normal].join('|');
  if(sig !== hsRowFilterSig || el.hidden){
    hsSetHtml(el, HS_ROW_FILTERS.map(f =>
      `<button type="button" data-hs-filter="${f.key}" aria-pressed="false">${escHtml(f.label)}<b>${counts[f.key]}</b></button>`).join(''));
    hsRowFilterSig = sig;
  }
  el.hidden = false;
  hsSetRowFilterUI();
}
function hsSetSortUI(){
  const b = $('#hsSort'); if(!b) return;
  const hasRows = !!(hsQuery.rows || []).length;
  b.hidden = !hasRows;
  const desc = hsQuery.sort === 'desc';
  b.classList.toggle('on', desc);
  b.setAttribute('aria-pressed', desc ? 'true' : 'false');
  b.title = desc ? '当前最新在前，点击切换为从早到晚' : '当前从早到晚，点击切换为最新在前';
}
/* 质量戳的展示口径（三档，别把 UNCERTAIN 和 BAD 混为一谈）：
     GOOD      采到了且可信 —— 显示数值，参与统计与越限判定
     UNCERTAIN 采到了但不可信（重传后成功 / 超量程 / 保持值）—— 值仍显示但标灰斜体加问号
     BAD       没采到 —— 数值列不显示数字，只给「—」
   因此「有值」与「可用」是两个概念：BAD 无值，UNCERTAIN 有值但不可用。 */
const hsHasValue = r => r.q !== 'BAD';
const hsValueText = r => hsHasValue(r) ? String(r.v) : '—';
function hsStateOf(r, over){
  if(r.q === 'BAD') return '无数据';
  if(r.q === 'UNCERTAIN') return '质量存疑';
  return over ? '越限' : '正常';
}
const hsFull = t => t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0') + ' ' + hsHM(t) + ':' + String(t.getSeconds()).padStart(2, '0');
/* 叠加测点多选下拉：真实选择状态仍保存在隐藏的 #hsCompare 里，这里只同步按钮文案与复选项 */
function hsCompareUiSync(){
  const sel = $('#hsCompare');
  const pop = $('#hsComparePop');
  const btn = $('#hsCompareBtn');
  const valEl = $('#hsCompareVal');
  if(!sel || !pop || !btn || !valEl) return;
  const opts = Array.from(sel.options);
  const sig = opts.map(o => o.value).join('|');
  if(pop.dataset.sig !== sig){
    pop.dataset.sig = sig;
    pop.innerHTML = opts.length
      ? opts.map(o => `<label class="hs-ms-opt" role="option" aria-selected="${o.selected ? 'true' : 'false'}"><input type="checkbox" value="${escHtml(o.value)}"${o.selected ? ' checked' : ''}><span>${escHtml(o.textContent)}</span></label>`).join('')
      : '<div class="hs-ms-empty">当前设备没有其他可叠加测点</div>';
  }else{
    Array.from(pop.querySelectorAll('input[type="checkbox"]')).forEach(cb => {
      const o = opts.find(x => x.value === cb.value);
      cb.checked = !!(o && o.selected);
      const label = cb.closest('.hs-ms-opt');
      if(label) label.setAttribute('aria-selected', cb.checked ? 'true' : 'false');
    });
  }
  Array.from(pop.querySelectorAll('.hs-ms-opt')).forEach(label => {
    const cb = label.querySelector('input');
    if(cb) label.classList.toggle('sel', cb.checked);
  });
  const picked = opts.filter(o => o.selected).map(o => o.value);
  btn.disabled = !opts.length;
  btn.setAttribute('aria-expanded', pop.hidden ? 'false' : 'true');
  if(!opts.length){
    valEl.textContent = '暂无可叠加测点';
    valEl.classList.add('empty');
    btn.title = '当前设备没有其他可叠加测点';
  }else if(!picked.length){
    valEl.textContent = '不叠加';
    valEl.classList.add('empty');
    btn.title = '选择同设备下其他测点叠加对比（最多 ' + HS_COMPARE_MAX + ' 个）';
  }else{
    valEl.textContent = '已选 ' + picked.length + ' 项：' + picked.join('、');
    valEl.classList.remove('empty');
    btn.title = picked.join('、') + '（最多 ' + HS_COMPARE_MAX + ' 个）';
  }
}
function renderHistory(){
  const devSel = $('#hsDev');
  if(!devSel) return;
  hsHideHover();
  hsReadUrlState();
  hsAutoCondCollapse();
  hsSyncCondCollapse();
  const all = Object.keys(deviceMeta).filter(k => (devicePoints[k] || []).length);
  /* 没有任何测点：直接渲染空态，不进 hsRun，避免每次切到本页都弹「请先选择设备与测点」 */
  if(!all.length){
    hsQuery.drv = ''; hsQuery.ch = ''; hsQuery.dev = ''; hsQuery.pt = ''; hsQuery.compare = []; hsQuery.rows = []; hsQuery.series = null; hsQuery.limits = []; hsQuery.page = 1;
    hsQuery.filter = 'all'; hsQuery.sort = 'asc'; hsChartGeom = null;
    $('#hsDrv').innerHTML = '<option value="">全部驱动</option>';
    $('#hsCh').innerHTML = '<option value="">全部通道</option>';
    devSel.innerHTML = '';
    $('#hsPoint').innerHTML = '';
    const cmpEl = $('#hsCompare'); if(cmpEl) cmpEl.innerHTML = '';
    hsCompareUiSync();
    hsFilterSig = '';   /* 空态手写了 options，恢复数据后必须重建一次 */
    hsPointSig = '';
    hsCompareSig = '';
    const emptyKpis = $('#hsKpis'); if(emptyKpis){ emptyKpis.innerHTML = ''; emptyKpis._gwHtml = ''; }
    const kpiNote = $('#hsKpiNote');
    if(kpiNote){ kpiNote.hidden = true; kpiNote.textContent = ''; }
    const rowFilter = $('#hsRowFilter');
    if(rowFilter){ rowFilter.hidden = true; rowFilter.innerHTML = ''; rowFilter._gwHtml = ''; }
    hsRowFilterSig = '';
    const sortBtn = $('#hsSort');
    if(sortBtn){ sortBtn.hidden = true; sortBtn.classList.remove('on'); sortBtn.setAttribute('aria-pressed', 'false'); }
    const limitLegend = $('#hsLimitLegend');
    if(limitLegend){ limitLegend.hidden = true; limitLegend.innerHTML = ''; }
    const changeLegend = $('#hsChangeLegend');
    if(changeLegend){ changeLegend.hidden = true; changeLegend.textContent = ''; }
    const emptyChart = $('#hsChart'); if(emptyChart){ emptyChart.innerHTML = ''; emptyChart._gwHtml = ''; }
    $('#hsChartHint').textContent = '暂无可查询的测点';
    $('#hsChartHint').title = '';
    $('#hsTableHint').textContent = '暂无可查询的测点';
    $('#hsValHead').textContent = '数值';
    $('#hsRows').innerHTML = '<tr><td colspan="3"><div class="fp-empty">请先在南向配置配置设备与测点</div></td></tr>';
    $('#hsPgInfo').textContent = '暂无数据';
    $('#hsPgNum').textContent = '1 / 1';
    $('#hsPgFirst').disabled = true;
    $('#hsPgPrev').disabled = true;
    $('#hsPgNext').disabled = true;
    $('#hsPgLast').disabled = true;
    const jump = $('#hsPgJump'), go = $('#hsPgGo');
    if(jump){ jump.value = ''; jump.disabled = true; }
    if(go) go.disabled = true;
    hsSyncPagerSticky();
    const exportBtn = $('#hsExport');
    if(exportBtn){ exportBtn.disabled = true; exportBtn.title = '暂无可导出的历史采样'; }
    const retryBtn = $('#hsRetry'); if(retryBtn) retryBtn.hidden = true;
    $('#hsStamp').textContent = '数据截至 —';
    hsSyncUrl();
    return;
  }
  /* 驱动 / 通道 / 设备三级筛选：改上级自动清下级，设备列表只留还有测点的对象 */
  const drvs = [];
  all.forEach(k => {
    const d = deviceMeta[k].drv;
    if(d && drvs.indexOf(d) < 0) drvs.push(d);
  });
  if(hsQuery.drv && drvs.indexOf(hsQuery.drv) < 0) hsQuery.drv = '';
  const chs = [];
  all.forEach(k => {
    const m = deviceMeta[k];
    if(hsQuery.drv && m.drv !== hsQuery.drv) return;
    const c = m.chId || m.ch;
    if(c && chs.indexOf(c) < 0) chs.push(c);
  });
  if(hsQuery.ch && chs.indexOf(hsQuery.ch) < 0) hsQuery.ch = '';
  const devs = all.filter(k => {
    const m = deviceMeta[k];
    if(hsQuery.drv && m.drv !== hsQuery.drv) return false;
    if(hsQuery.ch && (m.chId || m.ch) !== hsQuery.ch) return false;
    return true;
  });
  if(!devs.includes(hsQuery.dev)) hsQuery.dev = devs[0] || '';
  const pts = (devicePoints[hsQuery.dev] || []).map(p => p.name);
  if(!pts.includes(hsQuery.pt)) hsQuery.pt = pts[0] || '';
  /* 下拉只在「可选集合 / 显示名」变化时重建：否则每次改筛选都重建 option，
     展开中的下拉会闪断，焦点与滚动位置也会一起丢。
     设备与测点分开算指纹：切设备不该重建设备下拉本身 */
  const dSig = drvs.map(d => d + ':' + drvNameOf(d)).join('|') + '#'
    + chs.map(c => c + ':' + (chNameOf(c) || c)).join('|') + '#'
    + devs.map(k => k + ':' + (deviceMeta[k].name || '')).join('|');
  if(dSig !== hsFilterSig){
    $('#hsDrv').innerHTML = '<option value="">全部驱动</option>' + drvs.map(d =>
      `<option value="${escHtml(d)}">${escHtml(drvNameOf(d))}</option>`).join('');
    $('#hsCh').innerHTML = '<option value="">全部通道</option>' + chs.map(c =>
      `<option value="${escHtml(c)}">${escHtml(chNameOf(c) || c)}</option>`).join('');
    devSel.innerHTML = devs.map(k => `<option value="${escHtml(k)}">${escHtml(deviceMeta[k].name)}</option>`).join('');
    hsFilterSig = dSig;
  }
  const pSig = hsQuery.dev + ':' + pts.join('|');
  if(pSig !== hsPointSig){
    $('#hsPoint').innerHTML = pts.map(n => `<option value="${escHtml(n)}">${escHtml(n)}</option>`).join('');
    hsPointSig = pSig;
  }
  /* 叠加测点：同一设备下除主测点外的其余测点可选（最多 HS_COMPARE_MAX 个） */
  hsQuery.compare = (hsQuery.compare || []).filter(n => n !== hsQuery.pt && pts.includes(n)).slice(0, HS_COMPARE_MAX);
  const cmpPts = pts.filter(n => n !== hsQuery.pt);
  const cSig = hsQuery.dev + '|' + hsQuery.pt + '|' + cmpPts.join('|');
  const cmpSel = $('#hsCompare');
  if(cmpSel && cSig !== hsCompareSig){
    cmpSel.innerHTML = cmpPts.map(n => `<option value="${escHtml(n)}">${escHtml(n)}</option>`).join('');
    hsCompareSig = cSig;
  }
  if(cmpSel){
    Array.from(cmpSel.options).forEach(o => { o.selected = hsQuery.compare.includes(o.value); });
  }
  hsCompareUiSync();
  $('#hsDrv').value = hsQuery.drv;
  $('#hsCh').value = hsQuery.ch;
  devSel.value = hsQuery.dev;
  $('#hsPoint').value = hsQuery.pt;
  $('#hsStep').value = String(hsQuery.step);
  hsSyncRangeUI();
  hsRun();
  hsSyncUrl();
}
/* 翻页后把明细表顶部带回视野：明细已取消内滚，统一滚动页面。
   表格吸顶在分页条下方，目标位置要扣掉分页条高度，避免首行被分页条盖住。 */
function hsScrollToTable(){
  const wrap = $('.hs-tbl-wrap');
  const fp = wrap && wrap.closest('.fp');
  if(!wrap || !fp) return;
  hsSyncPagerSticky();
  const pager = $('#hsPager');
  const wr = wrap.getBoundingClientRect();
  const fr = fp.getBoundingClientRect();
  const pgH = pager ? pager.getBoundingClientRect().height : 0;
  const delta = wr.top - fr.top - pgH - 6;
  if(Math.abs(delta) > 2) fp.scrollTop += delta;
}
/* 明细分页渲染：只把当前页的 HS_PAGE_SIZE 行写进 DOM，避免 864 行一次性铺开 */
function renderHsPage(){
  const allRows = hsQuery.rows || [];
  const rows = hsShownRows();
  const pages = Math.max(1, Math.ceil(rows.length / HS_PAGE_SIZE));
  hsQuery.page = Math.max(1, Math.min(hsQuery.page, pages));
  const start = (hsQuery.page - 1) * HS_PAGE_SIZE;
  const page = rows.slice(start, start + HS_PAGE_SIZE);
  const ptObj = pointIndexFor(hsQuery.dev).get(hsQuery.pt);
  const unit = hsUnit(ptObj ? ptObj.unit : '');
  const valHead = $('#hsValHead');
  if(valHead) valHead.textContent = '数值' + (unit ? ' (' + unit + ')' : '');
  const filterLabel = (HS_ROW_FILTERS.find(f => f.key === hsQuery.filter) || {}).label || '全部';
  const emptyMsg = allRows.length
    ? '当前筛选「' + escHtml(filterLabel) + '」没有匹配的采样' + (hsQuery.filter !== 'all' ? '，点「全部」查看全部' : '')
    : (hsQuery.emptyReason || '暂无采样');
  hsSetHtml($('#hsRows'), page.length ? page.map(r => {
    /* 存疑值：保留数字但标灰斜体并加问号；BAD 没有值，只显示「—」 */
    const valCls = r.q === 'UNCERTAIN' ? 'num q-unc' : 'num';
    const valTxt = escHtml(hsValueText(r)) + (r.q === 'UNCERTAIN' ? '<span class="q-ask">?</span>' : '');
    const stCls = r.st === '越限' ? 'rw' : (r.st === '无数据' ? 'r' : (r.st === '质量存疑' ? 'w' : ''));
    /* 质量戳与状态合并成一列：GOOD 正常只保留状态标签；不可用 / 不可信时把原因直接露出来 */
    const meta = hsRowMeta(r);
    const tip = meta ? ` title="${escHtml(meta)}"` : '';
    return `
    <tr>
      <td class="num">${escHtml(hsFull(r.t))}</td>
      <td class="${valCls}"${tip}>${valTxt}</td>
      <td${tip}><span class="tag ${stCls}">${escHtml(r.st)}</span>${meta ? '<span class="hs-st-reason">' + escHtml(meta) + '</span>' : ''}</td>
    </tr>`;
  }).join('') : `<tr><td colspan="3"><div class="fp-empty">${emptyMsg}</div></td></tr>`);
  $('#hsPgInfo').textContent = rows.length
    ? '第 ' + (start + 1) + '–' + (start + page.length) + ' 条 / '
      + (hsQuery.filter === 'all'
        ? '共 ' + rows.length + ' 条'
        : '筛选后 ' + rows.length + ' 条（总 ' + allRows.length + ' 条）')
    : '暂无数据';
  $('#hsPgNum').textContent = hsQuery.page + ' / ' + pages;
  /* 72h / 5min 有几十页：首末页按钮避免逐页点 */
  $('#hsPgFirst').disabled = hsQuery.page <= 1;
  $('#hsPgPrev').disabled = hsQuery.page <= 1;
  $('#hsPgNext').disabled = hsQuery.page >= pages;
  $('#hsPgLast').disabled = hsQuery.page >= pages;
  const jump = $('#hsPgJump'), go = $('#hsPgGo');
  if(jump){
    jump.max = pages;
    jump.value = '';
    jump.disabled = pages <= 1;
  }
  if(go) go.disabled = pages <= 1;
  hsSyncPagerSticky();
}
/* 分页条高度会随页码信息 / 窄屏换行变化：把实测高度写给吸顶表头，两者不互相覆盖 */
function hsSyncPagerSticky(){
  const pg = $('#hsPager'), tbl = $('#hsTable');
  if(!pg || !tbl) return;
  const h = Math.ceil(pg.getBoundingClientRect().height);
  if(h > 0) tbl.style.setProperty('--hs-pager-h', h + 'px');
}
/* 历史时间轴：整点 / 整 5·10·15·30 分钟或整日刻度。
   以本地日历边界为基准，不跟着采样时刻走；范围很长时退到按整日/多日对齐。 */
function hsRoundTickTimes(startMs, endMs, intervalMin, limit){
  const out = [];
  if(!(endMs > startMs) || !(intervalMin > 0)) return out;
  if(intervalMin < 1440){
    const stepMs = intervalMin * 60000;
    const sd = new Date(startMs);
    const dayStart = new Date(sd.getFullYear(), sd.getMonth(), sd.getDate()).getTime();
    let t = dayStart + Math.ceil((startMs - dayStart) / stepMs) * stepMs;
    while(t <= endMs){
      out.push(t);
      if(limit && out.length > limit) break;
      t += stepMs;
    }
  }else{
    const days = Math.round(intervalMin / 1440);
    const sd = new Date(startMs);
    const d = new Date(sd.getFullYear(), sd.getMonth(), sd.getDate());
    while(d.getTime() < startMs) d.setDate(d.getDate() + days);
    while(d.getTime() <= endMs){
      out.push(d.getTime());
      if(limit && out.length > limit) break;
      d.setDate(d.getDate() + days);
    }
  }
  return out;
}
function hsAxisTicks(rows, chartW){
  if(!rows || rows.length < 2) return [];
  const first = rows[0].t.getTime();
  const last = rows[rows.length - 1].t.getTime();
  if(last <= first) return [];
  const n = rows.length;
  const maxTicks = Math.max(3, Math.min(8, Math.floor((chartW - 56) / 110)));
  const intervals = [5, 10, 15, 30, 60, 120, 180, 240, 360, 480, 720, 1440, 2880, 4320, 10080];
  let tickTimes = [];
  /* 先尝试整小时及以上刻度，避免短自定义区间一上来就落到半小时 / 10 分钟；
     只有小时刻度在区间内不足两个点时，才退回 30/15/10/5 分钟刻度 */
  for(const group of [intervals.filter(m => m >= 60), intervals.filter(m => m < 60)]){
    for(const m of group){
      const tms = hsRoundTickTimes(first, last, m, maxTicks);
      if(tms.length >= 2 && tms.length <= maxTicks){ tickTimes = tms; break; }
    }
    if(tickTimes.length) break;
  }
  if(!tickTimes.length) tickTimes = [first, last];
  return tickTimes.map(ms => {
    const frac = (ms - first) / (last - first);
    const px = 40 + (chartW - 56) * frac;
    const anchor = px < 78 ? 'start' : (px > chartW - 16 - 78 ? 'end' : 'middle');
    return {i:frac * (n - 1), label:hsShortTime(new Date(ms)), anchor:anchor};
  });
}
/* 仅重绘曲线（不动查询结果与分页）：供 ResizeObserver 在容器宽度变化时调用 */
function hsRedrawChart(){
  const rows = hsQuery.rows || [];
  if(!rows.length){
    hsChartGeom = null; hsHideHover();
    const chartEl = $('#hsChart'); if(chartEl){ chartEl.innerHTML = ''; chartEl._gwHtml = ''; }
    const valLeg = $('#hsValLegend'); if(valLeg) valLeg.innerHTML = '<i class="gw-legend-blue"></i>采样值';
    const serLeg = $('#hsSeriesLegend'); if(serLeg) serLeg.innerHTML = '';
    return;
  }
  /* BAD 采样没有值，曲线在这里断开（null 段），不能把两侧的点直接连起来 */
  const vals = rows.map(r => hsHasValue(r) ? r.v : null);
  const chartW = Math.max(360, Math.round($('#hsChart').clientWidth || 640));
  const multi = Array.isArray(hsQuery.series) && hsQuery.series.length > 1;
  /* 叠加绘图坐标使用对齐并集序列；KPI/明细仍使用主测点真实 rows，二者不能混用索引 */
  const chartRows = (multi && hsQuery.series[0] && Array.isArray(hsQuery.series[0].rows))
    ? hsQuery.series[0].rows : rows;
  const vals2 = [];
  const pushRowRange = r => {
    if(r && !r.missing && hsHasValue(r) && isFinite(r.v)) vals2.push(r.v);
    if(r && r.q === 'AGGREGATED'){
      if(r.minV !== null && isFinite(r.minV)) vals2.push(r.minV);
      if(r.maxV !== null && isFinite(r.maxV)) vals2.push(r.maxV);
    }
  };
  if(multi){
    hsQuery.series.forEach(s => s.rows.forEach(pushRowRange));
  }else{
    rows.forEach(pushRowRange);
  }
  hsQuery.limits.forEach(l => vals2.push(l.v));
  let mn = Math.min.apply(null, vals2), mx = Math.max.apply(null, vals2);
  if(!isFinite(mn) || !isFinite(mx)){ mn = 0; mx = 1; }   /* 整段都无数据时给个兜底量程 */
  if(mn === mx){
    /* 常量序列：全 0 用 0~1，避免把 0 刻度压到负半轴；非 0 按 ±10% 展开 */
    if(mn === 0){ mn = 0; mx = 1; }
    else { const pad = Math.abs(mn) * 0.1 || 1; mn -= pad; mx += pad; }
  }else{
    const padv = (mx - mn) * 0.12;
    mn -= padv; mx += padv;
  }
  const series = multi
    ? hsQuery.series.map((s, idx) => ({
        data: s.rows.map(r => r.missing ? null : (hsHasValue(r) ? r.v : null)),
        color: s.color || HS_SERIES_COLORS[idx % HS_SERIES_COLORS.length],
        name: s.name,
        noArea: idx > 0
      }))
    : [{data: vals, color:'#2563EB'}];
  /* 图例同步：多测点叠加时逐条列出配色与测点名 */
  const valLeg = $('#hsValLegend'), serLeg = $('#hsSeriesLegend');
  if(valLeg) valLeg.innerHTML = '<i class="gw-legend-blue"></i>' + (multi ? '主测点 ' + escHtml((hsQuery.series[0] && hsQuery.series[0].name) || '') : '采样值');
  if(serLeg){
    serLeg.innerHTML = multi
      ? hsQuery.series.slice(1).map((s, i) => `<span><i data-bg="${escHtml(s.color || HS_SERIES_COLORS[(i + 1) % HS_SERIES_COLORS.length])}"></i>${escHtml(s.name)}</span>`).join('')
      : '';
    gwHydrateStyles(serLeg);
  }
  /* 阈值线是常量：只给一个值 + flat，由 fpLineChart 画成首尾两点的水平线，
     不再为每条阈值铺 n 个相同点（72h/5min 时能省下数百个坐标计算与字符） */
  hsQuery.limits.forEach(l => series.push({data:[l.v], flat:true, color:'#DC2626', noArea:true, dash:'5 4'}));
  /* 越限红点：只有 GOOD 点参与，BAD 无值、UNCERTAIN 不可信（与 KPI「越限点数」同一口径） */
  const overIdx = [];
  chartRows.forEach((r, i) => { if(r.over && (r.q === 'GOOD' || r.q === 'AGGREGATED')) overIdx.push(i); });
  /* 点数过多时按步长抽样：几百个圆点会糊成一片，也白白撑大 SVG */
  const stride = Math.max(1, Math.ceil(overIdx.length / 120));
  const dots = overIdx.filter((_, k) => k % stride === 0).map(i => ({i:i, v:chartRows[i].v, color:'#DC2626'}));
  const ptObj = pointIndexFor(hsQuery.dev).get(hsQuery.pt);
  const xlab = chartRows.map(r => hsShortTime(r.t));
  const xticks = hsAxisTicks(chartRows, chartW);
  hsSetHtml($('#hsChart'), fpLineChart(series, chartW, 196, {l:40, r:16, t:10, b:20}, {
    min:mn, max:mx, xlab:xlab, xticks:xticks, dots:dots, noTips:true
  }));
  hsChartGeom = {rows:chartRows, chartW:chartW, min:mn, max:mx, unit: hsUnit(ptObj ? ptObj.unit : ''),
    h:196, left:40, right:16, top:10, bottom:20};
  hsHideHover();
}
function hsHideHover(){
  hsHoverIdx = -1;
  const cross = $('#hsCross'); if(cross){ cross.hidden = true; cross.style.left = ''; cross.style.top = ''; cross.style.height = ''; }
  const dot = $('#hsDot'); if(dot){ dot.hidden = true; dot.classList.remove('over'); }
  const readout = $('#hsReadout'); if(readout){ readout.hidden = true; readout.innerHTML = ''; }
}
/* 历史曲线逐点读数：不依赖数据点密度；鼠标位置映射到最近采样，显示时间 / 数值 / 质量 / 状态。
   原生逐点 title 在历史页通过 noTips 关闭，避免与自定义读数重复。 */
function hsChartHover(e){
  const geom = hsChartGeom;
  const chart = $('#hsChart');
  if(!geom || !chart || !geom.rows || !geom.rows.length){ hsHideHover(); return; }
  const wrap = chart.closest('.hs-chart-wrap');
  if(!wrap) return;
  const rect = chart.getBoundingClientRect();
  const wrapRect = wrap.getBoundingClientRect();
  const n = geom.rows.length;
  if(n < 2) return;
  const sx = rect.width / geom.chartW;
  const sy = rect.height / geom.h;
  const left = geom.left * sx;
  const right = geom.right * sx;
  const top = geom.top * sy;
  const bottom = geom.bottom * sy;
  const plotW = rect.width - left - right;
  const ih = rect.height - top - bottom;
  if(plotW <= 0 || ih <= 0) return;
  const idx = Math.max(0, Math.min(n - 1, Math.round((e.clientX - rect.left - left) / plotW * (n - 1))));
  /* 同一采样点内继续移动：十字线/圆点/读数位置均未变，跳过 DOM 写入 */
  if(idx === hsHoverIdx) return;
  hsHoverIdx = idx;
  const row = geom.rows[idx];
  const x = left + plotW * idx / (n - 1);
  const offX = rect.left - wrapRect.left;
  const offY = rect.top - wrapRect.top;
  const cross = $('#hsCross');
  if(cross){
    cross.hidden = false;
    cross.style.left = (offX + x).toFixed(1) + 'px';
    cross.style.top = (offY + top).toFixed(1) + 'px';
    cross.style.height = ih.toFixed(1) + 'px';
  }
  const dot = $('#hsDot');
  if(dot){
    if(hsHasValue(row) && isFinite(row.v) && geom.max > geom.min){
      const y = top + ih - ih * (row.v - geom.min) / (geom.max - geom.min);
      dot.hidden = false;
      dot.style.left = (offX + x).toFixed(1) + 'px';
      dot.style.top = (offY + y).toFixed(1) + 'px';
      dot.classList.toggle('over', !!row.over && (row.q === 'GOOD' || row.q === 'AGGREGATED'));
    }else{
      dot.hidden = true;
      dot.classList.remove('over');
    }
  }
  const readout = $('#hsReadout');
  if(readout){
    const stCls = row.st === '越限' ? 'over' : (row.st === '正常' ? 'ok' : (row.st === '质量存疑' ? 'unc' : 'bad'));
    const metaTxt = row.q === 'AGGREGATED' ? hsRowMeta(row) : (qText(row.q) + ((row.q === 'GOOD' ? '' : (qReason(row.qr) || '')) ? ' · ' + (qReason(row.qr) || '') : ''));
    readout.innerHTML =
      '<div class="hs-ro-top"><span class="hs-ro-time">' + escHtml(hsFull(row.t)) + '</span>'
      + '<span class="hs-ro-st ' + stCls + '">' + escHtml(row.st) + '</span></div>'
      + '<div class="hs-ro-val">' + escHtml(hsValueText(row))
      + (hsHasValue(row) && geom.unit ? '<small>' + escHtml(geom.unit) + '</small>' : '') + '</div>'
      + '<div class="hs-ro-meta">' + escHtml(metaTxt) + '</div>';
    readout.hidden = false;
    const rw = readout.offsetWidth || 170;
    let leftPx = x + 12;
    if(leftPx + rw > rect.width - 4) leftPx = x - rw - 12;
    leftPx = Math.max(4, leftPx);
    readout.style.left = (offX + leftPx).toFixed(1) + 'px';
    readout.style.top = (offY + 6).toFixed(1) + 'px';
  }
}
/* 执行查询：条件入模型 → 生成采样 → 渲染 KPI / 曲线 / 明细。
   force=false 时若条件与上次完全一致且已有结果，直接复用：切页返回、重复点选都不重算，
   分页位置与「数据截至」也一并保留。预设计入采样桶，跨桶后自动重算；自定义区间用 from/to 稳定指纹。 */
/* 实时模式（live）：历史数据改查网关后端 GET /api/history（单点位 + 降采样桶），不再生成模拟样本。
   同一时刻只保留最后一次查询的结果，避免连点条件时旧响应覆盖新查询。 */
let hsLiveSeq = 0;
function hsIsLive(){
  return typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive();
}
/* 后端历史项 → 前端行模型（原始行 / 聚合桶共用同形状） */
function hsRowsFromHistory(items){
  return (Array.isArray(items) ? items : []).map(it => {
    const qs = String(it.quality || '').toLowerCase();
    /* 后端聚合桶固定 quality='aggregated'，并带 min_value/max_value/sample_count；
       原始行的这些字段为 null/1。不能把聚合桶当 GOOD 原始采样，否则有效率/极值/越限全失真。 */
    const minV = (it.min_value === null || it.min_value === undefined) ? null : Number(it.min_value);
    const maxV = (it.max_value === null || it.max_value === undefined) ? null : Number(it.max_value);
    const sampleCount = Number(it.sample_count);
    const aggregated = qs === 'aggregated' || minV !== null || maxV !== null;
    /* 后端存在 Quality::Stale（'stale'）；旧值/过期样本不能映射成 GOOD，
       未知质量也统一按 UNCERTAIN 处理，避免计入正常有效率与越限统计 */
    const q = aggregated ? 'AGGREGATED' : (qs === 'good' ? 'GOOD' : (qs === 'bad' ? 'BAD' : 'UNCERTAIN'));
    const rawV = Number(it.value);
    const row = {
      t: new Date(Number(it.timestamp)),
      v: isFinite(rawV) ? rawV : null,
      q: q,
      qr: q === 'BAD' ? '' : (q === 'UNCERTAIN' ? (qs === 'stale' ? 'stale' : (qs || 'unknown')) : ''),
      over: false,
      st: '',
      aggregated: aggregated,
      minV: (minV !== null && isFinite(minV)) ? minV : null,
      maxV: (maxV !== null && isFinite(maxV)) ? maxV : null,
      sampleCount: (isFinite(sampleCount) && sampleCount > 0) ? sampleCount : 1
    };
    row.st = hsStateOf(row, false);
    return row;
  });
}
function hsRowMeta(r){
  if(!r || r.q === 'GOOD') return '';
  if(r.q === 'AGGREGATED'){
    const range = (r.minV !== null && r.maxV !== null) ? '（min ' + r.minV + ' / max ' + r.maxV + '）' : '';
    return '聚合桶 · ' + (r.sampleCount || 1) + ' 个采样' + range;
  }
  const reason = qReason(r.qr) || '';
  return qText(r.q) + (reason ? ' · ' + reason : '');
}
/* 清空结果区并记录空态原因：避免切换测点失败 / 后端报错后残留上一次的 KPI、阈值图例与提示 */
function hsClearResult(msg, retryable){
  hsQuery.rows = []; hsQuery.series = null; hsQuery.limits = [];
  hsQuery.emptyReason = msg || '';
  hsChartGeom = null;
  hsHideHover();
  const kpis = $('#hsKpis'); if(kpis){ kpis.innerHTML = ''; kpis._gwHtml = ''; }
  const chart = $('#hsChart'); if(chart){ chart.innerHTML = ''; chart._gwHtml = ''; }
  const kpiNote = $('#hsKpiNote'); if(kpiNote){ kpiNote.hidden = true; kpiNote.textContent = ''; }
  const limitLegend = $('#hsLimitLegend'); if(limitLegend){ limitLegend.hidden = true; limitLegend.innerHTML = ''; }
  const changeLegend = $('#hsChangeLegend'); if(changeLegend){ changeLegend.hidden = true; changeLegend.textContent = ''; changeLegend.title = ''; }
  const valLeg = $('#hsValLegend'); if(valLeg) valLeg.innerHTML = '<i class="gw-legend-blue"></i>采样值';
  const serLeg = $('#hsSeriesLegend'); if(serLeg) serLeg.innerHTML = '';
  const hint = $('#hsChartHint'); if(hint){ hint.textContent = msg || '—'; hint.title = msg || ''; }
  const th = $('#hsTableHint'); if(th) th.textContent = msg || '';
  /* 失败/空结果不能残留上一次的「数据截至」与可导出的旧标题，避免把失败态误认成有数据 */
  const stamp = $('#hsStamp'); if(stamp) stamp.textContent = '数据截至 —';
  const exportBtn = $('#hsExport'); if(exportBtn){ exportBtn.disabled = true; exportBtn.title = '暂无可导出的历史采样'; }
  const retry = $('#hsRetry'); if(retry) retry.hidden = !(retryable && hsIsLive());
}
function hsLiveQuery(dev, pt, hours, step, custom, from, to){
  const pObj = pointIndexFor(dev).get(pt);
  const pid = pObj && pObj.pid;
  const hint = $('#hsChartHint');
  if(!pid){
    hsLiveSeq++;   /* 取消可能仍在途的旧查询，避免回来后把错误空态覆盖掉 */
    const msg = '该测点没有后端点位 ID，无法查询历史数据';
    hsClearResult(msg);
    hsRenderRowFilters(); hsSetSortUI(); renderHsPage();
    return;
  }
  /* 叠加测点：同一设备下选中的对比测点（需有后端点位 ID），组成多点请求 */
  const pairs = [{name: pt, pid: pid}];
  (hsQuery.compare || []).forEach(n => {
    const o = pointIndexFor(dev).get(n);
    if(o && o.pid && o.pid !== pid && !pairs.some(x => x.pid === o.pid)) pairs.push({name: n, pid: o.pid});
  });
  const multi = pairs.length > 1;
  const seq = ++hsLiveSeq;
  const retryBtn = $('#hsRetry'); if(retryBtn) retryBtn.hidden = true;
  if(hint){ hint.textContent = '正在查询网关历史数据（' + pairs.map(x => x.pid).join(', ') + '）…'; hint.title = ''; }
  const end = custom ? to : Date.now();
  const start = custom ? from : (end - hours * 3600000);
  /* 前端采样间隔单位是分钟，后端 downsample 单位是秒 */
  const downsample = Math.max(60, Math.round(step * 60));
  const baseParams = { start: Math.round(start), end: Math.round(end), limit: 5000, downsample: downsample };
  const req = multi
    ? GwApi.getHistoryMulti(Object.assign({ point_ids: pairs.map(x => x.pid).join(',') }, baseParams))
    : GwApi.getHistory(Object.assign({ point_id: pid }, baseParams));
  req.then(res => {
      if(seq !== hsLiveSeq) return;
      let rows, primaryMeta = res;
      if(multi){
        const list = (res && Array.isArray(res.series)) ? res.series : [];
        const byPid = new Map(list.map(s => [String(s && s.point_id), s || {}]));
        const parsed = pairs.map(p => {
          const sr = byPid.get(String(p.pid)) || {};
          return {name: p.name, pid: p.pid, rows: hsRowsFromHistory(sr.items), meta: sr};
        });
        /* 叠加曲线按所有序列时间戳并集对齐，缺失处补 missing 行仅用于绘图；
           主测点的 KPI / 明细 / 本地导出必须使用真实采样行，不能被对比测点的时间戳污染 */
        const tsSet = new Set();
        parsed.forEach(s => s.rows.forEach(r => { const t = r.t.getTime(); if(isFinite(t)) tsSet.add(t); }));
        const union = Array.from(tsSet).sort((a, b) => a - b);
        const aligned = parsed.map((s, idx) => {
          const m = new Map(s.rows.map(r => [r.t.getTime(), r]));
          const alignedRows = union.map(ts => m.get(ts) || ({
            t: new Date(ts), v: null, q: 'BAD', qr: '', over: false, st: '无数据', missing: true
          }));
          return {name: s.name, color: HS_SERIES_COLORS[idx % HS_SERIES_COLORS.length], rows: alignedRows, meta: s.meta};
        });
        hsQuery.series = aligned;
        rows = parsed[0].rows;
        primaryMeta = parsed[0].meta || {};
      }else{
        hsQuery.series = null;
        rows = hsRowsFromHistory(res && res.items);
      }
      hsQuery.rows = rows;
      hsQuery.limits = hsLimitsOf(dev, pt);
      hsMarkOver(rows, dev, pt, step);
      const srcLabel = multi ? '网关后端历史库 · 叠加 ' + (pairs.length - 1) + ' 点' : '网关后端历史库';
      hsPresent(dev, pt, step, hours, custom, from, to, rows, srcLabel, primaryMeta);
      if(!rows.length){
        const emptyMsg = '查询区间内没有历史采样：网关历史库按 24h 内原始、24h~7d 分钟桶、7d 以上小时桶返回（7 天前需 60 分钟间隔）；也可能是该测点尚未产生数据、已停用，或时间范围超出保留窗口';
        hsQuery.emptyReason = emptyMsg;
        const h = $('#hsChartHint');
        if(h){ h.textContent = emptyMsg; h.title = emptyMsg; }
        const th = $('#hsTableHint');
        if(th) th.textContent = emptyMsg;
        const rb = $('#hsRetry'); if(rb) rb.hidden = !hsIsLive();
        renderHsPage();
      }
      hsSyncUrl();
    })
    .catch(err => {
      if(seq !== hsLiveSeq) return;
      hsQuery.rows = []; hsQuery.series = null; hsQuery.limits = [];
      const st = err && err.status;
      const code = err && err.code;
      const cat = err && err.category;
      let why = (err && err.message) || '未知错误';
      if(code === 4000 || st === 400) why = '请求参数不合法（请检查时间范围 / 测点 ID / 降采样间隔）';
      else if((err && err.isAuthError) || st === 401 || code === 401 || code === 8000) why = '未登录或登录已过期，请重新登录后再试';
      else if(cat === 'device') why = '设备或总线侧异常（' + why + '），请检查现场链路后重试';
      else if(cat === 'server' || code === 9999 || st >= 500) why = '网关内部错误（' + (code || st) + '）：' + why;
      else if(st === 0 || code === 'E_NETWORK') why = '网关不可达，请检查网络连接';
      if(err && err.canRetry === true && cat !== 'device') why += '（可稍后重试）';
      const msg = '查询网关历史数据失败：' + why;
      hsClearResult(msg, true);
      hsRenderRowFilters(); hsSetSortUI(); renderHsPage();
    });
}
/* 渲染查询结果（KPI / 曲线 / 明细 / 图例）：mock 与 live 共用同一套展示口径 */
function hsPresent(dev, pt, step, hours, custom, from, to, rows, sourceLabel, resMeta){
  hsQuery.emptyReason = '';
  const pMeta = pointIndexFor(dev).get(pt) || {};
  const unit = hsUnit(pMeta.unit);
  /* 变化率规则没有固定阈值：单独标记，避免图上没有阈值线被误读成「规则没生效」 */
  const hasChangeRule = alarmRules.some(r => r.dev === dev && r.pt === pt && r.en !== '0' && r.cond === 'change');
  const limitTxt = hsLimitText(hsQuery.limits, unit);
  /* 统计口径：原始 GOOD 行与后端聚合桶都参与数值统计，但聚合桶不能冒充 GOOD：
     value 是桶均值，极值取 min_value/max_value，均值按 sample_count 加权；
     原始质量（GOOD/UNCERTAIN/BAD）已在后端聚合，因此聚合结果不计算"有效率"。 */
  const aggRows = rows.filter(r => r.q === 'AGGREGATED');
  const hasAgg = aggRows.length > 0;
  const dataRows = rows.filter(r => r.q === 'GOOD' || r.q === 'AGGREGATED');
  let sumW = 0, weightN = 0, dataSamples = 0;
  let minV = null, maxV = null;
  dataRows.forEach(r => {
    const n = r.q === 'AGGREGATED' ? Math.max(1, r.sampleCount || 1) : 1;
    dataSamples += n;
    if(r.v !== null && r.v !== undefined && isFinite(r.v)){
      sumW += r.v * n;
      weightN += n;
    }
    const lo = (r.q === 'AGGREGATED' && r.minV !== null) ? r.minV : r.v;
    const hi = (r.q === 'AGGREGATED' && r.maxV !== null) ? r.maxV : r.v;
    if(lo !== null && lo !== undefined && isFinite(lo)) minV = minV === null ? lo : Math.min(minV, lo);
    if(hi !== null && hi !== undefined && isFinite(hi)) maxV = maxV === null ? hi : Math.max(maxV, hi);
  });
  const avgV = weightN ? sumW / weightN : null;
  const vals = dataRows.map(r => r.v).filter(v => v !== null && v !== undefined && isFinite(v));
  /* 越限口径：原始点与聚合桶都按各自 value 判定；BAD/UNCERTAIN 不算越限 */
  const over = dataRows.filter(r => r.over).length;
  const bad = rows.filter(r => r.q === 'BAD').length;
  const unc = rows.filter(r => r.q === 'UNCERTAIN').length;
  const valid = (!hasAgg && rows.length) ? Math.round(dataRows.length / rows.length * 1000) / 10 : null;
  const latest = rows.length ? rows[rows.length - 1] : null;
  const live = hsIsLive();
  const limitFoot = hsQuery.limits.length
    ? '按 ' + limitTxt + (hasChangeRule ? '；另按变化率' : '') + ' 判定'
    : (hasChangeRule ? '按变化率规则判定' : (live ? '实时模式：后端无报警规则，不计算越限' : '该测点未配置报警规则'));
  const kpis = [
    {label:'最新值', icon:'i-activity', value:(latest ? hsValueText(latest) : '—'),
      unit: latest && hsHasValue(latest) ? unit : '',
      foot: latest ? hsShortTime(latest.t) + ' · ' + latest.st + (latest.q === 'AGGREGATED' ? ' · 聚合桶均值(' + (latest.sampleCount || 1) + ' 采样)' : '') : '暂无采样',
      cls: latest && latest.st !== '正常' ? 'warn' : ''},
    {label:'平均值', icon:'i-grid', value:(avgV !== null ? avgV.toFixed(2) : '—'), unit:unit,
      foot:hasAgg ? '按 ' + weightN + ' 个采样加权' : '', cls:''},
    {label:'最大值', icon:'i-columns', value:(maxV !== null ? String(maxV) : '—'), unit:unit,
      foot:hasAgg ? '含聚合桶 min/max' : '', cls:''},
    {label:'最小值', icon:'i-columns', value:(minV !== null ? String(minV) : '—'), unit:unit,
      foot:hasAgg ? '含聚合桶 min/max' : '', cls:''},
    {label:hasAgg ? '越限桶数' : '越限点数', icon:'i-bell', value:String(over), unit:hasAgg ? '桶' : '点',
      foot: hasAgg ? ('聚合桶按均值判定' + (limitFoot ? ' · ' + limitFoot : '')) : limitFoot,
      cls:over ? 'warn' : ''},
    hasAgg
      ? {label:'数据有效率', icon:'i-activity', value:'—', unit:'',
          foot:'聚合 ' + aggRows.length + ' 桶 · ' + dataSamples + ' 采样（原始质量已聚合）', cls:''}
      : {label:'数据有效率', icon:'i-activity', value:(valid === null ? '—' : String(valid)), unit:(valid === null ? '' : '%'),
          foot:`存疑 ${unc} 点 · 失败 ${bad} 点`, cls:(valid === null ? '' : (valid >= 99 ? 'good' : 'warn'))}
  ];
  hsSetHtml($('#hsKpis'), kpis.map(k => `
    <div class="fp-kpi ${k.cls}">
      <div class="k-label"><svg class="icon"><use href="#${k.icon}"/></svg>${k.label}</div>
      <div class="k-value">${escHtml(k.value)}<small>${escHtml(k.unit)}</small></div>
      <div class="k-foot" title="${escHtml(k.foot)}">${escHtml(k.foot)}</div>
    </div>`).join(''));
  const kpiNote = $('#hsKpiNote');
  if(kpiNote){
    kpiNote.hidden = !rows.length;
    const overlayNote = (hsQuery.series && hsQuery.series.length > 1) ? ' 叠加曲线仅作对比，KPI 与明细基于主测点。' : '';
    kpiNote.textContent = rows.length
      ? (hasAgg
        ? '聚合桶口径：均值为桶均值加权，极值取桶 min/max，越限按桶均值；不计算数据有效率。' + overlayNote
        : '统计口径：均值 / 极值 / 越限仅统计 GOOD 点；数据有效率 = GOOD ÷ 总采样。' + overlayNote)
      : '';
  }
  const limitLegend = $('#hsLimitLegend');
  if(limitLegend){
    if(rows.length && (limitTxt || over > 0)){
      limitLegend.hidden = false;
      limitLegend.innerHTML = '<i class="gw-legend-red"></i>'
        + escHtml(limitTxt ? '报警阈值 / 越限点：' + limitTxt : '越限点');
    }else{
      limitLegend.hidden = true;
      limitLegend.innerHTML = '';
    }
  }
  const changeLegend = $('#hsChangeLegend');
  if(changeLegend){
    changeLegend.hidden = !hasChangeRule;
    changeLegend.textContent = hasChangeRule ? '变化率规则另计' : '';
    changeLegend.title = hasChangeRule ? '按相邻采样差值判定，图上不画固定阈值线' : '';
  }
  /* 曲线绘制抽到 hsRedrawChart，尺寸变化时复用 */
  hsRedrawChart();
  /* 变化率规则说明只保留在曲线图例与悬停提示里，标题行不再重复堆叠 */
  $('#hsChartHint').textContent = (deviceMeta[dev] ? deviceMeta[dev].name : dev) + ' · ' + pt + ' · ' + (custom ? hsRangeText() : (HS_HOURS[hours] || hours + ' 小时')) + ' · 间隔 ' + step + ' 分钟'
    + (sourceLabel ? ' · ' + sourceLabel : '');
  $('#hsChartHint').title = hasChangeRule ? '存在启用的变化率规则：按相邻采样差值判定，图上不画阈值线' : '';
  const trunc = (resMeta && resMeta.truncated) ? '（窗口内共 ' + resMeta.total + ' 条，已返回最新部分）' : '';
  $('#hsTableHint').textContent = rows.length ? (sourceLabel + trunc) : '—';
  hsRenderRowFilters();
  hsSetSortUI();
  renderHsPage();
  const exportBtn = $('#hsExport');
  if(exportBtn){
    exportBtn.disabled = !rows.length;
    exportBtn.title = rows.length
      ? ('导出当前查询的全部 ' + rows.length + ' 条采样（不受分页影响）')
      : '暂无可导出的历史采样';
  }
  const retryBtn = $('#hsRetry'); if(retryBtn) retryBtn.hidden = true;
  /* 「数据截至」以最后一个采样时间为准，而不是查询发起时刻：数据滞后时不会被误读为刚采到 */
  const stampEl = $('#hsStamp');
  if(stampEl) stampEl.textContent = '数据截至 ' + (latest ? hsShortTime(latest.t) : '—') + (sourceLabel ? ' · ' + sourceLabel : '');
  return true;
}
function hsRun(force){
  const dev = $('#hsDev').value;
  const pt = $('#hsPoint').value;
  const rangeSel = $('#hsRange').value;
  const custom = rangeSel === 'custom';
  const hours = custom ? (HS_HOURS[hsQuery.hours] ? hsQuery.hours : 6) : Number(rangeSel);
  const step = Number($('#hsStep').value);
  if(!dev || !pt){ return false; }   /* 空配置由 renderHistory 的空态说明，不再反复弹提示 */
  let from = NaN, to = NaN;
  if(custom){
    from = hsParseTimeInput($('#hsFrom').value);
    to = hsParseTimeInput($('#hsTo').value);
    const err = hsValidateCustomRange(from, to, step, hsIsLive());
    if(err){
      hsSetRangeError(err);
      /* 输入框下方已有红字提示；保留上一次有效结果与其说明，避免旧曲线配着「时间范围无效」的错位提示 */
      return false;
    }
  }
  hsSetRangeError('');
  /* 叠加测点：以当前下拉选中项为准（最多 HS_COMPARE_MAX 个，不含主测点） */
  const cmpSel = $('#hsCompare');
  if(cmpSel){
    hsQuery.compare = Array.from(cmpSel.selectedOptions).map(o => o.value)
      .filter(n => n && n !== pt).slice(0, HS_COMPARE_MAX);
  }
  const compare = (hsQuery.compare || []).filter(n => n !== pt);
  /* 指纹除了查询条件，还要带上「影响结果的模型」：该测点当前值 / 单位与生效规则。
     否则在报警配置里改完阈值、或改了点位值 / 单位，切回本页会沿用旧的阈值线与越限结论 */
  const pMeta = pointIndexFor(dev).get(pt) || {};
  const ptVal = pMeta.val;
  const unit = hsUnit(pMeta.unit);
  const ruleSig = alarmRules.filter(r => r.dev === dev && r.pt === pt)
    .map(r => r.id + r.cond + r.hi + r.lo + r.en).join(',');
  const sig = custom
    ? ['custom', dev, pt, from, to, step, ptVal, unit, ruleSig, compare.join(',')].join('|')
    : ['preset', dev, pt, hours, step, ptVal, unit, ruleSig, compare.join(','), Math.floor(Date.now() / (step * 60000))].join('|');
  if(!force && sig === hsRunSig && (hsQuery.rows || []).length) return true;
  hsRunSig = sig;
  hsQuery.dev = dev; hsQuery.pt = pt; hsQuery.step = step;
  if(custom){ hsQuery.mode = 'custom'; hsQuery.from = from; hsQuery.to = to; }
  else { hsQuery.mode = 'preset'; hsQuery.hours = hours; }
  hsQuery.page = 1;   /* 新查询从第 1 页开始 */
  /* 实时模式：改为查询网关后端历史库（异步，结果回来后在回调里渲染） */
  if(hsIsLive()){
    hsLiveQuery(dev, pt, hours, step, custom, from, to);
    return true;
  }
  const rows = hsSamples(dev, pt, hours, step, custom ? {from:from, to:to} : null);
  hsMarkOver(rows, dev, pt, step);
  hsQuery.rows = rows;
  hsQuery.limits = hsLimitsOf(dev, pt);
  if(compare.length){
    const series = [{name: pt, color: HS_SERIES_COLORS[0], rows: rows}];
    compare.forEach((n, i) => {
      const r2 = hsSamples(dev, n, hours, step, custom ? {from:from, to:to} : null);
      hsMarkOver(r2, dev, n, step);
      const m = new Map(r2.map(r => [r.t.getTime(), r]));
      const aligned = rows.map(r => m.get(r.t.getTime()) || ({
        t: r.t, v: null, q: 'BAD', qr: '', over: false, st: '无数据', missing: true
      }));
      series.push({name: n, color: HS_SERIES_COLORS[(i + 1) % HS_SERIES_COLORS.length], rows: aligned});
    });
    hsQuery.series = series;
  }else{
    hsQuery.series = null;
  }
  hsPresent(dev, pt, step, hours, custom, from, to, rows,
    '模拟采样' + (compare.length ? ' · 叠加 +' + compare.length + ' 点' : ''), null);
  hsSyncUrl();
  return true;
}
/* CSV 文案单独抽出：BAD 行数值留空（不是 0 也不是占位符），质量原因列与表内副文本同源 */
function hsCsvText(rows, unit){
  const cell = v => csvSafeCell(v);
  const lines = [['时间','数值','单位','质量戳','状态','质量原因'], ...rows.map(r => {
    const reason = r.q === 'GOOD' ? '' : (r.q === 'AGGREGATED' ? ('聚合桶 ' + (r.sampleCount || 1) + ' 采样') : (qReason(r.qr) || ''));
    return [hsFull(r.t), hsHasValue(r) ? r.v : '', unit, qText(r.q), r.st, reason];
  })];
  return '\uFEFF' + lines.map(r => r.map(cell).join(',')).join('\r\n');
}
/* 本地生成 CSV（离线 mock / 后端导出失败兜底共用） */
function hsExportCsvLocal(rows, ptObj){
  const unit = ptObj ? ptObj.unit : '';
  const csv = hsCsvText(rows, unit);
  const blob = new Blob([csv], {type:'text/csv;charset=utf-8'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  /* 文件名给人看：用设备显示名 + 测点 + 范围文案，并把 Windows 非法字符与空格换成下划线 */
  const safeName = s => String(s).replace(/[\\/:*?"<>|\s]+/g, '_');
  const devName = (deviceMeta[hsQuery.dev] || {}).name || hsQuery.dev;
  a.download = '历史数据_' + safeName(devName) + '_' + safeName(hsQuery.pt) + '_'
    + safeName(hsRangeFileLabel()) + '.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
/* 导出当前查询结果为 CSV：live 优先调用后端 GET /api/history/export（带 Bearer 下载，读取 X-History-* 头）；
   失败时保留本地 CSV 兜底并明确提示；mock 保持纯本地生成 */
function hsExportCsv(){
  const rows = hsQuery.rows;
  if(!rows.length){ toast('暂无历史数据可导出'); return; }
  const ptObj = pointIndexFor(hsQuery.dev).get(hsQuery.pt);
  if(hsIsLive()){
    const pid = ptObj && ptObj.pid;
    if(!pid){ toast('该测点没有后端点位 ID，无法调用后端导出'); return; }
    const custom = hsQuery.mode === 'custom';
    /* 导出区间必须与当前展示结果同源（hsQuery），不能读下拉框里尚未查询的新条件 */
    const end = custom ? hsQuery.to : Date.now();
    const hoursVal = HS_HOURS[hsQuery.hours] ? hsQuery.hours : 6;
    const start = custom ? hsQuery.from : (end - hoursVal * 3600000);
    const downsample = Math.max(60, Math.round((Number(hsQuery.step) || 5) * 60));
    const btn = $('#hsExport');
    if(btn) btn.disabled = true;
    GwApi.exportHistoryCsv({
      point_id: pid, start: Math.round(start), end: Math.round(end), limit: 10000, downsample: downsample
    }).then(res => {
      const blob = res && res.blob ? res.blob : null;
      if(!blob) throw new Error('后端未返回 CSV 内容');
      const hd = (res && res.headers) || {};
      const total = hd['x-history-total'];
      const returned = hd['x-history-returned'];
      const truncated = String(hd['x-history-truncated'] || '').toLowerCase() === 'true';
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const safeName = s => String(s).replace(/[\\/:*?"<>|\s]+/g, '_');
      const devName = (deviceMeta[hsQuery.dev] || {}).name || hsQuery.dev;
      a.download = '历史数据_' + safeName(devName) + '_' + safeName(hsQuery.pt) + '_'
        + safeName(hsRangeFileLabel()) + '.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('已导出 ' + (returned || rows.length) + ' 条历史采样（后端 CSV）'
        + (truncated ? ' · 窗口内共 ' + (total || '?') + ' 条，已截断为最新部分' : ''));
    }).catch(err => {
      hsExportCsvLocal(rows, ptObj);
      toast('后端导出失败（' + ((err && err.message) || '未知错误') + '），已改用当前查询结果本地生成 CSV');
    }).finally(() => { if(btn) btn.disabled = !(hsQuery.rows || []).length; });
    return;
  }
  hsExportCsvLocal(rows, ptObj);
  toast(`已导出 ${rows.length} 条历史采样`);
}

/* ---------- 报警配置 / 历史数据 事件绑定 ---------- */
$('#alNew').addEventListener('click', addAlarmRule);
$('#alSave').addEventListener('click', saveAlarmRule);
$('#alCopy').addEventListener('click', copyAlarmRule);
$('#alDel').addEventListener('click', delAlarmRule);
$('#alReset').addEventListener('click', resetAlarmRules);
$('#alTest').addEventListener('click', testAlarmRule);
$('#alCond').addEventListener('change', syncAlarmCond);
$('#alDev').addEventListener('change', () => {
  const dev = $('#alDev').value;
  const pts = (devicePoints[dev] || []).map(p => p.name);
  const on = alCurrentRule();
  /* 换设备必须重建测点表；走共享函数，避免这里直接写 innerHTML 绕开指纹，
     导致下次渲染以为集合没变而不再刷新 */
  alFillPointSelect(dev, on && pts.includes(on.pt) ? on.pt : (pts[0] || ''));
  alSyncDirty();
});
/* 规则列表：检索 / 级别与状态筛选 / 分页 —— 只重绘列表，不动右侧详情表单里的未保存内容 */
$('#alSearch').addEventListener('input', () => {
  alQ = $('#alSearch').value.trim().toLowerCase(); alPage = 0;
  clearTimeout(alSearchTimer);
  alSearchTimer = setTimeout(() => {
    alSearchTimer = 0;
    renderAlarmList(alarmTrigMap());
    alListScrollTop();
  }, 150);
});
$('#alLvFilter').addEventListener('change', () => {
  alLv = $('#alLvFilter').value; alPage = 0;
  renderAlarmList(alarmTrigMap()); alListScrollTop();
});
$('#alStFilter').addEventListener('change', () => {
  alSt = $('#alStFilter').value; alPage = 0;
  renderAlarmList(alarmTrigMap()); alListScrollTop();
});
$('#alClearFilter').addEventListener('click', clearAlarmFilters);
$('#alPrev').addEventListener('click', () => { alPage = Math.max(0, alPage - 1); renderAlarmList(alarmTrigMap()); alListScrollTop(); });
$('#alNext').addEventListener('click', () => { alPage++; renderAlarmList(alarmTrigMap()); alListScrollTop(); });
/* 批量新建：条件模板 + 测点关键字 + 设备范围 → 预览命中后一次生成 */
$('#alBatchNew').addEventListener('click', openAlarmBatch);
$('#alBCancel').addEventListener('click', closeAlarmBatch);
$('#alBGen').addEventListener('click', generateAlarmBatch);
let alBatchPreviewTimer = 0, alBatchDevTimer = 0;
function scheduleAlarmBatchPreview(){
  clearTimeout(alBatchPreviewTimer);
  alBatchPreviewTimer = setTimeout(() => {
    alBatchPreviewTimer = 0;
    renderAlarmBatchPreview();
  }, 150);
}
function scheduleAlarmBatchDevs(){
  clearTimeout(alBatchDevTimer);
  alBatchDevTimer = setTimeout(() => {
    alBatchDevTimer = 0;
    renderAlarmBatchDevs();
  }, 150);
}
['alBName', 'alBKw', 'alBHi', 'alBLo', 'alBHold'].forEach(id => {
  $('#' + id).addEventListener('input', scheduleAlarmBatchPreview);
});
/* 手动改阈值后若与所选常用条件不一致，把下拉复位为「不套用」 */
['alBHi', 'alBLo', 'alBHold'].forEach(id => {
  $('#' + id).addEventListener('input', syncAlarmBatchPresetState);
});
['alBLevel', 'alBCond', 'alBAction'].forEach(id => {
  $('#' + id).addEventListener('change', () => {
    if(id === 'alBCond') syncAlarmBatchCond();
    syncAlarmBatchPresetState();
    renderAlarmBatchPreview();
  });
});
/* 常用条件模板：只在批量面板内预填条件区（类型 / 级别 / 上下限 / 持续时间 / 动作），不开第二个入口 */
$('#alBPreset').addEventListener('change', () => {
  const v = $('#alBPreset').value;
  if(v) applyAlarmBatchPreset(v);
});
$('#alBDrv').addEventListener('change', renderAlarmBatchDevs);
$('#alBDevSearch').addEventListener('input', scheduleAlarmBatchDevs);
$('#alBDevAll').addEventListener('click', () => { alBatchDevs = Object.keys(deviceMeta); renderAlarmBatchDevs(); });
$('#alBDevNone').addEventListener('click', () => { alBatchDevs = []; renderAlarmBatchDevs(); });
$('#alBDevChips').addEventListener('change', e => {
  const cb = e.target.closest('input[data-bdev]');
  if(!cb) return;
  const id = cb.dataset.bdev, at = alBatchDevs.indexOf(id);
  if(cb.checked && at < 0) alBatchDevs.push(id);
  if(!cb.checked && at >= 0) alBatchDevs.splice(at, 1);
  $('#alBDevCount').textContent = alBatchDevCountText();
  renderAlarmBatchPreview();
});
$('#hsQuery').addEventListener('click', () => {
  clearTimeout(hsCondTimer);
  const ok = hsRun(true);   /* 手动点击是无条件重算，绕过条件指纹缓存 */
  if(ok && hsIsLive()){ toast('正在重新查询网关历史数据…'); return; }
  if(ok && (hsQuery.rows || []).length) toast('已按当前条件重新查询');
});
const hsRetryBtn = $('#hsRetry');
if(hsRetryBtn) hsRetryBtn.addEventListener('click', () => {
  clearTimeout(hsCondTimer);
  const ok = hsRun(true);
  if(ok && hsIsLive()) toast('正在重新查询网关历史数据…');
});
$('#hsCondToggle').addEventListener('click', () => {
  hsCondUserSet = true;
  hsCondCollapsed = !hsCondCollapsed;
  hsSyncCondCollapse();
});
/* 窗口宽窄变化时，未被用户手动覆盖的查询卡跟随 1024 档自动收放 */
if(window.matchMedia){
  const hsCondMq = window.matchMedia('(max-width:1180px)');
  const hsCondMqChange = () => {
    if(hsCondUserSet) return;
    hsCondCollapsed = hsCondMq.matches;
    hsSyncCondCollapse();
  };
  if(hsCondMq.addEventListener) hsCondMq.addEventListener('change', hsCondMqChange);
  else if(hsCondMq.addListener) hsCondMq.addListener(hsCondMqChange);
}
/* 跨页上下文入口：工作台「更多 → 查看测点历史」与报警规则详情「历史」 */
const pointHistoryItem = $('#pointHistoryItem');
if(pointHistoryItem) pointHistoryItem.addEventListener('click', () => {
  const tr = $('#pointRows tr.sel');
  const p = tr && tr.dataset.dev && (devicePoints[tr.dataset.dev] || [])[+tr.dataset.i];
  if(!p){ toast('请先选中一个测点'); return; }
  hsOpenHistoryFor(tr.dataset.dev, p.name);
});
const drawerHistoryBtn = $('#drawerHistory');
if(drawerHistoryBtn) drawerHistoryBtn.addEventListener('click', () => {
  const tr = $('#pointRows tr.sel');
  const p = tr && tr.dataset.dev && (devicePoints[tr.dataset.dev] || [])[+tr.dataset.i];
  if(!p){ toast('请先选中一个测点'); return; }
  hsOpenHistoryFor(tr.dataset.dev, p.name);
});
const alHistoryBtn = $('#alHistory');
if(alHistoryBtn) alHistoryBtn.addEventListener('click', () => {
  const on = alCurrentRule();
  if(!on || !on.dev || !on.pt) return;
  hsOpenHistoryFor(on.dev, on.pt);
});
$('#hsExport').addEventListener('click', hsExportCsv);
$('#hsRowFilter').addEventListener('click', e => {
  const b = e.target.closest('button[data-hs-filter]');
  if(!b) return;
  const next = b.dataset.hsFilter;
  if(hsQuery.filter === next) return;
  hsQuery.filter = next;
  hsQuery.page = 1;
  hsSetRowFilterUI();
  renderHsPage();
  hsScrollToTable();
  hsSyncUrl();
});
$('#hsSort').addEventListener('click', () => {
  hsQuery.sort = hsQuery.sort === 'desc' ? 'asc' : 'desc';
  hsQuery.page = 1;
  hsSetSortUI();
  renderHsPage();
  hsScrollToTable();
  hsSyncUrl();
});
const hsChartWrap = $('.hs-chart-wrap');
if(hsChartWrap){
  hsChartWrap.addEventListener('mousemove', hsChartHover);
  hsChartWrap.addEventListener('mouseleave', hsHideHover);
}
$('#hsPgPrev').addEventListener('click', () => { if(hsQuery.page > 1){ hsQuery.page--; renderHsPage(); hsScrollToTable(); } });
$('#hsPgNext').addEventListener('click', () => {
  const pages = hsPageCount();
  if(hsQuery.page < pages){ hsQuery.page++; renderHsPage(); hsScrollToTable(); }
});
$('#hsPgFirst').addEventListener('click', () => { if(hsQuery.page > 1){ hsQuery.page = 1; renderHsPage(); hsScrollToTable(); } });
$('#hsPgLast').addEventListener('click', () => {
  const pages = hsPageCount();
  if(hsQuery.page < pages){ hsQuery.page = pages; renderHsPage(); hsScrollToTable(); }
});
function hsJumpToPage(){
  const input = $('#hsPgJump');
  if(!input || input.disabled) return;
  const raw = String(input.value || '').trim();
  if(!raw) return;
  const n = Number(raw);
  if(!isFinite(n)){ input.value = ''; return; }
  const pages = hsPageCount();
  const target = Math.max(1, Math.min(pages, Math.floor(n)));
  input.value = '';
  if(target === hsQuery.page) return;
  hsQuery.page = target;
  renderHsPage();
  hsScrollToTable();
}
$('#hsPgGo').addEventListener('click', hsJumpToPage);
$('#hsPgJump').addEventListener('keydown', e => {
  if(e.key === 'Enter'){ e.preventDefault(); hsJumpToPage(); }
});
/* 驱动 / 通道变更：清掉下级条件后按新拓扑重建设备与测点，并重查 */
$('#hsDrv').addEventListener('change', () => { hsQuery.drv = $('#hsDrv').value; hsQuery.ch = ''; renderHistory(); });
$('#hsCh').addEventListener('change', () => { hsQuery.ch = $('#hsCh').value; renderHistory(); });
$('#hsDev').addEventListener('change', () => {
  /* 换设备只改条件：测点下拉与查询统一由 renderHistory 收敛，避免两处各建一次 options */
  hsQuery.dev = $('#hsDev').value;
  hsQuery.pt = '';
  renderHistory();
});
$('#hsPoint').addEventListener('change', () => {
  hsQuery.pt = $('#hsPoint').value;
  hsQuery.compare = (hsQuery.compare || []).filter(n => n !== hsQuery.pt);
  /* 若自定义区间正在编辑且尚未通过校验，换测点时先退回上一次有效区间再查，避免新测点挂着旧测点的结果 */
  hsSyncRangeUI();
  renderHistory();
});
$('#hsCompare').addEventListener('change', () => {
  const sel = $('#hsCompare');
  const picked = sel ? Array.from(sel.selectedOptions).map(o => o.value) : [];
  if(picked.length > HS_COMPARE_MAX){
    toast('最多叠加对比 ' + HS_COMPARE_MAX + ' 个测点');
    Array.from(sel.options).forEach(o => { o.selected = picked.slice(0, HS_COMPARE_MAX).includes(o.value); });
  }
  hsQuery.compare = Array.from(sel ? sel.selectedOptions : []).map(o => o.value).slice(0, HS_COMPARE_MAX);
  hsCompareUiSync();
  hsScheduleQuery();
});
/* 叠加测点多选下拉：点击按钮展开/收起，复选后写回隐藏 select 并触发查询 */
(() => {
  const btn = $('#hsCompareBtn');
  const pop = $('#hsComparePop');
  const ms = $('#hsCompareMs');
  if(!btn || !pop || !ms) return;
  btn.addEventListener('click', () => {
    pop.hidden = !pop.hidden;
    hsCompareUiSync();
  });
  pop.addEventListener('change', e => {
    const cb = e.target.closest('input[type="checkbox"]');
    if(!cb) return;
    const sel = $('#hsCompare');
    if(!sel) return;
    const cur = Array.from(sel.options).filter(o => o.selected).map(o => o.value);
    let next;
    if(cb.checked){
      next = cur.concat(cb.value).filter((v, i, a) => a.indexOf(v) === i);
      if(next.length > HS_COMPARE_MAX){
        cb.checked = false;
        next = cur.slice(0, HS_COMPARE_MAX);
        toast('最多叠加对比 ' + HS_COMPARE_MAX + ' 个测点');
      }
    }else{
      next = cur.filter(v => v !== cb.value);
    }
    Array.from(sel.options).forEach(o => { o.selected = next.includes(o.value); });
    hsCompareUiSync();
    hsQuery.compare = Array.from(sel.selectedOptions).map(o => o.value).slice(0, HS_COMPARE_MAX);
    hsScheduleQuery();
  });
  document.addEventListener('mousedown', e => {
    if(pop.hidden || ms.contains(e.target)) return;
    pop.hidden = true;
    hsCompareUiSync();
  });
  document.addEventListener('keydown', e => {
    if(e.key !== 'Escape' || pop.hidden) return;
    pop.hidden = true;
    hsCompareUiSync();
    btn.focus();
  });
})();
/* 查询范围与采样间隔也是查询条件：change 后稍作防抖再重查——
   连点下拉（方向上键逐项切）时不会每跳一档就重算整条序列与 KPI */
let hsCondTimer = 0;
function hsScheduleQuery(){
  clearTimeout(hsCondTimer);
  hsCondTimer = setTimeout(() => hsRun(true), 150);
}
$('#hsRange').addEventListener('change', () => {
  const v = $('#hsRange').value;
  if(v === 'custom'){
    hsQuery.mode = 'custom';
    hsEnsureCustomRange();
  }else{
    hsQuery.mode = 'preset';
    hsQuery.hours = Number(v);
  }
  hsSyncRangeUI();
  hsScheduleQuery();
});
$('#hsStep').addEventListener('change', hsScheduleQuery);
['#hsFrom', '#hsTo'].forEach(sel => $(sel).addEventListener('change', hsScheduleQuery));

/* 图表宽度随容器变化重绘：避免窗口缩放后 viewBox 等比放大导致字号与线宽失真（与概览一致） */
if(typeof ResizeObserver !== 'undefined'){
  let hsChartW = 0;
  new ResizeObserver(entries => {
    const w = Math.round(entries[0].contentRect.width);
    if(!w || Math.abs(w - hsChartW) < 8) return;
    hsChartW = w;
    if((hsQuery.rows || []).length) hsRedrawChart();
  }).observe($('#hsChart'));
}
if(typeof ResizeObserver !== 'undefined' && $('#hsPager')){
  new ResizeObserver(() => hsSyncPagerSticky()).observe($('#hsPager'));
}
