//! The session of a page and the stream of snapshots it follows.
use crate::bridge::empty;
use crate::fault::Intact;
use crate::{App, default_device, exclusion_run};
use axum::Json;
use axum::extract::{Query, State};
use axum::http::{HeaderValue, header};
use axum::response::sse::{Event as SseEvent, Sse};
use axum::response::{IntoResponse, Response};
use serde_json::json;
use std::convert::Infallible;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use uuid::Uuid;

/// The robot that a card of the home page asks about.
#[derive(serde::Deserialize)]
struct ShortcutQuery {
    #[serde(rename = "homeShortcut")]
    id: String,
}

pub(super) async fn session(State(app): State<App>, uri: axum::http::Uri) -> Response {
    let shortcut_device = Query::<ShortcutQuery>::try_from_uri(&uri)
        .ok()
        .and_then(|Query(query)| query.id.parse::<Uuid>().ok());
    let mut snapshot = if let Some(device) = shortcut_device {
        app.runtimes
            .read()
            .intact()
            .get(&device)
            .map(|entry| entry.bridge.live.read().intact().snapshot.clone())
            .unwrap_or_else(|| empty("selectDevice"))
    } else {
        app.visible_snapshot()
    };
    if let Some(device) = snapshot["device"]["id"]
        .as_str()
        .and_then(|id| id.parse::<Uuid>().ok())
    {
        exclusion_run::project_authority(&app.data_dir, device, &mut snapshot);
    }
    let mut response = Json(
        json!({ "csrf": app.csrf, "devices": snapshot["devices"], "snapshot": snapshot,
            "engineVersion": env!("CARGO_PKG_VERSION"), "apiVersion": 1, "deviceRouting": true,
            "defaultDevice": default_device::current(&app.data_dir) }),
    )
    .into_response();
    let cookie = format!(
        "dreame_local={}; HttpOnly; SameSite=Strict; Path=/api/v1",
        app.cookie
    );
    #[expect(clippy::expect_used, reason = "the only variable part is a UUID")]
    let cookie = HeaderValue::from_str(&cookie).expect("a UUID is valid in a header");
    response.headers_mut().insert(header::SET_COOKIE, cookie);
    response
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct EventView {
    pub(super) runtime_generation: Option<Uuid>,
    pub(super) map_pose: Option<u8>,
}

// The response owns the subscription. Closing the tab, losing the connection
// or switching robots releases it even when the client cannot send a close.
pub(super) struct LiveMapViewer(Arc<AtomicUsize>);

impl LiveMapViewer {
    pub(super) fn new(viewers: &Arc<AtomicUsize>) -> Self {
        viewers.fetch_add(1, Ordering::Relaxed);
        Self(Arc::clone(viewers))
    }
}

impl Drop for LiveMapViewer {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(super) async fn events(State(app): State<App>, uri: axum::http::Uri) -> impl IntoResponse {
    let viewer = Query::<EventView>::try_from_uri(&uri)
        .is_ok_and(|Query(query)| query.runtime_generation.is_some() && query.map_pose == Some(1))
        .then(|| LiveMapViewer::new(&app.maps.viewers));
    let mut selected = app.selected.subscribe();
    let receiver = selected
        .borrow_and_update()
        .as_ref()
        .map(|entry| &entry.bridge)
        .unwrap_or(&app)
        .publish
        .subscribe();
    let shutdown = app.shutdown.subscribe();
    let mut heartbeat = tokio::time::interval(Duration::from_secs(12));
    heartbeat.reset();
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let stream = futures_util::stream::unfold(
        (app, selected, receiver, heartbeat, shutdown, viewer, true),
        |(app, mut selected, mut receiver, mut heartbeat, mut shutdown, viewer, initial)| async move {
            if *shutdown.borrow() {
                return None;
            }
            let event = if initial {
                SseEvent::default().data(receiver.borrow_and_update().as_str())
            } else {
                tokio::select! {
                    biased;
                    _ = shutdown.changed() => return None,
                    result = selected.changed() => {
                        result.ok()?;
                        // Selection changes replace the subscription, never the
                        // previous robot's worker or its active command state.
                        receiver = selected.borrow_and_update().as_ref().map(|entry| &entry.bridge).unwrap_or(&app).publish.subscribe();
                        SseEvent::default().data(receiver.borrow_and_update().as_str())
                    }
                    result = receiver.changed() => {
                        result.ok()?;
                        SseEvent::default().data(receiver.borrow_and_update().as_str())
                    }
                    _ = heartbeat.tick() => SseEvent::default().event("heartbeat").data("ok"),
                }
            };
            Some((
                Ok::<_, Infallible>(event),
                (app, selected, receiver, heartbeat, shutdown, viewer, false),
            ))
        },
    );
    Sse::new(stream)
}

// Report the published snapshot separately from the raw-property probe.
// Never export the actual schedule times or task contents here.
