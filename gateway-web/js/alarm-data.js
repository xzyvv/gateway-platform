/* ---------- 系统配置：硬件资源分组 ---------- */
/* 设备/测点按自有键安全读取：配置导入或异常规则里的 dev 可能是 constructor / toString 等原型键，
   直接 devicePoints[dev] 会拿到继承函数并在 .some / .forEach 上抛错，拖垮整页渲染 */
function alarmDeviceMeta(dev){
  return Object.prototype.hasOwnProperty.call(deviceMeta, dev)
    && deviceMeta[dev] && typeof deviceMeta[dev] === 'object' && !Array.isArray(deviceMeta[dev])
    ? deviceMeta[dev] : null;
}
function alarmDevicePoints(dev){
  return Object.prototype.hasOwnProperty.call(devicePoints, dev) && Array.isArray(devicePoints[dev])
    ? devicePoints[dev] : [];
}
/* 原型无后端，这里是模拟读数；内存/存储占用率一律由「总量 + 已用量」推导，保证各项数字互相对得上 */
const hwStampNow = () => {
  const d = new Date(), p2 = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds());
};
const hwState = {
  memTotalMB: 2048, memUsedMB: 1183,
  cpuCores: 4, cpuFreqGHz: 1.8, cpuPct: 23, cpuTempC: 46,
  diskTotalMB: 65536, diskUsedMB: 12740,
  /* 采样时间取真实系统时钟；写死固定日期会和页面其它时间对不上 */
  sampleAt: hwStampNow()
};
function hwSnapshot(){
  const s = hwState;
  return {
    memTotal: s.memTotalMB,
    memUsed: s.memUsedMB,
    memFree: s.memTotalMB - s.memUsedMB,
    memPct: s.memUsedMB / s.memTotalMB * 100,
    cpuPct: s.cpuPct, cpuCores: s.cpuCores, cpuFreqGHz: s.cpuFreqGHz, cpuTempC: s.cpuTempC,
    diskTotal: s.diskTotalMB,
    diskUsed: s.diskUsedMB,
    diskFree: s.diskTotalMB - s.diskUsedMB,
    diskPct: s.diskUsedMB / s.diskTotalMB * 100
  };
}
/* 刷新读数：模拟一次新的采样（数值小幅波动，占用率随之重算，三项数字始终自洽） */
function hwSample(){
  const s = hwState;
  const j = (v, r) => Math.round((v + (Math.random() * 2 - 1) * r) * 10) / 10;
  s.memUsedMB = Math.max(240, Math.min(s.memTotalMB - 120, j(s.memUsedMB, 26)));
  s.cpuPct = Math.max(3, Math.min(97, Math.round(s.cpuPct + (Math.random() * 8 - 4))));
  s.cpuTempC = Math.max(28, Math.min(78, Math.round(s.cpuTempC + (Math.random() * 6 - 3))));
  s.diskUsedMB = Math.max(10240, Math.min(s.diskTotalMB - 512, j(s.diskUsedMB, 180)));
  s.sampleAt = hwStampNow();
}
function hwBodyHtml(){
  const v = hwSnapshot(), s = hwState;
  const gb = mb => (mb / 1024).toFixed(1);
  const meterCls = p => p >= 85 ? "crit" : (p >= 70 ? "warn" : "");
  /* 拆成两块：内存 + 处理器进主卡，系统分区与刷新读数进下卡（系统配置页右栏是上下两张卡） */
  const main = `
      <div class="fp-form">
        <div class="fp-fsec">内存占用<span class="tag">采样 ${escHtml(s.sampleAt)}</span></div>
        <div class="fp-frow">
          <div class="fld"><label>内存占有率</label><input value="${v.memPct.toFixed(1)} %" readonly /></div>
          <div class="fld"><label>已使用内存</label><input value="${v.memUsed} MB" readonly /></div>
          <div class="fld"><label>有效内存</label><input value="${v.memFree} MB" readonly /></div>
          <div class="fld"><label>内存总量</label><input value="${v.memTotal} MB" readonly /></div>
        </div>
        <div class="fp-meter"><i class="${meterCls(v.memPct)}" data-w="${Math.min(100, v.memPct).toFixed(1)}%"></i></div>
        <div class="fp-sep"></div>
        <div class="fp-fsec">处理器</div>
        <div class="fp-frow">
          <div class="fld"><label>CPU 占用率</label><input value="${v.cpuPct} %" readonly /></div>
          <div class="fld"><label>CPU 温度</label><input value="${v.cpuTempC} °C" readonly /></div>
          <div class="fld"><label>核心数</label><input value="${v.cpuCores} 核" readonly /></div>
          <div class="fld"><label>主频</label><input value="${v.cpuFreqGHz.toFixed(1)} GHz" readonly /></div>
        </div>
        <div class="fp-meter"><i class="${meterCls(v.cpuPct)}" data-w="${v.cpuPct}%"></i></div>
        <div class="fp-sep"></div>
        <div class="fp-hint">占用率 ≥ 70% 标黄、≥ 85% 标红；内存占有率 = 已使用内存 ÷ 内存总量，有效内存 = 内存总量 − 已使用内存。</div>
      </div>`;
  const aux = `
      <div class="fp-form">
        <div class="fp-fsec">系统分区</div>
        <div class="fp-frow">
          <div class="fld"><label>存储占用率</label><input value="${v.diskPct.toFixed(1)} %" readonly /></div>
          <div class="fld"><label>已用空间</label><input value="${gb(v.diskUsed)} GB" readonly /></div>
          <div class="fld"><label>剩余空间</label><input value="${gb(v.diskFree)} GB" readonly /></div>
          <div class="fld"><label>分区容量</label><input value="${gb(v.diskTotal)} GB" readonly /></div>
        </div>
        <div class="fp-meter"><i class="${meterCls(v.diskPct)}" data-w="${Math.min(100, v.diskPct).toFixed(1)}%"></i></div>
        <div class="fp-sep"></div>
        <div class="gw-flex-8">
          <button class="btn-light" id="sysHwRefresh" title="重新采样一次硬件参数"><svg class="icon"><use href="#i-activity"/></svg>刷新读数</button>
        </div>
        <div class="fp-hint">本组为原型模拟读数（无后端），刷新只做一次小幅波动的重新采样；占用率 ≥ 70% 标黄、≥ 85% 标红。</div>
      </div>`;
  return {main: main, aux: aux};
}

/* ---------- 报警规则（系统配置之外独立的功能页数据模型） ---------- */
/* 规则对象：{id, name, level, dev, pt, cond, hi, lo, hold, action, en}
   dev 指向 deviceMeta 的 key，pt 指向该设备 devicePoints 里的测点名 —— 显示名只从模型取。 */
const ALARM_CONDS = {gt:'大于上限', lt:'小于下限', out:'超出区间', change:'变化率超限', offline:'设备离线'};
const ALARM_LEVELS = {error:'错误', warn:'警告', info:'提示'};
/* 动作只描述「本地怎么处理」：记日志 / 界面告警。
   是否上送不在这里判定 —— 统一由北向配置里的「报警事件」上送规则决定（唯一判定点见
   forward.js 的 fwAlarmRoute），避免「规则说上送、北向没配」「北向配了、规则说不上送」两套开关打架。
   旧的 log+forward / all 是历史配置，读取时按下面的映射退化成不含上送的等价动作。 */
const ALARM_ACTIONS = {log:'记录日志', 'log+ui':'记录日志 + 界面告警'};
const ALARM_ACTION_LEGACY = {'log+forward':'log', all:'log+ui'};
/* 动作归一：合法值原样返回，历史值映射到新枚举，未知值兜底为「记录日志」 */
function normAlarmAction(a){
  if(ALARM_ACTIONS[a]) return a;
  return ALARM_ACTION_LEGACY[a] || 'log';
}
const ALARM_DEFAULT = {level:'warn', cond:'gt', hi:'45', lo:'-10', hold:'3', action:'log+ui', en:'1'};
/* 预置规则：恢复默认的来源（改这里即改默认规则） */
const ALARM_PRESET = [
  {id:'ar1', name:'出口温度高限', level:'error', dev:'sim',   pt:'出口温度', cond:'gt',     hi:'45',  lo:'-10', hold:'3', action:'log+ui',     en:'1'},
  {id:'ar2', name:'变频器频率下限', level:'warn', dev:'sim',   pt:'频率给定', cond:'lt',     hi:'120', lo:'20',  hold:'5', action:'log',        en:'1'},
  {id:'ar3', name:'电能表电压越限', level:'warn', dev:'meter', pt:'A 相电压', cond:'out',    hi:'242', lo:'198', hold:'2', action:'log+ui',     en:'1'},
  {id:'ar4', name:'累计流量突变',   level:'info', dev:'sim',   pt:'累计流量', cond:'change', hi:'50',  lo:'0',   hold:'0', action:'log',        en:'0'}
];
/* 批量新建里的「常用条件」轻量模板：只预填条件区（类型 / 级别 / 上下限 / 持续时间 / 动作），
   不碰规则名称前缀与匹配范围（测点关键字、设备）；阈值只是建议值，仍需人工确认。
   设备离线是设备级规则，hi/lo/hold 为 null 表示沿用原值不覆盖 */
const ALARM_BATCH_PRESETS = {
  vlimit:  {cond:'out',     level:'warn',  hi:'242', lo:'198', hold:'2', action:'log+ui'},
  tmphigh: {cond:'gt',      level:'error', hi:'45',  lo:'-10', hold:'3', action:'log+ui'},
  overload:{cond:'gt',      level:'error', hi:'80',  lo:'0',   hold:'5', action:'log+ui'},
  rate:    {cond:'change',  level:'warn',  hi:'50',  lo:'0',   hold:'0', action:'log+ui'},
  offline: {cond:'offline', level:'error', hi:null,  lo:null,  hold:null, action:'log+ui'}
};
/* 运行期规则表：可增删改，恢复默认时回填 ALARM_PRESET */
let alarmRules = ALARM_PRESET.map(r => ({...r}));
/* 规则描述：供列表与详情页显示，全部取自模型，不写死文案 */
function alarmRuleText(r){
  const dev = Object.prototype.hasOwnProperty.call(deviceMeta, r.dev) ? deviceMeta[r.dev] : null;
  const devName = dev ? dev.name : ((r.dev || '—') + '（已删除）');
  /* 设备离线是设备级规则，不绑定测点 */
  if(r.cond === 'offline') return `${devName} · 设备离线`;
  const pt = pointIndexFor(r.dev).get(r.pt);
  const ptName = pt ? pt.name : (r.pt ? r.pt + '（已删除）' : '—');
  let cond = ALARM_CONDS[r.cond] || r.cond;
  if(r.cond === 'gt') cond += ' ' + r.hi + ' ' + (pt ? pt.unit : '');
  else if(r.cond === 'lt') cond += ' ' + r.lo + ' ' + (pt ? pt.unit : '');
  else if(r.cond === 'out') cond += ' [' + r.lo + ', ' + r.hi + '] ' + (pt ? pt.unit : '');
  else if(r.cond === 'change') cond += ' ' + r.hi + ' %/min';
  return `${devName} › ${ptName} · ${cond}`;
}
/* ---------- 报警规则的级联处理（引用完整性） ---------- */
/* 报警规则用 dev（设备 key）+ pt（测点名）引用工作台对象。来源对象被删除时，
   引用它的规则必须一并处理，否则会出现两种坏结果：
     ① 孤儿规则：规则留在列表里，但监控设备 / 测点已不存在，副标题退化成裸 key；
     ② 静默改指：打开规则时测点下拉会落到列表里的第一个测点，一保存，
        规则就被悄悄改成监控另一个测点（已实测复现）。
   因此：删除设备 / 测点时直接移除引用它们的规则，并在 toast 里说明移除了几条；
   测点改名时规则跟随改名（改名不等于换对象，不该让规则失效）。 */
function dropAlarmRulesOfDev(devId){
  const before = alarmRules.length;
  alarmRules = alarmRules.filter(r => r.dev !== devId);
  return before - alarmRules.length;
}
function dropAlarmRulesOfPoint(devId, ptName){
  const before = alarmRules.length;
  /* 设备离线规则只引用设备，删测点不影响它 */
  alarmRules = alarmRules.filter(r => !(r.dev === devId && r.cond !== 'offline' && r.pt === ptName));
  return before - alarmRules.length;
}
function renameAlarmRulesPoint(devId, oldName, newName){
  let n = 0;
  alarmRules.forEach(r => { if(r.dev === devId && r.pt === oldName){ r.pt = newName; n++; } });
  return n;
}
/* 规则当前是否仍然有效：设备在、且测点仍属于该设备 */
function alarmRuleAlive(r){
  if(!r || !alarmDeviceMeta(r.dev)) return false;
  if(r.cond === 'offline') return true;
  return alarmDevicePoints(r.dev).some(p => p && p.name === r.pt);
}

/* 联动提示：删除操作顺带移除了多少条报警规则 */
function alarmDropNote(n){
  return n > 0 ? `（同时移除 ${n} 条关联报警规则）` : '';
}

/* 设备测点表被整体替换（CSV 导入）后，剔除指向已不存在测点的规则 */
function dropAlarmRulesOfMissingPoints(devId){
  const before = alarmRules.length;
  const pts = alarmDevicePoints(devId);
  alarmRules = alarmRules.filter(r => !(r && r.dev === devId && r.cond !== 'offline'
    && !pts.some(p => p && p.name === r.pt)));
  return before - alarmRules.length;
}
/* ---------- 报警判据：概览与历史页共用的唯一口径 ----------
   判据放在数据层（比两个页面都早加载），杜绝「概览触发列表」与「历史页越限标记」
   各写一套导致同一规则结论不一致（此前历史页漏判 change / offline）。
   三类判据：
     gt / lt / out —— 单点阈值；
     change        —— 相邻两点变化率，按 step 分钟折算成 %/min；
     offline       —— 设备离线状态（用最后一个采样点表示「当前离线」）。 */
function alarmHitOf(r, v){
  if(v === null || v === undefined || v === '') return false;
  const n = Number(v);
  if(!isFinite(n)) return false;
  const hi = parseFloat(r.hi), lo = parseFloat(r.lo);
  if(r.cond === 'gt')  return isFinite(hi) && n > hi;
  if(r.cond === 'lt')  return isFinite(lo) && n < lo;
  if(r.cond === 'out') return (isFinite(hi) && n > hi) || (isFinite(lo) && n < lo);
  return false;
}
function alarmChangeHit(r, prev, cur, step){
  if(prev === null || prev === undefined || prev === '' || cur === null || cur === undefined || cur === '') return false;
  const p = Number(prev), c = Number(cur);
  if(!isFinite(p) || Math.abs(p) < 1e-9 || !isFinite(c)) return false;
  const thr = parseFloat(r.hi);
  return isFinite(thr) && (Math.abs(c - p) / Math.abs(p) * 100 / step) > thr;
}
/* 一条规则在采样序列上的命中点索引：概览统计 hits、历史页标越限，都调用它。
   与后端一致：只有 Good（以及历史聚合桶）且数值有限的样本参与阈值/变化率判定，
   BAD/UNCERTAIN 行即使保留了旧数值也不能算作越限。 */
function alarmHitIndexes(r, rows, step){
  const idx = [];
  const usable = row => {
    if(!row) return false;
    const q = String(row.q || 'GOOD').toUpperCase();
    if(q !== 'GOOD' && q !== 'AGGREGATED') return false;
    if(row.v === null || row.v === undefined || row.v === '') return false;
    return isFinite(Number(row.v));
  };
  if(r.cond === 'offline'){
    if(deviceMeta[r.dev] && deviceMeta[r.dev].offline === true && rows.length) idx.push(rows.length - 1);
    return idx;
  }
  if(r.cond === 'change'){
    for(let i = 1; i < rows.length; i++){
      if(!usable(rows[i-1]) || !usable(rows[i])) continue;
      if(alarmChangeHit(r, rows[i-1].v, rows[i].v, step)) idx.push(i);
    }
    return idx;
  }
  rows.forEach((row, i) => { if(usable(row) && alarmHitOf(r, row.v)) idx.push(i); });
  return idx;
}
