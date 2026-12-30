/**
 * 独立 IEC 60870-5-101 串口从站模拟器（Node 原生模块，无第三方依赖）。
 *
 * 与 scripts/sim/iec101-slave.ps1（Windows PowerShell 版）行为对齐，供
 * scripts/smoke/chain-smoke-protocols.mjs 在 Linux CI 的 socat PTY 上跑
 * 「配置 → 串口打开 → FT1.2 帧 → 采集入队 → /api/history」全链路冒烟。
 *
 * 支持：复位链路（固定帧 FC=0 → E5）、总召唤（type=100 → E5 + class2 数据帧/终止帧）、
 * 一级/二级数据轮询（FC=10/11 弹队列，空回 E5）、控制命令（type=45/46/50 → COT=7 确认入 class1）。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import tty from 'node:tty';

export function buildFixedFrame(control, addr) {
  return Buffer.from([0x10, control & 0xff, addr & 0xff, (control + addr) & 0xff, 0x16]);
}

export function buildVariableFrame(control, addr, asdu) {
  const l = 2 + asdu.length;
  if (l > 255) throw new Error(`ASDU 过长: ${asdu.length}`);
  const frame = Buffer.alloc(6 + l);
  frame[0] = 0x68;
  frame[1] = l;
  frame[2] = l;
  frame[3] = 0x68;
  frame[4] = control & 0xff;
  frame[5] = addr & 0xff;
  asdu.copy(frame, 6);
  let sum = (control + addr) & 0xff;
  for (const b of asdu) sum = (sum + b) & 0xff;
  frame[4 + l] = sum;
  frame[5 + l] = 0x16;
  return frame;
}

function commonAddrBytes(addr, addrLen) {
  return addrLen === 1
    ? Buffer.from([addr & 0xff])
    : Buffer.from([addr & 0xff, (addr >> 8) & 0xff]);
}

function floatAsdu(ioa, value, commonAddr, addrLen) {
  const buf = Buffer.alloc(4 + addrLen + 3 + 4 + 1);
  buf[0] = 14; // M_ME_NC_1
  buf[1] = 0x01;
  buf[2] = 20; // COT=20 响应总召唤
  buf[3] = 0x00;
  commonAddrBytes(commonAddr, addrLen).copy(buf, 4);
  const off = 4 + addrLen;
  buf[off] = ioa & 0xff;
  buf[off + 1] = (ioa >> 8) & 0xff;
  buf[off + 2] = (ioa >> 16) & 0xff;
  buf.writeFloatLE(value, off + 3);
  buf[off + 7] = 0x00; // QDS=Good
  return buf;
}

function terminationAsdu(commonAddr, addrLen) {
  const ca = commonAddrBytes(commonAddr, addrLen);
  const buf = Buffer.alloc(4 + ca.length + 1);
  buf[0] = 100;
  buf[1] = 0x01;
  buf[2] = 0x0a;
  buf[3] = 0x00;
  ca.copy(buf, 4);
  buf[4 + ca.length] = 0x14;
  return buf;
}

/** 从接收缓冲切出全部完整 FT1.2 帧（丢弃噪声，不完整保留在 rest） */
export function extractIec101Frames(buffer) {
  let buf = Buffer.from(buffer);
  const frames = [];
  for (;;) {
    if (buf.length < 1) break;
    const first = buf[0];
    if (first === 0xe5) {
      frames.push(Buffer.from([0xe5]));
      buf = buf.subarray(1);
      continue;
    }
    if (first === 0x10) {
      if (buf.length < 5) break;
      const csOk = ((buf[1] + buf[2]) & 0xff) === buf[3];
      if (!(csOk && buf[4] === 0x16)) { buf = buf.subarray(1); continue; }
      frames.push(Buffer.from(buf.subarray(0, 5)));
      buf = buf.subarray(5);
      continue;
    }
    if (first === 0x68) {
      if (buf.length < 4) break;
      const l = buf[1];
      if (l < 2) { buf = buf.subarray(1); continue; }
      const total = 6 + l;
      if (buf.length < total) break;
      let valid = buf[2] === l && buf[3] === 0x68 && buf[total - 1] === 0x16;
      if (valid) {
        let sum = 0;
        for (let i = 4; i < 4 + l; i += 1) sum += buf[i];
        valid = (sum & 0xff) === buf[4 + l];
      }
      if (!valid) { buf = buf.subarray(1); continue; }
      frames.push(Buffer.from(buf.subarray(0, total)));
      buf = buf.subarray(total);
      continue;
    }
    buf = buf.subarray(1);
  }
  return { frames, rest: buf };
}

/**
 * 处理一帧请求，返回应答帧数组（通常 0 或 1 帧）。
 * state: { linkAddr, asduAddr, addrLen, points:[{ioa,value}], class1Queue:[], class2Queue:[], stats }
 */
export function handleIec101Frame(state, frame) {
  const replies = [];
  if (!frame || frame.length < 1) return replies;
  const first = frame[0];
  if (state.stats) state.stats.requests += 1;

  if (first === 0xe5) return replies;

  if (first === 0x10) {
    if (frame.length !== 5 || frame[4] !== 0x16) return replies;
    const control = frame[1];
    const fc = control & 0x0f;
    if (fc === 0) {
      replies.push(Buffer.from([0xe5]));
    } else if (fc === 11) {
      replies.push(state.class2Queue.length ? state.class2Queue.shift() : Buffer.from([0xe5]));
    } else if (fc === 10) {
      replies.push(state.class1Queue.length ? state.class1Queue.shift() : Buffer.from([0xe5]));
    } else {
      replies.push(Buffer.from([0xe5]));
    }
    return replies;
  }

  if (first === 0x68) {
    if (frame.length < 8) return replies;
    const asdu = frame.subarray(6, frame.length - 2);
    if (asdu.length < 1) {
      replies.push(Buffer.from([0xe5]));
      return replies;
    }
    const typeId = asdu[0];
    if (typeId === 100) {
      state.class2Queue = [];
      for (const pt of state.points) {
        const a = floatAsdu(pt.ioa, pt.value, state.asduAddr, state.addrLen);
        state.class2Queue.push(buildVariableFrame(0x08, state.linkAddr, a));
      }
      state.class2Queue.push(
        buildVariableFrame(0x08, state.linkAddr, terminationAsdu(state.asduAddr, state.addrLen)),
      );
      replies.push(Buffer.from([0xe5]));
      return replies;
    }
    if (typeId === 45 || typeId === 46 || typeId === 50) {
      if (asdu.length >= 4) {
        const caLen = state.addrLen;
        const off = 4 + caLen;
        let ioa = null;
        let obj = null;
        if (asdu.length >= off + 3) {
          ioa = asdu[off] | (asdu[off + 1] << 8) | (asdu[off + 2] << 16);
        }
        if (asdu.length >= off + 4) obj = asdu[off + 3];
        if (!Array.isArray(state.commands)) state.commands = [];
        state.commands.push({ typeId, cot: asdu[2], ioa, obj });

        const confirm = Buffer.from(asdu);
        confirm[2] = 7; // COT=7 激活确认
        confirm[3] = 0;
        state.class1Queue.push(buildVariableFrame(0x08, state.linkAddr, confirm));
      }
      replies.push(Buffer.from([0xe5]));
      return replies;
    }
    replies.push(Buffer.from([0xe5]));
    return replies;
  }
  return replies;
}

export function parsePoints(text) {
  const out = [];
  for (const item of String(text ?? '100=42.5,101=-7.25').split(',')) {
    const [ioaRaw, valRaw] = item.split('=');
    if (!ioaRaw || valRaw === undefined) continue;
    out.push({ ioa: Number(ioaRaw.trim()), value: Number(valRaw.trim()) });
  }
  return out;
}

/** 启动挂在串口 / PTY 上的 IEC101 从站（Linux PTY；Windows 用 ps1 版） */
export function startIec101Slave(opts = {}) {
  const devicePath = opts.path;
  if (!devicePath) return Promise.reject(new Error('startIec101Slave 需要 path'));
  try {
    execFileSync('stty', ['-F', devicePath, 'raw', '-echo'], { stdio: 'ignore' });
  } catch { /* 忽略 */ }
  const fd = fs.openSync(devicePath, 'r+');
  const readStream = new tty.ReadStream(fd);
  try {
    if (typeof readStream.setRawMode === 'function') readStream.setRawMode(true);
  } catch { /* 忽略 */ }

  const state = {
    linkAddr: opts.linkAddr ?? 1,
    asduAddr: opts.asduAddr ?? 1,
    addrLen: opts.addrLen ?? 2,
    points: opts.points ?? parsePoints('100=42.5,101=-7.25'),
    class1Queue: [],
    class2Queue: [],
    commands: [],
    stats: { requests: 0, responses: 0 },
  };
  let rx = Buffer.alloc(0);
  let closed = false;
  const writeFrame = (resp) => {
    if (!resp || closed) return;
    try { fs.writeSync(fd, resp); } catch (err) {
      if (err && err.code !== 'EAGAIN' && err.code !== 'EIO') throw err;
    }
  };
  readStream.on('data', (chunk) => {
    rx = Buffer.concat([rx, chunk]);
    const { frames, rest } = extractIec101Frames(rx);
    rx = rest;
    for (const f of frames) {
      for (const r of handleIec101Frame(state, f)) {
        writeFrame(r);
        state.stats.responses += 1;
      }
    }
  });
  readStream.on('error', () => {});
  return Promise.resolve({
    path: devicePath,
    state,
    stats: state.stats,
    close: () => new Promise((resolve) => {
      if (closed) { resolve(); return; }
      closed = true;
      try { readStream.destroy(); } catch { /* 忽略 */ }
      try { fs.closeSync(fd); } catch { /* 忽略 */ }
      resolve();
    }),
  });
}
