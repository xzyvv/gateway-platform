<template>
  <!-- 附加 · 上行转发：MQTT 表单与上行测试抽屉都内嵌在这里（复用运行参数同一份组件与
       同一套保存语义），达成 总线 → 设备 → 点位 → 上行 → 验证转发 一屏闭环 -->
  <div ref="uplinkAnchor" class="wz-extra">
    <el-card shadow="never" class="section-card">
      <template #header>
        <strong>附加 · 上行转发（MQTT）</strong>
        <span class="seg-desc">就地配置上行并验证转发，不必再跳到另外两个 Hub</span>
      </template>
      <el-collapse v-model="uplinkPanels">
        <el-collapse-item :name="UPLINK_PANEL">
          <template #title>
            <div class="uplink-title">
              <span class="uplink-name">MQTT 连接与上报</span>
              <span class="uplink-summary">{{ uplinkSummary }}</span>
            </div>
          </template>
          <el-alert
            v-if="uplinkLoadFailed"
            type="error"
            :closable="false"
            show-icon
            class="seg-placeholder"
            title="配置未成功加载，已禁止保存"
            description="当前显示的不是网关实际配置，请先点「重新读取」。"
          />
          <el-alert
            v-else-if="!canWriteConfig"
            type="warning"
            :closable="false"
            show-icon
            class="seg-placeholder"
            title="当前凭证没有 config.write，只能查看"
            description="可联系管理员授予 config.write 后再保存。"
          />
          <!-- 展开后才挂载表单：收起时既不渲染，也不参与校验 -->
          <MqttConfigTab v-if="uplinkPanels.includes(UPLINK_PANEL)" v-model="config.mqtt" />
          <div class="seg-actions">
            <el-button size="small" @click="reloadUplink">重新读取</el-button>
            <el-button v-if="canTestUplink" size="small" @click="openTester">上行测试</el-button>
            <el-button
              type="primary"
              size="small"
              :loading="uplinkSaving"
              :disabled="!canWriteConfig || uplinkLoadFailed || uplinkSaving"
              @click="saveUplink"
            >
              保存并应用
            </el-button>
          </div>
        </el-collapse-item>
      </el-collapse>
    </el-card>
  </div>

  <!-- 上行测试：与「上行转发 › 上行配置」同一个抽屉组件，工作台内打开即完成「验证转发」 -->
  <el-drawer v-if="canTestUplink" v-model="showTester" title="上行测试" :size="DRAWER_SIZE_LG">
    <UplinkTester embedded />
  </el-drawer>
</template>

<script setup lang="ts">
/**
 * 工作台的「附加 · 上行转发」区。
 *
 * 从 Wizard.vue 拆出（Wizard.vue 已逼近 800 行预算）：表单体与保存语义都复用「运行参数」那一套
 * —— MqttConfigTab 只吃 v-model，保存走 useConfigActions（后端校验 → 二次确认 → 整份 POST
 * → 热重载 → 脏守卫）。工作台不自带第二份表单，也不自带第二套保存逻辑，避免两处口径漂移。
 *
 * 宿主只做两件事：把 `canWriteConfig` 传进来，以及通过 expose 调用「页内展开 / 打开测试抽屉」。
 */
import { computed, defineAsyncComponent, ref } from 'vue'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import MqttConfigTab from '@/views/system/config/tabs/MqttConfigTab.vue'
import { useConfigActions } from '@/composables/config/useConfigActions'
import { getConfig } from '@/api/uplink/config'
import { useAuthStore } from '@/stores/auth'
import { canAccessAdminOnly } from '@/router/access/tabPermissions'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'
import { ElMessage } from '@/utils/ui/feedbackMessage'

const props = defineProps<{
  /** 宿主判定的 config.write 权限：只读时表单可看不可存 */
  canWriteConfig: boolean
}>()

const {
  config, saving: uplinkSaving, loadFailed: uplinkLoadFailed,
  loadConfig: reloadUplink, saveConfig: saveUplinkConfig,
} = useConfigActions()

/** 上行折叠区：默认收起，点「配置上行（MQTT）」在本页展开，不再跳到配置管理 */
const UPLINK_PANEL = 'uplink'
const uplinkPanels = ref<string[]>([])
const uplinkAnchor = ref<HTMLElement | null>(null)

/** 收起状态下也能看到当前上行是否已配好，不必展开表单 */
const uplinkSummary = computed(() => {
  const m = config.mqtt
  if (!m) return '尚未读取到 MQTT 配置'
  return `${m.enabled ? '已启用' : '未启用'} · ${m.broker || '未填 Broker'} · Topic ${m.topic || '未填'} · 周期 ${m.publish_interval} 秒`
})

/** 上行测试抽屉：与「上行转发 › 上行配置」同一个组件，按该页的管理员口径开放 */
const UplinkTester = defineAsyncComponent({
  loader: () => import('@/views/uplink/UplinkTester.vue'),
  loadingComponent: AsyncTabLoading,
  delay: 200,
})
const auth = useAuthStore()
const canTestUplink = computed(() => canAccessAdminOnly({
  roleId: auth.roleId,
  credential: auth.credential,
  scopes: auth.scopes,
}))
const showTester = ref(false)

function openTester(): void {
  showTester.value = true
}

/** 页内展开上行表单并滚到可见处：配完点位直接接着配上行 */
function openUplinkSection(): void {
  if (!uplinkPanels.value.includes(UPLINK_PANEL)) {
    uplinkPanels.value = [...uplinkPanels.value, UPLINK_PANEL]
  }
  uplinkAnchor.value?.scrollIntoView?.({ block: 'nearest' })
}

/**
 * 保存内嵌的上行表单。
 *
 * 仍走 useConfigActions 的同一套语义，但工作台里总线 / 设备 / 点位是各自接口直接落盘的：
 * 直接提交本页挂载时读到的整份快照，会把刚建好的总线、设备、点位一起覆盖回旧值。
 * 因此保存前重新读取一次网关最新配置，只换掉这三节，MQTT 保留用户在此处的编辑。
 */
async function saveUplink(): Promise<void> {
  if (!props.canWriteConfig) {
    ElMessage.warning('当前凭证没有 config.write，无法保存上行配置')
    return
  }
  try {
    const fresh = await getConfig()
    config.buses = Array.isArray(fresh.buses) ? fresh.buses : []
    config.devices = fresh.devices ?? null
    config.points = Array.isArray(fresh.points) ? fresh.points : []
  } catch (e) {
    ElMessage.errorAction(e, '读取网关最新配置失败', '已取消保存，避免覆盖刚建好的总线 / 设备 / 点位')
    return
  }
  await saveUplinkConfig()
}

defineExpose({ openUplinkSection, openTester, canTestUplink })
</script>

<style scoped>
/* 与 Wizard.vue 的附加区同款：整行占满，避免和左侧三段挤在一列 */
.wz-extra { grid-column: 1 / -1; }
.section-card { margin-bottom: 16px; }
.seg-desc { margin-left: 8px; font-size: 0.75rem; color: var(--text-secondary); }
.seg-placeholder { margin-bottom: 12px; }
.seg-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
/* 上行折叠区标题：收起时也带出当前 MQTT 状态摘要 */
.uplink-title { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
.uplink-name { font-weight: 600; }
.uplink-summary { font-size: 0.75rem; color: var(--text-secondary); }
</style>
