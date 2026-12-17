# Tasks: Zero-Touch Workspace Recovery & UI Polish

- [x] Initialize `openspec/` specs and change continuity in PipeGravity repository
- [x] Add `isAntigravityPluginRepo`, `isInstalledPluginCachePath`, and sibling folder-rename self-healing in `src/server/detector.mjs`
- [x] Add `passive` flag on `app_get_status`, `workspaceEpoch` / `activeWorkspace`, `candidateWorkspaces` / `candidateProjects`, and `maybeAutoStartPreview` in `src/server/server.mjs`
- [x] Add `GET /__pipegravity_status__`, split existing-app boot loader vs starter canvas, and add `900ms` readiness reload poller in `src/proxy/bridge-proxy.mjs`
- [x] Wire `workspaceEpoch` + `allowWorkspaceSwitch`, 1-click Project Switcher popover, manual Project Folder Path setting, and centered preview pill icons in `src/ui/`
- [x] Add Vitest regression tests across `detector.test.ts`, `proxy.test.ts`, and `mcp-server.test.ts`, run `npm run verify`, and sync `~/.gemini/config/plugins/pipegravity`
