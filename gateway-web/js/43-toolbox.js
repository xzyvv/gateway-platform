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
