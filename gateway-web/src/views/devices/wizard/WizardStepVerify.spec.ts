import { describe, it, expect } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElAlert, ElButton } from 'element-plus'
import WizardStepVerify from './WizardStepVerify.vue'
import DataTable from '@/components/DataTable.vue'
import type { ReadResult, VerifyProgress } from './types'

interface VerifyProps {
  deviceName: string
  pointCount: number
  verifying: boolean
  verifySummary: string
  verifyFailed: boolean
  readResults: ReadResult[]
  progress: VerifyProgress | null
  progressPercent: number
  sampleLimit: number
  batchSize: number
}

function mountStep(overrides: Partial<VerifyProps> = {}) {
  return mount(WizardStepVerify, {
    props: {
      deviceName: '电表 A',
      pointCount: 2,
      verifying: false,
      verifySummary: '',
      verifyFailed: false,
      readResults: [],
      progress: null,
      progressPercent: 0,
      sampleLimit: 20,
      batchSize: 5,
      ...overrides,
    },
  })
}

function verifyButton(wrapper: VueWrapper) {
  const target = wrapper.findAll('button').find((item) => item.text().includes('执行采集测试'))
  expect(target, '应存在采集测试按钮').toBeTruthy()
  return target!
}

async function settle() {
  await flushPromises()
  await nextTick()
}

describe('WizardStepVerify.vue', () => {
  it('初始回显设备与点数，不提前展示验证结论', () => {
    // 现场风险：尚未读取就显示成功会诱导用户直接完成错误部署。
    const wrapper = mountStep()
    expect(wrapper.text()).toContain('电表 A')
    expect(wrapper.text()).toContain('2 个')
    expect(wrapper.text()).toContain('逐个读取已配置的点位')
    expect(wrapper.text()).toContain('单次最多读取 20 个点位')
    expect(wrapper.findComponent(ElAlert).exists()).toBe(false)
    expect(wrapper.findComponent(DataTable).exists()).toBe(false)
  })

  it('点击执行采集测试上抛事件，验证中按钮进入防重复提交状态', async () => {
    // 现场风险：重复并发读取会占用串口总线，让原本正常的从站超时。
    const wrapper = mountStep()
    await verifyButton(wrapper).trigger('click')
    expect(wrapper.emitted('verify')).toHaveLength(1)
    await wrapper.setProps({ verifying: true })
    const componentButton = wrapper.findAllComponents(ElButton).find((item) => item.text().includes('执行采集测试'))!
    expect(componentButton.props('loading')).toBe(true)
    expect(verifyButton(wrapper).attributes('disabled')).toBeDefined()
  })

  it('部分失败使用警告结论并逐条保留成功值与失败原因', async () => {
    // 现场风险：隐藏失败项会让用户误以为整只电表可采，必须同时展示成败明细。
    const results: ReadResult[] = [
      { name: '电压', id: 'p1', ok: true, value: '230.5', quality: 'good', readAt: '12:31:14', reason: '', advice: '' },
      { name: '电流', id: 'p2', ok: false, value: '—', quality: 'bad', readAt: '12:31:15', reason: '从站无响应', advice: '从站无响应：请检查总线接线与从站地址' },
    ]
    const wrapper = mountStep({
      verifySummary: '采集测试完成：成功 1 个，失败 1 个。',
      verifyFailed: true,
      readResults: results,
    })
    await settle()
    expect(wrapper.findComponent(ElAlert).props('type')).toBe('warning')
    expect(wrapper.text()).toContain('成功 1 个，失败 1 个')
    expect(wrapper.text()).toContain('读取成功')
    expect(wrapper.text()).toContain('读取失败')
    expect(wrapper.text()).toContain('230.5')
    expect(wrapper.text()).toContain('从站无响应')
    // 统一呈现：质量 / 读取时间 / 处置建议都要在表里看得到
    expect(wrapper.text()).toContain('良好')
    expect(wrapper.text()).toContain('12:31:14')
    expect(wrapper.text()).toContain('请检查总线接线与从站地址')
    const tableProps = wrapper.findComponent(DataTable).props() as unknown as { data: ReadResult[] }
    expect(tableProps.data).toEqual(results)
  })

  it('抽样验证展示完成数、当前批次和未抽检数量，不把它表述为全量通过', () => {
    const progress: VerifyProgress = {
      total: 20,
      completed: 10,
      batchIndex: 2,
      batchCount: 4,
      pointCount: 80,
      omittedCount: 60,
      sampled: true,
    }
    const wrapper = mountStep({
      pointCount: 80,
      verifying: true,
      progress,
      progressPercent: 50,
    })

    expect(wrapper.text()).toContain('已完成 10/20 个抽检点位')
    expect(wrapper.text()).toContain('第 2/4 批')
    expect(wrapper.text()).toContain('原始 80 个，未抽检 60 个')
    expect(wrapper.text()).toContain('抽样结果只代表本次实际读取的点位')
  })

  it('全部成功使用成功结论并保留逐点读取记录', async () => {
    // 现场风险：只有“成功”总文案而没有明细，现场无法核对数值是否属于目标点位。
    const results: ReadResult[] = [
      { name: '电压', id: 'p1', ok: true, value: '231.2', quality: 'good', readAt: '12:31:14', reason: '', advice: '' },
    ]
    const wrapper = mountStep({
      pointCount: 1,
      verifySummary: '采集测试完成：1 个点位全部读取成功。',
      readResults: results,
    })
    await settle()
    expect(wrapper.findComponent(ElAlert).props('type')).toBe('success')
    expect(wrapper.text()).toContain('1 个点位全部读取成功')
    expect(wrapper.text()).toContain('电压')
    expect(wrapper.text()).toContain('231.2')
    expect(wrapper.text()).not.toContain('读取失败')
  })
})
