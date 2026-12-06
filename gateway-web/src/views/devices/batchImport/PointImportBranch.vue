<template>
  <el-card shadow="never" class="section-card" :class="{ 'import-branch--embedded': embedded }">
    <template #header>
      <div class="card-header">
        <SectionHeader v-if="!embedded" title="点位导入" icon="Document" />
        <span v-else class="embedded-title">选择文件或粘贴数据，校验后导入</span>
        <el-radio-group v-model="pointMode" size="small" aria-label="导入方式">
          <el-radio-button value="csv">CSV 文件</el-radio-button>
          <el-radio-button value="json">粘贴 JSON</el-radio-button>
        </el-radio-group>
      </div>
    </template>

    <el-steps :active="pointStep" finish-status="success" align-center>
      <el-step
        v-for="(title, idx) in pointStepTitles"
        :key="title"
        :title="title"
        :class="{ 'is-clickable': idx <= pointMaxStep && idx !== pointStep }"
        @click="goPointStep(idx)"
      />
    </el-steps>

    <div class="step-content">
      <!-- CSV Step 1: 下载模板 -->
      <div v-if="pointMode === 'csv' && pointStep === 0" class="step-body">
        <PointCsvTemplateStep
          @download-template="downloadPointTpl()"
          @download-full-template="downloadPointTpl('full')"
        />
      </div>

      <!-- CSV Step 2: 上传文件 -->
      <div v-else-if="pointMode === 'csv' && pointStep === 1" class="step-body">
        <ImportFileUpload
          :raw-text="pointRawText"
          :preview-lines="pointPreviewLines"
          @file-change="onPointFileChange"
        />
      </div>

      <!-- JSON Step 1: 粘贴 JSON -->
      <div v-else-if="pointMode === 'json' && pointStep === 0" class="step-body json-body">
        <PointJsonInputStep v-model:text="pointJsonText" />
      </div>

      <!-- 校验预览（两种方式共用） -->
      <div v-else-if="pointShowPreview" class="step-body">
        <ImportValidatePreview
          :rows="pointResult.rows"
          :columns="pointRowColumns"
          :total="pointResult.total"
          :valid="pointResult.valid"
          :invalid="pointResult.invalid"
          :loading="false"
          :max-height="320"
        />
      </div>

      <!-- 确认导入 -->
      <div v-else-if="pointConfirmStep" class="step-body">
        <div v-if="pointMode === 'csv' && !pointImportDone" class="write-mode">
          <span class="write-mode-label">写入模式</span>
          <el-radio-group v-model="pointWriteMode" size="small" aria-label="写入模式">
            <el-radio-button value="merge">合并</el-radio-button>
            <el-radio-button value="replace">覆盖</el-radio-button>
          </el-radio-group>
          <span class="write-mode-hint">{{ pointWriteModeHint }}</span>
        </div>
        <ImportResultPanel
          :icon="pointImportDone ? 'success' : 'info'"
          :title="pointImportDone ? `成功导入 ${pointImportedCount} 个点位` : '确认导入以下有效数据'"
          :sub-title="pointImportDone ? '' : `共 ${pointResult.valid} 行有效数据，跳过 ${pointResult.invalid} 行无效数据`"
        >
          <template #extra>
            <el-button v-if="!pointImportDone" type="primary" :loading="pointImporting" @click="doImportPoints">
              <el-icon><Check /></el-icon> 确认导入
            </el-button>
            <template v-else>
              <el-button v-if="!embedded" type="primary" @click="goImportedHistory">查看历史</el-button>
              <el-button v-if="!embedded" @click="goImportedPoints">读取验证 / 点位列表</el-button>
              <el-button @click="resetPoint">{{ embedded ? '继续导入' : '开始新的导入' }}</el-button>
            </template>
          </template>
        </ImportResultPanel>
      </div>
    </div>

    <div class="step-actions">
      <el-button v-if="pointStep > 0" @click="pointStep--">上一步</el-button>
      <!-- CSV 第 1 步：必须给出前进路径，否则流程会卡死在模板下载 -->
      <el-button v-if="pointMode === 'csv' && pointStep === 0" type="primary" @click="advancePointStep(1)">下一步：上传文件</el-button>
      <el-button v-if="pointMode === 'csv' && pointStep === 1 && pointRawText" type="primary" @click="parseAndValidatePointCsv">下一步：校验</el-button>
      <el-button v-if="pointMode === 'json' && pointStep === 0" type="primary" :disabled="!pointJsonText.trim()" @click="parsePointJson">校验数据</el-button>
      <el-button v-if="pointShowPreview" type="primary" @click="advancePointStep(pointPreviewStep + 1)">下一步：确认导入</el-button>
    </div>
  </el-card>
</template>

<script setup lang="ts">
/**
 * 批量导入 · 点位分支（CSV 文件 / 粘贴 JSON 两种来源）。
 *
 * 原「点位 CSV 批量导入」页已删除，其 CSV 模板下载、上传解析校验预览、确认导入
 * 以及 JSON 粘贴导入能力全部并入这里：两种来源共用 el-steps 骨架与校验预览步，
 * 状态各自独立（pointStep / pointResult / pointPayload），切换来源互不污染。
 *
 * 服务端契约不变：点位调用 batchImportPoints。
 *
 * 典型应用场景：批量导入页选择「点位」导入对象时展示。
 */
import { ref, computed, h, watch } from 'vue'
import { useRouter } from 'vue-router'
import { type UploadFile } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { Check } from '@element-plus/icons-vue'
import { downloadCsvText } from '@/utils/csv/exportCsv'
import { parseImportPoints } from '@/utils/csv/importPoints'
import { pointsSessionLink } from '@/utils/ui/sessionLink'
import { coreLocation, QUERY_KEYS, ROUTE_NAMES, TABS } from '@/router/links'
import { batchImportPoints, exportPoints } from '@/api/acquisition/points'
import type { PointConfig } from '@/api/types'
import type { ColumnDef } from '@/components/DataTable.vue'
import { protocolColumn, addressColumn, tagColumn } from '@/composables/core/commonColumns'
import { POINT_FIELDS_BASIC, POINT_FIELDS_FULL } from '@/utils/device/pointFields'
import SectionHeader from '@/components/SectionHeader.vue'
import ImportFileUpload from './ImportFileUpload.vue'
import ImportValidatePreview from './ImportValidatePreview.vue'
import ImportResultPanel from './ImportResultPanel.vue'
import PointCsvTemplateStep from './PointCsvTemplateStep.vue'
import PointJsonInputStep from './PointJsonInputStep.vue'
import { buildMergedPayload, parsePointCsvRows, type PointWriteMode } from './pointCsv'
import type { PointParseResult, PointRow } from './types'

withDefaults(defineProps<{
  /** 嵌入点位清单抽屉时去掉页面大卡片标题和跳转按钮，导入成功由宿主页刷新。 */
  embedded?: boolean
}>(), {
  embedded: false,
})
const emit = defineEmits<{
  imported: [count: number]
}>()

const router = useRouter()

const pointMode = ref<'csv' | 'json'>('csv')
const pointStep = ref(0)
/** 已解锁的最远步骤：步骤条只允许回跳到已解锁的位置 */
const pointMaxStep = ref(0)
const pointRawText = ref('')
const pointJsonText = ref('')
const pointResult = ref<PointParseResult>({ total: 0, valid: 0, invalid: 0, rows: [] })
/** 真正提交给后端的数据（CSV 行与 JSON 行各自由自己的规则归一，避免默认值覆盖用户输入） */
const pointPayload = ref<PointConfig[]>([])
const pointImporting = ref(false)
const pointImportDone = ref(false)
const pointImportedCount = ref(0)
/** 写入语义：合并（默认，只改 CSV 里出现过的列）/ 覆盖（整点替换） */
const pointWriteMode = ref<PointWriteMode>('merge')
/** CSV 表头里真正出现过的可映射列（合并模式据此判断覆盖范围） */
const pointPresentColumns = ref<string[]>([])

/** 写入模式的说明文案：把「留空」与「没出现」两种语义讲清楚 */
const pointWriteModeHint = computed(() =>
  pointWriteMode.value === 'merge'
    ? '合并：CSV 中出现的列覆盖现有点位，没出现的列（scale、unit、公式等）保留原值；出现的列留空表示清空该字段。'
    : '覆盖：整点替换，CSV 未提到的字段会被重置为默认值（如 scale 归 1、公式清空）。',
)

const pointStepTitles = computed(() =>
  pointMode.value === 'csv'
    ? ['下载模板', '上传文件', '校验预览', '确认导入']
    : ['粘贴 JSON', '校验预览', '确认导入'],
)
/** 预览步骤：CSV 为第 3 步（索引 2），JSON 为第 2 步（索引 1） */
const pointPreviewStep = computed(() => (pointMode.value === 'csv' ? 2 : 1))
const pointShowPreview = computed(() => pointStep.value === pointPreviewStep.value)
const pointConfirmStep = computed(() => pointStep.value === pointPreviewStep.value + 1)

const pointPreviewLines = computed(() => pointRawText.value.split('\n').slice(0, 5).join('\n'))

/** 步骤条回跳：只允许跳回已解锁步骤 */
function goPointStep(idx: number) {
  if (idx > pointMaxStep.value) return
  pointStep.value = idx
}

/**
 * 前进到指定步骤：前进不受回跳守卫限制，并同步解锁该步骤。
 * 之前「下一步」按钮复用 goStep，而 maxStep 初始为 0，导致 goStep(1) 被直接拦截，
 * 页面永远停在第 1 步、文件控件不渲染，CSV 导入整条链路不可用。
 */
function advancePointStep(idx: number) {
  pointMaxStep.value = Math.max(pointMaxStep.value, idx)
  pointStep.value = idx
}

watch(pointMode, () => {
  resetPoint()
})

const pointRowColumns: ColumnDef<PointRow>[] = [
  { key: 'line', title: '行号', width: 60 },
  { key: 'id', title: '点位 ID', minWidth: 120, ellipsis: true },
  { key: 'name', title: '点位名称', minWidth: 120, ellipsis: true },
  { key: 'bus', title: '所属总线', width: 100, ellipsis: true },
  protocolColumn<PointRow>({ width: 80, useLabel: false }),
  addressColumn<PointRow>({ title: '点位地址', minWidth: 100 }),
  { key: 'slave_id', title: '从站', width: 70 },
  tagColumn<PointRow>('valid', {
    title: '状态',
    width: 70,
    type: (row) => (row.valid ? 'success' : 'danger'),
    label: (row) => (row.valid ? '有效' : '无效'),
  }),
  {
    key: 'error',
    title: '校验错误信息',
    minWidth: 160,
    ellipsis: true,
    cell: (row) => h('span', { class: 'error-text' }, row.error || '无'),
  },
]

/** 生成点位 CSV 模板（精简 10 列 / 完整字段两档，列名与导出保持一致） */
function downloadPointTpl(kind: 'basic' | 'full' = 'basic') {
  const fields = kind === 'full' ? POINT_FIELDS_FULL : POINT_FIELDS_BASIC
  const header = fields.map((f) => f.column).join(',')
  const example: Record<string, string> = {
    id: 'temp_001', name: '温度传感器1', device_id: 'dev_001', bus: 'bus1',
    protocol: 'modbus', address: '40001', slave_id: '1', address_num: '1',
    function_code: '3', data_type: 'f32', byte_order: 'ABCD', register_count: '2',
    interval: '10', scale: '1', offset: '0', deadband: '0', on_change: 'false',
    unit: '℃', writable: 'false',
  }
  const row = fields.map((f) => example[f.column] ?? '')
  // 走统一入口：BOM 由 downloadCsvText 附加，否则 Excel 打开示例里的中文是乱码
  downloadCsvText(`${header}\n${row.join(',')}\n`, kind === 'full' ? 'points_template_full.csv' : 'points_template.csv')
  ElMessage.success('模板已开始下载，填好后点「下一步：上传文件」')
}

function onPointFileChange(file: UploadFile) {
  if (!file.raw) {
    ElMessage.warning('文件无效')
    return
  }
  const reader = new FileReader()
  reader.onload = (e) => {
    pointRawText.value = String(e.target?.result || '')
  }
  reader.readAsText(file.raw, 'utf-8')
}

/**
 * 点位 CSV 解析与校验。
 *
 * 解析与默认值补齐放在 ./pointCsv.ts（纯函数），这里只负责把结果写回本组件的状态并推进步骤。
 */
function parseAndValidatePointCsv() {
  const outcome = parsePointCsvRows(pointRawText.value)
  if (!outcome.ok) { ElMessage.warning(outcome.message); return }
  pointResult.value = outcome.result
  pointPayload.value = outcome.payload
  pointPresentColumns.value = outcome.presentColumns
  pointMaxStep.value = 3
  pointStep.value = 2
}

/** JSON 粘贴：逐字段类型校验后进入预览（复用 @/utils/importPoints 的统一口径） */
function parsePointJson() {
  const { valid, error } = parseImportPoints(pointJsonText.value)
  if (valid.length === 0) {
    ElMessage.warning(error || '未找到有效点位')
    return
  }
  if (error) ElMessage.warning(error)
  const rows: PointRow[] = valid.map((p, i) => ({ ...p, line: i + 1, valid: true }))
  pointResult.value = { total: valid.length, valid: valid.length, invalid: 0, rows }
  pointPayload.value = valid
  pointMaxStep.value = 2
  pointStep.value = 1
}

/**
 * 按写入语义组装最终提交的数据。
 *
 * - 覆盖模式 / JSON 粘贴：直接用校验阶段归一好的 payload（历史行为不变）；
 * - 合并模式：先拉现场现有点位，以其为基底，只覆盖 CSV 里出现过的列。
 *   现有点位取的是**配置点位**（cfg.points），与导出范围一致；
 *   模板设备展开出来的点位不在其中，若 CSV 里出现同名 id 会被当成新增点位写入。
 */
async function resolvePointPayload(): Promise<PointConfig[]> {
  if (pointMode.value !== 'csv' || pointWriteMode.value !== 'merge') return pointPayload.value
  const { points } = await exportPoints()
  const existing = new Map(points.map((p) => [p.id, p]))
  return buildMergedPayload(
    pointResult.value.rows.filter((r) => r.valid),
    existing,
    new Set(pointPresentColumns.value),
  )
}

async function doImportPoints() {
  if (pointPayload.value.length === 0) { ElMessage.warning('没有有效数据可导入'); return }
  pointImporting.value = true
  try {
    const payload = await resolvePointPayload()
    await batchImportPoints(payload)
    pointImportedCount.value = payload.length
    pointImportDone.value = true
    emit('imported', payload.length)
    ElMessage.success(`成功导入 ${payload.length} 个点位`)
  } catch (e) {
    ElMessage.errorAction(e, '导入失败', '请检查数据后重试')
  } finally {
    pointImporting.value = false
  }
}

/** 导入完成后回到目标设备的点位清单，可逐点读取验证；不猜用户要验证哪一个点。 */
function goImportedPoints() {
  const first = pointPayload.value.find((p) => p.device_id)
  void router.push(pointsSessionLink({
    device: first?.device_id ?? undefined,
    bus: first?.bus,
  }))
}

/** 历史页支持多点 point_id；批量导入只带本次前 20 个点位，避免 URL 过长。 */
function goImportedHistory() {
  const points = pointPayload.value.filter((p) => p.device_id && p.id).slice(0, 20)
  const first = points[0]
  if (!first?.device_id) {
    void router.push(coreLocation(ROUTE_NAMES.data, TABS.history))
    return
  }
  void router.push(coreLocation(ROUTE_NAMES.data, TABS.history, {
    [QUERY_KEYS.device]: first.device_id,
    [QUERY_KEYS.bus]: first.bus,
    [QUERY_KEYS.point]: first.id,
    [QUERY_KEYS.pointId]: points.map((p) => p.id).join(','),
  }))
}

function resetPoint() {
  pointStep.value = 0
  pointMaxStep.value = 0
  pointRawText.value = ''
  pointJsonText.value = ''
  pointPayload.value = []
  pointResult.value = { total: 0, valid: 0, invalid: 0, rows: [] }
  pointImportDone.value = false
  pointImportedCount.value = 0
  pointPresentColumns.value = []
  pointWriteMode.value = 'merge'
}
</script>

<style scoped>
.section-card { border-radius: var(--radius-card); }
.import-branch--embedded { border: 0; box-shadow: none; }
.import-branch--embedded :deep(.el-card__header) { padding: 0 0 12px; }
.import-branch--embedded :deep(.el-card__body) { padding: 0; }
.embedded-title { color: var(--text-secondary); font-size: 0.8125rem; }
.card-header { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.step-body { padding: 24px 0; text-align: center; min-height: 200px; display: flex; flex-direction: column; align-items: center; justify-content: center; }
.json-body { align-items: stretch; }
.step-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
.is-clickable { cursor: pointer; }
.write-mode { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: center; margin-bottom: 14px; font-size: 0.8125rem; }
.write-mode-label { color: var(--text-regular); font-weight: 600; }
.write-mode-hint { color: var(--text-secondary); flex-basis: 100%; }
</style>
