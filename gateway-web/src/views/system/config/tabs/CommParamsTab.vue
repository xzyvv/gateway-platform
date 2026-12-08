<template>
  <div class="cp">
    <!-- A1：原「采集调优」Hub 的唯一页签并入运行参数。
         超时/重试/重试间隔只读展示：唯一可写入口是接入工作台的总线段（就地保存并立即生效）。
         两处可写会让用户误判「已经保存」，工作台的立即写入还会与本页未保存草稿互相覆盖。
         设备级字节序同样只读：整批统一的唯一可写入口是接入工作台的点位段（立即写入网关）。 -->
    <el-card shadow="never" class="section-card">
      <template #header>
        <strong>总线级通信参数</strong>
        <span class="hint">超时 / 重试 / 重试间隔作用于整条总线，该总线上的所有设备一起生效</span>
      </template>
      <div class="readonly-note">
        <span>此处仅展示当前值；修改请前往「快速接入 › 总线」段就地保存并立即生效。</span>
        <el-button link type="primary" size="small" @click="goQuickSetup">前往快速接入</el-button>
      </div>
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
        <span class="hint">整批统一请在「快速接入 › 点位」段选择字节序并确认，确认后立即写入网关</span>
      </template>
      <div class="readonly-note">
        <span>此处仅展示各设备当前字节序（取该设备首个已配置点位）；整批统一请前往「快速接入 › 点位」段。</span>
        <el-button link type="primary" size="small" @click="goQuickSetup">前往快速接入</el-button>
      </div>
      <DataTable
        :data="devRows"
        :columns="devColumns"
        row-key="deviceId"
        stripe
        empty-text="暂无设备，请先在「设备管理 › 设备清单」中添加设备"
      />
    </el-card>

    <el-alert
      title="说明：通信失败超过重试次数后，设备将进入降级状态。总线参数与设备级字节序的可写入口唯一在「快速接入」工作台，保存后立即生效；本页只展示当前值，不再写配置草稿。"
      type="info"
      :closable="false"
      show-icon
    />
  </div>
</template>

<script setup lang="ts">
import { computed, h } from 'vue'
import { useRouter } from 'vue-router'
import { ElInputNumber } from 'element-plus'
import { onboardingLink } from '@/router/links'
import DataTable from '@/components/DataTable.vue'
import type { ColumnDef } from '@/components/DataTable.vue'
import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'

const props = defineProps<{
  buses: BusConfig[]
  devices: DeviceConfig[]
  points: PointConfig[]
}>()

const router = useRouter()

/** 唯一可写入口：接入工作台（/devices?tab=quick-setup）的总线段 / 点位段 */
function goQuickSetup() {
  void router.push(onboardingLink())
}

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
  pointCount: number
}

const busRows = computed<BusRow[]>(() => {
  const countByBus = new Map<string, number>()
  for (const d of props.devices) countByBus.set(d.bus, (countByBus.get(d.bus) ?? 0) + 1)
  return props.buses.map((b) => ({
    portName: b.port_name,
    deviceCount: countByBus.get(b.port_name) ?? 0,
    bus: b,
  }))
})

// 字节序取该设备首个已配置点位的值，仅用于展示；整批统一在接入工作台的点位段
const devRows = computed<DevRow[]>(() => {
  const firstPointByDevice = new Map<string, PointConfig>()
  const countByDevice = new Map<string, number>()
  for (const p of props.points) {
    if (!p.device_id) continue
    countByDevice.set(p.device_id, (countByDevice.get(p.device_id) ?? 0) + 1)
    if (!firstPointByDevice.has(p.device_id)) firstPointByDevice.set(p.device_id, p)
  }
  return props.devices.map((d) => ({
    deviceId: d.id,
    deviceName: d.name,
    busName: d.bus,
    byteOrder: firstPointByDevice.get(d.id)?.byte_order || '未单独设置',
    pointCount: countByDevice.get(d.id) ?? 0,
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
  // 三项只读：可写入口唯一在接入工作台，这里不挂 onUpdate:modelValue，避免写回宿主草稿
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
        disabled: true,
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
        disabled: true,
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
        disabled: true,
      }),
  },
]

const devColumns: ColumnDef<DevRow>[] = [
  { key: 'deviceName', title: '设备', minWidth: 150 },
  { key: 'busName', title: '所属总线', width: 140 },
  { key: 'byteOrder', title: '当前字节序', minWidth: 160 },
  {
    key: 'pointCount',
    title: '已配置点位',
    width: 120,
    cell: (row) => h('span', null, `${row.pointCount} 个`),
  },
]
</script>

<style scoped>
.cp { padding: 0; }
.section-card { margin-bottom: 16px; }
.hint { margin-left: 8px; font-size: 0.75rem; color: var(--el-text-color-secondary); }
.readonly-note { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 0.75rem; color: var(--el-text-color-secondary); }
</style>
