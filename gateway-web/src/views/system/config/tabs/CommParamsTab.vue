<template>
  <div class="cp">
    <!-- A1：原「采集调优」Hub 的唯一页签并入运行参数。
         超时/重试/重试间隔只读展示：唯一可写入口是接入工作台的总线段（就地保存并立即生效）。
         两处可写会让用户误判「已经保存」，工作台的立即写入还会与本页未保存草稿互相覆盖。
         字节序改为显式动作：选择只做影响预览，二次确认后写入宿主草稿，仍随「保存并应用」落盘。 -->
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
        <span class="hint">选择后先预览影响范围，确认后写入该设备的全部点位，随「保存并应用」生效</span>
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
      title="说明：通信失败超过重试次数后，设备将进入降级状态。字节序需在表格内点「应用到该设备全部点位」并确认，确认后写入配置草稿，点右上角「保存并应用」后生效。"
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
import { computed, h, reactive, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElButton, ElInputNumber,  ElOption, ElSelect } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { confirmAction } from '@/utils/ui/confirm'
import { onboardingLink } from '@/router/links'
import ScheduleOptimize from './ScheduleOptimize.vue'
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

const router = useRouter()

/** 唯一可写入口：接入工作台（/devices?tab=quick-setup）的总线段 */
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

/**
 * 字节序选择后的影响预览：选择阶段只记在本地，不写草稿也不写库。
 *
 * 预览范围取宿主草稿的点位：最终落盘的就是这份草稿，
 * 拿网关实时配置预览会让「将影响 N 个点位」与实际写入的范围对不上。
 */
interface ByteOrderPlan {
  /** 待应用的字节序 */
  value: string
  /** 将被写入草稿的点位 */
  points: PointConfig[]
  /** 其中已单独设置字节序、将被覆盖的点位数 */
  overridden: number
}

/** 每台设备待确认的字节序计划；确认并应用后清除 */
const plans = reactive(new Map<string, ByteOrderPlan>())

// 字节序取该设备首个点位的值，仅用于展示；修改走「应用到该设备全部点位」
const devRows = computed<DevRow[]>(() => {
  const firstPointByDevice = new Map<string, PointConfig>()
  for (const p of props.points) {
    if (p.device_id && !firstPointByDevice.has(p.device_id)) firstPointByDevice.set(p.device_id, p)
  }
  return props.devices.map((d) => {
    const draftOrder = firstPointByDevice.get(d.id)?.byte_order || 'ABCD'
    return {
      deviceId: d.id,
      deviceName: d.name,
      busName: d.bus,
      byteOrder: plans.get(d.id)?.value ?? draftOrder,
      device: d,
    }
  })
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
          'onUpdate:modelValue': (v: unknown) => previewByteOrder(row, String(v)),
        },
        { default: () => BYTE_ORDERS.map((b) => h(ElOption, { key: b.value, label: b.label, value: b.value })) },
      ),
  },
  {
    key: 'impact',
    title: '影响范围与操作',
    minWidth: 320,
    cell: (row) => renderImpact(row),
  },
]

/** 影响范围与显式应用入口：选择后只预览，写入必须由用户点按钮并二次确认 */
function renderImpact(row: DevRow) {
  const plan = plans.get(row.deviceId)
  if (!plan) return h('span', { class: 'impact-text' }, '选择字节序后显示影响范围')
  const text = plan.points.length
    ? `将影响 ${plan.points.length} 个点位，其中 ${plan.overridden} 个已单独设置字节序（会被覆盖）`
    : '该设备没有可批量修改的点位'
  return h('div', { class: 'impact' }, [
    h('span', { class: 'impact-text' }, text),
    h(
      ElButton,
      {
        size: 'small',
        type: 'primary',
        disabled: !plan.points.length,
        onClick: () => { void applyByteOrder(row) },
      },
      { default: () => '应用到该设备全部点位' },
    ),
  ])
}

/** 选择字节序：只记下待应用值与影响范围，不写草稿也不写库 */
function previewByteOrder(row: DevRow, value: string) {
  const points = props.points.filter((p) => p.device_id === row.deviceId)
  plans.set(row.deviceId, {
    value,
    points,
    overridden: points.filter((p) => !!p.byte_order?.trim()).length,
  })
}

/**
 * 二次确认后整设备写入字节序；取消则草稿一个字节都不动。
 *
 * 只改宿主草稿：落盘仍走「保存并应用」的校验与版本记录。
 * 若在此直接写库，草稿里的旧值会在下次保存时把刚写入的字节序覆盖回去。
 */
async function applyByteOrder(row: DevRow) {
  const plan = plans.get(row.deviceId)
  if (!plan?.points.length) return
  const ok = await confirmAction({
    message: `将把设备「${row.deviceName}」的 ${plan.points.length} 个点位字节序统一为 ${plan.value}，`
      + `其中 ${plan.overridden} 个已单独设置的字节序会被覆盖。确认继续？`,
    title: '应用到该设备全部点位',
  })
  if (!ok) return
  for (const p of plan.points) p.byte_order = plan.value
  plans.delete(row.deviceId)
  ElMessage.success(
    `已更新 ${row.deviceName} 的 ${plan.points.length} 个点位字节序，点击右上角「保存并应用」后生效`,
  )
}
</script>

<style scoped>
.cp { padding: 0; }
.section-card { margin-bottom: 16px; }
.hint { margin-left: 8px; font-size: 0.75rem; color: var(--el-text-color-secondary); }
.readonly-note { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 0.75rem; color: var(--el-text-color-secondary); }
.impact { display: flex; align-items: center; gap: 8px; }
.impact-text { font-size: 0.75rem; color: var(--el-text-color-secondary); }
</style>
