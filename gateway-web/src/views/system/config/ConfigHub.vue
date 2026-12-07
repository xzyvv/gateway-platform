<template>
  <HubShell
    :tabs="tabs"
    :group-labels="groupLabels"
    fallback-tab="runtime-config"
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
 *  - 配置（config）：运行参数、导入导出（含片段导入）；
 *  - 首次接入未完成时，Hub 顶部保留显著入口，但只跳设备域的接入工作台，不在本 Hub 内再开一套向导壳；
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
 *  「快速接入」页签与运行参数页内的部署向导抽屉已一并下线：接入工作台归位到设备 Hub
 *  （/devices?tab=quick-setup），本 Hub 整页回归配置写域，不再对 operator 开放。
 */
import { computed, defineAsyncComponent, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { MagicStick } from '@element-plus/icons-vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'
import { getStatus } from '@/api/system/status'
import { onboardingLink } from '@/router/links'

const RuntimeConfig = defineAsyncComponent({ loader: () => import('./RuntimeConfig.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ConfigVersions = defineAsyncComponent({ loader: () => import('./ConfigVersions.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const ConfigTransfer = defineAsyncComponent({ loader: () => import('./ConfigTransfer.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const groupLabels = { config: '配置', ops: '运维' }

const tabs: HubTab[] = [
  { name: 'runtime-config', label: '运行参数', group: 'config', component: RuntimeConfig, subtitle: '按总线、Web、MQTT 等分节编辑并热重载；页内底部可展开「参数同步」', pin: true },
  { name: 'config-versions', label: '版本历史', group: 'ops', component: ConfigVersions, subtitle: '查看配置变更历史、回滚到任意版本', pin: true },
  // 整份导入导出与片段导入合并为同一入口，页内分段切换
  { name: 'config-io', label: '导入导出', group: 'config', component: ConfigTransfer, aliases: ['fragment-import'], subtitle: '导入导出完整配置与工程文件，或只按主键合并配置片段' },
]

/** 接入未完成时才显示入口卡片；权限由路由与 HubShell 统一判定（进入本 Hub 即有 config.write）。 */
const showSetupEntry = computed(() => showOnboarding.value)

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

/** 唯一入口：跳设备域的接入工作台，admin 与 operator 走同一个页面同一套 UI。 */
function openWizard(): void {
  void router.push(onboardingLink())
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
