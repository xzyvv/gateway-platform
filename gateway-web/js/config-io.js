/* ===== 配置文件导入 / 导出：驱动 → 通道 → 设备 → 全部点位 =====
   顶部工具栏的「导入 / 导出」此前是 data-toast 空壳（且被 need-dev 禁用，必须先选中设备），
   而用户要的是**整份采集配置**：从驱动到通道到设备以及对应所有点位的配置信息。
   因此：
     导出 → 生成一份嵌套 JSON（驱动 → 通道 → 设备 → 点位）并下载；
     导入 → 读取该 JSON，校验后写回 driverConfigs / channelConfigs / deviceMeta / devicePoints，
             并用 renderTree() 从数据模型重建左侧拓扑树（树此前只有静态 HTML，无法反映导入结果）。 */
const CFG_SCHEMA = 'gateway-config';
const CFG_VERSION = 1;
/* 文件名时间戳：网关配置_20261212-143022.json */
function cfgStamp(){
  const d = new Date(), p = n => String(n).padStart(2,'0');
  return d.getFullYear() + p(d.getMonth()+1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}
/* 通道归属的驱动实例：优先 c.drv（驱动实例 id），否则按协议找第一个匹配的驱动 */
function chOwnerId(cid){
  const c = channelConfigs[cid]; if(!c) return '';
  if(c.drv && driverConfigs[c.drv]) return c.drv;
  const hit = Object.keys(driverConfigs).find(k => (driverConfigs[k].proto || k) === c.proto);
  return hit || c.proto || '';
}
/* 协议名 → 测点表列结构 key；兼容旧配置里不带版本号的写法。
   Modbus ASCII 与 RTU/TCP 共用寄存器测点结构，只有帧编码与校验不同。 */
function protoCodeOf(proto){
  const p = String(proto || '').trim();
  if(typeof PROTO_ADAPTER !== 'undefined' && PROTO_ADAPTER[p] && PROTO_ADAPTER[p].code) return PROTO_ADAPTER[p].code;
  if(/^DL\/T\s*645/i.test(p)) return 'dlt645';
  if(/^CJ\/T\s*188/i.test(p)) return 'cjt188';
  if(/^IEC\s*101/i.test(p)) return 'iec101';
  if(/^IEC\s*104/i.test(p)) return 'iec104';
  if(/^BACnet/i.test(p)) return 'bacnet';
  if(/^西门子|^S7/i.test(p)) return 's7comm';
  if(/^三菱|^MC/i.test(p)) return 'mc';
  if(/^OPC\s*UA/i.test(p)) return 'opcua';
  return 'modbus';   /* Modbus RTU / Modbus ASCII / Modbus TCP */
}
/* 协议名归一化：旧配置里不带版本号的「DL/T 645」「CJ/T 188」自动补版本，保证历史配置可导入 */
function canonProto(proto){
  const p = String(proto || '').trim();
  if(/^DL\/T\s*645(?!-)/.test(p)) return 'DL/T 645-2007';
  if(/^CJ\/T\s*188(?!-)/.test(p)) return 'CJ/T 188-2018';
  return p;
}
/* 导出：把整份采集配置组织成嵌套 JSON */
function buildConfig(){
  const drivers = Object.keys(driverConfigs).map(did=>{
    const d = driverConfigs[did];
    const chs = Object.keys(channelConfigs).filter(cid=>chOwnerId(cid) === did);
    return {
      id: did,
      proto: d.proto || did,
      name: d.name || did,
      enabled: d.enabled || '启用',
      /* 南向采集参数随驱动导出；老配置缺字段时补默认值 */
      acq: drvAcq(d),
      channels: chs.map(cid=>{
        const c = channelConfigs[cid];
        const devs = Object.keys(deviceMeta).filter(dvid=>deviceMeta[dvid].chId === cid);
        return {
          id: cid,
          proto: c.proto,
          mode: c.mode,
          name: c.name || '',
          label: c.label || c.name || '',
          enabled: c.enabled || '启用',
          serial: Object.assign({}, c.serial),
          network: Object.assign({}, c.network),
          /* IEC104 ASDU 长度 / 三菱 MC 帧格式等通道专属参数必须随备份导出 */
          asduLen: c.asduLen == null ? '' : String(c.asduLen),
          variant: c.variant == null ? '' : String(c.variant),
          devices: devs.map(dvid=>{
            const m = deviceMeta[dvid];
            return {
              id: dvid,
              devId: m.devId || '',
              /* 计量类型：决定要不要乘 PT / CT，导出时必须带上，否则换机后热量表会被当成电表 */
              meterType: meterTypeOf(dvid),
              pt: m.pt || '1',
              ct: m.ct || '1',
              name: m.name,
              addr: m.addr,
              chMode: m.chMode,
              proto: m.proto,
              protoName: m.protoName || m.drv || '',
              enabled: m.enabled || '启用',
              offline: m.offline === true,
              points: (devicePoints[dvid] || []).map(p=>({
                pid:p.pid || '',
                name:p.name, val:p.val, unit:p.unit, type:p.type, scale:p.scale, perm:p.perm,
                desc:p.desc, cmd:p.cmd, addr:p.addr, byte:p.byte, word:p.word, di:p.di,
                q:p.q, qr:p.qr || '', en:p.en !== false, reg:p.reg,
                /* 采集 / 换算 / 报警 / 写入高级参数：与 normPoint 导入字段一一对应，
                   否则导出备份再导入会静默回落默认值 */
                interval:String(p.interval ?? '1'),
                timeout:p.timeout == null ? '' : String(p.timeout),
                offset:String(p.offset ?? '0'),
                ct:p.ct == null ? '' : String(p.ct),
                pt:p.pt == null ? '' : String(p.pt),
                formula:p.formula ? String(p.formula) : '',
                alarmHi:p.alarmHi == null ? '' : String(p.alarmHi),
                alarmLo:p.alarmLo == null ? '' : String(p.alarmLo),
                writeMin:p.writeMin == null ? '' : String(p.writeMin),
                writeMax:p.writeMax == null ? '' : String(p.writeMax),
                verifyReadback:(p.verifyReadback === '1' || p.verifyReadback === true) ? '1' : '0',
                /* 虚拟点位：公式与源寄存器必须随配置一起导出，否则备份换机后只剩一个空壳点位 */
                ...(p.virt ? {virt:true, expr:p.expr, srcs:(p.srcs || []).slice()} : {})
              }))
            };
          })
        };
      })
    };
  });
  return {
    app: '工业通信网关 · 调试工作台',
    schema: CFG_SCHEMA,
    version: CFG_VERSION,
    exportedAt: new Date().toISOString(),
    drivers: drivers,
    alarms: alarmRules.map(r => ({id:r.id, name:r.name, level:r.level, dev:r.dev, pt:r.pt, cond:r.cond, hi:r.hi, lo:r.lo, hold:r.hold, action:r.action, en:r.en})),
    /* 转发目标与规则一并导出（含凭据）：否则备份换机后这部分配置无处恢复 */
    forward: (typeof fwTargets !== 'undefined' ? fwTargets : []).map(t => ({
      name: t.name, proto: t.proto, host: t.host, port: t.port, on: !!t.on,
      opts: JSON.parse(JSON.stringify(t.opts || {})),
      send: typeof normFwSend === 'function' ? normFwSend(t.send) : undefined,
      /* 两类规则分开导出：报警事件只带级别过滤与恢复开关，不带测点 / 周期 / 死区 */
      rules: (t.rules || []).map(r => {
        const kind = typeof frKindOf === 'function' ? frKindOf(r) : (r.kind === 'alarm' ? 'alarm' : 'point');
        if(kind === 'alarm'){
          return {kind:'alarm',
            levels: typeof frLevelsOf === 'function' ? frLevelsOf(r) : (r.levels || []),
            clear: !!r.clear, on: !!r.on,
            devSel: typeof frAlarmDevs === 'function' ? frAlarmDevs(r).slice() : (Array.isArray(r.devSel) ? r.devSel.slice() : []),
            ptSel: typeof frAlarmPts === 'function' ? frAlarmPts(r).slice() : (Array.isArray(r.ptSel) ? r.ptSel.slice() : [])};
        }
        return {
          kind: 'point',
          devId: (typeof fwRuleDevId === 'function' ? fwRuleDevId(r) : (r.devId || '')) || '',
          pt: r.pt, cycle: r.cycle, change: !!r.change, dead: r.dead, on: !!r.on,
          trig: r.trig === '变化立即上报' ? '变化立即上报' : '周期聚合',
          fallback: r.fallback || ''
        };
      })
    })),
    /* 场景预设只导出用户自定义的：内置预设随代码版本走，避免旧文件把内置项固化成过期快照 */
    fwPresets: (typeof fwPresets !== 'undefined' ? fwPresets.filter(p => !p.builtin) : []).map(p => JSON.parse(JSON.stringify(p))),
    /* 点位模板是工作台第三层之后的配置：随整份配置一起备份 / 迁移，包含内置模板与用户自定义模板 */
    templates: typeof pointTemplates !== 'undefined' ? cfgClone(pointTemplates) : [],
    tplSavedAt: typeof tplSavedAt !== 'undefined' && tplSavedAt ? tplSavedAt.getTime() : null
  };
}
function cfgPointCount(cfg){
  return cfg.drivers.reduce((n,d)=> n + d.channels.reduce((m,c)=> m + c.devices.reduce((k,v)=> k + v.points.length, 0), 0), 0);
}
/* 恢复 / 导入场景预设：内置预设永不重复；旧快照可能留下同名自定义预设或与内置冲突的 id，这里统一去重后再挂回 */
function fwRestoreLoadedPresets(customs){
  if(typeof fwPresets === 'undefined') return;
  fwPresets.length = 0;
  FW_PRESET_BUILTIN.forEach(p => fwPresets.push(normFwPreset(p)));
  const used = new Set(fwPresets.map(p => p.id));
  (customs || []).forEach(p => {
    if(!p) return;
    if(typeof fwPresetUniqueId === 'function') p.id = fwPresetUniqueId(p.id, used);
    if(typeof fwPresetUniqueName === 'function') p.name = fwPresetUniqueName(p.name);
    fwPresets.push(p);
  });
}
function exportConfig(){
  /* live 模式导出后端整份配置（脱敏占位，导入时后端还原凭据） */
  if(typeof GwApi !== 'undefined' && GwApi.mode === 'live' && typeof GwLiveBridge !== 'undefined' && GwLiveBridge.exportConfig){
    GwLiveBridge.exportConfig();
    return;
  }
  const cfg = buildConfig();
  const blob = new Blob([JSON.stringify(cfg, null, 2)], {type:'application/json'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = '网关配置_' + cfgStamp() + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(()=>URL.revokeObjectURL(url), 1000);
  const fwCount = (typeof fwTargets !== 'undefined') ? fwTargets.length : 0;
  toast(`已导出配置：${cfg.drivers.length} 个驱动 · ${cfgPointCount(cfg)} 个测点 · ${fwCount} 个上送目标（含转发凭据，请妥善保管）`);
}
/* 导入：把 JSON 里的点位还原成完整点位对象（补齐派生字段 wr / reg，缺失字段取默认值） */
function normPoint(p, proto){
  if(!p || typeof p !== 'object' || Array.isArray(p)) p = {};
  /* P2：协议不支持写入时，导入/归一化点位权限强制回落只读 */
  const perm = (typeof protoSupportsWrite === 'function' && !protoSupportsWrite(proto)) ? 'r' : (p.perm || 'r');
  const native = (typeof isNativeProto === 'function') && isNativeProto(proto);
  const type = native ? String(p.type ?? '') : (p.type || 'Word');
  /* 地址按「恒存 4 位十六进制」的模型约定归一化；原生协议（IEC101/104、BACnet、S7、MC、OPC UA）
     保留后端地址原文；无法解析的值回落 '—'，避免手改过的配置文件带脏地址。 */
  const addrN = addrNum(p.addr);
  const base = {
    pid: String(p.pid ?? ''),
    name: String(p.name ?? ''),
    val: p.val ?? '—',
    unit: p.unit ?? '—',
    type: type,
    scale: p.scale ?? '1',
    perm: perm,
    desc: p.desc ?? '',
    cmd: p.cmd ?? '—',
    wr: perm === 'r' ? 'r' : 'w',
    addr: native ? (String(p.addr ?? '').trim() || '—') : (addrN === null ? '—' : hex4(addrN)),
    byte: p.byte ?? '大端',
    word: p.word ?? '高字在前',
    di: p.di ?? '—',
    q: (p.q === 'UNCERTAIN' || p.q === 'BAD') ? p.q : 'GOOD',
    qr: String(p.qr ?? ''),
    en: p.en !== false,
    /* 寄存器类型：文件里带且是已知值就保留（旧英文格式会被白名单挡掉并回落到推导值） */
    reg: native ? (p.reg ?? '—') : (REG_TYPES.indexOf(p.reg) >= 0 ? p.reg : regTypeOf(type, perm)),
    /* 采集 / 换算 / 报警 / 写入参数：旧文件缺字段时回落默认值 */
    interval: String(p.interval ?? '1'),
    timeout: p.timeout == null ? '' : String(p.timeout),
    offset: String(p.offset ?? '0'),
    ct: p.ct == null ? '' : String(p.ct),
    pt: p.pt == null ? '' : String(p.pt),
    formula: p.formula ? String(p.formula) : '',
    alarmHi: p.alarmHi == null ? '' : String(p.alarmHi),
    alarmLo: p.alarmLo == null ? '' : String(p.alarmLo),
    writeMin: p.writeMin == null ? '' : String(p.writeMin),
    writeMax: p.writeMax == null ? '' : String(p.writeMax),
    verifyReadback: (p.verifyReadback === '1' || p.verifyReadback === true) ? '1' : '0'
  };
  /* 虚拟点位：必须有公式才认，源寄存器只保留合法绝对地址；地址/字节序等不适用字段统一置 — */
  if(p.virt === true && typeof p.expr === 'string' && p.expr.trim()){
    const srcs = (Array.isArray(p.srcs) ? p.srcs : [])
      .map(s => String(s).trim())
      .filter(s => /^[0134]\d{4}$/.test(s));
    return Object.assign(base, {
      virt: true, expr: p.expr.trim(), srcs: srcs,
      reg: '虚拟（公式）', addr: '—', type: 'Float', perm: 'r', wr: 'r',
      byte: '—', word: '—', di: '—'
    });
  }
  return base;
}
/* 导入：校验后写回四个数据模型，并重建拓扑树 */
/* 变比值是否合法（> 0 的数字），导入时用于回落 */
const isRatioVal = v => /^\d+(\.\d+)?$/.test(String(v ?? '')) && Number(v) > 0;
/* 南向采集参数导入归一化：周期 / 超时 / 帧间隔必须正整数毫秒，重试次数允许 0；
   非法或缺失字段逐个回落默认值，不让脏配置进模型。 */
function normDrvAcq(v){
  const d = drvAcq(null);
  if(!v || typeof v !== 'object') return d;
  const ok = (key, allowZero) => {
    const s = String(v[key] ?? '').trim();
    return /^\d+$/.test(s) && (allowZero || Number(s) > 0) ? s : d[key];
  };
  return {cycle:ok('cycle',false), timeout:ok('timeout',false), retry:ok('retry',true), gap:ok('gap',false)};
}
function applyConfig(cfg){
  if(!cfg || cfg.schema !== CFG_SCHEMA || !Array.isArray(cfg.drivers))
    return {ok:false, msg:'文件不是本网关的配置文件'};
  const nDrivers = {}, nChs = {}, nDevs = {}, nPts = {};
  let nP = 0;
  for(const d of cfg.drivers){
    if(!d || !d.id) return {ok:false, msg:'配置里有驱动缺少 id，无法导入'};
    const dp = canonProto(d.proto);
    if(!PROTO_ADAPTER[dp]) return {ok:false, msg:'未知协议「' + (d.proto || '') + '」，无法导入'};
    nDrivers[d.id] = {name: d.name || d.id, enabled: d.enabled || '启用', proto: dp, acq: normDrvAcq(d.acq)};
    for(const c of (Array.isArray(d.channels) ? d.channels : [])){
      if(!c || !c.id) return {ok:false, msg:'配置里有通道缺少 id，无法导入'};
      const cp = canonProto(c.proto || dp);
      nChs[c.id] = {
        proto: cp, drv: d.id, mode: c.mode === 'network' ? 'network' : 'serial',
        name: c.name || c.id, label: c.label || c.name || c.id, enabled: c.enabled || '启用', devices: 0,
        serial: Object.assign({port:'COM1', baud:'9600', data:'8', parity:'无(None)', stop:'1', flow:'无'}, c.serial || {}),
        network: Object.assign({ip:'127.0.0.1', port:'502', timeout:'1000', redIp:'127.0.0.1', redPort:'502'}, c.network || {}),
        asduLen: c.asduLen == null ? '' : String(c.asduLen),
        variant: c.variant == null ? '' : String(c.variant)
      };
      for(const v of (Array.isArray(c.devices) ? c.devices : [])){
        if(!v || !v.id) return {ok:false, msg:'配置里有设备缺少 id，无法导入'};
        if(!v.name || !String(v.name).trim()) return {ok:false, msg:'配置里有设备缺少名称，无法导入'};
        /* 测点表列结构必须是三个已知 code 之一；文件里写了未知值就回落到按通道协议推导 */
        const devProto = v.proto || protoCodeOf(cp);
        nDevs[v.id] = {
          devId: String(v.devId || ''),
          /* 计量类型：白名单外回落按协议预填（旧配置文件没有这个字段） */
          meterType: METER_TYPES.indexOf(String(v.meterType || '')) >= 0
            ? String(v.meterType) : defaultMeterType(PROTO_COLS[devProto] ? devProto : protoCodeOf(cp)),
          /* 变比：非法或缺失统一回落 1（旧配置文件没有这两个字段） */
          pt: isRatioVal(v.pt) ? String(v.pt) : '1',
          ct: isRatioVal(v.ct) ? String(v.ct) : '1',
          drv: d.id, protoName: cp, chId: c.id, ch: c.label || c.name || c.id,
          chMode: c.mode === 'network' ? 'network' : 'serial',
          name: v.name || v.id, proto: PROTO_COLS[devProto] ? devProto : protoCodeOf(cp),
          addr: v.addr || '1', enabled: v.enabled || '启用', offline: v.offline === true
        };
        const pointProto = nDevs[v.id].proto;
        nPts[v.id] = (Array.isArray(v.points) ? v.points : []).map(p => normPoint(p, pointProto));
        /* 查重：同一设备的同寄存器类型地址不能重复（导入即整体替换，不与导入前的数据比较） */
        const dup = findDupInList(nPts[v.id], pointProto === 'modbus');
        if(dup) return {ok:false, msg:'设备「' + (v.name || v.id) + '」' + dup};
        nP += nPts[v.id].length;
        nChs[c.id].devices++;
      }
    }
  }
  /* 全部校验通过再写模型，避免半路失败留下脏数据 */
  Object.keys(driverConfigs).forEach(k=>delete driverConfigs[k]);
  Object.assign(driverConfigs, nDrivers);
  Object.keys(channelConfigs).forEach(k=>delete channelConfigs[k]);
  Object.assign(channelConfigs, nChs);
  Object.keys(deviceMeta).forEach(k=>delete deviceMeta[k]);
  Object.assign(deviceMeta, nDevs);
  Object.keys(devicePoints).forEach(k=>delete devicePoints[k]);
  Object.assign(devicePoints, nPts);
  /* 测点 ID：旧配置没有 pid、手改过的配置可能有重复，统一补齐去重 */
  Object.keys(devicePoints).forEach(devId => ensurePids(devId));
  /* 设备 ID：同样补齐去重（跨设备唯一，空值按 D001、D002… 编） */
  const usedDevIds = new Set();
  Object.keys(deviceMeta).forEach(k => {
    const m = deviceMeta[k];
    const devId = String(m.devId || '');
    if(devId && !usedDevIds.has(devId)){ usedDevIds.add(devId); return; }
    let n = 1, cand;
    do { cand = 'D' + String(n).padStart(3, '0'); n++; } while(usedDevIds.has(cand));
    m.devId = cand;
    usedDevIds.add(cand);
  });
  /* 报警规则：随配置一起替换。只保留白名单合法、且设备/测点仍存在的规则；
     设备被删除后其规则自动失效（白名单外的枚举视为不导入） */
  let alarmMode = 'imported';       /* imported：按文件替换；kept：配置无 alarms 段，保留当前规则 */
  let alarmDropped = 0;             /* 因目标失效被剔除的规则数 */
  if(Array.isArray(cfg.alarms)){
    const keep = [];
    /* 与报警页/后端保持同一套数值与 hold 校验；任何被跳过的规则都必须计入 alarmDropped */
    const parseAlarmNum = (typeof alarmParseNum === 'function') ? alarmParseNum : function(s){
      const t = String(s == null ? '' : s).trim();
      if(!t) return null;
      if(!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return null;
      const n = Number(t);
      return Number.isFinite(n) ? n : null;
    };
    const normAlarmHold = (typeof alarmNormHold === 'function') ? alarmNormHold : function(cond, raw){
      if(cond === 'offline') return {ok:true, hold:'0'};
      const t = String(raw == null ? '' : raw).trim();
      if(!t) return {ok:true, hold:'0'};
      if(!/^\d+$/.test(t)) return {ok:false};
      const n = Number(t);
      if(!Number.isFinite(n) || n > 2592000) return {ok:false};
      return {ok:true, hold:String(n)};
    };
    cfg.alarms.forEach(a => {
      if(!a || !a.id || !a.name){ alarmDropped++; return; }
      if(!ALARM_LEVELS[a.level] || !ALARM_CONDS[a.cond]){ alarmDropped++; return; }
      /* 动作先归一：旧的 log+forward / all 映射成不含上送的等价动作（上送由北向报警事件规则决定） */
      const action = typeof normAlarmAction === 'function' ? normAlarmAction(a.action) : a.action;
      if(!ALARM_ACTIONS[action]){ alarmDropped++; return; }
      const isOffline = a.cond === 'offline';
      if(!Object.prototype.hasOwnProperty.call(nDevs, a.dev) || !nDevs[a.dev]){ alarmDropped++; return; }
      /* 设备离线是设备级规则：只要求设备存在，不要求测点 */
      if(!isOffline && !(nPts[a.dev] || []).some(p => p.name === a.pt)){ alarmDropped++; return; }
      const holdCheck = normAlarmHold(a.cond, (a.hold === undefined || a.hold === null) ? '3' : a.hold);
      if(!holdCheck.ok){ alarmDropped++; return; }
      const hold = holdCheck.hold;
      const hi = String(a.hi ?? ''), lo = String(a.lo ?? '');
      const hiUsed = a.cond === 'gt' || a.cond === 'out' || a.cond === 'change';
      const loUsed = a.cond === 'lt' || a.cond === 'out';
      const hiNum = hiUsed ? parseAlarmNum(hi) : null;
      const loNum = loUsed ? parseAlarmNum(lo) : null;
      if(hiUsed && hiNum === null){ alarmDropped++; return; }
      if(loUsed && loNum === null){ alarmDropped++; return; }
      if(a.cond === 'out' && loNum >= hiNum){ alarmDropped++; return; }
      keep.push({id:String(a.id), name:String(a.name), level:a.level, dev:a.dev, pt:isOffline ? '' : a.pt, cond:a.cond, hi:hi, lo:lo, hold:hold, action:action, en:a.en === '0' ? '0' : '1'});
    });
    alarmRules = keep;
  }
  /* 配置里没有 alarms 段（老文件 / 外部文件）时：保留当前规则，不凭空生成也不清空。
     原因：预置规则 ALARM_PRESET 写死了 sim / meter 设备 key，导入其它配置时一条都匹配不上，
     「回落预置」实际等于「静默清空用户规则」；而配置文件里没有规则信息，也不该替用户做决定。
     这里只剔除导入后已不存在目标（设备 / 测点被替换掉）的孤儿规则。 */
  else{
    alarmMode = 'kept';
  }
  /* 统一剔除孤儿规则：无论规则来自文件还是保留自当前，都不能指向已不存在的设备 / 测点 */
  {
    const before = alarmRules.length;
    alarmRules = alarmRules.filter(r => r && alarmDeviceMeta(r.dev) && (r.cond === 'offline'
      || alarmDevicePoints(r.dev).some(p => p && p.name === r.pt)));
    alarmDropped += before - alarmRules.length;
  }
  /* 整份导入后转发配置：文件带 forward 段就整体替换（与报警规则同一语义），
     规则只保留设备 / 测点仍存在的条目；老文件没有该段时保留现有目标，仅剔除失效引用 */
  let fwMode = 'kept', fwDropped = 0;
  if(typeof fwTargets !== 'undefined' && Array.isArray(cfg.forward)){
    const next = [];
    cfg.forward.forEach((t, ti) => {
      if(!t || typeof t !== 'object') return;
      const proto = ['MQTT', 'Webhook'].indexOf(t.proto) >= 0 ? t.proto : 'MQTT';
      const host = String(t.host || '').trim();
      const port = String(t.port || '').trim();
      if(!host || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return;
      const opts = (t.opts && typeof t.opts === 'object') ? JSON.parse(JSON.stringify(t.opts)) : {};
      const rules = [];
      (Array.isArray(t.rules) ? t.rules : []).forEach(r => {
        if(!r) return;
        /* 报警事件规则不引用测点：只校验级别是否合法，不参与设备 / 测点剔除 */
        if(r.kind === 'alarm'){
          const levels = (Array.isArray(r.levels) ? r.levels : []).filter(k => ['error', 'warn', 'info'].indexOf(k) >= 0);
          if(!levels.length){ fwDropped++; return; }
          /* devSel 空 = 全部设备；但原本明确限定设备、过滤后全部失效时必须丢弃规则，
             不能把空数组当作“全部设备”扩大上送范围 */
          const hadDevFilter = Array.isArray(r.devSel) && r.devSel.length > 0;
          const devSel = hadDevFilter
            ? r.devSel.filter(id => typeof id === 'string' && !!nDevs[id]) : [];
          if(hadDevFilter && !devSel.length){ fwDropped++; return; }
          const ptSel = Array.isArray(r.ptSel)
            ? r.ptSel.filter(name => typeof name === 'string') : [];
          rules.push({kind:'alarm', levels:levels, clear:!!r.clear, on:!!r.on,
            devSel:devSel, ptSel:ptSel});
          return;
        }
        if(!r.pt) return;
        const key = String(r.devId || '');
        const id = nDevs[key] ? key : Object.keys(nDevs).find(k => nDevs[k].name === key);
        const pt = (nPts[id] || []).find(p => p.name === r.pt);
        /* 只写测点采集不到值，引用它的规则一并剔除（与工作台里的规则校验同一口径） */
        if(!pt || pt.perm === 'w'){ fwDropped++; return; }
        const trig = r.trig === '变化立即上报' ? '变化立即上报' : '周期聚合';
        const fallback = /^\d+$/.test(String(r.fallback || '')) && Number(r.fallback) >= 1 && Number(r.fallback) <= 86400
          ? String(r.fallback) : '';
        rules.push({kind:'point', devId:id, pt:r.pt, cycle:r.cycle || '10 s', change:!!r.change, dead:r.dead || '—', on:!!r.on,
          trig:trig, fallback:fallback});
      });
      next.push({name:String(t.name || ('导入目标 ' + (ti + 1))), proto:proto, host:host, port:port,
        on:!!t.on, state:'待连接', opts:opts,
        send: typeof normFwSend === 'function' ? normFwSend(t.send) : undefined,
        rules:rules});
    });
    /* 全部条目都非法时保守保留现有目标，避免一份坏文件把转发配置清空 */
    if(cfg.forward.length && !next.length){
      fwMode = 'kept';
    }else{
      fwTargets.length = 0;
      next.forEach(t => fwTargets.push(t));
      fwMode = 'imported';
    }
  }
  /* 场景预设：整份导入时若带 fwPresets 段，用自定义预设替换现有自定义预设（内置预设保留代码版本） */
  if(typeof fwPresets !== 'undefined' && Array.isArray(cfg.fwPresets)){
    const customs = cfg.fwPresets.filter(p => p && typeof p === 'object' && !p.builtin)
      .map(p => typeof normFwPreset === 'function' ? normFwPreset(Object.assign({}, p, {builtin:false})) : p)
      .filter(Boolean);
    fwRestoreLoadedPresets(customs);
  }
  /* 点位模板：随整份配置替换；文件缺该段或整段无效时保留当前模板 */
  let tplMode = 'kept';
  if(Array.isArray(cfg.templates) && typeof tplRestoreFromConfig === 'function'){
    const n = tplRestoreFromConfig(cfg.templates, cfg.tplSavedAt);
    if(n !== null) tplMode = 'imported';
  }
  if(fwMode === 'kept' && typeof fwTargets !== 'undefined' && typeof fwRuleDevId === 'function'){
    fwTargets.forEach(t => {
      const before = (t.rules || []).length;
      t.rules = (t.rules || []).filter(r => {
        /* 报警事件规则按设备 / 测点范围引用：设备或测点被删时收窄范围，而不是整条丢弃 */
        if(typeof frKindOf === 'function' && frKindOf(r) === 'alarm'){
          if(typeof frAlarmDevs === 'function'){
            const hadDevFilter = Array.isArray(r.devSel) && r.devSel.length > 0;
            if(hadDevFilter){
              const devs = frAlarmDevs(r).filter(id => !!deviceMeta[id]);
              /* 原范围里的设备全没了：规则失去意义，一并移除 */
              if(!devs.length) return false;
              r.devSel = devs;
              if(typeof frAlarmPts === 'function' && frAlarmPts(r).length){
                const names = new Set();
                devs.forEach(id => (devicePoints[id] || []).forEach(p => { if(p && p.name) names.add(p.name); }));
                const kept = frAlarmPts(r).filter(n => names.has(n));
                /* 指定测点全部失效时不能留空数组（空表示范围设备全部测点），应丢弃规则 */
                if(!kept.length) return false;
                r.ptSel = kept;
              }
            }else{
              /* devSel 空表示全部设备：即使 ptSel 非空也合法，不能因 devs 为空误删 */
              r.devSel = [];
              /* ptSel 按全部设备点位并集校验，全部失效才丢弃 */
              if(typeof frAlarmPts === 'function' && frAlarmPts(r).length){
                const names = new Set();
                Object.keys(devicePoints).forEach(id => (devicePoints[id] || []).forEach(p => { if(p && p.name) names.add(p.name); }));
                const kept = frAlarmPts(r).filter(n => names.has(n));
                if(!kept.length) return false;
                r.ptSel = kept;
              }
            }
          }
          return true;
        }
        const id = fwRuleDevId(r);
        const pt = deviceMeta[id] ? (devicePoints[id] || []).find(p => p.name === r.pt) : null;
        return !!pt && pt.perm !== 'w';
      });
      fwDropped += before - t.rules.length;
    });
  }
  /* 转发页是按数据模型渲染的，导入后必须重建，否则仍显示旧目标 */
  if(typeof refreshForwardAfterImport === 'function') refreshForwardAfterImport();
  /* 树从数据模型重建，随后刷新所有依赖视图 */
  renderTree();
  clearPoints();
  cfgExitObjectEditingState();
  syncStatus();
  applyRuntimeState();
  if(curPage === 'overview') renderOverview();
  if(curPage === 'alarm') renderAlarm();
  if(curPage === 'template') renderTemplates();
  /* 导入后自动落到树里第一台设备，直接看到测点表而不是空态 */
  if(typeof initPointHome === 'function') initPointHome();
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  return {ok:true, counts:{drivers:Object.keys(nDrivers).length, channels:Object.keys(nChs).length,
    devices:Object.keys(nDevs).length, points:nP},
    alarms:{mode:alarmMode, total:alarmRules.length, dropped:alarmDropped},
    forward:{mode:fwMode, total:(typeof fwTargets !== 'undefined' ? fwTargets.length : 0), dropped:fwDropped},
    templates:{mode:tplMode, total:(typeof pointTemplates !== 'undefined' ? pointTemplates.length : 0)}};
}
/* 左侧拓扑树：完全由数据模型渲染（导入配置后树才能反映新的驱动 / 通道 / 设备） */
function renderTree(){
  const tree = $('#tree');
  let html = '';
  Object.keys(driverConfigs).forEach(did=>{
    const d = driverConfigs[did];
    const proto = d.proto || did;
    const label = d.name || proto;
    const dOff = d.enabled === '停用';
    html += `<div class="tree-row drv" data-drv="${escHtml(did)}" data-name="驱动 ${escHtml(label)}"><svg class="icon caret"><use href="#i-chev"/></svg><svg class="icon node-ico"><use href="#i-driver"/></svg><span class="drv-label">${escHtml(label)}</span><span class="tail"><span class="dot ${dOff ? '' : 'ok'}"></span><span class="drv-tag">驱动</span></span><button class="tree-more" type="button" title="更多操作" aria-label="更多操作">…</button></div>`;
    Object.keys(channelConfigs).forEach(cid=>{
      if(chOwnerId(cid) !== did) return;
      const c = channelConfigs[cid];
      const net = c.mode === 'network';
      const cOff = c.enabled === '停用';
      const phys = net ? `${c.network.ip}:${c.network.port}` : `${c.serial.port} · ${c.serial.baud}`;
      html += `<div class="tree-row ch${cOff ? ' disabled' : ''}" data-ch="${escHtml(cid)}" data-name="通道 ${escHtml(cid)} ${escHtml(c.name || '')} ${escHtml(net ? c.network.ip : c.serial.port)}"><svg class="icon caret"><use href="#i-chev"/></svg><svg class="icon node-ico"><use href="#i-channel"/></svg><span class="ch-label">${escHtml(c.name || cid)}</span><span class="tail"><span class="dot ${cOff ? '' : 'ok'}"></span><span class="t-text">${escHtml(phys)}</span></span><button class="tree-more" type="button" title="更多操作" aria-label="更多操作">…</button></div>`;
      Object.keys(deviceMeta).forEach(dvid=>{
        const m = deviceMeta[dvid];
        if(m.chId !== cid) return;
        const off = m.offline === true;
        const tail = off ? '离线' : (m.chMode === 'network' ? `端口 ${m.addr}` : `从站 ${m.addr}`);
        html += `<div class="tree-row dev${m.enabled === '停用' ? ' disabled' : ''}" data-dev="${escHtml(dvid)}" data-name="${escHtml(m.name)}"><svg class="icon node-ico"><use href="#i-device"/></svg><span class="dev-name">${escHtml(m.name)}</span><span class="tail"><span class="dot ${off ? '' : 'ok'}"></span><span class="t-text">${escHtml(tail)}</span></span><button class="tree-more" type="button" title="更多操作" aria-label="更多操作">…</button></div>`;
      });
    });
  });
  tree.innerHTML = html;
  refreshTreeLines();
  if(typeof syncTreeCnt === 'function') syncTreeCnt();
  if(typeof syncDevEmptyAction === 'function') syncDevEmptyAction();
}
/* 初始渲染：拓扑树由数据模型生成 */
renderTree();

/* ===== 本地快照：刷新后配置不丢 =====
   原型没有后端，配置（驱动 / 通道 / 设备 / 测点 / 报警规则 / 转发目标）原本只存在内存里，
   刷新就回到演示数据 —— 在南向配置里新建的测点会「凭空消失」。
   这里把这几块模型序列化进 localStorage：改动后 800ms 内自动落盘，离开页面再兜一次，
   启动时由 boot.js 调 cfgLoad() 恢复。运行态（连接状态、日志）不持久化。 */
const CFG_KEY = 'gwcfg.v1';
const cfgClone = o => JSON.parse(JSON.stringify(o));
function cfgSnapshot(){
  return {
    v: 1,
    drivers: cfgClone(driverConfigs),
    channels: cfgClone(channelConfigs),
    devices: cfgClone(deviceMeta),
    points: cfgClone(devicePoints),
    alarms: cfgClone(alarmRules || []),
    fwTargets: typeof fwTargets !== 'undefined' ? cfgClone(fwTargets) : [],
    /* 系统配置也是配置：不存的话「保存配置」后刷新一样回到默认值 */
    sys: typeof sysState !== 'undefined' ? cfgClone(sysState) : null,
    sysSavedAt: typeof sysSavedAt !== 'undefined' && sysSavedAt ? sysSavedAt.getTime() : null,
    /* 点位模板同样是用户配置：新建 / 从设备存 / 导入文件的模板刷新后不能凭空消失 */
    templates: typeof pointTemplates !== 'undefined' ? cfgClone(pointTemplates) : [],
    tplSavedAt: typeof tplSavedAt !== 'undefined' && tplSavedAt ? tplSavedAt.getTime() : null,
    /* 北向场景预设：用户「存为预设」的自定义预设刷新后不丢；内置预设随代码版本走，不写进快照 */
    fwPresets: typeof fwPresets !== 'undefined'
      ? fwPresets.filter(p => !p.builtin).map(p => cfgClone(p)) : []
  };
}
/* 自动保存改为「模型写入时标记 dirty」：只在真正改配置后防抖落盘，
   不再每 800ms 全量遍历测点 / 模板拼签名。写盘调度放到浏览器空闲时段，避免卡交互。 */
let cfgDirty = false;
let cfgSaveTimer = 0;
let cfgIdleHandle = 0;
function cfgMarkDirty(){
  if(cfgOff) return;
  cfgDirty = true;
  if(typeof window.invalidatePointValidation === 'function') window.invalidatePointValidation();
  if(typeof window.invalidatePointIndex === 'function') window.invalidatePointIndex();
  if(typeof window.invalidateFwAlarmRoute === 'function') window.invalidateFwAlarmRoute();
  if(typeof window.invalidateHistoryCaches === 'function') window.invalidateHistoryCaches();
  if(typeof window.invalidateAlarmTrigCache === 'function') window.invalidateAlarmTrigCache();
  /* live 模式：模型改动直接交给 live-bridge 防抖推送到后端，不再等 requestIdleCallback 调度本地快照 */
  if(typeof GwApi !== 'undefined' && GwApi.mode === 'live'){
    if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.schedulePush) GwLiveBridge.schedulePush();
    return;
  }
  if(cfgSaveTimer) clearTimeout(cfgSaveTimer);
  cfgSaveTimer = setTimeout(() => {
    cfgSaveTimer = 0;
    if(!cfgDirty) return;
    if(typeof requestIdleCallback === 'function'){
      if(cfgIdleHandle) cancelIdleCallback(cfgIdleHandle);
      cfgIdleHandle = requestIdleCallback(() => { cfgIdleHandle = 0; cfgSave(); }, {timeout: 600});
    }else{
      cfgSave();
    }
  }, 300);
}
/* 重置流程里要禁止再写盘：清掉快照后 location.replace 会触发 beforeunload，
   不加这个开关的话刚清掉的快照会被立刻写回去 */
let cfgOff = false;
function cfgSave(force){
  if(cfgOff) return;
  /* live 模式配置真源在 Rust 后端，不写本地快照；模型改动走 live-bridge 的整包保存（4a） */
  if(typeof GwApi !== 'undefined' && GwApi.mode === 'live'){
    /* force=true 来自 beforeunload / 页面隐藏：来不及等异步保存，不触发推送 */
    if(!force && typeof GwLiveBridge !== 'undefined' && GwLiveBridge.schedulePush) GwLiveBridge.schedulePush();
    return;
  }
  if(!cfgDirty && !force) return;
  if(cfgSaveTimer){ clearTimeout(cfgSaveTimer); cfgSaveTimer = 0; }
  if(cfgIdleHandle){ cancelIdleCallback(cfgIdleHandle); cfgIdleHandle = 0; }
  try{
    const s = JSON.stringify(cfgSnapshot());
    localStorage.setItem(CFG_KEY, s);
    cfgDirty = false;
  }catch(e){ /* 隐私模式 / 配额满：静默降级为「不持久化」，不影响使用 */ }
}
function cfgClear(){
  cfgOff = true;
  cfgDirty = false;
  if(cfgSaveTimer){ clearTimeout(cfgSaveTimer); cfgSaveTimer = 0; }
  if(cfgIdleHandle){ cancelIdleCallback(cfgIdleHandle); cfgIdleHandle = 0; }
  try{ localStorage.removeItem(CFG_KEY); }catch(e){}
}
/* 恢复：整体替换模型（就地赋值，保持各模块持有的对象引用不变） */
function cfgLoad(){
  /* live 模式不以浏览器快照作为业务配置真源，由 live-bridge 从后端拉取 */
  if(typeof GwApi !== 'undefined' && GwApi.mode === 'live') return false;
  let raw = null;
  try{ raw = localStorage.getItem(CFG_KEY); }catch(e){ return false; }
  if(!raw) return false;
  let o = null;
  try{ o = JSON.parse(raw); }catch(e){ return false; }
  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  /* 快照可能来自旧版本、手工修改或异常写入：结构不合法时直接忽略，避免启动阶段抛错导致整页起不来 */
  if(!isObj(o) || o.v !== 1 || !isObj(o.points) || !isObj(o.devices)
     || !isObj(o.drivers) || !isObj(o.channels)) return false;
  const swap = (target, src) => {
    if(!isObj(src)) return;
    Object.keys(target).forEach(k => delete target[k]);
    Object.assign(target, src);
  };
  const copyObjMap = (target, src) => {
    if(!isObj(src)) return;
    Object.keys(target).forEach(k => delete target[k]);
    Object.keys(src).forEach(k => { if(isObj(src[k])) target[k] = src[k]; });
  };
  const copyPointMap = (target, src) => {
    if(!isObj(src)) return;
    Object.keys(target).forEach(k => delete target[k]);
    Object.keys(src).forEach(k => {
      if(!Array.isArray(src[k])) return;
      target[k] = src[k].filter(isObj);
    });
  };
  copyObjMap(driverConfigs, o.drivers);
  copyObjMap(channelConfigs, o.channels);
  copyObjMap(deviceMeta, o.devices);
  copyPointMap(devicePoints, o.points);
  /* 设备存在但测点表缺失/损坏时补空数组，避免后续 (devicePoints[d] || []).xxx 之类调用拿到非数组 */
  Object.keys(deviceMeta).forEach(k => { if(!Array.isArray(devicePoints[k])) devicePoints[k] = []; });
  if(Array.isArray(o.alarms)){
    /* 快照里可能是旧版本的动作枚举，恢复时统一归一，避免下拉框对不上值 */
    alarmRules = o.alarms.filter(r => isObj(r) && r.id).map(r => Object.assign({}, r, {
      action: typeof normAlarmAction === 'function' ? normAlarmAction(r.action) : r.action
    }));
  }
  /* 系统配置：恢复已保存值，未保存的草稿一律丢弃（快照里只有「已保存」的配置）。
     快照可能来自旧版本或残缺写入：先以默认配置为底逐组合并，避免整组缺失时系统页字段全空、保存校验全挂 */
  if(isObj(o.sys) && typeof sysState !== 'undefined'){
    const sysBase = (typeof SYS_DEFAULT !== 'undefined' && isObj(SYS_DEFAULT))
      ? JSON.parse(JSON.stringify(SYS_DEFAULT))
      : JSON.parse(JSON.stringify(sysState));
    Object.keys(o.sys).forEach(g => {
      if(!isObj(o.sys[g])) return;
      sysBase[g] = Object.assign({}, isObj(sysBase[g]) ? sysBase[g] : {}, o.sys[g]);
    });
    swap(sysState, sysBase);
    sysDraft = null;
    sysSavedAt = o.sysSavedAt ? new Date(o.sysSavedAt) : null;
    /* 日志级别是日志面板的显示下限：恢复后立刻按新级别重排 */
    if(typeof applySysEffects === 'function') applySysEffects();
  }
  /* fwTargets 是 const 数组，只能就地替换内容，不能整体重新赋值 */
  if(typeof fwTargets !== 'undefined' && Array.isArray(o.fwTargets)){
    fwTargets.length = 0;
    /* 注意：演示/本地模型里的北向目标没有 id 字段（只按数组下标引用），不能强制要求 t.id，否则刷新后目标会全部丢失 */
    o.fwTargets.filter(t => isObj(t) && (t.name || t.proto)).forEach(t => {
      const target = Object.assign({}, t);
      target.opts = isObj(target.opts) ? target.opts : {};
      target.send = isObj(target.send) ? target.send : {};
      target.rules = Array.isArray(target.rules) ? target.rules.filter(isObj) : [];
      fwTargets.push(target);
    });
  }
  /* 点位模板：就地替换，保持页面模块头顶层变量指向同一数组 */
  if(typeof pointTemplates !== 'undefined' && Array.isArray(o.templates)){
    pointTemplates.length = 0;
    o.templates.filter(t => isObj(t) && t.id).forEach(t => {
      const tpl = Object.assign({}, t);
      tpl.id = String(tpl.id);
      tpl.name = String(tpl.name || '未命名模板');
      tpl.vendor = String(tpl.vendor || '');
      tpl.model = String(tpl.model || '');
      tpl.proto = String(tpl.proto || 'modbus');
      tpl.meterType = String(tpl.meterType || '其它');
      tpl.note = String(tpl.note || '');
      tpl.points = Array.isArray(tpl.points) ? tpl.points.filter(isObj) : [];
      pointTemplates.push(tpl);
    });
    if(o.tplSavedAt) tplSavedAt = new Date(o.tplSavedAt);
  }
  /* 场景预设：内置预设保留代码里的版本，快照里的自定义预设归一化后追加，避免带入过期字段 */
  if(typeof fwPresets !== 'undefined'){
    const customs = Array.isArray(o.fwPresets) ? o.fwPresets.filter(isObj).map(p =>
      typeof normFwPreset === 'function' ? normFwPreset(Object.assign({}, p, {builtin:false})) : p).filter(Boolean) : [];
    fwRestoreLoadedPresets(customs);
  }
  return true;
}
/* 恢复完成后重建界面：拓扑树 + 工作台点位 + 当前功能页 */
function cfgReRender(){
  if(typeof renderTree === 'function') renderTree();
  /* 自动回到上次 / 第一台设备：initPointHome 内部会完成树行选中与测点表渲染 */
  if(typeof initPointHome === 'function') initPointHome();
  else if(typeof renderPoints === 'function'){
    const dev = Object.keys(deviceMeta)[0];
    if(dev) renderPoints(dev);
  }
  if(typeof syncRuntimeStatus === 'function') syncRuntimeStatus();
  if(typeof switchPage === 'function' && typeof curPage !== 'undefined') switchPage(curPage || 'workbench');
}
window.addEventListener('beforeunload', () => cfgSave(true));
document.addEventListener('visibilitychange', () => { if(document.hidden) cfgSave(true); });

/* 导入前统一保护对象参数表单与点位抽屉的未保存编辑 */
async function cfgConfirmDiscardForImport(action){
  if(typeof wbConfirmDiscardObj === 'function' && !(await wbConfirmDiscardObj(action))) return false;
  if(typeof confirmDiscardDrawer === 'function' && !(await confirmDiscardDrawer(action))) return false;
  return true;
}
/* 导入整份配置后旧对象编辑态及其绑定 ID 已失效，必须退出编辑并清理引用 */
function cfgExitObjectEditingState(){
  const pts = document.querySelector('.points');
  if(pts) pts.classList.remove('obj-editing');
  if(typeof curChId !== 'undefined') curChId = null;
  if(typeof chCreateDrv !== 'undefined') chCreateDrv = null;
  if(typeof curDrvId !== 'undefined') curDrvId = null;
  if(typeof curDrvRow !== 'undefined') curDrvRow = null;
  if(typeof drvCreating !== 'undefined') drvCreating = false;
  if(typeof devTargetCh !== 'undefined') devTargetCh = null;
  if(typeof devEditId !== 'undefined') devEditId = null;
  if(typeof pendingPoint !== 'undefined') pendingPoint = null;
}
$('#btnCfgExport').addEventListener('click', exportConfig);
$('#btnCfgImport').addEventListener('click', ()=>{ $('#cfgFileInput').click(); });
$('#cfgFileInput').addEventListener('change', e=>{
  const f = e.target.files && e.target.files[0];
  e.target.value = '';   /* 允许连续导入同一个文件 */
  if(!f) return;
  const fr = new FileReader();
  fr.onload = ()=>{ importConfigText(fr.result, true); };
  fr.onerror = ()=>{ toast('读取配置文件失败'); };
  fr.readAsText(f);
});
/* 导入配置的文本入口：解析 → 确认 → 写回模型（文件读取与配置应用分离，便于测试与复用） */
async function importConfigText(text, skipDiscardGuard){
  /* 丢弃未保存编辑的确认延后到解析/最终确认之后、真正写入模型之前 */
  /* live 模式走后端校验 + 整包替换，导入后重新拉取模型 */
  if(typeof GwApi !== 'undefined' && GwApi.mode === 'live' && typeof GwLiveBridge !== 'undefined' && GwLiveBridge.importConfigText){
    return GwLiveBridge.importConfigText(text);
  }
  let cfg = null;
  try{ cfg = JSON.parse(text); }
  catch(err){ toast('配置文件不是合法的 JSON，无法导入'); return {ok:false}; }
  if(!cfg || typeof cfg !== 'object' || Array.isArray(cfg)){
    toast('文件不是本网关的配置文件');
    return {ok:false};
  }
  /* 确认文案必须如实说明报警规则会怎样处理 —— 规则也在导入范围内，
     只字不提会让用户以为规则不受影响（导入确认只写了驱动 / 通道 / 设备 / 点位） */
  const hasAlarms = Array.isArray(cfg.alarms);
  const alarmTip = hasAlarms
    ? '当前报警规则将被文件中的规则替换'
    : '该配置不含报警规则，将保留当前规则（仅剔除目标已失效的规则）';
  const hasFw = Array.isArray(cfg.forward);
  const fwTip = hasFw
    ? '当前转发目标与规则将被文件中的配置替换'
    : '该配置不含北向配置，将保留现有上送目标';
  const hasTpl = Array.isArray(cfg.templates);
  const tplTip = hasTpl
    ? '当前点位模板将被文件中的模板替换'
    : '该配置不含点位模板，将保留当前模板';
  if(!(await gwConfirm('导入将覆盖当前的驱动 / 通道 / 设备 / 点位配置，' + alarmTip + '，' + fwTip + '，' + tplTip + '，确定继续？',
    {title:'导入配置', danger:true, okText:'覆盖导入'}))){
    toast('已取消导入'); return {ok:false, msg:'已取消'};
  }
  if(!(await cfgConfirmDiscardForImport('导入配置'))){ toast('已取消导入'); return {ok:false, msg:'已取消'}; }
  let r;
  try{ r = applyConfig(cfg); }
  catch(err){
    toast('导入配置失败：' + ((err && err.message) || '未知错误'));
    return {ok:false, msg:(err && err.message) || '导入失败'};
  }
  if(!r.ok){ toast(r.msg); return r; }
  const c = r.counts;
  const al = r.alarms || {mode:'imported', total:alarmRules.length, dropped:0};
  const alTxt = al.mode === 'kept'
    ? '保留 ' + al.total + ' 条报警规则'
    : '导入 ' + al.total + ' 条报警规则';
  const dropTxt = al.dropped > 0 ? ('（剔除 ' + al.dropped + ' 条无效或目标已失效的规则）') : '';
  const fw = r.forward || {mode:'kept', total:0, dropped:0};
  const fwTxt = fw.mode === 'imported' ? ('导入 ' + fw.total + ' 个上送目标') : ('保留 ' + fw.total + ' 个上送目标');
  const fwDropTxt = fw.dropped > 0 ? ('（剔除 ' + fw.dropped + ' 条失效上送规则）') : '';
  const tpl = r.templates || {mode:'kept', total:0};
  const tplTxt = tpl.mode === 'imported' ? ('导入 ' + tpl.total + ' 个点位模板') : ('保留 ' + tpl.total + ' 个点位模板');
  toast('已导入配置：' + c.drivers + ' 个驱动 · ' + c.channels + ' 个通道 · ' + c.devices + ' 个设备 · ' + c.points + ' 个测点 · ' + alTxt + dropTxt + ' · ' + fwTxt + fwDropTxt + ' · ' + tplTxt + '；点位地址按十六进制解析');
  return r;
}
/* ===== 点表批量导入（CSV → 当前设备的测点表）=====
   与「批量导出」成对：导出的 CSV 表头即 PROTO_COLS 的列定义，导入时按表头反查字段。
   导入是整体替换当前设备的测点表，属破坏性操作，先确认再落库。 */
function parseCsv(text){
  const rows = [];
  let row = [], cell = '', q = false;
  const src = text.replace(/^\uFEFF/, '');
  for(let i = 0; i < src.length; i++){
    const ch = src[i];
    if(q){
      if(ch === '"'){ if(src[i+1] === '"'){ cell += '"'; i++; } else q = false; }
      else cell += ch;
      continue;
    }
    if(ch === '"'){ q = true; continue; }
    if(ch === ','){ row.push(cell); cell = ''; continue; }
    if(ch === '\r'){ continue; }
    if(ch === '\n'){ row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += ch;
  }
  if(cell !== '' || row.length){ row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}
/* CSV 表头（中文列名）→ 点位字段 key */
function pointColsOf(devId){
  const proto = deviceMeta[devId]?.proto;
  return (PROTO_COLS[proto] || []).filter(c => !c.val && !c.q)
    .concat(typeof POINT_CSV_EXTRA_COLS !== 'undefined' ? POINT_CSV_EXTRA_COLS : []);
}
/* 一批点位内部的地址查重：同设备同寄存器类型的地址不能重复 */
function findDupInList(list, isModbus){
  if(!isModbus) return null;
  const seen = new Map();
  for(const p of list){
    if(p && p.virt) continue;
    const reg = REG_TYPES.indexOf(p.reg) >= 0 ? p.reg : regTypeOf(p.type || 'Word', p.perm || 'r');
    const key = regAddrKey(reg, p.addr);
    if(key === null) continue;
    if(seen.has(key)){
      return `地址 ${showAddr(parseAddr(p.addr))} 重复：测点「${seen.get(key)}」与「${p.name}」在同一设备的${reg}地址相同`;
    }
    seen.set(key, p.name);
  }
  return null;
}
/* CSV 行 → 点位：按表头反查字段，缺列的字段留默认值（表头存在但该行没值 → 用默认值） */
function csvRowToPoint(row, headerMap, native){
  const p = {};
  headerMap.forEach((k, i)=>{
    const raw = String(row[i] ?? '').trim();
    if(k === 'perm'){ p.perm = raw === '读写' ? 'rw' : (raw === '只写' ? 'w' : 'r'); return; }
    if(k === 'en'){ p.en = raw !== '停用'; return; }
    if(k === 'reg'){ if(REG_TYPES.indexOf(raw) >= 0) p.reg = raw; return; }   /* 合法才保留，否则由类型+权限推导 */
    if(k === 'virt'){ p.virt = /^(是|true|1|yes|虚拟)$/i.test(raw); return; }
    if(k === 'srcs'){ p.srcs = raw ? raw.split(/[|;]/).map(x => x.trim()).filter(Boolean) : []; return; }
    if(k === 'pid'){ p.pid = raw; return; }
    if(!raw) return;
    if(k === 'addr'){
      p.addr = native ? raw : (/^[0-9A-Fa-f]{1,4}H?$/i.test(raw) ? raw.toUpperCase().replace(/H?$/,'H') : raw);
      return;
    }
    p[k] = raw;
  });
  return p;
}
function importPointsCsv(devId, text){
  const rows = parseCsv(text);
  if(rows.length < 2) return {ok:false, msg:'CSV 里没有数据行（至少需要表头 + 1 行）'};
  const proto = deviceMeta[devId]?.proto || '';
  const native = (typeof isNativeProto === 'function') && isNativeProto(proto);
  const cols = pointColsOf(devId);
  const head = rows[0].map(h => String(h).trim());
  /* 表头 → 字段 key 的映射；缺的列不参与解析（其余列用默认值） */
  const headerMap = [];
  cols.forEach(c=>{
    const i = head.indexOf(c.th);
    if(i >= 0) headerMap[i] = c.k;
  });
  /* 必填列：名称 + 该协议的地址列（寄存器地址 / 数据标识 / 原生协议地址），缺一不可 */
  const need = ['name', cols.some(c=>c.k==='addr') ? 'addr' : (cols.some(c=>c.k==='di') ? 'di' : null)].filter(Boolean);
  const missing = need.filter(k => !headerMap.includes(k));
  if(missing.length){
    const label = {name:'名称', addr:'寄存器地址', di:'数据标识 (DI)'};
    const addrTh = (cols.find(c=>c.k==='addr') || {}).th;
    if(missing.includes('addr') && addrTh) label.addr = addrTh;
    return {ok:false, msg:'CSV 缺少必填列：' + missing.map(k=>label[k]||k).join('、')};
  }
  const rawList = rows.slice(1).map(r => csvRowToPoint(r, headerMap, native)).filter(p => p.name);
  if(!rawList.length) return {ok:false, msg:'CSV 里没有可导入的测点（缺少名称列）'};
  if(native){
    const seen = new Map();
    const bad = rawList.find(p => !p.virt && (!String(p.addr || '').trim() || String(p.addr).trim() === '—'));
    if(bad) return {ok:false, msg:'测点「' + bad.name + '」缺少必填的' + ((cols.find(c=>c.k==='addr')||{}).th || '协议地址')};
    for(const p of rawList){
      if(p.virt) continue;
      const k = String(p.addr).trim().toLowerCase();
      if(seen.has(k)) return {ok:false, msg:`地址「${p.addr}」重复：测点「${seen.get(k)}」与「${p.name}」相同`};
      seen.set(k, p.name);
    }
  }
  const list = rawList.map(p => normPoint(p, proto));
  if(!native){
    /* 查重：CSV 内部同设备同寄存器类型的地址不能重复（导入是整体替换，不与现有测点比较） */
    const dup = findDupInList(list, proto === 'modbus');
    if(dup) return {ok:false, msg:dup};
  }
  /* 只解析，不落库：确认之后才写入模型 */
  return {ok:true, n:list.length, replaced:(devicePoints[devId] || []).length, list:list};
}
$('#btnCsvImport').addEventListener('click', ()=>{ $('#csvFileInput').click(); });
$('#csvFileInput').addEventListener('change', e=>{
  const f = e.target.files && e.target.files[0];
  e.target.value = '';
  if(!f) return;
  const devId = $('#tree .tree-row.dev.sel')?.dataset.dev;
  if(!devId){ toast('请先在左侧选中一个设备，再导入点表'); return; }
  const fr = new FileReader();
  fr.onload = ()=>{ importCsvText(devId, fr.result, true); };
  fr.onerror = ()=>{ toast('读取 CSV 文件失败'); };
  fr.readAsText(f);
});
/* 导入点表的文本入口：确认未保存编辑 → 解析 → 写回当前设备测点表 */
async function importCsvText(devId, text, skipDiscardGuard){
  /* 丢弃未保存编辑的确认延后到解析/最终替换确认之后，解析失败或取消不提前丢编辑 */
  const r = importPointsCsv(devId, text);
  if(!r.ok){ toast(r.msg); return r; }
  const meta = deviceMeta[devId];
  /* 确认之后才落库：取消则模型完全不动 */
  if(r.replaced && !(await gwConfirm(`当前设备「${meta.name}」原有 ${r.replaced} 个测点，将被这 ${r.n} 个测点整体替换，确定继续？`,
    {title:'导入点表', danger:true, okText:'整体替换'}))){
    toast('已取消导入');
    return {ok:false, msg:'已取消'};
  }
  if(!(await cfgConfirmDiscardForImport('导入点表'))){ toast('已取消导入'); return {ok:false, msg:'已取消'}; }
  /* 记录替换前的存量 ID：live 模式下与 checkPid 的 liveKeep 口径一致，允许保留存量后端 ID */
  const prevPids = new Set((devicePoints[devId] || []).map(p => p && p.pid).filter(Boolean).map(String));
  /* 导入替换前清掉同一设备的新增草稿，避免后续保存误走 commitPendingPoint */
  if(typeof pendingPoint !== 'undefined' && pendingPoint && pendingPoint.devId === devId
    && typeof discardPendingPoint === 'function') discardPendingPoint();
  devicePoints[devId] = r.list;
  if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  /* CSV 含测点 ID 列时保留原编号；缺失/重复项由 ensurePids 按 P01、P02… 补齐去重 */
  ensurePids(devId);
  /* CSV 的测点 ID 必须与抽屉 checkPid 同口径：非法格式 / _S 后缀 / live 跨设备重复自动重新生成 */
  let pidFixed = 0;
  {
    const live = typeof GwApi !== 'undefined' && GwApi.mode === 'live';
    const otherPids = new Set();
    if(live){
      Object.keys(devicePoints).forEach(d => {
        if(d === devId) return;
        (devicePoints[d] || []).forEach(p => { if(p && p.pid) otherPids.add(String(p.pid)); });
      });
    }
    (devicePoints[devId] || []).forEach(p => {
      if(!p) return;
      const pid = String(p.pid || '');
      const liveKeep = live && prevPids.has(pid);
      const badFmt = !liveKeep && (!/^[A-Za-z0-9_-]{1,32}$/.test(pid) || /_S$/.test(pid));
      const dupGlobal = live && otherPids.has(pid);
      if(badFmt || dupGlobal){
        p.pid = nextPid(devId);
        pidFixed++;
      }
    });
  }
  /* 级联：被替换掉的测点所对应的报警规则一并移除，避免规则静默改指 */
  const droppedCsv = dropAlarmRulesOfMissingPoints(devId);
  /* 上送规则同样按「已不存在于新点表 / 已变为只写」剔除（整体替换后的孤儿与不可上送规则） */
  let droppedCsvFw = 0;
  if(typeof fwTargets !== 'undefined' && typeof fwRuleDevId === 'function'){
    fwTargets.forEach(t => {
      const before = (t.rules || []).length;
      t.rules = (t.rules || []).filter(r => {
        if(fwRuleDevId(r) !== devId) return true;
        const pt = (devicePoints[devId] || []).find(p => p.name === r.pt);
        return !!pt && pt.perm !== 'w';
      });
      droppedCsvFw += before - t.rules.length;
    });
  }
  renderPoints(devId);
  syncStatus();
  const addrNote = (typeof isNativeProto === 'function' && isNativeProto(meta.proto)) ? '' : '，地址按十六进制解析';
  toast(`已导入 ${r.n} 个测点到「${meta.name}」` + addrNote + alarmDropNote(droppedCsv)
    + (droppedCsvFw ? `（同时移除 ${droppedCsvFw} 条上送规则）` : '')
    + (pidFixed ? `（已规整 ${pidFixed} 个无效测点 ID）` : ''));
  return r;
}
/* 抽屉「数据类型」下拉：6 种原生协议使用协议原生 data_type；其余协议沿用四类基础类型 */
function setDrawerTypeOptions(proto, current){
  const sel = $('#dType'); if(!sel) return;
  const a = (typeof protoAdapterMeta === 'function' ? protoAdapterMeta(proto) : {});
  if(typeof isNativeProto === 'function' && isNativeProto(proto)){
    const opts = (a.dataTypes || ['']).slice();
    const cur = current === undefined || current === null ? '' : String(current);
    if(cur && opts.indexOf(cur) < 0) opts.push(cur);
    sel.innerHTML = opts.map(v => `<option value="${escHtml(v)}">${escHtml(v === '' ? ('默认（' + (proto === 's7comm' ? '按地址推断' : '协议默认') + '）') : v)}</option>`).join('');
    /* 已有测点 data_type 为 null 时选「默认」空选项，避免回填成 u16 造成抽屉一打开就显示未保存 */
    sel.value = cur !== '' ? cur : (opts.indexOf('') >= 0 ? '' : (a.dataTypeDefault || ''));
  }else{
    const opts = ['Boolean','Short','Word','Float'];
    const cur = current === undefined || current === null ? '' : String(current);
    if(cur && opts.indexOf(cur) < 0) opts.push(cur);
    sel.innerHTML = opts.map(v => `<option>${escHtml(v)}</option>`).join('');
    if(cur) sel.value = cur;
  }
}
/* 按协议切换抽屉字段组：Modbus 寄存器字段 / 仪表 DI / 6 种原生协议地址与数据类型 */
function applyProtoFields(proto, currentType){
  const isModbus = proto === 'modbus';
  const isMeter = proto === 'dlt645' || proto === 'cjt188';
  const isNat = (typeof isNativeProto === 'function') && isNativeProto(proto);
  $$('.proto-modbus').forEach(el => el.style.display = isModbus ? '' : 'none');
  $$('.proto-meter').forEach(el => el.style.display = isMeter ? '' : 'none');
  $$('.proto-native').forEach(el => el.style.display = isNat ? '' : 'none');
  if(isNat){
    const a = (typeof protoAdapterMeta === 'function' ? protoAdapterMeta(proto) : {});
    const lbl = $('#dNatAddrLabel'), hint = $('#dNatAddrHint'), inp = $('#dNatAddr');
    if(lbl) lbl.textContent = a.addrLabel || '协议地址';
    if(hint) hint.textContent = a.addrHint || '';
    if(inp) inp.placeholder = String(a.addrHint || '').replace(/^如\s*/, '');
  }
  setDrawerTypeOptions(proto, currentType);
  /* 字节序 / 字序只对多寄存器数值类型（Float）有意义；Word / Short / Boolean 单寄存器时隐藏 */
  syncByteOrderVisibility();
  /* P2：按协议 supports_write 门控读写权限入口 */
  if(typeof applyPermOptionsForProto === 'function') applyPermOptionsForProto(proto);
}
function syncByteOrderVisibility(){
  const type = ($('#dType') && $('#dType').value) || '';
  const show = type === 'Float';
  ['dByteFld', 'dWordFld'].forEach(id => {
    const el = $('#' + id);
    if(el) el.hidden = !show;
  });
}
/* 点位配置弹窗：按需显示，保存 / 取消 / 关闭均可收起 */
const pointBody = $('.point-body');
const pointModalMask = $('#pointModalMask');
function pointModalOpen(){ return !!(pointModalMask && pointModalMask.classList.contains('open')); }
/* 抽屉字段顺序：表单值与模型值按同一顺序拼接后比较，判断是否有未保存修改 */
const DRAWER_FIELDS = ['dName','dUnit','dDesc','dType','dReg','dAddr','dNatAddr','dByte','dWord','dDi','dScale','dEnabled','dPerm',
  'dInterval','dTimeout','dOffset',
  'dCt','dPt','dFormula','dWriteMin','dWriteMax','dVerifyReadback','dPid'];
function drawerFormValues(){
  const base = DRAWER_FIELDS.map(id => { const el = $('#' + id); return el ? el.value : ''; }).join('\u0001');
  return base + '\u0002' + virtFormSig();
}
/* 虚拟点位的「源寄存器 + 公式」不在 DRAWER_FIELDS 里，单独拼进比较串；
   虚拟区隐藏时返回空串，普通点位的脏检查不受影响 */
function virtFormSig(){
  const box = $('#dVirt');
  if(!box || box.style.display === 'none') return '';
  return $('#dVirtExpr').value.trim() + '|' + $$('#dVirtSrcs .vir-src').map(e => e.value.trim()).join(',');
}
/* 与 fillDrawer 的回填规则保持一致（含寄存器类型回落、只读态默认值），避免误报 */
function drawerModelValues(p){
  const reg = REG_TYPES.indexOf(p.reg) >= 0 ? p.reg : regTypeOf(p.type, p.perm);
  const txt = v => (v === undefined || v === null) ? '' : String(v);
  const adv = [
    txt(p.interval) === '' ? '1' : txt(p.interval),
    txt(p.timeout),
    txt(p.offset) === '' ? '0' : txt(p.offset),
    txt(p.ct), txt(p.pt), txt(p.formula),
    txt(p.writeMin), txt(p.writeMax), (p.verifyReadback === '1' || p.verifyReadback === true) ? '1' : '0'
  ];
  const base = [
    p.name, p.unit, p.desc ?? '', p.type, reg, showAddr(p.addr), (p.addr === '—' ? '' : String(p.addr ?? '')),
    p.byte, p.word, p.di, p.scale,
    p.en === false ? '0' : '1',
    p.perm === 'rw' ? '读写' : (p.perm === 'w' ? '只写' : '只读'),
    ...adv,
    txt(p.pid)
  ].join('\u0001');
  return base + '\u0002' + (p.virt ? String(p.expr || '').trim() + '|' + (p.srcs || []).join(',') : '');
}
/* 只看「表单是否与数据模型不一致」：切换 HEX/DEC 只是显示变化，不会误报为未保存 */
function drawerDirty(){
  if(!pointModalOpen()) return false;
  if(pendingPoint) return drawerFormValues() !== drawerModelValues(pendingPoint);
  const tr = $('#pointRows tr.sel');
  const p = tr && devicePoints[tr.dataset.dev] && devicePoints[tr.dataset.dev][+tr.dataset.i];
  return !!p && drawerFormValues() !== drawerModelValues(p);
}
/* 切换页面 / 节点 / 测点，或收起面板前统一调用；返回 false 表示用户选择留下继续编辑 */
async function confirmDiscardDrawer(action){
  if(!drawerDirty()) return true;
  return await gwConfirm(`点位属性有未保存的修改，${action}后本次编辑会丢失，确定继续？`,
    {title:'未保存的点位属性', okText:'继续'});
}
function openDrawer(){
  if(!pointModalMask) return;
  const wasOpen = pointModalMask.classList.contains('open');
  pointModalMask.classList.add('open');
  if(typeof syncDrawerDirtyTag === 'function') syncDrawerDirtyTag();
}
/* force=true 用于内部场景（保存后收起、切通道清空表格），调用方已确认过才可跳过询问 */
async function closeDrawer(force){
  if(!force && !(await confirmDiscardDrawer('关闭弹窗'))) return false;
  if(pointModalMask) pointModalMask.classList.remove('open');
  const dirtyTag = $('#drawerDirtyTag'); if(dirtyTag) dirtyTag.hidden = true;
  return true;
}
$('#drawerToggle').addEventListener('click', async () => {
  if(pointModalOpen()){
    if(!(await closeDrawer())) return;
    toast('点位配置弹窗已关闭');
    return;
  }
  /* 没有选中测点时（含设备无点位的空态）不打开，避免展示上一台设备的残留表单 */
  const tr = $('#pointRows tr.sel');
  if(!tr || !tr.dataset.dev){ toast('当前设备还没有测点，请先新增或导入'); return; }
  openDrawer();
  selectPoint(tr);
  toast('点位配置弹窗已打开');
});
/* 关闭弹窗：有未保存修改先确认，确认后再丢弃新增草稿 */
$('#drawerX').addEventListener('click', async () => {
  if(!(await closeDrawer())) return;
  const wasPending = discardPendingPoint();
  if(!wasPending) toast('已取消修改');
});
/* 点击遮罩关闭：与 × 一致，有未保存修改先确认 */
if(pointModalMask){
  pointModalMask.addEventListener('mousedown', async e => {
    if(e.target !== pointModalMask) return;
    if(!(await closeDrawer())) return;
    const wasPending = discardPendingPoint();
    if(!wasPending) toast('已取消修改');
  });
}
/* 弹窗内回车 = 保存：只在输入框里生效，避免抢掉按钮 / 下拉的原生行为 */
if(pointModalMask){
  pointModalMask.addEventListener('keydown', async e => {
    if(e.key === 'Enter' && e.target.tagName === 'INPUT' && !e.isComposing){
      e.preventDefault();
      saveDrawer();
    }
    /* Esc 与 × 一致：有未保存修改先确认，再丢弃新增草稿 */
    if(e.key === 'Escape'){
      if(!(await closeDrawer())) return;
      const wasPending = discardPendingPoint();
      if(!wasPending) toast('已取消修改');
    }
  });
}
/* 新增测点的草稿态：点「新增点位」只打开抽屉填表，**不写入数据模型**；
   点「保存」才真正新增，点「取消 / ×」则丢弃草稿、模型不变。
   pendingPoint 非空表示当前抽屉正在编辑一个尚未落库的新测点。 */
let pendingPoint = null;
