//! Which page may talk to the engine, and the mark of a refusal that sent nothing.
use crate::{App, runtime_router};
use axum::extract::{Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

#[derive(serde::Deserialize)]
pub(super) struct ShortcutQuery {
    #[serde(rename = "homeShortcut")]
    pub(super) id: String,
}

pub(super) fn valid_shortcut_query(uri: &axum::http::Uri) -> bool {
    // Parse form-encoded query parameters independently, just like URLSearchParams
    // in the Hub. Serde rejects missing or duplicate homeShortcut fields.
    // Other fields (including shortcutParent for resize messages) never grant
    // framing permission: frame-ancestors is derived only from server configuration.
    Query::<ShortcutQuery>::try_from_uri(uri).is_ok_and(|Query(query)| {
        let id = query.id;
        !id.is_empty()
            && id.len() <= 96
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b':'))
    })
}

/// An answer that proves nothing was sent to a device: it is given before any handler ran.
/// A page may say "not sent" only when the answer carries this mark. See
/// `shared/ui/react/device-client.ts`.
pub(super) fn refused_before_dispatch(status: StatusCode) -> Response {
    let mut response = status.into_response();
    response.headers_mut().insert(
        axum::http::HeaderName::from_static("x-homehub-dispatch"),
        HeaderValue::from_static("none"),
    );
    response
}

/// Statuses a handler returns for a request it refused. The device-write handler this guards
/// answers only with `Ok` once it has sent anything, so any of these means nothing was sent.
pub(super) async fn mark_native_write_refusals(mut response: Response) -> Response {
    if matches!(
        response.status().as_u16(),
        400 | 401 | 403 | 404 | 405 | 409 | 413 | 415 | 422 | 429
    ) {
        response.headers_mut().insert(
            axum::http::HeaderName::from_static("x-homehub-dispatch"),
            HeaderValue::from_static("none"),
        );
    }
    response
}

pub(super) async fn protected(State(app): State<App>, req: Request, next: Next) -> Response {
    let headers = req.headers();
    let host = header_str(headers, header::HOST);
    let origin = header_str(headers, header::ORIGIN);
    let site = headers
        .get("sec-fetch-site")
        .and_then(|value| value.to_str().ok());
    let expected_origin = format!("http://{}", app.addr);
    if host != Some(app.addr.as_str())
        || origin.is_some_and(|value| value != expected_origin)
        || site == Some("cross-site")
    {
        return refused_before_dispatch(StatusCode::FORBIDDEN);
    }
    if req.uri().path().starts_with("/internal/")
        && app.replica_token.as_deref().is_none_or(|token| {
            header_str(
                headers,
                axum::http::HeaderName::from_static("x-homehub-replica"),
            ) != Some(token)
        })
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if req.uri().path().starts_with("/api/") && req.uri().path() != "/api/v1/session" {
        let authenticated = header_str(headers, header::COOKIE).is_some_and(|cookies| {
            let expected = format!("dreame_local={}", app.cookie);
            cookies.split(';').any(|cookie| cookie.trim() == expected)
        });
        if !authenticated {
            return refused_before_dispatch(StatusCode::UNAUTHORIZED);
        }
        // Coordination is a device-write policy, not an HTTP method policy.
        // The physical-write handlers enforce it under their command gate.
        // Local selection, account recovery and receipt review are not writes
        // to a robot and must remain reachable when coordination is enabled.
        if req.method() != Method::GET
            && (origin != Some(&expected_origin)
                || headers
                    .get("x-dreame-csrf")
                    .and_then(|value| value.to_str().ok())
                    != Some(&app.csrf))
        {
            return refused_before_dispatch(StatusCode::FORBIDDEN);
        }
    }
    if let Err(rejection) = runtime_router::validate_scope(&app, &req) {
        let mut response = rejection.into_response();
        response.headers_mut().insert(
            axum::http::HeaderName::from_static("x-homehub-dispatch"),
            HeaderValue::from_static("none"),
        );
        return response;
    }
    // Only the exact local Hub can embed a dedicated shortcut navigation.
    let shortcut = req.method() == Method::GET
        && req.uri().path() == "/"
        && site == Some("same-site")
        && header_str(
            headers,
            axum::http::HeaderName::from_static("sec-fetch-dest"),
        ) == Some("iframe")
        && valid_shortcut_query(req.uri());
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if !shortcut {
        headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    }
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    let ancestor = if shortcut {
        let port = std::env::var("HOMEHUB_HOME_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|port| *port >= 1024)
            .unwrap_or(38732);
        format!("http://127.0.0.1:{port}")
    } else {
        "'none'".to_owned()
    };
    let policy = format!(
        "default-src 'self'; base-uri 'none'; frame-ancestors {ancestor}; form-action 'self'; object-src 'none'; style-src 'self'"
    );
    #[expect(
        clippy::expect_used,
        reason = "the only variable part is a port number"
    )]
    let policy = HeaderValue::from_str(&policy).expect("validated local frame policy");
    headers.insert(header::CONTENT_SECURITY_POLICY, policy);
    headers
        .entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    response
}

pub(super) fn header_str(headers: &HeaderMap, key: axum::http::HeaderName) -> Option<&str> {
    headers.get(key).and_then(|value| value.to_str().ok())
}
