/* 字节序 / 字序就地切换（独立文件，避免继续撑大 workbench.js）：
   1) 单点：点击点位行的「字节序 / 字序」单元格 → 弹出选项，选择后该行数值按新排列重算
   2) 批量：点击表头「字节序 / 字序」→ 弹出选项，选择后当前设备全部点位一起重算
   数值口径：显示值先还原成「标准字节」（大端 + 高字在前），再按新 byte/word 重排解码，
   所以切错字节序会看到真实网关那样的乱数；再切回来能精确还原，不会逐次漂移。 */
(function(){
  const ORD_STATE = new WeakMap();   /* point → {bytes,lastVal,lastByte,lastWord} */

  /* 每种类型占用的字节数。缓冲区按实际类型分配（Double 需要 8 字节），
     不足部分补 0 —— 这样类型间切换（Short 2 字节 ↔ Float 4 / Double 8 字节）解码不会越界 */
  const sizeOf = type => ({Boolean:2, Short:2, Word:2, Float:4, Double:8}[String(type || '')] ?? {boolean:2, short:2, word:2, float:4, double:8}[String(type || '').toLowerCase()] ?? 2);
  /* 把显示值写成大端标准流（decodeStream 用大端读取） */
  function bytesOf(val, type){
    const n = parseFloat(val), okN = isFinite(n) ? n : 0;
    const ab = new ArrayBuffer(sizeOf(type)), dv = new DataView(ab), t = String(type || '').toLowerCase();
    if(t === 'float') dv.setFloat32(0, okN, false);
    else if(t === 'double') dv.setFloat64(0, okN, false);
    else if(/short/.test(t)) dv.setInt16(0, Math.round(okN), false);
    else dv.setUint16(0, Math.round(okN), false);
    return Array.prototype.slice.call(new Uint8Array(ab));
  }
  /* 重排：字节序 = 每寄存器内高低字节交换；字序 = 寄存器整体前后交换。同一参数调用两次即还原 */
  function reorder(bytes, byte, word){
    const regs = [];
    for(let i = 0; i + 1 < bytes.length; i += 2) regs.push([bytes[i], bytes[i + 1]]);
    if(byte === '小端') regs.forEach(r => r.reverse());
    if(word === '低字在前') regs.reverse();
    return [].concat.apply([], regs);
  }
  function decodeStream(bytes, type){
    const need = Math.max(sizeOf(type), bytes.length);
    const buf = new Uint8Array(need);
    buf.set(bytes.slice(0, need));
    const dv = new DataView(buf.buffer), t = String(type || '').toLowerCase();
    if(t === 'float' && need >= 4) return dv.getFloat32(0, false);
    if(t === 'double' && need >= 8) return dv.getFloat64(0, false);
    if(/short/.test(t)) return dv.getInt16(0, false);
    if(t === 'boolean') return dv.getUint16(0, false) ? 1 : 0;
    return dv.getUint16(0, false);
  }
  function fmtNum(n, ref, type){
    if(!isFinite(n)) return '—';
    const t = String(ref || '').trim(), a = Math.abs(n);
    if(a !== 0 && (a < 1e-4 || a >= 1e7)) return n.toExponential(3);
    if(/boolean/.test(String(type || ''))) return n ? '1' : '0';
    const dec = (t.split('.')[1] || '').length;
    return n.toFixed(Math.min(Math.max(dec, 1), 6));
  }
  /* 标准字节：由「点位刚被选中时的配置值」生成一次并固定。
     之后 byte/word 怎么切、val 被重算成什么，都不再重建 —— 否则从乱数反推字节会二次失真。
     只有用户在抽屉里改了配置（selectPoint 重载抽屉时签名变化）或外部导入才刷新。 */
  function canonicalOf(p){
    let st = ORD_STATE.get(p);
    const sig = p.val + '|' + p.byte + '|' + p.word + '|' + p.type;
    if(!st || st.sig !== sig){
      st = { sig, bytes: reorder(bytesOf(p.val, p.type), p.byte, p.word), ref: p.val };
      ORD_STATE.set(p, st);
    }
    return st;
  }
  function applyOrderToPoint(p, byte, word){
    if(!p || p.virt) return false;
    /* 没有实时读数（—，如只写点位）仍要跟着批量改标注，只是不重算数值 */
    if(p.val === '—'){ p.byte = byte; p.word = word; return true; }
    const st = canonicalOf(p);
    const num = decodeStream(reorder(st.bytes, byte, word), p.type);
    const text = fmtNum(num, st.ref, p.type);   /* 小数位跟随原始配置值，不跟随乱数 */
    p.byte = byte; p.word = word; p.val = text;
    st.sig = p.val + '|' + byte + '|' + word + '|' + p.type;   /* 签名同步到新状态，切回时复用同一份标准字节 */
    return true;
  }
  /* 数据类型切换：与字节序共用同一份标准字节，只是用目标类型重新解码。
     Boolean/Short/Word/Float 四种都按寄存器字节解释，数值随类型改变；
     寄存器类型跟着 regTypeOf 联动（与抽屉保存口径一致），保持与只读/读写权限匹配。 */
  const DATA_TYPES = ['Boolean','Short','Word','Float'];
  function applyTypeToPoint(p, type, native){
    if(!p || p.virt) return false;
    if(p.val === '—'){ p.type = type; if(!native) p.reg = regTypeOf(type, p.perm); return true; }
    const st = canonicalOf(p);
    const num = decodeStream(reorder(st.bytes, p.byte, p.word), type);
    const text = fmtNum(num, st.ref, type);
    p.type = type; p.val = text;
    if(!native) p.reg = regTypeOf(type, p.perm);
    st.sig = p.val + '|' + p.byte + '|' + p.word + '|' + type;
    return true;
  }

  /* 启用状态：p.en 缺省视为启用，只有显式 false 才是停用；虚拟点位同样可以启停 */
  const enTextOf = p => (p && p.en !== false) ? '启用' : '停用';
  function applyEnToPoint(p, v){
    if(!p) return false;
    p.en = (v === '启用');
    return true;
  }

  /* 读写权限：rw / r / w（对应 读写 / 只读 / 只写）。改权限要联动寄存器类型与 wr，
     口径与抽屉保存（point-drawer.js）和导入（config-io.js）一致。
     注意：改为「只写」后该点不再上送可读值，若已配转发规则，由用户在转发页自行核对。 */
  const PERM_LABEL = {rw:'读写', r:'只读', w:'只写'};
  function applyPermToPoint(p, perm, native){
    if(!p || p.virt) return false;
    p.perm = perm;
    p.wr = perm === 'r' ? 'r' : 'w';
    if(!native) p.reg = regTypeOf(p.type, perm);
    return true;
  }
  /* 偏移倍率：改的是 p.scale（有效倍率 = 设备变比 × 偏移），数值列 p.val 是显示值不受影响，
     行刷新时「有效倍率」列自动按新偏移重算。必须是 > 0 的数字，与配置校验口径一致。 */
  function applyScaleToPoint(p, v){
    if(!p || p.virt) return false;
    const n = Number(v);
    if(!isFinite(n) || n <= 0) return false;
    p.scale = String(n);
    return true;
  }

  /* ===== 渲染后给各就地配置列的表头与单元格打标记（不改 workbench.js 的模板） ===== */
  const KIND_LABEL = {byte:'字节序', word:'字序', type:'数据类型', en:'启用状态', perm:'读写权限', scale:'偏移倍率'};
  function markHead(th, kind){
    if(!th || th.dataset.ord !== undefined) return;
    th.dataset.ord = kind;
    th.classList.add('ord-head');
    th.title = '点击批量设置本设备点位的' + KIND_LABEL[kind] + '（勾选测点后仅作用于选中项）';
    th.insertAdjacentHTML('beforeend', '<span class="ord-caret">▾</span>');
  }
  function markCell(td, kind, tr){
    if(!td || td.dataset.ordCell !== undefined) return;
    td.dataset.ordCell = kind;
    td.classList.add('ord-cell');
    td.title = '点击单独设置本点位的' + KIND_LABEL[kind];
    td.dataset.dev = tr.dataset.dev;
    td.dataset.i = tr.dataset.i;
  }
  function decorate(){
    const ths = $$('#pointHead th');
    /* 按表头文本定位：静态骨架表头（少「是否启用 / 质量戳」两列）与动态表头列数不同，纯索引会打错列 */
    const idx = txt => ths.findIndex(th => th.textContent.replace(/[▾\s]/g, '') === txt);
    const native = typeof isNativeProto === 'function' && isNativeProto(curProto);
    const spots = [['是否启用','en'], ['字节序','byte'], ['字序','word'], ['数据类型','type'],
      ['有效倍率','scale'], ['读写权限','perm']]
      .map(x => ({kind:x[1], i:idx(x[0])})).filter(x => x.i >= 0)
      /* 原生协议的数据类型是协议原生字符串，不能套用 Modbus 四类就地转换；请在右侧属性抽屉修改 */
      .filter(x => !(native && ['type','byte','word'].indexOf(x.kind) >= 0));
    if(!spots.length) return;
    spots.forEach(x => markHead(ths[x.i], x.kind));
    $$('#pointRows tr[data-dev]').forEach(tr => {
      spots.forEach(x => { if(tr.children[x.i]) markCell(tr.children[x.i], x.kind, tr); });
    });
  }
  const _renderPoints = window.renderPoints;
  window.renderPoints = function(devId){ _renderPoints(devId); decorate(); };
  const _refreshPointRow = window.refreshPointRow;
  window.refreshPointRow = function(devId, i){
    const r = _refreshPointRow(devId, i); decorate(); return r;
  };
  /* 首屏：boot 脚本在本文件之后加载，这里先装饰静态表头，避免首次点击没反应 */
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', decorate);
  else decorate();

  /* 提示文案：把入口写进配置说明，用户不必猜表头能点 */
  if(typeof NOTICE_BY_PROTO !== 'undefined'){
    const COMMON = ' 点击表头「是否启用 / 数据类型 / 读写权限 / 有效倍率」可批量设置，点击单元格可单点调整；启用状态立即同步，数据类型会重新解析数值，权限会联动寄存器类型，倍率按「有效倍率 = 设备变比 × 换算倍率」重算。';
    const EXTRA = ' 字节序 / 字序同样支持表头批量与单元格单点，数值按新排列实时重算。';
    Object.keys(NOTICE_BY_PROTO).forEach(k => {
      if(!NOTICE_BY_PROTO[k]) return;
      NOTICE_BY_PROTO[k] += COMMON + (k === 'modbus' ? EXTRA : '');
    });
  }

  /* ===== 下拉菜单：fixed 定位，避开 .points-actions / .table-wrap 的 overflow 裁切 ===== */
  let menu = null, ctx = null;
  function ensureMenu(){
    if(menu) return menu;
    menu = document.createElement('div');
    menu.className = 'ord-menu';
    document.body.appendChild(menu);
    return menu;
  }
  function closeMenu(){
    if(menu){ menu.classList.remove('open'); menu.innerHTML = ''; }
    ctx = null;
  }
  function openMenu(anchor, scope, kind, devId, i){
    const m = ensureMenu();
    ctx = {scope, kind, devId, i};
    const list = devicePoints[devId] || [];
    const p = scope === 'one' ? list[i] : null;
    const targets = scope === 'all' && typeof pointBatchTargets === 'function' ? pointBatchTargets(devId) : list;
    const selN = typeof pointSelectionSize === 'function' ? pointSelectionSize(devId) : 0;
    /* P2：协议不支持写入时，读写权限入口只保留「只读」 */
    const canWrite = typeof protoSupportsWrite === 'function'
      ? protoSupportsWrite((deviceMeta[devId] || {}).proto) : true;
    const opts = kind === 'en' ? ['启用', '停用']
      : kind === 'byte' ? ['大端', '小端']
      : kind === 'word' ? ['高字在前', '低字在前']
      : kind === 'perm' ? (canWrite ? ['读写', '只读', '只写'] : ['只读']) : DATA_TYPES;
    /* 批量菜单不能固定勾第一个选项：设备内点位常常是大端/小端混用，
       固定勾「大端」会让人误以为当前全部是大端。这里按真实分布显示：
       全部一致 → 勾那一项；混合/无可改点位 → 不勾，并在标题里说明。
       倍率 scale 是自由数值，没有固定选项，无需勾选项（走输入框）。 */
    const valOf = x => kind === 'en' ? (x.en !== false ? '启用' : '停用')
      : kind === 'perm' ? (PERM_LABEL[x.perm] || '读写') : x[kind];
    const vals = scope === 'all'
      ? Array.from(new Set(targets
          .filter(x => x && (kind === 'en' || !x.virt))
          .map(valOf).filter(v => v && v !== '—')))
      : [];
    const cur = scope === 'one' ? (p ? valOf(p) : null) : (vals.length === 1 ? vals[0] : null);
    const mixed = scope === 'all' && vals.length > 1;
    const batchLabel = kind === 'type' ? '数据类型'
      : kind === 'en' ? '启用状态'
      : kind === 'scale' ? '偏移倍率（ > 0 ）'
      : opts.length + ' 种' + KIND_LABEL[kind];
    const title = scope === 'all'
      ? '批量设置 · ' + (selN ? '已选 ' + selN + ' 个 · ' : '') + batchLabel
        + (kind === 'scale' ? '' : (mixed ? '（当前不统一）' : (vals.length ? '' : '（无可修改测点）')))
      : '单点设置 · ' + (p ? p.name : '');
    if(kind === 'scale'){
      /* 倍率是自由数值：给输入框 + 应用，预填当前值（单点=该点值，批量=统一值时填该值，否则留空） */
      const prefill = scope === 'one' ? (p && p.scale !== undefined ? p.scale : '1') : (vals.length === 1 ? vals[0] : '');
      m.innerHTML = '<div class="ord-menu-hd' + (mixed ? ' mixed' : '') + '">' + escHtml(title) + '</div>'
        + '<div class="ord-scale-form"><input class="ord-scale-input" type="number" step="any" min="0.000001" '
        + 'value="' + escHtml(prefill) + '" placeholder="输入 > 0 的倍率" aria-label="换算倍率">'
        + '<button class="ord-scale-apply" type="button">应用</button></div>'
        + '<div class="ord-scale-hint">有效倍率 = 设备变比 × 换算倍率；数值列不受影响</div>';
    }else{
      m.innerHTML = '<div class="ord-menu-hd' + (mixed ? ' mixed' : '') + '">' + escHtml(title) + '</div>'
        + opts.map(v => '<button class="ord-menu-item" data-v="' + escHtml(v) + '">'
            + (v === cur ? '<span class="ord-tick">✓</span>' : '<span class="ord-tick"></span>')
            + escHtml(v) + '</button>').join('');
    }
    m.classList.add('open');
    const r = anchor.getBoundingClientRect();
    const mw = m.getBoundingClientRect().width || 150;
    m.style.left = Math.max(4, r.right - mw) + 'px';
    m.style.top = (r.bottom + 4 + m.offsetHeight > innerHeight ? Math.max(4, r.top - m.offsetHeight - 4) : r.bottom + 4) + 'px';
  }
  async function applySelection(input){
    if(!ctx) return;
    const {scope, kind, devId, i} = ctx, list = devicePoints[devId] || [];
    const meta = deviceMeta[devId] || {};
    const protoCode = meta.proto || '';
    const native = typeof isNativeProto === 'function' && isNativeProto(protoCode);
    const isModbus = protoCode === 'modbus';
    /* 就地修改会重绘点表并重填抽屉：先保护未保存的点位编辑并清理新增草稿 */
    if(typeof confirmDiscardDrawer === 'function' && !(await confirmDiscardDrawer('就地修改测点'))){ closeMenu(); return; }
    if(typeof pendingPoint !== 'undefined' && pendingPoint) pendingPoint = null;
    let v = input, perm = null;
    if(kind === 'perm'){
      perm = input === '只读' ? 'r' : (input === '只写' ? 'w' : 'rw');
      if(perm !== 'r' && typeof protoSupportsWrite === 'function'
        && !protoSupportsWrite((deviceMeta[devId] || {}).proto)){
        closeMenu();
        toast('当前协议不支持写入，读写权限仅可设为「只读」');
        return;
      }
      v = input;
    }else if(kind === 'scale'){
      v = String(input).trim();
      const num = Number(v);
      if(!isFinite(num) || num <= 0){ toast('偏移倍率必须是大于 0 的数字'); return; }
      v = String(num);
    }
    const isRo = p => (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isPointReadonly && GwLiveBridge.isPointReadonly(p)) || !!(p && p._backendExpanded);
    let conflictSkipped = 0;
    const apply = p => {
      if((kind === 'type' || kind === 'perm') && isModbus && p && !p.virt){
        const newReg = kind === 'type' ? regTypeOf(v, p.perm) : regTypeOf(p.type, perm);
        if(p.reg !== newReg && typeof findRegAddrConflict === 'function'
          && findRegAddrConflict(devId, newReg, p.addr, p.name)){
          conflictSkipped++;
          return false;
        }
      }
      return kind === 'en' ? applyEnToPoint(p, v)
        : kind === 'type' ? applyTypeToPoint(p, v, native)
        : kind === 'perm' ? applyPermToPoint(p, perm, native)
        : kind === 'scale' ? applyScaleToPoint(p, v)
        : applyOrderToPoint(p, kind === 'byte' ? v : p.byte, kind === 'word' ? v : p.word);
    };
    let n = 0, skipped = 0;
    if(scope === 'all'){
      const targets = typeof pointBatchTargets === 'function' ? pointBatchTargets(devId) : list;
      targets.forEach(p => {
        if(isRo(p)){ skipped++; return; }
        if(apply(p)) n++;
      });
    }else{
      if(isRo(list[i])){ closeMenu(); toast('模板展开点位只读，请到「点位模板」页修改'); return; }
      if(apply(list[i])) n = 1;
    }
    closeMenu();
    if(!n){
      toast(conflictSkipped ? ('已跳过 ' + conflictSkipped + ' 个会产生重复寄存器地址的测点')
        : (skipped ? '模板展开点位只读，请到「点位模板」页修改' : '当前设备没有可修改的测点'));
      return;
    }
    if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
    if(scope === 'all') renderPoints(devId);
    else{
      refreshPointRow(devId, i);
      const tr = $(`#pointRows tr[data-i="${i}"]`);
      if(tr) selectPoint(tr);   /* 同步抽屉里的字节序 / 字序 / 数据类型下拉 */
      if(kind === 'en' && typeof syncStatus === 'function') syncStatus();
    }
    const tail = kind === 'en' ? '，启用状态已同步'
      : kind === 'perm' ? '，寄存器类型已联动'
      : kind === 'scale' ? '，有效倍率已重算'
      : '，数值已重新解析';
    toast((scope === 'all' ? '已批量设置 ' + n + ' 个测点的' : '已设置 1 个测点的')
      + KIND_LABEL[kind] + '为「' + v + '」' + tail
      + (conflictSkipped ? ('；跳过 ' + conflictSkipped + ' 个会产生地址冲突的测点') : ''));
  }
  document.addEventListener('click', e => {
    const item = e.target.closest('.ord-menu-item');
    if(item){ e.stopPropagation(); applySelection(item.dataset.v); return; }
    const scaleApply = e.target.closest('.ord-scale-apply');
    if(scaleApply){
      e.stopPropagation();
      const input = menu && menu.querySelector('.ord-scale-input');
      if(input) applySelection(input.value);
      return;
    }
    const head = e.target.closest('#pointHead th.ord-head');
    if(head){
      const devRow = $('#pointRows tr[data-dev]');
      if(!devRow){ toast('请先在左侧选中一个设备'); return; }
      openMenu(head, 'all', head.dataset.ord, devRow.dataset.dev, 0);
      return;
    }
    const cell = e.target.closest('#pointRows td.ord-cell');
    if(cell){
      const pt = (devicePoints[cell.dataset.dev] || [])[+cell.dataset.i];
      const ro = (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isPointReadonly && GwLiveBridge.isPointReadonly(pt)) || !!(pt && pt._backendExpanded);
      if(ro){ toast('模板展开点位只读，请到「点位模板」页修改'); return; }
      openMenu(cell, 'one', cell.dataset.ordCell, cell.dataset.dev, +cell.dataset.i);
      return;
    }
    if(menu && menu.classList.contains('open') && !menu.contains(e.target)) closeMenu();
  });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && menu && menu.classList.contains('open')) closeMenu();
    if(e.key === 'Enter' && e.target.classList && e.target.classList.contains('ord-scale-input')){
      e.preventDefault(); e.stopPropagation();
      applySelection(e.target.value);
    }
  });
})();
