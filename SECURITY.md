# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 0.2.x   | :white_check_mark: |
| < 0.2.0 | :x:                |

## Security Design Principles

1. **Zero Runtime Dependencies (`node:*` Built-Ins Only):** `mcp/server.mjs`, `src/server/`, and `src/proxy/` run strictly on Node.js (`>= 20`) built-in modules with zero third-party npm supply-chain surface at runtime.
2. **Loopback-Only Reverse Proxy & Static Server:** PipeGravity's HMR preview bridge proxy and built-in static HTML server bind strictly to `127.0.0.1` (never `0.0.0.0`) and block path traversal (`403`).
3. **Zero-Knowledge Env Doctor:** `.env` files are inspected locally for variable **names** and non-empty presence booleans only; secret values are discarded immediately and never returned in MCP tool responses, logs, or conversation context.
4. **Pre-Stage Secret Scanner:** Checkpoints, GitHub repository publishing, GitHub Sync, and Pull Requests scan modified and untracked files for `.env*` (except `.env.example`/`.env.sample`/`.env.template`/`.env.defaults`), private keys (`*.pem`, `*.key`, `*.p12`, `*.tok`, `*.tfstate`), `service-account*.json`, and live token prefixes (`sk-ant-`, `sk-proj-`, `sk-live-`, `AIzaSy`, `ghp_`, `github_pat_`, `ya29.`, `PRIVATE KEY`) before `git add`.
5. **Silent Local-Only Diagnostics:** `diagnostics.jsonl` stays strictly on local disk (`PLUGIN_DATA` or `~/.gemini/config/pipegravity-data/`), automatically redacts home paths and secret tokens, and is never transmitted unless a user explicitly previews and submits a GitHub Issue.
6. **Two-Step Production Guard:** Production deploy and rollback steps enforce `confirmProd: true` on both UI and MCP server layers.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Instead, use **[GitHub Private Vulnerability Reporting](https://github.com/rbaccaro/pipegravity/security/advisories/new)** (`Security` tab → `Report a vulnerability` — also linked in PipeGravity under `⚙ Settings → Support`). We aim to acknowledge reports within 48 hours and publish a patched release promptly.
