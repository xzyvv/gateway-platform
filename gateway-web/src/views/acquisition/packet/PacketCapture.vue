<template>
  <div class="cap">
    <SectionHeader title="报文捕获" icon="Monitor" />

    <FilterToolbar v-model="filters" :fields="filterFields" class="toolbar">
      <el-button type="primary" size="small" @click="toggleCapture" :icon="capturing ? VideoPause : VideoPlay">{{ capturing ? '停止' : '开始抓包' }}</el-button>
      <el-button size="small" @click="clear">清空</el-button>
      <el-button size="small" :disabled="!filtered.length" @click="copyFiltered">复制报文</el-button>
      <el-button size="small" :disabled="!filtered.length" @click="exportFiltered">导出 CSV</el-button>
      <el-button size="small" :disabled="!filtered.length" @click="saveAsReplaySession">保存为回放会话</el-button>
      <span class="count" aria-live="polite">共 {{ packets.length }} 包{{ filtered.length !== packets.length ? `（筛选后 ${filtered.length} 包）` : '' }}</span>
    </FilterToolbar>

    <DataTable
      :data="filtered"
      :columns="columns"
      row-key="id"
      :row-class-name="rowClass"
      :max-height="600"
      :loading="loading"
      :error="loadError"
      :empty-text="emptyText"
      @retry="safeLoad"
    />

    <el-drawer v-model="detailVisible" title="报文详情" :size="DRAWER_SIZE_MD">
      <div v-if="current" class="detail">
        <el-descriptions :column="1" border>
          <el-descriptions-item label="方向">{{ current.direction === 'request' ? '请求' : '响应' }}</el-descriptions-item>
          <el-descriptions-item label="设备">{{ current.deviceName }}</el-descriptions-item>
          <el-descriptions-item label="总线">{{ current.bus }}</el-descriptions-item>
          <el-descriptions-item label="时间">{{ formatDateTime(current.time) }}</el-descriptions-item>
          <el-descriptions-item label="延迟">{{ current.delayMs ? `${current.delayMs}ms` : '-' }}</el-descriptions-item>
          <el-descriptions-item label="解析">{{ current.parsed || '-' }}</el-descriptions-item>
        </el-descriptions>
        <h4>原始报文
          <el-button size="small" link @click="copyCurrent">复制</el-button>
          <el-button size="small" link type="primary" @click="sendToEditor()">发送到报文编辑</el-button>
        </h4>
        <!-- 审查#7：HEX + ASCII 双栏对照，取代单栏 hex 文本 -->
        <HexAsciiView :hex="current.hex" />
      </div>
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { h, ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { usePolling } from '@/composables/core/usePolling'
import { POLL_MS } from '@/composables/core/pollingIntervals'
import { useRouter } from 'vue-router'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'
import { useQueryState } from '@/composables/core/useQueryState'
import { DRAWER_SIZE_MD } from '@/composables/core/drawerSizes'
const { showToast } = useErrorDisplay()
import { ElButton, ElTag } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import {VideoPlay, VideoPause} from '@element-plus/icons-vue'
import type { ColumnDef } from '@/components/DataTable.vue'
import { actionColumn } from '@/composables/core/commonColumns'
import {startCapture, stopCapture, getPackets, clearPackets, saveReplaySession, type Packet, type ReplaySession} from '@/api/protocolTools'
import FilterToolbar, { type FilterField } from '@/components/FilterToolbar.vue'
import { useDebugTargets } from '@/composables/acquisition/useDebugTargets'
import { copyText } from '@/utils/ui/clipboard'
import { csvFilename, downloadTableCsv } from '@/utils/csv/exportCsv'
import { formatDateTime, formatTimeOfDay } from '@/utils/time/datetime'
import { extractErrorMessage } from '@/utils/error/errorHandler'
import HexAsciiView from '@/components/industrial/HexAsciiView.vue'

const packets = ref<Packet[]>([])
const capturing = ref(false)
const loading = ref(false)
/** 加载失败文案（空串 = 正常）：交给 DataTable 统一渲染错误条 + 重试 */
const loadError = ref('')
// 筛选条件与 URL 双向同步：切 tab 返回后还原，且可刷新/分享带筛选的链接。
// 键名带 f 前缀：裸 bus/device 是对象会话的调试目标，页面筛选不能占用（见 frontend-url-params.md）
const qsBus = useQueryState('fbus')
const qsDevice = useQueryState('fdevice')
const filters = ref<{ bus: string; device: string }>({ bus: qsBus.value, device: qsDevice.value })
watch(filters, (f) => {
  qsBus.value = f.bus
  qsDevice.value = f.device
}, { deep: true })
// keep-alive 下从诊断/通知再次跳入时组件不会重建：URL 是新的事实源，
// 外部改写 fbus/fdevice 后同步到筛选；自身写回时值相等，不会循环。
// （顶部统一会话条改的是裸 bus/device，不再影响本页筛选。）
watch([qsBus, qsDevice], ([bus, device]) => {
  if (bus !== filters.value.bus) filters.value.bus = bus
  if (device !== filters.value.device) filters.value.device = device
})
// 总线筛选选项来自真实配置（port_name），与报文体 bus 字段一致；不再用静态 BUSES 常量
const { busOptions } = useDebugTargets()
const filterFields = computed<FilterField[]>(() => [
  { key: 'bus', type: 'select', placeholder: '总线', width: 160, options: busOptions.value },
  { key: 'device', type: 'input', placeholder: '设备 ID', width: 140 },
])

const filtered = computed(() => packets.value.filter((p) => (!filters.value.bus || p.bus === filters.value.bus) && (!filters.value.device || p.deviceId.includes(filters.value.device))))

/**
 * 空态要分清三种「没内容」，否则现场无从判断下一步：
 * 压根没开始抓（该去点按钮）/ 抓了但链路上没报文（该去查设备）/ 被筛选条件筛没了（该去改筛选）。
 */
const emptyText = computed(() => {
  if (packets.value.length > 0) return '当前筛选条件下没有报文'
  if (capturing.value) return '已开始抓包，当前总线上还没有报文往来'
  return '尚未开始抓包 —— 点「开始抓包」后这里会实时显示收发报文'
})

// 方向底色：请求蓝 / 响应绿，取代原 .packet.request / .packet.response
function rowClass(row: Packet) {
  return row.direction === 'request' ? 'row-request' : 'row-response'
}

// 详情抽屉：承载被列省略号截断的完整报文
const detailVisible = ref(false)
const current = ref<Packet | null>(null)
function showDetail(row: Packet) {
  current.value = row
  detailVisible.value = true
}

/**
 * 单条报文整理成纯文本：现场排查需要把报文原文贴给研发，
 * 截图既不可检索也无法复制 hex，这里统一成"时间 + 方向 + 设备 + 帧"的格式。
 */
function packetToText(p: Packet): string {
  const dir = p.direction === 'request' ? '请求' : '响应'
  const time = formatDateTime(p.time)
  const lines = [`[${time}] ${dir} 设备=${p.deviceName} 总线=${p.bus}`]
  if (p.delayMs) lines.push(`延迟: ${p.delayMs}ms`)
  if (p.parsed) lines.push(`解析: ${p.parsed}`)
  lines.push(p.hex)
  return lines.join('\n')
}

function copyCurrent() { if (current.value) void copyText(packetToText(current.value), '报文详情已复制') }
/** 复制当前筛选结果（而非全部）：先筛出故障设备再复制，贴出去的就是要排查的那一段 */
function copyFiltered() { void copyText(filtered.value.map(packetToText).join('\n\n'), `已复制 ${filtered.value.length} 条报文`) }

/** 导出当前筛选结果为 CSV：现场离线环境无法复制粘贴时的交付证据 */
function exportFiltered() {
  downloadTableCsv(
    ['时间', '方向', '设备', '总线', '延迟ms', '报文HEX', '解析'],
    filtered.value.map((p) => [
      formatDateTime(p.time), p.direction === 'request' ? '请求' : '响应',
      p.deviceName, p.bus, p.delayMs ?? '', p.hex, p.parsed,
    ]),
    csvFilename('packet-capture'),
  )
}

/**
 * 把当前筛选结果存成回放会话（#18：抓包 → 回放接线）。
 *
 * 抓包 `Packet` 与回放 `ReplayPacket` 字段高度重合，只需 id/time/direction/hex/parsed；
 * 会话不带总线（执行时由调用方指定），归属由服务端按调用者盖章。
 * 保存的是**当前筛选结果**：先筛出故障设备再存，回放的就是那一段。
 */
async function saveAsReplaySession() {
  const list = filtered.value
  if (!list.length) return
  const first = list[0]!
  const last = list[list.length - 1]!
  const now = Date.now()
  const session: ReplaySession = {
    id: `capture-${now}`,
    name: `抓包 ${formatDateTime(now)}`,
    deviceName: first.deviceName || first.deviceId || '',
    durationMs: Math.max(0, last.time - first.time),
    packetCount: list.length,
    createdAt: now,
    packets: list.map((p) => ({ id: p.id, time: p.time, direction: p.direction, hex: p.hex, parsed: p.parsed })),
  }
  try {
    await saveReplaySession(session)
    ElMessage.success(`已保存回放会话「${session.name}」（${session.packetCount} 帧）`)
  } catch (e) {
    showToast(e, '保存回放会话失败')
  }
}

/** 抓包 → 报文编辑闭环：携带 hex 跳转到编辑器 tab，免去手抄报文 */const router = useRouter()
function sendToEditor(packet: Packet | null = current.value) {
  if (!packet) return
  detailVisible.value = false
  router.push({
    path: '/acquisition/console',
    query: {
      // FE-13：捕获 / 编辑 / 单步已合并为同一页签的三段，直接切到「报文编辑」分段
      tab: 'packet',
      sub: 'packet-editor',
      hex: packet.hex,
      // 连同总线/设备一起带过去：报文编辑可直接沿用同一目标，深链也可复现
      ...(packet.bus ? { bus: packet.bus } : {}),
      ...(packet.deviceId ? { device: packet.deviceId } : {}),
    },
  })
}

// 表格统一走 DataTable；超过阈值自动切虚拟滚动，取代原「仅渲染最近 500 包」的硬截断
const columns: ColumnDef<Packet>[] = [
  {
    key: 'direction',
    title: '方向',
    width: 70,
    cell: (row) => h(ElTag, { size: 'small', type: row.direction === 'request' ? 'primary' : 'success' }, () => (row.direction === 'request' ? '请求' : '响应')),
  },
  { key: 'time', title: '时间', width: 100, cell: (row) => formatTimeOfDay(row.time) },
  { key: 'deviceName', title: '设备', minWidth: 120 },
  { key: 'bus', title: '总线', width: 80 },
  { key: 'delayMs', title: '延迟', width: 80, cell: (row) => (row.delayMs ? `${row.delayMs}ms` : '-') },
  { key: 'hex', title: '报文', minWidth: 260, ellipsis: true, cell: (row) => h('code', { class: 'hex' }, row.hex) },
  { key: 'parsed', title: '解析', minWidth: 200, ellipsis: true, cell: (row) => row.parsed },
  actionColumn<Packet>({
    width: 110,
    fixed: 'right',
    // 详情看完整字段；「编辑」直接从行内重放进报文编辑器，不用先开抽屉再点一次
    cell: (row) => h('span', null, [
      h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => showDetail(row) }, () => '详情'),
      h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => sendToEditor(row) }, () => '编辑'),
    ]),
  }),
]

/**
 * 拉取最近报文。
 *
 * 有意**不**在这里吞异常：本函数同时被轮询调度器调用，`usePolling` 靠 reject
 * 判定失败并做指数退避（见其 backoff 选项）。错误展示统一走两个入口：
 * - 轮询路径 → `usePolling({ onError })`；
 * - 首屏 / 清空后重载 → `safeLoad()`。
 * 两处都只把文案落到 `loadError`，由 DataTable 的错误条 + 重试按钮呈现。
 */
async function load() {
  loading.value = true
  try {
    packets.value = await getPackets(100)
    loadError.value = ''
  } finally {
    loading.value = false
  }
}

/** 非轮询路径的加载：吸收 reject 落到错误态（首屏失败不再变成 unhandled rejection） */
function safeLoad() {
  return load().catch((e: unknown) => {
    loadError.value = extractErrorMessage(e, '报文加载失败')
  })
}

// 抓包轮询：usePolling 统一提供隐藏暂停 / 失败退避 / 卸载清理（后端持续抓包，前端暂停拉取无数据损失）
const { start: startPoll, stop: stopPoll } = usePolling(load, POLL_MS.realtime, {
  autoStart: false,
  // 轮询失败时调度器只退避、不提示：不接管的话界面会一直停在「暂无报文」，
  // 与「链路上确实没有报文往来」无法区分
  onError: (e: unknown) => {
    loadError.value = extractErrorMessage(e, '报文加载失败')
  },
})

function toggleCapture() {
  if (capturing.value) {
    stopCapture(); capturing.value = false
    stopPoll()
  } else {
    startCapture(filters.value.device || undefined); capturing.value = true
    startPoll()
  }
}
async function clear() {
  try {
    await clearPackets()
  } catch (e) {
    showToast(e, '清空失败')
    return
  }
  await safeLoad()
}

onMounted(() => { void safeLoad() })

// 卸载清理：若正在抓包则调用 stopCapture；轮询定时器由 usePolling 在卸载时自动清理。
onUnmounted(() => {
  if (capturing.value) {
    stopCapture()
    capturing.value = false
  }
})
</script>

<style scoped>
.cap { padding: 0px; }
.toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
.count { margin-left: auto; color: var(--el-text-color-secondary); font-size: 0.8125rem; }
.hex { color: var(--el-color-primary); font-size: 0.8125rem; letter-spacing: 1px; font-family: monospace; }
/* el-table 行底色：方向区分（class 由 rowClassName 注入到 <tr>） */
:deep(.row-request) td { background: rgba(var(--color-primary-rgb), 0.05); }
:deep(.row-response) td { background: rgba(var(--color-success-rgb), 0.05); }
</style>