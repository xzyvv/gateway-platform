<template>
  <div class="north-status">
    <!-- W80: 与 VISUAL_SPEC §8.2 一致——使用 card-header + section-header::before 渐变装饰条（保持原 div 结构避免 v-loading 嵌套问题） -->
    <SectionHeader title="上行状态" icon="Share">
      <template #extra>
        <el-tag type="info" effect="plain" round size="small" class="count-badge">
          共 {{ status.channels.length }} 个上行通道
        </el-tag>
      </template>
      <el-button type="primary" size="small" @click="load" :loading="loading">
      <el-icon><Refresh /></el-icon> 刷新
      </el-button>
      <el-tooltip content="每 10 秒自动刷新" placement="top">
      <el-switch v-model="autoRefresh" active-text="自动刷新" @change="toggleAuto" />
      </el-tooltip>
    </SectionHeader>

    <!-- 骨架分支：与真实卡片区等宽等高占位，数据到达时布局不跳（尺寸走 SkeletonBlock） -->
    <template v-if="loading">
      <SkeletonBlock height="56px" radius="var(--radius-table)" style="margin-bottom: 16px" />
      <el-row :gutter="16" v-if="status.aggregated" class="sk-agg">
        <el-col :span="6" v-for="i in 4" :key="`agg-${i}`">
          <SkeletonBlock height="72px" radius="var(--radius-table)" />
        </el-col>
      </el-row>
      <el-row :gutter="16">
        <el-col :xs="24" :sm="12" :md="8" v-for="i in 6" :key="`ch-${i}`">
          <el-card shadow="never" class="channel-card">
            <SkeletonBlock variant="text" width="60%" height="16px" style="margin-bottom: 12px" />
            <SkeletonBlock variant="text" width="85%" height="13px" style="margin-bottom: 8px" />
            <SkeletonBlock variant="text" width="85%" height="13px" style="margin-bottom: 8px" />
            <SkeletonBlock variant="text" width="50%" height="13px" />
          </el-card>
        </el-col>
      </el-row>
    </template>

    <template v-else>
      <!-- 1. 一句话结论：现场第一个问题是「上行到底通没通」，这里把通道 / Server /
           透传三方状态折算成一句结论 + 问题清单，其余数字与明细按层级向下展开。 -->
      <el-alert
        :type="verdictAlertType(health.verdict)"
        :closable="false"
        show-icon
        class="mb-16 health-alert"
        :title="`${health.title}｜${health.summary}`"
      >
        <ul v-if="health.issues.length > 0" class="health-issues">
          <li v-for="(it, i) in health.issues" :key="i" :class="`issue-${it.level}`">
            {{ it.text }}
          </li>
        </ul>
      </el-alert>

      <!-- 2. KPI：只保留全网口径的 4 个数，逐通道细节放到下方主表 -->
      <el-row :gutter="16" v-if="status.aggregated">
        <el-col :xs="12" :sm="12" :md="6" v-for="d in aggStats" :key="d.label">
          <StatCard :label="d.label" :value="d.value" :color="d.color" class="mb-16" />
        </el-col>
      </el-row>
      <!-- 两个队列不是同一个数：这里的「消息队列积压」是北向待发消息数；
           采集队列长度（含容量淘汰线占比）是另一个队列，在本页下方的「断连续传」。
           不写清会让现场把两个数字互相换算，得出错误的处置结论。 -->
      <p v-if="status.aggregated" class="queue-scope-note">
        「消息队列积压」是北向待发消息数；采集队列长度（含容量淘汰线占比）是另一个队列，见本页下方的「断连续传」。
      </p>

      <el-alert
        v-if="queueAbnormal"
        type="warning"
        :closable="false"
        show-icon
        class="mb-16 queue-abnormal-alert"
        title="消息队列出现积压或发送失败，建议先查看积压分布，再决定重试、排空或调整上行。"
      >
        <el-button type="warning" size="small" class="queue-next-action" @click="showQueue = true">
          前往积压处置
        </el-button>
      </el-alert>

      <!-- 采集队列观测（原「运维监控 › 运行观测 › 断连续传」）：观测与处置同页，
           不再为了「看积压」跳到另一个 Hub；本页也是采集队列长度的权威视图。 -->
      <DataBuffering class="mb-16" />

      <!-- 扇出订阅 Lagged 丢帧：通道消费不及导致批次被丢弃，属真实数据缺口，必须显式提示 -->
      <el-alert
        v-if="laggedDropped > 0"
        type="warning"
        :closable="false"
        show-icon
        class="mb-16"
        :title="`上行扇出累计丢帧 ${laggedDropped} 批次（通道处理不及，请检查北向连通性与处理能力）`"
      />

      <!-- 3. 主表：通道是上行链路的主体，逐通道一行看完启用/连接/队列/最近错误 -->
      <el-card shadow="never" class="section-card">
        <template #header>
          <div class="card-head">
            <strong>上行通道</strong>
            <span class="card-sub">启用与连接态分开表达；已停用的通道不计入连接数</span>
            <el-button class="queue-triage-button" size="small" @click="showQueue = true">
              <el-icon><Cpu /></el-icon> 队列排障 / 排空
            </el-button>
          </div>
        </template>
        <DataTable
          :data="status.channels"
          :columns="channelColumns"
          row-key="name"
          max-height="360px"
          empty-text="暂无上行通道"
        />
      </el-card>

      <!-- 设备端真实死信：数据在网关本地（北向永久失败的数据批次），与采集队列观测、
           队列排障同属「发不出去的数据」这一域，故与本页同页处置。 -->
      <DeviceDeadLetterPanel class="mb-16" />

      <!-- 4. 折叠明细：对外服务与透传会话是辅助判断，默认收起，需要时再展开 -->
      <el-collapse class="detail-collapse">
        <el-collapse-item v-if="servers.length > 0" name="servers">
          <template #title>
            对外服务 Server（{{ servers.filter(s => s.running).length }}/{{ servers.length }} 运行中）
          </template>
          <el-row :gutter="16">
            <el-col :xs="24" :sm="12" :md="8" v-for="srv in servers" :key="srv.name">
              <el-card shadow="never" class="channel-card">
                <div class="channel-head">
                  <div class="head-left">
                    <el-icon :style="{ color: srv.running ? 'var(--text-success)' : 'var(--text-danger)', fontSize: '1.125rem' }">
                      <Cpu />
                    </el-icon>
                    <span class="channel-name">{{ srv.name }}</span>
                  </div>
                  <el-tag v-if="srv.running" size="small" type="success" effect="dark" round>运行中</el-tag>
                  <el-tag v-else size="small" type="danger" effect="dark" round>已停止</el-tag>
                </div>
              </el-card>
            </el-col>
          </el-row>
        </el-collapse-item>

        <el-collapse-item name="passthrough">
          <template #title>
            透传会话（{{ passthrough.enabled ? '已启用' : '未启用' }} · {{ passthrough.sessions.length }} 个活动会话）
          </template>
          <el-alert
            v-if="!passthrough.enabled"
            type="info"
            :closable="false"
            show-icon
            class="mb-16"
            title="透传模式未启用：上位机无法通过北向报文直通南向总线。如需启用请到「系统 › 运行参数」配置 modbus_passthrough。"
          />
          <el-alert
            v-else-if="passthrough.sessions.length === 0"
            type="info"
            :closable="false"
            show-icon
            class="mb-16"
            title="透传模式已启用，当前无活动会话。"
          />
          <el-row v-else :gutter="16">
            <el-col :xs="24" :sm="12" :md="8" v-for="s in passthrough.sessions" :key="s.id">
              <el-card shadow="never" class="channel-card">
                <div class="channel-head">
                  <div class="head-left">
                    <el-icon :style="{ color: 'var(--color-primary)', fontSize: '1.125rem' }">
                      <Connection />
                    </el-icon>
                    <span class="channel-name">{{ s.id }}</span>
                  </div>
                  <el-tag size="small" type="primary" effect="dark" round>会话中</el-tag>
                </div>
                <div class="channel-body">
                  <div class="channel-meta">
                    <span class="meta-label">总线</span>
                    <span class="meta-value">{{ s.bus }}</span>
                  </div>
                  <div class="channel-meta">
                    <span class="meta-label">开始时间</span>
                    <span class="meta-value">{{ formatSessionTime(s.started_at) }}</span>
                  </div>
                  <div class="channel-meta">
                    <span class="meta-label">超时</span>
                    <span class="meta-value">{{ s.timeout_ms }} ms</span>
                  </div>
                </div>
              </el-card>
            </el-col>
          </el-row>
        </el-collapse-item>
      </el-collapse>
    </template>

    <!-- 队列排障：贴着积压指标打开，无需再跳去运维 Hub；组件内部保留原有权限与写保护。 -->
    <el-drawer
      v-model="showQueue"
      title="队列排障"
      :size="DRAWER_SIZE_LG"
      class="queue-triage-drawer"
      destroy-on-close
    >
      <QueueTriage v-if="showQueue" embedded />
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, h, defineAsyncComponent, onMounted, onUnmounted, watch } from 'vue'
import { ElTag } from 'element-plus'
import { usePolling } from '@/composables/core/usePolling'
import { POLL_MS } from '@/composables/core/pollingIntervals'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'
import { useQueryState } from '@/composables/core/useQueryState'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import DeviceDeadLetterPanel from '@/views/uplink/components/DeviceDeadLetterPanel.vue'
/** 采集队列观测（断连续传）：观测与处置同页，不再单独占运维 Hub 的页内分段 */
const DataBuffering = defineAsyncComponent({
  loader: () => import('./DataBuffering.vue'),
  loadingComponent: AsyncTabLoading,
  delay: 200,
})
const { showToast } = useErrorDisplay()
import { Refresh, Connection, Cpu } from '@element-plus/icons-vue'
import type { ColumnDef } from '@/components/DataTable.vue'
import {
  getNorthStatus,
  getPassthroughSessions,
  type NorthChannel,
  type NorthAggregated,
  type NorthServer,
  type PassthroughSession,
} from '@/api/uplink/uplink'
import { computeNorthHealth, verdictAlertType } from '@/utils/health/northHealth'
import { logError } from '@/utils/logger'
import { formatDateTime } from '@/utils/time/datetime'

const status = reactive<{ channels: NorthChannel[]; aggregated?: NorthAggregated }>({
  channels: [],
})
const servers = ref<NorthServer[]>([])
const passthrough = reactive<{ enabled: boolean; sessions: PassthroughSession[] }>({
  enabled: false,
  sessions: [],
})
const loading = ref(false)
const autoRefresh = ref(false)

const laggedDropped = computed(() => status.aggregated?.lagged_dropped_batches || 0)

// 队列排障抽屉：?tool=queue-triage 可刷新/分享；旧 /ops?tab=queue-triage 由路由守卫迁到这里。
const QueueTriage = defineAsyncComponent({ loader: () => import('@/views/uplink/QueueTriage.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const QUEUE_TOOL = 'queue-triage'
const toolParam = useQueryState('tool')
const showQueue = ref(toolParam.value === QUEUE_TOOL)
watch(toolParam, (tool) => { showQueue.value = tool === QUEUE_TOOL })
watch(showQueue, (open) => {
  if (open) {
    if (toolParam.value !== QUEUE_TOOL) toolParam.value = QUEUE_TOOL
  } else if (toolParam.value === QUEUE_TOOL) {
    toolParam.value = ''
  }
})

/** C2: 通道 / 对外服务 / 透传会话统一折算成一个结论 */
const health = computed(() =>
  computeNorthHealth({
    channels: status.channels,
    servers: servers.value,
    passthrough: { enabled: passthrough.enabled, sessions: passthrough.sessions },
    laggedDropped: laggedDropped.value,
    pendingMessages: status.aggregated?.pending_messages ?? 0,
    queueThresholds: status.aggregated?.queue_thresholds,
  }),
)

/** 通道待发量是否达预警线：阈值来自后端，未下发时不着色（不猜测口径） */
function queueWarn(ch: NorthChannel): boolean {
  const warn = status.aggregated?.queue_thresholds?.warning
  return warn != null && (ch.queue_length ?? 0) >= warn
}

/** 仅使用后端阈值、已有积压量或失败计数判断异常，不另造队列告警阈值。 */
const queueAbnormal = computed(() => {
  if (!status.aggregated) return false
  // 少量 pending 是正常发送过程，不等于积压；只在达到后端阈值、存在失败计数
  // 或健康检查已明确报告队列/发送异常时显示处置入口。
  if (status.channels.some((ch) => queueWarn(ch) || (ch.extra?.failed_count ?? 0) > 0)) return true
  return health.value.issues.some((it) => /积压|队列|发送失败/.test(it.text))
})

/** 会话开始时间：后端可能给秒或毫秒，统一按毫秒展示 */
function formatSessionTime(t: number) {
  if (!t) return '-'
  return formatDateTime(t > 1e12 ? t : t * 1000)
}

const aggStats = computed(() => {
  if (!status.aggregated) return []
  const a = status.aggregated
  const all = a.mqtt + a.http
  const connected = a.mqtt_connected + a.http_connected
  return [
    { label: '上行通道总数', value: all, color: 'var(--text-primary)' },
    { label: '已连接', value: connected, color: 'var(--text-success)' },
    { label: '消息队列积压', value: a.pending_messages, color: 'var(--text-warning)' },
    { label: '上行消息总数', value: a.total_messages_sent, color: 'var(--color-primary)' },
  ]
})

/**
 * 主表列：状态列与卡片时期保持同一口径——「已停用 / 已连接 / 未连接 / 无连接态」
 * 四种，配置态（enabled）与运行态（connected）不混在一个词里。
 */
function channelState(ch: NorthChannel): { label: string; type: 'success' | 'danger' | 'info' | 'warning' } {
  if (!ch.enabled) return { label: '已停用', type: 'info' }
  if (ch.connected === true) return { label: '已连接', type: 'success' }
  if (ch.connected === false) return { label: '未连接', type: 'danger' }
  return { label: '无连接态', type: 'warning' }
}

const channelColumns: ColumnDef<NorthChannel>[] = [
  { key: 'name', title: '通道', minWidth: 150 },
  { key: 'type', title: '类型', width: 84 },
  {
    key: 'state',
    title: '状态',
    width: 100,
    cell: (row) => {
      const s = channelState(row)
      return h(ElTag, { size: 'small', type: s.type, effect: 'dark' }, () => s.label)
    },
  },
  {
    key: 'queue_length',
    title: '队列长度',
    width: 100,
    align: 'right',
    cell: (row) =>
      h(
        'span',
        { class: queueWarn(row) ? 'queue-warn' : '', title: queueWarn(row) ? '已达后端预警阈值' : '' },
        String(row.queue_length ?? 0),
      ),
  },
  {
    key: 'last_error',
    title: '最近错误',
    minWidth: 180,
    cell: (row) => {
      const err = row.extra.last_error
      if (!err) return '—'
      return h('span', { class: 'last-error', title: err }, err)
    },
  },
  {
    key: 'broker',
    title: 'Broker',
    minWidth: 140,
    cell: (row) => (row.type === 'mqtt' ? row.extra.broker || '—' : '—'),
  },
  {
    key: 'circuit',
    title: '断路器',
    width: 90,
    cell: (row) => {
      if (row.type !== 'mqtt') return '—'
      return h(
        ElTag,
        { size: 'small', type: row.extra.circuit_open ? 'danger' : 'success', effect: 'plain' },
        () => (row.extra.circuit_open ? '已熔断' : '正常'),
      )
    },
  },
  {
    key: 'counts',
    title: '成功/失败',
    width: 100,
    cell: (row) =>
      row.type === 'http' ? `${row.extra.success_count || 0} / ${row.extra.failed_count || 0}` : '—',
  },
  {
    key: 'latency',
    title: '平均延迟',
    width: 100,
    align: 'right',
    cell: (row) =>
      row.type === 'http' && row.extra.avg_latency_ms != null ? `${row.extra.avg_latency_ms} ms` : '—',
  },
]

async function load() {
  loading.value = true
  try {
    // 两个接口各自 fail-soft：任一不可用不应把整页打成空白（仍要展示已知部分）
    // 第 1 期冗余收口：Server 存活列表已并入 `/api/north/status` 的 `servers` 字段。
    const [res, pt] = await Promise.all([
      getNorthStatus().catch(() => null),
      getPassthroughSessions().catch(() => null),
    ])
    if (res) {
      status.channels = res.channels || []
      status.aggregated = res.aggregated
      servers.value = res.servers || []
    }
    if (pt) {
      passthrough.enabled = !!pt.enabled
      passthrough.sessions = pt.sessions || []
    }
  } catch (e) {
    showToast(e, '加载上行状态失败')
    logError('uplink-north', e)
  } finally {
    loading.value = false
  }
}

// 自动刷新轮询：usePolling 统一提供隐藏暂停 / 失败退避 / 卸载清理
const { start: startPoll, stop: stopPoll } = usePolling(load, POLL_MS.relaxed, { autoStart: false })

function toggleAuto(val: boolean) {
  if (val) {
    startPoll()
    // W81: 开启后立即加载一次，避免用户等待 10 秒才能看到首批数据。
    load()
  } else {
    stopPoll()
  }
}

onMounted(load)

onUnmounted(() => {
  // B5: 离开页面时同步重置 autoRefresh=false，避免下次进入页面 autoRefresh=true
  // 但轮询已停止的不一致状态（toggleAuto(true) 才会重新启动）。
  autoRefresh.value = false
})
</script>

<style scoped>
.north-status { padding: 0px; }
.mb-16 { margin-bottom: 16px; }
.queue-scope-note { margin: 0 0 12px; font-size: 0.75rem; color: var(--text-secondary); }
.queue-scope-note a { color: var(--color-primary); text-decoration: none; }
.queue-scope-note a:hover { text-decoration: underline; }

/* C2 统一结论：标题一行说结论，问题清单可逐条对照现场 */
.health-issues {
  margin: 6px 0 0;
  padding-left: 18px;
  font-size: 0.8125rem;
  line-height: 1.7;
}
.health-issues .issue-error { color: var(--text-danger); }
.health-issues .issue-warning { color: var(--text-warning); }

/* 主表卡片：标题 + 一句口径说明，避免用户把「已启用」读成「已连接」 */
.section-card { margin-bottom: 16px; }
.card-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.queue-triage-button { margin-left: auto; }
.card-sub { font-size: 0.75rem; font-weight: 400; color: var(--text-secondary); }
.last-error {
  display: inline-block;
  max-width: 100%;
  color: var(--text-danger);
  font-size: 0.75rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
}
.queue-warn { color: var(--text-warning); font-weight: 700; }

/* 折叠明细：默认收起，展开后仍是原来的卡片样式 */
.detail-collapse { margin-top: 4px; }

.channel-card {
  border-radius: var(--radius-card); margin-bottom: 16px;
  border: 1px solid var(--border-base);
}
.channel-head {
  display: flex; justify-content: space-between; align-items: center;
  margin-bottom: 12px;
}
.head-left { display: flex; align-items: center; gap: 8px; }
.channel-name { font-size: 0.9375rem; font-weight: 600; color: var(--text-primary); }
.channel-body { display: flex; flex-direction: column; gap: 8px; }
.channel-meta { display: flex; justify-content: space-between; align-items: center; font-size: 0.8125rem; }
.meta-label { color: var(--text-secondary); }
.meta-value { color: var(--text-regular); font-weight: 500; }
.meta-value.broker { font-family: monospace; font-size: 0.75rem; }
.ok { color: var(--text-success); }
.fail { color: var(--text-danger); }

/* 骨架占位样式：与真实 channel-card / StatCard 等宽等高 */
.sk-agg { margin-bottom: 16px; }
</style>
