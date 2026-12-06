<template>
  <div>
    <el-skeleton v-if="loading" :rows="5" animated />
    <DeviceAssetForm v-else-if="cur" :asset="cur" />
    <template v-if="cur && !loading">
      <div class="asset-actions">
        <el-button @click="emit('close')">取消</el-button>
        <el-button type="primary" :loading="saving" :disabled="!canWrite" @click="save">保存</el-button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * 设备资产的常驻面板内容（第三栏）。
 * 数据加载与保存和窄屏弹窗保持同一口径；成功后通过 saved 通知宿主页关闭检查器。
 */
import { ref, watch } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { getAssetView, upsertAssetView, type DeviceAssetView } from '@/api/acquisition/deviceOps'
import { extractErrorMessage } from '@/utils/error/errorHandler'
import DeviceAssetForm from './DeviceAssetForm.vue'

const props = defineProps<{
  deviceId: string
  canWrite: boolean
}>()
const emit = defineEmits<{
  close: []
  saved: []
}>()

const loading = ref(false)
const saving = ref(false)
const cur = ref<DeviceAssetView | null>(null)

function emptyAsset(deviceId: string): DeviceAssetView {
  return {
    deviceId,
    assetNo: '',
    vendor: '',
    model: '',
    location: '',
    owner: '',
    purchasedAt: '',
    calibratedAt: '',
    tags: [],
  }
}

/** 请求序号：设备快速切换时，旧设备的慢响应不能覆盖当前设备表单。 */
let loadSeq = 0

watch(
  () => props.deviceId,
  async (deviceId) => {
    const seq = ++loadSeq
    if (!deviceId) {
      cur.value = null
      return
    }
    loading.value = true
    cur.value = null
    try {
      const view = await getAssetView(deviceId)
      if (seq === loadSeq) cur.value = view
    } catch {
      // 未登记资产与 404 都按新增处理；与旧弹窗行为一致
      if (seq === loadSeq) cur.value = emptyAsset(deviceId)
    } finally {
      if (seq === loadSeq) loading.value = false
    }
  },
  { immediate: true },
)

async function save(): Promise<void> {
  const current = cur.value
  if (!current || saving.value) return
  saving.value = true
  try {
    await upsertAssetView({
      device_id: current.deviceId,
      asset_no: current.assetNo,
      vendor: current.vendor,
      model: current.model,
      location: current.location,
      owner: current.owner,
      purchased_at: current.purchasedAt,
      calibrated_at: current.calibratedAt,
      tags: current.tags,
    })
    ElMessage.success('资产信息已保存')
    emit('saved')
  } catch (e) {
    ElMessage.error(extractErrorMessage(e))
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.asset-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid var(--border-light);
}
</style>
