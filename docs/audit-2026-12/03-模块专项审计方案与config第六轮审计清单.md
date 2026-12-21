# 模块专项审计方案与 config 第六轮审计清单（2026-12）

> 评审范围：`gateway-core/src/south`、`gateway-core/src/engine|queue|north`、`gateway-api`、`gatewayd`，以及 `gateway-core/src/config` 的收口专项审计。
> 执行顺序固定为：`config` 收口 → `south` → `engine/queue/north` → `gateway-api` → `gatewayd`。
> 轮次定额（共 9 轮，不含 `config/` 收口）：`south` 4 轮、`engine/queue/north` 2 轮、`gateway-api` 2 轮、`gatewayd` 1 轮。
> 硬约束：每项发现必须提供文件/行号、可触发路径、实际影响、ROI 优先级与回归用例；不无限扩大审计范围。

---

## 1. 通用门禁与退出标准

- 每个模块完成后必须运行：
  - `cargo fmt --all -- --check`
  - `cargo clippy --workspace --all-targets --offline -- -D warnings`
  - 该模块相关单测与集成测试
- 每个模块的退出标准：
  1. 连续一轮无 P0/P1；
  2. P2 有明确修复或风险接受结论；
  3. P3 记录即可，不阻塞进入下一阶段；
  4. 相关回归用例补齐，不破坏历史兼容策略；
  5. 发现修复后不得以“全面重读”替代验收，按停止标准收口。
- 分级定义：
  - **P0**：安全绕过、数据静默丢失/错写、整机不可启动；
  - **P1**：常见配置/现场路径下功能静默失效、升级兼容性回归；
  - **P2**：边界场景错误、校验口径分裂、误导性报错、局部不一致；
  - **P3**：低概率/低影响健壮性问题、可观测性或维护性问题。

---

## 2. 模块专项审计方案

**轮次定额**

| 顺序 | 模块 | 审计轮次 |
|---|---|---|
| 1 | `config/` 收口 | 第六轮专项审计（已结束） |
| 2 | `south/` | **4 轮** |
| 3 | `engine/queue/north` | **2 轮** |
| 4 | `gateway-api` | **2 轮** |
| 5 | `gatewayd` | **1 轮** |

### 2.1 `south/`（第一站，4 轮）

**范围**
- `south/bus/`：串口与 TCP 任务、帧缓冲/帧提取、重连、超时、半双工方向控制与资源释放；
- `south/protocol/`：modbus、dlt645、cjt188、mc、iec101、iec104、opcua、s7comm、bacnet、registry；
- `south/scheduler/`：点位分组与批量、重试/退避、暂停/恢复、热重载、设备状态与离线判定。

**重点检查项**
1. 帧边界、粘包/拆包、CRC/校验、BCD/字节序转换、长度与整数溢出；
2. 串口独占与释放、TCP 重连竞态、超时后旧响应串包、批量读失败降级；
3. 写命令语义：不确定结果、禁止重发、控制优先级、只写点位；
4. 调度器热重载：设备/点位删除后的任务与分组残留、暂停状态恢复；
5. 表计地址/DI 与总线方言一致性，Modbus 功能码与寄存器数量边界。

**方法**
- 静态审计 + 协议向量单测 + 收发回环/虚拟总线 + 故障注入（超时、断链、错帧、部分响应）；
- 优先检查写路径与异常恢复路径，而非仅正常读路径。

**轮次拆分（共 4 轮）**
1. **第 1 轮（已完成）**：`south/bus`、`south/scheduler`、`modbus` 与表计共享层（事务取消槽位泄漏、写超时槽位释放、CJT188 `datetime` 配置/运行一致性）。
2. **第 2 轮**：其余串口协议帧/解码/方言（dlt645、cjt188、mc、bacnet、iec101、s7comm）与 `common` 编解码层。
3. **第 3 轮**：TCP/直连协议（modbus tcp、iec104、opcua、s7comm、bacnet）建链、重连、并发、写语义与资源释放。
4. **第 4 轮**：跨模块回归与收口（批量/超时/退避/恢复、写路径不确定语义、虚拟总线/模拟设备/真实设备冒烟、遗留 P2/P3 处理）。

**退出标准**：south 单测、协议回归、模拟/真实设备冒烟通过；写路径无静默错写。

### 2.2 `engine/queue/north`（第二站，2 轮）

**范围**
- `engine/`：处理器、聚合、公式、告警、编解码、指标、监控、日志；
- `queue/`：内存队列、SQLite 存储、淘汰、保留期、事务；
- `north/`：MQTT 发布/outbox/重连/事件循环、Webhook 客户端、payload、dispatch。

**重点检查项**
1. 数据一致性：采集→处理→入队→上行是否丢数、重复、乱序、时间戳错误；
2. 队列持久化：断电/崩溃恢复、WAL、事务回滚、淘汰与在途记录、保留期清理；
3. 北向断网：outbox 重放、QoS1 确认、重连后重复投递/丢包、背压；
4. 并发与锁：全局状态、告警规则热更新、指标计数、批量写；
5. 负载与边界：大点位、慢消费者、广播 Lagged、内存上限、超大 payload。

**方法**
- SQLite 崩溃/并发写测试、断网重连模拟、outbox 重放、长时间压测、故障注入；
- 对告警、虚拟点位、公式等“配置错了会静默不生效”的链路做配置↔运行一致性测试。

**轮次拆分（共 2 轮）**
1. **第 1 轮**：`engine/` + `queue/`（处理管道、聚合、公式、告警、编解码、队列/SQLite 持久化、崩溃恢复、淘汰与保留期）。
2. **第 2 轮**：`north/`（MQTT 发布/outbox/重连/QoS1、Webhook、payload、dispatch）+ engine/queue/north 跨模块数据不丢不重与压测回归收口。

### 2.3 `gateway-api`（第三站，2 轮）

**范围**
- 中间件与鉴权：auth、限流、CORS、请求 ID、幂等；
- 配置与设备/总线/点位写接口、批量导入、版本回滚、reload；
- 实时 WS、历史查询、导出、文件上传、证书、系统设置、自愈接口。

**重点检查项**
1. 鉴权绕过：匿名只读、主 token、写接口、WebSocket、静态资源、错误分支；
2. 配置保存事务：脱敏还原、校验、持久化、热重载、失败回滚、审计；
3. 校验口径：API 校验、`config/` 校验、启动校验是否一致；
4. 输入边界：路径穿越、上传文件、CSV 导出、超长字段、JSON 类型混淆；
5. 并发写：幂等键、重复提交、reload 与保存竞态、内存与磁盘状态。

**方法**
- 路由清单逐条标注鉴权要求；构造无 token/错误 token/匿名只读矩阵；
- 写接口正常/非法/失败注入/重复提交测试；保存失败后的磁盘与内存对比。

**轮次拆分（共 2 轮）**
1. **第 1 轮**：鉴权/中间件、配置与设备/总线/点位写接口、事务回滚、脱敏还原、输入边界（上传/导出/路径）、幂等与并发写。
2. **第 2 轮**：全路由契约回归、实时 WS、历史/导出、证书/设置/自愈接口、鉴权矩阵与失败注入复测收口。

### 2.4 `gatewayd`（第四站，1 轮）

**范围**：`bootstrap/helpers/`、启动编排、采集初始化、北向初始化、Web 启动、自愈/守护、优雅停机。

**重点检查项**
1. 启动顺序与 fail-closed：配置非法、端口占用、证书错误、模板缺失时是否拒绝启动而非半启动；
2. 部分初始化失败后的资源释放、supervisor 重启、退出码；
3. 优雅停机：WS/HTTP 请求收尾、队列 drain、串口释放、北向 flush 顺序与超时；
4. 配置热重载与启动路径是否使用同一展开/校验逻辑。

**方法**：坏配置/坏端口/断链/信号退出/重启恢复集成测试。

**轮次拆分（共 1 轮）**：单轮覆盖启动顺序/fail-closed、部分初始化失败资源释放、supervisor/退出码、优雅停机、配置热重载与启动校验一致性，并完成集成回归收口。

---

## 3. `config/` 第六轮专项审计清单

> 重点：配置校验 ↔ 实际运行/保存/升级的一致性。以下各项在收口修复中逐项处理并补回归用例。

### P0/P1

| # | 问题 | 位置 | 影响 | 处理 |
|---|---|---|---|---|
| 1 | 北向目标标签校验 trim、映射不 trim | `config/north_targets.rs` 校验与 `apply_effective_north_targets` | Webhook `" HTTPS "` 降级为 http；MQTT `"用户名 / 密码 "` 凭据被清空匿名连接 | 校验拒绝首尾空白；映射侧统一 trim（双保险） |
| 2 | 北向认证凭据为空未拦截 | `config/north_targets.rs` | MQTT 用户名认证空 user/pass、Webhook Token 空令牌、Basic `":"` 静默无认证 | 校验要求对应凭据非空；回归用例覆盖 |
| 3 | 报警规则 trim 口径与运行期不一致 | `config/alarm.rs`、`engine/alarm_rules.rs`、`config/validate/report.rs` | 带空格 `cond/dev/pt` 通过校验，运行期不触发或离线规则失效；体检 dev/pt 口径不一致 | 运行期编译统一规范化 trim；报告/运行比较同口径；回归用例 |
| 4 | 新增严格校验缺少存量兜底 | `config/loader.rs`、`config/template.rs`、`config/validate/gate.rs` | 存量表计点位缺 DI/地址非法、模板坏 DI 会阻断升级启动 | 加载路径降级（停用点位/丢弃坏模板点位并 warn）；停用点位不参与 DI 门禁 |

### P2

| # | 问题 | 位置 | 影响 | 处理 |
|---|---|---|---|---|
| 5 | 体检与启动/保存门禁分裂 | `config/validate/report.rs` vs `gate.rs` | 重复总线端口/设备标识等仅体检报错，保存/启动可写入导致运行期覆盖/误伤 | 总线端口、设备 id/name 唯一性进入 `validate_all` 共享门禁 |
| 6 | 展开点位缺重复寻址与 CJT188 方言校验 | `config/validate/gate.rs`、`gatewayd`、`gateway-api` | `address_map` 覆盖导致重复地址启动放行；CJT188 4/14 位 DI 与总线方言不匹配运行期失败 | 新增展开寻址校验；展开 DI 校验按总线变体精确限定 |
| 7 | 模板名 trim 口径不一致 | `config/validate/report.rs`、`config/template.rs` | 设备模板名带空白时体检与展开结果不一致 | 保存模板名 trim；查找与体检统一 trim 口径 |
| 8 | `web.listen_addr` 校验 trim、启动解析不 trim | `config/web.rs`、`gatewayd/.../assemble/web.rs` | 带空白地址保存通过但重启失败 | 校验拒绝首尾空白；启动解析侧同样 trim 双保险 |

### P3

| # | 问题 | 位置 | 影响 | 处理 |
|---|---|---|---|---|
| 9 | 模板目录加载顺序不确定 / 删除墓碑部分状态 | `config/template.rs` | 同名模板文件覆盖顺序不确定；墓碑落盘失败状态不一致 | 目录项排序加载；删除先持久化墓碑失败则回滚 |
| 10 | 低优先级校验缺口 | `config/telemetry.rs`、`gate.rs`、`validate/field.rs`、`north_targets.rs` | telemetry/NTP/tcp_addr/北向预设 opts 缺基本校验 | 补语义校验与回归用例 |

### 收口结论

- 上述 P0/P1/P2/P3 项修复并补充回归用例后，`config/` 专项审计结束；
- 后续不再安排无边界全量重读，按本方案顺序转入 `south/` 专项审计。

---

## 4. `south/` 专项审计执行记录

### 第 1 轮（已完成）
| 问题 | 位置 | 处理 |
|---|---|---|
| Modbus TCP 事务被调度超时取消后 waiter/槽位泄漏，占满并发池后恒 Busy | `south/protocol/modbus/transaction.rs` | `PendingTxGuard` Drop 回收 waiter 并唤醒槽位；回归用例 `cancelled_submit_releases_waiter_and_slot` |
| 写超时仅移除自身 waiter 时未释放槽位 | `south/protocol/modbus/transaction.rs` | 移除成功即 `release_slot()` 后再 `abort_all()` |
| CJT188 独有 `data_type="datetime"` 被配置门禁误拒 / 运行期大小写空白不识别 | `south/protocol/cjt188/frames.rs`、`config/point.rs`、`config/validate/gate.rs`、`config/loader.rs`、`config/template.rs` | 协议感知 `is_valid_point_data_type`；运行期 trim+忽略大小写；回归用例覆盖 |

### 第 2 轮（已完成）
| 问题 | 位置 | 处理 |
|---|---|---|
| 超长 BCD 数据解码 `i64` 溢出：debug panic / release 回绕后仍报 Good | `south/protocol/common/codec.rs` | 改为 `checked_mul/checked_add`，溢出返回 `None` 走解码失败；回归用例 `test_decode_bcd_overflow_returns_none` |
| 表计/串口协议与 common 编解码层逐项复核 | dlt645、cjt188、mc、bacnet、iec101、s7comm、common/frame_extract、decode | 未发现其它高置信度 P0/P1；遗留低风险项转入后续轮次或记录 |

### 第 3 轮（已完成）
| 问题 | 位置 | 处理 |
|---|---|---|
| OPC UA 连续读失败触发的后台 teardown 存在竞态：期间若有读成功清零计数，延迟任务仍会把刚恢复的会话拆掉 | `south/protocol/opcua/lifecycle.rs`、`opcua/mod.rs` | 失败计数改为 `Arc<AtomicU32>`；后台任务拿到 session 锁后复核计数，已恢复则跳过 teardown；回归用例 `recovered_read_before_background_teardown_does_not_disconnect` |
| IEC104 STARTDT 握手只校验控制域首字节，畸形/残留帧可能被误判为握手成功 | `south/protocol/iec104/collector.rs` | 完整比对 4 字节 `STARTDT_CON`（0B 00 00 00） |
| IEC104 总召唤窗口内 `unacked` 使用无保护 `+= 1`，超长/异常帧流可溢出 | `south/protocol/iec104/interrogation.rs` | 改为 `saturating_add` |
| 其余 TCP/直连协议（modbus tcp、s7comm、bacnet）资源释放/写语义/建链路径复核 | `south/bus/tcp_task.rs`、`s7comm`、`bacnet` | 未发现其它高置信度 P0/P1 |

### 第 4 轮（已完成）
| 问题 | 位置 | 处理 |
|---|---|---|
| Modbus TCP 写事务 `frame_sent` 在池满等待/构造帧前就置 true，取消时可能把确定未下发误报为 WriteUncertain | `south/protocol/modbus/transaction.rs`、`south/bus/tcp_task.rs` | 新增 `submit_with_priority_and_sent`，仅在确认事务有效且即将写 socket 时置位；回归用例 `busy_submit_does_not_mark_frame_sent` |
| `DeviceState.consecutive_failures` 自增未饱和，极端长期失败可溢出 | `south/scheduler/device_state.rs` | 改为 `saturating_add`，回归用例 `test_consecutive_failures_saturating` |
| 跨模块回归复核（bus/scheduler/TOCTOU 取消、写语义、批量超时、重连/资源释放） | south 全链路 | 单测/回归全量通过，无新增 P0/P1 |

> 说明：`south/` 4 轮专项审计完成，下一站为 `engine/queue/north` 2 轮。

### engine/queue/north 第 1 轮（已完成）
| 问题 | 位置 | 处理 |
|---|---|---|
| 后台任务退避 jitter 公式错误：实际只落在 `[0.75*base, base]`，永远取不到右侧 +25%；`base=1` 时有 50% 概率返回 0 导致退避失效立即重启 | `engine/supervision.rs` | 抽出纯函数 `jittered_delay_with_nanos`，修正为 `[max(1,0.75*base), base+0.25*base]`；秒/毫秒退避共用；回归用例验证区间边界与 `base=1` 不等于 0 |
| `DataQueue::enqueue` 在 `flush_fallback` 失败时直接 `?` 返回，当前新批次被静默丢弃 | `queue/mod.rs` | flush 失败时把当前批次保留进 fallback 并同步降级指标；回归用例 `enqueue_retains_new_points_when_flush_fallback_fails` |

### engine/queue/north 第 2 轮（已完成）
| 问题 | 位置 | 处理 |
|---|---|---|
| MQTT outbox 重放时 `mark_replay_payload` 直接把带 1 字节压缩标志（0x00/0x01）的载荷当 JSON 解析，必然失败并原样返回，补传报文 `latest` 永远为 true | `north/payload.rs` | 按压缩标志分别解包：0x00 明文、0x01 gzip 解压→改 latest=false→重压，损坏封装原样返回；兼容裸 JSON；回归用例 `mark_replay_payload_handles_compression_flag_envelope` |

### gateway-api 第 1 轮（已完成）
| 问题 | 位置 | 处理 |
|---|---|---|
| `PUT /api/north/targets`、`PUT /api/north/presets` 先校验后还原脱敏占位，且旧配置在加锁前读取：GET 回传的 `Webhook.header="********"` 会被严格 header 校验拒绝保存；并发写时旧凭据回填存在 TOCTOU | `web/api/system/handlers/north_targets.rs`、`web/config_apply.rs` | `ConfigWrite` 暴露持锁旧配置 `old()`；改为在事务锁内先还原脱敏值再校验，抽出 `prepare_north_targets/presets`；回归用例 `prepare_targets_restores_redacted_header_before_validation` |

### gateway-api 第 2 轮（已完成）
| 问题 | 位置 | 处理 |
|---|---|---|
| 历史 CSV 导出的公式注入防护可被前导空白/Tab/CR/LF 绕过（` =1+1`、`\t=cmd`） | `web/api/history/handlers/mod.rs` | `csv_field` 对首字符与 trim 后首字符同时判定公式前缀，并对 Tab/CR/LF 开头字段加 `'` 前缀；回归用例 `export_csv_guards_formula_like_fields_including_leading_whitespace` |

### gatewayd 第 1 轮（已完成）
| 问题 | 位置 | 处理 |
|---|---|---|
| 优雅停机序列未停止 NTP 后台校时任务（文档声称 stop ntp/health，但 `ShutdownInputs` 未传 NtpManager、也未调用 `stop()`），停机窗口内 NTP 仍可能调系统时钟，干扰 SQLite drain/资源拆解 | `gatewayd/src/bootstrap/helpers/shutdown.rs`、`gatewayd/src/bootstrap/mod.rs` | `ShutdownInputs` 增加 `ntp`，在 health monitors / queue drain 前调用 `ntp.stop()`；回归用例 `shutdown_stops_ntp_before_queue_drain` |
