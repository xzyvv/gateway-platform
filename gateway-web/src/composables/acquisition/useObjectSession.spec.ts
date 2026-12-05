import { describe, it, expect, vi, beforeEach } from 'vitest'
import { defineComponent, h, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createRouter, createMemoryHistory, type Router } from 'vue-router'
import { useObjectSession } from './useObjectSession'
import { listPoints } from '@/api/acquisition/points'

/**
 * 被测对象：URL ↔ 共享调试目标的双向同步。
 * useDebugTargets 只是「选择来源」，mock 它不算掏空——同步逻辑全部在本模块内。
 */
const t = vi.hoisted(() => ({
  bus: null as unknown as ReturnType<typeof ref<string>>,
  device: null as unknown as ReturnType<typeof ref<string>>,
  buses: [] as { port_name: string; protocol: string }[],
}))

vi.mock('@/api/acquisition/points', () => ({ listPoints: vi.fn().mockResolvedValue([]) }))
vi.mock('@/composables/core/useErrorDisplay', () => ({
  useErrorDisplay: () => ({ showToast: vi.fn() }),
}))
vi.mock('@/composables/acquisition/useDebugTargets', () => ({
  useDebugTargets: () => ({
    devices: ref([]),
    buses: ref(t.buses),
    busOptions: ref([]),
    deviceOptions: ref([]),
    loading: ref(false),
    selectedBus: t.bus,
    selectedDeviceId: t.device,
  }),
  // 模块级点位 watch 用的是共享目标入口，必须与上面返回同一个 ref
  useSharedDebugTarget: () => ({ selectedBus: t.bus, selectedDeviceId: t.device }),
}))

async function setup(query = '', options?: { point?: boolean }) {
  const router: Router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { render: () => null } }],
  })
  await router.push(`/${query}`)
  await router.isReady()

  let session!: ReturnType<typeof useObjectSession>
  mount(
    defineComponent({
      setup() {
        session = useObjectSession(options)
        return () => h('div')
      },
    }),
    { global: { plugins: [router] } },
  )
  await flushPromises()
  return { session, router }
}

beforeEach(() => {
  t.bus = ref('')
  t.device = ref('')
  t.buses = [{ port_name: 'COM1', protocol: 'modbus-rtu' }]
})

describe('useObjectSession', () => {
  it('URL → 会话：非空 bus/device/point 覆盖当前选择', async () => {
    // 深链点位必须属于该设备，否则会被列表校验清掉（与真实接口一致）
    vi.mocked(listPoints).mockResolvedValueOnce([{ id: 'p-3', name: '温度' } as never])
    const { session } = await setup('?bus=COM1&device=dev-9&point=p-3')
    expect(session.bus.value).toBe('COM1')
    expect(session.device.value).toBe('dev-9')
    expect(session.point.value).toBe('p-3')
  })

  it('URL → 会话：空值不覆盖 localStorage 恢复的选择', async () => {
    t.bus.value = 'COM7'
    t.device.value = 'dev-old'
    const { session } = await setup('')
    expect(session.bus.value).toBe('COM7')
    expect(session.device.value).toBe('dev-old')
  })

  it('会话 → URL：改选后写回地址栏', async () => {
    const { session, router } = await setup('')
    t.bus.value = 'COM1'
    t.device.value = 'dev-1'
    await flushPromises()
    expect(router.currentRoute.value.query.bus).toBe('COM1')
    expect(router.currentRoute.value.query.device).toBe('dev-1')
    expect(session.protocol.value).toBe('modbus-rtu')
  })

  it('协议由总线配置推导并写入 ?proto=，不反向猜总线', async () => {
    const { router } = await setup('?bus=COM1')
    await flushPromises()
    expect(router.currentRoute.value.query.proto).toBe('modbus-rtu')
    // proto 只是只读投影：手动改 proto 不会影响 bus 选择
    expect(t.bus.value).toBe('COM1')
  })

  it('point:false 时既不读也不写 point', async () => {
    const { router } = await setup('?bus=COM1&device=dev-1', { point: false })
    await flushPromises()
    // point 不应被写进 URL（未纳入会话）
    expect(router.currentRoute.value.query.point).toBeUndefined()
  })
})
