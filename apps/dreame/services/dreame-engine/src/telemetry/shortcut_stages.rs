//! Which stage of a running shortcut the robot is in.
//!
//! The robot runs every stage as a task of its own and reports neither its number nor how many there
//! are. The number of stages comes from the shortcut itself. The present one is where the reported
//! mode fits a single stage; where several stages share a mode, the tasks that were seen are counted.
use serde_json::{Value, json};
use std::time::{Duration, Instant};

/// The modes of the stages, in order. `None`: the rooms of that stage do not share one mode.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ShortcutPlan {
    pub(crate) id: u32,
    pub(crate) modes: Vec<Option<&'static str>>,
}

#[derive(Default)]
pub(super) struct ShortcutStages {
    plan: Option<ShortcutPlan>,
    /// The present stage from zero, by the tasks that were seen.
    counted: Option<usize>,
    /// When the last task ended, and the stage that it completed when another one follows.
    ended: Option<(Instant, Option<usize>)>,
}

impl ShortcutStages {
    /// A shortcut that was replaced or edited says nothing about the tasks that were counted.
    pub(super) fn learn(&mut self, plan: ShortcutPlan) {
        if self.plan.as_ref().is_some_and(|known| *known != plan) {
            self.counted = None;
        }
        self.plan = Some(plan);
    }

    fn current(&self, mode: Option<&str>) -> Option<usize> {
        let modes = &self.plan.as_ref()?.modes;
        let fits = |index: &usize| {
            modes
                .get(*index)
                .is_some_and(|stage| stage.is_none() || mode.is_none() || *stage == mode)
        };
        let mut fitting = (0..modes.len()).filter(fits);
        match (fitting.next(), fitting.next()) {
            (Some(only), None) => Some(only),
            _ => self.counted.filter(fits),
        }
    }

    pub(super) fn mode_changed(&mut self, before: Option<&str>, now: Option<&str>) {
        // Between two tasks the count already points at the stage that is over.
        if self.ended.is_some() {
            return;
        }
        let from = self.current(before).or(self.counted);
        let Some(plan) = &self.plan else { return };
        self.counted = from.and_then(|from| {
            (from..plan.modes.len()).find(|index| plan.modes[*index].is_none_or(|m| Some(m) == now))
        });
    }

    pub(super) fn task_ended(&mut self, finished: bool, mode: Option<&str>, at: Instant) {
        let stage = self.current(mode).filter(|_| finished);
        let last = self.plan.as_ref().map(|plan| plan.modes.len());
        self.counted = None;
        self.ended = match stage.zip(last) {
            Some((stage, stages)) if stage + 1 < stages => Some((at, Some(stage))),
            Some(_) => None,
            // A task that was stopped, or that no plan is known for, may still be followed by a stage.
            None => Some((at, None)),
        };
        if !matches!(self.ended, Some((_, Some(_)))) {
            self.plan = None;
        }
    }

    /// `resting`: the robot had no task before this one.
    pub(super) fn task_started(
        &mut self,
        resting: bool,
        finished: bool,
        mode: Option<&str>,
        at: Instant,
        wait: Duration,
    ) {
        let next = if resting {
            match self.ended.take() {
                Some((ended, stage)) if at.saturating_duration_since(ended) < wait => {
                    stage.map(|stage| stage + 1)
                }
                _ => Some(0),
            }
        } else {
            // The end of the previous task fell between two readings.
            self.current(mode)
                .filter(|_| finished)
                .map(|stage| stage + 1)
        };
        if next.is_none_or(|stage| stage == 0) {
            self.plan = None;
        }
        self.counted = next;
    }

    /// What the robot does on the floor in every stage. `None`: not one thing in all the rooms.
    fn activities(&self) -> Option<Vec<Option<&'static str>>> {
        let plan = self.plan.as_ref()?;
        let named = |mode: &Option<&'static str>| {
            mode.filter(|mode| matches!(*mode, "sweep" | "mop" | "both"))
        };
        Some(plan.modes.iter().map(named).collect())
    }

    /// The running task: the stage it is, when that is known, and all the stages.
    pub(super) fn running(&self, mode: Option<&str>) -> Option<Value> {
        let activities = self.activities()?;
        let stage = self.current(mode);
        let activity = stage.and_then(|index| activities[index]);
        Some(
            json!({"program": "shortcut", "activity": activity, "stage": stage.map(|index| index + 1),
            "stages": activities.len(), "stageDone": false, "stageActivities": activities}),
        )
    }

    /// The stage that is over while the robot has not begun the next one.
    pub(super) fn waiting(&self, wait: Duration) -> Option<Value> {
        let (ended, stage) = self.ended?;
        let (stage, activities) = (stage?, self.activities()?);
        (ended.elapsed() < wait).then(|| {
            json!({"program": "shortcut", "activity": null, "stage": stage + 1,
                "stages": activities.len(), "stageDone": true, "stageActivities": activities})
        })
    }
}
