/* 设备拓扑树与测点区的体验增强（独立文件，避免继续撑大 workbench.js）：
   1) 树内查找：命中节点连祖先链保留，清空恢复折叠态
   2) 圆点三态：绿=在线采集中 / 黄=已连接但调试停止 / 灰=离线·停用·未连接，并配图例
   3) 对象参数视图：面包屑追加「对象参数」、表单头返回按钮、Esc / 点空白返回（脏检查拦截）
   4) 空态：未选设备 / 设备无测点 / 搜索无结果 三态各有直达按钮 */
(function(){
  const FOLD_KEY = 'gw.treeFoldV1';

  /* ===== 圆点三态：统一从数据模型 + 运行态计算，不依赖上一轮 DOM 的 class ===== */
  function dotState(model){
    if(!runtime || !runtime.conn) return 'dot';
    if(model && (model.enabled === '停用' || model.offline === true)) return 'dot';
    return runtime.collect ? 'dot ok' : 'dot warn';
  }
  function applyTreeDots(){
    $$('#tree .tree-row.ch').forEach(row => {
      const c = channelConfigs[row.dataset.ch], dot = row.querySelector('.dot');
      if(c && dot) dot.className = dotState(c);
    });
    $$('#tree .tree-row.dev').forEach(row => {
      const m = deviceMeta[row.dataset.dev], dot = row.querySelector('.dot');
      if(m && dot) dot.className = dotState(m);
    });
    $$('#tree .tree-row.drv').forEach(row => {
      const d = driverConfigs[row.dataset.drv], dot = row.querySelector('.dot');
      if(d && dot) dot.className = dotState(d);
    });
    if(typeof syncTreeCnt === 'function') syncTreeCnt();
  }
  /* 运行态切换后，applyChannelConn 先把通道刷成「连接/未连接」两态，
     这里再统一覆盖为三态（含设备与驱动），保证 collect 停止时圆点变黄 */
  const _applyChannelConn = applyChannelConn;
  window.applyChannelConn = function(){ _applyChannelConn(); applyTreeDots(); };

  /* ===== 折叠态持久化 ===== */
  const foldId = row => row.dataset.drv ? 'drv:' + row.dataset.drv
    : row.dataset.ch ? 'ch:' + row.dataset.ch : '';
  function saveFold(){
    let ids = [];
    try{ ids = $$('#tree .tree-row.collapsed').map(foldId).filter(Boolean); }
    catch(e){ return; }
    try{ localStorage.setItem(FOLD_KEY, JSON.stringify(ids)); }catch(e){}
  }
  function restoreFold(){
    let ids = [];
    try{ ids = JSON.parse(localStorage.getItem(FOLD_KEY) || '[]'); }catch(e){}
    const set = new Set(Array.isArray(ids) ? ids : []);
    const rows = $$('#tree .tree-row');
    rows.forEach(r => { r.classList.remove('collapsed'); r.style.display = ''; });
    rows.forEach(r => {
      const id = foldId(r);
      if(!id || !set.has(id)) return;
      r.classList.add('collapsed');
      const kids = r.classList.contains('drv')
        ? subtreeUntil(r, '.tree-row.drv')
        : subtreeUntil(r, '.tree-row.ch, .tree-row.drv');
      kids.forEach(k => k.style.display = 'none');
    });
    refreshTreeLines();
  }
  const _toggleFold = toggleFold;
  window.toggleFold = function(caret){
    if(currentQ()) return;   /* 搜索期间折叠由过滤结果接管，避免两套 display 逻辑打架 */
    _toggleFold(caret);
    saveFold();
  };

  /* ===== 树内查找 ===== */
  const currentQ = () => { const el = $('#treeSearch'); return el ? el.value.trim().toLowerCase() : ''; };
  const rowText = row => ((row.dataset.name || '') + ' ' + (row.title || '') + ' ' + row.textContent).toLowerCase();
  function applyTreeFilter(){
    const q = currentQ();
    const wrap = $('#treeFilter');
    if(wrap) wrap.classList.toggle('has-q', !!q);
    if(!q){ restoreFold(); return; }
    const rows = $$('#tree .tree-row'), keep = new Set();
    rows.forEach((row, i) => {
      if(rowText(row).indexOf(q) < 0) return;
      /* 祖先链：向上找最近的通道与驱动。命中的是哪一层，就只补它上面缺的层级：
         设备命中要补 ch + drv，通道命中只补 drv，驱动命中不用补。 */
      let foundCh = row.classList.contains('ch') || row.classList.contains('drv');
      let foundDrv = row.classList.contains('drv');
      for(let j = i - 1; j >= 0 && !(foundCh && foundDrv); j--){
        const r = rows[j];
        if(!foundCh && r.classList.contains('ch')){ keep.add(r); foundCh = true; }
        else if(!foundDrv && r.classList.contains('drv')){ keep.add(r); foundDrv = true; }
      }
      keep.add(row);
      /* 命中驱动 / 通道时把其子树一并展开，符合「找通道想看设备」的直觉 */
      if(row.classList.contains('drv') || row.classList.contains('ch')){
        const stop = row.classList.contains('drv') ? '.tree-row.drv' : '.tree-row.ch, .tree-row.drv';
        subtreeUntil(row, stop).forEach(k => keep.add(k));
      }
    });
    rows.forEach(r => r.style.display = keep.has(r) ? '' : 'none');
    refreshTreeLines();
  }
  /* 树由数据模型重建后：恢复折叠 → 刷新圆点 → 重跑过滤 */
  const _renderTree = renderTree;
  window.renderTree = function(){ _renderTree(); applyTreeFilter(); applyTreeDots(); };
  /* 暴露给 tree-alerts.js：快捷筛选切回「全部」时用它恢复搜索/折叠基线（避免两套 display 打架） */
  window.applyTreeFilter = applyTreeFilter;

  /* ===== 对象参数视图：面包屑标识 + 返回入口 ===== */
  const _updateCrumb = updateCrumb;
  window.updateCrumb = function(devId){
    _updateCrumb(devId);
    if($('.points').classList.contains('obj-editing')){
      const c = $('#crumb');
      if(c && c.textContent.indexOf('对象参数') < 0) c.textContent += ' / 对象参数';
    }
  };
  const objSig = () => $$('#objBody input, #objBody select, #objBody textarea')
    .filter(el => !el.hasAttribute('data-obj-nav'))
    .map(el => el.id + '=' + el.value).join('&');
  let objSnap = null;
  const _showObjForm = showObjForm;
  window.showObjForm = async function(kind){
    const ok = await _showObjForm(kind);
    if(ok !== false){ objSnap = objSig(); syncObjDirtyTag(); }
    return ok;
  };
  function objDirty(){
    return $('.points').classList.contains('obj-editing') && objSnap !== null && objSig() !== objSnap;
  }
  function syncObjDirtyTag(){
    const active = $$('#objBody .obj-form').find(f => f.style.display !== 'none');
    $$('#objBody .obj-dirty').forEach(el => { el.hidden = true; });
    if(!active || !objDirty()) return;
    const tag = active.querySelector('.obj-dirty');
    if(tag) tag.hidden = false;
  }
  /* 供 workbench / core 统一调用：确认是否丢弃对象参数表单的未保存修改 */
  window.wbObjDirty = objDirty;
  /* 面板内切换兄弟通道/设备后，用当前表单值重建脏基线（不退出对象编辑态） */
  window.wbResetObjSnapshot = function(){ objSnap = objSig(); syncObjDirtyTag(); };
  window.wbConfirmDiscardObj = async function(action){
    if(objDirty()){
      if(!(await gwConfirm('当前对象参数有未保存的修改，' + (action || '离开') + '后本次编辑会丢失，确定继续？',
        {title:'未保存的对象参数', okText:'继续'}))) return false;
    }
    objSnap = null;
    /* 确认丢弃后必须真正退出编辑态：否则旧输入仍显示，而 objDirty 因基线为空永久失效 */
    if($('.points').classList.contains('obj-editing')) showPointView();
    syncObjDirtyTag();
    return true;
  };
  async function tryReturnToPoints(){
    if(!$('.points').classList.contains('obj-editing')) return;
    if(!(await window.wbConfirmDiscardObj('返回测点表'))) return;
  }
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && $('.points').classList.contains('obj-editing')){
      e.preventDefault(); e.stopPropagation(); tryReturnToPoints();
    }
  });
  const objBodyEl = $('#objBody');
  if(objBodyEl){
    objBodyEl.addEventListener('input', syncObjDirtyTag);
    objBodyEl.addEventListener('change', syncObjDirtyTag);
  }

  /* ===== 空态：无测点 / 搜索无结果 各给一个直达按钮 ===== */
  function decorateEmpty(){
    if($('.points').classList.contains('no-device')) return;
    /* 排除搜索无结果提示行：它同样带 .points-empty，但按钮应是「清空查找」而非「新增点位」 */
    const pe = $$('#pointRows .points-empty').filter(function(el){ return !el.closest('#pointFilterEmpty'); })[0];
    if(pe && !pe.querySelector('.empty-act')){
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'empty-act'; b.dataset.act = 'add'; b.textContent = '新增点位';
      pe.appendChild(b);
    }
    const fe = $('#pointFilterEmpty'), td = fe && fe.querySelector('td');
    if(td && !td.querySelector('.empty-act')){
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'empty-act'; b.dataset.act = 'clear'; b.textContent = '清空查找';
      td.appendChild(b);
    }
  }
  const _renderPoints = renderPoints;
  window.renderPoints = function(devId){ _renderPoints(devId); decorateEmpty(); };
  const _applyPointFilter = applyPointFilter;
  window.applyPointFilter = function(){ _applyPointFilter(); decorateEmpty(); };
  document.addEventListener('click', e => {
    const act = e.target.closest('#pointRows .empty-act');
    if(!act) return;
    if(act.dataset.act === 'add'){
      const b = $('.points-actions .add-point');
      if(b && !b.disabled) b.click();
    }else if(act.dataset.act === 'clear'){
      /* 空态可能是状态筛选造成的：一并清空关键字与状态，才能真正「显示全部」 */
      const s = $('#pointSearch');
      if(s){ s.value = ''; pointFilter = ''; }
      if(typeof pointStatus !== 'undefined' && typeof syncStatusSwitch === 'function'){
        pointStatus = 'all'; syncStatusSwitch();
      }
      if(typeof applyPointFilter === 'function') applyPointFilter();
    }
  });

  /* ===== 绑定 ===== */
  const search = $('#treeSearch');
  if(search){
    let treeSearchTimer = 0;
    search.addEventListener('input', () => {
      clearTimeout(treeSearchTimer);
      treeSearchTimer = setTimeout(() => {
        treeSearchTimer = 0;
        applyTreeFilter();
      }, 120);
    });
    search.addEventListener('keydown', e => { if(e.key === 'Escape'){ search.value = ''; applyTreeFilter(); } });
  }
  const clear = $('#treeSearchClear');
  if(clear) clear.addEventListener('click', () => {
    if(search){ search.value = ''; search.focus(); }
    applyTreeFilter();
  });
  const legendBtn = $('#treeLegendBtn'), legend = $('#treeLegend');
  if(legendBtn && legend) legendBtn.addEventListener('click', () => {
    const on = legend.classList.toggle('open');
    legendBtn.setAttribute('aria-expanded', on ? 'true' : 'false');
  });
  $$('.obj-back').forEach(b => b.addEventListener('click', tryReturnToPoints));
  const objBody = $('#objBody');
  if(objBody) objBody.addEventListener('click', e => {
    if(e.target === objBody) tryReturnToPoints();
  });

  /* 初始刷新：config-io.js 加载时已 renderTree 过一次，这里补上过滤与圆点 */
  applyTreeFilter();
  applyTreeDots();
})();
