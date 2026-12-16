# Changelog

All notable changes to **PipeGravity** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-16

### Added

- **Zero-Dependency MCP Server (`mcp/server.mjs`):** Pure Node.js (`>= 20`) stdio JSON-RPC server supporting `initialize`, `roots/list` + `notifications/roots/list_changed`, `tools/list`, `tools/call`, and `resources/read` across macOS, Linux, and Windows.
- **Local HMR Bridge Reverse Proxy:** Loopback HTTP + WebSocket upgrade passthrough proxy with automatic HTML injection of `__pipegravity_bridge__`.
- **Lovable-Style Live Preview (`ui://pipegravity/app.html`):**
  - Persistent `<iframe>` container across tab switches
  - Responsive Desktop, Tablet (`768×1024`), and Mobile (`390×844`) viewports with `↻` Portrait/Landscape rotation and `ResizeObserver` CSS scale auto-fit
  - **🎯 Inspect** visual element picker attaching selected DOM metadata as a named context pill via `app.updateModelContext()`
  - **🐛 Live Console & Runtime Error Capture** (`window.onerror`, `unhandledrejection`, `console.error`, HTTP `5xx` `fetch`) with 1-click **✨ Fix with Agent** (`app.sendMessage()`)
- **5-Gate Zero-Token Release Pipeline:** Fast Check, Full Verify, Staging Deploy + E2E, Secret-Scanned GitHub Sync + Draft PRs (`gh`), and Two-Step Guarded Production Deploy/Rollback with live streaming console.
- **Checkpoints, Zero-Knowledge Env Doctor & Settings:** 1-click Git checkpoints, safe snapshot restore/revert, `fileView` file chips, key-only `.env.example` vs `.env` audit, and `.pipegravity.json` export.
- **Distribution & Open-Source Governance:** GNU AGPLv3 license, `scripts/install.sh`, `scripts/install.ps1`, and cross-OS GitHub Actions CI + Release workflows.
