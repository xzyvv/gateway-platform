/**
 * MQTT 上行测试失败原因翻译（唯一真源）。
 *
 * 后端在「北向没有 MQTT 客户端实例」时统一返回「MQTT 客户端未启动（mqtt.enabled=false）」。
 * 但网关启动时 broker 连不上，客户端同样会缺席，而配置里 mqtt.enabled 仍是 true ——
 * 直接把这句话透给用户，会让人跑去把「启用」开关又关又开，方向完全错。
 *
 * 这里按「配置是否启用」区分两种成因，给出各自该做的下一步。
 * 「上行转发 › 通道转发」与「配置管理 › 运行参数 › MQTT」两处共用，避免各写一份后漂移。
 */
export interface MqttChannelState {
  /** 配置里的启用开关（不是运行态连接状态） */
  enabled: boolean
  /** 配置里的 broker 地址，仅用于把提示写具体 */
  broker?: string
}

export function explainMqttTestError(err: string | undefined, c: MqttChannelState): string {
  const raw = err || '上行测试失败：MQTT 客户端未启动或模板编译失败'
  if (!raw.includes('MQTT 客户端未启动')) return raw
  if (!c.enabled) {
    return 'MQTT 通道当前是停用状态，网关不会上报任何数据。请先到「配置管理 › 运行参数 › MQTT」打开「启用」并「保存并应用」。'
  }
  return `MQTT 已启用，但网关未能与 ${c.broker || '配置的 Broker'} 建立连接（配置正确、链路不通）。请检查 Broker 地址、端口与网络连通性，必要时到「系统 › 日志」查看连接错误。`
}
