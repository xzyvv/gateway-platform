/* 拆分自 forward.js：规则抽屉草稿、live 持久化与北向配置页渲染 */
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
  if(typeof frClearErr === 'function') frClearErr();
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
  if(typeof frClearErr === 'function') frClearErr();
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
/* ---------- 实时模式：北向目标 / 场景预设持久化（PUT /api/north/targets|presets） ----------
   所有页面修改最终都会触发 renderForward / renderFwPresets；用「与上次已保存指纹对比」
   统一落盘，避免在每个新增 / 删除 / 启停 / 规则编辑入口各写一遍请求。 */
let fwLiveLastSig = '';
let fwLiveSavingSig = '';
let fwLiveQueuedSig = '';
let fwPresetLiveSig = '';
let fwPresetSavingSig = '';
let fwPresetQueuedSig = '';
/* 内容签名守卫：相同 HTML 不重复写 DOM，避免轮询 / 重绘导致闪烁与焦点丢失 */
function fwSetHtml(el, html){
  if(!el) return false;
  if(el._gwHtml === html) return false;
  el._gwHtml = html;
  el.innerHTML = html;
  return true;
}
function fwSetText(el, text){
  if(!el) return false;
  const v = String(text == null ? '' : text);
  if(el.textContent === v) return false;
  el.textContent = v;
  return true;
}
/* 实时保存失败常驻提示：目标与预设分别记录错误，互不覆盖；保留本地修改与旧基线，
   用户可点「重试保存」一次重试所有失败项 */
let fwLiveErrMap = {targets:'', presets:''};
let fwLiveErrKind = '';
let fwLiveErrMsg = '';
function fwLiveRenderErr(){
  const parts = [];
  if(fwLiveErrMap.targets) parts.push('北向目标：' + fwLiveErrMap.targets);
  if(fwLiveErrMap.presets) parts.push('场景预设：' + fwLiveErrMap.presets);
  const box = $('#fwLiveErr'), txt = $('#fwLiveErrText'), btn = $('#fwLiveErrRetry');
  if(!parts.length){
    fwLiveErrKind = '';
    fwLiveErrMsg = '';
    if(box) box.hidden = true;
    if(txt) txt.textContent = '';
    if(btn) btn.textContent = '重试保存';
    return;
  }
  /* 兼容旧调用方：fwLiveErrKind / fwLiveErrMsg 始终指向最近一次失败项 */
  const kinds = [];
  if(fwLiveErrMap.targets) kinds.push('targets');
  if(fwLiveErrMap.presets) kinds.push('presets');
  fwLiveErrKind = kinds[kinds.length - 1] || '';
  fwLiveErrMsg = fwLiveErrMap[fwLiveErrKind] || '';
  if(txt) txt.textContent = '北向配置保存失败：' + parts.join('；') + '（本地修改已保留，可点「重试保存」再次提交）';
  if(btn) btn.textContent = parts.length > 1 ? '重试保存（' + parts.length + ' 项）' : '重试保存';
  if(box) box.hidden = false;
}
function fwLiveSetErr(kind, msg){
  const key = kind === 'presets' ? 'presets' : 'targets';
  fwLiveErrMap[key] = msg || '未知错误';
  fwLiveRenderErr();
}
function fwLiveClearErr(kind){
  if(kind){
    const key = kind === 'presets' ? 'presets' : 'targets';
    if(!fwLiveErrMap[key]) return;
    fwLiveErrMap[key] = '';
  }else{
    fwLiveErrMap.targets = '';
    fwLiveErrMap.presets = '';
  }
  fwLiveRenderErr();
}
/* 重试保存：把仍失败的项全部重新提交；某项成功后只清除该项错误，另一项仍可继续重试 */
function fwLiveRetryFailed(){
  if(!fwLiveErrMap.targets && !fwLiveErrMap.presets){
    if(fwLiveErrKind === 'presets') fwLiveSyncPresets();
    else fwLiveSyncTargets();
    return;
  }
  if(fwLiveErrMap.presets) fwLiveSyncPresets();
  if(fwLiveErrMap.targets) fwLiveSyncTargets();
}
function fwLiveIs(){
  return typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()
    && GwLiveBridge.ready === true;
}
function fwLiveTargetsJson(){
  try{
    /* state / stateErr 属于运行态回写字段，不参与配置签名：
       否则连接状态每 5 秒刷新会改写签名，导致下一次重绘误判为配置变更并重复保存 */
    return JSON.stringify((fwTargets || []).map(t => {
      if(!t || typeof t !== 'object') return t;
      const copy = Object.assign({}, t);
      delete copy.state;
      delete copy.stateErr;
      return copy;
    }));
  }catch(e){ return ''; }
}
function fwPresetCustomsJson(){
  const customs = (fwPresets || []).filter(p => p && !p.builtin).map(p => ({
    id: p.id, name: p.name, proto: p.proto, host: p.host, port: p.port,
    builtin: false, note: p.note || '', opts: p.opts, send: p.send
  }));
  try{ return JSON.stringify(customs); }catch(e){ return '[]'; }
}
window.fwSyncLiveBaseline = function(){ fwLiveLastSig = fwLiveTargetsJson(); if(typeof fwLiveClearErr === 'function') fwLiveClearErr('targets'); };
window.fwSyncPresetLiveBaseline = function(){ fwPresetLiveSig = fwPresetCustomsJson(); if(typeof fwLiveClearErr === 'function') fwLiveClearErr('presets'); };
function fwLiveSyncTargets(){
  if(!fwLiveIs() || typeof GwApi === 'undefined' || !GwApi.saveNorthTargets) return;
  const sig = fwLiveTargetsJson();
  if(!sig) return;
  /* 串行化保存：进行中再次修改时记录最新待发送签名，等当前请求完成后补发，
     避免旧请求晚到把基线改回旧值并覆盖新配置 */
  if(fwLiveSavingSig){
    fwLiveQueuedSig = sig === fwLiveSavingSig ? '' : sig;
    return;
  }
  if(sig === fwLiveLastSig) return;
  fwLiveSavingSig = sig;
  fwLiveQueuedSig = '';
  let list = [];
  try{ list = JSON.parse(sig); }catch(e){ list = []; }
  const finish = () => {
    fwLiveSavingSig = '';
    const queued = fwLiveQueuedSig;
    fwLiveQueuedSig = '';
    if(queued) fwLiveSyncTargets();
  };
  GwApi.saveNorthTargets(list).then(res => {
    /* 仅在保存成功后推进基线：失败时保持旧基线，同内容可再次触发保存 */
    fwLiveLastSig = sig;
    if(typeof fwLiveClearErr === 'function') fwLiveClearErr('targets');
    const eff = (res && res.effective) || {};
    const names = [];
    if(eff.mqtt_target) names.push('MQTT ' + eff.mqtt_target);
    if(eff.webhook_target) names.push('Webhook ' + eff.webhook_target);
    if(typeof toast === 'function'){
      toast('北向目标已保存到网关' + (names.length ? '（生效：' + names.join(' / ') + '）' : '（当前无启用目标）'));
    }
    const notes = (res && Array.isArray(res.notes)) ? res.notes : [];
    if(notes.length && typeof toast === 'function') setTimeout(() => toast(notes[0]), 1800);
    /* 保存成功即代表配置已落盘：立即刷新一次运行态，让「待连接 + 最近错误」尽快回显，
       而不是等下一轮 5 秒轮询；Broker 暂不可达不再按保存失败处理 */
    const refreshRuntime = () => {
      const statusPane = typeof fwStPageActive === 'function' && fwStPageActive();
      if(statusPane && typeof fwStLoad === 'function') fwStLoad(true);
      else if(typeof fwStSyncTargets === 'function') fwStSyncTargets(true);
      /* 新客户端首次连接失败原因通常在 1~2 秒内才写入运行态，补一次延迟刷新让「最近错误」尽快回显 */
      if(typeof setTimeout === 'function'){
        setTimeout(() => {
          if(typeof fwStPageActive === 'function' && fwStPageActive() && typeof fwStLoad === 'function') fwStLoad(true);
          else if(typeof fwStSyncTargets === 'function') fwStSyncTargets(true);
        }, 2500);
      }
    };
    /* 刷新整包配置底稿（含写回后的 mqtt/webhook 映射），避免后续整包保存旧快照覆盖新目标 */
    if(typeof GwLiveBridge !== 'undefined' && typeof GwLiveBridge.reloadRemoteCfg === 'function'){
      return GwLiveBridge.reloadRemoteCfg().catch(() => null).then(refreshRuntime);
    }
    refreshRuntime();
    return null;
  }).catch(err => {
    if(typeof toast === 'function') toast('保存北向目标失败：' + ((err && err.message) || '未知错误'));
    if(typeof fwLiveSetErr === 'function') fwLiveSetErr('targets', (err && err.message) || '未知错误');
    /* 保存失败保留当前表单与模型，不用 pull() 重建模型/重绘覆盖用户输入 */
  }).then(finish);
}
function fwLiveSyncPresets(){
  if(!fwLiveIs() || typeof GwApi === 'undefined' || !GwApi.saveNorthPresets) return;
  const sig = fwPresetCustomsJson();
  if(!sig) return;
  if(fwPresetSavingSig){
    fwPresetQueuedSig = sig === fwPresetSavingSig ? '' : sig;
    return;
  }
  if(sig === fwPresetLiveSig) return;
  fwPresetSavingSig = sig;
  fwPresetQueuedSig = '';
  let list = [];
  try{ list = JSON.parse(sig); }catch(e){ list = []; }
  const finish = () => {
    fwPresetSavingSig = '';
    const queued = fwPresetQueuedSig;
    fwPresetQueuedSig = '';
    if(queued) fwLiveSyncPresets();
  };
  GwApi.saveNorthPresets(list).then(() => {
    /* 仅保存成功后推进基线，失败保持旧基线以允许重试 */
    fwPresetLiveSig = sig;
    if(typeof fwLiveClearErr === 'function') fwLiveClearErr('presets');
    if(typeof GwLiveBridge !== 'undefined' && typeof GwLiveBridge.reloadRemoteCfg === 'function'){
      return GwLiveBridge.reloadRemoteCfg().catch(() => null);
    }
    return null;
  }).catch(err => {
    if(typeof toast === 'function') toast('保存场景预设失败：' + ((err && err.message) || '未知错误'));
    if(typeof fwLiveSetErr === 'function') fwLiveSetErr('presets', (err && err.message) || '未知错误');
    /* 不再 pull() 覆盖本地未保存修改：保留当前预设内容，用户可修正后重试 */
  }).then(finish);
}
/* 目标卡片状态展示口径：启用与连接是两件事；停用显示「未启用」，启用后未连上显示「待连接」，
   同时携带运行态最近错误（Broker 不可达等）供卡片回显，不与「保存失败」混淆 */
function fwTargetStateView(t){
  const st = !t.on ? '未启用' : (t.state && t.state !== '未启用' ? t.state : '待连接');
  const stCls = st === '已连接' ? 'ok' : (st === '待连接' ? 'warn' : '');
  const err = (t.on && st !== '已连接' && st !== '未生效' && t.stateErr) ? String(t.stateErr) : '';
  const note = (t.on && st === '未生效') ? '同协议已有更靠前的启用目标；停用或删除它后本目标才会生效' : '';
  return {st: st, stCls: stCls, err: err, note: note};
}
function fwRuntimeChannelFor(channels, proto){
  const key = String(proto || '').trim().toLowerCase();
  return (channels || []).find(c => {
    if(!c) return false;
    const type = String(c.type || '').trim().toLowerCase();
    const name = String(c.name || '').trim().toLowerCase();
    if(key === 'mqtt') return type === 'mqtt' || name === 'mqtt';
    if(key === 'webhook') return type === 'http' || name === 'webhook';
    return false;
  }) || null;
}
function fwPaintTargetStates(){
  $$('#fwTgts .fp-tgt').forEach(el => {
    const t = fwTargets[+el.dataset.i];
    if(!t) return;
    const view = fwTargetStateView(t);
    const dot = el.querySelector('.tg-foot .dot');
    const dotCls = 'dot' + (view.stCls ? ' ' + view.stCls : '');
    if(dot && dot.className !== dotCls) dot.className = dotCls;
    const stEl = el.querySelector('.tg-state');
    if(stEl && stEl.textContent !== view.st) stEl.textContent = view.st;
    if(stEl) stEl.title = view.err ? ('最近错误：' + view.err) : (view.note || view.st);
    const foot = el.querySelector('.tg-foot');
    if(foot) foot.title = view.err ? ('连接状态：' + view.st + '；最近错误：' + view.err)
      : (view.note ? ('连接状态：' + view.st + '；' + view.note) : ('连接状态：' + view.st));
    const errEl = el.querySelector('.tg-err');
    if(errEl){
      const msg = view.err || '';
      if(errEl.textContent !== msg) errEl.textContent = msg;
      if(errEl.title !== msg) errEl.title = msg;
      if(errEl.hidden !== !msg) errEl.hidden = !msg;
    }
  });
}
/* 目标列表口径提示：实时模式显示连接数与状态更新时间，离线模式明确标注为演示数据，
   状态接口失败时给出失败原因与重试入口，不把旧状态当最新结果 */
function fwSyncTargetHint(){
  const el = $('#fwHint');
  const live = typeof GwApi !== 'undefined' && GwApi.mode === 'live';
  const total = fwTargets.length;
  const on = fwTargets.filter(t => t.on).length;
  const err = (typeof fwStTargetErr === 'string') ? fwStTargetErr : '';
  const at = (typeof fwStTargetAt === 'number') ? fwStTargetAt : 0;
  const clock = at ? (typeof fwStTime === 'function' ? fwStTime(at) : '') : '';
  let text, title = '';
  if(!live){
    text = '离线演示模式 · ' + total + ' 个目标 · ' + on + ' 启用（连接状态为演示数据）';
    title = '当前未连接网关，连接状态来自演示数据；切换到实时模式后按网关运行状态刷新';
  }else if(err){
    text = total + ' 个目标 · ' + on + ' 启用 · 连接状态读取失败' + (at ? '（显示 ' + clock + ' 的状态）' : '');
    title = '读取北向运行状态失败：' + err + '；已保留上次状态，可点「重试」';
  }else if(!at){
    text = total + ' 个目标 · ' + on + ' 启用 · 连接状态加载中…';
    title = '正在读取网关北向运行状态';
  }else{
    const conn = fwTargets.filter(t => t.on && t.state === '已连接').length;
    text = total + ' 个目标 · ' + on + ' 启用 · ' + conn + ' 已连接 · 状态更新于 ' + clock;
    title = '连接状态由网关运行时上报，每 5 秒自动刷新';
  }
  if(el){
    if(el.textContent !== text) el.textContent = text;
    if(el.title !== title) el.title = title;
  }
  const retry = $('#fwStSyncRetry');
  if(retry){
    const show = live && !!err;
    if(retry.hidden !== !show) retry.hidden = !show;
  }
}
/* 把网关北向运行状态的通道连接状态回写到目标卡片。
   运行时只映射首条启用的同协议目标；未拿到通道状态时保持「待连接」，不冒充已连接。 */
function fwApplyRuntimeTargetStates(data){
  if(typeof fwTargets === 'undefined' || !Array.isArray(fwTargets)) return false;
  if(typeof GwApi === 'undefined' || GwApi.mode !== 'live') return false;
  const channels = Array.isArray(data && data.channels) ? data.channels : [];
  const used = {};
  let changed = false;
  fwTargets.forEach(t => {
    if(!t) return;
    const proto = String(t.proto || '').trim().toLowerCase();
    let next;
    let err = '';
    if(!t.on){
      next = '未启用';
    }else if(!used[proto]){
      used[proto] = true;
      const ch = fwRuntimeChannelFor(channels, proto);
      const connected = !!(ch && ch.enabled === true && ch.connected === true);
      next = connected ? '已连接' : '待连接';
      const ex = (ch && ch.extra) || {};
      if(ch && ch.enabled === true && !connected && ex.last_error) err = String(ex.last_error);
    }else{
      /* 运行时只连接首条启用的同协议目标；其余启用目标明确标为「未生效」，不冒充等待连接 */
      next = '未生效';
    }
    if(t.state !== next){ t.state = next; changed = true; }
    const prevErr = t.stateErr || '';
    if(prevErr !== err){
      if(err) t.stateErr = err;
      else delete t.stateErr;
      changed = true;
    }
  });
  if(changed) fwPaintTargetStates();
  return changed;
}
let fwTgtsSig = '';
function renderForward(){
  fwLiveSyncTargets();
  const keepFocus = captureFwFocus();
  /* 切换目标 / 重绘时作废在途连通检测并恢复按钮，避免旧结果回填到新目标 */
  fwConnSeq++;
  const pingBtn = $('#fwPing'); if(pingBtn) pingBtn.disabled = false;
  fwSyncTargetHint();
  const liveMode = typeof GwApi !== 'undefined' && GwApi.mode === 'live';
  const cardSig = JSON.stringify([fwCur, fwTargets.map((t, i) => [i, t.name, t.proto, t.host, t.port, !!t.on, (t.rules || []).length, fwSummary(t)])]);
  if(cardSig !== fwTgtsSig){
    $('#fwTgts').innerHTML = fwTargets.map((t, i) => {
      const view = fwTargetStateView(t);
      const st = view.st, stCls = view.stCls;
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
      <div class="tg-foot" title="${liveMode ? (view.err ? escHtml('连接状态：' + st + '；最近错误：' + view.err) : (view.note ? escHtml('连接状态：' + st + '；' + view.note) : '连接状态（由网关运行时上报）')) : '演示状态（离线模式不读取网关运行状态）'}">
        <span class="tag tg-proto">${escHtml(t.proto)}</span>
        <span class="dot ${stCls}"></span><span class="tg-state">${escHtml(st)}</span>
        <span>·</span><span>${(t.rules || []).length} 条规则</span>
      </div>
      <div class="tg-err" title="${escHtml(view.err)}"${view.err ? '' : ' hidden'}>${escHtml(view.err)}</div>
    </div>`;
    }).join('') || '<div class="fp-empty">暂无上送目标，点右上角「新建目标」创建</div>';
    $$('#fwTgts .fp-tgt').forEach(el => el.addEventListener('click', async e => {
      if(e.target.closest('[data-sw]') || e.target.closest('[data-del]')) return;
      const next = +el.dataset.i;
      if(next === fwCur) return;
      /* 切换目标会重绘表单：有未保存修改先确认，不静默自动保存也不静默丢弃 */
      if(fwFormDirty() && !(await gwConfirm('当前目标有未保存的修改，切换后本次修改将丢失，是否继续？', {title:'未保存的修改', okText:'切换'}))) return;
      /* 规则表单里未保存的改动同样会随切换丢失 */
      if(fwRuleFormDirty() && !(await gwConfirm('上送规则还有未保存的修改，切换目标后本次编辑将丢失，是否继续？', {title:'未保存的修改', okText:'切换'}))) return;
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
      /* 启用只代表允许上送：同协议只有首条启用目标生效，其余明确显示「未生效」 */
      const protoKey = String(t.proto || '').toLowerCase();
      if(turningOn){
        const firstOn = fwTargets.findIndex(x => x && x.on && String(x.proto || '').toLowerCase() === protoKey);
        t.state = firstOn === idx ? '待连接' : '未生效';
      }else{
        t.state = '未启用';
        const nextOn = fwTargets.find(x => x && x.on && String(x.proto || '').toLowerCase() === protoKey);
        if(nextOn) nextOn.state = '待连接';
      }
      const onTxt = turningOn ? (t.state === '未生效' ? '启用（同协议已有生效目标，暂未生效）' : '启用，等待连接') : '停用';
      toast(`「${t.name}」已${onTxt}`);
      renderForward();
      if(typeof fwStSyncTargets === 'function') fwStSyncTargets(true);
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
    fwTgtsSig = cardSig;
  }
  fwPaintTargetStates();
  const cur = fwTargets[fwCur];
  setFwActionsEnabled(!!cur);
  /* 目标被删光：清空右侧表单与规则，避免残留上一个目标的内容 */
  if(!cur){
    $('#fwTgtName').textContent = '—';
    $('#fwTgtName').classList.add('empty');
    $('#fwTgtName').title = '当前未选中上送目标';
    $('#fwName').value = ''; $('#fwHost').value = ''; $('#fwPort').value = '';
    fwPortTouched = false;
    FW_SEND_FIELDS.forEach(f => { const el = $('#' + f.id); if(el) el.value = FW_SEND_DEFAULT[f.key]; });
    if($('#fwPtCycle')) $('#fwPtCycle').value = FW_SEND_DEFAULT.ptCycle;
    [['fwReportStrategy','reportStrategy'],['fwReportWindow','reportWindow'],['fwReportFunc','reportFunc'],['fwDeadband','deadband'],['fwHeartbeat','heartbeat']].forEach(([id, key]) => {
      const el = $('#' + id);
      if(el) el.value = FW_SEND_DEFAULT[key];
    });
    syncFwDead();
    updateFwSendEst();
    $$('.fp-pgroup').forEach(el => el.classList.remove('on'));
    $('#fwProtoHint').textContent = '新建目标后可配置协议参数。';
    fwSetHtml($('#fwRules'), '<tr><td colspan="7" class="fp-empty">暂无上送规则</td></tr>');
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
    if(typeof fwStatusOnForwardRender === 'function') fwStatusOnForwardRender();
    return;
  }
  fwProtoNow = cur.proto;
  $('#fwTgtName').textContent = cur.name;
  $('#fwTgtName').classList.remove('empty');
  $('#fwTgtName').title = '当前选中的上送目标：' + cur.name;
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
  if(typeof fwStatusOnForwardRender === 'function') fwStatusOnForwardRender();
}