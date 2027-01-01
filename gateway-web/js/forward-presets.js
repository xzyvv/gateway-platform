/* 拆分自 forward.js：场景预设弹窗、格式预览、导入刷新与证书路径选择 */
/* ===== 场景预设 UI：查看参数 / 创建目标 / 重命名删除导入导出统一在一个弹窗 ===== */
let fwPresetSel = '';               /* 当前选中的预设 id */
let fwPresetQuery = '';
let fwPresetSearchTimer = 0;
let fwPresetReturn = null;
const fwPresetModal = $('#fwPresetModal');
function fwPresetShowErr(msg){
  const box = $('#fwPresetErr');
  if(!box) return;
  box.textContent = msg;
  box.hidden = false;
}
function fwPresetClearErr(){
  const box = $('#fwPresetErr');
  if(!box) return;
  box.hidden = true;
  box.textContent = '';
}
/* 预设参数预览：把选定预设的连接 / 发送 / 节奏 / 协议参数铺开只读显示，套用前可核对。
   密码与 Token 只显示「已配置」；空值显示「未填」；预览不含上送规则（规则本就按现场另配） */
const FW_PRESET_KEY_LABELS = {
  MQTT: {clientId:'网关标识（gwId）', mqttClientId:'MQTT 客户端 ID', topic:'数据主题', alarmTopic:'报警主题', qos:'QoS', mqttVer:'协议版本',
    cleanSession:'Clean Session', tls:'传输加密', auth:'认证方式', user:'用户名', pass:'密码',
    caCert:'CA 证书', clientCert:'客户端证书', clientKey:'客户端私钥', keep:'心跳周期', reconnect:'重连间隔',
    will:'遗嘱主题', willPayload:'遗嘱内容', resume:'断点续传', resumeStore:'缓存存储', resumeMax:'缓存上限',
    resumePolicy:'缓存写满时', resumeRate:'补传速率', resumeTopic:'补传主题', extraTopics:'附加发布主题'},
  Webhook: {path:'回调路径', alarmPath:'报警回调路径', method:'请求方法', auth:'认证方式',
    token:'Token', clientId:'网关标识（gwId）', header:'自定义请求头', tls:'连接加密', caCert:'CA 证书', clientCert:'客户端证书',
    clientKey:'客户端私钥', okBody:'成功响应体判定'}
};
const FW_PRESET_JSON_LABELS = {devName:'device_name（设备名）', latest:'latest 标志', sendTs:'sent_at_iso（发送时间）',
  pointName:'point_name（测点名）', unit:'unit（单位）', sampleTs:'sampled_at_iso（采集时间）', quality:'quality（质量戳）'};
function fwPresetPreviewHtml(p){
  if(!p) return '<div class="fw-preset-pv-empty">选择一个预设查看完整参数</div>';
  const proto = p.proto === 'Webhook' ? 'Webhook' : 'MQTT';
  const o = (p.opts && p.opts[proto]) || {};
  const s = p.send || {};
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
    cell('端口', p.port)
  ];
  if(proto === 'Webhook'){
    base.push(
      cell('发送超时', s.timeout ? s.timeout + ' ms' : ''),
      cell('最大尝试次数（含首次）', s.retry),
      cell('单报文最多测点数', s.maxPts)
    );
  }
  const rhythm = [
    cell('批量周期', s.ptCycle ? s.ptCycle + ' s' : ''),
    cell('上报策略', typeof reportStrategyText === 'function' ? reportStrategyText(s.reportStrategy || 'full_detail') : (s.reportStrategy || 'full_detail')),
    cell('死区', s.deadband || '0'),
    cell('心跳', s.heartbeat ? s.heartbeat + ' s' : '0（关闭）')
  ];
  if(s.reportStrategy === 'window_aggregate'){
    rhythm.push(cell('聚合窗口', s.reportWindow ? s.reportWindow + ' s' : ''));
    rhythm.push(cell('聚合函数', s.reportFunc || 'last'));
  }
  const labels = FW_PRESET_KEY_LABELS[proto];
  /* 与后端 NORTH_OPTS_SECRET_POINTERS 同口径：用户名 / 密码 / Token / 自定义请求头都属凭据，
     预览只显示「已配置」，不输出任何明文或脱敏占位符 */
  const secretKeys = ['user', 'pass', 'token', 'header'];
  const protoCells = (FW_PROTO_GROUPS[proto].keys || []).map(key => {
    let v = o[key];
    if(secretKeys.indexOf(key) >= 0 && String(v || '').trim()) v = '••••（已配置）';
    return cell(labels[key] || key, v);
  });
  if(proto === 'MQTT'){
    const extras = fwParseExtraTopics(o.extraTopics);
    if(extras.length) protoCells.push(cell('附加发布主题', extras.join('、')));
  }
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
async function fwPresetRename(id){
  const p = fwPresets.find(x => x.id === id);
  if(!p) return;
  const name = await gwPrompt('重命名预设', p.name, {title:'重命名预设', inputLabel:'预设名称'});
  if(name === null) return;
  const v = fwPresetCleanName(name);
  if(!v){ toast('名称不能为空'); return; }
  if(fwPresetNameTaken(v, p)){ toast('已有同名预设'); return; }
  p.name = v;
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  renderFwPresets(true);
  toast('预设已重命名');
}
async function fwPresetDelete(id){
  const p = fwPresets.find(x => x.id === id);
  if(!p) return;
  if(!(await gwConfirm('确定删除预设「' + p.name + '」？', {title:'删除预设', danger:true, okText:'删除'}))) return;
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
  fwPresetClearErr();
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
  fwPresetClearErr();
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
  const paintPreview = () => { if(pv) fwSetHtml(pv, fwPresetPreviewHtml(fwPresets.find(x => x.id === fwPresetSel))); };
  const q = fwPresetQuery.trim().toLowerCase();
  const items = fwPresets.filter(p => !q || (p.name + ' ' + (p.note || '')).toLowerCase().indexOf(q) >= 0);
  /* 搜索过滤后选中项必须仍在可见列表里；否则预览和「用此预设创建目标」会作用到被隐藏的旧选中项 */
  if(!items.some(p => p.id === fwPresetSel)) fwPresetSel = items.length ? items[0].id : '';
  const applyBtn = $('#fwPresetApply');
  if(applyBtn) applyBtn.disabled = !fwPresetSel;
  if(!items.length){
    fwSetHtml(list, '<div class="fw-preset-empty">没有匹配的预设</div>');
    paintPreview();
    fwLiveSyncPresets();
    if(focusSelection) fwPresetFocusSelected();
    return;
  }
  fwSetHtml(list, items.map(p => {
    const proto = p.proto === 'Webhook' ? 'Webhook' : 'MQTT';
    const host = p.host ? p.host + ':' + p.port : '未填地址';
    const meta = proto + ' · ' + host + ' · 每 ' + ((p.send && p.send.ptCycle) || '5') + ' s';
    const acts = p.builtin ? '' : '<button type="button" data-rename="' + escHtml(p.id) + '">重命名</button><button type="button" data-del="' + escHtml(p.id) + '">删除</button>';
    return '<div class="fw-preset-item ' + (fwPresetSel === p.id ? 'sel' : '') + '" data-pid="' + escHtml(p.id) + '" tabindex="0" role="button">'
      + '<div class="fw-preset-main"><div class="fw-preset-name">' + escHtml(p.name)
      + (p.builtin ? '<span class="fw-preset-badge">内置</span>' : '<span class="fw-preset-badge">自定义</span>') + '</div>'
      + '<div class="fw-preset-meta">' + escHtml(meta) + '</div>'
      + (p.note ? '<div class="fw-preset-note">' + escHtml(p.note) + '</div>' : '') + '</div>'
      + '<div class="fw-preset-acts">' + acts + '</div></div>';
  }).join(''));
  paintPreview();
  fwLiveSyncPresets();
  if(focusSelection) fwPresetFocusSelected();
}
/* 从选中预设创建新目标：沿用新建目标的未保存保护与命名避重，参数来自预设深拷贝 */
async function fwCreateFromPreset(){
  fwFlushPresetSearch();
  const p = fwPresets.find(x => x.id === fwPresetSel);
  if(!p){ toast('请先选择一个预设'); return; }
  if(fwFormDirty() && !(await gwConfirm('当前目标有未保存的修改，创建后本次修改将丢失，是否继续？', {title:'未保存的修改', okText:'继续创建'}))) return;
  if(fwRuleFormDirty() && !(await gwConfirm('上送规则还有未保存的修改，创建后本次编辑将丢失，是否继续？', {title:'未保存的修改', okText:'继续创建'}))) return;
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
async function fwSaveAsPreset(){
  if(!fwTargets[fwCur]){ toast('请先新建或选中一个目标'); return; }
  const form = readFwForm();
  const target = fwTargets[fwCur];
  const opts = {};
  ['MQTT','Webhook'].forEach(k => {
    if(k === form.proto){
      /* 当前协议读未保存表单；数据格式勾选不在 FW_PROTO_GROUPS.keys 里，单独收进来 */
      const cur = Object.assign({}, form.vals);
      if(k === 'MQTT') cur.extraTopics = (form.extraTopics || []).slice();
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
  const name = await gwPrompt('存为场景预设（可稍后在「场景预设」里重命名）', p.name, {title:'存为场景预设', inputLabel:'预设名称'});
  if(name === null) return;
  const v = fwPresetCleanName(name);
  if(!v){ toast('名称不能为空'); return; }
  if(fwPresetNameTaken(v)){ toast('已有同名预设，请换一个名字'); return; }
  p.name = v;
  fwPresets.push(p);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  fwLiveSyncPresets();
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
  try{ cfg = JSON.parse(text); }catch(e){ fwPresetShowErr('导入失败：文件不是合法 JSON，请重新选择文件。'); return; }
  if(!cfg || cfg.schema !== FW_PRESET_SCHEMA || !Array.isArray(cfg.presets)){
    fwPresetShowErr('导入失败：不是北向场景预设文件，请确认文件来源。'); return;
  }
  const incoming = cfg.presets.map(p => normFwPreset(Object.assign({}, p, {builtin:false})))
    .filter(p => p && p.name);
  if(!incoming.length){ fwPresetShowErr('导入失败：文件里没有有效预设。'); return; }
  fwPresetClearErr();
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
  fwPresetClearErr();
  const r = new FileReader();
  r.onload = () => fwImportPresets(String(r.result || ''));
  r.onerror = () => fwPresetShowErr('读取预设文件失败，请重试。');
  r.readAsText(f);
  e.target.value = '';
});
$('#fwPresetReset').addEventListener('click', async () => {
  const n = fwPresets.filter(p => !p.builtin).length;
  if(!n){ toast('当前没有自定义预设'); return; }
  if(!(await gwConfirm('删除全部 ' + n + ' 个自定义预设，恢复为内置预设？此操作不可撤销。', {title:'恢复内置预设', danger:true, okText:'删除全部'}))) return;
  fwPresets.length = 0;
  FW_PRESET_BUILTIN.forEach(p => fwPresets.push(normFwPreset(p)));
  fwPresetSel = '';
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  renderFwPresets();
  toast('已恢复内置预设');
});

/* 新建目标：真正往数据模型里加一条并选中它（此前只弹 toast，什么都没建） */
$('#fwNew').addEventListener('click', async () => {
  /* 新建目标会选中新目标：当前目标 / 规则表单的未保存修改先确认，避免无提示丢失 */
  if(fwFormDirty() && !(await gwConfirm('当前目标有未保存的修改，新建目标后将丢失，是否继续？', {title:'未保存的修改', okText:'继续新建'}))) return;
  if(fwRuleFormDirty() && !(await gwConfirm('上送规则还有未保存的修改，新建目标后将丢失，是否继续？', {title:'未保存的修改', okText:'继续新建'}))) return;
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
async function fwDeleteTarget(idx){
  const t = fwTargets[idx];
  if(!t) return;
  const n = (t.rules || []).length;
  const msg = n
    ? `目标「${t.name}」下有 ${n} 条上送规则，删除后一并移除，确定继续？`
    : `确定删除目标「${t.name}」？`;
  if(!(await gwConfirm(msg, {title:'删除目标', danger:true, okText:'删除'}))) return;
  if(idx !== fwCur && (
    (typeof fwFormDirty === 'function' && fwFormDirty())
    || (typeof fwRuleFormDirty === 'function' && fwRuleFormDirty()))){
    if(!(await gwConfirm('当前目标有未保存的修改，删除其他目标会刷新表单导致这些修改丢失，确定继续？', {title:'未保存的修改', danger:true, okText:'继续删除'}))) return;
  }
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
  if(typeof fwStSyncTargets === 'function') fwStSyncTargets(true);
  toast(`已删除目标「${t.name}」`);
}
/* 「目标与参数」页签的删除按钮：删当前选中的目标 */
$('#fwDel').addEventListener('click', () => fwDeleteTarget(fwCur));
const fwLiveErrRetry = $('#fwLiveErrRetry');
if(fwLiveErrRetry) fwLiveErrRetry.addEventListener('click', () => {
  if(typeof fwLiveRetryFailed === 'function') fwLiveRetryFailed();
  else if(fwLiveErrKind === 'presets') fwLiveSyncPresets();
  else fwLiveSyncTargets();
});
/* 报文预览要遍历当前设备全部测点并序列化 JSON：输入类事件统一防抖 150ms；
   预览折叠时只记脏标记，等展开时再重算，避免长表单编辑期间无谓遍历测点 */
let fwFmtTimer = 0;
function renderFwFmtSoon(){
  clearTimeout(fwFmtTimer);
  if(typeof fwFmtCollapsed === 'function' && fwFmtCollapsed()){
    if(typeof fwFmtMarkDirty === 'function') fwFmtMarkDirty();
    return;
  }
  fwFmtTimer = setTimeout(() => renderFwFmt(), 150);
}
/* MQTT 数据格式示例：客户端 ID 变化时同步 gwId 与 Topic；改报警主题时预览的报警 Topic 也要跟着变 */
$('#fwMqttClientId').addEventListener('input', renderFwFmtSoon);
$('#fwMqttAlarmTopic').addEventListener('input', renderFwFmtSoon);
$('#fwMqttExtraTopics').addEventListener('input', renderFwFmtSoon);
/* 反向控制主题预览：网关标识 / 指令主题 / 响应主题 / QoS 改动即时刷新；
   数据格式页签里的反控请求/响应示例还依赖 TTL 与操作员白名单，同步重绘 */
['fwMqttClientId', 'fwMqttCmdTopic', 'fwMqttCmdRespTopic', 'fwMqttCmdQos', 'fwMqttCmdTtlMs', 'fwMqttCmdOperators'].forEach(id => {
  const el = $('#' + id); if(!el) return;
  const refresh = () => {
    if(typeof updateFwCmdPreview === 'function') updateFwCmdPreview();
    if(id !== 'fwMqttClientId' && id !== 'fwMqttCmdQos' && typeof renderFwFmtSoon === 'function') renderFwFmtSoon();
  };
  el.addEventListener('input', refresh);
  el.addEventListener('change', refresh);
});
/* Webhook 请求预览：路径 / 方法 / 类型 / 认证 / 请求头 / 成功判定 / 主机端口改动即时刷新（不必先保存） */
['fwHookPath', 'fwHookAlarmPath', 'fwHookMethod', 'fwHookAuth', 'fwHookToken', 'fwHookGatewayId', 'fwHookHeader',
 'fwHookTls', 'fwHookCaCert', 'fwHookOkBody', 'fwHost', 'fwPort'].forEach(id => {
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
[['fwMqttResume', 'fwMqttResumeSw', '启用', '停用'],
 ['fwMqttClean', 'fwMqttCleanSw', '启用', '停用'],
 ['fwMqttCmdEnabled', 'fwMqttCmdSw', '启用', '停用']].forEach(([inputId, btnId, onVal, offVal]) => {
  const btn = $('#' + btnId), inp = $('#' + inputId);
  if(!btn || !inp) return;
  btn.addEventListener('click', () => {
    inp.value = inp.value === onVal ? offVal : onVal;
    if(inputId === 'fwMqttResume'){
      const ex = $('#fwMqttResumeExplicit');
      if(ex) ex.value = '1';
    }
    syncFwSwitches();
    if(inputId === 'fwMqttCmdEnabled' && typeof updateFwCmdPreview === 'function') updateFwCmdPreview();
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  });
});
syncFwSwitches();
/* 批量上送周期变化：刷新提示、补传自检与预览说明（旧变化/触发/上报模式控件已下线） */
['fwPtCycle', 'fwReportWindow', 'fwDeadband', 'fwHeartbeat'].forEach(id => {
  const el = $('#' + id); if(!el) return;
  el.addEventListener('input', () => { syncFwDead(); updateFwResumeCheck(); renderFwFmtSoon(); refreshFwDirty(); });
  el.addEventListener('change', () => { syncFwDead(); updateFwResumeCheck(); renderFwFmtSoon(); refreshFwDirty(); });
});
['fwReportStrategy', 'fwReportFunc'].forEach(id => {
  const el = $('#' + id); if(!el) return;
  el.addEventListener('change', () => { syncFwDead(); updateFwResumeCheck(); renderFwFmtSoon(); refreshFwDirty(); });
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
/* 发送参数实时估算：超时 / 重试次数任一改动都刷新最坏耗时提示 */
['fwSendTimeout', 'fwSendRetry'].forEach(id => {
  const el = $('#' + id);
  if(el) el.addEventListener('input', updateFwSendEst);
});
/* 单报文最多测点数影响数据格式预览里的拆分提示，实时刷新 */
['fwSendMaxPts'].forEach(id => {
  const el = $('#' + id);
  if(el) el.addEventListener('input', renderFwFmtSoon);
});
updateFwSendEst();
$('#fwMqttVer').addEventListener('change', () => { syncFwMqttSessionDefault(); applyFwProto(fwProtoNow); renderFwFmtSoon(); });
$('#fwMqttClean').addEventListener('change', () => { syncFwMqttSessionDefault(); renderFwFmtSoon(); });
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
  const syncing = typeof fwLiveIs === 'function' && fwLiveIs();
  toast(`目标「${r.t.name}」参数已保存` + (syncing ? '，正在同步到网关…' : ''));
});
/* 检查表单：只做本地字段校验，不写模型、不改连接状态。
   网络可达性由「网络连通检测」调用网关后端真实探测，避免按钮名让人误以为已经连上。
   结果写进表单顶部结果条并保留，失败时滚到并聚焦出问题的字段，不用靠 3 秒就消失的 toast。 */
$('#fwTest').addEventListener('click', () => {
  const bar = $('#fwTestBar');
  const r = validateFwForm();
  clearFwFormError();
  if(!r.ok){
    bar.className = 'fw-testbar err';
    bar.textContent = r.msg + '。改完后再点一次「校验配置」。';
    bar.hidden = false;
    fwMarkField(r.field, r.msg);
    return;
  }
  bar.className = 'fw-testbar ok';
  bar.textContent = `「${r.name}」配置校验通过：${r.proto} ${r.host}:${r.port}。此项只校验字段与格式，网络可达性请点「连通性检测」。`;
  bar.hidden = false;
});
/* 网络连通检测：调用网关后端对当前表单的 host:port 做真实 TCP 连接探测
   （DNS 解析 + TCP 三次握手，非 ICMP Ping，不发送业务载荷）。
   演示模式没有后端，只提示切换实时模式，不伪造连通结果；修改表单/切换目标时
   通过 fwConnSeq 丢弃过期回调。 */
$('#fwPing').addEventListener('click', async () => {
  const bar = $('#fwTestBar'), btn = $('#fwPing');
  if(!bar || !btn || btn.disabled) return;
  const host = $('#fwHost').value.trim();
  const port = $('#fwPort').value.trim();
  clearFwFormError();
  if(!host || !isFwHostText(host) || !hostOk(port)){
    const field = (!host || !isFwHostText(host)) ? 'fwHost' : 'fwPort';
    const msg = !host ? '主机地址不能为空'
      : !isFwHostText(host) ? '主机地址需为 IPv4 / [IPv6] / 域名，如 192.168.1.200 或 [::1]'
      : '端口号必须是 1-65535 的数字';
    bar.className = 'fw-testbar err';
    bar.textContent = msg + '。请先填写正确的目标 IP / 域名与端口。';
    bar.hidden = false;
    fwMarkField(field, msg);
    return;
  }
  if(typeof GwApi === 'undefined' || GwApi.mode !== 'live'){
    bar.className = 'fw-testbar';
    bar.textContent = `演示模式未连接网关后端，无法对 ${host}:${port} 发起真实 TCP 检测。切换到实时模式后再试。`;
    bar.hidden = false;
    return;
  }
  const seq = ++fwConnSeq;
  btn.disabled = true;
  bar.className = 'fw-testbar busy';
  bar.textContent = `正在检测 ${host}:${port} 网络连通性（DNS 解析 + TCP 连接）…`;
  bar.hidden = false;
  let res;
  try{
    res = await GwApi.testNorthConnectivity(host, Number(port));
  }catch(err){
    if(seq !== fwConnSeq) return;
    btn.disabled = false;
    bar.className = 'fw-testbar err';
    bar.textContent = `连通性检测未完成：${(err && err.message) || '请求失败'}。请确认网关后端在线并已登录。`;
    return;
  }
  if(seq !== fwConnSeq) return;
  btn.disabled = false;
  if(host !== $('#fwHost').value.trim() || port !== $('#fwPort').value.trim()) return;
  if(!res || typeof res !== 'object'){
    bar.className = 'fw-testbar err';
    bar.textContent = '连通性检测返回了无法识别的结果。';
    return;
  }
  const resolved = Array.isArray(res.resolved_addresses) ? res.resolved_addresses.join('、') : '';
  const latency = Number.isFinite(Number(res.latency_ms)) ? Number(res.latency_ms) : 0;
  if(res.ok){
    const connected = res.connected_address || `${host}:${port}`;
    bar.className = 'fw-testbar ok';
    bar.textContent = `网络连通 · ${host}:${port} · 实际连接 ${connected} · 耗时 ${latency} ms`
      + (resolved ? ` · 解析地址 ${resolved}` : '') + '。仅验证 TCP 可达性，不包含登录认证与业务校验。';
  }else{
    bar.className = 'fw-testbar err';
    bar.textContent = `无法连接 ${host}:${port}：${res.error || '目标不可达'}（耗时 ${latency} ms）`
      + (resolved ? ` · 已解析到 ${resolved}` : '') + '。';
  }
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
    /* 修改地址 / 端口后，正在进行的连通检测结果已过期：丢弃回调并复位按钮 */
    fwConnSeq++;
    const connBtn = $('#fwPing');
    if(connBtn) connBtn.disabled = false;
    refreshFwDirty();
    clearFwFormError();
    const bar = $('#fwTestBar');
    if(bar) bar.hidden = true;
  });
});
/* 规则表单任意改动都同步「未保存」标记（字段很多，统一挂在表单上） */
$('#fwRuleForm').addEventListener('input', () => { syncFrDirty(); if(typeof frClearErr === 'function') frClearErr(); });
$('#fwRuleForm').addEventListener('change', () => { syncFrDirty(); if(typeof frClearErr === 'function') frClearErr(); });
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
    while(n && !n.classList.contains('fp-fsec') && !n.classList.contains('fw-testbar') && !n.classList.contains('fp-pgroup') && !n.classList.contains('fw-subsec-group')){
      n.style.display = closed ? 'none' : '';
      n = n.nextElementSibling;
    }
  };
  const toggle = () => setClosed(!sec.classList.contains('closed'));
  if(/高级设置|断点续传|反向控制/.test(sec.textContent)) setClosed(true);
  sec.addEventListener('click', toggle);
  sec.addEventListener('keydown', e => {
    if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); toggle(); }
  });
});
