# Refactor phase 07 — Python dispatch and service lifecycle

Scope: phase 6 of the refactor plan (shared Python reliability). This is a
bounded implementation, not completion of all Python application layering,
Dreame Rust, camera React, multi-node coordination, or remote access.

## Findings and decisions

The profile-edit cancellation decision below was superseded by the CI fix in
[ci-regression-6967e0b.md](ci-regression-6967e0b.md). The documented local
Lighting contract freezes the action at claim time; the other safety guards
remain in place.

- A schedule claim was guarded only by an upper wall-clock bound. A backward
  correction could permit a future occurrence to be dispatched early. The
  dispatch guard now requires the occurrence's wall-clock window and an
  elapsed monotonic budget sampled at claim time. Existing start grace, retry
  intervals, DST fold policy, receipt IDs and persisted schemas are unchanged.
  If a clock correction invalidates a claimed occurrence, it is conservatively
  canceled; it is not automatically reissued. This is a safety policy, not
  an exactly-once physical actuation guarantee.
- Lighting profile edits could leave previously resolved fields in a pending
  claim even though its schedule revision was unchanged. Each pre-dispatch
  guard now compares the current resolved fields with the claimed fields.
  Invalidation cancels the old claim rather than silently changing its action.
- The scheduler's in-memory supersession map was updated inside a transaction
  before its durable cursor/receipts committed. Stage those updates until the
  transaction successfully commits. No hardware dispatch is moved into SQLite.
- `CommandAttempt.send` records cancellation after entering the write boundary
  as uncertain immediately. Cancellation is propagated, never a retry signal.
- Shared task lifecycle helpers separate requesting cancellation of a producer
  from draining an admitted operation. Cancellation of the drain itself is
  deferred until owned tasks finish; it does not cancel their finalizers.
  Worker heartbeat callbacks are scoped to individual attempts. A stale
  callback cannot revive a replacement or extend its deadline. Unexpected
  factory failures and health-notification failures are logged; the existing
  bounded restart policy remains. Startup is distinguished from running.
- AirCare's HTTP command coroutine previously owned the socket and lock while
  `asyncio.to_thread` could still be executing after request cancellation.
  A single admitted command task now owns the transport and lock. A canceled
  waiter fences the write before dispatch; after dispatch, the task completes
  observation and cleanup without replaying the write. Service shutdown fences
  new command and refresh work and drains admitted tasks before closing SQLite.
  Registration inspection similarly retains its lock through thread completion
  on cancellation, without committing a canceled enrollment. The worker group
  is stopped before draining; the HTTP server is expected to have stopped
  accepting requests before application lifespan teardown, as before.
- Climate, Lighting and AirCare use the shared worker shutdown helper. Their
  database lifetime is protected by nested cleanup even if initialization or
  an earlier cleanup fails. Switcher retains its existing 12-second grace for
  writes and native scheduling; a failed discovery listener can no longer skip
  the write drain. The original listener error is still propagated after the
  active journal is settled. No change to vendor protocols, hardware ownership,
  cloud coordination or user data formats.

The design deliberately waits for actual cleanup rather than reporting an
operation as stopped while it still owns a device. A genuinely stuck transport
may delay shutdown; existing transport timeouts and the Platform process
supervisor remain important. No artificial success or blind fallback is added.

## Verification

The input was the 20261209-184603 source ZIP. All 20 files in phase 06 matched
this baseline after normalizing line endings. Changes are limited to the
listed Python modules/tests, workflow step description and this note.

Linux, Python 3.13.5; local FastAPI 0.128.2, Pydantic 2.13.5, cryptography
46.0.4 and tzdata 2026.2 differ from the pinned Windows build dependencies.

| Executed suite | Pass |
| --- | ---: |
| Shared Python unittest discovery | 21 |
| Climate unittest discovery | 29 |
| AirCare deterministic live-monitor tests | 19 |
| Lighting hardware-scope tests | 3 |
| Switcher isolated lifespan/journal regression | 1 |
| Python build preparation tests | 9 |
| Python lock resolver tests | 5 |
| Total | 87 |

AirCare tests used test-only import placeholders for absent Windows DPAPI
modules and the existing MemoryVault and fake transport. No DPAPI operation
was simulated as successful. The isolated Switcher test used a fake control
factory and test-only placeholders for unavailable vendor import boundaries;
the real app lifespan, shared task lifecycle and SQLite journal ran. These
placeholders are outside the patch. Full Switcher and Lighting vendor suites,
Windows DPAPI and hardware ownership, real devices, frozen binaries, and
GitHub Actions were not run here. AirCare API/cloud suites were not run.

Three new scheduler regressions (backward clock, profile edit, uncommitted
supersession), the AirCare canceled-write regression, and the Switcher failed
listener regression were run against original source and failed as expected;
all passed after correction. Ten new shared tests, three new AirCare tests and
one new Switcher test are included. One existing command-state test also now
asserts uncertainty immediately on cancellation. The existing Windows CI
unittest discovery already collects all of them; no test exclusions or lock
changes were introduced. `Prepare-PythonBuild.py --check` validated all four
committed locks; the existing build fingerprint includes every shared .py
module, including the new helper. No real Windows build was performed.

## Acceptance and next work

Run the existing Windows quality workflow for all four Python components and
install/repair tests, then exercise scheduled Climate and Lighting commands,
AirCare cancellation and reconnect, and Switcher command recovery against real
devices. Verify no device action is repeated after an uncertain outcome. The
remaining phase 6 app/API/service separation and phase 5 Rust map identity
boundary are still open; phase 4C React parity also remains open. Continue
only after the relevant gate passes. Do not enable multi-node hardware writes
or remote access based solely on this local refactor.
