import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { reportHubContentWidth } from '@/composables/core/useInspector'

const { listCertificatesMock, uploadCertificateMock, renewCertificateMock, confirmMock } = vi.hoisted(() => ({
  listCertificatesMock: vi.fn(),
  uploadCertificateMock: vi.fn(),
  renewCertificateMock: vi.fn(),
  confirmMock: vi.fn(),
}))

vi.mock('@/api/system/certificates', () => ({
  listCertificates: listCertificatesMock,
  uploadCertificate: uploadCertificateMock,
  renewCertificate: renewCertificateMock,
}))

vi.mock('@/utils/ui/confirm', () => ({
  confirmAction: confirmMock,
}))

vi.mock('element-plus', async () => {
  const actual = await vi.importActual<typeof import('element-plus')>('element-plus')
  return {
    ...actual,
    ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  }
})

import Certificates from './Certificates.vue'
import { ElMessage } from 'element-plus'

/** Certificates 测试：证书重新生成（POST）失败必须给出动作语境提示 */

const wrappers: ReturnType<typeof mount>[] = []

afterEach(() => {
  for (const w of wrappers) w.unmount()
  wrappers.length = 0
  // 模块级容器宽度必须复位，否则会泄漏到其它用例
  reportHubContentWidth(null)
  document.body.innerHTML = ''
})

describe('Certificates', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listCertificatesMock.mockResolvedValue([])
    confirmMock.mockResolvedValue(true)
  })

  it('重新生成失败时 ElMessage.error 含「重新生成证书失败」，且不提示成功', async () => {
    renewCertificateMock.mockRejectedValueOnce(new Error('500'))
    const wrapper = mount(Certificates, { attachTo: document.body })
    wrappers.push(wrapper)
    await flushPromises()

    const renewBtn = wrapper.findAll('button').find((b) => b.text().includes('重新生成自签名'))
    expect(renewBtn).toBeTruthy()
    await renewBtn!.trigger('click')
    await flushPromises()

    expect(renewCertificateMock).toHaveBeenCalledTimes(1)
    // POST 重新生成全局静默，组件必须自己提示失败
    expect(ElMessage.error).toHaveBeenCalledWith(expect.stringContaining('重新生成证书失败'))
    // 失败不得冒充成功
    expect(ElMessage.success).not.toHaveBeenCalled()
  })

  it('宽屏：证书详情进第三栏而不是新弹窗，关闭后列表原样保留', async () => {
    listCertificatesMock.mockResolvedValue([
      {
        id: 'c1', name: '网关证书', cert_type: 'server', subject: 'CN=gw', issuer: 'CN=gw',
        serial_number: '01', valid_from: 1_760_000_000, valid_to: 1_900_000_000,
        days_remaining: 300, cert_path: '/etc/cert.pem', fingerprint: 'ab:cd:ef', enabled: true,
        bound_to: 'web',
      },
    ])
    reportHubContentWidth(1400)
    const host = document.createElement('div')
    host.id = 'hub-inspector-target'
    document.body.appendChild(host)

    const wrapper = mount(Certificates, { attachTo: document.body })
    wrappers.push(wrapper)
    await flushPromises()

    const viewBtn = wrapper.findAll('button').find((b) => b.text().trim() === '查看')
    expect(viewBtn, '找不到按钮「查看」').toBeTruthy()
    await viewBtn!.trigger('click')
    await flushPromises()

    // 详情投送到 Hub 预留的第三栏，页面内不再出现覆盖式弹窗
    expect(host.querySelector('.side-inspector')).not.toBeNull()
    expect(host.querySelector('.side-inspector-title')?.textContent).toBe('证书详情')
    expect(host.textContent).toContain('网关证书')
    expect(host.textContent).toContain('ab:cd:ef')
    expect(host.textContent).toContain('绑定服务')
    expect(wrapper.find('.el-dialog').exists()).toBe(false)

    host.querySelector<HTMLButtonElement>('.side-inspector-close')!.click()
    await flushPromises()

    expect(host.querySelector('.side-inspector')).toBeNull()
    // 关闭详情不得影响证书列表
    expect(wrapper.findAll('button').some((b) => b.text().trim() === '查看')).toBe(true)
  })
})
