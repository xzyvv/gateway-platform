/* 当前通道协议：由树节点点击 / 弹窗保存时同步，供弹窗适配提示使用 */
let curChProto = 'Modbus RTU';
function setChMode(mode, proto){
  if(proto) curChProto = proto;
}

/* 协议—通道适配表：覆盖后端全部 9 种南向协议。
   code = 前端测点列 / 校验使用的协议 code；backend = 后端 buses[].protocol 取值。 */
const PROTO_ADAPTER = {
  'Modbus RTU': {serial:true,  network:false, media:'RS485 / 232',   net:'RTU over TCP 透传', code:'modbus', backend:'modbus', defaultPort:'502', defaultTimeoutMs:'1000'},
  'Modbus ASCII':{serial:true,  network:false, media:'RS485 / 232',   net:'ASCII over TCP 透传', code:'modbus', backend:'modbus', defaultPort:'502', defaultTimeoutMs:'1000'},
  'Modbus TCP': {serial:false, network:true,  media:'—',             net:'MBAP 头 + PDU', code:'modbus', backend:'modbus', defaultPort:'502', defaultTimeoutMs:'1000'},
  'DL/T 645-2007':   {serial:true,  network:false, media:'RS485 / 红外',  net:'透传 / 网关转换', code:'dlt645', backend:'dlt645', defaultPort:'502', defaultTimeoutMs:'1000'},
  'CJ/T 188-2018':   {serial:true,  network:false, media:'RS485 / M-Bus', net:'透传 / 网关转换', code:'cjt188', backend:'cjt188', defaultPort:'502', defaultTimeoutMs:'1000'},
  'IEC 101': {serial:true, network:false, media:'RS485 / RS232', net:'—', code:'iec101', backend:'iec101',
    defaultPort:'', defaultTimeoutMs:'2000', addrLabel:'信息对象地址 (IOA)', addrHint:'十进制 IOA，如 100', dataTypes:['']},
  'IEC 104': {serial:false, network:true, media:'—', net:'TCP（默认 2404）', code:'iec104', backend:'iec104',
    defaultPort:'2404', defaultTimeoutMs:'3000', addrLabel:'信息对象地址 (IOA)', addrHint:'十进制 IOA，如 100',
    dataTypes:['', 'float', 'normalized', 'scaled', 'single']},
  'BACnet/IP': {serial:false, network:true, media:'—', net:'UDP（默认 47808）', code:'bacnet', backend:'bacnet',
    defaultPort:'47808', defaultTimeoutMs:'3000', addrLabel:'对象地址', addrHint:'对象类型:实例号，如 analog-input:1',
    dataTypes:['']},
  '西门子 S7': {serial:false, network:true, media:'—', net:'TCP（默认 102，含 rack/slot）', code:'s7comm', backend:'s7comm',
    defaultPort:'102', defaultTimeoutMs:'3000', addrLabel:'PLC 地址', addrHint:'如 DB1.DBD0 / MW10 / I0.0 / Q0.1',
    dataTypes:['', 'bit', 'byte', 'word', 'int', 'dword', 'dint', 'real']},
  '三菱 MC': {serial:false, network:true, media:'—', net:'TCP（默认 5000，3E/4E/1E）', code:'mc', backend:'mc',
    defaultPort:'5000', defaultTimeoutMs:'3000', addrLabel:'软元件地址', addrHint:'如 D100 / M10 / ZR1000',
    dataTypes:['', 'u16', 'i16', 'u32', 'i32', 'f32', 'u64', 'i64', 'f64'], dataTypeDefault:'u16'},
  'OPC UA': {serial:false, network:true, media:'—', net:'opc.tcp:// 端点（默认 4840）', code:'opcua', backend:'opcua',
    defaultPort:'4840', defaultTimeoutMs:'5000', endpointMode:'endpoint', defaultEndpoint:'opc.tcp://127.0.0.1:4840',
    addrLabel:'Node ID', addrHint:'如 ns=2;s=Temperature 或 ns=2;i=1001',
    dataTypes:['', 'boolean', 'sbyte', 'byte', 'int16', 'uint16', 'int32', 'uint32', 'int64', 'uint64', 'float', 'double', 'string'],
    opcNoAuthForm:true}
};
/* 前端已接入配置表单的原生协议 code（Modbus 之外）：测点使用协议原生地址与数据类型，不再套用 Hex/DI 规则 */
const NATIVE_PROTO_CODES = ['iec101','iec104','bacnet','s7comm','mc','opcua'];
const isNativeProto = proto => NATIVE_PROTO_CODES.indexOf(proto) >= 0;
/* 历史内置空模板名称：直配点位模式已不再依赖这些模板文件，仅用于兼容存量配置并避免模板页继续展示 */
const LEGACY_EMPTY_TEMPLATE_NAMES = [
  '空模板_Modbus', '空模板_DLT645', '空模板_CJT188', '空模板_IEC101', '空模板_IEC104',
  '空模板_BACNET', '空模板_S7COMM', '空模板_MC', '空模板_OPCUA'
];
function isLegacyEmptyTemplateName(name){
  const n = String(name || '').trim().toLowerCase();
  return LEGACY_EMPTY_TEMPLATE_NAMES.some(x => x.toLowerCase() === n);
}
/* 设备地址口径：原生协议是任意短标识；DL/T 645 / CJ/T 188 是 BCD 表地址（12/14 位纯数字）；
   其余（Modbus）是 1~247 从站号。后端校验同口径，避免前端把真实表地址拦掉。 */
function devAddrRule(protoCode){
  if(NATIVE_PROTO_CODES.indexOf(protoCode) >= 0) return {label:'设备地址', kind:'native'};
  if(protoCode === 'dlt645' || protoCode === 'cjt188'){
    return {label:'表地址', kind:'meter', max: protoCode === 'dlt645' ? 12 : 14};
  }
  return {label:'从站地址', kind:'modbus', min: 1, max: 247};
}
function devAddrErr(addr, protoCode){
  const r = devAddrRule(protoCode);
  if(r.kind === 'native') return (!addr || addr.length > 32) ? '设备地址不能为空且不超过 32 个字符' : '';
  if(r.kind === 'meter'){
    if(!addr) return '表地址不能为空';
    if(!/^\d+$/.test(addr)) return '表地址必须是纯数字（BCD）';
    if(addr.length > r.max) return `表地址不能超过 ${r.max} 位（${protoCode === 'dlt645' ? 'DL/T 645' : 'CJ/T 188'}）`;
    return '';
  }
  if(!/^\d+$/.test(addr)) return '地址必须是整数';
  const n = Number(addr);
  if(!(n >= r.min && n <= r.max)) return 'Modbus 从站地址必须在 1 ~ 247 之间';
  return '';
}
/* 同通道设备地址唯一性比较键：按协议归一化，避免 "1" 与 "01"、表地址 "1" 与
   "000000000001" 被当成不同地址而放行重复占用（后端 BCD 地址会补前导零）。 */
function devAddrDupKey(addr, protoCode){
  const s = String(addr == null ? '' : addr).trim();
  const r = devAddrRule(protoCode);
  if(r.kind === 'modbus'){
    const n = Number(s);
    return Number.isFinite(n) ? String(n) : s;
  }
  if(r.kind === 'meter'){
    const d = s.replace(/^0+/, '');
    return d || '0';
  }
  return s;
}
/* 协议是否支持写入：能力位来自后端 GET /api/protocols 的 capabilities.supports_write
   （live-bridge 在整体拉取时缓存）。mock 模式或能力未知时返回 true，不凭空禁用既有操作；
   能力为 false 时，点位读写权限只能设为「只读」，写值入口也应拦截。 */
function protoSupportsWrite(proto){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge && typeof GwLiveBridge.protocolSupportsWrite === 'function'){
    return GwLiveBridge.protocolSupportsWrite(proto);
  }
  return true;
}
function protoAdapterMeta(proto){
  return PROTO_ADAPTER[proto] || Object.values(PROTO_ADAPTER).find(a => a.backend === proto || a.code === proto) || {};
}
/* 驱动级参数：按协议 key 存储；name 为可自定义显示名（不改 data-drv 协议 key） */
/* 南向采集参数默认值（驱动级）：采集周期 / 响应超时 / 重试次数 / 帧间隔，单位 ms / ms / 次 / ms。
   每个驱动实例独立一份，不能共享同一对象引用，改一个驱动不能影响其它驱动。 */
const DRV_ACQ_DEFAULT = {cycle:'1000', timeout:'3000', retry:'3', gap:'1000'};
function drvAcq(d){ return Object.assign({}, DRV_ACQ_DEFAULT, (d && d.acq) || {}); }
/* 驱动 / 通道的显示名：统一入口 —— 左侧树、点位面包屑、弹窗说明都从这里取，
   避免同一个对象在两处出现两种名字（改名后面包屑仍是旧名）。 */
const drvNameOf = proto => (driverConfigs[proto] && driverConfigs[proto].name) || proto || '驱动';
const chNameOf  = chId => (channelConfigs[chId] && (channelConfigs[chId].name || channelConfigs[chId].label)) || '';
const driverConfigs = {
  'CJ/T 188-2018':   {name:'CJ/T 188-2018',   enabled:'启用', proto:'CJ/T 188-2018', acq:Object.assign({}, DRV_ACQ_DEFAULT)},
  'Modbus RTU': {name:'Modbus RTU', enabled:'启用', proto:'Modbus RTU', acq:Object.assign({}, DRV_ACQ_DEFAULT)},
  'Modbus ASCII':{name:'Modbus ASCII',enabled:'启用', proto:'Modbus ASCII', acq:Object.assign({}, DRV_ACQ_DEFAULT)},
  'Modbus TCP': {name:'Modbus TCP', enabled:'启用', proto:'Modbus TCP', acq:Object.assign({}, DRV_ACQ_DEFAULT)},
  'DL/T 645-2007':   {name:'DL/T 645-2007',   enabled:'启用', proto:'DL/T 645-2007', acq:Object.assign({}, DRV_ACQ_DEFAULT)},
  'IEC 101': {name:'IEC 101', enabled:'启用', proto:'IEC 101', acq:Object.assign({}, DRV_ACQ_DEFAULT, {timeout:'2000'})},
  'IEC 104': {name:'IEC 104', enabled:'启用', proto:'IEC 104', acq:Object.assign({}, DRV_ACQ_DEFAULT, {gap:'0'})},
  'BACnet/IP': {name:'BACnet/IP', enabled:'启用', proto:'BACnet/IP', acq:Object.assign({}, DRV_ACQ_DEFAULT, {gap:'0'})},
  '西门子 S7': {name:'西门子 S7', enabled:'启用', proto:'西门子 S7', acq:Object.assign({}, DRV_ACQ_DEFAULT, {gap:'0'})},
  '三菱 MC': {name:'三菱 MC', enabled:'启用', proto:'三菱 MC', acq:Object.assign({}, DRV_ACQ_DEFAULT, {gap:'0'})},
  'OPC UA': {name:'OPC UA', enabled:'启用', proto:'OPC UA', acq:Object.assign({}, DRV_ACQ_DEFAULT, {timeout:'5000', gap:'0'})}
};
/* 驱动实例 id → 协议：driverConfigs 的 key 是驱动实例 id，proto 字段是它实际使用的协议；
   同一协议允许有多个驱动实例（新建驱动），所以协议名不能直接当实例 id 用 */
const drvProtoOf = key => (driverConfigs[key] && driverConfigs[key].proto) || key;
/* 协议下拉的唯一来源：PROTO_ADAPTER */
function drvProtoOptions(sel){
  sel.innerHTML = Object.keys(PROTO_ADAPTER).map(p => '<option>' + p + '</option>').join('');
}
function protoNote(proto, mode){
  const a = PROTO_ADAPTER[proto]; if(!a) return '';
  if(mode === 'serial'){
    return `${proto} 适配原生串口（${a.media}）`
      + (a.net && a.net !== '—' ? `；原生网口不可用，可经 ${a.net} 扩展。` : '。');
  }
  return `${proto} 适配原生网口（${a.net}）；原生串口不可用。`;
}
/* 各设备的点位数据（proto: modbus / cjt188 / dlt645，决定测点列结构） */
const deviceMeta = {
  heat:     { devId:'D001', pt:'1', ct:'1', meterType:'热量表', drv:'CJ/T 188-2018',   chId:'com1', ch:'C1',         chMode:'serial',  name:'设备 001 · 热量表',  proto:'cjt188', addr:'1' },
  terminal: { devId:'D002', pt:'1', ct:'1', meterType:'其它', drv:'CJ/T 188-2018',   chId:'com1', ch:'C1',         chMode:'serial',  name:'设备 002 · 采集终端',proto:'cjt188', addr:'2', offline:true },
  sim:      { devId:'D003', pt:'1', ct:'1', meterType:'其它', drv:'Modbus RTU', chId:'com2', ch:'C2',         chMode:'serial',  name:'设备 3 · 仿真从站', proto:'modbus',  addr:'3' },
  meter:    { devId:'D004', pt:'100', ct:'20', meterType:'电表', drv:'DL/T 645-2007',   chId:'com3', ch:'C3',         chMode:'serial',  name:'设备 4 · 电能表',   proto:'dlt645', addr:'4' },
  tcpslave: { devId:'D005', pt:'1', ct:'1', meterType:'其它', drv:'Modbus TCP', chId:'eth0', ch:'Channel_1',  chMode:'network', name:'设备 5 · TCP 从站', proto:'modbus',  addr:'502' }

};
/* Modbus 寄存器类型：只读 Boolean=离散输入，可写 Boolean=线圈，只读数值=输入寄存器，可写数值=保持寄存器。
   文案统一为「中文 + Modbus 标准地址区号」，不带英文：
     0xxxx 线圈 / 1xxxx 离散输入 / 3xxxx 输入寄存器 / 4xxxx 保持寄存器。
   REG_TYPES 是下拉与导入校验的唯一白名单来源。 */
const REG_TYPES = ['线圈(0xxxx)','离散输入(1xxxx)','输入寄存器(3xxxx)','保持寄存器(4xxxx)'];
const regTypeOf = (type,perm) => perm === 'r'
  ? (type === 'Boolean' ? '离散输入(1xxxx)' : '输入寄存器(3xxxx)')
  : (type === 'Boolean' ? '线圈(0xxxx)' : '保持寄存器(4xxxx)');
/* 通用点位构造：addr=寄存器/数据标识原始码，di=仪表数据标识，q=采集质量戳（GOOD/UNCERTAIN/BAD） */
const P = (name,val,unit,type,scale,perm,desc,opt={}) => ({
  name,val,unit,type,scale,perm,desc:desc||'',
  cmd:opt.cmd||'—', wr:perm==='r'?'r':'w',
  addr:opt.addr||'—', byte:opt.byte||'大端', word:opt.word||'高字在前',
  di:opt.di||'—', q:opt.q||'GOOD', qr:opt.qr||'', en:opt.en!==false,
  reg:regTypeOf(type,perm),
  /* 测点 ID：上报用的稳定编号，P01、P02…，可在点位属性里改（见 nextPid / ensurePids） */
  pid:opt.pid||''
});
const devicePoints = {
  sim: [
    P('风机启停','1','—','Boolean','1','rw','1=启动，0=停止',{cmd:'启停控制',addr:'0000H'}),
    P('频率给定','50.00','Hz','Float','0.01','rw','变频器目标频率',{cmd:'设定频率',addr:'0002H'}),
    P('运行状态','1','—','Boolean','1','r','1=运行，0=停止',{addr:'0004H'}),
    P('三相电流 A','12.8','A','Short','0.1','r','U 相实时电流',{addr:'0006H'}),
    P('出口温度','36.5','℃','Float','0.1','r','送风出口温度',{addr:'0008H',byte:'小端',word:'低字在前',q:'UNCERTAIN',qr:'stale'}),
    P('累计流量','1842.6','m³','Word','0.1','r','累计介质流量',{addr:'000AH'}),
    P('故障代码','0','—','Short','1','r','0=无故障',{addr:'000CH',q:'BAD',qr:'timeout'}),
    P('复位命令','—','—','Boolean','1','w','写入 1 触发复位',{cmd:'故障复位',addr:'000EH'})
  ],
  heat: [
    P('累计热量','12568.4','kWh','Float','0.1','r','累计供热量',{di:'00000000001000'}),
    P('瞬时热量','86.3','kW','Float','0.01','r','当前瞬时热功率',{di:'00000000001001'}),
    P('累计流量','1842.6','m³','Word','0.1','r','累计介质流量',{di:'00000000001002'}),
    P('瞬时流量','2.35','m³/h','Float','0.01','r','当前流量',{di:'00000000001003'}),
    P('供水温度','65.2','℃','Float','0.1','r','进水温度',{di:'00000000001004'}),
    P('回水温度','45.8','℃','Float','0.1','r','出水温度',{di:'00000000001005'}),
    P('供回水温差','19.4','℃','Float','0.1','r','供回水温差',{di:'00000000001006'}),
    P('运行状态','1','—','Boolean','1','r','1=正常，0=故障',{di:'00000000001007'})
  ],
  terminal: [
    P('在线状态','0','—','Boolean','1','r','0=离线，1=在线',{di:'00000000100001'}),
    P('供电电压','220.5','V','Float','0.1','r','终端供电电压',{di:'00000000100002'}),
    P('信号强度','0','%','Short','1','r','无线信号强度',{di:'00000000100003'}),
    P('采集周期','1000','ms','Word','1','rw','数据上报周期',{di:'00000000100004',cmd:'设置周期'}),
    P('存储容量','64','MB','Word','1','r','本地存储总容量',{di:'00000000100005'}),
    P('已用容量','12.4','MB','Float','0.1','r','本地已用存储',{di:'00000000100006'}),
    P('重启命令','—','—','Boolean','1','w','写入 1 触发重启',{di:'00000000100007',cmd:'远程重启'}),
    P('时钟同步','1','—','Boolean','1','rw','写入 1 同步系统时钟',{di:'00000000100008',cmd:'校时'})
  ],
  meter: [
    P('当前总电能','12568.40','kWh','Float','1','r','当前组合有功总电能',{di:'00010000'}),
    P('正向有功总电能','11820.15','kWh','Float','1','r','正向有功总电能',{di:'00020000'}),
    P('反向有功总电能','42.36','kWh','Float','1','r','反向有功总电能',{di:'00030000'}),
    P('A 相电压','220.5','V','Float','0.1','r','A 相实时电压',{di:'02010100'}),
    P('B 相电压','219.8','V','Float','0.1','r','B 相实时电压',{di:'02010200'}),
    P('C 相电压','221.2','V','Float','0.1','r','C 相实时电压',{di:'02010300'}),
    P('A 相电流','3.28','A','Float','0.001','r','A 相实时电流',{di:'02020100'}),
    P('总功率因数','0.98','—','Float','0.001','r','总功率因数',{di:'02030000',q:'UNCERTAIN',qr:'overRange'}),
    P('电表清零','—','—','Boolean','1','w','写入 1 触发清零',{di:'00000000',cmd:'清零命令',q:'BAD',qr:'noRegister'}),
    P('抄表日','16','日','Word','1','rw','每月自动抄表日',{di:'04010001'})
  ],
  tcpslave: [
    P('连接状态','1','—','Boolean','1','r','1=已连接，0=断开',{addr:'0000H'}),
    P('A 相电压','220.5','V','Float','0.1','r','保持寄存器 40001',{addr:'0000H'}),
    P('A 相电流','3.28','A','Float','0.001','r','保持寄存器 40002',{addr:'0002H'}),
    P('有功功率','1.42','kW','Float','0.01','r','保持寄存器 40004',{addr:'0004H'}),
    P('远端启停','1','—','Boolean','1','rw','线圈 00001，1=启动',{cmd:'启停控制',addr:'0000H'}),
    P('设备标识','TCP-SLAVE-01','—','String','1','r','设备序列号',{addr:'0010H'})
  ]
};
/* 测点 ID 分配：设备内唯一、单调递增；删除测点后不回收旧号，避免上报历史数据与新点位撞号。
   live 模式下后端要求「手工点位 / 模板展开点位 / 虚拟点位」ID 全局唯一，
   因此跨全部设备收集已占用编号，避免不同设备都生成 P01 触发后端重复 ID 拒绝。 */
function nextPid(devId){
  const used = new Set();
  const live = typeof GwApi !== 'undefined' && GwApi.mode === 'live';
  const devs = live && typeof devicePoints !== 'undefined' ? Object.keys(devicePoints) : [devId];
  devs.forEach(d => {
    ((typeof devicePoints !== 'undefined' && devicePoints[d]) || []).forEach(p => {
      if(p && p.pid) used.add(String(p.pid));
    });
  });
  let n = 1;
  while(used.has('P' + String(n).padStart(2, '0'))) n++;
  return 'P' + String(n).padStart(2, '0');
}
/* 补齐 / 去重测点 ID：导入配置或套用模板后调用，空值与重复值都换成未占用的自动号 */
function ensurePids(devId){
  const list = devicePoints[devId] || [];
  const seen = new Set();
  const live = typeof GwApi !== 'undefined' && GwApi.mode === 'live';
  /* live 模式下后端与 checkPid/nextPid 要求所有设备与虚拟点位全局唯一：
     先收集其他设备已占用 PID，再为当前设备补齐/去重，避免跨设备撞号 */
  if(live && typeof devicePoints !== 'undefined'){
    Object.keys(devicePoints).forEach(d => {
      if(d === devId) return;
      (devicePoints[d] || []).forEach(p => { if(p && p.pid) seen.add(String(p.pid)); });
    });
  }
  list.forEach(p => {
    if(p.pid && !seen.has(p.pid)){ seen.add(String(p.pid)); return; }
    let n = 1, id;
    do { id = 'P' + String(n).padStart(2, '0'); n++; } while(seen.has(id));
    p.pid = id;
    seen.add(id);
  });
}
/* 初始化：演示数据按点位顺序补上 P01、P02… */
Object.keys(devicePoints).forEach(devId => ensurePids(devId));
/* 倍率口径：倍率 = 变比(PT×CT) × 偏移（点位级）。
   变比随现场互感器变化，配置在设备上；偏移是协议规定的固定值，配置在点位上。
   两者都缺省为 1。 */
const numOr1 = v => { const n = Number(v); return isFinite(n) && n > 0 ? n : 1; };
/* 计量类型：决定这台设备要不要按互感器变比换算。
   只有「电表」乘 PT / CT；水表、热量表、气表等不接互感器，只乘点位偏移。
   单看单位推断不可靠（热量表也常用 kWh），所以由设备明确声明，单位只回答「乘哪一类」。 */
const METER_TYPES = ['电表','水表','热量表','气表','其它'];
/* 新设备的默认计量类型：DL/T 645 只接电表，其余协议（含 Modbus）可能是任意表种，
   不能按协议猜成电表（安科瑞电表也走 Modbus），一律回落到「其它」由用户手选 */
const defaultMeterType = proto => (proto === 'dlt645' ? '电表' : '其它');
function meterTypeOf(devId){
  const m = deviceMeta[devId] || {};
  const t = String(m.meterType || '').trim();
  return METER_TYPES.indexOf(t) >= 0 ? t : defaultMeterType(m.proto);
}
const isElecMeter = devId => meterTypeOf(devId) === '电表';
function devRatio(devId){
  const m = deviceMeta[devId] || {};
  return numOr1(m.pt) * numOr1(m.ct);
}
/* 变比口径与后端 config::point::ratio_scope 对齐：
   电压只乘 PT、电流只乘 CT、功率因数不乘；空单位 / 未知单位 / 功率 / 电能均乘 PT×CT
   （未知单位保持后端兼容行为，避免前端试算与网关实际值不一致）。 */
const UNIT_CAT = {
  v:'V', kv:'V', mv:'V',
  a:'A', ma:'A', ka:'A'
};
const PF_UNITS = ['pf','cos','cosφ','cosphi','功率因数'];
const ratioCatOf = p => {
  const u = String((p && p.unit) || '').trim().toLowerCase();
  if(!u) return 'P';
  if(UNIT_CAT[u]) return UNIT_CAT[u];
  if(PF_UNITS.indexOf(u) >= 0) return '';
  return 'P';
};
/* 该测点适用的变比系数：电表按 电压=PT、电流=CT、功率/电能=PT×CT；非电表一律 1 */
/* 变比优先级与后端一致：点位级 pt/ct 显式填写时覆盖设备默认；否则电表设备继承设备级默认；其余为 1 */
function ratioVal(v){ const n = Number(v); return isFinite(n) && n > 0 ? n : 0; }
function ratioSource(devId, p, key){
  const pv = ratioVal(p && p[key]);
  if(pv) return { v: pv, src: 'point' };
  if(isElecMeter(devId)){
    const m = deviceMeta[devId] || {};
    const dv = ratioVal(m[key]);
    if(dv) return { v: dv, src: 'dev' };
  }
  return { v: 1, src: 'none' };
}
function devFactor(devId, p){
  const cat = ratioCatOf(p);
  if(!cat) return 1;
  if(cat === 'V') return ratioSource(devId, p, 'pt').v;
  if(cat === 'A') return ratioSource(devId, p, 'ct').v;
  if(cat === 'P') return ratioSource(devId, p, 'pt').v * ratioSource(devId, p, 'ct').v;
  return 1;
}
/* 变比口径文案（表格悬停 / 抽屉提示共用） */
function ratioNote(devId, p){
  const cat = ratioCatOf(p);
  if(!cat) return '不乘变比';
  const hasPointOverride = !!(ratioVal(p && p.pt) || ratioVal(p && p.ct));
  if(!isElecMeter(devId) && !hasPointOverride) return '非电表不乘变比';
  if(cat === 'V'){ const r = ratioSource(devId, p, 'pt'); return (r.src === 'point' ? '点位 PT ' : 'PT ') + fmtScale(r.v); }
  if(cat === 'A'){ const r = ratioSource(devId, p, 'ct'); return (r.src === 'point' ? '点位 CT ' : 'CT ') + fmtScale(r.v); }
  if(cat === 'P'){
    const pt = ratioSource(devId, p, 'pt'), ct = ratioSource(devId, p, 'ct');
    const tag = (pt.src === 'point' || ct.src === 'point') ? '点位 ' : '';
    return tag + 'PT×CT ' + fmtScale(pt.v * ct.v);
  }
  return '不乘变比';
}
function effScale(devId, p){
  const off = Number(p && p.scale);
  return devFactor(devId, p) * (isFinite(off) && off !== 0 ? off : 1);
}
/* 数字显示：2000 显示 2000，0.001 显示 0.001，浮点误差抹掉 */
const fmtScale = n => String(Math.round(n * 1e6) / 1e6);
const tagW = v => v === 'w' ? '<span class="tag w">写</span>' : '<span class="tag r">读</span>';
const tagP = v => ({rw:'<span class="tag rw">读写</span>', r:'<span class="tag r">只读</span>', w:'<span class="tag w">只写</span>'})[v];
/* 采集质量戳：GOOD / UNCERTAIN / BAD（只读状态，不是可配置参数） */
const Q_TXT = {GOOD:'GOOD',UNCERTAIN:'UNCERTAIN',BAD:'BAD',AGGREGATED:'AGGREGATED'};
const qText = v => Q_TXT[String(v||'GOOD').toUpperCase()] || 'GOOD';
const qCls  = v => ({GOOD:'good',UNCERTAIN:'uncertain',BAD:'bad',AGGREGATED:'good'}[String(v||'GOOD').toUpperCase()] || 'good');
/* 质量戳原因码：三档类别只回答「能不能用」，为什么不能用看原因码。
   UNCERTAIN 一律「有值但不可信」（stale 的值就是上次的测量值，时间戳已旧）；
   BAD 一律「没有值」。stale 连续超过 3 个采集周期会降级成 BAD(offline) —— 见 hsSamples */
const Q_REASON = {
  ok:'采集正常',
  stale:'超时，沿用上次值',
  retry:'重传后成功',
  overRange:'超出量程',
  substituted:'替代值 / 人工置值',
  simulated:'仿真数据',
  initial:'首采未完成',
  timeout:'请求超时',
  crc:'校验错',
  offline:'通道断开 / 设备离线',
  noRegister:'点位不存在',
  busy:'总线拥堵',
  decode:'报文解码失败',
  exception:'设备返回异常码',
  config:'点位配置错误',
  io:'链路 IO 错误',
  collectFailed:'采集失败'
};
/* 原因码可能写成 camelCase（overRange）也可能全小写，两种都认 */
const qReason = v => Q_REASON[v] || Q_REASON[String(v || '').toLowerCase()] || '';
/* 按质量戳给一个默认原因码，模型里没写 qr 的旧点位也能显示 */
const qReasonOf = p => p.qr || ({GOOD:'ok', UNCERTAIN:'stale', BAD:'timeout'}[String(p.q || 'GOOD').toUpperCase()] || 'ok');
const qReasonText = p => qReason(qReasonOf(p));
/* 原生协议测点列：地址为协议原生字符串，不再使用 Modbus 十六进制地址解析 */
function nativePointCols(addrTh){
  return [
    {th:'名称',k:'name',w:160,ed:1},{th:'是否启用',k:'en',w:88,en:1},{th:'数值',k:'val',w:100,val:1},{th:'质量戳',k:'q',w:88,q:1},
    {th:'单位',k:'unit',w:64,ed:1},{th:'数据类型',k:'type',w:106},
    {th:addrTh,k:'addr',w:160,ed:1},
    {th:'有效倍率',k:'scale',w:78},{th:'读写权限',k:'perm',w:96,perm:1},
    {th:'描述',k:'desc',w:160,ed:1}
  ];
}
/* 数据点上报策略（与后端 ReportPolicy 对齐；统一在北向配置「目标与参数」选择） */
const REPORT_STRATEGIES = [
  {v:'full_detail', label:'周期·全量明细'},
  {v:'latest_snapshot', label:'周期·最新快照'},
  {v:'window_aggregate', label:'周期·窗口聚合'},
  {v:'immediate', label:'变化·立即上报'},
  {v:'coalesced', label:'变化·周期合并'}
];
const REPORT_FUNCS = [
  {v:'last', label:'最后值 last'},
  {v:'avg', label:'平均值 avg'},
  {v:'max', label:'最大值 max'},
  {v:'min', label:'最小值 min'},
  {v:'sum', label:'求和 sum'}
];
/* 全局策略由 live 配置回填（GET /api/config 的 reporting.default_policy，来源：北向配置「目标与参数」）；
   离线原型默认 full_detail。数据点上报策略统一在北向目标参数配置，点位列表仅只读展示当前生效策略。 */
let globalReportDefaultPolicy = {strategy:'full_detail', window_secs:60, function:'last', deadband:0, heartbeat_secs:0};
function reportStrategyText(strategy){
  const hit = REPORT_STRATEGIES.find(x => x.v === strategy);
  return hit ? hit.label : '周期·全量明细';
}
/* 当前生效的上报策略展示文案（列表徽标 / 规则行共用；统一来自北向目标参数） */
function reportPolicyLabel(){
  const def = globalReportDefaultPolicy || {strategy:'full_detail'};
  let label = reportStrategyText(def.strategy);
  if(def.strategy === 'window_aggregate') label += ' ' + (def.window_secs || 60) + 's/' + (def.function || 'last');
  if(Number(def.heartbeat_secs) > 0) label += ' · 心跳' + def.heartbeat_secs + 's';
  return label;
}
function reportPolicyTitle(){
  const def = globalReportDefaultPolicy || {strategy:'full_detail', deadband:0, heartbeat_secs:0};
  return '统一在「北向配置 → 目标与参数」配置：' + reportStrategyText(def.strategy)
    + '（死区 ' + (def.deadband || 0) + '，心跳 ' + (def.heartbeat_secs || 0) + 's）';
}
/* 各协议测点列：th=表头，key=数据字段，w=宽度 */
const PROTO_COLS = {
  modbus: [
    {th:'名称',k:'name',w:160,ed:1},{th:'是否启用',k:'en',w:88,en:1},{th:'数值',k:'val',w:100,val:1},{th:'质量戳',k:'q',w:88,q:1},
    {th:'单位',k:'unit',w:64,ed:1},{th:'数据类型',k:'type',w:98},
    {th:'寄存器类型',k:'reg',w:132},{th:'寄存器地址',k:'addr',w:92,ed:1},
    {th:'字节序',k:'byte',w:78},{th:'字序',k:'word',w:78},
    {th:'有效倍率',k:'scale',w:78},{th:'读写权限',k:'perm',w:96,perm:1},
    {th:'描述',k:'desc',w:160,ed:1}
  ],
  cjt188: [
    {th:'名称',k:'name',w:160,ed:1},{th:'是否启用',k:'en',w:88,en:1},{th:'数值',k:'val',w:100,val:1},{th:'质量戳',k:'q',w:88,q:1},
    {th:'单位',k:'unit',w:64,ed:1},{th:'数据标识 (DI)',k:'di',w:130,ed:1},
    {th:'数据类型',k:'type',w:98},{th:'有效倍率',k:'scale',w:78},
    {th:'读写权限',k:'perm',w:96,perm:1},{th:'描述',k:'desc',w:160,ed:1}
  ],
  dlt645: [
    {th:'名称',k:'name',w:160,ed:1},{th:'是否启用',k:'en',w:88,en:1},{th:'数值',k:'val',w:100,val:1},{th:'质量戳',k:'q',w:88,q:1},
    {th:'单位',k:'unit',w:64,ed:1},{th:'数据标识 (DI)',k:'di',w:130,ed:1},
    {th:'数据类型',k:'type',w:98},
    {th:'有效倍率',k:'scale',w:78},{th:'读写权限',k:'perm',w:96,perm:1},
    {th:'描述',k:'desc',w:160,ed:1}
  ],
  /* 6 种原生协议（IEC101/104、BACnet、S7、MC、OPC UA）：地址为协议原生字符串，类型为协议原生 data_type */
  iec101: nativePointCols('信息对象地址 (IOA)'),
  iec104: nativePointCols('信息对象地址 (IOA)'),
  bacnet: nativePointCols('对象地址'),
  s7comm: nativePointCols('PLC 地址'),
  mc: nativePointCols('软元件地址'),
  opcua: nativePointCols('Node ID')
};

/* 点表批量导出/导入的扩展列（与展示列分离，但导入导出共用同一份清单） */
const POINT_CSV_EXTRA_COLS = [
  {th:'测点 ID', k:'pid'},
  {th:'采集周期(s)', k:'interval'},
  {th:'超时(ms)', k:'timeout'},
  {th:'偏移', k:'offset'},
  {th:'CT', k:'ct'},
  {th:'PT', k:'pt'},
  {th:'公式', k:'formula'},
  {th:'报警上限', k:'alarmHi'},
  {th:'报警下限', k:'alarmLo'},
  {th:'写入下限', k:'writeMin'},
  {th:'写入上限', k:'writeMax'},
  {th:'虚拟点位', k:'virt'},
  {th:'虚拟公式', k:'expr'},
  {th:'虚拟源寄存器', k:'srcs'}
];
let curProto = 'modbus';
/* 点表密度：auto 按点位区可用宽度自动切换，compact 保留质量戳的核心列，standard 全部，full 全部并加宽描述。
   只影响表格显示列集，不改数据模型 / 抽屉字段 / 导入导出列 —— 那三处始终用可配置列全集。 */
const POINT_DENSITY = {
  compact:  ['name','en','val','q','addr','di','desc'],
  standard: null,   /* null = 协议默认全部列 */
  full:     null
};
const POINT_DENSITY_MODES = ['auto','compact','standard','full'];
let pointDensity = 'auto';
/* 窄屏自动紧凑、宽屏自动标准；手动选择后由用户偏好接管（见 38-point-view） */
function pointPanelWidth(){
  const el = document.querySelector('.points');
  const w = el ? el.clientWidth : 0;
  return w || window.innerWidth;
}
function effectivePointDensity(){
  if(pointDensity !== 'auto') return pointDensity;
  return pointPanelWidth() >= 1120 ? 'standard' : 'compact';
}
function visiblePointCols(proto){
  const all = PROTO_COLS[proto] || [];
  const d = effectivePointDensity();
  /* full：全部列，并把描述列加宽（复制一份，不改 PROTO_COLS 原型） */
  if(d === 'full') return all.map(c => c.k === 'desc' ? {...c, w:340} : c);
  const keep = POINT_DENSITY[d];
  if(!keep) return all;
  return all.filter(c => keep.indexOf(c.k) >= 0)
    .map(c => d === 'compact' && c.k === 'desc' ? {...c, w:120} : c);
}
/* 地址进制：数据模型 p.addr 恒存十六进制字符串（如 000AH），切换只影响表格/抽屉的显示与输入解析 */
let addrRadix = 'hex';
const hex4 = n => n.toString(16).toUpperCase().padStart(4, '0') + 'H';
const addrNum = s => {
  const h = String(s).trim().replace(/^0x/i, '').replace(/H$/i, '');
  return /^[0-9A-Fa-f]{1,4}$/.test(h) ? parseInt(h, 16) : null;
};
/* 数据模型 → 显示（十六进制 000AH / 十进制 10） */
function showAddr(addr){
  if(!addr || addr === '—') return addr;
  const n = addrNum(addr);
  return n === null ? addr : (addrRadix === 'dec' ? String(n) : hex4(n));
}
/* 输入 → 数据模型（十进制输入转成十六进制存储；非法值原样保留）
   十六进制下 H 后缀**可选**：000A / 000AH / 0x000A 都识别为 0x000A，统一存成 000AH。 */
function parseAddr(input){
  const t = String(input).trim();
  if(!t || t === '—') return t || '—';
  if(addrRadix === 'dec'){
    if(!/^\d{1,5}$/.test(t)) return t;
    const n = Number(t);
    return n >= 0 && n <= 65535 ? hex4(n) : t;
  }
  const n = addrNum(t);
  return n === null ? t : hex4(n);
}
/* 地址输入是否合法（HEX 模式：1~4 位十六进制数字，H 后缀可选；DEC 模式：0~65535 的十进制） */
function addrValid(input){
  const t = String(input).trim();
  if(!t || t === '—') return true;
  if(addrRadix === 'dec'){
    if(!/^\d{1,5}$/.test(t)) return false;
    const n = Number(t);
    return n >= 0 && n <= 65535;
  }
  return addrNum(t) !== null;
}
/* 仪表数据标识归一化（与后端 normalize_meter_data_id / meter_data_id_format_error 口径一致）：
   去除可选 0x 前缀与 H 后缀、去空白转大写；DL/T645 固定 8 位，
   CJ/T188 根据方言为 4 位（2004/2018）或 14 位（Vendor7），未知方言接受 4 或 14 位。
   返回纯十六进制字符串（不带 H 后缀）；非法返回空串。 */
function cjt188DiLenFor(meta){
  const m = meta || {};
  const ch = (typeof channelConfigs !== 'undefined' && channelConfigs[m.chId]) || {};
  const v = String(ch.variant || m.variant || '').trim().toLowerCase();
  /* 与后端 cjt188_di_digits_len 对齐：只有显式 2004/2018 为 4 位，其余（含缺省）按内建 14 位方言 */
  return (v === '2004' || v === '2018') ? 4 : 14;
}
function normMeterDi(proto, raw, cjtLen){
  let h = String(raw == null ? '' : raw).trim()
    .replace(/^0x/i, '').replace(/H$/i, '').replace(/\s+/g, '').toUpperCase();
  if(!/^[0-9A-F]+$/.test(h)) return '';
  const p = String(proto || '').toLowerCase();
  if(p === 'dlt645'){
    if(h.length <= 8) h = h.padStart(8, '0');
    return h.length === 8 ? h : '';
  }
  if(p === 'cjt188'){
    const want = Number(cjtLen);
    if(want === 4 || want === 14){
      if(h.length <= want) h = h.padStart(want, '0');
      return h.length === want ? h : '';
    }
    /* 模板/离线场景未知方言：保留 4/14 位，历史 8 位按后端缺省 14 位补齐，避免直接判错 */
    if(h.length === 4 || h.length === 14) return h;
    if(h.length < 4) return h.padStart(4, '0');
    if(h.length < 14) return h.padStart(14, '0');
    return '';
  }
  return h;
}
/* 地址输入提示：显示当前输入的十进制/十六进制互换值，减少 HEX/DEC 混用 */
function addrDecHintText(){
  const raw = String(($('#dAddr') && $('#dAddr').value) || '').trim();
  if(addrRadix === 'dec'){
    return /^\d+$/.test(raw) && Number(raw) <= 65535
      ? `DEC ${raw} = HEX ${Number(raw).toString(16).toUpperCase().padStart(4, '0')}；同一设备的同类型寄存器地址不可重复`
      : '十进制 0–65535；同一设备的同类型寄存器地址不可重复';
  }
  const hex = raw.replace(/^0x/i, '').replace(/H$/i, '').trim();
  if(/^[0-9A-Fa-f]{1,4}$/.test(hex)){
    return `HEX ${hex.toUpperCase().padStart(4, '0')} = ${parseInt(hex, 16)}（十进制）；同一设备的同类型寄存器地址不可重复`;
  }
  return '十六进制，H 后缀可省略；同一设备的同类型寄存器地址不可重复';
}
function syncAddrDecHint(){
  const addrHint = $('#dAddrHint');
  if(addrHint) addrHint.textContent = addrDecHintText();
}
/* 应用进制：控件显隐 / 表头角标 / 抽屉标签 / 表格地址单元格 / 抽屉输入框 */
function applyAddrRadix(){
  const isModbus = curProto === 'modbus';
  const hasDev = !$('.points').classList.contains('no-device');
  $('#addrRadixBox').style.display = (isModbus && hasDev) ? '' : 'none';
  $('#dAddrLabel').textContent = `寄存器地址 (${addrRadix.toUpperCase()})`;
  /* 输入提示与占位随进制切换：DEC 模式下仍显示 HEX 示例最容易把地址输错 */
  syncAddrDecHint();
  const addrInput = $('#dAddr');
  if(addrInput) addrInput.placeholder = addrRadix === 'dec' ? '如 10' : '如 000A 或 000AH，H 可省略';
  const tag = $('#addrRadixTag'); if(tag) tag.textContent = addrRadix.toUpperCase();
  /* 列下标必须与当前密度实际渲染的列同源（compact 下 addr 是第 5 列，不是 PROTO_COLS 的第 7 列） */
  const cols = visiblePointCols(curProto) || [];
  const idx = cols.findIndex(c => c.k === 'addr');
  if(isModbus && idx >= 0){
    $$('#pointRows tr').forEach(tr => {
      const pt = devicePoints[tr.dataset.dev]?.[+tr.dataset.i];
      const td = tr.children[idx];
      if(pt && td) td.textContent = showAddr(pt.addr);
    });
  }
  const tr = $('#pointRows tr.sel');
  const pt = tr && devicePoints[tr.dataset.dev]?.[+tr.dataset.i];
  if(pt) $('#dAddr').value = showAddr(pt.addr);
  syncAddrDecHint();
}
/* 设备在线唯一口径：与左侧树计数、树圆点/上下文状态条同源，
   已连接且调试中、未停用、且未被采集状态判离线；避免状态栏与左栏给出两个在线数 */
function isDeviceOnline(m){
  if(!m || m.enabled === '停用' || m.offline === true) return false;
  if(typeof runtime === 'undefined') return true;
  return !!(runtime.conn && runtime.collect);
}
/* 状态栏统计：与概览页同源（通道 / 设备 / 测点 / 在线数），避免硬编码与真实数据不一致 */
function syncStatus(){
  const devTotal = Object.keys(deviceMeta).length;
  /* 在线数直接由数据模型统计：此前读树行的 dot 类和「离线」文案，改一处文案就会算错 */
  const online = Object.values(deviceMeta).filter(isDeviceOnline).length;
  /* 主语写明「设备」，与概览页 KPI「通道已连接」区分，避免两个不同口径的数字并列时误读 */
  const on = $('#stOnline'); if(on) on.textContent = '设备在线 ' + online + ' / ' + devTotal;
  const sc = $('#stScale');
  if(sc) sc.textContent = '通道 ' + $$('#tree .tree-row.ch').length + ' · 设备 ' + devTotal
    + ' · 测点 ' + Object.keys(devicePoints).reduce((n,d)=>n+(devicePoints[d]||[]).length,0);
  /* 状态栏采集间隔取驱动级「南向采集参数」的采集周期范围：
     点位属性抽屉已不再配置通信参数，采集周期统一由驱动表单维护，避免两处口径打架。 */
  const gaps = [];
  Object.keys(driverConfigs).forEach(id => {
    const n = Number(drvAcq(driverConfigs[id]).cycle);
    if(Number.isFinite(n) && n > 0) gaps.push(n);
  });
  const cyc = $('#stCycle');
  if(cyc){
    if(!gaps.length) cyc.textContent = '采集间隔 —';
    else{
      const mn = Math.min.apply(null, gaps), mx = Math.max.apply(null, gaps);
      cyc.textContent = mn === mx ? ('采集间隔 ' + mn + ' ms') : ('采集间隔 ' + mn + '–' + mx + ' ms');
    }
  }
  if(typeof syncPointContext === 'function') syncPointContext();
}
