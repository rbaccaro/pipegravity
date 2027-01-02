# PipeGravity

**PipeGravity** is an open-source (Apache-2.0) **Google Antigravity MCP App plugin** that puts a live visual preview side-by-side your chat, paired with local checks, PR-first GitHub collaboration & ruleset governance, and read-only Hosting release status.

![PipeGravity split-screen chat, live visual preview, and Settings drawer](docs/images/pipegravity-preview.png)

**Version:** `0.9.1` · **License:** [Apache-2.0](./LICENSE) · **Node.js:** `>= 20` · **Runtime Deps:** `0` · **UI Bundle:** `~732 KiB` (`< 2 MiB` budget) · **Tests:** `41` files / `289` tests

---

## Install

### Option 1 — From Antigravity Chat
Open any chat in **Antigravity App** or **Antigravity IDE** and paste:
> `Install the PipeGravity plugin from https://github.com/rbaccaro/pipegravity`

### Option 2 — Installer Scripts
- **macOS / Linux:**
  ```bash
  curl -fsSL https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.sh | bash
  ```
- **Windows PowerShell:**
  ```powershell
  irm https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.ps1 | iex
  ```

### Option 3 — Antigravity CLI / Per-Project
```bash
# Global install via CLI
agy plugin install https://github.com/rbaccaro/pipegravity

# Per-project install (.agents/plugins/pipegravity)
curl -fsSL https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.sh | bash -s -- --local
```

No configuration or API keys are required to start. Open PipeGravity from the chat **Side Pane (`+`)** menu, the **Left Sidebar**, or by asking in chat: **`Open PipeGravity`**.

---

## What PipeGravity Actually Does

| Area | Implemented Support |
| :--- | :--- |
| **Live Preview & Visual Inspector** | Loopback-only (`127.0.0.1`) HMR bridge proxy + static HTML server, Desktop/Tablet/Mobile viewport scaling, point-and-click **Select** element-to-chat picker, multi-project port collision protection, runtime **Issues** panel, and starter canvas for empty folders. |
| **Project Context** | Detects and surfaces `AGENTS.md`, `GEMINI.md`, `.agents/rules/*`, `.agents/skills/*`, and `.agents/hooks.json`. |
| **Quality & E2E Checks** | Auto-detects ESLint, Biome, Oxlint, TypeScript (`tsc`), Ruff, Vitest, Jest, Pytest, and Playwright. Runs checks locally with collapsible per-step logs and plain-English failure diagnoses. |
| **Git & GitHub (`gh`)** | Local branch management (list/switch/create/pull/clean local merged branches only), pre-stage secret scanner (`src/server/secret-scanner.mjs`), per-workspace `githubAccount` (`GH_TOKEN`), fork/upstream sync, Draft/Ready PR creation, open PR scanning, and reviewer-only merge & stale merged-branch cleanup. *(Restore & rollback stay exclusive to GitHub / GitHub Actions. GitLab & Bitbucket: remote URL detection and browser `MR ↗` / `PR ↗` link only — no CLI/API or CI integration.)* |
| **PR-First Release Status** | Role-aware (`Builder` / `Reviewer` / `Release Owner`) driven by one pure state machine (`src/server/release-state-machine.mjs`). Shared `resolveBranchMentalModel()` + `resolveRoleAwareCtaLabel()` power both the top button and popover header (`Open PR`, `Sync Branch`, `Fix Conflicts`, `Waiting CI…`, `Ready to merge`, `Deploy Stage`, `Promote Prod`, `Rolling back…`, `Fix Failure`, `Up to Date`) plus the **`You: <branch>`** chip when off `baseBranch`. **`Local → GitHub (PR)`** handles PRs and CI status; **Deploy to Staging**, **Promote to Prod**, and **Rollback Production** are **read-only status cards** with strict `--commit <HEAD_SHA>` CI-readiness locking, job-level shared `deploy.yml` routing, 2-tier WIF-first verification (GH SHA drift → `Update available`, matching GH SHAs without local `gcloud` → zero-terminal `Up to Date`, partial live digest failure or missing SHAs → fail-closed `Unverified`), `Workflow ↗` / `Live run ↗` links, and **`Fix in Chat`**. Deploys, cancels, and re-runs stay exclusive to GitHub Actions. |
| **Workflow Consistency Audit** | Pure, project-agnostic `auditWorkflowConsistency()` (`src/server/ci-strategy.mjs`) inspects hosting workflows for missing `concurrency:` guards, unsafe `cancel-in-progress: true`, missing `timeout-minutes:`, and Staging ↔ Production `vars.*` vs literal `env:` asymmetry (ignoring secrets). Passes cleanly for empty, CI-only, and single-environment repos with a calm **`Fix in chat`** PR prompt when drift is found. |
| **Repo Governance & Workflows** | Read-only live hygiene inspection (`app_inspect_gh_security_hygiene`) and Admin-only partial updates (`app_setup_repo_governance` with `applyOnlyProvided: true`) gated on GitHub login **and** `ADMIN`/`MAINTAIN` permission. Reflects live GitHub state strictly (never pre-checks missing items), shows `Recommended`/`Warning` badges with 1-line reasons, displays real active ruleset name(s), preserves existing required checks via `mergeRulesetRequiredChecks()` (or replaces intentionally via `replaceRequiredChecks`), tracks `production` environment protection (`Protected`/`Missing`) and `required_approving_review_count`, and notes unavailable GHAS secret scanning as `N/A`. Classifies workflows by role/contents: pure CI (`pr-validation.yml`) under **`Git`**, and hosting/deploy/promote/rollback workflows under **`Hosting`**. |
| **Hosting Integration** | Provider-agnostic read-only detection (Google Cloud / Firebase, AWS, Azure, Vercel, Netlify, Cloudflare, or Custom) with keyless OIDC/WIF-first auth status, non-interactive CLI status checks, live Cloud Run `status.url` auto-persistence into read-only `stageDefaultUrl` / `prodDefaultUrl` (`isProviderDefaultUrl()`), and workspace-isolated config/Disconnect (scoped via child-process `CLOUDSDK_*` / `GH_TOKEN` env vars — never mutates global CLI config). Zero-false-positive scanner (`app_inspect_gh_hosting_readiness`) treats `secrets.GITHUB_TOKEN` and guarded optional secrets as non-blocking, `${{ vars.X || 'default' }}` and plain YAML `env:` literals for environment DB labels as satisfied, and displays no cloud secrets required when OIDC/WIF is active. |
| **Always-On Redacted Issue Reporting** | New unique Live Preview runtime errors and failed checks automatically draft a concise, **redacted** GitHub issue prompt (deduplicated per session via `sessionStorage`) and ask the user for confirmation before running `gh issue create`. Always includes a pre-filled public `issues/new` URL (`buildPublicIssueUrl()`) so users outside the team can submit reports with zero write access. |

---

## Interface Overview

- **Top Bar:** `Project ⚙ Settings` (plus runtime **Issues** badge when errors exist), viewport switcher, route bar + reload, **`Select`** picker, open-in-browser, and role-aware next-step **`Publish`** button (e.g., `Open PR`, `Sync Branch`, `Fix Conflicts`, `Deploy Stage`, `Promote Prod`, `Up to Date`).
- **`Publish` Popover:**
  - Header matches the top button label & status dot via `computePublishCtaState()` alongside the detected role badge (`Builder`, `Reviewer`, or `Release Owner`).
  - Single-row pipeline strip (`You: <branch> → main <sha> → stage↗ <sha> → prod↗ <sha>`) with clickable public URLs and a 1-line plain-English status tagline underneath.
  - **`Local → GitHub (PR)`** — open/update PRs, delta-aware status (`Unpushed changes — open PR` vs `No open PR · matches <baseBranch>`), open PR links, **`Fix in Chat`** on failures, and reviewer-only **`Merge & Clean Branch`** / **`Clean Up Merged Branches`**.
  - **Read-only release cards** — **Deploy to Staging**, **Promote to Prod**, and **Rollback Production** with strict exact-SHA CI-readiness locking, `Workflow ↗` / `Live run ↗` links, and amber `Checking…` feedback during refresh.
- **`⚙ Settings` Drawer** *(tabs auto-justify evenly 50/50 when `Hosting` is hidden, 3 equal columns when visible)*:
  - **`Preview`** — app identity, preview mode indicator, server command/port, optional `fastCheck`, key-only `.env` doctor (names only, never values), and collapsed **`Advanced Settings`** (`Server Config`).
  - **`Git`** — `Account`, `Repository`, `Branch` (local branches only; `Clean` deletes only local merged branches), and fail-closed Admin-only **`Advanced Settings`** containing:
    - **`GitHub Protection`** — 4 flat, flush-left, non-collapsible subsections (`Branch Ruleset` with real GitHub ruleset name(s), `Required Status Checks (N/M)`, `Repository Defaults`, and `Deployment Environments & Access`), strict live-state checkboxes with `Recommended`/`Warning` badges and 1-line reasons, `Protected`/`Missing` production environment status, `required_approving_review_count` note, muted `N/A` GHAS footnote, and `CODEOWNERS` / Collaborators links.
    - **`Pull Request`** — PR template auto-fill, Conventional Commit PR title enforcement, and conditional plain-English pre-push hook override (shown only when saved).
    - **`CI`** — consolidated `.github/workflows/pr-validation.yml` workflow generator.
    - **`Actions & Environments`** — GitHub links (`Deployments`, `Environments`, `Variables`, `Secrets`), non-secret `vars.*` entries, names-only `secrets.*`, and OIDC/WIF readiness status.
  - **`Hosting`** — fail-closed Admin-only flat, non-collapsible cards: **`Hosting Overview`** (provider, auth mode/status, account/principal, project/account ID, region, single `Staging`/`Production` rows with external-link icons next to labels and distinct environment-labeled `db:` badges, always-visible label-left/input-right custom URL rows with read-only `Default:` provider URLs, `Cloud Console ↗` link, and a single bottom icon-only action row: Export, Reconnect plug icon, Disconnect, and disabled-until-dirty **Save**), **`Linked Resources`** (hidden when empty), dedicated **`Keyless Auth (OIDC / WIF)`** card (explaining short-lived token auth + `attribute.repository` / `assertion.repository` IAM-binding note + `Manage WIF` / `Setup WIF`), and **`Hosting Workflows`** (deployment workflows only + read-only **`Workflow Consistency Audit`** notes & `Fix in chat`).
  - **`Help`** — read-only version comparison with update instructions first, SHA-256-verified GitHub Release updater, and sanitized issue reporting.

---

## Security Model

- **Zero Runtime Dependencies:** `mcp/server.mjs`, `src/server/`, and `src/proxy/` use only built-in `node:*` modules (`node >= 20`). No `node_modules` shipped inside the plugin.
- **Loopback-Only Preview:** Bindings stay strictly on `127.0.0.1` with `realpathSync` workspace containment.
- **Zero-Secret Exposure:**
  - `src/server/env-doctor.mjs` compares variable **names** only between `.env.example` and `.env*`.
  - `src/server/secret-scanner.mjs` blocks `.env*` (except `.env.example`/`.env.sample`/`.env.template`/`.env.defaults`), private keys, `service-account*.json`, `*.tfstate`, and known live token prefixes before `git add`.
- **Production Safety:** Production actions (`deploy_prod`, `rollback_prod`) enforce `confirmProd: true` in the MCP server layer; the Publish UI keeps Deploy, Promote, and Rollback strictly read-only.
- **Two-Level Role Enforcement:** GitHub `viewerPermission` is checked **first and wins** over `.github/CODEOWNERS` (`isUserInCodeowners` uses last-matching-rule-wins semantics). Regular Builders see only Preview and PR controls (no admin, settings mutation, or release cards). Merge & branch cleanup require GitHub `ADMIN`/`MAINTAIN`/`WRITE`; repo governance & CI strategy updates require `ADMIN`/`MAINTAIN` (+ `CODEOWNERS` ownership if configured). When access is restricted, **Repository** displays a **Permission Status** banner explaining how to fix it on GitHub or in `.github/CODEOWNERS`.

---

## Repository Layout

```text
.github/workflows/
  pr-validation.yml   # Pull Request Checks (Gate / Deterministic Verify)
  release.yml         # Release (Checksummed GitHub Release packaging)
mcp/server.mjs        # Bundled MCP stdio entry point
src/
  server/             # Zero-dep Node modules (detector, git-ops, release-state-machine, ci-strategy, gcloud-deploy, etc.)
  proxy/              # 127.0.0.1 HMR bridge proxy
  ui/                 # TypeScript MCP App UI bundled to ui/app.html
tests/                # 41 Vitest suites + Playwright E2E config
ui/app.html           # Pre-built single-file MCP App UI
```

---

## Development & Verification

```bash
git clone https://github.com/rbaccaro/pipegravity.git
cd pipegravity
npm install
npm run verify
```

`npm run verify` runs: `lint`, `typecheck`, `build`, `validate:plugin`, `check:license`, `vitest run`, `package`, and `check:smoke`.

Maintainer scripts defined in `package.json`: `npm run maint:doctor`, `npm run maint:pr`, `npm run maint:triage`, `npm run maint:test-pr`, `npm run maint:release`.

---

## License

Licensed under the **Apache License, Version 2.0** (`SPDX-License-Identifier: Apache-2.0`). See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
