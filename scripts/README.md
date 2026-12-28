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
| `mock-north-consumer.mjs` | 模拟北向消费者（独立调试脚本，Node 内置模块无依赖）：内置极简 MQTT Broker（默认 `127.0.0.1:1883`，兼容 3.1.1/5.0）与 Webhook 接收端（默认 `127.0.0.1:18091/hook`），终端实时打印北向上送报文并写入 `logs/mock-north-consumer/{mqtt,webhook}.ndjson`；`GET /health` 查看统计、`GET /messages` 查看最近报文；`--help` 查看参数 |
| `release_gate.ps1` | 发版前 Windows 一键门禁：按 CI 同口径串起仓库健康度 / api-surface / Rust fmt+check+clippy+test / gatewayd 构建 / 真实进程冒烟，输出每步日志与 `summary.md`；前端与 Playwright E2E 步骤在 `gateway-web/package.json` 不存在时自动 SKIP；默认 fail-fast，`-KeepGoing` 全跑汇总，`-Only` 重跑单项，退出码 0 通过 / 1 失败 |
| `gen_api_surface.py` | 从 `gateway-api/src/web/**/routes.rs` 解析路由，生成 `docs/api-surface.md`（端点/方法/鉴权/handler）；`--check` 只校验不一致并以退出码 1 失败（CI 门禁，防路由与文档漂移） |
| `verify_bugfix.ps1` | bug 修复验证（Windows PowerShell 5+）：① 改动范围体检（吞错模式 / 门禁口径变更 / 契约面变更）② 证据链检查（有无回归网、断言是否被改软）③ 全量门禁（Rust fmt+clippy+test、deploy_lint、接口覆盖、api-surface 一致性；前端门禁在 `gateway-web/package.json` 不存在时跳过）。`-Base <ref>` 换对比基线，`-SkipRust/-SkipWeb/-SkipExtra` 跳段，`-AllowNoTest` 放行纯文档改动，`-AllowGateFailure` 只降级门禁失败，`-SummaryPath` 输出汇总；退出码 0 通过 / 1 阻断。配套清单见 [docs/audit-2026-11/06-bug修复验证清单.md](../docs/audit-2026-11/06-bug修复验证清单.md) |
| `check_coverage.py` | 后端覆盖率"防回落地板"：解析 `lcov.info` 并按目录分桶（core 各模块 / api/web / total），低于阈值即退出码 1（CI 门禁）；`--print` 只打印实测值。分目录 thresholds 口径——下取整留约 3pp 余量，补测试只许上调不许下调。后端 lcov 无分支数据（`BRF` 恒 0），故只对 lines / functions 设阈值 |
| `clean-targets.ps1` | 清理 Rust 构建产物：仓库根 `target/`（`-KeepRelease` 保留 release 产物）+ Trae 智能体会话沙箱（`%APPDATA%\...\work-mode-projects\`）里散落的 `target` / `*_target` 目录；`-DryRun` 只统计不删。删除走 `\\?\` 长路径接口，规避 Windows MAX_PATH 260 字符限制 |

### 南向协议模拟器

用于本地联调网关南向采集，均无第三方依赖、`--help` 查看参数，SIGINT/SIGTERM 退出：

| 协议 | 脚本 | 默认监听 | 示例点位 |
|------|------|----------|----------|
| Modbus TCP | `scripts/smoke/modbus-slave.mjs`（模块导出） / 前端「协议工具箱 → 从站模拟器」 | `127.0.0.1:502`（由调用方指定） | 见 `startSlave` 参数 |
| IEC104 | `scripts/sim/iec104-slave.mjs` | `127.0.0.1:2404` | IOA `100`=42.5、`101`=-7.25；支持总召唤/对时/控制命令 |
| S7comm | `scripts/sim/s7comm-slave.mjs` | `127.0.0.1:102` | `DB1.DBD0`=42.5、`DB1.DBW4`=123、`MW0`=456 |
| MC（三菱） | `scripts/sim/mc-slave.mjs` | `127.0.0.1:5000` | `D100`=1234、`D200`(f32)=1.5、`D0`=42、`M10`=1；支持 3E/4E |
| BACnet/IP | `scripts/sim/bacnet-device.mjs` | `127.0.0.1:47808`（UDP） | `analog-input:1`=12.5、`analog-value:100`=3.25、`analog-output:5`=0 |
| OPC UA | `gateway-core/examples/opcua_sim_server.rs` | `opc.tcp://127.0.0.1:4840/` | `ns=2;s=Value`=42.5（每秒递增）、`ReadOnly`=12.5、`Temperature`=22.5 |

OPC UA 运行：`cargo run -p gateway-core --example opcua_sim_server -- --port 4840`。

Modbus RTU、DLT645、CJT188、IEC101 为串口协议，需要虚拟串口对（如 com0com / socat pty）才能与网关联调，暂未提供独立模拟器。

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
