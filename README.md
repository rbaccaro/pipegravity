# PipeGravity

[![License: AGPL v3](https://img.shields.io/badge/License-AGPL_v3-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)
[![MCP App](https://img.shields.io/badge/Google_Antigravity-MCP_App-4f46e5.svg)](https://github.com/modelcontextprotocol/ext-apps)
[![Zero Runtime Dependencies](https://img.shields.io/badge/runtime_deps-0-success.svg)](#architecture)

**PipeGravity** (`pipegravity`) is an open-source (**GNU AGPLv3**), cross-platform (macOS, Linux, Windows), and framework-agnostic **MCP App plugin** for **Google Antigravity**.

It brings Lovable-style visual iteration and zero-token release engineering directly into Antigravity's **Side Pane (`aux_pane`)** and **Left Sidebar (`global`)**:

- **Split-Screen HMR Live Preview** with instant WebSocket hot-reload passthrough for Vite, Next.js, Astro, Python, and Go
- **Responsive Viewport Switcher** (`Desktop`, `Tablet 768×1024`, `Mobile 390×844`, plus `↻` Portrait ↔ Landscape rotation) with `ResizeObserver` CSS scale auto-fitting so real `@media` breakpoints trigger accurately inside narrow side panes
- **🎯 Visual Element Inspector ("Select to Edit")** — hover and click any DOM element in the live preview to attach its CSS selector, tag, route, classes, text snippet, and `data-*` attributes as a named context pill on your next Antigravity chat prompt (`app.updateModelContext()`)
- **🐛 Live Console & Runtime Error Capture** — captures `window.onerror`, `unhandledrejection`, `console.error`, and HTTP `5xx` `fetch` failures with a 1-click **✨ Fix with Agent** button (`app.sendMessage()`)
- **5-Gate Zero-Token Release Pipeline** — Fast Check, Full Verify, Staging Deploy + E2E, Pre-Stage Secret-Scanned GitHub Sync & Draft PRs (`gh`), and Two-Step Guarded Production Deploy & Rollback
- **⏪ Git Checkpoints & 🔐 Zero-Knowledge Env Doctor** — 1-click checkpoint commits, safe snapshot restore/revert, clickable changed files (`fileView`), and key-only `.env.example` vs `.env` comparison that never exposes secret values

---

## One-Line Installation

PipeGravity requires **zero runtime `npm install` steps** — the distributed plugin runs purely on Node.js (`>= 20`) built-in modules and a single self-contained HTML bundle (`< 2 MiB`).

### macOS & Linux

```bash
curl -fsSL https://raw.githubusercontent.com/renatobaccaro/pipegravity/main/scripts/install.sh | bash
```

Install into a team repository (`.agents/plugins/pipegravity/`):

```bash
curl -fsSL https://raw.githubusercontent.com/renatobaccaro/pipegravity/main/scripts/install.sh | bash -s -- --local
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/renatobaccaro/pipegravity/main/scripts/install.ps1 | iex
```

Install into a team repository (`.agents\plugins\pipegravity\`):

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/renatobaccaro/pipegravity/main/scripts/install.ps1))) -Local
```

> Override `PIPEGRAVITY_REPO=<owner>/pipegravity` or `PIPEGRAVITY_VERSION=v0.1.0` to install from a fork or pinned release tag. Every release verifies `SHA256SUMS.txt` before extracting.

---

## Architecture

```mermaid
flowchart LR
  subgraph Host["Google Antigravity Host"]
    Agent["Agent Conversation"]
    Pane["Side Pane / Global View\nui://pipegravity/app.html"]
  end

  subgraph Plugin["PipeGravity Plugin (Zero Runtime node_modules)"]
    MCP["MCP Stdio Server\nmcp/server.mjs (Node >= 20)"]
    Proxy["Local Bridge Proxy\n127.0.0.1:45678..45682\nHTML Bridge + WS HMR"]
    Scanner["Secret Scanner &\nKey-Only Env Doctor"]
  end

  subgraph Workspace["Active Project Workspace"]
    Dev["Vite / Next / Astro /\nPython / Go Dev Server"]
    Git["Git Checkpoints &\n5-Gate Pipeline"]
  end

  Agent <-->|"open_pipegravity({ workspacePath })"| MCP
  Pane <-->|"app.callServerTool / postMessage"| MCP
  Pane -->|"updateModelContext / sendMessage"| Agent
  Pane <-->|"iframe + __pipegravity_bridge__"| Proxy
  Proxy <-->|"HTTP + WebSocket HMR"| Dev
  MCP --> Scanner
  MCP --> Git
```

### Dynamic Workspace & Stack Auto-Detection

PipeGravity contains zero hardcoded paths, ports, or URLs. It resolves the active workspace in priority order:
1. `workspacePath` passed to `open_pipegravity({ workspacePath })` (guided automatically by the bundled `skills/pipegravity/SKILL.md` skill) or chosen in the UI Workspace Switcher
2. MCP `roots/list` negotiation + live `notifications/roots/list_changed` updates
3. Ancestor repository root when installed inside `<repo>/.agents/plugins/pipegravity/`
4. Persisted per-user state in `~/.gemini/config/.pipegravity-state.json`

From the resolved workspace, PipeGravity inspects `.pipegravity.json`, `package.json` + lockfiles (`npm`, `pnpm`, `yarn`, `bun`), `vite.config.*`, `next.config.*`, `astro.config.*`, `pyproject.toml`, and `go.mod` to configure dev commands, ports, and release gates automatically.

---

## Optional `.pipegravity.json` Configuration Spec

Click **Export `.pipegravity.json`** in **Tools → Settings (⚙)** to check non-secret team defaults into your repository:

```json
{
  "$schema": "https://pipegravity.dev/schema/v0.1.json",
  "projectName": "my-web-service",
  "devCommand": "pnpm run dev",
  "devPort": 5173,
  "stageUrl": "https://stage.example.com",
  "prodUrl": "https://example.com",
  "gates": {
    "fastCheck": "pnpm run typecheck && pnpm run lint",
    "fullVerify": "pnpm test && pnpm run build",
    "deployStage": "pnpm run deploy:stage",
    "deployStageFast": "pnpm run deploy:stage -- --skip-verify",
    "stageE2e": "pnpm run test:e2e",
    "gitSync": "",
    "deployProd": "pnpm run deploy:prod",
    "rollbackProd": "pnpm run rollback:prod"
  }
}
```

---

## Building & Verifying From Source

```bash
git clone https://github.com/renatobaccaro/pipegravity.git
cd pipegravity
npm install
npm run verify
# Install the freshly built archive locally:
bash scripts/install.sh --archive dist/pipegravity.zip
```

---

## License — GNU AGPLv3 (`AGPL-3.0-only`)

PipeGravity is free and open-source software licensed under the **GNU Affero General Public License v3.0 only** (`SPDX-License-Identifier: AGPL-3.0-only`). See [LICENSE](./LICENSE) for the full verbatim license text.

Using PipeGravity locally or in CI to develop, preview, test, and deploy your own proprietary or open-source applications does **not** affect the license of your applications; modifications to PipeGravity itself (including hosted network deployments of modified PipeGravity builds) must remain available under GNU AGPLv3.
