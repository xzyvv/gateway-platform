import { defineComponent, h, inject, Teleport, type InjectionKey, type Ref, type VNode } from 'vue'

export interface PageHeaderActionsTarget {
  id: string
  ready: Ref<boolean>
}

/**
 * 页头动作传送目标。
 *
 * HubShell 在标题行提供同名 target；业务页只需把高频主操作包进
 * <PageHeaderActions>，无需把按钮逐个提升到 Hub 元数据。
 * 脱离 HubShell（例如独立页面或组件单测）时原地渲染，不影响原有工具栏。
 */
export const pageHeaderActionsKey: InjectionKey<PageHeaderActionsTarget> = Symbol('pageHeaderActions')

export default defineComponent({
  name: 'PageHeaderActions',
  setup(_, { slots }) {
    const target = inject(pageHeaderActionsKey, null)
    return () => {
      const nodes = slots.default?.() ?? []
      if (!target) return h('div', { class: 'page-header-actions-fallback' }, nodes)
      // 目标尚未挂载时先不生成内联占位；就绪后直接创建 Teleport，
      // 避免 disabled 切换把同一组节点从内容区迁到页头时产生锚点丢失。
      if (!target.ready.value) return null
      return h(Teleport, { to: `#${target.id}` }, nodes as VNode[])
    }
  },
})
