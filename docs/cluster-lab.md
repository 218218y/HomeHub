# HomeHub on several computers

How the computers of one home share data and take turns, and how to set that up.
Current state and open decisions: [refactor-status.md](refactor-status.md).

- [Household data](#household-settings-and-local-preferences) and [schedules](#household-schedules)
- [Joining a computer](#join-a-computer)
- [Dreame shortcuts](#synchronize-dreame-shortcuts-between-windows-installations) and [shared runs](#coordinate-a-saved-dreame-exclusion-shortcut)
- [Lighting pilot](#lighting-pilot), [LAN coordinator](#qualify-a-dedicated-lan-coordinator) and [lab tools](#lab-tools)

## Household settings and local preferences

On paired production computers, camera names and room membership, the default
Dreame robot, native shortcut nicknames/icons, temporary no-go definitions,
saved independent-pass plans and cleaning defaults are household data. Cleaning
defaults are saved per robot in Dreame settings and can be applied from the
cleaning controls. Saving them never changes a running plan. Native robot schedules and
device-side settings are read from their manufacturer instead of duplicating
the underlying configuration. Home shortcuts, camera layout/order, playback
cursor, map angle and zoom, favorite profiles and device lists, last selected robot,
browser theme and LAN credentials remain
local. Nickname synchronization is scoped to the physical robot UUID and
shortcut ID, with the original native name retained to avoid applying a
nickname to an unrelated reused shortcut ID. Older local nickname files are
imported only into previously absent records. Deletion retains a revision.

### Scope still requiring integration

| Data | Present implementation | Required before enabling shared execution |
| --- | --- | --- |
| Climate groups and device labels | Local preferences and shared-definition lab contracts | Verified catalog projection for groups and labels |
| Lighting and Climate schedules | Household schedule replication and cloud admission via the existing canonical definitions | All participating computers need current Platform and component packages. Verify scheduled dispatch with the installed devices before depending on it. |
| Dreame saved room selections | Local room-shortcuts data | Share the room definition only after preserving matching floor identity and map revision semantics |
| Switcher device schedules, Dreame native schedules | Device-owned slots | Read back from the device; no second execution scheduler |
| AirCare/Switcher/Lighting/Climate display labels and room membership | Local registration or lab catalog | Reuse verified device identity and shared catalog projection; never replicate IPs, tokens or connection objects |

Camera privacy settings and recording policies belong to the physical camera
or its manufacturer profile. Reading them from the camera avoids a second
configuration authority. A change to surveillance should be visible on the
other clients through readback after the operation.

### Household schedules

Lighting, Climate and AirCare schedules are created, paused, edited and deleted in the ordinary screen
of a paired computer, or through its gateway with a control account. A view-only account cannot change
them. Platform projects the revisions with stable device identities, never an address or a credential.

- A due action is admitted at most once per physical device and minute, after the cloud has checked the
  current revision, the exact time, the merged action and the caller's approval.
- Any approved, online computer can claim it. If none claims it in time, it is missed. For AirCare the
  window is the first 12 seconds of the minute.
- A lost permit or a lost device reply is never retried. It is kept as unknown.
- A computer without the cloud can edit and view. Its due shared actions wait for admission.
- When two computers edit the same revision, the first is kept and the rejected proposal stays in the
  local sync state.
- A new or changed AirCare schedule counts from the next minute after its revision is confirmed.
- Lighting schedules that use a local profile synchronize the resolved action. Profiles stay local.

An AirCare power-on schedule can keep the current mode or choose auto, sleep, favorite or manual. The
computer applies power, mode and intensity in order, verifies each step, and records a partial result if
the sequence stops. Older computers keep power-only schedules and cannot claim the extended ones.

Update every computer before enabling shared schedules, and review schedules that were created
separately on several computers before they first meet. The Lighting pilot must not use the same device.

## Join a computer

### Set up the owner's authenticator

In the Supabase project, create a dedicated owner account in **Authentication → Users** and copy its **User UID**. From a private terminal in the installed HomeHub directory, start setup:

```powershell
.\Manage.cmd cluster-owner enroll-mfa PROJECT_URL PUBLISHABLE_KEY OWNER_EMAIL USER_UUID
```

Enter the owner password at the prompt. In your authenticator app, add a time-based account using the returned `setupKey`. Enter the setup key only in your authenticator. Use the returned `factorId` in the verification command:

```powershell
.\Manage.cmd cluster-owner verify-mfa PROJECT_URL PUBLISHABLE_KEY OWNER_EMAIL USER_UUID FACTOR_UUID
```

Enter the password and the current six-digit code. Once the command reports `verified`, a fresh code can authorize pairing and import. If enrollment was interrupted before the key was saved in the authenticator, run `cancel-mfa` with the same arguments as `verify-mfa` and enroll again. The setup commands accept one pending authenticator at a time and leave active factors intact. [Supabase TOTP authentication](https://supabase.com/docs/guides/auth/auth-mfa/totp)

### Pair and approve

Every computer uses its own non-owner Auth account, already a member of the home.

1. For a pilot only, stop the hardware components with `Manage.cmd stop COMPONENT`, check with `Manage.cmd doctor` that no other copy can reach the test devices, and run `Manage.cmd cluster-shadow PROJECT_URL HOME_UUID PUBLISHABLE_KEY "COMPUTER NAME"`. Shadow mode survives a restart, keeps the LAN gateway closed and blocks component starts and restores.
2. Run `Manage.cmd cluster-pair NODE_EMAIL` and enter the password at the prompt. Compare the pairing proof through a trusted channel.
3. The owner runs `Manage.cmd cluster-owner approve PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL NODE_UUID PUBLIC_KEY` and enters the password, the authenticator code and the pairing code. `cluster-owner list` takes the same arguments through the owner email, and `cluster-owner revoke` through the node UUID.
4. Check the approval, the synchronization time and the revisions with `Manage.cmd cluster-status` or in the management page.

The computer keeps its session with Windows DPAPI under the account that runs HomeHub. To work before anyone signs in, use `Manage.cmd server-startup on` under that account ([Windows startup](operations.md)). To withdraw access, revoke the node and run `Manage.cmd cluster-sign-out` on it. This removes the session and the snapshot and leaves shadow mode as it was.

`Manage.cmd cluster-pause` stops every request of this computer to the cloud without unpairing it, and `Manage.cmd cluster-resume` continues. The pause survives a restart and local engines keep working. A Dreame run in progress blocks it unless you pass `force`. Pause each computer separately.

The enrollment is recorded beside the program and in the data directory. If the network configuration is missing or does not match it, HomeHub stays in shadow mode and reports a configuration error. Recover the matching configuration, or ask the owner before enrolling again.

## Shared household data

### Back up and retrieve Dreame shortcuts

HomeHub Production uses `https://mcwljfwxfrlxxixssaid.supabase.co` over HTTPS TCP 443. A network filter can allow `/auth/v1/*`, `/rest/v1/rpc/homehub_dreame_shortcuts_read` and `/rest/v1/rpc/homehub_dreame_shortcut_mutate` on that host. Use the project's publishable key from the Supabase dashboard and a home owner with verified TOTP. The alias `production` selects this origin for the Dreame commands below. A different Supabase project uses its full HTTPS origin.

Generate a random 32-byte base64url sync key in a private terminal and store it in a password manager. Keep the key available for retrieval. Each floor accepts the same key used for its first publication.

```powershell
node -p "require('node:crypto').randomBytes(32).toString('base64url')"
```

Save the shortcut in HomeHub and review its current format-2 entry in the Dreame engine data directory under `living-kitchen/DEVICE_UUID/FLOOR.plans.json`. The filename gives the map floor ID. The file contains private layout data. The stage command selects just the requested shortcut ID from the file, verifies the source hash and writes an encrypted mutation to a new file. Use revision `0` for a new shortcut or its current **cloud** revision for an edit.

```powershell
$digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $source).Hash
.\Manage.cmd cluster-dreame-stage production HOME_UUID DEVICE_UUID FLOOR SHORTCUT_UUID REVISION "$source" $digest "$pending"
.\Manage.cmd cluster-owner dreame-push production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL "$pending" STAGED_SHA256
.\Manage.cmd cluster-owner dreame-view production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL DEVICE_UUID FLOOR
```

Use the `stagedSha256` returned by staging. If the push times out, retry with the same staged file and hash to recover its original receipt. For a `conflict` receipt, retrieve the current definition, review the change and stage a fresh file with the latest revision. For an intentional deletion, pass `delete -` in place of the source and its hash and supply the revision being deleted. Keep the home, device and floor identifiers consistent across computers.

The view command decrypts definitions locally and prints the shortcut data to the terminal. It leaves the engine's active shortcuts alone. Dreame's own cloud shortcuts and robot execution use separate mechanisms.

### Synchronize camera names and rooms

Update Platform and Camera on the approved Windows installations enrolled in the same home. The camera room bar starts on **All** and adds rooms as you assign them in the camera name editor. The installations match cameras by the camera layout ID. Locally configured go2rtc channels need the same stream identifier on each installation.

The Camera application saves edits locally and Platform publishes the alias and room through the approved node session. Existing local labels are imported when the camera has no shared labels. If two editors change the same camera at the same revision, the accepted cloud revision is displayed and the other editor can reopen the camera to apply the intended change. Clearing both fields is a shared edit. The camera inventory, account credentials and recordings stay on their existing paths.

### Synchronize the home's default Dreame robot

Update Platform and Dreame on the approved Windows installations enrolled in the same home. Choose **Home default robot** once under **Settings › Account and robot** on any of them. A browser tab that has no robot of its own and no robot chosen earlier in that browser opens this robot. A robot has the same ID on every installation because the ID is derived from its Dreame device ID.

The Dreame engine saves the choice in its data folder, and Platform publishes it through the approved node session and writes the home's value back for the engine. A choice made while disconnected is published when the connection returns. If two computers change the default from the same revision, the first accepted change is kept and the other computer explains that its choice was not kept. Choosing the default sends nothing to a robot and does not switch the robot a page shows.

### Synchronize Dreame shortcuts between Windows installations

Install a Platform and Dreame build containing the replica endpoint on each target PC. Use one of the project's separate node accounts per PC. Use the same home UUID, shared device UUID, floor ID and 32-byte sync key at every installation. The local device UUID comes from its own Dreame data folder and can differ between PCs. The shared device UUID is usually taken from the installation that originally saved the shortcuts. For a floor with no published data, configure the original PC first.

```powershell
.\Manage.cmd cluster-dreame-sync production HOME_UUID PUBLISHABLE_KEY SHARED_DEVICE_UUID LOCAL_DEVICE_UUID FLOOR edit
.\Manage.cmd cluster-pair NODE_EMAIL
```

Use `pull` on a PC that follows the cloud. Enter the existing Dreame sync key when prompted. For each PC, verify the pairing details and approve the node on the same project as described in [Pair and approve](#pair-and-approve). For an `edit` installation, the owner must also delegate writes to the exact device and floor.

```powershell
.\Manage.cmd cluster-owner dreame-writer production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID FLOOR NODE_UUID allow
.\Manage.cmd cluster-status
```

Use `revoke` to withdraw editing permission for that scope. To pair a PC after a lost session, use its same node account. The replica uses Windows DPAPI under the account that runs HomeHub. If a filter restricts request paths, include `/rest/v1/rpc/homehub_shadow_snapshot`, `/rest/v1/rpc/homehub_request_pairing`, `/rest/v1/rpc/homehub_approve_node` and `/rest/v1/rpc/homehub_dreame_writer` for enrollment and editing authorization.

On an already paired PC, run `Manage.cmd cluster-dreame-sync-mode edit` to publish or `Manage.cmd cluster-dreame-sync-mode pull` to follow the cloud. This preserves the sync key, the downloaded definitions, revisions and any pending mutation. The owner's writer grants still apply to each collection. Set the PC to `pull` before withdrawing those grants.

To authorize both collections for one node in a single owner session, run `Manage.cmd cluster-owner dreame-replica-writer production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID FLOOR NODE_UUID allow`. If a request times out, retry the same action. Both grants are idempotent.

For regular cleaning presets, the owner grants edit access to the preset collection separately. Use the same shared vacuum UUID and floor as the shortcut binding. Configure the PC for `edit` if it should publish changes. The `dreameReplica.passes` object reports the current preset sync state.

```powershell
.\Manage.cmd cluster-owner dreame-pass-writer production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID FLOOR NODE_UUID allow
```

Check `dreameReplica` in cluster status. `projected: true` means the local Dreame service was available. On a shadow installation or while the service is stopped, the supervisor can cache a verified encrypted snapshot. When a paired installation has the Dreame service running and the cloud is reachable, it automatically picks up changes made during downtime. A conflict preserves the local copy. To keep a different local version, save it with a different shortcut UUID and name, then make the original shortcut match the desired cloud definition. The owner view shows its current value and revision. Maintain the same device and floor binding when restoring a PC.

## Dreame runs shared between computers

### Coordinate a saved Dreame exclusion shortcut

A shared run lets another computer finish what the first one began. The replica key encrypts the saved plan and the recovery record, and the cloud keeps the ledger. Shortcut synchronization, the simulated pilot and the executor each need their own approval.

Only after hardware qualification, grant `controller` to a computer that submits and `executor` to one that runs. Use the shared device UUID of the replica binding.

```powershell
.\Manage.cmd cluster-owner dreame-history-node production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID FIRST_NODE_UUID controller
.\Manage.cmd cluster-owner dreame-history-node production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID ALWAYS_ON_NODE_UUID executor
```

On the computers themselves, run `cluster-dreame-run enable controller` or `cluster-dreame-run enable executor`.

| Command (`Manage.cmd …`) | Use |
| --- | --- |
| `cluster-dreame-run check` | Read-only comparison of the ledger, the executors and the local engine. Run it on each updated computer. |
| `cluster-dreame-run status` | The run, its stage, `stageRefused`, `pausedBetweenStages`, `controlPaused` and `manualAdmission`. |
| `cluster-dreame-run start SHORTCUT_UUID ALWAYS_ON_NODE_UUID [REQUEST_UUID]` | Submit a shortcut. The same request UUID returns the existing request. |
| `cluster-dreame-run regular-plans` | List the presets that can be shared. |
| `cluster-dreame-run start-regular PRESET_UUID PREFERRED_EXECUTOR_NODE_UUID` | Submit a preset with its room order and pass counts. |
| `cluster-dreame-run cancel RUN_UUID` | Cancel. |
| `cluster-owner dreame-history-order PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID FIRST_NODE_UUID SECOND_NODE_UUID` | The order in which computers are preferred. |

An idle ledger with `role: executor` and `state: ready` means that the computer is ready. An executor can be ready for cleaning while its build cannot handle a shared map hold, so compare `executors.coordinated` with `executors.mapHold`.

**Who runs it.** The preferred executor has the first opportunity. If it is away, another approved one with fresh readiness and a compatible engine claims the run. A stage moves to another computer only at a verified boundary, or after the lease of the first has expired. Each computer serves one shared robot; other robots stay under local control.

**Before it starts.** The computer where the person asks and the executor both check that the robot is idle, that no robot schedule is enabled, that the map is the one the plan was saved on, that the rooms can be cleaned and that the temporary area fits. The checks send nothing. A permanent refusal cancels the run with its reason; a busy robot only delays it.

**What counts as done.** A run advances only on a successful history event that belongs to its stage, for the same robot and floor. An idle or docked robot, elapsed time or a lost reply is not evidence, and the stage waits in review. A stage that needs dust emptying also waits until emptying is seen. A successor never repeats a start to find out what happened.

**Pause, Resume and Stop.** Pause and Resume reach the computer that runs the stage and are sent once. A Pause between stages holds the next one. Stop names its exact run, takes precedence, and is shown apart from the physical confirmation. It stops the cleaning and not the drying of the pads. A replacement computer waits for the previous write window and checks the robot before it stops it.

**Manual commands.** While no run is open, an ordinary command takes a short permit, so two computers never write together. The next command waits for the permit to close or expire. Ordinary cleaning creates no run and continues when the computer shuts down.

### Temporary no-go area

The panel edits the saved areas and adds or removes the chosen one. Adding it checks the current floor and restrictions, leaves the cleaning settings alone and sends no motion. While it is held, ordinary whole-home, room and zone cleaning is available, and native shortcuts and map edits are not.

- Before the write, the added rectangle, a digest of the original restrictions and the customization flag are stored encrypted. The map itself is never uploaded.
- **Remove temporary no-go** works from any approved computer. It queues the restoration without stopping the work and blocks new motion. The area is removed only when the robot is idle, and only that rectangle on that floor.
- A changed map or conflicting restrictions stay in review and are never overwritten.
- A native shortcut can apply the area for its own cleaning only. If its outcome stays uncertain, **Verify Stop and restore map** closes that exact hold.
- **Include in next coordinated cleaning** applies and restores the area at each stage. Release a manually held area first.

### Run on the home computer during a coordinator outage

With the cloud reachable, the robot idle and its journal closed, run `Manage.cmd cluster-dreame-run execution local` on the approved home executor. The cloud then refuses the other computers for this robot, and this one runs programs, separate passes and a native shortcut under a temporary area without Supabase. It still needs the Dreame connection, and must stay awake to send the next stage and restore the area. There is no handoff in this mode.

To return, with the robot idle and the area restored, run `Manage.cmd cluster-dreame-run execution coordinated`. After an interrupted change, retry the same mode on the same computer. A lost cloud connection alone never gives a computer this authority.

Without the cloud in the ordinary mode, the page shows the last ledger state as unverified, reading and local editing continue, and a paired computer sends no competing command. A computer that returns clears its old recovery lock only after it has read the closed run and verified the robot, the floor, the restrictions and idle.

### Still to be verified on the robot

Whether the L20 reports the whole emptying transition and attributes a job after a shutdown in the middle of a stage; a dispatch lost before it was witnessed; Pause or Resume after the dispatching computer disappeared; a Stop with no visible outcome; three computers with sleep, reconnection and mixed versions; and native schedules that interrupt a run. Before a physical trial, verify that the computers use matching builds and the same device and floor, and that no run or map recovery is open.

### Exercise Dreame handoff with simulated stages

The cloud pilot uses one reserved synthetic device per home. It can run on the existing approved replica PCs with the Dreame service stopped. The pilot sends only ledger RPCs and works without a browser. Use owner MFA to grant the fixture to each of the two distinct node UUIDs:

```powershell
.\Manage.cmd cluster-owner dreame-cloud-pilot-node production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL PRIMARY_NODE_UUID allow STANDBY_NODE_UUID
```

On the second PC, run `Manage.cmd cluster-dreame-cloud-pilot enable standby`. On the first PC, run the following:

```powershell
.\Manage.cmd cluster-dreame-cloud-pilot enable primary
.\Manage.cmd cluster-dreame-cloud-pilot prepare 3
.\Manage.cmd cluster-dreame-cloud-pilot status
```

The first PC confirms stage 1 and releases ownership. The standby claims the next epoch and confirms stages 2 and 3. The status includes the owner UUID and confirmed stage count. To test an interrupted stage, repeat with `enable lose-ack` on the first PC. The standby claims after the 15-second lease expires and displays `review` at the same stage. The pilot refuses to advance a stage in review. Use `disable` on each PC at the end of the rehearsal, and `revoke` in the owner command to withdraw its grant. A fixture intentionally left in review remains reserved.

For a separate, isolated LAN rehearsal, use the dedicated coordinator and two approved shadow installations from the LAN qualification procedure. Apply the same migrations. Generate a synthetic device UUID and grant both nodes access on the **LAN** project. The `cluster-dreame-handoff` manual commands use the dedicated `.home.arpa` coordinator.

```powershell
.\Manage.cmd cluster-owner dreame-lan-node https://coordinator.home.arpa LAN_HOME_UUID LAN_PUBLISHABLE_KEY OWNER_EMAIL SYNTHETIC_DEVICE_UUID NODE_UUID allow
.\Manage.cmd cluster-dreame-handoff prepare SYNTHETIC_DEVICE_UUID 2
.\Manage.cmd cluster-dreame-handoff release SYNTHETIC_DEVICE_UUID
```

On the second installation, run `cluster-dreame-handoff claim SYNTHETIC_DEVICE_UUID` followed by `step SYNTHETIC_DEVICE_UUID`. To simulate loss of a response on the second stage, run `lose-ack SYNTHETIC_DEVICE_UUID`. After the 15-second lease expires, the first installation can claim again. It should report `review` at the same stage and refuse `step`. Use a distinct synthetic UUID for each rehearsal. The real Dreame executor continues to use its local recovery journal. Hardware qualification needs uniquely attributable vendor job evidence, independent sessions on the participating PCs and verification of the coordinated write path.

## Lighting pilot

A separate, isolated project where approved computers take turns to switch one test lamp. Apply every migration of `supabase/pilots/lighting`, use Platform and Lighting from the same build, and stop every other Lighting runtime that can reach the lamp, DEV included.

| Command (`Manage.cmd …`) | Use |
| --- | --- |
| `cluster-observe ADAPTER CATALOG_DEVICE_UUID PRIVATE_IPV4` | Fresh discovery and readback against the expected identity. Read-only; it grants nothing. |
| `cluster-power-preflight lighting CATALOG_DEVICE_UUID PRIVATE_IPV4` | Verify the lamp and its main power over one connection. Changes nothing. |
| `cluster-plan climate` / `cluster-plan lighting` | Preview 48 hours, or a given UTC start and end. Without hardware access. |
| `cluster-owner lighting-bind PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL NODE_UUID CATALOG_DEVICE_UUID CATALOG_REVISION` | Approve one computer for one device revision, as its preflight reported. `lighting-unbind` ends at the device UUID. |
| `cluster-lighting-pilot enable CATALOG_DEVICE_UUID PRIVATE_IPV4` / `disable` | Take part on this computer. The address stays on it. |
| `cluster-owner lighting-order PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL FIRST_NODE_UUID …` | Prefer an order of up to three. Without UUIDs it reads the order, and `clear` removes it. |
| `cluster-owner lighting-review-queue PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL` | Occurrences with an uncertain result. |
| `cluster-owner lighting-review PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL EXECUTION_UUID on` (or `off`) | Record the state that the owner saw. The original receipt is kept and is not sent again. |

Check `lightingPilot.writeReady` in `cluster-status`, and begin with a schedule whose whole action is main power. Try each computer alone, then all three, then the preferred one switched off, stopped right after its preflight, and after its claim has expired. For each trial record the occurrence time, the node UUID, the ledger result and `lightingPilot.lastResult`.

A preferred computer has a head start of up to 4.5 seconds inside the 12-second window. A claim can pass to another computer only until dispatch begins. An uncertain result holds the device until the owner reviews it. A new name or room keeps the binding. After a new address, run the preflight there, then disable and enable the pilot.

### Qualify a dedicated LAN coordinator

Use one coordinator for the household's approvals, configuration and dispatch ledger. A supported local origin has the form `https://coordinator.home.arpa` and uses port 443. It uses the same Auth and RPC contracts as the hosted pilot. Internet service is optional for already provisioned accounts when the authority, DNS, clocks and devices are reachable on the LAN. If the local coordinator itself is unavailable, clustered writes stop until coordination returns. A PC must be running and ready at the time the operation is due. [Residential DNS names](https://www.rfc-editor.org/rfc/rfc8375.html)

1. On a dedicated Windows Pro or Enterprise host with hardware virtualization, run the Supabase Docker stack inside a Linux Hyper-V VM. Give the VM a stable LAN address and size it for the services in use. Set the VM and its services to start at boot. Verify on a cold boot before signing in to Windows or Linux. [Hyper-V requirements](https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/get-started/install-hyper-v) · [Supabase Docker requirements](https://supabase.com/docs/guides/self-hosting/docker)
2. Resolve `coordinator.home.arpa` through LAN DNS. Configure the reverse proxy with a certificate for that name from a private CA and set the Supabase external API and public URLs to that HTTPS origin. Allow the household PCs to reach the Auth and Data API through port 443. Restrict Studio and database administration to the management path and avoid forwarding any service port through the internet router. Verify the private CA fingerprint out of band, then trust its root under `Local Computer → Trusted Root Certification Authorities` on each executor. Both the Platform and the Lighting worker validate the certificate and hostname. [Supabase reverse proxy configuration](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https)
3. Apply the repository migrations in order to a new local trial project. Keep `homehub_private` off the exposed Data API schemas. Disable public signup and anonymous Auth. Provision a local owner with TOTP and a separate local Auth user per installation. Use the local project URL, home UUID and publishable or legacy anon key when enrolling clean test installations. Verify backup and restore of the local database and keep the private CA, project secrets and backup protected separately from the application. [Supabase self-hosted Auth settings](https://supabase.com/docs/guides/self-hosting/auth/config)
4. Keep the hosted sandbox and local trial isolated by device and time window. For any production cutover, pause the old authority's dispatch, reconcile ambiguous operations and retain a verified backup before enrolling with the new authority. Verify the selected configuration in the new home before activating any device. Changing an enrolled installation's URL requires a reviewed re-enrollment. Never activate the same physical device against both authorities.
5. With the LAN intact, disconnect its internet uplink during an approved fixture test. From each Windows installation verify DNS resolution, TLS, Auth and snapshot sync. Exercise a fresh login and a session refresh while offline. Reboot the dedicated server and confirm it is available before desktop login. Run a due Lighting operation with each approved PC as the only ready executor, then with all three. Record the lamp state, actual dispatch counts and the coordinator receipts. Stop just the coordinator and confirm no installation dispatches while it is unavailable. Retry with new due occurrences after the coordinator is healthy and reconcile any ambiguous receipt before continuing.

## Shared definitions

### Review and apply a shared definition edit

Use `Manage.cmd cluster-owner definitions-view PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL lighting` to read the Lighting definitions and their current `cursor`. Use `climate` for Climate. Prepare a UTF-8 JSON change file with the same `origin` and `home`, and use that cursor as the expected revision. For an update, copy the complete `value` from the snapshot and edit the needed fields. Reuse the existing record UUID and kind. Use a new record UUID when adding a definition. Use `null` as the value only for an intentional deletion.

```json
{
  "format": 1,
  "origin": "https://PROJECT_REF.supabase.co",
  "home": "HOME_UUID",
  "mutation": {
    "adapter": "lighting",
    "mutationId": "NEW_MUTATION_UUID",
    "expectedRevision": 3,
    "changes": [
      {
        "id": "RECORD_UUID",
        "kind": "schedule",
        "value": {
          "name": "Pilot lamp evening schedule",
          "enabled": false,
          "devices": ["CATALOG_DEVICE_UUID"],
          "cadence": "weekly",
          "days": [0, 1, 2, 3, 4, 5, 6],
          "time": "21:00",
          "end": null,
          "at": null,
          "profile": null,
          "action": {"main_power": false},
          "skipUtc": null,
          "pausedUntil": null
        }
      }
    ]
  }
}
```

Review the file, compute its SHA-256 with `Get-FileHash -Algorithm SHA256`, and run `Manage.cmd cluster-owner definitions-apply PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL REVIEWED_FILE SHA256`. An `applied` receipt reports the new cursor. An exact retry returns the same receipt. If the receipt says `conflict`, read the current definitions and review a new file with a new mutation UUID before applying it. Confirm the new revision in the shared configuration on the approved installations.

### Import initial shared configuration

Use a newly provisioned shadow home and retained backups from one chosen source installation. Choose the closed Climate and Lighting SQLite files from those backups. Use a single dash in place of a component you are leaving out. From the source checkout, create the review file:

```powershell
node platform/cluster/lab.mts initial-preview PROJECT_URL HOME_UUID .\homehub-review.json CLIMATE_SQLITE LIGHTING_SQLITE
```

Review the devices, rooms, groups, profiles and schedules in the JSON. It contains the allowed shared fields. Keep the review file local and compute its SHA-256 after reviewing it. The preview opens the backups read-only and checks that they did not change.

```powershell
$review = (Resolve-Path -LiteralPath .\homehub-review.json).Path
$digest = (Get-FileHash -LiteralPath $review -Algorithm SHA256).Hash
.\Manage.cmd cluster-owner import PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL "$review" "$digest"
```

Apply the initial-import migration to the pilot project before running the owner command. Provide the owner password and authenticator code at the prompts. The operation commits the catalog and both definition sets together, returns their revisions and refuses to overwrite prior shared configuration. If the response is lost, retry with the same review file and digest. Compare the returned revisions with `Manage.cmd cluster-status` on each approved node. The import publishes configuration for shadow use and keeps all hardware writes disabled.

## Lab tools

Use synthetic homes, profiles and devices. These tools run from the source checkout, and nothing they produce reaches a component database or a device.

### Set up a sandbox

1. Provision a separate Supabase project. Apply the SQL files in [`supabase/migrations`](../supabase/migrations) in filename order. For the Lighting pilot, apply the files in [`supabase/pilots/lighting`](../supabase/pilots/lighting) after them, also in filename order. Expose the normal `public` Data API schema. Keep `homehub_private` out of the exposed schemas.
2. In the sandbox Auth dashboard, create an owner test user and three distinct node test users. Use the UUIDs of these Auth users. Register an MFA factor for the owner and obtain a short-lived `aal2` Auth access token. The node access tokens are issued to the three node users by Supabase Auth. Public signup should be disabled on a hosted sandbox.
3. From the sandbox SQL editor, create a home with `insert into homehub_private.homes default values returning id;`. Register the four users with individual `insert into homehub_private.principals (home_id, user_id, role) values (...);` statements. Use the returned home UUID for all four rows, with one `owner` and three `node` rows. There is no client API that changes principal membership.
4. For each node, pass a JSON object containing `origin`, `home`, `publishableKey` and `accessToken` via stdin to `node platform/cluster/lab.mts pair PROFILE`. Use three distinct names such as `lab-a`, `lab-b` and `lab-c`. Each profile gets its own file under `%LOCALAPPDATA%\HomeHubClusterLab`. Obtain the proof directly from the node operator over a trusted channel. Compare the complete public key and node ID. Treat the code as confidential and use it within ten minutes.
5. Pass the owner configuration with the returned object in the `proof` field to `node platform/cluster/lab.mts approve`. Use the independent node settings with `node platform/cluster/lab.mts contact PROFILE` and the owner settings with `node platform/cluster/lab.mts list` to verify the contact. With the owner settings and `nodeId`, use `node platform/cluster/lab.mts revoke`. A subsequent `contact` must fail even with the same unexpired access token. Keep all Auth access tokens out of shell history, files, and repository configuration. The lab client consumes a short-lived access token for each invocation.

### Catalog, definitions and plans

All of these take JSON through stdin, with `node platform/cluster/lab.mts` before the command.

| Command | Use |
| --- | --- |
| `catalog-preview climate PATH` / `catalog-preview lighting PATH` | Read-only list of devices from a **lab** database. |
| `catalog-mutate` | Owner settings with `mutation`: `mutationId`, `id`, `expectedRevision` and `value`. |
| `catalog-sync PROFILE` | A snapshot, then ordered changes. |
| `definitions-preview ADAPTER PATH` | With `{ "bindings": { "VENDOR_ID": "CATALOG_DEVICE_UUID" } }`. |
| `definitions-mutate` | `mutation` with `adapter`, `mutationId`, `expectedRevision` and up to 64 `changes` of `id`, `kind` and `value`. |
| `definitions-sync PROFILE ADAPTER` | A snapshot, then the changes after the stored cursor. |

A new entry has new UUIDs and revision zero. An edit keeps its `id` and names the current revision. `null` as the value deletes. Repeat an unconfirmed request with the same payload and `mutationId`. After a `conflict`, read the current record, decide, and send a new mutation. Put related rows in one batch. A home's catalog holds up to 200 identities, deleted ones included, and server receipts are kept for at least 30 days.

To preview a plan, pass the output of both sync commands as `catalog` and `definitions`, with UTC `afterUtc` and `throughUtc` up to eight days apart, to `./.venv/Scripts/python.exe -m backend.cluster_plan` in `apps/climate` or `./.venv/Scripts/python.exe -m cluster_plan` in `apps/lighting`. Matching actions for the same device and minute become one operation, contradicting ones are held, and a skipped occurrence stays visible.

## Migrations and checks

Use one migration tracking mechanism per project. The Supabase connector records migrations by name with a server-assigned version. Before using CLI push on an existing connector-managed project, reconcile its migration history with repository filenames to avoid replaying SQL that is already applied.

To compare a live project with the migrations, run [`supabase/fingerprint.sql`](../supabase/fingerprint.sql) in its SQL editor and save the result as JSON. The query only reads the catalog. The `cluster-database` CI job stores the same result for the migrations as `homehub-schema.json`. `node scripts/compare-schema.mts homehub-schema.json PROJECT.json` then names every function, column, constraint, index, trigger and permission that differs. Use the CI result of the commit that the project should match.

`20261224000100_dreame_single_definitions.sql` gives each action of a Dreame run one function instead of a chain of wrappers. It changes no data, no permission and no answer. It was applied to production on 2026-12-24. To return to the earlier functions, run the file of the same name in [`supabase/rollback`](../supabase/rollback); CI checks that it restores them exactly. Apply `20261224000200_drop_dreame_wrappers.sql` only after real runs have used the new functions, because the rollback does not work after it. It has not been applied. Until then `compare-schema.mts` reports the older functions as `unexpected`.

`20261224000300_drop_aircare_schedule_v1.sql` removes the AirCare schedule functions of computers from before 2026-12-21. Current computers call only the `_v2` functions. Apply it when every computer is updated and the request log shows no call to `homehub_aircare_schedule_read`, `homehub_aircare_schedule_mutate` or `homehub_aircare_schedule_claim`. It does not depend on the Dreame migrations, and its rollback restores the functions exactly. It has not been applied.

The `cluster-auth` CI job starts a disposable Supabase stack from the same migrations and uses real Auth tokens with PostgREST. It exercises an MFA owner, three distinct test installations, disabled signup, paired and pending states, tenant isolation and revocation of an already-issued token. Its fixture credentials and privileged key belong to the loopback-only test stack. The `cluster-database` job runs the SQL and race tests in a disposable PostgreSQL. Run the ledger tests only there.

## Rules that every change keeps

- **Authority.** Only the ledger decides which computer writes. Access to the database or a fresh heartbeat is not permission. A device with an uncertain result is reconciled before the next command.
- **Ownership.** Each component keeps its own SQLite, engine and native schedules. Only allowlisted names and definitions are shared, with revisions and deletion marks.
- **Credentials.** One Auth account per computer, apart from the owner's. The computer's key is bound to it after the owner has compared the proof. Do not use that key to deliver secrets without a reviewed protocol.
- **Remote access.** The gateway keeps its LAN boundaries. Enrollment, releases and backups are managed locally.
