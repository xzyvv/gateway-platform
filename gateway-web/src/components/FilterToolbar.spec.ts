import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import FilterToolbar, { type FilterField } from './FilterToolbar.vue'

/**
 * 查询/重置按钮是日志与审计页的唯一手动检索入口。
 * search/reset 一旦声明为 emits，监听器就不会再出现在 $attrs 里，
 * 因此「是否渲染按钮」必须依据 vnode.props 判断，否则按钮会整页消失。
 */
const fields: FilterField[] = [
  { key: 'kw', type: 'input', placeholder: '关键词' },
  { key: 'level', type: 'select', placeholder: '级别', options: ['info', 'error'] },
]

function mountToolbar(props: Record<string, unknown> = {}) {
  return mount(FilterToolbar, {
    props: { modelValue: { kw: '', level: '' }, fields, ...props },
  })
}

describe('FilterToolbar 查询/重置按钮', () => {
  it('父组件监听 @search 时必须渲染按钮，点击分别发出 search/reset', async () => {
    const wrapper = mountToolbar({ onSearch: () => {}, onReset: () => {} })

    const searchBtn = wrapper.findAll('button').find((b) => b.text().includes('查询'))
    const resetBtn = wrapper.findAll('button').find((b) => b.text().includes('重置'))
    expect(searchBtn, '监听 @search 时查询按钮必须存在').toBeTruthy()
    expect(resetBtn, '监听 @reset 时重置按钮必须存在').toBeTruthy()

    await searchBtn!.trigger('click')
    await resetBtn!.trigger('click')
    expect(wrapper.emitted('search')).toHaveLength(1)
    expect(wrapper.emitted('reset')).toHaveLength(1)
  })

  it('纯本地过滤（未监听 @search/@reset）时不渲染按钮', () => {
    const wrapper = mountToolbar()
    expect(wrapper.findAll('button').some((b) => b.text().includes('查询'))).toBe(false)
    expect(wrapper.findAll('button').some((b) => b.text().includes('重置'))).toBe(false)
  })

  it('输入框回车可触发查询，避免只能点按钮', async () => {
    const wrapper = mountToolbar({ onSearch: () => {} })
    await wrapper.get('input[placeholder="关键词"]').trigger('keyup.enter')
    expect(wrapper.emitted('search')).toHaveLength(1)
  })

  it('下拉字段变更立即下发新筛选值并触发查询', async () => {
    const wrapper = mountToolbar({ onSearch: () => {} })
    const select = wrapper.findComponent({ name: 'ElSelect' })
    expect(select.exists(), '级别下拉必须渲染').toBe(true)

    select.vm.$emit('update:modelValue', 'error')
    await wrapper.vm.$nextTick()

    const changes = wrapper.emitted('update:modelValue')
    expect(changes).toBeTruthy()
    expect(changes![0]![0]).toEqual({ kw: '', level: 'error' })
    expect(wrapper.emitted('search')).toHaveLength(1)
  })
})
