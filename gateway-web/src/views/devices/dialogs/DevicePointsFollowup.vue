<template>
  <SideInspector
    :title="`配置点位 · ${deviceName}`"
    subtitle="设备已保存；总线与协议已继承，保存点位后自动回到空白表单，可继续添加下一个"
    @close="onClose"
  >
    <!-- 上下文没准备好时不能渲染表单：没有 el-form 实例时提交校验会被静默跳过 -->
    <el-alert
      v-if="loadError || contextError"
      type="error"
      :closable="false"
      show-icon
      :title="`无法准备点位表单：${loadError || contextError}`"
    >
      <el-button size="small" type="danger" plain @click="reload">重试</el-button>
      <el-button size="small" @click="goPointsPage">前往点位页</el-button>
    </el-alert>
    <el-skeleton v-else-if="!ready" :rows="6" />
    <PointsFormBody v-else />

    <template #footer>
      <el-button @click="onClose">完成</el-button>
      <el-button type="primary" :loading="submitting" :disabled="!ready" @click="onPointSaved">
        保存并继续
      </el-button>
    </template>
  </SideInspector>
</template>

<script setup lang="ts">
/**
 * 设备保存后的「续接点位」检查器。
 *
 * 背景：设备保存后原本只弹一条 5 秒通知、点按钮才跳到点位页，
 * 「总线 → 设备 → 点位」这条配置链在最后一跳断开。宽屏下改为在同一个右侧检查器里
 * 直接续接点位表单，设备列表始终留在左侧可对照。
 *
 * 复用而非新增：表单体是点位页同一个 PointsFormBody，数据层是同一个 usePoints；
 * 这里只负责「把目标设备钉死为刚保存的这台」并提供表单上下文。
 * 窄屏（检查器不可用）不走本组件，仍由 DeviceList 保持「通知 + 跳转」。
 */
import { provide, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { usePoints } from '@/composables/devices/usePoints'
import { useDialogDirtyGuard } from '@/composables/core/useDialogDirtyGuard'
import SideInspector from '@/views/layout/SideInspector.vue'
import PointsFormBody from '@/views/points/dialogs/PointsFormBody.vue'
import { pointFormContextKey } from '@/views/points/pointFormContext'
import { showNextStepNotification } from '@/utils/ui/nextStepNotification'
import { historyLink, pointsLink } from '@/router/links'

const props = defineProps<{ deviceId: string; deviceName: string }>()
const emit = defineEmits<{ close: [] }>()

const route = useRoute()
const router = useRouter()

const {
  devices, loadError, selectedDevice, allDevices,
  pointForm, pointFormRef, pointRules, formMode, submitting, showForm,
  currentBusVariant, formDeviceName, formDeviceId, currentDeviceName, northInterval,
  protocolLabel,
  loadDevices, openCreate, resetForm, submitPoint, readPoint,
} = usePoints()

// usePoints 挂载时会默认选中第一台设备：必须先占位，否则表单会继承到别的设备
selectedDevice.value = props.deviceId
allDevices.value = false

const ready = ref(false)
const contextError = ref('')

/**
 * 设备列表就绪后打开空白点位表单。
 *
 * openCreate 内部按 selectedDevice 预填总线/协议/采集周期，所以必须等列表到位；
 * 刚保存的设备若不在列表里（保存与刷新竞态）宁可报错，也不能让表单继承空总线。
 */
function tryOpen(): void {
  if (ready.value) return
  if (devices.value.length === 0) return
  if (!devices.value.some((d) => d.id === props.deviceId)) {
    contextError.value = '设备列表中未找到刚保存的设备，请重试'
    return
  }
  contextError.value = ''
  ready.value = true
  openCreate()
}
watch(devices, tryOpen, { immediate: true })

// 未保存修改守卫：与点位页同一口径（弹窗级 + 路由级 scope 桥接）
const formGuard = useDialogDirtyGuard(showForm, () => pointForm, { scope: route.path })

/**
 * 提交点位：成功后不关检查器，回到空白表单继续配置下一个。
 *
 * 提交后 showForm 会被置回 true（submitPoint 关闭 → openCreate 重开），
 * 守卫不会因「值没变」重新取基线，因此显式 markClean。
 */
async function onPointSaved(): Promise<{ id: string; device: string; bus: string } | null> {
  const draftName = pointForm.name
  const saved = await submitPoint()
  if (!saved) return null
  showNextStepNotification({
    title: '点位已保存',
    message: `「${draftName || saved.id}」已保存，可立即读取一次验证通信，或查看历史数据。`,
    actions: [
      { label: '读取验证', onClick: () => void readPoint({ id: saved.id }) },
      {
        label: '查看历史',
        primary: false,
        onClick: () => void router.push(historyLink({ device: saved.device, bus: saved.bus, point: saved.id })),
      },
    ],
  })
  openCreate()
  formGuard.markClean()
  return saved
}

provide(pointFormContextKey, {
  pointForm, pointRules, pointFormRef, formMode, submitting, showForm,
  currentDeviceName, formDeviceName, formDeviceId, currentBusVariant, northInterval, protocolLabel,
  formGuard,
  submitPoint: onPointSaved,
  resetForm,
})

function reload(): void {
  contextError.value = ''
  void loadDevices()
}

function goPointsPage(): void {
  void router.push(pointsLink({ device: props.deviceId }))
}

async function onClose(): Promise<void> {
  if (!(await formGuard.confirmClose())) return
  showForm.value = false
  emit('close')
}

/** 供父组件在打开设备表单前调用：点位表单有未保存修改时先确认，避免被静默顶掉 */
async function confirmClose(): Promise<boolean> {
  return formGuard.confirmClose()
}

defineExpose({ confirmClose })
</script>
