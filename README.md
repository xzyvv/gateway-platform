# Gateway Platform

工业通信网关平台 — Rust 核心引擎 + 原生 HTML/CSS/JS 零构建调试工作台。  
支持 9 种南向工业协议采集，经边缘处理、质量规则、虚拟点位与 SQLite 断网队列后，通过 MQTT / Webhook 统一上报。

## 核心能力

- **南向采集（9 种协议）**：Modbus（RTU / TCP / ASCII）、DL/T 645、CJ/T 188、OPC UA Client、IEC 60870-5-104、IEC 60870-5-101、三菱 MC（QnA 3E）、BACnet/IP、S7comm；支持 Cargo feature / 行业 SKU 编译期裁剪
- **北向上报**：MQTT（QoS1 + SQLite outbox 断网续传，支持 `stream` / `snapshot` 模式）、Webhook（HTTP JSON 回调）
- **数据链路**：周期/批量采集、边缘处理、质量规则、虚拟点位、阈值报警、历史查询与降采样
- **调试工作台**：配置/设备/点位/模板管理、报文解析/组帧/发帧/抓包/寄存器扫描/从站模拟、实时数据与日志、系统状态与诊断
- **可靠性与安全**：SQLite WAL 持久化队列、配置版本与回滚、看门狗与自愈、Bearer Token / 登录鉴权、HTTPS、Prometheus 指标

> 能力边界：北向仅提供 MQTT / Webhook 主动上报；嵌入式北向 Server（OPC UA Server / Modbus Server）已下线，OPC UA 仅保留南向 Client 采集。

```text
gateway-platform/
├── gateway-web/       原生 HTML/CSS/JS 调试工作台（零构建；由 gatewayd 同源静态托管）
├── gateway-core/      Rust 网关核心引擎（lib：配置 / 南向采集 / 边缘处理 / 队列 / 北向）
├── gateway-api/       Web 调试与管理面（axum + tower，HTTP / WebSocket handler）
├── gatewayd/          网关守护进程（bin：启动编排 + main 入口）
├── gateway-desktop/   旧 Tauri 桌面端（已冻结，不参与默认构建与交付）
├── deploy/            交付脚本（打包 / 安装 / 部署验证 / 交付检查单）
├── templates/         内置设备模板
├── docs/              架构、API、运维文档（入口 docs/INDEX.md）
├── scripts/           开发与质量脚本（dev-all / e2e_smoke / release_gate 等）
├── fuzz/              协议解码器模糊测试（独立 Cargo workspace）
├── .github/           GitHub Actions 工作流
└── Cargo.toml         Cargo workspace 根
```

## 快速开始

### 1. 启动后端 gatewayd

```bash
# 在仓库根目录执行
cargo run --release -p gatewayd
```

- 默认读取当前目录的 `config.json`（可用 `GATEWAY_CONFIG_PATH` 覆盖；仓库根与 `gateway-core/` 各带一份开发配置）。
- 监听地址由 `config.json` 的 `web.listen_addr` 决定，内置默认 `127.0.0.1:8080`（仅本机可访问）。
- 改为 `0.0.0.0:8080` 开放 LAN 前，**必须同时设置 `web.password_hash`**，否则触发 fail-closed，网关拒绝启动。
- `web.api_token` 留空时启动会自动生成（不打印明文）；浏览器通过 `POST /api/auth/login` 登录后获得 HttpOnly 会话 Cookie，
  脚本/集成客户端直接使用 `Authorization: Bearer <web.api_token>`（登录响应永不返回主 token）。
  `web.password_hash` 为空且 `allow_default_token=true` 时，默认调试账号为 `admin` / `admin`。
- 多用户与角色：`web.users[]` 中启用且配置了 `password_hash` 的账号均可登录（角色 `admin` / `operator` / `viewer`，
  由服务端按角色授权：viewer 只读、operator 不可访问审计/访问控制/系统配置/改密）；会话 TTL 由
  `web.session_idle_secs`（默认 1800）/ `web.session_abs_secs`（默认 43200）配置，`web.cookie_secure` 可强制
  Cookie `Secure`，`web.session_persist=true` 时可将会话（仅 SHA-256 键）持久化到 `sessions.json`
  （Unix 下 0600 权限；服务每 5 分钟清理过期会话/一次性 WS ticket 并裁剪该文件）。

### 2. 打开前端工作台

前端为纯静态文件（`gateway-web/`，零构建），无需 npm / Vite，由 gatewayd 同源托管：

- 静态目录解析顺序：`GATEWAY_WEB_DIR` 环境变量 → `./ui-dist` → `./gateway-web` → `../gateway-web`；
  找不到入口（`index.html` 或 `workbench-ui.html`）时回退到内置兜底页 `builtin_ui.html`。
- 启动 gatewayd 后打开 `http://<web.listen_addr>/`（默认 `http://127.0.0.1:8080/`，以 `config.json` 为准）。
- 默认 `?api=mock` 为本地演示模式（不发起网络请求，可直接打开 `gateway-web/workbench-ui.html` 离线浏览）。
- URL 加 `?api=live`（或设置 `localStorage.gwApiMode='live'`）进入真实后端模式并登录；登录后使用
  HttpOnly 会话 Cookie（`gw_session`，JS 不可读）与内存 CSRF Token（写请求 `X-CSRF-Token`），
  `localStorage` 不再保存 token（启动时自动清理遗留的 `gateway_api_token`）；遥测/脚本仍可用 Bearer 主 token。
- live 模式支持登录 / whoami / 登出（服务端吊销会话）、配置/设备/点位/模板管理、写点位、总线暂停/恢复、历史查询、实时日志与
  WebSocket 同源 Cookie + Origin 鉴权；网关统一注入 CSP / nosniff / X-Frame-Options 等安全响应头。详细字段映射与能力矩阵见
  [`docs/frontend-integration.md`](docs/frontend-integration.md) 与 [`docs/architecture/frontend.md`](docs/architecture/frontend.md)。

## 测试

```bash
# 前端契约静态检查（Node 18+）
node gateway-web/scripts/contract-check.mjs

# 前后端合并回归（Node 22，无额外依赖；自动用临时目录/配置拉起隔离 gatewayd）
node gateway-web/scripts/regression.mjs

# 后端测试（workspace 根）
cargo test --workspace
```

前端为原生 HTML/CSS/JS 零构建、无 npm 依赖；旧的 Vue / Vitest / Playwright 命令已不适用。
回归脚本覆盖静态托管与缓存头、401 / 登录 / whoami、配置与模板读取、设备 / 点位 / 模板 CRUD、配置校验、
写点位回执、历史查询、总线暂停/恢复、系统 / 诊断只读接口、日志 tail 与实时 / 日志 WebSocket 握手，细节见
[`docs/frontend-integration.md`](docs/frontend-integration.md)。

## 仓库约定

| 子项目 | 语言 | 构建 | 产物 |
|---|---|---|---|
| gateway-web | 原生 HTML / CSS / JS（零构建） | 无需构建 | `gateway-web/`（由 gatewayd 静态托管） |
| gateway-core | Rust 2021 | `cargo build --release -p gateway-core` | `target/release/libgateway_core.rlib`（引擎库） |
| gateway-api | Rust 2021 | `cargo build --release -p gateway-api` | `target/release/libgateway_api.rlib`（Web 面库） |
| gatewayd | Rust 2021 | `cargo build --release -p gatewayd` | `target/release/gatewayd`（可执行） |
| gateway-desktop | Rust (Tauri) | — | **已冻结**，不再构建 / 发布（现场调试统一使用 Web 控制台） |

后端三个 crate 由 Cargo workspace 统一管理：`gateway-core` 提供核心引擎，`gateway-api` 提供 HTTP/WebSocket 调试与
管理面，`gatewayd` 负责组装并启动引擎与 Web 服务；`gateway-web` 通过 REST + WebSocket 与后端通信。

## 配置 & 数据

- 主配置：开发环境读取当前目录 `config.json`（仓库根 / `gateway-core/` 均带示例），生产默认 `/etc/gateway/config.json`，
  可用 `GATEWAY_CONFIG_PATH` 覆盖；完整示例见 `examples/full-config.json`。
- 数据队列 / MQTT 离线队列 / 配置快照：本地默认在当前工作目录生成 `data_queue.db`、`mqtt_outbox.db`、
  `config_versions.db`（SQLite WAL）；生产部署默认位于 `/var/lib/gateway/`，可通过 `GATEWAY_*` 环境变量覆盖。
- 证书与日志：本地默认 `certs/`、`logs/` 等目录；生产默认位于 `/var/lib/gateway/certs/`、`/var/log/gateway/`。
- 协议裁剪与 feature 门控见 [`PROTOCOL_FEATURE_GATES.md`](PROTOCOL_FEATURE_GATES.md)。

## API 鉴权

前端 `GwApi` 自动附加 `Authorization: Bearer <token>`，token 存于 `localStorage.gateway_api_token`；
WebSocket 使用 `Sec-WebSocket-Protocol: bearer.<token>` 子协议鉴权。

## 文档

- [`docs/INDEX.md`](docs/INDEX.md) — 文档索引（所有文档入口）
- [`docs/architecture.md`](docs/architecture.md) — 架构图 + 数据流
- [`docs/architecture/protocols.md`](docs/architecture/protocols.md) — 南向协议与北向通道说明
- [`gateway-core/README.md`](gateway-core/README.md) — Rust 引擎细节
- [`docs/frontend-integration.md`](docs/frontend-integration.md) — 前后端集成说明（字段映射 / 能力矩阵 / 部署 / mock 回退）
- [`docs/architecture/frontend.md`](docs/architecture/frontend.md) — 前端架构与回归口径
- [`gateway-web/README.md`](gateway-web/README.md) — 前端工作台运行模式、目录结构与校验命令
- [`PROTOCOL_FEATURE_GATES.md`](PROTOCOL_FEATURE_GATES.md) — 协议 / SKU feature 门控与发布裁剪说明
- [`gateway-desktop/README.md`](gateway-desktop/README.md) — 旧 Tauri 桌面端说明（已冻结）

## 开源许可

本仓库源码采用 **Apache-2.0**（见 [`LICENSE`](LICENSE) 与 [`NOTICE`](NOTICE)），
允许自由使用、修改、再分发（含闭源集成与商业使用），但需保留版权与变更声明。
不再包含任何产品授权（License）校验或配额限制；配置规模只受网关自身容量（点位、存储、性能）约束。

### 贡献

欢迎参与。**开始动手前请先读 [`CONTRIBUTING.md`](CONTRIBUTING.md)** —— 里面写了这个项目最看重什么、
提交前必须跑的门禁、协议族 / 端点 / 前端各自的改动清单，以及 issue 该怎么写才能被复现。

```bash
cargo deny check     # 许可证合规 + 依赖来源校验（allowlist 见 deny.toml）
cargo audit          # RustSec 漏洞扫描
```

提交 PR 即表示同意你的贡献按 Apache-2.0 授权。

## 安全

漏洞请按 [`SECURITY.md`](SECURITY.md) 报告（GitHub 私密漏洞上报为首选渠道）。
