# 贡献指南

感谢你愿意为这个工业网关项目出力。

这个仓库是**边缘数据采集网关**：向下对接现场仪表 / PLC / 空调等设备，默认发行集支持 9 个工业协议族
（Modbus RTU / TCP / ASCII、DL/T 645、CJ/T 188、IEC 60870-5-104、IEC 60870-5-101、OPC UA Client、
BACnet/IP、S7comm、三菱 MC），支持通过 Cargo feature / 行业 SKU 在编译期裁剪；
北向通过 MQTT / Webhook 主动上报（嵌入式 OPC UA Server / Modbus Server 已下线）。
前端为原生 HTML / CSS / JS 零构建调试工作台（`gateway-web/`），由 `gatewayd` 同源静态托管。

所以贡献的第一原则是：**改动不能只在"功能跑通"这一层成立，必须在"现场能诊断"这一层也成立。**

---

## 目录

- [这个仓库最看重什么](#这个仓库最看重什么)
- [快速上手](#快速上手)
- [提交前必须跑的门禁](#提交前必须跑的门禁)
- [代码风格](#代码风格)
- [改动协议族](#改动协议族)
- [改动 API](#改动-api)
- [改动前端](#改动前端)
- [提交信息与 PR](#提交信息与-pr)
- [Issue 怎么写](#issue-怎么写)
- [安全漏洞](#安全漏洞)
- [许可](#许可)

---

## 这个仓库最看重什么

按优先级排：

1. **稳定性第一**。现场网关挂掉一条产线，代价远高于少一个功能。
   任何影响长时间运行（内存增长、句柄泄漏、线程饿死、重连风暴、状态机卡死）的改动都要在 PR 里说明影响面。
2. **失败必须如实报告**。不能把"连不上"包装成"成功"，不能把"没数据"写成"值为 0"。
   宁可让现场看到一个明确的错误，也不要给一个看起来正常的假象。
3. **能力缺失要说"不适用"**。协议本身没有这个概念时（比如 IEC104 没有寄存器扫描语义），
   界面应显式标注"不适用（不是尚未实现）"，而不是留一个 `✗` 让运维以为缺功能。
4. **不加没有工具化的协议**。只加采集、不加调试工具，等于把问题推给现场。

---

## 快速上手

### 环境要求

| 组件 | 版本 | 说明 |
|---|---|---|
| Rust | stable（建议 1.85+） | edition 2021 |
| Node.js | 18+（CI 用 Node 22） | 仅前端契约检查与合并回归脚本，零 npm 依赖 |
| Python | 3.9+ | 仅用于 `scripts/gen_api_surface.py` |
| MSVC Build Tools | — | Windows 上编译 SQLite / sqlcipher 需要 |

> Linux 上 `encryption` feature 依赖 OpenSSL；Windows 上 `--all-features` 会带上 bundled-sqlcipher，
> 需要本机 OpenSSL 构建环境。CI 把这条路径单独放在 `encryption-check` job。

### 构建与测试

```bash
# 后端（workspace 根）
cargo build
cargo test --workspace

# 后端五阶段门禁：fmt → check → clippy → test --lib → build
bash gateway-core/scripts/ci.sh

# 前端（原生 HTML/CSS/JS 零构建，无 npm 依赖、无需构建）
node gateway-web/scripts/contract-check.mjs   # 契约文件与 $ref 校验
node gateway-web/scripts/regression.mjs       # 启动临时 gatewayd 跑前后端合并回归
node --check gateway-web/js/<file>.js         # 单文件语法检查
```

前端启动方式：运行 `gatewayd` 后访问 `http://<web.listen_addr>/`（默认 `?api=mock` 为离线演示模式；
URL 加 `?api=live` 或设置 `localStorage.gwApiMode='live'` 进入真实后端模式并登录）。
详细字段映射与能力矩阵见 [docs/frontend-integration.md](docs/frontend-integration.md) 与
[docs/architecture/frontend.md](docs/architecture/frontend.md)。

### 本地一致性检查（推荐）

提交前建议额外跑一遍仓库一致性检查；完整的特性矩阵与部署冒烟由 GitHub Actions 执行：

```powershell
pwsh scripts/check_repo_health.ps1          # 仓库健康度扫描
pwsh scripts/deploy_lint.ps1                # 部署脚本与 systemd / 代码默认值一致性
python scripts/gen_api_surface.py --check   # API 面快照是否与路由源码一致
```

Linux / Git Bash 下仓库健康度检查也可用 `bash scripts/check_repo_health.sh`。

---

## 提交前必须跑的门禁

`gateway-core/scripts/ci.sh` 是 Rust 五阶段（fmt → check → clippy → test --lib → build）的**唯一实现**，
GitHub Actions 的 `check` job 直接调用它（不在 `ci.yml` 里内联同一串命令），避免两份门禁漂移。

| 门禁 | 命令 | 覆盖什么 |
|---|---|---|
| fmt | `cargo fmt --all -- --check` | 格式 |
| check | `cargo check --all-targets --all-features --locked` | 全 target / 全 feature 编译 |
| clippy | `cargo clippy --all-targets --all-features --locked -- -D warnings` | 警告即失败 |
| 单测 | `cargo test --lib --locked --quiet` | 工作区单元测试（ci.sh 口径） |
| 完整测试 | `cargo test --workspace` | 单元 + 集成 + 契约 + 故障注入（chaos / soak / power_loss / north_* 等） |
| 死代码 | `cargo check --all-targets --all-features`（CI 加 `-D dead_code`） | 死代码严格门禁 |
| 前端契约 | `node gateway-web/scripts/contract-check.mjs` | 契约 JSON Schema 与 `$ref` 引用校验 |
| 前后端回归 | `node gateway-web/scripts/regression.mjs` | 静态托管、鉴权、配置 / 设备 / 点位 / 模板 CRUD、写点位、历史查询、总线暂停恢复、诊断 / 日志、WebSocket 鉴权握手 |
| 前端语法 | `node --check gateway-web/js/<file>.js` | 单文件语法检查（零构建，无 lint / 类型检查 / 打包步骤） |
| API 面 | `python scripts/gen_api_surface.py --check` | 新增 / 删除端点需同步 `docs/api-surface.md`；同一 URL 前缀只能有一个 `routes.rs` 注册点（前缀归属校验） |
| 仓库健康度 | `pwsh scripts/check_repo_health.ps1` | 仓库卫生（裸 CR、toolchain、产物泄漏等） |
| 部署一致性 | `pwsh scripts/deploy_lint.ps1` | 部署脚本 / systemd 配置与代码默认值一致性（DeviceAllow、配置路径、协议白名单、API 端点等） |

CI 还包含以下专项 job（本地按需运行）：

- **协议 feature 矩阵**：每个协议 feature 单独 `cargo check --all-targets`，确保加一个 feature 不会破坏其它协议。
- **SKU feature 矩阵**：5 个行业 SKU（standard / building / power / plc / minimal）单独编译，确保裁剪构建可用。
- **heavy suite**：all-features、chaos、覆盖率、ARM 交叉、静态 musl、bench、soak、SKU 体积等。
- **cross-platform / encryption / linux-runtime**：跨平台编译、加密存储（SQLCipher）与 Linux 专属代码路径测试。
- **deploy-lint / deploy-smoke**：部署脚本静态检查，以及 Linux 安装 + 校验 + 交付检查单冒烟。
- **security**：`cargo audit` 与 `cargo deny check`（依赖安全与许可证合规）。

> 原 Vue / Vite 前端的 npm、ESLint、vue-tsc、vitest、Playwright 与 ts-rs 绑定检查已随旧前端下线，
> 不再作为现行门禁。

---

## 代码风格

### Rust

- `cargo fmt` 的输出就是标准，不做手工调整。
- clippy 警告一律当错误（`-D warnings`）。
- 注释写**为什么**，不写**是什么**。尤其这几类必须写清楚理由：
  - 协议帧解析里的偏移量与字节序假设
  - 超时、重试、退避的取值依据
  - 为什么某个能力位是 `false`（尤其"不适用"和"没实现"的区别）
- 涉及现场状态的错误信息，用运维能看懂的话（"TCP 已连接但从站无应答"），
  不要用内部术语（"recv timeout"）。

### 前端（原生 HTML / CSS / JS 零构建）

- 前端为原生 HTML + CSS + 传统 `<script>`（非 ES Module），**零构建、零 npm 依赖**；
  由 `gateway-web/workbench-ui.html` 按顺序加载脚本，也可直接双击离线打开（mock 模式）。
- 目录约定见 [gateway-web/README.md](gateway-web/README.md)：`css/` 为样式表；`js/` 为按序加载的脚本
  （`core.js` 路由与公共工具、`api-client.js` 的 `GwApi / GwRepo / GwRealtime`、`live-bridge.js` live 适配桥、
  各功能页脚本）；`contracts/` 为 v1.0 目标设计契约（冻结参考）。
- 新增或调整脚本时同步 `workbench-ui.html` 中的 `<script>` 顺序；脚本文件名采用无数字前缀的语义化命名。
- 网络访问统一走 `GwApi`（`gateway-web/js/api-client.js`），不要在页面脚本里直接 `fetch`；
  live 模式以后端为唯一事实源，字段映射集中在 `live-bridge.js`。
- 后端暂未提供写接口的项，页面只读展示、禁用或隐藏并说明原因，**不做假保存**。
- 尽量复用现有工作台组件与 CSS 变量，不引入构建工具或 npm 依赖。

### 通用

- 中文注释、中文文档、中文提交信息（与仓库现状一致）。
- 缩进、换行、文件末尾换行由编辑器 / 格式化工具保证，不要手工调。

---

## 改动协议族

新增或修改一个协议族，请严格按 [docs/adding-a-protocol.md](docs/adding-a-protocol.md) 的清单走，
并同步 [PROTOCOL_FEATURE_GATES.md](PROTOCOL_FEATURE_GATES.md) 的 feature / SKU 门控说明。
文档里的 `- [ ]` 自检项**不是待办清单，是每次新增协议时都要逐条勾的检查项**。

最关键的三条：

1. **Collector 实现** —— 帧解析、CRC、超时重试、退避。
2. **能力位声明** —— 在 `gateway-core/src/south/protocol/registry/capabilities.rs` 里如实声明能力。
   **声明 `true` 必须真的有实现**，否则 `registry/tests.rs` 的钉子会挂。
3. **调试工具** —— 协议没有寄存器扫描语义时（如 IEC104、DLT645），
   在前端显式标注"不适用（不是尚未实现）"，不要留 `✗`。

新增协议族后至少要补：

- 单元测试（正常帧 + 异常帧 + 超时）
- 「不可达端点如实报错」用例 —— 这是 `C1.5` 定下的验收口径
- 能力位钉子（`registry/tests.rs`）
- 协议 feature 门控与 SKU 归属（`gateway-core/Cargo.toml`、`PROTOCOL_FEATURE_GATES.md`）

---

## 改动 API

后端 API 变更必须同步 [docs/api-surface.md](docs/api-surface.md)（由脚本生成，CI 校验）：

```bash
python scripts/gen_api_surface.py            # 重新生成
python scripts/gen_api_surface.py --check    # CI 用的校验模式
```

前端已改为原生 JS，不再需要 npm 类型同步检查；Rust 结构体上的 `ts-rs` 导出仅作构建产物保留
（产物在 `target/ts-types/`，不入库，也不作为现行门禁）。

API 设计上的几条硬规矩：

- **参数校验失败返回 4xx + 明确错误信息，不要返回 500**。
- **协议不支持时返回明确的不支持错误**（如 `UnsupportedProtocol`），不要伪装成"没数据"。
- 鉴权接口不要在错误信息里回显 api_token / 密码。

---

## 改动前端

> 现行前端为原生 HTML / CSS / JS 零构建工作台；旧 Vue 3 + Vite 前端已从仓库删除
> （历史版本见 git tag `frontend-legacy-final`）。

- 页面与入口：`gateway-web/workbench-ui.html` 包含 10 个功能页（概览、南向配置、点位模板、北向配置、
  报警配置、历史数据、质量规则、访问控制、工具箱、系统配置），由 `gatewayd` 同源静态托管。
- 前后端对接与能力口径：以 [docs/frontend-integration.md](docs/frontend-integration.md)、
  [docs/architecture/frontend.md](docs/architecture/frontend.md) 与 [gateway-web/README.md](gateway-web/README.md) 为准；
  `live-bridge.js` 负责字段映射、实时值与状态轮询、写链路、模板同步、日志流与页面收敛。
- 错误分支要有回归钉子，区分**协议错误**（后端明确返回的业务错误）与**传输错误**（网络 / 超时）；
  错误码与常见英文错误的中文兜底文案集中在 `gateway-web/js/api-client.js`。
- 新增或调整页面时同步更新文档中的页面清单、能力矩阵与接口说明；改动后在 `?api=live` 下实测，
  并运行 `node gateway-web/scripts/contract-check.mjs` 与 `node gateway-web/scripts/regression.mjs`。

---

## 提交信息与 PR

### 提交信息

用中文，第一行不超过 72 字符，说明**做了什么**：

```
feat(protocol): 为 modbus 补 diag 能力（FC03 实读探针）
fix(collector): 修正 dlt645 跨帧边界的时间戳取值
fix(web): 修正概览页离线设备统计未随状态轮询刷新
docs: 同步路线图文档到当前代码事实
test(api): 补能力位路由契约测试
```

常用前缀：`feat` / `fix` / `docs` / `test` / `refactor` / `chore` / `perf`。

### Pull Request

PR 描述请覆盖这几项：

- **改了什么、为什么**（不是"怎么改"）
- **影响面**：是否改动了协议能力位 / API 端点 / 配置格式 / 前端功能页
- **验证方式**：跑了哪些门禁、贴出结果
- **是否需要更新文档**：`docs/api-surface.md`、`docs/INDEX.md`、前端集成文档或路线图状态标注

如果改动涉及**协议帧解析**或**状态机**，请在 PR 里说明失败模式：
出错时会发生什么、会不会留下脏状态、能不能自愈。

### 提交信息里的"开源许可"

提交 PR 即表示你同意你的贡献按 **Apache-2.0** 授权（见 [LICENSE](LICENSE)）。
不需要在每次提交里额外声明。

---

## Issue 怎么写

请用仓库的 Issue 模板（`.github/ISSUE_TEMPLATE/`），它会引导你填**复现所需的信息**。

对工业网关来说，下面这些信息缺一不可，否则基本无法定位：

| 必填 | 为什么 |
|---|---|
| 协议族 + 总线类型 | 9 个协议族的帧格式、校验、超时策略完全不同 |
| 网关版本 / commit | 不同版本的能力位和配置格式有差异 |
| 部署形态（裸机 / systemd / 容器） | 影响配置路径、环境变量、证书路径 |
| 现场现象 | 采集值不动？值跳变？连不上？重连风暴？ |
| 复现步骤 | 最小可复现路径 |
| 相关日志 / 诊断信息 | 可通过 `GET /api/diagnostics/logs/download`（当前日志尾部）与 `/api/diagnostics/logs/archives`（按日归档）导出；前端「南向配置」日志面板可按当前页签导出 CSV / TXT，「系统配置」可下载当前日志 / 归档并导出系统信息；另可附 `/api/diagnostics/gateway`、`/api/health/report`、`/api/diagnostics/stats` 与 `/api/diagnostics/trend` 的结果，**优先附日志** |

**不确定是不是 bug？** 提 issue 就行，不要因为"可能是我配置错了"就不提。
配置问题往往说明配置的表达力不够，那也是要修的。

**功能建议**请先到 Discussions 的「需求与路线图」分类提，避免和 bug 混在一起。

### Discussions 分类

仓库已开启 Discussions，按议题类型分流，请选对应分类提问：

| 分类 | 用于 |
|---|---|
| 现场部署与运维 | Linux 部署、交叉编译、网络与北向上报（MQTT / Webhook）相关的问题与经验 |
| 协议适配 | Modbus（RTU / TCP / ASCII）、DL/T 645、CJ/T 188、OPC UA Client、IEC 104 / 101、BACnet/IP、S7comm、三菱 MC 等南向协议的接入与调试 |
| 故障排查 | 现场排障求助（数据不上报、设备无响应、通讯中断等）的定位过程与结论 |
| 使用问答 | 配置方法、API 用法、零构建前端与门禁脚本的使用问题（可标记最佳答案） |
| 需求与路线图 | 新功能建议、协议覆盖诉求与路线图讨论 |
| Announcements | 维护者公告（发布说明、安全提醒） |
| General / Ideas / Polls / Show and tell | GitHub 默认分类，通用讨论与投票 |

---

## 安全漏洞

**不要用公开 issue 报告安全问题。**

请按 [SECURITY.md](SECURITY.md) 的说明走私密上报渠道（GitHub 私密漏洞上报 / 备用邮箱）。

特别提醒：涉及证书与密钥（私钥泄露、证书校验绕过）、鉴权绕过、写操作越权、远程配置或协议工具滥用的
安全问题也在此列，请走同一通道。

---

## 许可

本项目代码以 **Apache-2.0** 授权，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。

项目不包含任何产品授权（License）校验或点数配额限制：使用本仓库源码自行编译、部署与分发，
无需任何授权文件，配置规模只受网关自身容量（点位、存储、性能）约束。
详见 [README 的开源许可章节](README.md#开源许可)。
