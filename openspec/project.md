# PipeGravity — OpenSpec Continuity & Project Charter

## Identity & License
- **Package / Plugin Name:** `pipegravity` (**PipeGravity**)
- **Repository:** `https://github.com/rbaccaro/pipegravity` (`@rbaccaro`)
- **License:** `AGPL-3.0-only` (GNU Affero General Public License v3.0 only)

## Architectural Invariants
1. **Zero Runtime Dependencies:** `mcp/`, `src/server/`, and `src/proxy/` execute directly on Node.js `>= 20` using built-in `node:*` modules only (`0` runtime `node_modules`).
2. **Single-File MCP App UI:** `src/ui/` compiles via `esbuild` into a single self-contained `ui/app.html` (`< 2 MiB`, `text/html;profile=mcp-app`) keeping persistent DOM panels so `#preview-iframe` never reloads across view switches.
3. **Zero-Touch Onboarding & Continuity:**
   - Activates immediately upon install (`0` `mcp_config.json` secret prompts, never `"disabled": true`).
   - Automatically heals renamed project folders, excludes non-web Antigravity plugin source/cache directories during implicit workspace fallback, auto-starts preview servers on open/switch, and auto-transitions from boot loader to live app via `/__pipegravity_status__`.
4. **Loopback & Secret Safety:**
   - Reverse proxy & static HTML server bind strictly to `127.0.0.1`.
   - `env-doctor.mjs` reads variable **names** only; `secret-scanner.mjs` blocks `.env*`, private keys, and live credentials prior to Git staging; Production actions require `confirmProd: true`.
5. **Spec-Driven Continuity:**
   - Core domain guarantees live in `openspec/specs/<domain>/spec.md`.
   - Feature & UX evolutions are tracked in `openspec/changes/<change-id>/` (`proposal.md`, `design.md`, `tasks.md`) and archived upon release.
