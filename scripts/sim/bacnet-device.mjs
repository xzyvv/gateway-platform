#!/usr/bin/env node
/**
 * 独立 BACnet/IP 设备模拟器（Node 原生 dgram，无第三方依赖）
 *
 * 用于在没有物理 BACnet 设备时验证网关南向采集链路：
 * 真实 UDP 报文，帧格式与 gateway-core 的 BacnetCollector 生产实现对齐
 * （参考 gateway-core/src/south/protocol/bacnet/tests/simulated_device.rs）。
 *
 * 支持服务：
 *   - ReadProperty (12)：返回 ComplexACK（Present_Value，REAL）
 *   - ReadPropertyMultiple (14)：按请求对象列表返回 ComplexACK
 *   - WriteProperty (15)：REAL / ENUMERATED 写入内存并回 SimpleACK
 * 其余报文（Who-Is、COV 订阅等）忽略，不回包。
 *
 * 用法：
 *   node scripts/sim/bacnet-device.mjs
 *   node scripts/sim/bacnet-device.mjs --host 0.0.0.0 --port 47808
 *   node scripts/sim/bacnet-device.mjs --quiet
 */
import dgram from 'node:dgram';

// 对象类型（BACnet Object ID 高 10 位）
const OBJECT_ANALOG_INPUT = 0;
const OBJECT_ANALOG_OUTPUT = 1;
const OBJECT_ANALOG_VALUE = 2;
const OBJECT_BINARY_INPUT = 3;
const OBJECT_BINARY_OUTPUT = 4;
const OBJECT_BINARY_VALUE = 5;

// 服务选择
const SERVICE_READ_PROPERTY = 12;
const SERVICE_READ_PROPERTY_MULTIPLE = 14;
const SERVICE_WRITE_PROPERTY = 15;

// 应用标签
const TAG_REAL = 4;
const TAG_ENUMERATED = 9;

// 预置示例对象
const DEFAULT_OBJECTS = [
  { type: OBJECT_ANALOG_INPUT, instance: 1, name: 'analog-input:1', value: 12.5 },
  { type: OBJECT_ANALOG_VALUE, instance: 100, name: 'analog-value:100', value: 3.25 },
  { type: OBJECT_ANALOG_OUTPUT, instance: 5, name: 'analog-output:5', value: 0.0 },
];

const TYPE_NAMES = {
  [OBJECT_ANALOG_INPUT]: 'analog-input',
  [OBJECT_ANALOG_OUTPUT]: 'analog-output',
  [OBJECT_ANALOG_VALUE]: 'analog-value',
  [OBJECT_BINARY_INPUT]: 'binary-input',
  [OBJECT_BINARY_OUTPUT]: 'binary-output',
  [OBJECT_BINARY_VALUE]: 'binary-value',
};

/** 对象 ID 编码：object_type(10 位) << 22 | instance(22 位) */
function oidOf(type, instance) {
  return (((type & 0x3ff) << 22) | (instance & 0x3fffff)) >>> 0;
}

function describeOid(oid) {
  const type = (oid >>> 22) & 0x3ff;
  const instance = oid & 0x3fffff;
  const name = TYPE_NAMES[type];
  return `${name ?? type}:${instance}`;
}

function fmtValue(v) {
  return String(Number(v.toFixed(6)));
}

/** BVLC(Original-Unicast-NPDU) + NPDU(version=1, control=0) 包裹 APDU */
function wrapApdu(apdu) {
  const total = 4 + 2 + apdu.length;
  const pkt = Buffer.alloc(total);
  pkt[0] = 0x81;
  pkt[1] = 0x0a;
  pkt.writeUInt16BE(total, 2);
  pkt[4] = 0x01;
  pkt[5] = 0x00;
  apdu.copy(pkt, 6);
  return pkt;
}

/** ReadProperty ComplexACK：objectIdentifier[0] + propertyIdentifier[1] + propertyValue[3](REAL) */
function buildReadPropertyAck(invokeId, oid, value) {
  const apdu = Buffer.alloc(17);
  apdu[0] = 0x30;
  apdu[1] = invokeId;
  apdu[2] = SERVICE_READ_PROPERTY;
  apdu[3] = 0x0c; // context tag 0, length 4
  apdu.writeUInt32BE(oid, 4);
  apdu[8] = 0x19; // context tag 1, length 1
  apdu[9] = 0x55; // propertyIdentifier = 85 (Present_Value)
  apdu[10] = 0x3e; // opening tag 3 (propertyValue)
  apdu[11] = (TAG_REAL << 4) | 4;
  apdu.writeFloatBE(value, 12);
  apdu[16] = 0x3f; // closing tag 3
  return wrapApdu(apdu);
}

/** RPM-ACK：按请求对象顺序逐个回当前值（每个结果 16 字节） */
function buildRpmAck(invokeId, entries) {
  const apdu = Buffer.alloc(3 + entries.length * 16);
  apdu[0] = 0x30;
  apdu[1] = invokeId;
  apdu[2] = SERVICE_READ_PROPERTY_MULTIPLE;
  let pos = 3;
  for (const [oid, value] of entries) {
    apdu[pos++] = 0x0c;
    apdu.writeUInt32BE(oid, pos);
    pos += 4;
    apdu[pos++] = 0x1e; // opening tag 1 (listOfResults)
    apdu[pos++] = 0x29; // context tag 2, length 1
    apdu[pos++] = 0x55; // propertyIdentifier = 85
    apdu[pos++] = 0x4e; // opening tag 4 (propertyValue)
    apdu[pos++] = 0x44; // application REAL, length 4
    apdu.writeFloatBE(value, pos);
    pos += 4;
    apdu[pos++] = 0x4f; // closing tag 4
    apdu[pos++] = 0x1f; // closing tag 1
  }
  return wrapApdu(apdu);
}

/**
 * 跳过 NPDU 头得到 APDU 切片（与生产 BacnetCollector::skip_npdu 同逻辑）。
 * 支持 control bit6(DNET) / bit5(SNET)，网络层消息返回 null。
 */
function skipNpdu(data) {
  if (data.length < 2) return null;
  const control = data[1];
  if ((control & 0x80) !== 0) return null;
  let offset = 2;
  if ((control & 0x40) !== 0) {
    if (data.length < offset + 3) return null;
    const dlen = data[offset + 2];
    const total = 2 + 1 + dlen + 1;
    if (data.length < offset + total) return null;
    offset += total;
  }
  if ((control & 0x20) !== 0) {
    if (data.length < offset + 3) return null;
    const slen = data[offset + 2];
    const total = 2 + 1 + slen;
    if (data.length < offset + total) return null;
    offset += total;
  }
  if (data.length < offset) return null;
  return data.subarray(offset);
}

/**
 * 处理一个 UDP 数据报，返回待回包 Buffer；无需回包返回 null。
 * 回包由调用方发回请求源地址端口。
 */
function handlePacket(msg, memory, log) {
  const n = msg.length;
  if (n < 10 || msg[0] !== 0x81) return null;
  const apdu = skipNpdu(msg.subarray(4, n));
  if (!apdu) return null;
  // 仅处理 Confirmed-Request（0x00）；Unconfirmed（Who-Is 等）直接忽略
  if (apdu.length < 4 || apdu[0] !== 0x00) return null;

  const invoke = apdu[2];
  const service = apdu[3];
  switch (service) {
    case SERVICE_READ_PROPERTY: {
      if (apdu.length < 9 || apdu[4] !== 0x0c) return null;
      const oid = apdu.readUInt32BE(5);
      const value = memory.has(oid) ? memory.get(oid) : 0.0;
      log(`单点读 ${describeOid(oid)} = ${fmtValue(value)}`);
      return buildReadPropertyAck(invoke, oid, value);
    }
    case SERVICE_READ_PROPERTY_MULTIPLE: {
      // 每个 ReadAccessSpecification = 0x0C + oid(4) + 0x1E...0x1F
      const oids = [];
      let pos = 4;
      while (pos + 5 <= apdu.length && apdu[pos] === 0x0c) {
        oids.push(apdu.readUInt32BE(pos + 1));
        pos += 5;
        while (pos < apdu.length && apdu[pos] !== 0x1f) pos += 1;
        pos += 1; // 跳过 closing tag 1
      }
      const entries = oids.map((oid) => [oid, memory.has(oid) ? memory.get(oid) : 0.0]);
      log(`批量读 ${entries.map(([oid, v]) => `${describeOid(oid)}=${fmtValue(v)}`).join(', ')}`);
      return buildRpmAck(invoke, entries);
    }
    case SERVICE_WRITE_PROPERTY: {
      // 布局：头(4) + 0x0C + oid(4) + 0x19 0x55 + 0x3E + 值标签 + 值 + 0x3F...
      if (apdu.length < 17 || apdu[4] !== 0x0c) return null;
      const oid = apdu.readUInt32BE(5);
      let value;
      if (apdu[12] === ((TAG_REAL << 4) | 4)) {
        value = apdu.readFloatBE(13);
      } else if (apdu[12] === ((TAG_ENUMERATED << 4) | 1)) {
        value = apdu[13];
      } else {
        return null;
      }
      memory.set(oid, value);
      log(`写入 ${describeOid(oid)} = ${fmtValue(value)}（已回 SimpleACK）`);
      return wrapApdu(Buffer.from([0x20, invoke, SERVICE_WRITE_PROPERTY]));
    }
    default:
      // 忽略 COV 订阅（service 27）等未支持服务
      log(`忽略未支持服务 service=${service} (invoke=${invoke})`);
      return null;
  }
}

function parseArgs(argv) {
  const opts = { host: '127.0.0.1', port: 47808, quiet: false, help: false };
  const needValue = (i, name) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) {
      console.error(`参数 ${name} 缺少取值`);
      process.exit(2);
    }
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (a === '--host') {
      opts.host = needValue(i, a);
      i += 1;
    } else if (a.startsWith('--host=')) {
      opts.host = a.slice('--host='.length);
    } else if (a === '--port') {
      opts.port = Number(needValue(i, a));
      i += 1;
    } else if (a.startsWith('--port=')) {
      opts.port = Number(a.slice('--port='.length));
    } else if (a === '--quiet') {
      opts.quiet = true;
    } else {
      console.error(`未知参数: ${a}（使用 --help 查看用法）`);
      process.exit(2);
    }
  }
  if (!opts.host) {
    console.error('--host 不能为空');
    process.exit(2);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    console.error(`--port 必须是 0~65535 的整数，当前: ${opts.port}`);
    process.exit(2);
  }
  return opts;
}

function printHelp() {
  console.log(`BACnet/IP 设备模拟器（独立调试脚本，Node 内置模块无依赖）

用法：
  node scripts/sim/bacnet-device.mjs [选项]

选项：
  --host <addr>   监听地址，默认 127.0.0.1
  --port <port>   UDP 监听端口，默认 47808（BACnet/IP 标准端口）
  --quiet         不打印请求日志
  -h, --help      显示帮助

支持的服务：
  ReadProperty(12) / ReadPropertyMultiple(14) / WriteProperty(15，REAL 与 ENUMERATED)
  其余报文（Who-Is、COV 订阅等）忽略且不回包

预置示例对象（point.address 示例）：
  analog-input:1     当前值 12.5
  analog-value:100   当前值 3.25
  analog-output:5    当前值 0

网关配置提示：
  南向协议选 bacnet，总线 tcp_addr 填 127.0.0.1:47808（与 --host/--port 一致）
  point.address 填 analog-input:1 / analog-value:100 / analog-output:5`);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  printHelp();
  process.exit(0);
}

const memory = new Map();
for (const obj of DEFAULT_OBJECTS) {
  memory.set(oidOf(obj.type, obj.instance), obj.value);
}

const socket = dgram.createSocket('udp4');
let shuttingDown = false;

function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n[BACnet] 收到退出信号，正在停止模拟器...');
  try {
    socket.close(() => process.exit(code));
  } catch {
    process.exit(code);
  }
}

socket.on('error', (err) => {
  console.error(`[BACnet] UDP 错误: ${err.message}`);
  if (!shuttingDown) process.exit(1);
});

socket.on('message', (msg, rinfo) => {
  const from = `${rinfo.address}:${rinfo.port}`;
  const log = opts.quiet ? () => {} : (text) => console.log(`[BACnet] 来自 ${from} ${text}`);
  let reply = null;
  try {
    reply = handlePacket(msg, memory, log);
  } catch (err) {
    if (!opts.quiet) console.error(`[BACnet] 来自 ${from} 报文解析失败: ${err.message}`);
    return;
  }
  if (!reply) return;
  socket.send(reply, rinfo.port, rinfo.address, (err) => {
    if (err && !opts.quiet) {
      console.error(`[BACnet] 回包发送到 ${from} 失败: ${err.message}`);
    }
  });
});

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

socket.bind(opts.port, opts.host, () => {
  const addr = socket.address();
  const port = addr.port;
  const hintHost = opts.host === '0.0.0.0' ? '127.0.0.1' : opts.host;
  console.log(`BACnet/IP 设备模拟器已启动，监听 ${addr.address}:${port} (UDP)`);
  console.log('');
  console.log('预置示例对象（point.address -> 当前值）：');
  for (const obj of DEFAULT_OBJECTS) {
    console.log(`  ${obj.name.padEnd(18)} = ${fmtValue(obj.value)}`);
  }
  console.log('');
  console.log('网关配置提示：');
  console.log('  南向协议: bacnet');
  console.log(`  总线 tcp_addr: ${hintHost}:${port}`);
  console.log('  point.address 示例: analog-input:1 / analog-value:100 / analog-output:5');
  if (!opts.quiet) {
    console.log('');
    console.log('等待网关请求中（Ctrl+C 退出）...');
  }
});
