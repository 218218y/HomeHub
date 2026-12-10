# Local update failure — 2026-12-10

## Evidence

Source: `HomeHub(20261210-072439).zip`; supplied local build transcript `Pasted text(3).txt`. The Platform Gateway Vite build completed. The Platform test runner recorded 188 tests, 187 passed, 0 assertion failures, 1 cancelled, 0 skipped. The cancelled test is `changed updates compare committed source with each installed build` in `tests/updater-source.test.mjs`. Its reported duration was 60466.1405 ms and its configured timeout is 60000 ms. `Test.ps1` then correctly rejected the package. The update script applies packages only after the requested builds complete, so the logged attempt did not reach activation. The module-type warning is not the cause of this failure.

## Change

The affected-components integration test originally created 27 separate Windows PowerShell processes to execute the same real `Get-Affected.ps1` entry point against one temporary Git repository. This adds substantial cumulative process startup cost on slower or busy Windows machines. The transcript does not identify the exact slow scenario or quantify shell startup versus Git or filesystem time. The test now uses two bounded PowerShell batches (one on each side of the synthetic registry commit). Every scenario invokes the unchanged production script in a fresh script scope; each performs independent fixture mutations and restores the original bytes or removes its temporary file in `finally`. The driver and input plan are stored in the fixture's ignored installation directory. A clean Git status is required before the next commit and at the end. The Node test requires a named result for every scenario, with exact component ordering and no missing or unexpected output. All original 27 scenarios and the original 60-second test deadline and required release-evidence test identity are retained. The eight shared-UI cases now assert the full affected component set rather than only a subset. Each child has a 45-second safety timeout and receives the test cancellation signal. A failed batch includes its recorded START/RESULT trace so a future failure can identify the last started scenario. No retries, skipped Windows assertions, production update logic, dependency rules, installed packages or release-evidence requirements were changed.

## Verification and remaining gate

Linux, Node 22.16.0: `node --check tests/updater-source.test.mjs` passed. With an isolated local Git repository and `LOCALAPPDATA`, the following targeted suite completed with 33 passes, 0 failures, 0 cancellations, 11 Windows-only skips:

```
NODE_OPTIONS=--experimental-strip-types node --test tests/updater-source.test.mjs tests/build-evidence.test.mjs tests/registry.test.mjs tests/release-store.test.mjs tests/coordinators.test.mjs
```

The first run without a Git checkout failed one build-evidence test; creating the isolated repository resolved the environmental prerequisite. Windows PowerShell is unavailable in this environment, so the modified Windows integration test itself has NOT been executed here. The startup reduction is established by the code structure, not a Windows benchmark. Before accepting the fix, run the exact test with the pinned Node runtime on the affected Windows machine, then the normal update with the existing full quality gates:

```
node --test --test-name-pattern="changed updates compare committed source with each installed build" tests/updater-source.test.mjs
```

If it still times out, collect the new batch trace; do not bypass the tests or increase the deadline without measuring the actual remaining bottleneck.
