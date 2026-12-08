import { describe, it, expect, afterEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'

const mockConfirmClose = vi.fn(async () => true)

// 点位工作区在本文件只验证「续接面板把目标设备与本场景文案交给了它」：
// 工作区自身的行为（表单 / 批量 / 扫描 / 复制 / 工具 / 导入 / 脏守卫）见 PointWorkspace.spec.ts
vi.mock('@/views/points/PointWorkspace.vue', () => ({
  default: {
    name: 'PointWorkspace',
    props: [
      'deviceId', 'deviceName', 'device', 'shell', 'title', 'subtitle',
      'submitLabel', 'closeLabel', 'continueAfterSave', 'forceDialog', 'entries', 'list',
    ],
    emits: ['points-changed', 'saved', 'close'],
    template: '<section class="workspace-stub"><button class="stub-close" @click="$emit(\'close\')">close</button></section>',
    methods: {
      confirmClose: () => mockConfirmClose(),
    },
  },
}))

const Followup = (await import('./DevicePointsFollowup.vue')).default

const mounted: ReturnType<typeof mount>[] = []

function mountFollowup() {
  const wrapper = mount(Followup, { props: { deviceId: 'd1', deviceName: '设备一' } })
  mounted.push(wrapper)
  return wrapper
}

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount()
  vi.clearAllMocks()
})

describe('DevicePointsFollowup', () => {
  it('只把目标设备与本场景文案交给点位工作区，不再自己接线表单与守卫', () => {
    const wrapper = mountFollowup()
    const workspace = wrapper.findComponent({ name: 'PointWorkspace' })
    expect(workspace.exists()).toBe(true)
    expect(workspace.props('deviceId')).toBe('d1')
    expect(workspace.props('deviceName')).toBe('设备一')
    expect(workspace.props('shell')).toBe('surface')
    expect(workspace.props('title')).toBe('配置点位 · 设备一')
    expect(workspace.props('submitLabel')).toBe('保存并继续')
    expect(workspace.props('closeLabel')).toBe('完成')
    // 本面板自己就占着第三栏：工作区内部编辑面必须走弹窗，不能再抢一栏
    expect(workspace.props('forceDialog')).toBe(true)
  })

  it('工作区上抛 close 时通知父组件关闭', async () => {
    const wrapper = mountFollowup()
    await wrapper.find('.stub-close').trigger('click')
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('暴露 confirmClose：父组件开设备表单前可先确认点位修改', async () => {
    const wrapper = mountFollowup()
    await expect((wrapper.vm as unknown as { confirmClose: () => Promise<boolean> }).confirmClose()).resolves.toBe(true)
    expect(mockConfirmClose).toHaveBeenCalled()
  })

  it('用户在确认框里选择继续编辑时不关闭', async () => {
    mockConfirmClose.mockResolvedValueOnce(false)
    const wrapper = mountFollowup()
    await expect((wrapper.vm as unknown as { confirmClose: () => Promise<boolean> }).confirmClose()).resolves.toBe(false)
  })
})
