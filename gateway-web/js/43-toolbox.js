/* ---------- 工具箱 ---------- */
/* hint 是面板头的说明：卡片上已有名称 + 一句简介，面板头不再原样重复，
   改成「这个工具能干什么」的操作提示 */
const tbTools = [
  {id:'serial', name:'串口调试助手', desc:'HEX 帧收发、CRC 追加与本地模拟应答', badge:'原型模拟', hint:'填 HEX 帧后本地模拟发送；「追加 CRC」按低字节序补 Modbus CRC16', icon:'i-terminal'},
  {id:'parse',  name:'报文解析',     desc:'Modbus / DL-T 645 帧结构逐字段拆解', hint:'粘贴整帧字节，切换协议会带出对应样例，解析结果标注校验是否通过', icon:'i-activity'},
  {id:'scan',   name:'端口扫描',     desc:'按南向配置已配置通道列出串口与网口占用', badge:'配置读取', hint:'占用情况来自「南向配置」已建通道；原型不探测硬件', icon:'i-search'},
  {id:'calc',   name:'寄存器计算',   desc:'起始地址 + 数量 → 地址表与请求帧 CRC16', hint:'输入 HEX 起始地址与数量，生成 4xxxx 地址表与完整请求帧 CRC', icon:'i-grid'},
  {id:'time',   name:'时间戳转换',   desc:'Unix / ISO 8601 / 本地时间互转', hint:'改任一侧后点「转换」即可双向换算，另一侧自动回填', icon:'i-settings'},
  {id:'regmap', name:'点表导出',     desc:'按设备导出测点表 CSV（无点位设备不可导出）', hint:'按设备导出测点 CSV，无点位的设备会标「无点位」', icon:'i-download'}
];
/* P2-C：live 模式追加「后端调试」工具卡（全部走 /api/protocol-tools/* 与 /api/protocols*）；mock 模式不展示 */
const TB_LIVE_TOOLS = [
  {id:'pktsend',   name:'报文发送',        desc:'向目标总线真实下发 HEX 帧，支持预置帧、协议诊断与字段字典', badge:'后端真实', hint:'真实占用总线发送：先暂停总线采集再下发；支持预置帧、超时设置、协议诊断与点位字段字典', icon:'i-upload', live:true},
  {id:'autodetect',name:'参数自动识别',    desc:'对指定设备发只读探测帧，逐项确认链路/从站/功能码/耗时/字节序', badge:'后端真实', hint:'按当前总线配置发只读 FC03/FC04 探测帧；start → 轮询进度，可中止', icon:'i-activity', live:true},
  {id:'slavescan', name:'从站扫描',        desc:'在总线上逐地址探测 Modbus 从站是否应答', badge:'后端真实', hint:'逐地址发 FC03 探测帧；会独占总线，扫描期间不可采集，前后请暂停/恢复总线', icon:'i-search', live:true},
  {id:'regscan',   name:'寄存器扫描',      desc:'向指定从站逐地址读寄存器，列出有应答地址并生成点位建议', badge:'后端真实', hint:'start → 轮询进度：逐地址探测 holding/input/coils/discrete，可生成点位建议', icon:'i-grid', live:true},
  {id:'capture',   name:'抓包与回放',      desc:'查看实时帧快照，并用录制会话对目标总线做真实回放比对', badge:'后端真实', hint:'抓包来自真实总线帧快照；回放逐帧重发请求并与录制响应比对（需先暂停总线采集）', icon:'i-file', live:true},
  {id:'sim',       name:'从站模拟器',      desc:'启动 Modbus TCP 从站模拟器，在线改寄存器值供外部主站读取', badge:'后端真实', hint:'仅 Modbus TCP（MBAP），默认只监听 127.0.0.1；寄存器为内存态，进程重启恢复默认', icon:'i-device', live:true},
  {id:'iec104',    name:'IEC104 IOA 读取', desc:'未建点位也可按 IOA 直接总召唤读取从站实时值', badge:'后端真实', hint:'POST /api/protocol-tools/iec104/ioa-read：给总线 + IOA 列表返回命中值与全站快照', icon:'i-activity', live:true}
];
if(typeof GwApi !== 'undefined' && GwApi.mode === 'live') tbTools.push(...TB_LIVE_TOOLS);
const TB_TOOL_KEY = 'gw.toolboxTool';
function tbReadLast(){
  try{
    const id = localStorage.getItem(TB_TOOL_KEY) || '';
    return tbTools.some(t => t.id === id) ? id : '';
  }catch(e){ return ''; }
}
let tbCur = tbReadLast() || tbTools[0].id;
let tbCollapsed = false;
/* 工具卡片只建一次：每次点卡片都重建 6 个按钮 + 重绑 6 个 click，
   除了多余开销，还会把卡片的 hover / 焦点状态打掉 */
function tbRenderNav(){
  const host = $('#tbTools');
  if(!host) return;
  if(host.dataset.built !== '1'){
    host.innerHTML = tbTools.map(t => `
      <button class="fp-tool" data-tool="${t.id}" aria-pressed="false">
        <span class="tl-ico"><svg class="icon"><use href="#${t.icon}"/></svg></span>
        ${t.badge ? `<span class="tl-badge">${escHtml(t.badge)}</span>` : ''}
        <span class="tl-name">${t.name}</span>
        <span class="tl-desc">${t.desc}</span>
      </button>`).join('');
    host.addEventListener('click', e => {
      const b = e.target.closest('[data-tool]');
      if(!b) return;
      tbCapture();                      /* 先存旧工具的输入与结果，再切 */
      tbCur = b.dataset.tool;
      tbCollapsed = false;
      try{ localStorage.setItem(TB_TOOL_KEY, tbCur); }catch(e){}
      renderToolbox();
      const panel = $('#tbPanel');
      if(panel){
        const r = panel.getBoundingClientRect();
        if(r.top > innerHeight - 100) panel.scrollIntoView({block:'nearest'});
        if(!e.detail) panel.focus({preventScroll:true});   /* 键盘触发时把焦点送进工具面板 */
      }
    });
    host.dataset.built = '1';
  }
  $$('#tbTools [data-tool]').forEach(b => {
    const on = b.dataset.tool === tbCur;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}
function renderToolbox(){
  tbRenderNav();
  let t = tbTools.find(x => x.id === tbCur);
  if(!t){ tbCur = tbTools[0].id; t = tbTools[0]; }
  const panel = $('#tbPanel');
  if(panel) panel.classList.toggle('collapsed', tbCollapsed);
  if(!t){
    $('#tbIcon use').setAttribute('href', '#i-terminal');
    $('#tbTitle').textContent = '选择一个工具';
    $('#tbHint').textContent = '—';
    $('#tbCollapse').style.display = 'none';
    if(panel) panel.hidden = true;
    $('#tbBody').innerHTML = '<div class="fp-empty">点击上方任一工具卡片，打开对应的工具面板</div>';
    return;
  }
  if(panel) panel.hidden = false;
  const collapseBtn = $('#tbCollapse');
  collapseBtn.style.display = '';
  collapseBtn.textContent = tbCollapsed ? '展开' : '收起';
  collapseBtn.title = tbCollapsed ? '展开工具面板' : '收起工具面板，仅保留标题栏';
  collapseBtn.setAttribute('aria-expanded', tbCollapsed ? 'false' : 'true');
  $('#tbIcon use').setAttribute('href', '#' + t.icon);
  $('#tbTitle').textContent = t.name;
  $('#tbHint').textContent = t.hint || t.desc;
  const bodies = {
    serial: `
      <div class="fp-io">
        <div class="fld"><label>发送内容（HEX，空格分隔）</label><textarea id="sTx" spellcheck="false">03 00 00 00 0D</textarea></div>
        <div class="fld"><label id="sRxLab">接收区</label><textarea id="sRx" spellcheck="false" readonly></textarea></div>
      </div>
      <div class="fp-frow" style="margin-top:11px">
        <div class="fld"><label>串口</label><select id="sPort"></select></div>
        <div class="fld"><label>校验</label><select id="sCrc"><option value="crc">CRC16 (Modbus)</option><option value="none">无</option></select></div>
      </div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button class="btn-light pri" id="sSend"><svg class="icon"><use href="#i-upload"/></svg>发送</button>
        <button class="btn-light" id="sCr"><svg class="icon"><use href="#i-copy"/></svg>追加 CRC</button>
        <button class="btn-light" id="sCopy"><svg class="icon"><use href="#i-copy"/></svg>复制接收</button>
        <button class="btn-light" id="sClear"><svg class="icon"><use href="#i-trash"/></svg>清空</button>
      </div>
      <div class="fp-out" id="sOut" aria-live="polite">等待发送…</div>`,
    parse: `
      <div class="fp-io">
        <div class="fld"><label>原始报文</label><textarea id="pTx" spellcheck="false">FE FE FE FE 68 10 00 43 02 52 1E 68 11 04 33 34 33 33 E2 16</textarea></div>
        <div class="fld"><label>协议</label><select id="pProto"><option>DL/T 645-2007</option><option>CJ/T 188-2018</option><option>Modbus RTU</option><option>Modbus ASCII</option><option>Modbus TCP</option></select></div>
      </div>
      <div style="display:flex;gap:8px;margin-top:11px">
        <button class="btn-light pri" id="pGo"><svg class="icon"><use href="#i-activity"/></svg>解析</button>
        <button class="btn-light" id="pCopy"><svg class="icon"><use href="#i-copy"/></svg>复制结果</button>
      </div>
      <div class="fp-out" id="pOut" aria-live="polite">点击「解析」查看逐字段拆解结果</div>`,
    scan: scanTableHtml(),
    calc: `
      <div class="fp-frow">
        <div class="fld"><label>起始寄存器地址 (HEX)</label><input id="cAddr" value="0000" /></div>
        <div class="fld"><label>寄存器数量</label><input id="cCnt" value="10" /></div>
      </div>
      <div style="display:flex;gap:8px;margin-top:11px">
        <button class="btn-light pri" id="cGo"><svg class="icon"><use href="#i-grid"/></svg>计算</button>
        <button class="btn-light" id="cCopy"><svg class="icon"><use href="#i-copy"/></svg>复制结果</button>
      </div>
      <div class="fp-out" id="cOut" aria-live="polite">点击「计算」生成地址表与请求帧 CRC</div>`,
    time: `
      <div class="fp-frow">
        <div class="fld"><label>时间戳（Unix 秒）</label><input id="tUnix" value="1796887200" /></div>
        <div class="fld"><label>本地时间</label><input id="tLocal" value="2026-12-10 15:20:00" /></div>
      </div>
      <div style="display:flex;gap:8px;margin-top:11px">
        <button class="btn-light pri" id="tGo"><svg class="icon"><use href="#i-settings"/></svg>转换</button>
        <button class="btn-light" id="tCopy"><svg class="icon"><use href="#i-copy"/></svg>复制结果</button>
      </div>
      <div class="fp-out" id="tOut" aria-live="polite">点击「转换」查看两种时间格式的对应关系</div>`,
    regmap: `
      <div class="tb-bar">
        <input id="tbRegSearch" type="search" placeholder="查找设备 / 协议 / 测点" aria-label="查找设备、协议或测点" autocomplete="off">
        <span class="hint" id="tbRegCount">—</span>
      </div>
      <div class="fp-tbl-scroll">
        <table class="fp-table">
          <thead><tr><th>设备</th><th>协议</th><th>测点数</th><th>导出</th></tr></thead>
          <tbody id="tbRegRows"></tbody>
        </table>
      </div>`
  };
  if(t.live) bodies[t.id] = tbLiveBody(t.id);
  $('#tbBody').innerHTML = bodies[t.id] || '';
  if(t.id === 'serial'){
    /* 串口选项与端口扫描同源：读工作台已配置的串口通道，避免写死 COM1~3 这种假选项 */
    const ports = Object.keys(channelConfigs).filter(k => channelConfigs[k].mode !== 'network').map(k => {
      const c = channelConfigs[k];
      const p = (c.serial && c.serial.port) || k;
      const b = (c.serial && c.serial.baud) || 9600;
      return `<option value="${escHtml(k)}">${escHtml(p)} · ${escHtml(String(b))}</option>`;
    });
    $('#sPort').innerHTML = ports.join('') || '<option value="">（南向配置未配置串口通道）</option>';
  }
  /* 回填上一次的输入与输出：切工具、切页回来都不再丢解析结果 / 接收区 / 换算结果 */
  tbRestore();
  if(t.id === 'serial') bindSerialTool();
  if(t.id === 'parse')  bindParseTool();
  if(t.id === 'calc')   bindCalcTool();
  if(t.id === 'time')   bindTimeTool();
  if(t.id === 'scan'){
    const go = $('#tbOpenWorkbench');
    if(go) go.addEventListener('click', () => switchPage('workbench'));
  }
  if(t.id === 'regmap'){
    const search = $('#tbRegSearch');
    if(search){
      let tbRegSearchTimer = 0;
      search.addEventListener('input', () => {
        clearTimeout(tbRegSearchTimer);
        tbRegSearchTimer = setTimeout(() => {
          tbRegSearchTimer = 0;
          tbRenderRegRows();
        }, 120);
      });
    }
    tbRenderRegRows();
  }
  if(t.live) tbBindLive(t.id);
}
/* 点表导出：按设备名 / 协议 / 测点名即时过滤；导出仍复用工作台真实 CSV 生成逻辑 */
function tbRenderRegRows(){
  const rows = $('#tbRegRows'); if(!rows) return;
  const input = $('#tbRegSearch');
  const q = String(input && input.value || '').trim().toLowerCase();
  const all = Object.keys(deviceMeta);
  const matched = all.filter(d => {
    if(!q) return true;
    const m = deviceMeta[d] || {};
    const hay = [m.name, m.protoName || m.drv, ...((devicePoints[d] || []).map(p => p.name))].join(' ').toLowerCase();
    return hay.indexOf(q) >= 0;
  });
  rows.innerHTML = matched.map(d => {
    const m = deviceMeta[d];
    const n = (devicePoints[d] || []).length;
    const btn = n
      ? `<button class="btn-light" data-export-dev="${escHtml(d)}"><svg class="icon"><use href="#i-download"/></svg>导出</button>`
      : '<span class="tag">无点位</span>';
    return `<tr><td>${escHtml(m.name)}</td><td>${escHtml(m.protoName || m.drv)}</td><td class="num">${n}</td>
      <td>${btn}</td></tr>`;
  }).join('') || `<tr><td colspan="4" class="fp-empty">${all.length ? '没有匹配的设备' : '当前没有设备'}</td></tr>`;
  const cnt = $('#tbRegCount');
  if(cnt) cnt.textContent = `显示 ${matched.length} / ${all.length} 台`;
  $$('#tbRegRows [data-export-dev]').forEach(b =>
    b.addEventListener('click', () => exportPointsCsv(b.dataset.exportDev)));
}
/* 工具状态：每次切工具 / 切页都会重建 #tbBody，不保存的话解析结果、接收区、
   时间换算结果全都没了（实测切一次页从 175 字掉回 15 字占位文案）。
   做法：把每个工具当前的输入值与输出区 HTML 存进 tbState，重建后回填。
   采集时机用 #tbBody 上的事件委托（冒泡顺序保证先跑工具自己的处理器，再采集），
   这样不用在每个工具里手动调一次保存。 */
let tbState = {};
/* 当前时间 HH:MM:SS：串口状态区只显示「什么时候发了什么」 */
const tbNow = () => {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
};
function tbCapture(){
  if(!tbCur) return;
  const body = $('#tbBody');
  if(!body) return;
  const st = {f:{}, o:{}};
  $$('#tbBody input,#tbBody textarea,#tbBody select').forEach(el => {
    if(el.id) st.f[el.id] = el.value;
  });
  $$('#tbBody .fp-out').forEach(el => {
    if(el.id) st.o[el.id] = el.innerHTML;
  });
  tbState[tbCur] = st;
}
function tbRestore(){
  const st = tbState[tbCur];
  if(!st) return;
  /* 输入框先回填，下拉最后回填 —— 串口选项是渲染后才填进去的，顺序反了会选不上 */
  Object.keys(st.f).forEach(id => {
    const el = document.getElementById(id);
    if(el && el.tagName !== 'SELECT') el.value = st.f[id];
  });
  Object.keys(st.f).forEach(id => {
    const el = document.getElementById(id);
    if(el && el.tagName === 'SELECT') el.value = st.f[id];
  });
  Object.keys(st.o).forEach(id => {
    const el = document.getElementById(id);
    if(el) el.innerHTML = st.o[id];
  });
}
if($('#tbBody')){
  ['input', 'change', 'click'].forEach(ev =>
    $('#tbBody').addEventListener(ev, () => tbCapture()));
}
/* 端口扫描：占用情况读自「工作台」已配置通道，不再写死一张与模型脱节的表。
   原型不探测硬件，因此未列出的端口不做「空闲 / 不可用」判断。 */
function scanTableHtml(){
  const rows = Object.keys(channelConfigs).map(cid => {
    const c = channelConfigs[cid], net = c.mode === 'network';
    const addr = net ? c.network.ip + ':' + c.network.port : c.serial.port;
    return `<tr><td class="num">${escHtml(addr)}</td><td>${net ? '网口' : '串口'}</td>`
      + '<td><span class="tag w">占用</span></td>'
      + `<td>通道 ${escHtml(c.name || cid)} · ${escHtml(c.proto || '')}</td></tr>`;
  }).join('');
  return `<div class="tb-bar">
        <span class="hint">占用情况读自「南向配置」已配置通道；原型不探测硬件，未列出的端口不做判断。</span>
        <button class="btn-light" id="tbOpenWorkbench" type="button"><svg class="icon"><use href="#i-topo"/></svg>去南向配置</button>
      </div>
      <div class="fp-tbl-scroll"><table class="fp-table">
        <thead><tr><th>端口 / 地址</th><th>类型</th><th>占用情况</th><th>说明</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4" class="fp-empty">当前没有已配置的通道</td></tr>'}</tbody>
      </table></div>`;
}
/* 串口助手：CRC16 (Modbus) 计算 */
/* CRC16/MODBUS（多项式 0xA001，右移算法）
   标准测试向量：ASCII "123456789" → 0x4B37（用于自检） */
function crc16Modbus(hex){
  const b = hex.replace(/[^0-9A-Fa-f]/g, '').match(/.{2}/g) || [];
  let crc = 0xFFFF;
  b.forEach(h => {
    crc ^= parseInt(h, 16);
    for(let i = 0; i < 8; i++){
      crc = (crc & 1) ? ((crc >> 1) ^ 0xA001) : (crc >> 1);
    }
  });
  return crc & 0xFFFF;
}
const hexBytes = s => (s.replace(/[^0-9A-Fa-f]/g, '').match(/.{2}/g) || []);
/* 发送前校验：允许空格 / 逗号分隔，但去掉分隔符后必须是偶数个十六进制字符。
   避免「0G」这类输入被静默丢弃后发出与用户预期不同的帧。 */
/* 演示应答：按请求的功能码与数量生成结构合理的模拟帧（仅用于界面演示，非真实设备返回）。
   对齐 Modbus RTU 的「地址 + 功能码 + 字节数 + 数据」，是否补 CRC 由调用方按校验设置决定。 */
function mockResponse(req){
  if(req.length < 2) return [req[0] || 0x01, 0x83, 0x02];
  const slave = req[0], fn = req[1];
  if(fn === 3 || fn === 4){
    const qty = Math.min(16, Math.max(1, ((req[4] << 8) | req[5]) || 1));
    const data = Array.from({length: qty * 2}, (_, i) => (i * 7 + 12) & 0xFF);
    return [slave, fn, qty * 2].concat(data);
  }
  if(fn === 1 || fn === 2){
    const qty = Math.min(64, Math.max(1, ((req[4] << 8) | req[5]) || 1));
    const n = Math.ceil(qty / 8);
    return [slave, fn, n].concat(Array.from({length: n}, (_, i) => (i * 3 + 5) & 0xFF));
  }
  if(fn === 5 || fn === 6 || fn === 15 || fn === 16) return req.slice(0, 6);
  return [slave, (fn & 0x7F) | 0x80, 0x02];   /* 不支持的功能码 → 异常应答 02 */
}
function hexInputError(s){
  const compact = String(s || '').replace(/[\s,]+/g, '');
  if(!compact) return '请输入十六进制字节，如 03 00 00 00 0D';
  if(!/^[0-9A-Fa-f]+$/.test(compact)) return '包含非十六进制字符，只允许 0-9 与 A-F';
  if(compact.length % 2) return '十六进制字符数量需为偶数（每字节两位）';
  return '';
}
function bindSerialTool(){
  const crcEnabled = () => $('#sCrc').value !== 'none';
  const crc = () => {
    const c = crc16Modbus($('#sTx').value);
    return c.toString(16).toUpperCase().padStart(4, '0');
  };
  /* 校验选「无」时禁用「追加 CRC」；追加过一次后同样禁用，直到内容被编辑，
     避免连点两次把 CRC 追加两遍、拼出必然校验失败的帧 */
  let crcAppended = false;
  const syncCrBtn = () => { $('#sCr').disabled = !crcEnabled() || crcAppended; };
  syncCrBtn();
  $('#sCrc').addEventListener('change', () => { crcAppended = false; syncCrBtn(); });
  $('#sTx').addEventListener('input', () => { crcAppended = false; syncCrBtn(); });
  $('#sSend').addEventListener('click', () => {
    const bad = hexInputError($('#sTx').value);
    if(bad){ toast(bad); return; }
    const bytes = hexBytes($('#sTx').value);
    const req = bytes.map(h => parseInt(h, 16));
    /* 应答按请求内容生成，并在下方明确标注是模拟：不再写死一段与发送无关的帧 */
    const resp = mockResponse(req).map(b => b.toString(16).toUpperCase().padStart(2, '0'));
    if(crcEnabled()){
      const rc = crc16Modbus(resp.join(' '));
      resp.push((rc & 0xFF).toString(16).toUpperCase().padStart(2, '0'), (rc >> 8).toString(16).toUpperCase().padStart(2, '0'));
    }
    $('#sRx').value = resp.join(' ');
    /* 字节数只标在接收区标题上，下面状态区只说「什么时候、发了什么」，
       避免同一批数据在两处各描述一遍 */
    const lab = $('#sRxLab');
    if(lab) lab.textContent = '接收区 · ' + resp.length + ' 字节（模拟应答）';
    $('#sOut').innerHTML = `${tbNow()} 发送 <span class="k">${bytes.length}</span> 字节`
      + (crcEnabled() ? `，CRC16 = <span class="k">${crc()}</span>` : '（未附加校验）')
      + ` <span class="k">· 模拟应答，非真实设备返回</span>`;
  });
  $('#sCr').addEventListener('click', () => {
    const bad = hexInputError($('#sTx').value);
    if(bad){ toast(bad); return; }
    const c = crc();
    /* Modbus CRC16 按低字节在前追加，与「发送」区的空格分隔格式保持一致 */
    const lo = c.slice(2), hi = c.slice(0, 2);
    $('#sTx').value = ($('#sTx').value.trim() + ' ' + lo + ' ' + hi).trim();
    crcAppended = true; syncCrBtn();
    $('#sOut').innerHTML = `已追加 CRC16 低字节序：<span class="k">${lo} ${hi}</span>`;
  });
  /* 清空接收区：同时清掉接收框与下方输出区，并把标题的字节数复位 */
  $('#sClear').addEventListener('click', () => {
    $('#sRx').value = '';
    const lab = $('#sRxLab');
    if(lab) lab.textContent = '接收区';
    $('#sOut').textContent = '接收区已清空，等待发送…';
    toast('已清空接收区');
  });
  $('#sCopy').addEventListener('click', () => {
    const txt = ($('#sRx').value || '').trim();
    if(!txt){ toast('接收区为空，暂无可复制内容'); return; }
    copyToClipboard(txt);
  });
}
/* 报文逐字段解析：真实读取 #pTx 的字节，按协议拆帧并算校验，不再返回写死文案。
   五种协议各自的结构：
     DL/T 645-2007 ：前导 FE… + 68 + 地址6 + 68 + 控制码C + 长度L + 数据域(L, 每字节-0x33) + 校验和CS + 16
     CJ/T 188-2018 ：68 + 仪表类型T + 地址A0~A6(7) + C + L + 数据域 + CS(从68累加) + 16
     Modbus RTU    ：从站 + 功能码 + 数据 + CRC16(低字节在前)
     Modbus ASCII  ：':' + 十六进制字符对 + LRC(补码) + CR LF
     Modbus TCP    ：MBAP 头(事务/协议/长度/单元) + PDU，无帧校验
   校验失败时如实标出「实际 / 计算」，帮助用户定位改错的字节。 */
const hexByte = b => b.toString(16).toUpperCase().padStart(2, '0');
function parseFrame(proto, bytes, rawText){
  const H = b => hexByte(b);
  const sum = (a, from, to) => { let s = 0; for(let i = from; i < to; i++) s = (s + bytes[i]) & 0xFF; return s; };
  const FN = {1:'读线圈',2:'读离散输入',3:'读保持寄存器',4:'读输入寄存器',5:'写单线圈',6:'写单寄存器',15:'写多线圈',16:'写多寄存器'};
  /* 寄存器区首地址：线圈 0xxxx / 离散输入 1xxxx / 输入寄存器 3xxxx / 保持寄存器 4xxxx */
  const REG_BASE = {1:1, 2:10001, 3:40001, 4:30001};
  const L = [];
  if(!bytes.length) return ['<span class="k">原始报文为空</span>：请输入十六进制字节（空格分隔）'].join('\n');
  if(proto.startsWith('DL/T')){
    let i = 0;
    const wake = [];
    while(i < bytes.length && bytes[i] === 0xFE){ wake.push(bytes[i]); i++; }
    if(wake.length) L.push(`<span class="k">唤醒前缀</span> ${wake.map(H).join(' ')} (${wake.length} 字节)`);
    if(bytes[i] !== 0x68) return L.concat(`<span class="k">起始符错误</span>：期望 68，实际 ${bytes[i]===undefined?'无':H(bytes[i])}`).join('\n');
    L.push(`<span class="k">起始符</span> ${H(bytes[i++])}`);
    const addr = bytes.slice(i, i + 6); i += 6;
    L.push(`<span class="k">地址域</span> ${addr.map(H).join(' ')} <span class="k">(倒序)</span> ${addr.slice().reverse().map(H).join('')}`);
    if(bytes[i] !== 0x68) return L.concat(`<span class="k">第二起始符错误</span>：期望 68，实际 ${bytes[i]===undefined?'无':H(bytes[i])}`).join('\n');
    L.push(`<span class="k">起始符</span> ${H(bytes[i++])}`);
    const cIdx = i;   /* 控制码下标：校验和窗口从 C 开始，不能用 indexOf(c) 反查（地址域可能含相同字节） */
    const c = bytes[i++], len = bytes[i++];
    const CTRL = {'11':'读数据','12':'读后续数据','16':'写数据','08':'广播校时','91':'读数据应答','96':'写数据应答'};
    const ctl = CTRL[H(c)] || (c & 0x80 ? '从站应答' : '主站请求');
    L.push(`<span class="k">控制码 C</span> ${H(c)} (${ctl}${c & 0x40 ? ' · 异常应答' : ''})`);
    L.push(`<span class="k">数据长度 L</span> ${len}`);
    const dataRaw = bytes.slice(i, i + len);
    const dataVal = dataRaw.map(b => Math.max(0, b - 0x33));
    L.push(`<span class="k">数据域(原始)</span> ${dataRaw.map(H).join(' ')}`);
    L.push(`<span class="k">数据域(减33H)</span> ${dataVal.map(H).join(' ')}`);
    i += len;
    const cs = bytes[i++], end = bytes[i++];
    const csCalc = sum(bytes, cIdx, cIdx + 2 + len);
    L.push(`<span class="k">校验和 CS</span> 实际 ${cs===undefined?'无':H(cs)} / 计算 ${H(csCalc)} ${cs === csCalc ? '<span class="k">OK</span>' : '<span class="k">校验失败</span>'}`);
    L.push(`<span class="k">结束符</span> ${end===undefined?'无':H(end)} ${end === 0x16 ? '' : '<span class="k">(应为 16)</span>'}`);
    return L.join('\n');
  }
  if(proto.startsWith('CJ/T')){
    /* CJ/T 188-2018：68 + 仪表类型T + 地址A0~A6(7) + C + L + DATA(L) + CS + 16
       CS 从帧起始符(含 68)累加到数据域末；2018 版新增仪表类型、地址由 6 字节改 7 字节 */
    let i = 0;
    if(bytes[i] !== 0x68) return ['<span class="k">起始符错误</span>：期望 68，实际 ' + (bytes[i]===undefined?'无':H(bytes[i]))].join('\n');
    L.push(`<span class="k">起始符</span> ${H(bytes[i++])}`);
    const TY = {'10':'冷水水表','11':'生活热水水表','12':'直饮水水表','13':'中水水表','20':'热量表(计热量)','21':'热量表(计冷量)','22':'热量表(计热量和冷量)','30':'燃气表'};
    const ty = bytes[i++];
    L.push(`<span class="k">仪表类型 T</span> ${ty===undefined?'无':H(ty)} (${TY[H(ty)] || '自定义/其他'})`);
    const addr = bytes.slice(i, i + 7); i += 7;
    L.push(`<span class="k">地址域 A0~A6</span> ${addr.map(H).join(' ')} ${addr.length < 7 ? '<span class="k">(不足 7 字节)</span>' : ''}`);
    const c = bytes[i++], len = bytes[i++];
    const CTRL = {'01':'读数据','04':'写数据','03':'读地址','16':'写机电同步数'};
    L.push(`<span class="k">控制码 C</span> ${c===undefined?'无':H(c)} (${CTRL[H(c)] || (c & 0x80 ? '从站应答' : '主站请求')}${c & 0x08 ? ' · 密文' : ''})`);
    L.push(`<span class="k">数据长度 L</span> ${len}`);
    const data = bytes.slice(i, i + len); i += len;
    L.push(`<span class="k">数据域</span> ${data.length ? data.map(H).join(' ') : '无'}`);
    const cs = bytes[i++], end = bytes[i++];
    const csCalc = sum(bytes, 0, i - 2);
    L.push(`<span class="k">校验和 CS</span> 实际 ${cs===undefined?'无':H(cs)} / 计算 ${H(csCalc)} ${cs === csCalc ? '<span class="k">OK</span>' : '<span class="k">校验失败</span>'}`);
    L.push(`<span class="k">结束符</span> ${end===undefined?'无':H(end)} ${end === 0x16 ? '' : '<span class="k">(应为 16)</span>'}`);
    return L.join('\n');
  }
  if(proto === 'Modbus ASCII'){
    /* Modbus ASCII：':'(3A) + 十六进制字符对(地址/功能码/数据) + LRC(2字符) + CR LF
       LRC = 各字节之和的二进制补码，与 RTU 的 CRC16 不同 */
    const raw = String(rawText || '').trim();
    if(!raw.startsWith(':')) return ['<span class="k">起始符错误</span>：Modbus ASCII 应以「:」(3AH) 开头'].join('\n');
    const body = raw.slice(1).replace(/\s+/g, '');
    if(!/^[0-9A-Fa-f]*$/.test(body) || body.length < 4 || body.length % 2)
      return ['<span class="k">格式错误</span>：冒号后须为偶数个十六进制字符（至少 地址+功能码+LRC）'].join('\n');
    const bs = body.match(/.{2}/g).map(h => parseInt(h, 16));
    const slave = bs[0], fn = bs[1];
    const FN = {1:'读线圈',2:'读离散输入',3:'读保持寄存器',4:'读输入寄存器',5:'写单线圈',6:'写单寄存器',15:'写多线圈',16:'写多寄存器'};
    L.push(`<span class="k">起始符</span> : (3AH)`);
    L.push(`<span class="k">从站地址</span> ${H(slave)} (${slave}${slave === 0 ? ' · 广播' : ''})`);
    L.push(`<span class="k">功能码</span> ${H(fn)} (${FN[fn & 0x7F] || '未知'}${fn & 0x80 ? ' · 异常应答' : ''})`);
    if(fn & 0x80){
      L.push(`<span class="k">异常码</span> ${bs[2]===undefined?'无':H(bs[2])}`);
    }else if(fn === 1 || fn === 2 || fn === 3 || fn === 4){
      const start = (bs[2] << 8) | bs[3], qty = (bs[4] << 8) | bs[5];
      L.push(`<span class="k">起始地址</span> ${H(bs[2])} ${H(bs[3])} (${start} → ${REG_BASE[fn] + start})`);
      L.push(`<span class="k">读取数量</span> ${H(bs[4])} ${H(bs[5])} (${qty} 个)`);
    }else{
      L.push(`<span class="k">数据域</span> ${bs.slice(2, -1).map(H).join(' ') || '无'}`);
    }
    const given = bs[bs.length - 1];
    const sumAll = bs.slice(0, -1).reduce((a, b) => (a + b) & 0xFF, 0);
    const lrc = ((~sumAll) + 1) & 0xFF;
    L.push(`<span class="k">LRC</span> 实际 ${H(given)} / 计算 ${H(lrc)} ${given === lrc ? '<span class="k">OK</span>' : '<span class="k">校验失败</span>'} (累加和 ${H(sumAll)} 的补码)`);
    L.push(`<span class="k">结束符</span> CR LF (0D 0A)`);
    return L.join('\n');
  }
  if(proto === 'Modbus TCP'){
    /* Modbus TCP：MBAP 头(事务2 + 协议2 + 长度2 + 单元1) + PDU */
    if(bytes.length < 7) return ['<span class="k">帧过短</span>：Modbus TCP 至少需要 7 字节 MBAP 头'].join('\n');
    const tx = (bytes[0] << 8) | bytes[1], pid = (bytes[2] << 8) | bytes[3];
    const len = (bytes[4] << 8) | bytes[5], unit = bytes[6], fn = bytes[7];
    L.push(`<span class="k">事务标识</span> ${H(bytes[0])} ${H(bytes[1])} (${tx})`);
    L.push(`<span class="k">协议标识</span> ${H(bytes[2])} ${H(bytes[3])} (${pid}${pid === 0 ? ' · Modbus' : ''})`);
    L.push(`<span class="k">长度</span> ${H(bytes[4])} ${H(bytes[5])} (${len} 字节后续)`);
    L.push(`<span class="k">单元标识</span> ${H(unit)} (${unit})`);
    L.push(`<span class="k">功能码</span> ${fn===undefined?'无':H(fn)} (${FN[fn & 0x7F] || '未知'}${fn & 0x80 ? ' · 异常应答' : ''})`);
    if(fn === 3 || fn === 4 || fn === 1 || fn === 2){
      const start = (bytes[8] << 8) | bytes[9], qty = (bytes[10] << 8) | bytes[11];
      L.push(`<span class="k">起始地址</span> ${H(bytes[8])} ${H(bytes[9])} (${start})`);
      L.push(`<span class="k">读取数量</span> ${H(bytes[10])} ${H(bytes[11])} (${qty} 个)`);
    }
    L.push(`<span class="k">校验</span> TCP 由底层 TCP 校验，PDU 无 CRC/LRC`);
    return L.join('\n');
  }
  const slave = bytes[0], fn = bytes[1];
  if(slave === undefined || fn === undefined) return ['<span class="k">帧过短</span>：Modbus RTU 至少需要从站 + 功能码'].join('\n');
  L.push(`<span class="k">从站地址</span> ${H(slave)} (${slave}${slave === 0 ? ' · 广播' : ''})`);
  L.push(`<span class="k">功能码</span> ${H(fn)} (${FN[fn & 0x7F] || '未知'}${fn & 0x80 ? ' · 异常应答' : ''})`);
  if(fn & 0x80){
    L.push(`<span class="k">异常码</span> ${bytes[2]===undefined?'无':H(bytes[2])}`);
  }else if(fn === 1 || fn === 2 || fn === 3 || fn === 4){
    const start = (bytes[2] << 8) | bytes[3], qty = (bytes[4] << 8) | bytes[5];
    L.push(`<span class="k">起始地址</span> ${H(bytes[2])} ${H(bytes[3])} (${start} → ${REG_BASE[fn] + start})`);
    L.push(`<span class="k">读取数量</span> ${H(bytes[4])} ${H(bytes[5])} (${qty} 个)`);
  }else if(fn === 5 || fn === 6){
    const addr = (bytes[2] << 8) | bytes[3], val = (bytes[4] << 8) | bytes[5];
    L.push(`<span class="k">地址</span> ${H(bytes[2])} ${H(bytes[3])} (${addr})`);
    L.push(`<span class="k">写入值</span> ${H(bytes[4])} ${H(bytes[5])} (${val})`);
  }else{
    L.push(`<span class="k">数据域</span> ${bytes.slice(2, -2).map(H).join(' ') || '无'}`);
  }
  const payload = bytes.slice(0, -2);
  const crcCalc = crc16Modbus(payload.map(H).join(' '));
  const crcGiven = bytes.length >= 2 ? (bytes[bytes.length - 2] | (bytes[bytes.length - 1] << 8)) : -1;
  L.push(`<span class="k">CRC16</span> 实际 ${bytes.length >= 2 ? H(bytes[bytes.length - 2]) + ' ' + H(bytes[bytes.length - 1]) : '无'} / 计算 ${H(crcCalc & 0xFF)} ${H(crcCalc >> 8)} ${crcGiven === crcCalc ? '<span class="k">OK</span>' : '<span class="k">校验失败</span>'}`);
  return L.join('\n');
}
/* 切换协议时给出该协议的合法样例报文，避免拿 DL/T 645 帧去解 Modbus 而误报校验失败 */
const PARSE_SAMPLES = {
  'DL/T 645-2007':'FE FE FE FE 68 10 00 43 02 52 1E 68 11 04 33 34 33 33 E2 16',
  'CJ/T 188-2018':'68 20 10 00 43 02 52 1E 00 11 04 00 01 00 00 63 16',
  'Modbus RTU'   :'03 03 00 00 00 02 C5 E9',
  'Modbus ASCII' :':030300000002F8',
  'Modbus TCP'   :'00 01 00 00 00 06 03 03 00 00 00 02'
};
function bindParseTool(){
  let lastSample = PARSE_SAMPLES[$('#pProto').value] || '';
  const fill = () => {
    const proto = $('#pProto').value;
    const cur = $('#pTx').value.trim();
    /* 只在报文为空或仍是上一个协议的样例时替换，避免覆盖用户粘贴/修改过的报文 */
    if(cur && cur !== lastSample.trim()){
      lastSample = PARSE_SAMPLES[proto] || '';
      toast('已保留当前报文；如需换用新协议样例，请清空后重新切换');
      return;
    }
    $('#pTx').value = PARSE_SAMPLES[proto] || '';
    lastSample = PARSE_SAMPLES[proto] || '';
  };
  $('#pProto').addEventListener('change', fill);
  $('#pGo').addEventListener('click', () => {
    const proto = $('#pProto').value;
    const raw = $('#pTx').value;
    const bytes = hexBytes(raw).map(h => parseInt(h, 16));
    $('#pOut').innerHTML = parseFrame(proto, bytes, raw);
  });
  $('#pCopy').addEventListener('click', () => {
    const txt = ($('#pOut').textContent || '').trim();
    if(!txt || txt.indexOf('点击') === 0){ toast('请先点击「解析」生成结果'); return; }
    copyToClipboard(txt);
  });
}
/* 复制文本：优先 Clipboard API；file:// 等非安全上下文回退到临时 textarea，
   保证本地双击打开的页面也能复制结果 */
function copyToClipboard(txt){
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = txt;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try{ ok = document.execCommand('copy'); }catch(e){ ok = false; }
    ta.remove();
    toast(ok ? '已复制到剪贴板' : '复制失败，请手动选择文本');
  };
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(txt).then(() => toast('已复制到剪贴板')).catch(fallback);
  }else{
    fallback();
  }
}
function bindCalcTool(){
  $('#cCopy').addEventListener('click', () => {
    const txt = ($('#cOut').textContent || '').trim();
    if(!txt || txt.indexOf('点击') === 0){ toast('请先点击「计算」生成地址表'); return; }
    copyToClipboard(txt);
  });
  $('#cGo').addEventListener('click', () => {
    const base = parseInt(($('#cAddr').value || '0').replace(/^0x/i, ''), 16) || 0;
    const cnt = Math.max(1, Math.min(64, parseInt($('#cCnt').value, 10) || 1));
    const rows = [];
    /* 数量上限 64，全部列出：只显示前 8 项会让「复制结果」拿到残缺地址表 */
    for(let i = 0; i < cnt; i++){
      const a = base + i;
      rows.push(`${hex4(a)}  →  ${a}  →  ${40001 + a}`);
    }
    /* CRC16 必须对完整请求帧计算：从站 01 + 功能码 03 + 起始地址(2) + 寄存器数量(2)。
       只对地址字段算出来的值不是任何合法帧的校验码，照抄到报文里必然校验失败。 */
    const frame = [0x01, 0x03, (base >> 8) & 0xFF, base & 0xFF, (cnt >> 8) & 0xFF, cnt & 0xFF];
    const frameHex = frame.map(hexByte).join(' ');
    const crcHex = crc16Modbus(frameHex).toString(16).toUpperCase().padStart(4, '0');
    $('#cOut').innerHTML = rows.join('\n')
      + `\n<span class="k">请求帧</span> ${frameHex}`
      + `\n<span class="k">CRC16</span> ${crcHex} <span class="k">(从站 01 · 功能码 03)</span>`;
  });
}
/* 收起面板：保留当前工具和标题栏，只隐藏正文；再次点击「展开」或点工具卡恢复。
   不再调用 scrollIntoView —— 面板收起后列表本来就在视口内，
   强行滚动会连带外层页面跳一下（切换工具时同理）。 */
if($('#tbCollapse')) $('#tbCollapse').addEventListener('click', () => {
  tbCapture();
  tbCollapsed = !tbCollapsed;
  renderToolbox();
});
/* 双向转换：Unix 秒 → ISO / 本地；本地时间（YYYY-MM-DD HH:mm:ss）→ Unix。
   以「哪个输入框相对上次结果被改过」判断数据来源：只改本地时间也能反算，不再有无效输入框。 */
let tbTimeSnapU = '', tbTimeSnapL = '';
function bindTimeTool(){
  tbTimeSnapU = $('#tUnix').value.trim();
  tbTimeSnapL = $('#tLocal').value.trim();
  $('#tGo').addEventListener('click', () => {
    const uRaw = $('#tUnix').value.trim(), lRaw = $('#tLocal').value.trim();
    let u = null;
    if(uRaw !== tbTimeSnapU || lRaw === tbTimeSnapL){
      if(/^-?\d+$/.test(uRaw)) u = parseInt(uRaw, 10);
    }else{
      const t = Date.parse(lRaw.replace(/\//g, '-').replace(' ', 'T'));
      if(Number.isFinite(t)) u = Math.floor(t / 1000);
    }
    if(u === null){ toast('时间格式无法识别：Unix 填秒数，本地填 YYYY-MM-DD HH:mm:ss'); return; }
    const d = new Date(u * 1000);
    const iso = d.toISOString().replace('T', ' ').slice(0, 19);
    const loc = d.toLocaleString('zh-CN', {hour12:false}).replace(/\//g, '-');
    $('#tUnix').value = String(u);
    $('#tLocal').value = loc;
    $('#tOut').innerHTML = `<span class="k">Unix</span>   ${u}\n<span class="k">ISO</span>    ${iso}\n<span class="k">本地</span>   ${loc}\n<span class="k">毫秒</span>   ${u * 1000}`;
    tbTimeSnapU = String(u); tbTimeSnapL = loc;
  });
  $('#tCopy').addEventListener('click', () => {
    const txt = ($('#tOut').textContent || '').trim();
    if(!txt || txt.indexOf('点击') === 0){ toast('请先点击「转换」生成结果'); return; }
    copyToClipboard(txt);
  });
}

/* ===== P2-C：live 后端调试工具（protocol-tools） ===== */
const tbLive = { autoTimer: 0, regTimer: 0, autoId: '', regId: '', autoLast: null, regLast: null };
function tbLvEsc(v){
  if(typeof escHtml === 'function') return escHtml(v == null ? '' : String(v));
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function tbLvCfg(){
  return (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getRemoteConfig) ? (GwLiveBridge.getRemoteConfig() || {}) : {};
}
function tbLvBusOpts(sel){
  const cfg = tbLvCfg();
  const buses = Array.isArray(cfg.buses) ? cfg.buses : [];
  const list = buses.length
    ? buses.map(b => ({ name: b.port_name || '', label: (b.port_name || '') + ' · ' + (b.protocol || '') + (b.tcp_addr ? ' ' + b.tcp_addr : '') }))
    : Object.keys(channelConfigs).filter(k => k.indexOf('__') !== 0).map(k => ({ name: k, label: k + ' · ' + ((channelConfigs[k] || {}).proto || '') }));
  if(!list.length) return '<option value="">（当前没有可用总线）</option>';
  return list.map(b => `<option value="${tbLvEsc(b.name)}"${sel === b.name ? ' selected' : ''}>${tbLvEsc(b.label)}</option>`).join('');
}
function tbLvDevOpts(){
  const cfg = tbLvCfg();
  const devs = Array.isArray(cfg.devices) ? cfg.devices : [];
  if(!devs.length) return '<option value="">（当前没有直配设备，模板设备暂不支持探测）</option>';
  return devs.map(d => `<option value="${tbLvEsc(d.id || '')}">${tbLvEsc((d.name || d.id || '') + ' · ' + (d.bus || '') + ' / ' + (d.protocol || ''))}</option>`).join('');
}
function tbLvFmtTs(ms){
  if(!ms) return '—';
  const d = new Date(Number(ms)), p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function tbLiveBody(id){
  if(id === 'pktsend'){
    return `
      <div class="fp-frow">
        <div class="fld"><label>目标总线（port_name）</label><select id="tbLvBus">${tbLvBusOpts()}</select></div>
        <div class="fld"><label>单帧等待超时 (ms)</label><input id="tbLvPktTimeout" value="1500" inputmode="numeric" /></div>
      </div>
      <div class="fp-frow">
        <div class="fld"><label>预置帧</label><select id="tbLvPreset"><option value="">加载中…</option></select></div>
        <div class="fld"><label>协议诊断选择</label><select id="tbLvDiagProto"><option value="">加载中…</option></select></div>
      </div>
      <div class="fld"><label>请求帧 HEX（空格分隔）</label><textarea id="tbLvPktHex" spellcheck="false">01 03 00 00 00 02</textarea></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="btn-light pri" id="tbLvPktSend" type="button">真实下发</button>
        <button class="btn-light" id="tbLvPauseBus" type="button" title="暂停目标总线采集以释放总线租约（POST /api/buses/:name/pause）">暂停所选总线</button>
        <button class="btn-light" id="tbLvResumeBus" type="button" title="恢复目标总线采集（POST /api/buses/:name/resume）">恢复所选总线</button>
        <button class="btn-light" id="tbLvDiagGo" type="button" title="对所选协议的运行实例执行协议诊断">协议诊断</button>
        <button class="btn-light" id="tbLvFieldsGo" type="button" title="读取后端点位字段字典">字段字典</button>
        <button class="btn-light" id="tbLvPktReload" type="button">刷新预置</button>
      </div>
      <div class="fp-out" id="tbLvPktOut">等待操作：下发会真实占用总线并向设备发帧；若总线在采集中会返回 bus_busy，请先暂停所选总线。</div>`;
  }
  if(id === 'autodetect'){
    return `
      <div class="fp-frow">
        <div class="fld"><label>目标设备（来自当前配置）</label><select id="tbLvAutoDev">${tbLvDevOpts()}</select></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="btn-light pri" id="tbLvAutoStart" type="button">开始探测</button>
        <button class="btn-light" id="tbLvAutoStop" type="button" title="中止运行中的探测任务">中止探测</button>
        <button class="btn-light" id="tbLvAutoRefresh" type="button">刷新结果</button>
      </div>
      <div class="fp-out" id="tbLvAutoOut">点击、开始探测后逐项发只读帧判定连通性 / 从站地址 / 功能码 / 响应耗时 / 字节序。</div>`;
  }
  if(id === 'slavescan'){
    return `
      <div class="fp-frow">
        <div class="fld"><label>目标总线（port_name）</label><select id="tbLvSlaveBus">${tbLvBusOpts()}</select></div>
        <div class="fld"><label>起始从站地址 (1~247)</label><input id="tbLvSlaveFrom" value="1" inputmode="numeric" /></div>
        <div class="fld"><label>结束从站地址 (1~247)</label><input id="tbLvSlaveTo" value="5" inputmode="numeric" /></div>
        <div class="fld"><label>单地址超时 (ms)</label><input id="tbLvSlaveTimeout" value="300" inputmode="numeric" /></div>
        <div class="fld"><label>探测间隔 (ms)</label><input id="tbLvSlaveGap" value="50" inputmode="numeric" /></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="btn-light pri" id="tbLvSlaveGo" type="button">开始扫描</button>
      </div>
      <div class="fp-out" id="tbLvSlaveOut">逐地址发 FC03 只读探活帧；异常帧也算在线（设备有应答）。扫描会独占总线，请先暂停该总线采集。</div>`;
  }
  if(id === 'regscan'){
    return `
      <div class="fp-frow">
        <div class="fld"><label>目标总线</label><select id="tbLvRegBus">${tbLvBusOpts()}</select></div>
        <div class="fld"><label>从站地址</label><input id="tbLvRegSlave" value="1" inputmode="numeric" /></div>
        <div class="fld"><label>寄存器类型</label><select id="tbLvRegType"><option value="holding">保持寄存器 holding</option><option value="input">输入寄存器 input</option><option value="coils">线圈 coils</option><option value="discrete">离散输入 discrete</option></select></div>
        <div class="fld"><label>起始地址</label><input id="tbLvRegFrom" value="0" inputmode="numeric" /></div>
        <div class="fld"><label>结束地址</label><input id="tbLvRegTo" value="5" inputmode="numeric" /></div>
        <div class="fld"><label>单地址超时 (ms)</label><input id="tbLvRegTimeout" value="300" inputmode="numeric" /></div>
        <div class="fld"><label>探测间隔 (ms)</label><input id="tbLvRegGap" value="50" inputmode="numeric" /></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="btn-light pri" id="tbLvRegGo" type="button">开始扫描</button>
        <button class="btn-light" id="tbLvRegSuggest" type="button" title="对最近一次完成的扫描生成点位建议">生成点位建议</button>
      </div>
      <div class="fp-out" id="tbLvRegOut">逐地址探测指定寄存器区；异常帧（非法地址）不算存在。需先暂停该总线采集。</div>`;
  }
  if(id === 'capture'){
    return `
      <div class="fp-frow">
        <div class="fld"><label>帧列表条数上限</label><input id="tbLvCapLimit" value="50" inputmode="numeric" style="max-width:120px" /></div>
        <div class="fld" style="justify-content:flex-end;display:flex;gap:8px;align-items:flex-end">
          <button class="btn-light pri" id="tbLvCapLoad" type="button">刷新抓包</button>
          <button class="btn-light danger" id="tbLvCapClear" type="button">清空抓包缓存</button>
        </div>
      </div>
      <div class="fp-out" id="tbLvCapOut" style="max-height:180px;overflow:auto">点击刷新抓包：读取真实总线帧快照（/api/protocol-tools/packet-capture/packets）。</div>
      <div class="fp-sep"></div>
      <div class="fp-fsec">回放会话<span class="tag">POST /sessions/:id/execute</span></div>
      <div class="fp-frow">
        <div class="fld"><label>回放会话</label><select id="tbLvReplaySess"><option value="">加载中…</option></select></div>
        <div class="fld"><label>目标总线</label><select id="tbLvReplayBus">${tbLvBusOpts()}</select></div>
        <div class="fld"><label>帧超时 (ms)</label><input id="tbLvReplayTimeout" value="1500" inputmode="numeric" /></div>
        <div class="fld"><label>帧间隔 (ms)</label><input id="tbLvReplayGap" value="200" inputmode="numeric" /></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:8px">
        <label style="font-size:11.5px"><input type="checkbox" id="tbLvReplayStop" style="width:auto;margin-right:4px" />首个不匹配/错误即停止</label>
        <button class="btn-light pri" id="tbLvReplayGo" type="button">执行回放</button>
        <button class="btn-light" id="tbLvReplayLoad" type="button">刷新会话</button>
        <button class="btn-light danger" id="tbLvReplayDel" type="button">删除所选会话</button>
      </div>
      <div class="fp-out" id="tbLvReplayOut">选择会话与目标总线后执行回放：逐帧下发并对比录制响应（阻塞执行，可能耗时数秒）。</div>`;
  }
  if(id === 'sim'){
    return `
      <div class="fp-frow">
        <div class="fld"><label>从站地址 slave_id</label><input id="tbLvSimSlave" value="1" inputmode="numeric" /></div>
        <div class="fld"><label>监听端口（0 = 系统分配）</label><input id="tbLvSimPort" value="1502" inputmode="numeric" /></div>
        <div class="fld"><label>监听地址</label><select id="tbLvSimHost"><option value="127.0.0.1">127.0.0.1（仅本机）</option><option value="0.0.0.0">0.0.0.0（对外暴露）</option></select></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="btn-light pri" id="tbLvSimStart" type="button">启动模拟器</button>
        <button class="btn-light danger" id="tbLvSimStop" type="button">停止模拟器</button>
        <button class="btn-light" id="tbLvSimRefresh" type="button">刷新状态</button>
      </div>
      <div class="fp-out" id="tbLvSimStatus">正在读取模拟器状态…</div>
      <div class="fp-tbl-scroll" style="margin-top:10px"><table class="fp-table"><thead><tr><th>地址</th><th>名称</th><th>类型</th><th>单位</th><th>当前值</th><th>修改</th></tr></thead><tbody id="tbLvSimRegs"><tr><td colspan="6" class="fp-empty">加载中…</td></tr></tbody></table></div>`;
  }
  if(id === 'iec104'){
    return `
      <div class="fp-frow">
        <div class="fld"><label>目标总线（IEC104）</label><select id="tbLvIecBus">${tbLvBusOpts()}</select></div>
        <div class="fld"><label>IOA 列表（逗号分隔，最多 256 个）</label><input id="tbLvIecIoas" value="100,101" placeholder="如 100,101,200" /></div>
        <div class="fld"><label>总召唤窗口 (ms，可选)</label><input id="tbLvIecTimeout" placeholder="留空用总线超时" inputmode="numeric" /></div>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">
        <button class="btn-light pri" id="tbLvIecGo" type="button">按 IOA 直读</button>
      </div>
      <div class="fp-out" id="tbLvIecOut" style="max-height:280px;overflow:auto">向 IEC104 从站发总召唤，返回目标 IOA 命中值与全站快照；总线在采集时会复用采集器或提示先暂停采集。</div>`;
  }
  return '';
}
async function tbLvReq(btn, fn){
  if(btn && btn.disabled) return;
  if(btn) btn.disabled = true;
  try{ await fn(); }
  catch(err){ toast((err && err.message) || '请求失败'); }
  finally{ if(btn && document.body.contains(btn)) btn.disabled = false; }
}
function tbBindLive(id){
  if(tbLive.autoTimer){ clearInterval(tbLive.autoTimer); tbLive.autoTimer = 0; }
  if(tbLive.regTimer){ clearInterval(tbLive.regTimer); tbLive.regTimer = 0; }
  if(id === 'pktsend'){
    const loadPresets = () => {
      const sel = $('#tbLvPreset');
      if(!sel) return;
      GwApi.getProtocolPresets().then(list => {
        const arr = Array.isArray(list) ? list : [];
        sel.innerHTML = (arr.length ? arr : []).map((p, i) => `<option value="${i}">${tbLvEsc(p.name || p.hex || '')} · ${tbLvEsc(p.hex || '')}</option>`).join('') || '<option value="">无预置（可手动输入 HEX）</option>';
        sel._list = arr;
        if(arr.length){ const hx = $('#tbLvPktHex'); if(hx) hx.value = arr[0].hex || hx.value; }
      }).catch(err => { sel.innerHTML = '<option value="">加载预置失败</option>'; toast('加载预置帧失败：' + ((err && err.message) || '未知错误')); });
    };
    loadPresets();
    const ps = $('#tbLvPreset');
    if(ps) ps.addEventListener('change', () => {
      const arr = ps._list || [];
      const hit = arr[Number(ps.value)];
      const hx = $('#tbLvPktHex');
      if(hit && hx) hx.value = hit.hex || '';
    });
    GwApi.getProtocols().then(list => {
      const sel = $('#tbLvDiagProto');
      if(!sel) return;
      const arr = Array.isArray(list) ? list : [];
      sel.innerHTML = arr.map(p => `<option value="${tbLvEsc(p.name || '')}">${tbLvEsc((p.label || p.name || '') + ' (' + (p.name || '') + ')')}</option>`).join('') || '<option value="s7comm">s7comm</option><option value="bacnet">bacnet</option><option value="gpio">gpio</option>';
    }).catch(() => { const sel = $('#tbLvDiagProto'); if(sel) sel.innerHTML = '<option value="s7comm">s7comm</option><option value="bacnet">bacnet</option><option value="gpio">gpio</option>'; });
    const out = () => $('#tbLvPktOut');
    const send = $('#tbLvPktSend');
    if(send) send.addEventListener('click', () => tbLvReq(send, async () => {
      const bus = ($('#tbLvBus') || {}).value || '';
      const hex = String(($('#tbLvPktHex') || {}).value || '').trim();
      const timeout = Number(($('#tbLvPktTimeout') || {}).value || 1500);
      if(!bus){ toast('请选择目标总线'); return; }
      if(!hex){ toast('请输入 HEX 请求帧'); return; }
      const box = out(); if(box) box.innerHTML = '<span class="k">正在向 ' + tbLvEsc(bus) + ' 下发并等待真实回帧…</span>';
      const r = await GwApi.sendProtocolFrame({ hex: hex, bus: bus, timeout_ms: isFinite(timeout) ? timeout : 1500 });
      const d = r || {};
      if(box) box.innerHTML = (d.success ? '<span class="k">下发成功</span>' : '<span class="k">下发失败</span>')
        + (d.error ? ' · error=' + tbLvEsc(d.error) : '') + ' · ' + tbLvEsc(String(d.latency_ms === undefined ? '—' : d.latency_ms)) + ' ms\n'
        + '<span class="k">请求</span> ' + tbLvEsc(d.request_hex || hex) + '\n'
        + '<span class="k">响应</span> ' + tbLvEsc(d.response_hex || '（无响应）') + '\n'
        + '<span class="k">解析</span> ' + tbLvEsc(d.parsed || '—');
    }));
    const pause = $('#tbLvPauseBus');
    if(pause) pause.addEventListener('click', () => tbLvReq(pause, async () => {
      const bus = ($('#tbLvBus') || {}).value || '';
      if(!bus){ toast('请选择总线'); return; }
      await GwApi.pauseBus(bus);
      toast('已暂停总线采集：' + bus);
      const box = out(); if(box) box.innerHTML = '<span class="k">已暂停总线</span> ' + tbLvEsc(bus) + '（可重新下发测试；完成后点恢复）';
    }));
    const resume = $('#tbLvResumeBus');
    if(resume) resume.addEventListener('click', () => tbLvReq(resume, async () => {
      const bus = ($('#tbLvBus') || {}).value || '';
      if(!bus){ toast('请选择总线'); return; }
      await GwApi.resumeBus(bus);
      toast('已恢复总线采集：' + bus);
      const box = out(); if(box) box.innerHTML = '<span class="k">已恢复总线</span> ' + tbLvEsc(bus);
    }));
    const diag = $('#tbLvDiagGo');
    if(diag) diag.addEventListener('click', () => tbLvReq(diag, async () => {
      const proto = ($('#tbLvDiagProto') || {}).value || '';
      if(!proto){ toast('请选择协议'); return; }
      const box = out(); if(box) box.innerHTML = '<span class="k">正在执行协议诊断：' + tbLvEsc(proto) + '…</span>';
      const r = await GwApi.getProtocolDiag(proto);
      const entries = (r && Array.isArray(r.entries)) ? r.entries : [];
      if(box) box.innerHTML = '<span class="k">协议</span> ' + tbLvEsc(r.protocol || proto) + ' · supported=' + (r.supported ? '是' : '否') + '\n'
        + (entries.length ? entries.map(e => '· 总线 ' + tbLvEsc(e.bus || '—') + ' · ' + (e.executed ? '已执行' : '未执行') + '：' + tbLvEsc(e.detail || '')).join('\n') : '（无运行实例）');
    }));
    const fields = $('#tbLvFieldsGo');
    if(fields) fields.addEventListener('click', () => tbLvReq(fields, async () => {
      const box = out(); if(box) box.innerHTML = '<span class="k">正在读取字段字典…</span>';
      const r = await GwApi.getPointFields();
      const dt = Array.isArray(r.data_types) ? r.data_types.join(', ') : '—';
      const bo = Array.isArray(r.byte_orders) ? r.byte_orders.join(', ') : '—';
      const un = Array.isArray(r.units) ? r.units.join(', ') : '—';
      if(box) box.innerHTML = '<span class="k">数据类型</span> ' + tbLvEsc(dt) + '\n<span class="k">字节序</span> ' + tbLvEsc(bo) + '\n<span class="k">推荐单位</span> ' + tbLvEsc(un);
    }));
    const reload = $('#tbLvPktReload');
    if(reload) reload.addEventListener('click', loadPresets);
  }
  if(id === 'autodetect'){
    const box = () => $('#tbLvAutoOut');
    const renderAuto = r => {
      const el = box(); if(!el) return;
      if(!r){ el.innerHTML = '没有探测结果'; return; }
      const steps = Array.isArray(r.steps) ? r.steps : [];
      el.innerHTML = `<span class="k">${tbLvEsc(r.device_name || r.device_id || '')}</span> · 总线 ${tbLvEsc(r.bus || '')} · 从站 ${tbLvEsc(String(r.slave_id))} · 状态 ${tbLvEsc(r.status || '')} · 进度 ${tbLvEsc(String(r.progress || 0))}%\n`
        + '<table class="fp-table" style="margin-top:6px"><thead><tr><th>探测项</th><th>值</th><th>状态</th><th>说明</th></tr></thead><tbody>'
        + steps.map(s => `<tr><td>${tbLvEsc(s.param || '')}</td><td>${tbLvEsc(s.value || '—')}</td><td>${tbLvEsc(s.status || '')}</td><td>${tbLvEsc(s.detail || '')}</td></tr>`).join('')
        + '</tbody></table>';
    };
    const start = $('#tbLvAutoStart');
    if(start) start.addEventListener('click', () => tbLvReq(start, async () => {
      const dev = ($('#tbLvAutoDev') || {}).value || '';
      if(!dev){ toast('当前没有可探测的直配设备'); return; }
      const idRes = await GwApi.startAutoDetect(dev);
      const id = typeof idRes === 'string' ? idRes : (idRes && (idRes.id || idRes.task_id)) || '';
      if(!id) throw new Error('后端未返回探测任务 ID');
      tbLive.autoId = id; tbLive.autoLast = null;
      if(box()) box().innerHTML = '<span class="k">已启动探测任务</span> ' + tbLvEsc(id) + '，等待结果…';
      let tries = 0;
      if(tbLive.autoTimer) clearInterval(tbLive.autoTimer);
      tbLive.autoTimer = setInterval(async () => {
        tries++;
        try{
          const r = await GwApi.getAutoDetectResult(tbLive.autoId);
          tbLive.autoLast = r || null;
          renderAuto(r);
          if(!r || r.status !== 'running' || tries > 120){ clearInterval(tbLive.autoTimer); tbLive.autoTimer = 0; }
        }catch(e){ clearInterval(tbLive.autoTimer); tbLive.autoTimer = 0; toast('查询探测结果失败：' + ((e && e.message) || '未知错误')); }
      }, 700);
    }));
    const stop = $('#tbLvAutoStop');
    if(stop) stop.addEventListener('click', () => tbLvReq(stop, async () => {
      if(!tbLive.autoId){ toast('当前没有运行中的探测任务'); return; }
      await GwApi.stopAutoDetect(tbLive.autoId);
      toast('已请求中止探测任务');
    }));
    const rf = $('#tbLvAutoRefresh');
    if(rf) rf.addEventListener('click', () => tbLvReq(rf, async () => {
      if(!tbLive.autoId){ toast('还没有探测任务'); return; }
      const r = await GwApi.getAutoDetectResult(tbLive.autoId);
      tbLive.autoLast = r || null; renderAuto(r);
    }));
  }
  if(id === 'slavescan'){
    const go = $('#tbLvSlaveGo');
    if(go) go.addEventListener('click', () => tbLvReq(go, async () => {
      const bus = ($('#tbLvSlaveBus') || {}).value || '';
      const from = Number(($('#tbLvSlaveFrom') || {}).value), to = Number(($('#tbLvSlaveTo') || {}).value);
      const timeout = Number(($('#tbLvSlaveTimeout') || {}).value), gap = Number(($('#tbLvSlaveGap') || {}).value);
      if(!bus){ toast('请选择目标总线'); return; }
      if(!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to > 247 || to < from){ toast('从站地址范围需在 1~247 且结束 >= 起始'); return; }
      const box = $('#tbLvSlaveOut'); if(box) box.innerHTML = `<span class="k">正在扫描 ${tbLvEsc(bus)} 从站 ${from}~${to}…</span>`;
      const list = await GwApi.scanSlaves({ bus: bus, range_start: from, range_end: to, timeout_ms: isFinite(timeout) ? timeout : 300, interval_ms: isFinite(gap) ? gap : 50 });
      const arr = Array.isArray(list) ? list : [];
      const found = arr.filter(x => x && x.responded).length;
      if(box) box.innerHTML = `<span class="k">扫描完成</span> · 共探测 ${arr.length} 个地址，在线 ${found} 个\n`
        + '<table class="fp-table" style="margin-top:6px"><thead><tr><th>从站地址</th><th>在线</th><th>应答功能码</th><th>耗时</th></tr></thead><tbody>'
        + arr.map(x => `<tr><td class="num">${tbLvEsc(String(x.slave_id))}</td><td>${x.responded ? '<span class="pt-res-ok">在线</span>' : '无应答'}</td><td>${tbLvEsc(x.func_code || '—')}</td><td>${x.latency_ms === null || x.latency_ms === undefined ? '—' : tbLvEsc(String(x.latency_ms)) + ' ms'}</td></tr>`).join('')
        + '</tbody></table>';
    }));
  }
  if(id === 'regscan'){
    const renderReg = r => {
      const box = $('#tbLvRegOut'); if(!box) return;
      if(!r){ box.innerHTML = '没有扫描结果'; return; }
      const cells = Array.isArray(r.cells) ? r.cells : [];
      box.innerHTML = `<span class="k">扫描 ${tbLvEsc(r.id || '')}</span> · 总线 ${tbLvEsc(r.bus || '')} · 从站 ${tbLvEsc(String(r.slave_id))} · ${tbLvEsc(r.reg_type || '')} ${tbLvEsc(String(r.start_addr))}~${tbLvEsc(String(r.end_addr))} · 状态 ${tbLvEsc(r.status || '')} · 进度 ${tbLvEsc(String(r.progress || 0))}% · 有应答 ${tbLvEsc(String(r.responded || 0))}/${tbLvEsc(String(r.total || cells.length))}\n`
        + '<table class="fp-table" style="margin-top:6px"><thead><tr><th>地址</th><th>存在</th><th>值</th><th>功能码</th><th>错误</th></tr></thead><tbody>'
        + cells.map(c => `<tr><td class="num">${tbLvEsc(String(c.address))}</td><td>${c.responded ? '<span class="pt-res-ok">是</span>' : '否'}</td><td class="num">${c.value === null || c.value === undefined ? '—' : tbLvEsc(String(c.value))}</td><td>${c.func_code === null || c.func_code === undefined ? '—' : tbLvEsc(String(c.func_code))}</td><td>${tbLvEsc(c.error || '')}</td></tr>`).join('')
        + '</tbody></table>';
    };
    const go = $('#tbLvRegGo');
    if(go) go.addEventListener('click', () => tbLvReq(go, async () => {
      const bus = ($('#tbLvRegBus') || {}).value || '';
      const slave = Number(($('#tbLvRegSlave') || {}).value);
      const regType = ($('#tbLvRegType') || {}).value || 'holding';
      const from = Number(($('#tbLvRegFrom') || {}).value), to = Number(($('#tbLvRegTo') || {}).value);
      const timeout = Number(($('#tbLvRegTimeout') || {}).value), gap = Number(($('#tbLvRegGap') || {}).value);
      if(!bus){ toast('请选择目标总线'); return; }
      if(!Number.isInteger(slave)){ toast('从站地址必须是整数'); return; }
      if(!Number.isInteger(from) || !Number.isInteger(to) || to < from){ toast('寄存器地址范围不合法'); return; }
      const box = $('#tbLvRegOut'); if(box) box.innerHTML = `<span class="k">正在启动寄存器扫描 ${tbLvEsc(bus)} 从站 ${slave} ${regType} ${from}~${to}…</span>`;
      const idRes = await GwApi.startRegisterScan({ bus: bus, slave_id: slave, reg_type: regType, start_addr: from, end_addr: to, timeout_ms: isFinite(timeout) ? timeout : 300, interval_ms: isFinite(gap) ? gap : 50 });
      const id = typeof idRes === 'string' ? idRes : '';
      if(!id) throw new Error('后端未返回扫描任务 ID');
      tbLive.regId = id; tbLive.regLast = null;
      let tries = 0;
      if(tbLive.regTimer) clearInterval(tbLive.regTimer);
      tbLive.regTimer = setInterval(async () => {
        tries++;
        try{
          const r = await GwApi.getRegisterScan(tbLive.regId);
          tbLive.regLast = r || null;
          renderReg(r);
          if(!r || r.status !== 'running' || tries > 200){ clearInterval(tbLive.regTimer); tbLive.regTimer = 0; }
        }catch(e){ clearInterval(tbLive.regTimer); tbLive.regTimer = 0; toast('查询寄存器扫描失败：' + ((e && e.message) || '未知错误')); }
      }, 700);
    }));
    const sug = $('#tbLvRegSuggest');
    if(sug) sug.addEventListener('click', () => tbLvReq(sug, async () => {
      if(!tbLive.regId){ toast('请先完成一次寄存器扫描'); return; }
      const list = await GwApi.generateRegisterSuggestions(tbLive.regId);
      const arr = Array.isArray(list) ? list : [];
      const box = $('#tbLvRegOut');
      if(box) box.insertAdjacentHTML('beforeend', `<div class="fp-hint" style="margin-top:8px"><b>点位建议</b>（${arr.length} 条）</div>` + (arr.length
        ? '<table class="fp-table"><thead><tr><th>建议 ID</th><th>名称</th><th>起始地址</th><th>数量</th></tr></thead><tbody>' + arr.map(p => `<tr><td>${tbLvEsc(p.id || '')}</td><td>${tbLvEsc(p.name || '')}</td><td>${tbLvEsc(p.address || '')}</td><td>${tbLvEsc(String(p.address_num || ''))}</td></tr>`).join('') + '</tbody></table>'
        : '<div class="fp-empty">没有可建议的连续地址</div>'));
    }));
  }
  if(id === 'capture'){
    const capBox = () => $('#tbLvCapOut');
    const loadCap = async () => {
      const limit = Number(($('#tbLvCapLimit') || {}).value || 50);
      const list = await GwApi.getProtocolPackets({ limit: isFinite(limit) ? limit : 50 });
      const arr = Array.isArray(list) ? list : [];
      const box = capBox(); if(!box) return;
      box.innerHTML = arr.length
        ? `<table class="fp-table"><thead><tr><th>时间</th><th>方向</th><th>设备</th><th>总线</th><th>HEX</th><th>解析</th></tr></thead><tbody>`
          + arr.map(p => `<tr><td style="white-space:nowrap">${tbLvFmtTs(p.time_ms)}</td><td>${tbLvEsc(p.direction || '')}</td><td>${tbLvEsc(p.device_name || p.device_id || '—')}</td><td>${tbLvEsc(p.bus || '')}</td><td class="mono" style="max-width:200px;word-break:break-all">${tbLvEsc(String(p.hex || '').slice(0, 120))}</td><td>${tbLvEsc(String(p.parsed || '').slice(0, 100))}</td></tr>`).join('')
          + '</tbody></table>'
        : '<div class="fp-empty">暂无抓包帧（总线上还没有收发流量，或缓存已清空）</div>';
    };
    const loadBtn = $('#tbLvCapLoad');
    if(loadBtn) loadBtn.addEventListener('click', () => tbLvReq(loadBtn, loadCap));
    const clearBtn = $('#tbLvCapClear');
    if(clearBtn) clearBtn.addEventListener('click', () => tbLvReq(clearBtn, async () => {
      if(!confirm('确定清空抓包缓存？')) return;
      await GwApi.clearProtocolPackets();
      toast('抓包缓存已清空');
      await loadCap();
    }));
    const sessSel = $('#tbLvReplaySess');
    let sessions = [];
    const loadSessions = async () => {
      if(!sessSel) return;
      const list = await GwApi.getReplaySessions();
      sessions = Array.isArray(list) ? list : [];
      sessSel.innerHTML = sessions.length
        ? sessions.map(s => `<option value="${tbLvEsc(s.id || '')}">${tbLvEsc((s.name || s.id || '') + ' · ' + (s.device_name || '') + ' · ' + (s.packet_count || (s.packets || []).length) + ' 帧')}</option>`).join('')
        : '<option value="">暂无回放会话（web.demo_replay_sessions 默认关闭）</option>';
    };
    tbLvReq(null, loadSessions).catch(() => {});
    const rLoad = $('#tbLvReplayLoad');
    if(rLoad) rLoad.addEventListener('click', () => tbLvReq(rLoad, loadSessions));
    const rGo = $('#tbLvReplayGo');
    if(rGo) rGo.addEventListener('click', () => tbLvReq(rGo, async () => {
      const id = (sessSel || {}).value || '';
      const bus = ($('#tbLvReplayBus') || {}).value || '';
      const timeout = Number(($('#tbLvReplayTimeout') || {}).value || 1500);
      const gap = Number(($('#tbLvReplayGap') || {}).value || 200);
      const stopOn = !!($('#tbLvReplayStop') || {}).checked;
      if(!id){ toast('请选择回放会话'); return; }
      if(!bus){ toast('请选择目标总线'); return; }
      if(!confirm('确定向总线「' + bus + '」真实回放会话「' + id + '」？会逐帧下发请求并对比响应，请先暂停该总线采集。')) return;
      const box = $('#tbLvReplayOut'); if(box) box.innerHTML = '<span class="k">正在回放 ' + tbLvEsc(id) + ' 到 ' + tbLvEsc(bus) + '…</span>';
      const r = await GwApi.executeReplaySession(id, { bus: bus, timeout_ms: isFinite(timeout) ? timeout : 1500, interval_ms: isFinite(gap) ? gap : 200, stop_on_mismatch: stopOn });
      const rs = (r && Array.isArray(r.results)) ? r.results : [];
      if(box) box.innerHTML = `<span class="k">终态</span> ${tbLvEsc(r.terminal || '')} · 计划 ${tbLvEsc(String(r.planned || 0))} 帧 · 实际 ${tbLvEsc(String(r.total || rs.length))} 帧 · 一致 <span class="pt-res-ok">${tbLvEsc(String(r.match || 0))}</span> · 不一致 <span class="pt-res-warn">${tbLvEsc(String(r.mismatch || 0))}</span> · 失败 <span class="pt-res-err">${tbLvEsc(String(r.failed || 0))}</span>\n`
        + (rs.length ? '<table class="fp-table" style="margin-top:6px"><thead><tr><th>帧</th><th>请求</th><th>期望响应</th><th>实际响应</th><th>状态</th><th>耗时</th></tr></thead><tbody>'
          + rs.map(x => `<tr><td>${tbLvEsc(x.packet_id || '')}</td><td class="mono">${tbLvEsc(String(x.request_hex || '').slice(0, 60))}</td><td class="mono">${tbLvEsc(String(x.expected_response_hex || '').slice(0, 60))}</td><td class="mono">${tbLvEsc(String(x.actual_response_hex || '').slice(0, 60))}</td><td>${tbLvEsc(x.status || '')}${x.error ? ' · ' + tbLvEsc(x.error) : ''}</td><td>${tbLvEsc(String(x.latency_ms === undefined ? '—' : x.latency_ms))} ms</td></tr>`).join('')
          + '</tbody></table>' : '');
    }));
    const rDel = $('#tbLvReplayDel');
    if(rDel) rDel.addEventListener('click', () => tbLvReq(rDel, async () => {
      const id = (sessSel || {}).value || '';
      if(!id){ toast('请选择要删除的会话'); return; }
      if(!confirm('确定删除回放会话「' + id + '」？')) return;
      await GwApi.deleteReplaySession(id);
      toast('已删除回放会话');
      await loadSessions();
    }));
  }
  if(id === 'sim'){
    const renderStatus = st => {
      const box = $('#tbLvSimStatus');
      if(box) box.innerHTML = st
        ? `<span class="k">模拟器${st.running ? '运行中' : '已停止'}</span>${st.running ? (' · 监听 <b>' + tbLvEsc(st.listen_addr || ('127.0.0.1:' + st.port)) + '</b> · 从站 ' + tbLvEsc(String(st.slave_id || '')) + ' · 请求 ' + tbLvEsc(String(st.requests || 0)) + ' · 异常 ' + tbLvEsc(String(st.errors || 0))) : '（端口 ' + tbLvEsc(String(st.port || '')) + '）'}`
        : '未获取到模拟器状态';
    };
    const loadRegs = async () => {
      const list = await GwApi.getSimulatorRegisters();
      const arr = Array.isArray(list) ? list : [];
      const rows = $('#tbLvSimRegs');
      if(!rows) return;
      rows.innerHTML = arr.length ? arr.map(r => `<tr><td class="num">${tbLvEsc(String(r.addr))}</td><td>${tbLvEsc(r.name || '')}</td><td>${tbLvEsc(r.type || '')}</td><td>${tbLvEsc(r.unit || '—')}</td>`
        + `<td class="num">${tbLvEsc(String(r.value))}</td>`
        + `<td style="white-space:nowrap"><input class="tb-sim-val" data-addr="${tbLvEsc(String(r.addr))}" value="${tbLvEsc(String(r.value))}" style="width:72px;height:24px;margin-right:4px" inputmode="numeric" /><button class="btn-light" type="button" data-sim-set="${tbLvEsc(String(r.addr))}">设置</button></td></tr>`).join('')
        : '<tr><td colspan="6" class="fp-empty">暂无模拟寄存器</td></tr>';
    };
    const refreshAll = async () => {
      const [st] = await Promise.all([GwApi.getSimulatorStatus().catch(() => null), loadRegs().catch(() => null)]);
      renderStatus(st);
    };
    tbLvReq(null, refreshAll).catch(() => {});
    const startBtn = $('#tbLvSimStart');
    if(startBtn) startBtn.addEventListener('click', () => tbLvReq(startBtn, async () => {
      const slave = Number(($('#tbLvSimSlave') || {}).value || 1);
      const portRaw = String(($('#tbLvSimPort') || {}).value || '1502').trim();
      const port = portRaw === '' ? undefined : Number(portRaw);
      const host = ($('#tbLvSimHost') || {}).value || '127.0.0.1';
      if(!Number.isInteger(slave)){ toast('slave_id 必须是整数'); return; }
      if(port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)){ toast('端口必须是 0~65535 的整数'); return; }
      await GwApi.startSimulator({ slave_id: slave, port: port, listen_host: host });
      toast('从站模拟器已启动');
      await refreshAll();
    }));
    const stopBtn = $('#tbLvSimStop');
    if(stopBtn) stopBtn.addEventListener('click', () => tbLvReq(stopBtn, async () => {
      if(!confirm('确定停止从站模拟器？监听端口将被释放。')) return;
      await GwApi.stopSimulator();
      toast('从站模拟器已停止');
      await refreshAll();
    }));
    const rf = $('#tbLvSimRefresh');
    if(rf) rf.addEventListener('click', () => tbLvReq(rf, refreshAll));
    const rows = $('#tbLvSimRegs');
    if(rows) rows.addEventListener('click', e => {
      const b = e.target.closest('[data-sim-set]');
      if(!b) return;
      const addr = b.dataset.simSet;
      const inp = rows.querySelector('.tb-sim-val[data-addr="' + addr + '"]');
      const val = Number(inp ? inp.value : NaN);
      if(!isFinite(val)){ toast('寄存器值必须是整数'); return; }
      tbLvReq(b, async () => {
        await GwApi.updateSimulatorRegister(addr, val);
        toast('寄存器 ' + addr + ' 已更新为 ' + val);
        await loadRegs();
      });
    });
  }
  if(id === 'iec104'){
    const go = $('#tbLvIecGo');
    if(go) go.addEventListener('click', () => tbLvReq(go, async () => {
      const bus = ($('#tbLvIecBus') || {}).value || '';
      const raw = String(($('#tbLvIecIoas') || {}).value || '').trim();
      const ioas = raw.split(/[,\s，]+/).filter(Boolean).map(Number);
      if(!bus){ toast('请选择 IEC104 总线'); return; }
      if(!ioas.length || ioas.some(x => !Number.isInteger(x) || x < 0)){ toast('IOA 列表需为逗号分隔的非负整数'); return; }
      const tRaw = String(($('#tbLvIecTimeout') || {}).value || '').trim();
      const timeout = tRaw === '' ? undefined : Number(tRaw);
      if(timeout !== undefined && (!isFinite(timeout) || timeout < 100)){ toast('总召唤窗口需为 >=100 的毫秒数或留空'); return; }
      const box = $('#tbLvIecOut'); if(box) box.innerHTML = '<span class="k">正在总召唤读取 IOA…</span>';
      const payload = { bus: bus, ioas: ioas };
      if(timeout !== undefined) payload.timeout_ms = Math.round(timeout);
      const r = await GwApi.readIec104Ioas(payload);
      const entries = (r && Array.isArray(r.entries)) ? r.entries : [];
      const snap = (r && Array.isArray(r.snapshot)) ? r.snapshot : [];
      if(box) box.innerHTML = `<span class="k">总线</span> ${tbLvEsc(r.bus || bus)} · 来源 ${tbLvEsc(r.source || '—')} · 命中 ${entries.filter(e => e.value !== null && e.value !== undefined).length}/${entries.length} · 全站 ${snap.length} 个 IOA\n`
        + `<div class="fp-hint" style="margin-top:6px">请求 IOA 结果</div>`
        + '<table class="fp-table"><thead><tr><th>IOA</th><th>值</th><th>质量</th><th>源时标</th></tr></thead><tbody>'
        + entries.map(e => `<tr><td class="num">${tbLvEsc(String(e.address))}</td><td class="num">${e.value === null || e.value === undefined ? '未上报（null）' : tbLvEsc(String(e.value))}</td><td>${tbLvEsc(e.quality || '—')}</td><td>${e.source_ts ? tbLvEsc(tbLvFmtTs(e.source_ts)) : '—'}</td></tr>`).join('')
        + '</tbody></table>'
        + `<div class="fp-hint" style="margin-top:8px">全站快照（${snap.length} 个）</div>`
        + (snap.length ? '<table class="fp-table"><thead><tr><th>IOA</th><th>值</th><th>质量</th></tr></thead><tbody>' + snap.map(e => `<tr><td class="num">${tbLvEsc(String(e.address))}</td><td class="num">${e.value === null || e.value === undefined ? '—' : tbLvEsc(String(e.value))}</td><td>${tbLvEsc(e.quality || '—')}</td></tr>`).join('') + '</tbody></table>' : '<div class="fp-empty">本轮总召唤未返回任何 IOA</div>');
    }));
  }
}
