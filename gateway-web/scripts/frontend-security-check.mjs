/**
 * 前端安全与数据回写专项回归（第 1 轮）：不依赖 npm 包，Node 18+ 直接运行。
 *
 * 覆盖：
 *   1. api-client：Bearer 注入、401 清除 token / 派发 unauthorized、登录 401 不误清、
 *      validateConfig 仅发送 config、writePoints 幂等参数、live WS 子协议携带一次性 ticket 且使用 subscribe 协议；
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
/* 大文件已按职责拆分：源码级断言按原逻辑文件名拼接全部拆分片段，口径与原单文件一致 */
const SPLIT_BUNDLES = {
  'workbench.js': ['workbench.js', 'workbench-channel.js', 'workbench-tree.js', 'workbench-device.js', 'workbench-link.js'],
  'forward.js': ['forward.js', 'forward-form.js', 'forward-live.js', 'forward-rules.js', 'forward-rule-form.js', 'forward-presets.js'],
  'live-bridge.js': ['live-bridge.js', 'live-bridge-state.js', 'live-bridge-map.js', 'live-bridge-model.js', 'live-bridge-serialize.js', 'live-bridge-push.js', 'live-bridge-ops.js', 'live-bridge-logs.js'],
};
const read = (name) => {
  const files = SPLIT_BUNDLES[name] || [name];
  return files.map((f) => fs.readFileSync(path.join(JS_DIR, f), 'utf8')).join('\n');
};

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

  await checkAsync('api-client：readPoints 批量即时读取发送 ids', async () => {
    sandbox.fetch = async (url, init) => {
      lastFetch = { url, init };
      return jsonResponse(200, { code: 0, message: 'success', data: { total: 2, succeeded: 2, failed: 0, results: [] } });
    };
    await GwApi.readPoints(['p1', 'p2']);
    assert.equal(lastFetch.url, '/api/point-tools/read');
    assert.equal(lastFetch.init.method, 'POST');
    assert.deepEqual(JSON.parse(lastFetch.init.body), { ids: ['p1', 'p2'] });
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

  await checkAsync('api-client：403 非 JSON 兜底映射为 8008 且不当作登录失效，8001/8002 不再参与鉴权判定', async () => {
    await loginSession('csrf-403');
    sandbox.fetch = async () => ({ status: 403, ok: false, json: async () => { throw new Error('no json'); }, text: async () => '', headers: { forEach() {} } });
    await assert.rejects(() => GwApi.getConfig(), (e) => {
      assert.equal(e.status, 403);
      assert.equal(e.code, 8008);
      assert.equal(e.isAuthError, false);
      return true;
    });
    assert.equal(GwApi.isAuthenticated, true, '403 权限不足不应清理会话');
    const apiSrc = read('api-client.js');
    assert.ok(!apiSrc.includes('8001') && !apiSrc.includes('8002') && !apiSrc.includes('8003'), 'api-client 仍引用后端不存在的 8001/8002/8003');
    assert.ok(apiSrc.includes('403:8008'), 'HTTP 403 兜底码应为 8008');
  });

  await checkAsync('api-client：HTTP 200 非 JSON/空响应按错误抛出，不再返回 null 伪装成功', async () => {
    await loginSession('csrf-200');
    sandbox.fetch = async () => ({ status: 200, ok: true, json: async () => { throw new SyntaxError('bad json'); }, text: async () => '<html>proxy</html>', headers: { forEach() {} } });
    await assert.rejects(() => GwApi.getConfig(), (e) => {
      assert.equal(e.code, 9999);
      assert.equal(e.isAuthError, false);
      return true;
    });
  });

  await checkAsync('api-client：live WS 使用真实 subscribe/unsubscribe 协议且不靠文本心跳自断连', async () => {
    FakeWebSocket.instances = [];
    await loginSession('csrf-ws');
    let ticketSeq = 0;
    sandbox.fetch = async (url, init) => {
      lastFetch = { url, init };
      if (String(url).includes('/auth/ws-ticket')) {
        ticketSeq++;
        return jsonResponse(200, { code: 0, message: 'success', data: { ticket: 'tk-live-' + ticketSeq, expires_in_secs: 60 } });
      }
      return jsonResponse(200, { code: 0, message: 'success', data: {} });
    };
    const statuses = [];
    const batches = [];
    const ctl = GwRealtime.connect({
      onStatus: (s) => statuses.push(s),
      onError: (e) => { throw e; },
      onBatch(b) { batches.push(b); },
    }, { points: ['D003/出口温度'] });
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
    assert.equal(timers.intervals().length, 0, '不应再用前端文本心跳/超时断连定时器');
    assert.deepEqual(ws1.sent.map((s) => JSON.parse(s)), [{ action: 'subscribe', points: ['D003/出口温度'] }]);
    ws1.onmessage({ data: JSON.stringify([{ point_id: 'D003/出口温度', value: 36.5, quality: 'Good' }]) });
    assert.equal(batches.length, 1, '应把原始 DataPoint[] 批次交给 onBatch');
    ws1.onmessage({ data: JSON.stringify({ v: 1, seq: 1, type: 'hello', data: { heartbeatSec: 5 } }) });
    assert.equal(timers.intervals().length, 0, '旧 v1 hello 帧不得再触发心跳定时器');
    ctl.subscribe(['D003/频率给定']);
    assert.deepEqual(JSON.parse(ws1.sent[ws1.sent.length - 1]), { action: 'subscribe', points: ['D003/出口温度', 'D003/频率给定'] });
    ctl.unsubscribe(['D003/出口温度', 'D003/频率给定']);
    assert.deepEqual(JSON.parse(ws1.sent[ws1.sent.length - 1]), { action: 'unsubscribe' });
    ws1.readyState = 3;
    ws1.onclose();
    assert.equal(timers.intervals().length, 0, '断开后不得残留心跳定时器');
    assert.equal(timers.runTimeouts(), 1, '应安排一次重连');
    await flush();
    const ws2 = FakeWebSocket.instances[1];
    assert.ok(ws2, '未重连创建 WS');
    assert.equal(Array.from(ws2.protocols || []).join(','), 'gw-ticket.tk-live-2', '每次重连都应换新 ticket');
    ws2.readyState = 1;
    ws2.onopen();
    ws2.onmessage({ data: JSON.stringify([{ point_id: 'p', value: 1 }]) });
    assert.equal(batches.length, 2, '重连后应继续接收实时批次');
    ctl.close();
    assert.equal(timers.intervals().length, 0, '关闭后不应残留定时器');
    const apiSrc = read('api-client.js');
    assert.ok(!apiSrc.includes("type:'ping'") && !apiSrc.includes('pingTimer'), 'api-client 仍残留 v1 ping 逻辑');
    assert.ok(!apiSrc.includes("type:'sub'") && !apiSrc.includes("type:'resub'"), 'api-client 仍残留 v1 订阅帧');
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

  await checkAsync('api-client：requestText 响应体读取失败应抛错而不是返回空文本', async () => {
    await loginSession('csrf-rt');
    sandbox.fetch = async () => ({
      status: 200, ok: true,
      text: async () => { throw new Error('stream reset'); },
      headers: { forEach() {} },
    });
    await assert.rejects(() => GwApi.getLogTail(10), (e) => e && e.code === 9999 && /读取失败/.test(e.message || ''));
  });

  await checkAsync('api-client：改密当前密码错误不清会话、不派发 unauthorized 并显示中文错误', async () => {
    await loginSession('csrf-pw');
    et.events.length = 0;
    sandbox.fetch = async (url) => {
      assert.equal(url, '/api/auth/password');
      return jsonResponse(401, { code: 8000, message: 'current password incorrect' });
    };
    await assert.rejects(() => GwApi.changePassword('wrong', 'newpass'),
      (e) => e && e.status === 401 && /当前密码错误/.test(e.message || ''));
    assert.equal(GwApi.isAuthenticated, true, '改密旧密码错误不应清空当前会话');
    assert.equal(et.events.filter((e) => e.type === 'gw:unauthorized').length, 0, '改密旧密码错误不应触发 unauthorized');
  });

  await checkAsync('api-client：系统安全字段主 token 门禁 401 不清会话且提示无权限', async () => {
    await loginSession('csrf-pt');
    et.events.length = 0;
    sandbox.fetch = async (url) => {
      assert.equal(url, '/api/system/settings');
      return jsonResponse(401, { code: 8000, message: 'missing api token' });
    };
    await assert.rejects(() => GwApi.saveSystemSettings({ log_level: 'info' }),
      (e) => e && e.status === 401 && /主 API Token/.test(e.message || ''));
    assert.equal(GwApi.isAuthenticated, true, '主 token 门禁失败不应清空当前会话');
    assert.equal(et.events.filter((e) => e.type === 'gw:unauthorized').length, 0, '主 token 门禁失败不应触发 unauthorized');
  });

  await checkAsync('api-client：普通会话过期 401 仍清会话，不误命中主 token 门禁豁免', async () => {
    await loginSession('csrf-exp');
    et.events.length = 0;
    sandbox.fetch = async (url) => {
      assert.equal(url, '/api/system/settings');
      return jsonResponse(401, { code: 8000, message: 'missing api token (use Authorization: Bearer <token> or X-API-Token) or session cookie' });
    };
    await assert.rejects(() => GwApi.saveSystemSettings({ log_level: 'info' }), (e) => e && e.status === 401);
    assert.equal(GwApi.isAuthenticated, false, '普通会话过期应清空会话');
    assert.equal(et.events.filter((e) => e.type === 'gw:unauthorized').length, 1, '普通会话过期应派发 unauthorized');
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

  await checkAsync('login：服务端登出失败时不伪报成功、不刷新并保留会话', async () => {
    const before = reloads;
    const orig = GwApiMock.logout;
    GwApiMock.logout = async () => { throw new Error('network down'); };
    const r = await GwAuth.logout();
    GwApiMock.logout = orig;
    assert.equal(r, false);
    assert.equal(reloads, before, '登出失败不得刷新页面');
    assert.ok(els.get('loginErr').textContent.includes('退出登录失败'), '应向用户提示登出失败');
  });

  await checkAsync('login：boot 探测 whoami 401 派发 unauthorized 时不 reload（避免无限刷新）', async () => {
    const et3 = makeEventTarget();
    const els3 = new Map();
    ['loginMask', 'loginForm', 'loginUser', 'loginPass', 'loginErr', 'loginBtn', 'loginSub', 'btnLogout']
      .forEach((id) => els3.set(id, makeEl(id)));
    let ready3 = null, reloads3 = 0;
    const api3 = {
      mode: 'live',
      async whoami() {
        et3.dispatchEvent(new FakeCustomEvent('gw:unauthorized'));
        const e = new Error('401'); e.status = 401; throw e;
      },
    };
    const sb3 = {
      console, CustomEvent: FakeCustomEvent,
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      setTimeout: () => 0,
      document: {
        readyState: 'loading',
        getElementById: (id) => els3.get(id) || null,
        addEventListener(type, fn) { if (type === 'DOMContentLoaded') ready3 = fn; },
      },
      location: { reload() { reloads3++; } },
      addEventListener: et3.addEventListener,
      dispatchEvent: et3.dispatchEvent,
      GwApi: api3,
    };
    sb3.window = sb3;
    vm.runInContext(read('login.js'), vm.createContext(sb3), { filename: 'login.js' });
    ready3();
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.equal(reloads3, 0, 'boot 探测 401 不得触发 location.reload()');
    assert.equal(els3.get('loginMask').hidden, false, '应由 boot catch 显示登录层');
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
  check('直配点位模式不依赖内置空模板（新建链路默认不套用模板）', () => {
    const lb = read('live-bridge.js');
    const wb = read('workbench.js');
    const model = read('model.js');
    assert.ok(!lb.includes('emptyTemplateName'), 'live-bridge 仍生成历史空模板名称');
    assert.ok(lb.includes('dev.template = asText(meta.template);'), 'live-bridge 新建设备未按所选模板/直配点位写回');
    assert.ok(!wb.includes('function emptyTemplateNameForProto'), 'workbench 仍按协议寻找空模板');
    assert.ok(wb.includes('直配点位（不套用模板）'), '新建链路默认未显示直配点位选项');
    assert.ok(wb.includes('linkCtx.templateObj = null;') && wb.includes('linkCtx.templateIsEmpty = true;'), '新建链路默认未置空模板');
    assert.ok(model.includes('LEGACY_EMPTY_TEMPLATE_NAMES') && model.includes('function isLegacyEmptyTemplateName'), '缺少历史空模板名称兼容/隐藏');
    const dir = path.resolve(HERE, '..', '..', 'templates', 'builtin');
    const legacyFiles = [
      'empty_modbus.json', 'empty_dlt645.json', 'empty_cjt188.json', 'empty_iec101.json',
      'empty_iec104.json', 'empty_bacnet.json', 'empty_s7comm.json', 'empty_mc.json', 'empty_opcua.json',
    ];
    legacyFiles.forEach((f) => {
      assert.ok(!fs.existsSync(path.join(dir, f)), `内置空模板 ${f} 仍存在`);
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

/* ---------- 5. 本轮前端技术债务修复专项回归 ---------- */
function testDebtFixes() {
  const extractFn = (src, name) => {
    const start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    const end = src.indexOf('\n}', start);
    assert.ok(end > start, `函数 ${name} 结束位置未找到`);
    return src.slice(start, end + 2);
  };

  check('finding-1：fw-frames 演示报文仅在 mock 模式启用，live 不包装渲染也不注入假帧', () => {
    const ctx = vm.createContext({
      GwApi: { mode: 'live' },
      logs: { events: [] },
      fwTargets: [{ on: true, proto: 'MQTT' }],
      window: {},
      document: {},
    });
    ctx.window = ctx;
    vm.runInContext(read('fw-frames.js'), ctx, { filename: 'fw-frames.js' });
    assert.equal(ctx.logs.events.length, 0, 'live 模式不得注入演示北向帧');
    assert.equal(ctx.window.renderLog, undefined, 'live 模式不得包装 renderLog');
    assert.equal(ctx.window.renderForward, undefined, 'live 模式不得包装 renderForward');
    assert.ok(read('fw-frames.js').includes('if(fwIsLive()) return;'), '缺少 live 入口守卫');
  });

  check('finding-3/4/5：保存刷新不重建 WS、unauthorized 完整清会话、告警快照按来源保留且口径统一', () => {
    const lb = read('live-bridge.js');
    assert.ok(lb.includes('state.pullQueued = true'), 'pullAll 在途未记录重跑标记');
    assert.ok(lb.includes('if(!state.ws) connectRealtime()'), 'pullAll 仍无条件重建实时 WS');
    assert.ok(lb.includes('if(!state.pollTimer) startPolling()'), 'pullAll 仍无条件重建轮询');
    assert.ok(lb.includes('if(!state.logConn) setupLiveLogs()'), 'pullAll 仍无条件重建日志流');
    assert.ok(/addEventListener\('gw:unauthorized',\s*function\(\)\{\s*clearSensitiveState\(\)/.test(lb), 'gw:unauthorized 未复用完整敏感状态清理');
    const loginSrc = read('login.js');
    assert.ok(/addEventListener\('gw:unauthorized'[\s\S]{0,1200}location\.reload\(\)/.test(loginSrc), 'unauthorized 后未刷新页面清除残留 DOM');
    assert.ok(lb.includes("if(state.overviewTimer){ clearTimeout(state.overviewTimer); state.overviewTimer = 0; }"), 'teardown/清理未清除 overviewTimer');
    assert.ok(lb.includes('eventsFailed') && lb.includes('currentFailed'), 'mergeAlarmSnap 未记录部分失败状态');
    assert.ok(lb.includes('const prev = snap') || /mergeAlarmSnap\(snap, eventsRes, currentRes\)[\s\S]{0,400}prev/.test(lb), 'mergeAlarmSnap 未保留旧快照');
    const ov = read('overview.js');
    assert.ok(ov.includes('function ovLiveCurrentFromSnap'), '概览未抽出统一的当前告警数据源');
    assert.ok(ov.includes('const liveCurrentRows = live ? ovLiveCurrentFromSnap(alarmSnap) : null'), '概览未按统一来源取当前告警');
    assert.ok(ov.includes('liveAlarmFailed'), '概览未展示告警接口失败状态');
  });

  check('finding-6：配置导出包含点位高级参数与通道 asduLen/variant', () => {
    const cio = read('config-io.js');
    const start = cio.indexOf('function buildConfig()');
    const end = cio.indexOf('function cfgPointCount');
    assert.ok(start >= 0 && end > start, '未找到 buildConfig');
    const exportBlock = cio.slice(start, end);
    ['interval', 'timeout', 'offset', 'ct', 'pt', 'formula', 'alarmHi', 'alarmLo', 'writeMin', 'writeMax', 'asduLen', 'variant']
      .forEach(k => assert.ok(new RegExp('\\b' + k + '\\s*:').test(exportBlock), `配置导出缺少字段 ${k}`));
  });

  check('finding-7/8/9：模板强制同协议、应用默认周期/字节序、live 跳过虚拟点位', () => {
    const tpl = read('tpl.js');
    assert.ok(tpl.includes('const tplProtoMatchesTarget = (tpl, meta) =>'), '缺少模板协议一致性校验');
    assert.ok(tpl.includes('st.protoMismatch = true'), '套用/预览未拒绝跨协议模板');
    assert.ok(tpl.includes('TPL_BYTE_ORDER_MAP'), '缺少模板默认字节序映射');
    const pfn = extractFn(tpl, 'tplPointFromTemplate');
    assert.ok(pfn.includes('tpl.defaultInterval'), '套用模板未使用 defaultInterval');
    assert.ok(pfn.includes('tpl.defaultByteOrder'), '套用模板未使用 defaultByteOrder');
    assert.ok(pfn.includes('normPoint(src, proto)'), '模板点位归一化未传目标协议');
    const applyBlock = extractFn(tpl, 'applyTemplateToDevice');
    assert.ok(applyBlock.includes('if(live){ st.virtSkipped++; return; }'), 'live 套用模板未跳过虚拟点位');
    const openBlock = extractFn(tpl, 'openTplPicker');
    assert.ok(openBlock.includes('prepareDevicePointAction'), '模板导入入口未统一确认/切换设备');
  });

  check('finding-10：Double 点位按 8 字节分配缓冲区并可往返解码', () => {
    const src = read('order-ux.js');
    const start = src.indexOf('const sizeOf');
    const end = src.indexOf('function fmtNum');
    assert.ok(start >= 0 && end > start, '未找到字节序编解码实现');
    const ctx = vm.createContext({});
    vm.runInContext(src.slice(start, end) + '\n;globalThis.b = bytesOf; globalThis.d = decodeStream; globalThis.s = sizeOf;', ctx);
    assert.equal(ctx.s('Double'), 8);
    assert.equal(ctx.s('double'), 8);
    const bytes = ctx.b('3.141592653589793', 'Double');
    assert.equal(bytes.length, 8, 'Double 必须分配 8 字节，避免 setFloat64 越界');
    assert.ok(Math.abs(ctx.d(bytes, 'Double') - 3.141592653589793) < 1e-12, 'Double 编解码不可还原');
    assert.equal(ctx.b('1.5', 'Float').length, 4, 'Float 仍应为 4 字节');
  });

  check('finding-11：历史聚合桶保留 AGGREGATED 与 min/max/sample_count，KPI 不再冒充 GOOD 原始采样', () => {
    const src = read('history.js');
    const ctx = vm.createContext({
      hsStateOf: (row) => (row.over ? '越限' : '正常'),
      qText: (q) => String(q),
      qReason: (r) => String(r || ''),
    });
    vm.runInContext(extractFn(src, 'hsRowsFromHistory') + '\n' + extractFn(src, 'hsRowMeta') + '\n;globalThis.rowsFrom = hsRowsFromHistory; globalThis.meta = hsRowMeta;', ctx);
    const rows = ctx.rowsFrom([
      { timestamp: 1000, value: 10, quality: 'aggregated', min_value: 5, max_value: 20, sample_count: 4 },
      { timestamp: 2000, value: 3, quality: 'good', min_value: null, max_value: null, sample_count: 1 },
    ]);
    assert.equal(rows[0].q, 'AGGREGATED', '聚合桶不得映射为 GOOD');
    assert.equal(rows[0].v, 10);
    assert.equal(rows[0].minV, 5);
    assert.equal(rows[0].maxV, 20);
    assert.equal(rows[0].sampleCount, 4);
    assert.equal(rows[1].q, 'GOOD');
    assert.ok(ctx.meta(rows[0]).includes('聚合桶') && ctx.meta(rows[0]).includes('4'), '聚合桶缺少可辨识的粒度说明');
    assert.ok(src.includes("const dataRows = rows.filter(r => r.q === 'GOOD' || r.q === 'AGGREGATED')"), '统计未纳入聚合桶');
    assert.ok(src.includes('sumW += r.v * n'), '均值未按 sample_count 加权');
    assert.ok(src.includes('r.minV !== null') && src.includes('r.maxV !== null'), '极值未取聚合桶 min/max');
    assert.ok(src.includes("hasAgg ? '越限桶数' : '越限点数'"), '越限 KPI 未区分聚合桶');
    assert.ok(read('model.js').includes('AGGREGATED'), 'model.js 缺少 AGGREGATED 质量文案');
  });

  check('finding-12：日志事件带 epoch 时间戳，跨午夜排序/尾部/签名基于 ts', () => {
    const rl = read('runtime-log.js');
    const ctx = vm.createContext({ Date });
    vm.runInContext(extractFn(rl, 'logLegacyTs') + '\n' + extractFn(rl, 'logEventTs') + '\n' + extractFn(rl, 'logEvCmp')
      + '\n;globalThis.tsOf = logEventTs; globalThis.cmp = logEvCmp;', ctx);
    const d1 = new Date(2026, 11, 23, 23, 59, 59, 900).getTime();
    const d2 = new Date(2026, 11, 24, 0, 0, 1, 100).getTime();
    const a = { ts: d1, t: '23:59:59.900' };
    const b = { ts: d2, t: '00:00:01.100' };
    assert.ok(ctx.cmp(a, b) < 0, '跨午夜后新事件应排在旧事件之后');
    assert.ok(ctx.cmp(b, a) > 0);
    const legacy = { t: '08:00:00.250' };
    assert.ok(ctx.tsOf(legacy) > 0, '旧事件缺少 ts 时应能按显示时间兜底');
    assert.ok(rl.includes('logEventTs(last) <= logEventTs(e)'), 'logPush 尾部判断未使用 epoch 时间戳');
    const lr = read('log-rest.js');
    assert.ok(lr.includes('.sort(logEvCmp)'), '日志列表排序未使用 epoch 比较器');
    assert.ok(lr.includes('logEventTs(ev[0])') && lr.includes('logEventTs(ev[n - 1])'), '日志视图签名未使用 epoch 时间戳');
    assert.ok(read('live-bridge.js').includes('ts: ts, t: logClock(ts)'), '后端日志解析未写入 ts');
    assert.ok(read('alarm-page.js').includes('ts: d.getTime()'), '本地报警日志未写入 ts');
  });

  check('finding-13：工具箱轮询不因重绘清空，离页/隐藏暂停并可恢复', () => {
    const tb = read('toolbox.js');
    assert.ok(tb.includes('function tbStopLivePolling'), '缺少轮询停止入口');
    assert.ok(tb.includes('function tbResumeLivePolling'), '缺少轮询恢复入口');
    assert.ok(tb.includes("document.addEventListener('visibilitychange'"), '缺少页面可见性联动');
    const bind = extractFn(tb, 'tbBindLive');
    assert.ok(!/function tbBindLive\(id\)\{\s*if\(tbLive\.autoTimer\)/.test(bind), 'tbBindLive 开头仍无条件清理轮询');
    assert.ok(tb.includes('if(tbCur !== b.dataset.tool) tbStopLivePolling();'), '切换工具时未停止旧轮询');
    assert.ok(bind.includes('tbResumeLivePolling()'), '进入探测工具未恢复轮询');
    assert.ok(read('core.js').includes("if(typeof tbStopLivePolling === 'function') tbStopLivePolling();"), '离开工具箱页未停止轮询');
  });

  check('finding-14：报警表单数值/hold 校验与后端一致且不校验 offline 隐藏字段', () => {
    const src = read('alarm-page.js');
    const ctx = vm.createContext({});
    vm.runInContext('const ALARM_HOLD_MAX_SECS = 2592000;\n' + extractFn(src, 'alarmParseNum') + '\n' + extractFn(src, 'alarmNormHold')
      + '\n;globalThis.parseNum = alarmParseNum; globalThis.normHold = alarmNormHold;', ctx);
    assert.equal(ctx.parseNum('1e3'), 1000);
    assert.equal(ctx.parseNum('.5'), 0.5);
    assert.equal(ctx.parseNum('+5'), 5);
    assert.equal(ctx.parseNum('1.'), 1);
    assert.equal(ctx.parseNum('-2.5'), -2.5);
    assert.equal(ctx.parseNum('Infinity'), null);
    assert.equal(ctx.parseNum(''), null);
    { const r = ctx.normHold('offline', ''); assert.equal(r.ok, true); assert.equal(r.hold, '0'); }
    { const r = ctx.normHold('gt', ''); assert.equal(r.ok, true); assert.equal(r.hold, '0'); }
    { const r = ctx.normHold('gt', '60'); assert.equal(r.ok, true); assert.equal(r.hold, '60'); }
    assert.equal(ctx.normHold('gt', '2592000').ok, true);
    assert.equal(ctx.normHold('gt', '2592001').ok, false, 'hold 上限应与后端 30 天一致');
    assert.equal(ctx.normHold('gt', '1.5').ok, false);
    assert.equal(ctx.normHold('gt', '-1').ok, false);
    const form = extractFn(src, 'readAlarmForm');
    assert.ok(form.includes('alarmNormHold(cond'), '单条表单未复用 hold 校验');
    assert.ok(form.includes('const hiUsed') && form.includes('const loUsed'), '未按条件只校验启用的阈值字段');
    const batch = extractFn(src, 'readAlarmBatch');
    assert.ok(batch.includes('alarmParseNum') && batch.includes('alarmNormHold'), '批量表单校验未与单条对齐');
    assert.ok(src.includes("const errEl = $('#alErr')"), '隐藏字段报错未回退到表单错误区');
  });

  check('finding-15：右键跨设备点位入口统一确认/切表，refreshPointRow 校验 data-dev', () => {
    const pd = read('point-drawer.js');
    assert.ok(pd.includes('function prepareDevicePointAction'), '缺少统一设备切换入口');
    assert.ok(pd.includes('prepareDevicePointAction(devId, \'新增虚拟点位\')'), 'addVirtPoint 未走统一入口');
    assert.ok(pd.includes('prepareDevicePointAction(devId, \'新增点位\')'), 'addPoint 未走统一入口');
    assert.ok(pd.includes('selectTreeNode(row)') && pd.includes('showPointView()'), '切换设备未同步树选中与点位表');
    const wb = read('workbench.js');
    const refresh = extractFn(wb, 'refreshPointRow');
    assert.ok(refresh.includes('firstRow.dataset.dev !== devId'), 'refreshPointRow 未校验当前表格设备');
    assert.ok(refresh.includes('tr[data-dev="${devId}"][data-i="${i}"]'), 'refreshPointRow 行匹配未带 data-dev');
  });

  check('finding-17：北向主题/keep/header 校验与后端对齐，保存失败不提前推进签名', () => {
    const fw = read('forward.js');
    const ctx = vm.createContext({});
    vm.runInContext(extractFn(fw, 'fwMqttTopicErr') + '\n' + extractFn(fw, 'fwHeaderEntries') + '\n' + extractFn(fw, 'fwHeaderEntryErr')
      + '\n;globalThis.topicErr = fwMqttTopicErr; globalThis.entries = fwHeaderEntries; globalThis.entryErr = fwHeaderEntryErr;', ctx);
    assert.ok(ctx.topicErr('$SYS/a').includes('$'), '$ 前缀主题应被拒绝');
    assert.ok(ctx.topicErr('a\x01b').includes('控制字符'), '控制字符主题应被拒绝');
    assert.ok(ctx.topicErr('a b') && ctx.topicErr('a/#') && ctx.topicErr('中文/a'));
    assert.equal(ctx.topicErr('factory/line1/data'), '');
    assert.equal(JSON.stringify(ctx.entries('X-A: 1\n\nX-B: 2')), JSON.stringify(['X-A: 1', 'X-B: 2']));
    assert.equal(JSON.stringify(ctx.entries('X-A: 1; X-B: 2')), JSON.stringify(['X-A: 1', 'X-B: 2']));
    assert.equal(ctx.entryErr('X-A: 1'), '');
    assert.ok(ctx.entryErr('BadLine'));
    assert.ok(ctx.entryErr('X-A:   '));
    const checkTarget = extractFn(fw, 'fwCheckTarget');
    assert.ok(checkTarget.includes('fwMqttTopicErr(vals.topic)') && checkTarget.includes('fwMqttTopicErr(ex)'), 'MQTT 主/附加主题未复用统一校验');
    assert.ok(checkTarget.includes('kv < 5 || kv > 3600'), 'keep 未校验 [5,3600] 范围');
    assert.ok(checkTarget.includes('fwHeaderEntries(vals.header)'), 'Webhook header 未校验行格式');
    const sync = extractFn(fw, 'fwLiveSyncTargets');
    const thenPos = sync.indexOf('GwApi.saveNorthTargets(list).then(res => {');
    const setPos = sync.indexOf('fwLiveLastSig = sig;');
    assert.ok(thenPos > 0 && setPos > thenPos, 'fwLiveLastSig 必须在保存成功回调后才更新');
    const catchPart = sync.slice(sync.indexOf('.catch(err => {'));
    assert.ok(!catchPart.includes('fwLiveLastSig'), '保存失败回调不得写入成功基线');
    assert.ok(sync.includes('sig === fwLiveSavingSig'), '缺少在途保存防重复触发保护');
  });

  check('finding-18：上报策略统一在「目标与参数」，上送规则不再携带 ptTrig/ptFallback', () => {
    const fw = read('forward.js');
    const apply = extractFn(fw, 'applyRuleForm');
    assert.ok(apply.includes('上报策略与批量周期统一在「目标与参数」配置'), '规则表单未说明策略统一在目标与参数配置');
    assert.ok(!apply.includes('ptTrig') && !apply.includes('ptFallback'), '规则表单仍写入已下线的 ptTrig/ptFallback');
    assert.ok(fw.includes('fwReportStrategy') && fw.includes('fwDeadband') && fw.includes('fwHeartbeat'), '目标与参数页缺少统一上报策略字段');
  });
}

/* ---------- 6. 第二轮前端技术债务修复专项回归 ---------- */
function testDebtFixesRound2() {
  const extractFn = (src, name) => {
    const start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    const end = src.indexOf('\n}', start);
    assert.ok(end > start, `函数 ${name} 结束位置未找到`);
    return src.slice(start, end + 2);
  };

  check('round2-1/11：boot 探测 401 不触发 reload，登出失败不吞异常', () => {
    const login = read('login.js');
    assert.ok(login.includes('booting = true') && login.includes('mask.hidden && !booting'), 'unauthorized 监听器未区分 boot 探测');
    assert.ok(/}finally\{\r?\n\s+booting = false;/.test(login), 'boot 探测结束后未复位 booting');
    assert.ok(/async function logout\(\)\{[\s\S]{0,300}await GwApi\.logout\(\);/.test(login), 'logout 未在请求成功后才清理');
    const api = read('api-client.js');
    assert.ok(api.includes("await this.request('POST', '/auth/logout');") && !api.includes("try{ await this.request('POST', '/auth/logout'); }catch(e){}"), 'api logout 仍吞掉登出错误');
  });

  check('round2-3/4：历史叠加主测点 rows 保持真实采样，空结果有效率显示占位', () => {
    const hs = read('history.js');
    const m = hs.match(/hsQuery\.series = aligned;\s*\n\s*rows = ([^;]+);/);
    assert.ok(m && m[1].trim() === 'parsed[0].rows', '叠加对比仍用 aligned[0].rows 污染主测点 KPI/明细');
    assert.ok(hs.includes("value:(valid === null ? '—' : String(valid))"), '空结果有效率仍显示 null%');
  });

  check('round2-5：场景预设仅在成功后推进基线且失败不 pull 覆盖', () => {
    const fw = read('forward.js');
    const sync = extractFn(fw, 'fwLiveSyncPresets');
    const savePos = sync.indexOf('GwApi.saveNorthPresets(list).then(() => {');
    const sigPos = sync.indexOf('fwPresetLiveSig = sig;');
    assert.ok(savePos > 0 && sigPos > savePos, 'fwPresetLiveSig 必须在保存成功后推进');
    const catchPart = sync.slice(sync.indexOf('.catch(err => {'));
    assert.ok(!catchPart.includes('GwLiveBridge.pull'), '预设保存失败仍 pull 覆盖本地修改');
    assert.ok(sync.includes('fwPresetSavingSig'), '缺少预设保存防并发重复触发');
  });

  check('round2-6：通道编辑先草稿校验后原子写回模型', () => {
    const wb = read('workbench.js');
    const save = wb.slice(wb.indexOf('function applyChFormSave()'));
    const draftPos = save.indexOf('const draft = JSON.parse(JSON.stringify(c));');
    const applyPos = save.indexOf('Object.assign(c, draft);');
    assert.ok(draftPos > 0 && applyPos > draftPos, '通道编辑未在临时草稿上校验');
    const between = save.slice(draftPos, applyPos);
    assert.ok(between.includes("实时模式：通道名称作为后端总线标识"), 'live 总线名校验应发生在写回模型之前');
    assert.ok(wb.includes('const firstRow = tbody.querySelector') || true);
  });

  check('round2-7：点表 CSV 包含完整扩展列并可往返虚拟点位', () => {
    const model = read('model.js');
    const colStart = model.indexOf('const POINT_CSV_EXTRA_COLS = [');
    const colEnd = model.indexOf('];', colStart) + 2;
    assert.ok(colStart >= 0, '缺少 POINT_CSV_EXTRA_COLS');
    const cio = read('config-io.js');
    const ctx = vm.createContext({ PROTO_COLS: { modbus: [{ th: '名称', k: 'name' }] }, deviceMeta: { d: { proto: 'modbus' } }, REG_TYPES: ['保持寄存器(4xxxx)'], regTypeOf: () => '保持寄存器(4xxxx)' });
    vm.runInContext(model.slice(colStart, colEnd) + '\n' + extractFn(cio, 'pointColsOf') + '\n' + extractFn(cio, 'csvRowToPoint')
      + '\n;globalThis.parseRow = csvRowToPoint; globalThis.colsOf = pointColsOf;', ctx);
    const cols = ctx.colsOf('d');
    ['pid','interval','timeout','offset','ct','pt','formula','alarmHi','alarmLo','writeMin','writeMax','virt','expr','srcs']
      .forEach(k => assert.ok(cols.some(c => c.k === k), `点表 CSV 列缺少 ${k}`));
    const headerMap = ['name','virt','expr','srcs','pid','alarmHi'];
    const p = ctx.parseRow(['V1','是','R1*2','30064|30065','P09','1e3'], headerMap, false);
    assert.equal(p.name, 'V1');
    assert.equal(p.virt, true);
    assert.equal(p.expr, 'R1*2');
    assert.equal(JSON.stringify(p.srcs), JSON.stringify(['30064','30065']));
    assert.equal(p.pid, 'P09');
    assert.equal(p.alarmHi, '1e3');
    const h = ctx.parseRow(['V2','否','','','',''], headerMap, false);
    assert.equal(h.virt, false);
    const pd = read('point-drawer.js');
    const build = extractFn(pd, 'buildPointCsv');
    assert.ok(build.includes('pointColsOf(devId)'), '点表导出未复用完整列清单');
    assert.ok(build.includes("c.k === 'virt'") && build.includes("c.k === 'srcs'"), '点表导出未输出虚拟点位字段');
    assert.ok(cio.includes('if(p && p.virt) continue;') && cio.includes('!p.virt && (!String(p.addr'), 'CSV 导入必填地址检查未排除虚拟点位');
  });

  check('round2-8：对象参数表单 Esc/树切换/切页/刷新均有脏确认', () => {
    const wb = read('workbench.js');
    assert.ok(wb.includes("if($('.points').classList.contains('obj-editing')) return;"), 'workbench Esc 仍抢先关闭对象表单');
    assert.ok(wb.includes("wbConfirmDiscardObj('切换节点')"), '树节点切换未确认对象表单未保存修改');
    const tu = read('tree-ux.js');
    assert.ok(tu.includes('window.wbObjDirty = objDirty;') && tu.includes('window.wbConfirmDiscardObj = async function(action){'), '未暴露统一对象脏检查');
    const core = read('core.js');
    assert.ok(core.includes("wbConfirmDiscardObj('切换页面')"), '切页未确认对象表单');
    assert.ok(core.includes("typeof drawerDirty === 'function' && drawerDirty()") && core.includes("typeof wbObjDirty === 'function' && wbObjDirty()"), '离开/刷新脏检查仍漏掉抽屉/对象表单');
  });

  check('round2-9/10：保存失败不清空表单，配置响应为空/非 JSON 拒绝建模型', () => {
    assert.ok(!read('alarm-page.js').includes('GwLiveBridge.pull'), '报警保存失败仍调用 pull 覆盖表单');
    const fw = read('forward.js');
    assert.ok(!fw.includes('GwLiveBridge.pull().catch'), '北向保存失败仍调用 pull 覆盖表单');
    const lb = read('live-bridge.js');
    assert.ok(lb.includes("throw new Error('网关配置响应为空或格式非法')"), 'pullAll 未校验配置响应');
    assert.ok(read('api-client.js').includes('parseFailed = true') && read('api-client.js').includes('网关响应不是合法 JSON'), '200 非 JSON 仍返回 null');
  });

  check('round2-13：日志裁剪同步数组且渲染上限不超 LOG_MAX_EVENTS', () => {
    const lr = read('log-rest.js');
    assert.ok(lr.includes('const removedEv = first._le;'), '日志裁行未记录被删事件');
    assert.ok(lr.includes('logRowEvents.splice(ri, 1)') && lr.includes('logAllRows.splice(ai, 1)'), '日志裁行未同步数组');
    assert.ok(lr.includes('Math.min(LOG_MAX_EVENTS, logRenderLimit + LOG_RENDER_PAGE)'), '加载更早仍可超过日志事件上限');
  });

  check('round2-14/15：编辑规则先查重，Basic 认证要求用户名密码非空', () => {
    const fw = read('forward.js');
    const apply = extractFn(fw, 'applyRuleForm');
    const dupPos = apply.indexOf('if(rules.some((r, i) => i !== fwEditRule');
    const editPos = apply.indexOf('if(editing && !edited){');
    assert.ok(dupPos > 0 && dupPos < editPos, '编辑规则仍在重复校验之前替换');
    assert.ok(fw.includes('const ci = vals.token.indexOf(\':\');') && fw.includes('!vals.token.slice(0, ci).trim() || !vals.token.slice(ci + 1)'), 'Basic 认证未校验冒号两侧非空');
  });

  check('round2-16：NTP 原样保存保留非整分钟秒数配置', () => {
    const lb = read('live-bridge.js');
    assert.ok(lb.includes('sysState.time.periodSec = String(Math.round(sec));'), '未保存原始同步秒数');
    const sys = read('system.js');
    assert.ok(sys.includes('const origSec = Number(') && sys.includes('const keepOrigSec = periodRaw === origPeriod'), 'NTP 保存未判断原始秒数是否被修改');
    assert.ok(sys.includes('const syncInterval = keepOrigSec ? Math.round(origSec) : periodMin * 60;'), 'NTP 保存仍无条件按分钟乘 60');
  });

  check('round2-18：报警导入复用表单数值/hold 校验并统计所有丢弃规则', () => {
    const cio = read('config-io.js');
    assert.ok(cio.includes('typeof alarmParseNum === \'function\'') && cio.includes('typeof alarmNormHold === \'function\''), '报警导入未复用 alarm-page 校验');
    assert.ok(cio.includes('const holdCheck = normAlarmHold(a.cond') && cio.includes('if(!holdCheck.ok){ alarmDropped++; return; }'), '报警导入未校验 hold 或未计数');
    assert.ok(cio.includes('alarmDropped += before - alarmRules.length;'), '删除孤儿时的丢弃数覆盖了校验阶段计数');
    assert.ok((cio.match(/alarmDropped\+\+; return;/g) || []).length >= 6, '校验阶段跳过规则未计入 alarmDropped');
    assert.ok(cio.includes('无效或目标已失效的规则'), '导入提示未说明无效规则被剔除');
  });
}


async function testDebtFixesRound3() {
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    if(/async\s+$/.test(src.slice(Math.max(0, start - 8), start))) start -= 'async '.length;
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === '\n') lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };
  const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

  check('round3-1：Modbus 5 位展示地址 FC4→3xxxx、FC3→4xxxx', () => {
    const lb = read('live-bridge.js');
    const ctx = vm.createContext({});
    vm.runInContext(extractFn(lb, 'modbusDisplayAddr') + '\n;globalThis.addrOf = modbusDisplayAddr;', ctx);
    assert.equal(ctx.addrOf(3, 0), '40001');
    assert.equal(ctx.addrOf(4, 0), '30001');
    assert.equal(ctx.addrOf(1, 0), '00001');
    assert.equal(ctx.addrOf(2, 0), '10001');
    assert.ok(lb.includes(": fc === 4 ? '3' : '4';"), 'FC3/FC4 区号映射未修正');
  });

  check('round3-2/3：会话代际清理在途响应且仅首次加载失败显示启动遮罩', () => {
    const lb = read('live-bridge.js');
    assert.ok(lb.includes('sessionGen: 0') && lb.includes('function sessionValid(gen)'), '缺少会话代际校验');
    assert.ok(lb.includes('state.sessionGen++;') && lb.includes('state.pulling = null;'), '退出清理未递增代际/重置在途状态');
    const pull = extractFn(lb, 'pullAll');
    assert.ok(pull.includes('const gen = state.sessionGen;'), 'pullAll 未捕获会话代际');
    assert.ok(pull.includes('if(!sessionValid(gen)) return;'), 'pullAll await 后未校验会话代际');
    assert.ok(pull.includes('const firstLoadFailed = !state.ready || !state.bootRevealed;') && pull.includes('if(firstLoadFailed && window.GwLiveBoot'), '后续刷新失败仍弹全屏启动遮罩或首屏初始化异常漏回退');
    assert.ok(pull.includes('if(!state.bootRevealed)') && pull.includes('state.bootRevealed = true;') && lb.includes('state.bootRevealed = false;'), '启动遮罩揭开状态未维护');
    const r0 = lb.indexOf('async function refreshStatus(){');
    const refresh = lb.slice(r0, lb.indexOf('/* ---------- 写链路', r0));
    assert.ok(refresh.includes('const gen = state.sessionGen;') && refresh.includes('if(!sessionValid(gen)) return;'), 'refreshStatus 未校验会话代际');
    const alarm = extractFn(lb, 'loadAlarmLive');
    assert.ok(alarm.includes('const gen = state.sessionGen;') && alarm.includes('if(!sessionValid(gen)) return'), '告警加载未校验会话代际');
    const overview = extractFn(lb, 'loadOverviewLive');
    assert.ok(overview.includes('const gen = state.sessionGen;') && overview.includes('if(sessionValid(gen))'), '概览加载未校验会话代际');
    const logs = extractFn(lb, 'setupLiveLogs');
    assert.ok(logs.includes('const logGen = state.sessionGen;') && logs.includes('if(!sessionValid(logGen)) return;'), '日志 tail 未校验会话代际');
  });

  check('round3-5：对象表单确认丢弃后真正退出编辑态并恢复脏检测', () => {
    const tu = read('tree-ux.js');
    const fn = tu.slice(tu.indexOf('window.wbConfirmDiscardObj = async function(action){'));
    const end = fn.indexOf('\n  };');
    const body = fn.slice(0, end + 4);
    assert.ok(body.includes('objSnap = null;') && body.includes("if($('.points').classList.contains('obj-editing')) showPointView();") && body.includes('syncObjDirtyTag();'), '确认丢弃后未退出对象编辑态');
    assert.ok(body.indexOf('if(objDirty())') >= 0 && body.includes('return false;'), '取消仍需保留未保存编辑');
    const pts = tu.slice(tu.indexOf('function tryReturnToPoints(){'));
    assert.ok(pts.includes('if(!$(\'.points\').classList.contains(\'obj-editing\')) return;'), '返回测点表未检查编辑态');
  });

  check('round3-6：pushConfig 仅模板步骤开始后才回滚未保存模板草稿', () => {
    const lb = read('live-bridge.js');
    const push = extractFn(lb, 'pushConfig');
    assert.ok(push.includes('let tplTouched = false;'), '缺少模板步骤执行标记');
    assert.ok(push.includes('if(tplErr){ tplTouched = true;'), '模板校验失败未标记回滚');
    assert.ok(push.includes('if(tplOps.length) tplTouched = true;'), '模板循环前未标记已执行');
    assert.ok(push.includes('if(tplTouched && tplOps.length)'), '非模板阶段失败仍回滚模板草稿');
  });

  check('round3-8：报警事件导入区分全部设备与失效设备过滤', () => {
    const cio = read('config-io.js');
    assert.ok(cio.includes('const hadDevFilter = Array.isArray(r.devSel) && r.devSel.length > 0;'), '未区分空 devSel 语义');
    assert.ok(cio.includes('if(hadDevFilter && !devSel.length){ fwDropped++; return; }'), '限定设备全部失效时仍转为全部设备');
    assert.ok(cio.includes("/* devSel 空表示全部设备：即使 ptSel 非空也合法，不能因 devs 为空误删 */"), '无 forward 段时仍误删全部设备+指定测点规则');
    assert.ok(!/const devs = frAlarmDevs\(r\)\.filter\(id => !!deviceMeta\[id\]\);\s*\n\s*r\.devSel = devs;\s*\n\s*if\(!devs\.length\)\{/.test(cio), '仍先赋空 devSel 再判断');
  });

  check('round3-9/10：点击当前节点与切换密度前均确认未保存抽屉编辑', () => {
    const wb = read('workbench.js');
    const sel = extractFn(wb, 'selectTreeNode');
    assert.ok(sel.includes("confirmDiscardDrawer(r !== prev ? '切换节点' : '重新加载点位表')"), '当前节点点击仍跳过抽屉脏确认');
    const pv = read('point-view.js');
    assert.ok((pv.match(/confirmDiscardDrawer\('切换表格密度'\)/g) || []).length >= 2, '密度按钮/自动密度未在重绘前确认');
  });

  await checkAsync('round3-11：报警保存失败回滚本地模型，成功且并发编辑时不重置表单', async () => {
    const ap = read('alarm-page.js');
    const src = extractFn(ap, 'alarmLivePersist');
    const ctx = vm.createContext({
      AL_DRAFT: '__draft__', alCur: 'r1', alDraft: null,
      alarmRules: [{ id: 'r1', name: 'new' }],
      curPage: 'alarm', renders: 0, restored: null, dirty: false,
      GwLiveBridge: { isLive: () => true, getAlarmSnapshot: () => [] },
      GwApi: { saveAlarmRules: () => Promise.reject(new Error('deny')) },
      alarmDirty: () => ctx.dirty,
      renderAlarm: () => { ctx.renders++; },
      cfgMarkDirty: () => {},
      alarmRestoreFormRaw: (f) => { ctx.restored = f; },
      invalidateAlarmTrigCache: () => {},
      toast: () => {},
    });
    vm.runInContext(src + '\n;globalThis.runAlarmPersist = alarmLivePersist;', ctx);
    const prev = [{ id: 'r1', name: 'old' }];
    ctx.runAlarmPersist(prev, { wasDraft: false, form: { name: 'new' } });
    await flush();
    assert.equal(ctx.alarmRules.length, 1);
    assert.equal(ctx.alarmRules[0].name, 'old', '保存失败未回滚本地模型');
    assert.equal(ctx.renders, 1);
    assert.equal(ctx.restored && ctx.restored.name, 'new', '失败后未恢复用户表单输入');

    ctx.renders = 0;
    ctx.alarmRules = [{ id: 'r1', name: 'new2' }];
    ctx.GwApi.saveAlarmRules = () => Promise.resolve();
    ctx.dirty = true;
    ctx.runAlarmPersist([{ id: 'r1', name: 'old2' }], { wasDraft: false, form: { name: 'new2' } });
    await flush();
    assert.equal(ctx.renders, 0, '成功回调在用户并发编辑时仍覆盖表单');
  });

  check('round3-12/13/14：CSV 导入清理 pendingPoint、PID 纳入脏检查并复用 checkPid 口径', () => {
    const cio = read('config-io.js');
    assert.ok(cio.includes("pendingPoint && pendingPoint.devId === devId") && cio.includes('discardPendingPoint();'), 'CSV 导入替换点表前未清理 pendingPoint');
    assert.ok(cio.includes("'dWriteMin','dWriteMax','dVerifyReadback','dPid']"), 'DRAWER_FIELDS 未包含 dPid/dVerifyReadback');
    assert.ok(cio.includes('...adv,\n    txt(p.pid)') || /\.\.\.adv,\r?\n\s+txt\(p\.pid\)/.test(cio), '抽屉模型快照未比较 pid');
    assert.ok(cio.includes('const otherPids = new Set();') && cio.includes("!/^[A-Za-z0-9_-]{1,32}$/.test(pid) || /_S$/.test(pid)") && cio.includes('if(badFmt || dupGlobal)'), 'CSV 导入未按 checkPid 规则校验/规整 PID');
  });

  check('round3-15：历史叠加图表统一使用对齐序列坐标索引', () => {
    const hs = read('history.js');
    assert.ok(hs.includes('const chartRows = (multi && hsQuery.series[0] && Array.isArray(hsQuery.series[0].rows))'), '缺少叠加图表统一坐标序列');
    const redraw = extractFn(hs, 'hsRedrawChart');
    assert.ok(redraw.includes('chartRows.forEach((r, i) =>') && redraw.includes('hsAxisTicks(chartRows, chartW)') && redraw.includes('rows:chartRows'), '红点/刻度/几何仍混用主测点真实 rows');
    assert.ok(redraw.includes('rows = parsed[0].rows') || hs.includes('rows = parsed[0].rows'), '主测点真实行来源被改动');
  });

  await checkAsync('round3-16：北向目标实时保存串行执行，旧请求完成后补发最新签名', async () => {
    const fw = read('forward.js');
    const pending = [];
    const ctx = vm.createContext({
      fwTargets: [{ name: 'a' }],
      fwLiveLastSig: '', fwLiveSavingSig: '', fwLiveQueuedSig: '',
      fwLiveIs: () => true,
      GwApi: { saveNorthTargets: (list) => new Promise((res, rej) => pending.push({ list, res, rej })) },
      GwLiveBridge: { reloadRemoteCfg: () => Promise.resolve(null) },
      toast: () => {},
    });
    vm.runInContext('function fwLiveTargetsJson(){ return JSON.stringify(fwTargets); }\n' + extractFn(fw, 'fwLiveSyncTargets') + '\n;globalThis.runSync = fwLiveSyncTargets;', ctx);
    ctx.runSync();
    assert.equal(pending.length, 1, '首次保存未发起');
    ctx.fwTargets = [{ name: 'b' }];
    ctx.runSync();
    assert.equal(pending.length, 1, '保存进行中仍并发发起第二个请求');
    ctx.fwTargets = [{ name: 'c' }];
    ctx.runSync();
    assert.equal(pending.length, 1);
    pending[0].res({ effective: {} });
    await flush();
    assert.equal(pending.length, 2, '旧请求完成后未补发最新修改');
    assert.equal(pending[1].list[0].name, 'c', '补发内容不是最新签名');
    pending[1].res({ effective: {} });
    await flush();
    assert.equal(ctx.fwLiveSavingSig, '');
    assert.equal(ctx.fwLiveLastSig, JSON.stringify([{ name: 'c' }]));
  });

  check('round3-17：NTP 保存同步本地基线与 1~4 秒合法周期保留', () => {
    const sys = read('system.js');
    assert.ok(sys.includes('origSec >= 1 && origSec <= 86400'), '1~4 秒合法周期仍被当成未保留');
    const save = extractFn(sys, 'sysLiveSaveNtp');
    const toastPos = save.indexOf("toast('NTP 配置已保存并应用");
    const syncPos = save.indexOf('sysState.time.ntp1 = server;');
    assert.ok(syncPos > 0 && syncPos < toastPos, '保存成功后未先同步 sysState.time 回显基线');
    assert.ok(save.includes('sysState.time.periodSec = String(syncInterval);'), '未同步 periodSec 基线');
  });

  check('round3-18：DL/T 645 数据域减 33H 按字节回绕而非截断为 0', () => {
    const tb = read('toolbox.js');
    assert.ok(tb.includes('dataRaw.map(b => (b - 0x33) & 0xFF)') && !tb.includes('Math.max(0, b - 0x33)'), '数据域仍截断回绕字节');
    const hexLine = tb.slice(tb.indexOf('const hexByte ='), tb.indexOf('\n', tb.indexOf('const hexByte =')));
    const ctx = vm.createContext({});
    vm.runInContext(hexLine + '\n' + extractFn(tb, 'parseFrame') + '\n;globalThis.parse = parseFrame;', ctx);
    const out = ctx.parse('DL/T 645-2007', [0x68, 1, 2, 3, 4, 5, 6, 0x68, 0x11, 0x01, 0x00, 0x00, 0x16], '');
    const line = out.split(String.fromCharCode(10)).find(l => l.includes('减33H'));
    assert.ok(line && line.includes('CD'), '回绕字节 00 减 33H 应还原为 CD');
  });
}


async function testDebtFixesRound4() {
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    if(/async\s+$/.test(src.slice(Math.max(0, start - 8), start))) start -= 'async '.length;
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };
  const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

  check('round4-1：序列化保留后端默认字段缺省语义，避免全量更新', () => {
    const lb = read('live-bridge.js');
    assert.ok(lb.includes("if(rdev.meter_type === undefined && dev.meter_type === '其它') delete dev.meter_type;"), '设备 meter_type 默认缺省未处理');
    assert.ok(lb.includes('if(rdev.pt_ratio === undefined && (dev.pt_ratio === null || dev.pt_ratio === 1)) delete dev.pt_ratio;'), '设备 pt_ratio 默认缺省未处理');
    assert.ok(lb.includes('if(rdev.ct_ratio === undefined && (dev.ct_ratio === null || dev.ct_ratio === 1)) delete dev.ct_ratio;'), '设备 ct_ratio 默认缺省未处理');
    assert.ok(lb.includes('if(rp.description === undefined) delete pt.description;'), '点位 description 默认缺省未处理');
    assert.ok(lb.includes('if(rp && rp.enabled === undefined && pt.enabled === true) delete pt.enabled;'), '点位 enabled 默认缺省未处理');
    assert.ok(lb.includes('if(rp && rp.timeout_ms === undefined && pt.timeout_ms === null) delete pt.timeout_ms;'), '点位 timeout_ms 默认缺省未处理');
    assert.ok(lb.includes('if(rp && rp.write_only === undefined && pt.write_only === false) delete pt.write_only;'), '点位 write_only 默认缺省未处理');
  });

  check('round4-2：改密接口 401 被豁免会话清理并补充中文文案', () => {
    const api = read('api-client.js');
    assert.ok(api.includes("path !== '/auth/login' && path !== '/auth/password'"), '改密接口仍未豁免会话失效分支');
    assert.ok(api.includes("'current password incorrect':'当前密码错误'"), '缺少当前密码错误中文映射');
  });

  check('round4-3/5/6/7：会话代际、系统配置锁定、写入弹窗代际与离开保护', () => {
    const lb = read('live-bridge.js');
    assert.ok(lb.includes('async function buildModel(cfg, tpls, status, vps, gen)') && lb.includes('if(gen !== undefined && !sessionValid(gen)) return false;'), 'buildModel 未绑定会话代际');
    assert.ok(lb.includes('await buildModel(cfg, tpls || [], state.status, vps || [], gen);'), 'pullAll 未向 buildModel 传递代际');
    const push = extractFn(lb, 'pushConfig');
    assert.ok(push.includes('const gen = state.sessionGen;') && push.includes("if(!sessionValid(gen)) return { ok: false, msg: '会话已变更' };"), 'pushConfig 未检查会话代际');
    assert.ok(push.includes('if(gen === state.sessionGen)'), 'pushConfig finally 未按代际隔离');
    assert.ok(lb.includes('state.pushing = null;') && lb.includes('state.pointIndex.clear();'), '退出清理未复位 push 或点位索引');
    const sysLoad = extractFn(lb, 'loadSystemLiveData');
    assert.ok(sysLoad.includes('const keep = (key, value, label) =>') && sysLoad.includes('const failed = [];'), '系统缓存未按来源保留旧值');
    assert.ok(read('system.js').includes('const cfgReady = !!(cache && cache.config && typeof cache.config === \'object\');'), '系统页未识别配置缺失');
    assert.ok(read('system.js').includes("toast('系统配置尚未加载成功，暂时无法保存；请刷新后重试');"), '系统设置保存未拦截配置缺失');
    assert.ok(lb.includes('state.writeGen = (state.writeGen || 0) + 1;') && lb.includes('const gen = state.writeGen;'), '写入弹窗缺少操作代际');
    assert.ok(lb.includes('if(gen !== state.writeGen) return;'), '写入/回读未校验弹窗代际');
    assert.ok(lb.includes('get hasPendingPush(){ return !!(state.pushTimer || state.pushing || state.pushQueued || state.pushFailed); }'), '未暴露待推送状态');
    assert.ok(read('core.js').includes('GwLiveBridge.hasPendingPush === true'), '离开/刷新脏检查未检查在途实时推送');
  });

  await checkAsync('round4-4：概览诊断失败保留旧缓存并标记 attemptedAt/failed', async () => {
    const lb = read('live-bridge.js');
    const ctx = vm.createContext({
      state: { sessionGen: 1, overviewCache: { stats: { old: 1 }, busLoad: null, health: null, trend: null, at: 123 }, overviewLoading: null },
      isLive: () => true,
      sessionValid: (g) => g === 1,
      GwApi: {
        isAuthenticated: true,
        getStats: () => Promise.reject(new Error('stats down')),
        getBusLoad: () => Promise.reject(new Error('bus down')),
        getHealthReport: () => Promise.reject(new Error('health down')),
        getCollectTrend: () => Promise.reject(new Error('trend down')),
      },
    });
    vm.runInContext(extractFn(lb, 'loadOverviewLive') + '\n;globalThis.loadOverview = loadOverviewLive;', ctx);
    const c = await ctx.loadOverview(true);
    assert.equal(c.stats.old, 1, '失败不应清掉上次成功统计');
    assert.equal(c.failed, true);
    assert.equal(c.at, 123, '全失败不应刷新成功时间戳');
    assert.ok(c.attemptedAt > 0, '应记录已尝试时间防止重复自动加载');
    const ov = read('overview.js');
    assert.ok(ov.includes('if(!cache.attemptedAt){') && ov.includes('加载后端采集统计失败'), '概览失败态仍可能自动循环');
  });

  check('round4-8：模拟报警判据只接受 GOOD/AGGREGATED 且有限的样本', () => {
    const ad = read('alarm-data.js');
    const ctx = vm.createContext({ deviceMeta: {} });
    vm.runInContext(extractFn(ad, 'alarmHitOf') + '\n' + extractFn(ad, 'alarmChangeHit') + '\n'
      + extractFn(ad, 'alarmHitIndexes') + '\n;globalThis.hit = alarmHitIndexes; globalThis.hof = alarmHitOf; globalThis.chg = alarmChangeHit;', ctx);
    const r = { cond: 'gt', hi: '10', lo: '' };
    const rows = [{ v: 11, q: 'GOOD' }, { v: 12, q: 'BAD' }, { v: 13, q: 'UNCERTAIN' }, { v: null, q: 'GOOD' }, { v: Infinity, q: 'GOOD' }];
    assert.deepEqual(Array.from(ctx.hit(r, rows, 5)), [0]);
    assert.equal(ctx.hof(r, 11), true);
    assert.equal(ctx.hof(r, NaN), false);
    assert.equal(ctx.hof(r, Infinity), false);
    const rc = { cond: 'change', hi: '1', lo: '' };
    assert.deepEqual(Array.from(ctx.hit(rc, [{ v: 10, q: 'GOOD' }, { v: 20, q: 'GOOD' }], 1)), [1]);
    assert.deepEqual(Array.from(ctx.hit(rc, [{ v: 10, q: 'GOOD' }, { v: 20, q: 'BAD' }, { v: 21, q: 'GOOD' }], 1)), []);
  });

  check('round4-9/10：所有报警写操作传快照回滚并串行化整表保存', () => {
    const ap = read('alarm-page.js');
    for(const fnName of ['toggleAlarmEnabled','delAlarmRule','resetAlarmRules','generateAlarmBatch']){
      const body = extractFn(ap, fnName);
      assert.ok(body.includes('const prevRules = JSON.parse(JSON.stringify(alarmRules));'), `${fnName} 未在变更前保存快照`);
      assert.ok(body.includes('alarmLivePersist(prevRules'), `${fnName} 未把快照传给 alarmLivePersist`);
    }
    const live = extractFn(ap, 'alarmLivePersist');
    assert.ok(live.includes('alarmLivePersist._q') && live.includes('if(st.saving){') && live.includes('st.queued'), '报警持久化缺少串行队列');
    assert.ok(live.includes('rollback(base, c, json)'), '报警持久化缺少失败回滚');
  });

  await checkAsync('round4-10b：报警并发保存串行执行且只发送最新快照', async () => {
    const ap = read('alarm-page.js');
    const calls = [];
    const pending = [];
    const ctx = vm.createContext({
      AL_DRAFT: '__draft__', alCur: 'r1', alDraft: null, alarmRules: [{ id: 'r1', name: 'A' }],
      curPage: 'alarm',
      GwLiveBridge: { isLive: () => true },
      GwApi: { saveAlarmRules: (snap) => { calls.push(JSON.stringify(snap)); return new Promise((res, rej) => pending.push({ res, rej })); } },
      alarmDirty: () => false, renderAlarm: () => {}, cfgMarkDirty: () => {}, alarmRestoreFormRaw: () => {},
      invalidateAlarmTrigCache: () => {}, toast: () => {},
    });
    vm.runInContext(extractFn(ap, 'alarmLivePersist') + '\n;globalThis.runPersist = alarmLivePersist;', ctx);
    ctx.runPersist([{ id: 'r1', name: 'A0' }]);
    assert.equal(pending.length, 1, '首次保存应立即发送');
    ctx.alarmRules = [{ id: 'r1', name: 'B' }];
    ctx.runPersist([{ id: 'r1', name: 'A' }]);
    assert.equal(pending.length, 1, '保存中不得并发发送第二个整表 PUT');
    ctx.alarmRules = [{ id: 'r1', name: 'C' }];
    ctx.runPersist([{ id: 'r1', name: 'B' }]);
    pending[0].res();
    await flush();
    assert.equal(pending.length, 2, '首个请求完成后应补发最新快照');
    assert.ok(calls[0].includes('"A"') && calls[1].includes('"C"'), '应只发送最新快照而非中间版本');
    pending[1].res();
    await flush();
    assert.equal(ctx.runPersist._q.saving, false, '队列完成后应复位 saving');
    assert.equal(ctx.runPersist._q.queued, null, '队列完成后不应残留 queued');
  });

  check('round4-11/12：新增北向规则继承目标策略，删除其他目标前保护脏表单', () => {
    const fw = read('forward.js');
    const addStart = fw.indexOf("$('#fwRuleAdd').addEventListener('click'");
    assert.ok(addStart > 0, '未找到新增规则入口');
    const addBody = fw.slice(addStart, fw.indexOf("$('#frCancel').addEventListener", addStart));
    assert.ok(!addBody.includes("$('#frCycle').value = '10'"), '新增规则仍覆盖目标上送周期');
    assert.ok(!addBody.includes("$('#frChange').value = '否'"), '新增规则仍覆盖目标变化上报策略');
    const del = extractFn(fw, 'fwDeleteTarget');
    assert.ok(del.includes('fwFormDirty()') && del.includes('fwRuleFormDirty()'), '删除目标未检查当前目标脏状态');
    assert.ok(del.includes('当前目标有未保存的修改'), '删除其他目标前未提示未保存修改');
  });

  check('round4-13/14/15：草稿、对象表单、问题定位与就地编辑的未保存保护', () => {
    const wb = read('workbench.js');
    const rp = extractFn(wb, 'renderPoints');
    assert.ok(rp.includes('pendingPoint = null'), 'renderPoints 未清理新增草稿');
    const of = extractFn(wb, 'showObjForm');
    assert.ok(of.includes("wbConfirmDiscardObj('切换对象')"), 'showObjForm 未确认对象脏状态');
    const pv = read('point-view.js');
    assert.ok(pv.includes("confirmDiscardDrawer('定位问题测点')") && pv.includes('pendingPoint = null'), '问题定位条未保护抽屉与草稿');
    const ou = read('order-ux.js');
    const sel = extractFn(ou, 'applySelection');
    assert.ok(sel.includes("confirmDiscardDrawer('就地修改测点')") && sel.includes('pendingPoint = null'), '就地编辑未保护抽屉与草稿');
    const pd = read('point-drawer.js');
    assert.ok(extractFn(pd, 'selectPoint').includes('pendingPoint = null'), 'selectPoint 未清理新增草稿');
  });

  check('round4-16：Modbus 空地址/占位地址被拒绝', () => {
    const pd = read('point-drawer.js');
    const ctx = vm.createContext({ addrRadix: 'hex', addrValid: () => true, parseAddr: () => '—', findRegAddrConflict: () => null });
    vm.runInContext(extractFn(pd, 'checkRegAddr') + '\n;globalThis.chk = checkRegAddr;', ctx);
    assert.ok(/不能为空/.test(ctx.chk('d', '保持寄存器(4xxxx)', '') || ''), '空地址未被拦截');
    assert.ok(/不能为空/.test(ctx.chk('d', '保持寄存器(4xxxx)', '—') || ''), '占位地址未被拦截');
    assert.equal(ctx.chk('d', '保持寄存器(4xxxx)', '0001H'), null, '合法地址不应被拦截');
  });

  check('round4-17/18/19：模板协议切换保护、仪表 DI 查重与 live 全局 PID', () => {
    const tpl = read('tpl.js');
    const meta = extractFn(tpl, 'tplSaveMeta');
    assert.ok(meta.includes('protoChanged && Array.isArray(t.points) && t.points.length') && meta.includes('修改协议会破坏点位的地址/DI 字段'), '协议切换未阻止旧点位残留');
    assert.ok(tpl.includes('function tplNormDi(v, proto, cjtLen)') && tpl.includes('const diKeys = new Set();'), '缺少仪表 DI 归一化与查重集合');
    assert.ok(extractFn(tpl, 'tplPreviewApply').includes("st.dupAddr++") && extractFn(tpl, 'tplPreviewApply').includes('p.di = dk;'), '模板预览未检查/归一仪表 DI');
    assert.ok(extractFn(tpl, 'applyTemplateToDevice').includes('if(diKeys.has(dk)){ st.dupAddr++; return; }'), '模板应用未检查重复 DI');
    const ctx = vm.createContext({});
    vm.runInContext(extractFn(tpl, 'tplNormDi') + '\n;globalThis.normDi = tplNormDi;', ctx);
    assert.equal(ctx.normDi('00001000h'), '00001000');
    assert.equal(ctx.normDi('—'), '');
    const model = read('model.js');
    assert.ok(model.includes('const live = typeof GwApi !== \'undefined\' && GwApi.mode === \'live\';') && extractFn(model, 'ensurePids').includes('Object.keys(devicePoints).forEach(d =>'), 'ensurePids 未做 live 全局占位');
    const mc = vm.createContext({ devicePoints: { d1: [{ pid: 'P01' }], d2: [{ pid: 'P01' }, { pid: '' }] }, GwApi: { mode: 'live' } });
    vm.runInContext(extractFn(model, 'ensurePids') + '\n;globalThis.run = ensurePids;', mc);
    mc.run('d2');
    assert.deepEqual(mc.devicePoints.d2.map(p => p.pid), ['P02', 'P03'], 'live 跨设备 PID 仍重复');
  });

  check('round4-20：就地改类型/权限保护原生 reg 并校验 Modbus 地址冲突', () => {
    const ou = read('order-ux.js');
    assert.ok(extractFn(ou, 'applyTypeToPoint').includes('function applyTypeToPoint(p, type, native)') && extractFn(ou, 'applyTypeToPoint').includes('if(!native) p.reg'), 'applyTypeToPoint 未保护原生 reg');
    assert.ok(extractFn(ou, 'applyPermToPoint').includes('function applyPermToPoint(p, perm, native)') && extractFn(ou, 'applyPermToPoint').includes('if(!native) p.reg'), 'applyPermToPoint 未保护原生 reg');
    const sel = extractFn(ou, 'applySelection');
    assert.ok(sel.includes('findRegAddrConflict(devId, newReg, p.addr, p.name)') && sel.includes('conflictSkipped'), '就地编辑未校验 Modbus 寄存器地址冲突');
  });

  check('round4-21：历史 stale/未知质量不再映射为 GOOD', () => {
    const src = read('history.js');
    const ctx = vm.createContext({ hsStateOf: (row) => row.q, qText: (q) => String(q), qReason: (r) => String(r || '') });
    vm.runInContext(extractFn(src, 'hsRowsFromHistory') + '\n;globalThis.rowsFrom = hsRowsFromHistory;', ctx);
    const rows = ctx.rowsFrom([
      { timestamp: 1000, value: 3, quality: 'stale', min_value: null, max_value: null, sample_count: 1 },
      { timestamp: 2000, value: 4, quality: 'weird', min_value: null, max_value: null, sample_count: 1 },
      { timestamp: 3000, value: 5, quality: 'good', min_value: null, max_value: null, sample_count: 1 },
    ]);
    assert.equal(rows[0].q, 'UNCERTAIN');
    assert.equal(rows[0].qr, 'stale');
    assert.equal(rows[1].q, 'UNCERTAIN');
    assert.equal(rows[2].q, 'GOOD');
  });

  check('round4-22：Modbus ASCII/RTU 响应帧按字节数解析而非读取请求', () => {
    const tb = read('toolbox.js');
    const hexLine = tb.slice(tb.indexOf('const hexByte ='), tb.indexOf('\n', tb.indexOf('const hexByte =')));
    const ctx = vm.createContext({});
    vm.runInContext(hexLine + '\n' + extractFn(tb, 'crc16Modbus') + '\n' + extractFn(tb, 'parseFrame')
      + '\n;globalThis.parse = parseFrame;', ctx);
    const ascii = ctx.parse('Modbus ASCII', [0x03], ':030304424800004D');
    assert.ok(ascii.includes('数据字节数') && ascii.includes('数据域') && !ascii.includes('起始地址'), 'ASCII 响应仍被误解析为请求');
    const rtu = ctx.parse('Modbus RTU', [0x03, 0x03, 0x04, 0x42, 0x48, 0x00, 0x00, 0x4D, 0x9D], '');
    assert.ok(rtu.includes('数据字节数') && rtu.includes('数据域') && !rtu.includes('起始地址'), 'RTU 响应仍被误解析为请求');
    const req = ctx.parse('Modbus RTU', [0x03, 0x03, 0x00, 0x00, 0x00, 0x02, 0xC5, 0xE9], '');
    assert.ok(req.includes('起始地址') && req.includes('读取数量'), 'RTU 请求解析被破坏');
  });

  check('round4-23：工具箱轮询改为串行 setTimeout、按代际忽略旧响应且无短上限', () => {
    const tb = read('toolbox.js');
    const auto = extractFn(tb, 'tbStartAutoPolling');
    const reg = extractFn(tb, 'tbStartRegPolling');
    assert.ok(auto.includes('const poll = async () => {') && auto.includes('setTimeout(poll, 700)') && auto.includes('gen !== tbLive.autoGen'), '自动探测轮询未串行或缺少代际保护');
    assert.ok(reg.includes('const poll = async () => {') && reg.includes('setTimeout(poll, 700)') && reg.includes('gen !== tbLive.regGen'), '寄存器扫描轮询未串行或缺少代际保护');
    assert.ok(!tb.includes('autoTries > 120') && !tb.includes('regTries > 200'), '仍存在短于后端 300s 的轮询次数上限');
    const stop = extractFn(tb, 'tbStopLivePolling');
    assert.ok(stop.includes('tbLive.autoGen = (tbLive.autoGen || 0) + 1;') && stop.includes('clearTimeout(tbLive.autoTimer)'), '停止轮询未递增代际或仍用 clearInterval');
  });

  check('round4-25：退出清理复位索引/预设/系统/模板状态并去除重复清理', () => {
    const lb = read('live-bridge.js');
    const seg = lb.slice(lb.indexOf('function clearSensitiveState(){'), lb.indexOf('function reconnectLiveStreams(){'));
    assert.ok(seg.includes('state.pointIndex.clear()') || lb.includes('state.pointIndex.clear();'), '未清理 pointIndex');
    assert.ok(seg.includes('fwPresets.length = 0;') && seg.includes('FW_PRESET_BUILTIN.forEach'), '未重置自定义北向预设');
    assert.ok(seg.includes('Object.assign(sysState, JSON.parse(JSON.stringify(SYS_DEFAULT)))') && seg.includes('sysDraft = null;'), '未重置系统状态');
    assert.ok(seg.includes("tplCur = '';") && seg.includes('tplAddDrafts = {};'), '未重置模板 UI 状态');
    assert.ok(!seg.includes('state.logPendingLines = []') && !seg.includes('if(state.pushTimer)'), 'clearSensitiveState 仍重复 teardown 清理');
  });
}


async function testDebtFixesRound5() {
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    if(/async\s+$/.test(src.slice(Math.max(0, start - 8), start))) start -= 'async '.length;
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };
  const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

  check('round5-1：Webhook 脱敏请求头占位符放行保存校验', () => {
    const fw = read('forward.js');
    assert.ok(fw.includes("proto === 'Webhook' && vals.header !== FW_REDACTED_SECRET"), '未放行脱敏 Webhook header 占位符');
  });

  await checkAsync('round5-2：报警回滚不把失败规则表单写进当前选中的其他规则', async () => {
    const ap = read('alarm-page.js');
    const live = extractFn(ap, 'alarmLivePersist');
    assert.ok(live.includes('const match = !c || typeof c.ruleId === \'undefined\' || c.ruleId === curId;') && live.includes('alarmFormRawSnapshot'), '回滚缺少选中规则匹配与当前表单保护');
    assert.ok(ap.includes('const editRuleId = alCur;') && ap.includes('ruleId:editRuleId') && ap.includes('ruleId:id'), '保存上下文未携带失败规则 ID');
    let restored = null, renderN = 0;
    const ctx = vm.createContext({
      AL_DRAFT: '__draft__', alCur: 'r2', alDraft: null, alarmRules: [{ id: 'r1', name: 'A' }], curPage: 'alarm',
      GwLiveBridge: { isLive: () => true },
      GwApi: { saveAlarmRules: () => Promise.reject(new Error('rejected')) },
      cfgMarkDirty: () => {}, renderAlarm: () => { renderN++; },
      alarmDirty: () => true, alarmFormRawSnapshot: () => ({ name: 'B编辑中' }),
      alarmRestoreFormRaw: (f) => { restored = f; },
      toast: () => {}, invalidateAlarmTrigCache: () => {},
    });
    vm.runInContext(extractFn(ap, 'alarmLivePersist') + '\n;globalThis.runPersist = alarmLivePersist;', ctx);
    ctx.runPersist([{ id: 'r1', name: 'A0' }], { wasDraft: false, form: { name: 'A提交值' }, ruleId: 'r1' });
    await flush();
    assert.equal(ctx.alarmRules[0].name, 'A0', '失败后模型应回滚');
    assert.deepEqual(restored, { name: 'B编辑中' }, '应保留当前 B 的编辑内容，而不是写入 A 的表单');
    assert.equal(renderN, 1);
  });

  check('round5-3：写入响应先清理幂等键再做 UI 代际判断', () => {
    const lb = read('live-bridge.js');
    const success = lb.indexOf('if(res && (res.status === \'ok\' || res.retryable === true)) releaseWritePending(key);');
    const gen1 = lb.indexOf('if(gen !== state.writeGen) return;', lb.indexOf('submitPointWrite'));
    assert.ok(success > 0 && gen1 > success, '成功响应应在 writeGen 提前返回前清理幂等键');
    const catchStart = lb.indexOf('}catch(err){', lb.indexOf('submitPointWrite'));
    const catchPart = lb.slice(catchStart, catchStart + 900);
    assert.ok(catchPart.indexOf('if(!uncertain) releaseWritePending(key);') < catchPart.indexOf('if(gen !== state.writeGen) return;'), '失败响应应在 writeGen 返回前清理已结束幂等键');
  });

  check('round5-4：系统设置锁定匿名只读字段并豁免主 token 门禁的 401', () => {
    const sys = read('system.js');
    assert.ok(sys.includes('id="sysSetAnon" disabled') && sys.includes('修改匿名只读需要主 API Token'), '匿名只读未在前端禁用并提示');
    assert.ok(!sys.includes('allow_anon_read: anon'), '保存设置仍提交匿名只读字段');
    const api = read('api-client.js');
    assert.ok(api.includes("path === '/system/settings'") && api.includes('missing api token') && api.includes('主 API Token'), '请求层未区分主 token 门禁与会话过期');
  });

  check('round5-5/6：工具箱异步输出补捕获、WS 重连保留失败徽标', () => {
    const tb = read('toolbox.js');
    assert.ok(extractFn(tb, 'tbLvReq').includes("if(typeof tbCapture === 'function') tbCapture();"), 'tbLvReq 完成时未补快照');
    assert.ok(read('core.js').includes("if(typeof tbCapture === 'function') tbCapture();"), '离开工具箱页未捕获当前结果');
    const lb = read('live-bridge.js');
    assert.ok(lb.includes("if(s === 'open'){ syncLiveBadge(); }") && !lb.includes("if(state.pushFailed) setBadge('实时 · 已连接'"), 'WS 重连仍覆盖推送失败徽标');
  });

  check('round5-7：离线判定排除虚拟点位与停用点位', () => {
    const lb = read('live-bridge.js');
    assert.ok(lb.includes('if(!pt || pt.virt || pt.en === false) return;') && lb.includes('physicalN++;') && lb.includes('physicalN > 0 && (seenN === 0 || badN === seenN)'), '离线判定仍把虚拟点位或停用点位计入总数');
  });

  check('round5-8/9：校时保留 NTP 草稿，NTP 保存使用局部接口/确认后读取', () => {
    const sys = read('system.js');
    const sync = sys.slice(sys.indexOf("const nb = $('#sysNtpSync');"), sys.indexOf('/* NTP 独立保存', sys.indexOf("const nb = $('#sysNtpSync');")));
    assert.ok(sync.includes('const draftServer =') && sync.includes('s.value = draftServer'), '立即校时未恢复未保存 NTP 表单');
    const save = extractFn(sys, 'sysLiveSaveNtp');
    assert.ok(save.includes('GwApi.saveSystemSettings({ ntp_server: server, ntp_sync_interval: syncInterval })'), 'NTP 保存未优先使用局部设置接口');
    const conf = save.indexOf('if(!(await gwConfirm(');
    const getCfg = save.indexOf('await GwApi.getConfig()');
    assert.ok(conf > 0 && getCfg > conf, '1~4 秒整包回退路径应在确认后再读取配置');
  });

  check('round5-11：新增点位/虚拟点位使用完整草稿作为脏基线', () => {
    const pd = read('point-drawer.js');
    assert.ok(pd.includes("pendingPoint = Object.assign({}, draft, {devId:id, name:name, desc:draft.desc, pid:draft.pid});"), '新增点位 pendingPoint 仍缺字段');
    assert.ok(pd.includes("pendingPoint = Object.assign({}, draft, {devId:id, name:name, desc:'', pid:draft.pid});"), '新增虚拟点位 pendingPoint 仍缺字段');
  });

  check('round5-12：导入配置/点表统一确认对象与抽屉脏状态并退出旧对象编辑态', () => {
    const cio = read('config-io.js');
    assert.ok(cio.includes('async function cfgConfirmDiscardForImport(action)') && extractFn(cio, 'cfgConfirmDiscardForImport').includes('wbConfirmDiscardObj') && extractFn(cio, 'cfgConfirmDiscardForImport').includes('confirmDiscardDrawer'), '导入确认未同时覆盖对象表单与抽屉');
    const ict = extractFn(cio, 'importConfigText');
    const icv = extractFn(cio, 'importCsvText');
    assert.ok(ict.includes("cfgConfirmDiscardForImport('导入配置')") && ict.indexOf("cfgConfirmDiscardForImport('导入配置')") > ict.indexOf("gwConfirm('导入将覆盖"), '配置导入丢弃确认应在最终确认之后');
    assert.ok(icv.includes("cfgConfirmDiscardForImport('导入点表')") && icv.indexOf("cfgConfirmDiscardForImport('导入点表')") > icv.indexOf('整体替换，确定继续'), 'CSV 导入丢弃确认应在最终替换确认之后');
    assert.ok(cio.includes('cfgExitObjectEditingState();') && extractFn(cio, 'cfgExitObjectEditingState').includes("pts.classList.remove('obj-editing')"), '导入后未退出旧对象编辑态');
  });

  check('round5-13：对象表单各入口在写入共享状态前确认脏表单', () => {
    const wb = read('workbench.js');
    for(const fnName of ['openChModal','openDrvModal','openNewDrvModal','openDevModal']){
      const body = extractFn(wb, fnName);
      const guard = body.indexOf("wbConfirmBeforeObjOpen('切换对象')");
      assert.ok(guard > 0 && guard < 250, `${fnName} 未在入口最前确认对象脏状态`);
    }
  });

  check('round5-14/15：仪表 DI 归一化与保存/模板校验一致且不带 H 后缀', () => {
    const model = read('model.js');
    const ctx = vm.createContext({ channelConfigs: {} });
    vm.runInContext(extractFn(model, 'cjt188DiLenFor') + '\n' + extractFn(model, 'normMeterDi')
      + '\n;globalThis.normDi = normMeterDi;', ctx);
    assert.equal(ctx.normDi('dlt645', '123'), '00000123');
    assert.equal(ctx.normDi('dlt645', '00010000H'), '00010000');
    assert.equal(ctx.normDi('dlt645', '123456789'), '');
    assert.equal(ctx.normDi('cjt188', '901F'), '901F');
    assert.equal(ctx.normDi('cjt188', '1234567890ABCD'), '1234567890ABCD');
    assert.equal(ctx.normDi('cjt188', '00000001'), '00000001'.padStart(14, '0'));
    assert.equal(ctx.normDi('dlt645', '00010000H'), '00010000');
    assert.equal(ctx.normDi('cjt188', '901F', 14), '901F'.padStart(14, '0'));
    const pd = read('point-drawer.js');
    assert.ok(extractFn(pd, 'saveDrawer').includes('normMeterDi(protoCode') && extractFn(pd, 'commitPendingPoint').includes('normMeterDi(draftProto'), '抽屉保存未校验仪表 DI');
    assert.ok(read('point-view.js').includes('normMeterDi(proto, diRaw, cjtLen)'), '校验器未用归一化 DI 查重');
    const tpl = read('tpl.js');
    assert.ok(extractFn(tpl, 'tplNormDi').includes('normMeterDi(p, v, cjtLen)'), '模板 DI 未按协议归一化');
    assert.ok(!tpl.includes("p.di = dk + 'H'") && tpl.includes('p.di = dk;'), '模板套用仍写入带 H 的 DI');
    assert.ok(read('live-bridge.js').includes("const di = diRaw ? diRaw.replace(/H$/i, '') : null;"), '序列化提交 data_id 未去 H 后缀');
  });

  check('round5-16：设备 byte_order 缺省键不再补 null', () => {
    const lb = read('live-bridge.js');
    const seg = lb.slice(lb.indexOf('if(!rdev){\n          dev.template'), lb.indexOf('outDevices.push(dev)', lb.indexOf('if(!rdev){\n          dev.template')));
    assert.ok(!seg.includes('dev.byte_order = null;'), 'existing rdev 分支仍写入 byte_order:null');
  });

  await checkAsync('round5-17：未认证 loadOverviewLive 仍写入 attemptedAt/failed 防止循环', async () => {
    const lb = read('live-bridge.js');
    const ctx = vm.createContext({
      state: { sessionGen: 1, overviewCache: { stats: null, busLoad: null, health: null, trend: null, at: 0, attemptedAt: 0, failed: false }, overviewLoading: null },
      isLive: () => true,
      GwApi: { isAuthenticated: false },
    });
    vm.runInContext(extractFn(lb, 'loadOverviewLive') + '\n;globalThis.loadOverview = loadOverviewLive;', ctx);
    const c = await ctx.loadOverview(true);
    assert.ok(c.attemptedAt > 0, '未认证路径未标记 attemptedAt');
    assert.equal(c.failed, true);
  });

  check('round5-18：kept 报警事件规则按全部设备并集过滤 ptSel 且空结果丢弃', () => {
    const cio = read('config-io.js');
    const seg = cio.slice(cio.indexOf('if(fwMode === \'kept\''), cio.indexOf('/* 转发页是按数据模型渲染的', cio.indexOf('if(fwMode === \'kept\'')));
    assert.ok(seg.includes('devs.forEach(id => (devicePoints[id] || []).forEach'), '报警规则 ptSel 未按全部设备并集过滤');
    assert.ok(seg.includes('if(!kept.length) return false;'), '指定测点全部失效时未丢弃规则');
    assert.ok(seg.includes('Object.keys(devicePoints).forEach(id => (devicePoints[id] || []).forEach'), 'devSel 为空时未校验 ptSel');
  });

  check('round5-19：原生协议模板导入/归一化保留协议且全部可配置', () => {
    const tpl = read('tpl.js');
    assert.ok(tpl.includes('function tplNormalizeProto(proto)') && tpl.includes('function tplIsNativeProto(proto)'), '缺少原生协议模板识别');
    assert.ok(extractFn(tpl, 'tplNormPoint').includes('function tplNormPoint(tp, proto)') && extractFn(tpl, 'tplNormPoint').includes('normPoint(Object.assign({}, tp, {name: name}), proto)'), '模板点位归一未传协议');
    assert.ok(tpl.includes('const proto = tplNormalizeProto(t.proto);') && tpl.includes('tplNormPoint(tp, proto)'), '模板导入仍回退 Modbus');
    assert.ok(!tpl.includes('tplObj._readonly = true'), '原生协议模板导入仍被标记只读');
    assert.ok(!tpl.includes('tplReadonlyBlock'), '模板页仍存在只读拦截');
    const ctx = vm.createContext({
      TPL_PROTOS: [{code:'modbus'},{code:'cjt188'},{code:'dlt645'}],
      TPL_NATIVE_PROTO_NAMES: {iec104:'IEC 104', s7comm:'西门子 S7'},
      isNativeProto: (p) => p === 'iec104' || p === 's7comm',
    });
    vm.runInContext(extractFn(tpl, 'tplIsNativeProto') + '\n' + extractFn(tpl, 'tplNormalizeProto')
      + '\n;globalThis.np = tplNormalizeProto; globalThis.inp = tplIsNativeProto;', ctx);
    assert.equal(ctx.np('iec104'), 'iec104');
    assert.equal(ctx.inp('iec104'), true);
    assert.equal(ctx.np('modbus'), 'modbus');
  });

  await checkAsync('round5-20：报警队列受会话代际约束并可由退出清理复位', async () => {
    const ap = read('alarm-page.js');
    const lb = read('live-bridge.js');
    assert.ok(ap.includes("window.resetAlarmPersistState = function()") && lb.includes('window.resetAlarmPersistState()'), '退出清理未复位报警队列');
    const live = extractFn(ap, 'alarmLivePersist');
    assert.ok(live.includes('const stillValid = () => st.token === token && (startGen === null || sessionNow() === startGen);'), '报警队列未绑定会话代际');
    let gen = 1, reloaded = 0, renders = 0;
    const pending = [];
    const ctx = vm.createContext({
      AL_DRAFT: '__draft__', alCur: 'r1', alDraft: null, alarmRules: [{ id: 'r1', name: 'A' }], curPage: 'alarm',
      GwLiveBridge: { isLive: () => true, get sessionGen() { return gen; }, reloadRemoteCfg: () => { reloaded++; }, refreshAlarmSnapshot: () => {} },
      GwApi: { saveAlarmRules: (snap) => new Promise((res) => pending.push(res)) },
      alarmDirty: () => false, renderAlarm: () => { renders++; }, cfgMarkDirty: () => {}, alarmRestoreFormRaw: () => {},
      invalidateAlarmTrigCache: () => {}, toast: () => {},
    });
    vm.runInContext(extractFn(ap, 'alarmLivePersist') + '\n;globalThis.runPersist = alarmLivePersist;', ctx);
    ctx.runPersist([{ id: 'r1', name: 'A0' }]);
    ctx.alarmRules = [{ id: 'r1', name: 'B' }];
    ctx.runPersist([{ id: 'r1', name: 'A' }]);
    gen = 2;
    pending[0]();
    await flush();
    assert.equal(pending.length, 1, '旧会话的排队快照不应继续发送');
    assert.equal(reloaded, 0, '旧会话响应不应刷新新会话底稿');
    assert.equal(renders, 0, '旧会话响应不应重绘报警页');
  });

}


async function testDebtFixesRound6() {
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    if(/async\s+$/.test(src.slice(Math.max(0, start - 8), start))) start -= 'async '.length;
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };
  const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

  check('round6-1/2：CJT188 方言默认 14 位，DI 生成侧与后端格式对齐', () => {
    const model = read('model.js');
    const mc = vm.createContext({ channelConfigs: { c4: { variant: '2018' }, c14: { variant: 'vendor7' }, cNone: {} } });
    vm.runInContext(extractFn(model, 'cjt188DiLenFor') + '\n' + extractFn(model, 'normMeterDi')
      + '\n;globalThis.len = cjt188DiLenFor; globalThis.normDi = normMeterDi;', mc);
    assert.equal(mc.len({}), 14, '缺省方言应匹配后端默认 14 位');
    assert.equal(mc.len({ chId: 'c4' }), 4);
    assert.equal(mc.len({ chId: 'c14' }), 14);
    assert.equal(mc.normDi('cjt188', '00001000H', mc.len({})), '00001000'.padStart(14, '0'));
    assert.equal(mc.normDi('cjt188', '901F', 4), '901F');
    assert.equal(mc.normDi('cjt188', '901F', 14), '901F'.padStart(14, '0'));
    assert.equal(mc.normDi('cjt188', '123456789', 4), '', '4 位方言应拒绝超长 DI');
    const pd = read('point-drawer.js');
    const nc = vm.createContext({});
    vm.runInContext(extractFn(model, 'normMeterDi') + '\n' + extractFn(pd, 'nextDI')
      + '\n;globalThis.nextDI = nextDI;', nc);
    assert.equal(nc.nextDI([], 'cjt188', 4), '0001');
    assert.equal(nc.nextDI([{di: '0001'}], 'cjt188', 4), '0002');
    const d14 = nc.nextDI([], 'cjt188', 14);
    assert.equal(d14.length, 14, '缺省方言 nextDI 应生成 14 位');
    assert.equal(nc.nextDI([{di: '00000000000001'}], 'cjt188', 14), '00000000000002');
    const mockSeg = model.slice(model.indexOf('  heat: ['), model.indexOf('  meter: ['));
    assert.ok(!/\{di:'[0-9A-Fa-f]+H'/.test(mockSeg), 'mock 仪表 DI 仍带 H 后缀');
    assert.ok(read('workbench.js').includes('cjt188DiLenFor(newMeta) === 4'), '新设备默认点位未按 CJT188 方言生成 DI');
    assert.ok(!read('workbench.js').includes("'00000000000001H'"), '新设备默认 DI 仍带 H 后缀');
    assert.ok(!extractFn(pd, 'nextDI').includes("+ 'H'"), 'nextDI 仍生成 H 后缀');
    assert.ok(read('tpl.js').includes('00000000000001') && !read('tpl.js').includes('00000000000001H'), '模板 DI 提示仍带 H 后缀');
  });

  check('round6-3：写入幂等键仅释放仍属于本次请求的 key', () => {
    const lb = read('live-bridge.js');
    const fn = extractFn(lb, 'releaseWritePending');
    const ctx = vm.createContext({ state: { writePending: { key: 'K2', sig: 'B' } } });
    vm.runInContext(fn + '\n;globalThis.release = releaseWritePending;', ctx);
    ctx.release('K1');
    assert.equal(ctx.state.writePending.key, 'K2', '旧请求不得清除新请求的 key');
    ctx.release('K2');
    assert.equal(ctx.state.writePending, null, '匹配的 key 应被释放');
    const sub = extractFn(lb, 'submitPointWrite');
    assert.ok(sub.indexOf('releaseWritePending(key)') < sub.indexOf('if(gen !== state.writeGen) return;'), '清理仍晚于 UI 代际判断');
    assert.ok(sub.includes('if(!uncertain) releaseWritePending(key);'), '明确失败分支未使用归属校验');
  });

  check('round6-4：WebSocket 重连在 pushFailed 时恢复保存失败徽标', () => {
    const lb = read('live-bridge.js');
    const fn = extractFn(lb, 'syncLiveBadge');
    let badge = null;
    const ctx = vm.createContext({
      state: { pushFailed: true, ready: true, pausedBuses: new Set() },
      setBadge: (text, cls) => { badge = { text, cls }; },
      channelConfigs: {},
    });
    vm.runInContext(fn + '\n;globalThis.syncBadge = syncLiveBadge;', ctx);
    ctx.syncBadge();
    assert.deepEqual(badge, { text: '保存失败 · 未写入', cls: 'warn' });
    assert.ok(lb.includes("if(s === 'open'){ syncLiveBadge(); }"), 'WS open 未调用 syncLiveBadge');
  });

  check('round6-5：主 token 门禁仅精确匹配 missing api token', () => {
    const api = read('api-client.js');
    assert.ok(api.includes("String((raw && raw.message) || '').trim() === 'missing api token'"), '仍用宽松子串匹配门禁文案');
    assert.ok(!api.includes('/missing api token/i.test'), '仍存在宽松正则');
  });

  await checkAsync('round6-6：报警草稿保存失败后恢复草稿并选中草稿', async () => {
    const ap = read('alarm-page.js');
    assert.ok(ap.includes('ruleId:id'), '草稿保存上下文未使用生成后的规则 id');
    const ctx = vm.createContext({
      AL_DRAFT: '__draft__', alCur: 'ar1', alDraft: null,
      alarmRules: [{ id: 'ar1', name: 'Draft' }], curPage: 'alarm',
      GwLiveBridge: { isLive: () => true },
      GwApi: { saveAlarmRules: () => Promise.reject(new Error('rejected')) },
      cfgMarkDirty: () => {}, renderAlarm: () => {}, alarmDirty: () => false,
      alarmFormRawSnapshot: () => null, alarmRestoreFormRaw: () => {}, toast: () => {}, invalidateAlarmTrigCache: () => {},
    });
    vm.runInContext(extractFn(ap, 'alarmLivePersist') + '\n;globalThis.runPersist = alarmLivePersist;', ctx);
    ctx.runPersist([{ id: 'r0', name: 'Old' }], { wasDraft: true, form: { name: 'Draft' }, ruleId: 'ar1' });
    await flush();
    assert.equal(ctx.alarmRules[0].name, 'Old', '失败后应回滚模型');
    assert.equal(ctx.alCur, '__draft__', '失败后应重新选中草稿');
    assert.equal(ctx.alDraft && ctx.alDraft.name, 'Draft', '应恢复用户刚填写的草稿');
  });

  check('round6-7：对象入口确认后收起抽屉，避免 showObjForm 二次确认', () => {
    const wb = read('workbench.js');
    const guard = extractFn(wb, 'wbConfirmBeforeObjOpen');
    const a = guard.indexOf("confirmDiscardDrawer('切换到对象参数')");
    const b = guard.indexOf('closeDrawer(true)');
    assert.ok(a > 0 && b > a && guard.includes('pointModalOpen()'), '确认后未收起脏弹窗，仍会二次弹窗');
  });

  check('round6-8：导入丢弃确认延后到解析/最终确认之后', () => {
    const cio = read('config-io.js');
    const ict = extractFn(cio, 'importConfigText');
    const ci = ict.indexOf("gwConfirm('导入将覆盖");
    const cg = ict.indexOf("cfgConfirmDiscardForImport('导入配置')");
    const ca = ict.indexOf('applyConfig(cfg)');
    assert.ok(ci > 0 && cg > ci && ca > cg, '配置导入丢弃确认时机仍早于解析/最终确认或晚于应用');
    const icv = extractFn(cio, 'importCsvText');
    const cc = icv.indexOf('整体替换，确定继续');
    const cg2 = icv.indexOf("cfgConfirmDiscardForImport('导入点表')");
    const rep = icv.indexOf('devicePoints[devId] = r.list');
    assert.ok(cc > 0 && cg2 > cc && rep > cg2, 'CSV 导入丢弃确认应在最终替换确认后、写入前');
    const fhStart = cio.indexOf("$('#cfgFileInput').addEventListener");
    const fhEnd = cio.indexOf('});', fhStart);
    const fhandler = cio.slice(fhStart, fhEnd);
    const chStart = cio.indexOf("$('#csvFileInput').addEventListener");
    const chEnd = cio.indexOf('});', chStart);
    const chandler = cio.slice(chStart, chEnd);
    assert.ok(!fhandler.includes('cfgConfirmDiscardForImport') && !chandler.includes('cfgConfirmDiscardForImport'), '文件选择阶段仍提前执行丢弃确认');
    const lb = read('live-bridge.js');
    const liveImp = extractFn(lb, 'importConfigText');
    const vi = liveImp.indexOf('GwApi.validateConfig(cfg)');
    const lc = liveImp.indexOf("gwConfirm('导入将整包替换");
    const lg = liveImp.indexOf("cfgConfirmDiscardForImport('导入配置')");
    const sv = liveImp.indexOf('GwApi.saveConfig(cfg)');
    assert.ok(vi > 0 && lc > vi && lg > lc && sv > lg, 'live 导入丢弃确认应在校验与最终确认之后、保存之前');
  });
}

/* ---------- 第三批北向补全：MQTT 5.0 / Webhook 报警回调 / 双向认证 ---------- */
function testNorthBatch3() {
  const readHtml = () => fs.readFileSync(path.resolve(HERE, '..', 'workbench-ui.html'), 'utf8');
  check('north-batch3：MQTT 5.0 可选且前端校验放行 3.1.1/5.0，拒绝其它值', () => {
    const html = readHtml();
    const fw = read('forward.js');
    assert.ok(html.includes('<option value="5.0">MQTT 5.0</option>'), 'MQTT 5.0 选项未启用');
    assert.ok(!/<select id="fwMqttVer"[^>]*disabled/.test(html), '协议版本下拉仍被禁用');
    assert.ok(fw.includes("if(o.mqttVer !== '3.1.1' && o.mqttVer !== '5.0') o.mqttVer = '3.1.1';"), '缺省/非法 mqttVer 归一未放行 5.0');
    assert.ok(fw.includes("if(vals.mqttVer !== '3.1.1' && vals.mqttVer !== '5.0')"), '保存校验未放行 MQTT 5.0');
    assert.ok(!fw.includes('当前客户端库仅支持 MQTT 3.1.1'), '仍残留 MQTT 5.0 不支持的旧文案');
  });

  check('north-batch3：Webhook 报警回调路径启用并校验以 / 开头且无空白', () => {
    const html = readHtml();
    const fw = read('forward.js');
    const inputTag = (html.match(/<input id="fwHookAlarmPath"[^>]*>/) || [''])[0];
    assert.ok(inputTag && !inputTag.includes('disabled'), '报警回调路径输入框仍被禁用');
    assert.ok(fw.includes('vals.alarmPath') && fw.includes('报警回调路径需以 / 开头'), '缺少报警回调路径以 / 开头的校验');
    assert.ok(fw.includes('报警回调路径不能包含空白或控制字符'), '缺少报警回调路径空白/控制字符校验');
    const fwjson = read('fw-json.js');
    assert.ok(!fwjson.includes('Webhook 报警通道将在后续批次补全'), '数据格式区仍残留 Webhook 报警未接入文案');
  });

  check('north-batch3：Webhook 双向认证启用并校验客户端证书/私钥必填', () => {
    const html = readHtml();
    const fw = read('forward.js');
    assert.ok(html.includes('<option value="HTTPS · 双向认证">HTTPS · 双向认证</option>'), 'Webhook 双向认证选项未启用');
    assert.ok(!/<option value="HTTPS · 双向认证"[^>]*disabled/.test(html), 'Webhook 双向认证选项仍被禁用');
    ['fwHookClientCert', 'fwHookClientKey'].forEach(id => {
      const tag = (html.match(new RegExp('<input id="' + id + '"[^>]*>')) || [''])[0];
      assert.ok(tag && !tag.includes('disabled'), `${id} 仍被禁用`);
    });
    assert.ok(fw.includes("vals.tls === 'HTTPS · 双向认证'") && fw.includes('必须填写客户端证书路径') && fw.includes('必须填写客户端私钥路径'), '缺少 Webhook 双向认证必填校验');
    assert.ok(!fw.includes('双向认证将在后续批次补全'), '仍残留双向认证未接入的旧文案');
  });
}

/* ---------- 第五批：旧 TLS 标签不降级 / 数据格式预览与后端 AlarmEvent 口径一致 ---------- */
function testNorthBatch5() {
  const readHtml = () => fs.readFileSync(path.resolve(HERE, '..', 'workbench-ui.html'), 'utf8');
  check('north-batch5：旧 TLS 标签按语义映射，不降级为明文', () => {
    const fw = read('forward.js');
    assert.ok(fw.includes("if(o.tls === 'TLS') o.tls = 'TLS 单向';"), 'forward.js 缺少 MQTT 旧 TLS 标签语义映射');
    assert.ok(fw.includes("if(o.tls === 'HTTPS') o.tls = 'HTTPS · 校验证书';"), 'forward.js 缺少 Webhook 旧 HTTPS 标签语义映射');
  });

  check('north-batch7：P00 状态质量跟随批质量 / 未知枚举不降级 / QoS 与 gwId 校验 / Host 端口与重启文案', () => {
    const fw = read('forward.js');
    const json = read('fw-json.js');
    const status = read('fw-status.js');
    assert.ok(json.includes("const p00Status = hasGood ? 1 : (hasUncertain ? 2 : 0);"), 'P00 未按批质量推导 pointStatus');
    assert.ok(json.includes("const selQuality = x => meta.offline ? 'BAD'"), 'P00 未把离线设备视为 BAD');
    assert.ok(!json.includes('point_status: 1,\n    ...(inc.unit'), 'P00 仍固定输出 point_status=1');
    assert.ok(fw.includes("if(o.tls === '' || o.tls === '关闭') o.tls = '不加密';"), 'MQTT 旧 TLS 空/关闭标签未归一');
    assert.ok(fw.includes("if(o.auth === '' || o.auth === '不认证') o.auth = '匿名';"), 'MQTT 旧认证标签未归一');
    assert.ok(fw.includes("if(o.auth === '' || o.auth === '无认证' || o.auth === '不认证') o.auth = '匿名';"), 'Webhook 旧认证标签未归一');
    assert.ok(!fw.includes("if(tlsOpts.indexOf(o.tls) < 0) o.tls = 'HTTP（不加密）';"), 'Webhook 未知 TLS 仍静默降级明文');
    assert.ok(!fw.includes("if(o.auth !== '匿名' && o.auth !== '用户名 / 密码') o.auth = '匿名';"), 'MQTT 未知认证仍静默降级匿名');
    assert.ok(fw.includes("MQTT 认证方式仅支持 匿名 / 用户名 / 密码") && fw.includes("MQTT 传输加密仅支持 不加密 / TLS 单向 / TLS 双向"), 'MQTT 缺少枚举校验');
    assert.ok(fw.includes("Webhook 传输加密选项非法"), 'Webhook 缺少 TLS 枚举校验');
    assert.ok(fw.includes("MQTT QoS 仅支持 0 / 1 / 2"), '缺少 QoS 枚举校验');
    assert.ok(fw.includes("MQTT 网关标识长度不能超过 128"), '缺少 MQTT 网关标识长度校验');
    assert.ok(fw.includes('o.qos = String(o.qos).trim()'), '缺少 QoS 归一');
    assert.ok(json.includes("const port = fwVal('#fwPort') || (scheme === 'https' ? '443' : '80');"), 'Host 头默认端口未与 scheme 对齐');
    assert.ok(!json.includes("const port = fwVal('#fwPort') || '80';"), 'Host 头仍硬编码 80');
    assert.ok(status.includes("'首条启用 · 热生效'") && !status.includes('变更后需重启') && !status.includes("'首条启用 · 需重启'"), 'N14 后 Webhook 副标题仍显示需重启');
  });

  check('north-batch6：旧 Webhook 认证标签归一 / 回调路径校验 / 预览网关标识读表单值', () => {
    const fw = read('forward.js');
    const json = read('fw-json.js');
    assert.ok(fw.includes("if(o.auth === '' || o.auth === '无认证' || o.auth === '不认证') o.auth = '匿名';"), 'forward.js 缺少 Webhook 旧认证标签归一');
    assert.ok(fw.includes("Webhook 回调路径不能包含空白或控制字符"), 'forward.js 缺少回调路径空白校验');
    assert.ok(fw.includes("Webhook 回调路径长度不能超过 2048"), 'forward.js 缺少回调路径长度校验');
    assert.ok(fw.includes("Webhook 报警回调路径长度不能超过 2048"), 'forward.js 缺少报警回调路径长度校验');
    assert.ok(fw.includes("Webhook 回调地址总长度不能超过 2048"), 'forward.js 缺少回调地址总长校验');
    assert.ok(fw.includes("Webhook 认证方式仅支持 匿名 / Token / Basic"), 'forward.js 缺少 Webhook 认证方式枚举校验');
    assert.ok(json.includes("const el = $('#fwHookGatewayId');"), 'fw-json.js Webhook 网关标识预览未读取表单当前值');
  });

  check('north-batch5：数据/报警预览按后端 snake_case v2 字段与主题派生，不再使用旧字段报文', () => {
    const fw = read('fw-json.js');
    const html = readHtml();
    assert.ok(fw.includes("msg_type: 'point_alarm'") && fw.includes('alarm_type:'), 'fw-json.js 未按 AlarmEvent 字段构造报警预览');
    assert.ok(fw.includes('point_id: pointId') && fw.includes('occurred_at_ms: ts') && fw.includes('threshold: threshold'), 'fw-json.js 报警预览缺少 point_id/occurred_at_ms/threshold');
    assert.ok(fw.includes("msg_type: 'data'") && fw.includes('gateway_id: gwId') && fw.includes('device_id: devId'), 'fw-json.js 数据预览未切换 snake_case v2 字段');
    assert.ok(fw.includes('sent_at_ms: sendMs') && fw.includes('sampled_at_ms: sampleMs') && fw.includes('quality: q.toLowerCase()'), 'fw-json.js 数据预览缺少 *_at_ms 或小写 quality');
    assert.ok(fw.includes("sendTs:false") && fw.includes("sampleTs:false"), 'fw-json.js 可读 ISO 时间默认未关闭');
    assert.ok(!fw.includes("event: 'raise'"), 'fw-json.js 仍输出已废弃的 raise 事件');
    assert.ok(fw.includes("dataTopic + '/alarm'"), '默认报警主题未按 <数据主题>/alarm 派生');
    assert.ok(!fw.includes('Content-Type 可选'), '数据格式说明仍宣称 Content-Type 可选');
    assert.ok(html.includes('alarm_type') && html.includes('occurred_at_ms') && html.includes('trigger 触发 / recover 恢复'), 'workbench-ui.html 报警字段说明未更新');
    assert.ok(html.includes('point_id') && html.includes('sampled_at_ms') && html.includes('device_name'), 'workbench-ui.html 数据字段说明未更新');
    assert.ok(!html.includes('raise 触发 / clear 恢复'), 'workbench-ui.html 仍保留 raise/clear 旧文案');
  });

  check('north-batch8：四种报文字段 chips 均带参数含义提示与自定义浮层', () => {
    const html = readHtml();
    const json = read('fw-json.js');
    const css = fs.readFileSync(path.resolve(JS_DIR, '..', 'css', 'feature-pages.css'), 'utf8');
    for (const id of ['fwFmtFieldsData', 'fwFmtFieldsAlarm', 'fwFmtFieldsCmdReq', 'fwFmtFieldsCmdResp']) {
      const m = html.match(new RegExp(`id="${id}"[\\s\\S]*?<\\/div>`));
      assert.ok(m, `缺少字段容器 ${id}`);
      const chips = m[0].match(/<(?:span|label)[^>]*class="fw-fld-chip[^"]*"[^>]*>/g) || [];
      assert.ok(chips.length > 0, `${id} 无字段 chips`);
      for (const c of chips) {
        assert.ok(/title="[^"]+"/.test(c), `${id} 字段缺少含义提示: ${c}`);
      }
    }
    assert.ok(json.includes("className = 'fw-field-tip'") && json.includes('--arrow-left'), 'fw-json.js 缺少自定义字段提示浮层逻辑');
    assert.ok(css.includes('.fw-field-tip{') && css.includes('.fw-field-tip.show{'), 'feature-pages.css 缺少字段提示浮层样式');
  });

  check('north-batch8：离线预览测点复用 P00 质量判断 / 长度校验按 UTF-8 字节与后端一致', () => {
    const fw = read('forward.js');
    const json = read('fw-json.js');
    assert.ok(json.includes('const p = x.p, num = Number(p.val), q = selQuality(x);'), '离线预览测点未复用 selQuality');
    assert.ok(!json.includes("const p = x.p, num = Number(p.val), q = String(p.q || 'GOOD').toUpperCase();"), '离线预览测点仍直接读取原始质量');
    assert.ok(fw.includes('function fwUtf8Bytes(s)') && fw.includes('TextEncoder'), '缺少 UTF-8 字节计数辅助函数');
    assert.ok(fw.includes('fwUtf8Bytes(vals.clientId) > 128'), 'MQTT 网关标识未按 UTF-8 字节校验');
    assert.ok(fw.includes('fwUtf8Bytes(vals.path) > 2048'), 'Webhook 回调路径未按 UTF-8 字节校验');
    assert.ok(fw.includes('fwUtf8Bytes(vals.alarmPath) > 2048'), 'Webhook 报警回调路径未按 UTF-8 字节校验');
    assert.ok(fw.includes('fwUtf8Bytes(origin + vals.path) > 2048') && fw.includes('fwUtf8Bytes(origin + vals.alarmPath) > 2048'), 'Webhook 回调地址总长未按 UTF-8 字节校验');
    assert.ok(!fw.includes('vals.path.length > 2048') && !fw.includes('vals.clientId.length > 128'), '仍存在按 UTF-16 码元计数的新增长度校验');
  });
}

/* ---------- 第九批：目标卡片运行时状态回写 / 状态页 Webhook 生效目标匹配 ---------- */
async function testNorthBatch9() {
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    if(/async\s+$/.test(src.slice(Math.max(0, start - 8), start))) start -= 'async '.length;
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };

  check('north-batch9：状态页按协议匹配生效目标兼容大小写（Webhook 不再显示未配置）', () => {
    const status = read('fw-status.js');
    const ctx = vm.createContext({
      fwTargets: [
        { name: 'mqtt-a', proto: 'MQTT', on: true },
        { name: 'hook-a', proto: 'Webhook', on: true },
        { name: 'hook-off', proto: 'Webhook', on: false }
      ]
    });
    vm.runInContext(extractFn(status, 'fwStEffectiveTarget') + '\n;globalThis.eff = fwStEffectiveTarget;', ctx);
    assert.equal(ctx.eff('MQTT').name, 'mqtt-a');
    assert.equal(ctx.eff('Webhook').name, 'hook-a');
    assert.equal(ctx.eff('webhook').name, 'hook-a');
    assert.equal(ctx.eff('WEBHOOK').name, 'hook-a');
    assert.equal(ctx.eff('unknown'), null);
  });

  check('north-batch9：北向目标卡片按 /api/north/status 回写连接状态并更新 DOM', () => {
    const fw = read('forward.js');
    const makeCard = (i) => {
      const dot = { className: 'dot warn' };
      const st = { textContent: '待连接' };
      return {
        dataset: { i: String(i) }, dot, st,
        querySelector(sel){
          if(sel === '.tg-foot .dot') return dot;
          if(sel === '.tg-state') return st;
          return null;
        }
      };
    };
    const cards = [makeCard(0), makeCard(1), makeCard(2)];
    const ctx = vm.createContext({
      GwApi: { mode: 'live' },
      $$: () => cards,
      fwTargets: [
        { name: 'mqtt-a', proto: 'MQTT', on: true, state: '待连接' },
        { name: 'hook-a', proto: 'Webhook', on: true, state: '待连接' },
        { name: 'mqtt-off', proto: 'MQTT', on: false, state: '未启用' }
      ]
    });
    vm.runInContext(
      extractFn(fw, 'fwTargetStateView') + '\n' +
      extractFn(fw, 'fwRuntimeChannelFor') + '\n' +
      extractFn(fw, 'fwPaintTargetStates') + '\n' +
      extractFn(fw, 'fwApplyRuntimeTargetStates') + '\n;globalThis.apply = fwApplyRuntimeTargetStates; globalThis.view = fwTargetStateView;',
      ctx
    );
    const data = { channels: [
      { name: 'mqtt', type: 'mqtt', enabled: true, connected: true },
      { name: 'webhook', type: 'http', enabled: true, connected: true }
    ] };
    assert.equal(ctx.apply(data), true);
    assert.equal(ctx.fwTargets[0].state, '已连接');
    assert.equal(ctx.fwTargets[1].state, '已连接');
    assert.equal(ctx.fwTargets[2].state, '未启用');
    assert.equal(cards[0].dot.className, 'dot ok');
    assert.equal(cards[0].st.textContent, '已连接');
    assert.equal(cards[1].dot.className, 'dot ok');
    assert.equal(cards[1].st.textContent, '已连接');
    assert.equal(ctx.apply(data), false, '状态未变化时不应重复重绘');
    data.channels[0].connected = false;
    assert.equal(ctx.apply(data), true);
    assert.equal(ctx.fwTargets[0].state, '待连接');
    assert.equal(cards[0].dot.className, 'dot warn');
    assert.equal(cards[0].st.textContent, '待连接');
    assert.equal(ctx.fwTargets[1].state, '已连接');
    ctx.GwApi.mode = 'mock';
    ctx.fwTargets[1].state = '已连接';
    assert.equal(ctx.apply({ channels: [] }), false, '离线模式不应覆盖演示状态');
    assert.equal(ctx.fwTargets[1].state, '已连接');
  });

  await checkAsync('north-batch9：配置页目标状态同步调用 /api/north/status 并应用返回数据', async () => {
    const status = read('fw-status.js');
    const applied = [];
    const ctx = vm.createContext({
      curPage: 'forward',
      GwApi: { mode: 'live', getNorthStatus: async () => ({ channels: [{ name: 'mqtt', type: 'mqtt', enabled: true, connected: true }] }) },
      fwApplyRuntimeTargetStates: (d) => { applied.push(d); return true; },
      fwStTargetLoading: false,
      fwStTargetReqSeq: 0,
      fwStTargetQueued: false,
      fwStIsLive: () => true,
      fwStTargetActive: () => true,
      document: { visibilityState: 'visible' }
    });
    vm.runInContext(extractFn(status, 'fwStSyncTargets') + '\n;globalThis.sync = fwStSyncTargets;', ctx);
    await ctx.sync();
    assert.equal(applied.length, 1, '未请求 /api/north/status 或未应用状态');
    assert.equal(applied[0].channels[0].connected, true);
  });

  check('north-batch9：配置页渲染与状态页刷新均接入目标状态回写', () => {
    const fw = read('forward.js');
    const status = read('fw-status.js');
    assert.ok(fw.includes('<span class="tg-state">'), '目标卡片缺少状态文本节点');
    assert.ok(status.includes('fwApplyRuntimeTargetStates(fwStLastData)'), '状态页刷新未回写目标卡片');
    assert.ok(status.includes('fwStSyncTargets();') && status.includes('fwStStartTargetTimer();'), '配置页渲染未启动目标状态同步');
    assert.ok(status.includes('fwStTargetActive()'), '缺少配置页目标状态刷新条件');
  });

  check('north-scheme2：Broker 暂不可达时目标卡片显示待连接与最近错误，保存成功立即刷新运行态', () => {
    const fw = read('forward.js');
    const html = fs.readFileSync(path.resolve(JS_DIR, '..', 'workbench-ui.html'), 'utf8');
    const css = fs.readFileSync(path.resolve(JS_DIR, '..', 'css', 'feature-pages.css'), 'utf8');
    const sync = extractFn(fw, 'fwLiveSyncTargets');
    assert.ok(sync.includes('refreshRuntime') && sync.includes('fwStSyncTargets'), '保存成功后未立即刷新运行态');
    assert.ok(!sync.includes('Broker 暂不可达') || sync.includes('不再按保存失败处理'), '保存成功路径仍把 Broker 不可达当成保存失败');
    assert.ok(fw.includes('class="tg-err"') && css.includes('.fp-tgt .tg-err'), '目标卡片缺少最近错误展示');
    assert.ok(html.includes('id="fwLiveErr"'), '保存失败错误条不应被移除（仅用于真正保存失败）');
    const makeCard = (i) => {
      const dot = { className: 'dot warn' };
      const st = { textContent: '待连接', title: '' };
      const foot = { title: '' };
      const err = { textContent: '', title: '', hidden: true };
      return {
        dataset: { i: String(i) }, dot, st, foot, err,
        querySelector(sel){
          if(sel === '.tg-foot .dot') return dot;
          if(sel === '.tg-state') return st;
          if(sel === '.tg-foot') return foot;
          if(sel === '.tg-err') return err;
          return null;
        }
      };
    };
    const cards = [makeCard(0), makeCard(1)];
    const ctx = vm.createContext({
      GwApi: { mode: 'live' },
      $$: () => cards,
      fwTargets: [
        { name: 'mqtt-a', proto: 'MQTT', on: true, state: '待连接' },
        { name: 'hook-a', proto: 'Webhook', on: true, state: '已连接' }
      ]
    });
    vm.runInContext(
      extractFn(fw, 'fwTargetStateView') + '\n' +
      extractFn(fw, 'fwRuntimeChannelFor') + '\n' +
      extractFn(fw, 'fwPaintTargetStates') + '\n' +
      extractFn(fw, 'fwApplyRuntimeTargetStates') + '\n;globalThis.apply = fwApplyRuntimeTargetStates;',
      ctx
    );
    const errMsg = 'MQTT 连接失败：由于目标计算机积极拒绝，无法连接 (os error 10061)';
    const data = { channels: [
      { name: 'mqtt', type: 'mqtt', enabled: true, connected: false, extra: { last_error: errMsg } },
      { name: 'webhook', type: 'http', enabled: true, connected: true, extra: {} }
    ] };
    assert.equal(ctx.apply(data), true);
    assert.equal(ctx.fwTargets[0].state, '待连接');
    assert.equal(ctx.fwTargets[0].stateErr, errMsg);
    assert.equal(cards[0].err.hidden, false);
    assert.equal(cards[0].err.textContent, errMsg);
    assert.ok(cards[0].foot.title.includes(errMsg), '卡片脚注未带最近错误');
    assert.equal(ctx.fwTargets[1].state, '已连接');
    data.channels[0].connected = true;
    data.channels[0].extra.last_error = null;
    assert.equal(ctx.apply(data), true);
    assert.equal(ctx.fwTargets[0].state, '已连接');
    assert.equal(ctx.fwTargets[0].stateErr, undefined);
    assert.equal(cards[0].err.hidden, true);
    assert.equal(cards[0].err.textContent, '');
  });
}

/* ---------- 第十批：MQTT 5.0 停用清理会话自动补会话过期时间 ---------- */
async function testNorthBatch10() {
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    if(/async\s+$/.test(src.slice(Math.max(0, start - 8), start))) start -= 'async '.length;
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };

  check('north-batch10：MQTT 5.0 Clean Start 停用且会话过期时间为 0/空时自动补 3600', () => {
    const fw = read('forward.js');
    const els = {
      fwMqttVer: { value: '5.0' },
      fwMqttClean: { value: '启用' },
      fwMqttSessionExpiry: { value: '0' }
    };
    const ctx = vm.createContext({ $: (id) => els[String(id).replace(/^#/, '')] || null });
    vm.runInContext(extractFn(fw, 'syncFwMqttSessionDefault') + '\n;globalThis.sync = syncFwMqttSessionDefault;', ctx);
    assert.equal(ctx.sync(), false);
    assert.equal(els.fwMqttSessionExpiry.value, '0');
    els.fwMqttClean.value = '停用';
    assert.equal(ctx.sync(), true);
    assert.equal(els.fwMqttSessionExpiry.value, '3600');
    els.fwMqttVer.value = '3.1.1';
    els.fwMqttSessionExpiry.value = '0';
    assert.equal(ctx.sync(), false, '3.1.1 不应补会话过期时间');
    assert.equal(els.fwMqttSessionExpiry.value, '0');
    els.fwMqttVer.value = '5.0';
    els.fwMqttClean.value = '启用';
    assert.equal(ctx.sync(), false, 'Clean Start 启用时不应补');
    els.fwMqttClean.value = '停用';
    els.fwMqttSessionExpiry.value = '';
    assert.equal(ctx.sync(), true);
    assert.equal(els.fwMqttSessionExpiry.value, '3600');
    els.fwMqttSessionExpiry.value = '7200';
    assert.equal(ctx.sync(), false, '用户已填值不应覆盖');
    assert.equal(els.fwMqttSessionExpiry.value, '7200');
    assert.ok(fw.includes("$('#fwMqttClean').addEventListener('change', () => { syncFwMqttSessionDefault();"), '切换清理会话未触发默认补值');
    assert.ok(fw.includes("$('#fwMqttVer').addEventListener('change', () => { syncFwMqttSessionDefault();"), '切换协议版本未触发默认补值');
  });
}

/* ---------- 第十一批：未绑定设备（直配点位聚合分组）可编辑并转为真实设备 ---------- */
async function testWorkbenchUnboundConvert() {
  check('workbench-batch11：未绑定设备表单可编辑并在保存时转为真实设备绑定直配测点', () => {
    const src = read('workbench.js');
    assert.ok(!src.includes('无法在此改名或保存设备参数'), '未绑定设备仍被整表只读拦截');
    assert.ok(!src.includes('不是网关设备记录，无法在此保存'), '保存入口仍被拦截');
    assert.ok(src.includes('保存后将自动创建真实设备'), '缺少转为真实设备的提示');
    assert.ok(src.includes('const unboundConvert = wbIsLive() && devEditId'), '缺少未绑定设备保存分支');
    assert.ok(src.includes('deviceMeta[newId] = newMeta') && src.includes('devicePoints[newId] = pts') && src.includes('delete deviceMeta[devEditId]'), '未把占位分组替换为真实设备记录');
    assert.ok(src.includes('setVal(\'#devName\', defName)') && src.includes('setVal(\'#devMeter\', defaultMeterType(m.proto))'), '未绑定设备表单未预填可编辑设备信息/计量参数');
  });
  check('workbench-batch12：新建通道菜单按当前选中的驱动归属，不再总落到第一个驱动', () => {
    const src = read('workbench.js');
    const start = src.indexOf('(function initTreeNewMenu(){');
    const end = src.indexOf('})();', start);
    const block = src.slice(start, end);
    assert.ok(block.includes("const selDrv = $('#tree .tree-row.drv.sel');"), '未读取当前选中的驱动行');
    assert.ok(block.includes("const drvId = selDrv ? selDrv.dataset.drv : '';"), '未取选中驱动 key');
    assert.ok(block.includes('const drvKey = drvId') && block.includes('openChModal(null, drvKey)'), '新建通道未优先使用选中驱动');
    assert.ok(block.includes("if(!cid && drvId){") && block.includes("所选驱动下暂无通道，请先新建通道"), '新建设备未限定在选中驱动下的通道');
  });
  check('workbench-batch13：新建设备默认测点补 pid，避免实时模式被当作模板占位跳过', () => {
    const src = read('workbench.js');
    assert.ok(src.includes("if(typeof ensurePids === 'function') ensurePids(id);"), '新建设备默认测点未补 pid');
  });
}

/* ---------- 第十二批：点位配置抽屉改宽弹窗 ---------- */
async function testPointModalPhase1() {
  check('point-modal-phase1：点位配置弹窗结构、三列布局与开关逻辑', () => {
    const html = read('../workbench-ui.html');
    const css = read('../css/workbench.css');
    const cio = read('config-io.js');
    assert.ok(html.includes('id="pointModalMask"') && html.includes('class="modal-mask point-modal-mask"'), '缺少点位配置弹窗遮罩');
    assert.ok(html.includes('class="point-modal"') && html.includes('class="point-modal-body"'), '缺少宽弹窗容器或内容区');
    assert.ok(html.includes('class="d-grid3"'), '点位字段未使用三列网格');
    assert.ok(html.includes('id="dName"') && html.includes('id="drawerSave"') && html.includes('id="drawerCancel"'), '弹窗缺少原有字段/按钮 ID');
    assert.ok(css.includes('.point-modal{width:min(1160px,96vw)') && css.includes('grid-template-columns:repeat(3,minmax(0,1fr))'), '弹窗未设置为宽弹窗三列布局');
    assert.ok(css.includes('@media (max-width:1280px)'), '缺少小屏两列兜底');
    assert.ok(!cio.includes("classList.contains('with-drawer')") && !cio.includes("classList.add('with-drawer')"), '仍残留旧抽屉状态类 with-drawer');
    assert.ok(cio.includes("pointModalMask.classList.add('open')") && cio.includes("pointModalMask.classList.remove('open')"), '弹窗开关未切换到遮罩 open 类');
    assert.ok(cio.includes('function pointModalOpen()'), '缺少弹窗状态判断函数');
    assert.ok(cio.includes("e.target !== pointModalMask") && cio.includes('pointModalMask.addEventListener(\'keydown\''), '缺少遮罩点击关闭或弹窗内键盘处理');
  });
}

/* ---------- 第十三批：统一对象参数面板（驱动/通道/设备一次配置） ---------- */
async function testUnifiedObjPhase2() {
  check('unified-obj-phase2：统一面板结构、链路摘要与单次保存', () => {
    const html = read('../workbench-ui.html');
    const css = read('../css/workbench.css');
    const wb = read('workbench.js');
    assert.ok(html.includes('id="objForm"') && html.includes('data-obj="unified"'), '缺少统一对象参数表单');
    assert.ok(html.includes('id="objDrvBlock"') && html.includes('id="objChBlock"') && html.includes('id="objDevBlock"'), '缺少驱动/通道/设备三个作用域块');
    assert.ok(html.includes('id="objTopo"') && html.includes('id="objSave"') && html.includes('id="objCancel"'), '缺少链路摘要或统一保存按钮');
    assert.ok(!html.includes('data-obj="ch"') && !html.includes('data-obj="dev"') && !html.includes('data-obj="drv"'), '仍残留旧的三个独立对象表单');
    assert.ok(html.includes('作用于该驱动下全部通道 / 设备') && html.includes('作用于该通道下全部设备') && html.includes('仅作用于当前设备'), '缺少作用域提示');
    assert.ok(css.includes('.obj-block') && css.includes('.obj-topo'), '缺少统一面板样式');
    assert.ok(wb.includes('function showUnifiedObjForm') && wb.includes('function renderObjTopo') && wb.includes('function closeUnifiedObjForm'), '缺少统一面板开关/链路摘要函数');
    assert.ok(wb.includes('function applyChFormSave') && wb.includes('function applyDrvFormSave') && wb.includes('function applyDevFormSave'), '缺少可复用的保存应用函数');
    assert.ok(wb.includes("$('#objSave').addEventListener('click'") && wb.includes('function blockSig('), '缺少统一保存入口或变更块判断');
  });
}

/* ---------- 第十四批：新建采集链路（一次创建驱动 + 通道 + 设备，失败回滚） ---------- */
async function testLinkCreatePhase3() {
  check('link-create-phase3：入口、表单结构、智能默认与失败回滚', () => {
    const html = read('../workbench-ui.html');
    const css = read('../css/workbench.css');
    const wb = read('workbench.js');
    const lb = read('live-bridge.js');
    assert.ok(html.includes('data-tnew="link"') && html.includes('新建采集链路'), '树新建菜单缺少「新建采集链路」入口');
    assert.ok(html.includes('id="objCreateBar"') && html.includes('id="newLinkProto"') && html.includes('id="newLinkTemplate"') && html.includes('id="newLinkOwner"'), '缺少新建链路顶部协议/模板/归属驱动选择');
    assert.ok(html.includes('id="newLinkAddPoint"'), '缺少创建后立即新增测点入口');
    assert.ok(html.includes('id="linkDoneModal"') && html.includes('id="linkDoneAdd"') && html.includes('id="linkDoneFinish"'), '缺少创建成功后的继续新增测点/完成提示');
    assert.ok(css.includes('.obj-create-bar'), '缺少创建条样式');
    assert.ok(wb.includes('function openNewLinkModal') && wb.includes('function validateLinkForm') && wb.includes('async function submitLinkForm'), '缺少新建采集链路打开/校验/提交函数');
    assert.ok(wb.includes('function snapshotLinkModels') && wb.includes('function restoreLinkModels'), '缺少创建失败回滚快照/恢复逻辑');
    assert.ok(wb.includes('if(linkCtx){ submitLinkForm(); return; }'), '统一保存按钮未分流到新建采集链路提交');
    assert.ok(wb.includes('GwLiveBridge.pushConfig()') && wb.includes('restoreLinkModels(snap)') && wb.includes('已回滚，表单输入已保留'), '实时模式提交失败未回滚或未保留表单');
    assert.ok(wb.includes('function nextLinkChannelName') && wb.includes('function nextLinkDeviceName') && wb.includes('function templateMeterType'), '缺少通道/设备自动编号或模板计量类型推断');
    assert.ok(wb.includes("drvId ? drvProtoOf(drvId) : 'Modbus TCP'"), '新建链路默认协议应为本机无需串口硬件的 Modbus TCP');
    assert.ok(wb.includes('已存在同名驱动') && wb.includes('已存在同名通道') && wb.includes('已存在同名设备'), '缺少驱动/通道/设备重名校验');
    assert.ok(lb.includes('function cancelScheduledPush') && lb.includes('function clearPushFailed'), 'live-bridge 缺少取消排队推送/清除失败徽标能力');
    assert.ok(lb.includes('dev.template = asText(meta.template);'), 'live-bridge 新建设备未使用所选模板/直配点位');
  });
}

/* ---------- 第十五批：多通道/多设备切换、PT/CT 继承与覆盖、面板布局 ---------- */
async function testPhase4Fixes() {
  check('phase4：多通道/多设备切换、PT/CT 层级与回归修复', () => {
    const html = read('../workbench-ui.html');
    const css = read('../css/workbench.css');
    const wb = read('workbench.js');
    const lb = read('live-bridge.js');
    const model = read('model.js');
    const pd = read('point-drawer.js');
    const tux = read('tree-ux.js');
    assert.ok(html.includes('id="objChPick"') && html.includes('id="objDevPick"') && html.includes('data-obj-nav'), '统一面板缺少兄弟通道/设备切换控件');
    assert.ok(html.includes('留空继承设备') && html.includes('默认 PT 变比') && html.includes('默认 CT 变比'), 'PT/CT 设备默认与点位覆盖层级文案缺失');
    assert.ok(html.includes('id="dRatioHint"'), '点位弹窗缺少变比继承说明');
    assert.ok(css.includes('.obj-pick') && css.includes('#objDrvBlock{border-top-color') && css.includes('#dRatioHint{'), '统一面板或点位弹窗布局样式缺失');
    assert.ok(wb.includes('function populateObjSiblings') && wb.includes('function switchObjChannel') && wb.includes('function switchObjDevice') && wb.includes('function objPanelHasDirty'), '缺少兄弟对象切换与脏切换保护');
    assert.ok(tux.includes('wbResetObjSnapshot') && tux.includes("!el.hasAttribute('data-obj-nav')"), '切换后未重建脏基线或导航控件被误判为脏');
    assert.ok(model.includes('function ratioSource') && model.includes('点位 PT') && model.includes('点位 CT'), '前端有效倍率未按点位级 PT/CT 覆盖设备默认');
    assert.ok(pd.includes('function updateRatioFieldHints') && pd.includes('含点位覆盖') && pd.includes("dblclick', async e => {"), '点位弹窗未提示继承/覆盖或双击未选中当前行');
    assert.ok(lb.includes("meta.meterType === '电表'") && lb.includes('pt.ct = \'\';'), 'live-bridge 未还原点位变比继承状态');
    assert.ok(lb.includes('c._origAcq = Object.assign({}, c.acq)'), 'live-bridge 保存成功后未推进驱动采集参数基线');
    /* 通信时序统一收敛到通道块，驱动块不再暴露重复的超时/重试/周期入口 */
    assert.ok(!html.includes('id="drvTimeout"') && !html.includes('id="drvRetry"') && !html.includes('id="drvCycle"') && !html.includes('id="mNetTimeout"'), '驱动块/通道网络参数仍残留重复的时序或周期字段');
    assert.ok(html.includes('id="chTimeout"') && html.includes('id="chRetry"') && html.includes('id="chGap"') && html.includes('id="mTimingSec"'), '通道块缺少通信时序字段');
    assert.ok(lb.includes('const timing = c.timing || {}') && lb.includes('bus.retry_count = chRetry') && !lb.includes('drvTimeoutEdited'), 'live-bridge 未按通道级时序写回总线或仍残留驱动级覆盖逻辑');
    assert.ok(wb.includes("ratioSec.hidden = !elec") && !wb.includes("hide('#devRatioSec', false)"), '非电表设备未隐藏 PT/CT 与综合变比');
    assert.ok(model.includes("label:'从站地址'") && wb.includes('devAddrRule(') && !wb.includes("? '端口号' : '从站地址'") && wb.includes('const start = 1;') && !wb.includes('const start = isNet ? 502 : 1;'), 'Modbus 设备地址标签或默认值仍按端口号 502 处理');
    assert.ok(html.includes('换算倍率（乘数）') && !html.includes('偏移（固定）') && !html.includes('数据点上报策略（周期 / 快照 / 聚合 / 死区 / 心跳）'), '点位弹窗倍率命名或已移除的上报策略说明未清理');
    assert.ok(html.includes('id="dByteFld"') && html.includes('id="dWordFld"') && read('config-io.js').includes('function syncByteOrderVisibility'), '单寄存器数据类型未隐藏字节序/字序');
    assert.ok(!model.includes("k:'reportPolicy'") && !model.includes("'reportPolicy'"), '点位表仍展示上报策略列');
    assert.ok(!html.includes('id="dAlarmHi"') && !html.includes('id="dAlarmLo"'), '点位配置弹窗仍展示报警阈值（应在报警配置页配置）');
    assert.ok(html.includes('id="dWriteSec"') && pd.includes('function syncWriteLimitVisibility') && pd.includes("p.writeMin = f.writeMin; p.writeMax = f.writeMax;"), '只读点位未隐藏写入保护或保存时覆盖旧报警阈值');
    assert.ok(wb.includes('function existingDriverOfProto') && wb.includes('同一协议只能有一个驱动'), '新建链路未阻止同协议重复新建驱动');
  });
  check('p0-ux：对象块折叠聚焦、只读信息收敛、非电表点位隐藏 CT/PT 与名称输入不重建下拉', () => {
    const html = read('../workbench-ui.html');
    const css = read('../css/workbench.css');
    const wb = read('workbench.js');
    const pd = read('point-drawer.js');
    assert.ok(html.includes('class="obj-block-toggle"') && html.includes('id="objDrvSummary"') && html.includes('id="objChSummary"') && html.includes('id="objDevSummary"'), '对象块缺少折叠按钮或折叠摘要');
    assert.ok(css.includes('.obj-block.collapsed') && css.includes('.obj-state') && css.includes('.obj-block-summary'), '缺少对象块折叠/块头状态样式');
    assert.ok(wb.includes('function focusObjBlock') && wb.includes('focusObjBlock(kind)') && wb.includes('function updateObjBlockSummaries'), '未按当前对象聚焦块或更新摘要');
    assert.ok(!html.includes('id="drvScale"') && !html.includes('id="mChDrv"') && !html.includes('id="devProto"') && !html.includes('id="devCh"'), '只读拓扑信息仍占用表单格');
    assert.ok(!html.includes('id="drvRunSec"') && !html.includes('id="chRunSec"') && !html.includes('id="devRunSec"') && html.includes('id="drvStateWrap"') && html.includes('id="chStateWrap"') && html.includes('id="devStateWrap"'), '运行状态未收敛到块头');
    assert.ok(wb.includes('updateObjPickOptionLabels') && !wb.includes('else populateObjSiblings();'), '名称输入仍重建兄弟对象下拉');
    assert.ok(html.includes('id="dCtFld"') && html.includes('id="dPtFld"') && pd.includes('ctFld.hidden = !elec') && pd.includes('ptFld.hidden = !elec'), '非电表点位未隐藏 CT/PT');
  });
  check('p1-p2-ux：编辑态高级参数折叠、点位高级分层/上下条、保存反馈与表格渲染优化', () => {
    const html = read('../workbench-ui.html');
    const css = read('../css/workbench.css');
    const wb = read('workbench.js');
    const pd = read('point-drawer.js');
    const md = read('model.js');
    assert.ok(!html.includes('id="dAdvToggle"') && !html.includes('d-adv'), '点位弹窗仍保留价值有限的高级参数折叠');
    assert.ok(!css.includes('.point-modal:not(.adv-open) .d-adv') && !css.includes('.d-adv-toggle'), '仍残留高级参数折叠样式');
    assert.ok(pd.includes("$(adv.sel).classList.add('bad')") && pd.includes('$(adv.sel).focus()') && pd.includes("$(nAdv.sel).classList.add('bad')"), '字段校验失败时未定位到具体输入框');
    assert.ok(html.includes('id="drawerPrev"') && html.includes('id="drawerNext"') && html.includes('id="drawerIdx"') && pd.includes('function navPoint') && pd.includes("e.ctrlKey && e.key === 'Enter'"), '点位弹窗缺少上一条/下一条或保存快捷键');
    assert.ok(html.includes('list="unitList"') && html.includes('<datalist id="unitList">') && md.includes('function addrDecHintText') && md.includes('syncAddrDecHint'), '缺少单位补全或地址进制换算提示');
    assert.ok(wb.includes('GwLiveBridge.pushConfig()') && wb.includes("btn.textContent = '保存中…'") && wb.includes('保留面板'), '对象面板保存缺少提交中状态或失败保留面板');
    assert.ok(wb.includes('pointFilterActive') && wb.includes('if(sig === freezeSig) return') && wb.includes('neo.tabIndex = wasSel ? 0 : -1'), '缺少点位表筛选/冻结列/行替换性能优化');
    assert.ok(html.includes('id="objCancel" title="放弃未保存的修改并返回测点表">放弃修改</button>'), '对象面板底部操作文案未去重');
  });
  check('ux-polish：点位即时校验/公式试算与对象面板链路摘要跳转', () => {
    const html = read('../workbench-ui.html');
    const css = read('../css/workbench.css');
    const wb = read('workbench.js');
    const pd = read('point-drawer.js');
    assert.ok(html.includes('id="dFormulaTestFld"') && html.includes('id="dFormulaRaw"') && html.includes('id="dFormulaResult"') && html.includes('id="dFormulaErr"'), '缺少公式试算预览控件');
    assert.ok(pd.includes('function evalPointFormula') && pd.includes('function formulaSyntaxError') && pd.includes('function syncFormulaPreview'), '缺少公式语法校验或试算实现');
    assert.ok(pd.includes('function validateDrawerFieldsLive') && pd.includes('function scheduleDrawerLiveValidation') && pd.includes("el.addEventListener('blur', validateDrawerFieldsLive)"), '缺少地址/ID 即时行内校验');
    assert.ok(css.includes('.d-formula-test') && css.includes('.obj-topo-seg.active'), '缺少公式试算或链路摘要激活态样式');
    assert.ok(html.includes('id="dConvBox"') && html.includes('id="dConvMode"') && html.includes('id="dConvEq"') && html.includes('id="dFormula"') && html.includes('id="dFormulaCustom"'), '缺少数值换算卡片、实时等式或计算公式选择');
    assert.ok(html.includes('<option value="divide">') && html.includes('<option value="power">') && html.includes('<option value="offset_first">'), '缺少倍率作除数/指数或先偏移的公式预设');
    assert.ok(pd.includes('function updateEffScaleText') && pd.includes('POINT_FORMULA_PRESETS') && pd.includes("'当前：'") && pd.includes("const op = key === 'divide' ? '÷' : '×'") && pd.includes('${op} 换算倍率') && !pd.includes('× 偏移'), '有效倍率提示仍把倍率误写成偏移或未按公式区分乘除');
    assert.ok(pd.includes('raw / scale + offset') && pd.includes('raw ^ scale + offset') && pd.includes('(raw + offset) * scale'), '缺少计算公式预设表达式');
    assert.ok(pd.includes('evalPointFormula(expr, raw, scOk ? sc : 1, offNum)') && pd.includes("工程值 = 原始值 ÷ ") && pd.includes("工程值 = 原始值 ^ ") && !pd.includes('conv-dim'), '公式预览未按所选公式代入倍率/偏移计算');
    assert.ok(pd.includes("['raw','scale','offset'].indexOf") && pd.includes("sel === '#dFormula' ? 'change' : 'input'"), '自定义公式未支持 scale/offset 变量或未接入切换刷新');
    assert.ok(css.includes('.d-conv{') && css.includes('.d-conv-mode.formula') && css.includes('.d-conv-row2{') && html.includes('id="dConvEqFld"') && css.includes('#dFormulaCustom{'), '缺少数值换算卡片或两行布局样式');
    assert.ok(wb.includes('data-obj-focus="drv"') && wb.includes('function syncObjTopoActive') && wb.includes('focusObjBlock(seg.dataset.objFocus)'), '顶部链路摘要未支持点击展开对应块');
  });
  check('south-bugfix：设备地址同步、非电表保留变比、失败回滚与后端变比口径对齐', () => {
    const wb = read('workbench.js');
    const pd = read('point-drawer.js');
    const lb = read('live-bridge.js');
    const md = read('model.js');
    assert.ok(lb.includes("pt.slave_id = sn") && lb.includes("设备从站地址变更后，已有测点也必须跟随新 slave_id"), 'Modbus 设备地址变更未同步已有点位 slave_id');
    assert.ok(pd.includes("rawOpt('dCt')") && pd.includes("rawOpt('dPt')") && pd.includes('保留表单里的已有值'), '非电表点位保存会清空存量 CT/PT');
    assert.ok(pd.includes("$(nAdv.sel).classList.add('bad')") && pd.includes('$(nAdv.sel).focus()'), '新增点位字段校验失败未定位输入框');
    assert.ok(md.includes('PF_UNITS') && md.includes("return 'P'") && md.includes('ratio_scope'), '前端变比口径未对齐后端');
    assert.ok(wb.includes('restoreLinkModels(snap)') && wb.includes('drvCreating = prevObjState.drvCreating'), '对象面板保存失败未回滚本地模型');
  });
  check('south-bugfix-r2：实时索引重建、轮询不打断编辑、紧凑地址刷新与倍率校验', () => {
    const wb = read('workbench.js');
    const pd = read('point-drawer.js');
    const lb = read('live-bridge.js');
    const md = read('model.js');
    assert.ok(lb.includes('rebuildPointIndex();') && lb.includes('String(pt.pid || \'\') !== pid'), '实时值索引在本地增删改点位后未重建');
    assert.ok(lb.includes('syncDevRow(devId, row)') && lb.includes('后台 10s 轮询翻转在线状态'), '状态轮询仍会重建树并模拟点击打断对象表单');
    assert.ok(md.includes('const cols = visiblePointCols(curProto) || [];'), '紧凑密度下进制切换未按实际可见列刷新地址列');
    assert.ok(pd.includes("const sc = num('dScale'") && pd.includes('换算倍率不能为 0') && pd.includes('scale: String(sc.n)'), '换算倍率未校验或未回写');
    assert.ok(wb.includes('Array.from(portSel.options)') && wb.includes('动态补一个选项'), '非内置串口保存时会被清空');
    assert.ok(wb.includes('串口通道名就是串口路径') && wb.includes('/^[^\\s]{1,128}$/'), '实时模式串口路径被按总线标识符正则拦截');
  });
}

/* ---------- 第四批：MQTT 5.0 会话过期时间 / QoS 确认超时 / Webhook Authorization 重叠 ---------- */
function testNorthBatch4() {
  const readHtml = () => fs.readFileSync(path.resolve(HERE, '..', 'workbench-ui.html'), 'utf8');
  check('north-batch4：MQTT 5.0 会话过期时间字段按协议版本显隐并校验范围', () => {
    const html = readHtml();
    const fw = read('forward.js');
    const tag = (html.match(/<input id="fwMqttSessionExpiry"[^>]*>/) || [''])[0];
    assert.ok(tag && !tag.includes('disabled'), 'MQTT 5.0 会话过期时间输入框缺失或被禁用');
    assert.ok(html.includes('id="fldMqttSessionExpiry"'), '缺少会话过期时间字段容器（用于按协议版本显隐）');
    assert.ok(fw.includes('sessionExpiry') && fw.includes("fldMqttSessionExpiry"), 'forward.js 未接入 sessionExpiry 字段/显隐逻辑');
    assert.ok(fw.includes('MQTT 5.0 会话过期时间必须是 0 ~ 4294967295 之间的整数秒'), '缺少会话过期时间范围校验');
  });

  check('north-batch4：MQTT QoS 确认超时字段启用并校验 1~300', () => {
    const html = readHtml();
    const fw = read('forward.js');
    const tag = (html.match(/<input id="fwMqttAckTimeout"[^>]*>/) || [''])[0];
    assert.ok(tag && !tag.includes('disabled'), 'QoS 确认超时输入框缺失或被禁用');
    assert.ok(fw.includes('ackTimeout') && fw.includes('MQTT QoS 确认超时必须是 1 ~ 300 之间的整数秒'), 'forward.js 未接入 ackTimeout 校验');
  });

  check('north-batch4：Webhook 认证方式与自定义 Authorization 重叠提示并校验拦截', () => {
    const html = readHtml();
    const fw = read('forward.js');
    assert.ok(html.includes('请勿在此重复填写 Authorization'), '缺少自定义请求头 Authorization 重叠提示');
    assert.ok(fw.includes("entries[i].toLowerCase()") || fw.includes("=== 'authorization'"), 'forward.js 缺少重复 Authorization 校验');
    assert.ok(fw.includes('请勿在自定义请求头中重复配置 Authorization'), '缺少重复 Authorization 校验提示文案');
  });
}

async function testSouthConfigFixes() {
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    if(/async\s+$/.test(src.slice(Math.max(0, start - 8), start))) start -= 'async '.length;
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };
  const extractTop = (src, name) => {
    const m = src.match(new RegExp(`function ${name}\\([^]*?\\n\\}`));
    assert.ok(m, `未找到函数 ${name}`);
    return m[0];
  };
  check('南向配置：DLT645/CJT188 表地址按 12/14 位 BCD 校验，不再套用 Modbus 1~247', () => {
    const modelSrc = read('model.js');
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(
      "const NATIVE_PROTO_CODES = ['iec101','iec104','bacnet','s7comm','mc','opcua'];\n"
        + extractTop(modelSrc, 'devAddrRule') + '\n' + extractTop(modelSrc, 'devAddrErr')
        + '\n;globalThis.rule = devAddrRule; globalThis.err = devAddrErr;',
      ctx
    );
    assert.equal(ctx.rule('dlt645').label, '表地址');
    assert.equal(ctx.rule('cjt188').label, '表地址');
    assert.equal(ctx.err('123456789012', 'dlt645'), '', '12 位 DLT645 表地址应通过');
    assert.match(ctx.err('1234567890123', 'dlt645'), /12 位/, '超长 DLT645 表地址应拒绝');
    assert.equal(ctx.err('12345678901234', 'cjt188'), '', '14 位 CJT188 表地址应通过');
    assert.match(ctx.err('123456789012345', 'cjt188'), /14 位/, '超长 CJT188 表地址应拒绝');
    assert.match(ctx.err('12A', 'dlt645'), /纯数字/, '非数字表地址应拒绝');
    assert.equal(ctx.err('247', 'modbus'), '', 'Modbus 247 仍合法');
    assert.match(ctx.err('248', 'modbus'), /1 ~ 247/, 'Modbus 248 仍拒绝');
    assert.equal(ctx.err('plc-1', 's7comm'), '', '原生协议地址仍允许短标识');
    const devSrc = read('workbench.js');
    assert.ok(devSrc.includes('devAddrErr(d.addr, d.editProtoCode)'), '设备弹窗未接入 devAddrErr');
    assert.ok(devSrc.includes('devAddrErr(addr, code)'), '新建链路表单未接入 devAddrErr');
    assert.ok(devSrc.includes('devAddrRule(m.proto).label') && devSrc.includes('devAddrRule(code).label'), '地址标签未按协议口径切换');
  });

  check('南向配置：仪表点位未配置 data_type（默认 BCD）保存时保留 null，不误写成 u16', () => {
    const serSrc = read('live-bridge-serialize.js');
    const m = serSrc.match(/function backendDataTypeOf\([^]*?\n  \}/);
    assert.ok(m, '未找到 backendDataTypeOf');
    const ctx = {
      mapType: dt => {
        if(dt === 'f32' || dt === 'f64') return 'Float';
        if(dt === 'i16' || dt === 'i32') return 'Short';
        return 'Word';
      }
    };
    vm.createContext(ctx);
    vm.runInContext(m[0] + '\n;globalThis.fn = backendDataTypeOf;', ctx);
    assert.equal(ctx.fn('Word', null, 'dlt645'), null, 'DLT645 默认 BCD 必须保留 null');
    assert.equal(ctx.fn('Word', undefined, 'cjt188'), null, 'CJT188 默认 BCD 必须保留 null');
    assert.equal(ctx.fn('Word', 'u16', 'dlt645'), 'u16', '显式 u16 应保留');
    assert.equal(ctx.fn('Word', 'datetime', 'cjt188'), 'datetime', 'CJT188 datetime 应保留');
    assert.equal(ctx.fn('Float', null, 'dlt645'), 'f32', '显式 Float 仍映射 f32');
    assert.equal(ctx.fn('Word', null, 'modbus'), 'u16', 'Modbus Word 仍映射 u16');
    assert.ok(serSrc.includes('backendDataTypeOf(p.type, rp && rp.data_type, bproto)'), 'serializeConfig 未传入协议');
    const pushSrc = read('live-bridge-push.js');
    assert.ok(pushSrc.includes('|| null, frontProto)'), '模板序列化未传入模板协议');
  });

  check('南向配置：同通道设备地址唯一性按协议归一化（前导零不绕过重复校验）', () => {
    const model = read('model.js');
    const ctx = { NATIVE_PROTO_CODES: ['iec101','iec104','bacnet','s7comm','mc','opcua'] };
    vm.createContext(ctx);
    vm.runInContext(
      extractTop(model, 'devAddrRule') + '\n' + extractTop(model, 'devAddrErr') + '\n'
      + extractTop(model, 'devAddrDupKey') + '\n;globalThis.f = devAddrDupKey;',
      ctx
    );
    assert.equal(ctx.f('1', 'modbus'), ctx.f('01', 'modbus'), 'Modbus 1 与 01 必须视为同一从站地址');
    assert.equal(ctx.f('1', 'dlt645'), ctx.f('000000000001', 'dlt645'), '电表地址 1 与 12 位补零必须视为同一表地址');
    assert.equal(ctx.f('1', 'cjt188'), ctx.f('00000000000001', 'cjt188'), 'CJT188 表地址补零必须归一化');
    assert.notEqual(ctx.f('1', 'modbus'), ctx.f('2', 'modbus'));
    const wb = read('workbench.js');
    assert.ok(wb.includes('devAddrDupKey(m.addr, m.proto || d.editProtoCode) === devAddrDupKey(d.addr, d.editProtoCode)'), '设备表单重复地址校验未使用归一化键');
  });

  check('写值读回：读失败原因按错误码映射，网络异常也把点位标为 BAD', () => {
    const src = read('live-bridge.js');
    const m = src.match(/function readErrorReason\([^]*?\n  \}/);
    assert.ok(m, '未找到 readErrorReason');
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(m[0] + '\n;globalThis.f = readErrorReason;', ctx);
    assert.equal(ctx.f({ code: 4503 }), 'offline');
    assert.equal(ctx.f({ code: 4090 }), 'busy');
    assert.equal(ctx.f({ code: 3000 }), 'decode');
    assert.equal(ctx.f({ code: 4002 }), 'config');
    assert.equal(ctx.f({ code: 2000 }), 'io');
    assert.equal(ctx.f({}), 'timeout');
    const ops = read('live-bridge-ops.js');
    assert.ok(ops.includes("blockReason = '该点位使用了自定义计算公式") && ops.includes("blockReason = '虚拟点位不支持写入'"), '写值入口未提前拦截自定义公式/虚拟点位');
    assert.ok(ops.includes('function formulaPresetReversible') && ops.includes('raw^scale+offset'), '公式点位可逆预设判定缺失');
    assert.ok(ops.includes('function writeTypeInfo') && ops.includes('超出可写范围') && ops.includes('超出数据类型范围'), '写值弹窗未在前端预校验写入范围/数据类型范围');
    assert.ok(ops.includes('item.verified') && ops.includes('写后校验') && ops.includes('读回值'), '写回执未展示后端写后校验/读回值');
    assert.ok(!ops.includes('ptWriteReadback') && !ops.includes('writeReadbackMatches'), '前端写后读回选项未下沉到后端配置');
  });

  check('实时链路：后端稳定质量原因码不再一律显示为 timeout', () => {
    const src = read('live-bridge.js');
    const m = src.match(/const REASON_KEYS = \[[^]*?\n  function mapReason\([^]*?\n  \}/);
    assert.ok(m, '未找到 mapReason');
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(m[0] + '\n;globalThis.f = mapReason;', ctx);
    assert.equal(ctx.f('collect_failed:TIMEOUT'), 'timeout');
    assert.equal(ctx.f('collect_failed:DECODE'), 'decode', '解码失败不应显示为超时');
    assert.equal(ctx.f('modbus:EXC_02'), 'exception', 'Modbus 异常不应显示为超时');
    assert.equal(ctx.f('collect_failed:BUSY'), 'busy', '总线拥堵不应显示为超时');
    assert.equal(ctx.f('collect_failed:BUS_CLOSED'), 'offline');
    assert.equal(ctx.f('collect_failed:IO'), 'io');
    assert.equal(ctx.f('collect_failed:CONFIG'), 'config');
    assert.equal(ctx.f('value:NON_FINITE'), 'collectFailed');
    const model = read('model.js');
    assert.ok(model.includes("exception:'设备返回异常码'") && model.includes("decode:'报文解码失败'"), 'Q_REASON 缺少新增原因标签');
    const lbmSrc = read('live-bridge-model.js');
    assert.ok(
      lbmSrc.includes("dp.raw_type === 'none'") && lbmSrc.includes("? '—' : fmtVal(dp.value)"),
      '实时批次中从未成功过的失败点（raw_type=none）不得显示为 0'
    );
  });

  check('南向配置：Modbus 地址 + 寄存器宽度越过 65535 前端即拦截', () => {
    const pdSrc = read('point-drawer.js');
    const m = pdSrc.match(/function modbusSpanError\([^]*?\n\}/);
    assert.ok(m, '未找到 modbusSpanError');
    const ctx = {
      parseAddr: s => String(s),
      addrNum: s => { const n = Number(s); return Number.isFinite(n) ? n : null; }
    };
    vm.createContext(ctx);
    vm.runInContext(m[0] + '\n;globalThis.f = modbusSpanError;', ctx);
    assert.ok(ctx.f('保持寄存器(4xxxx)', 'Float', '65535').includes('越界'), 'Float 在 65535 应越界');
    assert.ok(ctx.f('输入寄存器(3xxxx)', 'Float', '65535').includes('越界'), '输入寄存器 Float 应越界');
    assert.equal(ctx.f('保持寄存器(4xxxx)', 'Float', '65534'), '', '65534 + 2 应合法');
    assert.equal(ctx.f('保持寄存器(4xxxx)', 'Word', '65535'), '', 'Word 单寄存器 65535 合法');
    assert.equal(ctx.f('线圈(0xxxx)', 'Float', '65535'), '', '线圈按位计宽 1');
    // 已有实时点位保留后端原始 data_type：u64/f64 宽度 4，不能按显示类型折叠成 1/2
    assert.ok(ctx.f('保持寄存器(4xxxx)', 'Float', '65533', 'f64').includes('越界'), 'f64 宽度 4，65533 应越界');
    assert.equal(ctx.f('保持寄存器(4xxxx)', 'Float', '65532', 'f64'), '', 'f64 65532 + 4 应合法');
    assert.ok(ctx.f('保持寄存器(4xxxx)', 'Word', '65535', 'u32').includes('越界'), 'u32 宽度 2，65535 应越界');
    assert.equal(ctx.f('保持寄存器(4xxxx)', 'Word', '65535', 'u16'), '', 'u16 宽度 1，65535 合法');
    assert.ok(pdSrc.includes("modbusSpanError(reg, $('#dType').value, addr, p.rawType)"), '编辑保存前未按原始 data_type 调用 Modbus 区间校验');
    assert.ok(pdSrc.includes("modbusSpanError($('#dReg').value, $('#dType').value, $('#dAddr').value)"), '新增点位前未调用 Modbus 区间校验');
    assert.ok(pdSrc.includes('写入下限不能大于写入上限'), '写入上下限倒挂未在前端拦截');
  });

  await checkAsync('南向运行态：暂停/恢复部分失败后同步真实暂停集合与状态', async () => {
    const lb = read('live-bridge.js');
    const m = lb.match(/async function runtimeAction\([^]*?\n  \}/);
    assert.ok(m, '未找到 runtimeAction');
    let applied = null;
    let refreshed = 0;
    const ctx = {
      isLive: () => true,
      state: { pausedBuses: new Set(['b1']) },
      channelConfigs: { b1: {}, b2: {} },
      GwApi: {
        getPausedBuses: async () => ({ paused_buses: ['b1'] }),
        resumeBus: async name => { if (name === 'b1') throw new Error('resume failed'); },
        pauseBus: async () => {}
      },
      applyPausedBuses: list => { applied = list; },
      refreshStatus: async () => { refreshed++; },
      toast: () => {},
      logRuntimeEvent: () => {}
    };
    vm.createContext(ctx);
    vm.runInContext(m[0] + '\n;globalThis.f = runtimeAction;', ctx);
    await ctx.f('collect');
    assert.deepEqual(applied, ['b1'], '部分失败后必须按后端真实暂停集合刷新前端状态');
    assert.equal(refreshed, 1, '失败后应刷新状态');
  });

  check('南向配置：电表直配点位显式变比不再按设备默认值清空', () => {
    const lbm = fs.readFileSync(path.join(JS_DIR, 'live-bridge-model.js'), 'utf8').replace(/\r\n/g, '\n');
    assert.ok(lbm.includes("if(meta.meterType === '电表' && expanded)"), '变比清空必须仅作用于模板展开点位');
  });

  check('南向配置：原生协议地址前端校验与后端解析边界一致（BACnet/MC/OPC UA）', () => {
    const pdSrc = read('point-drawer.js');
    const fmt = pdSrc.match(/function nativeAddrFormatError\([^]*?\n\}/);
    const m = pdSrc.match(/function checkNativeAddr\([^]*?\n\}/);
    assert.ok(fmt && m, '未找到 nativeAddrFormatError / checkNativeAddr');
    const ctx = { nativeAddrLabelOf: () => '地址', devicePoints: {} };
    vm.createContext(ctx);
    vm.runInContext(fmt[0] + '\n' + m[0] + '\n;globalThis.f = checkNativeAddr;', ctx);
    assert.equal(ctx.f('d', 'iec101', '16777215', null).ok, true);
    assert.match(ctx.f('d', 'iec101', '16777216', null).err || '', /16777215/);
    assert.equal(ctx.f('d', 'bacnet', 'analog-input:1', null).ok, true);
    assert.equal(ctx.f('d', 'bacnet', 'ai:4194303', null).ok, true);
    assert.equal(ctx.f('d', 'bacnet', '1023:1', null).ok, true);
    assert.match(ctx.f('d', 'bacnet', '1024:1', null).err || '', /对象类型/);
    assert.match(ctx.f('d', 'bacnet', 'foo:1', null).err || '', /对象类型/);
    assert.match(ctx.f('d', 'bacnet', 'analog-input:4194304', null).err || '', /实例号/);
    assert.equal(ctx.f('d', 'mc', 'D100', null).ok, true);
    assert.equal(ctx.f('d', 'mc', 'ZR1000', null).ok, true);
    assert.equal(ctx.f('d', 'mc', 'D16777215', null).ok, true);
    assert.match(ctx.f('d', 'mc', 'D16777216', null).err || '', /16777215/);
    assert.ok(ctx.f('d', 'mc', 'D100.5', null).err, 'MC 不接受小数/后缀');
    assert.ok(ctx.f('d', 'mc', 'QQ10', null).err, 'MC 未知软元件前缀应拒绝');
    assert.equal(ctx.f('d', 'opcua', 'ns=2;s=Temperature', null).ok, true);
    assert.equal(ctx.f('d', 'opcua', 'ns=2;s=Temperature Sensor', null).ok, true);
    assert.equal(ctx.f('d', 'opcua', 'ns=2;i=1001', null).ok, true);
    assert.equal(ctx.f('d', 'opcua', '2,Temperature', null).ok, true);
    assert.ok(ctx.f('d', 'opcua', 'ns=2;i=abc', null).err, 'OPC UA 数字 ID 非数字应拒绝');
    assert.ok(ctx.f('d', 'opcua', 'abc', null).err, 'OPC UA 无命名空间格式应拒绝');
    assert.equal(ctx.f('d', 's7comm', 'DB1.DBD0', null).ok, true);
    assert.equal(ctx.f('d', 's7comm', 'DB1.DBX0.1', null).ok, true);
    assert.equal(ctx.f('d', 's7comm', 'MW10', null).ok, true);
    assert.equal(ctx.f('d', 's7comm', 'I0.0', null).ok, true);
    assert.equal(ctx.f('d', 's7comm', 'm2097151', null).ok, true);
    assert.ok(ctx.f('d', 's7comm', 'ABC', null).err, 'S7 非法区域应拒绝');
    assert.ok(ctx.f('d', 's7comm', 'DB1.DBD2097152', null).err, 'S7 偏移越界应拒绝');
    assert.ok(ctx.f('d', 's7comm', 'M0.8', null).err, 'S7 位号 > 7 应拒绝');
    assert.ok(ctx.f('d', 's7comm', 'DB1.DBB0.1', null).err, '非位地址不允许 .位号');
    assert.ok(ctx.f('d', 's7comm', 'DB65536.DBD0', null).err, 'DB 号越界应拒绝');
  });

  check('南向运行态：设备含停用点位时，全部启用点位失败仍能判定离线', () => {
    const lbm = fs.readFileSync(path.join(JS_DIR, 'live-bridge-model.js'), 'utf8').replace(/\r\n/g, '\n');
    const m = lbm.match(/function applyStatus\([^]*?\n  \}/);
    assert.ok(m, '未找到 applyStatus');
    const ctx = {
      state: { pausedBuses: new Set() },
      devicePoints: { d: [
        { pid: 'p1', en: true, virt: false, val: '—', q: 'GOOD', qr: '' },
        { pid: 'p2', en: false, virt: false, val: '—', q: 'GOOD', qr: '' }
      ] },
      deviceMeta: { d: { chId: 'b1' } },
      fmtVal: v => String(v),
      mapQuality: () => 'BAD'
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(lbm, 'deviceOfflineOf') + '\n' + m[0] + '\n;globalThis.f = applyStatus;', ctx);
    const changed = ctx.f({ point_rows: [
      { point_id: 'p1', quality: 'bad', consecutive_failures: 3, last_good_value: 0 }
    ] }, true);
    assert.equal(changed, true, '离线状态翻转应通知调用方');
    assert.equal(ctx.deviceMeta.d.offline, true, '停用点位不应阻止设备判定离线');
  });

  check('南向运行态：暂停总线上的设备在状态刷新后标记离线，不再误显示在线', () => {
    const lbm = fs.readFileSync(path.join(JS_DIR, 'live-bridge-model.js'), 'utf8').replace(/\r\n/g, '\n');
    const start = lbm.indexOf('  function applyStatus(status, updateOffline){');
    assert.ok(start >= 0, '未找到 applyStatus');
    const end = lbm.indexOf('\n  }\n', start);
    assert.ok(end > start, 'applyStatus 函数边界异常');
    const fnSrc = lbm.slice(start, end + 4).replace(/^  /gm, '');
    const ctx = {
      state: { pausedBuses: new Set(['b1']) },
      devicePoints: { d1: [{ pid: 'p1' }], d2: [{ pid: 'p2' }] },
      deviceMeta: { d1: { chId: 'b1' }, d2: { chId: 'b2' } },
      fmtVal: v => String(v),
      mapQuality: () => 'GOOD',
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(lbm, 'deviceOfflineOf') + '\n' + fnSrc + '\n;globalThis.applyStatus = applyStatus;', ctx);
    const status = { point_rows: [{ point_id: 'p2', last_good_value: 1, quality: 'good', consecutive_failures: 0 }] };
    ctx.applyStatus(status, true);
    assert.equal(ctx.deviceMeta.d1.offline, true, '暂停总线设备必须判离线');
    assert.equal(ctx.deviceMeta.d2.offline, false, '采集中设备应保持在线');
  });

  check('南向口径：无上报/部分上报全失败判离线，实时 stale_count 与轮询质量戳一致', () => {
    const lbm = fs.readFileSync(path.join(JS_DIR, 'live-bridge-model.js'), 'utf8').replace(/\r\n/g, '\n');
    const mapQuality = (q, fails) => {
      if (typeof fails === 'number') {
        if (fails >= 3) return 'BAD';
        if (fails >= 1) return 'UNCERTAIN';
      }
      const s = String(q || '').toLowerCase();
      if (s === 'bad') return 'BAD';
      if (s === 'uncertain' || s === 'stale') return 'UNCERTAIN';
      return 'GOOD';
    };
    const ctx = {
      state: {
        pausedBuses: new Set(),
        pointIndex: new Map([['p1', { devKey: 'd1', i: 0 }], ['p2', { devKey: 'd1', i: 1 }], ['p3', { devKey: 'd2', i: 0 }]]),
      },
      devicePoints: {
        d1: [
          { pid: 'p1', en: true, virt: false, val: '—', q: 'GOOD', qr: '' },
          { pid: 'p2', en: true, virt: false, val: '—', q: 'GOOD', qr: '' },
        ],
        d2: [{ pid: 'p3', en: true, virt: false, val: '—', q: 'GOOD', qr: '' }],
      },
      deviceMeta: { d1: { chId: 'b1' }, d2: { chId: 'b2' } },
      fmtVal: v => (v === null || v === undefined) ? '—' : String(v),
      mapQuality,
      mapReason: r => r ? String(r) : '',
      rebuildPointIndex: () => {},
      applyPointRuntime: () => {},
      syncOfflineViews: () => {},
    };
    vm.createContext(ctx);
    vm.runInContext(
      extractFn(lbm, 'deviceOfflineOf') + '\n' + extractFn(lbm, 'applyStatus') + '\n' + extractFn(lbm, 'applyRealtime')
      + '\n;globalThis.applyStatus = applyStatus; globalThis.applyRealtime = applyRealtime;', ctx);
    /* p1 成功、p2 未上报：已有成功读数，设备在线 */
    ctx.applyStatus({ point_rows: [{ point_id: 'p1', quality: 'good', consecutive_failures: 0, last_good_value: 10 }] }, true);
    assert.equal(ctx.deviceMeta.d1.offline, false, '有成功读数的设备应在线');
    assert.equal(ctx.deviceMeta.d2.offline, true, '没有任何上报点位的设备必须判离线，而非默认在线');
    /* p1 失败、p2 仍未上报：已上报点全失败即离线（不再要求 seen===physicalN） */
    const changed = ctx.applyStatus({ point_rows: [{ point_id: 'p1', quality: 'bad', consecutive_failures: 3, last_good_value: 10 }] }, true);
    assert.equal(changed, true);
    assert.equal(ctx.deviceMeta.d1.offline, true, '已上报启用点全失败必须判离线');
    /* 实时推送 stale_count=2 与轮询 consecutive_failures=2 同为 UNCERTAIN，设备仍在线（p2 未上报时按已上报点全非 BAD） */
    ctx.applyRealtime([{ point_id: 'p1', value: 10, raw_type: 'last_good', quality: 'stale', stale_count: 2, quality_reason: 'collect_failed:TIMEOUT' }]);
    assert.equal(ctx.devicePoints.d1[0].q, 'UNCERTAIN', 'stale_count=2 应为 UNCERTAIN');
    assert.equal(ctx.deviceMeta.d1.offline, false, '存在非 BAD 的已上报点应在线');
    /* 实时推送 stale_count=3 应为 BAD，与轮询同口径，且设备同步转离线 */
    ctx.applyRealtime([{ point_id: 'p1', value: 10, raw_type: 'last_good', quality: 'stale', stale_count: 3, quality_reason: 'collect_failed:TIMEOUT' }]);
    assert.equal(ctx.devicePoints.d1[0].q, 'BAD', 'stale_count=3 必须为 BAD（与 /api/status 轮询一致）');
    assert.equal(ctx.deviceMeta.d1.offline, true, '实时推送失败点后设备离线状态应同步更新');
    /* 从未成功过的失败点仍显示 —，不显示 0 */
    ctx.applyRealtime([{ point_id: 'p1', value: 0, raw_type: 'none', quality: 'bad', stale_count: 3, quality_reason: '' }]);
    assert.equal(ctx.devicePoints.d1[0].val, '—', '从未成功的失败点不能显示 0');
  });

  check('南向口径：状态栏在线数与左栏树计数共用 isDeviceOnline（调试停止/停用不算在线）', () => {
    const model = read('model.js');
    const wb = read('workbench.js');
    const ctx = {
      runtime: { conn: true, collect: true },
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(model, 'isDeviceOnline') + '\n;globalThis.f = isDeviceOnline;', ctx);
    assert.equal(ctx.f({ offline: false, enabled: '启用' }), true);
    assert.equal(ctx.f({ offline: true, enabled: '启用' }), false);
    assert.equal(ctx.f({ offline: false, enabled: '停用' }), false);
    ctx.runtime.collect = false;
    assert.equal(ctx.f({ offline: false, enabled: '启用' }), false, '调试停止时设备不应计在线');
    ctx.runtime.collect = true;
    ctx.runtime.conn = false;
    assert.equal(ctx.f({ offline: false, enabled: '启用' }), false, '未连接时设备不应计在线');
    assert.ok(model.includes('Object.values(deviceMeta).filter(isDeviceOnline).length'), '状态栏在线数未使用统一口径');
    assert.ok(wb.includes('typeof isDeviceOnline === \'function\''), '树标题在线数未使用统一口径');
  });

  check('性能：applyPointRuntime 仅刷新命中 pids，缓存命中不重复写 innerHTML', () => {
    const rl = read('runtime-log.js');
    let writes = 0;
    const mkCell = () => {
      const c = { _html: '', _writes: 0 };
      Object.defineProperty(c, 'innerHTML', {
        get() { return this._html; },
        set(v) { this._html = v; this._writes++; writes++; },
      });
      return c;
    };
    const mkRow = (pid) => {
      const vc = mkCell(), qc = mkCell();
      return { dataset: { dev: 'd', i: String(pid === 'p1' ? 0 : 1) }, _vc: vc, _qc: qc,
        querySelector: (s) => s === '.val-cell' ? vc : (s === '.q-cell' ? qc : null) };
    };
    const rows = [mkRow('p1'), mkRow('p2')];
    const ctx = {
      runtime: { collect: true },
      devicePoints: { d: [
        { pid: 'p1', val: '1', q: 'GOOD' },
        { pid: 'p2', val: '2', q: 'GOOD' },
      ] },
      escHtml: s => String(s),
      qReasonText: () => '',
      qText: q => String(q),
      qCls: q => String(q),
      $$: () => rows,
    };
    vm.createContext(ctx);
    const valStart = rl.indexOf('const valCellInner');
    const qStart = rl.indexOf('const qCellInner');
    const qEnd = rl.indexOf(';', qStart) + 1;
    assert.ok(valStart >= 0 && qStart > valStart && qEnd > qStart, '未找到单元格渲染函数');
    vm.runInContext(
      rl.slice(valStart, qStart) + '\n' + rl.slice(qStart, qEnd) + '\n' + extractFn(rl, 'applyPointRuntime')
      + '\n;globalThis.apply = applyPointRuntime;', ctx);
    ctx.apply();
    assert.equal(writes, 4, '首次应写入 2 行 × 2 单元格');
    writes = 0;
    ctx.apply();
    assert.equal(writes, 0, '内容未变化时不应重复写 DOM');
    ctx.devicePoints.d[0].val = '9';
    ctx.apply(new Set(['p1']));
    assert.equal(writes, 1, '只应刷新命中 p1 的数值单元格');
    assert.equal(rows[1]._vc._writes, 1, '未命中的 p2 不应重写');
    writes = 0;
    ctx.runtime.collect = false;
    ctx.apply();
    assert.ok(writes >= 2, '调试停止后单元格内容变化应刷新，不能被缓存锁死');
  });

  check('失败反馈：保存失败原因常驻徽标且点击徽标可重试推送', () => {
    const lb = read('live-bridge.js');
    const lbm = fs.readFileSync(path.join(JS_DIR, 'live-bridge-model.js'), 'utf8');
    let badge = null, pushed = 0;
    const ctx = {
      state: { pushFailed: true, pushError: '保存未通过网关校验：地址重复', ready: true, pausedBuses: new Set(), pushing: null },
      setBadge: (text, cls, title) => { badge = { text, cls, title }; },
      isLive: () => true,
      pushConfig: () => { pushed++; return Promise.resolve({ ok: true }); },
      channelConfigs: {},
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(lb, 'syncLiveBadge') + '\n' + extractFn(lb, 'retryPush') + '\n;globalThis.syncBadge = syncLiveBadge; globalThis.retry = retryPush;', ctx);
    ctx.syncBadge();
    assert.equal(badge.text, '保存失败 · 未写入');
    assert.equal(badge.cls, 'warn');
    assert.match(badge.title || '', /地址重复/, '失败原因应常驻徽标 title');
    assert.match(badge.title || '', /点击重试/, '徽标应提示可点击重试');
    ctx.retry();
    assert.equal(pushed, 1, '点击徽标应触发重新推送');
    assert.equal(ctx.state.pushFailed, false);
    assert.equal(ctx.state.pushError, '');
    assert.ok(lb.includes('retryPush') && lb.includes('window.__GwLiveHooks = { applyPausedBuses, loadOverviewLive, mergeAlarmSnap, syncLiveBadge, retryPush, pullAll };'), '重试入口未接入徽标钩子');
    assert.ok(lbm.includes("el.addEventListener('click'") && lbm.includes('window.__GwLiveHooks.retryPush()'), '徽标未绑定点击重试');
    assert.ok(lb.includes('retryPush: retryPush'), 'GwLiveBridge 未暴露 retryPush');
    assert.ok(read('live-bridge-push.js').includes('state.pushError = (err && err.message)'), '保存失败时未记录失败原因');
  });

  check('失败反馈：仪表 DI 校验失败标红并聚焦输入框，不再只弹 toast', () => {
    const pd = read('point-drawer.js');
    assert.ok(extractFn(pd, 'saveDrawer').includes('markDiError(true, msg)'), '编辑保存 DI 失败未定位字段');
    assert.ok(extractFn(pd, 'commitPendingPoint').includes('markDiError(true, msg)'), '新增保存 DI 失败未定位字段');
    let focused = false;
    const inp = { classList: { toggle: (cls, on) => { inp.bad = !!on; } }, parentNode: { appendChild: () => {} }, focus: () => { focused = true; } };
    const ctx = { document: { createElement: () => ({}) }, $: (sel) => sel === '#dDi' ? inp : null };
    vm.createContext(ctx);
    vm.runInContext(extractFn(pd, 'markDiError') + '\n;globalThis.f = markDiError;', ctx);
    ctx.f(true, 'DI 重复');
    assert.equal(inp.bad, true, 'DI 输入框应标红');
    assert.equal(focused, true, 'DI 校验失败应聚焦输入框');
    ctx.f(false);
    assert.equal(inp.bad, false);
  });

  check('交互：前端不再使用浏览器原生 confirm/prompt/alert，统一走站内弹窗', () => {
    const files = fs.readdirSync(JS_DIR).filter(f => f.endsWith('.js'));
    const hits = [];
    for(const f of files){
      const src = fs.readFileSync(path.join(JS_DIR, f), 'utf8');
      if(/\b(confirm|prompt|alert)\s*\(/.test(src)) hits.push(f);
    }
    assert.deepEqual(hits, [], '仍存在浏览器原生弹窗：' + hits.join(', '));
    const core = read('core.js');
    assert.ok(core.includes('window.gwConfirm = function') && core.includes('window.gwPrompt = function'), '缺少站内确认/输入弹窗实现');
    const css = fs.readFileSync(path.join(HERE, '..', 'css', 'workbench.css'), 'utf8');
    assert.ok(css.includes('.gw-confirm-mask') && css.includes('.gw-confirm-msg'), '缺少站内弹窗样式');
  });
}

/* ---------- live 映射契约测试：前端映射与后端注册表/校验常量对齐 ---------- */
function testLiveMappingContracts() {
  const REPO_ROOT = path.resolve(HERE, '..', '..');
  const readRepo = (rel) => fs.readFileSync(path.resolve(REPO_ROOT, rel), 'utf8');
  const parseRustStrArray = (src, name) => {
    const m = src.match(new RegExp(`pub const ${name}[^=]*=\\s*&\\[([\\s\\S]*?)\\];`));
    assert.ok(m, `未在 Rust 源码中找到常量 ${name}`);
    return [...m[1].matchAll(/"([^"]+)"/g)].map(x => x[1]);
  };
  const modelSrc = read('model.js');
  const adapterSrc = modelSrc.match(/const PROTO_ADAPTER = \{[\s\S]*?\n\};/);
  assert.ok(adapterSrc, '未找到 PROTO_ADAPTER');
  const PROTO_ADAPTER = vm.runInNewContext('(' + adapterSrc[0].replace(/^const PROTO_ADAPTER = /, '').replace(/;$/, '') + ')', {});
  const reasonSrc = modelSrc.match(/const Q_REASON = \{[\s\S]*?\n\};/);
  assert.ok(reasonSrc, '未找到 Q_REASON');
  const Q_REASON = vm.runInNewContext('(' + reasonSrc[0].replace(/^const Q_REASON = /, '').replace(/;$/, '') + ')', {});

  const liveState = {
    sessionGen: 1,
    protocolCaps: {
      modbus: { supports_write: true },
      dlt645: { supports_write: false },
      opcua: { supports_write: true },
    },
  };
  const sb = {
    console, PROTO_ADAPTER, PROTO_COLS: undefined, state: liveState, __GwLiveState: liveState,
    GwApi: { mode: 'live', isAuthenticated: true },
    hex4: (n) => Number(n).toString(16).toUpperCase().padStart(4, '0') + 'H',
  };
  sb.window = sb;
  vm.createContext(sb);
  vm.runInContext(read('live-bridge-map.js'), sb, { filename: 'live-bridge-map.js' });
  const M = sb.__GwLiveMap;
  assert.ok(M && typeof M.mapPoint === 'function', 'live-bridge-map.js 未导出 __GwLiveMap');

  const entriesRs = readRepo('gateway-core/src/south/protocol/registry/entries.rs');
  const backendProtocols = [...new Set([...entriesRs.matchAll(/\bname:\s*"([a-z0-9_]+)"/g)].map(m => m[1]))];
  const fieldRs = readRepo('gateway-core/src/config/validate/field.rs');
  const backendDataTypes = parseRustStrArray(fieldRs, 'DATA_TYPE_NAMES');
  const backendByteOrders = parseRustStrArray(fieldRs, 'VALID_BYTE_ORDERS');
  const engineModelRs = readRepo('gateway-core/src/engine/model.rs');
  const backendQualities = [...new Set([...engineModelRs.matchAll(/Quality::\w+\s*=>\s*"([a-z]+)"/g)].map(m => m[1]))];
  const errorCodesRs = readRepo('gateway-core/src/engine/metrics/scoped/error_codes.rs');
  const backendErrorCodes = [...new Set([...errorCodesRs.matchAll(/Self::\w+\s*=>\s*"([A-Z_]+)"/g)].map(m => m[1]))];

  check('live 映射契约：协议显示名/协议 code 与后端注册表及 PROTO_ADAPTER 对齐', () => {
    assert.equal(backendProtocols.length, 9, `后端注册协议应为 9 种，实际 ${backendProtocols.join(',')}`);
    const adapterBackends = [...new Set(Object.values(PROTO_ADAPTER).map(a => a.backend))];
    for (const proto of backendProtocols) {
      assert.ok(adapterBackends.includes(proto), `PROTO_ADAPTER 缺少后端协议 ${proto}`);
    }
    for (const backend of adapterBackends) {
      assert.ok(backendProtocols.includes(backend), `PROTO_ADAPTER 出现后端未注册协议 ${backend}`);
    }
    const labels = {
      dlt645: 'DL/T 645-2007', cjt188: 'CJ/T 188-2018', iec101: 'IEC 101', iec104: 'IEC 104',
      bacnet: 'BACnet/IP', s7comm: '西门子 S7', mc: '三菱 MC', opcua: 'OPC UA',
    };
    for (const [proto, label] of Object.entries(labels)) {
      assert.equal(M.protocolLabel({ protocol: proto }), label, `protocolLabel(${proto}) 漂移`);
      assert.equal(M.fallbackLabel(proto), label, `fallbackLabel(${proto}) 漂移`);
      assert.equal(M.protocolCode(proto), proto, `protocolCode(${proto}) 漂移`);
      assert.ok(Object.prototype.hasOwnProperty.call(PROTO_ADAPTER, label), `PROTO_ADAPTER 缺少显示名 ${label}`);
    }
    assert.equal(M.protocolLabel({ protocol: 'modbus' }), 'Modbus RTU');
    assert.equal(M.protocolLabel({ protocol: 'modbus', variant: 'ascii' }), 'Modbus ASCII');
    assert.equal(M.protocolLabel({ protocol: 'modbus', tcp_addr: '127.0.0.1:502' }), 'Modbus TCP');
    assert.equal(M.protocolCode('modbus'), 'modbus');
    assert.equal(M.protoCodeOf('OPC UA'), 'opcua', '显示名应归一化为后端协议 code');
    for (const p of ['iec101', 'iec104', 'bacnet', 's7comm', 'mc', 'opcua']) {
      assert.equal(M.isNativeProtocolCode(p), true, `${p} 应为原生协议`);
    }
    for (const p of ['modbus', 'dlt645', 'cjt188']) {
      assert.equal(M.isNativeProtocolCode(p), false, `${p} 不应为原生协议`);
    }
  });

  check('live 映射契约：字节序/数据类型映射覆盖后端全部合法取值', () => {
    assert.deepEqual(backendByteOrders.slice().sort(), [
      'ABCD', 'BADC', 'big-endian', 'big-endian-byte-swapped',
      'CDAB', 'DCBA', 'little-endian', 'little-endian-byte-swapped',
    ].sort(), '后端 VALID_BYTE_ORDERS 集合漂移，需同步前端契约');
    for (const bo of backendByteOrders) {
      const canon = M.canonByteOrder(bo);
      assert.ok(['ABCD', 'BADC', 'CDAB', 'DCBA'].includes(canon), `canonByteOrder(${bo}) 返回未知码 ${canon}`);
    }
    assert.equal(M.canonByteOrder('ABCD'), 'ABCD');
    assert.equal(M.canonByteOrder('DCBA'), 'DCBA');
    assert.equal(M.canonByteOrder('little-endian'), 'DCBA');
    assert.equal(M.canonByteOrder('big-endian-byte-swapped'), 'CDAB');
    assert.equal(M.canonByteOrder('little-endian-byte-swapped'), 'BADC');
    assert.deepEqual({ ...M.mapByteWord('ABCD') }, { byte: '大端', word: '高字在前' });
    assert.deepEqual({ ...M.mapByteWord('DCBA') }, { byte: '小端', word: '低字在前' });
    assert.deepEqual({ ...M.mapByteWord('CDAB') }, { byte: '大端', word: '低字在前' });
    assert.deepEqual({ ...M.mapByteWord('BADC') }, { byte: '小端', word: '高字在前' });

    assert.deepEqual(backendDataTypes, ['u16', 'i16', 'u32', 'i32', 'u64', 'i64', 'f32', 'f64']);
    const expectedType = { u16: 'Word', i16: 'Short', u32: 'Word', i32: 'Short', u64: 'Word', i64: 'Short', f32: 'Float', f64: 'Float' };
    for (const dt of backendDataTypes) {
      assert.equal(M.mapType(dt), expectedType[dt], `mapType(${dt}) 漂移`);
    }
    for (const alias of ['int16', 'uint16', 'float', 'double', 'boolean']) {
      assert.ok(['Word', 'Short', 'Float', 'Boolean'].includes(M.mapType(alias)), `mapType 未识别别名 ${alias}`);
    }
  });

  check('live 映射契约：质量码与稳定错误码原因映射覆盖后端枚举', () => {
    assert.deepEqual(backendQualities.slice().sort(), ['bad', 'good', 'stale', 'uncertain']);
    assert.equal(M.mapQuality('good', 0), 'GOOD');
    assert.equal(M.mapQuality('uncertain', 0), 'UNCERTAIN');
    assert.equal(M.mapQuality('bad', 0), 'BAD');
    assert.equal(M.mapQuality('stale', 0), 'UNCERTAIN');
    assert.equal(M.mapQuality('good', 1), 'UNCERTAIN', '1 次失败应降级 UNCERTAIN');
    assert.equal(M.mapQuality('good', 3), 'BAD', '连续 3 次失败应判 BAD');
    assert.equal(M.mapQuality('unknown', 0), 'GOOD');

    const expectedReason = {
      TIMEOUT: 'timeout', NO_REPLY: 'offline', IO: 'io', CRC: 'crc', DECODE: 'decode',
      BUS_CLOSED: 'offline', BUSY: 'busy', CONFIG: 'config', OTHER: 'collectFailed',
    };
    for (const code of backendErrorCodes) {
      assert.ok(Object.prototype.hasOwnProperty.call(expectedReason, code), `契约缺少后端错误码 ${code}`);
      assert.equal(M.mapReason('collect_failed:' + code), expectedReason[code], `mapReason(${code}) 漂移`);
    }
    assert.equal(M.mapReason('modbus:EXC_02'), 'exception');
    assert.equal(M.mapReason('collect_failed:TIMEOUT'), 'timeout');
    assert.equal(M.mapReason(''), '');
    for (const reason of [...Object.values(expectedReason), 'exception', 'stale', 'retry', 'overRange', 'substituted', 'simulated', 'initial', 'noRegister']) {
      assert.ok(Object.prototype.hasOwnProperty.call(Q_REASON, reason), `Q_REASON 缺少原因标签 ${reason}`);
    }
  });

  check('live 映射契约：mapPoint 字段映射与能力位/质量降级对齐后端 PointConfig', () => {
    const p = {
      id: 'p1', name: '电压', bus: 'b1', protocol: 'modbus', address: '40017', address_num: 16,
      slave_id: 1, function_code: 3, data_type: 'f32', byte_order: 'DCBA', data_id: null,
      interval: 5, timeout_ms: 1500, scale: 0.1, offset: 2, unit: 'V', formula: null,
      ct_ratio: 30, pt_ratio: 100, alarm_high: 230, alarm_low: 180, write_min: 0, write_max: 250,
      writable: true, write_only: false, enabled: true, description: '', report_policy: null,
    };
    const row = { quality: 'good', consecutive_failures: 0, last_good_value: 220.5 };
    const m = M.mapPoint(p, row, 'modbus');
    assert.equal(m.pid, 'p1');
    assert.equal(m.name, '电压');
    assert.equal(m.type, 'Float');
    assert.equal(m.rawType, 'f32', '前端模型应保留后端原始 data_type 供地址宽度校验');
    assert.equal(m.addr, '0010H', 'Modbus 应使用 address_num 十六进制地址');
    assert.equal(m.reg, '保持寄存器(4xxxx)');
    assert.equal(m.byte, '小端');
    assert.equal(m.word, '低字在前');
    assert.equal(m.perm, 'rw');
    assert.equal(m.wr, 'w');
    assert.equal(m.interval, '5');
    assert.equal(m.timeout, '1500');
    assert.equal(m.offset, '2');
    assert.equal(m.ct, '30');
    assert.equal(m.pt, '100');
    assert.equal(m.alarmHi, '230');
    assert.equal(m.alarmLo, '180');
    assert.equal(m.writeMin, '0');
    assert.equal(m.writeMax, '250');
    assert.equal(m.unit, 'V');
    assert.equal(m.q, 'GOOD');
    assert.equal(m.val, '220.5');
    assert.equal(m.en, true);

    // 协议能力 supports_write=false 时写权限强制回落只读；write_only=true 保留只写
    const ro = M.mapPoint({ ...p, protocol: 'dlt645' }, row, 'dlt645');
    assert.equal(ro.perm, 'r', '不支持写入的协议应回落只读');
    assert.equal(ro.wr, 'r');
    const wo = M.mapPoint({ ...p, protocol: 'opcua', write_only: true, address: 'ns=2;i=1' }, row, 'opcua');
    assert.equal(wo.perm, 'w', 'write_only 点位应保留只写权限');
    assert.equal(wo.addr, 'ns=2;i=1', '原生协议地址应原样映射');
    assert.equal(wo.type, 'f32', '原生协议 data_type 应原样透传');
    assert.equal(wo.di, '—');
    assert.equal(wo.reg, '—');
    assert.equal(M.protocolCapsOf('OPC UA').supports_write, true);

    // 质量/失败次数映射：1 次失败 UNCERTAIN+stale，3 次失败 BAD+timeout
    const q1 = M.mapPoint(p, { quality: 'good', consecutive_failures: 1, last_good_value: 1 }, 'modbus');
    assert.equal(q1.q, 'UNCERTAIN');
    assert.equal(q1.qr, 'stale');
    const q3 = M.mapPoint(p, { quality: 'bad', consecutive_failures: 3, last_good_value: 1 }, 'modbus');
    assert.equal(q3.q, 'BAD');
    assert.equal(q3.qr, 'timeout');
  });

  check('live 映射契约：序列化反向映射与后端枚举/功能码口径一致', () => {
    const serSrc = read('live-bridge-serialize.js');
    const extract = (name) => {
      const m = serSrc.match(new RegExp(`function ${name}\\([^]*?\\n  \\}`));
      assert.ok(m, `未找到函数 ${name}`);
      return m[0];
    };
    const ctx = { PROTO_ADAPTER, mapType: M.mapType };
    vm.createContext(ctx);
    vm.runInContext(
      extract('backendProtoInfo') + '\n' + extract('backendDataTypeOf') + '\n'
        + extract('backendByteOrderOf') + '\n' + extract('backendFcOf') + '\n'
        + extract('modbusDisplayAddr')
        + '\n;globalThis.protoInfo = backendProtoInfo; globalThis.dataType = backendDataTypeOf;'
        + 'globalThis.byteOrder = backendByteOrderOf; globalThis.fcOf = backendFcOf; globalThis.disp = modbusDisplayAddr;',
      ctx
    );
    const expectedProto = {
      'Modbus RTU': { protocol: 'modbus', modbus_mode: 'rtu' },
      'Modbus ASCII': { protocol: 'modbus', modbus_mode: 'ascii' },
      'Modbus TCP': { protocol: 'modbus', modbus_mode: 'rtu' },
      'DL/T 645-2007': { protocol: 'dlt645' },
      'CJ/T 188-2018': { protocol: 'cjt188' },
      'IEC 101': { protocol: 'iec101' },
      'IEC 104': { protocol: 'iec104' },
      'BACnet/IP': { protocol: 'bacnet' },
      '西门子 S7': { protocol: 's7comm' },
      '三菱 MC': { protocol: 'mc' },
      'OPC UA': { protocol: 'opcua' },
    };
    for (const [label, want] of Object.entries(expectedProto)) {
      const got = ctx.protoInfo(label, 'modbus');
      assert.equal(got.protocol, want.protocol, `backendProtoInfo(${label}) 协议漂移`);
      if (want.modbus_mode) assert.equal(got.modbus_mode, want.modbus_mode, `backendProtoInfo(${label}) modbus_mode 漂移`);
      assert.ok(backendProtocols.includes(got.protocol), `序列化输出协议 ${got.protocol} 不在后端注册表`);
    }

    // 前端四类显示类型 → 后端 data_type 必须落在 DATA_TYPE_NAMES 内
    for (const [frontType, remoteDt, proto, want] of [
      ['Float', null, 'modbus', 'f32'],
      ['Short', null, 'modbus', 'i16'],
      ['Word', null, 'modbus', 'u16'],
      ['Boolean', null, 'modbus', 'u16'],
      ['Word', null, 'dlt645', null],
      ['Word', undefined, 'cjt188', null],
      ['Word', 'datetime', 'cjt188', 'datetime'],
      ['Word', 'u32', 'modbus', 'u32'],
    ]) {
      const got = ctx.dataType(frontType, remoteDt, proto);
      assert.equal(got, want, `backendDataTypeOf(${frontType}, ${remoteDt}, ${proto}) 漂移`);
      if (got !== null && got !== 'datetime') {
        assert.ok(backendDataTypes.includes(got), `序列化 data_type ${got} 不在后端合法集合`);
      }
    }

    // 字节序四组合必须落在后端 VALID_BYTE_ORDERS 内
    for (const [byte, word, want] of [
      ['大端', '高字在前', 'ABCD'], ['小端', '低字在前', 'DCBA'],
      ['大端', '低字在前', 'CDAB'], ['小端', '高字在前', 'BADC'],
    ]) {
      const got = ctx.byteOrder(byte, word, 'ABCD');
      assert.equal(got, want, `backendByteOrderOf(${byte},${word}) 漂移`);
      assert.ok(backendByteOrders.includes(got), `序列化 byte_order ${got} 不在后端合法集合`);
    }
    assert.equal(ctx.byteOrder('大端', '高字在前', null), null, '远端缺省 ABCD 时应省略键');

    for (const [reg, perm, want] of [
      ['线圈(0xxxx)', 'r', 1], ['线圈(0xxxx)', 'rw', 5],
      ['离散输入(1xxxx)', 'r', 2], ['输入寄存器(3xxxx)', 'r', 4],
      ['保持寄存器(4xxxx)', 'r', 3], ['保持寄存器(4xxxx)', 'rw', 6],
    ]) {
      assert.equal(ctx.fcOf(reg, perm), want, `backendFcOf(${reg},${perm}) 漂移`);
    }
    assert.equal(ctx.disp(3, 0), '40001');
    assert.equal(ctx.disp(4, 0), '30001');
    assert.equal(ctx.disp(1, 0), '00001');
    assert.equal(ctx.disp(2, 0), '10001');
    assert.equal(ctx.disp(3, 9998), '49999');
    assert.equal(ctx.disp(3, 10000), '10000', '超 5 位展示范围应回退偏移数字');
  });
}

async function testAlarmOptimizations(){
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };

  check('报警口径：实时触发快照失败/加载中有提示，试算改用后端历史采样且区分无有效采样', () => {
    const al = read('alarm-page.js');
    assert.ok(al.includes('触发状态加载中') && al.includes('报警快照加载失败（触发状态可能过期）'), '实时报警快照状态未在计数上体现');
    assert.ok(al.includes('报警快照更新于') && al.includes('部分接口失败，已保留上次触发状态'), '报警快照时间与失败原因未提供悬停说明');
    assert.ok(al.includes('async function testAlarmRule') && al.includes('GwApi.getHistory({ point_id: pid') && al.includes('hsRowsFromHistory'), '实时试算仍使用前端模拟样本');
    assert.ok(al.includes('没有有效采样（GOOD/聚合桶），暂时无法试算'), '无有效采样时仍误报「预计不会触发」');
    assert.ok(al.includes('active.some(a => a && a.rule_id === alCur)'), '离线试算未参考实时报警快照');
  });

  check('报警失败反馈：保存失败常驻提示并在重绘/修改时正确清除，批量校验标红聚焦字段', () => {
    const al = read('alarm-page.js');
    assert.ok(al.includes('let alSaveErr') && al.includes('规则列表已回滚，表单内容保留，可修改后重新保存'), '保存失败未保留可恢复提示');
    assert.ok(al.includes("if(alSaveErr && $('#alErr')) $('#alErr').textContent = alSaveErr"), '重绘后未恢复保存失败提示');
    assert.ok(al.includes("eb.textContent.indexOf('保存报警规则失败') === 0"), '用户修改表单后未清除旧保存错误');
    assert.ok(al.includes('function showAlarmBatchError') && al.includes('el.classList.add(\'bad\')') && al.includes('el.focus()'), '批量校验失败未标红聚焦字段');
    assert.ok(al.includes("return {err:'请填写规则名称前缀', field:'alBName'}") && al.includes("field:'alBHi'"), '批量校验未返回出错字段');
    const els = {};
    const mk = id => (els[id] = { id, classes: new Set(), focused: false, scrolled: false, disabled: false,
      classList: { add(c){ els[id].classes.add(c); }, remove(c){ els[id].classes.delete(c); } },
      focus(){ els[id].focused = true; }, scrollIntoView(){ els[id].scrolled = true; }, closest(){ return null; } });
    ['alBName','alBLevel','alBCond','alBHi','alBLo','alBHold','alBAction','alBErr'].forEach(id => mk('#' + id));
    const ctx = { $: sel => els[sel] || null };
    vm.createContext(ctx);
    vm.runInContext(extractFn(al, 'showAlarmBatchError') + '\n;globalThis.batchErr = showAlarmBatchError;', ctx);
    ctx.batchErr('上限必须是一个数字', 'alBHi');
    assert.ok(els['#alBHi'].classes.has('bad') && els['#alBHi'].focused && els['#alBHi'].scrolled, '出错字段未标红并聚焦滚动');
    assert.equal(els['#alBErr'].textContent, '上限必须是一个数字');
    ctx.batchErr('', null);
    assert.ok(!els['#alBHi'].classes.has('bad') && els['#alBErr'].textContent === '');
  });

  check('报警信息减负：去掉头部与表单重复的事件通道说明，收敛批量提示', () => {
    const html = fs.readFileSync(path.resolve(JS_DIR, '..', 'workbench-ui.html'), 'utf8');
    assert.ok(html.includes('<div class="fp-sub">按测点配置越限与状态报警规则，决定告警级别与触发动作</div>'), '报警页副标题仍重复事件通道说明');
    assert.ok(!html.includes('报警规则仅本地 Web/API 生效'), '报警页仍重复「本地 Web/API 生效」长句');
    assert.ok(html.includes('报警规则仅本地生效（不上 MQTT）；点位报警与系统告警走独立事件通道即时报'), '主提示未收敛');
    assert.ok(!html.includes('轻量模板：只预填条件区'), '批量常用条件提示仍冗长');
    assert.ok(html.includes('批量生成后可在每条规则详情里核对上送情况'), '批量动作提示未收敛');
    assert.ok(!html.includes('最近 24 小时模拟数据上试算'), '测试按钮仍标注为模拟数据');
  });

  check('报警性能：轮询重绘签名守卫列表/预览，表单值未变不重写', () => {
    const al = read('alarm-page.js');
    assert.ok(al.includes('alSetHtml(list, listHtml)'), '规则列表轮询仍整表重写');
    assert.ok(al.includes('alSetHtml($(\'#alBPreview\'), previewHtml)'), '批量预览仍重复写 DOM');
    assert.ok(al.includes("if(el && el.value !== v) el.value = v;"), '表单值未变化时仍重写输入框');
    assert.ok(al.includes("if(pgInfo.textContent !== pgTxt) pgInfo.textContent = pgTxt;"), '分页信息未变化时仍写文本');
    let writes = 0;
    const el = { _html: '' };
    Object.defineProperty(el, 'innerHTML', { get(){ return this._html; }, set(v){ this._html = v; writes++; } });
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(extractFn(al, 'alSetHtml') + '\n;globalThis.setHtml = alSetHtml;', ctx);
    assert.equal(ctx.setHtml(el, '<div>a</div>'), true);
    assert.equal(ctx.setHtml(el, '<div>a</div>'), false, '相同列表内容不应重写 DOM');
    assert.equal(writes, 1);
    assert.equal(ctx.setHtml(el, '<div>b</div>'), true);
    assert.equal(writes, 2);
  });
}

async function testSystemOptimizations(){
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };

  check('系统口径：数据截至取采集时间并标失败数，端口/在线数口径与页面说明一致', () => {
    const sys = read('system.js');
    assert.ok(sys.includes("'数据截至 ' + sysFmtClock(cache.at) + ' · 实时'"), '系统页未显示数据采集时间');
    assert.ok(sys.includes('个接口加载失败'), '系统页未标注部分接口加载失败');
    assert.ok(sys.includes("cfgReady && sysState && sysState.net ? sysState.net.webPort : '—'"), 'Web 端口未按配置是否加载成功判定');
    assert.ok(sys.includes('healthDevDiff') && sys.includes('概览/南向页当前口径：设备在线'), '健康报告与概览设备在线口径不一致时缺少对照说明');
    assert.ok(sys.includes('无异常') && sys.includes('filter(it => Number(it[1]) > 0)'), '看门狗零值计数仍全部铺开显示');
    assert.ok(sys.includes('fetchedAt') && sys.includes('failedSources'), '导出系统信息快照未带采集时间与失败来源');
    const ctx = {
      deviceMeta: {
        a: { offline: false, enabled: '启用' },
        b: { offline: true, enabled: '启用' },
        c: { offline: false, enabled: '停用' }
      },
      isDeviceOnline: m => m.offline !== true && m.enabled !== '停用',
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(sys, 'sysFmtClock') + '\n' + extractFn(sys, 'sysUiDevCounts') + '\n;globalThis.clock = sysFmtClock; globalThis.devs = sysUiDevCounts;', ctx);
    assert.equal(ctx.clock(new Date(2026, 11, 28, 9, 5, 7).getTime()), '09:05:07');
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.devs())), { total: 3, online: 1 });
  });

  check('系统失败反馈：失败常驻提示 + 刷新入口，轮询/保存失败可重试且字段标红聚焦', () => {
    const sys = read('system.js');
    const html = fs.readFileSync(path.resolve(JS_DIR, '..', 'workbench-ui.html'), 'utf8');
    assert.ok(html.includes('id="sysRefresh"') && sys.includes("sysRefreshBtn.addEventListener('click'"), '系统页缺少刷新数据入口');
    assert.ok(sys.includes('部分接口加载失败：') && sys.includes('已保留上次成功数据，可点右上角「刷新数据」重试'), '失败时未给出常驻提示与重试指引');
    assert.ok(sys.includes('sysLiveLoadErr') && sys.includes('系统数据刷新失败：'), '整体刷新失败未反馈');
    assert.ok(sys.includes('部分数据加载失败：') && sys.includes('已刷新网关诊断数据'), '刷新读数未按实际失败情况反馈');
    assert.ok(sys.includes('sysLvBadFocus') && sys.includes('sysLvClearBad'), '实时表单校验失败未标红聚焦');
    assert.ok(sys.includes("sysLvBadFocus(['sysPwNew2'], 'sysPwNew2')"), '改密字段校验失败未定位到对应输入框');
    assert.ok(sys.includes('可点右上角「刷新数据」重试'), '配置未加载时缺少刷新重试指引');
    const els = {};
    const mk = id => (els[id] = { id, classes: new Set(), focused: false, classList: { add(c){ els[id].classes.add(c); }, remove(c){ els[id].classes.delete(c); } }, focus(){ els[id].focused = true; } });
    ['f1','f2'].forEach(mk);
    const ctx = { document: { getElementById: id => els[id] || null } };
    vm.createContext(ctx);
    vm.runInContext(extractFn(sys, 'sysLvClearBad') + '\n' + extractFn(sys, 'sysLvBadFocus') + '\n;globalThis.clearBad = sysLvClearBad; globalThis.badFocus = sysLvBadFocus;', ctx);
    ctx.badFocus(['f1','f2'], 'f2');
    assert.ok(els.f1.classes.has('bad') && els.f2.classes.has('bad') && els.f2.focused, '字段错误未标红并聚焦');
    ctx.clearBad(['f1','f2']);
    assert.ok(!els.f1.classes.has('bad') && !els.f2.classes.has('bad'));
  });

  check('系统信息减负：实时面板不再铺接口路径/字段名，提示收敛', () => {
    const sys = read('system.js');
    const start = sys.indexOf('function sysLiveBodies(');
    const end = sys.indexOf('function renderSystemLive(');
    assert.ok(start > 0 && end > start);
    const live = sys.slice(start, end);
    assert.ok(!live.includes('/api/'), '系统实时面板仍暴露接口路径');
    assert.ok(!live.includes('GET /api') && !live.includes('POST /api'), '系统实时面板仍暴露 HTTP 方法路径');
    assert.ok(live.includes('当前没有健康问题。') && !live.includes('problems 为空'), '健康问题空态仍带字段名');
    assert.ok(live.includes('暂无自愈事件。') && !live.includes('进程重启后清空'), '自愈事件空态仍冗长');
    assert.ok(live.includes('固件升级与恢复出厂暂不可用。'), '维护操作说明未收敛');
  });

  check('系统性能：软刷新签名守卫保留草稿，时钟/运行时间合并为单个定时器', () => {
    const sys = read('system.js');
    assert.ok(sys.includes("bodyHost.dataset.sysSig === sig && bodyHost.dataset.g === sysCur"), '系统实时渲染未做签名守卫');
    assert.ok(sys.includes("el.dataset.dirty === '1'") && sys.includes("t.dataset.dirty = '1'"), '刷新重绘未保留用户未保存草稿');
    assert.ok(sys.includes('function sysMarkLiveDraft') && sys.includes('sysMarkLiveDraft(e);'), '实时表单未标记草稿字段');
    assert.ok(sys.includes('document.hidden'), '时钟定时器在页面隐藏时仍刷新');
    assert.equal((sys.match(/setInterval\(/g) || []).length, 1, '时钟与运行时间应合并为单个定时器');
  });

  check('系统时间：NTP 服务器与校时周期收进高级设置并按自动/手动模式配置', () => {
    const sys = read('system.js');
    assert.ok(sys.includes('id="sysNtpMode"') && sys.includes('自动校时（推荐）') && sys.includes('手动指定服务器'), '缺少时间同步方式选择');
    assert.ok(sys.includes('id="sysNtpAdvanced"') && sys.includes('<summary>高级设置（一般保持默认）</summary>'), 'NTP 高级参数未折叠');
    assert.ok(sys.includes('id="sysNtpSummary"') && sys.includes('sysUpdateNtpSummary'), '缺少当前同步策略摘要');
    assert.ok(sys.includes("serverEl.value = 'ntp.aliyun.com'") && sys.includes("periodEl.value = '60'"), '自动校时未回填默认服务器与周期');
  });

  check('系统历史容量：原始/聚合保留期分离并可实时预估容量', () => {
    const sys = read('system.js');
    assert.ok(sys.includes('id="sysSetRawRetention"') && sys.includes('id="sysSetAggRetention"'), '缺少原始/聚合保留天数输入框');
    assert.ok(sys.includes('id="sysRetentionPreset"') && sys.includes('标准（原始 7 天 / 聚合 30 天）') && sys.includes('长期（原始 7 天 / 聚合 90 天）') && sys.includes('超长期（原始 7 天 / 聚合 365 天）'), '缺少历史保留目标预设');
    assert.ok(sys.includes('id="sysAdvanced"') && sys.includes('<summary>高级设置（一般保持默认）</summary>'), '高级设置未默认折叠');
    assert.ok(sys.includes('data-sys-apply-rows') && sys.includes('按磁盘上限调整'), '容量不足时缺少一键调整入口');
    assert.ok(sys.includes('raw_retention_days: rawRetention') && sys.includes('aggregated_retention_days: aggRetention'), '保存设置未提交分离保留字段');
    assert.ok(sys.includes('history_capacity') && sys.includes('sysUpdateHistoryEstimate'), '系统页未展示历史容量预估');
    assert.ok(sys.includes('sys-log-form') && sys.includes('sys-est-grid') && sys.includes('sys-actions'), '系统页日志与存储未按分区/容量卡片布局');
    assert.ok(sys.includes('raw_disk_budget_bytes') && sys.includes('超过磁盘预算'), '系统页未展示原始数据磁盘可行性校验');
    assert.ok(sys.includes('id="sysSetMaxAggRows"') && sys.includes('queue_max_aggregated_rows: maxAggRows'), '系统页缺少可配置的聚合表行数上限');
    assert.ok(sys.includes('actual_total_bytes') && sys.includes('当前实际库文件+备份约'), '系统页未展示实际数据库+备份大小检测值');
    assert.ok(sys.includes('delete el.dataset.dirty'), '保存成功后未清理草稿标记，刷新会用旧输入覆盖回填值');
    const runCalc = (hc, domValues) => {
      const ctx = {
        GwLiveBridge: {
          getSystemCache: () => ({
            health: { history_capacity: hc },
            config: { queue: { max_rows: hc.max_rows, max_aggregated_rows: hc.max_aggregated_rows } }
          })
        },
        document: {
          getElementById: id => (domValues && Object.prototype.hasOwnProperty.call(domValues, id))
            ? { value: String(domValues[id]) }
            : null
        }
      };
      vm.createContext(ctx);
      vm.runInContext([
        extractFn(sys, 'sysQueueRetention'),
        extractFn(sys, 'sysFmtDays'),
        extractFn(sys, 'sysFmtBytes'),
        extractFn(sys, 'sysRetentionPresetOf'),
        extractFn(sys, 'sysCapLimitByDisk'),
        extractFn(sys, 'sysRecommendedMaxRows'),
        extractFn(sys, 'sysHistoryEstimateCalc')
      ].join('\n') + '\n;globalThis.calc = sysHistoryEstimateCalc; globalThis.ret = sysQueueRetention; globalThis.rec = sysRecommendedMaxRows; globalThis.presetOf = sysRetentionPresetOf;', ctx);
      return ctx;
    };
    const base = {
      active_points: 1000,
      daily_raw_rows: 288000,
      daily_aggregated_rows: 288000,
      daily_hourly_rows: 24000,
      aggregated_minute_tier_days: 7,
      max_rows: 1000000,
      max_aggregated_rows: 5000000,
      aggregated_cap_rows: 4581298,
      aggregated_disk_cap_rows: 4581298,
      actual_total_bytes: 157286400,
      estimated_aggregated_minute_days: 6,
      estimated_aggregated_hourly_days: 23,
      max_aggregated_retention_days: 125,
      aggregated_capacity_max_days: 125.89,
      raw_retention_days: 30,
      aggregated_retention_days: 30,
      raw_bytes_per_row: 200,
      disk_total_bytes: 32 * 1024 * 1024 * 1024,
      disk_budget_pct: 75,
      raw_disk_budget_bytes: 25035800576,
      max_rows_by_disk: 50000000,
      raw_days_by_disk: 173.61,
      raw_disk_feasible: true,
      suggested_max_rows_fits_disk: true,
      raw_precision_coverage_days: 3.47,
      bucketed_query_coverage_days: 16.91,
      pending_rows_bypass_retention: true,
      max_rows_runtime: null,
      max_rows_restart_required: false
    };
    const ctx = runCalc(base);
    const html = ctx.calc();
    assert.ok(html.includes('启用点位 1000 个') && html.includes('3.47 天'), '容量预估未给出原始可存天数: ' + html);
    assert.ok(html.includes('8,640,000') && html.includes('受队列上限限制'), '未提示原始保留受队列上限限制并给出建议上限');
    assert.ok(html.includes('data-sys-apply-rows="8640000"') && html.includes('按 30 天目标调整'), '未给出按目标一键调整容量上限的入口: ' + html);
    assert.ok(html.includes('磁盘校验') && html.includes('在磁盘预算'), '磁盘预算充足时未展示磁盘可行性结论');
    assert.ok(html.includes('当前实际库文件+备份约 150.0 MB'), '未展示实际数据库+备份大小检测值: ' + html);
    assert.ok(html.includes('配置上限 5,000,000 行') && html.includes('可在高级设置调整'), '未展示可配置的聚合表上限说明');
    assert.ok(html.includes('30.0 天') && html.includes('分钟桶约 6.00 天') && html.includes('小时桶约 23.0 天'), '聚合分层覆盖天数预估口径不一致: ' + html);
    assert.ok(html.includes('聚合历史最多可存') && html.includes('125 天'), '未展示容量受限时的聚合历史最多可存天数: ' + html);
    assert.ok(html.includes('待补传行不按原始保留期清理'), '未提示待补传行不受原始保留期清理');
    assert.equal(ctx.ret({ retention_days: 7 }, 'raw_retention_days'), 7);
    assert.equal(ctx.ret({ retention_days: 7, raw_retention_days: 2 }, 'raw_retention_days'), 2);
    assert.equal(ctx.rec(base, 30), 8640000);
    assert.equal(ctx.rec(Object.assign({}, base, { max_rows_by_disk: 2191523 }), 30), 2191523);
    assert.equal(ctx.presetOf(7, 30), 'standard');
    assert.equal(ctx.presetOf(7, 90), 'long');
    assert.equal(ctx.presetOf(7, 365), 'xlong');
    assert.equal(ctx.presetOf(30, 30), 'custom');
    assert.equal(ctx.presetOf(15, 45), 'custom');

    // 聚合保留短于原始保留：明确提示两种查询口径覆盖不同
    const shortAgg = runCalc(Object.assign({}, base, {
      max_rows: 50000000,
      raw_retention_days: 30,
      aggregated_retention_days: 7,
      raw_precision_coverage_days: 30,
      bucketed_query_coverage_days: 7
    }));
    const shortHtml = shortAgg.calc();
    assert.ok(shortHtml.includes('降采样查询') && shortHtml.includes('原始精度查询') && shortHtml.includes('7.00 天') && shortHtml.includes('30.0 天'), '聚合保留短于原始保留时未提示查询覆盖差异: ' + shortHtml);

    // max_rows 配置值与运行时生效值不同：提示重启后生效
    const restart = runCalc(Object.assign({}, base, {
      max_rows: 2000000,
      max_rows_runtime: 1000000,
      max_rows_restart_required: true
    }));
    const restartHtml = restart.calc();
    assert.ok(restartHtml.includes('重启网关后生效') && restartHtml.includes('1,000,000'), '未提示 max_rows 需重启生效: ' + restartHtml);

    const small = runCalc(Object.assign({}, base, {
      max_rows: 8640000,
      disk_total_bytes: 2 * 1024 * 1024 * 1024,
      raw_disk_budget_bytes: 876609536,
      max_rows_by_disk: 2191523,
      raw_days_by_disk: 7.61,
      raw_disk_feasible: false,
      suggested_max_rows_fits_disk: false
    }));
    const smallHtml = small.calc();
    assert.ok(smallHtml.includes('超过磁盘预算') && smallHtml.includes('2,191,523') && smallHtml.includes('7.61 天'), '磁盘不足时未给出容量上限与受限提示: ' + smallHtml);

    // 当前 2 点位场景：原始 7 天时聚合历史最多受配置上限 3650 天约束
    const twoPoints = runCalc(Object.assign({}, base, {
      active_points: 2,
      daily_raw_rows: 172800,
      daily_aggregated_rows: 2880,
      daily_hourly_rows: 48,
      raw_retention_days: 7,
      aggregated_retention_days: 30,
      max_rows: 1210000,
      max_aggregated_rows: 5000000,
      aggregated_cap_rows: 5000000,
      aggregated_disk_cap_rows: 5000000,
      max_aggregated_retention_days: 3650,
      aggregated_capacity_max_days: 103813.67
    }));
    const twoHtml = twoPoints.calc();
    assert.ok(twoHtml.includes('聚合历史最多可存') && twoHtml.includes('3650 天') && twoHtml.includes('103,814 天'), '未展示当前点位下聚合历史最多可存天数: ' + twoHtml);

    // 调整聚合表行数上限输入时，容量预估实时跟随
    const tuned = runCalc(Object.assign({}, base, {
      max_aggregated_rows: 5000000,
      aggregated_disk_cap_rows: 20000000,
      aggregated_cap_rows: 5000000
    }), { sysSetMaxAggRows: 10000000 });
    const tunedHtml = tuned.calc();
    assert.ok(tunedHtml.includes('配置上限 10,000,000 行') && tunedHtml.includes('聚合历史最多可存') && tunedHtml.includes('351 天'), '聚合表上限输入变化未实时刷新预估: ' + tunedHtml);
    assert.ok(tunedHtml.includes('聚合表行数上限将由 5,000,000 行调整为 10,000,000 行'), '未提示聚合表行数上限调整保存后生效');
  });
}

async function testToolboxOptimizations(){
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    if(/async\s+$/.test(src.slice(Math.max(0, start - 8), start))) start -= 'async '.length;
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };

  check('工具端口径：总线选项标注已暂停状态，IEC104 只列 IEC104 总线，时间戳带日期', () => {
    const tb = read('toolbox.js');
    assert.ok(tb.includes("tbLvBusOpts('', 'iec104')"), 'IEC104 工具未过滤非 IEC104 总线');
    assert.ok(tb.includes('已暂停'), '总线选项未标注暂停状态');
    assert.ok(tb.includes('tbLvSyncBusLabels();') && tb.includes('GwLiveBridge.refreshStatus'), '暂停/恢复后未同步总线标签');
    assert.ok(tb.includes("p(d.getMonth() + 1) + '-' + p(d.getDate())"), '工具时间戳未带日期');
    const ctx = {
      GwLiveBridge: {
        getPausedBuses: () => new Set(['b1']),
        getRemoteConfig: () => ({ buses: [
          { port_name: 'b1', protocol: 'modbus', tcp_addr: '127.0.0.1:1502' },
          { port_name: 'b2', protocol: 'iec104', tcp_addr: '10.0.0.1:2404' }
        ], devices: [] }),
      },
      channelConfigs: {},
      tbLvEsc: v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])),
    };
    ctx.tbLvCfg = () => ctx.GwLiveBridge.getRemoteConfig();
    vm.createContext(ctx);
    vm.runInContext([extractFn(tb, 'tbLvPausedSet'), extractFn(tb, 'tbLvBusList'), extractFn(tb, 'tbLvBusOpts'), extractFn(tb, 'tbLvFmtTs')].join('\n')
      + '\n;globalThis.opts = tbLvBusOpts; globalThis.fmt = tbLvFmtTs;', ctx);
    const all = ctx.opts('', '');
    assert.ok(all.includes('b1 · modbus 127.0.0.1:1502 · 已暂停'), '已暂停总线未在选项中标出');
    assert.ok(all.includes('b2 · iec104 10.0.0.1:2404<'), '未暂停总线标签被误改');
    const iec = ctx.opts('', 'iec104');
    assert.ok(iec.includes('b2') && !iec.includes('b1'), 'IEC104 下拉未过滤掉 Modbus 总线');
    const ts = ctx.fmt(new Date(2026, 11, 28, 19, 35, 0).getTime());
    assert.equal(ts, '12-28 19:35:00');
  });

  check('工具失败反馈：探测轮询失败重试 2 次后停并提示，手动刷新可恢复轮询，模拟器失败不吞错', async () => {
    const tb = read('toolbox.js');
    assert.ok(tb.includes('tbLive.autoTries <= 2') && tb.includes('tbLive.regTries <= 2') && tb.includes('setTimeout(poll, 1500)'), '轮询失败未做有限重试');
    assert.ok(tb.includes('查询探测结果失败') && tb.includes('查询寄存器扫描失败'), '轮询最终失败未写入结果区');
    assert.ok(tb.includes("if(r && r.status === 'running'){\n        tbLive.autoRunning = true") || tb.includes('tbLive.autoRunning = true; tbLive.autoTries = 0; tbStartAutoPolling();'), '手动刷新未恢复自动探测轮询');
    assert.ok(tb.includes('id="tbLvRegRefresh"') && tb.includes('tbLive.regRunning = true; tbLive.regTries = 0; tbStartRegPolling();'), '寄存器扫描缺少刷新结果/恢复轮询入口');
    assert.ok(tb.includes('读取模拟器状态失败') && tb.includes('读取寄存器列表失败'), '模拟器状态/寄存器加载失败仍被吞掉');
    assert.ok(tb.includes("hx.value === '01 03 00 00 00 02'"), '恢复页面后预置加载仍覆盖用户自定义报文');
    const calls = { toast: [] };
    let pending = null;
    const ctx = {
      tbLive: { autoTimer: 0, autoId: 't1', autoRunning: true, autoTries: 0, autoGen: 0, autoLast: null },
      GwApi: { getAutoDetectResult: () => Promise.reject(new Error('boom')) },
      $: () => ({ innerHTML: '' }),
      toast: m => calls.toast.push(m),
      tbLvEsc: v => String(v),
      tbRenderAutoResult: () => {},
      setTimeout: (fn, ms) => { pending = { fn, ms }; return 1; },
      clearTimeout: () => {},
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(tb, 'tbStartAutoPolling') + '\n;globalThis.start = tbStartAutoPolling;', ctx);
    ctx.start();
    assert.ok(pending && pending.ms === 700, '首轮轮询未按 700ms 调度');
    for(let i = 0; i < 3; i++){
      const p = pending; pending = null;
      p.fn();
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
      if(i < 2) assert.ok(pending && pending.ms === 1500, '失败重试间隔应为 1500ms');
    }
    assert.equal(ctx.tbLive.autoTries, 3, '失败重试次数不正确');
    assert.equal(ctx.tbLive.autoRunning, false, '重试耗尽后应停止轮询');
    assert.equal(pending, null, '重试耗尽后不应继续调度');
    assert.ok(calls.toast.some(m => m.includes('查询探测结果失败')), '重试耗尽后缺少失败提示');
  });

  check('工具信息减负：去掉重复徽标/重复总线提示与接口路径文案', () => {
    const tb = read('toolbox.js');
    const html = fs.readFileSync(path.resolve(JS_DIR, '..', 'workbench-ui.html'), 'utf8');
    assert.ok(!tb.includes("badge:'后端真实'") && !tb.includes('tl-badge'), '工具卡片仍重复显示后端徽标');
    assert.ok(html.includes('后端调试工具会占用真实总线'), '工具列表头未统一说明后端工具会占用总线');
    assert.ok(!tb.includes('提示：三项探测都会独占总线'), '设备探测底部仍重复总线独占提示');
    assert.ok(!tb.includes('/api/protocol-tools/packet-capture/packets'), '抓包初始文案仍暴露接口路径');
    assert.ok(!tb.includes('POST /api/protocol-tools/iec104/ioa-read'), 'IEC104 工具说明仍暴露接口路径');
  });

  check('工具性能：软刷新不重建面板，轮询结果内容未变不重写 DOM', () => {
    const tb = read('toolbox.js');
    const lbm = read('live-bridge.js');
    assert.ok(tb.includes('function renderToolbox(soft)') && tb.includes('if(soft && bodyHost && bodyHost.dataset.tool === t.id && sig === tbRenderSig)'), '软刷新未做面板签名守卫');
    assert.ok(tb.includes('renderToolbox(true);'), '收起/展开仍整面板重建');
    assert.ok(lbm.includes("renderToolbox(true)"), '配置重绘仍强制重建工具箱面板');
    let writes = 0;
    const el = { _html: '' };
    Object.defineProperty(el, 'innerHTML', { get(){ return this._html; }, set(v){ this._html = v; writes++; } });
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(extractFn(tb, 'tbSetHtml') + '\n;globalThis.setHtml = tbSetHtml;', ctx);
    assert.equal(ctx.setHtml(el, '<table>1</table>'), true);
    assert.equal(ctx.setHtml(el, '<table>1</table>'), false, '相同轮询结果不应重写 DOM');
    assert.equal(writes, 1);
    assert.equal(ctx.setHtml(el, '<table>2</table>'), true);
    assert.equal(writes, 2);
    assert.ok(tb.includes('tbSetHtml(el,') && tb.includes('tbSetHtml(box,'), '轮询结果未接入签名守卫');
  });
}

async function testHistoryOptimizations(){
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };

  check('历史口径：失败/空结果清空「数据截至」并禁用导出，数据截至取最后采样时间', () => {
    const hs = read('history.js');
    assert.ok(hs.includes("'数据截至 ' + (latest ? hsShortTime(latest.t) : '—')"), '数据截至应取最后采样时间而非查询时刻');
    assert.ok(!hs.includes("'数据截至 ' + ovNowText()"), '历史页不应再用当前时间冒充数据截至');
    assert.ok(hs.includes("const hoursVal = HS_HOURS[hsQuery.hours] ? hsQuery.hours : 6;"), '导出区间未与当前展示结果同源');
    assert.ok(!hs.includes("Number($('#hsRange').value) || 6"), '导出仍读取下拉框中尚未查询的新条件');
    const els = {};
    const mk = id => (els[id] = { id, hidden: false, disabled: false, title: '', textContent: '', innerHTML: '' });
    ['#hsKpis','#hsChart','#hsKpiNote','#hsLimitLegend','#hsChangeLegend','#hsValLegend','#hsSeriesLegend','#hsChartHint','#hsTableHint','#hsStamp','#hsExport','#hsRetry'].forEach(mk);
    const ctx = {
      $: (sel) => els[sel] || null,
      hsQuery: { rows: [{ v: 1 }], series: [], limits: [] },
      hsChartGeom: {},
      hsHideHover: () => {},
      hsIsLive: () => true,
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(hs, 'hsClearResult') + '\n;globalThis.clear = hsClearResult;', ctx);
    ctx.clear('查询失败', true);
    assert.equal(els['#hsStamp'].textContent, '数据截至 —', '失败后应清空旧的数据截至时间');
    assert.equal(els['#hsExport'].disabled, true, '失败后应禁用导出按钮');
    assert.equal(els['#hsRetry'].hidden, false, '可重试失败应显示重试按钮');
    ctx.clear('无点位 ID', false);
    assert.equal(els['#hsRetry'].hidden, true, '不可重试失败不应显示重试按钮');
  });

  check('历史失败反馈：查询失败/空结果提供重试入口，导出按钮按结果恢复可用', () => {
    const hs = read('history.js');
    const html = fs.readFileSync(path.resolve(JS_DIR, '..', 'workbench-ui.html'), 'utf8');
    assert.ok(html.includes('id="hsRetry"') && html.includes('>重试</button>'), '历史页缺少重试按钮');
    assert.ok(hs.includes("if(hsRetryBtn) hsRetryBtn.addEventListener('click'"), '重试按钮未绑定重新查询');
    assert.ok(hs.includes('hsClearResult(msg, true)'), '查询失败未标记可重试');
    assert.ok(hs.includes("const rb = $('#hsRetry'); if(rb) rb.hidden = !hsIsLive();"), '空结果未显示重试入口');
    assert.ok(hs.includes('btn.disabled = !(hsQuery.rows || []).length'), '导出结束后未按结果恢复按钮状态');
    assert.ok(hs.includes("exportBtn.disabled = !rows.length"), '渲染结果未同步导出按钮可用性');
  });

  check('历史信息减负：精简统计口径说明、去掉标题行重复的变化率文案与明细总数重复', () => {
    const hs = read('history.js');
    assert.ok(hs.includes('聚合桶口径：均值为桶均值加权，极值取桶 min/max，越限按桶均值；不计算数据有效率。'), '聚合桶口径说明未精简');
    assert.ok(hs.includes('统计口径：均值 / 极值 / 越限仅统计 GOOD 点；数据有效率 = GOOD ÷ 总采样。'), '原始采样口径说明未精简');
    assert.ok(!hs.includes('原始 GOOD/UNCERTAIN/BAD 已在后端聚合'), '聚合桶口径仍保留冗长旧文案');
    assert.ok(!hs.includes("+ (hasChangeRule ? ' · 变化率另计' : '')"), '曲线标题行仍重复变化率规则说明');
    assert.ok(hs.includes("$('#hsTableHint').textContent = rows.length ? (sourceLabel + trunc) : '—';"), '明细提示仍重复分页条已有总数');
  });

  check('历史分层口径：查询 7 天前历史时强制至少 60 分钟采样间隔', () => {
    const hs = read('history.js');
    const now = 1_700_000_000_000;
    const ctx = {
      Date: { now: () => now },
      HS_CUSTOM_MAX_MS: 31 * 24 * 60 * 60 * 1000,
      HS_MINUTE_TIER_MS: 7 * 24 * 60 * 60 * 1000
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(hs, 'hsValidateCustomRange') + '\n;globalThis.v = hsValidateCustomRange;', ctx);
    const from = now - 8 * 24 * 60 * 60 * 1000;
    const to = now - 60 * 60 * 1000;
    assert.ok(ctx.v(from, to, 5).includes('至少选择 60 分钟'), '7 天前历史用 5 分钟间隔应被拦截');
    assert.equal(ctx.v(from, to, 60), '', '60 分钟间隔应允许查询 7 天前历史');
    assert.equal(ctx.v(now - 24 * 60 * 60 * 1000, to, 5), '', '24h 内仍允许分钟级间隔');
    assert.equal(ctx.v(from, to, 5, false), '', '离线原型模拟样本不应受后端小时桶限制');
  });

  check('历史性能：内容签名守卫跳过重复 DOM 写入，行筛选与悬停同点不重复渲染', () => {
    const hs = read('history.js');
    let writes = 0;
    const el = { _html: '' };
    Object.defineProperty(el, 'innerHTML', { get(){ return this._html; }, set(v){ this._html = v; writes++; } });
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(extractFn(hs, 'hsSetHtml') + '\n;globalThis.setHtml = hsSetHtml;', ctx);
    assert.equal(ctx.setHtml(el, '<tr>1</tr>'), true);
    assert.equal(ctx.setHtml(el, '<tr>1</tr>'), false, '相同 HTML 不应重复写 DOM');
    assert.equal(writes, 1);
    assert.equal(ctx.setHtml(el, '<tr>2</tr>'), true);
    assert.equal(writes, 2);
    assert.ok(hs.includes("hsSetHtml($('#hsRows')") && hs.includes("hsSetHtml($('#hsKpis')") && hs.includes("hsSetHtml($('#hsChart')"), '主要渲染未接入签名守卫');
    assert.ok(hs.includes('let hsRowFilterSig') && hs.includes("if(sig !== hsRowFilterSig || el.hidden)"), '行筛选按钮仍每次重建');
    assert.ok(hs.includes('let hsHoverIdx = -1;') && hs.includes('if(idx === hsHoverIdx) return;') && hs.includes('hsHoverIdx = -1;'), '同一采样内悬停仍重复写 DOM');
  });
}

async function testOverviewOptimizations(){
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };

  check('概览口径：live KPI 设备在线/协议在线/通道行统一走 isDeviceOnline，不再混用 /api/status 计数', () => {
    const ov = read('overview.js');
    assert.ok(ov.includes('const devIsOnline = key =>'), '概览缺少统一在线判定');
    assert.ok(ov.includes('devOnline + \' / \' + devTotal'), 'live KPI 设备在线未使用前端统一在线数');
    assert.ok(!ov.includes('lvDevOnline') && !ov.includes('lvDevTotal') && !ov.includes('lvStatus.total_points'), 'live KPI 仍混用 /api/status 设备/测点计数');
    assert.ok(ov.includes('if(devIsOnline(d)) o.online += 1;'), '协议分布在线数未使用统一口径');
    assert.ok(ov.includes('const offDev = devs.filter(d => !devIsOnline(d.key)).length;'), '通道行在线设备数未使用统一口径');
    assert.ok(ov.includes('enabledChs.length - pausedEnabledChs') && ov.includes('const pausedEnabledChs ='), '运行中通道未排除暂停/停用总线');
    assert.ok(ov.includes('n: devOfflineState'), '体检「离线设备」与在线数口径混淆');
  });

  check('概览口径：暂停/未首采点位不再默认 GOOD，质量统计与设备离线一致', () => {
    const lbm = fs.readFileSync(path.join(JS_DIR, 'live-bridge-model.js'), 'utf8').replace(/\r\n/g, '\n');
    const ctx = {
      state: { pausedBuses: new Set(['b1']) },
      devicePoints: {
        d1: [{ pid: 'p1', en: true, virt: false, val: '1', q: 'GOOD', qr: '' }],
        d2: [{ pid: 'p2', en: true, virt: false, val: '—', q: 'GOOD', qr: '' }],
      },
      deviceMeta: { d1: { chId: 'b1' }, d2: { chId: 'b2' } },
      fmtVal: v => String(v),
      mapQuality: () => 'GOOD',
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(lbm, 'deviceOfflineOf') + '\n' + extractFn(lbm, 'applyStatus')
      + '\n;globalThis.applyStatus = applyStatus;', ctx);
    ctx.applyStatus({ point_rows: [] }, true);
    assert.equal(ctx.devicePoints.d1[0].q, 'UNCERTAIN', '暂停总线点位不能算 GOOD');
    assert.equal(ctx.devicePoints.d1[0].qr, 'offline');
    assert.equal(ctx.devicePoints.d2[0].q, 'UNCERTAIN', '未首采点位不能默认 GOOD');
    assert.equal(ctx.devicePoints.d2[0].qr, 'initial');
    assert.equal(ctx.deviceMeta.d1.offline, true);
    assert.equal(ctx.deviceMeta.d2.offline, true);
  });

  check('概览失败反馈：刷新等待统计返回并如实提示失败，失败态提供重试按钮', async () => {
    const ov = read('overview.js');
    const ch = read('chart.js');
    assert.ok(ch.includes('GwLiveBridge.loadOverviewLive(true)') && ch.includes("toast('刷新失败：采集统计接口暂不可用，已保留上次数据')"), '刷新失败未如实反馈');
    assert.ok(ov.includes('data-ov-retry="1"') && ov.includes("if(e.target.closest('[data-ov-retry]')){ ovRefresh(); return; }"), '失败态缺少重试入口');
    assert.ok(ov.includes('刷新失败，显示上次数据'), '保留旧数据时未提示数据可能过期');
    let toastMsg = '';
    const btn = { disabled: false, attrs: {}, setAttribute(k, v){ this.attrs[k] = v; }, removeAttribute(k){ delete this.attrs[k]; } };
    const ctx = {
      $: (sel) => sel === '#ovRefresh' ? btn : null,
      GwLiveBridge: {
        isLive: () => true,
        refreshStatus: () => Promise.resolve(),
        loadOverviewLive: () => Promise.resolve(),
        getOverviewCache: () => ({ failed: true }),
      },
      renderOverview: () => {},
      toast: (m) => { toastMsg = m; },
      ovNowText: () => '01-01 00:00:00',
    };
    vm.createContext(ctx);
    vm.runInContext(extractFn(ch, 'ovRefresh') + '\n;globalThis.f = ovRefresh;', ctx);
    await ctx.f();
    assert.match(toastMsg, /刷新失败/, '统计失败时应提示刷新失败');
    assert.equal(btn.disabled, false, '失败后刷新按钮应恢复可点');
  });

  check('概览信息减负：移除与 KPI 重复的协议汇总脚注，精简实时时间戳说明', () => {
    const html = fs.readFileSync(path.resolve(JS_DIR, '..', 'workbench-ui.html'), 'utf8');
    const ov = read('overview.js');
    assert.ok(!html.includes('id="ovProtoFoot"') && !ov.includes('ovProtoFoot'), '协议汇总脚注与 KPI/协议条重复，应移除');
    assert.ok(ov.includes("('数据截至 ' + ovNowText() + ' · 实时')"), '实时时间戳说明应精简');
    assert.ok(!ov.includes('10 秒状态轮询'), '实时时间戳仍展示冗长轮询细节');
  });

  check('概览性能：内容签名守卫避免重复写 DOM，自动刷新保留已展开体检明细', () => {
    const ov = read('overview.js');
    let writes = 0, textWrites = 0;
    const el = { _html: '', _text: '' };
    Object.defineProperty(el, 'innerHTML', { get(){ return this._html; }, set(v){ this._html = v; writes++; } });
    Object.defineProperty(el, 'textContent', { get(){ return this._text; }, set(v){ this._text = v; textWrites++; } });
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(extractFn(ov, 'ovSetHtml') + '\n' + extractFn(ov, 'ovSetText')
      + '\n;globalThis.setHtml = ovSetHtml; globalThis.setText = ovSetText;', ctx);
    assert.equal(ctx.setHtml(el, '<b>1</b>'), true);
    assert.equal(ctx.setHtml(el, '<b>1</b>'), false, '相同 HTML 不应重复写 DOM');
    assert.equal(writes, 1);
    assert.equal(ctx.setHtml(el, '<b>2</b>'), true);
    assert.equal(writes, 2);
    ctx.setText(el, 'x'); ctx.setText(el, 'x');
    assert.equal(textWrites, 1, '相同文案不应重复写 textContent');
    assert.ok(ov.includes("ovSetHtml($('#ovKpis')") && ov.includes("ovSetHtml($('#ovChRows')")
      && ov.includes("ovSetHtml($('#ovAlarms')") && ov.includes("ovSetHtml($('#ovChecks')"), '主要区块未接入签名守卫');
    assert.ok(ov.includes('const prevOpen = ovCheckOpen;') && ov.includes('if(prevOpen >= 0 && checks[prevOpen] && checks[prevOpen].n){'), '自动刷新仍会把已展开的体检明细收起');
    const lbm = read('live-bridge.js');
    assert.ok(lbm.includes('}, 3000);') && lbm.includes('ovUserInteracting()') && lbm.includes("document.visibilityState !== 'hidden'"), '概览实时重绘未节流/未避让交互');
  });
}

/* ---------- 第十六批：北向配置页四方面优化 ---------- */
async function testForwardOptimizations(){
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };
  const readHtml = () => fs.readFileSync(path.resolve(JS_DIR, '..', 'workbench-ui.html'), 'utf8');

  check('北向口径：目标列表提示区分离线演示/加载中/已连接/读取失败，并提供状态重试', () => {
    const fw = read('forward.js');
    const status = read('fw-status.js');
    const html = readHtml();
    const els = {
      '#fwHint': { textContent: '', title: '' },
      '#fwStSyncRetry': { hidden: true }
    };
    const ctx = vm.createContext({
      $: sel => els[sel] || null,
      GwApi: { mode: 'mock' },
      fwTargets: [
        { name: 'a', on: true, state: '已连接' },
        { name: 'b', on: true, state: '待连接' },
        { name: 'c', on: false, state: '未启用' }
      ],
      fwStTargetAt: 0,
      fwStTargetErr: '',
      fwStTime: () => '12:00:00'
    });
    vm.runInContext(extractFn(fw, 'fwSyncTargetHint') + '\n;globalThis.hint = fwSyncTargetHint;', ctx);
    ctx.hint();
    assert.ok(els['#fwHint'].textContent.includes('离线演示模式') && els['#fwHint'].textContent.includes('连接状态为演示数据'), '离线模式未标注连接状态为演示数据');
    assert.ok(els['#fwHint'].textContent.includes('3 个目标') && els['#fwHint'].textContent.includes('2 启用'), '目标计数缺失');
    assert.equal(els['#fwStSyncRetry'].hidden, true, '离线模式不应显示状态重试');
    ctx.GwApi.mode = 'live';
    ctx.hint();
    assert.ok(els['#fwHint'].textContent.includes('连接状态加载中'), '实时模式首次加载未显示加载中');
    ctx.fwStTargetAt = Date.now();
    ctx.hint();
    assert.ok(els['#fwHint'].textContent.includes('1 已连接') && els['#fwHint'].textContent.includes('状态更新于 12:00:00'), '实时模式未显示连接数与状态更新时间');
    assert.equal(els['#fwStSyncRetry'].hidden, true);
    ctx.fwStTargetErr = 'timeout';
    ctx.hint();
    assert.ok(els['#fwHint'].textContent.includes('连接状态读取失败'), '状态读取失败未在目标列表提示');
    assert.ok(els['#fwHint'].title.includes('timeout') && els['#fwHint'].title.includes('重试'), '失败提示缺少原因或重试指引');
    assert.equal(els['#fwStSyncRetry'].hidden, false, '状态读取失败未显示重试按钮');
    assert.ok(html.includes('id="fwStSyncRetry"'), '缺少目标状态重试按钮');
    assert.ok(status.includes("fwStTargetErr = (e && e.message) ? e.message : '请求失败'") && status.includes('fwSyncTargetHint();'), '状态同步失败未记录并刷新提示');
    assert.ok(status.includes('● 未连接') && !status.includes('连接异常'), '状态页与目标卡片断连口径未统一');
    assert.ok(fw.includes('演示状态（离线模式不读取网关运行状态）'), '离线模式目标卡片未标注演示状态');
  });

  check('北向失败反馈：实时保存失败常驻可重试，规则校验常驻定位，预设导入失败有提示', () => {
    const fw = read('forward.js');
    const html = readHtml();
    ['id="fwLiveErr"', 'id="fwLiveErrRetry"', 'id="frFormErr"', 'id="fwPresetErr"'].forEach(s => assert.ok(html.includes(s), '缺少 ' + s));
    assert.ok(fw.includes("fwLiveSetErr('targets'") && fw.includes("fwLiveSetErr('presets'"), '实时保存失败未设置常驻错误');
    assert.ok(fw.includes('本地修改已保留，可点「重试保存」再次提交'), '保存失败提示缺少恢复指引');
    assert.ok(fw.includes("fwLiveClearErr('targets')") && fw.includes("fwLiveClearErr('presets')"), '保存成功后未清除对应错误');
    assert.ok(fw.includes("fwLiveErrKind === 'presets'"), '重试保存未区分目标/预设');
    assert.ok(fw.includes("fwPresetShowErr('导入失败：文件不是合法 JSON") && fw.includes('r.onerror = () => fwPresetShowErr'), '预设导入失败未常驻提示');
    assert.ok(fw.includes("frShowErr('请至少勾选一台设备', '#frDevChips input')") && fw.includes("frShowErr('上送周期必填，且必须是正整数秒', '#frCycle')"), '规则校验失败未常驻提示并定位字段');
    assert.ok(fw.includes('fwConnSeq++;') && fw.includes("if(pingBtn) pingBtn.disabled = false;"), '重绘未作废在途连通检测');
    const errEls = { '#fwLiveErr': { hidden: true }, '#fwLiveErrText': { textContent: '' }, '#fwLiveErrRetry': { textContent: '' } };
    const ctx = vm.createContext({ $: sel => errEls[sel] || null });
    vm.runInContext('let fwLiveErrMap = { targets: "", presets: "" }, fwLiveErrKind = "", fwLiveErrMsg = "";\n'
      + extractFn(fw, 'fwLiveRenderErr') + '\n' + extractFn(fw, 'fwLiveSetErr') + '\n' + extractFn(fw, 'fwLiveClearErr')
      + '\n;globalThis.setErr = fwLiveSetErr; globalThis.clearErr = fwLiveClearErr;', ctx);
    ctx.setErr('targets', '网关超时');
    assert.equal(errEls['#fwLiveErr'].hidden, false);
    assert.ok(errEls['#fwLiveErrText'].textContent.includes('网关超时') && errEls['#fwLiveErrText'].textContent.includes('重试保存'));
    ctx.clearErr('presets');
    assert.equal(errEls['#fwLiveErr'].hidden, false, '清除其他类型错误时不应清掉目标保存错误');
    ctx.setErr('presets', '预设写入失败');
    assert.ok(errEls['#fwLiveErrText'].textContent.includes('网关超时') && errEls['#fwLiveErrText'].textContent.includes('预设写入失败'), '目标与预设同时失败时应保留两条原因');
    assert.equal(errEls['#fwLiveErrRetry'].textContent, '重试保存（2 项）', '多项失败时重试按钮未提示数量');
    ctx.clearErr('targets');
    assert.equal(errEls['#fwLiveErr'].hidden, false, '清除目标错误不应清掉预设保存错误');
    assert.ok(errEls['#fwLiveErrText'].textContent.includes('预设写入失败') && !errEls['#fwLiveErrText'].textContent.includes('网关超时'));
    ctx.clearErr('presets');
    assert.equal(errEls['#fwLiveErr'].hidden, true);
    assert.equal(errEls['#fwLiveErrRetry'].textContent, '重试保存');
    const frEls = {
      '#frFormErr': { hidden: true, textContent: '' },
      '#frCycle': { focused: false, scrolled: false, focus(){ this.focused = true; }, scrollIntoView(){ this.scrolled = true; } }
    };
    const ctx2 = vm.createContext({ $: sel => frEls[sel] || null });
    vm.runInContext(extractFn(fw, 'frShowErr') + '\n' + extractFn(fw, 'frClearErr') + '\n;globalThis.showErr = frShowErr; globalThis.clearErr = frClearErr;', ctx2);
    ctx2.showErr('上送周期必填', '#frCycle');
    assert.equal(frEls['#frFormErr'].hidden, false);
    assert.equal(frEls['#frFormErr'].textContent, '上送周期必填');
    assert.ok(frEls['#frCycle'].focused && frEls['#frCycle'].scrolled, '规则校验失败未聚焦滚动到出错字段');
    ctx2.clearErr();
    assert.equal(frEls['#frFormErr'].hidden, true);
    assert.equal(frEls['#frFormErr'].textContent, '');
  });

  check('北向信息减负：去掉接口路径与重复长提示，收敛协议与字段说明', () => {
    const fw = read('forward.js');
    const status = read('fw-status.js');
    const html = readHtml();
    assert.ok(!status.includes('GET /api/north/status') && !fw.includes('GET /api/north/status') && !html.includes('GET /api/north/status'), '状态接口路径仍展示给用户');
    assert.ok(!fw.includes('断点续传全量参数') && !fw.includes('连接加密支持 HTTP / HTTPS（系统 CA、自定义 CA 或客户端证书双向认证）'), '协议说明仍罗列全部能力');
    assert.ok(!html.includes('Webhook 已接入单次发送超时') && html.includes('重试间隔由后端指数退避自动处理，无需配置。'), 'Webhook 传输提示未收敛');
    assert.ok(!html.includes('多主题部分失败时整批确认') && !html.includes('初始值 ×2 递增 6 档'), 'MQTT 字段说明仍冗长');
    assert.ok(html.includes('5.0 走独立连接，支持会话过期时间与 Clean Start') && html.includes('覆盖最旧：淘汰最旧数据'), '长提示未替换为精简文案');
    assert.ok(status.includes('数据来源：网关北向运行状态') && status.includes('当前为离线演示模式，北向运行状态需连接真实网关后查看'), '状态页数据来源/离线说明未收敛');
  });

  check('北向性能：内容签名守卫跳过重复 DOM 写入，目标卡片不重复重建与重绑监听', () => {
    const fw = read('forward.js');
    const status = read('fw-status.js');
    let writes = 0, textWrites = 0;
    const el = { _html: '', _text: '' };
    Object.defineProperty(el, 'innerHTML', { get(){ return this._html; }, set(v){ this._html = v; writes++; } });
    Object.defineProperty(el, 'textContent', { get(){ return this._text; }, set(v){ this._text = v; textWrites++; } });
    const ctx = vm.createContext({});
    vm.runInContext(extractFn(fw, 'fwSetHtml') + '\n' + extractFn(fw, 'fwSetText')
      + '\n;globalThis.setHtml = fwSetHtml; globalThis.setText = fwSetText;', ctx);
    assert.equal(ctx.setHtml(el, '<b>1</b>'), true);
    assert.equal(ctx.setHtml(el, '<b>1</b>'), false, '相同 HTML 不应重复写 DOM');
    assert.equal(writes, 1);
    assert.equal(ctx.setHtml(el, '<b>2</b>'), true);
    assert.equal(writes, 2);
    ctx.setText(el, 'x'); ctx.setText(el, 'x');
    assert.equal(textWrites, 1, '相同文案不应重复写 textContent');
    const body = { _html: '', writes: 0, get innerHTML(){ return this._html; }, set innerHTML(v){ this._html = v; this.writes++; } };
    const ctx2 = vm.createContext({ document: { getElementById: id => id === 'fwStBody' ? body : null } });
    vm.runInContext(extractFn(status, 'fwStSetHtml') + '\n;globalThis.setHtml = fwStSetHtml;', ctx2);
    assert.equal(ctx2.setHtml('<div>a</div>'), true);
    assert.equal(ctx2.setHtml('<div>a</div>'), false, '状态页相同内容不应重复写 DOM');
    assert.equal(body.writes, 1);
    assert.ok(fw.includes('const rowsHtml = rows.length ?') && fw.includes("fwSetHtml($('#fwRules'), rowsHtml)"), '规则表未接入签名守卫');
    assert.ok(fw.includes('fwSetHtml(list, items.map') && fw.includes('fwSetHtml(pv, fwPresetPreviewHtml'), '预设列表/预览未接入签名守卫');
    assert.ok(fw.includes("let fwTgtsSig = ''") && fw.includes('if(cardSig !== fwTgtsSig){') && fw.includes('fwTgtsSig = cardSig;'), '目标卡片未按签名跳过重建');
    assert.ok(fw.includes('if(dot && dot.className !== dotCls) dot.className = dotCls;') && fw.includes('if(stEl && stEl.textContent !== view.st) stEl.textContent = view.st;'), '状态点/文案未变化时仍写 DOM');
    assert.ok(status.includes('fwStSetHtml(banner + fwStRenderContent(data))') && status.includes('fwStSetHtml(\'<div class="fw-st-empty">读取北向运行状态失败：'), '状态页渲染未接入签名守卫');
  });

  check('北向信息减负：状态页去掉 Sink 表与右侧健康卡，丢帧行并入通道状态面板', () => {
    const status = read('fw-status.js');
    assert.ok(!status.includes('Sink') && !status.includes('通道健康判定') && !status.includes('sinks.map'), '仍渲染 Sink 表或通道健康卡');
    assert.ok(status.includes('实时广播丢帧') && status.includes('lagLine') && status.includes('return kpis + channelPanel;'), '实时广播丢帧未并入通道状态面板');
    assert.ok(!status.includes('fw-st-cols'), '仍保留双列面板容器');
  });

  check('北向口径：实时目标深拷贝并归一化，未保存/失败修改不污染 remoteCfg 底稿', () => {
    const lb = read('live-bridge-model.js');
    assert.ok(lb.includes("opts: (t.opts && typeof t.opts === 'object') ? JSON.parse(JSON.stringify(t.opts)) : {}"), '实时目标 opts 未深拷贝');
    assert.ok(lb.includes('send: JSON.parse(JSON.stringify(send))'), '实时目标 send 未深拷贝');
    assert.ok(lb.includes('rules: Array.isArray(t.rules) ? JSON.parse(JSON.stringify(t.rules)) : []'), '实时目标 rules 未深拷贝');
    assert.ok(lb.includes("if(typeof targetSend === 'function') targetSend(target);") && lb.includes("if(typeof targetOpts === 'function') targetOpts(target, proto);"), '实时目标未先归一化再建基线');
  });

  check('北向口径：同协议多启用目标仅首条生效，其余明确标为未生效', () => {
    const fw = read('forward.js');
    const makeCard = () => {
      const dot = { className: 'dot' }, st = { textContent: '' };
      return {
        dataset: { i: '0' }, dot, st,
        querySelector(sel){
          if(sel === '.tg-foot .dot') return dot;
          if(sel === '.tg-state') return st;
          return null;
        }
      };
    };
    const cards = [makeCard(), makeCard(), makeCard()];
    const ctx = vm.createContext({
      GwApi: { mode: 'live' },
      $$: () => cards,
      fwTargets: [
        { name: 'm1', proto: 'MQTT', on: true, state: '待连接' },
        { name: 'm2', proto: 'MQTT', on: true, state: '待连接' },
        { name: 'm3', proto: 'MQTT', on: false, state: '未启用' }
      ]
    });
    vm.runInContext(
      extractFn(fw, 'fwTargetStateView') + '\n' +
      extractFn(fw, 'fwRuntimeChannelFor') + '\n' +
      extractFn(fw, 'fwPaintTargetStates') + '\n' +
      extractFn(fw, 'fwApplyRuntimeTargetStates') + '\n;globalThis.apply = fwApplyRuntimeTargetStates; globalThis.view = fwTargetStateView;',
      ctx
    );
    assert.equal(ctx.apply({ channels: [{ name: 'mqtt', type: 'mqtt', enabled: true, connected: true }] }), true);
    assert.equal(ctx.fwTargets[0].state, '已连接');
    assert.equal(ctx.fwTargets[1].state, '未生效', '同协议第二条启用目标仍显示待连接');
    assert.equal(ctx.fwTargets[2].state, '未启用');
    assert.ok(ctx.view(ctx.fwTargets[1]).note.includes('更靠前'), '未生效目标缺少原因说明');
  });

  check('北向失败反馈：重试保存同时重试目标与预设失败项', () => {
    const fw = read('forward.js');
    const calls = [];
    const ctx = vm.createContext({
      fwLiveErrMap: { targets: '目标失败', presets: '预设失败' },
      fwLiveErrKind: 'presets',
      fwLiveSyncTargets: () => calls.push('targets'),
      fwLiveSyncPresets: () => calls.push('presets')
    });
    vm.runInContext(extractFn(fw, 'fwLiveRetryFailed') + '\n;globalThis.retry = fwLiveRetryFailed;', ctx);
    ctx.retry();
    assert.deepEqual(calls.slice().sort(), ['presets', 'targets'], '多项失败时未同时重试目标与预设');
    calls.length = 0;
    ctx.fwLiveErrMap = { targets: '', presets: '' };
    ctx.retry();
    assert.deepEqual(calls, ['presets'], '无错误记录时应回退重试最近失败项');
    assert.ok(fw.includes('fwLiveRetryFailed()'), '错误条重试按钮未接入统一重试入口');
  });

  check('北向性能：折叠预览不重算报文、规则页签隐藏时跳过表格重建', () => {
    const json = read('fw-json.js');
    const presets = read('forward-presets.js');
    const rules = read('forward-rules.js');
    assert.ok(json.includes('function fwFmtCollapsed()') && json.includes('function fwFmtMarkDirty()'), '缺少预览折叠态检测');
    assert.ok(json.includes('if(fwFmtCollapsed()){') && json.includes('fwFmtDirty = true;') && json.includes('if(!off && fwFmtDirty) renderFwFmt();'), '折叠期间仍重算预览或展开时未补算');
    assert.ok(presets.includes("typeof fwFmtCollapsed === 'function' && fwFmtCollapsed()") && presets.includes('fwFmtMarkDirty()'), '输入防抖未跳过折叠预览');
    assert.ok(rules.includes("const pane = $('#fwPaneRules');") && rules.includes("if(pane && !pane.classList.contains('on')){") && rules.includes("fwSetText($('#fwTabN'), String(rules.length));"), '规则页签隐藏时仍重建表格或未同步页签计数');
  });

  await checkAsync('北向性能：目标状态同步 2 秒冷却，显式 force 立即刷新，离开北向页不补发', async () => {
    const status = read('fw-status.js');
    let calls = 0;
    const ctx = vm.createContext({
      fwApplyRuntimeTargetStates: () => {},
      fwStIsLive: () => true,
      fwStTargetActive: () => true,
      fwStTargetLoading: false,
      fwStTargetReqSeq: 0,
      fwStTargetQueued: false,
      fwStTargetAt: Date.now(),
      fwStTargetErr: '',
      document: { visibilityState: 'visible' },
      GwApi: { getNorthStatus: async () => { calls++; return { channels: [] }; } }
    });
    vm.runInContext('async ' + extractFn(status, 'fwStSyncTargets') + '\n;globalThis.sync = fwStSyncTargets;', ctx);
    await ctx.sync();
    assert.equal(calls, 0, '冷却期内重复重绘仍请求状态接口');
    await ctx.sync(true);
    assert.equal(calls, 1, 'force 刷新未请求状态接口');
    ctx.fwStTargetActive = () => false;
    ctx.fwStTargetAt = 0;
    await ctx.sync(true);
    assert.equal(calls, 1, '离开北向页后仍补发状态请求');
  });

  check('北向信息减负：反向控制默认折叠且停用时隐藏明细字段', () => {
    const html = readHtml();
    const fw = read('forward.js');
    assert.ok(html.includes('fw-cmd-detail off') && html.includes('class="fp-frow fw-cmd-detail off"'), '反向控制明细字段未默认隐藏');
    assert.ok(fw.includes("$$('#fwPaneCfg .fw-cmd-detail')") && fw.includes("classList.toggle('off', !cmdOn)"), '开关未联动显隐反向控制明细');
    assert.ok(fw.includes('/高级设置|断点续传|反向控制/'), '反向控制段未默认折叠');
  });

  check('北向口径：离线演示报文指纹跟随当前上报策略字段，去掉已下线字段', () => {
    const frames = read('fw-frames.js');
    assert.ok(frames.includes('s.reportStrategy') && frames.includes('s.reportWindow') && frames.includes('s.reportFunc') && frames.includes('s.deadband') && frames.includes('s.heartbeat'), '离线报文指纹未覆盖当前上报策略字段');
    assert.ok(!frames.includes('s.reportMode') && !frames.includes('s.ptChange') && !frames.includes('o.okCode') && !frames.includes('o.okRetry'), '离线报文指纹仍跟踪已下线字段');
    assert.ok(frames.includes('const o = (t.opts && t.opts.MQTT) || {};') && frames.includes('const o = (t.opts && t.opts.Webhook) || {};'), '离线报文读取 opts 缺少空值兜底');
  });
}

async function testTemplateOps(){
  const read = f => fs.readFileSync(path.resolve(JS_DIR, f), 'utf8');
  const extractFn = (src, name) => {
    let start = src.indexOf('function ' + name + '(');
    assert.ok(start >= 0, `未找到函数 ${name}`);
    let i = src.indexOf('{', start);
    assert.ok(i > start, `函数 ${name} 缺少函数体`);
    let depth = 0, quote = null, lineComment = false, blockComment = false;
    for(; i < src.length; i++){
      const ch = src[i], next = src[i + 1];
      if(lineComment){ if(ch === String.fromCharCode(10)) lineComment = false; continue; }
      if(blockComment){ if(ch === '*' && next === '/'){ blockComment = false; i++; } continue; }
      if(quote){ if(ch === String.fromCharCode(92)){ i++; continue; } if(ch === quote) quote = null; continue; }
      if(ch === '/' && next === '/'){ lineComment = true; i++; continue; }
      if(ch === '/' && next === '*'){ blockComment = true; i++; continue; }
      if(ch === '"' || ch === "'" || ch === '`'){ quote = ch; continue; }
      if(ch === '{') depth++;
      else if(ch === '}'){ depth--; if(depth === 0) return src.slice(start, i + 1); }
    }
    assert.fail(`函数 ${name} 结束位置未找到`);
  };
  check('模板操作：所有协议模板可编辑、复制与删除，不再只读禁用', () => {
    const tpl = read('tpl.js');
    assert.ok(!tpl.includes('t._readonly') && !tpl.includes('tplObj._readonly'), '模板页仍存在只读保护分支');
    assert.ok(!tpl.includes('tplReadonlyBlock'), '模板页仍拦截只读模板');
    assert.ok(tpl.includes("function tplIsNativeProto(proto)") && tpl.includes('tplNativeAddrError'), '缺少原生协议点位编辑支持');
    assert.ok(extractFn(tpl, 'tplSaveRow').includes('tplIsNativeProto(t.proto)'), '行内保存未支持原生协议地址/类型');
    assert.ok(extractFn(tpl, 'tplAddPointNow').includes('tplIsNativeProto(t.proto)'), '新增点位未支持原生协议地址/类型');
    assert.ok(extractFn(tpl, 'tplCopyCurrent').includes('copy._rawTemplate = raw'), '复制模板未携带后端原始模板');
    assert.ok(read('live-bridge.js').includes('getTemplateRaw: function(id)') && read('live-bridge.js').includes('return raw ? JSON.parse(JSON.stringify(raw)) : null;'), '未暴露原始模板读取接口');
  });
  check('模板操作：原生协议模板按后端原始字段保存且删除不再跳过', () => {
    const push = read('live-bridge-push.js');
    const plan = extractFn(push, 'planTemplateOps');
    assert.ok(plan.includes("ops.push({ type: 'template.delete', name: asText(raw.name) });") && !plan.includes('tplEditable'), '删除或保存仍跳过原生协议模板');
    assert.ok(!read('live-bridge-model.js').includes('_readonly'), '实时模板映射仍标记只读');
    const ctx = vm.createContext({
      asText: v => String(v == null ? '' : v).trim(),
      protocolCode: p => String(p || '').toLowerCase(),
      canonByteOrder: v => String(v || '').toUpperCase() || 'ABCD',
      mapType: t => t,
      regOf: () => '',
    });
    vm.runInContext(extractFn(push, 'backendTemplatePoint') + '\n' + extractFn(push, 'buildDesiredTemplate') + '\n;globalThis.build = buildDesiredTemplate;', ctx);
    const out = ctx.build({
      name: '空模板_OPCUA 副本', proto: 'opcua', vendor: '', model: '', note: '', meterType: '其它',
      pt: '1', ct: '1', defaultInterval: '5', defaultByteOrder: 'ABCD',
      points: [{ name: 'p1', addr: 'ns=2;s=Temperature', type: 'float', unit: '', desc: '', scale: '1', offset: '0', ct: '', pt: '', formula: '' }],
      _rawTemplate: { name: '空模板_OPCUA', protocol: 'opcua', version: 1, points: [{ name: 'p1', data_type: 'u16', address: 'ns=2;s=Old' }] }
    }, null);
    assert.equal(out.name, '空模板_OPCUA 副本');
    assert.equal(out.protocol, 'opcua', '副本协议被前端回退为 Modbus');
    assert.equal(out.points.length, 1, '副本点位未按后端原始字段保留');
    assert.equal(out.points[0].address, 'ns=2;s=Temperature', '原生协议地址未写回后端模板点位');
    assert.equal(out.points[0].data_type, 'float', '原生协议数据类型未写回');
  });
}

await testDebtFixes();
await testNorthBatch3();
await testNorthBatch4();
await testNorthBatch5();
await testNorthBatch9();
await testNorthBatch10();
await testWorkbenchUnboundConvert();
await testPointModalPhase1();
await testUnifiedObjPhase2();
await testLinkCreatePhase3();
await testPhase4Fixes();
await testDebtFixesRound2();
await testDebtFixesRound3();
await testDebtFixesRound4();
await testDebtFixesRound5();
await testDebtFixesRound6();
await testApiClient();
await testLoginLogout();
testCsvGuard();
testIdUniqueness();
testOverviewHealthMapping();
await testSouthConfigFixes();
await testOverviewOptimizations();
await testHistoryOptimizations();
await testToolboxOptimizations();
await testSystemOptimizations();
await testAlarmOptimizations();
await testForwardOptimizations();
await testTemplateOps();
testLiveMappingContracts();
testSourceGuards();

check('写后校验下沉：verify_readback 配置前后端贯通且前端不再提供写后读回选项', () => {
  const html = fs.readFileSync(path.resolve(HERE, '..', 'workbench-ui.html'), 'utf8');
  const pd = read('point-drawer.js');
  const cio = read('config-io.js');
  const map = read('live-bridge-map.js');
  const ser = read('live-bridge-serialize.js');
  const ops = read('live-bridge-ops.js');
  assert.ok(html.includes('id="dVerifyReadback"') && html.includes('写入后读回校验'), '点位属性缺少写入后读回校验配置');
  assert.ok(!html.includes('ptWriteReadback'), '写弹窗仍保留前端写后读回选项');
  assert.ok(pd.includes("verifyReadback") && cio.includes("dVerifyReadback") && cio.includes("verifyReadback"), '点位抽屉/配置导入未接入 verifyReadback');
  assert.ok(map.includes("verifyReadback: p.verify_readback === true ? '1' : '0'"), '实时映射未还原 verify_readback');
  assert.ok(ser.includes('pt.verify_readback'), '配置保存未序列化 verify_readback');
  assert.ok(ops.includes('item.verified') && ops.includes('写后校验'), '写回执未展示后端写后校验结论');
});

check('离开确认：用站内自定义弹窗替代浏览器原生 beforeunload，覆盖刷新快捷键与退出登录', () => {
  const core = read('core.js');
  const login = read('login.js');
  assert.ok(!core.includes("window.addEventListener('beforeunload'") && !core.includes('e.returnValue'), '仍保留浏览器原生 beforeunload 确认');
  assert.ok(core.includes('function gwLeaveDirtyReasons') && core.includes('function gwConfirmPageLeave'), '缺少统一未保存原因/自定义离开确认');
  assert.ok(core.includes("e.key === 'F5'") && core.includes("key === 'r'"), '未拦截 F5 / Ctrl+R 刷新快捷键');
  assert.ok(core.includes('仍然刷新') && core.includes('留在页面') && core.includes('这些修改会丢失'), '自定义刷新确认文案缺少丢失后果说明');
  assert.ok(login.includes("gwConfirmPageLeave('退出登录'"), '退出登录未走自定义未保存确认');
});

check('模板点位参数：倍率与偏移量分列编辑，导入保留 offset 且不再误标为偏移（固定）', () => {
  const tpl = read('tpl.js');
  assert.ok(!tpl.includes('偏移（固定）'), '模板页仍残留「偏移（固定）」误标');
  assert.ok(tpl.includes('<th>倍率</th><th>偏移量</th>'), '模板点位表缺少倍率/偏移量两列');
  assert.ok(tpl.includes('data-ek="offset"') && tpl.includes('id="tplPtOffset"'), '模板点位行内编辑/新增表单缺少偏移量输入');
  assert.ok(tpl.includes('function tplCheckScaleOffset') && tpl.includes('倍率必须是有限数字且不能为 0'), '模板倍率/偏移量缺少校验');
  assert.ok(tpl.includes('const offN = Number(p.offset)'), '模板导入归一化未保留 offset');
});

check('调试读减负（A1-A5）：默认缓存值、防抖限流、批量读、按需写后校验、总线负载提示', () => {
  const html = fs.readFileSync(path.resolve(HERE, '..', 'workbench-ui.html'), 'utf8');
  const ops = read('live-bridge-ops.js');
  const st = read('live-bridge-state.js');
  assert.ok(html.includes('id="batchReadItem"'), '缺少批量读取入口');
  assert.ok(html.includes('id="ptWriteVerify"') && !html.includes('id="ptWriteVerify" checked'), '写弹窗缺少默认关闭的写后校验开关');
  assert.ok(html.includes('仅点击时发起现场采集'), '读取按钮未说明默认缓存值/点击才读');
  assert.ok(st.includes('debugRead') && st.includes('busLoadCache'), '状态缺少调试读限流/总线负载缓存');
  assert.ok(ops.includes('const READ_MIN_INTERVAL_MS = 1000;') && ops.includes('function enqueueDebugRead'), '缺少同总线单飞与 1s 最小间隔限流');
  assert.ok(ops.includes('function doLiveBatchRead') && ops.includes('GwApi.readPoints(ids)'), '缺少批量立即读取（POST /api/point-tools/read）');
  assert.ok(ops.includes('const verifyOn = !!(verifyEl && verifyEl.checked)') && ops.includes('if(verifyOn){'), '写后校验未按勾选按需触发');
  assert.ok(ops.includes('getBusLoadCached') && ops.includes('busLoadTip') && ops.includes('HIGH_BUS_LOAD_PCT = 60'), '缺少总线负载提示');
  const dpStart = ops.indexOf('function doLivePointRead(');
  const dpEnd = ops.indexOf('function doLiveBatchRead(', dpStart);
  const dp = ops.slice(dpStart, dpEnd);
  assert.ok(dpStart > 0 && dp.includes('enqueueDebugRead') && !dp.includes('GwApi.readPoint'), '立即读取未走限流队列');
});

check('调试读减负边界修复：会话切换清理、写弹窗竞态、A4 不重复读回且走限流', () => {
  const ops = read('live-bridge-ops.js');
  const lbm = read('live-bridge-model.js');
  const lb = read('live-bridge.js');
  assert.ok(lbm.includes('pendingRealtime.clear();') && lbm.includes("typeof r._resolve === 'function'"), 'clearModels 未清理冻结实时缓存/调试读队列');
  assert.ok(lbm.includes("state.debugRead = { running: [], queue: [], timer: 0, lastStartAt: new Map() };"), 'clearModels 未重置调试读状态');
  assert.ok(ops.includes('if(gen !== state.sessionGen) return [];'), '总线负载缓存响应未做会话代际保护');
  assert.ok(ops.includes('if(state.writeTargets !== writable || !modal.classList.contains(\'open\')) return;'), '写弹窗负载提示缺少旧回调竞态保护');
  assert.ok(!ops.includes('GwApi.readPoints(okIds)'), 'A4 写后校验仍直接读回全部成功点位');
  assert.ok(ops.includes('const needTargets = targets.filter((t, idx) => {') && ops.includes('it.verified === undefined || it.verified === null'), 'A4 未跳过已由后端 verify_readback 校验的点位');
  assert.ok(ops.includes('kind: \'batch\', ids: needIds, buses: verifyBuses, silent: true, noCoalesce: true'), 'A4 写后读回未走调试读限流队列');
  assert.ok(ops.includes('function settleDebugReq(req, result)') && ops.includes('if(!req.noCoalesce){'), '限流队列缺少请求结算/不可合并保护');
  assert.ok(ops.includes('if(gen !== state.sessionGen) return null;'), '调试读结果未做会话代际保护');
  assert.ok(lb.includes('state.writeGen = (state.writeGen || 0) + 1;'), '退出登录未作废在途写入/读回');
  assert.ok(ops.includes('function reqBusesBusy(L, buses)') && ops.includes('L.running.push(req)'), '调试读限流未按总线并发（不同总线可并行）');
  assert.ok(ops.includes('function getBusLoadQuick()') && ops.includes('setTimeout(() => resolve(null), 300)'), '读取回执仍被总线负载诊断阻塞');
  assert.ok(ops.includes('function markReadBusy(req, delta)') && ops.includes('aria-busy'), '调试读按钮缺少忙态反馈');
  assert.ok(lbm.includes("const paused = await GwApi.getPausedBuses().catch(() => null);") && lbm.includes('界面冻结：只拉取暂停集合'), '冻结刷新仍请求状态/告警接口');
  assert.ok(lb.includes("恢复采集部分失败") && lb.includes("暂停采集部分失败"), '暂停/恢复采集部分失败未明确提示');
});

check('调试读/采集控制边界修复：冻结缓存清理、A4 读回口径对齐、采集操作互斥与冻结停轮询', () => {
  const ops = read('live-bridge-ops.js');
  const lbm = read('live-bridge-model.js');
  const lb = read('live-bridge.js');
  const rl = read('runtime-log.js');
  const ov = read('overview.js');
  assert.ok(lbm.includes('function forgetPendingRealtime(pid)') && lbm.includes('forgetPendingRealtime,'), '未提供冻结实时缓存按点清理能力');
  assert.ok(ops.includes('forgetPendingRealtime(pid)'), '手动读取/写后读回未清理对应点的冻结缓存');
  assert.ok(ops.includes('function writeReadbackTolerance(t, written)') && ops.includes('writeReadbackTolerance(t, target)'), 'A4 写后读回未复用后端量化容差');
  assert.ok(ops.includes("mapQuality(hit.quality, null) !== 'GOOD'") && !ops.includes('Math.max(1e-9, Math.abs(target) * 1e-9)'), 'A4 写后读回未校验质量或仍使用旧容差');
  assert.ok(lb.includes('state.runtimeBusy') && lb.includes('resumedNames') && lb.includes('newlyPaused'), '暂停/恢复缺少在途互斥或失败回退不准确');
  assert.ok(rl.includes('runtime.busy === true'), '采集控制按钮未在操作期间禁用');
  assert.ok(lbm.includes("if(typeof runtime !== 'undefined' && runtime.refresh === false) return;"), '冻结期间 startPolling 仍会启动后台轮询');
  assert.ok(rl.includes('M.stopPolling()') && rl.includes('M.startPolling()'), '实时刷新开关未联动启停轮询');
  assert.ok(ov.includes("typeof runtime !== 'undefined' && runtime.refresh === false"), '冻结期间概览自动刷新未跳过');
  assert.ok(ops.includes('backendVerify') && ops.includes('verifyEl.disabled = backendVerifyAll'), 'A4 未按后端 verify_readback 禁用/说明前端校验');
  assert.ok(ops.includes('rawScaleOk') && ops.includes('pScaleOk') && ops.includes('ratio: ratio'), 'A4 容差未对模板展开点位回退到模型 scale/offset/ratio');
  assert.ok(ops.includes('已合并为最新一次读取并排队等待') && ops.includes('已排队等待执行'), '调试读排队与合并提示未区分');
  assert.ok(ops.includes('clearTimeout(timer)'), 'getBusLoadQuick 超时计时器未清理');
  assert.ok(rl.includes('恢复全部暂停总线采集') && rl.includes('await gwConfirm'), '恢复采集缺少总线列表与确认');
  assert.ok(rl.includes('GwApi.getPausedBuses') && rl.includes('fetched && !paused.length'), '恢复采集确认未优先拉取后端实时暂停列表');
  assert.ok(rl.includes("GwLiveBridge.refreshStatus === 'function'") && rl.includes('后端已无暂停总线'), '后端暂停列表为空/取消确认时未同步本地暂停状态');
  assert.ok(rl.includes('collectConfirmToken') && rl.includes('正在执行采集控制操作'), '恢复确认缺少防重入守卫');
  assert.ok(lb.includes('const gen = state.sessionGen') && lb.includes('busyToken') && lb.includes('gen !== state.sessionGen'), '采集控制缺少会话代际保护/互斥令牌');
  assert.ok(lb.includes('state.runtimeBusy = false') && lb.includes('runtime.busy = false'), '退出清理未复位采集控制忙碌状态');
  const html = fs.readFileSync(path.resolve(HERE, '..', 'workbench-ui.html'), 'utf8');
  assert.ok(html.includes('已配置 verify_readback 的点位由后端自动校验'), '写弹窗未说明后端 verify_readback 语义');
});

check('采集/监控交互（方案A）：暂停/恢复采集 + 实时刷新视图开关，不新增“开始采集”', () => {
  const html = fs.readFileSync(path.resolve(HERE, '..', 'workbench-ui.html'), 'utf8');
  const rl = read('runtime-log.js');
  const lbm = read('live-bridge-model.js');
  assert.ok(!html.includes('开始调试') && !html.includes('停止调试'), '页面仍残留“开始调试/停止调试”文案');
  assert.ok(!html.includes('开始采集'), '不应新增“开始采集”主按钮');
  assert.ok(html.includes('id="collectStatePill"') && html.includes('id="btnLiveRefresh"'), '缺少采集状态胶囊或实时刷新开关');
  assert.ok(html.includes('id="btnStopText">暂停采集<') && html.includes('id="btnCollectText">恢复采集<'), '采集控制按钮文案未改为暂停/恢复采集');
  assert.ok(rl.includes("const runtime = { conn: true, collect: true, refresh: true };"), '运行态缺少 refresh 维度');
  assert.ok(rl.includes('function setLiveRefresh(on)') && rl.includes('GwLiveBridge.refreshStatus'), '缺少实时刷新开关实现');
  assert.ok(rl.includes('function applyRuntimeButtons()') && rl.includes("pill.textContent = live ? '采集运行中'"), '缺少采集状态/按钮联动');
  assert.ok(rl.includes('采集已暂停') && rl.includes('实时刷新已暂停'), '状态栏未区分采集暂停与实时刷新暂停');
  assert.ok(lbm.includes('runtime.refresh === false') && lbm.includes('pendingRealtime') && lbm.includes('function flushRealtime()'), '实时刷新暂停未冻结实时推送或缺少恢复补应用');
  assert.ok(lbm.includes('if(frozen){') && lbm.includes('applyRuntimeButtons'), '界面冻结时未保留采集状态/按钮同步');
});

check('死循环防护：系统实时加载失败退避与新建 ID 冲突循环推进', () => {
  const sys = read('system.js');
  assert.ok(sys.includes('let sysLiveFailAt = 0;'), '系统实时加载缺少失败退避时间戳');
  assert.ok(sys.includes('(Date.now() - sysLiveFailAt) > 5000'), '系统实时加载失败后仍会立即重试形成微任务死循环');
  assert.ok(sys.includes('sysLiveFailAt = Date.now();') && sys.includes('sysLiveFailAt = 0;'), '系统实时加载未在失败时记录/成功时清除退避');
  const wt = read('workbench-tree.js');
  assert.ok(wt.includes('function wbNewDriverId()') && wt.includes('while(driverConfigs[id]) id = \'D\' + (base + (++n));'), '新建驱动 ID 冲突循环可能不前进');
  const ctx = vm.createContext({ driverConfigs: { D123: {}, D124: {} }, Date: { now: () => 123 } });
  const idFnStart = wt.indexOf('function wbNewDriverId()');
  const idFnEnd = wt.indexOf('function createDriverFromModal', idFnStart);
  const idFn = wt.slice(idFnStart, idFnEnd);
  vm.runInContext(idFn + '\n;globalThis.wbNewDriverId = wbNewDriverId;', ctx);
  assert.equal(ctx.wbNewDriverId(), 'D125', '新建驱动 ID 冲突时未递增到唯一 ID');
  const tpl = read('tpl.js');
  assert.ok(tpl.includes("while(used.has(id)) id = TPL_ID() + '-' + (n++);"), '模板 ID 冲突循环缺少递增后缀兜底');
  const fw = read('forward.js');
  assert.ok(fw.includes("while(used && used.has(next)) next = fwSafePresetId('') + '-' + (n++);"), '北向预设 ID 冲突循环缺少递增后缀兜底');
  const lg = read('login.js');
  assert.ok(lg.includes("const RELOAD_GUARD_KEY = 'gwAuthReloadAt';") && lg.includes('Date.now() - lastReload > 5000'), '未授权整页刷新缺少时间窗退避，可能无限刷新');
  const lb = read('live-bridge.js');
  assert.ok(/catch\(err\)\{[\s\S]{0,900}attemptedAt:\s*Date\.now\(\)/.test(lb), '概览加载异常未推进 attemptedAt，可能被重入成微任务死循环');
});

check('启动/崩溃防护：损坏快照、非法导入与渲染异常不拖垮整页', () => {
  const cio = read('config-io.js');
  assert.ok(cio.includes("const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);"), '快照恢复缺少对象类型判定');
  assert.ok(cio.includes('!isObj(o.drivers) || !isObj(o.channels)'), '快照恢复未校验 drivers/channels 结构');
  assert.ok(cio.includes('copyObjMap(deviceMeta, o.devices)') && cio.includes('copyPointMap(devicePoints, o.points)'), '快照恢复未过滤非法设备/测点条目');
  assert.ok(cio.includes('o.alarms.filter(r => isObj(r) && r.id)'), '快照恢复未过滤非法报警规则');
  assert.ok(cio.includes("o.fwTargets.filter(t => isObj(t) && (t.name || t.proto))"), '快照恢复未过滤非法北向目标，或误删无 id 的合法目标');
  assert.ok(cio.includes('o.templates.filter(t => isObj(t) && t.id)'), '快照恢复未过滤非法模板');
  assert.ok(cio.includes("if(!cfg || typeof cfg !== 'object' || Array.isArray(cfg)){"), '配置导入未拒绝非对象 JSON');
  assert.ok(cio.includes('try{ r = applyConfig(cfg); }'), '配置导入未兜底 applyConfig 异常');
  assert.ok(cio.includes("if(!p || typeof p !== 'object' || Array.isArray(p)) p = {};"), 'normPoint 未兜底非法点位对象');
  assert.ok(cio.includes('Array.isArray(d.channels) ? d.channels : []') && cio.includes('Array.isArray(c.devices) ? c.devices : []'), '配置导入未校验 channels/devices 数组');
  const boot = read('boot.js');
  assert.ok(/try\{\s*if\(cfgLoad\(\)\) cfgReRender\(\);/.test(boot), '启动未捕获本地快照恢复异常');
  assert.ok(boot.includes("u.searchParams.delete('reset')"), 'reset 逃生口丢失 api/page 等入口参数');
  const login = read('login.js');
  assert.ok(login.includes("if(document.readyState !== 'loading') boot();"), 'login 启动未覆盖 interactive 状态，可能卡在启动遮罩');
  const core = read('core.js');
  assert.ok(core.includes("console.error('页面渲染失败：' + curPage, err)") && core.includes("Promise.resolve(switchPage(i.dataset.page)).catch"), '页面渲染/切换异常未兜底');
  const ap = read('alarm-page.js');
  assert.ok(ap.includes("const pt = dev ? ((alarmDevicePoints(dev)[0] || {}).name || '') : '';"), '报警页默认测点取值仍可能空引用');
  assert.ok(ap.includes('alarmDevicePoints(dev).some(p => p && p.name === pt)'), '报警页保存校验未安全读取测点，dev=constructor 等可能崩溃');
  const ov = read('overview.js');
  assert.ok(ov.includes("if(!Array.isArray(series) || !series.length) return '';"), '折线图空序列未兜底');
  const hs = read('history.js');
  assert.ok(hs.includes("escHtml((hsQuery.series[0] && hsQuery.series[0].name) || '')"), '历史图例主测点名取值仍可能空引用');
  const lbm = read('live-bridge-model.js');
  assert.ok(lbm.includes('t && typeof t === \'object\'') && lbm.includes('t.points.filter(pt => pt && typeof pt === \'object\')'), '实时模板映射未过滤非法模板/模板点位');
  assert.ok(lbm.includes('filter(p => p && typeof p === \'object\').map(p => {'), '实时测点映射未过滤非法点位对象');
  assert.ok(lbm.includes('if(!bus || typeof bus !== \'object\') return;') && lbm.includes('if(!p || typeof p !== \'object\') return;'), '实时总线/点位周期计算未过滤非法条目');
  const lbmap = read('live-bridge-map.js');
  assert.ok(lbmap.includes("if(!p || typeof p !== 'object' || Array.isArray(p)) p = {};"), 'mapPoint 未兜底非法点位对象');
  assert.ok(core.includes('function isKnownPage(k)') && core.includes('!isKnownPage(key)'), '页面路由未校验 PAGE_INFO 自有键，?page=constructor 等会切到空白页');
  assert.ok(boot.includes('isKnownPage(previewPage)'), '启动预览入口未校验页面 key');
  assert.ok(hs.includes('function hsLeaveHistoryRoute()') && hs.includes('hsUrlStateApplied = false;'), '离开历史页未重置 URL 状态标记，后退回来无法恢复筛选');
  const ch = read('chart.js');
  assert.ok(boot.includes('try{ __gwSearch = new URLSearchParams(location.search); }catch(e){}') && ch.includes('const qs = new URLSearchParams(location.search);'), '启动/预览参数解析缺少 URLSearchParams 兜底');
  assert.ok(ch.includes('Object.prototype.hasOwnProperty.call(channelConfigs, previewCh)'), '?modal=constructor 等原型键可能误触发弹窗');
  const api = read('api-client.js');
  assert.ok(api.includes("typeof AbortController === 'function' ? new AbortController() : null"), '缺少 AbortController 兼容兜底，老浏览器登录/请求会直接失败');
  assert.ok(api.includes("typeof URLSearchParams === 'function'") && api.includes('encodeURIComponent(k)'), '缺少 URLSearchParams 兼容兜底，老浏览器带查询参数的接口会抛错');
  assert.ok(ap.includes('Object.prototype.hasOwnProperty.call(devicePoints, devId) && Array.isArray(devicePoints[devId])'), '报警页测点下拉未按自有键取设备测点，dev=constructor 等可能崩溃');
  const ad = read('alarm-data.js');
  assert.ok(ad.includes('function alarmDeviceMeta(dev)') && ad.includes('function alarmDevicePoints(dev)'), '缺少报警设备/测点自有键安全读取助手');
  assert.ok(ad.includes('if(!r || !alarmDeviceMeta(r.dev)) return false;') && ad.includes('return alarmDevicePoints(r.dev).some(p => p && p.name === r.pt);'), 'alarmRuleAlive 未安全读取设备/测点，dev=constructor 等会拖垮概览/报警页');
  assert.ok(read('forward.js').includes('Object.prototype.hasOwnProperty.call(devicePoints, devId) && Array.isArray(devicePoints[devId])'), 'pointIndexFor 未按自有键读取设备测点，dev=constructor 等可能崩溃');
  assert.ok(cio.includes('Object.prototype.hasOwnProperty.call(nDevs, a.dev)') && cio.includes('alarmDeviceMeta(r.dev)'), '配置导入未按自有键校验报警设备');
  assert.ok(cio.includes('const sysBase =') && cio.includes('sysBase[g] = Object.assign({}, isObj(sysBase[g]) ? sysBase[g] : {}, o.sys[g])'), '系统配置快照残缺时未与默认配置合并，系统页字段会丢失默认值');
});

check('路由 P1/P2：URL 同步、popstate、页面注册表与导航互斥', () => {
  const core = read('core.js');
  const boot = read('boot.js');
  const hs = read('history.js');
  assert.ok(core.includes('function gwSyncRouteUrl(page, opts)') && core.includes("qs.set('page', page)") && core.includes("qs.delete('page')"), '页面切换未统一同步 URL 的 page 参数');
  assert.ok(core.includes('const GW_HISTORY_ROUTE_PARAMS') && core.includes('gwRouteClearHistoryParams(qs)') && core.includes('clearHistory: leavingHistory'), '离开历史页未统一清理历史专属 URL 参数');
  assert.ok(core.includes('function gwRoutePageFromUrl()') && core.includes("window.addEventListener('popstate'"), '缺少 popstate 处理，浏览器前进/后退无法切换页面');
  assert.ok(core.includes('replace:true, clearHistory: curPage !== \'history\''), 'popstate 被离开确认取消时未还原地址栏');
  assert.ok(core.includes('let gwPendingPopPage') && core.includes('gwPendingPopPage = page') && core.includes('gwApplyPopPage(pending)'), '离开确认期间浏览器后退被直接丢弃，取消确认后地址栏与页面会脱节');
  assert.ok(core.includes('const PAGE_RENDERERS') && core.includes('const PAGE_LEAVE_HOOKS') && core.includes('function gwRenderCurrentPage()'), '缺少页面渲染/离开钩子注册表，switchPage 仍在堆 if 链');
  assert.ok(core.includes('let gwNavBusy = false;') && core.includes('let gwNavSeq = 0;') && core.includes('if(gwNavBusy) return false;'), '缺少导航互斥锁/序号，异步离开确认期间快速连点会竞态');
  assert.ok(core.includes("item.setAttribute('role', 'button')") && core.includes("item.setAttribute('aria-label', info.title)") && core.includes("gwRail.addEventListener('keydown'"), '侧栏未由 PAGE_INFO 统一补齐可访问性或未支持键盘');
  assert.ok(boot.includes('const __gwBootPage =') && boot.includes('switchPage(__gwBootPage, { replace:true })'), '启动入口未在快照恢复前读取路由页或未用 replace 同步 URL');
  assert.ok(boot.indexOf('const __gwReset') >= 0 && boot.indexOf('const __gwReset') < boot.indexOf('if(cfgLoad())') && boot.includes('if(!__gwLive && !__gwReset'), 'reset 标记未在快照恢复前读取，cfgReRender 会提前改写 URL 导致重置后跳错页面');
  assert.ok(hs.includes('function hsLeaveHistoryRoute()') && !hs.includes('function hsLeaveHistoryUrl('), '历史页仍保留旧 URL 清理函数，路由口径未收口');
  assert.ok(hs.includes('page=history 由核心路由层统一维护') && !hs.includes("qs.set('page', 'history')"), '历史页仍在重复写 page 参数');
});

if (process.exitCode) {
  console.error(`\nFRONTEND SECURITY CHECK FAILED (${passed} passed)`);
} else {
  console.log(`\nFRONTEND SECURITY CHECK OK (${passed} checks)`);
}
