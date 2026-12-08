/**
 * 点位清单的搜索与高级筛选。
 *
 * 筛选值与 URL 双向同步（`kw` / `source` / `writable` / `slave` / `quality`），刷新或分享链接能还原同一屏；
 * `matches` 直接交给 useTablePager 作为过滤谓词，页面不再各写一份筛选逻辑。
 */
import { computed, type Ref } from 'vue'
import { useQueryState } from '@/composables/core/useQueryState'
import { isPointAbnormal, type PointBackoffView } from '@/composables/data/usePointBackoff'
import type { FilterField } from '@/components/FilterToolbar.vue'
import type { PointRowView } from '@/composables/devices/usePoints'

export function usePointFilters(
  mergedPoints: Ref<PointRowView[]>,
  backoffByPoint: Ref<Record<string, PointBackoffView>>,
) {
  const keyword = useQueryState('kw')
  const sourceFilter = useQueryState('source')
  const writableFilter = useQueryState('writable')
  const slaveFilter = useQueryState('slave')
  const qualityFilter = useQueryState('quality')

  const pointFilterFields = computed<FilterField[]>(() => [
    { key: 'kw', type: 'input', placeholder: 'ID / 名称 / 地址 / 设备', ariaLabel: '搜索点位', width: 220 },
    {
      key: 'source', type: 'select', placeholder: '点位来源', width: 140, advanced: true,
      options: [
        { label: '配置点位', value: 'config' },
        { label: '模板展开', value: 'template' },
      ],
    },
    {
      key: 'writable', type: 'select', placeholder: '读写属性', width: 130, advanced: true,
      options: [
        { label: '可写', value: 'true' },
        { label: '只读', value: 'false' },
      ],
    },
    {
      key: 'slave', type: 'select', placeholder: '从站地址', width: 120, advanced: true,
      options: [...new Set(mergedPoints.value.map((p) => p.slave_id).filter((v) => v !== null && v !== undefined))]
        .sort((a, b) => Number(a) - Number(b))
        .map((v) => ({ label: `从站 ${v}`, value: String(v) })),
    },
    {
      // 现场最常见的排查起点：「哪些点位读不到数」——按退避快照直接筛，不必逐行看质量列
      key: 'quality', type: 'select', placeholder: '通信质量', width: 130, advanced: true,
      options: [
        { label: '只看异常', value: 'abnormal' },
        { label: '采集正常', value: 'normal' },
      ],
    },
  ])

  const filterValues = computed({
    get: () => ({
      kw: keyword.value,
      source: sourceFilter.value,
      writable: writableFilter.value,
      slave: slaveFilter.value,
      quality: qualityFilter.value,
    }),
    set: (value) => {
      keyword.value = String(value.kw ?? '')
      sourceFilter.value = String(value.source ?? '')
      writableFilter.value = String(value.writable ?? '')
      slaveFilter.value = String(value.slave ?? '')
      qualityFilter.value = String(value.quality ?? '')
    },
  })

  const hasFilters = computed(() => Object.values(filterValues.value).some(Boolean))

  function clearPointFilters(): void {
    filterValues.value = { kw: '', source: '', writable: '', slave: '', quality: '' }
  }

  const kw = computed(() => keyword.value.trim().toLowerCase())

  /** 分页入口的过滤谓词：来源 / 读写 / 从站为精确筛选，关键词覆盖 ID/名称/地址/总线/设备 */
  function matches(p: PointRowView): boolean {
    if (sourceFilter.value === 'template' && p._source !== 'template') return false
    if (sourceFilter.value === 'config' && p._source === 'template') return false
    if (writableFilter.value && String(!!p.writable) !== writableFilter.value) return false
    if (slaveFilter.value && String(p.slave_id ?? '') !== slaveFilter.value) return false
    if (qualityFilter.value) {
      // 异常判定统一走 usePointBackoff，避免与质量列 / 退避监控页两套口径
      const abnormal = isPointAbnormal(backoffByPoint.value[p.id])
      if (qualityFilter.value === 'abnormal' && !abnormal) return false
      if (qualityFilter.value === 'normal' && abnormal) return false
    }
    return !kw.value ||
      [p.id, p.name, p.address, p.bus, p._deviceName, p.deviceId, String(p.slave_id ?? '')]
        .some((v) => String(v ?? '').toLowerCase().includes(kw.value))
  }

  return {
    keyword,
    sourceFilter,
    writableFilter,
    slaveFilter,
    qualityFilter,
    pointFilterFields,
    filterValues,
    hasFilters,
    clearPointFilters,
    matches,
  }
}
