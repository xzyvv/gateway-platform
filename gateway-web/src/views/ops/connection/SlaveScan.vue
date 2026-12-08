<template>
  <div class="ss"><SectionHeader title="从站扫描" icon="Search" />
    <el-alert
      class="section-card"
      type="info"
      show-icon
      :closable="false"
      title="用途：找出未知的从站地址"
      description="按地址区间逐个探测有无应答，只回答「这个地址上有没有设备」，不识别波特率/校验位等参数。若已知设备地址、需要确认通信参数，请到「参数探测」。"
    />
    <el-card shadow="never" class="section-card">
      <el-form inline>
        <!-- 总线由全局会话条统一选择 -->
        <el-form-item label="起始从站地址"><el-input-number v-model="start" :min="1" :max="247" /></el-form-item>
        <el-form-item label="结束从站地址"><el-input-number v-model="end" :min="1" :max="247" /></el-form-item>
        <el-form-item>
          <el-button :type="scanning ? 'danger' : 'primary'" @click="onScanButton" :icon="scanning ? undefined : Search" :disabled="!scanSupported">
            {{ scanning ? '停止' : '扫描' }}
          </el-button>
        </el-form-item>
        <el-form-item>
          <el-button :icon="Connection" @click="simOpen = true">从站模拟</el-button>
        </el-form-item>
      </el-form>
    </el-card>
    <el-alert
      v-if="capsFailed"
      class="section-card"
      type="warning"
      show-icon
      :closable="false"
      title="协议能力元数据加载失败"
      description="暂时无法判断当前总线是否支持从站扫描，按钮已禁用；请刷新页面重试。"
    />
    <el-alert
      v-else-if="capsLoaded && selectedBusProtocol && !scanSupported"
      class="section-card"
      type="info"
      show-icon
      :closable="false"
      :title="`当前总线协议（${selectedBusProtocol}）不支持从站扫描`"
      description="该协议不存在「从站地址」概念，从站扫描不适用（不是尚未实现）；如需扫描设备，请切换到 Modbus 等从站寻址型总线。"
    />
    <el-alert
      v-if="scanError"
      class="section-card"
      type="error"
      show-icon
      :closable="true"
      :title="scanError"
      @close="scanError = ''"
    />
    <el-card v-if="results.length" shadow="never" class="section-card">
      <template #header>
        <strong>扫描结果</strong>（发现 {{ found }} 台设备<template v-if="scanning">，已扫 {{ scannedCount }} / {{ totalCount }}</template>）
      </template>
      <div class="grid" role="list" aria-label="从站扫描结果">
        <div v-for="(r, idx) in results" :key="r.slaveId" class="cell" :class="{ on: r.responded, pending: scanning && idx >= scannedCount, clickable: r.responded && canWriteDevice }" :role="r.responded && canWriteDevice ? 'button' : 'listitem'" :tabindex="r.responded && canWriteDevice ? 0 : -1" :aria-label="`从站 ${r.slaveId} ${r.responded ? `有响应 ${r.latencyMs}ms` : '无响应'}`" :title="cellTitle(r)" @click="r.responded && canWriteDevice && openCreateDevice(r)" @keydown.enter.prevent="r.responded && canWriteDevice && openCreateDevice(r)" @keydown.space.prevent="r.responded && canWriteDevice && openCreateDevice(r)">
          <div class="id">{{ r.slaveId }}</div>
          <el-icon v-if="r.responded" class="ic"><CircleCheck /></el-icon>
          <el-icon v-else class="ic off"><Close /></el-icon>
        </div>
      </div>
      <div v-if="canWriteDevice && found > 0" class="hint">点击有响应的从站，可按扫描结果（总线 + 从站地址）预填打开接入工作台并新建设备。</div>
    </el-card>

    <!-- 扫描结果一键转配置：统一打开设备 Hub 的接入工作台，把扫描到的
         总线与从站地址作为一次性预填带过去；工作台建好设备后同屏直接配点位。 -->

    <!-- 从站模拟不单独占页签：它是扫描的对偶工具（找从站 vs 扮演从站），
         低频且只在无真实设备联调时使用，按需弹层打开即可。 -->
    <el-dialog
      v-model="simOpen"
      title="从站模拟（按需工具）"
      width="min(960px, 92vw)"
      top="5vh"
      append-to-body
      destroy-on-close
      class="sim-dialog"
    >
      <SlaveSimulator />
    </el-dialog>
  </div>
</template>
<script setup lang="ts">
/**
 * 从站扫描（运维监控 › 连通与探测 › 从站扫描分段）
 *
 * 物理位置：views/ops/connection/ —— 唯一宿主是 ConnectivityBoard（第二轮 H2 由
 * views/acquisition/scan/ 归位）；页内「从站模拟」弹层 SlaveSimulator 随之同目录。
 */
import { ref, computed, onDeactivated, onUnmounted, defineAsyncComponent } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { Search, CircleCheck, Close, Connection } from '@element-plus/icons-vue'
import { scanBus, scanBusStream, canStreamScan, type SlaveScanResult } from '@/api/protocolTools'
import { useDebugTargets } from '@/composables/acquisition/useDebugTargets'
import { useBusProtocolTarget } from '@/composables/acquisition/useProtocolTarget'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'
import { usePermission } from '@/composables/auth/usePermission'
import { onboardingLink } from '@/router/links'

/** 从站模拟按需弹层：异步加载，打开才挂载，避免扫描页默认触发模拟器状态轮询 */
const SlaveSimulator = defineAsyncComponent(() => import('./SlaveSimulator.vue'))
const simOpen = ref(false)

// 共享调试目标（审查#5）：总线选择跨调试页保持一致，选项加载后失效值自动回退第一项
const { buses, selectedBus: bus } = useDebugTargets()

// 能力门控（审查#3b）：DLT645/CJT188 等协议未实现从站扫描，按钮应禁用并提示，
// 而非等后端返回错误。能力元数据缺失（未加载/加载失败）时同样禁用：
// 后端仅对 Modbus 总线开放扫描，盲目放行等于给用户一个「点了必然失败」的按钮。
// 协议与能力推导统一走共享目标选择器（元数据由 useProtocolCaps 单例提供，
// 不再由本页自建一份 map、各打一轮 GET /api/protocols）。
const {
  protocol: selectedBusProtocol,
  caps: selectedCaps,
  capsLoaded,
  capsFailed,
} = useBusProtocolTarget(buses, bus)
const scanSupported = computed(() => {
  // 能力元数据未加载 / 加载失败时**不放行**：后端「从站扫描」只对 Modbus 总线开放，
  // 其余协议请求必然返回 UnsupportedProtocol。旧实现降级为保守放行，
  // 会让 BACnet 等总线出现「按钮可点但一定失败」的错觉。
  return selectedCaps.value?.supports_scan_slaves ?? false
})

const start = ref(1); const end = ref(20); const scanning = ref(false)
/** 扫描失败原因（带处置建议）：常驻页面，避免失败后只剩空白结果区 */
const scanError = ref('')
const { message } = useErrorDisplay()
const results = ref<SlaveScanResult[]>([])
const found = computed(() => results.value.filter((r) => r.responded).length)

// ===== 扫描结果一键转配置（#21）=====
// 表单体、校验与提交全部复用接入工作台那一份（与设备清单同源），本页只提供
// 扫描到的总线与从站地址作为一次性预填（onb_bus / onb_slave）。
const router = useRouter()
const { can } = usePermission()
const canWriteDevice = computed(() => can('device.write'))

/** 格子提示：有响应且可建设备时说明点击后果，避免「点了没反应」或「点了不知道会怎样」 */
function cellTitle(r: SlaveScanResult): string {
  if (!r.responded) return '无响应'
  const base = `${r.deviceName ?? '在线 · 未识别'} ${r.latencyMs}ms`
  return canWriteDevice.value ? `${base}（点击按此从站打开接入工作台）` : base
}

function openCreateDevice(r: SlaveScanResult): void {
  if (!bus.value) { ElMessage.warning('请先选择总线'); return }
  void router.push(onboardingLink({ bus: bus.value, slaveId: r.slaveId }))
}
// P0-2 流式进度：逐格点亮 + 「已扫 N / total」
const scannedCount = ref(0)
const totalCount = ref(0)
let controller: AbortController | null = null

function onScanButton() {
  // 扫描中点击 = 停止（abort 属正常收尾：后端在下一地址前停止，前端保留已扫部分）
  if (scanning.value) { controller?.abort(); return }
  void scan()
}

// 修复(审查#13)：原实现是 `scanning = true; await scanBus(); scanning = false` 的顺序语句，
// scanBus 抛错时 `scanning` 永远停在 true —— 按钮持续 loading、无法再次点击重试。
// 改为 try/finally 保证任何路径都复位；失败原因常驻在结果区上方（带处置建议）。
async function scan() {
  if (!bus.value) { ElMessage.warning('请先选择总线'); return }
  scanning.value = true
  scanError.value = ''
  scannedCount.value = 0
  totalCount.value = end.value - start.value + 1
  const streaming = canStreamScan()
  // 流式模式预填占位网格（pending 态淡显），事件逐格点亮；阻塞模式拿到结果一次性渲染
  results.value = streaming
    ? Array.from({ length: totalCount.value }, (_, i) => ({ slaveId: start.value + i, responded: false }))
    : []
  const ctl = streaming ? new AbortController() : null
  controller = ctl
  try {
    if (streaming && ctl) {
      await scanBusStream(bus.value, start.value, end.value, {
        signal: ctl.signal,
        onSlave: (r) => {
          const idx = r.slaveId - start.value
          if (idx >= 0 && idx < results.value.length) results.value[idx] = r
          scannedCount.value++
        },
        onSummary: (s) => {
          results.value = s.results
          ElMessage.success(`扫描完成，发现 ${s.found} 台设备${s.noise > 0 ? `（${s.noise} 次线路噪声，请检查接线/屏蔽）` : ''}`)
        },
        onAborted: (info) => {
          ElMessage.warning(`扫描提前停止（${info.reason === 'duration_cap' ? '达到时长上限' : info.reason}），已扫 ${info.scanned}/${info.total}`)
        },
        // DD-48：failed 是与 summary 互斥的终态，失败时绝不弹「扫描完成」。
        // 流式走 SSE、不经过 axios 拦截器（没有请求层的失败 toast），这里补一条 error
        // 提示并把带处置建议的原因常驻在页面上方，保证失败反馈与 success/aborted 一致。
        onFailed: (info) => {
          scanError.value = info.message
          ElMessage.error('从站扫描失败，原因与处置建议已显示在页面上方')
        },
      })
      if (ctl.signal.aborted) ElMessage.info('已停止，显示已扫部分')
    } else {
      results.value = await scanBus(bus.value, start.value, end.value)
      ElMessage.success(`扫描完成，发现 ${found.value} 台设备`)
    }
  } catch (e) {
    // 请求层已弹过 toast；这里常驻展示原因 + 处置建议，便于现场对照
    if (!streaming) results.value = []
    scanError.value = message(e, '从站扫描失败')
  } finally {
    scanning.value = false
    controller = null
  }
}

// 宿主若缓存实例（如 KeepAlive Hub）：切到别的页签只触发 onDeactivated，不会卸载。
// 不在这里中止的话，扫描会在后台继续逐地址探测并占用总线（另一页正在调试时互相抢）。
// 卸载时同样中止，避免组件没了还在写 results。
onDeactivated(() => { controller?.abort() })
onUnmounted(() => { controller?.abort() })
</script>
<style scoped>
.ss{padding:16px}.section-card{margin-bottom:16px}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(60px,1fr));gap:8px}.cell{height:60px;border-radius: var(--radius-table);display:flex;flex-direction:column;align-items:center;justify-content:center;border:2px solid var(--el-border-color);background:var(--el-fill-color-light);position:relative}.cell.on{border-color:var(--el-color-success);background:var(--el-color-success-light-9)}.cell.pending{opacity:.45}.cell.clickable{cursor:pointer}.cell.clickable:focus-visible{outline:2px solid var(--el-color-primary);outline-offset:2px}.id{font-weight:600}.ic{color:var(--el-color-success);position:absolute;top:2px;right:4px;font-size: 0.875rem}.ic.off{color:var(--el-text-color-secondary)}.hint{margin-top:8px;font-size:0.75rem;color:var(--el-text-color-secondary)}
.sim-dialog :deep(.el-dialog__body){max-height:72vh;overflow:auto}
</style>
