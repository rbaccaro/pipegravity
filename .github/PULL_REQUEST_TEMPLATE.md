## Summary

<!-- Briefly describe what this change adds or fixes, and who benefits. -->

Closes #<!-- issue-number (or N/A) -->

## Agnostic & Additive Compliance Checklist

- [ ] **100% Project & Stack Agnostic:** Zero hardcoded user paths, ports, hostnames, org/project IDs, or single-user assumptions.
- [ ] **Purely Additive:** Amplifies PipeGravity's ecosystem capabilities without restricting existing workflows or manual `⚙ Settings` / `.pipegravity.json` overrides.
- [ ] **Zero Runtime Dependencies:** `mcp/`, `src/server/`, and `src/proxy/` import **only** Node.js built-in `node:*` modules (`0` npm runtime packages).
- [ ] **GNU AGPLv3 Compliance:** All new/modified source and script files start with `SPDX-License-Identifier: AGPL-3.0-only`.
- [ ] **Full Verification Passed (`npm run verify`):** `lint`, `typecheck`, `build` (with matching committed `ui/app.html`), `validate:plugin`, `check:license`, `vitest`, and `package` pass with `0` errors.

## Human Maintainer Test-Drive (`@rbaccaro`)

```bash
npm run maint:test-pr -- <PR_NUMBER>
```
