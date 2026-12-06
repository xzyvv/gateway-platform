<template>
  <div class="cp">
    <!-- A1：原「采集调优」Hub 的唯一页签并入运行参数。
         超时/重试/重试间隔是总线级字段，直接绑定宿主配置，随「保存并应用」一起落盘；
         字节序按设备整批更新到该设备的全部点位，同样随宿主保存生效。 -->
    <el-card shadow="never" class="section-card">
      <template #header>
        <strong>总线级通信参数</strong>
        <span class="hint">超时 / 重试 / 重试间隔作用于整条总线，保存后该总线上的所有设备一起生效</span>
      </template>
      <DataTable
        :data="busRows"
        :columns="busColumns"
        row-key="portName"
        stripe
        empty-text="暂无总线，请先在「总线」分节中添加"
      />
    </el-card>

    <el-card shadow="never" class="section-card">
      <template #header>
        <strong>设备级字节序</strong>
        <span class="hint">字节序按设备生效，修改后写入该设备的全部点位</span>
      </template>
      <DataTable
        :data="devRows"
        :columns="devColumns"
        row-key="deviceId"
        stripe
        empty-text="暂无设备，请先在「设备管理 › 设备清单」中添加设备"
      />
    </el-card>

    <el-alert
      title="说明：通信失败超过重试次数后，设备将进入降级状态。字节序修改会应用到该设备的所有点位，点击页面右上角「保存并应用」后生效。"
      type="info"
      :closable="false"
      show-icon
    />

    <!-- 调度优化建议不单独占页签：建议直接作用于本页的超时/重试参数，
         默认折叠且展开后才挂载，避免只看参数时触发优化分析请求。 -->
    <el-collapse ref="extraRef" v-model="extraOpen" class="cp-extra">
      <el-collapse-item title="调度优化建议（合并相邻地址读取）" name="schedule-optimize">
        <ScheduleOptimize v-if="extraOpen.includes('schedule-optimize')" />
      </el-collapse-item>
    </el-collapse>
  </div>
</template>

<script setup lang="ts">
import { computed, h, ref } from 'vue'
import { ElInputNumber,  ElOption, ElSelect } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import ScheduleOptimize from '@/views/acquisition/ScheduleOptimize.vue'
import DataTable from '@/components/DataTable.vue'
import type { ColumnDef } from '@/components/DataTable.vue'
import { BYTE_ORDERS } from '@/composables/devices/decodeParams'
import { useSectionOpen } from '@/composables/core/useSectionOpen'
import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'

const props = defineProps<{
  buses: BusConfig[]
  devices: DeviceConfig[]
  points: PointConfig[]
}>()

/** 总线行：一行对应一条总线（而非一台设备），字段直接指向宿主配置对象 */
interface BusRow {
  portName: string
  deviceCount: number
  bus: BusConfig
}

interface DevRow {
  deviceId: string
  deviceName: string
  busName: string
  byteOrder: string
  device: DeviceConfig
}

// 搜索索引带 ?section=comm-params&sub=schedule-optimize 时直接展开并滚到该区块
const extraRef = ref<{ $el: HTMLElement } | null>(null)
const extraOpen = useSectionOpen('schedule-optimize', () => extraRef.value?.$el ?? null)

const busRows = computed<BusRow[]>(() => {
  const countByBus = new Map<string, number>()
  for (const d of props.devices) countByBus.set(d.bus, (countByBus.get(d.bus) ?? 0) + 1)
  return props.buses.map((b) => ({
    portName: b.port_name,
    deviceCount: countByBus.get(b.port_name) ?? 0,
    bus: b,
  }))
})

// 字节序取该设备首个点位的值，仅用于展示；修改时整设备统一写入
const devRows = computed<DevRow[]>(() => {
  const firstPointByDevice = new Map<string, PointConfig>()
  for (const p of props.points) {
    if (p.device_id && !firstPointByDevice.has(p.device_id)) firstPointByDevice.set(p.device_id, p)
  }
  return props.devices.map((d) => ({
    deviceId: d.id,
    deviceName: d.name,
    busName: d.bus,
    byteOrder: firstPointByDevice.get(d.id)?.byte_order || 'ABCD',
    device: d,
  }))
})

const busColumns: ColumnDef<BusRow>[] = [
  { key: 'portName', title: '总线', minWidth: 160 },
  {
    key: 'deviceCount',
    title: '设备数',
    width: 110,
    cell: (row) => h('span', null, `${row.deviceCount} 台`),
  },
  {
    key: 'timeoutMs',
    title: '超时(ms)',
    width: 150,
    cell: (row) =>
      h(ElInputNumber, {
        modelValue: row.bus.timeout_ms,
        min: 100,
        step: 100,
        size: 'small',
        controlsPosition: 'right',
        'onUpdate:modelValue': (v: unknown) => { row.bus.timeout_ms = Number(v) },
      }),
  },
  {
    key: 'retryCount',
    title: '重试次数',
    width: 130,
    cell: (row) =>
      h(ElInputNumber, {
        modelValue: row.bus.retry_count,
        min: 0,
        max: 10,
        size: 'small',
        controlsPosition: 'right',
        'onUpdate:modelValue': (v: unknown) => { row.bus.retry_count = Number(v) },
      }),
  },
  {
    key: 'retryDelayMs',
    title: '重试间隔(ms)',
    width: 160,
    cell: (row) =>
      h(ElInputNumber, {
        modelValue: row.bus.retry_delay_ms,
        min: 50,
        step: 50,
        size: 'small',
        controlsPosition: 'right',
        'onUpdate:modelValue': (v: unknown) => { row.bus.retry_delay_ms = Number(v) },
      }),
  },
]

const devColumns: ColumnDef<DevRow>[] = [
  { key: 'deviceName', title: '设备', minWidth: 150 },
  { key: 'busName', title: '所属总线', width: 140 },
  {
    key: 'byteOrder',
    title: '字节序',
    width: 160,
    cell: (row) =>
      h(
        ElSelect,
        {
          modelValue: row.byteOrder,
          size: 'small',
          'onUpdate:modelValue': (v: unknown) => applyByteOrder(row, String(v)),
        },
        { default: () => BYTE_ORDERS.map((b) => h(ElOption, { key: b.value, label: b.label, value: b.value })) },
      ),
  },
]

/** 整设备写入字节序：只改宿主配置草稿，点「保存并应用」后统一落盘 */
function applyByteOrder(row: DevRow, value: string) {
  row.byteOrder = value
  const targets = props.points.filter((p) => p.device_id === row.deviceId)
  if (!targets.length) {
    ElMessage.warning('该设备无点位')
    return
  }
  for (const p of targets) p.byte_order = value
  ElMessage.success(`已更新 ${row.deviceName} 的 ${targets.length} 个点位字节序，保存并应用后生效`)
}
</script>

<style scoped>
.cp { padding: 0; }
.section-card { margin-bottom: 16px; }
.hint { margin-left: 8px; font-size: 0.75rem; color: var(--el-text-color-secondary); }
</style>
