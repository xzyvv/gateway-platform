/* 北向发送报文 = 北向配置实际发送的应用层报文。
   与 log-rest.js 的分工：那边只放南向采集 / 透传事件，forward 类别由本文件生成。
   报文字段口径复用 fw-json.js 的「数据点报文 / 报警事件报文」，
   但这里从 fwTargets 模型取值（不读表单 DOM）——未保存的表单改动不该出现在已发送日志里。 */
(function(){
  'use strict';
  if(typeof logs === 'undefined' || typeof fwTargets === 'undefined') return;
  /* 演示报文只服务 mock 模式：live 模式北向报文必须来自真实上送日志流，
     绝不能包装 renderLog/renderForward 或向 logs.events 注入固定时间的伪造帧。 */
  const fwIsLive = () => typeof GwApi !== 'undefined' && GwApi && GwApi.mode === 'live';
  if(fwIsLive()) return;
  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s);

  /* 固定演示时间：与 log-rest.js 的 09:12:xx 日志同一轮采集，便于对照 */
  const base = new Date();
  base.setHours(9, 12, 38, 20);
  const T = base.getTime();
  const clock = ms => {
    const d = new Date(ms), p = n => String(n).padStart(2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  };
  const iso = ms => (typeof fwIso === 'function' ? fwIso(ms) : new Date(ms).toISOString());
  const status = q => (typeof fwPointStatus === 'function' ? fwPointStatus(q) : (/GOOD/i.test(q || '') ? 1 : (/BAD/i.test(q || '') ? 0 : 2)));
  const reason = p => {
    const q = String(p.q || 'GOOD').toUpperCase();
    if(q === 'BAD') return 'collect_failed:TIMEOUT';
    if(q === 'UNCERTAIN') return 'value:NON_FINITE';
    return '';
  };

  /* 目标里的上一个启用目标作为数据源；MQTT 优先（数据 + 报警主题都齐），其次 Webhook */
  const mqttT = fwTargets.find(t => t.on && t.proto === 'MQTT' && (t.opts && t.opts.MQTT && t.opts.MQTT.topic));
  const hookT = fwTargets.find(t => t.on && t.proto === 'Webhook' && (t.opts && t.opts.Webhook && t.opts.Webhook.path));

  function devOf(devId){
    const meta = (typeof deviceMeta !== 'undefined' && deviceMeta[devId]) || {};
    const pts = (typeof devicePoints !== 'undefined' && devicePoints[devId]) || [];
    const no = String(meta.addr || '').replace(/\D/g, '') || '1';
    return {
      meta: meta,
      devId: String(meta.devId || '').trim() || ('D' + no.padStart(3, '0')),
      pts: pts
    };
  }

  /* 数据点报文：与 fwFmtPayloads 同口径 —— P00 设备状态 + 两个可读测点，
     point_value / point_status / quality / sampled_at_ms 都在同一条记录里，字段统一 snake_case */
  function dataPayload(t){
    const o = (t.opts && t.opts.MQTT) || {};
    const hookO = (t.opts && t.opts.Webhook) || {};
    /* 可选字段开关与配置页 / 后端 payload 口径保持一致：MQTT / Webhook 各读自己协议下的勾选 */
    const savedOpt = t.proto === 'Webhook' ? hookO.optFields : o.optFields;
    const inc = Object.assign({devName:true, latest:true, sendTs:false, pointName:true, unit:true, sampleTs:false, quality:true}, savedOpt || {});
    /* 网关标识口径与配置页一致：MQTT 取自身客户端 ID；Webhook 优先自身 clientId，否则沿用启用 MQTT 目标，最后回落 gateway */
    const mqId = mqttT && mqttT.opts && mqttT.opts.MQTT ? String(mqttT.opts.MQTT.clientId || '').trim() : '';
    const ownId = t.proto === 'Webhook' ? String(hookO.clientId || '').trim() : String(o.clientId || '').trim();
    const gwId = ownId || mqId || 'gateway';
    const devId = t.rules && t.rules.length ? (typeof fwRuleDevId === 'function' ? fwRuleDevId(t.rules[0]) : t.rules[0].devId) : '';
    const d = devOf(devId);
    const sampleMs = T - 264;
    const sampleFields = {sampled_at_ms: sampleMs, ...(inc.sampleTs ? {sampled_at_iso: iso(sampleMs)} : {})};
    const points = [{
      point_id: 'P00',
      ...(inc.pointName ? {point_name: '设备状态'} : {}),
      point_value: d.meta.offline ? 0 : 1,
      point_status: d.meta.offline ? 0 : 1,
      ...(inc.quality ? {quality: d.meta.offline ? 'bad' : 'good'} : {}),
      ...sampleFields
    }];
    d.pts.filter(p => p.perm !== 'w').slice(0, 2).forEach((p, i) => {
      const q = String(p.q || 'GOOD').toUpperCase();
      const n = Number(p.val);
      const pid = p.pid || ('P' + String(i + 1).padStart(2, '0'));
      const pname = String(p.name || '').trim();
      const punit = String(p.unit || '').trim();
      points.push({
        point_id: pid,
        ...(inc.pointName && pname && pname !== pid ? {point_name: pname} : {}),
        point_value: q === 'BAD' ? null : (isFinite(n) && p.val !== '' ? n : null),
        point_status: status(q),
        ...(inc.unit && punit ? {unit: punit} : {}),
        ...(inc.quality ? {quality: q.toLowerCase(), ...(reason(p) ? {quality_reason: reason(p)} : {})} : {}),
        ...sampleFields
      });
    });
    const dname = String(d.meta.name || '').trim();
    const data = {
      version: 2,
      gateway_id: gwId, device_id: d.devId,
      ...(inc.devName && dname && dname !== d.devId ? {device_name: dname} : {}),
      msg_type: 'data', seq: 10241,
      ...(inc.latest ? {latest: true} : {}),
      sent_at_ms: T,
      ...(inc.sendTs ? {sent_at_iso: iso(T)} : {}),
      points: points
    };
    const topic = String(o.topic || '').trim() || ('/gateway/' + gwId + '/data');
    /* 实际后端按设备分组后以数组发送 */
    return {data: [data], topic: topic};
  }

  /* 报警事件报文：取当前启用的第一条报警规则，字段按后端 AlarmEvent（point_alarm）口径生成 */
  function alarmPayload(t){
    const o = (t.opts && t.opts.MQTT) || {};
    const gwId = String(o.clientId || '').trim() || (mqttT && mqttT.opts && mqttT.opts.MQTT ? String(mqttT.opts.MQTT.clientId || '').trim() : '') || 'gateway';
    const rules = (typeof alarmRules !== 'undefined' ? alarmRules : []).filter(r => r && r.en !== '0');
    const r = rules[0];
    if(!r) return null;
    const d = devOf(r.dev);
    const pt = d.pts.find(p => p.name === r.pt) || {};
    const offline = r.cond === 'offline';
    const pid = offline ? 'P00' : (pt.pid || 'P01');
    const alarmType = r.cond === 'lt' ? 'low' : 'high';
    const rawThreshold = Number(r.cond === 'lt' ? r.lo : r.hi);
    const threshold = isFinite(rawThreshold) ? rawThreshold : 0;
    const event = 'trigger';
    const data = {
      version: 2,
      msg_type: 'point_alarm',
      event_id: pid + '-' + event + '-' + T + '-0',
      gateway_id: gwId,
      device_id: d.devId,
      point_id: pid,
      alarm_type: alarmType,
      value: offline ? 0 : threshold,
      threshold: threshold,
      event: event,
      occurred_at_ms: T
    };
    const custom = String(o.alarmTopic || '').trim();
    const topic = custom ? custom.replace(/\{gwId\}/g, gwId) : ('/gateway/' + gwId + '/alarm');
    return {data: data, topic: topic};
  }

  /* Webhook：同一份 JSON 包成 HTTP 请求行 + 头 + 体；协议由连接加密显式决定（不再按端口猜） */
  function hookRequest(t, payload, alarm){
    const o = (t.opts && t.opts.Webhook) || {};
    const scheme = String(o.tls || '').indexOf('HTTPS') === 0 ? 'https' : 'http';
    const url = scheme + '://' + t.host + ':' + t.port + (alarm && o.alarmPath ? o.alarmPath : (o.path || '/api/energy'));
    const method = String(o.method || 'POST').toUpperCase();
    const lines = [method + ' ' + url + ' HTTP/1.1', 'Host: ' + t.host + ':' + t.port,
      'Content-Type: application/json'];
    if(o.auth && o.auth !== '匿名') lines.push('Authorization: ' + (o.auth === 'Basic' ? 'Basic <base64>' : 'Bearer <token>'));
    if(o.header) lines.push(String(o.header).replace(/[,\s]*$/, ''));
    lines.push('', JSON.stringify(payload));
    return lines.join('\n');
  }

  /* 北向事件：5 条覆盖 数据点（MQTT / Webhook）与报警（raise / clear） */
  function build(){
    const out = [];
    if(mqttT){
      const d = dataPayload(mqttT);
      const tgt = mqttT.name + ' · MQTT';
      out.push({
        t: clock(T), lv: 'debug', dir: 'tx', src: 'gw', target: tgt,
        dev: (typeof fwRuleDevId === 'function' && mqttT.rules && mqttT.rules.length) ? fwRuleDevId(mqttT.rules[0]) : '',
        pt: d.data[0].points.length > 1 ? (d.data[0].points[1].point_name || d.data[0].points[1].point_id || '') : '',
        msg: 'MQTT PUBLISH · QoS ' + esc(mqttT.opts.MQTT.qos || '1') + ' · 数据点上送（' + d.data[0].points.length + ' 点）',
        frame: 'PUBLISH ' + d.topic + '  ' + JSON.stringify(d.data), cats: ['forward']
      });
      const a = alarmPayload(mqttT);
      if(a){
        out.push({
          t: clock(T + 136), lv: 'warn', dir: 'tx', src: 'gw', target: tgt,
          dev: '', pt: a.data.point_id,
          msg: 'MQTT PUBLISH · 报警事件上送（trigger · ' + esc(a.data.alarm_type) + '）',
          frame: 'PUBLISH ' + a.topic + '  ' + JSON.stringify(a.data), cats: ['forward']
        });
        const recover = Object.assign({}, a.data, {
          event_id: a.data.point_id + '-recover-' + (T + 2990) + '-0',
          event: 'recover',
          occurred_at_ms: T + 2990
        });
        out.push({
          t: clock(T + 2990), lv: 'info', dir: 'tx', src: 'gw', target: tgt,
          dev: '', pt: a.data.point_id,
          msg: 'MQTT PUBLISH · 报警事件上送（recover · 已恢复）',
          frame: 'PUBLISH ' + a.topic + '  ' + JSON.stringify(recover),
          cats: ['forward']
        });
      }
    }
    if(hookT){
      const d = dataPayload(hookT);
      const tgt = hookT.name + ' · Webhook';
      out.push({
        t: clock(T + 382), lv: 'debug', dir: 'tx', src: 'gw', target: tgt,
        dev: (typeof fwRuleDevId === 'function' && hookT.rules && hookT.rules.length) ? fwRuleDevId(hookT.rules[0]) : '',
        pt: d.data[0].points.length > 1 ? (d.data[0].points[1].point_name || d.data[0].points[1].point_id || '') : '',
        msg: 'Webhook ' + esc(hookT.opts.Webhook.method || 'POST') + ' · 数据点上送（' + d.data[0].points.length + ' 点）',
        frame: hookRequest(hookT, d.data, false), cats: ['forward']
      });
      out.push({
        t: clock(T + 466), lv: 'info', dir: 'cloud', src: 'cloud', target: tgt,
        dev: '', pt: '',
        msg: 'Webhook 响应 200 OK · 平台已接收',
        frame: 'HTTP/1.1 200 OK\nContent-Type: application/json\n\n{"code":0,"msg":"ok"}', cats: ['forward']
      });
    }
    out.forEach(e => { e._fw = true; });
    return out;
  }

  /* 配置指纹：目标名 / 协议 / 地址 / Topic / 报警主题 / 回调路径 / 客户端 ID /
     上报策略与周期任一变化都重建；字段口径与当前目标模型保持一致（不再跟踪已下线字段） */
  function sig(){
    return fwTargets.map(t => {
      const o = (t.opts && (t.proto === 'Webhook' ? t.opts.Webhook : t.opts.MQTT)) || {};
      const s = t.send || {};
      return [t.name, t.on, t.proto, t.host, t.port,
        o.topic || '', o.alarmTopic || '', o.path || '', o.alarmPath || '', o.clientId || '',
        o.method || '', o.qos || '', o.tls || '', o.okBody || '', o.auth || '', o.header || '',
        (Array.isArray(o.extraTopics) ? o.extraTopics.join(',') : ''),
        JSON.stringify(o.optFields || {}),
        s.ptCycle || '5', s.reportStrategy || 'full_detail', s.reportWindow || '', s.reportFunc || '',
        s.deadband || '', s.heartbeat || '', s.timeout || '', s.retry || '', s.maxPts || ''].join('~');
    }).join('||');
  }
  let lastSig = '';
  function sync(force){
    if(fwIsLive()) return false;
    const now = sig();
    if(!force && now === lastSig) return false;
    lastSig = now;
    logs.events = logs.events.filter(e => !e._fw).concat(build());
    return true;
  }
  /* 包装 renderLog：任何页签渲染前都先确认北向帧与当前配置一致 */
  if(typeof window.renderLog === 'function'){
    const _renderLog = window.renderLog;
    window.renderLog = function(key){
      try{
        sync(false);
        const head = $('#logFrameHead');
        if(head) head.textContent = (key === 'rx') ? '数据帧 / 报文' : '数据帧 (HEX)';
      }catch(e){}
      return _renderLog.apply(this, arguments);
    };
  }
  /* 包装 renderForward：保存目标 / 切目标 / 启停后同步刷新，停在转发端页签时立刻重绘 */
  if(typeof window.renderForward === 'function'){
    const _renderForward = window.renderForward;
    window.renderForward = function(){
      const r = _renderForward.apply(this, arguments);
      try{
        sync(false);
        const tab = $('.log-tab.on');
        if(tab && tab.dataset.log === 'rx' && typeof window.renderLog === 'function') window.renderLog('rx');
      }catch(e){}
      return r;
    };
  }
  sync(true);
  /* 首屏：log-rest.js 先于本文件渲染过一次，这里补一次让「日志」页签也带上北向事件 */
  if(typeof window.renderLog === 'function'){
    const tab = $('.log-tab.on');
    if(tab) window.renderLog(tab.dataset.log);
  }
})();
