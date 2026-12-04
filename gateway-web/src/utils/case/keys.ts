/**
 * 对象键名 snake_case ↔ camelCase 通用转换。
 *
 * 用途：后端 ts-rs 生成的契约类型是 snake_case，视图层统一用 camelCase。
 * 在数据边界（API 响应 → 视图模型 / 视图模型 → 请求 payload）集中转换，
 * 避免视图层散落读取原始契约字段。
 *
 * 规则：
 * - 只转 plain object（原型为 Object.prototype 或 null）的键；
 * - 数组递归处理元素，但不转数组本身（数组无键名）；
 * - Date / bigint / null / undefined / 基本类型保持原样；
 * - 字段复杂或需特殊映射（如枚举转换、bigint→number）的模型请用显式 toXxxView，不走本工具。
 */

/** snake_case → camelCase（运行时，吞掉连续下划线与开头下划线） */
function toCamelKey(key: string): string {
  return key.replace(/_+([a-z0-9])/g, (_, c: string) => c.toUpperCase())
}

/** camelCase → snake_case（运行时，去掉开头可能产生的下划线） */
function toSnakeKey(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`).replace(/^_/, '')
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== 'object') return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** 递归把 plain object 的键从 snake_case 转为 camelCase */
export function camelizeKeys<T>(obj: T): Camelize<T> {
  if (Array.isArray(obj)) {
    return obj.map((item) => camelizeKeys(item)) as unknown as Camelize<T>
  }
  if (!isPlainObject(obj)) {
    return obj as unknown as Camelize<T>
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    out[toCamelKey(k)] = camelizeKeys(v)
  }
  return out as Camelize<T>
}

/** 递归把 plain object 的键从 camelCase 转为 snake_case（写操作回传后端用） */
export function snakeizeKeys<T>(obj: T): Snakeize<T> {
  if (Array.isArray(obj)) {
    return obj.map((item) => snakeizeKeys(item)) as unknown as Snakeize<T>
  }
  if (!isPlainObject(obj)) {
    return obj as unknown as Snakeize<T>
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    out[toSnakeKey(k)] = snakeizeKeys(v)
  }
  return out as Snakeize<T>
}

// ---- 类型级转换：让调用方拿到精确的 camelCase / snake_case 返回类型 ----

export type CamelCase<S extends string> = S extends `${infer H}_${infer T}`
  ? `${H}${Capitalize<CamelCase<T>>}`
  : S

type TrimStartUnderscore<S extends string> = S extends `_${infer R}` ? TrimStartUnderscore<R> : S

export type SnakeCase<S extends string> = TrimStartUnderscore<
  S extends `${infer H}${infer T}`
    ? H extends Capitalize<H>
      ? `_${Lowercase<H>}${SnakeCase<T>}`
      : `${H}${SnakeCase<T>}`
    : S
>

export type Camelize<T> = T extends Array<infer U>
  ? Array<Camelize<U>>
  : T extends object
    ? { [K in keyof T as K extends string ? CamelCase<K> : K]: Camelize<T[K]> }
    : T

export type Snakeize<T> = T extends Array<infer U>
  ? Array<Snakeize<U>>
  : T extends object
    ? { [K in keyof T as K extends string ? SnakeCase<K> : K]: Snakeize<T[K]> }
    : T

// ---- 仅转换跨页标识字段（方案 B）----
// 后端契约全字段是 snake_case，但视图层只需把跨页流转的标识字段统一为 camelCase
// （device_id/device_ids/point_id/point_name），其余配置字段保持 snake_case，
// 避免把 slave_id/address_num 等 30+ 字段一并卷入全站重构。
// 写操作回传后端时用 snakeizeKeys 转回——其余字段本就是 snake，snakeize 只动 camel 的标识字段。

type IdKeyMap = {
  device_id: 'deviceId'
  device_ids: 'deviceIds'
  point_id: 'pointId'
  point_name: 'pointName'
}

const ID_KEY_MAP: Record<keyof IdKeyMap, IdKeyMap[keyof IdKeyMap]> = {
  device_id: 'deviceId',
  device_ids: 'deviceIds',
  point_id: 'pointId',
  point_name: 'pointName',
}

/** 类型级：把对象中的标识字段键名转成 camelCase，其余字段不变 */
export type WithCamelIds<T> = T extends Array<infer U>
  ? Array<WithCamelIds<U>>
  : T extends object
    ? { [K in keyof T as K extends keyof IdKeyMap ? IdKeyMap[K] : K]: WithCamelIds<T[K]> }
    : T

/**
 * 运行时：仅把标识字段（device_id/device_ids/point_id/point_name）转为 camelCase，递归处理嵌套。
 * 其余字段保持原样。用于视图层数据出口。
 */
export function mapIdFields<T>(obj: T): WithCamelIds<T> {
  if (Array.isArray(obj)) {
    return obj.map((item) => mapIdFields(item)) as unknown as WithCamelIds<T>
  }
  if (!isPlainObject(obj)) {
    return obj as unknown as WithCamelIds<T>
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    out[ID_KEY_MAP[k as keyof IdKeyMap] ?? k] = mapIdFields(v)
  }
  return out as WithCamelIds<T>
}
