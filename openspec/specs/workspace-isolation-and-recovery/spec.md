# Specification: Workspace Isolation, New-Project Folder Flow & Self-Healing

## Requirements

### Requirement: Strict 1-Window = 1-Project Isolation
Each Antigravity window MUST stay pinned in memory to its own bound workspace (`candidateWorkspaces: [ws]`), with zero cross-project folder switchers in `#project-popover` and dedicated per-workspace loopback proxy ports (`45678..45689`). Background status polls (`passive: true`) MUST NOT mutate `lastFallbackWorkspace` or `persistedState.lastWorkspace` and MUST NOT cause bound windows to jump across projects.

### Requirement: Safe Brand-New Folderless Chat Onboarding (`needs_project_folder`)
When PipeGravity opens in a brand-new chat with no workspace folder bound (or `$HOME` / `/` / `os.tmpdir()`), it MUST enter `workspaceState: 'needs_project_folder'` instead of scanning `$HOME` or hijacking another project. `app_create_project` MUST auto-suggest a verified dedicated parent folder (`~/Documents/Apps`, `~/Projects`, or `path.dirname(recentWorkspaces[0])`) when present on disk, and MUST ask the user to specify the folder path whenever no safe parent directory is found.

### Requirement: Seamless Sibling Folder-Rename Self-Healing & Plugin-Repo Calm Mode
`healRenamedWorkspacePath` MUST detect renamed sibling folders (`Civic Center` -> `Civic.Center-OS`) and migrate `workspaceOverrides` and `stepHistory` automatically. `isAntigravityPluginRepo` MUST identify non-web plugin/CLI repos (`plugin.json` + `mcp_config.json`, no web dev script or `index.html`), suppressing false preview setup warnings and skipping them during implicit fallback.

### Requirement: Template-Aware Zero-Knowledge `.env` Doctor
`env-doctor.mjs` MUST read variable **names** and template-default presence only (zero secret values). Keys left blank in both `.env.example` and `.env` (unless marked `# required`) MUST be classified as `optionalEmptyKeys` and counted toward `Ready` (`healthy: true`), while `initEnvFromExample` appends newly added `.env.example` keys safely when `.env` already exists.
