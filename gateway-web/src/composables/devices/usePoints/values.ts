import { ElMessage } from '@/utils/ui/feedbackMessage'
import { useReadPointNow } from '@/composables/data/useReadPointNow'
import { pointReadFailureText, pointReadSuccessText, toPointReadView } from '@/utils/device/pointReadResult'
import type { PointRowView } from './types'

/**
 * 点位当前值读取
 *
 * 手动读一次点位实时值：成功给当前值 + 质量 + 读取时间，失败给后端原因 + 处置建议。
 * 呈现统一走 `utils/device/pointReadResult`，与验证采集、点位读写、连接测试同一份口径，
 * 本模块只负责「点一下读一次」这一个触发动作。
 */
export function createPointValues() {
  const { readOnce } = useReadPointNow()

  async function readPoint(row: Pick<PointRowView, 'id'>) {
    const view = toPointReadView(await readOnce(row.id))
    if (!view.ok) {
      ElMessage.warning(pointReadFailureText(row.id, view))
      return
    }
    ElMessage.success(pointReadSuccessText(row.id, view))
  }

  return { readPoint }
}
