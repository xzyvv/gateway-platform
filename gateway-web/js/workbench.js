/* 面包屑：驱动 / 通道 / 设备改名后立即刷新，保证与左侧树里的名字一致 */
function updateCrumb(devId){
  /* 对象参数视图：面包屑跟着当前对象走，不再顶着测点表的设备路径 */
  if($('.points').classList.contains('obj-editing')){
    $('#crumb').textContent = crumbOfRow($('#tree .tree-row.sel'));
    if(typeof syncPointContext === 'function') syncPointContext();
    return;
  }
  const sel = $('#tree .tree-row.dev.sel');
  const id = devId || (sel && sel.dataset.dev);
  const meta = id && deviceMeta[id];
  if(!meta){ $('#crumb').textContent = '南向配置'; if(typeof syncPointContext === 'function') syncPointContext(); return; }
  const chName = chNameOf(meta.chId) || meta.ch;
  $('#crumb').textContent = `南向配置 / ${drvNameOf(meta.drv)} / ${chName} / ${meta.name}`;
  if(typeof syncPointContext === 'function') syncPointContext(id);
}
/* 树行 → 面包屑路径：对象参数视图下按驱动 / 通道 / 设备各自的层级拼 */
function crumbOfRow(row){
  if(row && row.classList.contains('dev')){
    const m = deviceMeta[row.dataset.dev];
    if(m) return `南向配置 / ${drvNameOf(m.drv)} / ${chNameOf(m.chId) || m.ch} / ${m.name}`;
  }
  if(row && row.classList.contains('ch')){
    const c = channelConfigs[row.dataset.ch] || {};
    return `南向配置 / ${drvNameOf(c.drv || c.proto)} / ${c.name || c.label || row.dataset.ch}`;
  }
  if(row && row.classList.contains('drv')){
    return `南向配置 / ${drvNameOf(row.dataset.drv || row.dataset.name)}`;
  }
  return '南向配置';
}
/* 记忆上次查看的设备：下次打开工作台自动回到它；没有记录则落到树里第一台设备 */
const LAST_DEV_KEY = 'gw.lastDev.v1';
function lastDevId(){
  try{ return localStorage.getItem(LAST_DEV_KEY) || ''; }catch(e){ return ''; }
}
function rememberDevSel(id){
  if(!id) return;
  try{ localStorage.setItem(LAST_DEV_KEY, id); }catch(e){}
}
/* 未选中设备：清空测点、显示引导空态，并禁用依赖设备的操作 */
function clearPoints(){
  /* 清空前丢弃未保存的新增草稿，避免草稿残留到下一个设备 */
  pendingPoint = null;
  /* 查找框随设备一起清空：没有测点时留着上个设备的关键字只会误导 */
  pointFilter = '';
  $('#pointSearch').value = '';
  $('#pointFilterCnt').classList.remove('on');
  pointSelDev = '';
  pointSelSet = new Set();
  $('#pointRows').innerHTML = '';
  $('#crumb').textContent = '南向配置';
  $('#pointCount').textContent = '—';
  $('#cfgNoticeText').textContent = '请先在左侧「驱动与设备」中选中一个设备，即可查看并配置该设备的测点信息。';
  $('.points').classList.add('no-device');
  $$('.need-dev').forEach(b => b.disabled = true);
  $('#addrRadixBox').style.display = 'none';
  closeDrawer(true);
  syncPointSelectionUI('');
  syncDevEmptyAction();
  syncStatus();
  if(typeof syncLogAuto === 'function') syncLogAuto();
}
/* 无设备空态的行动入口：通道栏收起时先展开拓扑；没有设备时先新建驱动；否则直接选第一台设备。
   同时刷新「继续上次」快捷入口与空态标题：有历史设备时一点即可回到上次看的设备 */
function syncDevEmptyAction(){
  const b = $('#devEmptyAct'); if(!b) return;
  const rb = $('#devEmptyRecent');
  if(rb){
    const saved = lastDevId();
    const row = saved ? $$('#tree .tree-row.dev').find(x => x.dataset.dev === saved) : null;
    rb.hidden = !row;
    if(row){
      rb.textContent = '继续上次：' + ((deviceMeta[saved] || {}).name || saved);
      rb.title = '回到上次查看的设备并打开它的测点表';
    }
  }
  const noDrv = !Object.keys(driverConfigs).length;
  const ttl = $('#devEmptyTitle'), hint = $('#devEmptyHint');
  if(ttl) ttl.textContent = noDrv ? '还没有采集链路' : '尚未选择设备';
  if(hint) hint.textContent = noDrv
    ? '一次新建驱动 + 通道 + 设备，配好后继续添加测点即可开始调试'
    : '按下面三步开始，或直接从左侧「驱动与设备」点一台设备';
  if(!$('.points').classList.contains('no-device')){ b.style.display = 'none'; return; }
  if(wbLayout && wbLayout.chHidden){
    b.textContent = '展开驱动与设备';
    b.dataset.act = 'show-ch';
    b.title = '展开左侧「驱动与设备」栏，选择一个设备';
    b.style.display = '';
    return;
  }
  if(!Object.keys(deviceMeta).length){
    b.textContent = '新建采集链路';
    b.dataset.act = 'new-link';
    b.title = '一次创建驱动、通道和设备，再继续新增测点';
    b.style.display = '';
    return;
  }
  b.textContent = '选择第一个设备';
  b.dataset.act = 'pick-dev';
  b.title = '选中拓扑中的第一台设备并打开点位表';
  b.style.display = '';
}
/* 展开某设备上方已折叠的驱动 / 通道，让它在拓扑里可见 */
function expandTreeTo(devRow){
  if(!devRow) return;
  let sib = devRow.previousElementSibling, chRow = null, drvRow = null;
  while(sib){
    if(!chRow && sib.classList.contains('ch')) chRow = sib;
    if(sib.classList.contains('drv')){ drvRow = sib; break; }
    sib = sib.previousElementSibling;
  }
  [drvRow, chRow].forEach(r => {
    if(r && r.classList.contains('collapsed')){
      const c = r.querySelector('.caret');
      if(c){
        /* .caret 是 SVGElement：部分浏览器 SVGElement 没有 .click()，统一派发冒泡点击事件 */
        if(typeof c.click === 'function') c.click();
        else c.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      }
    }
  });
}
/* 左栏标题计数：在线采集中设备数 / 设备总数（与树内圆点同口径，让标题自己说明规模） */
function syncTreeCnt(){
  const el = $('#treeCnt'); if(!el) return;
  const ids = Object.keys(deviceMeta);
  if(!ids.length){ el.textContent = '无设备'; el.title = '还没有配置任何设备'; return; }
  const online = ids.filter(id => {
    const m = deviceMeta[id];
    return runtime.conn && runtime.collect && m.enabled !== '停用' && m.offline !== true;
  }).length;
  el.textContent = `在线 ${online}/${ids.length}`;
  el.title = `在线采集中 ${online} 台 / 共 ${ids.length} 台设备`;
}
function revealFirstDevice(){
  const rows = $$('#tree .tree-row.dev');
  if(!rows.length) return null;
  const devRow = rows.find(r => r.offsetParent !== null) || rows[0];
  expandTreeTo(devRow);
  return devRow;
}
/* 首屏默认选中：优先恢复上次查看的设备，没有记录就选树里第一台设备，打开就能看到测点表；
   完全没有设备时保持空态，由三步引导说明怎么开始 */
function initPointHome(){
  if(!$('#tree') || $('.points').classList.contains('obj-editing')) return;
  if($('#tree .tree-row.dev.sel')) return;
  const devRows = $$('#tree .tree-row.dev');
  const saved = lastDevId();
  const row = (saved && devRows.find(x => x.dataset.dev === saved)) || devRows[0];
  if(!row) return;
  expandTreeTo(row);
  row.click();
}
$('#devEmptyAct').addEventListener('click', () => {
  const act = $('#devEmptyAct').dataset.act || '';
  if(act === 'show-ch'){ setPanel('ch', false); syncDevEmptyAction(); return; }
  if(act === 'new-link'){ openNewLinkModal(); return; }
  if(act === 'new-drv'){ $('#btnNewDrv').click(); return; }
  if(act === 'pick-dev'){
    const row = revealFirstDevice();
    if(row){ row.click(); return; }
    toast('当前没有设备，可先新建驱动');
  }
});
/* 「继续上次」：回到记忆里的设备；设备已被删除时退回常规入口 */
const devEmptyRecentBtn = $('#devEmptyRecent');
if(devEmptyRecentBtn) devEmptyRecentBtn.addEventListener('click', () => {
  const saved = lastDevId();
  const row = $$('#tree .tree-row.dev').find(x => x.dataset.dev === saved);
  if(!row){ syncDevEmptyAction(); return; }
  expandTreeTo(row);
  row.click();
});
/* 表格排序：只调整 DOM 顺序、不改数据模型。data-i 始终是 devicePoints 的原下标，
   因此选中、保存、删除、实时刷新与地址进制切换都不受影响；非法地址（—）永远排在最后。
   可排序列：名称 / 数值 / 质量戳 / 单位 / 数据类型 / 寄存器类型 / 地址 / DI / 描述 / 倍率 / 权限。
   枚举配置列的「表头」同时是就地菜单入口（order-ux.js），故这些列只在单元格排序之外不抢表头点击；
   这里仅对「纯数据列」挂 data-sort，避免与就地菜单争抢同一次点击。 */
let pointSort = {key:'', dir:1};
/* 列 → 排序取值器。数值类按数值比（— / 非数字排最后），文本类用 localeCompare（中文拼音序） */
const SORT_LABEL = {name:'名称', val:'数值', q:'质量戳', unit:'单位', type:'数据类型', reg:'寄存器类型',
  addr:'寄存器地址', di:'数据标识', desc:'描述', scale:'有效倍率', perm:'读写权限', en:'启用状态',
  reportPolicy:'上报策略'};
const SORT_NUMERIC = {addr:1, val:1, scale:1};
function sortValueOf(pt, key, devId){
  if(!pt) return null;
  if(key === 'addr') return addrNum(pt.addr);                       /* 非法地址（—）→ null，排最后 */
  if(key === 'val'){
    /* 与用户所见一致：BAD 质量戳显示「—」、未采到值、非数字，都排最后 */
    const q = String(pt.q || '').toUpperCase(), s = String(pt.val || ''), n = parseFloat(s);
    return (q === 'BAD' || s === '—' || !isFinite(n)) ? null : n;
  }
  if(key === 'scale') return effScale(devId, pt);                    /* 有效倍率：设备变比 × 偏移 */
  if(key === 'en') return pt.en === false ? 0 : 1;
  if(key === 'q')  return ({GOOD:0, UNCERTAIN:1, BAD:2})[String(pt.q || '').toUpperCase()] ?? 99;
  if(key === 'reportPolicy') return typeof reportPolicyLabel === 'function' ? reportPolicyLabel(pt) : '';
  const v = pt[key];
  return (v === undefined || v === null || v === '' || v === '—') ? null : String(v);
}
function applyPointSort(){
  const rows = $$('#pointRows tr[data-dev]');
  if(rows.length < 2 || !pointSort.key) return;
  const val = r => {
    const pt = devicePoints[r.dataset.dev] && devicePoints[r.dataset.dev][+r.dataset.i];
    return sortValueOf(pt, pointSort.key, r.dataset.dev);
  };
  const numeric = !!SORT_NUMERIC[pointSort.key];
  rows.sort((a, b) => {
    const va = val(a), vb = val(b);
    if(va === null || vb === null){
      if(va === null && vb === null) return +a.dataset.i - +b.dataset.i;
      return va === null ? 1 : -1;
    }
    const d = numeric ? (va - vb) : String(va).localeCompare(String(vb), 'zh');
    return d !== 0 ? d * pointSort.dir : (+a.dataset.i - +b.dataset.i);
  });
  const tbody = $('#pointRows');
  rows.forEach(r => tbody.appendChild(r));
  /* 「没有匹配的测点 / 状态筛选无结果」提示行始终留在末尾，排序不要把它顶到数据行前面 */
  const tip = $('#pointFilterEmpty');
  if(tip) tbody.appendChild(tip);
}
function paintSortMarks(){
  $$('#pointHead th[data-sort]').forEach(th => {
    const m = th.querySelector('.sort-mark');
    if(m) m.textContent = th.dataset.sort === pointSort.key ? (pointSort.dir > 0 ? '▲' : '▼') : '';
  });
}
$('#pointHead').addEventListener('click', e => {
  if(e.target.closest('.radix-tag')) return;      /* 点 HEX / DEC 角标不触发排序 */
  if(e.target.closest('.ord-caret')) return;      /* 点就地菜单小箭头不触发排序（order-ux.js） */
  const th = e.target.closest('th[data-sort]'); if(!th) return;
  if(th.dataset.ord !== undefined) return;        /* 枚举配置列表头是就地菜单入口，不排序 */
  const key = th.dataset.sort;
  if(pointSort.key === key) pointSort.dir = -pointSort.dir;
  else { pointSort.key = key; pointSort.dir = 1; }
  paintSortMarks();
  applyPointSort();
  toast('已按' + (SORT_LABEL[key] || key) + (pointSort.dir > 0 ? '升序' : '降序'));
});
/* 测点查找 + 状态筛选：只切行级显隐，不重建表格 —— 选中行、抽屉草稿、排序结果都不会被打断。
   两个维度叠加生效：关键字命中 且 状态匹配 才显示。 */
let pointFilter = '';
let pointStatus = 'all';   /* all / on / off / virt */
function pointStatusMatch(p){
  if(!p) return true;
  if(pointStatus === 'on')  return p.en !== false;
  if(pointStatus === 'off') return p.en === false;
  if(pointStatus === 'virt') return !!p.virt;
  return true;
}
let pointFilterActive = false;
function applyPointFilter(){
  const tbody = $('#pointRows'), cnt = $('#pointFilterCnt');
  if(!tbody) return;
  const q = pointFilter.trim().toLowerCase();
  const filtering = !!q || pointStatus !== 'all';
  const rows = $$('#pointRows tr[data-dev]');
  /* 无筛选且上次也无筛选：所有行本就可见，跳过逐行 hay 拼接与样式写入（千点表刷新/保存时的常见路径） */
  if(!filtering && !pointFilterActive){
    if(cnt) cnt.classList.remove('on');
    const tip0 = $('#pointFilterEmpty'); if(tip0) tip0.remove();
    return;
  }
  let hit = 0;
  rows.forEach(tr => {
    const p = (devicePoints[tr.dataset.dev] || [])[+tr.dataset.i];
    if(!filtering || !p){ tr.style.display = ''; hit++; return; }
    const hay = [p.name, p.pid, p.desc, p.unit, typeof reportPolicyLabel === 'function' ? reportPolicyLabel(p) : ''].join(' ').toLowerCase();
    const on = pointStatusMatch(p) && (!q || hay.indexOf(q) >= 0);
    tr.style.display = on ? '' : 'none';
    if(on) hit++;
  });
  if(cnt){
    cnt.classList.toggle('on', filtering);
    if(filtering) cnt.textContent = `${hit} / ${rows.length}`;
  }
  /* 全部被过滤掉时给一行提示；区分「状态筛选导致」与「关键字导致」，避免误导成没数据 */
  let tip = $('#pointFilterEmpty');
  if(filtering && rows.length && !hit){
    const qOnly = !!q, stOnly = pointStatus !== 'all';
    const title = qOnly && stOnly ? '没有同时满足查找与状态的测点'
      : stOnly ? ('没有「' + ({on:'启用', off:'停用', virt:'虚拟'}[pointStatus] || pointStatus) + '」状态的测点')
      : '没有匹配的测点';
    const sub = '清空筛选显示全部 ' + rows.length + ' 个测点';
    if(!tip){
      const cols = $$('#pointHead th').length || 1;
      tbody.insertAdjacentHTML('beforeend', `<tr id="pointFilterEmpty"><td colspan="${cols}" class="points-empty"><p>${title}</p><span>${sub}</span></td></tr>`);
    }else{
      const pEl = tip.querySelector('p'); if(pEl) pEl.textContent = title;
      const sEl = tip.querySelector('span'); if(sEl) sEl.textContent = sub;
    }
  }else if(tip) tip.remove();
  pointFilterActive = filtering;
  /* 被过滤掉的漫游行不能再当 Tab 站点：焦点锚点回到选中行（或首个可见行） */
  roveTabIndex(rows, $('#pointRows tr.sel'));
  if(typeof syncDrawerNav === 'function') syncDrawerNav();
}
/* 状态筛选段选：与关键字叠加；切换设备时保留筛选偏好 */
function syncStatusSwitch(){
  $$('#pointStatusSwitch button').forEach(b => b.classList.toggle('on', b.dataset.st === pointStatus));
}
$$('#pointStatusSwitch button').forEach(b => b.addEventListener('click', () => {
  pointStatus = b.dataset.st;
  syncStatusSwitch();
  applyPointFilter();
  toast('已按「' + b.textContent + '」筛选测点' + (pointFilter.trim() ? '（与查找叠加）' : ''));
}));
/* 冻结列偏移：列宽随协议 / 窗口宽度变化，实测表头前三列宽度后写进 --fz* 变量；
   签名未变时直接跳过，避免每次保存单行都强制一次布局测量 */
let freezeSig = '';
function applyFreezeOffsets(){
  const wrap = $('.table-wrap'), head = $('#pointHead');
  if(!wrap || !head) return;
  const sig = `${curProto}|${wrap.clientWidth}|${head.children.length}`;
  if(sig === freezeSig) return;
  freezeSig = sig;
  let left = 0;
  $$('#pointHead th').slice(0, 3).forEach((th, i) => {
    wrap.style.setProperty('--fz' + i, left + 'px');
    left += th.getBoundingClientRect().width;
  });
}
let pointSearchTimer = 0;
$('#pointSearch').addEventListener('input', e => {
  pointFilter = e.target.value;
  clearTimeout(pointSearchTimer);
  pointSearchTimer = setTimeout(() => {
    pointSearchTimer = 0;
    applyPointFilter();
  }, 120);
});
/* Esc 清空查找：不必手动删字符回到全量 */
$('#pointSearch').addEventListener('keydown', e => {
  if(e.key !== 'Escape' || !e.target.value) return;
  e.target.value = ''; pointFilter = ''; applyPointFilter();
});
/* 窗口宽度变化会重新分配列宽（表格 100% 拉伸），冻结偏移跟着重算 */
window.addEventListener('resize', applyFreezeOffsets);
/* 漫游 tabindex：一组行里只留一个 Tab 站点，其余用方向键移动。
   几百行全设 tabIndex=0 时，键盘用户要按几百次 Tab 才能越过表格 */
function roveTabIndex(rows, prefer){
  const visible = rows.filter(r => r.style.display !== 'none');
  const cur = (prefer && visible.indexOf(prefer) >= 0)
    ? prefer
    : (visible.find(r => r.tabIndex === 0) || visible[0]);
  rows.forEach(r => { r.tabIndex = -1; });
  if(cur) cur.tabIndex = 0;
}
/* 方向键在可见行之间移动焦点，与漫游 tabindex 配套 */
function moveRowFocus(rows, cur, delta){
  const visible = rows.filter(r => r.style.display !== 'none');
  const at = visible.indexOf(cur);
  const next = visible[Math.min(visible.length - 1, Math.max(0, (at < 0 ? 0 : at) + delta))];
  if(!next) return;
  rows.forEach(r => { r.tabIndex = -1; });
  next.tabIndex = 0;
  next.focus();
}
/* 点位多选：按对象引用记录，排序 / 过滤后仍指向同一测点；换设备或点表被整体替换时自动失效。
   只影响批量删除 / 导出 / 批量设置的范围，不改变当前行（tr.sel）与抽屉的单点上下文。 */
let pointSelDev = '';
let pointSelSet = new Set();
function pointSelectionFor(devId){
  if(pointSelDev !== devId){ pointSelDev = devId; pointSelSet = new Set(); }
  return pointSelSet;
}
function pointSelectedObjects(devId){
  if(pointSelDev !== devId) return [];
  const list = devicePoints[devId] || [];
  Array.from(pointSelSet).forEach(p => { if(list.indexOf(p) < 0) pointSelSet.delete(p); });
  return list.filter(p => pointSelSet.has(p));
}
function pointIsSelected(devId, p){
  return pointSelDev === devId && pointSelSet.has(p);
}
function pointSelectionSize(devId){
  return pointSelectedObjects(devId).length;
}
function pointBatchTargets(devId){
  const sel = pointSelectedObjects(devId);
  return sel.length ? sel : (devicePoints[devId] || []);
}
function clearPointSelection(devId){
  if(devId && pointSelDev && pointSelDev !== devId) return;
  pointSelSet.clear();
  $$('#pointRows .pt-check').forEach(cb => { cb.checked = false; });
  syncPointSelectionUI(devId || pointSelDev);
}
function syncPointSelectionUI(devId){
  const id = devId || pointSelDev;
  const n = id ? pointSelectionSize(id) : 0;
  const info = $('#pcSelInfo'), cnt = $('#pcSelCount');
  if(info) info.hidden = !n;
  if(cnt) cnt.textContent = `已选 ${n} 个`;
  const del = $('#delPointBtn'), exp = $('#btnBatchExport');
  if(del) del.title = n ? `删除勾选的 ${n} 个测点` : '删除当前选中的测点';
  if(exp) exp.title = n ? `把勾选的 ${n} 个测点导出为 CSV` : '把当前设备的测点表导出为 CSV';
}
/* 单行 HTML：整表渲染与「保存单个测点后只重绘这一行」共用，避免两处拼串口径漂移 */
function pointRowHtml(devId, p, i, cols){
  const pick = `<input type="checkbox" class="pt-check"${pointIsSelected(devId, p) ? ' checked' : ''} title="勾选后参与批量删除 / 导出 / 设置" aria-label="选择该测点">`;
  const tds = cols.map(c => {
    if(c.en) return `<td><span class="tag ${p.en===false?'en-off':'en-on'}">${p.en===false?'停用':'启用'}</span></td>`;
    if(c.val) return `<td class="val-cell">${valCellInner(p)}</td>`;
    if(c.q) return `<td class="q-cell">${qCellInner(p)}</td>`;
    if(c.perm) return `<td>${tagP(p.perm)}</td>`;
    if(c.k === 'reportPolicy'){
      const label = (typeof reportPolicyLabel === 'function') ? reportPolicyLabel(p) : '—';
      const tip = (typeof reportPolicyTitle === 'function') ? reportPolicyTitle(p) : label;
      const cls = 'tag';
      return `<td title="${escHtml(tip)}"><span class="${cls}">${escHtml(label)}</span></td>`;
    }
    /* 虚拟点位：名称前加标签，描述列展示公式（虚拟点没有寄存器地址，公式就是它的「地址」） */
    if(p.virt && c.k === 'name'){
      const pidTag = `<span class="pid-tag" title="测点 ID（上送报文里的 pointId）">${escHtml(p.pid || '—')}</span>`;
      return `<td class="editable" title="${escHtml((p.pid ? p.pid + ' · ' : '') + p.name)}">${pick}${pidTag}<span class="tag rw">虚拟</span>${escHtml(p.name)}</td>`;
    }
    if(!p.virt && c.k === 'name'){
      const pidTag = `<span class="pid-tag" title="测点 ID（上送报文里的 pointId）">${escHtml(p.pid || '—')}</span>`;
      const roTag = p._backendExpanded ? '<span class="tag" title="由设备模板展开，实时模式下只读；请到「点位模板」页修改">模板</span>' : '';
      return `<td class="editable" title="${escHtml((p.pid ? p.pid + ' · ' : '') + p.name)}">${pick}${pidTag}${roTag}${escHtml(p.name)}</td>`;
    }
    if(p.virt && c.k === 'desc') return `<td class="editable" title="${escHtml((p.desc ? p.desc + ' · ' : '') + '公式 ' + p.expr)}">${escHtml('公式 ' + p.expr)}</td>`;
    /* 倍率列显示有效倍率（变比 × 偏移），偏移本身只读，改值请进点位属性 */
    if(c.k === 'scale'){
      const eff = fmtScale(effScale(devId, p));
      const off = p.scale || '1';
      /* 非电表整台设备不乘变比，提示要说清原因（此时按单位推断的类别不适用） */
      const tip = !isElecMeter(devId)
        ? ` title="有效倍率 ${eff} = 偏移 ${off}（设备计量类型「${meterTypeOf(devId)}」不乘变比）；偏移在点位属性里改"`
        : ratioCatOf(p)
          ? ` title="有效倍率 ${eff} = ${ratioNote(devId, p)} × 偏移 ${off}；偏移在点位属性里改"`
          : ` title="有效倍率 ${eff}（该参数不乘变比）= 偏移 ${off}；偏移在点位属性里改"`;
      return `<td${tip}>${escHtml(eff)}</td>`;
    }
    const txt = (curProto === 'modbus' && c.k === 'addr') ? showAddr(p.addr) : p[c.k];
    /* 名称 / 描述列宽固定，长文本会被截断：补 title 便于悬停看全（不新增列宽） */
    const tip = (c.k === 'name' || c.k === 'desc') ? ` title="${escHtml(txt ?? '')}"` : '';
    return `<td${c.ed?' class="editable"':''}${tip}>${escHtml(txt)}</td>`;
  }).join('');
  return `<tr class="${[i===0?'sel':'', p.en===false?'off':''].filter(Boolean).join(' ')}" data-name="${escHtml(p.name)}" data-dev="${escHtml(devId)}" data-i="${i}">${tds}</tr>`;
}
/* 点位计数：整表渲染与单行更新共用，保存启停状态后不会停留在旧数字 */
function updatePointCount(devId){
  const list = devicePoints[devId] || [];
  $('#pointCount').textContent = `共 ${list.length} 个点位 · ${list.filter(p=>p.en!==false).length} 个已启用`;
  if(typeof syncPointContext === 'function') syncPointContext(devId);
}
/* 当前设备上下文条：点位栏被缩到很窄或通道栏收起时，仍能看清“在配哪台设备” */
function pointContextStatus(m){
  if(m && (m.offline === true || m.enabled === '停用')) return {cls:'dot', text:'离线 / 停用'};
  if(!runtime || !runtime.conn) return {cls:'dot', text:'未连接'};
  return runtime.collect ? {cls:'dot ok', text:'在线采集中'} : {cls:'dot warn', text:'已连接 · 调试停止'};
}
function syncPointContext(devId){
  const box = $('#pointContext');
  if(!box) return;
  const sel = $('#tree .tree-row.dev.sel');
  const id = devId || (sel && sel.dataset.dev);
  const m = id && deviceMeta[id];
  if(!m || $('.points').classList.contains('obj-editing')){ box.hidden = true; return; }
  const pts = devicePoints[id] || [];
  const st = pointContextStatus(m);
  box.hidden = false;
  const setText = (sel, text, title) => {
    const el = $(sel);
    if(!el) return;
    el.textContent = text;
    if(title !== undefined) el.title = title;
  };
  setText('#pcDevName', m.name || '—', m.name || '');
  setText('#pcDevProto', m.drv || m.protoName || m.proto || '—', m.drv || m.protoName || '');
  setText('#pcDevChannel', (typeof chNameOf === 'function' && chNameOf(m.chId)) || m.ch || '—');
  setText('#pcDevStatus', st.text);
  const dot = $('#pcDevDot'); if(dot) dot.className = st.cls;
  setText('#pcDevCount', `${pts.length} 个点位 · ${pts.filter(p => p.en !== false).length} 个启用`);
  syncPointSelectionUI(id);
}
/* 配置说明条：按协议与虚拟点位情况生成对应口径，不再对所有协议写死同一句 */
const NOTICE_BY_PROTO = {
  modbus: '寄存器地址默认十六进制，可在「地址进制」切换 HEX/DEC；字节序 / 字序按设备说明书填写。',
  cjt188: 'CJ/T 188 以「数据标识 (DI)」定位测点，无寄存器地址。',
  dlt645: 'DL/T 645 以「数据标识 (DI)」定位测点，无寄存器地址。',
  iec101: 'IEC 101 以十进制信息对象地址 (IOA) 和协议原生数据类型定义测点。',
  iec104: 'IEC 104 以十进制信息对象地址 (IOA) 和协议原生数据类型定义测点。',
  bacnet: 'BACnet/IP 以「对象类型:实例号」（如 analog-input:1）定义测点。',
  s7comm: '西门子 S7 以 PLC 地址（如 DB1.DBD0 / MW10 / I0.0）定义测点。',
  mc: '三菱 MC 以软元件地址（如 D100 / M10 / ZR1000）和数值类型定义测点。',
  opcua: 'OPC UA 以 Node ID（如 ns=2;s=Temperature）定义测点；认证/安全策略暂在配置文件中维护。'
};
function updatePointNotice(devId, cols){
  const list = devicePoints[devId] || [];
  const cfgNames = cols.filter(c => !c.val && !c.q).map(c => c.th).join('、');
  const hasVirt = list.some(p => p.virt);
  const proto = (deviceMeta[devId] || {}).proto || curProto;
  const notice = $('#cfgNoticeText');
  notice.textContent = '“数值”“质量戳”为运行读数，不可配置；其余列均可配置，“有效倍率” = 设备变比 × 偏移（偏移在点位属性里改，变比由设备计量类型决定）。'
    + (NOTICE_BY_PROTO[proto] || '')
    + (hasVirt ? ' 虚拟点位由「源寄存器 + 公式」计算，公式显示在描述列。' : '');
  notice.title = '可配置列：' + cfgNames + (hasVirt ? '（虚拟点位没有寄存器地址）' : '');
}
/* 单个测点保存 / 新增后只重绘对应行：整表重建会连带推倒搜索过滤、排序与其它行的状态 */
function refreshPointRow(devId, i){
  const list = devicePoints[devId] || [], p = list[i], cols = visiblePointCols(curProto);
  const tbody = $('#pointRows');
  if(!p || !cols || !tbody || tbody.querySelector('.points-empty')) return false;
  /* 当前表格显示的必须是同一台设备，否则局部替换会把 B 设备的行写进 A 设备表格；
     直接返回 false 由调用方回退整表 renderPoints(devId)。 */
  const firstRow = tbody.querySelector('tr[data-dev]');
  if(firstRow && firstRow.dataset.dev !== devId) return false;
  const html = pointRowHtml(devId, p, i, cols);
  const old = tbody.querySelector(`tr[data-dev="${devId}"][data-i="${i}"]`);
  if(old){
    const wasSel = old.classList.contains('sel');
    const tmp = document.createElement('tbody');
    tmp.innerHTML = html;
    const neo = tmp.firstElementChild;
    old.replaceWith(neo);
    if(!wasSel) neo.classList.remove('sel');
    neo.tabIndex = wasSel ? 0 : -1;
  }else if(tbody.querySelectorAll(`tr[data-dev="${devId}"]`).length === list.length - 1){
    tbody.insertAdjacentHTML('beforeend', html);   /* 新增测点：原本没有这一行，补在末尾 */
    const added = tbody.lastElementChild; if(added) added.tabIndex = -1;
  }else return false;
  updatePointCount(devId);
  updatePointNotice(devId, cols);
  applyPointFilter();                     /* 关键字过滤的显隐与计数跟着新内容走 */
  if(pointSort.key) applyPointSort();     /* 名称 / 地址改了就重排到新位置 */
  applyFreezeOffsets();
  return true;
}
function renderPoints(devId){
  const list = devicePoints[devId] || [], meta = deviceMeta[devId];
  if(!meta){ clearPoints(); return; }
  /* 重绘点表会从模型行重新填充抽屉，离开新增草稿上下文时清掉 pendingPoint，
     避免后续保存把当前显示测点提交到旧设备 */
  if(typeof pendingPoint !== 'undefined' && pendingPoint) pendingPoint = null;
  pointSelectionFor(devId);
  pointSelectedObjects(devId);
  /* 重建前记住当前选中的测点：保存通道 / 设备参数、导入配置后回到原行，而不是跳回第一条 */
  const prevRow = $('#pointRows tr.sel');
  const keepDev = prevRow && prevRow.dataset.dev === devId ? devId : '';
  const keepI = keepDev ? prevRow.dataset.i : '';
  curProto = meta.proto;
  $('.points').classList.remove('no-device');
  $$('.need-dev').forEach(b => b.disabled = false);
  const cols = visiblePointCols(curProto);
  /* 协议 code 异常（如导入文件被手改成未知值）时安全退出，不让表格渲染抛错 */
  if(!cols){ clearPoints(); return; }
  /* 排序只对当前协议真实存在的列有效：切到没有该列的协议（如 Modbus → DL/T 645）时重置，
     否则表头没有 ▲▼、排序静默失效，看起来像点了没反应 */
  if(pointSort.key && !cols.some(c => c.k === pointSort.key)) pointSort = {key:'', dir:1};
  updateCrumb(devId);
  updatePointCount(devId);
  $('#drawerSub').textContent = `${meta.name} / 可配置参数`;
  /* 表头按协议生成。数据列可点击排序；枚举配置列（en/type/byte/word/scale/perm）是就地菜单入口，
     由 order-ux.js 打 data-ord 并接管点击，这里先挂 data-sort，点击时按 data-ord 让位。 */
  const MENU_COLS = {en:1, type:1, byte:1, word:1, scale:1, perm:1};
  $('#pointHead').innerHTML = cols.map(c => {
    const sortable = !!SORT_LABEL[c.k] && !MENU_COLS[c.k];
    const cls = [c.val ? 'col-val' : (c.q ? 'col-q' : ''), sortable ? 'sortable' : ''].filter(Boolean).join(' ');
    const mark = sortable ? '<span class="sort-mark"></span>' : '';
    const radix = (curProto === 'modbus' && c.k === 'addr') ? `<small class="radix-tag" id="addrRadixTag">${addrRadix.toUpperCase()}</small>` : '';
    return `<th data-w="${c.w}px"${cls ? ` class="${cls}"` : ''}${sortable ? ` data-sort="${c.k}"` : ''}>${c.th}${mark}${radix}</th>`;
  }).join('');
  gwHydrateStyles($('#pointHead'));
  paintSortMarks();
  /* 数据行按协议生成，data-dev 记录所属设备供取值 */
  $('#pointRows').innerHTML = list.map((p,i) => pointRowHtml(devId, p, i, cols)).join('');
  /* 设备没有测点：给出表内空态与下一步入口，避免只剩一行表头 */
  if(!list.length){
    $('#pointRows').innerHTML = `<tr><td colspan="${cols.length}" class="points-empty">
      <p>该设备还没有测点</p>
      <span>用上方「新增点位」手动添加，或用「点表导入」导入 CSV 点表</span></td></tr>`;
  }
  /* 点位行可聚焦：整表只留一个 Tab 站点，其余用 ↑ / ↓ 移动（见 roveTabIndex） */
  roveTabIndex($$('#pointRows tr[data-dev]'), $('#pointRows tr.sel'));
  /* 属性抽屉按协议切换字段组 */
  applyProtoFields(curProto);
  /* 配置说明：只留口径说明，可配置列的清单放 title —— 长清单塞进提示条会折成残行 */
  updatePointNotice(devId, cols);
  /* 按当前排序偏好重排（默认保持模型顺序），再选中原选中行（原行已不存在时回落到首行） */
  applyPointSort();
  applyPointFilter();     /* 重渲染后沿用查找关键字：显隐与「X / N」计数不能丢 */
  applyFreezeOffsets();   /* 行内容定下后再量列宽，冻结列偏移才准 */
  if(list.length){
    const same = keepI !== '' ? $(`#pointRows tr[data-dev="${keepDev}"][data-i="${keepI}"]`) : null;
    selectPoint(same || $('#pointRows tr'));
  }
  else if(typeof closeDrawer === 'function') closeDrawer(true);
  /* 保留用户上次的抽屉开关状态：双击行 / 点「属性」打开后，切换设备或保存不再被强制收起 */
  applyAddrRadix();
  syncStatus();
}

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
function switchObjChannel(newId){
  if(linkCtx || !channelConfigs[newId] || newId === curChId) return;
  if(objPanelHasDirty() && !confirm('当前对象参数有未保存的修改，切换通道后本次编辑会丢失，确定继续？')){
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
function switchObjDevice(newId){
  if(linkCtx || !deviceMeta[newId] || newId === devEditId) return;
  if(objPanelHasDirty() && !confirm('当前对象参数有未保存的修改，切换设备后本次编辑会丢失，确定继续？')){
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
    form.classList.toggle('adv-open', false);
  }
  const bar = $('#objCreateBar'); if(bar) bar.hidden = !on;
  const adv = $('#objAdvToggle'); if(adv){ adv.setAttribute('aria-expanded', 'false'); adv.textContent = '高级参数'; }
  const protoFld = $('#drvProtoFld'); if(protoFld) protoFld.hidden = !!on;
  const save = $('#objSave'); if(save) save.textContent = on ? '创建并保存' : '保存并应用';
  const ttl = $('#objFormTitle'); if(ttl) ttl.textContent = on ? '新建采集链路' : '对象参数';
  const tag = $('#objKindTag'); if(tag) tag.textContent = on ? '新建' : (objCtx.kind ? (({drv:'驱动', ch:'通道', dev:'设备'})[objCtx.kind] || '对象') : '对象');
}
function showUnifiedObjForm(kind){
  objCtx.kind = kind;
  const ok = showObjForm('unified');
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
function showObjForm(kind){
  /* 这里会强制收起抽屉并替换对象表单，未保存编辑之后无处恢复：所有直接入口统一拦一道 */
  if(typeof wbConfirmDiscardObj === 'function' && !wbConfirmDiscardObj('切换对象')) return false;
  if(typeof confirmDiscardDrawer === 'function' && !confirmDiscardDrawer('切换到对象参数')) return false;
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
  hide('#mFlowFld', live);       /* 流控 / 冗余字段后端无对应配置 */
  hide('#mRedundantSec', true);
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
function wbConfirmBeforeObjOpen(action){
  if(typeof wbConfirmDiscardObj === 'function' && !wbConfirmDiscardObj(action || '切换对象')) return false;
  if(typeof confirmDiscardDrawer === 'function' && !confirmDiscardDrawer('切换到对象参数')) return false;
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
    setVal('#mStop', '1'); setVal('#mParity', '无(None)'); setVal('#mFlow', '无');
    setVal('#mIp', `192.168.1.${n}`); setVal('#mPortNo', a.defaultPort || '502');
    setVal('#chTimeout', a.defaultTimeoutMs || DRV_ACQ_DEFAULT.timeout);
    setVal('#chRetry', DRV_ACQ_DEFAULT.retry); setVal('#chGap', DRV_ACQ_DEFAULT.gap);
    setVal('#mEndpoint', a.endpointMode === 'endpoint' ? (a.defaultEndpoint || `opc.tcp://127.0.0.1:${a.defaultPort || '4840'}`) : '');
    setVal('#mRack', '0'); setVal('#mSlot', '2'); setVal('#mAsduLen', ''); setVal('#mChVariant', '');
    setVal('#mRedIp', '127.0.0.1'); setVal('#mRedPort', '502');
    $('#mSerialSec').style.display = net ? 'none' : '';
    $('#mNetSec').style.display = net ? '' : 'none';
    $('#mRedundantSec').style.display = net ? '' : 'none';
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
    setVal('#mRedIp', c.network.redIp); setVal('#mRedPort', c.network.redPort);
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
    setVal('#mStop', c.serial.stop); setVal('#mParity', c.serial.parity); setVal('#mFlow', c.serial.flow);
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
  $('#mRedundantSec').style.display = net ? '' : 'none';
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
function openChModal(row, createDrv){
  if(!wbConfirmBeforeObjOpen('切换对象')) return;
  objCtx.devExplicit = false;
  if(createDrv){
    fillChFields('__new__', createDrv, null);
    const dr = drvRowOf(createDrv);
    if(dr) fillDrvFields(createDrv, false, dr); else hideBlock('objDrvBlock');
    hideBlock('objDevBlock');
    showUnifiedObjForm('ch');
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
  showUnifiedObjForm('ch');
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
    c.network.redIp = $('#mRedIp').value; c.network.redPort = $('#mRedPort').value;
    if(a.backend === 's7comm'){ c.network.rack = $('#mRack').value.trim() || '0'; c.network.slot = $('#mSlot').value.trim() || '2'; }
    if(a.backend === 'iec104') c.asduLen = $('#mAsduLen').value;
    if(a.backend === 'mc') c.variant = $('#mChVariant').value;
  }else{
    c.serial.port = $('#mPort').value; c.serial.baud = $('#mBaud').value;
    c.serial.data = $('#mData').value; c.serial.stop = $('#mStop').value;
    c.serial.parity = $('#mParity').value; c.serial.flow = $('#mFlow').value;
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
function selectTreeNode(r){
  if(!r) return false;
  const prev = $('#tree .tree-row.sel');
  /* 对象参数表单未保存时，切换节点/重开表单前统一确认 */
  if(typeof wbConfirmDiscardObj === 'function' && !wbConfirmDiscardObj('切换节点')) return false;
  /* 即将重绘/切换点位表都会重建并覆盖抽屉表单：即使点击已选中节点也要先确认未保存编辑 */
  if(typeof confirmDiscardDrawer === 'function'
    && !confirmDiscardDrawer(r !== prev ? '切换节点' : '重新加载点位表')) return false;
  if(r !== prev && typeof closeDrawer === 'function') closeDrawer(true);
  $$('#tree .tree-row').forEach(x => x.classList.remove('sel'));
  r.classList.add('sel');
  if(r !== prev && typeof resetLogAutoPause === 'function') resetLogAutoPause();
  if(r.classList.contains('dev')) rememberDevSel(r.dataset.dev);
  return true;
}
function openTreeNodeForm(r){
  if(!r) return;
  if(r.classList.contains('dev')){
    const meta = deviceMeta[r.dataset.dev];
    if(meta) setChMode(meta.chMode, meta.protoName || meta.drv);
    openDevModal(null, r.dataset.dev);   /* 就地显示设备参数 */
  }else if(r.classList.contains('ch')){
    applyChForm(r.dataset.ch);
    openChModal(r);                      /* 就地显示串口 / 网口参数 */
  }else if(r.classList.contains('drv')){
    openDrvModal(r);                     /* 就地显示驱动参数 */
  }
}
$('#tree').addEventListener('click', e => {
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
  if(!r || !selectTreeNode(r)) return;
  if(r.classList.contains('dev')){
    const meta = deviceMeta[r.dataset.dev];
    if(meta) setChMode(meta.chMode, meta.protoName || meta.drv);
  }
  /* 单击只回填测点表；对象参数表单由双击进入 */
  showPointView();
});
$('#tree').addEventListener('dblclick', e => {
  if(e.target.closest('.caret') || e.target.closest('.tree-more')) return;
  const r = e.target.closest('.tree-row');
  if(!r || !selectTreeNode(r)) return;
  openTreeNodeForm(r);
});
const pcObjBtn = $('#pcObjBtn');
if(pcObjBtn) pcObjBtn.addEventListener('click', () => {
  const row = $('#tree .tree-row.dev.sel');
  if(!row || !deviceMeta[row.dataset.dev]){ toast('请先选择一个设备'); return; }
  openTreeNodeForm(row);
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
  menu.addEventListener('click', e => {
    const item = e.target.closest('[data-tnew]'); if(!item) return;
    setOpen(false);
    const selDrv = $('#tree .tree-row.drv.sel');
    const selCh = $('#tree .tree-row.ch.sel');
    const selDev = $('#tree .tree-row.dev.sel');
    const drvId = selDrv ? selDrv.dataset.drv : '';
    const devId = selDev ? selDev.dataset.dev : '';
    const chId = selCh ? selCh.dataset.ch : (devId && deviceMeta[devId] ? deviceMeta[devId].chId : '');
    if(item.dataset.tnew === 'link'){
      openNewLinkModal({drvId: drvId || ''});
      return;
    }
    if(item.dataset.tnew === 'ch'){
      /* 选中驱动时归属该驱动；选中通道/设备时按拓扑归属；仅无选中时回落第一个驱动 */
      const drvKey = drvId
        || (chId && typeof chOwnerId === 'function' ? chOwnerId(chId) : '')
        || Object.keys(driverConfigs)[0] || '';
      if(!drvKey){ toast('暂无驱动，请先新建驱动'); return; }
      openChModal(null, drvKey);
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
      openDevModal(cid);
    }else if(item.dataset.tnew === 'pt'){
      if(!devId || !deviceMeta[devId]){ toast('请先在左侧选中一个设备'); return; }
      addPoint(devId);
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
ctxMenu.addEventListener('click', e => {
  const item = e.target.closest('.ctx-item'); if(!item || !ctxRow) return;
  const act = item.dataset.act, row = ctxRow;
  const chId = row.dataset.ch, devId = row.dataset.dev;
  const drvName = row.dataset.drv || row.dataset.name.replace(/^驱动\s*/, '');
  const drvLabel = (driverConfigs[drvName] && driverConfigs[drvName].name) || drvName;
  const childDevs = () => subtreeUntil(row, '.tree-row.ch, .tree-row.drv').filter(x => x.classList.contains('dev'));
  closeCtxMenu();
  switch(act){
    case 'new-ch': openChModal(null, drvName); break;
    case 'copy-drv': copyText(drvLabel, '驱动名称'); break;
    case 'del-chs':
      if(!confirm('确定删除「' + drvLabel + '」下的所有通道及其设备？')) return;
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
      if(!confirm('确定删除通道「' + cname + '」及其下所有设备？')) break;
      const kids = subtreeUntil(target, '.tree-row.ch, .tree-row.drv').filter(x => x.classList.contains('dev'));
      const droppedOne = removeDevRows(kids);
      delete channelConfigs[target.dataset.ch];
      target.remove(); afterDelete(); toast('通道已删除' + alarmDropNote(droppedOne)); break;
    }
    case 'new-dev': openDevModal(chId); break;
    case 'cfg-ch': openChModal(row); break;
    case 'copy-devs': copyText(childDevs().map(r => deviceMeta[r.dataset.dev]?.name || r.dataset.name).join('\n'), '设备名称'); break;
    case 'del-devs':
      if(!confirm('确定删除该通道下的所有设备？')) return;
      const droppedDevs = removeDevRows(childDevs()); afterDelete();
      toast('已删除该通道下所有设备' + alarmDropNote(droppedDevs)); break;
    case 'del-ch':
      if(!confirm('确定删除通道及其下所有设备？')) return;
      const droppedCh = removeDevRows(childDevs());
      delete channelConfigs[chId]; row.remove(); afterDelete(); toast('通道已删除' + alarmDropNote(droppedCh)); break;
    case 'new-point': addPoint(devId); break;
    case 'tpl-import':
      if(typeof openTplPicker === 'function') openTplPicker(devId);
      break;
    case 'tpl-save':
      if(typeof tplSaveFromDevice === 'function') tplSaveFromDevice(devId);
      break;
    case 'copy-dev': copyText(deviceMeta[devId]?.name || row.dataset.name, '设备名称'); break;
    case 'del-dev':
      if(!confirm('确定删除设备「' + (deviceMeta[devId]?.name || '') + '」？')) return;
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
function openDrvModal(row){
  if(!wbConfirmBeforeObjOpen('切换对象')) return;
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
  showUnifiedObjForm('drv');
}
function closeDrvModal(){
  curDrvId = null; curDrvRow = null; drvCreating = false;
  showPointView();
}
$('#drvCancel').addEventListener('click', closeDrvModal);
/* ===== 新建驱动：面板头部「新建驱动」按钮 =====
   与点位草稿同一语义：点击只打开弹窗填表（草稿态），点「确定」才真正建出驱动节点；
   点「取消 / ×」则丢弃，树与数据模型都不变。 */
function openNewDrvModal(){
  if(!wbConfirmBeforeObjOpen('切换对象')) return;
  objCtx.devExplicit = false;
  fillDrvFields(null, true, null);
  hideBlock('objChBlock');
  hideBlock('objDevBlock');
  showUnifiedObjForm('drv');
  if(!$('#drvName').disabled) setTimeout(() => $('#drvName').focus(), 0);
}
function createDriverFromModal(silent){
  const proto = $('#drvProto').value;
  const name = $('#drvName').value.trim() || proto;
  if(Object.values(driverConfigs).some(c => c.name === name)){
    if(!silent) toast('已存在同名驱动「' + name + '」，请换一个名称');
    return {ok:false, msg:'已存在同名驱动「' + name + '」，请换一个名称'};
  }
  let id = 'D' + Date.now();
  while(driverConfigs[id]) id = 'D' + (Date.now() + Object.keys(driverConfigs).length);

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
  setVal('#mParity', '无(None)'); setVal('#mFlow', '无');
  setVal('#mIp', '127.0.0.1'); setVal('#mPortNo', a.defaultPort || '502');
  setVal('#chTimeout', a.defaultTimeoutMs || DRV_ACQ_DEFAULT.timeout);
  setVal('#chRetry', DRV_ACQ_DEFAULT.retry); setVal('#chGap', DRV_ACQ_DEFAULT.gap);
  setVal('#mEndpoint', a.endpointMode === 'endpoint' ? (a.defaultEndpoint || `opc.tcp://127.0.0.1:${a.defaultPort || '4840'}`) : '');
  setVal('#mRack', '0'); setVal('#mSlot', '2'); setVal('#mAsduLen', ''); setVal('#mChVariant', '');
  setVal('#mRedIp', '127.0.0.1'); setVal('#mRedPort', '502');
  $('#mSerialSec').style.display = net ? 'none' : '';
  $('#mNetSec').style.display = net ? '' : 'none';
  $('#mRedundantSec').style.display = net ? '' : 'none';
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
const objAdvBtn = $('#objAdvToggle');
if(objAdvBtn) objAdvBtn.addEventListener('click', () => {
  const form = $('#objForm'); if(!form) return;
  const open = form.classList.toggle('adv-open');
  objAdvBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  objAdvBtn.textContent = open ? '收起高级参数' : '高级参数';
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
