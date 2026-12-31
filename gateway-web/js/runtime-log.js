/* ===== 运行态：通道连接 / 采集状态 / 界面实时刷新（顶部快捷键栏） =====
   三个维度彼此独立：
     conn    = 通道是否已连接 → 通道树圆点、概览页「通道已连接 x/y」、状态栏文案与指示灯；
     collect = 网关采集是否运行（实时模式映射为总线 pause/resume）→ 状态栏文案、点位表「数值 / 质量戳」；
     refresh = 界面是否实时刷新（纯前端视图开关）→ 仅冻结表格/曲线显示，不影响网关采集、历史、告警与北向。
   初始值：通道已连接、采集中、实时刷新开启。 */
const runtime = { conn: true, collect: true, refresh: true };
/* 通道连接状态 → 通道树圆点（.dot.ok = 已连接，概览页按此统计「通道已连接 x/y」） */
function applyChannelConn(){
  $$('#tree .tree-row.ch').forEach(row => {
    const dot = row.querySelector('.dot');
    if(dot) dot.className = runtime.conn ? 'dot ok' : 'dot';
  });
}
/* 调试状态 → 点位表「数值 / 质量戳」两列的实时值（停止调试后不再有实时值）。
   质量戳口径与历史数据页一致：BAD 表示没采到值，数值列不显示数字；UNCERTAIN 采到了但不可信，
   保留数字的同时标灰斜体加问号，避免被当成可信值读走 */
const valCellInner = p => {
  const lock = '<svg class="icon"><use href="#i-lock"/></svg>';
  if(!runtime.collect) return lock + '—';
  const q = String(p.q || 'GOOD').toUpperCase();
  const tip = q === 'GOOD' ? '' : ' title="' + escHtml(qReasonText(p)) + '"';
  if(q === 'BAD') return lock + '<span' + tip + '>—</span>';
  const txt = escHtml(p.val);
  return lock + (q === 'UNCERTAIN' ? `<span class="val-unc"${tip}>${txt}<span class="q-ask">?</span></span>` : txt);
};
/* 质量戳徽标：悬停给出原因码（超时 / 沿用上次值 / 超量程 …），三档类别本身不变 */
const qCellInner = p => runtime.collect
  ? '<span class="q-badge ' + qCls(p.q) + '" title="' + escHtml(qReasonText(p)) + '">' + escHtml(qText(p.q)) + '</span>'
  : '—';
/* pids 可选：实时批次只刷新被这次推送命中的行；单元格缓存命中时不写 DOM，
   避免 1000 测点每秒整表重建 innerHTML 触发无谓的解析与重排 */
function applyPointRuntime(pids){
  const only = (pids && typeof pids.has === 'function' && pids.size) ? pids : null;
  $$('#pointRows tr').forEach(tr => {
    const p = devicePoints[tr.dataset.dev] && devicePoints[tr.dataset.dev][+tr.dataset.i];
    if(!p) return;
    if(only && !only.has(String(p.pid || ''))) return;
    const vc = tr.querySelector('.val-cell');
    if(vc){
      const html = valCellInner(p);
      if(vc._gwHtml !== html){ vc._gwHtml = html; vc.innerHTML = html; }
    }
    const qc = tr.querySelector('.q-cell');
    if(qc){
      const html = qCellInner(p);
      if(qc._gwHtml !== html){ qc._gwHtml = html; qc.innerHTML = html; }
    }
  });
}
/* 状态栏文案与指示灯：连接与调试两个维度分别写明，不混成一个词 */
function syncRuntimeStatus(){
  const t = $('#statusText');
  if(!t) return;
  const refreshTxt = runtime.refresh === false ? ' · 实时刷新已暂停' : '';
  t.textContent = runtime.conn
    ? (runtime.collect ? ('就绪 · 已连接 · 采集中' + refreshTxt) : ('就绪 · 已连接 · 采集已暂停' + refreshTxt))
    : '未连接 · 采集已暂停';
  const dot = t.previousElementSibling;
  if(dot) dot.style.background = runtime.conn ? (runtime.collect ? '#34D399' : '#F59E0B') : '#94A3B8';
}
/* 运行态 → 三个按钮的外观与可用性（按钮文案随状态改，避免「连接」按钮含义漂移） */
function runtimeIsLive(){
  return typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive();
}
function applyRuntimeButtons(){
  const bConn = $('#btnConnect'), bCol = $('#btnCollect'), bStop = $('#btnStop'), bRef = $('#btnLiveRefresh');
  const live = runtimeIsLive();
  if(bConn){
    bConn.classList.toggle('on', runtime.conn);
    bConn.setAttribute('aria-pressed', runtime.conn ? 'true' : 'false');
    const tx = $('#btnConnectText');
    if(tx) tx.textContent = runtime.conn ? '断开' : '连接';
    /* 实时模式：后端无全局 connect/disconnect，直接隐藏该按钮（无法操作就不摆出来） */
    bConn.hidden = live;
    bConn.disabled = live;
    bConn.title = live
      ? '实时模式：通道连接由网关采集引擎自动管理，不支持手动断开 / 连接'
      : (runtime.conn ? '断开全部通道连接' : '连接全部启用通道');
  }
  /* 采集控制：运行中只显示「暂停采集」，暂停时只显示「恢复采集」，避免两个按钮同时占位 */
  if(bCol){
    const showResume = !runtime.collect && runtime.conn;
    bCol.hidden = !showResume;
    bCol.disabled = !showResume || runtime.busy === true;
    bCol.classList.toggle('on', showResume);
    const tx = $('#btnCollectText');
    if(tx) tx.textContent = '恢复采集';
    bCol.title = !runtime.conn ? '请先连接通道'
      : (live ? '恢复全部已暂停的总线采集（POST /api/buses/:name/resume）' : '恢复采集（演示模式本地状态）');
  }
  if(bStop){
    const showPause = runtime.collect && runtime.conn;
    bStop.hidden = !showPause;
    bStop.disabled = !showPause || runtime.busy === true;
    const tx = $('#btnStopText');
    if(tx) tx.textContent = '暂停采集';
    bStop.title = !runtime.conn ? '请先连接通道'
      : (live ? '暂停全部总线采集（POST /api/buses/:name/pause）；暂停期间不采集、不写历史，调试工具可独占总线' : '暂停采集（演示模式本地状态）');
  }
  if(bRef){
    const on = runtime.refresh !== false;
    bRef.classList.toggle('on', on);
    bRef.setAttribute('aria-pressed', on ? 'true' : 'false');
    const tx = $('#btnLiveRefreshText');
    if(tx) tx.textContent = on ? '实时刷新：开' : '实时刷新：已暂停';
    bRef.title = on
      ? '实时刷新开启：表格/曲线随采集实时更新；点击暂停自动刷新（仅冻结界面显示，不影响网关采集、历史、告警与北向；手动读取/写入仍会显示结果）'
      : '实时刷新已暂停：界面数值/曲线停止自动更新；网关仍在采集并写历史/告警/北向；手动读取/写入仍会显示结果；点击恢复实时刷新';
  }
  const pill = $('#collectStatePill');
  if(pill){
    const pausedN = (window.__GwLiveState && window.__GwLiveState.pausedBuses)
      ? window.__GwLiveState.pausedBuses.size : 0;
    if(!runtime.conn){
      pill.textContent = '未连接';
      pill.classList.add('off');
      pill.title = '通道未连接';
    }else if(runtime.collect){
      pill.textContent = live ? '采集运行中' : '采集运行中（演示）';
      pill.classList.remove('off');
      pill.title = live
        ? '网关正在采集：开机/配置生效后自动运行；点「暂停采集」可在调试工具独占总线时临时停止全部总线采集'
        : '演示模式本地状态';
    }else{
      pill.textContent = pausedN ? ('已暂停采集（' + pausedN + ' 条总线）') : '采集已暂停';
      pill.classList.add('off');
      pill.title = live
        ? '当前有总线处于暂停采集状态：不采集、不写历史；点「恢复采集」恢复全部暂停总线'
        : '演示模式本地状态';
    }
  }
}
/* ===== 日志栏按需收起 =====
   未选设备或未在调试时日志栏默认收起，只留底部状态条与右侧「日志」把手，把高度让给主区；
   选中设备且调试中、或收到新报警事件时自动展开。用户手动切换过日志栏（折叠键 / 把手 / 快捷键 /
   双击分隔条）后，当前选中节点内以用户操作为准；切换树节点时恢复自动判定。 */
let logAutoCollapsed = false, logAutoPaused = false;
function logAutoIdle(){
  return !$('#tree .tree-row.dev.sel') || !runtime.collect;
}
/* 手动切换只对当前选中节点生效；切换树节点后释放手动优先，并允许自动逻辑重新展开日志 */
function resetLogAutoPause(){
  logAutoPaused = false;
  logAutoCollapsed = true;
}
function syncLogAuto(){
  if(logAutoPaused || typeof panelHidden !== 'function') return;
  const idle = logAutoIdle();
  if(idle){
    if(!panelHidden('log')){
      app.classList.add('log-hidden');
      logAutoCollapsed = true;
    }
  }else if(logAutoCollapsed){
    app.classList.remove('log-hidden');
    logAutoCollapsed = false;
  }
}
function markLogManual(){
  logAutoPaused = true;
  logAutoCollapsed = false;
}
/* 统一刷新运行态影响到的三处视图：通道圆点 / 点位实时值 / 状态栏 + 概览页统计 */
function applyRuntimeState(){
  applyChannelConn();
  applyPointRuntime();
  syncRuntimeStatus();
  applyRuntimeButtons();
  if(typeof syncPointContext === 'function') syncPointContext();
  if(curPage === 'overview') renderOverview();
  syncLogAuto();
}
let logPaused = false;
let logPending = [];      /* 暂停期间产生、尚未渲染的事件 */
/* 暂停状态常驻显示：toast 会消失，工具栏标签不会 —— 暂停期间随时能看到暂存了几条。
   暂停入队与 setLogPaused 都调用；恢复后隐藏。 */
function updateLogPauseState(){
  const el = $('#logPauseState');
  if(!el) return;
  el.hidden = !logPaused;
  el.textContent = logPaused ? '已暂停 · 暂存 ' + logPending.length + ' 条' : '';
}
/* 报警角标：统计已渲染事件 + 暂停期间暂存事件的并集。
   此前只在 renderLog 里数 logs.events，暂停时新事件进了 logPending，角标就停在旧值不再变化，
   用户暂停日志后根本看不到「期间又来了几条报警」。改为两处合并统计，入队 / 恢复时都刷新。 */
function updateAlarmBadge(){
  const badge = $('#alarmBadge');
  if(!badge) return;
  const isAlarm = e => e && Array.isArray(e.cats) && e.cats.indexOf('alarm') >= 0;
  let n = 0;
  const events = (typeof logs !== 'undefined' && logs.events) ? logs.events : [];
  for(let i = 0; i < events.length; i++){ if(isAlarm(events[i])) n++; }
  for(let i = 0; i < logPending.length; i++){ if(isAlarm(logPending[i])) n++; }
  badge.textContent = String(n);
  badge.classList.toggle('zero', n === 0);
}
/* 日志面板的「跟随最新」：只有用户本来就在底部附近才自动滚动，
   否则向上翻看历史记录会被每来一条新日志就拽回底部。 */
function logNearBottom(){
  const body = $('.log-body');
  if(!body) return true;
  return body.scrollHeight - body.scrollTop - body.clientHeight < 40;
}
function followLog(){
  const body = $('.log-body');
  if(body) body.scrollTop = body.scrollHeight;
}
/* 日志事件时间口径：ts 为 epoch 毫秒（跨午夜仍单调），t 仅作显示文本；
   历史/旧夹具只有 HH:MM:SS.mmm 时按当天日期兜底解析，保证旧数据也能参与排序。 */
function logLegacyTs(t){
  const m = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/.exec(String(t || ''));
  if(!m) return 0;
  const d = new Date();
  d.setHours(Number(m[1]), Number(m[2]), Number(m[3]), Number((m[4] || '0').padEnd(3, '0')));
  return d.getTime();
}
function logEventTs(e){
  if(!e) return 0;
  if(typeof e.ts === 'number' && isFinite(e.ts)) return e.ts;
  return logLegacyTs(e.t);
}
function logEvCmp(a, b){
  const d = logEventTs(a) - logEventTs(b);
  if(d) return d;
  const ta = String((a && a.t) || ''), tb = String((b && b.t) || '');
  return ta < tb ? -1 : (ta > tb ? 1 : 0);
}
/* 追加一条日志事件：暂停时排队，恢复时补齐 */
function logPush(e){
  if(logPaused){ logPending.push(e); updateAlarmBadge(); updateLogPauseState(); return; }
  /* 跟随判断必须在重渲染前做：renderLog 会重建表格内容，之后 scrollHeight 已变化 */
  const follow = logNearBottom();
  /* 新事件确实排在末尾（时间戳不早于现有最后一条）才允许增量追加，否则回退全量重排 */
  const last = logs.events[logs.events.length - 1];
  const atTail = !last || logEventTs(last) <= logEventTs(e);
  logs.events.push(e);
  /* 事件上限：丢最旧的，避免长时间运行后内存与重渲染成本只增不减 */
  if(logs.events.length > LOG_MAX_EVENTS) logs.events.splice(0, logs.events.length - LOG_MAX_EVENTS);
  updateAlarmBadge();
  /* 增量追加不经过 renderLog，页签条数要在这里单独刷新；暂停入队不改视图，故不在此列 */
  if(typeof updateTabCounts === 'function') updateTabCounts();
  if(!(atTail && logAppendRow(e))) renderLog($('.log-tab.on').dataset.log);
  if(follow) followLog();
  /* 日志栏被自动收起时，来了新事件（调试中或报警类）就自动展开，避免错过现场 */
  /* 调试中的普通事件只在已选设备时展开日志；未选设备（含只选中通道的空态）保持收起，
     不能让持续采集事件把刚收起的日志栏又顶出来。报警事件仍按原口径强制展开。 */
  const alarmEvent = e && Array.isArray(e.cats) && e.cats.indexOf('alarm') >= 0;
  if(logAutoCollapsed && (!logAutoIdle() || alarmEvent)){
    app.classList.remove('log-hidden');
    logAutoCollapsed = false;
  }
}
/* 调试运行态变化时追加一条日志事件（走 logPush，暂停期间会暂存） */
function logRuntimeEvent(lv, msg, cats){
  const d = new Date();
  const p2 = n => String(n).padStart(2, '0');
  const t = p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  logPush({ts:d.getTime(), t:t, lv:lv, dir:'tx', src:'gw', dev:'', pt:'—', msg:msg, frame:'', cats:cats || ['log']});
}
function setLogPaused(v){
  logPaused = !!v;
  const b = $('#btnLogPause');
  if(b){
    /* 图标按钮：暂停中显示「继续（播放）」，运行中显示「暂停」；文案放 title / aria-label */
    b.innerHTML = `<svg class="icon"><use href="#${logPaused ? 'i-play' : 'i-pause'}"/></svg>`;
    b.setAttribute('aria-pressed', logPaused ? 'true' : 'false');
    b.setAttribute('aria-label', logPaused ? '继续日志' : '暂停日志');
    b.classList.toggle('on', logPaused);
    b.title = logPaused ? '继续接收新日志并自动滚动' : '暂停自动滚动与新日志追加';
  }
  if(!logPaused && logPending.length){
    /* 恢复：补齐暂停期间排队的事件（排序由 renderLog 统一处理）；
       同样只在用户处于底部附近时才跟随，避免打断正在翻看的记录 */
    const follow = logNearBottom();
    logs.events = logs.events.concat(logPending);
    /* 补齐后同样按上限裁剪，暂停很久也不会把事件数组撑爆 */
    if(logs.events.length > LOG_MAX_EVENTS) logs.events.splice(0, logs.events.length - LOG_MAX_EVENTS);
    logPending = [];
    renderLog($('.log-tab.on').dataset.log);
    if(follow) followLog();
  }
  updateLogPauseState();
}
$('#btnConnect').addEventListener('click', () => {
  if(runtimeIsLive() && typeof GwLiveBridge !== 'undefined' && GwLiveBridge.runtimeAction){
    GwLiveBridge.runtimeAction('connect');
    return;
  }
  runtime.conn = !runtime.conn;
  if(!runtime.conn) runtime.collect = false;
  applyRuntimeState();
  logRuntimeEvent(runtime.conn ? 'info' : 'warn', runtime.conn ? '已连接全部启用通道' : '已断开全部通道连接');
  toast(runtime.conn ? '已连接全部启用通道' : '已断开通道连接');
});
$('#btnCollect').addEventListener('click', async () => {
  if(runtimeIsLive() && typeof GwLiveBridge !== 'undefined' && GwLiveBridge.runtimeAction){
    if(typeof gwConfirm === 'function'){
      const st = window.__GwLiveState;
      /* 防重入：拉取暂停列表/等待确认期间禁用采集按钮，避免双击重复请求或重复弹确认框 */
      if((st && (st.runtimeBusy || st.collectConfirmToken)) || runtime.busy){
        toast('正在执行采集控制操作，请稍候…');
        return;
      }
      const gen = st ? st.sessionGen : 0;
      const confirmToken = {};
      if(st) st.collectConfirmToken = confirmToken;
      runtime.busy = true;
      if(typeof applyRuntimeButtons === 'function') applyRuntimeButtons();
      let proceed = false;
      try{
        let paused = [];
        let fetched = false;
        /* 优先从后端拉真实暂停集合（含其他页面/工具箱单独暂停的总线），失败再回退本地缓存 */
        if(typeof GwApi !== 'undefined' && GwApi && typeof GwApi.getPausedBuses === 'function'){
          const fresh = await GwApi.getPausedBuses().catch(() => null);
          if(st && gen !== st.sessionGen) return;
          if(fresh && Array.isArray(fresh.paused_buses)){
            paused = fresh.paused_buses.map(v => String(v || '').trim()).filter(Boolean);
            fetched = true;
          }
        }
        if(!fetched && st && st.pausedBuses){
          paused = Array.from(st.pausedBuses).map(v => String(v || '').trim()).filter(Boolean);
        }
        if(fetched && !paused.length){
          /* 后端已无暂停总线：同步本地旧缓存与按钮/徽标，避免界面继续显示已暂停 */
          if(typeof GwLiveBridge.refreshStatus === 'function') GwLiveBridge.refreshStatus();
          toast('当前没有暂停的总线采集');
          return;
        }
        const listText = paused.length
          ? ('：' + paused.slice(0, 5).join('、') + (paused.length > 5 ? (' 等共 ' + paused.length + ' 条') : ''))
          : '';
        const ok = await gwConfirm('恢复全部暂停总线采集' + listText + '？将一并恢复其他页面或工具箱单独暂停的总线。', {title: '恢复采集', okText: '恢复采集'});
        if(!ok){
          /* 取消时若本地暂停集合与后端不一致，也顺手同步一次 */
          if(fetched && st && typeof GwLiveBridge.refreshStatus === 'function'){
            const local = Array.from(st.pausedBuses || []).map(v => String(v || '').trim()).filter(Boolean).sort();
            const freshSorted = paused.slice().sort();
            if(JSON.stringify(local) !== JSON.stringify(freshSorted)) GwLiveBridge.refreshStatus();
          }
          return;
        }
        if(st && gen !== st.sessionGen) return;
        proceed = true;
      }finally{
        const stillMine = !st || st.collectConfirmToken === confirmToken;
        if(stillMine){
          if(st) st.collectConfirmToken = null;
          if(!st || gen === st.sessionGen){
            runtime.busy = false;
            if(typeof applyRuntimeButtons === 'function') applyRuntimeButtons();
          }
        }
      }
      if(proceed) GwLiveBridge.runtimeAction('collect');
      return;
    }
    GwLiveBridge.runtimeAction('collect');
    return;
  }
  if(!runtime.conn){ toast('请先连接通道'); return; }
  runtime.collect = true;
  applyRuntimeState();
  logRuntimeEvent('info', '已恢复采集');
  toast('已恢复采集');
});
$('#btnStop').addEventListener('click', async () => {
  if(runtimeIsLive() && typeof GwLiveBridge !== 'undefined' && GwLiveBridge.runtimeAction){
    if(typeof gwConfirm === 'function'){
      const ok = await gwConfirm('暂停全部总线采集？暂停期间不采集、不写历史，恢复后从下一周期继续。', {title: '暂停采集', danger: true, okText: '暂停采集'});
      if(!ok) return;
    }
    GwLiveBridge.runtimeAction('stop');
    return;
  }
  runtime.collect = false;
  applyRuntimeState();
  logRuntimeEvent('warn', '已暂停采集');
  toast('已暂停采集');
});
/* 实时刷新开关：纯前端视图冻结，不影响网关采集、历史、告警与北向 */
function setLiveRefresh(on){
  runtime.refresh = !!on;
  const M = window.__GwLiveModel;
  if(!runtime.refresh){
    if(M && typeof M.stopPolling === 'function') M.stopPolling();
  }else if(runtimeIsLive() && window.__GwLiveState && window.__GwLiveState.ready && M && typeof M.startPolling === 'function'){
    M.startPolling();
  }
  applyRuntimeState();
  if(runtime.refresh){
    if(window.__GwLiveModel && typeof window.__GwLiveModel.flushRealtime === 'function') window.__GwLiveModel.flushRealtime();
    if(runtimeIsLive() && typeof GwLiveBridge !== 'undefined' && GwLiveBridge.refreshStatus) GwLiveBridge.refreshStatus();
    logRuntimeEvent('info', '已恢复实时刷新');
    toast('已恢复实时刷新');
  }else{
    logRuntimeEvent('warn', '已暂停实时刷新（仅冻结自动更新，手动读写仍显示结果，不影响网关采集/历史/告警/北向）');
    toast('已暂停实时刷新（仅冻结自动更新，手动读写仍显示结果，不影响采集）');
  }
}
$('#btnLiveRefresh').addEventListener('click', () => setLiveRefresh(runtime.refresh === false));
/* 状态栏运行时间：从页面加载起真实计时，避免固定假数值 */
const bootAt = Date.now();
function tickUptime(){
  const el = $('#stUptime'); if(!el) return;
  const s = Math.max(0, Math.floor((Date.now() - bootAt) / 1000));
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  el.textContent = `运行时间 ${hh}:${mm}:${ss}`;
}
tickUptime();
setInterval(tickUptime, 1000);
