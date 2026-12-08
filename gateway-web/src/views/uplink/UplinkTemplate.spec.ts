import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { UplinkConfig, TemplateVarInfo } from '@/api/uplink/uplink'
import { mqttConfigSectionLink, uplinkTesterLink } from '@/router/links'

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  listVars: vi.fn(),
  exportTemplate: vi.fn(),
  push: vi.fn(),
  messageSuccess: vi.fn(),
  logWarn: vi.fn(),
}))

// 保留真实 composable，只在 API 边界截断，确保页面展示走真实加载链路。
vi.mock('@/api/uplink/uplink', async () => {
  const actual = await vi.importActual<typeof import('@/api/uplink/uplink')>('@/api/uplink/uplink')
  return {
    ...actual,
    getUplinkConfig: mocks.getConfig,
    listTemplateVars: mocks.listVars,
    exportTemplate: mocks.exportTemplate,
  }
})
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push }),
  useRoute: () => ({ path: '/uplink', query: {} }),
}))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: {
      success: mocks.messageSuccess,
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    },
    ElNotification: { success: vi.fn() },
  }
})
vi.mock('@/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@/utils/logger')>('@/utils/logger')
  return { ...actual, logWarn: mocks.logWarn }
})

import UplinkTemplate from './UplinkTemplate.vue'
import { ElButton, ElInputNumber, ElSwitch } from 'element-plus'
import { getUplinkConfig, listTemplateVars } from '@/api/uplink/uplink'

const vars: TemplateVarInfo[] = [
  { name: 'device_id', description: '设备 ID', type: 'string' },
  { name: 'value', description: '采集值', type: 'number' },
]

function makeConfig(patch: Partial<UplinkConfig> = {}): UplinkConfig {
  return {
    enabled: true,
    template: '{"device":"${device_id}","value":${value}}',
    updated_at: '2026-12-02T08:00:00Z',
    ...patch,
  }
}

async function settle() {
  await flushPromises()
  await nextTick()
}

const wrappers: VueWrapper[] = []

async function mountPage() {
  const wrapper = mount(UplinkTemplate)
  wrappers.push(wrapper)
  await settle()
  return wrapper
}

function button(wrapper: VueWrapper, text: string) {
  const target = wrapper.findAll('button').find((item) => item.text().includes(text))
  expect(target, `应存在按钮「${text}」`).toBeTruthy()
  return target!
}

async function clickButton(wrapper: VueWrapper, text: string) {
  await button(wrapper, text).trigger('click')
  await settle()
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getUplinkConfig).mockResolvedValue(makeConfig())
  vi.mocked(listTemplateVars).mockResolvedValue(structuredClone(vars))
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('UplinkTemplate 上送模板（只读）', () => {
  it('加载中不重复拉取，加载后展示生效模板、变量数和最后更新时间', async () => {
    // 现场风险：慢网关下重复点击会叠加请求；加载错字段则会让用户基于旧模板判断线上格式。
    let resolveConfig!: (value: UplinkConfig) => void
    vi.mocked(getUplinkConfig).mockReturnValue(new Promise<UplinkConfig>((resolve) => {
      resolveConfig = resolve
    }))
    const wrapper = mount(UplinkTemplate)
    wrappers.push(wrapper)
    await nextTick()

    const reload = wrapper.findAllComponents(ElButton).find((item) => item.text().includes('重新加载'))
    expect(reload!.props('loading')).toBe(true)
    expect(listTemplateVars).not.toHaveBeenCalled()

    resolveConfig(makeConfig())
    await settle()
    expect(reload!.props('loading')).toBe(false)
    expect(wrapper.get('textarea').element.value).toBe(makeConfig().template)
    // 「编码格式」「单条字节上限」是后端不持久化的假配置，页面不提供改不动的控件
    expect(wrapper.findComponent(ElInputNumber).exists()).toBe(false)
    expect(wrapper.text()).not.toContain('编码格式')
    expect(wrapper.text()).not.toContain('单条字节上限')
    expect(wrapper.text()).toContain('JSON Lines')
    expect(wrapper.text()).toContain('可用变量')
    expect(wrapper.text()).toContain('2 个')
    expect(wrapper.text()).toContain('2026-12-02T08:00:00Z')
  })

  it('首次读取失败保持空模板与未启用，手动重试成功后替换页面内容', async () => {
    // 现场风险：旧固件可能还没有模板配置接口；不能白屏，也不能展示一份并不生效的默认模板。
    vi.mocked(getUplinkConfig)
      .mockRejectedValueOnce(new Error('config not found'))
      .mockResolvedValueOnce(makeConfig({ template: 'retry-template', updated_at: 'retry-time' }))

    const wrapper = await mountPage()
    expect(mocks.logWarn).toHaveBeenCalled()
    expect(getUplinkConfig).toHaveBeenCalledTimes(1)
    expect(wrapper.get('textarea').element.value).toBe('')
    expect(wrapper.text()).toContain('未启用')

    await clickButton(wrapper, '重新加载')
    expect(getUplinkConfig).toHaveBeenCalledTimes(2)
    expect(wrapper.get('textarea').element.value).toBe('retry-template')
    expect(wrapper.text()).toContain('retry-time')
  })

  it('不再提供任何写入口：没有保存/导入按钮、没有启用开关、模板内容只读', async () => {
    // 现场风险：同一份 config.mqtt.payload_template 曾有两处可写，用户改完分不清改的是哪一份。
    const wrapper = await mountPage()
    expect(wrapper.findComponent(ElSwitch).exists()).toBe(false)
    expect(wrapper.findAll('button').some((item) => item.text().includes('保存配置'))).toBe(false)
    expect(wrapper.findAll('button').some((item) => item.text().includes('导入模板'))).toBe(false)
    expect(wrapper.get('textarea').attributes('readonly')).toBeDefined()
    expect(wrapper.text()).toContain('本页只读展示当前生效的上送模板')
    // 输入不产生任何跳转：本页已无写路径，编辑内容也不会落到网关
    await wrapper.get('textarea').setValue('{"line":"${device_id}"}')
    await settle()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('深链到唯一可写入口：运行参数 › MQTT › 高级', async () => {
    const wrapper = await mountPage()
    await clickButton(wrapper, '前往运行参数')
    expect(mocks.push).toHaveBeenCalledWith(mqttConfigSectionLink())
  })

  it('预览渲染 / 测试上行打开上行测试抽屉', async () => {
    const wrapper = await mountPage()
    await clickButton(wrapper, '预览渲染')
    expect(mocks.push).toHaveBeenCalledWith(uplinkTesterLink())
  })
})
