<template>
  <!-- 常用优先：首屏直出「日常维护」与「建站与建档」 -->
  <HubShell
    :tabs="tabs"
    :group-labels="groupLabels"
    fallback-tab="devices"
  />
</template>

<script setup lang="ts">
/** 设备 Hub：日常维护（设备清单）、建站建档（快速接入 / 设备模板 / 批量导入 / 设备发现）。
 *  设备分组已收进设备清单工具栏抽屉，旧 ?tab=device-groups 由 toolAliases 自动打开。
 *  原「设备运维」Hub（3 页签）已并入本 Hub：同属设备域，只有建站与运维两种使用场景。
 *  「资产台账」页已并入设备清单（A7）：资产信息按设备维度在设备行打开，不再单独占页签。
 *  「设备健康评分」已并入设备清单页内切换：清单看配置与连通，评分看 24h 表现与期望/实测快照。
 *  「批量命令」已并入「点位读写」页内分段：同属按点位下发，先单点验证再批量执行。
 *  「远程控制」页已下线：与「点位读写」「批量命令」构成三套写值入口，能力由后两者承接。
 *  「快速接入」工作台原挂在配置管理 Hub（物理文件也在 views/system/config），却归属设备域：
 *  菜单高亮要靠 activeTarget 跨 Hub 特判，admin 与 operator 还各走一套壳（抽屉 / 页签）。
 *  现归位到本 Hub 成为普通页签：接入动线与设备、点位同域，入口只剩这一个。 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'

const Devices = defineAsyncComponent({ loader: () => import('./DeviceBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const DeviceTemplates = defineAsyncComponent({ loader: () => import('./DeviceTemplates.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const Onboarding = defineAsyncComponent({ loader: () => import('./DeviceOnboardingBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const QuickSetup = defineAsyncComponent({ loader: () => import('./Wizard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

// 分组：日常维护（设备清单）→ 建站与建档（快速接入/模板/批量接入）
const groupLabels = { manage: '日常维护', provision: '建站与建档' }

const tabs: HubTab[] = [
  { name: 'devices', label: '设备清单', group: 'manage', component: Devices, aliases: ['health-score'], toolAliases: ['device-groups'], subtitle: '设备的新增、编辑、删除、分组与连通性检测；页内可切换到健康评分', pin: true },
  // 单台一次配完的总线 → 设备 → 点位工作台；写权限由 tabPermissions 按 device/point/config.write 判定
  { name: 'quick-setup', label: '快速接入', group: 'provision', component: QuickSetup, subtitle: '按总线 → 设备 → 点位连续完成接入；无总线配置权限时可选用已有总线', pin: true },
  { name: 'device-templates', label: '设备模板', group: 'provision', component: DeviceTemplates, subtitle: '保存总线、协议与点位配置，可应用到新设备' },
  // 批量导入（已有清单）与设备发现（现场扫描）同属「一次接入多台设备」，合并为一个入口
  { name: 'batch-import', label: '批量接入', group: 'provision', component: Onboarding, aliases: ['discover-wizard'], subtitle: '已有清单走批量导入（CSV/JSON），现场未知设备走扫描发现；两者都批量写入设备清单' },
]
</script>
