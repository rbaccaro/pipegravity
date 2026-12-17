# Specification: Workspace Isolation, Self-Healing & Project Switching

## Requirements

### Requirement: Passive Status Polls Never Mutate Global Fallback State
Background UI status polls (`app_get_status({ workspacePath, passive: true })`) and host resource metadata reads (`resources/list`, `resources/read`) MUST inspect session state without mutating `lastFallbackWorkspace`, `persistedState.lastWorkspace`, or `recentWorkspaces`. Only explicit user/agent actions (`open_pipegravity`, `configure_pipegravity`, `app_set_workspace`, `app_save_settings`) record workspace visits and increment `workspaceEpoch`.

### Requirement: Monotonic `workspaceEpoch` & Explicit Workspace Switching
The MCP server MUST increment `workspaceEpoch` and update `activeWorkspace` on `open_pipegravity`, `configure_pipegravity`, `app_set_workspace`, and workspace-changing `app_save_settings` calls so an open Side Pane smoothly adopts explicit workspace switches and resets `loadedBridgeOrigin`, `capturedErrors`, and `currentRoute`.

### Requirement: Seamless Sibling Folder-Rename Self-Healing
When a requested or persisted workspace directory `/parent/OldFolder` no longer exists on disk, `detector.mjs` MUST inspect immediate sibling directories in `/parent`, match renamed projects by `package.json` `"name"`, normalized folder/override slug, or recent web-project rename timestamp, and migrate `workspaceOverrides`, `stepHistory`, `lastWorkspace`, and `recentWorkspaces` automatically to the new path.

### Requirement: Antigravity Plugin Source & Cache Exclusion on Fallback
`isAntigravityPluginRepo(dir)` MUST identify directories containing both `plugin.json` and `mcp_config.json` with no web dev script (`dev`, `dev:preview`, `start`, `serve`) or `index.html`. Implicit workspace resolution and `candidateWorkspaces` MUST exclude `~/.gemini/config/plugins/*` and `isAntigravityPluginRepo` directories unless explicitly requested via `workspacePath` or live `mcpRoots`.

### Requirement: 1-Click Project Switcher & Manual Folder Input
`buildSnapshot` MUST populate `candidateWorkspaces` (and `candidateProjects`) from deduplicated valid `[ws, ...mcpRoots, ...recentWorkspaces]`. The UI MUST expose a 1-click **Switch Project** list in `#project-popover` and an editable **Project Folder Path** field in `Settings → General`.
