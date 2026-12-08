<template>
  <!-- 导出是只读操作，不受 point.write 限制；先选范围再选格式，
       避免「只想导当前设备却导出全部」后还要手工删行 -->
  <el-popover
    :visible="visible"
    placement="bottom-end"
    :width="336"
    trigger="click"
    popper-class="point-export-popover"
    @update:visible="emit('update:visible', $event)"
    @show="onShow"
  >
    <template #reference>
      <el-button size="small" :loading="exporting"><el-icon><Download /></el-icon> 导出</el-button>
    </template>
    <div class="export-panel">
      <p class="export-panel__title">导出范围</p>
      <el-radio-group v-model="scope" class="export-scope">
        <el-radio value="device" :disabled="!hasDevice">
          当前设备<span class="export-count">{{ deviceIds.length }}</span>
        </el-radio>
        <el-radio value="filtered" :disabled="filteredIds.length === 0">
          当前筛选结果<span class="export-count">{{ filteredIds.length }}</span>
        </el-radio>
        <el-radio value="all">全部配置点位</el-radio>
      </el-radio-group>
      <p v-if="blocked" class="export-panel__hint export-panel__warning">
        全部设备快照不完整，不能导出“当前筛选结果”；请先重新加载，或明确选择“全部配置点位”。
      </p>
      <p class="export-panel__title">文件格式</p>
      <el-radio-group v-model="format" class="export-format">
        <el-radio value="csv-basic">CSV 精简 10 列</el-radio>
        <el-radio value="csv-full">CSV 完整字段</el-radio>
        <el-radio value="json">JSON 完整快照</el-radio>
      </el-radio-group>
      <p class="export-panel__hint">
        “当前筛选结果”导出全部命中的显式配置点位，不受分页影响；模板展开的运行时点位不在导出范围。CSV 可直接改完后通过「批量导入 → 合并」导回。
      </p>
      <div class="export-panel__actions">
        <el-button size="small" @click="emit('update:visible', false)">取消</el-button>
        <el-button
          class="export-confirm"
          type="primary"
          size="small"
          :loading="exporting"
          :disabled="blocked || (scope !== 'all' && scopeIds.length === 0)"
          @click="emit('confirm', { scope, format })"
        >
          导出
        </el-button>
      </div>
    </div>
  </el-popover>
</template>

<script setup lang="ts">
/**
 * 点位清单的导出面板（范围 + 格式）。
 *
 * 从 PointList.vue 抽出：面板只负责「选范围 / 选格式」并把选择上抛，
 * 真正的导出动作（doExportPoints）与「成功后才关面板」仍由页面持有。
 */
import { computed, ref } from 'vue'
import { Download } from '@element-plus/icons-vue'
// 范围/格式是导出动作的领域类型，定义在 composables（usePoints/export），
// 面板只做选择与上抛；不要反过来让 composable 依赖视图目录。
import type {
  PointsExportFormat as ExportFormat,
  PointsExportScope as ExportScope,
} from '@/composables/devices/usePoints/export'

const props = defineProps<{
  visible: boolean
  exporting: boolean
  /** 是否存在「当前设备」范围：未选设备或全部设备视图时不可用 */
  hasDevice: boolean
  /** 当前设备的显式配置点位 id */
  deviceIds: string[]
  /** 当前筛选命中的显式配置点位 id */
  filteredIds: string[]
  /** 全量快照不完整：禁止用「当前筛选结果」冒充全量 */
  snapshotIncomplete: boolean
}>()

const emit = defineEmits<{
  'update:visible': [value: boolean]
  confirm: [payload: { scope: ExportScope; format: ExportFormat }]
}>()

const scope = ref<ExportScope>('device')
const format = ref<ExportFormat>('csv-basic')

const scopeIds = computed(() =>
  scope.value === 'device' ? props.deviceIds : scope.value === 'filtered' ? props.filteredIds : [],
)
/** 只有真的选了「当前筛选结果」才受快照不完整影响；其它范围仍可导出 */
const blocked = computed(() => props.snapshotIncomplete && scope.value === 'filtered')

/**
 * 打开面板时校正默认范围。
 *
 * 未选设备（或全部设备视图）时「当前设备」不可用：默认落到当前筛选结果；
 * 一个设备都没选且没有筛选时，用户仍可显式选择「全部配置点位」。
 */
function onShow(): void {
  if (!props.hasDevice && scope.value === 'device') {
    scope.value = props.filteredIds.length > 0 ? 'filtered' : 'all'
  }
}
</script>

<style scoped>
/* 导出范围/格式面板：单选项竖排，数量用弱化色跟随在标签后 */
.export-panel__title {
  margin: 0 0 6px;
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--text-secondary);
}
.export-panel__title:not(:first-child) {
  margin-top: 14px;
}
.export-scope,
.export-format {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
}
.export-scope :deep(.el-radio),
.export-format :deep(.el-radio) {
  margin-right: 0;
  height: 26px;
}
.export-count {
  margin-left: 4px;
  color: var(--text-placeholder);
  font-size: 0.75rem;
}
.export-panel__hint {
  margin: 12px 0 0;
  font-size: 0.75rem;
  line-height: 1.6;
  color: var(--text-secondary);
}
.export-panel__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}
</style>
