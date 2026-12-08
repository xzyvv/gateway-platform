<template>
  <div class="tester-page">
    <!-- 顶部说明 -->
    <TesterIntro :supports-write="supportsWrite" @scroll-to-batch-write="scrollToBatchWrite" />

    <div class="tester-grid">
      <!-- 左侧：选择 + 操作 -->
      <el-card class="control-card" shadow="never">
        <SectionHeader title="当前点位" icon="Cpu" />

        <el-alert
          v-if="!selectedPoint"
          class="pick-point-hint"
          type="info"
          :closable="false"
          show-icon
          title="请先在页面顶部的「当前目标」中选择设备与点位"
        />

        <DeviceCapsBadges
          :selected-protocol="selectedProtocol"
          :caps-known="capsKnown"
          :supports-write="supportsWrite"
          :supports-batch-read="supportsBatchRead"
          :supports-scan-slaves="supportsScanSlaves"
          :supports-diag="supportsDiag"
        />

        <CurrentValuePanel
          :has-point="!!selectedPoint"
          :current-value="currentValue"
          :value-loading="valueLoading"
          :value-error="valueError"
          :value-unit="selectedPointType"
          :value-quality="valueQuality"
          :value-read-at="valueReadAt"
          :value-reason="valueReason"
          :value-advice="valueAdvice"
          :diag-loading="diagLoading"
          :supports-diag="supportsDiag"
          @read="doRead"
          @diag="doDiag"
        />

        <WriteSection
          v-model:write-value="writeValue"
          :has-point="!!selectedPoint"
          :supports-write="supportsWrite"
          :caps-known="capsKnown"
          :selected-protocol="selectedProtocol"
          :write-loading="writeLoading"
          @write="doWrite"
        />
      </el-card>

      <!-- 右侧：操作记录 -->
      <OperationLogPanel :logs="logs" @copy-all="copyAllLogs" @export="exportLogs" @clear="clearLog" />
    </div>

    <!-- 批量写入：仅当协议声明 supports_write 时显示 -->
    <BatchWritePanel
      v-if="supportsWrite"
      :points="points"
      :device-id="selectedDevice"
      @log="addLog"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * 点位读写测试页（协议仿真 / 点位读写调试）
 *
 * 页面职责：选设备与点位 → 读取当前值 / 写入测试值 / 协议诊断 → 批量写入多点位，
 * 全过程写入右侧「操作记录」并附原始报文 HEX。
 *
 * 本文件只保留「状态 + 请求编排」，展示部分按区块拆到同目录 components/ 下：
 * - components/TesterIntro.vue        顶部说明条
 * - components/DeviceCapsBadges.vue    当前设备的协议能力徽标
 * - components/CurrentValuePanel.vue  当前值展示 + 读取/协议诊断按钮
 * - components/WriteSection.vue       写入区（按 supports_write 显隐）
 * - components/OperationLogPanel.vue  右侧操作记录（含原始报文 HEX）
 * - components/BatchWritePanel.vue    批量写入（多点位）
 */
import { ref, computed, watch } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { useReadPointNow } from '@/composables/data/useReadPointNow'
import { confirmPointWrite, usePointWrite } from '@/composables/data/usePointWrite'
import { getProtocolDiag } from '@/api/acquisition/protocols'
import { recordRead as recordDeviceRead } from '@/utils/device/deviceComms'
import { useObjectSession } from '@/composables/acquisition/useObjectSession'
import { useProtocolGates } from '@/composables/acquisition/useProtocolGates'
import { extractErrorMessage } from '@/utils/error/errorHandler'
import { withDiagHint } from '@/utils/error/diagHints'
import { toPointReadView } from '@/utils/device/pointReadResult'
import { formatClock } from '@/utils/time/datetime'
import { csvFilename, downloadTableCsv } from '@/utils/csv/exportCsv'
import { copyText } from '@/utils/ui/clipboard'
import { getPackets } from '@/api/protocolTools/packetCapture'
import TesterIntro from './components/TesterIntro.vue'
import DeviceCapsBadges from './components/DeviceCapsBadges.vue'
import CurrentValuePanel from './components/CurrentValuePanel.vue'
import WriteSection from './components/WriteSection.vue'
import OperationLogPanel from './components/OperationLogPanel.vue'
import BatchWritePanel from './components/BatchWritePanel.vue'
import type { LogEntry } from './components/OperationLogPanel.vue'
import { useUnmountedGuard } from '@/composables/core/useUnmountedGuard'

const { readOnce } = useReadPointNow()
const { writeOnce } = usePointWrite()

// 统一对象会话：设备/点位选择与点位选项都由全局会话条共享，本页不再维护第二份。
// devices 用于协议能力推导（useProtocolGates 需要设备协议字段）。
const {
  device: selectedDevice,
  point: selectedPoint,
  devices,
  points,
} = useObjectSession()
// 协议能力门控（口径见 useProtocolGates）：能力未知一律按不支持处理
const { selectedProtocol, capsKnown, supportsWrite, supportsBatchRead, supportsScanSlaves, supportsDiag } =
  useProtocolGates(devices, selectedDevice)

const currentValue = ref<number | string>('—')
const valueLoading = ref(false)
const valueError = ref(false)
/** 统一读结果呈现的其余字段：质量 / 读取时间 / 失败原因 / 处置建议 */
const valueQuality = ref('')
const valueReadAt = ref('')
const valueReason = ref('')
const valueAdvice = ref('')
const writeLoading = ref(false)
const writeValue = ref<number | null>(null)
const diagLoading = ref(false)

const logs = ref<LogEntry[]>([])

const { isUnmounted } = useUnmountedGuard()

const selectedPointObj = computed(() =>
  points.value.find((p) => p.id === selectedPoint.value),
)
const selectedPointType = computed(() => selectedPointObj.value?.data_type || selectedPointObj.value?.protocol || '')

function addLog(type: LogEntry['type'], tag: string, message: string): LogEntry {
  const time = formatClock()
  const entry: LogEntry = { time, type, tag, message }
  logs.value.unshift(entry)
  if (logs.value.length > 100) logs.value.pop()
  return entry
}

/**
 * 从抓包缓冲取本次读写时间窗内的原始报文（请求/响应 HEX），附到操作记录上。
 * 空态文案承诺了「收发的报文与结果会记录在这里」——没有抓包能力（旧版网关）
 * 或缓冲已被清空时静默跳过，不影响读写主流程。
 */
async function attachFrames(entry: LogEntry, startedAtMs: number, bus: string) {
  try {
    const pkts = await getPackets(30)
    if (isUnmounted()) return
    // 起点放宽 250ms 容忍前后端时钟偏差；按总线过滤（抓包缓冲是全局共享的），
    // 时间正序最多取 4 帧——一对请求/响应足够定位问题
    const hit = pkts
      .filter((p) => (!bus || p.bus === bus) && p.time >= startedAtMs - 250)
      .sort((a, b) => a.time - b.time)
      .slice(0, 4)
    if (hit.length) entry.frames = hit.map((p) => ({ direction: p.direction, hex: p.hex }))
  } catch {
    /* 抓包接口不可用：报文展示是增强能力，缺省不报错 */
  }
}

/**
 * 设备/点位变化（用户改选、共享目标回退、深链还原）都重置上一轮的读值，
 * 避免把 A 点位的当前值显示在 B 点位下面。点位列表加载与失效清理已由
 * useObjectSession 的模块级 watch 统一负责（含过期响应丢弃）。
 */
watch([selectedDevice, selectedPoint], () => {
  resetReadView()
})

function resetReadView() {
  currentValue.value = '—'
  valueError.value = false
  valueQuality.value = ''
  valueReadAt.value = ''
  valueReason.value = ''
  valueAdvice.value = ''
}

function onPointChange() {
  resetReadView()
  // 切换点位时清空写入值，避免上一轮输入被误用到新点位
  writeValue.value = null
}
// 全局条改选点位不会触发原组件的 @change，这里用 watch 覆盖所有改选路径。
watch(selectedPoint, () => onPointChange())

async function doRead() {
  if (!selectedPoint.value) return
  valueLoading.value = true
  valueError.value = false
  const ptName = selectedPointObj.value?.name || selectedPoint.value
  const bus = selectedPointObj.value?.bus || ''
  const startedAtMs = Date.now()
  try {
    const outcome = await readOnce(selectedPoint.value)
    if (isUnmounted()) return
    const latency = outcome.latencyMs
    const pt = selectedPointObj.value
    // 呈现统一走共享读结果视图：质量 / 读取时间 / 原因 / 处置建议不再各写一套
    const view = toPointReadView(outcome)
    valueQuality.value = view.qualityText
    valueReadAt.value = view.readAt
    valueReason.value = view.reason
    valueAdvice.value = view.advice
    if (view.ok) {
      currentValue.value = view.valueText
      const entry = addLog('success', '读取', `${ptName} = ${currentValue.value} (${latency.toFixed(0)}ms)`)
      void attachFrames(entry, startedAtMs, bus)
      if (pt) {
        recordDeviceRead(pt.device_id || pt.id, true, latency)
      }
    } else {
      valueError.value = true
      currentValue.value = '—'
      // 现场排障需要"下一步做什么"，而不是只看到底层错误串
      const entry = addLog('danger', '读取', `${ptName} 读取失败: ${view.reason}。${view.advice}`)
      void attachFrames(entry, startedAtMs, bus)
      if (pt) {
        recordDeviceRead(pt.device_id || pt.id, false, latency)
      }
    }
  } finally {
    if (!isUnmounted()) valueLoading.value = false
  }
}

/**
 * 协议诊断：后端调 Collector::diag（s7comm 读 SZL / bacnet 发 Who-Is / iec104 建链+总召唤 /
 * gpio 读芯片节点）。
 * 每个运行实例（总线）一条结果写入操作记录，便于和读取日志并排比对。
 * 后端对未暂停采集的总线返回 executed=false + 原因（诊断与采集争用同一链路），
 * 这里如实展示原因并提示下一步动作，不自动暂停用户的生产采集。
 */
async function doDiag() {
  const proto = selectedProtocol.value
  if (!proto) return
  diagLoading.value = true
  try {
    const resp = await getProtocolDiag(proto)
    if (isUnmounted()) return
    if (!resp.entries.length) {
      addLog('warning', '协议诊断', `${proto} 没有运行中的采集实例`)
      return
    }
    for (const e of resp.entries) {
      addLog(
        e.executed ? 'success' : 'warning',
        '协议诊断',
        `${proto}@${e.bus}: ${e.detail}`,
      )
    }
    const failed = resp.entries.filter((e) => !e.executed).length
    if (failed) {
      ElMessage.warning(`有 ${failed} 个总线未执行诊断，原因见操作记录`)
    }
  } catch (e) {
    if (!isUnmounted()) {
      const msg = extractErrorMessage(e, '未知错误')
      addLog('danger', '协议诊断', `${proto} 诊断失败: ${msg}`)
      ElMessage.error(`协议诊断失败：${msg}`)
    }
  } finally {
    if (!isUnmounted()) diagLoading.value = false
  }
}

async function doWrite() {
  if (!selectedPoint.value) return
  if (writeValue.value === null || !Number.isFinite(writeValue.value)) {
    ElMessage.warning('请输入有效的数值')
    return
  }
  const ptName = selectedPointObj.value?.name || selectedPoint.value
  const target = writeValue.value
  if (!(await confirmPointWrite([{ id: selectedPoint.value, value: target }], ptName))) return
  if (isUnmounted()) return
  writeLoading.value = true
  const startedAtMs = Date.now()
  const bus = selectedPointObj.value?.bus || ''
  try {
    // 统一写入口：单点写仍传单元素数组，单/批分发由后端决定
    const outcome = await writeOnce(selectedPoint.value, target)
    if (isUnmounted()) return
    if (!outcome.ok) {
      const msg = withDiagHint(outcome.error)
      if (outcome.uncertain) {
        // 结果未知：设备可能已执行，只是没收到应答——提示但不阻断，
        // 由操作员读回核实后自行决定是否重试
        const entry = addLog('warning', '写入', `${ptName} 写入结果未知: ${msg}`)
        void attachFrames(entry, startedAtMs, bus)
        ElMessage.warning(`写入结果未知：${msg}`)
        return
      }
      // 失败同样附报文：请求帧可能已发出（超时/异常码场景只有请求没有响应）
      const entry = addLog('danger', '写入', `${ptName} 写入失败: ${msg}`)
      void attachFrames(entry, startedAtMs, bus)
      ElMessage.error(`写入失败：${msg}`)
      return
    }
    const entry = addLog('success', '写入', `${ptName} ← ${outcome.value ?? target}（结果: ${outcome.status}）`)
    void attachFrames(entry, startedAtMs, bus)
    writeValue.value = null
    await doRead()
  } finally {
    if (!isUnmounted()) writeLoading.value = false
  }
}

/** 页首跳转：批量写入卡片在页面底部，长页下容易错过 */
function scrollToBatchWrite() {
  document.querySelector('.batch-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

function clearLog() {
  logs.value = []
}

/**
 * 复制全部操作记录为纯文本：比导出 CSV 更常用——现场直接把几轮失败记录
 * 贴进群/工单里讨论，不用先落一个文件再传。
 * 倒序的 logs 翻回时间正序，与导出 CSV 的口径一致。
 */
function copyAllLogs() {
  if (!logs.value.length) return
  const text = [...logs.value]
    .reverse()
    .map((l) => {
      const frames = (l.frames ?? [])
        .map((f) => `${f.direction === 'request' ? '请求' : '响应'}: ${f.hex}`)
        .join('\n')
      return [`[${l.time}] ${l.tag} ${l.message}`, frames].filter(Boolean).join('\n')
    })
    .join('\n\n')
  void copyText(text, `已复制 ${logs.value.length} 条操作记录`)
}

/** 导出操作记录为 CSV：读写测试的收发记录是现场排障证据，支持导出后随工单交付 */
function exportLogs() {
  if (!logs.value.length) return
  // logs 是倒序（最新在前），导出时翻转为时间正序便于阅读
  downloadTableCsv(
    ['时间', '类型', '标签', '内容', '请求帧 HEX', '响应帧 HEX'],
    [...logs.value].reverse().map((l) => [
      l.time,
      l.type,
      l.tag,
      l.message,
      l.frames?.find((f) => f.direction === 'request')?.hex ?? '',
      l.frames?.find((f) => f.direction === 'response')?.hex ?? '',
    ]),
    csvFilename('tester-log'),
  )
  ElMessage.success(`已导出 ${logs.value.length} 条操作记录`)
}

</script>

<style scoped src="./Tester.css"></style>
