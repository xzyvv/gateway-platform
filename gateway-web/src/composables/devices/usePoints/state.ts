import { computed, ref } from 'vue'
import type { BusConfig, DeviceConfig, PointConfig } from '@/api/types'
import { defaultPointConfig } from '@/utils/config/pointDefaults'
import type { PointQuality } from '@/api/acquisition/dataQuality'
import type { PointRow, PointRowView, PointsState } from './types'
import { FALLBACK_NORTH_INTERVAL } from './validation'
import { mapIdFields } from '@/utils/case/keys'
import { useUnmountedGuard } from '@/composables/core/useUnmountedGuard'

/**
 * 点位页共享状态
 *
 * 设备列表、点位列表、多选、加载态、加载错误与派生清单（mergedPoints）在此集中创建，
 * 由各职责模块（query / crud / values / form / batchImport）共享注入，
 * 避免每个模块各自维护一份状态导致不一致。
 */
export function createPointsState(): PointsState {
  const devices = ref<DeviceConfig[]>([])
  /**
   * 总线配置：用于取得 CJT188 variant。
   * null 表示尚未成功加载（未知，校验需兼容）；[] 表示已加载但没有总线。
   */
  const buses = ref<BusConfig[] | null>(null)
  const points = ref<PointConfig[]>([])
  const allDevices = ref(false)
  const allDevicesIncomplete = ref<boolean | null>(null)
  /** 运行时点位快照（含模板展开）：进页随设备列表一起拉，失败不阻塞配置点位展示 */
  const runtimePoints = ref<PointQuality[]>([])
  const loading = ref(false)
  /** 加载失败原因；空串表示无错误。失败时不显示空表，避免误判「设备/点位被删」 */
  const loadError = ref('')
  const selectedDevice = ref('')
  // 多选
  const selection = ref<PointRowView[]>([])
  /** 北向上报周期（秒）：进页后由 query.loadDevices 从配置中心刷新 */
  const northInterval = ref(FALLBACK_NORTH_INTERVAL)

  // dialog visibility helpers
  const showCopy = ref(false)

  /** 组件卸载标记：卸载后不再写状态、不再弹提示 */
  const { isUnmounted } = useUnmountedGuard()

  const currentDeviceName = computed(() => {
    if (allDevices.value) return '全部设备'
    return devices.value.find((d) => d.id === selectedDevice.value)?.name || '—'
  })

  /**
   * 展示用点位 = 数据请求返回的点位 + 尚未包含在响应中的运行时模板行（去重）。
   * 单设备模式只并入该设备的运行时行；全部设备模式合并所有设备，支持跨设备检索。
   * 模板行补最小 PointConfig 字段（总线/协议继承设备），_source 标记来源；
   * 表格对 _source='template' 的行禁用编辑/删除/勾选。
   */
  const mergedPoints = computed<PointRowView[]>(() => {
    const rows: PointRow[] = [...points.value]
    const configured = new Set(points.value.map((p) => p.id))
    const showAll = allDevices.value && !selectedDevice.value
    const dev = devices.value.find((d) => d.id === selectedDevice.value)
    for (const rp of runtimePoints.value) {
      if (!showAll && (!selectedDevice.value || rp.device_id !== selectedDevice.value)) continue
      if (configured.has(rp.point_id)) continue
      const owner = showAll ? devices.value.find((d) => d.id === rp.device_id) : dev
      rows.push({
        ...defaultPointConfig({
          id: rp.point_id,
          name: rp.point_name,
          device_id: rp.device_id,
          bus: owner?.bus ?? '',
          protocol: owner?.protocol ?? '',
        }),
        _source: 'template',
      })
    }
    // 设备名只用于跨设备列表展示；显式行也按 device_id 补齐，兼容历史空名称。
    for (const row of rows) {
      const owner = devices.value.find((d) => d.id === row.device_id)
      row._deviceName = owner?.name || row.device_id || '未关联设备'
    }
    // 数据出口边界：标识字段转 camelCase 后再交给视图层；runtimePoints 的原始读取保持 snake
    return mapIdFields(rows)
  })

  return {
    devices,
    buses,
    points,
    allDevices,
    allDevicesIncomplete,
    runtimePoints,
    loading,
    loadError,
    selectedDevice,
    selection,
    northInterval,
    currentDeviceName,
    mergedPoints,
    showCopy,
    isUnmounted,
  }
}
