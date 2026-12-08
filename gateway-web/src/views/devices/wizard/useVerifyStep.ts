/**
 * 部署向导 · 第 5 步（验证采集）的状态与真实接口调用。
 *
 * 历史设备可能包含大量点位。为避免一次验证产生无限读取请求：
 * - 超过单次上限时按等距抽样选择点位（固定包含首尾，结果可重复）；
 * - 按小批顺序读取，批次之间让出主线程并更新进度；
 * - 成功 / 失败逐条列出，不做「假成功」兜底。
 *
 * 这里持有验证相关的全部响应式状态，页面只把状态透传给子组件渲染。
 */
import { computed, ref } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { useReadPointNow } from '@/composables/data/useReadPointNow'
import { toPointReadView } from '@/utils/device/pointReadResult'
import type { PointConfig } from '@/api/types'
import type { ReadResult, VerifyProgress } from './types'
import { useUnmountedGuard } from '@/composables/core/useUnmountedGuard'
import { planVerification, WIZARD_VERIFY_BATCH_SIZE, WIZARD_VERIFY_SAMPLE_LIMIT } from './verifyPlan'

/** 批次间让出主线程，使进度条/表格有机会渲染；不引入人工延迟。 */
function yieldToUi(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

export function useVerifyStep() {
  const { readSequential } = useReadPointNow()
  /** 采集测试进行中 */
  const verifying = ref(false)
  /** 至少有一个被抽检点位读取成功 */
  const verified = ref(false)
  /** 测试结论文案 */
  const verifySummary = ref('')
  /** 是否有失败点位 */
  const verifyFailed = ref(false)
  /** 逐点读取结果（只包含本轮实际读取的点位） */
  const readResults = ref<ReadResult[]>([])
  /** 本轮抽样/分批进度；null 表示尚未开始 */
  const progress = ref<VerifyProgress | null>(null)
  /** 本轮实际读取成功数（供结论与测试断言使用） */
  const successCount = ref(0)
  /** 本轮实际完成读取数（含失败） */
  const completedCount = ref(0)

  const progressPercent = computed(() => {
    const current = progress.value
    if (!current || current.total === 0) return 0
    return Math.min(100, Math.round((current.completed / current.total) * 100))
  })

  /** 组件卸载后不再继续读后续批次或回写状态 */
  const { isUnmounted } = useUnmountedGuard()

  function resetRound(): void {
    verified.value = false
    readResults.value = []
    verifySummary.value = ''
    verifyFailed.value = false
    successCount.value = 0
    completedCount.value = 0
  }

  /** 逐批执行采集测试 */
  async function verify(points: PointConfig[]) {
    if (!points.length) {
      ElMessage.warning('没有可读的点位')
      return
    }
    // 防止用户重复点击导致两组批次同时占用总线。
    if (verifying.value) return

    const plan = planVerification(points.map((point) => point.id))
    const byId = new Map(points.map((point) => [point.id, point]))

    verifying.value = true
    resetRound()
    progress.value = {
      total: plan.selectedIds.length,
      completed: 0,
      batchIndex: 0,
      batchCount: plan.batches.length,
      pointCount: plan.totalCount,
      omittedCount: plan.omittedCount,
      sampled: plan.sampled,
    }

    let ok = 0
    let completed = 0
    let stopped = false

    for (let batchIndex = 0; batchIndex < plan.batches.length; batchIndex++) {
      if (isUnmounted()) {
        stopped = true
        break
      }
      const batch = plan.batches[batchIndex]!
      progress.value = {
        ...progress.value!,
        batchIndex: batchIndex + 1,
      }

      await readSequential(batch, {
        shouldStop: () => isUnmounted(),
        onResult: (outcome) => {
          const point = byId.get(outcome.pointId)
          if (outcome.ok) ok++
          completed++
          const name = point ? point.name || point.id : outcome.pointId
          // 逐条结果走统一呈现：失败项必须带后端原因与处置建议，不能只剩一列「数值」
          const view = toPointReadView(outcome)
          readResults.value.push({
            name,
            id: outcome.pointId,
            ok: view.ok,
            value: view.ok ? view.valueText : '—',
            quality: view.qualityCode,
            readAt: view.readAt,
            reason: view.ok ? '' : view.reason || '无响应',
            advice: view.advice,
          })
          completedCount.value = completed
          successCount.value = ok
          if (progress.value) progress.value = { ...progress.value, completed }
        },
      })

      if (isUnmounted()) {
        stopped = true
        break
      }
      // 最后一批不再额外等待；其余批次让出主线程刷新进度。
      if (batchIndex < plan.batches.length - 1) await yieldToUi()
    }

    if (isUnmounted()) return

    const failed = Math.max(0, completed - ok)
    verifyFailed.value = failed > 0
    verified.value = ok > 0

    if (stopped) {
      verifySummary.value = `采集测试已中止：完成 ${completed}/${plan.selectedIds.length} 个抽检点位，成功 ${ok} 个，失败 ${failed} 个。`
    } else if (plan.sampled) {
      const range = `按等距抽样读取 ${plan.selectedIds.length}/${plan.totalCount} 个点位（上限 ${WIZARD_VERIFY_SAMPLE_LIMIT} 个，未读 ${plan.omittedCount} 个）`
      verifySummary.value = failed
        ? `${range}：成功 ${ok} 个，失败 ${failed} 个。失败项请核对从站地址、寄存器地址与数据类型；未抽检点位不代表已通过。`
        : `${range}：已读取的 ${ok} 个点位成功；未抽检的 ${plan.omittedCount} 个点位不代表已验证。`
    } else if (failed) {
      verifySummary.value = `采集测试完成：成功 ${ok} 个，失败 ${failed} 个。失败项请核对从站地址、寄存器地址与数据类型。`
    } else {
      verifySummary.value = `采集测试完成：${ok} 个点位全部读取成功。`
    }

    if (failed) {
      ElMessage.warning(plan.sampled
        ? '部分抽检点位读取失败，请按提示核对配置'
        : '部分点位读取失败，请按提示核对配置')
    } else if (!stopped) {
      ElMessage.success(plan.sampled ? `已完成 ${ok} 个抽检点位` : '已读取全部点位')
    }

    if (progress.value) {
      progress.value = { ...progress.value, completed }
    }
    verifying.value = false
  }

  return {
    verifying,
    verified,
    verifySummary,
    verifyFailed,
    readResults,
    progress,
    progressPercent,
    successCount,
    completedCount,
    sampleLimit: WIZARD_VERIFY_SAMPLE_LIMIT,
    batchSize: WIZARD_VERIFY_BATCH_SIZE,
    verify,
  }
}
