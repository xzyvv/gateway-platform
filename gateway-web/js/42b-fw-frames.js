/* 北向发送报文 = 北向配置实际发送的应用层报文。
   与 20-log-rest.js 的分工：那边只放南向采集 / 透传事件，forward 类别由本文件生成。
   报文字段口径复用 42a-fw-json.js 的「数据点报文 / 报警事件报文」，
   但这里从 fwTargets 模型取值（不读表单 DOM）——未保存的表单改动不该出现在已发送日志里。 */
(function(){
  'use strict';
  if(typeof logs === 'undefined' || typeof fwTargets === 'undefined') return;
  const $ = s => document.querySelector(s);
  const esc = s => String(s == null ? '' : s);

  /* 固定演示时间：与 20-log-rest.js 的 09:12:xx 日志同一轮采集，便于对照 */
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
    if(q === 'BAD') return 'NO_DATA';
    if(q === 'UNCERTAIN') return 'STALE';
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
     pointValue / pointStatus / quality / sampleTsMs 都在同一条记录里 */
  function dataPayload(t){
    const o = t.opts.MQTT || {};
    /* Webhook 目标没有 clientId：网关标识与 MQTT 目标保持一致，避免两条上送通道的 gwId 对不上 */
    const mqId = mqttT && mqttT.opts && mqttT.opts.MQTT ? String(mqttT.opts.MQTT.clientId || '').trim() : '';
    const gwId = String(o.clientId || '').trim() || mqId || 'GW-DEMO-W10';
    const devId = t.rules && t.rules.length ? (typeof fwRuleDevId === 'function' ? fwRuleDevId(t.rules[0]) : t.rules[0].devId) : '';
    const d = devOf(devId);
    const sampleMs = T - 264;
    const points = [{
      pointId: 'P00', pointName: '设备状态', pointValue: d.meta.offline ? 0 : 1,
      pointStatus: 1, unit: '', quality: 'GOOD', sampleTsMs: sampleMs
    }];
    d.pts.filter(p => p.perm !== 'w').slice(0, 2).forEach((p, i) => {
      const q = String(p.q || 'GOOD').toUpperCase();
      const n = Number(p.val);
      points.push({
        pointId: p.pid || ('P' + String(i + 1).padStart(2, '0')),
        pointName: p.name,
        pointValue: q === 'BAD' ? null : (isFinite(n) && p.val !== '' ? n : null),
        pointStatus: status(q), unit: p.unit || '', quality: q,
        ...(reason(p) ? {qualityReason: reason(p)} : {}),
        sampleTsMs: sampleMs
      });
    });
    const data = {
      gwId: gwId, devId: d.devId, devName: d.meta.name || '', msgType: 'data',
      seq: 10241, latest: true, sendTsMs: T, sendTs: iso(T), points: points
    };
    const topic = String(o.topic || '').trim() || ('/gateway/' + gwId + '/data');
    return {data: data, topic: topic};
  }

  /* 报警事件报文：取当前启用的第一条报警规则，字段与 fwAlarmPayload 一致 */
  function alarmPayload(t){
    const o = t.opts.MQTT || {};
    const gwId = String(o.clientId || '').trim() || 'GW-DEMO-W10';
    const rules = (typeof alarmRules !== 'undefined' ? alarmRules : []).filter(r => r && r.en !== '0');
    const r = rules[0];
    if(!r) return null;
    const d = devOf(r.dev);
    const pt = d.pts.find(p => p.name === r.pt) || {};
    const hold = Number(r.hold) || 0;
    const offline = r.cond === 'offline';
    let threshold = 'offline';
    if(r.cond === 'gt') threshold = '> ' + r.hi + (pt.unit || '');
    else if(r.cond === 'lt') threshold = '< ' + r.lo + (pt.unit || '');
    else if(r.cond === 'out') threshold = '[' + r.lo + ', ' + r.hi + ']' + (pt.unit || '');
    else if(r.cond === 'change') threshold = '> ' + r.hi + ' %/min';
    const data = {
      gwId: gwId, devId: d.devId, devName: d.meta.name || '', msgType: 'alarm',
      seq: 10287, event: 'raise', ruleId: r.id || '', ruleName: r.name || '', level: r.level || 'warn',
      pid: offline ? 'P00' : (pt.pid || 'P01'), pointName: offline ? '设备状态' : (r.pt || ''),
      value: offline ? null : Number(r.cond === 'lt' ? r.lo : r.hi), unit: pt.unit || '',
      threshold: threshold, hold: hold, firstAtMs: T - Math.max(hold, 60) * 1000,
      atMs: T, hits: 3
    };
    const custom = String(o.alarmTopic || '').trim();
    const topic = custom ? custom.replace(/\{gwId\}/g, gwId) : ('/gateway/' + gwId + '/alarm');
    return {data: data, topic: topic};
  }

  /* Webhook：同一份 JSON 包成 HTTP 请求行 + 头 + 体；协议由连接加密显式决定（不再按端口猜） */
  function hookRequest(t, payload, alarm){
    const o = t.opts.Webhook || {};
    const scheme = String(o.tls || '').indexOf('HTTPS') === 0 ? 'https' : 'http';
    const url = scheme + '://' + t.host + ':' + t.port + (alarm && o.alarmPath ? o.alarmPath : (o.path || '/api/energy'));
    const method = String(o.method || 'POST').toUpperCase();
    const lines = [method + ' ' + url + ' HTTP/1.1', 'Host: ' + t.host + ':' + t.port,
      'Content-Type: ' + String(o.ct || 'application/json')];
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
        pt: d.data.points.length > 1 ? d.data.points[1].pointName : '',
        msg: 'MQTT PUBLISH · QoS ' + esc(mqttT.opts.MQTT.qos || '1') + ' · 数据点上送（' + d.data.points.length + ' 点）',
        frame: 'PUBLISH ' + d.topic + '  ' + JSON.stringify(d.data), cats: ['forward']
      });
      const a = alarmPayload(mqttT);
      if(a){
        out.push({
          t: clock(T + 136), lv: 'warn', dir: 'tx', src: 'gw', target: tgt,
          dev: '', pt: a.data.pointName,
          msg: 'MQTT PUBLISH · 报警事件上送（raise · ' + esc(a.data.level) + '）',
          frame: 'PUBLISH ' + a.topic + '  ' + JSON.stringify(a.data), cats: ['forward']
        });
        out.push({
          t: clock(T + 2990), lv: 'info', dir: 'tx', src: 'gw', target: tgt,
          dev: '', pt: a.data.pointName,
          msg: 'MQTT PUBLISH · 报警事件上送（clear · 已恢复）',
          frame: 'PUBLISH ' + a.topic + '  ' + JSON.stringify(Object.assign({}, a.data, {event:'clear', seq:a.data.seq+1})),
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
        pt: d.data.points.length > 1 ? d.data.points[1].pointName : '',
        msg: 'Webhook ' + esc(hookT.opts.Webhook.method || 'POST') + ' · 数据点上送（' + d.data.points.length + ' 点）',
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

  /* 配置指纹：目标名 / 协议 / 地址 / Topic / 报警主题 / 回调路径 / 客户端 ID 任一变化都重建 */
  function sig(){
    return fwTargets.map(t => {
      const o = (t.opts && (t.proto === 'Webhook' ? t.opts.Webhook : t.opts.MQTT)) || {};
      const s = t.send || {};
      return [t.name, t.on, t.proto, t.host, t.port,
        o.topic || '', o.alarmTopic || '', o.path || '', o.alarmPath || '', o.clientId || '',
        o.method || '', o.qos || '', o.tls || '', o.okCode || '', o.okBody || '', o.okRetry || '',
        s.ptChange || '否', s.ptTrig || '周期聚合', s.ptCycle || '5', s.ptFallback || ''].join('~');
    }).join('||');
  }
  let lastSig = '';
  function sync(force){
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
  /* 首屏：20-log-rest.js 先于本文件渲染过一次，这里补一次让「日志」页签也带上北向事件 */
  if(typeof window.renderLog === 'function'){
    const tab = $('.log-tab.on');
    if(tab) window.renderLog(tab.dataset.log);
  }
})();
