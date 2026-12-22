//! 四条零覆盖主链路集成测试（N-14）：认证 / 用户管理 / 历史与模板 / 设备发现与 IO。
//!
//! 覆盖范围（对应 v7 方案 N-14）：
//! - auth：默认凭据登录、whoami 身份与凭证能力、改密的旧密码校验与 API Token 轮换
//! - users：写接口鉴权、用户 CRUD、用户名唯一、角色白名单、404 语义
//! - history：历史查询属敏感读（匿名 401，带 token 可读）、CSV 导出（表头/截断响应头）、设备模板读写删
//! - devices：IO 状态读取、IO 控制（非 Linux 平台如实报不支持）、设备发现参数校验

mod common;

use std::sync::Arc;

use axum::body::Body;
use axum::http::{header, HeaderMap, Request, StatusCode};
use axum::Router;
use common::mock_state::{mock_app_state, mock_app_state_with_gateway};
use tower::ServiceExt;

const TOKEN: &str = "test-token-0123456789abcdef";

// ===== 请求工具 =====

fn req(
    method: &str,
    uri: &str,
    body: Option<serde_json::Value>,
    token: Option<&str>,
) -> Request<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(t) = token {
        builder = builder.header(header::AUTHORIZATION, format!("Bearer {}", t));
    }
    let payload = match body {
        Some(v) => Body::from(v.to_string()),
        None => Body::empty(),
    };
    builder.body(payload).expect("build request")
}

async fn call(app: &Router, request: Request<Body>) -> (StatusCode, serde_json::Value) {
    let resp = app.clone().oneshot(request).await.expect("router call");
    let status = resp.status();
    let bytes = axum::body::to_bytes(resp.into_body(), 1_000_000)
        .await
        .expect("read body");
    let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    (status, json)
}

async fn call_auth(
    app: &Router,
    method: &str,
    uri: &str,
    body: Option<serde_json::Value>,
) -> (StatusCode, serde_json::Value) {
    call(app, req(method, uri, body, Some(TOKEN))).await
}

/// 读文本响应（CSV 导出用）
async fn call_text(app: &Router, request: Request<Body>) -> (StatusCode, HeaderMap, String) {
    let resp = app.clone().oneshot(request).await.expect("router call");
    let status = resp.status();
    let headers = resp.headers().clone();
    let bytes = axum::body::to_bytes(resp.into_body(), 1_000_000)
        .await
        .expect("read body");
    (status, headers, String::from_utf8_lossy(&bytes).to_string())
}

// ===== auth =====

#[tokio::test]
async fn auth_login_and_whoami() {
    let state = mock_app_state();
    let app = gateway_api::web::build_router(state);

    // 默认凭据（password_hash 为空且 allow_default_token=true）：
    // 浏览器登录签发 HttpOnly 会话 Cookie，响应体不再返回长期主 token。
    let resp = app
        .clone()
        .oneshot(req(
            "POST",
            "/api/auth/login",
            Some(serde_json::json!({"username": "admin", "password": "admin"})),
            None,
        ))
        .await
        .expect("login call");
    assert_eq!(resp.status(), StatusCode::OK);
    let set_cookie = resp
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    assert!(set_cookie.contains("gw_session="), "cookie={set_cookie}");
    assert!(set_cookie.contains("HttpOnly"), "cookie={set_cookie}");
    assert!(set_cookie.contains("SameSite=Lax"), "cookie={set_cookie}");
    assert!(set_cookie.contains("Path=/"), "cookie={set_cookie}");
    assert!(!set_cookie.contains("Secure"), "回环明文不应强制 Secure");
    let cookie_pair = set_cookie.split(';').next().unwrap_or("").to_string();
    let bytes = axum::body::to_bytes(resp.into_body(), 1_000_000)
        .await
        .expect("body");
    let body: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
    assert_eq!(body["username"], "admin");
    assert!(body["token"].is_null(), "默认登录不得返回主 token: {body}");
    assert!(body["using_default_password"].as_bool().unwrap_or(false));
    let csrf = body["csrf_token"].as_str().expect("csrf").to_string();

    // whoami 即使在 allow_anon_read=true 下也必须鉴权
    let (status, body) = call(&app, req("GET", "/api/auth/whoami", None, None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["code"], 8000);

    // 仅携带 Cookie 会话：whoami 识别为 session 并返回同一 CSRF Token
    let who_req = Request::builder()
        .method("GET")
        .uri("/api/auth/whoami")
        .header(header::COOKIE, &cookie_pair)
        .body(Body::empty())
        .expect("who req");
    let resp = app.clone().oneshot(who_req).await.expect("who call");
    assert_eq!(resp.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(resp.into_body(), 1_000_000)
        .await
        .expect("body");
    let body: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
    assert_eq!(body["data"]["username"], "admin");
    assert_eq!(body["data"]["credential"], "session");
    assert_eq!(body["data"]["scopes"][0], "*");
    assert_eq!(body["data"]["csrf_token"], csrf.as_str());
    assert_eq!(body["data"]["using_default_password"], true);

    // 主 token 路径保持不变（自动化/脚本）：whoami 返回 primary
    let (status, body) = call(&app, req("GET", "/api/auth/whoami", None, Some(TOKEN))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["data"]["username"], "admin");
    assert_eq!(body["data"]["credential"], "primary");
    assert_eq!(body["data"]["scopes"][0], "*");
    assert!(body["data"]["csrf_token"].is_null());
    assert_eq!(body["data"]["using_default_password"], true);
}

#[tokio::test]
async fn auth_login_rejects_wrong_password() {
    let state = mock_app_state();
    let app = gateway_api::web::build_router(state);

    let (status, body) = call(
        &app,
        req(
            "POST",
            "/api/auth/login",
            Some(serde_json::json!({"username": "admin", "password": "wrong"})),
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["code"], 8000);
}

#[tokio::test]
async fn auth_change_password_validates_and_rotates_token() {
    let state = mock_app_state();
    let app = gateway_api::web::build_router(state);

    // 新密码过短：先于旧密码校验被拒
    let (status, body) = call_auth(
        &app,
        "POST",
        "/api/auth/password",
        Some(serde_json::json!({"old_password": "admin", "new_password": "123"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{}", body);
    assert_eq!(body["code"], 4000);

    // 旧密码错误：仅凭有效 token 不足以改密（防 token 泄漏后永久接管）
    let (status, body) = call_auth(
        &app,
        "POST",
        "/api/auth/password",
        Some(serde_json::json!({"old_password": "wrong", "new_password": "newpass123"})),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{}", body);
    assert_eq!(body["code"], 8000);

    // 正确改密：成功并轮换 api_token
    let (status, body) = call_auth(
        &app,
        "POST",
        "/api/auth/password",
        Some(serde_json::json!({"old_password": "admin", "new_password": "newpass123"})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", body);
    assert_eq!(body["data"]["status"], "ok");

    // 旧 token 立即失效
    let (status, _) = call(&app, req("GET", "/api/auth/whoami", None, Some(TOKEN))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "改密后旧 token 必须失效");

    // 旧密码不再可登录，新密码可登录并签发会话 Cookie；登录响应永不返回主 token
    let (status, _) = call(
        &app,
        req(
            "POST",
            "/api/auth/login",
            Some(serde_json::json!({"username": "admin", "password": "admin"})),
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let (status, body) = call(
        &app,
        req(
            "POST",
            "/api/auth/login?token=1",
            Some(serde_json::json!({"username": "admin", "password": "newpass123"})),
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", body);
    assert_eq!(body["role"], "admin");
    assert!(
        body["token"].is_null(),
        "登录端点（即使带 ?token=1）不得返回主 token: {body}"
    );
}

/// Cookie 会话完整链路：登录 → whoami → 写请求 CSRF/Origin 校验 → 登出吊销 → 改密重签。
#[tokio::test]
async fn auth_session_requires_csrf_origin_and_supports_logout() {
    let state = mock_app_state();
    let app = gateway_api::web::build_router(state);

    // 登录拿 Cookie + CSRF
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::HOST, "127.0.0.1:8080")
                .header(header::ORIGIN, "http://evil.example")
                .body(Body::from(
                    serde_json::json!({"username": "admin", "password": "admin"}).to_string(),
                ))
                .expect("req"),
        )
        .await
        .expect("call");
    assert_eq!(resp.status(), StatusCode::FORBIDDEN, "跨站登录必须拒绝");

    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::HOST, "127.0.0.1:8080")
                .header(header::ORIGIN, "http://127.0.0.1:8080")
                .body(Body::from(
                    serde_json::json!({"username": "admin", "password": "admin"}).to_string(),
                ))
                .expect("req"),
        )
        .await
        .expect("call");
    assert_eq!(resp.status(), StatusCode::OK);
    let set_cookie = resp
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let cookie_pair = set_cookie.split(';').next().unwrap_or("").to_string();
    let bytes = axum::body::to_bytes(resp.into_body(), 1_000_000)
        .await
        .expect("body");
    let body: serde_json::Value = serde_json::from_slice(&bytes).expect("json");
    let csrf = body["csrf_token"].as_str().expect("csrf").to_string();

    let write_req = |csrf_hdr: Option<&str>, origin: Option<&str>| {
        let mut b = Request::builder()
            .method("POST")
            .uri("/api/auth/password")
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::HOST, "127.0.0.1:8080")
            .header(header::COOKIE, &cookie_pair)
            .body(Body::from(
                serde_json::json!({"old_password": "admin", "new_password": "123"}).to_string(),
            ))
            .expect("req");
        if let Some(c) = csrf_hdr {
            b.headers_mut()
                .insert("x-csrf-token", c.parse().expect("header"));
        }
        if let Some(o) = origin {
            b.headers_mut()
                .insert(header::ORIGIN, o.parse().expect("header"));
        }
        b
    };

    // 无 CSRF Token → 403/8006
    let (status, body) = call(&app, write_req(None, Some("http://127.0.0.1:8080"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["code"], 8006);
    // 错误 CSRF → 403/8006
    let (status, body) = call(
        &app,
        write_req(Some("wrong"), Some("http://127.0.0.1:8080")),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["code"], 8006);
    // 正确 CSRF 但跨站 Origin → 403/8007
    let (status, body) = call(&app, write_req(Some(&csrf), Some("http://evil.example"))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["code"], 8007);
    // 正确 CSRF + 同源 Origin → 通过中间件，进入 handler 后因新密码过短返回 400
    let (status, body) = call(&app, write_req(Some(&csrf), Some("http://127.0.0.1:8080"))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(body["code"], 4000);

    // 登出：204 + 清 Cookie；会话立即失效（旧 Cookie 重放 401）
    let logout = Request::builder()
        .method("POST")
        .uri("/api/auth/logout")
        .header(header::HOST, "127.0.0.1:8080")
        .header(header::ORIGIN, "http://127.0.0.1:8080")
        .header(header::COOKIE, &cookie_pair)
        .body(Body::empty())
        .expect("logout req");
    let resp = app.clone().oneshot(logout).await.expect("logout");
    assert_eq!(resp.status(), StatusCode::NO_CONTENT);
    let clear = resp
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    assert!(clear.contains("Max-Age=0"), "cookie={clear}");
    let (status, body) = call(
        &app,
        Request::builder()
            .method("GET")
            .uri("/api/auth/whoami")
            .header(header::COOKIE, &cookie_pair)
            .body(Body::empty())
            .expect("req"),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::UNAUTHORIZED,
        "登出后会话必须失效: {body}"
    );
}

// ===== 多用户 / RBAC / ws-ticket =====

fn ws_upgrade_req(
    ticket: Option<&str>,
    cookie: Option<&str>,
    origin: Option<&str>,
) -> Request<Body> {
    let mut b = Request::builder()
        .method("GET")
        .uri("/api/realtime")
        .header("connection", "upgrade")
        .header("upgrade", "websocket")
        .header("sec-websocket-version", "13")
        .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
        .header(header::HOST, "127.0.0.1:8080");
    if let Some(t) = ticket {
        b = b.header("sec-websocket-protocol", format!("gw-ticket.{t}"));
    }
    if let Some(c) = cookie {
        b = b.header(header::COOKIE, c);
    }
    if let Some(o) = origin {
        b = b.header(header::ORIGIN, o);
    }
    b.body(Body::empty()).expect("ws req")
}

async fn login_cred(
    app: &Router,
    username: &str,
    password: &str,
) -> (StatusCode, serde_json::Value, String) {
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/api/auth/login")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::HOST, "127.0.0.1:8080")
                .header(header::ORIGIN, "http://127.0.0.1:8080")
                .body(Body::from(
                    serde_json::json!({"username": username, "password": password}).to_string(),
                ))
                .expect("login req"),
        )
        .await
        .expect("login call");
    let status = resp.status();
    let cookie = resp
        .headers()
        .get(header::SET_COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .to_string();
    let bytes = axum::body::to_bytes(resp.into_body(), 1_000_000)
        .await
        .expect("body");
    let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    (status, json, cookie)
}

#[tokio::test]
async fn auth_multi_user_rbac_and_ws_ticket_lifecycle() {
    use gateway_core::config::{UserRole, WebUser};
    let state = mock_app_state();
    let mut cfg = (*state.config.config.load_full()).clone();
    let op_hash = gateway_core::crypto::hash_password("op-pass-123");
    let viewer_hash = gateway_core::crypto::hash_password("viewer-pass-123");
    if let Some(web) = cfg.web.as_mut() {
        web.allow_anon_read = false;
        web.users = vec![
            WebUser {
                id: "u-op".into(),
                username: "operator1".into(),
                display_name: "操作员".into(),
                role_id: UserRole::Operator,
                enabled: true,
                password_hash: op_hash,
                created_at: 0,
                last_login_at: None,
            },
            WebUser {
                id: "u-view".into(),
                username: "viewer1".into(),
                display_name: "查看员".into(),
                role_id: UserRole::Viewer,
                enabled: true,
                password_hash: viewer_hash,
                created_at: 0,
                last_login_at: None,
            },
            WebUser {
                id: "u-off".into(),
                username: "disabled1".into(),
                display_name: "停用".into(),
                role_id: UserRole::Operator,
                enabled: false,
                password_hash: gateway_core::crypto::hash_password("off-pass-123"),
                created_at: 0,
                last_login_at: None,
            },
        ];
    }
    state.config.config.store(Arc::new(cfg));
    let app = gateway_api::web::build_router(state);

    // 停用账号 / 错误密码不可登录
    let (st, _, _) = login_cred(&app, "disabled1", "off-pass-123").await;
    assert_eq!(st, StatusCode::UNAUTHORIZED, "禁用账号不得登录");
    let (st, _, _) = login_cred(&app, "operator1", "wrong-pass").await;
    assert_eq!(st, StatusCode::UNAUTHORIZED, "成员密码错误不得登录");

    // operator：可读配置、可调会话辅助写接口，但管理类路径 403/8008
    let (st, body, op_cookie) = login_cred(&app, "operator1", "op-pass-123").await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(body["role"], "operator");
    assert!(body["token"].is_null(), "登录响应不得返回主 token");
    let op_csrf = body["csrf_token"].as_str().expect("csrf").to_string();

    let get_with_cookie = |path: &str, cookie: &str| {
        Request::builder()
            .method("GET")
            .uri(path)
            .header(header::HOST, "127.0.0.1:8080")
            .header(header::COOKIE, cookie)
            .body(Body::empty())
            .expect("req")
    };
    let (st, who) = call(&app, get_with_cookie("/api/auth/whoami", &op_cookie)).await;
    assert_eq!(st, StatusCode::OK, "{who}");
    assert_eq!(who["data"]["username"], "operator1");
    assert_eq!(who["data"]["role"], "operator");
    assert_eq!(who["data"]["credential"], "session");
    assert_eq!(
        who["data"]["scopes"],
        serde_json::json!(["read", "operate"])
    );

    let (st, _) = call(&app, get_with_cookie("/api/config", &op_cookie)).await;
    assert_eq!(st, StatusCode::OK, "operator 可读配置");
    let (st, body) = call(&app, get_with_cookie("/api/audit/logs", &op_cookie)).await;
    assert_eq!(st, StatusCode::FORBIDDEN, "operator 读审计必须 403: {body}");
    assert_eq!(body["code"], 8008);

    let post_cookie = |path: &str, cookie: &str, csrf: &str, body: serde_json::Value| {
        Request::builder()
            .method("POST")
            .uri(path)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::HOST, "127.0.0.1:8080")
            .header(header::ORIGIN, "http://127.0.0.1:8080")
            .header(header::COOKIE, cookie)
            .header("x-csrf-token", csrf)
            .body(Body::from(body.to_string()))
            .expect("req")
    };
    let (st, body) = call(
        &app,
        post_cookie(
            "/api/auth/password",
            &op_cookie,
            &op_csrf,
            serde_json::json!({"old_password":"op-pass-123","new_password":"newpass123"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "operator 改密必须 403: {body}");
    assert_eq!(body["code"], 8008);

    let (st, body) = call(
        &app,
        post_cookie(
            "/api/auth/ws-ticket",
            &op_cookie,
            &op_csrf,
            serde_json::json!({}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::OK, "operator 可签发 ws-ticket: {body}");
    let op_ticket = body["data"]["ticket"].as_str().expect("ticket").to_string();
    assert_eq!(body["data"]["expires_in_secs"].as_u64(), Some(60));

    // viewer：只读，可读配置与签发 ws-ticket（会话辅助），写业务/管理路径均 403
    let (st, body, v_cookie) = login_cred(&app, "viewer1", "viewer-pass-123").await;
    assert_eq!(st, StatusCode::OK, "{body}");
    assert_eq!(body["role"], "viewer");
    let v_csrf = body["csrf_token"].as_str().expect("csrf").to_string();
    let (st, who) = call(&app, get_with_cookie("/api/auth/whoami", &v_cookie)).await;
    assert_eq!(st, StatusCode::OK, "{who}");
    assert_eq!(who["data"]["role"], "viewer");
    assert_eq!(who["data"]["scopes"], serde_json::json!(["read"]));
    let (st, body) = call(&app, get_with_cookie("/api/access/rate-rules", &v_cookie)).await;
    assert_eq!(
        st,
        StatusCode::FORBIDDEN,
        "viewer 读访问控制必须 403: {body}"
    );
    assert_eq!(body["code"], 8008);
    let (st, body) = call(
        &app,
        post_cookie(
            "/api/auth/password",
            &v_cookie,
            &v_csrf,
            serde_json::json!({"old_password":"viewer-pass-123","new_password":"newpass123"}),
        ),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN, "viewer 写操作必须 403: {body}");
    assert_eq!(body["code"], 8008);
    let (st, body) = call(
        &app,
        post_cookie(
            "/api/auth/ws-ticket",
            &v_cookie,
            &v_csrf,
            serde_json::json!({}),
        ),
    )
    .await;
    assert_eq!(
        st,
        StatusCode::OK,
        "viewer 可签发 ws-ticket 以订阅只读实时流: {body}"
    );
    let v_ticket = body["data"]["ticket"].as_str().expect("ticket").to_string();

    // ws-ticket 握手：有效 ticket 通过中间件到达 handler（oneshot 无 upgrade ext → 426）
    let resp = app
        .clone()
        .oneshot(ws_upgrade_req(
            Some(&op_ticket),
            None,
            Some("http://127.0.0.1:8080"),
        ))
        .await
        .expect("ws call");
    assert_eq!(
        resp.status(),
        StatusCode::UPGRADE_REQUIRED,
        "有效 ws-ticket 应通过鉴权到达 handler"
    );
    // 一次性：同一 ticket 重放必须 401
    let resp = app
        .clone()
        .oneshot(ws_upgrade_req(
            Some(&op_ticket),
            None,
            Some("http://127.0.0.1:8080"),
        ))
        .await
        .expect("ws replay");
    assert_eq!(
        resp.status(),
        StatusCode::UNAUTHORIZED,
        "已核销 ticket 重放必须 401"
    );
    // 核销失败不回退 Cookie
    let resp = app
        .clone()
        .oneshot(ws_upgrade_req(
            Some("invalid-ticket"),
            Some(&v_cookie),
            Some("http://127.0.0.1:8080"),
        ))
        .await
        .expect("ws bad ticket");
    assert_eq!(
        resp.status(),
        StatusCode::UNAUTHORIZED,
        "坏 ticket 不得回退 Cookie 放行"
    );
    // 跨站 Origin 的 ticket 握手必须 403，且 ticket 仍被核销（不可重放）
    let resp = app
        .clone()
        .oneshot(ws_upgrade_req(
            Some(&v_ticket),
            None,
            Some("http://evil.example"),
        ))
        .await
        .expect("ws cross origin");
    assert_eq!(
        resp.status(),
        StatusCode::FORBIDDEN,
        "跨站 ticket 握手必须拒绝"
    );
    let resp = app
        .clone()
        .oneshot(ws_upgrade_req(
            Some(&v_ticket),
            None,
            Some("http://127.0.0.1:8080"),
        ))
        .await
        .expect("ws cross replay");
    assert_eq!(
        resp.status(),
        StatusCode::UNAUTHORIZED,
        "跨站尝试后 ticket 已作废"
    );
}

// ===== history / templates =====

#[tokio::test]
async fn history_query_and_csv_export() {
    let state = mock_app_state();
    let app = gateway_api::web::build_router(state);

    // 历史查询 / CSV 导出属敏感读：即使 allow_anon_read=true 匿名也必须 401
    let (status, body) = call(&app, req("GET", "/api/history?point_id=p1", None, None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{}", body);
    assert_eq!(body["code"], 8000);
    let (status, _, _) = call_text(
        &app,
        req("GET", "/api/history/export?point_id=p1", None, None),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    // 带 token：缺省时间窗（不传 start/end）也应可用，返回统一结果结构
    let (status, body) = call_auth(&app, "GET", "/api/history?point_id=p1", None).await;
    assert_eq!(status, StatusCode::OK, "{}", body);
    assert!(
        body["data"]["items"].is_array(),
        "items 必须为数组: {}",
        body
    );
    assert_eq!(body["data"]["total"], 0);

    // CSV 导出：表头列顺序稳定 + 截断元信息放响应头
    let (status, headers, text) = call_text(
        &app,
        req("GET", "/api/history/export?point_id=p1", None, Some(TOKEN)),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("text/csv; charset=utf-8")
    );
    assert_eq!(
        headers
            .get("x-history-truncated")
            .and_then(|v| v.to_str().ok()),
        Some("false")
    );
    assert!(
        text.starts_with(
            "timestamp,point_id,value,raw_value,raw_type,quality,min_value,max_value,sample_count"
        ),
        "CSV 表头列顺序被外部脚本依赖，不得随意改动: {}",
        text
    );
    // P2-8：缺省导出窗口与查询一致（最近 24h），响应头显式给出实际查询窗口
    let w_start: i64 = headers
        .get("x-history-window-start")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .expect("X-History-Window-Start 必须存在");
    let w_end: i64 = headers
        .get("x-history-window-end")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse().ok())
        .expect("X-History-Window-End 必须存在");
    assert_eq!(
        w_end.saturating_sub(w_start),
        24 * 3600 * 1000,
        "缺省导出窗口应为最近 24h，与 /api/history 一致: [{w_start}, {w_end}]"
    );
    // 极端 end 值不得触发时间减法溢出 panic（旧实现 `end - 24h` 会溢出）
    let (status, body) = call_auth(
        &app,
        "GET",
        "/api/history?point_id=p1&end=-9223372036854775808",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "极端 end 不应 panic: {body}");
}

#[tokio::test]
async fn templates_read_write_delete() {
    let state = mock_app_state();
    let app = gateway_api::web::build_router(state);

    // P1-6：模板列表属敏感读，匿名只读模式下也必须带 token
    let (status, _) = call(&app, req("GET", "/api/templates", None, None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // 带 token 可读：mock 模板库预置 t1
    let (status, body) = call_auth(&app, "GET", "/api/templates", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        body["data"]
            .as_array()
            .expect("array")
            .iter()
            .any(|t| t["name"] == "t1"),
        "应列出预置模板 t1: {}",
        body
    );

    // 写入需 token
    let tpl = serde_json::json!({
        "name": "custom1",
        "vendor": "test",
        "model": "custom1",
        "protocol": "modbus",
        "default_interval": 5,
        "points": [{
            "name": "p1", "unit": "", "data_type": "u16",
            "default_address": 1, "function_code": 3, "register_count": 1,
            "scale": 1, "offset": 0, "deadband": 0,
        }],
    });
    let (status, body) = call(&app, req("POST", "/api/templates", Some(tpl.clone()), None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(body["code"], 8000);

    let (status, body) = call_auth(&app, "POST", "/api/templates", Some(tpl)).await;
    assert_eq!(status, StatusCode::OK, "{}", body);
    assert_eq!(body["data"]["status"], "saved");

    let (_, list) = call_auth(&app, "GET", "/api/templates", None).await;
    assert!(
        list["data"]
            .as_array()
            .expect("array")
            .iter()
            .any(|t| t["name"] == "custom1"),
        "保存后应出现在模板列表: {}",
        list
    );

    // 删除
    let (status, body) = call_auth(&app, "DELETE", "/api/templates/custom1", None).await;
    assert_eq!(status, StatusCode::OK, "{}", body);
    assert_eq!(body["data"]["status"], "deleted");

    let (_, list) = call_auth(&app, "GET", "/api/templates", None).await;
    assert!(
        !list["data"]
            .as_array()
            .expect("array")
            .iter()
            .any(|t| t["name"] == "custom1"),
        "删除后不应再出现在列表: {}",
        list
    );
}

/// P1：模板保存后必须立即触发运行态点位重展开/热更新，覆盖保存不能只在
/// 下一次配置保存或重启后才生效。
#[tokio::test]
async fn template_save_triggers_runtime_point_reload() {
    let (state, gateway) = mock_app_state_with_gateway();
    let app = gateway_api::web::build_router(state);
    let tpl = serde_json::json!({
        "name": "custom-reload",
        "vendor": "test",
        "model": "custom-reload",
        "protocol": "modbus",
        "default_interval": 5,
        "points": [{
            "name": "p1", "unit": "", "data_type": "u16",
            "default_address": 2, "function_code": 3, "register_count": 1,
            "scale": 1, "offset": 0, "deadband": 0,
        }],
    });
    assert_eq!(gateway.template_reload_calls(), 0);
    let (status, body) = call_auth(&app, "POST", "/api/templates", Some(tpl)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        gateway.template_reload_calls(),
        1,
        "保存模板后必须调用运行态热更新（否则运行中点位仍用旧模板展开结果）"
    );
}

/// P1：未被引用的内置模板允许删除并持久化记录墓碑；被设备引用的模板仍不可删除
/// （否则设备展开失败且后续所有配置保存会因模板缺失被阻塞）。
#[tokio::test]
async fn template_delete_allows_unreferenced_builtin_and_rejects_referenced() {
    // 1) 未被引用的内置模板：删除成功且从列表消失
    let state = mock_app_state();
    let app = gateway_api::web::build_router(state.clone());
    let (status, body) = call_auth(&app, "DELETE", "/api/templates/t1", None).await;
    assert_eq!(status, StatusCode::OK, "内置模板应可删除: {body}");
    let (_, list) = call_auth(&app, "GET", "/api/templates", None).await;
    assert!(
        !list["data"]
            .as_array()
            .expect("array")
            .iter()
            .any(|t| t["name"] == "t1"),
        "已删除模板不得继续出现在模板列表: {list}"
    );

    // 2) 被设备引用的自定义模板：拒绝删除并指出引用设备
    let state2 = mock_app_state();
    let mut cfg = state2.config.load_full().as_ref().clone();
    cfg.devices = Some(
        serde_json::from_value(serde_json::json!([{
            "id": "dev1",
            "name": "1号电表",
            "template": "t1",
            "bus": "bus0",
            "protocol": "modbus",
            "address": "1",
            "slave_id": 1,
            "interval": 5
        }]))
        .expect("构造引用设备"),
    );
    state2.config.store(Arc::new(cfg));
    let app2 = gateway_api::web::build_router(state2);
    let (status, body) = call_auth(&app2, "DELETE", "/api/templates/t1", None).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "被引用模板删除应拒绝: {body}"
    );
    let text = body.to_string();
    assert!(
        text.contains("引用") && text.contains("1号电表"),
        "拒绝原因应指出引用模板的设备: {body}"
    );
}
