# Gateway Platform

工业协议网关统一仓库 — 原生 HTML/CSS/JS 调试工作台 + Rust 核心引擎，同仓库 / 分目录协作。

```
gateway-platform/
├── gateway-web/       原生 HTML/CSS/JS 调试工作台（零构建；由 gatewayd 静态托管）
├── gateway-core/      Rust 工业网关核心引擎（lib：配置/采集/北向/队列）
├── gateway-api/       Web 调试面（axum + tower，HTTP/WS handler，拆自 gateway-core）
├── gatewayd/          网关守护进程（bin：启动编排 + main 入口）
├── gateway-desktop/   Tauri 桌面端（封装 gateway-web 为桌面应用）
├── docs/              架构文档与索引
├── scripts/           平台级脚本（dev-all / repo health）
├── .github/           CI 工作流
└── Cargo.toml         Cargo workspace 根
```

## 快速开始

### 1. 启动后端（Rust daemon）

```bash
cd gateway-core
cargo run --release -p gatewayd   # 默认监听 127.0.0.1:8080
```

> 二进制由 `gatewayd` crate 提供；在 `gateway-core/` 目录运行可让默认 `./config.json`
> 解析到 `gateway-core/config.json`（历史 dev 约定）。也可在仓库根直接 `cargo run -p gatewayd`。

`web.api_token` 留空时启动自动生成并打印到 journalctl（无需手工配置）。
`web.listen_addr` 默认 `127.0.0.1:8080`（仅本机可访问）；改成 `0.0.0.0:8080` 开放 LAN 时
**必须同时设置 `web.password_hash`**，否则触发 fail-closed，网关直接拒绝启动。

### 2. 打开前端（由 gatewayd 同源托管）

前端为纯静态文件（`gateway-web/`，零构建），无需 npm / Vite：

- gatewayd 静态目录解析顺序：`GATEWAY_WEB_DIR` 环境变量 → `./ui-dist` → `./gateway-web` → `../gateway-web`；
  找不到入口（`index.html` 或 `workbench-ui.html`）时回退到内置兜底页 `builtin_ui.html`。
- 启动 gatewayd 后打开 `http://<web.listen_addr>/`（默认 `http://127.0.0.1:8080/`，以 config.json 为准）。
- 默认 `?api=mock` 模式为本地演示（不发起网络请求，可双击 `gateway-web/workbench-ui.html` 离线打开）；
  URL 加 `?api=live`（或 `localStorage.gwApiMode='live'`）进入真实后端模式，用 config.json 的 `web.username/password`
  登录（默认 admin/admin），登录 token 存于 `localStorage.gateway_api_token`，请求带 `Authorization: Bearer <token>`。
- live 模式已接通：登录 / whoami / 登出（前端清 token）、统一信封解包与错误码中文化、WebSocket 子协议鉴权；
  配置/设备/点位/模板 CRUD、写点位、总线暂停/恢复、历史查询、实时日志、系统只读信息与未接通页面收敛（详见
  [`docs/frontend-integration.md`](docs/frontend-integration.md) 与 [`docs/architecture/frontend.md`](docs/architecture/frontend.md)）。

## 测试

```bash
# 前端契约静态检查（Node 18+）
node gateway-web/scripts/contract-check.mjs

# 前后端合并回归（Node 22，无额外依赖；自动用临时目录/配置拉起隔离 gatewayd）
node gateway-web/scripts/regression.mjs

# 后端（workspace 根）
cargo test --lib
cargo test -p gateway-api --lib
```

前端为原生 HTML/CSS/JS 零构建、无 npm 依赖；旧的 Vue/Vitest/Playwright 命令已不适用。回归脚本覆盖静态托管与缓存头、401/登录/whoami、配置与模板读取、设备/点位/模板 CRUD、配置校验、写点位回执、历史查询、总线暂停/恢复、系统/诊断只读接口、日志 tail 与实时/日志 WS 握手，细节见 [`docs/frontend-integration.md`](docs/frontend-integration.md) §9。

## 仓库约定

| 子项目 | 语言 | 构建 | 产物 |
|---|---|---|---|
| gateway-web | 原生 HTML / CSS / JS（零构建） | 无需构建 | `gateway-web/`（由 gatewayd 静态托管） |
| gateway-core | Rust 2021 | `cargo build --release -p gateway-core` | `target/release/libgateway_core.rlib`（引擎库） |
| gateway-api | Rust 2021 | `cargo build --release -p gateway-api` | `target/release/libgateway_api.rlib`（Web 面库） |
| gatewayd | Rust 2021 | `cargo build --release -p gatewayd` | `target/release/gatewayd`（可执行） |
| gateway-desktop | Rust (Tauri) | ~~`cd gateway-desktop/src-tauri && cargo build`~~ | **已冻结**，不再构建/发布（现场调试用 Web 控制台） |

三个子项目独立编译。gateway-web 与后端通过 REST + WebSocket 通信（`gateway-api` 提供 HTTP/WS 面，
`gatewayd` 组装并启动引擎与 Web 服务）；gateway-desktop 封装 gateway-web 为桌面应用。

## 配置 & 数据

- 主配置：`gateway-core/config.json`（设备 / 点位 / 总线 / 转发 / 鉴权）
- 历史缓冲 + MQTT 离线队列：`gateway-core/data_queue.db` (sqlite, WAL)
- 配置历史快照：`gateway-core/config_versions.db` (sqlite)

## API 鉴权

前端 `GwApi` 自动附加 `Authorization: Bearer <token>`，token 存于 `localStorage.gateway_api_token`；WebSocket 使用 `Sec-WebSocket-Protocol: bearer.<token>` 子协议鉴权。

## 文档

- [`docs/INDEX.md`](docs/INDEX.md) — 文档索引（所有文档入口）
- [`docs/architecture.md`](docs/architecture.md) — 架构图 + 数据流
- [`gateway-core/README.md`](gateway-core/README.md) — Rust 引擎细节
- [`gateway-core/scripts/README.md`](gateway-core/scripts/README.md) — CI / 性能脚本说明
- [`docs/frontend-integration.md`](docs/frontend-integration.md) — 前后端合并集成说明（字段映射 / 能力矩阵 / 部署 / mock 回退）
- [`docs/architecture/frontend.md`](docs/architecture/frontend.md) — 当前前端架构与回归口径（旧 Vue 版留档见 `docs/legacy-frontend/`）
- [`gateway-web/README.md`](gateway-web/README.md) — 工作台交接说明与页面规格
- [`gateway-desktop/README.md`](gateway-desktop/README.md) — Tauri 桌面端说明

## 开源许可

本仓库源码采用 **Apache-2.0**（见 [`LICENSE`](LICENSE) 与 [`NOTICE`](NOTICE)）。
允许自由使用、修改、再分发（含闭源集成与商业使用），但需保留版权与变更声明。

### 源码许可与「产品授权」是两件事

Apache-2.0 管的是**代码怎么用**；授权文件（license）管的是**官方发行版能跑多大负载**。
两者互不冲突：

| | 覆盖范围 | 约束 |
|---|---|---|
| **Apache-2.0** | 全部源码 | 代码怎么用都行：改、商用、闭源集成均可 |
| **产品授权（license）** | 官方发行版二进制 | 当前实际生效 **1 项**：采集点数（硬）；历史保留天数与协议/通道数**不属授权** |

授权当前实际生效的只有采集点数，其余项目不受授权约束：

| 配额项 | 生效方式 |
|---|---|
| **采集点数** | 超限**拒绝**配置下发，错误码按授权状态区分（配额不足 4021 / 未导入 7001 / 已失效 7003） |
| 历史保留天数 | **与 license 无关**：运行时固定按 30 天 FIFO 截断（属运维策略，不阻断写入） |
| 并发协议数 / 北向上行通道数 | 自 v2.1 起**只记告警、不阻断**（交付现场按它们拦保存会反复咬人），配额里的数值仅作提示 |

- 自编译本仓库源码的用户**不需要**任何授权文件即可运行，此时按兜底配额工作（100 点）。
  协议数、通道数与历史保留天数不做技术拦截——Apache-2.0 允许修改与再分发，配额本质上靠
  商业约定而非技术手段约束；
- 官方发行版通过签名授权文件提升配额，签发工具见
  [`tools/license-issuer/README.md`](tools/license-issuer/README.md)（社区可自签发自用）；
- 调试、分析、批量类工具能力**全部免费**，不受授权状态影响。

配额模型详见 [`docs/design/license-v2-quota.md`](docs/design/license-v2-quota.md)（v2.0 设计原文；
v2.1 的降级口径以上表为准）。

### 贡献

欢迎参与。**开始动手前请先读 [`CONTRIBUTING.md`](CONTRIBUTING.md)** —— 里面写了这个项目最看重什么、
提交前必须跑的门禁、协议族/端点/前端各自的改动清单，以及 issue 该怎么写才能被复现。

```bash
cargo deny check     # 许可证合规 + 依赖来源校验（allowlist 见 deny.toml）
cargo audit          # RustSec 漏洞扫描
```

提交 PR 即表示同意你的贡献按 Apache-2.0 授权。

## 安全

漏洞请按 [`SECURITY.md`](SECURITY.md) 报告（GitHub 私密漏洞上报为首选渠道）。

