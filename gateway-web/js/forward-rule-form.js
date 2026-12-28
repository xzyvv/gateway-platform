/* 拆分自 forward.js：规则编辑器、页签切换与规则表单提交 */
/* 规则表单校验失败提示：常驻抽屉顶部并定位出错控件，用户改选后即可重试，不靠会消失的 toast */
function frShowErr(msg, sel){
  const box = $('#frFormErr');
  if(box){ box.textContent = msg; box.hidden = false; }
  if(sel){
    const el = $(sel);
    if(el){
      if(el.scrollIntoView) el.scrollIntoView({block:'center'});
      if(el.focus) el.focus({preventScroll:true});
    }
  }
}
function frClearErr(){
  const box = $('#frFormErr');
  if(!box) return;
  box.hidden = true;
  box.textContent = '';
}
/* 编辑既有规则：把规则值填回同一个表单，确认时原位替换 */
async function openRuleEditor(r, i){
  /* 正在编辑的表单有未保存修改：打开另一条规则前先确认，避免无提示覆盖 */
  if(fwRuleFormDirty()){
    if(!(await gwConfirm('当前规则表单有未保存的修改，打开另一条规则将丢失，是否继续？', {title:'未保存的修改', okText:'继续'}))) return;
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
$('#fwPolicyDraftDrop').addEventListener('click', async () => {
  if(!frDraftActive()) return;
  if(fwRuleFormDirty() && !(await gwConfirm('规则草稿里有未保存的修改，丢弃后不会保留，是否继续？', {title:'丢弃规则草稿', danger:true, okText:'丢弃'}))) return;
  frDraft = null;
  fwEditRule = -1;
  syncFrDirty();
  syncFrDraftBar();
  toast('已丢弃规则草稿');
});
/* 右侧页签：目标与参数 / 上送规则 / 运行状态。规则多时整栏都给表格用，不再挤在参数下方滚动；
   运行状态单开一个页签，只读展示通道连接、待发积压、最近错误等运行时数据 */
let fwTabNow = 'cfg';
function switchFwTab(name){
  fwTabNow = name;
  $$('#fwTabs button').forEach(b => {
    const on = b.dataset.fwtab === name;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  $('#fwPaneCfg').classList.toggle('on', name === 'cfg');
  $('#fwPaneRules').classList.toggle('on', name === 'rules');
  const st = $('#fwPaneStatus');
  if(st) st.classList.toggle('on', name === 'status');
  if(name !== 'rules' && typeof setFwRuleFilterOpen === 'function') setFwRuleFilterOpen(false);
  if(name === 'rules') renderRuleRows();
  if(typeof fwStatusTabChange === 'function') fwStatusTabChange(name);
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
$('#fwRuleAdd').addEventListener('click', async () => {
  /* 原先这里绑了两个 click（切 tab + 初始化表单），每次点击都跑两遍并多做一次整表重绘 */
  switchFwTab('rules');
  if(fwRuleFormDirty()){
    if(!(await gwConfirm('上送规则表单有未保存的修改，继续新增将丢失，是否继续？', {title:'未保存的修改', okText:'继续新增'}))) return;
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
  /* syncFrKind 会调用 syncFrPolicy，从当前目标继承周期/变化/死区策略，
     不能再把隐藏字段重置为固定默认值，否则新规则会与目标发送策略相反 */
  syncFrKind();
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
  frClearErr();
  const t = fwTargets[fwCur];
  if(!t){ frShowErr('请先新建一个上送目标'); return false; }
  if(!t.rules) t.rules = [];
  const rules = t.rules;
  const editing = fwEditRule >= 0 && !!rules[fwEditRule];
  /* 报警事件：不绑周期 / 死区，按级别过滤 + 设备 / 测点范围，可选是否补发恢复事件 */
  if($('#frKind').value === 'alarm'){
    const levels = frLevelsFromDom();
    if(!levels.length){ frShowErr('请至少勾选一个报警级别', '#frLevels input'); return false; }
    /* 范围：全部测点模式只记设备（可为空=全部设备）；指定测点模式记设备 + 测点名 */
    let devSel = [], ptSel = [];
    if(frScopeNow() === 'pick'){
      const devId = $('#frDev').value;
      if(!deviceMeta[devId]){ frShowErr('请选择设备', '#frDev'); return false; }
      const picked = Array.from($$('#frPts input[type="checkbox"]')).filter(cb => cb.checked)
        .map(cb => (devicePoints[devId] || [])[+cb.dataset.i]).filter(Boolean).map(p => p.name);
      if(!picked.length){ frShowErr('请至少勾选一个测点', '#frPts input'); return false; }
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
        frShowErr('同级别、同范围的报警事件规则已存在，无需重复添加；请调整级别或范围后再保存', '#frLevels input');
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
      fwLiveSyncTargets();
    }
    toast(`${close ? '已保存并关闭' : '已保存'}报警事件上送规则（${frAlarmDevText(base)} · ${frAlarmPtText(base)} · 级别：${frLevelText(levels)}`
      + (base.clear ? '，含恢复事件' : '，只发触发事件') + '）');
    return true;
  }
  /* 组装「设备 → 测点」清单：批量模式取每台设备的全部可读测点 */
  let groups = [];
  if(frScopeNow() === 'all'){
    if(!frDevSel.length){ frShowErr('请至少勾选一台设备', '#frDevChips input'); return false; }
    groups = frDevSel.map(id => ({devId: id, pts: devicePoints[id] || []}));
  }else{
    const devId = $('#frDev').value;
    if(!deviceMeta[devId]){ frShowErr('请选择设备', '#frDev'); return false; }
    const picked = Array.from($$('#frPts input[type="checkbox"]')).filter(cb => cb.checked)
      .map(cb => (devicePoints[devId] || [])[+cb.dataset.i]).filter(Boolean);
    if(!picked.length){ frShowErr('请至少勾选一个测点', '#frPts input'); return false; }
    groups = [{devId: devId, pts: picked}];
  }
  /* 上报策略与批量周期统一在「目标与参数」配置 */
  const cycle = $('#frCycle').value.trim();
  if(!/^\d+$/.test(cycle) || Number(cycle) < 1){ frShowErr('上送周期必填，且必须是正整数秒', '#frCycle'); return false; }
  const base = {kind:'point', cycle: cycle + ' s', change:false,
    dead:'—', on: $('#frOn').value === '启用'};
  /* 编辑时原规则指向只写测点：直接拦下，避免保存后悄悄换点 */
  if(editing){
    const old = rules[fwEditRule];
    const op = pointIndexFor(fwRuleDevId(old)).get(old.pt);
    if(op && op.perm === 'w'){ frShowErr(`「${op.name}」是只写测点，没有可读数据，不能作为转发测点`, '#frPts input'); return false; }
  }
  let added = 0, skipped = 0, wOnly = 0, edited = false;
  groups.forEach(g => g.pts.forEach(p => {
    if(p.perm === 'w'){ wOnly++; return; }
    /* 同一目标下同一设备的同一测点只允许一条规则；编辑已有规则也必须先查重，
       不能直接把规则改成另一条已存在规则的目标测点 */
    if(rules.some((r, i) => i !== fwEditRule && fwRuleDevId(r) === g.devId && r.pt === p.name)){ skipped++; return; }
    if(editing && !edited){
      /* 整条重建：从报警事件改回数据点时，旧的 levels / clear 必须一起丢掉 */
      rules[fwEditRule] = Object.assign({}, base, {devId: g.devId, pt: p.name});
      edited = true; added++; return;
    }
    rules.push(Object.assign({}, base, {devId: g.devId, pt: p.name}));
    added++;
  }));
  if(!added){
    frShowErr(skipped ? '勾选的测点都已在该目标的上送规则中，请改选其他测点' : '勾选的测点都不可上送（只写权限）', '#frPts input');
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
    fwLiveSyncTargets();
  }
  toast(`${close ? '已保存并关闭' : '已保存'} ${added} 条上送规则`
    + (skipped ? `，跳过 ${skipped} 条已存在` : '')
    + (wOnly ? `，${wOnly} 个只写测点已忽略` : '')
    + (close ? '' : '，可继续配置'));
  return true;
}
$('#frApply').addEventListener('click', () => applyRuleForm(false));
$('#frSave').addEventListener('click', () => applyRuleForm(true));