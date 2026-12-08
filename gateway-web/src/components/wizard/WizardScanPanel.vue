<template>
  <el-card shadow="never" class="scan-panel">
    <template #header>
      <SectionHeader title="扫描地址并批量建点位" icon="Search">
        <template #extra>
          <el-button size="small" @click="closePanel">收起</el-button>
        </template>
      </SectionHeader>
    </template>

    <el-alert
      type="info"
      :closable="false"
      show-icon
      class="scan-tip"
      :title="`按当前设备扫描：总线 ${device.bus} · 协议 ${device.protocol} · 从站 ${slaveId}`"
      description="寄存器区间无法从设备推断，请按设备手册填写（默认 0–99）；扫描结果与点位建议只作用于这台设备。"
    />

    <!-- 参数表单与「寄存器扫描」页同一套字段：总线由本面板钉死，不再让用户选 -->
    <el-form :inline="true" label-width="104px" ref="formRef">
      <el-form-item label="从站地址">
        <el-input-number v-model="slaveId" :min="1" :max="247" controls-position="right" />
      </el-form-item>
      <el-form-item label="寄存器类型">
        <el-select v-model="regType" style="width: 160px">
          <el-option label="保持寄存器 (03)" value="holding" />
          <el-option label="输入寄存器 (04)" value="input" />
          <el-option label="线圈 (01)" value="coils" />
          <el-option label="离散输入 (02)" value="discrete" />
        </el-select>
      </el-form-item>
      <el-form-item label="起始地址（0 基）" prop="startAddr">
        <el-input-number v-model="startAddr" :min="0" :max="65535" controls-position="right" />
      </el-form-item>
      <el-form-item label="结束地址（0 基）" prop="endAddr">
        <el-input-number v-model="endAddr" :min="0" :max="65535" controls-position="right" />
      </el-form-item>
      <el-form-item>
        <el-button type="primary" :loading="scanning" :disabled="!scanSupported" @click="startScanFn">
          <el-icon><VideoPlay /></el-icon> 开始扫描
        </el-button>
      </el-form-item>
    </el-form>

    <el-alert
      v-if="scanError"
      type="error"
      show-icon
      :closable="true"
      :title="scanError"
      @close="scanError = ''"
    />

    <!-- 扫描进度与统计：与扫描页同一口径（终态由 usePolledTask 统一收尾） -->
    <template v-if="currentScan">
      <el-progress
        :percentage="currentScan.progress"
        :status="currentScan.status === 'failed' ? 'exception' : currentScan.status === 'done' ? 'success' : ''"
      />
      <div class="scan-stats" aria-live="polite">
        <el-tag type="info">总数 {{ currentScan.total }}</el-tag>
        <el-tag type="success">响应 {{ currentScan.responded }}</el-tag>
        <el-tag type="info">未响应 {{ currentScan.total - currentScan.responded }}</el-tag>
        <el-tag type="primary">
          响应率 {{ currentScan.total ? Math.round(currentScan.responded / currentScan.total * 100) : 0 }}%
        </el-tag>
      </div>
    </template>

    <!-- 地址分布图 / 导出 CSV / 生成点位建议：直接复用扫描页的同一个组件 -->
    <RegisterScanGrid
      v-if="currentScan && currentScan.cells.length"
      :scan="currentScan"
      :grid="gridInfo"
      :suggesting="suggesting"
      @export-csv="exportScan"
      @suggest="viewSuggestions"
    />

    <!-- 点位建议：表格列由 useRegisterScan 提供；目标设备固定为当前设备，不再选一次 -->
    <div v-if="showSuggestions" class="suggestions">
      <p class="tip">以下是根据扫描结果自动识别的连续寄存器区域，可作为点位配置参考</p>
      <DataTable :data="suggestions" :columns="suggestionColumns" row-key="id" stripe empty-text="暂无建议" />
      <div v-if="suggestions.length" class="batch-create">
        <el-input-number
          v-model="batchInterval"
          :min="1"
          controls-position="right"
          aria-label="采集周期（秒）"
          style="width: 120px"
        />
        <span class="unit">秒</span>
        <el-button type="primary" :loading="creating" @click="batchCreatePoints">批量建点位</el-button>
      </div>
      <p v-if="suggestions.length" class="tip">
        采集周期必填且须小于北向上报周期；点位 ID 按「设备 ID_起始地址」生成，同 ID 会覆盖已有点位（执行前会再次确认）。
      </p>
    </div>
  </el-card>
</template>

<script setup lang="ts">
/**
 * 接入工作台 · 点位段内的「扫描地址并批量建点位」面板。
 *
 * 现场建站最耗时的一步是找寄存器地址：原先必须离开工作台去「采集调试 › 寄存器扫描」
 * 扫完、生成建议、选目标设备、批量建点，再回来接着配。本面板把这条链路接进点位段，
 * 状态机、地址分布图、点位建议表与批量写入口全部复用
 * `useRegisterScan` / `RegisterScanGrid` / `batchImportPoints`，不新增接口与功能面。
 *
 * 与扫描页的三处差异（都通过 useRegisterScan 的锁定项表达，不另写一份实现）：
 *  - 总线与协议门控按当前设备钉死，不读全局会话总线；
 *  - 批量建点位的目标设备固定为当前设备，不再让用户选；
 *  - 执行前必须过覆盖语义的二次确认，取消则一条都不写。
 */
import { computed, ref, watch } from 'vue'
import type { FormInstance } from 'element-plus'
import { VideoPlay } from '@element-plus/icons-vue'
import DataTable from '@/components/DataTable.vue'
import RegisterScanGrid from '@/views/acquisition/scan/components/RegisterScanGrid.vue'
import { useRegisterScan } from '@/composables/acquisition/useRegisterScan'
import { confirmAction } from '@/utils/ui/confirm'
import type { DeviceConfig, PointConfig } from '@/api/types'

const props = defineProps<{
  /** 当前工作台设备：扫描总线、从站与批量建点位的目标都由它钉死 */
  device: DeviceConfig
  /** 该设备已有点位：用于执行前列出将被覆盖的同 ID 点位 */
  points: PointConfig[]
  /** 协议能力门控（由点位段按设备协议判定后传入；能力未知一律按不支持） */
  scanSupported: boolean
}>()

const emit = defineEmits<{
  close: []
  /** 批量建点位已写入网关：上抛实际提交的点位，由主组件回填点位列表并给结果反馈 */
  created: [drafts: PointConfig[]]
}>()

/** el-form 实例引用，供跨字段校验高亮（校验逻辑在 composable） */
const formRef = ref<FormInstance>()

/**
 * 覆盖语义二次确认。
 *
 * 点位 ID 由「设备 ID + 起始地址」生成，同 ID 会覆盖已有点位——批量导入是整批写入，
 * 覆盖不可撤销，因此必须先让用户看到「覆盖几个、覆盖谁」再决定。
 */
async function confirmBatch(drafts: PointConfig[]): Promise<boolean> {
  const existing = new Set(props.points.map((point) => point.id))
  const hits = drafts.map((draft) => draft.id).filter((id) => existing.has(id))
  const sample = hits.slice(0, 3).join('、')
  return confirmAction({
    title: '批量建点位',
    confirmText: '确定',
    message:
      `将为设备「${props.device.name}」批量创建 ${drafts.length} 个点位。` +
      '点位 ID 由「设备 ID + 起始地址」生成，同 ID 会覆盖已有点位。' +
      (hits.length
        ? `本次将覆盖 ${hits.length} 个已有点位${sample ? `（如 ${sample}）` : ''}。`
        : '当前没有同 ID 点位，不会覆盖已有点位。'),
  })
}

const {
  slaveId,
  regType,
  startAddr,
  endAddr,
  scanning,
  scanError,
  currentScan,
  showSuggestions,
  suggesting,
  suggestions,
  suggestionColumns,
  batchInterval,
  creating,
  batchCreatePoints,
  gridInfo,
  startScanFn,
  stopScan,
  exportScan,
  viewSuggestions,
} = useRegisterScan(formRef, {
  bus: computed(() => props.device.bus),
  scanSupported: computed(() => props.scanSupported),
  device: computed(() => props.device),
  confirmBatch,
  onBatchCreated: (drafts) => emit('created', drafts),
})

/**
 * 按当前设备预填扫描参数。
 *
 * 能推的只有从站地址（设备自身）与采集周期（设备覆盖值）；寄存器区间取决于现场设备
 * 手册，推错会扫一整段无关地址，因此沿用扫描页默认 0–99 并让用户按手册改。
 */
function prefillFromDevice(): void {
  slaveId.value = props.device.slave_id ?? (Number(props.device.address) || 1)
  batchInterval.value = props.device.interval || 5
}

prefillFromDevice()

/** 换设备：上一轮的扫描结果与建议都不属于新设备，轮询与在途请求必须先停 */
watch(() => props.device.id, () => {
  stopScan()
  currentScan.value = null
  suggestions.value = []
  showSuggestions.value = false
  scanError.value = ''
  prefillFromDevice()
})

/** 收起面板：停止轮询，扫描结果随面板一起卸载 */
function closePanel(): void {
  stopScan()
  emit('close')
}
</script>

<style scoped>
.scan-panel { margin-top: 16px; }
.scan-tip { margin-bottom: 12px; }
.scan-stats { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
.suggestions { margin-top: 16px; }
.tip { font-size: 0.8125rem; color: var(--text-secondary); margin-bottom: 12px; }
.batch-create { display: flex; align-items: center; gap: 8px; margin-top: 12px; flex-wrap: wrap; }
.batch-create .unit { font-size: 0.75rem; color: var(--text-secondary); }
</style>
