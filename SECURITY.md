# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 0.1.x   | :white_check_mark: |

## Security Design Principles

1. **Loopback-Only Reverse Proxy:** PipeGravity's preview bridge proxy binds strictly to `127.0.0.1` (never `0.0.0.0`).
2. **Zero-Knowledge Env Doctor:** `.env` files are inspected locally for variable **names** and non-empty presence booleans only; secret values are discarded immediately and never returned in MCP tool responses, logs, or conversation context.
3. **Pre-Stage Secret Scanner:** GitHub Sync, Draft PR creation, and Checkpoint commits scan modified and untracked files for `.env*`, private keys (`*.pem`, `*.key`, `*.p12`, `*.tfstate`), `service-account*.json`, and live token prefixes (`sk-ant-`, `AIzaSy`, `ghp_`, `github_pat_`, `ya29.`, `PRIVATE KEY`) before `git add`.
4. **Two-Step Production Guard:** Production deploy and rollback steps enforce `confirmProd: true` on both UI and MCP server layers.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Instead, use **GitHub Private Vulnerability Reporting** (`Security` tab → `Report a vulnerability`) on this repository. We aim to acknowledge reports within 48 hours and publish a patched release promptly.
