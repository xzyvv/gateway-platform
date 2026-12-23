/* ===== P3：数据质量规则 + 访问控制（限流规则 / 访问日志 / 统计） =====
   两种模式均显示入口：
   - live：所有读写操作真实调用后端并反馈结果，失败不伪造成功；
   - mock：不落盘、不伪造规则，展示能力说明与「切换到实时模式」引导。 */
(function(){
  'use strict';

  function qrIsLive(){ return typeof GwApi !== 'undefined' && GwApi.mode === 'live'; }
  function govCanQuery(){ return qrIsLive() && !!(typeof GwApi !== 'undefined' && GwApi.isAuthenticated); }
  function govEsc(v){ return escHtml(v == null ? '' : String(v)); }
  /* mock 模式占位视图共用：说明为何需要实时模式 + 切换引导（不提供假保存表单） */
  function govMockNoticeHtml(kind){
    const q = kind === 'quality';
    const meta = q ? {
      crumb: '网关 / 数据质量',
      title: '质量规则',
      sub: '在数据进入处理管道出口前判定质量：命中后降级为指定质量码并写入 quality_reason；保存后立即热重装规则快照（无需重启）。',
      why: '质量规则由网关后端的处理管道实时执行（GET/POST/PUT/DELETE /api/quality/rules），规则保存后立即热重装到处理管道，因此必须有真实后端才能配置与验证。',
      items: [
        'range：数值超出 [min, max] 时降级为指定质量码',
        'rate：与同点位上次采样相比变化量超过 maxRate 时降级',
        'nan：非有限值（NaN / ±Inf）降级',
        '支持启用 / 停用 / 编辑 / 删除，变更即时生效并落审计'
      ],
      hint: '当前为离线演示（mock）模式，不连接网关，也没有处理管道可执行规则，因此此处不提供可编辑表单（避免假保存）。'
    } : {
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
  function govNumOrNull(v){
    const t = String(v == null ? '' : v).trim();
    if(t === '') return null;
    const n = Number(t);
    return isFinite(n) ? n : NaN;
  }
  function govPage(name){ return document.querySelector('.fp[data-fp="' + name + '"]'); }

  /* ==================== 数据质量规则 ==================== */
  const qrState = { rules: [], loaded: false, loading: false, error: '', sel: '', form: null, busy: false };
  function qrBlankForm(){
    return { id: '', name: '', condition: 'range', min: '', max: '', maxRate: '', resultQuality: 'bad', enabled: true };
  }
  function qrFormFromRule(r){
    return {
      id: r.id || '', name: r.name || '', condition: r.condition || 'range',
      min: r.min === null || r.min === undefined ? '' : String(r.min),
      max: r.max === null || r.max === undefined ? '' : String(r.max),
      maxRate: r.maxRate === null || r.maxRate === undefined ? '' : String(r.maxRate),
      resultQuality: r.resultQuality || 'bad', enabled: r.enabled !== false
    };
  }
  async function qrLoad(){
    if(!qrIsLive()){ qrState.error = '实时模式不可用'; qrState.loaded = true; return; }
    /* 未登录不发起请求；登录后的 pullAll 重绘会重新进入加载分支 */
    if(!govCanQuery()){ qrState.error = ''; qrState.loading = false; return; }
    /* 请求序号：变更成功后发起的新刷新会使旧刷新响应失效，避免旧快照覆盖最新列表 */
    qrState.qrSeq = (qrState.qrSeq || 0) + 1;
    const seq = qrState.qrSeq;
    qrState.loading = true;
    const prevRules = qrState.rules;
    try{
      const list = await GwApi.getQualityRules();
      if(seq !== qrState.qrSeq) return;
      qrState.rules = Array.isArray(list) ? list : [];
      qrState.error = '';
    }catch(e){
      if(seq !== qrState.qrSeq) return;
      /* 瞬态失败保留上次成功数据，只标记错误供用户重试 */
      qrState.error = (e && e.message) || '加载质量规则失败';
      qrState.rules = prevRules;
    }finally{
      if(seq === qrState.qrSeq){
        qrState.loading = false;
        qrState.loaded = true;
      }
    }
  }
  function qrCondDesc(r){
    if(r.condition === 'range') return '取值范围 [' + (r.min ?? '—') + ', ' + (r.max ?? '—') + ']';
    if(r.condition === 'rate') return '变化率 |Δ| > ' + (r.maxRate ?? '—');
    if(r.condition === 'nan') return '非有限值（NaN/±Inf）';
    return String(r.condition || '—') + '（历史规则，不生效）';
  }
  function qrSyncDraftFromDom(){
    const sec = govPage('quality'); if(!sec || !qrState.form) return;
    const val = id => { const el = sec.querySelector('#' + id); return el ? el.value : null; };
    const f = qrState.form;
    const name = val('qrName'); if(name !== null) f.name = name;
    const cond = val('qrCondition'); if(cond !== null) f.condition = cond;
    const min = val('qrMin'); if(min !== null) f.min = min;
    const max = val('qrMax'); if(max !== null) f.max = max;
    const mr = val('qrMaxRate'); if(mr !== null) f.maxRate = mr;
    const rq = val('qrResult'); if(rq !== null) f.resultQuality = rq;
    const en = val('qrEnabled'); if(en !== null) f.enabled = en === '1';
  }
  function qrFormIsDirty(){
    const f = qrState.form; if(!f) return false;
    const base = f.id ? (qrState.rules.find(r => r && r.id === f.id) ? qrFormFromRule(qrState.rules.find(r => r && r.id === f.id)) : qrBlankForm()) : qrBlankForm();
    return Object.keys(base).some(k => String(f[k] ?? '') !== String(base[k] ?? ''));
  }
  function qrConfirmDiscard(action){
    if(!qrFormIsDirty()) return true;
    return confirm('当前质量规则有未保存的修改，' + (action || '切换') + '后将丢失，确定继续？');
  }
  function renderQualityRules(){
    const sec = govPage('quality');
    if(!sec) return;
    const wrap = sec.querySelector('.fp-wrap');
    if(!wrap) return;
    if(!qrIsLive()){
      wrap.innerHTML = govMockNoticeHtml('quality');
      bindGovGoLive(sec);
      return;
    }
    if(!govCanQuery()){
      wrap.innerHTML = '<div class="fp-head"><div><div class="fp-crumb">网关 / 数据质量</div><h1>质量规则</h1><div class="fp-sub">请先登录后查看质量规则</div></div></div><div class="fp-empty">登录后将自动加载质量规则</div>';
      return;
    }
    if(!qrState.loaded && !qrState.loading){
      wrap.innerHTML = '<div class="fp-head"><div><div class="fp-crumb">网关 / 数据质量</div><h1>质量规则</h1><div class="fp-sub">正在加载质量规则…</div></div></div><div class="fp-empty">正在读取 /api/quality/rules …</div>';
      qrLoad().then(() => { if(typeof curPage !== 'undefined' && curPage === 'quality') renderQualityRules(); });
      return;
    }
    if(!qrState.form) qrState.form = qrBlankForm();
    const f = qrState.form;
    const enabledN = qrState.rules.filter(r => r && r.enabled).length;
    const rangeN = qrState.rules.filter(r => r && r.condition === 'range').length;
    const rateN = qrState.rules.filter(r => r && r.condition === 'rate').length;
    const nanN = qrState.rules.filter(r => r && r.condition === 'nan').length;
    const editing = !!f.id;
    const rows = qrState.rules.map(r => {
      const on = r.id === f.id;
      const badge = r.enabled ? '<span class="tag gw-c-green">启用</span>' : '<span class="tag">停用</span>';
      return `<tr data-qrid="${govEsc(r.id)}" class="${on ? 'row-sel gw-row-active' : 'gw-row-click'}">
        <td><b>${govEsc(r.name)}</b><div class="hint mono">${govEsc(r.id)}</div></td>
        <td>${badge}</td>
        <td><span class="tag">${govEsc(r.condition)}</span> ${govEsc(qrCondDesc(r))}</td>
        <td>${govEsc(r.resultQuality)}</td>
        <td class="gw-nowrap">${govEsc(govFmtTs(r.updatedAt || r.createdAt))}</td>
        <td class="gw-nowrap">
          <button class="btn-light" type="button" data-qr-edit="${govEsc(r.id)}">编辑</button>
          <button class="btn-light" type="button" data-qr-toggle="${govEsc(r.id)}">${r.enabled ? '停用' : '启用'}</button>
          <button class="btn-light danger" type="button" data-qr-del="${govEsc(r.id)}">删除</button>
        </td></tr>`;
    }).join('');
    wrap.innerHTML = `
      <div class="fp-head">
        <div>
          <div class="fp-crumb">网关 / 数据质量</div>
          <h1>质量规则</h1>
          <div class="fp-sub">在数据进入处理管道出口前判定质量：命中后降级为指定质量码并写入 quality_reason；保存后立即热重装规则快照（无需重启）。</div>
        </div>
        <div class="fp-actions">
          <span class="fp-stamp">${qrState.error ? ('加载异常：' + govEsc(qrState.error)) : ('共 ' + qrState.rules.length + ' 条规则 · 启用 ' + enabledN)}</span>
          <button class="btn-light" id="qrRefresh" type="button" title="重新读取 /api/quality/rules"><svg class="icon"><use href="#i-activity"/></svg>刷新</button>
          <button class="btn-light pri" id="qrNew" type="button"><svg class="icon"><use href="#i-plus"/></svg>新建规则</button>
        </div>
      </div>
      <div class="pt-cards gw-mb10">
        <div class="pt-card"><div class="pc-k">规则总数</div><div class="pc-v">${qrState.rules.length}<small>条</small></div></div>
        <div class="pt-card"><div class="pc-k">已启用</div><div class="pc-v">${enabledN}<small>条</small></div></div>
        <div class="pt-card"><div class="pc-k">取值范围 range</div><div class="pc-v">${rangeN}<small>条</small></div></div>
        <div class="pt-card"><div class="pc-k">变化率 rate</div><div class="pc-v">${rateN}<small>条</small></div></div>
        <div class="pt-card"><div class="pc-k">非有限值 nan</div><div class="pc-v">${nanN}<small>条</small></div></div>
      </div>
      <div class="fp-split s-340">
        <div class="fp-card">
          <div class="fp-card-head"><h3>规则列表</h3><div class="sp"><span class="hint">点击行或「编辑」修改</span></div></div>
          <div class="fp-tbl-scroll gw-maxh-rail">
            <table class="fp-table">
              <thead><tr><th>名称</th><th>状态</th><th>条件</th><th>降级为</th><th>更新时间</th><th>操作</th></tr></thead>
              <tbody>${rows || '<tr><td colspan="6"><div class="fp-empty">暂无质量规则。点击右上角「新建规则」创建 range / rate / nan 规则。</div></td></tr>'}</tbody>
            </table>
          </div>
        </div>
        <div class="fp-card">
          <div class="fp-card-head"><h3>${editing ? '编辑规则' : '新建规则'}</h3><div class="sp"><span class="hint">${editing ? ('ID ' + govEsc(f.id)) : 'POST /api/quality/rules'}</span></div></div>
          <div class="fp-form">
            <div class="fp-frow">
              <div class="fld"><label>规则名称（必填，≤64 字符）</label><input id="qrName" value="${govEsc(f.name)}" placeholder="如 电压越限" maxlength="64" /></div>
              <div class="fld"><label>启用</label><select id="qrEnabled"><option value="1"${f.enabled ? ' selected' : ''}>启用</option><option value="0"${f.enabled ? '' : ' selected'}>停用</option></select></div>
            </div>
            <div class="fp-frow">
              <div class="fld"><label>检查条件</label><select id="qrCondition">
                <option value="range"${f.condition === 'range' ? ' selected' : ''}>range · 取值范围</option>
                <option value="rate"${f.condition === 'rate' ? ' selected' : ''}>rate · 变化率</option>
                <option value="nan"${f.condition === 'nan' ? ' selected' : ''}>nan · 非有限值</option>
              </select></div>
              <div class="fld"><label>命中后质量码</label><select id="qrResult">
                <option value="bad"${f.resultQuality === 'bad' ? ' selected' : ''}>bad · 坏值</option>
                <option value="uncertain"${f.resultQuality === 'uncertain' ? ' selected' : ''}>uncertain · 可疑</option>
                <option value="good"${f.resultQuality === 'good' ? ' selected' : ''}>good · 正常</option>
                <option value="old"${f.resultQuality === 'old' ? ' selected' : ''}>old · 旧值（降级为 uncertain）</option>
              </select></div>
            </div>
            <div class="fp-frow" id="qrRangeRow">
              <div class="fld"><label>下限 min</label><input id="qrMin" value="${govEsc(f.min)}" inputmode="decimal" placeholder="如 0" /></div>
              <div class="fld"><label>上限 max</label><input id="qrMax" value="${govEsc(f.max)}" inputmode="decimal" placeholder="如 1000" /></div>
            </div>
            <div class="fp-frow" id="qrRateRow">
              <div class="fld"><label>最大绝对变化 maxRate（与同点位上次采样比较）</label><input id="qrMaxRate" value="${govEsc(f.maxRate)}" inputmode="decimal" placeholder="如 50" /></div>
            </div>
            <div class="fp-hint">规则为<b>全局规则</b>（不按点位过滤），仅对当前质量为 Good 的数据点判定；多规则按列表顺序匹配，首条命中即生效。后端已拒绝 stale 条件（超时由调度器判定）。</div>
            <div class="gw-row">
              <button class="btn-light pri" id="qrSave" type="button">${editing ? '保存修改' : '创建规则'}</button>
              <button class="btn-light" id="qrCancel" type="button">${editing ? '取消编辑' : '清空表单'}</button>
            </div>
          </div>
        </div>
      </div>`;
    wrap.oninput = qrSyncDraftFromDom;
    wrap.onchange = qrSyncDraftFromDom;
    qrBind();
  }
  function qrSyncCondition(){
    const sec = govPage('quality'); if(!sec) return;
    const cond = (sec.querySelector('#qrCondition') || {}).value || 'range';
    const rr = sec.querySelector('#qrRangeRow'), tr = sec.querySelector('#qrRateRow');
    if(rr) rr.style.display = cond === 'range' ? '' : 'none';
    if(tr) tr.style.display = cond === 'rate' ? '' : 'none';
  }
  function qrBind(){
    const sec = govPage('quality'); if(!sec) return;
    qrSyncCondition();
    const on = (sel, ev, fn) => { const el = sec.querySelector(sel); if(el) el.addEventListener(ev, fn); };
    on('#qrRefresh', 'click', async () => {
      if(qrState.busy) return;
      await qrLoad();
      if(typeof curPage !== 'undefined' && curPage === 'quality') renderQualityRules();
      toast(qrState.error ? ('刷新失败：' + qrState.error) : '质量规则已刷新');
    });
    on('#qrNew', 'click', () => { if(!qrConfirmDiscard('新建规则')) return; qrState.form = qrBlankForm(); renderQualityRules(); });
    on('#qrCondition', 'change', qrSyncCondition);
    on('#qrCancel', 'click', () => { qrState.form = qrBlankForm(); renderQualityRules(); });
    const list = sec.querySelector('table');
    if(list) list.addEventListener('click', async e => {
      const editBtn = e.target.closest('[data-qr-edit]');
      const delBtn = e.target.closest('[data-qr-del]');
      const togBtn = e.target.closest('[data-qr-toggle]');
      const row = e.target.closest('[data-qrid]');
      if(delBtn){
        e.stopPropagation();
        if(qrState.busy) return;
        const r = qrState.rules.find(x => x && x.id === delBtn.dataset.qrDel);
        if(!r) return;
        if(!confirm('确定删除质量规则「' + r.name + '」？删除后立即从处理管道卸载。')) return;
        qrState.busy = true;
        try{
          await GwApi.deleteQualityRule(r.id);
          toast('已删除质量规则「' + r.name + '」');
          if(qrState.form && qrState.form.id === r.id) qrState.form = qrBlankForm();
          qrState.loaded = false;
          await qrLoad();
          renderQualityRules();
        }catch(err){ toast('删除质量规则失败：' + ((err && err.message) || '未知错误')); }
        finally{ qrState.busy = false; }
        return;
      }
      if(togBtn){
        e.stopPropagation();
        if(qrState.busy) return;
        const r = qrState.rules.find(x => x && x.id === togBtn.dataset.qrToggle);
        if(!r) return;
        qrState.busy = true;
        try{
          await GwApi.updateQualityRule(r.id, { enabled: r.enabled === false });
          toast('已' + (r.enabled === false ? '启用' : '停用') + '质量规则「' + r.name + '」');
          qrState.loaded = false;
          await qrLoad();
          renderQualityRules();
        }catch(err){ toast('切换规则状态失败：' + ((err && err.message) || '未知错误')); }
        finally{ qrState.busy = false; }
        return;
      }
      const id = editBtn ? editBtn.dataset.qrEdit : (row ? row.dataset.qrid : '');
      if(!id) return;
      const r = qrState.rules.find(x => x && x.id === id);
      if(!r) return;
      if(!qrConfirmDiscard('切换规则')) return;
      qrState.form = qrFormFromRule(r);
      renderQualityRules();
    });
    on('#qrSave', 'click', async () => {
      if(qrState.busy) return;
      const val = id => String((sec.querySelector('#' + id) || {}).value || '').trim();
      const name = val('qrName');
      const condition = val('qrCondition') || 'range';
      const resultQuality = val('qrResult') || 'bad';
      const enabled = val('qrEnabled') === '1';
      if(!name){ toast('请填写规则名称'); return; }
      const payload = { name: name, condition: condition, resultQuality: resultQuality, enabled: enabled };
      if(condition === 'range'){
        const min = govNumOrNull(val('qrMin')), max = govNumOrNull(val('qrMax'));
        if(min === null || max === null || Number.isNaN(min) || Number.isNaN(max)){ toast('range 规则必须填写有限的 min 与 max'); return; }
        if(min > max){ toast('min 不能大于 max'); return; }
        payload.min = min; payload.max = max;
      }else if(condition === 'rate'){
        const mr = govNumOrNull(val('qrMaxRate'));
        if(mr === null || Number.isNaN(mr) || mr < 0){ toast('rate 规则必须填写 >= 0 的 maxRate'); return; }
        payload.maxRate = mr;
      }
      const id = qrState.form && qrState.form.id ? qrState.form.id : '';
      qrState.busy = true;
      const btn = sec.querySelector('#qrSave'); if(btn){ btn.disabled = true; btn.textContent = '保存中…'; }
      try{
        if(id){
          const updated = await GwApi.updateQualityRule(id, payload);
          qrState.form = updated && updated.id ? qrFormFromRule(updated) : Object.assign({}, qrFormFromRule(qrState.form), payload);
          toast('已保存质量规则「' + name + '」');
        }else{
          const created = await GwApi.createQualityRule(payload);
          toast('已创建质量规则「' + name + '」');
          qrState.form = created && created.id ? qrFormFromRule(created) : qrBlankForm();
        }
        qrState.loaded = false;
        await qrLoad();
        renderQualityRules();
      }catch(err){
        toast((id ? '保存质量规则失败：' : '创建质量规则失败：') + ((err && err.message) || '未知错误'));
        if(btn && document.body.contains(btn)){ btn.disabled = false; btn.textContent = id ? '保存修改' : '创建规则'; }
      }finally{ qrState.busy = false; }
    });
  }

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
    if(!qrIsLive()){ accState.error = '实时模式不可用'; accState.loaded = true; return; }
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
    if(!qrIsLive()){
      wrap.innerHTML = govMockNoticeHtml('access');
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
    qrState.qrSeq = (qrState.qrSeq || 0) + 1;
    qrState.rules = []; qrState.loaded = false; qrState.loading = false; qrState.error = ''; qrState.sel = ''; qrState.form = null; qrState.busy = false;
    accState.accSeq = (accState.accSeq || 0) + 1;
    accState.rules = []; accState.logs = []; accState.stats = null; accState.loaded = false; accState.loading = false; accState.error = ''; accState.form = null; accState.busy = false;
    accState.tab = 'rules'; accState.logLimit = 100; accState.logQ = ''; accState.logLimited = false;
  };
  window.renderQualityRules = renderQualityRules;
  window.renderAccessControl = renderAccessControl;
})();
