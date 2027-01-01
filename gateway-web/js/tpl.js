/* ===== 点位模板 =====
   同品牌同型号电表的寄存器映射是固定的：把「名称 + 地址 / 公式 + 类型 + 倍率 + 单位」
   存成模板，工作台右键设备「从模板导入」就能一次铺好整张点表，省去逐点录入。
   模板随配置一起进本地快照（刷新不丢，见 config-io.js），跨设备流转仍靠「导出 / 导入」JSON；
   后续接后端时把 pointTemplates 换成接口读写即可，模板结构不用改。 */
const TPL_ID = () => 'tpl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
/* 模板协议用点位表结构 code（与 deviceMeta.proto 同源），显示名另取：
   这样「模板协议 vs 设备协议」的比较不会出现「Modbus RTU ≠ modbus」的假不一致 */
const TPL_PROTOS = [
  {code:'modbus', name:'Modbus（寄存器地址）'},
  {code:'cjt188', name:'CJ/T 188-2018（数据标识 DI）'},
  {code:'dlt645', name:'DL/T 645-2007（数据标识 DI）'},
  {code:'iec101', name:'IEC 101（信息对象地址 IOA）'},
  {code:'iec104', name:'IEC 104（信息对象地址 IOA）'},
  {code:'bacnet', name:'BACnet/IP（对象地址）'},
  {code:'s7comm', name:'西门子 S7（PLC 地址）'},
  {code:'mc', name:'三菱 MC（软元件地址）'},
  {code:'opcua', name:'OPC UA（Node ID）'}
];
const TPL_NATIVE_PROTO_NAMES = {iec101:'IEC 101', iec104:'IEC 104', bacnet:'BACnet/IP', s7comm:'西门子 S7', mc:'三菱 MC', opcua:'OPC UA'};
function tplIsNativeProto(proto){ const v=String(proto||''); return Object.prototype.hasOwnProperty.call(TPL_NATIVE_PROTO_NAMES, v) || (typeof isNativeProto === 'function' && isNativeProto(v)); }
function tplNormalizeProto(proto){ const v=String(proto||'').trim(); return (TPL_PROTOS.some(o => o.code === v) || Object.prototype.hasOwnProperty.call(TPL_NATIVE_PROTO_NAMES, v)) ? v : 'modbus'; }
const tplProtoName = code => (TPL_PROTOS.find(o => o.code === code) || {}).name || TPL_NATIVE_PROTO_NAMES[code] || '未指定';
const tplProtoShort = code => ({modbus:'Modbus', cjt188:'CJ/T 188', dlt645:'DL/T 645', ...TPL_NATIVE_PROTO_NAMES}[code] || '未指定');
/* 原生协议点位的地址标签 / 数据类型选项 / 地址格式校验统一复用点位配置口径 */
function tplProtoMeta(proto){ return typeof protoAdapterMeta === 'function' ? protoAdapterMeta(proto) : {}; }
function tplNativeAddrLabel(proto){ return tplProtoMeta(proto).addrLabel || '协议地址'; }
function tplTypeOptions(proto, current){
  const native = tplIsNativeProto(proto);
  const meta = tplProtoMeta(proto);
  const opts = native && Array.isArray(meta.dataTypes) && meta.dataTypes.length
    ? meta.dataTypes.slice()
    : ['Boolean','Short','Word','Float'];
  const cur = current === undefined || current === null ? '' : String(current);
  if(cur && opts.indexOf(cur) < 0) opts.push(cur);
  return opts;
}
function tplTypeSelectHtml(proto, current, attrs){
  const native = tplIsNativeProto(proto);
  const cur = current === undefined || current === null ? '' : String(current);
  const opts = tplTypeOptions(proto, cur);
  const sel = native ? (cur !== '' ? cur : (tplProtoMeta(proto).dataTypeDefault || '')) : (cur || opts[0]);
  return opts.map(v => {
    const label = native && v === '' ? '默认（协议默认）' : v;
    return `<option value="${escHtml(v)}"${v === sel ? ' selected' : ''}>${escHtml(label)}</option>`;
  }).join('');
}
function tplNativeAddrError(proto, raw){
  if(typeof nativeAddrFormatError === 'function') return nativeAddrFormatError(proto, raw);
  const addr = String(raw == null ? '' : raw).trim();
  if(!addr || addr === '—') return '请填写' + tplNativeAddrLabel(proto);
  return '';
}
/* 模板点位：普通点存 寄存器类型 + 地址；组合量（如 32 位电度）存 virt + 公式 + 源寄存器 */
const TPL_BUILTIN = [
  {
    id: 'tpl-acrel-dtsd1352',
    name: '安科瑞 DTSD1352 三相电表',
    vendor: '安科瑞', model: 'DTSD1352', proto: 'modbus',
    meterType: '电表', pt: '100', ct: '20',
    note: '示例模板：寄存器地址取自厂家说明书；PT/CT 为建议变比，套用到默认值（1）的电表设备时会自动沿用',
    points: [
      {name:'A 相电压', addr:'0000H', reg:'输入寄存器(3xxxx)', type:'Float', scale:'0.1', unit:'V', desc:'二次侧电压'},
      {name:'A 相电流', addr:'0002H', reg:'输入寄存器(3xxxx)', type:'Float', scale:'0.001', unit:'A', desc:'二次侧电流'},
      {name:'A 相有功功率', addr:'0004H', reg:'输入寄存器(3xxxx)', type:'Float', scale:'0.01', unit:'kW', desc:'单相有功功率'},
      /* 32 位组合量：30064 为高字、30065 为低字，工程量 = (高字 × 65536 + 低字) / 1000 */
      {name:'吸收有功电能二次侧', virt:true, expr:'(R1*65536+R2)/1000', srcs:['30064','30065'], unit:'kWh', desc:'高字 × 65536 + 低字，再除 1000'}
    ]
  }
];
let pointTemplates = JSON.parse(JSON.stringify(TPL_BUILTIN));
let tplCur = '';            /* 当前选中模板 id */
/* 模板的综合变比 = PT × CT（建议值：套用到变比仍为默认 1 的电表设备时自动沿用） */
function tplRatio(t){
  const ok = v => { const n = Number(v); return isFinite(n) && n > 0 ? n : 1; };
  return ok(t && t.pt) * ok(t && t.ct);
}
/* 模板的变比口径文案：与设备口径一致——只有电表乘变比，其它表种只乘点位偏移 */
const tplRatioCatText = type => ((type || '其它') === '电表'
  ? '电压×PT、电流×CT、功率类×PT×CT'
  : `非电表（${type || '其它'}）不乘变比，只乘点位偏移`);
let tplSavedAt = null;      /* 最近一次保存模板信息的时间（页头展示） */
let tplAddOpen = false;     /* 模板页内「添加点位」小表单是否展开 */
let tplAddKind = 'collect'; /* 小表单当前类型：collect 采集点位 / virt 虚拟点位 */
let tplEditIdx = -1;        /* 行内编辑中的点位下标，-1 表示没有 */
let tplQ = '';              /* 模板列表搜索关键字（名称 / 厂商 / 型号 / 协议 / 计量类型） */
let tplProto = '';          /* 模板列表协议筛选：'' 为全部 */
/* 计量与变比段在窄屏默认折叠；宽屏 toggle 隐藏、内容直接展开，不改变原布局 */
let tplMeterOpen = !(window.matchMedia && window.matchMedia('(max-width:1180px)').matches);
let tplMeterUserSet = false;
/* 「添加点位」小表单的草稿：按模板 id 存。表单会随详情区重建（切模板 / 切页 / 保存），
   不存的话已填内容静默丢失 —— 实测填了名称再切模板回来就空了 */
let tplAddDrafts = {};
const TPL_ADD_FIELDS = ['tplPtKind','tplPtName','tplPtUnit','tplPtDesc','tplPtReg','tplPtAddr','tplPtType','tplPtScale','tplPtOffset','tplPtSrcs','tplPtExpr'];
/* ---------- 取用 ---------- */
function tplById(id){ return pointTemplates.find(t => t.id === id) || null; }
/* 模板重名兜底：同名时追加「(2)」「(3)」…。导入同一份文件两次、或删掉中间模板后新建，
   列表里都不该出现两个一模一样的名字（根本分不清哪个是哪个） */
function tplUniqueName(name, pool){
  const base = String(name || '').trim();
  const list = pool || pointTemplates;
  if(!base || !list.some(t => t.name === base)) return base;
  let n = 2;
  while(list.some(t => t.name === base + ' (' + n + ')')) n++;
  return base + ' (' + n + ')';
}
function tplPointCount(t){ return (t.points || []).length; }
function tplTemplateMatch(t, q, proto){
  if(!t) return false;
  if(proto && t.proto !== proto) return false;
  const s = String(q || '').trim().toLowerCase();
  if(!s) return true;
  return [t.name, t.vendor, t.model, t.meterType, tplProtoName(t.proto), tplProtoShort(t.proto)]
    .some(v => String(v || '').toLowerCase().includes(s));
}
function tplFilterMatch(t){ return tplTemplateMatch(t, tplQ, tplProto); }
function tplFilteredTemplates(){ return pointTemplates.filter(tplFilterMatch); }
function tplFilterActive(){ return !!(String(tplQ || '').trim() || tplProto); }
/* 当前模板被搜索 / 协议筛选藏起来时，在新建 / 导入 / 改名 / 删除后的选中场景自动清空筛选，
   避免「新模板已选中但左侧看不见」。用户主动输入筛选时不会自动清空。 */
function tplRevealCurrent(){
  const t = tplById(tplCur);
  if(!t || tplFilterMatch(t)) return;
  tplQ = '';
  tplProto = '';
  const s = $('#tplSearch'); if(s) s.value = '';
  const p = $('#tplProtoFilter'); if(p) p.value = '';
}
/* 采集类点位显示：Modbus 显示寄存器类型 + 地址，CJ/T 188 / DL/T 645 显示数据标识 DI；
   虚拟点位始终显示源寄存器与公式。与行内编辑 / 添加表单的 isModbus 口径保持一致 */
function tplPointAddrText(p, proto){
  if(p.virt) return 'R ' + (p.srcs || []).join(' / ') + ' · ' + (p.expr || '');
  if(tplIsNativeProto(proto))
    return (p.addr || '—') + (p.type ? ' · ' + p.type : '');
  if(proto !== 'modbus') return 'DI · ' + (p.di || '—');
  return (p.reg || '—') + ' · ' + showAddr(p.addr);
}
/* ---------- 页面渲染 ---------- */
function renderTemplates(){
  if(!pointTemplates.some(t => t.id === tplCur)) tplCur = pointTemplates[0] ? pointTemplates[0].id : '';
  tplRenderList();
  tplUpdateCount();
  renderTplDetail();
}
/* 左侧列表只建一次：原来每次刷新都重建 N 个节点并重绑 2N 个监听，
   还会把键盘焦点与 hover 状态打掉。现在结构真变了（增删 / 改名 / 点数变）才重建 */
function tplRenderList(){
  const list = $('#tplList');
  if(!list) return;
  if(list.dataset.built !== '1'){
    list.addEventListener('click', e => {
      const it = e.target.closest('[data-tpl]');
      if(it) tplSelect(it.dataset.tpl);
    });
    list.addEventListener('keydown', e => {
      const it = e.target.closest('[data-tpl]');
      if(!it) return;
      const items = $$('#tplList [data-tpl]');
      const i = items.indexOf(it);
      let n = -1;
      if(e.key === 'ArrowUp' || e.key === 'ArrowLeft')        n = (i - 1 + items.length) % items.length;
      else if(e.key === 'ArrowDown' || e.key === 'ArrowRight') n = (i + 1) % items.length;
      else if(e.key === 'Home')                               n = 0;
      else if(e.key === 'End')                                n = items.length - 1;
      else if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); tplSelect(it.dataset.tpl); return; }
      else return;
      e.preventDefault();
      tplSelect(items[n].dataset.tpl);
    });
    list.dataset.built = '1';
  }
  /* 指纹：模板集合 + 名字 + 厂商型号 + 协议 / 计量类型 + 点数 + 当前筛选，任一项变了才重建列表 */
  const visible = tplFilteredTemplates();
  const sig = tplQ + '#' + tplProto + '#'
    + visible.map(t => t.id + '|' + t.name + '|' + (t.vendor || '') + '|'
      + (t.model || '') + '|' + (t.proto || '') + '|' + (t.meterType || '') + '|'
      + tplPointCount(t)).join(';');
  if(list.dataset.sig !== sig){
    list.innerHTML = visible.length ? visible.map(t => {
      const vendorModel = [t.vendor, t.model].filter(Boolean).join(' · ') || '未填厂商 / 型号';
      const tip = [t.name, vendorModel, tplProtoName(t.proto), t.meterType].filter(Boolean).join(' · ');
      return `
      <div class="fp-nav-item" data-tpl="${escHtml(t.id)}" tabindex="-1" role="button" title="${escHtml(tip)}">
        <svg class="icon"><use href="#i-file"/></svg>
        <span class="al-main">
          <span class="al-name">${escHtml(t.name)}</span>
          <span class="al-sub">
            <span class="tpl-sub-txt">${escHtml(vendorModel)}</span>
            <span class="tpl-proto-badge" title="${escHtml('协议：' + tplProtoName(t.proto))}">${escHtml(tplProtoShort(t.proto))}</span>
            ${t.meterType ? `<span class="tpl-type-badge" title="计量类型">${escHtml(t.meterType)}</span>` : ''}
          </span>
        </span>
        <span class="tag">${tplPointCount(t)}</span>
      </div>`;
    }).join('') : (pointTemplates.length
      ? '<div class="fp-empty">没有匹配的模板，调整搜索关键字或协议筛选</div>'
      : '<div class="fp-empty">暂无模板：到南向配置右键设备「保存为点位模板」，或点「新建模板」</div>');
    list.dataset.sig = sig;
  }
  /* 选中态单独同步（列表不重建也能切）；tabindex 用 roving 方式：
     只有当前项进 Tab 序列，其余靠方向键走，避免 N 个模板占 N 个 tab 停靠点 */
  $$('#tplList [data-tpl]').forEach(el => {
    const on = el.dataset.tpl === tplCur;
    el.classList.toggle('on', on);
    el.tabIndex = on ? 0 : -1;
    if(on) el.setAttribute('aria-current', 'true');
    else el.removeAttribute('aria-current');
  });
}
function tplUpdateCount(){
  const el = $('#tplCount');
  if(!el) return;
  const total = pointTemplates.reduce((n, t) => n + tplPointCount(t), 0);
  if(!pointTemplates.length){ el.textContent = '暂无模板'; return; }
  const visible = tplFilteredTemplates().length;
  el.textContent = tplFilterActive()
    ? `${visible} / ${pointTemplates.length} 个模板 · ${total} 个点位`
    : `${pointTemplates.length} 个模板 · ${total} 个点位`;
}
async function tplSelect(id){
  if(id === tplCur) return;
  if(!(await tplConfirmDiscard())) return;
  tplCur = id;
  tplEditIdx = -1;
  renderTemplates();
  const el = document.querySelector('#tplList [data-tpl="' + id + '"]');
  if(el) el.focus();
}
function tplField(t, k, label, ph){
  return `<div class="fld"><label>${label}</label><input data-tk="${k}" value="${escHtml(t[k] || '')}" placeholder="${escHtml(ph || '')}" /></div>`;
}
function renderTplDetail(){
  const t = tplById(tplCur);
  const body = $('#tplBody');
  if(!t){
    $('#tplTitle').textContent = '模板详情';
    $('#tplHint').textContent = '—';
    body.innerHTML = '<div class="fp-empty">请选择左侧模板；新模板可在南向配置右键设备「保存为点位模板」生成</div>';
    tplUpdateStamp();
    return;
  }
  $('#tplTitle').textContent = t.name;
  $('#tplHint').textContent = `${tplPointCount(t)} 个点位 · ${tplProtoName(t.proto)}`;
  body.innerHTML = `
    <div class="fp-form">
      <div class="fp-fsec">模板信息</div>
      <div class="fp-frow">
        ${tplField(t, 'name', '模板名称', '如 安科瑞 DTSD1352 三相电表')}
        ${tplField(t, 'vendor', '厂商', '如 安科瑞')}
        ${tplField(t, 'model', '型号', '如 DTSD1352')}
        <div class="fld"><label>协议</label><select data-tk="proto">
          ${TPL_PROTOS.map(o => `<option value="${o.code}"${o.code === t.proto ? ' selected' : ''}>${escHtml(o.name)}</option>`).join('')}
        </select></div>
      </div>
      <div class="fp-frow">
        <div class="fld"><label>默认采集周期 (s)</label><input data-tk="defaultInterval" type="number" min="1" step="1" value="${escHtml(String(t.defaultInterval || 5))}" /></div>
        <div class="fld"><label>默认字节序</label><select data-tk="defaultByteOrder">
          ${['ABCD','BADC','CDAB','DCBA'].map(v => `<option value="${v}"${v === (t.defaultByteOrder || 'ABCD') ? ' selected' : ''}>${v}</option>`).join('')}
        </select></div>
        <div class="fld full"><label>说明</label><input data-tk="note" value="${escHtml(t.note || '')}" placeholder="如 寄存器地址取自 XX 版说明书 / 二次侧变比 100/5" /></div>
      </div>
      <div class="tpl-meter-sec${tplMeterOpen ? '' : ' collapsed'}" id="tplMeterSec">
        <button type="button" class="tpl-meter-toggle" id="tplMeterToggle" aria-expanded="${tplMeterOpen ? 'true' : 'false'}" aria-controls="tplMeterBody">
          <span class="tpl-meter-title">计量与变比</span>
          <span class="tpl-meter-summary" id="tplMeterSummary"></span>
          <span class="tpl-meter-caret" aria-hidden="true">▾</span>
        </button>
        <div id="tplMeterBody">
          <div class="fp-frow">
            <div class="fld"><label>计量类型</label><select data-tk="meterType">
              ${METER_TYPES.map(x => `<option${x === (t.meterType || '其它') ? ' selected' : ''}>${escHtml(x)}</option>`).join('')}
            </select></div>
            <div class="fld"><label>PT 变比</label><input data-tk="pt" value="${escHtml(t.pt || '1')}" placeholder="如 100" /></div>
            <div class="fld"><label>CT 变比</label><input data-tk="ct" value="${escHtml(t.ct || '1')}" placeholder="如 20" /></div>
            <div class="fld"><label>综合变比</label><input id="tplRatioVal" value="${escHtml(fmtScale(tplRatio(t)))}" readonly /></div>
            <div class="fld full"><label>倍率口径</label><input id="tplRatioCat" value="${escHtml(tplRatioCatText(t.meterType))}" readonly /></div>
          </div>
        </div>
      </div>
      <div class="fp-sep"></div>
      <div class="fp-fsec">点位列表<span class="tag" id="tplPtCount">${tplPointCount(t)}</span>
        <button class="btn-light${tplAddOpen ? ' on' : ''} gw-ml-auto" id="tplAddPoint" aria-expanded="${tplAddOpen ? 'true' : 'false'}" title="在当前模板里手工新增一个点位"><svg class="icon"><use href="#i-plus"/></svg>添加点位</button>
      </div>
      ${tplPointForm(t)}
      <!-- 点位表单独成块：增删点位只重绘这里，不冲掉上面未保存的模板信息 -->
      <div id="tplPtWrap">${tplPointsBlock(t)}</div>
      <div class="tpl-actions">
        <button class="btn-light" id="tplCopy" type="button" title="基于当前模板复制一个新模板（含全部点位）"><svg class="icon"><use href="#i-copy"/></svg>复制模板</button>
        <button class="btn-light danger" id="tplDel"><svg class="icon"><use href="#i-trash"/></svg>删除模板</button>
        <span class="hint">删除模板不影响已经导入到设备的点位</span>
      </div>
    </div>`;
  tplSyncMeter();
  tplSyncMeterOpen();
  tplRestoreDraft();
  tplClearError();
  tplUpdateStamp();
}
/* 模板计量类型联动：PT / CT 始终可填（与设备表单口径一致），综合变比实时显示 PT×CT；
   套用时只有目标设备为「电表」才应用建议变比（见 applyTemplate），非电表仅保留数值 */
function tplSyncMeter(){
  const sel = $('#tplBody [data-tk="meterType"]');
  if(!sel) return;
  const get = k => { const el = $('#tplBody [data-tk="' + k + '"]'); return el ? el.value.trim() : ''; };
  const rv = $('#tplRatioVal');
  if(rv) rv.value = fmtScale(tplRatio({pt: get('pt'), ct: get('ct')}));
  const cat = $('#tplRatioCat');
  if(cat) cat.value = tplRatioCatText(sel.value);
  const sum = $('#tplMeterSummary');
  if(sum){
    const mt = sel.value || '其它';
    const pt = get('pt') || '1', ct = get('ct') || '1';
    sum.textContent = mt === '电表'
      ? `${mt} · PT ${pt} / CT ${ct} · 综合 ${fmtScale(tplRatio({pt, ct}))}`
      : `${mt} · PT ${pt} / CT ${ct}（不乘变比）`;
  }
}
/* 计量与变比段：只在窄屏显示折叠按钮；宽屏 toggle 隐藏、内容直接展开 */
function tplSyncMeterOpen(){
  const sec = $('#tplMeterSec');
  if(!sec) return;
  sec.classList.toggle('collapsed', !tplMeterOpen);
  const btn = $('#tplMeterToggle');
  if(btn) btn.setAttribute('aria-expanded', tplMeterOpen ? 'true' : 'false');
}
/* 模板点位表 / 空态（行内编辑中的那一行换成输入控件） */
function tplPointsBlock(t){
  if(!t.points.length){
    return '<div class="fp-empty">该模板还没有点位：可在上面直接添加，或在南向配置右键设备「保存为点位模板」把整张点表复制过来</div>';
  }
  const rows = t.points.map((p, i) => {
    if(i === tplEditIdx) return tplEditRow(p, i, t);
    /* 地址 / 公式文本被 title 与单元格引用两次，算一次就够 */
    const addr = tplPointAddrText(p, t.proto);
    const nameTitle = p.name + (p.desc ? ' · ' + p.desc : '');
    return `
    <tr class="${p.virt ? 'tpl-virt' : ''}">
      <td title="${escHtml(nameTitle)}">${p.virt ? '<span class="tag rw">虚拟</span>' : ''}${escHtml(p.name)}${p.desc ? `<div class="tpl-desc-sub">${escHtml(p.desc)}</div>` : ''}</td>
      <td class="tpl-mono" title="${escHtml(addr)}">${escHtml(addr)}</td>
      <td>${escHtml(p.type || (p.virt ? 'Float' : '—'))}</td>
      <td>${escHtml(p.virt ? '—' : (p.scale === undefined || p.scale === '' ? '1' : p.scale))}</td>
      <td>${escHtml(p.virt ? '—' : (p.offset === undefined || p.offset === '' ? '0' : p.offset))}</td>
      <td>${escHtml(p.unit || '—')}</td>
      <td class="tpl-erow-act">
        <button class="fp-lnk" data-tpedit="${i}" title="就地修改该点位">编辑</button>
        <button class="fp-lnk" data-tpdel="${i}" title="从模板中移除该点位">移除</button>
      </td>
    </tr>`;
  }).join('');
  const isModbus = t.proto === 'modbus';
  const isNative = tplIsNativeProto(t.proto);
  const addrHead = isModbus
    ? '寄存器地址 / 公式'
    : (isNative ? (tplNativeAddrLabel(t.proto) + ' / 公式') : '数据标识 / 公式');
  return `
    <div class="fp-hint tpl-conv-hint">换算口径：工程量 = 原始值 × 倍率 + 偏移量；虚拟点位按公式计算，电表再按单位乘 PT/CT 变比。</div>
    <div class="tpl-tblwrap">
      <table class="tpl-table">
        <thead><tr><th>名称 / 说明</th><th>${escHtml(addrHead)}</th><th>类型</th><th>倍率</th><th>偏移量</th><th>单位</th><th>操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}
/* 行内编辑行：点位类型不可在此切换（要换类型就移除后重加），其余字段就地改 */
function tplEditRow(p, i, t){
  const isModbus = t.proto === 'modbus';
  const isNative = tplIsNativeProto(t.proto);
  const natHint = String(tplProtoMeta(t.proto).addrHint || '').replace(/^如\s*/, '');
  const addrCell = p.virt
    ? `<div class="tpl-estack">
         <input class="tpl-in" data-ek="srcs" value="${escHtml((p.srcs || []).join(','))}" placeholder="30064,30065" title="源寄存器：逗号分隔的 5 位绝对地址" />
         <input class="tpl-in" data-ek="expr" value="${escHtml(p.expr || '')}" placeholder="(R1*65536+R2)/1000" title="计算公式" />
       </div>`
    : (isModbus
        ? `<div class="tpl-estack">
             <select class="tpl-in" data-ek="reg">${REG_TYPES.map(r => `<option${r === p.reg ? ' selected' : ''}>${escHtml(r)}</option>`).join('')}</select>
             <input class="tpl-in" data-ek="addr" value="${escHtml(showAddr(p.addr))}" placeholder="000AH" />
           </div>`
        : (isNative
            ? `<input class="tpl-in" data-ek="addr" value="${escHtml(p.addr || '')}" placeholder="${escHtml(natHint || tplNativeAddrLabel(t.proto))}" title="${escHtml(tplNativeAddrLabel(t.proto))}" />`
            : `<input class="tpl-in" data-ek="di" value="${escHtml(p.di || '')}" placeholder="0001 / 00000000000001 / 00010000" />`));
  return `
    <tr class="${p.virt ? 'tpl-virt' : ''}" data-erow="${i}">
      <td>
        <div class="tpl-estack">
          <input class="tpl-in" data-ek="name" value="${escHtml(p.name)}" placeholder="点位名称" />
          <input class="tpl-in" data-ek="desc" value="${escHtml(p.desc || '')}" placeholder="说明（可选）" />
        </div>
      </td>
      <td>${addrCell}</td>
      <td>${p.virt ? '<span class="tpl-mono">Float</span>'
        : `<select class="tpl-in" data-ek="type">${tplTypeSelectHtml(t.proto, p.type)}</select>`}</td>
      <td>${p.virt ? '<span class="tpl-mono">—</span>'
        : `<input class="tpl-in" data-ek="scale" value="${escHtml(p.scale === undefined || p.scale === '' ? '1' : p.scale)}" placeholder="如 0.1" inputmode="decimal" title="换算倍率：工程量 = 原始值 × 倍率 + 偏移量" />`}</td>
      <td>${p.virt ? '<span class="tpl-mono">—</span>'
        : `<input class="tpl-in" data-ek="offset" value="${escHtml(p.offset === undefined || p.offset === '' ? '0' : p.offset)}" placeholder="如 0" inputmode="decimal" title="偏移量：倍率之后相加，可为负数" />`}</td>
      <td><input class="tpl-in" data-ek="unit" value="${escHtml(p.unit || '')}" placeholder="如 V" /></td>
      <td class="tpl-erow-act">
        <button class="fp-lnk" id="tplPtRowSave">保存</button>
        <button class="fp-lnk" id="tplPtRowCancel">取消</button>
      </td>
    </tr>`;
}
/* 校验失败就地提示：出错字段红框 + 聚焦 + 表单底部红字（与系统配置页同一口径）。
   #tplErr 在 #tplBody 之外，重绘不会自动清，切模板 / 重新输入 / 成功时都要显式清掉。 */
function tplShowError(msg, el){
  tplClearError();
  if(el){ el.classList.add('bad'); el.focus(); }
  const box = $('#tplErr');
  if(box) box.textContent = msg;
}
function tplClearError(){
  const bad = $$('#tplBody .bad');
  bad.forEach(el => el.classList.remove('bad'));
  const box = $('#tplErr');
  if(box) box.textContent = '';
}
/* 模板点位换算参数校验：倍率必须为非 0 有限数字，偏移量必须为有限数字（可为负数）；
   与后端模板校验/展开口径一致，避免把非法值写进模板。 */
function tplCheckScaleOffset(scaleRaw, offsetRaw, fScale, fOffset){
  const scaleTxt = String(scaleRaw == null ? '' : scaleRaw).trim() || '1';
  const offsetTxt = String(offsetRaw == null ? '' : offsetRaw).trim() || '0';
  const sc = Number(scaleTxt);
  if(!isFinite(sc) || sc === 0){ tplShowError('倍率必须是有限数字且不能为 0（如 0.1 / 1）', fScale); return null; }
  const off = Number(offsetTxt);
  if(!isFinite(off)){ tplShowError('偏移量必须是数字（可为负数，如 0 / -10）', fOffset); return null; }
  return {scale: scaleTxt, offset: offsetTxt};
}
/* 行内编辑保存：校验口径与「添加点位」一致，查重时排除自身 */
function tplSaveRow(i){
  const t = tplById(tplCur);
  const tr = $('#tplPtWrap tr[data-erow="' + i + '"]');
  const old = t && t.points[i];
  if(!t || !tr || !old){ tplEditIdx = -1; tplRefreshPoints(); return; }
  const get = k => { const el = tr.querySelector('[data-ek="' + k + '"]'); return el ? el.value.trim() : ''; };
  const f = k => tr.querySelector('[data-ek="' + k + '"]');
  const name = get('name');
  if(!name){ tplShowError('点位名称不能为空', f('name')); return; }
  if(t.points.some((p, j) => j !== i && p.name === name)){
    tplShowError('模板里已有同名点位「' + name + '」', f('name')); return;
  }
  const unit = get('unit') || '—';
  const desc = get('desc');
  const numPair = old.virt ? null : tplCheckScaleOffset(get('scale'), get('offset'), f('scale'), f('offset'));
  if(!old.virt && !numPair) return;
  let p;
  if(old.virt){
    if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
      tplShowError('实时模式暂未接入虚拟点位（后端模板不支持虚拟点位公式），无法保存该点位', f('expr'));
      return;
    }
    const srcs = get('srcs').split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
    if(!srcs.length){ tplShowError('虚拟点位至少需要 1 个源寄存器', f('srcs')); return; }
    const bad = srcs.find(s => !/^[0134]\d{4}$/.test(s));
    if(bad){ tplShowError('源寄存器地址「' + bad + '」不合法：请填 5 位绝对地址，如 30064', f('srcs')); return; }
    const expr = get('expr');
    const r = virtEval(expr, srcs.map(() => 1));
    if(!r.ok){ tplShowError('公式有误：' + r.msg, f('expr')); return; }
    p = {name: name, virt: true, expr: expr, srcs: srcs, unit: unit, desc: desc};
  }else if(tplIsNativeProto(t.proto)){
    const addr = get('addr');
    const err = tplNativeAddrError(t.proto, addr);
    if(err){ tplShowError(err, f('addr')); return; }
    const dup = t.points.some((x, j) => j !== i && !x.virt
      && String(x.addr || '').trim().toLowerCase() === addr.toLowerCase());
    if(dup){ tplShowError('模板里已有相同地址的点位（' + addr + '）', f('addr')); return; }
    p = {name: name, addr: addr, type: get('type'), scale: numPair.scale, offset: numPair.offset, unit: unit, desc: desc};
  }else if(t.proto === 'modbus'){
    const reg = get('reg') || old.reg;
    const raw = get('addr');
    if(!raw){ tplShowError('请输入寄存器地址', f('addr')); return; }
    if(!addrValid(raw)){ tplShowError('寄存器地址「' + raw + '」不合法：HEX 为 1~4 位十六进制，H 可省略', f('addr')); return; }
    const addr = parseAddr(raw);
    const dup = t.points.some((x, j) => j !== i && !x.virt && x.reg === reg
      && addrNum(x.addr) !== null && addrNum(x.addr) === addrNum(addr));
    if(dup){ tplShowError('模板里已有相同地址的点位（' + reg + ' ' + showAddr(addr) + '）', f('addr')); return; }
    p = {name: name, reg: reg, addr: addr, type: get('type') || old.type || 'Word',
         scale: numPair.scale, offset: numPair.offset, unit: unit, desc: desc};
  }else{
    const raw = get('di');
    if(!/^[0-9A-Fa-f]{1,14}H?$/.test(raw)){ tplShowError('数据标识 (DI)「' + raw + '」不合法：DL/T645 为 8 位、CJ/T188 为 4 或 14 位十六进制', f('di')); return; }
    const di = tplNormDi(raw, t.proto);
    if(!di){ tplShowError('数据标识 (DI)「' + raw + '」格式非法：DL/T645 为 8 位、CJ/T188 为 4 或 14 位十六进制', f('di')); return; }
    if(t.points.some((x, j) => j !== i && !x.virt && tplNormDi(x.di, t.proto) === di)){
      tplShowError('模板里已有相同数据标识的点位（' + di + '）', f('di')); return;
    }
    p = {name: name, di: di, type: get('type') || old.type || 'Word', scale: numPair.scale, offset: numPair.offset, unit: unit, desc: desc};
  }
  /* 保留原点位的运行时字段（由设备保存来的点位带 val / q 等，不因改地址丢掉） */
  const keep = {};
  ['val','q','en','cmd','perm','byte','word','offset','ct','pt','formula','interval','timeout',
   'alarmHi','alarmLo','writeMin','writeMax'].forEach(k => {
    if(old[k] !== undefined) keep[k] = old[k];
  });
  t.points[i] = Object.assign(keep, p);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  tplEditIdx = -1;
  tplClearError();
  tplRefreshPoints();
  toast('点位「' + name + '」已更新');
}
/* 只重绘点位表与计数（保住模板信息里未保存的输入） */
function tplRefreshPoints(){
  const t = tplById(tplCur);
  if(!t){ renderTemplates(); return; }
  const wrap = $('#tplPtWrap');
  if(!wrap){ renderTemplates(); return; }
  wrap.innerHTML = tplPointsBlock(t);
  const cnt = $('#tplPtCount'); if(cnt) cnt.textContent = tplPointCount(t);
  $('#tplHint').textContent = `${tplPointCount(t)} 个点位 · ${tplProtoName(t.proto)}`;
  const item = $('#tplList [data-tpl="' + t.id + '"] .tag');
  if(item) item.textContent = tplPointCount(t);
  /* 复用统一计数口径：存在搜索/协议筛选时保持「命中/总数」，不被点位增删重置成全量计数 */
  tplUpdateCount();
  /* 行内编辑 / 保存 / 取消也会改变未保存状态；这里统一刷新页头与卡头指示 */
  tplUpdateStamp();
}
/* ---------- 模板页内新增点位 ----------
   表单不重建（只切显隐），切换类型 / 展开收起都不会丢掉已填内容；
   字段随模板协议变化：Modbus 填寄存器类型 + 地址，仪表协议填数据标识 DI。 */
/* 小表单的两套字段（采集 / 虚拟）按当前类型切显隐 */
function tplSyncAddKind(){
  $$('#tplBody [data-tplkind]').forEach(el => {
    el.style.display = el.dataset.tplkind === tplAddKind ? '' : 'none';
  });
}
/* 采集当前草稿：全空就当没有草稿，避免把「清空后的默认值」当成用户输入存着 */
function tplCaptureDraft(){
  if(!tplCur) return;
  const d = {};
  let any = false;
  TPL_ADD_FIELDS.forEach(id => {
    const el = document.getElementById(id);
    if(!el) return;
    d[id] = el.value;
    if(el.value) any = true;
  });
  if(any) tplAddDrafts[tplCur] = d;
  else delete tplAddDrafts[tplCur];
}
/* 回填草稿：下拉先确认值仍在白名单里，否则会被置成空选中 */
function tplRestoreDraft(){
  const d = tplAddDrafts[tplCur];
  if(!d) return;
  TPL_ADD_FIELDS.forEach(id => {
    const el = document.getElementById(id);
    if(!el || d[id] === undefined) return;
    if(el.tagName === 'SELECT' && !Array.from(el.options).some(o => o.value === d[id])) return;
    el.value = d[id];
  });
  if(d.tplPtKind) tplAddKind = d.tplPtKind;
  tplSyncAddKind();
}
function tplPointForm(t){
  const isModbus = t.proto === 'modbus';
  const isNative = tplIsNativeProto(t.proto);
  const natLabel = isNative ? tplNativeAddrLabel(t.proto) : '数据标识 (DI)';
  const natHint = String(tplProtoMeta(t.proto).addrHint || '').replace(/^如\s*/, '');
  const addrLabel = isModbus ? '寄存器地址' : (isNative ? natLabel : '数据标识 (DI)');
  const addrPh = isModbus ? '如 000AH，H 可省略' : (isNative ? (natHint || natLabel) : '如 0001（CJT4位）/ 00000000000001（CJT14位）/ 00010000（DLT8位）');
  const typeDefault = tplIsNativeProto(t.proto) ? (tplProtoMeta(t.proto).dataTypeDefault || '') : '';
  return `
  <div class="fp-rform${tplAddOpen ? ' on' : ''}" id="tplAddForm">
    <div class="fp-frow">
      <div class="fld"><label>点位类型</label><select id="tplPtKind">
        <option value="collect"${tplAddKind === 'collect' ? ' selected' : ''}>采集点位</option>
        <option value="virt"${tplAddKind === 'virt' ? ' selected' : ''}${(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()) ? ' disabled' : ''}>虚拟点位（公式${(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()) ? ' · 实时模式暂不支持' : ''}）</option>
      </select></div>
      <div class="fld"><label>名称</label><input id="tplPtName" placeholder="如 吸收有功电能二次侧" /></div>
      <div class="fld"><label>单位</label><input id="tplPtUnit" placeholder="如 kWh" /></div>
      <div class="fld"><label>说明</label><input id="tplPtDesc" placeholder="可选" /></div>
    </div>
    <div class="fp-frow" data-tplkind="collect">
      ${isModbus ? `<div class="fld"><label>寄存器类型</label><select id="tplPtReg">${REG_TYPES.map(r => `<option>${escHtml(r)}</option>`).join('')}</select></div>` : ''}
      <div class="fld"><label>${escHtml(addrLabel)}</label><input id="tplPtAddr" placeholder="${escHtml(addrPh)}" /></div>
      <div class="fld"><label>数据类型</label><select id="tplPtType">${tplTypeSelectHtml(t.proto, typeDefault)}</select></div>
      <div class="fld"><label>倍率</label><input id="tplPtScale" value="1" inputmode="decimal" placeholder="如 0.1" /></div>
      <div class="fld"><label>偏移量</label><input id="tplPtOffset" value="0" inputmode="decimal" placeholder="如 0 / -10" /></div>
    </div>
    <div class="fp-hint" data-tplkind="collect">换算口径：工程量 = 原始值 × 倍率 + 偏移量；电表再按单位乘 PT/CT 变比。</div>
    <div class="fp-frow" data-tplkind="virt">
      <div class="fld gw-flex-2"><label>源寄存器（逗号分隔的 5 位绝对地址）</label><input id="tplPtSrcs" placeholder="如 30064,30065" /></div>
      <div class="fld gw-flex-2"><label>计算公式</label><input id="tplPtExpr" placeholder="如 (R1*65536+R2)/1000" /></div>
    </div>
    <div class="fp-rform-act">
      <button class="btn-light" id="tplPtCancel">取消</button>
      <button class="btn-light pri" id="tplPtAdd">添加</button>
    </div>
  </div>`;
}
/* 校验后写入当前模板：与「保存为点位模板」的点位结构保持一致，套用设备时无需再转换 */
function tplAddPointNow(){
  const t = tplById(tplCur);
  if(!t) return;
  const name = $('#tplPtName').value.trim();
  if(!name){ tplShowError('点位名称不能为空', $('#tplPtName')); return; }
  if(t.points.some(p => p.name === name)){
    tplShowError('模板里已有同名点位「' + name + '」', $('#tplPtName')); return;
  }
  const unit = $('#tplPtUnit').value.trim() || '—';
  const desc = $('#tplPtDesc').value.trim();
  let p;
  if($('#tplPtKind').value === 'virt'){
    if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
      tplShowError('实时模式暂未接入虚拟点位（后端模板不支持虚拟点位公式）', $('#tplPtKind'));
      return;
    }
    const srcs = $('#tplPtSrcs').value.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
    if(!srcs.length){ tplShowError('虚拟点位至少需要 1 个源寄存器', $('#tplPtSrcs')); return; }
    const bad = srcs.find(s => !/^[0134]\d{4}$/.test(s));
    if(bad){ tplShowError('源寄存器地址「' + bad + '」不合法：请填 5 位绝对地址，如 30064', $('#tplPtSrcs')); return; }
    const expr = $('#tplPtExpr').value.trim();
    const r = virtEval(expr, srcs.map(() => 1));
    if(!r.ok){ tplShowError('公式有误：' + r.msg, $('#tplPtExpr')); return; }
    p = {name: name, virt: true, expr: expr, srcs: srcs, unit: unit, desc: desc};
  }else{
    const type = $('#tplPtType').value;
    const numPair = tplCheckScaleOffset($('#tplPtScale').value, $('#tplPtOffset').value, $('#tplPtScale'), $('#tplPtOffset'));
    if(!numPair) return;
    const scale = numPair.scale, offset = numPair.offset;
    const raw = $('#tplPtAddr').value.trim();
    if(tplIsNativeProto(t.proto)){
      const err = tplNativeAddrError(t.proto, raw);
      if(err){ tplShowError(err, $('#tplPtAddr')); return; }
      if(t.points.some(x => !x.virt && String(x.addr || '').trim().toLowerCase() === raw.toLowerCase())){
        tplShowError('模板里已有相同地址的点位（' + raw + '）', $('#tplPtAddr')); return;
      }
      p = {name: name, addr: raw, type: type, scale: scale, offset: offset, unit: unit, desc: desc};
    }else if(t.proto === 'modbus'){
      const reg = $('#tplPtReg').value;
      if(!raw){ tplShowError('请输入寄存器地址', $('#tplPtAddr')); return; }
      if(!addrValid(raw)){ tplShowError('寄存器地址「' + raw + '」不合法：HEX 为 1~4 位十六进制，H 可省略', $('#tplPtAddr')); return; }
      const addr = parseAddr(raw);
      const dupAddr = t.points.some(x => !x.virt && x.reg === reg && addrNum(x.addr) !== null && addrNum(x.addr) === addrNum(addr));
      if(dupAddr){ tplShowError('模板里已有相同地址的点位（' + reg + ' ' + showAddr(addr) + '）', $('#tplPtAddr')); return; }
      p = {name: name, reg: reg, addr: addr, type: type, scale: scale, offset: offset, unit: unit, desc: desc};
    }else{
      if(!/^[0-9A-Fa-f]{1,14}H?$/.test(raw)){ tplShowError('数据标识 (DI)「' + raw + '」不合法：DL/T645 为 8 位、CJ/T188 为 4 或 14 位十六进制', $('#tplPtAddr')); return; }
      const di = tplNormDi(raw, t.proto);
      if(!di){ tplShowError('数据标识 (DI)「' + raw + '」格式非法：DL/T645 为 8 位、CJ/T188 为 4 或 14 位十六进制', $('#tplPtAddr')); return; }
      if(t.points.some(x => !x.virt && tplNormDi(x.di, t.proto) === di)){
        tplShowError('模板里已有相同数据标识的点位（' + di + '）', $('#tplPtAddr')); return;
      }
      p = {name: name, di: di, type: type, scale: scale, offset: offset, unit: unit, desc: desc};
    }
  }
  t.points.push(p);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  tplClearError();
  tplAddOpen = true;
  tplRefreshPoints();
  /* 表单保留展开，只清空刚填的内容，便于连续录入下一个点位 */
  ['tplPtName', 'tplPtUnit', 'tplPtDesc', 'tplPtAddr', 'tplPtSrcs', 'tplPtExpr'].forEach(id => {
    const el = $('#' + id);
    if(el) el.value = '';
  });
  /* 草稿同步清掉，否则切页回来会把刚提交过的内容又填回表单 */
  delete tplAddDrafts[tplCur];
  toast('已向模板「' + t.name + '」添加点位「' + name + '」');
}
/* ---------- 页头状态 / 脏检查 ---------- */
function tplFormData(){
  const data = {};
  $$('#tplBody [data-tk]').forEach(el => { data[el.dataset.tk] = el.value.trim(); });
  return data;
}
function tplMetaDirty(){
  const t = tplById(tplCur);
  if(!t) return false;
  const f = tplFormData();
  const cur = k => k === 'defaultInterval' ? String(t.defaultInterval || '5') : (k === 'defaultByteOrder' ? String(t.defaultByteOrder || 'ABCD') : String(t[k] || ''));
  return ['name', 'vendor', 'model', 'proto', 'note', 'pt', 'ct', 'meterType', 'defaultInterval', 'defaultByteOrder']
    .some(k => cur(k) !== String(f[k] || ''));
}
/* 未保存修改的完整清单：模板信息与行内点位编辑分开提示，便于统一守卫复用 */
function tplPendingDetails(){
  const out = [];
  const t = tplById(tplCur);
  if(tplMetaDirty()) out.push('模板信息有未保存的修改');
  if(tplEditIdx >= 0){
    const p = t && t.points[tplEditIdx];
    out.push('点位' + (p && p.name ? '「' + p.name + '」' : '') + '正在编辑且尚未保存');
  }
  return out;
}
function tplHasPendingChanges(){
  return tplMetaDirty() || tplEditIdx >= 0;
}
/* 所有会切换 / 替换当前模板的入口统一走这里；确认丢弃后由调用方清理编辑态。
   行内点位编辑也属于未保存修改，不能只在切列表时保护模板信息。 */
async function tplConfirmDiscard(){
  const details = tplPendingDetails();
  if(!details.length) return true;
  const t = tplById(tplCur);
  const who = t && t.name ? '当前模板「' + t.name + '」' : '当前模板';
  return await gwConfirm(who + '：' + details.join('；') + '。继续后这些修改会丢失，确定继续吗？',
    {title:'未保存的修改', okText:'继续', cancelText:'取消'});
}
let tplStampText = '', tplStampTitle = '';
function tplUpdateStamp(){
  const stamp = $('#tplStamp');
  const tag = $('#tplDirtyTag');
  const t = tplById(tplCur);
  const metaDirty = tplMetaDirty();
  const rowEdit = tplEditIdx >= 0;
  const details = tplPendingDetails();
  const pending = metaDirty || rowEdit;
  if(stamp){
    let txt = '—', title = '';
    if(t){
      if(pending){
        txt = metaDirty && rowEdit ? '有未保存的修改'
          : (rowEdit ? '点位编辑未保存' : '模板信息有未保存的修改');
        title = details.join('；') + '。模板信息需点「保存模板信息」；点位列表改动即时生效。';
      }else if(tplSavedAt){
        txt = '模板信息已保存 ' + tplSavedAt.toLocaleTimeString('zh-CN', {hour12:false});
        title = '模板信息已保存；点位列表改动即时生效';
      }else{
        txt = '点位改动即时生效';
        title = '模板信息填写后点「保存模板信息」；点位列表改动即时生效';
      }
    }
    /* 每次按键都会走到这里：文案没变就不要碰 DOM，省掉无谓的文本节点重建与重排 */
    if(txt !== tplStampText || stamp.textContent !== txt){
      tplStampText = txt;
      stamp.textContent = txt;
    }
    if(title !== tplStampTitle){ tplStampTitle = title; stamp.title = title; }
  }
  if(tag){
    if(!t || !pending){
      tag.hidden = true;
      tag.textContent = '';
      tag.title = '';
    }else{
      tag.hidden = false;
      tag.textContent = '未保存';
      tag.title = details.join('；');
    }
  }
  const save = $('#tplSave');
  if(save) save.hidden = !t;
}
/* 切页前的守卫：有未保存的模板信息或行内点位编辑先确认 */
async function tplLeaveGuard(){
  if(!(await tplConfirmDiscard())) return false;
  /* 确认离开后，下次进入页面由模型重绘；清掉隐藏页里的行内编辑标记，避免回来后残留在编辑态 */
  tplEditIdx = -1;
  return true;
}
/* ---------- 增删改 ---------- */
function tplSaveMeta(){
  const t = tplById(tplCur);
  if(!t) return;
  const f = tplFormData();
  if(!f.name){ tplShowError('模板名称不能为空', $('#tplBody [data-tk="name"]')); return; }
  if(!TPL_PROTOS.some(o => o.code === f.proto)){ tplShowError('协议不在支持范围内', $('#tplBody [data-tk="proto"]')); return; }
  const protoChanged = t.proto !== f.proto;
  if(protoChanged && Array.isArray(t.points) && t.points.length){
    tplShowError('模板已有点位，修改协议会破坏点位的地址/DI 字段；请先清空点位或新建模板', $('#tplBody [data-tk="proto"]'));
    return;
  }
  if(METER_TYPES.indexOf(f.meterType) < 0){ tplShowError('计量类型不在支持范围内', $('#tplBody [data-tk="meterType"]')); return; }
  /* 变比：> 0 的数字，留空按 1（无互感器）；非电表只保留数值，不参与计算 */
  const isRatio = v => /^\d+(\.\d+)?$/.test(v) && Number(v) > 0;
  if(!isRatio(f.pt || '1')){ tplShowError('PT 变比必须是大于 0 的数值', $('#tplBody [data-tk="pt"]')); return; }
  if(!isRatio(f.ct || '1')){ tplShowError('CT 变比必须是大于 0 的数值', $('#tplBody [data-tk="ct"]')); return; }
  if(!/^\d+$/.test(f.defaultInterval || '') || Number(f.defaultInterval) < 1 || Number(f.defaultInterval) > 86400){
    tplShowError('默认采集周期必须是 1~86400 之间的整数秒', $('#tplBody [data-tk="defaultInterval"]')); return;
  }
  if(['ABCD','BADC','CDAB','DCBA'].indexOf(f.defaultByteOrder) < 0){
    tplShowError('默认字节序不在支持范围内', $('#tplBody [data-tk="defaultByteOrder"]')); return;
  }
  t.name = f.name; t.vendor = f.vendor; t.model = f.model; t.proto = f.proto; t.note = f.note;
  t.meterType = f.meterType;
  t.pt = f.pt || '1'; t.ct = f.ct || '1';
  t.defaultInterval = String(Number(f.defaultInterval));
  t.defaultByteOrder = f.defaultByteOrder;
  tplSavedAt = new Date();
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  /* 不整块重建详情：表单里就是用户刚输入的值，重建只会清掉点位表的滚动位置和输入焦点。
     只有协议变了才需要重建（点位表与「添加点位」表单的字段随协议切换） */
  const title = $('#tplTitle');
  if(title) title.textContent = t.name;
  tplClearError();
  tplRevealCurrent();
  tplRenderList();
  tplUpdateCount();
  if(protoChanged) renderTplDetail();
  else tplUpdateStamp();
  toast('模板信息「' + t.name + '」已保存');
}
async function tplRemovePoint(i){
  const t = tplById(tplCur);
  if(!t || !t.points[i]) return;
  const p = t.points[i];
  /* 正在行内编辑另一行时，整表重绘会把没保存的输入一起冲掉 —— 确认框里先讲清楚 */
  const editing = tplEditIdx >= 0 && tplEditIdx !== i ? t.points[tplEditIdx] : null;
  const warn = editing ? `\n\n注意：「${editing.name}」正在编辑且尚未保存，移除后这次编辑会丢失。` : '';
  if(!(await gwConfirm(`从模板「${t.name}」中移除点位「${p.name}」？（已导入设备的点位不受影响）${warn}`,
    {title:'移除点位', danger:true, okText:'移除'}))) return;
  t.points.splice(i, 1);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  tplEditIdx = -1;
  tplClearError();
  tplRefreshPoints();
  toast('已移除点位「' + p.name + '」');
}
async function tplRemove(){
  const t = tplById(tplCur);
  if(!t) return;
  const pending = tplHasPendingChanges() ? '\n\n注意：当前模板还有未保存的修改，删除后这些修改会一并丢失。' : '';
  if(!(await gwConfirm(`确定删除模板「${t.name}」？已导入到设备的点位不受影响。${pending}`,
    {title:'删除模板', danger:true, okText:'删除'}))) return;
  const i = pointTemplates.indexOf(t);
  pointTemplates.splice(i, 1);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  tplCur = (pointTemplates[Math.min(i, pointTemplates.length - 1)] || {}).id || '';
  tplEditIdx = -1;
  tplRevealCurrent();
  renderTemplates();
  toast('模板「' + t.name + '」已删除');
}
/* 复制模板：深拷贝模板与全部点位，插在原模板后面并选中；名称先加「副本」再去重。
   有未保存的模板信息 / 行内点位编辑时先确认——复制只能基于已保存模型，切换后这些修改会丢。 */
async function tplCopyCurrent(){
  const src = tplById(tplCur);
  if(!src){ toast('请先选择一个模板'); return; }
  if(tplHasPendingChanges()){
    const details = tplPendingDetails();
    if(!(await gwConfirm('当前模板有未保存的修改（' + details + '）。复制将基于已保存内容，并放弃这些未保存修改。仍要继续吗？',
      {title:'复制模板', okText:'继续复制'}))) return;
    tplEditIdx = -1;
  }
  const copy = JSON.parse(JSON.stringify(src));
  copy.id = TPL_ID();
  /* 实时模式复制模板：带上后端原始模板作为保存底稿，保留未映射字段（含原生协议字段） */
  if(typeof GwLiveBridge !== 'undefined' && typeof GwLiveBridge.getTemplateRaw === 'function'){
    const raw = GwLiveBridge.getTemplateRaw(src.id);
    if(raw) copy._rawTemplate = raw;
  }
  const base = (String(src.name || '').trim() || '未命名模板') + ' 副本';
  copy.name = tplUniqueName(base);
  const idx = pointTemplates.indexOf(src);
  pointTemplates.splice(idx + 1, 0, copy);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  tplCur = copy.id;
  tplEditIdx = -1;
  tplRevealCurrent();
  renderTemplates();
  toast('已复制为「' + copy.name + '」');
}
async function tplNewBlank(){
  if(curPage === 'template' && !(await tplConfirmDiscard())) return;
  /* 序号取「第一个没被占用的」，删掉中间模板后新建不会再撞名（原来是 length + 1） */
  let n = pointTemplates.length + 1;
  while(pointTemplates.some(t => t.name === '新模板 ' + n)) n++;
  const t = {id: TPL_ID(), name: '新模板 ' + n, vendor: '', model: '', proto: 'modbus', meterType: '其它', pt: '1', ct: '1',
    defaultInterval: '5', defaultByteOrder: 'ABCD', note: '', points: []};
  pointTemplates.push(t);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  tplCur = t.id;
  tplEditIdx = -1;
  tplRevealCurrent();
  renderTemplates();
  toast('已新建空白模板：先填模板信息，再在「点位列表」里添加点位');
}
/* 模板只保留配置项：val / q / cmd 是运行时读数与写命令、wr 由 perm 推导，都不属于模板内容 */
const TPL_PT_KEYS = ['pid','name','virt','expr','srcs','unit','desc','addr','reg','di','type','scale','perm','en','byte','word',
  'interval','timeout','offset','ct','pt','formula','alarmHi','alarmLo','writeMin','writeMax'];
function tplExportPoint(p){
  const out = {};
  TPL_PT_KEYS.forEach(k => { if(p[k] !== undefined) out[k] = p[k]; });
  return out;
}
/* 把某个设备的点表整表复制成模板（入口在工作台右键设备「保存为点位模板」与模板页「从设备导入」，
   含虚拟点位的公式与源寄存器）；devId 省略时回落到树里选中的设备 */
async function tplSaveFromDevice(devId){
  const id = devId || $('#tree .tree-row.dev.sel')?.dataset.dev;
  const meta = id && deviceMeta[id];
  if(!meta){ toast('请先选中一个设备'); return; }
  const pts = devicePoints[id] || [];
  if(!pts.length){ toast('「' + meta.name + '」还没有点位，无法保存为模板'); return; }
  /* 序号按「第一个没被占用的」找：原来数「前缀匹配的个数 + 1」，
     模板名里若已有 3 号而没有 2 号，会算出已被占用的名字 */
  let n = 1;
  while(pointTemplates.some(t => t.name === meta.name + ' 模板 ' + n)) n++;
  const t = {
    id: TPL_ID(), name: meta.name + ' 模板 ' + n,
    vendor: '', model: '', proto: meta.proto,
    /* 计量类型与变比随设备一起存进模板，作为套用时的建议值 */
    meterType: meterTypeOf(id),
    pt: meta.pt || '1', ct: meta.ct || '1',
    defaultInterval: '5', defaultByteOrder: 'ABCD',
    note: '由设备「' + meta.name + '」的点位配置保存',
    points: pts.map(tplExportPoint)
  };
  pointTemplates.push(t);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  tplCur = t.id;
  tplEditIdx = -1;
  tplRevealCurrent();
  const msg = `已将「${meta.name}」的 ${pts.length} 个点位保存为模板「${t.name}」`;
  /* 在模板页：直接刷新列表；在工作台：问一句要不要跳过去看（跳转不是强制的） */
  if(app.getAttribute('data-fp') === 'template'){
    renderTemplates();
    toast(msg + '，可在下方列表查看');
    return;
  }
  if(await gwConfirm(msg + '，是否前往「点位模板」页查看？', {title:'保存为模板', okText:'前往查看', cancelText:'留在这里'})){
    await switchPage('template');
    toast(msg + '，已在模板页选中该模板');
  }else{
    toast(msg + '，可在「点位模板」页查看');
  }
}
/* ---------- 导出 / 导入 ---------- */
async function tplExport(){
  if(curPage === 'template' && tplHasPendingChanges()
     && !(await gwConfirm('当前模板仍有未保存的修改（模板信息或点位编辑），导出内容不会包含这些修改。仍要继续导出吗？',
       {title:'导出模板', okText:'继续导出'}))) return;
  const d = new Date(), p = n => String(n).padStart(2, '0');
  const data = {
    schema: 'gateway-point-templates', version: 1, exportedAt: d.toISOString(),
    /* 导出前再过滤一遍：模板里若还留着运行字段（老数据 / 从设备导入），也不落进文件 */
    templates: pointTemplates.map(t => {
      const c = Object.assign({}, t, {points: (t.points || []).map(tplExportPoint)});
      delete c._rawTemplate;
      delete c._readonly;
      return c;
    })
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], {type:'application/json'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = '点位模板_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已导出 ' + pointTemplates.length + ' 个模板');
}
/* 单个模板点位归一化：虚拟点位校验公式与源寄存器，采集点位走 normPoint 补默认值 */
function tplNormPoint(tp, proto){
  const name = String(tp && tp.name || '').trim();
  if(!name) return null;
  if(tp.virt){
    const srcs = (Array.isArray(tp.srcs) ? tp.srcs : []).map(s => String(s).trim()).filter(s => /^[0134]\d{4}$/.test(s));
    const r = virtEval(String(tp.expr || ''), srcs.map(() => 1));
    if(!srcs.length || !r.ok) return null;
    return {name: name, virt: true, expr: String(tp.expr).trim(), srcs: srcs, unit: tp.unit || 'kWh', desc: tp.desc || ''};
  }
  const hadInterval = tp && tp.interval !== undefined && tp.interval !== null && String(tp.interval).trim() !== '';
  const hadByte = tp && tp.byte !== undefined && tp.byte !== null && String(tp.byte).trim() !== '';
  const hadWord = tp && tp.word !== undefined && tp.word !== null && String(tp.word).trim() !== '';
  const p = normPoint(Object.assign({}, tp, {name: name}), proto);
  if(!p.name) return null;
  /* 倍率与偏移量独立保留（offset 不转换进 scale）：非法倍率回落 1，非法偏移回落 0 */
  const scN = Number(p.scale);
  if(!isFinite(scN) || scN === 0) p.scale = '1';
  const offN = Number(p.offset);
  if(!isFinite(offN)) p.offset = '0';
  /* 模板点位未显式指定采集周期/字节序时，不把 normPoint 的固定默认固化进模板点位，
     否则套用设备时模板级 defaultInterval / defaultByteOrder 永远无法生效。 */
  if(!hadInterval) delete p.interval;
  if(!hadByte) delete p.byte;
  if(!hadWord) delete p.word;
  return p;
}
async function tplImportText(text){
  let cfg;
  try{ cfg = JSON.parse(text); }catch(err){ toast('模板文件不是合法的 JSON'); return; }
  if(!cfg || cfg.schema !== 'gateway-point-templates' || !Array.isArray(cfg.templates)){
    toast('文件不是点位模板导出格式（schema 不匹配）');
    return;
  }
  const ok = [];
  let badTpl = 0, badPt = 0;
  cfg.templates.forEach(t => {
    if(!t || !String(t.name || '').trim()){ badTpl++; return; }
    const proto = tplNormalizeProto(t.proto);
    const pts = (Array.isArray(t.points) ? t.points : []).map(tp => {
      const p = tplNormPoint(tp, proto);
      if(!p) badPt++;
      return p;
    }).filter(Boolean);
    const tplObj = {
      id: TPL_ID(), name: String(t.name).trim(),
      vendor: String(t.vendor || ''), model: String(t.model || ''),
      proto: proto,
      /* 计量类型：白名单外回落「其它」（旧模板文件没有这个字段） */
      meterType: METER_TYPES.indexOf(String(t.meterType || '')) >= 0 ? String(t.meterType) : '其它',
      /* 变比：非法或缺失回落 1（旧模板文件没有这两个字段） */
      pt: /^\d+(\.\d+)?$/.test(String(t.pt ?? '')) && Number(t.pt) > 0 ? String(t.pt) : '1',
      ct: /^\d+(\.\d+)?$/.test(String(t.ct ?? '')) && Number(t.ct) > 0 ? String(t.ct) : '1',
      defaultInterval: /^\d+$/.test(String(t.defaultInterval ?? '')) && Number(t.defaultInterval) >= 1 ? String(Number(t.defaultInterval)) : '5',
      defaultByteOrder: ['ABCD','BADC','CDAB','DCBA'].indexOf(String(t.defaultByteOrder || '')) >= 0 ? String(t.defaultByteOrder) : 'ABCD',
      note: String(t.note || ''), points: pts
    };
    ok.push(tplObj);
  });
  if(!ok.length){ toast('模板文件里没有可用模板'); return; }
  if(curPage === 'template' && !(await tplConfirmDiscard())) return;
  /* 导入重名兜底：同一份文件导两次时，第二个副本自动变成「xxx (2)」 */
  const seen = pointTemplates.slice();
  let renamed = 0;
  ok.forEach(t => {
    const u = tplUniqueName(t.name, seen);
    if(u !== t.name){ t.name = u; renamed++; }
    seen.push(t);
  });
  pointTemplates = pointTemplates.concat(ok);
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  tplCur = ok[0].id;
  tplEditIdx = -1;
  tplRevealCurrent();
  renderTemplates();
  toast('已导入 ' + ok.length + ' 个模板'
    + (renamed ? '，' + renamed + ' 个同名模板已加序号' : '')
    + (badTpl ? '，跳过 ' + badTpl + ' 个无效模板' : '')
    + (badPt ? '，忽略 ' + badPt + ' 个非法点位' : ''));
}
/* 整份配置导入：模板区是完整替换而非追加；归一化后保留合法 id，冲突 / 非法 id 重新生成。
   与模板页的追加导入共用 tplNormPoint / tplUniqueName 口径。 */
function tplNormalizeConfigList(list){
  const out = [];
  const used = new Set();
  (Array.isArray(list) ? list : []).forEach(t => {
    if(!t || typeof t !== 'object' || !String(t.name || '').trim()) return;
    const proto = tplNormalizeProto(t.proto);
    const pts = (Array.isArray(t.points) ? t.points : []).map(tp => tplNormPoint(tp, proto)).filter(Boolean);
    let id = String(t.id || '').trim();
    if(!/^[A-Za-z0-9_-]{1,80}$/.test(id) || used.has(id)){
      id = TPL_ID();
      let n = 1;
      while(used.has(id)) id = TPL_ID() + '-' + (n++);
    }
    used.add(id);
    const name = tplUniqueName(String(t.name).trim(), out);
    const isRatio = v => /^\d+(\.\d+)?$/.test(String(v ?? '')) && Number(v) > 0;
    const tplObj = {
      id: id, name: name,
      vendor: String(t.vendor || ''), model: String(t.model || ''),
      proto: proto,
      meterType: METER_TYPES.indexOf(String(t.meterType || '')) >= 0 ? String(t.meterType) : '其它',
      pt: isRatio(t.pt) ? String(t.pt) : '1',
      ct: isRatio(t.ct) ? String(t.ct) : '1',
      defaultInterval: /^\d+$/.test(String(t.defaultInterval ?? '')) && Number(t.defaultInterval) >= 1 ? String(Number(t.defaultInterval)) : '5',
      defaultByteOrder: ['ABCD','BADC','CDAB','DCBA'].indexOf(String(t.defaultByteOrder || '')) >= 0 ? String(t.defaultByteOrder) : 'ABCD',
      note: String(t.note || ''), points: pts
    };
    out.push(tplObj);
  });
  return out;
}
function tplRestoreFromConfig(list, savedAt){
  if(!Array.isArray(list)) return null;
  const out = tplNormalizeConfigList(list);
  if(!out.length) return null;
  pointTemplates.length = 0;
  out.forEach(t => pointTemplates.push(t));
  tplSavedAt = Number.isFinite(savedAt) ? new Date(savedAt) : null;
  return out.length;
}
/* ---------- 工作台：右键设备 → 从模板导入 ---------- */
let tplPickDev = '', tplPickSel = '';
let tplPickQ = '', tplPickProto = '';
async function openTplPicker(devId){
  const targetId = (typeof prepareDevicePointAction === 'function')
    ? await prepareDevicePointAction(devId, '从模板导入点位')
    : devId;
  if(!targetId) return;
  const meta = deviceMeta[targetId];
  if(!meta){ toast('设备不存在'); return; }
  devId = targetId;
  tplPickDev = devId;
  tplPickSel = tplCur || (pointTemplates[0] || {}).id || '';
  tplPickQ = '';
  tplPickProto = '';
  const ps = $('#tplPickSearch'); if(ps) ps.value = '';
  const pf = $('#tplPickProtoFilter'); if(pf) pf.value = '';
  $('#tplPickNote').textContent = `目标设备：${meta.name}（现有 ${(devicePoints[devId] || []).length} 个点位）。模板点位按「追加」导入：同名或同寄存器地址的条目自动跳过；选中后在下方预览预计新增 / 跳过。`;
  tplPickRefresh();
  rememberModalFocus();
  $('#tplPickModal').classList.add('open');
  const first = $('#tplPickList [data-tpl]');
  if(first) setTimeout(() => first.focus(), 0);
}
function tplPickVisibleTemplates(){
  return pointTemplates.filter(t => tplTemplateMatch(t, tplPickQ, tplPickProto));
}
function tplPickEnsureSelection(){
  const visible = tplPickVisibleTemplates();
  if(!visible.some(t => t.id === tplPickSel)) tplPickSel = visible[0] ? visible[0].id : '';
}
function tplPickRefresh(){
  tplPickEnsureSelection();
  renderTplPickList();
  tplPickPreview();
}
function renderTplPickList(){
  const visible = tplPickVisibleTemplates();
  $('#tplPickList').innerHTML = visible.length ? visible.map(t => {
    const vendorModel = [t.vendor, t.model].filter(Boolean).join(' · ') || '未填厂商 / 型号';
    const tip = [t.name, vendorModel, tplProtoName(t.proto), t.meterType, tplPointCount(t) + ' 个点位'].filter(Boolean).join(' · ');
    return `
    <div class="fp-nav-item tpl-pick${t.id === tplPickSel ? ' on' : ''}" data-tpl="${escHtml(t.id)}" tabindex="-1" role="button" aria-pressed="${t.id === tplPickSel ? 'true' : 'false'}" title="${escHtml(tip)}">
      <svg class="icon"><use href="#i-file"/></svg>
      <span class="al-main">
        <span class="al-name">${escHtml(t.name)}</span>
        <span class="al-sub">
          <span class="tpl-sub-txt">${escHtml(vendorModel)} · ${tplPointCount(t)} 个点位</span>
          <span class="tpl-proto-badge" title="${escHtml('协议：' + tplProtoName(t.proto))}">${escHtml(tplProtoShort(t.proto))}</span>
          ${t.meterType ? `<span class="tpl-type-badge" title="计量类型">${escHtml(t.meterType)}</span>` : ''}
        </span>
      </span>
    </div>`;
  }).join('') : (pointTemplates.length
    ? '<div class="fp-empty">没有匹配的模板，调整搜索或协议筛选</div>'
    : '<div class="fp-empty">还没有模板，请先到「点位模板」页创建或导入</div>');
}
/* 选中态只切样式，不重建列表：重建会把列表滚动位置打回顶部（模板一多就要重新滚） */
function tplSyncPickSel(){
  const items = $$('#tplPickList [data-tpl]');
  let hit = false;
  items.forEach(el => {
    const on = el.dataset.tpl === tplPickSel;
    if(on) hit = true;
    el.classList.toggle('on', on);
    el.setAttribute('aria-pressed', on ? 'true' : 'false');
    el.tabIndex = on ? 0 : -1;
  });
  /* 还没选中任何模板时把第一项放进 Tab 序列，否则整个列表都不可 Tab 到达 */
  if(!hit && items[0]) items[0].tabIndex = 0;
  tplPickPreview();
}
function tplPickPreview(){
  const el = $('#tplPickPreview');
  if(!el) return;
  const t = tplById(tplPickSel);
  const meta = deviceMeta[tplPickDev];
  if(!t || !meta){ el.hidden = true; el.innerHTML = ''; return; }
  const st = tplPreviewApply(t, tplPickDev);
  const parts = [];
  if(st.protoMismatch) parts.push('协议不一致，无法导入');
  else {
    if(st.added) parts.push(`新增 ${st.added} 个`);
    if(st.dupName) parts.push(`同名跳过 ${st.dupName} 个`);
    if(st.dupAddr) parts.push(`地址重复跳过 ${st.dupAddr} 个`);
    if(st.bad) parts.push(`无效 ${st.bad} 个`);
    if(st.virtSkipped) parts.push(`实时模式跳过虚拟点位 ${st.virtSkipped} 个`);
    if(!parts.length) parts.push('无有效点位');
  }
  let html = `<div><strong>${escHtml(t.name)}</strong> · ${escHtml(tplProtoShort(t.proto))} · ${tplPointCount(t)} 个点位</div>`
    + `<div>预计：${escHtml(parts.join('；'))}（目标设备现有 ${(devicePoints[tplPickDev] || []).length} 个点位）</div>`;
  if(st.protoMismatch){
    html += `<div class="tpl-pick-warn">模板协议「${escHtml(tplProtoShort(t.proto))}」与目标设备「${escHtml(tplProtoShort(meta.proto))}」不一致，已禁止导入；请选择同协议模板。</div>`;
  }
  const devType = typeof meterTypeOf === 'function' ? meterTypeOf(tplPickDev) : '';
  if(st.added && tplRatio(t) !== 1){
    if(devType !== '电表') html += `<div class="tpl-pick-warn">目标设备为「${escHtml(devType || '其它')}」，模板建议变比不会套用。</div>`;
    else if((t.meterType || '电表') !== '电表') html += `<div class="tpl-pick-warn">模板计量类型为「${escHtml(t.meterType || '其它')}」，建议变比不会套用。</div>`;
    else if((!meta.pt || Number(meta.pt) === 1) && (!meta.ct || Number(meta.ct) === 1)){
      html += `<div>目标设备变比仍为默认 1，导入后将套用 PT ${escHtml(t.pt || '1')} / CT ${escHtml(t.ct || '1')}（综合 ${escHtml(fmtScale(tplRatio(t)))}）。</div>`;
    }
  }
  el.innerHTML = html;
  el.hidden = false;
}
function closeTplPicker(){
  $('#tplPickModal').classList.remove('open');
  restoreModalFocus();
}
/* 模板导入统计：把跳过原因摊开说清楚，避免用户以为「全导进去了」 */
function tplStatNote(st){
  const parts = [];
  if(st.dupName) parts.push('同名 ' + st.dupName);
  if(st.dupAddr) parts.push('地址重复 ' + st.dupAddr);
  if(st.bad) parts.push('无效 ' + st.bad);
  return (parts.length ? '；跳过 ' + parts.join('、') + ' 个' : '')
    + (st.virtSkipped ? `；实时模式跳过虚拟点位 ${st.virtSkipped} 个（请用虚拟点位专用入口创建）` : '')
    + (st.repid ? `；${st.repid} 个测点 ID 与目标设备冲突已重新编号` : '')
    + (st.ratio ? `；目标设备变比原为默认 1，已按模板设为 PT ${st.ratioPT} / CT ${st.ratioCT}（综合 ${st.ratio}）` : '')
    + (st.typeMismatch ? `；模板计量类型为「${st.typeMismatch}」，目标设备为「${st.devType}」，请复核点位口径` : '')
    + (st.ratioSkip ? `；模板变比未套用（${st.ratioSkip}）` : '');
}
const TPL_BYTE_ORDER_MAP = {
  ABCD: { byte:'大端', word:'高字在前' },
  BADC: { byte:'小端', word:'高字在前' },
  CDAB: { byte:'大端', word:'低字在前' },
  DCBA: { byte:'小端', word:'低字在前' }
};
const tplIsLiveMode = () => (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive());
const tplProtoMatchesTarget = (tpl, meta) => String((tpl && tpl.proto) || 'modbus') === String((meta && meta.proto) || 'modbus');
/* 模板点位 → 设备点位：只在点位自身未显式指定时套用模板级默认采集周期/字节序，
   并把目标设备协议传给 normPoint，避免无协议上下文归一化出 '—' 地址。 */
function tplPointFromTemplate(tp, tpl, name, proto){
  const src = Object.assign({}, tp, { name: name });
  if((src.interval === undefined || src.interval === null || String(src.interval).trim() === '')
      && tpl && tpl.defaultInterval){
    src.interval = String(tpl.defaultInterval);
  }
  const noByte = src.byte === undefined || src.byte === null || String(src.byte).trim() === '';
  const noWord = src.word === undefined || src.word === null || String(src.word).trim() === '';
  if(noByte && noWord){
    const bw = TPL_BYTE_ORDER_MAP[tpl && tpl.defaultByteOrder] || TPL_BYTE_ORDER_MAP.ABCD;
    src.byte = bw.byte;
    src.word = bw.word;
  }
  return normPoint(src, proto);
}
/* 仪表 DI 归一化：按协议/方言保留合法位数并返回纯十六进制（不带展示后缀 H）；
   非法/占位返回空串。模板套用写回前后端的 data_id 必须为纯十六进制。 */
function tplNormDi(v, proto, cjtLen){
  const p = String(proto || '').toLowerCase();
  if(typeof normMeterDi === 'function' && (p === 'dlt645' || p === 'cjt188')){
    return normMeterDi(p, v, cjtLen);
  }
  const h = String(v == null ? '' : v).trim().replace(/^0x/i, '').replace(/H$/i, '').replace(/\s+/g, '').toUpperCase();
  return /^[0-9A-F]+$/.test(h) ? h : '';
}
/* 应用模板：追加 + 冲突跳过（同名 / 同寄存器类型同地址 / 非法条目） */
function tplPreviewApply(tpl, devId){
  const meta = deviceMeta[devId];
  const st = {added:0, dupName:0, dupAddr:0, bad:0, virtSkipped:0, protoMismatch:false};
  if(!meta || !tpl) return st;
  if(!tplProtoMatchesTarget(tpl, meta)){ st.protoMismatch = true; return st; }
  const live = tplIsLiveMode();
  const list = devicePoints[devId] || [];
  const names = new Set(list.map(p => p.name));
  const regKeys = new Set();
  const diKeys = new Set();
  const isModbus = meta.proto === 'modbus';
  const isMeter = meta.proto === 'dlt645' || meta.proto === 'cjt188';
  const isNative = tplIsNativeProto(meta.proto);
  const cjtLen = meta.proto === 'cjt188' && typeof cjt188DiLenFor === 'function' ? cjt188DiLenFor(meta) : undefined;
  const nativeKeys = new Set();
  if(isModbus){
    list.forEach(p => { const k = regAddrKey(p.reg, p.addr); if(k) regKeys.add(k); });
  }else if(isMeter){
    list.forEach(p => { if(p && !p.virt){ const k = tplNormDi(p.di, meta.proto, cjtLen); if(k) diKeys.add(k); } });
  }else if(isNative){
    list.forEach(p => { if(p && !p.virt){ const k = String(p.addr || '').trim().toLowerCase(); if(k && k !== '—') nativeKeys.add(k); } });
  }
  (tpl.points || []).forEach(tp => {
    const name = String(tp && tp.name || '').trim();
    if(!name){ st.bad++; return; }
    if(names.has(name)){ st.dupName++; return; }
    let p;
    if(tp.virt){
      if(live){ st.virtSkipped++; return; }
      const srcs = (tp.srcs || []).map(s => String(s).trim()).filter(s => /^[0134]\d{4}$/.test(s));
      const r = virtEval(String(tp.expr || ''), srcs.map(() => 1));
      if(!srcs.length || !r.ok){ st.bad++; return; }
      p = virtPoint(name, {expr: String(tp.expr).trim(), srcs: srcs});
    }else{
      p = tplPointFromTemplate(tp, tpl, name, meta.proto);
      if(isModbus){
        const k = regAddrKey(p.reg, p.addr);
        if(k && regKeys.has(k)){ st.dupAddr++; return; }
      }else if(isMeter){
        const dk = tplNormDi(p.di, meta.proto, cjtLen);
        if(!dk){ st.bad++; return; }
        if(diKeys.has(dk)){ st.dupAddr++; return; }
        p.di = dk;
      }else if(isNative){
        const addr = String(p.addr || '').trim();
        if(tplNativeAddrError(meta.proto, addr)){ st.bad++; return; }
        const nk = addr.toLowerCase();
        if(nativeKeys.has(nk)){ st.dupAddr++; return; }
        p.addr = addr;
      }
    }
    names.add(name);
    if(!p.virt){
      if(isModbus){ const k = regAddrKey(p.reg, p.addr); if(k) regKeys.add(k); }
      else if(isMeter){ const dk = tplNormDi(p.di, meta.proto, cjtLen); if(dk) diKeys.add(dk); }
      else if(isNative){ const nk = String(p.addr || '').trim().toLowerCase(); if(nk && nk !== '—') nativeKeys.add(nk); }
    }
    st.added++;
  });
  return st;
}
function applyTemplateToDevice(tpl, devId){
  const meta = deviceMeta[devId];
  const st = {added:0, dupName:0, dupAddr:0, bad:0, repid:0, virtSkipped:0, protoMismatch:false};
  if(!meta || !tpl) return st;
  if(!tplProtoMatchesTarget(tpl, meta)){ st.protoMismatch = true; return st; }
  const live = tplIsLiveMode();
  const list = devicePoints[devId] || (devicePoints[devId] = []);
  const isModbus = meta.proto === 'modbus';
  const isMeter = meta.proto === 'dlt645' || meta.proto === 'cjt188';
  const isNative = tplIsNativeProto(meta.proto);
  const cjtLen = meta.proto === 'cjt188' && typeof cjt188DiLenFor === 'function' ? cjt188DiLenFor(meta) : undefined;
  const diKeys = new Set();
  const nativeKeys = new Set();
  if(isMeter) list.forEach(p => { if(p && !p.virt){ const k = tplNormDi(p.di, meta.proto, cjtLen); if(k) diKeys.add(k); } });
  if(isNative) list.forEach(p => { if(p && !p.virt){ const k = String(p.addr || '').trim().toLowerCase(); if(k && k !== '—') nativeKeys.add(k); } });
  (tpl.points || []).forEach(tp => {
    const name = String(tp && tp.name || '').trim();
    if(!name){ st.bad++; return; }
    if(list.some(p => p.name === name)){ st.dupName++; return; }
    let p;
    if(tp.virt){
      /* live 模式后端 config.points 不接收虚拟点位（serializeConfig 会跳过），
         与模板编辑器一致：跳过并提示，避免导出幽灵点位。 */
      if(live){ st.virtSkipped++; return; }
      const srcs = (tp.srcs || []).map(s => String(s).trim()).filter(s => /^[0134]\d{4}$/.test(s));
      const r = virtEval(String(tp.expr || ''), srcs.map(() => 1));
      if(!srcs.length || !r.ok){ st.bad++; return; }
      p = virtPoint(name, {expr: String(tp.expr).trim(), srcs: srcs});
      p.unit = tp.unit || '—';
      p.desc = tp.desc || '';
    }else{
      p = tplPointFromTemplate(tp, tpl, name, meta.proto);
      if(isModbus && findRegAddrConflict(devId, p.reg, p.addr, null)){ st.dupAddr++; return; }
      if(isMeter){
        const dk = tplNormDi(p.di, meta.proto, cjtLen);
        if(!dk){ st.bad++; return; }
        if(diKeys.has(dk)){ st.dupAddr++; return; }
        p.di = dk;
      }
      if(isNative){
        const addr = String(p.addr || '').trim();
        if(tplNativeAddrError(meta.proto, addr)){ st.bad++; return; }
        const nk = addr.toLowerCase();
        if(nativeKeys.has(nk)){ st.dupAddr++; return; }
        p.addr = addr;
      }
    }
    /* 测点 ID：模板里带的号若已被目标设备或 live 全局占用，就清空交给 ensurePids 重新编号 */
    const wantPid = String(tp.pid || '');
    const pidTaken = wantPid && (list.some(x => x.pid === wantPid)
      || (live && Object.keys(devicePoints).some(d => d !== devId
        && (devicePoints[d] || []).some(x => x && x.pid === wantPid))));
    if(pidTaken) st.repid++;
    p.pid = pidTaken ? '' : wantPid;
    list.push(p);
    if(isMeter && !p.virt){ const dk = tplNormDi(p.di, meta.proto, cjtLen); if(dk) diKeys.add(dk); }
    if(isNative && !p.virt){ const nk = String(p.addr || '').trim().toLowerCase(); if(nk && nk !== '—') nativeKeys.add(nk); }
    st.added++;
  });
  ensurePids(devId);
  /* 变比：只有电表才套用模板建议变比；目标设备仍是默认 1（没配互感器）时不覆盖。
     模板与目标设备计量类型不一致时只提示，不擅自改设备口径 */
  const devType = meterTypeOf(devId);
  st.devType = devType;
  const devDefault = (!meta.pt || Number(meta.pt) === 1) && (!meta.ct || Number(meta.ct) === 1);
  if(st.added && tplRatio(tpl) !== 1){
    if(tpl.meterType && tpl.meterType !== devType) st.typeMismatch = tpl.meterType;
    if(devType !== '电表') st.ratioSkip = `目标设备为「${devType}」`;
    else if((tpl.meterType || '电表') !== '电表') st.ratioSkip = `模板为「${tpl.meterType || '其它'}」`;
    else if(devDefault){
      meta.pt = tpl.pt || '1';
      meta.ct = tpl.ct || '1';
      st.ratio = fmtScale(tplRatio(tpl));
      st.ratioPT = meta.pt;
      st.ratioCT = meta.ct;
    }
  }
  if(st.added && typeof cfgMarkDirty === 'function') cfgMarkDirty();
  return st;
}
function tplApplyPicked(){
  const tpl = tplById(tplPickSel);
  if(!tpl){ toast('请先选择一个模板'); return; }
  const devId = tplPickDev;
  const meta = deviceMeta[devId];
  if(!meta){ toast('目标设备已不存在'); closeTplPicker(); return; }
  if(!tplProtoMatchesTarget(tpl, meta)){
    toast('模板协议「' + tplProtoShort(tpl.proto) + '」与目标设备协议「' + tplProtoShort(meta.proto) + '」不一致，已取消导入');
    return;
  }
  const st = applyTemplateToDevice(tpl, devId);
  closeTplPicker();
  if(!st.added){ toast('没有可导入的点位' + tplStatNote(st)); return; }
  renderPoints(devId);
  if(typeof syncStatus === 'function') syncStatus();
  toast(`已从模板「${tpl.name}」导入 ${st.added} 个点位` + tplStatNote(st));
}
/* ---------- 从设备导入：选一台已有设备，把它的点表存成模板 ----------
   与右键「保存为点位模板」共用 tplSaveFromDevice，区别是这里显式选设备，
   不依赖「工作台当前选中了哪台」这个隐含状态。 */
let devPickSel = '';
let devPickQ = '';
function openDevPicker(){
  const ids = Object.keys(deviceMeta);
  if(!ids.length){ toast('还没有设备'); return; }
  devPickSel = ids.find(id => (devicePoints[id] || []).length) || ids[0];
  devPickQ = '';
  const q = $('#devPickSearch'); if(q) q.value = '';
  $('#devPickNote').textContent = '选择一台设备，把它的点位配置整表复制成模板（含虚拟点位的公式与源寄存器）；支持搜索，选中后在下方预览。只读取，不修改原设备。';
  devPickRefresh();
  rememberModalFocus();
  $('#devPickModal').classList.add('open');
  const first = $('#devPickList [data-dev]');
  if(first) setTimeout(() => first.focus(), 0);
}
function devPickVisibleIds(){
  const s = String(devPickQ || '').trim().toLowerCase();
  return Object.keys(deviceMeta).filter(id => {
    const m = deviceMeta[id];
    if(!s) return true;
    const n = (devicePoints[id] || []).length;
    return [m.name, m.drv, m.ch, tplProtoName(m.proto), tplProtoShort(m.proto), n + ' 个点位']
      .some(v => String(v || '').toLowerCase().includes(s));
  });
}
function devPickEnsureSelection(){
  const visible = devPickVisibleIds();
  if(!visible.includes(devPickSel)) devPickSel = visible[0] || '';
}
function devPickRefresh(){
  devPickEnsureSelection();
  renderDevPickList();
  devPickPreview();
}
function devPickPreview(){
  const el = $('#devPickPreview');
  if(!el) return;
  const m = deviceMeta[devPickSel];
  if(!m){ el.hidden = true; el.innerHTML = ''; return; }
  const pts = devicePoints[devPickSel] || [];
  const virt = pts.filter(p => p.virt).length;
  let html = `<div><strong>${escHtml(m.name)}</strong> · ${escHtml(tplProtoShort(m.proto))} · ${pts.length} 个点位${virt ? `（虚拟 ${virt} 个）` : ''}</div>`;
  html += pts.length
    ? `<div>将生成模板并复制当前点表；只读取，不修改设备。</div>`
    : `<div class="tpl-pick-warn">该设备没有点位，不能保存为模板。</div>`;
  el.innerHTML = html;
  el.hidden = false;
}
function renderDevPickList(){
  const visible = devPickVisibleIds();
  $('#devPickList').innerHTML = visible.length ? visible.map(id => {
    const m = deviceMeta[id];
    const n = (devicePoints[id] || []).length;
    return `
    <div class="fp-nav-item tpl-pick${id === devPickSel ? ' on' : ''}${n ? '' : ' is-empty'}" data-dev="${escHtml(id)}" tabindex="-1" role="button" aria-pressed="${id === devPickSel ? 'true' : 'false'}" title="${escHtml([m.name, m.drv, m.ch, tplProtoName(m.proto), n + ' 个点位'].join(' · '))}">
      <svg class="icon"><use href="#i-device"/></svg>
      <span class="al-main">
        <span class="al-name">${escHtml(m.name)}</span>
        <span class="al-sub">${escHtml(m.drv)} · ${escHtml(m.ch)} · ${n ? n + ' 个点位' : '无点位，不能存为模板'}</span>
      </span>
    </div>`;
  }).join('') : (Object.keys(deviceMeta).length
    ? '<div class="fp-empty">没有匹配的设备，调整搜索关键字</div>'
    : '<div class="fp-empty">还没有设备</div>');
}
function devSyncPickSel(){
  const items = $$('#devPickList [data-dev]');
  let hit = false;
  items.forEach(el => {
    const on = el.dataset.dev === devPickSel;
    if(on) hit = true;
    el.classList.toggle('on', on);
    el.setAttribute('aria-pressed', on ? 'true' : 'false');
    el.tabIndex = on ? 0 : -1;
  });
  if(!hit && items[0]) items[0].tabIndex = 0;
  devPickPreview();
}
function closeDevPicker(){
  $('#devPickModal').classList.remove('open');
  restoreModalFocus();
}
async function devPickApply(){
  const id = devPickSel;
  if(!id){ toast('请先选择一台设备'); return; }
  if(!(devicePoints[id] || []).length){ toast('该设备还没有点位，无法存为模板'); return; }
  if(curPage === 'template' && !(await tplConfirmDiscard())) return;
  closeDevPicker();
  await tplSaveFromDevice(id);
}
/* 页头「导入」下拉：从设备生成 / 导入 JSON 两个入口收进同一个菜单，避免与「导出全部模板」挤占视线 */
function tplImportMenuOpen(open){
  const btn = $('#tplImportMenu'), menu = $('#tplImportMenuList');
  if(!btn || !menu) return;
  const on = open === undefined ? menu.hidden : !!open;
  menu.hidden = !on;
  btn.setAttribute('aria-expanded', on ? 'true' : 'false');
}
function tplImportMenuClose(){ tplImportMenuOpen(false); }
/* ---------- 事件绑定 ---------- */
$('#tplNew').addEventListener('click', tplNewBlank);
$('#tplExport').addEventListener('click', tplExport);
$('#tplSave').addEventListener('click', tplSaveMeta);
$('#tplImportMenu').addEventListener('click', () => tplImportMenuOpen());
$('#tplImportMenu').addEventListener('keydown', e => {
  if(e.key !== 'ArrowDown') return;
  e.preventDefault();
  tplImportMenuOpen(true);
  const first = $('#tplFromDev');
  if(first) first.focus();
});
$('#tplFromDev').addEventListener('click', () => { tplImportMenuClose(); openDevPicker(); });
$('#tplImportFile').addEventListener('click', () => { tplImportMenuClose(); $('#tplFileInput').click(); });
document.addEventListener('click', e => {
  const menu = $('#tplImportMenuList');
  if(!menu || menu.hidden) return;
  if(e.target.closest && e.target.closest('.tpl-import-wrap')) return;
  tplImportMenuClose();
});
const tplSearchEl = $('#tplSearch');
let tplSearchTimer = 0;
if(tplSearchEl) tplSearchEl.addEventListener('input', () => {
  tplQ = tplSearchEl.value;
  clearTimeout(tplSearchTimer);
  tplSearchTimer = setTimeout(() => {
    tplSearchTimer = 0;
    tplRenderList();
    tplUpdateCount();
  }, 150);
});
const tplProtoFilterEl = $('#tplProtoFilter');
if(tplProtoFilterEl) tplProtoFilterEl.addEventListener('change', () => {
  tplProto = tplProtoFilterEl.value;
  tplRenderList();
  tplUpdateCount();
});
$('#tplFileInput').addEventListener('change', e => {
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if(!f) return;
  const fr = new FileReader();
  fr.onload = () => tplImportText(fr.result);
  fr.onerror = () => toast('读取模板文件失败');
  fr.readAsText(f);
});
$('#tplBody').addEventListener('click', e => {
  if(e.target.closest('#tplCopy')){ tplCopyCurrent(); return; }
  if(e.target.closest('#tplDel')){ tplRemove(); return; }
  if(e.target.closest('#tplMeterToggle')){
    tplMeterUserSet = true;
    tplMeterOpen = !tplMeterOpen;
    tplSyncMeterOpen();
    return;
  }
  /* 添加点位：只切表单显隐（不重渲染，避免冲掉上面未保存的模板信息）；
     按钮本身也要切 .on，否则展开后看不出是按下状态（这里不重渲染，只能手动补） */
  const addB = e.target.closest('#tplAddPoint');
  if(addB){
    tplAddOpen = !tplAddOpen;
    $('#tplAddForm').classList.toggle('on', tplAddOpen);
    addB.classList.toggle('on', tplAddOpen);
    addB.setAttribute('aria-expanded', tplAddOpen ? 'true' : 'false');
    return;
  }
  if(e.target.closest('#tplPtCancel')){
    tplAddOpen = false;
    $('#tplAddForm').classList.remove('on');
    const b = $('#tplAddPoint');
    if(b){ b.classList.remove('on'); b.setAttribute('aria-expanded', 'false'); }
    return;
  }
  if(e.target.closest('#tplPtAdd')){ tplAddPointNow(); return; }
  const edit = e.target.closest('[data-tpedit]');
  if(edit){
    tplEditIdx = +edit.dataset.tpedit;
    tplRefreshPoints();
    const f = $('#tplPtWrap [data-ek="name"]');
    if(f) f.focus();
    return;
  }
  if(e.target.closest('#tplPtRowSave')){ tplSaveRow(tplEditIdx); return; }
  if(e.target.closest('#tplPtRowCancel')){ tplEditIdx = -1; tplRefreshPoints(); return; }
  const del = e.target.closest('[data-tpdel]');
  if(del){ tplRemovePoint(+del.dataset.tpdel); }
});
$('#tplBody').addEventListener('input', e => {
  tplUpdateStamp();
  /* PT / CT 一改就重算「综合变比」：原来只在切换计量类型时算，
     手改变比后要等保存（整页重建）才更新，显示的是上一个变比 */
  const tk = e.target && e.target.dataset ? e.target.dataset.tk : '';
  if(tk === 'pt' || tk === 'ct') tplSyncMeter();
  /* 用户开始改出错的那个字段，就撤掉红框与红字（只判当前节点，避免每次按键都全表扫描） */
  if(e.target.classList && e.target.classList.contains('bad')) tplClearError();
  /* 「添加点位」小表单的输入实时存草稿，切模板 / 切页回来不丢 */
  if(e.target && e.target.closest && e.target.closest('#tplAddForm')) tplCaptureDraft();
});
$('#tplBody').addEventListener('change', e => {
  if(e.target.id === 'tplPtKind'){
    tplAddKind = e.target.value;
    tplSyncAddKind();
  }
  /* 计量类型一改，PT / CT 的可用状态与倍率口径要跟着变 */
  if(e.target.dataset.tk === 'meterType') tplSyncMeter();
  if(e.target.classList && e.target.classList.contains('bad')) tplClearError();
  if(e.target.closest && e.target.closest('#tplAddForm')) tplCaptureDraft();
  tplUpdateStamp();
});
$('#tplPickList').addEventListener('click', e => {
  const it = e.target.closest('[data-tpl]'); if(!it) return;
  tplPickSel = it.dataset.tpl;
  tplSyncPickSel();
  it.focus();
});
$('#tplPickList').addEventListener('keydown', e => {
  if(e.key !== 'Enter' && e.key !== ' ') return;
  const it = e.target.closest('[data-tpl]'); if(!it) return;
  e.preventDefault();
  tplPickSel = it.dataset.tpl;
  tplSyncPickSel();
});
$('#tplPickApply').addEventListener('click', tplApplyPicked);
$('#tplPickCancel').addEventListener('click', closeTplPicker);
$('#tplPickX').addEventListener('click', closeTplPicker);
$('#tplPickModal').addEventListener('click', e => { if(e.target.id === 'tplPickModal') closeTplPicker(); });
const tplPickSearchEl = $('#tplPickSearch');
let tplPickSearchTimer = 0;
if(tplPickSearchEl) tplPickSearchEl.addEventListener('input', () => {
  tplPickQ = tplPickSearchEl.value;
  clearTimeout(tplPickSearchTimer);
  tplPickSearchTimer = setTimeout(() => {
    tplPickSearchTimer = 0;
    tplPickRefresh();
  }, 150);
});
const tplPickProtoEl = $('#tplPickProtoFilter');
if(tplPickProtoEl) tplPickProtoEl.addEventListener('change', () => {
  tplPickProto = tplPickProtoEl.value;
  tplPickRefresh();
});
/* 从设备导入弹窗 */
$('#devPickList').addEventListener('click', e => {
  const it = e.target.closest('[data-dev]'); if(!it) return;
  devPickSel = it.dataset.dev;
  devSyncPickSel();
  it.focus();
});
$('#devPickList').addEventListener('keydown', e => {
  if(e.key !== 'Enter' && e.key !== ' ') return;
  const it = e.target.closest('[data-dev]'); if(!it) return;
  e.preventDefault();
  devPickSel = it.dataset.dev;
  devSyncPickSel();
});
$('#devPickApply').addEventListener('click', devPickApply);
$('#devPickCancel').addEventListener('click', closeDevPicker);
$('#devPickX').addEventListener('click', closeDevPicker);
$('#devPickModal').addEventListener('click', e => { if(e.target.id === 'devPickModal') closeDevPicker(); });
const devPickSearchEl = $('#devPickSearch');
let devPickSearchTimer = 0;
if(devPickSearchEl) devPickSearchEl.addEventListener('input', () => {
  devPickQ = devPickSearchEl.value;
  clearTimeout(devPickSearchTimer);
  devPickSearchTimer = setTimeout(() => {
    devPickSearchTimer = 0;
    devPickRefresh();
  }, 150);
});
/* Esc 关闭模板相关弹窗（与抽屉 / 其它弹窗的键盘习惯一致） */
document.addEventListener('keydown', e => {
  if(e.key !== 'Escape') return;
  if(!$('#tplImportMenuList').hidden){
    tplImportMenuClose();
    $('#tplImportMenu').focus();
    return;
  }
  if($('#tplPickModal').classList.contains('open')) closeTplPicker();
  else if($('#devPickModal').classList.contains('open')) closeDevPicker();
});
/* 窗口宽窄变化时，未被用户手动覆盖的计量与变比段跟随 1180 档自动收放 */
if(window.matchMedia){
  const tplMeterMq = window.matchMedia('(max-width:1180px)');
  const tplMeterMqChange = () => {
    if(tplMeterUserSet) return;
    tplMeterOpen = !tplMeterMq.matches;
    tplSyncMeterOpen();
  };
  if(tplMeterMq.addEventListener) tplMeterMq.addEventListener('change', tplMeterMqChange);
  else if(tplMeterMq.addListener) tplMeterMq.addListener(tplMeterMqChange);
}
