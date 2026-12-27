/* ===== live 模式只读数据桥（Step 3） =====
   职责：把 Rust 后端 /api/config、/api/templates、/api/devices/:id/points、/api/status、
   /api/realtime 映射进工作台现有的全局模型（driverConfigs / channelConfigs / deviceMeta /
   devicePoints / pointTemplates ...），页面代码继续按原样读取全局模型，不改写页面。
   约束：
   - 仅 live 模式生效；mock 模式（默认 / 双击离线）完全不触发网络请求，保持演示能力；
   - 只做读取与展示映射，写操作在 Step 4 接入；
   - 映射口径：后端 bus = 前端通道，驱动按协议派生；设备点位采用直配/展开结果只读展示。
   映射规则详见合并方案与「关键映射决策」。 */
(function(){
  'use strict';
  if(typeof GwApi === 'undefined') return;

  const POLL_MS = 10000;
  const state = {
    ready: false,
    pulling: null,
    pullQueued: false,
    ws: null,
    pollTimer: 0,
    pointIndex: new Map(),      /* point_id -> { devKey, i } */
    status: null,
    overviewTimer: 0,
    lastPullAt: 0,
    remoteCfg: null,            /* 最近一次 GET /api/config 的原始配置（保留未映射字段/脱敏占位） */
    remotePointIds: new Set(),  /* 后端 config.points 里存在的点位（直配点位） */
    protocolCaps: {},           /* 协议 code -> capabilities（来自 GET /api/protocols） */
    expandedIds: new Set(),     /* 模板展开点位（不在 config.points 中，只读） */
    templateNames: [],
    remoteTemplates: [],
    templateRawById: new Map(), /* 前端模板 id -> 后端原始 DeviceTemplate（保存时合并保留未映射字段） */
    pushTimer: 0,
    pushing: null,
    pushQueued: false,
    pushFailed: false,
    /* Step 5：运行操作 / 日志 / 系统信息 */
    pausedBuses: new Set(),
    logConn: null,
    logTailLoading: false,
    logPendingLines: [],
    sysCache: {
      version: null, ntp: null, diag: null, status: null, stats: null, whoami: null, archives: null,
      config: null, certs: null, watchdogServices: null, watchdogEvents: null, health: null, diskHistory: null, failed: [], at: 0
    },
    /* P1：虚拟点位（后端 /api/point-tools/virtual）/ 概览诊断统计 / 写弹窗状态 */
    virtualPoints: new Map(),
    overviewCache: { stats: null, busLoad: null, health: null, trend: null, at: 0, attemptedAt: 0, failed: false },
    overviewLoading: null,
    writeTargets: [],
    writeBound: false,
    writePending: null,         /* 未完结写入的幂等键：相同 writes+operator 重试时复用，避免重复下发 */
    writeGen: 0,
    toolsSelectedIds: [],
    sessionGen: 0
  };

  function isLive(){ return GwApi.mode === 'live'; }
  /* 会话代际：退出/401 清理时递增，所有在途异步链路返回后据此丢弃旧响应 */
  function sessionValid(gen){
    try{ return isLive() && gen === state.sessionGen && (!GwApi || GwApi.isAuthenticated !== false); }
    catch(e){ return false; }
  }
  function asText(v){ return v == null ? '' : String(v); }

  /* ---------- 基础字段映射（后端 snake_case → 前端模型） ---------- */

  /* 后端总线协议 + 连接方式/变体 → 前端协议显示名（也是驱动实例 key 的来源） */
  function protocolLabel(bus){
    const p = String((bus && bus.protocol) || '').toLowerCase();
    const isTcp = !!(bus && bus.tcp_addr);
    if(p === 'modbus'){
      if(isTcp) return 'Modbus TCP';
      const v = String((bus && (bus.variant || bus.modbus_mode)) || 'rtu').toLowerCase();
      return v === 'ascii' ? 'Modbus ASCII' : 'Modbus RTU';
    }
    if(p === 'dlt645') return 'DL/T 645-2007';
    if(p === 'cjt188') return 'CJ/T 188-2018';
    if(p === 'iec101') return 'IEC 101';
    if(p === 'iec104') return 'IEC 104';
    if(p === 'bacnet') return 'BACnet/IP';
    if(p === 's7comm') return '西门子 S7';
    if(p === 'mc') return '三菱 MC';
    if(p === 'opcua') return 'OPC UA';
    return (bus && bus.protocol) || '未知协议';
  }
  /* 协议 → 前端测点列结构 code（9 种协议各自独立） */
  function protocolCode(proto){
    const p = String(proto || '').trim().toLowerCase();
    if(p === 'dlt645') return 'dlt645';
    if(p === 'cjt188') return 'cjt188';
    if(p === 'iec101') return 'iec101';
    if(p === 'iec104') return 'iec104';
    if(p === 'bacnet') return 'bacnet';
    if(p === 's7comm') return 's7comm';
    if(p === 'mc') return 'mc';
    if(p === 'opcua') return 'opcua';
    if(typeof PROTO_ADAPTER !== 'undefined' && PROTO_ADAPTER[proto] && PROTO_ADAPTER[proto].code) return PROTO_ADAPTER[proto].code;
    return 'modbus';
  }
  function isNativeProtocolCode(p){
    return ['iec101','iec104','bacnet','s7comm','mc','opcua'].indexOf(String(p || '').toLowerCase()) >= 0;
  }
  /* 字节序长写法（模板历史取值 big-endian / little-endian 等）→ 前端四字码 */
  function canonByteOrder(v){
    const s = String(v || '').trim().toLowerCase();
    if(s === 'dcba' || s === 'little-endian') return 'DCBA';
    if(s === 'cdab' || s === 'big-endian-byte-swapped') return 'CDAB';
    if(s === 'badc' || s === 'little-endian-byte-swapped') return 'BADC';
    return 'ABCD';
  }
  function fallbackLabel(proto){
    const p = String(proto || '').trim().toLowerCase();
    if(p === 'modbus') return 'Modbus RTU';
    if(p === 'dlt645') return 'DL/T 645-2007';
    if(p === 'cjt188') return 'CJ/T 188-2018';
    if(p === 'iec101') return 'IEC 101';
    if(p === 'iec104') return 'IEC 104';
    if(p === 'bacnet') return 'BACnet/IP';
    if(p === 's7comm') return '西门子 S7';
    if(p === 'mc') return '三菱 MC';
    if(p === 'opcua') return 'OPC UA';
    if(typeof PROTO_ADAPTER !== 'undefined' && PROTO_ADAPTER[proto]) return proto;
    return proto || '未知协议';
  }
  function parityLabel(v){
    const s = String(v || '').toLowerCase();
    if(s === 'even') return '偶(Even)';
    if(s === 'odd') return '奇(Odd)';
    return '无(None)';
  }
  /* 后端数据类型（u16/i16/u32/i32/u64/i64/f32/f64）→ 前端四类显示类型 */
  function mapType(dt){
    const s = String(dt || '').toLowerCase();
    if(s === 'f32' || s === 'f64' || s === 'float' || s === 'double' || s === 'float32' || s === 'float64') return 'Float';
    if(s === 'i16' || s === 'i32' || s === 'i64' || s === 'int16' || s === 'int32' || s === 'int64') return 'Short';
    if(s === 'bool' || s === 'boolean') return 'Boolean';
    return 'Word';
  }
  /* 后端四字码字节序 → 前端「字节序 + 字序」两列显示组合 */
  function mapByteWord(bo){
    const s = String(bo || 'ABCD').toUpperCase();
    if(s === 'DCBA') return { byte:'小端', word:'低字在前' };
    if(s === 'CDAB') return { byte:'大端', word:'低字在前' };
    if(s === 'BADC') return { byte:'小端', word:'高字在前' };
    return { byte:'大端', word:'高字在前' };
  }
  function regOf(fc, type, perm){
    const n = Number(fc);
    if(n === 1 || n === 5 || n === 15) return '线圈(0xxxx)';
    if(n === 2) return '离散输入(1xxxx)';
    if(n === 4) return '输入寄存器(3xxxx)';
    if(n === 3 || n === 6 || n === 16) return '保持寄存器(4xxxx)';
    return (typeof regTypeOf === 'function') ? regTypeOf(type, perm) : '输入寄存器(3xxxx)';
  }
  function fmtVal(v){
    if(v === null || v === undefined) return '—';
    if(typeof v === 'number'){
      if(!isFinite(v)) return '—';
      return String(Math.round(v * 1e6) / 1e6);
    }
    return String(v);
  }
  function addrOf(p){
    if(p && p.address_num !== null && p.address_num !== undefined && isFinite(Number(p.address_num))){
      return typeof hex4 === 'function' ? hex4(Number(p.address_num)) : (String(p.address_num) + 'H');
    }
    return '—';
  }
  /* 后端质量码（good/uncertain/bad/stale + 连续失败次数）→ 前端 GOOD/UNCERTAIN/BAD */
  function mapQuality(q, fails){
    if(typeof fails === 'number'){
      if(fails >= 3) return 'BAD';
      if(fails >= 1) return 'UNCERTAIN';
    }
    const s = String(q || '').toLowerCase();
    if(s === 'bad') return 'BAD';
    if(s === 'uncertain' || s === 'stale') return 'UNCERTAIN';
    return 'GOOD';
  }
  const REASON_KEYS = ['stale','retry','overRange','substituted','simulated','initial','timeout','crc','offline','noRegister'];
  function mapReason(reason){
    const s = String(reason || '').toLowerCase();
    if(!s) return '';
    for(let i = 0; i < REASON_KEYS.length; i++){
      if(s.indexOf(REASON_KEYS[i].toLowerCase()) >= 0) return REASON_KEYS[i];
    }
    return '';
  }

  /* 协议标识归一化为后端 code（兼容显示名如 'OPC UA' / 'IEC 101' 与 code 本身） */
  function protoCodeOf(proto){
    const raw = asText(proto).trim().toLowerCase();
    if(!raw) return '';
    if(typeof PROTO_ADAPTER !== 'undefined'){
      const a = PROTO_ADAPTER[proto] || Object.values(PROTO_ADAPTER).find(x => x && (String(x.code || '').toLowerCase() === raw || String(x.backend || '').toLowerCase() === raw));
      if(a && a.code) return String(a.code).toLowerCase();
    }
    return raw;
  }
  /* 协议能力元数据（未拉取 / 未知协议返回 null） */
  function protocolCapsOf(proto){
    const code = protoCodeOf(proto);
    return code ? (state.protocolCaps[code] || null) : null;
  }
  /* 协议是否支持写入（P2：按 /api/protocols 的 capabilities.supports_write 门控） */
  function protocolSupportsWrite(proto){
    if(!isLive()) return true;
    const caps = protocolCapsOf(proto);
    if(caps && typeof caps.supports_write === 'boolean') return caps.supports_write;
    return true;
  }

  /* 后端 PointConfig → 前端测点对象（字段对齐 js/model.js 的 P(...) 结构） */
  function mapPoint(p, row, proto){
    /* 协议不支持写入时，点位权限强制回落只读（不让不可写协议的点位显示可写）；
       后端 write_only=true 恢复「只写」权限，避免保存刷新后退化成「读写」 */
    const writable = p.writable === true && protocolSupportsWrite(proto);
    const perm = writable ? (p.write_only === true ? 'w' : 'rw') : 'r';
    const native = isNativeProtocolCode(proto);
    const type = native ? asText(p.data_type) : mapType(p.data_type);
    const bw = mapByteWord(p.byte_order);
    const q = row ? mapQuality(row.quality, row.consecutive_failures) : 'GOOD';
    const qr = row && row.consecutive_failures >= 1 ? (row.consecutive_failures >= 3 ? 'timeout' : 'stale') : '';
    /* 描述优先取后端落库的 description；未配置时沿用公式/偏移的展示性兜底（保存时会识别为未改动，不写回 description） */
    let desc = '';
    if(p.description !== null && p.description !== undefined && p.description !== '') desc = String(p.description);
    else if(p.formula) desc = '公式: ' + p.formula;
    else if(p.offset !== null && p.offset !== undefined && Number(p.offset) !== 0) desc = '偏移: ' + p.offset;
    const unit = asText(p.unit);
    return {
      name: asText(p.name || p.id),
      val: row ? fmtVal(row.last_good_value) : '—',
      unit: unit || '—',
      type: type,
      scale: String(p.scale === undefined || p.scale === null ? 1 : p.scale),
      perm: perm,
      desc: desc,
      cmd: '—',
      wr: perm === 'r' ? 'r' : 'w',
      addr: native ? (asText(p.address) || '—') : addrOf(p),
      byte: bw.byte,
      word: bw.word,
      di: native ? '—' : (asText(p.data_id || '—') || '—'),
      q: q,
      qr: qr,
      en: p.enabled !== false,
      reg: native ? '—' : regOf(p.function_code, type, perm),
      pid: asText(p.id),
      /* 后端 PointConfig 的采集 / 换算 / 报警 / 写入参数：回填到前端模型，抽屉可编辑并落盘 */
      interval: String(Number(p.interval) >= 1 ? Number(p.interval) : 1),
      timeout: (p.timeout_ms === null || p.timeout_ms === undefined) ? '' : String(p.timeout_ms),
      offset: String(p.offset === null || p.offset === undefined ? 0 : p.offset),
      ...(function(){
        const rp = (p.report_policy && typeof p.report_policy === 'object') ? p.report_policy : null;
        return {
          /* 上报策略统一由北向目标参数决定，点位不保留覆盖 */
          reportStrategy: '', reportWindow: '', reportFunc: 'last', deadband: '0', heartbeat: '0'
        };
      })(),
      ct: (p.ct_ratio === null || p.ct_ratio === undefined) ? '' : String(p.ct_ratio),
      pt: (p.pt_ratio === null || p.pt_ratio === undefined) ? '' : String(p.pt_ratio),
      formula: asText(p.formula || ''),
      alarmHi: (p.alarm_high === null || p.alarm_high === undefined) ? '' : String(p.alarm_high),
      alarmLo: (p.alarm_low === null || p.alarm_low === undefined) ? '' : String(p.alarm_low),
      writeMin: (p.write_min === null || p.write_min === undefined) ? '' : String(p.write_min),
      writeMax: (p.write_max === null || p.write_max === undefined) ? '' : String(p.write_max)
    };
  }

  /* ---------- 模型写入（就地替换，保持各模块持有的对象引用不变） ---------- */

  function clearModels(){
    Object.keys(driverConfigs).forEach(k => delete driverConfigs[k]);
    Object.keys(channelConfigs).forEach(k => delete channelConfigs[k]);
    Object.keys(deviceMeta).forEach(k => delete deviceMeta[k]);
    Object.keys(devicePoints).forEach(k => delete devicePoints[k]);
    state.pointIndex.clear();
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
      if(asText(p.bus) !== busKey) return;
      const sec = Number(p.interval);
      if(isFinite(sec) && sec > 0 && (!min || sec < min)) min = sec;
    });
    return min || 1;
  }

  function buildChannels(buses, allPoints){
    const seenDrvLabels = new Set();
    (buses || []).forEach((bus, idx) => {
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
        const acq = driverConfigs[label].acq;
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
    devicePoints[key] = (pts || []).map(p => {
      const pid = p && p.id ? asText(p.id) : '';
      const pt = mapPoint(p, rowByPoint.get(p && p.id), meta.proto);
      if(meta.meterType === '电表'){
        if(pt.ct !== '' && Number(pt.ct) === metaCt) pt.ct = '';
        if(pt.pt !== '' && Number(pt.pt) === metaPt) pt.pt = '';
      }
      /* 模板展开点位（不在 config.points 中）：live 模式下只读，编辑必须去「点位模板」页 */
      if(pid && !state.remotePointIds.has(pid)){
        state.expandedIds.add(pid);
        pt._backendExpanded = true;
      }
      return pt;
    });
    const ch = channelConfigs[meta.chId];
    if(ch) ch.devices = (ch.devices || 0) + 1;
  }

  function applyStatus(status, updateOffline){
    const rows = (status && Array.isArray(status.point_rows)) ? status.point_rows : [];
    const rowMap = new Map();
    rows.forEach(r => { if(r && r.point_id) rowMap.set(r.point_id, r); });
    let offlineChanged = false;
    Object.keys(devicePoints).forEach(devKey => {
      const pts = devicePoints[devKey];
      let seen = 0, badN = 0, physicalN = 0;
      pts.forEach(pt => {
        /* 虚拟点位不在调度器 point_rows 中，离线判定只能统计物理点位 */
        if(!pt || pt.virt) return;
        physicalN++;
        const row = rowMap.get(pt.pid);
        if(!row) return;
        seen++;
        pt.val = fmtVal(row.last_good_value);
        pt.q = mapQuality(row.quality, row.consecutive_failures);
        pt.qr = row.consecutive_failures >= 1 ? (row.consecutive_failures >= 3 ? 'timeout' : 'stale') : '';
        if(pt.q === 'BAD') badN++;
      });
      const meta = deviceMeta[devKey];
      if(meta){
        const nextOffline = physicalN > 0 && seen === physicalN && badN === physicalN;
        if(updateOffline && meta.offline !== nextOffline){
          offlineChanged = true;
          meta.offline = nextOffline;
        }else if(meta.offline === undefined){
          meta.offline = nextOffline;
        }else if(!updateOffline){
          meta.offline = nextOffline;
        }
      }
    });
    return offlineChanged;
  }

  function rebuildPointIndex(){
    state.pointIndex.clear();
    Object.keys(devicePoints).forEach(devKey => {
      (devicePoints[devKey] || []).forEach((pt, i) => {
        if(pt.pid) state.pointIndex.set(pt.pid, { devKey: devKey, i: i });
      });
    });
  }

  /* 后端设备模板 / 模板点位 → 前端 pointTemplates（只读展示用） */
  function applyTemplates(tpls){
    const list = Array.isArray(tpls) ? tpls : [];
    state.remoteTemplates = list;
    state.templateRawById = new Map();
    state.templateNames = list.map(t => asText(t && t.name)).filter(Boolean);
    pointTemplates.length = 0;
    list.forEach((t, ti) => {
      const protoCodeVal = protocolCode(t.protocol);
      const tplEditable = ['modbus','dlt645','cjt188'].indexOf(protoCodeVal) >= 0;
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
        _readonly: !tplEditable,
        meterType: meterTypeVal,
        pt: String(isFinite(tplPt) && tplPt > 0 ? tplPt : '1'),
        ct: String(isFinite(tplCt) && tplCt > 0 ? tplCt : '1'),
        defaultInterval: String(Number(t.default_interval) >= 1 ? Number(t.default_interval) : 5),
        defaultByteOrder: canonByteOrder(t.default_byte_order),
        note: asText(t.description || ''),
        points: (Array.isArray(t.points) ? t.points : []).map(pt => {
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
        fwTargets.push({
          name: asText(t.name), proto: t.proto === 'Webhook' ? 'Webhook' : 'MQTT',
          host: asText(t.host), port: asText(t.port), on: on,
          state: on ? '待连接' : '未启用',
          opts: (t.opts && typeof t.opts === 'object') ? t.opts : {},
          send: send,
          rules: Array.isArray(t.rules) ? t.rules : []
        });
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
    else if(curPage === 'toolbox' && typeof renderToolbox === 'function') renderToolbox();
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
    let touched = false;
    list.forEach(dp => {
      if(!dp || !dp.point_id) return;
      const pid = String(dp.point_id);
      let loc = state.pointIndex.get(pid);
      let pt = loc ? (devicePoints[loc.devKey] || [])[loc.i] : null;
      /* 本地新增/删除/改 PID 后索引可能滞后：发现缺项或下标漂移时重建一次再定位，
         避免把实时值错写到相邻点位 */
      if(!pt || String(pt.pid || '') !== pid){
        rebuildPointIndex();
        loc = state.pointIndex.get(pid);
        pt = loc ? (devicePoints[loc.devKey] || [])[loc.i] : null;
      }
      if(!pt) return;
      pt.val = fmtVal(dp.value);
      pt.q = mapQuality(dp.quality, null);
      const reason = mapReason(dp.quality_reason);
      pt.qr = reason || (pt.q === 'BAD' ? 'timeout' : (pt.q === 'UNCERTAIN' ? 'stale' : ''));
      touched = true;
    });
    if(!touched) return;
    if(typeof applyPointRuntime === 'function') applyPointRuntime();
    if(typeof curPage !== 'undefined' && curPage === 'overview' && typeof renderOverview === 'function'){
      if(!state.overviewTimer){
        state.overviewTimer = setTimeout(() => {
          state.overviewTimer = 0;
          renderOverview();
        }, 1000);
      }
    }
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
    host.insertBefore(el, host.firstChild);
    return el;
  }
  function setBadge(text, cls){
    const el = ensureBadge();
    if(!el) return;
    el.textContent = text;
    el.className = 'live-badge' + (cls ? (' ' + cls) : '');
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
    state.pollTimer = setInterval(refreshStatus, POLL_MS);
  }
  async function refreshStatus(){
    if(!isLive() || !GwApi.isAuthenticated) return;
    if(document && document.visibilityState === 'hidden') return;
    const gen = state.sessionGen;
    try{
      const [s, paused, alarmSnap, currentSnap] = await Promise.all([
        GwApi.getStatus(),
        GwApi.getPausedBuses().catch(() => null),
        GwApi.getAlarmEvents(100).catch(() => null),
        GwApi.getActiveAlarms(50).catch(() => null)
      ]);
      if(!sessionValid(gen)) return;
      state.status = s || {};
      if(alarmSnap || currentSnap || state.alarmCache){
        state.alarmCache = mergeAlarmSnap(state.alarmCache, alarmSnap, currentSnap);
        if(typeof invalidateAlarmTrigCache === 'function') invalidateAlarmTrigCache();
      }
      if(paused && Array.isArray(paused.paused_buses)) applyPausedBuses(paused.paused_buses);
      const offlineChanged = applyStatus(state.status, true);
      if(offlineChanged){
        /* 只就地刷新设备行圆点/离线文案与计数，不整树重建 + 模拟点击：
           否则后台 10s 轮询翻转在线状态时会把正在编辑的对象参数表单踢回测点表并触发未保存确认。 */
        if(typeof syncDevRow === 'function'){
          document.querySelectorAll('#tree .tree-row.dev').forEach(row => {
            const devId = row.dataset.dev;
            if(devId && deviceMeta[devId]) syncDevRow(devId, row);
          });
          if(typeof syncTreeCnt === 'function') syncTreeCnt();
        }else if(typeof renderTree === 'function'){
          renderTree();
        }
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

  /* ---------- 写链路 4a：前端模型 → 后端 GatewayConfig（合并保留未映射字段） ---------- */

  function cloneJson(v){ return JSON.parse(JSON.stringify(v)); }
  function safeIdPart(s){ return asText(s).replace(/[^A-Za-z0-9_.-]/g, '_') || 'dev'; }
  function reverseParity(label){
    const s = String(label || '');
    if(s.indexOf('偶') === 0) return 'even';
    if(s.indexOf('奇') === 0) return 'odd';
    return 'none';
  }
  function backendProtoInfo(label, fallback){
    const s = String(label || '').trim();
    if(typeof PROTO_ADAPTER !== 'undefined' && PROTO_ADAPTER[s] && PROTO_ADAPTER[s].code){
      const a = PROTO_ADAPTER[s];
      if(a.code === 'modbus') return { protocol: 'modbus', modbus_mode: a.backend === 'modbus' && /ASCII/i.test(s) ? 'ascii' : 'rtu' };
      return { protocol: a.backend || a.code };
    }
    if(/^Modbus\s*ASCII/i.test(s)) return { protocol: 'modbus', modbus_mode: 'ascii' };
    if(/^Modbus/i.test(s)) return { protocol: 'modbus', modbus_mode: 'rtu' };
    if(/^DL\/T\s*645/i.test(s)) return { protocol: 'dlt645' };
    if(/^CJ\/T\s*188/i.test(s)) return { protocol: 'cjt188' };
    if(/^IEC\s*101|^IEC\s*60870-5-101/i.test(s)) return { protocol: 'iec101' };
    if(/^IEC\s*104|^IEC\s*60870-5-104/i.test(s)) return { protocol: 'iec104' };
    if(/^BACnet/i.test(s)) return { protocol: 'bacnet' };
    if(/^西门子|^S7/i.test(s)) return { protocol: 's7comm' };
    if(/^三菱|^MC/i.test(s)) return { protocol: 'mc' };
    if(/^OPC\s*UA/i.test(s)) return { protocol: 'opcua' };
    return { protocol: fallback || 'modbus' };
  }
  function emptyTemplateName(proto){
    if(proto === 'cjt188') return '空模板_CJT188';
    if(proto === 'dlt645') return '空模板_DLT645';
    if(proto === 'modbus') return '空模板_Modbus';
    return '空模板_' + String(proto || '').toUpperCase();
  }
  function backendDataTypeOf(frontType, remoteDt){
    if(remoteDt && mapType(remoteDt) === frontType) return remoteDt;
    if(frontType === 'Float') return 'f32';
    if(frontType === 'Short') return 'i16';
    if(frontType === 'Boolean') return 'u16';
    return 'u16';
  }
  function backendByteOrderOf(byteLabel, wordLabel, remoteBo){
    let bo = 'ABCD';
    if(byteLabel === '小端' && wordLabel === '低字在前') bo = 'DCBA';
    else if(byteLabel === '大端' && wordLabel === '低字在前') bo = 'CDAB';
    else if(byteLabel === '小端' && wordLabel === '高字在前') bo = 'BADC';
    if(remoteBo === null && bo === 'ABCD') return null;
    return bo;
  }
  function backendFcOf(reg, perm){
    const w = (perm === 'rw' || perm === 'w');
    if(reg === '线圈(0xxxx)') return w ? 5 : 1;
    if(reg === '离散输入(1xxxx)') return 2;
    if(reg === '输入寄存器(3xxxx)') return 4;
    if(reg === '保持寄存器(4xxxx)') return w ? 6 : 3;
    return null;
  }
  /* 与后端 template.rs::modbus_display_address 同一口径：Modbus 的 PointConfig.address
     是 5 位展示地址（区号 + 1 基偏移），不是从站地址；校验重复寻址时会用到它。 */
  function modbusDisplayAddr(fc, addrNum){
    const n = Number(addrNum);
    const offset = n + 1;
    if(!isFinite(offset) || offset < 1 || offset > 9999) return String(addrNum);
    const head = (fc === 1 || fc === 5 || fc === 15) ? '0'
      : fc === 2 ? '1'
      : fc === 4 ? '3' : '4';
    return head + String(offset).padStart(4, '0');
  }

  /* 生成整份待提交配置：以最近一次 GET /api/config 为底（保留 mqtt/webhook/ntp/web 等
     未映射节与未知字段），只覆盖前端负责的 buses / devices / points 三节。 */
  function serializeConfig(){
    const remote = cloneJson(state.remoteCfg || {});
    const remoteBuses = Array.isArray(remote.buses) ? remote.buses : [];
    const remoteBusByPort = new Map(remoteBuses.map(b => [asText(b && b.port_name), b]));
    const remoteDevices = Array.isArray(remote.devices) ? remote.devices : [];
    const remoteDevById = new Map(remoteDevices.map(d => [asText(d && d.id), d]));
    const remotePoints = Array.isArray(remote.points) ? remote.points : [];
    const remotePtById = new Map(remotePoints.map(p => [asText(p && p.id), p]));

    /* 总线：前端通道 = 后端 bus */
    const outBuses = [];
    Object.keys(channelConfigs).forEach(id => {
      const c = channelConfigs[id] || {};
      const src = remoteBusByPort.get(id) || {};
      const bus = Object.assign({}, src);
      bus.port_name = id;
      const info = backendProtoInfo(c.proto, src.protocol);
      bus.protocol = info.protocol;
      const proto = info.protocol;
      const net = c.network || {};
      /* 前端已适配 9 种协议：按表单写回；未知协议仍原样透传，绝不改写 tcp_addr / 协议专属字段 */
      const adapted = ['modbus','dlt645','cjt188','iec101','iec104','bacnet','s7comm','mc','opcua'].indexOf(proto) >= 0;
      if(!adapted && src.port_name){
        outBuses.push(bus);
        return;
      }
      if(proto === 'modbus'){
        bus.modbus_mode = info.modbus_mode || 'rtu';
        if(src.variant !== undefined && src.variant !== null && src.variant !== '') bus.variant = bus.modbus_mode;
        if(c.mode === 'network'){
          bus.tcp_addr = (net.ip && net.port) ? (String(net.ip) + ':' + String(net.port)) : (src.tcp_addr || null);
        }else{
          bus.tcp_addr = null;
        }
      }else if(proto === 'dlt645' || proto === 'cjt188' || proto === 'iec101'){
        bus.tcp_addr = null;
        if(proto === 'dlt645' && !bus.dlt645_version) bus.dlt645_version = '2007';
      }else{
        /* 网络型原生协议：按协议拼装 tcp_addr，并保留各自协议专属字段 */
        if(proto === 'opcua'){
          const ep = asText(net.endpoint).trim();
          bus.tcp_addr = ep || src.tcp_addr || null;
          /* OPC UA 的 opcua 认证/安全配置未在前端表单暴露：沿用 src 克隆值 */
        }else{
          const host = asText(net.ip).trim();
          const port = asText(net.port).trim();
          if(host && port){
            if(proto === 's7comm'){
              const rack = (net.rack === undefined || net.rack === null || net.rack === '') ? '0' : String(net.rack).trim();
              const slot = (net.slot === undefined || net.slot === null || net.slot === '') ? '2' : String(net.slot).trim();
              bus.tcp_addr = host + ':' + port + '?rack=' + rack + '&slot=' + slot;
            }else{
              bus.tcp_addr = host + ':' + port;
            }
          }else{
            bus.tcp_addr = src.tcp_addr || null;
          }
        }
        if(proto === 'iec104'){
          const curAsdu = c.asduLen === undefined ? (c._origAsduLen || '') : String(c.asduLen);
          const origAsdu = c._origAsduLen || '';
          if(src.port_name && curAsdu === origAsdu){
            /* 未改动：保留后端原值（null 表示默认 2 字节） */
          }else if(curAsdu === '1' || curAsdu === '2'){
            bus.asdu_addr_len = Number(curAsdu);
          }else{
            bus.asdu_addr_len = null;
          }
        }
        if(proto === 'mc'){
          const curVar = c.variant === undefined ? (c._origVariant || '') : String(c.variant);
          const origVar = c._origVariant || '';
          if(src.port_name && curVar === origVar){
            /* 未改动：保持后端原值 */
          }else{
            bus.variant = curVar || '3e';
          }
        }
      }
      const ser = c.serial || {};
      bus.baud_rate = Number(ser.baud) || Number(src.baud_rate) || 9600;
      bus.parity = reverseParity(ser.parity);
      bus.data_bits = Number(ser.data) || Number(src.data_bits) || 8;
      bus.stop_bits = Number(ser.stop) || Number(src.stop_bits) || 1;
      /* 通道级通信时序（timeout / retry / gap）直接映射到后端 bus 字段：
         - 每条通道独立保存自己的超时、重试次数与重试间隔，互不影响；
         - 已有总线仅在通道表单值确实变化时覆盖对应字段，未改动的总线保持原值；
         - 周期不在此映射（由每个点位 interval 决定）。 */
      const timing = c.timing || {};
      const drvKey = c.drv || c.proto;
      const drvCfg = driverConfigs[drvKey] || driverConfigs[c.proto] || null;
      const acq = (drvCfg && drvCfg.acq) ? drvCfg.acq : null;
      const chTimeout = Number(timing.timeout !== undefined && timing.timeout !== '' ? timing.timeout : net.timeout) || 0;
      const chRetry = Number(timing.retry);
      const chGap = Number(timing.gap);
      const acqTimeout = acq ? Number(acq.timeout) : NaN;
      const acqRetry = acq ? Number(acq.retry) : NaN;
      const acqGap = acq ? Number(acq.gap) : NaN;
      if(!src.port_name){
        bus.timeout_ms = chTimeout >= 1 ? chTimeout : ((isFinite(acqTimeout) && acqTimeout >= 1) ? acqTimeout : 1000);
        bus.retry_count = (isFinite(chRetry) && chRetry >= 0) ? chRetry : ((isFinite(acqRetry) && acqRetry >= 0) ? acqRetry : 3);
        bus.retry_delay_ms = (isFinite(chGap) && chGap >= 1) ? chGap : ((isFinite(acqGap) && acqGap >= 1) ? acqGap : 1000);
        if(!bus.modbus_mode) bus.modbus_mode = 'rtu';
        if(!bus.dlt645_version) bus.dlt645_version = '2007';
      }else{
        const srcTimeout = Number(src.timeout_ms === undefined || src.timeout_ms === null ? 1000 : src.timeout_ms);
        const srcRetry = Number(src.retry_count === undefined || src.retry_count === null ? 3 : src.retry_count);
        const srcGap = Number(src.retry_delay_ms === undefined || src.retry_delay_ms === null ? 1000 : src.retry_delay_ms);
        if(chTimeout >= 1 && chTimeout !== srcTimeout) bus.timeout_ms = chTimeout;
        if(isFinite(chRetry) && chRetry >= 0 && chRetry !== srcRetry) bus.retry_count = chRetry;
        if(isFinite(chGap) && chGap >= 1 && chGap !== srcGap) bus.retry_delay_ms = chGap;
      }
      outBuses.push(bus);
    });

    /* 设备与点位：直配点位写回 config.points；模板展开点位只读跳过（不重复写进 cfg.points） */
    const outDevices = [];
    const outPoints = [];
    const assignedIds = new Set();
    Object.keys(deviceMeta).forEach(devKey => {
      const meta = deviceMeta[devKey] || {};
      const ch = channelConfigs[meta.chId] || {};
      const rdev = remoteDevById.get(devKey);
      const unbound = devKey.indexOf('__unbound__') === 0;
      const info = backendProtoInfo(ch.proto, (rdev && rdev.protocol) || meta.proto);
      const bproto = info.protocol;

      let dev = null;
      if(!unbound){
        dev = Object.assign({}, rdev || {});
        dev.id = devKey;
        dev.name = asText(meta.name || devKey);
        dev.bus = asText(meta.chId || '');
        dev.protocol = bproto;
        const addrRaw = asText(meta.addr === '—' ? '' : meta.addr);
        if(!rdev) dev.address = addrRaw || '1';
        else if(addrRaw && addrRaw !== asText(rdev.address || '')) dev.address = addrRaw;
        if(bproto === 'modbus'){
          const n = Number(dev.address);
          if(Number.isInteger(n) && n >= 1 && n <= 247) dev.slave_id = n;
          else if(rdev) dev.slave_id = (rdev.slave_id === undefined ? null : rdev.slave_id);
          else dev.slave_id = null;
        }
        /* 设备级计量类型 / 变比默认值：落盘到 DeviceConfig，电表设备展开点位时生效 */
        const mt = String(meta.meterType || '').trim();
        dev.meter_type = mt || '其它';
        const ptR = Number(meta.pt);
        const ctR = Number(meta.ct);
        dev.pt_ratio = (isFinite(ptR) && ptR > 0) ? ptR : null;
        dev.ct_ratio = (isFinite(ctR) && ctR > 0) ? ctR : null;
        /* 后端对默认值使用 skip_serializing_if 省略；远端缺失且前端仍为默认值时不要补键，
           否则 deepEq 会把所有默认设备判为变更，每次保存触发全量更新 */
        if(rdev){
          if(rdev.meter_type === undefined && dev.meter_type === '其它') delete dev.meter_type;
          if(rdev.pt_ratio === undefined && (dev.pt_ratio === null || dev.pt_ratio === 1)) delete dev.pt_ratio;
          if(rdev.ct_ratio === undefined && (dev.ct_ratio === null || dev.ct_ratio === 1)) delete dev.ct_ratio;
        }
        if(!rdev){
          dev.template = asText(meta.template) || emptyTemplateName(bproto);
          dev.address_map = null;
          dev.interval = null;
          dev.byte_order = null;
        }else{
          if(dev.address_map === undefined) dev.address_map = null;
          if(dev.interval === undefined) dev.interval = null;
          /* 后端 byte_order 缺省时省略该键：保持 undefined 不补 null，避免 deepEq 永远判差异 */
          if(dev.slave_id === undefined) dev.slave_id = null;
        }
        outDevices.push(dev);
      }

      const pts = devicePoints[devKey] || [];
      pts.forEach((p, idx) => {
        /* 虚拟点位由 /api/point-tools/virtual 管理，不进 config.points，跳过整包序列化 */
        if(p && p.virt) return;
        const origPid = asText(p.pid);
        const isExpanded = !origPid || (!state.remotePointIds.has(origPid) && state.expandedIds.has(origPid));
        if(isExpanded) return;
        const rp = state.remotePointIds.has(origPid) ? remotePtById.get(origPid) : null;
        const pt = Object.assign({}, rp || {});
        let pid = origPid;
        const taken = id => assignedIds.has(id) || (state.remotePointIds.has(id) && !(rp && rp.id === id));
        if(!pid || taken(pid)){
          const base = safeIdPart(devKey || 'dev') + '.' + safeIdPart(pid || ('p' + (idx + 1)));
          let cand = base, n = 2;
          while(taken(cand)) cand = base + '_' + (n++);
          pid = cand;
        }
        assignedIds.add(pid);
        pt.id = pid;
        pt.name = asText(p.name || pid);
        pt.device_id = unbound ? null : devKey;
        pt.bus = asText(meta.chId || (rp && rp.bus) || '');
        pt.protocol = bproto;
        pt.unit = (p.unit === '—' || p.unit === '') ? null : asText(p.unit);
        /* 描述：未改动的「公式/偏移」展示兜底不写回 description，避免污染配置 */
        const rpDesc = (rp && rp.description !== null && rp.description !== undefined) ? String(rp.description) : '';
        const rpFallback = rp
          ? (rp.formula ? ('公式: ' + rp.formula)
            : ((rp.offset !== null && rp.offset !== undefined && Number(rp.offset) !== 0) ? ('偏移: ' + rp.offset) : ''))
          : '';
        const frontDesc = asText(p.desc);
        if(rp){
          if(frontDesc === rpDesc){
            if(rp.description === undefined) delete pt.description;
            else pt.description = rp.description;
          }else if(rpDesc === '' && frontDesc === rpFallback) pt.description = null;
          else pt.description = frontDesc === '' ? null : frontDesc;
        }else{
          pt.description = frontDesc === '' ? null : frontDesc;
        }
        pt.enabled = p.en !== false;
        if(rp && rp.enabled === undefined && pt.enabled === true) delete pt.enabled;
        const sc = Number(p.scale);
        pt.scale = isFinite(sc) ? sc : (rp ? rp.scale : 1);
        /* 采集 / 换算 / 报警 / 写入参数：前端模型有值即写回后端；旧模型缺字段时保留后端原值 */
        const optNum = (v, fallback) => {
          if(v === undefined) return fallback === undefined ? null : fallback;
          const t = String(v == null ? '' : v).trim();
          if(t === '') return null;
          const n = Number(t);
          return isFinite(n) ? n : (fallback === undefined ? null : fallback);
        };
        const numOr = (v, fallback) => {
          if(v === undefined) return fallback === undefined ? 0 : fallback;
          const t = String(v == null ? '' : v).trim();
          if(t === '') return fallback === undefined ? 0 : fallback;
          const n = Number(t);
          return isFinite(n) ? n : (fallback === undefined ? 0 : fallback);
        };
        const ivNum = Number(p.interval);
        pt.interval = Number.isInteger(ivNum) && ivNum >= 1 ? ivNum : ((rp && Number(rp.interval) >= 1) ? Number(rp.interval) : 1);
        pt.timeout_ms = optNum(p.timeout, rp ? rp.timeout_ms : null);
        if(rp && rp.timeout_ms === undefined && pt.timeout_ms === null) delete pt.timeout_ms;
        pt.offset = numOr(p.offset, rp ? rp.offset : 0);
        /* 上报策略统一在北向配置「目标与参数」配置；点位不保存覆盖 */
        pt.report_policy = null;
        pt.ct_ratio = p.ct === undefined ? (rp ? rp.ct_ratio : null) : optNum(p.ct, null);
        pt.pt_ratio = p.pt === undefined ? (rp ? rp.pt_ratio : null) : optNum(p.pt, null);
        pt.formula = p.formula === undefined ? (rp ? rp.formula : null) : (asText(p.formula).trim() || null);
        pt.alarm_high = p.alarmHi === undefined ? (rp ? rp.alarm_high : null) : optNum(p.alarmHi, null);
        pt.alarm_low = p.alarmLo === undefined ? (rp ? rp.alarm_low : null) : optNum(p.alarmLo, null);
        pt.write_min = p.writeMin === undefined ? (rp ? rp.write_min : null) : optNum(p.writeMin, null);
        pt.write_max = p.writeMax === undefined ? (rp ? rp.write_max : null) : optNum(p.writeMax, null);
        const nativeP = isNativeProtocolCode(bproto);
        if(nativeP){
          /* 原生协议：data_type 直接使用协议原生字符串；空串表示默认（不写 null 之外的猜测值） */
          if(p.type === undefined) pt.data_type = rp ? (rp.data_type === undefined ? null : rp.data_type) : null;
          else pt.data_type = String(p.type).trim() === '' ? null : String(p.type).trim();
        }else{
          pt.data_type = backendDataTypeOf(p.type, rp && rp.data_type);
        }
        pt.byte_order = backendByteOrderOf(p.byte, p.word, rp && rp.byte_order);
        if(bproto === 'modbus'){
          const addrN = (typeof addrNum === 'function') ? addrNum(p.addr) : null;
          if(addrN !== null) pt.address_num = addrN;
          else if(rp && rp.address_num !== undefined) pt.address_num = rp.address_num;
          else pt.address_num = 0;
          pt.data_id = rp ? (rp.data_id === undefined ? null : rp.data_id) : null;
          const expectedPerm = rp ? (rp.writable === true ? 'rw' : 'r') : null;
          const expectedReg = rp ? regOf(rp.function_code, mapType(rp.data_type), expectedPerm) : null;
          const permNow = (p.perm === 'rw' || p.perm === 'w') ? 'rw' : 'r';
          if(rp && p.reg === expectedReg && permNow === expectedPerm){
            pt.function_code = rp.function_code;
            pt.writable = rp.writable === true;
          }else{
            const fc = backendFcOf(p.reg, p.perm);
            if(fc !== null) pt.function_code = fc;
            else if(rp && rp.function_code !== undefined) pt.function_code = rp.function_code;
            else pt.function_code = 3;
            pt.writable = permNow === 'rw';
          }
        }else if(nativeP){
          /* IEC101/104、BACnet、S7、MC、OPC UA：address 为协议原生地址；data_id / address_num 不参与寻址 */
          const rawAddr = (p.addr === undefined || p.addr === null) ? '' : asText(p.addr).trim();
          if(rawAddr && rawAddr !== '—') pt.address = rawAddr;
          else if(rp) pt.address = (rp.address === undefined ? null : rp.address);
          else pt.address = '';
          pt.data_id = rp ? (rp.data_id === undefined ? null : rp.data_id) : null;
          pt.address_num = (rp && rp.address_num !== undefined) ? rp.address_num : null;
          pt.function_code = (rp && rp.function_code !== undefined) ? rp.function_code : null;
          pt.writable = (p.perm === 'rw' || p.perm === 'w');
          if(!rp){
            pt.slave_id = null;
            pt.register_count = null;
            pt.modbus_register = null;
          }
        }else{
          const diRaw = (p.di && p.di !== '—') ? asText(p.di).trim() : ((rp && rp.data_id) || '');
          /* 后端 data_id 要求纯十六进制（不含展示后缀 H） */
          const di = diRaw ? diRaw.replace(/H$/i, '') : null;
          pt.data_id = di;
          if(rp){
            if(rp.address_num !== undefined) pt.address_num = rp.address_num;
            if(rp.function_code !== undefined) pt.function_code = rp.function_code;
          }else{
            pt.address_num = null;
            pt.function_code = 3;
          }
          pt.writable = (p.perm === 'rw' || p.perm === 'w');
        }
        /* 只写权限持久化：与 writable 配套落盘，读取时由 mapPoint 还原为 perm='w' */
        pt.write_only = p.perm === 'w';
        if(rp && rp.write_only === undefined && pt.write_only === false) delete pt.write_only;
        if(rp && bproto === 'modbus' && (rp.address_num !== pt.address_num || rp.function_code !== pt.function_code)){
          pt.address = modbusDisplayAddr(pt.function_code, pt.address_num);
        }
        if(bproto === 'modbus'){
          /* 设备从站地址变更后，已有测点也必须跟随新 slave_id；否则点位仍按旧从站采集，
             界面显示新地址但采集全部超时/读错表。 */
          const devAddr = (dev && dev.address) || (meta.addr !== '—' ? asText(meta.addr) : '');
          const sn = Number((dev && dev.slave_id !== null && dev.slave_id !== undefined) ? dev.slave_id : devAddr);
          if(Number.isInteger(sn) && sn >= 1 && sn <= 247) pt.slave_id = sn;
          else if(!rp) pt.slave_id = 1;
        }
        if(!rp && bproto === 'modbus'){
          pt.address = modbusDisplayAddr(pt.function_code, pt.address_num);
          pt.register_count = p.type === 'Float' ? 2 : 1;
          pt.modbus_register = null;
        }else if(!rp && !nativeP){
          const devAddr = (dev && dev.address) || (meta.addr !== '—' ? asText(meta.addr) : '');
          pt.address = devAddr || '1';
          pt.slave_id = null;
          pt.register_count = p.type === 'Float' ? 2 : 1;
          pt.modbus_register = null;
        }
        outPoints.push(pt);
      });
    });

    remote.buses = outBuses;
    remote.devices = outDevices;
    remote.points = outPoints;
    /* 报警规则由报警页经 PUT /api/alarm-rules 独立落盘、底稿刷新是异步的；
       整包保存时用当前本地模型覆盖，避免用旧 remoteCfg 快照把刚改的规则覆盖回退 */
    if(typeof alarmRules !== 'undefined' && Array.isArray(alarmRules)){
      remote.alarm_rules = alarmRules.map(r => ({
        id: asText(r && r.id), name: asText(r && r.name),
        level: asText(r && r.level) || 'warn', dev: asText(r && r.dev), pt: asText(r && r.pt),
        cond: asText(r && r.cond) || 'gt', hi: asText(r && r.hi), lo: asText(r && r.lo),
        hold: asText(r && r.hold) || '0', action: asText(r && r.action) || 'log',
        en: asText(r && r.en) || '1'
      }));
    }
    return remote;
  }

  function schedulePush(){
    if(!isLive()) return;
    if(state.pushTimer) clearTimeout(state.pushTimer);
    state.pushTimer = setTimeout(() => {
      state.pushTimer = 0;
      pushConfig();
    }, 500);
  }
  /* 事务式创建链路：由调用方显式 await pushConfig，取消已排队的防抖推送避免重复提交 */
  function cancelScheduledPush(){
    if(state.pushTimer){ clearTimeout(state.pushTimer); state.pushTimer = 0; }
  }
  /* 创建失败并本地回滚后，远端底稿已刷新，清除失败徽标避免误报仍有未写入变更 */
  function clearPushFailed(){
    state.pushFailed = false;
    syncLiveBadge();
  }

  /* ---------- 写链路 4b：按资源差异调用设备 / 点位 / 模板 CRUD ---------- */

  function canon(v){
    if(v === undefined) return 'null';
    if(v === null || typeof v !== 'object') return JSON.stringify(v);
    if(Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  }
  function deepEq(a, b){ return canon(a) === canon(b); }

  /* 仅提交 DevicePayload 字段（避免把 DeviceConfig 内部字段/未知字段带进请求体） */
  function devicePayload(dev){
    return {
      id: asText(dev.id),
      name: asText(dev.name),
      template: asText(dev.template),
      bus: asText(dev.bus),
      protocol: asText(dev.protocol),
      address: asText(dev.address),
      slave_id: (dev.slave_id === undefined ? null : dev.slave_id),
      interval: (dev.interval === undefined ? null : dev.interval),
      byte_order: (dev.byte_order === undefined ? null : dev.byte_order),
      meter_type: (dev.meter_type === undefined ? null : dev.meter_type),
      pt_ratio: (dev.pt_ratio === undefined ? null : dev.pt_ratio),
      ct_ratio: (dev.ct_ratio === undefined ? null : dev.ct_ratio)
    };
  }
  /* 提交 PointPayload 字段（PUT /api/points/:id 为整行覆盖语义，必须带齐所有可编辑字段） */
  function pointPayload(pt){
    return {
      id: asText(pt.id),
      device_id: (pt.device_id === undefined ? null : pt.device_id),
      name: (pt.name === undefined ? null : pt.name),
      bus: asText(pt.bus),
      protocol: asText(pt.protocol),
      address: asText(pt.address),
      slave_id: (pt.slave_id === undefined ? null : pt.slave_id),
      address_num: (pt.address_num === undefined ? null : pt.address_num),
      data_id: (pt.data_id === undefined ? null : pt.data_id),
      function_code: (pt.function_code === undefined ? null : pt.function_code),
      data_type: (pt.data_type === undefined ? null : pt.data_type),
      byte_order: (pt.byte_order === undefined ? null : pt.byte_order),
      register_count: (pt.register_count === undefined ? null : pt.register_count),
      interval: Number(pt.interval) >= 1 ? Number(pt.interval) : 1,
      timeout_ms: (pt.timeout_ms === undefined ? null : pt.timeout_ms),
      scale: (pt.scale === undefined ? null : pt.scale),
      offset: (pt.offset === undefined ? null : pt.offset),
      formula: (pt.formula === undefined ? null : pt.formula),
      ct_ratio: (pt.ct_ratio === undefined ? null : pt.ct_ratio),
      pt_ratio: (pt.pt_ratio === undefined ? null : pt.pt_ratio),
      report_policy: (pt.report_policy === undefined ? null : pt.report_policy),
      unit: (pt.unit === undefined ? null : pt.unit),
      alarm_high: (pt.alarm_high === undefined ? null : pt.alarm_high),
      alarm_low: (pt.alarm_low === undefined ? null : pt.alarm_low),
      modbus_register: (pt.modbus_register === undefined ? null : pt.modbus_register),
      writable: (pt.writable === undefined ? null : pt.writable),
      write_only: pt.write_only === true,
      write_min: (pt.write_min === undefined ? null : pt.write_min),
      write_max: (pt.write_max === undefined ? null : pt.write_max),
      description: (pt.description === undefined || pt.description === '' ? null : pt.description),
      enabled: pt.enabled !== false
    };
  }

  /* 前端模板点位 → 后端 PointTemplate（以 raw 为底保留未映射字段） */
  function backendTemplatePoint(p, rawPt){
    const type = mapType(p.type);
    const rawFc = rawPt ? rawPt.function_code : undefined;
    const expectedReg = rawPt ? regOf(rawFc, mapType(rawPt.data_type), 'r') : null;
    let fc;
    /* 前端未改动寄存器类型时保留后端原 function_code（含 null），避免误判为变更 */
    if(rawPt && p.reg === expectedReg) fc = (rawFc === undefined ? null : rawFc);
    else {
      const derived = backendFcOf(p.reg, 'r');
      fc = (derived !== null) ? derived : (rawFc === undefined ? 3 : rawFc);
    }
    const hasAddr = (typeof addrNum === 'function') ? addrNum(p.addr) : null;
    const out = Object.assign({}, rawPt || {});
    out.name = asText(p.name);
    /* 点位说明 ↔ 后端 description：未改动的公式兜底展示不写回，避免污染模板 */
    const rawDesc = (rawPt && rawPt.description) ? String(rawPt.description) : '';
    const rawFallback = (rawPt && rawPt.formula) ? ('公式: ' + rawPt.formula) : '';
    const frontDesc = asText(p.desc);
    if(rawPt){
      if(frontDesc === rawDesc){
        if(rawPt.description === undefined) delete out.description;
        else out.description = rawPt.description;
      }else if(rawDesc === '' && frontDesc === rawFallback){
        if(rawPt.description === undefined) delete out.description;
        else out.description = null;
      }else{
        out.description = frontDesc === '' ? null : frontDesc;
      }
    }else{
      out.description = frontDesc === '' ? null : frontDesc;
    }
    out.unit = (p.unit === '—' || p.unit === undefined) ? '' : asText(p.unit);
    if(rawPt && (rawPt.data_type === null || rawPt.data_type === undefined) && type === 'Word'){
      out.data_type = rawPt.data_type;
    }else{
      out.data_type = backendDataTypeOf(type, rawPt && rawPt.data_type);
    }
    out.default_address = (hasAddr !== null)
      ? hasAddr
      : (rawPt && rawPt.default_address !== undefined ? rawPt.default_address : null);
    if(p.di && p.di !== '—') out.data_id = asText(p.di);
    else if(rawPt && rawPt.data_id !== undefined) out.data_id = rawPt.data_id;
    else out.data_id = null;
    out.function_code = fc;
    if(rawPt && mapType(rawPt.data_type) === type && rawPt.register_count !== undefined){
      out.register_count = rawPt.register_count;
    }else{
      out.register_count = (type === 'Float' ? 2 : 1);
    }
    const sc = Number(p.scale);
    out.scale = isFinite(sc) ? sc : (rawPt && rawPt.scale !== undefined ? rawPt.scale : 1);
    const numField = (val, rawVal, fallback) => {
      if(val === undefined) return (rawVal === undefined ? fallback : rawVal);
      const t = String(val == null ? '' : val).trim();
      if(t === '') return fallback;
      const n = Number(t);
      return isFinite(n) ? n : (rawVal === undefined ? fallback : rawVal);
    };
    out.offset = numField(p.offset, rawPt && rawPt.offset, 0);
    /* 上报策略统一在北向配置「目标与参数」配置；模板不保存覆盖 */
    out.report_policy = null;
    delete out.deadband;
    delete out.aggregation;
    if(p.ct !== undefined){
      const t = String(p.ct == null ? '' : p.ct).trim();
      const n = Number(t);
      if(t === '') out.ct_ratio = null;
      else if(isFinite(n) && n > 0) out.ct_ratio = n;
    }
    if(p.pt !== undefined){
      const t = String(p.pt == null ? '' : p.pt).trim();
      const n = Number(t);
      if(t === '') out.pt_ratio = null;
      else if(isFinite(n) && n > 0) out.pt_ratio = n;
    }
    if(p.formula !== undefined) out.formula = asText(p.formula).trim() || null;
    return out;
  }
  function buildDesiredTemplate(t, raw){
    if(Array.isArray(t.points) && t.points.some(p => p && p.virt)){
      throw new Error('模板「' + t.name + '」含虚拟点位，后端模板不支持该类型，请先移除虚拟点位再保存');
    }
    const frontProto = (t.proto === 'cjt188' || t.proto === 'dlt645') ? t.proto : 'modbus';
    const out = Object.assign({}, raw || {});
    out.version = (raw && raw.version) ? raw.version : 1;
    out.name = asText(t.name);
    out.vendor = asText(t.vendor);
    out.model = asText(t.model);
    /* note 未改动时保留后端原值（可能是 null 或空串），避免误判为变更反复回写内置模板 */
    const noteNow = asText(t.note || '');
    if(raw && noteNow === asText(raw.description || '')) out.description = raw.description;
    else out.description = noteNow || null;
    /* 前端只支持 3 种协议展示；未改动协议时保留后端原值（如 iec104），避免误覆盖 */
    if(raw && frontProto === protocolCode(raw.protocol)) out.protocol = raw.protocol;
    else out.protocol = frontProto;
    const diVal = Number(t.defaultInterval);
    out.default_interval = (Number.isInteger(diVal) && diVal >= 1) ? diVal
      : ((raw && Number(raw.default_interval) >= 1) ? Number(raw.default_interval) : 5);
    const boVal = asText(t.defaultByteOrder || '');
    const boClean = ['ABCD','BADC','CDAB','DCBA'].indexOf(boVal) >= 0 ? boVal : '';
    if(raw && raw.default_byte_order && canonByteOrder(raw.default_byte_order) === boClean){
      /* 前端四字码与后端原值（含 big-endian 长写法）等价：保留后端原样，避免误判变更 */
      out.default_byte_order = raw.default_byte_order;
    }else if(raw && (raw.default_byte_order === null || raw.default_byte_order === undefined) && (boClean === '' || boClean === 'ABCD')){
      if(!('default_byte_order' in raw)) delete out.default_byte_order;
      else out.default_byte_order = raw.default_byte_order;
    }else{
      out.default_byte_order = boClean || ((raw && raw.default_byte_order) ? raw.default_byte_order : 'ABCD');
    }
    /* 模板级计量类型与建议变比（落盘到 DeviceTemplate，套用设备时作为默认值）；
       未改动且后端原本缺省时保持缺省，避免每次前端派生都把模板误判为变更反复回写 */
    const mtVal = ['电表','水表','热量表','气表','其它'].indexOf(asText(t.meterType || '')) >= 0 ? asText(t.meterType || '') : '其它';
    const rawMt = (raw && raw.meter_type) ? String(raw.meter_type) : '';
    if(raw && rawMt === '' && mtVal === '其它'){
      if(!('meter_type' in raw)) delete out.meter_type;
      else out.meter_type = raw.meter_type;
    }else{
      out.meter_type = mtVal;
    }
    const ptVal = Number(t.pt);
    const ctVal = Number(t.ct);
    const ptClean = (isFinite(ptVal) && ptVal > 0) ? ptVal : 1;
    const ctClean = (isFinite(ctVal) && ctVal > 0) ? ctVal : 1;
    const rawPt = (raw && Number(raw.pt_ratio) > 0) ? Number(raw.pt_ratio) : null;
    const rawCt = (raw && Number(raw.ct_ratio) > 0) ? Number(raw.ct_ratio) : null;
    if(raw && rawPt === null && ptClean === 1){
      if(!('pt_ratio' in raw)) delete out.pt_ratio;
      else out.pt_ratio = raw.pt_ratio;
    }else{
      out.pt_ratio = ptClean;
    }
    if(raw && rawCt === null && ctClean === 1){
      if(!('ct_ratio' in raw)) delete out.ct_ratio;
      else out.ct_ratio = raw.ct_ratio;
    }else{
      out.ct_ratio = ctClean;
    }
    const rawPtsByName = new Map(((raw && Array.isArray(raw.points)) ? raw.points : []).map(p => [asText(p && p.name), p]));
    out.points = (Array.isArray(t.points) ? t.points : []).map(p => backendTemplatePoint(p, rawPtsByName.get(asText(p && p.name)) || null));
    return out;
  }
  function planTemplateOps(){
    const ops = [];
    const currentIds = new Set(pointTemplates.map(t => t.id));
    const tplEditable = proto => ['modbus','dlt645','cjt188'].indexOf(protocolCode(proto)) >= 0;
    state.templateRawById.forEach((raw, id) => {
      if(!currentIds.has(id)){
        /* 6 种原生协议模板不在页面编辑范围内：前端即使移除也原样保留后端模板 */
        if(!tplEditable(raw && raw.protocol)) return;
        ops.push({ type: 'template.delete', name: asText(raw.name) });
      }
    });
    pointTemplates.forEach(t => {
      const raw = state.templateRawById.get(t.id) || null;
      /* 已有原生协议模板只读透传：不规划保存/改名，由页面禁用编辑入口 */
      if(raw && !tplEditable(raw.protocol)) return;
      let desired;
      try{ desired = buildDesiredTemplate(t, raw); }
      catch(err){ ops.push({ type: 'error', msg: err.message }); return; }
      if(!raw){
        ops.push({ type: 'template.save', template: desired });
      }else if(!deepEq(raw, desired)){
        if(asText(raw.name) !== asText(desired.name)){
          /* 重命名：先保存新名字，再删旧名字 */
          ops.push({ type: 'template.save', template: desired });
          ops.push({ type: 'template.delete', name: asText(raw.name) });
        }else{
          ops.push({ type: 'template.save', template: desired });
        }
      }
    });
    return ops;
  }
  function refreshTemplateMap(freshList){
    const byName = new Map();
    freshList.forEach(t => { if(t && t.name) byName.set(asText(t.name), t); });
    const next = new Map();
    pointTemplates.forEach(t => {
      const nm = asText(t.name);
      if(byName.has(nm)) next.set(t.id, byName.get(nm));
    });
    state.templateRawById = next;
    state.remoteTemplates = freshList;
    state.templateNames = freshList.map(t => asText(t && t.name)).filter(Boolean);
  }

  /* 设备 / 点位差异规划：返回按依赖排序的操作序列；总线变更或未绑定设备新点位退回整包保存 */
  function planModelOps(remote, desired){
    const ops = [];
    if(!deepEq(Array.isArray(remote.buses) ? remote.buses : [], desired.buses || [])){
      return { ops: [], needsFullConfig: true };
    }
    const rDevs = new Map((remote.devices || []).map(d => [asText(d && d.id), d]));
    const dDevs = new Map((desired.devices || []).map(d => [asText(d && d.id), d]));
    const rPts = new Map((remote.points || []).map(p => [asText(p && p.id), p]));
    const dPts = new Map((desired.points || []).map(p => [asText(p && p.id), p]));
    const deletedDeviceIds = new Set();
    rDevs.forEach((d, id) => { if(!dDevs.has(id)) deletedDeviceIds.add(id); });

    rPts.forEach((p, id) => {
      if(deletedDeviceIds.has(asText(p.device_id))) return;   /* 随设备级联软删 */
      if(!dPts.has(id)) ops.push({ type: 'point.delete', id: id });
    });
    dDevs.forEach((dev, id) => {
      if(!rDevs.has(id)) ops.push({ type: 'device.create', dev: dev });
      else if(!deepEq(rDevs.get(id), dev)) ops.push({ type: 'device.update', id: id, dev: dev });
    });
    dPts.forEach((pt, id) => {
      if(deletedDeviceIds.has(asText(pt.device_id))) return;
      if(!rPts.has(id)){
        if(pt.device_id) ops.push({ type: 'point.create', devId: asText(pt.device_id), pt: pt });
        else ops.push({ type: 'full-config' });   /* 未绑定设备的新点位只能整包保存 */
      }else if(!deepEq(rPts.get(id), pt)){
        ops.push({ type: 'point.update', id: id, pt: pt });
      }
    });
    deletedDeviceIds.forEach(id => ops.push({ type: 'device.delete', id: id }));
    const needsFullConfig = ops.some(o => o.type === 'full-config');
    return { ops: needsFullConfig ? [] : ops, needsFullConfig: needsFullConfig };
  }

  async function refreshRemoteModelBaseline(gen){
    const fresh = await GwApi.getConfig().catch(() => null);
    if(gen !== undefined && !sessionValid(gen)) return;
    if(fresh){
      state.remoteCfg = fresh;
      state.remotePointIds = new Set((fresh.points || []).map(p => asText(p && p.id)).filter(Boolean));
    }
    /* 推送/基线刷新后本地点位列表已完成增删改，重建实时值索引 */
    rebuildPointIndex();
  }

  /* 整包校验 + 保存：用于总线变更、未绑定设备新点位，以及资源级 CRUD 遇瞬时冲突时的兜底 */
  async function validateAndSaveWhole(desired, gen){
    const vr = await GwApi.validateConfig(desired);
    if(gen !== undefined && !sessionValid(gen)) return;
    if(vr && vr.valid === false){
      const issues = (vr.issues || []).filter(i => i && i.level === 'error');
      const first = issues[0];
      const msg = first ? (first.message || first.code || '校验失败') : ('校验失败（' + (vr.errors || 0) + ' 项错误）');
      throw new Error('保存未通过网关校验：' + msg + '（本地修改尚未写入网关）');
    }
    await GwApi.saveConfig(desired);
    if(gen !== undefined && !sessionValid(gen)) return;
    await refreshRemoteModelBaseline(gen);
  }

  async function pushConfig(){
    if(!isLive() || !GwApi.isAuthenticated || !state.ready) return { ok: false, msg: '未连接' };
    if(state.pushing){ state.pushQueued = true; return state.pushing; }
    const gen = state.sessionGen;
    state.pushing = (async () => {
      let tplOps = [];
      let tplTouched = false;
      try{
        if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
        const desired = serializeConfig();
        const remote = state.remoteCfg || {};
        const plan = planModelOps(remote, desired);
        tplOps = planTemplateOps();
        const tplErr = tplOps.find(o => o.type === 'error');
        if(tplErr){ tplTouched = true; throw new Error(tplErr.msg); }

        if(plan.needsFullConfig){
          /* 总线变更 / 未绑定设备新点位：走 4a 整包保存（validate → POST /api/config） */
          await validateAndSaveWhole(desired, gen);
          if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
        }else{
          try{
            for(const op of plan.ops){
              if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
              if(op.type === 'device.create') await GwApi.createDevice(devicePayload(op.dev));
              else if(op.type === 'device.update') await GwApi.updateDevice(op.id, devicePayload(op.dev));
              else if(op.type === 'device.delete') await GwApi.deleteDevice(op.id);
              else if(op.type === 'point.create') await GwApi.createPoint(op.devId, pointPayload(op.pt));
              else if(op.type === 'point.update') await GwApi.updatePoint(op.id, pointPayload(op.pt));
              else if(op.type === 'point.delete') await GwApi.deletePoint(op.id);
            }
          }catch(err){
            if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
            /* 批量改地址 / 地址互换等会出现瞬时重复冲突：资源级 CRUD 失败后回退整包
               validate → save（以最终配置整体校验，一次性生效或给出明确校验错误） */
            if(plan.ops.length > 1){
              await validateAndSaveWhole(desired, gen);
              if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
            }else{
              throw err;
            }
          }
          if(plan.ops.length){
            await refreshRemoteModelBaseline(gen);
            if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
          }
        }

        if(tplOps.length) tplTouched = true;
        for(const op of tplOps){
          if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
          if(op.type === 'template.save') await GwApi.saveTemplate(op.template);
          else if(op.type === 'template.delete') await GwApi.deleteTemplate(op.name);
        }
        if(tplOps.length){
          if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
          const freshTpls = await GwApi.getTemplates().catch(() => null);
          if(Array.isArray(freshTpls)) refreshTemplateMap(freshTpls);
        }
        if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };

        /* 保存成功后把驱动级采集参数基线推进到当前值：后续仅改通道超时等操作不会再次被
           误判为“驱动级参数有改动”而覆盖同驱动下其它通道的独立参数 */
        Object.keys(driverConfigs).forEach(k => {
          const c = driverConfigs[k];
          if(c && c.acq) c._origAcq = Object.assign({}, c.acq);
        });
        const changed = plan.ops.length + tplOps.length;
        state.pushFailed = false;
        syncLiveBadge();
        /* 无差异时静默（仅前端派生/只读调整），避免出现「已保存」后又提示「没有需要写入的变更」的误导 */
        if(typeof toast === 'function' && changed) toast('已保存到网关');
        return { ok: true, changed: changed };
      }catch(err){
        if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
        state.pushFailed = true;
        setBadge('保存失败 · 未写入', 'warn');
        /* 部分操作可能已成功：刷新远端底稿，供下次推送基于最新状态重试剩余差异 */
        await refreshRemoteModelBaseline(gen);
        if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
        /* 模板保存 / 删除被后端拒绝（如模板被设备引用）：立即按后端真实列表回滚前端模型，
           避免界面看似删除成功、刷新后才恢复 */
        if(tplTouched && tplOps.length){
          const fresh = await GwApi.getTemplates().catch(() => null);
          if(Array.isArray(fresh)){
            applyTemplates(fresh);
            if(typeof curPage !== 'undefined' && curPage === 'template' && typeof renderTemplates === 'function') renderTemplates();
          }
        }
        const msg = (err && err.message) || '未知错误';
        if(typeof toast === 'function'){
          toast(/^保存未通过网关校验/.test(msg) ? msg : ('保存到网关失败：' + msg));
        }
        return { ok: false, msg: msg };
      }finally{
        if(gen === state.sessionGen){
          state.pushing = null;
          if(state.pushQueued){
            state.pushQueued = false;
            setTimeout(() => { if(sessionValid(gen)) pushConfig(); }, 200);
          }
        }
      }
    })();
    return state.pushing;
  }

  /* 导出：live 模式导出后端配置（敏感凭据由后端脱敏为占位符，导入时后端会自动还原） */
  async function exportConfig(){
    if(!isLive()) return;
    try{
      const cfg = await GwApi.getConfig();
      const blob = new Blob([JSON.stringify(cfg, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const d = new Date(), p = n => String(n).padStart(2, '0');
      const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
      a.href = url;
      a.download = '网关配置_' + stamp + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      if(typeof toast === 'function') toast('已导出网关后端配置（敏感凭据已脱敏）');
    }catch(err){
      if(typeof toast === 'function') toast('导出配置失败：' + ((err && err.message) || '未知错误'));
    }
  }

  /* 导入：live 模式接收后端 GatewayConfig 格式（校验 → 整包替换 → 重新拉取模型） */
  function importConfigText(text){
    let cfg = null;
    try{ cfg = JSON.parse(text); }
    catch(e){
      if(typeof toast === 'function') toast('配置文件不是合法的 JSON，无法导入');
      return Promise.resolve({ ok: false });
    }
    if(!cfg || typeof cfg !== 'object' || Array.isArray(cfg) || !Array.isArray(cfg.buses) || !Array.isArray(cfg.points)){
      if(typeof toast === 'function') toast('live 模式仅支持导入网关后端配置格式（含 buses / points，可由「导出」生成）');
      return Promise.resolve({ ok: false, msg: '格式不符' });
    }
    return (async () => {
      try{
        const vr = await GwApi.validateConfig(cfg);
        if(vr && vr.valid === false){
          const issues = (vr.issues || []).filter(i => i && i.level === 'error');
          const first = issues[0];
          const msg = first ? (first.message || '校验失败') : ('校验失败（' + (vr.errors || 0) + ' 项错误）');
          if(typeof toast === 'function') toast('导入配置未通过校验：' + msg);
          return { ok: false, msg: msg };
        }
        /* 校验通过并确定导入后才确认丢弃本地未保存编辑，取消/校验失败不得提前退出对象编辑态 */
        if(!confirm('导入将整包替换网关后端配置并立即热重载，确定继续？')){
          if(typeof toast === 'function') toast('已取消导入');
          return { ok: false, msg: '已取消' };
        }
        if(typeof cfgConfirmDiscardForImport === 'function' && !cfgConfirmDiscardForImport('导入配置')){
          if(typeof toast === 'function') toast('已取消导入');
          return { ok: false, msg: '已取消' };
        }
        await GwApi.saveConfig(cfg);
        if(typeof toast === 'function') toast('配置已导入并应用到网关');
        await pullAll();
        return { ok: true };
      }catch(err){
        if(typeof toast === 'function') toast('导入配置失败：' + ((err && err.message) || '未知错误'));
        return { ok: false, msg: (err && err.message) || '' };
      }
    })();
  }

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
  function writeTargetOf(devKey, p){
    const pid = asText(p.pid);
    const raw = ((state.remoteCfg && state.remoteCfg.points) || []).find(x => x && asText(x.id) === pid) || null;
    const meta = deviceMeta[devKey] || {};
    const proto = asText(meta.proto || '');
    const protoWritable = protocolSupportsWrite(proto);
    return {
      pid: pid, devKey: devKey, name: asText(p.name || pid), addr: asText(p.addr || '—'),
      type: asText(p.type || '—'), reg: asText(p.reg || '—'),
      cur: asText(p.val === undefined ? '—' : p.val),
      unit: (p.unit && p.unit !== '—') ? asText(p.unit) : '',
      proto: proto,
      protoWritable: protoWritable,
      writable: (p.perm === 'rw' || p.perm === 'w') && protoWritable,
      min: raw && raw.write_min !== null && raw.write_min !== undefined ? raw.write_min : null,
      max: raw && raw.write_max !== null && raw.write_max !== undefined ? raw.write_max : null,
      isVirt: !!p.virt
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
      if(typeof toast === 'function'){
        toast(all[0].protoWritable === false
          ? ('协议 ' + (all[0].proto || '') + ' 不支持写入')
          : '该测点为只读点位，后端写入白名单不允许写入');
      }
      return;
    }
    const protoBlocked = all.filter(t => t.protoWritable === false);
    if(protoBlocked.length && typeof toast === 'function'){
      const names = Array.from(new Set(protoBlocked.map(t => t.proto || '未知协议'))).join('、');
      toast('协议 ' + names + ' 不支持写入，已跳过 ' + protoBlocked.length + ' 个点位');
    }
    const writable = all.filter(t => t.writable);
    if(!writable.length){
      if(typeof toast === 'function' && !protoBlocked.length) toast('所选点位均为只读点位（后端写入白名单不允许写入）');
      return;
    }
    if(writable.length < all.length && !protoBlocked.length && typeof toast === 'function') toast('已跳过 ' + (all.length - writable.length) + ' 个只读点位');
    state.writeGen = (state.writeGen || 0) + 1;
    const subBtn = document.getElementById('ptWriteSubmit');
    if(subBtn){ subBtn.disabled = false; subBtn.textContent = '确认写入'; }
    state.writeTargets = writable;
    document.getElementById('ptWriteTitle').textContent = writable.length > 1 ? ('批量写入点位（' + writable.length + ' 个）') : '写入点位';
    const note = document.getElementById('ptWriteNote');
    if(note) note.textContent = '向网关下发真实写入（POST /api/point-tools/write）；写值受后端可写白名单与 write_min / write_max 范围约束。'
      + (writable.length > 1 ? ' 批写逐条独立生效、失败不回滚，结果见下方逐条回执。' : '');
    listDiv.innerHTML = writable.map((t, idx) => {
      const range = (t.min !== null || t.max !== null)
        ? ((t.min !== null ? t.min : '-∞') + ' ~ ' + (t.max !== null ? t.max : '+∞'))
        : '后端未限定（按寄存器数据类型范围）';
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
    return `<tr><td>${escText(t.name)}<br><span class="gw-c-94">${escText(t.pid)}</span></td>`
      + `<td class="num">${escText(val)}</td>`
      + `<td class="${cls}">${escText(writeOutcomeText(item && item.outcome))}</td>`
      + `<td>${escText(q)}</td><td>${escText(msg)}</td></tr>`;
  }
  function updateModelPointFromRead(pid, res){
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
      pt.qr = 'timeout';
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
      if(inp) inp.classList.remove('bad');
      targets[i].writeValue = num;
      writes.push({ id: targets[i].pid, value: num });
    }
    const operator = ((document.getElementById('ptWriteOperator') || {}).value || '').trim() || 'web-ui';
    const readback = ((document.getElementById('ptWriteReadback') || {}).value || '1') === '1';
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
      const okN = res && typeof res.succeeded === 'number' ? res.succeeded : resultItems.filter(x => x.status === 'ok').length;
      const failN = res && typeof res.failed === 'number' ? res.failed : (resultItems.length - okN);
      const uncN = res && typeof res.uncertain === 'number' ? res.uncertain : 0;
      /* 全部成功 / 全部明确失败（后端不缓存）才结束本次幂等键；部分成功或含结果未知时保留 key，
         相同内容再次提交由服务端重放首次回执，不会把已成功的条目重复下发 */
      let html = `<div class="gw-write-summary"><b>写入回执：</b>成功 ${okN} 条`
        + (failN ? `，未确认 ${failN} 条` : '') + (uncN ? `（其中结果未知 ${uncN} 条，禁止盲目重试，请先读回核实）` : '')
        + (res && res.retryable === true ? '，本次可安全重试' : '') + '</div>'
        + '<div class="pt-table-wrap"><table class="pt-table"><thead><tr><th>点位</th><th>目标值</th><th>结果</th><th>质量</th><th>说明</th></tr></thead><tbody>'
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
      /* 失败 / 未知同样进入自动读回，帮助现场确认设备当前真实值 */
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
    if(readback && resultItems){
      if(gen !== state.writeGen) return;
      if(resDiv) resDiv.insertAdjacentHTML('beforeend', '<div class="fp-hint gw-mt8">正在读回核实（GET /api/points/:id/read）…</div>');
      const rbRows = [];
      for(const t of targets){
        if(gen !== state.writeGen) return;
        try{
          const r = await GwApi.readPoint(t.pid);
          if(gen !== state.writeGen) return;
          updateModelPointFromRead(t.pid, r);
          rbRows.push({ t: t, r: r });
        }catch(e){
          if(gen !== state.writeGen) return;
          rbRows.push({ t: t, r: { status: 'error', error: (e && e.message) || '读取失败' } });
        }
      }
      if(gen !== state.writeGen) return;
      if(resDiv){
        const box = resDiv.querySelector('.fp-hint:last-child');
        if(box) box.remove();
        resDiv.insertAdjacentHTML('beforeend',
          '<div class="gw-rb-title"><b>读回核实：</b></div>'
          + '<div class="pt-table-wrap gw-mt4"><table class="pt-table"><thead><tr><th>点位</th><th>读回值</th><th>质量</th><th>说明</th></tr></thead><tbody>'
          + rbRows.map(o => {
            const ok = o.r && o.r.status === 'ok';
            return `<tr><td>${escText(o.t.name)}<br><span class="gw-c-94">${escText(o.t.pid)}</span></td>`
              + `<td class="num">${ok ? escText(fmtVal(o.r.value)) : '—'}</td>`
              + `<td class="${ok ? 'pt-res-ok' : 'pt-res-err'}">${ok ? escText(asText(o.r.quality || 'good')) : 'BAD'}</td>`
              + `<td>${ok ? '' : escText(asText(o.r && o.r.error))}</td></tr>`;
          }).join('') + '</tbody></table></div>');
      }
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
  async function doLivePointRead(btn){
    if(!isLive()){ if(typeof toast === 'function') toast('立即读取仅在实时模式可用'); return; }
    const sel = selectedPointRow();
    if(!sel){ if(typeof toast === 'function') toast('请先在点位表中选中一个测点'); return; }
    const p = sel.p;
    if(btn && btn.disabled) return;
    if(btn) btn.disabled = true;
    try{
      const res = await GwApi.readPoint(p.pid);
      if(res && res.status === 'ok'){
        updateModelPointFromRead(p.pid, res);
        const unit = (p.unit && p.unit !== '—') ? (' ' + p.unit) : '';
        if(typeof toast === 'function') toast('读取成功：' + p.name + ' = ' + fmtVal(res.value) + unit + '（质量 ' + asText(res.quality || 'good') + '）');
      }else{
        updateModelPointFromRead(p.pid, res);
        const catHint = (res && res.category === 'device') ? '，请检查设备与总线链路'
          : ((res && res.category === 'client') ? '，请检查点位配置'
          : ((res && res.category === 'server') ? '，请查看网关运行日志' : ''));
        const retryHint = (res && res.retryable === true) ? '（可重试）' : '';
        if(typeof toast === 'function') toast('读取失败：' + (asText(res && res.error) || '未知错误') + catHint + retryHint);
      }
      if(typeof applyPointRuntime === 'function') applyPointRuntime();
      await refreshStatus();
    }catch(err){
      if(typeof toast === 'function') toast('读取失败：' + ((err && err.message) || '未知错误'));
    }finally{
      if(btn) btn.disabled = false;
    }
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
      if(!confirm('确定清空回收站？回收站内的点位将被彻底删除，无法恢复。')) return;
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
            if(!confirm('确定彻底删除该回收站点位？此操作不可恢复。')){ b.disabled = false; return; }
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
    if(!confirm('将对 ' + entries.length + ' 条匹配结果执行替换并热重载网关配置，确定继续？')) return;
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
    if(!confirm('将对 ' + ids.length + ' 个点位执行地址偏移 ' + (delta >= 0 ? '+' : '') + delta + ' 并热重载，确定继续？')) return;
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
    if(!confirm('将把源设备的直配点位克隆到 ' + targets.length + ' 台目标设备并热重载，确定继续？')) return;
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
    add('drawerRead', () => doLivePointRead(document.getElementById('drawerRead')), '立即读取当前选中点位的实时值（GET /api/points/:id/read，会真实发起一次现场采集）', true);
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

  function sameSet(a, b){
    if(a.size !== b.size) return false;
    let same = true;
    a.forEach(v => { if(!b.has(v)) same = false; });
    return same;
  }
  function syncLiveBadge(){
    if(state.pushFailed){ setBadge('保存失败 · 未写入', 'warn'); return; }
    if(!state.ready && state.pausedBuses.size === 0) return;
    const n = state.pausedBuses.size;
    const total = Object.keys(typeof channelConfigs !== 'undefined' ? channelConfigs : {}).length;
    if(n > 0){
      setBadge('实时 · 已连接 · 暂停 ' + n + '/' + total + ' 条总线', 'warn');
    }else{
      setBadge('实时 · 已连接', '');
    }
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
    try{
      const buses = Object.keys(typeof channelConfigs !== 'undefined' ? channelConfigs : {});
      if(action === 'collect'){
        const cur = await GwApi.getPausedBuses().catch(() => null);
        const paused = (cur && Array.isArray(cur.paused_buses)) ? cur.paused_buses : Array.from(state.pausedBuses);
        for(const name of paused) await GwApi.resumeBus(name);
        const fresh = await GwApi.getPausedBuses().catch(() => null);
        applyPausedBuses((fresh && fresh.paused_buses) || []);
        if(typeof logRuntimeEvent === 'function') logRuntimeEvent('info', '实时模式：已恢复总线采集（resume）');
        if(typeof toast === 'function') toast('已恢复总线采集（实时模式映射为 resume 总线）');
      }else if(action === 'stop'){
        for(const name of buses){
          if(!state.pausedBuses.has(name)) await GwApi.pauseBus(name);
        }
        const fresh = await GwApi.getPausedBuses().catch(() => null);
        applyPausedBuses((fresh && fresh.paused_buses) || Array.from(state.pausedBuses));
        if(typeof logRuntimeEvent === 'function') logRuntimeEvent('warn', '实时模式：已暂停全部总线采集（pause）');
        if(typeof toast === 'function') toast('已暂停全部总线采集（实时模式映射为 pause 总线）');
      }
      await refreshStatus();
    }catch(err){
      if(typeof toast === 'function') toast('运行操作失败：' + ((err && err.message) || '未知错误'));
    }
    return true;
  }

  /* ---------- Step 5：运行日志实时流 / 历史日志（/api/diagnostics/logs*） ---------- */

  function pad2(n){ return String(n).padStart(2, '0'); }
  function logClock(ms){
    const d = new Date(isFinite(ms) ? ms : Date.now());
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  }
  function mapLogLevel(lv){
    const s = String(lv || '').toLowerCase();
    if(s === 'error' || s === 'err') return 'error';
    if(s === 'warn' || s === 'warning') return 'warn';
    if(s === 'debug' || s === 'trace') return 'debug';
    return 'info';
  }
  /* ---------- 日志可读化与降噪 ----------
     后端诊断日志流包含大量内部实现日志（点位热重载分组重建、定时落盘 SQLite、
     审计原始键值对等），在界面日志栏里既刷屏又难懂：
       - 低价值内部 info/debug 日志直接过滤（告警 / 错误始终保留）；
       - 审计日志翻译成中文操作说明并解析目标对象名；
       - 其余系统日志归为「系统」来源，不再一律显示成「网关发出」。 */
  const AUDIT_ACTION_LABELS = {
    'config.update':'配置已保存并生效', 'config.reload':'配置已重新加载', 'config.delete':'删除配置项',
    'config.rollback':'配置已回滚', 'config.plaintext':'导出明文配置',
    'point.create':'新增测点', 'point.update':'测点配置已更新', 'point.delete':'删除测点（移入回收站）',
    'point.restore':'恢复测点', 'point.offset':'批量调整点位偏移', 'point.clone':'克隆设备点位',
    'point.replace':'批量查找替换点位', 'point.write':'写入点位值',
    'device.create':'新增设备', 'device.update':'设备配置已更新', 'device.delete':'删除设备',
    'template.save':'保存点位模板', 'template.delete':'删除点位模板',
    'bus.pause':'暂停总线采集', 'bus.resume':'恢复总线采集',
    'auth.login':'用户登录', 'auth.logout':'用户退出', 'auth.password':'修改密码',
    'system.settings':'系统参数已保存', 'system.ntp_sync':'NTP 校时'
  };
  function logFriendlyTarget(action, target){
    let id = asText(target).trim();
    if(!id || id === 'gateway' || id === 'config') return '';
    if(/^point\./.test(action)){
      let name = '';
      Object.keys(devicePoints || {}).forEach(d => {
        if(name) return;
        (devicePoints[d] || []).forEach(p => {
          if(!name && p && asText(p.pid) === id) name = asText(p.name);
        });
      });
      return name && name !== id ? (name + '（' + id + '）') : id;
    }
    if(/^device\./.test(action) || id.indexOf('device:') === 0){
      const did = id.replace(/^device:/, '');
      const meta = (typeof deviceMeta !== 'undefined' && deviceMeta[did]) || null;
      return meta && meta.name ? (meta.name + '（' + did + '）') : did;
    }
    if(id.indexOf('template:') === 0) return id.slice('template:'.length);
    return id;
  }
  function readableAuditLog(message){
    const m = /^AUDIT\s+action=(\S+)\s+target=(.*?)\s+source=(\S+)\s+detail=(.*)$/.exec(asText(message).trim());
    if(!m) return null;
    const action = m[1];
    /* 通用 config.update（config update via api）没有说明具体改了什么，且通常紧跟一条具体业务审计：
       界面日志不重复展示，完整审计仍可在「系统配置 → 查询审计日志」查看 */
    if(action === 'config.update' && m[2].trim() === 'gateway' && /^config update via api$/i.test(m[4].trim())) return '';
    const label = AUDIT_ACTION_LABELS[action] || ('操作 ' + action.replace(/\./g, ' · '));
    const tgt = logFriendlyTarget(action, m[2]);
    let detail = asText(m[4]).trim();
    if(/^config update via api$/i.test(detail) || /^更新点位配置$/.test(detail) || detail === label) detail = '';
    let text = tgt ? (label + '：' + tgt) : label;
    if(detail && detail.indexOf('（') < 0) text += '（' + detail + '）';
    else if(detail) text += ' ' + detail;
    return text;
  }
  function isNoisyInternalLog(target, msg, lv){
    const t = asText(target);
    const m = asText(msg);
    /* 日志流自身的发送队列告警会自我放大，界面不展示（原始日志仍可从系统页下载） */
    if(/diagnostics logs ws send queue full/.test(m)) return true;
    if(lv === 'warn' || lv === 'error') return false;
    /* 启动自检 / 内部装配日志：属于一次性启动细节，不占用运行事件列表（安全告警等 warn 仍保留） */
    if(t.indexOf('gatewayd::bootstrap') === 0) return true;
    if(t.indexOf('gateway_core::north::server') === 0) return true;
    if(t.indexOf('gateway_core::config::template') === 0) return true;
    if(t.indexOf('gateway_core::platform::ntp') === 0) return true;
    if(t.indexOf('gateway_core::queue::storage::sqlite') === 0) return true;
    if(t.indexOf('gateway_api::web') === 0 && t.indexOf('gateway_api::web::api::') !== 0) return true;
    if(/^(alarm engine started|queue health alarm monitor started|scheduler started|processing pipeline started)/.test(m)) return true;
    /* 周期性队列落盘 / 内存补写 SQLite / WAL 检查点：属于存储内部节拍，不是业务事件 */
    if(/^fallback flush by tick:/.test(m)) return true;
    if(/^flushing \d+ points from fallback to SQLite/.test(m)) return true;
    if(t.indexOf('gateway_core::queue::storage::sqlite::wal') === 0) return true;
    /* 点位热重载的分组准备 / 提交 / 旧采集任务停止 / 总线重载过程日志 */
    if(t.indexOf('gateway_core::south::scheduler::reload') === 0) return true;
    if(t.indexOf('gateway_core::south::scheduler::task') === 0 && /stopping \(group reload\)/.test(m)) return true;
    if(t.indexOf('gateway_core::runtime::gateway::reload') === 0) return true;
    if(/^(prepare_points_reload|commit_points_reload|reload_points|commit_reload)/.test(m)) return true;
    if(/groups?, stop(ped)? \d+ groups/.test(m)) return true;
    if(/rebuilding \d+ groups/.test(m)) return true;
    return false;
  }
  /* 常见后台运行日志翻译成中文；未命中的保留原文，避免信息丢失 */
  function translateSystemLog(msg){
    const s = asText(msg).trim();
    let m;
    if((m = /^web login success:\s*user=(.+)$/i.exec(s))) return '用户登录成功：' + m[1].trim();
    if((m = /^modbus tcp connected to (.+)$/i.exec(s))) return 'Modbus TCP 已连接：' + m[1].trim();
    if((m = /^modbus reader_loop: read timeout after (\d+)s, aborting connect/i.exec(s))) return 'Modbus 读取超时（' + m[1] + ' 秒），已中止连接';
    if((m = /^modbus reader_loop: aborted (\d+) in-flight transaction/i.exec(s))) return 'Modbus 已中止 ' + m[1] + ' 个等待中的请求';
    if((m = /^queue health degraded:\s*level=(\w+)\s+len=(\d+)\s+has_consumer=(\w+)/i.exec(s))){
      return '队列积压提醒：待处理 ' + m[2] + ' 条' + (/^false$/i.test(m[3]) ? '（消费端未就绪）' : '');
    }
    if((m = /^queue fallback active\s*\((.*?)\):\s*(\d+)\s+points buffered/i.exec(s))){
      return '采集队列已转入回退缓存：暂存 ' + m[2] + ' 个点位（数据未丢失）';
    }
    if((m = /^maintenance:\s*unsent overflow detected,\s*total=(\d+)\s+unsent=(\d+)/i.exec(s))){
      return '队列积压严重：待发送 ' + m[2] + ' / ' + m[1] + ' 条，请检查北向连接或消费者';
    }
    return s;
  }
  function parseLogLine(raw){
    const text = asText(raw).trim();
    if(!text) return null;
    const parseTs = v => {
      if(v === undefined || v === null || v === '') return Date.now();
      const n = Number(v);
      if(isFinite(n)) return n;
      const parsed = Date.parse(String(v));
      return isFinite(parsed) ? parsed : Date.now();
    };
    let obj = null;
    try{ obj = JSON.parse(text); }catch(e){ obj = null; }
    if(obj && typeof obj === 'object'){
      const ts = parseTs(obj.timestamp !== undefined ? obj.timestamp : obj.ts);
      const lv = mapLogLevel(obj.level || obj.level_name || 'info');
      const target = asText(obj.target || '');
      const fields = (obj.fields && typeof obj.fields === 'object') ? obj.fields : {};
      let msg = asText(fields.message !== undefined ? fields.message : (obj.message || ''));
      const extra = Object.keys(fields).filter(k => k !== 'message').map(k => k + '=' + String(fields[k]));
      if(extra.length) msg += (msg ? ' ' : '') + extra.join(' ');
      if(!msg) msg = text;
      const auditText = readableAuditLog(msg);
      if(auditText !== null){
        if(!auditText) return null;
        return { ts: ts, t: logClock(ts), lv: lv, dir:'sys', src:'gw', dev:'', pt:'—', msg: auditText, frame:'', cats:['log'] };
      }
      if(isNoisyInternalLog(target, msg, lv)) return null;
      const readable = translateSystemLog(msg);
      const hay = (readable + ' ' + target).toLowerCase();
      const cats = ['log'];
      if(lv === 'error' || lv === 'warn' || /alarm|报警/.test(hay)) cats.push('alarm');
      if(/south|scheduler|collector|modbus|dlt645|cjt188|bus|采集|read/.test(hay)) cats.push('collect');
      if(/north|mqtt|webhook|forward|publish|北向/.test(hay)) cats.push('forward');
      return { ts: ts, t: logClock(ts), lv: lv, dir:'sys', src:'gw', dev:'', pt:'—', msg: readable, frame:'', cats: cats };
    }
    /* 纯文本行兜底：尝试取出行首 ISO 时间与级别词 */
    let ts = Date.now(), rest = text, lv = 'info';
    const m = text.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+(.*)$/i);
    if(m){
      const parsed = Date.parse(m[1]);
      ts = isFinite(parsed) ? parsed : Date.now();
      lv = mapLogLevel(m[2]);
      rest = m[3];
    }
    if(isNoisyInternalLog('', rest, lv)) return null;
    return { ts: ts, t: logClock(ts), lv: lv, dir:'sys', src:'gw', dev:'', pt:'—', msg: rest, frame:'', cats: lv === 'warn' || lv === 'error' ? ['log','alarm'] : ['log'] };
  }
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
          const firstLoad = !state.ready;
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
          if(firstLoad){
            /* 真实模型与页面重建完成后再揭开首屏，避免先闪出 mock 演示数据 */
            if(window.GwLiveBoot && window.GwLiveBoot.finish) window.GwLiveBoot.finish();
            if(typeof toast === 'function') toast('已连接到网关，配置已加载');
          }
        }while(state.pullQueued && sessionValid(gen));
      }catch(err){
        if(!sessionValid(gen)) return;
        if(err && err.isAuthError) return;   /* 登录层会弹回登录遮罩 */
        setBadge('实时 · 离线', 'off');
        const msg = (err && err.message) || '未知错误';
        /* 仅首次加载失败才显示全屏启动遮罩；已进入工作台后的刷新失败保留当前界面 */
        const firstLoadFailed = !state.ready;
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
    state.pausedBuses = new Set();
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
    state.pushFailed = false;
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
