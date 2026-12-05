<template>
  <div class="diag">
    <SectionHeader title="采集诊断" icon="FirstAidKit" />

    <el-card shadow="never" class="section-card">
      <template #header>
        <SectionHeader title="选择诊断点位" icon="Search" />
      </template>
      <el-form :inline="true">
        <!-- N6: 先按设备筛选，再选点位。原实现只有一个全局点位下拉，点位多时
             根本无法定位到目标设备下的点位。 -->
        <el-form-item label="设备">
          <el-select
            v-model="selectedDevice"
            filterable
            clearable
            placeholder="全部设备"
            style="width: 220px"
            :loading="loadingDevices"
          >
            <el-option v-for="d in devices" :key="d.id" :label="`${d.name} (${d.id})`" :value="d.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="点位">
          <el-select
            v-model="selectedPoint"
            filterable
            placeholder="选择要诊断的点位 ID"
            style="width: 300px"
            :loading="loadingPoints"
            no-data-text="该设备下还没有点位"
          >
            <el-option v-for="p in points" :key="p.id" :label="`${p.name || p.id} (${p.id})`" :value="p.id" />
          </el-select>
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :loading="diagnosing" :disabled="!selectedPoint" @click="runDiagnosis">
            <el-icon><VideoPlay /></el-icon> 开始诊断
          </el-button>
        </el-form-item>
        <el-form-item v-if="selectedPoint" class="diag-links">
          <el-button link type="primary" size="small" @click="goPacketCapture">看报文</el-button>
          <el-button link type="primary" size="small" @click="goHistory">看历史</el-button>
          <el-button link type="danger" size="small" @click="goLogs">查日志</el-button>
        </el-form-item>
      </el-form>
      <!-- 空态不只说明「没有数据」，直接给出唯一下一步：去建设备 / 去建点位 -->
      <EmptyState
        v-if="!devices.length && !loadingDevices"
        class="diag-empty"
        description="当前网关还没有设备。诊断需要先有设备与点位，请先到设备列表新增设备。"
        action-text="去设备列表新增"
        :image-size="64"
        @action="goDevices"
      />
      <EmptyState
        v-else-if="selectedDevice && !loadingPoints && !points.length"
        class="diag-empty"
        :description="`设备「${selectedDevice}」下还没有点位，诊断无从取样。请先到点位管理为该设备新增点位。`"
        action-text="去点位管理新增"
        :image-size="64"
        @action="goPoints"
      />
    </el-card>

    <!-- 诊断结果 -->
    <el-card v-if="result" shadow="never" class="section-card" style="margin-top: 16px">
      <template #header>
        <SectionHeader :title="`诊断结果 - ${selectedPointName}`" icon="DataAnalysis">
          <template #extra>
            <el-tag :type="statusType" effect="dark" round size="small">{{ statusLabel }}</el-tag>
          </template>
          <span class="check-time">{{ formatDateTime(result.lastCheckAt) }}</span>
        </SectionHeader>
      </template>

      <el-steps direction="vertical" :active="activeStep" finish-status="success">
        <el-step
          v-for="(s, i) in result.steps"
          :key="i"
          :status="stepStatus(s.status)"
          :title="s.name"
          :description="s.message"
        >
          <template #icon>
            <el-icon class="step-icon" :class="s.status">
              <CircleCheck v-if="s.status === 'pass'" />
              <CircleClose v-else-if="s.status === 'fail'" />
              <Warning v-else-if="s.status === 'warning'" />
              <Clock v-else />
            </el-icon>
          </template>
        </el-step>
      </el-steps>

      <el-alert
        :title="result.suggestion"
        :type="result.status === 'healthy' ? 'success' : result.status === 'degraded' ? 'warning' : 'error'"
        :closable="false"
        show-icon
        style="margin-top: 16px"
      />
      <div v-if="diagnosisFailed" class="result-next-actions">
        <span class="result-next-label">下一步</span>
        <el-button type="primary" size="small" @click="goPacketCapture">查看报文</el-button>
        <el-button size="small" @click="goEditPoint">编辑点位</el-button>
        <el-button link type="danger" size="small" @click="goLogs">查看错误日志</el-button>
      </div>
    </el-card>

    <!-- 诊断说明 -->
    <el-card shadow="never" class="section-card" style="margin-top: 16px">
      <template #header>
        <SectionHeader title="诊断项说明" icon="InfoFilled" />
      </template>
      <el-descriptions :column="1" border size="small">
        <el-descriptions-item label="通信链路">检查串口/TCP 连接是否打开，参数是否匹配</el-descriptions-item>
        <el-descriptions-item label="从站响应">检查从站是否回应，报文格式是否正确，是否超时未响应</el-descriptions-item>
        <el-descriptions-item label="功能码支持">验证设备是否支持该功能码（01/02/03/04/05/06 等）</el-descriptions-item>
        <el-descriptions-item label="地址校验">检查寄存器地址是否在设备支持范围内</el-descriptions-item>
        <el-descriptions-item label="数据解析">验证数据类型（INT16/UINT16/FLOAT 等）和字节序是否正确</el-descriptions-item>
        <el-descriptions-item label="采集频率">检查采集频率是否适时，是否过于频繁导致拥塞</el-descriptions-item>
      </el-descriptions>
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onUnmounted, watch } from 'vue'
import { useRouter } from 'vue-router'
import { VideoPlay, CircleCheck, CircleClose, Warning, Clock } from '@element-plus/icons-vue'
import EmptyState from '@/components/EmptyState.vue'
import { diagnosePointView as diagnose, type DiagResultView as DiagResult, type DiagStepStatus } from '@/api/diagnostics/view'
import { listPoints } from '@/api/acquisition/points'
import { formatDateTime } from '@/utils/time/datetime'
import { useObjectSession } from '@/composables/acquisition/useObjectSession'
import { historyLink, logsLink, packetCaptureLink, buildSessionLink } from '@/utils/ui/sessionLink'
import { useRequestGuard } from '@/composables/core/useRequestGuard'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'
import { useUnmountedGuard } from '@/composables/core/useUnmountedGuard'
import type { PointConfig } from '@/api/types'

// GET 读操作（listDevices / listPoints）的 catch 统一走 showToast：拦截器已对
// GET 弹过全局通知并打标记，showToast 据此跳过重复提示。
const { showToast } = useErrorDisplay()

/**
 * 诊断目标是单个点位（设备 → 点位两级），直接复用统一对象会话：
 * device / point 写进地址栏，刷新或从健康评分等处深链跳回时仍停在同一目标。
 */
const { devices, device: selectedDevice, point: selectedPoint, loading: loadingDevices } = useObjectSession()
const router = useRouter()
const points = ref<PointConfig[]>([])
const loadingPoints = ref(false)
const diagnosing = ref(false)
const result = ref<DiagResult | null>(null)
const activeStep = ref(0)
const { isUnmounted } = useUnmountedGuard()
let stepTimer: ReturnType<typeof setTimeout> | null = null
// 点位请求序号守卫：切换设备时丢弃过期响应
const pointsGuard = useRequestGuard()

function clearStepTimer() {
  if (stepTimer) {
    clearTimeout(stepTimer)
    stepTimer = null
  }
}

/**
 * N6: 设备筛选 → 点位联动。
 *
 * 诊断只针对单个点位，而点位是「设备 → 点位」两级结构。原实现直接铺开一个全局
 * 点位下拉（且用的是写死的示例点位），现场设备一多就无法定位。这里改为先选设备，
 * 再加载该设备下的真实点位。
 *
 * 竞态守卫：快速切换设备时，旧设备的 listPoints 响应可能后到 → 点位下拉会显示
 * A 设备的点位，而上方选中的是 B 设备；随后做的诊断会作用在错误的点位上。
 */
async function loadPointsForDevice(deviceId: string) {
  const seq = pointsGuard.next()
  points.value = []
  if (!deviceId) return
  loadingPoints.value = true
  try {
    const data = await listPoints(deviceId)
    if (!pointsGuard.isCurrent(seq)) return
    points.value = data
  } catch (e) {
    if (pointsGuard.isCurrent(seq)) showToast(e, '加载设备点位失败')
  } finally {
    if (pointsGuard.isCurrent(seq)) loadingPoints.value = false
  }
}

/**
 * 设备变化（用户改选或 URL 深链还原）→ 清空旧点位并加载该设备点位。
 * 首次挂载（prev 为 undefined）不清空 URL 里已带的点位，保证深链可直达。
 */
watch(selectedDevice, (id, prev) => {
  if (prev !== undefined && id !== prev) {
    selectedPoint.value = ''
    result.value = null
  }
  void loadPointsForDevice(id)
}, { immediate: true })

// 点位不属于当前设备时清掉，避免深链把别的设备的点位带进来
watch(points, (list) => {
  if (selectedPoint.value && !list.some((p) => p.id === selectedPoint.value)) {
    selectedPoint.value = ''
  }
})

function goDevices() {
  void router.push('/devices?tab=devices')
}
function goPoints() {
  void router.push(buildSessionLink('/points?tab=points', { device: selectedDevice.value }))
}

/** 失败后编辑应直接打开目标点位表单，而不是只跳到列表让用户重新查找。 */
function goEditPoint() {
  if (!selectedPoint.value) return
  void router.push(buildSessionLink('/points?tab=points', {
    device: selectedDevice.value,
    point: selectedPoint.value,
  }, {
    highlight: selectedPoint.value,
    action: 'edit',
  }))
}

/** 离线 / 降级或存在失败检查项时，都提供报文与点位配置两个排查入口。 */
const diagnosisFailed = computed(() => {
  const r = result.value
  return !!r && (r.status !== 'healthy' || r.steps.some((s) => s.status === 'fail'))
})

/** 诊断结果的下一步：报文看现场请求，历史看趋势，日志看后端失败原因 */
function goPacketCapture() {
  void router.push(packetCaptureLink({ device: selectedDevice.value, point: selectedPoint.value }))
}
function goHistory() {
  if (!selectedPoint.value) return
  void router.push(historyLink({ device: selectedDevice.value, point: selectedPoint.value }))
}
function goLogs() {
  void router.push(logsLink({ device: selectedDevice.value, point: selectedPoint.value, level: 'error' }))
}

// 诊断结果里展示的点位名取自当前选中的点位，避免只显示 ID
const selectedPointName = computed(() => {
  const hit = points.value.find((p) => p.id === selectedPoint.value)
  return hit?.name || selectedPoint.value
})
watch(selectedPoint, () => { result.value = null })

const statusType = computed(() => {
  if (!result.value) return 'info'
  return { healthy: 'success', degraded: 'warning', offline: 'danger' }[result.value.status]
})
const statusLabel = computed(() => {
  if (!result.value) return ''
  return { healthy: '健康', degraded: '降级', offline: '离线' }[result.value.status]
})

function stepStatus(s: DiagStepStatus) {
  return { pass: 'success', fail: 'error', warning: 'warning', pending: 'process' }[s]
}

async function runDiagnosis() {
  if (!selectedPoint.value) return
  diagnosing.value = true
  result.value = null
  activeStep.value = 0
  // 调用真实诊断接口（GET /api/diagnose/:point_id），结果完全来自后端
  const r = await diagnose(selectedPoint.value)
  result.value = r
  // 步骤动画仅用于展示后端返回的 steps 逐项进度，不改变诊断结论。
  // 用 setTimeout 链而非 setInterval：到步数即自然结束，重复点「开始诊断」
  // 也不会遗留上一个定时器（interval 会被覆盖而泄漏）。
  clearStepTimer()
  const total = r.steps.length
  let i = 0
  const advance = () => {
    stepTimer = null
    if (isUnmounted() || i >= total) {
      diagnosing.value = false
      return
    }
    i++
    activeStep.value = i
    stepTimer = setTimeout(advance, 400)
  }
  stepTimer = setTimeout(advance, 400)
}
onUnmounted(() => { clearStepTimer() })
</script>

<style scoped>
.diag { padding: 0px; }
.section-card { border-radius: var(--radius-card); }
.check-time { font-size: 0.75rem; color: var(--text-secondary); font-weight: 400; }
/* N6: 无设备 / 无点位时的空态与唯一下一步入口 */
.diag-empty {
  padding: 8px 0;
}
.step-icon { font-size: 1.25rem; }
.step-icon.pass { color: var(--color-success); }
.step-icon.fail { color: var(--color-danger); }
.step-icon.warning { color: var(--color-warning); }
.step-icon.pending { color: var(--text-placeholder); }
</style>

