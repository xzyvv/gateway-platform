/**
 * 批量导出 · 点位配置（CSV 精简 / CSV 完整 / JSON）
 *
 * 三种格式对应批量导入页的三条回灌路径，导出后可直接改完再导回：
 * - CSV 精简档：10 列，与「批量导入」的精简模板逐列一致，Excel 里改地址/变比最顺手。
 *   配合导入页的**合并**模式，导回时未出现的列保留原值，不丢 scale/unit/公式等字段。
 * - CSV 完整档：全部可平铺字段（含 scale、unit、公式、告警阈值、可写标记等），
 *   用于「导出 → 改 → 原样导回」的闭环。聚合配置是嵌套结构，CSV 装不下，不在其中。
 * - JSON：`PointConfig[]` 原样快照，可整体粘贴到批量导入页的「粘贴 JSON」。
 *
 * 导出范围是**配置点位**（后端 `GET /api/point-tools/export` 读 `cfg.points`），
 * 不含模板设备展开出来的点位：展开点位不在配置里，导回去会被固化成显式点位，
 * 运行期与模板展开结果重复。
 */
import { ref } from 'vue'
import { ElMessage } from '@/utils/ui/feedbackMessage'
import { exportPoints } from '@/api/acquisition/points'
import { confirmAction } from '@/utils/ui/confirm'
import { downloadTableCsv, fileTimestamp, triggerDownload } from '@/utils/csv/exportCsv'
import {
  POINT_FIELDS_BASIC,
  POINT_FIELDS_FULL,
  formatPointCell,
  type PointFieldSpec,
} from '@/utils/device/pointFields'
import { extractErrorReason } from '@/utils/error/errorHandler'

/** 导出格式：精简 CSV / 完整 CSV / JSON 快照 */
export type PointsExportFormat = 'csv-basic' | 'csv-full' | 'json'

/**
 * 导出范围：
 * - all：全部配置点位（历史行为）
 * - device：当前选中设备的配置点位
 * - filtered：当前关键词/高级筛选命中的配置点位（不含模板展开行）
 */
export type PointsExportScope = 'all' | 'device' | 'filtered'

export interface PointsExportOptions {
  scope?: PointsExportScope
  /** device/filtered 范围对应的点位 id 集合；由调用方按当前清单状态提供 */
  ids?: string[]
}

/** 从下拉命令 `scope:format` 解析范围与格式；裸格式名按 all 处理（兼容旧调用/测试） */
export function parseExportCommand(command: string): { scope: PointsExportScope; format: string } {
  const sep = command.indexOf(':')
  if (sep < 0) return { scope: 'all', format: command }
  const scope = command.slice(0, sep)
  const format = command.slice(sep + 1)
  return {
    scope: scope === 'device' || scope === 'filtered' ? scope : 'all',
    format,
  }
}

/** 各档位的字段清单与列语义说明 */
const CSV_PRESETS: Record<'csv-basic' | 'csv-full', { fields: PointFieldSpec[]; hint: string }> = {
  'csv-basic': {
    fields: POINT_FIELDS_BASIC,
    hint: '精简 10 列（id / 名称 / 设备 / 总线 / 协议 / 地址 / 从站 / 地址偏移 / CT / PT）。'
      + '导回时若选「合并」模式，未出现的列保留原值；出现的列留空表示清空该字段。',
  },
  'csv-full': {
    fields: POINT_FIELDS_FULL,
    hint: '完整字段导出（含 scale、offset、unit、公式、告警阈值、可写标记等）。'
      + '导回时同样是按列覆盖，出现的列留空表示清空该字段；聚合配置是嵌套结构，不在 CSV 内。',
  },
}

/**
 * 按当前清单范围裁剪配置点位。
 *
 * 用 id 集合而不是 device_id 过滤：模板展开行与配置行可能同名，且旧配置的
 * device_id 可能为空但总线/前缀仍属于某设备；id 是当前清单已经确认过的范围，
 * 与用户在表格里看到的行严格一致。未提供 ids 时返回空集，避免把「范围导出」
 * 静默退化成「全部导出」。
 */
export function filterPointsByScope<T extends { id: string }>(
  points: T[] | undefined,
  scope: PointsExportScope,
  ids?: string[],
): T[] {
  const list = points ?? []
  if (scope === 'all') return list
  if (!ids?.length) return []
  const allowed = new Set(ids)
  return list.filter((p) => allowed.has(p.id))
}

/** 导出中的状态 + 触发入口 */
export function createPointExport() {
  const exporting = ref(false)

  /**
   * CSV 导出前的语义说明。
   *
   * @returns true = 用户确认继续；false = 取消（含直接关闭弹窗）
   */
  async function confirmCsvSemantics(format: 'csv-basic' | 'csv-full'): Promise<boolean> {
    return confirmAction({
      message: CSV_PRESETS[format].hint,
      title: '导出 CSV 说明',
      type: 'info',
      confirmText: '继续导出',
    })
  }

  /**
   * @param format 下拉命令：`[scope:]format`，如 `device:csv-basic`；非法格式直接忽略
   * @param options 非 all 范围时必须提供当前清单的 id 集合
   */
  async function doExport(format: string, options: PointsExportOptions = {}): Promise<boolean> {
    const parsed = parseExportCommand(format)
    const exportFormat = parsed.format
    const scope = options.scope ?? parsed.scope
    if (exportFormat !== 'csv-basic' && exportFormat !== 'csv-full' && exportFormat !== 'json') return false
    if (exporting.value) return false
    // 用户取消说明弹窗不是失败，但也不应由调用方当成“已导出”关闭范围面板
    if (exportFormat !== 'json' && !(await confirmCsvSemantics(exportFormat))) return false
    exporting.value = true
    try {
      const { points } = await exportPoints()
      const scopedPoints = filterPointsByScope(points, scope, options.ids)
      if (!scopedPoints || scopedPoints.length === 0) {
        const hint = scope === 'all'
          ? '没有可导出的配置点位（模板设备展开出的点位不在导出范围）'
          : '当前范围内没有可导出的配置点位（筛选命中的模板展开点位不参与导出）'
        ElMessage.warning(hint)
        return false
      }
      const stamp = fileTimestamp()
      if (exportFormat === 'json') {
        triggerDownload(
          new Blob([JSON.stringify(scopedPoints, null, 2)], { type: 'application/json' }),
          `points-${stamp}.json`,
        )
      } else {
        const { fields } = CSV_PRESETS[exportFormat]
        const rows = scopedPoints.map((p) => fields.map((f) => formatPointCell(f, p[f.key])))
        // 走统一出口：公式注入防护 + RFC 4180 转义 + UTF-8 BOM
        downloadTableCsv(fields.map((f) => f.column), rows, `points-${stamp}.csv`)
      }
      ElMessage.success(`已导出 ${scopedPoints.length} 个点位`)
      return true
    } catch (e) {
      ElMessage.error(`导出失败：${extractErrorReason(e, '未知错误')}`)
      return false
    } finally {
      exporting.value = false
    }
  }

  return { exporting, doExport }
}
