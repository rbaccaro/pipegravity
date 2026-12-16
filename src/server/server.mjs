#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  CANDIDATE_BRIDGE_PORTS,
  createBridgeProxy,
} from '../proxy/bridge-proxy.mjs';
import {
  detectWorkspaceStack,
  isValidDirectory,
  loadPersistedState,
  resolveActiveWorkspace,
  savePersistedState,
  writeProjectConfigFile,
} from './detector.mjs';
import { runEnvDoctor } from './env-doctor.mjs';
import {
  createBranchAndDraftPr,
  executeGitSync,
  listCheckpoints,
  readGitSnapshot,
  restoreCheckpoint,
  saveCheckpoint,
} from './git-ops.mjs';
import {
  fileUriToPath,
  isPortListening,
  killProcessTree,
  pathToFileUri,
  spawnShellCommand,
  stripAnsi,
  waitForPort,
} from './platform.mjs';
import { scanWorkspaceSecrets } from './secret-scanner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Works whether launched from `dist/pipegravity/mcp/server/server.mjs` or `src/server/server.mjs`
const PLUGIN_ROOT =
  path.basename(path.resolve(__dirname, '..')) === 'mcp'
    ? path.resolve(__dirname, '..', '..')
    : path.resolve(__dirname, '..', '..');

const APP_URI = 'ui://pipegravity/app.html';
const SERVER_VERSION = '0.1.0';

function resolveUiHtmlPath() {
  if (process.env.PIPEGRAVITY_APP_HTML && fs.existsSync(process.env.PIPEGRAVITY_APP_HTML)) {
    return process.env.PIPEGRAVITY_APP_HTML;
  }
  const bundled = path.join(PLUGIN_ROOT, 'ui', 'app.html');
  if (fs.existsSync(bundled)) return bundled;
  const distPath = path.join(PLUGIN_ROOT, 'dist', 'pipegravity', 'ui', 'app.html');
  if (fs.existsSync(distPath)) return distPath;
  return bundled;
}

const persistedState = loadPersistedState();
let explicitWorkspace = process.env.PIPEGRAVITY_WORKSPACE || null;
let mcpRoots = [];
let clientSupportsRoots = false;
let rpcReqSeq = 1;
const pendingClientRequests = new Map();

let bridgeProxy = null;
let previewChild = null;
let previewWorkspace = null;
let activeChild = null;
let currentRun = null;

function getActiveWorkspace() {
  const ws = resolveActiveWorkspace({
    explicitWorkspace,
    mcpRoots,
    pluginRoot: PLUGIN_ROOT,
    persistedState,
  });
  recordWorkspaceVisit(ws);
  return ws;
}

function recordWorkspaceVisit(ws) {
  if (!ws || !isValidDirectory(ws)) return;
  const resolved = path.resolve(ws);
  persistedState.lastWorkspace = resolved;
  const nextRecent = [
    resolved,
    ...persistedState.recentWorkspaces.filter((item) => item !== resolved),
  ].slice(0, 10);
  persistedState.recentWorkspaces = nextRecent;
}

function getWorkspaceOverrides(ws) {
  return persistedState.workspaceOverrides[ws] || {};
}

function getWorkspaceSteps(ws) {
  if (!persistedState.stepHistory[ws]) {
    persistedState.stepHistory[ws] = {};
  }
  return persistedState.stepHistory[ws];
}

async function ensureBridgeProxy() {
  if (bridgeProxy) return bridgeProxy;
  bridgeProxy = await createBridgeProxy({
    getTargetPort: () => {
      const ws = getActiveWorkspace();
      const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
      return stack.devPort;
    },
  });
  return bridgeProxy;
}

function buildResourceMeta(activeDevPort = 0) {
  const frameSet = new Set();
  const ports = new Set(CANDIDATE_BRIDGE_PORTS);
  if (bridgeProxy?.port) ports.add(bridgeProxy.port);
  if (activeDevPort > 0) ports.add(activeDevPort);

  for (const p of ports) {
    frameSet.add(`http://127.0.0.1:${p}`);
    frameSet.add(`http://localhost:${p}`);
  }

  return {
    ui: {
      prefersBorder: false,
      csp: {
        frameDomains: Array.from(frameSet),
      },
    },
    'com.google.antigravity/ui': {
      scrollable: false,
    },
  };
}

const STEP_DEFINITIONS = {
  fast_check: {
    recordKey: 'fast_check',
    gateKey: 'fastCheck',
    label: 'Step 1 · Fast Check',
    prodProtected: false,
  },
  full_verify: {
    recordKey: 'full_verify',
    gateKey: 'fullVerify',
    label: 'Step 2 · Full Verify',
    prodProtected: false,
  },
  deploy_stage: {
    recordKey: 'deploy_stage',
    gateKey: 'deployStage',
    label: 'Step 3 · Deploy to Stage',
    prodProtected: false,
  },
  deploy_stage_fast: {
    recordKey: 'deploy_stage',
    gateKey: 'deployStageFast',
    label: 'Step 3 · Deploy Stage (Fast)',
    prodProtected: false,
  },
  stage_e2e: {
    recordKey: 'stage_e2e',
    gateKey: 'stageE2e',
    label: 'Step 3 · Stage E2E',
    prodProtected: false,
  },
  git_sync: {
    recordKey: 'git_sync',
    gateKey: 'gitSync',
    label: 'Step 4 · GitHub Sync',
    prodProtected: false,
  },
  deploy_prod: {
    recordKey: 'deploy_prod',
    gateKey: 'deployProd',
    label: 'Step 5 · Promote / Deploy Prod',
    prodProtected: true,
  },
  rollback_prod: {
    recordKey: 'deploy_prod',
    gateKey: 'rollbackProd',
    label: 'Step 5 · Rollback Production',
    prodProtected: true,
  },
};

const TOOLS = [
  {
    name: 'open_pipegravity',
    title: 'PipeGravity',
    description:
      'Open PipeGravity in the Antigravity Side Pane or full-page view: split-screen HMR Live Preview, responsive device switching, visual element inspector into chat, live browser error capture with 1-click Fix with Agent, Git checkpoints, Env Doctor, and 5-gate release pipeline.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description:
            'Optional absolute path to the active workspace repository. Pass your active workspace path when calling from chat.',
        },
        initialTab: {
          type: 'string',
          enum: ['preview', 'pipeline', 'tools'],
          description: 'Optional initial tab to focus.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['model', 'app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          {
            type: 'aux_pane',
            title: 'PipeGravity',
            hideFloatingComposer: false,
          },
          {
            type: 'global',
            title: 'PipeGravity',
          },
        ],
      },
    },
  },
  {
    name: 'app_get_status',
    title: 'Get PipeGravity Status',
    description: 'Read current workspace, stack detection, git snapshot, preview bridge, and pipeline state.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_set_workspace',
    title: 'Switch Active Workspace',
    description: 'Set the active project workspace folder for PipeGravity.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
      },
      required: ['workspacePath'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_toggle_preview',
    title: 'Toggle Dev Preview Server',
    description: 'Start, stop, or restart the detected local dev server.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'stop', 'restart'] },
      },
      required: ['action'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_run_step',
    title: 'Run Pipeline Gate',
    description: 'Execute one of the 5 release pipeline gates.',
    inputSchema: {
      type: 'object',
      properties: {
        step: {
          type: 'string',
          enum: Object.keys(STEP_DEFINITIONS),
        },
        confirmProd: { type: 'boolean' },
        commitMessage: { type: 'string' },
      },
      required: ['step'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_cancel_run',
    title: 'Stop Running Pipeline Gate',
    description: 'Terminate the active pipeline subprocess.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_create_draft_pr',
    title: 'Create Branch & Draft PR',
    description: 'Run secret scan, create a feature branch, push, and open a GitHub Draft PR via gh CLI.',
    inputSchema: {
      type: 'object',
      properties: {
        branchName: { type: 'string' },
        commitMessage: { type: 'string' },
        prTitle: { type: 'string' },
        prBody: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_list_checkpoints',
    title: 'List Git Checkpoints',
    description: 'List recent git commits and modified files for 1-click file open or restore.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_save_checkpoint',
    title: 'Save Git Checkpoint',
    description: 'Run secret scanner and create a clean git checkpoint commit.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_restore_checkpoint',
    title: 'Restore or Revert Checkpoint',
    description: 'Restore or revert to a previous git checkpoint commit (requires confirmed: true).',
    inputSchema: {
      type: 'object',
      properties: {
        commitHash: { type: 'string' },
        mode: { type: 'string', enum: ['restore', 'revert'] },
        confirmed: { type: 'boolean' },
      },
      required: ['commitHash', 'confirmed'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_env_doctor',
    title: 'Run Env Doctor',
    description: 'Compare .env.example variable names against .env / .env.local without reading secret values.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_save_settings',
    title: 'Save Workspace Settings',
    description: 'Update workspace overrides and optionally export .pipegravity.json.',
    inputSchema: {
      type: 'object',
      properties: {
        projectName: { type: 'string' },
        devCommand: { type: 'string' },
        devPort: { type: 'number' },
        stageUrl: { type: 'string' },
        prodUrl: { type: 'string' },
        gates: {
          type: 'object',
          properties: {
            fastCheck: { type: 'string' },
            fullVerify: { type: 'string' },
            deployStage: { type: 'string' },
            deployStageFast: { type: 'string' },
            stageE2e: { type: 'string' },
            gitSync: { type: 'string' },
            deployProd: { type: 'string' },
            rollbackProd: { type: 'string' },
          },
          additionalProperties: false,
        },
        exportToRepo: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

async function buildSnapshot(extra = {}) {
  const proxy = await ensureBridgeProxy();
  const ws = getActiveWorkspace();
  const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
  const git = readGitSnapshot(ws);
  const devListening = await isPortListening(stack.devPort, 300);
  const envSummary = runEnvDoctor(ws);

  const candidateWorkspaces = Array.from(
    new Set([ws, ...mcpRoots, ...persistedState.recentWorkspaces].filter(isValidDirectory)),
  );

  return {
    workspace: ws,
    candidateWorkspaces,
    stack,
    git: {
      ...git,
      changedFiles: git.changedFiles.map((f) => ({
        ...f,
        fileUri: pathToFileUri(path.join(ws, f.file)),
      })),
    },
    preview: {
      running: devListening,
      managedByPlugin: Boolean(previewChild && previewWorkspace === ws),
      devPort: stack.devPort,
      devCommand: stack.devCommand,
      directUrl: `http://localhost:${stack.devPort}`,
      bridgePort: proxy.port,
      bridgeUrl: proxy.localhostUrl,
    },
    envDoctor: envSummary,
    steps: { ...getWorkspaceSteps(ws) },
    currentRun: currentRun ? { ...currentRun } : null,
    ...extra,
  };
}

async function handleTogglePreview(action) {
  const ws = getActiveWorkspace();
  const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));

  if (action === 'stop' || action === 'restart') {
    if (previewChild) {
      killProcessTree(previewChild);
      previewChild = null;
      previewWorkspace = null;
      await new Promise((r) => setTimeout(r, 400));
    }
    if (action === 'stop') {
      const snap = await buildSnapshot();
      return {
        isError: false,
        content: [{ type: 'text', text: 'Stopped managed preview dev server.' }],
        structuredContent: snap,
      };
    }
  }

  const alreadyListening = await isPortListening(stack.devPort, 300);
  if (!alreadyListening) {
    if (!stack.devCommand) {
      const snap = await buildSnapshot();
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'No dev server command detected for this workspace. Configure one in Settings (⚙).',
          },
        ],
        structuredContent: snap,
      };
    }

    const child = spawnShellCommand(stack.devCommand, {
      cwd: ws,
      stdio: 'ignore',
    });
    previewChild = child;
    previewWorkspace = ws;
    child.on('exit', () => {
      if (previewChild === child) {
        previewChild = null;
        previewWorkspace = null;
      }
    });
    await waitForPort(stack.devPort, 7000);
  }

  const snap = await buildSnapshot();
  return {
    isError: false,
    content: [
      {
        type: 'text',
        text: `Preview server active on ${snap.preview.bridgeUrl} (-> localhost:${stack.devPort}).`,
      },
    ],
    structuredContent: snap,
  };
}

async function handleRunStep(stepName, confirmProd, commitMessage) {
  const def = STEP_DEFINITIONS[stepName];
  if (!def) {
    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown pipeline step: ${stepName}` }],
    };
  }

  if (def.prodProtected && confirmProd !== true) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Production actions require explicit two-step confirmation (confirmProd: true).',
        },
      ],
    };
  }

  if (currentRun && currentRun.status === 'running') {
    const snap = await buildSnapshot();
    return {
      isError: false,
      content: [{ type: 'text', text: `A step is already running: ${currentRun.label}` }],
      structuredContent: snap,
    };
  }

  const ws = getActiveWorkspace();
  const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
  const stepsMap = getWorkspaceSteps(ws);
  const startedAt = Date.now();
  const runId = `${stepName}-${startedAt}`;

  // Built-in GitHub Sync flow (or secret-scan preflight before custom gitSync command)
  if (stepName === 'git_sync' && !stack.gates.gitSync) {
    currentRun = {
      runId,
      step: stepName,
      label: def.label,
      command: 'PipeGravity GitHub Sync (Secret Scan + Commit + Rebase + Push)',
      status: 'running',
      startedAt,
      logTail: '',
    };
    stepsMap[def.recordKey] = { status: 'running' };

    const syncRes = executeGitSync(ws, commitMessage, (chunk) => {
      if (currentRun && currentRun.runId === runId) {
        currentRun.logTail = (currentRun.logTail + chunk).slice(-28000);
      }
    });

    const finishedAt = Date.now();
    const status = syncRes.ok ? 'passed' : 'failed';
    currentRun.status = status;
    currentRun.finishedAt = finishedAt;
    currentRun.exitCode = syncRes.exitCode;
    currentRun.logTail = `${currentRun.logTail}\n[${status.toUpperCase()} · ${(
      (finishedAt - startedAt) /
      1000
    ).toFixed(1)}s]\n`.slice(-28000);

    stepsMap[def.recordKey] = {
      status,
      durationMs: finishedAt - startedAt,
      finishedAt: new Date(finishedAt).toISOString(),
    };
    savePersistedState(persistedState);

    const snap = await buildSnapshot();
    return {
      isError: !syncRes.ok,
      content: [
        {
          type: 'text',
          text: syncRes.ok
            ? 'GitHub Sync completed cleanly.'
            : 'GitHub Sync failed or was blocked by the secret scanner.',
        },
      ],
      structuredContent: snap,
    };
  }

  // Even when a custom gitSync command is configured, ALWAYS run secret scanner first!
  if (stepName === 'git_sync') {
    const scan = scanWorkspaceSecrets(ws);
    if (!scan.ok) {
      const msg = scan.violations
        .map((v) => `  - ${v.file}${v.line ? `:${v.line}` : ''} [${v.rule}]: ${v.reason}`)
        .join('\n');
      const finishedAt = Date.now();
      currentRun = {
        runId,
        step: stepName,
        label: def.label,
        command: stack.gates.gitSync,
        status: 'failed',
        startedAt,
        finishedAt,
        exitCode: 2,
        logTail: `[SECRET SCANNER BLOCKED SYNC]\n${msg}\n`,
      };
      stepsMap[def.recordKey] = {
        status: 'failed',
        durationMs: finishedAt - startedAt,
        finishedAt: new Date(finishedAt).toISOString(),
      };
      savePersistedState(persistedState);
      const snap = await buildSnapshot();
      return {
        isError: true,
        content: [{ type: 'text', text: 'Secret scanner blocked GitHub Sync.' }],
        structuredContent: snap,
      };
    }
  }

  const commandStr = String(stack.gates[def.gateKey] || '').trim();
  if (!commandStr) {
    const snap = await buildSnapshot();
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `No command configured for "${def.label}". Configure it in Settings (⚙) or .pipegravity.json.`,
        },
      ],
      structuredContent: snap,
    };
  }

  const gitBefore = def.prodProtected ? readGitSnapshot(ws) : null;
  let initialLog = `$ ${commandStr}\n`;
  if (gitBefore && (gitBefore.dirtyCount > 0 || gitBefore.aheadCount > 0)) {
    initialLog =
      `[WARNING] Production deploy started with ${gitBefore.dirtyCount} uncommitted file(s) and ${gitBefore.aheadCount} unpushed commit(s).\n` +
      initialLog;
  }

  currentRun = {
    runId,
    step: stepName,
    label: def.label,
    command: commandStr,
    status: 'running',
    startedAt,
    logTail: initialLog,
  };
  stepsMap[def.recordKey] = { status: 'running' };

  const extraEnv = {};
  if (stepName === 'git_sync' && commitMessage) {
    extraEnv.GIT_SYNC_MESSAGE = String(commitMessage).trim().slice(0, 200);
  }

  const child = spawnShellCommand(commandStr, {
    cwd: ws,
    extraEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  activeChild = child;

  const appendOutput = (chunk) => {
    if (!currentRun || currentRun.runId !== runId) return;
    currentRun.logTail = (currentRun.logTail + stripAnsi(chunk)).slice(-28000);
  };

  child.stdout?.on('data', appendOutput);
  child.stderr?.on('data', appendOutput);

  child.on('error', (err) => {
    if (!currentRun || currentRun.runId !== runId) return;
    const finishedAt = Date.now();
    currentRun.status = 'failed';
    currentRun.finishedAt = finishedAt;
    currentRun.exitCode = 1;
    currentRun.logTail = `${currentRun.logTail}\nProcess error: ${err.message}\n`.slice(
      -28000,
    );
    stepsMap[def.recordKey] = {
      status: 'failed',
      durationMs: finishedAt - startedAt,
      finishedAt: new Date(finishedAt).toISOString(),
    };
    savePersistedState(persistedState);
    activeChild = null;
  });

  child.on('close', (code, signal) => {
    if (!currentRun || currentRun.runId !== runId) return;
    const finishedAt = Date.now();
    const cancelled = currentRun.status === 'cancelled' || signal === 'SIGTERM';
    const nextStatus = cancelled ? 'cancelled' : code === 0 ? 'passed' : 'failed';
    currentRun.status = nextStatus;
    currentRun.finishedAt = finishedAt;
    currentRun.exitCode = code;
    currentRun.logTail = `${currentRun.logTail}\n[${nextStatus.toUpperCase()} · exit ${
      code ?? signal ?? 0
    } · ${((finishedAt - startedAt) / 1000).toFixed(1)}s]\n`.slice(-28000);
    stepsMap[def.recordKey] = {
      status: nextStatus,
      durationMs: finishedAt - startedAt,
      finishedAt: new Date(finishedAt).toISOString(),
    };
    savePersistedState(persistedState);
    activeChild = null;
  });

  const snap = await buildSnapshot();
  return {
    isError: false,
    content: [{ type: 'text', text: `Started ${def.label}: ${commandStr}` }],
    structuredContent: snap,
  };
}

async function handleCancelRun() {
  if (activeChild && currentRun && currentRun.status === 'running') {
    currentRun.status = 'cancelled';
    killProcessTree(activeChild);
    activeChild = null;
  }
  const snap = await buildSnapshot();
  return {
    isError: false,
    content: [{ type: 'text', text: 'Stopped active pipeline run.' }],
    structuredContent: snap,
  };
}

async function handleToolCall(name, args = {}) {
  if (name === 'open_pipegravity') {
    if (typeof args.workspacePath === 'string' && isValidDirectory(args.workspacePath)) {
      explicitWorkspace = path.resolve(args.workspacePath);
      recordWorkspaceVisit(explicitWorkspace);
      savePersistedState(persistedState);
    }
    const snap = await buildSnapshot({
      initialTab: typeof args.initialTab === 'string' ? args.initialTab : undefined,
    });
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `PipeGravity ready for ${snap.stack.projectName} (${snap.stack.framework}, branch ${snap.git.branch}, ${
            snap.git.dirtyCount > 0 ? `${snap.git.dirtyCount} uncommitted files` : 'clean tree'
          }, preview ${snap.preview.running ? `live on ${snap.preview.bridgeUrl}` : `target port ${snap.preview.devPort}`}).`,
        },
      ],
      structuredContent: snap,
    };
  }

  if (name === 'app_get_status') {
    const snap = await buildSnapshot();
    return {
      isError: false,
      content: [{ type: 'text', text: `Status for ${snap.workspace}` }],
      structuredContent: snap,
    };
  }

  if (name === 'app_set_workspace') {
    const candidate = String(args.workspacePath || '').trim();
    if (!isValidDirectory(candidate)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Directory does not exist: ${candidate}` }],
      };
    }
    explicitWorkspace = path.resolve(candidate);
    recordWorkspaceVisit(explicitWorkspace);
    savePersistedState(persistedState);
    const snap = await buildSnapshot();
    return {
      isError: false,
      content: [{ type: 'text', text: `Switched workspace to ${explicitWorkspace}` }],
      structuredContent: snap,
    };
  }

  if (name === 'app_toggle_preview') {
    return handleTogglePreview(String(args.action || 'start'));
  }

  if (name === 'app_run_step') {
    return handleRunStep(
      String(args.step || ''),
      Boolean(args.confirmProd),
      args.commitMessage,
    );
  }

  if (name === 'app_cancel_run') {
    return handleCancelRun();
  }

  if (name === 'app_create_draft_pr') {
    const ws = getActiveWorkspace();
    const pr = createBranchAndDraftPr(ws, args);
    const snap = await buildSnapshot({ draftPrResult: pr });
    return {
      isError: !pr.ok,
      content: [
        {
          type: 'text',
          text: pr.ok ? `Draft PR created: ${pr.prUrl}` : `Draft PR failed: ${pr.error}`,
        },
      ],
      structuredContent: snap,
    };
  }

  if (name === 'app_list_checkpoints') {
    const ws = getActiveWorkspace();
    const rawList = listCheckpoints(ws, args.limit ?? 15);
    const checkpoints = rawList.map((cp) => ({
      ...cp,
      fileItems: cp.files.slice(0, 30).map((f) => ({
        file: f,
        fileUri: pathToFileUri(path.join(ws, f)),
      })),
    }));
    return {
      isError: false,
      content: [{ type: 'text', text: `Loaded ${checkpoints.length} checkpoint(s).` }],
      structuredContent: { workspace: ws, checkpoints },
    };
  }

  if (name === 'app_save_checkpoint') {
    const ws = getActiveWorkspace();
    const res = saveCheckpoint(ws, args.message);
    const snap = await buildSnapshot({ checkpointResult: res });
    return {
      isError: !res.ok,
      content: [
        {
          type: 'text',
          text: res.ok ? `Saved checkpoint ${res.shortHash}` : res.error,
        },
      ],
      structuredContent: snap,
    };
  }

  if (name === 'app_restore_checkpoint') {
    const ws = getActiveWorkspace();
    const res = restoreCheckpoint(ws, args.commitHash, {
      mode: args.mode || 'restore',
      confirmed: Boolean(args.confirmed),
    });
    const snap = await buildSnapshot({ restoreResult: res });
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: res.ok ? res.message : res.error }],
      structuredContent: snap,
    };
  }

  if (name === 'app_env_doctor') {
    const ws = getActiveWorkspace();
    const report = runEnvDoctor(ws);
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `Env Doctor: ${report.configuredCount}/${report.requiredCount} keys configured.`,
        },
      ],
      structuredContent: { workspace: ws, envDoctor: report },
    };
  }

  if (name === 'app_save_settings') {
    const ws = getActiveWorkspace();
    const nextOverrides = {
      projectName: args.projectName,
      devCommand: args.devCommand,
      devPort: args.devPort,
      stageUrl: args.stageUrl,
      prodUrl: args.prodUrl,
      gates: {
        ...(getWorkspaceOverrides(ws).gates || {}),
        ...(args.gates || {}),
      },
    };
    persistedState.workspaceOverrides[ws] = nextOverrides;
    savePersistedState(persistedState);

    let exportedPath = null;
    if (args.exportToRepo === true) {
      const mergedStack = detectWorkspaceStack(ws, nextOverrides);
      exportedPath = writeProjectConfigFile(ws, mergedStack);
    }

    const snap = await buildSnapshot({ exportedConfigPath: exportedPath });
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: exportedPath
            ? `Saved settings and exported ${exportedPath}`
            : 'Saved workspace settings.',
        },
      ],
      structuredContent: snap,
    };
  }

  return {
    isError: true,
    content: [{ type: 'text', text: `Unknown tool: ${name}` }],
  };
}

function sendJsonRpc(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function requestClientRoots() {
  if (!clientSupportsRoots) return;
  const reqId = `pg-roots-${rpcReqSeq++}`;
  pendingClientRequests.set(reqId, 'roots/list');
  sendJsonRpc({
    jsonrpc: '2.0',
    id: reqId,
    method: 'roots/list',
    params: {},
  });
}

function handleClientResponse(msg) {
  const reqMethod = pendingClientRequests.get(msg.id);
  if (!reqMethod) return;
  pendingClientRequests.delete(msg.id);

  if (reqMethod === 'roots/list' && Array.isArray(msg.result?.roots)) {
    const resolvedRoots = [];
    for (const r of msg.result.roots) {
      if (r && typeof r.uri === 'string') {
        const fsPath = fileUriToPath(r.uri);
        if (fsPath && isValidDirectory(fsPath)) {
          resolvedRoots.push(path.resolve(fsPath));
        }
      }
    }
    if (resolvedRoots.length > 0) {
      mcpRoots = resolvedRoots;
      if (!explicitWorkspace) {
        recordWorkspaceVisit(resolvedRoots[0]);
        savePersistedState(persistedState);
      }
    }
  }
}

async function onJsonRpcLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed || !trimmed.startsWith('{')) return;

  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Handle response to server-initiated request (e.g., roots/list)
  if (msg.id !== undefined && msg.method === undefined && ('result' in msg || 'error' in msg)) {
    handleClientResponse(msg);
    return;
  }

  // Handle incoming notifications (no id)
  if (msg.id === undefined || msg.id === null) {
    if (msg.method === 'notifications/initialized') {
      requestClientRoots();
    } else if (msg.method === 'notifications/roots/list_changed') {
      requestClientRoots();
    }
    return;
  }

  const { id, method, params } = msg;

  try {
    if (method === 'initialize') {
      const clientProto = String(params?.protocolVersion ?? '2025-06-18');
      const negotiated = /^\d{4}-\d{2}-\d{2}$/.test(clientProto)
        ? clientProto
        : '2025-06-18';
      clientSupportsRoots = Boolean(params?.capabilities?.roots);

      await ensureBridgeProxy();

      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: 'pipegravity',
            version: SERVER_VERSION,
          },
        },
      });
      return;
    }

    if (method === 'ping') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments ?? {});
      sendJsonRpc({ jsonrpc: '2.0', id, result });
      return;
    }

    if (method === 'resources/list') {
      await ensureBridgeProxy();
      const ws = getActiveWorkspace();
      const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: APP_URI,
              name: 'PipeGravity',
              description:
                'Lovable-style split-screen HMR live preview, element inspector, error fixer, checkpoints, env doctor, and 5-gate release pipeline for Google Antigravity.',
              mimeType: 'text/html;profile=mcp-app',
              _meta: buildResourceMeta(stack.devPort),
            },
          ],
        },
      });
      return;
    }

    if (method === 'resources/read') {
      const uri = String(params?.uri || '');
      if (uri !== APP_URI) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri}` },
        });
        return;
      }
      await ensureBridgeProxy();
      const ws = getActiveWorkspace();
      const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
      const htmlPath = resolveUiHtmlPath();
      const html = fs.readFileSync(htmlPath, 'utf8');
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: APP_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: buildResourceMeta(stack.devPort),
            },
          ],
        },
      });
      return;
    }

    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [
          {
            type: 'text',
            text: `PipeGravity server error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      },
    });
  }
}

function cleanupAndExit() {
  if (activeChild) {
    killProcessTree(activeChild);
    activeChild = null;
  }
  if (previewChild) {
    killProcessTree(previewChild);
    previewChild = null;
  }
  if (bridgeProxy) {
    void bridgeProxy.close();
    bridgeProxy = null;
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  void onJsonRpcLine(line);
});

rl.on('close', () => {
  cleanupAndExit();
  process.exit(0);
});

process.on('SIGINT', () => {
  cleanupAndExit();
  process.exit(0);
});

process.on('SIGTERM', () => {
  cleanupAndExit();
  process.exit(0);
});
