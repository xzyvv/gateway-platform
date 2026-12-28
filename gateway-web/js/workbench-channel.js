/* 拆分自 workbench.js：通道配置模型、对象参数面板上下文与通道参数弹窗 */
/* 通道配置数据：双击树中的通道节点编辑，保存后同步左侧通道参数表单 */
const channelConfigs = {
  com1: {proto:'CJ/T 188-2018',   mode:'serial',  name:'C1',         label:'C1',         devices:2,
    serial:{port:'COM1', baud:'9600', data:'8', parity:'无(None)', stop:'1', flow:'无'},
    network:{ip:'127.0.0.1', port:'502', timeout:'1000', redIp:'127.0.0.1', redPort:'502'}},
  com2: {proto:'Modbus RTU', mode:'serial',  name:'C2',         label:'C2',         devices:1,
    serial:{port:'COM2', baud:'9600', data:'8', parity:'无(None)', stop:'1', flow:'无'},
    network:{ip:'127.0.0.1', port:'502', timeout:'1000', redIp:'127.0.0.1', redPort:'502'}},
  com3: {proto:'DL/T 645-2007',   mode:'serial',  name:'C3',         label:'C3',         devices:1,
    serial:{port:'COM3', baud:'9600', data:'8', parity:'无(None)', stop:'1', flow:'无'},
    network:{ip:'127.0.0.1', port:'502', timeout:'1000', redIp:'127.0.0.1', redPort:'502'}},
  eth0: {proto:'Modbus TCP', mode:'network', name:'Channel_1',  label:'Channel_1',  devices:1,
    serial:{port:'COM4', baud:'9600', data:'8', parity:'无(None)', stop:'1', flow:'无'},
    network:{ip:'192.168.1.100', port:'502', timeout:'1000', redIp:'192.168.1.101', redPort:'502'}}
};
const setVal = (sel,val) => {
  const el = $(sel); if(!el) return;
  if(el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') el.value = val;
  else el.textContent = val;
};
/* 通道 / 设备弹窗的字段校验：弹窗输入是外部边界，先校验再写模型 */
const isIpv4Text = s => {
  const a = String(s).trim().split('.');
  return a.length === 4 && a.every(x => /^\d{1,3}$/.test(x) && Number(x) <= 255);
};
const isPortText = s => /^\d{1,5}$/.test(String(s).trim()) && Number(s) >= 1 && Number(s) <= 65535;
function validateChForm(net, proto){
  if(!$('#mChName').value.trim()) return '通道名称不能为空';
  const to = $('#chTimeout').value.trim();
  if(!/^\d+$/.test(to) || Number(to) < 1) return '超时时间必须是正整数（毫秒）';
  const rt = $('#chRetry').value.trim();
  if(!/^\d+$/.test(rt)) return '重试次数必须是非负整数';
  const gap = $('#chGap').value.trim();
  if(!/^\d+$/.test(gap) || Number(gap) < 1) return '重试间隔必须是正整数（毫秒）';
  if(!net) return null;
  const a = (typeof protoAdapterMeta === 'function' ? protoAdapterMeta(proto) : {});
  if(a.endpointMode === 'endpoint'){
    const ep = $('#mEndpoint').value.trim();
    if(!/^opc\.tcp:\/\/[^\s/:]+:\d{1,5}(?:\/\S*)?$/i.test(ep)) return 'OPC UA 端点格式应为 opc.tcp://主机:端口，如 opc.tcp://192.168.1.10:4840';
    const pm = ep.match(/:(\d{1,5})(?:\/|$)/);
    if(pm && !isPortText(pm[1])) return 'OPC UA 端口号必须是 1 ~ 65535 的整数';
  }else{
    const host = $('#mIp').value.trim();
    const hostOk = isIpv4Text(host) || (a.backend && a.backend !== 'modbus'
      && /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host));
    if(!hostOk) return (a.backend && a.backend !== 'modbus')
      ? '主机地址必须是合法的 IP 或主机名，如 192.168.1.100'
      : 'IP 地址必须是合法的 IPv4 地址，如 192.168.1.100';
    if(!isPortText($('#mPortNo').value)) return '端口号必须是 1 ~ 65535 的整数';
    if(a.backend === 's7comm'){
      const rack = $('#mRack').value.trim(), slot = $('#mSlot').value.trim();
      if(!/^\d{1,3}$/.test(rack) || Number(rack) > 7) return 'S7 机架号必须是 0 ~ 7 的整数';
      if(!/^\d{1,3}$/.test(slot) || Number(slot) > 31) return 'S7 槽号必须是 0 ~ 31 的整数';
    }
  }
  return null;
}
/* 按协议切换通道表单的协议专属字段：OPC UA 用完整端点，S7 显示机架/槽，IEC104 显示 ASDU 长度，MC 显示帧格式 */
function applyChProtoFields(proto, mode){
  const a = (typeof protoAdapterMeta === 'function' ? protoAdapterMeta(proto) : {});
  const net = mode === 'network';
  const endpoint = net && a.endpointMode === 'endpoint';
  const show = (sel, on) => { const el = $(sel); if(el) el.hidden = !on; };
  show('#mIpFld', net && !endpoint);
  show('#mPortNoFld', net && !endpoint);
  show('#mEndpointFld', endpoint);
  show('#mRackFld', net && a.backend === 's7comm');
  show('#mSlotFld', net && a.backend === 's7comm');
  show('#mAsduFld', net && a.backend === 'iec104');
  show('#mVariantFld', net && a.backend === 'mc');
  show('#mOpcHint', endpoint && !!a.opcNoAuthForm);
}
function applyChForm(id){
  const c = channelConfigs[id]; if(!c) return;
  curChProto = c.proto;
}
let curChId = null, chCreateDrv = null;   /* curChId === '__new__' 表示新建通道 */
/* 统一对象参数面板上下文：记录本次从哪个节点打开、设备块是否显式编辑、各块打开时快照 */
let objCtx = {kind:'', devExplicit:false};
let objBlockSnap = {drv:'', ch:'', dev:''};
/* 新建采集链路上下文：mode = new（新建驱动）/ existing（归属已有驱动） */
let linkCtx = null;
let linkBusy = false;
function hideBlock(id){ const el = $('#' + id); if(el) el.hidden = true; }
function blockHidden(id){ const el = $('#' + id); return !el || el.hidden; }
function blockSig(id){
  const el = $('#' + id); if(!el) return '';
  return $$('#' + id + ' input, #' + id + ' select, #' + id + ' textarea')
    .filter(x => !x.hasAttribute('data-obj-nav'))
    .map(x => x.id + '=' + (x.type === 'checkbox' ? (x.checked ? '1' : '0') : x.value)).join('&');
}
function snapObjBlocks(){ objBlockSnap = {drv:blockSig('objDrvBlock'), ch:blockSig('objChBlock'), dev:blockSig('objDevBlock')}; }
const OBJ_BLOCK_IDS = {drv:'objDrvBlock', ch:'objChBlock', dev:'objDevBlock'};
function setObjBlockCollapsed(id, collapsed){
  const blk = $('#' + id); if(!blk) return;
  blk.classList.toggle('collapsed', !!collapsed);
  const btn = blk.querySelector('.obj-block-toggle');
  if(btn) btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  syncObjTopoActive();
}
function syncObjTopoActive(){
  $$('#objTopo [data-obj-focus]').forEach(btn => {
    const blk = $('#' + (OBJ_BLOCK_IDS[btn.dataset.objFocus] || ''));
    btn.classList.toggle('active', !!(blk && !blk.hidden && !blk.classList.contains('collapsed')));
  });
}
/* 打开对象面板时只展开当前对象块，其余块折叠为摘要行；新建链路需要同时确认三块，全部展开 */
function focusObjBlock(kind){
  if(kind === 'link'){
    ['objDrvBlock','objChBlock','objDevBlock'].forEach(id => { if(!blockHidden(id)) setObjBlockCollapsed(id, false); });
    return;
  }
  const target = OBJ_BLOCK_IDS[kind] || '';
  ['objDrvBlock','objChBlock','objDevBlock'].forEach(id => {
    const blk = $('#' + id); if(!blk || blk.hidden) return;
    setObjBlockCollapsed(id, id !== target);
  });
}
function driverScaleText(drvKey){
  if(!drvKey || drvCreating) return '';
  const chCount = Object.keys(channelConfigs).filter(id => (drvKeyOfChannel(channelConfigs[id]) || '') === drvKey).length;
  const devCount = Object.keys(deviceMeta).filter(id => {
    const m = deviceMeta[id];
    return m && (drvKeyOfChannel(channelConfigs[m.chId]) || '') === drvKey;
  }).length;
  return `通道 ${chCount} · 设备 ${devCount}`;
}
/* 折叠后的块头摘要：只读信息（协议/下挂规模/地址/时序/计量类型）集中在这里，展开时不占表单格 */
function updateObjBlockSummaries(){
  const put = (id, txt) => { const el = $('#' + id); if(el) el.textContent = txt || ''; };
  if(!blockHidden('objDrvBlock')){
    const proto = ($('#drvProto') && $('#drvProto').value) || (curDrvId ? drvNameOf(curDrvId) : '');
    const drvKey = curChId && curChId !== '__new__' ? (drvKeyOfChannel(channelConfigs[curChId]) || curDrvId) : curDrvId;
    const scale = driverScaleText(drvKey) || ((drvCreating || linkCtx) ? '新建' : '');
    put('objDrvSummary', [proto, scale].filter(Boolean).join(' · '));
  }
  if(!blockHidden('objChBlock')){
    const name = ($('#mChName') && $('#mChName').value.trim()) || '—';
    const c = curChId && curChId !== '__new__' ? channelConfigs[curChId] : null;
    let addr = '';
    if(c){
      if(c.mode === 'network'){
        const a = typeof protoAdapterMeta === 'function' ? protoAdapterMeta(c.proto) : {};
        if(a.endpointMode === 'endpoint') addr = ($('#mEndpoint') && $('#mEndpoint').value.trim()) || (c.network && c.network.endpoint) || '';
        else addr = (($('#mIp') && $('#mIp').value.trim()) || (c.network && c.network.ip) || '') + ':' + (($('#mPortNo') && $('#mPortNo').value.trim()) || (c.network && c.network.port) || '');
      }else{
        addr = [($('#mPort') && $('#mPort').value) || (c.serial && c.serial.port), ($('#mBaud') && $('#mBaud').value) || (c.serial && c.serial.baud)].filter(Boolean).join(' · ');
      }
    }
    const to = ($('#chTimeout') && $('#chTimeout').value.trim()) || '';
    const rt = ($('#chRetry') && $('#chRetry').value.trim()) || '';
    const timing = (to || rt) ? `${to || '—'}ms / ${rt === '' ? '—' : rt} 次` : '';
    put('objChSummary', [name, addr || (c ? '' : '新建'), timing].filter(Boolean).join(' · '));
  }
  if(!blockHidden('objDevBlock')){
    const name = ($('#devName') && $('#devName').value.trim()) || '—';
    const addrLabel = ($('#devAddrLabel') && $('#devAddrLabel').textContent.trim()) || '从站地址';
    const addr = ($('#devAddr') && $('#devAddr').value.trim()) || '—';
    const meter = ($('#devMeter') && $('#devMeter').value) || '';
    put('objDevSummary', [name, `${addrLabel} ${addr}`, meter].filter(Boolean).join(' · '));
  }
}
function renderObjTopo(){
  const parts = [];
  if(!blockHidden('objDrvBlock')){
    const dn = ($('#drvName') && $('#drvName').value.trim()) || (curDrvId && driverConfigs[curDrvId] && driverConfigs[curDrvId].name) || '—';
    parts.push(`<button class="obj-topo-seg" type="button" data-obj-focus="drv" title="展开驱动块"><b>驱动</b> ${escHtml(dn)}</button>`);
  }
  if(!blockHidden('objChBlock')){
    const cn = ($('#mChName') && $('#mChName').value.trim()) || '—';
    parts.push(`<button class="obj-topo-seg" type="button" data-obj-focus="ch" title="展开通道块"><b>通道</b> ${escHtml(cn)}</button>`);
  }
  if(!blockHidden('objDevBlock')){
    const dv = ($('#devName') && $('#devName').value.trim()) || '—';
    parts.push(`<button class="obj-topo-seg" type="button" data-obj-focus="dev" title="展开设备块"><b>设备</b> ${escHtml(dv)}</button>`);
  }
  const topo = $('#objTopo');
  if(topo) topo.innerHTML = parts.length ? parts.join('<span class="obj-topo-sep">▸</span>') : '—';
  updateObjBlockSummaries();
  syncObjTopoActive();
}
/* 统一面板支持驱动下多通道、通道下多设备：在块头提供兄弟对象切换，并标注数量与作用域 */
function objSiblingChannels(){
  if(!curChId || curChId === '__new__' || !channelConfigs[curChId]) return [];
  const dk = drvKeyOfChannel(channelConfigs[curChId]) || curDrvId;
  if(!dk) return [];
  return Object.keys(channelConfigs).filter(id => (drvKeyOfChannel(channelConfigs[id]) || '') === dk);
}
function objSiblingDevices(){
  if(!curChId || curChId === '__new__') return [];
  return Object.keys(deviceMeta).filter(id => deviceMeta[id] && deviceMeta[id].chId === curChId);
}
function populateObjSiblings(){
  const link = !!linkCtx;
  const chWrap = $('#objChPickWrap'), chPick = $('#objChPick'), chLabel = $('#objChPickLabel'), chScope = $('#objChScope');
  const devWrap = $('#objDevPickWrap'), devPick = $('#objDevPick'), devLabel = $('#objDevPickLabel'), devScope = $('#objDevScope');
  const drvScope = $('#objDrvScope');
  const chs = (!link && curChId && curChId !== '__new__') ? objSiblingChannels() : [];
  const devs = (!link && curChId && curChId !== '__new__') ? objSiblingDevices() : [];
  if(chScope) chScope.textContent = chs.length ? `作用于该通道（影响其下全部 ${devs.length} 台设备）` : '作用于该通道下全部设备';
  if(devScope) devScope.textContent = '仅作用于当前设备';
  if(chWrap && chPick){
    if(chs.length > 1){
      chPick.innerHTML = chs.map(id => `<option value="${escHtml(id)}">${escHtml((channelConfigs[id] || {}).name || id)}</option>`).join('');
      chPick.value = curChId;
      if(chLabel) chLabel.textContent = `驱动下共 ${chs.length} 个通道`;
      chWrap.hidden = false;
    }else{
      chWrap.hidden = true; chPick.innerHTML = '';
    }
  }
  if(devWrap && devPick){
    if(devs.length > 1){
      devPick.innerHTML = devs.map(id => `<option value="${escHtml(id)}">${escHtml((deviceMeta[id] || {}).name || id)}</option>`).join('');
      devPick.value = devEditId || devs[0];
      if(devLabel) devLabel.textContent = `通道下共 ${devs.length} 台设备`;
      devWrap.hidden = false;
    }else{
      devWrap.hidden = true; devPick.innerHTML = '';
    }
  }
  if(drvScope){
    const drvKey = curChId && curChId !== '__new__'
      ? (drvKeyOfChannel(channelConfigs[curChId]) || curDrvId)
      : curDrvId;
    if(drvKey && !drvCreating && !link){
      const chCount = Object.keys(channelConfigs).filter(id => (drvKeyOfChannel(channelConfigs[id]) || '') === drvKey).length;
      const devCount = Object.keys(deviceMeta).filter(id => {
        const m = deviceMeta[id];
        return m && (drvKeyOfChannel(channelConfigs[m.chId]) || '') === drvKey;
      }).length;
      drvScope.textContent = `作用于该驱动下 ${chCount} 个通道 / ${devCount} 台设备`;
    }else{
      drvScope.textContent = '作用于该驱动下全部通道 / 设备';
    }
  }
}
/* 名称输入时只更新已选下拉项文字，不重建整个 option 列表（避免每次按键重建兄弟对象下拉） */
function updateObjPickOptionLabels(){
  const chPick = $('#objChPick');
  if(chPick && curChId && curChId !== '__new__' && chPick.value === curChId){
    const opt = Array.from(chPick.options).find(o => o.value === curChId);
    if(opt) opt.textContent = ($('#mChName') && $('#mChName').value.trim()) || opt.textContent;
  }
  const devPick = $('#objDevPick');
  if(devPick && devEditId && devPick.value === devEditId){
    const opt = Array.from(devPick.options).find(o => o.value === devEditId);
    if(opt) opt.textContent = ($('#devName') && $('#devName').value.trim()) || opt.textContent;
  }
}
function objPanelHasDirty(){
  if(linkCtx) return false;
  const drvDirty = !blockHidden('objDrvBlock') && (drvCreating || blockSig('objDrvBlock') !== objBlockSnap.drv);
  const chDirty = !blockHidden('objChBlock') && (curChId === '__new__' || blockSig('objChBlock') !== objBlockSnap.ch);
  const devDirty = !blockHidden('objDevBlock') && (!devEditId || blockSig('objDevBlock') !== objBlockSnap.dev);
  return drvDirty || chDirty || devDirty;
}
function resetObjPanelBaseline(){
  snapObjBlocks();
  if(typeof wbResetObjSnapshot === 'function') wbResetObjSnapshot();
}
async function switchObjChannel(newId){
  if(linkCtx || !channelConfigs[newId] || newId === curChId) return;
  if(objPanelHasDirty() && !(await gwConfirm('当前对象参数有未保存的修改，切换通道后本次编辑会丢失，确定继续？', {title:'未保存的对象参数', okText:'继续'}))){
    const pick = $('#objChPick'); if(pick) pick.value = curChId;
    return;
  }
  const keepDrv = objCtx.kind === 'drv';
  const c = channelConfigs[newId];
  fillChFields(newId, null, $(`#tree .tree-row.ch[data-ch="${newId}"]`));
  const dk = drvKeyOfChannel(c) || curDrvId;
  if(dk && fillDrvFields(dk, false, drvRowOf(dk))){} else hideBlock('objDrvBlock');
  const devId = firstDevIdOfCh(newId);
  objCtx.devExplicit = false;
  if(devId) fillDevFields(newId, devId);
  else { devEditId = null; devTargetCh = newId; hideBlock('objDevBlock'); }
  objCtx.kind = keepDrv ? 'drv' : 'ch';
  const tag = $('#objKindTag'); if(tag) tag.textContent = keepDrv ? '驱动' : '通道';
  renderObjTopo();
  populateObjSiblings();
  focusObjBlock('ch');
  resetObjPanelBaseline();
}
async function switchObjDevice(newId){
  if(linkCtx || !deviceMeta[newId] || newId === devEditId) return;
  if(objPanelHasDirty() && !(await gwConfirm('当前对象参数有未保存的修改，切换设备后本次编辑会丢失，确定继续？', {title:'未保存的对象参数', okText:'继续'}))){
    const pick = $('#objDevPick'); if(pick) pick.value = devEditId || '';
    return;
  }
  const chId = curChId;
  const c = channelConfigs[chId];
  if(!c || !fillChFields(chId, null, $(`#tree .tree-row.ch[data-ch="${chId}"]`))) return;
  const dk = drvKeyOfChannel(c) || curDrvId;
  if(dk && fillDrvFields(dk, false, drvRowOf(dk))){} else hideBlock('objDrvBlock');
  if(!fillDevFields(chId, newId)) return;
  objCtx.devExplicit = true;
  if(objCtx.kind !== 'drv'){ objCtx.kind = 'dev'; const tag = $('#objKindTag'); if(tag) tag.textContent = '设备'; }
  renderObjTopo();
  populateObjSiblings();
  focusObjBlock('dev');
  resetObjPanelBaseline();
}
function setCreateLinkUi(on){
  const form = $('#objForm');
  if(form){
    form.classList.toggle('obj-create', !!on);
  }
  const bar = $('#objCreateBar'); if(bar) bar.hidden = !on;
  const protoFld = $('#drvProtoFld'); if(protoFld) protoFld.hidden = !!on;
  const save = $('#objSave'); if(save) save.textContent = on ? '创建并保存' : '保存并应用';
  const ttl = $('#objFormTitle'); if(ttl) ttl.textContent = on ? '新建采集链路' : '对象参数';
  const tag = $('#objKindTag'); if(tag) tag.textContent = on ? '新建' : (objCtx.kind ? (({drv:'驱动', ch:'通道', dev:'设备'})[objCtx.kind] || '对象') : '对象');
}
async function showUnifiedObjForm(kind){
  objCtx.kind = kind;
  const ok = await showObjForm('unified');
  if(ok === false) return false;
  if(kind !== 'link'){
    linkCtx = null;
    setCreateLinkUi(false);
    const title = $('#objFormTitle'); if(title) title.textContent = '对象参数';
    const tag = $('#objKindTag'); if(tag) tag.textContent = ({drv:'驱动', ch:'通道', dev:'设备'})[kind] || '对象';
  }
  populateObjSiblings();
  renderObjTopo();
  focusObjBlock(kind);
  snapObjBlocks();
  return true;
}
function closeUnifiedObjForm(){
  curChId = null; chCreateDrv = null;
  curDrvId = null; curDrvRow = null; drvCreating = false;
  devTargetCh = null; devEditId = null;
  linkCtx = null; linkBusy = false;
  objCtx = {kind:'', devExplicit:false};
  objBlockSnap = {drv:'', ch:'', dev:''};
  const cw = $('#objChPickWrap'), dw = $('#objDevPickWrap');
  if(cw) cw.hidden = true; if(dw) dw.hidden = true;
  setCreateLinkUi(false);
  showPointView();
}

/* 视图切换：对象参数表单与测点表二选一（方案 C）。kind = unified；调用方负责填字段。
   外层显隐交给 `.points.obj-editing`（见 workbench.css），内部只切换当前 kind 的表单。 */
async function showObjForm(kind){
  /* 这里会强制收起抽屉并替换对象表单，未保存编辑之后无处恢复：所有直接入口统一拦一道 */
  if(typeof wbConfirmDiscardObj === 'function' && !(await wbConfirmDiscardObj('切换对象'))) return false;
  if(typeof confirmDiscardDrawer === 'function' && !(await confirmDiscardDrawer('切换到对象参数'))) return false;
  $('.points').classList.add('obj-editing');
  $$('#objBody .obj-form').forEach(f => f.style.display = f.dataset.obj === kind ? '' : 'none');
  /* 标题栏改成对象路径：否则在配设备参数时还顶着「点位配置」 */
  updateCrumb();
  /* 就地表单不再需要抽屉，收起以免挤占空间 */
  if(typeof closeDrawer === 'function') closeDrawer(true);
}
function showPointView(){
  $('.points').classList.remove('obj-editing');
  const sel = $('#tree .tree-row.dev.sel');
  if(sel && deviceMeta[sel.dataset.dev]) renderPoints(sel.dataset.dev); else clearPoints();
  if(typeof syncLogAuto === 'function') syncLogAuto();
}

function wbIsLive(){
  return typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive();
}
/* 实时模式通道表单收敛：后端 BusConfig 没有的字段直接隐藏（不摆灰掉的输入框），
   可见字段均可编辑并真实落库；已有通道改名会级联更新设备 / 测点引用。 */
function applyChLiveFieldGuards(isNew){
  const live = wbIsLive();
  const hide = (sel, h) => { const el = $(sel); if(el) el.hidden = !!h; };
  hide('#chStateWrap', live);    /* 后端总线的启用/停用无配置字段：由采集引擎管理（可用顶部暂停/恢复） */
  hide('#mPortFld', live);       /* 串口设备路径即 bus port_name，与通道名称统一由上方维护 */
  const nameEl = $('#mChName');
  if(nameEl){
    nameEl.disabled = false;
    nameEl.title = live
      ? (isNew ? '实时模式：将作为后端总线 port_name（唯一）' : '实时模式：改名会同步更新引用该总线的设备 / 测点（bus port_name）')
      : '';
  }
  if(live){
    const note = $('#mProtoNote');
    if(note){
      note.textContent = protoNote(channelConfigs[curChId]?.proto || drvProtoOf(chCreateDrv), channelConfigs[curChId]?.mode || (netOfCreate() ? 'network' : 'serial'))
        + (isNew
          ? ' 实时模式：通道名将作为后端总线标识（唯一）；超时、重试次数与重试间隔会写入该总线。'
          : ' 实时模式：通道名称可改（自动同步设备 / 测点引用）；超时、重试次数与重试间隔会写入该总线；总线启停由采集引擎管理，流控与冗余参数后端未提供，已隐藏。');
    }
  }
}
function netOfCreate(){
  const p = drvProtoOf(chCreateDrv);
  return !!(PROTO_ADAPTER[p] && PROTO_ADAPTER[p].network);
}
async function wbConfirmBeforeObjOpen(action){
  if(typeof wbConfirmDiscardObj === 'function' && !(await wbConfirmDiscardObj(action || '切换对象'))) return false;
  if(typeof confirmDiscardDrawer === 'function' && !(await confirmDiscardDrawer('切换到对象参数'))) return false;
  /* 已确认丢弃弹窗编辑后立即收起弹窗，避免 showObjForm 随后再次读到脏状态弹第二次确认 */
  if(typeof pointModalOpen === 'function' && pointModalOpen() && typeof closeDrawer === 'function') closeDrawer(true);
  return true;
}
function fillChFields(chId, createDrv, row){
  if(createDrv || chId === '__new__'){
    /* 新建通道：复用同一就地表单，按驱动协议的原生通道类型给默认值 */
    curChId = '__new__'; chCreateDrv = createDrv;
    const drvProto = drvProtoOf(createDrv);
    const a = typeof protoAdapterMeta === 'function' ? protoAdapterMeta(drvProto) : {};
    const net = !!PROTO_ADAPTER[drvProto].network, n = $$('#tree .tree-row.ch').length + 1;
    $('#chFormTitle').textContent = '新建通道';
    $('#mProtoNote').textContent = protoNote(drvProto, net ? 'network' : 'serial');
    setVal('#mChDrv', drvNameOf(createDrv));
    setVal('#mChName', net ? `ETH${n}` : `COM${n}`);
    setVal('#chEnabled', '启用');
    setVal('#mPort', `COM${n}`); setVal('#mBaud', '9600'); setVal('#mData', '8');
    setVal('#mStop', '1'); setVal('#mParity', '无(None)');
    setVal('#mIp', `192.168.1.${n}`); setVal('#mPortNo', a.defaultPort || '502');
    setVal('#chTimeout', a.defaultTimeoutMs || DRV_ACQ_DEFAULT.timeout);
    setVal('#chRetry', DRV_ACQ_DEFAULT.retry); setVal('#chGap', DRV_ACQ_DEFAULT.gap);
    setVal('#mEndpoint', a.endpointMode === 'endpoint' ? (a.defaultEndpoint || `opc.tcp://127.0.0.1:${a.defaultPort || '4840'}`) : '');
    setVal('#mRack', '0'); setVal('#mSlot', '2'); setVal('#mAsduLen', ''); setVal('#mChVariant', '');
    $('#mSerialSec').style.display = net ? 'none' : '';
    $('#mNetSec').style.display = net ? '' : 'none';
    applyChProtoFields(drvProto, net ? 'network' : 'serial');
    applyChLiveFieldGuards(true);
    const blk = $('#objChBlock'); if(blk) blk.hidden = false;
    return true;
  }
  const id = chId || (row && row.dataset.ch);
  const c = channelConfigs[id]; if(!c) return false;
  curChId = id; chCreateDrv = null;
  const net = c.mode === 'network';
  $('#chFormTitle').textContent = net ? '网口通信参数' : '串口通信参数';
  $('#mProtoNote').textContent = protoNote(c.proto, c.mode);
  /* 所属驱动：新建通道写入 c.drv，初始通道仅有 proto；两者都是驱动 key，统一取显示名 */
  setVal('#mChDrv', drvNameOf(c.drv || c.proto));
  setVal('#mChName', c.name);
  setVal('#chEnabled', c.enabled || '启用');
  if(net){
    const a = typeof protoAdapterMeta === 'function' ? protoAdapterMeta(c.proto) : {};
    setVal('#mIp', c.network.ip); setVal('#mPortNo', c.network.port);
    setVal('#mEndpoint', c.network.endpoint || (a.endpointMode === 'endpoint'
      ? (c.network.ip ? `opc.tcp://${c.network.ip}:${c.network.port || a.defaultPort || '4840'}` : (a.defaultEndpoint || '')) : ''));
    setVal('#mRack', c.network.rack || '0'); setVal('#mSlot', c.network.slot || '2');
    setVal('#mAsduLen', c.asduLen || ''); setVal('#mChVariant', c.variant || '');
  }else{
    /* 串口下拉只内置 COM1~COM10；导入/后端配置里的 /dev/ttyUSB0、COM12 等动态补一个选项，
       否则 select.value 落空，保存时会把真实串口清空。 */
    const portSel = $('#mPort');
    const portVal = c.serial && c.serial.port ? String(c.serial.port) : '';
    if(portSel && portVal && !Array.from(portSel.options).some(o => o.value === portVal)){
      const opt = document.createElement('option');
      opt.value = portVal; opt.textContent = portVal;
      portSel.appendChild(opt);
    }
    setVal('#mPort', portVal); setVal('#mBaud', c.serial.baud); setVal('#mData', c.serial.data);
    setVal('#mStop', c.serial.stop); setVal('#mParity', c.serial.parity);
  }
  /* 通信时序（通道级）：后端 BusConfig 的 timeout_ms / retry_count / retry_delay_ms */
  const timing = c.timing || {};
  const drvCfg = driverConfigs[c.drv || c.proto] || driverConfigs[c.proto] || null;
  const acq = drvAcq(drvCfg);
  setVal('#chTimeout', timing.timeout !== undefined && timing.timeout !== null && timing.timeout !== ''
    ? timing.timeout : (net && c.network.timeout ? c.network.timeout : acq.timeout));
  setVal('#chRetry', timing.retry !== undefined && timing.retry !== null && timing.retry !== '' ? timing.retry : acq.retry);
  setVal('#chGap', timing.gap !== undefined && timing.gap !== null && timing.gap !== '' ? timing.gap : acq.gap);
  $('#mSerialSec').style.display = net ? 'none' : '';
  $('#mNetSec').style.display = net ? '' : 'none';
  applyChProtoFields(c.proto, net ? 'network' : 'serial');
  applyChLiveFieldGuards(false);
  const blk = $('#objChBlock'); if(blk) blk.hidden = false;
  return true;
}
function drvRowOf(id){
  return $(`#tree .tree-row.drv[data-drv="${id}"]`)
    || $$('#tree .tree-row.drv').find(r => (r.dataset.drv || r.dataset.name.replace(/^驱动\s*/, '')) === id)
    || null;
}
function drvKeyOfChannel(c){
  if(!c) return null;
  if(driverConfigs[c.drv]) return c.drv;
  if(driverConfigs[c.proto]) return c.proto;
  return Object.keys(driverConfigs).find(k => driverConfigs[k].proto === c.proto) || null;
}
function firstDevIdOfCh(chId){
  const chRow = $(`#tree .tree-row.ch[data-ch="${chId}"]`);
  if(!chRow) return null;
  const devRow = subtreeUntil(chRow, '.tree-row.ch, .tree-row.drv').find(x => x.classList.contains('dev'));
  return devRow ? devRow.dataset.dev : null;
}
async function openChModal(row, createDrv){
  if(!(await wbConfirmBeforeObjOpen('切换对象'))) return;
  objCtx.devExplicit = false;
  if(createDrv){
    fillChFields('__new__', createDrv, null);
    const dr = drvRowOf(createDrv);
    if(dr) fillDrvFields(createDrv, false, dr); else hideBlock('objDrvBlock');
    hideBlock('objDevBlock');
    await showUnifiedObjForm('ch');
    if(!$('#mChName').disabled) setTimeout(() => $('#mChName').focus(), 0);
    return;
  }
  const id = row.dataset.ch, c = channelConfigs[id]; if(!c) return;
  fillChFields(id, null, row);
  const dk = drvKeyOfChannel(c);
  const dr = dk ? drvRowOf(dk) : null;
  if(dr) fillDrvFields(dk, false, dr); else hideBlock('objDrvBlock');
  const devId = firstDevIdOfCh(id);
  if(devId) fillDevFields(id, devId); else hideBlock('objDevBlock');
  await showUnifiedObjForm('ch');
}
function closeChModal(){ curChId = null; chCreateDrv = null; showPointView(); }
$('#modalCancel').addEventListener('click', closeChModal);
document.addEventListener('keydown', e => {
  if(e.key !== 'Escape') return;
  /* 对象参数表单的 Esc 统一交给 tree-ux 的脏检查处理，避免先关闭后漏掉未保存确认 */
  if($('.points').classList.contains('obj-editing')) return;
  if(curChId || chCreateDrv) closeChModal();
  else if(drvCreating || curDrvId) closeDrvModal();
  else if(devEditId || devTargetCh) closeDevModal();
});
/* 读取弹窗中的通道参数 */
function readChModal(c){
  c.name = $('#mChName').value.trim() || c.name;
  c.enabled = $('#chEnabled').value;
  const a = typeof protoAdapterMeta === 'function' ? protoAdapterMeta(c.proto) : {};
  if(c.mode === 'network'){
    if(a.endpointMode === 'endpoint'){
      c.network.endpoint = $('#mEndpoint').value.trim();
      const m = c.network.endpoint.match(/^opc\.tcp:\/\/([^\s/:]+)(?::(\d+))?/i);
      c.network.ip = m ? m[1] : '';
      c.network.port = (m && m[2]) ? m[2] : (a.defaultPort || '4840');
    }else{
      c.network.ip = $('#mIp').value.trim(); c.network.port = $('#mPortNo').value.trim();
      c.network.endpoint = '';
    }
    if(a.backend === 's7comm'){ c.network.rack = $('#mRack').value.trim() || '0'; c.network.slot = $('#mSlot').value.trim() || '2'; }
    if(a.backend === 'iec104') c.asduLen = $('#mAsduLen').value;
    if(a.backend === 'mc') c.variant = $('#mChVariant').value;
  }else{
    c.serial.port = $('#mPort').value; c.serial.baud = $('#mBaud').value;
    c.serial.data = $('#mData').value; c.serial.stop = $('#mStop').value;
    c.serial.parity = $('#mParity').value;
  }
  const timing = { timeout: $('#chTimeout').value.trim(), retry: $('#chRetry').value.trim(), gap: $('#chGap').value.trim() };
  c.timing = timing;
  if(c.mode === 'network') c.network.timeout = timing.timeout;
}
/* 渲染 / 更新一个通道树节点 */
function syncChRow(id, c){
  let row = $(`#tree .tree-row.ch[data-ch="${id}"]`);
  const net = c.mode === 'network';
  if(!row){
    row = document.createElement('div');
    row.className = 'tree-row ch';
    row.dataset.ch = id;
    row.innerHTML = `<svg class="icon caret"><use href="#i-chev"/></svg><svg class="icon node-ico"><use href="#i-channel"/></svg><span class="ch-label"></span><span class="tail"><span class="dot ok"></span></span><button class="tree-more" type="button" title="更多操作" aria-label="更多操作">…</button>`;
    const drvRow = $$('#tree .tree-row.drv').find(d => (d.dataset.drv || d.dataset.name.replace(/^驱动\s*/, '')) === (c.drv || c.proto));
    let anchor = null;
    if(drvRow){
      const chs = subtreeUntil(drvRow, '.tree-row.drv').filter(x => x.classList.contains('ch'));
      if(chs.length){
        const lastCh = chs[chs.length - 1];
        const lastKid = subtreeUntil(lastCh, '.tree-row.ch, .tree-row.drv').pop();
        anchor = lastKid || lastCh;   /* 插到该驱动最后一个通道的子树之后，避免插在通道与设备之间 */
      }else anchor = subtreeUntil(drvRow, '.tree-row.drv').pop() || drvRow;
    }
    if(anchor) anchor.after(row); else if(drvRow) drvRow.after(row); else $('#tree').appendChild(row);
  }
  const tail = row.querySelector('.tail'), label = row.querySelector('.ch-label');
  const phys = net ? (c.network.endpoint || `${c.network.ip}:${c.network.port}`) : `${c.serial.port} · ${c.serial.baud}`;
  /* 圆点同时考虑「通道停用」与运行态连接状态，避免断开连接后改个名就显示成已连接 */
  const dotCls = (c.enabled === '停用' || !runtime.conn) ? 'dot' : 'dot ok';
  if(label) label.textContent = c.name || (net ? '网络通道' : '串口通道');
  /* 名称过长时树上是省略号，悬停给出完整名称与物理参数 */
  row.title = `${c.name || (net ? '网络通道' : '串口通道')} · ${phys}`;
  /* IP / 端口来自弹窗自由输入，必须转义后再拼 innerHTML */
  if(tail) tail.innerHTML = `<span class="${dotCls}"></span><span class="t-text">${escHtml(phys)}</span>`;
  row.classList.toggle('disabled', c.enabled === '停用');
  row.dataset.name = `通道 ${id} ${c.name} ${net ? c.network.ip : c.serial.port}`;
}
function applyChFormSave(){
  if(!curChId) return {ok:false, msg:'未选择通道'};
  if(curChId === '__new__'){
    const drvProto = drvProtoOf(chCreateDrv);
    const a = typeof protoAdapterMeta === 'function' ? protoAdapterMeta(drvProto) : {};
    const net = !!PROTO_ADAPTER[drvProto].network;
    const bad = validateChForm(net, drvProto);
    if(bad) return {ok:false, msg:bad};
    let id = 'ch' + Date.now();
    const c = {
      proto: drvProto, drv: chCreateDrv, mode: net ? 'network' : 'serial', devices: 0,
      name: $('#mChName').value.trim() || (net ? 'ETH' : 'COM'),
      enabled: '启用',
      serial:{port:'COM1', baud:'9600', data:'8', parity:'无(None)', stop:'1', flow:'无'},
      network:{ip:'127.0.0.1', port: a.defaultPort || '502', timeout: a.defaultTimeoutMs || '3000',
        redIp:'127.0.0.1', redPort:'502', endpoint:'', rack:'0', slot:'2'},
      timing:{timeout:'3000', retry:'3', gap:'1000'},
      asduLen: '', variant: ''
    };
    readChModal(c);
    c.label = c.name;
    /* 实时模式：通道 key 必须等于后端总线 port_name，否则整包保存时新总线名是随机 ch<时间戳> 且与设备 bus 引用错位 */
    if(wbIsLive()){
      const busName = String(c.name || '').trim();
      /* 网口通道名是自定义总线标识；串口通道名就是串口路径（/dev/ttyUSB0、COM12 等），不能按标识符限制 */
      const nameOk = c.mode === 'network'
        ? /^[A-Za-z0-9_.-]{1,48}$/.test(busName)
        : /^[^\s]{1,128}$/.test(busName);
      if(!nameOk){
        return {ok:false, msg: c.mode === 'network'
          ? '实时模式：通道名将作为后端总线 port_name，只能包含字母、数字、点、下划线、短横线（1~48 位）'
          : '实时模式：串口通道名称将作为后端串口路径，不能为空或包含空白（1~128 位）'};
      }
      if(channelConfigs[busName]){
        return {ok:false, msg:'已存在同名通道（总线）「' + busName + '」'};
      }
      id = busName;
      c.name = busName;
      c.label = busName;
    }
    channelConfigs[id] = c;
    if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
    syncChRow(id, c);
    refreshTreeLines();
    syncStatus();
    curChId = id; chCreateDrv = null;
    return {ok:true, msg: wbIsLive() ? `通道「${c.name}」已创建，正在写入网关总线…` : `通道「${c.name}」已创建`, id};
  }
  const id = curChId, c = channelConfigs[id];
  if(!c) return {ok:false, msg:'未找到该通道的配置'};
  /* 先校验再写模型：非法 IP / 端口 / 端点 / S7 参数不能落库 */
  const bad = validateChForm(c.mode === 'network', c.proto);
  if(bad) return {ok:false, msg:bad};
  /* 在临时副本上读取表单并完成 live 总线名校验，全部通过后才原子写回模型；
     校验失败或取消不会污染 channelConfigs */
  const draft = JSON.parse(JSON.stringify(c));
  readChModal(draft);
  let targetId = id;
  if(wbIsLive()){
    const busName = String(draft.name || '').trim();
    const nameOk = draft.mode === 'network'
      ? /^[A-Za-z0-9_.-]{1,48}$/.test(busName)
      : /^[^\s]{1,128}$/.test(busName);
    if(!nameOk){
      return {ok:false, msg: draft.mode === 'network'
        ? '实时模式：通道名称作为后端总线标识，只能包含字母、数字、点、下划线、短横线（1~48 位）'
        : '实时模式：串口通道名称将作为后端串口路径，不能为空或包含空白（1~128 位）'};
    }
    if(busName !== id && channelConfigs[busName]){
      return {ok:false, msg:'已存在同名通道（总线）「' + busName + '」'};
    }
  }
  Object.keys(c).forEach(k => { delete c[k]; });
  Object.assign(c, draft);
  if(wbIsLive()){
    const busName = String(c.name || '').trim();
    if(busName !== id){
      /* 通道改名 = 后端 bus port_name 变化：同步迁移通道 key 及设备 / 测点引用 */
      channelConfigs[busName] = c;
      delete channelConfigs[id];
      c.name = busName; c.label = busName;
      if(c.mode !== 'network') c.serial.port = busName;
      Object.values(deviceMeta).forEach(m => {
        if(m && m.chId === id){ m.chId = busName; m.ch = busName; }
      });
      if(devTargetCh === id) devTargetCh = busName;
      const oldRow = $(`#tree .tree-row.ch[data-ch="${id}"]`);
      if(oldRow) oldRow.dataset.ch = busName;
      targetId = busName;
      curChId = busName;
    }
  }
  c.label = c.name;
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  syncChRow(targetId, c);
  updateCrumb();   /* 通道改名后，面包屑要跟着变 */
  const selDev = $('#tree .tree-row.dev.sel');
  if(selDev && deviceMeta[selDev.dataset.dev]?.chId === targetId) renderPoints(selDev.dataset.dev);
  applyChForm(targetId);
  return {ok:true, msg: wbIsLive() ? `通道「${c.name}」参数已更新，正在写入网关…` : `通道「${c.name}」参数已保存`, id: targetId};
}
$('#modalSave').addEventListener('click', () => {
  const r = applyChFormSave();
  if(!r.ok){ if(r.msg) toast(r.msg); return; }
  closeChModal();
  toast(r.msg);
});
