# 脚本目录分工

本仓库存在两个 `scripts/` 目录，职责不同，请勿混用：

## 1. 仓库级：`/scripts/`（本目录）

服务于**整个仓库**的工具脚本，跨 `gateway-core` / `gateway-api` / `gatewayd` / `gateway-desktop` 多个子项目（前端 `gateway-web` 已整体删除，准备从零重构）。

| 脚本 | 作用 |
|------|------|
| `pre-push` | 本地推送门禁（`cp scripts/pre-push .git/hooks/pre-push` 安装）：Rust 侧 `fmt --check` / `check --workspace` / `clippy -D warnings` / workspace 单测 + ts-rs 导出可跑通（产物在 `target/ts-types/`，不入库故无漂移检查）。纯文档推送自动跳过；`SKIP_GATE=1 git push` 可临时绕过。前端门禁已随前端删除移除 |
| `dev-all.ps1` | 一键联调：启动 Rust 网关 (`cargo run -p gatewayd`)，`gateway-web/package.json` 存在时一并起 Vite dev server (`npm run dev`)，Ctrl+C 同时终止（PowerShell 5+；`-Desktop` 一并启动 Tauri 壳） |
| `check_repo_health.ps1` / `check_repo_health.sh` | 仓库健康度扫描：bare CR 检测、rust-toolchain 与 ci.yml 版本一致性、ts-rs 导出完整性（`target/ts-types/`）、CRLF/LF 一致性、构建产物泄漏检测 |
| `f2_supply_chain_check.ps1` / `f2_supply_chain_check.sh` | F2 供应链门禁本地等效：包装 `cargo deny` + `cargo audit`（与 CI `security.yml` 同口径），建议挂 pre-push；退出码 0 干净 / 1 工具安装失败 / 2 deny 失败 / 3 audit 失败 / 4 两者均失败 |
| `soak.ps1` / `soak.sh` | 浸泡测试驱动：串起 Rust `cargo test --test soak` 与进程级 RSS/句柄采样，产物写 `soak-out`（默认 24h，`.ps1` 用 `-DurationSecs`、`.sh` 用 `SOAK_DURATION_SECS` 缩为冒烟）。两侧环境变量同名同义；进程级采样在 Windows 取 `WorkingSet64`/`HandleCount`，在 Linux 取 `/proc/<pid>/statm` 与 `/proc/<pid>/fd`。CI 的 `soak smoke` 作业跑 `.sh` |
| `e2e_smoke.ps1` | 真实进程端到端冒烟：临时配置 + 独立端口拉起 `gatewayd.exe` → 探活 → 登录 → 状态/配置校验/协议/诊断/健康 → 清理；退出码 0 通过 / 1 失败（`-Build` 先编译、`-Port` 换端口、`-KeepTemp` 保留日志） |
| `mock-north-consumer.mjs` | 模拟北向消费者（独立调试脚本，Node 内置模块无依赖）：内置极简 MQTT Broker（默认 `127.0.0.1:1883`，兼容 3.1.1/5.0）与 Webhook 接收端（默认 `127.0.0.1:18091/hook`），终端实时打印北向上送报文并写入 `logs/mock-north-consumer/{mqtt,webhook}.ndjson`；`GET /health` 查看统计、`GET /messages` 查看最近报文；解码网关 MQTT 载荷首字节压缩标志（`0x00` 明文 JSON / `0x01` gzip）；`POST /mqtt/publish` 可向网关下行指令（如 `gateway/<gwId>/cmd/write`）；`--no-puback` 模拟确认丢失（验证网关 outbox 重放）；`--help` 查看参数 |
| `smoke/chain-smoke-protocols.mjs` | 全协议端到端冒烟（9 种）：Modbus TCP + IEC104/S7comm/MC/BACnet/OPC UA + DLT645/CJT188/IEC101，起真实模拟从站 → 临时配置 → 真 `gatewayd` → `/api/history` 断言，含邻点寻址与错地址反向验证；可写协议含反控写入断言（IEC104/IEC101 控制命令、S7/MC/BACnet/DLT645/CJT188 写后读回、OPC UA 写 Value 后基准抬升读回，`verify_readback` + 采集读回）；Modbus TCP 用例另覆盖 FC05/06/16 写、倍率偏移与 4 种可逆公式预设写、只读/超范围/自定义公式拒绝、`verify_readback` 不一致 → `uncertain`（从站 `lieWrite`）、批量写部分成功（`status=partial`/`retryable`）与 `/api/point-tools/read` 批量读（含 NOT_FOUND/重复 id 400）；P2 追加：DLT645-1997 / CJT188-2004 / MC-4E 变体用例；Modbus RTU 故障注入用例（`rtu-badcrc` 首帧坏 CRC 重试、`rtu-silent` 连续丢帧超时重试、`rtu-breaker` 熔断跳过 + 配置重载重置熔断恢复）；`--only iec104,mc` 选协议、`--keep-temp` 留日志。Linux 串口用 socat PTY + Node 从站（`smoke/{modbus-rtu,dlt645,cjt188,iec101}-slave.mjs`），Windows 复用 ps1 从站；CI 作业 `protocol-smoke` |
| `smoke/chain-smoke-north.mjs` | 北向/混合负载端到端冒烟（P2-6/7/10）：① MQTT 下行反控（mock broker 下发 `write_points` → 写 Modbus TCP 从站 → `cmd/response` ok/partial/EXPIRED/重复 request_id 回放 + `/api/metrics` 计数 + `/api/mqtt/command/status`）；② 北向上送（同进程 MQTT + Webhook 含 Modbus TCP/IEC104 点位；丢 PUBACK + 强杀后 outbox 落盘、重启 `latest=false` 补发与实时恢复；`latest_snapshot` + `deadband` + `heartbeat_secs` 抑制/重发）；③ 多协议同进程与优雅停机；`--keep-temp` 留日志；CI 作业 `protocol-smoke` |
| `release_gate.ps1` | 发版前 Windows 一键门禁：按 CI 同口径串起仓库健康度 / api-surface / Rust fmt+check+clippy+test / gatewayd 构建 / 真实进程冒烟，输出每步日志与 `summary.md`；前端与 Playwright E2E 步骤在 `gateway-web/package.json` 不存在时自动 SKIP；默认 fail-fast，`-KeepGoing` 全跑汇总，`-Only` 重跑单项，退出码 0 通过 / 1 失败 |
| `gen_api_surface.py` | 从 `gateway-api/src/web/**/routes.rs` 解析路由，生成 `docs/api-surface.md`（端点/方法/鉴权/handler）；`--check` 只校验不一致并以退出码 1 失败（CI 门禁，防路由与文档漂移） |
| `verify_bugfix.ps1` | bug 修复验证（Windows PowerShell 5+）：① 改动范围体检（吞错模式 / 门禁口径变更 / 契约面变更）② 证据链检查（有无回归网、断言是否被改软）③ 全量门禁（Rust fmt+clippy+test、deploy_lint、接口覆盖、api-surface 一致性；前端门禁在 `gateway-web/package.json` 不存在时跳过）。`-Base <ref>` 换对比基线，`-SkipRust/-SkipWeb/-SkipExtra` 跳段，`-AllowNoTest` 放行纯文档改动，`-AllowGateFailure` 只降级门禁失败，`-SummaryPath` 输出汇总；退出码 0 通过 / 1 阻断。配套清单见 [docs/audit-2026-11/06-bug修复验证清单.md](../docs/audit-2026-11/06-bug修复验证清单.md) |
| `check_coverage.py` | 后端覆盖率"防回落地板"：解析 `lcov.info` 并按目录分桶（core 各模块 / api/web / total），低于阈值即退出码 1（CI 门禁）；`--print` 只打印实测值。分目录 thresholds 口径——下取整留约 3pp 余量，补测试只许上调不许下调。后端 lcov 无分支数据（`BRF` 恒 0），故只对 lines / functions 设阈值 |
| `clean-targets.ps1` | 清理 Rust 构建产物：仓库根 `target/`（`-KeepRelease` 保留 release 产物）+ Trae 智能体会话沙箱（`%APPDATA%\...\work-mode-projects\`）里散落的 `target` / `*_target` 目录；`-DryRun` 只统计不删。删除走 `\\?\` 长路径接口，规避 Windows MAX_PATH 260 字符限制 |

### 南向协议模拟器

用于本地联调网关南向采集，均无第三方依赖、`--help` 查看参数，SIGINT/SIGTERM 退出：

| 协议 | 脚本 | 默认监听 | 示例点位 |
|------|------|----------|----------|
| Modbus TCP | `scripts/smoke/modbus-slave.mjs`（模块导出） / 前端「协议工具箱 → 从站模拟器」 | `127.0.0.1:502`（由调用方指定） | 见 `startSlave` 参数；支持 FC01/02/03/04/05/06/10，`stats.writes` 记录写事件，`lieWrite` 可令写应答成功但不落盘（验证 `verify_readback` 不一致 → `uncertain`） |
| IEC104 | `scripts/sim/iec104-slave.mjs` | `127.0.0.1:2404` | IOA `100`=42.5、`101`=-7.25；支持总召唤/对时/控制命令 |
| S7comm | `scripts/sim/s7comm-slave.mjs` | `127.0.0.1:102` | `DB1.DBD0`=42.5、`DB1.DBW4`=123、`MW0`=456 |
| MC（三菱） | `scripts/sim/mc-slave.mjs` | `127.0.0.1:5000` | `D100`=1234、`D200`(f32)=1.5、`D0`=42、`M10`=1；支持 3E/4E |
| BACnet/IP | `scripts/sim/bacnet-device.mjs` | `127.0.0.1:47808`（UDP） | `analog-input:1`=12.5、`analog-value:100`=3.25、`analog-output:5`=0 |
| OPC UA | `gateway-core/examples/opcua_sim_server.rs` | `opc.tcp://127.0.0.1:4840/` | `ns=2;s=Value`=42.5（每秒递增）、`ReadOnly`=12.5、`Temperature`=22.5 |

OPC UA 运行：`cargo run -p gateway-core --example opcua_sim_server -- --port 4840`。

### 串口协议模拟器（Windows PowerShell 零依赖）

以下脚本仅依赖 Windows PowerShell 5+ 与 .NET 内置 `System.IO.Ports.SerialPort`，不依赖 Node/npm。串口协议需要虚拟串口对才能与网关联调：Windows 安装 `com0com` 创建一对互联端口（如 `COM10 ↔ COM11`），网关 `bus.port_name` 配一端、脚本 `-Port` 配另一端；Linux 可用 `socat` 创建 pty 对。网关与脚本的串口参数（波特率/校验/数据位/停止位）必须一致，脚本默认 `9600 8N1`，可用 `-BaudRate`/`-Parity`/`-DataBits`/`-StopBits` 调整。

| 协议 | 脚本 | 默认串口参数 | 示例点位与说明 |
|------|------|--------------|----------------|
| Modbus RTU | `scripts/sim/modbus-rtu-slave.ps1` | `9600 8N1`，从站地址 1 | 保持寄存器 `0=100,1=200`，输入寄存器 `0=4242,1=111`；支持 FC01/02/03/04/05/06/15/16；`-Fault none/silent/badcrc/silent-first/badcrc-first` + `-FaultCount` 故障注入（坏 CRC/丢帧/超时重试/熔断恢复） |
| DLT645 | `scripts/sim/dlt645-slave.ps1` | `9600 8N1`，表地址 `000000000001` | 版本 `2007`/`1997`；读数据默认明文值 `00 00 12 34`（配 `u32`/`ABCD` 读回 `0x1234=4660`）；支持 0x01/0x04/0x0C/0x13 |
| CJT188 | `scripts/sim/cjt188-slave.ps1` | `9600 8N1`，表地址 `00000001234567` | 方言 `vendor7`（网关 `variant` 留空/默认）或 `2004`（网关 `variant="2004"`）；默认值 `34 12 00 00`（BCD `1234.0`）；支持 0x01/0x04/0x15 |
| IEC101 | `scripts/sim/iec101-slave.ps1` | `9600 8N1`，链路/ASDU 地址 1，`AddrLen=2` | IOA `100`=42.5、`101`=-7.25；支持复位链路、总召唤、一级/二级数据轮询、控制命令确认 |

```powershell
powershell -ExecutionPolicy Bypass -File scripts/sim/modbus-rtu-slave.ps1 -Port COM11
powershell -ExecutionPolicy Bypass -File scripts/sim/dlt645-slave.ps1 -Port COM11
powershell -ExecutionPolicy Bypass -File scripts/sim/cjt188-slave.ps1 -Port COM11
powershell -ExecutionPolicy Bypass -File scripts/sim/iec101-slave.ps1 -Port COM11

# 无串口环境下先做帧级自测
powershell -ExecutionPolicy Bypass -File scripts/sim/modbus-rtu-slave.ps1 -SelfTest
powershell -ExecutionPolicy Bypass -File scripts/sim/dlt645-slave.ps1 -SelfTest
powershell -ExecutionPolicy Bypass -File scripts/sim/cjt188-slave.ps1 -SelfTest
powershell -ExecutionPolicy Bypass -File scripts/sim/iec101-slave.ps1 -SelfTest
```

`com0com` 安装：使用带签名的版本并以管理员权限运行安装程序，用自带 Setup 工具创建/改名端口对（如 `COM10 ↔ COM11`），安装后 `[System.IO.Ports.SerialPort]::GetPortNames()` 能看到两个端口即可。Windows 11 上 `3.0.0.0` 的驱动可能因签名报 Code 52，推荐使用 `2.2.2.0 x64 signed` 版本。DLT645/CJT188 现场表计常见 `2400/Even`，如网关配置为此参数，脚本也需同步加 `-BaudRate 2400 -Parity Even`。

Linux CI 无 PowerShell 串口环境时，`scripts/smoke/{modbus-rtu,dlt645,cjt188,iec101}-slave.mjs` 提供同帧协议的 Node 原生从站（挂在 `socat` PTY 上，`chain-smoke-protocols.mjs` 自动使用；`modbus-rtu-slave.mjs` 同样支持 `fault` 故障注入与 `setFault` 运行期切换）。

**何时用这里：** 需要同时操作多个子项目、或扫描整个仓库一致性时。

## 构建产物目录约定

- 仓库根 `.cargo/config.toml` 已固定 `[build] target-dir = "target"`，所有 cargo 调用（含子目录）统一落到 `<仓库根>/target`，可用 `cargo clean` 回收。
- **不要**随手设置 `CARGO_TARGET_DIR` 或 `cargo --target-dir` 指向 `gateway_target` / `gcore_target` / `gw_target` / `linux_target` 之类的自定义目录：这些目录不受 cargo 管理、不被 `.gitignore` 的 `target/` 规则覆盖，会堆积到几十 GB。
- 需要单独目录时（如覆盖率跑在不同 profile），用完请用 `scripts/clean-targets.ps1` 回收，或显式指到仓库根 `target/` 之下。
- Trae 智能体在会话沙箱里构建时，产物落在 `%APPDATA%` 下而非仓库内——每轮开发结束跑一次 `scripts/clean-targets.ps1 -SandboxOnly` 即可清干净。

## 2. 核心专属：`/gateway-core/scripts/`

服务于**仅 gateway-core（Rust 后端）**的脚本，与前端/桌面端无关。

| 脚本 | 作用 |
|------|------|
| `ci.sh` | CI 5 阶段门禁：`cargo fmt --check` → `cargo check --all-targets --all-features` → `cargo clippy -D warnings` → `cargo test --lib` → `cargo build`，任意失败即非 0 退出。ts-rs 导出与仓库一致性门禁由 CI 的 `check` job 单独执行，本地等价物见仓库级 `pre-push`。Windows 请在 Git Bash / WSL 下执行 |
| `perf_baseline.py` | 性能基线测试（采集延迟、吞吐量等指标） |

**何时用这里：** 只涉及 Rust 后端的 CI、性能、构建相关操作。

## 选择指南

```
脚本会同时碰多个子项目（gateway-core / gateway-api / gatewayd / desktop）吗？
  ├─ 是 → 放 /scripts/
  └─ 否 → 只碰 gateway-core 吗？
              ├─ 是 → 放 /gateway-core/scripts/
              └─ 否 → 放到对应子项目自己的 scripts/（如未来新增）
```

## 跨平台约定

- `.ps1` 用于 Windows PowerShell 5+，`.sh` 用于 Linux/macOS/bash
- 同一脚本若同时提供 `.ps1` 与 `.sh`（`check_repo_health`、`f2_supply_chain_check`、`soak`），两侧逻辑保持等价；仅提供 `.ps1` 的（`dev-all`、`release_gate`）为 Windows 本地工具
- CI 统一调用 `gateway-core/scripts/ci.sh`（GitHub Actions 的 Linux runner），本地按需调用
