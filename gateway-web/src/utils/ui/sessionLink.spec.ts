import { describe, expect, it } from 'vitest'
import {
  buildSessionLink,
  diagnosisLink,
  historyLink,
  logsLink,
  packetCaptureLink,
} from './sessionLink'

describe('sessionLink 统一对象会话链接', () => {
  it('只补充缺失的 bus/device/point，并保留原有 tab、highlight 等参数', () => {
    const link = buildSessionLink('/points?tab=points&highlight=p1', {
      bus: 'rs485_a',
      device: 'meter 1',
      point: 'meter1_voltage',
    })
    const url = new URL(`http://local${link}`)

    expect(url.pathname).toBe('/points')
    expect(url.searchParams.get('tab')).toBe('points')
    expect(url.searchParams.get('highlight')).toBe('p1')
    expect(url.searchParams.get('bus')).toBe('rs485_a')
    expect(url.searchParams.get('device')).toBe('meter 1')
    expect(url.searchParams.get('point')).toBe('meter1_voltage')
  })

  it('不覆盖路径中已有的同名参数，空会话值不写入', () => {
    const link = buildSessionLink('/ops?tab=task-diagnosis&device=existing', {
      device: 'next',
      point: '',
    })
    const url = new URL(`http://local${link}`)

    expect(url.searchParams.get('device')).toBe('existing')
    expect(url.searchParams.has('point')).toBe(false)
  })

  it('historyLink 同时携带统一会话 point 与历史查询所需的 point_id', () => {
    const url = new URL(`http://local${historyLink({ device: 'd1', point: 'd1_temp' })}`)

    expect(url.pathname).toBe('/data')
    expect(url.searchParams.get('tab')).toBe('history')
    expect(url.searchParams.get('device')).toBe('d1')
    expect(url.searchParams.get('point')).toBe('d1_temp')
    expect(url.searchParams.get('point_id')).toBe('d1_temp')
  })

  it('diagnosisLink / packetCaptureLink 落到既有页签', () => {
    const diagnosis = new URL(`http://local${diagnosisLink({ device: 'd1', point: 'p1' })}`)
    const packet = new URL(`http://local${packetCaptureLink({ bus: 'bus1', device: 'd1' })}`)

    expect(diagnosis.searchParams.get('tab')).toBe('task-diagnosis')
    expect(diagnosis.searchParams.get('point')).toBe('p1')
    expect(packet.pathname).toBe('/acquisition/console')
    expect(packet.searchParams.get('tab')).toBe('packet-capture')
    expect(packet.searchParams.get('bus')).toBe('bus1')
  })

  it('logsLink 用点位或设备 ID 作为关键词，并可带 error 级别', () => {
    const byPoint = new URL(`http://local${logsLink({ device: 'd1', point: 'p1', level: 'error' })}`)
    const byDevice = new URL(`http://local${logsLink({ device: 'd1' })}`)

    expect(byPoint.searchParams.get('tab')).toBe('logs')
    expect(byPoint.searchParams.get('filter')).toBe('p1')
    expect(byPoint.searchParams.get('level')).toBe('error')
    expect(byDevice.searchParams.get('filter')).toBe('d1')
    expect(byDevice.searchParams.has('level')).toBe(false)
  })
})
