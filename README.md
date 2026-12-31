# PipeGravity — Visual Builder Side-by-Side Your Chat for Google Antigravity

**PipeGravity** puts a live visual builder right side-by-side your chat in **Google Antigravity**, with zero-jargon, friendly onboarding so anyone can go from idea to live preview in seconds—no technical setup or terminal required. Never build blind: preview, tweak, and verify every screen and interaction before you publish.

<!-- Visual-First Demo Slot: replace or pair with a short looping GIF in docs/images/ anytime -->
![PipeGravity split-screen chat, live visual preview, and Settings drawer](docs/images/pipegravity-preview.png)

## Up and Running in 10 Seconds (Works in Antigravity App & IDE)

- **Option 1 — No Terminal Needed (Paste into Antigravity Chat):**
  Open any chat in **Antigravity App** or **Antigravity IDE** and paste:
  > `Install the PipeGravity plugin from https://github.com/rbaccaro/pipegravity`
- **Option 2 — One-Line Installer (macOS / Linux / Windows):**
  - **macOS / Linux:** `curl -fsSL https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.sh | bash`
  - **Windows PowerShell:** `irm https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.ps1 | iex`
- **Simple 3-Step First Run (Both App & IDE):**
  1. Open **PipeGravity** via **`/pipegravity`** or *"Open PipeGravity"* in chat, the chat **Side Pane (`+`)** menu, or the **Left Sidebar**.
  2. Click **✨ Sync from Chat**, pick a recent app, or describe your idea in plain English.
  3. Watch your live preview appear side-by-side—click any element to tweak it, then publish when it looks right.
  *(Pro tip: drag the Side Pane divider to **50%+ width** or click **Maximize `⤢`** for full-screen preview with floating chat.)*

<details>
<summary>Developer CLI, Team Install &amp; Managing</summary>

```bash
# Antigravity CLI (global)
agy plugin install https://github.com/rbaccaro/pipegravity

# Team / per-project install (.agents/plugins/pipegravity)
curl -fsSL https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.sh | bash -s -- --local
# Windows PowerShell: .\scripts\install.ps1 -Local
```

- **1-Click Updates:** Open **Settings (`⚙`) → Help** to install SHA-256-verified GitHub Release updates without losing workspace settings.
- **Manage / Toggle:** View or toggle PipeGravity anytime under **Customizations → Installed** in Antigravity App or IDE.

</details>

---

## Stop Building Blind: Preview Before You Publish

- **Visual Builder Side-by-Side Your Chat:** Watch your app take shape right next to your conversation—no switching tabs, no jumping to a separate browser, no guesswork.
- **Preview Before You Publish:** Visually inspect layouts, styling, and interactive flows in real time before pushing anything live.
- **Made for Everyone (Zero Technical Setup):** Guided, friendly onboarding with no terminal commands, config files, or environment headaches to get started.
- **Friendly & Ready to Ship:** When the preview looks right, your real project is already sitting in your workspace—no messy exports or lock-in.

> **100% free forever — no account, no subscription, no fees from us:** PipeGravity is community open-source software (Apache-2.0) that runs locally on your machine using your existing Antigravity plan, GitHub, and cloud accounts — saving an estimated **~$300–$1,000/year** compared to paying for a separate hosted visual-builder subscription, while burning zero AI quota on previewing, checks, PRs, or deploys.

---

## Technical Documentation

**License:** [Apache-2.0](./LICENSE) · **Node.js:** `>= 20` · **Format:** [Antigravity MCP App](https://github.com/modelcontextprotocol/ext-apps) · **Runtime Deps:** [`0`](#architecture--security) · **Activation:** Zero Settings required

### Workflows & Auto-Detected Integrations

| Workflow | Connected Tools (Auto-Detected) | Experience for Builders |
| :--- | :--- | :--- |
| **1. Onboarding & Starter Canvas** | **Built-in Starter Canvas** + Static HTML + 18+ Stacks (Vite, Next.js, Astro, SvelteKit, Nuxt, Remix, Angular, Expo, Rails, Deno, Python, Go, Rust, Hugo, PHP, Monorepos) | Progressive pills-first Welcome screen (**✨ Sync from Chat**, **Recent Apps**, **Open Local · Clone GitHub · Start New**), mandatory destination picker with recent-folder suggestions, and 1-click starter ideas (*Landing Page*, *Interactive App*, *Portfolio*). |
| **2. Visual Preview & `Select`** | Loopback HMR Proxy (`127.0.0.1`) + DOM Inspector | Responsive Desktop / Tablet / Mobile scaling, point-and-click **Select** element-to-chat picker, multi-project port collision protection, and hidden-until-needed runtime **Issues** fixer. |
| **3. Project Context** | **Antigravity Native (`AGENTS.md` & `.agents/`)** | Scaffolds `AGENTS.md` on new apps, surfaces `AGENTS.md`, `GEMINI.md`, `.agents/rules/*`, `.agents/skills/*`, and `.agents/hooks.json` as 1-click editor chips, and links directly to `/plan` feature planning. |
| **4. Quality & Browser E2E** | **ESLint**, **Biome**, **Oxlint**, **TypeScript (`tsc`)**, **Ruff**, **Vitest/Jest/Pytest**, **Playwright** | 1-click **Run Checks** & **Playwright E2E** (`PLAYWRIGHT_BASE_URL` wired automatically); transparent per-step log accordions auto-collapse when green and auto-expand with actionable plain-English diagnoses on failure. |
| **5. Multi-Host Git & Collaboration** | **Git** + **GitHub CLI (`gh`)** + **GitLab / Bitbucket** + **Pre-Stage Secret Scanner** | 1-click **Start Version History**, **↺ History** exact-tree checkpoints, safe **Branches**, per-workspace `githubAccount` (`GH_TOKEN`), **Fork / Sync Upstream**, and **Draft / Ready Pull Requests**. |
| **6. Publish & Deploy Pipeline** | **GitHub Actions** (exact-SHA gates + keyless WIF) + **Google Cloud Run** | Role-aware flow (**Builder / Reviewer / Release Owner**) with unnumbered cards (**Send to GitHub (PR)**, **Deploy to Staging**, **Promote to Prod**, **Rollback Production**) driven by one pure Single Source of Truth (`release-state-machine.mjs`). Supports GitHub/PR-only teams, job-level shared `deploy.yml` routing (`classifyDeployWorkflowRun`), live Cloud Run `@sha256` digest checks, active-run recovery, fail-closed Rollback, and inline 2-step Production confirmation. |

---

## Streamlined Interface (`Preview` + `Publish` + 3-Scope Settings)

- **Top Command Bar (1-Window Isolation & Self-Healing):** Each window stays strictly locked to its own project on a dedicated loopback HMR proxy port (with automatic renamed-folder self-healing):
  - **Left:** Unified **`Project | ↺ History | ⚙ Settings`** cluster (+ hidden-until-needed **Issues** counter).
  - **Center:** Viewport cycle (`Desktop / Tablet / Mobile`), Route bar + Reload, **`Select`** visual element picker, and Open in Browser.
  - **Right:** **`Publish`** popover showing your detected role badge (`Release Owner`, `Reviewer`, or `Builder`), **`↻ Sync`**, unnumbered scope cards (**Send to GitHub (PR)** with all open PRs & stale-branch cleanup, optional **Deploy to Staging**, **Promote to Prod**, and fail-closed **Rollback Production**), streamlined **`Cloud Hosting (Optional)`** setup, and plain-English failure diagnoses (`Waiting for CI`, `Database Setup Required`, `WIF Credential File Deleted`, ANSI-stripped log highlights).
- **`⚙ Settings` Drawer (3 Clean Scope Tabs — Manually Editable or Chat-Configurable via `configure_pipegravity`):**
  - **`Preview`** — App identity, Live Preview controls, `Advanced Server Config` (`command`, `port`, optional `fastCheck`), and zero-secret **API Keys (`.env`)**.
  - **`GitHub`** — 4 uniform cards (`Account`, `Repository`, `Branch`, `CI & PR`) with browser device-code sign-in (`workflow` scope, one-time code), per-workspace account isolation (`GH_TOKEN`), auto-cleanup of merged branches on `Pull / Rebase`, 2-step in-app `Discard` for leftover unmerged branches, click-and-save PR options, 1-click `pre-push` hook override, and **`CI Strategy`** (`Keep existing`, `Basic`, `Standard`, `Strict`) writing only `.github/workflows/pipegravity-ci.yml` with pinned 40-char action SHAs and a final `gate` job.
  - **`Google Cloud`** — Connect / Disconnect / Remove (this computer), search-first Cloud Run service linking, keyless WIF setup (`pg-deploy-*` SA scoped to numeric project number, numeric repo ID, and base branch only — zero JSON keys), and `.github/workflows/pipegravity-deploy.yml` with gate re-checks, health check before traffic shift, and automatic rollback.

---

## Human-in-the-Loop Collaborative Agentic Workflow

PipeGravity uses a safe, 5-stage **Agentic + Human-Verified** open-source workflow on GitHub:

1. **Intake (`triage`):** Users submit questions in [Discussions](https://github.com/rbaccaro/pipegravity/discussions) or sanitized bug/feature reports as [GitHub Issues](https://github.com/rbaccaro/pipegravity/issues) directly from **`⚙ Settings → Help`**.
2. **Human Triage Gate (`agent-ready`):** The maintainer (`@rbaccaro`) reviews new issues for alignment with PipeGravity's **Agnostic & Additive** design rules before applying `agent-ready` (blocking prompt injection from unreviewed public issues).
3. **Agentic Draft PR:** Approved `agent-ready` issues (or contributor fixes) are implemented on isolated branches, verified via `npm run verify`, and opened as **Draft Pull Requests**.
4. **Deterministic CI + Reproducible Bundle + Observability Gate:** Every PR runs on Ubuntu (Node 22), verifying `0` runtime npm dependencies, `Apache-2.0` SPDX headers, strict Marketplace manifest rules, mandatory error-tracking/redaction coverage (`Observability Guard`), and byte-identical `ui/app.html` build reproducibility.
5. **Human Test & Release:** `@rbaccaro` test-drives the PR locally (`npm run maint:test-pr -- <PR#>`), approves/merges (`CODEOWNERS`), and cuts the signed/checksummed GitHub Release (`npm run maint:release -- <X.Y.Z>`).

---

## Architecture & Security

```mermaid
flowchart LR
  subgraph Host["Google Antigravity"]
    Agent["Agent Chat"]
    Pane["Side Pane / Sidebar UI\nPreview · History · Settings + Publish"]
  end

  subgraph Plugin["PipeGravity (Zero Runtime node_modules)"]
    MCP["MCP Stdio Server\nmcp/server.mjs"]
    Proxy["127.0.0.1 HMR Proxy\n+ Friendly Starter Canvas"]
    Connectors["AGENTS.md · Lint · Playwright\nGitHub · Cloud Run · Firebase"]
    Guard["Secret Scanner, Redactor\n& Key-Only Env Doctor"]
  end

  Agent <-->|"open_pipegravity / configure_pipegravity"| MCP
  Pane <-->|"callServerTool / updateModelContext / sendMessage"| MCP
  Pane <-->|"iframe + __pipegravity_bridge__"| Proxy
  MCP --> Connectors
  MCP --> Guard
```

- **Zero Runtime Dependencies:** Runs purely on Node.js (`>= 20`) built-in `node:*` modules; single-file byte-reproducible UI bundle (`< 2 MiB` budget, `~717 KiB`).
- **Loopback-Only (`127.0.0.1`) & Symlink-Safe:** Preview proxy and static HTML server never bind to `0.0.0.0` and enforce `realpathSync` workspace containment.
- **Zero-Secret Exposure:** Env Doctor checks variable **names** only; Pre-Stage Secret Scanner & Diagnostic Redactor block/scrub `.env*`, private keys, `service-account*.json`, live tokens (`sk-ant-`, `sk-proj-`, `sk-live-`, `sk-svcacct-`, `AIzaSy`, `ghp_`/`gho_`, `github_pat_`, `glpat-`, `AKIA`/`ASIA`, `rk_live_`/`whsec_`, `xox*-`, `hf_`, `ya29.`, `CLOUDSDK_AUTH_*`, `FIREBASE_TOKEN`, `GH_TOKEN`, `Bearer`/`Basic` headers), DB credential URLs, query-string tokens, and emails before `git add` or GitHub Issue reporting.

---

## Building & Validating From Source

```bash
git clone https://github.com/rbaccaro/pipegravity.git
cd pipegravity
npm install
npm run verify
# Optional Antigravity CLI validation:
agy plugin validate .
agy plugin validate --strict dist/pipegravity
```

---

## License — Apache License 2.0 (`Apache-2.0`)

PipeGravity is free and open-source software licensed under the **Apache License, Version 2.0** (`SPDX-License-Identifier: Apache-2.0`). See [LICENSE](./LICENSE) and [NOTICE](./NOTICE) for full terms and attribution details.

- **Permissive & enterprise-ready:** Free to use, modify, mirror, and distribute for personal, academic, enterprise, and marketplace use, with explicit patent protection under Apache-2.0.
- **Your apps keep their own license:** Using PipeGravity to preview, test, checkpoint, or deploy your own applications never imposes license obligations on your code.
