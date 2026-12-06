import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { UplinkConfig, TemplateVarInfo } from '@/api/uplink/uplink'

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  saveConfig: vi.fn(),
  listVars: vi.fn(),
  exportTemplate: vi.fn(),
  importTemplate: vi.fn(),
  push: vi.fn(),
  messageSuccess: vi.fn(),
  messageError: vi.fn(),
  messageWarning: vi.fn(),
  messageInfo: vi.fn(),
  notifySuccess: vi.fn(),
  logWarn: vi.fn(),
}))

// 保留真实 composable 与内置模板，只在 API 边界截断，确保编辑后的保存参数走真实组装链路。
vi.mock('@/api/uplink/uplink', async () => {
  const actual = await vi.importActual<typeof import('@/api/uplink/uplink')>('@/api/uplink/uplink')
  return {
    ...actual,
    getUplinkConfig: mocks.getConfig,
    saveUplinkConfig: mocks.saveConfig,
    listTemplateVars: mocks.listVars,
    exportTemplate: mocks.exportTemplate,
    importTemplate: mocks.importTemplate,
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
      error: mocks.messageError,
      warning: mocks.messageWarning,
      info: mocks.messageInfo,
    },
    ElNotification: { success: mocks.notifySuccess },
  }
})
vi.mock('@/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@/utils/logger')>('@/utils/logger')
  return { ...actual, logWarn: mocks.logWarn }
})

import UplinkTemplate from './UplinkTemplate.vue'
import { ElButton, ElInputNumber, ElMessage, ElNotification, ElSelect, ElSwitch } from 'element-plus'
import {
  getUplinkConfig,
  saveUplinkConfig,
  listTemplateVars,
} from '@/api/uplink/uplink'
import { __resetAllDirtyState, isScopeDirty } from '@/utils/storage/dirtyGuard'

const vars: TemplateVarInfo[] = [
  { name: 'device_id', description: '设备 ID', type: 'string' },
  { name: 'value', description: '采集值', type: 'number' },
]

function makeConfig(patch: Partial<UplinkConfig> = {}): UplinkConfig {
  return {
    enabled: true,
    template: '{"device":"${device_id}","value":${value}}',
    encoding: 'json',
    max_bytes: 4096,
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
  __resetAllDirtyState()
  vi.mocked(getUplinkConfig).mockResolvedValue(makeConfig())
  vi.mocked(saveUplinkConfig).mockImplementation(async (cfg) => ({
    ...cfg,
    updated_at: '2026-12-02T09:30:00Z',
  }))
  vi.mocked(listTemplateVars).mockResolvedValue(structuredClone(vars))
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
  __resetAllDirtyState()
})

describe('UplinkTemplate 上行点表模板', () => {
  it('加载中禁用重复提交，加载后展示配置、变量数和最后更新时间', async () => {
    // 现场风险：慢网关下重复点击会叠加请求；加载错字段则会让用户基于旧模板继续编辑并覆盖线上配置。
    let resolveConfig!: (value: UplinkConfig) => void
    vi.mocked(getUplinkConfig).mockReturnValue(new Promise<UplinkConfig>((resolve) => {
      resolveConfig = resolve
    }))
    const wrapper = mount(UplinkTemplate)
    wrappers.push(wrapper)
    await nextTick()

    const reload = wrapper.findAllComponents(ElButton).find((item) => item.text().includes('重新加载'))
    expect(reload!.props('loading')).toBe(true)
    expect(button(wrapper, '保存配置').attributes('disabled')).toBeDefined()
    expect(listTemplateVars).not.toHaveBeenCalled()

    resolveConfig(makeConfig({ max_bytes: 8192 }))
    await settle()
    expect(reload!.props('loading')).toBe(false)
    expect(wrapper.get('textarea').element.value).toBe(makeConfig().template)
    expect(wrapper.findComponent(ElInputNumber).props('modelValue')).toBe(8192)
    expect(wrapper.text()).toContain('可用变量')
    expect(wrapper.text()).toContain('2 个')
    expect(wrapper.text()).toContain('2026-12-02T08:00:00Z')
  })

  it('首次读取失败退回默认配置，手动重试成功后替换页面内容', async () => {
    // 现场风险：旧固件可能还没有模板配置接口；不能白屏，也不能让一次瞬时失败迫使运维刷新整个页面。
    vi.mocked(getUplinkConfig)
      .mockRejectedValueOnce(new Error('config not found'))
      .mockResolvedValueOnce(makeConfig({ template: 'retry-template', updated_at: 'retry-time' }))

    const wrapper = await mountPage()
    expect(mocks.logWarn).toHaveBeenCalled()
    expect(getUplinkConfig).toHaveBeenCalledTimes(1)
    expect(button(wrapper, '保存配置').attributes('disabled')).toBeDefined()

    await clickButton(wrapper, '重新加载')
    expect(getUplinkConfig).toHaveBeenCalledTimes(2)
    expect(wrapper.get('textarea').element.value).toBe('retry-template')
    expect(wrapper.text()).toContain('retry-time')
    expect(button(wrapper, '保存配置').attributes('disabled')).toBeUndefined()
  })

  it('编辑编码、字节上限和模板后按完整参数保存，并以服务端结果更新页面', async () => {
    // 现场风险：保存漏字段会改变报文格式或丢掉 MQTT 大报文保护；保存后必须采用服务端确认的配置并清除脏标记。
    const wrapper = await mountPage()
    const enabled = wrapper.findComponent(ElSwitch)
    enabled.vm.$emit('update:modelValue', false)
    await nextTick()
    expect(button(wrapper, '保存配置').attributes('disabled')).toBeDefined()
    enabled.vm.$emit('update:modelValue', true)
    // 等禁用态真正解除后再输入，避免在 disabled textarea 上派发无效 input 事件。
    await nextTick()

    const encoding = wrapper.findAllComponents(ElSelect)[0]!
    encoding.vm.$emit('update:modelValue', 'json_lines')
    wrapper.findComponent(ElInputNumber).vm.$emit('update:modelValue', 8192)
    const template = '{"line":"${device_id}","reading":${value}}'
    await wrapper.get('textarea').setValue(template)
    await clickButton(wrapper, '保存配置')

    expect(saveUplinkConfig).toHaveBeenCalledTimes(1)
    expect(saveUplinkConfig).toHaveBeenCalledWith({
      enabled: true,
      template,
      encoding: 'json_lines',
      max_bytes: 8192,
      updated_at: '2026-12-02T08:00:00Z',
    })
    expect(ElNotification.success).toHaveBeenCalledWith({
      title: '已保存',
      message: '上行模板配置已生效，下次发包起使用新格式',
      duration: 2500,
    })
    expect(wrapper.text()).toContain('2026-12-02T09:30:00Z')
    expect(isScopeDirty('/uplink')).toBe(false)
  })

  it('模板占位符未闭合时显示编译错误并拦截保存请求', async () => {
    // 现场风险：残缺模板若写入网关会导致每条上行报文渲染失败，前端必须在写盘前拦截并明确提示。
    const wrapper = await mountPage()
    await wrapper.get('textarea').setValue('${device_id')
    await nextTick()

    expect(wrapper.text()).toContain('编译失败')
    expect(wrapper.text()).toContain('存在未闭合的')
    await clickButton(wrapper, '保存配置')
    expect(ElMessage.error).toHaveBeenCalledWith('模板编译失败，无法保存')
    expect(saveUplinkConfig).not.toHaveBeenCalled()
  })

  it('保存失败给出动作提示并保留输入，修复后可直接重试成功', async () => {
    // 现场风险：磁盘只读或热重载失败时若清空编辑内容，运维需重录长模板；失败后也不能假装配置已生效。
    const failure = new Error('disk readonly')
    vi.mocked(saveUplinkConfig).mockRejectedValueOnce(failure)
    const wrapper = await mountPage()
    const template = '{"retry":${value}}'
    await wrapper.get('textarea').setValue(template)

    await clickButton(wrapper, '保存配置')
    expect(ElMessage.error).toHaveBeenCalledWith('保存上行模板配置失败：disk readonly')
    expect(wrapper.get('textarea').element.value).toBe(template)
    expect(button(wrapper, '保存配置').attributes('disabled')).toBeUndefined()
    expect(ElNotification.success).not.toHaveBeenCalled()

    await clickButton(wrapper, '保存配置')
    expect(saveUplinkConfig).toHaveBeenCalledTimes(2)
    expect(ElNotification.success).toHaveBeenCalledTimes(1)
  })

  it('关闭自定义模板时禁用编辑与保存，原生点击不会发写请求', async () => {
    // 现场风险：停用模板表示使用内置 JSON，此时仍允许保存自定义内容会让界面状态与实际上行行为不一致。
    vi.mocked(getUplinkConfig).mockResolvedValue(makeConfig({ enabled: false }))
    const wrapper = await mountPage()
    const save = button(wrapper, '保存配置')

    expect(save.attributes('disabled')).toBeDefined()
    expect(wrapper.get('textarea').attributes('disabled')).toBeDefined()
    expect(wrapper.findAllComponents(ElSelect)[0]!.props('disabled')).toBe(true)
    expect(wrapper.findComponent(ElInputNumber).props('disabled')).toBe(true)
    ;(save.element as HTMLButtonElement).click()
    await settle()
    expect(saveUplinkConfig).not.toHaveBeenCalled()
  })
})
