/**
 * DLT645 / CJT188 的点位寻址契约。
 *
 * 设备 `address` 是表计通信地址；点位 `data_id` 才是数据标识 DI。
 * 不要把用户输入的 DI 写进设备 address，也不要因 `PointPayload.address`
 * 必填就伪造一个点位 DI：这两个字段在后端承担不同职责。
 */

export type MeterProtocol = 'dlt645' | 'cjt188'

export function meterProtocolOf(protocol: string | null | undefined): MeterProtocol | null {
  const value = (protocol ?? '').trim().toLowerCase()
  if (value === 'dlt645' || value === 'cjt188') return value
  return null
}

export function isDlt645(protocol: string | null | undefined): boolean {
  return meterProtocolOf(protocol) === 'dlt645'
}

/** CJT188-2004/2018 使用 2 字节 DI；其余/空值按内建 Vendor7 的 7 字节 DI。 */
export function cjt188DataIdHexLength(variant: string | null | undefined): 4 | 14 {
  const value = (variant ?? '').trim().toLowerCase()
  return value === '2004' || value === '2018' ? 4 : 14
}

/** 去除空白与常见 `0x` 前缀，便于现场粘贴；后端本身只过滤十六进制字符。 */
export function normalizeMeterDataId(raw: string): string {
  return raw.trim().replace(/^0x/i, '').replace(/\s+/g, '')
}

export function meterDataIdError(
  protocol: string | null | undefined,
  dataId: string,
  variant?: string | null,
): string | null {
  const meter = meterProtocolOf(protocol)
  if (!meter) return null
  const value = normalizeMeterDataId(dataId)
  if (!value) return meter === 'dlt645' ? '请填写 8 位十六进制数据标识 DI' : '请填写数据标识 DI'

  const rawVariant = (variant ?? '').trim().toLowerCase()
  // 向导传入 undefined 表示没有总线上下文，CJT188 两种长度都接受；
  // 传入 null/'' 表示已知 BusConfig 但未设置 variant，后端默认 Vendor7。
  const hasBusContext = variant !== undefined
  const knownVariant = rawVariant || (hasBusContext ? 'vendor7' : '')
  const length = meter === 'dlt645'
    ? 8
    : knownVariant === '2004' || knownVariant === '2018' || knownVariant === 'vendor7'
      ? cjt188DataIdHexLength(knownVariant)
      : null
  const validLengths = length === null ? [4, 14] : [length]
  const expectedText = meter === 'dlt645' ? '8' : validLengths.join(' 或 ')
  const variantLabel = meter === 'cjt188' && length === null ? '当前/未知方言' : '当前总线'
  const label = meter === 'dlt645'
    ? 'DLT645 数据标识 DI 必须为 8 位十六进制字符，如 00010000'
    : `${variantLabel}的 CJT188 DI 必须为 ${expectedText} 位十六进制字符（2004/2018 为 4 位，Vendor7 为 14 位）`
  if (!validLengths.includes(value.length) || !/^[0-9a-fA-F]+$/.test(value)) return label
  return null
}

/** 表单提示：长度随协议/方言变化，避免把 CJT188 全部误写成 14 位。 */
export function meterDataIdHint(
  protocol: string | null | undefined,
  variant?: string | null,
): string {
  const meter = meterProtocolOf(protocol)
  if (meter === 'dlt645') {
    return 'DI 为 4 字节、8 位十六进制，如 00010000；设备通信地址在上方单独显示，不会被 DI 覆盖。'
  }
  if (meter === 'cjt188') {
    if (variant === undefined) {
      return 'CJT188-2004/2018 的 DI 为 4 位十六进制，Vendor7 为 14 位；当前页面未加载总线方言，两种长度均可填写。'
    }
    return cjt188DataIdHexLength(variant) === 4
      ? '当前总线为 CJT188-2004/2018 方言：DI 为 2 字节、4 位十六进制，如 901F。'
      : '当前总线为 CJT188 Vendor7 方言（variant 为空时的默认值）：DI 为 7 字节、14 位十六进制；若设备使用 2004/2018，请在总线配置中选择对应变体。'
  }
  return ''
}

export function meterDataIdPlaceholder(
  protocol: string | null | undefined,
  variant?: string | null,
): string {
  const meter = meterProtocolOf(protocol)
  if (meter === 'dlt645') return '00010000'
  if (meter === 'cjt188') {
    if (variant === undefined) return '4 位（2004/2018）或 14 位（Vendor7）'
    return cjt188DataIdHexLength(variant) === 4 ? '901F' : '901F00000100FF'
  }
  return '按设备协议填写数据标识 / 软元件地址'
}
