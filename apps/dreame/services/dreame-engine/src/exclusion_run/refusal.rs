//! Why a coordinated stage was not started. Every check behind these reasons
//! only reads the robot, so a refusal proves that nothing was sent to it.
//! The coordinator reads the last refusal for its own stage link and stops
//! retrying a stage that cannot start, instead of waiting for its lease to end.

use super::*;
use crate::fault::Intact;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StageRefusal {
    /// The robot is cleaning, docking or otherwise not idle.
    RobotBusy,
    /// A scheduled cleaning is enabled on the robot.
    ScheduleEnabled,
    /// The map no longer matches the map the shortcut or plan was saved on.
    MapChanged,
    /// A selected room cannot be cleaned with this plan on the current map.
    RoomUnavailable,
    /// A permanent no-go zone already covers the temporary zone.
    ZoneCovered,
    /// The temporary zone does not fit the current map.
    InvalidZone,
    /// Customized room cleaning is enabled for a regular plan.
    CustomizedCleaning,
    /// The person's consent for the shortcut start has expired.
    ConsentExpired,
}

impl StageRefusal {
    pub(crate) fn reason(self) -> &'static str {
        match self {
            Self::RobotBusy => "robotNotReady",
            Self::ScheduleEnabled => "scheduleEnabled",
            Self::MapChanged => "shortcutMapChanged",
            Self::RoomUnavailable => "roomUnavailable",
            Self::ZoneCovered => "zoneCovered",
            Self::InvalidZone => "invalidZone",
            Self::CustomizedCleaning => "customizedCleaningEnabled",
            Self::ConsentExpired => "requestExpired",
        }
    }

    /// Only a busy robot may become ready by itself, for example after the
    /// station finished washing between two stages. Every other reason needs
    /// the person to change something first.
    pub(crate) fn permanent(self) -> bool {
        self != Self::RobotBusy
    }

    pub(crate) fn of(error: &anyhow::Error) -> Option<Self> {
        error.downcast_ref::<Self>().copied()
    }
}

impl std::fmt::Display for StageRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.reason())
    }
}

impl std::error::Error for StageRefusal {}

/// The newest refused start of this engine. A reason that is not a
/// `StageRefusal` (a failed read, a timeout, a lost lease) is reported as
/// transient: it says the stage did not start, not that it never can.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RefusedStage {
    #[serde(skip)]
    device: Uuid,
    link: StageLink,
    reason: &'static str,
    permanent: bool,
}

fn store(app: &Bridge, device: Uuid, link: &StageLink, reason: &'static str, permanent: bool) {
    *app.run.refusal.lock().intact() = Some(RefusedStage {
        device,
        link: link.clone(),
        reason,
        permanent,
    });
}

pub(super) fn record_refusal(
    app: &Bridge,
    device: Uuid,
    link: &StageLink,
    refusal: Option<StageRefusal>,
    fallback: &'static str,
) {
    store(
        app,
        device,
        link,
        refusal.map_or(fallback, StageRefusal::reason),
        refusal.is_some_and(StageRefusal::permanent),
    );
}

/// The plan has no stage at this link, so no retry can start it.
pub(super) fn record_unsupported(app: &Bridge, device: Uuid, link: &StageLink) {
    store(app, device, link, "planUnsupported", true);
}

pub(super) fn clear_refusal(app: &Bridge, link: &StageLink) {
    let mut current = app.run.refusal.lock().intact();
    if current.as_ref().is_some_and(|old| &old.link == link) {
        *current = None;
    }
}

/// The coordinator compares the link with the stage it owns, so a refusal of
/// an older attempt is never taken for the current one.
pub(crate) async fn read_refusal(
    State(app): State<App>,
    Path(device): Path<Uuid>,
) -> Result<Json<RefusedStage>, StatusCode> {
    app.run
        .refusal
        .lock()
        .intact()
        .clone()
        .filter(|refused| refused.device == device)
        .map(Json)
        .ok_or(StatusCode::NO_CONTENT)
}
