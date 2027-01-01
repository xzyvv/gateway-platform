#!/usr/bin/env node
/**
 * 北向 / 多协议混合负载端到端冒烟（P2-6 / P2-7 / P2-10）
 *
 * 覆盖：
 * - P2-6：MQTT 下行反控端到端——mock broker 下发 write_points 指令 → 网关写 Modbus TCP 从站 →
 *         cmd/response 响应（ok/partial/EXPIRED/重复 request_id 幂等回放）+ /api/metrics 计数 +
 *         /api/mqtt/command/status 订阅/最近指令状态。
 * - P2-7：北向上送 e2e——同一网关进程同时启用 MQTT 与 Webhook，断言上送报文含多协议点位；
 *         模拟 Broker 丢 PUBACK + 网关强杀 → 重启后 outbox 补发（latest=false）且新数据恢复；
 *         另起一轮 latest_snapshot + deadband + heartbeat 验证死区抑制与心跳重发。
 * - P2-10：同一 gatewayd 进程同时跑 Modbus TCP + IEC104 两路采集 + MQTT/Webhook 北向，
 *          验证总线隔离/同时入北向与优雅停机。
 *
 * 依赖：Node 内置模块 + scripts/mock-north-consumer.mjs + scripts/smoke/modbus-slave.mjs +
 *      scripts/sim/iec104-slave.mjs + 已构建的 gatewayd。
 *
 * 用法：
 *   node scripts/smoke/chain-smoke-north.mjs [--keep-temp]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startSlave as startModbusTcpSlave } from './modbus-slave.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CONFIG_TEMPLATE = path.join(REPO_ROOT, 'examples', 'full-config.json');
const SIM_DIR = path.join(REPO_ROOT, 'scripts', 'sim');
const MOCK_CONSUMER = path.join(REPO_ROOT, 'scripts', 'mock-north-consumer.mjs');

const STARTUP_TIMEOUT_MS = 60_000;
const PATH_ENV_VARS = [
  'GATEWAY_CONFIG_PATH', 'GATEWAY_DB_PATH', 'GATEWAY_OUTBOX_DB', 'GATEWAY_VERSION_DB',
  'GATEWAY_LICENSE_CLOCK_DB', 'GATEWAY_WATCHDOG_STATE', 'GATEWAY_DIAG_LOG', 'GATEWAY_LOG_DIR',
  'GATEWAY_AUDIT_LOG', 'GATEWAY_CERT_DIR', 'GATEWAY_OTA_STAGING', 'GATEWAY_TEMPLATE_BUILTIN',
  'GATEWAY_TEMPLATE_CUSTOM',
];

const log = (msg) => console.log(`[chain-smoke-north] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const approx = (actual, expected) => typeof actual === 'number' && Math.abs(actual - expected) < 1e-6;
function fail(msg) { throw new Error(msg); }

function tail(file, lines = 30) {
  try {
    const content = fs.readFileSync(file, 'utf8').trim();
    if (!content) return '(空)';
    return content.split(/\r?\n/).slice(-lines).join('\n');
  } catch { return '(无日志)'; }
}

function findGatewayd() {
  const names = process.platform === 'win32' ? ['gatewayd.exe'] : ['gatewayd'];
  const candidates = [];
  if (process.env.GATEWAYD_BIN) candidates.push(path.resolve(process.env.GATEWAYD_BIN));
  for (const name of names) {
    candidates.push(path.join(REPO_ROOT, 'target', 'debug', name));
    candidates.push(path.join(REPO_ROOT, 'target', 'release', name));
    candidates.push(path.join(REPO_ROOT, 'gatewayd', 'target', 'debug', name));
  }
  for (const c of candidates) if (fs.existsSync(c)) return c;
  fail(`找不到 gatewayd 可执行文件，候选：\n  ${candidates.join('\n  ')}\n请先 cargo build -p gatewayd`);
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
      sock.once('timeout', () => {
        sock.destroy();
        if (Date.now() >= deadline) reject(new Error(`等待 ${host}:${port} 监听超时`));
        else setTimeout(attempt, 150);
      });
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

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null || proc._spawnError || !proc.pid) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  proc.kill();
  const raced = await Promise.race([exited, sleep(5_000)]);
  if (raced === undefined && proc.exitCode === null) {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    else proc.kill('SIGKILL');
    await Promise.race([exited, sleep(3_000)]);
  }
}

async function hardKill(proc) {
  if (!proc || proc.exitCode !== null || !proc.pid) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  if (process.platform === 'win32') spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  else proc.kill('SIGKILL');
  await Promise.race([exited, sleep(3_000)]);
}

function buildPoint(overrides) {
  return {
    id: '', name: '', device_id: null, bus: '', protocol: 'modbus', address: '',
    slave_id: null, address_num: null, data_id: null, function_code: null, data_type: null,
    byte_order: null, register_count: null, interval: 1, scale: 1.0, offset: 0.0,
    formula: null, ct_ratio: null, pt_ratio: null, deadband: 0.0, on_change: false,
    unit: null, alarm_high: null, alarm_low: null, aggregation: null, modbus_register: null,
    writable: false, write_min: null, write_max: null, verify_readback: false,
    ...overrides,
  };
}

function makeBus(protocol, overrides) {
  return {
    port_name: 'sim-bus', baud_rate: 9600, parity: 'none', data_bits: 8, stop_bits: 1,
    timeout_ms: 2000, protocol, retry_count: 0, retry_delay_ms: 50, de_pin: null,
    modbus_mode: 'rtu', tcp_addr: null, tcp_concurrent: 4, channel_capacity: 128,
    reconnect_backoff: { seconds: [1], jitter_ratio: 0.0 },
    ...overrides,
  };
}

function buildGatewayEnv(workDir, configPath) {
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
  return childEnv;
}

function spawnGateway(binary, workDir, configPath, outLog, errLog) {
  const outFd = fs.openSync(outLog, 'a');
  const errFd = fs.openSync(errLog, 'a');
  const proc = spawn(binary, [], {
    cwd: workDir,
    env: buildGatewayEnv(workDir, configPath),
    stdio: ['ignore', outFd, errFd],
    windowsHide: true,
  });
  proc.on('error', (err) => { proc._spawnError = err; });
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  return proc;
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
  const deadline = Date.now() + 25_000;
  let lastItems = [];
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  while (Date.now() < deadline) {
    try {
      const { status, body } = await requestJson(
        'GET', `${baseUrl}/api/history?point_id=${encodeURIComponent(pointId)}&limit=50`,
        { headers, timeoutMs: 5_000 },
      );
      if (status === 200) {
        const inner = body?.data ?? body;
        lastItems = Array.isArray(inner?.items) ? inner.items : [];
        if (predicate(lastItems)) return lastItems;
      }
    } catch { /* 继续等 */ }
    await sleep(400);
  }
  fail(`${label}：未满足历史断言（point=${pointId}，最后样本=${JSON.stringify(lastItems.slice(-3))}）\n--- 日志 ---\n${tail(errLog)}`);
}

/* ============================ mock-north-consumer 进程 ============================ */

async function startMockConsumer({ mqttPort, webhookPort, outDir, extraArgs = [] }) {
  fs.mkdirSync(outDir, { recursive: true });
  const logFile = path.join(outDir, 'consumer.log');
  const fd = fs.openSync(logFile, 'a');
  const proc = spawn(process.execPath, [
    MOCK_CONSUMER, '--host', '127.0.0.1',
    '--mqtt-port', String(mqttPort), '--webhook-port', String(webhookPort),
    '--out', outDir, ...extraArgs,
  ], { cwd: outDir, stdio: ['ignore', fd, fd], windowsHide: true });
  proc.on('error', (err) => { proc._spawnError = err; });
  fs.closeSync(fd);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (proc._spawnError) fail(`mock 消费者启动失败：${proc._spawnError.message}`);
    if (proc.exitCode !== null) fail(`mock 消费者立即退出（ExitCode=${proc.exitCode}）\n--- 日志 ---\n${tail(logFile)}`);
    try {
      const r = await requestJson('GET', `http://127.0.0.1:${webhookPort}/health`, { timeoutMs: 1_000 });
      if (r.status === 200) return { proc, logFile, outDir };
    } catch { /* 继续等 */ }
    await sleep(150);
  }
  fail(`mock 消费者 ${webhookPort} 端口未就绪\n--- 日志 ---\n${tail(logFile)}`);
}

async function getMockMessages(webhookPort) {
  const r = await requestJson('GET', `http://127.0.0.1:${webhookPort}/messages?limit=100`, { timeoutMs: 3_000 });
  if (r.status !== 200 || !r.body) fail(`读取 mock /messages 失败 HTTP=${r.status} ${r.raw}`);
  return r.body.messages || [];
}

async function waitForMock(webhookPort, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    try {
      last = await getMockMessages(webhookPort);
      const hit = predicate(last);
      if (hit) return { messages: last, hit };
    } catch { /* 继续等 */ }
    await sleep(200);
  }
  const brief = last.slice(-5).map((m) => ({ proto: m.protocol, topic: m.topic || m.path, payload: String(m.payload || '').slice(0, 260) }));
  fail(`${label}：${timeoutMs}ms 内未满足 mock 断言；最近消息=${JSON.stringify(brief)}`);
}

async function publishDownlink(webhookPort, topic, payload, qos = 1) {
  const r = await requestJson('POST', `http://127.0.0.1:${webhookPort}/mqtt/publish`, {
    body: { topic, payload, qos },
    timeoutMs: 5_000,
  });
  if (r.status !== 200 || !r.body || r.body.ok !== true || !(r.body.delivered >= 1)) {
    fail(`MQTT 下行发布失败 HTTP=${r.status} body=${r.raw}（网关可能尚未订阅 ${topic}）`);
  }
}

/* ============================ 报文解析辅助 ============================ */

function reportsOf(json) {
  if (!json) return [];
  if (Array.isArray(json)) return json.flatMap((x) => (Array.isArray(x) ? x : [x]));
  if (Array.isArray(json.reports)) return json.reports;
  return [json];
}

function findPointInMsg(msg, pointId) {
  for (const rep of reportsOf(msg && msg.json)) {
    if (!rep || typeof rep !== 'object' || !Array.isArray(rep.points)) continue;
    for (const p of rep.points) {
      if (p && p.point_id === pointId) return { report: rep, point: p };
    }
  }
  return null;
}

function findUplinkPoint(messages, topic, pointId, expected) {
  for (const m of messages) {
    if (m.protocol !== 'mqtt' || m.topic !== topic) continue;
    const hit = findPointInMsg(m, pointId);
    if (hit && approx(hit.point.point_value, expected)) return { msg: m, ...hit };
  }
  return null;
}

function findReplayPoint(messages, topic, pointId) {
  for (const m of messages) {
    if (m.protocol !== 'mqtt' || m.topic !== topic) continue;
    for (const rep of reportsOf(m.json)) {
      if (!rep || rep.latest !== false || !Array.isArray(rep.points)) continue;
      const point = rep.points.find((p) => p && p.point_id === pointId);
      if (point) return { msg: m, report: rep, point };
    }
  }
  return null;
}

function commandResponses(messages, responseTopic, requestId) {
  return messages.filter((m) => m.protocol === 'mqtt' && m.topic === responseTopic
    && m.json && m.json.request_id === requestId);
}

async function waitForCommandResponse(webhookPort, responseTopic, requestId, timeoutMs = 10_000, minCount = 1) {
  const deadline = Date.now() + timeoutMs;
  let last = [];
  while (Date.now() < deadline) {
    last = await getMockMessages(webhookPort);
    const hits = commandResponses(last, responseTopic, requestId);
    if (hits.length >= minCount) return hits[hits.length - 1];
    await sleep(200);
  }
  const brief = last.slice(-5).map((m) => ({ proto: m.protocol, topic: m.topic || m.path, payload: String(m.payload || '').slice(0, 260) }));
  fail(`等待 MQTT 指令响应 ${requestId} 超时（期望至少 ${minCount} 条）\n最近消息=${JSON.stringify(brief)}`);
}

async function getMetrics(baseUrl, token) {
  const r = await requestJson('GET', `${baseUrl}/api/metrics`, {
    headers: { Authorization: `Bearer ${token}` },
    timeoutMs: 5_000,
  });
  if (r.status !== 200) fail(`GET /api/metrics 失败 HTTP=${r.status}`);
  return r.raw;
}

function hasMetricLine(text, line) {
  return text.split(/\r?\n/).some((l) => l.trim() === line);
}

async function waitMetrics(baseUrl, token, lines, label) {
  const deadline = Date.now() + 10_000;
  let last = '';
  while (Date.now() < deadline) {
    last = await getMetrics(baseUrl, token);
    if (lines.every((l) => hasMetricLine(last, l))) return last;
    await sleep(250);
  }
  fail(`${label}：指标未满足 ${JSON.stringify(lines)}\n--- /api/metrics 相关行 ---\n${last.split(/\r?\n/).filter((l) => l.includes('mqtt_command')).join('\n')}`);
}

/* ============================ 阶段一：MQTT 下行 + 北向 + 多协议同进程 ============================ */

async function runNorthAndDownlinkPhase(binary) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-north-main-'));
  const outLog = path.join(workDir, 'gatewayd.out.log');
  const errLog = path.join(workDir, 'gatewayd.err.log');
  const configPath = path.join(workDir, 'config.json');
  const mqttPort = await freeTcpPort();
  const webhookPort = await freeTcpPort();
  const iecPort = await freeTcpPort();
  const webPort = await freeTcpPort();
  const dataTopic = 'smoke/line1';
  const gwId = 'smoke-gw';
  const cmdTopic = `gateway/${gwId}/cmd/write`;
  const respTopic = `gateway/${gwId}/cmd/response`;

  let mock = null;
  let gwProc = null;
  let iecProc = null;
  let slave = null;
  let keep = false;
  try {
    // 1) mock 北向消费者 + Modbus TCP 从站 + IEC104 模拟器
    mock = await startMockConsumer({ mqttPort, webhookPort, outDir: path.join(workDir, 'mock1') });

    const holding = new Array(16).fill(0);
    holding[0] = 4242;
    holding[2] = 0;
    slave = await startModbusTcpSlave({ holding, input: [777], coils: [0] });

    const iecLog = path.join(workDir, 'iec104-sim.log');
    const iecFd = fs.openSync(iecLog, 'a');
    iecProc = spawn(process.execPath, [path.join(SIM_DIR, 'iec104-slave.mjs'), '--port', String(iecPort)], {
      cwd: workDir, stdio: ['ignore', iecFd, iecFd], windowsHide: true,
    });
    iecProc.on('error', (err) => { iecProc._spawnError = err; });
    fs.closeSync(iecFd);
    await waitTcpOpen('127.0.0.1', iecPort);

    // 2) 同一 gatewayd 配置：Modbus TCP + IEC104 两总线 + MQTT 下行/上行 + Webhook
    const cfg = JSON.parse(fs.readFileSync(CONFIG_TEMPLATE, 'utf8'));
    cfg.web.listen_addr = `127.0.0.1:${webPort}`;
    const busMb = makeBus('modbus', { port_name: 'north-mb', tcp_addr: slave.address, timeout_ms: 1000 });
    const bus104 = makeBus('iec104', { port_name: 'north-104', tcp_addr: `127.0.0.1:${iecPort}`, timeout_ms: 2000 });
    cfg.buses = [busMb, bus104];
    cfg.points = [
      buildPoint({
        id: 'modbus.h0', name: 'Modbus H0', bus: busMb.port_name, protocol: 'modbus',
        address: '40001', slave_id: 1, address_num: 0, function_code: 3, data_type: 'u16', interval: 1,
      }),
      buildPoint({
        id: 'modbus.ctrl', name: 'Modbus 控制点', bus: busMb.port_name, protocol: 'modbus',
        address: '40003', slave_id: 1, address_num: 2, function_code: 6, data_type: 'u16', interval: 1,
        writable: true, verify_readback: true, write_min: 0, write_max: 65535,
      }),
      buildPoint({
        id: 'iec104.ioa100', name: 'IEC104 IOA100', bus: bus104.port_name, protocol: 'iec104',
        address: '100', interval: 1,
      }),
      buildPoint({
        id: 'iec104.ioa101', name: 'IEC104 IOA101', bus: bus104.port_name, protocol: 'iec104',
        address: '101', interval: 1,
      }),
    ];
    cfg.mqtt = {
      ...cfg.mqtt,
      enabled: true,
      broker: `mqtt://127.0.0.1:${mqttPort}`,
      topic: dataTopic,
      publish_interval: 2,
      qos: 1,
      keep_alive: 30,
      ack_timeout_secs: 30,
      gateway_id: gwId,
      reconnect_backoff: { seconds: [1, 1, 2, 3, 5], jitter_ratio: 0.0 },
      command: {
        enabled: true, topic: '', response_topic: '', qos: 1,
        default_ttl_ms: 5000, max_writes: 8, allowed_operators: [],
      },
    };
    cfg.webhook = {
      enabled: true,
      url: `http://127.0.0.1:${webhookPort}/hook`,
      method: 'POST',
      timeout_secs: 3,
      batch_size: 100,
      interval_ms: 500,
      max_retries: 2,
      gateway_id: gwId,
    };
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');

    const baseUrl = `http://127.0.0.1:${webPort}`;
    const token = cfg.web.api_token;
    gwProc = spawnGateway(binary, workDir, configPath, outLog, errLog);
    await waitForLive(baseUrl, gwProc, errLog);
    log('P2-10/P2-7: gatewayd 就绪（Modbus TCP + IEC104 + MQTT + Webhook 同进程）');

    // 3) P2-10/P2-7：两路总线点位同时进入北向（MQTT + Webhook）
    const up = await waitForMock(webhookPort, (msgs) => {
      const mb = findUplinkPoint(msgs, dataTopic, 'modbus.h0', 4242);
      const i100 = findUplinkPoint(msgs, dataTopic, 'iec104.ioa100', 42.5);
      const i101 = findUplinkPoint(msgs, dataTopic, 'iec104.ioa101', -7.25);
      return mb && i100 && i101 ? { mb, i100, i101 } : null;
    }, 25_000, 'MQTT 上送含 Modbus TCP + IEC104 点位');
    const { mb, i100 } = up.hit;
    if (mb.report.version !== 2 || mb.report.gateway_id !== gwId || mb.report.msg_type !== 'data' || mb.report.latest !== true || mb.point.point_status !== 1) {
      fail(`MQTT 上送报文头/点位质量不符: ${JSON.stringify({ version: mb.report.version, gateway_id: mb.report.gateway_id, msg_type: mb.report.msg_type, latest: mb.report.latest, point: mb.point })}`);
    }
    log(`P2-10: PASS 同进程双总线同时入北向（modbus.h0=4242 / iec104.ioa100=${i100.point.point_value} / iec104.ioa101=-7.25）`);
    log(`P2-7: PASS MQTT 上送报文（gateway_id=${mb.report.gateway_id} msg_type=${mb.report.msg_type} latest=${mb.report.latest} point_status=${mb.point.point_status}）`);

    await waitForMock(webhookPort, (msgs) => {
      // Webhook 按设备拆包上送（与 MQTT 合并一包不同），分别确认两路设备均到达
      const hooks = msgs.filter((m) => m.protocol === 'webhook' && m.path === '/hook');
      const hasMb = hooks.some((m) => {
        const a = findPointInMsg(m, 'modbus.h0');
        return a && approx(a.point.point_value, 4242);
      });
      const has104 = hooks.some((m) => {
        const b = findPointInMsg(m, 'iec104.ioa100');
        return b && approx(b.point.point_value, 42.5);
      });
      return hasMb && has104 ? true : null;
    }, 20_000, 'Webhook 上送含 Modbus + IEC104 点位');
    log('P2-7: PASS Webhook 上送报文（/hook 分设备报文含 modbus.h0=4242 与 iec104.ioa100=42.5）');

    // 4) P2-6：等待网关 MQTT 连接并订阅下行指令主题
    let statusData = null;
    let lastStatusResp = null;
    {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const r = await requestJson('GET', `${baseUrl}/api/mqtt/command/status`, {
          headers: { Authorization: `Bearer ${token}` }, timeoutMs: 3_000,
        });
        lastStatusResp = { status: r.status, body: r.raw.slice(0, 500) };
        const body = r.body && r.body.data ? r.body.data : r.body;
        if (r.status === 200 && body && body.connected === true && body.subscribed === true) {
          statusData = body;
          break;
        }
        await sleep(300);
      }
      if (!statusData) fail(`MQTT 反向控制未就绪（connected/subscribed 未在 20s 内为 true）；最后响应=${JSON.stringify(lastStatusResp)}`);
    }
    if (statusData.gateway_id !== gwId || statusData.command_topic !== cmdTopic
        || statusData.response_topic !== respTopic || statusData.enabled !== true) {
      fail(`MQTT 反向控制状态字段不符: ${JSON.stringify({ gateway_id: statusData.gateway_id, command_topic: statusData.command_topic, response_topic: statusData.response_topic, enabled: statusData.enabled })}`);
    }
    const health = await requestJson('GET', `http://127.0.0.1:${webhookPort}/health`, { timeoutMs: 3_000 });
    const subs = (health.body && health.body.mqttSubscriptions) || [];
    if (!subs.some((s) => s.topic === cmdTopic)) {
      fail(`mock broker 未记录网关订阅 ${cmdTopic}: ${JSON.stringify(subs)}`);
    }
    log(`P2-6: PASS 网关已连接并订阅 ${cmdTopic}（响应主题 ${respTopic}）`);

    const serverTs = Number(statusData.server_ts) || Date.now();
    const mkCmd = (requestId, writes, extra = {}) => ({
      version: 2, request_id: requestId, gateway_id: gwId, operation: 'write_points',
      operator: 'ci-north-smoke', sent_at_ms: serverTs, ttl_ms: 5000, writes, ...extra,
    });

    // 5) P2-6：正常写指令 → 从站落盘 + 响应 ok/verified + 采集读回 + 指标
    await publishDownlink(webhookPort, cmdTopic, mkCmd('req-ok-1', [{ point_id: 'modbus.ctrl', value: 4321 }]));
    let resp = await waitForCommandResponse(webhookPort, respTopic, 'req-ok-1');
    if (resp.json.status !== 'ok' || resp.json.code !== 'OK'
        || !Array.isArray(resp.json.results) || resp.json.results.length !== 1) {
      fail(`正常指令响应不符: ${JSON.stringify(resp.json)}`);
    }
    const okItem = resp.json.results[0];
    if (okItem.point_id !== 'modbus.ctrl' || okItem.outcome !== 'ok' || okItem.verified !== true || !approx(okItem.readback, 4321)) {
      fail(`正常指令结果行不符: ${JSON.stringify(okItem)}`);
    }
    if (slave.holding[2] !== 4321) fail(`MQTT 下行写未落到从站 holding[2]=${slave.holding[2]}`);
    await waitForHistory(baseUrl, token, 'modbus.ctrl', (items) => items.some((it) => approx(it.value, 4321)), errLog, 'MQTT 下行写后采集读回');
    log('P2-6: PASS 下行写 modbus.ctrl=4321 → 从站落盘 + 响应 ok/verified=true/readback=4321 + 采集读回');

    // 6) P2-6：重复 request_id 幂等回放（不重复写从站）
    const writesBeforeReplay = slave.stats.writes.filter((w) => w.fc === 6 && w.addr === 2).length;
    await publishDownlink(webhookPort, cmdTopic, mkCmd('req-ok-1', [{ point_id: 'modbus.ctrl', value: 4321 }]));
    resp = await waitForCommandResponse(webhookPort, respTopic, 'req-ok-1', 10_000, 2);
    if (resp.json.status !== 'ok' || resp.json.code !== 'OK') fail(`重复 request_id 回放响应不符: ${JSON.stringify(resp.json)}`);
    const writesAfterReplay = slave.stats.writes.filter((w) => w.fc === 6 && w.addr === 2).length;
    if (writesAfterReplay !== writesBeforeReplay) {
      fail(`重复 request_id 不应再次写从站: before=${writesBeforeReplay} after=${writesAfterReplay}`);
    }
    log('P2-6: PASS 重复 request_id 回放首次响应且不重复写从站');

    // 7) P2-6：过期指令（sent_at_ms+ttl_ms < now）→ rejected/EXPIRED
    await publishDownlink(webhookPort, cmdTopic, mkCmd('req-exp-1', [{ point_id: 'modbus.ctrl', value: 1111 }], {
      sent_at_ms: serverTs - 10_000, ttl_ms: 100,
    }));
    resp = await waitForCommandResponse(webhookPort, respTopic, 'req-exp-1');
    if (resp.json.status !== 'rejected' || resp.json.code !== 'EXPIRED') {
      fail(`过期指令响应不符: ${JSON.stringify(resp.json)}`);
    }
    if (slave.holding[2] !== 4321) fail(`过期指令不应改从站: holding[2]=${slave.holding[2]}`);
    log('P2-6: PASS 过期指令被拒绝（status=rejected/code=EXPIRED，未改从站）');

    // 8) P2-6：部分成功指令（只读点位失败 + 可写点位成功）→ partial + 指标
    await publishDownlink(webhookPort, cmdTopic, mkCmd('req-part-1', [
      { point_id: 'modbus.h0', value: 1 },
      { point_id: 'modbus.ctrl', value: 4444 },
    ]));
    resp = await waitForCommandResponse(webhookPort, respTopic, 'req-part-1');
    if (resp.json.status !== 'partial' || resp.json.code !== 'PARTIAL'
        || !Array.isArray(resp.json.results) || resp.json.results.length !== 2) {
      fail(`部分成功指令响应不符: ${JSON.stringify(resp.json)}`);
    }
    if (resp.json.results[0].point_id !== 'modbus.h0' || resp.json.results[0].outcome !== 'failed'
        || resp.json.results[1].point_id !== 'modbus.ctrl' || resp.json.results[1].outcome !== 'ok'
        || resp.json.results[1].verified !== true || !approx(resp.json.results[1].readback, 4444)) {
      fail(`部分成功指令逐行结果不符: ${JSON.stringify(resp.json.results)}`);
    }
    if (slave.holding[2] !== 4444) fail(`部分成功指令可写点未落盘: holding[2]=${slave.holding[2]}`);
    log('P2-6: PASS 部分成功指令（status=partial/只读项 failed/可写项 ok+verified/readback=4444）');

    // 9) P2-6：指标与最近指令状态
    await waitMetrics(baseUrl, token, [
      'gateway_mqtt_command_received_total 4',
      'gateway_mqtt_commands_total{result="ok"} 1',
      'gateway_mqtt_commands_total{result="partial"} 1',
      'gateway_mqtt_commands_total{result="rejected"} 1',
      'gateway_mqtt_commands_total{result="replayed"} 1',
      'gateway_mqtt_command_dropped_total 0',
      'gateway_mqtt_command_publish_failed_total 0',
    ], 'MQTT 反向控制指标');
    const st = await requestJson('GET', `${baseUrl}/api/mqtt/command/status`, {
      headers: { Authorization: `Bearer ${token}` }, timeoutMs: 3_000,
    });
    const stBody = st.body && st.body.data ? st.body.data : st.body;
    const lastCmd = stBody && stBody.last_command;
    if (!lastCmd || lastCmd.last_request_id !== 'req-part-1' || lastCmd.last_status !== 'partial' || lastCmd.last_code !== 'PARTIAL') {
      fail(`MQTT 反向控制最近指令状态不符: ${JSON.stringify(lastCmd)}`);
    }
    log('P2-6: PASS 指标（received=4 ok/partial/rejected/replayed 各 1）与最近指令状态（req-part-1/partial/PARTIAL）');

    // 10) P2-7：Broker 丢 PUBACK + 网关强杀 → outbox 落盘 → 重启补发（latest=false）
    await stopProc(mock.proc);
    await sleep(500);
    mock = await startMockConsumer({
      mqttPort, webhookPort, outDir: path.join(workDir, 'mock2'), extraArgs: ['--no-puback'],
    });
    await waitForMock(webhookPort, (msgs) => {
      const hit = msgs.find((m) => m.protocol === 'mqtt' && m.topic === dataTopic);
      return hit || null;
    }, 20_000, '网关重连 no-puback broker 并上送待确认报文');
    // outbox 持久化经异步批量通道（flush_interval=100ms）：等其落盘后再强杀，避免「已 publish 但未 flush」竞态
    await sleep(800);
    // 此时网关 QoS1 已发布但等不到 PUBACK（ack_timeout_secs=30），outbox 存在 pending 行；强杀模拟断电
    await hardKill(gwProc);
    const outboxFile = path.join(workDir, 'mqtt_outbox.db');
    if (!fs.existsSync(outboxFile) || fs.statSync(outboxFile).size <= 0) {
      fail(`outbox 落盘文件不存在或为空: ${outboxFile}`);
    }
    const outboxBytes = fs.statSync(outboxFile).size;
    log(`P2-7: PASS 丢 PUBACK + 强杀后 outbox 落盘（mqtt_outbox.db=${outboxBytes} bytes）`);

    await stopProc(mock.proc);
    await sleep(500);
    mock = await startMockConsumer({ mqttPort, webhookPort, outDir: path.join(workDir, 'mock3') });
    gwProc = spawnGateway(binary, workDir, configPath, outLog, errLog);
    await waitForLive(baseUrl, gwProc, errLog);
    const replay = await waitForMock(webhookPort, (msgs) => {
      const hit = findReplayPoint(msgs, dataTopic, 'modbus.h0');
      return hit || null;
    }, 25_000, '重启后 outbox 补发（latest=false）');
    log(`P2-7: PASS 重启后 outbox 补发 latest=false（point=${replay.hit.point.point_id} value=${replay.hit.point.point_value} seq=${replay.hit.report.seq}）`);

    await waitForMock(webhookPort, (msgs) => {
      for (const m of msgs) {
        if (m.protocol !== 'mqtt' || m.topic !== dataTopic) continue;
        for (const rep of reportsOf(m.json)) {
          if (!rep || rep.latest !== true || !Array.isArray(rep.points)) continue;
          if (rep.points.some((p) => p && p.point_id === 'modbus.h0' && approx(p.point_value, 4242))) return true;
        }
      }
      return null;
    }, 20_000, '重启后实时上送恢复（latest=true）');
    log('P2-7: PASS 重启后实时上送恢复（latest=true，采集/上送闭环）');

    // 11) P2-10：优雅停机
    const gwPid = gwProc.pid;
    await stopProc(gwProc);
    if (gwProc.exitCode === null && gwProc.signalCode === null) fail(`gatewayd（pid=${gwPid}）未在 5s 内退出`);
    log('P2-10: PASS 多协议同进程优雅停机（gatewayd 在 5s 内退出）');
  } catch (err) {
    keep = true;
    log(`phase1 FAIL: ${err.message}`);
    if (errLog && fs.existsSync(errLog)) log(`--- gatewayd.err.log ---\n${tail(errLog, 20)}`);
    throw err;
  } finally {
    await stopProc(gwProc);
    if (mock) await stopProc(mock.proc);
    if (iecProc) await stopProc(iecProc);
    if (slave) await slave.close();
    if (keep || process.argv.includes('--keep-temp')) log(`phase1 临时目录保留 ${workDir}`);
    else { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 忽略 */ } }
  }
}

/* ============================ 阶段二：latest_snapshot + deadband + heartbeat ============================ */

async function runReportingPolicyPhase(binary) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-north-policy-'));
  const outLog = path.join(workDir, 'gatewayd.out.log');
  const errLog = path.join(workDir, 'gatewayd.err.log');
  const configPath = path.join(workDir, 'config.json');
  const mqttPort = await freeTcpPort();
  const webhookPort = await freeTcpPort();
  const webPort = await freeTcpPort();
  const topic = 'smoke/policy';

  let mock = null;
  let gwProc = null;
  let slave = null;
  let keep = false;
  try {
    mock = await startMockConsumer({ mqttPort, webhookPort, outDir: path.join(workDir, 'mock') });
    const holding = new Array(8).fill(0);
    holding[0] = 100;
    slave = await startModbusTcpSlave({ holding });

    const cfg = JSON.parse(fs.readFileSync(CONFIG_TEMPLATE, 'utf8'));
    cfg.web.listen_addr = `127.0.0.1:${webPort}`;
    const bus = makeBus('modbus', { port_name: 'policy-mb', tcp_addr: slave.address, timeout_ms: 1000 });
    cfg.buses = [bus];
    cfg.points = [
      buildPoint({
        id: 'modbus.rep', name: '策略点位', bus: bus.port_name, protocol: 'modbus',
        address: '40001', slave_id: 1, address_num: 0, function_code: 3, data_type: 'u16', interval: 1,
      }),
    ];
    cfg.mqtt = {
      ...cfg.mqtt,
      enabled: true,
      broker: `mqtt://127.0.0.1:${mqttPort}`,
      topic,
      publish_interval: 2,
      qos: 1,
      keep_alive: 30,
      gateway_id: 'smoke-gw',
      reconnect_backoff: { seconds: [1], jitter_ratio: 0.0 },
    };
    cfg.webhook = null;
    cfg.reporting = {
      default_policy: { strategy: 'latest_snapshot', deadband: 10, heartbeat_secs: 2 },
    };
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');

    const baseUrl = `http://127.0.0.1:${webPort}`;
    const token = cfg.web.api_token;
    gwProc = spawnGateway(binary, workDir, configPath, outLog, errLog);
    await waitForLive(baseUrl, gwProc, errLog);

    const countValue = (msgs, value) => msgs.filter((m) => {
      if (m.protocol !== 'mqtt' || m.topic !== topic) return false;
      const hit = findPointInMsg(m, 'modbus.rep');
      return hit && approx(hit.point.point_value, value);
    }).length;

    // 首个样本必报
    const first = await waitForMock(webhookPort, (msgs) => {
      for (const m of msgs) {
        if (m.protocol !== 'mqtt' || m.topic !== topic) continue;
        const hit = findPointInMsg(m, 'modbus.rep');
        if (hit && approx(hit.point.point_value, 100)) return hit;
      }
      return null;
    }, 20_000, 'latest_snapshot 首个样本上送');
    if (first.hit.report.latest !== true) fail(`首个样本 latest 应为 true: ${JSON.stringify(first.hit.report)}`);
    log('P2-7: PASS latest_snapshot 首个样本必报（modbus.rep=100 latest=true）');

    // 心跳：值未变化，heartbeat_secs=2 到点重发最近上报值
    const firstCount = countValue(await getMockMessages(webhookPort), 100);
    await waitForMock(webhookPort, (msgs) => (countValue(msgs, 100) >= firstCount + 1 ? true : null),
      12_000, 'latest_snapshot 心跳重发');
    log(`P2-7: PASS 心跳重发（未变化点位在 heartbeat_secs=2 内重发，计数 ${firstCount} → ${countValue(await getMockMessages(webhookPort), 100)}）`);

    // 死区抑制：100 → 105（差 5 <= deadband 10）不上送新值
    slave.holding[0] = 105;
    await sleep(3500);
    let msgs = await getMockMessages(webhookPort);
    if (countValue(msgs, 105) > 0) fail('deadband 未抑制 100→105（差 5 <= 10）的上送');
    if (countValue(msgs, 100) === 0) fail('心跳应保持重发最近上报值 100');
    log('P2-7: PASS deadband 抑制（100→105 差 5 未上送，心跳仍重发 100）');

    // 超过死区：105 → 120（差 20 > 10）应上送 120
    slave.holding[0] = 120;
    await waitForMock(webhookPort, (msgs) => (countValue(msgs, 120) > 0 ? true : null),
      8_000, '超过 deadband 后上送 120');
    log('P2-7: PASS 超过 deadband 后上送新值 120（基线更新为 120）');

    // 新基线下的小变化：120 → 125（差 5 <= 10）再次被抑制
    slave.holding[0] = 125;
    await sleep(3500);
    msgs = await getMockMessages(webhookPort);
    if (countValue(msgs, 125) > 0) fail('deadband 未抑制 120→125（差 5 <= 10）的上送');
    log('P2-7: PASS 新基线下 120→125 再次被 deadband 抑制');
  } catch (err) {
    keep = true;
    log(`phase2 FAIL: ${err.message}`);
    if (errLog && fs.existsSync(errLog)) log(`--- gatewayd.err.log ---\n${tail(errLog, 20)}`);
    throw err;
  } finally {
    await stopProc(gwProc);
    if (mock) await stopProc(mock.proc);
    if (slave) await slave.close();
    if (keep || process.argv.includes('--keep-temp')) log(`phase2 临时目录保留 ${workDir}`);
    else { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 忽略 */ } }
  }
}

async function main() {
  if (!fs.existsSync(CONFIG_TEMPLATE)) fail(`缺少配置样例 ${CONFIG_TEMPLATE}`);
  if (!fs.existsSync(MOCK_CONSUMER)) fail(`缺少 ${MOCK_CONSUMER}`);
  const binary = findGatewayd();
  log(`gatewayd: ${binary}`);
  await runNorthAndDownlinkPhase(binary);
  await runReportingPolicyPhase(binary);
  log('PASS 全部北向/下行/混合负载/上报策略断言通过');
  process.exit(0);
}

main().catch((err) => {
  console.error(`[chain-smoke-north] FAIL ${err.message}`);
  process.exit(1);
});
