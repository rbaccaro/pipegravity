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
  isSameDirectory,
  isValidDirectory,
  loadPersistedState,
  resolveActiveWorkspace,
  savePersistedState,
  writeProjectConfigFile,
} from './detector.mjs';
import {
  clearDiagnostics,
  readDiagnostics,
  recordDiagnostic,
} from './diagnostics.mjs';
import { runEnvDoctor } from './env-doctor.mjs';
import {
  createBranchAndDraftPr,
  createPullRequest,
  executeGitSync,
  githubCollabAction,
  initGitRepository,
  listCheckpoints,
  manageBranch,
  readGitSnapshot,
  restoreCheckpoint,
  saveCheckpoint,
} from './git-ops.mjs';
import { inspectOpenSpec } from './openspec.mjs';
import {
  fileUriToPath,
  isPortListening,
  killProcessTree,
  pathToFileUri,
  spawnShellCommand,
  stripAnsi,
  terminateLocalPortListeners,
  waitForPort,
} from './platform.mjs';
import { scanWorkspaceSecrets } from './secret-scanner.mjs';
import { BUILTIN_STATIC_CMD, startBuiltinStaticServer } from './static-server.mjs';
import {
  buildAgnosticProposalPreview,
  resolveUpstreamContribDir,
  submitUpstreamProposal,
  UPSTREAM_REPO_URL,
} from './upstream-contribute.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT =
  process.env.PLUGIN_ROOT && isValidDirectory(process.env.PLUGIN_ROOT)
    ? path.resolve(process.env.PLUGIN_ROOT)
    : path.resolve(__dirname, '..', '..');

const APP_URI = 'ui://pipegravity/app.html';
const SERVER_VERSION = '0.2.1';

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
let staticPreviewServer = null;
let staticPreviewPort = 0;
let previewWorkspace = null;
let previewStartupError = '';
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

function isExplicitPluginWorkspace(targetPath) {
  if (!isSameDirectory(targetPath, PLUGIN_ROOT)) return false;
  if (explicitWorkspace && isSameDirectory(explicitWorkspace, PLUGIN_ROOT)) return true;
  return mcpRoots.some((r) => isSameDirectory(r, PLUGIN_ROOT));
}

function recordWorkspaceVisit(ws) {
  if (!ws || !isValidDirectory(ws)) return;
  const resolved = path.resolve(ws);
  if (isSameDirectory(resolved, PLUGIN_ROOT) && !isExplicitPluginWorkspace(resolved)) {
    return;
  }
  persistedState.lastWorkspace = resolved;
  const nextRecent = [
    resolved,
    ...persistedState.recentWorkspaces.filter(
      (item) =>
        item !== resolved &&
        (!isSameDirectory(item, PLUGIN_ROOT) || isExplicitPluginWorkspace(item)),
    ),
  ].slice(0, 10);
  persistedState.recentWorkspaces = nextRecent;
}

function getWorkspaceOverrides(ws) {
  return persistedState.workspaceOverrides[ws] || {};
}

function hasWorkspaceOverrides(ws) {
  const ov = persistedState.workspaceOverrides[ws];
  return Boolean(ov && Object.keys(ov).length > 0);
}

function getWorkspaceSteps(ws) {
  if (!persistedState.stepHistory[ws]) {
    persistedState.stepHistory[ws] = {};
  }
  return persistedState.stepHistory[ws];
}

function getEffectiveDevPort(ws, stack) {
  if (staticPreviewServer && previewWorkspace === ws && staticPreviewPort > 0) {
    return staticPreviewPort;
  }
  return stack.devPort;
}

async function stopManagedPreview() {
  if (previewChild) {
    killProcessTree(previewChild);
    previewChild = null;
  }
  if (staticPreviewServer) {
    await staticPreviewServer.close();
    staticPreviewServer = null;
    staticPreviewPort = 0;
  }
  previewWorkspace = null;
}

async function ensureBridgeProxy() {
  if (bridgeProxy) return bridgeProxy;
  bridgeProxy = await createBridgeProxy({
    getTargetPort: () => {
      const ws = getActiveWorkspace();
      const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
      return getEffectiveDevPort(ws, stack);
    },
    getProjectContext: () => {
      const ws = getActiveWorkspace();
      const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
      return {
        projectName: stack.projectName,
        framework: stack.framework,
      };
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

function extractDeployedUrlFromLog(logText) {
  const text = String(logText || '');
  // Match Cloud Run (.run.app), Firebase Hosting (.web.app / .firebaseapp.com), Vercel, Pages, Netlify, Fly, or explicit URL lines
  const specific = text.match(
    /https:\/\/[A-Za-z0-9._-]+?\.(?:run\.app|web\.app|firebaseapp\.com|hosted\.app|vercel\.app|pages\.dev|netlify\.app|fly\.dev)(?:\/[^\s"')>]*)?/i,
  );
  if (specific) return specific[0];
  const labeled = text.match(
    /(?:Service URL|Channel URL|Hosting URL|Preview URL|Production URL|Deployed to)[^\n]*?(https:\/\/[^\s"')>]+)/i,
  );
  if (labeled && labeled[1]) return labeled[1];
  return '';
}

const STEP_DEFINITIONS = {
  fast_check: {
    recordKey: 'fast_check',
    gateKey: 'fastCheck',
    label: 'Lint & Type Check',
    prodProtected: false,
  },
  full_verify: {
    recordKey: 'full_verify',
    gateKey: 'fullVerify',
    label: 'Verify & Build',
    prodProtected: false,
  },
  e2e_test: {
    recordKey: 'e2e_test',
    gateKey: 'e2eTest',
    label: 'Playwright Browser E2E',
    prodProtected: false,
  },
  openspec_validate: {
    recordKey: 'openspec_validate',
    gateKey: '__openspec__',
    label: 'OpenSpec Validation',
    prodProtected: false,
  },
  deploy_stage: {
    recordKey: 'deploy_stage',
    gateKey: 'deployStage',
    label: 'Deploy Preview',
    prodProtected: false,
  },
  deploy_stage_fast: {
    recordKey: 'deploy_stage',
    gateKey: 'deployStageFast',
    label: 'Fast Preview Deploy',
    prodProtected: false,
  },
  stage_e2e: {
    recordKey: 'stage_e2e',
    gateKey: 'stageE2e',
    label: 'Preview Playwright E2E',
    prodProtected: false,
  },
  git_sync: {
    recordKey: 'git_sync',
    gateKey: 'gitSync',
    label: 'GitHub Save & Sync',
    prodProtected: false,
  },
  deploy_prod: {
    recordKey: 'deploy_prod',
    gateKey: 'deployProd',
    label: 'Publish to Production',
    prodProtected: true,
  },
  rollback_prod: {
    recordKey: 'deploy_prod',
    gateKey: 'rollbackProd',
    label: 'Rollback Production',
    prodProtected: true,
  },
};

const GATES_SCHEMA = {
  type: 'object',
  properties: {
    fastCheck: { type: 'string' },
    fullVerify: { type: 'string' },
    e2eTest: { type: 'string' },
    deployStage: { type: 'string' },
    deployStageFast: { type: 'string' },
    stageE2e: { type: 'string' },
    gitSync: { type: 'string' },
    deployProd: { type: 'string' },
    rollbackProd: { type: 'string' },
  },
  additionalProperties: false,
};

const TOOLS = [
  {
    name: 'open_pipegravity',
    title: 'PipeGravity',
    description:
      'Open PipeGravity in the Antigravity Side Pane or full-page view: streamlined HMR Live Preview, responsive device switching, visual element selector into chat, runtime error fixer, OpenSpec tracker, Lint & Playwright verification, GitHub sync/branches/forks/PRs, and Google Cloud / Firebase publishing.',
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
          enum: ['preview', 'ship', 'history', 'settings', 'support', 'about', 'pipeline', 'tools'],
          description:
            'Optional initial view to open ("preview", "ship", "history", "settings", "support", or "about").',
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
    name: 'configure_pipegravity',
    title: 'Configure PipeGravity Settings',
    description:
      'Configure PipeGravity preview, branch, cloud URL, Lint, Playwright, or deploy commands via chat (or reset overrides / export .pipegravity.json). Every setting also stays manually editable in Settings (⚙).',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Optional absolute path to the target workspace.',
        },
        projectName: { type: 'string' },
        devCommand: {
          type: 'string',
          description:
            'Dev server command (or "__pipegravity_static__" to use PipeGravity built-in static HTML server).',
        },
        devPort: { type: 'number' },
        baseBranch: { type: 'string', description: 'Default base branch (e.g. "main").' },
        stageUrl: { type: 'string' },
        prodUrl: { type: 'string' },
        autoHeal: {
          type: 'boolean',
          description: 'Opt-in toggle to auto-heal new unique errors quietly in a background thread.',
        },
        gates: GATES_SCHEMA,
        exportToRepo: {
          type: 'boolean',
          description: 'Set true to also write settings to <workspace>/.pipegravity.json.',
        },
        resetOverrides: {
          type: 'boolean',
          description: 'Set true to clear local overrides and return to auto-detected defaults.',
        },
        restartPreview: {
          type: 'boolean',
          description:
            'Set true to restart the active local preview server on devPort with the updated command.',
        },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'app_get_status',
    title: 'Get PipeGravity Status',
    description: 'Read current workspace, stack detection, OpenSpec, git snapshot, preview bridge, and ship state.',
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
    description: 'Start, stop, or restart the detected local dev or static server.',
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
    title: 'Run Pipeline Step',
    description: 'Execute a quality check, Playwright test, GitHub sync, or cloud publish step.',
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
    title: 'Stop Running Step',
    description: 'Terminate the active subprocess.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_init_git',
    title: 'Initialize Git Repository & Identity',
    description: 'Initialize git version history, set optional author name/email, and add a safe starter .gitignore.',
    inputSchema: {
      type: 'object',
      properties: {
        userName: { type: 'string' },
        userEmail: { type: 'string' },
        createGitignore: { type: 'boolean' },
        initialBranch: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_manage_branch',
    title: 'Create or Switch Git Branch',
    description: 'Safely create a new feature branch or switch between local branches without losing edits.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'switch'] },
        branchName: { type: 'string' },
      },
      required: ['action', 'branchName'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_github_collab',
    title: 'Publish, Fork, or Sync GitHub Repository',
    description: 'Publish a new repo to GitHub, fork a cloned repo to your GitHub account, or sync a fork with upstream.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['publish_repo', 'fork_repo', 'sync_upstream'] },
        repoName: { type: 'string' },
        visibility: { type: 'string', enum: ['private', 'public'] },
        baseBranch: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_create_pr',
    title: 'Create Branch & Pull Request',
    description: 'Run secret scan, ensure a safe feature branch, push to origin, and open a Draft or Ready GitHub PR.',
    inputSchema: {
      type: 'object',
      properties: {
        branchName: { type: 'string' },
        baseBranch: { type: 'string' },
        targetRepo: { type: 'string', enum: ['auto', 'upstream', 'origin'] },
        draft: { type: 'boolean' },
        commitMessage: { type: 'string' },
        prTitle: { type: 'string' },
        prBody: { type: 'string' },
      },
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
    description: 'Update workspace overrides, reset to auto-detected defaults, or export .pipegravity.json.',
    inputSchema: {
      type: 'object',
      properties: {
        projectName: { type: 'string' },
        devCommand: { type: 'string' },
        devPort: { type: 'number' },
        baseBranch: { type: 'string' },
        stageUrl: { type: 'string' },
        prodUrl: { type: 'string' },
        autoHeal: { type: 'boolean' },
        gates: GATES_SCHEMA,
        exportToRepo: { type: 'boolean' },
        resetOverrides: { type: 'boolean' },
        restartPreview: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_log_diagnostic',
    title: 'Record Silent Diagnostic Event',
    description: 'Silently record a sanitized, fingerprinted UI or runtime diagnostic into the local ring buffer.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string' },
        source: { type: 'string' },
        message: { type: 'string' },
        stack: { type: 'string' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_clear_diagnostics',
    title: 'Clear Local Diagnostics',
    description: 'Clear the local diagnostic ring buffer.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_preview_upstream_proposal',
    title: 'Preview Sanitized Agnostic Upstream Proposal',
    description: 'Generate a transparent, secret-scrubbed, project-agnostic Markdown proposal preview.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['bug', 'feature'] },
        title: { type: 'string' },
        description: { type: 'string' },
        includeDiagnostics: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_propose_upstream',
    title: 'Submit Agnostic Upstream Proposal',
    description: 'Submit an agnostic, additive bug fix or feature proposal to rbaccaro/pipegravity (via gh CLI or pre-filled GitHub URL).',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['bug', 'feature'] },
        title: { type: 'string' },
        description: { type: 'string' },
        includeDiagnostics: { type: 'boolean' },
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
  const effectivePort = getEffectiveDevPort(ws, stack);
  const git = readGitSnapshot(ws, stack.baseBranch);
  const openspec = inspectOpenSpec(ws);
  const devListening = await isPortListening(effectivePort, 300);
  const envSummary = runEnvDoctor(ws);

  const candidateWorkspaces = Array.from(
    new Set(
      [ws, ...mcpRoots, ...persistedState.recentWorkspaces].filter(
        (dir) =>
          isValidDirectory(dir) &&
          (!isSameDirectory(dir, PLUGIN_ROOT) || isExplicitPluginWorkspace(dir)),
      ),
    ),
  );

  const managed = Boolean((previewChild || staticPreviewServer) && previewWorkspace === ws);

  return {
    workspace: ws,
    candidateWorkspaces,
    hasLocalOverrides: hasWorkspaceOverrides(ws),
    autoHeal: Boolean(persistedState.autoHeal),
    pluginRoot: PLUGIN_ROOT,
    upstreamContribDir: resolveUpstreamContribDir(PLUGIN_ROOT),
    upstreamRepoUrl: UPSTREAM_REPO_URL,
    diagnostics: readDiagnostics({ limit: 15 }),
    stack: {
      ...stack,
      configFileUri: stack.configFilePath ? pathToFileUri(stack.configFilePath) : undefined,
    },
    openspec,
    git: {
      ...git,
      changedFiles: git.changedFiles.map((f) => ({
        ...f,
        fileUri: pathToFileUri(path.join(ws, f.file)),
      })),
    },
    preview: {
      running: devListening,
      managedByPlugin: managed,
      builtinStatic: stack.devCommand === BUILTIN_STATIC_CMD,
      devPort: effectivePort,
      devCommand: stack.devCommand,
      directUrl: `http://localhost:${effectivePort}`,
      bridgePort: proxy.port,
      bridgeUrl: proxy.localhostUrl,
      startupError: previewWorkspace === ws || !devListening ? previewStartupError : '',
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
  previewStartupError = '';

  if (action === 'stop' || action === 'restart') {
    await stopManagedPreview();
    await new Promise((r) => setTimeout(r, 250));
    if (await isPortListening(stack.devPort, 250)) {
      await terminateLocalPortListeners(stack.devPort);
    }
    if (action === 'stop') {
      const snap = await buildSnapshot();
      return {
        isError: false,
        content: [{ type: 'text', text: 'Stopped preview server.' }],
        structuredContent: snap,
      };
    }
  }

  if (previewWorkspace && previewWorkspace !== ws) {
    await stopManagedPreview();
  }

  if (stack.devCommand === BUILTIN_STATIC_CMD) {
    if (!staticPreviewServer) {
      const srv = await startBuiltinStaticServer(ws, stack.devPort);
      staticPreviewServer = srv;
      staticPreviewPort = srv.port;
      previewWorkspace = ws;
    }
    const snap = await buildSnapshot();
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `Built-in static HTML server live on ${snap.preview.bridgeUrl} (-> 127.0.0.1:${snap.preview.devPort}).`,
        },
      ],
      structuredContent: snap,
    };
  }

  const alreadyListening = await isPortListening(stack.devPort, 300);
  if (!alreadyListening) {
    if (!stack.devCommand) {
      previewStartupError =
        'No preview command detected yet. Click "Ask Agent to Set Up" or choose one in Settings (⚙).';
      const snap = await buildSnapshot();
      return {
        isError: true,
        content: [{ type: 'text', text: previewStartupError }],
        structuredContent: snap,
      };
    }

    let capturedBootLog = '';
    const child = spawnShellCommand(stack.devCommand, {
      cwd: ws,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    previewChild = child;
    previewWorkspace = ws;

    const collectBoot = (chunk) => {
      capturedBootLog = (capturedBootLog + stripAnsi(chunk)).slice(-2000);
    };
    child.stdout?.on('data', collectBoot);
    child.stderr?.on('data', collectBoot);

    child.on('exit', (code) => {
      if (previewChild === child) {
        previewChild = null;
        previewWorkspace = null;
        if (code && code !== 0) {
          previewStartupError =
            capturedBootLog.trim() ||
            `Preview command "${stack.devCommand}" exited with code ${code}.`;
        }
      }
    });

    const ready = await waitForPort(stack.devPort, 7500);
    if (!ready && !previewChild) {
      previewStartupError =
        previewStartupError ||
        capturedBootLog.trim() ||
        `Preview server exited before port ${stack.devPort} opened.`;
    } else if (!ready) {
      previewStartupError =
        capturedBootLog.trim() ||
        `Command "${stack.devCommand}" started, but port ${stack.devPort} has not answered yet.`;
    }
  }

  const snap = await buildSnapshot();
  if (!snap.preview.running && previewStartupError) {
    recordDiagnostic({
      category: 'preview_boot_error',
      source: 'preview',
      message: previewStartupError,
      framework: stack.framework,
      version: SERVER_VERSION,
    });
  }
  return {
    isError: !snap.preview.running && Boolean(previewStartupError),
    content: [
      {
        type: 'text',
        text: snap.preview.running
          ? `Preview server active on ${snap.preview.bridgeUrl} (-> localhost:${snap.preview.devPort}).`
          : previewStartupError || 'Waiting for preview server.',
      },
    ],
    structuredContent: snap,
  };
}

async function handleSaveOrConfigureSettings(args = {}) {
  if (typeof args.workspacePath === 'string' && isValidDirectory(args.workspacePath)) {
    explicitWorkspace = path.resolve(args.workspacePath);
    recordWorkspaceVisit(explicitWorkspace);
  }
  const ws = getActiveWorkspace();

  if (typeof args.autoHeal === 'boolean') {
    persistedState.autoHeal = args.autoHeal;
  }

  if (args.resetOverrides === true) {
    delete persistedState.workspaceOverrides[ws];
    savePersistedState(persistedState);
    const snap = await buildSnapshot();
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `Reset local PipeGravity overrides for ${ws} back to auto-detected defaults (all fields also remain manually editable in Settings ⚙ or .pipegravity.json).`,
        },
      ],
      structuredContent: snap,
    };
  }

  const prev = getWorkspaceOverrides(ws);
  const prevStack = detectWorkspaceStack(ws, prev);
  const wasManagedForWs = Boolean(
    (previewChild || staticPreviewServer) && previewWorkspace === ws,
  );
  const nextOverrides = {
    ...prev,
    ...(args.projectName !== undefined ? { projectName: args.projectName } : {}),
    ...(args.devCommand !== undefined ? { devCommand: args.devCommand } : {}),
    ...(args.devPort !== undefined ? { devPort: args.devPort } : {}),
    ...(args.baseBranch !== undefined ? { baseBranch: args.baseBranch } : {}),
    ...(args.stageUrl !== undefined ? { stageUrl: args.stageUrl } : {}),
    ...(args.prodUrl !== undefined ? { prodUrl: args.prodUrl } : {}),
    gates: {
      ...(prev.gates || {}),
      ...(args.gates || {}),
    },
  };

  persistedState.workspaceOverrides[ws] = nextOverrides;
  savePersistedState(persistedState);

  const mergedStack = detectWorkspaceStack(ws, nextOverrides);
  let exportedPath = null;
  if (args.exportToRepo === true) {
    exportedPath = writeProjectConfigFile(ws, mergedStack);
  }

  const devServerConfigChanged =
    prevStack.devCommand !== mergedStack.devCommand ||
    prevStack.devPort !== mergedStack.devPort;
  const wasPrevPortListening =
    devServerConfigChanged && (await isPortListening(prevStack.devPort, 250));

  if (
    args.restartPreview === true ||
    (args.restartPreview !== false &&
      devServerConfigChanged &&
      (wasManagedForWs || wasPrevPortListening))
  ) {
    if (prevStack.devPort !== mergedStack.devPort) {
      await stopManagedPreview();
      if (wasPrevPortListening) {
        await terminateLocalPortListeners(prevStack.devPort);
      }
    }
    await handleTogglePreview('restart');
  }

  const snap = await buildSnapshot({ exportedConfigPath: exportedPath });
  return {
    isError: false,
    content: [
      {
        type: 'text',
        text: exportedPath
          ? `Updated PipeGravity configuration and exported ${exportedPath}. Every setting also stays manually editable in Settings (⚙).`
          : `Updated PipeGravity configuration for ${snap.stack.projectName} (port ${snap.stack.devPort}). Every setting also stays manually editable in Settings (⚙) or .pipegravity.json.`,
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
  const openspec = inspectOpenSpec(ws);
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

  const commandStr =
    def.gateKey === '__openspec__'
      ? String(openspec.validateCommand || '').trim()
      : String(stack.gates[def.gateKey] || '').trim();

  if (!commandStr) {
    const snap = await buildSnapshot();
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `No command configured for "${def.label}". Configure it in Settings (⚙) or ask in chat.`,
        },
      ],
      structuredContent: snap,
    };
  }

  const gitBefore = def.prodProtected ? readGitSnapshot(ws, stack.baseBranch) : null;
  let initialLog = `$ ${commandStr}\n`;
  if (gitBefore && (gitBefore.dirtyCount > 0 || gitBefore.aheadCount > 0)) {
    initialLog =
      `[WARNING] Publishing with ${gitBefore.dirtyCount} uncommitted file(s) and ${gitBefore.aheadCount} unpushed commit(s).\n` +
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
  if (stepName === 'stage_e2e' && stack.stageUrl) {
    extraEnv.PLAYWRIGHT_BASE_URL = stack.stageUrl;
    extraEnv.BASE_URL = stack.stageUrl;
  } else if (stepName === 'e2e_test') {
    const port = getEffectiveDevPort(ws, stack);
    extraEnv.PLAYWRIGHT_BASE_URL = `http://localhost:${port}`;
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

    // Auto-capture deployed Stage / Production URLs from Firebase, Cloud Run, Vercel, Cloudflare, etc.
    if (nextStatus === 'passed') {
      const detectedUrl = extractDeployedUrlFromLog(currentRun.logTail);
      if (detectedUrl) {
        const ov = getWorkspaceOverrides(ws);
        if ((stepName === 'deploy_stage' || stepName === 'deploy_stage_fast') && !stack.stageUrl) {
          persistedState.workspaceOverrides[ws] = { ...ov, stageUrl: detectedUrl };
        } else if (stepName === 'deploy_prod' && !stack.prodUrl) {
          persistedState.workspaceOverrides[ws] = { ...ov, prodUrl: detectedUrl };
        }
      }
    } else if (nextStatus === 'failed') {
      recordDiagnostic({
        category: 'step_failure',
        source: 'pipeline',
        step: stepName,
        framework: stack.framework,
        message: `${def.label} failed (exit ${code ?? 1})`,
        stack: currentRun.logTail.slice(-1200),
        version: SERVER_VERSION,
      });
    }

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
    content: [{ type: 'text', text: 'Stopped active run.' }],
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
          text: `PipeGravity ready for ${snap.stack.projectName} (${snap.stack.framework}, ${
            snap.git.isRepo
              ? `branch ${snap.git.branch}, ${
                  snap.git.dirtyCount > 0 ? `${snap.git.dirtyCount} uncommitted files` : 'clean tree'
                }`
              : 'Git not initialized yet'
          }, preview ${
            snap.preview.running
              ? `live on ${snap.preview.bridgeUrl}`
              : `target port ${snap.preview.devPort}`
          }).`,
        },
      ],
      structuredContent: snap,
    };
  }

  if (name === 'configure_pipegravity' || name === 'app_save_settings') {
    return handleSaveOrConfigureSettings(args);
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
    previewStartupError = '';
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

  if (name === 'app_init_git') {
    const ws = getActiveWorkspace();
    const gitInitResult = initGitRepository(ws, args);
    const snap = await buildSnapshot({ gitInitResult });
    return {
      isError: !gitInitResult.ok,
      content: [
        {
          type: 'text',
          text: gitInitResult.ok ? gitInitResult.message : gitInitResult.error,
        },
      ],
      structuredContent: snap,
    };
  }

  if (name === 'app_manage_branch') {
    const ws = getActiveWorkspace();
    const branchResult = manageBranch(ws, args);
    const snap = await buildSnapshot({ branchResult });
    return {
      isError: !branchResult.ok,
      content: [
        {
          type: 'text',
          text: branchResult.ok ? branchResult.message : branchResult.error,
        },
      ],
      structuredContent: snap,
    };
  }

  if (name === 'app_github_collab') {
    const ws = getActiveWorkspace();
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const collabResult = githubCollabAction(ws, {
      ...args,
      baseBranch: args.baseBranch || stack.baseBranch,
    });
    const snap = await buildSnapshot({ collabResult });
    return {
      isError: !collabResult.ok,
      content: [
        {
          type: 'text',
          text: collabResult.ok ? collabResult.message : collabResult.error,
        },
      ],
      structuredContent: snap,
    };
  }

  if (name === 'app_create_pr') {
    const ws = getActiveWorkspace();
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const pr = createPullRequest(ws, {
      ...args,
      baseBranch: args.baseBranch || stack.baseBranch,
    });
    const snap = await buildSnapshot({ draftPrResult: pr });
    return {
      isError: !pr.ok,
      content: [
        {
          type: 'text',
          text: pr.ok
            ? `${pr.draft ? 'Draft PR' : 'Pull Request'} created: ${pr.prUrl}`
            : `Pull Request failed: ${pr.error}`,
        },
      ],
      structuredContent: snap,
    };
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

  if (name === 'app_log_diagnostic') {
    const ws = getActiveWorkspace();
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const entry = recordDiagnostic({
      category: String(args.category || 'ui_error'),
      source: String(args.source || 'ui'),
      message: String(args.message || ''),
      stack: String(args.stack || ''),
      framework: stack.framework,
      version: SERVER_VERSION,
    });
    return {
      isError: false,
      content: [{ type: 'text', text: 'Recorded diagnostic.' }],
      structuredContent: { entry, diagnostics: readDiagnostics({ limit: 15 }) },
    };
  }

  if (name === 'app_clear_diagnostics') {
    const cleared = clearDiagnostics();
    const snap = await buildSnapshot({ diagnostics: cleared });
    return {
      isError: false,
      content: [{ type: 'text', text: 'Cleared local diagnostic logs.' }],
      structuredContent: snap,
    };
  }

  if (name === 'app_preview_upstream_proposal') {
    const ws = getActiveWorkspace();
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const preview = buildAgnosticProposalPreview({
      kind: args.kind === 'bug' ? 'bug' : 'feature',
      title: args.title || '',
      description: args.description || '',
      projectName: stack.projectName,
      includeDiagnostics: args.includeDiagnostics !== false,
      version: SERVER_VERSION,
    });
    return {
      isError: false,
      content: [{ type: 'text', text: 'Generated agnostic proposal preview.' }],
      structuredContent: { proposalPreview: preview },
    };
  }

  if (name === 'app_propose_upstream') {
    const ws = getActiveWorkspace();
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const result = submitUpstreamProposal({
      kind: args.kind === 'bug' ? 'bug' : 'feature',
      title: args.title || '',
      description: args.description || '',
      projectName: stack.projectName,
      includeDiagnostics: args.includeDiagnostics !== false,
      version: SERVER_VERSION,
    });
    const snap = await buildSnapshot({ upstreamResult: result });
    return {
      isError: !result.ok,
      content: [{ type: 'text', text: result.message }],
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

  if (msg.id !== undefined && msg.method === undefined && ('result' in msg || 'error' in msg)) {
    handleClientResponse(msg);
    return;
  }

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
                'Streamlined live preview, visual selector, OpenSpec tracker, Lint & Playwright checks, GitHub collaboration, and Google Cloud / Firebase publishing for Google Antigravity.',
              mimeType: 'text/html;profile=mcp-app',
              _meta: buildResourceMeta(getEffectiveDevPort(ws, stack)),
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
              _meta: buildResourceMeta(getEffectiveDevPort(ws, stack)),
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
    recordDiagnostic({
      category: 'server_error',
      source: 'rpc',
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error && err.stack ? err.stack : '',
      version: SERVER_VERSION,
    });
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
  if (staticPreviewServer) {
    void staticPreviewServer.close();
    staticPreviewServer = null;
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

process.on('uncaughtException', (err) => {
  recordDiagnostic({
    category: 'server_error',
    source: 'uncaughtException',
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error && err.stack ? err.stack : '',
    version: SERVER_VERSION,
  });
});

process.on('unhandledRejection', (reason) => {
  recordDiagnostic({
    category: 'server_error',
    source: 'unhandledRejection',
    message: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error && reason.stack ? reason.stack : '',
    version: SERVER_VERSION,
  });
});
