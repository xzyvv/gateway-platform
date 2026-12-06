<template>
  <div class="fwd">
    <SectionHeader title="通道转发" icon="Promotion" />

    <div class="top-bar">
      <el-button @click="load"><el-icon><Refresh /></el-icon> 刷新</el-button>
      <span class="top-hint">点行内「参数」直接编辑 Broker / Topic / 账号等连接字段，保存即生效，无需离开本页</span>
    </div>

    <!-- 空表不能只留一句「暂无转发通道」：配置里没有 mqtt/webhook 段时，
         用户不知道去哪开。这里直接给出下一步动作。 -->
    <el-alert
      v-if="!loading && !loadError && channels.length === 0"
      type="info"
      :closable="false"
      show-icon
      class="empty-guide"
      title="当前配置里没有 MQTT / HTTP 上报段，因此没有可管理的转发通道"
    >
      <p class="empty-guide-hint">
        点下方按钮直接在本页填写连接参数，保存后通道会自动出现在这里。
      </p>
      <div class="guide-actions">
        <el-button size="small" type="primary" @click="openParams('mqtt')">配置 MQTT</el-button>
        <el-button size="small" plain @click="openParams('http')">配置 Webhook</el-button>
      </div>
    </el-alert>

    <!-- 通道存在但全部停用：表格里有内容，用户却看不到「为什么没数据」，需要显式提示 -->
    <el-alert
      v-else-if="!loading && !loadError && channels.length > 0 && !channels.some((c) => c.enabled)"
      type="warning"
      :closable="false"
      show-icon
      class="empty-guide"
      title="所有转发通道当前都处于停用状态，网关不会向外上报数据"
    >
      <p class="empty-guide-hint">
        打开表格里的「启用」开关即可上报，无需离开本页；MQTT 开关即时生效，HTTP 转发需重启网关后生效；要改 Broker / Topic 点行内「参数」即可。
      </p>
      <div class="guide-actions">
        <el-button size="small" type="primary" @click="load">刷新状态</el-button>
      </div>
    </el-alert>

    <DataTable
      :data="channels"
      :columns="channelColumns"
      row-key="id"
      :loading="loading"
      :error="loadError"
      stripe
      empty-text="暂无转发通道"
      @retry="load"
    />

    <el-dialog v-model="showTest" title="连接测试" width="480px">
      <el-result :icon="testResult.ok ? 'success' : 'error'" :title="testResult.ok ? '连接成功' : '连接失败'">
        <template #sub-title>
          <div v-if="testResult.latency !== null">延迟：{{ testResult.latency }} ms</div>
          <div>{{ testResult.message }}</div>
        </template>
      </el-result>
    </el-dialog>

    <!-- 连接参数内联编辑：复用运行参数页的 MQTT / Webhook 表单，避免整页跳走 -->
    <el-drawer
      v-model="paramsOpen"
      :title="paramsTitle"
      :size="DRAWER_SIZE_MD"
      :close-on-click-modal="false"
      destroy-on-close
    >
      <el-alert
        type="info"
        :closable="false"
        show-icon
        class="params-tip"
        :title="paramsType === 'http'
          ? 'HTTP 转发参数保存后需重启网关生效'
          : 'MQTT 参数保存后会立即重建连接'"
      >
        完整字段（心跳、TLS、Payload 模板等）与「系统 › 运行参数」同源，高级项在表单内折叠。
      </el-alert>

      <MqttConfigTab v-if="paramsType === 'mqtt' && draftMqtt" v-model="mqttModel" />
      <WebhookConfigTab v-else-if="paramsType === 'http'" v-model="webhookModel" />

      <template #footer>
        <el-button @click="paramsOpen = false">取消</el-button>
        <el-button type="primary" :loading="savingParams" :disabled="savingParams" @click="saveParams">
          保存并应用
        </el-button>
      </template>
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, h } from 'vue'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'
const { showToast } = useErrorDisplay()
import { ElButton,  ElSwitch, ElTag } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { Refresh } from '@element-plus/icons-vue'
import type { ColumnDef } from '@/components/DataTable.vue'
import { actionColumn } from '@/composables/core/commonColumns'
import { getConfig, postConfig } from '@/api/uplink/config'
import { getUplinkConfig, getNorthStatus, testUplink } from '@/api/uplink/uplink'
import { testWebhook } from '@/api/uplink/webhook'
import { extractErrorReason } from '@/utils/error/errorHandler'
import { DRAWER_SIZE_MD } from '@/composables/core/drawerSizes'
import MqttConfigTab from '@/views/system/config/tabs/MqttConfigTab.vue'
import WebhookConfigTab from '@/views/system/config/tabs/WebhookConfigTab.vue'
import { DEFAULT_MQTT } from '@/api/generated/configDefaults.generated'
import type { GatewayConfig, MqttConfig, WebhookConfig } from '@/api/types'

type ForwardType = 'mqtt' | 'http'

interface Channel {
  id: string
  name: string
  type: ForwardType
  enabled: boolean
  broker: string
  port: number
  username: string
  password: string
  topic: string
  qos: number
  reportInterval: number
  url: string
  headers: Record<string, string | undefined>
  /**
   * 运行态连接情况（来自 GET /api/north/status）。
   * 配置里的 enabled 只说明「打算上报」，不等于「真的连上了 broker」——
   * broker 不可达时配置仍是启用，但网关不会上报任何数据。
   * 不显示这一列，用户会以为「已启用 = 数据在发」。
   */
  connected: boolean | null
}

const channels = ref<Channel[]>([])
const loading = ref(false)
const loadError = ref('')
const hasLoaded = ref(false)
const showTest = ref(false)

// ===== 连接参数内联编辑（复用运行参数页组件） =====
const paramsOpen = ref(false)
const paramsType = ref<ForwardType>('mqtt')
const savingParams = ref(false)
const draft = ref<GatewayConfig | null>(null)
const paramsTitle = computed(() => (paramsType.value === 'http' ? 'HTTP Webhook 连接参数' : 'MQTT 连接参数'))
const draftMqtt = computed(() => draft.value?.mqtt ?? null)
const mqttModel = computed<MqttConfig>({
  get: () => draft.value!.mqtt,
  set: (v) => { if (draft.value) draft.value.mqtt = v },
})
const webhookModel = computed<WebhookConfig | null>({
  get: () => draft.value?.webhook ?? null,
  set: (v) => { if (draft.value) draft.value.webhook = v },
})

/** 打开参数抽屉：按通道类型加载完整配置；分节不存在时给出可用的默认值 */
async function openParams(type: ForwardType) {
  try {
    draft.value = await getConfig()
  } catch (e) {
    showToast(e, '读取配置失败')
    return
  }
  paramsType.value = type
  if (type === 'mqtt' && !draft.value.mqtt) {
    draft.value.mqtt = { ...DEFAULT_MQTT, enabled: true }
  }
  if (type === 'http' && !draft.value.webhook) {
    draft.value.webhook = {
      enabled: true,
      url: '',
      headers: {},
      timeout_secs: 10,
      batch_size: 100,
      interval_ms: 1000,
      max_retries: 3,
    }
  }
  paramsOpen.value = true
}

/** 保存连接参数：复用 /api/config 的整配置提交，与运行参数页行为一致 */
async function saveParams() {
  if (!draft.value || savingParams.value) return
  savingParams.value = true
  try {
    await postConfig(draft.value)
    ElMessage.success(paramsType.value === 'http' ? 'Webhook 参数已保存（重启后生效）' : 'MQTT 参数已保存')
    paramsOpen.value = false
    await load()
  } catch (e) {
    showToast(e, '保存参数失败')
  } finally {
    savingParams.value = false
  }
}
/** 测试中：连接测试往返期间禁用该行的测试按钮，避免并发重复探测 */
const testing = ref(false)
/** 测试结果：latency 为 null 表示后端未提供延迟数据（不应显示 0 ms） */
const testResult = ref({ ok: false, latency: null as number | null, message: '' })

function typeTag(t: ForwardType) { return t === 'mqtt' ? 'primary' : 'success' }

// 转发通道表统一走 DataTable：列顺序/宽度与迁移前保持一致
const channelColumns: ColumnDef<Channel>[] = [
  { key: 'name', title: '通道名称', width: 140 },
  {
    key: 'type',
    title: '协议',
    width: 90,
    cell: (row) => h(ElTag, { size: 'small', type: typeTag(row.type) }, () => row.type.toUpperCase()),
  },
  {
    key: 'target',
    title: '目标',
    minWidth: 180,
    ellipsis: true,
    cell: (row) => {
      if (row.type === 'mqtt') return `${row.broker} / ${row.topic}`
      return row.url
    },
  },
  {
    key: 'reportInterval',
    title: '上报周期',
    width: 100,
    cell: (row) => `${row.reportInterval}s`,
  },
  {
    key: 'enabledState',
    title: '状态',
    width: 130,
    cell: (row) => {
      if (!row.enabled) {
        return h(ElTag, { size: 'small', type: 'info', effect: 'dark', round: true }, () => '已停用')
      }
      // 已启用但未连上：这是最容易误判的状态（以为在发数据，其实一条都没发出去）
      if (row.connected === false) {
        return h(ElTag, { size: 'small', type: 'danger', effect: 'dark', round: true }, () => '已启用·未连接')
      }
      if (row.connected === true) {
        return h(ElTag, { size: 'small', type: 'success', effect: 'dark', round: true }, () => '已启用·已连接')
      }
      return h(ElTag, { size: 'small', type: 'warning', effect: 'dark', round: true }, () => '已启用·状态未知')
    },
  },
  {
    key: 'enabled',
    title: '启用',
    width: 80,
    cell: (row) =>
      h(ElSwitch, {
        modelValue: row.enabled,
        'onUpdate:modelValue': (v: string | number | boolean) => { row.enabled = Boolean(v) },
        onChange: () => onToggle(row),
      }),
  },
  actionColumn<Channel>({
    width: 160,
    fixed: 'right',
    cell: (row) => [
      h(ElButton, { size: 'small', type: 'success', link: true, disabled: testing.value, onClick: () => testConn(row) }, () => '测试'),
      // 复用运行参数的表单组件在本页抽屉内编辑，避免用户为了改 Broker 整页跳走
      h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => void openParams(row.type) }, () => '参数'),
    ],
  }),
]

async function load() {
  loading.value = true
  try {
    const cfg = await getConfig()
    // 运行态连接情况：配置启用 ≠ 已连上。取不到就退化成 null（未知），不谎报。
    let connected: Record<string, boolean | null> = {}
    try {
      const ns = await getNorthStatus()
      for (const ch of ns.channels ?? []) connected[ch.type] = ch.connected
    } catch { /* 运行态不可用时按未知处理 */ }
    const list: Channel[] = []
    if (cfg.mqtt) {
      list.push({
        id: 'mqtt', name: 'MQTT 转发', type: 'mqtt', enabled: cfg.mqtt.enabled,
        broker: cfg.mqtt.broker, port: 1883, username: cfg.mqtt.username || '', password: '',
        topic: cfg.mqtt.topic, qos: cfg.mqtt.qos, reportInterval: cfg.mqtt.publish_interval,
        url: '', headers: {}, connected: connected['mqtt'] ?? null,
      })
    }
    if (cfg.webhook) {
      list.push({
        id: 'http', name: 'HTTP Webhook', type: 'http', enabled: cfg.webhook.enabled,
        broker: '', port: 0, username: '', password: '', topic: '', qos: 0, reportInterval: 0,
        url: cfg.webhook.url, headers: cfg.webhook.headers || {},
        connected: connected['http'] ?? null,
      })
    }
    channels.value = list
    hasLoaded.value = true
    loadError.value = ''
  } catch (e) {
    const reason = extractErrorReason(e, '未知错误')
    // 配置读取失败时保留上次通道；否则空表和“去配置 MQTT”会误导用户。
    loadError.value = hasLoaded.value
      ? `刷新转发配置失败，以下旧列表可能不是最新：${reason}`
      : `加载转发配置失败：${reason}`
  } finally { loading.value = false }
}

async function onToggle(c: Channel) {
  try {
    const cfg = await getConfig()
    if (c.type === 'mqtt' && cfg.mqtt) cfg.mqtt.enabled = c.enabled
    else if (c.type === 'http' && cfg.webhook) cfg.webhook.enabled = c.enabled
    await postConfig(cfg)
    // HTTP 转发器只在启动时创建，开关改动落盘但不热更，必须明确告知需要重启
    ElMessage.success(
      c.type === 'http'
        ? `${c.enabled ? '已启用' : '已停用'}（需重启网关后生效）`
        : c.enabled ? '已启用' : '已停用',
    )
  } catch (e) { showToast(e, '操作失败') }
}

/**
 * MQTT 测试失败原因翻译。
 *
 * 后端在「北向没有 MQTT 客户端实例」时统一返回
 * 「MQTT 客户端未启动（mqtt.enabled=false）」。但网关启动时 broker 连不上，
 * 客户端同样会缺席，而配置里 mqtt.enabled 仍是 true —— 直接把这句话透给用户，
 * 会让人跑去把「启用」开关又关又开，方向完全错。
 *
 * 这里按「配置是否启用」区分两种成因，给出各自该做的下一步。
 */
function explainMqttError(err: string | undefined, c: Channel): string {
  const raw = err || '上行测试失败：MQTT 客户端未启动或模板编译失败'
  if (!raw.includes('MQTT 客户端未启动')) return raw
  if (!c.enabled) {
    return 'MQTT 通道当前是停用状态，网关不会上报任何数据。请先在上表打开「启用」开关并保存。'
  }
  return `MQTT 已启用，但网关未能与 ${c.broker || '配置的 Broker'} 建立连接（配置正确、链路不通）。请检查 Broker 地址、端口与网络连通性，必要时到「系统 › 日志」查看连接错误。`
}

/**
 * 通道连接测试：真实发起一次连通性探测，不再「只看字段非空就报成功」。
 *
 * 此前实现是纯前端模拟：sleep 300ms 后判断 `!!c.broker`，只要地址非空就报「已连接」——
 * broker 根本不可达时用户同样看到「连接成功」，现场排查方向被直接带偏。
 *
 * 现在按协议走真实探测：
 * - MQTT：复用 POST /api/uplink/test（send=true），由网关向真实 broker 发一条并回执
 *   delivered / latency_ms；
 * - HTTP：复用 POST /api/webhook/test，对配置里的 URL 发一次真实请求。
 */
async function testConn(c: Channel) {
  if (testing.value) return
  testing.value = true
  const started = Date.now()
  try {
    if (c.type === 'mqtt') {
      const uplink = await getUplinkConfig()
      const r = await testUplink({
        template: uplink.template || '{"point_id":"${point_id}","value":${value}}',
        vars: { point_id: 'connection_test', device_id: 'connection_test', value: 1 },
        send: true,
      })
      const latency = r.publish?.latency_ms ?? Math.round(Date.now() - started)
      testResult.value = {
        ok: !!r.ok && !!r.publish?.delivered,
        latency,
        message: r.ok
          ? (r.publish?.delivered
              ? `已向 ${c.broker || '配置的 Broker'} 成功发布一条测试消息（Topic：${r.publish?.topic || c.topic || '-'}）`
              : r.error || '消息未成功送达 Broker')
          : explainMqttError(r.error, c),
      }
    } else if (c.type === 'http') {
      // 配置里的 headers 允许缺值（undefined），探测时统一按空串处理
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(c.headers || {})) headers[k] = v ?? ''
      const r = await testWebhook({
        url: c.url,
        method: 'POST',
        headers,
        body: JSON.stringify({ test: true, ts: Date.now() }),
      })
      testResult.value = {
        ok: !!r.ok,
        latency: typeof r.latency === 'number' ? r.latency : null,
        message: r.ok
          ? `${c.url} 返回 HTTP ${r.status} ${r.status_text}`
          : r.error || `请求失败（HTTP ${r.status} ${r.status_text}）`,
      }
    }
  } catch (e) {
    testResult.value = {
      ok: false,
      latency: null,
      message: extractErrorReason(e, '连接测试请求失败'),
    }
  } finally {
    testing.value = false
    showTest.value = true
  }
}

onMounted(load)
</script>

<style scoped>
.fwd { padding: 0px; }
.top-bar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
/* 顶部说明：解释「为什么本页没有编辑表单」，避免用户以为功能缺失 */
.top-hint { font-size: 0.8125rem; color: var(--text-secondary); }
.empty-guide { margin-bottom: 12px; }
.empty-guide-hint { margin: 0 0 8px; font-size: 0.8125rem; color: var(--text-secondary); }
.guide-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.params-tip { margin-bottom: 12px; }
</style>