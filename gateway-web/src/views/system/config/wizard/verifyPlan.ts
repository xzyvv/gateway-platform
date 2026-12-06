/**
 * 部署向导 · 采集验证的抽样与分批计划。
 *
 * 历史设备可能有几十上百个点位。一次性逐点读取会让单次向导长时间占用串口/设备，
 * 且页面没有任何进度反馈。这里把“本次读哪些点”收敛为纯函数：
 * - 总数不超过上限时全部验证；
 * - 超过上限时按列表顺序等距抽样，固定包含首尾，结果可重复、不依赖随机数；
 * - 抽样结果再拆成小批，由调用方顺序执行，避免并发读抢占同一条总线。
 *
 * 注意：抽样通过只代表被读取的点位，不能在 UI 上表述为“全部点位验证成功”。
 */

/** 单次向导采集验证最多读取的点位数（硬上限）。 */
export const WIZARD_VERIFY_SAMPLE_LIMIT = 20

/** 每批顺序读取的点位数；批次之间让出主线程刷新进度。 */
export const WIZARD_VERIFY_BATCH_SIZE = 5

export interface VerificationPlan {
  /** 本次实际要读取的点位 id（已排序、去重）。 */
  selectedIds: string[]
  /** 按批拆分后的 selectedIds。 */
  batches: string[][]
  /** 原始点位总数。 */
  totalCount: number
  /** 本次未纳入读取的点位数。 */
  omittedCount: number
  /** 是否因为超过上限而进行了抽样。 */
  sampled: boolean
}

function positiveInteger(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/**
 * 生成等距抽样索引。
 *
 * 使用四舍五入把 [0, total-1] 均匀映射到 limit 个位置；因为 total > limit，
 * 相邻索引间隔大于 1，不会产生重复位置。
 */
function sampleIndices(total: number, limit: number): number[] {
  if (limit <= 1) return [0]
  const indices: number[] = []
  const last = total - 1
  for (let i = 0; i < limit; i++) {
    indices.push(Math.round((i * last) / (limit - 1)))
  }
  return [...new Set(indices)]
}

/**
 * 创建验证计划。
 *
 * @param pointIds 当前设备的全部点位 id（保持加载顺序）
 * @param limit 单次读取上限，默认 20；仅测试可显式覆盖
 * @param batchSize 每批大小，默认 5；仅测试可显式覆盖
 */
export function planVerification(
  pointIds: readonly string[],
  limit = WIZARD_VERIFY_SAMPLE_LIMIT,
  batchSize = WIZARD_VERIFY_BATCH_SIZE,
): VerificationPlan {
  const maxPoints = positiveInteger(limit, WIZARD_VERIFY_SAMPLE_LIMIT)
  const size = positiveInteger(batchSize, WIZARD_VERIFY_BATCH_SIZE)
  const totalCount = pointIds.length
  const sampled = totalCount > maxPoints
  const indices = sampled ? sampleIndices(totalCount, maxPoints) : pointIds.map((_, i) => i)
  const selectedIds = indices.map((index) => pointIds[index]!).filter((id) => !!id)

  const batches: string[][] = []
  for (let i = 0; i < selectedIds.length; i += size) {
    batches.push(selectedIds.slice(i, i + size))
  }

  return {
    selectedIds,
    batches,
    totalCount,
    omittedCount: totalCount - selectedIds.length,
    sampled,
  }
}
