/* live 适配桥：后端日志解析 / 审计翻译 / 降噪（拆分自 live-bridge.js） */
(function(){
  'use strict';
  if(typeof GwApi === 'undefined') return;
  const { asText } = window.__GwLiveMap;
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
  window.__GwLiveLogs = { pad2, logClock, mapLogLevel, logFriendlyTarget, readableAuditLog, isNoisyInternalLog, translateSystemLog, parseLogLine };
})();