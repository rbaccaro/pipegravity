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
  1. Open **PipeGravity** from the chat **Side Pane (`+`)** menu, the **Left Sidebar**, or by typing **"Open PipeGravity"** in chat. *(You can also view or toggle it anytime under **Customizations → Installed**.)*
  2. Click **✨ Sync from Chat**, pick a recent app, or describe your idea in plain English.
  3. Watch your live preview appear side-by-side—click any element to tweak it, then publish when it looks right.

<details>
<summary>Developer CLI Install (`agy`)</summary>

```bash
agy plugin install https://github.com/rbaccaro/pipegravity
```

</details>

---

## Stop Building Blind: Preview Before You Publish

- **Visual Builder Side-by-Side Your Chat:** Watch your app take shape right next to your conversation—no switching tabs, no jumping to a separate browser, no guesswork.
- **Preview Before You Publish:** Visually inspect layouts, styling, and interactive flows in real time before pushing anything live.
- **Made for Everyone (Zero Technical Setup):** Guided, friendly onboarding with no terminal commands, config files, or environment headaches to get started.
- **Friendly & Ready to Ship:** When the preview looks right, your real project is already sitting in your workspace—no messy exports or lock-in.

> **100% free forever — no account, no subscription, no fees from us:** PipeGravity is community open-source software (AGPLv3) that runs locally on your machine using your existing Antigravity plan, GitHub, and cloud accounts — saving an estimated **~$300–$1,000/year** compared to paying for a separate hosted visual-builder subscription, while burning zero AI quota on previewing, checks, PRs, or deploys.

---

## Technical Documentation

**License:** [GNU AGPLv3](./LICENSE) · **Node.js:** `>= 20` · **Format:** [Antigravity MCP App](https://github.com/modelcontextprotocol/ext-apps) · **Runtime Deps:** [`0`](#architecture--security)

**PipeGravity** (`pipegravity`) is an open-source (**GNU AGPLv3**), cross-platform (macOS, Linux, Windows), and zero-runtime-dependency **MCP App plugin** for **Google Antigravity** — seamlessly connecting **Live HMR Preview**, **Visual Element Selection**, **OpenSpec**, **Lint & TypeScript**, **Playwright Browser E2E**, **GitHub**, and **Google Cloud / Firebase** with **zero `node_modules` at runtime** and **zero Settings setup**.

### Why Builders Use PipeGravity in Antigravity

| Workflow | Connected Tools (Auto-Detected) | Experience for Builders |
| :--- | :--- | :--- |
| **1. Friendly Launch & Onboarding** | **Built-in Starter Canvas** + Static HTML + 18+ Stacks (Vite, Next.js, Astro, SvelteKit, Nuxt, Remix, Angular, Expo, Rails, Deno, Python, Go, Rust, Hugo, PHP, Monorepos) | Progressive pills-first Welcome screen (**✨ Sync from Chat**, **Recent Apps**, **Open Local · Clone GitHub · Start New**), mandatory destination picker with recent-folder suggestions, and 1-click starter ideas (*Landing Page*, *Interactive App*, *Portfolio*). |
| **2. Visual Preview & `Select`** | Loopback HMR Proxy (`127.0.0.1`) + DOM Inspector | Responsive Desktop / Tablet / Mobile scaling, point-and-click **Select** element-to-chat picker, multi-project port collision protection, and hidden-until-needed runtime **Issues** fixer. |
| **3. Plan & Spec** | **[OpenSpec](https://github.com/Fission-AI/OpenSpec)** (`openspec/`) | Scaffolds `openspec/project.md` on new apps, surfaces domain specs & active `openspec/changes/*` progress bars (`4/6 tasks`), and supports 1-click **Validate Specs** & **Build Tasks** in chat. |
| **4. Quality & Browser E2E** | **ESLint**, **Biome**, **Oxlint**, **TypeScript (`tsc`)**, **Ruff**, **Vitest/Jest/Pytest**, **Playwright** | 1-click **Run Checks** & **Playwright E2E** (`PLAYWRIGHT_BASE_URL` wired automatically); transparent per-step log accordions auto-collapse when green and auto-expand with actionable plain-English diagnoses on failure. |
| **5. Multi-Host Git & Collaboration** | **Git** + **GitHub CLI (`gh`)** + **GitLab / Bitbucket** + **Pre-Stage Secret Scanner** | 1-click **Start Version History**, **↺ History** exact-tree checkpoints, safe **Branches**, per-workspace `githubAccount` (`GH_TOKEN`), **Fork / Sync Upstream**, and **Draft / Ready Pull Requests**. |
| **6. 4-Stage Publish Pipeline & Cloud Hosting** | **Google Cloud Run (`gcloud`)**, **Firebase Hosting / App Hosting**, Vercel, Cloudflare, Netlify, Fly.io, Railway, Render, Custom | Dynamic 4-stage pipeline (**Preflight → Git Sync → Staging & E2E → Manual Production**), Guided **Ship to Staging**, strict per-workspace multi-account Cloud isolation (`CLOUDSDK_*`), live GCP resource & custom-domain discovery, automatic Production confirmation-flag detection (`--confirm-production` + `PIPEGRAVITY_CONFIRMED_PROD=1`), and 2-step Production / Rollback confirmation. |
| **7. Settings, Updates & Community Support** | **Settings (`⚙`) → `General · GitHub · Hosting · Quality · Help`** | 5 clean scope tabs to manage App Identity & Preview, `.env` keys, Git remotes/branches, Hosting (`Firebase · Cloud Run · Other Host`), Quality/OpenSpec, 1-click in-app plugin updates, and sanitized GitHub Issues / Discussions / Draft PRs. |

---

## Team Install, Updating & Managing

PipeGravity activates **immediately upon installation** — no editing `mcp_config.json` and no API key prompts.

- **Team / Per-Project Install (`.agents/plugins/pipegravity`):**
  Install inside a repository so collaborators who clone or fork your project get PipeGravity automatically:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/rbaccaro/pipegravity/main/scripts/install.sh | bash -s -- --local
  ```
  *(Windows PowerShell: `.\scripts\install.ps1 -Local`)*
- **1-Click Updates:** Open **Settings (`⚙`) → Help** to check GitHub Releases and install verified (`SHA-256`) updates in 1 click without losing any workspace settings.
- **Manage / Toggle:** View or toggle PipeGravity anytime under **Customizations → Installed** in Antigravity App or IDE.

---

## Friendly Launch & 50/50 Side-by-Side Layout for Non-Tech Builders

1. **Three Easy Ways to Open PipeGravity (App & IDE):**
   - **In Chat:** Type *"Open PipeGravity"* (or *"Let's preview my app"*) — Antigravity opens the PipeGravity tab automatically in the right-hand Side Pane.
   - **From the Side Pane `+` Menu:** Click **`+` → PipeGravity** beside any conversation.
   - **From the Left Sidebar:** Click **PipeGravity** for a full-page workspace view.
2. **Recommended `50%+` Split Width (or Full-Screen + Floating Chat):**
   - Drag the vertical divider between **Chat** (left) and **PipeGravity** (right) to **50%–60% width** — Antigravity remembers your preferred split.
   - Or click Antigravity's **Maximize (`⤢`)** button in the Side Pane header to expand your live preview full-screen while keeping the **floating chat bar** right at the bottom.
3. **Friendly Starter Canvas (Even in an Empty Folder):**
   - Opening a brand-new folder? Expand **✨ Start New** and pick one of the **1-Click Starter Ideas** (**✨ Landing Page**, **🧩 Interactive App**, or **📋 Portfolio**), choose your save folder, and watch Live Preview update automatically as soon as Antigravity writes your first files.

---

## Streamlined Interface (`Preview` + `Publish` + 5-Scope Settings)

- **Top Command Bar (1-Window Isolation & Self-Healing):** Each window stays strictly locked to its own project on a dedicated loopback HMR proxy port (with automatic renamed-folder self-healing):
  - **Left:** Unified **`Project | ↺ History | ⚙ Settings`** cluster (+ hidden-until-needed **Issues** counter).
  - **Center:** Viewport cycle (`Desktop / Tablet / Mobile`), Route bar + Reload, **`Select`** visual element picker, and Open in Browser.
  - **Right:** **`Publish`** popover with the 4-stage release pipeline, Guided **Ship to Staging**, and transparent per-step log accordions.
- **`⚙ Settings` Drawer (5 Clean Scope Tabs — 100% Manually Editable or Chat-Configurable via `configure_pipegravity`):**
  - **`General`** — App Identity (`Switch App…`, `+ New App`, `Reveal Folder`, `Rename App`), Live Preview controls & `Advanced Server Config`, and zero-secret **API Keys (`.env`)**.
  - **`GitHub`** — Git initialization, per-workspace GitHub account (`GH_TOKEN`), remote sync, forks, branches, and GitLab/Bitbucket support.
  - **`Hosting`** — Provider subtabs (**`Firebase` · `Cloud Run` · `Other Host`**), per-workspace multi-account Google Cloud sign-in (`CLOUDSDK_*`), live GCP resource & custom-domain discovery, and Staging/Production slot binding.
  - **`Quality`** — OpenSpec `project.md`, Active Changes & Domain Specs, Lint/Playwright checks, and background Auto-Heal toggle.
  - **`Help`** — 1-click plugin updater, Quick Guide, **PipeGravity Plugin Feedback** (`Ask` / `Idea` / `Bug` with zero-secret Issue preview & **Copy Sanitized Report**), opt-in crash reporting, and `GNU AGPLv3` license details.

---

## Human-in-the-Loop Collaborative Agentic Workflow

PipeGravity uses a safe, 5-stage **Agentic + Human-Verified** open-source workflow on GitHub:

1. **Intake (`triage`):** Users submit questions in [Discussions](https://github.com/rbaccaro/pipegravity/discussions) or sanitized bug/feature reports as [GitHub Issues](https://github.com/rbaccaro/pipegravity/issues) directly from **`⚙ Settings → Help`**.
2. **Human Triage Gate (`agent-ready`):** The maintainer (`@rbaccaro`) reviews new issues for alignment with PipeGravity's **Agnostic & Additive** design rules before applying `agent-ready` (blocking prompt injection from unreviewed public issues).
3. **Agentic Draft PR:** Approved `agent-ready` issues (or contributor fixes) are implemented on isolated branches, verified via `npm run verify`, and opened as **Draft Pull Requests**.
4. **Deterministic CI + Reproducible Bundle + Observability Gate:** Every PR runs across Ubuntu, macOS, and Windows (Node 20 & 22), verifying `0` runtime npm dependencies, `AGPL-3.0-only` SPDX headers, strict Marketplace manifest rules, mandatory error-tracking/redaction coverage (`Observability Guard`), and byte-identical `ui/app.html` build reproducibility.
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
    Connectors["OpenSpec · Lint · Playwright\nGitHub · Cloud Run · Firebase"]
    Guard["Secret Scanner, Redactor\n& Key-Only Env Doctor"]
  end

  Agent <-->|"open_pipegravity / configure_pipegravity"| MCP
  Pane <-->|"callServerTool / updateModelContext / sendMessage"| MCP
  Pane <-->|"iframe + __pipegravity_bridge__"| Proxy
  MCP --> Connectors
  MCP --> Guard
```

- **Zero Runtime Dependencies:** Runs purely on Node.js (`>= 20`) built-in `node:*` modules; single-file byte-reproducible UI bundle (`< 2 MiB` budget, `~594 KiB`).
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

## License — GNU AGPLv3 (`AGPL-3.0-only`)

PipeGravity is free and open-source software licensed under the **GNU Affero General Public License v3.0 only** (`SPDX-License-Identifier: AGPL-3.0-only`). See [LICENSE](./LICENSE) for the full verbatim license text.

- **Your apps keep their own license:** Using PipeGravity to preview, test, checkpoint, or deploy your own proprietary or commercial applications **never** places AGPLv3 obligations on your applications.
- **Open improvements stay open:** Modifications or hosted network deployments of PipeGravity itself remain free and open-source under GNU AGPLv3.
