<template>
  <div class="wz">
    <el-card shadow="never" class="section-card">
      <template #header>
        <SectionHeader title="部署向导" icon="MagicStick">
          <template #extra>
            <el-button :icon="Refresh" :loading="reloading" @click="reloadAll">重新读取网关状态</el-button>
          </template>
        </SectionHeader>
      </template>
      <el-alert
        type="warning"
        :closable="false"
        show-icon
        title="本向导的每一步都会真实写入网关配置"
        :description="writeCapabilityHint"
      />
    </el-card>

    <el-steps :active="step" align-center finish-status="success" style="margin-bottom: 24px">
      <el-step v-for="s in STEPS" :key="s.title" :title="s.title" :description="s.desc" />
    </el-steps>

    <el-card shadow="never" class="section-card">
      <template #header>
        <strong>步骤 {{ step + 1 }}: {{ STEPS[step]?.title }}</strong>
      </template>

      <!-- 各步骤的渲染与局部交互都在子组件里；状态与流程编排留在本组件 -->
      <div class="step-content">
        <WizardStepBus
          v-if="step === 0"
          v-model:bus-pick="busPick"
          v-model:show-new-bus="showNewBus"
          v-model:new-bus="newBus"
          :buses="buses"
          :adding-bus="addingBus"
          :can-create-bus="canWriteConfig"
          @add-bus="addBus"
        />
        <WizardStepDevice
          v-else-if="step === 1"
          v-model:device-form="deviceForm"
          :selected-bus="selectedBus"
          :templates="templates"
          :devices="devices"
          :can-create-device="canWriteDevice"
          :can-create-template="canWriteConfig"
          @open-new-template="openNewTemplate"
          @choose-existing="onChooseExistingDevice"
        />
        <WizardStepPoints
          v-else-if="step === 2"
          v-model:manual="manual"
          :device-name="activeDeviceName"
          :selected-bus="activeBus"
          :device-address="createdDevice?.address"
          :device-id="createdDevice?.id"
          :devices="devices"
          :points="points"
          :loading-points="loadingPoints"
          :adding-point="addingPoint"
          :can-add-point="canWritePoint"
          @add-point="handleAddPoint"
          @batch-submitted="onWizardBatchSubmitted"
        />
        <WizardStepUplink
          v-else-if="step === 3"
          v-model:uplink-form="uplinkForm"
          :can-save="canWriteConfig"
        />
        <WizardStepVerify
          v-else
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
      </div>

      <div class="step-actions">
        <el-button @click="prev" :disabled="step === 0 || busy">上一步</el-button>
        <el-button v-if="step < STEPS.length - 1" type="primary" :loading="busy" @click="next">
          {{ nextLabel }}
        </el-button>
        <el-button v-else type="success" @click="finish" :disabled="!verified">完成</el-button>
      </div>
    </el-card>

    <!-- 就地新建模板 -->
    <WizardNewTemplateDialog
      v-model="showNewTemplate"
      v-model:form="newTemplate"
      :saving="savingTemplate"
      @save="saveNewTemplate"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * 部署向导（真实写入网关）
 *
 * 旧实现是一个纯前端演示：步骤清单来自 `@/mock/common/wizard`，表单值从不提交，
 * 第 5 步「采集测试」只是 `setTimeout(1500)` 后弹成功——用户以为配好了，网关其实一无所知。
 *
 * 现按真实链路串起来，每步都调用后端并立即生效：
 *  1. 总线：`GET /api/config` + `POST /api/config`（追加一条总线并热重载）
 *  2. 设备：`POST /api/devices`（模板必选）
 *  3. 点位：`POST /api/devices/:id/points`，列表用 `GET /api/devices/:id/points`
 *  4. 上行：`POST /api/config`（写 `mqtt` 分节：broker/topic/周期/QoS）
 *  5. 验证：逐点 `GET /api/points/:id/read`，失败项如实列出
 *
 * 关于「回滚」：每步是独立的真实写入，放弃向导不撤销已完成步骤（避免误删现场刚配好的
 * 设备）。失败时停在当前步并提示已生效的部分，用户可到对应页面修改或删除。
 *
 * 结构：5 个步骤各拆一个子组件（见 `./wizard/`），每步的状态与真实接口调用
 * 收在对应的 composable 里（useBusStep / useDeviceStep / usePointStep /
 * useUplinkStep / useVerifyStep）；本组件只保留步骤状态机与流程编排，
 * 子组件通过 v-model / props / emits 与本组件通信。
 */
import { computed, ref, watch, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { Refresh } from '@element-plus/icons-vue'
import SectionHeader from '@/components/SectionHeader.vue'
import WizardStepBus from './wizard/WizardStepBus.vue'
import WizardStepDevice from './wizard/WizardStepDevice.vue'
import WizardStepPoints from './wizard/WizardStepPoints.vue'
import WizardStepUplink from './wizard/WizardStepUplink.vue'
import WizardStepVerify from './wizard/WizardStepVerify.vue'
import WizardNewTemplateDialog from './wizard/WizardNewTemplateDialog.vue'
import { useBusStep } from './wizard/useBusStep'
import { useDeviceStep } from './wizard/useDeviceStep'
import { usePointStep } from './wizard/usePointStep'
import { useUplinkStep } from './wizard/useUplinkStep'
import { useVerifyStep } from './wizard/useVerifyStep'
import type { WizardStepMeta } from './wizard/types'
import { usePermission } from '@/composables/auth/usePermission'

const router = useRouter()
const { can } = usePermission()
const canWriteConfig = computed(() => can('config.write'))
const canWriteDevice = computed(() => can('device.write'))
const canWritePoint = computed(() => can('point.write'))

/** 按真实凭证能力说明哪些步骤会只读/跳过，避免现场点到最后一步才吃 403 */
const writeCapabilityHint = computed(() => {
  const missing: string[] = []
  if (!canWriteConfig.value) missing.push('新建总线/模板、保存上行')
  if (!canWriteDevice.value) missing.push('创建设备')
  if (!canWritePoint.value) missing.push('新增点位')
  if (!missing.length) {
    return '总线写入配置并热重载；设备、点位、上行转发各步成功后立即生效。中途退出时已完成的部分会保留，可到「设备清单」「点位管理」继续修改或删除。'
  }
  return `当前凭证缺少以下写权限：${missing.join('、')}。相关操作会隐藏或跳过；已有总线、设备与点位仍可读取，最终授权以后端为准。`
})

/** 无上行配置权限时，第 4 步只展示现状并直接进入验证，不发 config POST */
const uplinkReadOnly = computed(() => !canWriteConfig.value)
const nextLabel = computed(() => {
  if (step.value === 3 && uplinkReadOnly.value) return '跳过上行配置'
  return '下一步'
})

const STEPS: WizardStepMeta[] = [
  { title: '配置通信总线', desc: '选择或新建一条总线' },
  { title: '新增设备', desc: '名称、从站地址与设备模板' },
  { title: '配置点位', desc: '为设备添加至少一个点位' },
  { title: '配置上行转发', desc: 'MQTT 主通道地址与主题' },
  { title: '验证采集', desc: '抽样分批读取，确认数据可用' },
]

const step = ref(0)
const busy = ref(false)
const reloading = ref(false)

// 第 1 步：总线
const { buses, busPick, showNewBus, addingBus, newBus, selectedBus, loadBuses, addBus } = useBusStep()
// 第 2 步：设备与模板
const { templates, devices, deviceForm, createdDevice, showNewTemplate, savingTemplate, newTemplate, loadTemplates, loadDevices, chooseExistingDevice, createDev, openNewTemplate, saveNewTemplate } =
  useDeviceStep()
// 第 3 步：点位
const { points, loadingPoints, manual, addingPoint, loadPoints, addPoint } = usePointStep()
// 第 4 步：上行转发
const { uplinkForm, loadUplink, saveUplink } = useUplinkStep()
// 第 5 步：验证采集
const {
  verifying, verified, verifySummary, verifyFailed, readResults,
  progress, progressPercent, sampleLimit, batchSize, verify,
} = useVerifyStep()

const activeDeviceName = computed(() => createdDevice.value?.name || deviceForm.value.name || '—')
/** 已有设备可能属于另一条总线；点位协议与总线必须跟随设备，而不是第 1 步筛选值。 */
const activeBus = computed(() => {
  const device = createdDevice.value
  if (device?.bus && selectedBus.value?.port_name !== device.bus) {
    // 优先使用设备实际所在总线，CJT188 variant 等寻址参数不能沿用第 1 步的筛选总线。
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

async function reloadAll() {
  reloading.value = true
  try {
    await Promise.all([loadBuses(), loadTemplates(), loadDevices(), loadUplink()])
    ElMessage.success('已重新读取网关状态')
  } finally {
    reloading.value = false
  }
}

async function next() {
  if (step.value === 0) {
    if (!selectedBus.value) {
      ElMessage.warning(showNewBus.value ? '请先完成新增总线' : '请选择一条总线')
      return
    }
    step.value = 1
    return
  }
  if (step.value === 1) {
    if (!selectedBus.value) {
      ElMessage.warning('请先选择总线')
      step.value = 0
      return
    }
    if (deviceForm.value.source !== 'existing' && !canWriteDevice.value) {
      ElMessage.warning('当前凭证没有设备写权限，请选择已有设备或联系管理员')
      return
    }
    busy.value = true
    const ok = await createDev(selectedBus.value)
    if (ok) await loadPoints(createdDevice.value?.id)
    busy.value = false
    if (ok) step.value = 2
    return
  }
  if (step.value === 2) {
    if (!points.value.length) {
      ElMessage.warning('请至少添加一个点位，否则无法验证采集')
      return
    }
    step.value = 3
    return
  }
  if (step.value === 3 && uplinkReadOnly.value) {
    step.value = 4
    return
  }
  if (step.value === 3) {
    busy.value = true
    const ok = await saveUplink()
    busy.value = false
    if (ok) step.value = 4
  }
}

function prev() {
  if (step.value > 0) step.value--
}

/** 选择已有设备后立即加载点位；下一步仍会再次加载，避免使用过期列表。 */
async function onChooseExistingDevice(device: import('@/api/types').DeviceConfig): Promise<void> {
  chooseExistingDevice(device.id)
  await loadPoints(device.id)
}

/** 第 3 步：补录点位（设备、总线与从站地址取自主组件状态） */
function handleAddPoint() {
  const slaveId = createdDevice.value?.slave_id
    ?? (Number(createdDevice.value?.address) || deviceForm.value.slaveId)
  return addPoint(createdDevice.value, activeBus.value, slaveId)
}

// 切换设备/总线后，旧协议的 DI 不能留到新设备上；名称和数据类型保留。
watch(activeBus, () => {
  manual.value.address = ''
  manual.value.dataId = ''
})

async function onWizardBatchSubmitted(): Promise<void> {
  await loadPoints(createdDevice.value?.id)
}

/** 第 5 步：执行采集测试 */
function handleVerify() {
  return verify(points.value)
}

function finish() {
  ElMessage.success('接入流程完成：设备与点位已就绪，可到设备清单继续观察采集状态')
  router.push('/devices?tab=devices')
}

onMounted(() => {
  loadBuses()
  loadTemplates()
  loadDevices()
  loadUplink()
})
</script>

<style scoped>
.wz { padding: 16px; max-width: 1100px; }
.section-card { margin-bottom: 16px; }
.step-content { padding: 12px 0; }
.step-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--el-border-color-lighter); }
</style>
