/* live 适配桥：前端模型 → 后端 GatewayConfig 序列化（拆分自 live-bridge.js） */
(function(){
  'use strict';
  if(typeof GwApi === 'undefined') return;
  const state = window.__GwLiveState;
  const { asText, isNativeProtocolCode, mapType, regOf } = window.__GwLiveMap;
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
  function backendDataTypeOf(frontType, remoteDt, proto){
    if(remoteDt && mapType(remoteDt) === frontType) return remoteDt;
    /* DLT645 / CJT188 未配置 data_type（null）表示默认 BCD 解码；
       前端把 null 展示为 Word，保存时必须保留 null，不能写成 u16（二进制解码）。 */
    const p = String(proto || '').toLowerCase();
    if((p === 'dlt645' || p === 'cjt188') && frontType === 'Word'
      && (remoteDt === null || remoteDt === undefined)) return null;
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
    if((remoteBo === null || remoteBo === undefined) && bo === 'ABCD') return null;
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
        /* 直配点位模式：新建设备不套用模板时 template 为空，不再生成历史空模板名称 */
        if(!rdev){
          dev.template = asText(meta.template);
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
        pt.verify_readback = (p.verifyReadback === undefined || p.verifyReadback === '')
          ? (rp ? rp.verify_readback === true : false)
          : (p.verifyReadback === '1' || p.verifyReadback === true);
        if(rp && rp.verify_readback === undefined && pt.verify_readback === false) delete pt.verify_readback;
        const nativeP = isNativeProtocolCode(bproto);
        if(nativeP){
          /* 原生协议：data_type 直接使用协议原生字符串；空串表示默认（不写 null 之外的猜测值） */
          if(p.type === undefined) pt.data_type = rp ? (rp.data_type === undefined ? null : rp.data_type) : null;
          else pt.data_type = String(p.type).trim() === '' ? null : String(p.type).trim();
        }else{
          pt.data_type = backendDataTypeOf(p.type, rp && rp.data_type, bproto);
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
  window.__GwLiveSerialize = { cloneJson, safeIdPart, reverseParity, backendProtoInfo, backendDataTypeOf, backendByteOrderOf, backendFcOf, modbusDisplayAddr, serializeConfig };
})();