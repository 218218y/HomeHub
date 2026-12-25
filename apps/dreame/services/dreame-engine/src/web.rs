//! The files of the page.
use crate::App;
use axum::extract::{Request, State};
use axum::http::{Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use serde_json::Value;

pub(super) fn asset_cache_control(asset: &str) -> &'static str {
    match asset {
        "presentation.css" | "presentation.js" => "no-store",
        "heebo-hebrew.woff2" | "heebo-latin.woff2" => "max-age=604800",
        _ => "public, max-age=31536000, immutable",
    }
}

pub(super) async fn web(State(app): State<App>, req: Request) -> Response {
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let path = req.uri().path();
    if path == "/home" {
        let port = std::env::var("HOMEHUB_HOME_PORT")
            .ok()
            .and_then(|value| value.parse::<u16>().ok())
            .filter(|port| *port >= 1024)
            .unwrap_or(38732);
        return (
            StatusCode::FOUND,
            [(header::LOCATION, format!("http://127.0.0.1:{port}/"))],
        )
            .into_response();
    }
    let (file, media, cache) = if path == "/" || path == "/index.html" {
        (
            app.web_dir.join("index.html"),
            "text/html; charset=utf-8",
            "no-store",
        )
    } else if path == "/favicon.svg" {
        (app.web_dir.join("favicon.svg"), "image/svg+xml", "no-store")
    } else {
        let Some(asset) = path.strip_prefix("/assets/").filter(|s| {
            s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
        }) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let Some(extension) = asset.rsplit('.').next() else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let media = match extension {
            "js" => "application/javascript",
            "css" => "text/css",
            "woff2" => "font/woff2",
            "svg" => "image/svg+xml",
            _ => return StatusCode::NOT_FOUND.into_response(),
        };
        (
            app.web_dir.join("assets").join(asset),
            media,
            // These shared bootstrap files have stable filenames, unlike Vite's
            // content-hashed bundles. Never let a stale controller/palette survive
            // an application update (including direct requests without a version).
            asset_cache_control(asset),
        )
    };
    match tokio::task::spawn_blocking(move || std::fs::read(file)).await {
        Ok(Ok(bytes)) => (
            [
                (header::CONTENT_TYPE, media),
                (header::CACHE_CONTROL, cache),
            ],
            bytes,
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

pub(super) fn validate_web(dir: &std::path::Path) -> anyhow::Result<()> {
    let bytes = std::fs::read(dir.join("version.json"))
        .map_err(|_| anyhow::anyhow!("web assets are missing; run npm run build"))?;
    let manifest: Value = serde_json::from_slice(&bytes)?;
    anyhow::ensure!(
        manifest["version"] == env!("CARGO_PKG_VERSION") && manifest["apiVersion"] == 1,
        "web and bridge versions do not match"
    );
    let assets = manifest["files"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("invalid web manifest"))?;
    anyhow::ensure!(
        dir.join("index.html").is_file()
            && !assets.is_empty()
            && assets.iter().all(|asset| {
                asset.as_str().is_some_and(|file| {
                    !file.is_empty()
                        && !file.contains(['\\', ':'])
                        && file.split('/').all(|part| !matches!(part, "" | "." | ".."))
                        && dir.join(file).is_file()
                })
            }),
        "the web release is incomplete"
    );
    Ok(())
}
