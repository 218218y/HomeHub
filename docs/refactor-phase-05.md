# Camera refactor: phase 4C foundation — typed timeline and view ownership

## Baseline and scope

Source: `HomeHub(20261209-175408).zip`, SHA-256
`8bb45ccc50e6c0f2ea24f03ce53feea4625c093dc81ace845d2099c2987682d9`.
All 23 entries from Refactor_04 match the baseline, disregarding CRLF/LF differences.
This delivery advances the foundation for phase 4C, not a completed React migration.
The existing player, native-media adapter, templates, API, persistence and visual
layout remain in place. No new production rendering path or runtime dependency.

## Decisions and changes

- `archive-timeline-model.js` is a DOM-independent, strict-checked projection and
  time model for both the fullscreen and standalone timeline. It owns Israel
  wall-clock conversion, actual day length, hour buckets, recording coverage,
  person search, calendar choices and clipping/tick/label projections. The
  original public timeline module re-exports the existing pure helpers so
  the current consumers and browser qualification probes retain their contract.
- Coverage union sorts a filtered copy of input clips. The previous algorithm
  could lose earlier coverage if entries arrived out of chronological order.
  Overlapping and adjacent clips merge, but gaps remain separate. Invalid dates
  are rejected before replacing active timeline bounds; malformed date choices
  are omitted. Both occurrences of the repeated DST hour remain distinct.
- `archive-timeline.js` remains the sole DOM/gesture adapter. It consumes the
  projection rather than calculating tick geometry and coverage while constructing
  elements. Both it and the model are included in the existing strict/checkJs
  compiler project. Date buttons use one delegated listener. A hidden timeline
  cancels RAF, pending wheel commits, pointer capture and resize observation;
  final disposal also removes listeners and refuses reopening or late updates.
- Archive presentation distinguishes reusable close from final disposal. Final
  disposal removes workspace listeners, disconnects the permanent information
  MutationObserver and resize observer, clears timers and closes popover tracking.
  Late fullscreen callbacks cannot re-activate a disposed presentation.
- Event-image and export bindings have final disposal. Image observers and
  image requests are stopped; export gestures, scheduled RAF and active download
  preparation are cancelled. The shared archive controller disposes these bindings,
  the timeline and presentation before aborting the player's existing lifetime.
  Removing a live camera card disposes its cached review controller; a normal
  close still permits reuse. Standalone recording tile removal already invokes
  controller.destroy(). Extra abort checks fence catalog publication after awaits.
- New timeline asset is registered in the shared installed/DEV allowlist. Camera
  bundle already copies the public directory and invokes the media strict check.
  No changes to hardware dispatch, native protocol, user configuration or schemas.

## Verification

Local Linux, Node 22.16.0, TypeScript 5.8.3 (not pinned Windows 5.9.3), local
Node type declarations. Commands executed from extracted source root:

```
tsc -p apps/camera/web/tsconfig.media.json
tsc -p tsconfig.platform.json
NODE_OPTIONS=--experimental-strip-types node --test apps/camera/tests/*.test.mjs scripts/dev/fixtures.test.mjs
```

Both type checks passed; 232 Node tests passed (225 camera, 7 DEV), zero failures
or skips in final run. The first full run passed 230/231; a spawned server lacked
Node 22 type stripping. Setting NODE_OPTIONS for the inherited runtime, not changing
any assertion, resolves that environment-only failure. Nine new tests cover pure
projection and lifecycle behavior. Six lifecycle/invalid-date tests were also
run with the original DOM modules (the new model was available only for the test
module's imports): all six failed on the old modules and pass after the change.
Some failures establish the absence of the new disposal contract, rather than
independently proving an observed production memory leak. The test port uses
EventTarget and controlled observers/RAF; it does not emulate actual layout,
pointer hit testing, or native fullscreen. All nine new tests are required in
scripts/test-suites.json and the portable-streams workflow now runs both timeline
suites. Existing tests are retained. Source CRLF retained where applicable.

## Acceptance still required / next step

The npm registry could not be resolved (EAI_AGAIN), so the locked React/Vite build
and browser qualification were not executed. Windows installer, Go, Edge/phone and
physical cameras were not verified. Do not mark phase 4C complete. After Windows CI,
exercise actual timeline keyboard, wheel/pinch, same-day refresh, day change, person
navigation, fullscreen, download and repeated add/remove of both review modes.
Check observer/listener/RAF resources return to baseline and stream/seek parity.
Next, use the typed projection as the contract for a React-owned timeline subtree,
then move the remaining gesture/selection state into a view-independent controller
or hook. Do not run React and the legacy adapter against the same subtree. Migrate
controls and camera grid only when the corresponding browser parity gates can run.
Rollback: restore the ten changed existing files from the baseline and remove the
three new files listed in the patch (model, test, this document). No data rollback.
