/* 预览入口：?radix=dec 以十进制显示寄存器地址；?modal=... 打开通道/驱动弹窗。
   老浏览器缺少 URLSearchParams 时退化为无预览参数，避免整页启动脚本抛错 */
let previewRadix = '', previewCh = '';
try{
  const qs = new URLSearchParams(location.search);
  previewRadix = qs.get('radix') || '';
  previewCh = qs.get('modal') || '';
}catch(e){}
if(previewRadix === 'dec'){ addrRadix = 'dec'; $('#addrRadix').value = 'dec'; applyAddrRadix(); }
if(previewCh === 'drv' || (previewCh && previewCh.startsWith('drv:'))){
  const key = previewCh === 'drv' ? null : previewCh.slice(4);
  const row = key ? $$('#tree .tree-row.drv').find(d => d.dataset.drv === key) : $('#tree .tree-row.drv');
  if(row) openDrvModal(row);
}else if(previewCh && Object.prototype.hasOwnProperty.call(channelConfigs, previewCh)){
  openChModal($(`#tree .tree-row.ch[data-ch="${previewCh}"]`));
}
/* ============================================================
   ===== 功能页渲染：概览 / 转发配置 / 工具箱 / 系统配置 =====
   四个功能页共用「.fp-*」排版语言，但业务结构、交互与数据各自独立；
   统计口径直接读 deviceMeta / devicePoints，与工作台同源，不另造一份假数据。
   ============================================================ */

/* ---------- 概览 ---------- */
/* 25 个点 = 最近 24 小时；概览默认取最后 13 个点画 12 小时，6h / 24h 由视图切换切片。
   原先是固定 13 个点，只够 12 小时，无法扩展到 24 小时查看。 */
const OV_TREND_RANGES = [6, 12, 24];
let ovTrendRange = 12;
const ovTrend = {
  ok:   [300, 322, 315, 338, 352, 371, 365, 389, 402, 421, 415, 438,
         420, 468, 512, 498, 545, 578, 601, 592, 634, 662, 648, 690, 706],
  retry:[  9,   7,   8,  10,   6,  12,   8,   5,  10,   7,   9,   6,
           8,  11,   6,  14,   9,   7,  12,   5,   9,   6,   8,   4,   6]
};
/* 概览的「今日采集量 / 转发成功率」原先写死在模板里：点「刷新」即使真刷新了，
   这两个数字也不会动 —— 刷新看起来就像空转。改为进模型，刷新时重新采样。 */
const ovLive = {collect:'1.82', success:'99.2', fwQueue:'0', fwRetry:'12'};
/* 概览「刷新」：重新采样运行数据后再渲染，而不是弹一句 toast。
   采样内容与工作台运行态同源：采集成功 / 重试趋势按小幅波动重新生成一次，
   并把「数据截至」时间戳推到当前时刻 —— 点一次就真的看到数字变化。 */
function ovSample(){
  /* 实时模式不生成模拟趋势 / 指标，数据只来自后端 /api/status 与实时流 */
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()) return;
  const jitter = (v, r) => Math.max(0, Math.round(v + (Math.random() * 2 - 1) * r));
  ovTrend.ok = ovTrend.ok.map(v => jitter(v, 18));
  ovTrend.retry = ovTrend.retry.map(v => jitter(v, 3));
  ovLive.collect = (Number(ovLive.collect) + jitter(0.05, 0.03)).toFixed(2);
  ovLive.success = Math.min(100, Math.max(90, Number(ovLive.success) + jitter(0.3, 0.15))).toFixed(1);
  /* 转发队列积压 / 重试次数：与成功率一起模拟，刷新时同样会变，避免「点刷新只有两个数字动」 */
  ovLive.fwQueue = String(Math.max(0, jitter(Number(ovLive.fwQueue), 2)));
  ovLive.fwRetry = String(Math.max(0, jitter(Number(ovLive.fwRetry), 3)));
}
function ovRefresh(){
  if(typeof GwLiveBridge !== 'undefined' && GwLiveBridge.isLive && GwLiveBridge.isLive()){
    const btn = $('#ovRefresh');
    if(btn && btn.disabled) return;
    if(btn){ btn.disabled = true; btn.setAttribute('aria-busy', 'true'); }
    const p = (GwLiveBridge.refreshStatus && GwLiveBridge.refreshStatus()) || Promise.resolve();
    /* 等运行态与采集统计/趋势都返回后再提示结果：统计接口失败时不再谎报「已刷新」 */
    return Promise.resolve(p)
      .then(() => (GwLiveBridge.loadOverviewLive ? GwLiveBridge.loadOverviewLive(true) : null))
      .then(() => {
        const cache = (GwLiveBridge.getOverviewCache && GwLiveBridge.getOverviewCache()) || {};
        renderOverview();
        if(cache.failed) toast('刷新失败：采集统计接口暂不可用，已保留上次数据');
        else toast('已刷新运行概览（实时数据），数据截至 ' + ovNowText());
      })
      .catch(() => { renderOverview(); toast('刷新失败：后端未响应'); })
      .finally(() => { if(btn){ btn.disabled = false; btn.removeAttribute('aria-busy'); } });
  }
  ovSample();
  renderOverview();
  toast('已刷新运行概览，数据截至 ' + ovNowText());
}
$('#ovRefresh').addEventListener('click', ovRefresh);
/* 概览的告警不再用静态数组：数据源收敛到 alarmRules 派生的 alarmTriggerList()（见下方「告警派生状态」） */
