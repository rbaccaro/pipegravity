# Changelog

All notable changes to **PipeGravity** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.0] - 2026-12-21

### Normalized to Native Google Antigravity Architecture

- **Replaced OpenSpec with Native Antigravity Project Context (`src/server/agent-context.mjs`, `src/server/server.mjs`, `src/ui/app.ts`):**
  - Auto-detects `AGENTS.md`, `GEMINI.md`, `.agents/rules/*.md`, `.agents/skills/*/SKILL.md`, and `.agents/hooks.json` with pure filesystem reads (`0` subprocesses).
  - Scaffolds a native `AGENTS.md` on `+ Start New` (`app_create_project`) so Antigravity loads project rules automatically on turn 1.
  - Replaced the OpenSpec card in **Settings → Quality** with **Project Instructions (Antigravity)** (1-click file chips + `Create AGENTS.md` + `Plan Next Feature`) and removed third-party `openspec validate` nags from **Publish Stage 1**.

## [0.4.0] - 2026-12-21

### Changed & Hardened

- **Relicensed to Apache-2.0 (`LICENSE`, `NOTICE`, `package.json`, `plugin.json`, SPDX headers):**
  - Transitioned PipeGravity from `AGPL-3.0-only` to **Apache License, Version 2.0** (`Apache-2.0`) with an official `NOTICE` file for frictionless enterprise, university (UCR IT), and Google Antigravity Partner Marketplace compatibility.
- **Git Reliability & UX Hardening (`src/server/git-ops.mjs`):**
  - Excludes untracked secondary lockfiles from `dirtyCount` and PR dirty checks, skips empty staged commits cleanly (`hasStagedChanges()`), redacts credentials/tokens in Git error messages (`formatSanitizedGitError()`), ignores `MERGED`/`CLOSED` PRs when checking for open PRs, and atomically syncs `origin/<branch>` on both fast-forward and lease rebases.

## [0.3.23] - 2026-12-18

### Added & Hardened

- **GitHub `GH007` Private Email Auto-Recovery & Per-Workspace Author Sync (`src/server/git-ops.mjs`, `src/server/server.mjs`):**
  - Resolves the active or workspace-pinned GitHub account's noreply identity (`<id>+<login>@users.noreply.github.com`) via `gh api user` without touching global `gh auth` or `~/.gitconfig`.
  - Automatically syncs repo-local `user.email` when pinning a workspace `githubAccount` or initializing Git without a configured email.
  - Detects `GH007` private-email rejections during `executeGitSync`, `createPullRequest`, and `publish_repo`, safely rewrites unpushed local commit author(s) (amending single commits or rebasing unpushed commits above `@{u}`), and retries the push automatically.
- **Unified GitHub Repository Card, 2-Way Sync & `main` Protection (`src/ui/app.ts`):**
  - Merged **Branches** directly inside the **GitHub Repository** card in `Settings → GitHub` with directional `↑ N` / `↓ M` status pills, manual `↻` Fetch, and always-accessible **Pull / Rebase**.
  - Added inline 2-step **`main` branch protection** confirmations before direct pushes to `main`/`master` (offering **Create Branch & PR Instead** as the primary action).
  - Added an explicit amber **PR branch alert** and editable **New Feature Branch Name** field whenever opening a PR from `main`/`master`.

## [0.3.22] - 2026-12-18

### Added & Hardened

- **Multi-User Git Freshness, Safe Staging & Per-App Cloud Scoping (`src/server/git-ops.mjs`, `src/server/detector.mjs`, `src/server/cloud-integrations.mjs`, `src/server/server.mjs`, `src/ui/app.ts`):**
  - Session-start & 90s-throttled background `git fetch --prune`, auto-fast-forward on clean default branches, `baseBehindCount` tracking, and 1-click autostash rebase with clean conflict abort.
  - Shared safe staging helpers (`buildSafeStagePlan`, `stageWorkspaceChangesSync`, `stageWorkspaceChangesAsync`) that check `git check-ignore` before passing `:(exclude)` and unstage protected `.env*` / untracked secondary lockfiles.
  - `PATH`-verified package manager fallback (`bun`/`pnpm`/`yarn` → `npm`), unignored `.env` warning + 1-click `.gitignore` fix.
  - Firestore + logical Cloud SQL DB discovery, non-secret `firebase-applet-config.json` cross-project detection, per-workspace `linkedJobs`/`linkedDatabases`/`linkedHostingSites`, cross-workspace cloud collision guardrails, and scoped `PIPEGRAVITY_*` deploy env vars.

## [0.3.11] - 2026-12-17

### Added & Hardened

- **Server/Proxy Crash Banner, Plugin-Only Filtering, GitHub Fingerprint Deduplication & Opt-In Auto-Reporting (`src/server/diagnostics.mjs`, `src/server/upstream-contribute.mjs`, `src/server/server.mjs`, `src/ui/app.ts`):**
  - Surfaces newly recorded `server_error` and `proxy_error` diagnostics in `#plugin-error-banner` (in addition to `ui_error`).
  - Strictly filters `Captured Plugin Error(s)` and upstream issue diagnostic excerpts to plugin categories (`ui_error`, `server_error`, `proxy_error`, `preview_boot_error`, `mcp_timeout`) so user-app errors never leak into PipeGravity reports.
  - Deduplicates bug reports against open GitHub issues on `rbaccaro/pipegravity` by 12-char `fingerprint`, commenting `+1 deduplicated occurrence` on existing issues instead of filing duplicates.
  - Adds an explicit opt-in **Auto-Report Plugin Crashes** toggle in `Settings → About` (strictly `OFF` by default for zero telemetry, requires `gh` sign-in, rate-limited to once per `${version}:${fingerprint}`).

## [0.3.10] - 2026-12-17

### Fixed (Community Issues #28, #29, #30, #31)

- **Nested Git Repo Safety (#28, `src/server/git-ops.mjs`):** `readGitSnapshot()` now compares `git rev-parse --show-toplevel` against the workspace's canonical path so a subfolder inside a parent Git repo is never mistaken for its own repo, and scopes `git add -A -- .` strictly to the workspace.
- **Global Sidebar Project Creation Guidance (#29, `src/ui/app.ts`):** When creating a project from the full-page sidebar (without an active chat conversation), shows a clear next-step tip telling the user to open the folder as an Antigravity Project to chat with the agent about it.
- **Selection Bar Clarity & Auto-Clear (#30, `src/ui/app.ts`):** Reworded `"Selected for next message"` to `"Attached to chat"` and auto-clears the bar on route navigation or preview reload.
- **Checks, History & Chat Prompt Polish (#31, `src/server/git-ops.mjs`, `src/server/server.mjs`, `src/ui/app.ts`):**
  - OpenSpec badge now shows `0 specs · N change(s)` when active changes exist.
  - Added a `"Sent ✓"` debounce on `Build Tasks` to prevent accidental double-sends.
  - Switched `git status --porcelain` to `-uall` so untracked directories report exact file counts.
  - Appended `(Reply in the user's conversation language.)` to agent prompts so non-English conversations keep their language.
  - Updated Save & Sync no-remote hint to match `"Create GitHub Repo"`, formatted sub-100ms run durations as `<0.1s`, and cleared stale `git_sync` logs once a remote is connected.

## [0.3.9] - 2026-12-17

### Improved

- **Zero-Dependency Local UI Preview Policy (`src/server/detector.mjs`, `skills/pipegravity/SKILL.md`, `src/ui/app.ts`):**
  - Prioritizes lightweight frontend-only preview scripts (`dev:preview`, `dev:ui`, `dev:web`, `dev:client`, `dev:frontend`) across all JS/TS frameworks and bypasses heavy full-stack/container `dev` scripts (`tsx ... server`, `nodemon`, `docker compose`, local DB daemons) to pure frontend dev servers (`npx vite`, `npx next dev`, built-in static server).
  - Enforces Zero-Dependency Local UI Preview in `SKILL.md` and setup prompts: never spin up Docker or local databases just to run Live Preview; prefer proxying `/api` to Stage/Prod or a lightweight dev-only Vite middleware stub.

## [0.3.8] - 2026-12-17

### Fixed & Streamlined

- **Eliminated `McpError: MCP error -32001: Request timed out` & Blocking Server Operations (`src/ui/mcp-resilience.ts`, `src/ui/app.ts`, `src/server/*.mjs`):**
  - Added per-tool JSON-RPC timeout budgets (`210s` for `app_cloud_auth` browser OAuth login, `180s` for `ui/message` and network Git/PR/update tools, `90s` default, `15s` passive polls) and safe wrappers around `callServerTool`, `sendMessage`, `updateModelContext`, and `connect` (with retry).
  - Prevented duplicate foreground fallback on background `ui/message` (`target: "new"`) timeout, suppressed false crash banners on transient `-32001`/`-32000`/`AbortError` transport events (logging silent `mcp_timeout` + calm toast), and added single-flight + `visibilitychange`-aware polling.
  - Made built-in `git_sync` run upfront secret scanning and execute asynchronously in the background, added stale-while-revalidate async refreshes for `gh`/`gcloud`/`openspec` CLI probes, added async `submitUpstreamProposalAsync`, and added a `45s` `AbortController` timeout on release archive downloads.
- **Google Cloud Connect → Auto-Save → Create Project UX (`src/server/cloud-integrations.mjs`, `src/server/server.mjs`, `src/ui/app.ts`):**
  - Auto-persists newly connected Google accounts immediately after browser sign-in so reloads never lose the connected account, and adds inline **`+ New` / Create GCP Project** (`app_cloud_auth` `create_project`) when an account has `0` projects.
- **Unified Settings Subtabs & Publish Popover Hierarchy (`src/ui/app.ts`):**
  - Removed redundant Cloud identity form duplication in the `Publish` popover (replaced with a 1-row summary + `Connect / Change →` link to `Settings → Cloud`).
  - Streamlined `Settings → Cloud` into a single auto-saving Account/Project/Region card (removing duplicate manual inputs and redundant Save buttons) + `Hosting Provider` + collapsed `URLs & Deploy Commands (Advanced)`.
  - Reordered `Settings → GitHub` to connection-first (`GitHub Account & Remote` with auto-saving account selector → `Git Branch` → `Save & Sync`), moved `.pipegravity.json ↗` to the `Project` card, and synced `About`'s GitHub badge with the workspace's active account.

## [0.3.7] - 2026-12-17

### Added & Hardened

- **100% Multi-Account, Per-Workspace Isolated Google Cloud, Firebase & GitHub CLI Support:**
  - **Per-Workspace Cloud Identity (`src/server/detector.mjs`, `src/server/server.mjs`):** Added `cloud: { gcpAccount, gcpProjectId, gcpRegion }` to workspace settings, `configure_pipegravity`, `app_save_settings`, and `.pipegravity.json`. Deploy/stage/prod/rollback steps inject `CLOUDSDK_CORE_ACCOUNT`, `CLOUDSDK_CORE_PROJECT`, and `CLOUDSDK_RUN_REGION` strictly into that child process (never mutating global `gcloud config`).
  - **Multi-Account Cloud Discovery Tool (`app_cloud_auth` in `src/server/cloud-integrations.mjs` & `src/server/server.mjs`):** Lists locally credentialed `gcloud` accounts, launches side-by-side browser sign-in (`gcloud auth login --no-activate --update-adc`), and lists accessible GCP projects per account with explicit `reauthRequired` detection for expired tokens.
  - **Firebase CLI Per-Workspace Scoping (`src/server/detector.mjs`):** Auto-detected `firebase-tools` preview and production deploy commands automatically append workspace-scoped `--project` and `--account` flags when configured.
  - **Multi-Account GitHub CLI Scoping (`src/server/git-ops.mjs`, `src/ui/app.ts`):** Added optional per-workspace `githubAccount` setting (`Settings → GitHub` account pin) that resolves `gh auth token --user <login>` into child-process `GH_TOKEN` only (never calling `gh auth switch` globally).
  - **Cloud Account & Project Picker UI + Isolation-Safe Prompts (`src/ui/app.ts`, `skills/pipegravity/SKILL.md`):** Added Google Account, GCP Project (dropdown + refresh + manual fallback), and Region selectors in `Settings → Cloud` and `Publish` popover, and updated Cloud Run / Firebase setup prompts & `SKILL.md` guardrails so agents never assume or reuse accounts/projects across workspaces.

## [0.3.6] - 2026-12-17

### Fixed

- **Antigravity Marketplace Strict-Mode README Images (`README.md`, `scripts/build.mjs`, `scripts/validate-plugin.mjs`):**
  - Replaced external `img.shields.io` badge URLs in `README.md` (blocked by Antigravity Marketplace strict mode) with a clean inline Markdown metadata bar.
  - Bundled `docs/images/` into `dist/pipegravity/` during `npm run build` so relative README screenshots exist in packaged zip installs.
  - Added strict validation in `scripts/validate-plugin.mjs` rejecting external `http(s)://` image URLs in `README.md` and verifying all relative image paths exist inside the plugin bundle.

## [0.3.5] - 2026-12-17

### Fixed & Tested

- **Publish Popover Click-Outside Fix (`src/ui/app.ts`):** Stopped click propagation inside `#publish-popover` and ignored detached click targets (`!target.isConnected`) so inner actions that re-render the popover (`Clear & Recheck`, `PR to GitHub`, `Promote to Production`) never falsely close it.
- **Full Real-Browser Playwright E2E Suite (`tests/e2e/host-harness.mjs`, `tests/e2e/pipegravity-full.spec.ts`, `playwright.config.ts`):** Added `npm run test:e2e` (`@playwright/test` devDependency only; `0` runtime dependencies in `dist/pipegravity.zip`) verifying all 11 suites in Chromium: onboarding, responsive 0px-overlap checks, visual `Select`, runtime errors, stage-gated Publish/Republish, History exact restore, 5 Settings scopes + 6.6s poll focus stability, multi-window isolation, Light/Dark themes + zero console/page errors + ARIA/Escape, live `Stop` cancellation + Global Sidebar fallback + XSS neutralization, and clean-room `dist/pipegravity.zip` boot.

## [0.3.4] - 2026-12-17

### Added

- **1-Click Plugin Error-to-PR Banner & Ready-to-Go Bug PR Prompts (`src/ui/app.ts`, `src/ui/index.html`, `src/ui/styles.css`):**
  - When PipeGravity itself encounters an unhandled runtime error, surfaces a calm, dismissible bottom banner with a 1-click **`Report Fix as PR`** button (dispatches a ready-to-go, sanitized, project-agnostic Draft PR prompt to Antigravity for `rbaccaro/pipegravity`) plus **`Review in About`**.
  - Upgraded `Settings → About → Feedback & Pull Requests`: surfaces captured plugin errors with 1-click **`Fix as PR`**, adds primary **`Fix & Open PR`** alongside **`Open Issue`** on the `Bug` tab, and provides **`Copy PR Prompt`** fallback outside chat conversations.

## [0.3.3] - 2026-12-17

### Hardened

- **Mandatory Preview-First Pipeline Gate (`src/ui/app.ts`, `src/ui/styles.css`, `skills/pipegravity/SKILL.md`, `AGENTS.md`):**
  - Web apps whose Live Preview server is not running now display an amber **`Preview your changes first`** gate with a 1-click **`Start Live Preview`** button inside `#publish-popover`, keeping **`PR to GitHub`**, **`Deploy to Stage`**, and **`Promote to Production`** gated until Live Preview is running with `0` runtime errors.
  - Added live change-count preview inside the inline `PR to GitHub` form and an explicit readiness checklist (`Preview ✓ · Checks ✓ · Stage ✓`) inside the 2-step `Promote to Production` confirmation guard.
  - Codified the Preview-First PR & Release rule in `AGENTS.md` and `skills/pipegravity/SKILL.md`, and clarified the `100% free forever` callout in `README.md`.
- **10-Point E2E Hardening Pass & Built-In Plugin Updater (`src/proxy/bridge-proxy.mjs`, `src/server/git-ops.mjs`, `src/server/detector.mjs`, `src/server/server.mjs`, `src/server/updater.mjs`, `src/ui/app.ts`):**
  - Rewrites `Origin`/`Referer` on HTTP & WebSocket upgrades, rewrites `3xx` `Location` redirects back to the bridge, and strips conflicting CSP on local HTML responses.
  - Converts network Git/`gh` operations to non-blocking async `spawn` with `app_cancel_run` cancellation, hardens PR flow (fork `--repo`, empty-branch guard, existing PR detection, loading state + form preservation on error), and uses exact `git read-tree --reset -u` snapshot restore.
  - Preserves focused inputs & open `<details>` across 6s polls, adds `Clear & Recheck` + true bridge reload, enables solo-builder `Commit & Push`, improves `roots/list` rename self-healing, upgrades `extractDeployedUrlFromLog` + Firebase `--non-interactive` build deploys, and allows disabling gates with `""`.
  - Added SHA-256-verified **`Update Plugin`** section in `Settings → About` (`app_check_update` / `app_update_plugin`) with active-when-needed update button.

## [0.3.2] - 2026-12-17

### Improved

- **Stage-Gated Publish / Republish Button & Popover (`src/ui/app.ts`, `src/ui/styles.css`, `src/ui/index.html`):**
  - Topbar CTA automatically reflects live status (red dot on preview runtime error or failed check, amber while running, green when clean/ready) and switches to **`Republish`** when a live Production URL has pending edits.
  - Rebuilt `#publish-popover` around real release stages: **Preview Health Gate** (blocks release actions & offers 1-click **`Fix in Chat`** when preview errors exist), **Verify & Test** (`Run Checks`, `Playwright E2E`), **GitHub & Upstream** (`PR to GitHub` with inline Draft/Ready PR creation, `Commit & Push`, `Sync Upstream`), **Staging** (`Deploy to Stage`, `Stage E2E`, Staging URL), and **Production** (`Promote to Production` & `Rollback Production` with mandatory 2-step `confirmProd: true` guard), hiding unconfigured stages cleanly.

## [0.3.1] - 2026-12-17

### Fixed

- **Git Branch Header Icon Alignment (`src/ui/app.ts`):** Aligned the `Git Branch` heading icon inline with its label (`display: inline-flex; align-items: center; gap: 6px;`) inside `Settings → GitHub`.

## [0.3.0] - 2026-12-17

### Added & Improved (Public-Ready Milestone)

- **Git Remote Connect, Update & Disconnect in Settings (`src/server/git-ops.mjs`, `src/server/server.mjs`, `src/ui/app.ts`):**
  - Added `manageGitRemote` + `app_github_collab` actions (`connect_remote`, `disconnect_remote`) so builders can connect an existing Git remote URL (`https://`, `git@`, `ssh://`, or `owner/repo` shorthand), update `origin`, or safely disconnect `origin` (with 2-step confirmation while preserving all local files & commits).
- **Complete Zero-Knowledge Env Doctor (`src/server/env-doctor.mjs`, `src/ui/app.ts`):**
  - Detects `.env` / `.env.local` / `.env.development` keys even when no `.env.example` exists, scans common monorepo subdirectories (`apps/*`, `packages/*`, `frontend`, `web`, `server`, `api`) when root has no env files, offers 1-click names-only `.env.example` generation (zero secret values copied), and displays a calm `None needed` badge + `+ Create .env` button for zero-env repositories.
- **Zero-Friction Workspace Detection & Recent Projects (`src/server/server.mjs`, `src/ui/app.ts`):**
  - Safely auto-binds `process.cwd()` on workspace-scoped launches when it is a real project directory (never homedir, `/`, or plugin cache), and renders 1-click **Recent Projects** pills on the Welcome card for instant reopening when launched unbound from `+ PipeGravity`.

## [0.2.9] - 2026-12-17

### Fixed

- **Responsive Topbar & Icon Layout (`src/ui/styles.css`):** Prevented header controls from overlapping in narrow Antigravity Side Panes (`<= 680px`) by wrapping the browser bar (`viewport`, `reload / route`, `select`, `pop-out`) cleanly onto row 2 while keeping the project cluster (`PipeGravity | History | Settings`) and `● Publish` button neatly aligned on row 1 with extra-narrow (`<= 380px`) sizing rules.

## [0.2.8] - 2026-12-17

### Added & Polished

- **Reorganized 3-Tab Welcome & Git Clone Onboarding (`src/server/git-ops.mjs`, `src/server/server.mjs`, `src/ui/app.ts`):**
  - Added `app_clone_repo` + safe `normalizeCloneRepoUrl` (`https://`, `http://`, `ssh://`, `git@`, `file://`, and `owner/repo` shorthand with leading `-` flag-injection protection) so builders can clone any Git repository directly from the Welcome screen.
  - Reorganized the onboarding card into one compact 3-tab flow (**`+ New` | `📁 Open` | `⎇ Clone Git`**) with a shared inline save-location picker and 1-click **`✨ Connect This Chat's Project Folder`** action when launched from an Antigravity conversation.
- **Consistent `Settings → About` Layout (`src/ui/styles.css`, `src/ui/app.ts`):**
  - Fixed icon + label wrapping inside `.pg-file-chip` and `.pg-choice-pill` buttons with explicit inline-flex alignment, uniform heights (`26px` chips / `32px` pills), single-line `nowrap` labels, and consistent `.pg-subcard` spacing and key-value rows.

## [0.2.7] - 2026-12-17

### Hardened Isolation & Fixes

- **Strict Per-Project & Multi-User State Isolation (`src/server/project-store.mjs`, `src/server/server.mjs`, `src/ui/app.ts`):**
  - Replaced monolithic shared overrides/autoHeal/stepHistory storage with isolated per-project `<PLUGIN_DATA>/projects/<sha256>.json` files written atomically with owner-only `0700`/`0600` permissions and per-user tmpdir scoping.
  - Eliminated all cross-window server globals (`lastFallbackWorkspace`, `activeWorkspace`, `workspaceEpoch`) and UI background epoch hijacking so connecting or configuring Project A in one Antigravity window can never override Project B or an unbound window.
  - Scoped `autoHeal` per project and automatically migrated per-project state files on sibling folder renames.
- **Normalized Standby Card Label (`src/proxy/bridge-proxy.mjs`):** Normalized `pipegravity` -> `PipeGravity` on the plugin repository standby card and updated its hint copy to point to `Settings (⚙)`.

## [0.2.6] - 2026-12-17

### Fixed & Streamlined

- **Single-Root Workspace Auto-Detection (`src/server/server.mjs`):** When only one valid IDE workspace root is open (including plugin/CLI repositories such as `PipeGravity` itself), `open_pipegravity({})` now auto-detects that workspace along with its `openspec/`, Git branches, and Checks—while still preferring real web apps over plugin repos when both are open simultaneously.
- **Beginner-Friendly 1-Card Welcome Screen (`src/ui/app.ts`):** Consolidated the 3 stacked welcome/folder cards and duplicate inputs into one clean 2-tab card (`New Project` | `Open Existing`) with a single project name input, inline location switcher, and auto-opened visual folder browser.

## [0.2.5] - 2026-12-17

### Added & Fixed

- **Single-Row Unified Pill Header (`src/ui/index.html`, `src/ui/styles.css`, `src/ui/app.ts`):**
  - Removed the redundant second sub-toolbar and `Preview` button, grouping the normalized project label (`PipeGravity`) with History (`↺`) and Settings (`⚙`) on the left, viewport/route/select/popout in the center, and a solid pill `● Publish` button on the right.
- **Focused Floating Publish Popover (`#publish-popover`):**
  - Clicking `● Publish` opens a calm top-right popover directly over the live preview containing only what is needed to publish (Website URL with 1-click Copy & Open, live check/publish status, and `Publish changes` with inline confirmation).
- **Reorganized 5-Scope Settings Drawer (`Project · GitHub · Checks · Cloud · About`):**
  - Moved folder controls (`Change Folder…`, `New Project`, server controls, `.env`) into `Project`, Git branches/sync/PRs/forks into `GitHub`, OpenSpec/Lint/Playwright into `Checks`, URLs/deploy commands into `Cloud`, and merged Support & About into `About` with single-line taglines.
- **Collapsible History Snapshots:** Converted History commits and uncommitted file lists into compact collapsible `<details>` rows for effortless scanning.

## [0.2.4] - 2026-12-16

### Added & Fixed

- **Smart Multi-Root Workspace Detection (`src/server/server.mjs`, `src/server/detector.mjs`):**
  - Side Pane `+` launches (`open_pipegravity({})` with empty args) now automatically skip open Antigravity plugin source repositories (`isAntigravityPluginRepo === true`, such as `PipeGravity` itself) so the user's actual web app workspace (`Civic.Center-OS`, etc.) is detected and auto-started immediately.
  - Eliminated cross-window `lastFallbackWorkspace` leakage on `{}` window launches so folderless chats reliably enter `needs_project_folder` mode, and multi-app sessions prompt 1-click confirmation instead of guessing the wrong window's project.
- **Visual Folder Browser & Topbar `Change Folder…` / `+ New Project` (`src/ui/app.ts`, `src/server/detector.mjs`):**
  - Added `app_browse_folders` + an inline clickable visual Folder Browser (`Browse Folders…`) so non-technical users never have to type raw filesystem paths.
  - Added `Change Folder…`, `+ New Project`, and 1-click `Detect Folder from Chat` actions inside `#project-popover` and the folder setup screen while preserving strict 1-window = 1-project isolation.
- **Lean Single-Job GitHub CI (`ci.yml`):** Streamlined PR verification from a 6-job multi-OS matrix down to a single ~25-second `Gate / Deterministic Verify` runner on `ubuntu-latest` with zero runner-queue or Windows boot overhead.

## [0.2.3] - 2026-12-16

### Added & Fixed

- **Template-Aware Zero-Knowledge `.env` Doctor (`src/server/env-doctor.mjs`, `src/ui/app.ts`):** Keys left intentionally blank in `.env.example` (`GCS_BUCKET=`, `SMTP_HOST=`, `RESEND_API_KEY=`, etc.) are now recognized as valid optional blank keys (`29/29 Ready`, `healthy: true`) rather than false-positive warnings, plus 1-click incremental missing-key sync when `.env` already exists.
- **Strict 1-Window Isolation + Brand-New Folderless Project Flow (`src/server/detector.mjs`, `src/server/server.mjs`, `src/ui/app.ts`):**
  - Removed cross-project folder lists from `#project-popover` so bound windows strictly show only their own project and Git branches.
  - Added `needs_project_folder` mode + `app_create_project` for brand-new chats with no folder open yet (auto-suggesting a verified apps folder on disk or asking the user to specify their preferred folder path without guessing).
  - Added calm Plugin/CLI repository handling (`isAntigravityPluginRepo`) suppressing false preview warnings on non-web repos.
- **Zero-Click Auto-Start Preview, `/__pipegravity_status__` & Unified Topbar (`src/proxy/bridge-proxy.mjs`, `src/ui/`):**
  - Auto-starts preview servers on open, splits `buildStandbyHtml` into a minimal `"Starting <projectName>…"` loader vs starter canvas, and polls `/__pipegravity_status__` every `900ms` to reload into the live app automatically.
  - Consolidated the duplicate `Ship` tab into the single `Publish` button and grouped `● Preview · ↺ History · ⚙ Settings` with pixel-centered SVG icons.
- **OpenSpec Continuity, Cold-Zip Smoke Gate & Fast Agentic CI/CD (`openspec/`, `scripts/smoke-pack.mjs`, `.github/workflows/`):**
  - Initialized PipeGravity's own `openspec/` specs and active change checklists.
  - Added zero-dependency `npm run check:smoke` cold-booting `dist/pipegravity.zip` outside the repo with `0` `node_modules`.
  - Streamlined GitHub CI/CD with path-aware Cross-OS jobs, `Gate / Deterministic Verify`, and automatic squash-merge (`automerge.yml`).

## [0.2.2] - 2026-12-16

### Added & Fixed

- **Strict Multi-Project & Multi-Window Isolation (`src/server/server.mjs`, `src/proxy/bridge-proxy.mjs`, `src/ui/app.ts`):** Replaced singleton proxy/preview/step server state with an isolated per-workspace session map (`workspaceSessions` keyed by canonical `realpath`), expanded loopback HMR bridge candidate ports (`45678..45689`), and pinned each Side Pane window in memory (`pinnedWorkspace`) so multiple open Antigravity windows never interfere with each other.
- **Zero-Confusion Branch-Only Project Popover (`src/ui/app.ts`):** Removed cross-project folder/path switching from the top-left `project · branch` menu so each window strictly manages only its own project and Git branches.
- **1-Click `.env` Template Initialization (`src/server/env-doctor.mjs`, `src/ui/`):** Added `Create .env from .env.example` (`0600` file mode, zero secret reads) and `Open .env ↗` in `Settings → Env`, plus plain-English guidance when `.env` is optional for local/staging previews.

## [0.2.1] - 2026-12-16

### Added & Fixed

- **Cold-Boot `PLUGIN_ROOT` Workspace Isolation (`src/server/detector.mjs`, `src/server/server.mjs`):** Prevents `PLUGIN_ROOT` from overwriting `lastWorkspace` when MCP resource queries arrive before `roots/list` or `open_pipegravity({ workspacePath })`.
- **Document-Scoped Standby HTML (`src/proxy/bridge-proxy.mjs`):** Serves `200 text/html` onboarding HTML strictly on top-level/iframe document navigations and returns `503` JSON (`x-pipegravity-standby: 1`) on HMR module/API requests while suppressing false-positive standby `http-5xx` captures.
- **1-Click `↻ Restart` + Cross-Platform Port Reclaim (`src/server/platform.mjs`, `src/ui/`):** Added explicit **`↻`** restart control in the Preview sub-bar and safe loopback listener termination (`>= 1024`) on POSIX & Windows.
- **Faster Cross-OS CI Matrix (`.github/workflows/ci.yml`):** Streamlined PR verification from `6 → 4` jobs (`ubuntu-latest` Node 20/22 + `macos-latest` Node 22 + `windows-latest` Node 22) to halve macOS runner queue wait times.

## [0.2.0] - 2026-12-16

### Added

- **Streamlined Two-Mode UI (`Preview | Ship`) + Clean Subtab Drawers:**
  - Replaced multi-tab/accordion clutter with a single `44px` top command bar, crisp inline SVG icon system (`src/ui/icons.ts`), **Project · Branch** floating popover, **History (`↺`)** checkpoint drawer, and a **`⚙` Settings | Support | About** drawer with clean **`General | Checks | Cloud | Env`** and **`Report / Idea | Submit Fix (PR)`** subtabs.
  - Added a welcoming **Non-Tech Builder Onboarding & Starter Canvas** (`src/proxy/bridge-proxy.mjs`, `src/server/static-server.mjs`) with `50%+` split-width guidance, 1-click starter prompts into chat, zero-404 empty-folder previewing, and automatic live reload when `index.html` is created.
  - Calm preview toolbar that hides the `Issues` pill when `0` errors exist and auto-collapses terminal logs when quality checks pass.
- **OpenSpec (`Fission-AI/OpenSpec`) Connector (`src/server/openspec.mjs`):**
  - Zero-dependency inspection of `openspec/` (and `.openspec/`) domain specs, active change proposals, clickable `proposal.md` / `design.md` / `tasks.md` chips, live task progress bars, `openspec validate` runner, and 1-click chat prompts.
- **Modern Linter & Playwright Browser E2E Connectors (`src/server/cloud-integrations.mjs`):**
  - Auto-detects and wires **Biome**, **ESLint**, **Oxlint**, **TypeScript (`tsc`)**, and **Python Ruff** even when `package.json` scripts aren't manually configured yet.
  - Dedicated **Playwright E2E** step (`e2e_test` + `stage_e2e`) with automatic `PLAYWRIGHT_BASE_URL` injection, HTML report link, and 1-click **Add Playwright Smoke Test** chat helper.
- **Google Cloud Run & Firebase Hosting / App Hosting Connectors:**
  - Auto-detects `gcloud` project & Cloud Run configs, `.firebaserc` + `firebase.json` (auto-wiring Firebase Hosting preview channels & live deploys), Vercel, Cloudflare, Netlify, Fly.io, and Supabase/Prisma/Drizzle backends.
  - Automatically extracts live deployed `.run.app` / `.web.app` / preview URLs from deploy output so **Open Preview ↗** and **Open Live App ↗** light up automatically.
- **Silent Secret-Safe Diagnostics, Quiet Background Auto-Heal & Agnostic Upstream Studio (`src/server/diagnostics.mjs`, `src/server/upstream-contribute.mjs`):**
  - Captures internal, preview, and step errors silently on disk with automatic home-path anonymization, secret redaction, and SHA-256 fingerprint deduplication.
  - Dispatches **Quiet Fix** and opt-in **Auto-Heal** tasks into background Antigravity conversations (`ui/message` `target: "new"`) without interrupting the active chat.
  - Built-in **`Support`** subtabs (`Report / Idea` vs `Submit Fix (PR)`) and **Human-in-the-Loop Collaborative Release Pipeline** (`CODEOWNERS`, reproducible `ui/app.html` CI check, maintainer-gated `agent-builder.yml`, and `scripts/maintainer.mjs`) routing every user question, issue, or agnostic Draft PR cleanly through `https://github.com/rbaccaro/pipegravity`.

## [0.1.0] - 2026-12-16

### Added

- Initial zero-dependency MCP App server (`mcp/server.mjs`), loopback HMR reverse proxy, built-in static HTML server, visual element inspector, runtime error capture, beginner-safe Git init/branches/forks/PRs, secret scanner, zero-knowledge Env Doctor, cross-OS installers, and strict Marketplace validator.
