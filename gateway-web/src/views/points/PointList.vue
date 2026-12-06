<template>
  <div class="points">
    <el-card shadow="never" class="section-card">
      <template #header>
        <!-- 页面标题由 HubShell 按页签渲染（点位清单），这里只保留数量徽标与操作区 -->
        <div class="list-toolbar">
          <el-tag type="info" effect="plain" round size="small" class="count-badge">
            {{ hasFilters ? `${total} / ${mergedPoints.length} 个` : `${mergedPoints.length} 个` }}
          </el-tag>
          <div class="list-actions">
            <FilterToolbar
              v-model="filterValues"
              :fields="pointFilterFields"
              class="point-filters"
              @clear="clearPointFilters"
            >
              <el-select
                v-model="deviceView"
                :placeholder="devices.length === 0 ? '暂无可选设备' : '选择设备'"
                aria-label="选择设备"
                style="width: 190px"
                @change="onDeviceChange"
                clearable
                filterable
                :disabled="devices.length === 0"
              >
                <el-option label="全部设备（跨设备检索）" value="__all__" />
                <el-option v-for="d in devices" :key="d.id" :label="d.name" :value="d.id" />
              </el-select>
              <template #append>
                <el-tooltip content="刷新点位列表" placement="bottom">
                  <el-button size="small" :aria-label="'刷新'" @click="loadPoints"><el-icon><Refresh /></el-icon></el-button>
                </el-tooltip>
                <!-- 点位导入就近放在清单页；旧 /devices?tab=batch-import 与搜索索引继续保留 -->
                <el-tooltip content="CSV 文件或粘贴 JSON 批量导入" placement="bottom">
                  <span>
                    <el-button v-if="canWritePoint" size="small" @click="pointImportVisible = true"><el-icon><Upload /></el-icon> 批量导入</el-button>
                  </span>
                </el-tooltip>
                <!-- 导出是只读操作，不受 point.write 限制；先选范围再选格式，
                     避免「只想导当前设备却导出全部」后还要手工删行 -->
                <el-popover
                  v-model:visible="exportPanelVisible"
                  placement="bottom-end"
                  :width="336"
                  trigger="click"
                  popper-class="point-export-popover"
                  @show="prepareExportScope"
                >
                  <template #reference>
                    <el-button size="small" :loading="exportingPoints"><el-icon><Download /></el-icon> 导出</el-button>
                  </template>
                  <div class="export-panel">
                    <p class="export-panel__title">导出范围</p>
                    <el-radio-group v-model="exportScope" class="export-scope">
                      <el-radio value="device" :disabled="!selectedDevice">
                        当前设备<span class="export-count">{{ deviceConfigCount }}</span>
                      </el-radio>
                      <el-radio value="filtered" :disabled="filteredConfigCount === 0">
                        当前筛选结果<span class="export-count">{{ filteredConfigCount }}</span>
                      </el-radio>
                      <el-radio value="all">全部配置点位</el-radio>
                    </el-radio-group>
                    <p v-if="exportScopeBlocked" class="export-panel__hint export-panel__warning">
                      全部设备快照不完整，不能导出“当前筛选结果”；请先重新加载，或明确选择“全部配置点位”。
                    </p>
                    <p class="export-panel__title">文件格式</p>
                    <el-radio-group v-model="exportFormat" class="export-format">
                      <el-radio value="csv-basic">CSV 精简 10 列</el-radio>
                      <el-radio value="csv-full">CSV 完整字段</el-radio>
                      <el-radio value="json">JSON 完整快照</el-radio>
                    </el-radio-group>
                    <p class="export-panel__hint">
                      “当前筛选结果”导出全部命中的显式配置点位，不受分页影响；模板展开的运行时点位不在导出范围。CSV 可直接改完后通过「批量导入 → 合并」导回。
                    </p>
                    <div class="export-panel__actions">
                      <el-button size="small" @click="exportPanelVisible = false">取消</el-button>
                      <el-button
                        class="export-confirm"
                        type="primary"
                        size="small"
                        :loading="exportingPoints"
                        :disabled="exportScopeBlocked || (exportScope !== 'all' && exportScopeIds.length === 0)"
                        @click="confirmExport"
                      >
                        导出
                      </el-button>
                    </div>
                  </div>
                </el-popover>
                <!-- 低频高级能力按上下文收进“更多”，不再与新增/导入/导出同排陈列 -->
                <el-dropdown trigger="click" @command="onMoreCommand">
                  <el-button size="small">
                    更多<el-icon class="el-icon--right"><ArrowDown /></el-icon>
                  </el-button>
                  <template #dropdown>
                    <el-dropdown-menu>
                      <el-dropdown-item command="tools"><el-icon><Tools /></el-icon> 地址与批量工具</el-dropdown-item>
                      <el-dropdown-item command="meter-repair">表计地址误存扫描与修复</el-dropdown-item>
                      <el-dropdown-item command="virtual">虚拟点位 / 公式派生</el-dropdown-item>
                      <template v-if="canWritePoint && selectedDevice">
                        <el-dropdown-item divided command="copy"><el-icon><CopyDocument /></el-icon> 复制到其他设备</el-dropdown-item>
                        <el-dropdown-item command="generate"><el-icon><MagicStick /></el-icon> 批量生成</el-dropdown-item>
                      </template>
                    </el-dropdown-menu>
                  </template>
                </el-dropdown>
                <TablePrefsMenu table-id="points" :columns="toggleableColumns" />
              </template>
            </FilterToolbar>
            <PageHeaderActions>
              <el-tooltip :disabled="!!selectedDevice" content="请选择具体设备后新增；全部设备视图用于检索与导出" placement="bottom">
                <span>
                  <el-button v-if="canWritePoint" type="primary" size="small" :disabled="!selectedDevice" @click="openCreate"><el-icon><Plus /></el-icon> 新增点位</el-button>
                </span>
              </el-tooltip>
            </PageHeaderActions>
          </div>
        </div>
      </template>

      <el-alert
        v-if="allDevices && allDevicesIncomplete"
        type="warning"
        :closable="false"
        show-icon
        class="load-error"
        title="全部设备数据不完整：当前结果可能只是部分配置点位，不能据此判断全库无匹配或导出完整清单"
      />

      <!-- 加载失败必须显式说明：否则空表会被当成「该设备没有点位」 -->
      <el-alert
        v-if="loadError"
        type="error"
        :closable="false"
        show-icon
        class="load-error"
        :title="`点位数据加载失败：${loadError}`"
      >
        <el-button size="small" type="danger" plain @click="retryLoad">重试</el-button>
      </el-alert>

      <!--
        批量操作条与分页都已下沉到 DataTable：
        页面只声明「对选中项能做什么」，不再重复拼 SelectionBar / el-pagination。
      -->
      <DataTable
        ref="tableRef"
        :data="pagedPoints"
        :columns="pointColumns"
        :hidden-columns="hiddenColumns"
        :sort-key="sortKey"
        :sort-order="sortOrder"
        row-key="id"
        :selectable="!allDevices"
        :row-selectable="isRowSelectable"
        preserve-selection
        stripe
        :loading="loading"
        :empty-text="emptyDescription"
        :empty-action-text="emptyAction?.text"
        :row-class-name="pointRowClass"
        :batch-hint="pageCount > 1 ? '可跨页勾选，操作作用于全部已选' : ''"
        v-model:page="page"
        v-model:page-size="pageSize"
        :total="total"
        :page-sizes="pageSizes"
        @selection-change="onSelectionChange"
        @sort-change="onSortChange"
        @empty-action="emptyAction?.run()"
      >
        <template #batch-actions>
          <el-button v-if="canWritePoint" type="warning" size="small" @click="openBatchEdit">
            <el-icon><Operation /></el-icon> 批量修改
          </el-button>
          <el-button v-if="canWritePoint" type="danger" size="small" @click="batchDelete">
            <el-icon><Delete /></el-icon> 批量删除
          </el-button>
        </template>
      </DataTable>
    </el-card>

    <!-- 点位工具抽屉：与列表同屏，克隆/偏移时能直接对照当前设备；?tool= 可直达 -->
    <el-drawer v-model="showTools" title="点位工具" :size="DRAWER_SIZE_LG" destroy-on-close>
      <PointTools :initial-address="toolAddress" :initial-slave-id="toolSlaveId" />
    </el-drawer>

    <PointsCopyDialog v-model="showCopy" :devices="devices" :selected-device="selectedDevice" :selected-device-name="currentDeviceName" :points="points" @copied="loadPoints" />

    <!-- 单点新增/编辑：窄屏用弹窗，宽屏用右侧检查器；表单模型与回调由本页 provide -->
    <PointsFormDialog v-if="inspectorMode === 'dialog'" />

    <SideInspector
      v-if="inspectorMode !== 'dialog' && showForm"
      :title="formMode === 'create' ? '新增点位' : '编辑点位'"
      :subtitle="`继承设备「${formDeviceName}」的总线与协议`"
      @close="formGuard.close()"
    >
      <PointsFormBody />
      <template #footer>
        <el-button @click="formGuard.close()">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="onPointSaved">
          {{ formMode === 'create' ? '创建' : '保存' }}
        </el-button>
      </template>
    </SideInspector>

    <MeterAddressRepairDrawer
      v-model="meterRepairVisible"
      :devices="devices"
      :points="points as unknown as PointConfig[]"
      @repaired="loadPoints"
    />

    <PointBatchEditDrawer
      v-model="batchGridVisible"
      :selection="selection"
      :points="points"
      :selected-device="allDevices ? '' : selectedDevice"
      :devices="devices"
      :mode="batchGridMode"
      @submitted="onBatchSubmitted"
    />

    <!-- #7：导入就在点位清单完成；旧设备批量导入页仍保留，用于设备导入和旧深链 -->
    <el-drawer
      v-model="pointImportVisible"
      title="导入点位"
      :size="DRAWER_SIZE_LG"
      :close-on-click-modal="false"
      destroy-on-close
    >
      <PointImportBranch embedded @imported="onPointsImported" />
      <template #footer>
        <div class="import-drawer-footer">
          <el-button @click="pointImportVisible = false">关闭</el-button>
          <el-button @click="goLegacyBatchImport">打开完整批量导入页</el-button>
        </div>
      </template>
    </el-drawer>
  </div>
</template>
<script setup lang="ts">
import { computed, nextTick, provide, ref, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import { ArrowDown, CopyDocument, Download, MagicStick, Refresh, Upload, Plus, Tools } from '@element-plus/icons-vue'
import { usePoints } from '@/composables/devices/usePoints'
import { useTablePager } from '@/composables/core/useTablePager'
import { useQueryState } from '@/composables/core/useQueryState'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'
import { useColumnPrefs } from '@/composables/core/useTablePrefs'
import { usePermission } from '@/composables/auth/usePermission'
import { useAuthStore } from '@/stores/auth'
import { canAccessAdminOnly } from '@/router/access/tabPermissions'
import { useInspectorMode } from '@/composables/core/useInspector'
import SideInspector from '@/views/layout/SideInspector.vue'
import TablePrefsMenu from '@/components/TablePrefsMenu.vue'
import FilterToolbar, { type FilterField } from '@/components/FilterToolbar.vue'
import PageHeaderActions from '@/components/PageHeaderActions'
// 必须显式 import：这些文件在 src/views/points/dialogs/ 下，而 unplugin-vue-components
// 默认只扫 src/components/，扫不到就只在控制台留一条 Failed to resolve component，
// 按钮点得动但弹窗永远不出现（静默失效）。
import PointsCopyDialog from './dialogs/PointsCopyDialog.vue'
import PointsFormDialog from './dialogs/PointsFormDialog.vue'
import PointsFormBody from './dialogs/PointsFormBody.vue'
import PointTools from './PointTools.vue'
import PointBatchEditDrawer from './batchEdit/PointBatchEditDrawer.vue'
import MeterAddressRepairDrawer from './meterRepair/MeterAddressRepairDrawer.vue'
import type { PointConfig } from '@/api/types'
import PointImportBranch from '@/views/devices/batchImport/PointImportBranch.vue'
import { pointFormContextKey } from './pointFormContext'
import { createPointColumns } from './components/pointColumns'
import type { PointRowView } from '@/composables/devices/usePoints'
import { flashHighlightRow } from '@/utils/ui/tableHighlight'
import { diagnosisLink, historyLink, packetCaptureLink, protocolConvertLink, deviceBatchImportLink } from '@/router/links'
import { showNextStepNotification } from '@/utils/ui/nextStepNotification'
import { useUnmountedGuard } from '@/composables/core/useUnmountedGuard'

const router = useRouter()
const route = useRoute()
function goDevices() { router.push("/devices") }

const {
  devices, points, mergedPoints, loading, loadError, selectedDevice, currentDeviceName,
  allDevices, allDevicesIncomplete,
  northInterval, selection,
  pointForm, pointFormRef, pointRules, formMode, submitting, showForm,
  currentBusVariant, formDeviceName,
  showCopy,
  exportingPoints, doExportPoints,
  protocolLabel,
  onSelectionChange, loadPoints, loadDevices,
  readPoint, removePoint, batchDelete,
  openCreate, openEdit, resetForm, submitPoint, toggleWritable, savePointField,
} = usePoints()

/** 点位 → 采集诊断：统一会话链接携带设备/总线/点位，诊断页由 useObjectSession 还原目标 */
function goDiagnosis(row: PointRowView) {
  const device = row.deviceId || selectedDevice.value
  void router.push(diagnosisLink({
    device,
    bus: row.bus,
    point: row.id,
  }))
}

/** 保存成功后给出两个明确验证入口；读取仍复用现有单点读取，不引入新的采集契约。 */
async function onPointSaved(): Promise<{ id: string; device: string; bus: string } | null> {
  const draftName = pointForm.name
  const saved = await submitPoint()
  if (!saved) return null
  const session = { device: saved.device, bus: saved.bus, point: saved.id }
  showNextStepNotification({
    title: '点位已保存',
    message: `「${draftName || saved.id}」已保存，可立即读取一次验证通信，或查看历史数据。`,
    actions: [
      {
        label: '读取验证',
        onClick: () => void readPoint({ id: saved.id }),
      },
      {
        label: '查看历史',
        primary: false,
        onClick: () => void router.push(historyLink(session)),
      },
    ],
  })
  return saved
}

// 按钮级权限：写操作（增删改 / 批量导入 / 批量生成）仅 point.write 可见
const { can } = usePermission()
const auth = useAuthStore()
const canWritePoint = computed(() => can('point.write'))
const canConfigureUplink = computed(() => canAccessAdminOnly({
  roleId: auth.roleId,
  credential: auth.credential,
  scopes: auth.scopes,
}))

// 未保存更改守卫：新增/编辑点位弹窗。弹窗级拦 X/ESC/取消；scope 桥接路由级注册表，
// 弹窗开着跳路由 / 切 Hub tab 仍被 router.beforeEach / HubShell 拦截。
const formGuard = useDialogDirtyGuard(showForm, () => pointForm, { scope: route.path })

/** inline / drawer 使用右侧检查器；非 Hub 与 <960 一律使用普通弹窗 */
const inspectorMode = useInspectorMode()

/**
 * 点位工具抽屉：状态写在 ?tool=，便于分享/刷新后仍停在同一个工具。
 * 兼容两种旧深链：
 * - ?tab=point-tools&sub=addr-calculator（HubShell toolAliases 直接迁移为 ?tool=）
 * - ?tab=points&sub=addr-calculator（外部书签；PointsBoard 会忽略未知分段）
 */
const POINT_TOOL_NAMES = new Set(['point-clone', 'find-replace', 'addr-calculator', 'address-offset'])
const toolParam = useQueryState('tool')
const subParam = useQueryState('sub')
const showTools = ref(false)
const toolAddress = ref('')
const toolSlaveId = ref<number | undefined>()

if (POINT_TOOL_NAMES.has(subParam.value)) {
  toolParam.value = subParam.value
  subParam.value = ''
}

watch(toolParam, (v) => {
  showTools.value = !!v
}, { immediate: true })
watch(showTools, (open) => {
  if (open) {
    if (!toolParam.value) toolParam.value = 'point-clone'
  } else if (toolParam.value) {
    toolParam.value = ''
  }
})
function openTools(): void {
  toolAddress.value = ''
  toolSlaveId.value = undefined
  showTools.value = true
}

/** 从当前行进入地址工具：带上该行真实地址与从站，无需手工重输。 */
function openAddressTools(row: PointRowView): void {
  toolAddress.value = row.address || ''
  toolSlaveId.value = row.slave_id ?? undefined
  toolParam.value = 'addr-calculator'
  showTools.value = true
}

function goPointPacket(row: PointRowView): void {
  void router.push(packetCaptureLink({ device: row.deviceId || selectedDevice.value, bus: row.bus, point: row.id }))
}
function goPointHistory(row: PointRowView): void {
  void router.push(historyLink({ device: row.deviceId || selectedDevice.value, bus: row.bus, point: row.id }))
}
function goPointConvert(row: PointRowView): void {
  void router.push(protocolConvertLink({
    device: row.deviceId || selectedDevice.value,
    bus: row.bus,
    point: row.id,
  }))
}

// 单点表单弹窗（PointsFormDialog.vue）的上下文：表单模型是 reactive 对象，
// 弹窗模板里的 v-model 会直接改它的字段——走 props 下发会被 vue/no-mutating-props
// 拦下，注入同一个对象则与拆分前行为完全一致（详见 pointFormContext.ts）。
provide(pointFormContextKey, {
  pointForm, pointRules, pointFormRef, formMode, submitting, showForm,
  currentDeviceName, currentBusVariant, formDeviceName, northInterval, protocolLabel, formGuard,
  submitPoint: onPointSaved,
  resetForm,
})

/**
 * 点位列表的搜索 + 分页。
 * 点位是单设备可上千行的数据，只靠滚动很难定位；分页后配合 DataTable 的
 * preserve-selection，可以「本页全选 → 翻页继续选 → 一次性批量删除」。
 */
const keyword = useQueryState('kw')
const sourceFilter = useQueryState('source')
const writableFilter = useQueryState('writable')
const slaveFilter = useQueryState('slave')
// 设备选择写进 URL：切到别的页面再回来、或刷新后仍停在原来的设备上
const deviceParam = useQueryState('device')
const ALL_DEVICES = '__all__'
/**
 * 下拉值与 selectedDevice 分开：空字符串在 el-select 中会被当成 placeholder，
 * 因此“全部设备”使用显式哨兵；URL 则用简短的 device=all。
 */
const deviceView = computed<string>({
  get: () => allDevices.value ? ALL_DEVICES : selectedDevice.value,
  set: (value) => {
    const wantsAll = value === ALL_DEVICES || value === ''
    allDevices.value = wantsAll
    selectedDevice.value = wantsAll ? '' : value
  },
})

const pointFilterFields = computed<FilterField[]>(() => [
  { key: 'kw', type: 'input', placeholder: 'ID / 名称 / 地址 / 设备', ariaLabel: '搜索点位', width: 220 },
  {
    key: 'source', type: 'select', placeholder: '点位来源', width: 140, advanced: true,
    options: [
      { label: '配置点位', value: 'config' },
      { label: '模板展开', value: 'template' },
    ],
  },
  {
    key: 'writable', type: 'select', placeholder: '读写属性', width: 130, advanced: true,
    options: [
      { label: '可写', value: 'true' },
      { label: '只读', value: 'false' },
    ],
  },
  {
    key: 'slave', type: 'select', placeholder: '从站地址', width: 120, advanced: true,
    options: [...new Set(mergedPoints.value.map((p) => p.slave_id).filter((v) => v !== null && v !== undefined))]
      .sort((a, b) => Number(a) - Number(b))
      .map((v) => ({ label: `从站 ${v}`, value: String(v) })),
  },
])

const filterValues = computed({
  get: () => ({
    kw: keyword.value,
    source: sourceFilter.value,
    writable: writableFilter.value,
    slave: slaveFilter.value,
  }),
  set: (value) => {
    keyword.value = String(value.kw ?? '')
    sourceFilter.value = String(value.source ?? '')
    writableFilter.value = String(value.writable ?? '')
    slaveFilter.value = String(value.slave ?? '')
  },
})
const hasFilters = computed(() => Object.values(filterValues.value).some(Boolean))
function clearPointFilters(): void {
  filterValues.value = { kw: '', source: '', writable: '', slave: '' }
}
// 深链带过来的目标点位 ID（?highlight=）：高亮 + 翻页定位 + 滚动到视口中央
const highlight = useQueryState('highlight')
const tableRef = ref<{ clearSelection: () => void } | null>(null)

const kw = computed(() => keyword.value.trim().toLowerCase())

/** 导出范围面板：默认跟随当前设备，避免误导出全网关配置 */
const exportPanelVisible = ref(false)
const exportScope = ref<'device' | 'filtered' | 'all'>('device')
const exportFormat = ref<'csv-basic' | 'csv-full' | 'json'>('csv-basic')

/** 当前设备的显式配置点位（未选设备时为空，避免把「全部」误标成「当前设备」） */
const deviceConfigRows = computed(() => selectedDevice.value && !allDevices.value
  ? mergedPoints.value.filter((p) => p._source !== 'template')
  : [])
const deviceConfigCount = computed(() => deviceConfigRows.value.length)

const {
  page, pageSize, pageSizes, total, pageCount, matched, paged: pagedPoints, reset,
  sortKey, sortOrder, toggleSort,
} = useTablePager(
  mergedPoints,
  (p) => {
    if (sourceFilter.value === 'template' && p._source !== 'template') return false
    if (sourceFilter.value === 'config' && p._source === 'template') return false
    if (writableFilter.value && String(!!p.writable) !== writableFilter.value) return false
    if (slaveFilter.value && String(p.slave_id ?? '') !== slaveFilter.value) return false
    return !kw.value ||
      [p.id, p.name, p.address, p.bus, p._deviceName, p.deviceId, String(p.slave_id ?? '')]
        .some((v) => String(v ?? '').toLowerCase().includes(kw.value))
  },
  // 页码/每页行数/排序进 URL：现场出问题时可直接把这一屏的链接发过来
  { syncUrl: true },
)

/** 当前筛选命中的显式配置点位（matched 含模板展开行，导出时必须剔除） */
const filteredConfigRows = computed(() => matched.value.filter((p) => p._source !== 'template'))
const filteredConfigCount = computed(() => filteredConfigRows.value.length)
const exportScopeIds = computed(() =>
  exportScope.value === 'device'
    ? deviceConfigRows.value.map((p) => p.id)
    : exportScope.value === 'filtered'
      ? filteredConfigRows.value.map((p) => p.id)
      : [],
)
/** 全量快照不完整时，filtered 只是部分结果，禁止导出冒充完整筛选清单。 */
const exportScopeBlocked = computed(() =>
  allDevices.value && allDevicesIncomplete.value === true && exportScope.value === 'filtered')

function prepareExportScope(): void {
  // 未选设备时「当前设备」不可用，默认落到当前筛选结果；
  // 一个设备都没选且没有筛选时，用户仍可显式选择「全部配置点位」。
  if ((!selectedDevice.value || allDevices.value) && exportScope.value === 'device') {
    exportScope.value = filteredConfigRows.value.length > 0 ? 'filtered' : 'all'
  }
  exportPanelVisible.value = true
}

async function confirmExport(): Promise<void> {
  const exported = await doExportPoints(exportFormat.value, {
    scope: exportScope.value,
    ids: exportScopeIds.value,
  })
  // 只有真正下载成功才关闭面板；失败/取消时保留范围与格式，便于直接重试
  if (exported) exportPanelVisible.value = false
}

/** 模板展开点位只读展示：不参与勾选（批量删除/批量修改只对配置点位生效） */
function isRowSelectable(row: PointRowView): boolean {
  return row._source !== 'template'
}

/**
 * 表头排序：从站地址升序（1 号排在最前）符合现场按地址排查的习惯；
 * 其余列默认升序。DataTable 只抛事件不自己排序，排序在分页入口完成。
 */
function onSortChange({ key, order }: { key: string; order: 'asc' | 'desc' }) {
  // 三段循环的第三段（取消排序）传空 key：复位回数据源原始顺序
  if (!key) {
    sortKey.value = null
    sortOrder.value = 'asc'
    reset()
    return
  }
  toggleSort(key, order)
}

const emptyDescription = computed(() => {
  // 失败时不能落到「暂无点位」：那会被当成设备里没有点位
  if (loadError.value) return '点位数据加载失败，请点击上方「重试」'
  if (hasFilters.value && !loading.value) return '没有符合当前筛选条件的点位'
  if (devices.value.length === 0) return '请先到设备管理中新增设备'
  // 清单合并展示配置点位与模板展开的运行时点位；两者皆空才是真正的「没有点位」
  if (allDevices.value) return '全部设备中没有可展示的点位；可改为按设备查看或先新增设备'
  return selectedDevice.value
    ? '该设备没有运行中的点位（含模板展开点位），可点「新增点位」单独添加'
    : '请选择设备，或选择「全部设备」进行跨设备检索'
})

/** 失败重试：设备列表都没拿到时先补设备，设备已就绪就只重拉点位 */
async function retryLoad() {
  if (devices.value.length === 0) await loadDevices()
  if (selectedDevice.value || allDevices.value) loadPoints()
}

// 空态的下一步动作：搜索没命中→清空搜索；没有设备→去设备管理；其余情况无动作
const emptyAction = computed<{ text: string; run: () => void } | null>(() => {
  // 加载失败时「前往设备管理」是错的下一步，失败态由上方 alert 的重试按钮承担
  if (loadError.value) return null
  if (hasFilters.value && !loading.value) return { text: '清除筛选', run: clearPointFilters }
  if (devices.value.length === 0) return { text: '前往设备管理', run: goDevices }
  return null
})

// 关键词或高级筛选变化回到第一页，避免搜索后停在空白页
watch([keyword, sourceFilter, writableFilter, slaveFilter], reset)

// 刷新/切换设备/增删改后数据源整体替换：页码复位并把勾选清空，
// 否则旧勾选会继续参与批量删除，删到已不存在的点位。
watch(points, () => {
  reset()
  tableRef.value?.clearSelection()
  // 深链带 highlight：数据就绪后翻页 + 滚动定位到目标行
  if (highlight.value) navigateToHighlightedPoint()
  // 诊断失败等深链带 action=edit：列表就绪后直接打开目标点位编辑检查器。
  if (route.query.action === 'edit') {
    const targetId = String(route.query.point || highlight.value || '')
    const target = mergedPoints.value.find((p) => p.id === targetId && p._source !== 'template')
    if (target) {
      openEdit(target)
      const query = { ...route.query }
      delete query.action
      void router.replace({ path: route.path, query })
    }
  }
})

function onDeviceChange(value: string) {
  keyword.value = ''
  const wantsAll = value === ALL_DEVICES || value === ''
  deviceParam.value = wantsAll ? 'all' : value
  if (wantsAll) {
    // 切到全部设备时立即显示加载态，避免旧设备行在新请求期间被当成跨设备结果。
    tableRef.value?.clearSelection()
  }
  void loadPoints()
}

/**
 * 行高亮：深链跳转过来时，目标点位行加 is-highlighted 类
 * （蓝左边 + 浅蓝背景，与设备列表一致）。
 */
function pointRowClass({ row }: { row: PointRowView }): string {
  return highlight.value && row.id === highlight.value ? 'is-highlighted' : ''
}

/**
 * 滚动到高亮行并闪烁提示（与设备清单共用同一实现）。
 *
 * 定时器在组件卸载时自动作废——不会往已销毁的 DOM 上写 class。
 */
const { isUnmounted } = useUnmountedGuard()
const scrollToHighlightedRow = flashHighlightRow('.points', () => isUnmounted())

/**
 * 跳转到目标点位所在页并滚动到视口中央。
 *
 * 点位是分页的，目标点可能不在当前页：先在已筛选全量里找到索引，
 * 算出页码并切过去；等 DOM 更新后再 scrollIntoView + 闪烁强调。
 */
function navigateToHighlightedPoint() {
  const hid = highlight.value
  if (!hid) return
  // 在已匹配（关键词筛选后）的全量点位里定位
  const idx = matched.value.findIndex((p) => p.id === hid)
  if (idx < 0) return
  const targetPage = Math.floor(idx / pageSize.value) + 1
  if (page.value !== targetPage) {
    page.value = targetPage
  }
  // 翻页后表格重新渲染，等下一帧再滚动
  nextTick(() => {
    scrollToHighlightedRow()
  })
}

/**
 * URL 里指定的设备优先于 composable 自动选中的第一台：
 * 从链接/刷新回来时要停在用户上次看的设备，而不是被重置。
 * devices 异步加载完成后校验 id；同时监听 device 参数本身，
 * 覆盖同页前进/后退或通知中心再次跳入另一个设备的场景。
 */
watch([devices, deviceParam], ([list, wanted]) => {
  if (!wanted) return
  if (wanted === 'all') {
    if (allDevices.value) return
    allDevices.value = true
    selectedDevice.value = ''
    void loadPoints()
    return
  }
  if (selectedDevice.value === wanted && !allDevices.value) return
  if (!list.some((d) => d.id === wanted)) return
  allDevices.value = false
  selectedDevice.value = wanted
  void loadPoints()
}, { immediate: true })

/** 统一批量表格：选中行优先；没有勾选时可对当前设备全部配置行做批量编辑。 */
const batchGridVisible = ref(false)
const batchGridMode = ref<'edit' | 'generate'>('edit')
const meterRepairVisible = ref(false)
const pointImportVisible = ref(false)

function openBatchEdit(): void {
  batchGridMode.value = 'edit'
  batchGridVisible.value = true
}

function openBatchGenerate(): void {
  batchGridMode.value = 'generate'
  batchGridVisible.value = true
}

async function onBatchSubmitted(): Promise<void> {
  await loadPoints()
}

async function onPointsImported(): Promise<void> {
  await loadPoints()
}

function goLegacyBatchImport(): void {
  pointImportVisible.value = false
  void router.push(deviceBatchImportLink())
}

/** 更多操作菜单：低频动作收进来，保持工具栏主次分明 */
function onMoreCommand(cmd: string | number | object) {
  if (cmd === 'copy') showCopy.value = true
  else if (cmd === 'generate') openBatchGenerate()
  else if (cmd === 'tools') openTools()
  else if (cmd === 'meter-repair') meterRepairVisible.value = true
  else if (cmd === 'virtual') void router.push('/points?tab=formula-points')
}

/**
 * 表格显示偏好：列显隐（按点位表记忆）+ 行密度（全站共享，见 useTablePrefs）。
 * 1366×768 的现场笔记本上，9 列点位表必然要横向滚动；允许隐藏无关列，
 * 偏好写本地存储，下次进入沿用而不是每次都重设。
 */
const toggleableColumns = [
  { key: '_deviceName', title: '所属设备' },
  { key: '_source', title: '来源' },
  { key: 'name', title: '点位名称' },
  { key: 'bus', title: '总线' },
  { key: 'protocol', title: '协议' },
  { key: 'address', title: '点位地址' },
  { key: 'slave_id', title: '从站地址' },
  { key: 'ratio', title: '变比' },
  { key: 'writable', title: '允许写入' },
]
const { hidden: preferredHiddenColumns } = useColumnPrefs('points', {
  // 1366 笔记本上 10 列点位表必然横向滚动：默认收起两列「每行都一样/只是溯源」的信息，
  // 「从站地址」「操作」等排查与操作必需的列始终可见（用户可在显示设置里勾回来）。
  narrowHidden: ['_source', 'bus'],
})
// 所属设备列只在跨设备视图有意义；单设备下即使用户曾在显示设置里勾选也强制隐藏。
const hiddenColumns = computed(() => allDevices.value
  ? preferredHiddenColumns.value
  : [...new Set([...preferredHiddenColumns.value, '_deviceName'])])

/**
 * 点位列定义：定义本身在 components/pointColumns.ts（145 行），这里只注入页面动作。
 */
const pointColumns = createPointColumns({
  canWrite: () => canWritePoint.value,
  readPoint,
  openEdit,
  removePoint,
  diagnosePoint: goDiagnosis,
  packetPoint: goPointPacket,
  historyPoint: goPointHistory,
  convertPoint: goPointConvert,
  canConfigureUplink: canConfigureUplink.value,
  openAddressTools,
  toggleWritable,
  savePointField,
})
</script>

<style scoped src="./PointList.css"></style>
