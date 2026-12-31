/**
 * 独立 Modbus RTU 从站模拟器（Node 原生模块，无第三方依赖）。
 *
 * 与 scripts/smoke/modbus-slave.mjs（Modbus TCP）互补：本模块直接挂在串口 /
 * 伪终端设备（Linux 下由 socat 创建 PTY 对）上，按真实 RTU 帧
 * `[slave][fc][data...][crcLo][crcHi]` 收发，供 scripts/smoke/chain-smoke-rtu.mjs
 * 验证「配置 → 串口打开 → RTU 帧 → 采集入队 → /api/history」与反控写入全链路。
 *
 * 帧行为与 gateway-core/src/south/protocol/modbus/frames.rs、
 * scripts/sim/modbus-rtu-slave.ps1 对齐：
 *   - CRC16/Modbus（初值 0xFFFF，多项式 0xA001，低字节在前）
 *   - 支持 FC01/02/03/04/05/06/15/16
 *   - CRC 错 / 非本站从站地址静默忽略；支持粘包、分片与前导噪声重同步
 *   - 写操作更新内存寄存器并记录 stats.writes，供冒烟断言核对
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import tty from 'node:tty';

export const EX_ILLEGAL_FUNCTION = 0x01;
export const EX_ILLEGAL_ADDRESS = 0x02;
export const EX_ILLEGAL_VALUE = 0x03;

/** CRC16/Modbus：初值 0xFFFF，多项式 0xA001（反射），返回 16 位整数 */
export function crc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x0001) !== 0) crc = (crc >> 1) ^ 0xa001;
      else crc >>= 1;
    }
  }
  return crc & 0xffff;
}

/** 给帧体追加 CRC（低字节在前），返回完整 RTU 帧 */
export function buildRtuFrame(body) {
  const crc = crc16(body);
  return Buffer.concat([Buffer.from(body), Buffer.from([crc & 0xff, (crc >> 8) & 0xff])]);
}

/** 校验整帧 CRC（末两字节为 CRC 低/高） */
export function crcOk(frame) {
  if (!frame || frame.length < 4) return false;
  const body = frame.subarray(0, frame.length - 2);
  const calc = crc16(body);
  const recv = frame[frame.length - 2] | (frame[frame.length - 1] << 8);
  return calc === recv;
}

/** 按功能码推断请求帧总长：0=字节不足等待；-1=无法识别需丢首字节重同步 */
export function requestFrameLength(buf) {
  if (buf.length < 2) return 0;
  const fc = buf[1];
  if (fc >= 0x01 && fc <= 0x06) return 8;
  if (fc === 0x0f || fc === 0x10) {
    if (buf.length < 7) return 0;
    const byteCount = buf[6];
    if (byteCount < 1 || byteCount > 246) return -1;
    return 9 + byteCount;
  }
  return -1;
}

function exceptionFrame(slaveId, fc, code) {
  return buildRtuFrame([slaveId, fc | 0x80, code]);
}

function readBits(table, addr, count) {
  if (count < 1 || count > 2000 || addr + count > 65536) {
    throw new RtuException(EX_ILLEGAL_VALUE);
  }
  const byteCount = Math.ceil(count / 8);
  const data = Buffer.alloc(byteCount);
  for (let i = 0; i < count; i += 1) {
    const idx = addr + i;
    if (idx < table.length && table[idx]) data[i >> 3] |= 1 << (i & 7);
  }
  return Buffer.concat([Buffer.from([byteCount]), data]);
}

function readRegisters(table, addr, count) {
  if (count < 1 || count > 125) throw new RtuException(EX_ILLEGAL_VALUE);
  if (addr + count > table.length) throw new RtuException(EX_ILLEGAL_ADDRESS);
  const data = Buffer.alloc(2 * count);
  for (let i = 0; i < count; i += 1) data.writeUInt16BE(table[addr + i], i * 2);
  return Buffer.concat([Buffer.from([2 * count]), data]);
}

class RtuException extends Error {
  constructor(code) {
    super(`modbus rtu exception ${code}`);
    this.code = code;
  }
}

/**
 * 处理一帧完整 RTU 请求，返回响应帧（Buffer）或 null（静默忽略）。
 *
 * 导出为纯函数，便于在无串口环境下单独验证协议行为。
 */
export function handleRtuFrame(frame, state, stats) {
  if (!crcOk(frame)) return null;
  const slaveId = frame[0];
  const fc = frame[1];
  if (slaveId !== state.slaveId) {
    if (stats) stats.ignored += 1;
    return null;
  }
  if (stats) {
    stats.requests += 1;
    stats.byFunction[fc] = (stats.byFunction[fc] ?? 0) + 1;
  }
  try {
    const pdu = frame.subarray(2, frame.length - 2);
    switch (fc) {
      case 0x01:
      case 0x02: {
        if (pdu.length !== 4) throw new RtuException(EX_ILLEGAL_VALUE);
        const addr = pdu.readUInt16BE(0);
        const count = pdu.readUInt16BE(2);
        const data = readBits(state.coils, addr, count);
        return buildRtuFrame([slaveId, fc, ...data]);
      }
      case 0x03:
      case 0x04: {
        if (pdu.length !== 4) throw new RtuException(EX_ILLEGAL_VALUE);
        const addr = pdu.readUInt16BE(0);
        const count = pdu.readUInt16BE(2);
        const table = fc === 0x03 ? state.holding : state.input;
        const data = readRegisters(table, addr, count);
        return buildRtuFrame([slaveId, fc, ...data]);
      }
      case 0x05: {
        if (pdu.length !== 4) throw new RtuException(EX_ILLEGAL_VALUE);
        const addr = pdu.readUInt16BE(0);
        const value = pdu.readUInt16BE(2);
        if (addr >= state.coils.length) throw new RtuException(EX_ILLEGAL_ADDRESS);
        if (value !== 0xff00 && value !== 0x0000) throw new RtuException(EX_ILLEGAL_VALUE);
        state.coils[addr] = value === 0xff00 ? 1 : 0;
        if (stats) stats.writes.push({ fc, addr, value: state.coils[addr] });
        return Buffer.from(frame);
      }
      case 0x06: {
        if (pdu.length !== 4) throw new RtuException(EX_ILLEGAL_VALUE);
        const addr = pdu.readUInt16BE(0);
        const value = pdu.readUInt16BE(2);
        if (addr >= state.holding.length) throw new RtuException(EX_ILLEGAL_ADDRESS);
        state.holding[addr] = value;
        if (stats) stats.writes.push({ fc, addr, value });
        return Buffer.from(frame);
      }
      case 0x0f: {
        if (pdu.length < 5) throw new RtuException(EX_ILLEGAL_VALUE);
        const addr = pdu.readUInt16BE(0);
        const count = pdu.readUInt16BE(2);
        const byteCount = pdu[4];
        if (count < 1 || count > 1968 || byteCount !== Math.ceil(count / 8) || pdu.length !== 5 + byteCount) {
          throw new RtuException(EX_ILLEGAL_VALUE);
        }
        if (addr + count > state.coils.length) throw new RtuException(EX_ILLEGAL_ADDRESS);
        const values = [];
        for (let i = 0; i < count; i += 1) {
          const raw = pdu[5 + (i >> 3)];
          const bit = (raw >> (i & 7)) & 1;
          state.coils[addr + i] = bit;
          values.push(bit);
        }
        if (stats) stats.writes.push({ fc, addr, values });
        return buildRtuFrame([slaveId, fc, ...pdu.subarray(0, 4)]);
      }
      case 0x10: {
        if (pdu.length < 5) throw new RtuException(EX_ILLEGAL_VALUE);
        const addr = pdu.readUInt16BE(0);
        const count = pdu.readUInt16BE(2);
        const byteCount = pdu[4];
        if (count < 1 || count > 123 || byteCount !== count * 2 || pdu.length !== 5 + byteCount) {
          throw new RtuException(EX_ILLEGAL_VALUE);
        }
        if (addr + count > state.holding.length) throw new RtuException(EX_ILLEGAL_ADDRESS);
        const values = [];
        for (let i = 0; i < count; i += 1) {
          const value = pdu.readUInt16BE(5 + i * 2);
          state.holding[addr + i] = value;
          values.push(value);
        }
        if (stats) stats.writes.push({ fc, addr, values });
        return buildRtuFrame([slaveId, fc, ...pdu.subarray(0, 4)]);
      }
      default:
        throw new RtuException(EX_ILLEGAL_FUNCTION);
    }
  } catch (err) {
    if (!(err instanceof RtuException)) throw err;
    if (stats) stats.exceptions += 1;
    return exceptionFrame(slaveId, fc, err.code);
  }
}

/**
 * 启动挂在串口 / PTY 上的 Modbus RTU 从站。
 *
 * @param {object} opts
 * @param {string} opts.path       串口或 PTY 从端设备路径（Linux: /tmp/.../tty-slave）
 * @param {number} [opts.slaveId]  从站地址，默认 1
 * @param {number[]} [opts.holding] 保持寄存器初值
 * @param {number[]} [opts.input]   输入寄存器初值
 * @param {number[]} [opts.coils]   线圈初值
 * @returns {Promise<{path:string, holding:Uint16Array, input:Uint16Array, coils:Uint8Array, stats:object, close:()=>Promise<void>}>}
 */
export function startRtuSlave(opts = {}) {
  const devicePath = opts.path;
  if (!devicePath) return Promise.reject(new Error('startRtuSlave 需要 path（串口/PTY 设备路径）'));

  // PTY 默认可能带 canonical/echo 行规程：先尽力设 raw，二进制帧（0x0A/0x0D/0x03 等）
  // 才不会在从站侧被改写或回显到总线。
  try {
    execFileSync('stty', ['-F', devicePath, 'raw', '-echo'], { stdio: 'ignore' });
  } catch {
    /* 非 Linux 或 stty 不可用时忽略，后续 setRawMode 仍会尝试 */
  }

  const fd = fs.openSync(devicePath, 'r+');
  const readStream = new tty.ReadStream(fd);
  try {
    if (typeof readStream.setRawMode === 'function') readStream.setRawMode(true);
  } catch {
    /* 极少数环境不支持 setRawMode：socat 的 raw 选项仍可兜底 */
  }

  const state = {
    slaveId: opts.slaveId ?? 1,
    holding: Uint16Array.from(opts.holding ?? []),
    input: Uint16Array.from(opts.input ?? []),
    coils: Uint8Array.from(opts.coils ?? []),
    // 故障注入：none / silent / badcrc / silent-first / badcrc-first
    fault: opts.fault ?? 'none',
    faultRemaining: opts.faultCount ?? 1,
  };
  const stats = { requests: 0, byFunction: {}, exceptions: 0, ignored: 0, writes: [], frames: [], dropped: 0, badCrc: 0 };
  let rx = Buffer.alloc(0);
  let closed = false;

  function writeFrame(resp) {
    if (!resp || closed) return;
    try {
      fs.writeSync(fd, resp);
    } catch (err) {
      /* 对端关闭 / EAGAIN 时忽略，保持与 TCP 模拟器一致的容错口径 */
      if (err && err.code !== 'EAGAIN' && err.code !== 'EIO') throw err;
    }
  }

  readStream.on('data', (chunk) => {
    rx = Buffer.concat([rx, chunk]);
    for (;;) {
      if (rx.length < 2) break;
      const total = requestFrameLength(rx);
      if (total < 0) {
        rx = rx.subarray(1);
        continue;
      }
      if (total === 0 || rx.length < total) break;
      const candidate = rx.subarray(0, total);
      if (!crcOk(candidate)) {
        rx = rx.subarray(1);
        continue;
      }
      const frame = Buffer.from(candidate);
      rx = rx.subarray(total);
      stats.frames.push({ fc: frame[1], len: frame.length });
      let resp = handleRtuFrame(frame, state, stats);
      if (resp) {
        const mode = state.fault;
        if (mode === 'silent') {
          stats.dropped += 1;
          resp = null;
        } else if (mode === 'silent-first' && state.faultRemaining > 0) {
          state.faultRemaining -= 1;
          stats.dropped += 1;
          resp = null;
        } else if (mode === 'badcrc' || (mode === 'badcrc-first' && state.faultRemaining > 0)) {
          if (mode === 'badcrc-first') state.faultRemaining -= 1;
          const bad = Buffer.from(resp);
          bad[bad.length - 1] ^= 0xff;
          stats.badCrc += 1;
          resp = bad;
        }
      }
      if (resp) writeFrame(resp);
    }
  });
  readStream.on('error', () => {
    /* 设备关闭导致的读错误由 close()/测试结束处理，不在此抛未捕获异常 */
  });

  return Promise.resolve({
    path: devicePath,
    state,
    holding: state.holding,
    input: state.input,
    coils: state.coils,
    stats,
    setFault: (mode, count = 1) => { state.fault = mode; state.faultRemaining = count; },
    close: () =>
      new Promise((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        closed = true;
        try {
          readStream.destroy();
        } catch {
          /* 已关闭 */
        }
        try {
          fs.closeSync(fd);
        } catch {
          /* 已随 stream 关闭 */
        }
        resolve();
      }),
  });
}
