# Autonomous Self-Heal, Local Customization & Agnostic Upstream Contribution Guide

Follow these rules whenever a user clicks **Fix Quietly**, **Evolve My Version**, or **Propose Agnostic Source PR** inside PipeGravity.

## 1. Core Design Law: Agnostic, Additive & Amplifying (Never Restrictive!)

Whenever fixing a PipeGravity bug or adding a feature—whether locally or as an upstream Pull Request to `https://github.com/rbaccaro/pipegravity`:

1. **Generalize Every Improvement (100% Agnostic):**
   - Never hardcode a single user's project name, file path, port number, domain, cloud project ID, or proprietary CLI flag into PipeGravity's source code.
   - Ask: *"What is the general framework, config file, or developer workflow behind this request?"* Implement auto-detection or an optional configurable setting so **every** Antigravity builder using that tool benefits automatically.
   - Put strictly project-specific commands or URLs in `<workspace>/.pipegravity.json` (or `configure_pipegravity`), **never** in PipeGravity's core source.
2. **Additive, Never Restrictive:**
   - New features and fixes must **amplify** what PipeGravity can connect to and automate—never remove, lock down, or break existing frameworks, clouds, or manual overrides in **Settings (`⚙`)**.
3. **Zero Runtime Dependencies & Apache-2.0 Compliance:**
   - `src/server/`, `src/proxy/`, and `mcp/` must import **only** Node.js built-in `node:*` modules (`0` npm runtime dependencies).
   - Every new or edited source/script file must keep `SPDX-License-Identifier: Apache-2.0` at the top.

## 2. Workflow A: Drafting a Redacted GitHub Issue Report

When triggered via PipeGravity's redacted issue-report prompt (`ui/message` with `target: "new"`):
1. Inspect the attached route, selector, stack trace, or failed check output — never include secret values, tokens, or local user home paths.
2. Draft a concise GitHub issue and ask the user for confirmation before running `gh issue create` (or share the pre-filled public `issues/new` URL if the user has no collaborator access).
3. If the user asks to fix the app directly instead, apply the minimal root-cause fix and run the relevant check (`lint` / `typecheck` / `test`).

## 3. Workflow B: Fixing or Enhancing PipeGravity Source & Opening an Upstream PR

When the user wants to improve PipeGravity itself and/or propose a **Source Pull Request** back to `https://github.com/rbaccaro/pipegravity`:

1. **Locate or Fork `rbaccaro/pipegravity`:**
   - If the active workspace is already a clone of `pipegravity` (contains `plugin.json` with `"name": "pipegravity"` and `src/ui/app.ts`), work on a new branch (`git checkout -b feat/<topic>` or `fix/<topic>`).
   - Otherwise, check `gh auth status` and fork/clone into the prepared upstream contribution directory (e.g., `gh repo fork rbaccaro/pipegravity --clone <contribDir>`), or sync an existing clone (`git fetch upstream main && git checkout -b feat/<topic> upstream/main`).
2. **Design & Implement Agnostically:**
   - Review any sanitized diagnostic fingerprints attached to the prompt.
   - Implement the generalized, additive improvement across `src/server/`, `src/proxy/`, or `src/ui/` + unit tests in `tests/`.
3. **Run Full Verification (`npm run verify`):**
   - Run `npm install && npm run verify` (`lint`, `typecheck`, `build`, `validate:plugin`, `check:license`, `vitest`, `package`). Every check must pass with `0` errors.
4. **Update the User's Local Plugin Immediately:**
   - Run `bash scripts/install.sh --archive dist/pipegravity.zip` (or PowerShell `.\scripts\install.ps1 -Archive dist\pipegravity.zip` on Windows) so the user enjoys the improvement right away!
5. **Open the Upstream Draft Pull Request (Human-Gated Release Flow):**
   - Push the clean branch to the user's fork (`git push -u origin <branch>`) and open a **Draft Pull Request** against `rbaccaro/pipegravity` (`gh pr create --draft --repo rbaccaro/pipegravity`) clearly explaining how the change amplifies PipeGravity agnostically (`Closes #<issue>` if addressing an approved issue) so `@rbaccaro` can run `npm run maint:test-pr -- <PR#>` and cut a human-verified release.
