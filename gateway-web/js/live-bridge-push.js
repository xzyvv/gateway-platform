/* live 适配桥：写链路（资源级 CRUD / 整包回退 / 模板同步 / 导入导出，拆分自 live-bridge.js） */
(function(){
  'use strict';
  if(typeof GwApi === 'undefined') return;
  const state = window.__GwLiveState;
  const { isLive, sessionValid, asText, protocolCode, canonByteOrder, mapType, regOf } = window.__GwLiveMap;
  const { rebuildPointIndex, applyTemplates, setBadge } = window.__GwLiveModel;
  const { backendDataTypeOf, backendFcOf, serializeConfig } = window.__GwLiveSerialize;
  function syncLiveBadge(){ return window.__GwLiveHooks.syncLiveBadge(); }
  function pullAll(){ return window.__GwLiveHooks.pullAll(); }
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
    state.pushError = '';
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
  function backendTemplatePoint(p, rawPt, proto){
    const protoLc = String(proto || '').trim().toLowerCase();
    const isNative = ['iec101','iec104','bacnet','s7comm','mc','opcua'].indexOf(protoLc) >= 0
      || (typeof isNativeProtocolCode === 'function' && isNativeProtocolCode(protoLc));
    if(isNative){
      const out = Object.assign({}, rawPt || {});
      out.name = asText(p.name);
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
      const unit = (p.unit === '—' || p.unit === undefined) ? '' : asText(p.unit);
      if(rawPt || unit !== '') out.unit = unit;
      const typeRaw = (p.type === undefined || p.type === null) ? '' : String(p.type).trim();
      if(typeRaw !== '') out.data_type = typeRaw;
      else if(rawPt && rawPt.data_type !== undefined) out.data_type = rawPt.data_type;
      else out.data_type = null;
      const addrRaw = asText(p.addr).trim();
      if(protoLc === 'iec101' || protoLc === 'iec104'){
        const n = /^\d+$/.test(addrRaw) ? Number(addrRaw) : NaN;
        if(isFinite(n) && n >= 0 && n <= 65535) out.default_address = n;
        else if(rawPt && rawPt.default_address !== undefined) out.default_address = rawPt.default_address;
        else out.default_address = null;
      }else{
        if(addrRaw && addrRaw !== '—') out.address = addrRaw;
        else if(rawPt && rawPt.address !== undefined) out.address = rawPt.address;
        else if(!rawPt) out.address = null;
        else delete out.address;
        if(rawPt && rawPt.default_address !== undefined) out.default_address = rawPt.default_address;
        else if(!rawPt) out.default_address = null;
      }
      const sc = Number(p.scale);
      if(isFinite(sc)) out.scale = sc;
      else if(!rawPt) out.scale = 1;
      const numField = (val, rawVal, fallback) => {
        if(val === undefined) return (rawVal === undefined ? fallback : rawVal);
        const t = String(val == null ? '' : val).trim();
        if(t === '') return fallback;
        const n = Number(t);
        return isFinite(n) ? n : (rawVal === undefined ? fallback : rawVal);
      };
      out.offset = numField(p.offset, rawPt && rawPt.offset, 0);
      const ratioField = (key, val) => {
        if(val === undefined) return;
        const t = String(val == null ? '' : val).trim();
        const n = Number(t);
        if(t === ''){
          if(rawPt && Object.prototype.hasOwnProperty.call(rawPt, key)) out[key] = null;
          else delete out[key];
        }else if(isFinite(n) && n > 0){
          out[key] = n;
        }else if(rawPt && Object.prototype.hasOwnProperty.call(rawPt, key)){
          out[key] = rawPt[key];
        }
      };
      ratioField('ct_ratio', p.ct);
      ratioField('pt_ratio', p.pt);
      if(p.formula !== undefined){
        const f = asText(p.formula).trim();
        if(f) out.formula = f;
        else if(rawPt && Object.prototype.hasOwnProperty.call(rawPt, 'formula')) out.formula = null;
        else delete out.formula;
      }
      return out;
    }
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
      out.data_type = backendDataTypeOf(type, rawPt && rawPt.data_type, proto);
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
    /* 副本模板没有后端 id 映射：以复制时携带的原始模板作为底稿，保留未映射字段 */
    if(!raw && t._rawTemplate && typeof t._rawTemplate === 'object') raw = t._rawTemplate;
    const supported = ['modbus','cjt188','dlt645','iec101','iec104','bacnet','s7comm','mc','opcua'];
    const protoIn = asText(t.proto);
    const frontProto = supported.indexOf(protoIn) >= 0 ? protoIn : 'modbus';
    const out = Object.assign({}, raw || {});
    out.version = (raw && raw.version) ? raw.version : 1;
    out.name = asText(t.name);
    out.vendor = asText(t.vendor);
    out.model = asText(t.model);
    /* note 未改动时保留后端原值（可能是 null 或空串），避免误判为变更反复回写内置模板 */
    const noteNow = asText(t.note || '');
    if(raw && noteNow === asText(raw.description || '')) out.description = raw.description;
    else out.description = noteNow || null;
    /* 未改动协议时保留后端原值（含原生协议写法），避免误覆盖 */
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
    out.points = (Array.isArray(t.points) ? t.points : []).map(p => backendTemplatePoint(p, rawPtsByName.get(asText(p && p.name)) || null, frontProto));
    return out;
  }
  function planTemplateOps(){
    const ops = [];
    const currentIds = new Set(pointTemplates.map(t => t.id));
    state.templateRawById.forEach((raw, id) => {
      if(!currentIds.has(id)){
        /* 删除对所有模板生效；内置模板由后端写墓碑持久化 */
        ops.push({ type: 'template.delete', name: asText(raw.name) });
      }
    });
    pointTemplates.forEach(t => {
      const raw = state.templateRawById.get(t.id) || null;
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
        state.pushError = '';
        syncLiveBadge();
        /* 无差异时静默（仅前端派生/只读调整），避免出现「已保存」后又提示「没有需要写入的变更」的误导 */
        if(typeof toast === 'function' && changed) toast('已保存到网关');
        return { ok: true, changed: changed };
      }catch(err){
        if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };
        state.pushFailed = true;
        state.pushError = (err && err.message) || '未知错误';
        syncLiveBadge();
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
        if(!(await gwConfirm('导入将整包替换网关后端配置并立即热重载，确定继续？', {title:'导入配置', danger:true, okText:'覆盖导入'}))){
          if(typeof toast === 'function') toast('已取消导入');
          return { ok: false, msg: '已取消' };
        }
        if(typeof cfgConfirmDiscardForImport === 'function' && !(await cfgConfirmDiscardForImport('导入配置'))){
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
  window.__GwLivePush = { schedulePush, cancelScheduledPush, clearPushFailed, canon, deepEq, devicePayload, pointPayload, backendTemplatePoint, buildDesiredTemplate, planTemplateOps, refreshTemplateMap, planModelOps, refreshRemoteModelBaseline, validateAndSaveWhole, pushConfig, exportConfig, importConfigText };
})();