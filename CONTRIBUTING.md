# Contributing to PipeGravity

Thank you for contributing to **PipeGravity** (`https://github.com/rbaccaro/pipegravity`)!

## How to Connect, Propose Features, or Submit Fixes

All support, ideas, bug reports, and contributions live on GitHub (also accessible right inside PipeGravity via **`⚙ → Support`**):

- **No Source Code Written Yet → Open an Issue (`triage`):** Use the [Feature Request](https://github.com/rbaccaro/pipegravity/issues/new?template=feature_request.yml) or [Bug Report](https://github.com/rbaccaro/pipegravity/issues/new?template=bug_report.yml) form (or `⚙ → Support → Report / Idea`).
- **Questions, Onboarding Help, or Open Ideas → Start a Discussion:** Visit [GitHub Discussions](https://github.com/rbaccaro/pipegravity/discussions).
- **Source Fix or Enhancement Ready → Open a Draft Pull Request:** Fork `rbaccaro/pipegravity`, create a `feat/...` or `fix/...` branch, verify with `npm run verify`, and open a Pull Request (`⚙ → Support → Submit Fix (PR)`).
- **Security Vulnerabilities → Private Report:** Submit via [GitHub Security Advisories](https://github.com/rbaccaro/pipegravity/security/advisories/new).

## Human-in-the-Loop Collaborative Release Flow

1. **Triage (`triage` → `agent-ready`):** New Issues start in `triage`. Maintainer `@rbaccaro` reviews and labels approved agnostic proposals `agent-ready`.
2. **Draft PR (`agent/issue-N` or Contributor Fork):** An agent or contributor implements the agnostic improvement + Vitest tests, runs `npm run verify` (rebuilding `ui/app.html`), and opens a **Draft Pull Request** (`Closes #N`).
3. **Deterministic CI + Reproducible UI Check:** GitHub Actions verifies Ubuntu/macOS/Windows × Node 20/22, `0` runtime npm deps, `AGPL-3.0-only` SPDX headers, Marketplace manifest validity, and `git diff --quiet -- ui/app.html`.
4. **Human Test & Release (`CODEOWNERS`):** `@rbaccaro` test-drives the PR locally (`npm run maint:test-pr -- <PR#>`), merges to `main`, and cuts the official release (`npm run maint:release -- <X.Y.Z>`).

## Agnostic & Additive Contribution Principle

Every bug fix or feature added to PipeGravity must be **100% project/stack-agnostic and purely additive**:
- **Generalize, never hardcode:** Never hardcode user-specific folder paths, ports, hostnames, cloud project IDs, or proprietary CLI flags into PipeGravity source code. Project-specific overrides belong in `<workspace>/.pipegravity.json`.
- **Amplify, never restrict:** New stack connectors, linters, E2E runners, or cloud helpers must expand what PipeGravity supports while preserving existing auto-detection and manual `⚙ Settings` editability.

## Development Prerequisites

- **Node.js `>= 20.0.0`** (tested on Node 20 and 22 across macOS, Linux, and Windows)
- **Git `>= 2.30`**

## Local Workflow

1. Fork and clone `https://github.com/rbaccaro/pipegravity`.
2. Install build & test `devDependencies`:
   ```bash
   npm install
   ```
3. Run the full verification suite before opening a Pull Request:
   ```bash
   npm run verify
   ```
   `npm run verify` runs:
   - `npm run lint` — syntax checks, JSON schema checks, and strict verification that `mcp/`, `src/server/`, and `src/proxy/` import **only** `node:*` built-in modules.
   - `npm run typecheck` — strict TypeScript checking for `src/ui/` and `tests/`.
   - `npm run build` — bundles the single-file `ui/app.html` (`< 2 MiB`) and assembles `dist/pipegravity/`.
   - `npm run validate:plugin` — validates both the repo-root plugin layout and `dist/pipegravity/` against Antigravity Marketplace rules.
   - `npm run check:license` — verifies `LICENSE` and `SPDX-License-Identifier: AGPL-3.0-only` headers across `src/`, `mcp/`, and `scripts/`.
   - `npm test` — runs Vitest unit and stdio MCP integration tests.
   - `npm run package` — creates `dist/pipegravity.zip` and `dist/SHA256SUMS.txt`.

## Architectural Guardrails

- **Zero runtime dependencies in `mcp/`, `src/server/`, and `src/proxy/`:** Never import npm packages into the MCP server or bridge/static servers; end users must be able to install directly from GitHub or `pipegravity.zip` and run immediately with `node`.
- **Cross-platform parity:** Avoid hardcoded POSIX paths or `/bin/bash`-only assumptions inside Node server helpers; use `src/server/platform.mjs`.
- **Zero secret value exposure:** Env Doctor, Secret Scanner, and Diagnostics must never log, return, or serialize raw secret values.
- **License:** By submitting a contribution, you agree to license your contribution under `AGPL-3.0-only` and include `// SPDX-License-Identifier: AGPL-3.0-only` (or `# SPDX-License-Identifier: AGPL-3.0-only`) at the top of new source/script files.
