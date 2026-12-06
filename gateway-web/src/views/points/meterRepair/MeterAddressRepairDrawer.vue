<template>
  <el-drawer
    v-model="visible"
    title="表计地址疑似误存扫描（只读预览）"
    :size="DRAWER_SIZE_LG"
    destroy-on-close
  >
    <el-alert
      type="info"
      :closable="false"
      show-icon
      title="只识别、不修改配置"
      description="检查 DLT645/CJT188 中 data_id 为空、address 疑似旧数据标识的点位。预览不会调用新增、更新或批量编辑；确认现场语义后，后续版本才会提供显式迁移。"
      class="repair-alert"
    />

    <div class="repair-toolbar">
      <el-button size="small" :loading="loading" @click="startScan">重新扫描</el-button>
      <el-button size="small" :disabled="!result?.items.length" @click="exportPreviewCsv">
        导出预览 CSV
      </el-button>
      <el-checkbox v-model="onlyReview" size="small" :disabled="!result">只看需人工核对</el-checkbox>
      <el-select
        v-model="deviceFilter"
        size="small"
        clearable
        placeholder="全部设备"
        aria-label="按设备筛选扫描结果"
        style="width: 180px"
      >
        <el-option v-for="device in deviceOptions" :key="device.id" :label="device.name" :value="device.id" />
      </el-select>
    </div>

    <el-alert
      v-if="error"
      type="error"
      :closable="false"
      show-icon
      class="repair-alert"
      :title="`扫描失败：${error}`"
    >
      <el-button size="small" type="danger" plain @click="startScan">重试</el-button>
    </el-alert>

    <div v-else-if="loading" v-loading="true" class="repair-loading" aria-label="正在扫描点位配置" />

    <template v-else-if="result">
      <el-alert
        v-if="scopeWarning"
        type="warning"
        :closable="false"
        show-icon
        class="repair-alert"
        :title="scopeWarning"
      />
      <el-alert
        v-else-if="!configLoaded"
        type="warning"
        :closable="false"
        show-icon
        class="repair-alert"
        title="当前仅扫描传入的点位清单，不代表全库结果"
      />

      <div class="repair-summary" aria-label="扫描结果汇总">
        <el-tag effect="plain" type="info">扫描点位 {{ result.totals.scannedPoints }}</el-tag>
        <el-tag effect="plain" type="info">表计点位 {{ result.totals.meterPoints }}</el-tag>
        <el-tag effect="plain" type="warning">缺 data_id {{ result.totals.missingDataId }}</el-tag>
        <el-tag effect="plain" type="success">可核对迁移 {{ result.totals.ready }}</el-tag>
        <el-tag effect="plain" type="danger">人工核对 {{ result.totals.review }}</el-tag>
      </div>

      <EmptyState
        v-if="!result.items.length && configLoaded"
        description="未发现缺 data_id 的 DLT645/CJT188 点位；这不代表其它协议或模板点位已完成核验。"
        :image-size="64"
      />
      <el-alert
        v-else-if="!result.items.length"
        type="info"
        :closable="false"
        show-icon
        title="当前降级范围内没有可扫描点位，但全量扫描未完成"
        description="请补齐 point-tools/export 读取权限后重新扫描，或在已加载设备范围内核对；不能据此判断全库无疑似误存。"
      />
      <EmptyState
        v-else-if="!filteredItems.length"
        description="当前设备/筛选条件下没有记录"
        :image-size="56"
      />

      <div v-else class="repair-table-wrap">
        <table class="repair-table">
          <thead>
            <tr>
              <th>点位 / 设备</th>
              <th>当前 address</th>
              <th>设备通信地址（预览纠正值）</th>
              <th>推断 data_id</th>
              <th>结论与原因</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in filteredItems" :key="item.key" :class="`repair-${item.status}`">
              <td>
                <div class="point-name">{{ item.pointName }}</div>
                <div class="point-mono">{{ item.pointId }}</div>
                <div class="point-muted">{{ item.deviceName }} · {{ item.protocol }}</div>
              </td>
              <td class="point-mono">{{ item.currentAddress || '—' }}</td>
              <td class="point-mono">{{ item.deviceAddress || '未知，不能自动纠正' }}</td>
              <td class="point-mono">{{ item.inferredDataId || '无法推断' }}</td>
              <td>
                <el-tag :type="item.status === 'ready' ? 'success' : 'danger'" size="small" effect="plain">
                  {{ item.status === 'ready' ? '待现场确认' : '需人工核对' }}
                </el-tag>
                <div class="repair-reason">{{ item.reason }}</div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <p v-if="result.items.length" class="repair-footnote">
        “可核对迁移”仅表示格式和设备地址通过检查，不证明旧 address 当初一定是 DI。后续任何写入都应保留 point.id，
        只调整 address / data_id，并在提交前再次展示完整 diff。
      </p>
    </template>

    <template #footer>
      <div class="repair-footer">
        <span>本抽屉没有应用、保存、导入或删除操作。</span>
        <el-button @click="visible = false">关闭</el-button>
      </div>
    </template>
  </el-drawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { exportPoints } from '@/api/acquisition/points'
import { listDevices } from '@/api/acquisition/devices'
import { getConfig } from '@/api/uplink/config'
import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'
import EmptyState from '@/components/EmptyState.vue'
import { DRAWER_SIZE_LG } from '@/composables/core/drawerSizes'
import { useDialogVisible } from '@/composables/core/useDialogVisible'
import { extractErrorReason } from '@/utils/error/errorHandler'
import { downloadTableCsv } from '@/utils/csv/exportCsv'
import { scanMeterAddressRepair, type MeterRepairScanResult } from './meterAddressRepair'

const props = withDefaults(defineProps<{
  modelValue: boolean
  /** 当前已加载设备；全量扫描时会与 GET /api/config 的设备合并。 */
  devices?: DeviceConfig[]
  /** 导出失败时的降级范围，必须在界面明确标注。 */
  points?: PointConfig[]
}>(), {
  devices: () => [],
  points: () => [],
})

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
}>()

const visible = useDialogVisible(props, emit)
const loading = ref(false)
const error = ref('')
const result = ref<MeterRepairScanResult | null>(null)
const configLoaded = ref(false)
const scopeWarning = ref('')
const onlyReview = ref(false)
const deviceFilter = ref('')
const allDevices = ref<DeviceConfig[]>([])
const buses = ref<BusConfig[]>([])
let scanToken = 0

// 不依赖 Drawer 的 open 动画事件：v-model 打开（含挂载时已为 true）即扫描。
watch(() => props.modelValue, (open) => {
  if (open) void startScan()
  else scanToken += 1
}, { immediate: true })

const deviceOptions = computed(() => {
  const map = new Map<string, DeviceConfig>()
  for (const device of [...props.devices, ...allDevices.value]) map.set(device.id, device)
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
})

const filteredItems = computed(() => result.value?.items.filter((item) => {
  if (onlyReview.value && item.status !== 'review') return false
  if (deviceFilter.value && item.deviceId !== deviceFilter.value) return false
  return true
}) ?? [])

async function startScan(): Promise<void> {
  const token = ++scanToken
  loading.value = true
  error.value = ''
  result.value = null
  scopeWarning.value = ''
  configLoaded.value = false
  onlyReview.value = false
  deviceFilter.value = ''

  try {
    const [exported, config, deviceList] = await Promise.allSettled([
      exportPoints(), getConfig(), listDevices(),
    ])
    if (token !== scanToken) return

    if (config.status === 'fulfilled') {
      allDevices.value = Array.isArray(config.value.devices) ? config.value.devices : []
      buses.value = Array.isArray(config.value.buses) ? config.value.buses : []
    }
    const listedDevices = deviceList.status === 'fulfilled' && Array.isArray(deviceList.value)
      ? deviceList.value
      : []
    const devices = mergeDevices(props.devices, allDevices.value, listedDevices)

    let points: PointConfig[]
    if (exported.status === 'fulfilled') {
      points = exported.value.points
      configLoaded.value = true
      if (config.status === 'rejected' && deviceList.status === 'rejected') {
        scopeWarning.value = '点位已全量读取，但设备列表/总线配置读取失败；缺失设备地址的记录需人工核对。'
      } else if (config.status === 'rejected') {
        scopeWarning.value = '点位和设备列表已读取，但总线配置读取失败；CJT188 按 4/14 位兼容识别，缺失方言的记录需现场核对。'
      }
    } else {
      points = props.points
      configLoaded.value = false
      scopeWarning.value = '全量点位读取失败（可能是 export 权限不足），已降级为当前页面传入的点位；这不是全库扫描结果。'
      if (config.status === 'rejected' && deviceList.status === 'rejected') {
        scopeWarning.value += ' 设备列表也未读取成功，通信地址缺失项需人工核对。'
      }
    }

    result.value = scanMeterAddressRepair(points, devices, buses.value)
  } catch (e) {
    if (token === scanToken) error.value = extractErrorReason(e, '读取点位或设备配置失败')
  } finally {
    if (token === scanToken) loading.value = false
  }
}

function mergeDevices(...groups: DeviceConfig[][]): DeviceConfig[] {
  const map = new Map<string, DeviceConfig>()
  for (const group of groups) {
    for (const device of group) map.set(device.id, device)
  }
  return [...map.values()]
}

function exportPreviewCsv(): void {
  if (!result.value) return
  const header = ['point_id', 'point_name', 'device_id', 'device_name', 'protocol', 'current_address', 'device_address', 'inferred_data_id', 'status', 'duplicate', 'reason']
  const rows = result.value.items.map((item) => [
    item.pointId, item.pointName, item.deviceId, item.deviceName, item.protocol,
    item.currentAddress, item.deviceAddress, item.inferredDataId ?? '',
    item.status, item.duplicate ? 'true' : 'false', item.reason,
  ])
  // 公共 CSV 出口统一做公式注入防护和 BOM；这里导出的是扫描结果，不是写回载荷。
  downloadTableCsv(header, rows, `meter-address-repair-preview-${new Date().toISOString().slice(0, 10)}.csv`)
  ElMessage.success('已导出只读扫描预览，不会修改网关配置')
}
</script>

<style scoped>
.repair-alert { margin-bottom: 12px; }
.repair-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  margin-bottom: 12px;
}
.toolbar-spacer { flex: 1; }
.repair-loading { min-height: 240px; }
.repair-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}
.repair-table-wrap { overflow-x: auto; }
.repair-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.8125rem;
}
.repair-table th,
.repair-table td {
  padding: 9px 10px;
  border-bottom: 1px solid var(--border-base);
  text-align: left;
  vertical-align: top;
}
.repair-table th {
  color: var(--text-secondary);
  font-weight: 600;
  white-space: nowrap;
}
.repair-mono,
.point-mono {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Consolas, monospace);
  overflow-wrap: anywhere;
}
.point-name { color: var(--text-primary); font-weight: 600; }
.point-muted { color: var(--text-secondary); margin-top: 3px; }
.repair-reason {
  max-width: 390px;
  margin-top: 6px;
  color: var(--text-secondary);
  line-height: 1.5;
}
.repair-review .repair-reason { color: var(--text-danger); }
.repair-footnote {
  margin: 14px 0 0;
  color: var(--text-secondary);
  font-size: 0.75rem;
  line-height: 1.6;
}
.repair-footer {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: center;
  color: var(--text-secondary);
  font-size: 0.75rem;
}
</style>
