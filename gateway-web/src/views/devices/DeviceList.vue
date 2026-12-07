<template>
  <div class="devices">
    <el-card shadow="never" class="section-card">
      <template #header>
        <!-- 页面标题由 HubShell 按页签渲染（设备清单），这里只保留数量徽标与操作区，
             避免同一屏出现「设备管理 / 设备清单 / 设备管理」三层名字 -->
        <div class="list-toolbar">
          <el-tag type="info" effect="plain" round size="small" class="count-badge">
            {{ hasFilters ? `${total} / ${deviceRows.length} 台` : `${deviceRows.length} 台` }}
          </el-tag>
          <div class="list-actions">
            <FilterToolbar
              v-model="filterValues"
              :fields="deviceFilterFields"
              class="device-filters"
              @clear="clearDeviceFilters"
            >
              <template #append>
                <el-button size="small" @click="loadDevices"><el-icon><Refresh /></el-icon> 刷新</el-button>
                <el-button size="small" @click="showGroups = true"><el-icon><CollectionTag /></el-icon> 分组管理</el-button>
                <el-button type="warning" size="small" @click="showDiscover = true"><el-icon><Search /></el-icon> 扫描发现</el-button>
                <el-button size="small" :loading="checking" @click="batchCheck"><el-icon><Connection /></el-icon> 连通检测</el-button>
                <TablePrefsMenu table-id="devices" :columns="toggleableColumns" />
              </template>
            </FilterToolbar>
            <PageHeaderActions>
              <el-button v-if="canWriteDevice" size="small" @click="goQuickSetup"><el-icon><MagicStick /></el-icon> 连贯接入</el-button>
              <el-button v-if="canWriteDevice" type="primary" size="small" @click="openAddDevice"><el-icon><Plus /></el-icon> 新增设备</el-button>
            </PageHeaderActions>
          </div>
        </div>
      </template>

      <div class="device-table">
        <!-- 加载失败显式提示：静默空表会让人以为设备被删了 -->
        <el-alert
          v-if="loadError"
          type="error"
          :closable="false"
          show-icon
          class="load-error"
          :title="`设备列表加载失败：${loadError}`"
        >
          <el-button size="small" type="danger" plain @click="loadDevices">重试</el-button>
        </el-alert>
        <!-- 分页与空态已下沉到 DataTable，页面只提供数据与动作 -->
        <DataTable
          :data="pagedRows"
          :columns="deviceColumns"
          :hidden-columns="hiddenColumns"
          row-key="id"
          stripe
          :row-class-name="deviceRowClass"
          :loading="loading"
          :sort-key="sortKey"
          :sort-order="sortOrder"
          :empty-text="emptyDescription"
          :empty-action-text="hasFilters ? '清除筛选' : '立即新增'"
          v-model:page="page"
          v-model:page-size="pageSize"
          :total="total"
          :page-sizes="pageSizes"
          @sort-change="onSortChange"
          @empty-action="hasFilters ? clearDeviceFilters() : openAddDevice()"
        />
      </div>
    </el-card>

    <DeviceDiscoverDialog v-model="showDiscover" :protocol-options="protocolOptions" :devices="devices" @add="openDiscoverAdd" />

    <!-- 分组管理：原独立页签并入清单工具栏，能力仍由 DeviceGroups 完整承载。
         ?tool=device-groups 由 HubShell 从旧 ?tab=device-groups 迁移而来。 -->
    <el-drawer
      v-model="showGroups"
      title="设备分组"
      :size="DRAWER_SIZE_LG"
      class="device-groups-drawer"
      destroy-on-close
    >
      <DeviceGroups v-if="showGroups" />
    </el-drawer>

    <!-- 设备表单：宽屏进右侧检查器与列表同屏对照，窄屏/非 Hub 用弹窗；
         标题、footer 与未保存守卫只写一份（见 EditSurface） -->
    <EditSurface
      v-model="showCreate"
      :title="editing ? '编辑设备' : '新增设备'"
      :subtitle="editing ? '修改后保存即下发；测试连接不落盘' : '设备 ID 将按名称自动派生'"
      :guard="formGuard"
      :on-open="onDialogOpen"
    >
      <DeviceForm />
      <template #footer>
        <DeviceFormActions
          :saving="saving"
          :testing-conn="testingConn"
          @cancel="formGuard.close()"
          @test="testDeviceConn"
          @save="onDeviceSaved"
        />
      </template>
    </EditSurface>

    <!-- 宽屏：设备保存后不关检查器，直接续接该设备的点位配置，
         让「总线 → 设备 → 点位」在同一个第三栏里一次配完。 -->
    <DevicePointsFollowup
      v-if="inspectorMode !== 'dialog' && followupDevice"
      ref="followupRef"
      :device-id="followupDevice.id"
      :device-name="followupDevice.name"
      @close="followupDevice = null"
    />

    <!-- A7：资产台账从设备行打开。宽屏进第三栏与设备清单同屏对照，窄屏/非 Hub 用弹窗；
         标题与关闭只写一份（见 EditSurface），不再各维护一套壳。 -->
    <EditSurface
      v-model="assetShow"
      :title="`资产信息 · ${assetDeviceId}`"
      subtitle="资产编号、厂家、位置与校准记录；保存后即时生效"
      width="560px"
      :close-on-click-modal="false"
    >
      <DeviceAssetPanel
        v-if="assetShow"
        :device-id="assetDeviceId"
        :can-write="canWriteDevice"
        @close="assetShow = false"
        @saved="assetShow = false"
      />
    </EditSurface>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, provide, ref, watch, onMounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { CollectionTag } from '@element-plus/icons-vue'
import { useDevices } from '@/composables/devices/useDevices'
import { useTablePager } from '@/composables/core/useTablePager'
import { useQueryState } from '@/composables/core/useQueryState'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'
import AsyncTabLoading from '@/components/AsyncTabLoading.vue'
import FilterToolbar, { type FilterField } from '@/components/FilterToolbar.vue'
import PageHeaderActions from '@/components/PageHeaderActions'
import { pointsSessionLink, diagnosisLink, packetCaptureLink } from '@/utils/ui/sessionLink'
import { onboardingLink, readActionQuery, ACTIONS } from '@/router/links'
import { showNextStepNotification } from '@/utils/ui/nextStepNotification'
import { useColumnPrefs } from '@/composables/core/useTablePrefs'
import { usePermission } from '@/composables/auth/usePermission'
import TablePrefsMenu from '@/components/TablePrefsMenu.vue'
import type { BusOption } from '@/components/industrial/BusSelect.vue'
import { useInspectorMode } from '@/composables/core/useInspector'
import EditSurface from '@/components/EditSurface.vue'
import DeviceAssetPanel from './dialogs/DeviceAssetPanel.vue'
import DeviceDiscoverDialog from './dialogs/DeviceDiscoverDialog.vue'
import DeviceForm from './dialogs/DeviceForm.vue'
import DeviceFormActions from './dialogs/DeviceFormActions.vue'
import DevicePointsFollowup from './dialogs/DevicePointsFollowup.vue'
import { deviceFormContextKey } from './deviceFormContext'
import {
  usePointBackoff,
  lastGoodByDevice,
  resolveBackoffDeviceId,
  type PointBackoffView,
} from '@/composables/data/usePointBackoff'
import { getPackets } from '@/api/protocolTools/packetCapture'
import type { Packet } from '@/api/protocolTools/types'
import {
  aggregateBackoffByDevice,
  aggregateLastFrameByDevice,
  mergeDeviceEvidence,
  type DeviceEvidence,
} from '@/utils/device/deviceEvidence'
import {
  createDeviceColumns,
  type BackoffQuality,
  type DeviceOnlineState,
  type DeviceRow,
} from './deviceListColumns'

const {
  devices, loading, loadError, saving, testingConn, showCreate, showDiscover, editing, checking,
  form, formRef, rules, formGuard,
  templates, templatesLoading, templateLoadError,
  buses, busesLoading, busLoadError, applyTemplateProtocol,
  commsStats, commsQualityType, commsQualityText,
  protocolLabel, protocolOptions, protocolAddressPlaceholder,
  rowClass,
  loadDevices, loadBuses, loadTemplates, batchCheck, addDevice, addDeviceWithTemplate, editDevice, onDialogOpen,
  testDeviceConn, saveDevice, removeDevice, onDiscoverAdd,
  saveDeviceField,
} = useDevices()

// 模板里的 ref="formRef" 是按名字绑定 setup 变量的，vue-tsc 的 noUnusedLocals 看不到这层引用
void formRef

/** 总线选项：label 用 port_name（写进 form.bus 的就是它），协议名放右侧 meta */
const busSelectOptions = computed<BusOption[]>(() =>
  buses.value.map((b) => ({
    label: b.port_name,
    value: b.port_name,
    meta: protocolLabel[b.protocol] || b.protocol,
  })),
)

/** 设备表单在弹窗（窄屏）与检查器（宽屏）间共用同一份模型与选项 */
provide(deviceFormContextKey, {
  form, formRef, rules, templates, templatesLoading, templateLoadError,
  reloadTemplates: loadTemplates,
  busSelectOptions, busesLoading, busLoadError, reloadBuses: loadBuses,
  protocolLabel, protocolAddressPlaceholder, applyTemplateProtocol,
})

/** inline / drawer 使用右侧检查器；非 Hub 与 <960 一律使用普通弹窗 */
const inspectorMode = useInspectorMode()

// 按钮级权限：写操作（新增/编辑/删除）仅 device.write 可见
const { can } = usePermission()
const canWriteDevice = computed(() => can('device.write'))

/**
 * 保存成功后的唯一主行动：继续为这台设备配置点位，避免回到清单后不知道下一步。
 *
 * 宽屏：检查器不关闭，直接切到该设备的点位表单（见 DevicePointsFollowup）。
 * 窄屏（检查器不可用）：保持原有的「通知 + 跳转」。
 */
const followupDevice = ref<{ id: string; name: string } | null>(null)
const followupRef = ref<{ confirmClose: () => Promise<boolean> } | null>(null)

async function onDeviceSaved(): Promise<void> {
  // saveDevice 成功后 resetForm 会清空表单：设备名必须先取，用于续接检查器标题
  const draftName = form.name
  const saved = await saveDevice()
  if (!saved) return
  if (inspectorMode.value !== 'dialog') {
    followupDevice.value = { id: saved.id, name: draftName || saved.id }
    return
  }
  showNextStepNotification({
    title: saved.created ? '设备已创建' : '设备已保存',
    message: '设备配置已生效，下一步可继续配置采集点位。',
    actions: [{
      label: '继续配置点位',
      onClick: () => {
        void router.push(pointsSessionLink({ device: saved.id, bus: saved.bus }))
      },
    }],
  })
}

/**
 * 点位续接表单开着时再开设备表单，两个检查器会抢同一个第三栏；
 * 有未保存的点位修改时先确认，避免被静默顶掉。
 */
async function afterFollowup(run: () => void): Promise<void> {
  if (followupDevice.value && followupRef.value) {
    if (!(await followupRef.value.confirmClose())) return
    followupDevice.value = null
  }
  run()
}
function openAddDevice(): void {
  void afterFollowup(addDevice)
}
/**
 * 连贯接入入口：总线 → 设备 → 点位 一屏配完。
 *
 * 接入工作台在「配置管理 › 快速接入」，但入口藏在另一个 Hub 里，
 * 新人从设备清单出发找不到「一次配完」的路。这里只把入口前置，不新增能力：
 * 目标页对 device.write 开放（见 canAccessConfigTab）。
 */
function goQuickSetup(): void {
  void router.push(onboardingLink())
}
function openEditDevice(row: DeviceRow): void {
  void afterFollowup(() => editDevice(row))
}
function openDiscoverAdd(row: Record<string, unknown>, bus: string, protocol: string): void {
  void afterFollowup(() => onDiscoverAdd(row, bus, protocol))
}

// ===== 资产信息（A7：由「资产台账」页签并入设备行）=====
// 表单本体在 DeviceAssetPanel.vue（壳由 EditSurface 统一提供）；本页只保留「哪个设备的资产」这一个状态。
const assetShow = ref(false)
const assetDeviceId = ref('')

/** 打开某设备的资产表单：已登记则回填，未登记（接口返回空/失败）按新增处理。
 *  资产面板同样占用第三栏，与点位续接表单互斥：先按同一口径确认未保存修改。 */
function openAsset(row: DeviceRow) {
  void afterFollowup(() => {
    assetDeviceId.value = row.id
    assetShow.value = true
  })
}

// 表格统一走 DataTable（A4）：行数据带扩展字段，故按 DeviceRow 视图使用
// 注入 last_good_ts 供「最后成功采集」列展示与排序；无数据时为 undefined（排序沉底）
const deviceRows = computed<DeviceRow[]>(() =>
  devices.value.map((d) => ({
    ...(d as DeviceRow),
    last_good_ts: lastGoodByDeviceMap.value[d.id] || undefined,
  })),
)
const deviceRowClass = (row: DeviceRow) => rowClass({ row })

// ===== 最后成功采集时间（区分「设备坏了」与「值一直不变」）=====
// 数据来自 /api/devices/backoff 的 PointBackoff.last_good_ts（毫秒，0=从未成功）。
// 聚合口径（含空 device_id 的前缀反解）统一在 usePointBackoff，避免本页另写一套。
const { points: backoffList, load: loadBackoff } = usePointBackoff()
onMounted(loadBackoff)
// 设备列表刷新时同步刷新退避数据（新增/删除设备后 last_good_ts 映射会变）
watch(devices, loadBackoff)

const lastGoodByDeviceMap = computed<Record<string, number>>(() =>
  lastGoodByDevice(
    backoffList.value,
    devices.value.map((d) => d.id),
  ),
)

// ===== 设备维度证据（诊断闭环，P2 #5）=====
// 目标：让「某设备为什么离线」在一屏可答——除了结论（最后成功时间 / 通信质量），
// 还要给出支撑判断的原始证据：最近一帧报文的 hex 与失败原因。
// 数据源都是后端已有接口：/api/devices/backoff（统计）+ 抓包缓冲（原始帧）。
const packets = ref<Packet[]>([])
async function loadPackets() {
  try {
    packets.value = await getPackets(200)
  } catch { /* 抓包接口不可用：证据列显示「—」，不影响主流程 */ }
}
onMounted(loadPackets)

// S7: 承接「设备模板」页「用此模板新建设备」的跳转（/devices?action=create&template=xxx）。
// 打开新增弹窗并把模板预选好，让按钮真正把用户带到下一步，而不是只弹一条提示。
const route = useRoute()
const router = useRouter()
onMounted(() => {
  const action = readActionQuery(route.query)
  if (action === ACTIONS.create) {
    // 模板预填交给 addDeviceWithTemplate：弹窗 open 事件会 resetForm，
    // 在这里直接赋 form.template 会被随后的 reset 清掉（实测弹窗里仍是空）。
    const tpl = typeof route.query.template === 'string' ? route.query.template : ''
    if (tpl) addDeviceWithTemplate(tpl)
    else addDevice()
    return
  }
  if (action === ACTIONS.edit) openDeviceFromDeepLink()
})

/**
 * 承接「点位表单 → 去修改总线」深链（/devices?action=edit&device=<id>）。
 *
 * 点位侧的总线是只读继承字段，唯一改法是改设备；这里直接打开该设备的编辑表单，
 * 把「记住设备名 → 切到设备页 → 搜索 → 打开编辑」压成一次跳转。
 * 行数据要等列表加载完才有，所以 watch 到命中为止（列表已就绪时 immediate 立即命中）。
 */
function openDeviceFromDeepLink(): void {
  if (!canWriteDevice.value) return
  const targetId = typeof route.query.device === 'string' ? route.query.device.trim() : ''
  if (!targetId) return
  // immediate 命中时回调在 watch() 返回前同步执行，此时 stop 还没赋值：
  // 用 opened 标志保证只开一次，stop 置空后可选调用。
  let opened = false
  let stop: (() => void) | null = null
  stop = watch(deviceRows, (rows) => {
    if (opened) return
    const row = rows.find((d) => d.id === targetId)
    if (!row) return
    opened = true
    openEditDevice(row)
    stop?.()
  }, { immediate: true })
}

// 设备列表刷新时同步刷新抓包缓冲：新增/删除设备后归属关系会变
watch(devices, loadPackets)

/** 设备 → 证据（最后成功时间 + 连续失败数 + 最近原始帧 hex） */
const evidenceByDevice = computed<Record<string, DeviceEvidence>>(() =>
  mergeDeviceEvidence(
    aggregateBackoffByDevice(backoffList.value),
    aggregateLastFrameByDevice(packets.value),
  ),
)

/**
 * 通信质量兜底（后端真实采集质量）：commsStats 是前端本会话的 UI 读写聚合，
 * 刷新即空 → 设备列表会永远显示「暂无数据」。改用 /api/devices/backoff 的
 * 点位质量按设备聚合：全 good → 优；含 bad（连续失败≥3）→ 差；否则 → 波动。
 */
function backoffDeviceId(b: PointBackoffView): string {
  // 归属反解统一走 usePointBackoff，避免与本页 lastGoodByDevice 两套规则
  return resolveBackoffDeviceId(b, devices.value.map((d) => d.id))
}
const backoffQuality = computed<Record<string, BackoffQuality>>(() => {
  const byDev: Record<string, PointBackoffView[]> = {}
  for (const b of backoffList.value) {
    const devId = backoffDeviceId(b)
    if (!devId) continue
    ;(byDev[devId] ??= []).push(b)
  }
  const map: Record<string, BackoffQuality> = {}
  for (const [devId, list] of Object.entries(byDev)) {
    const bad = list.some((b) => b.quality === 'bad')
    const warn = list.some((b) => b.quality === 'uncertain' || b.quality === 'old')
    const baseMs = list[0]?.base_interval_ms ?? 0
    map[devId] = {
      level: bad ? 'bad' : warn ? 'warn' : 'good',
      text: bad ? '差' : warn ? '波动' : '优',
      intervalLabel: baseMs > 0 ? `${(baseMs / 1000).toFixed(baseMs % 1000 ? 1 : 0)}s/次` : '',
    }
  }
  return map
})

/**
 * 设备在线态：由后端真实采集数据推导，而非设备配置里的开关字段。
 * 曾经的实现读 `row.enabled`，但 /api/devices 根本不返回该字段 → 恒为「在线」，
 * 与健康评分 critical、点位质量 stale 直接矛盾。判定口径：
 *   - 点位质量「差」（连续失败≥3）或证据里连续失败≥3 → 离线
 *   - 有成功采集时间 → 在线
 *   - 有退避/抓包记录但从未成功 → 离线
 *   - 完全没有记录（如设备无点位）→ 未知
 */
const onlineStateByDevice = computed<Record<string, DeviceOnlineState>>(() => {
  const map: Record<string, DeviceOnlineState> = {}
  for (const d of devices.value) {
    const bq = backoffQuality.value[d.id]
    const ev = evidenceByDevice.value[d.id]
    if (bq?.level === 'bad' || (ev?.consecutiveFailures ?? 0) >= 3) map[d.id] = 'offline'
    else if (ev?.lastGoodTs) map[d.id] = 'online'
    else if (bq || ev) map[d.id] = 'offline'
    else map[d.id] = 'unknown'
  }
  return map
})

/**
 * 设备列表的搜索 + 分页。
 * 现场常按分组（如「机房A」）或模板名找设备，逐行扫表效率太低。
 */
const keyword = useQueryState('kw')
const statusFilter = useQueryState('status')
// 筛选键带 f 前缀：裸 bus 是对象会话的调试目标，页面筛选不能占用（见 frontend-url-params.md）
const busFilter = useQueryState('fbus')
const templateFilter = useQueryState('template')

const deviceFilterFields = computed<FilterField[]>(() => [
  { key: 'kw', type: 'input', placeholder: '搜索 ID / 名称 / 模板 / 分组', ariaLabel: '搜索设备', width: 240 },
  {
    key: 'status', type: 'select', placeholder: '采集状态', width: 130,
    options: [
      { label: '在线', value: 'online' },
      { label: '离线', value: 'offline' },
      { label: '未知', value: 'unknown' },
    ],
  },
  {
    key: 'bus', type: 'select', placeholder: '所属总线', width: 150,
    options: [...new Set(devices.value.map((d) => d.bus).filter(Boolean))].sort().map((bus) => ({ label: bus, value: bus })),
  },
  {
    key: 'template', type: 'select', placeholder: '设备模板', width: 160, advanced: true,
    options: [...new Set(devices.value.map((d) => d.template).filter(Boolean))].sort().map((tpl) => ({ label: tpl, value: tpl })),
  },
])

const filterValues = computed({
  get: () => ({
    kw: keyword.value,
    status: statusFilter.value,
    bus: busFilter.value,
    template: templateFilter.value,
  }),
  set: (value) => {
    keyword.value = String(value.kw ?? '')
    statusFilter.value = String(value.status ?? '')
    busFilter.value = String(value.bus ?? '')
    templateFilter.value = String(value.template ?? '')
  },
})
const hasFilters = computed(() => Object.values(filterValues.value).some(Boolean))
function clearDeviceFilters(): void {
  filterValues.value = { kw: '', status: '', bus: '', template: '' }
}

// 分组抽屉与 ?tool=device-groups 双向同步；旧 ?tab=device-groups 由 HubShell 迁入该状态。
const DeviceGroups = defineAsyncComponent({ loader: () => import('./DeviceGroups.vue'), loadingComponent: AsyncTabLoading, delay: 200 })
const GROUPS_TOOL = 'device-groups'
const toolParam = useQueryState('tool')
const showGroups = ref(toolParam.value === GROUPS_TOOL)
watch(toolParam, (tool) => { showGroups.value = tool === GROUPS_TOOL })
watch(showGroups, (open) => {
  if (open) {
    if (toolParam.value !== GROUPS_TOOL) toolParam.value = GROUPS_TOOL
  } else if (toolParam.value === GROUPS_TOOL) {
    toolParam.value = ''
  }
})

const kw = computed(() => keyword.value.trim().toLowerCase())
const { page, pageSize, pageSizes, total, paged: pagedRows, reset, sortKey, sortOrder, toggleSort } = useTablePager(deviceRows, (row) => {
  if (statusFilter.value && onlineStateByDevice.value[row.id] !== statusFilter.value) return false
  if (busFilter.value && row.bus !== busFilter.value) return false
  if (templateFilter.value && row.template !== templateFilter.value) return false
  if (!kw.value) return true
  return [row.id, row.name, row.template, row.bus, row.address, row.group, (row.tags ?? []).join(' ')]
    .some((v) => String(v ?? '').toLowerCase().includes(kw.value))
}, { syncUrl: true })

// 任一筛选变化回到第一页；分页器自身的页码/排序仍由 useTablePager 管理。
watch([keyword, statusFilter, busFilter, templateFilter], reset)

/** 表头排序：排序在分页入口完成，DataTable 只抛事件（它只拿到当页数据） */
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

const emptyDescription = computed(() =>
  loadError.value
    ? '设备列表加载失败，请点击上方「重试」'
    : hasFilters.value ? '没有符合当前筛选条件的设备' : '暂无设备',
)

// 刷新后回到第一页：避免刷新完停在空页，让人误以为设备全丢了
watch(devices, reset)

/** 可隐藏的列：设备表 9 列，窄屏下模板/分组/标签通常用不上 */
const toggleableColumns = [
  { key: 'id', title: '设备 ID' },
  { key: 'name', title: '设备名称' },
  { key: 'last_good_ts', title: '最后成功采集' },
  { key: 'evidence', title: '诊断证据' },
  { key: 'template', title: '模板' },
  { key: 'bus', title: '总线' },
  { key: 'protocol', title: '协议' },
  { key: 'address', title: '设备地址' },
  { key: 'group', title: '分组' },
  { key: 'tags', title: '标签' },
]
const { hidden: hiddenColumns } = useColumnPrefs('devices', {
  // 窄屏（<1440px 笔记本）放下全部列需横向滚动，「设备地址」被挤出可视区（1366 下需横滚 150px）。
  // 因此窄屏默认收起六列：诊断证据 / 分组 / 标签 / 协议 / 模板 / 总线——
  // 诊断证据、分组、标签属低频维护信息；协议与模板可从设备详情、点位页查看；
  // 单总线直连调试时总线名无区分度。
  // 保留「状态 / 通信质量 / 最后成功采集 / 设备 ID / 设备名称 / 设备地址 / 操作」这组现场诊断必需列，
  // 使地址列无需横向滚动即可见。用户手动调整过的列偏好优先，不会被反复隐藏。
  narrowHidden: ['evidence', 'group', 'tags', 'protocol', 'template', 'bus'],
})

// 列定义用 getter 传入响应式来源：cell 渲染时才读取，
// 直接传 .value 快照会让列在数据刷新后仍显示旧值。
const deviceColumns = createDeviceColumns({
  get commsStats() { return commsStats.value },
  commsQualityType: (id) => commsQualityType(id),
  commsQualityText: (id) => commsQualityText(id),
  get backoffQuality() { return backoffQuality.value },
  get evidenceByDevice() { return evidenceByDevice.value },
  get onlineStateByDevice() { return onlineStateByDevice.value },
  saveDeviceField: (row, patch) => saveDeviceField(row, patch),
  openAsset,
  editDevice: (row) => openEditDevice(row),
  removeDevice: (row) => removeDevice(row),
  // 带上总线：与点位读写/诊断共用同一套对象会话（?bus=&device=）
  gotoPoints: (row) => router.push(pointsSessionLink({
    device: row.id,
    bus: row.bus,
  })),
  diagnoseDevice: (row) => router.push(diagnosisLink({ device: row.id, bus: row.bus })),
  packetDevice: (row) => router.push(packetCaptureLink({ device: row.id, bus: row.bus })),
  get canWriteDevice() { return canWriteDevice.value },
})
</script>

<style scoped src="./DeviceList.css"></style>
