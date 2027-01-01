/* 拆分自 workbench.js：树节点选择 / 折叠、面板菜单、右键菜单与驱动参数弹窗 */
/* 折叠 / 展开：驱动收起其下全部通道与设备；通道收起其下设备 */
function toggleFold(caret){
  /* 折叠状态以行上的 .collapsed 类为唯一数据源（不再用 inline style.transform 判断） */
  const row = caret.closest('.tree-row');
  const collapsed = row.classList.toggle('collapsed');
  const kids = row.classList.contains('drv')
    ? subtreeUntil(row, '.tree-row.drv')
    : subtreeUntil(row, '.tree-row.ch, .tree-row.drv');
  kids.forEach(k => k.style.display = collapsed ? 'none' : '');
  refreshTreeLines();
}
/* 三层树节点（事件委托，动态新增节点同样生效）
   左键单击：只选中节点（设备同时显示测点表）；左键双击：在点位配置栏就地显示该对象参数表单（替换测点表，方案 C）；
   折叠只由点击 caret 触发。 */
async function selectTreeNode(r){
  if(!r) return false;
  const prev = $('#tree .tree-row.sel');
  /* 对象参数表单未保存时，切换节点/重开表单前统一确认 */
  if(typeof wbConfirmDiscardObj === 'function' && !(await wbConfirmDiscardObj('切换节点'))) return false;
  /* 即将重绘/切换点位表都会重建并覆盖抽屉表单：即使点击已选中节点也要先确认未保存编辑 */
  if(typeof confirmDiscardDrawer === 'function'
    && !(await confirmDiscardDrawer(r !== prev ? '切换节点' : '重新加载点位表'))) return false;
  if(r !== prev && typeof closeDrawer === 'function') closeDrawer(true);
  $$('#tree .tree-row').forEach(x => x.classList.remove('sel'));
  r.classList.add('sel');
  if(r !== prev && typeof resetLogAutoPause === 'function') resetLogAutoPause();
  if(r.classList.contains('dev')) rememberDevSel(r.dataset.dev);
  return true;
}
async function openTreeNodeForm(r){
  if(!r) return;
  if(r.classList.contains('dev')){
    const meta = deviceMeta[r.dataset.dev];
    if(meta) setChMode(meta.chMode, meta.protoName || meta.drv);
    await openDevModal(null, r.dataset.dev);   /* 就地显示设备参数 */
  }else if(r.classList.contains('ch')){
    applyChForm(r.dataset.ch);
    await openChModal(r);                      /* 就地显示串口 / 网口参数 */
  }else if(r.classList.contains('drv')){
    await openDrvModal(r);                     /* 就地显示驱动参数 */
  }
}
$('#tree').addEventListener('click', async e => {
  const moreBtn = e.target.closest('.tree-more');
  if(moreBtn){
    e.stopPropagation();
    const row = moreBtn.closest('.tree-row'); if(!row) return;
    const r = moreBtn.getBoundingClientRect();
    showCtxMenu({clientX: r.left, clientY: r.bottom + 2, preventDefault(){}}, row);
    return;
  }
  const caret = e.target.closest('.caret');
  if(caret){ toggleFold(caret); return; }
  const r = e.target.closest('.tree-row');
  if(!r || !(await selectTreeNode(r))) return;
  if(r.classList.contains('dev')){
    const meta = deviceMeta[r.dataset.dev];
    if(meta) setChMode(meta.chMode, meta.protoName || meta.drv);
  }
  /* 单击只回填测点表；对象参数表单由双击进入 */
  showPointView();
});
$('#tree').addEventListener('dblclick', async e => {
  if(e.target.closest('.caret') || e.target.closest('.tree-more')) return;
  const r = e.target.closest('.tree-row');
  if(!r || !(await selectTreeNode(r))) return;
  await openTreeNodeForm(r);
});
const pcObjBtn = $('#pcObjBtn');
if(pcObjBtn) pcObjBtn.addEventListener('click', async () => {
  const row = $('#tree .tree-row.dev.sel');
  if(!row || !deviceMeta[row.dataset.dev]){ toast('请先选择一个设备'); return; }
  await openTreeNodeForm(row);
});
const pcSelClearBtn = $('#pcSelClear');
if(pcSelClearBtn) pcSelClearBtn.addEventListener('click', () => clearPointSelection());
/* 就地表单内回车 = 保存（沿用原弹窗的提交逻辑） */
bindEnterSubmit('objForm', 'objSave');
/* 树行键盘操作：Space 选中（等价单击），Enter 打开对象参数（等价双击） */
$('#tree').addEventListener('keydown', e => {
  const r = e.target.closest('.tree-row'); if(!r) return;
  /* ↑ / ↓ 在可见行之间移动焦点：整棵树只占一个 Tab 站点，不逐行设 tabIndex */
  if(e.key === 'ArrowDown' || e.key === 'ArrowUp'){
    e.preventDefault();
    moveRowFocus($$('#tree .tree-row'), r, e.key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if(e.key !== 'Enter' && e.key !== ' ') return;
  if(e.target.closest('.tree-more')) return;
  e.preventDefault();
  if(e.key === ' ') r.click();
  else r.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
});

/* 树面板头「新建」下拉：把右键菜单里已有的新建通道 / 设备 / 测点显式露出来（不新增能力）。
   通道 / 设备按当前选中节点推断归属；没有选中时回落到第一个驱动 / 通道。 */
(function initTreeNewMenu(){
  const btn = $('#treeNew'), menu = $('#treeNewMenu');
  if(!btn || !menu) return;
  const setOpen = on => {
    menu.classList.toggle('open', on);
    btn.setAttribute('aria-expanded', on ? 'true' : 'false');
  };
  btn.addEventListener('click', e => {
    e.stopPropagation();
    setOpen(!menu.classList.contains('open'));
  });
  document.addEventListener('click', e => {
    if(menu.classList.contains('open') && !menu.contains(e.target) && !btn.contains(e.target)) setOpen(false);
  });
  menu.addEventListener('click', async e => {
    const item = e.target.closest('[data-tnew]'); if(!item) return;
    setOpen(false);
    const selDrv = $('#tree .tree-row.drv.sel');
    const selCh = $('#tree .tree-row.ch.sel');
    const selDev = $('#tree .tree-row.dev.sel');
    const drvId = selDrv ? selDrv.dataset.drv : '';
    const devId = selDev ? selDev.dataset.dev : '';
    const chId = selCh ? selCh.dataset.ch : (devId && deviceMeta[devId] ? deviceMeta[devId].chId : '');
    if(item.dataset.tnew === 'link'){
      await openNewLinkModal({drvId: drvId || ''});
      return;
    }
    if(item.dataset.tnew === 'ch'){
      /* 选中驱动时归属该驱动；选中通道/设备时按拓扑归属；仅无选中时回落第一个驱动 */
      const drvKey = drvId
        || (chId && typeof chOwnerId === 'function' ? chOwnerId(chId) : '')
        || Object.keys(driverConfigs)[0] || '';
      if(!drvKey){ toast('暂无驱动，请先新建驱动'); return; }
      await openChModal(null, drvKey);
    }else if(item.dataset.tnew === 'dev'){
      /* 选中驱动时只在该驱动下的通道建新设备；该驱动暂无通道时明确提示，避免错挂到第一个驱动 */
      let cid = chId;
      if(!cid && drvId){
        cid = Object.keys(channelConfigs).find(k => channelConfigs[k]
          && (channelConfigs[k].drv === drvId || (typeof chOwnerId === 'function' && chOwnerId(k) === drvId))) || '';
        if(!cid){ toast('所选驱动下暂无通道，请先新建通道'); return; }
      }
      if(!cid) cid = Object.keys(channelConfigs)[0] || '';
      if(!cid){ toast('暂无通道，请先新建通道'); return; }
      await openDevModal(cid);
    }else if(item.dataset.tnew === 'pt'){
      if(!devId || !deviceMeta[devId]){ toast('请先在左侧选中一个设备'); return; }
      await addPoint(devId);
    }
  });
})();

/* 点位操作「更多」下拉：与树新建菜单互斥，点菜单项后即收起；不改变原有按钮的绑定 */
(function initPointMoreMenu(){
  const btn = $('#btnPointMore'), menu = $('#pointMoreMenu');
  if(!btn || !menu) return;
  const treeBtn = $('#treeNew'), treeMenu = $('#treeNewMenu');
  const viewBtn = $('#btnViewSet'), viewMenu = $('#viewSetMenu');
  const setOpen = on => {
    menu.classList.toggle('open', on);
    btn.setAttribute('aria-expanded', on ? 'true' : 'false');
    if(on){
      const r = btn.getBoundingClientRect();
      const w = menu.getBoundingClientRect().width || 132;
      menu.style.left = Math.max(4, r.right - w) + 'px';
      menu.style.top = (r.bottom + 4) + 'px';
      if(treeMenu && treeBtn){ treeMenu.classList.remove('open'); treeBtn.setAttribute('aria-expanded','false'); }
      if(viewMenu && viewBtn){ viewMenu.classList.remove('open'); viewBtn.setAttribute('aria-expanded','false'); }
    }
  };
  btn.addEventListener('click', e => { e.stopPropagation(); setOpen(!menu.classList.contains('open')); });
  menu.addEventListener('click', e => { if(e.target.closest('.pa-more-item')) setOpen(false); });
  document.addEventListener('click', e => {
    if(menu.classList.contains('open') && !menu.contains(e.target) && !btn.contains(e.target)) setOpen(false);
  });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && menu.classList.contains('open')){ setOpen(false); btn.focus(); }
  });
})();

/* 视图与列设置下拉：地址进制 / 列密度 / 最大化表格收进一个图标入口；与「更多」下拉互斥。
   面板内点选项不收起（方便连续调密度与进制），点「最大化」后自动收起。 */
(function initViewSetMenu(){
  const btn = $('#btnViewSet'), menu = $('#viewSetMenu');
  if(!btn || !menu) return;
  const moreBtn = $('#btnPointMore'), moreMenu = $('#pointMoreMenu');
  const setOpen = on => {
    menu.classList.toggle('open', on);
    btn.setAttribute('aria-expanded', on ? 'true' : 'false');
    if(on){
      const r = btn.getBoundingClientRect();
      const w = menu.offsetWidth || 256;
      menu.style.left = Math.max(4, r.right - w) + 'px';
      menu.style.top = (r.bottom + 4) + 'px';
      if(moreMenu && moreBtn){ moreMenu.classList.remove('open'); moreBtn.setAttribute('aria-expanded','false'); }
    }
  };
  btn.addEventListener('click', e => { e.stopPropagation(); setOpen(!menu.classList.contains('open')); });
  menu.addEventListener('click', e => { if(e.target.closest('.table-max-btn')) setOpen(false); });
  document.addEventListener('click', e => {
    if(menu.classList.contains('open') && !menu.contains(e.target) && !btn.contains(e.target)) setOpen(false);
  });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && menu.classList.contains('open')){ setOpen(false); btn.focus(); }
  });
})();

/* 配置说明收起 / 展开：默认收起，状态写入 localStorage；文案由 updatePointNotice 按协议生成 */
(function initPointNoticeToggle(){
  const box = $('#cfgNotice'), btn = $('#cfgNoticeToggle');
  if(!box || !btn) return;
  const KEY = 'gw.pointNoticeExpanded';
  let expanded = false;
  try{ expanded = localStorage.getItem(KEY) === '1'; }catch(e){}
  const apply = () => {
    box.classList.toggle('collapsed', !expanded);
    btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    btn.querySelector('span').textContent = expanded ? '收起说明' : '配置说明';
  };
  apply();
  btn.addEventListener('click', () => {
    expanded = !expanded;
    try{ localStorage.setItem(KEY, expanded ? '1' : '0'); }catch(e){}
    apply();
  });
})();

/* 表格最大化：只隐藏日志与说明条给点表让位；不改变日志自身的折叠/拖拽状态 */
(function initTableMax(){
  const btn = $('#btnTableMax');
  if(!btn) return;
  const apply = (on, silent) => {
    on = !!on;
    app.classList.toggle('table-max', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on ? '还原表格（Esc 亦可）' : '最大化表格（再点还原，Esc 亦可）';
    const lbl = btn.querySelector('span');
    if(lbl) lbl.textContent = on ? '还原表格' : '最大化表格';
    if(!silent && typeof saveWbLayout === 'function') saveWbLayout({tableMax:on});
  };
  apply(!!(typeof wbLayout !== 'undefined' && wbLayout.tableMax), true);
  btn.addEventListener('click', () => {
    const on = !app.classList.contains('table-max');
    apply(on);
    toast(on ? '表格已最大化，日志与说明条已收起' : '已还原表格视图');
  });
  document.addEventListener('keydown', e => {
    if(e.key === 'Escape' && app.classList.contains('table-max')) apply(false);
  });
})();

/* ===== 右键上下文菜单：驱动 / 通道 / 设备 ===== */
const ctxMenu = $('#ctxMenu');
let ctxRow = null;
function closeCtxMenu(){ ctxMenu.classList.remove('open'); ctxRow = null; }
function copyText(text, label){
  const done = () => toast(`已复制${label ? '：' + label : ''}`);
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
  }else fallbackCopy(text, done);
}
function fallbackCopy(text, done){
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try{ document.execCommand('copy'); done(); }catch(err){ toast('复制失败，请手动复制'); }
  document.body.removeChild(ta);
}
function showCtxMenu(e, row){
  e.preventDefault();
  ctxRow = row;
  let html = '';
  if(row.classList.contains('drv')){
    html = `<div class="ctx-item" data-act="new-ch"><svg class="icon"><use href="#i-plus"/></svg>新建通道</div>
      <div class="ctx-item" data-act="copy-drv"><svg class="icon"><use href="#i-copy"/></svg>复制驱动名称</div>
      <div class="ctx-sep"></div>
      <div class="ctx-item danger" data-act="del-ch-one"><svg class="icon"><use href="#i-trash"/></svg>删除通道</div>
      <div class="ctx-item danger" data-act="del-chs"><svg class="icon"><use href="#i-trash"/></svg>删除该驱动下通道</div>`;
  }else if(row.classList.contains('ch')){
    html = `<div class="ctx-item" data-act="new-dev"><svg class="icon"><use href="#i-plus"/></svg>新建设备</div>
      <div class="ctx-item" data-act="cfg-ch"><svg class="icon"><use href="#i-edit"/></svg>配置通道</div>
      <div class="ctx-item" data-act="copy-devs"><svg class="icon"><use href="#i-copy"/></svg>复制设备名称</div>
      <div class="ctx-sep"></div>
      <div class="ctx-item danger" data-act="del-devs"><svg class="icon"><use href="#i-trash"/></svg>删除该通道下设备</div>
      <div class="ctx-item danger" data-act="del-ch"><svg class="icon"><use href="#i-trash"/></svg>删除通道</div>`;
  }else if(row.classList.contains('dev')){
    html = `<div class="ctx-item" data-act="new-point"><svg class="icon"><use href="#i-plus"/></svg>新建测点</div>
      <div class="ctx-item" data-act="tpl-import"><svg class="icon"><use href="#i-file"/></svg>从模板导入</div>
      <div class="ctx-item" data-act="tpl-save"><svg class="icon"><use href="#i-save"/></svg>保存为点位模板</div>
      <div class="ctx-item" data-act="copy-dev"><svg class="icon"><use href="#i-copy"/></svg>复制设备名称</div>
      <div class="ctx-sep"></div>
      <div class="ctx-item danger" data-act="del-dev"><svg class="icon"><use href="#i-trash"/></svg>删除设备</div>`;
  }
  if(!html) return;
  ctxMenu.innerHTML = html;
  ctxMenu.classList.add('open');
  const w = ctxMenu.offsetWidth, h = ctxMenu.offsetHeight;
  ctxMenu.style.left = Math.min(e.clientX, window.innerWidth - w - 8) + 'px';
  ctxMenu.style.top = Math.min(e.clientY, window.innerHeight - h - 8) + 'px';
}
$('#tree').addEventListener('contextmenu', e => {
  const row = e.target.closest('.tree-row'); if(!row) return;
  showCtxMenu(e, row);
});
document.addEventListener('click', e => { if(!ctxMenu.contains(e.target)) closeCtxMenu(); });
document.addEventListener('keydown', e => { if(e.key === 'Escape') closeCtxMenu(); });
window.addEventListener('scroll', closeCtxMenu, true);

/* 删除设备 / 通道：同步清理树节点与数据模型 */
function removeDevRows(rows){
  let dropped = 0;
  rows.forEach(r => {
    const id = r.dataset.dev;
    let sib = r.previousElementSibling;
    while(sib && !sib.classList.contains('ch')) sib = sib.previousElementSibling;
    if(sib && channelConfigs[sib.dataset.ch])
      channelConfigs[sib.dataset.ch].devices = Math.max(0, (channelConfigs[sib.dataset.ch].devices || 1) - 1);
    delete deviceMeta[id]; delete devicePoints[id];
    /* 级联：指向该设备的报警规则与上送规则一并移除，避免孤儿规则与静默改指 */
    dropped += dropAlarmRulesOfDev(id);
    if(typeof dropFwRulesOfDev === 'function') dropFwRulesOfDev(id);
    r.remove();
  });
  return dropped;
}
function afterDelete(){
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  /* 正在编辑的对象被删除：退出对象编辑态并清理绑定，否则残留的 .points.obj-editing
     会让 clearPoints 后的 initPointHome 直接 return，点位区停在空态且表单指向已删对象 */
  const pts = $('.points');
  if(pts && pts.classList.contains('obj-editing')){
    const gone = (objCtx.kind === 'link' && linkCtx && linkCtx.mode === 'existing' && linkCtx.drvId && !driverConfigs[linkCtx.drvId])
      || (curChId && curChId !== '__new__' && !channelConfigs[curChId])
      || (chCreateDrv && chCreateDrv !== '__link__' && !driverConfigs[chCreateDrv])
      || (curDrvId && !driverConfigs[curDrvId])
      || (devEditId && !deviceMeta[devEditId])
      || (devTargetCh && !channelConfigs[devTargetCh]);
    if(gone){
      if(typeof cfgExitObjectEditingState === 'function') cfgExitObjectEditingState();
      linkCtx = null; linkBusy = false;
      objCtx = {kind:'', devExplicit:false};
      objBlockSnap = {drv:'', ch:'', dev:''};
      if(typeof setCreateLinkUi === 'function') setCreateLinkUi(false);
      if(typeof showPointView === 'function') showPointView();
    }
  }
  const sel = $('#tree .tree-row.dev.sel');
  if(sel && deviceMeta[sel.dataset.dev]) renderPoints(sel.dataset.dev);
  else{
    $$('#tree .tree-row').forEach(x => x.classList.remove('sel'));
    clearPoints();
    /* 删掉的正是当前设备：自动落到下一台 / 上次设备，避免停在空态 */
    if(typeof initPointHome === 'function') initPointHome();
  }
  refreshTreeLines();
  syncStatus();
}
ctxMenu.addEventListener('click', async e => {
  const item = e.target.closest('.ctx-item'); if(!item || !ctxRow) return;
  const act = item.dataset.act, row = ctxRow;
  const chId = row.dataset.ch, devId = row.dataset.dev;
  const drvName = row.dataset.drv || row.dataset.name.replace(/^驱动\s*/, '');
  const drvLabel = (driverConfigs[drvName] && driverConfigs[drvName].name) || drvName;
  const childDevs = () => subtreeUntil(row, '.tree-row.ch, .tree-row.drv').filter(x => x.classList.contains('dev'));
  closeCtxMenu();
  switch(act){
    case 'new-ch': await openChModal(null, drvName); break;
    case 'copy-drv': copyText(drvLabel, '驱动名称'); break;
    case 'del-chs':
      if(!(await gwConfirm('确定删除「' + drvLabel + '」下的所有通道及其设备？', {title:'删除通道及设备', danger:true, okText:'删除'}))) return;
      let droppedChs = 0;
      subtreeUntil(row, '.tree-row.drv').forEach(r => {
        if(r.classList.contains('dev')){
          delete deviceMeta[r.dataset.dev]; delete devicePoints[r.dataset.dev];
          droppedChs += dropAlarmRulesOfDev(r.dataset.dev);
          if(typeof dropFwRulesOfDev === 'function') dropFwRulesOfDev(r.dataset.dev);
        }
        if(r.classList.contains('ch')) delete channelConfigs[r.dataset.ch];
        r.remove();
      });
      afterDelete();
      toast('已删除该驱动下所有通道' + alarmDropNote(droppedChs));
      break;
    case 'del-ch-one': {
      /* 驱动右键 → 删除通道：删该驱动下的单个通道（第一个）及其设备；批量删除仍用 del-chs */
      const chs = subtreeUntil(row, '.tree-row.drv').filter(x => x.classList.contains('ch'));
      if(!chs.length){ toast('该驱动下暂无通道'); break; }
      const target = chs[0];
      const cname = target.querySelector('.ch-label')?.textContent || target.dataset.name;
      if(!(await gwConfirm('确定删除通道「' + cname + '」及其下所有设备？', {title:'删除通道及设备', danger:true, okText:'删除'}))) break;
      const kids = subtreeUntil(target, '.tree-row.ch, .tree-row.drv').filter(x => x.classList.contains('dev'));
      const droppedOne = removeDevRows(kids);
      delete channelConfigs[target.dataset.ch];
      target.remove(); afterDelete(); toast('通道已删除' + alarmDropNote(droppedOne)); break;
    }
    case 'new-dev': await openDevModal(chId); break;
    case 'cfg-ch': await openChModal(row); break;
    case 'copy-devs': copyText(childDevs().map(r => deviceMeta[r.dataset.dev]?.name || r.dataset.name).join('\n'), '设备名称'); break;
    case 'del-devs':
      if(!(await gwConfirm('确定删除该通道下的所有设备？', {title:'删除设备', danger:true, okText:'删除'}))) return;
      const droppedDevs = removeDevRows(childDevs()); afterDelete();
      toast('已删除该通道下所有设备' + alarmDropNote(droppedDevs)); break;
    case 'del-ch':
      if(!(await gwConfirm('确定删除通道及其下所有设备？', {title:'删除通道及设备', danger:true, okText:'删除'}))) return;
      const droppedCh = removeDevRows(childDevs());
      delete channelConfigs[chId]; row.remove(); afterDelete(); toast('通道已删除' + alarmDropNote(droppedCh)); break;
    case 'new-point': await addPoint(devId); break;
    case 'tpl-import':
      if(typeof openTplPicker === 'function') await openTplPicker(devId);
      break;
    case 'tpl-save':
      if(typeof tplSaveFromDevice === 'function') await tplSaveFromDevice(devId);
      break;
    case 'copy-dev': copyText(deviceMeta[devId]?.name || row.dataset.name, '设备名称'); break;
    case 'del-dev':
      if(!(await gwConfirm('确定删除设备「' + (deviceMeta[devId]?.name || '') + '」？', {title:'删除设备', danger:true, okText:'删除'}))) return;
      const droppedDev = removeDevRows([row]); afterDelete();
      toast('设备已删除' + alarmDropNote(droppedDev)); break;
  }
});

/* ===== 驱动参数弹窗：双击驱动节点打开（协议级参数） ===== */
let curDrvId = null, curDrvRow = null, drvCreating = false;
function drvStats(row){
  const kids = subtreeUntil(row, '.tree-row.drv');
  return {
    chs: kids.filter(x => x.classList.contains('ch')).length,
    devs: kids.filter(x => x.classList.contains('dev')).length
  };
}
function syncDrvRow(row, cfg){
  const proto = row.dataset.drv;
  const label = cfg.name || proto || '驱动';
  /* 驱动显示名：优先写入 .drv-label 文本节点，回退到首个非空文本节点（不再用 childNodes[2] 硬索引） */
  const lbl = row.querySelector('.drv-label');
  if(lbl){ lbl.textContent = label; }
  else{
    const txt = [...row.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
    if(txt) txt.textContent = label;
    else row.insertBefore(document.createTextNode(label), row.querySelector('.dot'));
  }
  row.dataset.name = '驱动 ' + label;
  const dot = row.querySelector('.dot');
  if(dot) dot.className = cfg.enabled === '停用' ? 'dot' : 'dot ok';
}
/* 实时模式驱动表单收敛：
   - 已有驱动的名称/协议/下挂规模是拓扑派生信息，不做成灰输入框，改为只读信息条；
   - 采集周期由点位 interval 决定、驱动启停无后端字段、网口无帧间隔 → 隐藏这些不落盘字段；
   - 响应超时 / 重试次数 / 串口帧间隔映射到后端 bus.timeout_ms / retry_count / retry_delay_ms 可编辑保存。 */
function applyDrvLiveFieldGuards(){
  const live = wbIsLive();
  const existingLive = live && !drvCreating;
  const info = $('#drvLiveInfo'), grid = $('#drvInfoGrid');
  if(info) info.hidden = !existingLive;
  if(grid) grid.hidden = existingLive;
  if(existingLive && info){
    const protoText = drvNameOf(curDrvId) || ($('#drvName') && $('#drvName').value) || '—';
    const scaleText = driverScaleText(curDrvId) || '—';
    info.innerHTML = '<span>驱动类型：<b>' + escHtml(protoText) + '</b>（由协议自动派生）</span>'
      + '<span>下挂规模：<b>' + escHtml(scaleText) + '</b></span>';
  }
  const hide = (sel, h) => { const el = $(sel); if(el) el.hidden = !!h; };
  hide('#drvStateWrap', live);
  if(live && $('#drvName')){ $('#drvName').disabled = false; $('#drvName').title = drvCreating ? '新建驱动名称仅作为本地分组显示；保存通道后由后端协议派生' : ''; }
  if(live && $('#drvProto')) $('#drvProto').disabled = !drvCreating;
  if(live){
    const note = $('#drvNote');
    if(note){
      const base = note.textContent.split(' 实时模式：')[0];
      const extra = drvCreating
        ? ' 实时模式：新建驱动先作为本地分组；创建通道并保存后，将按协议派生到网关总线。超时、重试次数与重试间隔请在通道块配置。'
        : ' 实时模式：驱动名称/状态由拓扑和协议派生，不在此修改；超时、重试次数与重试间隔统一在通道块配置并写入对应总线。';
      note.textContent = base + extra;
    }
  }
}
function fillDrvFields(drvId, creating, row){
  if(creating){
    drvCreating = true; curDrvId = null; curDrvRow = null;
    $('#drvFormTitle').textContent = '新建驱动';
    $('#drvNote').textContent = '选择协议类型并填写驱动名称；名称用于左侧树与面包屑显示，创建后可在该驱动上右键新建通道。';
    setVal('#drvName', '');
    const sel = $('#drvProto');
    drvProtoOptions(sel);
    sel.value = 'Modbus RTU';
    sel.disabled = false;
    setVal('#drvEnabled', '启用');
    applyDrvLiveFieldGuards();
    const blk = $('#objDrvBlock'); if(blk) blk.hidden = false;
    return true;
  }
  const id = drvId || (row && row.dataset.drv);
  const cfg = driverConfigs[id]; if(!cfg) return false;
  const proto = cfg.proto || id;
  const a = PROTO_ADAPTER[proto] || {};
  const netOnly = a.network && !a.serial;
  const dr = row || drvRowOf(id);
  curDrvId = id; curDrvRow = dr; drvCreating = false;
  $('#drvFormTitle').textContent = '驱动参数';
  $('#drvNote').textContent = protoNote(proto, netOnly ? 'network' : 'serial')
    + ' 协议类型由拓扑决定、不可修改；驱动名称可自定义，仅影响显示。';
  setVal('#drvName', cfg.name || proto);
  drvProtoOptions($('#drvProto'));
  setVal('#drvProto', proto);
  $('#drvProto').disabled = true;
  setVal('#drvEnabled', cfg.enabled);
  applyDrvLiveFieldGuards();
  const blk = $('#objDrvBlock'); if(blk) blk.hidden = false;
  return true;
}
async function openDrvModal(row){
  if(!(await wbConfirmBeforeObjOpen('切换对象'))) return;
  const id = row.dataset.drv || row.dataset.name.replace(/^驱动\s*/, '');
  if(!driverConfigs[id]){ toast('未找到该驱动的配置'); return; }
  objCtx.devExplicit = false;
  fillDrvFields(id, false, row);
  const chRow = subtreeUntil(row, '.tree-row.drv').find(x => x.classList.contains('ch'));
  if(chRow){
    const chId = chRow.dataset.ch;
    fillChFields(chId, null, chRow);
    const devId = firstDevIdOfCh(chId);
    if(devId) fillDevFields(chId, devId); else hideBlock('objDevBlock');
  }else{
    hideBlock('objChBlock');
    hideBlock('objDevBlock');
  }
  await showUnifiedObjForm('drv');
}
function closeDrvModal(){
  curDrvId = null; curDrvRow = null; drvCreating = false;
  showPointView();
}
$('#drvCancel').addEventListener('click', closeDrvModal);
/* ===== 新建驱动：面板头部「新建驱动」按钮 =====
   与点位草稿同一语义：点击只打开弹窗填表（草稿态），点「确定」才真正建出驱动节点；
   点「取消 / ×」则丢弃，树与数据模型都不变。 */
async function openNewDrvModal(){
  if(!(await wbConfirmBeforeObjOpen('切换对象'))) return;
  objCtx.devExplicit = false;
  fillDrvFields(null, true, null);
  hideBlock('objChBlock');
  hideBlock('objDevBlock');
  await showUnifiedObjForm('drv');
  if(!$('#drvName').disabled) setTimeout(() => $('#drvName').focus(), 0);
}
/* 新驱动 ID：时间戳冲突时递增序号，保证循环必然前进（不能在循环里反复取同一个 Date.now()） */
function wbNewDriverId(){
  const base = Date.now();
  let id = 'D' + base;
  let n = 0;
  while(driverConfigs[id]) id = 'D' + (base + (++n));
  return id;
}
function createDriverFromModal(silent){
  const proto = $('#drvProto').value;
  const name = $('#drvName').value.trim() || proto;
  if(Object.values(driverConfigs).some(c => c.name === name)){
    if(!silent) toast('已存在同名驱动「' + name + '」，请换一个名称');
    return {ok:false, msg:'已存在同名驱动「' + name + '」，请换一个名称'};
  }
  const id = wbNewDriverId();

  driverConfigs[id] = {name, enabled: $('#drvEnabled').value || '启用', proto, acq: Object.assign({}, DRV_ACQ_DEFAULT)};
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  const row = document.createElement('div');
  row.className = 'tree-row drv';
  row.dataset.drv = id;
  row.innerHTML = '<svg class="icon caret"><use href="#i-chev"/></svg><svg class="icon node-ico"><use href="#i-driver"/></svg><span class="drv-label"></span><span class="tail"><span class="dot ok"></span><span class="drv-tag">驱动</span></span><button class="tree-more" type="button" title="更多操作" aria-label="更多操作">…</button>';
  $('#tree').appendChild(row);
  syncDrvRow(row, driverConfigs[id]);
  refreshTreeLines();
  drvCreating = false;
  curDrvId = id; curDrvRow = row;
  return {ok:true, msg:'驱动「' + name + '」已创建', id};
}
$('#btnNewDrv').addEventListener('click', openNewDrvModal);
function validateDrvForm(){
  const editCfg = (!drvCreating && curDrvId) ? driverConfigs[curDrvId] : null;
  if(!drvCreating && !editCfg) return '未找到该驱动的配置';
  return '';
}
function applyDrvFormSave(){
  const bad = validateDrvForm();
  if(bad) return {ok:false, msg:bad};
  if(drvCreating) return createDriverFromModal(true);
  if(!curDrvId) return {ok:false, msg:'未找到该驱动的配置'};
  const cfg = driverConfigs[curDrvId];
  cfg.enabled = $('#drvEnabled').value;
  cfg.name = $('#drvName').value.trim() || curDrvId;
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  if(curDrvRow) syncDrvRow(curDrvRow, cfg);
  updateCrumb();   /* 驱动改名后，面包屑要跟着变 */
  const name = cfg.name;
  return {ok:true, msg: wbIsLive() ? `驱动「${name}」参数已更新，正在写入网关…` : `驱动「${name}」参数已保存`};
}
$('#drvSave').addEventListener('click', () => {
  const r = applyDrvFormSave();
  if(!r.ok){ if(r.msg) toast(r.msg); return; }
  closeDrvModal();
  toast(r.msg);
});
