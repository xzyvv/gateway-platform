import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElFormItem, ElSelect } from 'element-plus'
import EmptyState from '@/components/EmptyState.vue'
import BusParamFields from '@/components/industrial/BusParamFields.vue'

/**
 * D1：参数配置 › 总线配置页签行为测试。
 *
 * 这一页决定「采集器连什么、怎么连」，字段选错等于现场从第一天就采不到数。
 * 本轮把参数收敛到接入工作台（唯一可写入口），因此必须钉住：
 *   1. 串行协议才出现波特率/校验/数据位/停止位；网络协议必须出现对端地址；
 *      Modbus 例外——它是串行协议但填了 tcp_addr 就走 TCP，所以两者都显示；
 *   2. 参数区以 `readonly` 渲染：任何控件改动都**不写回宿主草稿**（否则会与工作台的
 *      立即写入互相覆盖），OPC UA 认证块也不得被物化出来；
 *   3. 仍可写的只有总线身份（名称 / 协议）与删除，且都走「草稿 + 保存并应用」；
 *   4. 空列表要有创建入口，删除要按索引上抛。
 */

vi.mock('@/composables/devices/protocolMeta', () => ({
  protocolLabel: {
    modbus: 'Modbus RTU/TCP',
    dlt645: 'DL/T 645',
    iec104: 'IEC 104',
    opcua: 'OPC UA',
    iec101: 'IEC 101',
  } as Record<string, string>,
  protocolType: () => 'primary',
  protocolTransportOf: (p: string) =>
    ({ iec104: 'tcp', opcua: 'tcp', modbus: 'serial', dlt645: 'serial', iec101: 'serial' })[p] ?? 'serial',
  protocolVariantsOf: (p: string) => (p === 'iec101' ? [{ value: 'iec101_balanced', label: '平衡式' }] : []),
  protocolEndpointPlaceholder: (p: string) => `对端地址（${p}）`,
}))

const routerPush = vi.hoisted(() => vi.fn())
// 新增总线与参数调整都已收敛到「设备 › 快速接入」：本页只给深链，不再新增一行、也不再可写
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: routerPush }),
}))

import BusConfigTab from './BusConfigTab.vue'

interface BusLike {
  port_name: string
  protocol: string
  baud_rate?: number
  parity?: string
  data_bits?: number
  stop_bits?: number
  tcp_addr?: string
  variant?: string | null
  opcua?: Record<string, unknown>
  asdu_addr_len?: number | null
  tcp_concurrent?: number | null
}

function bus(over: Partial<BusLike> = {}): BusLike {
  return {
    port_name: 'COM3',
    protocol: 'modbus',
    baud_rate: 9600,
    parity: 'none',
    data_bits: 8,
    stop_bits: 1,
    tcp_addr: '',
    variant: null,
    ...over,
  }
}

async function settle() {
  await flushPromises()
  await nextTick()
}

function mountTab(buses: BusLike[], portErrors = new Map<number, string>()) {
  return mount(BusConfigTab, {
    props: { modelValue: buses as never, portErrors },
    global: {
      stubs: {
        PortSelect: true,
        BaudrateSelect: true,
        ParitySelect: true,
        DataBitsSelect: true,
        StopBitsSelect: true,
        ProtocolSelector: true,
      },
    },
  })
}

function labels(wrapper: ReturnType<typeof mountTab>): string[] {
  return wrapper.findAll('.el-form-item__label').map((l) => l.text())
}

describe('BusConfigTab 总线配置', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('串行协议：展示波特率/校验位/数据位/停止位，总线名走串口选择', async () => {
    const buses = [bus({ protocol: 'dlt645' })]
    const wrapper = mountTab(buses)

    const text = labels(wrapper)
    expect(text).toContain('波特率')
    expect(text).toContain('校验位')
    expect(text).toContain('数据位')
    expect(text).toContain('停止位')
    expect(wrapper.findAllComponents({ name: 'PortSelect' })).toHaveLength(1)
    // dlt645 无对端地址字段
    expect(text).not.toContain('对端地址')
    expect(wrapper.text()).toContain('串行')
  })

  it('网络协议：不显示串行参数，必须出现对端地址与「必填」提示', async () => {
    const wrapper = mountTab([bus({ protocol: 'iec104', port_name: 'iec104_1' })])

    const text = labels(wrapper)
    expect(text).not.toContain('波特率')
    expect(text).toContain('对端地址')
    expect(wrapper.text()).toContain('网络协议必填')
    expect(wrapper.text()).toContain('网络')
    // 网络协议的总线名是纯标识输入框
    expect(wrapper.find('input[placeholder="如: iec104_1（仅作总线标识）"]').exists()).toBe(true)
  })

  it('Modbus 是对端地址的例外：填了才走 TCP，提示文案必须说清', async () => {
    const wrapper = mountTab([bus()])

    const text = labels(wrapper)
    expect(text).toContain('对端地址')
    expect(text).toContain('波特率')
    expect(wrapper.text()).toContain('留空走串口 Modbus RTU / ASCII；填写后走 Modbus TCP')
  })

  it('协议只读：不再提供协议下拉，只给带总线名的切换深链（G2）', async () => {
    const buses = [bus()]
    const wrapper = mountTab(buses)

    expect(wrapper.findAllComponents({ name: 'ProtocolSelector' })).toHaveLength(0)
    expect(wrapper.emitted('protocol-change')).toBeUndefined()
    expect(buses[0]!.protocol).toBe('modbus')

    const sw = wrapper.findAll('button').find((b) => b.text().includes('前往快速接入切换协议'))
    expect(sw).toBeTruthy()
    await sw!.trigger('click')
    // 预填走一次性键 onb_bus，不占用会话键 bus
    expect(routerPush).toHaveBeenCalledWith({
      name: 'DeviceHub',
      query: { tab: 'quick-setup', onb_bus: 'COM3' },
    })
  })

  it('参数区只读：任何控件改动都不写回宿主草稿（含 OPC UA 认证块不被物化）', async () => {
    // 现场风险：配置页若也能改参数，工作台的立即写入会被这里的未保存草稿覆盖回去。
    const buses = [
      bus({ protocol: 'opcua', port_name: 'opcua_1', tcp_addr: 'opc.tcp://10.0.0.9:4840' }),
    ]
    const wrapper = mountTab(buses)

    expect(wrapper.findComponent(BusParamFields).props('readonly')).toBe(true)
    expect(wrapper.text()).toContain('OPC UA 认证（不配置即匿名只读）')

    for (const select of wrapper.findAllComponents(ElSelect)) {
      // 'fast' 对退避下拉是合法档位，对其它下拉只是普通字符串：只读态下一律不得写回
      select.vm.$emit('update:modelValue', 'fast')
    }
    await settle()

    expect(buses[0]!.opcua).toBeUndefined()
    expect(buses[0]!.variant).toBeNull()
    expect(buses[0]!.tcp_concurrent).toBeUndefined()
  })

  it('给出只读说明与指向快速接入的深链（顶部按钮与说明按钮同一落点）', async () => {
    const wrapper = mountTab([bus()])

    expect(wrapper.text()).toContain('此处仅展示当前值')
    expect(wrapper.text()).toContain('快速接入 › 总线')

    const jumps = wrapper.findAll('button').filter((b) => b.text().includes('前往快速接入'))
    // 顶部「新增总线」+ 只读说明 + 每条总线的「切换协议」深链
    expect(jumps).toHaveLength(3)
    await jumps[1]!.trigger('click')
    expect(routerPush).toHaveBeenCalledWith({ name: 'DeviceHub', query: { tab: 'quick-setup' } })
  })

  it('网络协议缺对端地址时给出补填提示，并带总线名深链到快速接入', async () => {
    // 现场风险：协议切换会清空 tcp_addr，而本页参数只读；不给提示会让用户以为这条总线已配好。
    const wrapper = mountTab([bus({ protocol: 'iec104', port_name: 'iec104_1' })])

    expect(wrapper.text()).toContain('未填对端地址')
    const fill = wrapper.findAll('button').find((b) => b.text().includes('前往快速接入补填'))!
    expect(fill).toBeTruthy()
    await fill.trigger('click')
    // 预填走一次性键 onb_bus，不占用会话键 bus
    expect(routerPush).toHaveBeenCalledWith({
      name: 'DeviceHub',
      query: { tab: 'quick-setup', onb_bus: 'iec104_1' },
    })
  })

  it('已填对端地址的网络总线与串行总线都不出现补填提示', async () => {
    // Modbus 留空走串口是合法配置，不能被当成缺参数
    const wrapper = mountTab([
      bus({ protocol: 'iec104', port_name: 'iec104_1', tcp_addr: '10.0.0.9:2404' }),
      bus({ protocol: 'modbus', port_name: 'COM3' }),
    ])

    expect(wrapper.findAll('button').some((b) => b.text().includes('前往快速接入补填'))).toBe(false)
  })

  it('总线名为空时把该行的校验错误透传给表单项', async () => {
    const wrapper = mountTab([bus()], new Map([[0, '总线名称不能为空']]))

    const nameItem = wrapper.findAllComponents(ElFormItem).find((i) => i.props('label') === '总线名称')!
    expect(nameItem.props('error')).toBe('总线名称不能为空')
  })

  it('删除按索引上抛；新增总线只给「快速接入」深链，不再在本页新增一行', async () => {
    const wrapper = mountTab([bus(), bus({ port_name: 'COM4' })])

    const deleteBtns = wrapper.findAll('button').filter((b) => b.text() === '删除')
    expect(deleteBtns).toHaveLength(2)
    await deleteBtns[1]!.trigger('click')
    expect(wrapper.emitted('remove')).toEqual([[1]])

    // 两处都能新增会让现场误判「改完到底生效没有」：本页只保留已有总线的身份与删除
    expect(wrapper.emitted('add')).toBeUndefined()
    const addBtns = wrapper.findAll('button').filter((b) => b.text().includes('前往快速接入新增总线'))
    expect(addBtns).toHaveLength(1)
    await addBtns[0]!.trigger('click')
    expect(routerPush).toHaveBeenCalledWith({ name: 'DeviceHub', query: { tab: 'quick-setup' } })
  })

  it('空列表：显示空态，空态按钮同样深链到快速接入', async () => {
    const wrapper = mountTab([])

    const empty = wrapper.findComponent(EmptyState)
    expect(empty.exists()).toBe(true)
    expect(empty.text()).toContain('还没有总线')
    empty.vm.$emit('action')
    await settle()
    expect(routerPush).toHaveBeenCalledWith({ name: 'DeviceHub', query: { tab: 'quick-setup' } })
  })
})
