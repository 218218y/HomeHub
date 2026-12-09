# Refactor phase 02 — Supervisor command boundary and RPC reliability

## Baseline and scope

Input: `HomeHub(20261209-164837).zip`, SHA-256
`610f7a6c727e70ee9a7eb704dc0e4a601caa876aff6a08e5b215202bb7c7786c`.
This increment advances stages 1–3 of the master plan. It does not close all
network, contract, or Platform acceptance gates. No production data, hardware
protocol, gateway network range, device schedule, cluster ownership policy or
storage schema is changed. Do not infer a repository commit ID from this ZIP.

## Decisions

- `supervisor-policy.mts` defines the 42 known command names, allowed argument
  counts, web permissions, trial restrictions and shadow restrictions in one
  typed inventory. Unknown commands and excess/missing arguments are rejected
  before the availability check and before dispatch. No component registration
  grants web permissions automatically. Direct web maintenance uses the same
  action/target/backup-ID validation as queued maintenance; operator code-only
  rollback remains supported. Queue-specific semantics and durable ownership
  checks remain in their owning service. LAN account subcommands must have the
  documented argument counts. The documented `restore-recovery` invocation
  takes no arguments; an undocumented extra argument is no longer accepted.
- `supervisor-dispatch.mts` validates the complete handler registry once at
  startup, snapshots it, checks permission and operating mode, and dispatches
  through the one registry. Both RPC and the existing maintenance journal use
  this same dispatch function. `supervisor-maintenance.mts` owns backup,
  restore, transfer and lifecycle command wiring; `cluster/supervisor-commands.mts`
  owns the cluster command wiring. Existing lifecycle, backup, recovery and
  agent services remain the authoritative implementations. No second dispatch
  engine or change to the hardware command ledger was introduced.
- The supervisor remains the composition root and owns process supervision,
  runtime readiness, enrollment preconditions, shutdown and task wiring. The
  three new `.mts` modules use the existing strict configuration and are
  copied by the existing Platform packaging globs (including `cluster/*.mts`).
  The independently packaged Hub continues to receive a standalone `rpc.mts`.
- RPC keeps the v1 request/response envelope and existing application-error
  HTTP 409 behavior. Request size (16,384 bytes), response size (512,000
  bytes), argument count/length and strict UTF-8 are enforced. Malformed or
  truncated requests are not dispatched. Serialization is checked before
  sending headers. An unavailable diagnostic reporter cannot escape the async
  request callback or leave an operation receipt running. Journal and RPC
  reuse the same failure normalization; fault records keep the known command
  inventory and never include arguments or raw internal exception messages.
- `responseUnavailable` means a handler returned but its result could not be
  encoded or was oversized; the action may have committed. It is NOT a safe
  retry signal. `diagnosticsUnavailable` means a trustworthy fault reference
  cannot be supplied. Hub propagates these two codes even without a fault ID
  and provides localized instructions to check the outcome before retrying.
  Existing legacy error behavior is preserved for other responses. No automatic
  retry was added, and receipt IDs/storage formats are unchanged.

## Evidence and tests

The malformed-envelope regression test failed on the original source (200
instead of 400). The 11 new tests passed after implementation. Coverage includes
wire framing, failure-reporter exceptions, invalid/oversized results, invalid
UTF-8 and truncated responses, uncertain outcomes, permissions, trial/shadow
fences, route coverage, lifecycle argument preservation, recovery validation,
and durable terminal failures. Existing Hub integration coverage now also
verifies propagation of an unavailable operation response.

A Linux source smoke test launched the actual supervisor using empty temporary
installation/data roots and the source registry, checked ping, status (seven
registered components), cluster status, invalid component and LAN account
requests, then performed graceful shutdown with exit code 0. This did not
install or operate any physical device.

Final broad local test run: 166 counted tests, 162 passed, 1 failed, 3 skipped.
The single failing test is `camera snapshots publish valid go2rtc YAML and
recoverable or orphaned address records`: its existing Go build requires
Go 1.26.11, which could not be downloaded in this environment (DNS/network
access to proxy.golang.org unavailable). The three skips are Windows-only DPAPI
checks. The Hub child process required `NODE_OPTIONS=--experimental-strip-types`
on Node 22.16.0; with that option its existing compatibility suite passed.
The final run includes the new tests, Hub, Platform, Gateway, cluster, port
reader, registry and portable camera/DEV suites. No failed test was removed
from CI or its release evidence. The two new test files and all 11 names are
required by `scripts/Test.ps1` and `scripts/test-suites.json`, and both test
files also run on the existing three-version portable Node matrix.

Local supplementary type checks passed for `tsconfig.platform.json` and the
changed `hub/frontend/system-client.ts` using TypeScript 5.8.3 and Node types
25.1.0; these are not the project's pinned TypeScript 5.9.3 / Node types 24.10.1.
JavaScript syntax checks and CI evidence-name mapping passed. Full Hub frontend
build/typecheck, Windows packaging, pinned-toolchain CI, hardware, DPAPI, and
full lifecycle/installer execution remain unverified in this environment.

## Acceptance and rollback

Run the existing Windows quality workflow, `scripts/Test.ps1 -Component platform`,
`-Component hub`, and the normal lifecycle/candidate/installer gates before
release. Verify real start/stop/restart, signed install/update/repair/rollback,
backup/restore, queued maintenance, enrollment and shutdown in the isolated
Windows test environment. An unavailable response must never lead to an
unconditional repeat of a hardware or maintenance write. Do not claim production
readiness until all applicable gates pass. Revert this increment and rebuild
with the existing signed-release process if necessary; no data migration is
required. Remaining master-plan work includes end-to-end request correlation,
remaining strict-JS conversion and domain contracts, Camera/Dreame/Python/UI
refactors, production multi-node coordination, Tailscale and final release tests.
