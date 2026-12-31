/**
 * 独立 CJ/T 188 串口从站模拟器（Node 原生模块，无第三方依赖）。
 *
 * 与 scripts/sim/cjt188-slave.ps1（Windows PowerShell 版）行为对齐，供
 * scripts/smoke/chain-smoke-protocols.mjs 在 Linux CI 的 socat PTY 上跑
 * 「配置 → 串口打开 → CJT188 帧 → 采集入队 → /api/history」全链路冒烟。
 *
 * 帧格式：68 ADDR(7，低字节在前) CTRL LEN DATA CS 16（无第二个 0x68）。
 * 默认 vendor7 方言（7 字节 DI 反转后每字节 +0x33、数据区 +0x33）；
 * 可选 2004 方言（2 字节 DI + SER，无偏移）。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import tty from 'node:tty';

export function parseCjtAddress(text) {
  const s = String(text ?? '').trim();
  if (!/^\d{1,14}$/.test(s)) throw new Error(`CJT188 表地址非法: ${text}`);
  const padded = s.padStart(14, '0');
  const hi = Buffer.alloc(7);
  for (let i = 0; i < 7; i += 1) hi[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  return Buffer.from(hi).reverse(); // 线上低字节在前
}

export function parseValueBytes(text) {
  const parts = String(text ?? '').trim().split(/[,\s]+/).filter(Boolean);
  if (!parts.length) throw new Error('valueBytes 不能为空');
  return Buffer.from(parts.map((p) => {
    if (!/^[0-9a-fA-F]{1,2}$/.test(p)) throw new Error(`valueBytes 非法字节: ${p}`);
    return parseInt(p, 16);
  }));
}

const offset33 = (buf) => Buffer.from(buf.map((b) => (b + 0x33) & 0xff));

function diToVendor7Wire(dataId) {
  const id = String(dataId).trim();
  if (!/^[0-9a-fA-F]{14}$/.test(id)) throw new Error(`Vendor7 DI 必须 14 位 hex: ${dataId}`);
  const bytes = Buffer.alloc(7);
  for (let i = 0; i < 7; i += 1) bytes[i] = parseInt(id.slice(i * 2, i * 2 + 2), 16);
  return offset33(Buffer.from(bytes).reverse());
}

function checksum8(buf, count) {
  let sum = 0;
  for (let i = 0; i < count; i += 1) sum = (sum + buf[i]) & 0xff;
  return sum;
}

export function buildCjtFrame(addrWire, ctrl, data) {
  const d = data || Buffer.alloc(0);
  const frame = Buffer.alloc(12 + d.length);
  frame[0] = 0x68;
  addrWire.copy(frame, 1, 0, 7);
  frame[8] = ctrl;
  frame[9] = d.length;
  d.copy(frame, 10);
  frame[10 + d.length] = checksum8(frame, 10 + d.length);
  frame[11 + d.length] = 0x16;
  return frame;
}

export function extractCjtFrames(buffer) {
  let buf = Buffer.from(buffer);
  const frames = [];
  for (;;) {
    const start = buf.indexOf(0x68);
    if (start < 0) { buf = Buffer.alloc(0); break; }
    if (start > 0) buf = buf.subarray(start);
    if (buf.length < 10) break;
    const len = buf[9];
    const total = 12 + len;
    if (buf.length < total) break;
    const csPos = 10 + len;
    const sum = checksum8(buf, csPos);
    if (sum !== buf[csPos] || buf[total - 1] !== 0x16) { buf = buf.subarray(1); continue; }
    frames.push(Buffer.from(buf.subarray(0, total)));
    buf = buf.subarray(total);
  }
  return { frames, rest: buf };
}

/** 处理一帧请求，返回应答帧 Buffer 或 null */
export function handleCjtFrame(frame, state) {
  if (!frame || frame.length < 12) return null;
  const len = frame[9];
  if (frame.length !== 12 + len) return null;
  if (frame[11 + len] !== 0x16) return null;
  if (checksum8(frame, 10 + len) !== frame[10 + len]) return null;

  const reqAddr = frame.subarray(1, 8);
  const isBroadcast = reqAddr.every((b) => b === 0xaa);
  const isForMe = reqAddr.equals(state.addrWire);
  if (!isForMe && !isBroadcast) return null;
  if (state.stats) state.stats.requests += 1;

  const ctrl = frame[8];
  const data = Buffer.from(frame.subarray(10, 10 + len));
  const valueBytes = state.valueBytes;
  const variant2004 = state.variant === '2004';

  let respCtrl = ctrl | 0x80;
  let respData;
  if (!variant2004) {
    const addrDiWire = diToVendor7Wire('A0180000000000');
    if (ctrl === 0x01) {
      const isReadAddr = data.length === 7 && data.equals(addrDiWire);
      if (isReadAddr) {
        respData = Buffer.concat([data, offset33(state.addrWire)]);
      } else {
        respData = Buffer.concat([data.subarray(0, Math.min(7, data.length)), offset33(valueBytes)]);
      }
      respCtrl = 0x81;
    } else if (ctrl === 0x04) {
      // 写数据：回 0x84 + 状态 0x33（明文 0x00），并把新值写入内存，后续 0x01 读回即新值
      const writtenWire = data.subarray(7);
      if (writtenWire.length > 0) {
        state.valueBytes = Buffer.from(writtenWire.map((b) => (b - 0x33 + 0x100) & 0xff));
      }
      respData = Buffer.concat([data.subarray(0, Math.min(7, data.length)), Buffer.from([0x33])]);
      respCtrl = 0x84;
    } else {
      respData = Buffer.from([0x33]);
    }
  } else {
    if (ctrl === 0x01) {
      const isReadAddr = data.length >= 3 && data[0] === 0xa0 && data[1] === 0x18;
      respData = isReadAddr
        ? Buffer.concat([data.subarray(0, 3), state.addrWire])
        : Buffer.concat([data.subarray(0, Math.min(3, data.length)), valueBytes]);
      respCtrl = 0x81;
    } else if (ctrl === 0x04) {
      const written = data.subarray(3);
      if (written.length > 0) state.valueBytes = Buffer.from(written);
      respData = Buffer.concat([data.subarray(0, Math.min(3, data.length)), Buffer.from([0x00])]);
      respCtrl = 0x84;
    } else {
      respData = Buffer.from([0x00]);
    }
  }
  const resp = buildCjtFrame(state.addrWire, respCtrl, respData);
  if (state.stats) {
    state.stats.responses += 1;
    state.stats.byCtrl[ctrl] = (state.stats.byCtrl[ctrl] ?? 0) + 1;
  }
  return resp;
}

/** 启动挂在串口 / PTY 上的 CJT188 从站（Linux PTY；Windows 用 ps1 版） */
export function startCjt188Slave(opts = {}) {
  const devicePath = opts.path;
  if (!devicePath) return Promise.reject(new Error('startCjt188Slave 需要 path'));
  try {
    execFileSync('stty', ['-F', devicePath, 'raw', '-echo'], { stdio: 'ignore' });
  } catch { /* 忽略 */ }
  const fd = fs.openSync(devicePath, 'r+');
  const readStream = new tty.ReadStream(fd);
  try {
    if (typeof readStream.setRawMode === 'function') readStream.setRawMode(true);
  } catch { /* 忽略 */ }

  const state = {
    addrWire: parseCjtAddress(opts.address ?? '00000001234567'),
    valueBytes: parseValueBytes(opts.valueBytes ?? '34,12,00,00'),
    variant: opts.variant ?? 'vendor7',
    stats: { requests: 0, responses: 0, byCtrl: {} },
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
    const { frames, rest } = extractCjtFrames(rx);
    rx = rest;
    for (const f of frames) writeFrame(handleCjtFrame(f, state));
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
