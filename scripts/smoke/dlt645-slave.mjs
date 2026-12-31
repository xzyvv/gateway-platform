/**
 * 独立 DLT645 串口从站模拟器（Node 原生模块，无第三方依赖）。
 *
 * 与 scripts/sim/dlt645-slave.ps1（Windows PowerShell 版）行为对齐，供
 * scripts/smoke/chain-smoke-protocols.mjs 在 Linux CI 的 socat PTY 上跑
 * 「配置 → 串口打开 → DLT645 帧 → 采集入队 → /api/history」全链路冒烟。
 *
 * 帧格式：68 ADDR(6) 68 CTRL LEN DATA CS 16（2007 版地址低字节在前、数据区 +0x33）。
 * 支持控制码：0x01 读数据 / 0x04 写数据 / 0x0C 写通信地址 / 0x13 广播读地址。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import tty from 'node:tty';

export function parseMeterAddress(text) {
  const s = String(text ?? '').trim();
  if (!/^\d{1,12}$/.test(s)) throw new Error(`DLT645 表地址非法: ${text}`);
  const padded = s.padStart(12, '0');
  const out = Buffer.alloc(6);
  for (let i = 0; i < 6; i += 1) out[i] = parseInt(padded.slice(i * 2, i * 2 + 2), 16);
  return out; // 高字节在前 BCD
}

export function parseHexBytes(text) {
  const parts = String(text ?? '').trim().split(/[,\s]+/).filter(Boolean);
  if (!parts.length) throw new Error('valueBytes 不能为空');
  return Buffer.from(parts.map((p) => {
    if (!/^[0-9a-fA-F]{1,2}$/.test(p)) throw new Error(`valueBytes 非法字节: ${p}`);
    return parseInt(p, 16);
  }));
}

function addCipher(buf) {
  return Buffer.from(buf.map((b) => (b + 0x33) & 0xff));
}

function removeCipher(buf) {
  return Buffer.from(buf.map((b) => (b - 0x33 + 0x100) & 0xff));
}

export function buildDltFrame(wireAddr, ctrl, dataWire) {
  const data = dataWire || Buffer.alloc(0);
  const frame = Buffer.alloc(12 + data.length);
  frame[0] = 0x68;
  wireAddr.copy(frame, 1, 0, 6);
  frame[7] = 0x68;
  frame[8] = ctrl;
  frame[9] = data.length;
  data.copy(frame, 10);
  let sum = 0;
  for (let i = 0; i < 10 + data.length; i += 1) sum = (sum + frame[i]) & 0xff;
  frame[10 + data.length] = sum;
  frame[11 + data.length] = 0x16;
  return frame;
}

/** 从接收缓冲提取完整合法帧，返回 {frames, rest} */
export function extractDltFrames(buffer) {
  let buf = Buffer.from(buffer);
  const frames = [];
  for (;;) {
    const start = buf.indexOf(0x68);
    if (start < 0) { buf = Buffer.alloc(0); break; }
    if (start > 0) buf = buf.subarray(start);
    if (buf.length < 10) break;
    if (buf[7] !== 0x68) { buf = buf.subarray(1); continue; }
    const len = buf[9];
    const total = 12 + len;
    if (buf.length < total) break;
    let sum = 0;
    for (let i = 0; i < total - 2; i += 1) sum = (sum + buf[i]) & 0xff;
    if (buf[total - 1] !== 0x16 || sum !== buf[total - 2]) { buf = buf.subarray(1); continue; }
    frames.push(Buffer.from(buf.subarray(0, total)));
    buf = buf.subarray(total);
  }
  return { frames, rest: buf };
}

/**
 * 处理一帧请求，返回应答帧 Buffer 或 null（静默忽略）。
 * state: { wireAddr: Buffer(6), valuePlain: Buffer, dataCipher: boolean, stats }
 */
export function handleDltFrame(frame, state) {
  if (!frame || frame.length < 12) return null;
  const ctrl = frame[8];
  const len = frame[9];
  const reqAddr = frame.subarray(1, 7);
  const dataWire = frame.subarray(10, 10 + len);
  const dataPlain = state.dataCipher ? removeCipher(dataWire) : Buffer.from(dataWire);
  const isBroadcast = reqAddr.every((b) => b === 0xaa);
  const addrMatch = reqAddr.equals(state.wireAddr);
  if (state.stats) state.stats.requests += 1;

  let respCtrl;
  let respPlain;
  let replyAddr;
  if (ctrl === 0x13) {
    if (!isBroadcast && !addrMatch) return null;
    respCtrl = 0x93;
    respPlain = Buffer.from(state.wireAddr);
    replyAddr = state.wireAddr;
  } else {
    if (!addrMatch) return null;
    const di = dataPlain.subarray(0, Math.min(4, dataPlain.length));
    if (ctrl === 0x01) {
      respCtrl = 0x81;
      respPlain = Buffer.concat([di, state.valuePlain]);
      replyAddr = reqAddr;
    } else if (ctrl === 0x04) {
      // 写数据：回 0x84 + 状态 0，并把新值写进内存，后续 0x01 读回即新值
      const written = dataPlain.subarray(4);
      if (written.length > 0) state.valuePlain = Buffer.from(written);
      respCtrl = 0x84;
      respPlain = Buffer.concat([di, Buffer.from([0x00])]);
      replyAddr = reqAddr;
    } else if (ctrl === 0x0c) {
      respCtrl = 0x8c;
      respPlain = Buffer.from([0x00]);
      replyAddr = reqAddr;
    } else {
      return null;
    }
  }
  const respWire = state.dataCipher ? addCipher(respPlain) : respPlain;
  const resp = buildDltFrame(replyAddr, respCtrl, respWire);
  if (state.stats) {
    state.stats.responses += 1;
    state.stats.byCtrl[ctrl] = (state.stats.byCtrl[ctrl] ?? 0) + 1;
  }
  return resp;
}

/** 启动挂在串口 / PTY 上的 DLT645 从站（Linux PTY；Windows 用 ps1 版） */
export function startDlt645Slave(opts = {}) {
  const devicePath = opts.path;
  if (!devicePath) return Promise.reject(new Error('startDlt645Slave 需要 path'));
  try {
    execFileSync('stty', ['-F', devicePath, 'raw', '-echo'], { stdio: 'ignore' });
  } catch { /* 非 Linux 或 stty 不可用 */ }
  const fd = fs.openSync(devicePath, 'r+');
  const readStream = new tty.ReadStream(fd);
  try {
    if (typeof readStream.setRawMode === 'function') readStream.setRawMode(true);
  } catch { /* 忽略 */ }

  const addressHi = parseMeterAddress(opts.address ?? '000000000001');
  const version = opts.version ?? '2007';
  // 2007 地址低字节在前；1997 国标高字节在前；1997-addr-le-* 子变体低字节在前
  const wireAddr = Buffer.from(addressHi);
  if (!version.startsWith('1997-addr-be') && version !== '1997') wireAddr.reverse();
  const state = {
    wireAddr,
    valuePlain: parseHexBytes(opts.valueBytes ?? '00,00,12,34'),
    dataCipher: version !== '1997',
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
    const { frames, rest } = extractDltFrames(rx);
    rx = rest;
    for (const f of frames) writeFrame(handleDltFrame(f, state));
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
