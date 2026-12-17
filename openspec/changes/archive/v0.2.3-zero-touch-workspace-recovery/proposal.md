# Proposal: Seamless Zero-Touch Workspace Recovery, Auto-Start Preview & Project Switching

## Why
Non-technical builders expect PipeGravity to launch their live app automatically—even after renaming or moving a project folder on disk, configuring a project from chat while the Side Pane is already open, or switching between recent projects—without getting stuck on a plugin welcome screen or accidentally falling back onto PipeGravity's own plugin repository.

## Scope
1. Passive background status polling (`passive: true`) + monotonic `workspaceEpoch` / `activeWorkspace` synchronization across chat and Side Pane.
2. Effortless 1-click **Switch Project** list in `#project-popover` + manual **Project Folder Path** input in `Settings → General`.
3. Sibling folder-rename self-healing + `isAntigravityPluginRepo` exclusion during implicit fallback.
4. Zero-click auto-start preview (`userStoppedPreview` tracking) + minimal **"Starting `<projectName>`…"** loader + `900ms` `/__pipegravity_status__` live readiness reload.
5. Topbar consolidation (`Preview · ↺ · ⚙` + single `Publish` button) and pixel-centered preview pill SVG icons.
