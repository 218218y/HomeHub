# HomeHub cluster lab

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

AirCare weekly power schedules are shared among approved nodes. The database
admits a single physical device and civil-time minute on the Israel calendar.
A currently available computer with an authenticated local purifier binding
can execute the occurrence. A lost admission response consumes the occurrence,
and a lost command response retains an unknown receipt. If no computer can
claim within the first 12 seconds of the minute, the occurrence is missed.
Editing a schedule is separate from dispatch. New and changed schedules
become eligible from the next minute, after the shared revision is confirmed.
The cloud does not contact the purifier directly. This feature requires
migrations `20261220090000`, `20261220100000` and `20261220100100` and current
Platform, Dreame and AirCare packages. No vendor schedule write is inferred
from Xiaomi authentication.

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

Create, pause, edit or delete schedules in the ordinary Lighting or Climate
screen on a paired installation, including the mounted gateway with a control
account. A view-only account cannot mutate schedules. The local scheduler projects revisions through
Platform, using stable device identities from the schedule. Lighting schedules
that reference local profiles synchronize the resolved action; personal profile
lists and favorites stay local. A concurrent edit is resolved by revision
comparison; the rejected local proposal is retained in the local sync state.

The cloud uses the existing definition and catalog validators. A newly
registered device ID is bound to the household without its IP or credentials.
A shared scheduled action is admitted at most once per physical device and UTC
minute, after checking the current canonical definition revision, exact time,
merged action and caller approval. A lost permit reply or a lost physical reply
is not retried. The regular scheduler remains responsible for local device
readiness, overrides, DST and verified command results. After a computer loses
the cloud connection, it can edit and view schedules; due shared actions wait
for a valid cloud admission. Any other approved, online computer can claim
the occurrence. If none is available within the grace window, it is missed.

Migration `20261220100300_household_schedules.sql` must be installed first.
Update every computer before creating enabled shared schedules. The earlier
Lighting shadow pilot and owner-only definition experiments remain separate
and must not operate on the same device. Existing unsynchronized definitions
should be reviewed before initial convergence, especially if identical rules
were created independently on multiple old installations.

### Xiaomi camera setting feasibility

Open a camera tile's action menu and choose Settings. The dialog reads the
camera's current values through Xiaomi and uses the same power confirmation
and verified readback as the earlier tile control. Both channels on a C500
Dual refer to one physical camera. Home Surveillance and available tracking
switches are read on demand. A write compares the value originally read,
sends one MIoT request and reads the result back. Settings are sourced from
the camera rather than copied to Supabase.

| Model | Home Surveillance read/write | Tracking read/write |
| --- | --- | --- |
| isa.camera.hlc7, isa.camera.hlc9a | service 5, property 1 | unavailable |
| chuangmi.camera.046c04 | 5.1 | motion 2.8 |
| chuangmi.camera.061a03 | 5.1 | human 2.11 |
| mxiang.camera.c301 | 5.1 | motion 2.8 |
| mxiang.camera.c500os | 5.1 | human 2.9, motion 2.8 read-only |
| mxiang.camera.moc006 | 5.1 | human 2.9 |

These property changes were checked on the installed models and restored to
the original values. C500 Dual firmware reported motion tracking 2.8 but did
not confirm a change to it. The additional controls were individually changed,
read back and restored on the owner's installed models:

| Model | Additional verified read/write settings |
| --- | --- |
| isa.camera.hlc7, isa.camera.hlc9a | Indicator light, time watermark |
| chuangmi.camera.046c04 | Indicator light, wide dynamic range, low-light color |
| chuangmi.camera.061a03 | Indicator light, time watermark, low-light color, distortion correction |
| mxiang.camera.c301 | Indicator light, time watermark, low-light color |
| mxiang.camera.c500os | Indicator light, time watermark, low-light color, distortion correction, AI frame |
| mxiang.camera.moc006 | Indicator light, time watermark, distortion correction, AI frame |

The C500 Dual WDR property was not reported during qualification and is only
shown read-only if it becomes readable. Night vision, recording policy,
sensitivity and notification schedules remain outside the settings dialog.
References: [HLC7](https://home.miot-spec.com/spec/isa.camera.hlc7),
[AW200](https://home.miot-spec.com/en/spec/isa.camera.hlc9a),
[SE+](https://home.miot-spec.com/en/spec/chuangmi.camera.046c04),
[C500 Pro](https://home.miot-spec.com/en/spec/chuangmi.camera.061a03),
[C301](https://home.miot-spec.com/en/spec/mxiang.camera.c301),
[C500 Dual](https://home.miot-spec.com/en/spec/mxiang.camera.c500os),
[CW300](https://home.miot-spec.com/en/spec/mxiang.camera.moc006).
Neither [Purifier 4](https://home.miot-spec.com/en/spec/zhimi.airp.mb5) nor
[Purifier 4 mb5a](https://home.miot-spec.com/en/spec/zhimi.airp.mb5a) lists a
native weekly schedule property. Xiaomi cloud automation creation is not
verified by HomeHub's current account integration.

AirCare weekly schedules sync through migration `20261221000100_aircare_schedule_settings.sql`.
An enabled power-on schedule can retain the current mode or select auto,
sleep, favorite or manual mode. Favorite intensity uses the chosen preset
or RPM; manual levels use a reported property. The executor validates the
configuration under the device lock, applies power, mode and intensity in
order, verifies each step and records a partial result if the sequence stops.
Older clients retain power-only schedules and are fenced from extended ones.
Update Platform and AirCare on each participating computer before relying on
the new settings. The occurrence still has a single admission and no replay.

The Dreame map displays a current device-reported progress percentage
from notification property 4.63 when received, and verified completed stage
counts for a coordinated plan. Neither estimated time remaining nor an
area-derived percentage is inferred when the device provides no progress
notification. The measured area and elapsed minutes remain available.

Use synthetic homes, profiles and devices in the lab. The installed Platform can run the read-only shadow agent. The source tools below remain separate from the installed package.

## Installed shadow pilot

Use a separate approved Supabase sandbox and a test Windows profile. Provision one owner account with MFA and a distinct invited Auth account per node using the sandbox procedure below. Each node needs a provisioned membership for the chosen home. Preview and import metadata from one chosen fixture source.

1. In the isolated installation, stop any installed hardware components through `Manage.cmd stop COMPONENT`. Stop separate legacy, portable and DEV instances that can access the test devices. Use `Manage.cmd doctor` to review startup tasks and port ownership. Keep the Hub running.
2. Run `Manage.cmd cluster-shadow PROJECT_URL HOME_UUID PUBLISHABLE_KEY "COMPUTER NAME"`. Only the configured project origin and publishable or legacy anon key are accepted. Enter shadow mode only on the installations selected for the pilot. Shadow mode persists locally, keeps the LAN gateway closed and disables component starts and restores. Keep the current household executor separate from this pilot.
3. Run `Manage.cmd cluster-pair NODE_EMAIL`. Enter the password at the secure prompt. Verify the displayed pairing proof through a trusted channel. From an installed Platform, the owner runs `Manage.cmd cluster-owner approve PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL NODE_UUID PUBLIC_KEY` and enters the password, code from the previously enrolled TOTP authenticator and pairing code at the prompts. `cluster-owner list` takes the same arguments through the owner email. `cluster-owner revoke` takes the same arguments through the node UUID. These commands use an ephemeral MFA session. The installed node maintains its own session under the Windows account that runs the supervisor and stores its refresh credential with DPAPI. Use unique non-owner accounts. Logout and reboot do not make the node a standalone executor.
4. Run `Manage.cmd cluster-status` or open the local management page. Check the approval state, synchronization time and revisions. Expand the shared device and definition lists to see what has reached this installation. The lists require a recently confirmed, approved connection. The agent polls the authorized household snapshot as one unit and stores it atomically in its dedicated state directory. The cached snapshot is for the pilot and is never consumed by the device engines. Approve the same home's three distinct IDs and check convergence. To withdraw access, revoke the node through the owner tool and run `Manage.cmd cluster-sign-out` on the host when available. This removes local session and snapshot state while retaining shadow mode.

Run `Manage.cmd cluster-pause` to stop every request this computer sends to the cloud without signing out or unpairing, and `Manage.cmd cluster-resume` to continue. The pause is stored on disk and survives a restart; local engines keep working. A Dreame run in progress blocks the pause unless you pass `force`. Pause each computer separately.

On a synced shadow installation with the matching Climate or Lighting component installed, run `Manage.cmd cluster-observe ADAPTER CATALOG_DEVICE_UUID PRIVATE_IPV4`. This performs fresh discovery and readback against the expected vendor ID. A different identity, failed read, stale snapshot or changed catalog row invalidates the observation. This operation reports only the observed identity and capabilities. The LAN address and device state stay local. The result grants no write authority and must be repeated at the appropriate boundary in a future clustered executor.

For a Lighting device, `Manage.cmd cluster-power-preflight lighting CATALOG_DEVICE_UUID PRIVATE_IPV4` verifies discovery and the main power state on one TCP connection while holding the local Lighting hardware exclusion. The command opens a read-only preflight from the installed, verified adapter and issues no power change.

### Lighting pilot permissions and ambiguous outcomes

For an approved test device, the owner can use `Manage.cmd cluster-owner lighting-bind PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL NODE_UUID CATALOG_DEVICE_UUID CATALOG_REVISION`. Use the device and revision reported by that node's power preflight. `lighting-unbind` takes the same arguments through the catalog device UUID. A binding applies to one approved installation and one catalog revision.

After an ambiguous write, `Manage.cmd cluster-owner lighting-review-queue PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL` lists occurrences once their receipt window has closed. Verify the lamp's current main power through a fresh preflight on an approved node or inspect the lamp directly. Record the observed state with `Manage.cmd cluster-owner lighting-review PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL EXECUTION_UUID on` or use `off`. The ledger retains the original receipt, the owner's observed state and when the owner reviewed it. Review allows subsequent occurrences and keeps the original occurrence closed to further dispatch.

Run `Manage.cmd cluster-plan climate` or `Manage.cmd cluster-plan lighting` to preview the next 48 hours using the installed component's scheduling rules and the recently synchronized revisions. You can pass a start and end in UTC ISO format, such as `2026-12-06T18:50:00Z 2026-12-06T19:10:00Z`. Read the `conflicts`, `occurrences` and `operations` against the returned catalog and definition revisions. The preview performs no hardware I/O. If the snapshot changes during planning, run the preview again. Shorten the window if the resulting plan is too large.

The installed pilot uses manual Auth account and household provisioning. For running the agent before login, use the existing `Manage.cmd server-startup on` under the Windows identity that enrolled the node. Verify startup off the test PC after reboot. [Windows startup procedure](operations.md)

### Schedule a single test lamp from approved installations

Use an approved test window, a noncritical Yeelight lamp and the isolated project with the Lighting pilot migrations. Stop every independent Lighting runtime that can reach that lamp, including standalone and DEV instances on other computers. On each approved test installation, run a power preflight and have the owner bind its device and catalog revision. Then run `Manage.cmd cluster-lighting-pilot enable CATALOG_DEVICE_UUID PRIVATE_IPV4` on each selected installation. The address stays on that computer. The worker keeps the local hardware lock while active and verifies identity anew before it asks the coordinator to claim an occurrence.

Check `Manage.cmd cluster-status` for `lightingPilot.writeReady`. Start with an enabled schedule whose entire action is main power on or off. Exercise it with one approved installation running at a time and then with all three running. Compare the device state with `lightingPilot.lastResult` on the installation that dispatched the occurrence and the corresponding row in the sandbox ledger. Remove local activation with `Manage.cmd cluster-lighting-pilot disable`. To withdraw server permission, use the owner's unbind command or revoke the installation. Investigate an uncertain result through the owner review procedure before scheduling another action on that device.

Apply every migration of `supabase/pilots/lighting` before activating this candidate. Every approved and bound executor is eligible by default. To prefer an order, identify each computer's node UUID with `Manage.cmd cluster-status` and run `Manage.cmd cluster-owner lighting-order PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL FIRST_NODE_UUID SECOND_NODE_UUID THIRD_NODE_UUID`. You can list fewer than three and leave the remaining nodes with equal preference. Omit the node UUIDs to read the order or pass `clear` to restore equal preference. These commands require owner MFA.

A verified peer in a higher position gets a head start for that lamp. A missing peer with a recent readiness report can delay a fallback by up to 4.5 seconds from the due time. Every eligible computer can compete for the remainder of the 12-second window. An interrupted claim can transfer only until dispatch begins. Test with the preferred PC powered down, after stopping it immediately following preflight, and after its claim expires. Use the same Supabase project for all three PCs. In the hosted pilot the fourth computer is independent of scheduled execution.

Use the Platform and Lighting packages from the same build with `clusterPowerWorker=4`. For each physical trial record the occurrence time, node UUID, ledger result and `lightingPilot.lastResult` from the dispatching PC. The result separates authorization, local wire evidence and coordinator confirmation. Its `timingsMs` values cover device preflight, claim, begin, wire and finish. An unconfirmed occurrence still goes through owner review even when the worker observed the requested state.

Renaming the same device or changing its room keeps the binding. Each PC verifies the updated revision and the device again before dispatch. If DHCP changes the address, run a new read-only preflight at the new address against the same catalog device, then disable and enable the local pilot with the verified address. Test at the old address too and check that a different vendor ID or ambiguous reply cannot reach the send path.

The Platform records the project and home as enrollment data in both the installed code directory and the retained data directory. If the network configuration is missing or conflicts with that enrollment, HomeHub stays in shadow mode and reports a configuration error. Recover a matching configuration from the original installation, or contact the household owner before re-enrolling. An older Platform package without the enrollment guard is blocked on an enrolled installation.

### Qualify a dedicated LAN coordinator

Use one coordinator for the household's approvals, configuration and dispatch ledger. A supported local origin has the form `https://coordinator.home.arpa` and uses port 443. It uses the same Auth and RPC contracts as the hosted pilot. Internet service is optional for already provisioned accounts when the authority, DNS, clocks and devices are reachable on the LAN. If the local coordinator itself is unavailable, clustered writes stop until coordination returns. A PC must be running and ready at the time the operation is due. [Residential DNS names](https://www.rfc-editor.org/rfc/rfc8375.html)

1. On a dedicated Windows Pro or Enterprise host with hardware virtualization, run the Supabase Docker stack inside a Linux Hyper-V VM. Give the VM a stable LAN address and size it for the services in use. Set the VM and its services to start at boot. Verify on a cold boot before signing in to Windows or Linux. [Hyper-V requirements](https://learn.microsoft.com/en-us/windows-server/virtualization/hyper-v/get-started/install-hyper-v) · [Supabase Docker requirements](https://supabase.com/docs/guides/self-hosting/docker)
2. Resolve `coordinator.home.arpa` through LAN DNS. Configure the reverse proxy with a certificate for that name from a private CA and set the Supabase external API and public URLs to that HTTPS origin. Allow the household PCs to reach the Auth and Data API through port 443. Restrict Studio and database administration to the management path and avoid forwarding any service port through the internet router. Verify the private CA fingerprint out of band, then trust its root under `Local Computer → Trusted Root Certification Authorities` on each executor. Both the Platform and the Lighting worker validate the certificate and hostname. [Supabase reverse proxy configuration](https://supabase.com/docs/guides/self-hosting/self-hosted-proxy-https)
3. Apply the repository migrations in order to a new local trial project. Keep `homehub_private` off the exposed Data API schemas. Disable public signup and anonymous Auth. Provision a local owner with TOTP and a separate local Auth user per installation. Use the local project URL, home UUID and publishable or legacy anon key when enrolling clean test installations. Verify backup and restore of the local database and keep the private CA, project secrets and backup protected separately from the application. [Supabase self-hosted Auth settings](https://supabase.com/docs/guides/self-hosting/auth/config)
4. Keep the hosted sandbox and local trial isolated by device and time window. For any production cutover, pause the old authority's dispatch, reconcile ambiguous operations and retain a verified backup before enrolling with the new authority. Verify the selected configuration in the new home before activating any device. Changing an enrolled installation's URL requires a reviewed re-enrollment. Never activate the same physical device against both authorities.
5. With the LAN intact, disconnect its internet uplink during an approved fixture test. From each Windows installation verify DNS resolution, TLS, Auth and snapshot sync. Exercise a fresh login and a session refresh while offline. Reboot the dedicated server and confirm it is available before desktop login. Run a due Lighting operation with each approved PC as the only ready executor, then with all three. Record the lamp state, actual dispatch counts and the coordinator receipts. Stop just the coordinator and confirm no installation dispatches while it is unavailable. Retry with new due occurrences after the coordinator is healthy and reconcile any ambiguous receipt before continuing.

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

Apply migration `20261220090000_dreame_default_device.sql`, then update Platform and Dreame on the approved Windows installations enrolled in the same home. Choose **Home default robot** once under **Settings › Account and robot** on any of them. A browser tab that has no robot of its own and no robot chosen earlier in that browser opens this robot. A robot has the same ID on every installation because the ID is derived from its Dreame device ID.

The Dreame engine saves the choice in its data folder, and Platform publishes it through the approved node session and writes the home's value back for the engine. A choice made while disconnected is published when the connection returns. If two computers change the default from the same revision, the first accepted change is kept and the other computer explains that its choice was not kept. Choosing the default sends nothing to a robot and does not switch the robot a page shows.

### Synchronize Dreame shortcuts between Windows installations

Install a Platform and Dreame build containing the replica endpoint on each target PC. Use one of the project's separate node accounts per PC. Use the same home UUID, shared device UUID, floor ID and 32-byte sync key at every installation. The local device UUID comes from its own Dreame data folder and can differ between PCs. The shared device UUID is usually taken from the installation that originally saved the shortcuts. For a floor with no published data, configure the original PC first.

```powershell
.\Manage.cmd cluster-dreame-sync production HOME_UUID PUBLISHABLE_KEY SHARED_DEVICE_UUID LOCAL_DEVICE_UUID FLOOR edit
.\Manage.cmd cluster-pair NODE_EMAIL
```

Use `pull` on a PC that follows the cloud. Enter the existing Dreame sync key when prompted. For each PC, verify the pairing details and approve the node on the same project as described in the shadow enrollment instructions. For an `edit` installation, the owner must also delegate writes to the exact device and floor.

```powershell
.\Manage.cmd cluster-owner dreame-writer production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID FLOOR NODE_UUID allow
.\Manage.cmd cluster-status
```

Use `revoke` to withdraw editing permission for that scope. To pair a PC after a lost session, use its same node account. The replica uses Windows DPAPI under the account that runs HomeHub. If a filter restricts request paths, include `/rest/v1/rpc/homehub_shadow_snapshot`, `/rest/v1/rpc/homehub_request_pairing`, `/rest/v1/rpc/homehub_approve_node` and `/rest/v1/rpc/homehub_dreame_writer` for enrollment and editing authorization.

On an already paired PC, run `Manage.cmd cluster-dreame-sync-mode edit` to publish or `Manage.cmd cluster-dreame-sync-mode pull` to follow the cloud. This preserves the sync key, the downloaded definitions, revisions and any pending mutation. The owner's writer grants still apply to each collection. Set the PC to `pull` before withdrawing those grants.

To authorize both collections for one node in a single owner session, run `Manage.cmd cluster-owner dreame-replica-writer production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID FLOOR NODE_UUID allow`. If a request times out, retry the same action. Both grants are idempotent.

For Dreame 0.2.10 regular cleaning presets, the owner grants edit access to the preset collection separately. Use the same shared vacuum UUID and floor as the shortcut binding. Configure the PC for `edit` if it should publish changes. The `dreameReplica.passes` object reports the current preset sync state.

```powershell
.\Manage.cmd cluster-owner dreame-pass-writer production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID FLOOR NODE_UUID allow
```

Check `dreameReplica` in cluster status. `projected: true` means the local Dreame service was available. On a shadow installation or while the service is stopped, the supervisor can cache a verified encrypted snapshot. When a paired installation has the Dreame service running and the cloud is reachable, it automatically picks up changes made during downtime. A conflict preserves the local copy. To keep a different local version, save it with a different shortcut UUID and name, then make the original shortcut match the desired cloud definition. The owner view shows its current value and revision. Maintain the same device and floor binding when restoring a PC.

### Coordinate a saved Dreame exclusion shortcut

The versioned hosted path uses recovery checkpoint migration 019 and unstarted requeue migration 020 after migrations 016–018. Qualify the migrations and matching Platform and Dreame builds on an isolated project. Verify both replicas can read the selected robot. The replica key encrypts the saved plan and recovery record. Shortcut sync and the synthetic pilot have separate owner approvals from the executor.

Only after hardware qualification, grant `controller` to a submitting node and `executor` to the always-on node. Use the same shared device UUID from the existing Dreame replica binding.

```powershell
.\Manage.cmd cluster-owner dreame-history-node production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID FIRST_NODE_UUID controller
.\Manage.cmd cluster-owner dreame-history-node production HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID ALWAYS_ON_NODE_UUID executor
```

Enable `cluster-dreame-run enable controller` on the first PC and `cluster-dreame-run enable executor` on the second. An already paired PC keeps its node account, replica binding and sync mode. Check `cluster-dreame-run status` on the second PC after it publishes readiness. With an idle ledger, `role: executor` and `state: ready` confirm readiness without starting the robot. Submit with `cluster-dreame-run start SHORTCUT_UUID ALWAYS_ON_NODE_UUID [REQUEST_UUID]`. Once the queue confirms the request, the first PC can sleep. A retry with the same request UUID reports the existing request. The preferred executor gets the first opportunity to claim the run. If unavailable, another approved executor with fresh device readiness can claim it. Run `cluster-dreame-run status` on either PC and use `cluster-dreame-run cancel RUN_UUID` to cancel.

With migration 022, set an order across approved computers through `cluster-owner dreame-history-order PROJECT_URL HOME_UUID PUBLISHABLE_KEY OWNER_EMAIL SHARED_DEVICE_UUID FIRST_NODE_UUID SECOND_NODE_UUID`. The order applies when selecting a new owner. Every candidate still needs its own executor grant and a fresh readiness report from a compatible engine. An offline preferred computer can be skipped. When all computers are offline, the existing device action may finish and the first eligible computer to reconnect can reconcile the journal. The original executor can report its durable completion evidence after reconnecting. A stage with no attributable completion stays in review.

The current Dreame supervisor stores one replica/run binding per PC. The durable `coordinated.lock` identifies the local device UUID for that binding. Switching views preserves the binding and the separate robot runtimes. The other robot uses local control when it is outside coordination. A malformed binding fails closed. Account recovery and local selection use their own account checks. The physical write gate belongs to each runtime, so selecting another robot can finish while the first robot is cleaning. Simultaneous coordinated runs on separate robots would require separate supervisor bindings.

With migration 023, an armed controller or executor can use the ordinary command controls when the cloud ledger has no open run. The supervisor gets a short device permit for that individual manual command. Other computers wait for the permit to expire, and submission of a coordinated run waits for the same boundary. Map display preferences and stopping the drying cycle use their existing local controls. During coordinated cleaning, the standard Pause and Resume commands reach the current executor and operate on its verified stage. Stop records a shared cancellation. Other commands that would replace or alter an active stage wait until it has been stopped and restored.

Migration 024 keeps manual admission, coordinated start and control transitions under the existing home lock. A live manual permit belongs to one request, including when both requests are from the same computer. The executor claims each physical pause or resume once. A receipt from an expired claim or different stage, epoch or engine generation cannot be marked verified. The matching Dreame build routes the executor's own Pause and Resume through that shared path and gives Stop priority over locally pending controls.

An accepted Pause holds the next stage in the ledger, including after a change in executor. At a ready stage boundary, Pause and Resume are ledger changes and need no physical command. In supported clients, `pausedBetweenStages` and `controlPaused` in `cluster-dreame-run status` identify that hold. When a prior stage has verified evidence and the next is ready, the current executor can release its lease to a higher-ranked executor with at least 20 seconds of continuous readiness. The successor receives a new epoch for the same stage. Stage zero, active motion, pending cleanup and a held boundary do not use this transfer.

The dispatcher renews its lease separately from stage observation. Before changing the robot, it stores the exact additional no-go rectangle, a digest of the original restriction group and map topology, and the original customization flag. Supabase holds the encrypted record. The original map and complete restriction list stay off Supabase.

If the dispatcher drops out before that encrypted recovery record exists, the replacement can return the same stage to the queue under a new lease. The device cannot have received a write through that attempt. Cancellation at this point closes the run without sending Stop to the robot. If the recovery record exists, the evidence and cleanup rules below apply.

The dispatcher records the exact Dreame end-event proof as soon as it can tie the event to the stage. If the dispatcher drops out before cleanup, an authorized replacement can verify that proof against Dreame history and restore the temporary restriction before advancing. After cancellation, a replacement can clean up once the robot is verifiably idle and the previous write window has closed. The engine checks the live restriction group and removes only the recorded rectangle. Conflicting changes stay in review. An expired permit cannot revoke a command already sent to the robot. If the stage has no attributable completion evidence, it stays in review and the original dispatcher can still submit a matching local receipt when it returns.

With 024, this path covers saved exclusion shortcuts. A cancellation accepted after the original executor disappears can still require physical stop or confirmed idle before the replacement can restore the restriction. The synthetic rehearsal exercises the ledger without device writes. Apply 024 only after validating it on an isolated database and confirming the target ledger has no open or review run. Update Platform and Dreame on each participating PC. Older clients can still read the existing ledger response shape, but use their earlier control behavior until upgraded.

Apply migration 029 before updating the Platform and Dreame pair on every executor. Stop is accepted once cancellation is recorded in the ledger. The dashboard reports physical idle and map recovery as separate steps. The original engine can reserve Stop immediately. A replacement waits for the previous write window and checks the physical device, floor, restriction and active cleaning target. After a lost reservation, a replacement can reserve again when the original reservation expires. A committed permit remains spent unless its engine explicitly confirms it sent nothing. After an uncertain dispatch, a compatible executor may record fresh idle observations once that permit expires. A different activity, inconclusive telemetry or a changed map keeps the run in review. The stop command targets cleaning and preserves independent pad drying. Older executors follow their earlier protocol, so qualify takeover with every participating PC updated.

Sequential saved room plans can use the same coordinator on compatible executors. Save the room selection and both pass counts as a regular preset for the active map with customized room cleaning turned off. List the eligible local presets and submit the selected ID:

```powershell
.\Manage.cmd cluster-dreame-run regular-plans
.\Manage.cmd cluster-dreame-run start-regular PRESET_UUID PREFERRED_EXECUTOR_NODE_UUID
```

The command preserves the saved room order and passes, including asymmetric 1–3 counts, with separate sweep and mop stages and no map exclusion.

Migration 026 and matching Platform and Dreame builds extend the journal to plans that need separate stages for whole-home, room and zone cleaning. Ordinary Start, room and zone cleaning and native Dreame shortcuts use the vendor command with their original settings. On a bound PC a short dispatch permit serializes competing writes with the shared ledger. Ordinary cleaning needs no executor and creates no run. Once accepted by Dreame, it can continue if the initiating PC shuts down. If a selected pass combination requires multiple commands, the dashboard requires a compatible executor and a valid current map before offering a coordinated start.

Starting a saved private exclusion shortcut on a bound PC submits an immutable copy to the same run ledger. The submitting engine checks the saved document and selected map, applies the requested pass counts and levels to the copy, and keeps the saved definition unchanged. The user sees when the cloud has accepted the run. Ordinary editing and replica CAS updates use the definition lock while the engine cleans.

The **Temporary no-go area** panel is one row: a switch that adds or removes the chosen area, and the area's name, which opens the saved areas for selection, editing and deletion. It edits the saved rectangle and clearance independently of cleaning. Existing synchronized definitions retain their IDs and wire format. Applying a saved area checks its coordinates against the current active saved floor and captures the current restriction baseline, even after routine room-layout revisions. **Add temporary no-go** leaves cleaning settings alone and sends no motion commands. Use **Remove temporary no-go** from any approved controller or executor to request restoration. Select rooms, zones, modes and passes through the ordinary cleaning controls. Native Dreame shortcuts offer an optional automatic application and restoration for that shortcut's cleaning.

If an executor disconnects after the map write, the replacement reads the map against the encrypted recovery checkpoint. A matching restriction confirms the hold without a repeated write. If the map is uncertain, the dashboard retains the removal action. Recovery waits for the robot to be idle and removes only the verified temporary rectangle on the same floor. A changed topology or conflicting restrictions leave the slot in review. The ledger releases the slot after restoration readback. Test 036 on an isolated database and stage matched builds across participating PCs before enabling the feature on the live project.

Migration 037 and matching Platform, Dreame and Hub builds allow ordinary whole-home, room and zone cleaning while the temporary restriction is verified. The initiating controller acquires the existing short dispatch permit directly. The engine checks device identity, the active floor and the exact live restriction group before starting or resuming. Pause and **Stop cleaning** affect the physical job and preserve the restriction. **Remove temporary no-go** queues restoration without stopping the job. While removal is pending, new motion is blocked. Cleanup waits for an idle readback, outstanding permits and the vendor's telemetry propagation window. Native shortcuts and map edits remain unavailable during a hold. The old manual RPC still blocks every write through that path during a hold, and old Hold removal clients need an update before they can request removal through the dashboard.

Migration 041 closes expired native-shortcut consent atomically with admission. A controller that definitively did not deliver the admitted request can report that exact request to the ledger. If nothing was dispatched, the executor can recover the restriction as soon as the robot, vendor catalogue and map are verified safe. A lost dispatch reply retains uncertainty and requires completion evidence. Deploy the migration and update Platform and Dreame on the executors before testing the automatic workflow. A manually held area can be used for native ordinary cleaning; a separate coordinated multi-stage plan requires the manual hold to be released first.

Migration 042 allows a verified Stop of an admitted native shortcut to close its cleaning obligation while preserving the original admission record. The executor still validates physical idle, the vendor catalogue, the original restriction digest and the cleanup permit before it removes the area. A ready, authorized initiating PC is selected for a new dashboard plan or map hold. The configured computer order selects a fallback if that PC is unavailable. New ordinary coordinated plans retain the executing computer at verified stage boundaries while it is available. Each PC that should execute needs its own owner-approved `dreame-history-node ... executor` binding and local `cluster-dreame-run enable executor` setting.

If a native shortcut's outcome is still uncertain after a removal request, **Verify Stop and restore map** is available in the area panel. The request is bound to that exact hold and is refused if the run changes. An approved controller can request it even while another PC owns recovery. If a physical Stop or the restriction baseline cannot be verified, the dashboard keeps the recorded recovery state.

Migration 043 lets the user select **Include in next coordinated cleaning** for a saved no-go area while configuring separate passes in the regular dashboard. The immutable plan preserves the ordinary all/rooms/zone target and both counts. Each coordinated stage has its own verified restriction application and restoration under the same run. The next stage uses the verified restored map signature from the prior stage, including after takeover. A changed restriction group or map identity still requires review. The executor readiness capability prevents an older engine from claiming this extended plan. Release any manually held area before selecting the area for a new coordinated run so there is only one map recovery obligation on the robot.

When Supabase is unreachable, the dashboard retains the last ledger state and marks it unverified. Safe reads and local definition edits remain available through the bridge. A shortcut can be renamed without fetching fresh geometry. A stale rename must reload the latest definition before retrying. To measure cloud admission, inspect `manualAdmission` in `Manage.cmd cluster-dreame-run status`. Its in-memory sample count and p95 cover successful admission RPCs on that computer. They exclude vendor dispatch and readback. Compare them at each participating computer after updating and reconnecting.

Run `Manage.cmd cluster-dreame-run check` on each updated computer for a read-only check. Compare `ledger.state`, `executors.coordinated` and `executors.mapHold`. A controller can read the ledger even when every executor is offline. An executor can be ready for cleaning while its installed Platform or Dreame build cannot handle a shared map hold. `localEngine.reason` distinguishes an unavailable robot, the wrong floor and local recovery. Only `role: executor` with fresh, authorized readiness counts toward ownership. The check reads local status and the ledger. It sends no device commands, validates no physical handoff, and measures only the ledger read.

### Run on the home computer during a coordinator outage

On the approved home executor, while Supabase is reachable and the vacuum and its journal are idle, run `Manage.cmd cluster-dreame-run execution local`. The command reserves physical execution for this installation before enabling the local engine. Other installations can still synchronize definitions and the cloud rejects their dispatch requests for this robot. Use the home computer's HomeHub page locally or through its gateway. The page identifies local execution and the absence of run handoff.

Once enabled, the home computer can start and run ordinary programs, independent passes and a native shortcut under a saved temporary area without Supabase. It still needs a working Dreame connection. The engine journals the map change before writing and restores it after verified completion or a verified Stop. An uncertain native start retains the area for review and can be reconciled by a verified Stop. The robot may finish a native job on its own, but the PC must be awake to send subsequent HomeHub stages and restore a temporary area.

With the robot idle and the temporary area restored, run `Manage.cmd cluster-dreame-run execution coordinated` to release local authority once Supabase is available. The engine stops accepting local writes before the cloud admits another computer. After an interrupted change, retry the same mode on the same PC. An unavailable cloud connection or stale readiness alone never grants local authority to an installation.

A coordinated start is checked twice. The computer where the person asks first runs the same read-only checks as the executor: robot idle, no enabled schedule, the map the shortcut or plan was saved on, rooms that can be cleaned and a temporary zone that fits and is not already covered. A failed check refuses the request with its reason, and no shared run is created. The executor repeats the checks before any map write. If its engine refuses a stage, `stageRefused` in `Manage.cmd cluster-dreame-run status` names the run, the stage and the reason. A permanent reason returns the unstarted stage to the queue at once and cancels the run, so the page stops waiting. A robot that is busy only delays the stage. Every one of these checks reads the robot and sends nothing.

The supervisor has a separate authenticated admission wait for the bound robot. The previous periodic check remains available across component versions. When the coordinator cannot establish authority, a bound PC does not issue a competing command. The interface keeps local views and definition editing available where the data is accessible.

The server selects the preferred approved executor. Only engines that report extended plan compatibility can claim these runs. Whole-home plans send native whole-home passes, each under its own verified stage. Room and zone passes use the native repeat count. Combined passes count once for sweeping and once for mopping, and only the remaining work is scheduled separately. A coordinated run advances only when the dispatcher can attribute a successful history event to the previous stage. If the selected zones are missing from the live map frame, or the physical task no longer agrees with the plan, it stays in review. Hardware qualification of these scopes remains pending.

Migration 027 closes a manual permit when its local engine received a positive device acknowledgment, verified the action or sent no write. Pause, Resume and Stop still get separate permits, including on the same PC. If the outcome is uncertain, the next operation waits for the existing short permit to expire. The supervisor uses the same request ID while waiting and does not attach a manual Stop to a different coordinated run that appeared in the meantime. The completion RPC depends on the 023–024 manual-permit schema and does not activate the extended cleaning feature from 026.

Migration 028 lets the dashboard distinguish the configured preferred computer from a compatible, recently seen executor. Plans that need shared execution wait for a compatible executor and a fresh ledger view. Ordinary cleaning and supported native pass choices use the native control path. If the journal view is stale, the dashboard keeps existing run context and indicates that it is waiting for an update.

A returning computer can clear its old local recovery lock after it reads the corresponding terminal run and independently verifies the physical device, floor, original restriction group, room-profile setting and idle state. Reconciliation only records the local result. A different restriction group or room-profile setting retains the lock for review.

When dust emptying is required between sweeping and mopping, the engine persists the cleaning evidence independently before servicing the station. The coordinator may advance only after the required station service is confirmed. If an executor disappears before publishing attributable stage evidence, the run may still require review, even when the robot is back at the dock.

Migrations 030–031 use the existing run ledger. With 030, an approved controller can record a Pause or Resume for the exact run during lease loss or review. The dashboard shows the latest request separately from physical confirmation. While a cleaning stage is active, only its original dispatcher can deliver that physical control under a live permit. The next verified stage boundary honors the latest request. Stop takes precedence, and a lost physical reply leaves the control unconfirmed. A returning PC can report an older local recovery record while another run is active. It waits for the active run to close before attempting local reconciliation.

With 031 and matching builds, the dispatcher seals its pre-start history baseline with the replica key and waits for acknowledgement of that exact stage intent before sending a cleaning command. The recovery snapshot and stage intent have independent authentication. The baseline is evidence for reconciliation, and a later executor still needs an attributable completion proof before advancing. A lost command reply, elapsed time or idle telemetry alone leaves the run in review. Deploy 029, 030 and 031 in order on the same project and qualify the Platform and Dreame pair on each participating PC.

Migration 032 lets the dispatcher share a separately encrypted observation of the exact active cleaning target. After the dispatcher's lease is lost, an approved successor can inspect the running stage without issuing a command. It can record completion only for the matching robot and floor, with a retained history baseline and one attributable successful vendor event. The existing cleanup and fencing rules still govern the next stage. If the dispatcher disappeared before reporting matching activity, another job may have intervened, or the stage requires unverified dust emptying, the run stays in review. The successor never repeats the original Start to find out what happened.

Migration 033 requires Stop to name the exact coordinated run. An old request cannot cancel a newer run. Update Platform, Dreame and Hub on each participating PC when enabling this migration. The Dreame dashboard and the local and remote HomeHub shortcuts preserve the run identity on all three controls. The local engine persists the request ID and target before offering it to the supervisor, and can submit it within 30 seconds of the original request after restart. A cloud acknowledgement is reported separately from physical verification.

The dispatcher can reconcile an expired Pause or Resume permit by reading the same active stage. A successful readback closes the latest matching revision. An inconclusive read does not trigger another physical command. If a committed Stop has expired and idle is still unverified, the dashboard identifies the uncertainty. The run remains available for read-only reconciliation and map recovery when the robot is idle.

Migration 034 records cleaning completion separately from required dust emptying on a witnessed sweep-to-mop stage. An approved successor can verify emptying when fresh station readings show a full active-to-idle transition at the dock and a unique cleaning history event still matches that stage. Its observation never sends a station command. A docked or idle reading alone leaves the stage in review. Verified emptying only permits the existing map and settings recovery workflow, and a cancelled run cannot advance. Include 033 before 034 and use matching Platform and Dreame builds before testing handoff.

Migration 035 allows the same executor to read back its still-live Stop permit when the database commit response is lost before it has called the physical bridge. Readback preserves the original expiry and does not replace a permit. A crash after entering the physical path still requires observation of the robot's state, since the Stop may already have reached the device.

Before the physical L20 exercise, verify migration history and active RPC capabilities, check that all participating PCs use matching builds and report the same device and floor, and confirm that no active run or map recovery is pending. The controlled trial still needs to verify whether L20 reports the complete emptying transition and whether its history can attribute the job after a mid-stage shutdown. Remaining cases are a dispatch lost before its witness, physical Pause or Resume on a stage whose dispatcher disappeared, a committed Stop with no verifiable physical outcome, and replacement of a running plan after verified restoration.

Full release qualification also covers stale local recovery while a newer run is active, three-PC sleep and reconnect, mixed versions, the computer management and readiness view, and measured state propagation over the existing polling path. Exercise native Dreame schedules and interruptions separately because they can change the physical task outside HomeHub's run ledger.

### Exercise Dreame handoff with simulated stages

For HomeHub Production, apply the 016 ledger migration and the 017 fencing migration in order through the [Supabase migration API](https://supabase.com/docs/reference/api/v1-apply-a-migration). Check [migration history](https://supabase.com/docs/reference/api/v1-list-migration-history) by name. Hosted migration timestamps are assigned by the Management API. If 016 is already installed and 017 is pending, first check that there are no active or review runs.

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

## Source baseline

The review baseline is `9f49a6bfd59837370701461b16a39fcafbacd7e4`. The [Windows source CI](https://github.com/218218y/HomeHub/actions/runs/47648829283) passed for that exact commit. Before deploying a cluster build, run the installed Windows and hardware exercises in [acceptance.md](acceptance.md), including startup before login and an upgrade, rollback and recovery drill.

| Component | Write paths to cover before activation | Data ownership |
| --- | --- | --- |
| Climate | The API controls devices and groups. The local worker sends scheduled commands. Restore can reintroduce schedule definitions. | The component owns its SQLite devices, groups, schedules, settings and receipts. LAN discovery and controller sessions are local. |
| Lighting | Manual and bulk controls, profiles, preview start and restore, timer and defaults, the local worker, and restore all need coverage. | The component owns its SQLite records and local Yeelight ownership. Schedule actions can resolve through a profile. |
| Switcher | Power and auto-shutdown writes and native schedule slot updates go through the LAN control path. | The device owns the schedule slots. Local SQLite owns preferences and receipts. Discovery identities, endpoints and any optional token are separate from shared preferences. |
| Dreame | Commands, drive, maintenance, native schedule and map operations go through the Rust engine. The account vault owns session refresh. | Schedules live on the device or vendor service. Map caches, local receipts and `session.dpapi` stay with the engine. |
| Camera | Camera and account APIs cover PTZ, talk, power/privacy and enrollment. go2rtc and the bridge have separate media and configuration paths. | Media stays on the data plane. `camera-xiaomi.dpapi` and `go2rtc.yaml` are sensitive. Discover and verify each identity and channel before binding it. |
| AirCare | The LAN MIoT API writes device state. Local enrollment imports a token into a DPAPI vault. | The component owns SQLite registration and history. The token vault is separate. Its Gateway route remains disabled. |
| Hub and Platform | Local API, Gateway, supervisor maintenance, upgrade, restore and startup tasks can affect the component write paths. | Registry and rollback continue to belong to Platform. [Component runtime and schema registry](../config/apps.json) · [Startup and release](operations.md) |

## Architecture decisions

- **Authority.** PostgreSQL will arbitrate clustered writes against a verified device binding and a canonical operation. Access to the database or an active heartbeat is insufficient authority for I/O. A device with uncertain delivery requires reconciliation before another dispatch. If coordination is unavailable, a clustered write yields to the existing read paths and reports its status. Hardware integration requires complete dispatch coverage, verified scheduler deadlines and a rollout that excludes legacy workers. The initial handover target is 3–5 seconds in a healthy lab, within the original scheduling deadlines.
- **Ownership.** Keep each component's local SQLite, runtime and native schedule semantics. The lab replicates allowlisted device metadata and definitions with revisions and tombstones. The initial sync target is p95 at or below five seconds in the healthy three-node lab. Verify faults and stale replicas separately.
- **Credentials.** Use one Supabase Auth principal for each lab node, separately provisioned from the owner. Pairing binds one Windows-generated X25519 public key to that principal after the owner verifies the proof on a trusted channel. The identity is protected under the running Windows user with DPAPI. Before using this key for secret delivery, require target verification, a reviewed encryption protocol with authenticated context, replay checks and a credential rotation drill.
- **Remote access.** Retain the application Gateway's LAN boundaries. Private overlay access requires its own verified origin and per-operation policy. Test it with view access first and with live media revocation. Keep enrollment, release and backup administration local.

## Sandbox setup and exercise

1. Provision a separate Supabase project. Apply the SQL files in [`supabase/migrations`](../supabase/migrations) in filename order. For the Lighting pilot, apply the files in [`supabase/pilots/lighting`](../supabase/pilots/lighting) after them, also in filename order. Expose the normal `public` Data API schema. Keep `homehub_private` out of the exposed schemas.
2. In the sandbox Auth dashboard, create an owner test user and three distinct node test users. Use the UUIDs of these Auth users. Register an MFA factor for the owner and obtain a short-lived `aal2` Auth access token. The node access tokens are issued to the three node users by Supabase Auth. Public signup should be disabled on a hosted sandbox.
3. From the sandbox SQL editor, create a home with `insert into homehub_private.homes default values returning id;`. Register the four users with individual `insert into homehub_private.principals (home_id, user_id, role) values (...);` statements. Use the returned home UUID for all four rows, with one `owner` and three `node` rows. There is no client API that changes principal membership.
4. For each node, pass a JSON object containing `origin`, `home`, `publishableKey` and `accessToken` via stdin to `node platform/cluster/lab.mts pair PROFILE`. Use three distinct names such as `lab-a`, `lab-b` and `lab-c`. Each profile gets its own file under `%LOCALAPPDATA%\HomeHubClusterLab`. Obtain the proof directly from the node operator over a trusted channel. Compare the complete public key and node ID. Treat the code as confidential and use it within ten minutes.
5. Pass the owner configuration with the returned object in the `proof` field to `node platform/cluster/lab.mts approve`. Use the independent node settings with `node platform/cluster/lab.mts contact PROFILE` and the owner settings with `node platform/cluster/lab.mts list` to verify the contact. With the owner settings and `nodeId`, use `node platform/cluster/lab.mts revoke`. A subsequent `contact` must fail even with the same unexpired access token. Keep all Auth access tokens out of shell history, files, and repository configuration. The lab client consumes a short-lived access token for each invocation.

Use one migration tracking mechanism per project. The Supabase connector records migrations by name with a server-assigned version. Before using CLI push on an existing connector-managed project, reconcile its migration history with repository filenames to avoid replaying SQL that is already applied.

To compare a live project with the migrations, run [`supabase/fingerprint.sql`](../supabase/fingerprint.sql) in its SQL editor and save the result as JSON. The query only reads the catalog. The `cluster-database` CI job stores the same result for the migrations as `homehub-schema.json`. `node scripts/compare-schema.mts homehub-schema.json PROJECT.json` then names every function, column, constraint, index, trigger and permission that differs. Use the CI result of the commit that the project should match.

`20261224000100_dreame_single_definitions.sql` gives each action of a Dreame run one function instead of a chain of wrappers. It changes no data, no permission and no answer. It was applied to production on 2026-12-24. To return to the earlier functions, run the file of the same name in [`supabase/rollback`](../supabase/rollback); CI checks that it restores them exactly. Apply `20261224000200_drop_dreame_wrappers.sql` only after real runs have used the new functions, because the rollback does not work after it. It has not been applied. Until then `compare-schema.mts` reports the older functions as `unexpected`.

`20261224000300_drop_aircare_schedule_v1.sql` removes the AirCare schedule functions of computers from before 2026-12-21. Current computers call only the `_v2` functions. Apply it when every computer is updated and the request log shows no call to `homehub_aircare_schedule_read`, `homehub_aircare_schedule_mutate` or `homehub_aircare_schedule_claim`. It does not depend on the Dreame migrations, and its rollback restores the functions exactly. It has not been applied.

The Lighting pilot requires the planned-dispatch migration and a Platform and Lighting package from the same candidate. A dispatch claim names the exact UTC occurrence, Lighting definition revision, catalog device revision and intended main power. The coordinator checks all four against its canonical plan before granting the claim. It checks the binding and canonical operation again before granting the short send window. Older Lighting workers cannot claim new operations on a project with the planned-dispatch migration.

The agent test verifies the fixed HTTP contract, redirect rejection and Windows DPAPI persistence. The SQL fixture uses the Supabase claim and role model in a real PostgreSQL instance. It covers three independent enrollments, another home, direct table access, role checking, MFA, incorrect or expired proof, replay and revocation. The hosted sandbox verifies the deployed API separately. Physical scheduler execution, vendor sessions, installation on three computers and signing require their own tests.

The `cluster-auth` CI job starts a disposable Supabase stack from the same migrations and uses real Auth tokens with PostgREST. It exercises an MFA owner, three distinct test installations, disabled signup, paired and pending states, tenant isolation and revocation of an already-issued token. Its fixture credentials and privileged key belong to the loopback-only test stack.

## Shadow catalog

With a **lab** component database, run `node platform/cluster/lab.mts catalog-preview climate PATH` or `node platform/cluster/lab.mts catalog-preview lighting PATH`. It opens the source in read-only mode and prints the recognized vendor identity, name and room. Review and select rows from one source to seed the lab home. The preview has no network client.

Pass the owner settings and an object named `mutation` to `node platform/cluster/lab.mts catalog-mutate`. Set `mutationId` and `id` to distinct UUIDs for a new entry, `expectedRevision` to zero, and `value` to the previewed row. For edits, keep `id`, `adapter` and `vendorRef`, use the current `revision` as `expectedRevision`, and create a new `mutationId`. For a deletion, use `null` for `value`. Retry an unconfirmed request with the same payload and `mutationId`. A `conflict` receipt includes the current record, when available. Decide on a resolution before submitting a new mutation.

Each approved node can run `node platform/cluster/lab.mts catalog-sync PROFILE` with its own settings. The first run applies a snapshot. Subsequent runs apply ordered deltas, or a fresh snapshot if the cursor has fallen out of the 256-change window. SQLite commits the shadow catalog and its cursor together. The command reports the applied cursor and catalog rows. The component databases and hardware engines consume none of this data. The lab limits each home's catalog to 200 stable identities, including tombstones. Server receipts are kept for at least 30 days, with retired receipts pruned during subsequent mutations.

## Shared definitions

Seed the device catalog first. To preview definitions from a **lab** component database, pass `{ "bindings": { "VENDOR_ID": "CATALOG_DEVICE_UUID" } }` via stdin to `node platform/cluster/lab.mts definitions-preview ADAPTER PATH`. `ADAPTER` is `climate` or `lighting`. The export retains Climate groups and schedules and Lighting profiles and schedules. It preserves overnight ranges, one-time offsets, pause and skip. The export reads the database in a read-only transaction and omits local execution cursors and receipts. Existing backup IDs get a stable UUID mapping if needed.

Review the preview from one source. To publish selected changes, pass the owner settings with a `mutation` object to `node platform/cluster/lab.mts definitions-mutate`. The mutation contains `adapter`, `mutationId`, `expectedRevision`, and `changes`. Use a new UUID for `mutationId`, and revision zero for the first mutation. Each change has `id`, `kind` and `value`, with `null` as the value for a deletion. Batch up to 64 changes. Include related rows in one batch or upload the dependency first. The server validates the complete set and commits it together. A conflict reports the current adapter revision. Compare the changes before submitting a new mutation. Retry a lost response with the original UUID and payload.

Each approved lab node can run `node platform/cluster/lab.mts definitions-sync PROFILE ADAPTER` with its own settings. It receives a snapshot and subsequently gets the latest changed definitions and tombstones after its stored cursor. A source-only SQLite replica applies the changes and cursor in one transaction. The lab bounds responses to one adapter at a time. Review plans against the owning schedulers before enabling hardware execution.

### Review the schedule plan

On the same lab profile, collect the JSON output of `catalog-sync` and `definitions-sync`. Pass an object containing those outputs as `catalog` and `definitions`, plus UTC `afterUtc` and `throughUtc` timestamps, via stdin to the owning component's planner. From `apps/climate`, use `./.venv/Scripts/python.exe -m backend.cluster_plan`. From `apps/lighting`, use `./.venv/Scripts/python.exe -m cluster_plan`. Use the component's source Python environment from the existing test/build script. The plan window is open at the start and closed at the end, with a maximum span of eight days.

The plan lists the catalog and definition cursors, device-specific conflicts, and occurrences with an absolute UTC time, range edge, action and the definition/profile revisions used. A skipped occurrence remains visible without becoming an operation. Compatible actions for the same device and instant appear in one proposed operation with all source occurrences. Contradictory actions are held for the affected device and minute. The adapters reuse the installed applications' validation, Israel timezone logic and shutdown classification. The planner reports the existing initial grace and dispatch deadline. It opens no hardware connection.

The database calculates a candidate independently from the current schedule, profile and catalog. It rejects an incorrect revision, device, time or edge and handles the same Israel time folds and gaps. The private simulation uses this check within the claim transaction and repeats it immediately before committing `dispatching`. An edit can replace a claim before that transition. After that transition, the simulation retains the original action snapshot and prevents a replay of the same occurrence.

### Lighting dispatch in the disposable integration environment

The separate lighting power ledger accepts one operation per device and UTC minute. It resolves the current schedules and profiles under the household lock, including every candidate for that minute. Identical main-channel power changes at the same instant share one operation. Conflicting changes, multiple instants and actions involving other fields are ineligible in this slice. An MFA owner authorizes each approved node and catalog revision. The first authorization for I/O expires within one second, and the preceding claim is recoverable only if dispatch has yet to begin. Unknown outcomes hold the device for reconciliation.

The CI Auth test uses three independently authenticated nodes and a counting HTTP endpoint bound to loopback for a hundred operations. It also runs the Lighting worker against a counting Yeelight TCP fixture and interrupts it before begin, after begin and after the wire write. Physical acceptance still requires the approved lamp, three installed PCs and a rollout that excludes standalone writers.

## Dispatch simulation

The private lab ledger tests precomputed fixtures and candidates derived from the shared definitions. The unique occurrence key is independent of the schedule definition revision. A three-second claim can be recovered until the claimant commits the transition to `dispatching`. The same claim cannot start that transition twice. Once dispatch begins, the device stays reserved until the result is verified. A lost result retains the reservation past the deadline and records `unknown` when it is next evaluated. During the simulation, the database clock admits a regular occurrence within 12 seconds and a mock shutdown within 55 seconds. The original schedulers and their retry logic continue to run independently in standalone mode.

Run the ledger checks only on disposable PostgreSQL with the Auth fixture. The fault tests cover expiry, stale claim tokens, a lost dispatch response and revocation. The race test gives three independent database sessions the same 100 occurrences and checks the mock result for each one. No public RPC or app routes into this ledger. Connecting real schedules requires canonical due computation and schedule revisions, the existing conflict and override checks, device verification, a final guard at each adapter's I/O boundary, and an installed three-node fault test. See [acceptance.md](acceptance.md).
