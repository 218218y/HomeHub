use crate::{device_settings::DeviceSetting, maps, schedules};
use serde::Deserialize;
use std::time::Duration;

#[derive(Clone, Debug, Deserialize, serde::Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeSelection {
    pub request: uuid::Uuid,
    pub shortcut_id: u32,
    pub stages: usize,
    pub revision: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Request {
    Start,
    StartAllStage {
        map_id: i64_string::Id,
        revision: String,
        expected_mode: String,
    },
    CoordinatedClean {
        floor: i64_string::Id,
        plan: crate::pass_presets::Preset,
    },
    CoordinatedShortcut {
        floor: i64_string::Id,
        revision: String,
        shortcut: Box<crate::living_kitchen::Saved>,
        overrides: crate::exclusion_run::ShortcutOverrides,
        #[serde(default)]
        map_only: bool,
        // Only for a hold that a native shortcut will clean under: the hold
        // ends with that cleaning instead of waiting for a person.
        #[serde(default)]
        release_after_cleaning: bool,
        #[serde(default)]
        native: Option<NativeSelection>,
    },
    CoordinatedPause {
        run: uuid::Uuid,
    },
    CoordinatedResume {
        run: uuid::Uuid,
    },
    CoordinatedStop {
        run: uuid::Uuid,
    },
    RemoveMapHold {
        run: uuid::Uuid,
    },
    Pause,
    Resume,
    Stop,
    Dock,
    Locate {},
    Wash,
    Dry,
    Empty,
    StopWash,
    StopDry,
    DrainRobotWater,
    CleanStation,
    StartNativeShortcut {
        shortcut_id: u32,
        revision: String,
        map_id: i64_string::Id,
        map_revision: String,
        #[serde(default)]
        hold_run: Option<uuid::Uuid>,
        stages: Option<usize>,
    },
    Rooms {
        map_id: i64_string::Id,
        revision: String,
        rooms: Vec<u32>,
        passes: Option<u32>,
        expected_mode: Option<String>,
    },
    Zone {
        map_id: i64_string::Id,
        revision: String,
        zone: Option<[f64; 4]>,
        zones: Option<Vec<[f64; 4]>>,
        passes: Option<u32>,
        expected_mode: Option<String>,
    },
    ExclusionClean {
        map_id: i64_string::Id,
        calibration: crate::living_kitchen::Calibration,
        mode: crate::living_kitchen::PlanMode,
        #[serde(default)]
        native_only: bool,
        #[serde(default)]
        settings: crate::living_kitchen::PlanSettings,
    },
    GoTo {
        map_id: i64_string::Id,
        revision: String,
        point: [f64; 2],
    },
    Mode {
        value: String,
        /// Also choose the route that the new mode starts with, so that it can be started as it is.
        #[serde(default)]
        thorough_route: bool,
    },
    Route {
        value: String,
        #[serde(default)]
        expected_mode: Option<crate::living_kitchen::PlanMode>,
    },
    Suction {
        value: String,
    },
    Water {
        value: String,
    },
    Wetness {
        value: u8,
    },
    CleanGenius {
        value: String,
    },
    CleanGeniusMode {
        value: String,
    },
    Setting {
        setting: DeviceSetting,
    },
    ResetConsumable {
        id: u32,
    },
    EditMap {
        map_id: i64_string::Id,
        revision: String,
        edit: maps::MapEdit,
    },
    Schedule {
        revision: uuid::Uuid,
        change: schedules::Change,
    },
}

impl Request {
    pub(crate) fn edits_furniture(&self) -> bool {
        matches!(
            self,
            Self::EditMap {
                edit: maps::MapEdit::Furniture { .. },
                ..
            }
        )
    }

    pub(crate) fn can_initiate_motion(&self) -> bool {
        matches!(
            self,
            Self::Start
                | Self::StartAllStage { .. }
                | Self::Resume
                | Self::Dock
                | Self::Wash
                | Self::Dry
                | Self::Empty
                | Self::DrainRobotWater
                | Self::CleanStation
                | Self::Rooms { .. }
                | Self::Zone { .. }
                | Self::ExclusionClean { .. }
                | Self::GoTo { .. }
                | Self::Schedule { .. }
                | Self::StartNativeShortcut { .. }
        )
    }

    pub fn kind(&self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::StartAllStage { .. } => "start",
            Self::CoordinatedClean { .. } => "coordinatedClean",
            Self::CoordinatedShortcut { .. } => "coordinatedShortcut",
            Self::CoordinatedPause { .. } => "coordinatedPause",
            Self::CoordinatedResume { .. } => "coordinatedResume",
            Self::CoordinatedStop { .. } => "coordinatedStop",
            Self::RemoveMapHold { .. } => "removeMapHold",
            Self::StartNativeShortcut { .. } => "startNativeShortcut",
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::Stop => "stop",
            Self::Dock => "dock",
            Self::Locate { .. } => "locate",
            Self::Wash => "wash",
            Self::Dry => "dry",
            Self::Empty => "empty",
            Self::StopWash => "stopWash",
            Self::StopDry => "stopDry",
            Self::DrainRobotWater => "drainRobotWater",
            Self::CleanStation => "cleanStation",
            Self::Rooms { .. } => "rooms",
            Self::Zone { .. } => "zone",
            Self::GoTo { .. } => "goTo",
            Self::ExclusionClean { .. } => "exclusionClean",
            Self::Mode { .. } => "mode",
            Self::Route { .. } => "route",
            Self::Suction { .. } => "suction",
            Self::Water { .. } => "water",
            Self::Wetness { .. } => "wetness",
            Self::CleanGenius { .. } => "cleanGenius",
            Self::CleanGeniusMode { .. } => "cleanGeniusMode",
            Self::Setting { .. } => "setting",
            Self::ResetConsumable { .. } => "resetConsumable",
            Self::EditMap { .. } => "editMap",
            Self::Schedule { change, .. } => change.kind(),
        }
    }

    pub fn ttl(&self) -> Duration {
        Duration::from_secs(match self {
            Self::Stop => 32,
            // Rooms may first need their order written to the map and read back.
            Self::Start | Self::Zone { .. } | Self::Resume => 15,
            _ => 25,
        })
    }

    pub fn can_replace_work(&self) -> bool {
        matches!(
            self,
            Self::Start
                | Self::Rooms { .. }
                | Self::Zone { .. }
                | Self::Dock
                | Self::Mode { .. }
                | Self::Route { .. }
                | Self::Suction { .. }
                | Self::Water { .. }
                | Self::Wetness { .. }
                | Self::Dry
        )
    }
}

pub(crate) mod i64_string {
    use serde::{Deserialize, Deserializer, de};
    #[derive(Clone, Debug, PartialEq)]
    pub struct Id(pub i64);
    impl<'de> Deserialize<'de> for Id {
        fn deserialize<D: Deserializer<'de>>(value: D) -> Result<Self, D::Error> {
            String::deserialize(value)?
                .parse()
                .map(Self)
                .map_err(de::Error::custom)
        }
    }
}
