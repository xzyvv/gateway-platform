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
              <!-- #7：设备不在列表里时不必跳去设备页：打开接入工作台就地建好并直接为它配置点位 -->
              <el-tooltip content="打开接入工作台：新建设备后直接为它配置点位" placement="bottom">
                <span>
                  <el-button v-if="canWriteDevice" size="small" @click="goOnboarding">
                    <el-icon><Plus /></el-icon> 新建设备
                  </el-button>
                </span>
              </el-tooltip>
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
                <!-- 导出面板：范围/格式选择抽到 PointExportPanel，导出动作仍在本页 -->
                <PointExportPanel
                  v-model:visible="exportPanelVisible"
                  :exporting="exportingPoints"
                  :has-device="!!selectedDevice && !allDevices"
                  :device-ids="deviceConfigIds"
                  :filtered-ids="filteredConfigIds"
                  :snapshot-incomplete="allDevices && allDevicesIncomplete === true"
                  @confirm="confirmExport"
                />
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

    <!-- 单点新增/编辑：宽屏进右侧检查器，窄屏/非 Hub 用弹窗；表单模型与回调由本页 provide，
         壳层（标题/footer/守卫/关闭重置）只写一份（见 EditSurface） -->
    <EditSurface
      v-model="showForm"
      :title="formMode === 'create' ? '新增点位' : '编辑点位'"
      :subtitle="`继承设备「${formDeviceName}」的总线与协议`"
      width="620px"
      :guard="formGuard"
      :on-close="resetForm"
    >
      <PointsFormBody />
      <template #footer>
        <el-button @click="formGuard.close()">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="onPointSaved">
          {{ formMode === 'create' ? '创建' : '保存' }}
        </el-button>
      </template>
    </EditSurface>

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

    <!-- 点位表单里的「修改设备总线」：本页抽屉改设备，保存后重刷表单继承字段 -->
    <DeviceEditDrawer
      v-if="deviceBusDrawerVisible"
      v-model="deviceBusDrawerVisible"
      :device-id="deviceBusEditId"
      @saved="refreshDeviceInheritance"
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
import { ArrowDown, CopyDocument, MagicStick, Refresh, Upload, Plus, Tools } from '@element-plus/icons-vue'
import { usePoints, pointsScopeOf } from '@/composables/devices/usePoints'
import { useTablePager } from '@/composables/core/useTablePager'
import { useQueryState } from '@/composables/core/useQueryState'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'
import { useColumnPrefs } from '@/composables/core/useTablePrefs'
import { usePermission } from '@/composables/auth/usePermission'
import { useAuthStore } from '@/stores/auth'
import { canAccessAdminOnly } from '@/router/access/tabPermissions'
import TablePrefsMenu from '@/components/TablePrefsMenu.vue'
import FilterToolbar from '@/components/FilterToolbar.vue'
import EditSurface from '@/components/EditSurface.vue'
import PageHeaderActions from '@/components/PageHeaderActions'
import { usePointFilters } from '@/composables/points/usePointFilters'
import { usePointExport } from '@/composables/points/usePointExport'
import { usePointBatchActions } from '@/composables/points/usePointBatchActions'
// 必须显式 import：这些文件在 src/views/points/dialogs/ 下，而 unplugin-vue-components
// 默认只扫 src/components/，扫不到就只在控制台留一条 Failed to resolve component，
// 按钮点得动但弹窗永远不出现（静默失效）。
import PointsCopyDialog from './dialogs/PointsCopyDialog.vue'
import PointsFormBody from './dialogs/PointsFormBody.vue'
import DeviceEditDrawer from '@/views/devices/dialogs/DeviceEditDrawer.vue'
import PointExportPanel from './components/PointExportPanel.vue'
import PointTools from './PointTools.vue'
import PointBatchEditDrawer from './batchEdit/PointBatchEditDrawer.vue'
import MeterAddressRepairDrawer from './meterRepair/MeterAddressRepairDrawer.vue'
import type { PointConfig } from '@/api/types'
import PointImportBranch from '@/views/devices/batchImport/PointImportBranch.vue'
import { pointFormContextKey } from './pointFormContext'
import { createPointColumns } from './components/pointColumns'
import type { PointRowView } from '@/composables/devices/usePoints'
import { flashHighlightRow } from '@/utils/ui/tableHighlight'
import { diagnosisLink, historyLink, onboardingLink, packetCaptureLink, protocolConvertLink, readActionQuery, ACTIONS } from '@/router/links'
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
  currentBusVariant, formDeviceName, formDeviceId,
  showCopy,
  exportingPoints, doExportPoints,
  protocolLabel,
  onSelectionChange, loadPoints, loadDevices,
  readPoint, removePoint, batchDelete,
  openCreate, openEdit, resetForm, submitPoint, inheritFromDevice, toggleWritable, savePointField,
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
const canWriteDevice = computed(() => can('device.write'))
const canConfigureUplink = computed(() => canAccessAdminOnly({
  roleId: auth.roleId,
  credential: auth.credential,
  scopes: auth.scopes,
}))

// 未保存更改守卫：新增/编辑点位弹窗。弹窗级拦 X/ESC/取消；scope 桥接路由级注册表，
// 弹窗开着跳路由 / 切 Hub tab 仍被 router.beforeEach / HubShell 拦截。
const formGuard = useDialogDirtyGuard(showForm, () => pointForm, { scope: route.path })

// ===== #7：就地建设备 =====
// 设备表单与提交都在接入工作台里（复用设备清单那一份），本页只负责跳转：
// 工作台建好设备后同屏直接进点位段，不必再回本页重选一次设备。
function goOnboarding(): void {
  void router.push(onboardingLink())
}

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

/**
 * 点位表单里的「修改设备总线」：本页抽屉改设备（同一份 DeviceForm），不跳设备清单。
 *
 * 抽屉里的保存只动设备；点位表单的继承字段由 refreshDeviceInheritance 重刷，
 * 已保存过的点位仍需重新保存一次才会跟随新总线（后端按点位自身存的 bus 采集）。
 */
const deviceBusDrawerVisible = ref(false)
const deviceBusEditId = ref('')

function openDeviceBusDrawer(): void {
  const id = formDeviceId.value
  if (!id) return
  deviceBusEditId.value = id
  deviceBusDrawerVisible.value = true
}

/** 设备总线 / 协议改完：按最新设备重刷当前表单的继承字段（不动用户已填内容） */
async function refreshDeviceInheritance(): Promise<void> {
  await loadDevices()
  inheritFromDevice()
}

// 单点表单（PointsFormBody.vue）的上下文：表单模型是 reactive 对象，
// 表单模板里的 v-model 会直接改它的字段——走 props 下发会被 vue/no-mutating-props
// 拦下，注入同一个对象则与拆分前行为完全一致（详见 pointFormContext.ts）。
provide(pointFormContextKey, {
  pointForm, pointRules, pointFormRef, formMode, submitting, showForm,
  currentDeviceName, currentBusVariant, formDeviceName, formDeviceId, northInterval, protocolLabel, formGuard,
  submitPoint: onPointSaved,
  resetForm,
  // 总线与协议属于设备：点位表单里的「修改设备总线」在本页开抽屉改设备，不跳设备清单
  requestDeviceBusEdit: openDeviceBusDrawer,
  refreshDeviceInheritance,
})

/**
 * 点位列表的搜索 + 分页。
 * 点位是单设备可上千行的数据，只靠滚动很难定位；分页后配合 DataTable 的
 * preserve-selection，可以「本页全选 → 翻页继续选 → 一次性批量删除」。
 */
const {
  keyword, sourceFilter, writableFilter, slaveFilter,
  pointFilterFields, filterValues, hasFilters, clearPointFilters, matches,
} = usePointFilters(mergedPoints)
// 设备选择写进 URL：切到别的页面再回来、或刷新后仍停在原来的设备上。
// 键名带 f 前缀：裸 device 是对象会话的调试目标，页面筛选不能占用（见 frontend-url-params.md）
const deviceParam = useQueryState('fdevice')
const ALL_DEVICES = '__all__'
/**
 * 下拉值与 selectedDevice 分开：空字符串在 el-select 中会被当成 placeholder，
 * 因此“全部设备”使用显式哨兵；URL 则用简短的 fdevice=all。
 */
const deviceView = computed<string>({
  get: () => allDevices.value ? ALL_DEVICES : selectedDevice.value,
  set: (value) => {
    const wantsAll = value === ALL_DEVICES || value === ''
    allDevices.value = wantsAll
    selectedDevice.value = wantsAll ? '' : value
  },
})

// 深链带过来的目标点位 ID（?highlight=）：高亮 + 翻页定位 + 滚动到视口中央
const highlight = useQueryState('highlight')
const tableRef = ref<{
  clearSelection: () => void
  setSelectedRows: (rows: PointRowView[]) => void
} | null>(null)

const {
  page, pageSize, pageSizes, total, pageCount, matched, paged: pagedPoints, reset,
  sortKey, sortOrder, toggleSort,
} = useTablePager(
  mergedPoints,
  matches,
  // 页码/每页行数/排序进 URL：现场出问题时可直接把这一屏的链接发过来
  { syncUrl: true },
)

/** 导出范围面板：默认跟随当前设备，避免误导出全网关配置 */
const { exportPanelVisible, deviceConfigIds, filteredConfigIds, confirmExport } = usePointExport({
  mergedPoints,
  matched,
  selectedDevice,
  allDevices,
  doExportPoints,
})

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

// 刷新/切换设备/增删改后数据源整体替换：页码复位。
// 勾选按「数据范围是否变化」处理：
//   换范围（切设备 / 切全部设备）→ 清空，旧 id 在新范围里没有意义；
//   同范围刷新（保存单个点位后自动重拉）→ 保留跨页勾选，但把行对象换成新快照，
//   否则批量操作会作用在过期数据上（DataTable 的选中表存的是行对象）。
const dataScope = computed(() => pointsScopeOf(selectedDevice.value, allDevices.value))
let seenScope = dataScope.value

watch(points, () => {
  reset()
  if (dataScope.value !== seenScope) {
    seenScope = dataScope.value
    tableRef.value?.clearSelection()
  } else if (selection.value.length) {
    const fresh = new Map(mergedPoints.value.map((p) => [p.id, p]))
    tableRef.value?.setSelectedRows(
      selection.value.map((row) => fresh.get(row.id)).filter((row): row is PointRowView => !!row),
    )
  }
  // 深链带 highlight：数据就绪后翻页 + 滚动定位到目标行
  if (highlight.value) navigateToHighlightedPoint()
  // 诊断失败等深链带 action=edit：列表就绪后直接打开目标点位编辑检查器。
  if (readActionQuery(route.query) === ACTIONS.edit) {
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
const {
  batchGridVisible, batchGridMode, meterRepairVisible, pointImportVisible,
  openBatchEdit, openBatchGenerate, onBatchSubmitted, onPointsImported, goLegacyBatchImport,
} = usePointBatchActions({ loadPoints })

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
