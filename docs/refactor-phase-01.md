# Refactor phase 01 — Gateway authorization lifetime

## Scope and baseline

Source archive SHA-256: `11c5290122839d21e1bd6753bea402f3a5536b36da34f5dc42271e25b325eeb3`.
This matches the archive identity recorded in the refactor master plan. The archive does not establish a repository commit ID. This is a first, bounded increment of stages 0 and 1, not completion of either stage or a production release.

## Decisions and invariants

- The gateway listener owns the downstream HTTP response or upgraded socket from the moment an allowed request begins target resolution. The existing 24-connection limit now includes pending target lookups. The proxy only forwards an already-reserved connection; it does not acquire a second reservation.
- Access owns reservations and the listener epoch. Revocation and shutdown close pending and active connections. A remembered session's persisted grant survives listener restart, but an authorization handle from an old epoch cannot acquire a reservation. Revalidate the session after asynchronous target/status resolution and before returning private status or dispatching to an application.
- A WebSocket upstream handshake must return status 101, the exact RFC 6455 accept value for the outgoing key, the required upgrade headers and no unsolicited subprotocol or extension. On invalid handshake, close the upstream and fail with 502. This is protocol validation, not a replacement for TLS, session authorization or the application allowlist.
- Keep the LAN address policy, account roles, session cookie and storage format, device API, and application-specific security policies unchanged. Do not enable Tailnet/public access, change the 30-day duration, or alter hardware command behavior in this increment.
- Correct the Climate build-script path to match its actual filename. Ignore local Wrangler state in future untracked source changes. An overlay archive cannot remove a previously tracked Wrangler PID file; check repository tracking and remove that generated file separately if necessary.

## Reproduction and verification

On the unchanged source, the existing gateway suite passed 21/21 and the portable camera/DEV suite passed 57/57. Two additional real HTTPS regression scenarios failed against the unchanged implementation: an invalid accept value was relayed with 101 rather than 502, and a remembered-session WebSocket completed after listener shutdown while target resolution was pending. The registry test also exposed the Climate script filename case mismatch on Linux.

After the changes, run from the source root (Linux, Node 22.16.0; set the Windows-specific data root to a disposable directory):

```bash
LOCALAPPDATA=/tmp/hh-env node --experimental-strip-types --test \
  tests/gateway.test.mjs tests/registry.test.mjs \
  apps/camera/tests/archive-{files,output,resources,session}.test.mjs \
  apps/camera/tests/{go2rtc,live}-recording.test.mjs \
  apps/camera/tests/quality-lab.test.mjs scripts/dev/fixtures.test.mjs
```

Result: 82 passed, 0 failed, 0 skipped. Includes 23 gateway tests, 2 registry tests and 57 camera/DEV tests. The gateway suite also verifies connection slot release, stale authorization handles and remembered-session survival. The new test names are required in the existing Platform test evidence manifest. A local supplementary strict Platform typecheck passed using installed TypeScript 5.8.3 and Node type definitions 25.1.0; this is not the pinned CI toolchain (TypeScript 5.9.3 / Node types 24.10.1).

## Remaining acceptance gates

Before merging, run the existing Windows quality workflow and the Windows Platform suite (`scripts/Test.ps1 -Component platform`) with the pinned dependencies, and the normal candidate/installer gates before release. Confirm a real browser session, live stream and archive playback, logout/revoke, gateway shutdown/restart with remembered login, and several concurrent legitimate streams. No Windows build, actual hardware, production network, cluster, physical recovery or full CI execution was performed in this increment. The performance baseline and isolated production-backup restore from stage 0 remain outstanding. The remaining threat-model, diagnostics, contract, camera UI, cluster and Tailnet work is not included. Do not increase the connection limit without measured evidence.

Rollback: revert this source increment and rebuild/redeploy with the existing signed-release process. No data migration or credential-store format change was introduced.
