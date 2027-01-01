/* 登录层（仅 live 模式）：对接后端 POST /api/auth/login（签发 HttpOnly 会话 Cookie + CSRF Token）
   与 GET /api/auth/whoami（Cookie 会话恢复登录态）。
   mock 模式不显示、不发起任何网络请求；帮助「双击 workbench-ui.html」保持原样可用。 */
(function(){
  'use strict';
  const mask = document.getElementById('loginMask');
  const form = document.getElementById('loginForm');
  const userEl = document.getElementById('loginUser');
  const passEl = document.getElementById('loginPass');
  const errEl = document.getElementById('loginErr');
  const btn = document.getElementById('loginBtn');
  const subEl = document.getElementById('loginSub');
  const outBtn = document.getElementById('btnLogout');
  const LOGOUT_NOTICE_KEY = 'gwLogoutNotice';

  if(!mask || !form) return;

  function isLive(){ return typeof GwApi !== 'undefined' && GwApi.mode === 'live'; }
  function setErr(msg){ if(!errEl) return; errEl.textContent = msg || ''; errEl.hidden = !msg; }

  function show(reason){
    if(!isLive()) return;
    if(outBtn) outBtn.hidden = true;
    if(subEl) subEl.textContent = reason || '请登录后操作网关';
    mask.hidden = false;
    mask.setAttribute('aria-hidden', 'false');
    setErr('');
    setTimeout(() => {
      try{ if(userEl && !userEl.value) userEl.focus(); else if(passEl) passEl.focus(); }catch(e){}
    }, 0);
  }

  function hide(){
    mask.hidden = true;
    mask.setAttribute('aria-hidden', 'true');
    if(outBtn) outBtn.hidden = false;
    if(passEl) passEl.value = '';
    setErr('');
  }

  async function submit(e){
    e.preventDefault();
    const u = String(userEl && userEl.value || '').trim();
    const p = String(passEl && passEl.value || '');
    if(!u){ setErr('请输入用户名'); if(userEl) userEl.focus(); return; }
    if(!p){ setErr('请输入密码'); if(passEl) passEl.focus(); return; }
    btn.disabled = true;
    btn.textContent = '登录中…';
    setErr('');
    try{
      await GwApi.login(u, p);
      hide();
      // Step 3 的 live-bridge 监听该事件后拉取配置/状态；当前先广播，便于扩展与验收
      window.dispatchEvent(new CustomEvent('gw:login', { detail:{ username: u } }));
    }catch(err){
      setErr((err && err.message) || '登录失败');
      try{ if(passEl) passEl.focus(); }catch(e2){}
    }finally{
      btn.disabled = false;
      btn.textContent = '登录';
    }
  }

  async function logout(){
    if(typeof gwConfirmPageLeave === 'function'){
      const ok = await gwConfirmPageLeave('退出登录', {okText:'仍然退出', cancelText:'留在页面'});
      if(!ok) return false;
    }
    try{
      await GwApi.logout();
    }catch(e){
      /* 服务端会话未注销时不能假装已退出：保留会话并提示，允许重试 */
      const msg = (e && e.message) || '未知错误';
      if(typeof toast === 'function') toast('退出登录失败：' + msg);
      else setErr('退出登录失败：' + msg);
      return false;
    }
    /* 退出登录必须终止已在线的实时 / 日志 WS 并清空内存模型与 DOM：
       通知 live-bridge 先 teardown，再刷新到干净登录页，避免旧连接继续推送、
       或共享终端上仍残留已加载的配置 / 实时数据。 */
    try{ window.dispatchEvent(new CustomEvent('gw:logout')); }catch(e){}
    try{ sessionStorage.setItem(LOGOUT_NOTICE_KEY, '已退出登录，请重新登录'); }catch(e){}
    if(outBtn) outBtn.disabled = true;
    try{ location.reload(); }catch(e){ show('已退出登录，请重新登录'); }
    return true;
  }

  form.addEventListener('submit', submit);
  if(outBtn) outBtn.addEventListener('click', logout);
  let booting = false;
  const RELOAD_GUARD_KEY = 'gwAuthReloadAt';
  window.addEventListener('gw:unauthorized', () => {
    /* boot 的 whoami 探测本身会收到 401：此时只由 boot catch 显示登录层，不能 reload，
       否则未登录 / 刷新后无会话会陷入无限刷新循环。 */
    if(isLive() && mask.hidden && !booting){
      const msg = '登录已过期或凭证无效，请重新登录';
      show(msg);
      /* 会话失效时 live-bridge 已清内存模型/缓存/定时器；这里再整页刷新以清除残留 DOM，
         刷新后无会话会停在登录层，避免共享终端读懂上一位管理员的页面内容。 */
      try{ sessionStorage.setItem(LOGOUT_NOTICE_KEY, msg); }catch(e){}
      /* 若 whoami 成功但其他接口仍持续 401，刷新会再次进入本分支：用时间窗退避避免整页无限刷新 */
      let lastReload = 0;
      try{ lastReload = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || 0) || 0; }catch(e){}
      if(Date.now() - lastReload > 5000){
        try{ sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now())); }catch(e){}
        try{ location.reload(); }catch(e){}
      }
    }
  });

  async function boot(){
    if(!isLive()) return;
    booting = true;
    let notice = '';
    try{
      notice = sessionStorage.getItem(LOGOUT_NOTICE_KEY) || '';
      if(notice) sessionStorage.removeItem(LOGOUT_NOTICE_KEY);
    }catch(e){}
    /* 页面刷新后浏览器会自动携带 HttpOnly 会话 Cookie：直接 whoami 验证并恢复登录态 */
    try{
      await GwApi.whoami();
      if(outBtn) outBtn.hidden = false;
      window.dispatchEvent(new CustomEvent('gw:login', { detail:{ username:'' } }));
    }catch(err){
      show(notice || '请登录后操作网关');
    }finally{
      booting = false;
    }
  }

  window.GwAuth = { show: show, hide: hide, logout: logout };
  /* 必须等所有脚本（尤其 live-bridge.js）执行完再触发登录态检查：
     否则 whoami 若在后续脚本加载期间返回，gw:login 事件会早于监听器注册而丢失，
     导致实时模式留在初始演示模型上（刷新后偶发「变成另一个页面」）。 */
  /* readyState 为 interactive（DOMContentLoaded 已触发）时也必须立即启动，不能只判断 complete */
  if(document.readyState !== 'loading') boot();
  else document.addEventListener('DOMContentLoaded', boot, { once: true });
})();
