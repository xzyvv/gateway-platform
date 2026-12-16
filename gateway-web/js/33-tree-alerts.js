/* 设备拓扑树增强 ②：报警角标 + 搜索命中高亮/计数 + 快捷筛选 + 全折叠
   加载顺序：36-config-io.js（renderTree）→ 31-tree-ux.js（树搜索 / 三态 / 折叠持久化）→ 本文件。
   本文件只做二次增强，不改 31 的搜索/折叠逻辑：事件监听按注册顺序，31 先跑完显隐，
   这里再叠加高亮、角标与快捷筛选，两套 display 通过「visibility 维度标记」协调，互不覆盖。 */
(function(){
  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));

  /* ===== 报警角标：按当前触发的规则统计每台设备的报警数，向上汇总到通道 / 驱动 ===== */
  function triggeredByDev(){
    const map = {};
    if(typeof alarmTriggerList !== 'function') return map;
    try{
      alarmTriggerList().forEach(t => {
        const dev = t.r && t.r.dev;
        if(!dev) return;
        (map[dev] = map[dev] || []).push(t.r.name);
      });
    }catch(e){}
    return map;
  }
  window.refreshAlarmFlags = function refreshAlarmFlags(){
    const byDev = triggeredByDev();
    const rows = $$('#tree .tree-row');
    /* 清掉旧角标 */
    rows.forEach(r => { const f = r.querySelector('.alarm-flag'); if(f) f.remove(); });
    /* 设备行挂角标 */
    rows.forEach(r => {
      if(!r.classList.contains('dev')) return;
      const names = byDev[r.dataset.dev];
      if(!names || !names.length) return;
      const flag = document.createElement('span');
      flag.className = 'alarm-flag';
      flag.textContent = String(names.length);
      flag.title = '当前触发 ' + names.length + ' 条报警：' + names.join('、');
      const tail = r.querySelector('.tail');
      if(tail) tail.insertBefore(flag, tail.firstChild); else r.appendChild(flag);
    });
    /* 通道 / 驱动行汇总：统计其子树内设备角标之和（只显示 >0 的，避免满屏 0） */
    rows.forEach(r => {
      if(!r.classList.contains('ch') && !r.classList.contains('drv')) return;
      const stop = r.classList.contains('drv') ? '.tree-row.drv' : '.tree-row.ch, .tree-row.drv';
      let n = 0, i = rows.indexOf(r) + 1;
      for(; i < rows.length; i++){
        const k = rows[i];
        if(k.matches(stop)) break;
        if(k.classList.contains('dev')){
          const f = k.querySelector('.alarm-flag');
          if(f) n += parseInt(f.textContent, 10) || 0;
        }
      }
      if(!n) return;
      const flag = document.createElement('span');
      flag.className = 'alarm-flag';
      flag.textContent = String(n);
      flag.title = '下属设备当前共 ' + n + ' 条报警';
      const tail = r.querySelector('.tail');
      if(tail) tail.insertBefore(flag, tail.firstChild); else r.appendChild(flag);
    });
  }

  /* ===== 搜索命中高亮 + 计数 ===== */
  let quickMode = 'all';   /* all / online / alarm */
  const currentQ = () => { const el = $('#treeSearch'); return el ? el.value.trim().toLowerCase() : ''; };
  function rowText(row){
    return ((row.dataset.name || '') + ' ' + (row.title || '') + ' ' + row.textContent).toLowerCase();
  }
  function refreshHits(){
    const q = currentQ();
    const cnt = $('#treeHitCnt');
    const rows = $$('#tree .tree-row');
    let hit = 0;
    rows.forEach(r => {
      r.classList.remove('tree-hit');
      if(q && r.style.display !== 'none' && rowText(r).indexOf(q) >= 0){
        r.classList.add('tree-hit'); hit++;
      }
    });
    if(cnt){
      cnt.hidden = !q;
      if(q) cnt.textContent = hit ? ('命中 ' + hit) : '无命中';
    }
  }

  /* ===== 快捷筛选：在 31 的搜索显隐之后叠加。用 data-qhide 标记本维度隐藏，
        不改 style.display，避免与搜索/折叠的 display 逻辑互相覆盖 ===== */
  function devOnline(devId){
    const m = deviceMeta[devId];
    if(!m || m.offline === true || m.enabled === '停用') return false;
    if(!runtime || !runtime.conn) return false;
    return true;
  }
  function applyQuickFilter(){
    /* 先恢复 31 的搜索/折叠基线，再叠加本维度隐藏 —— 两套 display 逻辑不互相污染。
       这样切回「全部」能还原折叠态，online/alarm 也只隐藏该隐藏的设备，不会误伤折叠展开的行。 */
    if(typeof window.applyTreeFilter === 'function') window.applyTreeFilter();
    const rows = $$('#tree .tree-row');
    if(quickMode === 'all'){ refreshHits(); return; }
    const byDev = quickMode === 'alarm' ? triggeredByDev() : null;
    rows.forEach(r => {
      if(!r.classList.contains('dev')) return;
      const dev = r.dataset.dev;
      const keep = quickMode === 'online' ? devOnline(dev) : !!(byDev[dev] && byDev[dev].length);
      if(!keep) r.style.display = 'none';
    });
    /* 通道 / 驱动：其下若无可见设备（且未被搜索/折叠隐藏）则一并隐藏 */
    rows.forEach(r => {
      if(!r.classList.contains('ch') && !r.classList.contains('drv')) return;
      if(r.style.display === 'none') return;
      const stop = r.classList.contains('drv') ? '.tree-row.drv' : '.tree-row.ch, .tree-row.drv';
      let hasVisibleDev = false, i = rows.indexOf(r) + 1;
      for(; i < rows.length; i++){
        const k = rows[i];
        if(k.matches(stop)) break;
        if(k.classList.contains('dev') && k.style.display !== 'none') hasVisibleDev = true;
      }
      if(!hasVisibleDev) r.style.display = 'none';
    });
    refreshTreeLines();
    refreshHits();
  }

  /* ===== 全折叠 / 全展开：直接操作 collapsed 类与子树 display，并同步持久化钩子 ===== */
  function setAllFolded(folded){
    const rows = $$('#tree .tree-row');
    rows.forEach(r => { r.style.display = ''; });
    rows.forEach(r => {
      if(!r.classList.contains('drv') && !r.classList.contains('ch')) return;
      r.classList.toggle('collapsed', folded);
      if(!folded) return;
      const stop = r.classList.contains('drv') ? '.tree-row.drv' : '.tree-row.ch, .tree-row.drv';
      let i = rows.indexOf(r) + 1;
      for(; i < rows.length; i++){
        const k = rows[i];
        if(k.matches(stop)) break;
        k.style.display = 'none';
      }
    });
    const b = $('#treeFoldAll');
    if(b) b.textContent = folded ? '全部展开' : '全部折叠';
    /* 保存折叠态：触发一次 toggleFold 的持久化路径不可行（会反向），直接写 localStorage */
    try{
      const ids = folded
        ? $$('#tree .tree-row.collapsed').map(r => r.dataset.drv ? 'drv:' + r.dataset.drv : r.dataset.ch ? 'ch:' + r.dataset.ch : '').filter(Boolean)
        : [];
      localStorage.setItem('gw.treeFoldV1', JSON.stringify(ids));
    }catch(e){}
    applyQuickFilter();
    refreshHits();
  }

  /* ===== 统一刷新入口 ===== */
  function refreshAll(){ refreshAlarmFlags(); applyQuickFilter(); refreshHits(); }
  const _renderTree = window.renderTree;
  if(typeof _renderTree === 'function') window.renderTree = function(){ const r = _renderTree.apply(this, arguments); refreshAll(); return r; };
  const _applyChannelConn = window.applyChannelConn;
  if(typeof _applyChannelConn === 'function') window.applyChannelConn = function(){ const r = _applyChannelConn.apply(this, arguments); refreshAll(); return r; };
  /* 报警状态翻转后刷新角标：alarmSyncEvents 定义在 44-alarm-page.js（晚于本文件），
     包装不到；改为定时刷新（与 99-boot 的 5s 状态机同节奏），只动角标、开销极小。 */
  setInterval(() => {
    if(document.visibilityState !== 'visible') return;
    if(typeof alarmTriggerList === 'function') refreshAlarmFlags();
  }, 5000);

  /* ===== 事件绑定：注册在 31 之后，保证 31 的过滤先跑 ===== */
  const search = $('#treeSearch');
  if(search){
    let treeAlertSearchTimer = 0;
    search.addEventListener('input', () => {
      clearTimeout(treeAlertSearchTimer);
      treeAlertSearchTimer = setTimeout(() => {
        treeAlertSearchTimer = 0;
        applyQuickFilter();
        refreshHits();
      }, 120);
    });
  }
  const clear = $('#treeSearchClear');
  if(clear) clear.addEventListener('click', () => setTimeout(() => { applyQuickFilter(); refreshHits(); }, 0));
  $$('.tq-btn').forEach(b => b.addEventListener('click', () => {
    $$('.tq-btn').forEach(x => x.classList.remove('on'));
    b.classList.add('on');
    quickMode = b.dataset.tq;
    applyQuickFilter();
    refreshHits();
  }));
  const foldAll = $('#treeFoldAll');
  if(foldAll) foldAll.addEventListener('click', () => {
    const anyOpen = $$('#tree .tree-row.drv:not(.collapsed), #tree .tree-row.ch:not(.collapsed)').length > 0;
    setAllFolded(anyOpen);
  });

  /* 初次刷新：renderTree 已在 36 跑过，31 也补过过滤。
     角标依赖的 alarmTriggerList 在 44-alarm-page.js（晚于本文件），load 后再补刷一次。 */
  refreshAll();
  window.addEventListener('load', () => setTimeout(refreshAlarmFlags, 0));
})();
