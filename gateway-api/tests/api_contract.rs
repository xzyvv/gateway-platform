//! 前后端 API 契约测试
//!
//! 扫描当前无构建前端 `gateway-web/js/api-client.js` 中通过 `request` /
//! `requestText` / `requestBlob` 发起的 API 调用（含 WebSocket 路径），
//! 与后端 `gateway-api/src/web/mod.rs` + `gateway-api/src/web/api/**/routes.rs`
//! 注册的「方法 + 路径」对比，确保前端调用的每个接口在后端都有对应路由。
//!
//! 运行：`cargo test -p gateway-api --test api_contract`

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// 递归收集目录下匹配后缀的文件
fn collect_files(dir: &Path, suffix: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if !dir.exists() {
        return out;
    }
    for entry in walkdir(dir) {
        if entry.extension().and_then(|e| e.to_str()) == Some(suffix.trim_start_matches('.')) {
            out.push(entry);
        }
    }
    out
}

/// 简易递归目录遍历（不依赖 walkdir crate）
fn walkdir(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in rd.flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.extend(walkdir(&path));
        } else {
            out.push(path);
        }
    }
    out
}

/// 去掉文件末尾的 `#[cfg(test)]` 测试模块，避免把测试里的 Router 当成线上路由。
fn strip_cfg_test(content: &str) -> &str {
    match content.find("#[cfg(test)]") {
        Some(idx) => &content[..idx],
        None => content,
    }
}

/// 跳过字符串/字符字面量并返回闭合引号之后的位置。
fn skip_quoted(bytes: &[u8], start: usize, quote: u8) -> usize {
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' {
            i += 2;
            continue;
        }
        if bytes[i] == quote {
            return i + 1;
        }
        i += 1;
    }
    bytes.len()
}

/// 从 `open` 位置的左括号开始，找到配对的右括号下标（跳过引号内的括号）。
fn matching_paren(text: &str, open: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    if bytes.get(open) != Some(&b'(') {
        return None;
    }
    let mut depth = 0usize;
    let mut i = open;
    while i < bytes.len() {
        match bytes[i] {
            b'"' | b'\'' | b'`' => {
                i = skip_quoted(bytes, i, bytes[i]);
                continue;
            }
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// 解析 Rust 字符串字面量（`"..."` 或 `r#"..."#`），返回 (内容, 结束位置)。
fn parse_rust_string_literal(text: &str) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    if text[i..].starts_with("r#\"") {
        let start = i + 3;
        let end_rel = text[start..].find("\"#")?;
        let end = start + end_rel;
        return Some((text[start..end].to_string(), end + 2));
    }
    if bytes.get(i) != Some(&b'"') {
        return None;
    }
    i += 1;
    let mut out = Vec::new();
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => {
                i += 1;
                let ch = *bytes.get(i)?;
                out.push(match ch {
                    b'n' => b'\n',
                    b'r' => b'\r',
                    b't' => b'\t',
                    other => other,
                });
                i += 1;
            }
            b'"' => return Some((String::from_utf8_lossy(&out).into_owned(), i + 1)),
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    None
}

fn http_method_upper(word: &str) -> Option<&'static str> {
    match word {
        "get" => Some("GET"),
        "post" => Some("POST"),
        "put" => Some("PUT"),
        "patch" => Some("PATCH"),
        "delete" => Some("DELETE"),
        "head" => Some("HEAD"),
        "options" => Some("OPTIONS"),
        "any" => Some("ANY"),
        _ => None,
    }
}

/// 从 `.route(path, <method_router>)` 剩余部分提取方法名（支持 `put(a).delete(b)`）。
fn extract_http_methods(rest: &str) -> Vec<&'static str> {
    let bytes = rest.as_bytes();
    let mut methods = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if matches!(bytes[i], b'"' | b'\'' | b'`') {
            i = skip_quoted(bytes, i, bytes[i]);
            continue;
        }
        if bytes[i] == b'(' {
            if let Some(close) = matching_paren(rest, i) {
                i = close + 1;
                continue;
            }
            break;
        }
        if bytes[i].is_ascii_alphabetic() || bytes[i] == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &rest[start..i];
            let mut j = i;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'(' {
                if let Some(method) = http_method_upper(word) {
                    methods.push(method);
                }
                if let Some(close) = matching_paren(rest, j) {
                    i = close + 1;
                } else {
                    break;
                }
            }
            continue;
        }
        i += 1;
    }
    methods
}

/// 从后端路由源码提取所有 `(方法, 路径)`。
///
/// 使用括号配对而不是逐行匹配，因此支持 `.route(\n "/api/...", ...)` 多行写法。
fn extract_backend_routes(content: &str) -> Vec<(String, String)> {
    let text = strip_cfg_test(content);
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 6 <= bytes.len() {
        if bytes[i] == b'.' && text[i..].starts_with(".route") {
            let mut j = i + 6;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if bytes.get(j) == Some(&b'(') {
                if let Some(close) = matching_paren(text, j) {
                    let inner = &text[j + 1..close];
                    if let Some((path, after)) = parse_rust_string_literal(inner) {
                        for method in extract_http_methods(&inner[after..]) {
                            out.push((method.to_string(), path.clone()));
                        }
                    }
                    i = close + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

/// 解析 JS 字符串字面量（单/双引号），返回 (内容, 结束位置)。
fn parse_js_string_literal(text: &str) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let quote = *bytes.first()?;
    if quote != b'\'' && quote != b'"' {
        return None;
    }
    let mut i = 1;
    let mut out = Vec::new();
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => {
                i += 1;
                let ch = *bytes.get(i)?;
                out.push(match ch {
                    b'n' => b'\n',
                    b'r' => b'\r',
                    b't' => b'\t',
                    other => other,
                });
                i += 1;
            }
            b if b == quote => {
                return Some((String::from_utf8_lossy(&out).into_owned(), i + 1));
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    None
}

/// 按顶层分隔符拆分表达式（跳过字符串与括号嵌套）。
fn split_top_level(expr: &str, delimiter: u8) -> Vec<&str> {
    let bytes = expr.as_bytes();
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'"' | b'\'' | b'`' => {
                i = skip_quoted(bytes, i, bytes[i]);
                continue;
            }
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth = depth.saturating_sub(1),
            b if depth == 0 && b == delimiter => {
                parts.push(&expr[start..i]);
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    parts.push(&expr[start..]);
    parts
}

/// 将前端路径表达式（如 `'/devices/' + encodeURIComponent(id) + '/points' + query(...)`）
/// 归一化为后端路由形状（动态段用 `:p` 表示，query 参数忽略）。
fn parse_frontend_path_expr(expr: &str) -> Option<String> {
    let mut path = String::new();
    for raw_part in split_top_level(expr.trim(), b'+') {
        let part = raw_part.trim();
        if part.is_empty() {
            return None;
        }
        if let Some((lit, consumed)) = parse_js_string_literal(part) {
            if consumed == part.len() {
                path.push_str(&lit);
                continue;
            }
            return None;
        }
        if part.starts_with("encodeURIComponent(") {
            path.push_str(":p");
            continue;
        }
        if part.starts_with("query(") {
            // `+ query({...})` 只拼接 query string，不参与路由路径匹配
            break;
        }
        return None;
    }
    if !path.starts_with('/') {
        return None;
    }
    Some(format!("/api{path}"))
}

/// 从 api-client.js 提取所有 `(方法, 路径)` 调用，并返回无法解析的调用表达式。
fn extract_frontend_calls(content: &str) -> (Vec<(String, String)>, Vec<String>) {
    let mut calls = Vec::new();
    let mut errors = Vec::new();
    for marker in [".request(", ".requestText(", ".requestBlob("] {
        let mut search = 0usize;
        while let Some(rel) = content[search..].find(marker) {
            let open = search + rel + marker.len() - 1;
            let Some(close) = matching_paren(content, open) else {
                break;
            };
            let inner = &content[open + 1..close];
            let args = split_top_level(inner, b',');
            if args.len() >= 2 {
                let method = parse_js_string_literal(args[0].trim())
                    .map(|(m, _)| m)
                    .filter(|m| matches!(m.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE"));
                if let Some(method) = method {
                    match parse_frontend_path_expr(args[1]) {
                        Some(path) => calls.push((method, normalize_path(&path))),
                        None => errors.push(format!(
                            "{} {}({})",
                            method,
                            marker,
                            args[1].trim().replace('\n', " ")
                        )),
                    }
                }
            }
            search = close + 1;
        }
    }
    (calls, errors)
}

/// 提取 WebSocket 路径（api-client.js 通过 `u.pathname ... + '/realtime'` 构造）。
fn extract_frontend_ws_routes(content: &str) -> Vec<String> {
    let marker = "u.pathname.replace(/\\/+$/, '') + '";
    let mut out = Vec::new();
    let mut search = 0usize;
    while let Some(rel) = content[search..].find(marker) {
        let start = search + rel + marker.len();
        if let Some(end_rel) = content[start..].find('\'') {
            out.push(normalize_path(&format!(
                "/api{}",
                &content[start..start + end_rel]
            )));
            search = start + end_rel + 1;
        } else {
            break;
        }
    }
    out
}

fn is_param_segment(seg: &str) -> bool {
    seg.starts_with(':') || (seg.starts_with('{') && seg.ends_with('}'))
}

/// 归一化路径：去掉尾部斜杠，将 `{id}` / `:id` 等参数段统一替换为 `:p`。
fn normalize_path(path: &str) -> String {
    let mut trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() {
        trimmed = "/";
    }
    trimmed
        .split('/')
        .map(|seg| if is_param_segment(seg) { ":p" } else { seg })
        .collect::<Vec<_>>()
        .join("/")
}

#[test]
fn frontend_urls_match_backend_routes() {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("workspace root")
        .to_path_buf();

    // 1. 收集后端路由（web/api/**/routes.rs + web/mod.rs 的 health 路由）
    let backend_dir = workspace.join("gateway-api/src/web/api");
    let mut backend_files = collect_files(&backend_dir, "rs");
    backend_files.push(workspace.join("gateway-api/src/web/mod.rs"));
    let mut backend_routes: BTreeSet<(String, String)> = BTreeSet::new();
    for f in &backend_files {
        if f.file_name().and_then(|n| n.to_str()) != Some("routes.rs")
            && f.file_name().and_then(|n| n.to_str()) != Some("mod.rs")
        {
            continue;
        }
        if f.file_name().and_then(|n| n.to_str()) == Some("mod.rs")
            && f.parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                != Some("web")
        {
            continue;
        }
        let content = std::fs::read_to_string(f).unwrap_or_default();
        for (method, path) in extract_backend_routes(&content) {
            backend_routes.insert((method, normalize_path(&path)));
        }
    }
    assert!(
        backend_routes.len() >= 50,
        "后端路由解析结果异常偏少（{} 条），请检查 api_contract.rs 解析器",
        backend_routes.len()
    );

    // 2. 收集前端 API 调用（当前无构建工作台，调用集中在 gateway-web/js/api-client.js）
    let frontend_file = workspace.join("gateway-web/js/api-client.js");
    assert!(
        frontend_file.is_file(),
        "找不到前端 API 适配层：{frontend_file:?}"
    );
    let content = std::fs::read_to_string(&frontend_file).expect("读取 api-client.js");
    let (mut frontend_calls, errors) = extract_frontend_calls(&content);
    for ws_path in extract_frontend_ws_routes(&content) {
        frontend_calls.push(("GET".to_string(), ws_path));
    }
    assert!(
        errors.is_empty(),
        "无法解析前端请求路径（共 {} 处）：\n  {}",
        errors.len(),
        errors.join("\n  ")
    );
    assert!(
        frontend_calls.len() >= 30,
        "前端 API 调用解析结果异常偏少（{} 条），请检查 api_contract.rs 解析器",
        frontend_calls.len()
    );

    // 3. 校验「方法 + 路径」均在后端路由表中
    let frontend_routes: BTreeSet<(String, String)> = frontend_calls.into_iter().collect();
    let missing: Vec<String> = frontend_routes
        .iter()
        .filter(|pair| !backend_routes.contains(*pair))
        .map(|(method, path)| format!("{method} {path}"))
        .collect();

    assert!(
        missing.is_empty(),
        "前端调用的以下「方法 + URL」在后端路由中找不到匹配（共 {} 个）:\n  {}\n后端已注册路由（{} 个）:\n  {}",
        missing.len(),
        missing.join("\n  "),
        backend_routes.len(),
        backend_routes
            .iter()
            .map(|(method, path)| format!("{method} {path}"))
            .collect::<Vec<_>>()
            .join("\n  ")
    );
}

#[test]
fn parsers_cover_multiline_routes_and_dynamic_frontend_paths() {
    let routes = extract_backend_routes(
        r#"
        Router::new()
            .route(
                "/api/foo/:id",
                put(update).delete(remove),
            )
            .route("/api/bar", post(create));
        "#,
    );
    assert!(routes.contains(&("PUT".to_string(), "/api/foo/:id".to_string())));
    assert!(routes.contains(&("DELETE".to_string(), "/api/foo/:id".to_string())));
    assert!(routes.contains(&("POST".to_string(), "/api/bar".to_string())));

    let (calls, errors) = extract_frontend_calls(
        r#"
        this.request('GET', '/foo/' + encodeURIComponent(id) + '/bar' + query({ a: 1 }));
        this.requestBlob("POST", '/baz');
        "#,
    );
    assert!(errors.is_empty(), "{errors:?}");
    assert!(calls.contains(&("GET".to_string(), normalize_path("/api/foo/:p/bar"))));
    assert!(calls.contains(&("POST".to_string(), normalize_path("/api/baz"))));
}
