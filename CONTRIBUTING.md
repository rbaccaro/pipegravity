# Contributing to PipeGravity

Thank you for contributing to **PipeGravity**!

## Development Prerequisites

- **Node.js `>= 20.0.0`** (tested on Node 20 and 22 across macOS, Linux, and Windows)
- **Git `>= 2.30`**

## Local Workflow

1. Fork and clone the repository.
2. Install build & test devDependencies:
   ```bash
   npm install
   ```
3. Run the full verification suite before opening a Pull Request:
   ```bash
   npm run verify
   ```
   `npm run verify` runs:
   - `npm run lint` — syntax checks, JSON schema checks, and strict verification that `src/server/` and `src/proxy/` import **only** `node:*` built-in modules.
   - `npm run typecheck` — strict TypeScript checking for `src/ui/` and `tests/`.
   - `npm run build` — bundles `dist/pipegravity/ui/app.html` (`< 2 MiB`) and assembles `dist/pipegravity/`.
   - `npm run check:license` — verifies `LICENSE` and `SPDX-License-Identifier: AGPL-3.0-only` headers on every file in `src/` and `scripts/`.
   - `npm test` — runs Vitest unit and stdio MCP integration tests.
   - `npm run package` — creates `dist/pipegravity.zip` and `dist/SHA256SUMS.txt`.

## Architectural Guardrails

- **Zero runtime dependencies in `src/server/` and `src/proxy/`:** Never import npm packages into the MCP server or bridge proxy; end users must be able to install `pipegravity.zip` and run immediately with `node`.
- **Cross-platform parity:** Avoid hardcoded POSIX paths or `/bin/bash`-only assumptions inside Node server helpers; use `src/server/platform.mjs`.
- **Zero secret value exposure:** Env Doctor and Secret Scanner must never log, return, or serialize raw secret values.
- **License:** By submitting a contribution, you agree to license your contribution under `AGPL-3.0-only` and include `// SPDX-License-Identifier: AGPL-3.0-only` (or `# SPDX-License-Identifier: AGPL-3.0-only`) at the top of new source/script files.
