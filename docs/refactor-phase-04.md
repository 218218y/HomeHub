# Camera refactor: phase 4B — archive playback foundations

## Baseline and scope

Source: HomeHub(20261209-173444).zip, SHA-256
`1c0b8187bd659b2a98c80ce9ffcfe9047fa9104f9ad69e9643b288cd15680a3c`.
All 11 entries of Refactor_03 were present in this baseline. Both the fullscreen
camera archive and standalone recordings already used the same recordingPlayer
and archiveController. Preserve that shared implementation; do not add a second
player or move hardware ownership into the browser. The server's physical-group
leases, media wire protocol, capture/export endpoints, source clock policy, cache
schema, playback controls, and layout remain in place.

## Decisions and verified defects

- Move HTTP response handling and camera error messages into `camera-http.js`.
  A JSON null error response previously threw a TypeError rather than the intended
  camera error. Unknown error names such as `constructor` incorrectly resolved
  through the object's prototype. Validate the error envelope from unknown and
  use own-property lookups. Both UI entry points and tools/export use this module.
- `archive-media-lifecycle.js` owns the browser archive view and media event waits.
  The previous connection promise returned a valid owner even after the connection
  was closed if a late transport response still arrived. Pending opens now share
  one promise; close/replacement invalidates the old connection before aborting,
  rejects its late response, cancels its unconsumed body and fences old cleanup.
  A successful HTTP response with no body is not an established archive lease.
  The existing 25-second opening budget and server view ID semantics are retained.
- The original event-wait helper could resolve after `updateend` and a subsequent
  abort in the same turn; falsy abort reasons also looked like success. The new
  helper cleans up listeners on every settlement and checks cancellation again
  after the event. The caller fences post-await writes in the MSE append/trim and
  source-open paths; unconsumed response bodies are cancelled on setup failure.
- Late `video.play()` rejections from a previous pause/hold/attempt cannot change
  the current intent. Player disposal owns all of its DOM/window listeners,
  ResizeObserver, frame monitoring, source URLs and capture polling. Keep the
  reusable controller reset separate from terminal disposal. Existing controller
  destruction aborts its lifetime, which disposes the player. A final callback
  from a retired frame cannot restart the frame monitor. A rejected pending seek
  is reported once, not once for every queued media event.
- Extract the independently testable `archive-window.js` policy (receipt, fragment
  timing, successor window and init comparison). Legacy boundary verification
  remains in archive-coverage.js. Keep the existing sample-level tolerances and
  explicit source-gap recovery rather than treating more bytes as gap coverage.
  Validate the receipt's track/timing shapes without relaxing the existing rules.
- Typecheck `archive-stream.js`; reject invalid UTF-8 and invalid producer-error
  frames. The previous decoder accepted a BOM-only E frame as a normally settled
  iterator with a producer-error terminal, without throwing. Preserve media bytes,
  split-frame limits, negotiated receipt limits and explicit terminal semantics.
- Use one explicit camera-owned public asset allowlist in production and DEV.
  Preserve the existing exact URL allowlist (plus three new modules), content
  types, generated assets and shared assets. Do not publish arbitrary directories.
  Camera packaging already copies top-level modules and public files. A test
  checks coverage of camera-owned public files and their relative imports.
- `web/tsconfig.media.json` checks four browser modules with Strict, checkJs,
  exactOptionalPropertyTypes and noUncheckedIndexedAccess. The browser serves these
  JavaScript modules directly, so checked JS/JSDoc preserves that build contract
  without introducing a second compiled/served implementation. The existing
  camera web build now runs this typecheck; no compiler option was weakened.

## Verification

Local Linux Node v22.16.0:

```
NODE_OPTIONS=--experimental-strip-types node --experimental-strip-types --test apps/camera/tests/*.test.mjs scripts/dev/fixtures.test.mjs
tsc -p apps/camera/web/tsconfig.media.json --pretty false
tsc -p tsconfig.platform.json --pretty false
```

223 tests passed (216 camera, 7 DEV), 0 failures, 0 skipped. Ten new named
regression/contract tests are registered in scripts/test-suites.json and run on
the portable-streams Node matrix. Local compiler 5.8.3, local @types/node 25.1.0;
locked versions 5.9.3 and 24.10.1 must be validated by the existing Windows CI.
The old null/prototype error handling, late closed-session response, cancelled
media wait and BOM-only error frame were independently reproduced against the
original functions/parser; the new regression tests exercise the corrected paths.

Attempted the existing tests/camera-archive-mse.test.mjs browser suite with local
Chromium and Playwright. The environment blocked navigation to its fixture server
on 127.0.0.1 with ERR_BLOCKED_BY_ADMINISTRATOR, including the independent media
fixture test; there is no browser-playback pass claim. The fixture's explicit
module allowlist was updated, and its existing checks remain enabled in Windows
CI. No real camera or Windows install, Go build, Edge run or physical latency/CPU
measurements were performed in this phase. No claim of complete player UI parity.

## Remaining work and release gate

Run the original Windows CI (including Edge MSE, all camera Node/Go tests,
installer and lifecycle gates), then physically exercise single and dual cameras:
live/archive handoff, seek while opening/decoding, continuous playback across
midnight, buffer eviction, late media, pause/resume, gap/recovery, source audio,
playback speeds, download/capture and rapid tile removal/recreation. Verify both
fullscreen and standalone recordings and DEV source preview. The full separation
of playback state and rendering, React migration (4C) and remaining server
session/control routing (4A) are not complete. This phase does not implement
Tailscale, Cluster failover or other application refactors. Roll back the patch
as one source change if a gate fails; no persisted data migration is involved.
