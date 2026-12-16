---
name: pipegravity
description: >-
  Open and drive PipeGravity — split-screen HMR live preview, responsive device
  switching, visual element picker, live console/runtime error fixer, Git
  checkpoints, Env Doctor, and 5-gate release pipeline. Activate whenever the
  user asks to open PipeGravity, preview their web app, inspect UI elements, or
  run release pipeline gates.
---

# PipeGravity Workflow Guide

PipeGravity (`pipegravity_pipegravity`) embeds a zero-dependency local HMR bridge proxy, visual element inspector, and 5-gate release pipeline directly inside Antigravity's Side Pane (`aux_pane`) and Left Sidebar (`global`).

## Opening PipeGravity

1. **Always pass `workspacePath`:** Whenever calling `open_pipegravity` (listed as `mcp_pipegravity_pipegravity_open_pipegravity`), pass the absolute path of the active workspace repository in `workspacePath`:
   ```json
   {
     "workspacePath": "/absolute/path/to/active/workspace"
   }
   ```
2. **Optional `initialTab`:** Pass `"preview"`, `"pipeline"`, or `"tools"` in `initialTab` when the user asks for a specific view (for example, `"pipeline"` for release checks or `"tools"` for Git checkpoints / Env Doctor).

## Acting on PipeGravity Context Pills & Messages

- **Visual Element Context Pills (`Selected UI Element in PipeGravity Live Preview`):**
  When the user clicks an element with **🎯 Inspect** in PipeGravity, their next prompt includes the element's route, CSS selector, HTML tag, classes, text snippet, and `data-*` attributes. Locate the matching component in the workspace and edit only the targeted UI element cleanly.
- **1-Click Runtime Error Reports:**
  When the user clicks **✨ Fix with Agent** in PipeGravity's error drawer, diagnose the stack trace and route in the active workspace, apply the minimal root-cause fix, and let Vite/Next/Astro HMR update the open preview automatically.
- **Zero-Secret Env Doctor Policy:**
  PipeGravity's Env Doctor reports missing or empty variable **names** only. Never ask the user to paste live secret values into chat; instruct them to populate `.env` / `.env.local` directly on disk.
