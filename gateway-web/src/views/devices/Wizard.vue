<template>
  <!-- 外层只当容器查询的锚点：@container 不能给容器自身设样式，所以网格放在内层 .wz -->
  <div class="wz-shell">
  <div class="wz">
    <el-card shadow="never" class="section-card wz-head">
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
    <el-card shadow="never" class="section-card wz-upstream">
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

    <el-card shadow="never" class="section-card wz-upstream">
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

      <el-radio-group v-model="deviceSource" class="source-switch" aria-label="设备来源" :disabled="deviceEditing">
        <el-radio-button value="create" :disabled="!canWriteDevice">新建设备</el-radio-button>
        <el-radio-button value="existing">选择已有设备</el-radio-button>
      </el-radio-group>

      <el-form v-if="deviceSource === 'existing' && !deviceEditing" label-width="104px" style="max-width: 620px">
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
      <!-- 新建与就地编辑都是「设备清单」同一个表单体：字段、校验、就地建总线/模板与提交体不再有第二套实现 -->
      <DeviceForm v-else />

      <div class="seg-actions">
        <template v-if="deviceEditing">
          <el-button :disabled="busy" @click="cancelEditDevice">取消</el-button>
          <el-button type="primary" :loading="busy" :disabled="!canWriteDevice" @click="submitDevice">
            保存设备修改
          </el-button>
        </template>
        <template v-else>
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
          <el-button v-if="createdDevice && canWriteDevice" @click="startEditDevice">编辑该设备</el-button>
        </template>
        <span v-if="createdDevice" class="seg-done">已就绪：{{ createdDevice.name }}（{{ createdDevice.id }}）</span>
      </div>
    </el-card>

    <el-card shadow="never" class="section-card wz-points">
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
        :device="createdDevice"
        :devices="devices"
        :points="points"
        :loading-points="loadingPoints"
        :submitting="submitting"
        :can-add-point="canWritePoint"
        :form-mode="formMode"
        @add-point="handleAddPoint"
        @batch-submitted="onWizardBatchSubmitted"
        @edit-point="handleEditPoint"
        @read-point="handleReadPoint"
        @remove-point="handleRemovePoint"
        @cancel-edit="backToCreateForm"
        @scan-created="onScanPointsCreated"
      />
    </el-card>

    <!-- 以下为附加区：不再是主流程的门控步骤，能力保持不变 -->
    <el-card shadow="never" class="section-card wz-extra">
      <template #header>
        <strong>附加 · 上行转发</strong>
        <span class="seg-desc">MQTT 主通道统一在「配置管理 › 运行参数 › MQTT」配置</span>
      </template>
      <el-alert
        type="info"
        :closable="false"
        show-icon
        title="上行转发不在工作台内维护"
        description="Broker / 主题 / 周期 / QoS 与 TLS、客户端 ID 等参数同属一个 MQTT 分节，工作台再放一份只会造成两套口径；这里给一个直达入口。HTTP / OPC UA 等其余北向通道同样在运行参数按分节配置。"
      />
      <div class="seg-actions">
        <el-button type="primary" @click="goMqttSection">配置上行（MQTT）</el-button>
        <span v-if="!canWriteConfig" class="seg-hint">当前凭证没有 config.write，进入后只能查看</span>
      </div>
    </el-card>

    <el-card shadow="never" class="section-card wz-extra">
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
        <el-button v-if="!finished" type="success" :disabled="!verified" @click="finish">完成</el-button>
        <template v-else>
          <span class="finish-summary">接入已完成：{{ finishSummary }}</span>
          <el-button @click="goUplinkTester">验证转发</el-button>
          <el-button @click="goMqttSection">配置上行（MQTT）</el-button>
          <el-button type="primary" @click="goDeviceList">回到设备清单</el-button>
        </template>
      </div>
    </el-card>
  </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 接入工作台（总线 → 设备 → 点位 一屏三段，真实写入网关）
 *
 * 旧实现是 5 步门控向导：每一步都必须点「下一步」才能看到下一段，前一步没做完后面全部不可见，
 * 现场排查「设备建了但点位没配」时连点位段都打不开。现在三段同屏常驻：
 *  - 段间不再有「下一步」阻断，缺前置时只给占位提示（总线未选 / 设备未就绪 / 零点位）；
 *  - 每段自带动作按钮（创建设备 / 使用该设备 / 编辑该设备 / 创建点位 / 执行采集测试）；
 *  - 验证采集降为底部附加区：能力不变，但不再参与主流程门控；
 *  - 上行转发不再有第二套表单：MQTT 统一在「运行参数 › MQTT」编辑，这里只给直达入口。
 *
 * 真实链路不变，每一段都调用后端并立即生效：
 *  1. 总线：`GET /api/config` + `POST /api/config`（追加一条总线并热重载）
 *  2. 设备：`POST /api/devices`（模板必选）
 *  3. 点位：`POST /api/devices/:id/points`，列表用 `GET /api/devices/:id/points`
 *  4. 验证：逐点 `GET /api/points/:id/read`，失败项如实列出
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
import WizardStepVerify from './wizard/WizardStepVerify.vue'
import { useBusStep } from './wizard/useBusStep'
import { useVerifyStep } from './wizard/useVerifyStep'
import { usePermission } from '@/composables/auth/usePermission'
import { usePoints } from '@/composables/devices/usePoints'
import { pointFormContextKey } from '@/views/points/pointFormContext'
import { useDevices } from '@/composables/devices/useDevices'
import DeviceForm from '@/views/devices/dialogs/DeviceForm.vue'
import { deviceFormContextKey } from '@/views/devices/deviceFormContext'
import { QUERY_KEYS, devicesLink, mqttConfigSectionLink, uplinkTesterLink } from '@/router/links'
import { useSharedDebugTarget } from '@/composables/acquisition/useDebugTargets'
import { useSharedPointTarget } from '@/composables/acquisition/useObjectSession'
import type { BusOption } from '@/components/industrial/BusSelect.vue'
import type { DeviceConfig, PointConfig } from '@/api/types'
import { mapIdFields } from '@/utils/case/keys'

const router = useRouter()
const route = useRoute()
const { can } = usePermission()
const canWriteConfig = computed(() => can('config.write'))
const canWriteDevice = computed(() => can('device.write'))
const canWritePoint = computed(() => can('point.write'))

/** 按真实凭证能力说明哪些操作会只读/跳过，避免现场配到最后才吃 403 */
const writeCapabilityHint = computed(() => {
  const missing: string[] = []
  if (!canWriteConfig.value) missing.push('新建总线/模板')
  if (!canWriteDevice.value) missing.push('创建设备')
  if (!canWritePoint.value) missing.push('新增点位')
  if (!missing.length) {
    return '总线写入配置并热重载；设备与点位各段成功后立即生效。中途退出时已完成的部分会保留，可到「设备清单」「点位管理」继续修改或删除。'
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
  editDevice, resetForm: resetDeviceForm, saveDevice,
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
/** 设备段就地编辑中：表单切到 editing 态，提交走 updateDevice */
const deviceEditing = ref(false)
// ③ 点位（复用点位页同一份表单、校验与提交）
const {
  devices: pointDevices, points, loading: loadingPoints, selectedDevice, allDevices,
  pointForm, pointFormRef, pointRules, formMode, submitting, showForm,
  currentBusVariant, formDeviceName, formDeviceId, currentDeviceName, northInterval,
  protocolLabel,
  loadPoints, openCreate, openEdit, resetForm, submitPoint, readPoint, removePoint,
} = usePoints()

/**
 * 对象会话：工作台选中的总线 / 设备 / 刚建的点位直接成为全局调试目标。
 *
 * 只写共享单例，不调用 `useObjectSession`：那会把裸 bus / device / point 双向同步进本页
 * 地址栏，而本页的预填入口（onb_bus / onb_slave）不读会话键，工作台也不需要靠 URL 复原
 * 自己的选择。共享单例已足够让「点位读写 / 采集诊断」等页在进入时目标就位。
 */
const { selectedBus: sessionBus, selectedDeviceId: sessionDevice } = useSharedDebugTarget()
const sessionPoint = useSharedPointTarget()

/** 总线段的选择即会话总线（同一份模块级单例，跨页跟随） */
watch(busPick, (port) => {
  if (port && port !== sessionBus.value) sessionBus.value = port
})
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
  computed(() => !!selectedBus.value && (deviceSource.value === 'create' || deviceEditing.value)),
  () => ({ ...deviceForm, tags: [...deviceForm.tags] }),
  { scope: route.path },
)
/** 点位表单：与点位页同一口径（表单模型 + 路由级 scope 桥接） */
const pointGuard = useDialogDirtyGuard(
  computed(() => !!createdDevice.value),
  () => pointForm,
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
  // 点位表单里的「修改设备总线」：本页设备段就在旁边，直接进编辑态，不再跳页也不再开抽屉
  requestDeviceBusEdit: startEditDevice,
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
    await Promise.all([loadBuses(), loadDeviceTemplates(), loadDeviceBuses(), loadDeviceList()])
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
  if (deviceEditing.value) {
    await submitDeviceEdit()
    return
  }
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
    ElMessage.warning('该设备已创建；如需修改请点「编辑该设备」')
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

/** 就地编辑已就绪的设备：同一份 DeviceForm 切到 editing 态（提交体走 updateDevice） */
function startEditDevice(): void {
  const device = createdDevice.value
  if (!device || !canWriteDevice.value) return
  deviceEditing.value = true
  editDevice(device)
  // 协议由模板决定：按当前模板带出协议，纠正历史配置里与模板不一致的值
  applyTemplateProtocol(device.template)
  deviceGuard.markClean()
}

/** 放弃就地编辑：表单回到空白新建态，总线沿用总线段选中的端口 */
function cancelEditDevice(): void {
  deviceEditing.value = false
  resetDeviceForm()
  if (selectedBus.value) deviceForm.bus = selectedBus.value.port_name
  deviceGuard.markClean()
}

/** 保存就地编辑：成功后按网关最新设备刷新点位段（总线 / 地址 / 协议可能已变） */
async function submitDeviceEdit(): Promise<void> {
  if (!canWriteDevice.value) {
    ElMessage.warning('当前凭证没有设备写权限，无法修改设备')
    return
  }
  deviceForm.name = deviceForm.name.trim()
  busy.value = true
  const saved = await saveDevice()
  busy.value = false
  if (!saved) return
  deviceEditing.value = false
  deviceGuard.markClean()
  await loadDeviceList()
  const fresh = devices.value.find((d) => d.id === saved.id)
  if (fresh) createdDevice.value = fresh
  ElMessage.success(`设备「${createdDevice.value?.name ?? saved.id}」已更新`)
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
  // 设备可能刚被就地改过（总线 / 协议 / 地址）：列表里的旧快照必须换成最新的，
  // 否则点位表单会继续继承改之前的总线与协议。
  const index = pointDevices.value.findIndex((item) => item.id === device.id)
  pointDevices.value = index >= 0
    ? pointDevices.value.map((item, i) => (i === index ? device : item))
    : [...pointDevices.value, device]
  allDevices.value = false
  selectedDevice.value = device.id
  // 设备就绪即成为会话目标：建完直接去「点位读写 / 采集诊断」不必再选一遍
  if (device.id !== sessionDevice.value) sessionDevice.value = device.id
  await loadPoints()
  const sameOwner = pointFormOwner.value === device.id
  pointFormOwner.value = device.id
  if (sameOwner && pointGuard.isDirty()) return
  openCreate()
  // openCreate 不填从站地址：沿用设备自身的从站号（表计取通信地址）。
  pointForm.slave_id = device.slave_id ?? (Number(device.address) || 1)
  pointGuard.markClean()
}

/** 回到空白录入态：从站地址沿用设备自身的从站号（表计取通信地址）。 */
function backToCreateForm(): void {
  openCreate()
  pointForm.slave_id = createdDevice.value?.slave_id ?? (Number(createdDevice.value?.address) || 1)
  pointGuard.markClean()
}

/**
 * 点位段：创建 / 编辑点位（提交体与「点位管理」完全一致），成功后回到空白表单继续录入。
 *
 * 编辑走同一个 `submitPoint()`：`formMode` 由 `openEdit` 置为 edit，提交体与校验不变。
 */
async function handleAddPoint(): Promise<{ id: string; device: string; bus: string } | null> {
  const editing = formMode.value === 'edit'
  const saved = await submitPoint()
  if (!saved) return null
  await loadPoints()
  backToCreateForm()
  // 刚保存的点位即会话点位：进「点位读写」时已选中它
  if (saved.id !== sessionPoint.value) sessionPoint.value = saved.id
  ElMessage.success(editing ? `点位「${saved.id}」已更新` : `点位「${saved.id}」已添加`)
  return saved
}

/** 点位行内「编辑」：把该行灌进同一个表单体（模型 / 校验 / 提交与点位页同源） */
function handleEditPoint(row: PointConfig): void {
  if (!canWritePoint.value) return
  openEdit(mapIdFields(row))
  // 刚回填的内容不算未保存：没改就离开不该弹确认
  pointGuard.markClean()
}

/** 点位行内「读一次」：单点实时读取，结果以提示给出（与点位页同一入口） */
function handleReadPoint(row: PointConfig): void {
  void readPoint({ id: row.id })
}

/** 点位行内「删除」：软删除 + 8 秒可撤销；删掉的正是表单正在编辑的行时回到录入态 */
async function handleRemovePoint(row: PointConfig): Promise<void> {
  if (!canWritePoint.value) return
  await removePoint(mapIdFields(row))
  await loadPoints()
  const gone = !points.value.some((item) => item.id === row.id)
  if (gone && sessionPoint.value === row.id) sessionPoint.value = ''
  if (formMode.value === 'edit' && pointForm.id === row.id && gone) {
    backToCreateForm()
  }
}

async function onWizardBatchSubmitted(): Promise<void> {
  await loadPoints()
}

/**
 * 扫描面板批量建点位完成后回填点位列表，并按网关实际结果给反馈。
 *
 * 批量导入接口只回整体状态，逐条成败要从重拉后的点位清单核对：提交了但清单里
 * 没有的 ID 就是没落库的那几条，必须点名，不能只报「已创建 N 个」。
 */
async function onScanPointsCreated(drafts: PointConfig[]): Promise<void> {
  await loadPoints()
  const present = new Set(points.value.map((point) => point.id))
  const missing = drafts.filter((draft) => !present.has(draft.id))
  if (!missing.length) {
    ElMessage.success(`已为设备「${activeDeviceName.value}」批量创建 ${drafts.length} 个点位`)
    return
  }
  ElMessage.warning(
    `成功 ${drafts.length - missing.length} 个，失败 ${missing.length} 个：` +
    `${missing.slice(0, 3).map((draft) => draft.id).join('、')} 未出现在网关点位清单中，请到「点位管理」核对`,
  )
}

/** 附加 · 上行转发：不再自带表单，直达「运行参数 › MQTT」分节（同一份 MqttConfigTab） */
function goMqttSection(): void {
  void router.push(mqttConfigSectionLink())
}

/** 附加 · 验证采集：执行抽样读取 */
function handleVerify() {
  return verify(points.value)
}

/**
 * 完成：不再直接跳走，改为在本页给出任务链的下一步。
 *
 * 建站链路是「配点位 → 验证采集 → 配上行 → 验证转发」，本页只覆盖前两段。
 * 原来点完成就跳设备清单，用户容易以为整条链路已经走完，上行没配就以为数据已经通了。
 * 下一步全部是既有深链，不在本页再搬一套上行表单。
 */
const finished = ref(false)
const finishSummary = computed(() => {
  const bus = createdDevice.value?.bus || busPick.value || '—'
  const verify = verifyFailed.value ? '采集验证有失败项（见上方结论）' : '采集验证已通过'
  return `总线 ${bus} · 设备 ${activeDeviceName.value} · 点位 ${points.value.length} 个 · ${verify}`
})

function finish(): void {
  finished.value = true
  ElMessage.success('接入已完成：下方是下一步（配置上行 / 验证转发）')
}

function goUplinkTester(): void {
  void router.push(uplinkTesterLink())
}

function goDeviceList(): void {
  void router.push(devicesLink())
}

/**
 * 「就地建设备」入口带来的一次性预填（onb_bus / onb_slave / onb_name）。
 *
 * 只读一次：总线段选中该端口（存在时），设备表单带上总线、从站地址与建议设备名。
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
  const rawName = route.query[QUERY_KEYS.onboardingName]
  const deviceName = Array.isArray(rawName) ? rawName[0] : rawName
  if (typeof deviceName === 'string' && deviceName) deviceForm.name = deviceName
}

onMounted(async () => {
  const busesLoaded = loadBuses()
  loadDeviceTemplates()
  loadDeviceBuses()
  // 预填要基于真实总线列表（端口是否存在决定是否选中），等读取完成再套用
  await busesLoaded
  applyOnboardingPrefill()
})
</script>

<style scoped>
/*
 * 宽屏两列：左列放前置（① 总线 + ② 设备），右列放最长的 ③ 点位，
 * 页头与两个附加区通栏——配点位时不用为了看设备参数把整页滚上滚下。
 *
 * 用容器查询而不是视口断点：真正决定能不能并排的是内容区宽度（侧栏折叠、页签导航
 * 横排、检查器开合都会改变它），视口 1440 时内容区可能只有 1000px 出头。
 */
.wz-shell { container-type: inline-size; container-name: wz; }
.wz { padding: 16px; max-width: 1560px; }
.section-card { margin-bottom: 16px; }
@container wz (min-width: 1100px) {
  .wz {
    display: grid;
    grid-template-columns: minmax(0, 5fr) minmax(0, 7fr);
    column-gap: 16px;
    align-items: start;
  }
  .wz-head, .wz-extra { grid-column: 1 / -1; }
  .wz-upstream { grid-column: 1; }
  /* 与左列两段并排：跨两行保证它从第一段顶部开始，而不是被设备段挤下去 */
  .wz-points { grid-column: 2; grid-row: 2 / span 2; }
}
.seg-desc { margin-left: 8px; font-size: 0.75rem; color: var(--text-secondary); }
.seg-placeholder { margin-bottom: 12px; }
.info-line { margin-bottom: 16px; }
.permission-tip { margin-bottom: 16px; }
.source-switch { margin-bottom: 18px; }
.field-hint { font-size: 0.75rem; color: var(--text-secondary); line-height: 1.5; margin-top: 2px; }
.seg-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--el-border-color-lighter); }
.seg-done { font-size: 0.75rem; color: var(--text-success); }
.finish-summary { margin-right: auto; font-size: 0.75rem; color: var(--text-secondary); }
.seg-hint { font-size: 0.75rem; color: var(--text-secondary); }
</style>
