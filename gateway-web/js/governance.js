/* ===== P3：访问控制（限流规则 / 访问日志 / 统计） =====
   两种模式均显示入口：
   - live：所有读写操作真实调用后端并反馈结果，失败不伪造成功；
   - mock：不落盘、不伪造规则，展示能力说明与「切换到实时模式」引导。 */
(function(){
  'use strict';

  function govIsLive(){ return typeof GwApi !== 'undefined' && GwApi.mode === 'live'; }
  function govCanQuery(){ return govIsLive() && !!(typeof GwApi !== 'undefined' && GwApi.isAuthenticated); }
  function govEsc(v){ return escHtml(v == null ? '' : String(v)); }
  /* mock 模式占位视图：说明为何需要实时模式 + 切换引导（不提供假保存表单） */
  function govMockNoticeHtml(){
    const meta = {
      crumb: '网关 / 访问控制',
      title: '访问控制',
      sub: '按路径 + 方法配置 API 限流规则，查看限流统计与 HTTP 访问日志（中间件真实生效，规则写操作落审计）。',
      why: '限流规则由网关 HTTP 中间件在所有 /api 请求上实时执行并记录访问日志（/api/access/rate-rules、rate-stats、rate-logs），统计来自真实访问日志聚合，必须有真实后端才能生效。',
      items: [
        '限流规则：路径精确匹配或 * 前缀匹配，按 HTTP 方法配置分钟/小时限额与突发余量',
        '防自锁保护：拒绝覆盖 /api/access/* 的规则，避免把自己锁在管理接口外',
        '统计卡片：总请求数 / 被限流请求 / 平均耗时 / 规则数',
        '访问日志：按方法、路径、状态、IP、仅看 429 过滤查询'
      ],
      hint: '当前为离线演示（mock）模式，不连接网关，也没有 HTTP 中间件与访问日志，因此此处不提供可编辑表单（避免假保存）。'
    };
    return `
      <div class="fp-head">
        <div>
          <div class="fp-crumb">${meta.crumb}</div>
          <h1>${meta.title}</h1>
          <div class="fp-sub">${meta.sub}</div>
        </div>
        <div class="fp-actions"><span class="fp-stamp">当前：mock 离线演示 · 需连接网关</span></div>
      </div>
      <div class="fp-card">
        <div class="fp-card-head"><h3>需切换到实时模式（live）使用</h3><div class="sp"><span class="hint">gatewayd 后端能力</span></div></div>
        <div class="gw-p-14-16">
          <p class="gw-p-mb8">${meta.why}</p>
          <ul class="gw-list-mb10">
            ${meta.items.map(it => `<li>${it}</li>`).join('')}
          </ul>
          <p class="gw-p-mb10">${meta.hint}</p>
          <p class="gw-p-mb12">提示：实时模式需由 <code>gatewayd</code> 托管打开（如 <code>http://127.0.0.1:8080/workbench-ui.html?api=live</code>），直接双击本地 HTML 无法连接后端。</p>
          <button class="btn-light pri" type="button" data-gov-go-live="1"><svg class="icon"><use href="#i-activity"/></svg>切换到实时模式并登录</button>
        </div>
      </div>`;
  }
  function bindGovGoLive(sec){
    const btn = sec.querySelector('[data-gov-go-live]');
    if(!btn) return;
    btn.addEventListener('click', () => {
      try{ localStorage.setItem('gwApiMode', 'live'); }catch(e){}
      try{
        const url = new URL(location.href);
        url.searchParams.set('api', 'live');
        location.href = url.toString();
      }catch(e){ location.href = '?api=live'; }
    });
  }
  function govFmtTs(ms){
    if(!ms || !isFinite(Number(ms))) return '—';
    const d = new Date(Number(ms)), p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function govPage(name){ return document.querySelector('.fp[data-fp="' + name + '"]'); }

  /* ==================== 访问控制（限流规则 / 访问日志 / 统计） ==================== */
  const accState = {
    tab: 'rules', rules: [], logs: [], stats: null, logLimit: 100, logQ: '', logLimited: false,
    loaded: false, loading: false, error: '', form: null, busy: false
  };
  function accBlankForm(){
    return { id: '', name: '', path: '', method: 'GET', limitPerMinute: '', limitPerHour: '', burst: '0', enabled: true };
  }
  function accFormFromRule(r){
    return {
      id: r.id || '', name: r.name || '', path: r.path || '', method: r.method || '*',
      limitPerMinute: r.limitPerMinute === undefined || r.limitPerMinute === null ? '' : String(r.limitPerMinute),
      limitPerHour: r.limitPerHour === undefined || r.limitPerHour === null ? '' : String(r.limitPerHour),
      burst: r.burst === undefined || r.burst === null ? '0' : String(r.burst),
      enabled: r.enabled !== false
    };
  }
  async function accLoad(withLogs){
    if(!govIsLive()){ accState.error = '实时模式不可用'; accState.loaded = true; return; }
    if(!govCanQuery()){ accState.error = ''; accState.loading = false; return; }
    accState.accSeq = (accState.accSeq || 0) + 1;
    const seq = accState.accSeq;
    accState.loading = true;
    const settle = p => p.then(v => ({ok:true, v}), e => ({ok:false, e}));
    try{
      const tasks = [settle(GwApi.getRateRules()), settle(GwApi.getRateStats())];
      if(withLogs !== false) tasks.push(settle(GwApi.getRateLogs(accState.logLimit)));
      const [rulesRes, statsRes, logsRes] = await Promise.all(tasks);
      if(seq !== accState.accSeq) return;
      const errs = [];
      /* 三个接口按来源独立保留旧数据：局部失败不能清空已成功加载的列表和统计 */
      if(rulesRes.ok) accState.rules = Array.isArray(rulesRes.v) ? rulesRes.v : [];
      else errs.push((rulesRes.e && rulesRes.e.message) || '加载限流规则失败');
      if(statsRes.ok){ if(statsRes.v) accState.stats = statsRes.v; }
      else errs.push((statsRes.e && statsRes.e.message) || '加载访问统计失败');
      if(withLogs !== false){
        if(logsRes.ok) accState.logs = Array.isArray(logsRes.v) ? logsRes.v : [];
        else errs.push((logsRes.e && logsRes.e.message) || '加载访问日志失败');
      }
      accState.error = errs.join('；');
    }finally{
      if(seq === accState.accSeq){
        accState.loading = false;
        accState.loaded = true;
      }
    }
  }
  function accLogRowsHtml(){
    const q = String(accState.logQ || '').trim().toLowerCase();
    const list = (accState.logs || []).filter(l => {
      if(!l) return false;
      if(accState.logLimited && !l.limited) return false;
      if(!q) return true;
      return [l.method, l.path, l.status, l.clientIp].join(' ').toLowerCase().indexOf(q) >= 0;
    });
    if(!list.length) return '<tr><td colspan="7"><div class="fp-empty">没有匹配的访问日志</div></td></tr>';
    return list.map(l => `<tr>
      <td class="gw-nowrap">${govEsc(govFmtTs(l.ts))}</td>
      <td>${govEsc(l.method || '')}</td>
      <td class="mono gw-break">${govEsc(l.path || '')}</td>
      <td class="num">${govEsc(String(l.status === undefined ? '—' : l.status))}</td>
      <td class="num">${govEsc(String(l.latencyMs === undefined ? '—' : l.latencyMs))} ms</td>
      <td class="mono">${govEsc(l.clientIp || '—')}</td>
      <td>${l.limited ? '<span class="tag rw">已限流 429</span>' : '正常'}</td>
    </tr>`).join('');
  }
  function accRulesRowsHtml(){
    if(!accState.rules.length) return '<tr><td colspan="7"><div class="fp-empty">暂无自定义限流规则（仍受全局 web.rate_limit_per_sec 限制，如已配置）</div></td></tr>';
    return accState.rules.map(r => {
      const on = accState.form && accState.form.id === r.id;
      return `<tr data-rrid="${govEsc(r.id)}" class="${on ? 'gw-row-active' : 'gw-row-click'}">
        <td><b>${govEsc(r.name)}</b><div class="hint mono">${govEsc(r.id)}</div></td>
        <td>${r.enabled ? '<span class="tag gw-c-green">启用</span>' : '<span class="tag">停用</span>'}</td>
        <td class="mono">${govEsc(r.method)} ${govEsc(r.path)}</td>
        <td class="num">${govEsc(String(r.limitPerMinute))} /min +${govEsc(String(r.burst || 0))}</td>
        <td class="num">${govEsc(String(r.limitPerHour))} /h</td>
        <td class="gw-nowrap">
          <button class="btn-light" type="button" data-rr-edit="${govEsc(r.id)}">编辑</button>
          <button class="btn-light" type="button" data-rr-toggle="${govEsc(r.id)}">${r.enabled ? '停用' : '启用'}</button>
          <button class="btn-light danger" type="button" data-rr-del="${govEsc(r.id)}">删除</button>
        </td></tr>`;
    }).join('');
  }
  function accSyncDraftFromDom(){
    const sec = govPage('access'); if(!sec || !accState.form) return;
    const val = id => { const el = sec.querySelector('#' + id); return el ? el.value : null; };
    const f = accState.form;
    const name = val('accName'); if(name !== null) f.name = name;
    const path = val('accPath'); if(path !== null) f.path = path;
    const method = val('accMethod'); if(method !== null) f.method = method;
    const pm = val('accPerMin'); if(pm !== null) f.limitPerMinute = pm;
    const ph = val('accPerHour'); if(ph !== null) f.limitPerHour = ph;
    const burst = val('accBurst'); if(burst !== null) f.burst = burst;
    const en = val('accEnabled'); if(en !== null) f.enabled = en === '1';
  }
  function accFormIsDirty(){
    const f = accState.form; if(!f) return false;
    const base = f.id ? (accState.rules.find(r => r && r.id === f.id) ? accFormFromRule(accState.rules.find(r => r && r.id === f.id)) : accBlankForm()) : accBlankForm();
    return Object.keys(base).some(k => String(f[k] ?? '') !== String(base[k] ?? ''));
  }
  function accConfirmDiscard(action){
    if(!accFormIsDirty()) return true;
    return confirm('当前限流规则有未保存的修改，' + (action || '切换') + '后将丢失，确定继续？');
  }
  function renderAccessControl(){
    const sec = govPage('access');
    if(!sec) return;
    const wrap = sec.querySelector('.fp-wrap');
    if(!wrap) return;
    if(!govIsLive()){
      wrap.innerHTML = govMockNoticeHtml();
      bindGovGoLive(sec);
      return;
    }
    if(!govCanQuery()){
      wrap.innerHTML = '<div class="fp-head"><div><div class="fp-crumb">网关 / 访问控制</div><h1>访问控制</h1><div class="fp-sub">请先登录后查看访问控制数据</div></div></div><div class="fp-empty">登录后将自动加载限流规则、访问统计与访问日志</div>';
      return;
    }
    if(!accState.loaded && !accState.loading){
      wrap.innerHTML = '<div class="fp-head"><div><div class="fp-crumb">网关 / 访问控制</div><h1>访问控制</h1><div class="fp-sub">正在加载限流规则、访问统计与访问日志…</div></div></div><div class="fp-empty">正在读取 /api/access/rate-rules、rate-stats、rate-logs …</div>';
      accLoad(true).then(() => { if(typeof curPage !== 'undefined' && curPage === 'access') renderAccessControl(); });
      return;
    }
    if(!accState.form) accState.form = accBlankForm();
    const f = accState.form;
    const editing = !!f.id;
    const st = accState.stats || {};
    const fmtNum = v => (v === undefined || v === null) ? '—' : String(v);
    const enabledN = accState.rules.filter(r => r && r.enabled).length;
    const rulesPane = `
      <div class="fp-split s-340">
        <div class="fp-card">
          <div class="fp-card-head"><h3>限流规则</h3><div class="sp"><span class="hint">${accState.rules.length} 条 · 启用 ${enabledN} · 点击行或「编辑」修改</span></div></div>
          <div class="fp-tbl-scroll gw-maxh-acc">
            <table class="fp-table">
              <thead><tr><th>名称</th><th>状态</th><th>方法 / 路径</th><th>分钟限额 + 突发</th><th>小时限额</th><th>操作</th></tr></thead>
              <tbody>${accRulesRowsHtml()}</tbody>
            </table>
          </div>
        </div>
        <div class="fp-card">
          <div class="fp-card-head"><h3>${editing ? '编辑限流规则' : '新建限流规则'}</h3><div class="sp"><span class="hint">${editing ? ('ID ' + govEsc(f.id)) : 'POST /api/access/rate-rules'}</span></div></div>
          <div class="fp-form">
            <div class="fp-frow">
              <div class="fld"><label>规则名称（必填，≤64 字符）</label><input id="accName" value="${govEsc(f.name)}" placeholder="如 历史查询限流" maxlength="64" /></div>
              <div class="fld"><label>启用</label><select id="accEnabled"><option value="1"${f.enabled ? ' selected' : ''}>启用</option><option value="0"${f.enabled ? '' : ' selected'}>停用</option></select></div>
            </div>
            <div class="fp-frow">
              <div class="fld gw-flex-2"><label>路径（精确路径，或以 * 结尾的前缀，如 /api/history 或 /api/config/*）</label><input id="accPath" value="${govEsc(f.path)}" placeholder="/api/history" /></div>
              <div class="fld"><label>HTTP 方法</label><select id="accMethod">
                ${['*', 'GET', 'POST', 'PUT', 'DELETE', 'PATCH'].map(m => `<option value="${m}"${f.method === m ? ' selected' : ''}>${m === '*' ? '* · 全部' : m}</option>`).join('')}
              </select></div>
            </div>
            <div class="fp-frow">
              <div class="fld"><label>每分钟限额（>=1）</label><input id="accPerMin" value="${govEsc(f.limitPerMinute)}" inputmode="numeric" placeholder="如 60" /></div>
              <div class="fld"><label>每小时限额（>=1）</label><input id="accPerHour" value="${govEsc(f.limitPerHour)}" inputmode="numeric" placeholder="如 1000" /></div>
              <div class="fld"><label>分钟突发余量 burst（>=0）</label><input id="accBurst" value="${govEsc(f.burst)}" inputmode="numeric" placeholder="0" /></div>
            </div>
            <div class="fp-hint">匹配：<b>路径精确匹配</b>或以 <code>*</code> 结尾前缀匹配；多条规则同时命中时任一超限即返回 <code>429</code>（业务码 4290，<code>Retry-After: 1</code>）。分钟窗口上限 = limitPerMinute + burst。禁止规则覆盖 <code>/api/access/*</code>（防自锁）。规则最长 3 秒生效（缓存）。</div>
            <div class="gw-row">
              <button class="btn-light pri" id="accSave" type="button">${editing ? '保存修改' : '创建规则'}</button>
              <button class="btn-light" id="accCancel" type="button">${editing ? '取消编辑' : '清空表单'}</button>
            </div>
          </div>
        </div>
      </div>`;
    const logsPane = `
      <div class="fp-card">
        <div class="fp-card-head"><h3>访问日志</h3><div class="sp"><span class="hint">GET /api/access/rate-logs · 服务端仅保留最近 5000 行</span></div></div>
        <div class="fp-form">
          <div class="pt-tools-row">
            <select id="accLogLimit" class="gw-maxw160">
              ${[100, 200, 300, 500].map(n => `<option value="${n}"${accState.logLimit === n ? ' selected' : ''}>最近 ${n} 条</option>`).join('')}
            </select>
            <input id="accLogQ" placeholder="筛选方法 / 路径 / 状态 / IP" value="${govEsc(accState.logQ)}" class="gw-maxw260" />
            <label><input type="checkbox" id="accLogLimited"${accState.logLimited ? ' checked' : ''}/>仅看已限流 429</label>
            <button class="btn-light" id="accLogRefresh" type="button">刷新日志与统计</button>
          </div>
        </div>
        <div class="fp-tbl-scroll gw-maxh-acclog">
          <table class="fp-table">
            <thead><tr><th>时间</th><th>方法</th><th>路径</th><th>状态码</th><th>耗时</th><th>客户端 IP</th><th>限流</th></tr></thead>
            <tbody id="accLogRows">${accLogRowsHtml()}</tbody>
          </table>
        </div>
      </div>`;
    wrap.innerHTML = `
      <div class="fp-head">
        <div>
          <div class="fp-crumb">网关 / 访问控制</div>
          <h1>访问控制</h1>
          <div class="fp-sub">实时模式：按路径+方法配置 API 限流规则，查看限流统计与 HTTP 访问日志（中间件真实生效，规则写操作落审计）。</div>
        </div>
        <div class="fp-actions">
          <span class="fp-stamp">${accState.error ? ('加载异常：' + govEsc(accState.error)) : ('统计聚合自访问日志 · 数据截至 ' + govEsc(govFmtTs(Date.now())))}</span>
          <button class="btn-light" id="accRefresh" type="button" title="重新读取限流规则、统计与日志"><svg class="icon"><use href="#i-activity"/></svg>刷新</button>
        </div>
      </div>
      <div class="pt-cards gw-mb10">
        <div class="pt-card"><div class="pc-k">总请求数</div><div class="pc-v">${govEsc(fmtNum(st.totalRequests))}<small>次</small></div></div>
        <div class="pt-card"><div class="pc-k">被限流请求</div><div class="pc-v ${Number(st.limitedRequests) > 0 ? 'pt-res-warn' : ''}">${govEsc(fmtNum(st.limitedRequests))}<small>次</small></div></div>
        <div class="pt-card"><div class="pc-k">平均耗时</div><div class="pc-v">${govEsc(fmtNum(st.avgLatencyMs))}<small>ms</small></div></div>
        <div class="pt-card"><div class="pc-k">限流规则</div><div class="pc-v">${accState.rules.length}<small>条（启用 ${enabledN}）</small></div></div>
      </div>
      <div class="gw-row-mb10">
        <button class="btn-light${accState.tab === 'rules' ? ' pri' : ''}" id="accTabRules" type="button">限流规则</button>
        <button class="btn-light${accState.tab === 'logs' ? ' pri' : ''}" id="accTabLogs" type="button">访问日志</button>
      </div>
      ${accState.tab === 'rules' ? rulesPane : logsPane}`;
    wrap.oninput = accSyncDraftFromDom;
    wrap.onchange = accSyncDraftFromDom;
    accBind();
  }
  function accRefreshLogsDom(){
    const sec = govPage('access'); if(!sec) return;
    const body = sec.querySelector('#accLogRows');
    if(body) body.innerHTML = accLogRowsHtml();
  }
  function accBind(){
    const sec = govPage('access'); if(!sec) return;
    const on = (sel, ev, fn) => { const el = sec.querySelector(sel); if(el) el.addEventListener(ev, fn); };
    const reloadAndRender = async (msg, withToast) => {
      if(accState.busy) return;
      accState.busy = true;
      try{
        accState.loaded = false;
        await accLoad(true);
        if(typeof curPage !== 'undefined' && curPage === 'access') renderAccessControl();
        if(withToast) toast(accState.error ? ('刷新失败：' + accState.error) : (msg || '已刷新'));
      }finally{ accState.busy = false; }
    };
    on('#accRefresh', 'click', () => reloadAndRender('访问控制数据已刷新', true));
    on('#accTabRules', 'click', () => { accState.tab = 'rules'; renderAccessControl(); });
    on('#accTabLogs', 'click', async () => {
      accState.tab = 'logs';
      if(!accState.loaded) await accLoad(true);
      if(typeof curPage !== 'undefined' && curPage === 'access') renderAccessControl();
    });
    /* 规则列表交互 */
    const rulesTable = sec.querySelector('[data-rrid], table');
    if(rulesTable){
      rulesTable.addEventListener('click', async e => {
        const editBtn = e.target.closest('[data-rr-edit]');
        const delBtn = e.target.closest('[data-rr-del]');
        const togBtn = e.target.closest('[data-rr-toggle]');
        const row = e.target.closest('[data-rrid]');
        if(delBtn){
          e.stopPropagation();
          if(accState.busy) return;
          const r = accState.rules.find(x => x && x.id === delBtn.dataset.rrDel);
          if(!r) return;
          if(!confirm('确定删除限流规则「' + r.name + '」？删除后最多 3 秒内生效。')) return;
          accState.busy = true;
          try{
            await GwApi.deleteRateRule(r.id);
            toast('已删除限流规则「' + r.name + '」');
            if(accState.form && accState.form.id === r.id) accState.form = accBlankForm();
            accState.loaded = false;
            await accLoad(true);
            renderAccessControl();
          }catch(err){ toast('删除限流规则失败：' + ((err && err.message) || '未知错误')); }
          finally{ accState.busy = false; }
          return;
        }
        if(togBtn){
          e.stopPropagation();
          if(accState.busy) return;
          const r = accState.rules.find(x => x && x.id === togBtn.dataset.rrToggle);
          if(!r) return;
          accState.busy = true;
          try{
            const body = { name: r.name, path: r.path, method: r.method, limitPerMinute: r.limitPerMinute, limitPerHour: r.limitPerHour, burst: r.burst || 0, enabled: r.enabled === false };
            await GwApi.updateRateRule(r.id, body);
            toast('已' + (r.enabled === false ? '启用' : '停用') + '限流规则「' + r.name + '」');
            accState.loaded = false;
            await accLoad(true);
            renderAccessControl();
          }catch(err){ toast('切换限流规则状态失败：' + ((err && err.message) || '未知错误')); }
          finally{ accState.busy = false; }
          return;
        }
        const id = editBtn ? editBtn.dataset.rrEdit : (row ? row.dataset.rrid : '');
        if(!id) return;
        const r = accState.rules.find(x => x && x.id === id);
        if(!r) return;
        if(!accConfirmDiscard('切换规则')) return;
        accState.form = accFormFromRule(r);
        renderAccessControl();
      });
    }
    on('#accCancel', 'click', () => { accState.form = accBlankForm(); renderAccessControl(); });
    on('#accSave', 'click', async () => {
      if(accState.busy) return;
      const val = id => String((sec.querySelector('#' + id) || {}).value || '').trim();
      const name = val('accName'), path = val('accPath'), method = val('accMethod') || '*';
      const pm = Number(val('accPerMin')), ph = Number(val('accPerHour')), burstRaw = val('accBurst');
      const burst = burstRaw === '' ? 0 : Number(burstRaw);
      const enabled = val('accEnabled') === '1';
      if(!name){ toast('请填写规则名称'); return; }
      if(!path.startsWith('/')){ toast('路径必须以 / 开头'); return; }
      if(!Number.isInteger(pm) || pm < 1){ toast('每分钟限额必须是 >=1 的整数'); return; }
      if(!Number.isInteger(ph) || ph < 1){ toast('每小时限额必须是 >=1 的整数'); return; }
      if(!Number.isInteger(burst) || burst < 0){ toast('突发余量必须是 >=0 的整数'); return; }
      const payload = { name: name, path: path, method: method, limitPerMinute: pm, limitPerHour: ph, burst: burst, enabled: enabled };
      const id = accState.form && accState.form.id ? accState.form.id : '';
      accState.busy = true;
      const btn = sec.querySelector('#accSave'); if(btn){ btn.disabled = true; btn.textContent = '保存中…'; }
      try{
        let saved;
        if(id){ saved = await GwApi.updateRateRule(id, payload); toast('已保存限流规则「' + name + '」'); }
        else { saved = await GwApi.createRateRule(payload); toast('已创建限流规则「' + name + '」'); }
        accState.form = saved && saved.id ? accFormFromRule(saved) : accBlankForm();
        accState.loaded = false;
        await accLoad(true);
        renderAccessControl();
      }catch(err){
        toast((id ? '保存限流规则失败：' : '创建限流规则失败：') + ((err && err.message) || '未知错误'));
        if(btn && document.body.contains(btn)){ btn.disabled = false; btn.textContent = id ? '保存修改' : '创建规则'; }
      }finally{ accState.busy = false; }
    });
    /* 日志筛选 */
    on('#accLogQ', 'input', e => { accState.logQ = e.target.value || ''; accRefreshLogsDom(); });
    on('#accLogLimited', 'change', e => { accState.logLimited = !!e.target.checked; accRefreshLogsDom(); });
    on('#accLogLimit', 'change', async e => {
      accState.logLimit = Number(e.target.value) || 100;
      await reloadAndRender('访问日志已刷新', true);
    });
    on('#accLogRefresh', 'click', () => reloadAndRender('访问日志与统计已刷新', true));
  }

  window.resetGovernanceState = function(){
    accState.accSeq = (accState.accSeq || 0) + 1;
    accState.rules = []; accState.logs = []; accState.stats = null; accState.loaded = false; accState.loading = false; accState.error = ''; accState.form = null; accState.busy = false;
    accState.tab = 'rules'; accState.logLimit = 100; accState.logQ = ''; accState.logLimited = false;
  };
  window.renderAccessControl = renderAccessControl;
})();
