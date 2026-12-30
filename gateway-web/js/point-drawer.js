/* ---------- 寄存器地址查重 ----------
/* 同一设备内，**同一寄存器类型**下的寄存器地址不能重复。
   判据：设备相同 + 寄存器类型（reg）相同 + 归一化后的地址相同。
   跨寄存器类型允许同址（0xxxx 线圈 / 1xxxx 离散输入 / 3xxxx 输入寄存器 / 4xxxx 保持寄存器
   是四个互不重叠的地址区，同一个数值在不同区里指向不同的点）。
   excludeName：正在编辑的测点自身要排除，否则改一个测点会跟自己冲突。 */
function regAddrKey(reg, addr){
  const n = addrNum(addr);
  if(n === null) return null;
  return reg + '|' + n;
}
/* 找出与 (reg, addr) 冲突的测点；无冲突返回 null */
function findRegAddrConflict(devId, reg, addr, excludeName){
  const key = regAddrKey(reg, addr);
  if(key === null) return null;
  const list = devicePoints[devId] || [];
  for(const p of list){
    if(excludeName && p.name === excludeName) continue;
    if(regAddrKey(p.reg, p.addr) === key) return p;
  }
  return null;
}
/* 保存前的统一校验：地址格式 + 同设备同类型不重复。返回 null 表示通过，否则返回错误文案 */
function checkRegAddr(devId, reg, addr, excludeName){
  const rawAddr = String(addr == null ? '' : addr).trim();
  /* addrValid 把空值与展示占位符视为合法（用于可选展示场景），但 Modbus 保存必须填写真实地址 */
  if(!rawAddr || rawAddr === '—') return '寄存器地址不能为空';
  if(!addrValid(addr)){
    return addrRadix === 'dec'
      ? `寄存器地址「${addr}」不是合法的十进制数（应为 0 ~ 65535）`
      : `寄存器地址「${addr}」不是合法的十六进制数（应为 1 ~ 4 位十六进制数字，H 后缀可省略）`;
  }
  /* 查重键必须先归一化：十进制模式下输入的是十进制数，而 regAddrKey 里的 addrNum 按十六进制解析，
     直接用原始输入会把「10」当成 0x10=16，从而绕过与地址 10 的重复检查。 */
  const norm = parseAddr(addr);
  const hit = findRegAddrConflict(devId, reg, norm, excludeName);
  if(hit){
    return `寄存器地址 ${showAddr(norm)} 与测点「${hit.name}」重复：同一设备的${reg}地址不能重复`;
  }
  return null;
}
/* Modbus 地址区间校验：起始地址 + 寄存器宽度不得越过 65535（与后端 point_modbus_span_error 同口径）。
   Float 占 2 个寄存器；线圈/离散输入按位计 1 个，不受数据类型影响。 */
function modbusSpanError(reg, type, addr, rawType){
  const a = addrNum(parseAddr(addr));
  if(a === null) return '';
  const r = String(reg || '');
  const isRegister = r.indexOf('(3xxxx)') >= 0 || r.indexOf('(4xxxx)') >= 0;
  let width = 1;
  if(isRegister){
    /* 已有实时点位保留后端原始 data_type：前端 mapType 会把 u32/u64/f64 折叠成
       Word/Short/Float，若只看显示类型会把宽度算小（如 f64 实际 4 寄存器却按 2 算）。 */
    const raw = String(rawType || '').trim().toLowerCase();
    if(raw){
      if(['f64','u64','i64','double'].indexOf(raw) >= 0) width = 4;
      else if(['f32','u32','i32','float'].indexOf(raw) >= 0) width = 2;
    }else if(String(type || '') === 'Float'){
      width = 2;
    }
  }
  if(a + width > 65536){
    return `Modbus 地址区间越界：起始地址 ${a} + 宽度 ${width} 超过最大地址 65535`;
  }
  return '';
}
/* ---------- 虚拟点位（公式点位） ----------
   有些工程量不在单个寄存器里：例如安科瑞电表的「吸收有功电能二次侧」由 30064/30065
   两个 16 位寄存器拼成 32 位无符号数，工程量 = (高字 × 65536 + 低字) / 1000。
   这里把「源寄存器 + 公式」存成一个虚拟点位：它不占用寄存器地址，读数由公式算出。
   公式只支持 数字 / R1..Rn / + - * / 与括号，由本文件自己解析求值，**不使用 eval**。 */
const VIRT_REGIONS = {'0':'线圈(0xxxx)', '1':'离散输入(1xxxx)', '3':'输入寄存器(3xxxx)', '4':'保持寄存器(4xxxx)'};
const virtRegionText = addr => VIRT_REGIONS[String(addr || '')[0]] || '地址区号未识别';
/* 结果展示：最多 6 位小数，去掉浮点噪声（0.1+0.2 这类） */
const virtNum = v => String(Math.round(v * 1e6) / 1e6);
/* 公式求值：vals[i] 对应 Ri+1。返回 {ok:true,val,refs} 或 {ok:false,msg} */
function virtEval(expr, vals){
  const src = String(expr == null ? '' : expr)
    .replace(/（/g, '(').replace(/）/g, ')')
    .replace(/[×＊]/g, '*').replace(/[÷／]/g, '/')
    .replace(/＋/g, '+').replace(/[－—]/g, '-').replace(/\u3000/g, ' ');
  const list = Array.isArray(vals) ? vals : [];
  let i = 0;
  const refs = [];
  const fail = msg => { throw new Error(msg); };
  function ws(){ while(i < src.length && /\s/.test(src[i])) i++; }
  function primary(){
    ws();
    if(i >= src.length) fail('公式不完整');
    const c = src[i];
    if(c === '('){
      i++;
      const v = expression();
      ws();
      if(src[i] !== ')') fail('括号不匹配');
      i++;
      return v;
    }
    if(c === '-'){ i++; return -primary(); }
    if(c === '+'){ i++; return primary(); }
    const m = /^R(\d+)/i.exec(src.slice(i));
    if(m){
      i += m[0].length;
      const k = Number(m[1]);
      if(k < 1) fail('引用从 R1 开始，没有 R0');
      if(k > list.length) fail('公式引用了 R' + k + '，但只配置了 ' + list.length + ' 个源寄存器');
      refs.push(k);
      return Number(list[k - 1]);
    }
    const st = i;
    while(i < src.length && /[0-9.]/.test(src[i])) i++;
    if(st === i) fail('无法识别「' + c + '」');
    const n = Number(src.slice(st, i));
    if(!isFinite(n)) fail('「' + src.slice(st, i) + '」不是合法数字');
    return n;
  }
  function term(){
    let v = primary();
    for(;;){
      ws();
      const c = src[i];
      if(c !== '*' && c !== '/') return v;
      i++;
      const r = primary();
      if(c === '/' && r === 0) fail('除数不能为 0');
      v = c === '*' ? v * r : v / r;
    }
  }
  function expression(){
    let v = term();
    for(;;){
      ws();
      const c = src[i];
      if(c !== '+' && c !== '-') return v;
      i++;
      const r = term();
      v = c === '+' ? v + r : v - r;
    }
  }
  try {
    if(!src.trim()) return {ok:false, msg:'公式不能为空'};
    const val = expression();
    ws();
    if(i < src.length) fail('第 ' + (i + 1) + ' 个字符「' + src[i] + '」无法识别');
    if(!isFinite(val)) return {ok:false, msg:'计算结果不是有效数字'};
    return {ok:true, val:val, refs:refs};
  } catch(err){
    return {ok:false, msg:err.message};
  }
}
/* 虚拟点位模型：与普通点位同构，额外带 virt / expr / srcs，地址与字节序等置为 — */
function virtPoint(name, opt){
  const o = opt || {};
  return {
    name: name, val: '—', unit: '—', type: 'Float', scale: '1', perm: 'r',
    desc: o.desc || '', cmd: '—', wr: 'r',
    addr: '—', byte: '—', word: '—', di: '—', q: 'GOOD', en: o.en !== false,
    reg: '虚拟（公式）',
    virt: true, expr: o.expr || '', srcs: (o.srcs || []).slice()
  };
}
/* 抽屉里的虚拟配置：读值并校验（源寄存器地址格式 + 公式语法 + 引用序号） */
function virtCollect(){
  const srcs = $$('#dVirtSrcs .vir-src').map(e => e.value.trim()).filter(v => v !== '');
  if(!srcs.length) return {ok:false, msg:'至少需要 1 个源寄存器'};
  const bad = srcs.find(s => !/^[0134]\d{4}$/.test(s));
  if(bad) return {ok:false, msg:'源寄存器地址「' + bad + '」不合法：请填 5 位绝对地址，如 30064 / 40001'};
  const expr = $('#dVirtExpr').value.trim();
  if(!expr) return {ok:false, msg:'计算公式不能为空'};
  /* 用全 1 的占位值只做语法与引用序号校验，不受测试值影响 */
  const r = virtEval(expr, srcs.map(() => 1));
  if(!r.ok) return {ok:false, msg:'公式有误：' + r.msg};
  return {ok:true, expr:expr, srcs:srcs};
}
function markVirtError(msg){
  const box = $('#dVirtErr'); if(!box) return;
  box.textContent = msg || '';
  box.style.display = msg ? '' : 'none';
}
/* 6 种原生协议的抽屉地址校验：格式按协议做最小约束，重复按忽略大小写后精确比较 */
function nativeAddrLabelOf(proto){
  const a = (typeof protoAdapterMeta === 'function' ? protoAdapterMeta(proto) : {});
  return a.addrLabel || '协议地址';
}
/* 原生协议点位地址格式校验（纯函数，供点位抽屉与模板页共用）；合法返回空串 */
function nativeAddrFormatError(proto, raw){
  const addr = String(raw == null ? '' : raw).trim();
  const label = nativeAddrLabelOf(proto);
  if(!addr || addr === '—') return '请填写' + label;
  if(proto === 'iec101' || proto === 'iec104'){
    if(!/^\d+$/.test(addr) || Number(addr) > 16777215) return label + '必须是 0 ~ 16777215 的十进制整数';
  }else if(proto === 's7comm'){
    const s = addr.toUpperCase();
    let m, typeChar, offsetStr, bit;
    if(s.indexOf('DB') === 0){
      m = /^DB(\d+)\.DB([XBWD])(\d+)(?:\.(\d+))?$/.exec(s);
      if(!m) return 'PLC 地址格式示例：DB1.DBD0 / DB1.DBX0.1 / MW10 / I0.0';
      if(Number(m[1]) > 65535) return 'S7 DB 号必须在 0 ~ 65535 之间';
      typeChar = m[2]; offsetStr = m[3]; bit = m[4];
    }else{
      m = /^([IQM])([BWD])?(\d+)(?:\.(\d+))?$/.exec(s);
      if(!m) return 'PLC 地址格式示例：DB1.DBD0 / MW10 / I0.0';
      typeChar = m[2] || 'X'; offsetStr = m[3]; bit = m[4];
    }
    if(Number(offsetStr) > 2097151) return 'S7 字节偏移必须在 0 ~ 2097151 之间';
    if(bit !== undefined){
      if(typeChar !== 'X') return '只有位地址（DBX / I / Q / M）允许 .位号';
      if(Number(bit) > 7) return 'S7 位号必须在 0 ~ 7 之间';
    }
  }else if(proto === 'bacnet'){
    const m = /^([A-Za-z0-9_-]+):(\d+)$/.exec(addr);
    if(!m) return '对象地址格式示例：analog-input:1（对象类型:实例号）';
    const named = ['analog-input','ai','analog-output','ao','analog-value','av',
      'binary-input','bi','binary-output','bo','binary-value','bv'];
    const t = m[1].toLowerCase();
    if(named.indexOf(t) < 0 && (!/^\d+$/.test(t) || Number(t) > 1023)){
      return 'BACnet 对象类型必须为 analog-input 等标准类型或 0 ~ 1023 的数字';
    }
    if(Number(m[2]) > 4194303) return 'BACnet 实例号必须在 0 ~ 4194303 之间';
  }else if(proto === 'mc'){
    const prefixes = ['SM','SD','ZR','TN','CN','X','Y','M','L','F','V','B','D','W','R','Z','T','C'];
    const m = /^([A-Za-z]{1,2})(\d+)$/.exec(addr);
    if(!m || prefixes.indexOf(m[1].toUpperCase()) < 0) return '软元件地址示例：D100 / M10 / ZR1000';
    if(Number(m[2]) > 16777215) return '软元件编号必须在 0 ~ 16777215 之间';
  }else if(proto === 'opcua'){
    let ok = false;
    if(addr.indexOf('ns=') === 0){
      const i = addr.indexOf(';');
      if(i > 3){
        const nsPart = addr.slice(3, i), idPart = addr.slice(i + 1);
        if(/^\d+$/.test(nsPart) && Number(nsPart) <= 65535){
          if(idPart.indexOf('s=') === 0 || idPart.indexOf('g=') === 0) ok = true;
          else if(idPart.indexOf('i=') === 0 && /^\d+$/.test(idPart.slice(2))
            && Number(idPart.slice(2)) <= 4294967295) ok = true;
        }
      }
    }else{
      const i = addr.indexOf(',');
      if(i > 0){
        const nsPart = addr.slice(0, i).trim(), idPart = addr.slice(i + 1).trim();
        ok = /^\d+$/.test(nsPart) && Number(nsPart) <= 65535 && idPart !== '';
      }
    }
    if(!ok) return 'Node ID 格式示例：ns=2;s=Temperature 或 ns=2;i=1001';
  }
  return '';
}
function checkNativeAddr(devId, proto, raw, excludeName){
  const addr = String(raw == null ? '' : raw).trim();
  const err = nativeAddrFormatError(proto, addr);
  if(err) return {err:err};
  const key = addr.toLowerCase();
  const hit = (devicePoints[devId] || []).find(p => !p.virt && p.name !== excludeName
    && String(p.addr || '').trim().toLowerCase() === key);
  if(hit) return {err:'地址「' + addr + '」与测点「' + hit.name + '」重复'};
  return {ok:true, addr:addr};
}
/* P2：读写权限下拉按协议能力门控 —— 协议不支持写入时禁用「读写 / 只写」并回落「只读」 */
function applyPermOptionsForProto(proto){
  const sel = $('#dPerm'); if(!sel) return;
  const canWrite = typeof protoSupportsWrite === 'function' ? protoSupportsWrite(proto) : true;
  Array.from(sel.options).forEach(o => {
    if(o.value === '读写' || o.value === '只写') o.disabled = !canWrite;
  });
  sel.title = canWrite ? '' : '当前协议不支持写入，读写权限仅可设为「只读」';
  if(!canWrite) sel.value = '只读';
  syncWriteLimitVisibility();
}
/* 写入上下限只对可写点位有意义：只读点位隐藏整个写入保护分组，避免无效信息与误提交 */
function syncWriteLimitVisibility(){
  const sec = $('#dWriteSec'); if(!sec) return;
  const perm = ($('#dPerm') && $('#dPerm').value) || '只读';
  sec.hidden = !(perm === '读写' || perm === '只写');
}
/* 虚拟点位与普通点位的字段组切换：虚拟时隐藏数据类型 / 寄存器地址 / 倍率 / 权限 */
function applyVirtFields(on, currentType){
  const box = $('#dVirt'); if(!box) return;
  box.style.display = on ? '' : 'none';
  $$('.virt-hide').forEach(el => { el.style.display = on ? 'none' : ''; });
  if(!on) applyProtoFields(curProto, currentType);   /* 还原 Modbus / 仪表 / 原生协议字段各自的原生显隐 */
}
/* 源寄存器行：一行一个 16 位寄存器，按顺序即 R1、R2… */
function renderVirtSrcs(srcs){
  const box = $('#dVirtSrcs'); if(!box) return;
  const list = (srcs && srcs.length) ? srcs : [''];
  box.innerHTML = list.map((s, i) => `
    <div class="d-vsrc">
      <span class="d-vsrc-no">R${i + 1}</span>
      <input class="vir-src" value="${escHtml(s || '')}" placeholder="如 30064" inputmode="numeric" maxlength="5" title="${escHtml(s ? virtRegionText(s) : '')}" />
      <button class="d-vsrc-del" data-vi="${i}" title="删除该源寄存器">×</button>
    </div>`).join('');
  refreshVirtVals();
  syncDrawerDirtyTag();
}
/* 取值测试输入：数量跟随源寄存器，重新渲染时保留已填的值 */
function refreshVirtVals(){
  const box = $('#dVirtVals'); if(!box) return;
  const prev = $$('#dVirtVals .vir-test').map(e => e.value);
  const n = Math.max(1, $$('#dVirtSrcs .vir-src').length);
  box.innerHTML = Array.from({length:n}, (_, i) => `
    <div class="d-vsrc">
      <span class="d-vsrc-no">R${i + 1}</span>
      <input class="vir-test" value="${escHtml(prev[i] || '')}" placeholder="寄存器原始值" inputmode="decimal" />
    </div>`).join('');
  virtPreview();
}
function virtPreview(){
  const out = $('#dVirtResult'); if(!out) return;
  const vals = $$('#dVirtVals .vir-test').map(e => {
    const t = e.value.trim();
    return t === '' ? 0 : Number(t);
  });
  const r = virtEval($('#dVirtExpr').value, vals);
  out.textContent = r.ok ? virtNum(r.val) : '—';
  out.title = r.ok ? '' : (r.msg || '');
}
/* P0：模板展开点位（后端 config.points 之外，由设备模板展开生成）在 live 模式下只读；
   虚拟点位 live 写链路已接入 /api/point-tools/virtual（见 live-bridge.js saveVirtualPoint）。 */
function isBackendRoPoint(p){
  if(!p) return false;
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isPointReadonly && GwLiveBridge.isPointReadonly(p)) return true;
  return p._backendExpanded === true;
}
function applyDrawerReadonly(on){
  const dr = $('.drawer'); if(!dr) return;
  $$('.drawer input, .drawer select, .drawer textarea').forEach(el => {
    if(on){
      if(el.disabled && el.dataset.liveRo !== '1') return;
      if(!el.disabled){ el.disabled = true; el.dataset.liveRo = '1'; }
    }else if(el.dataset.liveRo === '1'){
      el.disabled = false;
      delete el.dataset.liveRo;
    }
  });
  const saveBtn = $('#drawerSave');
  if(saveBtn){
    if(on){ saveBtn.disabled = true; saveBtn.dataset.liveRo = '1'; }
    else if(saveBtn.dataset.liveRo === '1'){ saveBtn.disabled = false; delete saveBtn.dataset.liveRo; }
  }
  ['#dFormula', '#dFormulaCustom'].forEach(sel => { const el = $(sel); if(el) el.disabled = !!on; });
}
/* 所有以 devId 为参数的新增点位入口先统一确认未保存抽屉并切到目标设备，
   保证 curProto / 树选中 / 点位表 DOM 同步，避免跨设备保存时行混排或草稿被静默覆盖。 */
async function prepareDevicePointAction(devId, action){
  const id = devId || ($('#tree .tree-row.dev.sel') && $('#tree .tree-row.dev.sel').dataset.dev);
  const m = id && deviceMeta[id];
  if(!m){ toast('请先选中一个设备'); return ''; }
  const row = $(`#tree .tree-row.dev[data-dev="${id}"]`);
  if(!row){ toast('目标设备不存在或尚未展开，请刷新设备树后重试'); return ''; }
  if(typeof confirmDiscardDrawer === 'function' && !(await confirmDiscardDrawer(action || '切换设备')))
    return '';
  pendingPoint = null;
  if(typeof closeDrawer === 'function') closeDrawer(true);
  if(typeof selectTreeNode === 'function' && !(await selectTreeNode(row))) return '';
  if(typeof setChMode === 'function') setChMode(m.chMode, m.protoName || m.drv);
  if(typeof showPointView === 'function') showPointView();
  else if(typeof renderPoints === 'function') renderPoints(id);
  return id;
}
/* 新增虚拟点位：与「新增点位」同一套草稿机制，只是抽屉切到虚拟字段组 */
async function addVirtPoint(devId){
  const id = await prepareDevicePointAction(devId, '新增虚拟点位');
  if(!id) return;
  const m = deviceMeta[id];
  const list = devicePoints[id] || (devicePoints[id] = []);
  const name = '虚拟点位 ' + (list.length + 1);
  const draft = virtPoint(name, {expr:'(R1*65536+R2)/1000', srcs:['', '']});
  draft.pid = nextPid(id);
  pendingPoint = Object.assign({}, draft, {devId:id, name:name, desc:'', pid:draft.pid});
  curProto = m.proto;
  applyProtoFields(m.proto);
  $('#dTitle').textContent = '新增虚拟点位 · ' + name;
  fillDrawer(draft);
  $('#drawerSub').textContent = m.name + ' / 虚拟点位（保存后生效）';
  openDrawer();
  syncDrawerNav();
  toast('配置源寄存器与公式，点「保存」生效');
}
/* 有效倍率提示：按参数类别取 PT / CT / PT×CT（电压只乘 PT、电流只乘 CT、功率类乘两者），再乘偏移 */
let drawerDevId = '', drawerUnit = '';
function updateRatioFieldHints(devId){
  const ctEl = $('#dCt'), ptEl = $('#dPt'), hint = $('#dRatioHint');
  if(!ctEl || !ptEl) return;
  const elec = isElecMeter(devId);
  const m = deviceMeta[devId] || {};
  /* 非电表不参与 PT / CT 换算：与设备块一致，隐藏点位级 CT / PT 与说明，避免无效配置干扰 */
  const ctFld = $('#dCtFld'), ptFld = $('#dPtFld'), hintFld = $('#dRatioHintFld');
  if(ctFld) ctFld.hidden = !elec;
  if(ptFld) ptFld.hidden = !elec;
  if(hintFld) hintFld.hidden = !elec;
  if(elec){
    ctEl.placeholder = `继承设备 ${fmtScale(numOr1(m.ct))}`;
    ptEl.placeholder = `继承设备 ${fmtScale(numOr1(m.pt))}`;
    if(hint) hint.textContent = `设备「${m.name || ''}」默认 PT ${fmtScale(numOr1(m.pt))} / CT ${fmtScale(numOr1(m.ct))}；此处留空即继承设备默认，填写后仅覆盖当前点位。`;
  }else{
    ctEl.placeholder = '如 30';
    ptEl.placeholder = '如 100';
    if(hint) hint.textContent = `当前设备计量类型为「${meterTypeOf(devId)}」，设备默认变比不生效；仅当该点位需要单独换算时才在此填写 PT / CT（覆盖设备默认）。`;
  }
}
/* 点位弹窗上一条 / 下一条：只在当前可见行之间移动，切换前复用未保存确认 */
function pointRowsForNav(){
  return $$('#pointRows tr[data-dev]').filter(r => r.style.display !== 'none');
}
function syncDrawerNav(){
  const prev = $('#drawerPrev'), next = $('#drawerNext'), idx = $('#drawerIdx');
  if(!prev || !next) return;
  const rows = pointRowsForNav();
  const pos = rows.indexOf($('#pointRows tr.sel'));
  const hasDraft = typeof pendingPoint !== 'undefined' && !!pendingPoint;
  if(idx) idx.textContent = (pos >= 0 && rows.length) ? `${pos + 1} / ${rows.length}` : '—';
  prev.disabled = hasDraft || pos <= 0;
  next.disabled = hasDraft || pos < 0 || pos >= rows.length - 1;
}
async function navPoint(delta){
  if(typeof pendingPoint !== 'undefined' && pendingPoint){ toast('新增测点保存或取消后再切换'); return; }
  const rows = pointRowsForNav();
  const pos = rows.indexOf($('#pointRows tr.sel'));
  const target = rows[pos + delta];
  if(!target) return;
  if(typeof confirmDiscardDrawer === 'function' && !(await confirmDiscardDrawer(delta > 0 ? '切换到下一条点位' : '切换到上一条点位'))) return;
  selectPoint(target);
  if(target.scrollIntoView) target.scrollIntoView({ block: 'nearest' });
}
/* 点位公式与后端 engine::formula 同口径：支持 raw / scale / offset 变量、数字、空白与 + - * / ^ ( )；
   前端提供语法校验与试算预览，避免保存后才由后端报错 */
function evalPointFormula(expr, raw, scale, offset){
  const s = String(expr || '');
  let i = 0;
  const skip = () => { while(i < s.length && /\s/.test(s[i])) i++; };
  const peek = () => { skip(); return s[i]; };
  function parseExpr(){
    let v = parseTerm();
    while(true){
      const c = peek();
      if(c === '+'){ i++; v += parseTerm(); }
      else if(c === '-'){ i++; v -= parseTerm(); }
      else break;
    }
    return v;
  }
  function parseTerm(){
    let v = parseUnary();
    while(true){
      const c = peek();
      if(c === '*'){ i++; v *= parseUnary(); }
      else if(c === '/'){ i++; v /= parseUnary(); }
      else break;
    }
    return v;
  }
  function parseUnary(){
    const c = peek();
    if(c === '+'){ i++; return parseUnary(); }
    if(c === '-'){ i++; return -parseUnary(); }
    return parsePower();
  }
  function parsePower(){
    let v = parsePrimary();
    while(true){
      const c = peek();
      if(c === '^'){ i++; v = Math.pow(v, parseUnary()); }
      else break;
    }
    return v;
  }
  function parsePrimary(){
    const c = peek();
    if(c === '('){
      i++;
      const v = parseExpr();
      if(peek() !== ')') throw new Error('paren');
      i++;
      return v;
    }
    const id = /^(raw|scale|offset)(?![A-Za-z0-9_])/.exec(s.slice(i));
    if(id){
      i += id[0].length;
      if(id[1] === 'raw') return raw;
      return id[1] === 'scale' ? scale : offset;
    }
    const m = /^(?:\d+(?:\.\d+)?|\.\d+)/.exec(s.slice(i));
    if(m){ i += m[0].length; return Number(m[0]); }
    throw new Error('token');
  }
  try {
    const v = parseExpr();
    const rest = peek();
    if(rest !== '' && rest !== undefined) return null;
    return Number.isFinite(v) ? v : null;
  } catch { return null; }
}
function formulaSyntaxError(expr){
  const s = String(expr || '').trim();
  if(!s) return '';
  let i = 0;
  while(i < s.length){
    if(/\s/.test(s[i])){ i++; continue; }
    if(/[A-Za-z_]/.test(s[i])){
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.slice(i));
      if(!m || ['raw','scale','offset'].indexOf(m[0]) < 0) return '公式只支持 raw / scale / offset 变量与 + - * / ^ ( )';
      i += m[0].length; continue;
    }
    if(/[0-9.+\-*/^()]/.test(s[i])){ i++; continue; }
    return '公式只支持 raw / scale / offset 变量与 + - * / ^ ( )';
  }
  if(evalPointFormula(s, 1.37, 1.1, 0.5) === null && evalPointFormula(s, 2.19, 0.9, -0.3) === null) return '公式语法或运算无效，请检查括号与运算符';
  return '';
}
/* 计算公式预设：前端只提供简单公式，倍率 / 偏移作为参数代入，公式本身保存为完整表达式。
   linear 保持 formula 为空，沿用后端线性换算且不阻止反控；其余预设保存表达式。 */
const POINT_FORMULA_PRESETS = {
  linear: { name:'线性换算', expr:'', role:'倍率作为乘数，偏移量作为加法项', scaleLabel:'换算倍率（乘数）', offsetLabel:'偏移量（加数）', offsetHint:'公式中的加法项，可为负数' },
  divide: { name:'除法换算', expr:'raw / scale + offset', role:'倍率作为除数，偏移量作为加法项', scaleLabel:'换算倍率（除数）', offsetLabel:'偏移量（加数）', offsetHint:'除法后的加法项，可为负数' },
  power: { name:'指数换算', expr:'raw ^ scale + offset', role:'倍率作为指数，偏移量作为加法项', scaleLabel:'换算倍率（指数）', offsetLabel:'偏移量（加数）', offsetHint:'幂运算后的加法项，可为负数' },
  offset_first: { name:'先偏移再乘', expr:'(raw + offset) * scale', role:'偏移量先参与加法，倍率作为乘数', scaleLabel:'换算倍率（乘数）', offsetLabel:'偏移量（先加项）', offsetHint:'先与原始值相加，再乘换算倍率' },
  custom: { name:'自定义公式', expr:null, role:'自定义公式可引用 raw / scale / offset 与 + - * / ^ ( )', scaleLabel:'换算倍率（公式参数）', offsetLabel:'偏移量（公式参数）', offsetHint:'公式中可用 scale / offset 引用' }
};
const POINT_FORMULA_KEYS = ['linear','divide','power','offset_first','custom'];
function pointFormulaPresetKey(expr){
  const s = String(expr == null ? '' : expr).trim();
  if(!s) return 'linear';
  for(const k of POINT_FORMULA_KEYS){
    const p = POINT_FORMULA_PRESETS[k];
    if(p && p.expr && p.expr === s) return k;
  }
  if(s === 'raw * scale + offset') return 'linear';
  return 'custom';
}
function currentPointFormulaPreset(){
  const sel = $('#dFormula');
  const k = sel ? String(sel.value || 'linear') : 'linear';
  return POINT_FORMULA_PRESETS[k] ? k : 'linear';
}
function currentPointFormulaExpr(){
  const k = currentPointFormulaPreset();
  if(k === 'custom') return (($('#dFormulaCustom') || {}).value || '').trim();
  return POINT_FORMULA_PRESETS[k].expr;
}
/* 公式试算：镜像后端读路径（预设公式代入 scale/offset → 按单位乘 PT/CT）；
   同时刷新换算卡片上的当前公式 / 实时等式 / 倍率与偏移的角色提示 */
function syncFormulaPreview(){
  const sel = $('#dFormula'), customEl = $('#dFormulaCustom');
  const rawInput = $('#dFormulaRaw'), out = $('#dFormulaResult'), errEl = $('#dFormulaErr');
  if(!sel || !out) return;
  const key = currentPointFormulaPreset();
  const preset = POINT_FORMULA_PRESETS[key];
  const isCustom = key === 'custom';
  if(customEl) customEl.hidden = !isCustom;
  const expr = currentPointFormulaExpr();
  const err = isCustom ? (expr ? formulaSyntaxError(expr) : '请填写自定义公式') : '';
  if(customEl) customEl.classList.toggle('bad', !!err && isCustom);
  if(errEl) errEl.textContent = isCustom ? err : '';
  const modeEl = $('#dConvMode'), eqEl = $('#dConvEq');
  if(modeEl){
    modeEl.textContent = '当前：' + preset.name;
    modeEl.classList.toggle('formula', key !== 'linear');
  }
  const scaleLabel = $('#dScaleLabel'); if(scaleLabel) scaleLabel.textContent = preset.scaleLabel;
  const offsetLabel = $('#dOffsetLabel'); if(offsetLabel) offsetLabel.textContent = preset.offsetLabel;
  const offsetHint = $('#dOffsetHint'); if(offsetHint) offsetHint.textContent = preset.offsetHint;
  const roleHint = $('#dFormulaRoleHint'); if(roleHint) roleHint.textContent = preset.role;
  const scRaw = (($('#dScale') && $('#dScale').value) || '').trim();
  const offRaw = (($('#dOffset') && $('#dOffset').value) || '').trim();
  const sc = Number(scRaw === '' ? '1' : scRaw);
  const off = Number(offRaw === '' ? '0' : offRaw);
  const scOk = isFinite(sc) && sc !== 0;
  const offOk = isFinite(off);
  const offNum = offOk ? off : 0;
  const scTxt = scOk ? fmtScale(sc) : (scRaw || '1');
  const offTxt = offOk
    ? (offNum < 0 ? ' - ' + fmtScale(Math.abs(offNum)) : ' + ' + fmtScale(offNum))
    : ' + 0';
  if(eqEl){
    if(err) eqEl.textContent = '公式有误：请检查下方提示';
    else if(key === 'linear') eqEl.textContent = '工程值 = 原始值 × ' + scTxt + offTxt;
    else if(key === 'divide') eqEl.textContent = '工程值 = 原始值 ÷ ' + scTxt + offTxt;
    else if(key === 'power') eqEl.textContent = '工程值 = 原始值 ^ ' + scTxt + offTxt;
    else if(key === 'offset_first') eqEl.textContent = '工程值 = (原始值' + offTxt + ') × ' + scTxt;
    else eqEl.textContent = '工程值 = ' + expr;
  }
  const refreshScaleHint = () => updateEffScaleText(drawerDevId, undefined, (($('#dScale') || {}).value || '1').trim());
  const rawTxt = rawInput ? rawInput.value.trim() : '';
  if(err || rawTxt === ''){ out.textContent = '—'; out.title = ''; refreshScaleHint(); return; }
  const raw = Number(rawTxt);
  if(!isFinite(raw)){ out.textContent = '—'; out.title = ''; refreshScaleHint(); return; }
  let eng;
  if(key === 'linear') eng = raw * (scOk ? sc : 1) + offNum;
  else {
    const v = evalPointFormula(expr, raw, scOk ? sc : 1, offNum);
    eng = v === null ? NaN : v;
  }
  const probe = {
    unit: ($('#dUnit') && $('#dUnit').value.trim()) || '',
    scale: ($('#dScale') && $('#dScale').value) || '1',
    ct: ($('#dCt') && $('#dCt').value.trim()) || '',
    pt: ($('#dPt') && $('#dPt').value.trim()) || ''
  };
  const factor = typeof devFactor === 'function' ? devFactor(drawerDevId, probe) : 1;
  const final = eng * factor;
  out.textContent = isFinite(final) ? fmtScale(final) : '—';
  out.title = factor !== 1 ? '已按变比 ×' + fmtScale(factor) : '';
  refreshScaleHint();
}
/* 行内即时校验：地址重复/非法、测点 ID 重复/非法在输入后 180ms 内提示，不必等到保存 toast */
let drawerLiveTimer = 0;
function validateDrawerFieldsLive(){
  const tr = $('#pointRows tr.sel');
  const hasPending = typeof pendingPoint !== 'undefined' && !!pendingPoint;
  const devId = hasPending ? pendingPoint.devId : (tr && tr.dataset.dev) || '';
  if(!devId) return;
  const self = hasPending ? pendingPoint : (devicePoints[tr.dataset.dev] || [])[+tr.dataset.i];
  const protoCode = (deviceMeta[devId] && deviceMeta[devId].proto) || curProto;
  const pidVal = ($('#dPid') && $('#dPid').value.trim()) || '';
  if(pidVal){ const pe = checkPid(devId, pidVal, self); markPidError(!!pe, pe || ''); }
  else markPidError(false);
  if(protoCode === 'modbus'){
    const reg = $('#dReg') ? $('#dReg').value : '';
    const addr = $('#dAddr') ? $('#dAddr').value.trim() : '';
    if(addr){ const ae = checkRegAddr(devId, reg, addr, self && self.name); markAddrError(!!ae, ae || ''); }
    else markAddrError(false);
  }
}
function scheduleDrawerLiveValidation(){
  clearTimeout(drawerLiveTimer);
  drawerLiveTimer = setTimeout(() => { drawerLiveTimer = 0; validateDrawerFieldsLive(); }, 180);
}
function updateEffScaleText(devId, unit, scale){
  drawerDevId = devId || drawerDevId;
  drawerUnit = unit === undefined ? drawerUnit : unit;
  updateRatioFieldHints(drawerDevId);
  const el = $('#dEffScale'); if(!el) return;
  const off = Number(scale);
  if(!isFinite(off) || off === 0){ el.textContent = '换算倍率必须是数字（不能为 0）'; return; }
  const key = currentPointFormulaPreset();
  if(key === 'power'){ el.textContent = '指数换算为非线性关系，不按有效倍率折算'; return; }
  if(key === 'custom'){ el.textContent = '自定义公式按表达式计算，不按有效倍率折算'; return; }
  const ctRaw = (($('#dCt') || {}).value || '').trim();
  const ptRaw = (($('#dPt') || {}).value || '').trim();
  const ctV = Number(ctRaw), ptV = Number(ptRaw);
  const hasOverride = (ctRaw !== '' && isFinite(ctV) && ctV > 0) || (ptRaw !== '' && isFinite(ptV) && ptV > 0);
  const probe = { unit: drawerUnit, scale: off, ct: ctRaw, pt: ptRaw };
  const factor = typeof devFactor === 'function' ? devFactor(drawerDevId, probe) : 1;
  const effVal = key === 'divide' ? factor / off : effScale(drawerDevId, probe);
  const eff = fmtScale(effVal);
  const op = key === 'divide' ? '÷' : '×';
  if(!ratioCatOf(probe)){
    el.textContent = `有效倍率 ${eff} = 1 ${op} 换算倍率 ${fmtScale(off)}（功率因数、温度等参数不乘变比）`;
    return;
  }
  if(!isElecMeter(drawerDevId) && !hasOverride){
    el.textContent = `有效倍率 ${eff} = 1 ${op} 换算倍率 ${fmtScale(off)}（设备计量类型「${meterTypeOf(drawerDevId)}」不乘变比）`;
    return;
  }
  el.textContent = `有效倍率 ${eff} = ${ratioNote(drawerDevId, probe)} ${op} 换算倍率 ${fmtScale(off)}` + (hasOverride ? '（含点位覆盖）' : '');
}
function renderEffScale(devId, unit, scale){
  drawerDevId = devId || drawerDevId;
  drawerUnit = unit === undefined ? drawerUnit : unit;
  updateRatioFieldHints(drawerDevId);
  syncFormulaPreview();
  updateEffScaleText(drawerDevId, unit, scale);
}
$('#dScale').addEventListener('input', () => renderEffScale(drawerDevId, undefined, $('#dScale').value.trim()));
$('#dUnit').addEventListener('input', () => renderEffScale(drawerDevId, $('#dUnit').value.trim(), $('#dScale').value.trim()));
['#dCt', '#dPt'].forEach(sel => {
  const el = $(sel);
  if(el) el.addEventListener('input', () => renderEffScale(drawerDevId, undefined, ($('#dScale') || {}).value ? $('#dScale').value.trim() : '1'));
});
/* 测点 ID 校验：设备内唯一、不允许 _S 结尾（该后缀留给自动生成的采集状态点）。
   live 模式下后端要求点位 / 模板展开点位 / 虚拟点位 ID 全局唯一（且虚拟点位不得与物理点位同 ID），
   因此跨全部设备与虚拟点位判重。 */
function checkPid(devId, val, self){
  if(!val) return '';
  const live = typeof GwApi !== 'undefined' && GwApi.mode === 'live';
  /* live 模式下点位 ID 来自网关后端（如 smoke.reg0 / 模板展开的「设备_参数」），
     未改动时不套用前端新建 ID 的字符白名单，避免存量 ID 无法保存 */
  const liveKeep = live && self && val === self.pid;
  if(!liveKeep && !/^[A-Za-z0-9_-]{1,32}$/.test(val)) return '测点 ID 只能包含字母、数字、下划线、短横线（1~32 位）';
  if(!liveKeep && /_S$/.test(val)) return '测点 ID 不能以 _S 结尾（该后缀用于采集状态点 Pxx_S）';
  if(live){
    let dupGlobal = false;
    Object.keys(typeof devicePoints !== 'undefined' ? devicePoints : {}).forEach(d => {
      (devicePoints[d] || []).forEach(p => {
        if(!dupGlobal && p && p !== self && p.pid === val) dupGlobal = true;
      });
    });
    if(dupGlobal) return `测点 ID「${val}」与已有测点重复（全部设备与虚拟点位共用全局 ID 空间）`;
    return '';
  }
  const dup = (devicePoints[devId] || []).some(p => p !== self && p.pid === val);
  if(dup) return `测点 ID「${val}」与已有测点重复`;
  return '';
}
function markPidError(on, msg){
  const inp = $('#dPid'); if(!inp) return;
  inp.classList.toggle('bad', !!on);
  let tip = $('#dPidTip');
  if(!tip){
    tip = document.createElement('div');
    tip.id = 'dPidTip';
    tip.className = 'd-err';
    inp.parentNode.appendChild(tip);
  }
  tip.textContent = on ? (msg || '测点 ID 不合法') : '';
}
/* 数据标识 (DI) 错误定位：红框 + 字段下方原因 + 聚焦，用户无需从 toast 反推是哪个字段出错 */
function markDiError(on, msg){
  const inp = $('#dDi'); if(!inp) return;
  inp.classList.toggle('bad', !!on);
  let tip = $('#dDiTip');
  if(!tip){
    tip = document.createElement('div');
    tip.id = 'dDiTip';
    tip.className = 'd-err';
    inp.parentNode.appendChild(tip);
  }
  tip.textContent = on ? (msg || '数据标识不合法') : '';
  if(on) inp.focus();
}
/* 虚拟点位保存：只改 名称 / 单位 / 描述 / 启用 + 源寄存器 / 公式 */
function saveVirtDrawer(p, devId, i){
  if(isBackendRoPoint(p)){ toast('该测点由设备模板展开，实时模式下只读；请到「点位模板」页修改'); return; }
  const c = virtCollect();
  if(!c.ok){ toast(c.msg); markVirtError(c.msg); return; }
  markVirtError('');
  /* 测点 ID 与虚拟区校验相互独立：先拦 ID 错误，避免公式合法但编号重复时半写入 */
  const vPid = $('#dPid').value.trim() || p.pid || nextPid(devId);
  const vPidErr = checkPid(devId, vPid, p);
  if(vPidErr){ markPidError(true, vPidErr); toast(vPidErr); return; }
  markPidError(false);
  const oldName = p.name;
  const origPid = (p._vp && p._vp.id) ? p._vp.id : (p.pid || vPid);
  /* P1：live 下虚拟点位走专用接口 /api/point-tools/virtual（不入 config.points） */
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive() && GwLiveBridge.saveVirtualPoint){
    if(p._vp && vPid !== origPid){ toast('虚拟点位创建后不支持修改点位 ID，请删除后重建'); return; }
    /* 后端 VirtualPoint 无 desc 字段：不提交描述，避免刷新后描述丢失并误报「有未保存修改」 */
    const payload = {
      pid: origPid,
      name: $('#dName').value.trim() || p.name,
      unit: $('#dUnit').value.trim() || '—',
      en: $('#dEnabled').value !== '0',
      expr: c.expr,
      srcs: c.srcs.slice()
    };
    /* 保存成功后 saveVirtualPoint 会整包 pullAll 并重建树/重选设备：先收起抽屉，
       否则抽屉仍处于「已修改」态，刷新触发的切换会弹出未保存确认框。失败时原样重开保留输入。 */
    if(typeof closeDrawer === 'function') closeDrawer(true);
    GwLiveBridge.saveVirtualPoint(devId, payload, false).catch(err => {
      if(typeof openDrawer === 'function') openDrawer();
      toast('保存虚拟点位失败：' + ((err && err.message) || '未知错误'));
    });
    return;
  }
  p.pid = vPid;
  p.name = $('#dName').value.trim() || p.name;
  p.unit = $('#dUnit').value.trim() || '—';
  p.desc = $('#dDesc').value.trim();
  p.en = $('#dEnabled').value !== '0';
  p.expr = c.expr;
  p.srcs = c.srcs.slice();
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  /* 只重绘这一行；行已不在（被过滤 / 排序后重建）时回退整表 */
  if(!refreshPointRow(devId, i)) renderPoints(devId);
  const again = $('#pointRows tr[data-dev="' + devId + '"][data-i="' + i + '"]');
  if(again){ selectPoint(again); flashSavedRow(again); }
  const renamed = oldName !== p.name ? renameAlarmRulesPoint(devId, oldName, p.name) : 0;
  const fwRenamed = oldName !== p.name && typeof renameFwRulesPoint === 'function'
    ? renameFwRulesPoint(devId, oldName, p.name) : 0;
  toast('虚拟点位「' + p.name + '」配置已保存'
    + (renamed ? '，' + renamed + ' 条报警规则已同步改名' : '')
    + (fwRenamed ? '，' + fwRenamed + ' 条上送规则已同步改名' : ''));
}
/* 抽屉保存：把表单值写回数据模型并重渲染（保存后按规则隐藏抽屉） */
function saveDrawer(){
  if(pendingPoint){ commitPendingPoint(); return; }
  const tr = $('#pointRows tr.sel');
  const p = tr && devicePoints[tr.dataset.dev]?.[+tr.dataset.i];
  if(!p){ closeDrawer(true); return; }
  if(isBackendRoPoint(p)){ toast('该测点由设备模板展开，实时模式下只读；请到「点位模板」页修改'); return; }
  /* 虚拟点位没有寄存器地址，走独立分支：校验源寄存器与公式，不参与地址查重 */
  if(p.virt){ saveVirtDrawer(p, tr.dataset.dev, +tr.dataset.i); return; }
  const permMap = {'读写':'rw','只读':'r','只写':'w'};
  const devId = tr.dataset.dev, i = +tr.dataset.i;
  const protoCode = (deviceMeta[devId] && deviceMeta[devId].proto) || curProto;
  const native = typeof isNativeProto === 'function' && isNativeProto(protoCode);
  const reg = $('#dReg').value, addr = $('#dAddr').value;
  let natAddr = '';
  /* 先校验再落库：Modbus 查寄存器地址；6 种原生协议查协议原生地址；仪表沿用 DI（不在此校验） */
  if(protoCode === 'modbus'){
    const err = checkRegAddr(devId, reg, addr, p.name);
    if(err){ toast(err); markAddrError(true, err); return; }
    const spanErr = typeof modbusSpanError === 'function' ? modbusSpanError(reg, $('#dType').value, addr, p.rawType) : '';
    if(spanErr){ toast(spanErr); markAddrError(true, spanErr); return; }
  }else if(native){
    const chk = checkNativeAddr(devId, protoCode, $('#dNatAddr').value, p.name);
    if(chk.err){ toast(chk.err); markAddrError(true, chk.err); return; }
    natAddr = chk.addr;
  }
  let meterDi = '';
  if(protoCode !== 'modbus' && !native){
    const cjtLen = typeof cjt188DiLenFor === 'function' ? cjt188DiLenFor(deviceMeta[devId]) : undefined;
    meterDi = typeof normMeterDi === 'function' ? normMeterDi(protoCode, $('#dDi').value, cjtLen) : $('#dDi').value.trim();
    if(!meterDi){
      const msg = protoCode === 'cjt188' ? '数据标识 (DI) 必须为 4 或 14 位十六进制（可带 H 后缀）' : '数据标识 (DI) 必须为 8 位十六进制（可带 H 后缀）';
      markDiError(true, msg);
      toast(msg);
      return;
    }
    const dup = (devicePoints[devId] || []).find(x => x && x !== p && !x.virt
      && (typeof normMeterDi === 'function' ? normMeterDi(protoCode, x.di, cjtLen) : String(x.di || '').trim().toUpperCase()) === meterDi);
    if(dup){
      const msg = '数据标识 (DI) 与测点「' + dup.name + '」重复，同一设备 DI 不能重复';
      markDiError(true, msg);
      toast(msg);
      return;
    }
  }
  markDiError(false);
  markAddrError(false);
  /* 测点 ID 同样先校验：重复 / 非法编号会让上送报文出现两个同号测点 */
  const pidVal = $('#dPid').value.trim() || p.pid || nextPid(devId);
  const pidErr = checkPid(devId, pidVal, p);
  if(pidErr){ markPidError(true, pidErr); toast(pidErr); return; }
  markPidError(false);
  const adv = readPointAdvanced();
  if(!adv.ok){ toast(adv.msg); if(adv.sel && $(adv.sel)){ $(adv.sel).classList.add('bad'); $(adv.sel).focus(); } return; }
  /* 全部校验通过后一次性写回；改名先记旧名，报警 / 上送规则稍后跟随改名（约束 35） */
  const oldName = p.name;
  const next = {
    pid: pidVal,
    name: $('#dName').value.trim() || p.name,
    unit: $('#dUnit').value.trim() || p.unit,
    /* 描述是纯可选字段：留空就存空字符串，不保留旧值、不回退占位文案 */
    desc: $('#dDesc').value.trim(),
    type: $('#dType').value,
    reg: native ? p.reg : reg,
    addr: native ? natAddr : parseAddr(addr),
    byte: native ? p.byte : $('#dByte').value,
    word: native ? p.word : $('#dWord').value,
    di: native ? p.di : (protoCode === 'modbus' ? $('#dDi').value.trim() : meterDi),
    scale: adv.fields.scale,
    en: $('#dEnabled').value === '0' ? false : true,
    /* P2：协议不支持写入时不允许保存为读写/只写 */
    perm: (typeof protoSupportsWrite === 'function' && !protoSupportsWrite(protoCode))
      ? 'r' : (permMap[$('#dPerm').value] || p.perm)
  };
  next.wr = next.perm === 'r' ? 'r' : 'w';
  Object.assign(p, next);
  applyPointAdvanced(p, adv.fields);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  /* 只重绘这一行：整表重建会把其它行的状态与搜索定位一起推倒 */
  if(!refreshPointRow(devId, i)) renderPoints(devId);
  const again = $(`#pointRows tr[data-dev="${devId}"][data-i="${i}"]`);
  if(again){ selectPoint(again); flashSavedRow(again); }
  const renamed = oldName !== p.name ? renameAlarmRulesPoint(devId, oldName, p.name) : 0;
  /* 级联：测点改名后上送规则同步跟随（与报警规则同一对象引用） */
  const fwRenamed = oldName !== p.name && typeof renameFwRulesPoint === 'function'
    ? renameFwRulesPoint(devId, oldName, p.name) : 0;
  /* 改成只写后采集不到值：提示有多少条上送规则会因此发不出数据（规则保留，由转发页标出） */
  const fwBlocked = p.perm === 'w' && typeof countFwRulesOfPoint === 'function'
    ? countFwRulesOfPoint(devId, p.name) : 0;
  toast(`测点「${p.name}」配置已保存`
    + (renamed ? `，${renamed} 条报警规则已同步改名` : '')
    + (fwRenamed ? `，${fwRenamed} 条上送规则已同步改名` : '')
    + (fwBlocked ? `，${fwBlocked} 条上送规则将无法上送（该测点已设为只写）` : ''));
}
/* 保存成功的行级确认：toast 会消失，行短暂高亮留一个看得见的落点 */
function flashSavedRow(tr){
  if(!tr) return;
  tr.classList.add('saved');
  setTimeout(() => tr.classList.remove('saved'), 1400);
}
/* 地址输入框的错误态：红边框 + 下方一行提示（重复/非法时标出，用户不用看 toast 才知道哪里错） */
function markAddrError(on, msg){
  const tr = $('#pointRows tr.sel');
  const devId = (pendingPoint && pendingPoint.devId) || (tr && tr.dataset.dev);
  const proto = (devId && deviceMeta[devId] && deviceMeta[devId].proto) || curProto;
  const nat = (typeof isNativeProto === 'function') && isNativeProto(proto);
  const inp = nat ? $('#dNatAddr') : $('#dAddr'); if(!inp) return;
  inp.classList.toggle('bad', !!on);
  const other = nat ? $('#dAddr') : $('#dNatAddr');
  if(other) other.classList.remove('bad');
  let tip = $('#dAddrTip');
  if(!tip){
    tip = document.createElement('div');
    tip.id = 'dAddrTip';
    tip.className = 'd-err';
  }
  if(tip.parentNode !== inp.parentNode) inp.parentNode.appendChild(tip);
  tip.textContent = on ? (msg || (nat ? nativeAddrLabelOf(proto) + '不合法或与已有测点重复' : '寄存器地址不合法或与已有测点重复')) : '';
}
/* 提交草稿测点：把表单值转成正式测点并写入数据模型 */
function commitPendingPoint(){
  const pp = pendingPoint;
  if(!pp) return;
  const list = devicePoints[pp.devId] || (devicePoints[pp.devId] = []);
  /* 虚拟草稿：只落 源寄存器 + 公式（不校验寄存器地址查重，虚拟点不占用真实地址） */
  if(pp.virt){
    const c = virtCollect();
    if(!c.ok){ toast(c.msg); markVirtError(c.msg); return; }
    markVirtError('');
    const vp = virtPoint($('#dName').value.trim() || pp.name, {expr:c.expr, srcs:c.srcs});
    /* 测点 ID：留空则自动取未占用编号，虚拟点位与普通点位共用同一套编号空间 */
    const vPid = $('#dPid').value.trim() || nextPid(pp.devId);
    const vPidErr = checkPid(pp.devId, vPid, null);
    if(vPidErr){ markPidError(true, vPidErr); toast(vPidErr); return; }
    markPidError(false);
    vp.pid = vPid;
    vp.unit = $('#dUnit').value.trim() || '—';
    vp.desc = $('#dDesc').value.trim();
    vp.en = $('#dEnabled').value !== '0';
    if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive() && GwLiveBridge.saveVirtualPoint){
      /* 同 saveVirtDrawer：整包刷新前先收起抽屉，避免草稿态触发未保存确认；失败时重开保留输入 */
      if(typeof closeDrawer === 'function') closeDrawer(true);
      GwLiveBridge.saveVirtualPoint(pp.devId, {
        pid: vPid, name: vp.name, unit: vp.unit, en: vp.en, expr: c.expr, srcs: c.srcs.slice()
      }, true).then(() => {
        if(pendingPoint === pp) pendingPoint = null;
        closeDrawer(true);
      }).catch(err => {
        if(pendingPoint === pp && typeof openDrawer === 'function') openDrawer();
        toast('新增虚拟点位失败：' + ((err && err.message) || '未知错误'));
      });
      return;
    }
    list.push(vp);
    if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
    pendingPoint = null;
    /* 新增测点：补一行即可，不必重建整表 */
    if(!refreshPointRow(pp.devId, list.length - 1)) renderPoints(pp.devId);
    const trv = $('#pointRows tr[data-dev="' + pp.devId + '"][data-i="' + (list.length - 1) + '"]');
    if(trv) selectPoint(trv);
    toast('已新增虚拟点位「' + vp.name + '」');
    return;
  }
  const permMap = {'读写':'rw','只读':'r','只写':'w'};
  const draftProto = (deviceMeta[pp.devId] && deviceMeta[pp.devId].proto) || curProto;
  const draftPerm = (typeof protoSupportsWrite === 'function' && !protoSupportsWrite(draftProto))
    ? 'r' : (permMap[$('#dPerm').value] || 'r');
  const draftNative = typeof isNativeProto === 'function' && isNativeProto(draftProto);
  let draftNatAddr = '';
  /* 先校验再落库：草稿未落库，所以不排除任何已有测点 */
  if(draftProto === 'modbus'){
    const err = checkRegAddr(pp.devId, $('#dReg').value, $('#dAddr').value, null);
    if(err){ toast(err); markAddrError(true, err); return; }
    const spanErr = typeof modbusSpanError === 'function'
      ? modbusSpanError($('#dReg').value, $('#dType').value, $('#dAddr').value) : '';
    if(spanErr){ toast(spanErr); markAddrError(true, spanErr); return; }
  }else if(draftNative){
    const chk = checkNativeAddr(pp.devId, draftProto, $('#dNatAddr').value, null);
    if(chk.err){ toast(chk.err); markAddrError(true, chk.err); return; }
    draftNatAddr = chk.addr;
  }
  let draftDi = '';
  if(draftProto !== 'modbus' && !draftNative){
    const cjtLen = typeof cjt188DiLenFor === 'function' ? cjt188DiLenFor(deviceMeta[pp.devId]) : undefined;
    draftDi = typeof normMeterDi === 'function' ? normMeterDi(draftProto, $('#dDi').value, cjtLen) : $('#dDi').value.trim();
    if(!draftDi){
      const msg = draftProto === 'cjt188' ? '数据标识 (DI) 必须为 4 或 14 位十六进制（可带 H 后缀）' : '数据标识 (DI) 必须为 8 位十六进制（可带 H 后缀）';
      markDiError(true, msg);
      toast(msg);
      return;
    }
    const dup = (devicePoints[pp.devId] || []).find(x => x && !x.virt
      && (typeof normMeterDi === 'function' ? normMeterDi(draftProto, x.di, cjtLen) : String(x.di || '').trim().toUpperCase()) === draftDi);
    if(dup){
      const msg = '数据标识 (DI) 与测点「' + dup.name + '」重复，同一设备 DI 不能重复';
      markDiError(true, msg);
      toast(msg);
      return;
    }
  }
  markDiError(false);
  markAddrError(false);
  const p = P(
    $('#dName').value.trim() || pp.name,
    '—',
    $('#dUnit').value.trim() || '—',
    $('#dType').value,
    $('#dScale').value.trim() || '1',
    draftPerm,
    $('#dDesc').value.trim(),
    draftNative
      ? { addr: draftNatAddr, reg: '—' }
      : { addr: parseAddr($('#dAddr').value),
          di: draftProto === 'modbus' ? $('#dDi').value.trim() : draftDi,
          byte: $('#dByte').value, word: $('#dWord').value }
  );
  if(draftNative){ p.reg = '—'; p.di = '—'; p.byte = '大端'; p.word = '高字在前'; }
  else p.reg = $('#dReg').value;
  p.en  = $('#dEnabled').value === '0' ? false : true;
  /* 测点 ID：留空自动编号；与地址校验分开，便于精确定位是哪一项有问题 */
  const nPid = $('#dPid').value.trim() || nextPid(pp.devId);
  const nPidErr = checkPid(pp.devId, nPid, null);
  if(nPidErr){ markPidError(true, nPidErr); toast(nPidErr); return; }
  markPidError(false);
  const nAdv = readPointAdvanced();
  if(!nAdv.ok){ toast(nAdv.msg); if(nAdv.sel && $(nAdv.sel)){ $(nAdv.sel).classList.add('bad'); $(nAdv.sel).focus(); } return; }
  p.pid = nPid;
  p.scale = nAdv.fields.scale;
  applyPointAdvanced(p, nAdv.fields);
  list.push(p);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  pendingPoint = null;
  /* 新增测点：补一行即可，不必重建整表 */
  if(!refreshPointRow(pp.devId, list.length - 1)) renderPoints(pp.devId);
  const tr = $(`#pointRows tr[data-dev="${pp.devId}"][data-i="${list.length - 1}"]`);
  if(tr) selectPoint(tr);
  toast(`已新增测点「${p.name}」`);
}
/* 丢弃草稿：不写入数据模型，模型与表格均保持原样 */
function discardPendingPoint(){
  if(!pendingPoint) return false;
  const name = pendingPoint.name;
  pendingPoint = null;
  toast(`已取消新增测点「${name}」`);
  return true;
}
$('#drawerSave').addEventListener('click', saveDrawer);
const permSelect = $('#dPerm');
if(permSelect) permSelect.addEventListener('change', () => { syncWriteLimitVisibility(); syncDrawerDirtyTag(); });
const typeSelect = $('#dType');
if(typeSelect) typeSelect.addEventListener('change', () => {
  if(typeof syncByteOrderVisibility === 'function') syncByteOrderVisibility();
  syncDrawerDirtyTag();
});
/* 地址进制切换：仅影响 Modbus 寄存器地址的显示与输入，数据模型恒存十六进制 */
$('#addrRadix').addEventListener('change', e => {
  addrRadix = e.target.value === 'dec' ? 'dec' : 'hex';
  applyAddrRadix();
  toast(addrRadix === 'hex' ? '寄存器地址已切换为十六进制 (HEX)' : '寄存器地址已切换为十进制 (DEC)');
});

/* 为 Modbus 新测点自动分配下一个空闲寄存器地址（跳过已占用） */
function nextModbusAddr(list){
  const used = new Set();
  let max = -1;
  (list || []).forEach(p => {
    const h = String(p.addr || '').trim().replace(/H$/i, '').toUpperCase();
    if(!/^[0-9A-F]{1,4}$/.test(h)) return;
    used.add(h);
    const n = parseInt(h, 16);
    if(n > max) max = n;
  });
  for(let i = max + 1; i <= 0xFFFF; i++){
    const h = i.toString(16).toUpperCase().padStart(4, '0');
    if(!used.has(h)) return h + 'H';
  }
  return '—';
}
/* 为仪表协议新测点自动分配数据标识 (DI)。两种仪表的 DI 结构不同，必须分别处理：
     - CJ/T 188-2018：末 2 位是「序号」，前 6 位是厂家 + 数据类型 → 递增末 2 位序号是安全做法
     - DL/T 645-2007：末位是「数据标识」语义位（00=当前值，01=累计量），不能参与递增；
       递增高位会跨语义，因此保留末位、只递增高位部分。
   两种协议都跳过已被占用的完整 DI。 */
function nextDI(list, proto, cjtLen){
  if(proto === 'cjt188'){
    const want = Number(cjtLen) === 4 ? 4 : 14;
    const norm = v => typeof normMeterDi === 'function'
      ? normMeterDi('cjt188', v, want)
      : String(v || '').trim().replace(/H$/i, '').toUpperCase();
    const used = new Set((list || []).map(p => norm(p && p.di)).filter(Boolean));
    if(want === 4){
      let max = 0;
      used.forEach(h => { const n = parseInt(h, 16); if(isFinite(n) && n > max) max = n; });
      for(let n = Math.max(1, max + 1); n <= 0xFFFF; n++){
        const h = n.toString(16).toUpperCase().padStart(4, '0');
        if(!used.has(h)) return h;
      }
      return '—';
    }
    for(let n = 1; n <= 0xFFFF; n++){
      const h = '0000000000' + n.toString(16).toUpperCase().padStart(4, '0');
      if(!used.has(h)) return h;
    }
    return '—';
  }
  const items = (list || []).map(p => {
    const h = String(p.di || '').trim().replace(/H$/i, '').toUpperCase();
    return /^[0-9A-F]{1,8}$/.test(h) ? parseInt(h, 16) : null;
  }).filter(n => n !== null);
  const used = new Set(items);
  const hex8 = n => n.toString(16).toUpperCase().padStart(8, '0');
  if(!items.length) return '00000000';
  if(proto === 'dlt645'){
    /* 末位语义位：沿用该设备上最常见的一个（00=当前值 / 01=累计量） */
    const tails = items.map(n => n & 0xFF);
    const tail = tails.sort((a,b) => tails.filter(x=>x===b).length - tails.filter(x=>x===a).length)[0];
    const altTail = tail === 0 ? 1 : 0;
    /* 高位是 DI 的前 3 字节（24 位），不是 16 位 */
    const heads = items.map(n => Math.floor(n / 256));
    const maxHead = Math.max(...heads);
    for(let head = maxHead; head <= 0xFFFFFF; head++){
      const base = head * 256;
      const cand = base + tail;
      if(!used.has(cand)) return hex8(cand);
      const alt = base + altTail;
      if(!used.has(alt)) return hex8(alt);
    }
    return '—';
  }
  /* 其他仪表协议兜底：沿用原 8 位分配逻辑 */
  const prefixes = items.map(n => Math.floor(n / 65536));
  const prefix = prefixes.sort((a,b) => prefixes.filter(x=>x===b).length - prefixes.filter(x=>x===a).length)[0];
  const maxSeq = Math.max(...items.map(n => n % 65536));
  for(let seq = maxSeq + 1; seq <= 0xFFFF; seq++){
    const cand = prefix * 65536 + seq;
    if(!used.has(cand)) return hex8(cand);
  }
  return '—';
}
/* 新建测点：右键设备 / 顶部与点位栏「新增点位」共用；未选中设备时自动选中 */
async function addPoint(devId){
  const id = await prepareDevicePointAction(devId, '新增点位');
  if(!id) return;
  const m = deviceMeta[id];
  const list = devicePoints[id] || (devicePoints[id] = []);
  const n = list.length + 1;
  const native = typeof isNativeProto === 'function' && isNativeProto(m.proto);
  const a = typeof protoAdapterMeta === 'function' ? protoAdapterMeta(m.proto) : {};
  /* 自动分配地址 / 数据标识，避免新测点是一行全是 '—' 的空壳；原生协议由用户按协议填写地址 */
  const opt = m.proto === 'modbus'
    ? {addr: nextModbusAddr(list)}
    : (native ? {addr: ''} : {di: nextDI(list, m.proto, typeof cjt188DiLenFor === 'function' ? cjt188DiLenFor(m) : undefined)});
  /* 草稿态：先只填表单，**不写入数据模型**；点「保存」才真正新增，取消则丢弃 */
  const name = `新建测点 ${n}`;
  const draftType = native ? (a.dataTypeDefault || '') : 'Word';
  const draft = P(name,'—','—',draftType,'1','r','',opt);
  if(native){ draft.reg = '—'; draft.addr = ''; draft.di = '—'; }
  /* 草稿先给一个建议 ID（未占用），用户可在抽屉里改 */
  draft.pid = nextPid(id);
  /* 保存完整草稿作为脏检测基线，避免未编辑的新增草稿被误判为未保存 */
  pendingPoint = Object.assign({}, draft, {devId:id, name:name, desc:draft.desc, pid:draft.pid});
  /* 抽屉字段按该设备协议切换，并回填草稿值 */
  curProto = m.proto;
  applyProtoFields(m.proto);
  $('#dTitle').textContent = `新增测点 · ${name}`;
  fillDrawer(draft);
  renderEffScale(id, draft.unit, draft.scale);
  $('#drawerSub').textContent = `${m.name} / 新增测点（保存后生效）`;
  openDrawer();
  syncDrawerNav();
  toast(`请在右侧配置测点属性，点「保存」生效`);
}
/* 删除选中的测点：从数据模型移除该行，再重渲染表格并同步统计 */
async function delSelectedPoint(){
  const selDev = $('#tree .tree-row.dev.sel')?.dataset.dev;
  const picked = selDev ? pointSelectedObjects(selDev) : [];
  const liveMode = typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive();
  if(picked.length){
    /* P1：live 下虚拟点位走 /api/point-tools/virtual 删除 */
    if(liveMode && picked.some(p => p.virt)){
      const vps = picked.filter(p => p.virt);
      if(vps.length !== picked.length){ toast('请分开删除虚拟点位与普通点位'); return; }
      if(!(await gwConfirm('确定删除勾选的 ' + vps.length + ' 个虚拟点位？', {title:'删除虚拟点位', danger:true, okText:'删除'}))) return;
      GwLiveBridge.deleteVirtualPoints(vps.map(p => p.pid).filter(Boolean)).catch(err => {
        toast('删除虚拟点位失败：' + ((err && err.message) || '未知错误'));
      });
      return;
    }
    const blocked = picked.filter(isBackendRoPoint);
    if(blocked.length){
      toast('所选测点包含 ' + blocked.length + ' 个模板展开点位（只读），请到「点位模板」页修改或取消勾选后再删除');
      return;
    }
    const meta = deviceMeta[selDev];
    const names = picked.map(p => p.name);
    const preview = names.slice(0, 3).join('、') + (names.length > 3 ? ` 等 ${names.length} 个` : '');
    if(!(await gwConfirm(`确定删除勾选的 ${picked.length} 个测点？\n${preview}`, {title:'删除测点', danger:true, okText:'删除'}))) return;
    const gone = new Set(picked);
    devicePoints[selDev] = (devicePoints[selDev] || []).filter(p => !gone.has(p));
    if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
    let dropped = 0, droppedFw = 0;
    picked.forEach(p => {
      dropped += dropAlarmRulesOfPoint(selDev, p.name);
      droppedFw += typeof dropFwRulesOfPoint === 'function' ? dropFwRulesOfPoint(selDev, p.name) : 0;
    });
    clearPointSelection(selDev);
    renderPoints(selDev);
    toast(`已删除 ${picked.length} 个勾选测点（${meta ? meta.name : selDev}）` + alarmDropNote(dropped)
      + (droppedFw ? `（同时移除 ${droppedFw} 条上送规则）` : ''));
    return;
  }
  const tr = $('#pointRows tr.sel');
  if(!tr){ toast('请先选中一个测点'); return; }
  const devId = tr.dataset.dev, i = +tr.dataset.i;
  const list = devicePoints[devId];
  if(!list || !list[i]){ toast('未找到选中的测点'); return; }
  const p = list[i];
  const meta = deviceMeta[devId];
  if(isBackendRoPoint(p)){
    toast('该测点由设备模板展开，实时模式下只读；请到「点位模板」页修改');
    return;
  }
  if(liveMode && p.virt){
    if(!(await gwConfirm('确定删除虚拟点位「' + p.name + '」？', {title:'删除虚拟点位', danger:true, okText:'删除'}))) return;
    GwLiveBridge.deleteVirtualPoints([p.pid]).catch(err => {
      toast('删除虚拟点位失败：' + ((err && err.message) || '未知错误'));
    });
    return;
  }
  if(!(await gwConfirm(`确定删除测点「${p.name}」？`, {title:'删除测点', danger:true, okText:'删除'}))) return;
  list.splice(i, 1);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  /* 级联：指向该测点的报警规则与上送规则一并移除，避免规则静默改指到别的测点 */
  const dropped = dropAlarmRulesOfPoint(devId, p.name);
  const droppedFw = typeof dropFwRulesOfPoint === 'function' ? dropFwRulesOfPoint(devId, p.name) : 0;
  renderPoints(devId);
  /* 删除后把选中态落到相邻行（否则表格无选中行，删除按钮会再次失效） */
  const rows = $$('#pointRows tr[data-dev]');
  if(rows.length){
    const next = rows[Math.min(i, rows.length - 1)];
    selectPoint(next);
  }
  toast(`已删除测点「${p.name}」（${meta ? meta.name : devId}）` + alarmDropNote(dropped)
    + (droppedFw ? `（同时移除 ${droppedFw} 条上送规则）` : ''));
}
$('#delPointBtn').addEventListener('click', delSelectedPoint);
/* 点表导出：默认整个设备；有勾选时只导出勾选测点（纯前端生成，无需后端） */
function buildPointCsv(devId, picked){
  const list = picked || devicePoints[devId] || [];
  /* 导出与导入共用完整列清单：除了展示列，还带 PID、高级采集/换算/报警/写限制参数和虚拟点位字段 */
  const cols = pointColsOf(devId);
  const val = (p, c) => {
    if(c.en) return p.en === false ? '停用' : '启用';
    if(c.perm) return p.perm === 'rw' ? '读写' : (p.perm === 'w' ? '只写' : '只读');
    if(c.k === 'virt') return p.virt ? '是' : '否';
    if(c.k === 'expr') return p.virt ? (p.expr || '') : '';
    if(c.k === 'srcs') return p.virt ? (Array.isArray(p.srcs) ? p.srcs.join('|') : '') : '';
    return p[c.k] ?? '';
  };
  const cell = v => csvSafeCell(v);
  const lines = [cols.map(c=>c.th), ...list.map(p=>cols.map(c=>val(p,c)))];
  return '\uFEFF' + lines.map(r=>r.map(cell).join(',')).join('\r\n');
}
function exportPointsCsv(devId, picked){
  const meta = deviceMeta[devId];
  if(!meta) return;
  const list = picked || devicePoints[devId] || [];
  const blob = new Blob([buildPointCsv(devId, list)], {type:'text/csv;charset=utf-8'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = '点位表_' + String(meta.name).replace(/[\\/:*?"<>|]/g,'_') + '.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(()=>URL.revokeObjectURL(url), 1000);
  toast(`已导出「${meta.name}」的 ${list.length} 个${picked ? '勾选' : ''}测点`);
}
$('#btnBatchExport').addEventListener('click', ()=>{
  const id = $('#tree .tree-row.dev.sel')?.dataset.dev;
  if(!id){ toast('请先选中一个设备'); return; }
  const picked = pointSelectedObjects(id);
  exportPointsCsv(id, picked.length ? picked : null);
});
$$('.add-point').forEach(b => b.addEventListener('click', () => addPoint()));
/* 取消新增：丢弃草稿，不写入数据模型；取消已有测点修改则只收起抽屉（用户已明确放弃，不再二次确认） */
$('#drawerCancel').addEventListener('click', () => {
  const wasPending = discardPendingPoint();
  closeDrawer(true);
  if(!wasPending) toast('已取消修改');
});

/* 点位行选中（事件委托，兼容动态重建的行） */
function selectPoint(tr){
  if(!tr) return;
  /* 切到已有点位行意味着放弃未落库的新增草稿；不让 pendingPoint 残留到后续保存 */
  if(typeof pendingPoint !== 'undefined' && pendingPoint) pendingPoint = null;
  $$('#pointRows tr').forEach(x => x.classList.remove('sel'));
  tr.classList.add('sel');
  /* 漫游 tabindex 跟随选中行：整张表始终只占一个 Tab 站点 */
  roveTabIndex($$('#pointRows tr[data-dev]'), tr);
  /* 直接从数据对象取值，避免协议列不同导致索引错位；行缺 data-dev/data-i 时安全退出，不抛错 */
  const p = (devicePoints[tr.dataset.dev] || [])[+tr.dataset.i];
  if(!p) return;
  $('#dTitle').textContent = `点位属性 · ${p.name}`;
  fillDrawer(p);
  const ro = isBackendRoPoint(p);
  applyDrawerReadonly(ro);
  const meta = deviceMeta[tr.dataset.dev];
  $('#drawerSub').textContent = (meta ? meta.name : tr.dataset.dev)
    + (ro ? ' / 模板展开点位（只读，请到「点位模板」页修改）' : ' / 可配置参数');
  renderEffScale(tr.dataset.dev, p.unit, p.scale);
  syncDrawerNav();
  if(typeof refreshLogForPointChange === 'function') refreshLogForPointChange();
}
/* 采集 / 换算 / 报警 / 写入扩展字段：读表单并校验，返回 {ok, fields} 或 {ok:false, msg, sel}。
   这些字段后端 PointConfig 全部支持，保存时由 live bridge 写回并落盘。 */
function readPointAdvanced(){
  const val = id => { const el = $('#' + id); return el ? String(el.value == null ? '' : el.value).trim() : ''; };
  const num = (id, label, opt) => {
    const s = val(id);
    if(s === '') return opt && opt.optional ? { empty:true, ok:true } : { ok:false, msg: label + '不能为空', sel:'#' + id };
    if(!/^-?\d+(\.\d+)?$/.test(s) && !/^\.\d+$/.test(s)) return { ok:false, msg: label + '必须是数字', sel:'#' + id };
    const n = Number(s);
    if(!isFinite(n)) return { ok:false, msg: label + '不是有效数字', sel:'#' + id };
    if(opt && opt.int && !Number.isInteger(n)) return { ok:false, msg: label + '必须是整数', sel:'#' + id };
    if(opt && opt.min != null && n < opt.min) return { ok:false, msg: label + '必须 ≥ ' + opt.min, sel:'#' + id };
    if(opt && opt.max != null && n > opt.max) return { ok:false, msg: label + '必须 ≤ ' + opt.max, sel:'#' + id };
    if(opt && opt.gt0 && !(n > 0)) return { ok:false, msg: label + '必须大于 0', sel:'#' + id };
    return { ok:true, n: n, text: s };
  };
  const iv = num('dInterval', '采集周期', { int:true, min:1, max:86400 });
  if(!iv.ok) return { ok:false, msg: iv.msg, sel: iv.sel };
  const presetKey = val('dFormula') || 'linear';
  let formula = '';
  if(presetKey === 'custom'){
    formula = val('dFormulaCustom');
    if(!formula) return { ok:false, msg:'自定义公式不能为空', sel:'#dFormulaCustom' };
    const fErr = formulaSyntaxError(formula);
    if(fErr) return { ok:false, msg: fErr, sel:'#dFormulaCustom' };
  }else{
    const preset = POINT_FORMULA_PRESETS[presetKey];
    if(!preset) return { ok:false, msg:'请选择计算公式', sel:'#dFormula' };
    formula = preset.expr || '';
  }

  const sc = num('dScale', '换算倍率', {});
  /* 倍率与偏移始终必填：作为所选公式的参数代入 */
  if(!sc.ok) return { ok:false, msg: sc.msg, sel: sc.sel };
  if(sc.n === 0) return { ok:false, msg: '换算倍率不能为 0（1:1 透传请填 1）', sel: '#dScale' };
  const to = num('dTimeout', '单点超时', { int:true, min:1, max:600000, optional:true });
  if(!to.ok) return { ok:false, msg: to.msg, sel: to.sel };
  const off = num('dOffset', '偏移量', {});
  if(!off.ok) return { ok:false, msg: off.msg, sel: off.sel };
  /* 数据点上报策略（策略/窗口/函数/死区/心跳）统一在北向配置「目标与参数」配置 */
  const elec = $('#dCtFld') ? !$('#dCtFld').hidden : true;
  /* 非电表隐藏 CT/PT 时仍保留表单里的已有值，避免改任意字段保存就把存量点位变比静默清空 */
  const rawOpt = id => String(($('#' + id) && $('#' + id).value) || '').trim();
  const ct = elec ? num('dCt', 'CT 变比', { gt0:true, optional:true })
    : { ok:true, empty: !rawOpt('dCt'), n:0, text: rawOpt('dCt') };
  if(!ct.ok) return { ok:false, msg: ct.msg, sel: ct.sel };
  const pt = elec ? num('dPt', 'PT 变比', { gt0:true, optional:true })
    : { ok:true, empty: !rawOpt('dPt'), n:0, text: rawOpt('dPt') };
  if(!pt.ok) return { ok:false, msg: pt.msg, sel: pt.sel };
  const writable = $('#dPerm') && ($('#dPerm').value === '读写' || $('#dPerm').value === '只写');
  let wmin = { ok:true, empty:true, n:0, text:'' };
  let wmax = { ok:true, empty:true, n:0, text:'' };
  if(writable){
    wmin = num('dWriteMin', '写入下限', { optional:true });
    if(!wmin.ok) return { ok:false, msg: wmin.msg, sel: wmin.sel };
    wmax = num('dWriteMax', '写入上限', { optional:true });
    if(!wmax.ok) return { ok:false, msg: wmax.msg, sel: wmax.sel };
    if(!wmin.empty && !wmax.empty && wmin.n > wmax.n){
      return { ok:false, msg:'写入下限不能大于写入上限', sel:'#dWriteMin' };
    }
  }
  return { ok:true, fields:{
    scale: String(sc.n),
    interval: String(iv.n), timeout: to.empty ? '' : String(to.n),
    offset: String(off.n),
    ct: ct.empty ? '' : (elec ? String(ct.n) : ct.text), pt: pt.empty ? '' : (elec ? String(pt.n) : pt.text),
    formula: formula,
    writeMin: (writable && !wmin.empty) ? String(wmin.n) : '', writeMax: (writable && !wmax.empty) ? String(wmax.n) : '',
    verifyReadback: (writable && $('#dVerifyReadback') && $('#dVerifyReadback').value === '1') ? '1' : '0'
  } };
}
/* 把校验通过的扩展字段写回前端点位模型；报警阈值改由「报警配置」页规则管理，这里保留模型里已有的旧值不动 */
function applyPointAdvanced(p, f){
  if(!p || !f) return;
  p.interval = f.interval; p.timeout = f.timeout; p.offset = f.offset;
  p.ct = f.ct; p.pt = f.pt; p.formula = f.formula;
  p.writeMin = f.writeMin; p.writeMax = f.writeMax;
  p.verifyReadback = f.verifyReadback || '0';
}
/* 用一个点位对象填充抽屉表单（选中已有测点 / 新建草稿共用） */
function fillDrawer(p){
  applyDrawerReadonly(false);
  markAddrError(false);
  $('#dName').value = p.name;
  $('#dPid').value = p.pid || '';
  markPidError(false);
  $('#dUnit').value = p.unit;
  $('#dDesc').value = p.desc ?? '';
  /* 寄存器类型：白名单外的旧值（英文格式等）回落到按类型+权限推导，避免下拉显示空白 */
  const regSel = $('#dReg');
  regSel.value = REG_TYPES.indexOf(p.reg) >= 0 ? p.reg : regTypeOf(p.type, p.perm);
  $('#dAddr').value = showAddr(p.addr);
  if(typeof syncAddrDecHint === 'function') syncAddrDecHint();
  $('#dNatAddr').value = (p.addr === '—' ? '' : String(p.addr ?? ''));
  $('#dByte').value = p.byte;
  $('#dWord').value = p.word;
  $('#dDi').value = p.di;
  $('#dScale').value = p.scale;
  $('#dEnabled').value = p.en === false ? '0' : '1';
  $('#dPerm').value = p.perm === 'rw' ? '读写' : (p.perm === 'w' ? '只写' : '只读');
  /* 采集 / 换算 / 报警 / 写入扩展字段回填：旧模型缺字段时回落默认值 */
  const txt = v => (v === undefined || v === null) ? '' : String(v);
  $('#dInterval').value = txt(p.interval) === '' ? '1' : txt(p.interval);
  $('#dTimeout').value = txt(p.timeout);
  $('#dOffset').value = txt(p.offset) === '' ? '0' : txt(p.offset);
  $('#dCt').value = txt(p.ct);
  $('#dPt').value = txt(p.pt);
  const formulaPreset = pointFormulaPresetKey(p.formula);
  $('#dFormula').value = formulaPreset;
  const formulaCustomEl = $('#dFormulaCustom');
  if(formulaCustomEl) formulaCustomEl.value = formulaPreset === 'custom' ? txt(p.formula) : '';
  const formulaRawEl = $('#dFormulaRaw'); if(formulaRawEl) formulaRawEl.value = '';
  $('#dWriteMin').value = txt(p.writeMin);
  $('#dWriteMax').value = txt(p.writeMax);
  const verifyReadbackEl = $('#dVerifyReadback');
  if(verifyReadbackEl) verifyReadbackEl.value = (p.verifyReadback === '1' || p.verifyReadback === true) ? '1' : '0';
  syncWriteLimitVisibility();
  /* 原生协议 / 基础协议的数据类型下拉按协议重建（虚拟点位固定基础类型） */
  applyVirtFields(!!p.virt, p.type);
  if(p.virt){
    setDrawerTypeOptions('modbus', p.type);
    $('#dType').value = p.type;
    markVirtError('');
    $('#dVirtExpr').value = p.expr || '';
    renderVirtSrcs(p.srcs || []);
  }
  syncDrawerDirtyTag();
}
/* 抽屉头部未保存标记：与切换 / 关闭时的 drawerDirty() 同一口径，只做可见化 */
function syncDrawerDirtyTag(){
  const tag = $('#drawerDirtyTag');
  if(!tag) return;
  tag.hidden = !drawerDirty();
}
$('#pointRows').addEventListener('change', e => {
  const cb = e.target.closest('.pt-check'); if(!cb) return;
  const tr = cb.closest('tr'); if(!tr || !tr.dataset.dev) return;
  const devId = tr.dataset.dev, i = +tr.dataset.i;
  const p = (devicePoints[devId] || [])[i]; if(!p) return;
  const set = pointSelectionFor(devId);
  if(cb.checked) set.add(p); else set.delete(p);
  pointSelectedObjects(devId);
  syncPointSelectionUI(devId);
});
$('#pointRows').addEventListener('click', async e => {
  if(e.target.closest('.pt-check')) return;       /* 勾选只改批量范围，不切换当前测点 */
  const tr = e.target.closest('tr'); if(!tr) return;
  if(!tr.dataset.dev) return;                      /* 空态占位行不是测点，不能选中 */
  /* 切到其它测点前：抽屉里的未保存修改先确认，取消则保持原选中 */
  if(tr === $('#pointRows tr.sel')){
    if(drawerDirty()) return;                      /* 同一行重复点击不覆盖未保存编辑 */
  }else if(!(await confirmDiscardDrawer('切换测点'))) return;
  /* 点其它行时放弃未保存的新增草稿（草稿从未落库，直接丢弃即可） */
  pendingPoint = null;
  selectPoint(tr);
});
/* 点击点位表空白处（表格内非数据行的区域）：收起点位属性面板 */
$('.table-wrap').addEventListener('click', async e => {
  if(e.target.closest('tr')) return;              /* 点行 / 点表头由行处理逻辑接管 */
  if(!(await closeDrawer())) return;              /* 有未保存修改时先确认，取消则保留 */
  if(pendingPoint) discardPendingPoint();         /* 草稿从未落库，关闭面板即丢弃 */
});
$('#pointRows').addEventListener('dblclick', async e => {
  const tr = e.target.closest('tr'); if(!tr || !tr.dataset.dev) return;
  if(tr !== $('#pointRows tr.sel')){
    if(!(await confirmDiscardDrawer('切换测点'))) return;
    pendingPoint = null;
    selectPoint(tr);
  }
  openDrawer();
});
/* 键盘操作：Tab 到点位行后 Enter / Space 等价「选中并打开属性面板」 */
$('#pointRows').addEventListener('keydown', async e => {
  if(e.target.closest('.pt-check')) return;      /* 让复选框保留原生 Space 切换 */
  const tr = e.target.closest('tr'); if(!tr || !tr.dataset.dev) return;
  /* ↑ / ↓ 在可见（未被查找过滤掉）行之间移动焦点 */
  if(e.key === 'ArrowDown' || e.key === 'ArrowUp'){
    e.preventDefault();
    moveRowFocus($$('#pointRows tr[data-dev]'), tr, e.key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if(e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  if(tr !== $('#pointRows tr.sel') && !(await confirmDiscardDrawer('切换测点'))) return;
  pendingPoint = null;
  selectPoint(tr);
  openDrawer();
});
/* 虚拟点位：入口 + 源寄存器增删 + 公式 / 测试值实时预览 */
$('#addVirtPoint').addEventListener('click', () => addVirtPoint());
$('#dVirtAddSrc').addEventListener('click', () => {
  const cur = $$('#dVirtSrcs .vir-src').map(e => e.value.trim());
  if(cur.length >= 8){ toast('最多支持 8 个源寄存器'); return; }
  renderVirtSrcs(cur.concat(''));
});
$('#dVirtSrcs').addEventListener('click', e => {
  const b = e.target.closest('.d-vsrc-del'); if(!b) return;
  const cur = $$('#dVirtSrcs .vir-src').map(x => x.value.trim());
  if(cur.length <= 1){ toast('至少保留 1 个源寄存器'); return; }
  cur.splice(+b.dataset.vi, 1);
  renderVirtSrcs(cur);
});
$('#dVirtSrcs').addEventListener('input', e => {
  if(e.target.classList.contains('vir-src')) e.target.title = virtRegionText(e.target.value);
  virtPreview();
});
$('#dVirtVals').addEventListener('input', virtPreview);
$('#dVirtExpr').addEventListener('input', virtPreview);
const drawerEl = $('.drawer');
if(drawerEl){
  drawerEl.addEventListener('input', syncDrawerDirtyTag);
  drawerEl.addEventListener('change', syncDrawerDirtyTag);
}
/* P1：点位弹窗上一条/下一条与快捷键、地址进制换算提示 */
const drawerPrevEl = $('#drawerPrev');
if(drawerPrevEl) drawerPrevEl.addEventListener('click', () => navPoint(-1));
const drawerNextEl = $('#drawerNext');
if(drawerNextEl) drawerNextEl.addEventListener('click', () => navPoint(1));
const dAddrInputEl = $('#dAddr');
if(dAddrInputEl) dAddrInputEl.addEventListener('input', () => { if(typeof syncAddrDecHint === 'function') syncAddrDecHint(); });
['#dAddr', '#dPid'].forEach(sel => {
  const el = $(sel); if(!el) return;
  el.addEventListener('input', scheduleDrawerLiveValidation);
  el.addEventListener('blur', validateDrawerFieldsLive);
});
const dRegLiveEl = $('#dReg');
if(dRegLiveEl) dRegLiveEl.addEventListener('change', scheduleDrawerLiveValidation);
['#dFormula', '#dFormulaCustom', '#dFormulaRaw', '#dOffset'].forEach(sel => {
  const el = $(sel); if(!el) return;
  el.addEventListener(sel === '#dFormula' ? 'change' : 'input', syncFormulaPreview);
});
document.addEventListener('keydown', e => {
  if(typeof pointModalOpen !== 'function' || !pointModalOpen()) return;
  if(e.ctrlKey && e.key === 'Enter'){ e.preventDefault(); const b = $('#drawerSave'); if(b && !b.disabled) b.click(); return; }
  if(e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowLeft')){ e.preventDefault(); navPoint(-1); return; }
  if(e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowRight')){ e.preventDefault(); navPoint(1); }
});
