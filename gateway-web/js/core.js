const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
/* HTML 转义：所有进入 innerHTML 的动态值（点位名 / 设备名 / 通道名等用户输入）都必须经过它 */
const escHtml = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
/* CSV 单元格转义（与后端 CSV 导出同口径）：引号翻倍，并对可能被 Excel 当公式执行的
   文本前置单引号，覆盖前导空白 / Tab / CR / LF 绕过；纯数字（含负数）保持原样。 */
const CSV_PLAIN_NUM_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
function csvSafeCell(v){
  let s = String(v == null ? '' : v);
  const formulaLike = /^[=+\-@]/.test(s) || /^[=+\-@]/.test(s.replace(/^\s+/, '')) || /^[\t\r\n]/.test(s);
  if(formulaLike && !CSV_PLAIN_NUM_RE.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
/* 站内确认/输入弹窗：替代浏览器原生 confirm / prompt，样式与页面弹窗一致，支持危险操作标红 */
let gwDlgMask = null;
let gwDlgResolve = null;
let gwDlgPrompt = false;
let gwDlgReturn = null;
function gwDlgEnsure(){
  if(gwDlgMask) return gwDlgMask;
  const mask = document.createElement('div');
  mask.className = 'modal-mask gw-confirm-mask';
  mask.id = 'gwConfirmMask';
  mask.setAttribute('aria-hidden', 'true');
  mask.innerHTML = '<div class="modal gw-confirm" role="dialog" aria-modal="true" aria-labelledby="gwConfirmTitle">'
    + '<div class="modal-head"><h2 id="gwConfirmTitle">确认操作</h2></div>'
    + '<div class="modal-body"><p class="gw-confirm-msg" id="gwConfirmMsg"></p>'
    + '<label class="gw-confirm-input-wrap" id="gwConfirmInputWrap" hidden><span id="gwConfirmInputLabel"></span>'
    + '<input id="gwConfirmInput" type="text" autocomplete="off"></label></div>'
    + '<div class="modal-foot"><button type="button" class="btn gw-confirm-cancel" id="gwConfirmCancel">取消</button>'
    + '<button type="button" class="btn pri gw-confirm-ok" id="gwConfirmOk">确定</button></div>'
    + '</div>';
  document.body.appendChild(mask);
  mask.addEventListener('mousedown', e => { if(e.target === mask) gwDlgFinish(false); });
  mask.querySelector('#gwConfirmCancel').addEventListener('click', () => gwDlgFinish(false));
  mask.querySelector('#gwConfirmOk').addEventListener('click', () => gwDlgFinish(true));
  mask.addEventListener('keydown', e => {
    if(e.key === 'Escape'){ e.preventDefault(); gwDlgFinish(false); }
    else if(e.key === 'Enter' && e.target && e.target.id !== 'gwConfirmCancel'){ e.preventDefault(); gwDlgFinish(true); }
  });
  gwDlgMask = mask;
  return mask;
}
function gwDlgFinish(ok){
  const mask = gwDlgMask;
  if(!mask || !gwDlgResolve) return;
  const resolve = gwDlgResolve;
  const input = mask.querySelector('#gwConfirmInput');
  gwDlgResolve = null;
  const val = ok ? (gwDlgPrompt ? input.value : true) : (gwDlgPrompt ? null : false);
  mask.classList.remove('open');
  mask.setAttribute('aria-hidden', 'true');
  const back = gwDlgReturn;
  gwDlgReturn = null;
  if(back && document.body.contains(back) && typeof back.focus === 'function'){
    try{ back.focus({preventScroll:true}); }catch(e){}
  }
  resolve(val);
}
function gwDlgOpen(opts){
  const mask = gwDlgEnsure();
  if(gwDlgResolve){
    const prev = gwDlgResolve;
    gwDlgResolve = null;
    prev(gwDlgPrompt ? null : false);
  }
  gwDlgPrompt = !!opts.prompt;
  const title = mask.querySelector('#gwConfirmTitle');
  const msg = mask.querySelector('#gwConfirmMsg');
  const inputWrap = mask.querySelector('#gwConfirmInputWrap');
  const input = mask.querySelector('#gwConfirmInput');
  const okBtn = mask.querySelector('#gwConfirmOk');
  const cancelBtn = mask.querySelector('#gwConfirmCancel');
  title.textContent = opts.title || (gwDlgPrompt ? '请输入' : '确认操作');
  msg.textContent = opts.message || '';
  msg.hidden = !opts.message;
  inputWrap.hidden = !gwDlgPrompt;
  if(gwDlgPrompt){
    mask.querySelector('#gwConfirmInputLabel').textContent = opts.inputLabel || '';
    input.value = opts.defaultValue == null ? '' : String(opts.defaultValue);
    input.placeholder = opts.placeholder || '';
  }else{
    input.value = '';
  }
  okBtn.textContent = opts.okText || '确定';
  cancelBtn.textContent = opts.cancelText || '取消';
  okBtn.classList.toggle('gw-danger', !!opts.danger);
  okBtn.classList.toggle('pri', !opts.danger);
  if(!mask.classList.contains('open')){
    const active = document.activeElement;
    gwDlgReturn = active && active !== document.body ? active : null;
    mask.classList.add('open');
    mask.setAttribute('aria-hidden', 'false');
  }
  setTimeout(() => {
    if(gwDlgPrompt){ input.focus(); input.select(); }
    else okBtn.focus();
  }, 0);
  return new Promise(resolve => { gwDlgResolve = resolve; });
}
window.gwConfirm = function(message, opts){
  return gwDlgOpen(Object.assign({ message: message }, opts || {}));
};
window.gwPrompt = function(message, defaultValue, opts){
  return gwDlgOpen(Object.assign({ message: message, prompt: true, defaultValue: defaultValue }, opts || {}));
};
/* 提示条排队：连续操作时后一条不再顶掉前一条，队列最多 3 条，相邻重复自动去重 */
const toastQueue = [];
let toastBusy = false;
function toast(msg){
  if(msg === undefined || msg === null || msg === '') return;
  msg = String(msg);
  if(msg === toastQueue[toastQueue.length - 1]) return;
  if(toastQueue.length >= 3) toastQueue.shift();
  toastQueue.push(msg);
  if(!toastBusy) nextToast();
}
function nextToast(){
  const t = $('#toast');
  const msg = toastQueue.shift();
  if(msg === undefined){ toastBusy = false; return; }
  toastBusy = true;
  t.textContent = msg;
  t.classList.add('show');
  /* 时长随文案长度伸缩：短提示保持轻快，长错误（地址重复等）留足阅读时间，上限 5 秒 */
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(nextToast, 180);   /* 等淡出结束再显示下一条 */
  }, Math.min(5000, 1800 + msg.length * 40));
}
document.addEventListener('click', e => {
  const b = e.target.closest('[data-toast]');
  if(b) toast(b.dataset.toast);
});

/* CSP 兼容的动态样式水合：CSP 禁止内联 style 属性（style-src-attr 'none'），
   模板改用 data-w="50%" / data-bg="#2563EB" 标记，由本函数通过 CSSOM 赋属性
   （CSSOM 属性赋值不受 style-src-attr 限制）。data-dn 在初始化前由 CSS 隐藏，
   这里转为内联 display:none 后移除属性，后续既有 .style.display 切换逻辑保持不变。 */
function gwHydrateStyles(root){
  const scope = root || document;
  if(!scope || !scope.querySelectorAll) return;
  scope.querySelectorAll('[data-w]').forEach(el => { el.style.width = el.dataset.w; el.removeAttribute('data-w'); });
  scope.querySelectorAll('[data-bg]').forEach(el => { el.style.background = el.dataset.bg; el.removeAttribute('data-bg'); });
  scope.querySelectorAll('[data-dn]').forEach(el => { el.style.display = 'none'; el.removeAttribute('data-dn'); });
}
(function initCspStyleHydration(){
  const run = () => gwHydrateStyles(document);
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, {once:true});
  else run();
})();

/* 弹窗内回车 = 点「确定」：输入框里敲回车直接提交，不必移鼠标。
   textarea / 按钮上的回车保留原生行为，避免抢掉换行或按钮激活。 */
function bindEnterSubmit(rootId, saveId){
  const root = $('#' + rootId); if(!root) return;
  root.addEventListener('keydown', e => {
    if(e.key !== 'Enter' || e.isComposing) return;
    /* 按钮 / 下拉 / 多行文本保留原生键盘行为，避免误触发保存 */
    if(['TEXTAREA', 'BUTTON', 'SELECT'].indexOf(e.target.tagName) >= 0) return;
    e.preventDefault();
    const btn = $('#' + saveId);
    if(btn && !btn.disabled) btn.click();
  });
}
/* 弹窗焦点陷阱：Tab / Shift+Tab 只在弹窗内部循环，不会跑到背后的页面 */
function trapModalFocus(mask){
  mask.addEventListener('keydown', e => {
    if(e.key !== 'Tab') return;
    const items = [...mask.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter(el => el.offsetParent !== null);   /* 跳过被隐藏的控件 */
    if(!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if(e.shiftKey && document.activeElement === first){ e.preventDefault(); last.focus(); }
    else if(!e.shiftKey && document.activeElement === last){ e.preventDefault(); first.focus(); }
  });
}
$$('.modal-mask').forEach(trapModalFocus);
/* 弹窗关闭后把焦点还给触发元素，键盘用户不必重新 Tab 一圈 */
let modalFocusFrom = null;
function rememberModalFocus(){ modalFocusFrom = document.activeElement; }
function restoreModalFocus(){
  const el = modalFocusFrom; modalFocusFrom = null;
  if(el && document.contains(el) && typeof el.focus === 'function') el.focus();
}
/* 页面路由：工作台 + 7 张独立功能页
   —— 功能页各自独立设计，不复用工作台的拓扑树、点位表、消息日志、工具栏、右键菜单与弹窗 */
const app = $('.app');
const PAGE_INFO = {
  workbench:{title:'南向配置', icon:'i-activity', desc:'驱动、通道、设备与测点配置工作台。'},
  overview: {title:'概览',     icon:'i-grid',      desc:'网关运行状态、通道在线率、采集点数与告警统计的总览页面。'},
  template: {title:'点位模板', icon:'i-file',      desc:'品牌型号寄存器映射模板的维护页面，供南向配置按模板批量铺点。'},
  forward:  {title:'北向配置', icon:'i-terminal',  desc:'数据上送目标的通道参数与上送规则配置页面。'},
  alarm:    {title:'报警配置', icon:'i-bell',       desc:'按测点配置越限与状态报警规则，决定告警级别与触发动作。'},
  history:  {title:'历史数据', icon:'i-history',    desc:'按测点查询历史采样值、统计极值并导出数据。'},
  toolbox:  {title:'工具箱',   icon:'i-toolbox',   desc:'设备探测、报文调试、抓包等运维辅助工具集合。'},
  system:   {title:'系统配置', icon:'i-settings',  desc:'用户权限、设备网络、时间与日志等系统级参数配置。'}
};
/* 当前功能页 key：'workbench' 表示工作台，其余为 PAGE_INFO 中的键 */
let curPage = 'workbench';
/* 只认 PAGE_INFO 自有键：防止 ?page=constructor / toString 之类原型链属性被当成合法页面导致整页空白 */
function isKnownPage(k){
  return typeof k === 'string' && Object.prototype.hasOwnProperty.call(PAGE_INFO, k);
}
/* 路由注册表：渲染与离开钩子集中登记，switchPage 只做导航编排，新增页面不再堆 if 链 */
const PAGE_RENDERERS = {
  workbench: null,
  overview: () => { if(typeof renderOverview === 'function') renderOverview(); },
  template: () => { if(typeof renderTemplates === 'function') renderTemplates(); },
  forward: () => { if(typeof renderForward === 'function') renderForward(); },
  alarm: () => { if(typeof renderAlarm === 'function') renderAlarm(); },
  history: () => { if(typeof renderHistory === 'function') renderHistory(); },
  toolbox: () => { if(typeof renderToolbox === 'function') renderToolbox(); },
  system: () => { if(typeof renderSystem === 'function') renderSystem(); }
};
const PAGE_LEAVE_HOOKS = {
  /* 离开工作台前：对象参数表单与点位抽屉有未保存修改先确认，取消则中止本次切页 */
  workbench: async () => {
    if(typeof wbConfirmDiscardObj === 'function' && !(await wbConfirmDiscardObj('切换页面'))) return false;
    if(typeof confirmDiscardDrawer === 'function' && !(await confirmDiscardDrawer('切换页面'))) return false;
    return true;
  },
  /* 离开北向配置页前：目标表单 / 规则抽屉 / 规则草稿有未保存修改先确认 */
  forward: async () => {
    if(typeof fwLeaveGuard === 'function' && !(await fwLeaveGuard())) return false;
    if(typeof fwLeaveCleanup === 'function') fwLeaveCleanup();
    /* 清掉「从报警跳转而来」的临时上下文，避免下次回来看到过期来源 */
    if(typeof fwClearAlarmCtx === 'function') fwClearAlarmCtx(false);
    return true;
  },
  /* 离开报警配置页前：当前规则有未保存修改先确认 */
  alarm: async () => {
    if(typeof alarmLeaveGuard === 'function' && !(await alarmLeaveGuard())) return false;
    return true;
  },
  /* 离开系统配置页前把当前分组的输入收进草稿，否则未保存的编辑会丢 */
  system: () => {
    if(typeof sysWriteForm === 'function') sysWriteForm();
    return true;
  },
  /* 离开点位模板页前：模板信息有未保存修改时先确认 */
  template: async () => {
    if(typeof tplLeaveGuard === 'function' && !(await tplLeaveGuard())) return false;
    return true;
  },
  toolbox: () => {
    if(typeof tbCapture === 'function') tbCapture();
    if(typeof tbStopLivePolling === 'function') tbStopLivePolling();
    return true;
  }
};
/* 历史页专属 URL 参数：离开历史页时统一由路由层清理，避免各模块各写一套 */
const GW_HISTORY_ROUTE_PARAMS = ['drv', 'ch', 'dev', 'pt', 'range', 'from', 'to', 'hours', 'step', 'filter', 'sort'];
function gwRoutePageFromUrl(){
  try{
    const qs = new URLSearchParams(location.search);
    const p = qs.get('page') || '';
    return isKnownPage(p) ? p : 'workbench';
  }catch(e){ return 'workbench'; }
}
function gwRouteClearHistoryParams(qs){
  if(!qs) return;
  GW_HISTORY_ROUTE_PARAMS.forEach(k => qs.delete(k));
}
/* 统一 URL 同步：工作台不保留 page 参数，其余页面写入 page=key；保留 api 等其它参数。
   正常导航 pushState 形成历史记录，启动 / 后退 / 同页重绘 replaceState 避免污染后退栈。 */
function gwSyncRouteUrl(page, opts){
  try{
    const u = new URL(location.href);
    const qs = u.searchParams;
    if(isKnownPage(page) && page !== 'workbench') qs.set('page', page);
    else qs.delete('page');
    if(opts && opts.clearHistory) gwRouteClearHistoryParams(qs);
    const next = u.pathname + u.search + u.hash;
    if(location.href === u.href) return;
    if(!window.history || typeof window.history.replaceState !== 'function') return;
    const state = { gwPage: isKnownPage(page) ? page : 'workbench' };
    if(opts && (opts.replace || opts.fromPop)) window.history.replaceState(state, '', next);
    else if(typeof window.history.pushState === 'function') window.history.pushState(state, '', next);
    else window.history.replaceState(state, '', next);
  }catch(e){}
}
function gwRenderCurrentPage(){
  try{
    const render = PAGE_RENDERERS[curPage];
    if(typeof render === 'function') render();
  }catch(err){
    try{ console.error('页面渲染失败：' + curPage, err); }catch(_e){}
    if(typeof toast === 'function') toast('页面渲染异常：' + ((err && err.message) || '未知错误'));
  }
}
/* 导航互斥锁：离开确认是异步的，快速连点侧栏时只允许一次切页，避免旧确认/旧渲染覆盖新页面 */
let gwNavBusy = false;
let gwNavSeq = 0;
let gwPendingPopPage = '';
async function switchPage(key, opts){
  const options = opts || {};
  if(gwNavBusy) return false;
  gwNavBusy = true;
  const seq = ++gwNavSeq;
  try{
    const fromPage = curPage;
    const work = key === 'workbench' || !isKnownPage(key);
    const nextPage = work ? 'workbench' : key;
    if(nextPage !== fromPage){
      const leave = Object.prototype.hasOwnProperty.call(PAGE_LEAVE_HOOKS, fromPage) ? PAGE_LEAVE_HOOKS[fromPage] : null;
      if(typeof leave === 'function'){
        const ok = await leave(nextPage);
        if(!ok || seq !== gwNavSeq) return false;
      }
    }
    curPage = nextPage;
    const leavingHistory = fromPage === 'history' && nextPage !== 'history';
    const replaceUrl = !!options.replace || !!options.fromPop || nextPage === fromPage;
    gwSyncRouteUrl(nextPage, { replace: replaceUrl, clearHistory: leavingHistory });
    if(leavingHistory && typeof hsLeaveHistoryRoute === 'function') hsLeaveHistoryRoute();
    app.classList.toggle('page-other', !work);
    app.setAttribute('data-fp', curPage);
    $$('.menu-rail .rail-item').forEach(x => {
      const on = x.dataset.page === curPage;
      x.classList.toggle('on', on);
      x.setAttribute('aria-current', on ? 'page' : 'false');
    });
    if(!work){
      /* 离开工作台时收起浮层，避免弹窗遮罩 / 抽屉 / 右键菜单悬浮在功能页上 */
      if(typeof closeChModal === 'function') closeChModal();
      if(typeof closeDevModal === 'function') closeDevModal();
      if(typeof closeDrvModal === 'function') closeDrvModal();
      if(typeof closeCtxMenu === 'function') closeCtxMenu();
      if(typeof closeDrawer === 'function') closeDrawer(true);
    }
    /* 功能页首次进入时渲染对应内容：渲染异常不能变成未捕获异常把整页卡死，给出提示并保留切换能力 */
    gwRenderCurrentPage();
    return true;
  } finally {
    if(seq === gwNavSeq){
      gwNavBusy = false;
      /* 离开确认期间用户按了浏览器后退：等当前导航结束再处理，避免地址栏与页面脱节 */
      if(gwPendingPopPage){
        const pending = gwPendingPopPage;
        gwPendingPopPage = '';
        if(pending !== curPage) setTimeout(() => gwApplyPopPage(pending), 0);
      }
    }
  }
}
/* 侧栏：由 PAGE_INFO 统一补齐可访问性与提示；事件委托绑定一次，支持 Enter / Space */
const gwRail = $('.menu-rail');
if(gwRail){
  $$('.menu-rail .rail-item').forEach(item => {
    const key = item.dataset.page;
    const info = isKnownPage(key) ? PAGE_INFO[key] : null;
    if(!info){ item.hidden = true; return; }
    item.setAttribute('role', 'button');
    item.setAttribute('tabindex', '0');
    item.title = info.title + (info.desc ? '：' + info.desc : '');
    item.setAttribute('aria-label', info.title);
  });
  gwRail.addEventListener('click', e => {
    const i = e.target.closest('.rail-item');
    if(!i || !gwRail.contains(i)) return;
    if(!isKnownPage(i.dataset.page) || i.dataset.page === curPage) return;
    Promise.resolve(switchPage(i.dataset.page)).catch(err => {
      try{ console.error('切换页面失败', err); }catch(_e){}
      if(typeof toast === 'function') toast('切换页面失败：' + ((err && err.message) || '未知错误'));
    });
  });
  gwRail.addEventListener('keydown', e => {
    if(e.key !== 'Enter' && e.key !== ' ') return;
    const i = e.target.closest('.rail-item');
    if(!i) return;
    e.preventDefault();
    i.click();
  });
}
/* 浏览器前进 / 后退：按地址栏 page 参数恢复页面；离开确认取消时把地址栏还原到当前页 */
function gwApplyPopPage(page){
  Promise.resolve(switchPage(page, { fromPop:true })).then(ok => {
    if(ok === false && !gwNavBusy) gwSyncRouteUrl(curPage, { replace:true, clearHistory: curPage !== 'history' });
  }).catch(err => {
    try{ console.error('浏览器后退切换页面失败', err); }catch(_e){}
    gwSyncRouteUrl(curPage, { replace:true, clearHistory: curPage !== 'history' });
  });
}
window.addEventListener('popstate', () => {
  const page = gwRoutePageFromUrl();
  if(page === curPage) return;
  if(gwNavBusy){ gwPendingPopPage = page; return; }
  gwApplyPopPage(page);
});
/* 未保存修改原因清单：统一供自定义离开/刷新确认使用。
   注意：浏览器不允许在真正的页面卸载阶段展示自定义 DOM，所以不再注册原生
   beforeunload 确认框；改为在页面内切换、退出登录和刷新快捷键（F5 / Ctrl+R）
   时弹出站内自定义确认，避免浏览器原生提示无法说明具体丢什么修改。 */
function gwLeaveDirtyReasons(){
  const reasons = [];
  if(curPage === 'forward'){
    if(typeof fwFormDirty === 'function' && fwFormDirty()) reasons.push('北向目标表单有未保存的修改');
    if(typeof fwRuleFormDirty === 'function' && fwRuleFormDirty()) reasons.push('上送规则表单有未保存的修改');
  }
  if(curPage === 'alarm' && typeof alarmDirty === 'function' && alarmDirty()){
    reasons.push('报警规则有未保存的修改');
  }
  if(curPage === 'template'){
    if(typeof tplPendingDetails === 'function'){
      tplPendingDetails().forEach(x => { if(x) reasons.push(x); });
    }else if(typeof tplHasPendingChanges === 'function' && tplHasPendingChanges()){
      reasons.push('模板有未保存的修改');
    }
  }
  /* 系统配置草稿跨页保留；即使用户已切到别的功能页，刷新 / 退出仍会丢，所以不限当前页 */
  if(typeof sysDirty === 'function' && sysDirty()) reasons.push('系统配置有未保存的修改');
  if(typeof drawerDirty === 'function' && drawerDirty()) reasons.push('点位属性有未保存的修改');
  if(typeof wbObjDirty === 'function' && wbObjDirty()) reasons.push('对象参数有未保存的修改');
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.hasPendingPush === true){
    reasons.push('配置正在推送保存');
  }
  return [...new Set(reasons)];
}
async function gwConfirmPageLeave(action, opts){
  const reasons = gwLeaveDirtyReasons();
  if(!reasons.length) return true;
  const o = opts || {};
  return await gwConfirm('当前页面有未保存的修改：' + reasons.join('；') + '。' + (action || '离开页面')
    + '后这些修改会丢失，确定继续吗？', {
      title:'未保存的修改',
      okText:o.okText || '仍然继续',
      cancelText:o.cancelText || '留在页面',
      danger:true
    });
}
window.gwLeaveDirtyReasons = gwLeaveDirtyReasons;
window.gwConfirmPageLeave = gwConfirmPageLeave;
/* F5 / Ctrl+R / Cmd+R 刷新前先走站内确认；没有未保存修改时保持浏览器原生刷新行为。
   Ctrl+Shift+R 强制刷新同样纳入，避免误触丢失编辑。 */
let gwReloadPromptOpen = false;
window.addEventListener('keydown', async e => {
  const key = String(e.key || '').toLowerCase();
  const isRefresh = e.key === 'F5' || ((e.ctrlKey || e.metaKey) && !e.altKey && key === 'r');
  if(!isRefresh || e.isComposing) return;
  if(gwReloadPromptOpen){ e.preventDefault(); return; }
  if(!gwLeaveDirtyReasons().length) return;
  e.preventDefault();
  gwReloadPromptOpen = true;
  try{
    const ok = await gwConfirmPageLeave('刷新页面', {okText:'仍然刷新', cancelText:'留在页面'});
    if(ok) location.reload();
  }finally{
    gwReloadPromptOpen = false;
  }
}, true);

/* 菜单栏 / 通道配置栏 / 消息日志栏 显示 / 隐藏：
   入口收进面板自身（头部折叠键）、分隔条双击、快捷键，顶栏只留业务动作 */
const PANELS = {
  rail: {cls:'rail-hidden', name:'菜单栏', fold:'railFold', restore:'railRestore', hotkey:'Ctrl+B'},
  ch:   {cls:'ch-hidden',   name:'通道配置栏', fold:'chFold',   restore:'chRestore',   hotkey:'Ctrl+Shift+B'},
  log:  {cls:'log-hidden',  name:'消息日志栏', fold:'logFold',  restore:'logRestore',  hotkey:'Ctrl+`'}
};
/* 工作台面板布局：宽度 / 高度 / 折叠状态 / 表格最大化状态统一持久化。
   首次窄屏进入默认收起日志栏，把高度让给点位表；用户手动展开后会记住。 */
const WB_LAYOUT_KEY = 'gw.wbLayoutV1';
const WB_LAYOUT_DEFAULT = {chW:306, logH:210, railHidden:false, chHidden:false, logHidden:false, tableMax:false};
let wbLayout = Object.assign({}, WB_LAYOUT_DEFAULT);
(function loadWbLayout(){
  let saved = null;
  try{ saved = JSON.parse(localStorage.getItem(WB_LAYOUT_KEY) || 'null'); }catch(e){}
  if(saved && typeof saved === 'object'){
    const num = (v, min, max, def) => {
      const n = Number(v);
      return isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : def;
    };
    wbLayout.chW = num(saved.chW, 220, 480, WB_LAYOUT_DEFAULT.chW);
    wbLayout.logH = num(saved.logH, 110, 460, WB_LAYOUT_DEFAULT.logH);
    wbLayout.railHidden = !!saved.railHidden;
    wbLayout.chHidden = !!saved.chHidden;
    wbLayout.logHidden = !!saved.logHidden;
    wbLayout.tableMax = !!saved.tableMax;
  }else if(window.innerWidth <= 1180){
    wbLayout.logHidden = true;
  }
})();
function saveWbLayout(patch){
  if(patch) Object.assign(wbLayout, patch);
  try{ localStorage.setItem(WB_LAYOUT_KEY, JSON.stringify(wbLayout)); }catch(e){}
}
function applyWbLayout(){
  app.style.setProperty('--ch-w-user', wbLayout.chW + 'px');
  app.style.setProperty('--log-h-user', wbLayout.logH + 'px');
  ['rail','ch','log'].forEach(k => app.classList.toggle(PANELS[k].cls, !!wbLayout[k + 'Hidden']));
  app.classList.toggle('table-max', !!wbLayout.tableMax);
  const btn = $('#btnTableMax');
  if(btn){
    btn.setAttribute('aria-pressed', wbLayout.tableMax ? 'true' : 'false');
    btn.title = wbLayout.tableMax ? '还原表格（Esc 亦可）' : '最大化表格（再点还原，Esc 亦可）';
    const lbl = btn.querySelector('span');
    if(lbl) lbl.textContent = wbLayout.tableMax ? '还原表格' : '最大化表格';
  }
}
function resetWorkbenchLayout(){
  Object.assign(wbLayout, WB_LAYOUT_DEFAULT);
  app.classList.remove('table-max');
  ['rail','ch','log'].forEach(k => app.classList.remove(PANELS[k].cls));
  app.style.setProperty('--ch-w-user', wbLayout.chW + 'px');
  app.style.setProperty('--log-h-user', wbLayout.logH + 'px');
  const btn = $('#btnTableMax');
  if(btn){
    btn.setAttribute('aria-pressed', 'false');
    btn.title = '最大化表格（Esc 亦可）';
    const lbl = btn.querySelector('span');
    if(lbl) lbl.textContent = '最大化表格';
  }
  saveWbLayout();
  if(typeof syncLogAuto === 'function') syncLogAuto();
  toast('已恢复默认布局');
}
applyWbLayout();
function panelHidden(key){ return app.classList.contains(PANELS[key].cls); }
function setPanel(key, hidden){
  const p = PANELS[key];
  app.classList.toggle(p.cls, hidden);
  saveWbLayout({[key + 'Hidden']: !!hidden});
  if(key === 'log' && typeof markLogManual === 'function') markLogManual();
  if(typeof syncDevEmptyAction === 'function') syncDevEmptyAction();
  toast(`${p.name}已${hidden ? '收起' : '展开'}（${p.hotkey} 可切换）`);
}
function togglePanel(key){ setPanel(key, !panelHidden(key)); }
Object.keys(PANELS).forEach(key => {
  const p = PANELS[key];
  const fold = $('#' + p.fold), rest = $('#' + p.restore);
  if(fold) fold.addEventListener('click', () => togglePanel(key));
  if(rest) rest.addEventListener('click', () => togglePanel(key));
});
/* 分隔条双击收起 / 展开：拖拽调宽调高照旧 */
['colResizer', 'rowResizer'].forEach(id => {
  const el = $('#' + id);
  if(el) el.addEventListener('dblclick', () => togglePanel(id === 'colResizer' ? 'ch' : 'log'));
});
/* 快捷键：Ctrl+B 菜单栏、Ctrl+Shift+B 通道栏、Ctrl+` 日志 */
document.addEventListener('keydown', e => {
  if(!e.ctrlKey || e.altKey || e.metaKey) return;
  const k = (e.key || '').toLowerCase();
  if(k === 'b'){ e.preventDefault(); togglePanel(e.shiftKey ? 'ch' : 'rail'); }
  else if(e.key === '`'){ e.preventDefault(); togglePanel('log'); }
});

/* 拖拽调整栏宽 / 栏高 */
function bindResize(handle, axis){
  if(!handle) return;
  handle.addEventListener('mousedown', e => {
    e.preventDefault();
    handle.classList.add('drag');
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';
    const r = app.getBoundingClientRect();
    const railW = parseFloat(getComputedStyle(app).getPropertyValue('--rail-w')) || 0;
    let pending = null;
    const move = ev => {
      if(axis === 'x'){
        const w = Math.max(220, Math.min(480, ev.clientX - r.left - railW));
        app.style.setProperty('--ch-w-user', w + 'px');
        pending = {chW: Math.round(w)};
      }else{
        const h = Math.max(110, Math.min(460, r.bottom - ev.clientY - 26));
        app.style.setProperty('--log-h-user', h + 'px');
        pending = {logH: Math.round(h)};
      }
    };
    const up = () => {
      handle.classList.remove('drag');
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      document.removeEventListener('mousemove', move);
      if(pending) saveWbLayout(pending);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up, {once:true});
  });
}
bindResize($('#colResizer'), 'x');
bindResize($('#rowResizer'), 'y');
const resetLayoutBtn = $('#resetWbLayout');
if(resetLayoutBtn) resetLayoutBtn.addEventListener('click', resetWorkbenchLayout);
