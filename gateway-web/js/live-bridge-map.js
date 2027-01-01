/* live 适配桥：基础字段 / 协议 / 质量码映射（拆分自 live-bridge.js） */
(function(){
  'use strict';
  if(typeof GwApi === 'undefined') return;
  const state = window.__GwLiveState;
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
    /* 后端 CollectErrorCode::code() 稳定码（形如 collect_failed:TIMEOUT / modbus:EXC_02 / value:NON_FINITE）：
       此前未命中列表时上层会统一显示成 timeout，把设备异常/解码失败/总线拥堵误报成超时。 */
    if(s.indexOf('bus_closed') >= 0 || s.indexOf('no_reply') >= 0) return 'offline';
    if(s.indexOf('busy') >= 0) return 'busy';
    if(s.indexOf('decode') >= 0) return 'decode';
    if(s.indexOf('exc_') >= 0) return 'exception';
    if(s.indexOf('config') >= 0) return 'config';
    if(s.indexOf('checksum') >= 0) return 'crc';
    if(/(^|[:_])io($|[:_])/.test(s)) return 'io';
    return 'collectFailed';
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
    if(!p || typeof p !== 'object' || Array.isArray(p)) p = {};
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
      /* 保留后端原始 data_type：抽屉保存时按真实位宽校验 Modbus 地址区间
         （前端 type 会把 u32/u64/f64 折叠成 Word/Short/Float）。 */
      rawType: asText(p.data_type),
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
      writeMax: (p.write_max === null || p.write_max === undefined) ? '' : String(p.write_max),
      verifyReadback: p.verify_readback === true ? '1' : '0'
    };
  }

  window.__GwLiveMap = { isLive, sessionValid, asText, protocolLabel, protocolCode, isNativeProtocolCode, canonByteOrder, fallbackLabel, parityLabel, mapType, mapByteWord, regOf, fmtVal, addrOf, mapQuality, mapReason, protoCodeOf, protocolCapsOf, protocolSupportsWrite, mapPoint };
})();