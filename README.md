# PipeGravity

**PipeGravity** is an open-source (Apache-2.0) **Google Antigravity MCP App plugin** that puts a live visual preview side-by-side your chat, paired with local checks, PR-first GitHub collaboration & ruleset governance, and read-only Hosting release status.

![PipeGravity split-screen chat, live visual preview, and Settings drawer](docs/images/pipegravity-preview.png)

**Version:** `0.9.0` · **License:** [Apache-2.0](./LICENSE) · **Node.js:** `>= 20` · **Runtime Deps:** `0` · **UI Bundle:** `~695 KiB` (`< 2 MiB` budget) · **Tests:** `36` files / `250` tests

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
| **Git & GitHub (`gh`)** | Checkpoints (`↺ History`), branch management, pre-stage secret scanner (`src/server/secret-scanner.mjs`), per-workspace `githubAccount` (`GH_TOKEN`), fork/upstream sync, Draft/Ready PR creation, open PR scanning, and reviewer-only merge & merged-branch cleanup. *(GitLab & Bitbucket: remote URL detection and browser `MR ↗` / `PR ↗` link only — no CLI/API or CI integration.)* |
| **PR-First Release Status** | Role-aware (`Builder` / `Reviewer` / `Release Owner`) driven by one pure state machine (`src/server/release-state-machine.mjs`). **`Send to GitHub (PR)`** handles PRs and CI status; **Deploy to Staging**, **Promote to Prod**, and **Rollback Production** are **read-only status cards** with strict `--commit <HEAD_SHA>` CI-readiness locking, job-level shared `deploy.yml` routing, live Cloud Run `@sha256` digest checks, `View run ↗` / `Live CI ↗`, and **`Fix in Chat`**. Deploys, cancels, and re-runs stay exclusive to GitHub Actions. |
| **Repo Governance & Workflows** | 1-click **`Setup Default Ruleset & Workflows`** (`app_setup_repo_governance`) gated on GitHub login **and** `ADMIN`/`MAINTAIN` permission: squash-only merges, auto-merge off, `delete_branch_on_merge: true`, read-only Actions token, secret scanning & push protection (best-effort), `protect-main` ruleset (`strict_required_status_checks_policy: true`, `require_code_owner_review: true`, `dismiss_stale_reviews_on_push: true`), `.github/CODEOWNERS` if missing, and ordered workflows (`1 · Pull Request & Main Checks`, `2 · Deploy to Staging`, `3 · Promote to Production`, `4 · Rollback Production`). |
| **Hosting Integration** | Optional per-workspace Google Cloud / Firebase linking (scoped via child-process `CLOUDSDK_*` env vars — never mutates global `gcloud` config). Generated deploy workflows use pinned 40-char action SHAs, `actions/checkout` before WIF auth, `--no-traffic` health checks, and automatic rollback on failure. |

---

## Interface Overview

- **Top Bar:** `Project | ↺ History | ⚙ Settings` (plus runtime **Issues** badge when errors exist), viewport switcher, route bar + reload, **`Select`** picker, open-in-browser, and **`Publish`** popover.
- **`Publish` Popover:**
  - Displays detected role (`Builder`, `Reviewer`, or `Release Owner`).
  - **`Send to GitHub (PR)`** — open/update PRs, refresh CI, open PR links, **`Fix in Chat`** on failures, and reviewer-only **`Merge & Clean Branch`** / **`Clean Up Merged Branches`**.
  - **Read-only release cards** — **Deploy to Staging**, **Promote to Prod**, and **Rollback Production** with strict exact-SHA CI-readiness locking and per-environment run footers.
- **`⚙ Settings` Drawer:**
  - **`Preview`** — app identity, server command/port, optional `fastCheck`, and key-only `.env` doctor (names only, never values).
  - **`Git`** — `Account`, `Repository` (including **GitHub Protection** + **Permission Status** banner with exact restriction-removal steps), `Branch`, and separate **`Pull Request`** and **`CI`** cards (shown only to repo admins).
  - **`Hosting`** — hosting account, project, region, and linked services (Google Cloud / Firebase), visible to Hosting Owners and Repo Owners (`canAccessHosting || canAdminRepo`).
  - **`Help`** — version info, SHA-256-verified GitHub Release updater, and sanitized issue reporting.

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
tests/                # 35 Vitest suites + Playwright config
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
