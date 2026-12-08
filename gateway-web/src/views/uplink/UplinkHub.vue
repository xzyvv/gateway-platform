<template>
  <!-- 「常用优先」：上行配置与上行状态常驻；上行测试是配置页的联调沙盒，
       改为工具栏按钮打开的抽屉，不再单独占用页签。 -->
  <HubShell :tabs="tabs" :group-labels="groupLabels" fallback-tab="forward-config">
    <template #toolbar>
      <div v-if="canConfigure" class="uplink-toolbar">
        <el-button size="small" @click="openTester">
          <el-icon><Promotion /></el-icon> 上行测试
        </el-button>
      </div>
    </template>
  </HubShell>

  <!-- 上行测试抽屉：?tool=uplink-tester 可直达；
       旧深链 ?tab=uplink-tester 由 HubShell toolAliases 迁移为 ?tab=forward-config&tool=uplink-tester。 -->
  <el-drawer v-if="canConfigure" v-model="showTester" title="上行测试" :size="DRAWER_SIZE_LG" class="uplink-tester-drawer">
    <UplinkTester embedded />
  </el-drawer>
</template>

<script setup lang="ts">
/** 上行转发 Hub：通道转发 + 上送模板、上行状态、上行测试。
 *
 *  J 组收敛（W2-#13）：原「上行通道」「上行通道参数」「上行服务状态」三页都读同一份
 *  上行配置与同一份连接状态，用户分不清差异。现合并为两页：
 *   - 上行配置（forward-config，tab 名保留以兼容旧链接）= 通道转发（目标/周期/运行态/测试）+ 上送模板（只读展示生效内容）；
 *   - 上行状态（north-status）= 北向健康统一视图（通道连接/积压/成败 + 对外 Server 存活 + 透传会话）。
 *
 *  C3 术语收口：两个曾用同一前缀「上行通道」的入口拆分为
 *   - 「通道转发」= 数据发往哪里；
 *   - 「上送模板」= 数据长什么样。
 *  「北向」保留为搜索别名；对外提供数据的 Server（OPC UA / Modbus / 透传）统一称「对外服务 Server」。
 *
 *  Step 8（P2 可选收敛）：上行测试页面里的模板只是调试沙盒（不写入生效配置），
 *  与「上行配置」共用同一份渲染/发送接口，本质是配置页的伴生联调动作。它单独占
 *  一个页签的收益只有一个导航项，却把「配置 → 测试 → 看状态」拉成三页。现改为
 *  页签工具栏按钮打开的抽屉：能力、调试历史与深链全部保留，页签 3→2。
 *  抽屉状态写在 ?tool=，与「点位工具」抽屉同一套机制。
 */
import { ref, watch, computed } from 'vue'
import { defineAsyncComponent } from 'vue'
import { Promotion } from '@element-plus/icons-vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import HubShell from '@/views/layout/HubShell.vue'
import type { HubTab } from '@/views/layout/HubShell.vue'
import { useQueryState } from '@/composables/core/useQueryState'
import { useAuthStore } from '@/stores/auth'
import { canAccessAdminOnly } from '@/router/access/tabPermissions'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'

const UplinkConfig = defineAsyncComponent({ loader: () => import('./UplinkConfig.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const UplinkNorthStatus = defineAsyncComponent({ loader: () => import('./UplinkNorthStatus.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
// 抽屉内容同样按需加载：未打开上行测试时不下载/挂载该页
const UplinkTester = defineAsyncComponent({ loader: () => import('./UplinkTester.vue'), loadingComponent: AsyncTabLoading, delay: 200 })

const groupLabels = { config: '通道配置', observe: '运行观测' }
const auth = useAuthStore()
/** 与 tabPermissions 同口径：仅管理员可进入上行配置与测试；队列操作仍按 config.write 控制。 */
const canConfigure = computed(() => canAccessAdminOnly({
  roleId: auth.roleId,
  credential: auth.credential,
  scopes: auth.scopes,
}))

const tabs: HubTab[] = [
  {
    name: 'forward-config',
    label: '上行配置',
    group: 'config',
    component: UplinkConfig,
    // 旧「上行测试」页签深链 → 上行配置 + 测试抽屉
    toolAliases: ['uplink-tester'],
    subtitle: '「通道转发」看数据发往哪里（目标/周期/运行态/连接测试，参数与启用在「运行参数」改），「上送模板」只读展示当前生效的模板内容（在「运行参数 › MQTT › 高级」改）；联调时可点右上角「上行测试」在抽屉里试渲染与发送',
  },
  { name: 'north-status', label: '上行状态', group: 'observe', component: UplinkNorthStatus, aliases: ['passthrough-sessions'], subtitle: '北向健康统一视图：一句话结论 + 北向连接（上行通道）数/消息积压/成功失败统计 + 对外服务 Server（OPC UA / Modbus / 透传）存活与透传会话' },
]

/** 抽屉工具名：与 HubShell toolAliases 的迁移值保持一致 */
const UPLINK_TESTER_TOOL = 'uplink-tester'
const toolParam = useQueryState('tool')
const showTester = ref(toolParam.value === UPLINK_TESTER_TOOL)

// 深链 / 浏览器前进后退 → 打开或关闭抽屉
watch(toolParam, (v) => {
  showTester.value = v === UPLINK_TESTER_TOOL
})
// 抽屉开合 → 同步 ?tool=，便于分享与刷新后保持打开状态
watch(showTester, (open) => {
  if (open) {
    if (toolParam.value !== UPLINK_TESTER_TOOL) toolParam.value = UPLINK_TESTER_TOOL
  } else if (toolParam.value === UPLINK_TESTER_TOOL) {
    toolParam.value = ''
  }
})

function openTester(): void {
  showTester.value = true
}
</script>

<style scoped>
/* 工具栏按钮靠右，避免与页头标题抢首屏注意力 */
.uplink-toolbar {
  display: flex;
  justify-content: flex-end;
  margin-bottom: var(--spacing-card-gap);
}
</style>
