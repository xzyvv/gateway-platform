import { describe, it, expect } from 'vitest'
import { camelizeKeys, snakeizeKeys, mapIdFields } from './keys'

describe('camelizeKeys', () => {
  it('snake_case 键转 camelCase', () => {
    expect(camelizeKeys({ device_id: 'd1', point_name: '温度', sample_count: 3 })).toEqual({
      deviceId: 'd1',
      pointName: '温度',
      sampleCount: 3,
    })
  })

  it('递归转换嵌套对象', () => {
    expect(
      camelizeKeys({ outer_key: { inner_key: 'v', deep_count: 2 } }),
    ).toEqual({ outerKey: { innerKey: 'v', deepCount: 2 } })
  })

  it('对象数组递归转换元素，基本类型数组不转元素', () => {
    expect(camelizeKeys([{ device_id: 'a' }, { device_id: 'b' }])).toEqual([
      { deviceId: 'a' },
      { deviceId: 'b' },
    ])
    // 字符串数组元素本身不是对象，保持原样
    expect(camelizeKeys(['a_b', 'c_d'])).toEqual(['a_b', 'c_d'])
  })

  it('已是 camelCase 的键保持不变（幂等）', () => {
    const input = { deviceId: 'd1', pointName: 'p' }
    expect(camelizeKeys(input)).toEqual(input)
  })

  it('null / undefined / bigint / Date 保持原样', () => {
    const d = new Date(0)
    const out = camelizeKeys({ created_at: 0n, at: d, none: null, maybe: undefined })
    expect(out).toEqual({ createdAt: 0n, at: d, none: null, maybe: undefined })
    // bigint 与 Date 引用/类型不变
    expect(typeof out.createdAt).toBe('bigint')
    expect(out.at).toBe(d)
  })

  it('空对象 / 空数组', () => {
    expect(camelizeKeys({})).toEqual({})
    expect(camelizeKeys([])).toEqual([])
  })

  it('连续下划线与开头下划线：a__b → aB、_id → Id', () => {
    expect(camelizeKeys({ a__b: 1, _id: 2 })).toEqual({ aB: 1, Id: 2 })
  })
})

describe('snakeizeKeys', () => {
  it('camelCase 键转 snake_case', () => {
    expect(snakeizeKeys({ deviceId: 'd1', pointName: '温度' })).toEqual({
      device_id: 'd1',
      point_name: '温度',
    })
  })

  it('递归转换嵌套对象与对象数组', () => {
    expect(snakeizeKeys({ outerKey: [{ innerKey: 'v' }] })).toEqual({
      outer_key: [{ inner_key: 'v' }],
    })
  })

  it('首字母大写的键不会产生开头下划线', () => {
    expect(snakeizeKeys({ DeviceId: 'd1' })).toEqual({ device_id: 'd1' })
  })

  it('null / undefined / 基本类型保持原样', () => {
    expect(snakeizeKeys({ deviceId: null, count: undefined, ok: true })).toEqual({
      device_id: null,
      count: undefined,
      ok: true,
    })
  })
})

describe('往返还原', () => {
  it('纯 snake_case 输入 camelize 后再 snakeize 还原', () => {
    const input = { device_id: 'd1', quality_breakdown: { good: 1, bad: 0 }, tags: ['a', 'b'] }
    expect(snakeizeKeys(camelizeKeys(input))).toEqual(input)
  })
})

describe('mapIdFields（仅转标识字段）', () => {
  it('只转 device_id/device_ids/point_id/point_name，其余 snake 字段保持不变', () => {
    const input = {
      device_id: 'd1',
      device_ids: ['d1', 'd2'],
      point_id: 'p1',
      point_name: '温度',
      // 以下配置字段应保持 snake_case（方案 B 不卷入）
      slave_id: 1,
      address_num: 4,
      function_code: '03',
      byte_order: 'ABCD',
    }
    expect(mapIdFields(input)).toEqual({
      deviceId: 'd1',
      deviceIds: ['d1', 'd2'],
      pointId: 'p1',
      pointName: '温度',
      slave_id: 1,
      address_num: 4,
      function_code: '03',
      byte_order: 'ABCD',
    })
  })

  it('递归转换嵌套对象与对象数组的标识字段', () => {
    const input = { outer: { device_id: 'd1' }, list: [{ point_id: 'p1' }, { point_id: 'p2', slave_id: 2 }] }
    expect(mapIdFields(input)).toEqual({
      outer: { deviceId: 'd1' },
      list: [{ pointId: 'p1' }, { pointId: 'p2', slave_id: 2 }],
    })
  })

  it('已为 camelCase 的标识字段不会变回去（幂等）', () => {
    const input = { deviceId: 'd1', pointId: 'p1', slave_id: 1 }
    expect(mapIdFields(input)).toEqual(input)
  })

  it('Date / null / undefined / 基本类型保持原样', () => {
    const d = new Date(0)
    expect(mapIdFields({ at: d, device_id: null, point_id: undefined, n: 5 })).toEqual({
      at: d,
      deviceId: null,
      pointId: undefined,
      n: 5,
    })
  })

  it('与 snakeizeKeys 配合：视图模型写回后端时标识字段还原，其余字段本就 snake 不变', () => {
    // 模拟：后端原始数据（snake）→ 视图层 mapIdFields → 写回时 snakeizeKeys
    const raw = { device_id: 'd1', point_id: 'p1', slave_id: 1, address_num: 4 }
    const view = mapIdFields(raw)
    expect(snakeizeKeys(view)).toEqual(raw)
  })
})
