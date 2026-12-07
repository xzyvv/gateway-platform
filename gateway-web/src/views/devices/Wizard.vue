<template>
  <div class="wz">
    <el-card shadow="never" class="section-card">
      <template #header>
        <SectionHeader title="接入工作台" icon="MagicStick">
          <template #extra>
            <el-button :icon="Refresh" :loading="reloading" @click="reloadAll">重新读取网关状态</el-button>
          </template>
        </SectionHeader>
      </template>
      <el-alert
        type="warning"
        :closable="false"
        show-icon
        title="本工作台的每一段都会真实写入网关配置"
        :description="writeCapabilityHint"
      />
    </el-card>

    <!-- 三段同屏：段间不再有「下一步」门控，缺前置时只给占位提示 -->
    <el-card shadow="never" class="section-card">
      <template #header>
        <strong>① 总线</strong>
        <span class="seg-desc">选择或新建一条总线</span>
      </template>
      <WizardStepBus
        v-model:bus-pick="busPick"
        v-model:show-new-bus="showNewBus"
        v-model:new-bus="newBus"
        :buses="buses"
        :adding-bus="addingBus"
        :saving-bus-params="savingBusParams"
        :can-create-bus="canWriteConfig"
        @add-bus="addBus"
        @save-bus-params="saveBusCommParams"
      />
    </el-card>

    <el-card shadow="never" class="section-card">
      <template #header>
        <strong>② 设备</strong>
        <span class="seg-desc">名称、从站地址与设备模板</span>
      </template>
      <el-alert
        v-if="!selectedBus"
        type="info"
        :closable="false"
        show-icon
        class="seg-placeholder"
        title="先在上方选一条总线"
        description="总线决定设备的物理连接；选中后会自动带进下面的设备表单，也可以直接在表单里改。"
      />
      <el-descriptions v-else :column="3" border size="small" class="info-line">
        <el-descriptions-item label="总线">{{ selectedBus.port_name }}</el-descriptions-item>
        <el-descriptions-item label="协议">{{ selectedBus.protocol }}</el-descriptions-item>
        <el-descriptions-item label="波特率">{{ selectedBus.baud_rate }}</el-descriptions-item>
      </el-descriptions>

      <el-alert
        v-if="!canWriteDevice && deviceSource === 'create'"
        type="warning"
        :closable="false"
        show-icon
        class="permission-tip"
        title="当前凭证没有设备写权限，不能新建设备"
        description="可切换到「选择已有设备」继续配置点位；或联系管理员授予 device.write。"
      />

      <el-radio-group v-model="deviceSource" class="source-switch" aria-label="设备来源">
        <el-radio-button value="create" :disabled="!canWriteDevice">新建设备</el-radio-button>
        <el-radio-button value="existing">选择已有设备</el-radio-button>
      </el-radio-group>

      <el-form v-if="deviceSource === 'existing'" label-width="104px" style="max-width: 620px">
        <el-form-item label="已有设备" required>
          <el-select
            v-model="existingDeviceId"
            placeholder="搜索并选择网关中的已有设备"
            filterable
            style="width: 100%"
          >
            <el-option
              v-for="device in devices"
              :key="device.id"
              :label="`${device.name}（${device.id} / ${device.bus} / ${device.protocol} / 地址 ${device.address}）`"
              :value="device.id"
            />
          </el-select>
          <div v-if="!devices.length" class="field-hint">
            网关中还没有已加载的设备，可切换「新建设备」或到设备清单确认配置。
          </div>
          <div v-else class="field-hint">可跨总线选择；选择后直接加载该设备现有点位，后续地址与协议跟随设备。</div>
        </el-form-item>
      </el-form>
      <!-- 新建设备与「设备清单」同一个表单体：字段、校验、就地建总线/模板与提交体不再有第二套实现 -->
      <DeviceForm v-else />

      <div class="seg-actions">
        <el-button
          v-if="deviceSource === 'create'"
          type="primary"
          :loading="busy"
          :disabled="!canWriteDevice"
          @click="submitDevice"
        >
          创建设备
        </el-button>
        <el-button v-else type="primary" :loading="busy" @click="submitDevice">
          使用该设备
        </el-button>
        <span v-if="createdDevice" class="seg-done">已就绪：{{ createdDevice.name }}（{{ createdDevice.id }}）</span>
      </div>
    </el-card>

    <el-card shadow="never" class="section-card">
      <template #header>
        <strong>③ 点位</strong>
        <span class="seg-desc">为设备添加至少一个点位</span>
      </template>
      <el-alert
        v-if="!createdDevice"
        type="info"
        :closable="false"
        show-icon
        class="seg-placeholder"
        title="先在「设备」段创建或选择一台设备"
        description="点位必须挂在具体设备上；设备就绪后这里会加载它的点位并可直接补录。"
      />
      <WizardStepPoints
        v-else
        :device-name="activeDeviceName"
        :selected-bus="activeBus"
        :device-address="createdDevice.address"
        :device-id="createdDevice.id"
        :devices="devices"
        :points="points"
        :loading-points="loadingPoints"
        :submitting="submitting"
        :can-add-point="canWritePoint"
        @add-point="handleAddPoint"
        @batch-submitted="onWizardBatchSubmitted"
      />
    </el-card>

    <!-- 以下为附加区：不再是主流程的门控步骤，能力保持不变 -->
    <el-card shadow="never" class="section-card">
      <template #header>
        <strong>附加 · 上行转发</strong>
        <span class="seg-desc">MQTT 主通道地址与主题</span>
      </template>
      <WizardStepUplink
        v-model:uplink-form="uplinkForm"
        :can-save="canWriteConfig"
      />
      <div class="seg-actions">
        <el-button type="primary" :loading="busy" :disabled="!canWriteConfig" @click="submitUplink">
          保存上行配置
        </el-button>
        <span v-if="uplinkSaved" class="seg-done">上行配置已保存</span>
      </div>
    </el-card>

    <el-card shadow="never" class="section-card">
      <template #header>
        <strong>附加 · 验证采集</strong>
        <span class="seg-desc">抽样分批读取，确认数据可用</span>
      </template>
      <el-alert
        v-if="!points.length"
        type="info"
        :closable="false"
        show-icon
        class="seg-placeholder"
        title="还没有可读取的点位"
        description="先在「点位」段至少添加一个点位，再执行采集测试。"
      />
      <WizardStepVerify
        :device-name="activeDeviceName"
        :point-count="points.length"
        :uplink-enabled="uplinkForm.enabled"
        :uplink-topic="uplinkForm.topic"
        :verifying="verifying"
        :verify-summary="verifySummary"
        :verify-failed="verifyFailed"
        :read-results="readResults"
        :progress="progress"
        :progress-percent="progressPercent"
        :sample-limit="sampleLimit"
        :batch-size="batchSize"
        @verify="handleVerify"
      />
      <div class="seg-actions">
        <el-button type="success" :disabled="!verified" @click="finish">完成</el-button>
      </div>
    </el-card>
  </div>
</template>

<script setup lang="ts">
/**
 * 接入工作台（总线 → 设备 → 点位 一屏三段，真实写入网关）
 *
 * 旧实现是 5 步门控向导：每一步都必须点「下一步」才能看到下一段，前一步没做完后面全部不可见，
 * 现场排查「设备建了但点位没配」时连点位段都打不开。现在三段同屏常驻：
 *  - 段间不再有「下一步」阻断，缺前置时只给占位提示（总线未选 / 设备未就绪 / 零点位）；
 *  - 每段自带动作按钮（创建设备 / 使用该设备 / 创建点位 / 保存上行 / 执行采集测试）；
 *  - 上行转发与验证采集降为底部附加区：能力不变，但不再参与主流程门控。
 *
 * 真实链路不变，每一段都调用后端并立即生效：
 *  1. 总线：`GET /api/config` + `POST /api/config`（追加一条总线并热重载）
 *  2. 设备：`POST /api/devices`（模板必选）
 *  3. 点位：`POST /api/devices/:id/points`，列表用 `GET /api/devices/:id/points`
 *  4. 上行：`POST /api/config`（写 `mqtt` 分节：broker/topic/周期/QoS）
 *  5. 验证：逐点 `GET /api/points/:id/read`，失败项如实列出
 *
 * 关于「回滚」：每段是独立的真实写入，放弃工作台不撤销已完成部分（避免误删现场刚配好的
 * 设备）。失败时停在当前段并提示已生效的部分，用户可到对应页面修改或删除。
 *
 * 设备表单与点位表单都不自带第二套实现：分别复用「设备清单」的 `useDevices` + `DeviceForm`
 * 与「点位管理」的 `usePoints` + `PointsFormBody`（模型、校验规则、提交体完全同源），本组件
 * 只负责把目标设备钉死为刚建/选中的这台，并把表单上下文 provide 给子组件。
 */
import { computed, provide, ref, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { Refresh } from '@element-plus/icons-vue'
import SectionHeader from '@/components/SectionHeader.vue'
import WizardStepBus from './wizard/WizardStepBus.vue'
import WizardStepPoints from './wizard/WizardStepPoints.vue'
import WizardStepUplink from './wizard/WizardStepUplink.vue'
import WizardStepVerify from './wizard/WizardStepVerify.vue'
import { useBusStep } from './wizard/useBusStep'
import { useUplinkStep } from './wizard/useUplinkStep'
import { useVerifyStep } from './wizard/useVerifyStep'
import { usePermission } from '@/composables/auth/usePermission'
import { usePoints } from '@/composables/devices/usePoints'
import { pointFormContextKey } from '@/views/points/pointFormContext'
import { useDevices } from '@/composables/devices/useDevices'
import DeviceForm from '@/views/devices/dialogs/DeviceForm.vue'
import { deviceFormContextKey } from '@/views/devices/deviceFormContext'
import { QUERY_KEYS } from '@/router/links'
import type { BusOption } from '@/components/industrial/BusSelect.vue'
import type { DeviceConfig } from '@/api/types'

const router = useRouter()
const route = useRoute()
const { can } = usePermission()
const canWriteConfig = computed(() => can('config.write'))
const canWriteDevice = computed(() => can('device.write'))
const canWritePoint = computed(() => can('point.write'))

/** 按真实凭证能力说明哪些操作会只读/跳过，避免现场配到最后才吃 403 */
const writeCapabilityHint = computed(() => {
  const missing: string[] = []
  if (!canWriteConfig.value) missing.push('新建总线/模板、保存上行')
  if (!canWriteDevice.value) missing.push('创建设备')
  if (!canWritePoint.value) missing.push('新增点位')
  if (!missing.length) {
    return '总线写入配置并热重载；设备、点位、上行转发各段成功后立即生效。中途退出时已完成的部分会保留，可到「设备清单」「点位管理」继续修改或删除。'
  }
  return `当前凭证缺少以下写权限：${missing.join('、')}。相关操作会隐藏或跳过；已有总线、设备与点位仍可读取，最终授权以后端为准。`
})

const busy = ref(false)
const reloading = ref(false)

// ① 总线
const { buses, busPick, showNewBus, addingBus, newBus, selectedBus, savingBusParams, loadBuses, addBus, saveBusCommParams } = useBusStep()
// ② 设备（复用「设备清单」同一份表单、校验、就地建总线/模板与提交）
const {
  devices, form: deviceForm, formRef: deviceFormRef, rules: deviceRules,
  templates, templatesLoading, templateLoadError,
  buses: deviceBuses, busesLoading, busLoadError,
  protocolLabel: deviceProtocolLabel, protocolAddressPlaceholder, applyTemplateProtocol,
  loadDevices: loadDeviceList, loadTemplates: loadDeviceTemplates, loadBuses: loadDeviceBuses,
  saveDevice,
} = useDevices()
// 模板里的 ref="formRef" 是按名字绑定 setup 变量的，vue-tsc 的 noUnusedLocals 看不到这层引用
void deviceFormRef

/** 总线选项：与「设备清单」同一口径（label 用 port_name，协议名放右侧 meta） */
const busSelectOptions = computed<BusOption[]>(() =>
  deviceBuses.value.map((b) => ({
    label: b.port_name,
    value: b.port_name,
    meta: deviceProtocolLabel[b.protocol] || b.protocol,
  })),
)

/** 设备表单上下文：与「设备清单」共用同一份模型与选项 */
provide(deviceFormContextKey, {
  form: deviceForm, formRef: deviceFormRef, rules: deviceRules,
  templates, templatesLoading, templateLoadError, reloadTemplates: loadDeviceTemplates,
  busSelectOptions, busesLoading, busLoadError, reloadBuses: loadDeviceBuses,
  protocolLabel: deviceProtocolLabel, protocolAddressPlaceholder, applyTemplateProtocol,
})

/** 设备来源：新建（走 DeviceForm）或复用网关已有设备（无需 device.write） */
const deviceSource = ref<'create' | 'existing'>('create')
const existingDeviceId = ref('')
const existingDevice = computed(() => devices.value.find((d) => d.id === existingDeviceId.value) ?? null)
/** 已建 / 已选中的设备：点位段与验证区都钉在它上面 */
const createdDevice = ref<DeviceConfig | null>(null)
// ③ 点位（复用点位页同一份表单、校验与提交）
const {
  devices: pointDevices, points, loading: loadingPoints, selectedDevice, allDevices,
  pointForm, pointFormRef, pointRules, formMode, submitting, showForm,
  currentBusVariant, formDeviceName, formDeviceId, currentDeviceName, northInterval,
  protocolLabel,
  loadPoints, openCreate, resetForm, submitPoint,
} = usePoints()
// 附加 · 上行转发
const { uplinkForm, loadUplink, saveUplink } = useUplinkStep()
const uplinkSaved = ref(false)
// 附加 · 验证采集
const {
  verifying, verified, verifySummary, verifyFailed, readResults,
  progress, progressPercent, sampleLimit, batchSize, verify,
} = useVerifyStep()

/**
 * 各段表单的未保存守卫。
 *
 * 工作台是整页表单（不是弹窗），丢失路径有三条：切 Hub 页签、跳路由、刷新/关标签页。
 * 前两条靠 `scope: route.path` 桥接到全局脏表（HubShell before-leave / router.beforeEach
 * 会弹确认），第三条靠脏表按需挂的 beforeunload。
 * 三段同屏后按「该段前置是否就绪」判脏：还没选总线时设备表单是空的，不该被判成未保存。
 */
useDialogDirtyGuard(
  showNewBus,
  () => newBus.value,
  { scope: route.path },
)
const deviceGuard = useDialogDirtyGuard(
  computed(() => !!selectedBus.value && deviceSource.value === 'create'),
  () => ({ ...deviceForm, tags: [...deviceForm.tags] }),
  { scope: route.path },
)
/** 点位表单：与点位页同一口径（表单模型 + 路由级 scope 桥接） */
const pointGuard = useDialogDirtyGuard(
  computed(() => !!createdDevice.value),
  () => pointForm,
  { scope: route.path },
)
/** 上行表单常驻：基线在异步读取完成后重取（见 onMounted） */
const uplinkReady = ref(false)
const uplinkGuard = useDialogDirtyGuard(
  uplinkReady,
  () => uplinkForm.value,
  { scope: route.path },
)

/**
 * 点位表单上下文。
 *
 * 表单体是点位页同一个 `PointsFormBody`，模型 / 校验 / 提交全部来自 `usePoints`；
 * 这里只把「未保存守卫」与「提交入口」换成工作台自己的实现。
 */
provide(pointFormContextKey, {
  pointForm, pointRules, pointFormRef, formMode, submitting, showForm,
  currentDeviceName, currentBusVariant, formDeviceName, formDeviceId, northInterval, protocolLabel,
  formGuard: pointGuard,
  submitPoint: handleAddPoint,
  resetForm,
})

const activeDeviceName = computed(() => createdDevice.value?.name || deviceForm.name || '—')
/** 已有设备可能属于另一条总线；点位协议与总线必须跟随设备，而不是总线段筛选值。 */
const activeBus = computed(() => {
  const device = createdDevice.value
  if (device?.bus && selectedBus.value?.port_name !== device.bus) {
    // 优先使用设备实际所在总线，CJT188 variant 等寻址参数不能沿用总线段的筛选总线。
    const deviceBus = buses.value.find((bus) => bus.port_name === device.bus)
    if (deviceBus) return deviceBus
    return {
      ...(selectedBus.value ?? {}),
      port_name: device.bus,
      protocol: device.protocol,
      variant: null,
      dlt645_version: '',
    } as typeof selectedBus.value
  }
  return selectedBus.value
})

/** 总线段选中的端口带进设备表单，用户不必再选一遍；已有值时不覆盖（预填优先）。 */
watch(selectedBus, (bus) => {
  if (bus && !deviceForm.bus) deviceForm.bus = bus.port_name
})

async function reloadAll() {
  reloading.value = true
  try {
    await Promise.all([loadBuses(), loadDeviceTemplates(), loadDeviceBuses(), loadDeviceList(), loadUplink()])
    ElMessage.success('已重新读取网关状态')
  } finally {
    reloading.value = false
  }
}

/**
 * 设备段动作：按「设备清单」同一份校验与提交体创建设备，或直接沿用选中的已有设备。
 *
 * 成功后 saveDevice 会 resetForm 清空表单，所以先留一份快照给后续段用。
 * 保存失败时重拉网关设备：命中同 ID 说明设备其实已经在网关上（刷新后重进 /
 * 其他客户端已建），直接沿用，避免用户永远建不出设备。
 */
async function submitDevice(): Promise<void> {
  if (deviceSource.value === 'existing') {
    if (!existingDevice.value) {
      ElMessage.warning('请选择一台已有设备')
      return
    }
    createdDevice.value = existingDevice.value
    await enterPointsSection()
    return
  }
  if (!canWriteDevice.value) {
    ElMessage.warning('当前凭证没有设备写权限，请选择已有设备或联系管理员')
    return
  }
  // 名称两端空格会让派生 ID 与显示名对不上，提交前统一 trim
  deviceForm.name = deviceForm.name.trim()
  // 幂等：保存成功后表单被清空，再点一次会派生出新 ID 再建一台；已在本次会话里建过就直接复用。
  if (createdDevice.value && createdDevice.value.name === deviceForm.name) {
    ElMessage.warning('设备已创建，名称或模板的修改请到「设备管理」中编辑')
    await enterPointsSection()
    return
  }
  const draft = { ...deviceForm, tags: [...deviceForm.tags] }
  busy.value = true
  const saved = await saveDevice()
  busy.value = false
  if (saved) {
    createdDevice.value = { ...draft, id: saved.id, bus: saved.bus } as unknown as DeviceConfig
    // 已写入网关的内容不算未保存：重取基线，避免切页签时被误报
    deviceGuard.markClean()
    ElMessage.success(`已创建设备 ${draft.name}`)
    await enterPointsSection()
    return
  }
  const targetId = deviceForm.id
  if (!targetId) return
  await loadDeviceList()
  const hit = devices.value.find((d) => d.id === targetId)
  if (!hit) return
  createdDevice.value = hit
  ElMessage.warning(`网关中已存在设备「${hit.name}」（${hit.id}），已沿用现有设备继续`)
  await enterPointsSection()
}

/** 表单当前所属设备：换设备必须重置表单，同设备重复进入则保留草稿。 */
const pointFormOwner = ref('')

/**
 * 设备就绪后把点位页那套表单钉到这台设备上。
 *
 * openCreate 按 selectedDevice 从设备列表继承总线/协议/采集周期，
 * 所以列表里必须能找到这台设备（刚创建的设备可能还没被列表接口返回）。
 */
async function enterPointsSection(): Promise<void> {
  const device = createdDevice.value
  if (!device) return
  if (!pointDevices.value.some((item) => item.id === device.id)) {
    pointDevices.value = [...pointDevices.value, device]
  }
  allDevices.value = false
  selectedDevice.value = device.id
  await loadPoints()
  const sameOwner = pointFormOwner.value === device.id
  pointFormOwner.value = device.id
  if (sameOwner && pointGuard.isDirty()) return
  openCreate()
  // openCreate 不填从站地址：沿用设备自身的从站号（表计取通信地址）。
  pointForm.slave_id = device.slave_id ?? (Number(device.address) || 1)
  pointGuard.markClean()
}

/** 点位段：创建点位（提交体与「点位管理」完全一致），成功后回到空白表单继续录入 */
async function handleAddPoint(): Promise<{ id: string; device: string; bus: string } | null> {
  const saved = await submitPoint()
  if (!saved) return null
  await loadPoints()
  openCreate()
  pointForm.slave_id = createdDevice.value?.slave_id ?? (Number(createdDevice.value?.address) || 1)
  pointGuard.markClean()
  ElMessage.success(`点位「${saved.id}」已添加`)
  return saved
}

async function onWizardBatchSubmitted(): Promise<void> {
  await loadPoints()
}

/** 附加 · 上行转发：保存 MQTT 分节（无 config.write 时按钮禁用，不发 config POST） */
async function submitUplink(): Promise<void> {
  busy.value = true
  const ok = await saveUplink()
  busy.value = false
  if (!ok) return
  uplinkSaved.value = true
  uplinkGuard.markClean()
}

/** 附加 · 验证采集：执行抽样读取 */
function handleVerify() {
  return verify(points.value)
}

function finish() {
  ElMessage.success('接入流程完成：设备与点位已就绪，可到设备清单继续观察采集状态')
  router.push('/devices?tab=devices')
}

/**
 * 「就地建设备」入口带来的一次性预填（onb_bus / onb_slave）。
 *
 * 只读一次：总线段选中该端口（存在时），设备表单带上总线与从站地址。
 * 键名带 onb_ 前缀，不占用对象会话键 bus / device。
 */
function applyOnboardingPrefill(): void {
  const rawBus = route.query[QUERY_KEYS.onboardingBus]
  const busName = Array.isArray(rawBus) ? rawBus[0] : rawBus
  if (typeof busName === 'string' && busName) {
    if (buses.value.some((bus) => bus.port_name === busName)) busPick.value = busName
    deviceForm.bus = busName
  }
  const rawSlave = route.query[QUERY_KEYS.onboardingSlave]
  const slaveValue = Number(Array.isArray(rawSlave) ? rawSlave[0] : rawSlave)
  if (Number.isInteger(slaveValue) && slaveValue >= 1) deviceForm.slave_id = slaveValue
}

onMounted(async () => {
  const busesLoaded = loadBuses()
  loadDeviceTemplates()
  loadDeviceBuses()
  await loadUplink()
  // 上行表单是异步填充的：填完再开脏守卫，避免「刚读到配置就被判成未保存修改」
  uplinkReady.value = true
  uplinkGuard.markClean()
  // 预填要基于真实总线列表（端口是否存在决定是否选中），等读取完成再套用
  await busesLoaded
  applyOnboardingPrefill()
})
</script>

<style scoped>
.wz { padding: 16px; max-width: 1100px; }
.section-card { margin-bottom: 16px; }
.seg-desc { margin-left: 8px; font-size: 0.75rem; color: var(--text-secondary); }
.seg-placeholder { margin-bottom: 12px; }
.info-line { margin-bottom: 16px; }
.permission-tip { margin-bottom: 16px; }
.source-switch { margin-bottom: 18px; }
.field-hint { font-size: 0.75rem; color: var(--text-secondary); line-height: 1.5; margin-top: 2px; }
.seg-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--el-border-color-lighter); }
.seg-done { font-size: 0.75rem; color: var(--text-success); }
</style>
