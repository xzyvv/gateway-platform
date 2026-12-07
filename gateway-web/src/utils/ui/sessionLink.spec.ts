import { describe, expect, it } from 'vitest'
import {
  buildSessionLink,
  diagnosisLink,
  historyLink,
  logsLink,
  packetCaptureLink,
} from './sessionLink'

function queryOf(location: unknown): Record<string, unknown> {
  expect(location).toMatchObject({ name: expect.any(String), query: expect.any(Object) })
  return (location as { query: Record<string, unknown> }).query
}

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
    // 页面筛选键与会话键分离：目标页的筛选条件读 f 前缀键
    expect(url.searchParams.get('fbus')).toBe('rs485_a')
    expect(url.searchParams.get('fdevice')).toBe('meter 1')
    expect(url.searchParams.get('fpoint')).toBe('meter1_voltage')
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
    const location = historyLink({ device: 'd1', point: 'd1_temp' })

    expect(location).toMatchObject({ name: 'DataPipelineHub' })
    expect(queryOf(location)).toMatchObject({
      tab: 'history',
      device: 'd1',
      point: 'd1_temp',
      point_id: 'd1_temp',
    })
  })

  it('diagnosisLink / packetCaptureLink 落到既有页签', () => {
    const diagnosis = diagnosisLink({ device: 'd1', point: 'p1' })
    const packet = packetCaptureLink({ bus: 'bus1', device: 'd1' })

    expect(diagnosis).toMatchObject({ name: 'OpsHub' })
    expect(queryOf(diagnosis)).toMatchObject({ tab: 'task-diagnosis', point: 'p1' })
    expect(packet).toMatchObject({ name: 'ProtocolConsoleHub' })
    expect(queryOf(packet)).toMatchObject({ tab: 'packet', sub: 'packet-capture', bus: 'bus1', fbus: 'bus1', fdevice: 'd1' })
  })

  it('logsLink 用点位或设备 ID 作为关键词，并可带 error 级别', () => {
    const byPoint = logsLink({ device: 'd1', point: 'p1', level: 'error' })
    const byDevice = logsLink({ device: 'd1' })

    expect(byPoint).toMatchObject({ name: 'SystemHub' })
    expect(queryOf(byPoint)).toMatchObject({ tab: 'logs', filter: 'p1', level: 'error' })
    expect(queryOf(byDevice)).toMatchObject({ tab: 'logs', filter: 'd1' })
    expect(queryOf(byDevice).level).toBeUndefined()
  })
})
