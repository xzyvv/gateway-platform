/**
 * 全协议南向端到端冒烟：真实模拟从站 → 真实 gatewayd → 采集入队 → /api/history 断言。
 *
 * 覆盖 chain-smoke.mjs（Modbus TCP）与 chain-smoke-rtu.mjs（Modbus RTU 串口）之外的协议：
 *   网络类：IEC104、S7comm、MC、BACnet/IP、OPC UA
 *   串口类：DLT645、CJ/T 188、IEC101（Linux CI 用 socat PTY + Node 从站；Windows 用 ps1 从站）
 *
 * 每个协议都验证：
 *   1) 正向：目标点位从 /api/history 读回与从站一致的值；
 *   2) 邻点：同从站另一地址读回各自的值（证明寻址不是巧合）；
 *   3) 反向：错地址点位不得出现目标原值（防止假绿灯）。
 *
 * 用法：
 *   node scripts/smoke/chain-smoke-protocols.mjs
 *   node scripts/smoke/chain-smoke-protocols.mjs --only iec104,mc
 *   node scripts/smoke/chain-smoke-protocols.mjs --keep-temp
 *
 * 环境变量：
 *   GATEWAYD_BIN        gatewayd 可执行文件（默认 target/debug/gatewayd[.exe]）
 *   OPCUA_SIM_BIN       OPC UA 模拟服务端（默认 target/debug/examples/opcua_sim_server[.exe]）
 *   GATEWAY_SERIAL_PORT Windows 串口对网关侧（默认 COM10）
 *   SIM_SERIAL_PORT     Windows 串口对从站侧（默认 COM11）
 *   SOCAT_BIN           Linux socat（默认 socat）
 */

import { spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startSlave as startModbusTcpSlave } from './modbus-slave.mjs';
import { startRtuSlave } from './modbus-rtu-slave.mjs';
import { startDlt645Slave } from './dlt645-slave.mjs';
import { startCjt188Slave } from './cjt188-slave.mjs';
import { startIec101Slave } from './iec101-slave.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CONFIG_TEMPLATE = path.join(REPO_ROOT, 'examples', 'full-config.json');
const SIM_DIR = path.join(REPO_ROOT, 'scripts', 'sim');

const STARTUP_TIMEOUT_MS = 60_000;
const COLLECT_TIMEOUT_MS = 30_000;
const NEGATIVE_WAIT_MS = 4_000;

const PATH_ENV_VARS = [
  'GATEWAY_CONFIG_PATH',
  'GATEWAY_DB_PATH',
  'GATEWAY_OUTBOX_DB',
  'GATEWAY_VERSION_DB',
  'GATEWAY_LICENSE_CLOCK_DB',
  'GATEWAY_WATCHDOG_STATE',
  'GATEWAY_DIAG_LOG',
  'GATEWAY_LOG_DIR',
  'GATEWAY_AUDIT_LOG',
  'GATEWAY_CERT_DIR',
  'GATEWAY_OTA_STAGING',
  'GATEWAY_TEMPLATE_BUILTIN',
  'GATEWAY_TEMPLATE_CUSTOM',
];

const log = (msg) => console.log(`[chain-smoke-protocols] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const approx = (actual, expected) => typeof actual === 'number' && Math.abs(actual - expected) < 1e-6;

function fail(msg) {
  throw new Error(msg);
}

function tail(file, lines = 30) {
  try {
    const content = fs.readFileSync(file, 'utf8').trim();
    if (!content) return '(空)';
    return content.split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '(无日志)';
  }
}

function findGatewayd() {
  const names = process.platform === 'win32' ? ['gatewayd.exe'] : ['gatewayd'];
  const candidates = [];
  if (process.env.GATEWAYD_BIN) candidates.push(path.resolve(process.env.GATEWAYD_BIN));
  for (const name of names) {
    candidates.push(path.join(REPO_ROOT, 'target', 'debug', name));
    candidates.push(path.join(REPO_ROOT, 'gatewayd', 'target', 'debug', name));
  }
  for (const c of candidates) if (fs.existsSync(c)) return c;
  fail(`找不到 gatewayd 可执行文件，候选：\n  ${candidates.join('\n  ')}\n请先 cargo build -p gatewayd`);
}

function findOpcuaSim() {
  const names = process.platform === 'win32' ? ['opcua_sim_server.exe'] : ['opcua_sim_server'];
  const candidates = [];
  if (process.env.OPCUA_SIM_BIN) candidates.push(path.resolve(process.env.OPCUA_SIM_BIN));
  for (const name of names) {
    candidates.push(path.join(REPO_ROOT, 'target', 'debug', 'examples', name));
    candidates.push(path.join(REPO_ROOT, 'target', 'release', 'examples', name));
  }
  for (const c of candidates) if (fs.existsSync(c)) return c;
  fail(`找不到 OPC UA 模拟服务端，候选：\n  ${candidates.join('\n  ')}\n请先 cargo build -p gateway-core --example opcua_sim_server`);
}

function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', reject);
    sock.bind(0, '127.0.0.1', () => {
      const p = sock.address().port;
      sock.close(() => resolve(p));
    });
  });
}

function waitTcpOpen(host, port, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const sock = net.connect({ host, port });
      sock.setTimeout(500);
      sock.once('connect', () => { sock.destroy(); resolve(); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() >= deadline) reject(new Error(`等待 ${host}:${port} 监听超时`));
        else setTimeout(attempt, 150);
      });
      sock.once('timeout', () => { sock.destroy(); if (Date.now() >= deadline) reject(new Error(`等待 ${host}:${port} 监听超时`)); else setTimeout(attempt, 150); });
    };
    attempt();
  });
}

function requestJson(method, url, { headers = {}, body, timeoutMs = 5_000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const reqHeaders = { ...headers };
    if (payload) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = payload.length;
    }
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method, headers: reqHeaders },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch { parsed = null; }
          resolve({ status: res.statusCode, body: parsed, raw });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${url} 超时`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function extractItems(payload) {
  if (!payload) return [];
  const inner = payload.data ?? payload;
  return Array.isArray(inner.items) ? inner.items : [];
}

async function waitForLive(baseUrl, proc, errLog) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (proc._spawnError) fail(`gatewayd 启动失败：${proc._spawnError.message}\n--- 日志 ---\n${tail(errLog)}`);
    if (proc.exitCode !== null) fail(`gatewayd 启动后立即退出（ExitCode=${proc.exitCode}）\n--- 日志 ---\n${tail(errLog)}`);
    try {
      const { status } = await requestJson('GET', `${baseUrl}/health/live`, { timeoutMs: 2_000 });
      if (status === 200) return;
    } catch { /* 继续等 */ }
    await sleep(300);
  }
  fail(`${STARTUP_TIMEOUT_MS / 1000}s 内 /health/live 未就绪\n--- 日志 ---\n${tail(errLog)}`);
}

async function waitForHistory(baseUrl, token, pointId, predicate, errLog, label) {
  const deadline = Date.now() + COLLECT_TIMEOUT_MS;
  let lastItems = [];
  let lastStatus = 0;
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  while (Date.now() < deadline) {
    try {
      const { status, body } = await requestJson(
        'GET',
        `${baseUrl}/api/history?point_id=${encodeURIComponent(pointId)}&limit=50`,
        { headers, timeoutMs: 5_000 },
      );
      lastStatus = status;
      if (status === 200) {
        lastItems = extractItems(body);
        if (predicate(lastItems)) return lastItems;
      }
    } catch { /* 继续等 */ }
    await sleep(400);
  }
  if (lastItems.length === 0) {
    fail(`${label}：${COLLECT_TIMEOUT_MS / 1000}s 内 /api/history 无样本（point=${pointId}，HTTP=${lastStatus}）\n--- 日志 ---\n${tail(errLog)}`);
  }
  fail(`${label}：未满足断言（point=${pointId}，最后样本=${JSON.stringify(lastItems.slice(-3))}）\n--- 日志 ---\n${tail(errLog)}`);
}

async function assertForbiddenAbsent(baseUrl, token, pointId, forbidden, label) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const deadline = Date.now() + NEGATIVE_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const { status, body } = await requestJson(
        'GET',
        `${baseUrl}/api/history?point_id=${encodeURIComponent(pointId)}&limit=50`,
        { headers, timeoutMs: 3_000 },
      );
      if (status === 200) {
        const items = extractItems(body);
        if (items.some((it) => approx(it.value, forbidden))) {
          fail(`${label}：错地址点位 ${pointId} 读到了目标原值 ${forbidden}（反向验证失败）`);
        }
      }
    } catch { /* 继续等 */ }
    await sleep(400);
  }
}

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null || proc._spawnError || !proc.pid) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  proc.kill();
  const timeout = new Promise((resolve) => setTimeout(resolve, 5_000));
  const raced = await Promise.race([exited, timeout]);
  if (raced === undefined && proc.exitCode === null) {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    else proc.kill('SIGKILL');
    await Promise.race([exited, sleep(3_000)]);
  }
}

function extractWriteData(payload) {
  if (!payload) return null;
  return payload.data ?? payload;
}

/** 调 POST /api/point-tools/write 写单点，返回该条结果行（失败直接抛错） */
async function performWrite(baseUrl, token, pointId, value, errLog, label) {
  const res = await requestJson('POST', `${baseUrl}/api/point-tools/write`, {
    headers: { Authorization: `Bearer ${token}` },
    body: { writes: [{ id: pointId, value }], operator: 'ci-protocol-smoke' },
    timeoutMs: 15_000,
  });
  const data = extractWriteData(res.body);
  if (res.status !== 200 || !data || data.status !== 'ok' || data.succeeded !== 1) {
    fail(`${label}：写接口未成功 HTTP=${res.status} body=${res.raw}\n--- 日志 ---\n${tail(errLog)}`);
  }
  return (Array.isArray(data.results) && data.results[0]) || {};
}

/** 轮询日志文件（UTF-8）等指定文本出现 */
async function waitForLogContains(logFile, needle, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (fs.readFileSync(logFile, 'utf8').includes(needle)) return;
    } catch { /* 日志尚未生成 */ }
    await sleep(200);
  }
  fail(`${label}：${timeoutMs}ms 内日志未出现「${needle}」\n--- 日志 ---\n${tail(logFile)}`);
}

/** 轮询模拟器日志，等指定文本出现（IEC104 控制命令等无读回场景用） */
async function waitForSimLog(logFile, needle, label) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    try {
      const content = fs.readFileSync(logFile, 'utf8');
      if (content.includes(needle)) return;
    } catch { /* 日志尚未生成 */ }
    await sleep(200);
  }
  fail(`${label}：模拟器日志未出现「${needle}」\n--- 模拟器日志 ---\n${tail(logFile)}`);
}

/** 等串口从站收到期望控制命令：Linux 查 Node 从站内存态，Windows 查 ps1 日志 */
async function waitForSimCommand(sim, ec, label) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (sim.state && Array.isArray(sim.state.commands)) {
      const hit = sim.state.commands.find((c) => c.typeId === ec.typeId && c.ioa === ec.ioa && c.obj === ec.obj);
      if (hit) return `Node 从站记录 type=${hit.typeId} ioa=${hit.ioa} obj=0x${Number(hit.obj).toString(16)}`;
    } else if (sim.logFile && ec.logRegex) {
      try {
        // Windows PowerShell 5 控制台输出为 GBK/ANSI，按 latin1 读只匹配 ASCII 片段即可
        const content = fs.readFileSync(sim.logFile, 'latin1');
        if (new RegExp(ec.logRegex).test(content)) return `ps1 从站日志匹配 /${ec.logRegex}/`;
      } catch { /* 日志尚未生成 */ }
    }
    await sleep(200);
  }
  fail(`${label}：模拟器未收到期望控制命令 type=${ec.typeId} ioa=${ec.ioa} obj=0x${Number(ec.obj).toString(16)}\n--- 模拟器日志 ---\n${tail(sim.logFile || '')}`);
}

function buildPoint(overrides) {
  return {
    id: '',
    name: '',
    device_id: null,
    bus: '',
    protocol: 'modbus',
    address: '',
    slave_id: null,
    address_num: null,
    data_id: null,
    function_code: null,
    data_type: null,
    byte_order: null,
    register_count: null,
    interval: 1,
    scale: 1.0,
    offset: 0.0,
    formula: null,
    ct_ratio: null,
    pt_ratio: null,
    deadband: 0.0,
    on_change: false,
    unit: null,
    alarm_high: null,
    alarm_low: null,
    aggregation: null,
    modbus_register: null,
    writable: false,
    write_min: null,
    write_max: null,
    verify_readback: false,
    ...overrides,
  };
}

function makeBus(protocol, overrides) {
  return {
    port_name: 'sim-bus',
    baud_rate: 9600,
    parity: 'none',
    data_bits: 8,
    stop_bits: 1,
    timeout_ms: 2000,
    protocol,
    retry_count: 0,
    retry_delay_ms: 50,
    de_pin: null,
    modbus_mode: 'rtu',
    tcp_addr: null,
    tcp_concurrent: 4,
    channel_capacity: 128,
    reconnect_backoff: { seconds: [1], jitter_ratio: 0.0 },
    ...overrides,
  };
}

/** 起一个 CLI 型模拟器子进程（网络类），返回 { proc, logFile } */
function spawnSimCli(args, workDir, logName) {
  const logFile = path.join(workDir, logName);
  const fd = fs.openSync(logFile, 'a');
  const proc = spawn(process.execPath, args, {
    cwd: workDir,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  proc.on('error', (err) => { proc._spawnError = err; });
  fs.closeSync(fd);
  return { proc, logFile };
}

async function waitPtyLinks(socatProc, links, socatErrLog) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (socatProc._spawnError) fail(`无法启动 socat：${socatProc._spawnError.message}`);
    if (socatProc.exitCode !== null) fail(`socat 启动后立即退出\n--- 日志 ---\n${tail(socatErrLog)}`);
    if (links.every((p) => fs.existsSync(p))) return;
    await sleep(100);
  }
  fail(`socat 10s 内未创建 PTY 链接：${links.join(', ')}`);
}

/** 启动串口从站（Windows: ps1 子进程；Linux: socat PTY + Node 从站模块） */
async function startSerialSlave(kind, workDir, opts = {}) {
  if (process.platform === 'win32') {
    const simPort = process.env.SIM_SERIAL_PORT || 'COM11';
    const logFile = path.join(workDir, `${kind}-slave.log`);
    const quiet = opts.quiet !== false;
    const buildArgs = (fault, faultCount) => {
      if (kind === 'modbus') {
        return {
          file: 'modbus-rtu-slave.ps1',
          extra: [
            '-SlaveId', String(opts.slaveId ?? 1),
            '-Holding', (opts.holding ?? [4242, 111]).join(','),
            '-Input', (opts.input ?? [777]).join(','),
            '-Fault', fault ?? opts.fault ?? 'none',
            '-FaultCount', String(faultCount ?? opts.faultCount ?? 1),
          ],
        };
      }
      if (kind === 'dlt645') {
        return {
          file: 'dlt645-slave.ps1',
          extra: [
            '-Address', opts.address ?? '000000000001',
            '-ValueBytes', opts.valueBytes ?? '00,00,12,34',
            '-Version', opts.version ?? '2007',
          ],
        };
      }
      if (kind === 'cjt188') {
        return {
          file: 'cjt188-slave.ps1',
          extra: [
            '-Address', opts.address ?? '00000001234567',
            '-ValueBytes', opts.valueBytes ?? '34,12,00,00',
            '-Variant', opts.variant ?? 'vendor7',
          ],
        };
      }
      return { file: 'iec101-slave.ps1', extra: ['-Values', opts.values ?? '100=42.5,101=-7.25'] };
    };
    let proc = null;
    const spawnPs1 = async (fault, faultCount) => {
      const { file, extra } = buildArgs(fault, faultCount);
      const fd = fs.openSync(logFile, 'a');
      const quietArgs = quiet ? ['-Quiet'] : [];
      proc = spawn('powershell', [
        '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(SIM_DIR, file),
        '-Port', simPort, ...quietArgs, ...extra,
      ], { cwd: workDir, stdio: ['ignore', fd, fd], windowsHide: true });
      proc.on('error', (err) => { proc._spawnError = err; });
      fs.closeSync(fd);
      await sleep(1200);
      if (proc._spawnError) fail(`串口从站启动失败：${proc._spawnError.message}`);
      if (proc.exitCode !== null) fail(`串口从站立即退出（ExitCode=${proc.exitCode}）\n--- 日志 ---\n${tail(logFile)}`);
    };
    await spawnPs1();
    return {
      gatewayPort: process.env.GATEWAY_SERIAL_PORT || 'COM10',
      logFile,
      close: async () => { await stopProc(proc); await sleep(400); },
      setFault: async (mode, count = 1) => {
        await stopProc(proc);
        await sleep(400);
        await spawnPs1(mode, count);
      },
      requests: () => {
        try {
          const matches = fs.readFileSync(logFile, 'latin1').match(/FC\d\d/g);
          return matches ? matches.length : 0;
        } catch { return 0; }
      },
      logContains: (needle) => {
        try { return fs.readFileSync(logFile, 'latin1').includes(needle); } catch { return false; }
      },
      logCount: (needle) => {
        try {
          const content = fs.readFileSync(logFile, 'latin1');
          return content.split(needle).length - 1;
        } catch { return 0; }
      },
    };
  }

  const socatBin = process.env.SOCAT_BIN || 'socat';
  const gwLink = path.join(workDir, 'tty-gw');
  const slaveLink = path.join(workDir, 'tty-slave');
  const socatErrLog = path.join(workDir, 'socat.err.log');
  const fd = fs.openSync(socatErrLog, 'a');
  const socatProc = spawn(socatBin, ['-d', '-d', `pty,raw,echo=0,link=${gwLink}`, `pty,raw,echo=0,link=${slaveLink}`], {
    cwd: workDir, stdio: ['ignore', fd, fd], windowsHide: true,
  });
  socatProc.on('error', (err) => { socatProc._spawnError = err; });
  fs.closeSync(fd);
  await waitPtyLinks(socatProc, [gwLink, slaveLink], socatErrLog);

  let slave;
  if (kind === 'modbus') {
    slave = await startRtuSlave({
      path: slaveLink,
      slaveId: opts.slaveId ?? 1,
      holding: opts.holding ?? [4242, 111],
      input: opts.input ?? [777],
      fault: opts.fault ?? 'none',
      faultCount: opts.faultCount ?? 1,
    });
  } else if (kind === 'dlt645') {
    slave = await startDlt645Slave({
      path: slaveLink,
      address: opts.address ?? '000000000001',
      valueBytes: opts.valueBytes ?? '00,00,12,34',
      version: opts.version ?? '2007',
    });
  } else if (kind === 'cjt188') {
    slave = await startCjt188Slave({
      path: slaveLink,
      address: opts.address ?? '00000001234567',
      valueBytes: opts.valueBytes ?? '34,12,00,00',
      variant: opts.variant ?? 'vendor7',
    });
  } else {
    slave = await startIec101Slave({ path: slaveLink, points: [{ ioa: 100, value: 42.5 }, { ioa: 101, value: -7.25 }] });
  }
  return {
    gatewayPort: gwLink,
    state: slave && slave.state,
    slave,
    close: async () => {
      if (slave) await slave.close();
      await stopProc(socatProc);
      await sleep(200);
    },
    setFault: async (mode, count = 1) => {
      if (slave && typeof slave.setFault === 'function') slave.setFault(mode, count);
    },
    requests: () => (slave && slave.stats ? slave.stats.requests : 0),
    logContains: () => false,
    logCount: () => 0,
  };
}

function buildCases() {
  return [
    {
      name: 'modbus',
      kind: 'network',
      async start() {
        const holding = new Array(32).fill(0);
        holding[0] = 4242; // 正向目标
        holding[1] = 111; // 邻点/反向
        holding[2] = 0; // FC06 写目标
        holding[4] = 0;
        holding[5] = 0; // f32 FC16 写目标（2 寄存器）
        holding[6] = 0; // 倍率/偏移写目标
        holding[7] = 0;
        holding[8] = 0;
        holding[9] = 0;
        holding[10] = 0; // 4 种可逆公式预设写目标
        holding[11] = 5; // 自定义公式点位原始值
        holding[20] = 555; // lie 写目标（应答成功但不改值 → verify_readback 不一致）
        const input = new Array(8).fill(0);
        input[0] = 777;
        const coils = new Array(8).fill(0);
        const slave = await startModbusTcpSlave({
          holding, input, coils,
          lieWrite: (fc, addr) => addr === 20,
        });
        return { slave, bus: makeBus('modbus', { tcp_addr: slave.address }) };
      },
      points: [
        { point: buildPoint({ id: 'modbus.h0', name: 'Modbus H0', protocol: 'modbus', address: '40001', slave_id: 1, address_num: 0, function_code: 3, data_type: 'u16' }), expect: 4242 },
        { point: buildPoint({ id: 'modbus.h1', name: 'Modbus H1', protocol: 'modbus', address: '40002', slave_id: 1, address_num: 1, function_code: 3, data_type: 'u16' }), expect: 111 },
        { point: buildPoint({ id: 'modbus.i0', name: 'Modbus I0', protocol: 'modbus', address: '30001', slave_id: 1, address_num: 0, function_code: 4, data_type: 'u16' }), expect: 777 },
        {
          point: buildPoint({
            id: 'modbus.coil0', name: 'Modbus 线圈0', protocol: 'modbus', address: '00001', slave_id: 1, address_num: 0, function_code: 1, data_type: 'u16',
            writable: true, verify_readback: true, write_min: 0, write_max: 1,
          }),
          expect: 0,
        },
        {
          point: buildPoint({
            id: 'modbus.h2', name: 'Modbus H2', protocol: 'modbus', address: '40003', slave_id: 1, address_num: 2, function_code: 6, data_type: 'u16',
            writable: true, verify_readback: true, write_min: 0, write_max: 65535,
          }),
          expect: 0,
        },
        {
          point: buildPoint({
            id: 'modbus.f32', name: 'Modbus F32', protocol: 'modbus', address: '40005', slave_id: 1, address_num: 4, function_code: 3, data_type: 'f32', register_count: 2,
            writable: true, verify_readback: true, write_min: -1000, write_max: 1000,
          }),
          expect: 0,
        },
        {
          point: buildPoint({
            id: 'modbus.scale', name: 'Modbus 倍率偏移', protocol: 'modbus', address: '40007', slave_id: 1, address_num: 6, function_code: 6, data_type: 'u16',
            scale: 0.1, offset: 5, writable: true, verify_readback: true, write_min: 0, write_max: 100,
          }),
          expect: 5,
        },
        {
          point: buildPoint({
            id: 'modbus.f_linear', name: 'Modbus 公式-线性', protocol: 'modbus', address: '40008', slave_id: 1, address_num: 7, function_code: 6, data_type: 'u16',
            formula: 'raw*scale+offset', scale: 2, offset: 10, writable: true, verify_readback: true, write_min: 0, write_max: 1000,
          }),
          expect: 10,
        },
        {
          point: buildPoint({
            id: 'modbus.f_div', name: 'Modbus 公式-除法', protocol: 'modbus', address: '40009', slave_id: 1, address_num: 8, function_code: 6, data_type: 'u16',
            formula: 'raw/scale+offset', scale: 2, offset: 1, writable: true, verify_readback: true, write_min: 0, write_max: 1000,
          }),
          expect: 1,
        },
        {
          point: buildPoint({
            id: 'modbus.f_pow', name: 'Modbus 公式-指数', protocol: 'modbus', address: '40010', slave_id: 1, address_num: 9, function_code: 6, data_type: 'u16',
            formula: 'raw^scale+offset', scale: 2, offset: 1, writable: true, verify_readback: true, write_min: 0, write_max: 10000,
          }),
          expect: 1,
        },
        {
          point: buildPoint({
            id: 'modbus.f_offmul', name: 'Modbus 公式-先偏移再乘', protocol: 'modbus', address: '40011', slave_id: 1, address_num: 10, function_code: 6, data_type: 'u16',
            formula: '(raw+offset)*scale', scale: 2, offset: 3, writable: true, verify_readback: true, write_min: 0, write_max: 1000,
          }),
          expect: 6,
        },
        {
          point: buildPoint({
            id: 'modbus.lie', name: 'Modbus 写后校验不一致', protocol: 'modbus', address: '40021', slave_id: 1, address_num: 20, function_code: 3, data_type: 'u16',
            writable: true, verify_readback: true, write_min: 0, write_max: 65535,
          }),
          expect: 555,
        },
      ],
      extraPoints: [
        buildPoint({
          id: 'modbus.custom', name: 'Modbus 自定义公式', protocol: 'modbus', address: '40012', slave_id: 1, address_num: 11, function_code: 3, data_type: 'u16',
          formula: 'raw*2+1', writable: true, write_min: 0, write_max: 1000,
        }),
      ],
      negative: { id: 'modbus.bad', address: '40002', slave_id: 1, address_num: 1, function_code: 3, data_type: 'u16', forbidden: 4242 },
      custom: async ({ baseUrl, token, sim, errLog }) => {
        const slave = sim.slave;
        const writeBatch = async (writes, label) => {
          const res = await requestJson('POST', `${baseUrl}/api/point-tools/write`, {
            headers: { Authorization: `Bearer ${token}` },
            body: { writes, operator: 'ci-protocol-smoke' },
            timeoutMs: 20_000,
          });
          const data = extractWriteData(res.body);
          if (res.status !== 200 || !data) fail(`${label}：批量写 HTTP=${res.status} ${res.raw}\n--- 日志 ---\n${tail(errLog)}`);
          return data;
        };
        const rowOf = (data, id, label) => {
          const r = (data.results || []).find((x) => x.point_id === id);
          if (!r) fail(`${label}：响应缺少点位 ${id} 的结果 ${JSON.stringify(data.results)}`);
          return r;
        };
        const expectOkRow = (r, value, label) => {
          if (r.status !== 'ok' || r.outcome !== 'ok' || r.verified !== true || !approx(r.readback, value)) {
            fail(`${label}：期望 status=ok/outcome=ok/verified=true/readback=${value}，实际 ${JSON.stringify(r)}`);
          }
          log(`${label}: PASS verified=true readback=${r.readback}`);
        };
        const expectErrRow = (r, outcome, needle, label) => {
          if (r.status !== 'error' || r.outcome !== outcome || !String(r.error || '').includes(needle)) {
            fail(`${label}：期望 status=error/outcome=${outcome}/error 含「${needle}」，实际 ${JSON.stringify(r)}`);
          }
          log(`${label}: PASS outcome=${outcome} error 含「${needle}」`);
        };

        // ---- P1-1：Modbus TCP 写入 FC05 线圈 / FC06 单寄存器 / FC16 多寄存器（f32 自动升级）----
        let data = await writeBatch([
          { id: 'modbus.coil0', value: 1 },
          { id: 'modbus.h2', value: 1234 },
          { id: 'modbus.f32', value: 12.5 },
        ], 'modbus 写 FC05/06/16');
        if (data.status !== 'ok' || data.succeeded !== 3) {
          fail(`modbus 写 FC05/06/16 批量响应不符: ${JSON.stringify({ status: data.status, succeeded: data.succeeded, results: data.results })}`);
        }
        expectOkRow(rowOf(data, 'modbus.coil0', 'modbus FC05'), 1, 'modbus FC05 线圈写');
        expectOkRow(rowOf(data, 'modbus.h2', 'modbus FC06'), 1234, 'modbus FC06 单寄存器写');
        expectOkRow(rowOf(data, 'modbus.f32', 'modbus FC16'), 12.5, 'modbus FC16 多寄存器写');
        if (slave.coils[0] !== 1) fail(`modbus FC05 未落盘: coils[0]=${slave.coils[0]}`);
        if (slave.holding[2] !== 1234) fail(`modbus FC06 未落盘: holding[2]=${slave.holding[2]}`);
        if (!slave.stats.writes.some((w) => w.fc === 16 && w.addr === 4 && Array.isArray(w.values) && w.values.length === 2)) {
          fail(`modbus FC16 未按两寄存器下发: ${JSON.stringify(slave.stats.writes)}`);
        }
        log('modbus: PASS 从站收到 FC05(coil0=1) / FC06(h2=1234) / FC16(addr4 两寄存器)');
        for (const [id, v] of [['modbus.coil0', 1], ['modbus.h2', 1234], ['modbus.f32', 12.5]]) {
          await waitForHistory(baseUrl, token, id, (items) => items.some((it) => approx(it.value, v)), errLog, `modbus 写后采集 ${id}`);
        }
        log('modbus: PASS 写后采集读回 FC05/06/16');

        // ---- P1-4：倍率偏移 + 4 种可逆公式预设写后读回 ----
        const formulaExpects = [
          ['modbus.scale', 15.5],
          ['modbus.f_linear', 30],
          ['modbus.f_div', 6],
          ['modbus.f_pow', 101],
          ['modbus.f_offmul', 26],
        ];
        data = await writeBatch(formulaExpects.map(([id, value]) => ({ id, value })), 'modbus 倍率/公式写');
        if (data.status !== 'ok' || data.succeeded !== formulaExpects.length) {
          fail(`modbus 倍率/公式写批量响应不符: ${JSON.stringify({ status: data.status, succeeded: data.succeeded, results: data.results })}`);
        }
        for (const [id, v] of formulaExpects) expectOkRow(rowOf(data, id, 'modbus 公式/倍率'), v, `modbus 公式/倍率写 ${id}`);
        const raws = [slave.holding[6], slave.holding[7], slave.holding[8], slave.holding[9], slave.holding[10]];
        if (raws.join(',') !== '105,10,10,10,10') {
          fail(`modbus 公式/倍率反算原始寄存器不符: 期望 105,10,10,10,10 实际 ${raws.join(',')}`);
        }
        log('modbus: PASS 倍率偏移与 4 种可逆公式反算原始值一致（105/10/10/10/10）');
        for (const [id, v] of formulaExpects) {
          await waitForHistory(baseUrl, token, id, (items) => items.some((it) => approx(it.value, v)), errLog, `modbus 写后采集 ${id}`);
        }
        log('modbus: PASS 公式/倍率写后采集读回');

        // ---- P1-4：写入负路径（只读 / 超范围 / 自定义公式）----
        data = await writeBatch([
          { id: 'modbus.h1', value: 5 },
          { id: 'modbus.h2', value: 99999 },
          { id: 'modbus.custom', value: 10 },
        ], 'modbus 负路径');
        if (data.status !== 'error' || data.succeeded !== 0 || data.failed !== 3 || data.uncertain !== 0 || data.retryable !== true || data.atomic !== false) {
          fail(`modbus 负路径批量响应不符: ${JSON.stringify({ status: data.status, succeeded: data.succeeded, failed: data.failed, uncertain: data.uncertain, retryable: data.retryable, atomic: data.atomic })}`);
        }
        expectErrRow(rowOf(data, 'modbus.h1', 'modbus 只读拒绝'), 'failed', '不在写入白名单', 'modbus 只读点位拒绝');
        expectErrRow(rowOf(data, 'modbus.h2', 'modbus 超范围拒绝'), 'failed', '允许上限', 'modbus 超范围拒绝');
        expectErrRow(rowOf(data, 'modbus.custom', 'modbus 自定义公式拒绝'), 'failed', '配置了自定义公式', 'modbus 自定义公式拒绝');
        if (slave.holding[2] !== 1234) fail(`modbus 超范围写不应改寄存器: holding[2]=${slave.holding[2]}`);
        log('modbus: PASS 负路径（只读/超范围/自定义公式）全部拒绝且未落盘');

        // ---- P1-5：verify_readback 不一致 → uncertain 升级 ----
        // 单写（1 条）：HTTP 500 + 业务码 5102（结果未知，禁止自动重试）
        const lieSingle = await requestJson('POST', `${baseUrl}/api/point-tools/write`, {
          headers: { Authorization: `Bearer ${token}` },
          body: { writes: [{ id: 'modbus.lie', value: 777 }], operator: 'ci-protocol-smoke' },
          timeoutMs: 20_000,
        });
        const lieErr = lieSingle.body || {};
        if (lieSingle.status !== 500 || lieErr.code !== 5102 || lieErr.retryable !== false
            || !String(lieErr.message || '').includes('写入结果未知')
            || !String(lieErr.message || '').includes('写后校验未通过')
            || !String(lieErr.message || '').includes('读回值 555')
            || !String(lieErr.message || '').includes('写入值 777')) {
          fail(`modbus 单写校验不一致响应不符: HTTP=${lieSingle.status} body=${lieSingle.raw}`);
        }
        if (slave.holding[20] !== 555) fail('modbus lie 从站不应改值');
        if (!slave.stats.writes.some((w) => w.fc === 6 && w.addr === 20 && w.value === 777 && w.lied === true)) {
          fail(`modbus 从站未记录 lie 写: ${JSON.stringify(slave.stats.writes)}`);
        }
        log('modbus: PASS 单写 verify_readback 不一致 → HTTP 500 / code=5102 / retryable=false / 读回旧值 555');

        // 批写（≥2 条）：逐条结构化 outcome=uncertain / verified=false / readback=旧值
        data = await writeBatch([
          { id: 'modbus.lie', value: 888 },
          { id: 'modbus.h1', value: 5 },
        ], 'modbus 批写校验不一致');
        if (data.status !== 'error' || data.total !== 2 || data.succeeded !== 0 || data.failed !== 2
            || data.uncertain !== 1 || data.retryable !== false || data.atomic !== false) {
          fail(`modbus 批写校验不一致响应不符: ${JSON.stringify({ status: data.status, total: data.total, succeeded: data.succeeded, failed: data.failed, uncertain: data.uncertain, retryable: data.retryable, atomic: data.atomic })}`);
        }
        const lieRow = rowOf(data, 'modbus.lie', 'modbus 批写校验不一致');
        if (lieRow.status !== 'error' || lieRow.outcome !== 'uncertain' || lieRow.verified !== false
            || !approx(lieRow.readback, 555) || !String(lieRow.error || '').includes('写后校验未通过')) {
          fail(`modbus 批写校验不一致行不符: ${JSON.stringify(lieRow)}`);
        }
        expectErrRow(rowOf(data, 'modbus.h1', 'modbus 批写校验不一致-只读项'), 'failed', '不在写入白名单', 'modbus 批写校验不一致-只读项');
        if (slave.holding[20] !== 555) fail('modbus lie 批写从站不应改值');
        log('modbus: PASS 批写 verify_readback 不一致 → outcome=uncertain / verified=false / readback=555 / status=error / retryable=false');

        // ---- P1-3：批量写部分成功（ok + failed + uncertain）----
        data = await writeBatch([
          { id: 'modbus.h2', value: 2222 },
          { id: 'modbus.h1', value: 5 },
          { id: 'modbus.lie', value: 888 },
        ], 'modbus 部分成功');
        if (data.status !== 'partial' || data.total !== 3 || data.succeeded !== 1 || data.failed !== 2
            || data.uncertain !== 1 || data.retryable !== false || data.atomic !== false) {
          fail(`modbus 部分成功批量响应不符: ${JSON.stringify({ status: data.status, total: data.total, succeeded: data.succeeded, failed: data.failed, uncertain: data.uncertain, retryable: data.retryable, atomic: data.atomic })}`);
        }
        expectOkRow(rowOf(data, 'modbus.h2', 'modbus 部分成功-成功项'), 2222, 'modbus 部分成功-成功项');
        expectErrRow(rowOf(data, 'modbus.h1', 'modbus 部分成功-失败项'), 'failed', '不在写入白名单', 'modbus 部分成功-失败项');
        const partialLie = rowOf(data, 'modbus.lie', 'modbus 部分成功-未知项');
        if (partialLie.status !== 'error' || partialLie.outcome !== 'uncertain' || partialLie.verified !== false || !approx(partialLie.readback, 555)) {
          fail(`modbus 部分成功-未知项不符: ${JSON.stringify(partialLie)}`);
        }
        if (slave.holding[2] !== 2222 || slave.holding[20] !== 555) {
          fail(`modbus 部分成功从站落盘不符: holding[2]=${slave.holding[2]} holding[20]=${slave.holding[20]}`);
        }
        await waitForHistory(baseUrl, token, 'modbus.h2', (items) => items.some((it) => approx(it.value, 2222)), errLog, 'modbus 部分成功写后采集');
        log('modbus: PASS 批量写部分成功（status=partial / 1 ok + 1 failed + 1 uncertain / retryable=false）');

        // ---- P1-3：批量读 /api/point-tools/read ----
        const readRes = await requestJson('POST', `${baseUrl}/api/point-tools/read`, {
          headers: { Authorization: `Bearer ${token}` },
          body: { ids: ['modbus.h0', 'modbus.h1', 'modbus.h2', 'modbus.no_such'] },
          timeoutMs: 20_000,
        });
        const readData = extractWriteData(readRes.body);
        if (readRes.status !== 200 || !readData || readData.total !== 4 || readData.succeeded !== 3
            || readData.failed !== 1 || (readData.results || []).length !== 4) {
          fail(`modbus 批量读响应不符: HTTP=${readRes.status} body=${readRes.raw}`);
        }
        const rr = readData.results;
        if (rr[0].status !== 'ok' || !approx(rr[0].value, 4242)
            || rr[1].status !== 'ok' || !approx(rr[1].value, 111)
            || rr[2].status !== 'ok' || !approx(rr[2].value, 2222)) {
          fail(`modbus 批量读前 3 项不符: ${JSON.stringify(rr.slice(0, 3))}`);
        }
        if (rr[3].status !== 'error' || rr[3].quality !== 'bad' || !String(rr[3].error || '').includes('not found')) {
          fail(`modbus 批量读缺失点位项不符: ${JSON.stringify(rr[3])}`);
        }
        log('modbus: PASS 批量读 /api/point-tools/read（3 成功 + 1 NOT_FOUND，逐位对应）');
        const dupRes = await requestJson('POST', `${baseUrl}/api/point-tools/read`, {
          headers: { Authorization: `Bearer ${token}` },
          body: { ids: ['modbus.h0', 'modbus.h0'] },
          timeoutMs: 10_000,
        });
        if (dupRes.status !== 400) fail(`modbus 批量读重复 id 应 HTTP 400，实际 HTTP=${dupRes.status} body=${dupRes.raw}`);
        log('modbus: PASS 批量读重复 id 拒绝（HTTP 400）');
      },
    },
    {
      name: 'iec104',
      kind: 'network',
      async start(workDir) {
        const port = await freeTcpPort();
        // 不传 --quiet：控制命令回执只能从模拟器日志确认（IOA 100 的测量值不会因命令改变）
        const { proc, logFile } = spawnSimCli([path.join(SIM_DIR, 'iec104-slave.mjs'), '--port', String(port)], workDir, 'iec104-sim.log');
        await waitTcpOpen('127.0.0.1', port);
        return { proc, logFile, bus: makeBus('iec104', { tcp_addr: `127.0.0.1:${port}` }) };
      },
      points: [
        { point: buildPoint({ id: 'iec104.ioa100', name: 'IEC104 IOA100', protocol: 'iec104', address: '100' }), expect: 42.5 },
        { point: buildPoint({ id: 'iec104.ioa101', name: 'IEC104 IOA101', protocol: 'iec104', address: '101' }), expect: -7.25 },
      ],
      extraPoints: [
        buildPoint({
          id: 'iec104.cmd100', name: 'IEC104 控制命令 IOA100', protocol: 'iec104', address: '100',
          function_code: 45, interval: 3600, writable: true, write_min: 0, write_max: 1,
        }),
      ],
      negative: { id: 'iec104.ioa999', address: '999', forbidden: 42.5 },
      write: {
        pointId: 'iec104.cmd100', value: 1.0,
        expectSimLog: '收到控制命令 type=45(单点命令) IOA=100 值=0x81',
      },
    },
    {
      name: 's7comm',
      kind: 'network',
      async start(workDir) {
        const port = await freeTcpPort();
        const { proc, logFile } = spawnSimCli([path.join(SIM_DIR, 's7comm-slave.mjs'), '--port', String(port), '--quiet'], workDir, 's7-sim.log');
        await waitTcpOpen('127.0.0.1', port);
        return { proc, logFile, bus: makeBus('s7comm', { tcp_addr: `127.0.0.1:${port}?rack=0&slot=2` }) };
      },
      points: [
        {
          point: buildPoint({
            id: 's7.dbd0', name: 'S7 DB1.DBD0', protocol: 's7comm', address: 'DB1.DBD0', data_type: 'real',
            writable: true, verify_readback: true, write_min: -1000, write_max: 1000,
          }),
          expect: 42.5,
        },
        { point: buildPoint({ id: 's7.dbw4', name: 'S7 DB1.DBW4', protocol: 's7comm', address: 'DB1.DBW4', data_type: 'int' }), expect: 123 },
      ],
      negative: { id: 's7.dbw6', address: 'DB1.DBW6', data_type: 'int', forbidden: 42.5 },
      write: { pointId: 's7.dbd0', value: 77.5, verifyReadback: true, expectHistory: 77.5 },
    },
    {
      name: 'mc',
      kind: 'network',
      async start(workDir) {
        const port = await freeTcpPort();
        const { proc, logFile } = spawnSimCli([path.join(SIM_DIR, 'mc-slave.mjs'), '--port', String(port), '--quiet'], workDir, 'mc-sim.log');
        await waitTcpOpen('127.0.0.1', port);
        return { proc, logFile, bus: makeBus('mc', { tcp_addr: `127.0.0.1:${port}`, variant: '3e' }) };
      },
      points: [
        {
          point: buildPoint({
            id: 'mc.d100', name: 'MC D100', protocol: 'mc', address: 'D100', data_type: 'u16',
            writable: true, verify_readback: true, write_min: 0, write_max: 65535,
          }),
          expect: 1234,
        },
        { point: buildPoint({ id: 'mc.d0', name: 'MC D0', protocol: 'mc', address: 'D0', data_type: 'u16' }), expect: 42 },
      ],
      negative: { id: 'mc.d9999', address: 'D9999', data_type: 'u16', forbidden: 1234 },
      write: { pointId: 'mc.d100', value: 4321, verifyReadback: true, expectHistory: 4321 },
    },
    {
      name: 'bacnet',
      kind: 'network',
      async start(workDir) {
        const port = await freeUdpPort();
        const { proc, logFile } = spawnSimCli([path.join(SIM_DIR, 'bacnet-device.mjs'), '--port', String(port), '--quiet'], workDir, 'bacnet-sim.log');
        await sleep(500);
        if (proc._spawnError) fail(`BACnet 模拟器启动失败：${proc._spawnError.message}`);
        if (proc.exitCode !== null) fail(`BACnet 模拟器立即退出\n--- 日志 ---\n${tail(logFile)}`);
        return { proc, logFile, bus: makeBus('bacnet', { tcp_addr: `127.0.0.1:${port}` }) };
      },
      points: [
        { point: buildPoint({ id: 'bacnet.ai1', name: 'BACnet AI1', protocol: 'bacnet', address: 'analog-input:1' }), expect: 12.5 },
        {
          point: buildPoint({
            id: 'bacnet.av100', name: 'BACnet AV100', protocol: 'bacnet', address: 'analog-value:100',
            writable: true, verify_readback: true, write_min: -1e6, write_max: 1e6,
          }),
          expect: 3.25,
        },
      ],
      negative: { id: 'bacnet.ai999', address: 'analog-input:999', forbidden: 12.5 },
      write: { pointId: 'bacnet.av100', value: 7.5, verifyReadback: true, expectHistory: 7.5 },
    },
    {
      name: 'opcua',
      kind: 'network',
      async start(workDir) {
        const port = await freeTcpPort();
        const simBin = findOpcuaSim();
        const logFile = path.join(workDir, 'opcua-sim.log');
        const fd = fs.openSync(logFile, 'a');
        const proc = spawn(simBin, ['--port', String(port)], { cwd: workDir, stdio: ['ignore', fd, fd], windowsHide: true });
        proc.on('error', (err) => { proc._spawnError = err; });
        fs.closeSync(fd);
        await waitTcpOpen('127.0.0.1', port, 15_000);
        return { proc, logFile, bus: makeBus('opcua', { tcp_addr: `opc.tcp://127.0.0.1:${port}`, timeout_ms: 5000 }) };
      },
      points: [
        {
          point: buildPoint({
            id: 'opcua.value', name: 'OPC UA Value', protocol: 'opcua', address: 'ns=2;s=Value',
            writable: true, write_min: 0, write_max: 1000,
          }),
          predicate: (items) => items.some((it) => typeof it.value === 'number' && it.value >= 42.5 && it.value < 5000),
          desc: 'Value >= 42.5',
        },
        { point: buildPoint({ id: 'opcua.readonly', name: 'OPC UA ReadOnly', protocol: 'opcua', address: 'ns=2;s=ReadOnly' }), expect: 12.5 },
      ],
      negative: { id: 'opcua.missing', address: 'ns=2;s=NotExist', forbidden: 12.5 },
      // Value 节点每秒自动 +0.5，不能做精确读回比对；模拟器检测到客户端写入后会以写入值为新基准继续递增，
      // 因此断言写入 100.0 后 /api/history 出现 >= 100 的样本即可证明写入确实到达服务端。
      write: { pointId: 'opcua.value', value: 100.0, expectHistoryAtLeast: 100.0 },
    },
    {
      name: 'dlt645',
      kind: 'serial',
      points: [
        {
          point: buildPoint({
            id: 'dlt645.p1', name: 'DLT645 P1', protocol: 'dlt645', address: '000000000001',
            data_id: '00010000', data_type: 'u32', byte_order: 'ABCD',
            writable: true, verify_readback: true, write_min: 0, write_max: 1e9,
          }),
          expect: 4660,
        },
      ],
      negative: { id: 'dlt645.bad', address: '000000000002', data_id: '00010000', data_type: 'u32', byte_order: 'ABCD', forbidden: 4660 },
      write: { pointId: 'dlt645.p1', value: 1234, verifyReadback: true, expectHistory: 1234 },
      busExtra: { variant: '2007', dlt645_version: '2007', timeout_ms: 1000 },
    },
    {
      name: 'cjt188',
      kind: 'serial',
      points: [
        {
          point: buildPoint({
            id: 'cjt188.p1', name: 'CJT188 P1', protocol: 'cjt188', address: '00000001234567',
            data_id: '901F0012345678',
            writable: true, verify_readback: true, write_min: 0, write_max: 1e9,
          }),
          expect: 1234,
        },
      ],
      negative: { id: 'cjt188.bad', address: '00000001234568', data_id: '901F0012345678', forbidden: 1234 },
      // 0x04 写 5678（默认 4 字节 BCD），从站更新内存值，读回/历史应为 5678
      write: { pointId: 'cjt188.p1', value: 5678, verifyReadback: true, expectHistory: 5678 },
      busExtra: { timeout_ms: 1000 },
    },
    {
      // P2-9：DLT645-1997 国标（数据区无 +0x33 加密、地址高字节在前、帧尾无 0x16）
      name: 'dlt645-1997',
      protocol: 'dlt645',
      simKind: 'dlt645',
      kind: 'serial',
      simOpts: { address: '000000000001', valueBytes: '00,00,12,34', version: '1997' },
      points: [
        {
          point: buildPoint({
            id: 'dlt64597.p1', name: 'DLT645 1997 P1', protocol: 'dlt645', address: '000000000001',
            data_id: '00010000', data_type: 'u32', byte_order: 'ABCD',
            writable: true, verify_readback: true, write_min: 0, write_max: 1e9,
          }),
          expect: 4660,
        },
      ],
      negative: { id: 'dlt64597.bad', address: '000000000002', data_id: '00010000', data_type: 'u32', byte_order: 'ABCD', forbidden: 4660 },
      write: { pointId: 'dlt64597.p1', value: 1234, verifyReadback: true, expectHistory: 1234 },
      busExtra: { variant: '1997', dlt645_version: '1997', timeout_ms: 1000 },
    },
    {
      // P2-9：CJT188-2004 标准方言（DI 2 字节 + SER，数据区无 +0x33 偏移）
      name: 'cjt188-2004',
      protocol: 'cjt188',
      simKind: 'cjt188',
      kind: 'serial',
      simOpts: { address: '00000001234567', valueBytes: '34,12,00,00', variant: '2004' },
      points: [
        {
          point: buildPoint({
            id: 'cjt188_2004.p1', name: 'CJT188 2004 P1', protocol: 'cjt188', address: '00000001234567',
            data_id: '901F',
            writable: true, verify_readback: true, write_min: 0, write_max: 1e9,
          }),
          expect: 1234,
        },
      ],
      negative: { id: 'cjt188_2004.bad', address: '00000001234568', data_id: '901F', forbidden: 1234 },
      write: { pointId: 'cjt188_2004.p1', value: 5678, verifyReadback: true, expectHistory: 5678 },
      busExtra: { variant: '2004', timeout_ms: 1000 },
    },
    {
      // P2-9：MC 4E 帧格式变体（总线 variant=4e，点位/写入与 3E 一致）
      name: 'mc-4e',
      protocol: 'mc',
      kind: 'network',
      async start(workDir) {
        const port = await freeTcpPort();
        const { proc, logFile } = spawnSimCli([path.join(SIM_DIR, 'mc-slave.mjs'), '--port', String(port), '--quiet'], workDir, 'mc-sim.log');
        await waitTcpOpen('127.0.0.1', port);
        return { proc, logFile, bus: makeBus('mc', { tcp_addr: `127.0.0.1:${port}`, variant: '4e' }) };
      },
      points: [
        {
          point: buildPoint({
            id: 'mc4e.d100', name: 'MC 4E D100', protocol: 'mc', address: 'D100', data_type: 'u16',
            writable: true, verify_readback: true, write_min: 0, write_max: 65535,
          }),
          expect: 1234,
        },
        { point: buildPoint({ id: 'mc4e.d0', name: 'MC 4E D0', protocol: 'mc', address: 'D0', data_type: 'u16' }), expect: 42 },
      ],
      negative: { id: 'mc4e.d9999', address: 'D9999', data_type: 'u16', forbidden: 1234 },
      write: { pointId: 'mc4e.d100', value: 4321, verifyReadback: true, expectHistory: 4321 },
    },
    {
      // P2-8：首帧坏 CRC → 网关 ChecksumError 触发 retry_count 重试，第二帧正常并采集成功
      name: 'rtu-badcrc',
      protocol: 'modbus',
      simKind: 'modbus',
      kind: 'serial',
      simOpts: { holding: [4242, 111], input: [777], fault: 'badcrc-first', faultCount: 1, quiet: false },
      points: [
        {
          point: buildPoint({
            id: 'rtu.badcrc.h0', name: 'RTU 坏CRC重试', protocol: 'modbus', address: '40001',
            slave_id: 1, address_num: 0, function_code: 3, data_type: 'u16', interval: 1,
          }),
          expect: 4242,
        },
      ],
      busExtra: { modbus_mode: 'rtu', timeout_ms: 300, retry_count: 2, retry_delay_ms: 50 },
      custom: async ({ sim }) => {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const badCrc = sim.slave ? sim.slave.stats.badCrc : sim.logCount('[BADCRC]');
          if (sim.requests() >= 2 && badCrc >= 1) break;
          await sleep(200);
        }
        const badCrc = sim.slave ? sim.slave.stats.badCrc : sim.logCount('[BADCRC]');
        if (sim.requests() < 2) fail(`rtu-badcrc：期望至少 2 次请求（含重试），实际 requests=${sim.requests()}`);
        if (badCrc < 1) fail(`rtu-badcrc：未观测到坏 CRC 应答注入（badCrc=${badCrc}）`);
        log(`rtu-badcrc: PASS 首帧坏 CRC 触发重试并恢复（requests=${sim.requests()} badCrc=${badCrc}）`);
      },
    },
    {
      // P2-8：前 2 帧无应答（从站离线/丢帧）→ 超时后 retry_count 重试，第 3 次成功恢复
      name: 'rtu-silent',
      protocol: 'modbus',
      simKind: 'modbus',
      kind: 'serial',
      simOpts: { holding: [4242, 111], input: [777], fault: 'silent-first', faultCount: 2, quiet: false },
      points: [
        {
          point: buildPoint({
            id: 'rtu.silent.h0', name: 'RTU 超时重试', protocol: 'modbus', address: '40001',
            slave_id: 1, address_num: 0, function_code: 3, data_type: 'u16', interval: 1,
          }),
          expect: 4242,
        },
      ],
      busExtra: { modbus_mode: 'rtu', timeout_ms: 300, retry_count: 2, retry_delay_ms: 50 },
      custom: async ({ sim }) => {
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          const dropped = sim.slave ? sim.slave.stats.dropped : sim.logCount('[DROP]');
          if (sim.requests() >= 3 && dropped >= 2) break;
          await sleep(200);
        }
        const dropped = sim.slave ? sim.slave.stats.dropped : sim.logCount('[DROP]');
        if (sim.requests() < 3) fail(`rtu-silent：期望至少 3 次请求（1 首次 + 2 重试），实际 requests=${sim.requests()}`);
        if (dropped < 2) fail(`rtu-silent：未观测到 2 次丢帧注入（dropped=${dropped}）`);
        log(`rtu-silent: PASS 连续 2 次超时后 retry_count 重试成功恢复（requests=${sim.requests()} dropped=${dropped}）`);
      },
    },
    {
      // P2-8：从站持续离线 → 连续失败 3 轮后熔断跳过（60s 冷却），配置重载重置熔断 + 从站恢复后采集恢复
      name: 'rtu-breaker',
      protocol: 'modbus',
      simKind: 'modbus',
      kind: 'serial',
      skipHistory: true,
      simOpts: { holding: [4242, 111], input: [777], fault: 'silent', quiet: false },
      points: [
        {
          point: buildPoint({
            id: 'rtu.h0', name: 'RTU 熔断恢复', protocol: 'modbus', address: '40001',
            slave_id: 1, address_num: 0, function_code: 3, data_type: 'u16', interval: 1,
          }),
          expect: 4242,
        },
      ],
      busExtra: { modbus_mode: 'rtu', timeout_ms: 200, retry_count: 0, retry_delay_ms: 50 },
      custom: async ({ baseUrl, token, sim, errLog, cfgPath }) => {
        await waitForLogContains(errLog, 'device breaker opened', 15_000, 'rtu-breaker 熔断打开');
        await sleep(500); // 等在途轮次结束
        const before = sim.requests();
        await sleep(2500);
        const after = sim.requests();
        if (after - before > 1) {
          fail(`rtu-breaker：熔断打开后仍在持续发帧（before=${before} after=${after}）`);
        }
        log(`rtu-breaker: PASS 连续失败后熔断跳过（2.5s 内请求 ${before} → ${after}）`);

        // 改磁盘配置触发总线重建（重置熔断状态），同时把从站故障恢复为正常应答
        const cfgObj = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        cfgObj.buses[0].timeout_ms = 201;
        cfgObj.points[0].interval = 2;
        fs.writeFileSync(cfgPath, JSON.stringify(cfgObj, null, 2), 'utf8');
        await sim.setFault('none');
        const rr = await requestJson('POST', `${baseUrl}/api/config/reload`, {
          headers: { Authorization: `Bearer ${token}` },
          body: {},
          timeoutMs: 20_000,
        });
        if (rr.status !== 200 || !rr.body || rr.body.code !== 0) {
          fail(`rtu-breaker：配置重载失败 HTTP=${rr.status} ${rr.raw.slice(0, 400)}`);
        }
        await waitForHistory(baseUrl, token, 'rtu.h0', (items) => items.some((it) => approx(it.value, 4242)), errLog, 'rtu-breaker 恢复后采集');
        log('rtu-breaker: PASS 配置重载重置熔断 + 从站恢复应答 → 采集恢复 4242');
      },
    },
    {
      name: 'iec101',
      kind: 'serial',
      points: [
        { point: buildPoint({ id: 'iec101.ioa100', name: 'IEC101 IOA100', protocol: 'iec101', address: '100' }), expect: 42.5 },
        { point: buildPoint({ id: 'iec101.ioa101', name: 'IEC101 IOA101', protocol: 'iec101', address: '101' }), expect: -7.25 },
      ],
      extraPoints: [
        buildPoint({
          id: 'iec101.cmd100', name: 'IEC101 控制命令 IOA100', protocol: 'iec101', address: '100',
          function_code: 45, interval: 3600, writable: true, write_min: 0, write_max: 1,
        }),
      ],
      negative: { id: 'iec101.ioa999', address: '999', forbidden: 42.5 },
      write: {
        pointId: 'iec101.cmd100', value: 1.0,
        expectCommand: {
          typeId: 45, ioa: 100, obj: 0x81,
          // ps1 日志中文为 GBK，用纯 ASCII 正则匹配：type=45 单点命令 IOA=100 原 COT=6
          logRegex: 'type=45[^\\r\\n]*IOA=100[^\\r\\n]*COT=6',
        },
      },
      busExtra: { asdu_addr_len: 2, timeout_ms: 1000 },
    },
  ];
}

async function runCase(c, binary) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `gateway-proto-${c.name}-`));
  const outLog = path.join(workDir, 'gatewayd.out.log');
  const errLog = path.join(workDir, 'gatewayd.err.log');
  const configPath = path.join(workDir, 'config.json');
  let sim = null;
  let gwProc = null;
  let keep = false;
  try {
    const proto = c.protocol || c.name;
    let bus;
    if (c.kind === 'network') {
      const started = await c.start(workDir);
      sim = started;
      bus = started.bus;
    } else {
      const started = await startSerialSlave(c.simKind || c.name, workDir, {
        quiet: c.name !== 'iec101',
        ...(c.simOpts || {}),
      });
      sim = started;
      bus = makeBus(proto, { port_name: started.gatewayPort, ...c.busExtra });
    }

    const cfg = JSON.parse(fs.readFileSync(CONFIG_TEMPLATE, 'utf8'));
    const webPort = await freeTcpPort();
    cfg.web.listen_addr = `127.0.0.1:${webPort}`;
    cfg.buses = [bus];
    cfg.points = c.points.map((p) => buildPoint({ ...p.point, bus: bus.port_name }));
    for (const extra of (c.extraPoints || [])) {
      cfg.points.push(buildPoint({ ...extra, bus: bus.port_name }));
    }
    if (c.negative) {
      cfg.points.push(buildPoint({
        id: c.negative.id, name: `negative-${c.negative.id}`, bus: bus.port_name,
        protocol: proto, address: c.negative.address,
        slave_id: c.negative.slave_id ?? null,
        address_num: c.negative.address_num ?? null,
        function_code: c.negative.function_code ?? null,
        data_id: c.negative.data_id ?? null, data_type: c.negative.data_type ?? null,
        byte_order: c.negative.byte_order ?? null,
      }));
    }
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');

    const childEnv = { ...process.env };
    for (const name of PATH_ENV_VARS) delete childEnv[name];
    const logDir = path.join(workDir, 'logs');
    const certDir = path.join(workDir, 'certs');
    const customTplDir = path.join(workDir, 'templates-custom');
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(certDir, { recursive: true });
    fs.mkdirSync(customTplDir, { recursive: true });
    childEnv.GATEWAY_CONFIG_PATH = configPath;
    childEnv.GATEWAY_DB_PATH = path.join(workDir, 'data_queue.db');
    childEnv.GATEWAY_OUTBOX_DB = path.join(workDir, 'mqtt_outbox.db');
    childEnv.GATEWAY_VERSION_DB = path.join(workDir, 'config_versions.db');
    childEnv.GATEWAY_WATCHDOG_STATE = path.join(workDir, 'watchdog_state.json');
    childEnv.GATEWAY_DIAG_LOG = path.join(logDir, 'gateway.log');
    childEnv.GATEWAY_LOG_DIR = logDir;
    childEnv.GATEWAY_AUDIT_LOG = path.join(logDir, 'audit.log');
    childEnv.GATEWAY_CERT_DIR = certDir;
    childEnv.GATEWAY_SESSION_FILE = path.join(workDir, 'sessions.json');
    childEnv.GATEWAY_DATA_DIR = workDir;
    childEnv.GATEWAY_WEB_DIR = path.join(REPO_ROOT, 'gateway-web');
    childEnv.GATEWAY_TEMPLATE_BUILTIN = path.join(REPO_ROOT, 'templates', 'builtin');
    childEnv.GATEWAY_TEMPLATE_CUSTOM = customTplDir;

    const outFd = fs.openSync(outLog, 'a');
    const errFd = fs.openSync(errLog, 'a');
    gwProc = spawn(binary, [], { cwd: workDir, env: childEnv, stdio: ['ignore', outFd, errFd], windowsHide: true });
    gwProc.on('error', (err) => { gwProc._spawnError = err; });
    fs.closeSync(outFd);
    fs.closeSync(errFd);

    const baseUrl = `http://127.0.0.1:${webPort}`;
    await waitForLive(baseUrl, gwProc, errLog);
    log(`${c.name}: gatewayd 就绪（bus=${bus.port_name}），等待采集入队`);

    if (!c.skipHistory) {
      for (const p of c.points) {
        const predicate = p.predicate || ((items) => items.some((it) => approx(it.value, p.expect)));
        await waitForHistory(baseUrl, cfg.web.api_token, p.point.id, predicate, errLog, `${c.name} 采集断言 ${p.point.id}`);
        log(`${c.name}: PASS ${p.point.id} ${p.desc || `== ${p.expect}`}`);
      }
    }
    if (c.negative) {
      await assertForbiddenAbsent(baseUrl, cfg.web.api_token, c.negative.id, c.negative.forbidden, c.name);
      log(`${c.name}: PASS 反向验证 ${c.negative.id} 未出现 ${c.negative.forbidden}`);
    }
    if (c.write) {
      const w = c.write;
      log(`${c.name}: 发起反控写入 ${w.pointId} = ${w.value}`);
      const row = await performWrite(baseUrl, cfg.web.api_token, w.pointId, w.value, errLog, `${c.name} 反控写入`);
      if (w.verifyReadback) {
        if (row.verified !== true || !approx(row.readback, w.value)) {
          fail(`${c.name}：写后校验未确认 verified=${row.verified} readback=${row.readback} 期望=${w.value}`);
        }
        log(`${c.name}: PASS 写后读回 verified=true readback=${row.readback}`);
      }
      if (w.expectSimLog) {
        await waitForSimLog(sim.logFile, w.expectSimLog, `${c.name} 反控写入`);
        log(`${c.name}: PASS 模拟器已收到写命令（${w.expectSimLog}）`);
      }
      if (w.expectCommand) {
        const evidence = await waitForSimCommand(sim, w.expectCommand, `${c.name} 反控写入`);
        log(`${c.name}: PASS 模拟器已收到控制命令（${evidence}）`);
      }
      if (w.expectHistory !== undefined) {
        await waitForHistory(
          baseUrl, cfg.web.api_token, w.pointId,
          (items) => items.some((it) => approx(it.value, w.expectHistory)),
          errLog, `${c.name} 写后采集断言 ${w.pointId}`,
        );
        log(`${c.name}: PASS 写后采集读回 ${w.pointId}=${w.expectHistory}`);
      }
      if (w.expectHistoryAtLeast !== undefined) {
        const min = w.expectHistoryAtLeast;
        await waitForHistory(
          baseUrl, cfg.web.api_token, w.pointId,
          (items) => items.some((it) => typeof it.value === 'number' && it.value >= min && it.value < min + 100),
          errLog, `${c.name} 写后采集断言 ${w.pointId} >= ${min}`,
        );
        log(`${c.name}: PASS 写后采集读回 ${w.pointId} >= ${min}`);
      }
    }
    if (c.custom) {
      await c.custom({ baseUrl, token: cfg.web.api_token, sim, errLog, cfg, cfgPath: configPath, workDir });
    }
    return { ok: true };
  } catch (err) {
    keep = true;
    log(`${c.name}: FAIL ${err.message}`);
    return { ok: false, error: err.message };
  } finally {
    await stopProc(gwProc);
    if (sim) {
      if (sim.close) await sim.close();
      else if (sim.slave) await sim.slave.close();
      else await stopProc(sim.proc);
    }
    if (keep || process.argv.includes('--keep-temp')) log(`${c.name}: 临时目录保留 ${workDir}`);
    else {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    }
  }
}

async function main() {
  const onlyArg = process.argv.find((a) => a.startsWith('--only=')) || null;
  const onlyIdx = process.argv.indexOf('--only');
  const onlyRaw = onlyArg ? onlyArg.slice('--only='.length) : (onlyIdx >= 0 ? process.argv[onlyIdx + 1] : '');
  const only = onlyRaw ? onlyRaw.split(',').map((s) => s.trim()).filter(Boolean) : null;

  if (!fs.existsSync(CONFIG_TEMPLATE)) fail(`缺少配置样例 ${CONFIG_TEMPLATE}`);
  const binary = findGatewayd();
  log(`gatewayd: ${binary}`);

  const cases = buildCases().filter((c) => !only || only.includes(c.name));
  if (!cases.length) fail(`--only 未匹配任何协议：${onlyRaw}`);

  const results = [];
  for (const c of cases) {
    const r = await runCase(c, binary);
    results.push({ name: c.name, ...r });
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    console.error(`[chain-smoke-protocols] FAIL（${failed.length}/${results.length} 个协议失败）`);
    for (const r of failed) console.error(`  - ${r.name}: ${r.error}`);
    process.exit(1);
  }
  console.log(`[chain-smoke-protocols] PASS（${results.length}/${results.length} 个协议通过：${results.map((r) => r.name).join(', ')}）`);
  process.exit(0);
}

main().catch((err) => {
  console.error(`[chain-smoke-protocols] FAIL ${err.message}`);
  process.exit(1);
});
