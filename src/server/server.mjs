#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  loadProjectState,
  migrateProjectStateFile,
  saveProjectState,
} from './project-store.mjs';
import {
  CANDIDATE_BRIDGE_PORTS,
  createBridgeProxy,
} from '../proxy/bridge-proxy.mjs';
import {
  appendScriptFlag,
  browseDirectoryEntries,
  detectCrossWorkspaceCloudConflicts,
  detectSafeProjectsParentDir,
  detectSkipVerifySupport,
  detectWorkspaceStack,
  expandUserPath,
  healRenamedWorkspacePath,
  isAntigravityPluginRepo,
  isInstalledPluginCachePath,
  isSameDirectory,
  isUnboundWorkspaceDir,
  isValidDirectory,
  loadPersistedState,
  savePersistedState,
  writeProjectConfigFile,
} from './detector.mjs';
import {
  buildCloudStepEnv,
  cancelGcloudLogin,
  describeCloudRunServiceImage,
  createGcloudProject,
  getGcloudLoginStatus,
  listGcloudAccounts,
  listGcloudProjectResources,
  listGcloudProjects,
  revokeGcloudAccount,
  startGcloudLogin,
} from './cloud-integrations.mjs';
import {
  clearDiagnostics,
  isPluginErrorCategory,
  readDiagnostics,
  recordDiagnostic,
} from './diagnostics.mjs';
import { initEnvFromExample, runEnvDoctor } from './env-doctor.mjs';
import {
  cleanSquashMergedBranches,
  cancelGithubWebLogin,
  cloneGitRepository,
  createBranchAndDraftPr,
  createPullRequest,
  discardLocalBranch,
  discardLocalBranches,
  ensureEnvGitignored,
  executeGitSync,
  fetchGitRemotesAsync,
  getGithubWebLoginStatus,
  githubCollabAction,
  initGitRepository,
  listCheckpoints,
  listOpenPrBranches,
  listPrMetadata,
  logoutGithubAccount,
  manageBranch,
  manageGitRemote,
  mergeAndCleanupPr,
  postMergeAutoSync,
  readGitSnapshot,
  resolveGhAccountEnvStrict,
  resolveGhBin,
  restoreCheckpoint,
  saveCheckpoint,
  startGithubWebLogin,
  syncWorkspaceGithubNoreplyEmail,
} from './git-ops.mjs';
import { inspectAgentContext, scaffoldAgentContextWorkspace } from './agent-context.mjs';
import { buildPipegravityFourWorkflowPlan } from './gcloud-deploy.mjs';
import {
  buildCancelWorkflowRunArgs,
  buildCloudRunUpdateEnvArgs,
  buildRepoScopedWifPreview,
  buildUpdatePrBranchArgs,
  buildWorkflowFixInChatPrompt,
  classifyStaleMergedBranches,
  extractGhActionsRunId,
  findActiveWorkflowRun,
  isGcloudReauthError,
  isGhWorkflowDispatchCommand,
  mapGhDeployRunStatus,
  parseCloudRunServiceTrace,
  parseGhFailedRunLog,
  parseGhWorkflowRunCommand,
  parseMissingCloudRunEnvVar,
  resolveDeployWorkflowTarget,
  resolveWifLinkCardState,
  summarizeGhRunJobs,
  summarizeOpenPrs,
} from './connection-model.mjs';
import {
  buildDefaultCodeownersContent,
  evaluateGithubSecurityHygiene,
  inspectGithubHostingReadiness,
  mergeRulesetRequiredChecks,
  resolveHostingAuthStatus,
  buildDefaultProtectMainRuleset,
  buildDefaultRepoMergeSettingsPayload,
  buildPipegravityCiWorkflow,
  detectWorkspaceCiStack,
  writePipegravityCiWorkflow,
} from './ci-strategy.mjs';
import {
  classifyDeployWorkflowRun,
  computeReleasePipelineState,
  evaluateHeadCiReadiness,
  formatDeployRunHeaderLabel,
  resolveLastSuccessfulTargetRun,
  resolveWorkspaceRole,
} from './release-state-machine.mjs';
import {
  evaluateCommitChecksProof,
  evaluateWorkflowDispatchGate,
  evaluateWorkflowPreflight,
  isStageRunValidForHead,
  parseCombinedCommitStatus,
  parseCommitCheckRuns,
  parseGhCiStatus,
  parseMergedPrInfo,
  parseWorkflowRequiredEnv,
  verifySameContentProof,
} from './ci-scaffold.mjs';
import {
  buildChildEnv,
  buildPreviewCommandForPort,
  fileUriToPath,
  findWorkspacePreviewPort,
  inspectPortOwnership,
  isPortListening,
  killProcessTree,
  killProcessTreeAsync,
  openWorkspacePathInOs,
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
  submitUpstreamProposalAsync,
  UPSTREAM_REPO_URL,
} from './upstream-contribute.mjs';
import {
  checkForPluginUpdate,
  getCachedUpdateInfo,
  installLatestPluginUpdate,
} from './updater.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT =
  process.env.PLUGIN_ROOT && isValidDirectory(process.env.PLUGIN_ROOT)
    ? path.resolve(process.env.PLUGIN_ROOT)
    : path.resolve(__dirname, '..', '..');

const APP_URI = 'ui://pipegravity/app.html';
const SERVER_VERSION = (() => {
  try {
    const pkgPath = path.join(PLUGIN_ROOT, 'plugin.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // fallback below
  }
  return '0.9.1';
})();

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
const envDefaultWorkspace =
  process.env.PIPEGRAVITY_WORKSPACE && isValidDirectory(process.env.PIPEGRAVITY_WORKSPACE)
    ? path.resolve(process.env.PIPEGRAVITY_WORKSPACE)
    : null;
let mcpRoots = [];
let clientSupportsRoots = false;
let rpcReqSeq = 1;
const pendingClientRequests = new Map();
const pendingRootsWaiters = new Map();
/** @type {Map<string, ReturnType<typeof loadProjectState>>} */
const projectStateCache = new Map();

/**
 * Strictly isolated per-workspace runtime state so multiple open Antigravity windows/projects
 * never share a preview proxy port, never overwrite each other's active workspace, and never
 * terminate another project's preview server or pipeline step.
 *
 * @type {Map<string, {
 *   workspace: string,
 *   bridgeProxy: Awaited<ReturnType<typeof createBridgeProxy>> | null,
 *   bridgeProxyPromise: Promise<Awaited<ReturnType<typeof createBridgeProxy>>> | null,
 *   previewChild: ReturnType<typeof spawnShellCommand> | null,
 *   staticPreviewServer: Awaited<ReturnType<typeof startBuiltinStaticServer>> | null,
 *   staticPreviewPort: number,
 *   previewStartupError: string,
 *   activeChild: ReturnType<typeof spawnShellCommand> | null,
 *   currentRun: Record<string, any> | null,
 * }>}
 */
const workspaceSessions = new Map();

function canonicalWorkspacePath(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function getOrCreateWorkspaceSession(ws) {
  const key = canonicalWorkspacePath(ws);
  let session = workspaceSessions.get(key);
  if (!session) {
    session = {
      workspace: key,
      bridgeProxy: null,
      bridgeProxyPromise: null,
      previewChild: null,
      assignedDevPort: 0,
      staticPreviewServer: null,
      staticPreviewPort: 0,
      previewStartupError: '',
      userStoppedPreview: false,
      previewStarting: false,
      activeChild: null,
      activeAbortController: null,
      currentRun: null,
    };
    workspaceSessions.set(key, session);
  }
  return session;
}

function getProjectState(ws) {
  const key = canonicalWorkspacePath(ws);
  let state = projectStateCache.get(key);
  if (!state) {
    state = loadProjectState(key, persistedState);
    projectStateCache.set(key, state);
  }
  return state;
}

function persistProjectState(ws, nextState) {
  const key = canonicalWorkspacePath(ws);
  const saved = saveProjectState(key, nextState);
  projectStateCache.set(key, saved);
  return saved;
}

function isExplicitPluginWorkspace(targetPath, explicitArg = null) {
  if (!isSameDirectory(targetPath, PLUGIN_ROOT) && !isAntigravityPluginRepo(targetPath)) {
    return false;
  }
  if (explicitArg && isSameDirectory(explicitArg, targetPath)) return true;
  if (envDefaultWorkspace && isSameDirectory(envDefaultWorkspace, targetPath)) return true;
  return mcpRoots.some((r) => isSameDirectory(r, targetPath));
}

function recordWorkspaceVisit(ws, explicitArg = null) {
  if (!ws || !isValidDirectory(ws) || isUnboundWorkspaceDir(ws)) return;
  const resolved = canonicalWorkspacePath(ws);
  if (
    isInstalledPluginCachePath(resolved) ||
    (isSameDirectory(resolved, PLUGIN_ROOT) && !isExplicitPluginWorkspace(resolved, explicitArg)) ||
    (isAntigravityPluginRepo(resolved) && !isExplicitPluginWorkspace(resolved, explicitArg))
  ) {
    return;
  }
  persistedState.lastWorkspace = resolved;
  const nextRecent = [
    resolved,
    ...persistedState.recentWorkspaces.filter((item) => {
      const canonItem = isValidDirectory(item) ? canonicalWorkspacePath(item) : item;
      return (
        canonItem !== resolved &&
        !isUnboundWorkspaceDir(canonItem) &&
        !isInstalledPluginCachePath(canonItem) &&
        !isAntigravityPluginRepo(canonItem) &&
        (!isSameDirectory(canonItem, PLUGIN_ROOT) ||
          isExplicitPluginWorkspace(canonItem, explicitArg))
      );
    }),
  ].slice(0, 10);
  persistedState.recentWorkspaces = nextRecent;
}

function collectCategorizedRoots() {
  const seen = new Set();
  const allValidRoots = [];
  const appRoots = [];
  for (const root of mcpRoots) {
    let targetRoot = root;
    if (!isValidDirectory(targetRoot)) {
      targetRoot = healRenamedWorkspacePath(targetRoot, persistedState) || '';
    }
    if (!targetRoot || !isValidDirectory(targetRoot) || isUnboundWorkspaceDir(targetRoot)) {
      continue;
    }
    const resolved = canonicalWorkspacePath(targetRoot);
    if (isInstalledPluginCachePath(resolved)) {
      continue;
    }
    if (!seen.has(resolved)) {
      seen.add(resolved);
      allValidRoots.push(resolved);
      if (!isAntigravityPluginRepo(resolved)) {
        appRoots.push(resolved);
      }
    }
  }
  return { appRoots, allValidRoots };
}

/**
 * Resolves the target workspace for a single RPC request with strict per-window isolation:
 * - Explicit `args.workspacePath` always wins (with `~` expansion + sibling folder-rename healing).
 * - NEVER falls back to another window's previously opened workspace (`lastFallbackWorkspace` removed!).
 * - When `args.workspacePath` is omitted (e.g. clicking `+ PipeGravity` in the Side Pane, which sends `{}`):
 *   - Prefers non-plugin app workspaces (`appRoots`): if exactly 1 app workspace is open, binds to it.
 *   - If 0 non-plugin app roots exist AND exactly 1 valid IDE workspace root is open, binds to it.
 *   - Otherwise returns `{ unbound: true, openIdeRoots }` so no window ever overrides another project.
 */
function resolveRequestWorkspaceInfo(args = {}, { passive = false } = {}) {
  const rawArg = expandUserPath(typeof args?.workspacePath === 'string' ? args.workspacePath : '');
  if (rawArg) {
    if (isValidDirectory(rawArg)) {
      if (isUnboundWorkspaceDir(rawArg)) {
        return {
          ws: canonicalWorkspacePath(os.homedir()),
          healedFrom: null,
          unbound: true,
          openIdeRoots: [],
        };
      }
      const resolved = canonicalWorkspacePath(rawArg);
      if (!passive) {
        recordWorkspaceVisit(resolved, resolved);
      }
      return { ws: resolved, healedFrom: null, unbound: false, openIdeRoots: [] };
    }
    const healed = healRenamedWorkspacePath(rawArg, persistedState);
    if (healed && isValidDirectory(healed) && !isUnboundWorkspaceDir(healed)) {
      const resolved = canonicalWorkspacePath(healed);
      migrateProjectStateFile(rawArg, resolved);
      projectStateCache.delete(resolved);
      if (!passive) {
        recordWorkspaceVisit(resolved, resolved);
      }
      return { ws: resolved, healedFrom: rawArg, unbound: false, openIdeRoots: [] };
    }
  }

  const { appRoots, allValidRoots } = collectCategorizedRoots();
  if (appRoots.length === 1) {
    const singleRoot = appRoots[0];
    if (!passive) {
      recordWorkspaceVisit(singleRoot, singleRoot);
    }
    return {
      ws: singleRoot,
      healedFrom: null,
      unbound: false,
      openIdeRoots: appRoots,
    };
  }

  if (appRoots.length > 1) {
    return {
      ws: canonicalWorkspacePath(os.homedir()),
      healedFrom: null,
      unbound: true,
      openIdeRoots: appRoots,
    };
  }

  if (allValidRoots.length === 1) {
    const onlyRoot = allValidRoots[0];
    return {
      ws: onlyRoot,
      healedFrom: null,
      unbound: false,
      openIdeRoots: allValidRoots,
    };
  }

  if (
    envDefaultWorkspace &&
    isValidDirectory(envDefaultWorkspace) &&
    !isUnboundWorkspaceDir(envDefaultWorkspace)
  ) {
    const resolved = canonicalWorkspacePath(envDefaultWorkspace);
    if (!passive) recordWorkspaceVisit(resolved, resolved);
    return { ws: resolved, healedFrom: null, unbound: false, openIdeRoots: [] };
  }

  // Workspace-scoped hosts spawn the MCP server with cwd = active project root.
  // Accept process.cwd() ONLY if it is a real project directory (never homedir, /, or plugin cache).
  try {
    const cwd = canonicalWorkspacePath(process.cwd());
    if (
      isValidDirectory(cwd) &&
      !isUnboundWorkspaceDir(cwd) &&
      !isInstalledPluginCachePath(cwd) &&
      !isSameDirectory(cwd, PLUGIN_ROOT) &&
      !isAntigravityPluginRepo(cwd) &&
      [
        '.git',
        'package.json',
        'index.html',
        'pyproject.toml',
        'requirements.txt',
        'go.mod',
        'Cargo.toml',
        'Gemfile',
        'composer.json',
        'deno.json',
        'deno.jsonc',
        'hugo.toml',
        'config.toml',
      ].some((marker) => fs.existsSync(path.join(cwd, marker)))
    ) {
      if (!passive) recordWorkspaceVisit(cwd, cwd);
      return { ws: cwd, healedFrom: null, unbound: false, openIdeRoots: [] };
    }
  } catch {
    // ignore inaccessible cwd
  }

  return {
    ws: canonicalWorkspacePath(os.homedir()),
    healedFrom: null,
    unbound: true,
    openIdeRoots: appRoots,
  };
}

function resolveRequestWorkspace(args = {}, options = {}) {
  return resolveRequestWorkspaceInfo(args, options).ws;
}

const autoReportInFlightKeys = new Set();

/**
 * Opt-in only (OFF by default): automatically submits a fingerprint-deduplicated
 * sanitized GitHub issue for new plugin crashes when `persistedState.autoReportCrashes`
 * is explicitly enabled and `gh` CLI is signed in.
 */
function maybeAutoReportCrash(entry) {
  if (!persistedState.autoReportCrashes) return;
  if (!entry || !entry.fingerprint || !isPluginErrorCategory(entry.category)) return;
  const dedupeKey = `${SERVER_VERSION}:${entry.fingerprint}`;
  const alreadyReported = Array.isArray(persistedState.reportedCrashKeys)
    ? persistedState.reportedCrashKeys
    : [];
  if (alreadyReported.includes(dedupeKey) || autoReportInFlightKeys.has(dedupeKey)) {
    return;
  }
  autoReportInFlightKeys.add(dedupeKey);
  void submitUpstreamProposalAsync({
    kind: 'bug',
    title: `[Auto-Report][${entry.category}]: ${String(entry.message || 'Plugin runtime error').slice(0, 90)}`,
    description: `Automatically captured sanitized PipeGravity plugin error (opt-in enabled).\n\n- **Category**: \`${entry.category}\`\n- **Fingerprint**: \`${entry.fingerprint}\`\n- **Message**: ${entry.message}`,
    includeDiagnostics: true,
    fingerprint: entry.fingerprint,
    version: SERVER_VERSION,
  })
    .then((res) => {
      if (res?.ok && res.submittedVia === 'gh') {
        const nextKeys = [...alreadyReported, dedupeKey].slice(-100);
        persistedState.reportedCrashKeys = nextKeys;
        savePersistedState(persistedState);
      }
    })
    .catch(() => {
      // Never interrupt user workflow on auto-report network errors
    })
    .finally(() => {
      autoReportInFlightKeys.delete(dedupeKey);
    });
}

function getWorkspaceOverrides(ws) {
  return getProjectState(ws).overrides || {};
}

function hasWorkspaceOverrides(ws) {
  const ov = getProjectState(ws).overrides;
  return Boolean(ov && Object.keys(ov).length > 0);
}

function setWorkspaceOverrides(ws, nextOverrides) {
  const pState = getProjectState(ws);
  pState.overrides = nextOverrides && typeof nextOverrides === 'object' ? nextOverrides : {};
  persistProjectState(ws, pState);
  savePersistedState(persistedState);
  return pState.overrides;
}

function getWorkspaceAutoHeal(ws) {
  return Boolean(getProjectState(ws).autoHeal);
}

const STALE_TRACKED_KEYS = new Set([
  'fast_check',
  'full_verify',
  'e2e_test',
  'deploy_stage',
  'stage_e2e',
  'deploy_prod',
]);

function getWorkspaceStepsReadOnly(ws) {
  const raw = getProjectState(ws).stepHistory || {};
  const session = workspaceSessions.get(ws);
  const activeRun = session?.currentRun?.status === 'running' ? session.currentRun : null;
  const activeStep = activeRun?.step || '';
  const currentStamp = computeWorkspaceStamp(ws);
  const sanitized = {};
  for (const [key, rec] of Object.entries(raw)) {
    if (!rec) continue;
    if (rec.status === 'running') {
      const isActuallyRunning =
        Boolean(activeStep) &&
        (activeStep === key ||
          (key === 'deploy_stage' && activeStep === 'deploy_stage_fast') ||
          (key === 'deploy_prod' && activeStep === 'rollback_prod'));
      sanitized[key] = isActuallyRunning ? rec : { ...rec, status: 'idle' };
    } else if (
      rec.status === 'passed' &&
      STALE_TRACKED_KEYS.has(key) &&
      currentStamp &&
      (!rec.stamp || rec.stamp !== currentStamp)
    ) {
      sanitized[key] = { ...rec, status: 'stale' };
    } else {
      sanitized[key] = rec;
    }
  }
  return sanitized;
}

const DOWNSTREAM_STEPS = {
  fast_check: ['e2e_test', 'deploy_stage', 'stage_e2e', 'deploy_prod'],
  full_verify: ['e2e_test', 'deploy_stage', 'stage_e2e', 'deploy_prod'],
  e2e_test: ['deploy_stage', 'stage_e2e', 'deploy_prod'],
  deploy_stage: ['stage_e2e', 'deploy_prod'],
  deploy_stage_fast: ['stage_e2e', 'deploy_prod'],
  stage_e2e: ['deploy_prod'],
};

function setWorkspaceStepRecord(ws, key, record) {
  const pState = getProjectState(ws);
  pState.stepHistory = { ...(pState.stepHistory || {}), [key]: record };
  persistProjectState(ws, pState);
}

function invalidateDownstreamSteps(ws, stepName) {
  const downstream = DOWNSTREAM_STEPS[stepName];
  if (!downstream || downstream.length === 0) return;
  const pState = getProjectState(ws);
  const history = pState.stepHistory || {};
  let changed = false;
  const next = { ...history };
  for (const key of downstream) {
    const rec = next[key];
    if (rec && rec.status === 'passed') {
      next[key] = { ...rec, status: 'stale' };
      changed = true;
    }
  }
  if (changed) {
    pState.stepHistory = next;
    persistProjectState(ws, pState);
  }
}

function getEffectiveDevPort(session, stack) {
  if (session.staticPreviewServer && session.staticPreviewPort > 0) {
    return session.staticPreviewPort;
  }
  if (session.assignedDevPort > 0) {
    return session.assignedDevPort;
  }
  return stack.devPort;
}

async function stopManagedPreview(session) {
  if (session.previewChild) {
    const child = session.previewChild;
    session.previewChild = null;
    await killProcessTreeAsync(child, 2000);
  }
  session.assignedDevPort = 0;
  if (session.staticPreviewServer) {
    await session.staticPreviewServer.close();
    session.staticPreviewServer = null;
    session.staticPreviewPort = 0;
  }
}

async function ensureSessionBridgeProxy(ws) {
  const session = getOrCreateWorkspaceSession(ws);
  if (session.bridgeProxy) return session.bridgeProxy;
  if (session.bridgeProxyPromise) return session.bridgeProxyPromise;

  const claimedPorts = new Set();
  for (const s of workspaceSessions.values()) {
    if (s.bridgeProxy?.port) claimedPorts.add(s.bridgeProxy.port);
  }
  const availablePreferred = CANDIDATE_BRIDGE_PORTS.filter((p) => !claimedPorts.has(p));

  session.bridgeProxyPromise = createBridgeProxy({
    preferredPorts: availablePreferred.length > 0 ? availablePreferred : [0],
    onDiagnostic: (d) => {
      const entry = recordDiagnostic({ ...d, version: SERVER_VERSION });
      maybeAutoReportCrash(entry);
    },
    getTargetPort: () => {
      const stack = detectWorkspaceStack(session.workspace, getWorkspaceOverrides(session.workspace));
      return getEffectiveDevPort(session, stack);
    },
    getProjectContext: () => {
      const stack = detectWorkspaceStack(session.workspace, getWorkspaceOverrides(session.workspace));
      return {
        projectName: stack.projectName,
        framework: stack.framework,
        isPluginRepo: isAntigravityPluginRepo(session.workspace),
        userStopped: Boolean(session.userStoppedPreview),
        starting: Boolean(session.previewStarting || session.previewChild),
      };
    },
  }).then((proxy) => {
    session.bridgeProxy = proxy;
    return proxy;
  });

  return session.bridgeProxyPromise;
}

function buildResourceMeta(activeDevPort = 0) {
  const frameSet = new Set();
  const ports = new Set(CANDIDATE_BRIDGE_PORTS);
  if (activeDevPort > 0) ports.add(activeDevPort);

  for (const s of workspaceSessions.values()) {
    if (s.bridgeProxy?.port) ports.add(s.bridgeProxy.port);
    const st = detectWorkspaceStack(s.workspace, getWorkspaceOverrides(s.workspace));
    const devP = getEffectiveDevPort(s, st);
    if (devP > 0) ports.add(devP);
  }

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

const CLOUD_HOST_URL_RE =
  /https:\/\/[A-Za-z0-9._-]+?\.(?:run\.app|web\.app|firebaseapp\.com|hosted\.app|vercel\.app|pages\.dev|workers\.dev|netlify\.app|fly\.dev|up\.railway\.app|onrender\.com)(?:\/[^\s"')>]*)?/gi;

export function isCloudGeneratedUrl(urlStr) {
  if (!urlStr) return false;
  CLOUD_HOST_URL_RE.lastIndex = 0;
  return CLOUD_HOST_URL_RE.test(String(urlStr).trim());
}

export function extractDeployedUrlFromLog(logText) {
  const text = String(logText || '');
  // 1. Prefer explicitly labeled deployment URL lines (last match wins on republish/multi-step logs)
  const labeledRe =
    /(?:Service URL|Channel URL|Hosting URL|Preview URL|Production URL|Website Draft URL|Website URL|Deployed to|Visit your newly deployed)[^\n]*?(https:\/\/[^\s"')>]+)/gi;
  let lastLabeled = '';
  for (const m of text.matchAll(labeledRe)) {
    if (m[1]) lastLabeled = m[1].replace(/[.,;]+$/, '');
  }
  if (lastLabeled) return lastLabeled;

  // 2. Otherwise take the LAST matching cloud URL in the log (not the first)
  let lastCloud = '';
  for (const m of text.matchAll(CLOUD_HOST_URL_RE)) {
    if (m[0]) lastCloud = m[0].replace(/[.,;]+$/, '');
  }
  return lastCloud;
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

const CLOUD_CONFIG_SCHEMA = {
  type: 'object',
  description:
    'Per-workspace Google Cloud / Firebase identity and target (injected via child-process CLOUDSDK_* env vars only; never mutates global gcloud config).',
  properties: {
    provider: {
      type: 'string',
      description: 'Hosting provider identifier (e.g. "google-cloud-run", "firebase", "aws", "azure", "vercel", "netlify", "cloudflare", "custom").',
    },
    authPrincipal: {
      type: 'string',
      description: 'Optional non-secret OIDC deploy service account email or IAM role ARN.',
    },
    gcpAccount: {
      type: 'string',
      description: 'Workspace Google Cloud account email (e.g. "you@example.edu").',
    },
    gcpProjectId: {
      type: 'string',
      description: 'Workspace GCP / Firebase project ID.',
    },
    gcpRegion: {
      type: 'string',
      description: 'Workspace Cloud Run region (e.g. "us-west1").',
    },
    stageService: {
      type: 'string',
      description: 'Optional linked Cloud Run service name for Staging (preserves external custom domains).',
    },
    prodService: {
      type: 'string',
      description: 'Optional linked Cloud Run service name for Production (preserves external custom domains).',
    },
    linkedJobs: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional Cloud Run Job names owned by this workspace.',
    },
    linkedDatabases: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional logical databases owned by this workspace (e.g. sql:<instance>/<db> or firestore:<dbId>).',
    },
    linkedHostingSites: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional Firebase Hosting site IDs owned by this workspace.',
    },
  },
  additionalProperties: false,
};

const TOOLS = [
  {
    name: 'open_pipegravity',
    title: 'PipeGravity',
    description:
      'Open PipeGravity in the Antigravity Side Pane or full-page view: streamlined HMR Live Preview, responsive device switching, visual element selector into chat, runtime error fixer, Antigravity project context (AGENTS.md & .agents/), Lint & Playwright verification, GitHub sync/branches/forks/PRs, and Google Cloud / Firebase publishing.',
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
          enum: [
            'preview',
            'publish',
            'ship',
            'history',
            'settings',
            'general',
            'project',
            'github',
            'hosting',
            'cloud',
            'quality',
            'checks',
            'help',
            'support',
            'about',
            'pipeline',
            'tools',
          ],
          description:
            'Optional initial view to open ("preview", "publish", "history", "settings", "general", "github", "hosting", "quality", or "help").',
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
        githubAccount: {
          type: 'string',
          description:
            'Optional workspace-scoped GitHub CLI username (injected per child process via GH_TOKEN; never mutates global gh auth).',
        },
        githubGate: {
          type: 'string',
          enum: ['off', 'before_stage', 'before_prod'],
          description:
            'Optional policy to require a clean, pushed GitHub branch before Stage deploy or before Production promotion.',
        },
        stageUrl: { type: 'string' },
        prodUrl: { type: 'string' },
        cloud: CLOUD_CONFIG_SCHEMA,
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
    description: 'Read current workspace, stack detection, Antigravity project context, git snapshot, preview bridge, and ship state.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        passive: { type: 'boolean' },
      },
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
    name: 'app_create_project',
    title: 'Create New Project Folder',
    description:
      'Create and initialize a brand-new project folder when a chat has no folder open yet, asking the user for parentDir if no safe default parent directory exists.',
    inputSchema: {
      type: 'object',
      properties: {
        projectName: { type: 'string' },
        parentDir: { type: 'string' },
      },
      required: ['projectName'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_browse_folders',
    title: 'Browse Local Folders Visually',
    description:
      'Safely list visible subdirectories (names only, zero secret/file reads) so non-technical users can select or create a project folder visually.',
    inputSchema: {
      type: 'object',
      properties: {
        dirPath: { type: 'string' },
        workspacePath: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_clone_repo',
    title: 'Clone Git Repository',
    description:
      'Clone a Git repository URL (or owner/repo shorthand) into a chosen parent folder and auto-start preview.',
    inputSchema: {
      type: 'object',
      properties: {
        repoUrl: { type: 'string' },
        parentDir: { type: 'string' },
        folderName: { type: 'string' },
      },
      required: ['repoUrl'],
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
        workspacePath: { type: 'string' },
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
        workspacePath: { type: 'string' },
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
      properties: {
        workspacePath: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_create_gcloudignore',
    title: 'Create .gcloudignore',
    description: 'Creates a recommended .gcloudignore file if one does not already exist.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_run_format_fix',
    title: 'Run Prettier Format Fix',
    description: 'Runs the workspace Prettier format script to fix formatting-only failures.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
      },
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
        workspacePath: { type: 'string' },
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
        workspacePath: { type: 'string' },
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
    title: 'Connect, Disconnect, Publish, Fork, Fetch, Rebase, or Sync GitHub Repository',
    description:
      'Connect or disconnect the Git origin remote, publish a new repo to GitHub, fork a cloned repo, fetch remotes, rebase onto latest, fix .env .gitignore, or sync a fork with upstream.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        action: {
          type: 'string',
          enum: [
            'publish_repo',
            'fork_repo',
            'sync_upstream',
            'connect_remote',
            'disconnect_remote',
            'fetch_remotes',
            'rebase_latest',
            'fix_env_gitignore',
          ],
        },
        repoName: { type: 'string' },
        remoteUrl: { type: 'string' },
        remoteName: { type: 'string' },
        visibility: { type: 'string', enum: ['private', 'public'] },
        baseBranch: { type: 'string' },
        githubAccount: { type: 'string' },
        autoFastForward: { type: 'boolean' },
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
        workspacePath: { type: 'string' },
        branchName: { type: 'string' },
        baseBranch: { type: 'string' },
        targetRepo: { type: 'string', enum: ['auto', 'upstream', 'origin'] },
        draft: { type: 'boolean' },
        commitMessage: { type: 'string' },
        prTitle: { type: 'string' },
        prBody: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        assignee: { type: 'string' },
        milestone: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_list_pr_metadata',
    title: 'List PR Metadata Conventions',
    description: 'Read PR template, allowed labels from .github/labels.yml, open milestones, default assignee, and title check.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        baseBranch: { type: 'string' },
        title: { type: 'string' },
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
        workspacePath: { type: 'string' },
        branchName: { type: 'string' },
        commitMessage: { type: 'string' },
        prTitle: { type: 'string' },
        prBody: { type: 'string' },
        labels: { type: 'array', items: { type: 'string' } },
        assignee: { type: 'string' },
        milestone: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_trace_cloudrun_service',
    title: 'Trace Cloud Run Service Dependencies',
    description: 'Read-only metadata trace of a linked Cloud Run service (attached Cloud SQL instance, non-secret DB name, runtime SA, image tag). Never reads secret values.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        service: { type: 'string' },
        projectId: { type: 'string' },
        region: { type: 'string' },
      },
      required: ['service'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_set_cloudrun_env_var',
    title: 'Set Non-Secret Cloud Run Env Var',
    description: 'Updates a single NON-SECRET env var on a linked Cloud Run service using the workspace isolated gcloud account. Strictly rejects secret-like names (*_SECRET, *_PASSWORD, *_TOKEN, *_KEY, DATABASE_URL).',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        service: { type: 'string' },
        projectId: { type: 'string' },
        region: { type: 'string' },
        name: { type: 'string' },
        value: { type: 'string' },
      },
      required: ['name', 'value'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_check_wif_link_status',
    title: 'Check Keyless WIF Link Status',
    description: 'Reads existing GitHub Actions variables and secret NAMES only (never secret values) using the workspace pinned account, compares against the deploy workflow, and returns the 3-state WIF card status (unlinked / missing_secrets / linked).',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_apply_ci_strategy',
    title: 'Apply CI Strategy Workflow',
    description: 'Detects the workspace stack and writes the single managed .github/workflows/pr-validation.yml with pinned action SHAs and a final gate job. Never overwrites unrelated user workflows or hand-edited files.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        strategy: { type: 'string', enum: ['keep_existing', 'basic', 'standard', 'strict'] },
        selectedChecks: { type: 'array', items: { type: 'string' } },
        addons: {
          type: 'object',
          properties: {
            secretScan: { type: 'boolean' },
            depAudit: { type: 'boolean' },
          },
          additionalProperties: false,
        },
        dryRun: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_setup_repo_governance',
    title: 'Setup Default Ruleset & Workflows',
    description:
      'Requires an authenticated GitHub account with ADMIN or MAINTAIN permission. Applies squash-only merge settings with auto-delete on merge, creates/updates the default protect-main ruleset (strict up-to-date checks, Code Owner review, dismiss stale reviews), scaffolds .github/CODEOWNERS if missing, and writes ordered workflows 1-4 without overwriting hand edits.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        requiredCheckContexts: { type: 'array', items: { type: 'string' } },
        replaceRequiredChecks: { type: 'boolean' },
        writeWorkflows: { type: 'boolean' },
        writeCodeowners: { type: 'boolean' },
        squashOnly: { type: 'boolean' },
        disableAutoMerge: { type: 'boolean' },
        autoDeleteBranches: { type: 'boolean' },
        readOnlyActionsToken: { type: 'boolean' },
        blockPrApprovals: { type: 'boolean' },
        strictChecks: { type: 'boolean' },
        linearHistory: { type: 'boolean' },
        dismissStale: { type: 'boolean' },
        threadResolution: { type: 'boolean' },
        requireCodeOwnerReview: { type: 'boolean' },
        secretScanning: { type: 'boolean' },
        protectMainRuleset: { type: 'boolean' },
        applyOnlyProvided: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_inspect_gh_hosting_readiness',
    title: 'Inspect GitHub Hosting Readiness',
    description:
      'Read-only, zero-secret check comparing local .github/workflows/*.yml references (vars.*, secrets.*, environment: blocks, OIDC/WIF vs legacy static keys) against live GitHub variable, secret, and environment NAMES only.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_inspect_gh_security_hygiene',
    title: 'Inspect GitHub Security & Rulesets Hygiene',
    description:
      'Strictly read-only check of default-branch rulesets/protection, required status checks, merge & Actions token defaults, CODEOWNERS presence, and production environment protections. Gracefully degrades on HTTP 403 / non-admin permissions.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_ensure_gh_environments',
    title: 'Ensure GitHub Environments Exist',
    description:
      'Requires an authenticated GitHub account with ADMIN or MAINTAIN permission. Idempotently creates missing GitHub Environments (e.g. staging, production) so admins do not have to configure them manually in GitHub Settings.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        environments: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_get_ci_status',
    title: 'Get GitHub CI & Staging Run Status',
    description: 'Fail-closed check of PR CI checks and latest Staging/Production workflow runs bound to HEAD commit SHA.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_update_pr_branch',
    title: 'Update PR Branch With Base Branch',
    description: 'Calls `gh pr update-branch <number>` with the workspace pinned account when a PR is BEHIND base branch protection.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        prNumber: { type: 'string' },
      },
      required: ['prNumber'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_get_workflow_run_failure',
    title: 'Inspect Failed GitHub Actions Run',
    description: 'Fetches the exact failing job/step and error lines via `gh run view <id> --log-failed` (pinned account) and returns a structured Fix-in-Chat prompt with re-trigger instructions and safety boundaries.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        runId: { type: 'string' },
        workflowName: { type: 'string' },
        runUrl: { type: 'string' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_dispatch_workflow',
    title: 'Dispatch GitHub Deploy Workflow',
    description: 'Dispatch configured Staging or Production GitHub Actions workflow via `gh workflow run` using the configured ref only (enforces full 40-char SHA, green CI, preflight, confirmProd: true, and expectedSha for Production).',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        target: { type: 'string', enum: ['stage', 'prod'] },
        confirmProd: { type: 'boolean' },
        expectedSha: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_discard_local_branch',
    title: 'Discard Unmerged Local Branch(es)',
    description: 'Explicitly deletes unmerged local branch(es) (`git branch -D`) after user confirmation. Batch deletes require `confirmed: true`. Refuses protected, current, and worktree branches.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        branchName: { type: 'string' },
        branchNames: { type: 'array', items: { type: 'string' } },
        confirmed: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_sync_merged_branch',
    title: 'Post-Merge Auto-Sync',
    description: 'When the currently checked-out branch PR was merged on GitHub and the tree is clean, switches to baseBranch, runs git pull --ff-only && git fetch --prune, and deletes the merged local branch.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_merge_and_cleanup_pr',
    title: 'Merge PR & Safely Clean Up Merged Branches',
    description: 'Requires an open, non-draft PR with green checks on expectedHeadSha, merges with --squash --delete-branch --match-head-commit, and cleans up safely.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        prNumber: { type: 'string' },
        expectedHeadSha: { type: 'string' },
        skipMerge: { type: 'boolean' },
        readyIfDraft: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_github_login_web',
    title: 'Add GitHub Account (Browser)',
    description: 'Starts, polls, or cancels `gh auth login --web` (with `workflow` scope), returning the one-time device code and verification URL.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        action: { type: 'string', enum: ['start', 'status', 'cancel'] },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_logout_github_account',
    title: 'Remove GitHub Account From Machine',
    description: 'Signs a single GitHub account out of `gh` on this machine via `--user <login>` (never touches other accounts).',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        login: { type: 'string' },
      },
      required: ['login'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_clean_merged_branches',
    title: 'Clean Merged Local Branches',
    description: 'Safely deletes ONLY fully merged non-protected local branches (`git branch -d`). Never force-deletes unmerged branches.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        baseBranch: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_check_workflow_preflight',
    title: 'Check GitHub Actions Variables & Secrets (Names Only)',
    description: 'Checks that required vars.* and secrets.* referenced by a workflow exist via gh variable/secret list (names only — never values).',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        target: { type: 'string', enum: ['stage', 'prod'] },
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
        workspacePath: { type: 'string' },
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
        workspacePath: { type: 'string' },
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
        workspacePath: { type: 'string' },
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
      properties: {
        workspacePath: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_init_env',
    title: 'Create .env From Template',
    description: 'Safely copy .env.example / .env.sample / .env.template to .env when missing (zero secret values read).',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
      },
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
        workspacePath: { type: 'string' },
        newWorkspacePath: { type: 'string' },
        projectName: { type: 'string' },
        devCommand: { type: 'string' },
        devPort: { type: 'number' },
        baseBranch: { type: 'string' },
        githubAccount: { type: 'string' },
        githubGate: { type: 'string', enum: ['off', 'before_stage', 'before_prod'] },
        github: {
          type: 'object',
          properties: {
            account: { type: 'string' },
            baseBranch: { type: 'string' },
            prTemplate: { type: 'string' },
            requireConventionalTitle: { type: 'boolean' },
            ciStrategy: { type: 'string', enum: ['keep_existing', 'basic', 'standard', 'strict'] },
            pushEnv: { type: 'object', additionalProperties: { type: 'string' } },
          },
          additionalProperties: false,
        },
        workflows: {
          type: 'object',
          properties: {
            stage: {
              type: 'object',
              properties: {
                file: { type: 'string' },
                ref: { type: 'string' },
              },
              additionalProperties: false,
            },
            prod: {
              type: 'object',
              properties: {
                file: { type: 'string' },
                ref: { type: 'string' },
                requireConfirm: { type: 'boolean' },
              },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
        stageUrl: { type: 'string' },
        prodUrl: { type: 'string' },
        cloud: CLOUD_CONFIG_SCHEMA,
        autoHeal: { type: 'boolean' },
        autoReportCrashes: { type: 'boolean' },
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
    name: 'app_cloud_auth',
    title: 'Google Cloud Multi-Account Auth & Project Discovery',
    description:
      'List locally credentialed gcloud accounts, launch non-activating browser sign-in for a Google account, or list accessible GCP projects for a chosen account without mutating global gcloud config.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        action: {
          type: 'string',
          enum: [
            'list_accounts',
            'list_projects',
            'login',
            'login_status',
            'cancel_login',
            'revoke_account',
            'create_project',
          ],
        },
        account: {
          type: 'string',
          description: 'Optional Google account email for list_projects, create_project, or re-authenticating in login.',
        },
        loginId: {
          type: 'string',
          description: 'Optional background sign-in session ID when action is "login_status".',
        },
        projectId: {
          type: 'string',
          description: 'GCP project ID to create when action is "create_project".',
        },
        projectName: {
          type: 'string',
          description: 'Optional human-friendly display name when action is "create_project".',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_list_gcloud_resources',
    title: 'Discover Existing Google Cloud & Firebase Resources',
    description:
      'Read-only discovery of existing Cloud Run services (with custom domain mappings), Cloud Run jobs, Cloud SQL instances, and optional Firebase Hosting sites for a specific Google account and GCP project without mutating global gcloud or firebase config.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        account: { type: 'string' },
        projectId: { type: 'string' },
        region: { type: 'string' },
        forceRefresh: { type: 'boolean' },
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
        workspacePath: { type: 'string' },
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
      properties: {
        workspacePath: { type: 'string' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_open_in_os',
    title: 'Reveal Workspace Folder or Open Config File in OS',
    description:
      'Safely reveal the active workspace folder in Finder/Explorer or open an allowlisted workspace text/config file (.env, .pipegravity.json, markdown) in the system text editor without reading secret contents.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: { type: 'string' },
        mode: { type: 'string', enum: ['folder', 'file'] },
        fileUri: { type: 'string' },
      },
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
        workspacePath: { type: 'string' },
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
        workspacePath: { type: 'string' },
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
    name: 'app_check_update',
    title: 'Check for PipeGravity Plugin Update',
    description: 'Checks GitHub Releases (privacy-safe, zero telemetry) to see if a newer PipeGravity version is available.',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_update_plugin',
    title: 'Install Latest PipeGravity Update',
    description: 'Downloads the latest SHA-256-verified PipeGravity release archive and installs it cleanly into ~/.gemini/config/plugins/pipegravity.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    _meta: { ui: { visibility: ['app'] } },
  },
];

const openPrBranchesCache = new Map();

async function buildSnapshot(ws, extra = {}) {
  const isUnbound = Boolean(extra.unbound || isUnboundWorkspaceDir(ws));
  if (isUnbound) {
    const suggestedParentDir = detectSafeProjectsParentDir(persistedState);
    const openIdeProjects = Array.isArray(extra.openIdeRoots)
      ? extra.openIdeRoots.map((dir) => {
          const st = detectWorkspaceStack(dir, getWorkspaceOverrides(dir));
          return {
            workspace: dir,
            projectName: st.projectName,
            framework: st.framework,
          };
        })
      : [];
    const openSet = new Set(openIdeProjects.map((p) => p.workspace));
    const recentProjects = [];
    for (const rawDir of persistedState.recentWorkspaces || []) {
      if (!rawDir || !isValidDirectory(rawDir) || isUnboundWorkspaceDir(rawDir)) continue;
      const canon = canonicalWorkspacePath(rawDir);
      if (openSet.has(canon) || isInstalledPluginCachePath(canon)) continue;
      openSet.add(canon);
      const st = detectWorkspaceStack(canon, getWorkspaceOverrides(canon));
      recentProjects.push({
        workspace: canon,
        projectName: st.projectName,
        framework: st.framework,
      });
      if (recentProjects.length >= 4) break;
    }
    return {
      workspace: '',
      workspaceState: 'needs_project_folder',
      suggestedParentDir,
      openIdeProjects,
      recentProjects,
      isPluginRepo: false,
      candidateWorkspaces: [],
      candidateProjects: [],
      hasLocalOverrides: false,
      autoHeal: false,
      autoReportCrashes: Boolean(persistedState.autoReportCrashes),
      pluginRoot: PLUGIN_ROOT,
      upstreamContribDir: resolveUpstreamContribDir(PLUGIN_ROOT),
      upstreamRepoUrl: UPSTREAM_REPO_URL,
      diagnostics: readDiagnostics({ limit: 15, currentVersion: SERVER_VERSION }),
      stack: {
        projectName: 'New Project',
        framework: 'starter',
        packageManager: 'starter',
        hasConfigFile: false,
        devCommand: BUILTIN_STATIC_CMD,
        devPort: 4173,
        baseBranch: 'main',
        stageUrl: '',
        prodUrl: '',
        ecosystem: {
          linters: [],
          playwright: { configured: false, configFile: null, reportUri: null },
          unitTest: { configured: false, tool: null },
          cloud: {
            activeProvider: 'none',
            providerLabel: 'Not Connected',
            gcloud: { installed: false, projectId: '', hasCloudRunConfig: false },
            firebase: { configured: false, projectId: '', hasHosting: false, hasAppHosting: false },
            backends: [],
          },
        },
        gates: {
          fastCheck: '',
          fullVerify: '',
          e2eTest: '',
          deployStage: '',
          deployStageFast: '',
          stageE2e: '',
          gitSync: '',
          deployProd: '',
          rollbackProd: '',
        },
      },
      agentContext: {
        initialized: false,
        hasAgentsMd: false,
        agentsMdUri: '',
        hasGeminiMd: false,
        geminiMdUri: '',
        hasHooks: false,
        hooksUri: '',
        hooksRelPath: '',
        rules: [],
        skills: [],
        totalFiles: 0,
      },
      git: {
        isRepo: false,
        hasGitIdentity: true,
        gitUserName: '',
        gitUserEmail: '',
        branch: 'main',
        defaultBranch: 'main',
        localBranches: [],
        dirtyCount: 0,
        aheadCount: 0,
        behindCount: 0,
        headCommit: '',
        remoteUrl: '',
        remoteHostType: 'none',
        remoteWebUrl: '',
        remotePrUrl: '',
        upstreamUrl: '',
        isFork: false,
        ghInstalled: false,
        ghAuthenticated: false,
        ghLogin: '',
        changedFiles: [],
      },
      preview: {
        running: false,
        starting: false,
        userStopped: false,
        managedByPlugin: false,
        builtinStatic: true,
        devPort: 4173,
        devCommand: BUILTIN_STATIC_CMD,
        directUrl: '',
        bridgePort: 0,
        bridgeUrl: '',
        startupError: '',
      },
      envDoctor: {
        hasExample: false,
        exampleFile: null,
        exampleFileUri: null,
        envFilesFound: [],
        primaryEnvFileUri: null,
        scanSubdir: '',
        additionalEnvDirs: [],
        requiredCount: 0,
        configuredCount: 0,
        setCount: 0,
        missingKeys: [],
        emptyKeys: [],
        optionalEmptyKeys: [],
        extraKeys: [],
        healthy: true,
      },
      steps: {},
      currentRun: null,
      ...extra,
    };
  }

  const session = getOrCreateWorkspaceSession(ws);
  const proxy = await ensureSessionBridgeProxy(ws);
  const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
  const effectivePort = getEffectiveDevPort(session, stack);
  const git = readGitSnapshot(ws, stack.baseBranch);
  if (git.isRepo && git.remoteUrl && git.remoteHostType === 'github' && git.ghAuthenticated) {
    const cacheKey = `${ws}::${stack.githubAccount || ''}`;
    const cached = openPrBranchesCache.get(cacheKey);
    if (cached && Date.now() - cached.checkedAt < 20_000) {
      git.openPrBranches = cached.branches;
    } else {
      const branches = listOpenPrBranches(ws, { githubAccount: stack.githubAccount || '' });
      openPrBranchesCache.set(cacheKey, { checkedAt: Date.now(), branches });
      git.openPrBranches = branches;
    }
  } else {
    git.openPrBranches = [];
  }
  const agentContext = inspectAgentContext(ws);
  const ciStack = detectWorkspaceCiStack(ws);
  const managed = Boolean(session.previewChild || session.staticPreviewServer);
  const devListening = managed
    ? await isPortListening(effectivePort, 300)
    : (await inspectPortOwnership(effectivePort, ws, 300)).ownedByWorkspace;
  const envSummary = runEnvDoctor(ws);
  const pluginRepo = isAntigravityPluginRepo(ws);

  return {
    workspace: ws,
    workspaceState: 'bound',
    suggestedParentDir: detectSafeProjectsParentDir(persistedState),
    isPluginRepo: pluginRepo,
    // Strictly 1-window = 1-project: never expose other open projects inside a bound window!
    candidateWorkspaces: [ws],
    candidateProjects: [
      {
        workspace: ws,
        projectName: stack.projectName,
        framework: stack.framework,
      },
    ],
    hasLocalOverrides: hasWorkspaceOverrides(ws),
    autoHeal: getWorkspaceAutoHeal(ws),
    autoReportCrashes: Boolean(persistedState.autoReportCrashes),
    pluginRoot: PLUGIN_ROOT,
    upstreamContribDir: resolveUpstreamContribDir(PLUGIN_ROOT),
    upstreamRepoUrl: UPSTREAM_REPO_URL,
    updateInfo: getCachedUpdateInfo(SERVER_VERSION),
    diagnostics: readDiagnostics({ limit: 15, currentVersion: SERVER_VERSION }),
    stack: {
      ...stack,
      configFileUri: stack.configFilePath ? pathToFileUri(stack.configFilePath) : undefined,
    },
    ciStack,
    agentContext,
    git: {
      ...git,
      changedFiles: git.changedFiles.map((f) => ({
        ...f,
        fileUri: pathToFileUri(path.join(ws, f.file)),
      })),
    },
    preview: {
      running: devListening,
      starting: Boolean((session.previewStarting || session.previewChild) && !devListening),
      userStopped: Boolean(session.userStoppedPreview),
      managedByPlugin: managed,
      builtinStatic: stack.devCommand === BUILTIN_STATIC_CMD,
      devPort: effectivePort,
      devCommand: stack.devCommand,
      directUrl: `http://localhost:${effectivePort}`,
      bridgePort: proxy.port,
      bridgeUrl: proxy.localhostUrl,
      startupError: !devListening ? session.previewStartupError : '',
    },
    envDoctor: envSummary,
    cloudConflicts: detectCrossWorkspaceCloudConflicts(ws, stack, persistedState),
    autoSyncedMessage: (() => {
      const msg = session.pendingSyncToast || '';
      session.pendingSyncToast = '';
      return msg;
    })(),
    steps: getWorkspaceStepsReadOnly(ws),
    currentRun: session.currentRun ? { ...session.currentRun } : null,
    ...extra,
  };
}

const GIT_FETCH_THROTTLE_MS = 90_000;

function maybeScheduleBackgroundGitFetch(ws, stack, { force = false, autoFastForward = false } = {}) {
  if (!ws || !isValidDirectory(ws) || isUnboundWorkspaceDir(ws)) return;
  const session = getOrCreateWorkspaceSession(ws);
  const now = Date.now();
  if (!force && (session.gitFetchInFlight || now - (session.lastGitFetchAt || 0) < GIT_FETCH_THROTTLE_MS)) {
    return;
  }
  session.gitFetchInFlight = true;
  session.lastGitFetchAt = now;
  void fetchGitRemotesAsync(ws, {
    baseBranch: stack.baseBranch,
    githubAccount: stack.githubAccount,
    autoFastForward,
  })
    .then((res) => {
      if (res?.fastForwardedCommits > 0 && res.message) {
        session.pendingSyncToast = res.message;
      }
    })
    .catch(() => {
      // background fetch must never crash server
    })
    .finally(() => {
      session.gitFetchInFlight = false;
    });
}

function needsNodeModulesInstall(ws, stack) {
  if (!stack.devCommand || stack.devCommand === BUILTIN_STATIC_CMD) return false;
  if (!/^(?:npm|pnpm|yarn|bun|npx)\b/.test(stack.devCommand.trim())) return false;
  const pkgPath = path.join(ws, 'package.json');
  if (!fs.existsSync(pkgPath)) return false;

  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const depCount =
      Object.keys(pkg?.dependencies || {}).length +
      Object.keys(pkg?.devDependencies || {}).length;
    if (depCount === 0) return false;
  } catch {
    return false;
  }

  let cursor = ws;
  for (let depth = 0; depth < 3; depth += 1) {
    if (fs.existsSync(path.join(cursor, 'node_modules'))) {
      return false;
    }
    const parent = path.dirname(cursor);
    if (!parent || parent === cursor) break;
    cursor = parent;
  }
  return true;
}

async function handleTogglePreview(ws, action) {
  const session = getOrCreateWorkspaceSession(ws);
  const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
  session.previewStartupError = '';

  if (action === 'stop' || action === 'restart') {
    const portToStop = getEffectiveDevPort(session, stack);
    session.previewStarting = false;
    if (action === 'stop') {
      session.userStoppedPreview = true;
    } else {
      session.userStoppedPreview = false;
    }
    await stopManagedPreview(session);
    await new Promise((r) => setTimeout(r, 150));
    if (await isPortListening(portToStop, 200)) {
      await terminateLocalPortListeners(portToStop, 2000, { workspaceDir: ws });
    }
    if (action === 'stop') {
      const snap = await buildSnapshot(ws);
      return {
        isError: false,
        content: [{ type: 'text', text: 'Stopped preview server.' }],
        structuredContent: snap,
      };
    }
  } else {
    session.userStoppedPreview = false;
    if (session.previewStarting) {
      const snap = await buildSnapshot(ws);
      return {
        isError: false,
        content: [{ type: 'text', text: 'Preview server is starting…' }],
        structuredContent: snap,
      };
    }
  }

  if (stack.devCommand === BUILTIN_STATIC_CMD) {
    if (!session.staticPreviewServer) {
      const srv = await startBuiltinStaticServer(ws, stack.devPort, {
        onDiagnostic: (d) => {
          const entry = recordDiagnostic({ ...d, version: SERVER_VERSION });
          maybeAutoReportCrash(entry);
        },
      });
      session.staticPreviewServer = srv;
      session.staticPreviewPort = srv.port;
    }
    const snap = await buildSnapshot(ws);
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

  const portStatus = await inspectPortOwnership(stack.devPort, ws, 300);
  const ownedAndListening = portStatus.listening && portStatus.ownedByWorkspace;
  if (ownedAndListening) {
    session.assignedDevPort = 0;
  } else {
    if (!stack.devCommand) {
      session.previewStartupError =
        'No preview command detected yet. Click "Ask Agent to Set Up" or choose one in Settings (⚙).';
      const snap = await buildSnapshot(ws);
      return {
        isError: true,
        content: [{ type: 'text', text: session.previewStartupError }],
        structuredContent: snap,
      };
    }

    if (needsNodeModulesInstall(ws, stack)) {
      session.previewStartupError =
        'Project dependencies are not installed yet. Click "Ask Agent to Set Up" to install packages & launch Live Preview.';
      const snap = await buildSnapshot(ws);
      return {
        isError: true,
        content: [{ type: 'text', text: session.previewStartupError }],
        structuredContent: snap,
      };
    }

    let targetPort = stack.devPort;
    if (portStatus.listening && !portStatus.ownedByWorkspace) {
      const claimedDevPorts = new Set([stack.devPort]);
      for (const s of workspaceSessions.values()) {
        if (s.assignedDevPort > 0) claimedDevPorts.add(s.assignedDevPort);
        if (s.staticPreviewPort > 0) claimedDevPorts.add(s.staticPreviewPort);
      }
      targetPort = await findWorkspacePreviewPort(ws, claimedDevPorts);
      session.assignedDevPort = targetPort;
    } else {
      session.assignedDevPort = 0;
    }

    const { command: launchCmd, extraEnv } = buildPreviewCommandForPort(
      stack.devCommand,
      stack.framework,
      targetPort,
      stack.devPort,
    );

    session.previewStarting = true;
    try {
      let capturedBootLog = '';
      const child = spawnShellCommand(launchCmd, {
        cwd: ws,
        extraEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      session.previewChild = child;

      const collectBoot = (chunk) => {
        capturedBootLog = (capturedBootLog + stripAnsi(chunk)).slice(-2000);
      };
      child.stdout?.on('data', collectBoot);
      child.stderr?.on('data', collectBoot);

      child.on('exit', (code) => {
        if (session.previewChild === child) {
          session.previewChild = null;
          if (code && code !== 0) {
            session.previewStartupError =
              capturedBootLog.trim() ||
              `Preview command "${launchCmd}" exited with code ${code}.`;
          }
        }
      });

      const exitedEarly = new Promise((resolve) => {
        child.once('exit', () => setTimeout(() => resolve(false), 120));
      });
      const ready =
        (await Promise.race([waitForPort(targetPort, 7500), exitedEarly])) ||
        (await isPortListening(targetPort, 200));
      if (!ready && !session.previewChild) {
        session.previewStartupError =
          session.previewStartupError ||
          capturedBootLog.trim() ||
          `Preview server exited before port ${targetPort} opened.`;
      }
    } finally {
      session.previewStarting = false;
    }
  }

  const snap = await buildSnapshot(ws);
  if (!snap.preview.running && session.previewStartupError) {
    recordDiagnostic({
      category: 'preview_boot_error',
      source: 'preview',
      message: session.previewStartupError,
      framework: stack.framework,
      version: SERVER_VERSION,
    });
  }
  return {
    isError: !snap.preview.running && Boolean(session.previewStartupError),
    content: [
      {
        type: 'text',
        text: snap.preview.running
          ? `Preview server active on ${snap.preview.bridgeUrl} (-> localhost:${snap.preview.devPort}).`
          : session.previewStartupError || 'Waiting for preview server.',
      },
    ],
    structuredContent: snap,
  };
}

async function maybeAutoStartPreview(ws, { forceResetStop = false } = {}) {
  if (!ws || !isValidDirectory(ws) || isUnboundWorkspaceDir(ws) || isAntigravityPluginRepo(ws)) {
    return;
  }
  const session = getOrCreateWorkspaceSession(ws);
  if (forceResetStop) {
    session.userStoppedPreview = false;
    session.previewStartupError = '';
  }
  if (
    session.userStoppedPreview ||
    session.previewStarting ||
    session.previewChild ||
    session.staticPreviewServer
  ) {
    return;
  }

  const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
  if (!stack.devCommand) return;

  if (stack.devCommand === BUILTIN_STATIC_CMD) {
    await handleTogglePreview(ws, 'start');
    return;
  }

  const effectivePort = getEffectiveDevPort(session, stack);
  const owned = (await inspectPortOwnership(effectivePort, ws, 200)).ownedByWorkspace;
  if (owned) return;

  void handleTogglePreview(ws, 'start').catch(() => {});
  await new Promise((r) => setTimeout(r, 120));
}

async function handleSaveOrConfigureSettings(args = {}, { fromChat = false } = {}) {
  let targetWsArg = args;
  let switchedWorkspace = false;
  if (typeof args.newWorkspacePath === 'string' && args.newWorkspacePath.trim()) {
    const rawNew = args.newWorkspacePath.trim();
    const validNew = isValidDirectory(rawNew)
      ? canonicalWorkspacePath(rawNew)
      : healRenamedWorkspacePath(rawNew, persistedState);
    if (!validNew || !isValidDirectory(validNew)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Directory does not exist: ${rawNew}` }],
      };
    }
    const canonNew = canonicalWorkspacePath(validNew);
    switchedWorkspace = !args.workspacePath || !isSameDirectory(args.workspacePath, canonNew);
    targetWsArg = { ...args, workspacePath: canonNew };
  }

  const ws = resolveRequestWorkspace(targetWsArg, { passive: false });
  const session = getOrCreateWorkspaceSession(ws);
  if (fromChat || switchedWorkspace) {
    recordWorkspaceVisit(ws, ws);
  }

  const pState = getProjectState(ws);
  if (typeof args.autoHeal === 'boolean') {
    pState.autoHeal = args.autoHeal;
  }
  if (typeof args.autoReportCrashes === 'boolean') {
    persistedState.autoReportCrashes = args.autoReportCrashes;
    savePersistedState(persistedState);
  }

  if (args.resetOverrides === true) {
    pState.overrides = {};
    persistProjectState(ws, pState);
    delete persistedState.workspaceOverrides[ws];
    savePersistedState(persistedState);
    const snap = await buildSnapshot(ws);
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

  const prev = pState.overrides || {};
  const prevStack = detectWorkspaceStack(ws, prev);
  const wasManagedForWs = Boolean(session.previewChild || session.staticPreviewServer);
  const nextOverrides = {
    ...prev,
    ...(args.projectName !== undefined ? { projectName: args.projectName } : {}),
    ...(args.devCommand !== undefined ? { devCommand: args.devCommand } : {}),
    ...(args.devPort !== undefined ? { devPort: args.devPort } : {}),
    ...(args.baseBranch !== undefined ? { baseBranch: args.baseBranch } : {}),
    ...(args.githubAccount !== undefined
      ? { githubAccount: String(args.githubAccount).trim() }
      : {}),
    ...(args.github !== undefined && typeof args.github === 'object' && args.github !== null
      ? {
          github: {
            ...(prev.github || {}),
            ...(args.github.account !== undefined ? { account: String(args.github.account).trim() } : {}),
            ...(args.github.baseBranch !== undefined ? { baseBranch: String(args.github.baseBranch).trim() } : {}),
            ...(args.github.prTemplate !== undefined ? { prTemplate: String(args.github.prTemplate).trim() } : {}),
            ...(typeof args.github.requireConventionalTitle === 'boolean'
              ? { requireConventionalTitle: args.github.requireConventionalTitle }
              : {}),
            ...(typeof args.github.ciStrategy === 'string' &&
            ['keep_existing', 'basic', 'standard', 'strict'].includes(args.github.ciStrategy)
              ? { ciStrategy: args.github.ciStrategy }
              : {}),
            ...(args.github.pushEnv !== undefined && typeof args.github.pushEnv === 'object' && args.github.pushEnv !== null && !Array.isArray(args.github.pushEnv)
              ? { pushEnv: args.github.pushEnv }
              : {}),
          },
        }
      : {}),
    ...(args.workflows !== undefined && typeof args.workflows === 'object' && args.workflows !== null
      ? {
          workflows: {
            ...(prev.workflows || {}),
            ...(args.workflows.stage !== undefined
              ? {
                  stage: {
                    ...(prev.workflows?.stage || {}),
                    file: String(args.workflows.stage?.file || '').trim(),
                    ref: String(args.workflows.stage?.ref || '').trim(),
                  },
                }
              : {}),
            ...(args.workflows.prod !== undefined
              ? {
                  prod: {
                    ...(prev.workflows?.prod || {}),
                    file: String(args.workflows.prod?.file || '').trim(),
                    ref: String(args.workflows.prod?.ref || '').trim(),
                    requireConfirm: true,
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(args.githubGate !== undefined
      ? {
          githubGate:
            args.githubGate === 'before_stage' || args.githubGate === 'before_prod'
              ? args.githubGate
              : 'off',
        }
      : {}),
    ...(args.stageUrl !== undefined ? { stageUrl: args.stageUrl } : {}),
    ...(args.prodUrl !== undefined ? { prodUrl: args.prodUrl } : {}),
    ...(args.cloud !== undefined && typeof args.cloud === 'object' && args.cloud !== null
      ? {
          cloud: {
            ...(prev.cloud || {}),
            ...(args.cloud.provider !== undefined
              ? { provider: String(args.cloud.provider).trim() }
              : {}),
            ...(args.cloud.authPrincipal !== undefined
              ? { authPrincipal: String(args.cloud.authPrincipal).trim() }
              : {}),
            ...(args.cloud.gcpAccount !== undefined
              ? { gcpAccount: String(args.cloud.gcpAccount).trim() }
              : {}),
            ...(args.cloud.gcpProjectId !== undefined
              ? { gcpProjectId: String(args.cloud.gcpProjectId).trim() }
              : {}),
            ...(args.cloud.gcpRegion !== undefined
              ? { gcpRegion: String(args.cloud.gcpRegion).trim() }
              : {}),
            ...(args.cloud.stageService !== undefined
              ? { stageService: String(args.cloud.stageService).trim() }
              : {}),
            ...(args.cloud.prodService !== undefined
              ? { prodService: String(args.cloud.prodService).trim() }
              : {}),
            ...(Array.isArray(args.cloud.linkedJobs)
              ? { linkedJobs: args.cloud.linkedJobs.map((v) => String(v || '').trim()).filter(Boolean) }
              : {}),
            ...(Array.isArray(args.cloud.linkedDatabases)
              ? { linkedDatabases: args.cloud.linkedDatabases.map((v) => String(v || '').trim()).filter(Boolean) }
              : {}),
            ...(Array.isArray(args.cloud.linkedHostingSites)
              ? { linkedHostingSites: args.cloud.linkedHostingSites.map((v) => String(v || '').trim()).filter(Boolean) }
              : {}),
          },
        }
      : {}),
    gates: {
      ...(prev.gates || {}),
      ...(args.gates || {}),
    },
  };

  pState.overrides = nextOverrides;
  persistProjectState(ws, pState);
  savePersistedState(persistedState);

  if (args.githubAccount !== undefined && String(args.githubAccount).trim()) {
    // Sync repo-local git user.email to `<id>+<login>@users.noreply.github.com` (never touches global git config)
    syncWorkspaceGithubNoreplyEmail(ws, String(args.githubAccount).trim());
  }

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
      await stopManagedPreview(session);
      if (wasPrevPortListening) {
        await terminateLocalPortListeners(prevStack.devPort, 2000, { workspaceDir: ws });
      }
    }
    await handleTogglePreview(ws, 'restart');
  } else if (
    args.restartPreview !== false &&
    (switchedWorkspace || args.devCommand !== undefined || args.devPort !== undefined) &&
    mergedStack.devCommand
  ) {
    const effectivePort = getEffectiveDevPort(session, mergedStack);
    if (!(await isPortListening(effectivePort, 250))) {
      await maybeAutoStartPreview(ws, { forceResetStop: true });
    }
  }

  const snap = await buildSnapshot(ws, { exportedConfigPath: exportedPath });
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

async function handleRunStep(ws, stepName, confirmProd, commitMessage) {
  const session = getOrCreateWorkspaceSession(ws);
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

  if (session.currentRun && session.currentRun.status === 'running') {
    const snap = await buildSnapshot(ws);
    return {
      isError: false,
      content: [{ type: 'text', text: `A step is already running: ${session.currentRun.label}` }],
      structuredContent: snap,
    };
  }

  const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
  const startedAt = Date.now();
  const runId = `${stepName}-${startedAt}`;

  // Built-in GitHub Sync flow (upfront secret scan + non-blocking background execution)
  if (stepName === 'git_sync' && !stack.gates.gitSync) {
    const scan = scanWorkspaceSecrets(ws);
    if (!scan.ok) {
      const msg = scan.violations
        .map((v) => `  - ${v.file}${v.line ? `:${v.line}` : ''} [${v.rule}]: ${v.reason}`)
        .join('\n');
      const finishedAt = Date.now();
      session.currentRun = {
        runId,
        step: stepName,
        label: def.label,
        command: 'PipeGravity GitHub Sync (Secret Scan + Commit + Rebase + Push)',
        status: 'failed',
        startedAt,
        finishedAt,
        exitCode: 2,
        logTail: `[SECRET SCANNER BLOCKED SYNC]\n${msg}\n`,
      };
      setWorkspaceStepRecord(ws, def.recordKey, {
        status: 'failed',
        durationMs: finishedAt - startedAt,
        finishedAt: new Date(finishedAt).toISOString(),
      });
      const snap = await buildSnapshot(ws);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'GitHub Sync was blocked by the secret scanner.',
          },
        ],
        structuredContent: snap,
      };
    }

    session.currentRun = {
      runId,
      step: stepName,
      label: def.label,
      command: 'PipeGravity GitHub Sync (Secret Scan + Commit + Rebase + Push)',
      status: 'running',
      startedAt,
      logTail: '',
    };
    setWorkspaceStepRecord(ws, def.recordKey, { status: 'running' });
  invalidateDownstreamSteps(ws, stepName);

    const abortController = new AbortController();
    session.activeAbortController = abortController;

    void executeGitSync(
      ws,
      commitMessage,
      (chunk) => {
        if (session.currentRun && session.currentRun.runId === runId) {
          session.currentRun.logTail = (session.currentRun.logTail + chunk).slice(-28000);
        }
      },
      {
        signal: abortController.signal,
        githubAccount: stack.githubAccount || '',
        pushEnv: stack.github?.pushEnv || null,
        onChild: (child) => {
          session.activeChild = child;
        },
      },
    )
      .then((syncRes) => {
        if (session.activeAbortController === abortController) {
          session.activeAbortController = null;
        }
        session.activeChild = null;
        if (!session.currentRun || session.currentRun.runId !== runId) return;

        const finishedAt = Date.now();
        const wasCancelled =
          syncRes.cancelled ||
          abortController.signal.aborted ||
          session.currentRun.status === 'cancelled';
        const status = wasCancelled ? 'cancelled' : syncRes.ok ? 'passed' : 'failed';
        session.currentRun.status = status;
        session.currentRun.finishedAt = finishedAt;
        session.currentRun.exitCode = syncRes.exitCode;
        const elapsedMs = Math.max(0, finishedAt - startedAt);
        const elapsedLabel = elapsedMs < 100 ? '<0.1s' : `${(elapsedMs / 1000).toFixed(1)}s`;
        session.currentRun.logTail = `${session.currentRun.logTail}\n[${status.toUpperCase()} · ${elapsedLabel}]\n`.slice(
          -28000,
        );

        setWorkspaceStepRecord(ws, def.recordKey, {
          status,
          durationMs: finishedAt - startedAt,
          finishedAt: new Date(finishedAt).toISOString(),
        });
      })
      .catch((err) => {
        if (session.activeAbortController === abortController) {
          session.activeAbortController = null;
        }
        session.activeChild = null;
        if (!session.currentRun || session.currentRun.runId !== runId) return;

        const finishedAt = Date.now();
        session.currentRun.status = 'failed';
        session.currentRun.finishedAt = finishedAt;
        session.currentRun.exitCode = 1;
        session.currentRun.logTail = `${session.currentRun.logTail}\nSync error: ${
          err instanceof Error ? err.message : String(err)
        }\n`.slice(-28000);
        setWorkspaceStepRecord(ws, def.recordKey, {
          status: 'failed',
          durationMs: finishedAt - startedAt,
          finishedAt: new Date(finishedAt).toISOString(),
        });
      });

    const snap = await buildSnapshot(ws);
    return {
      isError: false,
      content: [{ type: 'text', text: 'Started GitHub Sync in background.' }],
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
      session.currentRun = {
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
      setWorkspaceStepRecord(ws, def.recordKey, {
        status: 'failed',
        durationMs: finishedAt - startedAt,
        finishedAt: new Date(finishedAt).toISOString(),
      });
      savePersistedState(persistedState);
      const snap = await buildSnapshot(ws);
      return {
        isError: true,
        content: [{ type: 'text', text: 'Secret scanner blocked GitHub Sync.' }],
        structuredContent: snap,
      };
    }
  }

  const commandStr = String(stack.gates[def.gateKey] || '').trim();

  if (!commandStr) {
    const snap = await buildSnapshot(ws);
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

  const extraEnv = {};
  if (def.prodProtected && confirmProd === true) {
    extraEnv.PIPEGRAVITY_CONFIRMED_PROD = '1';
  }
  const currentStamp = computeWorkspaceStamp(ws);
  if (currentStamp) {
    extraEnv.PIPEGRAVITY_VERIFIED_STAMP = currentStamp;
    if (getProjectState(ws).lastVerifiedStamp === currentStamp) {
      extraEnv.PIPEGRAVITY_VERIFIED_MATCH = '1';
    }
  }
  if (
    stepName === 'deploy_stage' ||
    stepName === 'deploy_stage_fast' ||
    stepName === 'stage_e2e' ||
    stepName === 'deploy_prod' ||
    stepName === 'rollback_prod'
  ) {
    Object.assign(
      extraEnv,
      buildCloudStepEnv(stack.cloud, { stageUrl: stack.stageUrl, prodUrl: stack.prodUrl }),
    );
  }
  if (stepName === 'git_sync' && commitMessage) {
    extraEnv.GIT_SYNC_MESSAGE = String(commitMessage).trim().slice(0, 200);
  }
  let targetUrl = '';
  let targetPort;
  let effectiveCommand = commandStr;
  let isRemoteStageE2e = false;

  // Single verification gate: when tree matches the last green full_verify and an
  // auto-detected deploy_stage script explicitly supports `--skip-verify`, append it.
  if (
    (stepName === 'deploy_stage' || stepName === 'deploy_stage_fast') &&
    extraEnv.PIPEGRAVITY_VERIFIED_MATCH === '1' &&
    !getWorkspaceOverrides(ws).gates?.[def.gateKey] &&
    !/--skip-verify\b/.test(effectiveCommand)
  ) {
    const scriptMatch = effectiveCommand.match(/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9:_-]+)/);
    if (scriptMatch) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(ws, 'package.json'), 'utf8'));
        const rawScriptCmd = pkg?.scripts?.[scriptMatch[1]];
        if (typeof rawScriptCmd === 'string' && detectSkipVerifySupport(ws, rawScriptCmd)) {
          effectiveCommand = appendScriptFlag(stack.packageManager, effectiveCommand, '--skip-verify');
          initialLog = `${initialLog}[skip-verify] Workspace unchanged since last green verify — appending --skip-verify\n`;
        }
      } catch {
        // ignore missing/invalid package.json
      }
    }
  }

  // Build once, promote everywhere: when promoting to Production with a separate linked
  // Cloud Run Stage service, pass PIPEGRAVITY_STAGE_IMAGE and swap `--source .` to
  // `--image=<digest>` strictly on PipeGravity's auto-generated Cloud Run fallback command.
  if (
    stepName === 'deploy_prod' &&
    stack.cloud?.stageService &&
    stack.cloud?.prodService &&
    stack.cloud.stageService !== stack.cloud.prodService
  ) {
    const savedStageImage = String(getProjectState(ws).lastStageImage || '').trim();
    const stageImage =
      savedStageImage ||
      (await describeCloudRunServiceImage({
        service: stack.cloud.stageService,
        projectId: stack.cloud.gcpProjectId,
        region: stack.cloud.gcpRegion,
        account: stack.cloud.gcpAccount,
      }));
    if (stageImage && /^[A-Za-z0-9./:@_-]+$/.test(stageImage)) {
      extraEnv.PIPEGRAVITY_STAGE_IMAGE = stageImage;
      const isAutoCloudRunSourceDeploy =
        /^gcloud\s+run\s+deploy\s+[A-Za-z0-9-]+\s+--source\s+\.\b/i.test(effectiveCommand.trim()) &&
        !getWorkspaceOverrides(ws).gates?.deployProd;
      if (isAutoCloudRunSourceDeploy) {
        effectiveCommand = effectiveCommand.replace('--source .', `--image=${stageImage}`);
        initialLog = `${initialLog}[promote] Reusing Staging image ${stageImage} (zero rebuild)\n`;
      }
    }
  }
  if (stepName === 'stage_e2e' && stack.stageUrl) {
    targetUrl = stack.stageUrl;
    isRemoteStageE2e = /^https?:\/\//i.test(targetUrl) && !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?(?:\/|$)/i.test(targetUrl);
    extraEnv.PLAYWRIGHT_BASE_URL = stack.stageUrl;
    extraEnv.BASE_URL = stack.stageUrl;
    if (isRemoteStageE2e) {
      extraEnv.PIPEGRAVITY_E2E_TARGET = 'remote';
      if (!process.env.CI) extraEnv.CI = '1';
      if (effectiveCommand.trim() === 'npx playwright test') {
        effectiveCommand = 'npx playwright test --workers=2';
      }
    }
  } else if (stepName === 'e2e_test') {
    const port = getEffectiveDevPort(session, stack);
    targetPort = port;
    targetUrl = `http://localhost:${port}`;
    extraEnv.PLAYWRIGHT_BASE_URL = targetUrl;
  }

  if (
    (stepName === 'deploy_stage' || stepName === 'deploy_stage_fast' || stepName === 'deploy_prod') &&
    isGhWorkflowDispatchCommand(effectiveCommand)
  ) {
    const parsedWf = parseGhWorkflowRunCommand(effectiveCommand, stack.baseBranch);
    const wfFile = parsedWf.file;
    if (wfFile) {
      try {
        const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
        if (ghAuth.ok) {
          const checkArgs = [
            'run',
            'list',
            `--workflow=${wfFile}`,
            ...(parsedWf.ref ? [`--branch=${parsedWf.ref}`] : []),
            '--limit=5',
            '--json',
            'databaseId,status,url',
          ];
          const checkRes = spawnSync(
            resolveGhBin(),
            checkArgs,
            {
              cwd: ws,
              env: buildChildEnv({ ...extraEnv, ...ghAuth.env }),
              encoding: 'utf8',
              timeout: 10000,
              windowsHide: true,
            },
          );
          if (checkRes.status !== 0) {
            throw new Error(
              `Blocked: could not verify whether ${wfFile} already has an active run on GitHub (gh exited ${checkRes.status ?? 'unknown'}). Try again in a moment.`,
            );
          }
          if (checkRes.stdout) {
            const activeRun = findActiveWorkflowRun(JSON.parse(checkRes.stdout));
            if (activeRun) {
              const idNote = activeRun.databaseId ? ` #${activeRun.databaseId}` : '';
              const urlNote = activeRun.url ? ` (${activeRun.url})` : '';
              throw new Error(
                `A deploy run${idNote} for ${wfFile} is already ${activeRun.status}${urlNote}. Wait for it to finish before dispatching another run.`,
              );
            }
          }
        }
      } catch (err) {
        if (
          err instanceof Error &&
          (/already (queued|in_progress|waiting|pending)/i.test(err.message) ||
            /could not verify whether/i.test(err.message))
        ) {
          throw err;
        }
      }
    }
  }

  if (targetUrl) {
    initialLog = `${initialLog}[target] PLAYWRIGHT_BASE_URL=${targetUrl}\n`;
  }
  if (effectiveCommand !== commandStr) {
    initialLog = `${initialLog}[remote-safe] ${effectiveCommand}\n`;
  }

  session.currentRun = {
    runId,
    step: stepName,
    label: def.label,
    command: effectiveCommand,
    ...(targetUrl ? { targetUrl } : {}),
    ...(targetPort ? { targetPort } : {}),
    status: 'running',
    startedAt,
    logTail: initialLog,
    phases: {},
  };
  setWorkspaceStepRecord(ws, def.recordKey, { status: 'running' });
  invalidateDownstreamSteps(ws, stepName);

  const launchStepChild = (cmdStartedAt) => {
    if (!session.currentRun || session.currentRun.runId !== runId || session.currentRun.status === 'cancelled') {
      return;
    }
    const child = spawnShellCommand(effectiveCommand, {
      cwd: ws,
      extraEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    session.activeChild = child;

    const appendOutput = (chunk) => {
      if (!session.currentRun || session.currentRun.runId !== runId) return;
      session.currentRun.logTail = (session.currentRun.logTail + stripAnsi(chunk)).slice(-28000);
    };

    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);

    child.on('error', (err) => {
      if (!session.currentRun || session.currentRun.runId !== runId) return;
      const finishedAt = Date.now();
      session.currentRun.status = 'failed';
      session.currentRun.finishedAt = finishedAt;
      session.currentRun.exitCode = 1;
      session.currentRun.phases = {
        ...(session.currentRun.phases || {}),
        commandMs: Math.max(0, finishedAt - cmdStartedAt),
      };
      session.currentRun.logTail = `${session.currentRun.logTail}\nProcess error: ${err.message}\n`.slice(
        -28000,
      );
      setWorkspaceStepRecord(ws, def.recordKey, {
        status: 'failed',
        durationMs: finishedAt - startedAt,
        finishedAt: new Date(finishedAt).toISOString(),
      });
      session.activeChild = null;
    });

    child.on('close', (code, signal) => {
      if (!session.currentRun || session.currentRun.runId !== runId) return;
      const finishedAt = Date.now();
      const cancelled = session.currentRun.status === 'cancelled' || signal === 'SIGTERM';
      const nextStatus = cancelled ? 'cancelled' : code === 0 ? 'passed' : 'failed';
      session.currentRun.status = nextStatus;
      session.currentRun.finishedAt = finishedAt;
      session.currentRun.exitCode = code;
      session.currentRun.phases = {
        ...(session.currentRun.phases || {}),
        commandMs: Math.max(0, finishedAt - cmdStartedAt),
      };
      session.currentRun.logTail = `${session.currentRun.logTail}\n[${nextStatus.toUpperCase()} · exit ${
        code ?? signal ?? 0
      } · ${((finishedAt - startedAt) / 1000).toFixed(1)}s]\n`.slice(-28000);

      const endStamp = nextStatus === 'passed' ? computeWorkspaceStamp(ws, { force: true }) : currentStamp;
      if (nextStatus === 'passed') {
        if (stepName === 'full_verify' && endStamp) {
          const pState = getProjectState(ws);
          pState.lastVerifiedStamp = endStamp;
          persistProjectState(ws, pState);
        }
        if (
          (stepName === 'deploy_stage' || stepName === 'deploy_stage_fast') &&
          stack.cloud?.stageService
        ) {
          void describeCloudRunServiceImage({
            service: stack.cloud.stageService,
            projectId: stack.cloud.gcpProjectId,
            region: stack.cloud.gcpRegion,
            account: stack.cloud.gcpAccount,
          })
            .then((img) => {
              if (!img) return;
              const pState = getProjectState(ws);
              pState.lastStageImage = img;
              persistProjectState(ws, pState);
            })
            .catch(() => {
              // best-effort image caching only
            });
        }
        // Auto-capture deployed Stage / Production URLs strictly into THIS project's isolated state.
        // Updates on republish unless the user explicitly pinned a custom (non-cloud-generated) domain.
        const detectedUrl = extractDeployedUrlFromLog(session.currentRun.logTail);
        if (detectedUrl) {
          const pState = getProjectState(ws);
          const ov = pState.overrides || {};
          if (stepName === 'deploy_stage' || stepName === 'deploy_stage_fast') {
            const existingStage = String(ov.stageUrl || stack.stageUrl || '').trim();
            if (!existingStage || isCloudGeneratedUrl(existingStage)) {
              pState.overrides = { ...ov, stageUrl: detectedUrl };
              persistProjectState(ws, pState);
            }
          } else if (stepName === 'deploy_prod') {
            const existingProd = String(ov.prodUrl || stack.prodUrl || '').trim();
            if (!existingProd || isCloudGeneratedUrl(existingProd)) {
              pState.overrides = { ...ov, prodUrl: detectedUrl };
              persistProjectState(ws, pState);
            }
          }
        }
      } else if (nextStatus === 'failed') {
        recordDiagnostic({
          category: 'step_failure',
          source: 'pipeline',
          step: stepName,
          framework: stack.framework,
          message: `${def.label} failed (exit ${code ?? 1})`,
          stack: session.currentRun.logTail.slice(-1200),
          version: SERVER_VERSION,
        });
      }

      if (
        nextStatus === 'passed' &&
        (stepName === 'deploy_stage' || stepName === 'deploy_stage_fast' || stepName === 'deploy_prod') &&
        isGhWorkflowDispatchCommand(effectiveCommand)
      ) {
        const queuedRunId = extractGhActionsRunId(session.currentRun?.logTail || '');
        if (queuedRunId) {
          session.currentRun.ghRunId = queuedRunId;
          session.currentRun.status = 'running';
          session.currentRun.logTail = (
            session.currentRun.logTail +
            `\n[gh-actions] Workflow run #${queuedRunId} queued — waiting for GitHub Actions to finish (not marking Passed yet)...\n`
          ).slice(-28000);
          setWorkspaceStepRecord(ws, def.recordKey, {
            status: 'running',
            durationMs: Date.now() - startedAt,
            finishedAt: '',
          });
          session.activeChild = null;
          const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
          const ghBin = resolveGhBin();
          const ghEnv = buildChildEnv(ghAuth.ok ? ghAuth.env : {});
          const abortCtrl = new AbortController();
          session.activeAbortController = abortCtrl;
          void (async () => {
            const deadline = Date.now() + 10 * 60_000;
            let finalConclusion = 'timed_out';
            let finalUrl = '';
            while (Date.now() < deadline && !abortCtrl.signal.aborted) {
              await new Promise((r) => setTimeout(r, 5000));
              if (abortCtrl.signal.aborted) return;
              try {
                const raw = execFileSync(
                  ghBin,
                  ['run', 'view', queuedRunId, '--json', 'status,conclusion,url'],
                  { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
                );
                const info = JSON.parse(raw || '{}');
                if (info.url) finalUrl = String(info.url);
                if (String(info.status || '').toLowerCase() === 'completed') {
                  finalConclusion = String(info.conclusion || 'failure').toLowerCase();
                  break;
                }
              } catch {
                // transient polling hiccup; keep polling until deadline
              }
            }
            const doneAt = Date.now();
            const succeeded = finalConclusion === 'success';
            let failDetail = '';
            if (!succeeded) {
              try {
                const rawFail = execFileSync(ghBin, ['run', 'view', queuedRunId, '--log-failed'], {
                  cwd: ws,
                  env: ghEnv,
                  encoding: 'utf8',
                  stdio: ['ignore', 'pipe', 'pipe'],
                  timeout: 10000,
                });
                failDetail = parseGhFailedRunLog(rawFail).summary;
              } catch {
                failDetail = 'Job failed before any step ran (check run URL on GitHub).';
              }
            }
            if (session.currentRun && session.currentRun.runId === runId) {
              session.currentRun.status = succeeded ? 'passed' : 'failed';
              session.currentRun.finishedAt = doneAt;
              session.currentRun.exitCode = succeeded ? 0 : 1;
              session.currentRun.logTail = (
                session.currentRun.logTail +
                (succeeded
                  ? `[gh-actions] Run #${queuedRunId} succeeded!${finalUrl ? ` (${finalUrl})` : ''}\n`
                  : `[gh-actions] Run #${queuedRunId} ${finalConclusion}: ${failDetail}${finalUrl ? ` (${finalUrl})` : ''}\n`)
              ).slice(-28000);
            }
            setWorkspaceStepRecord(ws, def.recordKey, {
              status: succeeded ? 'passed' : 'failed',
              durationMs: doneAt - startedAt,
              finishedAt: new Date(doneAt).toISOString(),
              ...(endStamp && succeeded ? { stamp: endStamp } : {}),
            });
            if (succeeded) {
              const postUrl =
                extractDeployedUrlFromLog(session.currentRun?.logTail || '') ||
                (stepName === 'deploy_prod' ? stack.prodUrl : stack.stageUrl);
              if (postUrl && /^https?:\/\//i.test(postUrl)) {
                const health = await probeStageHealth(postUrl, { timeoutMs: 4000 });
                if (session.currentRun && session.currentRun.runId === runId) {
                  session.currentRun.postDeployHealth = health;
                  session.currentRun.logTail = (
                    session.currentRun.logTail +
                    (health.ok
                      ? `[post-deploy] Live & Healthy (${health.url} · HTTP ${health.status})\n`
                      : `[post-deploy] Deployed, health check failed (${health.url} · ${health.reason || `HTTP ${health.status}`})\n`)
                  ).slice(-28000);
                }
              }
            }
            if (session.activeAbortController === abortCtrl) {
              session.activeAbortController = null;
            }
          })();
          return;
        }
      }

      setWorkspaceStepRecord(ws, def.recordKey, {
        status: nextStatus,
        durationMs: finishedAt - startedAt,
        finishedAt: new Date(finishedAt).toISOString(),
        ...(endStamp ? { stamp: endStamp } : {}),
      });
      if (
        nextStatus === 'passed' &&
        (stepName === 'deploy_stage' || stepName === 'deploy_stage_fast' || stepName === 'deploy_prod')
      ) {
        const postUrl =
          extractDeployedUrlFromLog(session.currentRun?.logTail || '') ||
          (stepName === 'deploy_prod' ? stack.prodUrl : stack.stageUrl);
        if (postUrl && /^https?:\/\//i.test(postUrl)) {
          void probeStageHealth(postUrl, { timeoutMs: 4000 }).then((health) => {
            const checkedAt = new Date().toISOString();
            const healthObj = {
              ok: Boolean(health.ok),
              status: health.status,
              url: health.url,
              ...(health.reason ? { reason: health.reason } : {}),
              checkedAt,
            };
            if (session.currentRun && session.currentRun.runId === runId) {
              session.currentRun.postDeployHealth = health;
              session.currentRun.logTail = (
                session.currentRun.logTail +
                (health.ok
                  ? `[post-deploy] Live & Healthy (${health.url} · HTTP ${health.status})\n`
                  : `[post-deploy] Deployed, health check failed (${health.url} · ${health.reason || `HTTP ${health.status}`})\n`)
              ).slice(-28000);
            }
            const cur = getProjectState(ws).stepHistory?.[def.recordKey];
            if (cur && cur.status === 'passed') {
              setWorkspaceStepRecord(ws, def.recordKey, { ...cur, health: healthObj });
            }
          });
        }
      }
      session.activeChild = null;
    });
  };

  if (isRemoteStageE2e && targetUrl) {
    const abortController = new AbortController();
    session.activeAbortController = abortController;
    const readyStartedAt = Date.now();
    void waitForUrlReady(targetUrl, {
      signal: abortController.signal,
      onLog: (line) => {
        if (session.currentRun && session.currentRun.runId === runId) {
          session.currentRun.logTail = (session.currentRun.logTail + `${line}\n`).slice(-28000);
        }
      },
    }).then((readyRes) => {
      if (session.activeAbortController === abortController) {
        session.activeAbortController = null;
      }
      if (!session.currentRun || session.currentRun.runId !== runId) return;
      const readinessMs = Math.max(0, Date.now() - readyStartedAt);
      session.currentRun.phases = { ...(session.currentRun.phases || {}), readinessMs };
      if (abortController.signal.aborted || session.currentRun.status === 'cancelled') {
        const finishedAt = Date.now();
        session.currentRun.status = 'cancelled';
        session.currentRun.finishedAt = finishedAt;
        session.currentRun.exitCode = 130;
        setWorkspaceStepRecord(ws, def.recordKey, {
          status: 'cancelled',
          durationMs: finishedAt - startedAt,
          finishedAt: new Date(finishedAt).toISOString(),
        });
        return;
      }
      if (!readyRes.ok) {
        const finishedAt = Date.now();
        session.currentRun.status = 'failed';
        session.currentRun.finishedAt = finishedAt;
        session.currentRun.exitCode = 1;
        session.currentRun.logTail = `${session.currentRun.logTail}[CUTOVER_TIMEOUT] Readiness check timed out for ${targetUrl} after ${(readinessMs / 1000).toFixed(1)}s (${readyRes.reason || 'unstable gateway'}).\n`.slice(
          -28000,
        );
        setWorkspaceStepRecord(ws, def.recordKey, {
          status: 'failed',
          durationMs: finishedAt - startedAt,
          finishedAt: new Date(finishedAt).toISOString(),
        });
        return;
      }
      void probeStageHealth(targetUrl, { timeoutMs: 3500 }).then((health) => {
        if (!session.currentRun || session.currentRun.runId !== runId || session.currentRun.status === 'cancelled') {
          return;
        }
        if (!health.ok) {
          session.currentRun.stageHealthIssue = health;
        }
        launchStepChild(Date.now());
      });
    });
  } else if (stepName === 'e2e_test' && stack.stageUrl && /^https?:\/\//i.test(stack.stageUrl)) {
    const abortController = new AbortController();
    session.activeAbortController = abortController;
    void probeStageHealth(stack.stageUrl, { signal: abortController.signal }).then((health) => {
      if (session.activeAbortController === abortController) {
        session.activeAbortController = null;
      }
      if (!session.currentRun || session.currentRun.runId !== runId || session.currentRun.status === 'cancelled') {
        return;
      }
      if (!health.ok) {
        session.currentRun.stageHealthIssue = health;
        session.currentRun.logTail = (
          session.currentRun.logTail +
          `[preview-health] Preview server check returned ${health.status || 'no response'} (${health.reason || 'unhealthy'}). Click "Update Preview Server" to deploy the latest fix.\n`
        ).slice(-28000);
      }
      launchStepChild(Date.now());
    });
  } else {
    launchStepChild(startedAt);
  }

  const snap = await buildSnapshot(ws);
  return {
    isError: false,
    content: [{ type: 'text', text: `Started ${def.label}: ${effectiveCommand}` }],
    structuredContent: snap,
  };
}

const workspaceStampCache = new Map();

const EPHEMERAL_STAMP_PATH_RE =
  /(?:^|\/)(?:test-results|playwright-report|blob-report|coverage|\.vitest|tmp|\.pipegravity)(?:\/|$)|(?:^|\/)\.last-run\.json$|\.log$/i;

function computeWorkspaceStamp(ws, { force = false } = {}) {
  const now = Date.now();
  const cached = workspaceStampCache.get(ws);
  if (!force && cached && now - cached.ts < 2000) {
    return cached.stamp;
  }
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: ws,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    if (!head) {
      workspaceStampCache.set(ws, { ts: now, stamp: '' });
      return '';
    }
    const statusRaw = execFileSync('git', ['status', '--porcelain=v1', '-z'], {
      cwd: ws,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
      maxBuffer: 16 * 1024 * 1024,
    });
    const tokens = statusRaw.split('\0');
    const hash = crypto.createHash('sha256').update(head).update('\n');
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const rel = entry.slice(3).replace(/^\.\//, '').replace(/\\/g, '/');
      if (xy[0] === 'R' || xy[0] === 'C') {
        // Skip the paired source path token for rename/copy entries in `-z` format
        i += 1;
      }
      if (rel && EPHEMERAL_STAMP_PATH_RE.test(rel)) continue;
      hash.update(xy).update(' ').update(rel).update('\n');
      if (rel) {
        try {
          const st = fs.statSync(path.join(ws, rel));
          hash.update(`${st.size}:${Math.trunc(st.mtimeMs)}\n`);
        } catch {
          hash.update('deleted\n');
        }
      }
    }
    const stamp = hash.digest('hex').slice(0, 16);
    workspaceStampCache.set(ws, { ts: now, stamp });
    return stamp;
  } catch {
    workspaceStampCache.set(ws, { ts: now, stamp: '' });
    return '';
  }
}

function probeStageHealth(stageUrl, { signal, timeoutMs = 3500 } = {}) {
  return new Promise((resolve) => {
    let healthUrl = '';
    let parsed;
    try {
      const base = new URL(stageUrl);
      healthUrl = new URL('/api/health', base.origin).toString();
      parsed = new URL(healthUrl);
    } catch {
      resolve({ ok: false, status: 0, url: stageUrl, reason: 'invalid URL' });
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      resolve({ ...res, url: healthUrl });
    };
    const req = client.request(
      parsed,
      {
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          'User-Agent': 'PipeGravity-Health/1.0',
          'Cache-Control': 'no-store',
        },
      },
      (res) => {
        const status = Number(res.statusCode) || 0;
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 4096) body += chunk;
        });
        res.on('end', () => {
          if (status < 200 || status >= 300) {
            done({ ok: false, status, reason: `HTTP ${status}` });
            return;
          }
          try {
            const json = JSON.parse(body);
            if (json && typeof json === 'object' && json.ok === false) {
              done({ ok: false, status, reason: 'Preview health reported not ready' });
              return;
            }
          } catch {
            // Non-JSON 2xx is healthy
          }
          done({ ok: true, status });
        });
      },
    );
    const onAbort = () => {
      req.destroy(new Error('aborted'));
      done({ ok: true, status: 0 });
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
      done({ ok: false, status: 0, reason: 'timed out' });
    });
    req.on('error', (err) => {
      done({ ok: false, status: 0, reason: err?.message || 'unreachable' });
    });
    req.end();
  });
}

function probeHttpStatusOnce(targetUrl, { signal, timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      resolve({ status: 0, error: 'invalid URL' });
      return;
    }
    const client = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const req = client.request(
      parsed,
      {
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          'User-Agent': 'PipeGravity-Readiness/1.0',
          'Cache-Control': 'no-store',
          Pragma: 'no-cache',
        },
      },
      (res) => {
        res.resume();
        done({ status: Number(res.statusCode) || 0, error: '' });
      },
    );
    const onAbort = () => {
      req.destroy(new Error('aborted'));
      done({ status: 0, error: 'aborted', aborted: true });
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
      done({ status: 0, error: 'request timeout' });
    });
    req.on('error', (err) => {
      done({ status: 0, error: err?.code || err?.message || 'network error' });
    });
    req.end();
  });
}

async function waitForUrlReady(
  targetUrl,
  { signal, onLog = () => {}, maxWaitMs = 30000, requiredConsecutive = 3, requestTimeoutMs = 5000 } = {},
) {
  const start = Date.now();
  let consecutive = 0;
  let attempt = 0;
  let lastReason = '';
  onLog(`[ready] Waiting for ${targetUrl} to stabilize...`);
  while (Date.now() - start < maxWaitMs) {
    if (signal?.aborted) return { ok: false, aborted: true, reason: 'aborted' };
    attempt += 1;
    const res = await probeHttpStatusOnce(targetUrl, { signal, timeoutMs: requestTimeoutMs });
    if (res.aborted || signal?.aborted) return { ok: false, aborted: true, reason: 'aborted' };
    if (res.status === 401 || res.status === 403) {
      onLog(
        `[ready] ${targetUrl} responded HTTP ${res.status} (auth-gated, server is live) in ${((Date.now() - start) / 1000).toFixed(1)}s`,
      );
      return { ok: true, status: res.status, authGated: true };
    }
    if (res.status >= 200 && res.status < 400) {
      consecutive += 1;
      if (consecutive >= requiredConsecutive) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 1000);
          if (signal) {
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          }
        });
        onLog(
          `[ready] ${targetUrl} returned HTTP ${res.status} (${consecutive}/${requiredConsecutive}) in ${((Date.now() - start) / 1000).toFixed(1)}s`,
        );
        return { ok: true, status: res.status };
      }
    } else {
      consecutive = 0;
      lastReason = res.status ? `HTTP ${res.status}` : res.error || 'network error';
    }
    const waitMs = Math.min(2000, 400 + attempt * 250);
    await new Promise((resolve) => {
      const t = setTimeout(resolve, waitMs);
      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            resolve();
          },
          { once: true },
        );
      }
    });
  }
  return { ok: false, reason: lastReason || 'timed out' };
}

async function handleCancelRun(ws) {
  const session = getOrCreateWorkspaceSession(ws);
  let statusNote = 'Stopped active run.';
  if (session.currentRun && session.currentRun.status === 'running') {
    const ghRunId =
      String(session.currentRun.ghRunId || '').trim() ||
      extractGhActionsRunId(session.currentRun.logTail || '');
    const runStep = String(session.currentRun.step || '').trim();
    const recordKey = STEP_DEFS[runStep]?.recordKey || runStep;
    session.currentRun.status = 'cancelled';
    session.currentRun.finishedAt = Date.now();
    if (session.activeAbortController) {
      try {
        session.activeAbortController.abort();
      } catch {
        // ignore
      }
      session.activeAbortController = null;
    }
    if (session.activeChild) {
      killProcessTree(session.activeChild);
      session.activeChild = null;
    }
    if (ghRunId) {
      const built = buildCancelWorkflowRunArgs(ghRunId);
      if (built.ok) {
        const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
        const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
        if (ghAuth.ok) {
          try {
            execFileSync(resolveGhBin(), built.args, {
              cwd: ws,
              env: buildChildEnv(ghAuth.env),
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
              timeout: 15000,
            });
            statusNote = `Cancelled GitHub Actions run #${ghRunId}.`;
            session.currentRun.logTail = `${session.currentRun.logTail}\n[gh-actions] Cancelled run #${ghRunId} on GitHub.\n`.slice(-28000);
          } catch (err) {
            const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '') : '';
            const msg = (stderr || (err instanceof Error ? err.message : 'Could not cancel workflow run.')).trim();
            statusNote = `Stopped locally; GitHub cancel failed for #${ghRunId}: ${msg.slice(0, 140)}`;
            session.currentRun.logTail = `${session.currentRun.logTail}\n[gh-actions] Cancel failed for run #${ghRunId}: ${msg.slice(0, 260)}\n`.slice(-28000);
          }
        } else {
          statusNote = `Stopped locally; reconnect GitHub to cancel run #${ghRunId}.`;
          session.currentRun.logTail = `${session.currentRun.logTail}\n[gh-actions] Reconnect GitHub to cancel run #${ghRunId}.\n`.slice(-28000);
        }
      }
    }
    if (recordKey) {
      setWorkspaceStepRecord(ws, recordKey, {
        status: 'cancelled',
        durationMs: Math.max(0, Date.now() - (session.currentRun.startedAt || Date.now())),
        finishedAt: new Date().toISOString(),
      });
    }
  }
  const snap = await buildSnapshot(ws);
  return {
    isError: false,
    content: [{ type: 'text', text: statusNote }],
    structuredContent: snap,
  };
}

/**
 * Formats a GitHub Actions deploy run (active or completed) into a safe, secret-free
 * log block for PipeGravity's inline Log screen.
 */
function formatGhDeployRunLog(ghRun, wfFile, target, failSummary = '') {
  const id = String(ghRun?.databaseId || '').trim();
  const url = String(ghRun?.url || '').trim();
  const cls = classifyDeployWorkflowRun(ghRun);
  const env = cls.environment !== 'unknown'
    ? cls.environment
    : target === 'prod'
      ? 'production'
      : target === 'stage'
        ? 'staging'
        : 'unknown';
  const status = cls.status || String(ghRun?.status || '').trim();
  const conclusion = cls.conclusion || String(ghRun?.conclusion || '').trim();
  const activeStep = cls.activeStep || String(ghRun?.activeStepName || '').trim();
  const lines = [
    `[gh-actions] ${formatDeployRunHeaderLabel(env, wfFile, id)}`,
    ...(url ? [`Run URL: ${url}`] : []),
    `Status: ${status || 'unknown'}${conclusion ? ` (${conclusion})` : ''}${activeStep ? ` · Active step: ${activeStep}` : ''}`,
  ];
  if (Array.isArray(ghRun?.stepLines) && ghRun.stepLines.length > 0) {
    lines.push('', 'Steps:', ...ghRun.stepLines.map((l) => `  ${l}`));
  }
  if (failSummary) {
    lines.push('', `[gh-actions] Failure: ${failSummary}`);
  }
  return `${lines.join('\n')}\n`.slice(-28000);
}

/**
 * Re-attaches an active GitHub Actions deploy run (triggered from another chat, CLI,
 * or before a reload) into `session.currentRun` and `stepHistory`, or finalizes a
 * previously attached run when GitHub reports `completed`.
 */
function syncGhDeployRunIntoSession(ws, stack, target, wfFile, ghRun, ghBin, ghEnv) {
  if (!ghRun || !ghRun.databaseId) return;
  const cls = classifyDeployWorkflowRun(ghRun);
  // Strict environment routing: never attach a Production run to Staging or vice versa.
  if (target === 'stage' && cls.environment === 'production') return;
  if (target === 'prod' && cls.environment === 'staging') return;
  const session = getOrCreateWorkspaceSession(ws);
  const runKey = String(ghRun.databaseId);
  const runId = `gh-${runKey}`;
  const stepName = target === 'prod' ? 'deploy_prod' : 'deploy_stage';
  const label = target === 'prod' ? 'Promote to Production' : 'Deploy to Stage';
  const mappedStatus = mapGhDeployRunStatus(ghRun);
  const startedAt = ghRun.createdAt ? Date.parse(ghRun.createdAt) || Date.now() : Date.now();
  const isAlreadyAttached = Boolean(session.currentRun && session.currentRun.ghRunId === runKey);
  const otherLocalRunning = Boolean(
    session.currentRun &&
      session.currentRun.status === 'running' &&
      session.currentRun.ghRunId !== runKey,
  );
  if (otherLocalRunning) return;

  if (mappedStatus === 'running') {
    const logTail = formatGhDeployRunLog(ghRun, wfFile, target);
    session.currentRun = {
      ...(isAlreadyAttached ? session.currentRun : {}),
      runId,
      ghRunId: runKey,
      ghRunUrl: String(ghRun.url || ''),
      step: stepName,
      label,
      command: `gh workflow run ${wfFile || 'deploy.yml'}${ghRun.url ? ` (${ghRun.url})` : ''}`,
      status: 'running',
      startedAt,
      logTail,
      activeStepName: String(ghRun.activeStepName || ''),
      phases: {},
    };
    setWorkspaceStepRecord(ws, stepName, {
      status: 'running',
      durationMs: Math.max(0, Date.now() - startedAt),
      finishedAt: '',
    });

    // Attach background poller once per active GitHub Actions run so completion updates
    // both session.currentRun and persisted stepHistory automatically.
    if (!session.activeAbortController && !session.activeChild) {
      const abortCtrl = new AbortController();
      session.activeAbortController = abortCtrl;
      void (async () => {
        const deadline = Date.now() + 15 * 60_000;
        let lastRun = ghRun;
        while (Date.now() < deadline && !abortCtrl.signal.aborted) {
          await new Promise((r) => setTimeout(r, 8000));
          if (abortCtrl.signal.aborted) return;
          try {
            const raw = execFileSync(
              ghBin,
              ['run', 'view', runKey, '--json', 'databaseId,status,conclusion,url,displayTitle,createdAt,updatedAt,jobs'],
              { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
            );
            const info = JSON.parse(raw || '{}');
            const jobSummary = summarizeGhRunJobs(info.jobs);
            lastRun = { ...lastRun, ...info, ...jobSummary };
            const st = mapGhDeployRunStatus(lastRun);
            if (st === 'running') {
              if (session.currentRun && session.currentRun.ghRunId === runKey) {
                session.currentRun.activeStepName = jobSummary.activeStepName;
                session.currentRun.logTail = formatGhDeployRunLog(lastRun, wfFile, target);
              }
              continue;
            }
            const doneAt = Date.now();
            let failSummary = '';
            if (st === 'failed') {
              try {
                const rawFail = execFileSync(ghBin, ['run', 'view', runKey, '--log-failed'], {
                  cwd: ws,
                  env: ghEnv,
                  encoding: 'utf8',
                  stdio: ['ignore', 'pipe', 'pipe'],
                  timeout: 10000,
                });
                failSummary = parseGhFailedRunLog(rawFail).summary;
              } catch {
                failSummary = 'Job failed on GitHub Actions (open run URL for details).';
              }
            }
            if (session.currentRun && session.currentRun.ghRunId === runKey) {
              session.currentRun.status = st;
              session.currentRun.finishedAt = doneAt;
              session.currentRun.exitCode = st === 'passed' ? 0 : 1;
              session.currentRun.activeStepName = '';
              session.currentRun.logTail = formatGhDeployRunLog(lastRun, wfFile, target, failSummary);
            }
            setWorkspaceStepRecord(ws, stepName, {
              status: st,
              durationMs: Math.max(0, doneAt - startedAt),
              finishedAt: new Date(doneAt).toISOString(),
            });
            break;
          } catch {
            // transient polling error; retry until deadline
          }
        }
        if (session.activeAbortController === abortCtrl) {
          session.activeAbortController = null;
        }
      })();
    }
    return;
  }

  // Finalize if this run was previously attached as running
  if (isAlreadyAttached && session.currentRun.status === 'running') {
    const doneAt = Date.now();
    session.currentRun.status = mappedStatus;
    session.currentRun.finishedAt = doneAt;
    session.currentRun.exitCode = mappedStatus === 'passed' ? 0 : 1;
    session.currentRun.activeStepName = '';
    session.currentRun.logTail = formatGhDeployRunLog(ghRun, wfFile, target);
    setWorkspaceStepRecord(ws, stepName, {
      status: mappedStatus,
      durationMs: Math.max(0, doneAt - startedAt),
      finishedAt: new Date(doneAt).toISOString(),
    });
  }
}

async function handleToolCall(name, args = {}) {
  if (name === 'open_pipegravity') {
    if (!args.workspacePath && clientSupportsRoots) {
      await refreshClientRootsNow(400);
    }
    const { ws, healedFrom, unbound, openIdeRoots } = resolveRequestWorkspaceInfo(args, {
      passive: false,
    });
    if (!unbound) {
      savePersistedState(persistedState);
      const openStack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
      maybeScheduleBackgroundGitFetch(ws, openStack, { force: true, autoFastForward: true });
      await maybeAutoStartPreview(ws, { forceResetStop: true });
    }
    const snap = await buildSnapshot(ws, {
      unbound,
      openIdeRoots,
      initialTab: typeof args.initialTab === 'string' ? args.initialTab : undefined,
      ...(healedFrom ? { healedFrom } : {}),
    });
    if (unbound) {
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: snap.suggestedParentDir
              ? `PipeGravity opened in New Project mode (no workspace folder bound yet). Ask the user for a project name to create under "${snap.suggestedParentDir}" (or another folder path they prefer).`
              : 'PipeGravity opened in New Project mode, and no default projects directory was safely detected. Please ask the user which folder path they want to open or where they want to create their new project.',
          },
        ],
        structuredContent: snap,
      };
    }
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
              : snap.preview.starting
                ? `starting on ${snap.preview.bridgeUrl} (-> port ${snap.preview.devPort})`
                : `target port ${snap.preview.devPort}`
          }).`,
        },
      ],
      structuredContent: snap,
    };
  }

  if (name === 'configure_pipegravity' || name === 'app_save_settings') {
    return handleSaveOrConfigureSettings(args, { fromChat: name === 'configure_pipegravity' });
  }

  if (name === 'app_get_status') {
    const isPassive = Boolean(args.passive);
    if (!isPassive && !args.workspacePath && clientSupportsRoots) {
      await refreshClientRootsNow(400);
    }
    const { ws, healedFrom, unbound, openIdeRoots } = resolveRequestWorkspaceInfo(args, {
      passive: isPassive,
    });
    if (!unbound) {
      savePersistedState(persistedState);
      maybeScheduleBackgroundGitFetch(ws, detectWorkspaceStack(ws, getWorkspaceOverrides(ws)), {
        autoFastForward: false,
      });
      if (!isPassive) {
        await maybeAutoStartPreview(ws, { forceResetStop: true });
      }
    }
    const snap = await buildSnapshot(ws, {
      unbound,
      openIdeRoots,
      ...(healedFrom ? { healedFrom } : {}),
    });
    return {
      isError: false,
      content: [{ type: 'text', text: `Status for ${snap.workspace || '(unbound new project)'}` }],
      structuredContent: snap,
    };
  }

  if (name === 'app_browse_folders') {
    const browseData = browseDirectoryEntries(args.dirPath, { persistedState });
    return {
      isError: false,
      content: [{ type: 'text', text: `Browsing ${browseData.currentDir}` }],
      structuredContent: browseData,
    };
  }

  if (name === 'app_set_workspace') {
    const candidate = expandUserPath(args.workspacePath);
    const validTarget = isValidDirectory(candidate)
      ? canonicalWorkspacePath(candidate)
      : healRenamedWorkspacePath(candidate, persistedState);
    if (!validTarget || !isValidDirectory(validTarget)) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Directory does not exist: ${candidate}` }],
      };
    }
    if (isUnboundWorkspaceDir(validTarget)) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Please choose a specific project subfolder rather than your home or root directory.',
          },
        ],
      };
    }
    const resolved = canonicalWorkspacePath(validTarget);
    if (resolved !== candidate) {
      migrateProjectStateFile(candidate, resolved);
      projectStateCache.delete(resolved);
    }
    recordWorkspaceVisit(resolved, resolved);
    savePersistedState(persistedState);
    await maybeAutoStartPreview(resolved, { forceResetStop: true });
    const snap = await buildSnapshot(resolved, {
      ...(resolved !== candidate ? { healedFrom: candidate } : {}),
    });
    return {
      isError: false,
      content: [{ type: 'text', text: `Switched workspace to ${resolved}` }],
      structuredContent: snap,
    };
  }

  if (name === 'app_create_project') {
    const rawName = String(args.projectName || '').trim();
    const slug = rawName
      .replace(/[^A-Za-z0-9._ -]+/g, '')
      .trim()
      .replace(/\s+/g, '-');
    if (!slug || slug === '.' || slug === '..') {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Please enter a valid project name (e.g. my-new-app).' }],
      };
    }

    const explicitParent = expandUserPath(args.parentDir);
    const resolvedParent = explicitParent || detectSafeProjectsParentDir(persistedState) || '';
    if (!resolvedParent) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Could not determine a safe parent folder automatically. Please enter the folder path where your new project should be created (for example, ~/Documents/Projects).',
          },
        ],
      };
    }

    const absParent = path.resolve(resolvedParent);
    if (isInstalledPluginCachePath(absParent) || absParent === path.parse(absParent).root) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Please choose a normal projects directory inside your user folder.',
          },
        ],
      };
    }

    // Only create `absParent` if the user explicitly typed it AND its parent already exists
    if (!isValidDirectory(absParent)) {
      const grandParent = path.dirname(absParent);
      if (!explicitParent || !isValidDirectory(grandParent)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Parent folder "${absParent}" does not exist yet. Please point to an existing folder on your computer.`,
            },
          ],
        };
      }
      fs.mkdirSync(absParent, { recursive: true });
    }

    const targetDir = path.join(absParent, slug);
    fs.mkdirSync(targetDir, { recursive: true });

    const indexPath = path.join(targetDir, 'index.html');
    if (!fs.existsSync(indexPath)) {
      const safeTitle = rawName.replace(/[<>&"]/g, '');
      fs.writeFileSync(
        indexPath,
        [
          '<!doctype html>',
          '<html lang="en" data-theme="dark">',
          '<head>',
          '  <meta charset="utf-8" />',
          '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
          `  <title>${safeTitle}</title>`,
          '  <style>',
          '    :root { --bg:#0b1120; --card:#131c2e; --muted:#1b263b; --text:#f8fafc; --sub:#94a3b8; --border:rgba(148,163,184,0.2); --accent:#2563eb; }',
          '    html[data-theme="light"] { --bg:#f8fafc; --card:#ffffff; --muted:#f1f5f9; --text:#0f172a; --sub:#475569; --border:rgba(15,23,42,0.12); }',
          '    * { box-sizing: border-box; }',
          '    body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center; font-family:-apple-system,BlinkMacSystemFont,"Inter","Segoe UI",system-ui,sans-serif; background:var(--bg); color:var(--text); padding:22px; }',
          '    .hero { width:100%; max-width:560px; padding:28px 26px; border-radius:18px; background:var(--card); border:1px solid var(--border); box-shadow:0 16px 40px rgba(0,0,0,0.22); }',
          '    .pill { display:inline-flex; align-items:center; gap:6px; padding:4px 10px; border-radius:999px; font-size:11.5px; font-weight:600; background:rgba(37,99,235,0.15); color:#60a5fa; margin-bottom:12px; }',
          '    html[data-theme="light"] .pill { color:#2563eb; }',
          '    h1 { margin:0 0 8px; font-size:24px; letter-spacing:-0.01em; }',
          '    p.lead { margin:0 0 18px; color:var(--sub); font-size:13.5px; line-height:1.55; }',
          '    .label { font-size:11px; font-weight:600; text-transform:uppercase; letter-spacing:0.05em; color:var(--sub); margin-bottom:8px; }',
          '    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(155px,1fr)); gap:8px; }',
          '    .idea { appearance:none; border:1px solid var(--border); background:var(--muted); color:var(--text); border-radius:10px; padding:11px 12px; text-align:left; cursor:pointer; display:flex; flex-direction:column; gap:3px; font:inherit; transition:border-color 120ms ease, transform 100ms ease; }',
          '    .idea:hover { border-color:var(--accent); transform:translateY(-1px); }',
          '    .idea strong { font-size:12.5px; font-weight:600; }',
          '    .idea span { font-size:11px; color:var(--sub); line-height:1.35; }',
          '  </style>',
          '</head>',
          '<body>',
          '  <main class="hero">',
          '    <div class="pill">● Live Preview Ready</div>',
          `    <h1>${safeTitle}</h1>`,
          '    <p class="lead">Your workspace is live! Describe what you want in chat on the left—or click a starter idea below to watch your app take shape automatically.</p>',
          '    <div class="label">1-Click Starter Ideas</div>',
          '    <div class="grid">',
          '      <button class="idea" type="button" data-starter-prompt="Create a modern, responsive landing page with a clear headline, 3 feature cards, and a call-to-action button.">',
          '        <strong>✨ Landing Page</strong>',
          '        <span>Hero, features &amp; call-to-action</span>',
          '      </button>',
          '      <button class="idea" type="button" data-starter-prompt="Build an interactive web app with sample items, instant search/filter tabs, and a clean responsive layout.">',
          '        <strong>🧩 Interactive App</strong>',
          '        <span>Cards, filters &amp; live state</span>',
          '      </button>',
          '      <button class="idea" type="button" data-starter-prompt="Create a clean personal portfolio or showcase site with featured projects, an about section, and a contact card.">',
          '        <strong>📋 Portfolio &amp; Bio</strong>',
          '        <span>Projects, story &amp; contact</span>',
          '      </button>',
          '    </div>',
          '  </main>',
          '  <script>',
          '    document.querySelectorAll("[data-starter-prompt]").forEach(function (btn) {',
          '      btn.addEventListener("click", function () {',
          '        var p = btn.getAttribute("data-starter-prompt") || "";',
          '        if (window.parent && window.parent !== window) {',
          '          window.parent.postMessage({ source: "__pipegravity_bridge__", type: "starter-prompt", prompt: p }, "*");',
          '        }',
          '      });',
          '    });',
          '  </script>',
          '</body>',
          '</html>',
          '',
        ].join('\n'),
        'utf8',
      );
    }

    scaffoldAgentContextWorkspace(targetDir, rawName);

    initGitRepository(targetDir, {
      createGitignore: true,
      initialBranch: 'main',
    });

    const canonTarget = canonicalWorkspacePath(targetDir);
    recordWorkspaceVisit(canonTarget, canonTarget);
    savePersistedState(persistedState);
    await maybeAutoStartPreview(canonTarget, { forceResetStop: true });

    const snap = await buildSnapshot(canonTarget);
    return {
      isError: false,
      content: [{ type: 'text', text: `Created new project at ${canonTarget}` }],
      structuredContent: snap,
    };
  }

  if (name === 'app_clone_repo') {
    const repoUrl = String(args.repoUrl || '').trim();
    const explicitParent = expandUserPath(args.parentDir);
    const resolvedParent = explicitParent || detectSafeProjectsParentDir(persistedState) || '';
    if (!resolvedParent) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Choose a parent folder where the repository should be cloned first.',
          },
        ],
      };
    }

    const absParent = path.resolve(resolvedParent);
    if (isInstalledPluginCachePath(absParent) || absParent === path.parse(absParent).root) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Please choose a normal projects directory inside your user folder.' }],
      };
    }
    if (!isValidDirectory(absParent)) {
      const grandParent = path.dirname(absParent);
      if (!explicitParent || !isValidDirectory(grandParent)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Parent folder "${absParent}" does not exist yet.` }],
        };
      }
      fs.mkdirSync(absParent, { recursive: true });
    }

    const cloneRes = await cloneGitRepository(repoUrl, absParent, String(args.folderName || ''));
    if (!cloneRes.ok || !cloneRes.targetDir) {
      return {
        isError: true,
        content: [{ type: 'text', text: cloneRes.error || 'Could not clone repository.' }],
      };
    }

    const canonTarget = canonicalWorkspacePath(cloneRes.targetDir);
    recordWorkspaceVisit(canonTarget, canonTarget);
    savePersistedState(persistedState);
    await maybeAutoStartPreview(canonTarget, { forceResetStop: true });

    const snap = await buildSnapshot(canonTarget);
    return {
      isError: false,
      content: [{ type: 'text', text: cloneRes.message || `Cloned repository into ${canonTarget}` }],
      structuredContent: snap,
    };
  }

  if (name === 'app_cloud_auth') {
    const action = String(args.action || '');
    const account = String(args.account || '').trim();
    if (action === 'list_accounts') {
      const cloudAuthResult = await listGcloudAccounts();
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: cloudAuthResult.ok
              ? `Found ${cloudAuthResult.accounts.length} Google Cloud account(s).`
              : cloudAuthResult.error || 'Could not list Google Cloud accounts.',
          },
        ],
        structuredContent: { cloudAuthResult },
      };
    }
    if (action === 'list_projects') {
      const cloudAuthResult = await listGcloudProjects(account);
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: cloudAuthResult.ok
              ? `Found ${cloudAuthResult.projects.length} GCP project(s) for ${account}.`
              : cloudAuthResult.error || `Could not list GCP projects for ${account}.`,
          },
        ],
        structuredContent: { cloudAuthResult },
      };
    }
    if (action === 'login') {
      const cloudAuthResult = await startGcloudLogin(account);
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: cloudAuthResult.ok
              ? cloudAuthResult.message || 'Started Google Cloud browser sign-in.'
              : cloudAuthResult.error || 'Google Cloud sign-in failed.',
          },
        ],
        structuredContent: { cloudAuthResult },
      };
    }
    if (action === 'login_status') {
      const cloudAuthResult = await getGcloudLoginStatus({
        loginId: String(args.loginId || ''),
      });
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: cloudAuthResult.ok
              ? cloudAuthResult.message || `Google Cloud sign-in status: ${cloudAuthResult.status}.`
              : cloudAuthResult.error || 'Google Cloud sign-in failed.',
          },
        ],
        structuredContent: { cloudAuthResult },
      };
    }
    if (action === 'cancel_login') {
      const cloudAuthResult = await cancelGcloudLogin();
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: cloudAuthResult.message || 'Cancelled Google Cloud sign-in.',
          },
        ],
        structuredContent: { cloudAuthResult },
      };
    }
    if (action === 'revoke_account') {
      const cloudAuthResult = await revokeGcloudAccount(account);
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: cloudAuthResult.ok
              ? cloudAuthResult.message || `Removed ${account} from local Google Cloud accounts.`
              : cloudAuthResult.error || `Could not remove ${account}.`,
          },
        ],
        structuredContent: { cloudAuthResult },
      };
    }
    if (action === 'create_project') {
      const cloudAuthResult = await createGcloudProject(
        account,
        String(args.projectId || ''),
        String(args.projectName || ''),
      );
      return {
        isError: false,
        content: [
          {
            type: 'text',
            text: cloudAuthResult.ok
              ? cloudAuthResult.message || `Created GCP project ${cloudAuthResult.createdProjectId}.`
              : cloudAuthResult.error || 'Could not create GCP project.',
          },
        ],
        structuredContent: { cloudAuthResult },
      };
    }
    return {
      isError: true,
      content: [{ type: 'text', text: `Unknown app_cloud_auth action: ${action}` }],
    };
  }

  if (name === 'app_list_gcloud_resources') {
    const wsInfo = resolveRequestWorkspaceInfo(args, { passive: true });
    const wsPath = !wsInfo.unbound && isValidDirectory(wsInfo.ws) ? wsInfo.ws : '';
    const savedCloud = wsPath
      ? detectWorkspaceStack(wsPath, getWorkspaceOverrides(wsPath)).cloud || {}
      : {};
    const account = String(args.account || savedCloud.gcpAccount || '').trim();
    const projectId = String(args.projectId || savedCloud.gcpProjectId || '').trim();
    const region = String(args.region || savedCloud.gcpRegion || '').trim();
    const forceRefresh = Boolean(args.forceRefresh);
    const cloudResourcesResult = await listGcloudProjectResources({
      account,
      projectId,
      region,
      workspacePath: wsPath,
      forceRefresh,
    });
    const totalFound =
      (cloudResourcesResult.services?.length || 0) +
      (cloudResourcesResult.jobs?.length || 0) +
      (cloudResourcesResult.sqlInstances?.length || 0) +
      (cloudResourcesResult.hostingSites?.length || 0);
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: cloudResourcesResult.ok
            ? `Discovered ${totalFound} cloud resource(s) in ${projectId}.`
            : cloudResourcesResult.error || `Could not list resources for ${projectId}.`,
        },
      ],
      structuredContent: { cloudResourcesResult },
    };
  }

  if (name === 'app_toggle_preview') {
    const ws = resolveRequestWorkspace(args);
    return handleTogglePreview(ws, String(args.action || 'start'));
  }

  if (name === 'app_run_step') {
    const ws = resolveRequestWorkspace(args);
    return handleRunStep(
      ws,
      String(args.step || ''),
      Boolean(args.confirmProd),
      args.commitMessage,
    );
  }

  if (name === 'app_cancel_run') {
    const ws = resolveRequestWorkspace(args);
    return handleCancelRun(ws);
  }

  if (name === 'app_create_gcloudignore') {
    const ws = resolveRequestWorkspace(args);
    const ignorePath = path.join(ws, '.gcloudignore');
    if (fs.existsSync(ignorePath)) {
      const snap = await buildSnapshot(ws);
      return {
        isError: false,
        content: [{ type: 'text', text: '.gcloudignore already exists (left unchanged).' }],
        structuredContent: snap,
      };
    }
    const content = [
      '# Added by PipeGravity to keep Cloud Run --source . uploads small and fast',
      '.git/',
      '.github/',
      'node_modules/',
      'test-results/',
      'playwright-report/',
      'blob-report/',
      'coverage/',
      'screenshots/',
      '.env',
      '.env.*',
      '!.env.example',
      '*.log',
      '.DS_Store',
      '',
    ].join('\n');
    fs.writeFileSync(ignorePath, content, 'utf8');
    const snap = await buildSnapshot(ws);
    return {
      isError: false,
      content: [{ type: 'text', text: 'Created .gcloudignore with recommended exclusions.' }],
      structuredContent: snap,
    };
  }

  if (name === 'app_run_format_fix') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const fmtCmd = String(stack.prettier?.formatScript || '').trim();
    if (!fmtCmd) {
      const snap = await buildSnapshot(ws);
      return {
        isError: true,
        content: [{ type: 'text', text: 'No Prettier format command detected in this workspace.' }],
        structuredContent: snap,
      };
    }
    const session = getOrCreateWorkspaceSession(ws);
    if (session.currentRun && session.currentRun.status === 'running') {
      const snap = await buildSnapshot(ws);
      return {
        isError: false,
        content: [{ type: 'text', text: `A step is already running: ${session.currentRun.label}` }],
        structuredContent: snap,
      };
    }
    const startedAt = Date.now();
    const runId = `format_fix-${startedAt}`;
    session.currentRun = {
      runId,
      step: 'fast_check',
      label: 'Prettier Format Fix',
      command: fmtCmd,
      status: 'running',
      startedAt,
      logTail: `$ ${fmtCmd}\n`,
    };
    const child = spawnShellCommand(fmtCmd, { cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] });
    session.activeChild = child;
    const appendOutput = (chunk) => {
      if (!session.currentRun || session.currentRun.runId !== runId) return;
      session.currentRun.logTail = (session.currentRun.logTail + stripAnsi(chunk)).slice(-28000);
    };
    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);
    child.on('close', (code) => {
      if (!session.currentRun || session.currentRun.runId !== runId) return;
      const finishedAt = Date.now();
      session.currentRun.status = code === 0 ? 'passed' : 'failed';
      session.currentRun.finishedAt = finishedAt;
      session.currentRun.exitCode = code;
      session.currentRun.logTail = `${session.currentRun.logTail}\n[${code === 0 ? 'PASSED' : 'FAILED'} · exit ${code ?? 0} · ${((finishedAt - startedAt) / 1000).toFixed(1)}s]\n`.slice(-28000);
      session.activeChild = null;
    });
    const snap = await buildSnapshot(ws);
    return {
      isError: false,
      content: [{ type: 'text', text: `Started Prettier Format Fix: ${fmtCmd}` }],
      structuredContent: snap,
    };
  }

  if (name === 'app_init_git') {
    const ws = resolveRequestWorkspace(args);
    const gitInitResult = initGitRepository(ws, args);
    const snap = await buildSnapshot(ws, { gitInitResult });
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
    const ws = resolveRequestWorkspace(args);
    const branchResult = manageBranch(ws, args);
    const snap = await buildSnapshot(ws, { branchResult });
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
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const collabResult =
      args.action === 'connect_remote' || args.action === 'disconnect_remote'
        ? manageGitRemote(ws, {
            action: args.action === 'disconnect_remote' ? 'disconnect' : 'connect',
            remoteUrl: args.remoteUrl,
            remoteName: args.remoteName || 'origin',
          })
        : args.action === 'fetch_remotes'
          ? await fetchGitRemotesAsync(ws, {
              baseBranch: args.baseBranch || stack.baseBranch,
              githubAccount: args.githubAccount || stack.githubAccount,
              autoFastForward: Boolean(args.autoFastForward),
            })
          : args.action === 'fix_env_gitignore'
            ? ensureEnvGitignored(ws)
            : await githubCollabAction(ws, {
                ...args,
                baseBranch: args.baseBranch || stack.baseBranch,
                githubAccount: args.githubAccount || stack.githubAccount,
              });
    if (
      collabResult.ok &&
      (args.action === 'connect_remote' || args.action === 'publish_repo')
    ) {
      const session = getOrCreateWorkspaceSession(ws);
      if (
        session.currentRun &&
        session.currentRun.step === 'git_sync' &&
        session.currentRun.status !== 'running'
      ) {
        session.currentRun = null;
      }
    }
    const snap = await buildSnapshot(ws, { collabResult });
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

  if (name === 'app_list_pr_metadata') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const meta = await listPrMetadata(ws, {
      baseBranch: args.baseBranch || stack.baseBranch,
      title: args.title || '',
      githubAccount: stack.githubAccount,
    });
    return {
      isError: !meta.ok,
      content: [
        {
          type: 'text',
          text: `PR metadata ready (${meta.availableLabels.length} labels, ${meta.openMilestones.length} open milestones).`,
        },
      ],
      structuredContent: meta,
    };
  }

  if (name === 'app_trace_cloudrun_service') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const service = String(args.service || '').trim();
    const projectId = String(args.projectId || stack.cloud?.gcpProjectId || '').trim();
    const region = String(args.region || stack.cloud?.gcpRegion || '').trim();
    if (!/^[a-z][a-z0-9-]{0,62}$/.test(service) || !projectId || !region) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Provide valid service, project ID, and region to trace.' }],
        structuredContent: { ok: false, error: 'Provide valid service, project ID, and region to trace.' },
      };
    }
    const cloudEnv = buildChildEnv(buildCloudStepEnv(stack.cloud || {}));
    try {
      const raw = execFileSync(
        'gcloud',
        ['run', 'services', 'describe', service, `--project=${projectId}`, `--region=${region}`, '--format=json', '--quiet'],
        { cwd: ws, env: cloudEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 },
      );
      const trace = parseCloudRunServiceTrace(raw);
      return {
        isError: !trace.ok,
        content: [
          {
            type: 'text',
            text: trace.ok
              ? `${trace.service}: SQL=${trace.cloudSqlInstances.join(', ') || 'none'} · DB=${trace.databaseName || 'unknown'} · SA=${trace.runtimeServiceAccount || 'default'}`
              : 'Could not parse Cloud Run service metadata.',
          },
        ],
        structuredContent: trace,
      };
    } catch (err) {
      const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '') : '';
      const msg = stderr || (err instanceof Error ? err.message : 'gcloud describe failed.');
      const reauthRequired = isGcloudReauthError(msg);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: reauthRequired ? 'Google Cloud session expired — click Reconnect Google Cloud.' : msg.slice(0, 260),
          },
        ],
        structuredContent: { ok: false, reauthRequired, error: msg.slice(0, 260) },
      };
    }
  }

  if (name === 'app_set_cloudrun_env_var') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const service = String(args.service || stack.cloud?.stageService || '').trim();
    const projectId = String(args.projectId || stack.cloud?.gcpProjectId || '').trim();
    const region = String(args.region || stack.cloud?.gcpRegion || '').trim();
    const built = buildCloudRunUpdateEnvArgs({
      service,
      projectId,
      region,
      name: String(args.name || ''),
      value: String(args.value ?? ''),
    });
    if (!built.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: built.error }],
        structuredContent: { ok: false, error: built.error },
      };
    }
    const cloudEnv = buildChildEnv(buildCloudStepEnv(stack.cloud || {}));
    const gcloudBin = String(process.env.PIPEGRAVITY_GCLOUD_BIN || 'gcloud').trim() || 'gcloud';
    try {
      execFileSync(gcloudBin, built.args, {
        cwd: ws,
        env: cloudEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 45000,
      });
      return {
        isError: false,
        content: [{ type: 'text', text: `Set ${String(args.name).toUpperCase()} on ${service} (${projectId}, ${region}).` }],
        structuredContent: { ok: true, service, projectId, region, name: String(args.name).toUpperCase() },
      };
    } catch (err) {
      const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '') : '';
      const msg = stderr || (err instanceof Error ? err.message : 'gcloud update failed.');
      const reauthRequired = isGcloudReauthError(msg);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: reauthRequired
              ? 'Google Cloud session expired — click Reconnect Google Cloud in Settings.'
              : msg.slice(0, 300),
          },
        ],
        structuredContent: { ok: false, reauthRequired, error: msg.slice(0, 300) },
      };
    }
  }

  if (name === 'app_check_wif_link_status') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const git = readGitSnapshot(ws, stack.baseBranch);
    const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
    const slugMatch = String(git.remoteUrl || '').match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
    const repoSlug = slugMatch ? slugMatch[1] : '';

    // Parse required vars.* and secrets.* from configured deploy workflow(s) or pipegravity-deploy.yml
    const wfCandidates = Array.from(
      new Set(
        [
          stack.workflows?.stage?.file,
          stack.workflows?.prod?.file,
          '.github/workflows/pipegravity-deploy.yml',
        ].filter(Boolean),
      ),
    );
    const reqVars = [];
    const reqSecrets = [];
    for (const rel of wfCandidates) {
      const fullPath = path.isAbsolute(rel)
        ? rel
        : path.join(ws, rel.startsWith('.github/') ? rel : path.join('.github/workflows', rel));
      try {
        if (fs.existsSync(fullPath)) {
          const parsed = parseWorkflowRequiredEnv(fs.readFileSync(fullPath, 'utf8'));
          reqVars.push(...(parsed.requiredVars || []));
          reqSecrets.push(...(parsed.requiredSecrets || []));
        }
      } catch {
        // unreadable workflow handled cleanly as non-fatal during status check
      }
    }

    /** @type {Record<string, string>} */
    const existingVars = {};
    /** @type {string[]} */
    const existingSecrets = [];
    let readError = '';

    if (!ghAuth.ok) {
      readError = ghAuth.error || 'Reconnect GitHub.';
    } else if (git.remoteUrl) {
      const ghBin = resolveGhBin();
      const ghEnv = buildChildEnv(ghAuth.env);
      try {
        const varRaw = execFileSync(ghBin, ['variable', 'list', '--json', 'name,value'], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 10000,
        });
        const parsedVars = JSON.parse(varRaw || '[]');
        if (Array.isArray(parsedVars)) {
          for (const item of parsedVars) {
            const k = String(item?.name || '').trim();
            if (k) existingVars[k] = String(item?.value || '').trim();
          }
        }
      } catch (err) {
        readError = err instanceof Error ? err.message : 'Could not read GitHub Actions variables.';
      }
      try {
        // Names only — never read or return secret values
        const secRaw = execFileSync(ghBin, ['secret', 'list', '--json', 'name'], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 10000,
        });
        const parsedSecs = JSON.parse(secRaw || '[]');
        if (Array.isArray(parsedSecs)) {
          for (const item of parsedSecs) {
            const s = String(item?.name || '').trim();
            if (s) existingSecrets.push(s);
          }
        }
      } catch {
        // if secret list fails, keep names empty and surface readError if unset
        if (!readError) readError = 'Could not list GitHub Actions secret names.';
      }
    }

    const status = resolveWifLinkCardState({
      repoSlug,
      projectId: stack.cloud?.gcpProjectId || '',
      region: stack.cloud?.gcpRegion || '',
      existingVars,
      existingSecrets,
      requiredVars: reqVars,
      requiredSecrets: reqSecrets,
    });
    const extraVars = reqVars.filter(
      (v) => v && !['GCP_WIF_PROVIDER', 'GCP_DEPLOY_SA', 'GCP_PROJECT_ID', 'GCP_REGION'].includes(v),
    );
    const preview = buildRepoScopedWifPreview({
      repoSlug,
      projectId: stack.cloud?.gcpProjectId || '',
      region: stack.cloud?.gcpRegion || '',
      baseBranch: stack.baseBranch || git.defaultBranch || 'main',
      extraVars,
    });

    return {
      isError: false,
      content: [
        {
          type: 'text',
          text:
            status.state === 'linked'
              ? `GitHub -> GCP Linked (${status.repoSlug || 'repo'} -> ${status.projectId || 'project'}).`
              : status.state === 'missing_secrets'
                ? `WIF variables present; missing secret names: ${status.missingSecrets.join(', ')}.`
                : readError || 'GitHub -> Google Cloud keyless link is not configured yet.',
        },
      ],
      structuredContent: { ok: true, ...status, preview, readError },
    };
  }

  if (name === 'app_apply_ci_strategy') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    if (!args.dryRun) {
      const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
      const ghEnv = ghAuth.ok ? buildChildEnv(ghAuth.env) : buildChildEnv({});
      let ghPermission = '';
      let ghLogin = '';
      try {
        const permRaw = execFileSync(resolveGhBin(), ['repo', 'view', '--json', 'viewerPermission'], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
        });
        ghPermission = String(JSON.parse(permRaw || '{}').viewerPermission || '').trim().toUpperCase();
        ghLogin = String(readGitSnapshot(ws, stack.baseBranch || 'main').ghLogin || stack.githubAccount || '').trim();
      } catch {
        ghPermission = '';
      }
      let codeownersContent = '';
      try {
        const coPath = path.join(ws, '.github', 'CODEOWNERS');
        if (fs.existsSync(coPath)) codeownersContent = fs.readFileSync(coPath, 'utf8');
      } catch {
        codeownersContent = '';
      }
      if (ghPermission) {
        const roleCheck = resolveWorkspaceRole({
          ghPermission,
          codeownersContent,
          ghLogin,
          hasCloudAuth: Boolean(stack.cloud?.gcpAccount && stack.cloud?.gcpProjectId),
        });
        if (!roleCheck.canAdminRepo) {
          const msg =
            roleCheck.codeownersWarning ||
            'Repo Admin/Maintain permission (and CODEOWNERS ownership if configured) is required to update CI workflows.';
          return {
            isError: true,
            content: [{ type: 'text', text: msg }],
            structuredContent: { ok: false, error: msg, codeownersMismatch: roleCheck.codeownersMismatch },
          };
        }
      }
    }
    const strategy = String(args.strategy || stack.github?.ciStrategy || 'keep_existing');
    const baseBranch = String(stack.baseBranch || 'main').trim() || 'main';
    const addons = args.addons && typeof args.addons === 'object' ? args.addons : {};
    const selectedChecks = Array.isArray(args.selectedChecks) ? args.selectedChecks : null;
    const out = args.dryRun
      ? {
          ...buildPipegravityCiWorkflow({
            stackInfo: detectWorkspaceCiStack(ws),
            strategy: /** @type {'keep_existing' | 'basic' | 'standard' | 'strict'} */ (strategy),
            baseBranch,
            addons,
            selectedChecks,
          }),
          status: 'preview',
        }
      : writePipegravityCiWorkflow(ws, {
          strategy: /** @type {'keep_existing' | 'basic' | 'standard' | 'strict'} */ (strategy),
          baseBranch,
          addons,
          selectedChecks,
        });
    if (out.ok && !args.dryRun && ['keep_existing', 'basic', 'standard', 'strict'].includes(strategy)) {
      const prev = getWorkspaceOverrides(ws);
      setWorkspaceOverrides(ws, {
        ...prev,
        github: { ...(prev.github || {}), ciStrategy: strategy },
      });
    }
    return {
      isError: !out.ok,
      content: [{ type: 'text', text: out.message }],
      structuredContent: out,
    };
  }

  if (name === 'app_setup_repo_governance') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const ghBin = resolveGhBin();
    const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
    if (!ghAuth.ok) {
      const msg = ghAuth.error || 'Connect your GitHub account first (gh auth login) before setting up repo protection and workflows.';
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, requiresGithubAuth: true, error: msg },
      };
    }
    const ghEnv = buildChildEnv(ghAuth.env);

    // 1. Require authenticated GitHub account
    try {
      const tok = execFileSync(ghBin, ['auth', 'token'], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      }).trim();
      if (!tok) throw new Error('missing token');
    } catch {
      const msg = 'Connect your GitHub account first (gh auth login) before setting up repo protection and workflows.';
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, requiresGithubAuth: true, error: msg },
      };
    }

    // 2. Require ADMIN or MAINTAIN permission on the target GitHub repo
    let repoSlug = '';
    let ownerHandle = '';
    let viewerPermission = '';
    try {
      const raw = execFileSync(ghBin, ['repo', 'view', '--json', 'nameWithOwner,owner,viewerPermission'], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 7000,
      });
      const parsed = JSON.parse(raw || '{}');
      repoSlug = String(parsed.nameWithOwner || '').trim();
      ownerHandle = String(parsed.owner?.login || '').trim();
      viewerPermission = String(parsed.viewerPermission || '').trim().toUpperCase();
    } catch {
      const msg = 'Could not read GitHub repository permissions. Check your connection and try again.';
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, error: msg },
      };
    }
    if (!repoSlug || !['ADMIN', 'MAINTAIN'].includes(viewerPermission)) {
      const msg = `Repo Admin or Maintain permission is required to configure rulesets and merge settings (current: ${viewerPermission || 'NONE'}).`;
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, insufficientPermission: true, viewerPermission, error: msg },
      };
    }

    const applied = [];
    const skipped = [];
    const errors = [];

    const partial = args.applyOnlyProvided === true;
    const wantSquashOnly = partial ? args.squashOnly : args.squashOnly !== false;
    const wantDisableAutoMerge = partial ? args.disableAutoMerge : args.disableAutoMerge !== false;
    const wantAutoDeleteBranches = partial ? args.autoDeleteBranches : args.autoDeleteBranches !== false;
    const wantReadOnlyActionsToken = partial ? args.readOnlyActionsToken : args.readOnlyActionsToken !== false;
    const wantBlockPrApprovals = partial ? args.blockPrApprovals : undefined;
    const wantSecretScanning = partial ? args.secretScanning : args.secretScanning !== false;
    const hasGranularRulesetToggle =
      typeof args.strictChecks === 'boolean' ||
      typeof args.linearHistory === 'boolean' ||
      typeof args.dismissStale === 'boolean' ||
      typeof args.threadResolution === 'boolean' ||
      typeof args.requireCodeOwnerReview === 'boolean' ||
      args.replaceRequiredChecks === true;
    const wantProtectMainRuleset = partial
      ? args.protectMainRuleset === true || hasGranularRulesetToggle
      : args.protectMainRuleset !== false;

    // 3. Apply selected merge / branch settings only
    const mergePayload = {};
    if (typeof wantSquashOnly === 'boolean') {
      if (wantSquashOnly) {
        mergePayload.allow_squash_merge = true;
        mergePayload.allow_merge_commit = false;
        mergePayload.allow_rebase_merge = false;
      } else {
        mergePayload.allow_squash_merge = true;
        mergePayload.allow_merge_commit = true;
        mergePayload.allow_rebase_merge = true;
      }
    }
    if (typeof wantDisableAutoMerge === 'boolean') {
      mergePayload.allow_auto_merge = !wantDisableAutoMerge;
    }
    if (typeof wantAutoDeleteBranches === 'boolean') {
      mergePayload.delete_branch_on_merge = wantAutoDeleteBranches;
    }
    if (Object.keys(mergePayload).length > 0) {
      try {
        execFileSync(
          ghBin,
          ['api', '-X', 'PATCH', `repos/${repoSlug}`, '--input', '-'],
          {
            cwd: ws,
            env: ghEnv,
            input: JSON.stringify(mergePayload),
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 8000,
          },
        );
        applied.push(
          `merge_settings (${[
            typeof wantSquashOnly === 'boolean' ? (wantSquashOnly ? 'squash-only' : 'all merge methods') : '',
            typeof wantDisableAutoMerge === 'boolean' ? (wantDisableAutoMerge ? 'auto-merge off' : 'auto-merge on') : '',
            typeof wantAutoDeleteBranches === 'boolean'
              ? wantAutoDeleteBranches
                ? 'auto-delete merged branches'
                : 'keep merged branches'
              : '',
          ]
            .filter(Boolean)
            .join(' + ')})`,
        );
      } catch (err) {
        errors.push(`merge_settings: ${String(err?.stderr || err?.message || 'failed').trim()}`);
      }
    } else {
      skipped.push('merge_settings (not selected)');
    }

    // 3b. Optional default read-only Actions token & PR approval block
    if (typeof wantReadOnlyActionsToken === 'boolean' || typeof wantBlockPrApprovals === 'boolean') {
      try {
        let curPerm = { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false };
        try {
          const curRaw = execFileSync(ghBin, ['api', `repos/${repoSlug}/actions/permissions/workflow`], {
            cwd: ws,
            env: ghEnv,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 8000,
          });
          const parsed = JSON.parse(curRaw || '{}');
          if (parsed && typeof parsed === 'object') {
            curPerm = {
              default_workflow_permissions:
                String(parsed.default_workflow_permissions || '').toLowerCase() === 'write' ? 'write' : 'read',
              can_approve_pull_request_reviews: parsed.can_approve_pull_request_reviews === true,
            };
          }
        } catch {
          // Use safe defaults if read fails.
        }
        const nextPerm = {
          default_workflow_permissions:
            typeof wantReadOnlyActionsToken === 'boolean'
              ? wantReadOnlyActionsToken
                ? 'read'
                : 'write'
              : curPerm.default_workflow_permissions,
          can_approve_pull_request_reviews:
            typeof wantBlockPrApprovals === 'boolean'
              ? !wantBlockPrApprovals
              : partial
                ? curPerm.can_approve_pull_request_reviews
                : false,
        };
        execFileSync(
          ghBin,
          ['api', '-X', 'PUT', `repos/${repoSlug}/actions/permissions/workflow`, '--input', '-'],
          {
            cwd: ws,
            env: ghEnv,
            input: JSON.stringify(nextPerm),
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 8000,
          },
        );
        applied.push(
          `actions_workflow_permissions (${nextPerm.default_workflow_permissions}, PR approvals: ${nextPerm.can_approve_pull_request_reviews ? 'allowed' : 'blocked'})`,
        );
      } catch {
        skipped.push('actions_workflow_permissions (not permitted or unsupported)');
      }
    } else {
      skipped.push('actions_workflow_permissions (not selected)');
    }

    // 3c. Optional secret scanning + push protection
    if (typeof wantSecretScanning === 'boolean' && (wantSecretScanning || partial)) {
      try {
        const nextStatus = wantSecretScanning ? 'enabled' : 'disabled';
        execFileSync(
          ghBin,
          ['api', '-X', 'PATCH', `repos/${repoSlug}`, '--input', '-'],
          {
            cwd: ws,
            env: ghEnv,
            input: JSON.stringify({
              security_and_analysis: {
                secret_scanning: { status: nextStatus },
                secret_scanning_push_protection: { status: nextStatus },
              },
            }),
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 8000,
          },
        );
        applied.push(`secret_scanning (${nextStatus})`);
      } catch {
        skipped.push('secret_scanning (requires public repo or GitHub Advanced Security)');
      }
    } else {
      skipped.push('secret_scanning (not selected)');
    }

    // 4. Create or update default protect-main ruleset (only if selected)
    if (wantProtectMainRuleset) {
      const rulesetPayload = buildDefaultProtectMainRuleset({
        requiredCheckContexts: Array.isArray(args.requiredCheckContexts) ? args.requiredCheckContexts : [],
      });
      try {
        const listRaw = execFileSync(ghBin, ['api', `repos/${repoSlug}/rulesets`], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 8000,
        });
        const existing = JSON.parse(listRaw || '[]');
        const match = Array.isArray(existing)
          ? existing.find((r) => r?.name === rulesetPayload.name && r?.target === 'branch') ||
            (hasGranularRulesetToggle
              ? existing.find((r) => String(r?.enforcement || '').toLowerCase() === 'active' && r?.target === 'branch')
              : null)
          : null;
        let payloadToApply = rulesetPayload;
        if (match?.id) {
          let existingDetail = match;
          try {
            const existingDetailRaw = execFileSync(ghBin, ['api', `repos/${repoSlug}/rulesets/${match.id}`], {
              cwd: ws,
              env: ghEnv,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
              timeout: 8000,
            });
            existingDetail = JSON.parse(existingDetailRaw || 'null') || match;
          } catch {
            // Fall back to summary ruleset object.
          }
          if (hasGranularRulesetToggle && Array.isArray(existingDetail?.rules)) {
            const nextRules = existingDetail.rules.map((r) => ({
              ...r,
              parameters: r?.parameters ? { ...r.parameters } : undefined,
            }));
            const findRule = (type) => nextRules.find((r) => String(r?.type || '').toLowerCase() === type);
            if (typeof args.strictChecks === 'boolean') {
              const r = findRule('required_status_checks');
              if (r) {
                r.parameters = { ...(r.parameters || {}), strict_required_status_checks_policy: args.strictChecks };
              }
            }
            if (typeof args.linearHistory === 'boolean') {
              const idx = nextRules.findIndex((r) => String(r?.type || '').toLowerCase() === 'required_linear_history');
              if (args.linearHistory && idx === -1) nextRules.push({ type: 'required_linear_history' });
              if (!args.linearHistory && idx !== -1) nextRules.splice(idx, 1);
            }
            const prRule = findRule('pull_request');
            if (prRule) {
              if (typeof args.dismissStale === 'boolean') {
                prRule.parameters = { ...(prRule.parameters || {}), dismiss_stale_reviews_on_push: args.dismissStale };
              }
              if (typeof args.threadResolution === 'boolean') {
                prRule.parameters = {
                  ...(prRule.parameters || {}),
                  required_review_thread_resolution: args.threadResolution,
                };
              }
              if (typeof args.requireCodeOwnerReview === 'boolean') {
                prRule.parameters = {
                  ...(prRule.parameters || {}),
                  require_code_owner_review: args.requireCodeOwnerReview,
                };
              }
            }
            if (args.replaceRequiredChecks === true && Array.isArray(args.requiredCheckContexts)) {
              const reqContexts = Array.from(
                new Set(args.requiredCheckContexts.map((c) => String(c || '').trim()).filter(Boolean)),
              );
              const reqRule = findRule('required_status_checks');
              if (reqRule) {
                reqRule.parameters = {
                  ...(reqRule.parameters || {}),
                  required_status_checks: reqContexts.map((context) => ({ context })),
                };
              } else if (reqContexts.length > 0) {
                nextRules.push({
                  type: 'required_status_checks',
                  parameters: {
                    strict_required_status_checks_policy: true,
                    do_not_enforce_on_create: false,
                    required_status_checks: reqContexts.map((context) => ({ context })),
                  },
                });
              }
              payloadToApply = {
                ...existingDetail,
                rules: nextRules,
              };
            } else {
              payloadToApply = mergeRulesetRequiredChecks(existingDetail, {
                ...existingDetail,
                rules: nextRules,
              });
            }
          } else {
            payloadToApply = mergeRulesetRequiredChecks(existingDetail, rulesetPayload);
          }
        }
        const method = match?.id ? 'PUT' : 'POST';
        const endpoint = match?.id
          ? `repos/${repoSlug}/rulesets/${match.id}`
          : `repos/${repoSlug}/rulesets`;
        execFileSync(
          ghBin,
          ['api', '-X', method, endpoint, '--input', '-'],
          {
            cwd: ws,
            env: ghEnv,
            input: JSON.stringify(payloadToApply),
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
            timeout: 8000,
          },
        );
        applied.push(`ruleset:${payloadToApply.name || rulesetPayload.name} (${method === 'PUT' ? 'updated' : 'created'})`);
      } catch (err) {
        errors.push(`ruleset: ${String(err?.stderr || err?.message || 'failed').trim()}`);
      }
    } else {
      skipped.push('ruleset (not selected)');
    }

    // 5. Scaffold .github/CODEOWNERS only if missing
    if ((partial ? args.writeCodeowners === true : args.writeCodeowners !== false) && ownerHandle) {
      const codeownersPath = path.join(ws, '.github', 'CODEOWNERS');
      if (fs.existsSync(codeownersPath)) {
        skipped.push('.github/CODEOWNERS (already exists)');
      } else {
        fs.mkdirSync(path.dirname(codeownersPath), { recursive: true });
        fs.writeFileSync(codeownersPath, buildDefaultCodeownersContent(ownerHandle), 'utf8');
        applied.push('.github/CODEOWNERS (created)');
      }
    }

    // 6. Write ordered 4 workflows (only missing or PipeGravity-managed files)
    if (partial ? args.writeWorkflows === true : args.writeWorkflows !== false) {
      const baseBranch = String(stack.baseBranch || 'main').trim() || 'main';
      const ciBuilt = buildPipegravityCiWorkflow({
        stackInfo: detectWorkspaceCiStack(ws),
        strategy: 'basic',
        baseBranch,
      });
      const plan = buildPipegravityFourWorkflowPlan({
        baseBranch,
        stageService: String(stack.cloud?.stageService || ''),
        prodService: String(stack.cloud?.prodService || ''),
        prYaml: ciBuilt.ok ? ciBuilt.yaml : undefined,
      });
      for (const wf of plan.files) {
        const dest = path.join(ws, wf.path);
        if (fs.existsSync(dest)) {
          const cur = fs.readFileSync(dest, 'utf8');
          if (!cur.includes('Managed by PipeGravity')) {
            skipped.push(`${wf.path} (hand-edited, preserved)`);
            continue;
          }
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, wf.yaml, 'utf8');
        applied.push(`${wf.path} (written)`);
      }
    }

    const ok = errors.length === 0;
    const summary = ok
      ? `Repo governance configured for ${repoSlug}. Applied: ${applied.join(', ') || 'none'}.${skipped.length ? ` Skipped: ${skipped.join(', ')}.` : ''}`
      : `Repo governance finished with errors: ${errors.join('; ')}`;
    return {
      isError: !ok,
      content: [{ type: 'text', text: summary }],
      structuredContent: { ok, repoSlug, viewerPermission, applied, skipped, errors },
    };
  }

  if (name === 'app_inspect_gh_hosting_readiness') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const wfDir = path.join(ws, '.github', 'workflows');
    const localWorkflows = [];
    try {
      if (fs.existsSync(wfDir)) {
        for (const entry of fs.readdirSync(wfDir)) {
          if (!/\.ya?ml$/i.test(entry)) continue;
          const full = path.join(wfDir, entry);
          if (fs.statSync(full).isFile()) {
            localWorkflows.push({ file: entry, content: fs.readFileSync(full, 'utf8') });
          }
        }
      }
    } catch {
      // keep empty list if unreadable
    }

    const ghBin = resolveGhBin();
    const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
    if (!ghBin || !ghAuth.ok) {
      const readiness = inspectGithubHostingReadiness({ workflows: localWorkflows });
      const authInfo = resolveHostingAuthStatus({
        usesOidc: readiness.usesOidc,
        configuredAccount: stack.cloud?.gcpAccount || '',
        detectedPrincipal: stack.cloud?.authPrincipal || readiness.authPrincipal || '',
        cliCheck: null,
      });
      return {
        isError: false,
        content: [{ type: 'text', text: ghBin ? 'GitHub not connected — showing local workflow scan only.' : 'GitHub CLI (gh) not found — showing local workflow scan only.' }],
        structuredContent: {
          ok: false,
          queryError: ghBin ? ghAuth.error || 'GitHub account not connected.' : 'GitHub CLI (gh) not installed.',
          ...readiness,
          ...authInfo,
        },
      };
    }

    const ghEnv = buildChildEnv(ghAuth.env);
    let repoSlug = '';
    try {
      const viewRaw = execFileSync(ghBin, ['repo', 'view', '--json', 'nameWithOwner'], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 6000,
      });
      repoSlug = String(JSON.parse(viewRaw || '{}').nameWithOwner || '').trim();
    } catch {
      repoSlug = '';
    }
    if (!repoSlug) {
      const readiness = inspectGithubHostingReadiness({ workflows: localWorkflows });
      const authInfo = resolveHostingAuthStatus({
        usesOidc: readiness.usesOidc,
        configuredAccount: stack.cloud?.gcpAccount || '',
        detectedPrincipal: stack.cloud?.authPrincipal || readiness.authPrincipal || '',
        cliCheck: null,
      });
      return {
        isError: false,
        content: [{ type: 'text', text: 'Could not resolve GitHub repository slug.' }],
        structuredContent: { ok: false, queryError: 'Could not resolve GitHub repository.', ...readiness, ...authInfo },
      };
    }

    const fetchNames = (endpoint, jqExpr) => {
      try {
        const raw = execFileSync(ghBin, ['api', endpoint, '--jq', jqExpr], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 6000,
        });
        const parsed = JSON.parse(raw || '[]');
        return { ok: true, names: Array.isArray(parsed) ? parsed.map((v) => String(v || '').trim()).filter(Boolean) : [] };
      } catch (err) {
        return { ok: false, names: [], error: String(err?.message || 'API request failed') };
      }
    };

    // GitHub Actions Variables are non-secret plaintext config; fetch {name, value} safely.
    // Secrets are strictly names-only — never read, store, log, or return secret values.
    let ghVariableValues = {};
    let varsRes = { ok: false, names: [] };
    try {
      const rawVars = execFileSync(ghBin, ['api', `repos/${repoSlug}/actions/variables`, '--jq', '[.variables[]? | {name, value}]'], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 6000,
      });
      const parsedVars = JSON.parse(rawVars || '[]');
      if (Array.isArray(parsedVars)) {
        const names = [];
        for (const item of parsedVars) {
          const k = String(item?.name || '').trim();
          if (!k) continue;
          names.push(k);
          ghVariableValues[k] = String(item?.value ?? '');
        }
        varsRes = { ok: true, names };
      }
    } catch {
      varsRes = fetchNames(`repos/${repoSlug}/actions/variables`, '[.variables[]?.name]');
    }
    const secretsRes = fetchNames(`repos/${repoSlug}/actions/secrets`, '[.secrets[]?.name]');
    const envsRes = fetchNames(`repos/${repoSlug}/environments`, '[.environments[]?.name]');
    const queryErrors = [
      !varsRes.ok ? 'variables' : '',
      !secretsRes.ok ? 'secrets' : '',
      !envsRes.ok ? 'environments' : '',
    ].filter(Boolean);

    const readiness = inspectGithubHostingReadiness({
      workflows: localWorkflows,
      ghVariables: varsRes.names,
      ghVariableValues,
      ghSecrets: secretsRes.names,
      ghEnvironments: envsRes.names,
    });

    // Non-interactive, timeout-bounded local CLI status check (never hangs, never prints tokens).
    const probeLocalHostingCli = () => {
      const configuredProvider = String(stack.cloud?.provider || readiness.provider || '').toLowerCase();
      const configuredAccount = String(stack.cloud?.gcpAccount || '').trim();
      const cliEnv = buildChildEnv({
        CLOUDSDK_CORE_DISABLE_PROMPTS: '1',
        AWS_PAGER: '',
        ...(configuredAccount ? { CLOUDSDK_CORE_ACCOUNT: configuredAccount } : {}),
      });
      const isAws = configuredProvider === 'aws';
      const isGcp =
        configuredProvider === 'google-cloud-run' ||
        configuredProvider === 'firebase' ||
        (!configuredProvider && Boolean(configuredAccount || stack.cloud?.gcpProjectId));
      if (isAws) {
        try {
          const out = execFileSync('aws', ['sts', 'get-caller-identity', '--query', 'Arn', '--output', 'text'], {
            cwd: ws,
            env: cliEnv,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 3000,
          }).trim();
          if (out) return { status: 'connected', account: out, detail: 'AWS STS identity verified.' };
        } catch (err) {
          const msg = String(err?.stderr || err?.message || '').toLowerCase();
          if (/expired|token|reauth|invalidclienttokenid|unrecognizedclient/i.test(msg)) {
            return { status: 'expired', account: configuredAccount, detail: 'AWS session expired — run aws sso login or Reconnect.' };
          }
          return { status: 'not_connected', account: '', detail: 'AWS CLI not signed in locally.' };
        }
      }
      if (isGcp) {
        try {
          const argsG = ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)', '--quiet'];
          const acct = execFileSync('gcloud', argsG, {
            cwd: ws,
            env: cliEnv,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 3000,
          })
            .trim()
            .split('\n')[0]
            ?.trim();
          if (acct) {
            return { status: 'connected', account: acct, detail: 'gcloud active session verified.' };
          }
          return { status: 'not_connected', account: '', detail: 'No active gcloud account found.' };
        } catch (err) {
          const msg = String(err?.stderr || err?.message || '').toLowerCase();
          if (/reauth|expired|invalid_grant|revoked/i.test(msg)) {
            return { status: 'expired', account: configuredAccount, detail: 'gcloud session expired — run Reconnect to re-authenticate.' };
          }
          return { status: 'not_connected', account: '', detail: 'gcloud CLI not available or not signed in.' };
        }
      }
      return null;
    };

    const authInfo = resolveHostingAuthStatus({
      usesOidc: readiness.usesOidc,
      configuredAccount: stack.cloud?.gcpAccount || '',
      detectedPrincipal: stack.cloud?.authPrincipal || readiness.authPrincipal || '',
      cliCheck: probeLocalHostingCli(),
    });

    const summary = readiness.ready
      ? `GitHub hosting readiness verified for ${repoSlug}: all variables, secrets, and environments are configured.`
      : `Found ${readiness.gaps.length} hosting readiness gap(s) for ${repoSlug}: ${readiness.gaps.map((g) => g.label).join(', ')}.`;
    return {
      isError: false,
      content: [{ type: 'text', text: summary }],
      structuredContent: {
        ok: queryErrors.length === 0,
        repoSlug,
        ...(queryErrors.length > 0 ? { queryError: `Unable to inspect GitHub ${queryErrors.join(', ')}` } : {}),
        ghVariables: varsRes.names,
        ghSecrets: secretsRes.names,
        ghEnvironments: envsRes.names,
        ...readiness,
        ...authInfo,
      },
    };
  }

  if (name === 'app_inspect_gh_security_hygiene') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const ghBin = resolveGhBin();
    const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
    if (!ghBin || !ghAuth.ok) {
      const report = evaluateGithubSecurityHygiene({ accessDenied: true });
      return {
        isError: false,
        content: [{ type: 'text', text: report.summary }],
        structuredContent: report,
      };
    }
    const ghEnv = buildChildEnv(ghAuth.env);
    const readApiJson = (endpoint) => {
      try {
        const raw = execFileSync(ghBin, ['api', endpoint], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 6000,
        });
        return { ok: true, status: 200, data: JSON.parse(raw || 'null') };
      } catch (err) {
        const stderr = String(err?.stderr || err?.message || '');
        const is403 = /\b403\b|forbidden|must have admin|not accessible/i.test(stderr);
        const is404 = /\b404\b|not found/i.test(stderr);
        return { ok: false, status: is403 ? 403 : is404 ? 404 : 500, data: null, error: stderr };
      }
    };

    let repoSlug = '';
    try {
      const viewRaw = execFileSync(ghBin, ['repo', 'view', '--json', 'nameWithOwner'], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 6000,
      });
      repoSlug = String(JSON.parse(viewRaw || '{}').nameWithOwner || '').trim();
    } catch {
      repoSlug = '';
    }
    if (!repoSlug) {
      const report = evaluateGithubSecurityHygiene({ accessDenied: true });
      return {
        isError: false,
        content: [{ type: 'text', text: report.summary }],
        structuredContent: report,
      };
    }

    const repoRes = readApiJson(`repos/${repoSlug}`);
    if (!repoRes.ok || !repoRes.data) {
      const report = evaluateGithubSecurityHygiene({ accessDenied: true });
      return {
        isError: false,
        content: [{ type: 'text', text: report.summary }],
        structuredContent: { repoSlug, ...report },
      };
    }

    const defaultBranch = String(repoRes.data.default_branch || stack.baseBranch || 'main').trim();
    const rulesetsListRes = readApiJson(`repos/${repoSlug}/rulesets`);
    if (rulesetsListRes.status === 403) {
      const report = evaluateGithubSecurityHygiene({ accessDenied: true });
      return {
        isError: false,
        content: [{ type: 'text', text: report.summary }],
        structuredContent: { repoSlug, defaultBranch, ...report },
      };
    }

    const rulesets = [];
    if (rulesetsListRes.ok && Array.isArray(rulesetsListRes.data)) {
      for (const rs of rulesetsListRes.data.slice(0, 10)) {
        if (String(rs?.enforcement || '').toLowerCase() !== 'active') continue;
        if (rs?.target && String(rs.target).toLowerCase() !== 'branch') continue;
        if (Array.isArray(rs?.rules)) {
          rulesets.push(rs);
        } else if (rs?.id) {
          const detail = readApiJson(`repos/${repoSlug}/rulesets/${rs.id}`);
          if (detail.ok && detail.data) rulesets.push(detail.data);
        }
      }
    }

    const bpRes = readApiJson(`repos/${repoSlug}/branches/${encodeURIComponent(defaultBranch)}/protection`);
    const wpRes = readApiJson(`repos/${repoSlug}/actions/permissions/workflow`);
    const envsRes = readApiJson(`repos/${repoSlug}/environments`);
    const hasCodeowners =
      fs.existsSync(path.join(ws, '.github', 'CODEOWNERS')) ||
      fs.existsSync(path.join(ws, 'CODEOWNERS')) ||
      fs.existsSync(path.join(ws, 'docs', 'CODEOWNERS'));

    const report = evaluateGithubSecurityHygiene({
      defaultBranch,
      repo: repoRes.data,
      rulesets,
      branchProtection: bpRes.ok ? bpRes.data : null,
      workflowPermissions: wpRes.ok ? wpRes.data : null,
      environments: envsRes.ok && Array.isArray(envsRes.data?.environments) ? envsRes.data.environments : [],
      hasCodeowners,
      accessDenied: false,
    });

    return {
      isError: false,
      content: [{ type: 'text', text: `GitHub security hygiene for ${repoSlug}: ${report.summary}` }],
      structuredContent: {
        repoSlug,
        defaultBranch,
        settingsUrl: `https://github.com/${repoSlug}/settings/rules`,
        ...report,
      },
    };
  }

  if (name === 'app_ensure_gh_environments') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const ghBin = resolveGhBin();
    const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
    if (!ghBin || !ghAuth.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: ghAuth.error || 'Connect your GitHub account first.' }],
        structuredContent: { ok: false, error: ghAuth.error || 'GitHub account not connected.' },
      };
    }
    const ghEnv = buildChildEnv(ghAuth.env);
    let repoSlug = '';
    let viewerPermission = '';
    try {
      const viewRaw = execFileSync(ghBin, ['repo', 'view', '--json', 'nameWithOwner,viewerPermission'], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 6000,
      });
      const view = JSON.parse(viewRaw || '{}');
      repoSlug = String(view.nameWithOwner || '').trim();
      viewerPermission = String(view.viewerPermission || '').trim().toUpperCase();
    } catch {
      repoSlug = '';
    }
    if (!repoSlug) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Could not resolve GitHub repository.' }],
        structuredContent: { ok: false, error: 'Could not resolve GitHub repository.' },
      };
    }
    if (viewerPermission !== 'ADMIN' && viewerPermission !== 'MAINTAIN') {
      const msg = `Requires GitHub ADMIN or MAINTAIN permission (current: ${viewerPermission || 'NONE'}).`;
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, error: msg, viewerPermission },
      };
    }

    const rawEnvs = Array.isArray(args.environments) ? args.environments : ['staging', 'production'];
    const targetEnvs = Array.from(
      new Set(
        rawEnvs
          .map((e) => String(e || '').trim().toLowerCase())
          .filter((e) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(e)),
      ),
    );
    const created = [];
    const errors = [];
    for (const envName of targetEnvs) {
      try {
        execFileSync(ghBin, ['api', '--method', 'PUT', `repos/${repoSlug}/environments/${envName}`], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 8000,
        });
        created.push(envName);
      } catch (err) {
        errors.push(`${envName}: ${String(err?.stderr || err?.message || 'failed').trim().slice(0, 140)}`);
      }
    }
    const ok = errors.length === 0;
    const msg = ok
      ? `Ensured GitHub Environment(s) on ${repoSlug}: ${created.join(', ')}.`
      : `Could not ensure all environments: ${errors.join('; ')}`;
    return {
      isError: !ok,
      content: [{ type: 'text', text: msg }],
      structuredContent: { ok, repoSlug, created, errors },
    };
  }

  if (name === 'app_github_login_web') {
    const action = String(args.action || 'start').trim().toLowerCase();
    const loginRes =
      action === 'status'
        ? getGithubWebLoginStatus()
        : action === 'cancel'
          ? cancelGithubWebLogin()
          : startGithubWebLogin();
    const snap = loginRes.status === 'completed' ? await buildSnapshot(resolveRequestWorkspace(args)) : undefined;
    return {
      isError: !loginRes.ok,
      content: [{ type: 'text', text: loginRes.ok ? loginRes.message : loginRes.error }],
      structuredContent: snap ? { ...loginRes, snapshot: snap } : loginRes,
    };
  }

  if (name === 'app_logout_github_account') {
    const ws = resolveRequestWorkspace(args);
    const out = logoutGithubAccount(String(args.login || ''));
    if (out.ok) {
      const prev = getWorkspaceOverrides(ws);
      if ((prev.githubAccount || '').toLowerCase() === out.login.toLowerCase()) {
        setWorkspaceOverrides(ws, {
          ...prev,
          githubAccount: '',
          ...(prev.github ? { github: { ...prev.github, account: '' } } : {}),
        });
      }
    }
    const snap = await buildSnapshot(ws);
    return {
      isError: !out.ok,
      content: [
        {
          type: 'text',
          text: out.ok ? `Removed @${out.login} from gh on this machine.` : out.error,
        },
      ],
      structuredContent: { ...snap, logoutResult: out },
    };
  }

  if (name === 'app_clean_merged_branches') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    openPrBranchesCache.delete(`${ws}::${stack.githubAccount || ''}`);
    const res = cleanSquashMergedBranches(ws, {
      baseBranch: String(args.baseBranch || stack.baseBranch || 'main'),
      githubAccount: stack.githubAccount || '',
      prune: true,
    });
    const snap = await buildSnapshot(ws);
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `Deleted ${res.deletedBranches.length} merged branch(es)${res.deletedBranches.length ? `: ${res.deletedBranches.join(', ')}` : ''}.${res.unmergedBranches.length ? ` Kept unmerged: ${res.unmergedBranches.join(', ')}.` : ''}`,
        },
      ],
      structuredContent: { ...snap, cleanupResult: res },
    };
  }

  if (name === 'app_discard_local_branch') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    openPrBranchesCache.delete(`${ws}::${stack.githubAccount || ''}`);
    const isBatch = Array.isArray(args.branchNames);
    const res = isBatch
      ? discardLocalBranches(ws, args.branchNames, {
          baseBranch: stack.baseBranch || 'main',
          confirmed: args.confirmed === true,
        })
      : discardLocalBranch(ws, String(args.branchName || ''), {
          baseBranch: stack.baseBranch || 'main',
        });
    const snap = await buildSnapshot(ws);
    return {
      isError: !res.ok,
      content: [
        {
          type: 'text',
          text: res.ok
            ? isBatch
              ? `Discarded ${res.deletedBranches.length} branch(es).`
              : `Discarded branch "${res.branch}".`
            : res.error || 'Could not discard branch.',
        },
      ],
      structuredContent: { ...snap, discardResult: res },
    };
  }

  if (name === 'app_sync_merged_branch') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    openPrBranchesCache.delete(`${ws}::${stack.githubAccount || ''}`);
    const syncResult = postMergeAutoSync(ws, {
      baseBranch: stack.baseBranch || 'main',
      githubAccount: stack.githubAccount || '',
    });
    const snap = await buildSnapshot(ws);
    return {
      isError: !syncResult.ok,
      content: [
        {
          type: 'text',
          text: syncResult.synced
            ? `Synced merged branch "${syncResult.previousBranch}" → "${syncResult.baseBranch}".`
            : syncResult.reason || 'No auto-sync needed.',
        },
      ],
      structuredContent: { ...snap, postMergeSync: syncResult },
    };
  }

  if (name === 'app_merge_and_cleanup_pr') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    if (args.skipMerge !== true) {
      const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
      const ghEnv = ghAuth.ok ? buildChildEnv(ghAuth.env) : buildChildEnv({});
      let ghPermission = '';
      try {
        const permRaw = execFileSync(resolveGhBin(), ['repo', 'view', '--json', 'viewerPermission'], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
        });
        ghPermission = String(JSON.parse(permRaw || '{}').viewerPermission || '').trim().toUpperCase();
      } catch {
        ghPermission = '';
      }
      if (ghPermission && !['ADMIN', 'MAINTAIN', 'WRITE'].includes(ghPermission)) {
        const msg = 'Builders cannot merge or delete PR branches — wait for a reviewer to approve and merge on GitHub.';
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent: { ok: false, error: msg, viewerPermission: ghPermission },
        };
      }
    }
    const res = await mergeAndCleanupPr(ws, {
      prNumber: args.prNumber || '',
      expectedHeadSha: String(args.expectedHeadSha || '').trim(),
      baseBranch: stack.baseBranch || 'main',
      githubAccount: stack.githubAccount || '',
      skipMerge: args.skipMerge === true,
      readyIfDraft: args.readyIfDraft === true,
    });
    const snap = await buildSnapshot(ws);
    return {
      isError: !res.ok,
      content: [
        {
          type: 'text',
          text: res.ok
            ? `Merged & cleaned up on ${res.baseBranch}. Deleted merged branches: ${res.deletedBranches.join(', ') || 'none'}.${res.unmergedBranches.length ? ` Kept unmerged: ${res.unmergedBranches.join(', ')}.` : ''}`
            : `Merge/cleanup failed: ${res.error}`,
        },
      ],
      structuredContent: { ...snap, mergeResult: res },
    };
  }

  const runWorkflowPreflight = (ws, stack, git, ghEnv, target) => {
    const wfFile = String(stack.workflows?.[target]?.file || '').trim();
    if (!wfFile) {
      return { ok: false, wfFile: '', error: `No workflows.${target}.file configured.`, missingVars: [], missingSecrets: [], settingsUrl: '' };
    }
    const wfPath = path.join(ws, '.github', 'workflows', path.basename(wfFile));
    let requiredVars = [];
    let requiredSecrets = [];
    let optionalSecrets = [];
    try {
      const yamlText = fs.readFileSync(wfPath, 'utf8');
      const parsed = parseWorkflowRequiredEnv(yamlText);
      requiredVars = parsed.requiredVars;
      requiredSecrets = parsed.requiredSecrets;
      optionalSecrets = parsed.optionalSecrets || [];
    } catch {
      return { ok: false, wfFile, error: `Workflow file not found or unreadable: .github/workflows/${path.basename(wfFile)}`, missingVars: [], missingSecrets: [], settingsUrl: '' };
    }
    const ghBin = resolveGhBin();
    const readNames = (kind) => {
      try {
        const raw = execFileSync(ghBin, [kind, 'list', '--json', 'name'], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 8000,
        });
        const arr = JSON.parse(raw || '[]');
        if (!Array.isArray(arr)) return { ok: false, names: [] };
        return { ok: true, names: arr.map((x) => String(x?.name || '').trim()).filter(Boolean) };
      } catch {
        return { ok: false, names: [] };
      }
    };
    const varsRes = requiredVars.length > 0 ? readNames('variable') : { ok: true, names: [] };
    if (!varsRes.ok) {
      return { ok: false, wfFile, error: `Blocked: could not list GitHub Actions variables for ${wfFile}.`, missingVars: [], missingSecrets: [], settingsUrl: '' };
    }
    const secretsRes = requiredSecrets.length > 0 ? readNames('secret') : { ok: true, names: [] };
    if (!secretsRes.ok) {
      return { ok: false, wfFile, error: `Blocked: could not list GitHub Actions secrets for ${wfFile}.`, missingVars: [], missingSecrets: [], settingsUrl: '' };
    }
    const repoUrl = git.remoteWebUrl || git.remoteUrl || '';
    const preflight = evaluateWorkflowPreflight({
      requiredVars,
      requiredSecrets,
      optionalSecrets,
      presentVars: varsRes.names,
      presentSecrets: secretsRes.names,
      repoUrl,
    });
    return { ...preflight, wfFile };
  };

  const resolveRemoteRefSha = (ws, ghEnv, refName) => {
    const cleanRef = String(refName || '').trim();
    if (!cleanRef) return '';
    try {
      const ghBin = resolveGhBin();
      const raw = execFileSync(ghBin, ['api', `repos/:owner/:repo/git/ref/heads/${cleanRef}`, '--jq', '.object.sha'], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 8000,
      }).trim();
      if (/^[0-9a-f]{40}$/i.test(raw)) return raw;
    } catch {
      // fall through
    }
    return '';
  };

  if (name === 'app_check_workflow_preflight') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const git = readGitSnapshot(ws, stack.baseBranch);
    const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
    if (!ghAuth.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: ghAuth.error || 'Reconnect GitHub.' }],
        structuredContent: { ok: false, error: ghAuth.error || 'Reconnect GitHub.', missingVars: [], missingSecrets: [], settingsUrl: '' },
      };
    }
    const target = args.target === 'prod' ? 'prod' : 'stage';
    const ghEnv = buildChildEnv(ghAuth.env);
    const preflight = runWorkflowPreflight(ws, stack, git, ghEnv, target);
    const wfFile = preflight.wfFile || target;
    return {
      isError: !preflight.ok,
      content: [
        {
          type: 'text',
          text: preflight.error
            ? preflight.error
            : preflight.ok
              ? `All required GitHub Actions variables/secrets are present for ${wfFile}.`
              : `Missing GitHub Actions config for ${wfFile}: ${[...preflight.missingVars.map((v) => `var:${v}`), ...preflight.missingSecrets.map((s) => `secret:${s}`)].join(', ')}`,
        },
      ],
      structuredContent: preflight,
    };
  }

  const fetchAllCheckRuns = (ws, ghBin, ghEnv, sha) => {
    const all = [];
    let totalCount = -1;
    let page = 1;
    while (page <= 10) {
      const raw = execFileSync(
        ghBin,
        ['api', `repos/:owner/:repo/commits/${sha}/check-runs?per_page=100&page=${page}`],
        { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 },
      );
      const parsed = JSON.parse(raw || '{}');
      const batch = Array.isArray(parsed?.check_runs) ? parsed.check_runs : null;
      if (!batch || typeof parsed?.total_count !== 'number') {
        return { ok: false, checkRuns: all, totalCount: -1 };
      }
      totalCount = parsed.total_count;
      all.push(...batch);
      if (all.length >= totalCount || batch.length === 0) break;
      page += 1;
    }
    return { ok: all.length === totalCount, checkRuns: all, totalCount };
  };

  const resolveCommitProof = (ws, ghBin, ghEnv, stack, targetSha) => {
    const cleanSha = String(targetSha || '').trim().toLowerCase();
    const baseBranch = stack.baseBranch || 'base';
    if (!/^[0-9a-f]{40}$/.test(cleanSha)) {
      return {
        allowed: false,
        reason: 'Blocked: target commit SHA is empty or not a full 40-character SHA.',
        ciSha: '',
        ci: { ok: false, ciPassed: false, passed: 0, failed: 0, pending: 0, total: 0, error: 'Invalid target SHA' },
      };
    }

    // Find merged PR whose merge commit is this exact SHA
    let mergedPr = null;
    try {
      const raw = execFileSync(ghBin, ['api', `repos/:owner/:repo/commits/${cleanSha}/pulls`], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 8000,
      });
      const arr = JSON.parse(raw || '[]');
      if (Array.isArray(arr)) {
        mergedPr = arr.find(
          (p) => p && p.merged_at && String(p.merge_commit_sha || '').toLowerCase() === cleanSha,
        ) || null;
      }
    } catch {
      mergedPr = null;
    }

    // Always read merged commit's own check-runs, combined status, and check_suite_ids FIRST
    let runsRes;
    try {
      runsRes = fetchAllCheckRuns(ws, ghBin, ghEnv, cleanSha);
    } catch {
      return {
        allowed: false,
        reason: 'Blocked: could not read commit check-runs.',
        ciSha: cleanSha,
        ci: { ok: false, ciPassed: false, passed: 0, failed: 0, pending: 0, total: 0, error: 'Check-runs unavailable' },
      };
    }

    let combinedStatus = { ok: false, state: '', failed: 0, pending: 0, passed: 0, total: 0 };
    try {
      const statusRaw = execFileSync(ghBin, ['api', `repos/:owner/:repo/commits/${cleanSha}/status`], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 8000,
      });
      combinedStatus = parseCombinedCommitStatus(statusRaw);
    } catch {
      combinedStatus = { ok: false, state: 'unavailable', failed: 0, pending: 0, passed: 0, total: 0 };
    }

    // Ignore runs strictly from configured Staging/Production workflow FILES via check_suite_id (never display name!)
    const ignoredCheckSuiteIds = [];
    for (const wfFile of [stack.workflows?.stage?.file, stack.workflows?.prod?.file].filter(Boolean)) {
      try {
        const raw = execFileSync(
          ghBin,
          ['api', `repos/:owner/:repo/actions/workflows/${path.basename(wfFile)}/runs?head_sha=${cleanSha}&per_page=100`],
          { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 },
        );
        const parsed = JSON.parse(raw || '{}');
        for (const r of Array.isArray(parsed?.workflow_runs) ? parsed.workflow_runs : []) {
          if (r?.check_suite_id !== undefined && r?.check_suite_id !== null) {
            ignoredCheckSuiteIds.push(r.check_suite_id);
          }
        }
      } catch {
        // leave unignored (fail-closed)
      }
    }

    const normalizedRuns = runsRes.checkRuns.map((r) => ({
      name: r.name,
      status: r.status,
      conclusion: r.conclusion,
      checkSuiteId: r.check_suite?.id ?? r.checkSuiteId ?? null,
    }));

    // Check if the merged commit itself has ANY failing/pending check or status (none at all is fine for Proof 1)
    const ignoreSuiteSet = new Set(ignoredCheckSuiteIds.map((id) => String(id)));
    let mergedCommitChecksOk = Boolean(runsRes.ok && combinedStatus.ok);
    let mergedCommitReason = '';
    if (!runsRes.ok) {
      mergedCommitReason = `Blocked: incomplete check-runs read (${runsRes.checkRuns.length}/${runsRes.totalCount}).`;
    } else if (!combinedStatus.ok) {
      mergedCommitReason = `Blocked: merged commit status is ${combinedStatus.state || 'unavailable'}.`;
    } else {
      for (const r of normalizedRuns) {
        const sid = r.checkSuiteId;
        if (sid !== undefined && sid !== null && ignoreSuiteSet.has(String(sid))) continue;
        const st = String(r.status || '').toLowerCase();
        const conc = String(r.conclusion || '').toLowerCase();
        if (st !== 'completed') {
          mergedCommitChecksOk = false;
          mergedCommitReason = `Blocked: merged commit check "${r.name || 'check'}" is still pending.`;
          break;
        }
        if (conc !== 'success' && conc !== 'skipped' && conc !== 'neutral') {
          mergedCommitChecksOk = false;
          mergedCommitReason = `Blocked: merged commit check "${r.name || 'check'}" failed (${conc || 'failure'}).`;
          break;
        }
      }
    }

    // Proof 1: Same content (merged PR checks + combined status green, merged commit clean, AND tree SHAs match)
    let prPassedCheckNames = [];
    if (mergedPr && mergedPr.head?.sha) {
      const prHeadSha = String(mergedPr.head.sha).trim().toLowerCase();
      let prChecks = { ok: false, ciPassed: false, passed: 0, failed: 0, pending: 0, total: 0, passingChecks: [] };
      let prCombinedOk = false;
      try {
        const prRunsRes = fetchAllCheckRuns(ws, ghBin, ghEnv, prHeadSha);
        if (prRunsRes.ok) {
          prChecks = parseCommitCheckRuns(JSON.stringify({ check_runs: prRunsRes.checkRuns }));
          prPassedCheckNames = (prChecks.passingChecks || [])
            .filter((c) => {
              const st = String(c.state || '').toLowerCase();
              return st === 'success' || st === 'pass';
            })
            .map((c) => c.name);
        }
      } catch {
        // Proof 1 falls through to Proof 2
      }
      try {
        const prStatusRaw = execFileSync(ghBin, ['api', `repos/:owner/:repo/commits/${prHeadSha}/status`], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 8000,
        });
        prCombinedOk = parseCombinedCommitStatus(prStatusRaw).ok;
      } catch {
        prCombinedOk = false;
      }
      let prHeadTreeSha = '';
      let mergeCommitTreeSha = '';
      try {
        prHeadTreeSha = execFileSync(
          ghBin,
          ['api', `repos/:owner/:repo/git/commits/${prHeadSha}`, '--jq', '.tree.sha'],
          { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 },
        ).trim();
        mergeCommitTreeSha = execFileSync(
          ghBin,
          ['api', `repos/:owner/:repo/git/commits/${cleanSha}`, '--jq', '.tree.sha'],
          { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 },
        ).trim();
      } catch {
        prHeadTreeSha = '';
        mergeCommitTreeSha = '';
      }
      const p1 = verifySameContentProof({
        merged: true,
        prChecksPassed: prChecks.ciPassed,
        prCombinedStatusOk: prCombinedOk,
        mergedCommitChecksOk,
        mergedCommitReason,
        prHeadTreeSha,
        mergeCommitTreeSha,
      });
      if (p1.allowed) {
        return {
          allowed: true,
          reason: '',
          proof: 'same_content',
          ciSha: cleanSha,
          ci: { ...prChecks, ciPassed: true },
        };
      }
      // If the merged commit itself failed/pending or PR status failed/pending, block immediately!
      if (!prCombinedOk) {
        return {
          allowed: false,
          reason: p1.reason,
          proof: '',
          ciSha: cleanSha,
          ci: { ...prChecks, ok: false, ciPassed: false },
        };
      }
      if (!mergedCommitChecksOk) {
        return {
          allowed: false,
          reason: mergedCommitReason || p1.reason,
          proof: '',
          ciSha: cleanSha,
          ci: { ...prChecks, ok: false, ciPassed: false },
        };
      }
      // Item 6: If the merged PR's own check failed, name the failing check instead of saying "CI has not run"
      if (Array.isArray(prChecks.failingChecks) && prChecks.failingChecks.length > 0) {
        const failedNames = prChecks.failingChecks.map((c) => c.name || 'check').join(', ');
        return {
          allowed: false,
          reason: `Blocked: merged PR check failed (${failedNames}).`,
          proof: '',
          ciSha: cleanSha,
          ci: { ...prChecks, ok: false, ciPassed: false },
        };
      }
    }

    // Proof 2: Checks on the commit itself (paginated check-runs + combined status + event=push via check_suite_id)
    const pushCheckSuiteIds = [];
    try {
      const raw = execFileSync(
        ghBin,
        ['api', `repos/:owner/:repo/actions/runs?head_sha=${cleanSha}&event=push&per_page=100`],
        { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 },
      );
      const parsed = JSON.parse(raw || '{}');
      for (const r of Array.isArray(parsed?.workflow_runs) ? parsed.workflow_runs : []) {
        if (r?.check_suite_id !== undefined && r?.check_suite_id !== null) {
          pushCheckSuiteIds.push(r.check_suite_id);
        }
      }
    } catch {
      // fail-closed
    }

    const p2 = evaluateCommitChecksProof({
      checkRuns: normalizedRuns,
      totalCheckCount: runsRes.totalCount,
      combinedStatus,
      ignoredCheckSuiteIds,
      hasMergedPr: Boolean(mergedPr),
      prPassedCheckNames,
      pushCheckSuiteIds,
      baseBranch,
    });
    const ciSummary = parseCommitCheckRuns(JSON.stringify({ check_runs: runsRes.checkRuns }));
    return {
      allowed: p2.allowed,
      reason: p2.reason,
      proof: p2.allowed ? 'commit_checks' : '',
      ciSha: cleanSha,
      ci: { ...ciSummary, ok: runsRes.ok, ciPassed: p2.allowed },
    };
  };

  const resolveOpenPrForMerge = (ws, ghBin, ghEnv) => {
    let prUrl = '';
    let prHeadSha = '';
    let ci = { ok: false, ciPassed: false, passed: 0, failed: 0, pending: 0, total: 0, error: '' };
    try {
      const viewRaw = execFileSync(ghBin, ['pr', 'view', '--json', 'url,state,headRefOid,mergeCommit'], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 8000,
      });
      const prInfo = parseMergedPrInfo(viewRaw);
      if (prInfo.state === 'OPEN' && prInfo.url) {
        prUrl = prInfo.url;
        prHeadSha = prInfo.headRefOid;
        try {
          const checksRaw = execFileSync(ghBin, ['pr', 'checks', '--json', 'name,state,bucket,link'], {
            cwd: ws,
            env: ghEnv,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 10000,
          });
          ci = parseGhCiStatus(checksRaw);
        } catch (err) {
          const out = String(err?.stdout || '');
          if (out.trim().startsWith('[')) ci = parseGhCiStatus(out);
        }
      }
    } catch {
      // no open PR
    }
    return { prUrl, prHeadSha, ci };
  };

  if (name === 'app_get_ci_status') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const git = readGitSnapshot(ws, stack.baseBranch);
    const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
    if (!ghAuth.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: ghAuth.error || 'Reconnect GitHub.' }],
        structuredContent: { ok: false, error: ghAuth.error || 'Reconnect GitHub.' },
      };
    }
    const ghBin = resolveGhBin();
    const ghEnv = buildChildEnv(ghAuth.env);
    const stageTarget = resolveDeployWorkflowTarget(stack, 'stage');
    const prodTarget = resolveDeployWorkflowTarget(stack, 'prod');
    const stageRef = stageTarget.ref;
    const prodRef = prodTarget.ref;
    const stageRemoteSha = stageTarget.file ? resolveRemoteRefSha(ws, ghEnv, stageRef) : '';
    const prodRemoteSha = prodTarget.file ? resolveRemoteRefSha(ws, ghEnv, prodRef) : '';
    const remoteSha = prodRemoteSha || stageRemoteSha;
    let headSha = '';
    try {
      headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: ws,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 3000,
      }).trim();
    } catch {
      headSha = '';
    }
    // Open PR checks are strictly for Merge (never affect base commit deploy proof)
    const openPr = resolveOpenPrForMerge(ws, ghBin, ghEnv);
    // Stage & Prod proofs are resolved SEPARATELY on their own configured remote ref SHAs
    // (works whether configured via workflows.{stage,prod} OR gates.{deployStage,deployProd})
    const stageProof = stageTarget.file
      ? resolveCommitProof(ws, ghBin, ghEnv, stack, stageRemoteSha)
      : { allowed: false, reason: 'No staging workflow configured.', ciSha: '', ci: openPr.ci };
    const prodProof = prodTarget.file
      ? prodRef === stageRef && stageRemoteSha === prodRemoteSha
        ? stageProof
        : resolveCommitProof(ws, ghBin, ghEnv, stack, prodRemoteSha)
      : { allowed: false, reason: 'No production workflow configured.', ciSha: '', ci: openPr.ci };

    const isSharedDeployWorkflow = Boolean(
      stageTarget.file &&
        prodTarget.file &&
        stageTarget.file === prodTarget.file &&
        stageRef === prodRef,
    );
    const fetchRunHistory = (file, ref, target, shared) => {
      if (!file) return { latest: null, lastSuccess: null };
      try {
        const cmdArgs = [
          'run',
          'list',
          '--workflow',
          file,
          ...(ref ? ['--branch', ref] : []),
          '--limit',
          '10',
          '--json',
          'databaseId,url,status,conclusion,headSha,displayTitle,createdAt,updatedAt',
        ];
        const raw = execFileSync(ghBin, cmdArgs, {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 8000,
        });
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr) || arr.length === 0) return { latest: null, lastSuccess: null };
        // Enrich top runs with jobs when Stage & Prod share one workflow file so
        // BOTH successes AND failures/active runs route strictly by executed job!
        const enriched = shared
          ? arr.slice(0, 6).map((r) => {
              if (r?.databaseId) {
                try {
                  const jRaw = execFileSync(
                    ghBin,
                    ['run', 'view', String(r.databaseId), '--json', 'jobs'],
                    { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 6000 },
                  );
                  return { ...r, jobs: JSON.parse(jRaw || '{}').jobs || [] };
                } catch {
                  return { ...r, jobs: [] };
                }
              }
              return r;
            })
          : arr;
        const expectedEnv = target === 'prod' ? 'production' : 'staging';
        const targetRuns = shared
          ? enriched.filter((r) => classifyDeployWorkflowRun(r).environment === expectedEnv)
          : enriched;
        const lastSuccess = resolveLastSuccessfulTargetRun(enriched, target, shared);
        // Prefer any active run (queued/in_progress) strictly for this target environment
        let chosen = findActiveWorkflowRun(targetRuns) || targetRuns[0] || null;
        if (chosen && chosen.databaseId && String(chosen.status || '').toLowerCase() !== 'completed') {
          try {
            const jobRaw = Array.isArray(chosen.jobs)
              ? JSON.stringify({ jobs: chosen.jobs })
              : execFileSync(
                  ghBin,
                  ['run', 'view', String(chosen.databaseId), '--json', 'jobs'],
                  {
                    cwd: ws,
                    env: ghEnv,
                    encoding: 'utf8',
                    stdio: ['ignore', 'pipe', 'ignore'],
                    timeout: 6000,
                  },
                );
            const parsedJobs = JSON.parse(jobRaw || '{}');
            const summary = summarizeGhRunJobs(parsedJobs.jobs);
            chosen = { ...chosen, ...summary };
          } catch {
            // keep chosen without jobs
          }
        }
        return { latest: chosen, lastSuccess, queryError: '' };
      } catch (err) {
        return {
          latest: null,
          lastSuccess: null,
          queryError: String(err?.message || 'Unable to verify upstream status'),
        };
      }
    };
    const stageHistory = fetchRunHistory(stageTarget.file, stageRef, 'stage', isSharedDeployWorkflow);
    const prodHistory = fetchRunHistory(prodTarget.file, prodRef, 'prod', isSharedDeployWorkflow);
    const rollbackWfFile = String(stack.workflows?.rollback?.file || '').trim();
    const rollbackHistory = rollbackWfFile
      ? fetchRunHistory(rollbackWfFile, prodRef, 'prod', false)
      : { latest: null, lastSuccess: null, queryError: '' };
    const stageRun = stageHistory.latest;
    const prodRun = prodHistory.latest;
    const rollbackRun = rollbackHistory.latest;
    if (stageRun) syncGhDeployRunIntoSession(ws, stack, 'stage', stageTarget.file, stageRun, ghBin, ghEnv);
    if (prodRun) syncGhDeployRunIntoSession(ws, stack, 'prod', prodTarget.file, prodRun, ghBin, ghEnv);
    const stageValidForHead = isStageRunValidForHead(stageHistory.lastSuccess || stageRun, prodRemoteSha || stageRemoteSha);
    const gates = {
      stage: stageProof.allowed
        ? evaluateWorkflowDispatchGate({
            target: 'stage',
            headSha: stageRemoteSha,
            ciSha: stageProof.ciSha,
            ci: stageProof.ci,
            hasStage: Boolean(stack.workflows?.stage?.file),
            stageRun,
          })
        : { allowed: false, reason: stageProof.reason },
      prod: prodProof.allowed
        ? evaluateWorkflowDispatchGate({
            target: 'prod',
            headSha: prodRemoteSha,
            ciSha: prodProof.ciSha,
            ci: prodProof.ci,
            hasStage: Boolean(stack.workflows?.stage?.file),
            stageRun: stageHistory.lastSuccess || stageRun,
            prodRun,
            confirmProd: true,
          })
        : { allowed: false, reason: prodProof.reason },
    };
    const session = getOrCreateWorkspaceSession(ws);
    const pState = getProjectState(ws);
    const stepHistory = pState.stepHistory || {};
    const stageDeployedSha = String(stageHistory.lastSuccess?.headSha || '');
    const prodDeployedSha = String(prodHistory.lastSuccess?.headSha || '');

    // Query live ground-truth Cloud Run image digests independently for Stage & Prod
    // (never reuse a stale cached digest as proof that Production matches Staging!).
    const hasStageSvc = Boolean(stack.cloud?.stageService && stack.cloud?.gcpProjectId && stack.cloud?.gcpRegion);
    const hasProdSvc = Boolean(stack.cloud?.prodService && stack.cloud?.gcpProjectId && stack.cloud?.gcpRegion);
    const [liveStageImg, liveProdImg] = await Promise.all([
      hasStageSvc
        ? describeCloudRunServiceImage({
            service: stack.cloud.stageService,
            projectId: stack.cloud.gcpProjectId,
            region: stack.cloud.gcpRegion,
            account: stack.cloud.gcpAccount,
          }).catch(() => '')
        : Promise.resolve(''),
      hasProdSvc
        ? describeCloudRunServiceImage({
            service: stack.cloud.prodService,
            projectId: stack.cloud.gcpProjectId,
            region: stack.cloud.gcpRegion,
            account: stack.cloud.gcpAccount,
          }).catch(() => '')
        : Promise.resolve(''),
    ]);
    const stageDeployedDigest = String(liveStageImg || '').trim();
    const prodDeployedDigest = String(liveProdImg || '').trim();
    // Update cached lastStageImage purely for auto-binding workflow inputs on dispatch — never for Up to Date proof
    if (stageDeployedDigest && stageDeployedDigest !== pState.lastStageImage) {
      pState.lastStageImage = stageDeployedDigest;
      persistProjectState(ws, pState);
    }
    const stageCiRaw = stageProof.ci;
    const baseBranchForCi = String(stack.baseBranch || git.defaultBranch || 'main').trim();
    const targetShaForCi = stageRemoteSha || prodRemoteSha || remoteSha;
    let targetCiStatus =
      !stageCiRaw || stageCiRaw.total === 0
        ? stageTarget.file
          ? 'missing'
          : 'idle'
        : stageCiRaw.pending > 0
          ? 'in_progress'
          : stageCiRaw.failed > 0
            ? 'failure'
            : stageCiRaw.ciPassed
              ? 'success'
              : 'missing';
    let targetCiUrl = '';
    let targetCiRunId = '';
    let targetCiReason = '';
    let targetCiWorkflowName = '';
    let targetCiWorkflowFile = '';
    // Always evaluate GitHub Actions check workflows strictly on the exact default-branch
    // HEAD SHA, ignoring deploy/promote/rollback workflows and failing closed on error or
    // during the initial post-merge grace window when 0 check runs exist yet.
    if (targetShaForCi) {
      let runsOnExactSha = [];
      let ciQueryError = '';
      try {
        const queuedRaw = execFileSync(
          ghBin,
          [
            'run',
            'list',
            '--commit',
            targetShaForCi,
            '--branch',
            baseBranchForCi,
            '--limit',
            '30',
            '--json',
            'databaseId,status,conclusion,headSha,url,workflowName,path',
          ],
          { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 6000 },
        );
        const queuedArr = JSON.parse(queuedRaw || '[]');
        runsOnExactSha = Array.isArray(queuedArr) ? queuedArr : [];
      } catch (err) {
        ciQueryError = String(err?.message || 'Unable to check CI status');
      }
      const readiness = evaluateHeadCiReadiness({
        runs: runsOnExactSha,
        headSha: targetShaForCi,
        baseBranch: baseBranchForCi,
        queryError: ciQueryError || null,
        fallbackCi: stageCiRaw,
      });
      targetCiStatus = readiness.status;
      targetCiUrl = readiness.url;
      targetCiRunId = readiness.runId;
      targetCiReason = readiness.reason;
      targetCiWorkflowName = readiness.workflowName;
      targetCiWorkflowFile = readiness.workflowFile;
    }
    // Fail-closed two-level role detection: GitHub repo permission checked FIRST (wins over CODEOWNERS),
    // plus independent cloud/hosting provider credentials.
    let ghPermission = '';
    try {
      const permRaw = execFileSync(ghBin, ['repo', 'view', '--json', 'viewerPermission'], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      });
      ghPermission = String(JSON.parse(permRaw || '{}').viewerPermission || '');
    } catch {
      ghPermission = '';
    }
    let codeownersContent = '';
    try {
      const coPath = path.join(ws, '.github', 'CODEOWNERS');
      if (fs.existsSync(coPath)) {
        codeownersContent = fs.readFileSync(coPath, 'utf8');
      }
    } catch {
      codeownersContent = '';
    }
    const roleInfo = resolveWorkspaceRole({
      ghPermission,
      codeownersContent,
      ghLogin: String(git.ghLogin || stack.githubAccount || '').trim(),
      hasCloudAuth: Boolean(stack.cloud?.gcpAccount && stack.cloud?.gcpProjectId),
      cloudProjectId: stack.cloud?.gcpProjectId || '',
    });
    const releaseState = computeReleasePipelineState({
      baseBranch: baseBranchForCi,
      targetBranchSha: targetShaForCi,
      roleInfo,
      hasLocalChecks: Boolean(stack.gates?.fullVerify || stack.gates?.fastCheck || stack.gates?.e2eTest),
      localCheckStatus:
        stepHistory.full_verify?.status === 'running' || stepHistory.fast_check?.status === 'running'
          ? 'running'
          : stepHistory.full_verify?.status === 'passed' || stepHistory.fast_check?.status === 'passed'
            ? 'passed'
            : stepHistory.full_verify?.status === 'failed' || stepHistory.fast_check?.status === 'failed'
              ? 'failed'
              : 'idle',
      dirtyCount: Number(git.changedCount || 0),
      aheadCount: Number(git.aheadCount || 0),
      behindCount: Number(git.behindCount || 0),
      hasOpenPr: Boolean(openPr.prUrl),
      prUrl: openPr.prUrl,
      prChecks: openPr.ci,
      targetCi: {
        status: targetCiStatus,
        passed: Number(stageCiRaw?.passed || 0),
        total: Number(stageCiRaw?.total || 0),
        failed: Number(stageCiRaw?.failed || 0),
        pending: Number(stageCiRaw?.pending || 0),
        url: targetCiUrl,
        runId: targetCiRunId,
        workflowName: targetCiWorkflowName,
        workflowFile: targetCiWorkflowFile,
        reason: targetCiReason,
        sha: targetShaForCi,
      },
      stageConfigured: Boolean(stageTarget.file || stack.gates?.deployStage || stack.gates?.deployStageFast),
      stageQueryError: String(stageHistory.queryError || ''),
      stageRun,
      stageDeployedSha,
      stageDeployedDigest,
      stageHealthy: stepHistory.deploy_stage?.health?.ok !== false,
      stageE2eConfigured: Boolean(stack.gates?.stageE2e),
      stageE2eStatus:
        stepHistory.stage_e2e?.status === 'running' ||
        stepHistory.stage_e2e?.status === 'passed' ||
        stepHistory.stage_e2e?.status === 'failed'
          ? stepHistory.stage_e2e.status
          : 'idle',
      prodConfigured: Boolean(prodTarget.file || stack.gates?.deployProd),
      prodRun,
      prodDeployedSha,
      prodDeployedDigest,
      hasLiveCloudServices: Boolean(hasStageSvc && hasProdSvc),
      prodHealthy: stepHistory.deploy_prod?.health?.ok !== false,
      rollbackConfigured: Boolean(rollbackWfFile || stack.gates?.rollbackProd),
      rollbackRun,
      hasPreviousProdRevision: Boolean(prodHistory.lastSuccess || stepHistory.deploy_prod?.status === 'passed'),
    });
    // Scan ALL open PRs ready to merge + local merged/stale branches (project-agnostic)
    let openPrs = [];
    try {
      const prsRaw = execFileSync(
        ghBin,
        [
          'pr',
          'list',
          '--state',
          'open',
          '--limit',
          '20',
          '--json',
          'number,title,headRefName,baseRefName,headRefOid,isDraft,mergeable,mergeStateStatus,statusCheckRollup,url',
        ],
        { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 },
      );
      openPrs = summarizeOpenPrs(JSON.parse(prsRaw || '[]'));
    } catch {
      openPrs = [];
    }
    let staleMergedBranches = [];
    try {
      // Prune stale remote-tracking refs so deleted PR branches stay clean locally
      try {
        execFileSync('git', ['fetch', '--prune', 'origin'], {
          cwd: ws,
          env: ghEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'ignore', 'ignore'],
          timeout: 6000,
        });
      } catch {
        // non-fatal offline / no-remote fallback
      }
      const baseRefForMerged = String(stack.baseBranch || git.defaultBranch || 'main').trim();
      const localRaw = execFileSync('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
        cwd: ws,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 4000,
      });
      const mergedRaw = execFileSync('git', ['branch', '--merged', baseRefForMerged, '--format=%(refname:short)'], {
        cwd: ws,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 4000,
      });
      const localBranches = localRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const mergedBranches = mergedRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      staleMergedBranches = classifyStaleMergedBranches({
        localBranches,
        mergedBranches,
        baseBranch: baseRefForMerged,
        currentBranch: git.branch,
        dirtyCount: Number(git.changedCount || 0),
      }).cleanableBranches;
    } catch {
      staleMergedBranches = [];
    }
    const result = {
      ok: true,
      branch: git.branch,
      headSha,
      remoteSha,
      stageRef,
      prodRef,
      stageRemoteSha,
      prodRemoteSha,
      ciSha: openPr.prHeadSha || stageProof.ciSha || prodProof.ciSha,
      prHeadSha: openPr.prHeadSha,
      prUrl: openPr.prUrl,
      openPrs,
      staleMergedBranches,
      ci: openPr.prUrl ? openPr.ci : stageProof.ci,
      stageRun,
      prodRun,
      rollbackRun,
      stageLastSuccessRun: stageHistory.lastSuccess,
      prodLastSuccessRun: prodHistory.lastSuccess,
      stageDeployedSha,
      stageDeployedDigest,
      prodDeployedSha,
      prodDeployedDigest,
      stageValidForHead,
      gates,
      releaseState,
      currentRun: session.currentRun ? { ...session.currentRun } : null,
      steps: stepHistory,
    };
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `Stage: ${gates.stage.allowed ? 'ready' : gates.stage.reason} · Prod: ${gates.prod.allowed ? 'ready' : gates.prod.reason}`,
        },
      ],
      structuredContent: result,
    };
  }

  if (name === 'app_update_pr_branch') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const built = buildUpdatePrBranchArgs(args.prNumber);
    if (!built.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: built.error }],
        structuredContent: { ok: false, error: built.error },
      };
    }
    const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
    if (!ghAuth.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: ghAuth.error || 'Reconnect GitHub.' }],
        structuredContent: { ok: false, error: ghAuth.error || 'Reconnect GitHub.' },
      };
    }
    try {
      execFileSync(resolveGhBin(), built.args, {
        cwd: ws,
        env: buildChildEnv(ghAuth.env),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 20000,
      });
      return {
        isError: false,
        content: [{ type: 'text', text: `Updated PR #${String(args.prNumber).trim()} with latest base branch.` }],
        structuredContent: { ok: true, prNumber: String(args.prNumber).trim() },
      };
    } catch (err) {
      const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '') : '';
      const msg = (stderr || (err instanceof Error ? err.message : 'Could not update PR branch.')).trim();
      return {
        isError: true,
        content: [{ type: 'text', text: msg.slice(0, 260) }],
        structuredContent: { ok: false, error: msg.slice(0, 260) },
      };
    }
  }

  if (name === 'app_get_workflow_run_failure') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const runId = String(args.runId || '').trim();
    if (!/^\d+$/.test(runId)) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Provide a numeric GitHub Actions run ID.' }],
        structuredContent: { ok: false, error: 'Provide a numeric GitHub Actions run ID.' },
      };
    }
    const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
    if (!ghAuth.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: ghAuth.error || 'Reconnect GitHub.' }],
        structuredContent: { ok: false, error: ghAuth.error || 'Reconnect GitHub.' },
      };
    }
    const ghBin = resolveGhBin();
    const ghEnv = buildChildEnv(ghAuth.env);
    let rawLog = '';
    try {
      rawLog = execFileSync(ghBin, ['run', 'view', runId, '--log-failed'], {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15000,
      });
    } catch (err) {
      const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr || '') : '';
      const stdout = err && typeof err === 'object' && 'stdout' in err ? String(err.stdout || '') : '';
      rawLog = stdout || stderr;
    }
    const parsed = parseGhFailedRunLog(rawLog);
    const missingEnvVar = parseMissingCloudRunEnvVar(rawLog);
    const reauthRequired = isGcloudReauthError(rawLog);
    const workflowName = String(args.workflowName || 'workflow').trim();
    const runUrl = String(args.runUrl || '').trim();
    const repoMatch = runUrl.match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i);
    const secretsSettingsUrl = repoMatch
      ? `https://github.com/${repoMatch[1]}/settings/secrets/actions`
      : '';
    const prompt = buildWorkflowFixInChatPrompt({
      workflowName,
      runId,
      runUrl,
      jobName: parsed.jobName,
      stepName: parsed.stepName,
      errorLines: parsed.errorLines,
      fastCheck: stack.gates?.fastCheck || '',
      missingSecrets: parsed.missingSecrets,
      secretsSettingsUrl,
    });
    return {
      isError: false,
      content: [{ type: 'text', text: parsed.summary }],
      structuredContent: {
        ok: true,
        runId,
        runUrl,
        workflowName,
        secretsSettingsUrl,
        missingEnvVar,
        reauthRequired,
        ...parsed,
        prompt,
      },
    };
  }

  if (name === 'app_dispatch_workflow') {
    if (Object.prototype.hasOwnProperty.call(args, 'ref')) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Blocked: caller ref override is not allowed; ref comes only from configuration.',
          },
        ],
        structuredContent: {
          allowed: false,
          reason: 'Blocked: caller ref override is not allowed; ref comes only from configuration.',
        },
      };
    }
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const git = readGitSnapshot(ws, stack.baseBranch);
    const target = args.target === 'prod' ? 'prod' : 'stage';
    const ghAuth = resolveGhAccountEnvStrict(stack.githubAccount || '');
    if (!ghAuth.ok) {
      return {
        isError: true,
        content: [{ type: 'text', text: ghAuth.error || 'Reconnect GitHub.' }],
        structuredContent: { allowed: false, reason: ghAuth.error || 'Reconnect GitHub.' },
      };
    }
    const wf = target === 'prod' ? stack.workflows?.prod : stack.workflows?.stage;
    if (!wf?.file) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `No workflows.${target}.file configured in .pipegravity.json.`,
          },
        ],
      };
    }
    const ghBin = resolveGhBin();
    const ghEnv = buildChildEnv(ghAuth.env);
    const ref = String(wf.ref || stack.baseBranch || '').trim();
    const remoteSha = resolveRemoteRefSha(ws, ghEnv, ref);
    if (target === 'prod') {
      if (args.confirmProd !== true) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Production workflow dispatch blocked: explicit confirmProd: true is required.' }],
          structuredContent: { allowed: false, reason: 'Production workflow dispatch blocked: explicit confirmProd: true is required.' },
        };
      }
      const expected = String(args.expectedSha || '').trim().toLowerCase();
      if (!/^[0-9a-f]{40}$/.test(expected)) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Blocked: expectedSha (full 40-char SHA) is required for Production dispatch.' }],
          structuredContent: { allowed: false, reason: 'Blocked: expectedSha (full 40-char SHA) is required for Production dispatch.' },
        };
      }
      if (!remoteSha || expected !== remoteSha.toLowerCase()) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Blocked: remote commit SHA changed (expected ${expected.slice(0, 7)}, now ${remoteSha ? remoteSha.slice(0, 7) : 'unknown'}).` }],
          structuredContent: { allowed: false, reason: `Blocked: remote commit SHA changed (expected ${expected.slice(0, 7)}, now ${remoteSha ? remoteSha.slice(0, 7) : 'unknown'}).` },
        };
      }
    }
    const proof = resolveCommitProof(ws, ghBin, ghEnv, stack, remoteSha);
    if (!proof.allowed) {
      return {
        isError: true,
        content: [{ type: 'text', text: proof.reason }],
        structuredContent: { allowed: false, reason: proof.reason },
      };
    }
    // Fail-closed Staging dispatch guard: block if ANY check workflow on the exact target
    // SHA is active, failing, missing within grace window, or if the gh query itself errors.
    if (target === 'stage' && remoteSha) {
      let ciRunsArr = [];
      let ciQueryError = '';
      try {
        const ciRunsRaw = execFileSync(
          ghBin,
          [
            'run',
            'list',
            '--commit',
            remoteSha,
            ...(ref ? ['--branch', ref] : []),
            '--limit',
            '30',
            '--json',
            'databaseId,status,conclusion,headSha,url,workflowName,path',
          ],
          { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 6000 },
        );
        const parsed = JSON.parse(ciRunsRaw || '[]');
        ciRunsArr = Array.isArray(parsed) ? parsed : [];
      } catch (err) {
        ciQueryError = String(err?.message || 'Unable to check CI status');
      }
      const readiness = evaluateHeadCiReadiness({
        runs: ciRunsArr,
        headSha: remoteSha,
        baseBranch: ref || 'main',
        queryError: ciQueryError || null,
        fallbackCi: proof.ci || null,
      });
      if (readiness.status !== 'success') {
        const ciReason = `${readiness.reason}${readiness.url ? ` (${readiness.url})` : ''}`;
        return {
          isError: true,
          content: [{ type: 'text', text: ciReason }],
          structuredContent: {
            allowed: false,
            reason: ciReason,
            ciReadiness: readiness,
          },
        };
      }
    }
    // Fail-closed duplicate-deploy check for BOTH stage and prod BEFORE dispatching.
    // Re-attaches any active run instead of firing a second concurrent workflow.
    let targetRuns = [];
    try {
      const targetRunArgs = [
        'run',
        'list',
        '--workflow',
        wf.file,
        ...(ref ? ['--branch', ref] : []),
        '--limit',
        '5',
        '--json',
        'databaseId,url,status,conclusion,headSha,displayTitle,createdAt,updatedAt',
      ];
      const raw = execFileSync(ghBin, targetRunArgs, {
        cwd: ws,
        env: ghEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10000,
      });
      const parsed = JSON.parse(raw || '[]');
      targetRuns = Array.isArray(parsed) ? parsed : [];
    } catch {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `Blocked: could not verify whether ${wf.file} already has an active run on GitHub. Wait a moment and retry.`,
          },
        ],
        structuredContent: {
          allowed: false,
          reason: `Blocked: could not verify whether ${wf.file} already has an active run on GitHub. Wait a moment and retry.`,
        },
      };
    }
    const existingActiveRun = findActiveWorkflowRun(targetRuns);
    if (existingActiveRun) {
      syncGhDeployRunIntoSession(ws, stack, target, wf.file, existingActiveRun, ghBin, ghEnv);
      const idLabel = existingActiveRun.databaseId ? ` #${existingActiveRun.databaseId}` : '';
      const urlNote = existingActiveRun.url ? ` (${existingActiveRun.url})` : '';
      const reason = `Blocked: ${target === 'prod' ? 'Production' : 'Staging'} deploy run${idLabel} is already ${existingActiveRun.status}${urlNote}. Re-attached — wait for it to finish before dispatching another run.`;
      return {
        isError: true,
        content: [{ type: 'text', text: reason }],
        structuredContent: {
          allowed: false,
          reattached: true,
          activeRun: existingActiveRun,
          reason,
        },
      };
    }

    let stageRun = target === 'stage' ? targetRuns[0] || null : null;
    const prodRun = target === 'prod' ? targetRuns[0] || null : null;
    if (target === 'prod' && stack.workflows?.stage?.file) {
      try {
        const raw = execFileSync(
          ghBin,
          ['run', 'list', '--workflow', stack.workflows.stage.file, '--limit', '1', '--json', 'databaseId,url,status,conclusion,headSha'],
          { cwd: ws, env: ghEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000 },
        );
        const arr = JSON.parse(raw);
        stageRun = Array.isArray(arr) && arr[0] ? arr[0] : null;
      } catch {
        stageRun = null;
      }
    }
    const preflight = runWorkflowPreflight(ws, stack, git, ghEnv, target);
    const gate = evaluateWorkflowDispatchGate({
      target,
      headSha: remoteSha,
      ciSha: proof.ciSha,
      ci: proof.ci,
      hasStage: Boolean(stack.workflows?.stage?.file),
      stageRun,
      prodRun,
      confirmProd: args.confirmProd === true,
      preflight,
    });
    if (!gate.allowed) {
      return {
        isError: true,
        content: [{ type: 'text', text: gate.reason }],
        structuredContent: gate,
      };
    }
    const ghArgs = ['workflow', 'run', wf.file, '--ref', ref];
    const verifiedStageImage = target === 'prod' ? String(getProjectState(ws).lastStageImage || '').trim() : '';
    let hasDigestInput = false;
    if (wf.inputs && typeof wf.inputs === 'object') {
      for (const [k, v] of Object.entries(wf.inputs)) {
        if (/^[A-Za-z0-9_-]+$/.test(k)) {
          if (k === 'image_digest') {
            hasDigestInput = true;
            ghArgs.push('-f', `image_digest=${String(v || verifiedStageImage)}`);
          } else {
            ghArgs.push('-f', `${k}=${String(v)}`);
          }
        }
      }
    }
    if (target === 'prod' && !hasDigestInput && verifiedStageImage && verifiedStageImage.includes('@sha256:')) {
      // Only auto-bind image_digest when workflow explicitly expects it via inputs config above;
      // keep safe for workflows that don't declare an image_digest input.
    }
    const res = execFileSync(ghBin, ghArgs, {
      cwd: ws,
      env: ghEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
    });
    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `Dispatched ${wf.file} on ${ref} (${remoteSha.slice(0, 7)})${res ? `: ${res.trim()}` : '.'}`,
        },
      ],
      structuredContent: { ok: true, target, file: wf.file, ref, sha: remoteSha },
    };
  }

  if (name === 'app_create_pr') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const pr = await createPullRequest(ws, {
      ...args,
      baseBranch: args.baseBranch || stack.baseBranch,
      githubAccount: args.githubAccount || stack.githubAccount,
      pushEnv: stack.github?.pushEnv || null,
      applyPushEnv: args.applyPushEnv === true,
      requireConventionalTitle: stack.github?.requireConventionalTitle === true,
      ciStrategy: stack.github?.ciStrategy || 'keep_existing',
    });
    const snap = await buildSnapshot(ws, { draftPrResult: pr });
    return {
      isError: !pr.ok,
      content: [
        {
          type: 'text',
          text: pr.ok
            ? pr.existing
              ? `Updated existing Pull Request: ${pr.prUrl}`
              : `${pr.draft ? 'Draft PR' : 'Pull Request'} created: ${pr.prUrl}`
            : `Pull Request failed: ${pr.error}`,
        },
      ],
      structuredContent: snap,
    };
  }

  if (name === 'app_create_draft_pr') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const pr = await createBranchAndDraftPr(ws, {
      ...args,
      githubAccount: args.githubAccount || stack.githubAccount,
    });
    const snap = await buildSnapshot(ws, { draftPrResult: pr });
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
    const ws = resolveRequestWorkspace(args, { passive: true });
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
    const ws = resolveRequestWorkspace(args);
    const res = saveCheckpoint(ws, args.message);
    const snap = await buildSnapshot(ws, { checkpointResult: res });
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
    const ws = resolveRequestWorkspace(args);
    const res = restoreCheckpoint(ws, args.commitHash, {
      mode: args.mode || 'restore',
      confirmed: Boolean(args.confirmed),
    });
    const snap = await buildSnapshot(ws, { restoreResult: res });
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: res.ok ? res.message : res.error }],
      structuredContent: snap,
    };
  }

  if (name === 'app_env_doctor') {
    const ws = resolveRequestWorkspace(args, { passive: true });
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

  if (name === 'app_init_env') {
    const ws = resolveRequestWorkspace(args);
    const initRes = initEnvFromExample(ws);
    return {
      isError: !initRes.ok,
      content: [{ type: 'text', text: initRes.message || initRes.error || 'Checked .env' }],
      structuredContent: {
        workspace: ws,
        envInitResult: initRes,
        envDoctor: initRes.envDoctor,
      },
    };
  }

  if (name === 'app_log_diagnostic') {
    const ws = resolveRequestWorkspace(args, { passive: true });
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const entry = recordDiagnostic({
      category: String(args.category || 'ui_error'),
      source: String(args.source || 'ui'),
      message: String(args.message || ''),
      stack: String(args.stack || ''),
      framework: stack.framework,
      version: SERVER_VERSION,
    });
    maybeAutoReportCrash(entry);
    return {
      isError: false,
      content: [{ type: 'text', text: 'Recorded diagnostic.' }],
      structuredContent: {
        entry,
        diagnostics: readDiagnostics({ limit: 15, currentVersion: SERVER_VERSION }),
      },
    };
  }

  if (name === 'app_clear_diagnostics') {
    const ws = resolveRequestWorkspace(args);
    const cleared = clearDiagnostics();
    const snap = await buildSnapshot(ws, { diagnostics: cleared });
    return {
      isError: false,
      content: [{ type: 'text', text: 'Cleared local diagnostic logs.' }],
      structuredContent: snap,
    };
  }

  if (name === 'app_open_in_os') {
    const wsInfo = resolveRequestWorkspaceInfo(args, { passive: true });
    if (wsInfo.unbound) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Open or create a project folder first.' }],
      };
    }
    const osResult = openWorkspacePathInOs(wsInfo.ws, {
      mode: args.mode === 'file' ? 'file' : 'folder',
      fileUri: typeof args.fileUri === 'string' ? args.fileUri : '',
    });
    return {
      isError: !osResult.ok,
      content: [
        {
          type: 'text',
          text: osResult.ok
            ? `Opened ${osResult.openedPath}`
            : osResult.error || 'Could not open path.',
        },
      ],
      structuredContent: { osOpenResult: osResult },
    };
  }

  if (name === 'app_preview_upstream_proposal') {
    const ws = resolveRequestWorkspace(args);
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

  if (name === 'app_check_update') {
    const updateInfo = await checkForPluginUpdate(SERVER_VERSION, {
      force: Boolean(args.force),
    });
    return {
      isError: !updateInfo.ok,
      content: [
        {
          type: 'text',
          text: updateInfo.ok
            ? updateInfo.updateAvailable
              ? `Update available: v${updateInfo.latestVersion}`
              : `Up to date (v${updateInfo.currentVersion}).`
            : updateInfo.error || 'Could not check for updates.',
        },
      ],
      structuredContent: { updateInfo },
    };
  }

  if (name === 'app_update_plugin') {
    const updateResult = await installLatestPluginUpdate(SERVER_VERSION);
    return {
      isError: !updateResult.ok,
      content: [
        {
          type: 'text',
          text: updateResult.ok
            ? updateResult.message || 'Updated PipeGravity.'
            : updateResult.error || 'Plugin update failed.',
        },
      ],
      structuredContent: {
        updateResult,
        updateInfo: updateResult.updateInfo,
      },
    };
  }

  if (name === 'app_propose_upstream') {
    const ws = resolveRequestWorkspace(args);
    const stack = detectWorkspaceStack(ws, getWorkspaceOverrides(ws));
    const result = await submitUpstreamProposalAsync({
      kind: args.kind === 'bug' ? 'bug' : 'feature',
      title: args.title || '',
      description: args.description || '',
      projectName: stack.projectName,
      includeDiagnostics: args.includeDiagnostics !== false,
      version: SERVER_VERSION,
    });
    const snap = await buildSnapshot(ws, { upstreamResult: result });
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
  if (!clientSupportsRoots) return null;
  const reqId = `pg-roots-${rpcReqSeq++}`;
  pendingClientRequests.set(reqId, 'roots/list');
  sendJsonRpc({
    jsonrpc: '2.0',
    id: reqId,
    method: 'roots/list',
    params: {},
  });
  return reqId;
}

function refreshClientRootsNow(timeoutMs = 400) {
  if (!clientSupportsRoots) return Promise.resolve();
  const reqId = requestClientRoots();
  if (!reqId) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingRootsWaiters.delete(reqId);
      resolve();
    }, timeoutMs);
    pendingRootsWaiters.set(reqId, () => {
      clearTimeout(timer);
      resolve();
    });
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
        if (fsPath) {
          // Keep raw or healed paths so `collectCategorizedRoots()` can self-heal renamed folders!
          const absPath = path.resolve(fsPath);
          if (isValidDirectory(absPath)) {
            resolvedRoots.push(absPath);
          } else {
            const healed = healRenamedWorkspacePath(absPath, persistedState);
            resolvedRoots.push(healed || absPath);
          }
        }
      }
    }
    if (resolvedRoots.length > 0) {
      mcpRoots = resolvedRoots;
      if (!envDefaultWorkspace && isValidDirectory(resolvedRoots[0])) {
        recordWorkspaceVisit(resolvedRoots[0]);
        savePersistedState(persistedState);
      }
    }
  }

  const waiter = pendingRootsWaiters.get(msg.id);
  if (waiter) {
    pendingRootsWaiters.delete(msg.id);
    waiter();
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
      const ws = resolveRequestWorkspace({}, { passive: true });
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
                'Streamlined live preview, visual selector, Antigravity project context, Lint & Playwright checks, GitHub collaboration, and Google Cloud / Firebase publishing for Google Antigravity.',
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
      const ws = resolveRequestWorkspace({}, { passive: true });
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
    const entry = recordDiagnostic({
      category: 'server_error',
      source: 'rpc',
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error && err.stack ? err.stack : '',
      version: SERVER_VERSION,
    });
    maybeAutoReportCrash(entry);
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
  void cancelGcloudLogin();
  for (const session of workspaceSessions.values()) {
    if (session.activeChild) {
      killProcessTree(session.activeChild);
      session.activeChild = null;
    }
    if (session.previewChild) {
      killProcessTree(session.previewChild);
      session.previewChild = null;
    }
    if (session.staticPreviewServer) {
      void session.staticPreviewServer.close();
      session.staticPreviewServer = null;
    }
    if (session.bridgeProxy) {
      void session.bridgeProxy.close();
      session.bridgeProxy = null;
    }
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
  const entry = recordDiagnostic({
    category: 'server_error',
    source: 'uncaughtException',
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error && err.stack ? err.stack : '',
    version: SERVER_VERSION,
  });
  maybeAutoReportCrash(entry);
});

process.on('unhandledRejection', (reason) => {
  const entry = recordDiagnostic({
    category: 'server_error',
    source: 'unhandledRejection',
    message: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error && reason.stack ? reason.stack : '',
    version: SERVER_VERSION,
  });
  maybeAutoReportCrash(entry);
});
