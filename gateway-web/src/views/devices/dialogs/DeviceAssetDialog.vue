<script setup lang="ts">
/**
 * 设备资产信息的窄屏弹窗外壳。
 *
 * 数据加载、保存和表单都由 DeviceAssetPanel 承载，宽屏第三栏复用同一份实现；
 * 这里只负责开关与标题。打开时才挂载面板，避免关闭状态下拉取资产。
 */
import DeviceAssetPanel from './DeviceAssetPanel.vue'

defineProps<{
  /** 弹窗可见性 */
  modelValue: boolean
  /** 当前操作的设备 ID（空串表示未选中） */
  deviceId: string
  /** 是否具备写权限（device.write） */
  canWrite: boolean
}>()

const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>()

function close(): void {
  emit('update:modelValue', false)
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    :title="`资产信息 · ${deviceId}`"
    width="560px"
    :close-on-click-modal="false"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <DeviceAssetPanel
      v-if="modelValue"
      :device-id="deviceId"
      :can-write="canWrite"
      @close="close"
      @saved="close"
    />
  </el-dialog>
</template>
