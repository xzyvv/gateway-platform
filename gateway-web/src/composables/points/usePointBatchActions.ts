/**
 * 点位清单的批量操作入口状态。
 *
 * 统一批量表格（编辑 / 生成）、表计地址修复、点位导入三类抽屉的可见性与模式放在一起，
 * 页面只负责在「更多」菜单与工具栏里把它们接出来。
 */
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { deviceBatchImportLink } from '@/router/links'

export interface PointBatchActionsDeps {
  /** 批量提交 / 导入成功后重拉清单 */
  loadPoints: () => Promise<void> | void
}

export function usePointBatchActions(deps: PointBatchActionsDeps) {
  const router = useRouter()
  const { loadPoints } = deps

  /** 统一批量表格：选中行优先；没有勾选时可对当前设备全部配置行做批量编辑。 */
  const batchGridVisible = ref(false)
  const batchGridMode = ref<'edit' | 'generate'>('edit')
  const meterRepairVisible = ref(false)
  const pointImportVisible = ref(false)

  function openBatchEdit(): void {
    batchGridMode.value = 'edit'
    batchGridVisible.value = true
  }

  function openBatchGenerate(): void {
    batchGridMode.value = 'generate'
    batchGridVisible.value = true
  }

  async function onBatchSubmitted(): Promise<void> {
    await loadPoints()
  }

  async function onPointsImported(): Promise<void> {
    await loadPoints()
  }

  function goLegacyBatchImport(): void {
    pointImportVisible.value = false
    void router.push(deviceBatchImportLink())
  }

  return {
    batchGridVisible,
    batchGridMode,
    meterRepairVisible,
    pointImportVisible,
    openBatchEdit,
    openBatchGenerate,
    onBatchSubmitted,
    onPointsImported,
    goLegacyBatchImport,
  }
}
