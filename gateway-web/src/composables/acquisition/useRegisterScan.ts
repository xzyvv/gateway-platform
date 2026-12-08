/**
 * 寄存器扫描页状态机（从 RegisterScan.vue 拆出）
 *
 * 负责：扫描参数（总线/从站/寄存器类型/地址区间）、启动与进度轮询、
 * 地址分布图降采样与单元格文案、导出 CSV、点位建议、扫描历史增删。
 * 页面组件只保留参数表单与卡片布局，地址分布图交给 scan/components/RegisterScanGrid.vue。
 */
import { computed, h, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import { ElButton,  ElTag, type FormInstance } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { setFormFieldErrors, clearFormFieldErrors } from '@/utils/error/formFieldError'
import {
  startScan, getScanResult, listScanResults, deleteScanResult, generatePointSuggestions,
  type ScanResult, type RegType,
} from '@/api/protocolTools'
import { batchImportPoints } from '@/api/acquisition/points'
import { getConfig } from '@/api/uplink/config'
import { defaultPointConfig } from '@/utils/config/pointDefaults'
import { modbusAddressOf } from '@/composables/devices/usePoints/modbusAddress'
import { clampInterval, FALLBACK_NORTH_INTERVAL } from '@/composables/devices/usePoints/validation'
import { useDebugTargets } from '@/composables/acquisition/useDebugTargets'
import { useBusProtocolTarget } from '@/composables/acquisition/useProtocolTarget'
import { csvFilename, downloadTableCsv } from '@/utils/csv/exportCsv'
import { copyText } from '@/utils/ui/clipboard'
import { withDiagHint } from '@/utils/error/diagHints'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'
import { usePolledTask } from '@/composables/core/useTaskProgress'
import type { ColumnDef } from '@/types/dataTable'
import type { DeviceConfig, PointConfig } from '@/api/types'
import { actionColumn, timeColumn } from '@/composables/core/commonColumns'
import { confirmAction } from '@/utils/ui/confirm'

/** 点位建议行 */
export type SuggestionRow = { id: string; name: string; address: string; address_num: number }

/** 寄存器类型 → 读功能码：批量建点位时必须与扫描用的寄存器类型一致 */
const FC_BY_REG_TYPE: Record<string, number> = { holding: 3, input: 4, coils: 1, discrete: 2 }

/** 地址分布图的一个显示格（降采样后可能是多个地址的聚合）。 */
export interface GridCell {
  address: number
  endAddress: number
  responded: boolean
  value?: number | null
  error?: string | null
  hit: number
  total: number
}

/** 地址分布图的降采样结果：stride=1 表示逐地址原样显示 */
export interface GridInfo {
  stride: number
  cells: GridCell[]
}

/**
 * 降采样阈值：地址区间最大 65536（0-65535），逐格渲染会产生最多 6 万个 DOM，
 * 大区间扫描会卡死浏览器。超过阈值时按块聚合成有限个格子显示。
 */
export const MAX_GRID_CELLS = 1000

/** 扫描进度轮询间隔（ms）：扫描是后台任务，1s 一次即可，避免 300ms 高频轮询空耗 CPU。 */
const POLL_INTERVAL_MS = 1000

export function cellLabel(cell: GridCell, stride: number): string {
  return stride > 1 ? `${cell.address}+` : `${cell.address}`
}

export function cellSub(cell: GridCell, stride: number): string {
  return stride > 1 ? `${cell.hit}/${cell.total}` : `${cell.value ?? ''}`
}

export function cellTitle(cell: GridCell, stride: number): string {
  if (stride > 1) {
    return `地址 ${cell.address}-${cell.endAddress}: ${cell.hit}/${cell.total} 有响应`
  }
  // 审查#6：无响应格若有后端错误详情，拼诊断建议，现场不用再去翻 CSV
  if (!cell.responded && cell.error) return `地址 ${cell.address}: ${withDiagHint(cell.error)}`
  return `地址 ${cell.address}${cell.responded ? `: 值=${cell.value}` : ': 无响应'}`
}

/**
 * 把扫描结果的原始地址格降采样为有限个显示格。
 * - 原始格数 ≤ MAX_GRID_CELLS：原样显示（stride=1）；
 * - 超过阈值：按 stride 个地址聚合成一格，响应与否取块内「任一有响应」。
 */
function computeGrid(raw: ScanResult['cells']): GridInfo {
  if (raw.length <= MAX_GRID_CELLS) {
    return {
      stride: 1,
      cells: raw.map((c) => ({
        address: c.address, endAddress: c.address, responded: c.responded,
        value: c.value, error: c.error, hit: c.responded ? 1 : 0, total: 1,
      })),
    }
  }
  const stride = Math.ceil(raw.length / MAX_GRID_CELLS)
  const cells: GridCell[] = []
  for (let i = 0; i < raw.length; i += stride) {
    const block = raw.slice(i, i + stride)
    const first = block[0]
    const last = block[block.length - 1]
    if (!first || !last) continue
    const hit = block.filter((c) => c.responded).length
    cells.push({
      address: first.address,
      endAddress: last.address,
      responded: hit > 0,
      hit,
      total: block.length,
    })
  }
  return { stride, cells }
}

/**
 * 接入工作台等「目标已钉死」的调用方传入的锁定项。
 *
 * 扫描页是会话级选择（总线由全局会话条给），工作台则是「按当前设备扫」：总线、
 * 协议门控与批量建点位的目标设备都由调用方钉死，不能再让用户选一遍，也不能再读
 * 会话总线（会话总线可能是另一条）。不传时行为与扫描页完全一致。
 */
export interface RegisterScanOptions {
  /** 锁定扫描总线（port_name）；传入后不再读全局会话总线 */
  bus?: Ref<string>
  /** 锁定协议能力门控；传入后不再按「会话总线 → 协议 → 能力」推导 */
  scanSupported?: Ref<boolean>
  /** 锁定批量建点位的目标设备；传入后固定用它，不再让用户选设备 */
  device?: Ref<DeviceConfig | null>
  /** 批量建点位前的闸门：返回 false 时不调用批量接口（工作台用它做覆盖二次确认） */
  confirmBatch?: (drafts: PointConfig[]) => Promise<boolean>
  /** 批量建点位成功后的回调；传入后由调用方给结果反馈（工作台要按回填结果报成功 N / 失败 M） */
  onBatchCreated?: (drafts: PointConfig[]) => void | Promise<void>
}

/**
 * formRef 由页面传入：模板 ref 只能绑定在页面里，跨字段校验高亮的具体调用
 * 仍集中在这里（startScanFn），页面不重复实现校验逻辑。
 */
export function useRegisterScan(
  formRef: Ref<FormInstance | undefined>,
  options: RegisterScanOptions = {},
) {
  // 共享调试目标（审查#5）：总线选择跨调试页保持一致，选项加载后失效值自动回退第一项
  const { buses, busOptions, devices, loading: targetsLoading, selectedBus: bus } = useDebugTargets()
  /** 本次扫描实际使用的总线：调用方锁定时以锁定值为准 */
  const scanBus = options.bus ?? bus
  // B3：能力位门控（注册表驱动）——只有声明 supports_register_scan 的协议才允许扫描，
  // 元数据缺失时按不支持处理，避免给出「点了必然失败」的按钮。
  // 「总线 → 协议 → 能力」的推导走共享目标选择器，与从站扫描/报文编辑同一口径。
  const {
    protocol: selectedBusProtocol,
    caps: selectedCaps,
    capsLoaded,
    capsFailed,
  } = useBusProtocolTarget(buses, scanBus)
  const scanSupported = options.scanSupported ?? computed(() => selectedCaps.value?.supports_register_scan ?? false)
  const slaveId = ref(1)
  const regType = ref<RegType>('holding')
  const startAddr = ref(0)
  const endAddr = ref(99)
  const scanning = ref(false)
  /** 扫描失败原因（带处置建议）：常驻在页面，便于现场对照处理，而不是一闪而过的 toast */
  const scanError = ref('')
  const currentScan = ref<ScanResult | null>(null)
  const history = ref<ScanResult[]>([])
  const showSuggestions = ref(false)
  /** 生成点位建议进行中：网关推理往返期间禁用按钮，避免重复点击发起多次请求 */
  const suggesting = ref(false)
  const suggestions = ref<SuggestionRow[]>([])
  // ===== 点位建议「批量建点位」（#21）=====
  /** 目标设备：点位必须继承设备的总线/协议，因此只列扫描所在总线上的设备 */
  const batchDeviceId = ref('')
  /** 批量建点位的采集周期（秒）；后端要求必填且小于北向上报周期 */
  const batchInterval = ref(5)
  const creating = ref(false)
  /** 北向上报周期：读不到配置时沿用兜底值，不阻塞扫描页 */
  const northInterval = ref(FALLBACK_NORTH_INTERVAL)
  const batchDeviceOptions = computed(() =>
    devices.value
      .filter((d) => d.bus === currentScan.value?.bus)
      .map((d) => ({
        label: `${d.name} (${d.id})${d.slave_id != null ? ` · 从站 ${d.slave_id}` : ''}`,
        value: d.id,
      })),
  )
  const gridInfo = computed<GridInfo>(() => computeGrid(currentScan.value?.cells ?? []))

  const { message } = useErrorDisplay()
  /** 当前轮询的扫描任务 id（usePolledTask 的 fetch 通过闭包读取） */
  let activeScanId = ''

  // DD-49：轮询与终态收尾交给统一口径；DD-02 的 failed/aborted 收尾集中在 onSettled 一处，
  // 连续失败 3 次由 usePolledTask 统一收敛，不再各页各写一份。
  const { begin: beginPoll, end: endPoll } = usePolledTask<ScanResult>({
    interval: POLL_INTERVAL_MS,
    fetch: () => getScanResult(activeScanId),
    statusOf: (r) => r.status,
    onUpdate: (r) => { currentScan.value = r },
    onSettled: (r, terminal) => {
      scanning.value = false
      loadHistory()
      if (terminal === 'failed') {
        scanError.value =
          `扫描失败：已扫 ${r.cells.length}/${r.total} 个地址（${r.progress}%），` +
          '通常为总线掉线或超出单次扫描时长上限，请检查接线后重试'
      } else if (terminal === 'aborted') {
        scanError.value = `扫描已中止：已扫 ${r.cells.length}/${r.total} 个地址（${r.progress}%）`
      }
    },
    onFetchFailures: (e) => {
      // 网关/总线掉线时轮询会持续失败：达到上限即停并给出处置建议
      scanning.value = false
      scanError.value = message(e, '获取扫描进度失败')
    },
  })

  /**
   * 本轮扫描是否已被放弃（面板收起 / 换设备 / 组件卸载）。
   *
   * `startScan` 是 POST，请求在飞期间面板可能已经关掉：此时若仍 `beginPoll()`，
   * usePolling 的 onUnmounted 已经跑过，订阅者会永久挂在共享调度器上继续轮询。
   */
  let disposed = false

  /**
   * 停止扫描轮询与在途请求的后续动作（面板收起 / 换设备 / 离开页面）。
   *
   * `end()` 幂等且带收尾闩：迟到的进度响应不会再改状态、不会再触发收尾。
   */
  function stopScan(): void {
    disposed = true
    endPoll()
    scanning.value = false
  }

  async function startScanFn() {
    if (!scanBus.value) { ElMessage.warning('请先选择总线'); return }
    if (!scanSupported.value) { ElMessage.warning('当前总线协议不支持寄存器扫描'); return }
    // ROI: 跨字段校验同时高亮涉及的字段（原实现只弹 toast）
    if (endAddr.value < startAddr.value) {
      setFormFieldErrors(formRef.value, {
        startAddr: '不能大于结束地址',
        endAddr: '不能小于起始地址',
      })
      ElMessage.warning('结束地址必须大于等于起始地址')
      return
    }
    clearFormFieldErrors(formRef.value, ['startAddr', 'endAddr'])
    scanning.value = true
    scanError.value = ''
    disposed = false
    // Bug 178: 重复点击「开始扫描」前先停掉上一轮轮询（end 幂等）
    endPoll()
    try {
      activeScanId = await startScan(scanBus.value, slaveId.value, regType.value, startAddr.value, endAddr.value)
      // 面板在请求在飞期间被收起 / 换设备：不能再开轮询
      if (disposed) return
      // 查询扫描结果
      beginPoll()
    } catch (e) {
      scanning.value = false
      endPoll()
      scanError.value = message(e, '扫描请求失败')
    }
  }

  /**
   * 复制一条点位建议。
   *
   * 必须走 `copyText`（带 execCommand 回退）而不是直写 `navigator.clipboard`：
   * 现场网关多以 `http://<ip>:<port>` 访问，属非安全上下文，浏览器不给
   * `navigator.clipboard`。原先写的是 `navigator.clipboard?.writeText(text)` +
   * 无条件成功提示 —— 可选链把「接口不存在」静默吞掉，用户看到「已复制」而
   * 剪贴板是空的，粘贴到工单里才发现没内容。
   */
  async function copySuggestion(row: { address: string; address_num: number }) {
    await copyText(`地址: ${row.address}, 寄存器数量: ${row.address_num}`)
  }

  async function loadHistory() {
    history.value = await listScanResults()
  }

  /**
   * 删除一条扫描记录。后端语义是「先中止（若仍在扫）再移除」，
   * 因此这里对进行中的记录也允许删除，并在确认框里说明。
   */
  async function removeScan(row: ScanResult) {
    if (
      !(await confirmAction({
        title: '删除扫描结果',
        confirmText: '删除',
        message:
          `删除扫描记录（${row.bus} / 从站 ${row.slaveId} / ${row.startAddr}-${row.endAddr}）？` +
          (row.status !== 'done' ? '该扫描仍在进行中，删除会先中止它。' : ''),
      }))
    ) {
      return
    }
    try {
      await deleteScanResult(row.id)
      // 删除的是当前展示的记录时一并清空，避免详情停在已不存在的扫描上
      if (currentScan.value?.id === row.id) {
        currentScan.value = null
        endPoll()
        scanning.value = false
      }
      await loadHistory()
      ElMessage.success('已删除扫描记录')
    } catch (e) {
      ElMessage.errorAction(e, '删除扫描记录失败')
    }
  }

  /**
   * 导出当前扫描结果为 CSV：现场交付证据（发厂商/附工单），
   * 统一走 downloadTableCsv（公式注入防护 + BOM）。
   */
  function exportScan() {
    const s = currentScan.value
    if (!s) return
    // 文件名安全化：bus 是 port_name（如 /dev/ttyUSB0），含路径分隔符会导致下载失败
    const safeBus = s.bus.replace(/[^\w.-]+/g, '_')
    downloadTableCsv(
      ['总线', '从站', '寄存器类型', '地址', '是否响应', '值', '功能码', '错误'],
      s.cells.map((c) => [s.bus, s.slaveId, s.regType, c.address, c.responded ? '是' : '否', c.value ?? '', c.funcCode ?? '', c.error ?? '']),
      csvFilename(`register-scan-${safeBus}-${s.slaveId}`, new Date(s.createdAt)),
    )
    ElMessage.success(`已导出 ${s.cells.length} 条扫描结果`)
  }

  async function viewSuggestions() {
    if (!currentScan.value) return
    suggesting.value = true
    try {
      suggestions.value = await generatePointSuggestions(currentScan.value)
      // 目标设备默认取该总线上第一台，选中后由 watch 带入设备自身的采集周期
      if (!batchDeviceOptions.value.some((o) => o.value === batchDeviceId.value)) {
        batchDeviceId.value = batchDeviceOptions.value[0]?.value ?? ''
      }
      showSuggestions.value = true
    } finally {
      suggesting.value = false
    }
  }

  /** 换目标设备时把采集周期换成设备自身的周期（设备未覆盖时保留当前值） */
  watch(batchDeviceId, (id) => {
    // 目标设备已由调用方锁定：周期由调用方按设备预填，不能被会话设备列表覆盖
    if (options.device) return
    const dev = devices.value.find((d) => d.id === id)
    if (dev?.interval) batchInterval.value = dev.interval
  })

  /** 读取北向上报周期：点位采集周期必须小于它（后端 validate_cycle_conflict） */
  async function loadNorthInterval() {
    try {
      const cfg = await getConfig()
      northInterval.value =
        cfg.mqtt?.enabled && cfg.mqtt.publish_interval > 0
          ? cfg.mqtt.publish_interval
          : FALLBACK_NORTH_INTERVAL
    } catch {
      // 无配置读取权限或网关暂时不可达：沿用兜底值
    }
  }

  /**
   * 把点位建议批量建成点位（走已有的批量导入写入口，不新增后端能力）。
   *
   * 字段映射有两处同名不同义，必须显式转换：
   * - 建议的 `address` 是 0 基起始偏移、`address_num` 是连续寄存器个数；
   * - 点位的 `address_num` 是 0 基偏移、`register_count` 才是个数。
   * 直传会让点位寻址落到错误寄存器。
   *
   * @returns 实际提交的点位；取消确认 / 无建议 / 失败时为 null
   */
  async function batchCreatePoints(): Promise<PointConfig[] | null> {
    const scan = currentScan.value
    const device = options.device?.value ?? devices.value.find((d) => d.id === batchDeviceId.value)
    if (!scan) return null
    if (!device) { ElMessage.warning('请先选择目标设备'); return null }
    if (!suggestions.value.length) { ElMessage.warning('暂无点位建议'); return null }
    const fc = FC_BY_REG_TYPE[scan.regType] ?? 3
    const interval = clampInterval(batchInterval.value, northInterval.value)
    const points = suggestions.value.map((s) => {
      const offset = Number.parseInt(s.address, 10)
      return defaultPointConfig({
        id: `${device.id}_${s.address}`,
        name: s.name,
        device_id: device.id,
        bus: device.bus,
        protocol: device.protocol,
        address: modbusAddressOf(fc, offset) || s.address,
        slave_id: scan.slaveId,
        address_num: Number.isFinite(offset) ? offset : null,
        function_code: fc,
        register_count: s.address_num,
        interval,
      })
    })
    // 覆盖语义：同 ID 会覆盖已有点位，调用方必须先让用户确认，取消则一条都不写
    if (options.confirmBatch && !(await options.confirmBatch(points))) return null
    creating.value = true
    try {
      await batchImportPoints(points)
      if (options.onBatchCreated) await options.onBatchCreated(points)
      else ElMessage.success(`已为设备 ${device.name} 批量创建 ${points.length} 个点位`)
      showSuggestions.value = false
      return points
    } catch (e) {
      ElMessage.errorAction(e, '批量建点位失败')
      return null
    } finally {
      creating.value = false
    }
  }

  // 点位建议表
  const suggestionColumns: ColumnDef<SuggestionRow>[] = [
    { key: 'name', title: '点位名称建议' },
    { key: 'address', title: '起始地址', width: 100 },
    { key: 'address_num', title: '寄存器数量', width: 100 },
    actionColumn<SuggestionRow>({
      width: 100,
      cell: (row) => h(ElButton, { size: 'small', type: 'primary', link: true, onClick: () => copySuggestion(row) }, () => '复制'),
    }),
  ]

  // 扫描历史表
  const historyColumns: ColumnDef<ScanResult>[] = [
    timeColumn<ScanResult>('createdAt'),
    { key: 'bus', title: '总线', width: 180 },
    { key: 'slaveId', title: '从站', width: 80 },
    { key: 'startAddr', title: '地址范围', width: 140, cell: (row) => `${row.startAddr} - ${row.endAddr}` },
    { key: 'responded', title: '响应/总数', width: 120, cell: (row) => `${row.responded} / ${row.total}` },
    {
      key: 'status',
      title: '状态',
      width: 90,
      // DD-02：failed / aborted 不能都显示成「进行中」。
      cell: (row) => {
        const map: Record<string, { type: 'success' | 'warning' | 'danger' | 'info'; text: string }> = {
          done: { type: 'success', text: '完成' },
          running: { type: 'warning', text: '进行中' },
          failed: { type: 'danger', text: '失败' },
          aborted: { type: 'info', text: '已中止' },
        }
        const s = map[row.status] ?? { type: 'info' as const, text: row.status }
        return h(ElTag, { size: 'small', type: s.type }, () => s.text)
      },
    },
    actionColumn<ScanResult>({
      width: 90,
      cell: (row) => h(ElButton, { size: 'small', type: 'danger', link: true, onClick: () => removeScan(row) }, () => '删除'),
    }),
  ]

  onMounted(() => {
    void loadHistory()
    void loadNorthInterval()
  })
  // 卸载时除了停轮询，还要拦住「startScan 在飞、组件已卸载」后再开轮询的情况（见 disposed）。
  onUnmounted(stopScan)

  return {
    busOptions,
    targetsLoading,
    bus,
    capsLoaded,
    capsFailed,
    selectedBusProtocol,
    scanSupported,
    slaveId,
    regType,
    startAddr,
    endAddr,
    scanning,
    scanError,
    currentScan,
    history,
    showSuggestions,
    suggesting,
    suggestions,
    suggestionColumns,
    batchDeviceId,
    batchInterval,
    batchDeviceOptions,
    creating,
    batchCreatePoints,
    historyColumns,
    gridInfo,
    startScanFn,
    stopScan,
    exportScan,
    viewSuggestions,
  }
}
