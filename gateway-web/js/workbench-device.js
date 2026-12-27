/* 拆分自 workbench.js：设备参数弹窗与设备树行同步 */
/* ===== 设备参数弹窗：新建设备 / 双击设备编辑共用 ===== */
let devTargetCh = null, devEditId = null;

/* 按数据模型刷新设备树行（名称 + 行尾地址），保留原有状态圆点 */
function syncDevRow(id, row){
  const m = deviceMeta[id]; if(!m) return;
  row = row || $(`#tree .tree-row.dev[data-dev="${id}"]`);
  if(!row) return;
  /* 圆点只表达在线 / 离线；「停用」由行级 .disabled 样式表达（淡出 + 圆点转灰） */
  const off = m.offline === true;
  /* 不能沿用旧圆点 className：离线时旧圆点已是 'dot'，沿用会让设备恢复在线后圆点永久灰色。
     与 tree-ux dotState 同口径按运行态重算（运行态未初始化时按在线 ok）。 */
  const dotCls = off ? 'dot'
    : (typeof runtime !== 'undefined' && runtime && runtime.conn
        ? (runtime.collect ? 'dot ok' : 'dot warn')
        : 'dot ok');
  const tail = off ? '离线' : (typeof isNativeProto === 'function' && isNativeProto(m.proto)
    ? `地址 ${m.addr}`
    : (m.chMode === 'network' ? `端口 ${m.addr}` : `从站 ${m.addr}`));
  row.dataset.name = m.name;
  /* 名称过长时树上是省略号，悬停给出完整设备名、设备 ID（转发出站报文用）与计量类型 */
  row.title = m.name + '（' + [m.devId ? `设备 ID：${m.devId}` : '', meterTypeOf(id)].filter(Boolean).join(' · ') + '）';
  /* m.addr 来自弹窗自由输入，整段 tail 转义后再拼 innerHTML */
  row.innerHTML = `<svg class="icon node-ico"><use href="#i-device"/></svg><span class="dev-name">${escHtml(m.name)}</span><span class="tail"><span class="${dotCls}"></span><span class="t-text">${escHtml(tail)}</span></span><button class="tree-more" type="button" title="更多操作" aria-label="更多操作">…</button>`;
  row.classList.toggle('disabled', m.enabled === '停用');
}

/* 该通道已占用的设备地址集合（串口看从站地址，网络看端口） */
function usedAddrs(chId){
  const set = new Set();
  Object.entries(deviceMeta).forEach(([id, m]) => {
    if(m.chId === chId && m.addr !== undefined && m.addr !== ''){ set.add(String(m.addr).trim()); }
  });
  return set;
}
/* 为新设备挑选空闲地址：串口从 1 起递增找空闲从站号；网络从 502 起找空闲端口 */
function nextFreeAddr(chId, isNet){
  const used = usedAddrs(chId);
  /* 非原生协议均为 Modbus（含 Modbus TCP）：设备地址是单元标识 / 从站地址，合法范围 1–247，不是 TCP 端口 */
  const start = 1;
  const max = 247;
  for(let n = start; n <= max; n++){
    if(!used.has(String(n))) return String(n);
  }
  return '';   /* 地址池耗尽，由调用方提示 */
}
/* 设备 ID：上报用的稳定编号（默认 D001、D002…），跳过已占用的号 */
function nextDevId(){
  const used = new Set(Object.values(deviceMeta).map(m => m.devId).filter(Boolean));
  let n = 1;
  while(used.has('D' + String(n).padStart(3, '0'))) n++;
  return 'D' + String(n).padStart(3, '0');
}
function checkDevId(val, selfId){
  if(!val) return '';
  /* live 模式沿用后端设备 ID（可能含点号/中文等），未改动时不做前端字符白名单校验 */
  const liveKeep = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive())
    && selfId && deviceMeta[selfId] && String(deviceMeta[selfId].devId || '') === val;
  if(!liveKeep && !/^[A-Za-z0-9_-]{1,32}$/.test(val)) return '设备 ID 只能包含字母、数字、下划线、短横线（1~32 位）';
  const dup = Object.entries(deviceMeta).some(([id, m]) => id !== selfId && String(m.devId || '') === val);
  if(dup) return `设备 ID「${val}」已被其它设备占用`;
  return '';
}
/* 计量类型下拉的唯一来源：METER_TYPES（见 model.js） */
$('#devMeter').innerHTML = METER_TYPES.map(t => `<option>${t}</option>`).join('');
/* 综合变比 = PT × CT：表单里实时回显，点位表格的「有效倍率」按它计算。
   PT / CT 始终可配置保存（用户可能先录变比、后切电表口径）；但换算口径仍由计量类型决定：
   只有电表乘变比，非电表(水/热/气表等)即便填了 PT / CT 也不参与倍率计算。 */
function updateDevRatio(){
  const ok = v => { const n = Number(v); return isFinite(n) && n > 0 ? n : 1; };
  const elec = $('#devMeter').value === '电表';
  /* 非电表不乘变比：整块计量参数（PT / CT / 综合变比）隐藏，避免无效配置与误解 */
  const ratioSec = $('#devRatioSec');
  if(ratioSec) ratioSec.hidden = !elec;
  const ratioEl = $('#devRatio');
  const ratioText = fmtScale(ok($('#devPt').value) * ok($('#devCt').value));
  if(ratioEl){ if(ratioEl.tagName === 'INPUT') ratioEl.value = ratioText; else ratioEl.textContent = ratioText; }
  $('#devRatioHint').textContent = elec
    ? '电压类只乘 PT、电流类只乘 CT、功率 / 电能类乘 PT×CT，功率因数等不乘变比；无互感器的设备两项保持 1'
    : `当前计量类型为「${$('#devMeter').value}」：PT / CT 可填并保存，但只有「电表」参与倍率换算；切回「电表」后按 PT×CT 生效`;
}
$('#devPt').addEventListener('input', updateDevRatio);
$('#devCt').addEventListener('input', updateDevRatio);
$('#devMeter').addEventListener('change', updateDevRatio);
function fillDevFields(chId, editId){
  devTargetCh = chId || null;
  devEditId = editId || null;
  if(devEditId){
    const m = deviceMeta[editId]; if(!m) return false;
    const c = channelConfigs[m.chId] || {};
    const unbound = wbIsLive() && String(editId).indexOf('__unbound__') === 0;
    $('#devFormTitle').textContent = unbound ? '转为真实设备' : '设备参数';
    $('#devNote').textContent = `所属驱动：${drvNameOf(m.drv)} · 通道：${chNameOf(m.chId) || c.name || m.ch}；协议与通道由拓扑决定，不可在此修改。`;
    if(unbound){
      /* 未绑定设备是直配点位聚合分组：允许编辑并保存为真实设备，保存时自动绑定该总线全部直配测点 */
      const defName = String(m.name || '').replace(/^未绑定设备\s*·\s*/, '') || '新设备';
      setVal('#devName', defName);
      setVal('#devAddr', nextFreeAddr(m.chId, m.chMode === 'network'));
      setVal('#devProto', m.protoName || m.drv);
      setVal('#devCh', chNameOf(m.chId) || c.name || m.ch);
      setVal('#devEnabled', '启用');
      setVal('#devId', nextDevId());
      setVal('#devMeter', defaultMeterType(m.proto));
      setVal('#devPt', '1');
      setVal('#devCt', '1');
    }else{
      setVal('#devName', m.name);
      setVal('#devAddr', m.addr || '1');
      setVal('#devProto', m.protoName || m.drv);
      setVal('#devCh', chNameOf(m.chId) || c.name || m.ch);
      setVal('#devEnabled', m.enabled || '启用');
      setVal('#devId', m.devId || '');
      setVal('#devMeter', meterTypeOf(editId));
      setVal('#devPt', m.pt || '1');
      setVal('#devCt', m.ct || '1');
    }
    updateDevRatio();
    $('#devAddrLabel').textContent = isNativeProto(m.proto) ? '设备地址' : '从站地址';
    applyDevFormLiveState(editId);
  }else{
    const c = channelConfigs[chId] || {};
    const proto = c.proto || 'Modbus RTU';
    const net = c.mode === 'network';
    const chName = c.name || c.label || (net ? '网络通道' : '串口通道');
    $('#devFormTitle').textContent = '新建设备';
    $('#devNote').textContent = `将添加到「${chName}」，协议由通道决定：${proto}。`;
    setVal('#devName', `设备 ${$$('#tree .tree-row.dev').length + 1} · 新设备`);
    /* 地址取该通道内的空闲号，避免与已有设备重复（此前按设备总数 +1 / 直接复用端口号） */
    const freeAddr = nextFreeAddr(chId, net);
    setVal('#devAddr', freeAddr || '1');
    $('#devAddrLabel').textContent = isNativeProto(protoCodeOf(proto)) ? '设备地址' : '从站地址';
    setVal('#devProto', proto);
    setVal('#devCh', chName);
    setVal('#devEnabled', '启用');
    setVal('#devId', nextDevId());
    /* 计量类型按协议预填：DL/T 645 → 电表，其余 → 其它（Modbus 上既有电表也有水表，猜不得） */
    setVal('#devMeter', defaultMeterType(protoCodeOf(proto)));
    setVal('#devPt', '1');
    setVal('#devCt', '1');
    updateDevRatio();
    applyDevFormLiveState(null);
  }
  const blk = $('#objDevBlock'); if(blk) blk.hidden = false;
  return true;
}
function openDevModal(chId, editId){
  if(!wbConfirmBeforeObjOpen('切换对象')) return;
  objCtx.devExplicit = !!editId;
  if(!fillDevFields(chId, editId)){ hideBlock('objDevBlock'); return; }
  const useChId = editId ? (deviceMeta[editId] && deviceMeta[editId].chId) : chId;
  if(useChId){
    const c = channelConfigs[useChId];
    if(c){
      fillChFields(useChId, null, null);
      const dk = drvKeyOfChannel(c);
      const dr = dk ? drvRowOf(dk) : null;
      if(dr) fillDrvFields(dk, false, dr); else hideBlock('objDrvBlock');
    }else{ hideBlock('objChBlock'); hideBlock('objDrvBlock'); }
  }else{ hideBlock('objChBlock'); hideBlock('objDrvBlock'); }
  showUnifiedObjForm('dev');
  setTimeout(() => $('#devName').focus(), 0);
}

/* 实时模式设备参数收敛：后端 DeviceConfig 无启停字段，隐藏避免假保存；
   未绑定设备是直配点位聚合分组，保存时自动转为真实设备并绑定该总线直配测点。 */
function applyDevFormLiveState(editId){
  const live = wbIsLive();
  const form = $('#objDevBlock');
  if(!form) return;
  const hide = (sel, h) => { const el = $(sel); if(el) el.hidden = !!h; };
  hide('#devIdFld', live);
  /* 计量类型已落盘到 DeviceConfig：live 下可见可改；PT / CT 仅电表显示，由 updateDevRatio 控制 */
  hide('#devMeterFld', false);
  hide('#devStateWrap', live);
  const unbound = !!(live && editId && String(editId).indexOf('__unbound__') === 0);
  const note = $('#devNote');
  if(unbound){
    if(note){
      note.classList.add('obj-note-warn');
      note.textContent = '「未绑定设备」是未填写所属设备（device_id 为空）的直配点位聚合分组，不是网关设备记录；保存后将自动创建真实设备，并把该通道下全部直配测点绑定到它，之后可继续修改设备信息与计量参数。';
    }
    $$('#objDevBlock input, #objDevBlock select').forEach(el => { el.disabled = false; });
    return;
  }
  if(note) note.classList.remove('obj-note-warn');
  $$('#objDevBlock input, #objDevBlock select').forEach(el => { el.disabled = false; });
  if(live && note){
    const base = note.textContent.split(' 实时模式：')[0];
    note.textContent = base + (editId
      ? ' 实时模式：设备名称、地址、计量类型与 PT / CT 会写回网关设备记录；协议与通道由拓扑决定；计量类型为「电表」时变比按点位单位生效。'
      : ' 实时模式：新建设备将写入网关（自动套用空模板）；设备标识由网关生成，计量类型与 PT / CT 会随设备落盘。');
  }
}
function closeDevModal(){
  devTargetCh = null; devEditId = null;
  showPointView();
}
$('#devCancel').addEventListener('click', closeDevModal);

function readDevFormData(){
  const unboundConvert = wbIsLive() && devEditId && String(devEditId).indexOf('__unbound__') === 0;
  const name = $('#devName').value.trim() || '新设备';
  const addr = $('#devAddr').value.trim() || '1';
  const devCode = $('#devId').value.trim() || nextDevId();
  const meterType = $('#devMeter').value;
  const ptVal = $('#devPt').value.trim() || '1';
  const ctVal = $('#devCt').value.trim() || '1';
  const isNetCh = devEditId
    ? deviceMeta[devEditId]?.chMode === 'network'
    : (channelConfigs[devTargetCh] || {}).mode === 'network';
  const editProtoCode = devEditId ? (deviceMeta[devEditId]?.proto || '') : protoCodeOf((channelConfigs[devTargetCh] || {}).proto);
  return {unboundConvert, name, addr, devCode, meterType, ptVal, ctVal, isNetCh, editProtoCode, nativeDev: isNativeProto(editProtoCode)};
}
function validateDevForm(){
  const d = readDevFormData();
  /* 设备 ID：留空自动编号；跨设备唯一，避免上报到平台时混号 */
  const devErr = checkDevId(d.devCode, devEditId);
  if(devErr){ $('#devId').classList.add('bad'); return {ok:false, msg:devErr}; }
  $('#devId').classList.remove('bad');
  /* 计量类型：非电表不乘变比，白名单外的值不入库（导入文件同理） */
  if(METER_TYPES.indexOf(d.meterType) < 0) return {ok:false, msg:'计量类型不在支持范围内'};
  /* 变比：> 0 的数字，留空按 1 处理（无互感器）；任何计量类型都可填并保存，是否参与换算由 meterType 决定 */
  const isRatio = v => /^\d+(\.\d+)?$/.test(v) && Number(v) > 0;
  if(!isRatio(d.ptVal) || !isRatio(d.ctVal)) return {ok:false, msg:'PT / CT 变比必须是大于 0 的数字'};
  /* 地址校验：Modbus / 仪表沿用数字区间；6 种原生协议的设备地址仅作标识，允许任意短字符串 */
  if(d.nativeDev){
    if(!d.addr || d.addr.length > 32) return {ok:false, msg:'设备地址不能为空且不超过 32 个字符'};
  }else{
    const addrValue = Number(d.addr);
    if(!/^\d+$/.test(d.addr)) return {ok:false, msg:'地址必须是整数'};
    if(!(addrValue >= 1 && addrValue <= 247)){
      return {ok:false, msg:'Modbus 从站地址必须在 1 ~ 247 之间'};
    }
  }
  /* 同通道内地址唯一性校验：Modbus 从站地址重复会导致采集串台 */
  const dupKey = devEditId ? devEditId : '__new__';
  const dup = Object.entries(deviceMeta).find(([id, m]) =>
    id !== dupKey && m.chId === (devEditId ? deviceMeta[devEditId].chId : devTargetCh)
    && String(m.addr).trim() === d.addr);
  if(dup){
    const chLabel = channelConfigs[dup[1].chId]?.name || '该通道';
    return {ok:false, msg:`地址「${d.addr}」已被「${dup[1].name}」占用（通道 ${chLabel}），请换一个`};
  }
  return {ok:true, data:d};
}
function applyDevFormSave(){
  const v = validateDevForm();
  if(!v.ok) return {ok:false, msg:v.msg};
  const {unboundConvert, name, addr, devCode, meterType, ptVal, ctVal} = v.data;
  /* 打开设备弹窗意味着离开当前抽屉，草稿作废 */
  pendingPoint = null;
  if(devEditId){
    const m = deviceMeta[devEditId]; if(!m) return {ok:false, msg:'未找到该设备的配置'};
    if(unboundConvert){
      /* 直配点位聚合分组 → 真实设备：新建设备记录并接管该总线全部直配测点，
         live-bridge 差异规划会先 device.create 再批量 point.update 绑定 device_id。 */
      const newId = 'dev' + Date.now();
      const newMeta = {
        devId: devCode, meterType, pt: ptVal, ct: ctVal,
        drv: m.drv, protoName: m.protoName, chId: m.chId, ch: m.ch, chMode: m.chMode,
        name, proto: m.proto, addr, enabled: $('#devEnabled').value
      };
      const pts = devicePoints[devEditId] || [];
      deviceMeta[newId] = newMeta;
      devicePoints[newId] = pts;
      delete deviceMeta[devEditId];
      delete devicePoints[devEditId];
      const row = $(`#tree .tree-row.dev[data-dev="${devEditId}"]`);
      if(row){
        row.dataset.dev = newId;
        syncDevRow(newId, row);
      }
      if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
      if(row){
        $$('#tree .tree-row').forEach(x => x.classList.remove('sel'));
        row.classList.add('sel');
      }
      renderPoints(newId);
      refreshTreeLines();
      return {ok:true, msg:`设备「${name}」已创建并绑定 ${pts.length} 个直配测点，正在写入网关…`, devId:newId};
    }
    m.name = name; m.addr = addr; m.enabled = $('#devEnabled').value; m.devId = devCode;
    m.meterType = meterType; m.pt = ptVal; m.ct = ctVal;
    if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
    syncDevRow(devEditId);
    updateCrumb();   /* 设备改名后，面包屑要跟着变 */
    /* 变比变化会改变表格里的「有效倍率」列，正在看这台设备就立刻重绘 */
    const shownRow = $('#pointRows tr[data-dev]');
    if(shownRow && shownRow.dataset.dev === devEditId) renderPoints(devEditId);
    return {ok:true, msg: wbIsLive() ? `设备「${name}」参数已更新，正在写入网关…` : `设备「${name}」参数已保存`, devId:devEditId};
  }
  if(!devTargetCh) return {ok:false, msg:'未选择通道'};
  const chRow = $(`#tree .tree-row.ch[data-ch="${devTargetCh}"]`);
  const c = channelConfigs[devTargetCh] || {};
  const protoCode = protoCodeOf(c.proto);
  const id = 'dev' + Date.now();
  const newMeta = { devId: devCode, meterType, pt: ptVal, ct: ctVal, drv: c.drv || c.proto, protoName: c.proto, chId: devTargetCh, ch: c.label || c.name || '通道', chMode: c.mode, name, proto: protoCode, addr, enabled: $('#devEnabled').value };
  const linkTpl = (linkCtx && linkCtx.templateObj) ? linkCtx.templateObj : null;
  const linkUseTpl = !!(linkTpl && !linkCtx.templateIsEmpty);
  if(linkTpl) newMeta.template = linkTpl.name;
  deviceMeta[id] = newMeta;
  if(linkUseTpl){
    /* 新建采集链路选了非空模板：实时模式交给后端按模板展开；本地模式直接铺模板点位 */
    devicePoints[id] = [];
    if(!wbIsLive() && typeof applyTemplateToDevice === 'function') applyTemplateToDevice(linkTpl, id);
    if(typeof ensurePids === 'function') ensurePids(id);
  }else{
    /* 原生协议点位地址由用户按协议填写，不再预置 Modbus/DI 默认点，避免空地址导致后端校验失败 */
    const defaultDi = protoCode === 'dlt645'
      ? '00000000'
      : (protoCode === 'cjt188'
        ? ((typeof cjt188DiLenFor === 'function' && cjt188DiLenFor(newMeta) === 4) ? '0001' : '00000000000001')
        : '00000001');
    devicePoints[id] = isNativeProto(protoCode)
      ? []
      : (protoCode === 'modbus'
        ? [P('读取测试','1','—','Boolean','1','r','新建设备默认点位',{addr:'0000H'})]
        : [P('读取测试','1','—','Boolean','1','r','新建设备默认点位',{di:defaultDi})]);
    /* 新设备默认测点必须补 pid：live-bridge 序列化会把无 pid 的点位当成模板展开占位跳过，
       否则界面有默认测点但后端永远不创建，刷新后消失 */
    if(typeof ensurePids === 'function') ensurePids(id);
  }
  const row = document.createElement('div');
  row.className = 'tree-row dev';
  row.dataset.dev = id;
  syncDevRow(id, row);
  const kids = subtreeUntil(chRow, '.tree-row.ch, .tree-row.drv').filter(x => x.classList.contains('dev'));
  if(kids.length) kids[kids.length - 1].after(row); else chRow.after(row);
  c.devices = (c.devices || 0) + 1;
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  $$('#tree .tree-row').forEach(x => x.classList.remove('sel'));
  row.classList.add('sel');
  renderPoints(id);
  refreshTreeLines();
  return {ok:true, msg: wbIsLive() ? `设备「${name}」已创建，正在写入网关…` : `设备「${name}」已创建`, devId:id};
}
$('#devSave').addEventListener('click', () => {
  const r = applyDevFormSave();
  if(!r.ok){ if(r.msg) toast(r.msg); return; }
  closeDevModal();
  toast(r.msg);
});
