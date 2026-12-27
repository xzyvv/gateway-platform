/* 拆分自 workbench.js：新建采集链路、对象面板事件绑定与树层级线收尾 */
/* ===== 新建采集链路：一次创建驱动 + 通道 + 设备 ===== */
let linkDoneDev = null;
function emptyTemplateNameForProto(proto){
  const code = protoCodeOf(proto);
  if(code === 'modbus') return '空模板_Modbus';
  if(code === 'dlt645') return '空模板_DLT645';
  if(code === 'cjt188') return '空模板_CJT188';
  return '空模板_' + String(code || '').toUpperCase();
}
function linkUsedDriverNames(){
  return new Set(Object.values(driverConfigs).map(c => c && c.name).filter(Boolean));
}
/* 后端驱动按协议派生且协议唯一：同一协议只能有一个驱动，新建链路不能凭同一协议再建第二个驱动 */
function existingDriverOfProto(proto){
  return Object.keys(driverConfigs).find(k => driverConfigs[k] && driverConfigs[k].proto === proto) || '';
}
function nextLinkDriverName(proto){
  const used = linkUsedDriverNames();
  if(!used.has(proto)) return proto;
  let n = 2;
  while(used.has(proto + ' ' + n)) n++;
  return proto + ' ' + n;
}
function linkChannelUsedNames(){
  const used = new Set();
  Object.keys(channelConfigs).forEach(id => {
    const c = channelConfigs[id] || {};
    [id, c.name, c.label, c.serial && c.serial.port].forEach(v => {
      const s = String(v || '').trim();
      if(s){ used.add(s); used.add(s.toLowerCase()); }
    });
  });
  return used;
}
function nextLinkChannelName(net){
  const used = linkChannelUsedNames();
  const base = net ? 'ETH' : 'COM';
  for(let n = 1; n <= 999; n++){
    const cand = base + n;
    if(!used.has(cand) && !used.has(cand.toLowerCase())) return cand;
  }
  return base + Date.now();
}
function nextLinkDeviceName(){
  const used = new Set(Object.values(deviceMeta).map(m => m && m.name).filter(Boolean));
  for(let n = 1; n <= 999; n++){
    const cand = `设备 ${n} · 新设备`;
    if(!used.has(cand)) return cand;
  }
  return '新设备 ' + Date.now();
}
function linkDriverLabel(proto){
  if(linkCtx && linkCtx.mode === 'existing' && driverConfigs[linkCtx.drvId]) return drvNameOf(linkCtx.drvId);
  return ($('#drvName') && $('#drvName').value.trim()) || proto || '—';
}
function syncLinkStaticLabels(){
  if(!linkCtx) return;
  updateObjBlockSummaries();
}
function populateLinkOwner(){
  const sel = $('#newLinkOwner'); if(!sel) return;
  let html = '<option value="__new__">新建驱动</option>';
  Object.keys(driverConfigs).forEach(id => {
    const c = driverConfigs[id] || {};
    html += `<option value="${escHtml(id)}">${escHtml(c.name || id)}（${escHtml(c.proto || drvProtoOf(id))}）</option>`;
  });
  sel.innerHTML = html;
  sel.value = (linkCtx && linkCtx.mode === 'existing' && driverConfigs[linkCtx.drvId]) ? linkCtx.drvId : '__new__';
}
function fillLinkDriverNew(proto){
  drvCreating = true; curDrvId = null; curDrvRow = null;
  const same = existingDriverOfProto(proto);
  const sameName = same ? ((driverConfigs[same] && driverConfigs[same].name) || same) : '';
  const note = $('#drvNote');
  if(note){
    note.textContent = same
      ? `协议「${proto}」已存在驱动「${sameName}」：同一协议只能有一个驱动，无法再新建。请将归属驱动改为「${sameName}」以新增通道，或切换为其它协议。`
      : '新建链路将同时创建该驱动；协议、名称与采集参数可在下方确认。';
  }
  const sel = $('#drvProto'); drvProtoOptions(sel); sel.value = proto; sel.disabled = true;
  setVal('#drvName', same ? sameName : nextLinkDriverName(proto));
  setVal('#drvEnabled', '启用');
  applyDrvLiveFieldGuards();
  const blk = $('#objDrvBlock'); if(blk) blk.hidden = false;
}
function fillLinkDriverExisting(drvId){
  const row = drvRowOf(drvId);
  if(!fillDrvFields(drvId, false, row)) return false;
  return true;
}
function fillLinkChannel(proto){
  curChId = '__new__'; chCreateDrv = '__link__';
  const a = typeof protoAdapterMeta === 'function' ? protoAdapterMeta(proto) : {};
  const net = !!(PROTO_ADAPTER[proto] && PROTO_ADAPTER[proto].network);
  const chName = nextLinkChannelName(net);
  $('#mProtoNote').textContent = protoNote(proto, net ? 'network' : 'serial');
  setVal('#mChDrv', linkDriverLabel(proto));
  setVal('#mChName', chName);
  setVal('#chEnabled', '启用');
  setVal('#mPort', chName);
  const portSel = $('#mPort');
  if(portSel && !$$('#mPort option').some(o => o.value === chName)){
    const o = document.createElement('option'); o.textContent = chName; portSel.appendChild(o);
    portSel.value = chName;
  }
  setVal('#mBaud', '9600'); setVal('#mData', '8'); setVal('#mStop', '1');
  setVal('#mParity', '无(None)');
  setVal('#mIp', '127.0.0.1'); setVal('#mPortNo', a.defaultPort || '502');
  setVal('#chTimeout', a.defaultTimeoutMs || DRV_ACQ_DEFAULT.timeout);
  setVal('#chRetry', DRV_ACQ_DEFAULT.retry); setVal('#chGap', DRV_ACQ_DEFAULT.gap);
  setVal('#mEndpoint', a.endpointMode === 'endpoint' ? (a.defaultEndpoint || `opc.tcp://127.0.0.1:${a.defaultPort || '4840'}`) : '');
  setVal('#mRack', '0'); setVal('#mSlot', '2'); setVal('#mAsduLen', ''); setVal('#mChVariant', '');
  $('#mSerialSec').style.display = net ? 'none' : '';
  $('#mNetSec').style.display = net ? '' : 'none';
  applyChProtoFields(proto, net ? 'network' : 'serial');
  applyChLiveFieldGuards(true);
  if(wbIsLive()){
    const note = $('#mProtoNote');
    if(note) note.textContent = protoNote(proto, net ? 'network' : 'serial') + (net
      ? ' 实时模式：通道名将作为后端总线标识（唯一）；超时、重试次数与重试间隔会写入该总线。'
      : ' 实时模式：串口通道名即本机 COM 口，需系统存在且未被占用；超时、重试次数与重试间隔会写入该总线。');
  }
  const blk = $('#objChBlock'); if(blk) blk.hidden = false;
}
function populateLinkTemplate(proto){
  const sel = $('#newLinkTemplate'); if(!sel) return;
  const code = protoCodeOf(proto);
  const list = (typeof pointTemplates !== 'undefined' ? pointTemplates : []).filter(t => t && String(t.proto || 'modbus') === code);
  const emptyName = emptyTemplateNameForProto(proto);
  const emptyTpl = list.find(t => t.name === emptyName) || list.find(t => /^空模板/.test(t.name || ''));
  let html = '<option value="">不使用模板（仅默认测点）</option>';
  list.forEach(t => { html += `<option value="${escHtml(t.id)}">${escHtml(t.name)}</option>`; });
  sel.innerHTML = html;
  sel.value = emptyTpl ? emptyTpl.id : '';
  linkCtx.templateObj = emptyTpl || null;
  linkCtx.templateIsEmpty = !emptyTpl || /^空模板/.test(emptyTpl.name || '');
  const tplSel = linkCtx.templateObj;
  const tplNote = $('#devNote');
  if(tplNote) tplNote.textContent = '随采集链路一并创建；设备将自动套用空模板，保存后可继续新增测点。'
    + (tplSel && !linkCtx.templateIsEmpty ? ` 已选模板：${tplSel.name}` : '');
}
function templateMeterType(tpl, proto){
  if(tpl){
    if(tpl.meterType && METER_TYPES.indexOf(tpl.meterType) >= 0 && tpl.meterType !== '其它') return tpl.meterType;
    const nm = String(tpl.name || '');
    if(/水表/.test(nm)) return '水表';
    if(/燃气|气表/.test(nm)) return '气表';
    if(/热量|热表/.test(nm)) return '热量表';
    if(/电表|电能|电力|DSSD|DDSF|DTSU|DTSD/.test(nm)) return '电表';
  }
  return defaultMeterType(protoCodeOf(proto));
}
function templateRatioVal(tpl, key){
  const n = Number(tpl && tpl[key]);
  return isFinite(n) && n > 0 ? String(n) : '1';
}
function applyLinkTemplateMeter(){
  if(!linkCtx) return;
  const proto = linkCtx.mode === 'existing' ? drvProtoOf(linkCtx.drvId) : (($('#newLinkProto') && $('#newLinkProto').value) || linkCtx.proto);
  const tpl = linkCtx.templateObj;
  setVal('#devMeter', templateMeterType(tpl, proto));
  setVal('#devPt', templateRatioVal(tpl, 'pt'));
  setVal('#devCt', templateRatioVal(tpl, 'ct'));
  updateDevRatio();
}
function fillLinkDevice(proto){
  devTargetCh = null; devEditId = null;
  const code = protoCodeOf(proto);
  const a = PROTO_ADAPTER[proto] || {};
  const net = !!a.network;
  const chName = ($('#mChName') && $('#mChName').value.trim()) || '—';
  $('#devFormTitle').textContent = '新建设备';
  $('#devNote').textContent = '随采集链路一并创建；设备将自动套用空模板，保存后可继续新增测点。'
    + (linkCtx && linkCtx.templateObj && !linkCtx.templateIsEmpty ? ` 已选模板：${linkCtx.templateObj.name}` : '');
  setVal('#devName', nextLinkDeviceName());
  const freeAddr = nextFreeAddr('__link_new_ch__', net);
  setVal('#devAddr', freeAddr || '1');
  $('#devAddrLabel').textContent = isNativeProto(code) ? '设备地址' : '从站地址';
  setVal('#devProto', proto);
  setVal('#devCh', chName);
  setVal('#devEnabled', '启用');
  setVal('#devId', nextDevId());
  const tpl = linkCtx && linkCtx.templateObj;
  setVal('#devMeter', templateMeterType(tpl, proto));
  setVal('#devPt', templateRatioVal(tpl, 'pt')); setVal('#devCt', templateRatioVal(tpl, 'ct'));
  updateDevRatio();
  applyDevFormLiveState(null);
  const blk = $('#objDevBlock'); if(blk) blk.hidden = false;
}
function openNewLinkModal(opts){
  if(linkBusy) return;
  if(!wbConfirmBeforeObjOpen('新建采集链路')) return;
  const selDrv = $('#tree .tree-row.drv.sel');
  const reqDrv = opts && opts.drvId && driverConfigs[opts.drvId] ? opts.drvId : '';
  let drvId = reqDrv || (selDrv && driverConfigs[selDrv.dataset.drv] ? selDrv.dataset.drv : '');
  /* 未选中已有驱动时默认 Modbus TCP：不依赖本机串口硬件，开箱即可创建成功；需要串口时再切换协议 */
  const proto = drvId ? drvProtoOf(drvId) : 'Modbus TCP';
  /* 默认协议已有驱动时直接归入该驱动，避免“新建驱动”保存后按协议派生又被合并回已有驱动 */
  if(!drvId){
    const same = existingDriverOfProto(proto);
    if(same) drvId = same;
  }
  linkCtx = {mode: drvId ? 'existing' : 'new', drvId, proto, templateObj:null, templateIsEmpty:true};
  objCtx = {kind:'link', devExplicit:true};
  setCreateLinkUi(true);
  drvProtoOptions($('#newLinkProto'));
  $('#newLinkProto').value = proto;
  $('#newLinkProto').disabled = !!drvId;
  populateLinkOwner();
  if(drvId) fillLinkDriverExisting(drvId); else fillLinkDriverNew(proto);
  fillLinkChannel(proto);
  populateLinkTemplate(proto);
  fillLinkDevice(proto);
  syncLinkStaticLabels();
  showUnifiedObjForm('link');
  const title = $('#objFormTitle'); if(title) title.textContent = '新建采集链路';
  const tag = $('#objKindTag'); if(tag) tag.textContent = '新建';
  renderObjTopo();
  snapObjBlocks();
  setTimeout(() => {
    const el = linkCtx && linkCtx.mode === 'new' ? $('#drvName') : $('#mChName');
    if(el && !el.disabled) el.focus();
  }, 0);
}
function linkValidationError(msg, sel){
  $$('#objForm .bad').forEach(el => el.classList.remove('bad'));
  if(sel){
    const el = $(sel);
    if(el){
      const blk = el.closest('.obj-block'); if(blk) setObjBlockCollapsed(blk.id, false);
      el.classList.add('bad');
      try{ el.focus(); }catch(e){}
      try{ el.scrollIntoView({block:'center'}); }catch(e){}
    }
  }
  toast(msg);
  return false;
}
function validateLinkForm(){
  if(!linkCtx) return {ok:false, msg:'请先打开新建采集链路', sel:''};
  const proto = linkCtx.mode === 'existing' ? drvProtoOf(linkCtx.drvId) : (($('#newLinkProto') && $('#newLinkProto').value) || linkCtx.proto);
  const pa = PROTO_ADAPTER[proto];
  if(!pa) return {ok:false, msg:'请选择有效的协议类型', sel:'#newLinkProto'};
  const net = !!pa.network;
  const drvName = $('#drvName').value.trim();
  if(!drvName) return {ok:false, msg:'驱动名称不能为空', sel:'#drvName'};
  if(linkCtx.mode === 'new'){
    const same = existingDriverOfProto(proto);
    if(same){
      const sameName = (driverConfigs[same] && driverConfigs[same].name) || same;
      return {ok:false, msg:`协议「${proto}」已存在驱动「${sameName}」，同一协议只能有一个驱动；请将归属驱动改为该已有驱动，或选择其它协议`, sel:'#newLinkProto'};
    }
  }
  if(linkCtx.mode === 'existing'){
    if(!driverConfigs[linkCtx.drvId]) return {ok:false, msg:'所选归属驱动不存在，请重新选择', sel:'#newLinkOwner'};
    if(Object.keys(driverConfigs).some(k => k !== linkCtx.drvId && driverConfigs[k] && driverConfigs[k].name === drvName))
      return {ok:false, msg:'已存在同名驱动「' + drvName + '」，请换一个名称', sel:'#drvName'};
  }else if(Object.values(driverConfigs).some(c => c && c.name === drvName)){
    return {ok:false, msg:'已存在同名驱动「' + drvName + '」，请换一个名称', sel:'#drvName'};
  }
  const chName = $('#mChName').value.trim();
  if(!chName) return {ok:false, msg:'通道名称不能为空', sel:'#mChName'};
  if(wbIsLive()){
    /* 与 applyChFormSave 同口径：网口通道名是自定义总线标识；串口通道名就是串口路径
       （/dev/ttyUSB0、COM12 等），不能按标识符限制，否则实时模式无法新建串口链路 */
    const nameOk = net
      ? /^[A-Za-z0-9_.-]{1,48}$/.test(chName)
      : /^[^\s]{1,128}$/.test(chName);
    if(!nameOk){
      return {ok:false, msg: net
        ? '实时模式：通道名将作为后端总线 port_name，只能包含字母、数字、点、下划线、短横线（1~48 位）'
        : '实时模式：串口通道名称将作为后端串口路径，不能为空或包含空白（1~128 位）', sel:'#mChName'};
    }
  }
  const dupCh = Object.keys(channelConfigs).some(id => {
    const c = channelConfigs[id];
    return id === chName || (c && c.name === chName);
  });
  if(dupCh) return {ok:false, msg:'已存在同名通道「' + chName + '」，请换一个名称', sel:'#mChName'};
  const badCh = validateChForm(net, proto);
  if(badCh){
    const sel = /IP|主机/.test(badCh) ? '#mIp' : /端口/.test(badCh) ? '#mPortNo'
      : /端点/.test(badCh) ? '#mEndpoint' : /超时/.test(badCh) ? '#chTimeout'
        : /重试间隔/.test(badCh) ? '#chGap' : /重试次数/.test(badCh) ? '#chRetry'
          : /机架/.test(badCh) ? '#mRack' : /槽号/.test(badCh) ? '#mSlot' : '#mChName';
    return {ok:false, msg:badCh, sel};
  }
  const tplId = $('#newLinkTemplate').value;
  const tpl = tplId ? (pointTemplates || []).find(t => t.id === tplId) : null;
  if(tplId && !tpl) return {ok:false, msg:'所选设备模板不存在，请重新选择', sel:'#newLinkTemplate'};
  if(tpl && String(tpl.proto || 'modbus') !== protoCodeOf(proto))
    return {ok:false, msg:'所选设备模板与当前协议不匹配，请重新选择', sel:'#newLinkTemplate'};
  const devName = $('#devName').value.trim();
  if(!devName) return {ok:false, msg:'设备名称不能为空', sel:'#devName'};
  if(Object.values(deviceMeta).some(m => m && m.name === devName))
    return {ok:false, msg:'已存在同名设备「' + devName + '」，请换一个名称', sel:'#devName'};
  const devCode = $('#devId').value.trim() || nextDevId();
  const devErr = checkDevId(devCode, null);
  if(devErr) return {ok:false, msg:devErr, sel:'#devId'};
  const meterType = $('#devMeter').value;
  if(METER_TYPES.indexOf(meterType) < 0) return {ok:false, msg:'计量类型不在支持范围内', sel:'#devMeter'};
  const ptVal = $('#devPt').value.trim() || '1';
  const ctVal = $('#devCt').value.trim() || '1';
  const isRatio = v => /^\d+(\.\d+)?$/.test(v) && Number(v) > 0;
  if(!isRatio(ptVal) || !isRatio(ctVal))
    return {ok:false, msg:'PT / CT 变比必须是大于 0 的数字', sel:!isRatio(ptVal) ? '#devPt' : '#devCt'};
  const addr = $('#devAddr').value.trim() || '1';
  const code = protoCodeOf(proto);
  if(isNativeProto(code)){
    if(!addr || addr.length > 32) return {ok:false, msg:'设备地址不能为空且不超过 32 个字符', sel:'#devAddr'};
  }else{
    const n = Number(addr);
    if(!/^\d+$/.test(addr)) return {ok:false, msg:'地址必须是整数', sel:'#devAddr'};
    if(!(n >= 1 && n <= 247))
      return {ok:false, msg:'Modbus 从站地址必须在 1 ~ 247 之间', sel:'#devAddr'};
  }
  return {ok:true, proto, net, pa, tpl, tplIsEmpty:!tpl || /^空模板/.test(tpl.name || ''),
    devName, devCode, meterType, ptVal, ctVal, addr, chName};
}
function snapshotLinkModels(){
  return {
    driverConfigs: JSON.parse(JSON.stringify(driverConfigs)),
    channelConfigs: JSON.parse(JSON.stringify(channelConfigs)),
    deviceMeta: JSON.parse(JSON.stringify(deviceMeta)),
    devicePoints: JSON.parse(JSON.stringify(devicePoints)),
    selDev: (($('#tree .tree-row.dev.sel') || {}).dataset || {}).dev || ''
  };
}
function restoreLinkModels(snap){
  if(!snap) return;
  const swap = (target, src) => {
    Object.keys(target).forEach(k => delete target[k]);
    Object.assign(target, JSON.parse(JSON.stringify(src || {})));
  };
  swap(driverConfigs, snap.driverConfigs);
  swap(channelConfigs, snap.channelConfigs);
  swap(deviceMeta, snap.deviceMeta);
  swap(devicePoints, snap.devicePoints);
  if(typeof renderTree === 'function') renderTree();
  if(snap.selDev){
    const row = $(`#tree .tree-row.dev[data-dev="${snap.selDev}"]`);
    if(row){
      $$('#tree .tree-row').forEach(x => x.classList.remove('sel'));
      row.classList.add('sel');
    }
  }
  refreshTreeLines();
  if(typeof applyTreeDots === 'function') applyTreeDots();
  if(typeof syncStatus === 'function') syncStatus();
}
function selectLinkDeviceRow(devId){
  const row = $(`#tree .tree-row.dev[data-dev="${devId}"]`);
  if(!row) return null;
  expandTreeTo(row);
  $$('#tree .tree-row').forEach(x => x.classList.remove('sel'));
  row.classList.add('sel');
  rememberDevSel(devId);
  refreshTreeLines();
  return row;
}
function showLinkDone(devId, info){
  linkDoneDev = devId;
  const m = deviceMeta[devId] || {};
  const chName = chNameOf(m.chId) || m.ch || info.chName || '—';
  const text = `已创建驱动「${drvNameOf(m.drv)}」→ 通道「${chName}」→ 设备「${m.name || info.devName}」。`
    + (info.tpl && !info.tplIsEmpty ? ` 设备模板「${info.tpl.name}」已应用。` : ' 已生成默认测点。')
    + ' 可以继续为该设备新增测点，或返回测点表。';
  const el = $('#linkDoneText'); if(el) el.textContent = text;
  const modal = $('#linkDoneModal');
  if(modal){ modal.classList.add('open'); modal.setAttribute('aria-hidden', 'false'); }
}
function closeLinkDone(){
  const modal = $('#linkDoneModal');
  if(modal){ modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); }
}
async function submitLinkForm(){
  if(linkBusy || !linkCtx) return;
  $$('#objForm .bad').forEach(el => el.classList.remove('bad'));
  const v = validateLinkForm();
  if(!v.ok){ linkValidationError(v.msg, v.sel); return; }
  linkBusy = true;
  const btn = $('#objSave');
  const oldTxt = btn ? btn.textContent : '';
  if(btn){ btn.disabled = true; btn.textContent = '创建中…'; }
  const live = wbIsLive();
  /* 本地模式同样先留快照：后续任一步失败都能把已建出的驱动/通道一并回滚，避免半成品 */
  const snap = snapshotLinkModels();
  let devId = '';
  try{
    /* 1) 驱动：新建或更新归属已有驱动的采集参数 */
    let driverId = '';
    if(linkCtx.mode === 'new'){
      const dr = createDriverFromModal(true);
      if(!dr.ok) throw new Error(dr.msg || '驱动创建失败');
      driverId = dr.id;
    }else{
      driverId = linkCtx.drvId;
    }
    /* 2) 通道：复用统一表单的通道创建逻辑 */
    curChId = '__new__'; chCreateDrv = driverId;
    const ch = applyChFormSave();
    if(!ch.ok) throw new Error(ch.msg || '通道创建失败');
    const chId = ch.id;
    /* 3) 设备：复用统一表单的设备创建逻辑，模板信息由 linkCtx 带入 */
    linkCtx.templateObj = v.tpl || null;
    linkCtx.templateIsEmpty = v.tplIsEmpty;
    devTargetCh = chId; devEditId = null;
    const dv = applyDevFormSave();
    if(!dv.ok) throw new Error(dv.msg || '设备创建失败');
    devId = dv.devId;
    if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.cancelScheduledPush) GwLiveBridge.cancelScheduledPush();
    if(live){
      /* 实时模式：一次整包提交（新总线触发 validate → POST /api/config），失败则整体回滚 */
      const res = await GwLiveBridge.pushConfig();
      if(!res || !res.ok){
        throw new Error((res && res.msg) || '写入网关失败');
      }
      /* 成功后从后端重建模型：规范化驱动分组并取回模板展开点位 */
      if(GwLiveBridge.pull){ try{ await GwLiveBridge.pull(); }catch(e){} }
    }
    const addNow = !!($('#newLinkAddPoint') && $('#newLinkAddPoint').checked);
    const tplInfo = {tpl:v.tpl, tplIsEmpty:v.tplIsEmpty, chName:v.chName, devName:v.devName};
    linkCtx = null;
    linkBusy = false;
    selectLinkDeviceRow(devId);
    closeUnifiedObjForm();
    selectLinkDeviceRow(devId);
    toast(`采集链路已创建：驱动「${drvNameOf((deviceMeta[devId] || {}).drv)}」→ 通道「${v.chName}」→ 设备「${v.devName}」`);
    if(addNow){
      if(deviceMeta[devId]) addPoint(devId);
    }else{
      showLinkDone(devId, tplInfo);
    }
  }catch(err){
    if(snap){
      restoreLinkModels(snap);
      if(live && typeof GwLiveBridge !== 'undefined' && GwLiveBridge.clearPushFailed) GwLiveBridge.clearPushFailed();
    }
    linkValidationError('创建采集链路失败：' + ((err && err.message) || '未知错误') + (snap ? '（已回滚，表单输入已保留）' : ''), '');
  }finally{
    linkBusy = false;
    if(btn){ btn.disabled = false; btn.textContent = (linkCtx && linkCtx.mode) ? '创建并保存' : (oldTxt || '保存并应用'); }
  }
}

/* 新建采集链路表单联动 */
const linkProtoSel = $('#newLinkProto');
if(linkProtoSel) linkProtoSel.addEventListener('change', () => {
  if(!linkCtx || linkCtx.mode !== 'new') return;
  const proto = linkProtoSel.value;
  linkCtx.proto = proto;
  const drvProtoEl = $('#drvProto'); if(drvProtoEl) drvProtoEl.value = proto;
  fillLinkDriverNew(proto);
  fillLinkChannel(proto);
  populateLinkTemplate(proto);
  fillLinkDevice(proto);
  syncLinkStaticLabels();
  renderObjTopo();
});
const linkOwnerSel = $('#newLinkOwner');
if(linkOwnerSel) linkOwnerSel.addEventListener('change', () => {
  if(!linkCtx) return;
  const val = linkOwnerSel.value;
  if(val === '__new__'){
    linkCtx.mode = 'new'; linkCtx.drvId = '';
    if(linkProtoSel){ linkProtoSel.disabled = false; linkProtoSel.value = linkCtx.proto; }
    fillLinkDriverNew(linkCtx.proto);
  }else{
    if(!driverConfigs[val]){ toast('所选归属驱动不存在'); populateLinkOwner(); return; }
    linkCtx.mode = 'existing'; linkCtx.drvId = val; linkCtx.proto = drvProtoOf(val);
    if(linkProtoSel){ linkProtoSel.value = linkCtx.proto; linkProtoSel.disabled = true; }
    fillLinkDriverExisting(val);
  }
  fillLinkChannel(linkCtx.proto);
  populateLinkTemplate(linkCtx.proto);
  fillLinkDevice(linkCtx.proto);
  syncLinkStaticLabels();
  renderObjTopo();
});
const linkTplSel = $('#newLinkTemplate');
if(linkTplSel) linkTplSel.addEventListener('change', () => {
  if(!linkCtx) return;
  const tpl = (pointTemplates || []).find(t => t.id === linkTplSel.value) || null;
  linkCtx.templateObj = tpl;
  linkCtx.templateIsEmpty = !tpl || /^空模板/.test(tpl.name || '');
  applyLinkTemplateMeter();
  const note = $('#devNote');
  if(note) note.textContent = '随采集链路一并创建；设备将自动套用空模板，保存后可继续新增测点。'
    + (tpl && !linkCtx.templateIsEmpty ? ` 已选模板：${tpl.name}` : '');
});
['#mChName', '#devName', '#drvName'].forEach(sel => {
  const el = $(sel);
  if(el) el.addEventListener('input', () => { if(linkCtx) syncLinkStaticLabels(); });
});
const linkDoneAddBtn = $('#linkDoneAdd');
if(linkDoneAddBtn) linkDoneAddBtn.addEventListener('click', () => {
  const id = linkDoneDev; closeLinkDone();
  if(id && deviceMeta[id]) addPoint(id);
});
['#linkDoneFinish', '#linkDoneX'].forEach(sel => {
  const el = $(sel);
  if(el) el.addEventListener('click', closeLinkDone);
});
const linkDoneModalEl = $('#linkDoneModal');
if(linkDoneModalEl) linkDoneModalEl.addEventListener('click', e => {
  if(e.target === linkDoneModalEl) closeLinkDone();
});

/* 统一面板：块头兄弟对象切换 */
const objChPickEl = $('#objChPick');
if(objChPickEl) objChPickEl.addEventListener('change', () => switchObjChannel(objChPickEl.value));
const objDevPickEl = $('#objDevPick');
if(objDevPickEl) objDevPickEl.addEventListener('change', () => switchObjDevice(objDevPickEl.value));

/* 统一对象面板：只应用有改动的块，先整体校验再按 驱动 → 通道 → 设备 顺序写入，最后统一关闭与提示 */
$('#objCancel').addEventListener('click', closeUnifiedObjForm);
let objSaving = false;
$('#objSave').addEventListener('click', async () => {
  if(objSaving) return;
  if(linkCtx){ submitLinkForm(); return; }
  const live = typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive();
  const retryPush = live && !!GwLiveBridge.pushFailed;
  const drvDirty = !blockHidden('objDrvBlock') && (drvCreating || blockSig('objDrvBlock') !== objBlockSnap.drv);
  const chDirty = !blockHidden('objChBlock') && (curChId === '__new__' || blockSig('objChBlock') !== objBlockSnap.ch);
  const devDirty = !blockHidden('objDevBlock') && (!devEditId || objCtx.devExplicit || blockSig('objDevBlock') !== objBlockSnap.dev);
  if(!drvDirty && !chDirty && !devDirty && !retryPush){ toast('未检测到需要保存的修改'); return; }
  if(drvDirty){
    const bad = validateDrvForm();
    if(bad){ setObjBlockCollapsed('objDrvBlock', false); toast(bad); return; }
  }
  if(chDirty){
    let bad = '';
    if(curChId === '__new__'){
      const proto = drvProtoOf(chCreateDrv);
      bad = validateChForm(!!PROTO_ADAPTER[proto].network, proto);
    }else{
      const c = channelConfigs[curChId];
      bad = c ? validateChForm(c.mode === 'network', c.proto) : '未找到该通道的配置';
    }
    if(bad){ setObjBlockCollapsed('objChBlock', false); toast(bad); return; }
  }
  if(devDirty){
    const v = validateDevForm();
    if(!v.ok){ setObjBlockCollapsed('objDevBlock', false); toast(v.msg); return; }
  }
  const btn = $('#objSave'), oldTxt = btn ? btn.textContent : '';
  /* 写入前留模型/对象面板状态快照：push 失败时回滚本地模型，面板保留用户输入与脏状态 */
  const snap = live ? snapshotLinkModels() : null;
  const prevObjState = live ? {
    drvCreating, curDrvId, curChId, chCreateDrv, devEditId, devTargetCh,
    objKind: objCtx.kind, devExplicit: objCtx.devExplicit
  } : null;
  objSaving = true;
  if(btn){ btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    const msgs = [];
    if(drvDirty){
      const r = applyDrvFormSave();
      if(!r.ok){ toast(r.msg || '驱动参数保存失败'); return; }
      msgs.push(r.msg);
    }
    if(chDirty){
      const r = applyChFormSave();
      if(!r.ok){ toast(r.msg || '通道参数保存失败'); return; }
      msgs.push(r.msg);
    }
    if(devDirty){
      const r = applyDevFormSave();
      if(!r.ok){ toast(r.msg || '设备参数保存失败'); return; }
      msgs.push(r.msg);
    }
    if(live){
      GwLiveBridge.cancelScheduledPush();
      const res = await GwLiveBridge.pushConfig();
      if(!res || !res.ok){
        /* 写入失败：回滚已应用到本地模型的修改，保留面板与未保存脏状态；
           否则「放弃修改」无法撤销本地模型，后续其它保存会把未落盘配置一并推给网关。 */
        if(snap && prevObjState){
          restoreLinkModels(snap);
          drvCreating = prevObjState.drvCreating;
          curDrvId = prevObjState.curDrvId;
          curChId = prevObjState.curChId;
          chCreateDrv = prevObjState.chCreateDrv;
          devEditId = prevObjState.devEditId;
          devTargetCh = prevObjState.devTargetCh;
          objCtx.kind = prevObjState.objKind;
          objCtx.devExplicit = prevObjState.devExplicit;
          curDrvRow = curDrvId ? $(`#tree .tree-row.drv[data-drv="${curDrvId}"]`) : null;
          if(typeof renderObjTopo === 'function') renderObjTopo();
          if(typeof syncStatus === 'function') syncStatus();
        }
        return;
      }
      closeUnifiedObjForm();
      if(!res.changed && msgs.length) toast(msgs.length === 1 ? msgs[0] : '参数已保存');
      return;
    }
    closeUnifiedObjForm();
    if(msgs.length === 1) toast(msgs[0]);
    else toast('驱动、通道、设备参数已保存，正在写入网关…');
  } finally {
    objSaving = false;
    if(btn){ btn.disabled = false; btn.textContent = oldTxt; }
  }
});
const objTopoEl = $('#objTopo');
if(objTopoEl) objTopoEl.addEventListener('click', e => {
  const seg = e.target.closest('[data-obj-focus]'); if(!seg) return;
  focusObjBlock(seg.dataset.objFocus);
});
const objFormEl = $('#objForm');
if(objFormEl){
  objFormEl.addEventListener('input', e => {
    const isName = e.target && (e.target.id === 'drvName' || e.target.id === 'mChName' || e.target.id === 'devName');
    if(isName){
      renderObjTopo();
      if(linkCtx) syncLinkStaticLabels();
      updateObjPickOptionLabels();
    }else{
      updateObjBlockSummaries();
    }
  });
  objFormEl.addEventListener('change', () => { updateObjBlockSummaries(); });
  objFormEl.addEventListener('click', e => {
    const head = e.target.closest('.obj-block-head'); if(!head) return;
    const blk = head.closest('.obj-block'); if(!blk) return;
    if(e.target.closest('.obj-block-toggle')){
      setObjBlockCollapsed(blk.id, !blk.classList.contains('collapsed'));
      return;
    }
    if(e.target.closest('select, input, button, a, label, .obj-pick')) return;
    setObjBlockCollapsed(blk.id, !blk.classList.contains('collapsed'));
  });
}

/* 层级线收尾：每组最后一个可见子节点截短竖线，避免线拖到空白处 */
function refreshTreeLines(){
  const rows = $$('#tree .tree-row');
  /* 树行可聚焦：只给当前选中（或首个可见）行留一个 Tab 站点，其余用 ↑ / ↓ 移动 */
  roveTabIndex(rows, $('#tree .tree-row.sel'));
  rows.forEach(r => r.classList.remove('last'));
  rows.forEach((r, i) => {
    if(r.style.display === 'none') return;
    if(r.classList.contains('ch')){
      let j = i + 1, last = null;
      while(j < rows.length && !rows[j].classList.contains('ch') && !rows[j].classList.contains('drv')){
        if(rows[j].classList.contains('dev') && rows[j].style.display !== 'none') last = rows[j];
        j++;
      }
      if(last) last.classList.add('last');
    }
    if(r.classList.contains('drv')){
      let j = i + 1, last = null;
      while(j < rows.length && !rows[j].classList.contains('drv')){
        if(rows[j].classList.contains('ch') && rows[j].style.display !== 'none') last = rows[j];
        j++;
      }
      if(last) last.classList.add('last');
    }
  });
}
/* 收集某节点下方直到 stop 选择器为止的兄弟节点 */
function subtreeUntil(row, stop){
  const out = [];
  let sib = row.nextElementSibling;
  while(sib && !sib.matches(stop)){ out.push(sib); sib = sib.nextElementSibling; }
  return out;
}
