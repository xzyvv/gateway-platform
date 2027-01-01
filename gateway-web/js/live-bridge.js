/* ===== live 模式只读数据桥（Step 3） =====
   职责：把 Rust 后端 /api/config、/api/templates、/api/devices/:id/points、/api/status、
   /api/realtime 映射进工作台现有的全局模型（driverConfigs / channelConfigs / deviceMeta /
   devicePoints / pointTemplates ...），页面代码继续按原样读取全局模型，不改写页面。
   约束：
   - 仅 live 模式生效；mock 模式（默认 / 双击离线）完全不触发网络请求，保持演示能力；
   - 只做读取与展示映射，写操作在 Step 4 接入；
   - 映射口径：后端 bus = 前端通道，驱动按协议派生；设备点位采用直配/展开结果只读展示。
   映射规则详见合并方案与「关键映射决策」。
   已按职责拆分为 live-bridge-state / map / model / serialize / push / ops / logs 模块，
   本文件保留状态编排、日志流、页面收敛、系统/概览/报警拉取与对外 GwLiveBridge。 */
(function(){
  'use strict';
  if(typeof GwApi === 'undefined') return;
  const state = window.__GwLiveState;
  const { isLive, sessionValid, asText, protocolCapsOf, protocolSupportsWrite } = window.__GwLiveMap;
  const { clearModels, buildModel, rerender, setBadge, connectRealtime, stopPolling, startPolling, refreshStatus } = window.__GwLiveModel;
  const { serializeConfig } = window.__GwLiveSerialize;
  const { schedulePush, cancelScheduledPush, clearPushFailed, pushConfig, exportConfig, importConfigText } = window.__GwLivePush;
  const { writeTargetOf, openPointWriteModal, saveVirtualPoint, deleteVirtualPoints, setupLiveWrite, openAuditModal, setupAuditModal } = window.__GwLiveOps;
  const { parseLogLine } = window.__GwLiveLogs;
  /* 供 model / push / ops 模块回调的主文件钩子（函数声明提升，脚本加载完成即可用） */
  window.__GwLiveHooks = { applyPausedBuses, loadOverviewLive, mergeAlarmSnap, syncLiveBadge, retryPush, pullAll };

  function sameSet(a, b){
    if(a.size !== b.size) return false;
    let same = true;
    a.forEach(v => { if(!b.has(v)) same = false; });
    return same;
  }
  function syncLiveBadge(){
    if(state.pushFailed){
      const why = state.pushError
        ? ('保存失败：' + state.pushError + '（点击重试）')
        : '保存失败：本地修改尚未写入网关（点击重试）';
      setBadge('保存失败 · 未写入', 'warn', why);
      return;
    }
    if(!state.ready && state.pausedBuses.size === 0) return;
    const n = state.pausedBuses.size;
    const total = Object.keys(typeof channelConfigs !== 'undefined' ? channelConfigs : {}).length;
    if(n > 0){
      setBadge('实时 · 已连接 · 暂停 ' + n + '/' + total + ' 条总线', 'warn');
    }else{
      setBadge('实时 · 已连接', '');
    }
  }
  /* 保存失败后的显式重试入口（点击徽标 / 外部调用）：清掉失败态再按最新远端底稿重推本地差异 */
  function retryPush(){
    if(!isLive() || !state.pushFailed || state.pushing) return;
    state.pushFailed = false;
    state.pushError = '';
    syncLiveBadge();
    return pushConfig();
  }
  function applyPausedBuses(list){
    const next = new Set((Array.isArray(list) ? list : []).map(v => asText(v)).filter(Boolean));
    const changed = !sameSet(state.pausedBuses, next);
    state.pausedBuses = next;
    if(typeof runtime !== 'undefined'){
      const buses = Object.keys(typeof channelConfigs !== 'undefined' ? channelConfigs : {});
      runtime.conn = true;
      runtime.collect = buses.length ? next.size < buses.length : true;
      if(changed && typeof applyRuntimeState === 'function') applyRuntimeState();
    }
    syncLiveBadge();
    return changed;
  }
  async function runtimeAction(action){
    if(!isLive()) return false;
    if(action === 'connect'){
      if(typeof toast === 'function') toast('实时模式：通道连接由网关采集引擎自动管理，不支持手动断开 / 连接');
      return true;
    }
    if(state.runtimeBusy || (typeof runtime !== 'undefined' && runtime.busy)){
      if(typeof toast === 'function') toast('正在执行采集控制操作，请稍候…');
      return true;
    }
    const gen = state.sessionGen;
    const busyToken = {};
    state.runtimeBusy = busyToken;
    if(typeof runtime !== 'undefined') runtime.busy = true;
    if(typeof applyRuntimeButtons === 'function') applyRuntimeButtons();
    try{
      const buses = Object.keys(typeof channelConfigs !== 'undefined' ? channelConfigs : {});
      if(action === 'collect'){
        const cur = await GwApi.getPausedBuses().catch(() => null);
        if(gen !== state.sessionGen) return true;
        const paused = (cur && Array.isArray(cur.paused_buses)) ? cur.paused_buses : Array.from(state.pausedBuses);
        const failed = [];
        const resumedNames = new Set();
        for(const name of paused){
          if(gen !== state.sessionGen) return true;
          try{
            await GwApi.resumeBus(name);
            if(gen !== state.sessionGen) return true;
            resumedNames.add(name);
          }catch(e){ failed.push(name + '：' + ((e && e.message) || '失败')); }
        }
        const fresh = await GwApi.getPausedBuses().catch(() => null);
        if(gen !== state.sessionGen) return true;
        if(fresh && Array.isArray(fresh.paused_buses)){
          applyPausedBuses(fresh.paused_buses);
        }else{
          /* 暂停列表刷新失败：按本次恢复结果在本地集合上推算，避免把已恢复总线仍标为暂停 */
          const next = new Set(state.pausedBuses);
          paused.forEach(name => next.add(name));
          resumedNames.forEach(name => next.delete(name));
          applyPausedBuses(Array.from(next));
        }
        if(failed.length){
          if(typeof logRuntimeEvent === 'function') logRuntimeEvent('warn', '恢复采集部分失败：' + failed.join('；'));
          if(typeof toast === 'function') toast('恢复采集部分失败：' + failed.length + ' 条总线未恢复（' + failed[0] + '）');
        }else{
          if(typeof logRuntimeEvent === 'function') logRuntimeEvent('info', '已恢复总线采集（resume）');
          if(typeof toast === 'function') toast('已恢复采集（' + paused.length + ' 条暂停总线已恢复）');
        }
      }else if(action === 'stop'){
        const failed = [];
        const newlyPaused = [];
        for(const name of buses){
          if(gen !== state.sessionGen) return true;
          if(!state.pausedBuses.has(name)){
            try{
              await GwApi.pauseBus(name);
              if(gen !== state.sessionGen) return true;
              newlyPaused.push(name);
            }catch(e){ failed.push(name + '：' + ((e && e.message) || '失败')); }
          }
        }
        const fresh = await GwApi.getPausedBuses().catch(() => null);
        if(gen !== state.sessionGen) return true;
        if(fresh && Array.isArray(fresh.paused_buses)){
          applyPausedBuses(fresh.paused_buses);
        }else{
          /* 暂停列表刷新失败：把本次暂停成功的总线并入本地集合 */
          const next = new Set(state.pausedBuses);
          newlyPaused.forEach(name => next.add(name));
          applyPausedBuses(Array.from(next));
        }
        if(failed.length){
          if(typeof logRuntimeEvent === 'function') logRuntimeEvent('warn', '暂停采集部分失败：' + failed.join('；'));
          if(typeof toast === 'function') toast('暂停采集部分失败：' + failed.length + ' 条总线未暂停（' + failed[0] + '）');
        }else{
          if(typeof logRuntimeEvent === 'function') logRuntimeEvent('warn', '已暂停全部总线采集（pause）');
          if(typeof toast === 'function') toast('已暂停采集（全部总线已暂停）');
        }
      }
      await refreshStatus();
    }catch(err){
      if(gen !== state.sessionGen) return true;
      /* 部分总线暂停/恢复失败时，后端已处于部分生效状态：重新拉取暂停集合同步 UI，
         避免 state.pausedBuses 与运行态分叉（否则界面仍显示旧运行状态）。 */
      const fresh = await GwApi.getPausedBuses().catch(() => null);
      if(gen !== state.sessionGen) return true;
      if(fresh && Array.isArray(fresh.paused_buses)) applyPausedBuses(fresh.paused_buses);
      try{ await refreshStatus(); }catch(_e){}
      if(typeof toast === 'function') toast('运行操作失败：' + ((err && err.message) || '未知错误'));
    }finally{
      /* 旧会话操作收尾时不得清掉新会话已建立的操作互斥标记 */
      if(state.runtimeBusy === busyToken){
        state.runtimeBusy = false;
        if(typeof runtime !== 'undefined') runtime.busy = false;
        if(typeof applyRuntimeButtons === 'function') applyRuntimeButtons();
      }
    }
    return true;
  }

  /* ---------- Step 5：运行日志实时流 / 历史日志（/api/diagnostics/logs*） ---------- */

  function liveLogTab(){
    const tab = document.querySelector('.log-tab.on');
    return (tab && tab.dataset && tab.dataset.log) ? tab.dataset.log : 'log';
  }
  function setupLiveLogs(){
    if(state.logConn){ try{ state.logConn.close(); }catch(e){} state.logConn = null; }
    if(typeof logs === 'undefined' || !logs) return;
    const logGen = state.sessionGen;
    const devOnly = document.getElementById('btnLogDevOnly');
    if(devOnly) devOnly.hidden = true;
    const ptOnly = document.getElementById('btnLogPtOnly');
    if(ptOnly) ptOnly.hidden = true;
    logs.events = [];
    state.logPendingLines = [];
    state.logTailLoading = true;
    if(typeof renderLog === 'function') renderLog(liveLogTab(), true);
    (async () => {
      try{
        const text = await GwApi.getLogTail(200);
        let events = String(text || '').split(/\r?\n/).filter(l => l.trim()).map(parseLogLine).filter(Boolean).slice(-1000);
        if(!sessionValid(logGen)) return;
        state.logTailLoading = false;
        const pending = state.logPendingLines.splice(0);
        if(pending.length) events = events.concat(pending).slice(-LOG_MAX_EVENTS);
        logs.events = events;
        if(typeof renderLog === 'function') renderLog(liveLogTab(), true);
        if(typeof followLog === 'function') followLog();
      }catch(err){
        if(!sessionValid(logGen)) return;
        state.logTailLoading = false;
        if(typeof toast === 'function') toast('加载日志失败：' + ((err && err.message) || '未知错误'));
        const pending = state.logPendingLines.splice(0);
        if(pending.length && sessionValid(logGen)){
          logs.events = pending.slice(-LOG_MAX_EVENTS);
          if(typeof renderLog === 'function') renderLog(liveLogTab(), true);
        }
      }
    })();
    state.logConn = GwApi.connectLogStream({
      onLine: function(line){
        if(!sessionValid(logGen)) return;
        const ev = parseLogLine(line);
        if(!ev) return;
        if(state.logTailLoading){
          state.logPendingLines.push(ev);
          if(state.logPendingLines.length > 500) state.logPendingLines.shift();
          return;
        }
        if(typeof logPush === 'function') logPush(ev);
      },
      onStatus: function(){},
      onError: function(){}
    });
  }

  /* ---------- Step 6：未接通页面收敛（禁用入口 / 说明原因） ---------- */

  let liveRailBound = false;
  function applyLiveUiState(){
    if(typeof document === 'undefined') return;
    const rail = document.querySelector('.menu-rail');
    /* 报警页 / 北向页均已恢复原页面：由 wrapLivePageRenderers 注入「仅离线演示」横幅并禁用写操作入口 */
    const guards = {};
    Object.keys(guards).forEach(page => {
      const item = rail && rail.querySelector('.rail-item[data-page="' + page + '"]');
      if(!item) return;
      item.classList.add('live-disabled');
      item.style.opacity = '0.45';
      item.title = guards[page];
      item.setAttribute('aria-disabled', 'true');
    });
    if(rail && !liveRailBound){
      liveRailBound = true;
      rail.addEventListener('click', e => {
        if(!isLive()) return;
        const item = e.target.closest('.rail-item[data-page]');
        if(!item) return;
        const page = item.dataset.page;
        if(!guards[page]) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if(typeof toast === 'function') toast(guards[page]);
      }, true);
    }
    const welcome = document.querySelector('.demo-badge, #ovDemoBadge');
    if(welcome) welcome.hidden = isLive();
    /* P1-D3=A：虚拟点位已接入 /api/point-tools/virtual，恢复入口并说明公式引用口径 */
    const virtBtn = document.getElementById('addVirtPoint');
    if(virtBtn && isLive()){
      /* 清除 P0 止血期写入的 display:none / disabled，恢复虚拟点位入口 */
      virtBtn.hidden = false;
      virtBtn.style.display = '';
      virtBtn.disabled = false;
      virtBtn.title = '新建虚拟点位（实时模式调用 POST /api/point-tools/virtual，公式按源寄存器对应测点 ID 保存）';
    }
  }
  function isPointReadonly(p){
    return isLive() && !!(p && p._backendExpanded);
  }

  /* 未接通页面的实时模式横幅：不伪装可用，直接说明原因与降级口径 */
  function injectPageLiveNotice(page, text){
    if(typeof document === 'undefined') return;
    const sec = document.querySelector('.fp[data-fp="' + page + '"] .fp-wrap');
    if(!sec) return;
    let el = document.getElementById('livePageNotice_' + page);
    if(!el){
      el = document.createElement('div');
      el.id = 'livePageNotice_' + page;
      el.className = 'live-page-notice';
      const head = sec.querySelector('.fp-head');
      if(head && head.nextSibling) sec.insertBefore(el, head.nextSibling);
      else sec.insertBefore(el, sec.firstChild);
    }
    el.textContent = text;
  }
  function wrapLivePageRenderers(){
    if(typeof window === 'undefined') return;
    const specs = [
      ['renderToolbox', 'toolbox', '实时模式：已精简为 7 个入口——设备探测（从站扫描 / 参数确认 / 寄存器扫描）、报文发送、报文解析（含寄存器计算）、抓包、从站模拟器、IEC104 IOA 读取、协议辅助（时间戳转换），均已接入真实后端。', []]
    ];
    specs.forEach(([fn, page, text, disableIds]) => {
      const orig = window[fn];
      if(typeof orig !== 'function' || orig.__liveWrapped) return;
      const wrapped = function(){
        const r = orig.apply(this, arguments);
        if(isLive()){
          injectPageLiveNotice(page, text);
          disableIds.forEach(id => {
            const el = document.getElementById(id);
            if(el && el.tagName === 'BUTTON'){ el.disabled = true; el.title = '实时模式：后端未提供对应写接口'; }
          });
        }
        return r;
      };
      wrapped.__liveWrapped = true;
      window[fn] = wrapped;
    });
  }
  wrapLivePageRenderers();

  /* 系统配置页实时只读数据：/api/version、/api/ntp/status、/api/diagnostics/gateway、
     /api/diagnostics/logs/archives、/api/status、/api/auth/whoami（缓存 5 秒，避免重绘循环） */
  async function loadSystemLiveData(force){
    if(!isLive() || !GwApi.isAuthenticated) return state.sysCache;
    const now = Date.now();
    if(!force && state.sysCache.at && (now - state.sysCache.at) < 5000) return state.sysCache;
    const cache = state.sysCache;
    const [version, ntp, diag, status, archives, whoami, stats, config, certs, wdServices, wdEvents, health, diskHistory] = await Promise.all([
      GwApi.getVersion().catch(() => null),
      GwApi.getNtpStatus().catch(() => null),
      GwApi.getDiagnosticsGateway().catch(() => null),
      GwApi.getStatus().catch(() => null),
      GwApi.getLogArchives().catch(() => null),
      GwApi.whoami().catch(() => null),
      GwApi.getStats('day').catch(() => null),
      GwApi.getConfig().catch(() => null),
      GwApi.getCertificates().catch(() => null),
      GwApi.getWatchdogServices().catch(() => null),
      GwApi.getWatchdogEvents().catch(() => null),
      GwApi.getHealthReport().catch(() => null),
      GwApi.getDiskHistory().catch(() => null)
    ]);
    /* 单接口失败保留上次成功值；只有成功来源覆盖缓存，同时记录失败来源供界面提示 */
    const failed = [];
    const keep = (key, value, label) => {
      if(value !== null && value !== undefined) cache[key] = value;
      else { failed.push(label); if(cache[key] === undefined) cache[key] = null; }
    };
    keep('version', version, 'version');
    keep('ntp', ntp, 'ntp');
    keep('diag', diag, 'diag');
    keep('status', status, 'status');
    keep('archives', archives, 'archives');
    keep('whoami', whoami, 'whoami');
    keep('stats', stats, 'stats');
    keep('config', config, 'config');
    keep('certs', certs, 'certs');
    keep('watchdogServices', wdServices, 'watchdogServices');
    keep('watchdogEvents', wdEvents, 'watchdogEvents');
    keep('health', health, 'health');
    keep('diskHistory', diskHistory, 'diskHistory');
    cache.failed = failed;
    cache.at = Date.now();
    return cache;
  }

  /* 报警规则实时状态：GET /api/alarm-events（当前触发中 + 最近事件）
     与 GET /api/alarm-events/active（概览专用当前告警：含展示名与条件） */
  function mergeAlarmSnap(snap, eventsRes, currentRes){
    const prev = (snap && typeof snap === 'object') ? snap : {};
    const hasEvents = !!(eventsRes && Array.isArray(eventsRes.active));
    const hasCurrent = !!(currentRes && Array.isArray(currentRes.items));
    const prevActive = Array.isArray(prev.active) ? prev.active : [];
    const prevEvents = Array.isArray(prev.events) ? prev.events : [];
    const prevCurrent = Array.isArray(prev.current) ? prev.current : [];
    return {
      /* 按数据来源独立合并：单路请求失败时保留上次成功快照，不把告警误清空为 0 */
      active: hasEvents ? eventsRes.active : prevActive,
      events: hasEvents && Array.isArray(eventsRes.events) ? eventsRes.events : prevEvents,
      current: hasCurrent ? currentRes.items : prevCurrent,
      currentTotal: hasCurrent
        ? (typeof currentRes.total === 'number' ? currentRes.total : currentRes.items.length)
        : (typeof prev.currentTotal === 'number' ? prev.currentTotal : prevCurrent.length),
      currentByLevel: hasCurrent && currentRes.by_level
        ? currentRes.by_level
        : (prev.currentByLevel || { error:0, warn:0, info:0 }),
      serverTimeMs: (eventsRes && eventsRes.server_time_ms)
        || (currentRes && currentRes.server_time_ms)
        || prev.serverTimeMs || null,
      eventsFailed: !hasEvents,
      currentFailed: !hasCurrent,
      stale: !hasEvents || !hasCurrent,
      at: Date.now()
    };
  }
  async function loadAlarmLive(force){
    if(!isLive() || !GwApi.isAuthenticated) return state.alarmCache || { active:[], events:[], current:[] };
    state.alarmCache = state.alarmCache || { active:[], events:[], current:[], at:0 };
    const now = Date.now();
    if(!force && state.alarmCache.at && (now - state.alarmCache.at) < 3000) return state.alarmCache;
    const gen = state.sessionGen;
    const [eventsRes, currentRes] = await Promise.all([
      GwApi.getAlarmEvents(100).catch(() => null),
      GwApi.getActiveAlarms(50).catch(() => null)
    ]);
    if(!sessionValid(gen)) return state.alarmCache || { active:[], events:[], current:[] };
    state.alarmCache = mergeAlarmSnap(state.alarmCache, eventsRes, currentRes);
    if(typeof invalidateAlarmTrigCache === 'function') invalidateAlarmTrigCache();
    if(typeof curPage !== 'undefined'){
      if(curPage === 'overview' && typeof renderOverview === 'function') renderOverview();
      else if(curPage === 'alarm' && typeof renderAlarm === 'function'
        && typeof alarmDirty === 'function' && !alarmDirty() && !(typeof alDraft !== 'undefined' && alDraft)) renderAlarm();
    }
    return state.alarmCache;
  }

  /* P1-D：概览真实化数据（/api/diagnostics/stats?period=day、/api/diagnostics/bus-load、/api/health/report） */
  async function loadOverviewLive(force){
    if(!isLive() || !GwApi.isAuthenticated){
      const prev = state.overviewCache || {};
      state.overviewCache = Object.assign({}, prev, {
        attemptedAt: prev.attemptedAt || Date.now(),
        failed: true
      });
      return state.overviewCache;
    }
    const now = Date.now();
    if(!force && state.overviewCache.at && (now - state.overviewCache.at) < 8000) return state.overviewCache;
    if(state.overviewLoading) return state.overviewLoading;
    const gen = state.sessionGen;
    state.overviewLoading = (async () => {
      try{
        const res = await Promise.all([
          GwApi.getStats('day').catch(() => null),
          GwApi.getBusLoad().catch(() => null),
          GwApi.getHealthReport().catch(() => null),
          GwApi.getCollectTrend(12).catch(() => null)
        ]);
        if(sessionValid(gen)){
          const prev = state.overviewCache || {};
          const [stats, busLoad, health, trend] = res;
          const okAny = res.some(v => v !== null && v !== undefined);
          state.overviewCache = {
            stats: (stats !== null && stats !== undefined) ? stats : (prev.stats !== undefined ? prev.stats : null),
            busLoad: (busLoad !== null && busLoad !== undefined) ? busLoad : (prev.busLoad !== undefined ? prev.busLoad : null),
            health: (health !== null && health !== undefined) ? health : (prev.health !== undefined ? prev.health : null),
            trend: (trend !== null && trend !== undefined) ? trend : (prev.trend !== undefined ? prev.trend : null),
            at: okAny ? Date.now() : (prev.at || 0),
            attemptedAt: Date.now(),
            failed: !okAny
          };
        }
      }catch(err){
        /* 任何意外异常也必须推进 attemptedAt，避免上层 .then(renderOverview) 重入加载形成微任务死循环 */
        if(sessionValid(gen)){
          const prev = state.overviewCache || {};
          state.overviewCache = {
            stats: prev.stats !== undefined ? prev.stats : null,
            busLoad: prev.busLoad !== undefined ? prev.busLoad : null,
            health: prev.health !== undefined ? prev.health : null,
            trend: prev.trend !== undefined ? prev.trend : null,
            at: prev.at || 0,
            attemptedAt: Date.now(),
            failed: true
          };
        }
      }finally{
        if(gen === state.sessionGen) state.overviewLoading = null;
      }
      return state.overviewCache;
    })();
    return state.overviewLoading;
  }

  /* ---------- 登录后的整体拉取 ---------- */

  async function pullAll(){
    if(!isLive() || !GwApi.isAuthenticated) return;
    /* 在途时记录重跑标记，由当前 Promise 在完成本轮后再拉一次，
       避免保存后的刷新复用保存前请求的旧结果。 */
    if(state.pulling){ state.pullQueued = true; return state.pulling; }
    const gen = state.sessionGen;
    state.pulling = (async () => {
      try{
        do{
          state.pullQueued = false;
          const [cfg, tpls, status, paused, vps, protos] = await Promise.all([
            GwApi.getConfig(),
            GwApi.getTemplates().catch(() => []),
            GwApi.getStatus().catch(() => null),
            GwApi.getPausedBuses().catch(() => null),
            GwApi.getVirtualPoints ? GwApi.getVirtualPoints().catch(() => []) : Promise.resolve([]),
            GwApi.getProtocols ? GwApi.getProtocols().catch(() => []) : Promise.resolve([])
          ]);
          if(!sessionValid(gen)) return;
          if(!cfg || typeof cfg !== 'object' || Array.isArray(cfg))
            throw new Error('网关配置响应为空或格式非法');
          state.protocolCaps = {};
          (Array.isArray(protos) ? protos : []).forEach(p => {
            if(p && p.name) state.protocolCaps[String(p.name).toLowerCase()] = p.capabilities || {};
          });
          state.status = status || {};
          await buildModel(cfg, tpls || [], state.status, vps || [], gen);
          if(!sessionValid(gen)) return;
          state.lastPullAt = Date.now();
          state.ready = true;
          state.sysCache.at = 0;
          if(paused && Array.isArray(paused.paused_buses)) applyPausedBuses(paused.paused_buses);
          else applyPausedBuses([]);
          rerender();
          /* 首次初始化才建立实时/日志流；保存后的模型刷新复用现有连接，不重建 WS、不清空已累积日志 */
          if(!state.ws) connectRealtime();
          if(!state.pollTimer) startPolling();
          setupLiveWrite();
          setupAuditModal();
          applyLiveUiState();
          if(!state.logConn) setupLiveLogs();
          loadAlarmLive(true).catch(() => null);
          loadOverviewLive(true).catch(() => null);
          if(!state.bootRevealed){
            /* 真实模型与页面重建完成后再揭开首屏，避免先闪出 mock 演示数据；
               以 bootRevealed 为准，首屏初始化失败后重试成功也能正常揭开遮罩 */
            state.bootRevealed = true;
            if(window.GwLiveBoot && window.GwLiveBoot.finish) window.GwLiveBoot.finish();
            if(typeof toast === 'function') toast('已连接到网关，配置已加载');
          }
        }while(state.pullQueued && sessionValid(gen));
      }catch(err){
        if(!sessionValid(gen)) return;
        if(err && err.isAuthError) return;   /* 登录层会弹回登录遮罩 */
        setBadge('实时 · 离线', 'off');
        const msg = (err && err.message) || '未知错误';
        /* 启动遮罩未揭开前（包括 state.ready 已置位但后续界面初始化抛错）都必须显示失败提示，
           否则全屏遮罩会永久停在「正在连接」，用户无法进入也无法重试；
           已揭开并进入工作台后的刷新失败保留当前界面，不弹全屏遮罩 */
        const firstLoadFailed = !state.ready || !state.bootRevealed;
        if(firstLoadFailed && window.GwLiveBoot && window.GwLiveBoot.fail) window.GwLiveBoot.fail('加载网关数据失败：' + msg);
        if(typeof toast === 'function') toast((firstLoadFailed ? '加载网关数据失败：' : '刷新网关数据失败：') + msg);
      }finally{
        if(gen === state.sessionGen){
          state.pulling = null;
          if(state.pullQueued && sessionValid(gen)){
            state.pullQueued = false;
            pullAll();
          }
        }
      }
    })();
    return state.pulling;
  }

  function teardown(){
    stopPolling();
    if(state.ws){ try{ state.ws.close(); }catch(e){} state.ws = null; }
    if(state.logConn){ try{ state.logConn.close(); }catch(e){} state.logConn = null; }
    if(state.pushTimer){ clearTimeout(state.pushTimer); state.pushTimer = 0; }
    if(state.overviewTimer){ clearTimeout(state.overviewTimer); state.overviewTimer = 0; }
    state.ready = false;
    state.bootRevealed = false;
    state.pausedBuses = new Set();
    state.runtimeBusy = false;
    if(typeof runtime !== 'undefined') runtime.busy = false;
    state.pullQueued = false;
    state.writePending = null;
    state.pushQueued = false;
    state.logPendingLines = [];
    state.logTailLoading = false;
  }
  /* 退出登录：断开实时/日志连接、停止推送/轮询，并清空内存中的配置底稿、告警/系统缓存与模型。
     login.js 之后会整页刷新，这里保证即使刷新被阻止也不会把已加载数据留在内存和 WS 里。 */
  function clearSensitiveState(){
    state.sessionGen++;
    if(typeof window.resetAlarmPersistState === 'function') window.resetAlarmPersistState();
    state.pulling = null;
    state.overviewLoading = null;
    state.pushing = null;
    teardown();
    state.remoteCfg = null;
    state.remotePointIds = new Set();
    state.expandedIds = new Set();
    state.templateRawById = new Map();
    state.remoteTemplates = [];
    state.templateNames = [];
    state.protocolCaps = {};
    state.status = null;
    state.virtualPoints = new Map();
    state.sysCache = { version:null, ntp:null, diag:null, status:null, stats:null, whoami:null, archives:null, config:null, certs:null, watchdogServices:null, watchdogEvents:null, health:null, diskHistory:null, failed:[], at:0 };
    state.overviewCache = { stats:null, busLoad:null, health:null, trend:null, at:0, attemptedAt:0, failed:false };
    state.alarmCache = null;
    state.writeTargets = [];
    state.writeGen = (state.writeGen || 0) + 1;   /* 作废退出前在途写入/读回，避免旧会话回写界面 */
    state.pushFailed = false;
    state.pushError = '';
    clearModels();
    if(typeof logs !== 'undefined' && logs) logs.events = [];
    if(typeof alarmRules !== 'undefined') alarmRules = [];
    if(typeof fwTargets !== 'undefined') fwTargets.length = 0;
    if(typeof fwPresets !== 'undefined' && Array.isArray(fwPresets) && typeof FW_PRESET_BUILTIN !== 'undefined'){
      fwPresets.length = 0;
      FW_PRESET_BUILTIN.forEach(p => fwPresets.push(typeof normFwPreset === 'function' ? normFwPreset(JSON.parse(JSON.stringify(p))) : JSON.parse(JSON.stringify(p))));
    }
    if(typeof sysState !== 'undefined' && sysState && typeof SYS_DEFAULT !== 'undefined'){
      Object.keys(sysState).forEach(k => delete sysState[k]);
      Object.assign(sysState, JSON.parse(JSON.stringify(SYS_DEFAULT)));
    }
    if(typeof sysDraft !== 'undefined') sysDraft = null;
    if(typeof sysSavedAt !== 'undefined') sysSavedAt = null;
    if(typeof tplCur !== 'undefined') tplCur = '';
    if(typeof tplSavedAt !== 'undefined') tplSavedAt = null;
    if(typeof tplAddDrafts !== 'undefined') tplAddDrafts = {};
    if(typeof tplEditIdx !== 'undefined') tplEditIdx = -1;
    if(typeof pointTemplates !== 'undefined') pointTemplates.length = 0;
    setBadge('实时 · 未登录', 'off');
  }
  /* 改密轮换 token 后，用新 token 重建实时 / 日志 WS，旧连接不保留 */
  function reconnectLiveStreams(){
    if(!isLive() || !state.ready) return;
    connectRealtime();
    if(state.logConn) setupLiveLogs();
  }

  window.addEventListener('gw:login', function(){ pullAll(); });
  window.addEventListener('gw:logout', function(){ clearSensitiveState(); });
  window.addEventListener('gw:unauthorized', function(){ clearSensitiveState(); });

  window.GwLiveBridge = {
    pull: pullAll,
    refreshStatus: refreshStatus,
    isLive: isLive,
    schedulePush: schedulePush,
    cancelScheduledPush: cancelScheduledPush,
    clearPushFailed: clearPushFailed,
    pushConfig: pushConfig,
    retryPush: retryPush,
    serializeConfig: serializeConfig,
    exportConfig: exportConfig,
    importConfigText: importConfigText,
    runtimeAction: runtimeAction,
    loadSystemLiveData: loadSystemLiveData,
    getSystemCache: function(){ return state.sysCache; },
    loadOverviewLive: loadOverviewLive,
    getOverviewCache: function(){ return state.overviewCache; },
    loadAlarmLive: loadAlarmLive,
    reconnectLiveStreams: reconnectLiveStreams,
    getAlarmSnapshot: function(){ return state.alarmCache || { active:[], events:[], current:[] }; },
    refreshAlarmSnapshot: function(){ return loadAlarmLive(true); },
    getRemoteConfig: function(){ return state.remoteCfg; },
    getTemplateRaw: function(id){
      const raw = state.templateRawById.get(id);
      return raw ? JSON.parse(JSON.stringify(raw)) : null;
    },
    reloadRemoteCfg: async function(){
      const gen = state.sessionGen;
      const fresh = await GwApi.getConfig().catch(() => null);
      if(gen !== state.sessionGen) return null;
      if(fresh){
        state.remoteCfg = fresh;
        state.remotePointIds = new Set((fresh.points || []).map(p => asText(p && p.id)).filter(Boolean));
      }
      return fresh;
    },
    openAuditModal: openAuditModal,
    saveVirtualPoint: saveVirtualPoint,
    deleteVirtualPoints: deleteVirtualPoints,
    openPointWriteModal: openPointWriteModal,
    writeTargetOf: writeTargetOf,
    protocolSupportsWrite: protocolSupportsWrite,
    getProtocolCapabilities: protocolCapsOf,
    getStatus: function(){ return state.status || {}; },
    getPausedBuses: function(){ return state.pausedBuses; },
    isPointReadonly: isPointReadonly,
    get ready(){ return state.ready; },
    get sessionGen(){ return state.sessionGen; },
    get pointIndex(){ return state.pointIndex; },
    get pushFailed(){ return state.pushFailed; },
    get hasPendingPush(){ return !!(state.pushTimer || state.pushing || state.pushQueued || state.pushFailed); }
  };
})();