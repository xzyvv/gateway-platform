#!/usr/bin/env node
/**
 * 独立 IEC 60870-5-104 从站模拟器（仅内置模块，无第三方依赖）
 *
 * 作用：本地起一个最小 IEC104 从站，用于联调/验证网关南向 Iec104Collector：
 *   - TCP 监听，支持多主站连接
 *   - U 帧：STARTDT act → con、STOPDT act → con、TESTFR act → con（keepalive 探测）
 *   - S 帧：记录主站确认序号 N(R)，不回包
 *   - I 帧对时（type=103）→ 激活确认（COT=7）
 *   - I 帧总召唤（type=100）→ 2 帧短浮点测量值（type=14, COT=20, CA=1, QDS=0）
 *     + 总召唤激活终止（type=100, COT=10, QOI=20）
 *   - I 帧控制命令（type=45/46/50）→ 回显并改为肯定激活确认（COT=7）
 *   - 每个连接独立维护 N(S)/N(R)（15-bit，模 32768 回绕）
 *
 * 与 gateway-core/src/south/protocol/iec104/tests/simulated_slave.rs 行为对齐；
 * 默认按 2 字节公共地址（CA=1 → 01 00）编码，与网关默认 asdu_addr_len=2 一致。
 *
 * 用法：
 *   node scripts/sim/iec104-slave.mjs
 *   node scripts/sim/iec104-slave.mjs --host 0.0.0.0 --port 2404
 *   node scripts/sim/iec104-slave.mjs --quiet
 */
import net from 'node:net';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 2404;

const START_BYTE = 0x68;
const MIN_APDU_LEN = 4;
const MAX_ASDU_LEN = 249;
const MAX_APDU_LEN = MIN_APDU_LEN + MAX_ASDU_LEN; // 253
const SEQ_MASK = 0x7fff;

// U 帧控制域首字节（功能位 one-hot）
const U_STARTDT_ACT = 0x07;
const U_STARTDT_CON = 0x0b;
const U_STOPDT_ACT = 0x13;
const U_STOPDT_CON = 0x23;
const U_TESTFR_ACT = 0x43;
const U_TESTFR_CON = 0x83;

// ASDU 类型标识
const TYPE_M_ME_NC_1 = 14; // 短浮点测量值
const TYPE_C_SC_NA_1 = 45; // 单点命令
const TYPE_C_DC_NA_1 = 46; // 双点命令
const TYPE_C_RC_NA_1 = 50; // 调节步命令
const TYPE_C_IC_NA_1 = 100; // 总召唤
const TYPE_C_CS_NA_1 = 103; // 对时

// 传送原因
const COT_ACTIVATION_CONFIRMATION = 7;
const COT_ACTIVATION_TERMINATION = 10;
const COT_RESPONSE_INTERROGATION = 20;

const COMMON_ADDR = 1; // CA=1（2 字节小端：01 00）
const QOI_STATION = 20;

// 总召唤返回的示例测量点（短浮点）
const MEASURE_POINTS = [
  { ioa: 100, value: 42.5 },
  { ioa: 101, value: -7.25 },
];

const COMMAND_NAMES = {
  [TYPE_C_SC_NA_1]: '单点命令',
  [TYPE_C_DC_NA_1]: '双点命令',
  [TYPE_C_RC_NA_1]: '调节步命令',
};

function failArg(message) {
  console.error(message);
  process.exit(2);
}

function parseArgs(argv) {
  const opts = {
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    quiet: false,
    help: false,
  };
  const needValue = (i, name) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) failArg(`参数 ${name} 缺少取值`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--host') { opts.host = needValue(i, a); i++; }
    else if (a === '--port') { opts.port = Number(needValue(i, a)); i++; }
    else if (a === '--quiet' || a === '-q') opts.quiet = true;
    else failArg(`未知参数: ${a}（使用 --help 查看用法）`);
  }
  if (!opts.host) failArg('--host 不能为空');
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    failArg(`--port 必须是 0~65535 的整数，当前: ${opts.port}`);
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

if (opts.help) {
  console.log(`IEC 60870-5-104 从站模拟器（独立调试脚本，无第三方依赖）

用法：
  node scripts/sim/iec104-slave.mjs [选项]

选项：
  --host <addr>   监听地址，默认 ${DEFAULT_HOST}
  --port <port>   监听端口，默认 ${DEFAULT_PORT}；传 0 由系统分配
  --quiet, -q     静默模式：不打印连接/总召唤/命令等运行日志
  -h, --help      显示帮助

从站行为（与网关 Iec104Collector 对接）：
  - STARTDT act → con、TESTFR act → con、STOPDT act → con，支持 S 帧确认
  - 对时（type=103）→ 激活确认（COT=7）
  - 总召唤（type=100）→ 短浮点测量值 IOA 100=42.5、IOA 101=-7.25
    （type=14, COT=20, CA=1, QDS=0）+ 激活终止（type=100, COT=10, QOI=20）
  - 控制命令（type=45/46/50）→ 肯定激活确认（COT=7）

网关配置提示：
  bus.protocol = "iec104"
  bus.tcp_addr = "${DEFAULT_HOST}:${DEFAULT_PORT}"（与 --host/--port 一致）
  point.address = "100" 或 "101"（十进制 IOA）`);
  process.exit(0);
}

function timestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

// 事件日志：--quiet 时静默
function log(message) {
  if (!opts.quiet) console.log(`[${timestamp()}] ${message}`);
}

// 告警日志：始终输出（stderr）
function warn(message) {
  console.error(`[${timestamp()}] ${message}`);
}

// ---------------- IEC104 帧构建 ----------------

function buildUFrame(cf0) {
  return Buffer.from([START_BYTE, 0x04, cf0, 0x00, 0x00, 0x00]);
}

function buildSFrame(nr) {
  const seq = nr & SEQ_MASK;
  return Buffer.from([
    START_BYTE,
    0x04,
    0x01,
    0x00,
    (seq << 1) & 0xff,
    (seq >> 7) & 0xff,
  ]);
}

function buildIFrame(ns, nr, asdu) {
  if (asdu.length > MAX_ASDU_LEN) {
    throw new Error(`ASDU 过长: ${asdu.length} > ${MAX_ASDU_LEN}`);
  }
  const send = ns & SEQ_MASK;
  const recv = nr & SEQ_MASK;
  const frame = Buffer.alloc(6 + asdu.length);
  frame[0] = START_BYTE;
  frame[1] = asdu.length + 4;
  frame[2] = (send << 1) & 0xff;
  frame[3] = (send >> 7) & 0xff;
  frame[4] = (recv << 1) & 0xff;
  frame[5] = (recv >> 7) & 0xff;
  Buffer.from(asdu).copy(frame, 6);
  return frame;
}

/**
 * 短浮点测量值 ASDU（type=14 M_ME_NC_1，单对象，COT=20，CA=1，QDS=0）
 * 布局：类型(1)+VSQ(1)+COT(1)+OA(1)+CA(2)+IOA(3)+短浮点(4)+QDS(1)
 */
function buildFloatMeasureAsdu(ioa, value) {
  const a = Buffer.alloc(14);
  a[0] = TYPE_M_ME_NC_1;
  a[1] = 0x01; // SQ=0, 对象数=1
  a[2] = COT_RESPONSE_INTERROGATION; // 20：响应站召唤
  a[3] = 0x00; // 源发地址
  a[4] = COMMON_ADDR & 0xff; // CA=1 低字节
  a[5] = 0x00; // CA 高字节
  a[6] = ioa & 0xff;
  a[7] = (ioa >> 8) & 0xff;
  a[8] = (ioa >> 16) & 0xff;
  a.writeFloatLE(value, 9);
  a[13] = 0x00; // QDS=0（Good）
  return a;
}

/** 总召唤激活终止：type=100, COT=10, CA=1, IOA=0, QOI=20 */
function buildInterrogationTerminationAsdu() {
  return Buffer.from([
    TYPE_C_IC_NA_1,
    0x01,
    COT_ACTIVATION_TERMINATION,
    0x00,
    COMMON_ADDR & 0xff,
    0x00,
    0x00,
    0x00,
    0x00,
    QOI_STATION,
  ]);
}

/** 由请求 ASDU 构造肯定激活确认：保留类型/CA/IOA/信息体，COT=7、OA=0 */
function buildPositiveConfirmAsdu(asdu) {
  if (asdu.length < 4) return Buffer.alloc(0);
  const confirm = Buffer.from(asdu);
  confirm[2] = COT_ACTIVATION_CONFIRMATION;
  confirm[3] = 0x00;
  return confirm;
}

// ---------------- 从站连接处理 ----------------

let nextConnId = 0;
const sockets = new Set();

function createConnection(socket) {
  const conn = {
    id: ++nextConnId,
    socket,
    peer: `${socket.remoteAddress || '?'}:${socket.remotePort ?? '?'}`,
    sendSeq: 0, // 下一个发出的 I 帧序号 N(S)
    recvSeq: 0, // 下一个期望收到的主站 I 帧序号 N(S)，也作为 I 帧 N(R) 捎带
    peerAck: 0, // 主站最近一次确认的 N(R)
    started: false,
    closed: false,
    buffer: Buffer.alloc(0),
  };
  return conn;
}

function sendFrame(conn, frame) {
  if (conn.closed || conn.socket.destroyed) return;
  conn.socket.write(frame);
}

function sendIFrame(conn, asdu) {
  const frame = buildIFrame(conn.sendSeq, conn.recvSeq, asdu);
  conn.sendSeq = (conn.sendSeq + 1) & SEQ_MASK;
  sendFrame(conn, frame);
}

function readU16LE(buffer, offset) {
  return buffer[offset] | (buffer[offset + 1] << 8);
}

function handleUFrame(conn, cf0) {
  switch (cf0) {
    case U_STARTDT_ACT:
      conn.started = true;
      sendFrame(conn, buildUFrame(U_STARTDT_CON));
      log(`连接 #${conn.id} (${conn.peer}) STARTDT 激活 → 返回 STARTDT 确认`);
      break;
    case U_STOPDT_ACT:
      conn.started = false;
      sendFrame(conn, buildUFrame(U_STOPDT_CON));
      log(`连接 #${conn.id} (${conn.peer}) STOPDT 激活 → 返回 STOPDT 确认`);
      break;
    case U_TESTFR_ACT:
      // 主站 keepalive 探测：必须在 t1 内回 TESTFR con
      sendFrame(conn, buildUFrame(U_TESTFR_CON));
      break;
    case U_STARTDT_CON:
    case U_STOPDT_CON:
    case U_TESTFR_CON:
      // 对端确认帧，无需应答
      break;
    default:
      log(`连接 #${conn.id} 忽略未识别 U 帧 0x${cf0.toString(16).padStart(2, '0')}`);
      break;
  }
}

function handleSFrame(conn, body) {
  // 控制域：01 00 + N(R)（15-bit，小端左移 1 位）
  const ack = (readU16LE(body, 2) >> 1) & SEQ_MASK;
  conn.peerAck = ack;
}

function handleIFrame(conn, body) {
  const ns = (readU16LE(body, 0) >> 1) & SEQ_MASK;
  const nr = (readU16LE(body, 2) >> 1) & SEQ_MASK;
  conn.peerAck = nr;

  if (ns !== conn.recvSeq) {
    warn(
      `连接 #${conn.id} I 帧序号不连续：期望 N(S)=${conn.recvSeq}，收到 N(S)=${ns}（按收到帧重同步）`,
    );
    conn.recvSeq = (ns + 1) & SEQ_MASK;
  } else {
    conn.recvSeq = (conn.recvSeq + 1) & SEQ_MASK;
  }

  if (body.length <= 4) return; // 无 ASDU（非标准），仅确认序号
  const asdu = body.subarray(4);
  const typeId = asdu[0];

  switch (typeId) {
    case TYPE_C_CS_NA_1: {
      // 对时：回一帧 I 帧确认（网关 best-effort 只等一帧 I 帧）
      const ack = buildPositiveConfirmAsdu(asdu);
      sendIFrame(conn, ack);
      log(`连接 #${conn.id} 对时 (type=103) → 返回激活确认 (COT=7)`);
      break;
    }
    case TYPE_C_IC_NA_1: {
      const qoi = asdu[asdu.length - 1];
      const pointsText = MEASURE_POINTS.map((p) => `IOA ${p.ioa}=${p.value}`).join('、');
      log(
        `连接 #${conn.id} 收到总召唤 (type=100, CA=${COMMON_ADDR}, QOI=${qoi}) → 返回 ${MEASURE_POINTS.length} 帧测量值（${pointsText}）+ 激活终止 (COT=10)`,
      );
      for (const point of MEASURE_POINTS) {
        sendIFrame(conn, buildFloatMeasureAsdu(point.ioa, point.value));
      }
      sendIFrame(conn, buildInterrogationTerminationAsdu());
      break;
    }
    case TYPE_C_SC_NA_1:
    case TYPE_C_DC_NA_1:
    case TYPE_C_RC_NA_1: {
      const ioa = asdu.length >= 9 ? asdu[6] | (asdu[7] << 8) | (asdu[8] << 16) : 0;
      const obj = asdu.length >= 10 ? asdu[9] : 0;
      const name = COMMAND_NAMES[typeId];
      log(
        `连接 #${conn.id} 收到控制命令 type=${typeId}(${name}) IOA=${ioa} 值=0x${obj.toString(16).padStart(2, '0')} → 返回肯定激活确认 (COT=7)`,
      );
      const confirm = buildPositiveConfirmAsdu(asdu);
      if (confirm.length > 0) sendIFrame(conn, confirm);
      break;
    }
    default:
      log(`连接 #${conn.id} 忽略未支持的 ASDU 类型 ${typeId}`);
      break;
  }
}

function handleFrame(conn, body) {
  const cf0 = body[0];
  const format = cf0 & 0x03;
  if (format === 0x03) {
    handleUFrame(conn, cf0);
  } else if (format === 0x01) {
    handleSFrame(conn, body);
  } else {
    handleIFrame(conn, body);
  }
}

function attachSocket(socket) {
  sockets.add(socket);
  socket.setNoDelay(true);
  const conn = createConnection(socket);
  log(`主站已连接 #${conn.id} (${conn.peer})`);

  socket.on('data', (chunk) => {
    conn.buffer = conn.buffer.length > 0 ? Buffer.concat([conn.buffer, chunk]) : chunk;
    while (!conn.closed) {
      if (conn.buffer.length < 2) break;
      if (conn.buffer[0] !== START_BYTE) {
        warn(`连接 #${conn.id} 收到非法起始字节 0x${conn.buffer[0].toString(16)}，断开连接`);
        socket.destroy();
        return;
      }
      const len = conn.buffer[1];
      if (len < MIN_APDU_LEN || len > MAX_APDU_LEN) {
        warn(`连接 #${conn.id} APDU 长度非法 ${len}（合法 ${MIN_APDU_LEN}..=${MAX_APDU_LEN}），断开连接`);
        socket.destroy();
        return;
      }
      if (conn.buffer.length < 2 + len) break;
      const body = conn.buffer.subarray(2, 2 + len);
      conn.buffer = conn.buffer.subarray(2 + len);
      try {
        handleFrame(conn, body);
      } catch (err) {
        warn(`连接 #${conn.id} 处理帧异常: ${err instanceof Error ? err.message : String(err)}`);
        socket.destroy();
        return;
      }
    }
  });

  socket.on('error', (err) => {
    warn(`连接 #${conn.id} (${conn.peer}) 错误: ${err.message}`);
  });

  socket.on('close', () => {
    conn.closed = true;
    sockets.delete(socket);
    log(`主站已断开 #${conn.id} (${conn.peer})`);
  });
}

// ---------------- 启动与退出 ----------------

const server = net.createServer(attachSocket);

server.on('error', (err) => {
  console.error(`IEC104 从站模拟器启动失败: ${err.message}`);
  process.exit(1);
});

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (!opts.quiet) console.log(`\n收到 ${signal}，正在优雅退出 IEC104 从站模拟器...`);
  for (const socket of sockets) {
    socket.destroy();
  }
  sockets.clear();
  const forceExit = setTimeout(() => process.exit(0), 1000);
  forceExit.unref();
  server.close(() => process.exit(0));
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(opts.port, opts.host, () => {
  const addr = server.address();
  const host = typeof addr === 'object' && addr ? addr.address : opts.host;
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;
  const shownHost = host === '::' ? '0.0.0.0' : host;
  console.log('IEC 60870-5-104 从站模拟器已启动');
  console.log(`监听地址: ${shownHost}:${port} (TCP，支持多主站连接)`);
  console.log('示例测量点（type=14 短浮点，COT=20，CA=1，QDS=0）:');
  for (const p of MEASURE_POINTS) {
    console.log(`  IOA ${p.ioa} = ${p.value}`);
  }
  console.log('总召唤激活终止: type=100, COT=10, QOI=20');
  console.log('对时: type=103 激活确认 (COT=7)；控制命令: type=45/46/50 肯定激活确认 (COT=7)');
  console.log('网关配置提示:');
  console.log(`  bus.protocol = "iec104"`);
  console.log(`  bus.tcp_addr = "${shownHost === '0.0.0.0' ? '127.0.0.1' : shownHost}:${port}"`);
  console.log('  point.address = "100" 或 "101"（十进制 IOA，公共地址 CA=1 / 默认 2 字节公共地址）');
  console.log(`进程 PID=${process.pid}，按 Ctrl+C 退出`);
});
