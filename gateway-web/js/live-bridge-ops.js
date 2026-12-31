/* live 适配桥：写点位弹窗 / 回收站 / 批量工具 / 虚拟点位 / 审计查询（拆分自 live-bridge.js） */
(function(){
  'use strict';
  if(typeof GwApi === 'undefined') return;
  const state = window.__GwLiveState;
  const { asText, fmtVal, isLive, mapQuality, protocolSupportsWrite } = window.__GwLiveMap;
  const { frontFormulaToBackend, refreshStatus } = window.__GwLiveModel;
  function pullAll(){ return window.__GwLiveHooks.pullAll(); }
  /* ---------- P1-A：写点位统一弹窗 / 立即读取 / 回收站 / 批量工具 ---------- */

  function escText(v){
    if(typeof escHtml === 'function') return escHtml(v == null ? '' : String(v));
    return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  function selectedPointRow(){
    const tr = document.querySelector('#pointRows tr.sel');
    if(!tr || !tr.dataset.dev) return null;
    const p = (devicePoints[tr.dataset.dev] || [])[+tr.dataset.i];
    if(!p || !p.pid) return null;
    return { devKey: tr.dataset.dev, i: +tr.dataset.i, p: p };
  }
  /* 写值数据类型范围（与后端 validate_write_value 的主要整数边界对齐；
     64 位/浮点交给后端按精确类型范围校验，避免 JS Number 精度误判） */
  function writeTypeInfo(dt){
    const d = asText(dt || '').toLowerCase();
    if(d === 'u16') return { label:'U16', min:0, max:65535 };
    if(d === 'i16') return { label:'I16', min:-32768, max:32767 };
    if(d === 'u32') return { label:'U32', min:0, max:4294967295 };
    if(d === 'i32') return { label:'I32', min:-2147483648, max:2147483647 };
    return null;
  }
  /* 公式预设可逆判定：与后端 engine::formula::formula_preset 同口径；
     仅内置预设（线性/除法/指数/先偏移再乘）允许写入，自定义公式无法反推 */
  function formulaPresetReversible(formula){
    const compact = asText(formula || '').replace(/\s+/g, '');
    if(!compact) return true;
    return compact === 'raw*scale+offset' || compact === 'raw/scale+offset'
      || compact === 'raw^scale+offset' || compact === '(raw+offset)*scale';
  }
  /* 与后端 effective_ratio 同口径：按单位决定是否应用 CT/PT 变比 */
  function pointRatioOf(raw){
    if(!raw) return 1;
    const unit = asText(raw.unit || '').trim().toLowerCase();
    const scope = unit === '' ? 'both'
      : (unit === 'v' || unit === 'kv' || unit === 'mv') ? 'pt'
      : (unit === 'a' || unit === 'ka' || unit === 'ma') ? 'ct'
      : (unit === 'pf' || unit === 'cos' || unit === 'cosφ' || unit === 'cosphi' || unit === '功率因数') ? 'none'
      : 'both';
    let product = 1;
    let active = false;
    if(scope === 'ct' || scope === 'both'){
      const ct = (raw.ct_ratio !== null && raw.ct_ratio !== undefined) ? Number(raw.ct_ratio) : NaN;
      if(isFinite(ct)){ product *= ct; active = true; }
    }
    if(scope === 'pt' || scope === 'both'){
      const pt = (raw.pt_ratio !== null && raw.pt_ratio !== undefined) ? Number(raw.pt_ratio) : NaN;
      if(isFinite(pt)){ product *= pt; active = true; }
    }
    return active && isFinite(product) && product !== 0 ? product : 1;
  }
  /* 与后端 write_readback_matches / readback_quant_step_at 同口径的读回量化容差 */
  function writeReadbackTolerance(t, written){
    const scaleRaw = (t && t.scale !== null && t.scale !== undefined) ? Number(t.scale) : 1;
    const scale = isFinite(scaleRaw) ? scaleRaw : 1;
    const offsetRaw = (t && t.offset !== null && t.offset !== undefined) ? Number(t.offset) : 0;
    const offset = isFinite(offsetRaw) ? offsetRaw : 0;
    const ratioRaw = (t && t.ratio !== null && t.ratio !== undefined) ? Number(t.ratio) : 1;
    const ratio = (isFinite(ratioRaw) && ratioRaw !== 0) ? ratioRaw : 1;
    const formula = asText((t && t.formula) || '').replace(/\s+/g, '');
    let step = Math.abs(scale) * ratio;
    if(formula === 'raw/scale+offset' && scale !== 0){
      step = ratio / Math.abs(scale);
    }else if(formula === 'raw^scale+offset' && scale !== 0){
      const base = (written / ratio) - offset;
      const raw = base >= 0 ? Math.pow(base, 1 / scale) : NaN;
      if(isFinite(raw)){
        const powerStep = Math.abs(scale) * Math.pow(Math.abs(raw), scale - 1) * ratio;
        if(isFinite(powerStep) && powerStep > 0) step = powerStep;
      }
    }
    const quant = Math.abs(step) * 0.5;
    const rel = Math.abs(written) * 1e-9;
    return Math.max(quant, rel, 1e-9);
  }
  function writeTargetOf(devKey, p){
    const pid = asText(p.pid);
    const raw = ((state.remoteCfg && state.remoteCfg.points) || []).find(x => x && asText(x.id) === pid) || null;
    const meta = deviceMeta[devKey] || {};
    const proto = asText(meta.proto || '');
    const protoWritable = protocolSupportsWrite(proto);
    const formula = asText((raw && raw.formula) || p.formula || '').trim();
    const rawScaleOk = !!(raw && raw.scale !== null && raw.scale !== undefined && String(raw.scale).trim() !== '' && isFinite(Number(raw.scale)));
    const pScaleOk = p.scale !== null && p.scale !== undefined && String(p.scale).trim() !== '' && isFinite(Number(p.scale));
    const rawOffsetOk = !!(raw && raw.offset !== null && raw.offset !== undefined && String(raw.offset).trim() !== '' && isFinite(Number(raw.offset)));
    const pOffsetOk = p.offset !== null && p.offset !== undefined && String(p.offset).trim() !== '' && isFinite(Number(p.offset));
    const scale = rawScaleOk ? Number(raw.scale) : (pScaleOk ? Number(p.scale) : 1);
    const offset = rawOffsetOk ? Number(raw.offset) : (pOffsetOk ? Number(p.offset) : 0);
    /* 模板展开点位不在 config.points 中（raw 为空）：回退到点位模型字段，
       保持与后端 readback_quant_step_at 相同的量化容差口径 */
    const ratio = raw ? pointRatioOf(raw)
      : pointRatioOf({ ct_ratio: p.ct, pt_ratio: p.pt, unit: (p.unit && p.unit !== '—') ? p.unit : '' });
    const isVirt = !!(p.virt || p._vp);
    let blockReason = '';
    if(!protoWritable) blockReason = '协议 ' + (proto || '') + ' 不支持写入';
    else if(isVirt) blockReason = '虚拟点位不支持写入';
    else if(formula && !formulaPresetReversible(formula)) blockReason = '该点位使用了自定义计算公式，无法反推原始值，不支持写入';
    else if(p.perm !== 'rw' && p.perm !== 'w') blockReason = '该测点为只读点位，后端写入白名单不允许写入';
    return {
      pid: pid, devKey: devKey, bus: asText(meta.chId || ''), name: asText(p.name || pid), addr: asText(p.addr || '—'),
      type: asText(p.type || '—'), reg: asText(p.reg || '—'),
      cur: asText(p.val === undefined ? '—' : p.val),
      unit: (p.unit && p.unit !== '—') ? asText(p.unit) : '',
      proto: proto,
      protoWritable: protoWritable,
      formula: formula,
      isVirt: isVirt,
      writable: !blockReason,
      blockReason: blockReason,
      scale: scale,
      offset: offset,
      ratio: ratio,
      backendVerify: !!((raw && raw.verify_readback === true) || p.verifyReadback === '1' || p.verifyReadback === true),
      dataType: asText((raw && raw.data_type) || p.rawType || ''),
      min: raw && raw.write_min !== null && raw.write_min !== undefined ? raw.write_min : null,
      max: raw && raw.write_max !== null && raw.write_max !== undefined ? raw.write_max : null
    };
  }
  function openPointWriteModal(targets){
    if(!isLive()){ if(typeof toast === 'function') toast('写值仅在实时模式可用'); return; }
    const listDiv = document.getElementById('ptWriteList');
    const modal = document.getElementById('ptWriteModal');
    if(!listDiv || !modal) return;
    const all = (targets || []).filter(t => t && t.pid);
    if(!all.length){ if(typeof toast === 'function') toast('请先在点位表中选中一个可写测点'); return; }
    if(all.length === 1 && !all[0].writable){
      if(typeof toast === 'function') toast(all[0].blockReason || '该测点不可写');
      return;
    }
    const blocked = all.filter(t => !t.writable);
    if(blocked.length && typeof toast === 'function'){
      const reasons = Array.from(new Set(blocked.map(t => t.blockReason || '不可写'))).slice(0, 2).join('；');
      toast('已跳过 ' + blocked.length + ' 个不可写点位（' + reasons + '）');
    }
    const writable = all.filter(t => t.writable);
    if(!writable.length){
      if(typeof toast === 'function' && !blocked.length) toast('所选点位均为只读点位（后端写入白名单不允许写入）');
      return;
    }
    state.writeGen = (state.writeGen || 0) + 1;
    const subBtn = document.getElementById('ptWriteSubmit');
    if(subBtn){ subBtn.disabled = false; subBtn.textContent = '确认写入'; }
    state.writeTargets = writable;
    document.getElementById('ptWriteTitle').textContent = writable.length > 1 ? ('批量写入点位（' + writable.length + ' 个）') : '写入点位';
    const verifyEl = document.getElementById('ptWriteVerify');
    const backendVerifyAll = writable.every(t => t.backendVerify);
    const backendVerifySome = writable.some(t => t.backendVerify);
    if(verifyEl){
      verifyEl.checked = false;
      /* 全部点位已由后端 verify_readback 校验时，前端勾选不会产生额外读回，直接禁用 */
      verifyEl.disabled = backendVerifyAll;
    }
    const note = document.getElementById('ptWriteNote');
    const verifyHint = backendVerifyAll
      ? ' 所选点位已配置后端 verify_readback，写后由后端自动读回校验，前端不会重复读回。'
      : (backendVerifySome
        ? ' 其中已配置 verify_readback 的点位由后端自动校验；其余点位写后校验默认关闭，勾选后才会额外批量读回一次（占用总线）。'
        : ' 写后校验默认关闭，勾选后才会额外批量读回一次（占用总线）。');
    const baseNote = '向网关下发真实写入（POST /api/point-tools/write）；写值受后端可写白名单与 write_min / write_max 范围约束。'
      + (writable.length > 1 ? ' 批写逐条独立生效、失败不回滚，结果见下方逐条回执。' : '')
      + verifyHint;
    if(note) note.textContent = baseNote;
    /* A5：展示所选点位所在总线的当前负载；偏高时提示优先看缓存值/历史 */
    const writeBuses = Array.from(new Set(writable.map(t => t.bus).filter(Boolean)));
    if(writeBuses.length){
      getBusLoadCached().then(list => {
        /* 弹窗已关闭或已重新打开为另一批点位：丢弃旧回调，避免旧总线提示覆盖新弹窗 */
        if(state.writeTargets !== writable || !modal.classList.contains('open')) return;
        const tip = busLoadTip(list, writeBuses);
        if(note && tip) note.textContent = baseNote + ' ' + tip;
      }).catch(() => {});
    }
    listDiv.innerHTML = writable.map((t, idx) => {
      const ti = writeTypeInfo(t.dataType);
      const typeRange = ti ? (ti.label + ': ' + ti.min + ' ~ ' + ti.max) : '';
      const range = (t.min !== null || t.max !== null)
        ? ((t.min !== null ? t.min : '-∞') + ' ~ ' + (t.max !== null ? t.max : '+∞'))
        : (typeRange ? ('按数据类型范围（' + typeRange + '）') : '后端未限定（按寄存器数据类型范围）');
      return `<div class="pt-write-row" data-wid="${idx}">
        <div class="pt-write-meta">
          <span>点位 <b>${escText(t.name)}</b>（${escText(t.pid)}）</span>
          <span>地址 <b>${escText(t.addr)}</b></span>
          <span>类型 <b>${escText(t.type)}</b></span>
          <span>寄存器 <b>${escText(t.reg)}</b></span>
          <span>当前值 <b>${escText(t.cur)} ${escText(t.unit)}</b></span>
          <span>可写范围 <b>${escText(range)}</b></span>
        </div>
        <div class="fld"><label>写入目标值${t.unit ? '（' + escText(t.unit) + '）' : ''}</label>
          <input class="pt-write-value" data-wid="${idx}" inputmode="decimal" placeholder="请输入数字" autocomplete="off" /></div>
      </div>`;
    }).join('');
    const resDiv = document.getElementById('ptWriteResult');
    if(resDiv) resDiv.innerHTML = '';
    const op = document.getElementById('ptWriteOperator');
    if(op && !op.value) op.value = 'web-ui';
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
    const first = listDiv.querySelector('.pt-write-value');
    if(first) first.focus();
  }
  function closePointWriteModal(){
    state.writeGen = (state.writeGen || 0) + 1;   /* 作废在途写入/回读，避免写回新打开的弹窗 */
    const modal = document.getElementById('ptWriteModal');
    if(modal){ modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); }
    state.writeTargets = [];
  }
  function writeOutcomeText(outcome){
    if(outcome === 'ok') return '成功';
    if(outcome === 'uncertain') return '结果未知（禁止盲目重试）';
    if(outcome === 'failed') return '明确失败（可重试）';
    if(outcome === 'error') return '失败';
    return asText(outcome || '—');
  }
  function writeResultRowHtml(t, item){
    const ok = item && (item.status === 'ok' || item.outcome === 'ok');
    const uncertain = item && item.outcome === 'uncertain';
    const cls = ok ? 'pt-res-ok' : (uncertain ? 'pt-res-warn' : 'pt-res-err');
    const q = item && item.quality !== undefined && item.quality !== null ? asText(item.quality) : '—';
    /* 目标值取提交值（后端失败 / 结果未知条目不回传 value，不能显示成「—」） */
    const val = (t && t.writeValue !== undefined) ? asText(t.writeValue)
      : (item && item.value !== undefined && item.value !== null ? asText(item.value) : '—');
    const msg = item ? asText(item.error || '') : '';
    const rb = item && item.readback !== undefined && item.readback !== null ? fmtVal(item.readback) : '—';
    let vTxt = '未启用';
    let vCls = 'gw-c-94';
    if(item && item.verified === true){ vTxt = '一致'; vCls = 'pt-res-ok'; }
    else if(item && item.verified === false){ vTxt = '未通过'; vCls = 'pt-res-err'; }
    return `<tr><td>${escText(t.name)}<br><span class="gw-c-94">${escText(t.pid)}</span></td>`
      + `<td class="num">${escText(val)}</td>`
      + `<td class="${cls}">${escText(writeOutcomeText(item && item.outcome))}</td>`
      + `<td>${escText(q)}</td><td class="num">${escText(rb)}</td>`
      + `<td class="${vCls}">${escText(vTxt)}</td><td>${escText(msg)}</td></tr>`;
  }
  function readErrorReason(res){
    const code = Number(res && res.code);
    if(code === 4503) return 'offline';   // BUS_OFFLINE
    if(code === 4090) return 'busy';      // BUS_BUSY
    if(code === 3000) return 'decode';    // PROTOCOL
    if(code === 4002) return 'config';    // INVALID_PARAM
    if(code === 2000) return 'io';        // IO
    return 'timeout';
  }
  function updateModelPointFromRead(pid, res){
    /* 手动读取/写后读回的结果比冻结期间缓存的 WS 旧值更新，先丢弃该点旧缓存 */
    if(window.__GwLiveModel && typeof window.__GwLiveModel.forgetPendingRealtime === 'function'){
      window.__GwLiveModel.forgetPendingRealtime(pid);
    }
    const loc = state.pointIndex.get(String(pid));
    if(!loc) return;
    const pt = (devicePoints[loc.devKey] || [])[loc.i];
    if(!pt) return;
    if(res && res.status === 'ok'){
      pt.val = fmtVal(res.value);
      pt.q = mapQuality(res.quality, null);
      pt.qr = '';
    }else{
      pt.q = 'BAD';
      pt.qr = readErrorReason(res);
    }
  }
  /* ---------- A1-A5：调试读防抖限流 / 批量读 / 总线负载提示 ---------- */
  const READ_MIN_INTERVAL_MS = 1000;
  const HIGH_BUS_LOAD_PCT = 60;
  const BUS_LOAD_TTL_MS = 5000;

  function debugReadState(){
    if(!state.debugRead) state.debugRead = { running: [], queue: [], timer: 0, lastStartAt: new Map() };
    if(!Array.isArray(state.debugRead.running)){
      state.debugRead.running = state.debugRead.running ? [state.debugRead.running] : [];
    }
    if(!Array.isArray(state.debugRead.queue)) state.debugRead.queue = [];
    if(!(state.debugRead.lastStartAt instanceof Map)) state.debugRead.lastStartAt = new Map();
    return state.debugRead;
  }
  function busOfDevice(devKey){
    const meta = deviceMeta[devKey] || {};
    return asText(meta.chId || '');
  }
  function busLoadOf(list, bus){
    if(!Array.isArray(list) || !bus) return null;
    return list.find(x => x && asText(x.bus) === asText(bus)) || null;
  }
  async function getBusLoadCached(force){
    if(!state.busLoadCache) state.busLoadCache = { at: 0, list: null, loading: null };
    const cache = state.busLoadCache;
    const now = Date.now();
    if(!force && Array.isArray(cache.list) && (now - cache.at) < BUS_LOAD_TTL_MS) return cache.list;
    if(cache.loading) return cache.loading;
    const gen = state.sessionGen;
    cache.loading = GwApi.getBusLoad().then(list => {
      /* 会话已切换：丢弃旧会话的负载响应，不写回新会话缓存 */
      if(gen !== state.sessionGen) return [];
      state.busLoadCache = { at: Date.now(), list: Array.isArray(list) ? list : [], loading: null };
      return state.busLoadCache.list;
    }).catch(() => {
      if(state.busLoadCache === cache) cache.loading = null;
      return Array.isArray(cache.list) ? cache.list : [];
    });
    return cache.loading;
  }
  /* 读结果提示用：缓存新鲜直接返回；过期则后台刷新但最多等 300ms，避免诊断接口慢拖慢读取回执 */
  function getBusLoadQuick(){
    const cache = state.busLoadCache;
    const now = Date.now();
    if(cache && Array.isArray(cache.list) && (now - cache.at) < BUS_LOAD_TTL_MS) return Promise.resolve(cache.list);
    const p = getBusLoadCached().catch(() => null);
    let timer = 0;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 300); });
    return Promise.race([p, timeout]).finally(() => { if(timer) clearTimeout(timer); });
  }
  function busLoadBrief(list, bus){
    const item = busLoadOf(list, bus);
    if(!item || item.utilization === null || item.utilization === undefined) return null;
    const pct = Math.round(Number(item.utilization));
    if(!isFinite(pct)) return null;
    return { pct: pct, high: pct >= HIGH_BUS_LOAD_PCT, text: '总线 ' + asText(bus) + ' 负载约 ' + pct + '%' };
  }
  function busLoadTip(list, buses){
    const parts = [];
    let high = false;
    (buses || []).forEach(b => {
      const brief = busLoadBrief(list, b);
      if(!brief) return;
      parts.push(brief.text);
      if(brief.high) high = true;
    });
    if(!parts.length) return '';
    return parts.join('；') + (high ? '（负载偏高，立即读写会与采集争用总线时隙，建议优先查看缓存值/历史）' : '');
  }
  function debugReadBuses(req){
    if(!req) return [];
    if(req.kind === 'batch') return req.buses || [];
    return req.bus ? [req.bus] : [];
  }
  function markReadBusy(req, delta){
    if(!req || !req.btn || !req.btn.dataset) return;
    const btn = req.btn;
    const n = Math.max(0, (parseInt(btn.dataset.readBusy || '0', 10) || 0) + delta);
    btn.dataset.readBusy = String(n);
    btn.setAttribute('aria-busy', n > 0 ? 'true' : 'false');
  }
  function settleDebugReq(req, result){
    if(req && req._busyMarked){
      req._busyMarked = false;
      markReadBusy(req, -1);
    }
    if(!req || typeof req._resolve !== 'function') return;
    const fn = req._resolve;
    req._resolve = null;
    try{ fn(result); }catch(e){}
  }
  function reqBusesBusy(L, buses){
    return L.running.some(r => debugReadBuses(r).some(b => buses.indexOf(b) >= 0));
  }
  /* 入队：同总线同时仅 1 个调试读、两次真实读取间隔 >=1s、连续点击合并为最后一次；
     不同总线可并行；返回 Promise（写后读回等内部调用可 await 结果）；noCoalesce 请求不会被后续点击合并/丢弃 */
  function enqueueDebugRead(req){
    const L = debugReadState();
    const buses = debugReadBuses(req);
    let merged = false;
    let queuedBehindRunning = false;
    if(!req.noCoalesce){
      for(let i = L.queue.length - 1; i >= 0; i--){
        const q = L.queue[i];
        if(q && q.noCoalesce) continue;
        const qb = debugReadBuses(q);
        const overlap = qb.some(b => buses.indexOf(b) >= 0);
        if(overlap || (req.kind === 'batch' && q.kind === 'batch')){
          L.queue.splice(i, 1);
          settleDebugReq(q, null);
          merged = true;
        }
      }
      if(L.running.some(r => !r.noCoalesce && debugReadBuses(r).some(b => buses.indexOf(b) >= 0))) queuedBehindRunning = true;
    }
    return new Promise(resolve => {
      req._resolve = resolve;
      markReadBusy(req, 1);
      req._busyMarked = true;
      L.queue.push(req);
      const suffix = '（同一总线同时仅 1 个调试读，最小间隔 ' + (READ_MIN_INTERVAL_MS / 1000) + 's）';
      if(merged && queuedBehindRunning && typeof toast === 'function'){
        toast('当前总线正在读取，已合并为最新一次读取并排队等待' + suffix);
      }else if(merged && typeof toast === 'function'){
        toast('已合并为最新一次读取' + suffix);
      }else if(queuedBehindRunning && typeof toast === 'function'){
        toast('当前总线正在读取，已排队等待执行' + suffix);
      }
      pumpDebugReads();
    });
  }
  function startDebugReq(L, req){
    const buses = debugReadBuses(req);
    const startedAt = Date.now();
    buses.forEach(b => L.lastStartAt.set(b, startedAt));
    L.running.push(req);
    const done = (result) => {
      const idx = L.running.indexOf(req);
      if(idx >= 0) L.running.splice(idx, 1);
      settleDebugReq(req, result);
      pumpDebugReads();
    };
    const run = req.kind === 'batch' ? runDebugBatchRead(req) : runDebugSingleRead(req);
    Promise.resolve(run).catch(err => {
      if(!req.silent && typeof toast === 'function') toast('读取失败：' + ((err && err.message) || '未知错误'));
      return null;
    }).then(done, () => done(null));
  }
  function pumpDebugReads(){
    const L = debugReadState();
    if(!L.queue.length) return;
    if(L.timer){ clearTimeout(L.timer); L.timer = 0; }
    const now = Date.now();
    let nextWait = Infinity;
    const pending = [];
    for(const req of L.queue){
      const buses = debugReadBuses(req);
      if(reqBusesBusy(L, buses)){
        pending.push(req);
        continue;
      }
      let wait = 0;
      buses.forEach(b => {
        const last = L.lastStartAt.get(b) || 0;
        const remain = READ_MIN_INTERVAL_MS - (now - last);
        if(remain > wait) wait = remain;
      });
      if(wait > 0){
        pending.push(req);
        if(wait < nextWait) nextWait = wait;
        continue;
      }
      startDebugReq(L, req);
    }
    L.queue = pending;
    if(pending.length && nextWait !== Infinity){
      L.timer = setTimeout(() => { L.timer = 0; pumpDebugReads(); }, nextWait);
    }
  }
  async function runDebugSingleRead(req){
    const gen = state.sessionGen;
    const pid = req.pid;
    const p = req.point || {};
    try{
      const [res, loadList] = await Promise.all([
        GwApi.readPoint(pid),
        getBusLoadQuick()
      ]);
      if(gen !== state.sessionGen) return null;
      if(res && res.status === 'ok'){
        updateModelPointFromRead(pid, res);
        const unit = (p.unit && p.unit !== '—') ? (' ' + p.unit) : '';
        const tip = busLoadTip(loadList, [req.bus]);
        if(typeof toast === 'function') toast('读取成功：' + (p.name || pid) + ' = ' + fmtVal(res.value) + unit + '（质量 ' + asText(res.quality || 'good') + '）' + (tip ? '；' + tip : ''));
      }else{
        updateModelPointFromRead(pid, res);
        const catHint = (res && res.category === 'device') ? '，请检查设备与总线链路'
          : ((res && res.category === 'client') ? '，请检查点位配置'
          : ((res && res.category === 'server') ? '，请查看网关运行日志' : ''));
        const retryHint = (res && res.retryable === true) ? '（可重试）' : '';
        if(typeof toast === 'function') toast('读取失败：' + (asText(res && res.error) || '未知错误') + catHint + retryHint);
      }
      return res;
    }catch(err){
      if(gen === state.sessionGen && typeof toast === 'function') toast('读取失败：' + ((err && err.message) || '未知错误'));
      return null;
    }finally{
      if(gen === state.sessionGen){
        if(typeof applyPointRuntime === 'function') applyPointRuntime();
        try{ await refreshStatus(); }catch(e){}
      }
    }
  }
  async function runDebugBatchRead(req){
    const gen = state.sessionGen;
    const ids = req.ids || [];
    const silent = !!req.silent;
    try{
      const [rb, loadList] = await Promise.all([
        GwApi.readPoints(ids),
        silent ? Promise.resolve(null) : getBusLoadQuick()
      ]);
      if(gen !== state.sessionGen) return null;
      if(!rb || !Array.isArray(rb.results)) return null;
      const list = rb.results;
      let okN = 0;
      let failN = 0;
      list.forEach(item => {
        if(!item) return;
        updateModelPointFromRead(asText(item.point_id), item);
        if(item.status === 'ok') okN++; else failN++;
      });
      if(!silent){
        const tip = busLoadTip(loadList, req.buses || []);
        if(typeof toast === 'function') toast('批量读取完成：成功 ' + okN + ' 条' + (failN ? '，失败 ' + failN + ' 条' : '') + '（共 ' + ids.length + ' 个测点）' + (tip ? '；' + tip : ''));
      }
      return list;
    }catch(err){
      if(gen === state.sessionGen && !silent && typeof toast === 'function') toast('批量读取失败：' + ((err && err.message) || '未知错误'));
      return null;
    }finally{
      if(!silent && gen === state.sessionGen){
        if(typeof applyPointRuntime === 'function') applyPointRuntime();
        try{ await refreshStatus(); }catch(e){}
      }
    }
  }
  /* 幂等键只与「本次写入内容（有序 writes）+ operator」绑定：
     相同内容重试复用同一个 key（服务端对已生效/结果未知的响应做重放，避免重复下发）；
     内容或操作人变了自动换新 key；明确成功后清空，下一次显式写入视为新动作。 */
  function writeRequestSig(writes, operator){
    try{ return JSON.stringify({ writes: writes, operator: operator || '' }); }
    catch(e){ return ''; }
  }
  function pendingWriteKey(writes, operator){
    const sig = writeRequestSig(writes, operator);
    if(!state.writePending || state.writePending.sig !== sig){
      state.writePending = { sig: sig, key: 'web-ui-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10) };
    }
    return state.writePending.key;
  }
  function releaseWritePending(key){
    /* 只释放仍属于本次请求的幂等键；另一在途请求内容变化后可能已替换为新的 key */
    if(state.writePending && state.writePending.key === key) state.writePending = null;
  }
  async function submitPointWrite(){
    const targets = state.writeTargets || [];
    if(!targets.length){ closePointWriteModal(); return; }
    const gen = state.writeGen;
    const btn = document.getElementById('ptWriteSubmit');
    const resDiv = document.getElementById('ptWriteResult');
    const verifyEl = document.getElementById('ptWriteVerify');
    const verifyOn = !!(verifyEl && verifyEl.checked);
    if(btn && btn.disabled) return;
    const writes = [];
    for(let i = 0; i < targets.length; i++){
      const inp = document.querySelector('#ptWriteList .pt-write-value[data-wid="' + i + '"]');
      const raw = inp ? String(inp.value).trim() : '';
      const num = Number(raw);
      if(raw === '' || !isFinite(num)){
        if(inp){ inp.classList.add('bad'); inp.focus(); }
        if(typeof toast === 'function') toast('第 ' + (i + 1) + ' 行「' + targets[i].name + '」请输入合法数字');
        return;
      }
      const t = targets[i];
      if((t.min !== null && num < Number(t.min)) || (t.max !== null && num > Number(t.max))){
        if(inp){ inp.classList.add('bad'); inp.focus(); }
        const rng = (t.min !== null ? t.min : '-∞') + ' ~ ' + (t.max !== null ? t.max : '+∞');
        if(typeof toast === 'function') toast('第 ' + (i + 1) + ' 行「' + t.name + '」超出可写范围（' + rng + '）');
        return;
      }
      const ti = writeTypeInfo(t.dataType);
      if(ti && (num < ti.min || num > ti.max)){
        if(inp){ inp.classList.add('bad'); inp.focus(); }
        if(typeof toast === 'function') toast('第 ' + (i + 1) + ' 行「' + t.name + '」超出数据类型范围（' + ti.label + ': ' + ti.min + ' ~ ' + ti.max + '）');
        return;
      }
      if(inp) inp.classList.remove('bad');
      targets[i].writeValue = num;
      writes.push({ id: targets[i].pid, value: num });
    }
    const operator = ((document.getElementById('ptWriteOperator') || {}).value || '').trim() || 'web-ui';
    const key = pendingWriteKey(writes, operator);
    if(btn){ btn.disabled = true; btn.textContent = '写入中…'; }
    if(resDiv) resDiv.innerHTML = '<div class="fp-hint">正在向网关下发写入请求…</div>';
    let resultItems = null;
    try{
      const res = await GwApi.writePoints(writes, operator, key);
      /* 幂等键生命周期属于服务端结果，不随弹窗 UI 代际失效：仅释放仍属于本次请求的 key */
      if(res && (res.status === 'ok' || res.retryable === true)) releaseWritePending(key);
      if(gen !== state.writeGen) return;
      const results = (res && Array.isArray(res.results)) ? res.results : [];
      resultItems = targets.map(t => {
        const hit = results.find(r => r && (asText(r.point_id) === t.pid));
        return hit || { point_id: t.pid, status: 'error', outcome: 'failed', error: '后端未返回该点位结果' };
      });
      /* A4：写后校验按需开启——只对后端未做读回校验（verified 缺失）的成功点位，
         通过调试读限流队列执行一次批量读回；后端已 verify_readback 的条目不重复读 */
      let verifyNote = '';
      if(verifyOn){
        const needTargets = targets.filter((t, idx) => {
          const it = resultItems[idx];
          return it && it.status === 'ok' && (it.verified === undefined || it.verified === null);
        });
        const needIds = needTargets.map(t => asText(t.pid)).filter(Boolean);
        if(needIds.length){
          const verifyBuses = Array.from(new Set(needTargets.map(t => t.bus).filter(Boolean)));
          const rlist = await enqueueDebugRead({
            kind: 'batch', ids: needIds, buses: verifyBuses, silent: true, noCoalesce: true
          });
          if(gen !== state.writeGen) return;
          if(!Array.isArray(rlist)){
            verifyNote = '写后读回校验已取消或失败';
          }else{
            const byId = new Map(rlist.map(r => [asText(r && r.point_id), r]));
            resultItems = resultItems.map((it, idx) => {
              if(!it || it.status !== 'ok' || (it.verified !== undefined && it.verified !== null)) return it;
              const hit = byId.get(asText(it.point_id));
              if(!hit){
                return Object.assign({}, it, {
                  verified: false,
                  error: (it.error ? it.error + '；' : '') + '写后读回缺少结果'
                });
              }
              const t = targets[idx] || {};
              if(hit.status === 'ok'){
                const target = Number(t.writeValue);
                const back = Number(hit.value);
                /* 与后端 probe_point_readback 同口径：质量必须为 Good，按量化容差比对 */
                if(mapQuality(hit.quality, null) !== 'GOOD'){
                  return Object.assign({}, it, {
                    readback: hit.value,
                    verified: false,
                    error: (it.error ? it.error + '；' : '') + '写后读回质量非 Good（' + asText(hit.quality || '—') + '）'
                  });
                }
                const tol = writeReadbackTolerance(t, target);
                const consistent = isFinite(target) && isFinite(back) && Math.abs(back - target) <= tol;
                return Object.assign({}, it, { readback: hit.value, verified: consistent });
              }
              return Object.assign({}, it, {
                readback: null,
                verified: false,
                error: (it.error ? it.error + '；' : '') + '写后读回失败：' + asText(hit.error || '未知错误')
              });
            });
          }
        }
      }
      const okN = res && typeof res.succeeded === 'number' ? res.succeeded : resultItems.filter(x => x.status === 'ok').length;
      const failN = res && typeof res.failed === 'number' ? res.failed : (resultItems.length - okN);
      const uncN = res && typeof res.uncertain === 'number' ? res.uncertain : 0;
      const verifyN = resultItems.filter(x => x && x.verified === true).length;
      const verifyFailN = resultItems.filter(x => x && x.verified === false).length;
      /* 全部成功 / 全部明确失败（后端不缓存）才结束本次幂等键；部分成功或含结果未知时保留 key，
         相同内容再次提交由服务端重放首次回执，不会把已成功的条目重复下发 */
      let html = `<div class="gw-write-summary"><b>写入回执：</b>成功 ${okN} 条`
        + (failN ? `，未确认 ${failN} 条` : '') + (uncN ? `（其中结果未知 ${uncN} 条，禁止盲目重试，请先读回核实）` : '')
        + (verifyN || verifyFailN ? `，写后校验通过 ${verifyN} 条` + (verifyFailN ? `、未通过 ${verifyFailN} 条` : '') : '')
        + (res && res.retryable === true ? '，本次可安全重试' : '') + '</div>'
        + (verifyNote ? `<div class="modal-note gw-notice-warn">${escText(verifyNote)}</div>` : '')
        + '<div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>点位</th><th>目标值</th><th>结果</th><th>质量</th><th>读回值</th><th>写后校验</th><th>说明</th></tr></thead><tbody>'
        + targets.map((t, i) => writeResultRowHtml(t, resultItems[i])).join('')
        + '</tbody></table></div>';
      if(resDiv) resDiv.innerHTML = html;
      if(typeof toast === 'function') toast('写入完成：成功 ' + okN + ' 条' + (uncN ? '，结果未知 ' + uncN + ' 条（禁止盲目重试）' : (failN ? '，失败 ' + failN + ' 条' : '')));
    }catch(err){
      const code = err && err.code;
      const msg = (err && err.message) || '未知错误';
      /* 超时 / 网络中断：请求可能已送达并执行，按「结果未知」处理，禁止当作明确失败盲目重试 */
      const transportUnknown = code === 'E_TIMEOUT' || code === 'E_NETWORK';
      const uncertain = code === 5102 || transportUnknown;
      /* 只有结果未知保留幂等键等待重放核实；明确拒绝 / 冲突 / 失败仅释放本次请求的 key */
      if(!uncertain) releaseWritePending(key);
      if(gen !== state.writeGen) return;
      const categoryText = (err && err.categoryText) || '';
      const retryable = !!(err && err.retryable === true) && !uncertain;
      const detailText = (err && err.detailText) || '';
      resultItems = targets.map(t => ({
        point_id: t.pid, status: 'error', outcome: uncertain ? 'uncertain' : 'failed', error: msg
      }));
      if(resDiv){
        resDiv.innerHTML = `<div class="modal-note ${uncertain ? 'gw-notice-warn' : 'gw-notice-err'}">`
          + `<b>${uncertain ? '写入结果未知' : '写入失败'}</b>（${escText(code === undefined ? '' : code)}）：${escText(msg)}`
          + (uncertain ? '<br>写入结果未知：设备可能已执行，禁止盲目重复写入，请先「读取」核实当前值。'
            + (transportUnknown ? '<br>请求超时或网络中断，相同内容再次提交会复用幂等键，由服务端重放首次结果。' : '') : '')
          + (code === 4011 ? '<br>写入值超出后端 write_min / write_max 允许范围。' : '')
          + (categoryText ? '<br>分类：' + escText(categoryText) : '')
          + (retryable ? '<br>该错误可安全重试。' : ((err && err.retryable === false && !uncertain) ? '<br>请修正后再提交，勿原样重复发送。' : ''))
          + (detailText ? '<br>细节：' + escText(detailText) : '')
          + '</div>';
      }
      if(typeof toast === 'function') toast(uncertain
        ? (transportUnknown ? '请求超时/网络中断：写入结果未知，禁止盲目重试，请先读回核实' : '写入结果未知（5102），禁止盲目重试，请先读回核实')
        : ('写入失败：' + msg + (retryable ? '（可重试）' : '')));
    }
    if(gen !== state.writeGen) return;
    if(btn){ btn.disabled = false; btn.textContent = '确认写入'; }
    await refreshStatus();
    if(gen !== state.writeGen) return;
    if(typeof applyPointRuntime === 'function') applyPointRuntime();
  }
  function doLivePointWrite(){
    if(!isLive()){ if(typeof toast === 'function') toast('写值仅在实时模式可用'); return; }
    const sel = selectedPointRow();
    if(!sel){ if(typeof toast === 'function') toast('请先在点位表中选中一个可写测点'); return; }
    openPointWriteModal([writeTargetOf(sel.devKey, sel.p)]);
  }
  /* A1：默认展示缓存值/历史，仅点击“读取”时才发起现场读取；A2：经统一限流队列防抖/合并 */
  function doLivePointRead(btn){
    if(!isLive()){ if(typeof toast === 'function') toast('立即读取仅在实时模式可用'); return; }
    const sel = selectedPointRow();
    if(!sel){ if(typeof toast === 'function') toast('请先在点位表中选中一个测点'); return; }
    const p = sel.p;
    enqueueDebugRead({
      kind: 'single',
      pid: asText(p.pid),
      bus: busOfDevice(sel.devKey),
      point: p,
      btn: btn
    });
  }
  /* A3：批量立即读取勾选测点（POST /api/point-tools/read，按总线合并事务，少用逐点读） */
  function doLiveBatchRead(btn){
    if(!isLive()){ if(typeof toast === 'function') toast('批量读取仅在实时模式可用'); return; }
    const selDev = (document.querySelector('#tree .tree-row.dev.sel') || {}).dataset;
    let targets = [];
    if(selDev && selDev.dev && typeof pointSelectedObjects === 'function'){
      try{ targets = pointSelectedObjects(selDev.dev) || []; }catch(e){ targets = []; }
    }
    const ids = [];
    const seen = new Set();
    targets.forEach(p => {
      if(!p || p.virt || p._vp) return;
      const id = asText(p.pid);
      if(id && !seen.has(id)){ seen.add(id); ids.push(id); }
    });
    if(!ids.length){
      if(typeof toast === 'function') toast('请先在点位表中勾选要读取的测点（批量读取按总线合并事务，比逐点读取更省总线时隙）');
      return;
    }
    const bus = (selDev && selDev.dev) ? busOfDevice(selDev.dev) : '';
    enqueueDebugRead({
      kind: 'batch',
      ids: ids,
      buses: bus ? [bus] : [],
      btn: btn
    });
  }
  function setupWriteModal(){
    if(state.writeBound || typeof document === 'undefined') return;
    state.writeBound = true;
    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if(el) el.addEventListener('click', fn);
    };
    bind('ptWriteSubmit', submitPointWrite);
    bind('ptWriteClose', closePointWriteModal);
    bind('ptWriteX', closePointWriteModal);
    const modal = document.getElementById('ptWriteModal');
    if(modal) modal.addEventListener('click', e => { if(e.target === modal) closePointWriteModal(); });
    /* 回收站 */
    bind('ptTrashClose', closeTrashModal);
    bind('ptTrashX', closeTrashModal);
    bind('ptTrashRefresh', () => loadTrashList());
    bind('ptTrashPurgeAll', async () => {
      if(!(await gwConfirm('确定清空回收站？回收站内的点位将被彻底删除，无法恢复。', {title:'清空回收站', danger:true, okText:'清空'}))) return;
      try{ await GwApi.purgeAllTrash(); if(typeof toast === 'function') toast('回收站已清空'); await loadTrashList(); }
      catch(err){ if(typeof toast === 'function') toast('清空回收站失败：' + ((err && err.message) || '未知错误')); }
    });
    const trashModal = document.getElementById('ptTrashModal');
    if(trashModal){
      trashModal.addEventListener('click', e => { if(e.target === trashModal) closeTrashModal(); });
      const listEl = document.getElementById('ptTrashList');
      if(listEl) listEl.addEventListener('click', async e => {
        const b = e.target.closest('button[data-trash-act]');
        if(!b) return;
        const id = b.dataset.id || '';
        const act = b.dataset.trashAct;
        if(!id) return;
        if(b.disabled) return;
        b.disabled = true;
        try{
          if(act === 'restore'){
            await GwApi.restorePoint(id);
            if(typeof toast === 'function') toast('已恢复点位到网关配置');
            await pullAll();
          }else if(act === 'purge'){
            if(!(await gwConfirm('确定彻底删除该回收站点位？此操作不可恢复。', {title:'彻底删除点位', danger:true, okText:'彻底删除'}))){ b.disabled = false; return; }
            await GwApi.purgeTrashPoint(id);
            if(typeof toast === 'function') toast('已彻底删除回收站点位');
          }
        }catch(err){
          if(typeof toast === 'function') toast((act === 'restore' ? '恢复失败：' : '彻底删除失败：') + ((err && err.message) || '未知错误'));
        }
        await loadTrashList();
      });
    }
    /* 批量工具 */
    bind('ptToolsClose', closeToolsModal);
    bind('ptToolsX', closeToolsModal);
    const toolsModal = document.getElementById('ptToolsModal');
    if(toolsModal) toolsModal.addEventListener('click', e => { if(e.target === toolsModal) closeToolsModal(); });
    bind('ptFrSearch', doFindReplaceSearch);
    bind('ptFrApply', doFindReplaceApply);
    bind('ptOffApply', doOffsetApply);
    bind('ptCloneApply', doCloneApply);
    const srcSel = document.getElementById('ptCloneSrc');
    if(srcSel) srcSel.addEventListener('change', () => {
      $$('#ptCloneTargets input[type="checkbox"]').forEach(cb => { cb.disabled = cb.value === srcSel.value; if(cb.disabled) cb.checked = false; });
    });
  }
  /* 回收站 */
  function openTrashModal(){
    if(!isLive()){ if(typeof toast === 'function') toast('回收站仅在实时模式可用'); return; }
    const modal = document.getElementById('ptTrashModal');
    if(!modal) return;
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
    loadTrashList();
  }
  function closeTrashModal(){
    const modal = document.getElementById('ptTrashModal');
    if(modal){ modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); }
  }
  async function loadTrashList(){
    const box = document.getElementById('ptTrashList');
    if(!box) return;
    box.innerHTML = '<div class="fp-hint">正在读取回收站（GET /api/point-trash）…</div>';
    try{
      const list = await GwApi.getPointTrash();
      const arr = Array.isArray(list) ? list : [];
      if(!arr.length){
        box.innerHTML = '<div class="fp-empty">回收站为空：删除点位后会进入这里，可恢复或彻底删除。</div>';
        return;
      }
      box.innerHTML = '<div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>点位名称</th><th>点位 ID</th><th>设备 / 总线</th><th>地址</th><th>删除时间</th><th>操作</th></tr></thead><tbody>'
        + arr.map(en => {
          const p = en.point || {};
          const dt = en.deleted_at_ms ? new Date(Number(en.deleted_at_ms)) : null;
          const ts = dt ? (dt.toLocaleDateString('zh-CN') + ' ' + dt.toLocaleTimeString('zh-CN', {hour12:false})) : '—';
          return `<tr><td>${escText(p.name || p.id || '—')}</td><td>${escText(p.id || '—')}</td>`
            + `<td>${escText(p.device_id || '未绑定')} / ${escText(p.bus || '—')}</td><td>${escText(p.address || '—')}</td><td>${escText(ts)}</td>`
            + `<td class="gw-nowrap"><button class="btn-light" type="button" data-trash-act="restore" data-id="${escText(p.id || '')}">恢复</button> `
            + `<button class="btn-light danger" type="button" data-trash-act="purge" data-id="${escText(p.id || '')}">彻底删除</button></td></tr>`;
        }).join('') + '</tbody></table></div>';
    }catch(err){
      box.innerHTML = '<div class="fp-empty">读取回收站失败：' + escText((err && err.message) || '未知错误') + '</div>';
    }
  }
  /* 批量工具 */
  function openToolsModal(){
    if(!isLive()){ if(typeof toast === 'function') toast('批量工具仅在实时模式可用'); return; }
    const modal = document.getElementById('ptToolsModal');
    if(!modal) return;
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
    const resBox = document.getElementById('ptFrResults');
    if(resBox) resBox.innerHTML = '';
    /* 载入克隆设备名单 */
    GwApi.getCloneDevices().then(list => {
      const devs = Array.isArray(list) ? list : [];
      const src = document.getElementById('ptCloneSrc');
      const targets = document.getElementById('ptCloneTargets');
      if(src){
        src.innerHTML = devs.length
          ? devs.map(d => `<option value="${escText(d.id)}">${escText(d.name || d.id)}（${Number(d.point_count) || 0} 个点位）</option>`).join('')
          : '<option value="">暂无直配点位设备</option>';
      }
      if(targets){
        targets.innerHTML = devs.length
          ? devs.map(d => `<label><input type="checkbox" value="${escText(d.id)}" /> ${escText(d.name || d.id)}（${Number(d.point_count) || 0}）</label>`).join('')
          : '<span class="gw-c-94">后端未返回可克隆设备（模板展开点位不属于设备直配点位，无法克隆）</span>';
        const cur = src ? src.value : '';
        targets.querySelectorAll('input[type="checkbox"]').forEach(cb => { if(cb.value === cur) cb.disabled = true; });
      }
    }).catch(err => {
      if(typeof toast === 'function') toast('读取设备名单失败：' + ((err && err.message) || '未知错误'));
    });
  }
  function closeToolsModal(){
    const modal = document.getElementById('ptToolsModal');
    if(modal){ modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); }
  }
  async function doFindReplaceSearch(){
    const kw = ((document.getElementById('ptFrKeyword') || {}).value || '').trim();
    const scope = ((document.getElementById('ptFrScope') || {}).value || 'all');
    const box = document.getElementById('ptFrResults');
    if(!box) return;
    if(!kw){ box.innerHTML = '<div class="fp-hint">请输入查找关键字</div>'; return; }
    box.innerHTML = '<div class="fp-hint">正在搜索…</div>';
    try{
      const list = await GwApi.findReplaceSearch(kw, scope);
      const arr = Array.isArray(list) ? list : [];
      if(!arr.length){ box.innerHTML = '<div class="fp-hint">没有匹配「' + escText(kw) + '」的点位字段</div>'; return; }
      box.innerHTML = arr.map((r, i) => `<label class="pt-fr-item gw-flex-only">`
        + `<input type="checkbox" data-fr-id="${escText(r.id)}" data-fr-field="${escText(r.field)}" />`
        + `<span class="pt-fr-main" title="${escText(r.device_name + ' / ' + r.point_name + ' / ' + r.old_value)}">`
        + `<b>${escText(r.point_name)}</b> <span class="gw-c-64">(${escText(r.id)})</span> · ${escText(({name:'名称',address:'地址',unit:'单位'})[r.field] || r.field)}：${escText(r.old_value)}</span></label>`).join('');
    }catch(err){
      box.innerHTML = '<div class="fp-empty">搜索失败：' + escText((err && err.message) || '未知错误') + '</div>';
    }
  }
  function toolsCheckedEntries(){
    return Array.from(document.querySelectorAll('#ptFrResults input[type="checkbox"]:checked')).map(cb => ({
      id: cb.dataset.frId || '', field: cb.dataset.frField || ''
    })).filter(x => x.id);
  }
  function toolsCheckedIdsWithTable(){
    const ids = new Set(toolsCheckedEntries().map(x => x.id));
    const selDev = (document.querySelector('#tree .tree-row.dev.sel') || {}).dataset;
    if(selDev && selDev.dev && typeof pointSelectedObjects === 'function'){
      try{
        pointSelectedObjects(selDev.dev).forEach(p => { if(p && p.pid && !p.virt && !p._backendExpanded) ids.add(p.pid); });
      }catch(e){}
    }
    return Array.from(ids);
  }
  async function doFindReplaceApply(){
    const entries = toolsCheckedEntries();
    if(!entries.length){ if(typeof toast === 'function') toast('请先搜索并勾选要替换的结果'); return; }
    const from = ((document.getElementById('ptFrFrom') || {}).value || '');
    const to = ((document.getElementById('ptFrTo') || {}).value || '');
    if(!from){ if(typeof toast === 'function') toast('查找文本 from 不能为空'); return; }
    if(!(await gwConfirm('将对 ' + entries.length + ' 条匹配结果执行替换并热重载网关配置，确定继续？', {title:'查找替换', okText:'执行替换'}))) return;
    const byField = new Map();
    entries.forEach(e => {
      if(!byField.has(e.field)) byField.set(e.field, []);
      if(byField.get(e.field).indexOf(e.id) < 0) byField.get(e.field).push(e.id);
    });
    try{
      let total = 0;
      for(const [field, ids] of byField){
        const res = await GwApi.findReplaceApply(ids, field, from, to);
        total += (res && Number(res.updated)) || 0;
      }
      if(typeof toast === 'function') toast('已替换 ' + total + ' 处（已热重载）');
      await pullAll();
      if(typeof toast === 'function' && total === 0) toast('没有字段包含查找文本，未发生替换');
    }catch(err){
      if(typeof toast === 'function') toast('查找替换失败：' + ((err && err.message) || '未知错误'));
    }
  }
  async function doOffsetApply(){
    const ids = toolsCheckedIdsWithTable();
    if(!ids.length){ if(typeof toast === 'function') toast('请先勾选要偏移的点位（搜索结果或点位表勾选）'); return; }
    const raw = ((document.getElementById('ptOffDelta') || {}).value || '').trim();
    const delta = Number(raw);
    if(raw === '' || !isFinite(delta) || Math.round(delta) !== delta){ if(typeof toast === 'function') toast('偏移量必须是整数（可正可负）'); return; }
    if(!(await gwConfirm('将对 ' + ids.length + ' 个点位执行地址偏移 ' + (delta >= 0 ? '+' : '') + delta + ' 并热重载，确定继续？', {title:'地址偏移', okText:'执行偏移'}))) return;
    try{
      const res = await GwApi.applyOffset(ids, delta);
      if(typeof toast === 'function') toast('地址偏移完成：实际更新 ' + ((res && res.updated) || 0) + ' 个点位');
      await pullAll();
    }catch(err){
      if(typeof toast === 'function') toast('地址偏移失败：' + ((err && err.message) || '未知错误'));
    }
  }
  async function doCloneApply(){
    const src = ((document.getElementById('ptCloneSrc') || {}).value || '');
    const targets = Array.from(document.querySelectorAll('#ptCloneTargets input[type="checkbox"]:checked')).map(cb => cb.value).filter(Boolean);
    const suffix = ((document.getElementById('ptCloneSuffix') || {}).value || '').trim();
    if(!src){ if(typeof toast === 'function') toast('请选择源设备'); return; }
    if(!targets.length){ if(typeof toast === 'function') toast('请勾选至少一个目标设备'); return; }
    if(!(await gwConfirm('将把源设备的直配点位克隆到 ' + targets.length + ' 台目标设备并热重载，确定继续？', {title:'克隆点位', okText:'执行克隆'}))) return;
    try{
      const res = await GwApi.applyClone(src, targets, suffix);
      if(typeof toast === 'function') toast('克隆完成：新增 ' + ((res && res.total) || 0) + ' 个点位');
      await pullAll();
    }catch(err){
      if(typeof toast === 'function') toast('克隆失败：' + ((err && err.message) || '未知错误'));
    }
  }
  /* 虚拟点位保存 / 删除（供点位抽屉调用；成功后会整包刷新模型） */
  async function saveVirtualPoint(devId, p, isNew){
    if(!isLive()) return false;
    const pid = asText(p.pid);
    if(!pid) throw new Error('虚拟点位 ID 不能为空');
    const formula = frontFormulaToBackend(devId, p.expr, p.srcs);
    const prev = state.virtualPoints.get(pid) || {};
    const payload = {
      id: pid,
      name: asText(p.name || pid),
      device_id: (devId.indexOf('__') === 0 ? null : devId),
      formula: formula,
      unit: (p.unit === '—' ? '' : asText(p.unit)),
      decimals: (prev.decimals !== undefined && prev.decimals !== null) ? Number(prev.decimals) : 2,
      enabled: p.en !== false
    };
    if(isNew) await GwApi.createVirtualPoint(payload);
    else await GwApi.updateVirtualPoint(pid, payload);
    await pullAll();
    if(typeof toast === 'function') toast('虚拟点位「' + payload.name + '」已保存到网关（公式 ' + formula + '）');
    return true;
  }
  async function deleteVirtualPoints(ids){
    if(!isLive()) return false;
    const list = (ids || []).filter(Boolean);
    if(!list.length) return false;
    for(const id of list) await GwApi.deleteVirtualPoint(id);
    await pullAll();
    if(typeof toast === 'function') toast('已删除 ' + list.length + ' 个虚拟点位');
    return true;
  }
  function setupLiveWrite(){
    const add = (id, fn, title, show) => {
      const btn = document.getElementById(id);
      if(!btn) return;
      if(show) btn.hidden = false;
      if(title) btn.title = title;
      if(btn.dataset.liveBound === '1') return;
      btn.dataset.liveBound = '1';
      btn.addEventListener('click', fn);
    };
    add('drawerWrite', () => doLivePointWrite(), '打开写值弹窗，向网关写入当前选中点位的值（POST /api/point-tools/write）', true);
    add('pointWriteItem', () => doLivePointWrite(), '打开写值弹窗，向网关写入当前选中点位的值（POST /api/point-tools/write）', true);
    add('drawerRead', () => doLivePointRead(document.getElementById('drawerRead')), '立即读取当前选中点位的实时值（默认展示缓存值；仅点击时发起现场采集，会占用一次南向总线事务；同总线同时 1 个、最小间隔 1s）', true);
    add('batchReadItem', () => doLiveBatchRead(document.getElementById('batchReadItem')), '批量立即读取勾选测点（POST /api/point-tools/read，一次按总线合并事务，比逐点读取更省总线时隙）', true);
    add('batchWriteItem', () => {
      const selDev = (document.querySelector('#tree .tree-row.dev.sel') || {}).dataset;
      let targets = [];
      if(selDev && selDev.dev && typeof pointSelectedObjects === 'function'){
        try{ targets = pointSelectedObjects(selDev.dev).map(p => writeTargetOf(selDev.dev, p)); }catch(e){ targets = []; }
      }
      if(!targets.length){ if(typeof toast === 'function') toast('请先在点位表中勾选要写入的测点'); return; }
      openPointWriteModal(targets);
    }, '批量写入勾选的可写点位', true);
    add('pointTrashItem', openTrashModal, '查看已删除点位回收站并恢复', true);
    add('batchToolsItem', openToolsModal, '批量查找替换 / 地址偏移 / 克隆设备点位', true);
    setupWriteModal();
  }
  /* P1-C：审计日志查询弹窗（系统页「查看审计日志」入口） */
  function openAuditModal(){
    if(!isLive()){ if(typeof toast === 'function') toast('审计日志仅在实时模式可用'); return; }
    const modal = document.getElementById('auditModal');
    if(!modal) return;
    modal.classList.add('open');
    modal.setAttribute('aria-hidden', 'false');
    runAuditQuery();
  }
  function closeAuditModal(){
    const modal = document.getElementById('auditModal');
    if(modal){ modal.classList.remove('open'); modal.setAttribute('aria-hidden', 'true'); }
  }
  async function runAuditQuery(){
    const box = document.getElementById('auditList');
    const hint = document.getElementById('auditHint');
    if(!box) return;
    const action = ((document.getElementById('auditAction') || {}).value || '').trim();
    const target = ((document.getElementById('auditTarget') || {}).value || '').trim();
    const source = ((document.getElementById('auditSource') || {}).value || '').trim();
    let limit = parseInt(((document.getElementById('auditLimit') || {}).value || '200'), 10);
    if(!isFinite(limit) || limit < 1) limit = 200;
    if(limit > 1000) limit = 1000;
    const q = { limit: limit };
    if(action) q.action = action;
    if(target) q.target = target;
    if(source) q.source = source;
    box.innerHTML = '<div class="fp-hint">正在查询审计日志…</div>';
    try{
      const res = await GwApi.getAuditLogs(q);
      const rows = (res && Array.isArray(res.logs)) ? res.logs : (Array.isArray(res) ? res : []);
      if(!rows.length){
        box.innerHTML = '<div class="fp-empty">没有匹配的审计记录</div>';
        if(hint) hint.textContent = '按条件共 0 条';
        return;
      }
      box.innerHTML = '<div class="pt-table-wrap gw-maxh340"><table class="pt-table"><thead><tr><th>时间</th><th>操作类型</th><th>对象</th><th>详情</th><th>来源</th></tr></thead><tbody>'
        + rows.map(r => {
          const d = r.ts ? new Date(Number(r.ts)) : null;
          const ts = d ? (d.toLocaleDateString('zh-CN') + ' ' + d.toLocaleTimeString('zh-CN', {hour12:false})) : '—';
          return `<tr><td class="gw-nowrap">${escText(ts)}</td><td>${escText(r.action || '—')}</td>`
            + `<td>${escText(r.target || '—')}</td><td class="gw-break">${escText(r.detail || '')}</td><td>${escText(r.source || '—')}</td></tr>`;
        }).join('') + '</tbody></table></div>';
      if(hint) hint.textContent = '返回 ' + rows.length + ' 条（limit=' + limit + '，服务端硬上限 1000；按条件子串过滤）' + (rows.length >= limit ? ' · 已达上限，可缩小条件' : '');
    }catch(err){
      box.innerHTML = '<div class="fp-empty">查询审计日志失败：' + escText((err && err.message) || '未知错误') + '</div>';
      if(hint) hint.textContent = '';
    }
  }
  function setupAuditModal(){
    if(state.auditBound || typeof document === 'undefined') return;
    state.auditBound = true;
    const bind = (id, fn) => { const el = document.getElementById(id); if(el) el.addEventListener('click', fn); };
    bind('auditSearch', runAuditQuery);
    bind('auditClose', closeAuditModal);
    bind('auditX', closeAuditModal);
    const modal = document.getElementById('auditModal');
    if(modal) modal.addEventListener('click', e => { if(e.target === modal) closeAuditModal(); });
  }

  /* ---------- Step 5：总线采集暂停 / 恢复（映射连接 / 开始调试 / 停止调试按钮） ---------- */

  window.__GwLiveOps = { escText, selectedPointRow, writeTargetOf, openPointWriteModal, closePointWriteModal, writeOutcomeText, writeResultRowHtml, updateModelPointFromRead, getBusLoadCached, busLoadTip, debugReadState, enqueueDebugRead, doLivePointWrite, doLivePointRead, doLiveBatchRead, setupWriteModal, openTrashModal, closeTrashModal, loadTrashList, openToolsModal, closeToolsModal, doFindReplaceSearch, toolsCheckedEntries, toolsCheckedIdsWithTable, doFindReplaceApply, doOffsetApply, doCloneApply, saveVirtualPoint, deleteVirtualPoints, setupLiveWrite, openAuditModal, closeAuditModal, runAuditQuery, setupAuditModal, writeRequestSig, pendingWriteKey, releaseWritePending, submitPointWrite };
})();