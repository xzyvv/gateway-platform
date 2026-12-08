<template>
  <EditSurface
    v-model="showForm"
    title="在此建点"
    :subtitle="`继承设备「${formDeviceName}」的总线与协议`"
    width="620px"
    :guard="formGuard"
    :on-close="resetForm"
  >
    <!-- 地址图只知道总线 + 从站 + 地址，设备归属必须由用户确认：点位要继承设备的总线与协议 -->
    <el-form inline class="target">
      <el-form-item label="目标设备">
        <el-select
          v-model="targetDeviceId"
          placeholder="选择目标设备"
          aria-label="目标设备"
          style="width: 260px"
          no-data-text="该总线下暂无设备，请先新建设备"
          @change="applyDevice"
        >
          <el-option
            v-for="o in deviceOptions"
            :key="o.value"
            :label="o.label"
            :value="o.value"
          />
        </el-select>
      </el-form-item>
    </el-form>
    <PointsFormBody />
    <template #footer>
      <el-button @click="formGuard.close()">取消</el-button>
      <el-button type="primary" :loading="submitting" :disabled="!targetDeviceId" @click="onSubmit">创建</el-button>
    </template>
  </EditSurface>

  <!-- 与点位清单同一份就地改设备总线抽屉：表单里的总线/协议只能继承，缺入口时用户只能跳页重找设备 -->
  <DeviceEditDrawer
    v-if="deviceBusDrawerVisible"
    v-model="deviceBusDrawerVisible"
    :device-id="deviceBusEditId"
    @saved="refreshDeviceInheritance"
  />
</template>

<script setup lang="ts">
/**
 * 「在此建点」外壳（#21③：地址图空闲格 → 点位配置）。
 *
 * 表单体、校验与提交全部复用点位页那一份（usePoints + PointsFormBody），
 * 本组件只负责：按地址图那一格预填寻址参数（功能码 / 0 基偏移 / 从站地址）、
 * 让用户确认目标设备（点位必须继承设备的总线与协议）、以及把保存结果上抛。
 * 父组件用 v-if 控制挂载：只有真的点「在此建点」时才拉设备与表单模板。
 */
import { computed, provide, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { usePoints } from '@/composables/devices/usePoints'
import { modbusAddressOf } from '@/composables/devices/usePoints/modbusAddress'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import EditSurface from '@/components/EditSurface.vue'
import DeviceEditDrawer from '@/views/devices/dialogs/DeviceEditDrawer.vue'
import PointsFormBody from './PointsFormBody.vue'
import { pointFormContextKey } from '../pointFormContext'

/** 地址图那一格的寻址参数：都是「动作参数」，不进会话 */
export interface PointCreatePrefill {
  /** 目标总线：候选设备只列这条总线上的 */
  bus?: string
  /** 从站地址；地址图未选从站时为空 */
  slaveId?: number | null
  /** 0 基寄存器偏移（写入 pointForm.address_num） */
  addressNum?: number
  /** 读功能码（3/4/1/2），与地址图的寄存器类型一致 */
  functionCode?: number
}

const props = defineProps<{
  modelValue: boolean
  prefill?: PointCreatePrefill
}>()
const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  created: [saved: { id: string; device: string; bus: string }]
}>()

const {
  devices, allDevices, selectedDevice, currentDeviceName,
  pointForm, pointFormRef, pointRules, formMode, submitting, showForm,
  currentBusVariant, formDeviceName, formDeviceId, northInterval, protocolLabel,
  loadDevices, openCreate, resetForm, submitPoint, inheritFromDevice,
} = usePoints()

const route = useRoute()
const formGuard = useDialogDirtyGuard(showForm, () => pointForm, { scope: route.path })

/** 候选设备：地址图只知道总线，因此按总线筛；从站一致的那台排在最前由 prepare 预选 */
const deviceOptions = computed(() =>
  devices.value
    .filter((d) => !props.prefill?.bus || d.bus === props.prefill.bus)
    .map((d) => ({
      label: `${d.name} (${d.id})${d.slave_id != null ? ` · 从站 ${d.slave_id}` : ''}`,
      value: d.id,
    })),
)
const targetDeviceId = ref('')

/** 预填寻址参数：地址展示串必须与 function_code + address_num 联动（见 modbusAddress.ts） */
function applyPrefill(): void {
  const p = props.prefill
  if (!p) return
  if (p.functionCode != null) pointForm.function_code = p.functionCode
  if (p.addressNum != null) pointForm.address_num = p.addressNum
  if (p.slaveId != null) pointForm.slave_id = p.slaveId
  const derived = modbusAddressOf(pointForm.function_code, pointForm.address_num)
  if (derived) pointForm.address = derived
  // 预填不是用户输入：不能让守卫把它算成「未保存修改」
  formGuard.markClean()
}

/** 选定设备后按设备继承总线/协议/周期，再叠加地址图的寻址参数 */
function applyDevice(): void {
  if (!targetDeviceId.value) return
  allDevices.value = false
  selectedDevice.value = targetDeviceId.value
  openCreate()
  applyPrefill()
}

async function prepare(): Promise<void> {
  await loadDevices()
  const candidates = devices.value.filter((d) => !props.prefill?.bus || d.bus === props.prefill.bus)
  const preferred =
    candidates.find((d) => props.prefill?.slaveId != null && d.slave_id === props.prefill.slaveId) ??
    candidates[0]
  targetDeviceId.value = preferred?.id ?? ''
  applyDevice()
}

watch(() => props.modelValue, (open) => {
  if (open && !showForm.value) void prepare()
}, { immediate: true })

// 表单关闭后把父组件的开关一起关掉（父组件用 v-if 控制挂载）
watch(showForm, (open) => {
  if (!open) emit('update:modelValue', false)
})

async function onSubmit(): Promise<{ id: string; device: string; bus: string } | null> {
  const saved = await submitPoint()
  if (!saved) return null
  emit('created', saved)
  return saved
}

/** 表单里「修改设备总线」的就地入口：目标设备就是上面选中的那台 */
const deviceBusDrawerVisible = ref(false)
const deviceBusEditId = ref('')

function requestDeviceBusEdit(): void {
  if (!targetDeviceId.value) return
  deviceBusEditId.value = targetDeviceId.value
  deviceBusDrawerVisible.value = true
}

/** 设备总线 / 协议改完：重拉设备并只重刷继承字段，不动用户已填的地址与名称 */
async function refreshDeviceInheritance(): Promise<void> {
  await loadDevices()
  inheritFromDevice()
}

provide(pointFormContextKey, {
  pointForm, pointRules, pointFormRef, formMode, submitting, showForm,
  currentDeviceName, currentBusVariant, formDeviceName, formDeviceId, northInterval, protocolLabel,
  formGuard,
  requestDeviceBusEdit,
  refreshDeviceInheritance,
  submitPoint: onSubmit,
  resetForm,
})
</script>

<style scoped>
.target { margin-bottom: 4px; }
</style>
