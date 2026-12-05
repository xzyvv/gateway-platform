/**
 * 「当前异常」信号源（告警收敛后的唯一入口）
 *
 * 原先异常聚合只挂在运行总览（useDashboardData 内部派生），现场要判断「现在有没有问题」
 * 必须先回总览。收敛后总览只留一张跳转卡，完整清单改由「系统 › 日志与审计 › 当前异常」
 * 承载，本 composable 就是那一页的数据层。
 *
 * 判定口径与改造前完全一致（不新增任何判定逻辑）：
 * - 健康类信号：useHealthReport 的共享 Store 快照（后端 build_health_problems 判定）；
 * - 配置类信号：后端 /api/config/validate 的体检结果，5 分钟低频拉取；
 * - 网关可达性：gateway store 的健康探针错误，只用于「健康检查未通过」那一条。
 *
 * 请求不重复：健康报告走 Store 的 10s TTL；总览与本页不会同时挂载（不同路由），
 * 因此两处各自轮询不会叠加成双倍流量。
 */
import { ref } from 'vue'
import { getConfig } from '@/api/uplink/config'
import { listTemplates } from '@/api/acquisition/templates'
import { loadConfigHealthIssues, type ConfigHealthIssue } from '@/composables/config/configHealth'
import { usePolling } from '@/composables/core/usePolling'
import { useGatewayStore } from '@/stores/gateway'
import { useHealthReport } from '@/composables/system/useHealthReport'
import { useHealthSignals } from './useHealthSignals'

/** 配置体检周期：配置只在人工改动时变化，无需跟随健康快照的 10s 刷新 */
const CONFIG_HEALTH_INTERVAL_MS = 300_000
/** 健康报告轮询周期：与 Store 的 10s TTL 对齐，避免空转打请求 */
const HEALTH_REPORT_INTERVAL_MS = 10_000

export function useAttentionSignals() {
  const gateway = useGatewayStore()
  const { report, refresh: refreshReport } = useHealthReport()
  const configIssues = ref<ConfigHealthIssue[]>([])

  /**
   * 拉取配置体检结果。
   * 校验请求失败时保留上一次结果：体检是附加信号，不该把已有问题清单清空。
   */
  async function refreshConfigIssues(): Promise<void> {
    const [cfgRes, tplRes] = await Promise.allSettled([getConfig(), listTemplates()])
    if (cfgRes.status !== 'fulfilled') return
    const templateNames = new Set(
      tplRes.status === 'fulfilled' ? tplRes.value.map((t) => t.name) : [],
    )
    try {
      configIssues.value = await loadConfigHealthIssues(cfgRes.value, templateNames)
    } catch {
      /* 忽略：保留上一次体检结果 */
    }
  }

  usePolling(() => refreshReport(), HEALTH_REPORT_INTERVAL_MS)
  usePolling(refreshConfigIssues, CONFIG_HEALTH_INTERVAL_MS)

  const signals = useHealthSignals(
    () => report.value,
    () => !gateway.errors.health,
    () => configIssues.value,
  )

  /** 手动刷新：健康报告绕过 TTL 立即重取，配置体检同步重算 */
  async function refresh(): Promise<void> {
    await Promise.allSettled([refreshReport(true), refreshConfigIssues()])
  }

  return { signals, refresh }
}
