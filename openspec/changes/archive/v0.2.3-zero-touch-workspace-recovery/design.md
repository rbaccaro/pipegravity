# Design: Zero-Touch Workspace Recovery & Live Readiness Transition

## Architecture Decisions
- **Non-Mutating Passive Polls (`server.mjs`):** `app_get_status({ workspacePath, passive: true })` and `resources/*` resolve session state without touching `lastFallbackWorkspace` or `persistedState.lastWorkspace`.
- **Chat-to-Pane Epoch Sync (`server.mjs`, `app.ts`):** `open_pipegravity`, `configure_pipegravity`, `app_set_workspace`, and folder-changing `app_save_settings` increment `workspaceEpoch` and set `activeWorkspace`, enabling open panes to adopt explicit switches cleanly.
- **Sibling Rename Healing (`detector.mjs`):** `healRenamedWorkspacePath` scores sibling folders in `path.dirname(missingPath)` by `package.json` name, normalized folder/override slug, and recent web-project rename window, migrating `workspaceOverrides` and `stepHistory` atomically.
- **Non-Blocking Auto-Start + `/__pipegravity_status__` (`server.mjs`, `bridge-proxy.mjs`):** `maybeAutoStartPreview` spawns `devCommand` asynchronously so `open_pipegravity` returns immediately while the iframe's `900ms` `/__pipegravity_status__` poller reloads into the live app the instant its port opens.
