import { describe, it, expect } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { h, nextTick } from 'vue'
import { ElAlert } from 'element-plus'
import ImportValidatePreview from './ImportValidatePreview.vue'
import DataTable, { type ColumnDef } from '@/components/DataTable.vue'

interface PreviewRow {
  line: number
  name: string
  valid: boolean
  error: string
}

const columns: ColumnDef<PreviewRow>[] = [
  { key: 'line', title: '行号', width: 60 },
  { key: 'name', title: '名称', width: 120 },
  {
    key: 'error',
    title: '校验错误信息',
    minWidth: 160,
    cell: (row) => h('span', { class: 'error-text' }, row.error || '无'),
  },
]

function mountPreview(overrides: Partial<{
  rows: PreviewRow[]
  total: number
  valid: number
  invalid: number
  loading: boolean
}> = {}) {
  const rows = overrides.rows ?? [
    { line: 2, name: '温控器', valid: true, error: '' },
    { line: 3, name: '坏行', valid: false, error: '缺少设备 ID' },
  ]
  return mount(ImportValidatePreview, {
    props: {
      rows,
      // 泛型 SFC 直接 mount 时列类型会退化为 object；运行时的行与列均为 PreviewRow。
      columns: columns as unknown as ColumnDef<object>[],
      total: overrides.total ?? 2,
      valid: overrides.valid ?? 1,
      invalid: overrides.invalid ?? 1,
      loading: overrides.loading ?? false,
      maxHeight: 320,
    },
  })
}

async function settle() {
  await flushPromises()
  await nextTick()
}

describe('ImportValidatePreview 导入校验预览', () => {
  it('无效行触发警告统计，并把原始行与具体错误交给表格展示', async () => {
    const wrapper = mountPreview()
    await settle()

    // 校验条与逐行原因必须一致；只显示汇总会掩盖具体哪一行不能导入。
    expect(wrapper.findComponent(ElAlert).props('title')).toBe('共 2 行，有效 1 行，无效 1 行')
    expect(wrapper.findComponent(ElAlert).props('type')).toBe('warning')
    const table = wrapper.findComponent(DataTable)
    const props = table.props() as unknown as {
      data: PreviewRow[]
      columns: ColumnDef<PreviewRow>[]
      rowKey: string
      maxHeight: number | string
      loading: boolean
    }
    expect(props.data).toHaveLength(2)
    expect(props.data[1]).toMatchObject({ line: 3, valid: false, error: '缺少设备 ID' })
    expect(props.columns.map((column) => column.key)).toEqual(['line', 'name', 'error'])
    expect(props.rowKey).toBe('line')
    expect(props.maxHeight).toBe(320)
    expect(props.loading).toBe(false)
    expect(wrapper.findAll('.error-text').map((cell) => cell.text())).toEqual(['无', '缺少设备 ID'])
  })

  it('全部有效时显示成功态；加载中状态与空数据如实透传', async () => {
    const wrapper = mountPreview({
      rows: [{ line: 2, name: '温控器', valid: true, error: '' }],
      total: 1,
      valid: 1,
      invalid: 0,
      loading: true,
    })

    expect(wrapper.findComponent(ElAlert).props('type')).toBe('success')
    expect(wrapper.findComponent(ElAlert).props('title')).toBe('共 1 行，有效 1 行，无效 0 行')
    expect((wrapper.findComponent(DataTable).props() as unknown as { loading: boolean }).loading).toBe(true)

    await wrapper.setProps({ rows: [], total: 0, valid: 0, invalid: 0, loading: false })
    expect(wrapper.findComponent(ElAlert).props('title')).toBe('共 0 行，有效 0 行，无效 0 行')
    expect((wrapper.findComponent(DataTable).props() as unknown as { data: PreviewRow[] }).data).toEqual([])
    expect(wrapper.text()).toContain('暂无校验数据')
  })
})
