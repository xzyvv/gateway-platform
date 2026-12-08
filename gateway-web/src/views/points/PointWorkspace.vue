<template>
  <EditSurface
    v-model="showForm"
    :inline="shell === 'inline'"
    :title="surfaceTitle"
    :subtitle="surfaceSubtitle"
    width="620px"
    :guard="formGuard"
    :on-close="resetForm"
    :force-dialog="forceDialog"
  >
    <div class="point-workspace">
      <!-- 上下文没准备好时不能渲染表单：没有 el-form 实例时提交校验会被静默跳过 -->
      <el-alert
        v-if="loadError || contextError"
        type="error"
        :closable="false"
        show-icon
        :title="`无法准备点位表单：${loadError || contextError}`"
      >
        <el-button size="small" type="danger" plain @click="reload">重试</el-button>
      </el-alert>
      <el-skeleton v-else-if="!ready" :rows="6" />
      <template v-else>
        <!-- 已有点位：与「接入工作台」同一张表，行内动作直接走本工作区的数据层 -->
        <template v-if="showList">
          <div v-if="loading" class="loading-line">正在加载该设备的点位…</div>
          <DataTable
            v-else-if="points.length"
            :data="points"
            :columns="pointColumns"
            row-key="id"
            stripe
            empty-text="暂无点位"
          />
          <el-alert
            v-else
            type="info"
            :closable="false"
            show-icon
            class="workspace-tip"
            title="该设备还没有配置点位"
            description="下方表单可逐个补录；也可用「批量」一次录入多个（粘贴 / 序列 / CSV / 克隆 / 查找替换 / 偏移 / 表计修复）。"
          />
        </template>

        <el-alert
          v-if="!canWrite"
          type="warning"
          :closable="false"
          show-icon
          class="workspace-tip"
          title="当前凭证没有点位写权限，只能查看已有点位"
          description="如需补录点位，请联系管理员授予 points:write。"
        />

        <template v-else>
          <!-- 能力入口：编辑某一行时收起，避免误以为在批量建点 -->
          <div v-if="showEntries && formMode === 'create'" class="workspace-entries">
            <!-- 协议不支持时不露出扫描入口，避免给出必然失败的入口 -->
            <el-button v-if="scanSupported" @click="scanVisible = true">扫描地址并批量建点位</el-button>
            <span v-else-if="capsFailed" class="field-hint">
              协议能力元数据加载失败，寄存器扫描入口已隐藏；请刷新页面重试。
            </span>
            <span v-else-if="capsLoaded" class="field-hint">
              当前设备协议（{{ scanProtocol }}）不支持寄存器扫描，无法在此扫描地址；可继续用下方表单或批量录入。
            </span>
            <el-button @click="batchHubVisible = true">批量</el-button>
          </div>

          <WizardScanPanel
            v-if="scanVisible && scanSupported && scanDevice"
            :device="scanDevice"
            :points="points"
            :scan-supported="scanSupported"
            @close="scanVisible = false"
            @created="onScanCreated"
          />

          <!-- 与「点位管理」同一个表单体：字段、校验与提交体不再有第二套实现 -->
          <div class="point-form">
            <PointsFormBody />
          </div>
        </template>
      </template>

      <!-- R10：批量能力统一入口 + 页内分段（粘贴 / 序列 / CSV / 克隆 / 查找替换 / 偏移 / 表计修复） -->
      <PointBatchDrawer
        v-model="batchHubVisible"
        :points="points"
        :devices="deviceOptions"
        :selected-device="deviceId"
        :selected-device-name="deviceLabel"
        @submitted="onPointsChanged"
        @imported="onPointsChanged"
        @repaired="onPointsChanged"
      />
    </div>

    <template #footer>
      <div class="workspace-actions">
        <el-button v-if="closeLabel" @click="onClose">{{ closeLabel }}</el-button>
        <el-button v-else-if="shell === 'surface'" @click="formGuard.close()">取消</el-button>
        <el-button v-else-if="formMode === 'edit'" @click="backToCreate">取消编辑</el-button>
        <el-button
          type="primary"
          :loading="submitting"
          :disabled="!ready || !canWrite"
          @click="onSubmit"
        >
          {{ submitText }}
        </el-button>
      </div>
    </template>
  </EditSurface>
</template>

<script setup lang="ts">
/**
 * 点位工作区：给定一台目标设备，提供同一套建点能力。
 *
 * 背景：「接入工作台 · 点位段」「设备保存后的续接点位」「点位清单 · 单点表单检查器」
 * 原本各自接线同一份 usePoints + PointsFormBody，但能力并不一致——工作台有扫描 / 批量 /
 * 复制 / 克隆，续接面板只有表单 + 复制，点位清单只有表单（批量能力散在页面工具栏），
 * 窄屏下续接面板甚至完全不渲染。本组件把「单点表单 + 批量 + 扫描 + 复制 + 工具 + 导入 +
 * 未保存守卫」收敛成唯一实现，宿主只传目标设备（deviceId），不再各自接线。
 *
 * 关键不变量：
 * - 数据层是同一个 `usePoints`（本组件自持一份并钉死到目标设备），不新增第二套请求与提交体；
 * - 表单上下文通过 `pointFormContextKey` 提供给 `PointsFormBody`，模型 / 校验 / 提交同源；
 * - 脏守卫与点位页同一口径（表单模型 + 路由级 scope 桥接），宿主关壳前用 `confirmClose()` 确认；
 * - 宿主已占右侧检查器（`shell="surface"`）时，内部编辑面一律走弹窗，不抢同一个第三栏。
 */
import { computed, getCurrentInstance, h, provide, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElButton } from 'element-plus'
import DataTable, { type ColumnDef } from '@/components/DataTable.vue'
import EditSurface from '@/components/EditSurface.vue'
import { actionColumn, addressColumn } from '@/composables/core/commonColumns'
import { usePoints, type PointRowView } from '@/composables/devices/usePoints'
import { usePermission } from '@/composables/auth/usePermission'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import { useProtocolCaps } from '@/composables/acquisition/useProtocolCaps'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { showNextStepNotification } from '@/utils/ui/nextStepNotification'
import { historyLink } from '@/router/links'
import { mapIdFields } from '@/utils/case/keys'
import PointsFormBody from './dialogs/PointsFormBody.vue'
import PointBatchDrawer from './batch/PointBatchDrawer.vue'
import WizardScanPanel from '@/components/wizard/WizardScanPanel.vue'
import { pointFormContextKey } from './pointFormContext'
import type { DeviceConfig, PointConfig } from '@/api/types'

const props = withDefaults(defineProps<{
  /** 目标设备：宿主唯一必须传入的参数 */
  deviceId: string
  /** 目标设备显示名；缺省取设备列表里的名称 */
  deviceName?: string
  /** 宿主已就绪的设备快照：刚建的设备可能还没进列表，扫描与批量默认值以它为准 */
  device?: DeviceConfig | null
  /** 宿主已持有设备列表（点位清单页）：传入后本组件不再自拉设备，省一轮重复请求 */
  devices?: DeviceConfig[] | null
  /** 形态：inline=页内直接渲染（接入工作台）；surface=自带编辑壳，按断点走检查器或弹窗 */
  shell?: 'inline' | 'surface'
  /** surface 形态标题；缺省按「新增点位 / 编辑点位」 */
  title?: string
  /** surface 形态副标题；缺省说明继承关系 */
  subtitle?: string
  /** surface 形态主按钮文案；缺省按形态与模式给出 */
  submitLabel?: string
  /** surface 形态次按钮文案：传入时改为「确认放弃后上抛 close」，缺省是关表单的「取消」 */
  closeLabel?: string
  /** 保存成功后是否回到空白表单继续录入（工作台与续接面板为 true，点位清单为 false） */
  continueAfterSave?: boolean
  /** 宿主已占右侧检查器：内部编辑面一律走普通弹窗 */
  forceDialog?: boolean
  /**
   * 形态（取代此前 entries / list 两个自由组合开关）：
   * - manager（默认）：自带能力入口 + 已有点位表，适合「工作台 / 续接面板」；
   * - form-only：只渲染表单，能力入口与清单交给宿主（点位清单页），
   *   同时不再重拉点位，避免同一屏两套数据源。
   * 两种形态覆盖了现有全部宿主，新增宿主只能二选一，不再拼开关。
   */
  mode?: 'manager' | 'form-only'
  /** 宿主接管「修改设备总线」的就地入口（工作台进设备段编辑态 / 点位页开设备抽屉） */
  requestDeviceBusEdit?: () => void
}>(), {
  deviceName: '',
  device: null,
  shell: 'inline',
  title: '',
  subtitle: '',
  submitLabel: '',
  closeLabel: '',
  continueAfterSave: true,
  forceDialog: false,
  mode: 'manager',
})

const emit = defineEmits<{
  /** 点位清单已变化（保存 / 批量 / 复制 / 工具 / 导入 / 扫描 / 删除后）：宿主按需同步自己的数据 */
  'points-changed': []
  /** 单点保存成功：宿主可同步会话目标等 */
  saved: [saved: { id: string; device: string; bus: string }]
  /** 次按钮（closeLabel）被点击且未保存修改已确认放弃 */
  close: []
}>()

// 单测里可能没有 router：与批量抽屉同一口径，先探测再取，避免在纯组件测试里告警
const hasRouter = !!getCurrentInstance()?.appContext.config.globalProperties.$router
const route = hasRouter ? useRoute() : null
const router = hasRouter ? useRouter() : null

const {
  devices, points, loading, loadError, selectedDevice, allDevices,
  pointForm, pointFormRef, pointRules, formMode, submitting, showForm,
  currentBusVariant, formDeviceName, formDeviceId, currentDeviceName, northInterval,
  protocolLabel,
  loadDevices, loadPoints, openCreate, openEdit, resetForm, submitPoint, inheritFromDevice,
  readPoint, removePoint,
} = usePoints({ autoLoadDevices: !props.devices })

// 宿主已持有设备列表时直接复用：设备列表变化（新增/删除/改名）同步过来，
// 表单继承与「修改设备总线」后的刷新都以宿主这份为准。
watch(() => props.devices, (list) => {
  if (list) devices.value = [...list]
}, { immediate: true })

const { can } = usePermission()
const canWrite = computed(() => can('point.write'))

// 形态开关（D14）：manager 自带能力入口与清单；form-only 交给宿主，且不再自拉点位
const showList = computed(() => props.mode !== 'form-only')
const showEntries = showList

// usePoints 挂载时会默认选中第一台设备：必须先占位，否则表单会继承到别的设备
allDevices.value = false
selectedDevice.value = props.deviceId

/** 未保存修改守卫：与点位页同一口径（表单模型 + 路由级 scope 桥接） */
const formGuard = useDialogDirtyGuard(showForm, () => pointForm, route ? { scope: route.path } : {})

const ready = ref(false)
const contextError = ref('')
const scanVisible = ref(false)
const batchHubVisible = ref(false)
/** 目标设备：优先用宿主给的就绪快照，其次才回退到列表里那台 */
const targetDevice = computed<DeviceConfig | null>(
  () => props.device ?? devices.value.find((device) => device.id === props.deviceId) ?? null,
)
const deviceLabel = computed(() => props.deviceName || targetDevice.value?.name || props.deviceId)

/** 复制 / 批量的设备候选：目标设备必须在内，否则刚建的设备选不到自己 */
const deviceOptions = computed<DeviceConfig[]>(() => {
  const list = [...devices.value]
  if (props.device && !list.some((device) => device.id === props.deviceId)) list.push(props.device)
  return list
})

const scanDevice = computed<DeviceConfig | null>(() => targetDevice.value)
const scanProtocol = computed(() => targetDevice.value?.protocol || '')

/**
 * 寄存器扫描的协议门控。
 *
 * 与扫描页同一口径：只对声明 supports_register_scan 的协议露出入口；能力未知
 * （元数据未加载 / 加载失败 / 未知协议）一律按不支持，不给「点了必然失败」的按钮。
 */
const { capsOf, loaded: capsLoaded, failed: capsFailed } = useProtocolCaps()
const scanSupported = computed(() => capsOf(scanProtocol.value)?.supports_register_scan ?? false)

const surfaceTitle = computed(() => props.title || (formMode.value === 'edit' ? '编辑点位' : '新增点位'))
const surfaceSubtitle = computed(
  () => props.subtitle || `继承设备「${formDeviceName.value || currentDeviceName.value}」的总线与协议`,
)
const submitText = computed(() => {
  if (props.submitLabel) return props.submitLabel
  if (formMode.value === 'edit') return props.shell === 'inline' ? '保存修改' : '保存'
  return props.shell === 'inline' ? '创建点位' : '创建'
})

/** 目标设备必须能在设备列表里找到：openCreate 按列表继承总线 / 协议 / 采集周期 */
function ensureTargetDevice(): boolean {
  if (devices.value.some((device) => device.id === props.deviceId)) return true
  if (!props.device) return false
  devices.value = [...devices.value, props.device]
  return true
}

/** 回到空白录入态：从站地址沿用设备自身的从站号（表计取通信地址） */
function openBlankForm(): void {
  openCreate()
  const device = targetDevice.value
  pointForm.slave_id = device?.slave_id ?? (Number(device?.address) || 1)
  formGuard.markClean()
}

function backToCreate(): void {
  openBlankForm()
}

/**
 * 设备列表就绪后进入工作区。
 *
 * 刚保存的设备若不在列表里（保存与刷新竞态）宁可报错，也不能让表单继承空总线；
 * 宿主给了设备快照时以快照补齐列表，扫描与批量默认值同样以它为准。
 */
async function enter(): Promise<void> {
  if (ready.value) return
  if (loadError.value) return
  if (!devices.value.length && !props.device) return
  if (!ensureTargetDevice()) {
    contextError.value = `设备列表中未找到设备「${props.deviceId}」，请重试`
    return
  }
  contextError.value = ''
  allDevices.value = false
  selectedDevice.value = props.deviceId
  ready.value = true
  // 宿主已渲染自己的清单（form-only）时本组件不重复拉点位：进入表单只需要设备与表单模型
  if (showList.value) await loadPoints()
  openBlankForm()
}

watch(devices, () => {
  ensureTargetDevice()
  void enter()
}, { immediate: true })

/** 换目标设备：上一台设备的表单、扫描结果与清单都不属于新设备 */
watch(() => props.deviceId, (id) => {
  if (id === selectedDevice.value && ready.value) return
  ready.value = false
  allDevices.value = false
  selectedDevice.value = id
  scanVisible.value = false
  void enter()
})

/** 宿主就地改过设备（总线 / 协议 / 地址）：按最新设备重刷继承字段，不动用户已填内容 */
watch(() => props.device, (device) => {
  if (!device || !ready.value) return
  ensureTargetDevice()
  inheritFromDevice()
})

/** 设备总线 / 协议被就地改过后：重拉设备并重刷当前表单的继承字段 */
async function refreshDeviceInheritance(): Promise<void> {
  await loadDevices()
  ensureTargetDevice()
  inheritFromDevice()
}

function reload(): void {
  contextError.value = ''
  ready.value = false
  void loadDevices()
}

/** 提交单点：成功后给出「读取验证 / 查看历史」两个下一步，宿主按形态决定是否继续录入 */
async function onSubmit(): Promise<{ id: string; device: string; bus: string } | null> {
  const draftName = pointForm.name
  // 宿主持有清单时不在提交内重拉（保存后由 points-changed 统一刷新，避免拉两遍）
  const saved = await submitPoint({ reload: showList.value })
  if (!saved) return null
  emit('saved', saved)
  showNextStepNotification({
    title: '点位已保存',
    message: `「${draftName || saved.id}」已保存，可立即读取一次验证通信，或查看历史数据。`,
    actions: [
      { label: '读取验证', onClick: () => void readPoint({ id: saved.id }) },
      ...(router
        ? [{
            label: '查看历史',
            primary: false,
            onClick: () => void router.push(historyLink({ device: saved.device, bus: saved.bus, point: saved.id })),
          }]
        : []),
    ],
  })
  if (props.continueAfterSave && showList.value) {
    await loadPoints()
    openBlankForm()
  }
  emit('points-changed')
  return saved
}

/** 批量 / 复制 / 工具 / 导入已写入网关：重拉清单并通知宿主 */
async function onPointsChanged(): Promise<void> {
  if (showList.value) await loadPoints()
  emit('points-changed')
}

/**
 * 扫描面板批量建点位完成后回填清单，并按网关实际结果给反馈。
 *
 * 批量导入接口只回整体状态，逐条成败要从重拉后的点位清单核对：提交了但清单里
 * 没有的 ID 就是没落库的那几条，必须点名，不能只报「已创建 N 个」。
 */
async function onScanCreated(drafts: PointConfig[]): Promise<void> {
  await loadPoints()
  const present = new Set(points.value.map((point) => point.id))
  const missing = drafts.filter((draft) => !present.has(draft.id))
  if (!missing.length) {
    ElMessage.success(`已为设备「${deviceLabel.value}」批量创建 ${drafts.length} 个点位`)
  } else {
    ElMessage.warning(
      `成功 ${drafts.length - missing.length} 个，失败 ${missing.length} 个：` +
      `${missing.slice(0, 3).map((draft) => draft.id).join('、')} 未出现在网关点位清单中，请到「点位管理」核对`,
    )
  }
  emit('points-changed')
}

function openEditRow(row: PointRowView): void {
  openEdit(row)
  // 刚回填的内容不算未保存：没改就离开不该弹确认
  formGuard.markClean()
}

async function removeRow(row: PointRowView): Promise<void> {
  await removePoint(row)
  await loadPoints()
  // 删掉的正是表单正在编辑的行时回到录入态，避免继续 PUT 一个已删除的点位
  if (formMode.value === 'edit' && pointForm.id === row.id && !points.value.some((item) => item.id === row.id)) {
    openBlankForm()
  }
  emit('points-changed')
}

/** 次按钮（closeLabel）：有未保存修改先确认，确认后才通知宿主关闭 */
async function onClose(): Promise<void> {
  if (!(await formGuard.confirmClose())) return
  showForm.value = false
  emit('close')
}

const pointColumns: ColumnDef<PointConfig>[] = [
  { key: 'name', title: '点位名称', minWidth: 140, ellipsis: true },
  { key: 'id', title: '点位 ID', minWidth: 160, ellipsis: true },
  addressColumn<PointConfig>({ title: '点位地址', width: 100 }),
  { key: 'data_type', title: '类型', width: 90 },
  { key: 'interval', title: '周期(s)', width: 90 },
  // 行内动作：读一次对所有角色可见；编辑 / 删除需要 point.write
  actionColumn<PointConfig>({
    width: 168,
    cell: (row) => h('div', { class: 'row-actions' }, [
      h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => void readPoint({ id: row.id }) },
        () => '读一次'),
      ...(canWrite.value
        ? [
            h(ElButton, {
              size: 'small',
              type: 'primary',
              link: true,
              onClick: () => void openEditRow(mapIdFields(row) as unknown as PointRowView),
            }, () => '编辑'),
            h(ElButton, {
              size: 'small',
              type: 'danger',
              link: true,
              onClick: () => void removeRow(mapIdFields(row) as unknown as PointRowView),
            }, () => '删除'),
          ]
        : []),
    ]),
  }),
]

provide(pointFormContextKey, {
  pointForm, pointRules, pointFormRef, formMode, submitting, showForm,
  currentDeviceName, formDeviceName, formDeviceId, currentBusVariant, northInterval, protocolLabel,
  formGuard,
  submitPoint: onSubmit,
  resetForm,
  requestDeviceBusEdit: props.requestDeviceBusEdit,
  refreshDeviceInheritance,
})

defineExpose({
  /** 目标设备的配置点位（宿主做统计 / 校验用） */
  points,
  loading,
  loadError,
  formMode,
  submitting,
  showForm,
  formDeviceName,
  formDeviceId,
  formGuard,
  /** 打开空白录入表单（宿主已钉好目标设备时使用） */
  openCreate: openBlankForm,
  /** 把指定行灌进同一个表单体（跨设备行按该行设备归属） */
  openEdit: openEditRow,
  readPoint,
  removePoint: removeRow,
  loadPoints,
  refreshDeviceInheritance,
  /** 宿主关壳前确认：有未保存修改时先问，用户不同意就不关 */
  confirmClose: () => formGuard.confirmClose(),
  isDirty: () => formGuard.isDirty(),
})
</script>

<style scoped>
.point-workspace {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.workspace-tip {
  margin-top: 4px;
}
.workspace-entries {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.point-form {
  max-width: 720px;
}
.field-hint {
  font-size: 0.75rem;
  color: var(--text-secondary);
  line-height: 1.5;
}
.loading-line {
  color: var(--text-secondary);
  font-size: 0.875rem;
  padding: 12px 0;
}
.workspace-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}
/* 行内动作按钮组：cell 在 DataTable 的 CellView 内渲染，宿主 scopeId 会被注入 */
.row-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
}
</style>
