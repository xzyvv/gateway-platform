
/* 启动路由页必须在 cfgLoad/cfgReRender 之前读取：cfgReRender 会调用 switchPage 并同步地址栏，
   若之后再读 ?page= 可能被同页同步覆盖掉（例如 ?page=overview 被清掉） */
let previewPage = '';
try{
  const __bootSearch = new URLSearchParams(location.search);
  previewPage = __bootSearch.get('page') || '';
}catch(e){}
const __gwBootPage = (typeof gwRoutePageFromUrl === 'function')
  ? gwRoutePageFromUrl()
  : (previewPage && typeof isKnownPage === 'function' && isKnownPage(previewPage) ? previewPage : 'workbench');

/* 本地快照恢复：先把上次的配置装回模型，再重建界面。
   必须放在所有模块初次渲染之后（本文件最后加载），否则界面还是演示数据。
   live 模式不恢复本地业务快照，改由 live-bridge.js 从网关后端拉取真实配置。 */
const __gwLive = (typeof GwApi !== 'undefined' && GwApi.mode === 'live');
if(!__gwLive && typeof cfgLoad === 'function'){
  try{
    if(cfgLoad()) cfgReRender();
  }catch(err){
    /* 本地快照异常不能让启动中断：清掉坏快照，继续走默认演示数据 */
    try{ if(typeof cfgClear === 'function') cfgClear(); }catch(_e){}
    try{ console.error('恢复本地配置失败，已回退默认配置：', err); }catch(_e){}
  }
}
/* 首屏默认选中上次 / 第一台设备：打开工作台就能看到测点表，不落在空态 */
if(typeof initPointHome === 'function') initPointHome();
/* 系统配置里的「日志级别」是日志面板的显示下限：快照恢复后按新级别重排一次 */
if(typeof applySysEffects === 'function') applySysEffects();

/* 预览入口：?page=overview|forward|toolbox|system 可直接进入对应功能页
   老浏览器缺少 URLSearchParams 时不能让启动脚本直接抛错，退化为无入口参数 */
let __gwSearch = null;
try{ __gwSearch = new URLSearchParams(location.search); }catch(e){}
/* 逃生口：?reset=1 清掉本地快照、回到演示数据（配置改坏时不用手动清浏览器存储） */
const __gwReset = __gwSearch ? (__gwSearch.get('reset') === '1') : false;
if(__gwReset && typeof cfgClear === 'function'){
  cfgClear();
  /* 只去掉 reset 参数，保留 ?api=mock&page=... 等入口参数，避免重置后意外跳到实时登录页 */
  try{
    const u = new URL(location.href);
    u.searchParams.delete('reset');
    location.replace(u.pathname + u.search + u.hash);
  }catch(e){ location.replace(location.pathname); }
}
if(!__gwReset && __gwBootPage && typeof switchPage === 'function') switchPage(__gwBootPage, { replace:true });
/* API / repository / realtime 适配层初始化：默认 mock，不发起网络请求；在 <html data-api-mode> 留下当前模式 */
if(typeof GwRepo !== 'undefined' && typeof GwRepo.bootstrap === 'function') GwRepo.bootstrap();

/* 报警事件不依赖当前页面：每 5 秒同步一次状态机，停在南向配置页也能收到界面告警、写报警日志。
   只有状态真的翻转（emitted > 0）才刷新视图，避免空转重绘；
   报警页只在没有未保存修改时刷新，防止把用户正在编辑的表单冲掉。 */
setInterval(() => {
  if(typeof alarmSyncEvents !== 'function') return;
  if(document.visibilityState !== 'visible') return;
  const emitted = alarmSyncEvents();
  if(!emitted) return;
  if(curPage === 'overview' && typeof renderOverview === 'function') renderOverview();
  else if(curPage === 'alarm' && typeof renderAlarm === 'function'
    && typeof alarmDirty === 'function' && !alarmDirty()) renderAlarm();
}, 5000);
