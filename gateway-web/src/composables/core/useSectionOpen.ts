import { nextTick, onMounted, ref, watch, type Ref } from 'vue'
import { useQueryState } from './useQueryState'

/**
 * 页内折叠块深链：`?sub=<name>` 打开对应折叠区，并滚动到可见位置。
 *
 * 背景：搜索索引会指向「页内的某个折叠区块」（如协议转换规则、调度优化建议），
 * 但折叠区默认收起且状态只存本地 ref，用户点搜索结果后落在页面顶部，
 * 仍要自己再找一遍——深链等于没生效。
 *
 * 语义与 SubTabPanel 的 `?sub=` 一致（都是页内分段名）：同一页面不要同时
 * 使用 SubTabPanel 和本 composable，避免两个消费者争用同一个 query key。
 */
export function useSectionOpen(
  name: string,
  scrollTarget?: () => HTMLElement | null,
): Ref<string[]> {
  const subParam = useQueryState('sub')
  const open = ref<string[]>(subParam.value === name ? [name] : [])

  // URL → 折叠区：搜索深链 / 浏览器前进后退 / 其它入口改 query
  watch(subParam, (v) => {
    const shouldOpen = v === name
    const isOpen = open.value.includes(name)
    if (shouldOpen && !isOpen) open.value = [name]
    else if (!shouldOpen && isOpen) open.value = []
  })

  // 折叠区 → URL：用户手动展开/收起后同步，刷新或分享仍停在同一区块
  watch(open, (v) => {
    if (v.includes(name)) {
      if (subParam.value !== name) subParam.value = name
      void nextTick(() => scrollTarget?.()?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
    } else if (subParam.value === name) {
      subParam.value = ''
    }
  })

  // 首屏就带 ?sub= 时也要滚动：watch(open) 不是 immediate，首次展开不会触发
  if (open.value.includes(name)) {
    onMounted(() => {
      void nextTick(() => scrollTarget?.()?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
    })
  }

  return open
}
