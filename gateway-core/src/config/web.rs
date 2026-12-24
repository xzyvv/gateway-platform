//! Web 服务配置（API 鉴权）

use serde::{Deserialize, Serialize};

/// Web 服务配置（§11.4 API 鉴权）
///
/// 工业现场不能无鉴权暴露控制接口（IO 控制/配置热重载/模板覆盖），
/// 必须在配置中显式设置 api_token 才允许启动 Web 服务。
#[derive(Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct WebConfig {
    /// API Token（用于保护所有 POST 写接口）
    /// - 通过 `Authorization: Bearer <token>` 或 `X-API-Token: <token>` 传入
    /// - 未配置时拒绝启动 Web 服务
    #[serde(default)]
    pub api_token: String,

    /// 登录用户名（默认 admin）
    #[serde(default = "default_web_username")]
    pub username: String,

    /// PBKDF2-HMAC-SHA256 密码哈希（格式：pbkdf2$<iter>$<salt_b64>$<hash_b64>）
    /// 空字符串表示使用默认凭据 admin/admin（启动时告警）
    #[serde(default)]
    pub password_hash: String,

    /// Web 服务监听地址（如 "0.0.0.0:8080"）
    #[serde(default = "default_listen_addr")]
    pub listen_addr: String,

    /// 是否允许 GET 类只读接口匿名访问（Bug 172：默认收敛为 false，需显式开启）
    #[serde(default = "default_allow_anon_read")]
    pub allow_anon_read: bool,

    /// 实时数据广播通道容量（默认 1024）
    ///
    /// 注意：HTTP API 的被动速率限流为内置策略，不提供配置项或管理页面。
    ///
    /// 容量过小 → 客户端消费慢时 Lagged 丢数据；
    /// 容量过大 → 占用更多内存。1024 条对绝大多数场景足够。
    #[serde(default = "default_realtime_buffer")]
    pub realtime_buffer: usize,

    /// 实时 WebSocket 并发连接上限（进程级，默认 64）
    ///
    /// 每个连接都会独立序列化广播批次，慢连接还占用有界发送缓冲；无上限时
    /// 页面多开 / 恶意连接可把 CPU 与内存打满。超限在升级前直接 503。
    /// 运行期从 `state.config` 动态读取：改配置后对新连接立即生效，无需重启。
    #[serde(default = "default_realtime_max_subscribers")]
    pub realtime_max_subscribers: usize,

    /// CORS 允许的来源列表（如 ["https://gateway.example.com", "http://localhost:5173"]）
    /// - 空列表 = 拒绝所有跨域请求（生产推荐）
    /// - 默认 None = 开发模式允许所有（向后兼容）
    #[serde(default)]
    pub cors_origins: Option<Vec<String>>,

    /// 是否允许使用默认凭据 admin/admin（password_hash 为空时）
    /// - true（默认）：开发/调试方便，工厂直连场景使用 admin/admin，启动时告警提醒改密
    /// - false：生产环境强制要求 password_hash，启动时若为空则拒绝启动 Web 服务
    #[serde(default = "default_allow_default_token")]
    pub allow_default_token: bool,

    /// 会话空闲过期时间（秒，默认 1800 = 30 分钟；范围 60..=86400）
    ///
    /// 运行期从当前配置动态读取：在线修改后对新请求的会话校验立即生效。
    #[serde(default = "default_session_idle_secs")]
    pub session_idle_secs: u64,

    /// 会话绝对过期时间（秒，默认 43200 = 12 小时；范围 300..=604800）
    #[serde(default = "default_session_abs_secs")]
    pub session_abs_secs: u64,

    /// 会话 Cookie 的 `Secure` 属性：None=自动（仅信任的回环 HTTPS 反代下添加），
    /// Some(true)=始终添加（HTTPS 部署推荐），Some(false)=不添加（纯内网 HTTP 调试）。
    #[serde(default)]
    pub cookie_secure: Option<bool>,

    /// 是否将会话持久化到磁盘（默认 false：进程重启后所有会话失效）。
    ///
    /// true 时仅保存 `SHA-256(sid)` 键、用户名/角色/CSRF/凭据代际与时间戳，
    /// 不落明文 sid；文件路径优先级：`GATEWAY_SESSION_FILE` 环境变量 →
    /// `GATEWAY_DB_PATH` 同目录 `sessions.json` → 当前工作目录 `sessions.json`。
    #[serde(default)]
    pub session_persist: bool,

    /// 用户列表（多用户账号，与上方主账号 username/password_hash 并存）
    ///
    /// 每个启用且配置了 `password_hash` 的用户均可通过 `POST /api/auth/login`
    /// 登录；登录会话按 `role_id` 进行角色授权（admin 全权 / operator 可读可操作
    /// 但不可访问审计与系统级配置 / viewer 只读）。主账号与主 api_token 等价于 admin。
    /// 用户管理页已就此显著标注。
    #[serde(default)]
    pub users: Vec<WebUser>,
}

/// `api_token` / `password_hash` 不得随 `{:?}` 进入日志。
impl std::fmt::Debug for WebConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        crate::config::fmt_redacted_debug(self, f)
    }
}

impl WebConfig {
    /// 字段级校验（validator 派生对 `Option<WebConfig>` 不生效，由
    /// `GatewayConfig::validate_all` 手动调用）。
    ///
    /// 上限必须收敛：WS 连接数直接决定内存与序列化 CPU 占用，配置成
    /// `usize::MAX` 等于关掉第 4 层保护；下限 1 保证至少允许一个页面。
    pub fn config_errors(&self) -> Vec<String> {
        let mut errors = Vec::new();
        if !(REALTIME_MAX_SUBSCRIBERS_MIN..=REALTIME_MAX_SUBSCRIBERS_MAX)
            .contains(&self.realtime_max_subscribers)
        {
            errors.push(format!(
                "web.realtime_max_subscribers 必须在 {}..={} 之间，当前 {}",
                REALTIME_MAX_SUBSCRIBERS_MIN,
                REALTIME_MAX_SUBSCRIBERS_MAX,
                self.realtime_max_subscribers
            ));
        }
        // 全量配置保存/手改 config.json 必须与 PATCH settings 同范围，否则
        // 超大值会在重启时传给 broadcast::channel 造成容量溢出/巨量分配。
        if !(REALTIME_BUFFER_MIN..=REALTIME_BUFFER_MAX).contains(&self.realtime_buffer) {
            errors.push(format!(
                "web.realtime_buffer 必须在 {}..={} 之间，当前 {}",
                REALTIME_BUFFER_MIN, REALTIME_BUFFER_MAX, self.realtime_buffer
            ));
        }
        if !(SESSION_IDLE_SECS_MIN..=SESSION_IDLE_SECS_MAX).contains(&self.session_idle_secs) {
            errors.push(format!(
                "web.session_idle_secs 必须在 {}..={} 之间，当前 {}",
                SESSION_IDLE_SECS_MIN, SESSION_IDLE_SECS_MAX, self.session_idle_secs
            ));
        }
        if !(SESSION_ABS_SECS_MIN..=SESSION_ABS_SECS_MAX).contains(&self.session_abs_secs) {
            errors.push(format!(
                "web.session_abs_secs 必须在 {}..={} 之间，当前 {}",
                SESSION_ABS_SECS_MIN, SESSION_ABS_SECS_MAX, self.session_abs_secs
            ));
        }
        if self.session_idle_secs > self.session_abs_secs {
            errors.push(format!(
                "web.session_idle_secs({}) 不能大于 web.session_abs_secs({})",
                self.session_idle_secs, self.session_abs_secs
            ));
        }
        // 多用户账号：用户名不能为空/含空白、不能重复、不能与主账号同名（否则登录归属歧义）。
        let primary = if self.username.is_empty() {
            "admin"
        } else {
            self.username.as_str()
        };
        let mut seen: Vec<&str> = Vec::with_capacity(self.users.len());
        for (i, user) in self.users.iter().enumerate() {
            let name = user.username.trim();
            if name.is_empty()
                || name != user.username
                || name.chars().any(|c| c.is_whitespace() || c.is_control())
            {
                errors.push(format!(
                    "web.users[{i}].username 不能为空、不能含空白/控制字符或首尾空白"
                ));
            } else if name.len() > 64 {
                errors.push(format!("web.users[{i}].username 长度不能超过 64"));
            } else if name == primary {
                errors.push(format!(
                    "web.users[{i}].username 与主账号 {primary} 重名，请使用其他用户名"
                ));
            } else if seen.contains(&name) {
                errors.push(format!("web.users[{i}].username 重复: {name}"));
            }
            seen.push(name);
        }
        // 启动时 bootstrap 按 SocketAddr 解析 listen_addr，畸形值会阻断重启，保存前先拦。
        // 首尾空白单独拒绝：否则校验 trim 后放行、启动/旧版解析不 trim 导致重启失败。
        if self.listen_addr != self.listen_addr.trim() {
            errors.push(format!(
                "web.listen_addr 不能带首尾空白，当前 \"{}\"",
                self.listen_addr
            ));
        } else if self
            .listen_addr
            .trim()
            .parse::<std::net::SocketAddr>()
            .is_err()
        {
            errors.push(format!(
                "web.listen_addr 必须是合法的 地址:端口（如 127.0.0.1:8080），当前 \"{}\"",
                self.listen_addr
            ));
        }
        errors
    }

    /// 汇总当前配置里"对生产不安全"的默认项
    ///
    /// 这些默认值面向「笔记本直连调试」场景（现场插网线即可访问），
    /// 但网关常被接入车间网，需要显式提醒运维收敛。
    /// 启动告警（bootstrap）与前端 whoami 提示共用本判定，避免两处口径漂移。
    /// 返回空 Vec 表示当前配置无明显风险项。
    pub fn security_warnings(&self) -> Vec<String> {
        let mut warnings = Vec::new();
        if self.password_hash.is_empty() && self.allow_default_token {
            warnings.push(
                "正在使用默认凭据 admin/admin，请立即修改密码（POST /api/auth/password）"
                    .to_string(),
            );
        }
        if self.allow_anon_read {
            warnings.push(
                "已开启匿名只读（web.allow_anon_read=true）：同网段任意主机无需 token 即可读取监控/配置数据"
                    .to_string(),
            );
        }
        if self.cors_origins.is_none() {
            warnings.push(
                "未限制跨域来源（web.cors_origins 未设置）：允许任意网站跨域访问，生产环境建议设为 []"
                    .to_string(),
            );
        }
        if self.binds_all_interfaces() {
            warnings.push(format!(
                "Web 服务监听 {}（所有网卡），同网段主机均可访问，建议限定为管理网段",
                self.listen_addr
            ));
        }
        warnings
    }

    /// Bug 172: 是否绑定到所有网卡（0.0.0.0 / [::]）。
    ///
    /// 绑定所有网卡意味着同网段任意主机都能访问控制接口；与「默认凭据」组合
    /// 即为必须 fail-closed 的硬性违规（见 [`Self::security_violations`]）。
    pub fn binds_all_interfaces(&self) -> bool {
        let addr = self.listen_addr.trim();
        // 先按 SocketAddr 解析判 ip().is_unspecified()，覆盖
        // `[0:0:0:0:0:0:0:0]:8080` 等非规范全零 IPv6；解析失败时回退前缀判断（保守拦截）。
        if let Ok(parsed) = addr.parse::<std::net::SocketAddr>() {
            return parsed.ip().is_unspecified();
        }
        addr.starts_with("0.0.0.0") || addr.starts_with("[::]")
    }

    /// Bug 172: 汇总**必须阻断启动**的不安全组合（区别于 [`Self::security_warnings`] 的软告警）。
    ///
    /// 原实现只对「监听所有网卡 + 使用默认凭据 admin/admin」发告警后照常启动，
    /// 出厂即全网卡监听且可用默认密码登录控制接口。现改为 fail-closed：要么设置
    /// `web.password_hash`，要么把 `web.listen_addr` 收敛到 127.0.0.1；
    /// 调用方（bootstrap）在返回非空时应拒绝启动。返回空 Vec 表示无硬性违规。
    pub fn security_violations(&self) -> Vec<String> {
        let mut violations = Vec::new();
        if self.binds_all_interfaces() && self.password_hash.is_empty() {
            violations.push(format!(
                "Web 服务监听所有网卡({})且未设置 web.password_hash（默认凭据 admin/admin）：同网段任意主机可登录控制接口。请设置 web.password_hash 或把 web.listen_addr 收敛到 127.0.0.1",
                self.listen_addr
            ));
        }
        // 安全基线：全网卡监听时禁止匿名只读——否则同网段任意主机无需凭据即可读取
        // 实时/报警/状态等数据。需要免登录看板时应保持在回环或显式收敛监听地址。
        if self.binds_all_interfaces() && self.allow_anon_read {
            violations.push(format!(
                "Web 服务监听所有网卡({})且开启 web.allow_anon_read=true：同网段任意主机无需凭据即可读取监控数据。请关闭 web.allow_anon_read 或把 web.listen_addr 收敛到 127.0.0.1",
                self.listen_addr
            ));
        }
        violations
    }
}

/// 角色枚举：与前端 [types/roles.ts] 的 admin/operator/viewer 一一对应
///
/// 语义：角色是后端强制执行的授权边界——
/// - `Admin`：全权（含审计、系统配置、改密）；
/// - `Operator`：可读全部数据并执行现场操作，但不可访问管理类路径（审计/系统配置/改密）；
/// - `Viewer`：只读（除管理类路径外）。
///
/// 主账号与主 api_token 始终等价于 `Admin`。角色由登录时绑定的账号决定，
/// 并随会话保存在服务端，由 gateway-api 的鉴权中间件逐请求校验；`whoami`
/// 返回角色与 scopes 供前端按权限显隐界面。
#[derive(
    Debug,
    Default,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Hash,
    Serialize,
    Deserialize,
    schemars::JsonSchema,
    ts_rs::TS,
)]
#[ts(export)]
#[serde(rename_all = "lowercase")]
pub enum UserRole {
    Admin,
    Operator,
    #[default]
    Viewer,
}

/// Web 用户账号（多用户登录 + 角色授权）
#[derive(Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema, ts_rs::TS)]
#[ts(export)]
pub struct WebUser {
    /// 唯一 ID（前端用 ulid/uuid；后端不校验格式，由前端保证）
    pub id: String,
    /// 登录用户名（唯一约束由 handler 层校验）
    pub username: String,
    /// 显示名（用户管理 UI 展示）
    pub display_name: String,
    /// 角色 ID（admin/operator/viewer），登录后写入会话并逐请求校验
    #[serde(default)]
    pub role_id: UserRole,
    /// 是否启用（false=禁止登录/隐藏 UI）
    #[serde(default = "default_user_enabled")]
    pub enabled: bool,
    /// PBKDF2-HMAC-SHA256 密码哈希（格式同 [`WebConfig::password_hash`]）；
    /// 空表示该账号不可登录。API 读出时脱敏、落盘时加密。
    #[serde(default)]
    pub password_hash: String,
    /// 创建时间戳（毫秒）
    pub created_at: i64,
    /// 最近登录时间戳（毫秒，可选）
    #[serde(default)]
    pub last_login_at: Option<i64>,
}

/// `WebUser.password_hash` 不得随 `{:?}` 进入日志。
impl std::fmt::Debug for WebUser {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        crate::config::fmt_redacted_debug(self, f)
    }
}

// ===== 默认值函数 =====

pub fn default_allow_anon_read() -> bool {
    // Bug 172: 默认收敛为 false——匿名只读会让同网段任意主机无需 token 即可读取
    // 监控/配置数据；需要调试便利时由运维在 config.json 显式开启。
    false
}

pub fn default_listen_addr() -> String {
    // Bug 172: 默认收敛为回环地址——默认绑定所有网卡会把控制接口暴露给整段车间网；
    // 需要「插网线直连调试」时由运维显式设为 0.0.0.0:8080（并配合 password_hash）。
    "127.0.0.1:8080".to_string()
}

pub fn default_realtime_buffer() -> usize {
    1024
}

/// 实时 WS 广播缓冲容量的合法区间（与 PATCH settings 接口一致）。
pub const REALTIME_BUFFER_MIN: usize = 64;
pub const REALTIME_BUFFER_MAX: usize = 1_048_576;

/// 实时 WS 并发连接上限的合法区间（含端点）。
///
/// 1024 已经远超单机网关的实际页面数（监控大屏 + 运维几台电脑），再高只会
/// 放大恶意连接的成本，不带来可用性收益。
pub const REALTIME_MAX_SUBSCRIBERS_MIN: usize = 1;
pub const REALTIME_MAX_SUBSCRIBERS_MAX: usize = 1024;

/// 实时 WS 并发连接上限默认值（与配置化前的硬编码一致）。
pub fn default_realtime_max_subscribers() -> usize {
    64
}

pub fn default_web_username() -> String {
    "admin".to_string()
}

pub fn default_allow_default_token() -> bool {
    // 默认 true 保持向后兼容；生产部署建议显式设为 false 强制使用 password_hash
    true
}

pub fn default_user_enabled() -> bool {
    true
}

/// 会话空闲超时默认值（秒）：30 分钟
pub fn default_session_idle_secs() -> u64 {
    30 * 60
}

/// 会话绝对超时默认值（秒）：12 小时
pub fn default_session_abs_secs() -> u64 {
    12 * 3600
}

/// 会话空闲过期合法区间（秒）
pub const SESSION_IDLE_SECS_MIN: u64 = 60;
pub const SESSION_IDLE_SECS_MAX: u64 = 86_400;
/// 会话绝对过期合法区间（秒）
pub const SESSION_ABS_SECS_MIN: u64 = 300;
pub const SESSION_ABS_SECS_MAX: u64 = 7 * 86_400;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_errors_bound_realtime_buffer_and_validate_listen_addr() {
        let mut cfg = WebConfig::default();
        assert!(cfg.config_errors().is_empty());

        cfg.realtime_buffer = usize::MAX;
        assert!(
            cfg.config_errors()
                .iter()
                .any(|e| e.contains("realtime_buffer")),
            "超大 realtime_buffer 必须被拒"
        );

        cfg.realtime_buffer = 0;
        assert!(
            cfg.config_errors()
                .iter()
                .any(|e| e.contains("realtime_buffer")),
            "0 realtime_buffer 必须被拒"
        );

        cfg.realtime_buffer = 1024;
        cfg.listen_addr = "not-an-addr".into();
        assert!(
            cfg.config_errors()
                .iter()
                .any(|e| e.contains("listen_addr")),
            "畸形 listen_addr 必须被拒"
        );

        cfg.listen_addr = " 127.0.0.1:8080 ".into();
        assert!(
            cfg.config_errors().iter().any(|e| e.contains("首尾空白")),
            "带首尾空白的 listen_addr 必须被拒（旧启动解析不会 trim）"
        );
    }

    #[test]
    fn binds_all_interfaces_handles_non_canonical_ipv6() {
        let mut cfg = WebConfig::default();
        assert!(!cfg.binds_all_interfaces(), "默认回环不应视为全网卡");
        cfg.listen_addr = "0.0.0.0:8080".into();
        assert!(cfg.binds_all_interfaces());
        cfg.listen_addr = "[::]:8080".into();
        assert!(cfg.binds_all_interfaces());
        cfg.listen_addr = "[0:0:0:0:0:0:0:0]:8080".into();
        assert!(
            cfg.binds_all_interfaces(),
            "非规范全零 IPv6 也必须识别为全网卡（fail-closed）"
        );
        assert!(
            !cfg.security_violations().is_empty(),
            "全网卡 + 空 password_hash 必须触发启动阻断"
        );
        cfg.listen_addr = "127.0.0.1:8080".into();
        assert!(!cfg.binds_all_interfaces());
    }

    #[test]
    fn security_violations_block_anon_read_on_all_interfaces() {
        let mut cfg = WebConfig {
            password_hash: "pbkdf2$1000$c2FsdA==$aGFzaA==".into(),
            listen_addr: "0.0.0.0:8080".into(),
            ..WebConfig::default()
        };
        assert!(
            cfg.security_violations().is_empty(),
            "已设密码且关闭匿名读时全网卡监听应合规"
        );

        cfg.allow_anon_read = true;
        let violations = cfg.security_violations();
        assert!(
            violations.iter().any(|v| v.contains("allow_anon_read")),
            "全网卡监听 + 匿名只读必须属于硬性安全违规: {violations:?}"
        );

        // 收敛到回环后允许显式开启匿名只读（仅本机可访问）
        cfg.listen_addr = "127.0.0.1:8080".into();
        assert!(cfg.security_violations().is_empty());
    }
}
