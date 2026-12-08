import { describe, it, expect, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ElSelect } from 'element-plus'
import BusParamFields from './BusParamFields.vue'
import ParitySelect from '@/components/industrial/ParitySelect.vue'
import type { BusConfig } from '@/api/types'

/**
 * 总线参数字段组（接入工作台可写 / 运行参数只读，两处共用同一份实现）。
 *
 * 字段选错等于现场从第一天就采不到数，因此必须钉住：
 *   1. 串行协议才有波特率与帧格式；网络协议必须出现对端地址，Modbus 两者都出现；
 *   2. 改动一律以局部补丁上抛（组件不改模型），OPC UA 认证块在渲染期不得被物化；
 *   3. 安全策略与安全模式互为约束，选择时自动纠正，别等保存才被后端拦下；
 *   4. 只读态下一律不上抛：配置页不得写回宿主草稿（否则会覆盖工作台的立即写入）。
 */

vi.mock('@/composables/devices/protocolMeta', () => ({
  protocolTransportOf: (p: string) =>
    ({ iec104: 'tcp', opcua: 'tcp', modbus: 'serial', dlt645: 'serial', iec101: 'serial' })[p] ?? 'serial',
  protocolVariantsOf: (p: string) => (p === 'iec101' ? [{ value: 'iec101_balanced', label: '平衡式' }] : []),
  protocolEndpointPlaceholder: (p: string) => `对端地址（${p}）`,
}))

function bus(over: Partial<BusConfig> = {}): BusConfig {
  return {
    port_name: 'COM3',
    protocol: 'modbus',
    baud_rate: 9600,
    parity: 'none',
    data_bits: 8,
    stop_bits: 1,
    timeout_ms: 1000,
    retry_count: 2,
    retry_delay_ms: 200,
    de_pin: null,
    modbus_mode: 'rtu',
    dlt645_version: '2007',
    variant: null,
    asdu_addr_len: null,
    opcua: null,
    tcp_addr: null,
    tcp_concurrent: null,
    channel_capacity: 128,
    reconnect_backoff: { seconds: [1, 2, 5, 10, 30], jitter_ratio: 0.2 },
    ...over,
  } as BusConfig
}

function mountFields(over: Partial<BusConfig> = {}, readonly = false) {
  return mount(BusParamFields, { props: { bus: bus(over), readonly } })
}

type Fields = ReturnType<typeof mountFields>

function labels(wrapper: Fields): string[] {
  return wrapper.findAll('.el-form-item__label').map((l) => l.text())
}

function patches(wrapper: Fields): Array<[Partial<BusConfig>]> {
  return (wrapper.emitted('update:bus') ?? []) as Array<[Partial<BusConfig>]>
}

/** 按表单项标签定位（同一页可能有多个下拉，按标签取才不会取错） */
function selectOf(wrapper: Fields, label: string) {
  const item = wrapper.findAll('.el-form-item').find((row) => {
    const el = row.find('.el-form-item__label')
    return el.exists() && el.text().includes(label)
  })
  expect(item, `应存在表单项「${label}」`).toBeTruthy()
  return item!.findComponent(ElSelect)
}

async function settle() {
  await flushPromises()
  await nextTick()
}

/**
 * 模拟宿主：控件改动 → 组件上抛补丁 → 宿主把补丁合并回模型。
 * 组件不改模型，所以不合并的话「切到用户名认证后出现用户名输入」这类联动永远不发生。
 */
async function pick(wrapper: Fields, label: string, value: unknown) {
  selectOf(wrapper, label).vm.$emit('update:modelValue', value)
  await settle()
  const last = patches(wrapper).at(-1)
  if (last) {
    await wrapper.setProps({ bus: { ...wrapper.props('bus'), ...last[0] } as BusConfig })
    await settle()
  }
}

describe('BusParamFields 字段可见性', () => {
  it('串行协议展示波特率与帧格式，不展示对端地址', () => {
    const wrapper = mountFields({ protocol: 'dlt645' })
    const text = labels(wrapper)
    expect(text).toContain('波特率')
    expect(text).toContain('校验位')
    expect(text).toContain('数据位')
    expect(text).toContain('停止位')
    expect(text).not.toContain('对端地址')
  })

  it('网络协议不展示串行参数，必须出现对端地址与「必填」提示', () => {
    const wrapper = mountFields({ protocol: 'iec104', port_name: 'iec104_1', tcp_addr: '10.0.0.1:2404' })
    const text = labels(wrapper)
    expect(text).not.toContain('波特率')
    expect(text).toContain('对端地址')
    expect(wrapper.text()).toContain('网络协议必填')
  })

  it('Modbus 是对端地址的例外：两者都展示，提示说清留空走串口', () => {
    const wrapper = mountFields()
    const text = labels(wrapper)
    expect(text).toContain('对端地址')
    expect(text).toContain('波特率')
    expect(wrapper.text()).toContain('留空走串口 Modbus RTU / ASCII；填写后走 Modbus TCP')
  })

  it('仅当填写了 tcp_addr 才出现 TCP 并发（串口总线恒为 1）', () => {
    expect(labels(mountFields())).not.toContain('TCP 并发')
    const wrapper = mountFields({ tcp_addr: '192.168.1.10:502' })
    expect(labels(wrapper)).toContain('TCP 并发')
    expect(wrapper.text()).toContain('单连接同时在途请求数，默认 8')
  })
})

describe('BusParamFields 补丁上抛', () => {
  it('帧格式与对端地址以局部补丁上抛，清空对端地址写回 null', async () => {
    const serial = mountFields()
    serial.findComponent(ParitySelect).vm.$emit('update:modelValue', 'even')
    expect(patches(serial).at(-1)).toEqual([{ parity: 'even' }])

    const network = mountFields({ protocol: 'iec104', port_name: 'iec104_1', tcp_addr: '10.0.0.1:2404' })
    const endpoint = network
      .findAll('input')
      .find((i) => (i.attributes('placeholder') ?? '').includes('对端地址（iec104）'))!
    await endpoint.setValue('')
    expect(patches(network).at(-1)).toEqual([{ tcp_addr: null }])
  })

  it('协议变体只在协议有变体时出现，选择写值、清空写回 null', async () => {
    const wrapper = mountFields({ protocol: 'iec101' })

    await pick(wrapper, '协议变体', 'iec101_balanced')
    expect(patches(wrapper).at(-1)).toEqual([{ variant: 'iec101_balanced' }])

    await pick(wrapper, '协议变体', '')
    expect(patches(wrapper).at(-1)).toEqual([{ variant: null }])

    expect(labels(mountFields())).not.toContain('协议变体')
  })

  it('IEC104 才有公共地址长度，清空写回 null（默认 2 字节）', async () => {
    const wrapper = mountFields({ protocol: 'iec104', port_name: 'iec104_1', tcp_addr: '10.0.0.1:2404' })
    expect(labels(wrapper)).toContain('公共地址长度')

    await pick(wrapper, '公共地址长度', 1)
    expect(patches(wrapper).at(-1)).toEqual([{ asdu_addr_len: 1 }])

    await pick(wrapper, '公共地址长度', undefined)
    expect(patches(wrapper).at(-1)).toEqual([{ asdu_addr_len: null }])

    expect(labels(mountFields())).not.toContain('公共地址长度')
  })

  it('重连退避选中预设才改写；「自定义」保护现场手调档位', async () => {
    const wrapper = mountFields()

    await pick(wrapper, '重连退避', 'fast')
    expect(patches(wrapper).at(-1)).toEqual([
      { reconnect_backoff: { seconds: [1, 1, 2, 3, 5, 10], jitter_ratio: 0.2 } },
    ])

    const before = patches(wrapper).length
    await pick(wrapper, '重连退避', 'custom')
    expect(patches(wrapper)).toHaveLength(before)
  })
})

describe('BusParamFields OPC UA 认证', () => {
  const opcuaBus = { protocol: 'opcua', port_name: 'opcua_1', tcp_addr: 'opc.tcp://10.0.0.9:4840' } as const

  it('默认匿名 + 明文，且渲染期不上抛（不配置就是 null）', () => {
    const wrapper = mountFields(opcuaBus)
    expect(wrapper.text()).toContain('OPC UA 认证（不配置即匿名只读）')
    expect(selectOf(wrapper, '认证方式').props('modelValue')).toBe('anonymous')
    expect(selectOf(wrapper, '安全策略').props('modelValue')).toBe('none')
    expect(selectOf(wrapper, '安全模式').props('modelValue')).toBe('none')
    expect(wrapper.emitted('update:bus')).toBeUndefined()
  })

  it('切到用户名认证：出现用户名/密码输入，并把值作为补丁上抛', async () => {
    const wrapper = mountFields(opcuaBus)

    await pick(wrapper, '认证方式', 'username')
    expect(patches(wrapper).at(-1)![0].opcua).toMatchObject({ auth: 'username', security_mode: 'none' })

    const username = wrapper.find('input[placeholder="Server 分配的用户名"]')
    expect(username.exists()).toBe(true)
    expect(wrapper.find('input[placeholder="支持 enc: 密文"]').exists()).toBe(true)
    await username.setValue('ops')
    expect(patches(wrapper).at(-1)![0].opcua).toMatchObject({ auth: 'username', username: 'ops' })
  })

  it('安全策略切到非 none 时，安全模式自动升级为签名加密；切回 none 时强制回退', async () => {
    const wrapper = mountFields(opcuaBus)
    await pick(wrapper, '安全策略', 'basic256sha256')
    expect(patches(wrapper).at(-1)![0].opcua).toMatchObject({
      security_policy: 'basic256sha256',
      security_mode: 'sign_and_encrypt',
    })

    const back = mountFields({
      ...opcuaBus,
      opcua: {
        auth: 'anonymous',
        username: null,
        password: null,
        security_policy: 'basic256sha256',
        security_mode: 'sign',
        client_cert_path: null,
        client_key_path: null,
        trust_server_certs: true,
      },
    })
    await pick(back, '安全策略', 'none')
    expect(patches(back).at(-1)![0].opcua).toMatchObject({ security_policy: 'none', security_mode: 'none' })
  })

  it('选了签名模式但策略仍是 none 时，策略自动升到 Basic256Sha256', async () => {
    const wrapper = mountFields(opcuaBus)
    await pick(wrapper, '安全模式', 'sign')
    expect(patches(wrapper).at(-1)![0].opcua).toMatchObject({
      security_mode: 'sign',
      security_policy: 'basic256sha256',
    })
  })

  it('X.509 认证或非 none 策略才要求证书与私钥路径', async () => {
    const wrapper = mountFields(opcuaBus)
    expect(wrapper.find('input[placeholder="/etc/gateway/opcua/client.crt"]').exists()).toBe(false)

    await pick(wrapper, '认证方式', 'certificate')
    expect(wrapper.find('input[placeholder="/etc/gateway/opcua/client.crt"]').exists()).toBe(true)
    expect(wrapper.find('input[placeholder="/etc/gateway/opcua/client.key"]').exists()).toBe(true)
  })
})

describe('BusParamFields 只读态', () => {
  it('只读时控件全部禁用，任何改动都不上抛', async () => {
    const wrapper = mountFields(
      { protocol: 'opcua', port_name: 'opcua_1', tcp_addr: 'opc.tcp://10.0.0.9:4840' },
      true,
    )

    const selects = wrapper.findAllComponents(ElSelect)
    expect(selects.length).toBeGreaterThan(0)
    for (const select of selects) {
      expect(select.props('disabled')).toBe(true)
      // 'fast' 对退避下拉是合法档位，对其它下拉只是普通字符串：只读态下一律不得上抛
      select.vm.$emit('update:modelValue', 'fast')
    }
    await settle()

    expect(wrapper.emitted('update:bus')).toBeUndefined()
  })
})
