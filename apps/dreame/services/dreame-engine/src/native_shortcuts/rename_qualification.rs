use super::*;
use crate::{account, commands, drive, exclusion_run, journal, lock_data_store};
use anyhow::{Context, ensure};
use serde::Deserialize;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const ORIGINAL: &str = "HH-RESEARCH";
const PROBE: &str = "HH-RESEARCH בדיקה";
const TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Direction {
    Rename,
    Restore,
}

impl Direction {
    fn names(self) -> (&'static str, &'static str) {
        match self {
            Self::Rename => (ORIGINAL, PROBE),
            Self::Restore => (PROBE, ORIGINAL),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Intent {
    version: u8,
    device: Uuid,
    shortcut: u32,
    direction: Direction,
    expected_readback: String,
}

fn rename_params(id: u32, name: &str) -> Value {
    // Tasshack and foXaCe both use type 3 for a name-only write.
    json!({ "id": id, "type": 3, "name": STANDARD.encode(name) })
}

pub(super) fn acknowledged(reply: &Value) -> bool {
    reply["code"].as_i64() == Some(0)
        && matches!(reply["out"].as_array().map(Vec::as_slice),
            Some([entry]) if entry["value"].as_str() == Some("0"))
}

fn proof(observation: &ShortcutObservation) -> String {
    let mut hash = Sha256::new();
    for value in [
        &observation.catalogue,
        &observation.binding,
        &observation.detail,
    ] {
        hash.update(value.to_string().as_bytes());
        hash.update(b"\n");
    }
    format!("{:x}", hash.finalize())
}

fn matches_intent(mut observation: ShortcutObservation, intent: &Intent) -> bool {
    let Some(binding) = observation.binding.as_array_mut().and_then(|rows| {
        rows.iter_mut()
            .find(|row| row["id"].as_u64() == Some(u64::from(intent.shortcut)))
    }) else {
        return false;
    };
    // The device mirrors the Base64 name in GET_COMMANDS. Check that copy,
    // then project it back to the source name used in the persisted proof.
    if let Some(name) = binding.get_mut("name") {
        let (source, target) = intent.direction.names();
        if name.as_str() != Some(STANDARD.encode(target).as_str()) {
            return false;
        }
        *name = json!(STANDARD.encode(source));
    }
    proof(&observation) == intent.expected_readback
}

fn plan(
    before: ShortcutObservation,
    device: Uuid,
    id: u32,
    direction: Direction,
) -> anyhow::Result<Intent> {
    let (source, target) = direction.names();
    let mut expected = before;
    let entries = summaries(&expected.catalogue)?;
    let mut matches = entries
        .iter()
        .enumerate()
        .filter(|(_, entry)| entry.name == source);
    let (index, entry) = matches
        .next()
        .context("the disposable shortcut is missing")?;
    ensure!(
        matches.next().is_none() && entry.id == id,
        "the disposable shortcut is ambiguous or has a different ID"
    );
    ensure!(
        !entries.iter().any(|entry| entry.name == target),
        "the target name already exists"
    );
    ensure!(
        entries.iter().all(|entry| entry.activity == Activity::Idle),
        "the shortcut catalogue reports possible activity"
    );
    ensure!(
        floor_binding(&expected.binding, id).is_some() && tasks(&expected.detail).is_some(),
        "the test shortcut must have a known map binding and room tasks"
    );
    expected.catalogue[index]["name"] = json!(STANDARD.encode(target));
    Ok(Intent {
        version: 1,
        device,
        shortcut: id,
        direction,
        expected_readback: proof(&expected),
    })
}

fn record(path: &Path, intent: &Intent) -> anyhow::Result<()> {
    let bytes = serde_json::to_vec(intent)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .context("cannot reserve a rename; a previous intent may need reconciliation")?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    Ok(())
}

fn read_intent(path: &Path, device: Uuid, shortcut: u32) -> anyhow::Result<Intent> {
    ensure!(
        fs::symlink_metadata(path)?.is_file(),
        "invalid qualification intent"
    );
    let mut bytes = Vec::new();
    fs::File::open(path)?.take(1025).read_to_end(&mut bytes)?;
    ensure!(bytes.len() <= 1024, "oversized qualification intent");
    let intent: Intent = serde_json::from_slice(&bytes)?;
    ensure!(
        intent.version == 1 && intent.device == device && intent.shortcut == shortcut,
        "the pending intent belongs to a different device or shortcut"
    );
    Ok(intent)
}

pub(super) async fn observe(robot: &Robot, id: u32) -> anyhow::Result<ShortcutObservation> {
    tokio::time::timeout(TIMEOUT, async {
        let catalogue = required_catalogue(robot).await?;
        stable_observation(robot, catalogue, id).await
    })
    .await?
    .map_err(|_| anyhow::anyhow!("stable shortcut readback unavailable"))
}

pub(super) fn check_write_interlocks(data: &Path, device: Uuid) -> anyhow::Result<()> {
    ensure!(
        !exclusion_run::coordination_armed(data, device)
            && !exclusion_run::blocked(data, device)
            && !drive::MotionRecord::blocked(data, device)
            && !drive::NavigationRecord::blocked(data, device)
            && !journal::Journal::new(data)
                .for_device(device)?
                .iter()
                .any(|(_, entry)| entry.blocks_native_shortcut()),
        "the device has coordinated ownership or an unresolved operation"
    );
    Ok(())
}

// The regular build and HTTP API do not contain this experiment. Each
// invocation names one disposable ID and can dispatch at most one write.
#[tokio::test]
#[ignore = "explicit hardware write on the disposable HH-RESEARCH shortcut only"]
async fn hardware_research_rename() -> anyhow::Result<()> {
    let choice = std::env::var("DREAME_SHORTCUT_RENAME_QUALIFICATION")?;
    let direction = match choice.as_str() {
        "rename-disposable" => Some(Direction::Rename),
        "restore-disposable" => Some(Direction::Restore),
        "reconcile-only" => None,
        _ => anyhow::bail!("select an explicit rename, restore or reconciliation"),
    };
    let id: u32 = std::env::var("DREAME_SHORTCUT_RESEARCH_ID")?.parse()?;
    ensure!(
        (26..=128).contains(&id),
        "shortcut ID is outside the trial range"
    );
    let directory = PathBuf::from(
        std::env::var_os("DREAME_SHORTCUT_QUALIFICATION_DATA")
            .context("an absolute qualification data directory is required")?,
    );
    ensure!(
        directory.is_absolute()
            && directory.join("device").is_file()
            && directory.join("session.dpapi").is_file(),
        "use the selected device's existing data directory"
    );
    let _lock = lock_data_store(&directory)?;
    let (device, robot) =
        tokio::time::timeout(TIMEOUT, account::qualification_robot(&directory, MODEL))
            .await?
            .map_err(|_| anyhow::anyhow!("selected research device unavailable"))?;
    ensure!(
        known_model(&robot),
        "qualification requires the pinned model and firmware"
    );
    let path = directory.join(format!("native-shortcut-rename-{device}.intent"));
    let (intent, ack) = if let Some(direction) = direction {
        check_write_interlocks(&directory, device)?;
        ensure!(
            !directory
                .join(format!("native-shortcut-content-{device}.intent"))
                .exists(),
            "a shortcut content write requires reconciliation"
        );
        ensure!(
            matches!(fs::symlink_metadata(&path), Err(error) if error.kind() == std::io::ErrorKind::NotFound),
            "a previous rename needs reconciliation"
        );
        let intent = plan(observe(&robot, id).await?, device, id, direction)?;
        ensure!(
            tokio::time::timeout(TIMEOUT, commands::shortcut_qualification_ready(&robot))
                .await
                .is_ok_and(|result| result.is_ok_and(|ready| ready)),
            "the device is not confirmed ready"
        );
        record(&path, &intent)?;
        let reply = tokio::time::timeout(
            TIMEOUT,
            shortcut_action(
                &robot,
                "EDIT_COMMAND",
                rename_params(intent.shortcut, intent.direction.names().1),
            ),
        )
        .await;
        let ack = reply.is_ok_and(|result| result.is_ok_and(|reply| acknowledged(&reply)));
        (intent, Some(ack))
    } else {
        (read_intent(&path, device, id)?, None)
    };
    let verified = observe(&robot, intent.shortcut)
        .await
        .is_ok_and(|after| matches_intent(after, &intent));
    println!(
        "{}",
        json!({ "model": MODEL, "firmware": FIRMWARE,
        "acknowledged": ack, "exactReadback": verified })
    );
    ensure!(
        verified,
        "rename unresolved; the stored intent must be reconciled without another write"
    );
    fs::remove_file(path)?;
    ensure!(
        ack != Some(false),
        "rename observed, but the action acknowledgement was inconclusive"
    );
    Ok(())
}

#[test]
fn name_only_wire_and_ack_match_the_pinned_sources() {
    let input = shortcut_input("EDIT_COMMAND", rename_params(32, "שלום"));
    let [input] = input.as_slice() else {
        panic!("expected one action input")
    };
    assert_eq!(input["piid"], 10);
    let request: Value = serde_json::from_str(input["value"].as_str().unwrap()).unwrap();
    assert_eq!(
        request,
        json!({"cmd":"EDIT_COMMAND","params":{"id":32,"type":3,"name":"16nXnNeV150="}})
    );
    assert!(acknowledged(&json!({"code":0,"out":[{"value":"0"}]})));
    for reply in [
        json!({"code":-1,"out":[{"value":"0"}]}),
        json!({"code":0,"out":[{"value":0}]}),
        json!({"code":0,"out":[{"value":"1"}]}),
        json!({"code":0,"out":[{"value":"0"},{"value":"0"}]}),
    ] {
        assert!(!acknowledged(&reply));
    }
}

#[test]
fn rename_requires_the_disposable_identity_and_preserves_raw_payloads() {
    let before = || ShortcutObservation {
        catalogue: json!([{"id":32,"name":STANDARD.encode(ORIGINAL),"vendor":true},
            {"id":33,"name":STANDARD.encode("TRY")}]),
        binding: json!([{"id":32,"mapId":1,"name":STANDARD.encode(ORIGINAL)}]),
        detail: json!([[[2, 1, 3, 1, 0, 33]]]),
    };
    let device = Uuid::new_v4();
    assert!(plan(before(), device, 33, Direction::Rename).is_err());
    let mut duplicate = before();
    duplicate.catalogue[1]["name"] = json!(STANDARD.encode(ORIGINAL));
    assert!(plan(duplicate, device, 32, Direction::Rename).is_err());
    let mut busy = before();
    busy.catalogue[1]["state"] = json!("1");
    assert!(plan(busy, device, 32, Direction::Rename).is_err());
    let intent = plan(before(), device, 32, Direction::Rename).unwrap();
    let after = || {
        let mut after = before();
        after.catalogue[0]["name"] = json!(STANDARD.encode(PROBE));
        after.binding[0]["name"] = json!(STANDARD.encode(PROBE));
        after
    };
    assert!(matches_intent(after(), &intent));
    let restore = plan(after(), device, 32, Direction::Restore).unwrap();
    assert!(matches_intent(before(), &restore));
    let mut stale_binding = after();
    stale_binding.binding[0]["name"] = json!(STANDARD.encode(ORIGINAL));
    assert!(!matches_intent(stale_binding, &intent));
    let mut changed_floor = after();
    changed_floor.binding[0]["mapId"] = json!(2);
    assert!(!matches_intent(changed_floor, &intent));
    let mut after = after();
    after.detail[0][0][5] = json!(0);
    assert!(!matches_intent(after, &intent));

    let directory = std::env::temp_dir().join(Uuid::new_v4().to_string());
    fs::create_dir(&directory).unwrap();
    let path = directory.join("rename.intent");
    record(&path, &intent).unwrap();
    assert!(record(&path, &restore).is_err());
    assert!(read_intent(&path, device, 33).is_err());
    assert_eq!(
        read_intent(&path, device, 32).unwrap().expected_readback,
        intent.expected_readback
    );
    fs::remove_file(path).unwrap();
    fs::remove_dir(directory).unwrap();
}
