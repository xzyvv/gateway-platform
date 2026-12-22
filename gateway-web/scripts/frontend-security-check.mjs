/**
 * 前端安全与数据回写专项回归（第 1 轮）：不依赖 npm 包，Node 18+ 直接运行。
 *
 * 覆盖：
 *   1. api-client：Bearer 注入、401 清除 token / 派发 unauthorized、登录 401 不误清、
 *      validateConfig 仅发送 config、writePoints 幂等参数、live WS 子协议携带 token 且重连后恢复心跳；
 *   2. login：退出登录清 token → 派发 gw:logout → 写入退出提示并整页刷新；刷新后登录页读取并消费提示；
 *   3. CSV 公式注入防护：csvSafeCell 与后端 csv_field 同口径，且历史 / 点位 / 日志三处导出均复用；
 *   4. 源码级回归守卫：北向预设凭据剥离含 header、预览遮罩 header/user、写入结果未知与幂等键复用、
 *      退出登录清理实时状态、改密后重建 WS、整包序列化覆盖最新报警规则。
 *
 * 用法：node gateway-web/scripts/frontend-security-check.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const JS_DIR = path.resolve(HERE, '..', 'js');
const read = (name) => fs.readFileSync(path.join(JS_DIR, name), 'utf8');

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name} :: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name} :: ${e && e.message ? e.message : e}`);
    process.exitCode = 1;
  }
}

function createTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    timers,
    setTimeout(fn, ms) { const id = nextId++; timers.set(id, { fn, ms, kind: 'timeout' }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, ms) { const id = nextId++; timers.set(id, { fn, ms, kind: 'interval' }); return id; },
    clearInterval(id) { timers.delete(id); },
    runTimeouts() {
      const list = [...timers.entries()].filter(([, t]) => t.kind === 'timeout');
      list.forEach(([id, t]) => { timers.delete(id); t.fn(); });
      return list.length;
    },
    intervals() { return [...timers.values()].filter((t) => t.kind === 'interval'); },
  };
}

function jsonResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    blob: async () => ({ fakeBlob: true }),
    headers: { forEach() {} },
  };
}

function makeEventTarget() {
  const listeners = new Map();
  const events = [];
  return {
    events,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      events.push(ev);
      (listeners.get(ev.type) || []).slice().forEach((fn) => fn(ev));
      return true;
    },
  };
}

/* ---------- 1. api-client.js ---------- */
async function testApiClient() {
  const timers = createTimers();
  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  /* 模拟旧版本遗留的主 token：脚本加载时必须无条件清除 */
  storage.set('gateway_api_token', 'legacy-token');
  class FakeWebSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.readyState = 0;
      this.sent = [];
      FakeWebSocket.instances.push(this);
    }
    send(data) { this.sent.push(data); }
    close() {
      this.readyState = 3;
      if (this.onclose) this.onclose({ code: 1006, reason: 'fake close' });
    }
  }
  FakeWebSocket.instances = [];
  class FakeCustomEvent {
    constructor(type, init) { this.type = type; this.detail = init && init.detail; }
  }
  const et = makeEventTarget();
  const sandbox = {
    console,
    URL, URLSearchParams, AbortController,
    CustomEvent: FakeCustomEvent,
    localStorage,
    location: { protocol: 'http:', href: 'http://127.0.0.1:8080/', search: '' },
    document: {
      documentElement: { dataset: {}, classList: { toggle() {}, add() {}, remove() {} } },
      getElementById: () => null,
    },
    WebSocket: FakeWebSocket,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    addEventListener: et.addEventListener,
    dispatchEvent: et.dispatchEvent,
    fetch: async () => { throw new Error('unexpected fetch'); },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(read('api-client.js'), ctx, { filename: 'api-client.js' });
  const GwApi = sandbox.GwApi;
  const GwRealtime = sandbox.GwRealtime;
  assert.ok(GwApi && GwRealtime, 'api-client 未导出 GwApi/GwRealtime');
  assert.equal(GwApi.mode, 'live');
  assert.equal(localStorage.getItem('gateway_api_token'), null, '启动时应清除遗留 localStorage token');

  let lastFetch = null;
  const flush = async () => { for (let i = 0; i < 24; i++) await Promise.resolve(); };
  async function loginSession(csrf) {
    sandbox.fetch = async (url, init) => {
      lastFetch = { url, init };
      return jsonResponse(200, { username: 'admin', role: 'admin', csrf_token: csrf || 'csrf-1', using_default_password: true, expires_in_secs: 43200 });
    };
    return GwApi.login('admin', 'secret');
  }
  function ticketFetch(ticket) {
    return async (url, init) => {
      lastFetch = { url, init };
      if (String(url).includes('/auth/ws-ticket')) {
        return jsonResponse(200, { code: 0, message: 'success', data: { ticket: ticket, expires_in_secs: 60 } });
      }
      return jsonResponse(200, { code: 0, message: 'success', data: {} });
    };
  }

  await checkAsync('api-client：登录仅保存内存会话/CSRF，不写 localStorage、不依赖响应 token', async () => {
    const data = await loginSession('csrf-1');
    assert.equal(localStorage.getItem('gateway_api_token'), null);
    assert.equal(GwApi.isAuthenticated, true);
    assert.equal(GwApi.csrfToken, 'csrf-1');
    assert.equal(data.username, 'admin');
    assert.deepEqual(JSON.parse(lastFetch.init.body), { username: 'admin', password: 'secret' });
    assert.equal(lastFetch.init.credentials, 'same-origin');
  });

  await checkAsync('api-client：请求不再带 Authorization，写请求附带 X-CSRF-Token', async () => {
    sandbox.fetch = async (url, init) => {
      lastFetch = { url, init };
      return jsonResponse(200, { code: 0, message: 'success', data: { revision: 7, buses: [] } });
    };
    const cfg = await GwApi.getConfig();
    assert.equal(lastFetch.init.headers.Authorization, undefined, '不应再发送 Bearer 主 token');
    assert.equal(lastFetch.init.headers['X-CSRF-Token'], undefined, 'GET 不应附带 CSRF Token');
    assert.equal(lastFetch.init.credentials, 'same-origin');
    assert.equal(cfg.revision, 7);
    assert.equal(GwApi.revision, 7);

    await GwApi.saveConfig({ buses: [], points: [] });
    assert.equal(lastFetch.init.method, 'POST');
    assert.equal(lastFetch.init.headers['X-CSRF-Token'], 'csrf-1');
    assert.equal(lastFetch.init.headers.Authorization, undefined);
  });

  await checkAsync('api-client：validateConfig 只发送 config 字段', async () => {
    sandbox.fetch = async (url, init) => {
      lastFetch = { url, init };
      return jsonResponse(200, { code: 0, message: 'success', data: { valid: true } });
    };
    await GwApi.validateConfig({ buses: [], points: [] }, ['stale-template']);
    const body = JSON.parse(lastFetch.init.body);
    assert.deepEqual(Object.keys(body), ['config']);
    assert.deepEqual(body.config, { buses: [], points: [] });
  });

  await checkAsync('api-client：writePoints 透传 operator 与 idempotency_key', async () => {
    sandbox.fetch = async (url, init) => {
      lastFetch = { url, init };
      return jsonResponse(200, { code: 0, message: 'success', data: { status: 'ok', total: 1, succeeded: 1, failed: 0, uncertain: 0, retryable: false, results: [] } });
    };
    await GwApi.writePoints([{ id: 'p1', value: '3.5' }], 'op', 'key-1');
    assert.equal(lastFetch.url, '/api/point-tools/write');
    assert.deepEqual(JSON.parse(lastFetch.init.body), {
      writes: [{ id: 'p1', value: 3.5 }], operator: 'op', idempotency_key: 'key-1',
    });
  });

  await checkAsync('api-client：401 清空内存会话并派发 gw:unauthorized（JSON / 文本 / 下载）', async () => {
    sandbox.fetch = async () => jsonResponse(401, { code: 8000, message: 'invalid api token' });
    await loginSession('csrf-exp');
    et.events.length = 0;
    sandbox.fetch = async () => jsonResponse(401, { code: 8000, message: 'invalid api token' });
    await assert.rejects(() => GwApi.getConfig(), (e) => e.status === 401);
    assert.equal(GwApi.isAuthenticated, false);
    assert.equal(GwApi.csrfToken, '');
    assert.equal(et.events.filter((e) => e.type === 'gw:unauthorized').length, 1);

    await loginSession('csrf-text');
    et.events.length = 0;
    sandbox.fetch = async () => jsonResponse(401, { code: 8000, message: 'invalid api token' });
    await assert.rejects(() => GwApi.getLogTail(10));
    assert.equal(GwApi.isAuthenticated, false);
    assert.equal(GwApi.csrfToken, '');
    assert.equal(et.events.filter((e) => e.type === 'gw:unauthorized').length, 1);

    await loginSession('csrf-blob');
    et.events.length = 0;
    sandbox.fetch = async () => ({ status: 401, ok: false, json: async () => ({}), text: async () => '', headers: { forEach() {} } });
    await assert.rejects(() => GwApi.exportHistoryCsv({ point_id: 'p' }));
    assert.equal(GwApi.isAuthenticated, false);
    assert.equal(GwApi.csrfToken, '');
    assert.equal(et.events.filter((e) => e.type === 'gw:unauthorized').length, 1);
  });

  await checkAsync('api-client：登录接口 401 不清理已有会话也不派发 unauthorized', async () => {
    await loginSession('csrf-keep');
    et.events.length = 0;
    sandbox.fetch = async () => jsonResponse(401, { code: 8001, message: 'invalid credentials' });
    await assert.rejects(() => GwApi.login('admin', 'bad'));
    assert.equal(GwApi.isAuthenticated, true);
    assert.equal(GwApi.csrfToken, 'csrf-keep');
    assert.equal(et.events.filter((e) => e.type === 'gw:unauthorized').length, 0);
  });

  await checkAsync('api-client：live WS 先换一次性 ws-ticket（gw-ticket 子协议），重连后恢复心跳定时器', async () => {
    FakeWebSocket.instances = [];
    await loginSession('csrf-ws');
    sandbox.fetch = ticketFetch('tk-live-1');
    const origFetch = sandbox.fetch;
    let ticketSeq = 0;
    sandbox.fetch = async (url, init) => {
      lastFetch = { url, init };
      if (String(url).includes('/auth/ws-ticket')) {
        ticketSeq++;
        return jsonResponse(200, { code: 0, message: 'success', data: { ticket: 'tk-live-' + ticketSeq, expires_in_secs: 60 } });
      }
      return jsonResponse(200, { code: 0, message: 'success', data: {} });
    };
    void origFetch;
    const statuses = [];
    const ctl = GwRealtime.connect({
      onStatus: (s) => statuses.push(s),
      onError: (e) => { throw e; },
      onBatch() {},
    }, { topics: ['point'] });
    await flush();
    const ws1 = FakeWebSocket.instances[0];
    assert.ok(ws1, '未创建 WS');
    assert.equal(Array.from(ws1.protocols || []).join(','), 'gw-ticket.tk-live-1', '必须用一次性 ws-ticket 子协议握手');
    assert.equal(lastFetch.url, '/api/auth/ws-ticket', '握手前应请求 ws-ticket');
    assert.equal(lastFetch.init.method, 'POST');
    assert.equal(lastFetch.init.headers['X-CSRF-Token'], 'csrf-ws', 'ws-ticket 写请求应带 CSRF 头');
    assert.equal(timers.intervals().length, 0, 'WS 打开前不应建立心跳定时器');
    ws1.readyState = 1;
    ws1.onopen();
    assert.ok(statuses.includes('open'));
    assert.ok(timers.intervals().some((t) => t.ms === 20000), '打开后应启动 20s 心跳');
    ws1.readyState = 3;
    ws1.onclose();
    assert.equal(timers.intervals().length, 0, '断开后应清理心跳定时器');
    assert.equal(timers.runTimeouts(), 1, '应安排一次重连');
    await flush();
    const ws2 = FakeWebSocket.instances[1];
    assert.ok(ws2, '未重连创建 WS');
    assert.equal(Array.from(ws2.protocols || []).join(','), 'gw-ticket.tk-live-2', '每次重连都应换新 ticket');
    ws2.readyState = 1;
    ws2.onopen();
    assert.ok(timers.intervals().some((t) => t.ms === 20000), '重连成功后心跳必须恢复（原缺陷：只建一次）');
    ws2.onmessage({ data: JSON.stringify({ v: 1, seq: 1, type: 'hello', data: { heartbeatSec: 5 } }) });
    assert.ok(timers.intervals().some((t) => t.ms === 5000), 'hello 更新心跳周期后应重建定时器');
    ctl.close();
    assert.equal(timers.intervals().length, 0, '关闭后不应残留心跳定时器');
  });

  await checkAsync('api-client：诊断日志 WS 使用一次性 ws-ticket 子协议', async () => {
    FakeWebSocket.instances = [];
    await loginSession('csrf-log');
    sandbox.fetch = ticketFetch('tk-log-1');
    const errs = [];
    const ctl = GwApi.connectLogStream({ onError: (e) => errs.push(e) });
    assert.equal(errs.length, 0, '已登录时不应报未登录');
    await flush();
    const ws = FakeWebSocket.instances[0];
    assert.ok(ws, '未创建日志 WS');
    assert.equal(Array.from(ws.protocols || []).join(','), 'gw-ticket.tk-log-1', '日志流应使用一次性 ws-ticket 子协议');
    ctl.close();
  });

  await checkAsync('api-client：ws-ticket 获取失败时不创建 WS 并回调 onError', async () => {
    FakeWebSocket.instances = [];
    await loginSession('csrf-fail');
    sandbox.fetch = async () => jsonResponse(403, { code: 8008, message: 'viewer role is read-only' });
    const errs = [];
    const ctl = GwApi.connectLogStream({ onError: (e) => errs.push(e) });
    await flush();
    assert.equal(FakeWebSocket.instances.length, 0, '取票失败不得建立 WS');
    assert.ok(errs.length >= 1, '应回调 onError');
    ctl.close();
  });

  await checkAsync('api-client：会话失效后不再自动重连 WS / 日志流', async () => {
    FakeWebSocket.instances = [];
    sandbox.fetch = async () => jsonResponse(401, { code: 8000, message: 'invalid api token' });
    await assert.rejects(() => GwApi.whoami(), (e) => e.status === 401);
    const ctl = GwRealtime.connect({ onStatus() {}, onError() {}, onBatch() {} }, { topics: ['point'] });
    await flush();
    assert.equal(FakeWebSocket.instances.length, 0, '未认证状态不应建立实时 WS');
    ctl.close();
    const errs = [];
    const logCtl = GwApi.connectLogStream({ onError: (e) => errs.push(e) });
    assert.equal(FakeWebSocket.instances.length, 0, '未认证状态不应建立日志 WS');
    assert.ok(errs.length >= 1, '未认证应回调 onError');
    logCtl.close();
  });
}

/* ---------- 2. login.js ---------- */
async function testLoginLogout() {
  const els = new Map();
  function makeEl(id) {
    const listeners = {};
    return {
      id, hidden: false, disabled: false, value: '', textContent: '',
      attributes: {},
      focus() {},
      setAttribute(k, v) { this.attributes[k] = v; },
      addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
      listeners,
    };
  }
  ['loginMask', 'loginForm', 'loginUser', 'loginPass', 'loginErr', 'loginBtn', 'loginSub', 'btnLogout']
    .forEach((id) => els.set(id, makeEl(id)));
  const storage = new Map();
  const sessionStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  const et = makeEventTarget();
  class FakeCustomEvent {
    constructor(type, init) { this.type = type; this.detail = init && init.detail; }
  }
  let reloads = 0;
  let domReady = null;
  const GwApiMock = {
    mode: 'live', logoutCalls: 0, whoamiCalls: 0, whoamiFails: true,
    async logout() { this.logoutCalls++; return { ok: true }; },
    async login() { return { username: 'admin', csrf_token: 'csrf' }; },
    async whoami() {
      this.whoamiCalls++;
      if (this.whoamiFails) { const e = new Error('401'); e.status = 401; throw e; }
      return { username: 'admin', csrf_token: 'csrf' };
    },
  };
  const sandbox = {
    console,
    CustomEvent: FakeCustomEvent,
    sessionStorage,
    setTimeout: (fn) => { return 0; },
    document: {
      readyState: 'loading',
      getElementById: (id) => els.get(id) || null,
      addEventListener(type, fn) { if (type === 'DOMContentLoaded') domReady = fn; },
    },
    location: { reload() { reloads++; } },
    addEventListener: et.addEventListener,
    dispatchEvent: et.dispatchEvent,
    GwApi: GwApiMock,
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(read('login.js'), ctx, { filename: 'login.js' });
  const GwAuth = sandbox.GwAuth;
  assert.ok(GwAuth, 'login.js 未导出 GwAuth');

  await checkAsync('login：退出登录调用服务端登出、派发 gw:logout、写退出提示并整页刷新', async () => {
    et.events.length = 0;
    await GwAuth.logout();
    assert.equal(GwApiMock.logoutCalls, 1);
    assert.equal(et.events.filter((e) => e.type === 'gw:logout').length, 1);
    assert.equal(sessionStorage.getItem('gwLogoutNotice'), '已退出登录，请重新登录');
    assert.equal(reloads, 1, '退出后应刷新页面清除内存/DOM 与旧连接');
    assert.equal(els.get('btnLogout').disabled, true);
  });

  await checkAsync('login：刷新后 whoami 失败（无会话）显示登录层并消费退出提示', async () => {
    assert.equal(typeof domReady, 'function');
    domReady();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(GwApiMock.whoamiCalls, 1, '启动应通过 whoami 探测 HttpOnly 会话');
    assert.equal(els.get('loginMask').hidden, false);
    assert.equal(els.get('loginSub').textContent, '已退出登录，请重新登录');
    assert.equal(sessionStorage.getItem('gwLogoutNotice'), null);
  });

  await checkAsync('login：刷新后 whoami 成功（Cookie 会话有效）直接进入工作台并派发 gw:login', async () => {
    const et2 = makeEventTarget();
    let ready2 = null;
    const els2 = new Map();
    ['loginMask', 'loginForm', 'loginUser', 'loginPass', 'loginErr', 'loginBtn', 'loginSub', 'btnLogout']
      .forEach((id) => els2.set(id, makeEl(id)));
    const api2 = { mode: 'live', whoamiCalls: 0, async whoami() { this.whoamiCalls++; return { username: 'admin', csrf_token: 'c' }; } };
    const sandbox2 = {
      console,
      CustomEvent: FakeCustomEvent,
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      setTimeout: () => 0,
      document: {
        readyState: 'loading',
        getElementById: (id) => els2.get(id) || null,
        addEventListener(type, fn) { if (type === 'DOMContentLoaded') ready2 = fn; },
      },
      location: { reload() {} },
      addEventListener: et2.addEventListener,
      dispatchEvent: et2.dispatchEvent,
      GwApi: api2,
    };
    sandbox2.window = sandbox2;
    const ctx2 = vm.createContext(sandbox2);
    vm.runInContext(read('login.js'), ctx2, { filename: 'login.js#boot-success' });
    ready2();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(api2.whoamiCalls, 1, '刷新后必须依赖 Cookie 会话调用 whoami');
    assert.equal(et2.events.filter((e) => e.type === 'gw:login').length, 1, 'whoami 成功应派发 gw:login');
    assert.equal(els2.get('btnLogout').hidden, false, '登录后应显示退出登录按钮');
  });
}

/* ---------- 3. CSV 公式注入防护 ---------- */
function testCsvGuard() {
  const coreSrc = read('core.js');
  const start = coreSrc.indexOf('const CSV_PLAIN_NUM_RE');
  const fnStart = coreSrc.indexOf('function csvSafeCell', start);
  const fnEnd = coreSrc.indexOf('\n}', fnStart);
  assert.ok(start >= 0 && fnStart >= 0 && fnEnd > fnStart, 'core.js 中未找到 csvSafeCell');
  const snippet = coreSrc.slice(start, fnEnd + 2) + '\n;globalThis.__csvSafeCell = csvSafeCell;';
  const ctx = vm.createContext({});
  vm.runInContext(snippet, ctx, { filename: 'core.js#csvSafeCell' });
  const csvSafeCell = ctx.__csvSafeCell;
  check('csvSafeCell：公式前缀（含前导空白/Tab）加单引号防护', () => {
    assert.equal(csvSafeCell('=cmd'), '"\'=cmd"');
    assert.equal(csvSafeCell('+1+1'), '"\'+1+1"');
    assert.equal(csvSafeCell('-1+1'), '"\'-1+1"');
    assert.equal(csvSafeCell('@SUM(A1)'), '"\'@SUM(A1)"');
    assert.equal(csvSafeCell(' =1+1'), '"\' =1+1"');
    assert.equal(csvSafeCell('\t=1+1'), '"\'\\t=1+1"'.replace('\\t', '\t'));
  });
  check('csvSafeCell：纯数字（含负数）保持原样，引号按 CSV 规则翻倍', () => {
    assert.equal(csvSafeCell(-12.5), '"-12.5"');
    assert.equal(csvSafeCell('-12.5'), '"-12.5"');
    assert.equal(csvSafeCell('p1'), '"p1"');
    assert.equal(csvSafeCell('a,b'), '"a,b"');
    assert.equal(csvSafeCell('a"b'), '"a""b"');
    assert.equal(csvSafeCell(null), '""');
  });
  check('三处前端 CSV 导出统一使用 csvSafeCell', () => {
    assert.ok(read('history.js').includes('const cell = v => csvSafeCell(v);'), 'history.js 未使用 csvSafeCell');
    assert.ok(read('point-drawer.js').includes('const cell = v => csvSafeCell(v);'), 'point-drawer.js 未使用 csvSafeCell');
    assert.ok(read('log-rest.js').includes('const q = v => csvSafeCell(v);'), 'log-rest.js 未使用 csvSafeCell');
  });
}

/* ---------- 4. 源码级回归守卫 ---------- */
function testSourceGuards() {
  check('forward：预设凭据剥离包含 header，预览遮罩 user/pass/token/header', () => {
    const fw = read('forward.js');
    assert.ok(/const FW_PRESET_STRIP = \[[^\]]*'header'[^\]]*\];/.test(fw), 'FW_PRESET_STRIP 缺少 header');
    assert.ok(fw.includes("const secretKeys = ['user', 'pass', 'token', 'header'];"), '预设预览未遮罩全部凭据字段');
    assert.ok(fw.includes('keepRedactedSecrets'), 'live 预设未保留脱敏占位回传');
    assert.ok(fw.includes("vals.token !== FW_REDACTED_SECRET"), 'Webhook Basic 校验未放行后端脱敏占位');
    assert.ok(read('live-bridge.js').includes('keepRedactedSecrets: true'), 'buildModel 加载自定义预设未启用脱敏占位保留');
  });
  check('live-bridge：结果未知/超时按 uncertain 处理并复用未完结写入的幂等键', () => {
    const lb = read('live-bridge.js');
    assert.ok(lb.includes('pendingWriteKey(writes, operator)'), '未复用幂等键');
    assert.ok(lb.includes("code === 'E_TIMEOUT' || code === 'E_NETWORK'"), '超时/网络错误未按结果未知处理');
    assert.ok(lb.includes('state.writePending = null'), '未在明确成功后清空幂等键');
    assert.ok(lb.includes('reconnectLiveStreams'), '未提供改密后重建 WS 入口');
  });
  check('live-bridge：退出登录清理实时状态与缓存，整包保存覆盖最新报警规则', () => {
    const lb = read('live-bridge.js');
    assert.ok(lb.includes("addEventListener('gw:logout'"), '未监听 gw:logout');
    assert.ok(lb.includes('function clearSensitiveState()'), '未清理退出后的敏感缓存');
    assert.ok(lb.includes('remote.alarm_rules = alarmRules.map'), '整包序列化未覆盖最新报警规则');
  });
  check('CSP 零内联样式：workbench 与全部前端脚本无 style 属性/cssText', () => {
    const webRoot = path.resolve(HERE, '..');
    const html = fs.readFileSync(path.join(webRoot, 'workbench-ui.html'), 'utf8');
    assert.ok(!/\sstyle\s*=/.test(html), 'workbench-ui.html 仍含内联 style 属性');
    assert.ok(!/cssText/.test(html), 'workbench-ui.html 仍含 cssText');
    for (const f of fs.readdirSync(JS_DIR).filter((n) => n.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(JS_DIR, f), 'utf8');
      assert.ok(!/\sstyle\s*=\s*["']/.test(src), `${f} 仍含内联 style 属性`);
      assert.ok(!/\.style\.cssText|setAttribute\(\s*['"]style['"]/.test(src), `${f} 仍含 cssText/setAttribute(style)`);
    }
    const core = read('core.js');
    assert.ok(core.includes('function gwHydrateStyles'), '缺少 CSP 动态样式水合函数');
  });
  check('system：改密轮换 token 后重建实时/日志连接', () => {
    const sys = read('system.js');
    assert.ok(sys.includes('GwLiveBridge.reconnectLiveStreams()'), '改密后未重建实时连接');
  });
  check('config-io：数据类型下拉 option 值转义', () => {
    const cio = read('config-io.js');
    assert.ok(cio.includes("opts.map(v => `<option>${escHtml(v)}</option>`)"), 'option 未转义');
  });
  check('全协议内置空模板齐备（新建设备 live 套用不报模板不存在）', () => {
    const fw = read('live-bridge.js');
    assert.ok(fw.includes("return '空模板_' + String(proto || '').toUpperCase();"), 'emptyTemplateName 规则已变化');
    const protoToName = {
      modbus: '空模板_Modbus', dlt645: '空模板_DLT645', cjt188: '空模板_CJT188',
      iec101: '空模板_IEC101', iec104: '空模板_IEC104', bacnet: '空模板_BACNET',
      s7comm: '空模板_S7COMM', mc: '空模板_MC', opcua: '空模板_OPCUA',
    };
    const dir = path.resolve(HERE, '..', '..', 'templates', 'builtin');
    const loaded = new Map();
    fs.readdirSync(dir).filter((f) => f.endsWith('.json')).forEach((f) => {
      try {
        const t = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (t && t.name) loaded.set(t.name, t);
      } catch { /* 非法 JSON 由后端/回归脚本拦住 */ }
    });
    Object.entries(protoToName).forEach(([proto, name]) => {
      const tpl = loaded.get(name);
      assert.ok(tpl, `${proto} 缺少内置空模板 ${name}`);
      assert.equal(String(tpl.protocol).toLowerCase(), proto, `${name} 协议不匹配`);
      assert.ok(Array.isArray(tpl.points) && tpl.points.length === 0, `${name} 必须是空模板`);
    });
  });
}

/* ---------- 3b. 点位 / 虚拟点位 ID 全局唯一（live） ---------- */
function testIdUniqueness() {
  function extractFn(src, name) {
    const start = src.indexOf('function ' + name + '(');
    const end = src.indexOf('\n}', start);
    assert.ok(start >= 0 && end > start, `未找到函数 ${name}`);
    return src.slice(start, end + 2);
  }
  const snippet = extractFn(read('model.js'), 'nextPid') + '\n' + extractFn(read('point-drawer.js'), 'checkPid')
    + '\n;globalThis.__nextPid = nextPid; globalThis.__checkPid = checkPid;';
  const ctx = vm.createContext({
    GwApi: { mode: 'live' },
    devicePoints: {
      devA: [{ pid: 'P01', name: 'a1' }],
      devB: [{ pid: 'P02', name: 'b1' }],
      __virtual__: [{ pid: 'vp_1', name: 'v', virt: true }],
    },
  });
  vm.runInContext(snippet, ctx, { filename: 'id-uniqueness.js' });
  check('nextPid：live 跨全部设备与虚拟点位分配全局唯一编号', () => {
    assert.equal(ctx.__nextPid('devB'), 'P03');
    ctx.GwApi.mode = 'mock';
    assert.equal(ctx.__nextPid('devB'), 'P01', 'mock 保持设备内编号行为');
    ctx.GwApi.mode = 'live';
  });
  check('checkPid：live 拒绝与其它设备/虚拟点位重复的 ID，编辑自身放行', () => {
    assert.ok(ctx.__checkPid('devB', 'P01', null).includes('全局 ID 空间'));
    assert.ok(ctx.__checkPid('devB', 'vp_1', null).length > 0);
    assert.equal(ctx.__checkPid('devB', 'P09', null), '');
    assert.equal(ctx.__checkPid('devB', 'P02', ctx.devicePoints.devB[0]), '');
  });
}

/* ---------- 3c. 概览通道健康映射（第 2 轮） ---------- */
function testOverviewHealthMapping() {
  check('overview：健康总线按 port_name 建索引，不再用 bus-load 冒充健康记录', () => {
    const ov = read('overview.js');
    assert.ok(ov.includes('b.port_name'), '健康总线映射未使用 port_name');
    const m = /const chHealthEntry = chId => live\s*\?\s*\(([^;]*)\)\s*:\s*null;/.exec(ov);
    assert.ok(m, '未找到 chHealthEntry');
    assert.ok(m[1].includes('healthBusMap.get(chId)') && m[1].includes('healthBusMap.get(chBusDisplayKey(chId))'), '未优先按通道 key 查健康记录');
    assert.ok(!m[1].includes('busLoadMap'), 'chHealthEntry 仍回退到无健康字段的 bus-load');
  });
  check('live-bridge：写入回执目标值取提交值（失败条目无 value 也不显示 —）', () => {
    const lb = read('live-bridge.js');
    assert.ok(lb.includes('targets[i].writeValue = num'), '未记录提交目标值');
    assert.ok(lb.includes('(t && t.writeValue !== undefined) ? asText(t.writeValue)'), '回执表未使用提交目标值');
  });
}

await testApiClient();
await testLoginLogout();
testCsvGuard();
testIdUniqueness();
testOverviewHealthMapping();
testSourceGuards();

if (process.exitCode) {
  console.error(`\nFRONTEND SECURITY CHECK FAILED (${passed} passed)`);
} else {
  console.log(`\nFRONTEND SECURITY CHECK OK (${passed} checks)`);
}
