//! Web 配置准备与 Web Server 启动。
//!
//! 从 `assemble.rs` 拆出（C24 行数预算），行为不变。

use std::sync::Arc;

use anyhow::{Context, Result};
use tracing::{info, warn};

use gateway_api::web::AppState;
use gateway_core::config::{ConfigLoader, GatewayConfig, WebConfig};
use gateway_core::engine::supervision::spawn_supervised;

/// ConfigLoader 不是 Clone（path 是 owned），但 AppState 想要持有。
/// 用一个轻包装把 path 存进去，每次调用都新建 loader。
pub(crate) fn config_loader_arc(loader: &ConfigLoader) -> ConfigLoader {
    ConfigLoader::new(loader.path())
}

/// 生成启动期默认 web api_token（32 字符十六进制）。
///
/// 工业网关通常无强随机源硬件，这里用本机指纹 + 启动时间纳秒 + PID 作为熵源，
/// 经手写 SHA256 摘要后取前 32 个十六进制字符。
/// 注意：这不是密码学安全的随机数生成，但远好于硬编码默认值。
pub(crate) fn generate_default_web_token() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};

    let mut entropy: Vec<u8> = Vec::with_capacity(128);

    if let Ok(id) = std::fs::read_to_string("/etc/machine-id") {
        entropy.extend_from_slice(id.trim().as_bytes());
    }
    if let Ok(cpu) = std::fs::read_to_string("/proc/cpuinfo") {
        for line in cpu.lines() {
            if line.starts_with("Serial") || line.starts_with("Hardware") {
                entropy.extend_from_slice(line.as_bytes());
                break;
            }
        }
    }
    let host = std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .unwrap_or_else(|_| "gateway-default".to_string());
    entropy.extend_from_slice(host.as_bytes());

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    entropy.extend_from_slice(&now.as_nanos().to_le_bytes());
    entropy.extend_from_slice(&std::process::id().to_le_bytes());

    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let c = COUNTER.fetch_add(1, Ordering::Relaxed);
    entropy.extend_from_slice(&c.to_le_bytes());

    if entropy.is_empty() {
        entropy.extend_from_slice(b"gateway-fallback-entropy-pool");
    }
    let hash = gateway_core::crypto::sha256_bytes(&entropy);
    let mut out = String::with_capacity(32);
    for b in &hash[..16] {
        use std::fmt::Write as _;
        let _ = write!(out, "{:02x}", b);
    }
    out
}

/// 准备 WebConfig：未配置时给安全默认值，token/password_hash 缺失时自动生成或拒绝启动。
pub(crate) fn prepare_web_config(config: &GatewayConfig) -> Result<WebConfig> {
    let mut web_cfg: WebConfig = config.web.clone().unwrap_or_else(|| {
        let token = generate_default_web_token();
        // Bug 172: 默认收敛——不再默认监听所有网卡（旧值为 0.0.0.0:8080），改为回环地址，
        // 避免出厂即把控制接口暴露给整段车间网。需要「插网线直连调试」的现场，
        // 请在 config.json 显式设置 web.listen_addr = "0.0.0.0:8080" 并配合 web.password_hash。
        // 不打印 token 明文：stderr 会进 systemd journal / 容器日志 / 串口控制台并长期
        // 留存，任何能读日志的人即可拿到管理员 token（配合默认 `allow_default_token`
        // + 空 `password_hash` 等于直接拿到控制面）。token 改由登录接口返回：
        // `POST /api/auth/login` 用默认凭据 admin/admin（或 config.json 里已配置的账号）
        // 换取，与常规使用路径一致。
        warn!("web config missing: using safe defaults: listen=127.0.0.1:8080 (loopback only), generated api_token (set web.api_token in config.json to override; otherwise obtain it via POST /api/auth/login)");
        WebConfig {
            api_token: token,
            username: "admin".to_string(),
            password_hash: String::new(),
            listen_addr: "127.0.0.1:8080".to_string(),
            allow_anon_read: false,
            realtime_buffer: 1024,
            realtime_max_subscribers: gateway_core::config::default_realtime_max_subscribers(),
            rate_limit_per_sec: None,
            cors_origins: None,
            allow_default_token: true,
            session_idle_secs: gateway_core::config::default_session_idle_secs(),
            session_abs_secs: gateway_core::config::default_session_abs_secs(),
            cookie_secure: None,
            session_persist: false,
            users: Vec::new(),
        }
    });
    if web_cfg.api_token.is_empty() {
        let token = generate_default_web_token();
        // 同上：不打印 token 明文，避免管理员凭证随日志外泄。
        warn!("web.api_token is empty, auto-generated token (set web.api_token in config.json to override; otherwise obtain it via POST /api/auth/login)");
        web_cfg.api_token = token;
    }

    if web_cfg.password_hash.is_empty() && !web_cfg.allow_default_token {
        anyhow::bail!("web.password_hash is empty and web.allow_default_token=false. Refusing to start Web service. Set web.password_hash (PBKDF2) or web.allow_default_token=true in config.json.");
    }

    // Bug 172: 硬性安全违规 fail-closed（区别于下方 security_warnings 的软告警）。
    // 典型违规：监听所有网卡 + 未设置 password_hash（默认凭据 admin/admin）——
    // 同网段任意主机都能登录控制接口。此时拒绝启动，强制运维显式收敛或设置密码。
    if let Some(first) = web_cfg.security_violations().first() {
        anyhow::bail!("[security] refusing to start Web service: {}", first);
    }

    // 统一输出安全风险项（默认凭据 / 匿名只读 / 开放 CORS / 全网卡监听）：
    // 与前端 whoami 的 security_warnings 共用同一判定，避免两处口径漂移。
    for msg in web_cfg.security_warnings() {
        warn!("[security] {}", msg);
    }

    Ok(web_cfg)
}

/// 启动 Web Server（Step 13a）：解析 listen_addr -> spawn_supervised。
///
/// r74-SD1：返回 (ShutdownSignal, run 循环 JoinHandle)，供 graceful_shutdown
/// 在**停机序最前**触发优雅停机——旧实现句柄被丢弃且无关闭原语，整个停机窗口
/// （最坏 80s）内 HTTP 仍接受写请求，与 queue drain 及陆续退出的子系统并发。
pub(crate) fn start_web_server(
    app_state: &Arc<AppState>,
    web_cfg: &WebConfig,
) -> Result<(
    gateway_api::web::ShutdownSignal,
    tokio::task::JoinHandle<()>,
)> {
    let web_addr: std::net::SocketAddr = web_cfg
        .listen_addr
        .trim()
        .parse()
        .with_context(|| format!("invalid web listen_addr: {}", web_cfg.listen_addr))?;
    let state_for_web = app_state.clone();
    let shutdown = gateway_api::web::ShutdownSignal::new();
    let shutdown_for_web = shutdown.clone();
    let handle = spawn_supervised("web_server", move || {
        let state = state_for_web.clone();
        let shutdown = shutdown_for_web.clone();
        async move {
            if let Err(e) = gateway_api::web::start_with_shutdown(state, web_addr, shutdown).await {
                // P2 修复（控制面永久失效且无自动恢复手段）：原实现此处仅 `error!` 记日志后
                // 正常返回，而 `spawn_supervised` 把「future 正常结束」视为任务自然完成、
                // **不再重启**（见 engine/supervision.rs 的 `Ok(()) => return`）。于是
                // Web/API 一旦启动失败（端口被占、api_token 缺失或弱 token 被 fail-closed
                // 拒绝）或运行中 serve 出错，控制面就永久失效——现场只能重启整个进程恢复，
                // 无人值守电柜场景下远程调试通道彻底断掉。
                // 改为 panic：由 `spawn_supervised` 按 1s→30s 退避自动重启，并计入
                // gateway_task_panics_total，使该故障在监控上可见。
                panic!("web server exited with error: {}", e);
            }
        }
    });
    info!("web server spawned on {}", web_addr);
    Ok((shutdown, handle))
}
