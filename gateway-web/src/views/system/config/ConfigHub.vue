<template>
  <HubShell
    :tabs="tabs"
    :group-labels="groupLabels"
    :fallback-tab="canManageConfig ? 'runtime-config' : 'quick-setup'"
  >
    <template v-if="showSetupEntry" #toolbar>
      <el-alert
        class="setup-entry"
        type="primary"
        :closable="false"
        show-icon
        title="开始接入：按总线 → 设备 → 点位完成配置"
        description="向导会真实写入网关；已完成的步骤会保留，可随时退出后继续。"
      >
        <el-button type="primary" size="small" @click="openWizard">
          <el-icon><MagicStick /></el-icon>
          {{ completedSteps > 0 ? `继续接入向导（${completedSteps}/3）` : '打开首次接入向导' }}
        </el-button>
      </el-alert>
    </template>
  </HubShell>
</template>

<script setup lang="ts">
/** 配置管理 Hub：按「配置 / 运维」两类语义归组（与 SystemHub 统一口径）。
 *  - 配置（config）：运行参数（含低频「重新运行部署向导」入口）、导入导出（含片段导入）；
 *  - 首次接入未完成时，Hub 顶部保留显著向导卡片；完成后不再长期占据左侧页签。
 *  - 旧 ?tab=wizard 保留为运行参数的 toolAliases，可直接打开同一向导抽屉。
 *  - 运维（ops）：版本历史（内含对比与撤销）。
 *  B5：原独立「参数同步」页签已并入「运行参数」（同步的就是该页编辑的总线超时与重试参数，
 *  拆两个页签会让「先看参数再回上页改」多一次跳转）。
 *  分组后左侧竖排导航不再换行，且只有当前 tab 挂载（见 HubShell 说明）。
 *  「版本对比」「撤销重做」两个独立页签已并入版本历史页（对比弹窗 + 撤销到上一版本按钮）。
 *  「配置体检」已迁入运维监控的「健康诊断」页（与自诊断、健康报告同一排查动线）；
 *  「片段导入」已并入「导入导出」页内切换（同属配置搬入/搬出）。
 *  「配置锁定」页已下线：其锁定状态只存 localStorage，后端无对应端点、全仓无消费者（F-10）。
 *  「网络配置」页已下线：与「健康检查 › 自诊断」同源（同一 /api/diagnostics/gateway 的子集），
 *  收/发统计已并入自诊断页的网络接口表。
 */
import { computed, defineAsyncComponent, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { MagicStick } from '@element-plus/icons-vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'
import { getStatus } from '@/api/system/status'
import { usePermission } from '@/composables/auth/usePermission'

/**
 * 完整配置页由 config.write 决定，而不是 user.manage：
 * config:write API Key 与主 token 都可保存/导入/回滚；只有设备/点位写权限的
 * operator 只拿到快速接入。系统/用户管理仍由 user.manage 单独控制。
 * 有完整配置权限时也保留 quick-setup，供设备组菜单的 activeTarget 直达。
 */
const { can } = usePermission()
const canManageConfig = computed(() => can('config.write'))
const QuickSetup = defineAsyncComponent({ loader: () => import('./Wizard.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const RuntimeConfig = defineAsyncComponent({ loader: () => import('./RuntimeConfig.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ConfigVersions = defineAsyncComponent({ loader: () => import('./ConfigVersions.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ConfigTransfer = defineAsyncComponent({ loader: () => import('./ConfigTransfer.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const groupLabels = { config: '配置', ops: '运维' }

const adminTabs: HubTab[] = [
  { name: 'runtime-config', label: '运行参数', group: 'config', component: RuntimeConfig, toolAliases: ['wizard'], subtitle: '按总线、Web、MQTT 等分节编辑并热重载；需要时可重新运行部署向导，页内底部可展开「参数同步」', pin: true },
  { name: 'config-versions', label: '版本历史', group: 'ops', component: ConfigVersions, subtitle: '查看配置变更历史、回滚到任意版本', pin: true },
  // 整份导入导出与片段导入合并为同一入口，页内分段切换
  { name: 'config-io', label: '导入导出', group: 'config', component: ConfigTransfer, aliases: ['fragment-import'], subtitle: '导入导出完整配置与工程文件，或只按主键合并配置片段' },
]

/**
 * operator 不增加静态页签：仅在运行时注入唯一需要的「快速接入」。
 * 这样侧栏搜索的静态页签总数、管理员导航与历史深链都保持不变。
 */
const quickSetupTab: HubTab = {
  name: 'quick-setup',
  label: '快速接入',
  group: 'config',
  component: QuickSetup,
  subtitle: '按总线 → 设备 → 点位连续完成接入；无总线配置权限时可选用已有总线',
  pin: true,
}
const tabs = computed<HubTab[]>(() => canManageConfig.value
  ? [...adminTabs, quickSetupTab]
  : [quickSetupTab])
/** 完整配置权限用户在运行参数页展示新手引导；快速接入用户不重复展示。 */
const showSetupEntry = computed(() => canManageConfig.value && showOnboarding.value)

const route = useRoute()
const router = useRouter()
const completedSteps = ref(0)
// 状态接口不可用时保持向导入口可见：不能因探测失败把新人的救命入口藏起来。
const showOnboarding = ref(true)

async function refreshOnboarding(): Promise<void> {
  try {
    const status = await getStatus()
    const steps = [status.bus_count > 0, status.total_devices > 0, status.total_points > 0]
    completedSteps.value = steps.filter(Boolean).length
    showOnboarding.value = !steps.every(Boolean)
  } catch {
    showOnboarding.value = true
  }
}

onMounted(refreshOnboarding)
// 向导关闭会清掉 ?tool=wizard：此时重新探测，已完成接入后提示卡自动退场。
watch(() => route.query.tool, (tool, previous) => {
  if (previous === 'wizard' && tool !== 'wizard') void refreshOnboarding()
})

async function openWizard(): Promise<void> {
  // 有 config.write 时从运行参数抽屉进入；设备/点位权限用户落在独立快速接入页。
  await router.replace({
    query: canManageConfig.value
      ? { ...route.query, tab: 'runtime-config', tool: 'wizard' }
      : { ...route.query, tab: 'quick-setup' },
  })
}
</script>

<style scoped>
.setup-entry {
  margin-bottom: var(--spacing-card-gap);
}
.setup-entry :deep(.el-alert__description) {
  margin-bottom: 8px;
}
</style>
