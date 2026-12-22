//! 安全响应头中间件（CSP / 防点击劫持 / MIME 嗅探 / Referrer / 权限策略）。
//!
//! 对所有响应统一下发。CSP 分两套：
//! - 工作台（`gateway-web/workbench-ui.html`）：`script-src 'self'`（0 内联脚本 /
//!   0 内联事件属性 / 无动态脚本）；`style-src 'self'` + `style-src-elem 'self'` +
//!   `style-src-attr 'none'` 完全禁止内联样式属性与内联 `<style>`（动态宽度/颜色
//!   由 JS 通过 CSSOM 赋值，属 CSP 允许的 DOM API）。
//! - 嵌入式兜底页（`builtin_ui.html`，无脚本、含一个内联 `<style>`）：通过响应标记
//!   `x-gateway-embedded-ui` 识别后放宽 style 并禁用脚本。

use axum::{
    extract::Request,
    http::{HeaderName, HeaderValue},
    middleware::Next,
    response::Response,
};

/// 工作台页面 CSP（`script-src 'self'` + `style-src-attr 'none'`，零内联脚本/样式）。
pub(crate) const CSP_WORKBENCH: &str = "default-src 'self'; \
script-src 'self'; \
style-src 'self'; \
style-src-elem 'self'; \
style-src-attr 'none'; \
img-src 'self' data: blob:; \
font-src 'self'; \
connect-src 'self'; \
object-src 'none'; \
base-uri 'none'; \
frame-ancestors 'none'; \
form-action 'self'";

/// 嵌入式兜底页 CSP（无脚本、仅内联 `<style>`）。
const CSP_EMBEDDED: &str = "default-src 'self'; \
script-src 'none'; \
style-src 'unsafe-inline'; \
img-src 'self' data:; \
base-uri 'none'; \
frame-ancestors 'none'; \
form-action 'self'";

/// 嵌入兜底页响应标记：中间件识别后移除，不下发给客户端。
pub(crate) const EMBEDDED_UI_MARKER: &str = "x-gateway-embedded-ui";

const X_CONTENT_TYPE_OPTIONS: HeaderName = HeaderName::from_static("x-content-type-options");
const X_FRAME_OPTIONS: HeaderName = HeaderName::from_static("x-frame-options");
const REFERRER_POLICY: HeaderName = HeaderName::from_static("referrer-policy");
const PERMISSIONS_POLICY: HeaderName = HeaderName::from_static("permissions-policy");
const COOP: HeaderName = HeaderName::from_static("cross-origin-opener-policy");
const CORP: HeaderName = HeaderName::from_static("cross-origin-resource-policy");
const CSP: HeaderName = HeaderName::from_static("content-security-policy");
const MARKER: HeaderName = HeaderName::from_static(EMBEDDED_UI_MARKER);

/// 统一安全响应头中间件。HSTS 不在此处下发（网关本身为明文 HTTP，
/// 需由 HTTPS 终止反代设置 `Strict-Transport-Security`）。
pub(crate) async fn security_headers(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    let embedded = res.headers_mut().remove(MARKER).is_some();
    let headers = res.headers_mut();
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(
        PERMISSIONS_POLICY,
        HeaderValue::from_static("geolocation=(), microphone=(), camera=()"),
    );
    headers.insert(COOP, HeaderValue::from_static("same-origin"));
    headers.insert(CORP, HeaderValue::from_static("same-origin"));
    headers.insert(
        CSP,
        HeaderValue::from_static(if embedded {
            CSP_EMBEDDED
        } else {
            CSP_WORKBENCH
        }),
    );
    res
}

/// 嵌入式兜底页响应标记（供 `embedded_html_response` 使用，中间件会移除）。
pub(crate) fn mark_embedded_ui(mut res: Response) -> Response {
    res.headers_mut()
        .insert(MARKER, HeaderValue::from_static("1"));
    res
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request, routing::get, Router};
    use tower::ServiceExt;

    fn app() -> Router {
        Router::new()
            .route("/", get(|| async { "ok" }))
            .route(
                "/embedded",
                get(|| async { mark_embedded_ui(Response::new(Body::from("<html></html>"))) }),
            )
            .layer(axum::middleware::from_fn(security_headers))
    }

    #[tokio::test]
    async fn workbench_response_gets_strict_csp_and_security_headers() {
        let res = app()
            .oneshot(Request::builder().uri("/").body(Body::empty()).unwrap())
            .await
            .unwrap();
        let h = res.headers();
        let csp = h.get("content-security-policy").unwrap().to_str().unwrap();
        assert!(csp.contains("script-src 'self'"), "csp={csp}");
        assert!(!csp.contains("script-src 'self' 'unsafe-inline'"));
        assert!(csp.contains("style-src 'self'"), "csp={csp}");
        assert!(csp.contains("style-src-attr 'none'"), "csp={csp}");
        assert!(
            !csp.contains("style-src 'self' 'unsafe-inline'"),
            "csp={csp}"
        );
        assert!(csp.contains("object-src 'none'"), "csp={csp}");
        assert!(csp.contains("frame-ancestors 'none'"), "csp={csp}");
        assert!(csp.contains("base-uri 'none'"), "csp={csp}");
        assert_eq!(h.get("x-content-type-options").unwrap(), "nosniff");
        assert_eq!(h.get("x-frame-options").unwrap(), "DENY");
        assert_eq!(h.get("referrer-policy").unwrap(), "no-referrer");
        assert_eq!(h.get("cross-origin-opener-policy").unwrap(), "same-origin");
        assert!(h.get("x-gateway-embedded-ui").is_none());
    }

    #[tokio::test]
    async fn embedded_fallback_gets_relaxed_style_and_no_script_csp() {
        let res = app()
            .oneshot(
                Request::builder()
                    .uri("/embedded")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let h = res.headers();
        let csp = h.get("content-security-policy").unwrap().to_str().unwrap();
        assert!(csp.contains("script-src 'none'"), "csp={csp}");
        assert!(csp.contains("style-src 'unsafe-inline'"), "csp={csp}");
        assert!(h.get("x-gateway-embedded-ui").is_none(), "内部标记不得下发");
    }
}
