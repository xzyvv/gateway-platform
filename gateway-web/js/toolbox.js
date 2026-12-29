/* ---------- 工具箱 ---------- */
/* hint 是面板头的说明：卡片上已有名称 + 一句简介，面板头不再原样重复，
   改成「这个工具能干什么」的操作提示 */
/* 精简后的 7 个入口：删除低价值/重复的串口调试助手、端口扫描、点表导出；
   探测类的自动识别/从站扫描/寄存器扫描合并为「设备探测」，本地小工具合并为「报文解析」与「协议辅助」 */
const TB_TOOL_KEY = 'gw.toolboxTool';
const TB_LOCAL_TOOLS = [
  {id:'parse', name:'报文解析', desc:'Modbus / DL-T 645 / CJT 188 帧解析与寄存器地址、CRC16 计算', hint:'粘贴整帧逐字段拆解；同页可切换到「寄存器计算」生成地址表与请求帧 CRC', icon:'i-activity'},
  {id:'aux',   name:'协议辅助', desc:'Unix / ISO 8601 / 本地时间互转等辅助换算', hint:'改任一侧后点「转换」双向换算，另一侧自动回填', icon:'i-settings'}
];
/* P2-C：live 模式追加「后端调试」工具卡（全部走 /api/protocol-tools/* 与 /api/protocols*）；mock 模式不展示 */
const TB_LIVE_TOOLS = [
  {id:'detect',  name:'设备探测',          desc:'从站扫描、参数确认、寄存器扫描一站式完成', hint:'探测会独占总线，请先暂停目标总线采集；完成后记得恢复采集', icon:'i-search', live:true},
  {id:'pktsend', name:'报文发送',          desc:'向目标总线真实下发 HEX 帧，支持预置帧、协议诊断与字段字典', hint:'真实占用总线发送：先暂停总线采集再下发；支持预置帧、超时设置、协议诊断与字段字典', icon:'i-upload', live:true},
  {id:'capture', name:'抓包',              desc:'查看实时总线帧快照与抓包缓存管理', hint:'读取真实总线帧快照，可设置条数上限、刷新或清空缓存', icon:'i-file', live:true},
  {id:'sim',     name:'从站模拟器',        desc:'启动 Modbus TCP 从站模拟器，在线改寄存器值供外部主站读取', hint:'仅 Modbus TCP（MBAP），默认只监听 127.0.0.1；寄存器为内存态，进程重启恢复默认', icon:'i-device', live:true},
  {id:'iec104',  name:'IEC104 IOA 读取',   desc:'未建点位也可按 IOA 直接总召唤读取从站实时值', hint:'给总线 + IOA 列表直接总召唤，返回命中值与全站快照；采集中的总线会复用采集器或提示先暂停', icon:'i-activity', live:true},
  {id:'mqttcmd', name:'MQTT 反控调试',     desc:'本地注入写指令，验证 MQTT 反控契约、TTL/去重与统一写链路', hint:'仅列 writable=true 点位；自动生成 request_id / idempotency_key，可同 request_id 重发验证幂等；真实反控需 Broker ACL 放行', icon:'i-upload', live:true}
];
const TB_ORDER = ['detect','pktsend','parse','capture','sim','iec104','mqttcmd','aux'];
const tbTools = [...TB_LOCAL_TOOLS, ...(typeof GwApi !== 'undefined' && GwApi.mode === 'live' ? TB_LIVE_TOOLS : [])]
  .sort((a, b) => TB_ORDER.indexOf(a.id) - TB_ORDER.indexOf(b.id));
function tbReadLast(){
  try{
    let id = localStorage.getItem(TB_TOOL_KEY) || '';
    /* 兼容旧入口 id：自动识别/从站扫描/寄存器扫描 → 设备探测；寄存器计算 → 报文解析；时间戳转换 → 协议辅助 */
    const alias = {autodetect:'detect', slavescan:'detect', regscan:'detect', calc:'parse', time:'aux'};
    if(alias[id]) id = alias[id];
    return tbTools.some(t => t.id === id) ? id : '';
  }catch(e){ return ''; }
}
let tbCur = tbReadLast() || tbTools[0].id;
let tbCollapsed = false;
/* 合并入口后的子页签状态：报文解析(解析/寄存器计算)、设备探测(从站/参数/寄存器) */
const tbUiTabs = { parse: 'frame', detect: 'slave' };
function tbBindSimpleTabs(rootId, tabAttr, paneAttr, onPick){
  const root = document.getElementById(rootId);
  if(!root) return;
  root.addEventListener('click', e => {
    const btn = e.target.closest('[' + tabAttr + ']');
    if(!btn || !root.contains(btn)) return;
    const key = btn.getAttribute(tabAttr);
    root.querySelectorAll('[' + tabAttr + ']').forEach(b => {
      const on = b === btn;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    const scope = root.parentElement || document;
    scope.querySelectorAll('[' + paneAttr + ']').forEach(p => {
      p.hidden = p.getAttribute(paneAttr) !== key;
    });
    if(onPick) onPick(key);
  });
}
/* 工具卡片只建一次：每次点卡片都重建 6 个按钮 + 重绑 6 个 click，
   除了多余开销，还会把卡片的 hover / 焦点状态打掉 */
function tbRenderNav(){
  const host = $('#tbTools');
  if(!host) return;
  if(host.dataset.built !== '1'){
    host.innerHTML = tbTools.map(t => `
      <button class="fp-tool" data-tool="${t.id}" aria-pressed="false">
        <span class="tl-ico"><svg class="icon"><use href="#${t.icon}"/></svg></span>
        <span class="tl-name">${t.name}</span>
        <span class="tl-desc">${t.desc}</span>
      </button>`).join('');
    host.addEventListener('click', e => {
      const b = e.target.closest('[data-tool]');
      if(!b) return;
      tbCapture();                      /* 先存旧工具的输入与结果，再切 */
      if(tbCur !== b.dataset.tool) tbStopLivePolling();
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
let tbRenderSig = '';
function renderToolbox(soft){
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
    const bodyEl = $('#tbBody'); if(bodyEl){ bodyEl.innerHTML = '<div class="fp-empty">点击上方任一工具卡片，打开对应的工具面板</div>'; delete bodyEl.dataset.tool; }
    tbRenderSig = '';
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
  /* 软刷新（配置变更重绘 / 收起展开）只在工具或总线选项变化时重建面板，
     避免打断用户正在输入的焦点、滚动位置与未提交的选择 */
  const sig = [tbCur, t.live ? tbLvBusOpts() : '', t.live ? tbLvDevOpts() : ''].join('|');
  const bodyHost = $('#tbBody');
  if(soft && bodyHost && bodyHost.dataset.tool === t.id && sig === tbRenderSig){
    if(t.id === 'detect') tbResumeLivePolling();
    return;
  }
  const parseTab = tbUiTabs.parse || 'frame';
  const bodies = {
    parse: `
      <div class="tb-tabs" id="tbParseTabs" role="tablist" aria-label="协议辅助工具">
        <button type="button" class="tb-tab${parseTab === 'frame' ? ' on' : ''}" data-ptab="frame" role="tab" aria-selected="${parseTab === 'frame'}">报文解析</button>
        <button type="button" class="tb-tab${parseTab === 'calc' ? ' on' : ''}" data-ptab="calc" role="tab" aria-selected="${parseTab === 'calc'}">寄存器计算</button>
      </div>
      <div data-ppane="frame"${parseTab === 'frame' ? '' : ' hidden'}>
        <div class="fp-io">
          <div class="fld"><label>原始报文</label><textarea id="pTx" spellcheck="false">FE FE FE FE 68 10 00 43 02 52 1E 68 11 04 33 34 33 33 77 16</textarea></div>
          <div class="fld"><label>协议</label><select id="pProto"><option>DL/T 645-2007</option><option>CJ/T 188-2018</option><option>Modbus RTU</option><option>Modbus ASCII</option><option>Modbus TCP</option></select></div>
        </div>
        <div class="gw-row-mt11">
          <button class="btn-light pri" id="pGo"><svg class="icon"><use href="#i-activity"/></svg>解析</button>
          <button class="btn-light" id="pCopy"><svg class="icon"><use href="#i-copy"/></svg>复制结果</button>
        </div>
        <div class="fp-out" id="pOut" aria-live="polite">点击「解析」查看逐字段拆解结果</div>
      </div>
      <div data-ppane="calc"${parseTab === 'calc' ? '' : ' hidden'}>
        <div class="fp-frow">
          <div class="fld"><label>起始寄存器地址 (HEX)</label><input id="cAddr" value="0000" /></div>
          <div class="fld"><label>寄存器数量</label><input id="cCnt" value="10" /></div>
        </div>
        <div class="gw-row-mt11">
          <button class="btn-light pri" id="cGo"><svg class="icon"><use href="#i-grid"/></svg>计算</button>
          <button class="btn-light" id="cCopy"><svg class="icon"><use href="#i-copy"/></svg>复制结果</button>
        </div>
        <div class="fp-out" id="cOut" aria-live="polite">点击「计算」生成地址表与请求帧 CRC</div>
      </div>`,
    aux: `
      <div class="fp-frow">
        <div class="fld"><label>时间戳（Unix 秒）</label><input id="tUnix" value="1796887200" /></div>
        <div class="fld"><label>本地时间</label><input id="tLocal" value="2026-12-10 15:20:00" /></div>
      </div>
      <div class="gw-row-mt11">
        <button class="btn-light pri" id="tGo"><svg class="icon"><use href="#i-settings"/></svg>转换</button>
        <button class="btn-light" id="tCopy"><svg class="icon"><use href="#i-copy"/></svg>复制结果</button>
      </div>
      <div class="fp-out" id="tOut" aria-live="polite">点击「转换」查看两种时间格式的对应关系</div>`
  };
  if(t.live) bodies[t.id] = tbLiveBody(t.id);
  if(bodyHost){ bodyHost.innerHTML = bodies[t.id] || ''; bodyHost.dataset.tool = t.id; }
  tbRenderSig = sig;
  /* 回填上一次的输入与输出：切工具、切页回来都不再丢解析结果 / 换算结果 */
  tbRestore();
  if(t.id === 'parse'){
    tbBindSimpleTabs('tbParseTabs', 'data-ptab', 'data-ppane', key => { tbUiTabs.parse = key; });
    bindParseTool();
    bindCalcTool();
  }
  if(t.id === 'aux') bindTimeTool();
  if(t.live) tbBindLive(t.id);
}
/* 工具状态：每次切工具 / 切页都会重建 #tbBody，不保存的话解析结果、
   时间换算结果全都没了（实测切一次页从 175 字掉回 15 字占位文案）。
   做法：把每个工具当前的输入值与输出区 HTML 存进 tbState，重建后回填。
   采集时机用 #tbBody 上的事件委托（冒泡顺序保证先跑工具自己的处理器，再采集），
   这样不用在每个工具里手动调一次保存。 */
let tbState = {};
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
    const c = bytes[i++], len = bytes[i++];
    const CTRL = {'11':'读数据','12':'读后续数据','16':'写数据','08':'广播校时','91':'读数据应答','96':'写数据应答'};
    const ctl = CTRL[H(c)] || (c & 0x80 ? '从站应答' : '主站请求');
    L.push(`<span class="k">控制码 C</span> ${H(c)} (${ctl}${c & 0x40 ? ' · 异常应答' : ''})`);
    L.push(`<span class="k">数据长度 L</span> ${len}`);
    if(len === undefined || i + len + 2 > bytes.length)
      return L.concat(`<span class="k">帧截断</span>：数据长度 L=${len === undefined ? '无' : len}，后续字节不足`).join('\n');
    const dataRaw = bytes.slice(i, i + len);
    const dataVal = dataRaw.map(b => (b - 0x33) & 0xFF);
    L.push(`<span class="k">数据域(原始)</span> ${dataRaw.map(H).join(' ')}`);
    L.push(`<span class="k">数据域(减33H)</span> ${dataVal.map(H).join(' ')}`);
    i += len;
    const csPos = i;  /* 校验和下标：CS 从帧起始符 68 起累加到数据域末（不含前导 FE） */
    const cs = bytes[i++], end = bytes[i++];
    const csCalc = sum(bytes, wake.length, csPos);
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
    if(!/^[0-9A-Fa-f]*$/.test(body) || body.length < 6 || body.length % 2)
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
      /* 响应帧第 3 字节是数据字节数，长度关系为 total = 4 + byteCount；与请求帧区分 */
      const isResp = bs.length >= 5 && bs[2] === bs.length - 4 && ((fn !== 3 && fn !== 4) || bs[2] % 2 === 0);
      if(isResp){
        L.push(`<span class="k">数据字节数</span> ${H(bs[2])} (${bs[2]} 字节)`);
        L.push(`<span class="k">数据域</span> ${bs.slice(3, -1).map(H).join(' ') || '无'}`);
      }else if(bs.length < 7){
        L.push(`<span class="k">帧过短</span>：读寄存器类请求至少需要 地址+功能码+起始地址+数量+LRC（7 字节）`);
      }else{
        const start = (bs[2] << 8) | bs[3], qty = (bs[4] << 8) | bs[5];
        L.push(`<span class="k">起始地址</span> ${H(bs[2])} ${H(bs[3])} (${start} → ${REG_BASE[fn] + start})`);
        L.push(`<span class="k">读取数量</span> ${H(bs[4])} ${H(bs[5])} (${qty} 个)`);
      }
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
      if(bytes.length < 12){
        L.push(`<span class="k">帧过短</span>：MBAP 头(7)+功能码(1)+起始地址(2)+数量(2) 至少需要 12 字节`);
      }else{
        const start = (bytes[8] << 8) | bytes[9], qty = (bytes[10] << 8) | bytes[11];
        L.push(`<span class="k">起始地址</span> ${H(bytes[8])} ${H(bytes[9])} (${start})`);
        L.push(`<span class="k">读取数量</span> ${H(bytes[10])} ${H(bytes[11])} (${qty} 个)`);
      }
    }
    L.push(`<span class="k">校验</span> TCP 由底层 TCP 校验，PDU 无 CRC/LRC`);
    return L.join('\n');
  }
  const slave = bytes[0], fn = bytes[1];
  if(slave === undefined || fn === undefined) return ['<span class="k">帧过短</span>：Modbus RTU 至少需要从站 + 功能码'].join('\n');
  if(bytes.length < 4) return ['<span class="k">帧过短</span>：Modbus RTU 至少需要 从站+功能码+CRC16（4 字节）'].join('\n');
  L.push(`<span class="k">从站地址</span> ${H(slave)} (${slave}${slave === 0 ? ' · 广播' : ''})`);
  L.push(`<span class="k">功能码</span> ${H(fn)} (${FN[fn & 0x7F] || '未知'}${fn & 0x80 ? ' · 异常应答' : ''})`);
  if(fn & 0x80){
    L.push(`<span class="k">异常码</span> ${bytes[2]===undefined?'无':H(bytes[2])}`);
  }else if(fn === 1 || fn === 2 || fn === 3 || fn === 4){
    /* 响应帧第 3 字节是数据字节数，长度关系为 total = 5 + byteCount；
       必须优先于请求布局判定，否则合法响应会被误读成起始地址/数量 */
    const isResp = bytes.length >= 5 && bytes[2] === bytes.length - 5 && ((fn !== 3 && fn !== 4) || bytes[2] % 2 === 0);
    if(isResp){
      L.push(`<span class="k">数据字节数</span> ${H(bytes[2])} (${bytes[2]} 字节)`);
      L.push(`<span class="k">数据域</span> ${bytes.slice(3, -2).map(H).join(' ') || '无'}`);
    }else if(bytes.length < 8){
      L.push(`<span class="k">帧过短</span>：读寄存器类请求至少需要 从站+功能码+起始地址(2)+数量(2)+CRC16(2)（8 字节）`);
    }else{
      const start = (bytes[2] << 8) | bytes[3], qty = (bytes[4] << 8) | bytes[5];
      L.push(`<span class="k">起始地址</span> ${H(bytes[2])} ${H(bytes[3])} (${start} → ${REG_BASE[fn] + start})`);
      L.push(`<span class="k">读取数量</span> ${H(bytes[4])} ${H(bytes[5])} (${qty} 个)`);
    }
  }else if(fn === 5 || fn === 6){
    if(bytes.length < 8) L.push(`<span class="k">帧过短</span>：写单寄存器类请求至少需要 从站+功能码+地址(2)+值(2)+CRC16(2)（8 字节）`);
    else{
      const addr = (bytes[2] << 8) | bytes[3], val = (bytes[4] << 8) | bytes[5];
      L.push(`<span class="k">地址</span> ${H(bytes[2])} ${H(bytes[3])} (${addr})`);
      L.push(`<span class="k">写入值</span> ${H(bytes[4])} ${H(bytes[5])} (${val})`);
    }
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
  'DL/T 645-2007':'FE FE FE FE 68 10 00 43 02 52 1E 68 11 04 33 34 33 33 77 16',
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
    const crc = crc16Modbus(frameHex);
    /* Modbus RTU 线上字节序为低字节在前，直接显示整数十六进制会写反 */
    const crcWire = hexByte(crc & 0xFF) + ' ' + hexByte(crc >> 8);
    $('#cOut').innerHTML = rows.join('\n')
      + `\n<span class="k">请求帧</span> ${frameHex} ${crcWire}`
      + `\n<span class="k">CRC16</span> ${crcWire} <span class="k">(低字节在前 · 从站 01 · 功能码 03)</span>`;
  });
}
/* 收起面板：保留当前工具和标题栏，只隐藏正文；再次点击「展开」或点工具卡恢复。
   不再调用 scrollIntoView —— 面板收起后列表本来就在视口内，
   强行滚动会连带外层页面跳一下（切换工具时同理）。 */
if($('#tbCollapse')) $('#tbCollapse').addEventListener('click', () => {
  tbCapture();
  tbCollapsed = !tbCollapsed;
  renderToolbox(true);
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
const tbLive = { autoTimer: 0, regTimer: 0, autoId: '', regId: '', autoLast: null, regLast: null, autoRunning: false, regRunning: false, autoTries: 0, regTries: 0, autoGen: 0, regGen: 0, bound: false };
function tbLvEsc(v){
  if(typeof escHtml === 'function') return escHtml(v == null ? '' : String(v));
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
/* 轮询结果内容未变化时不重写结果区 DOM，避免 700ms 一次整表重建打断用户选中/滚动 */
function tbSetHtml(el, html){
  if(!el) return false;
  if(el._gwHtml === html) return false;
  el._gwHtml = html;
  el.innerHTML = html;
  return true;
}
function tbLvCfg(){
  return (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getRemoteConfig) ? (GwLiveBridge.getRemoteConfig() || {}) : {};
}
function tbLvPausedSet(){
  return (typeof GwLiveBridge !== 'undefined' && GwLiveBridge.getPausedBuses) ? GwLiveBridge.getPausedBuses() : new Set();
}
function tbLvBusList(protoFilter){
  const cfg = tbLvCfg();
  const paused = tbLvPausedSet();
  const buses = Array.isArray(cfg.buses) ? cfg.buses : [];
  let list = buses.length
    ? buses.map(b => ({ name: b.port_name || '', proto: String(b.protocol || '').toLowerCase(),
        label: (b.port_name || '') + ' · ' + (b.protocol || '') + (b.tcp_addr ? ' ' + b.tcp_addr : '') }))
    : Object.keys(channelConfigs).filter(k => k.indexOf('__') !== 0).map(k => ({ name: k, proto: '', label: k + ' · ' + ((channelConfigs[k] || {}).proto || '') }));
  if(protoFilter && buses.length) list = list.filter(b => b.proto === protoFilter);
  list.forEach(b => { if(paused.has(b.name)) b.label += ' · 已暂停'; });
  return list;
}
function tbLvBusOpts(sel, protoFilter){
  const list = tbLvBusList(protoFilter);
  if(!list.length) return '<option value="">' + (protoFilter ? '（当前没有 ' + tbLvEsc(protoFilter.toUpperCase()) + ' 总线）' : '（当前没有可用总线）') + '</option>';
  return list.map(b => `<option value="${tbLvEsc(b.name)}"${sel === b.name ? ' selected' : ''}>${tbLvEsc(b.label)}</option>`).join('');
}
function tbLvSyncBusLabels(){
  const byName = new Map(tbLvBusList().map(b => [b.name, b.label]));
  $$('#tbBody select').forEach(sel => {
    Array.from(sel.options || []).forEach(opt => {
      if(byName.has(opt.value)) opt.textContent = byName.get(opt.value);
    });
  });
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
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
function tbLiveBody(id){
  if(id === 'mqttcmd') return mqttCmdToolBody();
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
      <div class="gw-row">
        <button class="btn-light pri" id="tbLvPktSend" type="button">真实下发</button>
        <button class="btn-light" id="tbLvPauseBus" type="button" title="暂停目标总线采集以释放总线租约（POST /api/buses/:name/pause）">暂停所选总线</button>
        <button class="btn-light" id="tbLvResumeBus" type="button" title="恢复目标总线采集（POST /api/buses/:name/resume）">恢复所选总线</button>
        <button class="btn-light" id="tbLvDiagGo" type="button" title="对所选协议的运行实例执行协议诊断">协议诊断</button>
        <button class="btn-light" id="tbLvFieldsGo" type="button" title="读取后端点位字段字典">字段字典</button>
        <button class="btn-light" id="tbLvPktReload" type="button">刷新预置</button>
      </div>
      <div class="fp-out" id="tbLvPktOut">等待操作：下发会真实占用总线并向设备发帧；若总线在采集中会返回 bus_busy，请先暂停所选总线。</div>`;
  }
  if(id === 'detect'){
    const tab = tbUiTabs.detect || 'slave';
    const on = (k) => tab === k ? ' on' : '';
    const hide = (k) => tab === k ? '' : ' hidden';
    return `
      <div class="tb-tabs" id="tbDetectTabs" role="tablist" aria-label="设备探测步骤">
        <button type="button" class="tb-tab${on('slave')}" data-dtab="slave" role="tab" aria-selected="${tab === 'slave'}">① 从站扫描</button>
        <button type="button" class="tb-tab${on('auto')}" data-dtab="auto" role="tab" aria-selected="${tab === 'auto'}">② 参数确认</button>
        <button type="button" class="tb-tab${on('reg')}" data-dtab="reg" role="tab" aria-selected="${tab === 'reg'}">③ 寄存器扫描</button>
      </div>
      <div data-dpane="slave"${hide('slave')}>
        <div class="fp-frow">
          <div class="fld"><label>目标总线（port_name）</label><select id="tbLvSlaveBus">${tbLvBusOpts()}</select></div>
          <div class="fld"><label>起始从站地址 (1~247)</label><input id="tbLvSlaveFrom" value="1" inputmode="numeric" /></div>
          <div class="fld"><label>结束从站地址 (1~247)</label><input id="tbLvSlaveTo" value="5" inputmode="numeric" /></div>
          <div class="fld"><label>单地址超时 (ms)</label><input id="tbLvSlaveTimeout" value="300" inputmode="numeric" /></div>
          <div class="fld"><label>探测间隔 (ms)</label><input id="tbLvSlaveGap" value="50" inputmode="numeric" /></div>
        </div>
        <div class="gw-row">
          <button class="btn-light pri" id="tbLvSlaveGo" type="button">开始扫描</button>
        </div>
        <div class="fp-out" id="tbLvSlaveOut">逐地址发 FC03 只读探活帧；异常帧也算在线（设备有应答）。扫描会独占总线，请先暂停该总线采集。</div>
      </div>
      <div data-dpane="auto"${hide('auto')}>
        <div class="fp-frow">
          <div class="fld"><label>目标设备（来自当前配置）</label><select id="tbLvAutoDev">${tbLvDevOpts()}</select></div>
        </div>
        <div class="gw-row">
          <button class="btn-light pri" id="tbLvAutoStart" type="button">开始参数确认</button>
          <button class="btn-light" id="tbLvAutoStop" type="button" title="中止运行中的探测任务">中止探测</button>
          <button class="btn-light" id="tbLvAutoRefresh" type="button">刷新结果</button>
        </div>
        <div class="fp-out" id="tbLvAutoOut">开始后逐项发只读帧判定连通性 / 从站地址 / 功能码 / 响应耗时 / 字节序。</div>
      </div>
      <div data-dpane="reg"${hide('reg')}>
        <div class="fp-frow">
          <div class="fld"><label>目标总线</label><select id="tbLvRegBus">${tbLvBusOpts()}</select></div>
          <div class="fld"><label>从站地址</label><input id="tbLvRegSlave" value="1" inputmode="numeric" /></div>
          <div class="fld"><label>寄存器类型</label><select id="tbLvRegType"><option value="holding">保持寄存器 holding</option><option value="input">输入寄存器 input</option><option value="coils">线圈 coils</option><option value="discrete">离散输入 discrete</option></select></div>
          <div class="fld"><label>起始地址</label><input id="tbLvRegFrom" value="0" inputmode="numeric" /></div>
          <div class="fld"><label>结束地址</label><input id="tbLvRegTo" value="5" inputmode="numeric" /></div>
          <div class="fld"><label>单地址超时 (ms)</label><input id="tbLvRegTimeout" value="300" inputmode="numeric" /></div>
          <div class="fld"><label>探测间隔 (ms)</label><input id="tbLvRegGap" value="50" inputmode="numeric" /></div>
        </div>
        <div class="gw-row">
          <button class="btn-light pri" id="tbLvRegGo" type="button">开始扫描</button>
          <button class="btn-light" id="tbLvRegRefresh" type="button" title="重新读取最近一次寄存器扫描的结果">刷新结果</button>
          <button class="btn-light" id="tbLvRegSuggest" type="button" title="对最近一次完成的扫描生成点位建议">生成点位建议</button>
        </div>
        <div class="fp-out" id="tbLvRegOut">逐地址探测指定寄存器区；异常帧（非法地址）不算存在。需先暂停该总线采集。</div>
      </div>`;
  }
  if(id === 'capture'){
    return `
      <div class="fp-frow">
        <div class="fld"><label>帧列表条数上限</label><input id="tbLvCapLimit" value="50" inputmode="numeric" class="gw-maxw120" /></div>
        <div class="fld gw-flex-end">
          <button class="btn-light pri" id="tbLvCapLoad" type="button">刷新抓包</button>
          <button class="btn-light danger" id="tbLvCapClear" type="button">清空抓包缓存</button>
        </div>
      </div>
      <div class="fp-out gw-maxh280" id="tbLvCapOut">点击「刷新抓包」读取当前总线帧快照。</div>`;
  }
  if(id === 'sim'){
    return `
      <div class="fp-frow">
        <div class="fld"><label>从站地址 slave_id</label><input id="tbLvSimSlave" value="1" inputmode="numeric" /></div>
        <div class="fld"><label>监听端口（0 = 系统分配）</label><input id="tbLvSimPort" value="1502" inputmode="numeric" /></div>
        <div class="fld"><label>监听地址</label><select id="tbLvSimHost"><option value="127.0.0.1">127.0.0.1（仅本机）</option><option value="0.0.0.0">0.0.0.0（对外暴露）</option></select></div>
      </div>
      <div class="gw-row">
        <button class="btn-light pri" id="tbLvSimStart" type="button">启动模拟器</button>
        <button class="btn-light danger" id="tbLvSimStop" type="button">停止模拟器</button>
        <button class="btn-light" id="tbLvSimRefresh" type="button">刷新状态</button>
      </div>
      <div class="fp-out" id="tbLvSimStatus">正在读取模拟器状态…</div>
      <div class="fp-tbl-scroll gw-mt10"><table class="fp-table"><thead><tr><th>地址</th><th>名称</th><th>类型</th><th>单位</th><th>当前值</th><th>修改</th></tr></thead><tbody id="tbLvSimRegs"><tr><td colspan="6" class="fp-empty">加载中…</td></tr></tbody></table></div>`;
  }
  if(id === 'iec104'){
    return `
      <div class="fp-frow">
        <div class="fld"><label>目标总线（IEC104）</label><select id="tbLvIecBus">${tbLvBusOpts('', 'iec104')}</select></div>
        <div class="fld"><label>IOA 列表（逗号分隔，最多 256 个）</label><input id="tbLvIecIoas" value="100,101" placeholder="如 100,101,200" /></div>
        <div class="fld"><label>总召唤窗口 (ms，可选)</label><input id="tbLvIecTimeout" placeholder="留空用总线超时" inputmode="numeric" /></div>
      </div>
      <div class="gw-row">
        <button class="btn-light pri" id="tbLvIecGo" type="button">按 IOA 直读</button>
      </div>
      <div class="fp-out gw-maxh280" id="tbLvIecOut">向 IEC104 从站发总召唤，返回目标 IOA 命中值与全站快照；总线在采集时会复用采集器或提示先暂停采集。</div>`;
  }
  return '';
}
async function tbLvReq(btn, fn){
  if(btn && btn.disabled) return;
  if(btn) btn.disabled = true;
  try{ await fn(); }
  catch(err){ toast((err && err.message) || '请求失败'); }
  finally{
    if(btn && document.body.contains(btn)) btn.disabled = false;
    /* 异步完成后的输出不在点击瞬间的 tbCapture 中，补一次快照保证切页/切工具回来结果仍在 */
    if(typeof tbCapture === 'function') tbCapture();
  }
}
function tbRenderAutoResult(r){
  const el = $('#tbLvAutoOut'); if(!el) return;
  if(!r){ tbSetHtml(el, '没有探测结果'); return; }
  const steps = Array.isArray(r.steps) ? r.steps : [];
  tbSetHtml(el, `<span class="k">${tbLvEsc(r.device_name || r.device_id || '')}</span> · 总线 ${tbLvEsc(r.bus || '')} · 从站 ${tbLvEsc(String(r.slave_id))} · 状态 ${tbLvEsc(r.status || '')} · 进度 ${tbLvEsc(String(r.progress || 0))}%\n`
    + '<table class="fp-table gw-mt6"><thead><tr><th>探测项</th><th>值</th><th>状态</th><th>说明</th></tr></thead><tbody>'
    + steps.map(s => `<tr><td>${tbLvEsc(s.param || '')}</td><td>${tbLvEsc(s.value || '—')}</td><td>${tbLvEsc(s.status || '')}</td><td>${tbLvEsc(s.detail || '')}</td></tr>`).join('')
    + '</tbody></table>');
}
function tbRenderRegResult(r){
  const box = $('#tbLvRegOut'); if(!box) return;
  if(!r){ tbSetHtml(box, '没有扫描结果'); return; }
  const cells = Array.isArray(r.cells) ? r.cells : [];
  tbSetHtml(box, `<span class="k">扫描 ${tbLvEsc(r.id || '')}</span> · 总线 ${tbLvEsc(r.bus || '')} · 从站 ${tbLvEsc(String(r.slave_id))} · ${tbLvEsc(r.reg_type || '')} ${tbLvEsc(String(r.start_addr))}~${tbLvEsc(String(r.end_addr))} · 状态 ${tbLvEsc(r.status || '')} · 进度 ${tbLvEsc(String(r.progress || 0))}% · 有应答 ${tbLvEsc(String(r.responded || 0))}/${tbLvEsc(String(r.total || cells.length))}\n`
    + '<table class="fp-table gw-mt6"><thead><tr><th>地址</th><th>存在</th><th>值</th><th>功能码</th><th>错误</th></tr></thead><tbody>'
    + cells.map(c => `<tr><td class="num">${tbLvEsc(String(c.address))}</td><td>${c.responded ? '<span class="pt-res-ok">是</span>' : '否'}</td><td class="num">${c.value === null || c.value === undefined ? '—' : tbLvEsc(String(c.value))}</td><td>${c.func_code === null || c.func_code === undefined ? '—' : tbLvEsc(String(c.func_code))}</td><td>${tbLvEsc(c.error || '')}</td></tr>`).join('')
    + '</tbody></table>');
}
/* 仅在真正切换工具 / 离开工具箱页 / 页面隐藏时停止轮询；保留任务 ID 与上次结果，
   回到工具箱时可由 tbResumeLivePolling() 恢复，避免重绘把进行中的任务杀掉。 */
function tbStopLivePolling(){
  tbLive.autoGen = (tbLive.autoGen || 0) + 1;
  tbLive.regGen = (tbLive.regGen || 0) + 1;
  if(tbLive.autoTimer){ clearTimeout(tbLive.autoTimer); tbLive.autoTimer = 0; }
  if(tbLive.regTimer){ clearTimeout(tbLive.regTimer); tbLive.regTimer = 0; }
}
function tbStartAutoPolling(){
  if(tbLive.autoTimer || !tbLive.autoId || !tbLive.autoRunning) return;
  const gen = tbLive.autoGen = (tbLive.autoGen || 0) + 1;
  const poll = async () => {
    if(gen !== tbLive.autoGen) return;
    try{
      const r = await GwApi.getAutoDetectResult(tbLive.autoId);
      if(gen !== tbLive.autoGen) return;
      tbLive.autoTries = 0;
      tbLive.autoLast = r || null;
      tbRenderAutoResult(r);
      if(!r || r.status !== 'running'){
        tbLive.autoRunning = false;
        if(tbLive.autoTimer){ clearTimeout(tbLive.autoTimer); tbLive.autoTimer = 0; }
        return;
      }
    }catch(e){
      if(gen !== tbLive.autoGen) return;
      tbLive.autoTries = (tbLive.autoTries || 0) + 1;
      /* 短暂网络抖动/后端重启：先重试 2 次，避免一次失败就永久停止轮询 */
      if(tbLive.autoTries <= 2){
        const box = $('#tbLvAutoOut');
        if(box) box.innerHTML = '<span class="k">查询探测结果暂时失败，正在重试（' + tbLive.autoTries + '/2）…</span>';
        tbLive.autoTimer = setTimeout(poll, 1500);
        return;
      }
      tbLive.autoRunning = false;
      if(tbLive.autoTimer){ clearTimeout(tbLive.autoTimer); tbLive.autoTimer = 0; }
      const msg = (e && e.message) || '未知错误';
      const box = $('#tbLvAutoOut');
      if(box) box.innerHTML = '<span class="k">查询探测结果失败</span>：' + tbLvEsc(msg) + '\n可点「刷新结果」重试；若任务仍在运行会自动恢复轮询。';
      toast('查询探测结果失败：' + msg);
      return;
    }
    if(gen !== tbLive.autoGen || !tbLive.autoRunning) return;
    tbLive.autoTimer = setTimeout(poll, 700);
  };
  tbLive.autoTimer = setTimeout(poll, 700);
}
function tbStartRegPolling(){
  if(tbLive.regTimer || !tbLive.regId || !tbLive.regRunning) return;
  const gen = tbLive.regGen = (tbLive.regGen || 0) + 1;
  const poll = async () => {
    if(gen !== tbLive.regGen) return;
    try{
      const r = await GwApi.getRegisterScan(tbLive.regId);
      if(gen !== tbLive.regGen) return;
      tbLive.regTries = 0;
      tbLive.regLast = r || null;
      tbRenderRegResult(r);
      if(!r || r.status !== 'running'){
        tbLive.regRunning = false;
        if(tbLive.regTimer){ clearTimeout(tbLive.regTimer); tbLive.regTimer = 0; }
        return;
      }
    }catch(e){
      if(gen !== tbLive.regGen) return;
      tbLive.regTries = (tbLive.regTries || 0) + 1;
      if(tbLive.regTries <= 2){
        const box = $('#tbLvRegOut');
        if(box) box.innerHTML = '<span class="k">查询寄存器扫描暂时失败，正在重试（' + tbLive.regTries + '/2）…</span>';
        tbLive.regTimer = setTimeout(poll, 1500);
        return;
      }
      tbLive.regRunning = false;
      if(tbLive.regTimer){ clearTimeout(tbLive.regTimer); tbLive.regTimer = 0; }
      const msg = (e && e.message) || '未知错误';
      const box = $('#tbLvRegOut');
      if(box) box.innerHTML = '<span class="k">查询寄存器扫描失败</span>：' + tbLvEsc(msg) + '\n可点「刷新结果」重试；若任务仍在运行会自动恢复轮询。';
      toast('查询寄存器扫描失败：' + msg);
      return;
    }
    if(gen !== tbLive.regGen || !tbLive.regRunning) return;
    tbLive.regTimer = setTimeout(poll, 700);
  };
  tbLive.regTimer = setTimeout(poll, 700);
}
function tbResumeLivePolling(){
  if(typeof curPage !== 'undefined' && curPage !== 'toolbox') return;
  if(document.hidden) return;
  if(tbCur !== 'detect') return;
  if(tbLive.autoId && tbLive.autoRunning){
    if(!tbLive.autoTimer && tbLive.autoLast) tbRenderAutoResult(tbLive.autoLast);
    tbStartAutoPolling();
  }
  if(tbLive.regId && tbLive.regRunning){
    if(!tbLive.regTimer && tbLive.regLast) tbRenderRegResult(tbLive.regLast);
    tbStartRegPolling();
  }
}
document.addEventListener('visibilitychange', () => {
  if(document.hidden) tbStopLivePolling();
  else tbResumeLivePolling();
});
function tbBindLive(id){
  if(id === 'mqttcmd'){ mqttCmdToolBind(); return; }
  if(id === 'pktsend'){
    const loadPresets = () => {
      const sel = $('#tbLvPreset');
      if(!sel) return;
      GwApi.getProtocolPresets().then(list => {
        const arr = Array.isArray(list) ? list : [];
        sel.innerHTML = (arr.length ? arr : []).map((p, i) => `<option value="${i}">${tbLvEsc(p.name || p.hex || '')} · ${tbLvEsc(p.hex || '')}</option>`).join('') || '<option value="">无预置（可手动输入 HEX）</option>';
        sel._list = arr;
        /* 仅当输入框为空或仍是初始占位帧时才填入首个预置；保留用户恢复/手写的报文 */
        if(arr.length){ const hx = $('#tbLvPktHex'); if(hx && (!hx.value.trim() || hx.value === '01 03 00 00 00 02')) hx.value = arr[0].hex || hx.value; }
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
      sel.innerHTML = arr.map(p => `<option value="${tbLvEsc(p.name || '')}">${tbLvEsc((p.label || p.name || '') + ' (' + (p.name || '') + ')')}</option>`).join('') || '<option value="s7comm">s7comm</option><option value="bacnet">bacnet</option>';
    }).catch(() => { const sel = $('#tbLvDiagProto'); if(sel) sel.innerHTML = '<option value="s7comm">s7comm</option><option value="bacnet">bacnet</option>'; });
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
      /* 同步暂停集合并刷新总线下拉标签，避免下拉仍显示未暂停而与南向页/实际状态不一致 */
      if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.refreshStatus) await GwLiveBridge.refreshStatus().catch(() => {});
      tbLvSyncBusLabels();
      toast('已暂停总线采集：' + bus);
      const box = out(); if(box) box.innerHTML = '<span class="k">已暂停总线</span> ' + tbLvEsc(bus) + '（可重新下发测试；完成后点恢复）';
    }));
    const resume = $('#tbLvResumeBus');
    if(resume) resume.addEventListener('click', () => tbLvReq(resume, async () => {
      const bus = ($('#tbLvBus') || {}).value || '';
      if(!bus){ toast('请选择总线'); return; }
      await GwApi.resumeBus(bus);
      if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.refreshStatus) await GwLiveBridge.refreshStatus().catch(() => {});
      tbLvSyncBusLabels();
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
  if(id === 'detect'){
    tbBindSimpleTabs('tbDetectTabs', 'data-dtab', 'data-dpane', key => { tbUiTabs.detect = key; });
  }
  if(id === 'detect'){
    const start = $('#tbLvAutoStart');
    if(start) start.addEventListener('click', () => tbLvReq(start, async () => {
      const dev = ($('#tbLvAutoDev') || {}).value || '';
      if(!dev){ toast('当前没有可探测的直配设备'); return; }
      const idRes = await GwApi.startAutoDetect(dev);
      const id = typeof idRes === 'string' ? idRes : (idRes && (idRes.id || idRes.task_id)) || '';
      if(!id) throw new Error('后端未返回探测任务 ID');
      tbLive.autoId = id; tbLive.autoLast = null; tbLive.autoRunning = true; tbLive.autoTries = 0;
      if(tbLive.autoTimer){ clearInterval(tbLive.autoTimer); tbLive.autoTimer = 0; }
      const box = $('#tbLvAutoOut');
      if(box) box.innerHTML = '<span class="k">已启动探测任务</span> ' + tbLvEsc(id) + '，等待结果…';
      tbStartAutoPolling();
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
      tbLive.autoLast = r || null; tbRenderAutoResult(r);
      /* 轮询因失败停掉但后端任务仍在跑：手动刷新成功后自动恢复轮询 */
      if(r && r.status === 'running'){
        tbLive.autoRunning = true; tbLive.autoTries = 0; tbStartAutoPolling();
      }else{
        tbLive.autoRunning = false;
      }
    }));
  }
  if(id === 'detect'){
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
        + '<table class="fp-table gw-mt6"><thead><tr><th>从站地址</th><th>在线</th><th>应答功能码</th><th>耗时</th></tr></thead><tbody>'
        + arr.map(x => `<tr><td class="num">${tbLvEsc(String(x.slave_id))}</td><td>${x.responded ? '<span class="pt-res-ok">在线</span>' : '无应答'}</td><td>${tbLvEsc(x.func_code || '—')}</td><td>${x.latency_ms === null || x.latency_ms === undefined ? '—' : tbLvEsc(String(x.latency_ms)) + ' ms'}</td></tr>`).join('')
        + '</tbody></table>';
    }));
  }
  if(id === 'detect'){
    const go = $('#tbLvRegGo');
    if(go) go.addEventListener('click', () => tbLvReq(go, async () => {
      const bus = ($('#tbLvRegBus') || {}).value || '';
      const slave = Number(($('#tbLvRegSlave') || {}).value);
      const regType = ($('#tbLvRegType') || {}).value || 'holding';
      const from = Number(($('#tbLvRegFrom') || {}).value), to = Number(($('#tbLvRegTo') || {}).value);
      const timeout = Number(($('#tbLvRegTimeout') || {}).value), gap = Number(($('#tbLvRegGap') || {}).value);
      if(!bus){ toast('请选择目标总线'); return; }
      if(!Number.isInteger(slave) || slave < 1 || slave > 247){ toast('从站地址需为 1~247 的整数'); return; }
      if(!Number.isInteger(from) || !Number.isInteger(to) || to < from){ toast('寄存器地址范围不合法'); return; }
      const box = $('#tbLvRegOut'); if(box) box.innerHTML = `<span class="k">正在启动寄存器扫描 ${tbLvEsc(bus)} 从站 ${slave} ${regType} ${from}~${to}…</span>`;
      const idRes = await GwApi.startRegisterScan({ bus: bus, slave_id: slave, reg_type: regType, start_addr: from, end_addr: to, timeout_ms: isFinite(timeout) ? timeout : 300, interval_ms: isFinite(gap) ? gap : 50 });
      const id = typeof idRes === 'string' ? idRes : (idRes && (idRes.id || idRes.task_id)) || '';
      if(!id) throw new Error('后端未返回扫描任务 ID');
      tbLive.regId = id; tbLive.regLast = null; tbLive.regRunning = true; tbLive.regTries = 0;
      if(tbLive.regTimer){ clearInterval(tbLive.regTimer); tbLive.regTimer = 0; }
      tbStartRegPolling();
    }));
    const regRefresh = $('#tbLvRegRefresh');
    if(regRefresh) regRefresh.addEventListener('click', () => tbLvReq(regRefresh, async () => {
      if(!tbLive.regId){ toast('还没有寄存器扫描任务'); return; }
      const r = await GwApi.getRegisterScan(tbLive.regId);
      tbLive.regLast = r || null; tbRenderRegResult(r);
      if(r && r.status === 'running'){
        tbLive.regRunning = true; tbLive.regTries = 0; tbStartRegPolling();
      }else{
        tbLive.regRunning = false;
      }
    }));
    const sug = $('#tbLvRegSuggest');
    if(sug) sug.addEventListener('click', () => tbLvReq(sug, async () => {
      if(!tbLive.regId){ toast('请先完成一次寄存器扫描'); return; }
      const list = await GwApi.generateRegisterSuggestions(tbLive.regId);
      const arr = Array.isArray(list) ? list : [];
      const box = $('#tbLvRegOut');
      if(box) box.insertAdjacentHTML('beforeend', `<div class="fp-hint gw-mt8"><b>点位建议</b>（${arr.length} 条）</div>` + (arr.length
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
          + arr.map(p => {
            const fullHex = String(p.hex || ''), fullParsed = String(p.parsed || '');
            return `<tr><td class="gw-nowrap">${tbLvFmtTs(p.time_ms)}</td><td>${tbLvEsc(p.direction || '')}</td><td>${tbLvEsc(p.device_name || p.device_id || '—')}</td><td>${tbLvEsc(p.bus || '')}</td><td class="mono gw-mono-break"${fullHex.length > 120 ? ` title="${tbLvEsc(fullHex)}"` : ''}>${tbLvEsc(fullHex.slice(0, 120))}${fullHex.length > 120 ? '…' : ''}</td><td${fullParsed.length > 100 ? ` title="${tbLvEsc(fullParsed)}"` : ''}>${tbLvEsc(fullParsed.slice(0, 100))}${fullParsed.length > 100 ? '…' : ''}</td></tr>`;
          }).join('')
          + '</tbody></table>'
        : '<div class="fp-empty">暂无抓包帧（总线上还没有收发流量，或缓存已清空）</div>';
    };
    const loadBtn = $('#tbLvCapLoad');
    if(loadBtn) loadBtn.addEventListener('click', () => tbLvReq(loadBtn, loadCap));
    const clearBtn = $('#tbLvCapClear');
    if(clearBtn) clearBtn.addEventListener('click', () => tbLvReq(clearBtn, async () => {
      if(!(await gwConfirm('确定清空抓包缓存？', {title:'清空抓包缓存', danger:true, okText:'清空'}))) return;
      await GwApi.clearProtocolPackets();
      toast('抓包缓存已清空');
      await loadCap();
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
        + `<td class="gw-nowrap"><input class="tb-sim-val" data-addr="${tbLvEsc(String(r.addr))}" value="${tbLvEsc(String(r.value))}" inputmode="numeric" /><button class="btn-light" type="button" data-sim-set="${tbLvEsc(String(r.addr))}">设置</button></td></tr>`).join('')
        : '<tr><td colspan="6" class="fp-empty">暂无模拟寄存器</td></tr>';
    };
    const refreshAll = async () => {
      const box = $('#tbLvSimStatus');
      const rows = $('#tbLvSimRegs');
      /* 两个请求分别记录失败原因：此前 catch 吞掉错误，寄存器表会永远停在「加载中…」 */
      const [stRes, regRes] = await Promise.all([
        GwApi.getSimulatorStatus().then(v => ({ ok: true, v })).catch(e => ({ ok: false, e })),
        loadRegs().then(() => ({ ok: true })).catch(e => ({ ok: false, e }))
      ]);
      if(stRes.ok) renderStatus(stRes.v);
      else {
        const msg = (stRes.e && stRes.e.message) || '未知错误';
        if(box) box.innerHTML = '<span class="k">读取模拟器状态失败</span>：' + tbLvEsc(msg) + '（点「刷新状态」重试）';
      }
      if(!regRes.ok){
        const msg = (regRes.e && regRes.e.message) || '未知错误';
        if(rows) rows.innerHTML = '<tr><td colspan="6" class="fp-empty">读取寄存器列表失败：' + tbLvEsc(msg) + '（点「刷新状态」重试）</td></tr>';
      }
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
      if(!(await gwConfirm('确定停止从站模拟器？监听端口将被释放。', {title:'停止从站模拟器', okText:'停止'}))) return;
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
      if(!Number.isInteger(val)){ toast('寄存器值必须是整数'); return; }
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
      if(!bus){ toast('当前没有可用的 IEC104 总线，请先在南向配置中添加'); return; }
      if(!ioas.length || ioas.some(x => !Number.isInteger(x) || x < 0)){ toast('IOA 列表需为逗号分隔的非负整数'); return; }
      if(ioas.length > 256){ toast('IOA 数量最多 256 个，当前 ' + ioas.length + ' 个'); return; }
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
        + `<div class="fp-hint gw-mt6">请求 IOA 结果</div>`
        + '<table class="fp-table"><thead><tr><th>IOA</th><th>值</th><th>质量</th><th>源时标</th></tr></thead><tbody>'
        + entries.map(e => `<tr><td class="num">${tbLvEsc(String(e.address))}</td><td class="num">${e.value === null || e.value === undefined ? '未上报（null）' : tbLvEsc(String(e.value))}</td><td>${tbLvEsc(e.quality || '—')}</td><td>${e.source_ts ? tbLvEsc(tbLvFmtTs(e.source_ts)) : '—'}</td></tr>`).join('')
        + '</tbody></table>'
        + `<div class="fp-hint gw-mt8">全站快照（${snap.length} 个）</div>`
        + (snap.length ? '<table class="fp-table"><thead><tr><th>IOA</th><th>值</th><th>质量</th></tr></thead><tbody>' + snap.map(e => `<tr><td class="num">${tbLvEsc(String(e.address))}</td><td class="num">${e.value === null || e.value === undefined ? '—' : tbLvEsc(String(e.value))}</td><td>${tbLvEsc(e.quality || '—')}</td></tr>`).join('') + '</tbody></table>' : '<div class="fp-empty">本轮总召唤未返回任何 IOA</div>');
    }));
  }
  if(id === 'detect') tbResumeLivePolling();
}
