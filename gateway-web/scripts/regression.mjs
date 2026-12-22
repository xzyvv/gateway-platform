/**
 * 前后端合并回归脚本（Step 7）：不依赖额外 npm 包，Node 18+（实测 Node 22）。
 *
 * 覆盖范围：
 *   1. 静态托管与缓存头（/ 与 /js/* 200，Cache-Control: no-cache，未知 /api/* 返回 404 JSON）；
 *   2. 认证链路（匿名读关闭时 401、错误密码 401、admin/admin 登录、Bearer whoami、坏 token 401）；
 *   3. 配置读取（/api/config、/api/templates）；
 *   4. 设备 / 点位 / 模板资源级 CRUD（Step 4b 写链路后端契约）；
 *   5. 配置校验（/api/config/validate）；
 *   6. 点位写入（只读点白名单拒绝 4000、可写点 5101/5102 或成功、不存在点位 404）；
 *   7. 历史查询（/api/history + downsample 降采样）；
 *   8. 总线采集暂停 / 恢复（/api/buses/:name/pause|resume、/api/buses/paused）；
 *   9. 系统与诊断只读接口（version / ntp / diagnostics gateway / stats / logs archives / metrics / 日志 tail）；
 *  10. WebSocket 鉴权握手（/api/realtime 与 /api/diagnostics/logs，bearer.<token> 子协议）。
 *
 * 用法：
 *   node gateway-web/scripts/regression.mjs                     # 自动起隔离 gatewayd（target/debug/gatewayd[.exe]）
 *   node gateway-web/scripts/regression.mjs --base-url http://127.0.0.1:8080 --token <token>
 *   node gateway-web/scripts/regression.mjs --keep-temp         # 失败排查时保留临时目录
 *
 * 环境变量：
 *   GATEWAYD_BIN  指定 gatewayd 可执行文件路径（默认 target/debug/gatewayd.exe，其次 target/release/...）
 *
 * 退出码：0 = 全部断言通过；1 = 任一失败或进程起不来。
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const WEB_DIR = path.join(REPO_ROOT, 'gateway-web');
const CONFIG_TEMPLATE = path.join(REPO_ROOT, 'config.json');
const TEMPLATE_BUILTIN_SRC = path.join(REPO_ROOT, 'templates', 'builtin');

const args = process.argv.slice(2);
const argValue = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : '';
};
const BASE_URL_ARG = argValue('--base-url').replace(/\/+$/, '');
const TOKEN_ARG = argValue('--token');
const KEEP_TEMP = args.includes('--keep-temp');

let failures = 0;
let passed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed++;
    console.log(`PASS  ${name}${detail ? ' :: ' + detail : ''}`);
  } else {
    failures++;
    console.log(`FAIL  ${name}${detail ? ' :: ' + detail : ''}`);
  }
}
function log(msg) {
  console.log(`[regression] ${msg}`);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 子进程隔离：清空宿主 GATEWAY_* 路径覆盖，避免把队列/日志/证书写到仓库根目录 */
const PATH_ENV_VARS = [
  'GATEWAY_CONFIG_PATH', 'GATEWAY_DB_PATH', 'GATEWAY_OUTBOX_DB', 'GATEWAY_VERSION_DB',
  'GATEWAY_LICENSE_CLOCK_DB', 'GATEWAY_WATCHDOG_STATE', 'GATEWAY_DIAG_LOG', 'GATEWAY_LOG_DIR',
  'GATEWAY_AUDIT_LOG', 'GATEWAY_CERT_DIR', 'GATEWAY_OTA_STAGING', 'GATEWAY_TEMPLATE_BUILTIN',
  'GATEWAY_TEMPLATE_CUSTOM', 'GATEWAY_WEB_DIR'
];

function findGatewayd() {
  const candidates = [];
  if (process.env.GATEWAYD_BIN) candidates.push(process.env.GATEWAYD_BIN);
  const exe = process.platform === 'win32' ? 'gatewayd.exe' : 'gatewayd';
  candidates.push(path.join(REPO_ROOT, 'target', 'debug', exe));
  candidates.push(path.join(REPO_ROOT, 'target', 'release', exe));
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error(`找不到 gatewayd 可执行文件，请先 cargo build -p gatewayd 或设置 GATEWAYD_BIN。候选：\n  ${candidates.join('\n  ')}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function copyDir(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, ent.name);
    const to = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
}

function tail(file, lines = 25) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!text) return '(空)';
    return text.split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '(无日志)';
  }
}

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  proc.kill();
  const timeout = new Promise((resolve) => setTimeout(resolve, 5000));
  const raced = await Promise.race([exited, timeout]);
  if (raced === undefined && proc.exitCode === null) {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.kill('SIGKILL');
    }
    await Promise.race([exited, sleep(3000)]);
  }
}

async function waitForLive(baseUrl, proc, errLog) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`gatewayd 启动后立即退出（ExitCode=${proc.exitCode}）\n--- 错误日志 ---\n${tail(errLog)}`);
    }
    try {
      const res = await fetch(`${baseUrl}/health/live`);
      if (res.status === 200) return;
    } catch {
      /* 尚未就绪 */
    }
    await sleep(400);
  }
  throw new Error(`30s 内 /health/live 未就绪\n--- 错误日志 ---\n${tail(errLog)}`);
}

/** 启动隔离 gatewayd：临时目录 + 动态端口 + 隔离模板/日志/数据库路径 */
async function spawnGateway() {
  const binary = findGatewayd();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-web-regression-'));
  const configPath = path.join(workDir, 'config.json');
  const outLog = path.join(workDir, 'gatewayd.out.log');
  const errLog = path.join(workDir, 'gatewayd.err.log');
  const port = await freePort();

  const cfg = JSON.parse(fs.readFileSync(CONFIG_TEMPLATE, 'utf8'));
  /* 仓库 config.json 夹具两条点位 address 都是 "1"，会被后端重复寻址校验拦下；
     测试配置改成合法 5 位展示地址，并把 reg1 设为可写（fc=6）用于写点位断言 */
  cfg.points = cfg.points.slice(0, 2);
  cfg.points[0].address = '30001';
  cfg.points[0].writable = false;
  cfg.points[1].address = '40002';
  cfg.points[1].function_code = 6;
  cfg.points[1].writable = true;
  cfg.web.listen_addr = `127.0.0.1:${port}`;
  cfg.web.allow_anon_read = false;
  /* 脚本/自动化直接使用配置的 api_token（登录响应不再返回主 token） */
  const apiToken = 'regression-token-' + crypto.randomBytes(16).toString('hex');
  cfg.web.api_token = apiToken;
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');

  const builtinDir = path.join(workDir, 'templates', 'builtin');
  const customDir = path.join(workDir, 'templates', 'custom');
  copyDir(TEMPLATE_BUILTIN_SRC, builtinDir);
  fs.mkdirSync(customDir, { recursive: true });

  const env = { ...process.env };
  for (const name of PATH_ENV_VARS) delete env[name];
  env.GATEWAY_CONFIG_PATH = configPath;
  env.GATEWAY_TEMPLATE_BUILTIN = builtinDir;
  env.GATEWAY_TEMPLATE_CUSTOM = customDir;
  env.GATEWAY_WEB_DIR = WEB_DIR;

  const outFd = fs.openSync(outLog, 'a');
  const errFd = fs.openSync(errLog, 'a');
  log(`启动 gatewayd（${path.basename(binary)}，127.0.0.1:${port}，工作目录 ${workDir}）`);
  const proc = spawn(binary, [], { cwd: workDir, env, stdio: ['ignore', outFd, errFd], windowsHide: true });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitForLive(baseUrl, proc, errLog);
  } catch (err) {
    await stopProc(proc);
    throw err;
  }
  return { proc, baseUrl, workDir, port, errLog, apiToken };
}

function wsProbe(url, protocols, timeoutMs, wantMessage) {
  return new Promise((resolve) => {
    let ws;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { ws && ws.close(); } catch { /* ignore */ }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ open: false, message: null, error: 'timeout' }), timeoutMs);
    try {
      ws = new WebSocket(url, protocols);
    } catch (err) {
      clearTimeout(timer);
      return finish({ open: false, message: null, error: String(err && err.message || err) });
    }
    ws.onopen = () => {
      if (!wantMessage) {
        clearTimeout(timer);
        finish({ open: true, message: null });
      }
    };
    ws.onmessage = (ev) => {
      if (wantMessage && typeof ev.data === 'string') {
        clearTimeout(timer);
        finish({ open: true, message: ev.data });
      }
    };
    ws.onerror = () => {
      clearTimeout(timer);
      finish({ open: false, message: null, error: 'ws error' });
    };
    ws.onclose = () => {
      if (!settled) {
        clearTimeout(timer);
        finish({ open: false, message: null, error: 'closed' });
      }
    };
  });
}

/** 原始 WebSocket 握手探测：可自定义 Cookie / Origin 头，验证 Cookie 会话的 WS 鉴权与 CSWSH 防护。 */
function wsRawHandshake(baseUrl, urlPath, headers) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    let u;
    try { u = new URL(baseUrl); } catch (e) { return finish({ status: 0, error: String(e) }); }
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: urlPath,
      method: 'GET',
      headers: Object.assign({
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
      }, headers || {}),
      timeout: 4000,
    });
    req.on('upgrade', (res, socket) => {
      try { socket.destroy(); } catch { /* ignore */ }
      finish({ status: res.statusCode || 101 });
    });
    req.on('response', (res) => {
      res.resume();
      finish({ status: res.statusCode });
    });
    req.on('timeout', () => { req.destroy(); finish({ status: 0, error: 'timeout' }); });
    req.on('error', (e) => finish({ status: 0, error: String(e && e.message || e) }));
    req.end();
  });
}

async function runTests(baseUrl, fixedToken, ownedInstance) {
  let token = fixedToken || '';
  let anonAllowed = false;
  let sessionCookie = '';
  let sessionCsrf = '';
  /* 自启实例即使使用配置 api_token，也完整执行浏览器登录/Cookie 用例；
     仅 --base-url 复用外部实例且显式传了 --token 时跳过（避免改动外部账号密码） */
  const runLoginTests = !!ownedInstance || !fixedToken;

  const api = async (method, p, body, opts = {}) => {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const useToken = opts.token !== undefined ? opts.token : (opts.cookie ? '' : token);
    if (useToken) headers.Authorization = 'Bearer ' + useToken;
    if (opts.cookie) headers.Cookie = opts.cookie;
    if (opts.csrf) headers['X-CSRF-Token'] = opts.csrf;
    const res = await fetch(baseUrl + p, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
    return { status: res.status, text, json, headers: res.headers };
  };
  const dataOf = (r) => (r.json && r.json.data !== undefined ? r.json.data : r.json);

  /* ---------- 1. 静态托管与缓存头 ---------- */
  {
    const r = await api('GET', '/');
    check('静态入口 / 返回 200 且为工作台 HTML', r.status === 200 && r.text.includes('工业通信网关') && r.text.includes('js/api-client.js'), `status=${r.status}`);
    const cc = r.headers.get('cache-control') || '';
    check('静态入口 Cache-Control: no-cache', /no-cache/i.test(cc), `header=${cc}`);
    const csp = r.headers.get('content-security-policy') || '';
    check('静态入口返回 CSP（script-src self / object-src none / frame-ancestors none）',
      /script-src 'self'/.test(csp) && /object-src 'none'/.test(csp) && /frame-ancestors 'none'/.test(csp) && /base-uri 'none'/.test(csp),
      `csp=${csp.slice(0, 100)}`);
    check('静态入口返回安全响应头（nosniff / X-Frame-Options / Referrer-Policy / COOP）',
      (r.headers.get('x-content-type-options') || '') === 'nosniff' &&
      (r.headers.get('x-frame-options') || '') === 'DENY' &&
      (r.headers.get('referrer-policy') || '') === 'no-referrer' &&
      (r.headers.get('cross-origin-opener-policy') || '') === 'same-origin',
      `nosniff=${r.headers.get('x-content-type-options')} xfo=${r.headers.get('x-frame-options')}`);
    const hl = await api('GET', '/health/live');
    check('健康检查/API 响应同样携带安全响应头与 CSP',
      hl.status === 200 && hl.headers.get('x-content-type-options') === 'nosniff' && !!(hl.headers.get('content-security-policy')),
      `status=${hl.status}`);
    const js = await api('GET', '/js/live-bridge.js');
    check('live 桥脚本 /js/live-bridge.js 可访问', js.status === 200 && js.text.includes('GwLiveBridge'), `status=${js.status}`);
    const nf = await api('GET', '/api/__not_exists__');
    check('未知 /api/* 返回 404 JSON（不落入 SPA）', nf.status === 404 && nf.json && typeof nf.json === 'object', `status=${nf.status} body=${nf.text.slice(0, 80)}`);
  }

  /* ---------- 2. 认证链路 ---------- */
  {
    const anon = await api('GET', '/api/status', undefined, { token: '' });
    if (anon.status === 401) {
      anonAllowed = false;
      check('匿名读关闭时 /api/status 返回 401', true, `code=${anon.json && anon.json.code}`);
    } else {
      anonAllowed = true;
      check('匿名读开启（外部实例）时记录跳过 401 断言', true, `status=${anon.status}`);
    }
    if (runLoginTests) {
      const bad = await api('POST', '/api/auth/login', { username: 'admin', password: 'wrong-password-xyz' }, { token: '' });
      const badCode = bad.json && bad.json.code;
      check('错误密码登录返回 401/8000', bad.status === 401 || badCode === 8000, `status=${bad.status} code=${badCode}`);

      /* ---- 浏览器路径：HttpOnly 会话 Cookie + CSRF + 登出吊销 ---- */
      const cookieLogin = await api('POST', '/api/auth/login', { username: 'admin', password: 'admin' }, { token: '' });
      const cookieSet = cookieLogin.headers.get('set-cookie') || '';
      const cookiePair = cookieSet.split(';')[0] || '';
      const cookieBody = cookieLogin.json || {};
      check('登录签发 HttpOnly 会话 Cookie（SameSite=Lax / Path=/）且响应体不返回主 token',
        cookieLogin.status === 200 && /gw_session=/.test(cookieSet) && /HttpOnly/i.test(cookieSet) &&
        /SameSite=Lax/i.test(cookieSet) && /Path=\//.test(cookieSet) && cookieBody.token === undefined &&
        typeof cookieBody.csrf_token === 'string' && cookieBody.csrf_token.length >= 16 && cookieBody.username === 'admin',
        `status=${cookieLogin.status} cookie=${cookieSet.slice(0, 48)} tokenLeaked=${cookieBody.token !== undefined}`);
      const cookieCsrf = String(cookieBody.csrf_token || '');
      const whoCookie = await api('GET', '/api/auth/whoami', undefined, { token: '', cookie: cookiePair });
      check('Cookie 会话访问 whoami 返回 session 凭证与同一 CSRF Token',
        whoCookie.status === 200 && dataOf(whoCookie) && dataOf(whoCookie).credential === 'session' &&
        dataOf(whoCookie).username === 'admin' && dataOf(whoCookie).csrf_token === cookieCsrf,
        `status=${whoCookie.status} cred=${dataOf(whoCookie) && dataOf(whoCookie).credential}`);
      const noCsrf = await api('POST', '/api/auth/password', { old_password: 'admin', new_password: '123' }, { token: '', cookie: cookiePair });
      check('Cookie 会话写请求缺少 CSRF Token 返回 403/8006',
        noCsrf.status === 403 && noCsrf.json && noCsrf.json.code === 8006, `status=${noCsrf.status} code=${noCsrf.json && noCsrf.json.code}`);
      const badCsrf = await api('POST', '/api/auth/password', { old_password: 'admin', new_password: '123' }, { token: '', cookie: cookiePair, csrf: 'wrong-token' });
      check('Cookie 会话写请求错误 CSRF Token 返回 403/8006',
        badCsrf.status === 403 && badCsrf.json && badCsrf.json.code === 8006, `status=${badCsrf.status} code=${badCsrf.json && badCsrf.json.code}`);
      const okCsrf = await api('POST', '/api/auth/password', { old_password: 'admin', new_password: '123' }, { token: '', cookie: cookiePair, csrf: cookieCsrf });
      check('Cookie 会话写请求携带正确 CSRF Token 通过鉴权（进入业务校验返回 400）',
        okCsrf.status === 400 && okCsrf.json && okCsrf.json.code === 4000, `status=${okCsrf.status} code=${okCsrf.json && okCsrf.json.code}`);
      const logout = await api('POST', '/api/auth/logout', undefined, { token: '', cookie: cookiePair });
      check('POST /api/auth/logout 返回 204 并清除 Cookie',
        logout.status === 204 && /Max-Age=0/.test(logout.headers.get('set-cookie') || ''),
        `status=${logout.status} set-cookie=${logout.headers.get('set-cookie')}`);
      const afterLogout = await api('GET', '/api/auth/whoami', undefined, { token: '', cookie: cookiePair });
      check('登出后旧会话 Cookie 立即失效（401）', afterLogout.status === 401, `status=${afterLogout.status}`);

      /* ---- 登录响应永不返回主 token（脚本使用配置 api_token 或 Cookie 会话） ---- */
      const login = await api('POST', '/api/auth/login', { username: 'admin', password: 'admin' }, { token: '' });
      check('登录返回 role 且不返回主 token',
        login.status === 200 && login.json && login.json.role === 'admin' && login.json.token === undefined &&
        typeof login.json.csrf_token === 'string' && login.json.code === undefined,
        `status=${login.status} keys=${Object.keys(login.json || {}).join(',')}`);
      const loginQ = await api('POST', '/api/auth/login?token=1', { username: 'admin', password: 'admin' }, { token: '' });
      check('登录 ?token=1 也不再返回主 token（开关已关闭）',
        loginQ.status === 200 && loginQ.json && loginQ.json.token === undefined,
        `status=${loginQ.status} token=${loginQ.json && loginQ.json.token}`);
      if (login.status === 200) {
        sessionCookie = (login.headers.get('set-cookie') || '').split(';')[0] || '';
        sessionCsrf = String(login.json.csrf_token || '');
      }
    }
    const who = await api('GET', '/api/auth/whoami');
    check('GET /api/auth/whoami 返回信封与用户名', who.status === 200 && who.json && who.json.code === 0 && dataOf(who) && dataOf(who).username === 'admin', `status=${who.status}`);
    const badTok = await api('GET', '/api/status', undefined, { token: 'not-a-valid-token' });
    check('坏 token 请求返回 401', badTok.status === 401, `status=${badTok.status}`);
  }

  /* ---------- 3. 配置读取 ---------- */
  let cfgData = null;
  {
    const r = await api('GET', '/api/config');
    cfgData = dataOf(r);
    check('GET /api/config 成功且含 buses/points', r.status === 200 && cfgData && Array.isArray(cfgData.buses) && Array.isArray(cfgData.points) && cfgData.points.length >= 2, `status=${r.status} points=${cfgData && cfgData.points && cfgData.points.length}`);
    const t = await api('GET', '/api/templates');
    const names = (dataOf(t) || []).map((x) => x && x.name);
    const emptyTplNames = ['空模板_Modbus', '空模板_DLT645', '空模板_CJT188', '空模板_IEC101', '空模板_IEC104', '空模板_BACNET', '空模板_S7COMM', '空模板_MC', '空模板_OPCUA'];
    const missingEmptyTpls = emptyTplNames.filter((n) => !names.includes(n));
    check('GET /api/templates 含全协议内置空模板（新建设备可直接套用）',
      t.status === 200 && names.includes('空模板_Modbus') && missingEmptyTpls.length === 0,
      `count=${names.length}${missingEmptyTpls.length ? ' missing=' + missingEmptyTpls.join(',') : ''}`);
  }

  /* ---------- 4. 设备 / 点位 / 模板 CRUD ---------- */
  let deviceId = 'reg.dev.' + Date.now();
  let pointId = deviceId + '.p1';
  {
    const dev = {
      id: deviceId, name: '回归测试设备', template: '空模板_Modbus', bus: 'smoke-bus',
      protocol: 'modbus', address: '1', slave_id: 1, interval: null, byte_order: null
    };
    const r = await api('POST', '/api/devices', dev);
    check('POST /api/devices 创建设备成功', r.status === 200, `status=${r.status} body=${r.text.slice(0, 120)}`);
    if (r.status !== 200) deviceId = '';
  }
  if (deviceId) {
    const pointPayload = {
      id: pointId, device_id: deviceId, name: '回归测试点位', bus: 'smoke-bus', protocol: 'modbus',
      address: '30016', slave_id: 1, address_num: 15, data_id: null, function_code: 3, data_type: 'u16',
      byte_order: null, register_count: 1, interval: 1, timeout_ms: null, scale: 1, offset: 0,
      formula: null, ct_ratio: null, pt_ratio: null, deadband: 0, on_change: false, unit: null,
      alarm_high: null, alarm_low: null, aggregation: null, modbus_register: null, writable: false,
      write_min: null, write_max: null
    };
    const cp = await api('POST', `/api/devices/${encodeURIComponent(deviceId)}/points`, pointPayload);
    check('POST /api/devices/:id/points 新增点位成功', cp.status === 200, `status=${cp.status} body=${cp.text.slice(0, 120)}`);
    const up = await api('PUT', `/api/points/${encodeURIComponent(pointId)}`, Object.assign({}, pointPayload, { name: '回归测试点位-改' }));
    check('PUT /api/points/:id 修改点位成功', up.status === 200, `status=${up.status} body=${up.text.slice(0, 120)}`);
    const cg = await api('GET', '/api/config');
    const pt = (dataOf(cg) && dataOf(cg).points || []).find((p) => p && p.id === pointId);
    check('修改后的点位出现在 GET /api/config', !!pt && pt.name === '回归测试点位-改', pt ? `name=${pt.name}` : 'not found');
    const dp = await api('DELETE', `/api/points/${encodeURIComponent(pointId)}`);
    check('DELETE /api/points/:id 删除点位成功', dp.status === 200, `status=${dp.status}`);
    const dd = await api('DELETE', `/api/devices/${encodeURIComponent(deviceId)}`);
    check('DELETE /api/devices/:id 删除设备成功', dd.status === 200, `status=${dd.status}`);
  }

  {
    const tplName = '__regression_tpl__';
    const tpl = {
      version: 1, name: tplName, vendor: 'regression', model: 'm', protocol: 'modbus',
      description: null, default_interval: 5, default_byte_order: 'ABCD',
      points: [{ name: 'p1', unit: '', data_type: 'u16', default_address: 0, data_id: null, function_code: 3, register_count: 1, scale: 1, offset: 0, deadband: 0 }]
    };
    const save = await api('POST', '/api/templates', tpl);
    check('POST /api/templates 保存模板成功', save.status === 200, `status=${save.status} body=${save.text.slice(0, 120)}`);
    const list = await api('GET', '/api/templates');
    check('新模板出现在 GET /api/templates', (dataOf(list) || []).some((t) => t && t.name === tplName));
    const del = await api('DELETE', `/api/templates/${encodeURIComponent(tplName)}`);
    check('DELETE /api/templates/:name 删除模板成功', del.status === 200, `status=${del.status}`);
    const list2 = await api('GET', '/api/templates');
    check('删除后模板不再出现', !(dataOf(list2) || []).some((t) => t && t.name === tplName));
  }

  /* ---------- 4b. 点位 description / enabled 落库 + 停用点不进入采集调度 ---------- */
  {
    const devId = 'reg.p0.' + Date.now();
    const dev = {
      id: devId, name: 'P0 启停测试设备', template: '空模板_Modbus', bus: 'smoke-bus',
      protocol: 'modbus', address: '1', slave_id: 1, interval: null, byte_order: null
    };
    const cr = await api('POST', '/api/devices', dev);
    if (cr.status === 200) {
      const mk = (id, name, addrNum, address, extra) => Object.assign({
        id, device_id: devId, name, bus: 'smoke-bus', protocol: 'modbus', address,
        slave_id: 1, address_num: addrNum, data_id: null, function_code: 3, data_type: 'u16',
        byte_order: null, register_count: 1, interval: 1, timeout_ms: null, scale: 1, offset: 0,
        formula: null, ct_ratio: null, pt_ratio: null, deadband: 0, on_change: false, unit: null,
        alarm_high: null, alarm_low: null, aggregation: null, modbus_register: null, writable: false,
        write_min: null, write_max: null, description: null, enabled: true
      }, extra || {});
      const pOn = devId + '.on', pOff = devId + '.off';
      const c1 = await api('POST', `/api/devices/${encodeURIComponent(devId)}/points`,
        mk(pOn, '启用点', 20, '30021', { description: '启用点备注', enabled: true }));
      const c2 = await api('POST', `/api/devices/${encodeURIComponent(devId)}/points`,
        mk(pOff, '停用点', 21, '30022', { description: '停用点备注', enabled: false }));
      check('新增点位支持 description / enabled 字段', c1.status === 200 && c2.status === 200, `status=${c1.status}/${c2.status}`);
      const cfgNow = dataOf(await api('GET', '/api/config')) || {};
      const pts = cfgNow.points || [];
      const gotOn = pts.find((p) => p.id === pOn) || {};
      const gotOff = pts.find((p) => p.id === pOff) || {};
      check('GET /api/config 落库 description 与 enabled',
        gotOn.description === '启用点备注' && gotOn.enabled !== false && gotOff.description === '停用点备注' && gotOff.enabled === false,
        `on=${gotOn.description}/${gotOn.enabled} off=${gotOff.description}/${gotOff.enabled}`);
      /* 重载后调度任务首轮执行需要一点时间：轮询 /api/status 直到启用点出现（或超时），
         并断言停用点始终未出现在调度状态行中 */
      let rowIds = [];
      let disabledSeen = false;
      for (let i = 0; i < 20; i++) {
        const st = dataOf(await api('GET', '/api/status')) || {};
        rowIds = (st.point_rows || []).map((r) => r.point_id);
        if (rowIds.includes(pOff)) disabledSeen = true;
        if (rowIds.includes(pOn)) break;
        await sleep(300);
      }
      check('停用点位不进入采集调度（/api/status 仅出现启用点）',
        rowIds.includes(pOn) && !disabledSeen && !rowIds.includes(pOff),
        `on=${rowIds.includes(pOn)} off=${rowIds.includes(pOff)} rows=${rowIds.length}`);
      /* PUT 清空描述 + 恢复启用（缺省 enabled 字段兼容旧客户端时保留原值由后端处理，这里显式传） */
      const upd = await api('PUT', `/api/points/${encodeURIComponent(pOff)}`,
        mk(pOff, '停用点', 21, '30022', { description: null, enabled: true }));
      const cfgAfter = dataOf(await api('GET', '/api/config')) || {};
      const gotOff2 = (cfgAfter.points || []).find((p) => p.id === pOff) || {};
      check('PUT 点位可清空描述并恢复启用',
        upd.status === 200 && (gotOff2.description === null || gotOff2.description === undefined) && gotOff2.enabled !== false,
        `description=${gotOff2.description} enabled=${gotOff2.enabled}`);
      /* 整包保存兜底：交换两个点位地址后 validate 通过且 POST /api/config 落盘（模拟前端批量改地址回退路径） */
      const swapCfg = JSON.parse(JSON.stringify(cfgAfter));
      const a = swapCfg.points.find((p) => p.id === pOn);
      const b = swapCfg.points.find((p) => p.id === pOff);
      if (a && b) { const t = [a.address_num, a.address]; a.address_num = b.address_num; a.address = b.address; b.address_num = t[0]; b.address = t[1]; }
      const vr = await api('POST', '/api/config/validate', { config: swapCfg, templates: [] });
      check('地址互换后的整包配置通过 validate', vr.status === 200 && dataOf(vr) && dataOf(vr).valid !== false, `valid=${(dataOf(vr) || {}).valid}`);
      const saved = await api('POST', '/api/config', swapCfg);
      const cfgSwap = dataOf(await api('GET', '/api/config')) || {};
      const a2 = (cfgSwap.points || []).find((p) => p.id === pOn) || {};
      check('整包 POST /api/config 地址互换落盘（批量冲突回退路径）',
        saved.status === 200 && a2.address_num === 21, `status=${saved.status} addrNum=${a2.address_num}`);
      await api('DELETE', `/api/devices/${encodeURIComponent(devId)}`);
    } else {
      check('创建 P0 启停测试设备', false, `status=${cr.status} ${cr.text.slice(0, 100)}`);
    }
  }

  /* ---------- 4c. P1-A：立即读取 / 回收站 / 虚拟点位 / 批量工具 ---------- */
  {
    const rd = await api('GET', '/api/points/smoke.reg0/read');
    const rdData = dataOf(rd);
    check('GET /api/points/:id/read 返回即时读取结果',
      rd.status === 200 && rdData && (rdData.status === 'ok' || rdData.status === 'error') && 'quality' in rdData,
      `status=${rd.status} read=${rdData && rdData.status} quality=${rdData && rdData.quality}`);
    const rdNf = await api('GET', '/api/points/no-such-point/read');
    check('立即读取不存在点位返回 404', rdNf.status === 404, `status=${rdNf.status}`);
  }
  {
    /* 回收站：删除 → 列表 → 恢复 → 再删 → 彻底删除 / 清空 */
    const devId = 'reg.p1.trash.' + Date.now();
    const dev = {
      id: devId, name: 'P1 回收站测试设备', template: '空模板_Modbus', bus: 'smoke-bus',
      protocol: 'modbus', address: '1', slave_id: 1, interval: null, byte_order: null
    };
    const cr = await api('POST', '/api/devices', dev);
    const ptId = devId + '.p1';
    const mkPoint = (id, name, addrNum, address) => ({
      id, device_id: devId, name, bus: 'smoke-bus', protocol: 'modbus', address,
      slave_id: 1, address_num: addrNum, data_id: null, function_code: 3, data_type: 'u16',
      byte_order: null, register_count: 1, interval: 1, timeout_ms: null, scale: 1, offset: 0,
      formula: null, ct_ratio: null, pt_ratio: null, deadband: 0, on_change: false, unit: null,
      alarm_high: null, alarm_low: null, aggregation: null, modbus_register: null, writable: false,
      write_min: null, write_max: null
    });
    if (cr.status === 200) {
      const cp = await api('POST', `/api/devices/${encodeURIComponent(devId)}/points`, mkPoint(ptId, '回收站点位', 300, '30301'));
      const del = await api('DELETE', `/api/points/${encodeURIComponent(ptId)}`);
      const trash = dataOf(await api('GET', '/api/point-trash')) || [];
      check('删除点位进入回收站（GET /api/point-trash）',
        cp.status === 200 && del.status === 200 && trash.some((e) => e && e.point && e.point.id === ptId),
        `cp=${cp.status} del=${del.status} trash=${trash.length}`);
      const rs = await api('POST', `/api/points/${encodeURIComponent(ptId)}/restore`);
      const cfgRs = dataOf(await api('GET', '/api/config')) || {};
      check('回收站点位可恢复到 config.points',
        rs.status === 200 && (cfgRs.points || []).some((p) => p && p.id === ptId), `status=${rs.status}`);
      /* 再删一次 → 彻底删除回收站中的单条 */
      await api('DELETE', `/api/points/${encodeURIComponent(ptId)}`);
      const purge = await api('DELETE', `/api/point-trash/${encodeURIComponent(ptId)}`);
      const trash2 = dataOf(await api('GET', '/api/point-trash')) || [];
      check('DELETE /api/point-trash/:id 彻底删除单条',
        purge.status === 200 && !trash2.some((e) => e && e.point && e.point.id === ptId), `status=${purge.status}`);

      /* 重新建点，继续验证查找替换 / 地址偏移 / 导出 / 克隆 */
      const cp2 = await api('POST', `/api/devices/${encodeURIComponent(devId)}/points`, mkPoint(ptId, '回收站点位', 300, '30301'));
      check('回收站清空后可重新创建同 ID 点位', cp2.status === 200, `status=${cp2.status}`);
      const search = await api('POST', '/api/point-tools/find-replace/search', { keyword: '回收站点位', scope: 'all' });
      const hits = dataOf(search) || [];
      const hit = hits.find((h) => h && h.id === ptId && h.field === 'name');
      check('POST /api/point-tools/find-replace/search 命中点位名称', search.status === 200 && !!hit, `hits=${hits.length}`);
      if (hit) {
        const rep = await api('POST', '/api/point-tools/find-replace/apply', { ids: [ptId], field: 'name', from: '回收站点位', to: '回收站-已改名' });
        const cfgRep = dataOf(await api('GET', '/api/config')) || {};
        const changed = (cfgRep.points || []).find((p) => p.id === ptId) || {};
        check('POST /api/point-tools/find-replace/apply 替换落盘',
          rep.status === 200 && (dataOf(rep) || {}).updated === 1 && changed.name === '回收站-已改名',
          `status=${rep.status} name=${changed.name}`);
      }
      const offApply = await api('POST', '/api/point-tools/offset/apply', { ids: [ptId], offset: 5 });
      const cfgOff = dataOf(await api('GET', '/api/config')) || {};
      const moved = (cfgOff.points || []).find((p) => p.id === ptId) || {};
      check('POST /api/point-tools/offset/apply 地址偏移落盘',
        offApply.status === 200 && (dataOf(offApply) || {}).updated === 1 && moved.address_num === 305,
        `status=${offApply.status} addrNum=${moved.address_num}`);
      /* 克隆设备：源设备（含 1 个点位）→ 目标设备 */
      const targetId = 'reg.p1.clone.' + Date.now();
      const mkTarget = await api('POST', '/api/devices', {
        id: targetId, name: 'P1 克隆目标设备', template: '空模板_Modbus', bus: 'smoke-bus',
        protocol: 'modbus', address: '2', slave_id: 2, interval: null, byte_order: null
      });
      const cloneDevs = await api('GET', '/api/point-tools/clone/devices');
      const cloneList = dataOf(cloneDevs) || [];
      check('GET /api/point-tools/clone/devices 返回设备名单',
        cloneDevs.status === 200 && Array.isArray(cloneList) && cloneList.some((d) => d && d.id === devId), `count=${cloneList.length}`);
      const cloneApply = await api('POST', '/api/point-tools/clone/apply', {
        source_device_id: devId, target_device_ids: [targetId], name_suffix: '_copy'
      });
      const cloneData = dataOf(cloneApply) || {};
      const cfgClone = dataOf(await api('GET', '/api/config')) || {};
      const clonedPt = (cfgClone.points || []).find((p) => p && p.device_id === targetId);
      check('POST /api/point-tools/clone/apply 克隆点位到目标设备',
        mkTarget.status === 200 && cloneApply.status === 200 && cloneData.total === 1 && !!clonedPt && /_copy$/.test(clonedPt.name || ''),
        `status=${cloneApply.status} total=${cloneData.total} cloned=${clonedPt && clonedPt.name}`);
      await api('DELETE', `/api/devices/${encodeURIComponent(targetId)}`);
      /* 删除点位进回收站 → 清空回收站 */
      await api('DELETE', `/api/points/${encodeURIComponent(ptId)}`);
      const purgeAll = await api('DELETE', '/api/point-trash');
      const trash3 = dataOf(await api('GET', '/api/point-trash')) || [];
      check('DELETE /api/point-trash 清空回收站', purgeAll.status === 200 && trash3.length === 0, `status=${purgeAll.status} left=${trash3.length}`);
    }
    await api('DELETE', `/api/devices/${encodeURIComponent(devId)}`);
  }
  {
    /* 虚拟点位 CRUD + 重算（公式按 {point_id} 引用已有采集点） */
    const vpId = 'reg.vp.' + Date.now();
    const create = await api('POST', '/api/point-tools/virtual', {
      id: vpId, name: '回归虚拟点', device_id: null, formula: '{smoke.reg0} * 2', unit: 'kWh', decimals: 2, enabled: true
    });
    const cd = dataOf(create) || {};
    check('POST /api/point-tools/virtual 创建虚拟点位', create.status === 200 && cd.id === vpId && cd.formula === '{smoke.reg0} * 2', `status=${create.status} id=${cd.id}`);
    const list = await api('GET', '/api/point-tools/virtual');
    const vlist = dataOf(list) || [];
    check('GET /api/point-tools/virtual 包含新虚拟点位', list.status === 200 && vlist.some((v) => v && v.id === vpId), `count=${vlist.length}`);
    const upd = await api('PUT', `/api/point-tools/virtual/${encodeURIComponent(vpId)}`, {
      id: vpId, name: '回归虚拟点-改', device_id: null, formula: '{smoke.reg0} + 1', unit: 'kWh', decimals: 1, enabled: true
    });
    const ud = dataOf(upd) || {};
    check('PUT /api/point-tools/virtual/:id 更新虚拟点位', upd.status === 200 && ud.name === '回归虚拟点-改' && ud.decimals === 1, `status=${upd.status} name=${ud.name}`);
    const del = await api('DELETE', `/api/point-tools/virtual/${encodeURIComponent(vpId)}`);
    const list2 = dataOf(await api('GET', '/api/point-tools/virtual')) || [];
    check('DELETE /api/point-tools/virtual/:id 删除虚拟点位', del.status === 200 && !list2.some((v) => v && v.id === vpId), `status=${del.status}`);
  }

  /* ---------- 5. 配置校验 ---------- */
  {
    const cur = dataOf(await api('GET', '/api/config')) || cfgData;
    const names = (dataOf(await api('GET', '/api/templates')) || []).map((t) => t && t.name);
    const v = await api('POST', '/api/config/validate', { config: cur, templates: names });
    const vd = dataOf(v);
    check('POST /api/config/validate 当前配置校验通过', v.status === 200 && vd && vd.valid !== false, `status=${v.status} valid=${vd && vd.valid}`);
  }

  /* ---------- 6. 点位写入 ---------- */
  {
    const ro = await api('POST', '/api/point-tools/write', { writes: [{ id: 'smoke.reg0', value: 1 }] });
    check('只读点位写入被拒（400 + 业务码）', ro.status >= 400 && ro.json && typeof ro.json.code === 'number', `status=${ro.status} code=${ro.json && ro.json.code} msg=${(ro.json && (ro.json.message || ro.json.error) || '').slice(0, 60)}`);
    const nf = await api('POST', '/api/point-tools/write', { writes: [{ id: 'no.such.point', value: 1 }] });
    check('不存在点位写入返回 404', nf.status === 404, `status=${nf.status} code=${nf.json && nf.json.code}`);
    const rw = await api('POST', '/api/point-tools/write', { writes: [{ id: 'smoke.reg1', value: 7 }], operator: 'regression' });
    const okResp = rw.status === 200 && rw.json && (dataOf(rw) || {}).status === 'ok';
    const devResp = rw.status >= 400 && rw.json && [5101, 5102].includes(rw.json.code);
    check('可写点位写入返回成功或 5101/5102 明确回执', okResp || devResp, `status=${rw.status} code=${rw.json && rw.json.code} msg=${String((rw.json && rw.json.message) || '').slice(0, 70)}`);
  }

  /* ---------- 7. 历史查询 ---------- */
  {
    const now = Date.now();
    const r = await api('GET', `/api/history?point_id=smoke.reg0&start=${now - 24 * 3600 * 1000}&end=${now}&limit=10&downsample=60`);
    const d = dataOf(r) || {};
    check('GET /api/history 返回 items 与 granularity', r.status === 200 && Array.isArray(d.items) && typeof d.granularity === 'string' && d.granularity.startsWith('second:'), `status=${r.status} granularity=${d.granularity} items=${d.items && d.items.length}`);
  }

  /* ---------- 8. 总线暂停 / 恢复 ---------- */
  {
    const p0 = await api('GET', '/api/buses/paused');
    check('GET /api/buses/paused 初始为空', p0.status === 200 && Array.isArray((dataOf(p0) || {}).paused_buses), `paused=${JSON.stringify((dataOf(p0) || {}).paused_buses)}`);
    const pause = await api('POST', '/api/buses/smoke-bus/pause');
    const pd = dataOf(pause) || {};
    check('POST /api/buses/smoke-bus/pause 生效', pause.status === 200 && pd.paused === true && Array.isArray(pd.paused_buses) && pd.paused_buses.includes('smoke-bus'), `status=${pause.status}`);
    const list = await api('GET', '/api/buses/paused');
    check('暂停状态在 /api/buses/paused 可查', ((dataOf(list) || {}).paused_buses || []).includes('smoke-bus'));
    const resume = await api('POST', '/api/buses/smoke-bus/resume');
    check('POST /api/buses/smoke-bus/resume 恢复', resume.status === 200 && (dataOf(resume) || {}).paused === false, `status=${resume.status}`);
    const bad = await api('POST', '/api/buses/no-such-bus/pause');
    check('暂停不存在的总线返回 404', bad.status === 404, `status=${bad.status}`);
  }

  /* ---------- 9. 系统与诊断只读接口 ---------- */
  {
    const ver = await api('GET', '/api/version');
    const vd = dataOf(ver) || {};
    check('GET /api/version 返回 version', ver.status === 200 && typeof vd.version === 'string' && vd.version.length > 0, `version=${vd.version}`);
    const ntp = await api('GET', '/api/ntp/status');
    const nd = dataOf(ntp) || {};
    check('GET /api/ntp/status 返回 clock_trusted', ntp.status === 200 && typeof nd.clock_trusted === 'boolean', `status=${ntp.status}`);
    const diag = await api('GET', '/api/diagnostics/gateway');
    const dg = dataOf(diag) || {};
    check('GET /api/diagnostics/gateway 返回主机指标', diag.status === 200 && Array.isArray(dg.net_interfaces) && 'cpu_usage' in dg && 'mem_usage' in dg, `status=${diag.status}`);
    const stats = await api('GET', '/api/diagnostics/stats?period=day');
    const sd = dataOf(stats) || {};
    check('GET /api/diagnostics/stats 返回汇总', stats.status === 200 && sd.period === 'day' && sd.summary, `status=${stats.status}`);
    const arch = await api('GET', '/api/diagnostics/logs/archives');
    check('GET /api/diagnostics/logs/archives 返回数组', arch.status === 200 && Array.isArray((dataOf(arch) || {}).archives), `status=${arch.status}`);
    const met = await api('GET', '/api/metrics');
    check('GET /api/metrics 返回 Prometheus 文本', met.status === 200 && met.text.length > 0, `bytes=${met.text.length}`);
    let tailText = '';
    for (let i = 0; i < 8 && !tailText; i++) {
      const rt = await api('GET', '/api/diagnostics/logs/download?lines=5');
      if (rt.status === 200 && rt.text.trim()) tailText = rt.text.trim();
      else await sleep(400);
    }
    const firstLine = tailText.split(/\r?\n/)[0] || '';
    let lineObj = null;
    try { lineObj = JSON.parse(firstLine); } catch { /* ignore */ }
    check('GET /api/diagnostics/logs/download 返回真实日志行', tailText.length > 0 && lineObj && typeof lineObj.timestamp === 'string' && lineObj.level, `lines=${tailText.split(/\r?\n/).length}`);
  }

  /* ---------- 11. P1-B/C/D：系统 / 证书 / 看门狗 / 健康 / 审计 / 历史导出 / 诊断 / NTP ---------- */
  {
    const certs = await api('GET', '/api/certificates');
    check('GET /api/certificates 返回数组', certs.status === 200 && Array.isArray(dataOf(certs)), `status=${certs.status} count=${(dataOf(certs) || []).length}`);
    const wdS = await api('GET', '/api/watchdog/services');
    const wdList = dataOf(wdS) || [];
    check('GET /api/watchdog/services 返回服务列表', wdS.status === 200 && Array.isArray(wdList) && wdList.length >= 1 && typeof wdList[0].name === 'string', `status=${wdS.status} count=${wdList.length}`);
    const wdE = await api('GET', '/api/watchdog/events');
    check('GET /api/watchdog/events 返回事件数组', wdE.status === 200 && Array.isArray(dataOf(wdE)), `status=${wdE.status}`);
    const hr = await api('GET', '/api/health/report');
    const hrd = dataOf(hr) || {};
    check('GET /api/health/report 返回状态 / 组件 / 汇总 / 问题清单',
      hr.status === 200 && typeof hrd.status === 'string' && hrd.components && hrd.summary && Array.isArray(hrd.problems),
      `status=${hr.status} health=${hrd.status} problems=${(hrd.problems || []).length}`);
    const dh = await api('GET', '/api/health/disk/history');
    const dhd = dataOf(dh) || {};
    check('GET /api/health/disk/history 返回 samples 数组', dh.status === 200 && Array.isArray(dhd.samples), `count=${dhd.count}`);
    const bl = await api('GET', '/api/diagnostics/bus-load');
    const bld = dataOf(bl) || [];
    check('GET /api/diagnostics/bus-load 返回总线负载数组', bl.status === 200 && Array.isArray(bld), `count=${bld.length}`);
    const audit = await api('GET', '/api/audit/logs?limit=5');
    const auditD = audit.json || {};
    const auditLogs = auditD.logs || (auditD.data && auditD.data.logs) || [];
    check('GET /api/audit/logs 返回审计日志数组', audit.status === 200 && Array.isArray(auditLogs), `status=${audit.status} count=${auditLogs.length}`);
    const auditF = await api('GET', '/api/audit/logs?action=config&limit=10');
    const auditFD = auditF.json || {};
    const auditFLogs = auditFD.logs || (auditFD.data && auditFD.data.logs) || [];
    check('GET /api/audit/logs 支持 action 过滤',
      auditF.status === 200 && Array.isArray(auditFLogs) && auditFLogs.every((r) => String(r.action || '').toLowerCase().includes('config')),
      `status=${auditF.status} count=${auditFLogs.length}`);
    const auditBad = await api('GET', '/api/audit/logs?limit=999999');
    check('GET /api/audit/logs limit 超上限被钳制而非报错', auditBad.status === 200, `status=${auditBad.status}`);

    /* 历史导出 CSV：带 Bearer，返回 X-History-* 头 */
    const now = Date.now();
    const hex = await api('GET', `/api/history/export?point_id=smoke.reg0&start=${now - 24 * 3600 * 1000}&end=${now}&limit=100`);
    const xTotal = hex.headers.get('x-history-total');
    const xRet = hex.headers.get('x-history-returned');
    const xTrunc = hex.headers.get('x-history-truncated');
    check('GET /api/history/export 返回 CSV 与 X-History-* 响应头',
      hex.status === 200 && /text\/csv/i.test(hex.headers.get('content-type') || '') &&
      xTotal !== null && xRet !== null && xTrunc !== null && /时间|时间戳|timestamp/i.test(hex.text),
      `status=${hex.status} ct=${hex.headers.get('content-type')} total=${xTotal} returned=${xRet} truncated=${xTrunc}`);

    /* NTP 配置编辑（P1-B 走 /api/config 安全子集：修改 ntp.server / ntp.sync_interval） */
    const cfgNow = dataOf(await api('GET', '/api/config')) || {};
    const names = (dataOf(await api('GET', '/api/templates')) || []).map((t) => t && t.name);
    const next = JSON.parse(JSON.stringify(cfgNow));
    next.ntp = Object.assign({}, next.ntp || {}, { server: '127.0.0.1', sync_interval: 120 });
    const vr = await api('POST', '/api/config/validate', { config: next, templates: names });
    const saveNtp = await api('POST', '/api/config', next);
    const cfgAfterNtp = dataOf(await api('GET', '/api/config')) || {};
    check('NTP 安全子集 validate → POST /api/config 落盘',
      vr.status === 200 && dataOf(vr) && dataOf(vr).valid !== false && saveNtp.status === 200 &&
      cfgAfterNtp.ntp && cfgAfterNtp.ntp.server === '127.0.0.1' && cfgAfterNtp.ntp.sync_interval === 120,
      `validate=${vr.status} save=${saveNtp.status} ntp=${JSON.stringify(cfgAfterNtp.ntp && { server: cfgAfterNtp.ntp.server, sync_interval: cfgAfterNtp.ntp.sync_interval })}`);
    /* 还原原始 NTP 配置，避免影响后续用例 */
    const orig = JSON.parse(JSON.stringify(cfgNow));
    await api('POST', '/api/config', orig);
  }

  /* ---------- 10. WebSocket 鉴权握手 ---------- */
  if (typeof WebSocket === 'function' && token) {
    const wsBase = baseUrl.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
    const rt = await wsProbe(`${wsBase}/api/realtime`, ['bearer.' + token], 5000, false);
    check('WS /api/realtime 使用 bearer.<token> 子协议握手成功', rt.open, rt.error || 'open');
    const lg = await wsProbe(`${wsBase}/api/diagnostics/logs`, ['bearer.' + token], 8000, true);
    let lgOk = false;
    try { const obj = JSON.parse(lg.message || ''); lgOk = !!(obj && obj.timestamp && obj.level); } catch { lgOk = false; }
    check('WS /api/diagnostics/logs 握手并收到日志行', lg.open && lgOk, lg.error || (lg.message || '').slice(0, 80));
    const badWs = await wsProbe(`${wsBase}/api/realtime`, ['bearer.invalid-token'], 3000, false);
    check('WS 坏 token 被拒绝', !badWs.open, badWs.error || 'unexpected open');

    /* Cookie 会话 WS：必须同源 Origin（防 CSWSH）；无 Origin/跨站一律 403 */
    if (sessionCookie) {
      const origin = new URL(baseUrl).origin;
      const noOrigin = await wsRawHandshake(baseUrl, '/api/realtime', { Cookie: sessionCookie });
      check('Cookie 认证 WS 缺少 Origin 被拒绝（403）', noOrigin.status === 403, `status=${noOrigin.status} ${noOrigin.error || ''}`);
      const badOrigin = await wsRawHandshake(baseUrl, '/api/realtime', { Cookie: sessionCookie, Origin: 'http://evil.example' });
      check('Cookie 认证 WS 跨站 Origin 被拒绝（403）', badOrigin.status === 403, `status=${badOrigin.status} ${badOrigin.error || ''}`);
      const okOrigin = await wsRawHandshake(baseUrl, '/api/realtime', { Cookie: sessionCookie, Origin: origin });
      check('Cookie 认证 WS 同源 Origin 握手成功（101）', okOrigin.status === 101, `status=${okOrigin.status} ${okOrigin.error || ''}`);
      const lgOrigin = await wsRawHandshake(baseUrl, '/api/diagnostics/logs', { Cookie: sessionCookie, Origin: origin });
      check('Cookie 认证日志 WS 同源 Origin 握手成功（101）', lgOrigin.status === 101, `status=${lgOrigin.status} ${lgOrigin.error || ''}`);

      /* 一次性 ws-ticket（浏览器默认路径）：签发 → 握手成功 → 重放拒绝 → 坏票不回退 Cookie */
      if (sessionCsrf) {
        const tk = await api('POST', '/api/auth/ws-ticket', undefined, { token: '', cookie: sessionCookie, csrf: sessionCsrf });
        const ticket = tk.json && tk.json.data && tk.json.data.ticket;
        check('POST /api/auth/ws-ticket 签发 60 秒一次性 ticket',
          tk.status === 200 && typeof ticket === 'string' && ticket.length >= 16 && tk.json.data.expires_in_secs === 60,
          `status=${tk.status} body=${tk.text.slice(0, 80)}`);
        if (ticket) {
          const tkWs = await wsProbe(`${wsBase}/api/realtime`, ['gw-ticket.' + ticket], 4000, false);
          check('WS gw-ticket.<ticket> 子协议握手成功', tkWs.open, tkWs.error || 'open');
          const tkReuse = await wsProbe(`${wsBase}/api/realtime`, ['gw-ticket.' + ticket], 3000, false);
          check('已核销 ws-ticket 重放被拒绝', !tkReuse.open, tkReuse.error || 'unexpected open');
        }
        const tkBad = await wsProbe(`${wsBase}/api/realtime`, ['gw-ticket.invalid-ticket'], 3000, false);
        check('无效 ws-ticket 被拒绝', !tkBad.open, tkBad.error || 'unexpected open');
        const tkDown = await wsRawHandshake(baseUrl, '/api/realtime', {
          Cookie: sessionCookie, Origin: origin, 'Sec-WebSocket-Protocol': 'gw-ticket.bad-ticket'
        });
        check('ws-ticket 核销失败不回退 Cookie（401）', tkDown.status === 401, `status=${tkDown.status} ${tkDown.error || ''}`);
        const tkCross = await api('POST', '/api/auth/ws-ticket', undefined, { token: '', cookie: sessionCookie, csrf: sessionCsrf });
        const ticket2 = tkCross.json && tkCross.json.data && tkCross.json.data.ticket;
        if (ticket2) {
          const tkCrossWs = await wsRawHandshake(baseUrl, '/api/realtime', {
            Origin: 'http://evil.example', 'Sec-WebSocket-Protocol': 'gw-ticket.' + ticket2
          });
          check('ws-ticket 跨站 Origin 被拒绝（403）', tkCrossWs.status === 403, `status=${tkCrossWs.status} ${tkCrossWs.error || ''}`);
        }
      }
    } else {
      log('无会话 Cookie（--base-url 仅传固定 token），跳过 Cookie WS Origin 断言');
    }
  } else {
    log('当前 Node 运行时无全局 WebSocket，跳过 WS 握手断言');
  }

  /* ---------- 13. P2：阈值告警 / 北向单目标 / 上行模板 / 协议工具 ---------- */
  {
    const cfg0 = dataOf(await api('GET', '/api/config')) || {};
    const p0 = (cfg0.points || []).find((p) => p && p.id === 'smoke.reg0');
    if (p0) {
      const base = {
        id: p0.id, device_id: p0.device_id ?? null, name: p0.name ?? null, bus: p0.bus || 'smoke-bus',
        protocol: p0.protocol || 'modbus', address: p0.address || '30001', slave_id: p0.slave_id ?? null,
        address_num: p0.address_num ?? null, data_id: p0.data_id ?? null, function_code: p0.function_code ?? null,
        data_type: p0.data_type ?? null, byte_order: p0.byte_order ?? null, register_count: p0.register_count ?? null,
        interval: p0.interval ?? 1, timeout_ms: p0.timeout_ms ?? null, scale: p0.scale ?? 1, offset: p0.offset ?? 0,
        formula: p0.formula ?? null, ct_ratio: p0.ct_ratio ?? null, pt_ratio: p0.pt_ratio ?? null,
        deadband: p0.deadband ?? 0, on_change: p0.on_change ?? false, unit: p0.unit ?? null,
        alarm_high: 50, alarm_low: -10, aggregation: p0.aggregation ?? null, modbus_register: p0.modbus_register ?? null,
        writable: p0.writable ?? false, write_min: p0.write_min ?? null, write_max: p0.write_max ?? null,
        description: p0.description ?? null, enabled: p0.enabled !== false
      };
      const up = await api('PUT', '/api/points/smoke.reg0', base);
      const cfgNow = dataOf(await api('GET', '/api/config')) || {};
      const got = (cfgNow.points || []).find((p) => p && p.id === 'smoke.reg0') || {};
      check('P2-A 点位 alarm_high / alarm_low 经 PUT 落库',
        up.status === 200 && got.alarm_high === 50 && got.alarm_low === -10,
        `status=${up.status} high=${got.alarm_high} low=${got.alarm_low}`);
      const cleared = await api('PUT', '/api/points/smoke.reg0', Object.assign({}, base, { alarm_high: null, alarm_low: null }));
      const cfgBack = dataOf(await api('GET', '/api/config')) || {};
      const got2 = (cfgBack.points || []).find((p) => p && p.id === 'smoke.reg0') || {};
      check('P2-A 点位阈值可清空', cleared.status === 200 && (got2.alarm_high === null || got2.alarm_high === undefined) && (got2.alarm_low === null || got2.alarm_low === undefined),
        `status=${cleared.status} high=${got2.alarm_high} low=${got2.alarm_low}`);
    } else {
      check('P2-A 找到 smoke.reg0 点位配置', false, 'not found');
    }
  }
  {
    const ns = await api('GET', '/api/north/status');
    const nsd = dataOf(ns) || {};
    check('P2-B GET /api/north/status 返回通道与汇总',
      ns.status === 200 && Array.isArray(nsd.channels) && nsd.channels.some((c) => c && c.name === 'mqtt') && nsd.aggregated && typeof nsd.healthy === 'boolean',
      `status=${ns.status} channels=${(nsd.channels || []).length} healthy=${nsd.healthy}`);
    const ct = await api('POST', '/api/north/connectivity-test', { host: '127.0.0.1', port: 1, timeout_ms: 500 });
    const ctd = dataOf(ct) || {};
    check('P2-B POST /api/north/connectivity-test 返回探测结果结构',
      ct.status === 200 && typeof ctd.ok === 'boolean' && Array.isArray(ctd.resolved_addresses) && typeof ctd.latency_ms === 'number',
      `status=${ct.status} ok=${ctd.ok} latency=${ctd.latency_ms}`);
  }
  {
    const protos = await api('GET', '/api/protocols');
    const pd = dataOf(protos) || [];
    check('P2-C GET /api/protocols 返回协议能力清单',
      protos.status === 200 && Array.isArray(pd) && pd.length > 0 && typeof pd[0].name === 'string',
      `status=${protos.status} count=${pd.length}`);
    const pf = await api('GET', '/api/point-fields');
    const pfd = dataOf(pf) || {};
    check('P2-C GET /api/point-fields 返回字段字典',
      pf.status === 200 && Array.isArray(pfd.data_types) && Array.isArray(pfd.byte_orders) && Array.isArray(pfd.units),
      `status=${pf.status} types=${(pfd.data_types || []).length}`);
    const presets = await api('GET', '/api/protocol-tools/packet-editor/presets');
    const pre = dataOf(presets) || [];
    check('P2-C GET /api/protocol-tools/packet-editor/presets 返回预置帧',
      presets.status === 200 && Array.isArray(pre) && pre.length > 0 && typeof pre[0].hex === 'string',
      `status=${presets.status} count=${pre.length}`);
    const pk = await api('GET', '/api/protocol-tools/packet-capture/packets?limit=5');
    check('P2-C GET packet-capture/packets 返回帧数组', pk.status === 200 && Array.isArray(dataOf(pk)), `status=${pk.status}`);
    /* 暂停总线后真实下发（目标设备不存在 → 结构化超时/离线回执，不崩溃） */
    await api('POST', '/api/buses/smoke-bus/pause');
    const send = await api('POST', '/api/protocol-tools/packet-editor/send', { hex: '01 03 00 00 00 02', bus: 'smoke-bus', timeout_ms: 300 });
    const sendOk = send.status === 200 && send.json && ((send.json.code === 0 && dataOf(send) && dataOf(send).request_hex) || (typeof send.json.code === 'number' && send.json.code !== 0));
    check('P2-C POST packet-editor/send 返回结构化回执（真实下发/明确失败）', sendOk,
      `status=${send.status} code=${send.json && send.json.code} err=${send.json && (send.json.error || send.json.message || '')}`.slice(0, 160));
    await api('POST', '/api/buses/smoke-bus/resume');
    const badScan = await api('POST', '/api/protocol-tools/slave-scan', { range_start: 1, range_end: 2 });
    check('P2-C 从站扫描缺 bus 返回明确错误', badScan.status >= 400 && badScan.json && typeof badScan.json.code === 'number', `status=${badScan.status} code=${badScan.json && badScan.json.code}`);
    const iecBad = await api('POST', '/api/protocol-tools/iec104/ioa-read', { bus: 'smoke-bus', ioas: [] });
    check('P2-C IEC104 IOA 读取空列表被拒绝', iecBad.status >= 400 || (iecBad.json && iecBad.json.code !== 0 && iecBad.json.code !== undefined), `status=${iecBad.status} code=${iecBad.json && iecBad.json.code}`);
    /* 从站模拟器：启动（系统分配端口）→ 改寄存器 → 停止 */
    const st0 = await api('GET', '/api/protocol-tools/simulator/status');
    const simStart = await api('POST', '/api/protocol-tools/simulator/start', { slave_id: 1, port: 0, listen_host: '127.0.0.1' });
    const st1 = dataOf(await api('GET', '/api/protocol-tools/simulator/status')) || {};
    const simUpd = await api('PUT', '/api/protocol-tools/simulator/registers/0', { value: 123 });
    const regs = dataOf(await api('GET', '/api/protocol-tools/simulator/registers')) || [];
    const r0 = regs.find((r) => r && r.addr === 0);
    const simStop = await api('POST', '/api/protocol-tools/simulator/stop');
    const st2 = dataOf(await api('GET', '/api/protocol-tools/simulator/status')) || {};
    check('P2-C 从站模拟器 启动/改寄存器/停止',
      st0.status === 200 && simStart.status === 200 && st1.running === true && st1.port > 0 &&
      simUpd.status === 200 && r0 && r0.value === 123 && simStop.status === 200 && st2.running === false,
      `start=${simStart.status} port=${st1.port} value=${r0 && r0.value} stop=${simStop.status}`);
  }

  /* ---------- 13c. P3 治理页面接口（质量规则 / 访问控制） ---------- */
  {
    const qlist = await api('GET', '/api/quality/rules');
    check('GET /api/quality/rules 返回数组', qlist.status === 200 && Array.isArray(dataOf(qlist)), `status=${qlist.status}`);
    const qname = '回归质量规则-' + Date.now();
    const qc = await api('POST', '/api/quality/rules', { name: qname, condition: 'range', min: 0, max: 100, resultQuality: 'bad', enabled: true });
    const qid = (dataOf(qc) || {}).id || '';
    const qup = qid ? await api('PUT', '/api/quality/rules/' + encodeURIComponent(qid), { enabled: false }) : { status: 0 };
    const qdel = qid ? await api('DELETE', '/api/quality/rules/' + encodeURIComponent(qid)) : { status: 0 };
    check('质量规则 创建/停用/删除 闭环',
      qc.status === 200 && !!qid && qup.status === 200 && (qdel.status === 200 || qdel.status === 204),
      `create=${qc.status} id=${qid} update=${qup.status} delete=${qdel.status}`);

    const rlist = await api('GET', '/api/access/rate-rules');
    check('GET /api/access/rate-rules 返回数组', rlist.status === 200 && Array.isArray(dataOf(rlist)), `status=${rlist.status}`);
    const rc = await api('POST', '/api/access/rate-rules', { name: '回归限流规则', path: '/api/history', method: 'GET', limitPerMinute: 60, limitPerHour: 1000, burst: 0, enabled: true });
    const rid = (dataOf(rc) || {}).id || '';
    const rup = rid ? await api('PUT', '/api/access/rate-rules/' + encodeURIComponent(rid), { name: '回归限流规则改', path: '/api/history', method: 'GET', limitPerMinute: 30, limitPerHour: 1000, burst: 5, enabled: true }) : { status: 0 };
    const rdel = rid ? await api('DELETE', '/api/access/rate-rules/' + encodeURIComponent(rid)) : { status: 0 };
    check('限流规则 创建/更新/删除 闭环',
      rc.status === 200 && !!rid && rup.status === 200 && rdel.status === 200,
      `create=${rc.status} id=${rid} update=${rup.status} delete=${rdel.status}`);
    const rstats = await api('GET', '/api/access/rate-stats');
    const rstatsData = dataOf(rstats) || {};
    check('GET /api/access/rate-stats 返回统计结构',
      rstats.status === 200 && typeof rstatsData.totalRequests === 'number' && typeof rstatsData.limitedRequests === 'number' && typeof rstatsData.avgLatencyMs === 'number',
      `status=${rstats.status} total=${rstatsData.totalRequests}`);
    const rlogs = await api('GET', '/api/access/rate-logs?limit=20');
    check('GET /api/access/rate-logs 返回访问日志数组', rlogs.status === 200 && Array.isArray(dataOf(rlogs)), `status=${rlogs.status}`);
  }

  /* ---------- 13d. 功能页补齐接口（概览趋势 / 历史多点 / 安全配置 / 报警规则 / 北向目标） ---------- */
  {
    const trend = await api('GET', '/api/diagnostics/trend?hours=1');
    const trendData = dataOf(trend) || {};
    check('GET /api/diagnostics/trend 返回时间桶',
      trend.status === 200 && Array.isArray(trendData.buckets) && trendData.buckets.length > 0 && typeof trendData.bucket_secs === 'number',
      `status=${trend.status} buckets=${(trendData.buckets || []).length}`);

    const cfgSnap = dataOf(await api('GET', '/api/config')) || {};
    const ptId = ((cfgSnap.points || [])[0] || {}).id || 'smoke.reg0';
    const multi = await api('GET', '/api/history/multi?point_ids=' + encodeURIComponent(ptId));
    const multiData = dataOf(multi) || {};
    check('GET /api/history/multi 返回多点序列',
      multi.status === 200 && Array.isArray(multiData.series) && multiData.series.length === 1 && multiData.series[0].point_id === ptId,
      `status=${multi.status} series=${(multiData.series || []).length}`);

    const set1 = await api('POST', '/api/system/settings', { log_level: 'debug' });
    const set1Data = dataOf(set1) || {};
    check('POST /api/system/settings 安全子集写入',
      set1.status === 200 && Array.isArray(set1Data.updated) && set1Data.updated.includes('log_level'),
      `status=${set1.status} updated=${JSON.stringify(set1Data.updated || [])}`);
    await api('POST', '/api/system/settings', { log_level: 'info' });

    const rule = { id: 'ar_reg', name: '回归报警规则', level: 'warn', dev: 'dev', pt: 'p', cond: 'gt', hi: '50', lo: '', hold: '0', action: 'log', en: '1' };
    const arPut = await api('PUT', '/api/alarm-rules', { rules: [rule] });
    const arCfg = dataOf(await api('GET', '/api/config')) || {};
    const arList = Array.isArray(arCfg.alarm_rules) ? arCfg.alarm_rules : [];
    check('报警规则 PUT 持久化（经 /api/config 回读）',
      arPut.status === 200 && arList.length === 1 && arList[0].id === 'ar_reg',
      `put=${arPut.status} count=${arList.length}`);
    await api('PUT', '/api/alarm-rules', { rules: [] });
    const ev = await api('GET', '/api/alarm-events?limit=5');
    const evData = dataOf(ev) || {};
    check('GET /api/alarm-events 返回活动与事件结构',
      ev.status === 200 && Array.isArray(evData.active) && Array.isArray(evData.events),
      `status=${ev.status}`);
    const act = await api('GET', '/api/alarm-events/active?limit=10');
    const actData = dataOf(act) || {};
    check('GET /api/alarm-events/active 返回当前告警结构',
      act.status === 200 && typeof actData.total === 'number' && Array.isArray(actData.items)
        && actData.by_level && typeof actData.by_level.error === 'number',
      `status=${act.status} total=${actData.total}`);

    const tgt = { name: '回归草稿目标', proto: 'MQTT', host: '', port: '1883', on: false, opts: { MQTT: { topic: '', pass: 'secret' } }, send: {}, rules: [] };
    const ntPut = await api('PUT', '/api/north/targets', { targets: [tgt] });
    const ntData = dataOf(ntPut) || {};
    check('北向目标 PUT 持久化（凭据脱敏）',
      ntPut.status === 200 && Array.isArray(ntData.targets) && ntData.targets.length === 1 && ntData.targets[0].opts.MQTT.pass === '********' && ntData.effective && ntData.effective.mqtt_target === null,
      `status=${ntPut.status} effective=${JSON.stringify(ntData.effective || {})}`);
    const npPut = await api('PUT', '/api/north/presets', { presets: [{ id: 'fp-reg', name: '回归预设', proto: 'MQTT', host: '', port: '1883', builtin: false, note: '', opts: {}, send: {} }] });
    const npData = dataOf(npPut) || {};
    check('北向预设 PUT 持久化',
      npPut.status === 200 && Array.isArray(npData.presets) && npData.presets.length === 1,
      `status=${npPut.status} count=${(npData.presets || []).length}`);
    // 「GET 脱敏配置原样送 validate」：启用中的 Webhook header/token 是占位串，必须按当前配置还原后再校验
    const whTgt = {
      name: '回归Webhook目标', proto: 'Webhook', host: '127.0.0.1', port: '9', on: true,
      opts: { Webhook: { path: '/hook', method: 'POST', ct: 'application/json', auth: 'Basic', token: 'u:p', header: 'X-Src: gw', tls: 'HTTP（不加密）', okCode: '2xx', okRetry: '重试' } },
      send: { timeout: '1000', retry: '0' }, rules: []
    };
    const whPut = await api('PUT', '/api/north/targets', { targets: [whTgt] });
    const cfgRedacted = dataOf(await api('GET', '/api/config')) || {};
    const redTgt = (cfgRedacted.north_targets || [])[0] || {};
    const redWebhook = (redTgt.opts && redTgt.opts.Webhook) || {};
    const cfgValidate = await api('POST', '/api/config/validate', { config: cfgRedacted });
    const cfgValidateData = dataOf(cfgValidate) || {};
    check('POST /api/config/validate 接受 GET 脱敏配置（先还原 Webhook header/token 占位）',
      whPut.status === 200 && redWebhook.header === '********' && redWebhook.token === '********'
        && cfgValidate.status === 200 && cfgValidateData.valid === true,
      `put=${whPut.status} header=${redWebhook.header} token=${redWebhook.token} validate=${cfgValidate.status} valid=${cfgValidateData.valid} issues=${JSON.stringify((cfgValidateData.issues || []).slice(0, 2).map((i) => i.code + ':' + i.message))}`);
    // 清理回归写入，恢复隔离配置快照
    await api('POST', '/api/config', cfgSnap);
  }

  /* ---------- 13b. P3 删除端点回归（A 组 + Tier 1 + Tier 2，确认已下线） ---------- */
  {
    const removed = [
      ['POST', '/api/diagnostics/exec', {}],
      ['GET', '/api/sim_consumer/status', undefined],
      ['POST', '/api/point-tools/batch', []],
      ['GET', '/api/point-tools/address-index', undefined],
      ['GET', '/api/devices/points?ids=smoke.reg0', undefined],
      ['POST', '/api/config/diff', {}],
      ['POST', '/api/diagnostics/bus-load/refresh', undefined],
      ['GET', '/api/diagnostics/modbus-errors/issues', undefined],
      ['GET', '/api/cellular/status', undefined],
      ['GET', '/api/passthrough/sessions', undefined],
      ['GET', '/api/diagnostics/bus-load/smoke-bus', undefined],
      ['GET', '/api/diagnostics/modbus-errors', undefined],
      ['GET', '/api/devices/control/writable', undefined],
      ['GET', '/api/devices/control/commands', undefined],
      ['GET', '/api/devices/point-quality', undefined],
      ['GET', '/api/devices/point-quality/stats', undefined],
      ['GET', '/api/devices/shadows', undefined],
      ['GET', '/api/devices/topology', undefined],
      ['GET', '/api/devices/backoff', undefined],
      ['GET', '/api/diagnostics/schedule-optimize', undefined],
      ['GET', '/api/diagnostics/schedule-timeline', undefined],
      ['GET', '/api/point-tools/export', undefined],
      ['GET', '/api/point-tools/template-expanded?device_id=smoke-bus', undefined],
      /* Tier 2: 设备分组 / 资产 / 健康 / 计划任务 / 单点诊断 */
      ['GET', '/api/device-groups', undefined],
      ['POST', '/api/device-groups', {}],
      ['PUT', '/api/device-groups/x', {}],
      ['DELETE', '/api/device-groups/x', undefined],
      ['POST', '/api/device-groups/x/devices', {}],
      ['DELETE', '/api/device-groups/x/devices/y', undefined],
      ['GET', '/api/devices/assets', undefined],
      ['GET', '/api/devices/x/asset', undefined],
      ['PUT', '/api/devices/x/asset', {}],
      ['GET', '/api/devices/health', undefined],
      ['GET', '/api/access/scheduled-tasks', undefined],
      ['POST', '/api/access/scheduled-tasks', {}],
      ['PUT', '/api/access/scheduled-tasks/x', {}],
      ['DELETE', '/api/access/scheduled-tasks/x', undefined],
      ['POST', '/api/access/scheduled-tasks/x/run', undefined],
      ['POST', '/api/diagnostics/task-diag/smoke.reg0', {}],
      /* License 功能整体删除 */
      ['GET', '/api/license', undefined],
      ['POST', '/api/license/import', {}],
      /* 本轮精简：无前端入口的只读/冗余端点 */
      ['GET', '/api/alarm-rules', undefined],
      ['GET', '/api/devices', undefined],
      ['GET', '/api/north/targets', undefined],
      ['GET', '/api/north/presets', undefined],
      ['GET', '/api/point-tools/offset', undefined],
      ['GET', '/api/protocol-tools/register-scan', undefined],
      ['DELETE', '/api/protocol-tools/register-scan/scan_ghost', undefined],
      ['POST', '/api/point-tools/virtual/vp_missing/recalc', undefined]
    ];
    let okN = 0;
    const bad = [];
    for (const [method, p, body] of removed) {
      const r = await api(method, p, body);
      /* GET 删除后由 SPA 兜底返回 404；POST 删除后落到只接受 GET/HEAD 的静态兜底返回 405，均表示端点不存在 */
      if (r.status === 404 || r.status === 405) okN++; else bad.push(method + ' ' + p + ' -> ' + r.status);
    }
    check('P3 已删除端点全部返回 404/405', okN === removed.length, bad.length ? bad.join('; ') : okN + '/' + removed.length + ' 已下线');
  }

  /* ---------- 12. P1-B：修改密码与会话凭证轮换（置于最后，改回原密码） ---------- */
  if (runLoginTests && token) {
    const oldTok = token;
    const pw1 = await api('POST', '/api/auth/password', { old_password: 'admin', new_password: 'admin123' });
    const pw1d = dataOf(pw1) || {};
    const newTok = pw1d.token;
    check('POST /api/auth/password 修改密码并返回轮换后的新 token',
      pw1.status === 200 && typeof newTok === 'string' && newTok.length > 8 && newTok !== oldTok,
      `status=${pw1.status} rotated=${!!newTok && newTok !== oldTok}`);
    const stale = await api('GET', '/api/auth/whoami', undefined, { token: oldTok });
    check('改密后旧 token 立即失效（401）', stale.status === 401, `status=${stale.status}`);
    token = newTok || token;
    const whoNew = await api('GET', '/api/auth/whoami');
    check('改密返回的新 token 可正常鉴权', whoNew.status === 200 && dataOf(whoNew) && dataOf(whoNew).username === 'admin', `status=${whoNew.status}`);
    /* 再改一次验证连续轮换（默认密码 admin 仅 5 位，低于后端 6 位下限，不能改回） */
    const pwBack = await api('POST', '/api/auth/password', { old_password: 'admin123', new_password: 'admin456' });
    const pwBackD = dataOf(pwBack) || {};
    token = pwBackD.token || token;
    check('再次改密并轮换 token 成功', pwBack.status === 200 && typeof pwBackD.token === 'string' && pwBackD.token !== newTok, `status=${pwBack.status}`);
    const pwOld = await api('POST', '/api/auth/password', { old_password: 'admin123', new_password: 'admin456' });
    check('旧密码再改密被拒绝（校验当前密码）', pwOld.status >= 400, `status=${pwOld.status}`);
  }

  return { anonAllowed };
}

async function main() {
  let server = null;
  try {
    if (BASE_URL_ARG) {
      log(`复用已有实例 ${BASE_URL_ARG}`);
      await waitForLive(BASE_URL_ARG, null, '');
      await runTests(BASE_URL_ARG, TOKEN_ARG || '', false);
    } else {
      server = await spawnGateway();
      log(`使用配置 api_token 作为脚本凭据（长度 ${server.apiToken.length}）`);
      await runTests(server.baseUrl, server.apiToken, true);
    }
  } catch (err) {
    failures++;
    console.error(`\n[regression] 异常：${err && err.stack ? err.stack : err}`);
  } finally {
    if (server) {
      await stopProc(server.proc);
      if (!KEEP_TEMP) {
        try { fs.rmSync(server.workDir, { recursive: true, force: true }); } catch { /* ignore */ }
      } else {
        log(`保留临时目录：${server.workDir}`);
      }
    }
  }
  console.log(`\n[regression] 结果：${passed} 通过，${failures} 失败`);
  process.exit(failures ? 1 : 0);
}

main();
