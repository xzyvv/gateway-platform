/**
 * 日志视图的数据适配器（实时日志 / 配置审计）。
 *
 * 「日志与审计」页原本是两套载体：Logs.vue 与 ConfigAuditLog.vue 各自写了一遍
 * 卡片头部、过滤条与导出。现在视图壳（LogView.vue）只保留一份——头部状态、
 * FilterToolbar 公共过滤条（关键词 / 级别 / 时间范围 + 来源专属字段）与统一导出按钮；
 * 各来源退化为这里的适配器，只声明字段、取数与导出格式。
 *
 * 权限不在这里判断：审计分段是否可见仍由 router/access/tabPermissions 决定，
 * 适配器只管数据。
 */
import { computed, h, onMounted, reactive, ref, watch, type ComputedRef, type WritableComputedRef } from 'vue'
import { ElTag } from 'element-plus'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { useLogs } from '@/composables/system/useLogs'
import { useQueryState } from '@/composables/core/useQueryState'
import { useErrorDisplay } from '@/composables/core/useErrorDisplay'
import { useRequestGuard } from '@/composables/core/useRequestGuard'
import { useTablePager } from '@/composables/core/useTablePager'
import { timeColumn } from '@/composables/core/commonColumns'
import { listAuditLogs, type AuditFilter, type AuditLogEntry } from '@/api/system/auditLog'
import type { ColumnDef } from '@/components/DataTable.vue'
import type { FilterField } from '@/components/FilterToolbar.vue'
import { QUERY_KEYS } from '@/router/links'
import { logError } from '@/utils/logger'
import { formatDateTime } from '@/utils/time/datetime'
import { csvFilename, downloadTableCsv } from '@/utils/csv/exportCsv'

/** 日志来源键：与 LogsBoard 的分段名一致（分段条即来源切换） */
export type LogSourceKey = 'realtime' | 'audit'

/**
 * 视图壳消费的公共契约：两个来源结构一致，差异只体现在 supportsLevel /
 * supportsTimeRange 与各自的 body 成员上。
 */
export interface LogSourceShell {
  /** 卡片标题 */
  label: string
  /** 公共过滤条声明的字段（来源专属条件）；级别与时间范围走固定槽位 */
  fields: FilterField[]
  /** 过滤条 v-model 对象（键与 fields 对应） */
  filterModel: WritableComputedRef<Record<string, unknown>>
  /** 该来源是否提供「级别」过滤（实时日志有，审计记录没有级别） */
  supportsLevel: boolean
  /** 该来源是否提供「时间范围」过滤（审计有；实时日志正文没有结构化时间） */
  supportsTimeRange: boolean
  /** 槽位里的自定义控件已生效数量，用于「清除筛选(n)」 */
  extraActiveCount: ComputedRef<number>
  /** 服务端来源的查询 / 重置；本地即时过滤的来源不提供，过滤条据此隐藏按钮 */
  search?: () => void
  reset?: () => void
  /** 一键清除：复位来源自己的自定义控件（级别 / 时间范围 / 告警关键词） */
  clearFilters: () => void
  /** 统一导出入口：格式由来源决定（实时日志 .log 文本、配置审计 CSV） */
  exportAll: () => void
}

/**
 * 实时日志适配器：WebSocket 日志流，本地即时过滤（关键词正则 + 级别）。
 */
export function useRealtimeLogSource() {
  const {
    connected, reconnectAttempts, paused, logs, filter, alertKeywords, alertCount,
    atBottom, activeLevel, filteredLogs, logBox, renderItems, topPad, bottomPad,
    levels, logLevelClass, highlightLine, updateAlertRules, clearLogs, exportLogs,
    togglePause, onScroll, scrollToBottom,
  } = useLogs()

  // 关键词是唯一的声明字段：本地即时过滤，不需要「查询 / 重置」按钮
  const fields: FilterField[] = [
    { key: 'filter', type: 'input', placeholder: '过滤关键词（支持正则，如: ERROR|WARN）', ariaLabel: '过滤日志', width: 280 },
  ]
  const filterModel = computed<Record<string, unknown>>({
    get: () => ({ filter: filter.value }),
    set: (v) => { filter.value = String(v.filter ?? '') },
  })
  // 级别与告警关键词是过滤条槽位里的自定义控件，不在 fields 里声明
  const extraActiveCount = computed(() =>
    Number(activeLevel.value !== 'all') + Number(!!alertKeywords.value.trim()))

  function clearFilters(): void {
    filter.value = ''
    activeLevel.value = 'all'
    alertKeywords.value = ''
    updateAlertRules()
  }

  // 过滤关键词与级别与 URL 同步：切 tab 返回后还原（?filter=x&level=error）
  const qsFilter = useQueryState(QUERY_KEYS.filter)
  const qsLevel = useQueryState(QUERY_KEYS.level)
  if (qsFilter.value) filter.value = qsFilter.value
  if (qsLevel.value && levels.some((l) => l.key === qsLevel.value)) activeLevel.value = qsLevel.value
  watch([filter, activeLevel], ([f, lv]) => {
    qsFilter.value = f
    qsLevel.value = lv === 'all' ? '' : lv
  })
  // keep-alive / 同页再次跳转：外部链接改写 URL 后同步到日志过滤，自身写回值相等不会循环。
  // 空 filter 表示清除关键词；非法 level 忽略，避免把未知值写进按钮状态。
  watch([qsFilter, qsLevel], ([f, lv]) => {
    if (f !== filter.value) filter.value = f
    if (lv && levels.some((l) => l.key === lv) && lv !== activeLevel.value) activeLevel.value = lv
  })

  // ===== ERROR 计数播报（无障碍）=====
  // 读屏/挂机场景不逐行读日志流，只对「新增 ERROR」做 polite 播报：文本更新才触发
  // 播报且 5s 节流，日志风暴时不会连环打断；文案只报数量，不泄漏日志内容。
  const errorTotal = computed(() => {
    let n = 0
    for (const l of logs.value) if (logLevelClass(l.text) === 'log-error') n++
    return n
  })
  const errorAnnouncement = ref('')
  let lastAnnounceAt = 0
  watch(errorTotal, () => {
    const now = Date.now()
    if (now - lastAnnounceAt < 5000) return
    lastAnnounceAt = now
    errorAnnouncement.value = `日志出现 ERROR，累计 ${errorTotal.value} 条`
  })

  const shell: LogSourceShell = {
    label: '实时日志',
    fields,
    filterModel,
    supportsLevel: true,
    supportsTimeRange: false,
    extraActiveCount,
    clearFilters,
    exportAll: exportLogs,
  }

  return {
    ...shell,
    // 头部状态与动作
    connected, reconnectAttempts, paused, togglePause, clearAll: clearLogs,
    /** 空态要区分「被过滤掉了」和「真的没日志」 */
    hasFilter: computed(() => !!filter.value.trim() || activeLevel.value !== 'all'),
    // 过滤条槽位控件
    activeLevel, levels, alertKeywords, alertCount, updateAlertRules,
    // 正文渲染（计数直接读这两个数组：日志是 shallowRef 原地追加 + triggerRef，
    // 经由 computed 链读长度会在追加后拿到旧值）
    atBottom, logs, logBox, renderItems, topPad, bottomPad, filteredLogs,
    logLevelClass, highlightLine, onScroll, scrollToBottom, errorAnnouncement,
  }
}

/** 常用 action 前缀（仅作下拉快捷选项，输入也可自定义） */
const AUDIT_ACTIONS = [
  'config.update',
  'config.rollback',
  'ota.upload',
  'ota.rollback',
  'device.create',
  'device.update',
  'device.delete',
  'point.create',
  'point.update',
  'point.delete',
]

function actionType(a: string): 'primary' | 'success' | 'warning' | 'danger' | 'info' {
  if (a.includes('delete') || a.includes('rollback')) return 'danger'
  if (a.includes('create')) return 'success'
  if (a.includes('update')) return 'warning'
  if (a.includes('ota')) return 'info'
  return 'primary'
}

/**
 * 配置审计适配器：后端审计日志查询，服务端筛选 + 客户端分页。
 */
export function useAuditLogSource() {
  const { showToast } = useErrorDisplay()
  const logs = ref<AuditLogEntry[]>([])
  const loading = ref(false)
  const filter = reactive<AuditFilter>({
    action: undefined,
    target: undefined,
    source: undefined,
    ts_from: undefined,
    ts_to: undefined,
    limit: 200,
  })
  const timeRange = ref<[string, string] | null>(null)
  // 加载序号守卫：旧请求的审计日志不得覆盖新筛选条件的结果
  const loadGuard = useRequestGuard()

  // 筛选条件与 URL 双向同步：切 tab 返回后还原，且可刷新/分享带筛选的链接
  // （limit 在 query 中为字符串，还原时转数字；时间范围为自定义控件不持久化）
  // 动作筛选用 audit_action：深链动作键 action 归其它页独占，同名会互相污染。
  const qsAction = useQueryState(QUERY_KEYS.auditAction)
  const qsTarget = useQueryState('target')
  const qsSource = useQueryState('source')
  const qsLimit = useQueryState('limit')
  if (qsAction.value) filter.action = qsAction.value
  if (qsTarget.value) filter.target = qsTarget.value
  if (qsSource.value) filter.source = qsSource.value
  if (qsLimit.value) filter.limit = Number(qsLimit.value) || 200
  watch(
    () => [filter.action, filter.target, filter.source, filter.limit] as const,
    ([a, t, s, l]) => {
      qsAction.value = a ?? ''
      qsTarget.value = t ?? ''
      qsSource.value = s ?? ''
      qsLimit.value = l ? String(l) : ''
    },
  )

  // 客户端分页（后端无 limit 截断）；页码/每页行数由 DataTable 页脚接管。
  // 走 useTablePager 而非手写切片：每页行数偏好与点位/设备列表共享并持久化，
  // 越界夹页逻辑也不再各写一遍。
  const {
    page, pageSize, pageSizes, total, paged: pageData, reset: resetPage,
  } = useTablePager(logs, () => true, { pageSize: 20, syncUrl: true })

  // 审计日志表统一走 DataTable：列顺序/宽度与迁移前保持一致
  const columns: ColumnDef<AuditLogEntry>[] = [
    timeColumn<AuditLogEntry>('ts', { width: 180, format: (value) => (value ? formatDateTime(value as number) : '-') }),
    { key: 'source', title: '操作来源', width: 120, ellipsis: true },
    {
      key: 'action',
      title: '操作',
      width: 160,
      cell: (row) => h(ElTag, { size: 'small', effect: 'dark', round: true, type: actionType(row.action) }, () => row.action),
    },
    { key: 'target', title: '对象', minWidth: 180, ellipsis: true },
    { key: 'detail', title: '详情', minWidth: 240, ellipsis: true },
  ]

  // 筛选工具栏字段声明（action/limit 下拉 + target/source 输入；时间范围为自定义控件）
  const fields: FilterField[] = [
    { key: 'action', type: 'select', placeholder: '操作类型', width: 160, options: AUDIT_ACTIONS, advanced: true },
    { key: 'target', type: 'input', placeholder: '对象关键词', width: 160 },
    { key: 'source', type: 'input', placeholder: '操作者来源', width: 140, advanced: true },
    { key: 'limit', type: 'select', placeholder: '条数', width: 100, options: [100, 200, 500, 1000], clearable: false, advanced: true, defaultValue: 200 },
  ]

  // filter 是 reactive 对象，FilterToolbar 的 v-model 输出整体替换值，用 Object.assign 合并回去
  const filterModel = computed<Record<string, unknown>>({
    get: () => ({ ...filter }),
    set: (v) => { Object.assign(filter, v) },
  })
  const extraActiveCount = computed(() => (timeRange.value ? 1 : 0))

  function onTimeChange(val: [string, string] | null) {
    if (val && val.length === 2) {
      filter.ts_from = Number(val[0])
      filter.ts_to = Number(val[1])
    } else {
      filter.ts_from = undefined
      filter.ts_to = undefined
    }
    void load()
  }

  /** 一键清除：声明字段已由 FilterToolbar 复位，这里只清理自定义时间范围，避免重复查询。 */
  function clearTimeRange() {
    filter.ts_from = undefined
    filter.ts_to = undefined
    timeRange.value = null
    resetPage()
  }

  function reset() {
    filter.action = undefined
    filter.target = undefined
    filter.source = undefined
    filter.ts_from = undefined
    filter.ts_to = undefined
    filter.limit = 200
    timeRange.value = null
    resetPage()
    void load()
  }

  /**
   * 加载审计日志。
   *
   * 竞态守卫：连续改两次时间范围（或改完时间范围马上点「查询」）时，
   * 先发的请求后到 → 列表显示的时间范围与筛选器上的不一致。
   * 审计日志显示错数据比一般列表更严重，故加序号守卫。
   */
  async function load() {
    const seq = loadGuard.next()
    loading.value = true
    try {
      const data = await listAuditLogs({ ...filter })
      if (!loadGuard.isCurrent(seq)) return
      logs.value = data
      resetPage()
    } catch (e) {
      if (loadGuard.isCurrent(seq)) {
        showToast(e, '加载审计日志失败')
        logError('audit-log', e)
      }
    } finally {
      if (loadGuard.isCurrent(seq)) loading.value = false
    }
  }

  /** 统一导出：导出当前查询到的全部记录（不是当前页），供工单留证。 */
  function exportAll(): void {
    if (logs.value.length === 0) {
      ElMessage.warning('暂无审计记录可导出')
      return
    }
    downloadTableCsv(
      ['时间', '操作来源', '操作', '对象', '详情'],
      logs.value.map((r) => [r.ts ? formatDateTime(r.ts) : '-', r.source, r.action, r.target, r.detail]),
      csvFilename('config-audit'),
    )
    ElMessage.success(`已导出 ${logs.value.length} 条审计记录`)
  }

  onMounted(load)

  const shell: LogSourceShell = {
    label: '配置审计',
    fields,
    filterModel,
    supportsLevel: false,
    supportsTimeRange: true,
    extraActiveCount,
    search: () => { void load() },
    reset,
    clearFilters: clearTimeRange,
    exportAll,
  }

  return {
    ...shell,
    loading, total, pageData, columns, page, pageSize, pageSizes, timeRange, onTimeChange,
  }
}
