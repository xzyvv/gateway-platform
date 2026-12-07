<template>
  <el-card shadow="never" class="section-card">
    <template #header>
      <div class="card-head">
        <strong>自定义序列</strong>
        <div class="head-actions">
          <el-tooltip content="撤销 (Ctrl+Z)" placement="top" :show-after="400">
            <!-- S8: 纯图标按钮只有 tooltip，读屏与键盘用户拿不到可读名称 -->
            <el-button size="small" :icon="RefreshLeft" :disabled="running || !canUndo" aria-label="撤销" title="撤销 (Ctrl+Z)" @click="onUndo" />
          </el-tooltip>
          <el-tooltip content="重做 (Ctrl+Shift+Z)" placement="top" :show-after="400">
            <el-button size="small" :icon="RefreshRight" :disabled="running || !canRedo" aria-label="重做" title="重做 (Ctrl+Shift+Z)" @click="onRedo" />
          </el-tooltip>
          <span class="action-divider" />
          <el-button size="small" :icon="Plus" :disabled="running" @click="onCreateSequence">新建</el-button>
          <el-button size="small" :icon="Delete" :disabled="running || !activeSequence" @click="onDeleteSequence">删除</el-button>
          <el-button size="small" :icon="Upload" :disabled="running" @click="pickFile">导入</el-button>
          <el-button size="small" :disabled="running" @click="openSessionImport">从回放会话导入</el-button>
          <el-button size="small" :icon="Download" :disabled="!activeSequence" @click="exportFile">导出</el-button>
        </div>
      </div>
    </template>

    <StepSequenceToolbar
      v-model:stop-on-fail="stopOnFail"
      :running="running"
      :outcomes="outcomes"
      :sequences="seqOptions"
      :active-id="activeId"
      :bus="selectedBus"
      :has-sequence="!!activeSequence"
      :seq-name="activeSequence?.name ?? ''"
      :done-count="doneCount"
      :total-count="activeSequence?.steps.length ?? 0"
      @select-sequence="onSelectSequence"
      @rename-sequence="onRenameSequence"
    />

    <!-- 序列记录的总线只是导出快照：与当前会话总线不一致时明说，不再静默切换会话目标 -->
    <el-alert
      v-if="seqBusMismatch"
      class="seq-bus-hint"
      type="warning"
      :closable="false"
      show-icon
      :title="`该序列记录的总线是「${seqBusMismatch}」，当前会话总线是「${selectedBus}」`"
      :description="seqBusStale
        ? `序列记录的总线「${seqBusMismatch}」在当前网关已不存在；执行使用当前会话总线。`
        : '执行使用当前会话总线；如需按序列记录的总线执行，请在顶部会话条切换总线。'"
    />

    <StepListEditor
      :outcomes="outcomes"
      :running="running"
      :running-step-id="runningStepId"
      @step-content-changed="emit('step-content-changed', $event)"
      @skip-step="emit('skip-step', $event)"
    />

    <div class="actions">
      <el-button type="primary" :icon="VideoPlay" :disabled="running || !hasPending" @click="emit('step-once')">单步执行</el-button>
      <el-button :disabled="running || !hasPending" @click="emit('run-rest')">自动执行剩余</el-button>
      <el-button v-if="running" type="danger" plain @click="emit('abort')">中止</el-button>
      <el-button :icon="RefreshLeft" :disabled="running || doneCount === 0" @click="emit('reset-progress')">重置进度</el-button>
    </div>
    <div class="actions">
      <el-button :icon="Plus" :disabled="running" @click="addBlankStep">添加步骤</el-button>
      <el-dropdown @command="onAddPreset">
        <el-button :disabled="running">
          从预置添加<el-icon class="el-icon--right"><ArrowDown /></el-icon>
        </el-button>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item v-for="p in presets" :key="p.hex" :command="p">{{ p.name }}</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </div>
    <div class="hint">序列仅保存在本机浏览器；导出 JSON 可交接给同事或换机使用。</div>
    <input ref="fileInput" type="file" accept=".json,application/json" class="file-input" @change="onFileChange" />

    <!-- #18：回放会话 → 单步序列。只取请求帧：响应帧是回放比对用的期望值，单步调试不需要 -->
    <el-dialog v-model="sessionDialog" title="从回放会话导入" width="480px">
      <el-select
        v-model="pickedSessionId"
        placeholder="选择回放会话"
        aria-label="回放会话"
        :loading="loadingSessions"
        style="width: 100%"
        no-data-text="暂无回放会话（可在「报文捕获」页把抓到的报文保存为会话）"
      >
        <el-option
          v-for="s in replaySessions"
          :key="s.id"
          :label="`${s.name}（${s.packetCount} 帧）`"
          :value="s.id"
        />
      </el-select>
      <div class="hint">导入后追加为新序列，不覆盖现有序列；总线沿用当前会话总线。</div>
      <template #footer>
        <el-button @click="sessionDialog = false">取消</el-button>
        <el-button type="primary" :disabled="!pickedSessionId" @click="confirmSessionImport">导入</el-button>
      </template>
    </el-dialog>
  </el-card>
</template>

<script setup lang="ts">
/**
 * 单步调试「自定义序列」编辑面板（从 StepDebug.vue 拆出）
 *
 * 职责：序列的增删改查（新建/删除/导入/导出/重命名）、步骤的增删（添加/从预置添加）、
 * 以及执行入口（单步执行 / 自动执行剩余 / 中止 / 重置进度）。
 *
 * 与页面主组件的分工：本面板只改「序列」，凡是会影响「执行结果」的副作用
 * （清空进度、标记中止、跳过一个步骤）都通过事件交给主组件执行，
 * 保证执行状态只有一处维护。
 *
 * 展示部分继续按区块下钻（components/ 下）：
 * - components/StepSequenceToolbar.vue 总线/序列选择、进度、失败即停开关
 * - components/StepListEditor.vue      步骤列表与每步的内容编辑
 *
 * Props:
 * - busOptions：总线选项（来自 GET /api/config 的 buses）
 * - busLoading：总线选项加载中
 * - outcomes：每步执行结果（主组件维护），用于步骤状态标签与进度
 * - running：是否正在执行（执行中禁用编辑）
 * - runningStepId：当前正在执行的步骤 id
 * - presets：后端预置帧（供「从预置添加」）
 *
 * Emits:
 * - structure-changed：序列结构变化（新建/删除/切换/导入/换总线/撤销重做）→ 主组件清空执行进度
 * - step-content-changed：某一步内容被改 → 主组件只清掉这一步的结果
 * - skip-step：用户手动跳过某一步
 * - abort：请求中止正在执行的批次
 * - step-once / run-rest：单步执行 / 自动执行剩余
 * - reset-progress：重置执行进度
 *
 * 典型应用场景：报文分步调试页（StepDebug.vue）左栏的「自定义序列」卡片。
 */
import { computed, ref, watch } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { ArrowDown, Delete, Download, Plus, RefreshLeft, RefreshRight, Upload, VideoPlay } from '@element-plus/icons-vue'
import { useSharedDebugTarget } from '@/composables/acquisition/useDebugTargets'
import {
  useStepSequences,
  type SequenceStep,
} from '@/composables/acquisition/useStepSequences'
import { confirmDelete } from '@/utils/ui/confirm'
import { triggerDownload } from '@/utils/csv/exportCsv'
import { listReplaySessions, type PacketPreset, type ReplaySession } from '@/api/protocolTools'
import StepSequenceToolbar from './StepSequenceToolbar.vue'
import StepListEditor from './StepListEditor.vue'
import type { StepOutcome } from './stepDebugTypes'

const props = defineProps<{
  /** 用于校验序列保存的总线是否仍存在；选择本身由全局会话条负责 */
  busOptions: Array<{ label: string; value: string }>
  /** 每步执行结果（主组件维护） */
  outcomes: Record<string, StepOutcome>
  /** 是否正在执行 */
  running: boolean
  /** 当前正在执行的步骤 id */
  runningStepId: string
  /** 后端预置帧 */
  presets: PacketPreset[]
}>()

const emit = defineEmits<{
  /** 序列结构变化：主组件需清空执行进度 */
  (e: 'structure-changed'): void
  /** 某一步内容被改：主组件只需清掉这一步的结果 */
  (e: 'step-content-changed', id: string): void
  /** 手动跳过某一步 */
  (e: 'skip-step', step: SequenceStep): void
  /** 请求中止正在执行的批次 */
  (e: 'abort'): void
  /** 单步执行 */
  (e: 'step-once'): void
  /** 自动执行剩余步骤 */
  (e: 'run-rest'): void
  /** 重置执行进度 */
  (e: 'reset-progress'): void
}>()

/** 失败即停开关（与主组件双向绑定） */
const stopOnFail = defineModel<boolean>('stopOnFail', { required: true })

// 序列状态来自模块级单例，与页面主组件共用同一份数据
const {
  sequences,
  activeId,
  activeSequence,
  canUndo,
  canRedo,
  undo,
  redo,
  selectSequence,
  createSequence,
  deleteSequence,
  renameSequence,
  setSequenceBus,
  addStep,
  toJson,
  importFromJson,
} = useStepSequences()
// 共享调试目标里的总线（与页面主组件同一个 ref）
const { selectedBus } = useSharedDebugTarget()

const fileInput = ref<HTMLInputElement | null>(null)

/** 序列下拉选项 */
const seqOptions = computed(() => sequences.value.map((s) => ({ id: s.id, name: s.name })))
const pendingIndex = computed(() => activeSequence.value?.steps.findIndex((s) => !props.outcomes[s.id]) ?? -1)
const hasPending = computed(() => pendingIndex.value >= 0)
const doneCount = computed(() => activeSequence.value?.steps.filter((s) => props.outcomes[s.id]).length ?? 0)

/**
 * 序列自带的 bus 只是「导出快照」：选中 / 删除 / 导入序列都不再改写全局会话总线。
 *
 * 原实现会把 selectedBus 覆盖成序列里记录的总线，后果是「选一个序列」就悄悄换掉
 * 顶部会话条的调试目标，其他调试页（抓包、寄存器扫描…）跟着一起变。
 * 运行时一律只读会话总线；序列记录的总线与当前会话不一致时用提示告知，不静默切换。
 */
const seqBusMismatch = computed(() => {
  const recorded = activeSequence.value?.bus
  if (!recorded || !selectedBus.value) return ''
  return recorded === selectedBus.value ? '' : recorded
})

/** 序列记录的总线在当前网关已不存在（换网关 / 删掉总线后导入的序列） */
const seqBusStale = computed(() =>
  !!seqBusMismatch.value && !props.busOptions.some((o) => o.value === seqBusMismatch.value))

// 总线由全局会话条切换。这里仍把当前总线记进当前序列（序列导出后可复用），
// 并清掉旧总线对应的执行结果；日志保留便于对比。
watch(selectedBus, (bus, prev) => {
  if (bus === prev) return
  if (activeSequence.value && bus) setSequenceBus(activeSequence.value.id, bus)
  emit('structure-changed')
})

function onCreateSequence(): void {
  createSequence('新序列', selectedBus.value)
  emit('structure-changed')
  emit('abort')
}

async function onDeleteSequence(): Promise<void> {
  const seq = activeSequence.value
  if (!seq) return
  if (!(await confirmDelete(seq.name, { title: '删除序列' }))) return
  deleteSequence(seq.id)
  emit('structure-changed')
  emit('abort')
  ElMessage.success('已删除')
}

function onSelectSequence(id: string): void {
  selectSequence(id)
  emit('structure-changed')
  emit('abort')
}

function onRenameSequence(name: string): void {
  const seq = activeSequence.value
  if (seq) renameSequence(seq.id, name)
}

function addBlankStep(): void {
  if (!addStep()) ElMessage.warning('步骤已达上限')
}

function onAddPreset(preset: { name: string; hex: string }): void {
  addStep({ name: preset.name, hex: preset.hex })
}

function pickFile(): void {
  fileInput.value?.click()
}

async function onFileChange(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  // 清空 value 允许重复选择同一个文件
  input.value = ''
  if (!file) return
  if (file.size > 1024 * 1024) {
    ElMessage.error('文件过大（上限 1MB）')
    return
  }
  const result = importFromJson(await file.text())
  if (!result.ok) {
    ElMessage.error(result.message)
    return
  }
  emit('structure-changed')
  emit('abort')
  ElMessage.success(result.message)
}

/**
 * 从回放会话导入（#18）：把会话里的请求帧转成序列步骤。
 *
 * 回放会话没有 steps 概念，按后端 `pair_requests` 的口径，每条 request 帧即一步
 * （其后的 response 帧只是回放比对用的期望值，单步调试不需要）。转换结果交给
 * `importFromJson`，与文件导入走同一套校验（非法 HEX 丢弃）、去重与撤销栈。
 */
const sessionDialog = ref(false)
const loadingSessions = ref(false)
const replaySessions = ref<ReplaySession[]>([])
const pickedSessionId = ref('')

async function openSessionImport(): Promise<void> {
  sessionDialog.value = true
  pickedSessionId.value = ''
  loadingSessions.value = true
  try {
    replaySessions.value = await listReplaySessions()
  } catch (e) {
    ElMessage.errorAction(e, '读取回放会话失败')
  } finally {
    loadingSessions.value = false
  }
}

function confirmSessionImport(): void {
  const session = replaySessions.value.find((s) => s.id === pickedSessionId.value)
  if (!session) return
  const requests = session.packets.filter((p) => p.direction === 'request')
  if (!requests.length) {
    ElMessage.warning('该会话没有请求帧，无法转成步骤')
    return
  }
  const result = importFromJson(JSON.stringify({
    id: `replay-${session.id}`,
    name: session.name,
    bus: selectedBus.value,
    steps: requests.map((p, i) => ({
      id: `${session.id}-${i}`,
      name: p.parsed || `请求 ${i + 1}`,
      hex: p.hex,
    })),
  }))
  if (!result.ok) {
    ElMessage.error(result.message)
    return
  }
  sessionDialog.value = false
  emit('structure-changed')
  emit('abort')
  ElMessage.success(`已从会话导入 ${requests.length} 个步骤`)
}

function safeFileName(name: string): string {  return name.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'step-sequence'
}

function exportFile(): void {
  const seq = activeSequence.value
  if (!seq) return
  const blob = new Blob([toJson()], { type: 'application/json;charset=utf-8' })
  triggerDownload(blob, `${safeFileName(seq.name)}.json`)
}

/** 撤销/重做：结构变更（增删步/序列、移动、导入）才入栈；步内容编辑靠输入框原生 Ctrl+Z。 */
function onUndo(): void {
  if (props.running || !canUndo.value) return
  undo()
  emit('structure-changed')
}

function onRedo(): void {
  if (props.running || !canRedo.value) return
  redo()
  emit('structure-changed')
}
</script>

<style scoped src="./stepDebugShared.css"></style>

<style scoped>
.action-divider { width: 1px; height: 18px; background: var(--el-border-color); margin: 0 4px; }
.actions { margin-top: 10px; display: flex; gap: 8px; flex-wrap: wrap; }
.hint { margin-top: 10px; font-size: 0.75rem; color: var(--el-text-color-secondary); }
.seq-bus-hint { margin: 8px 0; }
.file-input { display: none; }
</style>
