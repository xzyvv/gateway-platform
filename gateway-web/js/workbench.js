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
