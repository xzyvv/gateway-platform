import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElSelect } from 'element-plus'

const mocks = vi.hoisted(() => ({
  testWebhook: vi.fn(),
  showToast: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  info: vi.fn(),
}))

vi.mock('@/api/uplink/webhook', () => ({
  testWebhook: (request: unknown) => mocks.testWebhook(request),
}))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showToast: mocks.showToast }),
}))
vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: mocks.success, error: mocks.error, warning: mocks.warning, info: mocks.info },
  }
})

import WebhookTester from './WebhookTester.vue'
import type { WebhookTestResponse } from '@/api/uplink/webhook'

const HISTORY_KEY = 'webhook_test_history'
const wrappers: VueWrapper[] = []

function response(patch: Partial<WebhookTestResponse> = {}): WebhookTestResponse {
  return {
    ok: true,
    status: 200,
    status_text: 'OK',
    latency: 25,
    response_body: '{}',
    response_headers: {},
    ...patch,
  }
}

async function settle() {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

async function mountPage() {
  const wrapper = mount(WebhookTester)
  wrappers.push(wrapper)
  await settle()
  return wrapper
}

function button(wrapper: VueWrapper, text: string) {
  const target = wrapper.findAll('button').find((item) => item.text().trim() === text)
  expect(target, `应存在按钮「${text}」`).toBeTruthy()
  return target!
}

async function fillUrl(wrapper: VueWrapper, url = 'https://ops.example/hook') {
  await wrapper.get('input[placeholder="https://example.com/api/webhook"]').setValue(url)
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  mocks.testWebhook.mockResolvedValue(response())
})

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('WebhookTester.vue — 告警通道联调', () => {
  it('空 URL 与非法请求头均在本地拦截；GET 切换后隐藏请求体且不发 body 内容', async () => {
    // 现场风险：无效请求仍打到后端会制造噪声；GET 表单残留请求体会让联调结果失真。
    const wrapper = await mountPage()
    await button(wrapper, '发送请求').trigger('click')
    expect(mocks.warning).toHaveBeenCalledWith('请输入 URL')
    expect(mocks.testWebhook).not.toHaveBeenCalled()

    await fillUrl(wrapper)
    await wrapper.findAll('textarea')[0]!.setValue('{bad json')
    await button(wrapper, '发送请求').trigger('click')
    expect(mocks.warning).toHaveBeenCalledWith('请求头格式不正确')
    expect(mocks.testWebhook).not.toHaveBeenCalled()

    await wrapper.findAll('textarea')[0]!.setValue('{"Authorization":"Bearer token"}')
    wrapper.findComponent(ElSelect).vm.$emit('update:modelValue', 'GET')
    await settle()
    expect(wrapper.findAll('textarea')).toHaveLength(1)
    await button(wrapper, '发送请求').trigger('click')
    await settle()
    expect(mocks.testWebhook).toHaveBeenCalledWith({
      url: 'https://ops.example/hook',
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
      body: '',
    })
  })

  it('POST 发送完整 URL、方法、请求头和 JSON 请求体，成功回执与响应头完整展示并记录历史', async () => {
    // 现场风险：参数漏传或只显示“成功”而不显示回执，会掩盖对端实际收到的错误报文。
    mocks.testWebhook.mockResolvedValue(response({
      status: 201,
      status_text: 'Created',
      latency: 87,
      response_body: '{"accepted":true}',
      response_headers: { 'x-request-id': 'req-001' },
    }))
    const wrapper = await mountPage()
    await fillUrl(wrapper)
    await wrapper.findAll('textarea')[0]!.setValue('{"Content-Type":"application/json","X-Source":"gateway"}')
    await wrapper.findAll('textarea')[1]!.setValue('{"event":"data","value":220.5}')
    await button(wrapper, '发送请求').trigger('click')
    await settle()

    expect(mocks.testWebhook).toHaveBeenCalledWith({
      url: 'https://ops.example/hook',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Source': 'gateway' },
      body: '{"event":"data","value":220.5}',
    })
    expect(wrapper.text()).toContain('成功')
    expect(wrapper.text()).toContain('201 Created')
    expect(wrapper.text()).toContain('87 ms')
    expect(wrapper.get('.response-body pre').text()).toBe('{"accepted":true}')
    expect(wrapper.text()).toContain('x-request-id')
    expect(wrapper.text()).toContain('req-001')

    const saved = JSON.parse(localStorage.getItem(HISTORY_KEY)!) as Array<Record<string, unknown>>
    expect(saved).toHaveLength(1)
    expect(saved[0]).toMatchObject({
      url: 'https://ops.example/hook',
      method: 'POST',
      status: 201,
      latency: 87,
      ok: true,
    })
  })

  it('HTTP 失败回执展示状态、耗时、错误原因和响应体，同时保存失败历史', async () => {
    // 现场风险：对端 502 若被当成网络异常或只显示失败标签，会丢掉最重要的排查证据。
    mocks.testWebhook.mockResolvedValue(response({
      ok: false,
      status: 502,
      status_text: 'Bad Gateway',
      latency: 130,
      error: '上游连接被拒绝',
      response_body: 'upstream unavailable',
    }))
    const wrapper = await mountPage()
    await fillUrl(wrapper)
    await button(wrapper, '发送请求').trigger('click')
    await settle()

    expect(wrapper.text()).toContain('失败')
    expect(wrapper.text()).toContain('502 Bad Gateway')
    expect(wrapper.text()).toContain('130 ms')
    expect(wrapper.text()).toContain('上游连接被拒绝')
    expect(wrapper.get('.response-body pre').text()).toBe('upstream unavailable')
    const saved = JSON.parse(localStorage.getItem(HISTORY_KEY)!) as Array<Record<string, unknown>>
    expect(saved[0]).toMatchObject({ status: 502, ok: false, latency: 130 })
  })

  it('损坏历史安全退化为空态；发送异常不伪造回执，重试成功后写入一条新历史', async () => {
    // 现场风险：本地缓存损坏或网络异常让页面崩溃，会在告警通道故障时堵死唯一联调入口。
    localStorage.setItem(HISTORY_KEY, '{broken')
    mocks.testWebhook.mockRejectedValueOnce(new Error('network offline'))
    const wrapper = await mountPage()
    expect(wrapper.text()).toContain('暂无测试记录')
    await fillUrl(wrapper)
    await button(wrapper, '发送请求').trigger('click')
    await settle()
    expect(mocks.showToast).toHaveBeenCalledWith(expect.any(Error), 'Webhook 请求发送失败')
    expect(wrapper.text()).not.toContain('响应结果')
    expect(button(wrapper, '发送请求').classes()).not.toContain('is-loading')

    mocks.testWebhook.mockResolvedValueOnce(response({ response_body: 'retry-ok' }))
    await button(wrapper, '发送请求').trigger('click')
    await settle()
    expect(mocks.testWebhook).toHaveBeenCalledTimes(2)
    expect(wrapper.get('.response-body pre').text()).toBe('retry-ok')
    const saved = JSON.parse(localStorage.getItem(HISTORY_KEY)!) as unknown[]
    expect(saved).toHaveLength(1)
  })

  it('清空历史同时更新表格和持久化缓存', async () => {
    // 现场风险：界面清空但缓存未清，刷新后旧请求复现会干扰本轮联调记录。
    localStorage.setItem(HISTORY_KEY, JSON.stringify([{
      id: 'wh_old', url: 'https://old.example/hook', method: 'POST', status: 500,
      latency: 10, ok: false, createdAt: 1_700_000_000_000,
    }]))
    const wrapper = await mountPage()
    expect(wrapper.text()).toContain('https://old.example/hook')
    await button(wrapper, '清空').trigger('click')
    await settle()
    expect(wrapper.text()).toContain('暂无测试记录')
    expect(JSON.parse(localStorage.getItem(HISTORY_KEY)!)).toEqual([])
  })
})
