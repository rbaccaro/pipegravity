# Contributing to PipeGravity

Thank you for helping make **PipeGravity** better! PipeGravity is an open-source **Google Antigravity MCP App plugin** licensed under the **Apache License, Version 2.0** (`Apache-2.0`).

## Quick Start

```bash
git clone https://github.com/rbaccaro/pipegravity.git
cd pipegravity
npm install
npm run setup:hooks   # optional local pre-push verification hook
npm run verify        # lint, typecheck, build, validate:plugin, check:license, test, package, check:smoke
```

- **Node.js:** `>= 20.0.0`
- **Local preview install:** `bash scripts/install.sh --archive dist/pipegravity.zip` (macOS/Linux) or `.\scripts\install.ps1 -Archive dist\pipegravity.zip` (Windows PowerShell)

## Core Engineering Rules

1. **Zero Runtime Dependencies (`src/server/`, `src/proxy/`, `mcp/`):** Use only Node.js built-in `node:*` modules. Never import npm packages into the runtime server or bundle `node_modules` into `dist/pipegravity/`.
2. **SPDX License Header:** Every source and script file in `src/`, `mcp/`, and `scripts/` must start with `SPDX-License-Identifier: Apache-2.0` (enforced by `npm run check:license`).
3. **100% Project-Agnostic & Additive:** Never hardcode repo names, workflow filenames, service names, database names, emails, or user paths. Preserve manual overrides in `Settings (⚙)` and `.pipegravity.json`.
4. **Zero-Secret Exposure:** Never read, log, store, or return secret values. Tests must never invoke real `gh` or `gcloud` CLIs.
5. **Single Source of Truth (SOT):** Check existing owners documented in [`AGENTS.md`](./AGENTS.md) before adding helpers or caches:
   - Release pipeline state: `src/server/release-state-machine.mjs` (`computeReleasePipelineState`, `classifyDeployWorkflowRun`)
   - Deploy workflow target parsing: `resolveDeployWorkflowTarget` in `src/server/connection-model.mjs`
   - Workspace persistence: `src/server/project-store.mjs`
   - UI CI/release cache: `setCiStatusCache` in `src/ui/app.ts`

## Pull Request Workflow

1. Check open issues (look for the `agent-ready` or `good first issue` label) or start a discussion.
2. Branch from `main`, make minimal focused changes, and add Vitest regression tests covering the exact behavior.
3. Run `npm run verify` and confirm everything passes with zero errors (never use `--no-verify` or weaken assertions).
4. Open a **Draft Pull Request** against `main` with a Conventional Commit title (e.g., `fix(ui): ...`, `feat(release): ...`, `docs: ...`), a brief root-cause summary, and verification output.
5. Keep `ui/app.html` rebuilt (`npm run build`) whenever `src/ui/` changes — CI enforces a byte-reproducible bundle.

## License

By contributing, you agree that your contributions will be licensed under the **Apache License, Version 2.0**.
