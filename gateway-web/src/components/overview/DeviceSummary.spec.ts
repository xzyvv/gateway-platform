/**
 * 总览设备卡的在线态契约。
 *
 * 这里钉住的是「状态点必须来自真实采集数据」：
 *   - 设备卡的数据源 DeviceConfig 没有运行态字段，不能再断言恒在线；
 *   - onlineState 明确给 true/false 时分别渲染绿点 / 空心环；
 *   - 没有该项（设备还没点位、尚无采集）时必须渲染「未知」，不能默认在线。
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import DeviceSummary from './DeviceSummary.vue'
import type { DeviceConfig } from '@/api/types'

function dev(id: string): DeviceConfig {
  return {
    id,
    name: `设备 ${id}`,
    template: 'modbus-holding',
    bus: 'bus-1',
    protocol: 'modbus',
    address: '1',
    slave_id: 1,
    address_map: null,
    interval: 5,
  }
}

describe('DeviceSummary 在线态', () => {
  it('true 渲染在线、false 渲染离线、缺省渲染未知', () => {
    const wrapper = mount(DeviceSummary, {
      props: {
        deviceList: [dev('d1'), dev('d2'), dev('d3')],
        onlineState: { d1: true, d2: false },
      },
    })

    expect(wrapper.findAll('.device-status-dot.online')).toHaveLength(1)
    expect(wrapper.findAll('.device-status-dot.offline')).toHaveLength(1)
    // d3 没有采集数据：既不能冒充在线，也不能判成离线
    expect(wrapper.findAll('.device-status-dot.unknown')).toHaveLength(1)
    expect(wrapper.get('.device-status-dot.unknown').attributes('aria-label')).toContain('未知')
  })

  it('点击设备卡抛出 device-click，携带整条设备配置', async () => {
    const wrapper = mount(DeviceSummary, {
      props: { deviceList: [dev('d1')], onlineState: { d1: true } },
    })

    await wrapper.get('.device-card').trigger('click')

    const events = wrapper.emitted('device-click')
    expect(events).toHaveLength(1)
    expect((events![0]![0] as DeviceConfig).id).toBe('d1')
  })
})
