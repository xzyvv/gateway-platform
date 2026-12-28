#!/usr/bin/env node
/**
 * 独立三菱 MC 协议从站模拟器（Node 原生 net，无第三方依赖）。
 *
 * 用于在不接物理 PLC 的前提下验证网关南向 MC 采集链路（真实 TCP + 3E/4E 二进制帧）。
 * 帧格式与 gateway-core/src/south/protocol/mc/frames.rs 生产 McCollector 严格对齐：
 *
 * 3E 请求帧（21 字节起）：
 *   50 00 | 网络No | PC No | 模块IO(2) | 站No | 数据长度(2,LE) | 定时器(2,LE)
 *         | 命令(2,LE) | 子命令(2,LE) | 软元件码(1) | 首地址(3,LE) | 点数(2,LE) | [写数据]
 *   数据长度 = 从「定时器」到帧尾的字节数 = 12 + 附加数据长度。
 * 4E 请求帧：子头 54 00 后多 2 字节序列号，其余同 3E（数据长度字段含义不变）。
 * 3E 响应：D0 00 | 网络No | PC No | 模块IO(2) | 站No | 数据长度(2,LE) | 结束代码(2,LE) | 数据…
 * 4E 响应：D4 00 | 序列号(2,LE) | 网络No | PC No | 模块IO(2) | 站No | 数据长度(2,LE) | 结束代码(2,LE) | 数据…
 *   （固定头中的网络/PC/IO/站号原样回显请求，序列号回显 4E 请求）
 *
 * 支持命令：
 *   - 批量读 0x0401，子命令 0x0000(字) / 0x0001(位)
 *       字：每点 2 字节小端；位：2 点/字节，首点在高半字节（低 4 位 bit0 为值）
 *   - 批量写 0x1401，子命令 0x0000(字) / 0x0001(位)
 *       字：每点 2 字节小端；位：每点 1 字节（0x10=ON / 0x00=OFF），回空数据成功帧
 *   其余命令/子命令返回结束代码 0xC059（不关连接）。
 *
 * 用法：
 *   node scripts/sim/mc-slave.mjs
 *   node scripts/sim/mc-slave.mjs --host 0.0.0.0 --port 5000
 *   node scripts/sim/mc-slave.mjs --quiet
 *
 * 网关侧配置：
 *   bus.protocol = "mc"，bus.tcp_addr = "127.0.0.1:5000"，bus.variant = "3e"（默认，可选 "4e"）
 *   point.address 示例：D100（u16=1234）、D200（f32=1.5）、D0（u16=42）、M10（bit=1）
 */
import net from 'node:net';

const CMD_BATCH_READ = 0x0401;
const CMD_BATCH_WRITE = 0x1401;
const SUB_WORD = 0x0000;
const SUB_BIT = 0x0001;
const END_OK = 0x0000;
/** 结束代码：操作错误（不支持的软元件/点数越界/写数据不足） */
const END_OP_ERROR = 0xc059;
const MAX_WORDS_PER_FRAME = 479;
const MAX_BITS_PER_FRAME = 1916;
/** 帧体上限（与网关 body_len_checked 同口径），防止异常长度拖垮内存 */
const MAX_FRAME_BODY = 4096;

/** 3E 单字节软元件码 → 名称（与 frames.rs device_from_prefix 一致） */
const DEVICE_NAMES = new Map([
  [0x91, 'SM'],
  [0xa9, 'SD'],
  [0xb0, 'ZR'],
  [0xc2, 'TN'],
  [0xc5, 'CN'],
  [0x9c, 'X'],
  [0x9d, 'Y'],
  [0x90, 'M'],
  [0x92, 'L'],
  [0x93, 'F'],
  [0x94, 'V'],
  [0xa0, 'B'],
  [0xa8, 'D'],
  [0xb4, 'W'],
  [0xaf, 'R'],
  [0xcc, 'Z'],
]);
const CODE_D = 0xa8;
const CODE_M = 0x90;

function parseArgs(argv) {
  const opts = {
    host: '127.0.0.1',
    port: 5000,
    quiet: false,
    help: false,
  };
  const needValue = (i, name) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) {
      console.error(`参数 ${name} 缺少取值`);
      process.exit(2);
    }
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--host') { opts.host = needValue(i, a); i++; }
    else if (a === '--port') { opts.port = Number(needValue(i, a)); i++; }
    else if (a === '--quiet' || a === '-q') opts.quiet = true;
    else {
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

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(`三菱 MC 协议从站模拟器（3E/4E 二进制帧，独立无依赖）

用法：
  node scripts/sim/mc-slave.mjs [选项]

选项：
  --host <addr>   监听地址，默认 127.0.0.1；局域网设备接入可传 0.0.0.0
  --port <port>   监听端口，默认 5000；传 0 由系统分配
  --quiet, -q     不打印请求日志（仅打印启动信息与错误）
  -h, --help      显示帮助

预置内存：
  D100 = 1234 (u16)
  D200 = 1.5  (f32，低字在前：D200=0x0000、D201=0x3FC0)
  D0   = 42   (u16)
  M10  = 1    (位元件)

网关配置示例：
  bus.protocol = "mc"，bus.tcp_addr = "127.0.0.1:5000"，bus.variant = "3e"（可选 "4e"）
  point.address 填 D100（u16）、D200（f32）、D0（u16）、M10（位）`);
  process.exit(0);
}

/* ============================ 内存区 ============================ */

// 键 = 软元件码 * 0x1000000 + 24 位地址（数值键，天然无符号）
const memKey = (code, addr) => code * 0x1000000 + addr;

/** 字元件内存：key -> u16 */
const wordMem = new Map();
/** 位元件内存：key -> 0 | 1 */
const bitMem = new Map();

function seedMemory() {
  wordMem.set(memKey(CODE_D, 0), 42);
  wordMem.set(memKey(CODE_D, 100), 1234);
  // f32 1.5 = 0x3FC00000，MC 约定低字在前：D200=0x0000 低字、D201=0x3FC0 高字
  wordMem.set(memKey(CODE_D, 200), 0x0000);
  wordMem.set(memKey(CODE_D, 201), 0x3fc0);
  bitMem.set(memKey(CODE_M, 10), 1);
}
seedMemory();

const getWord = (code, addr) => wordMem.get(memKey(code, addr)) ?? 0;
const setWord = (code, addr, v) => wordMem.set(memKey(code, addr), v & 0xffff);
const getBit = (code, addr) => (bitMem.get(memKey(code, addr)) ? 1 : 0);
const setBit = (code, addr, on) => bitMem.set(memKey(code, addr), on ? 1 : 0);

/* ============================ 日志辅助 ============================ */

function deviceLabel(code) {
  return DEVICE_NAMES.get(code) ?? `0x${code.toString(16).toUpperCase().padStart(2, '0')}`;
}

function hex16(v) {
  return `0x${v.toString(16).toUpperCase().padStart(4, '0')}`;
}

function formatWordList(words) {
  const shown = words.slice(0, 4).map((w) => `${w} (${hex16(w)})`);
  const tail = words.length > 4 ? ` … 共 ${words.length} 点` : '';
  return `[${shown.join(', ')}]${tail}`;
}

function formatBitList(bits) {
  const shown = bits.slice(0, 8).map((b) => (b ? '1' : '0'));
  const tail = bits.length > 8 ? ` … 共 ${bits.length} 点` : '';
  return `[${shown.join(', ')}]${tail}`;
}

function logInfo(msg) {
  if (!opts.quiet) console.log(msg);
}

function logError(msg) {
  console.error(msg);
}

/* ============================ 帧处理 ============================ */

/**
 * 处理一帧请求，返回响应 Buffer（或 null 表示无法回复/应断开）。
 *
 * frame 已按「头 + 数据长度」切出完整一帧；format 为 '3e' 或 '4e'。
 */
function handleRequest(frame, format) {
  const head = format === '4e'
    ? {
        serial: frame.readUInt16LE(2),
        net: frame[4],
        pc: frame[5],
        io: [frame[6], frame[7]],
        station: frame[8],
        bodyOffset: 11,
      }
    : {
        serial: 0,
        net: frame[2],
        pc: frame[3],
        io: [frame[4], frame[5]],
        station: frame[6],
        bodyOffset: 9,
      };

  const body = frame.subarray(head.bodyOffset);
  if (body.length < 12) {
    logError(`[MC] 请求帧体过短（${body.length} 字节，至少 12 字节），断开连接`);
    return null;
  }

  // body: 定时器(2) 命令(2) 子命令(2) 软元件码(1) 首地址(3) 点数(2) [写数据]
  const cmd = body.readUInt16LE(2);
  const sub = body.readUInt16LE(4);
  const devCode = body[6];
  const start = body[7] | (body[8] << 8) | (body[9] << 16);
  const points = body.readUInt16LE(10);
  const payload = body.subarray(12);
  const dev = `${deviceLabel(devCode)}${start}`;

  let endCode = END_OK;
  let data = Buffer.alloc(0);

  if (cmd === CMD_BATCH_READ && sub === SUB_WORD) {
    if (points === 0 || points > MAX_WORDS_PER_FRAME) {
      endCode = END_OP_ERROR;
      logError(`[MC] 读字点数越界 ${dev}×${points}（允许 1~${MAX_WORDS_PER_FRAME}）`);
    } else {
      const words = [];
      data = Buffer.alloc(points * 2);
      for (let i = 0; i < points; i++) {
        const w = getWord(devCode, start + i);
        words.push(w);
        data.writeUInt16LE(w, i * 2);
      }
      logInfo(`[MC] 读字 ${dev}×${points} → ${formatWordList(words)}`);
    }
  } else if (cmd === CMD_BATCH_READ && sub === SUB_BIT) {
    if (points === 0 || points > MAX_BITS_PER_FRAME) {
      endCode = END_OP_ERROR;
      logError(`[MC] 读位点数越界 ${dev}×${points}（允许 1~${MAX_BITS_PER_FRAME}）`);
    } else {
      const bits = [];
      data = Buffer.alloc(Math.ceil(points / 2));
      for (let i = 0; i < points; i++) {
        const b = getBit(devCode, start + i);
        bits.push(b);
        // 2 点/字节，首点在高半字节（bit0 表示值）
        if (i % 2 === 0) data[i >> 1] |= b << 4;
        else data[i >> 1] |= b;
      }
      logInfo(`[MC] 读位 ${dev}×${points} → ${formatBitList(bits)}`);
    }
  } else if (cmd === CMD_BATCH_WRITE && sub === SUB_WORD) {
    const need = points * 2;
    if (points === 0 || points > MAX_WORDS_PER_FRAME) {
      endCode = END_OP_ERROR;
      logError(`[MC] 写字点数越界 ${dev}×${points}（允许 1~${MAX_WORDS_PER_FRAME}）`);
    } else if (payload.length < need) {
      endCode = END_OP_ERROR;
      logError(`[MC] 写字数据不足 ${dev}×${points}：需要 ${need} 字节，实际 ${payload.length} 字节`);
    } else {
      const words = [];
      for (let i = 0; i < points; i++) {
        const w = payload.readUInt16LE(i * 2);
        words.push(w);
        setWord(devCode, start + i, w);
      }
      logInfo(`[MC] 写字 ${dev}×${points} ← ${formatWordList(words)}`);
    }
  } else if (cmd === CMD_BATCH_WRITE && sub === SUB_BIT) {
    if (points === 0 || points > MAX_BITS_PER_FRAME) {
      endCode = END_OP_ERROR;
      logError(`[MC] 写位点数越界 ${dev}×${points}（允许 1~${MAX_BITS_PER_FRAME}）`);
    } else if (payload.length < points) {
      endCode = END_OP_ERROR;
      logError(`[MC] 写位数据不足 ${dev}×${points}：需要 ${points} 字节，实际 ${payload.length} 字节`);
    } else {
      const bits = [];
      for (let i = 0; i < points; i++) {
        const on = payload[i] !== 0; // 0x10 = ON，0x00 = OFF
        bits.push(on ? 1 : 0);
        setBit(devCode, start + i, on);
      }
      logInfo(`[MC] 写位 ${dev}×${points} ← ${formatBitList(bits)}`);
    }
  } else {
    endCode = END_OP_ERROR;
    logError(
      `[MC] 不支持的命令 cmd=0x${cmd.toString(16).toUpperCase().padStart(4, '0')} ` +
      `sub=0x${sub.toString(16).toUpperCase().padStart(4, '0')}，回结束代码 ${hex16(END_OP_ERROR)}`
    );
  }

  const bodyLen = 2 + data.length; // 结束代码(2) + 数据
  const headerLen = format === '4e' ? 11 : 9;
  const resp = Buffer.alloc(headerLen + bodyLen);
  if (format === '4e') {
    resp[0] = 0xd4;
    resp[1] = 0x00;
    resp.writeUInt16LE(head.serial, 2); // 回显 4E 序列号
    resp[4] = head.net;
    resp[5] = head.pc;
    resp[6] = head.io[0];
    resp[7] = head.io[1];
    resp[8] = head.station;
    resp.writeUInt16LE(bodyLen, 9);
    resp.writeUInt16LE(endCode, 11);
    data.copy(resp, 13);
  } else {
    resp[0] = 0xd0;
    resp[1] = 0x00;
    resp[2] = head.net;
    resp[3] = head.pc;
    resp[4] = head.io[0];
    resp[5] = head.io[1];
    resp[6] = head.station;
    resp.writeUInt16LE(bodyLen, 7);
    resp.writeUInt16LE(endCode, 9);
    data.copy(resp, 11);
  }
  return resp;
}

/**
 * 从连接缓冲区中切出完整帧并处理（正确处理 TCP 粘包/分片）。
 *
 * 返回 { responses: Buffer[], error: string|null }。
 */
function consumeFrames(state, chunk) {
  const responses = [];
  state.buf = state.buf.length ? Buffer.concat([state.buf, chunk]) : chunk;

  for (;;) {
    const buf = state.buf;
    if (buf.length < 2) break;

    // 子头判定帧格式：50 00 = 3E 请求，54 00 = 4E 请求
    let format;
    let headerLen;
    if (buf[0] === 0x50 && buf[1] === 0x00) {
      format = '3e';
      headerLen = 9;
    } else if (buf[0] === 0x54 && buf[1] === 0x00) {
      format = '4e';
      headerLen = 11;
    } else {
      return {
        responses,
        error: `未知请求子头 0x${buf[0].toString(16).padStart(2, '0')}${buf[1].toString(16).padStart(2, '0')}`,
      };
    }

    if (buf.length < headerLen) break;
    // 3E 数据长度在偏移 7，4E 在偏移 9（均为 2 字节小端，自「定时器」起算）
    const dataLen = buf.readUInt16LE(format === '4e' ? 9 : 7);
    if (dataLen > MAX_FRAME_BODY) {
      return { responses, error: `请求数据长度异常 ${dataLen} 字节` };
    }
    const total = headerLen + dataLen;
    if (buf.length < total) break; // 分片：等待后续字节

    const frame = buf.subarray(0, total);
    state.buf = buf.subarray(total);

    const resp = handleRequest(frame, format);
    if (!resp) {
      return { responses, error: '请求无法处理，关闭连接' };
    }
    responses.push(resp);
  }

  return { responses, error: null };
}

/* ============================ 服务端 ============================ */

const sockets = new Set();
let nextConnId = 0;
let shuttingDown = false;

const server = net.createServer((socket) => {
  const connId = ++nextConnId;
  const remote = `${socket.remoteAddress || '—'}:${socket.remotePort || '—'}`;
  const state = { id: connId, buf: Buffer.alloc(0) };
  sockets.add(socket);
  socket.setNoDelay(true);
  logInfo(`[MC] 客户端 #${connId} 连接 ${remote}`);

  socket.on('data', (chunk) => {
    let result;
    try {
      result = consumeFrames(state, chunk);
    } catch (e) {
      logError(`[MC] 处理请求异常 #${connId}: ${e && e.message ? e.message : e}`);
      socket.destroy();
      return;
    }
    for (const resp of result.responses) {
      try {
        socket.write(resp);
      } catch {
        socket.destroy();
        return;
      }
    }
    if (result.error) {
      logError(`[MC] 连接 #${connId} ${result.error}`);
      socket.destroy();
    }
  });

  socket.on('error', (e) => {
    if (!opts.quiet) {
      logError(`[MC] 连接 #${connId} 错误: ${e && e.message ? e.message : e}`);
    }
  });

  socket.on('close', () => {
    sockets.delete(socket);
    logInfo(`[MC] 客户端 #${connId} 断开 ${remote}`);
  });
});

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    logError(`[启动失败] 端口 ${opts.port} 已被占用，请换端口或先停止占用进程`);
  } else {
    logError(`[启动失败] ${e && e.message ? e.message : e}`);
  }
  process.exitCode = 1;
  shutdown(1);
});

server.listen(opts.port, opts.host, () => {
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;
  const endpoint = `${opts.host}:${port}`;
  console.log('三菱 MC 协议从站模拟器已启动');
  console.log(`  监听地址 : ${endpoint}（3E 子头 0x5000 / 4E 子头 0x5400，二进制帧）`);
  console.log('  预置内存 :');
  console.log('    D100 = 1234 (u16)');
  console.log('    D200 = 1.5  (f32，低字在前：D200=0x0000、D201=0x3FC0)');
  console.log('    D0   = 42   (u16)');
  console.log('    M10  = 1    (位元件)');
  console.log('  支持帧   : 批量字读 0x0401 / 批量字写 0x1401，位读写子命令 0x0001');
  console.log('  网关配置 :');
  console.log('    bus.protocol = "mc"');
  console.log(`    bus.tcp_addr = "${endpoint}"`);
  console.log('    bus.variant  = "3e"（默认；4E 填 "4e"）');
  console.log('    point.address 示例: D100（u16=1234）、D200（f32=1.5）、D0（u16=42）、M10（位=1）');
  if (opts.quiet) console.log('  --quiet  : 已开启，仅打印启动信息与错误');
  console.log('按 Ctrl+C 退出');
});

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n正在关闭 MC 从站模拟器…');
  for (const s of sockets) {
    try { s.destroy(); } catch { /* ignore */ }
  }
  sockets.clear();
  server.close(() => process.exit(exitCode));
  setTimeout(() => process.exit(exitCode), 300).unref?.();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
