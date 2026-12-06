<template>
  <div>
    <el-descriptions :column="3" border size="small" class="info-line">
      <el-descriptions-item label="设备">{{ deviceName }}</el-descriptions-item>
      <el-descriptions-item label="总线">{{ selectedBus?.port_name }}</el-descriptions-item>
      <el-descriptions-item label="设备地址">{{ deviceAddress }}</el-descriptions-item>
    </el-descriptions>

    <div v-if="loadingPoints" class="loading-line">正在加载该设备的点位…</div>
    <template v-else>
      <DataTable
        v-if="points.length"
        :data="points"
        :columns="pointColumns"
        row-key="id"
        stripe
        empty-text="暂无点位"
      />
      <el-alert
        v-if="isMeter"
        type="info"
        :closable="false"
        show-icon
        class="point-tip"
        title="表计地址与数据标识是两个字段"
        description="上方「设备地址」是表计通信地址；下方 DI 写入点位 data_id。批量粘贴时 address 沿用设备通信地址，DI 放在 data_id 列。"
      />
      <el-alert
        v-else-if="!isModbusBus"
        type="info"
        :closable="false"
        show-icon
        class="point-tip"
        title="当前设备不是 Modbus"
        description="按设备协议填写点位地址；批量粘贴时请提供该协议所需的 address、protocol 与总线。"
      />
      <el-alert
        v-if="!canAddPoint"
        type="warning"
        :closable="false"
        show-icon
        class="point-tip"
        title="当前凭证没有点位写权限，只能查看已有点位"
        description="如需补录点位，请联系管理员授予 points:write。"
      />
      <template v-else>
        <el-form label-width="104px" style="max-width: 560px" class="point-form">
          <el-form-item label="点位名称">
            <el-input v-model="manual.name" placeholder="如：电压" maxlength="32" />
          </el-form-item>
          <el-form-item v-if="isMeter" label="数据标识 DI" required>
            <el-input
              v-model="manual.dataId"
              :placeholder="meterPlaceholder"
              maxlength="32"
              :aria-label="isDlt645Bus ? 'DLT645 数据标识' : 'CJT188 数据标识'"
            />
            <div class="point-hint">{{ meterHint }}</div>
          </el-form-item>
          <el-form-item v-else :label="isModbusBus ? '寄存器地址' : '点位地址'" required>
            <el-input
              v-model="manual.address"
              :placeholder="isModbusBus ? '40001' : '按设备协议填写数据标识 / 软元件地址'"
              maxlength="128"
              aria-label="点位地址"
            />
            <div v-if="isModbusBus" class="point-hint">
              5 位地址 = 区段首位 + 1 基序号：0xxxx 线圈 / 1xxxx 离散输入 / 3xxxx 保持寄存器 / 4xxxx 输入寄存器。
              区段决定功能码，采集按其换算出偏移，填错区段会读错寄存器。
            </div>
          </el-form-item>
          <el-form-item label="数据类型">
            <el-select v-model="manual.dataType" style="width: 100%">
              <el-option v-for="t in DATA_TYPES" :key="t" :label="t" :value="t" />
            </el-select>
          </el-form-item>
        </el-form>
        <div class="step-actions point-actions">
          <el-button :disabled="!deviceId" @click="batchVisible = true">批量粘贴 / 表格录入</el-button>
          <el-button type="primary" :loading="addingPoint" :disabled="!deviceId" @click="emit('add-point')">添加点位</el-button>
        </div>
      </template>
    </template>

    <PointBatchEditDrawer
      v-model="batchVisible"
      mode="wizard"
      :points="points"
      :selected-device="deviceId"
      :devices="wizardDevices"
      @submitted="onBatchSubmitted"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * 部署向导 · 第 3 步：已有点位 + 单点补录 + 复用统一批量表格。
 * 非 Modbus 不再被挡在向导外：DLT645/CJT188 分开填写设备通信地址与 data_id，
 * 其它协议保留原始点位地址；批量表格复用完整字段。
 */
import { computed, ref } from 'vue'
import DataTable, { type ColumnDef } from '@/components/DataTable.vue'
import { addressColumn } from '@/composables/core/commonColumns'
import { DATA_TYPES } from '@/composables/devices/decodeParams'
import PointBatchEditDrawer from '@/views/points/batchEdit/PointBatchEditDrawer.vue'
import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'
import type { ManualPointForm } from './types'
import type { BatchEditPointsResult } from '@/api/acquisition/points'
import {
  meterDataIdHint,
  meterDataIdPlaceholder,
  meterProtocolOf,
} from '@/utils/device/protocolPointAddress'

const props = defineProps<{
  deviceName: string
  selectedBus: BusConfig | undefined
  deviceAddress: string | undefined
  points: PointConfig[]
  loadingPoints: boolean
  addingPoint: boolean
  canAddPoint: boolean
  deviceId?: string
  devices?: DeviceConfig[]
}>()

const manual = defineModel<ManualPointForm>('manual', { required: true })
const batchVisible = ref(false)

const isModbusBus = computed(() =>
  (props.selectedBus?.protocol ?? '').toLowerCase().startsWith('modbus'),
)
const meter = computed(() => meterProtocolOf(props.selectedBus?.protocol))
const isMeter = computed(() => meter.value !== null)
const isDlt645Bus = computed(() => meter.value === 'dlt645')
const busVariant = computed(() => props.selectedBus?.variant ?? props.selectedBus?.dlt645_version)
const meterHint = computed(() =>
  meterDataIdHint(props.selectedBus?.protocol, busVariant.value),
)
const meterPlaceholder = computed(() =>
  meterDataIdPlaceholder(props.selectedBus?.protocol, busVariant.value),
)

const wizardDevices = computed<DeviceConfig[]>(() => {
  const list = [...(props.devices ?? [])]
  if (props.deviceId && !list.some((device) => device.id === props.deviceId)) {
    list.push({
      id: props.deviceId,
      name: props.deviceName,
      bus: props.selectedBus?.port_name ?? '',
      protocol: props.selectedBus?.protocol ?? '',
      address: props.deviceAddress ?? '',
      slave_id: Number(props.deviceAddress) || null,
      template: '',
      address_map: null,
      interval: 1,
    })
  }
  return list
})

const emit = defineEmits<{
  'add-point': []
  'batch-submitted': [result: BatchEditPointsResult]
}>()

function onBatchSubmitted(result: BatchEditPointsResult): void {
  emit('batch-submitted', result)
}

const pointColumns: ColumnDef<PointConfig>[] = [
  { key: 'name', title: '点位名称', minWidth: 140, ellipsis: true },
  { key: 'id', title: '点位 ID', minWidth: 160, ellipsis: true },
  addressColumn<PointConfig>({ title: '点位地址', width: 100 }),
  { key: 'data_type', title: '类型', width: 90 },
  { key: 'interval', title: '周期(s)', width: 90 },
]
</script>

<style scoped>
.info-line { margin-bottom: 16px; }
.point-form { margin-top: 16px; }
.point-tip { margin-top: 16px; }
.point-hint { font-size: 0.8125rem; color: var(--text-secondary); line-height: 1.6; margin-top: 4px; }
.loading-line { color: var(--text-secondary); font-size: 0.875rem; padding: 12px 0; }
.step-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--el-border-color-lighter); }
.point-actions { border-top: 0; }
</style>
