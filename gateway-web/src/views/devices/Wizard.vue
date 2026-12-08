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
        @save-bus-params="saveBusParams"
        @change-protocol="changeBusProtocol"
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
        <el-descriptions-item v-if="selectedBusFrame" label="帧格式">{{ selectedBusFrame }}</el-descriptions-item>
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
          <!-- H3：编辑态动作条与「设备清单」弹窗、「点位页编辑壳」共用 DeviceFormActions，
               三处宿主的取消 / 测试连接 / 保存行为不再各写一遍 -->
          <DeviceFormActions
            :saving="busy"
            :testing-conn="testingConn"
            :busy="busy"
            :save-disabled="!canWriteDevice"
            save-label="保存设备修改"
            @cancel="cancelEditDevice"
            @test="testDeviceConn"
            @save="submitDevice"
          />
        </template>
        <template v-else>
          <!-- 只在表单体挂载时给出：选「已有设备」时表单不渲染，探测没有可校验的输入 -->
          <el-button
            v-if="deviceSource === 'create'"
            :loading="testingConn"
            :disabled="busy"
            @click="testDeviceConn"
          >
            <el-icon><Connection /></el-icon> 测试连接
          </el-button>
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
      <template v-else>
        <el-descriptions :column="3" border size="small" class="info-line">
          <el-descriptions-item label="设备">{{ activeDeviceName }}</el-descriptions-item>
          <el-descriptions-item label="总线">{{ activeBus?.port_name }}</el-descriptions-item>
          <el-descriptions-item label="设备地址">{{ createdDevice.address }}</el-descriptions-item>
        </el-descriptions>
        <!-- 设备级字节序「整批统一」：本页是唯一可写入口（选择只预览影响范围，二次确认后
             立即写入网关）；「运行参数 › 通信参数」已改只读展示并指回这里。点位级字节序仍在点位表单里。
             覆盖范围含模板展开点位：写设备级 byte_order，不把展开点位物化进 config.points。 -->
        <div class="byte-order-bar">
          <span class="bar-label">设备级字节序</span>
          <el-select
            :model-value="byteOrderDraft"
            size="small"
            class="bar-select"
            placeholder="选择字节序"
            aria-label="设备级字节序"
            :disabled="!canWritePoint"
            @change="previewByteOrder"
          >
            <el-option v-for="b in BYTE_ORDERS" :key="b.value" :label="b.label" :value="b.value" />
          </el-select>
          <span class="field-hint">{{ byteOrderImpact }}</span>
          <el-button
            size="small"
            type="primary"
            :loading="applyingByteOrder"
            :disabled="!canWritePoint || !byteOrderPlan || (!byteOrderPlan.points.length && !byteOrderPlan.expandedTotal)"
            @click="applyByteOrder"
          >应用到该设备全部点位</el-button>
        </div>
        <!-- 点位段只传目标设备：表单 / 批量 / 扫描 / 复制 / 工具 / 导入 / 脏守卫都是点位工作区那一套 -->
        <PointWorkspace
          ref="workspaceRef"
          :device-id="createdDevice.id"
          :device-name="activeDeviceName"
          :device="createdDevice"
          :request-device-bus-edit="startEditDevice"
          @saved="onPointSaved"
          @points-changed="onPointsChanged"
        />
      </template>
    </el-card>

    <!-- 以下为附加区：不再是主流程的门控步骤，能力保持不变 -->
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
        <!-- 上行入口常驻：原「附加 · 上行转发」整张卡片只有一个跳转按钮，已并到这里；
             现在点它是在本页展开下方的上行表单，不再跳到配置管理 -->
        <span v-if="finished" class="finish-summary">接入已完成：{{ finishSummary }}</span>
        <el-button @click="openUplinkSection">配置上行（MQTT）</el-button>
        <span v-if="!canWriteConfig" class="seg-hint">当前凭证没有 config.write，下方上行表单只能查看</span>
        <el-button v-if="finished && uplinkSectionRef?.canTestUplink" @click="openTester">验证转发</el-button>
        <el-button v-if="!finished" type="success" :disabled="!verified" @click="finish">完成</el-button>
        <el-button v-else type="primary" @click="goDeviceList">回到设备清单</el-button>
      </div>
    </el-card>

    <!-- 附加 · 上行转发：表单体、保存语义与上行测试抽屉都在子组件里（复用运行参数同一份实现） -->
    <WizardUplinkSection ref="uplinkSectionRef" :can-write-config="canWriteConfig" />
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
 *  - 上行转发同样降为附加区（`WizardUplinkSection`）：MQTT 表单直接复用「运行参数 › MQTT」
 *    那一份组件，保存也复用 `useConfigActions`（后端校验 + 二次确认 + 脏守卫），
 *    工作台不自带第二套实现。
 *
 * 真实链路不变，每一段都调用后端并立即生效：
 *  1. 总线：`GET /api/config` + `POST /api/config`（追加一条总线并热重载）
 *  2. 设备：`POST /api/devices`（模板必选）
 *  3. 点位：`POST /api/devices/:id/points`，列表用 `GET /api/devices/:id/points`
 *  4. 验证：逐点 `GET /api/points/:id/read`，失败项如实列出
 *  5. 上行：整份配置 `POST /api/config`（保存前先对齐网关最新配置，见 WizardUplinkSection）
 *
 * 关于「回滚」：每段是独立的真实写入，放弃工作台不撤销已完成部分（避免误删现场刚配好的
 * 设备）。失败时停在当前段并提示已生效的部分，用户可到对应页面修改或删除。
 *
 * 设备表单与点位表单都不自带第二套实现：设备段复用「设备清单」的 `useDevices` + `DeviceForm`，
 * 点位段直接渲染「点位工作区」（`PointWorkspace`），本页只传目标设备——表单、批量、扫描、
 * 复制、工具、导入与未保存守卫都由工作区提供，验证采集与完成摘要读它暴露的点位清单。
 */
import { computed, provide, ref, onMounted, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { Connection, Refresh } from '@element-plus/icons-vue'
import SectionHeader from '@/components/SectionHeader.vue'
import WizardStepBus from './wizard/WizardStepBus.vue'
import WizardStepVerify from './wizard/WizardStepVerify.vue'
import WizardUplinkSection from './wizard/WizardUplinkSection.vue'
import { useBusStep } from './wizard/useBusStep'
import { useVerifyStep } from './wizard/useVerifyStep'
import { usePermission } from '@/composables/auth/usePermission'
import PointWorkspace from '@/views/points/PointWorkspace.vue'
import { useDevices } from '@/composables/devices/useDevices'
import { busFrameText } from '@/composables/devices/useDevices/options'
import DeviceForm from '@/views/devices/dialogs/DeviceForm.vue'
import DeviceFormActions from '@/views/devices/dialogs/DeviceFormActions.vue'
import { deviceFormContextKey } from '@/views/devices/deviceFormContext'
import { QUERY_KEYS, devicesLink } from '@/router/links'
import { useSharedDebugTarget } from '@/composables/acquisition/useDebugTargets'
import { useSharedPointTarget } from '@/composables/acquisition/useObjectSession'
import { batchEditPoints, getTemplateExpandedCount } from '@/api/acquisition/points'
import { updateDevice } from '@/api/acquisition/devices'
import { getConfig } from '@/api/uplink/config'
import { BYTE_ORDERS } from '@/composables/devices/decodeParams'
import { confirmAction } from '@/utils/ui/confirm'
import type { BusOption } from '@/components/industrial/BusSelect.vue'
import type { DeviceConfig, PointConfig } from '@/api/types'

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
const { buses, busPick, showNewBus, addingBus, newBus, selectedBus, savingBusParams, loadBuses, addBus, saveBusParams, changeBusProtocol } = useBusStep()
// ② 设备（复用「设备清单」同一份表单、校验、就地建总线/模板与提交）
const {
  devices, form: deviceForm, formRef: deviceFormRef, rules: deviceRules,
  templates, templatesLoading, templateLoadError,
  buses: deviceBuses, busesLoading, busLoadError,
  protocolLabel: deviceProtocolLabel, protocolAddressPlaceholder, applyTemplateProtocol,
  loadDevices: loadDeviceList, loadTemplates: loadDeviceTemplates, loadBuses: loadDeviceBuses,
  editDevice, resetForm: resetDeviceForm, saveDevice,
  testingConn, testDeviceConn,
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
// ③ 点位：表单 / 批量 / 扫描 / 复制 / 工具 / 导入 / 脏守卫全部由点位工作区提供，
// 本页只传目标设备；验证采集与完成摘要读工作区暴露的点位清单
const workspaceRef = ref<InstanceType<typeof PointWorkspace> | null>(null)
const points = computed<PointConfig[]>(() => workspaceRef.value?.points ?? [])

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

/** 设备段的串口帧格式回显：网络类协议没有帧格式，不占一格 */
const selectedBusFrame = computed(() => (selectedBus.value ? busFrameText(selectedBus.value) : ''))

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
    markDeviceReady()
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
    markDeviceReady()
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
    markDeviceReady()
    return
  }
  const targetId = deviceForm.id
  if (!targetId) return
  await loadDeviceList()
  const hit = devices.value.find((d) => d.id === targetId)
  if (!hit) return
  createdDevice.value = hit
  ElMessage.warning(`网关中已存在设备「${hit.name}」（${hit.id}），已沿用现有设备继续`)
  markDeviceReady()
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
  markDeviceReady()
}

/**
 * 设备就绪：把会话目标钉到这台设备上。
 *
 * 点位段本身由点位工作区接管（它自己会按目标设备拉清单、开空白表单、按最新设备重刷继承字段），
 * 本页只剩「设备就绪即成为会话目标」这一件事：建完直接去「点位读写 / 采集诊断」不必再选一遍。
 */
function markDeviceReady(): void {
  const device = createdDevice.value
  if (!device) return
  if (device.id !== sessionDevice.value) sessionDevice.value = device.id
}

/** 点位工作区保存成功：刚保存的点位即会话点位，进「点位读写」时已选中它 */
function onPointSaved(saved: { id: string; device: string; bus: string }): void {
  if (saved.id !== sessionPoint.value) sessionPoint.value = saved.id
}

/** 点位清单已变化：会话点位若已不在清单里（被删除）就清空，避免别页按已删除的 ID 读写 */
function onPointsChanged(): void {
  if (sessionPoint.value && !points.value.some((point) => point.id === sessionPoint.value)) {
    sessionPoint.value = ''
  }
}

/** 附加 · 验证采集：执行抽样读取 */
function handleVerify() {
  return verify(points.value)
}

/**
 * 完成：不再直接跳走，改为在本页给出任务链的下一步。
 *
 * 建站链路是「配点位 → 验证采集 → 配上行 → 验证转发」，前两段在本页主流程，
 * 后两段在本页附加区（上行表单内嵌 + 上行测试抽屉），整条链路不再跨 Hub。
 * 原来点完成就跳设备清单，用户容易以为整条链路已经走完，上行没配就以为数据已经通了。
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

function goDeviceList(): void {
  void router.push(devicesLink())
}

/**
 * 设备级字节序「整批统一」：本页是唯一可写入口。
 *
 * 选择只做影响范围预览，二次确认后立即写入网关；「运行参数 › 通信参数」已改只读展示并指回这里。
 * 写入分两路、口径不同，必须分开报错：
 *  1. **显式点位**（`GET /api/config` 的 points 按 `device_id` 过滤）——逐条写自己的 `byte_order`；
 *  2. **模板展开点位**——不物化进 `config.points`，写**设备级** `byte_order`（展开时优先于模板默认）。
 * 展开数量只能由后端算，走只读端点 `GET /api/point-tools/template-expanded`。
 */
const byteOrderDraft = ref('')
interface ByteOrderPlan {
  value: string
  /** 显式点位：逐条写自己的 byte_order；overridden = 其中已单独设置、会被覆盖的个数 */
  points: PointConfig[]
  overridden: number
  /** 模板展开点位数量（只读端点返回）；expandedOk=false 时无意义 */
  expandedTotal: number
  expandedOk: boolean
  expandedError: string | null
}
const byteOrderPlan = ref<ByteOrderPlan | null>(null)
const applyingByteOrder = ref(false)

const byteOrderImpact = computed(() => {
  const plan = byteOrderPlan.value
  if (!plan) return '选择字节序后显示影响范围；确认后立即写入网关'
  const explicit = plan.points.length
  const overridden = `其中 ${plan.overridden} 个已单独设置字节序（会被覆盖）`
  if (!plan.expandedOk) {
    return `将影响显式 ${explicit} 个点位，${overridden}；模板展开点位数量读取失败（${plan.expandedError ?? '未知原因'}）`
  }
  if (!explicit && !plan.expandedTotal) return '该设备没有可批量修改的点位'
  return `将影响显式 ${explicit} 个点位 + 模板展开 ${plan.expandedTotal} 个，${overridden}`
})

/** 换设备后上一台设备的预览与选择都不再成立 */
watch(createdDevice, () => {
  byteOrderDraft.value = ''
  byteOrderPlan.value = null
})

async function previewByteOrder(value: string): Promise<void> {
  const device = createdDevice.value
  if (!device || !value) {
    byteOrderDraft.value = ''
    byteOrderPlan.value = null
    return
  }
  byteOrderDraft.value = value
  const cfg = await getConfig()
  const list = (cfg.points ?? []).filter((p) => p.device_id === device.id)
  // 展开数量读取失败不能让整段预览失效：显式口径仍可用，展开侧按「未知」提示
  let expanded = { total: 0, expanded: true, error: null as string | null }
  try {
    expanded = await getTemplateExpandedCount(device.id)
  } catch (e) {
    expanded = { total: 0, expanded: false, error: e instanceof Error ? e.message : String(e) }
  }
  byteOrderPlan.value = {
    value,
    points: list,
    overridden: list.filter((p) => !!p.byte_order?.trim()).length,
    expandedTotal: expanded.total,
    expandedOk: expanded.expanded,
    expandedError: expanded.error,
  }
}

async function applyByteOrder(): Promise<void> {
  const plan = byteOrderPlan.value
  const device = createdDevice.value
  if (!plan || !device || applyingByteOrder.value) return
  if (!plan.points.length && !plan.expandedTotal) return
  const ok = await confirmAction({
    message: `将把设备「${activeDeviceName.value}」的字节序统一为 ${plan.value}：`
      + `显式 ${plan.points.length} 个点位逐条改写（其中 ${plan.overridden} 个已单独设置的会被覆盖），`
      + `模板展开 ${plan.expandedTotal} 个点位改由设备级字节序统一。确认后立即写入网关。`,
    title: '应用到该设备全部点位',
  })
  if (!ok) return
  applyingByteOrder.value = true
  try {
    // ① 设备级字节序：只影响模板展开点位（不物化展开点位）
    let deviceSaved = true
    try {
      await updateDevice(device.id, { ...device, byte_order: plan.value } as DeviceConfig)
      // 设备对象跟上网关最新值，避免后续整行 PUT 用旧值覆盖设备级字节序
      createdDevice.value = { ...device, byte_order: plan.value }
    } catch (e) {
      deviceSaved = false
      ElMessage.errorAction(e, '设备级字节序写入失败', '模板展开点位仍是旧字节序，请在设备上重试')
    }
    // ② 显式点位逐条写自己的 byte_order（保持既有优先级，不受设备级字段影响）
    let pointsSaved = true
    if (plan.points.length) {
      try {
        await batchEditPoints({
          add: [],
          update: plan.points.map((p) => ({ ...p, byte_order: plan.value })),
          delete: [],
        })
      } catch (e) {
        pointsSaved = false
        ElMessage.errorAction(e, '显式点位字节序批量写入失败', '批量接口不返回逐条结果，请在点位清单核对哪些点位未生效')
      }
    }
    if (deviceSaved && pointsSaved) {
      ElMessage.success(
        `已把设备「${activeDeviceName.value}」的字节序统一为 ${plan.value}`
        + `（显式 ${plan.points.length} 个 + 模板展开 ${plan.expandedTotal} 个）`,
      )
    }
    byteOrderDraft.value = ''
    byteOrderPlan.value = null
    // 点位清单按网关实际结果重拉：批量接口不返回逐条结果，写完必须让清单回到真实值
    await workspaceRef.value?.loadPoints()
  } finally {
    applyingByteOrder.value = false
  }
}

// ===== 附加 · 上行转发 =====
// 表单体、保存语义与上行测试抽屉都在 WizardUplinkSection 里；本页只负责把完成区的
// 「配置上行（MQTT）」/「验证转发」两个按钮接到它的页内动作上，不再跳到另外两个 Hub。
const uplinkSectionRef = ref<{
  openUplinkSection: () => void
  openTester: () => void
  canTestUplink: boolean
} | null>(null)

function openUplinkSection(): void {
  uplinkSectionRef.value?.openUplinkSection()
}

function openTester(): void {
  uplinkSectionRef.value?.openTester()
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
.byte-order-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 12px; }
.bar-label { font-size: 0.8125rem; font-weight: 600; }
.bar-select { width: 176px; }
.permission-tip { margin-bottom: 16px; }
.source-switch { margin-bottom: 18px; }
.field-hint { font-size: 0.75rem; color: var(--text-secondary); line-height: 1.5; margin-top: 2px; }
.seg-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--el-border-color-lighter); }
.seg-done { font-size: 0.75rem; color: var(--text-success); }
.finish-summary { margin-right: auto; font-size: 0.75rem; color: var(--text-secondary); }
.seg-hint { font-size: 0.75rem; color: var(--text-secondary); }
</style>
