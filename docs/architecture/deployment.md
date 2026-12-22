# 部署架构

> Gateway Platform 文档子页：原 [architecture.md](../architecture.md) 第 8 节独立成页，便于按主题检索与维护。

---

## 8. 部署架构

### 8.1 目录布局（Linux）

```
/etc/gateway/
  config.json              # 主配置
  templates/builtin/       # 内置设备模板
  templates/custom/        # 用户模板
/var/lib/gateway/
  data_queue.db            # 数据队列（SQLite WAL）
  mqtt_outbox.db           # MQTT 离线 outbox
  config_versions.db       # 配置域共享库（限流/访问日志/上行测试历史等）
  certs/                   # TLS 证书（自动生成）
/var/log/gateway/
  gateway.log              # 主日志（按天滚动，保留 7 天）
  audit.log                # 审计日志
/opt/gateway/
  gateway                  # 主程序二进制
  web/                     # 前端静态资源（ServeDir 托管，缺失时回退嵌入式 UI）
```

### 8.2 进程模型

- 单进程 `gatewayd`，Tokio 多线程运行时
- systemd 管理（`deploy/gateway.service`），开机自启 + 崩溃重启
- 看门狗：软件（任务喂狗）+ 硬件 `/dev/watchdog`

### 8.3 开发联调与浏览器直连

**开发联调（前端热更新）**

```powershell
# 后端：cargo run --release -p gatewayd  → 127.0.0.1:8080（默认仅回环，见 8.3.2）
# 前端：npm run dev          → http://localhost:5173（vite 代理 /api、/health 到 8080）
```

**8.3.1 浏览器直连（现场网线调试）**

笔记本用网线直连网关后，浏览器打开 `http://<网关IP>:8080/` 即可使用调试控制台：
前端页面由网关自身托管，登录页只要求输入用户名 / 密码，**无需填写网关地址**
（前端 API 走同源 `/api`，WebSocket 地址取 `window.location.host`）。
该模式不受「桌面端（Tauri）需要地址输入 + 局域网扫描」的限制。

现场启用需同时满足三件事：

1. `web.listen_addr` 设为 `0.0.0.0:8080`（默认 `127.0.0.1:8080` 只允许本机访问）；
2. `web.password_hash` 非空 —— 否则 `security_violations()` 触发 **fail-closed**，网关拒绝启动
   （`0.0.0.0` + 默认凭据 admin/admin = 硬性违规）。首次部署可先用默认凭据在回环地址登录，
   `POST /api/auth/password` 改密（哈希会持久化到 `config.json`），再改监听地址；
3. 前端工作台已随发布包部署到 `/opt/gatewayd/ui-dist/`（见 8.3.2）。
   `gateway-web/` 为当前零构建原生工作台，`deploy/build-release.sh` 自动将其打包进
   发布包 `ui-dist/`（`workbench-ui.html` 同时落为 `index.html`），`install.sh` 安装后
   由 `GATEWAY_WEB_DIR=/opt/gatewayd/ui-dist` 托管。

> HTTP 访问属非安全上下文，`crypto.subtle` 不可用，前端 `secureStorage` 会降级为明文 localStorage
> 并记录降级告警；功能不受影响，仅安全等级下降。

**8.3.2 前端产物托管（ServeDir）**

生产部署：原生工作台静态文件（`gateway-web/`，零构建）由后端 `tower_http::services::ServeDir` 托管，无 CDN 依赖，支持网线直连离线调试。

- 打包链路：`deploy/build-release.sh` 自动把 `gateway-web/workbench-ui.html`、`css/`、`js/` 复制到发布包 `ui-dist/`，并把 `workbench-ui.html` 同时落为 `ui-dist/index.html`（后端入口查找优先 `index.html`）
- 静态目录由环境变量 `GATEWAY_WEB_DIR` 控制（默认相对路径 `./ui-dist`，即以 `gateway-core/` 为工作目录启动）；
  生产环境由 `install.sh` 设为 `/opt/gatewayd/ui-dist` 并安装包内 `ui-dist/`
- SPA fallback：未匹配的路由请求返回 `ui-dist/index.html`，由前端接管
- 嵌入式兜底：仅当 `ui-dist/` 目录不存在或 `index.html` 缺失时，返回编译时嵌入的内置兜底页（异常降级态；`verify-deploy.sh` 会把 ui-dist 缺失判为 FAIL）
- 产物为纯静态文件，ServeDir 每请求读取，替换 `ui-dist/` 内容后**无需重启**网关

**8.3.3 一键交付（安装 → 验证 → 交付检查单）**

发布包（`deploy/build-release.sh` 产物）内含 `install.sh` / `verify-deploy.sh` / `deliver.sh`，三者必须同目录：

```bash
scp -r deploy/out/ gateway@<target>:/tmp/gw-out
ssh gateway@<target> 'cd /tmp/gw-out && sudo bash deliver.sh'
```

- `install.sh`：落盘二进制/前端/模板/systemd 服务，注入 `GATEWAY_WEB_DIR=/opt/gatewayd/ui-dist`，启动后轮询 `/health/live`；升级场景先停服再替换二进制（避免运行中覆盖 `ETXTBSY`）
- 升级时的数据库迁移：`mqtt_outbox` 的待发送唯一索引由 `(data_id)` 改为 `(protocol, data_id)`（MQTT 与 Webhook 共享该表，隔离不能再依赖两段 id 空间不相交）。首次启动自动「先建新索引、再删旧索引」：旧索引更严格，新索引在存量数据上必然可建，因此**无需停机、无需手工 SQL**；先建后删也不存在两个协议都不受约束的空窗
- 监听地址：未显式 `--port`/`--host` 时，`install.sh`、`deliver.sh`、`verify-deploy.sh` 都从 `/etc/gateway/config.json` 的 `web.listen_addr` 探测（gatewayd 不读 `GATEWAY_PORT` 环境变量），自定义端口不会被 8080 默认值误判
- `verify-deploy.sh`：7 组检查（服务/端口/健康/API 契约/前端/硬件/资源），每项 PASS/FAIL/WARN，失败项附诊断命令
- 端口检查区分绑定范围：`0.0.0.0`/`*`/`[::]` 记 PASS；仅 `127.0.0.1`/`[::1]` 记 **WARN**（本机验证可用，但车间 LAN 打不开），检查单与处置建议同步提示改为 `web.listen_addr=0.0.0.0:<port>`
- 交付检查单：由 `verify-deploy.sh` 自动导出 Markdown 到 `<包目录>/out/delivery-checklist-<时间>.md`，含构建信息、逐项结果与处置建议，可直接签字留档；`--report <path>` 可改路径
- `deliver.sh` 编排三段：安装失败时**仍继续验证**，把失败项写进检查单；最终退出码非 0 一律不得交付
- 完整 `config.json` 不随包分发：现场按需提供 `/etc/gateway/config.json`（`web.listen_addr` / `api_token` / `password_hash`）；缺失时 gatewayd 以安全默认值启动（仅回环 + 自动生成 token）

### 8.4 时区与时间戳

> 原内置计划任务（cron）子系统已整体下线；设备时区仍影响日志时间、历史数据展示与排障时的墙钟对齐。

设备时区按以下优先级解析：

| 优先级 | 来源 | 形式 | 依赖 tzdata | 含夏令时 |
|---|---|---|---|---|
| 1 | `GATEWAY_TZ` 环境变量 | 固定 UTC 偏移：`+08:00` / `+0800` / `UTC+8` / `Z` | 否 | 否 |
| 2 | `TZ` 环境变量 | IANA 时区名：`Asia/Shanghai` | 是 | 是 |
| 3 | 操作系统 | `/etc/localtime` | 是 | 是 |
| 4 | 兜底 | UTC（启动日志打告警） | — | — |

- `GATEWAY_TZ` 是**运维可控的显式项**：固定偏移不依赖时区数据库，精简镜像也能得到预期时区
- `TZ` 走 IANA 时区名，含夏令时切换；`TZ` 指向的时区文件缺失时日志会告警（否则会静默退化成 UTC）
- 兜底到 UTC 的场景：既没有 `GATEWAY_TZ`，也没有 `TZ`，且系统既无 `/etc/localtime` 也无 zoneinfo 目录 —— 这种情况**一定会在日志里出现告警**，不允许静默
- 生效时区在启动日志里打印，运维可据此核对现场时间口径：

```text
device timezone: Asia/Shanghai (UTC+08:00)
device timezone: 固定偏移 UTC+08:00（来源 GATEWAY_TZ）
```

- **容器/Docker 部署建议显式设置时区**（镜像默认多为 UTC），避免日志/时间戳与现场差 8 小时：

```bash
# docker
docker run -e TZ=Asia/Shanghai ...
# docker-compose
environment:
  - TZ=Asia/Shanghai
# systemd 单元
[Service]
Environment=TZ=Asia/Shanghai
# 无 tzdata 的精简镜像：用固定偏移，不依赖时区数据库
Environment=GATEWAY_TZ=+08:00
```

- `install.sh` 会自动把时区写进 systemd 单元（`GATEWAY_TZ` > `TZ` > 探测系统时区），探测不到时打印告警并提示修复命令
- 验证：设备上执行 `date`，确认输出的时区缩写/偏移符合预期；再查 `journalctl -u gateway | grep "device timezone"` 确认网关实际采用的时区

### 8.5 二进制兼容性（glibc 与静态链接）

gnu 动态链接的产物会把**构建机的 glibc 版本**变成隐藏的运行要求。CI 与常见的构建机是 Ubuntu 22.04/24.04（glibc 2.35/2.39），而现场设备常见 Debian 10（2.28）、Debian 11（2.31）、Buildroot/Yocto（musl）——这类设备上二进制连启动都到不了，直接 `GLIBC_2.39 not found`。

**交付优先用静态链接**（musl target，产物不依赖目标机任何 libc）：

| 构建目标 | 链接方式 | 适用 |
|---|---|---|
| `--target linux-x86_64-musl` | 静态 | x86_64 网关（首选） |
| `--target linux-arm64-musl` | 静态 | ARM64 网关（首选） |
| `--target linux-armv7-musl` | 静态 | ARMv7 网关（首选） |
| `--target linux-arm64` / `linux-armv7` / `linux-x86_64` | 动态（gnu） | 仅当确认目标系统 glibc ≥ 构建机版本 |

```bash
# 静态包（推荐）
./deploy/build-release.sh --target linux-arm64-musl
# 目标系统与构建机 glibc 一致时才用动态包
./deploy/build-release.sh --target linux-arm64
```

构建结束会自动做兼容性自检，超基线直接失败：

- 静态：打印「不依赖设备 glibc」并写入 `BUILD-INFO.txt` 的 `link_mode=static`
- 动态：解析产物引用的最高 `GLIBC_x.y` 符号，与基线 `MAX_GLIBC`（默认 **2.31** ≈ Debian 11）比较，超出则报错并提示改用 musl target 或显式放宽 `MAX_GLIBC`
- 设备侧 `verify-deploy.sh` 的 `[1c] 二进制兼容性` 会核对已安装产物与设备 glibc，结论写入交付检查单

CI 中的 `static musl (*)` 作业会为三个架构实际构建静态包，并**启动产物探 `/health/live`**（ARM 走 QEMU user-mode），确保「静态能编出来」和「静态能运行」都被验证。

### 8.6 无 RTC / 时钟未同步时的时钟状态

无电池 RTC 的板子断电后时间常回落到 1970 或厂商默认时刻；OS 校时也会让时间突然跳变。计划任务子系统已下线，但时钟可信度仍通过 `/api/ntp/status` 暴露，供运维与交付自检判断：

- `gateway-core::shared::clock::evaluate_clock` 给出判据：系统时间早于 **2020-01-01**（视为无 RTC 断电回退），或与**最近一次成功的 NTP 校时**相差超过 **5 分钟**；
- `GET /api/ntp/status` 在原 NTP 字段上附带 `clock_trusted` 与 `clock_untrust_reason`；可信时后者为 `null`。

注意：网关自身的 NTP **只记录偏差、不修改系统时钟**，所以它救不回 1970 的时间。要让这类设备时间正确，必须在 OS 层校时（`systemd-timesyncd` / `chrony`）或写入 RTC。

设备侧 `verify-deploy.sh` 会把这件事变成检查单上看得见的结论：`[1d] 时钟有效性` 直接读设备时间（早于 2020-01-01 判 **未通过**），`[4b] 网关校时状态` 读 `/api/ntp/status`（未同步或偏差 > 5 分钟判 **提醒**）。

| 字段 | 含义 |
|---|---|
| `clock_trusted` | 系统时钟是否可信 |
| `clock_untrust_reason` | 不可信原因（可信时为 `null`） |

前端「交付自检」的时钟项会优先展示该结论（不可信直接判 **未通过**），现场不必翻日志。

### 8.7 反向代理与限流

访问日志的 `client_ip` 与按 IP 分桶的限流规则，默认取 TCP 对端地址。网关前面挂反向代理时行为如下：

- **反代与网关同机**（对端为回环地址 `127.0.0.1`/`::1`）：自动采纳反代传来的 `X-Forwarded-For` 首跳作为真实客户端 IP，按 IP 限流与访问日志正常生效
- **反代在其他机器**：按 IP 限流退化为「全局限流」（所有客户端共享反代地址这一个桶），访问日志的 `client_ip` 全部为反代地址。此时如需按 IP 限流，应在反代层做，或让客户端直连网关
- **直连场景**：`X-Forwarded-For` 一律忽略，防客户端伪造该头绕过限流

nginx 同机反代示例：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;   # HTTPS 反代时：让网关给会话 Cookie 加 Secure
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;       # WebSocket（/api/realtime、/api/diagnostics/logs）
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 3600s;
}
```

> 安全响应头（CSP / `X-Content-Type-Options: nosniff` / `X-Frame-Options: DENY` /
> `Referrer-Policy: no-referrer` / COOP / CORP）由网关统一注入，反代无需重复设置（重复也
> 不会冲突）；`Strict-Transport-Security` 只在 HTTPS 反代层下发（网关本身仍是明文 HTTP）。
> 浏览器使用 HttpOnly 会话 Cookie（`gw_session`，`SameSite=Lax; Path=/`）与 CSRF Token；
> 若反代未传 `X-Forwarded-Proto: https`，Cookie 不会带 `Secure` 属性——生产 HTTPS 部署请
> 务必补上该头（或直接依赖 TLS 终止层连接回环网关）。脚本/Prometheus 抓取仍可用
> `Authorization: Bearer <web.api_token>`。

---

### 8.8 Windows 部署的指标限制

工业现场主部署形态为 Linux。在 Windows 上运行时，「运行指标」页有三项**如实显示未知**，不是缺陷：

- **网卡收发量 / 接口列表**：需 `GetAdaptersAddresses` 的复杂链表结构，暂未接入，返回空列表并显示「暂无接口」（`gateway-core/src/engine/monitor/host.rs` 的 `net_interfaces()`）
- **1 分钟负载（loadavg）**：Windows 无此概念，返回 `None`
- **CPU 温度**：需厂商 SDK，未接入

排查现场性能问题请在 Linux 网关上看完整指标。

---

### 8.9 监控抓取与告警

网关在 `GET /api/metrics` 暴露 Prometheus 文本指标（`text/plain`，不走 JSON 信封）。
**默认 `web.allow_anon_read=false`**，因此 Prometheus 抓取必须显式带鉴权，否则恒为 401：

```yaml
scrape_configs:
  - job_name: gateway
    metrics_path: /api/metrics
    static_configs:
      - targets: ["10.0.0.10:8080"]
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/gateway.token   # 内容为 web.api_token
```

- 抓取账号只能使用主 token（`web.api_token`）。
- 确需调试便利时才开 `web.allow_anon_read=true`——它会让同网段任意主机无需 token
  读取全部 GET 只读接口，生产环境不推荐。
- 告警规则见 [`deploy/monitoring/prometheus-alerts.yaml`](../../deploy/monitoring/prometheus-alerts.yaml)：
  覆盖 outbox 降级内存 / 队列淘汰 / 持久化丢弃 / 进程失联。
- 规则全部按「5 分钟内增量」判定，避免累计值导致告警永不恢复；指标定义见
  `gateway-core/src/engine/metrics/{queue_persist,alarm}.rs`。
- 北向调用观测：`gateway_north_connector_publish_*` 按 `connector` 标签暴露调用量、
  错误量、累计/最近/最大耗时；`_active=1` 与 `_current_duration_seconds` 表示调用仍在阻塞，
  可用于定位永久卡死的 connector。Webhook 另有 `gateway_north_webhook_outbox_persist_*`
  与 `gateway_north_webhook_outbox_cleanup_*`，区分单片落盘和容量清理耗时。

