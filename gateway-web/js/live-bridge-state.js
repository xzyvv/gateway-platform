/* live 适配桥共享状态（拆分自 live-bridge.js）：各模块与主文件共享同一 state 引用 */
(function(){
  'use strict';
  if(typeof GwApi === 'undefined') return;
  window.__GwLiveState = {
    ready: false,
    bootRevealed: false,        /* 首屏启动遮罩是否已揭开；未揭开前任何初始化异常都必须回落到失败提示，不能永久卡遮罩 */
    pulling: null,
    pullQueued: false,
    ws: null,
    pollTimer: 0,
    pointIndex: new Map(),      /* point_id -> { devKey, i } */
    status: null,
    overviewTimer: 0,
    lastPullAt: 0,
    remoteCfg: null,            /* 最近一次 GET /api/config 的原始配置（保留未映射字段/脱敏占位） */
    remotePointIds: new Set(),  /* 后端 config.points 里存在的点位（直配点位） */
    protocolCaps: {},           /* 协议 code -> capabilities（来自 GET /api/protocols） */
    expandedIds: new Set(),     /* 模板展开点位（不在 config.points 中，只读） */
    templateNames: [],
    remoteTemplates: [],
    templateRawById: new Map(), /* 前端模板 id -> 后端原始 DeviceTemplate（保存时合并保留未映射字段） */
    pushTimer: 0,
    pushing: null,
    pushQueued: false,
    pushFailed: false,
    pushError: '',              /* 最近一次保存失败的原始原因（徽标 title 常驻，点击徽标可重试） */
    /* Step 5：运行操作 / 日志 / 系统信息 */
    pausedBuses: new Set(),
    logConn: null,
    logTailLoading: false,
    logPendingLines: [],
    sysCache: {
      version: null, ntp: null, diag: null, status: null, stats: null, whoami: null, archives: null,
      config: null, certs: null, watchdogServices: null, watchdogEvents: null, health: null, diskHistory: null, failed: [], at: 0
    },
    /* P1：虚拟点位（后端 /api/point-tools/virtual）/ 概览诊断统计 / 写弹窗状态 */
    virtualPoints: new Map(),
    overviewCache: { stats: null, busLoad: null, health: null, trend: null, at: 0, attemptedAt: 0, failed: false },
    overviewLoading: null,
    writeTargets: [],
    writeBound: false,
    writePending: null,         /* 未完结写入的幂等键：相同 writes+operator 重试时复用，避免重复下发 */
    writeGen: 0,
    /* A1-A5：调试读防抖限流（同总线同时 1 个、间隔 >=1s、连续点击合并为最后一次）与总线负载缓存 */
    debugRead: { running: [], queue: [], timer: 0, lastStartAt: new Map() },
    busLoadCache: { at: 0, list: null, loading: null },
    toolsSelectedIds: [],
    sessionGen: 0
  };
})();