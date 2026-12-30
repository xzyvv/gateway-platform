/* 拆分自 forward.js：上送规则表筛选 / 分页 / 渲染与报警上下文 */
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
  /* 规则页签未激活时只同步页签计数，跳过筛选 / 分页 / 表格重建；
     切到规则页签时 switchFwTab 会重新调用本函数完整渲染 */
  const pane = $('#fwPaneRules');
  if(pane && !pane.classList.contains('on')){
    fwSetText($('#fwTabN'), String(rules.length));
    return;
  }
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
  const rowsHtml = rows.length ? rows.map(({r, i}) => {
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
    /* 上报策略统一在「目标与参数」配置：规则行展示目标当前策略与批量周期 */
    const tgt = fwTargets[fwCur];
    const tSend = tgt ? targetSend(tgt) : FW_SEND_DEFAULT;
    const batchCycle = tSend.ptCycle || '5';
    const policyLabel = typeof reportStrategyText === 'function' ? reportStrategyText(tSend.reportStrategy) : tSend.reportStrategy;
    const policyCell = isAlarm
      ? '事件触发 · ' + escHtml(frLevelText(frLevelsOf(r))) + ' · ' + (r.clear ? '含恢复' : '只发触发')
      : escHtml(policyLabel) + ' · 每 ' + escHtml(batchCycle) + ' s';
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
  /* 内容签名守卫：规则内容 / 筛选条件未变化时不重写 tbody，避免轮询与重绘丢焦点、闪烁 */
  fwSetHtml($('#fwRules'), rowsHtml);
  /* 开关 / 编辑 / 删除统一走 #fwRules 上的一次事件委托（见下方监听），
     此前每次重绘都要给 3×N 个元素各绑一个闭包，规则一多就是几百个监听 */
  /* 「生效」只算真正能发出事件的规则：数据点指向已删除测点、报警事件范围里的设备全被删，
     即使开着也不该计入；范围为空（全部设备）算生效 */
  const deadN = rules.filter(r => frKindOf(r) === 'alarm' ? !alarmAlive(r) : !ptOf(fwRuleDevId(r), r.pt)).length;
  const liveOn = rules.filter(r => r.on && (frKindOf(r) === 'alarm' ? alarmAlive(r) : !!ptOf(fwRuleDevId(r), r.pt))).length;
  /* 术语统一：「已启用 X / 共 Y」直接回答有多少条开着、总数多少；失效的另算 */
  fwSetText($('#fwRuleHint'), `已启用 ${liveOn} / 共 ${rules.length}`
    + (deadN ? ` · 失效 ${deadN}` : ''));
  fwSetText($('#fwTabN'), String(rules.length));
  fwSetText($('#fwRulePageInfo'), shown.length
    ? `第 ${fwRulePage + 1} / ${pages} 页 · 共 ${shown.length} 条`
    : '0 条');
  const prevBtn = $('#fwRulePrev'), nextBtn = $('#fwRuleNext');
  if(prevBtn && prevBtn.disabled !== (fwRulePage <= 0)) prevBtn.disabled = fwRulePage <= 0;
  if(nextBtn && nextBtn.disabled !== (fwRulePage >= pages - 1)) nextBtn.disabled = fwRulePage >= pages - 1;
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
async function fwNewAlarmRuleFromCtx(){
  if(!fwRuleCtx) return;
  if(!fwTargets[fwCur]){ toast('请先新建上送目标'); return; }
  if(fwRuleFormDirty()){
    if(!(await gwConfirm('上送规则表单有未保存的修改，生成匹配规则将丢失，是否继续？', {title:'未保存的修改', okText:'继续生成'}))) return;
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
$('#fwRules').addEventListener('click', async e => {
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
  if(!(await gwConfirm(`确定删除上送规则「${frRuleLabel(r)}」？`
    + (fwRuleFormDirty() ? ' 规则表单里未保存的修改也会被丢弃。' : ''),
    {title:'删除上送规则', danger:true, okText:'删除'}))) return;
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
  const el = $('#frPolicyText');
  if(el) el.textContent = `每 ${s.ptCycle} 秒周期节拍 · 上报策略（周期全量/快照/窗口聚合/变化立即/周期合并、死区、心跳）统一在「目标与参数」配置`;
  const hint = $('#frPolicyHint');
  if(hint) hint.textContent = t ? `只读 · 继承自目标「${t.name}」的批量上送周期` : '只读 · 请先选择上送目标';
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
  ['frCycleFld'].forEach(id => {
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
    : '<b>③ 怎么发</b><span class="hint">上报策略与批量周期统一在「目标与参数」配置</span>';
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
['#frCycle'].forEach(sel => {
  const el = $(sel);
  if(!el) return;
  el.addEventListener('input', updateFrEstimate);
  el.addEventListener('change', updateFrEstimate);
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