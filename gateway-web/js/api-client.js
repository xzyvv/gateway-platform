/* ===== 网关 API / repository / realtime 适配层（v1.0 契约，默认 mock） =====
   目标：页面迁移前先把唯一网络 / 持久化出入口抽出来；mock 不发起网络请求，live 按 contracts/openapi.v1.json
   与 contracts/ws-protocol.v1.schema.json 访问 Rust。当前页面仍可直接读旧全局模型，后续逐页迁移到 GwRepo。
   这份文件不依赖构建、不依赖 ES Module，保持 file:// 双击可运行。 */
(function(){
  'use strict';
  const API_BASE = String(window.GW_API_BASE || '/api').replace(/\/+$/, '');
  const MODE_KEY = 'gwApiMode';
  const LEGACY_TOKEN_KEY = 'gateway_api_token';
  const state = { mode: resolveMode(), revision: 0, mockRevision: 0, csrfToken: '', authorized: false, username: '', role: '' };
  /* 迁移清理：旧版本把长期主 token 存在 localStorage，现改为 HttpOnly 会话 Cookie；
     启动时无条件移除遗留值，避免旧浏览器继续把主凭据暴露给同源脚本。 */
  try{ localStorage.removeItem(LEGACY_TOKEN_KEY); }catch(e){}
  /* live 模式启动遮罩：在真实配置拉取完成前隐藏演示模型首屏，避免刷新时闪出另一套演示拓扑 */
  (function initLiveBootGate(){
    try{
      const root = document.documentElement;
      if(root){
        root.dataset.apiMode = state.mode;
        root.classList.toggle('gw-live-pending', state.mode === 'live');
      }
      const overlay = document.getElementById('gwBootOverlay');
      if(overlay) overlay.hidden = state.mode !== 'live';
      const retry = document.getElementById('gwBootRetry');
      if(retry && !retry.__gwBound){
        retry.__gwBound = true;
        retry.addEventListener('click', () => location.reload());
      }
    }catch(e){}
  })();
  window.GwLiveBoot = {
    finish(){
      try{
        const root = document.documentElement;
        if(root) root.classList.remove('gw-live-pending');
        const overlay = document.getElementById('gwBootOverlay');
        if(overlay) overlay.hidden = true;
      }catch(e){}
    },
    fail(msg){
      try{
        const overlay = document.getElementById('gwBootOverlay');
        if(!overlay) return;
        overlay.hidden = false;
        const title = overlay.querySelector('.gw-boot-title');
        if(title) title.textContent = '连接网关失败';
        const sub = document.getElementById('gwBootSub');
        if(sub) sub.textContent = msg || '请确认 gatewayd 正常运行后重试';
        const spin = overlay.querySelector('.gw-boot-spin');
        if(spin) spin.style.display = 'none';
        const retry = document.getElementById('gwBootRetry');
        if(retry) retry.hidden = false;
      }catch(e){}
    }
  };

  function resolveMode(){
    let q = '';
    try{ q = new URLSearchParams(location.search).get('api') || ''; }catch(e){}
    if(q === 'live' || q === 'mock'){
      /* 显式带 ?api=live/mock：记到 localStorage，刷新或访问根路径时保持同一模式，不再来回跳演示页 */
      try{ localStorage.setItem(MODE_KEY, q); }catch(e){}
      return q;
    }
    try{
      const saved = localStorage.getItem(MODE_KEY);
      if(saved === 'live' || saved === 'mock') return saved;
    }catch(e){}
    /* 由 gatewayd 通过 http(s) 托管时默认实时模式；直接双击本地文件（file:）仍保持离线演示 */
    try{
      if(location.protocol === 'http:' || location.protocol === 'https:') return 'live';
    }catch(e){}
    return 'mock';
  }
  function clone(v){ return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function asText(v){ return v == null ? '' : String(v); }
  function asInt(v, fallback){
    const text = v == null ? '' : String(v).trim();
    if(text === '') return fallback == null ? 0 : fallback;
    const n = Number(text);
    return Number.isFinite(n) ? Math.round(n) : (fallback == null ? 0 : fallback);
  }
  function isOn(v){
    return v === true || v === 1 || v === '1' || v === '启用' || v === '是';
  }
  /* 浏览器会话：登录后由服务端下发 HttpOnly 会话 Cookie（JS 不可读，自动随同源请求发送）；
     写请求附带内存中的 X-CSRF-Token；主 token 不再落 localStorage / 不进入前端 JS。 */
  function setCsrfToken(token){ state.csrfToken = token ? String(token) : ''; }
  function addAuthHeaders(method, headers){
    const m = String(method || 'GET').toUpperCase();
    if(m !== 'GET' && m !== 'HEAD' && m !== 'OPTIONS' && state.csrfToken){
      headers['X-CSRF-Token'] = state.csrfToken;
    }
    return headers;
  }
  function markAuthorized(){ state.authorized = true; }
  function clearAuthState(dispatch){
    state.authorized = false;
    state.username = '';
    state.role = '';
    setCsrfToken('');
    if(dispatch){
      try{ window.dispatchEvent(new CustomEvent('gw:unauthorized')); }catch(e){}
    }
  }
  /* WebSocket 握手一次性 ticket：每次连接前 POST /api/auth/ws-ticket 获取（60 秒有效、
     仅可核销一次），以 Sec-WebSocket-Protocol: gw-ticket.<ticket> 传给后端，不依赖环境 Cookie。 */
  async function fetchWsTicket(){
    const data = await GwApi.request('POST', '/auth/ws-ticket', {});
    if(!data || !data.ticket) throw new GwApiError(500, { code:9999, message:'ws-ticket 响应缺少 ticket' });
    return String(data.ticket);
  }
  function query(params){
    if(!params) return '';
    const keys = Object.keys(params).filter(k => params[k] !== undefined && params[k] !== null && params[k] !== '');
    if(!keys.length) return '';
    /* 老浏览器缺少 URLSearchParams 时退化为手工编码，避免所有带查询参数的接口直接抛错 */
    if(typeof URLSearchParams === 'function'){
      const p = new URLSearchParams();
      keys.forEach(k => p.append(k, String(params[k])));
      const s = p.toString();
      return s ? '?' + s : '';
    }
    return '?' + keys.map(k => encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k]))).join('&');
  }

  /* 后端业务码 → 中文兜底文案：由 gateway-api/src/web/error_codes.rs 自动生成到
     js/error-codes.js（window.GW_ERROR_CODES），禁止在本文件手抄。
     后端码表变更后重新生成：
     cargo test -p gateway-api --lib -- --ignored regen_frontend_error_codes */
  const CODE_MESSAGES = (typeof window !== 'undefined' && window.GW_ERROR_CODES) || {};
  /* 后端常见英文错误 → 中文 */
  const MESSAGE_ZH = {
    'invalid credentials':'用户名或密码错误',
    'default credentials disabled':'已禁用默认账号密码登录',
    'current password incorrect':'当前密码错误',
    'missing api token':'修改系统安全设置需要主 API Token，当前 Web 会话无权限',
    'missing api token (use Authorization: Bearer <token> or X-API-Token)':'未登录或登录凭证缺失',
    'missing api token (use Authorization: Bearer <token> or X-API-Token) or session cookie':'未登录或登录凭证缺失',
    'invalid api token':'登录凭证无效，请重新登录',
    'missing or invalid csrf token':'页面会话校验失败，请刷新页面后重试',
    'origin not allowed for session-authenticated request':'来源校验失败，请通过网关页面访问',
    'cross-origin login rejected':'来源校验失败，请通过网关页面访问',
    'admin role required for this resource':'权限不足：该操作需要管理员角色',
    'viewer role is read-only':'权限不足：只读账号不能执行该操作',
    'invalid or expired websocket ticket':'实时连接票据无效或已过期，请重试',
    'websocket ticket no longer valid (credentials changed)':'登录凭证已变更，实时连接票据已失效，请重新登录',
    'too many realtime websocket connections':'实时连接数过多，请关闭多余页面后重试',
    'device not found':'设备不存在'
  };
  function translateMessage(msg){
    if(!msg) return '';
    if(MESSAGE_ZH[msg]) return MESSAGE_ZH[msg];
    if(/^too many login failures/i.test(msg)) return '登录失败次数过多，请稍后再试';
    return msg;
  }
  /* 无 body / 非 JSON 的 HTTP 错误响应兜底：按 HTTP 状态归入统一业务码，
     避免 404/405/代理 502 等空响应被误标成 E_NETWORK（网络不可达）。 */
  const HTTP_STATUS_CODES = {
    400:4000, 401:8000, 403:8008, 404:4004, 405:4000, 409:4010,
    415:4150, 422:4220, 429:4290, 502:5003, 503:5003, 504:3001
  };
  function httpStatusFallback(status, raw){
    const fallbackCode = HTTP_STATUS_CODES[status] || (status >= 500 ? 9999 : 4000);
    if(raw && typeof raw === 'object'){
      return Object.assign({}, raw, { code: (typeof raw.code === 'number' ? raw.code : fallbackCode) });
    }
    // 非 JSON（如反代 HTML 错误页）不把原始 HTML 塞进 toast，用码表文案兜底
    return { code: fallbackCode, message: '' };
  }
  /* 后端 category → 处置方向中文提示（GwApiError.categoryText 消费） */
  const CATEGORY_TEXT = {
    client:'请检查请求参数或配置后重试',
    device:'请检查现场设备与总线链路',
    auth:'请重新登录或补充权限',
    server:'网关服务异常，请查看运行日志'
  };

  class GwApiError extends Error {
    constructor(status, body){
      body = body && typeof body === 'object' ? body : {};
      const numCode = typeof body.code === 'number' ? body.code : null;
      const raw = body.message || body.error || '';
      super(translateMessage(raw) || (numCode != null ? (CODE_MESSAGES[numCode] || '') : '') || '请求失败');
      this.name = 'GwApiError';
      this.status = status || 0;
      this.code = body.code != null ? body.code : 'E_NETWORK';
      /* 机器可读三元信息（后端信封统一下发）：分类 / 是否可原样重试 / 结构化细节 */
      this.category = typeof body.category === 'string' ? body.category : '';
      this.retryable = typeof body.retryable === 'boolean' ? body.retryable : null;
      this.details = (body.details !== undefined && body.details !== null) ? body.details : null;
      this.field = body.field || (this.details && this.details.field) || '';
      this.detail = body.detail || this.details || null;
      this.body = body;
    }
    /** 按后端 category 给出的中文排障方向 */
    get categoryText(){ return CATEGORY_TEXT[this.category] || ''; }
    /** 是否允许原样重试（以服务端 retryable 为准；前端超时/网络错误视为可重试） */
    get canRetry(){
      if(this.retryable !== null) return this.retryable === true;
      return this.status === 0 || this.status >= 500 || this.code === 'E_TIMEOUT' || this.code === 'E_NETWORK';
    }
    /** 是否登录态失效（401/8000；403/8008 权限不足不算，避免误登出） */
    get isAuthError(){
      return this.status === 401 || this.code === 8000;
    }
    /** details 的文本表示（对象转 JSON） */
    get detailText(){
      if(this.details === null || this.details === undefined) return '';
      if(typeof this.details === 'string') return this.details;
      try{ return JSON.stringify(this.details); }catch(e){ return ''; }
    }
  }

  /* 前端请求统一超时：普通接口 15s，整包配置保存/校验 60s，文本 / 文件下载 60s。
     超时通过 AbortController 中断 fetch 及响应体读取，避免网关半开连接让界面永久挂起。 */
  const DEFAULT_TIMEOUT_MS = 15000;
  const CONFIG_TIMEOUT_MS = 60000;
  const DOWNLOAD_TIMEOUT_MS = 60000;
  function isAbortError(err){
    return !!err && (err.name === 'AbortError' || err.code === 20 || (err.cause && err.cause.name === 'AbortError'));
  }
  function timeoutError(ms){
    const secs = Math.max(1, Math.round(ms / 1000));
    return new GwApiError(0, { code:'E_TIMEOUT', message:`请求超时（${secs} 秒），请检查网关连接后重试` });
  }
  function startTimeout(ms){
    /* 老浏览器没有 AbortController 时不能直接抛错阻断登录/请求，退化为仅超时提示（fetch 无法中断但界面不会卡死） */
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => { if(ctl){ try{ ctl.abort(); }catch(e){} } }, ms);
    return { signal: ctl ? ctl.signal : undefined, clear(){ clearTimeout(timer); } };
  }
  function timeoutOf(options, fallback){
    const n = options && Number(options.timeoutMs);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  }

  /* 后端统一信封：成功 {code:0,message:'success',data:<原 body>}；错误 {code:<数字>,message,error}。
     登录端点豁免信封，返回裸 {token}。 */
  function isEnvelope(body){
    return body && typeof body === 'object' && !Array.isArray(body)
      && typeof body.code === 'number' && typeof body.message === 'string';
  }
  function unwrapEnvelope(body){
    if(!isEnvelope(body)) return { envelope:false, ok:true, value:body };
    return { envelope:true, ok:body.code === 0, value:body.data };
  }

  const GwApi = {
    get mode(){ return state.mode; },
    get base(){ return API_BASE; },
    get revision(){ return state.revision; },
    get errorClass(){ return GwApiError; },
    setMode(mode){
      if(mode !== 'mock' && mode !== 'live') throw new Error('api mode must be mock or live');
      state.mode = mode;
      try{ localStorage.setItem(MODE_KEY, mode); }catch(e){}
    },
    async request(method, path, body, options){
      options = options || {};
      const headers = { 'Accept': 'application/json' };
      if(body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
      addAuthHeaders(method, headers);
      if(options.revision !== undefined && options.revision !== null) headers['If-Match'] = String(options.revision);
      if(options.headers) Object.assign(headers, options.headers);
      const isConfigWrite = method === 'POST' && (path === '/config' || path === '/config/validate');
      const timeoutMs = timeoutOf(options, isConfigWrite ? CONFIG_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
      const guard = startTimeout(timeoutMs);
      let res, raw = null, parseFailed = false;
      try{
        res = await fetch(API_BASE + path, {
          method: method,
          headers: headers,
          credentials: 'same-origin',
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: guard.signal
        });
        if(res.status !== 204){
          raw = await res.json().catch(err => {
            if(isAbortError(err)) throw err;
            parseFailed = true;
            return null;
          });
        }
      }catch(err){
        if(isAbortError(err)) throw timeoutError(timeoutMs);
        throw new GwApiError(0, { code:'E_NETWORK', message:'后端不可达：' + (err && err.message ? err.message : '网络错误') });
      }finally{
        guard.clear();
      }
      const env = unwrapEnvelope(raw);
      const unauthorized = res.status === 401 || (env.envelope && raw && raw.code === 8000);
      if(unauthorized){
        // 登录接口/改密接口的 401 是业务校验失败（用户名密码或当前密码错误），
        // 由对应表单自行展示，不能清会话并触发登录层刷新
        if(path !== '/auth/login' && path !== '/auth/password'){
          /* 系统安全字段的主 token 门禁返回 401 missing api token：属于当前会话权限不足，
             不应清空已有会话触发重新登录；交由调用表单展示错误 */
          const primaryTokenRequired = path === '/system/settings'
            && String((raw && raw.message) || '').trim() === 'missing api token';
          if(!primaryTokenRequired) clearAuthState(true);
        }
        throw new GwApiError(401, raw || { code:8000, message:'未登录或登录已过期' });
      }
      if(!res.ok) throw new GwApiError(res.status, httpStatusFallback(res.status, raw));
      // 2xx 非 JSON / 空 body 不能当成成功 null：否则关键配置接口会被当作空配置继续渲染
      if(parseFailed){
        throw new GwApiError(res.status, {
          code: 9999,
          message: '网关响应不是合法 JSON，请检查反向代理或网关状态',
          category: 'server',
          retryable: true
        });
      }
      // 部分 handler 返回 HTTP 200 + 非 0 code（ApiResponse::err），同样按错误抛出
      if(env.envelope && !env.ok) throw new GwApiError(res.status, raw);
      const data = env.envelope ? env.value : raw;
      if(data && typeof data === 'object' && typeof data.revision === 'number') state.revision = data.revision;
      return data;
    },
    get isAuthenticated(){ return state.authorized; },
    get csrfToken(){ return state.csrfToken; },
    async login(username, password){
      const data = await this.request('POST', '/auth/login', { username: username, password: password });
      if(!data || !data.username || !data.csrf_token) throw new GwApiError(500, { code:9999, message:'登录响应缺少会话信息' });
      setCsrfToken(data.csrf_token);
      state.username = String(data.username || '');
      state.role = String(data.role || 'admin');
      markAuthorized();
      return data;
    },
    async logout(){
      /* 服务端注销失败必须向上传递，不能吞掉异常伪报成功 */
      await this.request('POST', '/auth/logout');
      clearAuthState(false);
      return { ok:true };
    },
    async whoami(){
      const data = await this.request('GET', '/auth/whoami');
      if(data && data.csrf_token) setCsrfToken(data.csrf_token);
      state.username = String((data && data.username) || '');
      state.role = String((data && data.role) || 'admin');
      markAuthorized();
      return data;
    },
    get role(){ return state.role; },
    get username(){ return state.username; },
    canOperate(){ return state.role === 'admin' || state.role === 'operator'; },
    isAdmin(){ return state.role === 'admin'; },
    getConfig(){ return this.request('GET', '/config'); },
    /* 后端真实写配置接口：POST /api/config/validate（只校验）与 POST /api/config（整包替换 + 热重载）
       校验请求体只含 config；模板清单以服务端 TemplateManager 为准，不再附带过期 templates 字段 */
    validateConfig(config){
      return this.request('POST', '/config/validate', { config: config });
    },
    saveConfig(config){ return this.request('POST', '/config', config); },
    /* 资源级 CRUD（Step 4b）：设备 / 点位 / 模板 */
    createDevice(device){ return this.request('POST', '/devices', device); },
    updateDevice(id, device){ return this.request('PUT', '/devices/' + encodeURIComponent(id), device); },
    deleteDevice(id){ return this.request('DELETE', '/devices/' + encodeURIComponent(id)); },
    createPoint(devId, point){ return this.request('POST', '/devices/' + encodeURIComponent(devId) + '/points', point); },
    updatePoint(id, point){ return this.request('PUT', '/points/' + encodeURIComponent(id), point); },
    deletePoint(id){ return this.request('DELETE', '/points/' + encodeURIComponent(id)); },
    saveTemplate(template){ return this.request('POST', '/templates', template); },
    deleteTemplate(name){ return this.request('DELETE', '/templates/' + encodeURIComponent(name)); },
    getStatus(){ return this.request('GET', '/status'); },
    getPoints(devId){ return this.request('GET', '/devices/' + encodeURIComponent(devId) + '/points'); },
    getTemplates(){ return this.request('GET', '/templates'); },
    /* 报警规则 / 事件：后端 CRUD + 当前触发与最近事件查询 */
    saveAlarmRules(rules){ return this.request('PUT', '/alarm-rules', { rules: rules || [] }); },
    getAlarmEvents(limit){ return this.request('GET', '/alarm-events' + query({ limit: limit || 100 })); },
    /* 当前告警（概览「当前告警」卡片）：GET /api/alarm-events/active?limit=&level= */
    getActiveAlarms(limit, level){
      const p = { limit: limit || 50 };
      if(level) p.level = level;
      return this.request('GET', '/alarm-events/active' + query(p));
    },
    /* 北向多目标 / 场景预设持久化（先落盘 + 单 MQTT / 单 Webhook 生效） */
    getNorthStatus(){ return this.request('GET', '/north/status'); },
    saveNorthTargets(targets){ return this.request('PUT', '/north/targets', { targets: targets || [] }); },
    /* MQTT 反向控制调试：状态查询 + 指令调试（默认本地注入；mode=broker 经 Broker 环回） */
    mqttCommandStatus(){ return this.request('GET', '/mqtt/command/status'); },
    mqttCommandDebug(payload, mode){
      return this.request('POST', '/mqtt/command/debug' + query(mode === 'broker' ? { mode: 'broker' } : null), payload || {});
    },
    /* 北向目标网络连通检测：后端真实 DNS 解析 + TCP 连接（非 ICMP Ping，不发业务载荷） */
    testNorthConnectivity(host, port){
      return this.request('POST', '/north/connectivity-test', { host: String(host || '').trim(), port: Number(port) });
    },
    saveNorthPresets(presets){ return this.request('PUT', '/north/presets', { presets: presets || [] }); },
    /* 历史数据：后端单点位查询 GET /api/history?point_id=&start=&end=&limit=&downsample= */
    getHistory(params){ return this.request('GET', '/history' + query(params)); },
    /* 多点历史叠加：GET /api/history/multi?point_ids=a,b&start=&end=&limit=&downsample= */
    getHistoryMulti(params){ return this.request('GET', '/history/multi' + query(params)); },
    /* 写点位：后端唯一写入口 POST /api/point-tools/write
       请求体 {writes:[{id,value}], operator?, idempotency_key?}；
       单写失败返回非 2xx + 业务码（5101 明确失败 / 5102 结果未知 / 4011 越界），由 request() 抛 GwApiError；
       成功返回 {status,total,succeeded,failed,results:[...]}。 */
    writePoints(writes, operator, idempotencyKey){
      const body = { writes: (writes || []).map(w => ({ id: asText(w.id || w.point_id), value: Number(w.value) })) };
      if(operator) body.operator = String(operator);
      if(idempotencyKey) body.idempotency_key = String(idempotencyKey);
      return this.request('POST', '/point-tools/write', body);
    },
    writePoint(pointId, value, operator){
      return this.writePoints([{ id: pointId, value: value }], operator);
    },
    /* 总线采集暂停 / 恢复（后端无全局 connect/collect，仅总线级 pause/resume） */
    getPausedBuses(){ return this.request('GET', '/buses/paused'); },
    pauseBus(name){ return this.request('POST', '/buses/' + encodeURIComponent(name) + '/pause'); },
    resumeBus(name){ return this.request('POST', '/buses/' + encodeURIComponent(name) + '/resume'); },
    /* 系统信息 / 校时 / 诊断（只读 + NTP 校时） */
    getVersion(){ return this.request('GET', '/version'); },
    getNtpStatus(){ return this.request('GET', '/ntp/status'); },
    syncNtp(){ return this.request('POST', '/ntp/sync'); },
    /* 系统配置安全子集（日志级别 / 保留策略 / 队列上限 / NTP / Web 站点配置） */
    saveSystemSettings(patch){ return this.request('POST', '/system/settings', patch); },
    getHealthReport(){ return this.request('GET', '/health/report'); },
    getDiagnosticsGateway(){ return this.request('GET', '/diagnostics/gateway'); },
    getStats(period){ return this.request('GET', '/diagnostics/stats' + query({ period: period || 'day' })); },
    /* 采集量趋势时间桶：GET /api/diagnostics/trend?hours=12&bucket_secs=... */
    getCollectTrend(hours, bucketSecs){
      const p = { hours: hours || 12 };
      if(bucketSecs) p.bucket_secs = bucketSecs;
      return this.request('GET', '/diagnostics/trend' + query(p));
    },
    /* 纯文本端点（metrics / 日志下载）：后端豁免信封与 JSON 解析 */
    async requestText(method, path, options){
      const headers = addAuthHeaders(method, { 'Accept': 'text/plain, */*' });
      const timeoutMs = timeoutOf(options, DOWNLOAD_TIMEOUT_MS);
      const guard = startTimeout(timeoutMs);
      let res, text = '', textFailed = false;
      try{
        res = await fetch(API_BASE + path, { method: method, headers: headers, credentials: 'same-origin', signal: guard.signal });
        text = await res.text().catch(err => {
          if(isAbortError(err)) throw err;
          textFailed = true;
          return '';
        });
      }catch(err){
        if(isAbortError(err)) throw timeoutError(timeoutMs);
        throw new GwApiError(0, { code:'E_NETWORK', message:'后端不可达：' + (err && err.message ? err.message : '网络错误') });
      }finally{
        guard.clear();
      }
      if(res.status === 401){
        clearAuthState(true);
        throw new GwApiError(401, { code:8000, message:'未登录或登录已过期' });
      }
      if(!res.ok){
        let body = null;
        try{ body = JSON.parse(text); }catch(e){ body = null; }
        throw new GwApiError(res.status, httpStatusFallback(res.status, body));
      }
      if(textFailed){
        throw new GwApiError(res.status, {
          code: 9999,
          message: '网关响应读取失败，请检查网络连接',
          category: 'network',
          retryable: true
        });
      }
      return text;
    },
    /* 二进制 / 带响应头的下载（历史 CSV、日志归档）：同源 HttpOnly 会话 Cookie 自动携带 */
    async requestBlob(method, path, options){
      const headers = addAuthHeaders(method, { 'Accept': '*/*' });
      const timeoutMs = timeoutOf(options, DOWNLOAD_TIMEOUT_MS);
      const guard = startTimeout(timeoutMs);
      let res, blob = null, errBody = null;
      try{
        res = await fetch(API_BASE + path, { method: method, headers: headers, credentials: 'same-origin', signal: guard.signal });
        if(res.status !== 401 && !res.ok){
          try{ errBody = await res.json(); }catch(err){
            if(isAbortError(err)) throw err;
            errBody = null;
          }
        }else if(res.ok){
          blob = await res.blob();
        }
      }catch(err){
        if(isAbortError(err)) throw timeoutError(timeoutMs);
        throw new GwApiError(0, { code:'E_NETWORK', message:'后端不可达：' + (err && err.message ? err.message : '网络错误') });
      }finally{
        guard.clear();
      }
      if(res.status === 401){
        clearAuthState(true);
        throw new GwApiError(401, { code:8000, message:'未登录或登录已过期' });
      }
      if(!res.ok){
        throw new GwApiError(res.status, httpStatusFallback(res.status, errBody));
      }
      const outHeaders = {};
      res.headers.forEach((v, k) => { outHeaders[String(k).toLowerCase()] = v; });
      let filename = '';
      const cd = outHeaders['content-disposition'] || '';
      const m = cd.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)/i);
      if(m) { try{ filename = decodeURIComponent(m[1]); }catch(e){ filename = m[1]; } }
      return { blob: blob, headers: outHeaders, filename: filename };
    },
    /* P1-A：点位立即读取 / 回收站 / 批量工具 / 虚拟点位 */
    readPoint(id){ return this.request('GET', '/points/' + encodeURIComponent(id) + '/read'); },
    /* 批量即时读取：POST /api/point-tools/read {ids:[...]}；返回 results 与 ids 等长逐位对应 */
    readPoints(ids){ return this.request('POST', '/point-tools/read', { ids: (ids || []).map(asText) }); },
    getPointTrash(){ return this.request('GET', '/point-trash'); },
    restorePoint(id){ return this.request('POST', '/points/' + encodeURIComponent(id) + '/restore'); },
    purgeTrashPoint(id){ return this.request('DELETE', '/point-trash/' + encodeURIComponent(id)); },
    purgeAllTrash(){ return this.request('DELETE', '/point-trash'); },
    getVirtualPoints(){ return this.request('GET', '/point-tools/virtual'); },
    createVirtualPoint(payload){ return this.request('POST', '/point-tools/virtual', payload); },
    updateVirtualPoint(id, payload){ return this.request('PUT', '/point-tools/virtual/' + encodeURIComponent(id), payload); },
    deleteVirtualPoint(id){ return this.request('DELETE', '/point-tools/virtual/' + encodeURIComponent(id)); },
    findReplaceSearch(keyword, scope){ return this.request('POST', '/point-tools/find-replace/search', { keyword: keyword, scope: scope || 'all' }); },
    findReplaceApply(ids, field, from, to){ return this.request('POST', '/point-tools/find-replace/apply', { ids: ids || [], field: field, from: from, to: to }); },
    applyOffset(ids, offset){ return this.request('POST', '/point-tools/offset/apply', { ids: ids || [], offset: Number(offset) || 0 }); },
    getCloneDevices(){ return this.request('GET', '/point-tools/clone/devices'); },
    applyClone(sourceDeviceId, targetDeviceIds, nameSuffix){
      return this.request('POST', '/point-tools/clone/apply', {
        source_device_id: sourceDeviceId, target_device_ids: targetDeviceIds || [], name_suffix: nameSuffix || ''
      });
    },
    /* P1-B：认证 / 证书 / 看门狗 / 健康 / 审计 / 历史导出 */
    async changePassword(oldPassword, newPassword){
      const data = await this.request('POST', '/auth/password', { old_password: oldPassword, new_password: newPassword });
      /* 改密成功后后端轮换 api_token 并撤销全部旧会话；会话模式已通过 Set-Cookie 重签当前会话，
         whoami/改密响应会带回新的 CSRF Token（仅存内存）。 */
      if(data && data.csrf_token) setCsrfToken(data.csrf_token);
      return data;
    },
    getCertificates(){ return this.request('GET', '/certificates'); },
    uploadCertificate(payload){ return this.request('POST', '/certificates/upload', payload); },
    renewCertificate(){ return this.request('POST', '/certificates/renew'); },
    getWatchdogServices(){ return this.request('GET', '/watchdog/services'); },
    getWatchdogEvents(){ return this.request('GET', '/watchdog/events'); },
    restartWatchdogService(name){ return this.request('POST', '/watchdog/services/' + encodeURIComponent(name) + '/restart'); },
    getDiskHistory(){ return this.request('GET', '/health/disk/history'); },
    getBusLoad(){ return this.request('GET', '/diagnostics/bus-load'); },
    exportHistoryCsv(params){
      return this.requestBlob('GET', '/history/export' + query(params || {}));
    },
    /* P2-C：protocol-tools 后端调试工具 */
    getProtocolPresets(){ return this.request('GET', '/protocol-tools/packet-editor/presets'); },
    sendProtocolFrame(payload){ return this.request('POST', '/protocol-tools/packet-editor/send', payload); },
    getProtocols(){ return this.request('GET', '/protocols'); },
    getPointFields(){ return this.request('GET', '/point-fields'); },
    getProtocolDiag(name){ return this.request('GET', '/protocols/' + encodeURIComponent(name) + '/diag'); },
    startAutoDetect(deviceId){ return this.request('POST', '/protocol-tools/auto-detect/run', { device_id: deviceId }); },
    getAutoDetectResult(id){ return this.request('GET', '/protocol-tools/auto-detect/run/' + encodeURIComponent(id)); },
    stopAutoDetect(id){ return this.request('POST', '/protocol-tools/auto-detect/run/' + encodeURIComponent(id) + '/stop'); },
    scanSlaves(payload){ return this.request('POST', '/protocol-tools/slave-scan', payload); },
    startRegisterScan(payload){ return this.request('POST', '/protocol-tools/register-scan', payload); },
    getRegisterScan(id){ return this.request('GET', '/protocol-tools/register-scan/' + encodeURIComponent(id)); },
    generateRegisterSuggestions(id){ return this.request('POST', '/protocol-tools/register-scan/' + encodeURIComponent(id) + '/suggestions'); },
    getProtocolPackets(params){ return this.request('GET', '/protocol-tools/packet-capture/packets' + query(params || {})); },
    clearProtocolPackets(){ return this.request('POST', '/protocol-tools/packet-capture/clear'); },
    getSimulatorStatus(){ return this.request('GET', '/protocol-tools/simulator/status'); },
    getSimulatorRegisters(){ return this.request('GET', '/protocol-tools/simulator/registers'); },
    startSimulator(payload){ return this.request('POST', '/protocol-tools/simulator/start', payload); },
    stopSimulator(){ return this.request('POST', '/protocol-tools/simulator/stop'); },
    updateSimulatorRegister(addr, value){ return this.request('PUT', '/protocol-tools/simulator/registers/' + encodeURIComponent(addr), { value: Number(value) }); },
    readIec104Ioas(payload){ return this.request('POST', '/protocol-tools/iec104/ioa-read', payload); },
    /* 日志：当前/归档 tail 下载（文本）与本机日志归档列表 */
    getLogTail(lines, date){
      return this.requestText('GET', '/diagnostics/logs/download' + query({ lines: lines || 500, date: date || '' }));
    },
    getLogArchives(){ return this.request('GET', '/diagnostics/logs/archives'); },
    getAuditLogs(params){ return this.request('GET', '/audit/logs' + query(params || {})); },
    /* 诊断日志实时流 WS /api/diagnostics/logs（同源 HttpOnly 会话 Cookie + 服务端 Origin 校验） */
    connectLogStream(handlers){
      handlers = handlers || {};
      const controller = { closed: false, ws: null, timer: 0, attempts: 0, seq: 0 };
      function urlOf(){
        const u = new URL(API_BASE, location.href);
        u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
        u.pathname = u.pathname.replace(/\/+$/, '') + '/diagnostics/logs';
        u.search = '';
        return u.toString();
      }
      async function open(){
        if(controller.closed) return;
        if(!state.authorized){ if(typeof handlers.onError === 'function') handlers.onError(new GwApiError(401, { code:8000, message:'未登录，无法连接日志流' })); return; }
        const seq = ++controller.seq;
        let ticket;
        try{ ticket = await fetchWsTicket(); }catch(err){
          if(controller.closed || seq !== controller.seq) return;
          if(typeof handlers.onError === 'function') handlers.onError(err);
          if(state.authorized) schedule();
          return;
        }
        if(controller.closed || seq !== controller.seq) return;
        let ws;
        /* 一次性 ws-ticket 走 Sec-WebSocket-Protocol 子协议，不依赖环境 Cookie */
        try{ ws = new WebSocket(urlOf(), ['gw-ticket.' + ticket]); }catch(e){ schedule(); return; }
        controller.ws = ws;
        ws.onopen = () => { if(controller.ws !== ws) return; controller.attempts = 0; if(typeof handlers.onStatus === 'function') handlers.onStatus('open'); };
        ws.onmessage = ev => { if(controller.ws !== ws) return; if(typeof handlers.onLine === 'function' && typeof ev.data === 'string') handlers.onLine(ev.data); };
        ws.onerror = () => {};
        ws.onclose = () => {
          if(controller.ws !== ws) return;
          controller.ws = null;
          if(typeof handlers.onStatus === 'function') handlers.onStatus('closed');
          if(!controller.closed) schedule();
        };
      }
      function schedule(){
        if(controller.closed || controller.timer) return;
        /* 已退出 / 会话失效时不再重连，避免无意义握手循环 */
        if(!state.authorized) return;
        const delay = Math.min(15000, 1000 * Math.pow(2, controller.attempts++));
        if(typeof handlers.onStatus === 'function') handlers.onStatus('reconnecting', delay);
        controller.timer = setTimeout(() => { controller.timer = 0; open(); }, delay);
      }
      controller.close = () => {
        controller.closed = true;
        if(controller.timer){ clearTimeout(controller.timer); controller.timer = 0; }
        if(controller.ws){ try{ controller.ws.close(1000, 'client close'); }catch(e){} controller.ws = null; }
      };
      open();
      return controller;
    }
    /* 说明：以下 v1.0 目标契约方法（/api/v1、alarm-rules、forward-targets、/runtime/*、/export、/import 等）
       已从 live 客户端移除；当前后端不存在这些路径，避免误调用。目标设计见 gateway-web/contracts/README.md。 */
  };

  /* ---------- 现有前端全局模型 → v1 领域模型（mock 读映射） ---------- */
  const PARITY = { '无(None)': 'none', '无': 'none', '奇(Odd)': 'odd', '偶(Even)': 'even', '标记(Mark)': 'mark', '空格(Space)': 'space' };
  const FLOW = { '无': 'none', '硬件 (RTS/CTS)': 'rtscts', '软件 (XON/XOFF)': 'xonxoff' };
  const BYTE_ORDER = { '大端': 'big', '小端': 'little' };
  const WORD_ORDER = { '高字在前': 'highFirst', '低字在前': 'lowFirst' };
  const REG_TYPE = { '线圈(0xxxx)': 'coil', '离散输入(1xxxx)': 'discreteInput', '输入寄存器(3xxxx)': 'inputRegister', '保持寄存器(4xxxx)': 'holdingRegister' };
  const TLS = { '不加密': 'none', 'TLS 单向': 'tls', 'TLS 双向': 'mtls', 'HTTP（不加密）': 'none', 'HTTPS（校验证书）': 'tls', 'HTTPS（自定义 CA）': 'tls', 'HTTPS（双向认证）': 'mtls', 'HTTPS（跳过校验）': 'none',
    'HTTPS · 校验证书': 'tls', 'HTTPS · 自定义 CA': 'tls', 'HTTPS · 双向认证': 'mtls' };
  const LOG_LEVEL = { '调试 Debug': 'debug', '信息 Info': 'info', '警告 Warn': 'warn' };
  const LOG_ROLL = { '按天': 'daily', '按大小': 'size', '不滚动': 'never' };
  const LOG_CACHE = { '断网缓存，上线补传': 'offline', '仅实时转发': 'realtime' };

  function pointPid(devId, nameOrPid){
    const list = (typeof devicePoints !== 'undefined' && devicePoints[devId]) || [];
    const p = list.find(x => x.name === nameOrPid || x.pid === nameOrPid);
    return p ? (p.pid || nameOrPid) : '';
  }
  function mapPoint(p, index){
    const q = {};
    q.pid = p.pid || ('P' + String(index + 1).padStart(2, '0'));
    q.name = asText(p.name);
    q.unit = asText(p.unit);
    q.dataType = p.type || 'Float';
    q.scale = asText(p.scale || '1');
    q.perm = p.perm || 'r';
    q.desc = asText(p.desc);
    q.enabled = p.en !== false;
    if(p.addr && p.addr !== '—') q.addr = String(p.addr);
    if(p.di && p.di !== '—') q.di = String(p.di);
    if(BYTE_ORDER[p.byte]) q.byteOrder = BYTE_ORDER[p.byte];
    if(WORD_ORDER[p.word]) q.wordOrder = WORD_ORDER[p.word];
    if(REG_TYPE[p.reg]) q.regType = REG_TYPE[p.reg];
    if(p.cmd && p.cmd !== '—') q.cmd = String(p.cmd);
    if(p.virt){ q.virt = true; q.expr = asText(p.expr); q.srcs = Array.isArray(p.srcs) ? p.srcs.slice() : []; }
    return q;
  }
  function mapSerial(s){
    if(!s) return null;
    return {
      port: asText(s.port), baud: asInt(s.baud, 9600),
      dataBits: asInt(s.data, 8), parity: PARITY[s.parity] || 'none',
      stopBits: asInt(s.stop, 1), flow: FLOW[s.flow] || 'none'
    };
  }
  function mapNetwork(n){
    if(!n) return null;
    const r = { ip: asText(n.ip), port: asInt(n.port, 502), timeoutMs: asInt(n.timeout, 1000) };
    if(n.redIp) r.redundancy = { ip: asText(n.redIp), port: asInt(n.redPort, 502) };
    return r;
  }
  function mapAlarm(r){
    const dev = asText(r.dev);
    const pid = (r.cond === 'offline' && !r.pt) ? '' : pointPid(dev, r.pt);
    return {
      id: asText(r.id), name: asText(r.name), level: r.level || 'warn',
      devId: dev, pid: pid, cond: r.cond || 'gt', hi: asText(r.hi), lo: asText(r.lo),
      hold: asInt(r.hold, 0), action: r.action === 'log+ui' ? 'log+ui' : 'log',
      enabled: r.en !== '0' && r.en !== 0 && r.en !== false
    };
  }
  function mapOptFields(v, fallback){
    const base = fallback || { devName:true, latest:true, sendTs:false, pointName:true, unit:true, sampleTs:false, quality:true };
    const q = {};
    Object.keys(base).forEach(k => { q[k] = v && typeof v[k] === 'boolean' ? v[k] : !!base[k]; });
    return q;
  }
  function mapMqtt(o){
    o = o || {};
    return {
      clientId: asText(o.clientId), mqttClientId: asText(o.mqttClientId),
      topic: asText(o.topic), alarmTopic: asText(o.alarmTopic),
      qos: asInt(o.qos, 1), mqttVersion: asText(o.mqttVersion || o.mqttVer || '3.1.1'),
      cleanSession: o.cleanSession === undefined ? true : isOn(o.cleanSession),
      tls: TLS[o.tls] || 'none',
      auth: o.auth === '匿名' || o.auth === 'anonymous' ? 'anonymous' : 'password',
      user: asText(o.user), pass: null,
      caCert: asText(o.caCert), clientCert: asText(o.clientCert), clientKey: asText(o.clientKey),
      keepSec: asInt(o.keep, 30), reconnectSec: asInt(o.reconnect, 5),
      will: asText(o.will), willPayload: asText(o.willPayload),
      resume: isOn(o.resume),
      resumeStore: asText(o.resumeStore), resumeMax: asInt(o.resumeMax, 0),
      resumePolicy: asText(o.resumePolicy), resumeRate: asInt(o.resumeRate, 1),
      resumeTopic: asText(o.resumeTopic),
      cmdEnabled: isOn(o.cmdEnabled),
      cmdTopic: asText(o.cmdTopic), cmdRespTopic: asText(o.cmdRespTopic),
      cmdQos: asInt(o.cmdQos, 1), cmdTtlMs: asInt(o.cmdTtlMs, 5000),
      cmdMaxWrites: asInt(o.cmdMaxWrites, 16), cmdOperators: asText(o.cmdOperators),
      optFields: mapOptFields(o.optFields, null)
    };
  }
  function mapWebhook(o){
    o = o || {};
    return {
      path: asText(o.path), alarmPath: asText(o.alarmPath),
      method: o.method === 'PUT' ? 'PUT' : 'POST',
      auth: o.auth === '匿名' || o.auth === 'anonymous' ? 'anonymous' : 'token',
      token: null, clientId: asText(o.clientId), header: asText(o.header),
      tls: TLS[o.tls] || 'none',
      caCert: asText(o.caCert), clientCert: asText(o.clientCert), clientKey: asText(o.clientKey),
      okBody: asText(o.okBody),
      optFields: mapOptFields(o.optFields, null)
    };
  }
  function mapSend(s){
    s = s || {};
    /* 目标级发送参数：传输/报文参数、批量上送周期与统一上报策略（映射后端 reporting.default_policy） */
    const strategies = ['full_detail','latest_snapshot','window_aggregate','immediate','coalesced'];
    const funcs = ['last','avg','max','min','sum'];
    const rs = asText(s.reportStrategy || 'full_detail');
    const fn = asText(s.reportFunc || 'last');
    const deadband = Number(s.deadband);
    return {
      timeoutMs: asInt(s.timeout, 10000), retry: asInt(s.retry, 8),
      maxPts: asInt(s.maxPts, 100),
      ptCycleSec: asInt(s.ptCycle, 5),
      reportStrategy: strategies.indexOf(rs) >= 0 ? rs : 'full_detail',
      reportWindowSec: asInt(s.reportWindow, 60),
      reportFunc: funcs.indexOf(fn) >= 0 ? fn : 'last',
      deadband: Number.isFinite(deadband) && deadband >= 0 ? deadband : 0,
      heartbeatSec: asInt(s.heartbeat, 0)
    };
  }
  function mapFwRule(r, index){
    if(r && r.kind === 'alarm'){
      const devs = Array.isArray(r.devSel) ? r.devSel.slice() : [];
      const firstDev = devs[0];
      const pts = (Array.isArray(r.ptSel) ? r.ptSel : []).map(n => pointPid(firstDev, n)).filter(Boolean);
      const out = { kind:'alarm', levels: Array.isArray(r.levels) ? r.levels.slice() : [], clear: !!r.clear, enabled: r.on !== false };
      out.devSel = devs;
      out.ptSel = pts;
      return out;
    }
    const dev = r && (r.devId || '');
    const pid = pointPid(dev, r && r.pt);
    return {
      kind: 'point', devId: dev, pid: pid || asText(r && r.pt),
      cycleSec: asInt(String(r && r.cycle || '5').replace(/[^0-9.]/g, ''), 5),
      enabled: !r || r.on !== false
    };
  }
  function mapForwardTarget(t, index){
    const proto = t.proto === 'Webhook' ? 'Webhook' : 'MQTT';
    const opts = t.opts || {};
    const out = {
      id: t.id || ('forward-' + (index + 1)), name: asText(t.name), proto: proto,
      host: asText(t.host), port: asInt(t.port, proto === 'MQTT' ? 1883 : 80),
      enabled: t.on === true, send: mapSend(t.send), rules: (t.rules || []).map((r, i) => mapFwRule(r, i))
    };
    if(opts.MQTT) out.mqtt = mapMqtt(opts.MQTT);
    if(opts.Webhook) out.webhook = mapWebhook(opts.Webhook);
    if(out.mqtt === undefined) out.mqtt = null;
    if(out.webhook === undefined) out.webhook = null;
    return out;
  }
  function mapPreset(p, index){
    const proto = p.proto === 'Webhook' ? 'Webhook' : 'MQTT';
    const opts = p.opts || {};
    const out = {
      id: p.id || ('preset-' + (index + 1)), name: asText(p.name), builtin: !!p.builtin,
      proto: proto, host: asText(p.host), port: asInt(p.port, proto === 'MQTT' ? 1883 : 80),
      note: asText(p.note), send: mapSend(p.send)
    };
    if(opts.MQTT) out.mqtt = mapMqtt(opts.MQTT);
    if(opts.Webhook) out.webhook = mapWebhook(opts.Webhook);
    if(out.mqtt === undefined) out.mqtt = null;
    if(out.webhook === undefined) out.webhook = null;
    return out;
  }
  function mapSystem(s){
    s = s || {};
    const net = s.net || {}, time = s.time || {}, log = s.log || {};
    return {
      net: {
        ip: asText(net.ip), mask: asText(net.mask), gw: asText(net.gw), dns: asText(net.dns),
        webPort: asInt(net.webPort, 8080), modbusPort: asInt(net.modbusPort, 502),
        sshPort: asInt(net.sshPort, 22), ntpPort: asInt(net.ntpPort, 123)
      },
      time: {
        tz: asText(time.tz), ntp1: asText(time.ntp1), ntp2: asText(time.ntp2),
        periodMin: asInt(time.period, 60), priority: asInt(time.prio, 1)
      },
      log: {
        level: LOG_LEVEL[log.level] || 'debug', keepDays: asInt(log.keepDays, 30),
        fileSizeMb: asInt(log.fileSize, 64), roll: LOG_ROLL[log.roll] || 'daily',
        storageMb: asInt(log.storage, 64), cache: LOG_CACHE[log.cache] || 'offline'
      }
    };
  }
  function mapTemplate(t){
    return {
      id: asText(t.id), name: asText(t.name), vendor: asText(t.vendor), model: asText(t.model),
      proto: ['modbus', 'cjt188', 'dlt645'].indexOf(t.proto) >= 0 ? t.proto : 'modbus',
      meterType: ['电表', '水表', '热量表', '气表', '其它'].indexOf(t.meterType) >= 0 ? t.meterType : '其它',
      pt: asText(t.pt || '1'), ct: asText(t.ct || '1'), note: asText(t.note),
      points: (t.points || []).map(p => ({
        name: asText(p.name), addr: asText(p.addr), reg: asText(p.reg), type: p.type || 'Float',
        scale: asText(p.scale || '1'), unit: asText(p.unit), desc: asText(p.desc)
      }))
    };
  }
  function mapConfig(){
    const drivers = (typeof driverConfigs !== 'undefined' ? driverConfigs : {});
    const channels = (typeof channelConfigs !== 'undefined' ? channelConfigs : {});
    const devices = (typeof deviceMeta !== 'undefined' ? deviceMeta : {});
    const points = (typeof devicePoints !== 'undefined' ? devicePoints : {});
    const alarms = (typeof alarmRules !== 'undefined' ? alarmRules : []);
    const targets = (typeof fwTargets !== 'undefined' ? fwTargets : []);
    const presets = (typeof fwPresets !== 'undefined' ? fwPresets.filter(p => !p.builtin) : []);
    const templates = (typeof pointTemplates !== 'undefined' ? pointTemplates : []);
    const system = (typeof sysState !== 'undefined' ? sysState : {});
    return {
      revision: state.mockRevision,
      drivers: Object.keys(drivers).map(id => {
        const d = drivers[id] || {};
        const acq = (typeof drvAcq === 'function' ? drvAcq(d) : (d.acq || {}));
        return { id: id, name: asText(d.name || id), proto: asText(d.proto || id), enabled: isOn(d.enabled === undefined ? '启用' : d.enabled),
          acq: { cycleMs: asInt(acq.cycle, 1000), timeoutMs: asInt(acq.timeout, 3000), retry: asInt(acq.retry, 3), gapMs: asInt(acq.gap, 1000) } };
      }),
      channels: Object.keys(channels).map(id => {
        const c = channels[id] || {};
        return { id: id, label: asText(c.label), name: asText(c.name || c.label || id), proto: asText(c.proto),
          mode: c.mode === 'network' ? 'network' : 'serial', enabled: isOn(c.enabled === undefined ? '启用' : c.enabled),
          serial: mapSerial(c.serial), network: mapNetwork(c.network) };
      }),
      devices: Object.keys(devices).map(id => {
        const m = devices[id] || {};
        return { id: id, devId: asText(m.devId || id), name: asText(m.name || id), chId: asText(m.chId),
          drvId: asText(m.drv || m.drvId), addr: asText(m.addr), meterType: m.meterType || '其它',
          pt: asText(m.pt || '1'), ct: asText(m.ct || '1'), enabled: isOn(m.enabled === undefined ? '启用' : m.enabled) };
      }),
      points: Object.keys(points).reduce((out, dev) => { out[dev] = (points[dev] || []).map(mapPoint); return out; }, {}),
      alarmRules: alarms.map(mapAlarm),
      forwardTargets: targets.map(mapForwardTarget),
      system: mapSystem(system),
      templates: templates.map(mapTemplate),
      forwardPresets: presets.map(mapPreset),
      tplSavedAtMs: (typeof tplSavedAt !== 'undefined' && tplSavedAt) ? new Date(tplSavedAt).getTime() : null
    };
  }

  /* ---------- 反向：v1 写操作 → 旧全局模型（mock 写入；逐页迁移时替代直接改模型） ---------- */
  function byteLabel(v){ return v === 'little' ? '小端' : '大端'; }
  function wordLabel(v){ return v === 'lowFirst' ? '低字在前' : '高字在前'; }
  function regLabel(v){
    return { coil:'线圈(0xxxx)', discreteInput:'离散输入(1xxxx)', inputRegister:'输入寄存器(3xxxx)', holdingRegister:'保持寄存器(4xxxx)' }[v] || '';
  }
  function fromContractPoint(cp, existing){
    const opts = {
      pid: cp.pid, addr: cp.addr || '—', di: cp.di || '—',
      byte: byteLabel(cp.byteOrder), word: wordLabel(cp.wordOrder), cmd: cp.cmd || '—',
      en: cp.enabled !== false
    };
    if(cp.virt){ opts.virt = true; opts.expr = asText(cp.expr); opts.srcs = Array.isArray(cp.srcs) ? cp.srcs.slice() : []; }
    const p = (typeof P === 'function')
      ? P(asText(cp.name), existing ? existing.val : '—', asText(cp.unit), cp.dataType || 'Float', asText(cp.scale || '1'), cp.perm || 'r', asText(cp.desc), opts)
      : { pid: cp.pid, name: cp.name, unit: cp.unit, type: cp.dataType, scale: cp.scale, perm: cp.perm, desc: cp.desc, en: cp.enabled !== false, addr: cp.addr || '—', di: cp.di || '—', byte: byteLabel(cp.byteOrder), word: wordLabel(cp.wordOrder), q: 'GOOD', qr: '' };
    p.pid = cp.pid || p.pid;
    p.reg = regLabel(cp.regType) || (typeof regTypeOf === 'function' ? regTypeOf(p.type, p.perm) : p.reg);
    if(cp.virt){
      p.virt = true; p.expr = asText(cp.expr);
      p.srcs = Array.isArray(cp.srcs) ? cp.srcs.slice() : [];
    }
    if(existing){
      p.val = existing.val; p.q = existing.q; p.qr = existing.qr;
    }
    return p;
  }
  function applySystemPatch(patch){
    const sys = (typeof sysState !== 'undefined' && sysState) ? sysState : { net:{}, time:{}, log:{} };
    patch = patch || {};
    if(patch.net){
      const n = patch.net;
      ['ip','mask','gw','dns'].forEach(k => { if(n[k] !== undefined) sys.net[k] = asText(n[k]); });
      ['webPort','modbusPort','sshPort','ntpPort'].forEach(k => { if(n[k] !== undefined) sys.net[k] = String(asInt(n[k], asInt(sys.net[k], 0))); });
    }
    if(patch.time){
      const t = patch.time;
      if(t.tz !== undefined) sys.time.tz = asText(t.tz);
      if(t.ntp1 !== undefined) sys.time.ntp1 = asText(t.ntp1);
      if(t.ntp2 !== undefined) sys.time.ntp2 = asText(t.ntp2);
      if(t.periodMin !== undefined) sys.time.period = String(asInt(t.periodMin, asInt(sys.time.period, 60)));
      if(t.priority !== undefined) sys.time.prio = String(asInt(t.priority, asInt(sys.time.prio, 1)));
    }
    if(patch.log){
      const l = patch.log;
      const revLevel = { debug:'调试 Debug', info:'信息 Info', warn:'警告 Warn' };
      const revRoll = { daily:'按天', size:'按大小', never:'不滚动' };
      const revCache = { offline:'断网缓存，上线补传', realtime:'仅实时转发' };
      if(l.level !== undefined) sys.log.level = revLevel[l.level] || asText(l.level);
      if(l.keepDays !== undefined) sys.log.keepDays = String(asInt(l.keepDays, asInt(sys.log.keepDays, 30)));
      if(l.fileSizeMb !== undefined) sys.log.fileSize = String(asInt(l.fileSizeMb, asInt(sys.log.fileSize, 64)));
      if(l.roll !== undefined) sys.log.roll = revRoll[l.roll] || asText(l.roll);
      if(l.storageMb !== undefined) sys.log.storage = String(asInt(l.storageMb, asInt(sys.log.storage, 64)));
      if(l.cache !== undefined) sys.log.cache = revCache[l.cache] || asText(l.cache);
    }
    if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
  }

  function mockSnapshot(){
    const out = { channels: [], devices: [], values: [] };
    const channels = (typeof channelConfigs !== 'undefined' ? channelConfigs : {});
    const devices = (typeof deviceMeta !== 'undefined' ? deviceMeta : {});
    const points = (typeof devicePoints !== 'undefined' ? devicePoints : {});
    Object.keys(channels).forEach(id => out.channels.push({ id: id, connected: !!(typeof runtime !== 'undefined' && runtime.conn) }));
    Object.keys(devices).forEach(id => out.devices.push({ id: id, online: !devices[id].offline }));
    Object.keys(points).forEach(dev => (points[dev] || []).forEach(p => {
      const q = String(p.q || 'GOOD').toLowerCase();
      out.values.push({ devId: dev, pid: p.pid || '', value: p.val === '—' ? null : p.val, quality: q === 'bad' ? 'bad' : (q === 'uncertain' ? 'uncertain' : 'good'), reason: p.qr || undefined, sampleTsMs: Date.now() });
    }));
    return out;
  }
  function mockStatus(){
    const channels = Object.keys(typeof channelConfigs !== 'undefined' ? channelConfigs : {});
    const devices = Object.keys(typeof deviceMeta !== 'undefined' ? deviceMeta : {});
    const points = (typeof devicePoints !== 'undefined' ? devicePoints : {});
    let totalPts = 0, enabledPts = 0, good = 0, uncertain = 0, bad = 0;
    Object.keys(points).forEach(dev => (points[dev] || []).forEach(p => {
      totalPts++;
      if(p.en !== false) enabledPts++;
      if(p.q === 'BAD') bad++; else if(p.q === 'UNCERTAIN') uncertain++; else good++;
    }));
    let active = [];
    try{ active = typeof alarmTrigMap === 'function' ? Object.keys(alarmTrigMap() || {}) : []; }catch(e){ active = []; }
    const levels = { error:0, warn:0, info:0 };
    active.forEach(id => { const r = (typeof alarmRules !== 'undefined' ? alarmRules : []).find(x => x.id === id); if(r && levels[r.level] !== undefined) levels[r.level]++; });
    const targets = (typeof fwTargets !== 'undefined' ? fwTargets : []);
    return {
      revision: state.mockRevision, serverTimeMs: Date.now(),
      channels: { total: channels.length, online: channels.length }, devices: { total: devices.length, online: devices.filter(id => !deviceMeta[id].offline).length },
      points: { total: totalPts, enabled: enabledPts, quality: { good: good, uncertain: uncertain, bad: bad } },
      alarms: { active: active.length, error: levels.error, warn: levels.warn, info: levels.info },
      forward: { targets: targets.length, connected: targets.filter(t => t.state === '已连接').length, successRate: 100, queue: 0, retries: 0 },
      channelLoads: channels.map(id => ({ id: id, loadPct: 0 }))
    };
  }
  function fromSystemPatch(patch){ applySystemPatch(patch); return mapSystem(typeof sysState !== 'undefined' ? sysState : {}); }

  const MockRepository = {
    getConfig(){ return Promise.resolve(mapConfig()); },
    getSystem(){ return Promise.resolve(mapSystem(typeof sysState !== 'undefined' ? sysState : {})); },
    patchSystem(patch){ const out = fromSystemPatch(patch); state.mockRevision++; return Promise.resolve(out); },
    getStatus(){ return Promise.resolve(mockStatus()); },
    getDevices(){ return Promise.resolve(mapConfig().devices); },
    getPoints(devId){ return Promise.resolve((mapConfig().points[devId] || []).map(p => p)); },
    putPoints(devId, points){
      const existing = (typeof devicePoints !== 'undefined' && devicePoints[devId]) || [];
      const byPid = new Map(existing.map(p => [p.pid, p]));
      const next = (points || []).map(cp => fromContractPoint(cp, byPid.get(cp.pid)));
      if(typeof devicePoints !== 'undefined') devicePoints[devId] = next;
      state.mockRevision++;
      if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
      return Promise.resolve(next.map((p, i) => mapPoint(p, i)));
    },
    getAlarmRules(){ return Promise.resolve(mapConfig().alarmRules); },
    getForwardTargets(){ return Promise.resolve(mapConfig().forwardTargets); },
    getTemplates(){ return Promise.resolve(mapConfig().templates); },
    async writePoint(devId, pid, value){
      const list = (typeof devicePoints !== 'undefined' && devicePoints[devId]) || [];
      const p = list.find(x => x.pid === pid);
      if(!p) return { requestId:'mock-' + Date.now(), devId:devId, pid:pid, ok:false, error:'E_NOT_FOUND', atMs:Date.now() };
      p.val = value == null ? '—' : String(value);
      p.q = 'GOOD'; p.qr = '';
      if(typeof cfgMarkDirty === 'function') cfgMarkDirty();
      return { requestId:'mock-' + Date.now(), devId:devId, pid:pid, ok:true, atMs:Date.now(), pointValue:{ devId:devId, pid:pid, value:value, quality:'good', sampleTsMs:Date.now() } };
    },
    getSystemInfo(){
      const hw = typeof hwSnapshot === 'function' ? hwSnapshot() : {};
      return Promise.resolve({
        model:'GW-Demo', serial:'DEMO-W10', firmware:'v2.1.0', uptimeSec:22,
        memory:{ totalMb:hw.memTotal || 2048, usedMb:hw.memUsed || 1183 },
        cpu:{ percent:hw.cpuPct || 23, cores:hw.cpuCores || 4, freqGhz:hw.cpuFreqGHz || 1.8, temperatureC:hw.cpuTempC || 46 },
        disk:{ totalMb:hw.diskTotal || 65536, usedMb:hw.diskUsed || 12740 },
        sampledAtMs:Date.now()
      });
    },
    getLogs(){
      const ev = (typeof logs !== 'undefined' && logs.events) ? logs.events : [];
      const out = ev.map((e, i) => ({ id:'mock-' + i, tsMs:Date.now(), level:e.lv || 'info', direction:e.dir || 'sys', source:e.src || 'gw', devId:e.dev || '', pid:e.pt || '', message:e.msg || '', frame:e.frame || '', categories:Array.isArray(e.cats) ? e.cats.slice() : ['log'] }));
      return Promise.resolve({ events: out, nextCursor: null });
    },
    notReady(method){ return Promise.reject(new GwApiError(501, { code:'E_NOT_IMPLEMENTED', message:'mock 尚未实现 ' + method + '()' })); }
  };

  /* ---------- 实时：live WebSocket + mock 事件桥 ---------- */
  const mockConnections = new Set();
  let mockSeq = 0;
  function mockEmit(conn, type, data){
    const frame = { v:1, seq:++mockSeq, ts:Date.now(), type:type, data:data };
    try{
      if(typeof conn.handlers.onFrame === 'function') conn.handlers.onFrame(frame);
      const cb = conn.handlers['on' + type.charAt(0).toUpperCase() + type.slice(1)];
      if(typeof cb === 'function') cb(data, frame);
    }catch(err){ if(typeof conn.handlers.onError === 'function') conn.handlers.onError(err); }
  }
  function mockConnect(handlers, options){
    handlers = handlers || {}; options = options || {};
    const topics = new Set(options.topics || ['point','device','channel','alarm','forward','config','time','writeResult']);
    const conn = { handlers: handlers, topics: topics, closed: false,
      send(frame){
        if(!frame || !frame.type) return;
        if(frame.type === 'sub' && frame.data) frame.data.topics.forEach(t => topics.add(t));
        else if(frame.type === 'unsub' && frame.data) frame.data.topics.forEach(t => topics.delete(t));
        else if(frame.type === 'resync') mockEmit(conn, 'snapshot', mockSnapshot());
        else if(frame.type === 'ping') mockEmit(conn, 'heartbeat', { serverTimeMs: Date.now() });
      },
      subscribe(list){ (list || []).forEach(t => topics.add(t)); },
      unsubscribe(list){ (list || []).forEach(t => topics.delete(t)); },
      resync(){ mockEmit(conn, 'snapshot', mockSnapshot()); },
      close(){ conn.closed = true; mockConnections.delete(conn); if(typeof handlers.onClose === 'function') handlers.onClose({ code:1000, reason:'mock close' }); },
      get connected(){ return !conn.closed; }, mode:'mock'
    };
    mockConnections.add(conn);
    Promise.resolve().then(() => {
      if(conn.closed) return;
      mockEmit(conn, 'hello', { serverTimeMs: Date.now(), revision: state.mockRevision, heartbeatSec: 20 });
      mockEmit(conn, 'snapshot', mockSnapshot());
    });
    return conn;
  }
  function liveWsUrl(){
    if(window.GW_WS_URL) return String(window.GW_WS_URL);
    const u = new URL(API_BASE, location.href);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.pathname = u.pathname.replace(/\/+$/, '') + '/realtime';
    u.search = '';
    return u.toString();
  }
  function connectLive(handlers, options){
    handlers = handlers || {}; options = options || {};
    /* 后端 /api/realtime 真实协议：
       - 入站文本是原始 DataPoint[] 数组（旧 v1 hello/seq/resync 信封已废弃）
       - 出站只识别 {action:'subscribe', points:[...]} 与 {action:'unsubscribe'}
       - 保活由 WebSocket 协议层 Ping/Pong 完成（浏览器自动回 Pong，JS 不可见），
         因此不再发送 JSON ping，也不能因长时间没有文本批次而主动 close。 */
    let ws = null, closed = false, attempts = 0, reconnectTimer = null;
    let subscribedPoints = Array.isArray(options.points)
      ? Array.from(new Set(options.points.map(x => String(x)).filter(Boolean)))
      : [];
    const controller = {
      subscribe(list){
        if(!Array.isArray(list) || !list.length) return;
        subscribedPoints = Array.from(new Set(subscribedPoints.concat(list.map(x => String(x)).filter(Boolean))));
        if(!subscribedPoints.length) return;
        if(ws && ws.readyState === 1) try{ ws.send(JSON.stringify({ action:'subscribe', points: subscribedPoints })); }catch(e){}
      },
      unsubscribe(list){
        if(!Array.isArray(list) || !list.length || !subscribedPoints.length) return;
        const drop = new Set(list.map(x => String(x)));
        subscribedPoints = subscribedPoints.filter(x => !drop.has(x));
        if(ws && ws.readyState === 1){
          try{
            ws.send(JSON.stringify(subscribedPoints.length
              ? { action:'subscribe', points: subscribedPoints }
              : { action:'unsubscribe' }));
          }catch(e){}
        }
      },
      resync(){
        /* 后端无 v1 seq/resync 语义：断线重连会自动恢复推送，保留空实现兼容旧调用 */
      },
      close(){
        closed = true;
        if(reconnectTimer){ clearTimeout(reconnectTimer); reconnectTimer = null; }
        if(ws) try{ ws.close(1000, 'client close'); }catch(e){}
        ws = null;
        if(typeof handlers.onClose === 'function') handlers.onClose({ code:1000, reason:'client close' });
      },
      get connected(){ return !!(ws && ws.readyState === 1); }, mode:'live'
    };
    function scheduleReconnect(){
      if(closed) return;
      /* 未登录 / 已退出时不再重连；HTTP 401 会由登录层接管 */
      if(!state.authorized) return;
      if(reconnectTimer) clearTimeout(reconnectTimer);
      const delay = Math.min(30000, 1000 * Math.pow(2, attempts++));
      if(typeof handlers.onStatus === 'function') handlers.onStatus('reconnecting', delay);
      reconnectTimer = setTimeout(() => { reconnectTimer = null; open(); }, delay);
    }
    async function open(){
      if(closed) return;
      let url;
      if(location.protocol !== 'http:' && location.protocol !== 'https:' && !window.GW_WS_URL){
        if(typeof handlers.onError === 'function') handlers.onError(new Error('live WebSocket 需要 http(s) 部署'));
        return;
      }
      if(!state.authorized){
        if(typeof handlers.onError === 'function') handlers.onError(new GwApiError(401, { code:8000, message:'未登录，无法建立实时连接' }));
        return;
      }
      try{ url = liveWsUrl(); }catch(err){ if(typeof handlers.onError === 'function') handlers.onError(err); return; }
      try{ if(typeof handlers.onStatus === 'function') handlers.onStatus('connecting'); }catch(e){}
      let ticket;
      try{ ticket = await fetchWsTicket(); }catch(err){
        if(closed) return;
        if(typeof handlers.onError === 'function') handlers.onError(err);
        if(state.authorized) scheduleReconnect();
        return;
      }
      if(closed) return;
      let sock;
      /* 一次性 ws-ticket 走 Sec-WebSocket-Protocol 子协议（服务端核销后立即失效） */
      try{ sock = new WebSocket(url, ['gw-ticket.' + ticket]); }catch(err){ scheduleReconnect(); return; }
      ws = sock;
      sock.onopen = () => {
        if(ws !== sock) return;
        attempts = 0;
        if(typeof handlers.onStatus === 'function') handlers.onStatus('open');
        /* 默认不订阅（接收全量 DataPoint[]）；显式传入 points 或调用 subscribe 时才按点位过滤 */
        if(subscribedPoints.length){
          try{ sock.send(JSON.stringify({ action:'subscribe', points: subscribedPoints })); }catch(e){}
        }
      };
      sock.onmessage = ev => {
        if(ws !== sock) return;
        let frame = null;
        try{ frame = JSON.parse(ev.data); }catch(err){ return; }
        // 后端 /api/realtime 直接推 DataPoint[] 原始批次
        if(Array.isArray(frame)){
          if(typeof handlers.onBatch === 'function') handlers.onBatch(frame);
          else if(typeof handlers.onFrame === 'function') handlers.onFrame({ v:0, type:'data', data:frame });
          return;
        }
        /* 后端当前没有 JSON 心跳帧/确认帧，忽略未知文本，避免继续维护无效的 v1 信封分支 */
      };
      sock.onerror = () => { if(ws === sock && typeof handlers.onError === 'function') handlers.onError(new Error('WebSocket error')); };
      sock.onclose = () => {
        if(ws !== sock) return;
        ws = null;
        if(typeof handlers.onStatus === 'function') handlers.onStatus('closed');
        if(!closed) scheduleReconnect();
      };
    }
    open();
    return controller;
  }

  const GwRealtime = {
    get mode(){ return state.mode; },
    connect(handlers, options){ return state.mode === 'live' ? connectLive(handlers, options) : mockConnect(handlers, options); },
    publish(type, data){ if(state.mode === 'mock') mockConnections.forEach(conn => { if(conn.topics.has(type)) mockEmit(conn, type, data); }); },
    get connectionCount(){ return mockConnections.size; },
    get snapshot(){ return mockSnapshot(); }
  };

  /* ---------- repository：页面唯一业务出入口 ---------- */
  function liveOnly(name){ return Promise.reject(new GwApiError(501, { code:'E_NOT_IMPLEMENTED', message:'mock 尚未实现 ' + name + '()' })); }
  const GwRepo = {
    get mode(){ return state.mode; },
    get revision(){ return state.mode === 'live' ? state.revision : state.mockRevision; },
    get api(){ return GwApi; },
    get realtime(){ return GwRealtime; },
    setMode(mode){ GwApi.setMode(mode); },
    async bootstrap(){
      if(typeof document !== 'undefined') document.documentElement.dataset.apiMode = state.mode;
      return { mode: state.mode, revision: this.revision };
    },
    getConfig(){ return state.mode === 'live' ? GwApi.getConfig() : MockRepository.getConfig(); },
    putConfig(config){ return state.mode === 'live' ? GwApi.saveConfig(config) : liveOnly('putConfig'); },
    getStatus(){ return state.mode === 'live' ? GwApi.getStatus() : MockRepository.getStatus(); },
    getSystem(){ return state.mode === 'live' ? Promise.reject(new GwApiError(501, { code:'E_NOT_IMPLEMENTED', message:'live 模式无 /system 读写接口，请使用 GwApi.getVersion/getNtpStatus/getDiagnosticsGateway 等只读接口' })) : MockRepository.getSystem(); },
    patchSystem(patch){ return state.mode === 'live' ? Promise.reject(new GwApiError(501, { code:'E_NOT_IMPLEMENTED', message:'live 模式无 /system 写接口，系统配置页仅只读' })) : MockRepository.patchSystem(patch); },
    getPoints(devId){ return state.mode === 'live' ? GwApi.getPoints(devId) : MockRepository.getPoints(devId); },
    putPoints(devId, points){ return state.mode === 'live' ? Promise.reject(new GwApiError(501, { code:'E_NOT_IMPLEMENTED', message:'live 模式无批量 PUT 点位接口，请使用 GwApi.createPoint/updatePoint/deletePoint' })) : MockRepository.putPoints(devId, points); },
    getForwardTargets(){ return state.mode === 'live' ? Promise.reject(new GwApiError(501, { code:'E_NOT_IMPLEMENTED', message:'live 模式后端无 forward-targets CRUD 接口' })) : MockRepository.getForwardTargets(); },
    getTemplates(){ return state.mode === 'live' ? GwApi.getTemplates() : MockRepository.getTemplates(); },
    getHistory(params){ return state.mode === 'live' ? GwApi.getHistory(params) : liveOnly('getHistory'); },
    getLogs(params){ return state.mode === 'live' ? GwApi.getLogTail(params && params.lines) : MockRepository.getLogs(); },
    getSystemInfo(){ return state.mode === 'live' ? GwApi.getDiagnosticsGateway() : MockRepository.getSystemInfo(); },
    writePoint(devId, pid, value, operator){ return state.mode === 'live' ? GwApi.writePoint(pid, value, operator) : MockRepository.writePoint(devId, pid, value); },
    setConnected(connected){ return state.mode === 'live' ? Promise.reject(new GwApiError(501, { code:'E_NOT_IMPLEMENTED', message:'live 模式无全局连接开关，请使用总线暂停/恢复（GwApi.pauseBus/resumeBus）' })) : Promise.resolve({ connected: !!connected, collecting: !!(typeof runtime !== 'undefined' && runtime.collect) }); },
    setCollecting(collecting){ return state.mode === 'live' ? Promise.reject(new GwApiError(501, { code:'E_NOT_IMPLEMENTED', message:'live 模式无全局采集开关，请使用总线暂停/恢复（GwApi.pauseBus/resumeBus）' })) : Promise.resolve({ connected: !!(typeof runtime !== 'undefined' && runtime.conn), collecting: !!collecting }); },
    connectStream(handlers, options){ return GwRealtime.connect(handlers, options); },
    publish(type, data){ return GwRealtime.publish(type, data); },
    notReady(method){ return liveOnly(method); },
    mock: MockRepository
  };

  window.GwApi = GwApi;
  window.GwRepo = GwRepo;
  window.GwRealtime = GwRealtime;
  window.GwApiError = GwApiError;
})();
