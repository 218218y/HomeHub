//! One line for every action, in the format of docs/activity-log.md.
//!
//! Platform reads the lines from standard output, adds the time and the component, and owns the
//! only file. A line holds fixed names, codes and identifiers, never the text of an error.

use axum::extract::Request;
use axum::http::{HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use serde_json::json;
use std::io::Write;
use std::sync::LazyLock;
use std::time::Instant;
use uuid::Uuid;

const HEADER: &str = "x-homehub-request";
static ENABLED: LazyLock<bool> =
    LazyLock::new(|| std::env::var("HOMEHUB_LOG").as_deref() == Ok("1"));

tokio::task_local! {
    static REQUEST: Uuid;
}

#[derive(Clone, Copy)]
pub(super) enum Level {
    Info,
    Warn,
    Error,
}

impl Level {
    fn name(self) -> &'static str {
        match self {
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
        }
    }
}

fn line(
    level: Level,
    action: &str,
    code: &str,
    request: Option<Uuid>,
    run: Option<Uuid>,
    ms: Option<u128>,
) -> String {
    let mut entry = json!({ "level": level.name(), "action": action, "code": code });
    if let Some(request) = request {
        entry["request"] = json!(request.simple().to_string());
    }
    if let Some(run) = run {
        entry["run"] = json!(run.simple().to_string());
    }
    if let Some(ms) = ms.and_then(|ms| u64::try_from(ms).ok()) {
        entry["ms"] = json!(ms);
    }
    format!("homehub-log {entry}\n")
}

fn write(text: &str) {
    if *ENABLED {
        // The log is never a reason to stop: without a reader the line is lost. `println!`
        // would panic there.
        let _ = std::io::stdout().lock().write_all(text.as_bytes());
    }
}

/// An action inside the engine. The request that led to it is added when there is one.
pub(super) fn record(level: Level, action: &str, code: &str, run: Option<Uuid>) {
    let request = REQUEST.try_with(|id| *id).ok();
    write(&line(level, action, code, request, run, None));
}

/// A failure that the engine carries on from.
pub(super) fn failed(action: &str, error: &(dyn std::error::Error + 'static)) {
    let kind = std::iter::successors(Some(error), |error| error.source())
        .find_map(|error| error.downcast_ref::<std::io::Error>())
        .map_or_else(|| "failed".into(), |error| format!("{:?}", error.kind()));
    record(Level::Error, action, &kind, None);
}

fn route_name(path: &str) -> String {
    let word = |part: &str| {
        let version =
            part.len() == 2 && part.starts_with('v') && part.as_bytes()[1].is_ascii_digit();
        let plain = part.len() <= 60
            && part.split('-').all(|part| {
                !part.is_empty() && part.len() <= 24 && part.bytes().all(|b| b.is_ascii_lowercase())
            });
        part.is_empty() || version || plain
    };
    let mut name = String::new();
    for part in path.split('/').skip(1).take(10) {
        name.push('/');
        name.push_str(if word(part) { part } else { ":id" });
    }
    name.truncate(100);
    name
}

/// The outermost layer. An action, unlike a read, gets one line and an ID: the one that the
/// gateway or the Hub gave it, or a new one.
pub(super) async fn observe(req: Request, next: Next) -> Response {
    if matches!(*req.method(), Method::GET | Method::HEAD | Method::OPTIONS) {
        return next.run(req).await;
    }
    let request = req
        .headers()
        .get(HEADER)
        .and_then(|value| value.to_str().ok())
        .filter(|value| value.len() == 32)
        .and_then(|value| Uuid::try_parse(value).ok())
        .unwrap_or_else(Uuid::new_v4);
    // Platform's own coordination asks many times a minute, and a conversation sends its sound many times
    // a second. Only their failures are of interest.
    let routine = ["/internal/", "/api/v1/camera/talk/"]
        .iter()
        .any(|path| req.uri().path().starts_with(path));
    let action = format!("{} {}", req.method(), route_name(req.uri().path()));
    let started = Instant::now();
    let mut response = REQUEST.scope(request, next.run(req)).await;
    if let Ok(value) = HeaderValue::from_str(&request.simple().to_string()) {
        response.headers_mut().insert(HEADER, value);
    }
    let status = response.status();
    let level = if status.is_server_error() {
        Level::Error
    } else if status.is_client_error() {
        Level::Warn
    } else {
        Level::Info
    };
    let code = format!("http{}", StatusCode::as_u16(&status));
    let ms = started.elapsed().as_millis();
    if !routine || !matches!(level, Level::Info) {
        write(&line(level, &action, &code, Some(request), None, Some(ms)));
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    // The same cases run against the Node and the Python writers.
    const CASES: &str = include_str!("../../../../../tests/fixtures/activity-routes.json");

    #[test]
    fn route_names_match_the_shared_cases() {
        let cases: Vec<(String, String)> = serde_json::from_str(CASES).unwrap();
        for (path, name) in cases {
            assert_eq!(route_name(&path), name, "{path}");
        }
    }

    #[test]
    fn a_line_holds_the_shared_fields() {
        let (request, run) = (Uuid::new_v4(), Uuid::new_v4());
        let text = line(
            Level::Warn,
            "command",
            "Partial",
            Some(request),
            Some(run),
            Some(12),
        );
        let entry: Value =
            serde_json::from_str(text.strip_prefix("homehub-log ").unwrap().trim_end()).unwrap();
        assert_eq!(
            entry,
            json!({ "level": "warn", "action": "command", "code": "Partial", "ms": 12,
                "request": request.simple().to_string(), "run": run.simple().to_string() })
        );
        assert!(text.ends_with('\n') && !text.trim_end().contains('\n'));
    }

    #[tokio::test]
    async fn an_action_keeps_the_given_id_and_a_read_has_none() {
        use axum::{Router, body::Body, routing::get};
        use tower::ServiceExt;
        async fn inside() -> String {
            REQUEST
                .try_with(|id| id.simple().to_string())
                .unwrap_or_default()
        }
        let app = Router::new()
            .route("/x", get(inside).post(inside))
            .layer(axum::middleware::from_fn(observe));
        let given = "0123456789abcdef0123456789abcdef";
        for (method, header, kept) in [
            ("POST", given, true),
            ("POST", "not an id", false),
            ("GET", given, false),
        ] {
            let request = Request::builder()
                .method(method)
                .uri("/x")
                .header(HEADER, header);
            let response = app
                .clone()
                .oneshot(request.body(Body::empty()).unwrap())
                .await
                .unwrap();
            let answered = response
                .headers()
                .get(HEADER)
                .map(|v| v.to_str().unwrap().to_owned());
            let body = axum::body::to_bytes(response.into_body(), 64)
                .await
                .unwrap();
            let seen = String::from_utf8(body.to_vec()).unwrap();
            assert_eq!(answered.clone().unwrap_or_default(), seen);
            assert_eq!(seen == given, kept);
            assert_eq!(answered.is_some(), method == "POST");
        }
    }
}
