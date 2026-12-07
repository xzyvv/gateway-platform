# 前端协议名与能力唯一事实源（gateway-web）

> 目的：说明前端存在**两套协议词汇**、各自的边界与映射，以及「协议元数据 / 能力门控」的唯一来源。
> 混用两套词汇会得到「下拉里选得到、后端不认」的组合；自建能力表会与后端注册表漂移。

---

## 1. 两套词汇：设备域 vs 协议工具域

前端有**两套互不等价**的协议标识，不是重复实现，而是两个业务域：

| 域 | 用途 | 取值 | 单一来源 |
| --- | --- | --- | --- |
| **设备域**（南向采集协议） | 设备 / 点位 / 总线配置时选「这台设备走什么协议」 | `modbus` / `dlt645` / `cjt188` / `iec104` / `opcua` …（**以「后端注册表」为准**，见 §2） | `src/composables/devices/protocolMeta.ts` |
| **协议工具域**（调试工具协议标识） | 抓包 / 发帧 / 单步 / 协议转换里选「用什么协议解析或转换」 | `modbus-tcp` / `modbus-rtu` / `mqtt` / `opc-ua` | `src/api/protocolTools/constants.ts` `PROTO_LABEL` / `ProtoType` |

### 映射关系（设备域 → 协议工具域）

| 设备域 | 协议工具域 | 说明 |
| --- | --- | --- |
| `modbus` + 变体 `rtu` | `modbus-rtu` | 串口 Modbus |
| `modbus` + 填了 TCP 端点 / 变体走 TCP | `modbus-tcp` | `protocolEndpointPlaceholder('modbus')` 提示「填写后走 Modbus TCP」 |
| `opcua` | `opc-ua` | 仅大小写/连字符差异 |
| `dlt645` / `cjt188` / `iec104` | —（工具域无对应项） | 工具域不覆盖这些协议 |
| —（设备域无对应项） | `mqtt` | 工具域的转换目标，非南向采集协议 |

**规则**：跨域传递协议名时必须显式映射，不要直接把一域的字符串喂给另一域的接口或下拉。
判断某处属于哪一域，看它最终打到哪个后端接口：`/api/devices`、`/api/points`、`/api/config` → 设备域；
`/api/protocol-tools/*`、`/api/protocols/*` → 协议工具域。

---

## 2. 设备域元数据：后端注册表是唯一事实源

`protocolMeta.ts` 提供全部派生数据，**不要在页面里另写一份**：

| 导出 | 用途 |
| --- | --- |
| `protocolOptions` / `protocolLabel` | 下拉选项与展示名（响应式，启动时为兜底值） |
| `protocolTransportOf(p)` | `serial` / `tcp` / `local`（决定是否需要端点、是否走 TCP） |
| `protocolVariantsOf(p)` | 协议变体：modbus → `rtu`/`ascii`；dlt645 → `2007`/`1997`；cjt188 → `2018`/`2004` |
| `protocolAddressPlaceholder(p)` / `protocolEndpointPlaceholder(p)` | 地址 / 端点输入提示 |
| `protocolDefaultTimeoutMs(p)` / `isProtocolDefaultTimeout(ms)` | 默认超时与「是否仍是默认值」判定 |
| `protocolType(p)` | 徽标配色 |

刷新链路：`loadProtocolMeta()` → `applyProtocolMetadata(entries)` 用**后端注册表**覆盖兜底值
（label、transport、默认超时、变体、选项都从同一份 entries 派生）。
因此新增协议不需要改前端常量，但**必须确认后端注册表已注册**，否则下拉里不出现。

---

## 3. 能力门控：唯一来源是 `useProtocolCaps`

「这个协议支不支持读 / 写 / 扫描 / 抓包 / 单步」这类判断只有一个来源：

- `src/composables/acquisition/useProtocolCaps.ts` — 拉取并缓存能力矩阵（模块级缓存，可 `resetProtocolCapsCache()` 供测试重置）
- `src/composables/acquisition/useProtocolGates.ts` — 把 `capsOf(protocol)` 展开成 `supports_*` computed，页面直接用

已接入：`useRegisterScan.ts`、`useAutoDetect.ts`、`useProtocolGates.ts`（及其页面）。

### 已知分叉

| 分叉 | 位置 | 后果 |
| --- | --- | --- |
| 从站扫描自建能力表 | `src/views/acquisition/scan/SlaveScan.vue:101-123` 自己维护 `protocolCaps` map，未走 `useProtocolCaps()` | 与后端注册表漂移；新增协议要改两处 |

---

## 4. 改动检查清单

1. 新增南向协议：确认后端注册表已注册 → 前端不需要加常量；只在**确有前端专属语义**时补 `protocolMeta.ts` 兜底。
2. 新增调试工具协议：改 `api/protocolTools/constants.ts` 的 `PROTO_LABEL` + `ProtoType`，并确认后端 `/api/protocol-tools/*` 认这个值。
3. 需要「某协议是否支持某动作」：用 `useProtocolCaps()` / `useProtocolGates()`，**不要在页面里写 `supportsMap = { modbus: {...} }`**。
4. 跨域传协议名：显式映射（见 §1 映射表），不要直接透传字符串。
5. 文案里出现协议名：设备域用 `protocolLabel[p]`，工具域用 `PROTO_LABEL[p]`，不要硬编码。
