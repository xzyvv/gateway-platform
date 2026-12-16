# 领域模型 v1.0

机器定义：[domain-model.v1.schema.json](domain-model.v1.schema.json)
接口定义：[openapi.v1.json](openapi.v1.json)

## 1. 聚合与不变量

`GatewayConfig` 是配置聚合根，包含：

- `drivers[] / channels[] / devices[] / points{devId: Point[]}`
- `alarmRules[] / forwardTargets[] / forwardPresets[]`
- `system`
- `templates[]`
- `revision`、`tplSavedAtMs`

不变量：

1. `driver.id`、`channel.id`、`device.id`、`point.pid`、`template.id`、`alarmRule.id`、`forwardTarget.id` 在各自集合内唯一。
2. `device.chId / drvId` 必须引用存在的通道 / 驱动；`points` 的 key 必须是存在的设备 id。
3. `point.pid` 在设备内唯一、删除后不回收；空 / 重复 pid 由后端分配新号，不能默默覆盖旧号。
4. 报警规则 `devId + pid` 必须引用有效设备 / 点位；`cond=offline` 的规则设备级有效，`pid` 为空。
5. 北向规则引用设备 / 测点：删除设备 / 测点时由后端级联收窄或删除规则，不能留悬空引用。
6. 配置与运行时值分开：配置中的点位不带实时 `value / quality / sampleTsMs`；实时值走 `PointValue` / WebSocket `point` 帧。
7. 北向目标 / 预设的凭据字段只写：读取时 `pass` / `token` / `clientKey` 返回 `null` 或省略，不能回显原文。
8. 时间戳统一 Unix 毫秒整数；`scale / pt / ct` 保留字符串，避免十进制精度丢失。

## 2. 核心实体

| 实体 | 关键字段 | 枚举 / 约束 |
|---|---|---|
| `Driver` | `id, name, proto, enabled, acq{cycleMs,timeoutMs,retry,gapMs}` | `enabled` 为 bool；`acq` 全部毫秒整数 |
| `Channel` | `id, name, label?, proto, mode, enabled, serial?, network?` | `mode: serial | network`；串口 / 网口参数见 schema |
| `Device` | `id, devId, name, chId, drvId, addr, meterType, pt, ct, enabled` | `meterType: 电表 / 水表 / 热量表 / 气表 / 其它` |
| `Point` | `pid, name, unit, dataType, scale, perm, desc, enabled, addr?, di?, byteOrder?, wordOrder?, regType?, cmd?, virt?, expr?, srcs?` | `dataType: Boolean/Short/Word/Float/String`；`perm: r/rw/w` |
| `AlarmRule` | `id, name, level, devId, pid, cond, hi, lo, hold, action, enabled` | `level: error/warn/info`；`cond: gt/lt/out/change/offline`；`action: log/log+ui` |
| `ForwardTarget` | `id, name, proto, host, port, enabled, mqtt?, webhook?, send, rules[]` | `proto: MQTT/Webhook`；`port` 整数；规则见下 |
| `ForwardRule` | `kind=point` 或 `kind=alarm` | 点规则用 `devId+pid`；报警规则用 `levels + devSel + ptSel` |
| `SystemConfig` | `net / time / log` | 端口 / 周期 / 保留等为整数，枚举见 schema |
| `PointTemplate` | `id, name, vendor, model, proto, meterType, pt, ct, note, points[]` | `proto: modbus/cjt188/dlt645` |
| `ForwardPreset` | `id, name, builtin, proto, host, port, note, mqtt?, webhook?, send` | 只持久化自定义预设；内置预设由代码版本管理 |
| `PointValue` | `devId, pid, value, quality, reason?, sampleTsMs` | `value` 可为 null；BAD 不得用旧值冒充；quality 与北向 `pointStatus` 1/2/0 一一对应 |

### 2.1 北向规则两态

- **点规则**：`{ kind: 'point', devId, pid, cycleSec, change, dead, enabled, trig, fallback }`
  - `trig` 是目标级 / 规则级触发方式枚举；`fallback` 为无变化保底秒数，`null` 表示不设。
- **报警事件规则**：`{ kind: 'alarm', levels, clear, enabled, devSel, ptSel }`
  - `devSel` 为空表示全部设备；`ptSel` 为空表示全部测点；`ptSel` 依附 `devSel[0]` 的当前点位 id。
  - 报警是否上送只由北向规则决定，`AlarmRule.action` 只决定本地日志 / 界面处理。

## 3. 当前前端 → v1 映射

当前页面暂时仍使用旧全局模型；`js/05-api-client.js` 的 mock 适配器按此表转成 v1：

| 当前来源 | v1 目标 | 映射说明 |
|---|---|---|
| `driverConfigs[id]` | `Driver` | `acq.cycle/timeout/retry/gap` → `cycleMs/timeoutMs/retry/gapMs`；`enabled:'启用'` → bool |
| `channelConfigs[id]` | `Channel` | `serial.data/stop/parity/flow` → `dataBits/stopBits/parity/flow`；`network.redIp/redPort` → `redundancy`；`devices` 计数不落库 |
| `deviceMeta[id]` | `Device` | `drv` → `drvId`；`chId` 保留；`proto/ch/protoName` 派生字段不进入配置 |
| `devicePoints[dev]` | `GatewayConfig.points` | `type` → `dataType`；`byte/word` → `byteOrder/wordOrder`；`en` → `enabled`；`virt/expr/srcs` 原样 |
| `alarmRules[]` | `AlarmRule` | `dev` → `devId`；`pt`（测点名）→ 对应 `pid`；`en` → `enabled` |
| `fwTargets[]` | `ForwardTarget` | 无 id 的旧目标生成稳定 id；`opts.MQTT/Webhook` → `mqtt/webhook`；`on` → `enabled`；`send` 单位转为 Ms/Sec |
| `fwPresets[]`（非 builtin） | `forwardPresets[]` | 凭据字段清空；内置预设不导出 |
| `sysState` | `SystemConfig` | 端口 / 周期 / 保留天数转整数；中文枚举转固定英文枚举 |
| `pointTemplates[]` | `templates[]` | `vendor/model/meterType/note` 原样；模板点不强制 `pid/perm` |
| `tplSavedAt` | `tplSavedAtMs` | `Date.getTime()`；无值用 null |
| `runtime`（原型默认 true/true） | `RuntimeState` / WS | 运行态由 Rust 持有；前端不再默认已连接 / 调试中 |

## 4. 错误与版本

统一错误体 `Error`：`{ code, message, field?, detail? }`。详见 [openapi.v1.json](openapi.v1.json) 和 [`docs/frontend-integration.md`](../../docs/frontend-integration.md)。

- `revision` 单调递增；写操作带 `If-Match`。
- 409 冲突响应返回当前 revision；前端保留草稿，提供重新加载 / 强制覆盖。
- 422 的 `field` 使用点路径（如 `system.net.webPort`），可直接映射前端表单 `data-k`。

## 5. 兼容窗口

v1.0 阶段允许前端继续用旧全局模型读写页面，但适配层已经是唯一新增网络 / 持久化出入口。页面迁移顺序建议：只读聚合（概览）→ 表单（系统配置）→ 规则（报警 / 北向）→ 工作台点位表（耦合最深）→ 历史 / 日志。迁移一个页面后，禁止该页面再直接写旧模型作为事实来源。
