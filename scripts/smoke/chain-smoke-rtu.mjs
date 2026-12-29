/**
 * 虚拟串口全链路冒烟：socat PTY 对 → 真实 gatewayd 串口采集 → /api/history 断言
 * → /api/point-tools/write 反控写入 → 从站寄存器回读与历史再次断言。
 *
 * 与 scripts/smoke/chain-smoke.mjs（Modbus TCP）互补：本脚本专门覆盖**串口南向**
 * 链路（Linux CI 用 socat 创建 PTY 对，无需物理串口）：
 *   socat pty,raw,echo=0,link=tty-gw <-> pty,raw,echo=0,link=tty-slave
 *   gatewayd 打开 tty-gw 走生产 SerialHandle / RTU 事务；Node 从站在 tty-slave 应答。
 *
 * 断言内容：
 *   1) 采集：FC03 保持寄存器 0=4242、1=111，FC04 输入寄存器 0=777 经真实串口轮询
 *      进入队列，并能从 /api/history 读回；
 *   2) 反控：POST /api/point-tools/write 写可写点位 rtu.ctrl（FC06，地址 2），
 *      接口返回 succeeded=1，从站内存 holding[2] 确实变为 1234，随后网关下一轮
 *      采集从 /api/history 读回 1234（写后读回闭环）；
 *   3) 真实帧校验：从站 stats 必须看到 FC03/FC04/FC06 请求且帧数 > 0，防止假绿灯。
 *
 * 用法：
 *   node scripts/smoke/chain-smoke-rtu.mjs
 *   node scripts/smoke/chain-smoke-rtu.mjs --keep-temp
 *
 * 环境变量：
 *   GATEWAYD_BIN  指定 gatewayd 可执行文件路径（默认 target/debug/gatewayd[.exe]）
 *   SOCAT_BIN     指定 socat 可执行文件（默认 socat）
 *
 * 依赖：Linux + socat（CI 中通过 apt-get install -y socat 安装）。
 * 退出码：0 = 全部通过；1 = 任一断言失败或进程起不来。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startRtuSlave } from './modbus-rtu-slave.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const CONFIG_TEMPLATE = path.join(REPO_ROOT, 'examples', 'full-config.json');

const HOLDING = [4242, 111, 10, 0];
const INPUT = [777];
const WRITE_VALUE = 1234;
const WRITE_POINT_ID = 'rtu.ctrl';
const SLAVE_ID = 1;

const STARTUP_TIMEOUT_MS = 60_000;
const COLLECT_TIMEOUT_MS = 30_000;

/** 子进程必须完全隔离于宿主环境的 GATEWAY_* 路径覆盖（与 chain-smoke 同口径） */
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

function log(msg) {
  console.log(`[chain-smoke-rtu] ${msg}`);
}

function fail(msg) {
  throw new Error(msg);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function approx(actual, expected) {
  return typeof actual === 'number' && Math.abs(actual - expected) < 1e-6;
}

function tail(file, lines = 40) {
  try {
    const content = fs.readFileSync(file, 'utf8').trim();
    if (!content) return '(空)';
    return content.split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '(无日志)';
  }
}

/** 查找 gatewayd 可执行文件：GATEWAYD_BIN → target/debug → gatewayd/target/debug */
function findGatewayd() {
  const names = process.platform === 'win32' ? ['gatewayd.exe'] : ['gatewayd', 'gatewayd.exe'];
  const candidates = [];
  if (process.env.GATEWAYD_BIN) candidates.push(path.resolve(process.env.GATEWAYD_BIN));
  for (const name of names) {
    candidates.push(path.join(REPO_ROOT, 'target', 'debug', name));
    candidates.push(path.join(REPO_ROOT, 'gatewayd', 'target', 'debug', name));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  fail(`找不到 gatewayd 可执行文件，候选路径：\n  ${candidates.join('\n  ')}\n请先 cargo build -p gatewayd，或设置 GATEWAYD_BIN`);
}

/** 拿一个当前空闲的本机端口 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** 极简 HTTP JSON 客户端（GET/POST，不依赖全局 fetch） */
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
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method,
        headers: reqHeaders,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = null;
          }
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

/** 历史接口可能被信封中间件包成 {code,message,data}，此处两种形态都兼容 */
function extractItems(payload) {
  if (!payload) return [];
  const inner = payload.data ?? payload;
  return Array.isArray(inner.items) ? inner.items : [];
}

function extractWriteData(payload) {
  if (!payload) return null;
  return payload.data ?? payload;
}

async function waitForLive(baseUrl, proc, errLog) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (proc._spawnError) {
      fail(`gatewayd 启动失败：${proc._spawnError.message}\n--- 主进程日志 ---\n${tail(errLog)}`);
    }
    if (proc.exitCode !== null) {
      fail(`gatewayd 启动后立即退出（ExitCode=${proc.exitCode}）\n--- 主进程日志 ---\n${tail(errLog)}`);
    }
    try {
      const { status } = await requestJson('GET', `${baseUrl}/health/live`, { timeoutMs: 2_000 });
      if (status === 200) return;
    } catch {
      /* 尚未就绪，继续轮询 */
    }
    await sleep(500);
  }
  fail(`${STARTUP_TIMEOUT_MS / 1000}s 内 /health/live 未就绪\n--- 主进程日志 ---\n${tail(errLog)}`);
}

/** 轮询某点位历史，直到 predicate 成立；超时返回 null */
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
    } catch {
      /* 采集尚未产生数据，继续轮询 */
    }
    await sleep(500);
  }
  if (lastItems.length === 0) {
    fail(`${label}：${COLLECT_TIMEOUT_MS / 1000}s 内 /api/history 未返回任何样本（point=${pointId}，最后 HTTP=${lastStatus}）\n--- 主进程日志 ---\n${tail(errLog)}`);
  }
  fail(`${label}：${COLLECT_TIMEOUT_MS / 1000}s 内未满足断言（point=${pointId}，最后样本=${JSON.stringify(lastItems.slice(-3))}）\n--- 主进程日志 ---\n${tail(errLog)}`);
}

/** 等 socat 创建好两条 PTY 符号链接 */
async function waitForPtyLinks(socatProc, links, socatErrLog) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (socatProc._spawnError) {
      fail(`无法启动 socat（${socatProc._spawnError.message}）；请先安装 socat（Ubuntu: sudo apt-get install -y socat）`);
    }
    if (socatProc.exitCode !== null) {
      fail(`socat 启动后立即退出（ExitCode=${socatProc.exitCode}）\n--- socat 日志 ---\n${tail(socatErrLog)}`);
    }
    if (links.every((p) => fs.existsSync(p))) return;
    await sleep(100);
  }
  fail(`socat 10s 内未创建 PTY 链接：${links.join(', ')}\n--- socat 日志 ---\n${tail(socatErrLog)}`);
}

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null || proc._spawnError || !proc.pid) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  proc.kill();
  const timeout = new Promise((resolve) => setTimeout(resolve, 5_000));
  const raced = await Promise.race([exited, timeout]);
  if (raced === undefined && proc.exitCode === null) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.kill('SIGKILL');
    }
    await Promise.race([exited, sleep(3_000)]);
  }
}

function buildPoint(overrides) {
  return {
    id: '',
    name: '',
    device_id: null,
    bus: '',
    protocol: 'modbus',
    address: '40001',
    slave_id: SLAVE_ID,
    address_num: 0,
    data_id: null,
    function_code: 3,
    data_type: 'u16',
    byte_order: null,
    register_count: 1,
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
    ...overrides,
  };
}

async function main() {
  const keepTemp = process.argv.includes('--keep-temp');
  if (!fs.existsSync(CONFIG_TEMPLATE)) fail(`缺少配置样例 ${CONFIG_TEMPLATE}`);
  const binary = findGatewayd();
  const socatBin = process.env.SOCAT_BIN || 'socat';
  log(`gatewayd: ${binary}`);
  log(`socat: ${socatBin}`);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-rtu-smoke-'));
  const gwLink = path.join(workDir, 'tty-gw');
  const slaveLink = path.join(workDir, 'tty-slave');
  const socatOutLog = path.join(workDir, 'socat.out.log');
  const socatErrLog = path.join(workDir, 'socat.err.log');
  const outLog = path.join(workDir, 'gatewayd.out.log');
  const errLog = path.join(workDir, 'gatewayd.err.log');
  const configPath = path.join(workDir, 'config.json');

  let socatProc = null;
  let slave = null;
  let gwProc = null;
  let success = false;

  try {
    // ---- 1. socat 创建互联 PTY 对 ----
    const socatOutFd = fs.openSync(socatOutLog, 'a');
    const socatErrFd = fs.openSync(socatErrLog, 'a');
    log(`创建 PTY 对：${gwLink} <-> ${slaveLink}`);
    socatProc = spawn(
      socatBin,
      ['-d', '-d', `pty,raw,echo=0,link=${gwLink}`, `pty,raw,echo=0,link=${slaveLink}`],
      { cwd: workDir, env: process.env, stdio: ['ignore', socatOutFd, socatErrFd], windowsHide: true },
    );
    socatProc.on('error', (err) => {
      socatProc._spawnError = err;
    });
    fs.closeSync(socatOutFd);
    fs.closeSync(socatErrFd);
    await waitForPtyLinks(socatProc, [gwLink, slaveLink], socatErrLog);

    // ---- 2. 在从端 PTY 启动 Modbus RTU 从站 ----
    slave = await startRtuSlave({ path: slaveLink, slaveId: SLAVE_ID, holding: HOLDING, input: INPUT });
    log(`Modbus RTU 从站已启动：${slaveLink}（slave=${SLAVE_ID}，holding=[${HOLDING}]，input=[${INPUT}]）`);

    // ---- 3. 生成隔离配置：串口总线指向网关端 PTY，禁用 TCP ----
    const cfg = JSON.parse(fs.readFileSync(CONFIG_TEMPLATE, 'utf8'));
    const webPort = await freePort();
    cfg.web.listen_addr = `127.0.0.1:${webPort}`;
    cfg.buses = [
      {
        port_name: gwLink,
        baud_rate: 9600,
        parity: 'none',
        data_bits: 8,
        stop_bits: 1,
        timeout_ms: 1000,
        protocol: 'modbus',
        retry_count: 1,
        retry_delay_ms: 50,
        de_pin: null,
        modbus_mode: 'rtu',
        tcp_addr: null,
        channel_capacity: 128,
        reconnect_backoff: { seconds: [1], jitter_ratio: 0.0 },
      },
    ];
    cfg.points = [
      buildPoint({ id: 'rtu.reg0', name: 'RTU-保持寄存器0', bus: gwLink, address: '40001', address_num: 0, function_code: 3 }),
      buildPoint({ id: 'rtu.reg1', name: 'RTU-保持寄存器1', bus: gwLink, address: '40002', address_num: 1, function_code: 3 }),
      buildPoint({ id: 'rtu.input0', name: 'RTU-输入寄存器0', bus: gwLink, address: '30001', address_num: 0, function_code: 4 }),
      buildPoint({
        id: WRITE_POINT_ID,
        name: 'RTU-反控写寄存器',
        bus: gwLink,
        address: '40003',
        address_num: 2,
        function_code: 6,
        writable: true,
        write_min: 0,
        write_max: 65535,
      }),
    ];
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');

    // ---- 4. 拉起真实 gatewayd（隔离 cwd 与环境） ----
    const childEnv = { ...process.env };
    for (const name of PATH_ENV_VARS) delete childEnv[name];
    const logDir = path.join(workDir, 'logs');
    const certDir = path.join(workDir, 'certs');
    const customTplDir = path.join(workDir, 'templates-custom');
    fs.mkdirSync(logDir, { recursive: true });
    fs.mkdirSync(certDir, { recursive: true });
    fs.mkdirSync(customTplDir, { recursive: true });
    /* Linux 默认路径是 /etc/gateway、/var/lib/gateway、/var/log/gateway（runner 无写权限），
       必须把队列库、outbox、版本库、日志、证书、会话文件等全部重定向到临时目录；
       Windows 开发机默认 cwd 相对路径虽可跑通，但统一显式覆盖可避免平台差异。 */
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
    log(`启动 gatewayd（Web 127.0.0.1:${webPort}，串口 ${gwLink}）`);
    gwProc = spawn(binary, [], {
      cwd: workDir,
      env: childEnv,
      stdio: ['ignore', outFd, errFd],
      windowsHide: true,
    });
    gwProc.on('error', (err) => {
      gwProc._spawnError = err;
    });
    fs.closeSync(outFd);
    fs.closeSync(errFd);

    const baseUrl = `http://127.0.0.1:${webPort}`;
    await waitForLive(baseUrl, gwProc, errLog);
    log('/health/live 已就绪，等待串口采集入队');

    // ---- 5. 采集断言：保持寄存器 0=4242、输入寄存器 0=777 ----
    const reg0Items = await waitForHistory(
      baseUrl,
      cfg.web.api_token,
      'rtu.reg0',
      (items) => items.some((it) => approx(it.value, HOLDING[0])),
      errLog,
      '采集断言 rtu.reg0',
    );
    log(`采集断言 rtu.reg0=${HOLDING[0]} 通过（${reg0Items.length} 条样本）`);

    await waitForHistory(
      baseUrl,
      cfg.web.api_token,
      'rtu.reg1',
      (items) => items.some((it) => approx(it.value, HOLDING[1])),
      errLog,
      '采集断言 rtu.reg1',
    );
    log(`采集断言 rtu.reg1=${HOLDING[1]} 通过`);

    await waitForHistory(
      baseUrl,
      cfg.web.api_token,
      'rtu.input0',
      (items) => items.some((it) => approx(it.value, INPUT[0])),
      errLog,
      '采集断言 rtu.input0',
    );
    log(`采集断言 rtu.input0=${INPUT[0]} 通过（FC04）`);

    if (slave.stats.requests <= 0 || !(slave.stats.byFunction[3] > 0) || !(slave.stats.byFunction[4] > 0)) {
      fail(`从站未收到预期的 FC03/FC04 真实 RTU 请求：${JSON.stringify(slave.stats)}`);
    }

    // ---- 6. 反控断言：API 写 FC06 → 从站寄存器变化 → 网关下一轮采集读回 ----
    log(`发起反控写入：${WRITE_POINT_ID} = ${WRITE_VALUE}`);
    const writeRes = await requestJson('POST', `${baseUrl}/api/point-tools/write`, {
      headers: { Authorization: `Bearer ${cfg.web.api_token}` },
      body: { writes: [{ id: WRITE_POINT_ID, value: WRITE_VALUE }], operator: 'ci-rtu-smoke' },
      timeoutMs: 10_000,
    });
    const writeData = extractWriteData(writeRes.body);
    if (writeRes.status !== 200 || !writeData || writeData.status !== 'ok' || writeData.succeeded !== 1) {
      fail(`反控写接口未成功：HTTP=${writeRes.status} body=${writeRes.raw}\n--- 主进程日志 ---\n${tail(errLog)}`);
    }
    log(`反控写接口返回成功：succeeded=${writeData.succeeded}`);

    if (slave.holding[2] !== WRITE_VALUE) {
      fail(`从站 holding[2] 未变为 ${WRITE_VALUE}，实际=${slave.holding[2]}（写帧未真正到达从站？stats=${JSON.stringify(slave.stats)}）`);
    }
    const writeEvt = slave.stats.writes.find(
      (w) => w.fc === 0x06 && w.addr === 2 && w.value === WRITE_VALUE,
    );
    if (!writeEvt) {
      fail(`从站未记录到 FC06 写事件 addr=2 value=${WRITE_VALUE}：${JSON.stringify(slave.stats.writes)}`);
    }
    log(`从站已收到 FC06 写帧并更新 holding[2]=${WRITE_VALUE}`);

    await waitForHistory(
      baseUrl,
      cfg.web.api_token,
      WRITE_POINT_ID,
      (items) => items.some((it) => approx(it.value, WRITE_VALUE)),
      errLog,
      '反控后读回断言 rtu.ctrl',
    );
    log(`反控后读回断言 ${WRITE_POINT_ID}=${WRITE_VALUE} 通过`);

    // ---- 7. 帧统计汇总 ----
    log(`从站统计：requests=${slave.stats.requests} byFunction=${JSON.stringify(slave.stats.byFunction)} writes=${JSON.stringify(slave.stats.writes)}`);
    if (!(slave.stats.byFunction[6] > 0)) {
      fail(`从站未收到 FC06 写请求：${JSON.stringify(slave.stats.byFunction)}`);
    }
    success = true;
    log('PASS：串口采集（FC03/FC04）+ 反控写入（FC06）+ 写后读回全部通过');
  } catch (err) {
    console.error(`[chain-smoke-rtu] FAIL ${err.message}`);
    process.exitCode = 1;
  } finally {
    await stopProc(gwProc);
    if (slave) await slave.close();
    await stopProc(socatProc);
    if (success && !keepTemp) {
      fs.rmSync(workDir, { recursive: true, force: true });
    } else {
      log(`临时目录保留：${workDir}`);
    }
  }
  if (!success) process.exit(1);
}

main().catch((err) => {
  console.error(`[chain-smoke-rtu] FAIL ${err.message}`);
  process.exit(1);
});
