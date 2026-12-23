use crate::fault::Intact;
use crate::{App, Bridge};
use axum::Json;
use axum::Router;
use axum::extract::{Query, Request, State};
use axum::http::{StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use serde::Deserialize;
use serde_json::json;
use tower::ServiceExt;
use uuid::Uuid;

// Cached alongside the runtime. A child never owns the account or registry.
#[derive(Clone)]
pub(super) struct RuntimeEntry {
    pub bridge: App,
    pub router: Router,
}

#[derive(Clone)]
pub(super) struct DispatchState {
    pub root: App,
    pub root_router: Router,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeScope {
    runtime_device: Option<Uuid>,
    runtime_generation: Option<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MapDevice {
    device_id: Uuid,
}

#[derive(Clone, Copy)]
pub(super) enum RouteRejection {
    InvalidScope,
    DeviceMismatch,
    StaleGeneration,
}

impl IntoResponse for RouteRejection {
    fn into_response(self) -> Response {
        let (status, reason) = match self {
            Self::InvalidScope => (StatusCode::BAD_REQUEST, "invalidDeviceScope"),
            Self::DeviceMismatch => (StatusCode::CONFLICT, "deviceMismatch"),
            Self::StaleGeneration => (StatusCode::CONFLICT, "staleGeneration"),
        };
        (status, Json(json!({ "reason": reason }))).into_response()
    }
}

fn public_scope(uri: &Uri) -> Result<Option<RuntimeScope>, RouteRejection> {
    let path = uri.path();
    if !path.starts_with("/api/v1/")
        || matches!(
            path,
            "/api/v1/session" | "/api/v1/login" | "/api/v1/logout" | "/api/v1/device"
        )
    {
        return Ok(None);
    }
    let Query(scope) =
        Query::<RuntimeScope>::try_from_uri(uri).map_err(|_| RouteRejection::InvalidScope)?;
    match (scope.runtime_device, scope.runtime_generation) {
        (None, None) => Ok(None),
        (Some(device), Some(_)) => {
            if path.strip_prefix("/api/v1/devices/").is_some_and(|tail| {
                tail.split('/').next().and_then(|part| part.parse().ok()) != Some(device)
            }) {
                return Err(RouteRejection::DeviceMismatch);
            }
            Ok(Some(scope))
        }
        _ => Err(RouteRejection::InvalidScope),
    }
}

pub(super) fn validate_scope(app: &Bridge, req: &Request) -> Result<(), RouteRejection> {
    if let Some(rejection) = req.extensions().get::<RouteRejection>() {
        return Err(*rejection);
    }
    let Some(scope) = req.extensions().get::<RuntimeScope>() else {
        return Ok(());
    };
    let live = app.live.read().intact();
    if live.selected_device() != scope.runtime_device {
        return Err(RouteRejection::DeviceMismatch);
    }
    if Some(app.runtime_generation(live.epoch)) != scope.runtime_generation {
        return Err(RouteRejection::StaleGeneration);
    }
    Ok(())
}

fn request_router(state: &DispatchState, req: &mut Request) -> Router {
    let app = &state.root;
    match public_scope(req.uri()) {
        Ok(Some(scope)) => {
            let router = scope
                .runtime_device
                .and_then(|id| Some(app.runtimes.read().intact().get(&id)?.router.clone()));
            req.extensions_mut().insert(scope);
            if let Some(router) = router {
                return router;
            }
            req.extensions_mut().insert(RouteRejection::DeviceMismatch);
            return state.root_router.clone();
        }
        Err(rejection) => {
            req.extensions_mut().insert(rejection);
            return state.root_router.clone();
        }
        Ok(None) => {}
    }
    let path = req.uri().path();
    if let Some(path) = path.strip_prefix("/internal/dreame/") {
        let device = path
            .split('/')
            .nth(1)
            .and_then(|part| part.parse::<Uuid>().ok());
        if let Some(runtime) = device.and_then(|id| app.runtimes.read().intact().get(&id).cloned())
        {
            return runtime.router;
        }
        // Pre-runtime definition replication uses the root and its per-device gate.
        return state.root_router.clone();
    }
    let addressed_device = path
        .strip_prefix("/api/v1/devices/")
        .and_then(|tail| tail.split('/').next())
        .and_then(|part| part.parse::<Uuid>().ok())
        .or_else(|| {
            if !path.starts_with("/api/v1/maps/") {
                return None;
            }
            Query::<MapDevice>::try_from_uri(req.uri())
                .ok()
                .map(|Query(query)| query.device_id)
        });
    if let Some(id) = addressed_device {
        if let Some(runtime) = app.runtimes.read().intact().get(&id) {
            return runtime.router.clone();
        }
        if app.selected_runtime().is_some()
            || app
                .live
                .read()
                .intact()
                .selected_device()
                .is_some_and(|selected| selected != id)
        {
            req.extensions_mut().insert(RouteRejection::DeviceMismatch);
        }
        return state.root_router.clone();
    }
    if path.starts_with("/api/v1/")
        && !matches!(
            path,
            "/api/v1/session"
                | "/api/v1/events"
                | "/api/v1/login"
                | "/api/v1/logout"
                | "/api/v1/device"
        )
        && let Some(runtime) = app.selected.borrow().as_ref()
    {
        return runtime.router.clone();
    }
    state.root_router.clone()
}

pub(super) async fn dispatch(State(state): State<DispatchState>, mut req: Request) -> Response {
    let router = request_router(&state, &mut req);
    router
        .oneshot(req)
        .await
        .expect("axum router is infallible")
}
