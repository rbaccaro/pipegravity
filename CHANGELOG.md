# Changelog

All notable changes to **PipeGravity** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
