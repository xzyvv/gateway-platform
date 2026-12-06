// ApiKeys.vue 单元测试：列表/创建（完整 Key 仅展示一次）/删除。
// 安全模型断言重点：创建成功对话框展示完整 Key，关闭后表格只剩 keyPreview。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { ApiKey, CreatedApiKey } from '@/api/system/apiKeys'

const {
  listApiKeysMock,
  createApiKeyMock,
  setApiKeyEnabledMock,
  deleteApiKeyMock,
  confirmDeleteMock,
} = vi.hoisted(() => ({
  listApiKeysMock: vi.fn(),
  createApiKeyMock: vi.fn(),
  setApiKeyEnabledMock: vi.fn(),
  deleteApiKeyMock: vi.fn(),
  confirmDeleteMock: vi.fn(),
}))

vi.mock('@/api/system/apiKeys', () => ({
  listApiKeys: listApiKeysMock,
  createApiKey: createApiKeyMock,
  setApiKeyEnabled: setApiKeyEnabledMock,
  deleteApiKey: deleteApiKeyMock,
  // 与 src/api/apiKeys.ts 的 ALL_SCOPES 保持一致：表单默认取第 0 项
  getAllScopes: () => [
    'devices:read',
    'devices:write',
    'points:read',
    'points:write',
    'config:read',
    'config:write',
    'history:read',
  ],
}))

vi.mock('@/utils/ui/confirm', () => ({
  confirmDelete: confirmDeleteMock,
  confirmAction: vi.fn(),
}))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return { ...actual, ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() } }
})

import ApiKeys from './ApiKeys.vue'
import { ElMessage } from 'element-plus'

const FULL_KEY = 'gw_full_secret_key_0123456789abcdef'

const KEY: ApiKey = {
  id: 'k1',
  name: 'CI 机器人',
  keyPreview: 'gw_full_…cdef',
  scopes: ['points:read'],
  enabled: true,
  createdAt: 1780000000000,
  callCount: 3,
}

const CREATED: CreatedApiKey = { ...KEY, id: 'k2', name: '新密钥', key: FULL_KEY }

const wrappers: ReturnType<typeof mount>[] = []

afterEach(() => {
  for (const w of wrappers) w.unmount()
  wrappers.length = 0
})

async function settle() {
  await flushPromises()
  await nextTick()
}

async function mountPage() {
  const wrapper = mount(ApiKeys)
  wrappers.push(wrapper)
  await settle()
  return wrapper
}

async function findButton(wrapper: Awaited<ReturnType<typeof mountPage>>, text: string) {
  const btn = wrapper.findAll('button').find((b) => b.text().includes(text))
  expect(btn, `未找到「${text}」按钮`).toBeTruthy()
  return btn!
}

describe('ApiKeys.vue', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listApiKeysMock.mockResolvedValue([KEY])
    deleteApiKeyMock.mockResolvedValue(undefined)
    confirmDeleteMock.mockResolvedValue(true)
  })

  it('挂载后调用 listApiKeys 并渲染名称/preview/调用次数', async () => {
    const wrapper = await mountPage()

    expect(listApiKeysMock).toHaveBeenCalledTimes(1)
    const text = wrapper.text()
    expect(text).toContain('CI 机器人')
    expect(text).toContain('gw_full_…cdef')
    expect(text).toContain('3')
    // 列表行永不出现完整凭证（预览列只有 keyPreview）
    expect(text).not.toContain(FULL_KEY)
  })

  it('创建成功后对话框展示完整 Key，关闭后列表仅剩 preview', async () => {
    createApiKeyMock.mockResolvedValue(CREATED)
    const wrapper = await mountPage()

    await (await findButton(wrapper, '新建 API Key')).trigger('click')
    await settle()

    const nameInput = wrapper.find('input[placeholder="为该 API Key 起个名字"]')
    expect(nameInput.exists()).toBe(true)
    await nameInput.setValue('新密钥')

    await (await findButton(wrapper, '创建')).trigger('click')
    await settle()

    // 请求载荷：名称 + 默认 scopes（allScopes[0]）+ 有效期 0 → undefined
    expect(createApiKeyMock).toHaveBeenCalledWith('新密钥', ['devices:read'], undefined)

    // 创建成功对话框完整展示 Key（仅此一次）
    expect(wrapper.text()).toContain('API Key 已创建')
    expect(wrapper.text()).toContain(FULL_KEY)
    expect(wrapper.text()).toContain('请立即复制并妥善保存')

    // 关闭对话框后：表格只展示 preview，完整 Key 不再出现在表格中
    await (await findButton(wrapper, '我已保存')).trigger('click')
    await settle()

    expect(listApiKeysMock).toHaveBeenCalledTimes(2)
    const tableText = wrapper.find('.data-table-wrap').text()
    expect(tableText).toContain('gw_full_…cdef')
    expect(tableText).not.toContain(FULL_KEY)
  })

  /**
   * 现场网关多用 `http://<ip>:<port>` 访问，属非安全上下文，浏览器不提供
   * `navigator.clipboard`。旧实现在这种情况下直接 `ElMessage.warning('当前环境不支持
   * 自动复制')` 放弃，而 textarea + `document.execCommand('copy')` 回退其实是可用的——
   * 「创建后唯一一次能看到完整 Key」的场景因此变成必须手抄。
   *
   * 变异验证：把 copyKey 改回「!navigator.clipboard 就返回」→ 本用例红（无 execCommand 调用）。
   */
  it('非安全上下文（无 navigator.clipboard）仍能复制完整 Key', async () => {
    createApiKeyMock.mockResolvedValue(CREATED)
    const wrapper = await mountPage()

    await (await findButton(wrapper, '新建 API Key')).trigger('click')
    await settle()
    await wrapper.find('input[placeholder="为该 API Key 起个名字"]').setValue('新密钥')
    await (await findButton(wrapper, '创建')).trigger('click')
    await settle()

    // 模拟 http:// 访问：clipboard API 整个不存在
    const originalClipboard = navigator.clipboard
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    const exec = vi.fn().mockReturnValue(true)
    const originalExec = document.execCommand
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true })
    try {
      await (await findButton(wrapper, '复制')).trigger('click')
      await settle()

      expect(exec).toHaveBeenCalledWith('copy')
      expect(ElMessage.success).toHaveBeenCalledWith('已复制')
      expect(ElMessage.warning).not.toHaveBeenCalledWith('当前环境不支持自动复制，请手动复制 Key')
    } finally {
      Object.defineProperty(navigator, 'clipboard', { value: originalClipboard, configurable: true })
      Object.defineProperty(document, 'execCommand', { value: originalExec, configurable: true })
    }
  })

  it('名称为空时不调用创建接口并提示警告', async () => {
    const wrapper = await mountPage()

    await (await findButton(wrapper, '新建 API Key')).trigger('click')
    await settle()
    await (await findButton(wrapper, '创建')).trigger('click')
    await settle()

    expect(createApiKeyMock).not.toHaveBeenCalled()
    expect(ElMessage.warning).toHaveBeenCalledWith('请输入名称')
  })

  it('确认删除后调用 deleteApiKey 并刷新列表', async () => {
    const wrapper = await mountPage()

    await (await findButton(wrapper, '删除')).trigger('click')
    await settle()

    expect(confirmDeleteMock).toHaveBeenCalledWith('CI 机器人')
    expect(deleteApiKeyMock).toHaveBeenCalledWith('k1')
    expect(ElMessage.success).toHaveBeenCalledWith('已删除')
    expect(listApiKeysMock).toHaveBeenCalledTimes(2)
  })

  it('首载失败持续显示错误与重试，恢复后清除错误并渲染列表', async () => {
    listApiKeysMock.mockRejectedValueOnce(new Error('403 forbidden')).mockResolvedValueOnce([KEY])
    const wrapper = await mountPage()

    expect(wrapper.find('.table-error').exists()).toBe(true)
    expect(wrapper.text()).toContain('加载 API Key 失败：403 forbidden')
    expect(wrapper.text()).not.toContain('暂无 API Key')

    await (await findButton(wrapper, '重试')).trigger('click')
    await settle()

    expect(listApiKeysMock).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.table-error').exists()).toBe(false)
    expect(wrapper.text()).toContain('CI 机器人')
  })

  it('已有数据时刷新失败保留旧 Key，并明确提示列表可能不是最新', async () => {
    const wrapper = await mountPage()
    listApiKeysMock.mockRejectedValueOnce(new Error('timeout'))

    await (await findButton(wrapper, '刷新')).trigger('click')
    await settle()

    expect(wrapper.text()).toContain('CI 机器人')
    expect(wrapper.text()).toContain('刷新 API Key 失败，以下旧列表可能不是最新：timeout')

    listApiKeysMock.mockResolvedValueOnce([{ ...KEY, name: '刷新后的 Key' }])
    await (await findButton(wrapper, '刷新')).trigger('click')
    await settle()

    expect(wrapper.text()).toContain('刷新后的 Key')
    expect(wrapper.find('.table-error').exists()).toBe(false)
  })

  it('删除接口报错时给出带动作语境的错误提示且不崩溃', async () => {
    deleteApiKeyMock.mockRejectedValue(new Error('500'))
    const wrapper = await mountPage()

    await (await findButton(wrapper, '删除')).trigger('click')
    await settle()

    expect(deleteApiKeyMock).toHaveBeenCalledWith('k1')
    expect(ElMessage.error).toHaveBeenCalledWith('删除 API Key 失败，请稍后重试')
    expect(ElMessage.success).not.toHaveBeenCalled()
    expect(wrapper.exists()).toBe(true)
  })
})
