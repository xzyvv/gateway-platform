
/* 本地快照恢复：先把上次的配置装回模型，再重建界面。
   必须放在所有模块初次渲染之后（本文件最后加载），否则界面还是演示数据。
   live 模式不恢复本地业务快照，改由 06-live-bridge.js 从网关后端拉取真实配置。 */
const __gwLive = (typeof GwApi !== 'undefined' && GwApi.mode === 'live');
if(!__gwLive && typeof cfgLoad === 'function' && cfgLoad()) cfgReRender();
/* 首屏默认选中上次 / 第一台设备：打开工作台就能看到测点表，不落在空态 */
if(typeof initPointHome === 'function') initPointHome();
/* 系统配置里的「日志级别」是日志面板的显示下限：快照恢复后按新级别重排一次 */
if(typeof applySysEffects === 'function') applySysEffects();

/* 预览入口：?page=overview|forward|toolbox|quality|access|system 可直接进入对应功能页 */
const previewPage = new URLSearchParams(location.search).get('page');
/* 逃生口：?reset=1 清掉本地快照、回到演示数据（配置改坏时不用手动清浏览器存储） */
if(new URLSearchParams(location.search).get('reset') === '1' && typeof cfgClear === 'function'){
  cfgClear();
  location.replace(location.pathname);
}
if(previewPage && PAGE_INFO[previewPage]) switchPage(previewPage);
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
