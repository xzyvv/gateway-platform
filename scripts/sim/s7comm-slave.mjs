#!/usr/bin/env node
/**
 * 独立 S7comm 从站模拟器（Node 原生 net，无第三方依赖）。
 *
 * 用于本地联调网关南向 s7comm 采集：实现 TPKT / COTP / S7comm 三层最小协议栈，
 * 维护 (db, area, byte_offset) -> 字节 的内存，支持多 item Read Var / Write Var、
 * Read SZL（组件标识）与 TPKT 分片/粘包读取。帧格式与
 * gateway-core/src/south/protocol/s7comm/frames 的生产收发路径对齐。
 *
 * 用法：
 *   node scripts/sim/s7comm-slave.mjs
 *   node scripts/sim/s7comm-slave.mjs --port 1102
 *   node scripts/sim/s7comm-slave.mjs --host 0.0.0.0 --port 1102 --quiet
 */
import net from 'node:net';

// ===== 协议常量（与 gateway-core/src/south/protocol/s7comm/frames/mod.rs 一致）=====
const AREA_INPUTS = 0x81; // I 区
const AREA_OUTPUTS = 0x82; // Q 区
const AREA_MARKERS = 0x83; // M 区
const AREA_DB = 0x84; // DB 区

const TS_BIT = 0x03;
const TS_BYTE = 0x04;

const PDU_JOB = 0x01;
const PDU_ACK = 0x03;
const PDU_USERDATA = 0x07;

const FUNC_SETUP = 0xf0;
const FUNC_READ = 0x04;
const FUNC_WRITE = 0x05;

const RET_OK = 0xff;

const SZL_PARAM = Buffer.from([0x00, 0x01, 0x12, 0x04, 0x11, 0x44, 0x01, 0x00]);

// 与 frames/link.rs 的 MAX_TPKT_LEN（4 + 1024）保持同一量级，留出余量
const MAX_TPKT_BYTES = 4096;

const USAGE = `S7comm 从站模拟器（TPKT/COTP/S7comm，仅用 Node 内置模块）

用法：
  node scripts/sim/s7comm-slave.mjs [选项]

选项：
  --host <addr>   监听地址，默认 127.0.0.1
  --port <port>   监听端口，默认 102；本地联调常用 --port 1102（0 表示由系统分配）
  --quiet, -q     静默运行期日志（连接/读写日志），仅保留启动信息
  -h, --help      显示帮助

支持报文：
  COTP CR -> CC、S7 Setup Communication -> Ack（协商 PDU=480）
  Read Var / Write Var（单 item 与多 item，支持 DB/M/I/Q 区）
  Read SZL（Userdata，返回组件标识 Ack，回显 PDU reference）
  TPKT 分片与粘包自动重组

地址格式（Snap7 兼容，按 area/offset 存取内存）：
  DB1.DBD0    DB1 偏移 0，4 字节（默认 REAL）
  DB1.DBW4    DB1 偏移 4，2 字节（默认 INT）
  DB1.DBB0    DB1 偏移 0，1 字节
  DB1.DBX0.0  DB1 偏移 0 第 0 位
  MW0 / MD0 / MB0 / M0.0     M 区（area=0x83）
  IW0 / IB0 / ID0 / I0.0     I 区（area=0x81）
  QW0 / QB0 / QD0 / Q0.0     Q 区（area=0x82）

预置示例点位（网关启动即可读到非零值）：
  DB1.DBD0 = 42.5（REAL，4 字节大端浮点）
  DB1.DBW4 = 123 （INT，2 字节大端整数）
  MW0      = 456 （INT，2 字节大端整数）

网关配置提示：
  bus:   {"port_name":"s7-sim","protocol":"s7comm","tcp_addr":"127.0.0.1:102?rack=0&slot=2","timeout_ms":2000}
  point: {"id":"s7.db1_dbd0","bus":"s7-sim","protocol":"s7comm","address":"DB1.DBD0","data_type":"real","interval":1}
  使用 --port 1102 时把 tcp_addr 端口改为 1102。`;

function parseArgs(argv) {
  const opts = { host: '127.0.0.1', port: 102, quiet: false, help: false };
  const needValue = (i, name) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) {
      console.error(`参数 ${name} 缺少取值（使用 --help 查看用法）`);
      process.exit(2);
    }
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      opts.help = true;
    } else if (a === '--quiet' || a === '-q') {
      opts.quiet = true;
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
    } else {
      console.error(`未知参数: ${a}（使用 --help 查看用法）`);
      process.exit(2);
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    console.error(`--port 必须是 0~65535 的整数，当前: ${opts.port}`);
    process.exit(2);
  }
  if (!opts.host) {
    console.error('--host 不能为空');
    process.exit(2);
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(USAGE);
  process.exit(0);
}

function log(msg) {
  if (!opts.quiet) console.log(msg);
}

// ===== 内存模型：key = `${db}:${area}:${byteOffset}` -> Buffer =====
const memory = new Map();

function memKey(db, area, offset) {
  return `${db}:${area}:${offset}`;
}

function setPreset(db, area, offset, buf) {
  memory.set(memKey(db, area, offset), buf);
}

{
  // DB1.DBD0 REAL = 42.5（4 字节大端浮点）
  const dbd0 = Buffer.alloc(4);
  dbd0.writeFloatBE(42.5, 0);
  setPreset(1, AREA_DB, 0, dbd0);
  // DB1.DBW4 INT = 123（2 字节大端整数）
  const dbw4 = Buffer.alloc(2);
  dbw4.writeInt16BE(123, 0);
  setPreset(1, AREA_DB, 4, dbw4);
  // MW0 INT = 456（M 区 area=0x83，2 字节大端整数）
  const mw0 = Buffer.alloc(2);
  mw0.writeInt16BE(456, 0);
  setPreset(0, AREA_MARKERS, 0, mw0);
}

function hex(buf) {
  return buf.length === 0
    ? '(空)'
    : (buf.toString('hex').toUpperCase().match(/../g) ?? []).join(' ');
}

function addrLabel(db, area, offset) {
  switch (area) {
    case AREA_DB:
      return `DB${db}[off=${offset}]`;
    case AREA_MARKERS:
      return `M[off=${offset}]`;
    case AREA_INPUTS:
      return `I[off=${offset}]`;
    case AREA_OUTPUTS:
      return `Q[off=${offset}]`;
    default:
      return `area=0x${area.toString(16).toUpperCase().padStart(2, '0')}[off=${offset}]`;
  }
}

// ===== 帧构造（body 均不含 4 字节 TPKT 头）=====

/** COTP Connect Confirm（0xD0） */
function cotpCcBody() {
  return Buffer.from([0x11, 0xd0, 0x00, 0x01, 0x00, 0x01, 0x00]);
}

/** S7 Setup Communication Ack（协商 PDU size = 480） */
function setupAckBody() {
  return Buffer.from([
    0x02, 0xf0, 0x80, // COTP DT
    0x32, PDU_ACK, 0x00, 0x00, 0x00, 0x01, // S7 基础头：协议/类型/保留/PDU ref
    0x00, 0x08, // Parameter length = 8
    0x00, 0x00, // Data length = 0
    0x00, 0x00, // Error class + Error code
    FUNC_SETUP, 0x01, 0x01, 0x00, 0x01, 0x00, 0x01, 0xe0, // PDU = 0x01E0 = 480
  ]);
}

/** Read SZL Ack（Userdata，单条 34 字节组件标识记录，含可打印订货号） */
function szlAckBody() {
  const record = Buffer.alloc(34, 0x00);
  record.write('6ES7 315-2AG10-0AB0', 0, 'ascii');
  const listLen = 8 + record.length; // 42：部分列表长度（含 8 字节 SZL 头）
  const data = Buffer.alloc(12 + record.length); // 46
  data[0] = RET_OK;
  data[1] = 0x09; // transport size
  data.writeUInt16BE(listLen + 8, 2); // 此后数据长度 = 8 + list_len
  data.writeUInt16BE(0x0011, 4); // SZL-ID：组件标识
  data.writeUInt16BE(0x0001, 6); // SZL-Index
  data.writeUInt16BE(listLen, 8); // 部分列表长度
  data.writeUInt16BE(0x0001, 10); // 记录条数
  record.copy(data, 12);

  const body = Buffer.alloc(3 + 10 + SZL_PARAM.length + data.length);
  body[0] = 0x02;
  body[1] = 0xf0;
  body[2] = 0x80;
  body[3] = 0x32; // Protocol ID
  body[4] = PDU_USERDATA; // PDU type：Userdata 头 10 字节（无 Error class/code）
  body[5] = 0x00;
  body[6] = 0x00;
  body.writeUInt16BE(0x0001, 7); // PDU reference（稍后回显）
  body.writeUInt16BE(SZL_PARAM.length, 9); // Parameter length = 8
  body.writeUInt16BE(data.length, 11); // Data length
  SZL_PARAM.copy(body, 13);
  data.copy(body, 13 + SZL_PARAM.length);
  return body;
}

/** 多 item Read Var Ack（每项：return_code + transport_size + len + value + 奇数长度填充） */
function readAckBody(items) {
  let dataLen = 0;
  for (const it of items) {
    dataLen += 4 + it.value.length + (it.value.length % 2);
  }
  // COTP(3) + Ack-Data 头(12) + Parameter(2) + Data
  const body = Buffer.alloc(3 + 12 + 2 + dataLen);
  body[0] = 0x02;
  body[1] = 0xf0;
  body[2] = 0x80;
  body[3] = 0x32;
  body[4] = PDU_ACK;
  body[5] = 0x00;
  body[6] = 0x00;
  body.writeUInt16BE(0x0001, 7); // PDU reference（稍后回显）
  body.writeUInt16BE(2, 9); // Parameter length
  body.writeUInt16BE(dataLen, 11); // Data length
  body[13] = 0x00; // Error class
  body[14] = 0x00; // Error code
  body[15] = FUNC_READ;
  body[16] = items.length & 0xff;
  let pos = 17;
  for (const it of items) {
    body[pos] = RET_OK;
    body[pos + 1] = it.ts;
    body.writeUInt16BE(it.value.length, pos + 2);
    it.value.copy(body, pos + 4);
    pos += 4 + it.value.length;
    if (it.value.length % 2) {
      body[pos] = 0x00; // 奇数长度补 1 字节 0x00
      pos += 1;
    }
  }
  return body;
}

/** 多 item Write Var Ack（每项 data 段 return code = 0xFF） */
function writeAckBody(itemCount) {
  const body = Buffer.alloc(3 + 12 + 2 + itemCount);
  body[0] = 0x02;
  body[1] = 0xf0;
  body[2] = 0x80;
  body[3] = 0x32;
  body[4] = PDU_ACK;
  body[5] = 0x00;
  body[6] = 0x00;
  body.writeUInt16BE(0x0001, 7); // PDU reference（稍后回显）
  body.writeUInt16BE(2, 9); // Parameter length
  body.writeUInt16BE(itemCount, 11); // Data length
  body[13] = 0x00;
  body[14] = 0x00;
  body[15] = FUNC_WRITE;
  body[16] = itemCount & 0xff;
  body.fill(RET_OK, 17, 17 + itemCount);
  return body;
}

/** 回显请求的 PDU reference（COTP 3 字节之后 s7[4..6]，即 body[7..9]） */
function echoPduRef(reqBody, ackBody) {
  if (reqBody.length >= 9 && ackBody.length >= 9) {
    ackBody[7] = reqBody[7];
    ackBody[8] = reqBody[8];
  }
}

/** 解析 12 字节 VariableSpec，返回 { db, area, offset, ts, num } */
function parseSpec(spec) {
  const ts = spec[3];
  const num = spec.readUInt16BE(4);
  const db = spec.readUInt16BE(6);
  const area = spec[8];
  const bitAddr = ((spec[9] << 16) | (spec[10] << 8) | spec[11]) >>> 0;
  return { db, area, offset: bitAddr >>> 3, ts, num };
}

/** 按 TPKT 封装并写出 */
function writeTpkt(socket, body) {
  const total = 4 + body.length;
  if (total > 0xffff) {
    throw new Error(`响应帧过长: ${total}`);
  }
  const frame = Buffer.alloc(total);
  frame[0] = 0x03;
  frame[1] = 0x00;
  frame.writeUInt16BE(total, 2);
  body.copy(frame, 4);
  if (!socket.destroyed) socket.write(frame);
}

/**
 * 处理一个 TPKT body，返回要回写的 body；返回 null 表示连接应关闭。
 */
function handleFrame(body, peer) {
  if (body.length < 2) return null;

  // COTP Connect Request（0xE0）-> Connect Confirm
  if (body[1] === 0xe0) {
    log(`[握手] COTP CR -> CC (${peer})`);
    return cotpCcBody();
  }

  // S7 协议 ID 必须为 0x32
  if (body.length < 5 || body[3] !== 0x32) {
    log(`[错误] 非法帧（长度=${body.length}）`);
    return null;
  }

  const pduType = body[4];

  // Userdata：Read SZL
  if (pduType === PDU_USERDATA) {
    const ack = szlAckBody();
    echoPduRef(body, ack);
    log(`[SZL] Read SZL -> 组件标识 6ES7 315-2AG10-0AB0 (PDU ref=0x${body
      .readUInt16BE(7)
      .toString(16)
      .padStart(4, '0')})`);
    return ack;
  }

  if (pduType !== PDU_JOB || body.length < 15) {
    log(`[错误] 不支持的 PDU 类型 0x${pduType.toString(16).toUpperCase()}`);
    return null;
  }

  const paramLen = body.readUInt16BE(9);
  const functionCode = body[13];
  const itemCount = body[14];

  // S7 Setup Communication
  if (functionCode === FUNC_SETUP) {
    const ack = setupAckBody();
    echoPduRef(body, ack);
    log(`[握手] Setup Communication -> Ack (PDU=480, ${peer})`);
    return ack;
  }

  if (itemCount === 0 || body.length < 15 + 12 * itemCount) {
    log('[错误] Read/Write Var item 数量非法或参数段截断');
    return null;
  }

  if (functionCode === FUNC_WRITE) {
    // 数据段位于 Job 头(13) + param_len 之后
    let dataPos = 13 + paramLen;
    for (let i = 0; i < itemCount; i += 1) {
      const spec = body.subarray(15 + 12 * i, 27 + 12 * i);
      const { db, area, offset } = parseSpec(spec);
      if (dataPos + 4 > body.length) {
        log('[错误] Write Var 数据段截断');
        return null;
      }
      const len = body.readUInt16BE(dataPos + 2);
      if (dataPos + 4 + len > body.length) {
        log('[错误] Write Var 值数据截断');
        return null;
      }
      const value = Buffer.from(body.subarray(dataPos + 4, dataPos + 4 + len));
      memory.set(memKey(db, area, offset), value);
      log(`[写] ${addrLabel(db, area, offset)} ${len}B <- ${hex(value)}`);
      // 值长度奇数时数据段补 1 字节 0x00（与 build_write_var_multi 的偶对齐一致）
      dataPos += 4 + len + (len % 2);
    }
    const ack = writeAckBody(itemCount);
    echoPduRef(body, ack);
    return ack;
  }

  if (functionCode === FUNC_READ) {
    const items = [];
    for (let i = 0; i < itemCount; i += 1) {
      const spec = body.subarray(15 + 12 * i, 27 + 12 * i);
      const { db, area, offset, ts, num } = parseSpec(spec);
      const len = ts === TS_BIT ? Math.max(1, Math.ceil(num / 8)) : num;
      const value = Buffer.alloc(len); // 内存为空时保持全零
      const stored = memory.get(memKey(db, area, offset));
      if (stored) {
        stored.copy(value, 0, 0, Math.min(stored.length, len));
      }
      log(`[读] ${addrLabel(db, area, offset)} ${len}B -> ${hex(value)}`);
      items.push({ value, ts });
    }
    const ack = readAckBody(items);
    echoPduRef(body, ack);
    return ack;
  }

  log(`[错误] 不支持的功能码 0x${functionCode.toString(16).toUpperCase()}`);
  return null;
}

// ===== TCP 服务 =====
const sockets = new Set();

const server = net.createServer((socket) => {
  sockets.add(socket);
  const peer = `${socket.remoteAddress ?? '?'}:${socket.remotePort ?? '?'}`;
  log(`[连接] ${peer}`);

  let buf = Buffer.alloc(0);
  let closed = false;
  const closeBadFrame = (reason) => {
    if (closed) return;
    closed = true;
    log(`[错误] ${reason}，关闭连接 ${peer}`);
    socket.destroy();
  };

  socket.on('data', (chunk) => {
    if (closed) return;
    buf = Buffer.concat([buf, chunk]);
    // 循环切帧：同时处理 TPKT 分片（不足一帧等待）与粘包（一包多帧）
    for (;;) {
      if (buf.length < 4) break;
      if (buf[0] !== 0x03 || buf[1] !== 0x00) {
        closeBadFrame(`非法 TPKT 头 0x${buf[0].toString(16)} 0x${buf[1].toString(16)}`);
        return;
      }
      const total = buf.readUInt16BE(2);
      if (total < 4) {
        closeBadFrame(`TPKT 长度非法: ${total}`);
        return;
      }
      if (total > MAX_TPKT_BYTES) {
        closeBadFrame(`TPKT 长度超限: ${total} > ${MAX_TPKT_BYTES}`);
        return;
      }
      if (buf.length < total) break; // 分片：等待后续字节
      const body = buf.subarray(4, total);
      buf = buf.subarray(total);
      let ack;
      try {
        ack = handleFrame(body, peer);
      } catch (err) {
        closeBadFrame(`处理帧异常: ${err.message}`);
        return;
      }
      if (!ack) {
        closeBadFrame('无法处理的请求帧');
        return;
      }
      try {
        writeTpkt(socket, ack);
      } catch (err) {
        closeBadFrame(`发送响应失败: ${err.message}`);
        return;
      }
    }
  });

  socket.on('error', (err) => {
    if (!opts.quiet && err.code !== 'ECONNRESET') {
      console.error(`[错误] 连接 ${peer}: ${err.message}`);
    }
  });

  socket.on('close', () => {
    sockets.delete(socket);
    log(`[断开] ${peer}`);
  });
});

server.on('error', (err) => {
  console.error(`监听 ${opts.host}:${opts.port} 失败: ${err.message}`);
  process.exit(1);
});

server.listen(opts.port, opts.host, () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;
  const displayHost = opts.host === '0.0.0.0' || opts.host === '::' ? '127.0.0.1' : opts.host;
  console.log('S7comm 从站模拟器已启动（TPKT/COTP/S7comm）');
  console.log(`监听地址: ${opts.host}:${actualPort}`);
  console.log('预置示例点位:');
  console.log('  DB1.DBD0  REAL = 42.5  (area=0x84, db=1, offset=0, 4 字节大端浮点)');
  console.log('  DB1.DBW4  INT  = 123   (area=0x84, db=1, offset=4, 2 字节大端整数)');
  console.log('  MW0       INT  = 456   (area=0x83, db=0, offset=0, 2 字节大端整数)');
  console.log('网关配置提示:');
  console.log(
    `  bus:   {"port_name":"s7-sim","protocol":"s7comm","tcp_addr":"${displayHost}:${actualPort}?rack=0&slot=2","timeout_ms":2000}`,
  );
  console.log(
    '  point: {"id":"s7.db1_dbd0","bus":"s7-sim","protocol":"s7comm","address":"DB1.DBD0","data_type":"real","interval":1}',
  );
  console.log(
    '  point: {"id":"s7.db1_dbw4","bus":"s7-sim","protocol":"s7comm","address":"DB1.DBW4","data_type":"int","interval":1}',
  );
  console.log(
    '  point: {"id":"s7.mw0","bus":"s7-sim","protocol":"s7comm","address":"MW0","data_type":"int","interval":1}',
  );
  console.log('按 Ctrl+C 退出');
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`\n收到 ${signal}，正在关闭...`);
  for (const s of sockets) s.destroy();
  server.close(() => process.exit(0));
  // 兜底：若连接关闭拖住事件循环，500ms 后强制退出
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
