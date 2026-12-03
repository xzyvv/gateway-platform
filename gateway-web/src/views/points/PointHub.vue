<template>
  <!-- 常用优先：首屏只留点位清单，虚拟点位与工具收进「高级与工具」并默认折叠 -->
  <HubShell
    :tabs="tabs"
    :group-labels="groupLabels"
    :default-collapsed-groups="['advanced']"
    fallback-tab="points"
  />
</template>

<script setup lang="ts">
/** 点位管理 Hub：点位清单（含回收站视图）、虚拟点位、点位工具。
 *  收敛点位组中全部平铺入口（v2.0 起全部页签对所有档位开放）。
 *  原独立页签「已删除点位」已收进点位清单页内切换；「点位克隆 / 查找替换 /
 *  地址换算 / 地址偏移」四个一次性工具合并为「点位工具」一个入口。
 *  原「地址换算」Hub 的两个页签已并入工具页；「导入预校验」归配置管理，「CSV 批量导入」归设备管理。
 */
import { defineAsyncComponent } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'

const PointsBoard = defineAsyncComponent({ loader: () => import('./PointsBoard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const FormulaPoints = defineAsyncComponent({ loader: () => import('./PointFormula.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const PointTools = defineAsyncComponent({ loader: () => import('./PointTools.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const groupLabels = { manage: '点位维护', advanced: '高级与工具' }

const tabs: HubTab[] = [
  // 回收站收进清单页内切换，不再单列页签
  { name: 'points', label: '点位清单', group: 'manage', component: PointsBoard, aliases: ['point-trash'], subtitle: '单点增删改查、批量操作与允许写入设置；页内可切换到已删除点位' },
  // 虚拟点位与各类批量/地址工具均为低频入口，收进默认折叠分组
  { name: 'formula-points', label: '虚拟点位', group: 'advanced', component: FormulaPoints, subtitle: '按公式引用其它点位计算，支持公式校验与重算' },
  // 克隆 / 查找替换 / 地址换算 / 地址偏移四页合并为一个工具入口
  { name: 'point-tools', label: '点位工具', group: 'advanced', component: PointTools, aliases: ['point-clone', 'find-replace', 'addr-calculator', 'address-offset'], subtitle: '点位克隆、查找替换、地址换算与地址偏移' },
]
</script>
