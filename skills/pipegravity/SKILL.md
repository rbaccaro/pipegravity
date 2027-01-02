---
name: pipegravity
description: >-
  Open, configure, and drive PipeGravity — streamlined HMR live preview,
  visual element selector, native Antigravity project context (AGENTS.md & .agents/), Lint & Playwright browser testing,
  beginner-safe GitHub branches/forks/PRs, checkpoints, zero-knowledge Env
  Doctor, and Google Cloud / Firebase / Web publishing. Activate whenever the
  user asks to open or configure PipeGravity, preview their app, inspect UI
  elements, inspect project instructions, run Playwright/Lint checks, manage GitHub
  branches/forks/PRs, or publish to Google Cloud / Firebase.
---

# PipeGravity Workflow & Ecosystem Guide

PipeGravity (`pipegravity_pipegravity`) embeds a streamlined visual **`Preview`** and **`Publish`** workspace inside Antigravity's Side Pane (`aux_pane`) and Left Sidebar (`global`), with **`History (↺)`** and **`Settings (⚙)`** grouped right next to **`Preview`**.

## 1. Opening & Configuring PipeGravity via Chat

1. **Always pass `workspacePath` (1 Window = 1 Isolated Project + New Folderless Chat Flow):**
   - When the current conversation has an active workspace folder, always pass its absolute path in `workspacePath` to `open_pipegravity` and `configure_pipegravity`. PipeGravity pins each window strictly to its own project (never listing other open projects), auto-starts the preview server, and self-heals renamed folders on disk.
   - **If the conversation is brand-new and has NO project folder yet** (or only `$HOME`): do **not** guess a random path—check if a dedicated apps folder (like `~/Documents/Apps`) is safe and ask the user to confirm or point to the folder path they want before creating/opening it (or let them create it in 1 click inside PipeGravity's *Start a Brand-New Project* screen).
   ```json
   {
     "workspacePath": "/absolute/path/to/active/workspace",
     "initialTab": "preview"
   }
   ```
   Supported `initialTab` values: `"preview"`, `"publish"`, `"history"`, `"settings"`, `"general"`, `"github"`, `"hosting"`, `"quality"`, `"support"`, or `"about"`.
   - **Friendly Side-by-Side Onboarding Tip:** When opening PipeGravity for a non-technical user or a brand-new project, encourage them to drag the Side Pane divider to **50%+ width** (or click **Maximize `⤢`** on the Side Pane header to use full-screen preview with the floating chat bar).
2. **Chat-Driven Configuration (`configure_pipegravity`) + Manual Editability:**
   - Call `configure_pipegravity` whenever the user asks in chat to change preview commands/ports, default base branches, Lint/Playwright/Deploy commands (`gates.fastCheck`, `gates.fullVerify`, `gates.e2eTest`, `gates.deployStage`, `gates.stageE2e`, `gates.deployProd`, `gates.rollbackProd`), or Stage/Prod URLs—or to export `.pipegravity.json`.
   - Remind the user briefly that every setting also stays **100% manually editable** in PipeGravity's **Settings (`⚙`)** drawer or `<workspace>/.pipegravity.json`.
3. **Zero-Dependency Local UI Preview Policy (Mandatory):**
   - **Prefer lightweight frontend-only preview scripts first:** Always prioritize `dev:preview` (or pure `vite` / `next dev` / built-in static server) before full-stack backend scripts (`tsx server.ts`, `nodemon`, `docker compose`).
   - **NEVER provision local databases or Docker containers just to run PipeGravity Live Preview:** If a project's default `dev` script starts a full-stack server that fails because a local database isn't running, **do NOT spin up Docker, local Postgres, Redis, or background database daemons.** Instead:
     1. Proxy `/api` to the workspace's configured remote Stage/Prod URL (e.g. `API_ORIGIN=<stageUrl|prodUrl> vite`), **OR**
     2. Add a `dev:preview` script with a lightweight dev-only Vite middleware stub for bootstrap/read endpoints so the UI renders with `0` HTTP 5xx errors and zero local infrastructure.
   - Keep backend/DB dependencies strictly for production or explicit full-stack testing—never as a prerequisite for opening PipeGravity's Live Preview.

## 2. Acting on Visual Select Pills, Errors, Project Context, Playwright & Cloud Prompts

- **Visual Element Context Pills (`Selected UI Element in PipeGravity Live Preview`):**
  When the user clicks an element with **Select** in PipeGravity, their next prompt includes its route, CSS selector, HTML tag, classes, text snippet, and `data-*` attributes. Edit only the targeted component cleanly and let HMR update the live preview.
- **Native Antigravity Context Policy (`AGENTS.md` & `.agents/`):**
  - Treat `AGENTS.md` (plus `.agents/rules/` and `.agents/skills/` when present) as the living project-context backbone for every app built with PipeGravity.
  - Before implementing any non-trivial feature or architectural change, read `AGENTS.md` (creating or updating it with Purpose, Tech Stack, Live Preview rules, and Conventions if missing or stale), and use Antigravity's native `/plan` workflow for multi-step features.
- **Lint & Playwright Smoke Tests:**
  When asked to set up or fix **Playwright**, configure `@playwright/test` + `playwright.config.ts` honoring `process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:<devPort>'` so the same suite works both locally (`e2e_test`) and against deployed Preview URLs (`stage_e2e`).
- **Google Cloud Run & Firebase Hosting Setup (Strict Multi-Account & Per-Workspace Isolation):**
  - **NEVER assume or reuse a Google account, GCP project, or region from another workspace, global `gcloud config`, or prior chat context.**
  - **NEVER run `gcloud config set account` or `gcloud config set project` globally**—doing so mutates shared machine state and bleeds across other open projects. Always pass explicit `--account=<email>`, `--project=<project-id>`, `--region=<region>` flags (or per-command `CLOUDSDK_CORE_ACCOUNT` / `CLOUDSDK_CORE_PROJECT` / `CLOUDSDK_RUN_REGION` env vars).
  - When the user clicks **Set Up Cloud Run** or **Set Up Firebase**:
    1. If `gcpAccount`, `gcpProjectId`, and `gcpRegion` are already passed in the prompt for this workspace, use them exclusively.
    2. If not selected yet, **first ask the user** which Google account to use (offering to sign in a new account side-by-side via `gcloud auth login --no-activate --update-adc`, and for Firebase multi-account setups `firebase login:add`), which GCP/Firebase project ID, and which region to use for this workspace.
    3. Leverage Antigravity's official Google Cloud / Firebase skills (when installed) to provision preview & production deploy scripts (always passing explicit `--project` and `--account` flags on `firebase` / `gcloud` commands), then persist `cloud: { gcpAccount, gcpProjectId, gcpRegion, stageService, prodService, linkedJobs, linkedDatabases, linkedHostingSites }`, deploy commands, and live URLs into this workspace via `configure_pipegravity`.
    4. **Shared Cloud Project Isolation (Mandatory):** Many organizations host multiple apps in one GCP/Firebase project. **NEVER touch, modify, rotate, delete, or overwrite unlinked sibling Cloud Run services, Cloud Run Jobs, Firebase Hosting sites, Cloud SQL databases, or Firestore databases** that do not belong to the active workspace's linked resources.
    5. For multi-account GitHub workflows, never run `gh auth switch` globally; pin a per-workspace `githubAccount` via `configure_pipegravity` (or `Settings → GitHub`) so PipeGravity injects `GH_TOKEN` per child process only.
- **Zero-Secret Env Doctor Policy:**
  Env Doctor inspects variable **names** only. Never ask the user to paste secret values into chat; instruct them to populate `.env` / `.env.local` directly on disk.

## 3. Preview-First Release Pipeline (Mandatory)

- **Always Preview Before PR, Stage, or Production:** Never commit, push, open a GitHub PR, deploy to Stage, or promote to Production until:
  1. **Live Preview** is running with `0` runtime errors (for web apps) and the user has visually inspected and approved the change, OR for docs/copy/config/plugin changes, the exact diff/text or local build has been previewed and explicitly approved by the user.
  2. Configured **Checks** (`fast_check` / `full_verify` / `e2e_test`) pass.
  3. **Production** actions (`deploy_prod`, `rollback_prod`) always require explicit 2-step confirmation (`confirmProd: true`).

## 4. Beginner Onboarding, Branches, Forks & Pull Requests

Whenever helping a user install PipeGravity for a team project, initialize Git, sign into GitHub (`gh`), clone/fork an existing repository, manage branches, sync with upstream, or open a Pull Request, read [references/git-collaboration-guide.md](references/git-collaboration-guide.md).

## 5. Issue Reporting, Local Customization & Agnostic Upstream PRs

Whenever triggered by PipeGravity's redacted GitHub issue drafting, **Evolve My Version**, or **Propose Agnostic Source PR** (`rbaccaro/pipegravity`), read [references/self-heal-and-upstream.md](references/self-heal-and-upstream.md) and strictly keep all PipeGravity source improvements **100% project-agnostic, additive, and non-restrictive**.

## 6. SOT & Reuse Rules (When Editing PipeGravity)

Before adding any new helper, store, or boolean in PipeGravity, grep `src/` to verify no existing owner exists, and delete or delegate superseded helpers in the same PR:

- **Release pipeline state** (`status`, `badge`, `enabled`, `primaryCta`, `secondaryCta`, `reason`, `nextAction`): `src/server/release-state-machine.mjs` (`computeReleasePipelineState`) — UI must never re-derive button locks in separate `workflow` vs `local` branches.
- **Deploy workflow target parsing** (`workflows.*` and `gates.deploy*`): `resolveDeployWorkflowTarget` in `src/server/connection-model.mjs`.
- **Project persistence** (`overrides`, `stepHistory`, `autoHeal`, `lastStageImage`, `lastVerifiedStamp`): `src/server/project-store.mjs` — always add a save→load round-trip test for any new persisted field.
- **UI CI/release cache:** `setCiStatusCache(ws, data)` in `src/ui/app.ts` is the sole writer (never assign `ciStatusCache = ...` directly elsewhere).
