/**
 * 点位导出面板的范围计算与执行。
 *
 * 导出范围只认**配置点位**：模板展开行不在配置里，导回去会被固化成显式点位，
 * 运行期与模板展开结果重复。面板上抛「范围 + 格式」，这里按范围取 id 集合再调导出动作。
 */
import { computed, ref, type Ref } from 'vue'
import type { PointRowView } from '@/composables/devices/usePoints'
import type { PointsExportOptions } from '@/composables/devices/usePoints/export'
import type { ExportFormat, ExportScope } from '@/views/points/components/PointExportPanel.vue'

export interface PointExportDeps {
  /** 展示用清单（配置点位 + 模板展开行） */
  mergedPoints: Ref<PointRowView[]>
  /** 当前筛选命中的全量行（含模板展开行） */
  matched: Ref<PointRowView[]>
  selectedDevice: Ref<string>
  allDevices: Ref<boolean>
  /** usePoints 提供的导出动作：返回 true 表示真正下载成功 */
  doExportPoints: (format: string, options?: PointsExportOptions) => Promise<boolean>
}

export function usePointExport(deps: PointExportDeps) {
  const { mergedPoints, matched, selectedDevice, allDevices, doExportPoints } = deps

  /** 导出范围面板：默认跟随当前设备，避免误导出全网关配置 */
  const exportPanelVisible = ref(false)

  /** 当前设备的显式配置点位（未选设备时为空，避免把「全部」误标成「当前设备」） */
  const deviceConfigRows = computed(() => selectedDevice.value && !allDevices.value
    ? mergedPoints.value.filter((p) => p._source !== 'template')
    : [])
  const deviceConfigIds = computed(() => deviceConfigRows.value.map((p) => p.id))

  /** 当前筛选命中的显式配置点位（matched 含模板展开行，导出时必须剔除） */
  const filteredConfigRows = computed(() => matched.value.filter((p) => p._source !== 'template'))
  const filteredConfigIds = computed(() => filteredConfigRows.value.map((p) => p.id))

  /** 面板上抛「范围 + 格式」，这里按范围取 id 集合并执行导出 */
  async function confirmExport(payload: { scope: ExportScope; format: ExportFormat }): Promise<void> {
    const exported = await doExportPoints(payload.format, {
      scope: payload.scope,
      ids: payload.scope === 'device'
        ? deviceConfigIds.value
        : payload.scope === 'filtered'
          ? filteredConfigIds.value
          : [],
    })
    // 只有真正下载成功才关闭面板；失败/取消时保留范围与格式，便于直接重试
    if (exported) exportPanelVisible.value = false
  }

  return { exportPanelVisible, deviceConfigIds, filteredConfigIds, confirmExport }
}
