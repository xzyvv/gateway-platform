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
        v-else
        type="info"
        :closable="false"
        show-icon
        class="point-tip"
        title="该设备还没有配置点位"
        description="下方「验证采集」区要逐点读取验证，请先填写并创建至少一个点位；也可用「批量粘贴 / 表格录入」一次录入多个。"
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
        <!-- 与「点位管理」同一个表单体：字段、校验与提交体不再有第二套实现 -->
        <div class="point-form">
          <PointsFormBody />
        </div>
        <div class="step-actions point-actions">
          <el-button v-if="formMode === 'edit'" @click="emit('cancel-edit')">取消编辑</el-button>
          <el-button v-else :disabled="!deviceId" @click="batchVisible = true">批量粘贴 / 表格录入</el-button>
          <el-button type="primary" :loading="submitting" :disabled="!deviceId" @click="emit('add-point')">
            {{ formMode === 'edit' ? '保存修改' : '创建点位' }}
          </el-button>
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
 *
 * 单点补录直接渲染点位页的 `PointsFormBody`（表单模型、校验规则与提交体由主组件
 * 通过 `pointFormContextKey` 提供），向导不再维护第二套点位表单。
 *
 * 已有点位行内可直接「读一次 / 编辑 / 删除」：动作全部由主组件转给点位页那套
 * `usePoints`（readPoint / openEdit / removePoint），这里只上抛事件，不自己发请求。
 */
import { computed, h, ref } from 'vue'
import { ElButton } from 'element-plus'
import DataTable, { type ColumnDef } from '@/components/DataTable.vue'
import { actionColumn, addressColumn } from '@/composables/core/commonColumns'
import PointsFormBody from '@/views/points/dialogs/PointsFormBody.vue'
import PointBatchEditDrawer from '@/views/points/batchEdit/PointBatchEditDrawer.vue'
import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'
import type { BatchEditPointsResult } from '@/api/acquisition/points'

const props = defineProps<{
  deviceName: string
  selectedBus: BusConfig | undefined
  deviceAddress: string | undefined
  points: PointConfig[]
  loadingPoints: boolean
  submitting: boolean
  canAddPoint: boolean
  deviceId?: string
  devices?: DeviceConfig[]
  /** 单点表单当前模式：编辑行时按钮换成「保存修改 / 取消编辑」 */
  formMode?: 'create' | 'edit'
}>()

const batchVisible = ref(false)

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
  'edit-point': [row: PointConfig]
  'read-point': [row: PointConfig]
  'remove-point': [row: PointConfig]
  'cancel-edit': []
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
  // 行内动作：读一次对所有角色可见；编辑 / 删除需要 point.write
  actionColumn<PointConfig>({
    width: 168,
    cell: (row) => h('div', { class: 'row-actions' }, [
      h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => emit('read-point', row) },
        () => '读一次'),
      ...(props.canAddPoint
        ? [
            h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => emit('edit-point', row) },
              () => '编辑'),
            h(ElButton, { size: 'small', type: 'danger', link: true, onClick: () => emit('remove-point', row) },
              () => '删除'),
          ]
        : []),
    ]),
  }),
]
</script>

<style scoped>
.info-line { margin-bottom: 16px; }
.point-form { margin-top: 16px; max-width: 720px; }
.point-tip { margin-top: 16px; }
.loading-line { color: var(--text-secondary); font-size: 0.875rem; padding: 12px 0; }
.step-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--el-border-color-lighter); }
.point-actions { border-top: 0; }
/* 行内动作按钮组：cell 在 DataTable 的 CellView 内渲染，宿主 scopeId 会被注入 */
.row-actions { display: flex; align-items: center; justify-content: center; gap: 8px; }
</style>
