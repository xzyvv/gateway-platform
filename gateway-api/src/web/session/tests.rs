use super::*;
use axum::http::{HeaderName, HeaderValue};

fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
    let mut h = HeaderMap::new();
    for (k, v) in pairs {
        h.insert(
            HeaderName::from_bytes(k.as_bytes()).expect("name"),
            HeaderValue::from_str(v).expect("value"),
        );
    }
    h
}

fn gen_of(info: &SessionInfo) -> String {
    info.generation.clone()
}

#[test]
fn session_lifecycle_and_generation_binding() {
    let store = SessionStore::default();
    let (sid, info) = store.create("admin", UserRole::Admin, "gen-1", SESSION_IDLE, SESSION_ABS);
    assert_eq!(info.role, UserRole::Admin);
    assert!(store
        .lookup(&sid, SESSION_IDLE, SESSION_ABS, |_| Some("gen-1".into()))
        .is_some());
    assert!(
        store
            .lookup(&sid, SESSION_IDLE, SESSION_ABS, |_| Some("gen-2".into()))
            .is_none(),
        "代际变化必须失效"
    );
    // 失效后条目被清除
    assert_eq!(store.len(), 0);
    let (sid2, _) = store.create("admin", UserRole::Admin, "gen-1", SESSION_IDLE, SESSION_ABS);
    assert_eq!(store.len(), 1);
    store.remove(&sid2);
    assert_eq!(store.len(), 0);
}

#[test]
fn session_ttl_is_configurable_and_enforced() {
    let store = SessionStore::default();
    let (sid, _) = store.create(
        "viewer1",
        UserRole::Viewer,
        "gen-1",
        Duration::from_secs(60),
        Duration::from_secs(300),
    );
    // 把条目时间回拨，模拟超过空闲/绝对 TTL
    {
        let mut g = store.inner.write();
        let e = g.values_mut().next().expect("entry");
        e.last_seen = now_secs().saturating_sub(61);
    }
    assert!(
        store
            .lookup(
                &sid,
                Duration::from_secs(60),
                Duration::from_secs(300),
                |_| Some("gen-1".into())
            )
            .is_none(),
        "超过空闲 TTL 必须失效"
    );
    let (sid2, _) = store.create(
        "viewer1",
        UserRole::Viewer,
        "gen-1",
        Duration::from_secs(3600),
        Duration::from_secs(300),
    );
    assert_eq!(store.len(), 1);
    {
        let mut g = store.inner.write();
        let e = g.get_mut(&hash_sid(&sid2)).expect("entry");
        e.created_at = now_secs().saturating_sub(301);
        e.last_seen = now_secs();
    }
    assert!(
        store
            .lookup(
                &sid2,
                Duration::from_secs(3600),
                Duration::from_secs(300),
                |_| Some("gen-1".into())
            )
            .is_none(),
        "超过绝对 TTL 必须失效"
    );
    let _ = gen_of;
}

#[test]
fn session_persistence_roundtrip_hides_plaintext_sid() {
    let dir = std::env::temp_dir().join(format!(
        "gw-session-test-{}-{}",
        std::process::id(),
        now_secs()
    ));
    let file = dir.join("sessions.json");
    let store = SessionStore::with_persistence(file.clone(), SESSION_IDLE, SESSION_ABS);
    let (sid, info) = store.create(
        "operator1",
        UserRole::Operator,
        "gen-9",
        SESSION_IDLE,
        SESSION_ABS,
    );
    // 落盘已改为后台去抖线程，测试需显式等待本次请求写完
    store.flush_persist();
    let raw = std::fs::read_to_string(&file).expect("persist file");
    assert!(
        !raw.contains(&sid),
        "持久化文件不得包含明文 sid（只能存 SHA-256 键）"
    );
    assert!(raw.contains("operator1"));
    // 重启模拟：新实例从文件加载后原 sid 仍可校验
    let reloaded = SessionStore::with_persistence(file.clone(), SESSION_IDLE, SESSION_ABS);
    let got = reloaded
        .lookup(&sid, SESSION_IDLE, SESSION_ABS, |_| Some("gen-9".into()))
        .expect("persisted session");
    assert_eq!(got.username, info.username);
    assert_eq!(got.role, UserRole::Operator);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn prune_expired_cleans_sessions_tickets_and_persisted_file() {
    let dir = std::env::temp_dir().join(format!(
        "gw-session-prune-test-{}-{}",
        std::process::id(),
        now_secs()
    ));
    let file = dir.join("sessions.json");
    let store = SessionStore::with_persistence(file.clone(), SESSION_IDLE, SESSION_ABS);
    let (_sid_active, active) = store.create(
        "active1",
        UserRole::Admin,
        "gen-a",
        SESSION_IDLE,
        SESSION_ABS,
    );
    let (_sid_stale, stale) = store.create(
        "stale1",
        UserRole::Viewer,
        "gen-s",
        SESSION_IDLE,
        SESSION_ABS,
    );
    // 把 stale1 会话置为已过期（空闲超时）
    {
        let mut g = store.inner.write();
        for e in g.values_mut() {
            if e.info.username == "stale1" {
                e.last_seen = now_secs().saturating_sub(SESSION_IDLE.as_secs() + 1);
            }
        }
    }
    // 签发一个 ticket 后将其置为过期
    let (_ticket, _) = store.issue_ticket(&active.username, active.role, &active.generation);
    {
        let mut g = store.tickets.write();
        for t in g.values_mut() {
            t.expires_at = now_secs().saturating_sub(1);
        }
    }
    assert_eq!(store.len(), 2);
    assert_eq!(store.ticket_len(), 1);
    let removed = store.prune_expired(SESSION_IDLE, SESSION_ABS);
    assert_eq!(removed, 1, "应只清理 1 个过期会话");
    assert_eq!(store.len(), 1, "有效会话必须保留");
    assert_eq!(store.ticket_len(), 0, "过期 ticket 必须清理");
    assert_eq!(
        store.inner.read().values().next().unwrap().info.username,
        "active1"
    );
    store.flush_persist();
    let raw = std::fs::read_to_string(&file).expect("persist file");
    assert!(raw.contains("active1"), "有效会话应仍在持久化文件中");
    assert!(!raw.contains("stale1"), "过期会话应已从持久化文件裁剪");
    let _ = stale;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&file).expect("meta").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "sessions.json 权限应为 0600，实际 {mode:o}");
    }
    let _ = std::fs::remove_dir_all(&dir);
}

/// 热路径（create/lookup/remove）不得等待磁盘落盘：暂停后台写线程时，
/// 会话变更仍应立即返回，状态标记为待落盘且文件尚未写入；恢复后最终落盘。
#[test]
fn request_path_persist_does_not_block_on_disk_io() {
    let dir = std::env::temp_dir().join(format!(
        "gw-session-async-test-{}-{}",
        std::process::id(),
        now_secs()
    ));
    let file = dir.join("sessions.json");
    let store = SessionStore::with_persistence(file.clone(), SESSION_IDLE, SESSION_ABS);
    store.pause_persist(true);

    let (sid, _) = store.create(
        "async1",
        UserRole::Admin,
        "gen-1",
        SESSION_IDLE,
        SESSION_ABS,
    );
    // 后台落盘被暂停：create 仍立即返回，且仍有未完成落盘
    assert!(
        store.persist_pending(),
        "create 应只登记异步落盘请求，而不是同步写完"
    );
    assert!(!file.exists(), "请求路径不应同步创建/写入持久化文件");
    // lookup 刷新 last_seen 的路径同样不阻塞
    assert!(store
        .lookup(&sid, SESSION_IDLE, SESSION_ABS, |_| Some("gen-1".into()))
        .is_some());

    // 恢复后台线程：最后一次状态必须最终落盘
    store.pause_persist(false);
    store.flush_persist();
    let raw = std::fs::read_to_string(&file).expect("persist file");
    assert!(raw.contains("async1"));
    assert!(!store.persist_pending());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn ws_ticket_is_single_use_and_expires() {
    let store = SessionStore::default();
    let (_, info) = store.create("admin", UserRole::Admin, "gen-1", SESSION_IDLE, SESSION_ABS);
    let (ticket, ttl) = store.issue_ticket(&info.username, info.role, &info.generation);
    assert_eq!(ttl, 60);
    assert_eq!(store.ticket_len(), 1);
    let redeemed = store.redeem_ticket(&ticket).expect("first redeem");
    assert_eq!(redeemed.username, "admin");
    assert_eq!(redeemed.generation, "gen-1");
    assert!(
        store.redeem_ticket(&ticket).is_none(),
        "ticket 只能使用一次"
    );
    assert_eq!(store.ticket_len(), 0);
    // 过期 ticket 无法核销
    let (ticket2, _) = store.issue_ticket(&info.username, info.role, &info.generation);
    {
        let mut g = store.tickets.write();
        for t in g.values_mut() {
            t.expires_at = now_secs().saturating_sub(1);
        }
    }
    assert!(
        store.redeem_ticket(&ticket2).is_none(),
        "过期 ticket 必须拒绝"
    );
}

#[test]
fn expected_generation_binds_user_role_and_enabled() {
    let mut web = WebConfig {
        username: "admin".into(),
        password_hash: "hash-admin".into(),
        ..Default::default()
    };
    web.users = vec![WebUser {
        id: "u1".into(),
        username: "op1".into(),
        display_name: "Op".into(),
        role_id: UserRole::Operator,
        enabled: true,
        password_hash: "hash-op1".into(),
        created_at: 0,
        last_login_at: None,
    }];
    let gen = expected_generation_for(Some(&web), "tok", "op1", UserRole::Operator)
        .expect("operator generation");
    assert_eq!(
        expected_generation_for(Some(&web), "tok", "op1", UserRole::Operator).as_deref(),
        Some(gen.as_str())
    );
    assert!(
        expected_generation_for(Some(&web), "tok", "op1", UserRole::Viewer).is_none(),
        "角色不符必须拒绝"
    );
    web.users[0].enabled = false;
    assert!(
        expected_generation_for(Some(&web), "tok", "op1", UserRole::Operator).is_none(),
        "禁用账号必须失效"
    );
    web.users[0].enabled = true;
    web.users[0].role_id = UserRole::Viewer;
    assert_ne!(
        expected_generation_for(Some(&web), "tok", "op1", UserRole::Viewer),
        Some(gen),
        "改角色后旧代际必须失效"
    );
    // 主账号始终为 admin
    assert!(expected_generation_for(Some(&web), "tok", "admin", UserRole::Admin).is_some());
    assert!(expected_generation_for(Some(&web), "tok", "admin", UserRole::Viewer).is_none());
}

#[test]
fn policy_reads_config_and_cookie_secure_override() {
    let mut web = WebConfig {
        session_idle_secs: 120,
        session_abs_secs: 600,
        ..WebConfig::default()
    };
    let p = SessionPolicy::from_web(Some(&web));
    assert_eq!(p.idle, Duration::from_secs(120));
    assert_eq!(p.abs, Duration::from_secs(600));
    assert!(!p.cookie_secure(&headers(&[]), None));
    web.cookie_secure = Some(true);
    let p = SessionPolicy::from_web(Some(&web));
    assert!(
        p.cookie_secure(&headers(&[]), None),
        "显式 true 必须加 Secure"
    );
    web.cookie_secure = Some(false);
    let p = SessionPolicy::from_web(Some(&web));
    assert!(
        !p.cookie_secure(
            &headers(&[("x-forwarded-proto", "https")]),
            Some("127.0.0.1".parse().unwrap())
        ),
        "显式 false 不得加 Secure"
    );
}

#[test]
fn cookie_parsing_and_rendering() {
    let h = headers(&[("cookie", "a=1; gw_session=abc123; b=2")]);
    assert_eq!(session_cookie(&h).as_deref(), Some("abc123"));
    let h2 = headers(&[("cookie", "a=1")]);
    assert!(session_cookie(&h2).is_none());
    let v = session_cookie_header("abc", 600, true);
    let s = v.to_str().expect("ascii");
    assert!(s.contains("HttpOnly"));
    assert!(s.contains("SameSite=Lax"));
    assert!(s.contains("Path=/"));
    assert!(s.contains("Max-Age=600"));
    assert!(s.contains("Secure"));
    let clear = clear_cookie_header(false)
        .to_str()
        .expect("ascii")
        .to_string();
    assert!(clear.contains("Max-Age=0"));
    assert!(!clear.contains("Secure"));
}

#[test]
fn origin_check_accepts_same_origin_and_rejects_cross_site() {
    let cors = Some(vec!["https://console.example.com".to_string()]);
    // 同源
    assert!(origin_matches_host(
        &headers(&[
            ("host", "127.0.0.1:8080"),
            ("origin", "http://127.0.0.1:8080")
        ]),
        &None
    ));
    // 跨站拒绝
    assert!(!origin_matches_host(
        &headers(&[
            ("host", "127.0.0.1:8080"),
            ("origin", "http://evil.example")
        ]),
        &None
    ));
    // 白名单放行
    assert!(origin_matches_host(
        &headers(&[
            ("host", "127.0.0.1:8080"),
            ("origin", "https://console.example.com")
        ]),
        &cors
    ));
    // Origin: null 拒绝
    assert!(!origin_matches_host(
        &headers(&[("host", "127.0.0.1:8080"), ("origin", "null")]),
        &None
    ));
    // Referer 同源放行
    assert!(origin_matches_host(
        &headers(&[
            ("host", "127.0.0.1:8080"),
            ("referer", "http://127.0.0.1:8080/workbench-ui.html")
        ]),
        &None
    ));
    // 均缺失（非浏览器）放行
    assert!(origin_matches_host(
        &headers(&[("host", "127.0.0.1:8080")]),
        &None
    ));
}

#[test]
fn secure_cookie_only_trusted_on_loopback_proxy() {
    let h = headers(&[("x-forwarded-proto", "https")]);
    assert!(request_is_secure(
        &h,
        Some("127.0.0.1".parse().expect("ip"))
    ));
    assert!(!request_is_secure(
        &h,
        Some("192.168.1.50".parse().expect("ip"))
    ));
    assert!(!request_is_secure(
        &headers(&[]),
        Some("127.0.0.1".parse().expect("ip"))
    ));
}
