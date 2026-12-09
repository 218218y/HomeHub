# Refactor delivery 10 — AirCare CI, build identity and site delivery

## Scope and baseline

Uploaded `HomeHub(20261209-211451).zip`, ZIP comment identifying commit `5958b9d639a571a022dca8ffbeda105bf1198104`, and corresponding AirCare CI artifact. Previous phase 09 files were checked against this source (normalizing line endings). This delivery does not modify device protocols, schemas, permissions, account credentials or physical device behavior. No cloud deployment was performed.

## AirCare browser regression

The CI Python log reports 44 passing tests. The browser log reports `route.continue: Route is already handled!` at `apps/aircare/tests/browser.test.mjs:243:25`. The failing call belongs to the test's delayed Playwright interception, not AirCare's production command handler. The old test retained a route across a React read cancellation and route removal. The precise browser event ordering cannot be established from this log. The fix removes that fragile ownership pattern: test-only ASGI middleware in `apps/aircare/tests/browser_faults.py` gates synthetic reads and commands at the fixture HTTP boundary. A cancelled browser request no longer requires a later Playwright route continuation. Gates are scoped, bounded and released in finally blocks. The simulated uncertain command does not reach the device adapter. Existing checks of refresh versus disconnection, command identity, pending/uncertain receipts, historical warning acknowledgement and restart are retained. No production AirCare code or timeouts changed. Historical warnings intentionally remain until acknowledged, even after connectivity recovers.

The four new middleware tests cover cancellation/replacement, per-device failure isolation, bounded expiry and no real dispatch. They run under existing Python unittest discovery. The exact Edge scenario remains to be verified in CI; passing middleware tests are not a substitute for that browser run.

## Gateway and site artifact

* Canonical app entry redirects (GET/HEAD only) use registered gateway policy, require an authenticated authorized account and retain query parameters. Camera recordings subpage is included. Unknown and unauthorized entries are not redirected. No new API rights.
* Cloud build has a single explicit public file inventory and generated configuration/header contract. Before replacing dist, verify the authored static HTML resource references, module configuration import, root manifest paths, icon entries and PNG signature/IHDR dimensions. This is a contract for this small static template, not a full HTML parser, image decoder or general secret scanner.
* Calculate a SHA-256 receipt over all nine verified public files. Deployment compares every byte against that receipt and writes the same read bytes into a private isolated upload directory. A changed or unexpected file blocks upload; the receipt itself is not published. Existing account/project/domain checks remain in place.
* Vite presentation plugin rejects missing or duplicated bootstrap markers instead of silently generating a page without its presentation assets.

## Build and distribution

* Include missing shared UI dependencies in affected-component detection for Climate/Dreame and other consumers. Include cloud artifact script in Platform invalidation. Rules are deliberately conservative; they can rebuild more than the minimal affected set but avoid retaining stale shared assets.
* Platform packaging passes its existing private staging directory to the normal Gateway build check and retains the checked bundle, rather than invoking the same Vite build twice. Standalone CI still builds without writing. Existing source evidence, signatures, staging and release verification are retained. No claim of a measured build-time improvement.
* New Node checks are included in the required suite; existing Windows dependency detection regression is extended.

## Verification and limitations

Linux: Node v22.16.0, TypeScript 5.8.3 (local type declarations); these differ from the pinned production toolchain. Broad portable Node test selection (camera, DEV, gateway, Hub, shared UI, Cluster, build and release evidence): 343 tests, 332 passed, 0 failed, 11 skipped (Windows-specific). The ZIP lacked Git metadata; an isolated temporary local Git fixture commit was created from the snapshot and proposed changes for source-evidence tests. The original repository was not modified and that fixture commit is not the production commit. An initial evidence check failed before establishing this fixture. Four additional Python tests passed: `python -m unittest discover -s apps/aircare/tests -p test_browser_faults.py -v`. Platform strict typecheck and syntax checks for edited JS passed. New gateway canonical path assertion failed against original source (403 rather than 302), and missing bootstrap marker assertion failed against original source (no exception); both pass in the new source.

Pinned npm dependencies (including Vite) were unavailable in the offline cache; no full React/Vite production build, actual Edge browser regression, Windows PowerShell execution, signed installer, clean install/update or hardware verification was performed here. External configured website could not be inspected successfully; source/artifact tests are not live website certification. No Tailscale, Cluster expansion, full iframe removal or complete React migration is claimed. No CI requirements were removed.

## Acceptance before release

Apply the changed files to the repository root; run the existing Windows quality workflow (especially python-aircare and platform-camera), candidate workflow and existing distribution/lifecycle checks. Confirm the browser test passes with the pinned dependencies; verify the new Gateway output is included in the signed Platform bundle, affected-component detection for Climate/Dreame, and cloud build/deploy with the configured public origin. Test links and permissions on the actual site after an authorized deployment, including direct app entry links, recordings, restart, and phone access. Continue with native shortcut widgets, base paths, Tailscale and remaining Cluster certification separately; no automatic enablement is part of this change.
