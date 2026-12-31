# Changelog

All notable changes to **PipeGravity** are documented here. Dates are in UTC.

## [0.6.0] — 2026-12-31

### Added
- **Single Source of Truth (SOT) release state machine** (`src/server/release-state-machine.mjs`): pure `computeReleasePipelineState`, `classifyDeployWorkflowRun`, `formatDeployRunHeaderLabel`, `didTargetJobSucceed`, `resolveLastSuccessfulTargetRun`, and `resolveWorkspaceRole` (`Builder` / `Reviewer` / `Release Owner`).
- **Job-level shared deploy workflow routing:** accurately classifies shared workflows (e.g., `deploy.yml` with both Staging and Production jobs) from executed (non-skipped) jobs, never attaches a Production run to Staging or vice versa, and labels ambiguous queued runs as `Deploy (<workflow>) · Run #<id>`.
- **Live Cloud Run `@sha256` digest comparison:** queries `stageService` and `prodService` independently on refresh, locks Production as fail-closed `Unknown` when unreadable, and never trusts stale cached digests as `Up to Date`.
- **Open PR scanning & branch hygiene:** lists all open PRs across the repo with latest-per-name check deduplication, `Needs Update` detection for `BEHIND` branches, stale merged-branch cleanup (protecting base, dirty, unmerged, and bot branches), and fail-safe `git fetch --prune origin` on refresh.
- **Self-labeling generated deploy workflows:** added `run-name: "Deploy (${{ inputs.target }}) · ${{ github.ref_name }}"` to generated workflows (`src/server/gcloud-deploy.mjs`).
- **Plain-English diagnostics:** ANSI stripping in failure highlights plus dedicated `Database Setup Required` (`BASELINE MISSING` / `schema drift`), `Waiting for CI`, and `wif_creds_missing` (`gha-creds-*.json`) diagnoses.
- **Keyless WIF upgrade prompt:** detects legacy local `deployProd` scripts when Staging already uses GitHub Actions WIF and offers a 1-click upgrade card.
- **Open-source contributor docs:** added [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`CHANGELOG.md`](./CHANGELOG.md), and updated [`README.md`](./README.md) with SOT and role-aware workflow documentation.
- **Regression tests:** added 10 new test suites bringing coverage to **35 test files / 240 tests**.

### Fixed
- Eliminated duplicate `id="btn-ci-deploy-stage"` so workflow-mode secondary `Redeploy` works properly (`id="btn-ci-redeploy-stage"`).
- Fixed `buildWorkspaceCloudEnv is not defined` (#83), `setWorkspaceOverrides is not defined` (#85), and transient host `mcp server "..." not found` errors (#86).
- Prevented explicit `prodDeployedSha: ''` (skipped Production job) from falling back to top-level `prodRun.headSha`.
- Decoupled remote **Promote to Prod** from local `"Pass Verify & Build first"` checks when GitHub CI passed and Staging is verified.
- Made **Rollback Production** strictly fail-closed (`Unavailable` unless a real prior Production revision exists).
- Removed forced step numbering (`1 ·`, `2 ·`, `3 ·`), removed the duplicate Google Cloud Connect link, streamlined the `Cloud Hosting (Optional)` card, and moved 2-step confirmation boxes directly under their matching card.
- Fixed `Last Prod failed` appearing under `Up to Date` cards, evicted transient `"still in progress"` messages from `failedRunSummaryCache`, hid `Redeploy` while deploys are pending, and eliminated duplicate error blocks inside run consoles.
- Made initial dropdown load use `passive: true` so the Side Pane opens immediately without waiting on preview auto-start.

## [0.5.0] — 2026-12-21

- Apache-2.0 open-source release with single-file MCP App UI, loopback HMR proxy, `AGENTS.md` project context, Lint & Playwright verification, multi-account GitHub & Google Cloud scoping, exact-SHA workflow gates, and keyless WIF setup.
