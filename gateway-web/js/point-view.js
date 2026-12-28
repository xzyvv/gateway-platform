/* 点表增强：①密度切换（列显隐，逻辑在 model.js 的 visiblePointCols）+ ③配置校验内联提示
   加载顺序：10-model（visiblePointCols）→ 30-workbench（renderPoints / refreshPointRow）→
   31-tree-ux（包装 renderPoints）→ 32-order-ux（就地菜单）→ 本文件。
   本文件在最外层包装渲染函数，保证校验标记覆盖所有渲染路径（整表 / 单行 / 就地改类型）。 */
(function(){
  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));
  const DENSITY_KEY = 'gw.pointDensity';
  pointDensity = 'auto';
  try{
    const saved = localStorage.getItem(DENSITY_KEY);
    if(saved && POINT_DENSITY_MODES.indexOf(saved) >= 0) pointDensity = saved;
  }catch(e){}

  /* ===== ① 密度切换 ===== */
  function syncDensityBtns(){
    const eff = effectivePointDensity();
    $$('#densitySwitch button').forEach(b => b.classList.toggle('on', b.dataset.density === pointDensity));
    const pts = $('.points');
    if(pts){
      pts.classList.toggle('density-compact', eff === 'compact');
      pts.classList.toggle('density-standard', eff === 'standard');
      pts.classList.toggle('density-full', eff === 'full');
    }
    const sw = $('#densitySwitch');
    if(sw){
      sw.title = pointDensity === 'auto'
        ? '自动列密度：按可用宽度切换（当前 ' + (eff === 'standard' ? '标准' : '紧凑') + '）；手动选择后固定'
        : '表格列密度：' + ({compact:'紧凑',standard:'标准',full:'全字段'}[pointDensity] || pointDensity);
    }
  }
  $$('#densitySwitch button').forEach(b => b.addEventListener('click', async () => {
    /* 切换密度会重绘点表并重填抽屉表单：先确认未保存点位编辑 */
    if(typeof confirmDiscardDrawer === 'function' && !(await confirmDiscardDrawer('切换表格密度'))) return;
    pointDensity = b.dataset.density;
    try{ localStorage.setItem(DENSITY_KEY, pointDensity); }catch(e){}
    syncDensityBtns();
    const dev = $('#tree .tree-row.dev.sel');
    if(dev && typeof renderPoints === 'function') renderPoints(dev.dataset.dev);
    toast('表格已切换为「' + b.textContent + '」');
  }));

  /* ===== ③ 配置校验 =====
     规则：名称必填；Modbus 寄存器地址必填 / HEX 合法 / 0000~FFFF / 同设备内不重复；
     188/645 数据标识 (DI) 必填且同设备内不重复；有效倍率 > 0 且为数字。
     虚拟点位没有地址/DI，跳过地址类校验，只校验名称与倍率。 */
  function validateDev(devId){
    const list = devicePoints[devId] || [];
    const proto = (deviceMeta[devId] || {}).proto || curProto;
    const isModbus = proto === 'modbus';
    const isNative = typeof isNativeProto === 'function' && isNativeProto(proto);
    const issues = [];   /* {i, k, text} */
    const addrSeen = {};
    const normAddr = v => {
      const n = addrNum(v);
      return n === null ? null : n;
    };
    list.forEach((p, i) => {
      if(!String(p.name || '').trim()) issues.push({i, k:'name', text:'名称不能为空'});
      if(!p.virt){
        if(isModbus){
          const a = normAddr(p.addr);
          if(p.addr === '—' || !String(p.addr || '').trim()) issues.push({i, k:'addr', text:'寄存器地址必填'});
          else if(a === null) issues.push({i, k:'addr', text:'地址不是合法十六进制'});
          else{
            if(a > 0xFFFF) issues.push({i, k:'addr', text:'地址超出 0000~FFFF'});
            /* 重复要在同一寄存器区内判断：线圈(0xxxx)与保持寄存器(4xxxx)同号地址是合法的 */
            const zone = p.reg || '';
            const key = zone + '#' + a;
            if(addrSeen[key] !== undefined) issues.push({i, k:'addr', text:'同区地址与「' + list[addrSeen[key]].name + '」重复'});
            else addrSeen[key] = i;
          }
        }else if(isNative){
          const addr = String(p.addr || '').trim();
          if(!addr || addr === '—') issues.push({i, k:'addr', text:(typeof nativeAddrLabelOf === 'function' ? nativeAddrLabelOf(proto) : '协议地址') + '必填'});
          else{
            const key = addr.toLowerCase();
            if(addrSeen[key] !== undefined) issues.push({i, k:'addr', text:'地址与「' + list[addrSeen[key]].name + '」重复'});
            else addrSeen[key] = i;
          }
        }else{
          const diRaw = String(p.di || '').trim();
          const cjtLen = typeof cjt188DiLenFor === 'function' ? cjt188DiLenFor(deviceMeta[devId]) : undefined;
          const di = typeof normMeterDi === 'function' ? normMeterDi(proto, diRaw, cjtLen) : diRaw;
          if(!diRaw || diRaw === '—') issues.push({i, k:'di', text:'数据标识 (DI) 必填'});
          else if(!di) issues.push({i, k:'di', text: proto === 'cjt188' ? '数据标识 (DI) 必须为 4 或 14 位十六进制' : '数据标识 (DI) 必须为 8 位十六进制'});
          else if(addrSeen[di] !== undefined) issues.push({i, k:'di', text:'DI 与「' + list[addrSeen[di]].name + '」重复'});
          else addrSeen[di] = i;
        }
      }
      /* 校验原始偏移倍率 p.scale，不用 effScale —— 后者对 abc / 0 会容错回退成 1，
         拿它判断永远抓不到错误。倍率必须是正数（0 表示未配置，按必填处理）。 */
      const raw = Number(p.scale);
      if(!p.scale || String(p.scale).trim() === '' || !isFinite(raw) || raw <= 0)
        issues.push({i, k:'scale', text:'倍率必须是大于 0 的数字'});
    });
    return issues;
  }
  /* 校验结果按设备缓存：同一份点表数据不因点行点击、抽屉选中、菜单展开而反复全量扫描。
     cfgMarkDirty() 是模型写入的统一入口，包装它来递增版本并清空缓存。 */
  let pointValidateVersion = 0;
  const pointValidateCache = new Map();
  window.invalidatePointValidation = function(){
    pointValidateVersion++;
    pointValidateCache.clear();
  };
  function pointIssues(devId){
    const hit = pointValidateCache.get(devId);
    if(hit && hit.v === pointValidateVersion) return hit.issues;
    const issues = validateDev(devId);
    pointValidateCache.set(devId, {v: pointValidateVersion, issues: issues});
    return issues;
  }
  /* 列 key → 列序号（按当前可见列，列可能被密度隐藏） */
  function colIndex(k){
    const cols = visiblePointCols(curProto);
    return cols.findIndex(c => c.k === k);
  }
  function renderIssueBar(issues){
    let bar = $('#cfgIssueBar');
    if(!bar){
      bar = document.createElement('button');
      bar.type = 'button'; bar.id = 'cfgIssueBar'; bar.className = 'cfg-issue';
      $('#cfgNotice').appendChild(bar);
      bar.addEventListener('click', async () => {
        const first = window.cfgIssues && window.cfgIssues[0];
        if(!first) return;
        const tr = $('#pointRows tr[data-i="' + first.i + '"]');
        if(tr){
          if(typeof confirmDiscardDrawer === 'function' && !(await confirmDiscardDrawer('定位问题测点'))) return;
          if(typeof pendingPoint !== 'undefined' && pendingPoint) pendingPoint = null;
          tr.scrollIntoView({block:'center', behavior:'smooth'});
          if(typeof selectPoint === 'function') selectPoint(tr);
          toast('已定位到第 ' + (first.i + 1) + ' 个测点：' + first.text);
        }
      });
    }
    window.cfgIssues = issues;
    if(!issues.length){
      bar.className = 'cfg-issue ok';
      bar.textContent = '✓ 配置校验通过';
      bar.title = '当前设备测点配置无校验问题';
      return;
    }
    bar.className = 'cfg-issue bad';
    bar.textContent = '⚠ ' + issues.length + ' 处配置问题 · 点击定位';
    bar.title = issues.slice(0, 8).map(x => '第 ' + (x.i + 1) + ' 行 · ' + x.text).join('\n')
      + (issues.length > 8 ? '\n…另有 ' + (issues.length - 8) + ' 处' : '');
  }
  let validationAppliedKey = '';
  function applyValidation(force){
    const sel = $('#tree .tree-row.dev.sel');
    const devId = sel ? sel.dataset.dev : '';
    const appliedKey = devId + '|' + pointValidateVersion;
    if(!force && validationAppliedKey === appliedKey) return;
    /* 清掉所有旧标记（整表重建后本来就没有；单行刷新后其它行标记保留，只清本行由渲染覆盖） */
    $$('#pointRows td.cfg-bad').forEach(td => { td.classList.remove('cfg-bad'); td.removeAttribute('data-cfgissue'); });
    if(!devId){ validationAppliedKey = ''; renderIssueBar([]); return; }
    const issues = pointIssues(devId);
    issues.forEach(it => {
      const ci = colIndex(it.k);
      if(ci < 0) return;                       /* 该列被密度隐藏：汇总里仍计数，但行内无格可标 */
      const tr = $('#pointRows tr[data-i="' + it.i + '"]');
      if(!tr) return;
      const td = tr.children[ci];
      if(!td) return;
      td.classList.add('cfg-bad');
      const old = td.getAttribute('data-cfgissue');
      td.setAttribute('data-cfgissue', old ? old + '；' + it.text : it.text);
      td.title = (td.title ? td.title + '\n' : '') + '校验：' + it.text;
    });
    renderIssueBar(issues);
    validationAppliedKey = appliedKey;
  }
  /* 在最外层包装：先让内层渲染完（含 31 的空态按钮、32 的就地标记），再叠加校验 */
  ['renderPoints','refreshPointRow'].forEach(fn => {
    const orig = window[fn];
    if(typeof orig !== 'function') return;
    window[fn] = function(){ const r = orig.apply(this, arguments); applyValidation(true); return r; };
  });
  /* 就地菜单改类型/字节序会 refreshPointRow（已被包装）；密度切换走 renderPoints（已包装）；
     设备切换由 renderPoints 覆盖。对象参数保存后若未触发这两个函数，用点击兜底刷新一次校验。 */
  let validationRaf = 0;
  document.addEventListener('click', e => {
    if(e.target.closest('#densitySwitch')) return;
    if(e.target.closest('#cfgIssueBar') || e.target.closest('#pointRows')){
      if(validationRaf) return;
      validationRaf = requestAnimationFrame(() => { validationRaf = 0; applyValidation(false); });
    }
  });
  /* 自动密度模式下，通道栏 / 菜单栏 / 窗口宽度变化会改变点位区宽度；
     只有实际档位变化才重绘，避免观察器空转，也避免手动密度被宽度变化覆盖。 */
  async function autoDensityIfNeeded(){
    if(pointDensity !== 'auto') return;
    const pts = $('.points');
    if(!pts || !pts.clientWidth) return;
    const eff = effectivePointDensity();
    if(pts.classList.contains('density-' + eff)) return;
    /* 自动密度变化同样会重绘点表并覆盖抽屉未保存编辑 */
    if(typeof confirmDiscardDrawer === 'function' && !(await confirmDiscardDrawer('切换表格密度'))) return;
    syncDensityBtns();
    const dev = $('#tree .tree-row.dev.sel');
    if(dev && typeof renderPoints === 'function') renderPoints(dev.dataset.dev);
  }
  if(typeof ResizeObserver === 'function'){
    const pts = $('.points');
    if(pts){
      let raf = 0;
      new ResizeObserver(() => {
        if(raf) cancelAnimationFrame(raf);
        raf = requestAnimationFrame(() => { raf = 0; autoDensityIfNeeded(); });
      }).observe(pts);
    }
  }
  window.addEventListener('resize', autoDensityIfNeeded);
  syncDensityBtns();
  applyValidation(true);
})();
