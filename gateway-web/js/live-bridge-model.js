/* live 适配桥：模型构建 / 实时值 / 状态轮询（拆分自 live-bridge.js） */
(function(){
  'use strict';
  if(typeof GwApi === 'undefined') return;
  const state = window.__GwLiveState;
  const POLL_MS = 10000;
  /* 实时刷新暂停期间按 point_id 暂存最新一批推送，恢复时一次性补应用（只保留每点最新值） */
  const pendingRealtime = new Map();
  const { isLive, sessionValid, asText, protocolLabel, protocolCode, isNativeProtocolCode, canonByteOrder, fallbackLabel, parityLabel, mapType, regOf, fmtVal, mapQuality, mapReason, mapPoint } = window.__GwLiveMap;
  /* 仍留在主文件的跨模块钩子：模型组只负责模型构建与展示，不反向持有主文件实现 */
  function applyPausedBuses(list){ return window.__GwLiveHooks.applyPausedBuses(list); }
  function loadOverviewLive(force){ return window.__GwLiveHooks.loadOverviewLive(force); }
  function mergeAlarmSnap(snap, eventsRes, currentRes){ return window.__GwLiveHooks.mergeAlarmSnap(snap, eventsRes, currentRes); }
  function syncLiveBadge(){ return window.__GwLiveHooks.syncLiveBadge(); }
  /* ---------- 模型写入（就地替换，保持各模块持有的对象引用不变） ---------- */

  function clearModels(){
    Object.keys(driverConfigs).forEach(k => delete driverConfigs[k]);
    Object.keys(channelConfigs).forEach(k => delete channelConfigs[k]);
    Object.keys(deviceMeta).forEach(k => delete deviceMeta[k]);
    Object.keys(devicePoints).forEach(k => delete devicePoints[k]);
    state.pointIndex.clear();
    /* 切换会话/重建模型时清空冻结期间的实时缓存、调试读队列与总线负载缓存，
       避免旧会话的数据或旧点位请求串入新模型 */
    pendingRealtime.clear();
    if(state.debugRead){
      const oldRead = state.debugRead;
      if(oldRead.timer){ try{ clearTimeout(oldRead.timer); }catch(e){} }
      const pending = [];
      if(Array.isArray(oldRead.running)) oldRead.running.forEach(r => pending.push(r));
      else if(oldRead.running) pending.push(oldRead.running);
      if(Array.isArray(oldRead.queue)) oldRead.queue.forEach(r => pending.push(r));
      pending.forEach(r => {
        if(r && r.btn && r.btn.dataset){
          r.btn.dataset.readBusy = '0';
          if(typeof r.btn.setAttribute === 'function') r.btn.setAttribute('aria-busy', 'false');
        }
        if(r) r._busyMarked = false;
        if(r && typeof r._resolve === 'function'){
          const fn = r._resolve;
          r._resolve = null;
          try{ fn(null); }catch(e){}
        }
      });
      state.debugRead = { running: [], queue: [], timer: 0, lastStartAt: new Map() };
    }
    if(state.busLoadCache) state.busLoadCache = { at: 0, list: null, loading: null };
  }

  function ensureChannel(busKey, protoHint){
    if(channelConfigs[busKey]) return channelConfigs[busKey];
    const label = fallbackLabel(protoHint);
    if(!driverConfigs[label]){
      driverConfigs[label] = {
        name: label, enabled: '启用', proto: label,
        acq: { cycle: '1000', timeout: '3000', retry: '3', gap: '1000' }
      };
    }
    channelConfigs[busKey] = {
      proto: label, mode: 'serial', name: busKey, label: busKey, enabled: '启用', drv: label, devices: 0,
      serial: { port: busKey, baud: '9600', data: '8', parity: '无(None)', stop: '1', flow: '无' },
      network: { ip: '', port: '', timeout: '1000', redIp: '', redPort: '' }
    };
    return channelConfigs[busKey];
  }

  function minIntervalSeconds(points, busKey){
    let min = 0;
    (points || []).forEach(p => {
      if(!p || typeof p !== 'object') return;
      if(asText(p.bus) !== busKey) return;
      const sec = Number(p.interval);
      if(isFinite(sec) && sec > 0 && (!min || sec < min)) min = sec;
    });
    return min || 1;
  }

  function buildChannels(buses, allPoints){
    const seenDrvLabels = new Set();
    (buses || []).forEach((bus, idx) => {
      if(!bus || typeof bus !== 'object') return;
      const key = asText(bus.port_name || ('bus-' + (idx + 1)));
      const label = protocolLabel(bus);
      const isTcp = !!bus.tcp_addr;
      let ip = '', port = '', endpoint = '', rack = '0', slot = '2';
      if(isTcp){
        const raw = String(bus.tcp_addr).trim();
        if(/^opc\.tcp:\/\//i.test(raw)){
          endpoint = raw;
          const em = raw.match(/^opc\.tcp:\/\/([^\s/:]+)(?::(\d+))?/i);
          if(em){ ip = em[1]; port = em[2] || '4840'; }
        }else{
          const qi = raw.indexOf('?');
          const base = qi >= 0 ? raw.slice(0, qi) : raw;
          const q = qi >= 0 ? raw.slice(qi + 1) : '';
          const m = base.match(/^([^:]+):(\d+)$/);
          if(m){ ip = m[1]; port = m[2]; }
          q.split('&').forEach(kv => {
            const p = kv.split('=');
            if(p[0] === 'rack' && p[1] !== undefined) rack = p[1];
            if(p[0] === 'slot' && p[1] !== undefined) slot = p[1];
          });
        }
      }
      const asduLen = bus.asdu_addr_len === 1 ? '1' : (bus.asdu_addr_len === 2 ? '2' : '');
      const variant = asText(bus.variant || '');
      const busTimeout = String(bus.timeout_ms === undefined || bus.timeout_ms === null ? 1000 : bus.timeout_ms);
      const busRetry = String(bus.retry_count === undefined || bus.retry_count === null ? 3 : bus.retry_count);
      const busGap = String(bus.retry_delay_ms === undefined || bus.retry_delay_ms === null ? 1000 : bus.retry_delay_ms);
      channelConfigs[key] = {
        proto: label, mode: isTcp ? 'network' : 'serial',
        name: key, label: key, enabled: '启用', drv: label, devices: 0,
        serial: {
          port: key,
          baud: String(bus.baud_rate === undefined || bus.baud_rate === null ? 9600 : bus.baud_rate),
          data: String(bus.data_bits === undefined || bus.data_bits === null ? 8 : bus.data_bits),
          parity: parityLabel(bus.parity),
          stop: String(bus.stop_bits === undefined || bus.stop_bits === null ? 1 : bus.stop_bits),
          flow: '无'
        },
        network: { ip: ip, port: port, endpoint: endpoint, rack: rack, slot: slot,
          timeout: busTimeout, redIp: '', redPort: '' },
        /* 通道级通信时序：直接对应后端总线 timeout_ms / retry_count / retry_delay_ms */
        timing: { timeout: busTimeout, retry: busRetry, gap: busGap },
        asduLen: asduLen, variant: variant, _origAsduLen: asduLen, _origVariant: variant
      };
      const cyc = Math.max(1, Math.round(minIntervalSeconds(allPoints, key) * 1000));
      const drvSeed = {
        cycle: String(cyc),
        timeout: String(bus.timeout_ms === undefined || bus.timeout_ms === null ? 3000 : bus.timeout_ms),
        retry: String(bus.retry_count === undefined || bus.retry_count === null ? 3 : bus.retry_count),
        gap: String(bus.retry_delay_ms === undefined || bus.retry_delay_ms === null ? 1000 : bus.retry_delay_ms)
      };
      /* 首次遇到该协议驱动：始终用后端总线的超时/重试/帧间隔覆盖 JSON 预置默认值，
         并记录 _origAcq 作为“驱动级参数是否被用户改动”的基线；同协议后续通道只合并更小采集周期，
         各通道原有 timeout/retry/gap 由 serializeConfig 按总线各自保留，避免互相覆盖。 */
      if(!seenDrvLabels.has(label)){
        seenDrvLabels.add(label);
        const origSeed = Object.assign({}, drvSeed);
        if(!driverConfigs[label]){
          driverConfigs[label] = { name: label, enabled: '启用', proto: label, acq: drvSeed, _origAcq: origSeed };
        }else{
          driverConfigs[label].acq = drvSeed;
          driverConfigs[label]._origAcq = origSeed;
          if(!driverConfigs[label].proto) driverConfigs[label].proto = label;
        }
      }else if(driverConfigs[label]){
        const acq = driverConfigs[label].acq
          || (driverConfigs[label].acq = { cycle:'0', timeout:'3000', retry:'3', gap:'1000' });
        if(!Number(acq.cycle) || cyc < Number(acq.cycle)) acq.cycle = String(cyc);
      }
    });
  }

  function registerDevice(key, meta, pts, rowByPoint){
    deviceMeta[key] = meta;
    /* 后端加载 / 展开点位时会把电表设备级默认变比填进 ct_ratio/pt_ratio，丢失“该点位是否显式覆盖”的信息。
       对电表设备：点位变比与设备默认相同则视为继承（前端留空），仅保留与设备默认不同的点位覆盖值；
       避免界面误显示为“点位覆盖”，也避免保存其它字段时把继承值固化成显式覆盖。 */
    const metaPt = Number(meta.pt) > 0 ? Number(meta.pt) : 1;
    const metaCt = Number(meta.ct) > 0 ? Number(meta.ct) : 1;
    devicePoints[key] = (Array.isArray(pts) ? pts : []).filter(p => p && typeof p === 'object').map(p => {
      const pid = p && p.id ? asText(p.id) : '';
      const pt = mapPoint(p, rowByPoint.get(p && p.id), meta.proto);
      /* 模板展开点位（不在 config.points 中）：live 模式下只读，编辑必须去「点位模板」页。
         后端仅对模板展开点位填入设备级默认变比；直配点位保持显式值，不能按相等清空。 */
      const expanded = !!(pid && !state.remotePointIds.has(pid));
      if(meta.meterType === '电表' && expanded){
        if(pt.ct !== '' && Number(pt.ct) === metaCt) pt.ct = '';
        if(pt.pt !== '' && Number(pt.pt) === metaPt) pt.pt = '';
      }
      if(expanded){
        state.expandedIds.add(pid);
        pt._backendExpanded = true;
      }
      return pt;
    });
    const ch = channelConfigs[meta.chId];
    if(ch) ch.devices = (ch.devices || 0) + 1;
  }

  /* 设备离线唯一口径（状态轮询与实时推送共用）：
     - 暂停总线上的点位已从调度器摘除，必须判离线；
     - 启用的物理点位没有任何上报（采集器未启动/设备刚建未采到）判离线；
     - 已上报的启用物理点位全为 BAD 判离线。
     虚拟点位/停用点位不参与采集，不计入分母，也不影响判定。 */
  function deviceOfflineOf(devKey){
    const meta = deviceMeta[devKey];
    if(!meta) return false;
    const paused = !!(state.pausedBuses && state.pausedBuses.has(meta.chId));
    let physicalN = 0, seenN = 0, badN = 0;
    (devicePoints[devKey] || []).forEach(pt => {
      if(!pt || pt.virt || pt.en === false) return;
      physicalN++;
      if(pt._seen === true){
        seenN++;
        if(pt.q === 'BAD') badN++;
      }
    });
    return paused || (physicalN > 0 && (seenN === 0 || badN === seenN));
  }

  function applyStatus(status, updateOffline){
    const rows = (status && Array.isArray(status.point_rows)) ? status.point_rows : [];
    const rowMap = new Map();
    rows.forEach(r => { if(r && r.point_id) rowMap.set(r.point_id, r); });
    let offlineChanged = false;
    Object.keys(devicePoints).forEach(devKey => {
      const pts = devicePoints[devKey];
      const pausedBus = !!(state.pausedBuses && state.pausedBuses.has((deviceMeta[devKey] || {}).chId));
      pts.forEach(pt => {
        /* 虚拟点位不在调度器 point_rows 中；停用点位不参与采集，同样不在 point_rows 中。
           二者都不能计入物理点总数，否则「有停用点位」的设备永远凑不齐 seen===physicalN，
           全部启用点位都失败时仍误显示在线。 */
        if(!pt || pt.virt || pt.en === false) return;
        const row = rowMap.get(pt.pid);
        const hadSeen = pt._seen === true;
        pt._seen = !!row;
        if(!row){
          /* 暂停总线 / 采集器未启动 / 尚未首采的点位没有运行态行：不能沿用映射默认的 GOOD，
             否则概览「质量正常测点」会把离线设备的点算成正常，与设备离线自相矛盾 */
          pt.q = 'UNCERTAIN';
          pt.qr = pausedBus ? 'offline' : (hadSeen ? 'offline' : 'initial');
          return;
        }
        pt.val = fmtVal(row.last_good_value);
        pt.q = mapQuality(row.quality, row.consecutive_failures);
        pt.qr = row.consecutive_failures >= 1 ? (row.consecutive_failures >= 3 ? 'timeout' : 'stale') : '';
      });
      const meta = deviceMeta[devKey];
      if(meta){
        const nextOffline = deviceOfflineOf(devKey);
        if(meta.offline !== nextOffline){
          meta.offline = nextOffline;
          if(updateOffline) offlineChanged = true;
        }
      }
    });
    return offlineChanged;
  }

  /* 在线状态翻转后只就地刷新设备行圆点/文案与计数，不整树重建 + 模拟点击 */
  function syncOfflineViews(){
    if(typeof document === 'undefined') return;
    if(typeof syncDevRow === 'function'){
      document.querySelectorAll('#tree .tree-row.dev').forEach(row => {
        const devId = row.dataset.dev;
        if(devId && deviceMeta[devId]) syncDevRow(devId, row);
      });
      if(typeof syncTreeCnt === 'function') syncTreeCnt();
    }else if(typeof renderTree === 'function'){
      renderTree();
    }
    if(typeof syncStatus === 'function') syncStatus();
  }

  function rebuildPointIndex(){
    state.pointIndex.clear();
    Object.keys(devicePoints).forEach(devKey => {
      (devicePoints[devKey] || []).forEach((pt, i) => {
        if(pt.pid) state.pointIndex.set(pt.pid, { devKey: devKey, i: i });
      });
    });
  }

  /* 后端设备模板 / 模板点位 → 前端 pointTemplates（所有协议统一可编辑） */
  function applyTemplates(tpls){
    /* 历史内置空模板已移除；若存量自定义目录仍有同名模板，模板页不再展示，避免误以为仍是系统内置 */
    const rawList = Array.isArray(tpls) ? tpls : [];
    const list = rawList.filter(t => t && typeof t === 'object'
      && !(typeof isLegacyEmptyTemplateName === 'function' && isLegacyEmptyTemplateName(t.name)));
    state.remoteTemplates = list;
    state.templateRawById = new Map();
    state.templateNames = list.map(t => asText(t && t.name)).filter(Boolean);
    pointTemplates.length = 0;
    list.forEach((t, ti) => {
      const protoCodeVal = protocolCode(t.protocol);
      const tplNative = isNativeProtocolCode(protoCodeVal);
      const tplId = 'be:' + asText(t.name || ('tpl-' + (ti + 1)));
      state.templateRawById.set(tplId, t);
      const mtRaw = asText(t.meter_type || '');
      const meterTypeVal = (typeof METER_TYPES !== 'undefined' && METER_TYPES.indexOf(mtRaw) >= 0) ? mtRaw : '其它';
      const tplPt = Number(t.pt_ratio);
      const tplCt = Number(t.ct_ratio);
      pointTemplates.push({
        id: tplId,
        name: asText(t.name || ('模板 ' + (ti + 1))),
        vendor: asText(t.vendor), model: asText(t.model),
        proto: protoCodeVal,
        meterType: meterTypeVal,
        pt: String(isFinite(tplPt) && tplPt > 0 ? tplPt : '1'),
        ct: String(isFinite(tplCt) && tplCt > 0 ? tplCt : '1'),
        defaultInterval: String(Number(t.default_interval) >= 1 ? Number(t.default_interval) : 5),
        defaultByteOrder: canonByteOrder(t.default_byte_order),
        note: asText(t.description || ''),
        points: (Array.isArray(t.points) ? t.points.filter(pt => pt && typeof pt === 'object') : []).map(pt => {
          const type = tplNative ? asText(pt.data_type) : mapType(pt.data_type);
          const hasAddr = pt.default_address !== null && pt.default_address !== undefined && isFinite(Number(pt.default_address));
          const descRaw = asText(pt.description || '');
          return {
            name: asText(pt.name),
            addr: tplNative
              ? (asText(pt.address) || (hasAddr ? String(pt.default_address) : '—'))
              : (hasAddr ? (typeof hex4 === 'function' ? hex4(Number(pt.default_address)) : (String(pt.default_address) + 'H')) : '—'),
            di: tplNative ? '—' : (asText(pt.data_id || '—') || '—'),
            reg: tplNative ? '—' : regOf(pt.function_code, type, 'r'),
            type: type,
            scale: String(pt.scale === undefined || pt.scale === null ? 1 : pt.scale),
            unit: asText(pt.unit),
            desc: descRaw || (pt.formula ? ('公式: ' + pt.formula) : ''),
            offset: String(pt.offset === undefined || pt.offset === null ? 0 : pt.offset),
            ...(function(){
              const rp = (pt.report_policy && typeof pt.report_policy === 'object') ? pt.report_policy : null;
              return {
                reportStrategy: '', reportWindow: '', reportFunc: 'last', deadband: '0', heartbeat: '0'
              };
            })(),
            ct: (pt.ct_ratio === null || pt.ct_ratio === undefined) ? '' : String(pt.ct_ratio),
            pt: (pt.pt_ratio === null || pt.pt_ratio === undefined) ? '' : String(pt.pt_ratio),
            formula: asText(pt.formula || '')
          };
        })
      });
    });
    tplCur = '';
    tplSavedAt = null;
    tplAddDrafts = {};
  }

  function applySystem(cfg){
    if(typeof sysState === 'undefined' || !sysState) return;
    const ntp = cfg.ntp || {};
    const web = cfg.web || {};
    if(!sysState.time) sysState.time = {};
    if(!sysState.net) sysState.net = {};
    sysState.time.ntp1 = asText(ntp.server || '');
    const sec = Number(ntp.sync_interval);
    if(isFinite(sec) && sec > 0){
      sysState.time.period = String(Math.max(1, Math.round(sec / 60)));
      sysState.time.periodSec = String(Math.round(sec));
    }else{
      sysState.time.periodSec = '';
    }
    const m = String(web.listen_addr || '').match(/:(\d+)$/);
    if(m) sysState.net.webPort = m[1];
    sysDraft = null;
    sysSavedAt = null;
  }

  /* ---------- P1-A：虚拟点位（后端 VirtualPoint ↔ 前端 virt / expr / srcs） ----------
     后端 VirtualPoint.formula 用 {point_id} 引用采集点，前端模型用源寄存器地址（5 位绝对地址）+ R1..Rn。
     双向转换口径：
       - 前端源寄存器地址 = 区号（0/1/3/4）+ (address_num + 1) 四位补零；
       - 保存时把 Rk 换成 {源测点 ID}，源寄存器必须能匹配到当前设备的已有测点；
       - 读取时把 {point_id} 换回 Rk，并按源测点反推源寄存器地址（不丢原始公式）。 */
  const VP_REGIONS = { '0':'线圈(0xxxx)', '1':'离散输入(1xxxx)', '3':'输入寄存器(3xxxx)', '4':'保持寄存器(4xxxx)' };
  function absSrcOfPoint(p){
    if(!p || p.virt) return '';
    const n = (typeof addrNum === 'function') ? addrNum(p.addr) : null;
    if(n === null) return '';
    const reg = String(p.reg || '');
    const head = reg.indexOf('线圈') === 0 ? '0' : reg.indexOf('离散') === 0 ? '1'
      : reg.indexOf('输入寄存器') === 0 ? '3' : reg.indexOf('保持寄存器') === 0 ? '4' : '';
    if(!head || n + 1 > 9999) return '';
    return head + String(n + 1).padStart(4, '0');
  }
  function parseAbsSrc(src){
    const m = /^([0134])(\d{4})$/.exec(String(src || '').trim());
    if(!m) return null;
    const n = Number(m[2]) - 1;
    if(!(n >= 0 && n <= 65535)) return null;
    return { reg: VP_REGIONS[m[1]], n: n };
  }
  function findPointByAbsSrc(devId, src){
    const info = parseAbsSrc(src);
    if(!info) return null;
    const list = devicePoints[devId] || [];
    for(const p of list){
      if(!p || p.virt) continue;
      if(String(p.reg) !== info.reg) continue;
      const n = (typeof addrNum === 'function') ? addrNum(p.addr) : null;
      if(n === info.n) return p;
    }
    return null;
  }
  function findPointAnywhere(pid){
    if(!pid) return null;
    const loc = state.pointIndex.get(String(pid));
    if(loc){
      const p = (devicePoints[loc.devKey] || [])[loc.i];
      if(p && !p.virt) return p;
    }
    let hit = null;
    Object.keys(devicePoints).forEach(d => {
      if(hit) return;
      (devicePoints[d] || []).forEach(p => { if(!hit && p && !p.virt && p.pid === pid) hit = p; });
    });
    return hit;
  }
  function backendFormulaToFront(formula){
    const refs = [];
    const seen = new Set();
    const re = /\{([^{}]+)\}/g;
    let m;
    while((m = re.exec(String(formula || ''))) !== null){
      const id = m[1].trim().replace(/\.value$/i, '');
      if(!id || seen.has(id)) continue;
      seen.add(id);
      refs.push(id);
    }
    const srcs = [];
    const idxMap = new Map();
    refs.forEach(id => {
      const addr = absSrcOfPoint(findPointAnywhere(id));
      if(addr){ idxMap.set(id, srcs.length + 1); srcs.push(addr); }
    });
    const expr = String(formula || '').replace(/\{\s*([^{}]+?)\s*\}/g, (all, raw) => {
      const id = raw.trim().replace(/\.value$/i, '');
      const k = idxMap.get(id);
      return k ? ('R' + k) : all;
    });
    return { expr: expr, srcs: srcs };
  }
  function frontFormulaToBackend(devId, expr, srcs){
    const list = Array.isArray(srcs) ? srcs : [];
    const missing = [];
    const pids = list.map(src => {
      const hit = findPointByAbsSrc(devId, src);
      if(!hit || !hit.pid){ missing.push(src); return ''; }
      return hit.pid;
    });
    if(missing.length){
      throw new Error('源寄存器 ' + missing.join('、') + ' 未在当前设备找到对应测点：后端虚拟点位公式按点位 ID（{point_id}）引用，请先在点位表中配置这些源测点');
    }
    const formula = String(expr || '').replace(/\bR(\d+)\b/gi, (all, d) => {
      const k = Number(d);
      if(k < 1 || k > pids.length) throw new Error('公式引用了 R' + k + '，但只配置了 ' + pids.length + ' 个源寄存器');
      return '{' + pids[k - 1] + '}';
    });
    return formula;
  }
  function virtualToFrontPoint(vp, devId){
    const conv = backendFormulaToFront(vp.formula);
    const err = vp.error ? String(vp.error) : '';
    const p = (typeof virtPoint === 'function')
      ? virtPoint(asText(vp.name || vp.id), { expr: conv.expr, srcs: conv.srcs, en: vp.enabled !== false })
      : { name: asText(vp.name || vp.id), val:'—', unit:'—', type:'Float', scale:'1', perm:'r', desc:'', cmd:'—', wr:'r',
          addr:'—', byte:'—', word:'—', di:'—', q:'GOOD', qr:'', en: vp.enabled !== false, reg:'虚拟（公式）',
          virt:true, expr:conv.expr, srcs:conv.srcs };
    p.pid = asText(vp.id);
    p.name = asText(vp.name || vp.id);
    p.unit = asText(vp.unit) || '—';
    p.en = vp.enabled !== false;
    p.desc = '';
    p.val = (vp.last_value !== null && vp.last_value !== undefined) ? fmtVal(vp.last_value) : '—';
    if(err && err !== 'disabled'){ p.q = 'UNCERTAIN'; p.qr = 'substituted'; }
    p._vp = {
      id: asText(vp.id), device_id: asText(vp.device_id || devId),
      formula: asText(vp.formula), decimals: Number(vp.decimals === undefined ? 2 : vp.decimals)
    };
    return p;
  }
  function applyVirtualPoints(vps){
    state.virtualPoints = new Map();
    const list = Array.isArray(vps) ? vps : [];
    const devKeys = Object.keys(devicePoints).filter(k => k !== '__virtual__');
    /* 后端 device_id 为空（如未绑定设备下的虚拟点位）时，优先挂到未绑定设备 / 首台设备，避免凭空多出一个虚拟设备分组 */
    const unboundDev = devKeys.find(k => k.indexOf('__unbound__') === 0) || '';
    list.forEach(vp => {
      if(!vp || !vp.id) return;
      state.virtualPoints.set(asText(vp.id), vp);
      let devId = asText(vp.device_id || '');
      if(!devId || !devicePoints[devId]) devId = unboundDev || devKeys[0] || '';
      if(!devId){
        ensureChannel('__virtual__', 'modbus');
        const ch = channelConfigs['__virtual__'] || {};
        devId = '__virtual__';
        ensureChannel('__virtual__', 'modbus');
        registerDevice(devId, {
          devId:'', pt:'1', ct:'1', meterType:'其它', drv: ch.proto || 'Modbus RTU', chId:'__virtual__',
          ch:'__virtual__', chMode:'serial', name:'虚拟点位设备', proto:'modbus',
          protoName: ch.proto || 'Modbus RTU', addr:'—', enabled:'启用'
        }, [], new Map());
      }
      if(!devicePoints[devId]) devicePoints[devId] = [];
      devicePoints[devId].push(virtualToFrontPoint(vp, devId));
    });
  }

  async function buildModel(cfg, tpls, status, vps, gen){
    if(gen !== undefined && !sessionValid(gen)) return false;
    const buses = Array.isArray(cfg.buses) ? cfg.buses : [];
    const devices = Array.isArray(cfg.devices) ? cfg.devices : [];
    const allPoints = Array.isArray(cfg.points) ? cfg.points : [];
    const rows = (status && Array.isArray(status.point_rows)) ? status.point_rows : [];
    state.remoteCfg = cfg;
    state.remotePointIds = new Set(allPoints.map(p => asText(p && p.id)).filter(Boolean));
    state.expandedIds = new Set();
    const rowByPoint = new Map();
    rows.forEach(r => { if(r && r.point_id) rowByPoint.set(r.point_id, r); });

    clearModels();
    buildChannels(buses, allPoints);

    /* 直配点位模式：每台设备优先读取后端展开点位 /api/devices/:id/points
       （模板展开点位 + 直配点位都在其中），失败时回退到 cfg.points 按 device_id 过滤 */
    const expanded = await Promise.all(devices.map(d => {
      if(!d || !d.id) return Promise.resolve(null);
      return GwApi.getPoints(d.id).catch(() => null);
    }));
    if(gen !== undefined && !sessionValid(gen)) return false;

    devices.forEach((d, idx) => {
      const devKey = asText(d.id || d.name || ('dev-' + (idx + 1)));
      const busKey = asText(d.bus || '');
      const ch = channelConfigs[busKey] || ensureChannel(busKey, d.protocol);
      const label = ch.proto;
      const pts = (expanded[idx] && Array.isArray(expanded[idx]))
        ? expanded[idx]
        : allPoints.filter(p => asText(p.device_id) === asText(d.id));
      const mt = asText(d.meter_type || '');
      registerDevice(devKey, {
        devId: asText(d.id || d.name || devKey),
        pt: String(d.pt_ratio !== null && d.pt_ratio !== undefined && Number(d.pt_ratio) > 0 ? d.pt_ratio : '1'),
        ct: String(d.ct_ratio !== null && d.ct_ratio !== undefined && Number(d.ct_ratio) > 0 ? d.ct_ratio : '1'),
        meterType: mt || '其它',
        drv: label, chId: busKey, ch: ch.name || busKey, chMode: ch.mode,
        name: asText(d.name || d.id || devKey),
        proto: protocolCode(d.protocol), protoName: label,
        addr: asText(d.address || d.slave_id || '—') || '—',
        enabled: '启用'
      }, pts, rowByPoint);
    });

    /* 未绑定设备的直配点位（device_id 为空）：按总线各生成一台「未绑定设备」展示 */
    const unboundByBus = new Map();
    allPoints.forEach(p => {
      if(p && !asText(p.device_id)){
        const b = asText(p.bus || '');
        if(!unboundByBus.has(b)) unboundByBus.set(b, []);
        unboundByBus.get(b).push(p);
      }
    });
    unboundByBus.forEach((pts, busKey) => {
      const protoHint = (pts[0] && pts[0].protocol) || 'modbus';
      const ch = channelConfigs[busKey] || ensureChannel(busKey, protoHint);
      const label = ch.proto;
      const devKey = '__unbound__' + (busKey || 'unknown');
      registerDevice(devKey, {
        devId: '', pt: '1', ct: '1', meterType: '其它',
        drv: label, chId: busKey, ch: ch.name || busKey, chMode: ch.mode,
        name: '未绑定设备 · ' + (busKey || '未知总线'),
        proto: protocolCode(protoHint), protoName: label,
        addr: '—', enabled: '启用'
      }, pts, rowByPoint);
    });

    rebuildPointIndex();
    applyVirtualPoints(vps);
    rebuildPointIndex();
    applyStatus(status, false);

    applyTemplates(tpls);
    /* 报警规则：以网关配置 alarm_rules 为唯一事实源（未配置时为空表，不保留演示规则） */
    if(Array.isArray(cfg.alarm_rules)){
      alarmRules = cfg.alarm_rules.map(r => ({
        id: asText(r && r.id), name: asText(r && r.name),
        level: asText(r && r.level) || 'warn', dev: asText(r && r.dev), pt: asText(r && r.pt),
        cond: asText(r && r.cond) || 'gt', hi: asText(r && r.hi), lo: asText(r && r.lo),
        hold: asText(r && r.hold) || '0', action: asText(r && r.action) || 'log',
        en: asText(r && r.en) || '1'
      }));
      if(typeof invalidateAlarmTrigCache === 'function') invalidateAlarmTrigCache();
    }else{
      alarmRules = [];
    }
    /* 北向目标与自定义场景预设：以配置 north_targets / north_presets 为事实源 */
    if(typeof fwTargets !== 'undefined' && Array.isArray(cfg.north_targets)){
      fwTargets.length = 0;
      const mqttCfg = (cfg.mqtt && typeof cfg.mqtt === 'object') ? cfg.mqtt : null;
      /* 第一条启用的 MQTT 目标实际生效：批量上送周期以后端映射后的
         mqtt.publish_interval 为准回显；上报策略以后端映射后的
         reporting.default_policy 为准回显，避免旧目标 send 里的历史值
         与运行时脱节，甚至保存时反向覆盖运行配置。 */
      const activeMqttIdx = cfg.north_targets.findIndex(t => t && t.on === true && t.proto === 'MQTT');
      const activeIdx = activeMqttIdx >= 0 ? activeMqttIdx : cfg.north_targets.findIndex(t => t && t.on === true && t.proto === 'Webhook');
      const dp = (cfg.reporting && cfg.reporting.default_policy && typeof cfg.reporting.default_policy === 'object') ? cfg.reporting.default_policy : null;
      cfg.north_targets.forEach((t, idx) => {
        if(!t) return;
        const on = t.on === true;
        const send = (t.send && typeof t.send === 'object') ? Object.assign({}, t.send) : {};
        if(idx === activeIdx && mqttCfg){
          const interval = Number(mqttCfg.publish_interval);
          if(Number.isFinite(interval) && interval >= 1) send.ptCycle = String(interval);
          delete send.reportMode;
          delete send.ptChange; delete send.ptTrig; delete send.ptDead; delete send.ptFallback;
        }
        if(idx === activeIdx && dp){
          send.reportStrategy = String(dp.strategy || 'full_detail');
          send.reportWindow = dp.window_secs == null ? '60' : String(dp.window_secs);
          send.reportFunc = dp.function ? String(dp.function) : 'last';
          send.deadband = String(dp.deadband == null ? 0 : dp.deadband);
          send.heartbeat = String(dp.heartbeat_secs == null ? 0 : dp.heartbeat_secs);
        }
        const proto = t.proto === 'Webhook' ? 'Webhook' : 'MQTT';
        const target = {
          name: asText(t.name), proto,
          host: asText(t.host), port: asText(t.port), on: on,
          state: on ? '待连接' : '未启用',
          /* 深拷贝：目标表单编辑 / 失败重试只改本地模型，不能污染 state.remoteCfg 底稿，
             否则后续整包配置保存会把未成功保存的北向改动一并写回后端 */
          opts: (t.opts && typeof t.opts === 'object') ? JSON.parse(JSON.stringify(t.opts)) : {},
          send: JSON.parse(JSON.stringify(send)),
          rules: Array.isArray(t.rules) ? JSON.parse(JSON.stringify(t.rules)) : []
        };
        /* 与离线页一致：模型进入界面前先补齐默认值并迁移旧字段，
           让实时保存基线基于归一化后的内容，避免仅浏览目标就触发一次自动保存 */
        if(typeof targetSend === 'function') targetSend(target);
        if(typeof targetOpts === 'function') targetOpts(target, proto);
        fwTargets.push(target);
      });
      if(typeof window.fwSyncLiveBaseline === 'function') window.fwSyncLiveBaseline();
    }
    if(typeof fwPresets !== 'undefined' && Array.isArray(cfg.north_presets) && typeof normFwPreset === 'function'){
      const builtins = (typeof FW_PRESET_BUILTIN !== 'undefined')
        ? FW_PRESET_BUILTIN.map(p => normFwPreset(JSON.parse(JSON.stringify(p)))).filter(Boolean)
        : [];
      /* 保留后端脱敏占位（"********"）以便原样回传还原，不把已有预设凭据在编辑时误清空 */
      const custom = cfg.north_presets.map(p => normFwPreset(Object.assign({}, p, { builtin: false }), { keepRedactedSecrets: true })).filter(Boolean);
      fwPresets = builtins.concat(custom);
      if(typeof window.fwSyncPresetLiveBaseline === 'function') window.fwSyncPresetLiveBaseline();
    }
    /* 全局默认上报策略：回填列表徽标与「继承全局默认」提示 */
    if(cfg.reporting && cfg.reporting.default_policy && typeof cfg.reporting.default_policy === 'object'){
      const dp = cfg.reporting.default_policy;
      globalReportDefaultPolicy = {
        strategy: String(dp.strategy || 'full_detail'),
        window_secs: dp.window_secs == null ? 60 : Number(dp.window_secs),
        function: dp.function ? String(dp.function) : 'last',
        deadband: Number(dp.deadband || 0),
        heartbeat_secs: Number(dp.heartbeat_secs || 0)
      };
    }else{
      globalReportDefaultPolicy = {strategy:'full_detail', window_secs:60, function:'last', deadband:0, heartbeat_secs:0};
    }
    applySystem(cfg);
    return true;
  }

  /* ---------- 视图刷新 ---------- */

  function invalidateCaches(){
    ['invalidatePointValidation','invalidatePointIndex','invalidateFwAlarmRoute','invalidateHistoryCaches','invalidateAlarmTrigCache']
      .forEach(fn => { if(typeof window[fn] === 'function'){ try{ window[fn](); }catch(e){} } });
  }

  function renderCurrentPage(){
    if(typeof curPage === 'undefined') return;
    if(curPage === 'overview' && typeof renderOverview === 'function') renderOverview();
    else if(curPage === 'template' && typeof renderTemplates === 'function') renderTemplates();
    else if(curPage === 'forward' && typeof renderForward === 'function') renderForward();
    else if(curPage === 'alarm' && typeof renderAlarm === 'function') renderAlarm();
    else if(curPage === 'system' && typeof renderSystem === 'function') renderSystem();
    else if(curPage === 'toolbox' && typeof renderToolbox === 'function') renderToolbox(true);
  }

  function rerender(){
    invalidateCaches();
    if(typeof cfgReRender === 'function') cfgReRender();
    else{
      if(typeof renderTree === 'function') renderTree();
      if(typeof initPointHome === 'function') initPointHome();
      if(typeof syncRuntimeStatus === 'function') syncRuntimeStatus();
      renderCurrentPage();
    }
    if(typeof syncStatus === 'function') syncStatus();
    if(typeof applyRuntimeButtons === 'function') applyRuntimeButtons();
  }

  /* ---------- 实时值（/api/realtime 原始 DataPoint[] 批次） ---------- */

  function applyRealtime(list){
    if(!Array.isArray(list)) return;
    /* 实时刷新已暂停：仅缓存每点最新值，不刷新界面（网关采集/历史/告警/北向不受影响） */
    if(typeof runtime !== 'undefined' && runtime.refresh === false){
      list.forEach(dp => {
        if(dp && dp.point_id) pendingRealtime.set(String(dp.point_id), dp);
      });
      return;
    }
    let touched = false;
    const touchedPids = new Set();
    const touchedDevs = new Set();
    let rebuilt = false;
    list.forEach(dp => {
      if(!dp || !dp.point_id) return;
      const pid = String(dp.point_id);
      let loc = state.pointIndex.get(pid);
      let pt = loc ? (devicePoints[loc.devKey] || [])[loc.i] : null;
      /* 本地新增/删除/改 PID 后索引可能滞后：每批最多重建一次再定位，
         避免把实时值错写到相邻点位；已删除点位反复推送时不再每批 O(n) 重建 */
      if(!pt || String(pt.pid || '') !== pid){
        if(rebuilt) return;
        rebuildPointIndex();
        rebuilt = true;
        loc = state.pointIndex.get(pid);
        pt = loc ? (devicePoints[loc.devKey] || [])[loc.i] : null;
      }
      if(!pt) return;
      /* 从未成功采集过的失败点后端 value=0.0 / raw_type='none'，不能显示成真实读数 0 */
      pt.val = (dp.raw_type === 'none' && String(dp.quality || '').toLowerCase() !== 'good')
        ? '—' : fmtVal(dp.value);
      /* 与 /api/status 轮询同口径：stale_count>=3 为 BAD、1~2 为 UNCERTAIN，
         否则实时推送与 10s 轮询对同一状态会显示不同质量戳 */
      pt.q = mapQuality(dp.quality, typeof dp.stale_count === 'number' ? dp.stale_count : null);
      const reason = mapReason(dp.quality_reason);
      pt.qr = reason || (pt.q === 'BAD' ? 'timeout' : (pt.q === 'UNCERTAIN' ? 'stale' : ''));
      if(!pt.virt && pt.en !== false){
        pt._seen = true;
        touchedDevs.add(loc.devKey);
      }
      touchedPids.add(pid);
      touched = true;
    });
    if(!touched) return;
    /* 实时推送也同步设备离线标记，避免质量戳已变 BAD 而设备树/在线数仍停在 10s 轮询前 */
    let offlineChanged = false;
    touchedDevs.forEach(devKey => {
      const meta = deviceMeta[devKey];
      if(!meta) return;
      const nextOffline = deviceOfflineOf(devKey);
      if(meta.offline !== nextOffline){ meta.offline = nextOffline; offlineChanged = true; }
    });
    if(typeof applyPointRuntime === 'function') applyPointRuntime(touchedPids);
    if(offlineChanged) syncOfflineViews();
    if(typeof curPage !== 'undefined' && curPage === 'overview' && typeof renderOverview === 'function'){
      /* 概览按 3 秒合并实时批次，且用户正在悬停/键盘操作概览项时跳过，避免每秒整页重算打断交互 */
      if(!state.overviewTimer){
        state.overviewTimer = setTimeout(() => {
          state.overviewTimer = 0;
          if(typeof curPage !== 'undefined' && curPage === 'overview'
            && typeof document !== 'undefined' && document.visibilityState !== 'hidden'
            && !(typeof ovUserInteracting === 'function' && ovUserInteracting())
            && typeof renderOverview === 'function') renderOverview();
        }, 3000);
      }
    }
  }

  /* 恢复实时刷新时调用：把冻结期间缓存的最新实时值一次性应用到界面 */
  function flushRealtime(){
    if(!pendingRealtime.size) return;
    const list = Array.from(pendingRealtime.values());
    pendingRealtime.clear();
    applyRealtime(list);
  }
  /* 手动读取/写后读回得到更新结果时丢弃冻结期间缓存的旧实时值，
     避免恢复刷新时旧缓存反向覆盖刚读到的现场值 */
  function forgetPendingRealtime(pid){
    if(pid === undefined || pid === null) return;
    pendingRealtime.delete(String(pid));
  }

  function ensureBadge(){
    if(typeof document === 'undefined') return null;
    let el = document.getElementById('liveBadge');
    if(el) return el;
    const host = document.querySelector('.status .right');
    if(!host) return null;
    el = document.createElement('span');
    el.id = 'liveBadge';
    el.className = 'live-badge off';
    el.textContent = '实时 · 连接中';
    /* 保存失败时徽标即重试入口：失败原因常驻 title，点击重新推送本地未落盘差异 */
    el.addEventListener('click', () => {
      if(state.pushFailed && window.__GwLiveHooks && typeof window.__GwLiveHooks.retryPush === 'function'){
        window.__GwLiveHooks.retryPush();
      }
    });
    host.insertBefore(el, host.firstChild);
    return el;
  }
  function setBadge(text, cls, title){
    const el = ensureBadge();
    if(!el) return;
    el.textContent = text;
    el.className = 'live-badge' + (cls ? (' ' + cls) : '');
    el.title = title || '';
    el.style.cursor = title ? 'pointer' : '';
  }

  function connectRealtime(){
    if(typeof GwRealtime === 'undefined') return;
    if(state.ws){ try{ state.ws.close(); }catch(e){} state.ws = null; }
    setBadge('实时 · 连接中', 'warn');
    try{
      state.ws = GwRealtime.connect({
        onBatch: function(list){ applyRealtime(list); },
        onStatus: function(s){
          if(s === 'open'){ syncLiveBadge(); }
          else if(s === 'connecting') setBadge('实时 · 连接中', 'warn');
          else if(s === 'reconnecting') setBadge('实时 · 重连中', 'warn');
          else if(s === 'closed') setBadge('实时 · 已断开', 'warn');
        },
        onError: function(){ setBadge('实时 · 离线', 'off'); }
      }, { topics: ['point'] });
    }catch(err){
      setBadge('实时 · 离线', 'off');
    }
  }

  /* ---------- 状态轮询（/api/status） ---------- */

  function stopPolling(){
    if(state.pollTimer){ clearInterval(state.pollTimer); state.pollTimer = 0; }
  }
  function startPolling(){
    stopPolling();
    /* 实时刷新暂停期间不启动后台轮询，恢复时由 setLiveRefresh 重新拉起 */
    if(typeof runtime !== 'undefined' && runtime.refresh === false) return;
    state.pollTimer = setInterval(refreshStatus, POLL_MS);
  }
  async function refreshStatus(){
    if(!isLive() || !GwApi.isAuthenticated) return;
    if(document && document.visibilityState === 'hidden') return;
    const frozen = typeof runtime !== 'undefined' && runtime.refresh === false;
    const gen = state.sessionGen;
    try{
      if(frozen){
        /* 界面冻结：只拉取暂停集合同步采集状态/按钮，不请求状态、告警等接口；
           恢复刷新时会立即补一次完整刷新 */
        const paused = await GwApi.getPausedBuses().catch(() => null);
        if(!sessionValid(gen)) return;
        if(paused && Array.isArray(paused.paused_buses)) applyPausedBuses(paused.paused_buses);
        if(typeof applyRuntimeButtons === 'function') applyRuntimeButtons();
        return;
      }
      const [s, paused, alarmSnap, currentSnap] = await Promise.all([
        GwApi.getStatus(),
        GwApi.getPausedBuses().catch(() => null),
        GwApi.getAlarmEvents(100).catch(() => null),
        GwApi.getActiveAlarms(50).catch(() => null)
      ]);
      if(!sessionValid(gen)) return;
      if(paused && Array.isArray(paused.paused_buses)) applyPausedBuses(paused.paused_buses);
      state.status = s || {};
      if(alarmSnap || currentSnap || state.alarmCache){
        state.alarmCache = mergeAlarmSnap(state.alarmCache, alarmSnap, currentSnap);
        if(typeof invalidateAlarmTrigCache === 'function') invalidateAlarmTrigCache();
      }
      const offlineChanged = applyStatus(state.status, true);
      if(offlineChanged){
        /* 只就地刷新设备行圆点/离线文案与计数，不整树重建 + 模拟点击：
           否则后台 10s 轮询翻转在线状态时会把正在编辑的对象参数表单踢回测点表并触发未保存确认。 */
        syncOfflineViews();
      }
      if(typeof applyPointRuntime === 'function') applyPointRuntime();
      if(typeof syncStatus === 'function') syncStatus();
      if(typeof curPage !== 'undefined' && curPage === 'overview' && typeof renderOverview === 'function'){
        loadOverviewLive(true).then(() => { if(sessionValid(gen) && curPage === 'overview') renderOverview(); }).catch(() => null);
      }
      if(typeof curPage !== 'undefined' && curPage === 'alarm' && typeof renderAlarm === 'function'
        && typeof alarmDirty === 'function' && !alarmDirty() && !(typeof alDraft !== 'undefined' && alDraft)){
        renderAlarm();
      }
    }catch(err){
      /* 401 由登录层接管；其它网络抖动保持上一份数据，不打断界面 */
    }
  }
  window.__GwLiveModel = { clearModels, ensureChannel, minIntervalSeconds, buildChannels, registerDevice, deviceOfflineOf, applyStatus, syncOfflineViews, rebuildPointIndex, applyTemplates, applySystem, absSrcOfPoint, parseAbsSrc, findPointByAbsSrc, findPointAnywhere, backendFormulaToFront, frontFormulaToBackend, virtualToFrontPoint, applyVirtualPoints, buildModel, invalidateCaches, renderCurrentPage, rerender, applyRealtime, flushRealtime, forgetPendingRealtime, ensureBadge, setBadge, connectRealtime, stopPolling, startPolling, refreshStatus };
})();