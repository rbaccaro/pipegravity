# Specification: Loopback HMR Preview, Auto-Start & Readiness Transition

## Requirements

### Requirement: Dedicated Per-Workspace Loopback Proxy Ports
Each workspace session MUST receive its own loopback HMR reverse proxy on `127.0.0.1` (`45678..45689`), stripping `X-Frame-Options` / `frame-ancestors`, injecting `__pipegravity_bridge__` into `text/html`, and tunneling WebSocket `upgrade` frames.

### Requirement: Zero-Click Auto-Start Preview with Stop Respect
Each workspace session MUST track `userStoppedPreview` (`false` initially; `true` only on explicit `app_toggle_preview` `stop`; reset to `false` on `start`, `restart`, `open_pipegravity`, `app_set_workspace`, or dev-server reconfiguration). When `userStoppedPreview === false`, `devCommand` is non-empty, and `!devListening`, PipeGravity MUST trigger non-blocking preview startup automatically.

### Requirement: Split Boot Loader vs Starter Canvas & Live `/__pipegravity_status__` Polling
1. `GET /__pipegravity_status__` on the bridge proxy MUST return `{ ready: Boolean(upstreamHost), targetPort, projectName, framework }` with `Cache-Control: no-store`.
2. For existing projects (`framework !== 'starter'`), `buildStandbyHtml` MUST render a minimal **"Starting `<projectName>`…"** app loader (without plugin welcome banners or starter prompt cards).
3. For brand-new empty folders (`framework === 'starter'`), `buildStandbyHtml` MUST render the welcoming starter prompt cards.
4. Both standby screens MUST poll `/__pipegravity_status__` every `900ms` and call `window.location.reload()` immediately once `ready === true`.
