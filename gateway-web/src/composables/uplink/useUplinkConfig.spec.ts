import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mqttConfigSectionLink, uplinkTesterLink } from '@/router/links'
import { defineComponent, h } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { ElMessage } from 'element-plus'

const m = vi.hoisted(() => ({
  push: vi.fn(),
  getUplinkConfig: vi.fn(),
  listTemplateVars: vi.fn(),
  exportTemplate: vi.fn(),
  logWarn: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: m.push }),
}))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
    ElNotification: Object.assign(vi.fn(), {
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
  }
})
vi.mock('@/api/uplink/uplink', () => ({
  getUplinkConfig: () => m.getUplinkConfig(),
  listTemplateVars: () => m.listTemplateVars(),
  exportTemplate: () => m.exportTemplate(),
}))
vi.mock('@/utils/logger', () => ({ logWarn: (...a: unknown[]) => m.logWarn(...a) }))

import { useUplinkConfig } from './useUplinkConfig'

const mounted: Array<{ unmount: () => void }> = []

function harness() {
  let api: ReturnType<typeof useUplinkConfig> | null = null
  const Comp = defineComponent({
    setup() {
      api = useUplinkConfig()
      return () => h('div')
    },
  })
  const wrapper = mount(Comp)
  mounted.push(wrapper)
  return { wrapper, get api() { return api! } }
}

describe('useUplinkConfig（只读）', () => {
  let clickSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    m.getUplinkConfig.mockResolvedValue({ enabled: false, template: '{"x":${value}}' })
    m.listTemplateVars.mockResolvedValue([{ name: 'value', type: 'number', description: 'v' }])
    m.exportTemplate.mockResolvedValue({ template: 't', enabled: true, encoding: 'json', max_bytes: 100, exported_at: 'now' })
  })

  afterEach(() => {
    mounted.forEach((w) => w.unmount())
    mounted.length = 0
    clickSpy.mockRestore()
  })

  it('挂载时加载配置与变量清单', async () => {
    const { api } = harness()
    await flushPromises()
    expect(m.getUplinkConfig).toHaveBeenCalledTimes(1)
    expect(api.cfg.value.template).toBe('{"x":${value}}')
    expect(api.loading.value).toBe(false)
    expect(api.templateVars.value).toHaveLength(1)
    expect(api.totalVariables.value).toBe(1)
  })

  it('listTemplateVars 失败时保持空清单并记 warning（不再用前端硬编码兜底）', async () => {
    m.listTemplateVars.mockRejectedValue(new Error('404'))
    const { api } = harness()
    await flushPromises()
    expect(api.templateVars.value).toHaveLength(0)
    // 不只断言「调用过」：作用域/文案是排障时唯一能区分故障来源的信息
    expect(m.logWarn).toHaveBeenCalledWith('uplink:vars', expect.any(Error), '变量清单加载失败')
  })

  it('compileError：未闭合 ${ 报错，闭合/空模板为 null', () => {
    const { api } = harness()
    api.cfg.value.template = '{"a": ${value'
    expect(api.compileError.value).toContain('未闭合')
    api.cfg.value.template = '{"a": ${value}}'
    expect(api.compileError.value).toBeNull()
    api.cfg.value.template = ''
    expect(api.compileError.value).toBeNull()
  })

  it('templateBytes/variableCount 随模板变化', () => {
    const { api } = harness()
    api.cfg.value.template = 'a${x} b${y}'
    expect(api.variableCount.value).toBe(2)
    expect(api.templateBytes.value).toBe(new Blob(['a${x} b${y}']).size)
  })

  it('首次读取失败时记录 warn 且保持空模板（不展示一份并不生效的默认模板）', async () => {
    m.getUplinkConfig.mockRejectedValue(new Error('404'))
    const { api } = harness()
    await flushPromises()
    expect(m.logWarn).toHaveBeenCalledWith(
      'uplink',
      expect.stringContaining('load config failed'),
      expect.any(Error),
    )
    expect(api.loading.value).toBe(false)
    expect(api.cfg.value.template).toBe('')
    expect(api.cfg.value.enabled).toBe(false)
  })

  it('不暴露任何写动作：保存 / 导入 / 应用模板 / 插入变量均已移除', () => {
    const { api } = harness()
    const exposed = api as unknown as Record<string, unknown>
    for (const name of ['saveConfig', 'saving', 'triggerImport', 'handleImport', 'importInput', 'applyTemplate', 'insertVar', 'selectedTemplateId']) {
      expect(exposed[name], `不应再暴露 ${name}`).toBeUndefined()
    }
  })

  it('goMqttConfig 跳到唯一可写入口（运行参数 › MQTT）', () => {
    const { api } = harness()
    api.goMqttConfig()
    expect(m.push).toHaveBeenCalledWith(mqttConfigSectionLink())
  })

  it('goTester 跳转调试页', () => {
    const { api } = harness()
    api.goTester()
    expect(m.push).toHaveBeenCalledWith(uplinkTesterLink())
  })

  it('doExportTemplate 导出并下载', async () => {
    const { api } = harness()
    await flushPromises()
    await api.doExportTemplate()
    expect(m.exportTemplate).toHaveBeenCalledTimes(1)
    expect(ElMessage.success).toHaveBeenCalledWith('模板已导出为 JSON 文件')
    expect(api.exporting.value).toBe(false)
  })
})
