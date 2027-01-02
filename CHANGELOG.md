# Changelog

All notable changes to **PipeGravity** are documented here. Dates are in UTC.

## [Unreleased]

### Added
- **Role-aware branch mental model** (#109): added `resolveBranchMentalModel()` and `resolveRoleAwareCtaLabel()` (`src/server/release-state-machine.mjs`) so the top-right button and popover header always match (`Open PR`, `Sync Branch`, `Fix Conflicts`, `Waiting CI…`, `Ready to merge`, `Deploy Stage`, `Promote Prod`, `Rolling back…`, `Fix Failure`, `Up to Date`), Builders never see deploy/merge prompts, and a `You: <branch>` chip appears when off `baseBranch`.
- **Workflow Consistency Audit** (#110): added pure, project-agnostic `auditWorkflowConsistency()` (`src/server/ci-strategy.mjs`) flagging missing `concurrency:` guards, unsafe `cancel-in-progress: true`, missing `timeout-minutes:`, and Staging ↔ Production `vars.*` vs literal `env:` asymmetry inside **Hosting Workflows** with a **`Fix in chat`** PR prompt.
- **Public pre-filled issue URL fallback** (#112): added `buildPublicIssueUrl()` (`src/server/connection-model.mjs`) so external users without collaborator write access can submit redacted reports via browser `issues/new`.
- **Provider default URL persistence & broader DB env detection** (#108, #109, #110): exported `isProviderDefaultUrl()` (`src/server/detector.mjs`), persisted live Cloud Run `status.url` into `stageDefaultUrl` / `prodDefaultUrl`, and broadened `detectHostingProviderMeta()` to read workflow YAML defaults/literals and `*_PGDATABASE` / `*_DATABASE` / `*_DB_NAME` / `*_MYSQL_DATABASE` / `*_DB` keys.
- **Always-on redacted GitHub issue drafting** (#109, #110): replaced the opt-out Auto-Fix toggle with automatic deduplicated (`sessionStorage`) redacted issue drafting asking confirmation before `gh issue create`. Optional `issueReporting` flag supported in `.pipegravity.json`.

### Changed
- **Zero-terminal Production status truth** (#112): when neither live Cloud Run digest is available (no active local `gcloud` session) and GitHub Actions shows both Staging and Production succeeded on the same SHA, `Promote to Prod` shows **`Up to Date`** (`Matches Stage (<sha>) via GitHub runs`). Partial live digest failures and missing SHAs remain fail-closed **`Unverified`**.
- **Streamlined flat Hosting & Publish UI** (#108, #109): removed divider pipe before Settings gear, justified `Preview`/`Git` tabs 50/50 when `Hosting` is hidden, flattened `Hosting` into separate non-collapsible cards (`Hosting Overview`, `Linked Resources`, dedicated `Keyless Auth (OIDC / WIF)`, `Hosting Workflows`), consolidated read-only metadata in `Hosting Overview` with always-visible custom URL rows, disabled-until-dirty **Save**, single icon action row (distinct plug icon for Reconnect), external-link icons beside `Staging`/`Production` labels, single-row `main → stage↗ → prod↗` strip with `Workflow ↗` links, and amber `Checking…` feedback on refresh.

### Removed
- Removed the local History drawer (`#btn-open-history`, `#drawer-history`), `app_list_checkpoints` / `app_save_checkpoint` / `app_restore_checkpoint` tools, dead `.pg-history-*` CSS, unused `checkpointResult` / `restoreResult` types, duplicate `Live Environments` card, duplicate drift status line, and stale History / Auto-Heal E2E selectors (#108, #109, #110).

### Fixed
- Fixed Publish popover closing unexpectedly when hovering over native OS tooltips while the preview `<iframe>` remained focused (#109).
- Fixed **Edit Target Save** capturing form values after re-rendering (#108).

## [0.9.1] — 2027-01-01

### Changed
- Version bump and release packaging after PR #106 (`live-state GitHub Protection, Hosting separation & flat UI`).

## [0.9.0] — 2027-01-01

### Added
- **Zero-secret GitHub hosting readiness inspector** (#99, #101): added pure `inspectGithubHostingReadiness` (`src/server/ci-strategy.mjs`) and read-only `app_inspect_gh_hosting_readiness` (`src/server/server.mjs`) comparing local `.github/workflows/*.yml` against live GitHub `actions/variables`, `actions/secrets`, and `environments` **names only** (never values), detecting missing `environment:` blocks, missing vars/secrets/environments, and keyless OIDC/WIF vs legacy static JSON keys.
- **1-click GitHub Environment bootstrap** (#101): added idempotent Admin-gated `app_ensure_gh_environments` (`PUT repos/:owner/:repo/environments/:name`) wired to **`Create Missing Environments`** in **Settings → Hosting**.
- **Adaptive `Setup WIF` / `Manage WIF` & hosting-agnostic 4-workflow prompts** (#98, #101): auto-detects all 4 workflows (including new `workflows.ci` detection in `src/server/detector.mjs`) and injects live detected gaps into the chat prompt.
- **Read-only Version Comparison strip** (#98): displays `main <sha> → staging <sha> → prod <sha>` with a 1-line GitHub next-step instruction directly in the **Publish** popover.
- **Unified `Advanced Settings` (`Admin` badge) cards** (#98): consolidated all admin controls into a single bottom card on **Preview** (Server Config, Auto-Fix), **Git** (GitHub Protection + `Edit CODEOWNERS (PR)` + `Manage Collaborators ↗`, Pull Request, CI), and **Hosting** (Hosting Connection / Workflows / WIF) — hidden from regular Builders.

### Changed
- **Fail-closed upstream dependency locks & always-unlocked Rollback** (#97): `Deploy to Staging` locks as `Waiting for CI` on `missing`/`starting`/`queued`/`in_progress`/`waiting`; `Promote to Production` locks as `Waiting for Staging` on active or failed Staging deploys (and `Unknown` on `stageQueryError`); `Rollback Production` **never** locks on CI or Staging runs.
- **Streamlined read-only `Hosting` tab** (#98): removed legacy GCP forms (`renderWifLinkCard`, `Google Cloud (Connected)`, manual workflow inputs) — reducing `ui/app.html` from `716 KiB` to **`~695 KiB`**. Strictly Admin-only (`canAdminRepo === true`).

### Fixed
- Fixed `findCliBinary is not defined` in `app_inspect_gh_hosting_readiness` and `app_ensure_gh_environments` (#100, #101) by using `resolveGhBin()`.
- Fixed duplicate `[data-ext-url]` listeners and updated `openUrlOrPane` to route external `https://` links directly through `app.openLink({ url })` (#102).

## [0.8.1] — 2027-01-01

### Fixed
- **Stale PR check summary in `Send to GitHub (PR)`** (`src/ui/app.ts`): scoped `Passing` / `Failed` / `Pending` badges, failing check rows, and `✓ passed · ⏳ pending · ✗ failed` counts strictly to an active branch PR (`hasBranchPr = Boolean(ciForWs?.prUrl)`), showing **`✓ Synced`** / **`No open PR`** instead of stale check counts from the last merged PR on `main`.
- **Eager permission prefetch & loading state** (`src/ui/app.ts`): pre-fetches `app_get_ci_status` once per bound workspace on initial load (`ciPrefetchedWorkspace`) so repo admins don't briefly see admin controls hidden on first **Settings** open, and displays **`Checking GitHub permissions…`** while loading (hiding **Refresh** until settled).

## [0.8.0] — 2027-01-01

### Added
- **Two-level permissions & role enforcement** (`src/server/release-state-machine.mjs`, `src/server/server.mjs`): added `isUserInCodeowners(content, login)` with GitHub **last-matching-rule-wins** semantics, extended `resolveWorkspaceRole` so GitHub `viewerPermission` is checked **first and wins** over `CODEOWNERS`, wired `.github/CODEOWNERS` + `ghLogin` into `app_get_ci_status`, and enforced `canAdminRepo` in `app_apply_ci_strategy`.
- **Actionable restriction guidance** (`src/server/release-state-machine.mjs`, `src/ui/app.ts`): shows a **Permission Status + Refresh** banner in **Settings → Git → Repository** explaining why admin options are restricted and exactly how to remove the restriction (including when a GitHub `ADMIN`/`MAINTAIN` is not listed in `.github/CODEOWNERS`, when listed in `CODEOWNERS` with lower GitHub access, or when a Builder needs Admin/Maintain access).
- **Split Pull Request & CI cards** (`src/ui/app.ts`): separated **CI & PR** into **Pull Request** (first) and **CI** (single column, `n selected` badge, collapsed **Optional / heavy**), and moved **GitHub Protection** into **Repository**.
- **Baseline GitHub governance hardening** (`src/server/ci-strategy.mjs`, `src/server/server.mjs`): added `allow_auto_merge: false` to `buildDefaultRepoMergeSettingsPayload()` and best-effort `default_workflow_permissions: 'read'`, `secret_scanning`, and `secret_scanning_push_protection` to `app_setup_repo_governance`.

### Changed
- **Builder-safe UI & Hosting tab access** (`src/ui/app.ts`): hid mutation/admin controls from regular Builders (`Rename App`, `Advanced Server Config`, `Auto-Fix Preview Errors`, `Repository → Change / Unlink / GitHub Protection`, `Branch → Clean`, `Pull Request`, `CI`, and Deploy/Promote/Rollback cards). Allowed Repo Owners (`canAdminRepo`) to view the **Hosting** tab so they can connect their cloud account.
- **Streamlined CI check catalog** (`src/server/connection-model.mjs`): removed redundant `secret_scan` check (`14` → `13` unique checks) now covered by GitHub secret scanning & push protection.
- **Clean PR workflow naming & native branch auto-delete** (#91, #92): renamed `.github/workflows/ci.yml` → `.github/workflows/pr-validation.yml` (`Pull Request Checks`) and removed `.github/workflows/automerge.yml` so human merges trigger native `delete_branch_on_merge: true`.

### Fixed
- Fixed `canReview` privilege leak (`isReviewer || true` → `isReviewer`) in `resolveWorkspaceRole`.
- Fixed undefined `buildGithubStepEnv` in `app_apply_ci_strategy`, `app_setup_repo_governance`, and `app_merge_and_cleanup_pr` by using `resolveGhAccountEnvStrict` + `buildChildEnv`.

## [0.7.0] — 2026-12-31

### Added
- **Strict `--commit <HEAD_SHA>` CI-readiness lock** (`src/server/release-state-machine.mjs`): added `stripWorkflowOrderPrefix`, `isDeployWorkflowRef`, `isRequiredCheckWorkflowRef`, and `evaluateHeadCiReadiness` — ignores deploy/promote/rollback workflows, fails closed on active/failed/cancelled/`timed_out` check runs, holds a `Waiting for CI to start…` grace window when 0 check runs exist yet after merge, fails closed as `Unknown` on `gh` errors, and surfaces **`Fix in Chat`** on failing CI.
- **4-workflow generator parity** (`src/server/gcloud-deploy.mjs`, `src/server/detector.mjs`): added `PIPEGRAVITY_FOUR_WORKFLOW_PATHS`, `buildPipegravityStageWorkflow`, `buildPipegravityProdWorkflow`, `buildPipegravityRollbackWorkflow`, and `buildPipegravityFourWorkflowPlan` emitting ordered workflows (`1 · Pull Request & Main Checks`, `2 · Deploy to Staging`, `3 · Promote to Production`, `4 · Rollback Production`) with `run-name:`, pinned SHAs, `actions/checkout` before WIF auth, and explicit `PROMOTE-PRODUCTION` / `ROLLBACK-PRODUCTION` gates.
- **1-click `Setup Default Ruleset & Workflows`** (`app_setup_repo_governance` in `src/server/server.mjs`, builders in `src/server/ci-strategy.mjs`): strictly gated on GitHub login **and** `ADMIN`/`MAINTAIN` permission. Applies squash-only merges with `delete_branch_on_merge: true`, creates/updates the `protect-main` ruleset (`strict_required_status_checks_policy: true`, `require_code_owner_review: true`, `dismiss_stale_reviews_on_push: true`), scaffolds `.github/CODEOWNERS` if missing, and writes ordered workflows 1–4 without overwriting hand edits.

### Changed
- **PR-first, read-only release cards** (`src/ui/app.ts`): removed manual `Deploy`, `Redeploy`, `Promote`, `Rollback`, `Cancel Run`, `Re-run failed`, and `Deploy Fix to Preview` buttons from PipeGravity so deployments, cancels, and re-runs remain exclusive to GitHub Actions while keeping **`Send to GitHub (PR)`**, status badges, `View run ↗` / `Live CI ↗`, and **`Fix in Chat`**.
- **Builder vs Reviewer gating** (`src/ui/app.ts`, `src/server/server.mjs`): restricted **`Merge & Clean Branch`** and **`Clean Up Merged Branches`** to reviewers/owners (`ADMIN`/`MAINTAIN`/`WRITE`); builders open/update PRs and wait for review on GitHub.
- **PR-only generated CI workflow** (`src/server/ci-strategy.mjs`): removed `push: [main]` from newly generated workflows so CI runs once per PR against the latest `main`.
- **Settings labels** (`src/ui/index.html`, `src/ui/app.ts`): renamed tabs to **`Preview` · `Git` · `Hosting`** and subtitle to **`Hosting account, project, region & linked services`**.
- **Ordered workflow names** (`.github/workflows/ci.yml`, `src/server/ci-strategy.mjs`, `src/server/gcloud-deploy.mjs`): prefixed top-level `name:` with `1 ·`–`4 ·` to match PipeGravity's pipeline order in GitHub Actions.

### Removed
- Removed 10 unused `app_*` MCP tools (`app_enable_format_on_save`, `app_rerun_failed_workflow_jobs`, `app_cancel_workflow_run`, `app_resolve_cloud_link`, `app_build_wif_plan`, `app_build_wif_cleanup_plan`, `app_apply_deploy_workflow`, `app_scaffold_github_kit`, `app_scaffold_verify_skill`, `app_preview_wif_setup`).
- Removed dead UI listeners and state (`wfProdConfirm`, `deployDispatchBusy`, `deployDispatchError`, orphaned deploy/confirm handlers) — **-600 lines** across `src/ui/app.ts` and `src/server/server.mjs`, `ui/app.html` reduced to **711.7 KiB**.
- Removed redundant `delete-merged-branch` job from `.github/workflows/automerge.yml` (handled natively by GitHub's `delete_branch_on_merge: true`).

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
