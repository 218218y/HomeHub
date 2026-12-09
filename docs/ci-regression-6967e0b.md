# CI regression repair — 6967e0b3bf94077b027dbad16bc42b689d11d49e

Input: HomeHub(20261209-195417).zip and the two supplied CI artifact ZIPs.
The Platform Node report passed 138/138. The browser report passed 41/42;
Lighting Python passed 45/46. Neither supplied artifact proves the result of
subsequent CI steps.

## Lighting: confirmed root cause, corrected

The local Lighting contract in apps/lighting/README.md explicitly applies
profile edits to the next occurrence claimed for execution. Its existing test
`test_claimed_profile_is_frozen_until_next_occurrence` failed on CI and was
reproduced locally unchanged. Phase 07 incorrectly added a comparison of the
current profile fields with the claimed fields, canceling valid claims on a
profile edit. This is distinct from a schedule revision change, deletion,
disabling, manual override or an expired dispatch window.

Freeze an owned copy of the resolved action in the same SQLite transaction as
the occurrence receipt and cursor, before publishing supersession or creating
tasks. A resolver error now rolls back those records as well. Preserve existing
schedule revision/enablement, generation, last override, wall clock and
monotonic deadline guards, conflict checks and pre-dispatch retry semantics.
Do not change the initial grace policy, history format or database schema.
The existing Lighting regression test remains unchanged. The conflicting new
shared test is replaced with tests of the documented contract; additional tests
cover mutable snapshots, schedule revision invalidation and resolver rollback.
The old source fails three of these new/updated tests and the original Lighting
regression. The corrected source passes them all.

## Camera browser test: fixture correction and diagnostics, root cause unconfirmed

The supplied Edge log times out at the first successful frames response, before
any stop-retry assertions. The talk implementation, worklet and browser test
were unchanged across the supplied refactor baselines. The log does not show
whether the browser lost focus, started its audio contexts, accepted the
encoder configuration, sent a start request or produced audio frames.

The test creates a synthetic microphone using a second AudioContext; unlike a
physical microphone its producer must be running to generate frames. Previously
it returned the stream without explicitly awaiting producer resume. The fixture
now waits for resume and verifies the running state, and makes its track cleanup
idempotent. This is a fixture prerequisite correction, not proof that a suspended
context caused the CI timeout. No production Camera code, timeouts, focus policy,
assertions, retry semantics or CI test selection were changed. The browser test
now emits bounded status/focus/visibility/source-state, command counts and
browser errors on failure, without printing sample bytes or session leases.

The actual focused browser test was attempted with the available Playwright
and Chromium, but navigation failed with ERR_BLOCKED_BY_ADMINISTRATOR on the
local test server before any audio code ran. Its outcome on Edge remains
unverified. If the next CI run still fails, retain the updated browser log;
use its diagnostics to isolate the failure before modifying production talk.

## Verification

Linux, Python 3.13.5, Node 22.16.0. Passing suites:
- Shared Python: 24
- Climate Python: 29
- Lighting Execution and StoreTransactionTests: 4 (including exact failed test)
- Lighting cluster planning: 4
- Camera talk, live-talk and talk-capture Node tests: 29
- Total: 90 passing tests; no skips in those suites.
- Node syntax check of tests/device-ui.test.mjs and its embedded module passed.

Lighting selected tests used fail-fast import placeholders for unavailable
Yeelight, msvcrt and Windows hardware ownership boundaries, outside the patch;
none of those operations were called. Real SQLite and the existing controller
and mocked command/transport tests ran. No full Windows Lighting suite, Edge
browser run, installer build or remote CI run was completed here. The full
existing gates remain required.
