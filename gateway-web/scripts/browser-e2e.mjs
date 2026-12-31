/**
 * 浏览器级 e2e（零 npm 依赖）：用本机 Chromium + CDP 加载真实前端桥接模块，
 * 覆盖静态检查无法证明的交互时序：
 *   1. 调试读限流：同总线合并/排队、最小间隔 1s、跨总线并行；
 *   2. 冻结恢复：旧实时缓存不覆盖手动读取结果，正常缓存恢复生效，冻结期不启动轮询；
 *   3. 采集控制：在途互斥、部分失败提示、本地暂停集合准确同步。
 *
 * 用法：node gateway-web/scripts/browser-e2e.mjs
 * 可用 CHROME_PATH 指定浏览器；默认搜索 Playwright 缓存与系统 Chrome/Edge。
 */
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(HERE, '..');
const REPO_ROOT = path.resolve(WEB_ROOT, '..');
/* 本地 config.json 不入库：CI 新检出没有它时退回出厂配置，再在临时目录补足两条测试点位。 */
const LOCAL_CONFIG_TEMPLATE = path.join(REPO_ROOT, 'config.json');
const FACTORY_CONFIG_TEMPLATE = path.join(REPO_ROOT, 'gateway-core', 'deploy', 'config.factory.json');
const CONFIG_TEMPLATE = process.env.GATEWAY_E2E_CONFIG_TEMPLATE
  || (fs.existsSync(LOCAL_CONFIG_TEMPLATE) ? LOCAL_CONFIG_TEMPLATE : FACTORY_CONFIG_TEMPLATE);
const TEMPLATE_BUILTIN_SRC = path.join(REPO_ROOT, 'templates', 'builtin');
const PATH_ENV_VARS = [
  'GATEWAY_CONFIG_PATH', 'GATEWAY_DB_PATH', 'GATEWAY_OUTBOX_DB', 'GATEWAY_VERSION_DB',
  'GATEWAY_LICENSE_CLOCK_DB', 'GATEWAY_WATCHDOG_STATE', 'GATEWAY_DIAG_LOG', 'GATEWAY_LOG_DIR',
  'GATEWAY_AUDIT_LOG', 'GATEWAY_CERT_DIR', 'GATEWAY_OTA_STAGING', 'GATEWAY_TEMPLATE_BUILTIN',
  'GATEWAY_TEMPLATE_CUSTOM', 'GATEWAY_WEB_DIR',
];

function findGatewayd() {
  const candidates = [];
  if (process.env.GATEWAYD_BIN) candidates.push(process.env.GATEWAYD_BIN);
  const exe = process.platform === 'win32' ? 'gatewayd.exe' : 'gatewayd';
  candidates.push(path.join(REPO_ROOT, 'target', 'debug', exe));
  candidates.push(path.join(REPO_ROOT, 'target', 'release', exe));
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return '';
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
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
  }
}

async function spawnRealGateway(binary) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-browser-real-'));
  const configPath = path.join(workDir, 'config.json');
  const outLog = path.join(workDir, 'gatewayd.out.log');
  const errLog = path.join(workDir, 'gatewayd.err.log');
  const port = await freePort();
  const cfg = JSON.parse(fs.readFileSync(CONFIG_TEMPLATE, 'utf8'));
  /* 与 regression.mjs 同口径：夹具两条点位 address 重复，启动前修正为合法地址 */
  cfg.points = cfg.points.slice(0, 2);
  if (cfg.points.length < 2) {
    const base = cfg.points[0];
    if (!base) throw new Error('e2e 配置模板缺少示例点位：' + CONFIG_TEMPLATE);
    cfg.points.push({ ...base, id: base.id + '_2', name: (base.name || base.id) + '2', address_num: (base.address_num || 0) + 1 });
  }
  cfg.points[0].device_id = null;
  cfg.points[1].device_id = null;
  cfg.points[0].address = '30001';
  cfg.points[0].writable = false;
  cfg.points[1].address = '40002';
  cfg.points[1].function_code = 6;
  cfg.points[1].writable = true;
  cfg.web.listen_addr = `127.0.0.1:${port}`;
  cfg.web.allow_anon_read = false;
  cfg.web.api_token = 'browser-e2e-' + crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  const builtinDir = path.join(workDir, 'templates', 'builtin');
  const customDir = path.join(workDir, 'templates', 'custom');
  copyDir(TEMPLATE_BUILTIN_SRC, builtinDir);
  fs.mkdirSync(customDir, { recursive: true });
  const env = { ...process.env };
  for (const name of PATH_ENV_VARS) delete env[name];
  env.GATEWAY_CONFIG_PATH = configPath;
  env.GATEWAY_DB_PATH = path.join(workDir, 'data_queue.db');
  env.GATEWAY_OUTBOX_DB = path.join(workDir, 'outbox.db');
  env.GATEWAY_VERSION_DB = path.join(workDir, 'config_versions.db');
  env.GATEWAY_LICENSE_CLOCK_DB = path.join(workDir, 'license_clock.db');
  env.GATEWAY_WATCHDOG_STATE = path.join(workDir, 'watchdog_state.json');
  for (const dir of ['logs', 'certs', 'ota_staging']) fs.mkdirSync(path.join(workDir, dir), { recursive: true });
  env.GATEWAY_DIAG_LOG = path.join(workDir, 'logs', 'gateway.log');
  env.GATEWAY_LOG_DIR = path.join(workDir, 'logs');
  env.GATEWAY_AUDIT_LOG = path.join(workDir, 'logs', 'audit.log');
  env.GATEWAY_CERT_DIR = path.join(workDir, 'certs');
  env.GATEWAY_OTA_STAGING = path.join(workDir, 'ota_staging');
  env.GATEWAY_TEMPLATE_BUILTIN = builtinDir;
  env.GATEWAY_TEMPLATE_CUSTOM = customDir;
  env.GATEWAY_WEB_DIR = WEB_ROOT;
  const outFd = fs.openSync(outLog, 'a');
  const errFd = fs.openSync(errLog, 'a');
  const proc = spawn(binary, [], { cwd: workDir, env, stdio: ['ignore', outFd, errFd], windowsHide: true });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + 30000;
    let live = false;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) {
        const errText = fs.existsSync(errLog) ? fs.readFileSync(errLog, 'utf8').slice(-1500) : '';
        throw new Error(`真实 gatewayd 启动后立即退出（ExitCode=${proc.exitCode}）\n${errText}`);
      }
      try {
        const res = await fetch(`${baseUrl}/health/live`);
        if (res.status === 200) { live = true; break; }
      } catch { /* 尚未就绪 */ }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!live) throw new Error('真实 gatewayd 30s 内 /health/live 未就绪');
  } catch (err) {
    await stopProc(proc);
    throw err;
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }
  return { proc, baseUrl, workDir, errLog };
}

async function cleanupRealGateway(gw) {
  if (!gw) return;
  await stopProc(gw.proc);
  try { fs.rmSync(gw.workDir, { recursive: true, force: true }); } catch { /* ignore */ }
}

function findChrome() {
  const direct = [process.env.CHROME_PATH, process.env.CHROMIUM_PATH].filter(Boolean);
  for (const p of direct) if (fs.existsSync(p)) return p;
  const roots = [
    path.join(process.env.LOCALAPPDATA || '', 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ].filter(Boolean);
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const dir of fs.readdirSync(root)) {
      if (!/^chromium-\d+$/.test(dir)) continue;
      const base = path.join(root, dir);
      for (const sub of ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe', 'chrome-linux/chrome', 'chrome-linux64/chrome']) {
        const p = path.join(base, sub);
        if (fs.existsSync(p)) return p;
      }
    }
  }
  const sys = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome',
    '/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium',
  ];
  for (const p of sys) if (fs.existsSync(p)) return p;
  return '';
}

function buildHarnessHtml() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>gateway browser e2e</title></head>
<body>
<button id="drawerRead" type="button"></button>
<button id="drawerWrite" type="button"></button>
<button id="pointWriteItem" type="button"></button>
<button id="batchReadItem" type="button"></button>
<table><tbody id="pointRows"></tbody></table>
<script>
(function(){
  var e2e = window.__e2e = {
    toasts: [], logs: [], readCalls: [], resumeCalls: [], pauseCalls: [],
    applyPointRuntimeCount: 0, confirmCalls: [], confirmResult: true,
    readDeferred: {}, resumeFail: new Set(), pauseFail: new Set(), resumeDelayMs: 0,
    getPausedFailNext: false
  };
  function deferred(){
    var d = {};
    d.promise = new Promise(function(resolve, reject){ d.resolve = resolve; d.reject = reject; });
    return d;
  }
  window.__e2eDeferred = deferred;
  window.__e2eWaitFor = async function(fn, budgetMs, what){
    var start = Date.now();
    while (!fn()) {
      if (Date.now() - start > (budgetMs || 4000)) throw new Error('waitFor timeout: ' + (what || ''));
      await new Promise(function(r){ setTimeout(r, 15); });
    }
  };
  window.toast = function(msg){ e2e.toasts.push(String(msg)); };
  window.gwConfirm = async function(msg, opts){
    e2e.confirmCalls.push({ msg: String(msg), opts: opts || {} });
    return e2e.confirmResult !== false;
  };
  window.escHtml = function(v){
    return String(v == null ? '' : v).replace(/[&<>"']/g, function(c){
      return ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c];
    });
  };
  window.runtime = { conn: true, collect: true, refresh: true };
  window.applyPointRuntime = function(){ e2e.applyPointRuntimeCount++; };
  window.applyRuntimeState = function(){};
  window.applyRuntimeButtons = function(){};
  window.logRuntimeEvent = function(lv, msg){ e2e.logs.push({ lv: lv, msg: String(msg) }); };
  window.invalidateAlarmTrigCache = function(){};
  window.curPage = 'point';
  window.devicePoints = {};
  window.deviceMeta = {};
  window.channelConfigs = {};
  window.alarmRules = [];

  var api = window.GwApi = {
    mode: 'live',
    isAuthenticated: true,
    csrfToken: 'e2e-csrf',
    revision: 1,
    readPoint: function(pid){
      var d = deferred();
      e2e.readCalls.push({ pid: pid, at: Date.now(), d: d });
      return d.promise;
    },
    readPoints: function(ids){
      var d = deferred();
      e2e.readCalls.push({ pid: 'batch:' + ids.join(','), at: Date.now(), d: d });
      return d.promise;
    },
    getBusLoad: async function(){ return []; },
    getPausedBuses: async function(){
      if (e2e.getPausedFailNext) {
        e2e.getPausedFailNext = false;
        throw new Error('paused list unavailable');
      }
      var st = window.__GwLiveState;
      return { paused_buses: st ? Array.from(st.pausedBuses) : [] };
    },
    resumeBus: async function(name){
      e2e.resumeCalls.push(name);
      if (e2e.resumeDelayMs) await new Promise(function(r){ setTimeout(r, e2e.resumeDelayMs); });
      if (e2e.resumeFail.has(name)) throw new Error('resume failed');
      var st = window.__GwLiveState;
      if (st) st.pausedBuses.delete(name);
      return { ok: true };
    },
    pauseBus: async function(name){
      e2e.pauseCalls.push(name);
      if (e2e.pauseFail.has(name)) throw new Error('pause failed');
      var st = window.__GwLiveState;
      if (st) st.pausedBuses.add(name);
      return { ok: true };
    },
    getStatus: async function(){ return { point_rows: [] }; },
    getAlarmEvents: async function(){ return []; },
    getActiveAlarms: async function(){ return []; },
    getConfig: async function(){ return { buses: [], devices: [], points: [] }; },
    getTemplates: async function(){ return []; },
    getVirtualPoints: async function(){ return []; },
    getProtocols: async function(){ return []; },
    writePoints: async function(){ return { status: 'ok', total: 0, succeeded: 0, failed: 0, results: [] }; },
    getPoints: async function(){ return []; }
  };

  window.__e2eSetupModel = function(){
    var st = window.__GwLiveState;
    window.devicePoints = {
      dev1: [
        { pid: 'p1', name: 'P1', val: '0', q: 'GOOD', qr: '', unit: '', en: true },
        { pid: 'p2', name: 'P2', val: '0', q: 'GOOD', qr: '', unit: '', en: true }
      ],
      dev2: [
        { pid: 'p3', name: 'P3', val: '0', q: 'GOOD', qr: '', unit: '', en: true }
      ]
    };
    window.deviceMeta = {
      dev1: { chId: 'bus1', proto: 'modbus' },
      dev2: { chId: 'bus2', proto: 'modbus' }
    };
    window.channelConfigs = { bus1: { name: 'bus1' }, bus2: { name: 'bus2' } };
    st.pointIndex = new Map([
      ['p1', { devKey: 'dev1', i: 0 }],
      ['p2', { devKey: 'dev1', i: 1 }],
      ['p3', { devKey: 'dev2', i: 0 }]
    ]);
    st.debugRead = { running: [], queue: [], timer: 0, lastStartAt: new Map() };
    st.busLoadCache = { at: 0, list: null, loading: null };
    st.sessionGen = 1;
    st.ready = true;
    window.runtime = { conn: true, collect: true, refresh: true };
    document.getElementById('pointRows').innerHTML = '<tr class="sel" data-dev="dev1" data-i="0"><td>p1</td></tr>';
    window.__GwLiveOps.setupLiveWrite();
  };
})();
</script>
<script src="/js/live-bridge-state.js"></script>
<script src="/js/live-bridge-map.js"></script>
<script src="/js/live-bridge-model.js"></script>
<script src="/js/live-bridge-serialize.js"></script>
<script src="/js/live-bridge-push.js"></script>
<script src="/js/live-bridge-ops.js"></script>
<script src="/js/live-bridge-logs.js"></script>
<script src="/js/live-bridge.js"></script>
<script>
  window.__e2eReady = !!(window.GwLiveBridge && window.__GwLiveModel && window.__GwLiveOps && window.__GwLiveState);
</script>
</body></html>`;
}

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      if (urlPath === '/__harness.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buildHarnessHtml());
        return;
      }
      if (urlPath.startsWith('/js/') && urlPath.endsWith('.js')) {
        const file = path.join(WEB_ROOT, 'js', path.basename(urlPath));
        if (fs.existsSync(file)) {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end(fs.readFileSync(file));
          return;
        }
      }
      if (urlPath.startsWith('/css/') && urlPath.endsWith('.css')) {
        const file = path.join(WEB_ROOT, 'css', path.basename(urlPath));
        if (fs.existsSync(file)) {
          res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
          res.end(fs.readFileSync(file));
          return;
        }
      }
      if (urlPath === '/workbench-ui.html') {
        const file = path.join(WEB_ROOT, 'workbench-ui.html');
        if (fs.existsSync(file)) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(fs.readFileSync(file));
          return;
        }
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function getJson(url) {
  const res = await fetch(url);
  return res.json();
}

async function launchChrome(chromePath, url) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-browser-e2e-'));
  const cdpPort = 20000 + Math.floor(Math.random() * 20000);
  const args = [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--remote-debugging-port=' + cdpPort, '--user-data-dir=' + tmpDir,
    '--window-size=1280,900', url,
  ];
  const proc = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  let target = null;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const list = await getJson('http://127.0.0.1:' + cdpPort + '/json/list');
      target = list.find((t) => t.type === 'page' && t.url.includes('__harness.html'));
      if (target) break;
    } catch (e) { /* chrome still starting */ }
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!target) {
    try { proc.kill(); } catch (e) {}
    throw new Error('Chromium CDP 未就绪：' + (stderr || 'no stderr'));
  }
  return { proc, tmpDir, target };
}

function createCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const pageErrors = [];
    const consoleErrors = [];
    ws.addEventListener('open', () => {
      const send = (method, params) => new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        ws.send(JSON.stringify({ id, method, params: params || {} }));
      });
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p.rej(new Error(msg.error.message || 'CDP error'));
          else p.res(msg.result);
          return;
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          pageErrors.push(msg.params && msg.params.exceptionDetails ? msg.params.exceptionDetails.text : 'exception');
        }
        if (msg.method === 'Runtime.consoleAPICalled' && msg.params && msg.params.type === 'error') {
          consoleErrors.push((msg.params.args || []).map((a) => a.value || a.description || '').join(' '));
        }
      });
      const evaluate = async (expression, awaitPromise = true) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
        if (r.exceptionDetails) {
          const text = r.exceptionDetails.exception && r.exceptionDetails.exception.description
            ? r.exceptionDetails.exception.description : r.exceptionDetails.text;
          throw new Error('页面脚本异常：' + text);
        }
        return r.result ? r.result.value : undefined;
      };
      resolve({ ws, send, evaluate, pageErrors, consoleErrors });
    });
    ws.addEventListener('error', (e) => reject(new Error('CDP WebSocket 连接失败：' + (e && e.message || e))));
  });
}

function fullPageStubScript() {
  return `(function(){
    try{ localStorage.setItem('gwApiMode', 'live'); }catch(e){}
    class FakeWS {
      constructor(url, protocols){ this.url = url; this.protocols = protocols; this.readyState = 1; }
      send(){} close(){ this.readyState = 3; }
      addEventListener(){} removeEventListener(){}
    }
    FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
    window.WebSocket = FakeWS;
    class FakeES {
      constructor(){ this.readyState = 1; }
      addEventListener(){} removeEventListener(){} close(){}
    }
    window.EventSource = FakeES;
    window.__fullPaused = ['bus1', 'bus-extra'];
    window.__fullFetchLog = [];
    var cfg = {
      schema_version: 2, revision: 1,
      queue: { max_rows: 1000000, raw_retention_days: 30, aggregated_retention_days: 30 },
      buses: [{
        port_name: 'bus1', baud_rate: 9600, parity: 'none', data_bits: 8, stop_bits: 1,
        timeout_ms: 500, protocol: 'modbus', retry_count: 0, retry_delay_ms: 50,
        modbus_mode: 'rtu', tcp_addr: null
      }],
      devices: [],
      points: [{
        id: 'p1', name: 'P1', device_id: null, bus: 'bus1', protocol: 'modbus',
        address: '40001', slave_id: 1, address_num: 0, function_code: 3, data_type: 'u16',
        interval: 1, scale: 1.0, offset: 0.0, formula: null, unit: null, writable: true
      }],
      mqtt: { enabled: false }
    };
    function json(data){
      return Promise.resolve(new Response(JSON.stringify({ code: 0, message: 'success', data: data }), {
        status: 200, headers: { 'Content-Type': 'application/json' }
      }));
    }
    window.fetch = function(url, opts){
      var p = String(url || '').split('?')[0];
      window.__fullFetchLog.push(p);
      if (p === '/api/auth/whoami') return json({ username: 'admin', role: 'admin', csrf_token: 'csrf-full', using_default_password: false, expires_in_secs: 43200 });
      if (p === '/api/config') return json(cfg);
      if (p === '/api/system/settings') {
        var body = {};
        try { body = opts && opts.body ? JSON.parse(opts.body) : {}; } catch (e) {}
        if (opts && String(opts.method || 'GET').toUpperCase() === 'POST') window.__savedSettings = body;
        return json({
          updated: Object.keys(body),
          notes: [],
          settings: {
            log_level: body.log_level || 'info',
            raw_retention_days: body.raw_retention_days || 30,
            aggregated_retention_days: body.aggregated_retention_days || 30,
            queue_max_rows: body.queue_max_rows || 1000000
          }
        });
      }
      if (p === '/api/templates') return json([]);
      if (p === '/api/status') return json({ bus_states: [], device_states: [], point_rows: [] });
      if (p === '/api/buses/paused') return json({ paused_buses: window.__fullPaused.slice() });
      if (p === '/api/virtual-points') return json([]);
      if (p === '/api/protocols') return json([{ name: 'modbus', capabilities: { read: true, write: true } }]);
      if (p === '/api/alarm-events') return json({ active: [], events: [], server_time_ms: Date.now() });
      if (p === '/api/alarm-events/active') return json({ items: [], total: 0, by_level: { error: 0, warn: 0, info: 0 }, server_time_ms: Date.now() });
      if (p === '/api/diagnostics/stats') return json({});
      if (p === '/api/diagnostics/bus-load') return json([]);
      if (p === '/api/health/report') return json({
        components: { process: 'ok', mqtt: 'ok', queue: 'ok', storage: 'ok' },
        summary: { total_devices: 0, collecting_devices: 0, online_devices: 0, bus_count: 1, queue_len: 0, queue_evicted_rows: 0, queue_evicted_undelivered_rows: 0, max_queue_rows: 1000000 },
        problems: [],
        history_capacity: {
          active_points: 1, daily_raw_rows: 86400, daily_aggregated_rows: 1440, daily_hourly_rows: 24,
          aggregated_minute_tier_days: 7,
          max_rows: 1000000, capacity_pressure_rows: 900000,
          raw_retention_days: 30, aggregated_retention_days: 30,
          raw_days_by_rows: 11.57, raw_pressure_days: 10.42, estimated_raw_days: 11.57,
          raw_limited_by: 'max_rows', rows_for_raw_retention: 2592000, max_rows_for_raw_retention: 2592000,
          raw_bytes_per_row: 200, raw_storage_bytes: 200000000, raw_with_backup_bytes: 400000000,
          disk_total_bytes: 34359738368, disk_budget_pct: 75, raw_disk_budget_bytes: 25035800576,
          max_rows_by_disk: 50000000, raw_days_by_disk: 578.7,
          raw_disk_feasible: true, suggested_max_rows_fits_disk: true,
          aggregated_cap_rows: 4581298, aggregated_days_by_cap: 3181.46,
          estimated_aggregated_minute_days: 6, estimated_aggregated_hourly_days: 23,
          estimated_aggregated_days: 29, estimated_aggregated_coverage_days: 30,
          raw_precision_coverage_days: 11.57, bucketed_query_coverage_days: 30,
          pending_rows_bypass_retention: true, max_rows_runtime: 1000000, max_rows_restart_required: false
        }
      });
      if (p === '/api/diagnostics/trend') return json([]);
      if (p === '/api/auth/ws-ticket') return json({ ticket: 'full-ticket', expires_in_secs: 60 });
      if (p === '/api/version') return json({ version: 'e2e' });
      if (p === '/api/ntp/status') return json({});
      if (p === '/api/diagnostics/gateway') return json({});
      if (p === '/api/diagnostics/logs/archives') return json([]);
      if (p === '/api/certificates') return json([]);
      if (p === '/api/watchdog/services') return json([]);
      if (p === '/api/watchdog/events') return json([]);
      if (p === '/api/diagnostics/disk-history') return json([]);
      return json({});
    };
  })();`;
}

async function runFullPageTests(cdp, baseUrl) {
  const preload = await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: fullPageStubScript() });
  cdp.pageErrors.length = 0;
  cdp.consoleErrors.length = 0;
  await cdp.send('Page.navigate', { url: baseUrl + '/workbench-ui.html?api=live' });
  const evalJs = (code) => cdp.evaluate(code);
  let ready = false;
  for (let i = 0; i < 120; i++) {
    try {
      ready = await evalJs("typeof GwLiveBridge !== 'undefined' && !!(window.__GwLiveState && window.__GwLiveState.ready)");
      if (ready) break;
    } catch (e) { /* 页面加载中 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) throw new Error('完整工作台页面未完成 live 初始化');
  await new Promise((r) => setTimeout(r, 200));
  const pageInfo = await evalJs(`(function(){
    var mask = document.getElementById('loginMask');
    return {
      mode: document.documentElement.dataset.apiMode,
      loginHidden: !mask || mask.hidden === true,
      btnCollect: !!document.getElementById('btnCollect'),
      btnLiveRefresh: !!document.getElementById('btnLiveRefresh'),
      pointRows: document.querySelectorAll('#pointRows tr').length,
      title: document.title
    };
  })()`);
  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push({ name, ok: true }); console.log('PASS  ' + name); }
    catch (e) { results.push({ name, ok: false, error: e.message }); console.error('FAIL  ' + name + ' :: ' + e.message); process.exitCode = 1; }
  };
  check('完整工作台页面：live 启动、登录态恢复、核心控件与点位表渲染', () => {
    if (pageInfo.mode !== 'live') throw new Error('未进入 live 模式：' + pageInfo.mode);
    if (!pageInfo.loginHidden) throw new Error('已登录会话下登录遮罩未隐藏');
    if (!pageInfo.btnCollect || !pageInfo.btnLiveRefresh) throw new Error('顶部采集/刷新控件缺失');
    if (pageInfo.pointRows < 1) throw new Error('点位表未渲染：' + pageInfo.pointRows);
  });
  const fullInteraction = await evalJs(`(async function(){
    var refreshBtn = document.getElementById('btnLiveRefresh');
    refreshBtn.click();
    var frozen = { refresh: runtime.refresh, timer: window.__GwLiveState.pollTimer };
    refreshBtn.click();
    var resumed = { refresh: runtime.refresh, timer: window.__GwLiveState.pollTimer };
    window.__GwLiveState.pausedBuses = new Set(['bus1']);
    runtime.collect = false;
    if(typeof applyRuntimeButtons === 'function') applyRuntimeButtons();
    window.__fullFetchLog.length = 0;
    document.getElementById('btnCollect').click();
    await new Promise(function(r){ setTimeout(r, 120); });
    var msgEl = document.getElementById('gwConfirmMsg');
    var confirmText = msgEl ? msgEl.textContent : '';
    var confirmOpen = !!(document.getElementById('gwConfirmMask') && document.getElementById('gwConfirmMask').classList.contains('open'));
    var cancelBtn = document.getElementById('gwConfirmCancel');
    if (cancelBtn) cancelBtn.click();
    await new Promise(function(r){ setTimeout(r, 40); });

    /* 后端暂停列表为空但本地仍是旧缓存：点击恢复后应同步清空本地状态 */
    window.__fullPaused = [];
    window.__GwLiveState.pausedBuses = new Set(['bus1']);
    runtime.collect = false;
    if(typeof applyRuntimeButtons === 'function') applyRuntimeButtons();
    document.getElementById('btnCollect').click();
    await new Promise(function(r){ setTimeout(r, 150); });
    var pausedAfterEmpty = Array.from(window.__GwLiveState.pausedBuses || []);
    /* 系统页：历史容量预估展示 + 原始/聚合保留天数与队列上限保存 */
    var sysNav = document.querySelector('.rail-item[data-page="system"]');
    if (sysNav) sysNav.click();
    await new Promise(function(r){ setTimeout(r, 200); });
    var logNav = document.querySelector('#sysNav [data-g="log"]');
    if (logNav) logNav.click();
    await new Promise(function(r){ setTimeout(r, 200); });
    var estEl = document.getElementById('sysHistoryEstimate');
    var estBefore = estEl ? estEl.textContent : '';
    var rawEl = document.getElementById('sysSetRawRetention');
    var aggEl = document.getElementById('sysSetAggRetention');
    var maxEl = document.getElementById('sysSetMaxRows');
    if (rawEl) { rawEl.value = '15'; rawEl.dispatchEvent(new Event('input', { bubbles: true })); }
    if (aggEl) { aggEl.value = '45'; aggEl.dispatchEvent(new Event('input', { bubbles: true })); }
    if (maxEl) { maxEl.value = '2000000'; maxEl.dispatchEvent(new Event('input', { bubbles: true })); }
    await new Promise(function(r){ setTimeout(r, 50); });
    var estAfter = estEl ? estEl.textContent : '';
    window.gwConfirm = async function(){ return true; };
    var saveBtn = document.getElementById('sysSettingsSave');
    if (saveBtn) saveBtn.click();
    for (var wi = 0; wi < 50 && !window.__savedSettings; wi++) {
      await new Promise(function(r){ setTimeout(r, 20); });
    }
    return {
      frozen: frozen, resumed: resumed, confirmText: confirmText, confirmOpen: confirmOpen,
      pausedFetched: window.__fullFetchLog.indexOf('/api/buses/paused') >= 0,
      pausedAfterEmpty: pausedAfterEmpty,
      sysPage: !!(rawEl && aggEl && maxEl),
      sysEstBefore: estBefore, sysEstAfter: estAfter,
      savedSettings: window.__savedSettings || null
    };
  })()`);
  check('完整工作台页面：实时刷新开关联动轮询、恢复确认使用后端实时暂停列表', () => {
    if (fullInteraction.frozen.refresh !== false || fullInteraction.frozen.timer !== 0) throw new Error('暂停实时刷新未停止轮询：' + JSON.stringify(fullInteraction.frozen));
    if (fullInteraction.resumed.refresh !== true || !fullInteraction.resumed.timer) throw new Error('恢复实时刷新未重新启动轮询：' + JSON.stringify(fullInteraction.resumed));
    if (!fullInteraction.pausedFetched) throw new Error('恢复确认前未重新拉取暂停总线列表');
    if (!fullInteraction.confirmOpen) throw new Error('恢复采集确认框未打开');
    if (fullInteraction.confirmText.indexOf('bus-extra') < 0) throw new Error('确认框未展示后端实时暂停列表：' + fullInteraction.confirmText);
    if (fullInteraction.pausedAfterEmpty.length !== 0) throw new Error('后端暂停列表为空时未同步清空本地状态：' + JSON.stringify(fullInteraction.pausedAfterEmpty));
  });
  check('完整工作台页面：系统页历史容量预估与原始/聚合保留期保存', () => {
    if (!fullInteraction.sysPage) throw new Error('系统页保留期输入框缺失');
    if (!fullInteraction.sysEstBefore || fullInteraction.sysEstBefore.indexOf('磁盘校验') < 0) {
      throw new Error('系统页未展示历史容量预估磁盘校验：' + fullInteraction.sysEstBefore);
    }
    if (fullInteraction.sysEstAfter.indexOf('原始保留天数 15 天') < 0) {
      throw new Error('修改保留天数后容量预估未实时刷新：' + fullInteraction.sysEstAfter);
    }
    const saved = fullInteraction.savedSettings || {};
    if (saved.raw_retention_days !== 15 || saved.aggregated_retention_days !== 45 || saved.queue_max_rows !== 2000000) {
      throw new Error('系统设置保存请求体缺少分离保留字段：' + JSON.stringify(saved));
    }
  });
  check('完整工作台页面运行期无未捕获异常 / console.error', () => {
    if (cdp.pageErrors.length) throw new Error('页面异常：' + cdp.pageErrors.join('; '));
    if (cdp.consoleErrors.length) throw new Error('console.error：' + cdp.consoleErrors.join('; '));
  });
  if (preload && preload.identifier) {
    await cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: preload.identifier });
  }
  return results;
}

async function runTests(cdp, baseUrl) {
  const results = [];
  const check = (name, fn) => {
    try {
      fn();
      results.push({ name, ok: true });
      console.log('PASS  ' + name);
    } catch (e) {
      results.push({ name, ok: false, error: e && e.message ? e.message : String(e) });
      console.error('FAIL  ' + name + ' :: ' + (e && e.message ? e.message : e));
      process.exitCode = 1;
    }
  };
  const evalJs = (code) => cdp.evaluate(code);
  await cdp.send('Runtime.enable');
  /* CDP 可能在页面内联脚本执行前就连上：先轮询等待 harness 初始化 */
  let harnessReady = false;
  for (let i = 0; i < 100; i++) {
    try {
      if (await evalJs("typeof window.__e2eWaitFor === 'function'")) { harnessReady = true; break; }
    } catch (e) { /* 页面仍在加载 */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  if (!harnessReady) throw new Error('harness 页面未完成初始化');
  await evalJs('window.__e2eWaitFor(function(){ return window.__e2eReady === true; }, 5000, "模块加载")');
  await evalJs('window.__e2eSetupModel()');

  /* 1. 限流：同总线排队/合并 + 最小间隔 + 跨总线并行 */
  const limiter = await evalJs(`(async function(){
    var e = window.__e2e;
    var rows = document.getElementById('pointRows');
    var btn = document.getElementById('drawerRead');
    e.toasts.length = 0;
    rows.innerHTML = '<tr class="sel" data-dev="dev1" data-i="0"></tr>';
    btn.click();
    await window.__e2eWaitFor(function(){ return e.readCalls.length === 1; }, 2000, '首笔调试读启动');
    var firstBusy = btn.getAttribute('aria-busy');
    btn.click();
    var toastQueued = e.toasts.slice().reverse().find(function(t){ return t.indexOf('已排队等待执行') >= 0; }) || '';
    btn.click();
    var toastMerged = e.toasts.slice().reverse().find(function(t){ return t.indexOf('已合并为最新一次读取并排队等待') >= 0; }) || '';
    rows.innerHTML = '<tr class="sel" data-dev="dev2" data-i="0"></tr>';
    btn.click();
    await window.__e2eWaitFor(function(){ return e.readCalls.length === 2; }, 1000, '跨总线并行启动');
    var parallelPids = e.readCalls.map(function(c){ return c.pid; });
    var secondStart = e.readCalls[1].at - e.readCalls[0].at;
    e.readCalls[1].d.resolve({ status: 'ok', value: 33, quality: 'good' });
    e.readCalls[0].d.resolve({ status: 'ok', value: 11, quality: 'good' });
    await window.__e2eWaitFor(function(){ return e.readCalls.length === 3; }, 2200, '同总线 1s 后执行排队读取');
    var gap = e.readCalls[2].at - e.readCalls[0].at;
    e.readCalls[2].d.resolve({ status: 'ok', value: 22, quality: 'good' });
    await window.__e2eWaitFor(function(){
      var L = window.__GwLiveState.debugRead;
      return L.running.length === 0 && L.queue.length === 0 && btn.getAttribute('aria-busy') === 'false';
    }, 2500, '调试读队列清空');
    return {
      firstBusy: firstBusy, toastQueued: toastQueued, toastMerged: toastMerged,
      parallelPids: parallelPids, secondStart: secondStart, gap: gap,
      totalCalls: e.readCalls.length,
      p1: window.devicePoints.dev1[0].val, p3: window.devicePoints.dev2[0].val,
      busy: btn.getAttribute('aria-busy')
    };
  })()`);
  check('浏览器限流：同总线排队/合并、最小间隔 1s、跨总线并行', () => {
    if (limiter.firstBusy !== 'true') throw new Error('首笔读取期间按钮未标记 aria-busy');
    if (!limiter.toastQueued) throw new Error('同总线运行中再次点击未提示排队');
    if (!limiter.toastMerged) throw new Error('连续点击未合并为最新一次读取');
    if (limiter.parallelPids[0] !== 'p1' || limiter.parallelPids[1] !== 'p3') throw new Error('跨总线未并行启动：' + JSON.stringify(limiter.parallelPids));
    if (limiter.secondStart > 300) throw new Error('跨总线读取被同总线阻塞（延迟 ' + limiter.secondStart + 'ms）');
    if (limiter.totalCalls !== 3) throw new Error('合并后实际读取次数应为 3，实际 ' + limiter.totalCalls);
    if (limiter.gap < 950) throw new Error('同总线两次读取间隔不足 1s：' + limiter.gap + 'ms');
    if (limiter.p1 !== '22' || limiter.p3 !== '33') throw new Error('点位值未按最新结果更新：' + limiter.p1 + '/' + limiter.p3);
    if (limiter.busy !== 'false') throw new Error('队列清空后按钮仍处于忙碌态');
  });

  /* 1b. A4 容差：模板展开点位 raw 为空时回退到点位模型 scale/offset/ct/pt */
  const templateTol = await evalJs(`(function(){
    window.__GwLiveState.remoteCfg = { points: [] };
    var t = window.__GwLiveOps.writeTargetOf('dev1', {
      pid: 'tp1', name: 'TP1', perm: 'rw', formula: 'raw*scale+offset', rawType: 'u16',
      scale: '0.1', offset: '0', ct: '20', pt: '1', unit: 'kwh', verifyReadback: '0'
    });
    return { scale: t.scale, offset: t.offset, ratio: t.ratio, backendVerify: t.backendVerify };
  })()`);
  check('浏览器 A4 容差：模板展开点位回退模型 scale/offset/ratio', () => {
    if (templateTol.scale !== 0.1) throw new Error('模板点位 scale 回退错误：' + templateTol.scale);
    if (templateTol.offset !== 0) throw new Error('模板点位 offset 回退错误：' + templateTol.offset);
    if (templateTol.ratio !== 20) throw new Error('模板点位 CT/PT 变比回退错误：' + templateTol.ratio);
    if (templateTol.backendVerify !== false) throw new Error('模板点位 verify_readback 判定错误');
  });

  /* 2. 冻结恢复：旧缓存不覆盖手动读取，正常缓存恢复生效，冻结期不启动轮询 */
  const frozen = await evalJs(`(async function(){
    var st = window.__GwLiveState;
    var M = window.__GwLiveModel;
    window.runtime.refresh = false;
    M.applyRealtime([{ point_id: 'p2', value: 7, quality: 'good', raw_type: 'int' }]);
    var cachedOnly = window.devicePoints.dev1[1].val;
    window.__GwLiveOps.updateModelPointFromRead('p2', { status: 'ok', value: 8, quality: 'good' });
    var afterManual = window.devicePoints.dev1[1].val;
    window.runtime.refresh = true;
    M.flushRealtime();
    var afterFlush = window.devicePoints.dev1[1].val;
    window.runtime.refresh = false;
    M.applyRealtime([{ point_id: 'p2', value: 9, quality: 'good', raw_type: 'int' }]);
    window.runtime.refresh = true;
    M.flushRealtime();
    var normalFlush = window.devicePoints.dev1[1].val;
    window.runtime.refresh = false;
    M.stopPolling();
    M.startPolling();
    var frozenTimer = st.pollTimer;
    window.runtime.refresh = true;
    M.startPolling();
    var runningTimer = st.pollTimer;
    M.stopPolling();
    var stoppedTimer = st.pollTimer;
    return { cachedOnly: cachedOnly, afterManual: afterManual, afterFlush: afterFlush, normalFlush: normalFlush, frozenTimer: frozenTimer, runningTimer: runningTimer, stoppedTimer: stoppedTimer };
  })()`);
  check('浏览器冻结恢复：旧缓存不覆盖手动读取，恢复刷新与轮询开关正确', () => {
    if (frozen.cachedOnly !== '0') throw new Error('冻结期间 WS 更新不应直接刷新界面：' + frozen.cachedOnly);
    if (frozen.afterManual !== '8') throw new Error('手动读取未更新模型：' + frozen.afterManual);
    if (frozen.afterFlush !== '8') throw new Error('恢复刷新时旧缓存覆盖了手动读取结果：' + frozen.afterFlush);
    if (frozen.normalFlush !== '9') throw new Error('未手动读取的点位恢复刷新未应用缓存值：' + frozen.normalFlush);
    if (frozen.frozenTimer !== 0) throw new Error('冻结期间不应启动轮询定时器');
    if (!frozen.runningTimer) throw new Error('恢复刷新后轮询定时器未启动');
    if (frozen.stoppedTimer !== 0) throw new Error('停止轮询后定时器未清理');
  });

  /* 3. 采集控制：在途互斥 + 部分失败提示 + 本地暂停集合准确 */
  const collect = await evalJs(`(async function(){
    var e = window.__e2e;
    var st = window.__GwLiveState;
    st.pausedBuses = new Set(['bus1', 'bus2']);
    window.runtime.conn = true;
    window.runtime.collect = false;
    window.runtime.busy = false;
    st.runtimeBusy = false;
    e.toasts.length = 0; e.logs.length = 0; e.resumeCalls.length = 0;
    e.resumeFail = new Set(['bus2']);
    e.resumeDelayMs = 40;
    var p1 = window.GwLiveBridge.runtimeAction('collect');
    var second = window.GwLiveBridge.runtimeAction('collect');
    await Promise.all([p1, second]);
    e.resumeDelayMs = 0;
    var pausedAfterCollect = Array.from(st.pausedBuses).sort();
    var busyAfterCollect = window.runtime.busy;
    var resumeCount = e.resumeCalls.length;
    var partialToast = e.toasts.filter(function(t){ return t.indexOf('恢复采集部分失败') >= 0; });
    var partialLog = e.logs.filter(function(x){ return x.msg.indexOf('恢复采集部分失败') >= 0; });

    /* 暂停部分失败：bus1 成功、bus2 失败 */
    st.pausedBuses = new Set();
    window.runtime.collect = true;
    e.toasts.length = 0; e.logs.length = 0; e.pauseCalls.length = 0;
    e.pauseFail = new Set(['bus2']);
    await window.GwLiveBridge.runtimeAction('stop');
    var pausedAfterStop = Array.from(st.pausedBuses).sort();
    var stopToast = e.toasts.filter(function(t){ return t.indexOf('暂停采集部分失败') >= 0; });

    /* 刷新暂停列表失败时的本地推算：恢复 bus1 成功、bus2 失败且 fresh 拉取失败 */
    st.pausedBuses = new Set(['bus1', 'bus2']);
    window.runtime.collect = false;
    e.toasts.length = 0; e.resumeCalls.length = 0;
    e.resumeFail = new Set(['bus2']);
    var origGetPaused = window.GwApi.getPausedBuses;
    var calls = 0;
    window.GwApi.getPausedBuses = async function(){
      calls++;
      if (calls === 1) return { paused_buses: ['bus1', 'bus2'] };
      throw new Error('fresh failed');
    };
    await window.GwLiveBridge.runtimeAction('collect');
    window.GwApi.getPausedBuses = origGetPaused;
    var fallbackPaused = Array.from(st.pausedBuses).sort();

    /* 会话切换：旧 runtimeAction 在途时登出/重登，不得回写新会话的暂停集合 */
    st.pausedBuses = new Set(['bus1', 'bus2']);
    window.runtime.collect = false;
    e.resumeCalls.length = 0; e.resumeFail = new Set(); e.resumeDelayMs = 40;
    var oldRun = window.GwLiveBridge.runtimeAction('collect');
    await new Promise(function(r){ setTimeout(r, 5); });
    st.sessionGen = (st.sessionGen || 0) + 1;
    st.pausedBuses = new Set(['bus2']);
    await oldRun;
    e.resumeDelayMs = 0;
    var pausedAfterSessionSwitch = Array.from(st.pausedBuses).sort();
    var busyAfterSessionSwitch = window.runtime.busy;
    return {
      pausedAfterCollect: pausedAfterCollect, busyAfterCollect: busyAfterCollect,
      resumeCount: resumeCount, partialToast: partialToast, partialLog: partialLog,
      pausedAfterStop: pausedAfterStop, stopToast: stopToast, fallbackPaused: fallbackPaused,
      pausedAfterSessionSwitch: pausedAfterSessionSwitch, busyAfterSessionSwitch: busyAfterSessionSwitch
    };
  })()`);
  check('浏览器采集控制：在途互斥、部分失败提示、失败回退集合准确', () => {
    if (collect.busyAfterCollect !== false) throw new Error('操作结束后 runtime.busy 未复位');
    if (collect.resumeCount !== 2) throw new Error('连点触发了重复恢复请求：' + collect.resumeCount);
    if (JSON.stringify(collect.pausedAfterCollect) !== JSON.stringify(['bus2'])) throw new Error('恢复部分失败后暂停集合不准确：' + JSON.stringify(collect.pausedAfterCollect));
    if (!collect.partialToast.length) throw new Error('恢复采集部分失败未 toast 提示');
    if (!collect.partialLog.length) throw new Error('恢复采集部分失败未写运行日志');
    if (JSON.stringify(collect.pausedAfterStop) !== JSON.stringify(['bus1'])) throw new Error('暂停部分失败后暂停集合不准确：' + JSON.stringify(collect.pausedAfterStop));
    if (!collect.stopToast.length) throw new Error('暂停采集部分失败未 toast 提示');
    if (JSON.stringify(collect.fallbackPaused) !== JSON.stringify(['bus2'])) throw new Error('fresh 拉取失败时本地推算不准确：' + JSON.stringify(collect.fallbackPaused));
    if (JSON.stringify(collect.pausedAfterSessionSwitch) !== JSON.stringify(['bus2'])) throw new Error('旧会话 runtimeAction 污染了新会话暂停集合：' + JSON.stringify(collect.pausedAfterSessionSwitch));
    if (collect.busyAfterSessionSwitch !== false) throw new Error('旧会话收尾后 busy 未复位');
  });

  check('浏览器运行期无未捕获异常 / console.error', () => {
    if (cdp.pageErrors.length) throw new Error('页面异常：' + cdp.pageErrors.join('; '));
    if (cdp.consoleErrors.length) throw new Error('console.error：' + cdp.consoleErrors.join('; '));
  });
  const fullResults = await runFullPageTests(cdp, baseUrl);
  const realResults = await runRealPageTests(cdp);
  return results.concat(fullResults, realResults);
}

async function runRealPageTests(cdp) {
  const binary = findGatewayd();
  if (!binary) {
    if (process.env.E2E_REQUIRE_REAL === '1') {
      throw new Error('E2E_REQUIRE_REAL=1 但未找到 gatewayd，请先 cargo build -p gatewayd 或设置 GATEWAYD_BIN');
    }
    console.log('SKIP  真实 gatewayd 完整页面 e2e（未找到 gatewayd，可设置 GATEWAYD_BIN 或 cargo build -p gatewayd）');
    return [];
  }
  let gw = null;
  const results = [];
  const check = (name, fn) => {
    try { fn(); results.push({ name, ok: true }); console.log('PASS  ' + name); }
    catch (e) { results.push({ name, ok: false, error: e.message }); console.error('FAIL  ' + name + ' :: ' + e.message); process.exitCode = 1; }
  };
  try {
    gw = await spawnRealGateway(binary);
    const loginRes = await fetch(gw.baseUrl + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin' }),
    });
    if (!loginRes.ok) throw new Error('真实 gatewayd 登录失败：status=' + loginRes.status);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    const cookiePair = setCookie.split(';')[0] || '';
    const eq = cookiePair.indexOf('=');
    if (eq <= 0) throw new Error('真实 gatewayd 登录未返回会话 Cookie：' + setCookie.slice(0, 120));
    await cdp.send('Network.enable');
    await cdp.send('Network.setCookie', {
      name: cookiePair.slice(0, eq), value: cookiePair.slice(eq + 1), url: gw.baseUrl, path: '/',
    });
    cdp.pageErrors.length = 0;
    cdp.consoleErrors.length = 0;
    await cdp.send('Page.navigate', { url: gw.baseUrl + '/?api=live' });
    const evalJs = (code) => cdp.evaluate(code);
    let ready = false;
    for (let i = 0; i < 150; i++) {
      try {
        ready = await evalJs("typeof GwLiveBridge !== 'undefined' && !!(window.__GwLiveState && window.__GwLiveState.ready)");
        if (ready) break;
      } catch (e) { /* 页面加载中 */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!ready) throw new Error('真实 gatewayd 页面未完成 live 初始化');
    await new Promise((r) => setTimeout(r, 300));
    const info = await evalJs(`(function(){
      var mask = document.getElementById('loginMask');
      return {
        mode: document.documentElement.dataset.apiMode,
        loginHidden: !mask || mask.hidden === true,
        btnCollect: !!document.getElementById('btnCollect'),
        btnLiveRefresh: !!document.getElementById('btnLiveRefresh'),
        pointRows: document.querySelectorAll('#pointRows tr').length,
        revision: window.__GwLiveState && window.__GwLiveState.remoteCfg ? window.__GwLiveState.remoteCfg.revision : null
      };
    })()`);
    check('真实 gatewayd 完整页面：登录态恢复、live 初始化、真实点位表渲染', () => {
      if (info.mode !== 'live') throw new Error('未进入 live 模式：' + info.mode);
      if (!info.loginHidden) throw new Error('真实登录态下登录遮罩未隐藏');
      if (!info.btnCollect || !info.btnLiveRefresh) throw new Error('顶部采集/刷新控件缺失');
      if (!(info.pointRows >= 2)) throw new Error('真实配置点位未渲染：' + info.pointRows);
      if (info.revision === null) throw new Error('未加载真实 /api/config');
    });
    check('真实 gatewayd 页面运行期无未捕获异常 / console.error', () => {
      if (cdp.pageErrors.length) throw new Error('页面异常：' + cdp.pageErrors.join('; '));
      if (cdp.consoleErrors.length) throw new Error('console.error：' + cdp.consoleErrors.join('; '));
    });
  } catch (err) {
    console.error('FAIL  真实 gatewayd 完整页面 e2e :: ' + (err && err.message ? err.message : err));
    process.exitCode = 1;
  } finally {
    await cleanupRealGateway(gw);
  }
  return results;
}

async function main() {
  const chromePath = findChrome();
  if (!chromePath) {
    console.error('未找到 Chromium/Chrome，可用 CHROME_PATH 指定可执行文件');
    process.exit(1);
  }
  const server = await startServer();
  const port = server.address().port;
  const url = 'http://127.0.0.1:' + port + '/__harness.html';
  let chrome = null;
  try {
    chrome = await launchChrome(chromePath, url);
    const cdp = await createCdp(chrome.target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    const results = await runTests(cdp, 'http://127.0.0.1:' + port);
    cdp.ws.close();
    const failed = results.filter((r) => !r.ok).length;
    console.log('\n浏览器 e2e 完成：' + (results.length - failed) + '/' + results.length + ' 通过');
  } finally {
    if (chrome) {
      try { chrome.proc.kill(); } catch (e) {}
      try { fs.rmSync(chrome.tmpDir, { recursive: true, force: true }); } catch (e) {}
    }
    server.close();
  }
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
