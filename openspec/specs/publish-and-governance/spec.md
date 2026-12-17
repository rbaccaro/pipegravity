# Specification: Unified Topbar, Publish Pipeline & Collaborative Governance

## Requirements

### Requirement: Unified Top Command Bar & Optical Icon Alignment
The top command bar MUST present `project · branch` on the left, a centered `● Preview · ↺ History · ⚙ Settings` control cluster with optically centered SVG icons (`display: block`, zero baseline offset), and a single `Publish` button on the right without duplicating view tabs.

### Requirement: Quality, GitHub & Cloud Publishing Guards
The Publish flow MUST connect OpenSpec (`openspec/`), Lint/Typecheck/Unit Tests, Playwright E2E (`PLAYWRIGHT_BASE_URL`), secret-scanned GitHub checkpoints/branches/forks/PRs, and 2-step `confirmProd: true` Production deployments.
