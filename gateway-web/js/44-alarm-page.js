/* ---------- 功能页：报警配置（渲染与交互） ---------- */
/* 新增走草稿：点「新建规则」只生成草稿，保存后才写入 alarmRules */
const AL_DRAFT = '__draft__';
let alCur = 'ar1';
let alDraft = null;
/* ---------- 告警派生状态：概览页与报警配置页的唯一共用数据源 ---------- */
/* 此前概览页的「未处理告警」KPI 与告警列表读的是一份硬编码静态数组，与报警配置页的
   规则表毫无关系 —— 两页数字永远对不上，规则改了概览也不动。
   现在收口为：规则表 alarmRules 是唯一事实来源，概览页的 KPI 与列表、报警配置页的
   「触发中」标记，全部由下面的派生函数算出，三处必然自洽。
   判定用的采样序列与历史数据页共用同一套生成逻辑（hsSamples），因此同一测点在
   概览页与历史页的越限结论也必然一致。 */
const ALARM_EVAL = {hours:24, step:60};   /* 判定窗口：最近 24 小时，每 60 分钟一点 */
/* 全部规则的当前触发状态：[{r, hits, value, unit}]
   停用规则与目标已删除的规则不产生告警（与 P0-1 的级联口径一致）。
   判据统一走数据层的 alarmHitIndexes()，与历史页 hsMarkOver() 共用同一套口径。 */
/* 24 小时判定结果缓存：概览每 30 秒刷新一次、报警页每次选中规则都重算，
   40 条规则 × 24 个采样点会被反复计算。指纹含规则内容与采样时间桶 ——
   规则一改（含改名、改阈值、停用）或跨过采样桶就自动失效，同一桶内结果稳定
   （采样本身按桶对齐，同一桶内重复计算的结论必须一致，否则页面会自己跳数字） */
let alarmTrigCache = {sig:'', list:null};
window.invalidateAlarmTrigCache = function(){
  alarmTrigCache = {sig:'', list:null};
};
function alarmTriggerList(){
  /* 实时模式：后端仅提供点位级 alarm_high/alarm_low，无报警规则引擎与触发事件接口；
     不能用前端模拟采样生成假告警，直接返回空列表 */
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()) return [];
  const bucket = Math.floor(Date.now() / (ALARM_EVAL.step * 60000));
  const sig = bucket + '|' + alarmRules.map(r =>
    [r.id, r.dev, r.pt, r.cond, r.hi, r.lo, r.hold, r.action, r.en,
      deviceMeta[r.dev] && deviceMeta[r.dev].offline ? '1' : '0'].join(',')).join(';');
  if(alarmTrigCache.sig === sig) return alarmTrigCache.list;
  const out = [];
  alarmRules.forEach(r => {
    if(r.en === '0') return;
    if(!alarmRuleAlive(r)) return;
    if(r.cond === 'offline'){
      if(deviceMeta[r.dev] && deviceMeta[r.dev].offline === true)
        out.push({r:r, hits:1, value:'离线', unit:''});
      return;
    }
    const ptObj = pointIndexFor(r.dev).get(r.pt);
    const unit = ptObj ? ptObj.unit : '';
    const rows = hsSamples(r.dev, r.pt, ALARM_EVAL.hours, ALARM_EVAL.step);
    const hitIdx = alarmHitIndexes(r, rows, ALARM_EVAL.step);
    if(!hitIdx.length) return;
    const last = rows[hitIdx[hitIdx.length - 1]];
    out.push({r:r, hits:hitIdx.length, value: last ? last.v : null, unit:unit});
  });
  alarmTrigCache = {sig:sig, list:out};
  return out;
}

/* ---------- 报警事件：让「记录日志 / 界面告警」真正生效 ----------
   规则判定（alarmTriggerList）是幂等派生，每次渲染都会重算，所以事件必须由状态机去重：
   规则从「未触发」进入「触发中」发一次 raise，从「触发中」回到正常发一次 clear，
   持续触发期间渲染多少次都不重复，避免同一规则把日志刷满。
   动作语义：
     log    —— 只写消息日志的「报警」类别；
     log+ui —— 写日志 + 界面告警（toast 提醒，概览「当前告警」也只展示这类规则）。 */
const alarmEventState = {};   /* ruleId → true 表示上一轮判定为触发中 */
function alarmCondText(r){
  const pt = pointIndexFor(r.dev).get(r.pt);
  const u = pt && pt.unit ? ' ' + pt.unit : '';
  if(r.cond === 'gt') return '> ' + r.hi + u;
  if(r.cond === 'lt') return '< ' + r.lo + u;
  if(r.cond === 'out') return '[' + r.lo + ', ' + r.hi + ']' + u;
  if(r.cond === 'change') return '> ' + r.hi + ' %/min';
  return '离线';
}
function alarmEmit(r, hit, raise){
  const valText = hit && hit.value != null && hit.value !== '' ? (hit.value + (hit.unit ? ' ' + hit.unit : '')) : '—';
  const offline = r.cond === 'offline';
  const ptTxt = offline ? '' : (' · ' + (r.pt || '—'));
  const msg = raise
    ? '报警触发：' + r.name + ptTxt + (offline ? ' · 设备离线' : ' ' + valText + ' ' + alarmCondText(r))
    : '报警恢复：' + r.name + ptTxt + (offline ? ' · 设备恢复在线' : ' 已回到正常范围');
  /* 记录日志：两种动作都写，归到日志面板的「报警」页签 */
  if(typeof logPush === 'function'){
    const d = new Date();
    const p2 = n => String(n).padStart(2, '0');
    logPush({
      t: p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0'),
      lv: raise ? (r.level === 'error' ? 'error' : (r.level === 'warn' ? 'warn' : 'info')) : 'info',
      dir:'tx', src:'sys', dev:r.dev, pt:r.pt, msg:msg, frame:'', cats:['alarm']
    });
  }
  /* 界面告警：只有动作含「界面告警」才弹提醒，「只记录日志」的规则不打扰界面 */
  if(r.action === 'log+ui' && raise && typeof toast === 'function'){
    toast('界面告警：' + r.name + '（' + (ALARM_LEVELS[r.level] || r.level) + '）');
  }
}
/* 按当前判定结果补发事件：只在状态翻转时写，重复渲染无副作用。
   返回本次新增事件数，供定时任务判断是否需要刷新概览 / 报警列表 */
function alarmSyncEvents(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()) return 0;
  const trig = alarmTriggerList();
  const nowOn = {};
  let emitted = 0;
  trig.forEach(t => { nowOn[t.r.id] = t; });
  Object.keys(nowOn).forEach(id => {
    if(alarmEventState[id]) return;
    alarmEventState[id] = true;
    alarmEmit(nowOn[id].r, nowOn[id], true);
    emitted++;
  });
  Object.keys(alarmEventState).forEach(id => {
    if(nowOn[id] || !alarmEventState[id]) return;
    alarmEventState[id] = false;
    const r = alarmRules.find(x => x.id === id);
    /* 规则被删除时静默清状态，不再为一条已不存在的规则补发恢复 */
    if(r){ alarmEmit(r, null, false); emitted++; }
  });
  return emitted;
}

function alarmDevOptions(sel, includeEmpty){
  const opts = Object.keys(deviceMeta).filter(k => includeEmpty || (devicePoints[k] || []).length).map(k =>
    `<option value="${escHtml(k)}"${k === sel ? ' selected' : ''}>${escHtml(deviceMeta[k].name)}</option>`).join('');
  /* 规则指向的设备已被删除：补一个失效项并选中它，
     否则下拉会静默落到别的设备上，保存后规则就被悄悄改指了 */
  if(sel && !deviceMeta[sel]) return `<option value="${escHtml(sel)}" selected>${escHtml(sel)}（已删除）</option>` + opts;
  return opts;
}
/* 测点下拉：随设备联动，显示名取自 devicePoints */
function alarmPointOptions(devId, sel){
  const list = devicePoints[devId] || [];
  const placeholder = '<option value="">请选择测点</option>';
  const opts = list.map(p =>
    `<option value="${escHtml(p.name)}"${p.name === sel ? ' selected' : ''}>${escHtml(p.name)}</option>`).join('');
  /* 规则指向的测点已被删除：补一个失效项并选中它，
     否则下拉会静默落到列表里的第一个测点，保存后规则就被悄悄改指了别的测点 */
  if(sel && !list.some(p => p.name === sel))
    return `<option value="${escHtml(sel)}" selected>${escHtml(sel)}（已删除）</option>` + placeholder + opts;
  return (sel ? '' : placeholder) + opts;
}
/* 当前编辑对象：草稿优先，其次已保存规则 */
function alCurrentRule(){
  if(alCur === AL_DRAFT) return alDraft;
  return alarmRules.find(r => r.id === alCur) || null;
}
const ALARM_FIELDS = ['alName','alLevel','alDev','alPoint','alCond','alHi','alLo','alHold','alAction','alEnabled'];
/* 表单当前值：字段顺序与规则对象一致，用于切换前判断是否有未保存修改 */
function alarmFormValues(){
  const cond = $('#alCond').value;
  return {
    name: $('#alName').value.trim(), level: $('#alLevel').value,
    dev: $('#alDev').value, pt: cond === 'offline' ? '' : $('#alPoint').value,
    cond: cond,
    hi: $('#alHi').value.trim(), lo: $('#alLo').value.trim(), hold: $('#alHold').value.trim(),
    action: $('#alAction').value, en: $('#alEnabled').value
  };
}
function alarmDirty(){
  /* live 模式已切换为「阈值告警」视图（DOM 不同），不再走离线的规则草稿脏检查 */
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()) return false;
  const r = alCurrentRule();
  if(!r) return false;
  const f = alarmFormValues();
  return Object.keys(f).some(k => String(f[k] ?? '') !== String(r[k] ?? ''));
}
/* 离开报警配置页前的未保存确认：切页后 renderAlarm 会从模型回填，未保存的表单会丢 */
function alarmLeaveGuard(){
  if(!alarmDirty()) return true;
  return confirm('当前报警规则有未保存的修改，离开后将丢失。确定继续？');
}
/* 选中一条规则：鼠标点击与键盘 Enter / Space 共用；切换前提示未保存修改 */
function alSelect(id){
  /* 批量新建态下点左栏规则：先退出批量面板，再走正常选中逻辑，避免面板与标题错位 */
  if(alBatchOpen) closeAlarmBatch();
  if(id === alCur) return;
  const dropped = alarmDirty();
  /* 有未保存修改先确认，和北向切换目标同一口径；取消时保持当前规则与输入不动 */
  if(dropped && !confirm('当前规则有未保存的修改，切换后将丢失。是否继续？')) return;
  const keepFocus = !!(document.activeElement && document.activeElement.closest('#alList'));
  alCur = id;
  clearAlarmError();
  renderAlarm();
  if(dropped) toast('已放弃未保存的修改');
  if(keepFocus){
    const el = $('#alList [data-ar="' + id + '"]');
    if(el) el.focus();
  }
}
/* 规则说明拆成三段：判定条件 / 触发动作 / 24 小时结果。
   原来合成一整行 10.5px 长句，末尾的「触发 N 次」最有用却最不显眼 */
function alDetailParts(r){
  const pt = pointIndexFor(r.dev).get(r.pt);
  const unit = pt ? pt.unit : '';
  let cond = '';
  if(r.cond === 'gt')       cond = `数值高于 ${r.hi} ${unit}`;
  else if(r.cond === 'lt')  cond = `数值低于 ${r.lo} ${unit}`;
  else if(r.cond === 'out') cond = `数值超出 ${r.lo} ~ ${r.hi} ${unit}`;
  else if(r.cond === 'change') cond = `变化率超过 ${r.hi} %/min（按 ${ALARM_EVAL.hours} 小时、每 ${ALARM_EVAL.step} 分钟采样折算）`;
  else                      cond = '设备离线';
  const hold = (r.cond !== 'offline' && Number(r.hold) > 0) ? `，持续 ${r.hold} 秒` : '';
  return {cond: cond + hold, action: ALARM_ACTIONS[r.action] || r.action};
}
/* 未保存状态可视化：当前规则打黄点、无改动时置灰「保存规则」。
   之前只有切走时弹 confirm 才发现有未保存内容；草稿本身就没落库，
   即使一个字没改也允许保存，所以可用态是「有改动 或 是草稿」 */
function alSyncDirty(){
  const isDraft = alCur === AL_DRAFT;
  const dirty = alarmDirty();
  const el = document.querySelector('#alList .fp-nav-item.on');
  if(el){
    el.classList.toggle('dirty', dirty);
    /* 圆点表达「改了还没存」，草稿另有自己的「草稿」标签，不重复提示 */
    const base = el.getAttribute('data-tt') || '';
    el.title = dirty ? (base ? base + ' · ' : '') + '未保存修改' : base;
  }
  const save = $('#alSave');
  if(save) save.disabled = !(dirty || isDraft);
  /* 页头提示改成保存状态：左卡头已经在报「N 条规则 · 启用 M · 触发中 K」，
     这里再写一遍规则条数属于重复信息 */
  const hint = $('#alHint');
  if(hint) hint.textContent = isDraft ? '有 1 条未保存的新规则' : (dirty ? '当前规则有未保存修改' : '已全部保存');
}
/* 设备 / 测点下拉：只在「可选集合」变化时重建 options，集合不变就只改选中值。
   否则每切换一条规则都会重写两个下拉，展开中的下拉会闪断、焦点与滚动位置一起丢
   （与历史页筛选下拉同一处理） */
let alDevSig = '', alPtSig = '';
function alFillDevSelect(sel, includeEmpty){
  const keys = Object.keys(deviceMeta).filter(k => includeEmpty || (devicePoints[k] || []).length);
  const sig = (includeEmpty ? 'all' : 'pt') + '|' + keys.join(',') + '|' + (deviceMeta[sel] ? '' : 'x:' + sel);
  if(sig !== alDevSig){
    $('#alDev').innerHTML = alarmDevOptions(sel, includeEmpty);
    alDevSig = sig;
  }
  $('#alDev').value = sel || '';
}
function alFillPointSelect(dev, sel){
  const names = (devicePoints[dev] || []).map(p => p.name);
  const sig = dev + '|' + names.join('|') + '|' + (names.indexOf(sel) < 0 ? 'x:' + sel : '');
  if(sig !== alPtSig){
    $('#alPoint').innerHTML = alarmPointOptions(dev, sel);
    alPtSig = sig;
  }
  $('#alPoint').value = sel || '';
}
/* 是否上送只看北向配置（判定点唯一：42-forward.js 的 fwAlarmRoute），动作只管本地记日志 / 界面告警。
   这里把判定结果翻成一句人话就地展示，不拦保存 —— 允许先配规则、稍后再补北向。
   停用 / 无启用目标 / 无报警事件规则 / 级别未覆盖 分别给出原因，避免「配了以为会发」。 */
function alFwNoteText(){
  const lv = $('#alLevel').value;
  if($('#alEnabled').value === '0') return '上送：不会 —— 规则已停用，不产生事件';
  const rule = alCurrentRule();
  /* 判定带上当前规则的设备 / 测点：报警事件规则可以只覆盖部分测点 */
  const r = fwAlarmRoute(lv, rule && rule.dev, rule && rule.pt);
  if(r.ok){
    return '上送：会 —— 目标 ' + r.names.join('、') + ' · ' + (ALARM_LEVELS[lv] || lv)
      + (r.clear ? ' · 含恢复事件' : ' · 只发触发事件');
  }
  if(!r.hasTarget) return '上送：不会 —— 北向配置里没有启用的上送目标';
  if(!r.hasRule) return '上送：不会 —— 启用的目标里没有「报警事件」上送规则，请到北向配置的上送规则里新增一条';
  if(!r.hasScope){
    return '上送：不会 —— 「报警事件」上送规则的设备/测点范围没有覆盖「'
      + ((rule && rule.pt) || (rule && rule.cond === 'offline' ? '该设备' : '该测点')) + '」';
  }
  return '上送：不会 —— 「报警事件」上送规则的级别过滤未包含「' + (ALARM_LEVELS[lv] || lv) + '」';
}
function syncAlFwNote(){
  const el = $('#alFwNote'), txtEl = $('#alFwNoteText'), go = $('#alFwGo');
  if(!el) return;
  if(!alCurrentRule()){
    el.style.display = 'none';
    if(txtEl) txtEl.textContent = '';
    return;
  }
  const txt = alFwNoteText();
  if(txtEl) txtEl.textContent = txt;
  el.style.display = '';
  /* 「会」用绿色底，「不会」转琥珀色并露出「去配置」按钮，正常状态不抢注意力 */
  const bad = txt.indexOf('不会') >= 0;
  el.classList.toggle('warn', bad);
  if(go) go.hidden = !bad;
}
/* 从详情直接跳到北向的上送规则页，省掉「先找页签再找目标」的来回 */
const alFwGoEl = $('#alFwGo');
if(alFwGoEl) alFwGoEl.addEventListener('click', () => {
  const rule = alCurrentRule();
  /* 切页可能因未保存修改被取消：切成功后再带上上下文定位上送规则 */
  if(switchPage('forward') === false) return;
  if(rule && typeof fwOpenAlarmRuleContext === 'function'){
    fwOpenAlarmRuleContext({name:rule.name, level:rule.level, dev:rule.dev, pt:rule.pt, cond:rule.cond});
  }else{
    switchFwTab('rules');
  }
});
/* 表单任意改动 → 立刻更新黄点与保存按钮，不用等切走才发现 */
const alFormEl = document.querySelector('.fp[data-fp="alarm"] .fp-form');
if(alFormEl){
  ['input', 'change'].forEach(t => alFormEl.addEventListener(t, () => { alSyncDirty(); syncAlarmCond(); syncAlFwNote(); }));
}
/* 从概览等处跳转：选中指定规则并进入报警配置页（规则已不存在时保持当前选中）。
   opts.status 可同时清空搜索 / 级别并把状态筛选切到指定值（例如概览「查看全部」用 trig）。 */
function alarmJumpTo(id, opts){
  if(id !== alCur && alarmDirty() && !confirm('当前规则有未保存的修改，跳转后将丢失。确定继续？')) return false;
  if(alarmRules.some(r => r.id === id)) alCur = id;
  if(opts && opts.status !== undefined){
    alQ = ''; alLv = ''; alSt = opts.status; alPage = 0;
    const q = $('#alSearch'); if(q) q.value = '';
    const lv = $('#alLvFilter'); if(lv) lv.value = '';
    const st = $('#alStFilter'); if(st) st.value = alSt;
  }
  switchPage('alarm');
  if(curPage !== 'alarm') return false;
  /* 焦点交给选中的规则：键盘用户不会停在已经隐藏的概览项上 */
  const row = $$('#alList [data-ar]').find(r => r.dataset.ar === alCur);
  if(row){ row.focus({preventScroll:true}); row.scrollIntoView({block:'nearest'}); }
  return true;
}
/* ---------- 规则列表：检索 / 筛选 / 分页 ---------- */
/* 规则可能上百条，左栏只靠滚动找不到：搜索命中规则名、设备名、测点名与条件文案，
   级别 / 状态筛选与上送规则表的交互保持一致 */
let alQ = '', alLv = '', alSt = '', alPage = 0;
let alSearchTimer = 0;
let alBatchOpen = false;
/* 上一次批量新建用的条件与设备范围：再次打开面板时沿用，避免每次都从头选一遍 */
let alBatchLast = null;
const AL_PAGE = 20;
function alItems(){
  const items = [];
  if(alDraft) items.push({id:AL_DRAFT, draft:true, r:alDraft});
  alarmRules.forEach(r => items.push({id:r.id, draft:false, r:r}));
  return items;
}
function alarmTrigMap(){
  const m = {};
  alarmTriggerList().forEach(t => { m[t.r.id] = t; });
  return m;
}
function syncAlarmCount(trigIds){
  const enabled = alarmRules.filter(r => r.en !== '0').length;
  $('#alCount').textContent = alarmRules.length + ' 条规则 · 启用 ' + enabled + ' · 触发中 ' + Object.keys(trigIds).length;
}
function alListScrollTop(){
  const el = $('#alList');
  if(el) el.scrollTop = 0;
}
function clearAlarmFilters(){
  clearTimeout(alSearchTimer);
  alQ = ''; alLv = ''; alSt = ''; alPage = 0;
  $('#alSearch').value = '';
  $('#alLvFilter').value = '';
  $('#alStFilter').value = '';
  renderAlarmList(alarmTrigMap());
  alListScrollTop();
}
/* 列表行内启停：当前规则有未保存修改时不直接改模型，避免列表和详情打架 */
function toggleAlarmEnabled(id){
  const r = alarmRules.find(x => x.id === id);
  if(!r) return;
  if(r.en === '0' && !alarmRuleAlive(r)){
    toast('目标已删除的规则不能直接启用，请先修复监控对象');
    return;
  }
  const cur = alCurrentRule();
  const isCur = !!cur && cur.id === id;
  if(isCur && alarmDirty()){
    toast('当前规则有未保存的修改，请先保存或取消后再快速启停');
    return;
  }
  r.en = r.en === '0' ? '1' : '0';
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  const trig = alarmTrigMap();
  if(isCur){
    renderAlarm();
  }else{
    renderAlarmList(trig, false);
    syncAlarmCount(trig);
    alSyncDirty();
  }
  toast(`报警规则「${r.name}」已${r.en === '0' ? '停用' : '启用'}`);
}
/* 单条规则会不会上送：与详情提示同一判定（fwAlarmRoute），列表只取布尔结论 */
function alRuleSendOk(r){
  return !!r && r.en !== '0' && fwAlarmRoute(r.level, r.dev, r.pt).ok;
}
function alItemHit(it, trigIds){
  const r = it.r;
  if(alLv && r.level !== alLv) return false;
  if(alSt){
    const alive = alarmRuleAlive(r);
    if(alSt === 'on' && (r.en === '0' || !alive)) return false;
    if(alSt === 'off' && r.en !== '0') return false;
    if(alSt === 'trig' && !trigIds[r.id]) return false;
    if(alSt === 'dead' && alive) return false;
    if(alSt === 'send' && !alRuleSendOk(r)) return false;
    if(alSt === 'nosend' && alRuleSendOk(r)) return false;
  }
  if(!alQ) return true;
  return [r.name, r.pt, (deviceMeta[r.dev] && deviceMeta[r.dev].name) || r.dev, alarmRuleText(r)]
    .join(' ').toLowerCase().indexOf(alQ) >= 0;
}
/* focus=true：选中项变化（新建 / 从概览跳转）时翻到它所在页；手动翻页与筛选不动页码 */
function renderAlarmList(trigIds, focus){
  const list = $('#alList');
  if(!list) return;
  const items = alItems();
  const shown = items.filter(it => alItemHit(it, trigIds));
  const pages = Math.max(1, Math.ceil(shown.length / AL_PAGE));
  if(focus){
    const pos = shown.findIndex(it => it.id === alCur);
    if(pos >= 0) alPage = Math.floor(pos / AL_PAGE);
  }
  alPage = Math.max(0, Math.min(alPage, pages - 1));
  const page = shown.slice(alPage * AL_PAGE, (alPage + 1) * AL_PAGE);
  /* 筛选后当前规则可能已不在结果里，但详情不能跟着消失：明确提示并提供清除入口 */
  const curItem = items.find(it => it.id === alCur);
  const curHidden = !!curItem && !shown.some(it => it.id === alCur);
  const note = $('#alFilterNote');
  if(note){
    note.hidden = !curHidden;
    if(curHidden) $('#alFilterNoteText').textContent = '当前规则「' + curItem.r.name + '」不在筛选结果中，右侧仍可继续编辑。';
  }
  /* 列表最多显示「级别 + 1 个状态」：320px 宽下多个标签必然换行挤压，其余状态收进 title */
  list.innerHTML = page.length ? page.map(it => {
    const alive = alarmRuleAlive(it.r);
    const states = [];
    if(!alive) states.push('目标已删除');
    if(trigIds[it.r.id]) states.push('触发中');
    if(it.draft) states.push('草稿');
    if(it.r.en === '0') states.push('停用');
    /* 停用 / 无目标 / 无规则 / 级别未覆盖 都归到「不上送」，列表无需点进详情就能发现 */
    if(!alRuleSendOk(it.r)) states.push('不上送');
    const top = states[0] || '';
    /* 只有「触发中」上橙底、「停用」退灰；草稿与目标已删除用中性标签，
       级别已改成纯文字着色，两个红标签不再撞在一起 */
    const stateCls = (top === '触发中' || top === '不上送') ? 'w' : (top === '停用' ? 'en-off' : '');
    const stateTag = top ? `<span class="tag ${stateCls}">${top}</span>` : '';
    const sendOk = alRuleSendOk(it.r);
    const onSw = it.draft ? '' : `<span class="fp-sw al-sw ${it.r.en === '0' ? '' : 'on'}" data-al-on="${escHtml(it.id)}" tabindex="0" role="switch" aria-checked="${it.r.en !== '0'}" aria-label="${it.r.en === '0' ? '启用' : '停用'}报警规则「${escHtml(it.r.name)}」" title="${it.r.en === '0' ? '启用' : '停用'}报警规则"><i></i></span>`;
    return `
    <div class="fp-nav-item ${it.id === alCur ? 'on' : ''}" data-ar="${escHtml(it.id)}" data-tt="${escHtml(states.join(' · '))}" tabindex="0" role="button" aria-pressed="${it.id === alCur}"${states.length > 1 ? ` title="${escHtml(states.join(' · '))}"` : ''}>
      <svg class="icon"><use href="#${it.r.level === 'error' ? 'i-info' : 'i-bell'}"/></svg>
      <span class="al-main">
        <span class="al-name">${escHtml(it.r.name)}</span>
        <span class="al-sub">${escHtml(alarmRuleText(it.r))}${sendOk ? '' : '<i class="al-nosend">· 不上送</i>'}</span>
      </span>
      <span class="al-lv lv-${escHtml(it.r.level)}">${escHtml(ALARM_LEVELS[it.r.level] || it.r.level)}</span>
      ${stateTag}
      <span class="sys-dot"></span>
      ${onSw}
    </div>`; }).join('')
    : '<div class="fp-empty">' + (items.length
        ? '没有匹配的规则，换个关键字或清空筛选试试'
        : '暂无报警规则，点「新建规则」开始配置') + '</div>';
  $('#alPageInfo').textContent = shown.length
    ? `第 ${alPage + 1} / ${pages} 页 · 共 ${shown.length} 条`
    : '0 条';
  $('#alPrev').disabled = alPage <= 0;
  $('#alNext').disabled = alPage >= pages - 1;
}
/* 规则列表用一次事件委托覆盖所有行与启停开关：
   规则多时切筛选 / 翻页不再每行重建四个监听；开关的键盘事件先于行处理。 */
$('#alList').addEventListener('click', e => {
  const sw = e.target.closest('[data-al-on]');
  if(sw){ e.stopPropagation(); toggleAlarmEnabled(sw.dataset.alOn); return; }
  const row = e.target.closest('[data-ar]');
  if(row) alSelect(row.dataset.ar);
});
$('#alList').addEventListener('keydown', e => {
  if(e.key !== 'Enter' && e.key !== ' ') return;
  const sw = e.target.closest('[data-al-on]');
  if(sw){
    e.preventDefault(); e.stopPropagation();
    toggleAlarmEnabled(sw.dataset.alOn);
    return;
  }
  const row = e.target.closest('[data-ar]');
  if(!row) return;
  e.preventDefault();
  alSelect(row.dataset.ar);
});

function renderAlarm(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){ renderAlarmLive(); return; }
  const list = $('#alList');
  if(!list) return;
  const items = alItems();
  if(!alCur || !items.some(i => i.id === alCur)) alCur = items.length ? items[0].id : null;
  /* 与概览页共用的派生状态：同一批规则判定出当前触发情况，两页数字必须一致 */
  const trigIds = alarmTrigMap();
  renderAlarmList(trigIds, true);
  const on = alCurrentRule();
  syncAlarmCount(trigIds);
  if(!on){
    ALARM_FIELDS.forEach(id => { const e = $('#' + id); if(e){ e.value = ''; e.disabled = true; } });
    $('#alTitle').textContent = '规则详情';
    $('#alSelHint').textContent = '—';
    $('#alRuleNote').textContent = '请在左侧选择一条规则，或点「新建规则」新增。';
    $('#alHint').textContent = '暂无报警规则';
    $('#alErr').textContent = '';
    $('#alSave').disabled = true;
    $('#alDel').disabled = true;
    $('#alTest').disabled = true;
    $('#alCopy').disabled = true;
    const alHist = $('#alHistory');
    if(alHist){ alHist.disabled = true; alHist.title = '请先选择一条报警规则'; }
    syncAlFwNote();
    return;
  }
  ALARM_FIELDS.forEach(id => { const e = $('#' + id); if(e) e.disabled = false; });
  $('#alDel').disabled = false;
  $('#alTest').disabled = false;
  $('#alCopy').disabled = alCur === AL_DRAFT;
  const alHistBtn = $('#alHistory');
  if(alHistBtn){
    const targetOk = !!(on && on.dev && on.pt && deviceMeta[on.dev]
      && (devicePoints[on.dev] || []).some(p => p.name === on.pt));
    const canHist = targetOk && alCur !== AL_DRAFT;
    alHistBtn.disabled = !canHist;
    alHistBtn.title = canHist
      ? '查看 ' + ((deviceMeta[on.dev] || {}).name || on.dev) + ' / ' + on.pt + ' 的历史曲线'
      : (alCur === AL_DRAFT ? '保存规则后可查看监控测点的历史'
        : (on && on.cond === 'offline' ? '设备离线规则没有监控测点' : '当前规则没有有效的监控测点'));
  }
  $('#alTitle').textContent = alCur === AL_DRAFT ? '新规则（草稿）' : '规则详情';
  /* 详情头只放「设备 · 测点」：完整规则文案已在左列表与下方说明里，避免头部拥挤 */
  $('#alSelHint').textContent = (deviceMeta[on.dev] ? deviceMeta[on.dev].name : (on.dev || '—')) + (on.pt ? ' · ' + on.pt : '');
  /* 批量新建面板打开时详情被隐藏，标题保持批量语义，避免切页回来标题错位 */
  if(alBatchOpen){
    $('#alTitle').textContent = '批量新建规则';
    $('#alSelHint').textContent = '按条件模板一次生成多条';
  }
  /* 与概览、历史同源的 24 小时判定结果：直接复用上面算好的 trigIds，避免重复采样 */
  const dp = alDetailParts(on);
  let state, warn = false;
  if(alCur === AL_DRAFT){
    state = '草稿保存后参与判定';
  }else if(on.en === '0'){
    state = '已停用，未参与判定'; warn = true;
  }else if(!alarmRuleAlive(on)){
    state = '目标已删除，未参与判定'; warn = true;
  }else{
    const t = trigIds[on.id];
    warn = !!t;
    state = t
      ? '触发 ' + t.hits + ' 次' + (t.value === '离线' ? '（当前离线）'
          : (t.value !== null && t.value !== '' ? ' · 最近越限值 ' + t.value + (t.unit ? ' ' + t.unit : '') : ''))
      : '未触发';
  }
  $('#alRuleNote').innerHTML =
      '<span class="al-note"><b>判定</b>' + escHtml(dp.cond) + '</span>'
    + '<span class="al-note"><b>动作</b>' + escHtml(dp.action) + '</span>'
    + '<span class="al-note' + (warn ? ' warn' : '') + '"><b>24 小时</b>' + escHtml(state) + '</span>';
  $('#alName').value = on.name;
  $('#alLevel').value = on.level;
  alFillDevSelect(on.dev, on.cond === 'offline');
  alFillPointSelect(on.dev, on.pt);
  $('#alCond').value = on.cond;
  $('#alHi').value = on.hi;
  $('#alLo').value = on.lo;
  $('#alHold').value = on.hold;
  $('#alAction').value = on.action;
  $('#alEnabled').value = on.en;
  clearAlarmError();
  syncAlarmCond();
  alSyncDirty();
  syncAlFwNote();
  /* 事件收尾放在渲染末尾：动作含「界面告警」时这里会弹提醒，日志面板同步多一条报警记录 */
  alarmSyncEvents();
}
/* 条件预览：把下拉与阈值翻译成一句人话，配完当场能读出来，不用猜字段含义 */
function alarmCondPreviewText(){
  const c = $('#alCond').value;
  const dev = $('#alDev').value, ptName = $('#alPoint').value;
  const devName = (deviceMeta[dev] || {}).name || dev || '未选设备';
  const p = pointIndexFor(dev).get(ptName) || {};
  const unit = p.unit ? ' ' + p.unit : '';
  const hi = $('#alHi').value.trim(), lo = $('#alLo').value.trim(), hold = $('#alHold').value.trim();
  const holdTxt = (c !== 'offline' && /^\d+$/.test(hold) && Number(hold) > 0) ? ` 持续 ${hold} s` : '';
  let body;
  if(c === 'gt') body = `「${ptName}」 > ${hi}${unit}`;
  else if(c === 'lt') body = `「${ptName}」 < ${lo}${unit}`;
  else if(c === 'out') body = `「${ptName}」 超出 [${lo}, ${hi}]${unit}`;
  else if(c === 'change') body = `「${ptName}」 变化率 > ${hi} %/min`;
  else body = `「${devName}」 离线`;
  return `当 ${body}${holdTxt} → ${ALARM_LEVELS[$('#alLevel').value] || '—'}级`;
}
/* 条件阈值显隐共用：单条规则与批量新建按同一口径隐藏不适用的字段 */
function syncCondFieldSet(c, hiId, loId, holdId){
  const hiUsed = c === 'gt' || c === 'out' || c === 'change';
  const loUsed = c === 'lt' || c === 'out';
  const holdUsed = c !== 'offline';
  const hiEl = $('#' + hiId), loEl = $('#' + loId), holdEl = $('#' + holdId);
  [[hiEl, hiUsed], [loEl, loUsed], [holdEl, holdUsed]].forEach(([el, used]) => {
    if(!el) return;
    el.disabled = !used;
    const fld = el.closest('.fld');
    if(fld) fld.hidden = !used;
  });
  const hiLbl = hiEl && hiEl.closest('.fld') ? hiEl.closest('.fld').querySelector('label') : null;
  const loLbl = loEl && loEl.closest('.fld') ? loEl.closest('.fld').querySelector('label') : null;
  if(hiLbl) hiLbl.textContent = c === 'change' ? '变化率上限 (%/min)' : '上限';
  if(loLbl) loLbl.textContent = '下限';
  /* 变化率阈值的口径提示：按采样间隔折算成 %/min，避免被理解为瞬时斜率 */
  if(hiEl) hiEl.title = c === 'change'
    ? `按最近 ${ALARM_EVAL.hours} 小时、每 ${ALARM_EVAL.step} 分钟采样计算平均变化率（%/min）`
    : '';
}
function syncAlarmBatchCond(){
  const c = $('#alBCond').value;
  syncCondFieldSet(c, 'alBHi', 'alBLo', 'alBHold');
  /* 设备离线是设备级规则：按设备一台一条，测点关键字不参与匹配，整行隐藏 */
  const kwFld = $('#alBKwFld');
  if(kwFld) kwFld.hidden = c === 'offline';
}
/* 选中常用条件：只写条件区五个字段，不碰规则名称前缀 / 测点关键字 / 设备范围；
   写完后同步字段显隐与命中预览，阈值仍由人工在输入框里确认 */
function applyAlarmBatchPreset(key){
  const p = ALARM_BATCH_PRESETS[key];
  if(!p) return;
  $('#alBLevel').value = p.level;
  $('#alBCond').value = p.cond;
  if(p.hi != null) $('#alBHi').value = p.hi;
  if(p.lo != null) $('#alBLo').value = p.lo;
  if(p.hold != null) $('#alBHold').value = p.hold;
  $('#alBAction').value = p.action;
  $('#alBErr').textContent = '';
  syncAlarmBatchCond();
  renderAlarmBatchPreview();
}
/* 手动改过条件字段后，若已与所选模板不一致就把下拉复位为「不套用」，
   避免下拉还显示「温度高限」但阈值其实已经被改成别的值 */
function syncAlarmBatchPresetState(){
  const sel = $('#alBPreset'); if(!sel || !sel.value) return;
  const p = ALARM_BATCH_PRESETS[sel.value];
  const same = !!p && $('#alBLevel').value === p.level && $('#alBCond').value === p.cond
    && (p.hi == null || $('#alBHi').value.trim() === p.hi)
    && (p.lo == null || $('#alBLo').value.trim() === p.lo)
    && (p.hold == null || $('#alBHold').value.trim() === p.hold)
    && $('#alBAction').value === p.action;
  if(!same) sel.value = '';
}
/* 条件类型变化：不适用的阈值字段直接藏起来（不是置灰），并同步标签与预览句 */
function syncAlarmCond(){
  const c = $('#alCond').value;
  /* 设备离线规则不要求设备有测点，设备下拉需要放开到全部设备 */
  alFillDevSelect($('#alDev').value, c === 'offline');
  syncCondFieldSet(c, 'alHi', 'alLo', 'alHold');
  /* 设备离线是设备级规则：隐藏测点，设备字段独占一行 */
  const ptFld = $('#alPoint').closest('.fld');
  if(ptFld) ptFld.hidden = c === 'offline';
  $('#alPoint').disabled = c === 'offline';
  const devFld = $('#alDev').closest('.fld');
  if(devFld){
    devFld.classList.toggle('full', c === 'offline');
    devFld.classList.toggle('span2', c !== 'offline');
  }
  const pv = $('#alCondPreview');
  if(pv) pv.textContent = alarmCondPreviewText();
}
/* 读取表单 → 规则对象；校验失败返回字段级错误（就地提示，不落库） */
function readAlarmForm(){
  const name = $('#alName').value.trim();
  if(!name) return {err:'规则名称不能为空', field:'alName'};
  const dev = $('#alDev').value;
  if(!dev) return {err:'请选择监控设备', field:'alDev'};
  if(!deviceMeta[dev]) return {err:'监控设备已不存在，请重新选择设备', field:'alDev'};
  const cond = $('#alCond').value;
  if(!ALARM_CONDS[cond]) return {err:'请选择条件类型', field:'alCond'};
  const pt = cond === 'offline' ? '' : $('#alPoint').value;
  if(cond !== 'offline'){
    if(!pt) return {err:'请选择监控测点', field:'alPoint'};
    if(!(devicePoints[dev] || []).some(p => p.name === pt))
      return {err:`监控测点「${pt}」已不存在或不属于该设备，请重新选择测点`, field:'alPoint'};
  }
  const hi = $('#alHi').value.trim();
  const lo = $('#alLo').value.trim();
  if((cond === 'gt' || cond === 'out' || cond === 'change') && !/^-?\d+(\.\d+)?$/.test(hi))
    return {err:'上限必须是一个数字', field:'alHi'};
  if((cond === 'lt' || cond === 'out') && !/^-?\d+(\.\d+)?$/.test(lo))
    return {err:'下限必须是一个数字', field:'alLo'};
  if(cond === 'out' && Number(lo) >= Number(hi)) return {err:'下限必须小于上限', field:'alLo'};
  const hold = $('#alHold').value.trim();
  if(!/^\d+$/.test(hold)) return {err:'持续时间必须是非负整数秒', field:'alHold'};
  const level = $('#alLevel').value;
  /* 动作归一后再校验：历史配置里的 log+forward / all 退化成不含上送的等价动作 */
  const action = normAlarmAction($('#alAction').value);
  if(!ALARM_LEVELS[level]) return {err:'请选择告警级别', field:'alLevel'};
  if(!ALARM_ACTIONS[action]) return {err:'请选择触发动作', field:'alAction'};
  return {ok:{
    name: name,
    level: level,
    dev: dev,
    pt: pt,
    cond: cond,
    hi: hi,
    lo: lo,
    hold: hold,
    action: action,
    en: $('#alEnabled').value
  }};
}
/* 校验错误就地显示：全部字段清红 → 只标红出错项并聚焦，避免错误字段在可视区外 */
function showAlarmError(msg, field){
  ALARM_FIELDS.forEach(id => { const e = $('#' + id); if(e) e.classList.remove('bad'); });
  $('#alErr').textContent = msg;
  const el = field ? $('#' + field) : null;
  if(el){
    el.classList.add('bad');
    el.focus();
    if(el.scrollIntoView) el.scrollIntoView({block:'nearest'});
  }
}
function clearAlarmError(){
  ALARM_FIELDS.forEach(id => { const e = $('#' + id); if(e) e.classList.remove('bad'); });
  $('#alErr').textContent = '';
}
/* 保存规则：先校验再落库（草稿保存后才进入 alarmRules） */
function saveAlarmRule(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
    toast('live 模式暂不支持保存报警规则（后端仅提供点位级上下限，无规则 CRUD）');
    return;
  }
  const r = readAlarmForm();
  if(r.err){ showAlarmError(r.err, r.field); return; }
  clearAlarmError();
  if(alCur === AL_DRAFT){
    const id = 'ar' + Date.now().toString(36);
    alarmRules.push({id: id, ...r.ok});
    if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
    alDraft = null;
    alCur = id;
    renderAlarm();
    toast(`报警规则「${r.ok.name}」已新增`);
    return;
  }
  const i = alarmRules.findIndex(x => x.id === alCur);
  if(i < 0){ toast('请先选择一条规则'); return; }
  alarmRules[i] = {...alarmRules[i], ...r.ok};
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  renderAlarm();
  toast(`报警规则「${r.ok.name}」已保存`);
}
/* 「测试规则」：用当前表单值在最近 24 小时模拟序列上试算，不保存、不改模型。
   判定与概览 / 历史共用 alarmHitIndexes，因此结果口径一致。 */
function testAlarmRule(){
  const r = readAlarmForm();
  if(r.err){ showAlarmError(r.err, r.field); return; }
  const rule = r.ok;
  if(rule.cond === 'offline'){
    const off = deviceMeta[rule.dev] && deviceMeta[rule.dev].offline === true;
    toast(off ? '按当前条件：设备当前离线，预计触发 1 次' : '按当前条件：设备当前在线，预计不会触发');
    return;
  }
  const rows = hsSamples(rule.dev, rule.pt, ALARM_EVAL.hours, ALARM_EVAL.step);
  const hitIdx = alarmHitIndexes(rule, rows, ALARM_EVAL.step);
  if(!hitIdx.length){ toast('按当前条件，最近 24 小时预计不会触发'); return; }
  const last = rows[hitIdx[hitIdx.length - 1]];
  const ptObj = pointIndexFor(rule.dev).get(rule.pt);
  const unit = ptObj && ptObj.unit ? ' ' + ptObj.unit : '';
  const val = rule.cond === 'offline' ? '（当前离线）' : (last ? ' ' + last.v + unit : '');
  toast('按当前条件预计触发 ' + hitIdx.length + ' 次' + (last ? ' · 最近 ' + hsHM(last.t) + val : ''));
}
/* 新建规则：只生成草稿，不写数据模型；已有未保存编辑时先确认，避免直接覆盖 */
function addAlarmRule(){
  /* 批量面板与单条草稿互斥：点新建规则先退出批量，避免右侧仍是批量面板 */
  if(alBatchOpen) closeAlarmBatch();
  if(alarmDirty() && !confirm('当前编辑内容尚未保存，新建规则后将丢失。确定继续？')) return;
  const dev = Object.keys(deviceMeta).find(k => (devicePoints[k] || []).length) || '';
  const pt = dev ? ((devicePoints[dev][0] || {}).name || '') : '';
  alDraft = {id:AL_DRAFT, name:'新建报警规则', ...ALARM_DEFAULT, dev:dev, pt:pt};
  alCur = AL_DRAFT;
  clearAlarmError();
  renderAlarm();
  toast('已新建规则草稿，填写后点「保存规则」生效');
}
/* 复制当前表单为新规则草稿：保存规则本身不改动，草稿里改完再保存 */
function copyAlarmRule(){
  const on = alCurrentRule();
  if(!on){ toast('请先选择一条报警规则'); return; }
  if(alCur === AL_DRAFT){ toast('当前是新规则草稿，先保存后再复制'); return; }
  if(alDraft && !confirm('已有一条未保存的新规则草稿，复制将替换它，是否继续？')) return;
  const f = alarmFormValues();
  alDraft = {id:AL_DRAFT, name: f.name ? f.name + '（副本）' : '新建报警规则',
    level:f.level, dev:f.dev, pt:f.pt, cond:f.cond, hi:f.hi, lo:f.lo, hold:f.hold,
    action:f.action, en:f.en};
  alCur = AL_DRAFT;
  clearAlarmError();
  renderAlarm();
  toast('已复制为新规则草稿，检查后点「保存规则」生效');
}
/* 删除规则：草稿直接丢弃，已保存规则确认后删除 */
function delAlarmRule(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
    toast('live 模式暂不支持删除报警规则');
    return;
  }
  if(alCur === AL_DRAFT){
    alDraft = null;
    alCur = alarmRules.length ? alarmRules[0].id : null;
    renderAlarm();
    toast('已放弃未保存的新规则');
    return;
  }
  const on = alCurrentRule();
  if(!on){ toast('请先选择一条规则'); return; }
  if(!confirm(`确定删除报警规则「${on.name}」？`)){ toast('已取消删除'); return; }
  alarmRules = alarmRules.filter(r => r.id !== alCur);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  alCur = alarmRules.length ? alarmRules[0].id : null;
  renderAlarm();
  toast(`报警规则「${on.name}」已删除`);
}
/* 恢复默认规则：确认后整表替换为预置规则 */
function resetAlarmRules(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
    toast('live 模式暂不支持恢复默认报警规则');
    return;
  }
  if(!confirm('恢复默认会覆盖当前全部报警规则，确定继续？')){ toast('已取消恢复'); return; }
  if(alBatchOpen) closeAlarmBatch();
  /* 预置规则只在对应设备 / 测点仍存在时才回填，避免恢复出孤儿规则 */
  alarmRules = ALARM_PRESET.filter(r => deviceMeta[r.dev]
    && (r.cond === 'offline' || (devicePoints[r.dev] || []).some(p => p.name === r.pt))).map(r => ({...r}));
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  alDraft = null;
  alCur = alarmRules.length ? alarmRules[0].id : null;
  renderAlarm();
  toast('已恢复默认报警规则');
}

/* ---------- 批量新建：同一条件模板套到多台设备的同类测点 ---------- */
/* 典型用法：关键字「相电压」+ 全部设备 → 一次生成 10 条同名规则；
   设备勾选为空表示全部设备，与上送规则的设备区口径一致 */
let alBatchDevs = [];
function alarmBatchKws(){
  return ($('#alBKw').value || '').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
}
function alarmBatchPoints(){
  const kws = alarmBatchKws();
  const devs = alBatchDevs.length ? alBatchDevs : Object.keys(deviceMeta);
  const out = [];
  devs.forEach(dev => {
    if(!deviceMeta[dev]) return;
    (devicePoints[dev] || []).forEach(p => {
      if(p.perm === 'w') return;          /* 只写测点采不到值，建了也永远不会触发 */
      const hit = !kws.length || kws.some(k => String(p.name || '').toLowerCase().indexOf(k.toLowerCase()) >= 0);
      if(hit) out.push({dev: dev, pt: p.name});
    });
  });
  return out;
}
function alBatchDevCountText(){
  const total = Object.keys(deviceMeta).length;
  return alBatchDevs.length ? `已选 ${alBatchDevs.length} / ${total} 台` : `全部设备（${total} 台）`;
}
/* 批量目标：阈值类条件按「设备 + 命中测点」逐点生成；设备离线是设备级规则，按选中设备一台一条 */
function alarmBatchTargets(){
  if($('#alBCond').value === 'offline'){
    const devs = alBatchDevs.length ? alBatchDevs : Object.keys(deviceMeta);
    return devs.filter(d => !!deviceMeta[d]).map(d => ({dev:d, pt:''}));
  }
  return alarmBatchPoints();
}
function renderAlarmBatchDevs(){
  const drvs = [];
  Object.keys(deviceMeta).forEach(id => { const d = deviceMeta[id].drv; if(d && drvs.indexOf(d) < 0) drvs.push(d); });
  const sel = $('#alBDrv'), cur = sel.value;
  sel.innerHTML = '<option value="">全部驱动</option>'
    + drvs.map(d => `<option value="${escHtml(d)}">${escHtml(drvNameOf(d))}</option>`).join('');
  sel.value = drvs.indexOf(cur) >= 0 ? cur : '';
  const drv = sel.value, q = ($('#alBDevSearch').value || '').trim().toLowerCase();
  const ids = Object.keys(deviceMeta).filter(id => {
    const m = deviceMeta[id] || {};
    if(drv && m.drv !== drv) return false;
    if(!q) return true;
    return String(m.name || '').toLowerCase().indexOf(q) >= 0 || String(id).toLowerCase().indexOf(q) >= 0;
  });
  $('#alBDevChips').innerHTML = ids.length ? ids.map(id => {
    const on = alBatchDevs.indexOf(id) >= 0;
    return `<label class="fr-pt"><input type="checkbox" data-bdev="${escHtml(id)}"${on ? ' checked' : ''}><span>${escHtml((deviceMeta[id] || {}).name || id)}</span></label>`;
  }).join('') : '<div class="fp-empty">没有匹配的设备</div>';
  $('#alBDevCount').textContent = alBatchDevCountText();
  renderAlarmBatchPreview();
}
function renderAlarmBatchPreview(){
  const offline = $('#alBCond').value === 'offline';
  const pts = alarmBatchTargets();
  const prefix = $('#alBName').value.trim();
  $('#alBPreview').innerHTML = pts.length
    ? `<div class="al-b-sum">命中 <b>${pts.length}</b> ${offline ? '台设备，将生成 ' + pts.length + ' 条设备离线规则' : '个测点，将生成 ' + pts.length + ' 条规则'}`
      + (pts.length > 12 ? '（下面只列前 12 条）' : '') + '</div><ul class="al-b-list">'
      + pts.slice(0, 12).map(x => {
          const devName = (deviceMeta[x.dev] || {}).name || x.dev;
          const label = offline ? devName : (devName + ' · ' + x.pt);
          return `<li>${escHtml(label)}<em>${escHtml(prefix ? prefix + ' · ' + devName : '未填名称前缀')}</em></li>`;
        }).join('') + '</ul>'
    : '<div class="fp-empty">' + (offline ? '没有匹配的设备：放宽设备范围' : '没有匹配的测点：换个测点关键字，或放宽设备范围') + '</div>';
  const gen = $('#alBGen');
  gen.disabled = !pts.length;
  gen.textContent = pts.length ? `生成 ${pts.length} 条规则` : '生成规则';
}
/* 批量条件与单条规则同一套校验口径，错误就地显示在面板底部 */
function readAlarmBatch(){
  const name = $('#alBName').value.trim();
  if(!name) return {err:'请填写规则名称前缀'};
  const level = $('#alBLevel').value;
  if(!ALARM_LEVELS[level]) return {err:'请选择告警级别'};
  const cond = $('#alBCond').value;
  if(!ALARM_CONDS[cond]) return {err:'请选择条件类型'};
  const hi = $('#alBHi').value.trim(), lo = $('#alBLo').value.trim(), hold = $('#alBHold').value.trim();
  if((cond === 'gt' || cond === 'out' || cond === 'change') && !/^-?\d+(\.\d+)?$/.test(hi))
    return {err:'上限必须是一个数字'};
  if((cond === 'lt' || cond === 'out') && !/^-?\d+(\.\d+)?$/.test(lo))
    return {err:'下限必须是一个数字'};
  if(cond === 'out' && Number(lo) >= Number(hi)) return {err:'下限必须小于上限'};
  if(cond !== 'offline' && !/^\d+$/.test(hold)) return {err:'持续时间必须是非负整数秒'};
  const action = normAlarmAction($('#alBAction').value);
  if(!ALARM_ACTIONS[action]) return {err:'请选择触发动作'};
  return {ok:{name:name, level:level, cond:cond, hi:hi, lo:lo, hold:hold, action:action}};
}
function generateAlarmBatch(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
    toast('live 模式暂不支持批量生成报警规则');
    return;
  }
  const r = readAlarmBatch();
  if(r.err){ $('#alBErr').textContent = r.err; return; }
  const pts = alarmBatchTargets();
  if(!pts.length){ $('#alBErr').textContent = r.ok.cond === 'offline' ? '没有匹配的设备，无法生成规则' : '没有匹配的测点，无法生成规则'; return; }
  $('#alBErr').textContent = '';
  /* 记住这次的条件与设备范围，下次打开批量面板直接复用 */
  alBatchLast = {kws: $('#alBKw').value, devs: alBatchDevs.slice(), level: r.ok.level, cond: r.ok.cond,
    hi: r.ok.hi, lo: r.ok.lo, hold: r.ok.hold, action: r.ok.action};
  let added = 0, skipped = 0;
  const stamp = Date.now().toString(36);
  pts.forEach((x, i) => {
    /* 同设备 + 同测点 + 同条件 + 同阈值视为重复，批量点两次不会翻倍 */
    const dup = alarmRules.some(y => y.dev === x.dev && y.pt === x.pt && y.cond === r.ok.cond
      && String(y.hi) === r.ok.hi && String(y.lo) === r.ok.lo);
    if(dup){ skipped++; return; }
    const devName = (deviceMeta[x.dev] || {}).name || x.dev;
    alarmRules.push({id:'ar' + stamp + i, name:r.ok.name + ' · ' + devName, level:r.ok.level,
      dev:x.dev, pt:x.pt, cond:r.ok.cond, hi:r.ok.hi, lo:r.ok.lo, hold:r.ok.hold,
      action:r.ok.action, en:'1'});
    added++;
  });
  if(added) alCur = alarmRules[alarmRules.length - 1].id;
  if(added && typeof cfgMarkDirty === 'function') cfgMarkDirty();
  closeAlarmBatch();
  toast(`已生成 ${added} 条报警规则` + (skipped ? `，跳过 ${skipped} 条重复规则` : ''));
}
function openAlarmBatch(){
  if(alBatchOpen) return;
  if(alarmDirty() && !confirm('当前编辑内容尚未保存，进入批量新建后将丢失。确定继续？')) return;
  alBatchOpen = true;
  alBatchDevs = [];
  $('#alDetail').style.display = 'none';
  $('#alBatch').style.display = '';
  ['alTest', 'alSave', 'alCopy', 'alDel', 'alHistory'].forEach(id => { const e = $('#' + id); if(e) e.style.display = 'none'; });
  $('#alTitle').textContent = '批量新建规则';
  $('#alSelHint').textContent = '按条件模板一次生成多条';
  $('#alBErr').textContent = '';
  /* 沿用上次的关键词、级别、阈值与设备选择（设备已被删除的自动剔除） */
  if(alBatchLast){
    $('#alBKw').value = alBatchLast.kws || '';
    ['alBLevel', 'alBCond', 'alBHi', 'alBLo', 'alBHold', 'alBAction'].forEach((id, i) => {
      const key = ['level', 'cond', 'hi', 'lo', 'hold', 'action'][i];
      const el = $('#' + id);
      if(el && alBatchLast[key] != null) el.value = alBatchLast[key];
    });
    alBatchDevs = (alBatchLast.devs || []).filter(id => deviceMeta[id]);
  }
  /* 回填的是上次手填/选过的具体值，不再对应某个预设模板，下拉复位 */
  if($('#alBPreset')) $('#alBPreset').value = '';
  syncAlarmBatchCond();
  renderAlarmBatchDevs();
  const nameEl = $('#alBName');
  if(nameEl && nameEl.focus) nameEl.focus();
}
function closeAlarmBatch(){
  alBatchOpen = false;
  $('#alBatch').style.display = 'none';
  $('#alDetail').style.display = '';
  ['alTest', 'alSave', 'alCopy', 'alDel', 'alHistory'].forEach(id => { const e = $('#' + id); if(e) e.style.display = ''; });
  alPage = 0;
  renderAlarm();
}

/* ===== P2-A：live 阈值告警视图（后端仅支持点位 alarm_high / alarm_low） =====
   数据来源：GET /api/config（cfg.points 的 alarm_high / alarm_low）+ 前端实时模型（当前值/单位/质量）。
   编辑：PUT /api/points/:id（整行 PointPayload，保留原字段）。批量设置逐条串行提交，失败逐条计数。 */
let alLiveSel = '';
let alLiveFilter = 'all';
let alLiveQuery = '';
const alLiveChecked = new Set();
let alLiveBusy = false;

function alLiveEsc(v){
  if(typeof escHtml === 'function') return escHtml(v == null ? '' : String(v));
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function alLiveFrontOf(pid){
  try{
    const idx = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.pointIndex) ? GwLiveBridge.pointIndex : null;
    const loc = idx && idx.get(pid);
    if(loc){
      const p = (devicePoints[loc.devKey] || [])[loc.i];
      if(p) return { p: p, devKey: loc.devKey };
    }
  }catch(e){}
  let hit = null;
  Object.keys(devicePoints).forEach(d => {
    if(hit) return;
    (devicePoints[d] || []).forEach(p => { if(!hit && p && p.pid === pid) hit = { p: p, devKey: d }; });
  });
  return hit;
}
function alLiveRows(){
  const cfg = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getRemoteConfig) ? GwLiveBridge.getRemoteConfig() : null;
  const pts = (cfg && Array.isArray(cfg.points)) ? cfg.points : [];
  const out = pts.map(raw => {
    const id = String(raw && raw.id || '');
    const front = alLiveFrontOf(id);
    const p = front ? front.p : null;
    const devKey = front ? front.devKey : (raw.device_id || '');
    const devName = raw.device_id
      ? ((deviceMeta[raw.device_id] && deviceMeta[raw.device_id].name) || raw.device_id)
      : ('未绑定 · ' + (raw.bus || '—'));
    const high = (raw.alarm_high === undefined || raw.alarm_high === null || raw.alarm_high === '') ? null : Number(raw.alarm_high);
    const low = (raw.alarm_low === undefined || raw.alarm_low === null || raw.alarm_low === '') ? null : Number(raw.alarm_low);
    const valTxt = p ? String(p.val === undefined ? '—' : p.val) : '—';
    const valNum = (p && p.q !== 'BAD' && valTxt !== '—' && valTxt !== '') ? Number(valTxt) : NaN;
    let trig = '';
    if(isFinite(valNum)){
      if(high !== null && isFinite(high) && valNum > high) trig = 'high';
      else if(low !== null && isFinite(low) && valNum < low) trig = 'low';
    }
    const unit = raw.unit || (p && p.unit && p.unit !== '—' ? p.unit : '');
    return {
      id: id, raw: raw, name: raw.name || id, deviceId: raw.device_id || '', deviceName: devName, devKey: devKey,
      bus: raw.bus || '', address: raw.address || '—', unit: unit, high: high, low: low,
      val: valTxt, valNum: isFinite(valNum) ? valNum : null, q: p ? p.q : '', qr: p ? p.qr : '',
      trig: trig, configured: high !== null || low !== null
    };
  });
  out.sort((a, b) => {
    if(!!a.trig !== !!b.trig) return a.trig ? -1 : 1;
    if(a.configured !== b.configured) return a.configured ? -1 : 1;
    return (a.deviceName + a.name).localeCompare(b.deviceName + b.name, 'zh-CN');
  });
  return out;
}
function alLiveNumParse(v){
  const t = String(v == null ? '' : v).trim();
  if(t === '') return { ok: true, val: null };
  const n = Number(t);
  if(!isFinite(n)) return { ok: false, msg: '必须是数字（可留空表示清除阈值）' };
  return { ok: true, val: n };
}
function alLiveBuildPayload(raw, patch){
  const pick = k => (raw && raw[k] !== undefined ? raw[k] : null);
  return {
    id: String(raw.id), device_id: pick('device_id'), name: pick('name'), bus: String(raw.bus || ''),
    protocol: String(raw.protocol || ''), address: String(raw.address || ''), slave_id: pick('slave_id'),
    address_num: pick('address_num'), data_id: pick('data_id'), function_code: pick('function_code'),
    data_type: pick('data_type'), byte_order: pick('byte_order'), register_count: pick('register_count'),
    interval: Number(raw.interval) >= 1 ? Number(raw.interval) : 1, timeout_ms: pick('timeout_ms'),
    scale: pick('scale'), offset: pick('offset'), formula: pick('formula'), ct_ratio: pick('ct_ratio'),
    pt_ratio: pick('pt_ratio'), deadband: pick('deadband'), on_change: pick('on_change'), unit: pick('unit'),
    alarm_high: Object.prototype.hasOwnProperty.call(patch, 'alarm_high') ? patch.alarm_high : pick('alarm_high'),
    alarm_low: Object.prototype.hasOwnProperty.call(patch, 'alarm_low') ? patch.alarm_low : pick('alarm_low'),
    aggregation: pick('aggregation'), modbus_register: pick('modbus_register'), writable: pick('writable'),
    write_min: pick('write_min'), write_max: pick('write_max'), description: pick('description'),
    enabled: raw.enabled !== false
  };
}
function alLiveRowById(id){
  const cfg = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getRemoteConfig) ? GwLiveBridge.getRemoteConfig() : null;
  const pts = (cfg && Array.isArray(cfg.points)) ? cfg.points : [];
  return pts.find(p => p && String(p.id) === String(id)) || null;
}
function alLiveVisible(rows){
  const q = alLiveQuery.trim().toLowerCase();
  return rows.filter(r => {
    if(alLiveFilter === 'configured' && !r.configured) return false;
    if(alLiveFilter === 'triggered' && !r.trig) return false;
    if(alLiveFilter === 'unconfigured' && r.configured) return false;
    if(!q) return true;
    return (r.name + ' ' + r.id + ' ' + r.deviceName + ' ' + r.bus).toLowerCase().indexOf(q) >= 0;
  });
}
function alLiveRecentAlarms(){
  const evs = (typeof logs !== 'undefined' && logs && Array.isArray(logs.events)) ? logs.events : [];
  return evs.filter(e => e && ((Array.isArray(e.cats) && e.cats.indexOf('alarm') >= 0) || /alarm|报警|越限|阈值|alarm_high|alarm_low/i.test(String(e.msg || ''))))
    .slice(-20).reverse();
}
function alLiveStatusText(r){
  if(!r.configured) return '未配置阈值';
  if(r.q === 'BAD') return '当前质量 BAD，无法判定越限';
  if(r.valNum === null) return '暂无运行值';
  if(r.trig === 'high') return '当前值 ' + r.val + (r.unit ? ' ' + r.unit : '') + ' 超过高限 ' + r.high;
  if(r.trig === 'low') return '当前值 ' + r.val + (r.unit ? ' ' + r.unit : '') + ' 低于低限 ' + r.low;
  return '正常（当前值 ' + r.val + (r.unit ? ' ' + r.unit : '') + '）';
}
function renderAlarmLive(){
  const sec = document.querySelector('.fp[data-fp="alarm"]');
  if(!sec) return;
  const wrap = sec.querySelector('.fp-wrap');
  if(!wrap) return;
  const rows = alLiveRows();
  if(alLiveSel && !rows.some(r => r.id === alLiveSel)) alLiveSel = rows.length ? rows[0].id : '';
  if(!alLiveSel && rows.length) alLiveSel = rows[0].id;
  const sel = rows.find(r => r.id === alLiveSel) || null;
  const vis = alLiveVisible(rows);
  const cfgN = rows.filter(r => r.configured).length;
  const trigN = rows.filter(r => r.trig).length;
  const highN = rows.filter(r => r.high !== null).length;
  const lowN = rows.filter(r => r.low !== null).length;
  const st = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getStatus) ? (GwLiveBridge.getStatus() || {}) : {};
  const todayAlerts = (st && st.today_alerts !== undefined && st.today_alerts !== null) ? st.today_alerts : null;
  const recent = alLiveRecentAlarms();

  const listHtml = vis.length ? vis.map(r => {
    const on = r.id === alLiveSel;
    const chk = alLiveChecked.has(r.id) ? 'checked' : '';
    const trigTag = r.trig === 'high' ? '<span class="tag rw">超上限</span>' : (r.trig === 'low' ? '<span class="tag rw">超下限</span>' : '');
    const thTxt = r.configured
      ? ('高限 ' + (r.high === null ? '—' : r.high) + ' / 低限 ' + (r.low === null ? '—' : r.low))
      : '未配置阈值';
    return `<div class="fp-nav-item ${on ? 'on' : ''}" data-alid="${alLiveEsc(r.id)}" role="button" tabindex="0">
      <input type="checkbox" class="al-live-chk" data-alid="${alLiveEsc(r.id)}" ${chk} title="勾选用于批量设置阈值" style="flex:none;margin:0 2px 0 0" />
      <div style="flex:1;min-width:0">
        <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${alLiveEsc(r.name)} <span class="tag" style="margin-left:4px">${alLiveEsc(r.id)}</span> ${trigTag}</div>
        <div class="hint" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${alLiveEsc(r.deviceName)} · 当前 ${alLiveEsc(r.val)}${r.unit ? ' ' + alLiveEsc(r.unit) : ''} · ${alLiveEsc(thTxt)}</div>
      </div>
    </div>`;
  }).join('') : '<div class="fp-empty">没有匹配的点位</div>';

  const detailHtml = !sel
    ? '<div class="fp-empty">请在左侧选择一个点位配置报警上下限</div>'
    : `
      <div class="fp-fsec">点位信息<span class="tag">PUT /api/points/:id</span></div>
      <div class="fp-frow">
        <div class="fld"><label>点位名称</label><input value="${alLiveEsc(sel.name)}" readonly /></div>
        <div class="fld"><label>点位 ID</label><input value="${alLiveEsc(sel.id)}" readonly /></div>
        <div class="fld"><label>所属设备</label><input value="${alLiveEsc(sel.deviceName)}" readonly /></div>
        <div class="fld"><label>总线 / 地址</label><input value="${alLiveEsc(sel.bus + ' / ' + sel.address)}" readonly /></div>
      </div>
      <div class="fp-frow">
        <div class="fld"><label>当前值</label><input value="${alLiveEsc(sel.val)}${sel.unit ? ' ' + alLiveEsc(sel.unit) : ''}" readonly /></div>
        <div class="fld"><label>质量</label><input value="${alLiveEsc(sel.q || '—')}${sel.qr ? ' · ' + alLiveEsc(sel.qr) : ''}" readonly /></div>
        <div class="fld"><label>当前状态</label><input value="${alLiveEsc(alLiveStatusText(sel))}" readonly /></div>
      </div>
      <div class="fp-sep"></div>
      <div class="fp-fsec">阈值告警（alarm_high / alarm_low）</div>
      <div class="fp-frow">
        <div class="fld"><label>高限 alarm_high（留空 = 不启用高限）</label><input id="alLiveHigh" value="${sel.high === null ? '' : alLiveEsc(sel.high)}" placeholder="如 45" inputmode="decimal" /></div>
        <div class="fld"><label>低限 alarm_low（留空 = 不启用低限）</label><input id="alLiveLow" value="${sel.low === null ? '' : alLiveEsc(sel.low)}" placeholder="如 -10" inputmode="decimal" /></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
        <button class="btn-light pri" id="alLiveSave" type="button" title="保存当前点位的高限/低限（PUT /api/points/:id）">保存阈值</button>
        <button class="btn-light" id="alLiveClear" type="button" title="把当前点位的高限和低限清空">清空阈值</button>
      </div>
      <div class="fp-hint" style="margin-top:8px">高限 / 低限由网关报警引擎按点位判定；保存会整行提交点位配置并热重载，未列出的其它字段原样保留。模板展开点位不支持点位级阈值，因此不在上方列表。</div>`;
  const eventRows = recent.length
    ? recent.map(e => `<tr><td class="mono" style="white-space:nowrap">${alLiveEsc(e.t)}</td><td><span class="lv ${alLiveEsc(e.lv)}">${alLiveEsc(e.lv)}</span></td><td>${alLiveEsc(e.msg)}</td></tr>`).join('')
    : '<tr><td colspan="3"><div class="fp-empty">暂未在日志流中发现报警相关记录（新触发会实时出现在日志面板与这里）</div></td></tr>';

  wrap.innerHTML = `
    <div class="fp-head">
      <div>
        <div class="fp-crumb">网关 / 报警配置</div>
        <h1>阈值告警</h1>
        <div class="fp-sub">实时模式：后端仅支持点位级 alarm_high / alarm_low，本页按点位维护上下限并查看当前越限与今日告警（不提供报警规则 CRUD）。</div>
      </div>
      <div class="fp-actions">
        <span class="fp-stamp">${rows.length} 个直配点位 · 已配阈值 ${cfgN} · 当前越限 ${trigN}</span>
        <button class="btn-light" id="alLiveRefresh" type="button" title="重新读取网关配置与运行值"><svg class="icon"><use href="#i-activity"/></svg>刷新</button>
      </div>
    </div>
    <div class="fp-split s-320">
      <div class="fp-card">
        <div class="fp-card-head"><h3>点位阈值列表</h3><div class="sp"><span class="hint" id="alLiveCount">显示 ${vis.length} / ${rows.length} 个点位</span></div></div>
        <div class="al-rule-bar">
          <input id="alLiveSearch" type="search" placeholder="搜索 名称 / 点位ID / 设备" value="${alLiveEsc(alLiveQuery)}" />
          <select id="alLiveFilter" title="按阈值配置/越限状态筛选">
            <option value="all"${alLiveFilter === 'all' ? ' selected' : ''}>全部点位</option>
            <option value="configured"${alLiveFilter === 'configured' ? ' selected' : ''}>已配阈值</option>
            <option value="triggered"${alLiveFilter === 'triggered' ? ' selected' : ''}>当前越限</option>
            <option value="unconfigured"${alLiveFilter === 'unconfigured' ? ' selected' : ''}>未配阈值</option>
          </select>
        </div>
        <div class="fp-nav" id="alLiveList">${listHtml}</div>
        <div class="fp-hint" style="padding:0 12px 10px">高限 ${highN} 个 · 低限 ${lowN} 个 · 今日告警 ${todayAlerts === null ? '—' : todayAlerts} 次（/api/status）</div>
      </div>
      <div class="fp-card">
        <div class="fp-card-head">
          <h3>阈值详情</h3>
          <div class="sp"><span class="hint">${sel ? alLiveEsc(sel.deviceName + ' · ' + sel.name) : '—'}</span></div>
        </div>
        <div class="fp-form" id="alLiveDetail">${detailHtml}</div>
        <div class="fp-sep"></div>
        <div class="fp-form">
          <div class="fp-fsec">批量设置<span class="tag">对左侧勾选点位</span></div>
          <div class="fp-frow">
            <div class="fld"><label><input type="checkbox" id="alLiveUseHigh" checked style="width:auto;margin-right:6px" />设置高限</label><input id="alLiveBatHigh" placeholder="留空 = 清除高限，填数字 = 设置" inputmode="decimal" /></div>
            <div class="fld"><label><input type="checkbox" id="alLiveUseLow" checked style="width:auto;margin-right:6px" />设置低限</label><input id="alLiveBatLow" placeholder="留空 = 清除低限，填数字 = 设置" inputmode="decimal" /></div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px;align-items:center">
            <button class="btn-light pri" id="alLiveBatApply" type="button" title="对左侧勾选点位逐个提交 PUT /api/points/:id">应用到勾选点位（已选 ${alLiveChecked.size} 个）</button>
            <button class="btn-light" id="alLiveBatClearSel" type="button">清除勾选</button>
          </div>
          <div class="fp-hint" style="margin-top:8px">批量设置逐条提交并热重载；只要勾选了「设置高限/低限」，对应输入框留空即把该阈值清空为 null。单条失败不影响其它点位，完成后汇总成功 / 失败数量。</div>
        </div>
        <div class="fp-sep"></div>
        <div class="fp-form">
          <div class="fp-fsec">最近报警日志<span class="tag">来自实时日志流（含报警关键词/告警级别）</span></div>
          <div class="pt-table-wrap" style="max-height:180px"><table class="pt-table"><thead><tr><th>时间</th><th>级别</th><th>内容</th></tr></thead><tbody>${eventRows}</tbody></table></div>
        </div>
      </div>
    </div>`;
  alLiveBind();
}
function alLiveRerenderList(){
  const rows = alLiveRows();
  const vis = alLiveVisible(rows);
  const box = $('#alLiveList');
  if(!box) return;
  box.innerHTML = vis.length ? vis.map(r => {
    const on = r.id === alLiveSel;
    const chk = alLiveChecked.has(r.id) ? 'checked' : '';
    const trigTag = r.trig === 'high' ? '<span class="tag rw">超上限</span>' : (r.trig === 'low' ? '<span class="tag rw">超下限</span>' : '');
    const thTxt = r.configured
      ? ('高限 ' + (r.high === null ? '—' : r.high) + ' / 低限 ' + (r.low === null ? '—' : r.low))
      : '未配置阈值';
    return `<div class="fp-nav-item ${on ? 'on' : ''}" data-alid="${alLiveEsc(r.id)}" role="button" tabindex="0">
      <input type="checkbox" class="al-live-chk" data-alid="${alLiveEsc(r.id)}" ${chk} title="勾选用于批量设置阈值" style="flex:none;margin:0 2px 0 0" />
      <div style="flex:1;min-width:0">
        <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${alLiveEsc(r.name)} <span class="tag" style="margin-left:4px">${alLiveEsc(r.id)}</span> ${trigTag}</div>
        <div class="hint" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${alLiveEsc(r.deviceName)} · 当前 ${alLiveEsc(r.val)}${r.unit ? ' ' + alLiveEsc(r.unit) : ''} · ${alLiveEsc(thTxt)}</div>
      </div>
    </div>`;
  }).join('') : '<div class="fp-empty">没有匹配的点位</div>';
  const cnt = $('#alLiveCount');
  if(cnt) cnt.textContent = '显示 ' + vis.length + ' / ' + rows.length + ' 个点位';
  const btn = $('#alLiveBatApply');
  if(btn) btn.textContent = '应用到勾选点位（已选 ' + alLiveChecked.size + ' 个）';
}
function alLiveBind(){
  const sec = document.querySelector('.fp[data-fp="alarm"]');
  if(!sec) return;
  const on = (sel, ev, fn) => { const el = sec.querySelector(sel); if(el) el.addEventListener(ev, fn); };
  on('#alLiveRefresh', 'click', async () => {
    if(alLiveBusy) return;
    try{
      if(typeof GwLiveBridge.reloadRemoteCfg === 'function') await GwLiveBridge.reloadRemoteCfg();
      if(typeof GwLiveBridge.refreshStatus === 'function') await GwLiveBridge.refreshStatus();
      renderAlarmLive();
      toast('已刷新点位阈值与运行值');
    }catch(e){ toast('刷新失败：' + ((e && e.message) || '未知错误')); }
  });
  on('#alLiveSearch', 'input', e => { alLiveQuery = e.target.value || ''; alLiveRerenderList(); });
  const fsel = sec.querySelector('#alLiveFilter');
  if(fsel) fsel.addEventListener('change', () => { alLiveFilter = fsel.value || 'all'; alLiveRerenderList(); });
  const list = sec.querySelector('#alLiveList');
  if(list){
    list.addEventListener('click', e => {
      const chk = e.target.closest('.al-live-chk');
      if(chk){
        e.stopPropagation();
        const id = chk.dataset.alid || '';
        if(!id) return;
        if(chk.checked) alLiveChecked.add(id); else alLiveChecked.delete(id);
        const btn = sec.querySelector('#alLiveBatApply');
        if(btn) btn.textContent = '应用到勾选点位（已选 ' + alLiveChecked.size + ' 个）';
        return;
      }
      const item = e.target.closest('[data-alid]');
      if(!item) return;
      const id = item.dataset.alid || '';
      if(id && id !== alLiveSel){ alLiveSel = id; renderAlarmLive(); }
    });
    list.addEventListener('keydown', e => {
      if(e.target.closest('.al-live-chk')) return;
      if(e.key !== 'Enter' && e.key !== ' ') return;
      const item = e.target.closest('[data-alid]');
      if(!item) return;
      e.preventDefault();
      alLiveSel = item.dataset.alid || '';
      renderAlarmLive();
    });
  }
  const saveBtn = sec.querySelector('#alLiveSave');
  if(saveBtn) saveBtn.addEventListener('click', async () => {
    if(alLiveBusy) return;
    const id = alLiveSel;
    const raw = alLiveRowById(id);
    if(!raw){ toast('点位不存在，请点刷新'); return; }
    const hi = alLiveNumParse((sec.querySelector('#alLiveHigh') || {}).value);
    const lo = alLiveNumParse((sec.querySelector('#alLiveLow') || {}).value);
    if(!hi.ok || !lo.ok){ toast('阈值必须是数字（留空表示不启用）'); return; }
    if(hi.val !== null && lo.val !== null && hi.val <= lo.val){ toast('高限必须大于低限'); return; }
    alLiveBusy = true; saveBtn.disabled = true; saveBtn.textContent = '保存中…';
    try{
      await GwApi.updatePoint(id, alLiveBuildPayload(raw, { alarm_high: hi.val, alarm_low: lo.val }));
      if(typeof GwLiveBridge.reloadRemoteCfg === 'function') await GwLiveBridge.reloadRemoteCfg();
      toast('已保存「' + (raw.name || id) + '」阈值：高限 ' + (hi.val === null ? '未启用' : hi.val) + ' / 低限 ' + (lo.val === null ? '未启用' : lo.val));
      renderAlarmLive();
    }catch(err){
      toast('保存阈值失败：' + ((err && err.message) || '未知错误'));
      saveBtn.disabled = false; saveBtn.textContent = '保存阈值';
    }finally{ alLiveBusy = false; }
  });
  const clearBtn = sec.querySelector('#alLiveClear');
  if(clearBtn) clearBtn.addEventListener('click', async () => {
    if(alLiveBusy) return;
    const id = alLiveSel;
    const raw = alLiveRowById(id);
    if(!raw){ toast('点位不存在，请点刷新'); return; }
    if(!confirm('确定清空点位「' + (raw.name || id) + '」的高限与低限？')) return;
    alLiveBusy = true; clearBtn.disabled = true;
    try{
      await GwApi.updatePoint(id, alLiveBuildPayload(raw, { alarm_high: null, alarm_low: null }));
      if(typeof GwLiveBridge.reloadRemoteCfg === 'function') await GwLiveBridge.reloadRemoteCfg();
      toast('已清空「' + (raw.name || id) + '」的阈值');
      renderAlarmLive();
    }catch(err){
      toast('清空阈值失败：' + ((err && err.message) || '未知错误'));
      clearBtn.disabled = false;
    }finally{ alLiveBusy = false; }
  });
  const batBtn = sec.querySelector('#alLiveBatApply');
  if(batBtn) batBtn.addEventListener('click', async () => {
    if(alLiveBusy) return;
    const ids = Array.from(alLiveChecked);
    if(!ids.length){ toast('请先在左侧勾选要批量设置的点位'); return; }
    const useHigh = !!(sec.querySelector('#alLiveUseHigh') || {}).checked;
    const useLow = !!(sec.querySelector('#alLiveUseLow') || {}).checked;
    if(!useHigh && !useLow){ toast('请至少勾选「设置高限」或「设置低限」'); return; }
    const hi = useHigh ? alLiveNumParse((sec.querySelector('#alLiveBatHigh') || {}).value) : { ok: true, val: null };
    const lo = useLow ? alLiveNumParse((sec.querySelector('#alLiveBatLow') || {}).value) : { ok: true, val: null };
    if(!hi.ok || !lo.ok){ toast('批量阈值必须是数字（留空表示清除该阈值）'); return; }
    if(useHigh && useLow && hi.val !== null && lo.val !== null && hi.val <= lo.val){ toast('高限必须大于低限'); return; }
    if(!confirm('将对勾选的 ' + ids.length + ' 个点位批量' + (useHigh ? ('设置高限=' + (hi.val === null ? '清空' : hi.val)) : '') + (useHigh && useLow ? '，' : '') + (useLow ? ('设置低限=' + (lo.val === null ? '清空' : lo.val)) : '') + '，逐个提交并热重载，确定继续？')) return;
    alLiveBusy = true; batBtn.disabled = true; batBtn.textContent = '批量提交中…';
    let okN = 0; const fails = [];
    for(const id of ids){
      const raw = alLiveRowById(id);
      if(!raw){ fails.push(id + ': 点位不存在'); continue; }
      const patch = {};
      if(useHigh) patch.alarm_high = hi.val;
      if(useLow) patch.alarm_low = lo.val;
      const curHi = !useHigh && raw.alarm_high !== undefined && raw.alarm_high !== null ? Number(raw.alarm_high) : patch.alarm_high;
      const curLo = !useLow && raw.alarm_low !== undefined && raw.alarm_low !== null ? Number(raw.alarm_low) : patch.alarm_low;
      if(curHi !== null && curLo !== null && curHi !== undefined && curLo !== undefined && curHi <= curLo){ fails.push((raw.name || id) + ': 高限不大于低限'); continue; }
      try{
        await GwApi.updatePoint(id, alLiveBuildPayload(raw, patch));
        okN++;
      }catch(err){
        fails.push((raw.name || id) + ': ' + ((err && err.message) || '未知错误'));
      }
    }
    if(typeof GwLiveBridge.reloadRemoteCfg === 'function') await GwLiveBridge.reloadRemoteCfg();
    alLiveBusy = false;
    toast('批量阈值完成：成功 ' + okN + ' 个' + (fails.length ? ('，失败 ' + fails.length + ' 个（' + fails.slice(0, 2).join('；') + (fails.length > 2 ? '…' : '') + '）') : ''));
    renderAlarmLive();
  });
  const clearSel = sec.querySelector('#alLiveBatClearSel');
  if(clearSel) clearSel.addEventListener('click', () => { alLiveChecked.clear(); alLiveRerenderList(); });
}
