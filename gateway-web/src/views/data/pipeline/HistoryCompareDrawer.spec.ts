import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import HistoryCompareDrawer from './HistoryCompareDrawer.vue'

/** 区间对比的截断提示：不能让用户把“最近一部分”当成完整区间比较。 */
const requestMock = vi.hoisted(() => vi.fn())
vi.mock('@/api', () => ({ request: requestMock }))
vi.mock('@/utils/chart/echarts-extra', () => ({ initChart: vi.fn(() => ({
  setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn(),
})) }))

const baseProps = {
  modelValue: true,
  pointId: 'p-1',
  currentStart: 1_700_003_600_000,
  currentEnd: 1_700_007_200_000,
  downsample: 60,
  currentStats: { min: '1', max: '9', avg: '5' },
  currentData: [{ timestamp: 1_700_003_600_000, value: 5 }],
}

function historyResponse(overrides: Record<string, unknown> = {}) {
  return {
    items: [{ timestamp: 1_699_999_900_000, value: 4, quality: 'good', sample_count: 1 }],
    total: 1000,
    returned: 500,
    truncated: false,
    has_more: false,
    granularity: 'raw',
    ...overrides,
  }
}

async function settle() {
  await flushPromises()
  await nextTick()
}

describe('HistoryCompareDrawer 截断提示', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    requestMock.mockResolvedValue(historyResponse())
  })

  it('对照区间截断时显示总数/返回数；未截断时不显示警告', async () => {
    requestMock.mockResolvedValue(historyResponse({ truncated: true, has_more: true }))
    const wrapper = mount(HistoryCompareDrawer, { props: baseProps })
    await wrapper.find('button').exists()
    const compareButton = wrapper.findAll('button').find((b) => b.text().includes('开始对比'))!
    await compareButton.trigger('click')
    await settle()

    expect(wrapper.text()).toContain('对照区间数据已截断')
    expect(wrapper.text()).toContain('窗口内共 1000 条，实际返回 500 条')
    wrapper.unmount()

    requestMock.mockResolvedValue(historyResponse())
    const clean = mount(HistoryCompareDrawer, { props: baseProps })
    await settle()
    await clean.findAll('button').find((b) => b.text().includes('开始对比'))!.trigger('click')
    await settle()
    expect(clean.text()).not.toContain('对照区间数据已截断')
    clean.unmount()
  })

  it('当前区间只有属于正在对比的点位时才提示，避免多点位张冠李戴', async () => {
    const wrapper = mount(HistoryCompareDrawer, {
      props: {
        ...baseProps,
        currentTruncation: { pointId: 'other-point', total: 999, returned: 10 },
      },
    })
    await settle()
    expect(wrapper.text()).not.toContain('当前区间数据也已截断')

    await wrapper.setProps({
      currentTruncation: { pointId: 'p-1', total: 999, returned: 10 },
    })
    await nextTick()
    expect(wrapper.text()).toContain('当前区间数据也已截断')
    expect(wrapper.text()).toContain('仅最近 10 / 999 条')
    wrapper.unmount()
  })
})
