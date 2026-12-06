/**
 * 路由定义（Layout 下的全部页面路由）。
 *
 * 命名约定：
 * - 一级路径 = 业务域：overview / devices / points / acquisition / data / uplink / ops / system。
 * - 二级路径 = 视图能力：`/<域>/<能力>`，如 `/system/config`、`/acquisition/console`。
 * - Hub 页的 tab 用 `?tab=<name>` 表达；已下线/已合并页面的旧 path 保留 redirect
 *   别名（兼容旧书签与外部链接），不为仍在线的 tab 另建别名。
 * - `name` 与页面组件名保持一致，便于从路由反查文件。
 * - `title` 放在 `meta` 中（Vue Router 只把 meta 合并进 to.meta），
 *   面包屑（Layout.vue）、document.title（main.ts afterEach）与 admin 守卫均从 meta 读取。
 *
 * ── 新增页面登记清单（防漏项）─────────────────────────────
 *  1. 路由：本文件按业务域登记；若页面是 Hub 内 tab，只需在 Hub 页登记 tab，不新增路由
 *  2. 菜单：views/layout/menu/groups/*.ts 对应组加入口
 *  3. 搜索索引：views/layout/menu/navIndex.ts 加 nav- 项（侧栏搜索可达）
 *  4. Hub 内 tab：在所属 Hub 页（如 ProtocolConsoleHub.vue）的 tabs 数组登记
 * ─────────────────────────────────────────────────────────
 */

import type { RouteRecordRaw } from 'vue-router'
import { legacyRedirect } from '../redirects'

export const routes: RouteRecordRaw[] = [
  // ── 概览 ────────────────────────────────────────
  {
    path: '/overview',
    name: 'Overview',
    component: () => import('@/views/overview/Overview.vue'),
    meta: { title: '运行总览', pageHeader: true },
  },
  {
    path: '/overview/realtime',
    name: 'RealtimeMonitor',
    component: () => import('@/views/overview/RealtimeMonitor.vue'),
    meta: { title: '实时数据' },
  },

  // ── 设备 ────────────────────────────────────────
  {
    path: '/devices',
    name: 'DeviceHub',
    component: () => import('@/views/devices/DeviceHub.vue'),
    // hub: 页面标题由 HubShell 的页签 h1 承担，Layout 不再补 sr-only h1
    meta: { title: '设备管理', hub: true },
  },
  {
    // 原「设备运维」Hub 已并入设备 Hub，健康评分进一步并入设备清单页内切换，
    // 旧地址保留重定向，兼容旧书签与外部链接。
    path: '/devices/ops',
    redirect: legacyRedirect('/devices?tab=devices&sub=health-score'),
  },
  {
    // 原「快速接入」三步骤向导（总线 → 设备 → 点位 + 连读）与「配置管理 › 部署向导」
    // 是同一件事的两套壳，后者接真后端且可回退，故向导页删除，旧地址直达向导页签。
    // 权限：配置 Hub 不再整体限管理员；quick-setup 对 operator 开放，
    // 总线/上行等配置写动作仍由前端 scope 判定与后端 config:write 双重约束。
    path: '/devices/quick-setup',
    name: 'QuickSetupRedirect',
    redirect: legacyRedirect('/system/config?tab=quick-setup'),
  },
  {
    path: '/devices/batch-import',
    redirect: legacyRedirect('/devices?tab=batch-import'),
  },
  {
    // 批量命令已并入点位读写的页内分段
    path: '/devices/batch-command',
    redirect: legacyRedirect('/acquisition/console?tab=tester&sub=batch-command'),
  },

  // ── 点位 ────────────────────────────────────────
  {
    path: '/points',
    name: 'PointHub',
    component: () => import('@/views/points/PointHub.vue'),
    meta: { title: '点位管理', hub: true },
  },
  {
    // 原「地址换算」Hub 已并入点位清单的工具抽屉，旧地址保留重定向。
    path: '/points/address-tools',
    redirect: legacyRedirect('/points?tab=points&tool=addr-calculator'),
  },

  // ── 采集调试（点位读写 / 扫描 / 报文 / 单步）──────────
  {
    // 原点位读写一级入口已并入协议调试台：同属一条「选目标 → 执行 → 看证据」动线。
    // 保留旧 path 与 query（device/point/sub 等），书签、外部链接和诊断现场不失效。
    path: '/acquisition/tester',
    redirect: legacyRedirect('/acquisition/console?tab=tester', {
      // 旧 ?tab=batch-command 表达的是页内分段，不能被固定 tab=tester 覆盖后丢失。
      tabAliasToSub: { 'batch-command': 'batch-command' },
    }),
  },
  // 原「协议扫描 / 协议仿真 / 报文调试 / 点位读写」统一为一个采集调试入口，
  // 交互主线为「选目标（顶部会话条）→ 选动作（左侧分组页签）→ 看结果」。
  {
    path: '/acquisition/console',
    name: 'ProtocolConsoleHub',
    component: () => import('@/views/acquisition/ProtocolConsoleHub.vue'),
    meta: { title: '采集调试', hub: true },
  },
  {
    // 原「采集调优」Hub 的唯一页签（通信参数）已并入「配置管理 › 运行参数」：
    // 超时/重试是总线参数，字节序按设备写入，均属配置面；旧地址保留重定向。
    path: '/acquisition/comm-tuning',
    redirect: legacyRedirect('/system/config?tab=runtime-config&section=comm-params'),
  },

  // ── 数据 ────────────────────────────────────────
  {
    path: '/data',
    name: 'DataPipelineHub',
    component: () => import('@/views/data/DataPipelineHub.vue'),
    meta: { title: '数据流水', hub: true },
  },
  {
    // 原「数据质量」Hub 已并入数据流水 Hub 的「质量与治理」分组，旧地址保留重定向。
    path: '/data/quality',
    redirect: legacyRedirect('/data?tab=data-quality'),
  },

  // ── 上行 ────────────────────────────────────────
  {
    path: '/uplink',
    name: 'UplinkHub',
    component: () => import('@/views/uplink/UplinkHub.vue'),
    // 上行状态与队列排障对只读角色开放；「上行配置 / 测试工具」由 tabPermissions 保护。
    meta: { title: '上行转发', hub: true },
  },

  // ── 运维 ────────────────────────────────────────
  {
    path: '/ops',
    name: 'OpsHub',
    component: () => import('@/views/ops/OpsHub.vue'),
    meta: { title: '运维监控', hub: true },
  },
  // 原「性能监控 / 链路诊断 / 健康巡检」三个 Hub 已合并为「运维监控」Hub，
  // 旧地址按原落地页签重定向，兼容旧书签与外部链接。
  {
    path: '/ops/perf',
    redirect: legacyRedirect('/ops?tab=bus-load'),
  },
  {
    path: '/ops/comm',
    redirect: legacyRedirect('/ops?tab=connection-test'),
  },
  {
    path: '/ops/health',
    redirect: legacyRedirect('/ops?tab=gateway-diag'),
  },
  {
    // 「收藏监控」独立页已下线（W1）：与「运行总览 › 实时数据」的收藏筛选（?fav=1）完全同源
    // （同一份 WebSocket 实时流 + 同一份本地收藏表），保留跳转只为兼容旧书签与外部链接。
    path: '/ops/batch-monitor',
    name: 'BatchMonitorRedirect',
    redirect: legacyRedirect('/overview/realtime?fav=1'),
  },

  // ── 系统 ────────────────────────────────────────
  {
    path: '/system',
    name: 'SystemHub',
    component: () => import('@/views/system/SystemHub.vue'),
    // 原「系统设置」与「运行日志」两个 Hub 已合并：日志对所有角色开放（logs.read），
    // 路由不能整体限管理员，管理员专属页签 / 分段由 tabPermissions 承接。
    meta: { title: '系统设置', hub: true },
  },
  {
    // 原「运行日志」Hub 已并入系统 Hub 的「日志」分组，旧地址保留重定向。
    path: '/system/logs',
    redirect: legacyRedirect('/system?tab=logs'),
  },
  {
    path: '/system/config',
    name: 'ConfigHub',
    component: () => import('@/views/system/config/ConfigHub.vue'),
    // 页面不再整体限管理员：operator 可进入「快速接入」完成设备/点位建档；
    // 运行参数、版本历史、整份导入导出仍在 tabPermissions 中限管理员。
    meta: { title: '配置管理', hub: true },
  },
]
