# Refactor phase 03 — camera server ownership, catalogue and event services

## Scope and baseline

Phase 4A of the master plan is advanced, not closed. This changes native-camera
lease coordination, recording catalogue publication/refresh and event metadata/
image handling. It deliberately does not change the Go bridge, wire protocol,
HTTP API paths, persisted cache key/schema, camera model qualification, playback
UI, or device configuration. The prior Platform changes are retained.

Source archive: `HomeHub(20261209-172359).zip`.
SHA-256: `ad9d21b0bdfb9433f7fb89e5b38806d5471a30a06bf399377eb9aaa04b966b5a`.

## Findings and decisions

- `recordingCatalogRefresh` shared the first caller's fallback as well as the
  native read. A caller requiring a real result could therefore receive stale
  data, or a cache-tolerant caller could inherit a strict failure. The regression
  test reproduced the former on the baseline. Share the outcome of the native
  read only, then apply the subscriber's fallback independently. Ownership /
  request conflicts still propagate; no retries on device writes.
- Refresh bookkeeping and disk publication now belong to
  `recording-catalog-service.mts`; the disk snapshot remains a cache-only/advisory
  fallback, not a permit to play a clip. Preserve the existing key and disk
  schema. Check memory again after asynchronous disk access. A partial refresh
  that preserves the last complete snapshot advertises deferred status and the
  actual retry deadline, not a full five-minute success interval. Reusing an
  existing index is not a fresh native observation.
- Limit distinct active recording-catalogue jobs to 12, aligned with the existing
  archive queue. Event jobs: 2; image jobs: 26 (2 executing, 24 waiting). Existing
  subscribers still share the same job. These are server admission bounds, not a
  claim about measured throughput or a new camera hardware capability.
- `camera-events.mts` owns event metadata and scoped, process-local image
  references. Decode native JSON from unknown, check UTF-8, time bounds and event
  kind, project only approved fields. Invalid optional image metadata is omitted,
  not exposed. Check revision before worker dispatch, before publication and on
  response, including cached responses. A separate FIFO pool replaces polling
  for image reads, holds capacity until worker completion and removes aborted
  waiters. Preserve the existing cache limits, HMAC format and TTL. JPEG checks
  are framing/size checks, not full image decoding. No secrets in health counts.
- `native-camera-leases.mts` is the single native physical-group lease registry
  used by both exclusive and shared live workers. Identity-checked release is
  idempotent and cannot remove a replacement. Preserve session-owner, review,
  ticket and power checks, including the existing cross-tab review grace period.
  Use monotonic elapsed time for native-release waits, clear wait timers and
  abort listeners. Existing go2rtc proxy interests, control reservations, power
  and address-recovery state retain their own meanings; this is not a full
  replacement of the session state machine or a distributed lease.
- Closing a refresh coordinator now returns a promise for actual job settlement.
  Camera drain cancels both services, stops workers via the existing shutdown
  path and awaits their cleanup before dropping caches. No new parallel legacy
  execution path. `device-service.mjs` remains the composition/route layer for
  the extracted services, with other hardware orchestration still in place.

## Verification

Ten additional named regression/contract tests are registered in
`scripts/test-suites.json`; existing tests have not been removed. Portable CI
also runs the native handoff tests on its existing Node matrix. Windows build
already includes all top-level `.mts` / `.mjs` files and all camera Node tests.

Local Linux verification:

```
NODE_OPTIONS=--experimental-strip-types node --experimental-strip-types --test apps/camera/tests/*.test.mjs
tsc -p tsconfig.platform.json --pretty false
```

206 Node tests passed, none failed/skipped. Includes the engine-isolation fixture,
shared native lanes, recordings, archive continuity, player/browser-controller
unit tests, event privacy and cancellation, and actual FFmpeg decode. Two new
regression tests failed on the unmodified baseline (shared failure fallback and
absence of a drain completion contract). The local Node 22.16.0 requires the
explicit strip-types flag inherited by the integration fixture child. Typecheck
passed with local TypeScript 5.8.3 and @types/node 25.1.0; locked versions are
5.9.3 and 24.10.1. The project compiler flags were not weakened.

## Remaining gate and rollback

Before promotion: run the existing full Windows CI and candidate build; check
physical single and dual cameras (live handoff, warm and live catalogue,
foreground refresh during background work, power/talk/quality, image/event
loads, disconnect and recovery, continuous playback and midnight crossing).
Check actual 429/502 rates, first-frame/catalogue latency and resource use.
No measurements from physical devices, Go build, Edge end-to-end or Windows
installer were made here; no claim that a previously observed hardware
transport failure is resolved. The rest of phase 4A (full typed routing and
session/control state ownership), 4B (player) and 4C (React UI) remain separate
work. This patch does not enable remote access or cluster hardware ownership.

Rollback the source change as a unit (including the four new modules, test
changes and CI inventory). No data migration is needed; on-device state and
persisted recording catalogue schema are unchanged. Never run two release
instances against the same hardware during rollback.
