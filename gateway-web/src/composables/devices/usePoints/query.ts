import { listDevices } from '@/api/acquisition/devices'
import { exportPoints, listPoints } from '@/api/acquisition/points'
import { getConfig } from '@/api/uplink/config'
import { fetchPointQualities } from '@/composables/data/usePointQuality'
import { useRequestGuard } from '@/composables/core/useRequestGuard'
import { extractErrorMessage } from '@/utils/error/errorHandler'
import type { PointQuality } from '@/api/acquisition/dataQuality'
import type { PointRowView, PointsState } from './types'
import { FALLBACK_NORTH_INTERVAL } from './validation'

/** 设备列表加载失败时的兜底文案 */
const DEVICE_LOAD_ERROR = '无法获取设备列表'

/**
 * 点位数据范围标识：全部设备视图为 `all`，否则按设备 id。
 *
 * 抽成纯函数是为了让视图层也能判断「这次刷新是否换了范围」：
 * 换范围必须清空勾选（旧的 id 在新范围里没有意义），
 * 同范围刷新（保存单个点位后自动重拉）则应保留用户的跨页勾选。
 */
export function pointsScopeOf(selectedDevice: string, allDevices: boolean): string {
  return allDevices && !selectedDevice ? 'all' : `device:${selectedDevice}`
}

/**
 * 点位清单的数据加载
 *
 * 负责设备列表、点位列表的拉取，以及多选变更；
 * 点位请求带序号守卫，避免快速切换设备时旧响应覆盖新设备的清单。
 */
export function createPointQuery(state: PointsState) {
  const {
    devices, points, runtimePoints, loading, loadError, selectedDevice, selection,
    northInterval, allDevices, allDevicesIncomplete,
  } = state

  /**
   * 读取北向上报周期：点位采集周期必须小于它（后端 validate_cycle_conflict）。
   *
   * 失败或 MQTT 未启用时保持兜底值 60s——该值只用于表单提示与新建点位的收敛，
   * 读不到不应该阻塞设备/点位列表。
   */
  async function loadNorthInterval() {
    try {
      const cfg = await getConfig()
      if (state.isUnmounted()) return
      // 同一份配置响应顺带保存总线 variant，供电表单点表单精确校验 DI。
      if (state.buses) state.buses.value = Array.isArray(cfg.buses) ? cfg.buses : []
      northInterval.value =
        cfg.mqtt?.enabled && cfg.mqtt.publish_interval > 0
          ? cfg.mqtt.publish_interval
          : FALLBACK_NORTH_INTERVAL
    } catch {
      // 无配置读取权限或网关暂时不可达：沿用兜底值；
      // buses 保持 null，CJT188 按“方言未知”兼容 4/14 位。
    }
  }

  // 多选
  function onSelectionChange(rows: PointRowView[]) {
    selection.value = rows
  }

  async function loadDevices() {
    // 北向周期与设备列表并行拉取：慢/失败都不阻塞列表
    void loadNorthInterval()
    try {
      // 运行时点位快照（含模板展开）与设备列表并行；快照失败不阻塞，只少模板行
      const [data, rtPts] = await Promise.all([
        listDevices(),
        fetchPointQualities().catch(() => [] as PointQuality[]),
      ])
      if (state.isUnmounted()) return
      devices.value = data
      runtimePoints.value = rtPts
      if (loadError.value === DEVICE_LOAD_ERROR) loadError.value = ''
      // 进页默认选中第一台设备：否则要先手动点下拉才有清单，新增/导入按钮一直禁用
      const first = devices.value[0]
      if (!selectedDevice.value && first && !allDevices.value) {
        selectedDevice.value = first.id
      }
      if (selectedDevice.value || allDevices.value) void loadPoints()
    } catch (e) {
      // 设备下拉加载失败会让整页看起来「没有设备」，必须显式说明
      if (!state.isUnmounted()) loadError.value = extractErrorMessage(e, DEVICE_LOAD_ERROR)
    }
  }

  /**
   * 点位请求序号守卫。
   *
   * 修复（切换设备竞态）：原实现 `await listPoints(...)` 之后直接写 `points.value`，
   * 只有 `unmounted` 守卫。快速把设备从 A 切到 B 时，若 A 的响应后到，就会用 A 的点位
   * 覆盖 B 的列表——表格显示 A 的点位而下拉框是 B，后续删除/复制等操作会作用在错误
   * 设备上（复制对话框以 points 为源、selectedDevice 为目标，可直接写错设备）。
   * 用统一的 useRequestGuard：只接受最新一次请求的结果。
   */
  const { next: nextRequest, isCurrent } = useRequestGuard()
  /** 上一次收到响应的数据范围；用于区分“同范围刷新失败可保留快照”和“切换范围必须清空”。 */
  let lastResponseScope = ''

  async function loadPoints() {
    const seq = nextRequest()
    selection.value = []
    const wantsAll = allDevices.value && !selectedDevice.value
    const scope = pointsScopeOf(selectedDevice.value, allDevices.value)
    const scopeChanged = scope !== lastResponseScope
    allDevicesIncomplete.value = wantsAll ? false : null
    if (!wantsAll && !selectedDevice.value) {
      points.value = []
      lastResponseScope = ''
      return
    }
    // 切设备/切到全部设备时不能保留上一范围的行：请求失败后它们会被误读为
    // 新设备或全库结果。同一范围的手动刷新失败才允许保留旧快照并显式告警。
    if (scopeChanged) points.value = []
    loading.value = true
    loadError.value = ''
    try {
      if (wantsAll) {
        // 全库显式配置一次取回；不按设备逐台 N+1 请求。total 与数组长度不一致时
        // 不能把截断响应当成完整检索结果，更不能让导出面板按全量口径计数。
        const exported = await exportPoints()
        if (!isCurrent(seq)) return
        if (!Array.isArray(exported.points) || exported.total !== exported.points.length) {
          allDevicesIncomplete.value = true
          // total 不一致时展示实际返回的数组；非数组响应不能保留上一范围/旧快照冒充本次结果。
          points.value = Array.isArray(exported.points) ? exported.points : []
          loadError.value = '全量点位响应不完整，当前只显示已返回的配置点位；请重试或改为按设备查看'
        } else {
          points.value = exported.points
        }
        lastResponseScope = scope
      } else {
        const data = await listPoints(selectedDevice.value)
        if (!isCurrent(seq)) return
        points.value = data
        lastResponseScope = scope
      }
    } catch (e) {
      // 失败时不能只留空表：会被误读为「该设备没有点位」。
      // 全部设备模式保留上一次成功快照，但必须明确它不是最新全库结果。
      if (isCurrent(seq)) {
        if (wantsAll && !scopeChanged && points.value.length > 0) {
          allDevicesIncomplete.value = true
          loadError.value = `全量刷新失败，以下为上一次成功加载的点位：${extractErrorMessage(e, '无法获取全部点位')}`
        } else {
          loadError.value = wantsAll
            ? `无法获取全部配置点位：${extractErrorMessage(e, '未知错误')}。可重试或改为按设备查看`
            : extractErrorMessage(e, '无法获取点位列表')
        }
      }
    } finally {
      // 旧请求不得清掉新请求的 loading
      if (isCurrent(seq)) loading.value = false
    }
  }

  return { onSelectionChange, loadDevices, loadPoints }
}
