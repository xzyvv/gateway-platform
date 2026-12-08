<template>
  <el-drawer
    :model-value="modelValue"
    title="修改设备总线 / 协议"
    size="520px"
    append-to-body
    destroy-on-close
    :before-close="guard.beforeClose"
    @update:model-value="onModelValue"
  >
    <el-alert
      type="info"
      :closable="false"
      show-icon
      class="drawer-tip"
      title="总线与协议属于设备"
      description="点位只能继承所属设备的总线与协议；这里保存的是设备本身，保存后点位表单会按新设备重新继承。已保存过的点位需重新保存一次才会跟随新总线。"
    />
    <DeviceForm v-if="ready" />
    <template #footer>
      <el-button :disabled="saving" @click="guard.close()">取消</el-button>
      <el-button type="primary" :loading="saving" @click="save">保存设备修改</el-button>
    </template>
  </el-drawer>
</template>

<script setup lang="ts">
/**
 * 就地改设备总线 / 协议的抽屉（设备表单体的第三种壳层）。
 *
 * 点位表单里的总线与协议是继承来的，改它们必须改设备。原来点位页只能给一个
 * 「去修改总线」深链跳到设备清单，用户要记住设备名再搜一遍；这里把同一份
 * `DeviceForm` 放进抽屉，保存后由调用方重刷点位表单的继承字段，不离开当前页。
 *
 * 表单模型 / 校验 / 提交全部走 `useDevices`（与设备清单同一套），本组件只负责
 * 「打开时按设备 ID 回填、保存成功后通知调用方」。
 */
import { computed, nextTick, provide, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import { useDevices } from '@/composables/devices/useDevices'
import type { BusOption } from '@/components/industrial/BusSelect.vue'
import DeviceForm from './DeviceForm.vue'
import { deviceFormContextKey } from '../deviceFormContext'

const props = defineProps<{
  modelValue: boolean
  /** 待编辑的设备 ID；打开时按它回填最新配置 */
  deviceId: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  /** 保存成功：带上设备 ID，调用方据此重刷继承字段 */
  saved: [deviceId: string]
}>()

const visible = computed({
  get: () => props.modelValue,
  set: (value: boolean) => emit('update:modelValue', value),
})

const {
  devices, saving, form, formRef, rules,
  templates, templatesLoading, templateLoadError,
  buses, busesLoading, busLoadError,
  protocolLabel, protocolAddressPlaceholder, applyTemplateProtocol,
  loadDevices, loadTemplates, loadBuses, editDevice, saveDevice,
} = useDevices()

/** 总线选项：与「设备清单」同一口径（label 用 port_name，协议名放右侧 meta） */
const busSelectOptions = computed<BusOption[]>(() =>
  buses.value.map((bus) => ({
    label: bus.port_name,
    value: bus.port_name,
    meta: protocolLabel[bus.protocol] || bus.protocol,
  })),
)

provide(deviceFormContextKey, {
  form, formRef, rules,
  templates, templatesLoading, templateLoadError, reloadTemplates: loadTemplates,
  busSelectOptions, busesLoading, busLoadError, reloadBuses: loadBuses,
  protocolLabel, protocolAddressPlaceholder, applyTemplateProtocol,
})

const route = useRoute()
// scope 桥接路由级脏表：抽屉开着改了一半就切 Hub 页签 / 跳路由，同样会被拦下确认，
// 不再只有「关抽屉」这一层守卫（与 PointList / 工作台同一口径）
const guard = useDialogDirtyGuard(visible, () => ({ ...form, tags: [...form.tags] }), { scope: route.path })

/** 设备行与模板 / 总线选项都就绪后才渲染表单，避免用旧选项回填 */
const ready = ref(false)

function onModelValue(value: boolean): void {
  visible.value = value
}

watch(visible, async (open) => {
  if (!open) {
    ready.value = false
    return
  }
  ready.value = false
  // 设备可能已在别处被改过：按最新列表回填，不信任调用方手里的旧行
  await loadDevices()
  const row = devices.value.find((device) => device.id === props.deviceId)
  if (!row) {
    ElMessage.warning('网关中已找不到该设备，可能已被删除')
    visible.value = false
    return
  }
  editDevice(row)
  // 模板 / 总线选项同样取最新；协议按模板纠正（与设备清单打开编辑同一口径）
  await Promise.all([loadTemplates(), loadBuses()])
  if (form.template) applyTemplateProtocol(form.template)
  ready.value = true
  await nextTick()
  // 表单是异步回填的：填完再取基线，避免「刚读到配置就被判成未保存修改」
  guard.markClean()
}, { immediate: true })

async function save(): Promise<void> {
  const saved = await saveDevice()
  if (!saved) return
  ElMessage.success(`设备「${saved.id}」的总线 / 协议已更新`)
  emit('saved', saved.id)
  visible.value = false
}
</script>

<style scoped>
.drawer-tip { margin-bottom: 12px; }
</style>
